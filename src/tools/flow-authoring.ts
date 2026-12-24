import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  FlowAuthoringManager,
  FlowCopier,
  FlowExecutionReporter,
  FlowExecutionSettings,
  FlowHealth,
  FlowManifestExporter,
  FlowManifestUpdater,
  FlowPublisher,
  FlowRecordTester,
  FlowRemover,
  FlowSafeEdit,
  FlowWhy,
  REDACTED,
  maskSensitiveChanges,
  redactMessage,
  toCreateManifest,
  type CreateFlowFromManifestResult,
  type FlowCheck,
  type FlowManifest,
  type FlowManifestUpdateResult,
  type FlowTestOutcome,
  type FlowVersionRecord,
} from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { annotationsFor } from "../common/annotations.js";
import { clean, cleanMessage, dataBlock, fenceData, text } from "../common/tool-text.js";
import { jsonBlock, redactStructured } from "../common/structured-redaction.js";
import {
  QUERY_SAFE_NAME,
  RECORD_IDENTIFIER,
  SCOPE_ID,
  SYS_ID,
  captureLines,
  expectedUpdateSetRefusal,
  failure,
  failureFor,
  flowParam,
  jsonObject,
  manifestQueryProblem,
  updateSetParam,
  updateSetRequiredParam,
} from "../common/flow-authoring-text.js";
import { instanceParam } from "./working-set.js";

/**
 * Flow Designer authoring and lifecycle: create a flow from a manifest, plan and apply an update, export, publish,
 * health and "why did it (not) run", run reports, record test runs, execution settings, a verified copy, delete, and
 * the edit lock. Every write goes through core's authoring classes, which read back what they wrote and check the
 * update set that captured it; each result here says which facts were read back and which were only acknowledged.
 *
 * Writes are never replayed after a transport error (retry: false): a second create or publish would be a second
 * write. Policy refusals come back as "refused by policy" results (see failureFor), never as a cleanup hint.
 */

const NEVER_SWITCHES = "The update set is never switched by this tool: select an In progress set first (set_current_update_set).";
const RUNS_FOR_REAL = "This runs the flow for real: records it creates or changes are kept.";

type Guarded<T> = { refused: string } | { result: T };

const manifestParam = jsonObject(
  "The flow as a manifest (JSON object): name, scope (global or a sys_scope sys_id), type (flow or subflow), trigger " +
    "({type, table, condition}), actions ([{order, type, inputs}]), logic, subflows, flowVariables, stages, errorHandling; " +
    "subflows also take inputs and outputs. Action type is a display name or sys_id; inputs are keyed by declared input " +
    "name. Pills: {{Created_1.current.number}} (trigger), {{step_<order>.<output>}} (an earlier step), {{subflow.<input>}}. " +
    "Unknown keys are refused. export_flow with for_create returns one from an existing flow."
);

function versionLine(version: FlowVersionRecord | null | undefined): string[] {
  return version ? [`Version: ${clean(version.type)} ${clean(version.sysId)} (read back from sys_hub_flow_version).`] : [];
}

/** A manifest whose lookup names could run a script or widen a query: refused before connecting. */
function manifestRefusal(tool: string, manifest: Record<string, unknown>) {
  const problem = manifestQueryProblem(manifest);
  return problem ? failure([`Error (${tool}): invalid_input: the manifest's ${problem}. Nothing was sent.`]) : undefined;
}

function warningLines(warnings: string[] | undefined): string[] {
  return warnings?.length ? [`Warnings: ${warnings.slice(0, 10).map(cleanMessage).join(" | ")}`] : [];
}

// ---------------------------------------------------------------- create

function createFailure(result: CreateFlowFromManifestResult) {
  const disposition: Record<string, string> = {
    not_created: "No draft was created: nothing was written.",
    ambiguous: "The create call had no clear answer: a draft may exist. Look for it by name (query_table on sys_hub_flow) before retrying.",
    removed: "The draft was created, its content never saved, and it was deleted again (read back as gone).",
    removal_failed: "The draft's content was never saved, but its delete was not confirmed: it may be left over. Delete it with delete_flow.",
    kept: "The draft was kept because its content was (or may have been) saved: inspect it with get_flow_definition, delete it with delete_flow.",
  };
  const lines = [
    `Error (create_flow): stopped at stage ${clean(result.stage)}: ${cleanMessage(result.errorMessage ?? "")}`,
    ...(result.draftDisposition ? [disposition[result.draftDisposition] ?? `Draft: ${clean(result.draftDisposition)}`] : []),
    ...(result.flowSysId ? [`Draft sys_id: ${clean(result.flowSysId)}`] : []),
    ...(result.sameNameFlows?.length
      ? [`Flows with that exact name: ${result.sameNameFlows.map((f) => `${clean(f.sysId)} (${clean(f.status)})`).join(", ")}`]
      : []),
    ...(result.verificationProblems?.length ? [`Read-back problems: ${result.verificationProblems.slice(0, 10).map(cleanMessage).join(" | ")}`] : []),
    ...(result.editLock ? [`Edit lock: ${clean(result.editLock.status)}`] : []),
    ...warningLines(result.warnings),
  ];
  return failure(lines);
}

