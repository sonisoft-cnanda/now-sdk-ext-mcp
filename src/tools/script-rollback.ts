import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FixScriptRunner, ScriptRollbackManager, isPolicyRefusal, type FixScriptPlan, type ScriptRollbackPlan, type ServiceNowInstance } from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { annotationsFor } from "../common/annotations.js";
import { clean, cleanMessage, dataBlock, text } from "../common/tool-text.js";
import { scriptOutcome, scriptStopResult, timeoutParam } from "../common/script-run-text.js";
import { tokenOf } from "../common/plan-confirm.js";
import { instanceParam } from "./working-set.js";

const executionParam = z
  .string()
  .regex(/^[0-9a-f]{32}$/, "a 32-character sys_id")
  .describe("The execution id execute_script or run_fix_script returned (a sys_script_execution_history sys_id).");

function planLines(plan: ScriptRollbackPlan): string[] {
  return [
    `Script execution ${plan.executionId}, run by ${clean(plan.executedBy)} at ${clean(plan.started)} UTC (rollback context ${clean(plan.rollbackContext.number)}).`,
    `Recorded operations: ${plan.total}: ${plan.operations.map((o) => `${clean(o.table)} ${o.count} ${clean(o.operation)}`).join(", ")}.`,
  ];
}

const failure = (lines: string[]) => ({ ...text(lines), isError: true });
const messageOf = (error: unknown): string => cleanMessage(error instanceof Error ? error.message : String(error));
const refused = (tool: string, error: unknown): string => `Error (${tool}): ${isPolicyRefusal(error) ? "refused by policy: " : ""}${messageOf(error)}`;

/** Names exactly what was shown and where: a fix script edited afterwards, or the one on another instance, does not match. */
const planToken = (sn: ServiceNowInstance, plan: FixScriptPlan): string => tokenOf(sn, [plan.sysId, plan.scope, plan.recordForRollback, plan.script]);

/** Under the 60-second request timeout many MCP clients use, with room for the cancel to be confirmed. */
const FIX_SCRIPT_SECONDS = 40;

export function registerPreviewScriptRollbackTool(server: McpServer): void {
  server.registerTool(
    "preview_script_rollback",
    {
      annotations: annotationsFor("preview_script_rollback"),
      title: "Preview Script Rollback",
      description:
        "What undoing a background script run would revert: the recorded inserts, updates and deletes by table, who ran it and the " +
        "script. Only for a run made with record_for_rollback (or a fix script with that flag) that wrote something and was not " +
        "rolled back yet. Read-only. Undo it with rollback_script_execution.",
      inputSchema: { instance: instanceParam, execution_id: executionParam },
    },
    async ({ instance, execution_id }) => {
      try {
        const plan = await withConnectionRetry(instance, (sn) => new ScriptRollbackManager(sn).previewRollback(execution_id));
        return text([...planLines(plan), "Nothing was changed.", dataBlock(plan.script, "The script that ran", "read sys_script_execution_history")]);
      } catch (error) {
        return failure([refused("preview_script_rollback", error)]);
      }
    }
  );
}

