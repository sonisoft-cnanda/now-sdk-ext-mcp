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
 * - an object whose `name` names a credential has its value-carrying fields (`value`, `displayValue`,
 *   `default_value`, ...) replaced;
 * - every other string goes through `redactMessage`, so a `Bearer ...` or `password=...` inside text is caught too.
 *
 * The result is still valid JSON, and the caller is told how many values were replaced.
 */

/** Credential names core's `isSecretKey` does not cover. */
const EXTRA_SECRET_KEY = /^(private[_-]?key|privatekey|passphrase|pwd|x[_-]api[_-]key|api[_-]key|client[_-]?key|signing[_-]?key|bearer)$/i;

/** Fields that carry an input's or output's value, masked when a sibling `name` names a credential. */
const VALUE_FIELD = /value|^default$/i;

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
      const named = typeof record.name === "string" && isCredentialName(record.name);
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(record)) {
        const child = record[key];
        const empty = child === null || child === undefined || child === "";
        if (isCredentialName(key) || (named && VALUE_FIELD.test(key))) {
          // An empty value is kept as it is: it carries no secret, and "empty" is itself a useful fact.
          out[key] = empty || typeof child === "boolean" ? child : mask();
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
  const { value: safe, redacted } = redactStructured(value);
  const json = JSON.stringify(safe ?? null, null, options.indent) ?? "null";
  const passBack = options.passBackTo ? ` to ${options.passBackTo}` : " to a write tool";
  const onCut =
    `the document above is INCOMPLETE and not valid JSON: do not pass it back${passBack}. Ask for a narrower view, ` +
    options.narrower;
  const note = redacted
    ? `${redacted} credential-like value(s) (a key or input named like password, token, secret, api key, ...) were ` +
      `replaced with "${REDACTED}" before this was returned. Do not pass this document back${passBack} as it is: the ` +
      `placeholder would be saved in place of the real value. Replace each "${REDACTED}" with the real value, or leave ` +
      "that part out, first.\n"
    : "";
  return `${note}${fenceData(json, what, onCut)}`;
}