export function registerCreateFlowTool(server: McpServer): void {
  server.registerTool(
    "create_flow",
    {
      annotations: annotationsFor("create_flow"),
      title: "Create Flow From Manifest",
      description:
        "Create a draft Flow Designer flow or subflow, with its trigger and every step, from one manifest, the way Flow " +
        "Designer saves it. Everything is resolved before the first write (trigger, action types, subflows, data pills), so a " +
        "bad manifest writes nothing. Then: one draft, one content save, read back and verified, an Autosave version, the " +
        "edit lock released, and update-set capture checked. The draft does not run until publish_flow. Preview with " +
        `dry_run: true (plans and reads, writes nothing). update_set is required: the sys_id of your current update set ` +
        `(get_current_update_set), checked before anything is written. ${NEVER_SWITCHES} A Default or closed update set is refused.`,
      inputSchema: {
        instance: instanceParam,
        manifest: manifestParam,
        dry_run: z.boolean().optional().describe("Plan everything, write nothing. Default false."),
        update_set: updateSetRequiredParam,
      },
    },
    async ({ instance, manifest, dry_run, update_set }) => {
      const refusal = manifestRefusal("create_flow", manifest);
      if (refusal) return refusal;
      try {
        const out = await withConnectionRetry<Guarded<CreateFlowFromManifestResult>>(
          instance,
          async (sn) => {
            const refused = await expectedUpdateSetRefusal(sn, update_set);
            if (refused) return { refused };
            return { result: await new FlowAuthoringManager(sn).createFlowFromManifest(manifest as unknown as FlowManifest, { dryRun: dry_run === true }) };
          },
          { retry: false }
        );
        if ("refused" in out) return failure([`Error (create_flow): ${out.refused}`]);
        const result = out.result;
        if (!result.success) return createFailure(result);
        if (dry_run) {
          const plan = result.plan;
          return text([
            `Dry run of ${result.type} ${clean(result.name)}: planned, nothing was written. ${plan?.steps.length ?? 0} step(s)` +
              `${plan?.trigger ? `, trigger ${clean(plan.trigger.definition.name)}` : ""}.`,
            ...warningLines(plan?.warnings),
            "Create it by calling again without dry_run.",
            jsonBlock({ steps: plan?.steps, trigger: plan?.trigger && { name: plan.trigger.definition.name, condition: plan.trigger.condition } }, "Creation plan", {
              narrower: "a manifest with fewer steps",
            }),
          ]);
        }
        return text([
          `Created ${result.type} ${clean(result.name)} (${clean(result.flowSysId)}) as a draft: it does not run until publish_flow.`,
          `Read back and verified: the trigger, ${result.steps?.length ?? 0} step(s), variables, stages and data pills as sent (stage ${clean(result.stage)}).`,
          ...versionLine(result.version),
          `Edit lock: ${clean(result.editLock?.status ?? "unknown")}.`,
          ...captureLines(result.capture, result.captureContext),
          ...warningLines(result.warnings),
          jsonBlock({ flowSysId: result.flowSysId, trigger: result.trigger, steps: result.steps, version: result.version }, "Created flow", {
            narrower: "export_flow for the whole manifest",
          }),
        ]);
      } catch (error) {
        return failureFor("create_flow", error, { mayHaveWritten: dry_run !== true });
      }
    }
  );
}

// ---------------------------------------------------------------- update

function planBlock(result: FlowManifestUpdateResult): string {
  // Only the planner saw the exact revision behind these values. It masks both sides of each sensitive change.
  const changes = maskSensitiveChanges(result.changes);
  return jsonBlock({ changes, keptSteps: result.keptSteps, keptValues: result.keptValues }, "Planned changes", {
    indent: 1,
    alreadyRedacted: changes.filter((change) => change.sensitive).length * 2,
    narrower: "a smaller manifest",
  });
}

const updateDescriptionCommon =
  "The manifest is a partial one ({trigger: {condition: 'priority=2'}}) or a whole export_flow result edited. It is reduced " +
  "against the saved flow to the smallest change: an unchanged manifest writes nothing; a whole-flow manifest (one with " +
  "name or type) keeps the steps it leaves out (listed as kept) and deletes only steps named in deleteSteps (by order). " +
  "Changing the trigger type, a logic block's values group in place, or existing flow variables is refused. A published or " +
  "active flow is refused unless allow_published: true, which edits only its working definition: what runs does not change " +
  "until publish_flow. Sensitive changes show [redacted] for both before and after.";

export function registerPlanFlowUpdateTool(server: McpServer): void {
  server.registerTool(
    "plan_flow_update",
    {
      annotations: annotationsFor("plan_flow_update"),
      title: "Plan Flow Update",
      description:
        `Preview what update_flow would change on a flow: the change list (before and after), the steps and values a whole ` +
        `manifest leaves out (kept, never deleted), and warnings. Nothing is locked or written. ${updateDescriptionCommon}`,
      inputSchema: {
        instance: instanceParam,
        flow: flowParam,
        manifest: manifestParam,
        allow_published: z.boolean().optional().describe("Plan an edit of a published or active flow's working definition. Default false."),
      },
    },
    async ({ instance, flow, manifest, allow_published }) => {
      const refusal = manifestRefusal("plan_flow_update", manifest);
      if (refusal) return refusal;
      try {
        const result = await withConnectionRetry(instance, (sn) =>
          new FlowManifestUpdater(sn).updateFlowFromManifest(flow, manifest, { preview: true, allowPublished: allow_published === true })
        );
        return text([
          `Plan for ${clean(result.flow.name)} (${clean(result.flow.sysId)}, ${clean(result.flow.status)}${result.flow.active ? ", active" : ""}): ` +
            (result.unchanged ? "no differences, update_flow would write nothing." : `${result.changes.length} change(s).`) +
            " Nothing was locked or written.",
          ...warningLines(result.warnings),
          planBlock(result),
        ]);
      } catch (error) {
        return failureFor("plan_flow_update", error);
      }
    }
  );
}

