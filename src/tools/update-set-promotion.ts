import { readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  RetrievedUpdateSetManager,
  UpdateSetComparison,
  UpdateSetXmlError,
  WorkingSetManager,
  inspectUpdateSetXml,
  type PreviewProblem,
  type RetrievedContents,
  type RetrievedUpdateSet,
} from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { readInstanceParam } from "../common/instance-param.js";
import { annotationsFor } from "../common/annotations.js";
import { changeFailure, changeTime, confirmParam, failure, hostOf, mismatch, refused, tokenOf, within } from "../common/plan-confirm.js";
import { progressReporter, type ToolExtra } from "../common/progress.js";
import { clean, cleanMessage, dataBlock, text } from "../common/tool-text.js";
import { instanceParam, workingSetErrorText } from "./working-set.js";

const id = (what: string) => z.string().regex(/^[0-9a-f]{32}$/, "a 32-character sys_id").describe(what);
const setParam = z.string().min(1).max(100).describe("sys_id or exact name of the Retrieved Update Set, from list_retrieved_update_sets.");
/** Under the 60-second request timeout many MCP clients use. */
const FOLLOW_MS = 45_000;
const NO_RETRY = { retry: false };
const LOOK = "it may still be running. Look at the state of the set with list_retrieved_update_sets, and tell the user.";

const setLine = (s: RetrievedUpdateSet): string => `${clean(s.name)} (${s.sysId}), ${clean(s.state)}, ${clean(s.application)}${s.localUpdateSet ? `, local set ${s.localUpdateSet}` : ""}`;
const problemLine = (p: PreviewProblem): string =>
  `${p.sysId} ${clean(p.type)}, ${p.decided ? clean(p.status) : "UNDECIDED"}: ${clean(p.description)}${p.update ? ` [${clean(p.update.name)}]` : ""}`;
const problemBlock = (problems: PreviewProblem[]): string[] => (problems.length ? [dataBlock(problems.map(problemLine).join("\n"), "Preview problems", "undecided_only")] : []);
const contentsLine = (c: RetrievedContents): string =>
  `Applies ${c.summary.map((e) => `${e.count} ${clean(e.type)}${e.action === "DELETE" ? " (delete)" : ""}`).join(", ") || "nothing"}` +
  `${c.skipped ? `; leaves out ${c.skipped}, as decided` : ""}${c.truncated ? "; only the first 2000 updates were read" : ""}.`;

/** Passes the platform's progress on, when the client asked for it. */
function onProgress(extra: ToolExtra) {
  const report = progressReporter(extra);
  return report ? { onProgress: (u: { message: string; percentComplete?: number }) => report(`${u.percentComplete ?? 0}% ${cleanMessage(u.message)}`) } : {};
}

export function registerListRetrievedUpdateSetsTool(server: McpServer): void {
  server.registerTool(
    "list_retrieved_update_sets",
    {
      annotations: annotationsFor("list_retrieved_update_sets"),
      title: "List Retrieved Update Sets",
      description:
        "Retrieved Update Sets of an instance, newest first, with their state (loaded, previewed, committed); or, with set, what one holds " +
        "and what a commit of it would apply. Also how to learn how a preview or commit ended that was still running. With sources, lists " +
        "instead the instances that this one can retrieve from. Read-only.",
      inputSchema: {
        instance: readInstanceParam,
        set: setParam.optional(),
        state: z.enum(["loaded", "previewed", "committed"]).optional().describe("Only sets in this state."),
        sources: z.boolean().default(false).describe("List the update set sources instead."),
        limit: z.number().int().min(1).max(200).default(20).describe("How many to return, 1 to 200."),
      },
    },
    async ({ instance, set, state, sources, limit }) => {
      try {
        const lines = await withConnectionRetry(instance, async (sn) => {
          const manager = new RetrievedUpdateSetManager(sn);
          if (sources) return (await manager.listSources()).map((s) => `${clean(s.name)} (${s.sysId}) ${clean(s.url)}${s.active ? "" : ", NOT ACTIVE"}`);
          if (!set) return (await manager.list({ state, limit })).map(setLine);
          const contents = await manager.contents((await manager.get(set)).sysId);
          return [
            setLine(contents.set),
            contentsLine(contents),
            dataBlock(contents.updates.map((u) => `${clean(u.type)} "${clean(u.targetName)}" ${clean(u.action)} [${clean(u.name)}]${u.proposedAction ? `, would ${clean(u.proposedAction)}` : ""}`).join("\n"), "Updates", "read sys_update_xml"),
          ];
        });
        return text(lines.length ? lines : [sources ? "No update set source, or the user may not read them." : "No Retrieved Update Set was found."]);
      } catch (error) {
        return failure([refused("list_retrieved_update_sets", error)]);
      }
    }
  );
}

