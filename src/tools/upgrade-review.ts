import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CustomizationInventory, SkippedUpdateReview, type SkippedFinding, type SkippedReview } from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { readInstanceParam } from "../common/instance-param.js";
import { annotationsFor } from "../common/annotations.js";
import { changeFailure, changeLines, changeTime, confirmParam, failure, hostOf, mismatch, refused, tokenOf, versionLine } from "../common/plan-confirm.js";
import { clean, cleanMessage, dataBlock, text } from "../common/tool-text.js";
import { instanceParam } from "./working-set.js";

const findingId = z.string().regex(/^[0-9a-f]{32}$/, "a 32-character sys_id").describe("sys_id of the finding, from list_skipped_updates.");
const findingLine = (f: SkippedFinding): string => `${f.sysId} ${clean(f.dispositionLabel)}: ${clean(f.type)} "${clean(f.name)}" [${clean(f.updateName)}] by ${clean(f.upgrade.name)}`;

function reviewLines({ finding, revert, problem }: SkippedReview): string[] {
  if (!revert) return [findingLine(finding), `It cannot be reverted: ${cleanMessage(problem ?? "")}`];
  return [
    findingLine(finding),
    `In use (first): ${versionLine(revert.from)}`,
    `Installed (second): ${versionLine(revert.to)}`,
    ...(revert.drift.length ? [`WARNING: changed without a version, and overwritten by a revert: ${revert.drift.map(clean).join(", ")}.`] : []),
  ];
}
const changeBlock = (review: SkippedReview): string[] => (review.revert ? [dataBlock(changeLines(review.revert.changes).join("\n"), "Changes", "read sys_update_version")] : []);

export function registerListSkippedUpdatesTool(server: McpServer): void {
  server.registerTool(
    "list_skipped_updates",
    {
      annotations: annotationsFor("list_skipped_updates"),
      title: "List Skipped Updates",
      description:
        "Customized files that upgrades skipped and nobody reviewed yet; or, with finding, one of them with what going back to the installed " +
        "version would change. Decide with decide_skipped_update. Read-only.",
      inputSchema: {
        instance: readInstanceParam,
        finding: findingId.optional(),
        include_unchanged: z.boolean().default(false).describe("Also files whose skipped version equals what the instance has."),
        limit: z.number().int().min(1).max(500).default(50).describe("How many to return, 1 to 500."),
      },
    },
    async ({ instance, finding, include_unchanged, limit }) => {
      try {
        if (finding) {
          const review = await withConnectionRetry(instance, (sn) => new SkippedUpdateReview(sn).review(finding));
          return text([...reviewLines(review), ...changeBlock(review)]);
        }
        const { findings, hasMore } = await withConnectionRetry(instance, (sn) => new SkippedUpdateReview(sn).list({ limit, includeUnchanged: include_unchanged }));
        return text([`${findings.length} finding(s) to review.${hasMore ? " There are more." : ""}`, ...(findings.length ? [dataBlock(findings.map(findingLine).join("\n"), "Findings", "a smaller limit")] : [])]);
      } catch (error) {
        return failure([refused("list_skipped_updates", error)]);
      }
    }
  );
}

