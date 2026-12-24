import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  DeletedRecordManager,
  RecordHistoryReader,
  RecordVersionManager,
  ReferenceFinder,
  isPolicyRefusal,
  type DeletedRecordAuditEntry,
  type PayloadRecordChange,
  type RecordVersion,
  type RelatedUndeletePlan,
  type RevertPlan,
} from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { annotationsFor } from "../common/annotations.js";
import { clean, cleanMessage, dataBlock, text } from "../common/tool-text.js";
import { scriptStopResult } from "../common/script-run-text.js";
import { instanceParam } from "./working-set.js";

const tableParam = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "a table name").describe("The record's table, for example incident.");
const sysIdParam = z.string().regex(/^[0-9a-f]{32}$/, "a 32-character sys_id").describe("The record's sys_id.");
const sinceParam = z.string().max(30).optional().describe('Only since then: "30m", "2h", "7d", or a UTC date "2026-05-01", optionally with a time "2026-05-01 10:00:00".');
const limitParam = (max: number) => z.number().int().min(1).max(max).default(20).describe(`How many to return, 1 to ${max}.`);
const confirmParam = (what: string) => z.string().regex(/^[0-9a-f]{16}$/).optional().describe(`To ${what}: the confirm value this tool returned with the plan. Without it nothing is changed.`);

/**
 * Many MCP clients give up after 60 seconds, and then the outcome of a change is lost. So planning and changing share this
 * budget, which leaves time to confirm a cancel (15 seconds) and to read the result back.
 */
const CHANGE_MS = 35_000;
const MIN_CHANGE_MS = 5_000;
const SEARCH_MS = 45_000;

const failure = (lines: string[]) => ({ ...text(lines), isError: true });
const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
const refused = (tool: string, error: unknown): string =>
  `Error (${tool}): ${isPolicyRefusal(error) ? "refused by policy: " : ""}${cleanMessage(error instanceof Error ? error.message : String(error))}`;
/** What is left of the budget for the change itself. */
function changeTime(started: number): number {
  const left = CHANGE_MS - (Date.now() - started);
  if (left < MIN_CHANGE_MS) throw new Error("Planning took so long that the outcome of the change might be lost. Nothing was changed; try again when the instance is less busy.");
  return left;
}
/** Names exactly the plan that was shown: when anything in it is different, it does not match. */
const tokenOf = (plan: unknown): string => createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 16);
const mismatch = "Nothing was changed: confirm does not match, so what would change is not what was shown. Show the user this plan again. ";

/** A failed change. One whose outcome is not known says so in words of its own, whatever the message was cut to. */
function changeFailure(tool: string, error: unknown, look: string) {
  const advice = `OUTCOME UNKNOWN: it may have been applied. Do not call this again; ${look}`;
  const stopped = scriptStopResult(error, ".");
  if (stopped) return failure([stopped.content[0].text, advice]);
  const unknown = codeOf(error) === "NEX_ROLLBACK_OUTCOME_UNKNOWN" || (error as { reason?: unknown } | null)?.reason === "outcome_unknown";
  return failure([refused(tool, error), ...(unknown ? [advice] : [])]);
}

export function registerListDeletedRecordsTool(server: McpServer): void {
  server.registerTool(
    "list_deleted_records",
    {
      annotations: annotationsFor("list_deleted_records"),
      title: "List Deleted Records",
      description:
        "List deleted records, newest first: which, when, by whom, whether each exists again, and whether what its delete took with it " +
        "can be restored too. Needs the admin role. An empty list does not prove nothing was deleted; the result says why. Restore one " +
        "with restore_deleted_record. Read-only.",
      inputSchema: {
        instance: instanceParam,
        table: tableParam.optional().describe("The records' own class (incident, not task)."),
        deleted_by: z.string().max(100).optional().describe("User name of who deleted them."),
        since: sinceParam,
        limit: limitParam(200),
      },
    },
    async ({ instance, table, deleted_by, since, limit }) => {
      try {
        const result = await withConnectionRetry(instance, (sn) => new DeletedRecordManager(sn).listDeleted({ table, deletedBy: deleted_by, since, limit }));
        if (!result.records.length) return text(["No deleted record was found.", result.visibility ?? ""]);
        const lines = result.records.map((r) =>
          [
            `${r.deletedOn} ${r.table} ${r.sysId} "${clean(r.displayValue)}" by ${clean(r.deletedBy)}`,
            r.back === null ? "unknown whether it exists" : r.back ? "exists again" : "deleted",
            ...(r.deleteRecovery?.recoverable ? ["can be restored with related records"] : []),
          ].join("; ")
        );
        return text([`${result.records.length} deletion(s), newest first, times in UTC.${result.hasMore ? " There are more: narrow the search." : ""}`, dataBlock(lines.join("\n"), "Deleted records", "a smaller limit")]);
      } catch (error) {
        return failure([refused("list_deleted_records", error)]);
      }
    }
  );
}

