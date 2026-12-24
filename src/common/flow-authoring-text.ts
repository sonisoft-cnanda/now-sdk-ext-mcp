import { z } from "zod";
import { FlowCaptureVerifier, REDACTED, isPolicyRefusal, type FlowCaptureContext, type ServiceNowInstance } from "@sonisoft/now-sdk-ext-core";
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

/**
 * A record identifier that goes into an encoded query (`number=<value>`, `name=<value>`): a sys_id or a literal record
 * number. Letters, digits, `-`, `_` and `.` only, so it can carry no query operator (`^`, `=`), no whitespace, and no
 * `javascript:` prefix (a colon is not allowed): the platform evaluates a `javascript:` query value as a script, which
 * would make a read tool run code. Checked here, before anything is sent, whatever core checks itself.
 */
export const RECORD_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

const updateSetText =
  "Refused before anything is written when it is not your current update set (get_current_update_set shows it). " +
  "This tool never switches the update set: select one first with set_current_update_set.";

/** For the writes whose capture matters most (create, update, publish): the caller names the set it expects. */
export const updateSetRequiredParam = z
  .string()
  .regex(SYS_ID, "a 32-character sys_id")
  .describe(`Required: the sys_id of the update set this change must be captured in. ${updateSetText}`);

export const OPTIONAL_UPDATE_SET =
  "update_set is an optional preflight check: a mismatch with your current set stops the write. " +
  "If omitted, no expected ID is checked before writing. Select an In progress set first (set_current_update_set); this tool never switches it.";

export const updateSetParam = z
  .string()
  .regex(SYS_ID, "a 32-character sys_id")
  .optional()
  .describe(`Optional preflight check. If omitted, the tool does not compare the current set with an expected ID before writing. ${updateSetText}`);

const SCRIPT_VALUE = /javascript\s*:/i;
const QUERY_BREAK = /[\^\p{Cc}]/u;

/**
 * Manifest values that core looks up by exact name, i.e. sends as a `name=<value>` (or `type=`, `table=`) query
 * term: the flow name and scope, the trigger type, template and table, action and subflow types, and the stage set.
 * Returns the first problem, or undefined. A `javascript:` value is refused (the platform evaluates it as a script,
 * so a lookup, even a dry run's, would run code), and so is `^` or a control character (a wider query). Checked
 * before anything is sent, whatever core checks itself. Step inputs and conditions are the flow's content, not
 * lookups, and are not affected.
 */
export function manifestQueryProblem(manifest: Record<string, unknown>): string | undefined {
  const obj = (v: unknown): Record<string, unknown> | undefined =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(obj).filter((x): x is Record<string, unknown> => !!x) : []);
  const lookups: Array<[string, unknown]> = [
    ["name", manifest.name],
    ["scope", manifest.scope],
    ["stageTemplate", manifest.stageTemplate],
    ["stageSet", manifest.stageSet],
  ];
  const trigger = obj(manifest.trigger);
  if (trigger) lookups.push(["trigger.type", trigger.type], ["trigger.template", trigger.template], ["trigger.table", trigger.table]);
  list(manifest.actions).forEach((a, i) => lookups.push([`actions[${i}].type`, a.type]));
  list(obj(manifest.errorHandling)?.actions).forEach((a, i) => lookups.push([`errorHandling.actions[${i}].type`, a.type]));
  for (const key of ["subflows", "subFlows"]) {
    list(manifest[key]).forEach((s, i) => lookups.push([`${key}[${i}].subflow`, s.subflow], [`${key}[${i}].subflowSysId`, s.subflowSysId]));
  }
  for (const [path, value] of lookups) {
    if (typeof value !== "string") continue;
    if (SCRIPT_VALUE.test(value)) return `${path} contains javascript:, which the platform would run as a script when it is looked up`;
    if (QUERY_BREAK.test(value)) return `${path} contains ^ or a control character, which would widen the lookup query`;
  }
  return undefined;
}

