import { z } from "zod";
import { FlowCaptureVerifier, isPolicyRefusal, type FlowCaptureContext, type ServiceNowInstance } from "@sonisoft/now-sdk-ext-core";
import { clean, cleanMessage, text } from "./tool-text.js";

/**
 * Shared pieces of the flow authoring and custom action tools: schema fragments, the update-set check made before a
 * write, and how a result's verified facts and a failure are written for the model.
 */

export const SYS_ID = /^[0-9a-f]{32}$/;
/** `global` or a sys_scope sys_id: what core's authoring classes take as a transaction scope. */
export const SCOPE_ID = /^(global|[0-9a-f]{32})$/;

export const flowParam = z
  .string()
  .regex(SYS_ID, "a 32-character sys_id")
  .describe("The flow's or subflow's sys_hub_flow sys_id (get_flow_definition, list_flow_executions or query_table on sys_hub_flow find it).");

export const updateSetParam = z
  .string()
  .regex(SYS_ID, "a 32-character sys_id")
  .optional()
  .describe(
    "The update set you expect this change to be captured in. Refused before anything is written when it is not your " +
      "current update set. This tool never switches the update set: select one first with set_current_update_set."
  );

const PROTOTYPE_KEYS = ["__proto__", "constructor", "prototype"];

/**
 * A JSON object argument. Its top-level keys are checked before zod builds the output object, where a `__proto__` key
 * would set the object's prototype instead of becoming a key.
 */
export function jsonObject(description: string) {
  return z
    .record(z.string().refine((k) => !PROTOTYPE_KEYS.includes(k), "prohibited key"), z.unknown())
    .describe(description);
}

export function failure(lines: string[]) {
  return { ...text(lines), isError: true };
}