export function registerUpdateFlowTool(server: McpServer): void {
  server.registerTool(
    "update_flow",
    {
      annotations: annotationsFor("update_flow"),
      title: "Update Flow From Manifest",
      description:
        `Change an existing flow from a manifest, under Flow Designer's edit lock, and prove by read-back that only the ` +
        `requested parts changed; then an Autosave version, the lock released, and update-set capture checked. Preview first ` +
        `with plan_flow_update, the read-only tool (a read-only session cannot call update_flow at all, even to preview). ` +
        `${updateDescriptionCommon} update_set is required unless preview: the sys_id of your current update set ` +
        `(get_current_update_set). Never publishes, retries or rolls back. ${NEVER_SWITCHES}`,
      inputSchema: {
        instance: instanceParam,
        flow: flowParam,
        manifest: manifestParam,
        allow_published: z
          .boolean()
          .optional()
          .describe("Edit a published or active flow's working definition (the published snapshot keeps running). Default false."),
        preview: z
          .boolean()
          .optional()
          .describe("Return the plan without locking or writing. Default false. Read-only callers use plan_flow_update instead."),
        update_set: updateSetParam.describe(
          "Required unless preview: the sys_id of the update set this change must be captured in (get_current_update_set). " +
            "Refused before anything is written when it is not your current update set. This tool never switches it: " +
            "select one first with set_current_update_set."
        ),
      },
    },
    async ({ instance, flow, manifest, allow_published, preview, update_set }) => {
      if (!preview && !update_set) {
        return failure([
          "Error (update_flow): give update_set, the sys_id of your current update set (get_current_update_set), so the " +
            "change is checked against it before anything is written. Nothing was sent.",
        ]);
      }
      const refusal = manifestRefusal("update_flow", manifest);
      if (refusal) return refusal;
      try {
        const out = await withConnectionRetry<Guarded<FlowManifestUpdateResult>>(
          instance,
          async (sn) => {
            const refused = preview ? undefined : await expectedUpdateSetRefusal(sn, update_set);
            if (refused) return { refused };
            return {
              result: await new FlowManifestUpdater(sn).updateFlowFromManifest(flow, manifest, {
                preview: preview === true,
                allowPublished: allow_published === true,
              }),
            };
          },
          { retry: false }
        );
        if ("refused" in out) return failure([`Error (update_flow): ${out.refused}`]);
        const result = out.result;
        const name = `${clean(result.flow.name)} (${clean(result.flow.sysId)})`;
        if (result.unchanged) return text([`No differences for ${name}: nothing was locked or written.`, ...warningLines(result.warnings)]);
        if (result.preview) {
          return text([`Preview for ${name}: ${result.changes.length} change(s). Nothing was locked or written.`, ...warningLines(result.warnings), planBlock(result)]);
        }
        const runtime = result.runtime
          ? [
              "Published flow: its runtime state (active, published snapshot and its digest, publish versions) read back unchanged; " +
                "the published snapshot keeps running until publish_flow.",
              ...result.runtime.designTimeChanges.map((c) => `Design-time change: ${clean(c.field)} ${clean(c.before)} -> ${clean(c.after)}.`),
            ]
          : [];
        return text([
          `Updated ${name}: ${result.changes.length} change(s) written.`,
          "Read back and verified: the requested parts changed and every other part is as before.",
          ...versionLine(result.version),
          `Edit lock: ${clean(result.lock)}.`,
          ...runtime,
          ...captureLines(result.capture, result.captureContext),
          ...warningLines(result.warnings),
          planBlock(result),
        ]);
      } catch (error) {
        return failureFor("update_flow", error, { mayHaveWritten: preview !== true });
      }
    }
  );
}

// ---------------------------------------------------------------- export

/**
 * Core 6.22 flattens step/trigger inputs to name -> value, losing even parameter.type=password2.
 * Another definition read might describe a different revision (especially on version fallback).
 * Keep the structure and declared non-password defaults, but never infer safety from a name or
 * value. Work on the final shape so this also covers actions moved into errorHandling by create.
 */
function maskExportInputs(source: FlowManifest): { manifest: FlowManifest; redacted: number } {
  const manifest = structuredClone(source);
  let redacted = 0;
  const mask = (values?: Record<string, unknown>) => {
    if (!values) return;
    for (const [key, value] of Object.entries(values)) {
      if (value === null || value === undefined || value === "") continue;
      values[key] = REDACTED;
      redacted++;
    }
  };
  mask(manifest.trigger?.inputs);
  for (const steps of [manifest.actions, manifest.errorHandling?.actions, manifest.subflows, manifest.subFlows]) {
    for (const step of steps ?? []) mask(step.inputs);
  }
  for (const blocks of [manifest.logic, manifest.flowLogics]) {
    for (const block of blocks ?? []) {
      mask(block.inputs);
      mask(block.values);
    }
  }
  // String is also the exporter's fallback when the source type was absent or unreadable.
  for (const field of [...(manifest.inputs ?? []), ...(manifest.outputs ?? [])]) {
    if (["integer", "boolean", "choice", "reference"].includes(field.type ?? "")) continue;
    if (field.defaultValue === undefined || field.defaultValue === null || field.defaultValue === "") continue;
    field.defaultValue = REDACTED;
    redacted++;
  }
  return { manifest, redacted };
}

export function registerExportFlowTool(server: McpServer): void {
  server.registerTool(
    "export_flow",
    {
      annotations: annotationsFor("export_flow"),
      title: "Export Flow As Manifest",
      description:
        "Export a saved flow or subflow as a manifest: the document create_flow takes and update_flow accepts (edit it and feed " +
        "it back, or create a copy on another instance). Action types are written by sys_id unless action_type_by is name. " +
        "Check unsupported constructs and warnings. Both modes mask untyped trigger and step inputs, logic assignments and " +
        "subflow defaults without a known safe type. Replace or omit [redacted] values before reuse. Read-only.",
      inputSchema: {
        instance: instanceParam,
        flow: flowParam,
        for_create: z
          .boolean()
          .optional()
          .describe("Turn a trailing Top Level Try / Catch into errorHandling, as create_flow takes it. Default false."),
        action_type_by: z.enum(["sys_id", "name"]).optional().describe("How action types are written. Default sys_id."),
        scope: z.string().regex(SCOPE_ID).optional().describe("The flow's scope (global or a sys_scope sys_id). Default: read from the flow."),
      },
    },
    async ({ instance, flow, for_create, action_type_by, scope }) => {
      try {
        const result = await withConnectionRetry(instance, (sn) =>
          new FlowManifestExporter(sn).export(flow, {
            ...(scope ? { scope } : {}),
            actionTypeBy: action_type_by === "name" ? "name" : "sysId",
          })
        );
        if (!result.success || !result.manifest) {
          return failure([
            `Error (export_flow): ${clean(result.failureReason ?? "unreadable")}: ${cleanMessage(result.errorMessage ?? "")}`,
            ...(result.failureReason === "not_found" ? ["No flow has that sys_id."] : []),
          ]);
        }
        const { manifest, redacted } = maskExportInputs(for_create ? toCreateManifest(result) : result.manifest);
        return text([
          `Exported ${clean(result.flow?.type ?? "flow")} ${clean(result.flow?.name)} (${clean(result.flow?.sysId)}) from ` +
            `${result.source === "version_payload" ? "its newest version row (the definition read failed)" : "its saved definition"}: ` +
            `${result.unsupported.length} unsupported construct(s), ${result.warnings.length} warning(s). Read-only.`,
          jsonBlock({ manifest, unsupported: result.unsupported, warnings: result.warnings }, "Flow manifest", {
            indent: 1,
            alreadyRedacted: redacted,
            passBackTo: for_create ? "create_flow" : "update_flow",
            narrower: "export one flow at a time and edit it in parts with plan_flow_update",
          }),
        ]);
      } catch (error) {
        return failureFor("export_flow", error);
      }
    }
  );
}

