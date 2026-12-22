import { REDACTED, isSecretKey, redactMessage } from "@sonisoft/now-sdk-ext-core";
import { fenceData } from "./tool-text.js";

/**
 * Credential redaction for structured documents returned to the model (flow manifests, action definitions, test
 * outputs), applied to the VALUE before it is serialized.
 *
 * The message redactor (`redactMessage`) works on text: run over serialized JSON it misses a credential that is an
 * object (`{"access_token": {"value": "x", "hasValue": true}}`, the shape a test run's outputs come back in) or that
 * sits under a neutral key beside its name (`{"name": "password", "value": "x"}`, an action input descriptor), and
 * where it does match it can eat a closing quote and leave the document unparseable. So here:
 *
 * - a key that names a credential (core's `isSecretKey`, plus a few more) has its whole value replaced;
 * - an object that names a credential in a naming field (`name`, `input`, `inputName`, `field`, `element`, `key`: an
 *   input descriptor, a planned change `{input, before, after}`, a condition token `{field, value}`), or whose field
 *   type (`type`, `internal_type`, `internalType`, `type_label`) is a password type, has its value-carrying fields
 *   (`value`, `displayValue`, `default_value`, `before`, `after`, ...) replaced, whatever it is called;
 * - every other string goes through `redactMessage`, so a `Bearer ...` or `password=...` inside text is caught too.
 *
 * The result is still valid JSON, and the caller is told how many values were replaced.
 */

/** Credential names core's `isSecretKey` does not cover. */
const EXTRA_SECRET_KEY = /^(private[_-]?key|privatekey|passphrase|pwd|x[_-]api[_-]key|api[_-]key|client[_-]?key|signing[_-]?key|bearer)$/i;

/** Fields that carry an input's or output's value (or a planned change's old and new value). */
const VALUE_FIELD = /value|^(default|before|after|term)$/i;

/** Fields that name the input, output or column whose value sits beside them in the same object. */
const NAMING_FIELDS = ["name", "input", "inputName", "input_name", "field", "element", "key"];

/** Fields that give the field type of the value beside them. */
const TYPE_FIELDS = ["type", "internal_type", "internalType", "type_label", "typeLabel"];

/** password, password2 (and its label "Password (2 Way Encrypted)"), in any case. */
const PASSWORD_TYPE = /^password(2|\s*\(2 way encrypted\))?$/i;

/** A type field's text: a string, or a reference's `{value, display_value}`. */
function typeText(node: unknown): string[] {
  if (typeof node === "string") return [node.trim()];
  if (node && typeof node === "object" && !Array.isArray(node)) {
    const ref = node as Record<string, unknown>;
    return [ref.value, ref.display_value, ref.displayValue, ref.name].filter((t): t is string => typeof t === "string").map((t) => t.trim());
  }
  return [];
}

/** Whether this object's value fields carry a credential: it names one, or its field type is a password type. */
function holdsCredential(record: Record<string, unknown>): boolean {
  if (NAMING_FIELDS.some((f) => typeof record[f] === "string" && isCredentialName(record[f] as string))) return true;
  return TYPE_FIELDS.some((f) => typeText(record[f]).some((t) => PASSWORD_TYPE.test(t)));
}

const MAX_DEPTH = 64;

export function isCredentialName(name: string): boolean {
  return isSecretKey(name) || EXTRA_SECRET_KEY.test(name);
}

export interface Redacted<T = unknown> {
  value: T;
  /** Values replaced with the placeholder (whole values, or strings the message redactor changed). */
  redacted: number;
}

/** A copy of `value` with credential-like values replaced by `[redacted]`; the input is never changed. */
export function redactStructured<T = unknown>(value: T): Redacted<T> {
  let redacted = 0;
  const seen = new WeakSet<object>();
  const mask = (): string => {
    redacted++;
    return REDACTED;
  };
  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === "string") {
      const out = redactMessage(node);
      if (out !== node) redacted++;
      return out;
    }
    if (node === null || typeof node !== "object") return node;
    if (depth >= MAX_DEPTH) return mask();
    if (seen.has(node)) return "[circular]";
    seen.add(node);
    try {
      if (Array.isArray(node)) return node.map((entry) => walk(entry, depth + 1));
      const record = node as Record<string, unknown>;
      const named = holdsCredential(record);
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(record)) {
        const child = record[key];
        const empty = child === null || child === undefined || child === "";
        if (isCredentialName(key) || (named && VALUE_FIELD.test(key) && !NAMING_FIELDS.includes(key) && !TYPE_FIELDS.includes(key))) {
          // An empty value is kept as it is: it carries no secret, and "empty" is itself a useful fact.
          // A value already replaced (by maskFlowChanges) is not counted twice.
          out[key] = empty || typeof child === "boolean" || child === REDACTED ? child : mask();
        } else {
          out[key] = walk(child, depth + 1);
        }
      }
      return out;
    } finally {
      seen.delete(node);
    }
  };
  return { value: walk(value, 0) as T, redacted };
}