export function registerRestoreDeletedRecordTool(server: McpServer): void {
  server.registerTool(
    "restore_deleted_record",
    {
      annotations: annotationsFor("restore_deleted_record"),
      title: "Restore Deleted Record",
      description:
        "Restore a deleted record with its sys_id. Without confirm it only shows what would be restored. By default the record alone comes " +
        "back: not its attachments, the records its delete took with it, or the references it cleared. with_related restores those too, but " +
        "only when the delete recorded them (a delete by a script, form or list does; one through the REST API does not; the platform keeps " +
        "it for some days only). Needs the admin role. A restore is an insert, so business rules run. Success is read back.\n\n" +
        "IMPORTANT: this changes records. Show the user the plan and call it with confirm only when they agree. If the outcome is unknown, " +
        "look for the record; do not call it again to find out.",
      inputSchema: {
        instance: instanceParam,
        table: tableParam.describe("The record's own class (incident, not task)."),
        sys_id: sysIdParam,
        with_related: z.boolean().default(false).describe("Also restore what the delete took with it."),
        confirm: confirmParam("restore"),
      },
    },
    async ({ instance, table, sys_id, with_related, confirm }) => {
      const started = Date.now();
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const manager = new DeletedRecordManager(sn);
            const entry: DeletedRecordAuditEntry = await manager.findDeleted(table, sys_id);
            const plan: RelatedUndeletePlan | undefined = with_related ? await manager.previewUndeleteWithRelated(entry) : undefined;
            const token = tokenOf([entry, plan?.operations ?? null]);
            if (confirm !== token) return { entry, plan, token };
            if (plan) await manager.undeleteWithRelated(plan, { timeoutMs: changeTime(started) });
            else await manager.undelete(entry, { timeoutMs: changeTime(started) });
            return { entry, plan, token, done: true };
          },
          { retry: false }
        );
        const { entry, plan } = out;
        const what = `${entry.table} ${entry.documentKey} "${clean(entry.displayValue)}", deleted ${clean(entry.deletedOn)} UTC by ${clean(entry.deletedBy)}`;
        const related = plan ? [`Recorded operations: ${plan.total}: ${plan.operations.map((o) => `${clean(o.table)} ${o.count} ${clean(o.operation)}`).join(", ")}.`] : [];
        if (out.done) return text([`Restored; read back: ${what}.`, ...related, ...(plan ? [] : ["Attachments and related records were not restored."])]);
        const lines = [
          what,
          ...related,
          ...(plan || !entry.deleteRecoverySysId ? [] : ["The delete recorded what it took with it: see with_related."]),
          `${confirm ? mismatch : "Nothing was changed. "}To restore ${plan ? "all of it" : "the record alone"}, pass confirm: "${out.token}".`,
        ];
        return confirm ? failure(lines) : text(lines);
      } catch (error) {
        return changeFailure("restore_deleted_record", error, "look for the record first.");
      }
    }
  );
}

export function registerFindRecordReferencesTool(server: McpServer): void {
  server.registerTool(
    "find_record_references",
    {
      annotations: annotationsFor("find_record_references"),
      title: "Find Record References",
      description:
        "Find what refers to a record, before it is deleted or retired: every reference, list and document id field that the instance's " +
        "dictionary says can hold it. where: configuration searches customizations instead, also conditions and templates that hold the " +
        "sys_id, and with scripts their scripts. Takes up to 45 seconds. PARTIAL in the result means something was not searched: then " +
        '"none found" does not mean none, and you must tell the user so. Read-only.',
      inputSchema: {
        instance: instanceParam,
        table: tableParam,
        sys_id: sysIdParam,
        where: z.enum(["data", "configuration"]).default("data").describe("Search data tables or customizations."),
        scripts: z.boolean().default(false).describe("With where: configuration, also search script fields."),
        limit: limitParam(100).describe("Records listed per table, 1 to 100."),
      },
    },
    async ({ instance, table, sys_id, where, scripts, limit }) => {
      if (scripts && where !== "configuration") return failure(['Error (find_record_references): scripts needs where: "configuration". Nothing was sent.']);
      // Outside the call, so that a reconnect does not start the time again.
      const signal = AbortSignal.timeout(SEARCH_MS);
      try {
        const result = await withConnectionRetry(instance, (sn) => new ReferenceFinder(sn).findReferences({ table, sysId: sys_id, where, scripts, limit, signal }));
        const { records, sources } = result;
        const missed = sources.filter((s) => s.status !== "counted");
        const more = sources.filter((s) => (s.count ?? 0) > records.filter((r) => r.via.some((via) => via.startsWith(`${s.table}.`))).length);
        const body = records.map((r) => `${r.table} ${r.sysId} "${clean(r.label)}" via ${r.via.join(", ")}`);
        return text([
          `${clean(result.record.table)} ${result.record.sysId} "${clean(result.record.label)}": ${result.total ? `referred to ${result.total} time(s)` : "no reference found"} in ${result.counted} ${where} table(s) counted.`,
          ...(result.partial
            ? [
                `PARTIAL${result.stopped === "interrupted" ? " (stopped after 45 seconds)" : result.stopped === "slow" ? " (stopped after several slow counts)" : ""}: ${missed.length} table(s) were not counted: ` +
                  `${missed.slice(0, 20).map((s) => `${s.table} (${cleanMessage(s.reason ?? "not reached")})`).join("; ")}${missed.length > 20 ? `; and ${missed.length - 20} more` : ""}.`,
              ]
            : []),
          ...(more.length ? [`Not all listed: ${more.map((s) => `${s.table} has ${s.count}`).join(", ")}.`] : []),
          `Never searched: ${result.notSearched.join(" ")}`,
          ...(body.length ? [dataBlock(body.join("\n"), "Referring records", "a smaller limit")] : []),
        ]);
      } catch (error) {
        return failure([refused("find_record_references", error)]);
      }
    }
  );
}

