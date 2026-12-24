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
 * - in a string that is an encoded field map (`user_password=x^name=Bob`, how Create Record and Update Record save
 *   their fields), the value of each credential-named field is replaced;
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

/** One `field=value` of an encoded field map; `^` inside a value is doubled. */
const MAP_FIELD = /(^|\^)([A-Za-z_][A-Za-z0-9_.]*)=((?:[^^]|\^\^)*)/g;
/** A value that is exactly one data pill refers to a value and is not one. */
const SINGLE_PILL = /^\{\{[^{}]+\}\}$/;

/**
 * Redact one string. Each credential field of an encoded field map is handled here (masked, or kept when it is empty
 * or only a pill) and never reaches `redactMessage`, which would match `password=[redacted]` or `password={{pill}}` again and
 * leave a stray bracket; the text between those fields does.
 */
function redactText(text: string): string {
  let out = "";
  let from = 0;
  for (const match of text.matchAll(MAP_FIELD)) {
    const [whole, lead, field, value] = match;
    if (!isCredentialName(field.split(".").pop()!)) continue;
    out += redactMessage(text.slice(from, match.index)) + `${lead}${field}=${!value || SINGLE_PILL.test(value.trim()) ? value : REDACTED}`;
    from = match.index + whole.length;
  }
  return out + redactMessage(text.slice(from));
}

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
      const out = redactText(node);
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
          // A value already replaced (by maskSensitiveChanges) is not counted twice.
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
    ? `${redacted} credential-like value(s) (a key or input named like password, token, secret, api key, ..., a password field, a value whose field type is unknown, or a planned change marked sensitive by the flow planner) were ` +
      `replaced with "${REDACTED}" before this was returned. Do not pass this document back${passBack} as it is: the ` +
      `placeholder would be saved in place of the real value. Replace each "${REDACTED}" with the real value, or leave ` +
      "that part out, first.\n"
    : "";
  return `${note}${fenceData(json, what, onCut)}`;
}