/** A flow update result's parts this module reads; core's `FlowManifestUpdateResult` fits it. */
export interface FlowChangeSource {
  changes: ReadonlyArray<Record<string, unknown>>;
  /** core's `FlowUpdatePlan`: its patch and reduced manifest carry the field types of subflow inputs and outputs. */
  plan?: { patch?: unknown; reduced?: unknown } | null;
  /** The definition read back after a write. */
  definition?: unknown;
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const asList = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.map(asRecord).filter((r): r is Record<string, unknown> => r !== undefined) : [];

/** Whether a field descriptor (`{type, type_label, ...}`) is of a password type. */
function passwordTyped(field: Record<string, unknown>): boolean {
  return TYPE_FIELDS.some((f) => typeText(field[f]).some((t) => PASSWORD_TYPE.test(t)));
}
/** Whether a field descriptor names a field type at all. */
function typed(field: Record<string, unknown>): boolean {
  return TYPE_FIELDS.some((f) => typeText(field[f]).some((t) => t !== ""));
}

/**
 * The planned changes of a flow update with the old and new values of password-typed subflow inputs and outputs
 * masked.
 *
 * core's planner gives a subflow input or output change as `{component: 'input' | 'output', input: <name>, before:
 * <saved default>, after: <new default>}`, without the field type, and lists it for any change to the field (a label
 * only, too): so a password field with a neutral name would show its saved default. The types come from the plan:
 * its patch carries each updated field's full descriptor (type from the manifest, else the saved one) and each
 * inserted field's; its reduced manifest says whether the manifest gave the type (then the saved type is not known
 * from the patch). The definition read back after a write gives the new types. A value whose field type is a
 * password type, or cannot be determined, is masked; the saved id of a deleted field is kept. Credential-like names
 * and other components are left to {@link redactStructured}.
 */
export function maskFlowChanges(source: FlowChangeSource): Redacted<Record<string, unknown>[]> {
  let redacted = 0;
  const patch = asRecord(source.plan?.patch);
  const reduced = asRecord(source.plan?.reduced);
  const definition = asRecord(source.definition);
  const types = (kind: "inputs" | "outputs") => {
    /** name -> whether the saved type is a password type; absent when not known. */
    const saved = new Map<string, boolean>();
    /** name -> whether the new type is a password type; absent when not known. */
    const next = new Map<string, boolean>();
    const manifestTyped = new Set(asList(reduced?.[kind]).filter(typed).map((e) => String(e.name)));
    const section = asRecord(patch?.[kind]);
    for (const field of asList(section?.update)) {
      if (typeof field.name !== "string" || !typed(field)) continue;
      next.set(field.name, passwordTyped(field));
      if (!manifestTyped.has(field.name)) saved.set(field.name, passwordTyped(field));
    }
    for (const field of asList(section?.insert)) {
      if (typeof field.name === "string" && typed(field)) next.set(field.name, passwordTyped(field));
    }
    for (const key of kind === "inputs" ? ["inputs", "flowInputs"] : ["outputs", "flowOutputs"]) {
      for (const field of asList(definition?.[key])) {
        if (typeof field.name === "string" && typed(field) && !next.has(field.name)) next.set(field.name, passwordTyped(field));
      }
    }
    const deleted = new Set(Array.isArray(section?.delete) ? section.delete.filter((d): d is string => typeof d === "string") : []);
    return { saved, next, deleted };
  };
  const byComponent = { input: types("inputs"), output: types("outputs") };
  const mask = (value: unknown): unknown => {
    if (value === null || value === undefined || value === "" || typeof value === "boolean") return value;
    redacted++;
    return REDACTED;
  };
  const changes = source.changes.map((change) => {
    const known = change.component === "input" || change.component === "output" ? byComponent[change.component] : undefined;
    if (!known) return { ...change };
    const name = String(change.input);
    // A delete: `before` is the saved field's id, `after` null.
    if (change.after === null && typeof change.before === "string" && known.deleted.has(change.before)) return { ...change };
    return {
      ...change,
      before: known.saved.get(name) === false ? change.before : mask(change.before),
      after: known.next.get(name) === false ? change.after : mask(change.after),
    };
  });
  return { value: changes, redacted };
}

export interface JsonBlockOptions {
  /** Indentation for JSON.stringify. */
  indent?: number;
  /** Values the caller already replaced with the placeholder (counted in the note). */
  alreadyRedacted?: number;
  /**
   * The write tool this document is normally passed back to (update_flow_action, update_flow, ...). When values were
   * redacted or the document was cut, the result says it must not be passed back as it is.
   */
  passBackTo?: string;
  /** What to ask for instead when the document is cut. */
  narrower: string;
}

/**
 * A structured document as fenced data: redacted by key before serialization (valid JSON), then fenced. When values
 * were replaced, a line before the fence says so; neither a redacted nor a cut document is ever offered for
 * resubmission as it is.
 */
export function jsonBlock(value: unknown, what: string, options: JsonBlockOptions): string {
  const { value: safe, redacted: found } = redactStructured(value);
  const redacted = found + (options.alreadyRedacted ?? 0);
  const json = JSON.stringify(safe ?? null, null, options.indent) ?? "null";
  const passBack = options.passBackTo ? ` to ${options.passBackTo}` : " to a write tool";
  const onCut =
    `the document above is INCOMPLETE and not valid JSON: do not pass it back${passBack}. Ask for a narrower view, ` +
    options.narrower;
  const note = redacted
    ? `${redacted} credential-like value(s) (a key or input named like password, token, secret, api key, ..., a field of password type, or a subflow input or output whose type is not known) were ` +
      `replaced with "${REDACTED}" before this was returned. Do not pass this document back${passBack} as it is: the ` +
      `placeholder would be saved in place of the real value. Replace each "${REDACTED}" with the real value, or leave ` +
      "that part out, first.\n"
    : "";
  return `${note}${fenceData(json, what, onCut)}`;
}
