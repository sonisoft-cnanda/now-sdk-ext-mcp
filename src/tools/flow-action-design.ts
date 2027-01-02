import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ActionDesigner, isPolicyRefusal, maskSensitiveOutputs, validateActionDefinition, type ActionDefinition, type ActionSaveResult } from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { readInstanceParam } from "../common/instance-param.js";
import { annotationsFor } from "../common/annotations.js";
import { clean, cleanMessage, dataBlock, text } from "../common/tool-text.js";
import { jsonBlock } from "../common/structured-redaction.js";
import {
  OPTIONAL_UPDATE_SET,
  SCOPE_ID,
  SYS_ID,
  captureLines,
  expectedUpdateSetRefusal,
  failure,
  failureFor,
  jsonObject,
  redactedInputRefusal,
  updateSetParam,
} from "../common/flow-authoring-text.js";
import { instanceParam } from "./working-set.js";

/**
 * Custom Flow Designer actions (sys_hub_action_type_definition) authored as one full definition, as Action Designer
 * saves them: step types, read, validate, create, update, test and delete. Saving a definition needs execute as well
 * as write (an action carries script steps), and so does a test run; a delete needs only write.
 *
 * Named with `flow_action` so they are not mistaken for UI actions (sys_ui_action), which the metadata tools write.
 */

const actionParam = z.string().regex(SYS_ID, "a 32-character sys_id").describe("The action's sys_hub_action_type_definition sys_id.");
const scopeParam = z.string().regex(SCOPE_ID, "global or a sys_scope sys_id").describe("The application scope: global or a sys_scope sys_id (list_scoped_apps).");
const DEFINITION_SHAPE =
  "A full action definition (JSON object): {name, description, inputs: [{name, type, ...}], outputs: [...], steps: [{cid, " +
  "step_type, inputs, outputs, extended_inputs, extended_outputs}]}. step_type comes from list_flow_action_step_types. Inside a " +
  "step, an action input is {{action.<name>}}; an action output takes a step output as {{step[<cid>].<output>}}.";
const SAVE_REQUIREMENTS = "Replace all [redacted] placeholders before saving. " + OPTIONAL_UPDATE_SET;

function saveLines(verb: string, r: ActionSaveResult): string[] {
  return [
    `${verb} custom action ${clean(String(r.definition.name ?? ""))} (${clean(r.sysId)}) in scope ${clean(r.scope)}.`,
    r.status === "verified"
      ? "Read back and verified: the saved definition matches what was sent."
      : "The save got no answer, but the one read-back matches what was sent (persisted after timeout).",
    ...captureLines(r.capture, r.captureContext),
    ...(r.warnings.length ? [`Warnings: ${r.warnings.slice(0, 10).map(cleanMessage).join(" | ")}`] : []),
    "It is not published: flows use it once it is (activate_flow_actions).",
  ];
}

export function registerListFlowActionStepTypesTool(server: McpServer): void {
  server.registerTool(
    "list_flow_action_step_types",
    {
      annotations: annotationsFor("list_flow_action_step_types"),
      title: "List Flow Action Step Types",
      description:
        "List the step types a custom action's steps are built from (Script, Create Record, REST, ...), live from the instance " +
        "for a scope. summary (default) gives each type's name and id; full gives the complete schemas to copy a step_type from. Read-only.",
      inputSchema: {
        instance: readInstanceParam,
        scope: scopeParam,
        view: z.enum(["summary", "full"]).optional().describe("Default summary."),
      },
    },
    async ({ instance, scope, view }) => {
      try {
        const types = await withConnectionRetry(instance, (sn) => new ActionDesigner(sn).getStepTypes(scope));
        if (view === "full") return text([`${types.length} step type(s).`, jsonBlock(types, "Step types", { narrower: "view summary" })]);
        const rows = types.map((t) => {
          const name = t.label ?? t.name ?? t.display_name ?? "";
          const id = t.sys_id ?? t.id ?? "";
          return `- ${clean(String(name))} (${clean(String(id))})`;
        });
        return text([`${types.length} step type(s); view full returns their schemas.`, dataBlock(rows.join("\n"), "Step types", "view summary")]);
      } catch (error) {
        return failureFor("list_flow_action_step_types", error);
      }
    }
  );
}

export function registerGetFlowActionDefinitionTool(server: McpServer): void {
  server.registerTool(
    "get_flow_action_definition",
    {
      annotations: annotationsFor("get_flow_action_definition"),
      title: "Get Flow Action Definition",
      description:
        "Read a custom action's full definition (metadata, inputs, outputs and steps) as the document update_flow_action takes: " +
        "change it and pass it back whole. Credential-like values (inputs or keys named like password, token, secret) are " +
        "replaced with \"[redacted]\": the result says so, and such a document must have them filled in before it is passed " +
        "back. Read-only. get_flow_definition with type action gives a summary instead.",
      inputSchema: { instance: readInstanceParam, sys_id: actionParam, scope: scopeParam.optional() },
    },
    async ({ instance, sys_id, scope }) => {
      try {
        const definition = await withConnectionRetry(instance, (sn) => new ActionDesigner(sn).getDefinition(sys_id, scope));
        return text([
          `Custom action ${clean(String(definition.name ?? ""))} (${sys_id}): ${definition.inputs.length} input(s), ${definition.outputs.length} output(s), ${definition.steps.length} step(s).`,
          jsonBlock(definition, "Action definition", {
            passBackTo: "update_flow_action",
            narrower: "none exists (the definition is one document); edit this action in Action Designer instead",
          }),
        ]);
      } catch (error) {
        return failureFor("get_flow_action_definition", error);
      }
    }
  );
}

