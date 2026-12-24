import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BackgroundScriptExecutor } from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { annotationsFor } from "../common/annotations.js";
import { scriptOutcome, scriptStopText, timeoutParam } from "../common/script-run-text.js";

/** The `code` core puts on ScriptScopeError. */
const SCRIPT_SCOPE_ERROR_CODE = "NEX_SCRIPT_SCOPE_UNAVAILABLE";

/**
 * Registers the execute_script tool on the MCP server.
 *
 * This tool executes JavaScript on a ServiceNow instance via Scripts - Background
 * (the /sys.scripts.do endpoint). It mirrors the behavior of the CLI's `exec` command.
 */
export function registerExecuteScriptTool(server: McpServer): void {
  server.registerTool(
    "execute_script",
    {
      annotations: annotationsFor("execute_script"),
      title: "Execute Background Script",
      description:
        "Execute JavaScript on a ServiceNow instance using Scripts - Background " +
        "(the /sys.scripts.do endpoint). The script runs server-side with full " +
        "GlideSystem API access (gs, GlideRecord, GlideAggregate, GlideDateTime, " +
        "GlideUser, etc.). Use gs.info() to produce output (gs.print() also works in global, but prints nothing in a scoped app).\n\n" +
        "SCOPE BEHAVIOR: Scripts execute within the specified application scope. " +
        "When running in a scoped app (e.g., scope: 'x_myapp_custom'), you can " +
        "reference that scope's Script Includes and classes directly by name " +
        "(e.g., MyUtil.doSomething()) without fully-qualifying them. When running " +
        "in global scope, scoped classes must be fully-qualified " +
        "(e.g., x_myapp_custom.MyUtil.doSomething()). Only 'global' and applications " +
        "developed on the instance (sys_app) can be used; installed store apps " +
        "(sys_store_app) cannot — run in global and call their APIs fully-qualified. " +
        "In a scoped app, use gs.info() for output: gs.print() is global-only.\n\n" +
        "IMPORTANT: This executes code directly on the ServiceNow instance. " +
        "Always review scripts before execution and prefer read-only operations " +
        "unless modification is explicitly intended. For a script that changes records, set " +
        "record_for_rollback so the change can be undone (preview_script_rollback, rollback_script_execution). " +
        "A script that fails keeps what it wrote before failing. It is never retried automatically.",
      inputSchema: {
        instance: z
          .string()
          .optional()
          .describe(
            "The ServiceNow instance auth alias to execute the script on. " +
            'This is the alias configured via `now-sdk auth --add` (e.g., ' +
            '"myinstance", "prod", "test"). The user will typically refer to ' +
            "this by name when saying things like \"on my myinstance instance\". " +
            "If not provided, falls back to the SN_AUTH_ALIAS environment variable."
          ),
        script: z
          .string()
          .describe(
            "The JavaScript code to execute on the ServiceNow instance. " +
            "Use gs.info() (or, in global only, gs.print()) to output results — these are the only " +
            "ways to capture output from background scripts. The script runs in " +
            "the server-side Rhino engine with access to all ServiceNow server-side " +
            "APIs: GlideRecord, GlideAggregate, GlideDateTime, GlideUser, " +
            "gs.getUser(), gs.now(), GlideSysAttachment, and more. " +
            "Scripts execute with the permissions of the authenticated user."
          ),
        scope: z
          .string()
          .default("global")
          .describe(
            "The application scope to execute the script in. Accepts:\n" +
            '- "global" — the Global scope.\n' +
            '- The scope of an application developed on the instance (a sys_app, e.g. ' +
            '"x_myapp_custom") — resolved to its sys_id via the sys_app table. ' +
            "Installed store apps (sys_store_app) are rejected with an explanation.\n" +
            "- A sys_id directly (32-character hex string) if already known.\n\n" +
            'Defaults to "global". Set this to the target app scope when you need ' +
            "to access scoped Script Includes, Business Rules, or other scoped " +
            "artifacts by their unqualified names."
          ),
        params: z
          .record(z.string())
          .optional()
          .describe(
            "Optional key-value pairs for parameter substitution in the script. " +
            "Every occurrence of {paramName} in the script text will be replaced " +
            "with the corresponding value before execution. Useful for safely " +
            "injecting dynamic values without string concatenation in the script. " +
            'Example: { "table": "incident", "field": "priority" } replaces ' +
            "{table} and {field} in the script."
          ),
        record_for_rollback: z
          .boolean()
          .optional()
          .describe("Record what the script changes so the run can be undone. Default false."),
        timeout_seconds: timeoutParam("No limit by default."),
      },
    },
    async ({ instance, script, scope, params, record_for_rollback, timeout_seconds }) => {
      try {
        // Apply parameter substitutions if provided
        let processedScript = script;
        if (params && Object.keys(params).length > 0) {
          for (const [key, value] of Object.entries(params)) {
            const placeholder = `{${key}}`;
            processedScript = processedScript.split(placeholder).join(value);
          }
        }

        // Not retried: when the connection fails the script may have run, and a second run would apply its writes twice.
        const result = await withConnectionRetry(
          instance,
          async (snInstance) => {
            const executor = new BackgroundScriptExecutor(snInstance, scope);
            return await executor.executeScript(processedScript, scope, snInstance, {
              ...(record_for_rollback ? { recordForRollback: true } : {}),
              ...(timeout_seconds ? { timeoutMs: timeout_seconds * 1000 } : {}),
            });
          },
          { retry: false }
        );

        if (!result.output.some((line) => line.trim())) {
          const outcome = scriptOutcome(result);
          if (!("isError" in outcome)) {
            outcome.content[0].text += "\nIf you expected output, use gs.info(), or in global gs.print() (it prints nothing in a scoped app).";
          }
          return outcome;
        }
        return scriptOutcome(result);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error);
        // An unusable scope (store app, typo, …) fails before the script is sent, and
        // core's message already says why and what to do — say that, not "error
        // executing script", which reads as if the script itself ran and failed.
        // Matched by code, not by importing ScriptScopeError, so an older core
        // without that export cannot break this module at load.
        const isScopeError =
          (error as { code?: unknown } | null)?.code === SCRIPT_SCOPE_ERROR_CODE;
        const stopped = scriptStopText(error);
        return {
          content: [
            {
              type: "text" as const,
              text: isScopeError
                ? `Script not run. ${message}`
                : (stopped ?? `Error executing script: ${message}`),
            },
          ],
          isError: true,
        };
      }
    }
  );
}