// ---------------------------------------------------------------- publish and activation

export function registerPublishFlowTool(server: McpServer): void {
  server.registerTool(
    "publish_flow",
    {
      annotations: annotationsFor("publish_flow"),
      title: "Publish Flow",
      description:
        "Publish (activate) a flow or subflow the way Flow Designer's Activate button does. IMPORTANT: the flow then starts " +
        "running on its trigger: every matching record from now on runs it, with its real effects. Only when the user asked. " +
        "Check it first with get_flow_health and test it with test_flow_with_record. Proven by read-back: active, its master " +
        "snapshot and a publish version row; then update-set capture. Never retried: an unanswered publish may have happened. " +
        `update_set is required: the sys_id of your current update set (get_current_update_set). ${NEVER_SWITCHES}`,
      inputSchema: { instance: instanceParam, flow: flowParam, update_set: updateSetRequiredParam },
    },
    async ({ instance, flow, update_set }) => {
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const refused = await expectedUpdateSetRefusal(sn, update_set);
            if (refused) return { refused } as const;
            return { result: await new FlowPublisher(sn).publish({ flowSysId: flow }) } as const;
          },
          { retry: false }
        );
        if ("refused" in out) return failure([`Error (publish_flow): ${out.refused}`]);
        const r = out.result;
        const lease = r.lease.status === "absent" ? "none held (read back)" : `${r.lease.status}: ${cleanMessage(r.lease.warning)}`;
        return text([
          `Published ${r.type} ${clean(r.flowSysId)}: it now runs on its trigger.`,
          `Read back: active, master snapshot ${clean(r.masterSnapshot)}, status ${clean(r.status)}.`,
          ...versionLine(r.version),
          `Edit lock: ${lease}.`,
          ...captureLines(r.capture, r.captureContext),
          ...warningLines(r.warnings),
        ]);
      } catch (error) {
        return failureFor("publish_flow", error, { mayHaveWritten: true });
      }
    }
  );
}

export function registerActivateFlowActionsTool(server: McpServer): void {
  server.registerTool(
    "activate_flow_actions",
    {
      annotations: annotationsFor("activate_flow_actions"),
      title: "Activate Flow Actions",
      description:
        "Publish custom Flow Designer actions in one call through the instance's flow activation endpoint " +
        "(check_flow_publish_readiness shows whether it exists). Flows that use them then run their new definition. Each " +
        "action's outcome is the instance's answer, not a read-back. Publish flows with publish_flow instead. Only when the user asked. " +
        "allow_script_fallback publishes through a background script, which needs execute permission: a session that denies " +
        "execute refuses it.",
      inputSchema: {
        instance: instanceParam,
        action_sys_ids: z.array(z.string().regex(SYS_ID)).min(1).max(20).describe("sys_hub_action_type_definition sys_ids."),
        allow_script_fallback: z
          .boolean()
          .optional()
          .describe("When the endpoint does not exist, publish through a background script instead (needs execute). Default false."),
      },
    },
    async ({ instance, action_sys_ids, allow_script_fallback }) => {
      try {
        const r = await withConnectionRetry(
          instance,
          (sn) => new FlowPublisher(sn).activateArtifacts({ actionSysIds: action_sys_ids, allowScriptFallback: allow_script_fallback === true }),
          { retry: false }
        );
        return {
          ...text([
            `Activation via ${r.via}${r.httpStatus ? ` (HTTP ${r.httpStatus})` : ""}: ${r.summary.succeeded} of ${r.summary.total} succeeded, ` +
              `${r.summary.failed} failed (as the instance answered; not read back).`,
            ...r.results.map(
              (e) => `- ${clean(e.sysId)} ${e.success ? "ok" : "FAILED"}${e.errorMessage ? `: ${cleanMessage(e.errorMessage)}` : ""}`
            ),
          ]),
          ...(r.summary.failed > 0 ? { isError: true } : {}),
        };
      } catch (error) {
        return failureFor("activate_flow_actions", error, { mayHaveWritten: true });
      }
    }
  );
}

// ---------------------------------------------------------------- health and diagnostics

function checkLines(checks: FlowCheck[]): string {
  return checks.map((c) => `- [${c.informational ? "info" : c.ok ? "ok" : "FAIL"}] ${clean(c.name)}: ${clean(c.detail)}`).join("\n");
}

export function registerGetFlowHealthTool(server: McpServer): void {
  server.registerTool(
    "get_flow_health",
    {
      annotations: annotationsFor("get_flow_health"),
      title: "Get Flow Health",
      description:
        "Can this flow actually run? Checks: published (a master snapshot), engine version 2, active, exactly one stored " +
        "trigger with a table, and a trigger condition that is not empty (an empty one never fires). Also returns the stored " +
        "trigger as saved (type, table, condition, inputs). Read-only. For one record, explain_flow_run says why it did or did not run.",
      inputSchema: { instance: instanceParam, flow: flowParam },
    },
    async ({ instance, flow }) => {
      try {
        const [status, trigger] = await withConnectionRetry(instance, async (sn) => {
          const health = new FlowHealth(sn);
          return Promise.all([health.getStatus(flow), health.getStoredTrigger(flow)]);
        });
        return text([
          `${clean(status.flow.type)} ${clean(status.flow.name)} (${clean(status.flow.sysId)}): ${status.ok ? "can run" : "CANNOT run as it is"}.`,
          fenceData(
            `${redactMessage(checkLines(status.checks))}\nStored trigger: ${JSON.stringify(redactStructured(trigger).value)}`,
            "Flow health",
            "ask for one flow at a time"
          ),
        ]);
      } catch (error) {
        return failureFor("get_flow_health", error);
      }
    }
  );
}

