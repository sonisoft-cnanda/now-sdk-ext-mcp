import * as core from "@sonisoft/now-sdk-ext-core";
import { z } from "zod";
import { withConnectionRetry } from "./connection.js";
import { isCredentialName, redactStructured } from "./structured-redaction.js";

// Keep the optional API structural: older Core installations must still load and serve legacy reads.
interface Diagnostics {
  explainColumn(table: string, field: string): Promise<unknown>;
  inspectKeys(table: string, keys: readonly string[]): Promise<unknown>;
}
type Manager = new (instance: core.ServiceNowInstance) => Diagnostics;
const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

export async function diagnose(instance: string | undefined, table: string, target: string | string[]) {
  const Manager = (core as { SchemaDiagnostics?: Manager }).SchemaDiagnostics;
  const method = typeof target === "string" ? "explainColumn" : "inspectKeys";
  if (typeof Manager !== "function" || typeof Manager.prototype?.[method] !== "function") {
    return fail("Schema evidence is unsupported by this Core. Upgrade to a Core with SchemaDiagnostics v1 or omit evidence for the legacy read.");
  }
  let raw: unknown;
  try {
    raw = await withConnectionRetry(instance, sn => typeof target === "string"
      ? new Manager(sn).explainColumn(table, target)
      // Count stricter transport-only sensitive names as unsafe, without exposing them to Core.
      : new Manager(sn).inspectKeys(table, target.map(name => isCredentialName(name) && !core.isSecretKey(name) ? '' : name)));
  } catch (error) {
    return fail(core.isPolicyRefusal(error) ? "Schema evidence read refused by policy." :
      "Schema evidence could not be read. Check the instance, schema names and read access.");
  }
  try {
    const clean = redactStructured(raw);
    requireValid(!clean.redacted && JSON.stringify(clean.value) === JSON.stringify(raw));
    return typeof target === "string" ? columnResponse(column.parse(clean.value), table, target)
      : keysResponse(keys.parse(clean.value), table, target);
  } catch {
    return fail("Unsupported or inconsistent schema evidence. Check Core compatibility; no conclusions were returned.");
  }
}

// Strict v1 disclosure list. Reject, rather than silently strip, any additions or redacted witnesses.
const obj = z.strictObject;
const lit = z.literal;
const count = z.number().int().nonnegative().safe();
const identifier = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,79}$/).refine(name =>
  !Object.hasOwn(Object.prototype, name) && name !== "prototype" && !/[a-f0-9]{32}/i.test(name) && !isCredentialName(name));
const flag = z.union([z.boolean(), lit("unknown")]);
const dependsOn = z.tuple([lit("h"), lit("d")]);
const hierarchy = obj({ id: lit("h"), relation: lit("sys_db_object"), seen: count, coverage: z.enum(["complete", "not-requested"]) });
const scan = {
  coverage: z.enum(["complete", "partial"]), pages: count.min(1).max(40), seen: count.max(20000), total: count.optional(),
  gaps: z.array(z.enum(["count-unknown", "count-changed", "count-invalid", "unreturned", "limit", "identity-missing",
    "duplicate", "out-of-order", "window-invalid", "field-unavailable"])),
  stop: z.enum(["count", "short-page", "limit", "inconsistent"]),
  unavailableFields: z.array(z.enum(["sys_id", "name", "element", "active", "internal_type", "reference", "mandatory", "read_only",
    "default_value", "use_dynamic_default", "dynamic_default_value", "override_mandatory", "mandatory_override", "override_read_only",
    "read_only_override", "override_default_value", "default_value_override"])),
};
const dictionary = { id: lit("d"), relation: lit("sys_dictionary") };
const override = { id: lit("o"), relation: lit("sys_dictionary_override") };
const envelope = {
  version: lit(1), delivery: z.union([obj({ state: lit("full") }), obj({ state: lit("reduced"), omitted: z.array(obj({
    section: z.enum(["decisions", "context", "reference", "suggestions"]), reason: z.enum(["budget", "redaction"]), count: count.min(1),
  })).min(1) })]),
};
const scope = { table: identifier, visibility: lit("caller") };
const unknown = obj({ basis: lit("unknown"), reason: z.enum(["partial-inventory", "invalid-scope", "activity-unknown", "ambiguous",
  "no-active-definition", "override-unavailable", "flag-unknown", "missing", "null", "invalid", "empty", "redacted"]) });