/** What to do next, by core's error code. Codes are shared across the flow classes, so one table serves them all. */
const REMEDIATION: Record<string, string> = {
  invalid_input: "An argument or the manifest failed validation (see the message). Nothing was sent or written.",
  flow_not_found: "No flow has that sys_id. Find it with query_table on sys_hub_flow.",
  not_found: "The flow, table or record was not found (or is not readable by this user).",
  flow_ambiguous: "Two flows match. Pass the flow's sys_id.",
  ambiguous: "More than one flow or record matches. Pass a sys_id.",
  flow_published:
    "The flow is published or active, so it was refused before anything was read or locked. To edit its working " +
    "definition, call again with allow_published: true: what runs does not change until publish_flow.",
  not_writable: "The flow's definition says this user cannot write it (another application, or protected). Nothing was locked or written.",
  no_published_baseline: "The flow has no published snapshot to protect. Nothing was locked or written.",
  definition_stale: "The flow was saved by someone else meanwhile. Plan again with plan_flow_update, then retry.",
  definition_unreadable: "The flow's definition could not be read. Check the flow with get_flow_definition.",
  record_unreadable: "The flow record could not be read. Retry once; then check access to sys_hub_flow.",
  scope_unknown: "The record names no usable application scope.",
  scope_mismatch: "The definition belongs to another application scope than the record says.",
  capture_context_refused: "The update set could not be proven. Select an In progress update set (create_update_set, set_current_update_set) and retry.",
  default_update_set: "Your current update set is a Default set (or none). Select an In progress set with set_current_update_set, then retry.",
  update_set_closed: "Your current update set is not In progress. Select an In progress set with set_current_update_set, then retry.",
  capture_context_not_aligned:
    "Your session's update set picker and your saved preference disagree. Set the set again with set_current_update_set, then retry.",
  evidence_unavailable: "A read needed before the write failed. Nothing was written; retry once.",
  lock_refused:
    "An edit session exists on the flow (another user, or your own open Flow Designer tab). Check get_flow_edit_lock_status; " +
    "release your own stale lock with release_flow_edit_lock.",
  session_exists: "Someone has the flow open in Flow Designer. Check get_flow_edit_lock_status. Nothing was changed.",
  patch_rejected: "The instance refused the change. Nothing was saved. Check the manifest against get_flow_definition.",
  readback_mismatch: "The read-back differs from what was sent. Read the flow (export_flow) before retrying.",
  update_incomplete:
    "The change was sent and may already be saved. Nothing was rolled back. Read the flow (export_flow) before retrying.",
  runtime_changed:
    "The edit was saved, but the running flow's state changed meanwhile (someone published or deactivated it?). Check get_flow_health.",
  lease_still_present: "The edit was saved, but an edit session is still present. Check get_flow_edit_lock_status.",
  release_failed: "The edit lock release was not confirmed. Check get_flow_edit_lock_status.",
  engine_version_unsupported: "The flow uses the old flow engine (version 1), which this publish path does not support.",
  publish_rejected: "The instance refused the publish. Check get_flow_health for what blocks it.",
  publish_outcome_unknown: "The publish got no answer: the flow may be published. Check get_flow_health before publishing again.",
  version_not_verified: "The flow was published, but its publish version row was not proven. Check get_flow_health.",
  not_active_after_publish: "The publish was answered, but the flow did not read back active and published. Check get_flow_health.",
  endpoint_missing: "This instance has no flow activation endpoint. check_flow_publish_readiness shows why.",
  malformed_result: "The instance answered in an unexpected shape. Check the artifacts before retrying.",
  flow_active: "The flow is active. allow_active: true deletes it anyway: its trigger stops firing.",
  scope_refused: "The flow belongs to another application. Switch to that application (set_current_scope) and retry.",
  delete_failed: "The delete failed and the flow is still there.",
  still_present: "The delete returned but the flow is still there.",
  unconfirmed: "The delete may have happened: check with query_table on sys_hub_flow before retrying.",
  read_failed: "A read the result depends on failed. Retry once.",
  unsupported: "The table is too large for this check (over 2000 dictionary rows).",
  unsupported_source: "Only flows can be copied this way (not subflows or deleted flows). Nothing was allocated.",
  name_in_use: "A flow with that name exists in the target scope. Choose another name. Nothing was allocated.",
  copy_incomplete:
    "The copy stopped part way (stage in the detail). Nothing was retried or deleted: inspect the copy named in the detail, " +
    "and remove it with delete_flow if it is not wanted.",
  duplicate_setting: "The source has two settings rows; nothing was written. Remove one in the instance first.",
  write_failed: "The settings write failed; the row may or may not have changed. Read it with get_flow_settings.",
  unreadable_status: "The edit session status could not be read. Retry once.",
  action_not_found: "No custom action has that sys_id.",
  action_api_error: "A Flow Designer action call failed. Retry once; check the action with get_flow_action_definition.",
  action_identity_mismatch: "The instance answered about another action or scope. Nothing was concluded.",
  action_definition_incomplete: "The instance did not return the action's steps or step types.",
  definition_invalid: "The definition breaks a structural rule at the path in the detail. Fix it; validate_flow_action_definition checks without writing.",
  action_create_partial:
    "The action record exists (sys_id in the detail) but its definition was not proven. Read it with get_flow_action_definition; " +
    "fix it with update_flow_action or remove it with delete_flow_action. With no sys_id, look for an action with that name before retrying.",
  action_update_unverified: "The save may have landed. Read the action with get_flow_action_definition before retrying.",
  action_verification_failed: "The saved definition reads back differently (paths in the detail). Read it with get_flow_action_definition.",
  target_owned_changed:
    "The document changes values the instance owns (state, snapshots, status ids or reserved outputs). Start from " +
    "get_flow_action_definition's document and change only inputs, outputs, steps, name or description.",
  not_full_document: "update_flow_action needs the whole document get_flow_action_definition returns; the detail lists the missing keys.",
  action_delete_unverified: "The action could not be proven deleted. Check with get_flow_action_definition.",
  action_test_dispatch_failed: "The test did not start. Nothing ran.",
  action_test_failed: "The test ran and failed. See the context with get_flow_execution_report.",
  action_test_timeout: "The run had not finished when the wait ended; it was not cancelled. Check it with get_flow_context_status.",
  action_test_read_failed: "The test was dispatched, but its context could not be read. Check it with get_flow_context_status.",
  action_test_outputs_missing: "The run completed, but declared outputs have no value (named in the detail).",
  action_test_outputs_invalid: "The run's output values could not be read as expected.",
};

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Identifiers and short facts from a core error; never values from the caller's manifest or definition. */
function detailParts(error: Record<string, unknown>): string[] {
  const detail = (typeof error.detail === "object" && error.detail !== null ? error.detail : {}) as Record<string, unknown>;
  const parts: string[] = [];
  const pick = (label: string, value: unknown) => {
    if (str(value)) parts.push(`${label} ${clean(value).slice(0, 120)}`);
    else if (typeof value === "number" || typeof value === "boolean") parts.push(`${label} ${value}`);
  };
  pick("flow", error.flowSysId ?? detail.flowSysId);
  pick("stage", error.stage ?? detail.stage);
  if (str(error.lock) && error.lock !== "not_acquired") pick("edit lock", error.lock);
  pick("path", error.path ?? detail.path);
  pick("copy", detail.newFlowSysId);
  pick("sys_id", detail.sysId);
  pick("status", detail.status);
  pick("HTTP", detail.httpStatus ?? error.httpStatus);
  pick("context", detail.contextId);
  pick("state", detail.state);
  pick("scope", detail.scope);
  pick("editor", detail.currentEditor);
  pick("intended update set", detail.intendedUpdateSet);
  pick("effective update set", detail.effectiveUpdateSet);
  for (const [label, list] of [
    ["paths", detail.mismatches],
    ["missing", detail.missing],
  ] as const) {
    if (Array.isArray(list) && list.length) parts.push(`${label} ${list.slice(0, 10).map((p) => clean(String(p))).join(", ")}`);
  }
  if (Array.isArray(error.problems) && error.problems.length) {
    const paths = error.problems.slice(0, 10).map((p) => clean(String((p as Record<string, unknown>).path ?? "")));
    parts.push(`read-back problems at ${paths.join(", ")}`);
  }
  if (str(detail.providerMessage)) parts.push(`instance said: ${cleanMessage(detail.providerMessage)}`);
  return parts;
}

