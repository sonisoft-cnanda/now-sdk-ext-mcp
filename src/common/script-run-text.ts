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

/**
 * A finished run: its output first, then what a caller needs to undo it. A failed script is a tool error.
 *
 * @param extra Lines for the caller, before the execution id
 */
export function scriptOutcome(result: ScriptOutcome, extra: string[] = []) {
  const output = result.output.join("\n");
  const failed = result.platformError !== null || result.cancelledByPlatform;
  const notes = [
    ...extra,
    ...(result.platformError ? ["The script failed (its error is in the output). What it wrote before that stays."] : []),
    ...(result.cancelledByPlatform ? ["The platform ended the script before it finished. What it wrote before that stays."] : []),
    ...(result.executionHistoryId ? [`Execution id: ${result.executionHistoryId}`] : []),
    ...(result.executionHistoryId && result.rollbackRequested ? ["Recorded for rollback: see preview_script_rollback to undo it."] : []),
  ];
  return { ...text([output.trim() ? output : "(Script produced no output)", ...(notes.length ? ["", ...notes] : [])]), ...(failed ? { isError: true } : {}) };
}

/**
 * The tool result for a script that was stopped by its timeout, or undefined when `error` is something else. One that
 * completed before the cancel took effect is an ordinary result: it ran, and must not look like something to repeat.
 *
 * @param afterCancel How the sentence about a cancelled script goes on
 */
export function scriptStopResult(error: unknown, afterCancel = ", so check the records before running it again.") {
  const stopped = error as { code?: unknown; timeoutMs?: number; cancel?: { status?: string; message?: string }; result?: ScriptOutcome } | null;
  if (stopped?.code !== SCRIPT_STOPPED_CODE) return undefined;
  const status = stopped.cancel?.status ?? "failed";
  const seconds = (stopped.timeoutMs ?? 0) / 1000;
  if (status === "finished" && stopped.result) {
    return scriptOutcome(stopped.result, [`It took longer than ${seconds} seconds but completed before it could be cancelled. It ran: do not run it again.`]);
  }
  const known =
    status === "cancelled"
      ? `The instance cancelled it. What it wrote before that stays${afterCancel}`
      : `It may STILL BE RUNNING (${cleanMessage(stopped.cancel?.message ?? "")}). Do not run it again: look for it with list_transactions, ` +
        "and stop it with kill_transaction if the user agrees.";
  return { ...text([`The script did not finish in ${seconds} seconds (cancel: ${clean(status)}). ${known}`]), isError: true };
}