/**
 * A display name sent as an exact `name=` query value: no `^`, control characters (C0, DEL and C1), or `javascript:` in
 * any case. Written without flags on purpose: the JSON Schema a client sees carries only the pattern's source, so a
 * `u` or `i` flag would be lost there (and a `\p{...}` escape would turn into literal characters).
 */
export const QUERY_SAFE_NAME =
  /^(?![\s\S]*[jJ][aA][vV][aA][sS][cC][rR][iI][pP][tT]\s*:)[^^\u0000-\u001f\u007f-\u009f]+$/;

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

/**
 * Refuses any string that contains the placeholder, not only one equal to it: results mask inside text too (an encoded
 * field map's `user_password=[redacted]`, a `token: [redacted]` in a note), and that would be saved as it is.
 * Export masks are not round-trippable values. Inspect JSON values, never echo caller-controlled paths or content.
 */
export function redactedInputRefusal(tool: string, kind: "manifest" | "definition", document: Record<string, unknown>) {
  const pending: unknown[] = [document];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string" && value.includes(REDACTED)) {
      const remedy = kind === "manifest" ? "Replace or omit masked values" : "Replace masked values in the full definition";
      return failure([`Error (${tool}): invalid_input: the ${kind} contains a ${REDACTED} placeholder. ${remedy} before retrying. Nothing was sent.`]);
    }
    if (value !== null && typeof value === "object") {
      for (const child of Object.values(value)) pending.push(child);
    }
  }
  return undefined;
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
  capture_context_refused:
    "The update set could not be proven, so nothing was written. Select an In progress update set (create_update_set, set_current_update_set) and retry.",
  default_update_set: "Your current update set is a Default set (or none); nothing was written. Select an In progress set with set_current_update_set, then retry.",
  update_set_closed: "Your current update set is not In progress; nothing was written. Select an In progress set with set_current_update_set, then retry.",
  capture_context_not_aligned:
    "Your session's update set picker and your saved preference disagree; nothing was written. Set the set again with set_current_update_set, then retry.",
  evidence_unavailable: "A read needed before the write failed. Nothing was written; retry once.",
  lock_refused:
    "The edit lock could not be acquired, so the flow was not changed: an edit session exists (another user, or your own open " +
    "Flow Designer tab), or the acquire went unanswered. Check get_flow_edit_lock_status; release your own stale lock with " +
    "release_flow_edit_lock.",
  session_exists: "Someone has the flow open in Flow Designer. Check get_flow_edit_lock_status. Nothing was changed.",
  patch_rejected: "The instance refused the change. Nothing was saved. Check the manifest against get_flow_definition.",
  readback_mismatch: "The read-back differs from what was sent. Read the flow (export_flow) before retrying.",
  update_incomplete:
    "The change was sent and may already be saved. Nothing was rolled back. Read the flow (export_flow) before retrying.",
  runtime_changed:
    "The edit was saved, but the running flow's state changed meanwhile (someone published or deactivated it?). Check get_flow_health.",
  lease_still_present: "The edit was saved, but an edit session is still present. Check get_flow_edit_lock_status.",
  release_failed: "The edit lock release was not confirmed. Check get_flow_edit_lock_status.",
  engine_version_unsupported: "The flow uses the old flow engine (version 1), which this publish path does not support. Nothing was sent.",
  publish_rejected:
    "The instance refused the publish (its status and message are in the detail); check get_flow_health for what blocks " +
    "it. If the detail has no status, no answer came back and the publish may have happened: check the flow " +
    "(get_flow_health) or the action (get_flow_action_definition) before retrying.",
  publish_outcome_unknown: "The publish got no answer: the flow may be published. Check get_flow_health before publishing again.",
  version_not_verified: "The flow was published, but its publish version row was not proven. Check get_flow_health.",
  not_active_after_publish: "The publish was answered, but the flow did not read back active and published. Check get_flow_health.",
  endpoint_missing: "This instance has no flow activation endpoint, so nothing was published. check_flow_publish_readiness shows why.",
  malformed_result:
    "The instance answered in an unexpected shape: the publish may have happened. Check the flows or actions " +
    "(get_flow_health, get_flow_action_definition) before retrying.",
  flow_active: "The flow is active, so nothing was deleted. allow_active: true deletes it anyway: its trigger stops firing.",
  scope_refused: "The flow belongs to another application, so nothing was deleted. Switch to that application (set_current_scope) and retry.",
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
  definition_invalid:
    "The definition breaks a structural rule at the path in the detail; nothing was sent. Fix it; validate_flow_action_definition checks without writing.",
  action_create_partial:
    "The action record exists (sys_id in the detail) but its definition was not proven. Read it with get_flow_action_definition; " +
    "fix it with update_flow_action or remove it with delete_flow_action. With no sys_id, look for an action with that name before retrying.",
  action_update_unverified: "The save may have landed. Read the action with get_flow_action_definition before retrying.",
  action_verification_failed: "The saved definition reads back differently (paths in the detail). Read it with get_flow_action_definition.",
  target_owned_changed:
    "The document changes values the instance owns (state, snapshots, status ids or reserved outputs); nothing was saved. " +
    "Start from get_flow_action_definition's document and change only inputs, outputs, steps, name or description.",
  not_full_document:
    "update_flow_action needs the whole document get_flow_action_definition returns; the detail lists the missing keys. Nothing was saved.",
  action_delete_unverified: "The action could not be proven deleted. Check with get_flow_action_definition.",
  action_test_dispatch_failed:
    "Outcome unknown, whatever the message above says: the test request was sent (or failed while being sent) and no usable answer came back, so the " +
    "action may have run and changed records. Do not retry yet: look for a new run with list_flow_executions (no filter: " +
    "newest runs first) and check the records the action touches; retry only once you know it did not run.",
  action_test_failed:
    "The test ran and failed; whatever its steps changed before failing is kept. See the context with get_flow_execution_report.",
  action_test_timeout: "The run had not finished when the wait ended; it was not cancelled. Check it with get_flow_context_status.",
  action_test_read_failed: "The test was dispatched, but its context could not be read. Check it with get_flow_context_status.",
  action_test_outputs_missing: "The run completed, but declared outputs have no value (named in the detail).",
  action_test_outputs_invalid: "The run's output values could not be read as expected.",
};