export function registerRetrieveUpdateSetTool(server: McpServer): void {
  server.registerTool(
    "retrieve_update_set",
    {
      annotations: annotationsFor("retrieve_update_set"),
      title: "Retrieve Update Set",
      description:
        "Retrieve a complete update set from a source instance into this one (instance is the target). It arrives as a Retrieved Update " +
        "Set; nothing in it is applied until it is previewed and committed. Needs the sn_cicd.sys_ci_automation role. A large set can " +
        "outlast this call; it then carries on. Look at list_retrieved_update_sets instead of retrieving it again.",
      inputSchema: {
        instance: instanceParam,
        update_set: id("sys_id of the complete update set on the source instance."),
        source: z.string().min(1).max(100).describe("Name or sys_id of the source, from list_retrieved_update_sets with sources."),
      },
    },
    async ({ instance, update_set, source }, extra) => {
      try {
        const set = await withConnectionRetry(instance, (sn) => new RetrievedUpdateSetManager(sn).retrieve(update_set, source, { timeoutMs: FOLLOW_MS, ...onProgress(extra) }), NO_RETRY);
        return text([`Retrieved; read back: ${setLine(set)}.`, "Next: preview_update_set."]);
      } catch (error) {
        return changeFailure("retrieve_update_set", error, LOOK);
      }
    }
  );
}

export function registerLoadUpdateSetXmlTool(server: McpServer): void {
  server.registerTool(
    "load_update_set_xml",
    {
      annotations: annotationsFor("load_update_set_xml"),
      title: "Load Update Set XML",
      description:
        "Load an update set from an XML file on this machine (for example from export_update_set), as \"Import Update Set from XML\" does; " +
        "instance is the target. The file is checked first and every update is read back. A set that is there already is not loaded again. " +
        "Nothing in it is applied until it is previewed and committed. dry_run only says what the file holds. A large file can outlast this " +
        "call; look at list_retrieved_update_sets before loading it again.",
      inputSchema: {
        instance: instanceParam,
        file: z.string().min(1).describe("Absolute path of the .xml file, which the user named or export_update_set wrote (inside NEX_EXPORT_DIR when the server sets one)."),
        dry_run: z.boolean().default(false).describe("Only check the file and say what it holds. Nothing is sent."),
      },
    },
    async ({ instance, file, dry_run }) => {
      try {
        const xml = await readExport(file);
        const inspection = inspectUpdateSetXml(xml);
        const holds = `${clean(inspection.name)}: ${inspection.members.length} update(s): ${inspection.summary.map((e) => `${e.count} ${clean(e.table || "other")}${e.action === "DELETE" ? " (delete)" : ""}`).join(", ")}.`;
        if (dry_run) return text([holds, "Nothing was sent."]);
        const result = await withConnectionRetry(instance, (sn) => within(FOLLOW_MS, new RetrievedUpdateSetManager(sn).loadFromXml(xml)), NO_RETRY);
        return text([
          `${result.alreadyLoaded ? "It was there already; nothing was sent" : "Loaded; every update read back"}: ${setLine(result.set)}.`,
          holds,
          ...(result.membersVerified ? [] : ["WARNING: the set on the instance does not hold the same updates as the file. Tell the user before going on."]),
          ...(result.set.state === "committed" ? [] : ["Next: preview_update_set."]),
        ]);
      } catch (error) {
        if (error instanceof UpdateSetXmlError) return failure([`Error (load_update_set_xml): ${cleanMessage(error.message)} Nothing was sent.`]);
        return changeFailure("load_update_set_xml", error, LOOK);
      }
    }
  );
}

