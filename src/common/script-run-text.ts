import { z } from "zod";
import { clean, cleanMessage, text } from "./tool-text.js";

/** The `code` core puts on ScriptStoppedError. Matched, not imported, as for the scope error in execute-script.ts. */
const SCRIPT_STOPPED_CODE = "NEX_SCRIPT_STOPPED";

export const timeoutParam = (byDefault: string) =>
  z
    .number()
    .int()
    .min(1)
    .max(14_400)
    .optional()
    .describe(
      `Cancel the script on the instance after this many seconds. ${byDefault} What it wrote before a cancel stays. Many MCP ` +
        "clients give up on a request after 60 seconds; a script that is still running then goes on without anyone learning its " +
        "outcome, so give a limit under that when you can."
    );

interface ScriptOutcome {
  output: string[];
  executionHistoryId: string | null;
  rollbackRequested: boolean;
  platformError: string | null;
  cancelledByPlatform: boolean;
}

/** A finished run: its output first, then what a caller needs to undo it. A failed script is a tool error. */
export function scriptOutcome(result: ScriptOutcome) {
  const output = result.output.join("\n");
  const failed = result.platformError !== null || result.cancelledByPlatform;
  const notes = [
    ...(result.platformError ? ["The script failed (its error is in the output). What it wrote before that stays."] : []),
    ...(result.cancelledByPlatform ? ["The platform ended the script before it finished. What it wrote before that stays."] : []),
    ...(result.executionHistoryId ? [`Execution id: ${result.executionHistoryId}`] : []),
    ...(result.executionHistoryId && result.rollbackRequested ? ["Recorded for rollback: see preview_script_rollback to undo it."] : []),
  ];
  return { ...text([output.trim() ? output : "(Script produced no output)", ...(notes.length ? ["", ...notes] : [])]), ...(failed ? { isError: true } : {}) };
}

/** What is known about a stopped script, or undefined when `error` is something else. */
export function scriptStopText(error: unknown): string | undefined {
  const stopped = error as { code?: unknown; timeoutMs?: number; cancel?: { status?: string; message?: string }; result?: { output?: string[] } } | null;
  if (stopped?.code !== SCRIPT_STOPPED_CODE) return undefined;
  const status = stopped.cancel?.status ?? "failed";
  const known: Record<string, string> = {
    cancelled: "The instance cancelled it. What it wrote before that stays.",
    finished: `It finished before it could be cancelled. Its output:\n${(stopped.result?.output ?? []).join("\n") || "(none)"}`,
  };
  return (
    `The script did not finish in ${(stopped.timeoutMs ?? 0) / 1000} seconds (cancel: ${clean(status)}). ` +
    (known[status] ??
      `It may STILL BE RUNNING (${cleanMessage(stopped.cancel?.message ?? "")}). Do not run it again: look for it with list_transactions, ` +
        "and stop it with kill_transaction if the user agrees.")
  );
}