/**
 * Codes whose remediation above already says what reached the instance (nothing, or that it may have). For any other
 * code a write tool adds the may-have-written warning: a code alone does not prove the write was never sent.
 */
const OUTCOME_STATED = new Set([
  "invalid_input", "flow_published", "not_writable", "no_published_baseline", "capture_context_refused", "default_update_set",
  "update_set_closed", "capture_context_not_aligned", "evidence_unavailable", "lock_refused", "session_exists", "patch_rejected",
  "readback_mismatch", "update_incomplete", "runtime_changed", "lease_still_present", "engine_version_unsupported",
  "publish_rejected", "publish_outcome_unknown", "version_not_verified", "not_active_after_publish", "endpoint_missing",
  "malformed_result", "flow_active", "scope_refused", "delete_failed", "still_present", "unconfirmed", "unsupported_source",
  "name_in_use", "copy_incomplete", "duplicate_setting", "write_failed", "definition_invalid", "action_create_partial",
  "action_update_unverified", "action_verification_failed", "target_owned_changed", "not_full_document",
  "action_delete_unverified", "action_test_dispatch_failed", "action_test_failed", "action_test_timeout",
  "action_test_read_failed", "action_test_outputs_missing", "action_test_outputs_invalid",
]);

const MAY_HAVE_WRITTEN = "The change may have reached the instance before this failed: read it back before retrying.";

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
    // A code alone does not prove the write was never sent: only codes whose text states the outcome skip this.
    if (context.mayHaveWritten && !(REMEDIATION[code] && OUTCOME_STATED.has(code))) lines.push(MAY_HAVE_WRITTEN);
  } else if (context.mayHaveWritten) {
    lines.push(MAY_HAVE_WRITTEN);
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
    "Nothing was written. Confirm the intended update set with the user before proceeding. This tool never switches it."
  );
}