/** An .xml file the model named. What it holds is only ever reported after it was recognised as an update set. */
async function readExport(file: string): Promise<string> {
  const refuse = (why: string): Error => new Error(`${why} Nothing was sent.`);
  if (!isAbsolute(file) || extname(file).toLowerCase() !== ".xml") throw refuse("The file must be an absolute path that ends in .xml.");
  const path = await realpath(file).catch(() => undefined);
  const root = process.env.NEX_EXPORT_DIR;
  if (root !== undefined) {
    const directory = isAbsolute(root) ? await realpath(root).catch(() => undefined) : undefined;
    if (!directory) throw refuse("The server's NEX_EXPORT_DIR is not an absolute, existing directory, so no file can be read. Tell the user.");
    const inside = path === undefined ? ".." : relative(directory, path);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw refuse("The file does not exist inside NEX_EXPORT_DIR.");
  }
  const info = path === undefined ? undefined : await stat(path).catch(() => undefined);
  if (!path || extname(path).toLowerCase() !== ".xml" || !info?.isFile()) throw refuse("There is no such .xml file.");
  if (info.size > 50 * 1024 * 1024) throw refuse("The file is larger than 50 MB.");
  return readFile(path, "utf8");
}

export function registerPreviewUpdateSetTool(server: McpServer): void {
  server.registerTool(
    "preview_update_set",
    {
      annotations: annotationsFor("preview_update_set"),
      title: "Preview Update Set",
      description:
        "Preview a Retrieved Update Set and return its problems. Changes nothing but the preview itself. Previewing again discards the " +
        "decisions made about problems, so it is refused when there are some, unless discard_decisions is set: only when the user asks. " +
        "Needs the sn_cicd.sys_ci_automation role. A large preview can outlast this call; it then carries on, and " +
        "list_retrieved_update_sets shows its state.",
      inputSchema: {
        instance: instanceParam,
        set: setParam,
        discard_decisions: z.boolean().default(false).describe("Preview again although problems were decided."),
      },
    },
    async ({ instance, set, discard_decisions }, extra) => {
      const started = Date.now();
      try {
        const result = await withConnectionRetry(
          instance,
          async (sn) => {
            const manager = new RetrievedUpdateSetManager(sn);
            const found = await manager.get(set);
            const decided = found.state === "previewed" && !discard_decisions ? (await manager.listProblems(found.sysId)).problems.filter((p) => p.decided).length : 0;
            return decided ? { decided } : manager.preview(found.sysId, { timeoutMs: changeTime(started, FOLLOW_MS), ...onProgress(extra) });
          },
          NO_RETRY
        );
        if ("decided" in result) return failure([`${result.decided} problem(s) of this set were decided, and previewing again would discard that. Nothing was started. Ask the user.`]);
        return text([
          `Previewed: ${setLine(result.set)}.`,
          result.clean ? "No undecided problem. Next: commit_update_sets, which first shows what it would apply." : `${result.undecided} undecided problem(s). Each is the user's decision: decide_preview_problem.`,
          ...(result.truncated ? ["There are more than the 500 problems that were read, so this set cannot be committed here."] : []),
          ...problemBlock(result.problems),
        ]);
      } catch (error) {
        return changeFailure("preview_update_set", error, LOOK);
      }
    }
  );
}

export function registerListPreviewProblemsTool(server: McpServer): void {
  server.registerTool(
    "list_preview_problems",
    {
      annotations: annotationsFor("list_preview_problems"),
      title: "List Preview Problems",
      description: "The preview problems of a Retrieved Update Set, with the decision made about each. Read-only.",
      inputSchema: { instance: readInstanceParam, set: setParam, undecided_only: z.boolean().default(false).describe("Only problems that still need a decision.") },
    },
    async ({ instance, set, undecided_only }) => {
      try {
        const found = await withConnectionRetry(instance, async (sn) => {
          const manager = new RetrievedUpdateSetManager(sn);
          return manager.listProblems((await manager.get(set)).sysId);
        });
        const shown = undecided_only ? found.problems.filter((p) => !p.decided) : found.problems;
        return text([`${found.undecided} undecided of ${found.problems.length} problem(s)${found.truncated ? ", and there are more than the 500 that were read" : ""}.`, ...problemBlock(shown)]);
      } catch (error) {
        return failure([refused("list_preview_problems", error)]);
      }
    }
  );
}

