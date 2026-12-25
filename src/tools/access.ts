import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  AccessAnalyzer, FieldAccessRules, FieldBehavior, RoleGrants, RoleInspector, VisibilityCheck,
  type CriteriaMatch, type FieldAccessRule, type FieldEffect, type OperationAccess, type RoleChangePlan, type RolePath,
} from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { annotationsFor } from "../common/annotations.js";
import { changeFailure, changeTime, confirmParam, failure, hostOf, mismatch, refused, tokenOf, within } from "../common/plan-confirm.js";
import { clean, cleanMessage, dataBlock, text } from "../common/tool-text.js";
import { instanceParam } from "./working-set.js";

const sysId = z.string().regex(/^[0-9a-f]{32}$/, "a 32-character sys_id");
const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,79}$/);
const tableParam = identifier.describe("The table. For a record, the record's own class (incident, not task).");
const named = (what: string) => z.string().trim().min(1).max(255).describe(`${what}, by name or sys_id.`);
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

export function registerCheckAccessTool(server: McpServer): void {
  server.registerTool(
    "check_access",
    {
      annotations: annotationsFor("check_access"),
      title: "Check Access",
      description:
        "Why can this user see or change a record, or not? The instance's Access Analyzer evaluates every access control and names the " +
        "rules that have to pass; business rules that filter rows are named; and the record is really read once as the user, on a separate " +
        "read-only session that is ended at once (the instance logs that impersonation). with_role also says what a role allows by itself. " +
        "Name a record for a definite answer: without one it is at best 'depends on the record'. Changes nothing. Needs the admin role.",
      inputSchema: {
        instance: instanceParam,
        user: userParam,
        table: tableParam,
        record: sysId.optional().describe("sys_id of the record."),
        field: identifier.optional().describe("Check this field instead of the whole record. Needs record."),
        operations: z.array(z.enum(["create", "read", "write", "delete"])).min(1).max(4).optional().describe("Default: read, write and delete for a record; read and write for a field."),
        with_role: named("Also evaluate this role by itself").optional(),
        read_as_user: z.boolean().default(true).describe("false leaves out the read as the user."),
      },
    },
    async ({ instance, user, table, record, field, operations, with_role, read_as_user }) => {
      try {
        const r = await withConnectionRetry(instance, (sn) => new AccessAnalyzer(sn).checkAccess({ user, table, record, field, operations, withRole: with_role, readAsUser: read_as_user }));
        const ran = r.queryRules.filter((rule) => rule.ran), read = r.readAsUser;
        const lines = [
          `${r.user.userName} on ${r.table}${r.field ? `.${r.field}` : ""}${r.record ? ` ${r.record}` : ""}`,
          ...operationLines(r.operations),
          ...(read && read_as_user ? [`Read as the user: the record ${READS[read.result]}${read.fieldReturned === false ? ", without the field" : ""}${read.reason ? ` (${read.reason})` : ""}`] : []),
          ...(ran.length ? ["Business rules that filter rows and ran:", ...ran.map((rule) => `  ${rule.sysId}: ${rule.name} (${rule.table})`)] : []),
          ...(r.role ? [`Role ${r.role.name} by itself (${r.role.heldByUser ? "the user has it" : "the user does not have it"}):`, ...operationLines(r.role.operations).map((line) => `  ${line}`)] : []),
          ...r.notes.map((note) => `Note: ${note}`),
        ];
        return text([dataBlock(lines.map(clean).join("\n"), "Access", "one operation at a time")]);
      } catch (error) {
        return failure([refused("check_access", error)]);
      }
    }
  );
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
        "about a user; for that use check_access. Read-only.",
      inputSchema: {
        instance: instanceParam, table: tableParam, field: identifier,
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
      inputSchema: { instance: instanceParam, user: userParam, role: named("Only this role").optional() },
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
        instance: instanceParam, role: named("The role"),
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
        "and recent failed sign-ins. It knows nothing about passwords, single sign-on or network rules. Read-only; unlock_user unlocks.",
      inputSchema: { instance: instanceParam, user: userParam },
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
        instance: instanceParam, user: userParam,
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
        "controls use check_access. Read-only.",
      inputSchema: { instance: instanceParam, table: tableParam, record: sysId, field: identifier },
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

export function registerCheckWriteFieldsTool(server: McpServer): void {
  server.registerTool(
    "check_write_fields",
    {
      annotations: annotationsFor("check_write_fields"),
      title: "Check Write Fields",
      description:
        "Check field names and values before writing a record. ServiceNow ignores a field that the table does not have, without an error, and " +
        "stores a condition written as display text ('Active = true'), which then matches nothing. Read-only; writes nothing.",
      inputSchema: { instance: instanceParam, table: tableParam, fields: z.record(z.string().max(100), z.unknown()).describe("The values to be written, by field name.") },
    },
    async ({ instance, table, fields }) => {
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
const recipients = (what: string) => z.array(z.string().trim().min(1).max(255)).min(1).max(20).optional().describe(`${what}, by name or sys_id. 1 to 20.`);

export function registerChangeRoleTool(server: McpServer): void {
  server.registerTool(
    "change_role",
    {
      annotations: annotationsFor("change_role"),
      title: "Change Role",
      description:
        "Grant a role to users, to groups or to everyone who has another role, or revoke it. Name exactly one of users, groups and in_roles. " +
        "Without confirm it only shows who is affected, and how many users a group or role reaches. Only roles given directly can be revoked. " +
        "in_roles puts the role into other roles, or takes it out, and is captured in an update set. Every change is read back.\n\n" +
        "IMPORTANT: this decides what people may see and do. Show the user the plan and call it with confirm only when they agree. If the " +
        "outcome is unknown, look at list_user_roles or list_role_holders; do not call it again to find out.",
      inputSchema: {
        instance: instanceParam, action: z.enum(["grant", "revoke"]), role: named("The role"),
        users: recipients("Users (user names)"), groups: recipients("Groups"), in_roles: recipients("Roles that are to contain the role"),
        update_set: sysId.optional().describe("For in_roles: the in progress update set. Default: the current one."),
        confirm: confirmParam("make the change"),
      },
    },
    async ({ instance, action, role, users, groups, in_roles, update_set, confirm }) => {
      const given = [["user", users], ["group", groups], ["role", in_roles]].filter(([, list]) => list !== undefined) as Array<["user" | "group" | "role", string[]]>;
      if (given.length !== 1 || (update_set && !in_roles)) return failure(["Error (change_role): name exactly one of users, groups and in_roles; update_set is only for in_roles. Nothing was changed."]);
      const started = Date.now(), [[kind, list]] = given;
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const grants = new RoleGrants(sn), plan = await grants.plan({ action, kind, role, recipients: list });
            const token = tokenOf(sn, [plan.action, plan.kind, plan.role.sysId, plan.changes, plan.skipped, plan.reaches, update_set ?? ""]);
            if (confirm !== token || !plan.changes.length) return { host: hostOf(sn), plan, token };
            return { host: hostOf(sn), plan, token, result: await within(changeTime(started, 45_000), grants.apply(plan, update_set ? { updateSet: update_set } : {})) };
          },
          NO_RETRY
        );
        if (out.result) {
          const { changed, failed } = out.result;
          const lines = [`${action === "grant" ? "Granted to" : "Revoked from"} ${changed.length} ${kind}(s) on ${clean(out.host)}; read back.`, ...(failed.length ? [`Done, do not repeat: ${changed.map((c) => clean(c.name)).join(", ") || "none"}.`] : []), ...failed.map((f) => `FAILED for ${clean(f.name)} (${f.sysId}): ${cleanMessage(f.reason)}`)];
          return failed.length ? failure(lines) : text(lines);
        }
        const open = out.plan.changes.length > 0;
        const lines = [
          `On ${clean(out.host)}: ${open ? `${confirm ? mismatch : "Nothing was changed. "}To ${action}, pass confirm: "${out.token}".` : "There is nothing to change."}`,
          dataBlock(planLines(out.plan).map(clean).join("\n"), "Plan", "fewer recipients"),
        ];
        return confirm && open ? failure(lines) : text(lines);
      } catch (error) {
        return changeFailure("change_role", error, "look at list_user_roles or list_role_holders first.");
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
      try {
        const out = await withConnectionRetry(
          instance,
          async (sn) => {
            const state = await new RoleInspector(sn).signInState(user), locked = state.findings.some((f) => f.fact === "locked_out"), token = tokenOf(sn, ["unlock", state.user.sysId, locked]);
            const result = confirm === token && locked ? await within(changeTime(started, 45_000), new RoleGrants(sn).unlockUser(state.user.sysId)) : undefined;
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
        return changeFailure("unlock_user", error, "look at check_user_sign_in first.");
      }
    }
  );
}