export function registerCheckFlowPublishReadinessTool(server: McpServer): void {
  server.registerTool(
    "check_flow_publish_readiness",
    {
      annotations: annotationsFor("check_flow_publish_readiness"),
      title: "Check Flow Publish Readiness",
      description:
        "Can this instance publish flows at all? Checks that the flow activation REST API and its activate_flows operation " +
        "exist (a missing one makes a deploy report success while every flow stays inert); the ServiceNow IDE plugin rows are " +
        "informational. Read-only.",
      inputSchema: { instance: instanceParam },
    },
    async ({ instance }) => {
      try {
        const r = await withConnectionRetry(instance, (sn) => new FlowHealth(sn).checkPublishReadiness());
        return text([`Publish readiness: ${r.ok ? "ready" : "NOT ready"}.`, dataBlock(checkLines(r.checks), "Readiness checks", "none")]);
      } catch (error) {
        return failureFor("check_flow_publish_readiness", error);
      }
    }
  );
}

export function registerExplainFlowRunTool(server: McpServer): void {
  server.registerTool(
    "explain_flow_run",
    {
      annotations: annotationsFor("explain_flow_run"),
      title: "Explain Flow Run",
      description:
        "Why did (or didn't) a record-triggered flow run for one record? Checks the flow's state, whether its trigger covers the " +
        "record's table (parent tables included), whether the trigger condition matches the record NOW (tested by the platform's " +
        "query engine, never run as a script; script and change-operator conditions are reported untested), and which runs " +
        "exist for the record. Verdict: eligible_now, would_not_run or undetermined, with reasons and what the evidence cannot " +
        "prove. Read-only.",
      inputSchema: {
        instance: instanceParam,
        flow: flowParam,
        record_table: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,159}$/, "a table name").describe("The record's table, e.g. incident."),
        record: z
          .string()
          .regex(RECORD_IDENTIFIER, "a 32-character sys_id or a record number: letters, digits, '-', '_' and '.' only")
          .describe(
            "The record's sys_id, or its number (e.g. INC0010001): letters, digits, '-', '_' and '.' only. For a record " +
              "known only by a name with spaces or other characters, find its sys_id first (query_table)."
          ),
        context_limit: z.number().int().min(1).max(50).optional().describe("Newest runs to list. Default 10."),
      },
    },
    async ({ instance, flow, record_table, record, context_limit }) => {
      // The schema already refuses it; checked again so no path can reach the instance with a query-capable value.
      if (!RECORD_IDENTIFIER.test(record)) {
        return failure(["Error (explain_flow_run): invalid_input: record must be a sys_id or a record number (letters, digits, '-', '_', '.'). Nothing was sent."]);
      }
      try {
        const r = await withConnectionRetry(instance, (sn) =>
          new FlowWhy(sn).explain({ flow, recordTable: record_table, record, ...(context_limit ? { contextLimit: context_limit } : {}) })
        );
        return text([
          `Verdict: ${r.verdict} for ${clean(r.record.table)} ${clean(r.record.sysId)}, flow ${clean(r.flow.name)} (${clean(r.flow.sysId)}); ` +
            `${r.executions.count} run(s) found for the record.`,
          jsonBlock(
            {
              reasons: r.reasons,
              state: r.state,
              trigger: r.trigger && { type: r.trigger.type, table: r.trigger.table, condition: r.trigger.condition, operations: r.trigger.operations },
              tableCoverage: r.tableCoverage,
              condition: r.condition,
              referenceComparisons: r.referenceComparisons,
              executions: r.executions,
              interpretation: r.interpretation,
            },
            "Flow run explanation",
            { indent: 1, narrower: "a lower context_limit" }
          ),
        ]);
      } catch (error) {
        return failureFor("explain_flow_run", error);
      }
    }
  );
}

export function registerListFlowExecutionsTool(server: McpServer): void {
  server.registerTool(
    "list_flow_executions",
    {
      annotations: annotationsFor("list_flow_executions"),
      title: "List Flow Executions",
      description:
        "List flow runs (sys_flow_context), newest first: of one flow, for one source record, or only unfinished ones. Then " +
        "get_flow_execution_report on a run says which step failed. Read-only.",
      inputSchema: {
        instance: instanceParam,
        flow: flowParam.optional(),
        source_record: z.string().regex(SYS_ID).optional().describe("Only runs triggered by this record (its sys_id)."),
        active_only: z.boolean().optional().describe("Only unfinished runs (queued, in progress, waiting, paused). Default false."),
        limit: z.number().int().min(1).max(100).optional().describe("Default 20."),
      },
    },
    async ({ instance, flow, source_record, active_only, limit }) => {
      try {
        const r = await withConnectionRetry(instance, (sn) =>
          new FlowExecutionReporter(sn).listFlowExecutions({
            ...(flow ? { flowSysId: flow } : {}),
            ...(source_record ? { sourceRecord: source_record } : {}),
            activeOnly: active_only === true,
            limit: limit ?? 20,
          })
        );
        if (!r.success) return failure([`Error (list_flow_executions): ${cleanMessage(r.errorMessage ?? "")}`]);
        if (r.executions.length === 0) return text(["No runs match. Widen the filters, or check the flow with get_flow_health."]);
        const rows = r.executions.map(
          (e) =>
            `- ${clean(e.sysId)} ${clean(e.state)} ${clean(e.createdUtc)} UTC${e.runTimeMs !== null ? `, ${e.runTimeMs} ms` : ""}: ${clean(e.name)}` +
            `${e.sourceRecord ? ` (record ${clean(e.sourceRecord)})` : ""}${e.errorMessage ? ` ! ${clean(e.errorMessage).slice(0, 200)}` : ""}`
        );
        return text([`${r.executions.length} run(s)${r.hasMore ? " (more exist: raise limit or narrow the filters)" : ""}.`, dataBlock(rows.join("\n"), "Flow runs", "a lower limit")]);
      } catch (error) {
        return failureFor("list_flow_executions", error);
      }
    }
  );
}