export function registerValidateFlowActionDefinitionTool(server: McpServer): void {
  server.registerTool(
    "validate_flow_action_definition",
    {
      annotations: annotationsFor("validate_flow_action_definition"),
      title: "Validate Flow Action Definition",
      description:
        "Check a custom action definition's structure before create_flow_action or update_flow_action, without contacting the " +
        `instance. ${DEFINITION_SHAPE} Reports the first broken rule's path.`,
      inputSchema: {
        definition: jsonObject("The definition to check."),
        sys_id: actionParam.optional().describe("For an update: the action it must belong to."),
        scope: scopeParam.optional(),
      },
    },
    async ({ definition, sys_id, scope }) => {
      try {
        validateActionDefinition(definition, { ...(sys_id ? { sysId: sys_id } : {}), ...(scope ? { scope } : {}) });
        return text(["The definition is structurally valid. Nothing was sent to the instance; step types and inputs are checked on save."]);
      } catch (error) {
        return failureFor("validate_flow_action_definition", error);
      }
    }
  );
}

export function registerCreateFlowActionTool(server: McpServer): void {
  server.registerTool(
    "create_flow_action",
    {
      annotations: annotationsFor("create_flow_action"),
      title: "Create Flow Action",
      description:
        `Create a custom Flow Designer action from a full definition, saved as Action Designer saves it (once, never retried), ` +
        `then read back and compared, and its update-set capture checked. ${DEFINITION_SHAPE} Check it first with ` +
        "validate_flow_action_definition. A failure after the action record exists leaves it in place and names it. Needs " +
        `execute: an action carries script steps. ${SAVE_REQUIREMENTS}`,
      inputSchema: { instance: instanceParam, scope: scopeParam, definition: jsonObject("The full definition."), update_set: updateSetParam },
    },
    async ({ instance, scope, definition, update_set }) => {
      const refusal = redactedInputRefusal("create_flow_action", "definition", definition);
      if (refusal) return refusal;
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const refused = await expectedUpdateSetRefusal(sn, update_set);
            if (refused) return { refused } as const;
            return { result: await new ActionDesigner(sn).createAction(scope, definition as unknown as ActionDefinition) } as const;
          },
          { retry: false }
        );
        if ("refused" in out) return failure([`Error (create_flow_action): ${out.refused}`]);
        return text(saveLines("Created", out.result));
      } catch (error) {
        return failureFor("create_flow_action", error, { mayHaveWritten: true });
      }
    }
  );
}

export function registerUpdateFlowActionTool(server: McpServer): void {
  server.registerTool(
    "update_flow_action",
    {
      annotations: annotationsFor("update_flow_action"),
      title: "Update Flow Action",
      description:
        "Replace a custom action's definition with a full document: start from get_flow_action_definition and change only " +
        "name, description, inputs, outputs or steps (state, snapshots, status ids and reserved __ outputs must stay). Preview " +
        "with validate_flow_action_definition. Saved once, never retried, read back and compared, capture checked. Needs " +
        `execute: an action carries script steps. A published action changes for flows only once activated again. ${SAVE_REQUIREMENTS}`,
      inputSchema: {
        instance: instanceParam,
        sys_id: actionParam,
        definition: jsonObject("The full definition, as get_flow_action_definition returned it, changed."),
        update_set: updateSetParam,
      },
    },
    async ({ instance, sys_id, definition, update_set }) => {
      const refusal = redactedInputRefusal("update_flow_action", "definition", definition);
      if (refusal) return refusal;
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const refused = await expectedUpdateSetRefusal(sn, update_set);
            if (refused) return { refused } as const;
            return { result: await new ActionDesigner(sn).updateAction(sys_id, definition as unknown as ActionDefinition) } as const;
          },
          { retry: false }
        );
        if ("refused" in out) return failure([`Error (update_flow_action): ${out.refused}`]);
        return text(saveLines("Updated", out.result));
      } catch (error) {
        return failureFor("update_flow_action", error, { mayHaveWritten: true });
      }
    }
  );
}

// Test errors can echo runtime values, even in providerMessage or state. Keep only known codes
// for remediation and a validated context ID for follow-up, never the original message or detail.
const TEST_ERROR_CODES = new Set([
  "invalid_input", "action_not_found", "scope_unknown", "scope_mismatch", "action_api_error",
  "action_identity_mismatch", "action_definition_incomplete", "definition_invalid", "action_test_dispatch_failed",
  "action_test_failed", "action_test_timeout", "action_test_read_failed", "action_test_outputs_missing", "action_test_outputs_invalid",
]);