const versionLine = (v: RecordVersion): string =>
  `${v.number || "-"}. ${clean(v.createdOn)} by ${clean(v.createdBy)}, ${clean(v.state)}, from ${clean(v.source.name || v.source.table)}${v.revertedFrom ? `, reverted from ${v.revertedFrom}` : ""} (${v.sysId})`;

function changeLines(changes: PayloadRecordChange[]): string[] {
  return changes.flatMap((c) => [
    `${c.status}: ${clean(c.table)} ${c.sysId} "${clean(c.label)}"`,
    ...c.fields.flatMap((f) => {
      if (f.status !== "changed") return [`  ${f.field}: only in the ${f.status === "added" ? "second" : "first"}: ${f.after ?? f.before ?? ""}`];
      if (f.lines) return [`  ${f.field}:`, ...f.lines.changes.map((l) => `    ${l.op}${l.line} ${l.text}`)];
      return [`  ${f.field}: ${f.before ?? ""} -> ${f.after ?? ""}`];
    }),
  ]);
}

export function registerListRecordVersionsTool(server: McpServer): void {
  server.registerTool(
    "list_record_versions",
    {
      annotations: annotationsFor("list_record_versions"),
      title: "List Record Versions",
      description:
        "The versions of a customization (a business rule, a script include, a form layout), newest first: who changed it, when, from which " +
        "update set, upgrade or application, and the update sets it is captured in. With compare, shows instead what changed from that " +
        "version to the one in use, line by line for scripts. Version 1 is the newest. Go back to one with revert_record_version. Read-only.",
      inputSchema: {
        instance: instanceParam,
        table: tableParam,
        sys_id: sysIdParam,
        compare: z.number().int().min(1).max(200).optional().describe("Compare this version number with the version in use."),
        limit: limitParam(200),
      },
    },
    async ({ instance, table, sys_id, compare, limit }) => {
      try {
        if (compare !== undefined) {
          const c = await withConnectionRetry(instance, (sn) => new RecordVersionManager(sn).compareVersion(table, sys_id, compare));
          return text([
            `${clean(c.record.label)} (${c.record.updateName}): from version ${compare} (first) to the one in use (second).`,
            versionLine(c.version),
            versionLine(c.current),
            c.changes.length ? dataBlock(changeLines(c.changes).join("\n"), "Changes", "read sys_update_version") : "No difference.",
          ]);
        }
        const r = await withConnectionRetry(instance, (sn) => new RecordVersionManager(sn).listVersions(table, sys_id, limit));
        return text([
          `${clean(r.record.label)} (${r.record.updateName}): ${r.versions.length} version(s)${r.hasMore ? ", and there are more" : ""}. Times in UTC.`,
          ...r.versions.map(versionLine),
          ...(r.captures.length ? [`Captured in: ${r.captures.map((c) => `${clean(c.updateSet.name)} (${clean(c.updateSet.state)}, ${clean(c.updatedOn)})`).join("; ")}.`] : []),
          ...r.notes,
        ]);
      } catch (error) {
        return failure([refused("list_record_versions", error)]);
      }
    }
  );
}