export function registerGetFlowExecutionReportTool(server: McpServer): void {
  server.registerTool(
    "get_flow_execution_report",
    {
      annotations: annotationsFor("get_flow_execution_report"),
      title: "Get Flow Execution Report",
      description:
        "Report one flow run: state and age, whether it ran the definition's latest snapshot, what step data its reporting level " +
        "kept (raise it with set_flow_settings), and the failed steps joined to their action and step. Read-only. " +
        "get_flow_execution_details and get_flow_logs show the raw step records and logs.",
      inputSchema: { instance: instanceParam, context_id: z.string().regex(SYS_ID).describe("The run's sys_flow_context sys_id.") },
    },
    async ({ instance, context_id }) => {
      try {
        const r = await withConnectionRetry(instance, (sn) => new FlowExecutionReporter(sn).getFlowExecutionReport(context_id));
        if (!r.success || !r.execution) return failure([`Error (get_flow_execution_report): ${cleanMessage(r.errorMessage ?? "")}`]);
        const e = r.execution;
        return text([
          `Run ${clean(e.sysId)} of ${clean(e.name)}: ${clean(e.state)}, ${r.failedSteps?.length ?? 0} failed step(s); ` +
            `latest snapshot: ${r.version?.isLatest ?? "unknown"}; reporting ${clean(r.stepData?.reporting ?? "unknown")}.`,
          jsonBlock({ execution: e, version: r.version, stepData: r.stepData, failedSteps: r.failedSteps, log: r.log }, "Flow run report", {
            indent: 1,
            narrower: "get_flow_execution_details or get_flow_logs for parts of the run",
          }),
        ]);
      } catch (error) {
        return failureFor("get_flow_execution_report", error);
      }
    }
  );
}

// ---------------------------------------------------------------- test runs

const waitParam = z.boolean().optional().describe("Wait for the run to end (polls its context). Default false: return after dispatch.");
const testTimeoutParam = z
  .number()
  .int()
  .min(1)
  .max(600)
  .optional()
  .describe("With wait: seconds to wait. Default 45, under the 60-second request timeout many MCP clients use. The run is never cancelled.");

function testOutcome(tool: string, r: FlowTestOutcome) {
  if (!r.success) {
    // Only core's explicit `dispatched: false` (set before the request is sent) proves nothing ran.
    const sent =
      r.dispatched === false
        ? "It was not dispatched: nothing ran."
        : "Outcome unknown: the test request was sent and may have started a run that changes records. Check " +
          "list_flow_executions (and the records the flow touches) before retrying.";
    return failure([`Error (${tool}): ${cleanMessage(r.errorMessage ?? "")}`, ...(r.contextId ? [`Context: ${clean(r.contextId)}`] : []), sent]);
  }
  const ex = r.execution;
  const lines = [
    `Test run of ${clean(r.flow?.name)} (${clean(r.flow?.sysId)}) dispatched${r.contextId ? `, context ${clean(r.contextId)}` : ""}.`,
    ex
      ? `Read back from sys_flow_context: ${clean(ex.state)}${ex.runTimeMs !== null ? `, ${ex.runTimeMs} ms` : ""}` +
        `${r.passed === undefined ? "" : r.passed ? ", passed" : ", NOT passed"}${ex.errorMessage ? `: ${cleanMessage(ex.errorMessage)}` : ""}.`
      : `The run's context was not read back${r.contextReadError ? ` (${cleanMessage(r.contextReadError)})` : ""}.`,
    ...(r.timedOut ? ["The wait ended before the run did; it was not cancelled. Check it with get_flow_context_status."] : []),
    ...(r.passed === false && r.contextId ? [`See which step failed with get_flow_execution_report on ${clean(r.contextId)}.`] : []),
  ];
  if (r.outputs) lines.push(jsonBlock(r.outputs, "Subflow outputs", { narrower: "read the run's values with get_flow_execution_details" }));
  return { ...text(lines), ...(r.passed === false ? { isError: true } : {}) };
}

export function registerTestFlowWithRecordTool(server: McpServer): void {
  server.registerTool(
    "test_flow_with_record",
    {
      annotations: annotationsFor("test_flow_with_record"),
      title: "Test Flow With Record",
      description:
        `Test-run a record-triggered flow (created, updated, or created or updated) against one existing record, as Flow ` +
        `Designer's Test button does, building the trigger values itself; the flow need not be published. ${RUNS_FOR_REAL} ` +
        "Only when the user asked. Reports whether it was dispatched, and with wait the run's end state, read back. For a flow " +
        "that is not record-triggered use test_flow with an explicit output map.",
      inputSchema: {
        instance: instanceParam,
        flow: flowParam,
        record_sys_id: z.string().regex(SYS_ID).describe("The record to run the flow against; it must be in the trigger's table."),
        wait: waitParam,
        timeout_seconds: testTimeoutParam,
        payload_shape: z.enum(["full", "core"]).optional().describe("Body of the test request. Default full; core is what test_flow sends."),
      },
    },
    async ({ instance, flow, record_sys_id, wait, timeout_seconds, payload_shape }) => {
      try {
        const r = await withConnectionRetry(
          instance,
          (sn) =>
            new FlowRecordTester(sn).testFlowWithRecord({
              flowId: flow,
              recordSysId: record_sys_id,
              wait: wait === true,
              timeoutSeconds: timeout_seconds ?? 45,
              ...(payload_shape ? { payloadShape: payload_shape } : {}),
            }),
          { retry: false }
        );
        return testOutcome("test_flow_with_record", r);
      } catch (error) {
        return failureFor("test_flow_with_record", error, { mayHaveWritten: true });
      }
    }
  );
}

export function registerTestSubflowTool(server: McpServer): void {
  server.registerTool(
    "test_subflow",
    {
      annotations: annotationsFor("test_subflow"),
      title: "Test Subflow",
      description:
        `Test-run a subflow with inputs, as Flow Designer's Test button does; it need not be published. ${RUNS_FOR_REAL} ` +
        "Only when the user asked. With wait, returns its end state and outputs, read back.",
      inputSchema: {
        instance: instanceParam,
        flow: flowParam,
        inputs: jsonObject("The subflow's inputs by name.").optional(),
        wait: waitParam,
        timeout_seconds: testTimeoutParam,
      },
    },
    async ({ instance, flow, inputs, wait, timeout_seconds }) => {
      try {
        const r = await withConnectionRetry(
          instance,
          (sn) => new FlowRecordTester(sn).testSubflow({ flowId: flow, inputs: inputs ?? {}, wait: wait === true, timeoutSeconds: timeout_seconds ?? 45 }),
          { retry: false }
        );
        return testOutcome("test_subflow", r);
      } catch (error) {
        return failureFor("test_subflow", error, { mayHaveWritten: true });
      }
    }
  );
}

// ---------------------------------------------------------------- execution settings

