import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  AccessAnalyzer, FieldAccessRules, FieldBehavior, RoleGrants, RoleInspector, VisibilityCheck,
  isAccessAnalyzerError, isPolicyRefusal, type AccessReport, type CheckAccessOptions, type SavedAnalysis,
  type CriteriaMatch, type FieldAccessRule, type FieldEffect, type OperationAccess, type RoleChangePlan, type RolePath,
} from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { readInstanceParam } from "../common/instance-param.js";
import { annotationsFor } from "../common/annotations.js";
import { hasTool } from "../common/session-tools.js";
import { changeFailure, changeTime, confirmParam, failure, hostOf, mismatch, refused, tokenOf, within } from "../common/plan-confirm.js";
import { clean, cleanMessage, dataBlock, text } from "../common/tool-text.js";
import { redactStructured } from "../common/structured-redaction.js";
import { instanceParam, sysId } from "./working-set.js";

const recordParam = sysId("sys_id of the record.");
const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,79}$/);
const tableParam = identifier.describe("The table. For a record, the record's own class (incident, not task).");
const exactName = z.string().trim().min(1).max(255).refine(
  (name) => !/[\\^=<>~!,*\p{Cc}]|javascript\s*:/iu.test(name), "Use an exact name without query operators, or a sys_id."
);
const named = (what: string) => exactName.describe(`${what}, by name or sys_id.`);
const userParam = named("The user (user name)");
const NO_RETRY = { retry: false } as const;

const DECISIONS = { allowed: "allowed", refused: "REFUSED", depends_on_record: "depends on the record", not_evaluated: "NOT EVALUATED" } as const;
const operationLines = (operations: OperationAccess[]): string[] =>
  operations.flatMap(({ operation, decision, blocks }) => [
    `${operation}: ${DECISIONS[decision]}`,
    ...blocks.flatMap((block) => [
      `  ${clean(block.path)}: ${block.reason === "deny_unless" ? "every one of these rules has to pass" : "one of these rules has to pass"}`,
      ...block.acls.map((acl) => `    ${acl.sysId}: ${acl.roles.length ? `roles ${acl.roles.map(clean).join(", ")}` : "no roles"}; failed: ${acl.failedChecks.join(", ") || "-"}`),
    ]),
  ]);
const READS = { returned: "came back", not_returned: "did not come back", refused: "was refused", not_checked: "WAS NOT CHECKED" } as const;

const analysisInput = {
  instance: instanceParam, user: userParam, table: tableParam, record: recordParam,
  field: identifier.optional().describe("Check this field instead of the whole record. Needs record."),
  operations: z.array(z.enum(["create", "read", "write", "delete"])).min(1).max(4)
    .refine((ops) => new Set(ops).size === ops.length, "Name each operation once.").optional()
    .describe("Default: read and write, plus delete for a record and create and delete for a table. Create requires omitting record."),
};

const unsavedInput = {
  ...analysisInput, record: recordParam.optional(), with_role: named("Also evaluate this role by itself").optional(),
};

function reportResult(r: AccessReport, askedForRead = false) {
  const ran = r.queryRules.filter((rule) => rule.ran), read = r.readAsUser;
  const lines = [
    `${r.user.userName} on ${r.table}${r.field ? `.${r.field}` : ""}${r.record ? ` ${r.record}` : ""}`,
    ...operationLines(r.operations),
    ...(read && askedForRead ? [`Read as the user: the record ${READS[read.result]}${read.fieldReturned === false ? ", without the field" : ""}${read.reason ? ` (${read.reason})` : ""}`] : []),
    ...(ran.length ? ["Business rules that filter rows and ran:", ...ran.map((rule) => `  ${rule.sysId}: ${rule.name} (${rule.table})`)] : []),
    ...(r.role ? [`Role ${r.role.name} by itself (${r.role.heldByUser ? "the user has it" : "the user does not have it"}):`, ...operationLines(r.role.operations).map((line) => `  ${line}`)] : []),
    ...r.notes.map((note) => `Note: ${note}`),
  ];
  return { ...text([dataBlock(lines.map(clean).join("\n"), "Access", "one operation at a time")]), structuredContent: { ...redactStructured(r).value } };
}