export function registerRevertRecordVersionTool(server: McpServer): void {
  server.registerTool(
    "revert_record_version",
    {
      annotations: annotationsFor("revert_record_version"),
      title: "Revert Record Version",
      description:
        'Revert a customization to an earlier version, as the platform\'s "Revert to this version" does. Without confirm it only shows what ' +
        "would change. Without a version it goes back to the newest one that an upgrade or application installed. Refused when the record " +
        "changed since the plan. Success is read back, and the run is recorded, so rollback_script_execution can undo it.\n\n" +
        "IMPORTANT: this overwrites the customization and is captured in the user's current update set (see get_working_set). Show the user " +
        "the plan and call it with confirm only when they agree. If the outcome is unknown, look at list_record_versions; do not call it " +
        "again to find out.",
      inputSchema: {
        instance: instanceParam,
        table: tableParam,
        sys_id: sysIdParam,
        version: z
          .union([z.number().int().min(1).max(200), z.string().regex(/^[0-9a-f]{32}$/)])
          .optional()
          .describe("The version to go back to: its number in list_record_versions, or its sys_id."),
        confirm: confirmParam("revert"),
      },
    },
    async ({ instance, table, sys_id, version, confirm }) => {
      const started = Date.now();
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const manager = new RecordVersionManager(sn);
            const plan: RevertPlan = await manager.planRevert(table, sys_id, version);
            const token = tokenOf([plan.record.updateName, plan.from.sysId, plan.to.sysId, plan.changes, plan.drift]);
            return confirm === token ? { plan, token, result: await manager.applyRevert(plan, { timeoutMs: changeTime(started) }) } : { plan, token };
          },
          { retry: false }
        );
        const { plan, result } = out;
        const label = `${clean(plan.record.label)} (${plan.record.updateName})`;
        if (result) {
          return text([
            `Reverted ${label} to version ${plan.to.sysId}; read back. It is captured in the user's current update set.`,
            ...(result.record.sysId === sys_id ? [] : [`The record now has the sys_id ${result.record.sysId}.`]),
            ...(result.unverified.length ? [`Not readable, so not checked: ${result.unverified.map(clean).join(", ")}.`] : []),
            ...(result.executionId ? [`Execution id: ${result.executionId} (rollback_script_execution can undo it).`] : []),
          ]);
        }
        const lines = [
          `${label}: from the version in use (first) to the target (second).`,
          versionLine(plan.from),
          versionLine(plan.to),
          ...(plan.drift.length ? [`WARNING: changed without a version, and overwritten by the revert: ${plan.drift.map(clean).join(", ")}.`] : []),
          ...plan.notes,
          `${confirm ? mismatch : "Nothing was changed. "}To revert, pass the same version and confirm: "${out.token}".`,
          dataBlock(changeLines(plan.changes).join("\n"), "Changes", "read sys_update_version"),
        ];
        return confirm ? failure(lines) : text(lines);
      } catch (error) {
        return changeFailure("revert_record_version", error, "look at list_record_versions first.");
      }
    }
  );
}

export function registerGetRecordHistoryTool(server: McpServer): void {
  server.registerTool(
    "get_record_history",
    {
      annotations: annotationsFor("get_record_history"),
      title: "Get Record History",
      description:
        "Who changed what on a record, newest first: field changes from the audit log, also for a deleted record. With journal, its comments " +
        "and work notes instead. Values are raw and times are UTC. An empty result does not prove nothing changed; it says why. Read-only.",
      inputSchema: {
        instance: instanceParam,
        table: tableParam,
        sys_id: sysIdParam,
        journal: z.boolean().default(false).describe("Return comments and work notes instead of field changes."),
        field: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional().describe("Only this field, for example state, or with journal work_notes."),
        since: sinceParam.describe('Field changes only: since then, for example "7d" or "2026-05-01" (UTC).'),
        limit: limitParam(200),
      },
    },
    async ({ instance, table, sys_id, journal, field, since, limit }) => {
      if (journal && since) return failure(["Error (get_record_history): since is for field changes, not for journal. Nothing was sent."]);
      try {
        const out = await withConnectionRetry(instance, async (sn) => {
          const reader = new RecordHistoryReader(sn);
          if (journal) {
            const r = await reader.journal({ table, sysId: sys_id, element: field, limit });
            return { ...r, exists: true, lines: r.entries.map((e) => `${e.createdOn} ${clean(e.createdBy)} ${e.element}: ${e.value}`) };
          }
          const r = await reader.history({ table, sysId: sys_id, field, since, limit });
          return { ...r, exists: r.record.exists, lines: r.changes.map((c) => `${c.changedOn} ${clean(c.user)} ${c.field}: ${c.oldValue} -> ${c.newValue}${c.reason ? ` (${c.reason})` : ""}`) };
        });
        return text([
          `${out.record.table} ${sys_id}${out.exists ? "" : " (does not exist now)"}: ${out.lines.length} ${journal ? "journal entries" : "field change(s)"}, newest first.${out.hasMore ? " There are more: narrow the search." : ""}`,
          ...out.notes,
          ...(out.lines.length ? [dataBlock(out.lines.join("\n"), journal ? "Journal" : "Field changes", "a smaller limit")] : []),
        ]);
      } catch (error) {
        return failure([refused("get_record_history", error)]);
      }
    }
  );
}