const kindParam = z.enum(["flow", "subflow", "action"]).describe("What the sys_id is.");
const settingsSysIdParam = z.string().regex(SYS_ID).describe("The flow's or subflow's sys_hub_flow sys_id, or the action's sys_hub_action_type_definition sys_id.");

export function registerGetFlowSettingsTool(server: McpServer): void {
  server.registerTool(
    "get_flow_settings",
    {
      annotations: annotationsFor("get_flow_settings"),
      title: "Get Flow Execution Settings",
      description:
        "Read a flow's, subflow's or action's execution settings: its reporting level (OFF, BASIC, FULL, TRACE: what a run " +
        "keeps) and logging level. Empty means the instance-wide default applies. Read-only.",
      inputSchema: { instance: instanceParam, sys_id: settingsSysIdParam, kind: kindParam },
    },
    async ({ instance, sys_id, kind }) => {
      try {
        const row = await withConnectionRetry(instance, (sn) => new FlowExecutionSettings(sn).get({ sysId: sys_id, kind }));
        return text([
          row
            ? `Settings of ${kind} ${sys_id}: reporting ${row.reporting || "(instance default)"}, logging ${row.logging || "(instance default)"} (row ${clean(row.sysId)}).`
            : `No settings row for ${kind} ${sys_id}: the instance-wide defaults apply.`,
        ]);
      } catch (error) {
        return failureFor("get_flow_settings", error);
      }
    }
  );
}

export function registerSetFlowSettingsTool(server: McpServer): void {
  server.registerTool(
    "set_flow_settings",
    {
      annotations: annotationsFor("set_flow_settings"),
      title: "Set Flow Execution Settings",
      description:
        "Set a flow's, subflow's or action's reporting and/or logging level. Previews by default: without confirm: true nothing " +
        "is written and the result shows what would change (get_flow_settings reads the current row). Only changed fields are " +
        "written, then read back. FULL and TRACE keep step input and output values: lower them again when done. A level cannot " +
        "be cleared back to the instance default. Settings rows are not claimed as captured in an update set. " +
        "The update set is never switched by this tool.",
      inputSchema: {
        instance: instanceParam,
        sys_id: settingsSysIdParam,
        kind: kindParam,
        reporting: z.enum(["OFF", "BASIC", "FULL", "TRACE"]).optional(),
        logging: z.enum(["DEBUG", "INFO", "WARN", "ERROR"]).optional(),
        confirm: z.boolean().optional().describe("Write the change. Default false: preview only."),
      },
    },
    async ({ instance, sys_id, kind, reporting, logging, confirm }) => {
      if (!reporting && !logging) {
        return failure(["Error (set_flow_settings): give reporting or logging (or both). Nothing was sent."]);
      }
      try {
        const r = await withConnectionRetry(
          instance,
          (sn) =>
            new FlowExecutionSettings(sn).set({ sysId: sys_id, kind }, { ...(reporting ? { reporting } : {}), ...(logging ? { logging } : {}), write: confirm === true }),
          { retry: false }
        );
        const changes = Object.entries(r.changes).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
        const before = r.before ? `reporting ${r.before.reporting || "(default)"}, logging ${r.before.logging || "(default)"}` : "no row (instance defaults)";
        const lines = [`Settings of ${kind} ${sys_id}: before ${before}; changes ${changes}.`];
        if (!r.written) {
          lines.push(Object.keys(r.changes).length === 0 ? "Already at those levels: nothing to write." : "Preview: nothing was written. Call again with confirm: true to write it.");
        } else if (r.verified) {
          lines.push(`Written and read back: reporting ${r.after?.reporting || "(default)"}, logging ${r.after?.logging || "(default)"}.`);
        } else {
          lines.push(`Written, but the read-back did not confirm it${r.verificationError ? ` (${cleanMessage(r.verificationError)})` : ""}: check with get_flow_settings.`);
        }
        lines.push("Capture: not claimed (execution settings rows were not seen captured in an update set).", ...r.notes.map((n) => `Note: ${cleanMessage(n)}`));
        return { ...text(lines), ...(r.written && !r.verified ? { isError: true } : {}) };
      } catch (error) {
        return failureFor("set_flow_settings", error, { mayHaveWritten: confirm === true });
      }
    }
  );
}

// ---------------------------------------------------------------- copy and delete

export function registerCopyFlowVerifiedTool(server: McpServer): void {
  server.registerTool(
    "copy_flow_verified",
    {
      annotations: annotationsFor("copy_flow_verified"),
      title: "Copy Flow (Verified)",
      description:
        "Copy a flow with Flow Designer's copy call and finish it as the designer does, then prove it: saved, a Save version " +
        "read back, edit lock released, captured in your current update set (anything else fails), the source unchanged, and the " +
        "copy's trigger and action types equal to the source's. Lists what it did not verify. Refuses a subflow source and a " +
        "name already used in the target scope before allocating anything. copy_flow is the one-call unverified copy. " +
        NEVER_SWITCHES,
      inputSchema: {
        instance: instanceParam,
        source_flow: flowParam.describe("The flow to copy (sys_hub_flow sys_id). It is not changed."),
        name: z
          .string()
          .min(1)
          .max(100)
          .regex(QUERY_SAFE_NAME, "no ^, control characters or javascript:")
          .describe("The copy's name, unused in the target scope. No ^, control characters or javascript:."),
        target_scope: z.string().regex(SCOPE_ID).optional().describe("global or a sys_scope sys_id. Default the source's scope."),
        update_set: updateSetParam,
      },
    },
    async ({ instance, source_flow, name, target_scope, update_set }) => {
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const refused = await expectedUpdateSetRefusal(sn, update_set);
            if (refused) return { refused } as const;
            return { result: await new FlowCopier(sn).copyVerified({ sourceFlowId: source_flow, name, ...(target_scope ? { targetScope: target_scope } : {}) }) } as const;
          },
          { retry: false }
        );
        if ("refused" in out) return failure([`Error (copy_flow_verified): ${out.refused}`]);
        const r = out.result;
        return text([
          `Copied ${source_flow} to ${clean(r.newFlowSysId)} (a draft): saved and read back.`,
          ...versionLine(r.version),
          `Edit lock: ${r.lease}.`,
          ...captureLines(r.capture),
          `Source unchanged (definition digest ${clean(r.sourceDigest).slice(0, 16)}…, before and after).`,
          `Verified: ${r.verified.map(clean).join(", ")}.`,
          `Not verified: ${r.notVerified.map(clean).join(", ") || "nothing"}.`,
        ]);
      } catch (error) {
        return failureFor("copy_flow_verified", error, { mayHaveWritten: true });
      }
    }
  );
}