export function registerRollbackScriptExecutionTool(server: McpServer): void {
  server.registerTool(
    "rollback_script_execution",
    {
      annotations: annotationsFor("rollback_script_execution"),
      title: "Roll Back Script Execution",
      description:
        "Undo a recorded background script run with the platform's own rollback: inserted records are deleted, updated ones restored, " +
        "deleted ones brought back with their sys_id. Records that anything else has changed since are left as they are. Needs the " +
        "admin role. Success is read back.\n\n" +
        "IMPORTANT: this changes records and cannot itself be undone. Call preview_script_rollback first, show the user what would be " +
        "reverted, and call this only when they agree. If the outcome is unknown, check the record the error names; never call it again " +
        "to find out.",
      inputSchema: {
        instance: instanceParam,
        execution_id: executionParam,
        confirm: z.string().regex(/^[0-9a-f]{32}$/).describe("The same execution_id again, to confirm."),
      },
    },
    async ({ instance, execution_id, confirm }) => {
      if (confirm !== execution_id) return failure(["Error (rollback_script_execution): confirm must repeat execution_id exactly. Nothing was sent."]);
      try {
        const result = await withConnectionRetry(
          instance,
          async (sn) => {
            const manager = new ScriptRollbackManager(sn);
            // Under the 60-second request timeout many MCP clients use, so an unfinished rollback is reported, not lost.
            return manager.runRollback(await manager.previewRollback(execution_id), { timeoutMs: 45_000 });
          },
          { retry: false }
        );
        return text(["Rolled back; read back as rolled_back.", ...planLines(result), "Records changed since by anything else were left as they are."]);
      } catch (error) {
        const unknown = (error as { code?: unknown } | null)?.code === "NEX_ROLLBACK_OUTCOME_UNKNOWN";
        return failure([
          refused("rollback_script_execution", error),
          ...(unknown ? ["OUTCOME UNKNOWN: it may have been rolled back. Do not call this again; read the record named above."] : []),
        ]);
      }
    }
  );
}

export function registerRunFixScriptTool(server: McpServer): void {
  server.registerTool(
    "run_fix_script",
    {
      annotations: annotationsFor("run_fix_script"),
      title: "Run Fix Script",
      description:
        "Run a stored fix script (sys_script_fix) now, unchanged, in its own scope and with its own \"Record for rollback\" setting. " +
        "Without confirm it only returns the script and how it would run. No fix script log is written, and customizations it makes are " +
        "captured in the user's current update set. It is cancelled on the instance at timeout_seconds. A fix that needs more than about " +
        "four minutes belongs in the platform's Run Fix Script.\n\n" +
        "IMPORTANT: the script changes data for real. Show the user the plan first and run it only when they agree.",
      inputSchema: {
        instance: instanceParam,
        identifier: z.string().min(1).max(200).describe("The fix script's sys_id or exact name."),
        confirm: z.string().regex(/^[0-9a-f]{16}$/).optional().describe("To run it: the confirm value the plan returned, which names the script as it was shown. Without it nothing runs."),
        timeout_seconds: timeoutParam(`Default ${FIX_SCRIPT_SECONDS}. Pass more only when the script needs it and your client waits that long.`),
      },
    },
    async ({ instance, identifier, confirm, timeout_seconds }) => {
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const runner = new FixScriptRunner(sn);
            const plan = await runner.plan(identifier);
            const token = planToken(sn, plan);
            if (confirm !== token) return { plan, token };
            return { plan, token, result: await runner.run(plan, { timeoutMs: (timeout_seconds ?? FIX_SCRIPT_SECONDS) * 1000 }) };
          },
          { retry: false }
        );
        const { plan } = out;
        if (!("result" in out) || !out.result) {
          const lines = [
            `Fix script "${clean(plan.name)}" (${clean(plan.sysId)}), scope ${clean(plan.scope)}, updated ${clean(plan.updatedOn)} UTC.`,
            `Record for rollback: ${plan.recordForRollback ? "yes" : "no, so a run could not be undone"}.`,
            (confirm ? "Nothing ran: confirm does not match this script, which may have been edited since it was shown. Show it to the user again. " : "Nothing ran. ") +
              `To run it, pass confirm: "${out.token}". It would be cancelled after ${timeout_seconds ?? FIX_SCRIPT_SECONDS} seconds.`,
            dataBlock(plan.script, "Fix script", "read sys_script_fix"),
          ];
          return confirm ? failure(lines) : text(lines);
        }
        return scriptOutcome({ ...out.result, rollbackRequested: plan.recordForRollback }, out.result.warnings);
      } catch (error) {
        return scriptStopResult(error) ?? failure([refused("run_fix_script", error)]);
      }
    }
  );
}