const definition = z.string().regex(/^dr[1-9]\d{0,4}$/);
const winner = (rule: string) => z.union([unknown, obj({ basis: lit("derived"), from: definition, rule: lit(rule), dependsOn })]);
const setting = <T extends z.ZodTypeAny>(value: T) => z.union([unknown, obj({ basis: lit("observed"), from: z.string(), value })]);
const column = obj({
  result: obj({ origin: winner("furthest-active"), selected: winner("nearest-active"), settings: obj({
    mandatory: setting(z.boolean()), readOnly: setting(z.boolean()), default: setting(z.enum(["configured", "cleared", "empty"])),
    reference: setting(identifier.nullable()),
  }) }),
  evidence: obj({ ...envelope, kind: lit("field"), scope: obj({ ...scope, field: identifier, includeInactive: lit(false) }),
    sources: z.tuple([hierarchy, obj({ ...dictionary, ...scan }), z.union([obj({ ...override, ...scan }), obj({ ...override, coverage: lit("unavailable") })])]),
    hierarchy: obj({ names: z.array(identifier).min(1), root: identifier,
      edges: z.array(obj({ child: identifier, parent: identifier, parentRef: z.string(), rowRef: z.string() })) }),
    definitions: z.array(obj({ row: definition, table: identifier, active: flag })),
    overrides: z.array(obj({ row: z.string().regex(/^or[1-9]\d{0,4}$/), table: identifier, mandatory: flag, readOnly: flag, default: flag })),
  }),
});
const witness = z.string().regex(/^r[1-9]\d{0,4}$/);
const keys = obj({
  result: obj({ omitted: obj({ unsafe: count, budget: count }), decisions: z.array(z.union([
    obj({ field: identifier, membership: lit("present"), basis: lit("observed"), from: witness }),
    obj({ field: identifier, membership: lit("absent-in-scope"), basis: lit("derived"), rule: lit("no-eligible-name") }),
    obj({ field: identifier, membership: lit("unknown"), basis: lit("unknown"), reason: lit("unverified-inventory") }),
  ])).max(32) }),
  evidence: obj({ ...envelope, kind: lit("keys"), scope: obj({ ...scope, tables: z.array(identifier) }),
    sources: z.tuple([hierarchy, z.union([obj({ ...dictionary, ...scan }), obj({ ...dictionary, coverage: lit("not-requested") })])]),
    eligibleNames: count, gaps: z.array(z.enum(["invalid-definition", "unknown-activity", "conflict", "missing-sentinel"])),
    decisions: z.array(obj({ field: identifier, dependsOn, observations: z.array(obj({ row: witness, owner: identifier, active: flag })),
      suggestions: obj({ names: z.array(identifier).max(3), matched: count, bestCount: count,
        uniqueness: z.enum(["unique", "tied", "none", "unknown"]) }).optional() })).max(32),
  }),
});

type Column = z.infer<typeof column>;
type Keys = z.infer<typeof keys>;
type Evidence = Column["evidence"] | Keys["evidence"];
function requireValid(ok: boolean): asserts ok {
  if (!ok) throw new Error("Invalid schema evidence");
}

function checkScope(e: Evidence, table: string, names: string[]) {
  requireValid(Buffer.byteLength(JSON.stringify(e)) <= 16384 && e.scope.table === table &&
    new Set(names).size === names.length && (!names.length || names[0] === table));
  const [h] = e.sources;
  requireValid(h.seen === names.length && h.coverage === (names.length ? "complete" : "not-requested"));
  for (const s of e.sources) {
    if (!("pages" in s)) continue;
    requireValid(s.seen <= s.pages * 500 && (s.total === undefined || s.total >= s.seen));
    if (s.coverage === "complete") requireValid(s.total === s.seen && s.stop === "count" && !s.gaps.length && !s.unavailableFields.length);
  }
  return e.delivery.state === "reduced" ? e.delivery.omitted : [];
}

function response(report: Column | Keys, summary: string) {
  const { sources, delivery } = report.evidence;
  const limits = sources.filter(s => s.coverage !== "complete").map(s => `${s.relation}: ${s.coverage}`);
  if (delivery.state === "reduced") limits.push(...delivery.omitted.map(o => `${o.count} ${o.section} omitted (${o.reason})`));
  const text = `${summary} Caller-visible schema only; not write access.${limits.length ? ` Limits: ${limits.join("; ")}.` : ""}`;
  return { structuredContent: report, content: [{ type: "text" as const, text }] };
}