// Only a missing application warrants manual investigation. A policy refusal is not an invitation to bypass it.
function analyzerFailure(tool: string, error: unknown, origin: string, target?: CheckAccessOptions, attemptedSave = false) {
  const message = refused(tool, error);
  if (isPolicyRefusal(error)) return failure([message]);
  if (isAccessAnalyzerError(error) && error.reason === "analyzer_unavailable") {
    const table = target?.table ?? "<table>";
    return failure([
      message, `Access Analyzer in App Manager: ${origin}/now/app-manager/home/app/id/21d5e77677171110638cfe21fe5a993c/`,
      "Manual checks on the same instance (not a verdict):",
      `list_user_roles(user: ${JSON.stringify(target?.user ?? "<user>")})`,
      `query_table(table: "sys_security_acl", query: "name=${table}^ORnameSTARTSWITH${table}.^active=true")`,
      `query_table(table: "sys_script", query: "collection=${table}^active=true")`,
    ]);
  }
  if (attemptedSave) return failure([message, "OUTCOME UNKNOWN: an analysis may have been saved. Do not repeat; inspect list_access_analyses first."]);
  return failure([message]);
}

async function analyze(tool: string, instance: string | undefined, options: CheckAccessOptions, confirm?: string) {
  if (!options.record && (options.field || options.readAsUser)) return failure(["A field or read_as_user requires a record."]);
  if (options.record && options.operations?.includes("create")) return failure(["Create is a table operation. Omit record and use run_access_analysis."]);
  const started = Date.now();
  let origin = "", attemptedSave = false;
  try {
    return await withConnectionRetry(instance, async (sn) => {
      origin = hostOf(sn);
      const analyzer = new AccessAnalyzer(sn);
      if (tool !== "save_access_analysis") return reportResult(await analyzer.checkAccess(options), options.readAsUser);

      // Re-resolve the name before confirming; pin the actual write to the previewed account, not a mutable name.
      const preview = await within(changeTime(started, 45_000), analyzer.checkAccess(options));
      const user = preview.user.sysId;
      if (!recordParam.safeParse(user).success) return failure(["Cannot verify the user. Nothing was saved."]);
      const token = tokenOf(sn, [tool, options, user]);
      if (confirm !== token) {
        const lines = [
          `On ${origin}: ${confirm ? mismatch : "Nothing was changed. "}To save this analysis, pass confirm: "${token}".`,
          `User sys_id: ${user}`, reportResult(preview).content[0].text,
        ];
        return confirm ? failure(lines) : text(lines);
      }
      const remaining = changeTime(started, 45_000);
      attemptedSave = true;
      const saved = await within(remaining, analyzer.checkAccess({ ...options, user, save: true }));
      if (!recordParam.safeParse(saved.savedAs).success) throw new Error("The saved analysis could not be verified.");
      return text([`Saved on ${origin}. Use get_access_analysis with sys_id: "${saved.savedAs}".`, reportResult(saved).content[0].text]);
    }, NO_RETRY);
  } catch (error) {
    return analyzerFailure(tool, error, origin, options, attemptedSave);
  }
}

export function registerCheckAccessTool(server: McpServer): void {
  server.registerTool(
    "check_access",
    {
      annotations: annotationsFor("check_access"), title: "Check Access",
      description: "Access Analyzer explains a user's access, blocking rules and row filters. Returns text and structured verdicts. " +
        "Without a record, conditions cannot be evaluated. Only with explicit read_as_user does it internally impersonate for one " +
        "record read in a separate read-only session, then end it. The instance logs impersonation. Always needs execute, write and admin. Never saves. " +
        "Use run_access_analysis for the same analysis without impersonation.",
      inputSchema: {
        ...unsavedInput,
        read_as_user: z.boolean().default(false).describe("Only with user approval: perform the logged read. Requires record and write permission."),
      },
    }, async ({ instance, user, table, record, field, operations, with_role, read_as_user }) =>
      analyze("check_access", instance, { user, table, record, field, operations, withRole: with_role, readAsUser: read_as_user, save: false }));
}