function testFailure(error: unknown) {
  if (isPolicyRefusal(error)) return failure(["Error (test_flow_action): refused by policy. Nothing was sent."]);
  const e = error as { code?: unknown; detail?: { contextId?: unknown } } | null;
  const code = typeof e?.code === "string" && TEST_ERROR_CODES.has(e.code) ? e.code : undefined;
  const id = e?.detail?.contextId;
  const detail = typeof id === "string" && SYS_ID.test(id) ? { contextId: id } : {};
  // The shared remedies for these codes refer to paths or names we deliberately omit.
  if (code === "action_test_outputs_missing") {
    return failure([
      `Error (test_flow_action): ${code}: the run completed but declared outputs are missing.`,
      `Check the run in Action Designer${detail.contextId ? ` (context ${detail.contextId})` : ""} before retrying.`,
    ]);
  }
  if (code === "definition_invalid") {
    return failure([`Error (test_flow_action): ${code}: the test was not dispatched. Check the definition with validate_flow_action_definition.`]);
  }
  const safe = Object.assign(new Error("Action test error; details withheld to protect runtime values."), { code, detail });
  return failureFor("test_flow_action", safe, { mayHaveWritten: true });
}

export function registerTestFlowActionTool(server: McpServer): void {
  server.registerTool(
    "test_flow_action",
    {
      annotations: annotationsFor("test_flow_action"),
      title: "Test Flow Action",
      description:
        "Test-run a custom action with inputs, as Action Designer's Test button does. IMPORTANT: its steps really run (scripts " +
        "execute, records change). Only when the user asked. With wait, returns the outputs; password-typed, credential-named " +
        "and undeclared ones show [redacted]. " +
        "Testing does not require publishing the action.",
      inputSchema: {
        instance: instanceParam,
        sys_id: actionParam,
        inputs: jsonObject("Input values by input name."),
        wait: z.boolean().optional().describe("Wait for completion and read the outputs. Default false."),
        timeout_seconds: z.number().int().min(1).max(600).optional().describe("With wait. Default 45. The run is never cancelled."),
      },
    },
    async ({ instance, sys_id, inputs, wait, timeout_seconds }) => {
      try {
        const r = await withConnectionRetry(
          instance,
          (sn) => new ActionDesigner(sn).testAction({ actionSysId: sys_id, inputs, wait: wait === true, timeoutSeconds: timeout_seconds ?? 45 }),
          { retry: false }
        );
        const context = typeof r.contextId === "string" && SYS_ID.test(r.contextId) ? r.contextId : "unavailable";
        if (r.status === "dispatched") {
          return text([`Test of ${sys_id} dispatched, context ${context}. Check it with get_flow_context_status.`]);
        }
        // Classified by core from the definition that was sent to run; everything is masked when it says nothing.
        const outputs = maskSensitiveOutputs(r.outputs, r.sensitiveOutputs) ?? {};
        return text([
          `Test of ${sys_id} completed (read back from sys_flow_context ${context}).`,
          jsonBlock(outputs, "Action outputs", {
            alreadyRedacted: (r.sensitiveOutputs ?? Object.keys(outputs)).length,
            narrower: "read the run's values with get_flow_execution_details",
          }),
        ]);
      } catch (error) {
        return testFailure(error);
      }
    }
  );
}

export function registerDeleteFlowActionTool(server: McpServer): void {
  server.registerTool(
    "delete_flow_action",
    {
      annotations: annotationsFor("delete_flow_action"),
      title: "Delete Flow Action",
      description:
        "IMPORTANT: PERMANENTLY DELETES a custom action, then verifies the action is gone. The step instance check is " +
        "best effort: the result says when it could not be done. " +
        "Flows that use it break. The platform records the delete in your current update set (never switched by this tool). " +
        "Only when the user asked; read it first with get_flow_action_definition.",
      inputSchema: {
        instance: instanceParam,
        sys_id: actionParam,
        confirm: z.string().regex(SYS_ID).describe("The same sys_id again, to confirm."),
      },
    },
    async ({ instance, sys_id, confirm }) => {
      if (confirm !== sys_id) return failure(["Error (delete_flow_action): confirm must repeat sys_id exactly. Nothing was sent."]);
      try {
        const r = await withConnectionRetry(instance, (sn) => new ActionDesigner(sn).deleteAction(sys_id), { retry: false });
        return text([
          `Deleted custom action ${clean(r.sysId)} (scope ${clean(r.scope)}): read back as gone.`,
          r.stepInstancesRemaining.length
            ? `Step instances still pointing at it: ${r.stepInstancesRemaining.map(clean).join(", ")}.`
            : r.stepInstancesChecked === true
              ? "No step instances point at it any more."
              : "Step instances could NOT be checked: some may remain. Verify sys_hub_step_instance for the action and its snapshots.",
          ...(r.warnings.length ? [`Warnings: ${r.warnings.slice(0, 10).map(cleanMessage).join(" | ")}`] : []),
        ]);
      } catch (error) {
        return failureFor("delete_flow_action", error, { mayHaveWritten: true });
      }
    }
  );
}
