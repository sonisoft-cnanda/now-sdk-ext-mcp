import { createHash } from "node:crypto";
import { z } from "zod";
import { isPolicyRefusal, type PayloadRecordChange, type RecordVersion } from "@sonisoft/now-sdk-ext-core";
import { scriptStopResult } from "./script-run-text.js";
import { clean, cleanMessage, text } from "./tool-text.js";

/** For tools that first return a plan and change something only with the confirm value that names exactly that plan. */

export const confirmParam = (what: string) => z.string().regex(/^[0-9a-f]{16}$/).optional().describe(`To ${what}: the confirm value this tool returned with the plan. Without it nothing is changed.`);

/**
 * Many MCP clients give up after 60 seconds, and then the outcome of a change is lost. So planning and changing share this
 * budget, which leaves time to confirm a cancel (15 seconds) and to read the result back.
 */
const CHANGE_MS = 35_000;
const MIN_CHANGE_MS = 5_000;

export const failure = (lines: string[]) => ({ ...text(lines), isError: true });
export const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
export const refused = (tool: string, error: unknown): string =>
  `Error (${tool}): ${isPolicyRefusal(error) ? "refused by policy: " : ""}${cleanMessage(error instanceof Error ? error.message : String(error))}`;
/** What is left of the budget for the change itself. */
export function changeTime(started: number, budget = CHANGE_MS): number {
  const left = budget - (Date.now() - started);
  if (left < MIN_CHANGE_MS) throw new Error("Planning took so long that the outcome of the change might be lost. Nothing was changed; try again when the instance is less busy.");
  return left;
}
/** Names exactly the plan that was shown: when anything in it is different, it does not match. */
export const tokenOf = (plan: unknown): string => createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 16);
export const mismatch = "Nothing was changed: confirm does not match, so what would change is not what was shown. Show the user this plan again. ";

/** A failed change. One whose outcome is not known says so in words of its own, whatever the message was cut to. */
export function changeFailure(tool: string, error: unknown, look: string) {
  const advice = `OUTCOME UNKNOWN: it may have been applied. Do not call this again; ${look}`;
  const stopped = scriptStopResult(error, ".");
  if (stopped) return failure([stopped.content[0].text, advice]);
  const unknown = codeOf(error) === "NEX_ROLLBACK_OUTCOME_UNKNOWN" || (error as { reason?: unknown } | null)?.reason === "outcome_unknown";
  return failure([refused(tool, error), ...(unknown ? [advice] : [])]);
}

export const versionLine = (v: RecordVersion): string =>
  `${v.number || "-"}. ${clean(v.createdOn)} by ${clean(v.createdBy)}, ${clean(v.state)}, from ${clean(v.source.name || v.source.table)}${v.revertedFrom ? `, reverted from ${v.revertedFrom}` : ""} (${v.sysId})`;

export function changeLines(changes: PayloadRecordChange[]): string[] {
  return changes.flatMap((c) => [
    `${c.status}: ${clean(c.table)} ${c.sysId} "${clean(c.label)}"`,
    ...c.fields.flatMap((f) => {
      if (f.status !== "changed") return [`  ${f.field}: only in the ${f.status === "added" ? "second" : "first"}: ${f.after ?? f.before ?? ""}`];
      if (f.lines) return [`  ${f.field}:`, ...f.lines.changes.map((l) => `    ${l.op}${l.line} ${l.text}`)];
      return [`  ${f.field}: ${f.before ?? ""} -> ${f.after ?? ""}`];
    }),
  ]);
}