export function registerRunAccessAnalysisTool(server: McpServer): void {
  server.registerTool(
    "run_access_analysis",
    {
      annotations: annotationsFor("run_access_analysis"), title: "Run Access Analysis",
      description: "Explain access, blocking rules and row filters for a user on a table, record or field without impersonation or saving. " +
        "Without a record, conditions cannot be evaluated. Needs execute and admin." +
        (hasTool("save_access_analysis") ? " Use save_access_analysis for record history." : ""),
      inputSchema: { ...unsavedInput, instance: readInstanceParam },
    }, async ({ instance, user, table, record, field, operations, with_role }) =>
      analyze("run_access_analysis", instance, { user, table, record, field, operations, withRole: with_role, readAsUser: false, save: false }));
}

export function registerSaveAccessAnalysisTool(server: McpServer): void {
  server.registerTool(
    "save_access_analysis",
    {
      annotations: annotationsFor("save_access_analysis"), title: "Save Access Analysis",
      description: "Preview an analysis without impersonation. Show the user the instance and request. Only after approval, repeat with confirm " +
        "to rerun and persist the result in Access Analyzer history. Needs admin. Never retry an uncertain save; check list_access_analyses.",
      inputSchema: { ...analysisInput, confirm: confirmParam("save this analysis") },
    }, async ({ instance, user, table, record, field, operations, confirm }) =>
      analyze("save_access_analysis", instance, { user, table, record, field, operations, readAsUser: false, save: false }, confirm));
}

const analysisLine = (a: SavedAnalysis) => clean(`${a.sysId} ${a.lastRun} UTC: ${a.subject.kind} ${a.subject.name} (${a.subject.sysId}) on ${a.table}${a.field ? `.${a.field}` : ""} ${a.record}: ${a.operations}`);

async function history(tool: string, instance: string | undefined, read: (analyzer: AccessAnalyzer) => Promise<string[]>) {
  let origin = "";
  try {
    const lines = await withConnectionRetry(instance, (sn) => {
      origin = hostOf(sn);
      return read(new AccessAnalyzer(sn));
    });
    return text([dataBlock(lines.map(clean).join("\n"), "Access Analyzer history", "a smaller limit")]);
  } catch (error) {
    return analyzerFailure(tool, error, origin);
  }
}

export function registerListAccessAnalysesTool(server: McpServer): void {
  server.registerTool(
    "list_access_analyses",
    {
      annotations: annotationsFor("list_access_analyses"), title: "List Access Analyses",
      description: "List saved Access Analyzer requests, newest first. Use get_access_analysis with a returned sys_id for verdicts. Read-only.",
      inputSchema: { instance: readInstanceParam, limit: z.number().int().min(1).max(200).default(20) },
    }, async ({ instance, limit }) => history("list_access_analyses", instance, async (analyzer) => {
      const { analyses, hasMore } = await analyzer.listAnalyses({ limit });
      if (!analyses.length) return ["No saved analyses visible. Use run_access_analysis for a fresh verdict."];
      return [...analyses.map(analysisLine), ...(hasMore ? ["More analyses exist. Increase limit up to 200 or inspect Access Analyzer history."] : [])];
    }));
}

export function registerGetAccessAnalysisTool(server: McpServer): void {
  server.registerTool(
    "get_access_analysis",
    {
      annotations: annotationsFor("get_access_analysis"), title: "Get Access Analysis",
      description: "Read one saved Access Analyzer request and its per-operation results. These are historical, not current access.",
      inputSchema: { instance: readInstanceParam, sys_id: sysId("Saved request sys_id from list_access_analyses.") },
    }, async ({ instance, sys_id }) => history("get_access_analysis", instance, async (analyzer) => {
      const { analysis, results } = await analyzer.getAnalysis(sys_id);
      return [analysisLine(analysis), ...results.map((r) => `${r.operation}: ${r.overall}; ACL: ${r.acl}; data filtration: ${r.dataFiltration}; access handler: ${r.accessHandler}`),
        ...(results.length ? [] : ["No operation results visible. Use run_access_analysis for a fresh verdict."])];
    }));
}