export function registerDecideSkippedUpdateTool(server: McpServer): void {
  server.registerTool(
    "decide_skipped_update",
    {
      annotations: annotationsFor("decide_skipped_update"),
      title: "Decide Skipped Update",
      description:
        "Decide about one customized file that an upgrade skipped. retain keeps the customization and marks the finding as reviewed. revert " +
        "goes back to the installed version, captured in the user's current update set and recorded for rollback, and marks the finding. " +
        "Without confirm it only shows what would change. Success is read back.\n\n" +
        "IMPORTANT: the decision is the user's; revert overwrites their customization. Show them the plan and call it with confirm only when " +
        "they agree. If the outcome is unknown, look at list_skipped_updates and list_record_versions; do not call it again to find out.",
      inputSchema: { instance: instanceParam, finding: findingId, decision: z.enum(["retain", "revert"]), confirm: confirmParam("record the decision") },
    },
    async ({ instance, finding, decision, confirm }) => {
      const started = Date.now();
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const upgrades = new SkippedUpdateReview(sn);
            const review = await upgrades.review(finding);
            const token = tokenOf(sn, [decision, review.finding, review.revert && [review.revert.from.sysId, review.revert.to.sysId, review.revert.changes, review.revert.drift]]);
            const possible = decision === "retain" || (review.revert !== null && review.finding.disposition === "4");
            if (confirm !== token || !possible) return { host: hostOf(sn), possible, review, token };
            return { host: hostOf(sn), possible, review, token, result: decision === "retain" ? await upgrades.retain(review) : await upgrades.revert(review, { timeoutMs: changeTime(started) }) };
          },
          { retry: false }
        );
        const { possible, review, result } = out;
        if (result) {
          const run = result.reverted?.executionId;
          return text([
            decision === "retain" ? "Marked as reviewed and retained; read back. The file was not changed." : "Reverted, and the finding is marked; read back. It is captured in the user's current update set.",
            ...(run ? [`Execution id: ${run} (rollback_script_execution can undo it).`] : []),
          ]);
        }
        const lines = [
          ...reviewLines(review),
          `On ${clean(out.host)}: ${decision === "retain" ? "retain changes only the finding, not the file." : "revert changes the file as shown below, from the first to the second."}`,
          `${confirm ? mismatch : "Nothing was changed. "}${possible ? `To ${decision}, pass confirm: "${out.token}".` : "This file cannot be reverted."}`,
          ...changeBlock(review),
        ];
        return confirm ? failure(lines) : text(lines);
      } catch (error) {
        const reverted = (error as { reason?: unknown } | null)?.reason === "reverted_not_marked";
        if (reverted) return failure([refused("decide_skipped_update", error), "The file WAS reverted. Do not call this again; tell the user that the finding still has to be marked."]);
        return changeFailure("decide_skipped_update", error, "look at list_skipped_updates and list_record_versions first.");
      }
    }
  );
}

export function registerListCustomizationsTool(server: McpServer): void {
  server.registerTool(
    "list_customizations",
    {
      annotations: annotationsFor("list_customizations"),
      title: "List Customizations",
      description:
        "Every customized file of an instance: who changed it, when and in which update set. modified files changed something an upgrade or " +
        "application installed; created ones were made on the instance. Says when not every file was read. Narrow it with application, " +
        "since or kind. Read-only.",
      inputSchema: {
        instance: readInstanceParam,
        application: z.string().regex(/^[A-Za-z0-9_]{1,40}$/).optional().describe("Only this application: global, a scope name or a sys_id."),
        kind: z.enum(["modified", "created"]).optional(),
        since: z.string().max(30).optional().describe('Only files changed since then: "30d", "48h", or a UTC date "2026-05-01".'),
        limit: z.number().int().min(1).max(1000).default(200).describe("How many files to list, 1 to 1000. The counts cover all of them."),
      },
    },
    async ({ instance, application, kind, since, limit }) => {
      try {
        const report = await withConnectionRetry(instance, (sn) => new CustomizationInventory(sn).list({ application, kind, since }));
        const files = report.customizations, byType = new Map<string, number>();
        for (const f of files) byType.set(f.type, (byType.get(f.type) ?? 0) + 1);
        const lines = files
          .slice(0, limit)
          .map((f) => `${f.kind}${f.deleted ? ", deleted" : ""}: ${clean(f.type)} "${clean(f.name)}" [${clean(f.updateName)}], ${clean(f.changedOn)} by ${clean(f.changedBy)} in ${clean(f.updateSet.name)}${f.openFindings.length ? `, skipped by an upgrade: ${f.openFindings.map(clean).join(", ")}` : ""}`);
        return text([
          `${files.length} file(s)${report.complete ? "" : `, INCOMPLETE: only ${report.read} of ${report.total} were read`}: ${files.filter((f) => f.kind === "modified").length} modified, ${files.filter((f) => f.kind === "created").length} created.`,
          `By type: ${[...byType].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([type, n]) => `${clean(type)} ${n}`).join(", ") || "none"}.`,
          ...(files.length > limit ? [`Listed below: the first ${limit}.`] : []),
          ...report.notes.filter((note) => !note.startsWith("Only ")),
          ...(lines.length ? [dataBlock(lines.join("\n"), "Customized files", "a smaller limit or a narrower search")] : []),
        ]);
      } catch (error) {
        return failure([refused("list_customizations", error)]);
      }
    }
  );
}