export function registerDeleteFlowTool(server: McpServer): void {
  server.registerTool(
    "delete_flow",
    {
      annotations: annotationsFor("delete_flow"),
      title: "Delete Flow",
      description:
        "IMPORTANT: PERMANENTLY DELETES a flow or subflow, and by default the snapshot rows the platform leaves behind, then " +
        "proves it is gone and counts what it owned before and after. An active flow is refused unless allow_active: true. " +
        "It is refused when ANOTHER user has the flow open in Flow Designer; your own edit session on it (an open tab of " +
        "yours, or one left behind) is released first, and that tab's next save fails. The platform records the delete in your current update set as a " +
        "DELETE row (the set is named, not verified, and never switched by this tool). Only when the user asked. Preview what " +
        "it is first with get_flow_health or get_flow_definition.",
      inputSchema: {
        instance: instanceParam,
        flow: flowParam,
        confirm: z.string().regex(SYS_ID).describe("The same sys_id again, to confirm."),
        allow_active: z.boolean().optional().describe("Delete an active flow (its trigger stops). Default false."),
        keep_snapshots: z.boolean().optional().describe("Leave the flow's snapshot rows. Default false: they are deleted too."),
      },
    },
    async ({ instance, flow, confirm, allow_active, keep_snapshots }) => {
      if (confirm !== flow) return failure(["Error (delete_flow): confirm must repeat flow exactly. Nothing was sent."]);
      try {
        const r = await withConnectionRetry(
          instance,
          (sn) => new FlowRemover(sn).delete({ flowSysId: flow, allowActive: allow_active === true, removeSnapshots: keep_snapshots !== true }),
          { retry: false }
        );
        const counts = (c: Record<string, number | null>) => Object.entries(c).map(([k, v]) => `${k} ${v ?? "?"}`).join(", ");
        return text([
          `Deleted ${clean(r.flow.name)} (${clean(r.flow.sysId)}, was ${r.flow.active ? "active" : "inactive"}, ${clean(r.flow.status)}): read back as gone.`,
          `Owned before: ${counts(r.owned as unknown as Record<string, number | null>)}.`,
          `Remaining after: ${counts(r.remaining as unknown as Record<string, number | null>)}${r.orphaned ? " (ORPHANED rows remain)" : ""}.`,
          r.snapshots.attempted
            ? `Snapshots: ${r.snapshots.deleted.length} of ${r.snapshots.found.length} deleted${r.snapshots.failed.length ? `, ${r.snapshots.failed.length} failed` : ""}.`
            : "Snapshots: kept.",
          ...(r.releasedOwnEditSession ? ["Your own edit session on it was released first."] : []),
          `Update set: the platform records the delete as a DELETE row in ${clean(r.updateSetSysId ?? "your current set (unread)")} (not verified).`,
          ...warningLines(r.warnings),
        ]);
      } catch (error) {
        return failureFor("delete_flow", error, { mayHaveWritten: true });
      }
    }
  );
}

// ---------------------------------------------------------------- edit lock

export function registerGetFlowEditLockStatusTool(server: McpServer): void {
  server.registerTool(
    "get_flow_edit_lock_status",
    {
      annotations: annotationsFor("get_flow_edit_lock_status"),
      title: "Get Flow Edit Lock Status",
      description:
        "Who holds Flow Designer's edit lock (safe edit) on a flow: nobody, you (an open Flow Designer tab, or a session left " +
        "behind), or another user. update_flow refuses while any session exists. Read-only.",
      inputSchema: { instance: instanceParam, flow: flowParam },
    },
    async ({ instance, flow }) => {
      try {
        const s = await withConnectionRetry(instance, (sn) => new FlowSafeEdit(sn).readStatus(flow));
        return text([
          s.currentEditor
            ? `Flow ${flow} is open in Flow Designer by ${clean(s.currentEditor)}. Wait for them; it cannot be released from here.`
            : s.canUserEdit
              ? `You hold the edit lock on ${flow} (an open Flow Designer tab, or a session left behind). If no tab of yours has it open, release it with release_flow_edit_lock.`
              : `Nobody holds the edit lock on ${flow}.`,
        ]);
      } catch (error) {
        return failureFor("get_flow_edit_lock_status", error);
      }
    }
  );
}

export function registerReleaseFlowEditLockTool(server: McpServer): void {
  server.registerTool(
    "release_flow_edit_lock",
    {
      annotations: annotationsFor("release_flow_edit_lock"),
      title: "Release Flow Edit Lock",
      description:
        "Release YOUR OWN Flow Designer edit lock on a flow (one left behind by a failed edit), then read back that it is gone. " +
        "Another user's lock is never released. IMPORTANT: if a Flow Designer tab of yours has the flow open, its next save " +
        "fails. Check first with get_flow_edit_lock_status.",
      inputSchema: {
        instance: instanceParam,
        flow: flowParam,
        confirm: z.string().regex(SYS_ID).describe("The same sys_id again, to confirm."),
      },
    },
    async ({ instance, flow, confirm }) => {
      if (confirm !== flow) return failure(["Error (release_flow_edit_lock): confirm must repeat flow exactly. Nothing was sent."]);
      try {
        const r = await withConnectionRetry(
          instance,
          async (sn) => {
            const safeEdit = new FlowSafeEdit(sn);
            // Another user's session is never touched: the release would not free it, and would read back as a failure.
            const before = await safeEdit.readStatus(flow);
            if (before.currentEditor) return { other: before.currentEditor } as const;
            return { release: await safeEdit.releaseOwn(flow) } as const;
          },
          { retry: false }
        );
        if ("other" in r) {
          return text([`Nothing released: ${clean(r.other)} has the flow open, and only your own lock can be released. Nothing was sent.`]);
        }
        if (!r.release.released) return text(["Nothing released: you hold no edit lock on this flow."]);
        return text([`Released your edit lock on ${flow}; read back: no session remains.`]);
      } catch (error) {
        return failureFor("release_flow_edit_lock", error, { mayHaveWritten: true });
      }
    }
  );
}