const USES = { used: "USED", not_used: "not used", unclear: "UNCLEAR", inactive: "inactive" } as const;
const ruleLine = (rule: FieldAccessRule): string =>
  `  ${USES[rule.use]}: ${rule.name} (${rule.sysId}), ${rule.decisionType === "deny_unless" ? "deny unless" : "allow if"} ` +
  [
    rule.roles.length || rule.hiddenRoles ? `roles ${[...rule.roles, ...(rule.hiddenRoles ? [`${rule.hiddenRoles} hidden`] : [])].join(", ")}` : "no roles",
    ...(rule.hasCondition ? ["condition"] : []), ...(rule.hasScript ? ["script"] : []), ...(rule.limited ? ["only some records"] : []), ...(rule.adminOverrides ? [] : ["binds admins too"]),
  ].join("; ");

export function registerListFieldAccessRulesTool(server: McpServer): void {
  server.registerTool(
    "list_field_access_rules",
    {
      annotations: annotationsFor("list_field_access_rules"),
      title: "List Field Access Rules",
      description:
        "Every access control rule that could guard a field, on the table, its parents and the wildcards, and which of them the instance " +
        "uses: only the nearest name with an active rule counts, for the table and the field separately. Configuration, not an answer " +
        "about a user; for that use run_access_analysis. Read-only.",
      inputSchema: {
        instance: readInstanceParam, table: tableParam, field: identifier,
        operation: z.enum(["read", "write", "create", "delete"]).optional(),
        all: z.boolean().default(false).describe("Also rules that are inactive or not used."),
      },
    },
    async ({ instance, table, field, operation, all }) => {
      try {
        const r = await withConnectionRetry(instance, (sn) => new FieldAccessRules(sn).forField(table, field));
        const lines = r.operations.filter((o) => !operation || o.operation === operation).flatMap((o) => {
          const shown = o.rules.filter((rule) => all || rule.use === "used" || rule.use === "unclear");
          return [`${o.operation}:${shown.length < o.rules.length ? ` (${o.rules.length - shown.length} not used, left out)` : ""}${o.hidden ? ` (${o.hidden} more that you may not read)` : ""}`, ...shown.map(ruleLine)];
        });
        return text([`${r.table}.${r.field} (${clean(r.type)}, defined on ${clean(r.definedOn)})`, ...r.notes.map(clean), dataBlock(lines.map(clean).join("\n"), "Rules", "one operation")]);
      } catch (error) {
        return failure([refused("list_field_access_rules", error)]);
      }
    }
  );
}

const pathText = ({ group, roles }: RolePath): string => `${group === null ? "given directly" : `group "${group}"`}: ${roles.join(" > ")}`;

export function registerListUserRolesTool(server: McpServer): void {
  server.registerTool(
    "list_user_roles",
    {
      annotations: annotationsFor("list_user_roles"),
      title: "List User Roles",
      description:
        "The roles of a user and how the user comes by each: given directly, through a group or through another role. With role, every way " +
        "to that one. Needs the user_admin or admin role. Read-only.",
      inputSchema: { instance: readInstanceParam, user: userParam, role: named("Only this role").optional() },
    },
    async ({ instance, user, role }) => {
      try {
        const r = await withConnectionRetry(instance, (sn) => new RoleInspector(sn).rolesOf(user, role));
        const lines = r.roles.flatMap((entry) => role ? entry.paths.map(pathText) : [`${entry.role} (${pathText(entry.paths[0])}${entry.paths.length > 1 ? `, and ${entry.paths.length - 1} other way(s)` : ""})`]);
        const head = role ? `${clean(r.user.userName)} ${r.roles.length ? "has" : "does NOT have"} ${clean(role)}.` : `${clean(r.user.userName)} has ${r.roles.length} role(s).`;
        return text([head, ...(lines.length ? [dataBlock(lines.map(clean).join("\n"), "Roles", "one role")] : [])]);
      } catch (error) {
        return failure([refused("list_user_roles", error)]);
      }
    }
  );
}