export function registerDecidePreviewProblemTool(server: McpServer): void {
  server.registerTool(
    "decide_preview_problem",
    {
      annotations: annotationsFor("decide_preview_problem"),
      title: "Decide Preview Problem",
      description:
        "Decide one preview problem with the instance's own form action. accept applies the update in spite of the problem and overwrites " +
        "what the instance has; skip leaves the update out and keeps what the instance has. Without confirm it only says what the decision " +
        "would do. Success is read back.\n\n" +
        "IMPORTANT: the decision is the user's. Show them the problem and the effect, and call it with confirm only when they chose. Never " +
        "decide several problems on your own to get a set committed.",
      inputSchema: {
        instance: instanceParam,
        set: setParam,
        problem: id("sys_id of the problem, from list_preview_problems."),
        decision: z.enum(["accept", "skip"]),
        confirm: confirmParam("record the decision"),
      },
    },
    async ({ instance, set, problem, decision, confirm }) => {
      const started = Date.now();
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const manager = new RetrievedUpdateSetManager(sn);
            const plan = await manager.planDecision((await manager.get(set)).sysId, problem, decision);
            const token = tokenOf(sn, [plan.set.sysId, plan.problem, plan.decision, plan.action]);
            return confirm === token && !plan.alreadyDecided ? { host: hostOf(sn), plan, token, result: await manager.applyDecision(plan, { timeoutMs: changeTime(started) }) } : { host: hostOf(sn), plan, token };
          },
          NO_RETRY
        );
        const { plan, result } = out;
        if (result) return text([`Decided; read back: ${clean(result.problem.status)}. ${result.undecided} undecided problem(s) left.`]);
        if (plan.alreadyDecided) return text(["It was decided this way already. Nothing was changed.", ...problemBlock([plan.problem])]);
        const lines = [
          `On ${clean(out.host)}: ${plan.effect}`,
          ...(plan.sameUpdate.length ? [`${plan.sameUpdate.length} other problem(s) are about the same update.`] : []),
          `${confirm ? mismatch : "Nothing was changed. "}To decide it, pass confirm: "${out.token}".`,
          ...problemBlock([plan.problem, ...plan.sameUpdate]),
        ];
        return confirm ? failure(lines) : text(lines);
      } catch (error) {
        return changeFailure("decide_preview_problem", error, "look at list_preview_problems first.");
      }
    }
  );
}

export function registerCommitUpdateSetsTool(server: McpServer): void {
  server.registerTool(
    "commit_update_sets",
    {
      annotations: annotationsFor("commit_update_sets"),
      title: "Commit Update Sets",
      description:
        "Commit one or more previewed Retrieved Update Sets on an instance, in the given order. Without confirm it only says what would be " +
        "applied. Refused while a preview problem is undecided. Needs the sn_cicd.sys_ci_automation role.\n\n" +
        "IMPORTANT: a commit applies everything the sets hold, scripts and scheduled jobs included, and overwrites what the instance has. " +
        "Show the user the plan and the name of the instance, and call it with confirm only when they agree. A large commit can outlast " +
        "this call and carries on: then look at list_retrieved_update_sets, and never commit again to find out.",
      inputSchema: {
        instance: instanceParam,
        sets: z.array(setParam).min(1).max(20).describe("The sets, by sys_id or exact name, in the order to commit them."),
        confirm: confirmParam("commit"),
      },
    },
    async ({ instance, sets, confirm }, extra) => {
      const started = Date.now();
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const manager = new RetrievedUpdateSetManager(sn);
            const plans: Array<{ contents: RetrievedContents; problems: PreviewProblem[]; undecided: number }> = [];
            for (const name of sets) {
              const { sysId } = await manager.get(name);
              const { problems, undecided } = await manager.listProblems(sysId);
              plans.push({ contents: await manager.contents(sysId), problems, undecided });
            }
            const token = tokenOf(sn, plans);
            const ready = plans.every((p) => !p.undecided && p.contents.set.state === "previewed");
            if (confirm !== token || !ready) return { host: hostOf(sn), plans, token };
            const ids = plans.map((p) => p.contents.set.sysId);
            const options = { timeoutMs: changeTime(started, FOLLOW_MS), ...onProgress(extra) };
            return { host: hostOf(sn), plans, token, committed: ids.length > 1 ? await manager.commitOrdered(ids, options) : [await manager.commit(ids[0], options)] };
          },
          NO_RETRY
        );
        if (out.committed) return text(["Committed; read back:", ...out.committed.map(setLine)]);
        const open = out.plans.reduce((sum, p) => sum + p.undecided, 0);
        const waiting = out.plans.filter((p) => p.contents.set.state !== "previewed");
        const lines = [
          `On ${clean(out.host)}, in this order:`,
          ...out.plans.flatMap((p) => [setLine(p.contents.set), `  ${contentsLine(p.contents)}`]),
          confirm && confirm !== out.token ? mismatch.trim() : "Nothing was changed.",
          open || waiting.length
            ? `It cannot be committed yet: ${[...(open ? [`${open} undecided problem(s)`] : []), ...waiting.map((p) => `"${clean(p.contents.set.name)}" is ${clean(p.contents.set.state)}`)].join(", ")}.`
            : `To commit, pass the same sets and confirm: "${out.token}".`,
        ];
        return confirm ? failure(lines) : text(lines);
      } catch (error) {
        return changeFailure("commit_update_sets", error, LOOK);
      }
    }
  );
}