function columnResponse(report: Column, table: string, field: string) {
  const { evidence: e, result: { selected, origin, settings } } = report;
  const { names, root, edges } = e.hierarchy;
  const omitted = checkScope(e, table, names);
  requireValid(e.scope.field === field && root === names.at(-1) && edges.length === names.length - 1);
  edges.forEach((edge, i) => requireValid(edge.child === names[i] && edge.parent === names[i + 1] &&
    edge.parentRef === `t${i + 2}` && edge.rowRef === edge.parentRef));
  const [, d, o] = e.sources;
  const definitions = new Map(e.definitions.map(r => [r.row, r]));
  const overrides = new Map(e.overrides.map(r => [r.row, r]));
  requireValid(definitions.size === e.definitions.length && overrides.size === e.overrides.length);
  for (const row of definitions.values()) requireValid(names.includes(row.table) && Number(row.row.slice(2)) <= d.seen);
  for (const row of overrides.values()) requireValid(names.includes(row.table) && "seen" in o && Number(row.row.slice(2)) <= o.seen);
  for (const item of omitted) requireValid(item.section === "context" && item.reason === "budget" ||
    item.section === "reference" && item.reason === "redaction" && settings.reference.basis === "unknown" && settings.reference.reason === "redacted");
  const depth = (name: string) => names.indexOf(name);
  const owner = (fact: typeof selected, nearest: boolean) => {
    if (fact.basis === "unknown") return `unknown (${fact.reason})`;
    const row = definitions.get(fact.from);
    requireValid(row?.active === true && d.stop === "count" && d.total === d.seen && d.gaps.every(g => g === "field-unavailable"));
    // Only delivered rows can contradict the claim, including unknown activity at a competing depth.
    for (const other of definitions.values()) {
      if (other !== row && other.active !== false) requireValid(nearest ? depth(other.table) > depth(row.table) : depth(other.table) < depth(row.table));
    }
    return row.table;
  };
  const selectedTable = owner(selected, true), originTable = owner(origin, false);
  const summary = [`${table}.${field}: selected ${selectedTable}, origin ${originTable}`];
  if (selected.basis === "derived" && origin.basis === "derived") requireValid(names.indexOf(selectedTable) <= names.indexOf(originTable));
  for (const key of ["mandatory", "readOnly", "default", "reference"] as const) {
    const fact = settings[key];
    if (fact.basis === "unknown") summary.push(`${key} unknown (${fact.reason})`);
    else {
      requireValid(selected.basis === "derived" && (fact.from === selected.from || key !== "reference" && overrides.get(fact.from)?.[key] === true));
      const source = overrides.get(fact.from);
      if (key !== "reference") {
        requireValid(origin.basis === "derived");
        if (originTable !== table) requireValid("seen" in o && o.stop === "count" && o.total === o.seen && o.gaps.every(g => g === "field-unavailable"));
        const limit = source ? depth(source.table) : depth(selectedTable);
        if (source) requireValid(limit < depth(originTable) && limit <= depth(selectedTable));
        for (const row of overrides.values()) {
          if (row !== source && depth(row.table) < depth(originTable) && depth(row.table) <= limit) requireValid(row[key] === false);
        }
      }
      summary.push(`${key} ${fact.value ?? "(none)"}${source ? ` (override on ${source.table})` : ""}`);
    }
  }
  return response(report, `${summary.join("; ")}.`);
}

function keysResponse(report: Keys, table: string, requested: string[]) {
  const { evidence: e, result: { decisions, omitted } } = report;
  const names = e.scope.tables;
  const reductions = checkScope(e, table, names);
  const fields = requested.filter(name => identifier.safeParse(name).success);
  const [, d] = e.sources;
  const seen = "seen" in d ? d.seen : 0;
  requireValid(!!fields.length === !!names.length && !!fields.length === ("seen" in d) && e.eligibleNames <= seen &&
    omitted.unsafe === requested.length - fields.length && decisions.length + omitted.budget === fields.length && decisions.length === e.decisions.length);
  for (const reason of ["budget", "redaction"] as const) {
    const n = reductions.filter(r => r.section === "decisions" && r.reason === reason).reduce((sum, r) => sum + r.count, 0);
    requireValid(n === (reason === "budget" ? omitted.budget : omitted.unsafe));
  }
  requireValid(reductions.every(r => r.section === "decisions" || r.section === "suggestions" && r.reason === "redaction"));
  const refs = new Set<string>();
  const complete = d.coverage === "complete" && !e.gaps.length;
  const findings: string[] = [];
  let present = 0;
  decisions.forEach((decision, i) => {
    const { field, observations, suggestions } = e.decisions[i];
    requireValid(field === decision.field && field === fields[i]);
    for (const row of observations) {
      requireValid(names.includes(row.owner) && !refs.has(row.row) && Number(row.row.slice(1)) <= seen);
      refs.add(row.row);
    }
    if (decision.membership === "present") {
      requireValid(!suggestions && observations.some(row => row.row === decision.from && row.active === true));
      present++;
    } else {
      if (decision.membership === "absent-in-scope") requireValid(complete && e.eligibleNames > 0 && observations.every(row => row.active === false));
      if (suggestions) requireValid(suggestions.names.length === Math.min(3, suggestions.matched) && suggestions.bestCount <= suggestions.matched &&
        suggestions.matched <= e.eligibleNames && (decision.membership === "absent-in-scope" || suggestions.uniqueness === "unknown"));
      findings.push(`${field}: ${decision.membership}`);
    }
  });
  requireValid(present <= e.eligibleNames);
  const incomplete = !complete || !decisions.length || omitted.unsafe || omitted.budget || decisions.some(r => r.membership === "unknown");
  const shown = findings.slice(0, 4);
  if (shown.length < findings.length) shown.push(`${findings.length - shown.length} more in structuredContent`);
  const gaps = e.gaps.length ? ` (${e.gaps.join(", ")})` : "";
  return response(report, `${table}: ${present} present${shown.length ? `; ${shown.join("; ")}` : ""}. ` +
    `${incomplete ? `Incomplete check${gaps}. ` : ""}Keys only; values and conditions not checked.`);
}