export function registerListRoleHoldersTool(server: McpServer): void {
  server.registerTool(
    "list_role_holders",
    {
      annotations: annotationsFor("list_role_holders"),
      title: "List Role Holders",
      description: "Who has a role, given directly or inherited, by user name. list_user_roles says through what. Read-only.",
      inputSchema: {
        instance: readInstanceParam, role: named("The role"),
        direct_only: z.boolean().default(false).describe("Only users it was given to directly."),
        limit: z.number().int().min(1).max(1000).default(100).describe("How many to return, 1 to 1000."),
      },
    },
    async ({ instance, role, direct_only, limit }) => {
      try {
        const r = await withConnectionRetry(instance, (sn) => new RoleInspector(sn).holdersOf(role, { directOnly: direct_only, limit }));
        const lines = r.holders.map((h) => `${h.userName || h.sysId} (${h.name}): ${[...(h.direct ? ["direct"] : []), ...(h.inherited ? ["inherited"] : [])].join(" and ")}${h.active === false ? ", not active" : h.active === null ? ", cannot be read" : ""}`);
        return text([`${r.total ?? "An unknown number (more than 5000 grants) of"} user(s) have ${clean(r.role.name)}.${r.hasMore ? " Not all are listed." : ""}`, ...(lines.length ? [dataBlock(lines.map(clean).join("\n"), "Holders", "a smaller limit")] : [])]);
      } catch (error) {
        return failure([refused("list_role_holders", error)]);
      }
    }
  );
}

const VERDICTS = { blocked: "BLOCKED", limited: "limited", not_blocked: "nothing on the account blocks it" } as const;

export function registerCheckUserSignInTool(server: McpServer): void {
  server.registerTool(
    "check_user_sign_in",
    {
      annotations: annotationsFor("check_user_sign_in"),
      title: "Check User Sign-In",
      description:
        "What stops a user from signing in, as far as the account itself says: inactive, locked out, password change due, web services only; " +
        "and recent failed sign-ins. It knows nothing about passwords, single sign-on or network rules. Read-only." +
        (hasTool("unlock_user") ? " Use unlock_user to unlock a locked account." : ""),
      inputSchema: { instance: readInstanceParam, user: userParam },
    },
    async ({ instance, user }) => {
      try {
        const s = await withConnectionRetry(instance, (sn) => new RoleInspector(sn).signInState(user));
        return text([
          `${clean(s.user.userName)}: ${VERDICTS[s.verdict]}`, ...s.findings.map((f) => `${f.effect}: ${clean(f.text)}`), ...(s.lastSignIn ? [`Last sign-in: ${clean(s.lastSignIn)} UTC`] : []),
          ...(s.failedSignIns.length ? [dataBlock(s.failedSignIns.map((f) => clean(`${f.on} UTC from ${f.from}`)).join("\n"), "Failed sign-ins", "query sysevent")] : []),
        ]);
      } catch (error) {
        return failure([refused("check_user_sign_in", error)]);
      }
    }
  );
}

const criteriaLines = (title: string, criteria: CriteriaMatch[]): string[] =>
  criteria.length ? [`${title}:`, ...criteria.map((c) => `  ${c.matches === null ? "SCRIPT FAILED" : c.matches ? "met" : "not met"}: ${c.name} (${c.sysId})`)] : [];

export function registerCheckVisibilityTool(server: McpServer): void {
  server.registerTool(
    "check_visibility",
    {
      annotations: annotationsFor("check_visibility"),
      title: "Check Visibility",
      description:
        "Whether a user sees a catalog item, a knowledge article or a knowledge base, and which user criteria decide. The instance's own " +
        "checks give the answer. Name exactly one of item, article and knowledge_base. Changes nothing. Needs the admin role.",
      inputSchema: {
        instance: readInstanceParam, user: userParam,
        item: named("A catalog item").optional(),
        article: z.string().regex(/^(?:[A-Za-z]+\d+|[0-9a-f]{32})$/).optional().describe("Number or sys_id of a knowledge article."),
        knowledge_base: named("A knowledge base (title)").optional(),
      },
    },
    async ({ instance, user, item, article, knowledge_base }) => {
      if ([item, article, knowledge_base].filter((v) => v !== undefined).length !== 1) return failure(["Error (check_visibility): name exactly one of item, article and knowledge_base."]);
      try {
        const lines = await withConnectionRetry(instance, async (sn) => {
          const check = new VisibilityCheck(sn);
          if (item !== undefined) {
            const r = await check.catalogItem(item, user);
            return [`${r.user.userName} ${r.visible ? "sees" : "does NOT see"} ${r.item.name}`, ...criteriaLines("Available for", r.availableFor), ...criteriaLines("Not available for", r.notAvailableFor), ...r.notes];
          }
          const r = await check.knowledge(article === undefined ? { knowledgeBase: knowledge_base! } : { article }, user);
          return [
            `${r.user.userName} ${r.access === "none" ? "has NO access to" : r.access === "contribute" ? "may read and contribute to" : "may read"} ${r.article ? `${r.article.number} "${r.article.title}" in ` : ""}${r.knowledgeBase.title}`,
            ...(r.byRole ? ["As owner, manager or administrator; criteria do not matter."] : []),
            ...criteriaLines("Can read", r.baseCriteria.canRead), ...criteriaLines("Cannot read", r.baseCriteria.cannotRead), ...criteriaLines("Can contribute", r.baseCriteria.canContribute), ...criteriaLines("Cannot contribute", r.baseCriteria.cannotContribute),
            ...(r.articleCriteria ? [...criteriaLines("Article, can read", r.articleCriteria.canRead), ...criteriaLines("Article, cannot read", r.articleCriteria.cannotRead)] : []), ...r.notes,
          ];
        });
        return text([dataBlock(lines.map(clean).join("\n"), "Visibility", "one record")]);
      } catch (error) {
        return failure([refused("check_visibility", error)]);
      }
    }
  );
}

