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
  /**
   * The saved definition the plan was made against (core's `readFlowDefinition` result, or a raw definition): the
   * field types of step and trigger inputs (`inputs[].parameter.type`) and of subflow inputs and outputs. Absent when
   * it could not be read: then a step input is shown only when the patch carries its type (a subflow step's update).
   */
  saved?: unknown;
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

/** A step input's field type: `true` a password type, `false` another type, `undefined` not known. */
function inputPasswordType(field: Record<string, unknown>): boolean | undefined {
  const parts = [field, asRecord(field.parameter)].filter((r): r is Record<string, unknown> => r !== undefined);
  if (parts.some(passwordTyped)) return true;
  return parts.some(typed) ? false : undefined;
}

/** The first non-empty list under one of `keys`, in the record or its `definition` (a `readFlowDefinition` result). */
function savedList(saved: Record<string, unknown> | undefined, keys: readonly string[]): Record<string, unknown>[] {
  for (const source of [saved, asRecord(saved?.definition)]) {
    for (const key of keys) {
      const list = asList(source?.[key]);
      if (list.length) return list;
    }
  }
  return [];
}

/** A step's order as core's planner matches it: `3` for `3` or `"3"`, `1` for the nested `"2➛1"`; `null` when none. */
function stepOrder(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Number.parseInt(value.split("➛").pop() ?? "", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Saved definition keys and patch sections of each step component of core's change entries. */
const STEP_SOURCES = {
  action: { saved: ["actionInstances", "actions"], patch: "actions" },
  subflow: { saved: ["subFlowInstances", "subflows"], patch: "subflows" },
  flowLogic: { saved: ["flowLogicInstances", "flowLogics"], patch: "flowLogics" },
  trigger: { saved: ["triggerInstances"], patch: "triggerInstances" },
} as const;
type StepComponent = keyof typeof STEP_SOURCES;

/**
 * Change entries core's planner gives for a step itself rather than one of its inputs: `insert` / `delete` (a whole
 * step), `order`, `parent`, and a subflow step's `comment` and `waitForCompletion`.
 */
const STEP_FIELDS = new Set(["insert", "delete", "order", "parent", "comment", "waitForCompletion"]);

/**
 * The planned changes of a flow update with the old and new values of password-typed (or untyped) inputs masked.
 *
 * core's planner gives a change as `{component, order, type, input, before, after}` without the field type, and
 * lists a subflow input or output for any change to it (a label only, too), so a password field with a neutral name
 * would show its saved value:
 *
 * - A step or trigger input (`component` `action`, `subflow`, `flowLogic`, `trigger`): the types come from the saved
 *   definition (`inputs[].parameter.type`) of the steps of that kind at the change's order (every saved trigger for a
 *   trigger input), and from the patch's inserted or updated steps at that order that carry the input's type. Its
 *   `before` and `after` are shown only when every such step declares the input with a type that is not a password
 *   type; otherwise (a password type, no type, or no step found) both are masked. A change to the
 *   step itself (`insert`, `delete`, `order`, `parent`, `comment`, `waitForCompletion`, when no step declares an input
 *   of that name) is shown when the saved definition was read, and otherwise only for an `insert` or `delete`.
 * - A subflow input or output (`component` `input` / `output`): the saved type comes from the saved definition, else
 *   from the patch (each updated field's full descriptor, its type from the manifest, else the saved one: the reduced
 *   manifest says which); the new type from the patch and the definition read back after a write. `before` is shown
 *   only when the saved type is known not to be a password type; `after` only when the new type is known not to be
 *   one, and the value is either a new field's, one the manifest supplied (and different from `before`), or the saved
 *   value of a field whose saved type is known not to be a password type (a type change without a default keeps the
 *   saved, possibly secret, value). The saved id of a deleted field is kept.
 *
 * Credential-like names and other components are left to {@link redactStructured}.
 */
export function maskFlowChanges(source: FlowChangeSource): Redacted<Record<string, unknown>[]> {
  let redacted = 0;
  const patch = asRecord(source.plan?.patch);
  const reduced = asRecord(source.plan?.reduced);
  const definition = asRecord(source.definition);
  const saved = asRecord(source.saved);
  const types = (kind: "inputs" | "outputs") => {
    /** name -> whether the saved type is a password type; absent when not known. */
    const before = new Map<string, boolean>();
    /** name -> whether the new type is a password type; absent when not known. */
    const next = new Map<string, boolean>();
    const entries = asList(reduced?.[kind]);
    const manifestTyped = new Set(entries.filter(typed).map((e) => String(e.name)));
    /** Fields whose new default the manifest gave. */
    const supplied = new Set(
      entries.filter((e) => (e.defaultValue ?? e.default_value) !== undefined).map((e) => String(e.name))
    );
    for (const field of savedList(saved, kind === "inputs" ? ["inputs", "flowInputs"] : ["outputs", "flowOutputs"])) {
      if (typeof field.name === "string" && typed(field)) before.set(field.name, passwordTyped(field));
    }
    const section = asRecord(patch?.[kind]);
    for (const field of asList(section?.update)) {
      if (typeof field.name !== "string" || !typed(field)) continue;
      next.set(field.name, passwordTyped(field));
      if (!manifestTyped.has(field.name) && !before.has(field.name)) before.set(field.name, passwordTyped(field));
    }
    const inserted = new Set<string>();
    for (const field of asList(section?.insert)) {
      if (typeof field.name !== "string") continue;
      inserted.add(field.name);
      if (typed(field)) next.set(field.name, passwordTyped(field));
    }
    for (const key of kind === "inputs" ? ["inputs", "flowInputs"] : ["outputs", "flowOutputs"]) {
      for (const field of asList(definition?.[key])) {
        if (typeof field.name === "string" && typed(field) && !next.has(field.name)) next.set(field.name, passwordTyped(field));
      }
    }
    const deleted = new Set(Array.isArray(section?.delete) ? section.delete.filter((d): d is string => typeof d === "string") : []);
    return { before, next, supplied, inserted, deleted };
  };
  const byComponent = { input: types("inputs"), output: types("outputs") };

  /** Per step component: each step's order and its inputs' types (name -> password type; undefined when untyped). */
  const steps = new Map<StepComponent, Array<{ order: number | null; inputs: Map<string, boolean | undefined> }>>();
  for (const [component, where] of Object.entries(STEP_SOURCES) as Array<[StepComponent, (typeof STEP_SOURCES)[StepComponent]]>) {
    const list: Array<{ order: number | null; inputs: Map<string, boolean | undefined> }> = [];
    for (const step of savedList(saved, where.saved)) {
      const inputs = new Map<string, boolean | undefined>();
      for (const field of asList(step.inputs)) if (typeof field.name === "string") inputs.set(field.name, inputPasswordType(field));
      list.push({ order: stepOrder(step.order), inputs });
    }
    // Inserted steps, and updates that carry the input's type (a subflow step's): only typed inputs, so an update
    // that names an input without its type never vouches for it.
    const section = asRecord(patch?.[where.patch]);
    for (const step of [...asList(section?.insert), ...asList(section?.update)]) {
      const inputs = new Map<string, boolean | undefined>();
      for (const field of asList(step.inputs)) {
        const type = inputPasswordType(field);
        if (typeof field.name === "string" && type !== undefined) inputs.set(field.name, type);
      }
      if (inputs.size) list.push({ order: stepOrder(step.order), inputs });
    }
    steps.set(component, list);
  }
  /** Whether a step or trigger change's values may be shown. */
  const stepValuesShown = (change: Record<string, unknown>, component: StepComponent): boolean => {
    const name = String(change.input);
    const order = stepOrder(change.order);
    const candidates = (steps.get(component) ?? []).filter((s) => component === "trigger" || (order !== null && s.order === order));
    const declaring = candidates.filter((s) => s.inputs.has(name));
    if (declaring.length) return declaring.every((s) => s.inputs.get(name) === false);
    if (!STEP_FIELDS.has(name)) return false;
    if (saved) return true;
    return (name === "insert" && change.before === null) || (name === "delete" && change.after === null);
  };

  const mask = (value: unknown): unknown => {
    if (value === null || value === undefined || value === "" || typeof value === "boolean") return value;
    redacted++;
    return REDACTED;
  };
  const changes = source.changes.map((change) => {
    const component = String(change.component);
    if (Object.hasOwn(STEP_SOURCES, component)) {
      if (stepValuesShown(change, component as StepComponent)) return { ...change };
      return { ...change, before: mask(change.before), after: mask(change.after) };
    }
    const known = component === "input" || component === "output" ? byComponent[component] : undefined;
    if (!known) return { ...change };
    const name = String(change.input);
    // A delete: `before` is the saved field's id, `after` null.
    if (change.after === null && typeof change.before === "string" && known.deleted.has(change.before)) return { ...change };
    const savedSafe = known.before.get(name) === false;
    const isNew = change.before === null && known.inserted.has(name);
    const own = known.supplied.has(name) && change.after !== change.before;
    const afterShown = known.next.get(name) === false && (isNew || own || savedSafe);
    return {
      ...change,
      before: savedSafe ? change.before : mask(change.before),
      after: afterShown ? change.after : mask(change.after),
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
    ? `${redacted} credential-like value(s) (a key or input named like password, token, secret, api key, ..., a field of password type, or a planned change to a step, trigger or subflow input or output whose type is not known) were ` +
      `replaced with "${REDACTED}" before this was returned. Do not pass this document back${passBack} as it is: the ` +
      `placeholder would be saved in place of the real value. Replace each "${REDACTED}" with the real value, or leave ` +
      "that part out, first.\n"
    : "";
  return `${note}${fenceData(json, what, onCut)}`;
}