export interface FailureContext {
  /** A write may have reached the instance before this failed. */
  mayHaveWritten?: boolean;
}

/**
 * A thrown error as the model sees it: a policy refusal says so and nothing more; a core error gives its code, a
 * bounded message, identifiers and the next step; anything else its message, and for a write the warning that it may
 * have landed.
 */
export function failureFor(tool: string, error: unknown, context: FailureContext = {}) {
  if (isPolicyRefusal(error)) {
    return failure([`Error (${tool}): refused by policy: ${cleanMessage((error as Error).message)}`, "Nothing was sent."]);
  }
  const record = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
  const message = cleanMessage(error instanceof Error ? error.message : String(error));
  const code = typeof record.code === "string" && /^[a-z_]{3,60}$/.test(record.code) ? record.code : undefined;
  const lines = [code ? `Error (${tool}): ${code}: ${message}` : `Error (${tool}): ${message}`];
  if (code) {
    const parts = detailParts(record);
    if (parts.length) lines.push(`Detail: ${parts.join("; ")}`);
    if (REMEDIATION[code]) lines.push(REMEDIATION[code]);
  } else if (context.mayHaveWritten) {
    lines.push("The change may have reached the instance before this failed: read it back before retrying.");
  }
  return failure(lines);
}

export interface CaptureLike {
  status: string;
  updateSetSysId?: string;
  diagnosis?: string;
  reason?: string;
}

/**
 * The capture status as a summary line. Anything but `captured` is a warning with the next step, never an error: the
 * write itself succeeded.
 */
export function captureLines(capture: CaptureLike | undefined, context?: FlowCaptureContext): string[] {
  const set = context ? `${clean(context.intended.name)} (${clean(context.intended.sysId)})` : clean(capture?.updateSetSysId ?? "");
  if (!capture) return context ? [`Capture: not checked (update set ${set} was proven before the write).`] : ["Capture: not checked."];
  if (capture.status === "captured") return [`Capture: captured in update set ${set} (read back from sys_update_xml).`];
  const why = capture.diagnosis ?? capture.reason;
  return [
    `Warning: capture ${clean(capture.status)} in update set ${set}${why ? `: ${cleanMessage(why)}` : ""}. ` +
      "The write itself succeeded. Re-check with inspect_update_set before moving or completing the set.",
  ];
}

/**
 * Prove, before writing, that the user's current update set is the one the caller expects. Reads only. Returns the
 * refusal text when it is not; core resolves the context again for its own write.
 */
export async function expectedUpdateSetRefusal(sn: ServiceNowInstance, expected: string | undefined): Promise<string | undefined> {
  if (!expected) return undefined;
  const context = await new FlowCaptureVerifier(sn).resolveContext();
  if (context.intended.sysId === expected) return undefined;
  return (
    `the current update set is ${clean(context.intended.name)} (${clean(context.intended.sysId)}), not ${expected}. ` +
    "Nothing was written. Select the set you meant with set_current_update_set (this tool never switches it), or drop update_set."
  );
}