const SOURCES = { dictionary: "dictionary", dictionary_override: "dictionary override", data_policy: "data policy", ui_policy: "UI policy" } as const;
const effectLine = (e: FieldEffect): string =>
  `${SOURCES[e.source]} "${e.name}"${e.sysId ? ` (${e.sysId})` : ""}: ${e.value ? "" : "not "}${e.property.replace("_", "-")}, where: ${e.where}; ${e.applies === "yes" ? "applies" : e.applies === "no" ? "does not apply" : "UNKNOWN"}, ${e.reason}`;

export function registerExplainFieldBehaviorTool(server: McpServer): void {
  server.registerTool(
    "explain_field_behavior",
    {
      annotations: annotationsFor("explain_field_behavior"),
      title: "Explain Field Behavior",
      description:
        "Why is this field mandatory, read-only or hidden on this record? The dictionary, its overrides, data policies and UI policies in the " +
        "order they take effect, each condition tested on the record. Client scripts that name the field are listed, not run. For access " +
        "controls use run_access_analysis. Read-only.",
      inputSchema: { instance: readInstanceParam, table: tableParam, record: recordParam, field: identifier },
    },
    async ({ instance, table, record, field }) => {
      try {
        const r = await withConnectionRetry(instance, (sn) => new FieldBehavior(sn).explain(table, record, field));
        return text([
          `${r.table}.${r.field} (${clean(r.type)}, defined on ${clean(r.definedOn)})`,
          `mandatory: ${r.mandatory.onForm} on the form, ${r.mandatory.onServer} for API calls; read-only: ${r.readOnly.onForm} on the form, ${r.readOnly.onServer} for API calls; hidden on the form: ${r.hidden.onForm}`,
          ...r.notes.map(clean),
          dataBlock([...r.effects.map(effectLine), ...r.clientScripts.map((s) => `client script, not run: ${s.type} "${s.name}" on ${s.table} (${s.sysId})`)].map(clean).join("\n"), "In the order they take effect", "get_behavior_details"),
        ]);
      } catch (error) {
        return failure([refused("explain_field_behavior", error)]);
      }
    }
  );
}

// Zod drops __proto__ when rebuilding a record. Preserve only its presence for
// omission accounting, never its value or a prototype setter. Legacy readers still
// receive the same enumerable keys. The marker cannot originate in JSON.
const droppedKey = Symbol('omitted field');
const proposedFields = z.preprocess(input => {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, '__proto__')) return input;
  const copy = { ...input } as Record<string, unknown>;
  delete copy.__proto__;
  let index = 0;
  while (Object.hasOwn(copy, String(index))) index++;
  const marker = String(index);
  copy[marker] = droppedKey;
  return copy;
}, z.record(z.string().max(100), z.unknown())).transform(fields => {
  for (const key of Object.keys(fields)) {
    if (fields[key] === droppedKey) {
      delete fields[key];
      Object.defineProperty(fields, droppedKey, { value: true });
    }
  }
  return fields;
});