export function registerCompareUpdateSetsTool(server: McpServer): void {
  server.registerTool(
    "compare_update_sets",
    {
      annotations: annotationsFor("compare_update_sets"),
      title: "Compare Update Sets",
      description:
        "Whether the complete update sets of one instance arrived on another: matching, different (with what differs), not_committed, " +
        "missing, or unknown when something could not be read completely, which concludes nothing. Sets are found by their origin, not " +
        "their name. Compares updates as captured, not what the records hold now. Read-only.",
      inputSchema: {
        source_instance: z.string().min(1).describe("Auth alias of the instance where the sets were made."),
        instance: instanceParam.describe("Auth alias of the instance where they should have been committed."),
        since: z.string().max(30).optional().describe('Complete sets changed since then: "14d" (the default), "48h", or a UTC date "2026-05-01".'),
        sets: z.array(id("sys_id of a set on the source.")).min(1).max(100).optional().describe("Only these sets, instead of since."),
      },
    },
    async ({ source_instance, instance, since, sets }) => {
      if (since && sets) return failure(["Error (compare_update_sets): give since or sets, not both. Nothing was sent."]);
      try {
        const report = await withConnectionRetry(instance, (target) =>
          withConnectionRetry(source_instance, (source) => new UpdateSetComparison(source, target).compare({ ...(since ? { since } : {}), ...(sets ? { sets } : {}) }))
        );
        const count = new Map<string, number>();
        for (const s of report.sets) count.set(s.status, (count.get(s.status) ?? 0) + 1);
        const lines = report.sets.flatMap((s) => [
          `${s.status}: ${clean(s.name)} (${s.sysId}), changed ${clean(s.updatedOn)}${s.reason ? `: ${cleanMessage(s.reason)}` : ""}`,
          ...s.differences.slice(0, 30).map((d) => `  ${clean(d.name)}: ${d.kind}${d.fields ? ` (${d.fields.map(clean).join(", ")})` : ""}`),
          ...(s.differences.length > 30 ? [`  and ${s.differences.length - 30} more`] : []),
        ]);
        return text([
          `${report.sets.length} complete set(s) on ${clean(source_instance)}: ${[...count].map(([status, n]) => `${n} ${status}`).join(", ") || "none"}.`,
          ...report.notes,
          ...(lines.length ? [dataBlock(lines.join("\n"), "Update sets", "a shorter time")] : []),
        ]);
      } catch (error) {
        return failure([refused("compare_update_sets", error)]);
      }
    }
  );
}

export function registerRecaptureRecordTool(server: McpServer): void {
  server.registerTool(
    "recapture_record",
    {
      annotations: annotationsFor("recapture_record"),
      title: "Recapture Record",
      description:
        "Capture a record anew, in full, into the user's current update set, and check the capture against the record. For a record whose " +
        "capture is missing, old or partial, for example after an XML import. The record is not changed, and no capture is taken from " +
        "another set. The set must be the current one (see get_current_update_set and set_current_update_set), In progress and not a Default.",
      inputSchema: {
        instance: instanceParam,
        table: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).describe("The record's own class, for example sys_script."),
        sys_id: id("The record's sys_id."),
        update_set: id("sys_id of the user's current update set."),
      },
    },
    async ({ instance, table, sys_id, update_set }) => {
      try {
        const r = await withConnectionRetry(instance, (sn) => within(FOLLOW_MS, new WorkingSetManager(sn).recaptureRecord({ table, sysId: sys_id, updateSet: update_set })), NO_RETRY);
        return text([`Captured ${clean(r.name)} in ${clean(r.updateSet.name)} (${r.capture}); ${r.fields} fields match the record.`]);
      } catch (error) {
        // A refusal has its own advice; without an answer the capture may still be written.
        if ((error as { reason?: unknown } | null)?.reason !== "outcome_unknown") return workingSetErrorText("recapture_record", error);
        return changeFailure("recapture_record", error, "look at the update set with inspect_update_set first.");
      }
    }
  );
}