export function registerCheckWriteFieldsTool(server: McpServer): void {
  server.registerTool(
    "check_write_fields",
    {
      annotations: annotationsFor("check_write_fields"),
      title: "Check Write Fields",
      description:
        "By default, check a proposed payload for unknown field names and display text in conditions. Read-only; does not validate all values or prove write access. " +
        "Use explain_field for inherited field definitions and active English choices. Compare stored values, not display labels.\n\n" +
        "Set evidence: true to check field names against caller-visible definitions instead. Use null placeholders in fields. " +
        "No values or conditions are checked. Unknown or omitted keys are unresolved, not a pass.",
      inputSchema: {
        instance: readInstanceParam, table: tableParam,
        fields: proposedFields.describe("Proposed values by field name. With evidence: true, use null placeholders (e.g., {\"state\": null}); only keys are checked."),
        evidence: z.boolean().optional().describe(
          "Instead check keys only (use null placeholders), returning structuredContent.result and .evidence. " +
          "No condition or value checks. Unknown or omitted keys are unresolved, not a pass."
        ),
      },
    },
    async ({ instance, table, fields, evidence }) => {
      if (evidence) {
        const keys = Object.keys(fields);
        if (Object.hasOwn(fields, droppedKey)) keys.push('__proto__');
        return (await import("../common/schema-evidence.js")).diagnose(instance, table, keys);
      }
      try {
        const r = await withConnectionRetry(instance, (sn) => new FieldBehavior(sn).checkFields(table, fields));
        const lines = [
          ...r.unknown.map((u) => `${clean(u.name)}: no such field, a write would drop it.${u.suggestions.length ? ` Did you mean ${u.suggestions.map(clean).join(", ")}?` : ""}`),
          ...r.displayConditions.map((name) => `${clean(name)}: this is the text of a condition; write an encoded query.`),
        ];
        return text(lines.length ? lines : [`All fields exist on ${r.table}.`]);
      } catch (error) {
        return failure([refused("check_write_fields", error)]);
      }
    }
  );
}

const REASONS = { already_granted: "has it already", not_granted: "does not have it", inherited_only: "has it only through a group or another role" } as const;
const planLines = (p: RoleChangePlan): string[] => [
  `${p.action === "grant" ? "Grant" : "Revoke"} ${p.role.name} (${p.role.sysId})`,
  ...p.changes.map((c) => `  ${p.action === "grant" ? "to" : "from"} ${p.kind} ${c.name} (${c.sysId})`),
  ...p.skipped.map((s) => `  not ${p.kind} ${s.name}: ${REASONS[s.reason]}`),
  ...(p.kind === "user" || !p.changes.length ? [] : [`It reaches ${p.reaches ?? "an unknown number of"} active user(s).`]),
  ...p.warnings.map((w) => `WARNING: ${w}`),
];
const recipients = (what: string) => z.array(exactName).min(1).max(20).optional().describe(`${what}, by name or sys_id. 1 to 20.`);

export function registerChangeRoleTool(server: McpServer): void {
  server.registerTool(
    "change_role",
    {
      annotations: annotationsFor("change_role"),
      title: "Change Role",
      description:
        "Grant a role to users, to groups or to everyone who has another role, or revoke it. Name exactly one of users, groups and in_roles. " +
        "Without confirm it only shows who is affected, and how many users a group or role reaches. Only roles given directly can be revoked. " +
        "in_roles puts the role into other roles, or takes it out, and requires an explicit update_set. Every change is read back.\n\n" +
        "IMPORTANT: this decides what people may see and do. Show the user the plan and call it with confirm only when they agree. If the " +
        "outcome is unknown, look at list_user_roles or list_role_holders; do not call it again to find out.",
      inputSchema: {
        instance: instanceParam, action: z.enum(["grant", "revoke"]), role: named("The role"),
        users: recipients("Users (user names)"), groups: recipients("Groups"), in_roles: recipients("Roles that are to contain the role"),
        update_set: sysId("Update set sys_id").optional().describe("Required for in_roles: the in progress update set."),
        confirm: confirmParam("make the change"),
      },
    },
    async ({ instance, action, role, users, groups, in_roles, update_set, confirm }) => {
      const given = [["user", users], ["group", groups], ["role", in_roles]].filter(([, list]) => list !== undefined) as Array<["user" | "group" | "role", string[]]>;
      if (given.length !== 1 || (!!update_set !== !!in_roles)) return failure(["Error (change_role): name exactly one of users, groups and in_roles; update_set is required exactly for in_roles. Nothing was changed."]);
      const started = Date.now(), [[kind, list]] = given;
      let attemptedWrite = false;
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const grants = new RoleGrants(sn), plan = await grants.plan({ action, kind, role, recipients: list });
            const token = tokenOf(sn, ["change_role", plan, update_set ?? ""]);
            if (confirm !== token || !plan.changes.length) return { host: hostOf(sn), plan, token };
            const remaining = changeTime(started, 45_000);
            attemptedWrite = true;
            return { host: hostOf(sn), plan, token, result: await within(remaining, grants.apply(plan, update_set ? { updateSet: update_set } : {})) };
          },
          NO_RETRY
        );
        if (out.result) {
          const { changed, failed } = out.result;
          const lines = [`${action === "grant" ? "Granted to" : "Revoked from"} ${changed.length} ${kind}(s) on ${clean(out.host)}; read back.`, ...(failed.length ? [`Done, do not repeat: ${changed.map((c) => clean(c.name)).join(", ") || "none"}.`] : []), ...failed.map((f) => `FAILED for ${clean(f.name)} (${f.sysId}): ${cleanMessage(f.reason)}`)];
          if (!failed.length) return text(lines);
          return failure([...lines, "Inspect list_user_roles or list_role_holders before retrying any failed recipients. Do not repeat the batch."]);
        }
        const open = out.plan.changes.length > 0;
        const lines = [
          `On ${clean(out.host)}: ${open ? `${confirm ? mismatch : "Nothing was changed. "}To ${action}, pass confirm: "${out.token}".` : "There is nothing to change."}`,
          ...(update_set ? [`Update set: ${update_set}`] : []),
          dataBlock(planLines(out.plan).map(clean).join("\n"), "Plan", "fewer recipients"),
        ];
        return confirm && open ? failure(lines) : text(lines);
      } catch (error) {
        return changeFailure("change_role", error, "look at list_user_roles or list_role_holders first.", attemptedWrite);
      }
    }
  );
}

export function registerUnlockUserTool(server: McpServer): void {
  server.registerTool(
    "unlock_user",
    {
      annotations: annotationsFor("unlock_user"),
      title: "Unlock User",
      description:
        "Unlock a user who is locked out and reset the count of failed sign-ins. A password change that is due stays due. Without confirm it " +
        "only shows the account. Read back.\n\nIMPORTANT: a lockout can be there on purpose. Call it with confirm only when the user agrees.",
      inputSchema: { instance: instanceParam, user: userParam, confirm: confirmParam("unlock the user") },
    },
    async ({ instance, user, confirm }) => {
      const started = Date.now();
      let attemptedWrite = false;
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const state = await new RoleInspector(sn).signInState(user), locked = state.findings.some((f) => f.fact === "locked_out"), token = tokenOf(sn, ["unlock", state.user, state.findings, locked]);
            if (confirm !== token || !locked) return { host: hostOf(sn), state, locked, token };
            const grants = new RoleGrants(sn), remaining = changeTime(started, 45_000);
            attemptedWrite = true;
            const result = await within(remaining, grants.unlockUser(state.user.sysId));
            return { host: hostOf(sn), state, locked, token, result };
          },
          NO_RETRY
        );
        const who = `${clean(out.state.user.userName)} (${out.state.user.sysId}) on ${clean(out.host)}`;
        // Core reads it back, and throws when the user is still locked out. Not unlocked means that someone else was faster.
        if (out.result) return text([out.result.unlocked ? `${who} is unlocked; read back.` : `${who} was unlocked by someone else in the meantime. Nothing was changed.`]);
        if (!out.locked) return text([`${who} is not locked out. Nothing was changed.`]);
        const lines = [`${who} is locked out.`, ...out.state.findings.map((f) => `${f.effect}: ${clean(f.text)}`), `${confirm ? mismatch : "Nothing was changed. "}To unlock, pass confirm: "${out.token}".`];
        return confirm ? failure(lines) : text(lines);
      } catch (error) {
        return changeFailure("unlock_user", error, "look at check_user_sign_in first.", attemptedWrite);
      }
    }
  );
}
