import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  checkRequirement, InstanceOverview, isTableReadError, TABLE_PROFILE_TEXT_BYTES, TableProfile, TableProfileText,
  type InstanceOverviewResult, type TableFacetId, type TableProfileResult, type TableProfileWording,
} from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { annotationsFor } from "../common/annotations.js";

/** The parts of a table, in the order the brief lists them. */
export const TABLE_PARTS = ["columns", "business_rules", "data_policies", "acls", "flows", "workflows", "ui_policies", "client_scripts", "ui_actions", "form", "state_models"] as const;

const instanceParam = z.string().optional().describe("Instance auth alias, e.g. the name the user gives for \"my dev instance\"; defaults to SN_AUTH_ALIAS.");

/**
 * How the brief names what to call next: this server's tools, with the arguments spelled out. The text is what
 * the model reads, so "more" has to be a call it can make as written.
 */
function toolWording(instance: string | undefined): TableProfileWording {
  const on = instance ? `, instance: "${instance}"` : "";
  return {
    acl: () => `get_acl {sys_id: "<sys_id>"${on}}`,
    choiceList: table => `explain_field {table: "${table}", field: "<column>"${on}}`,
    includeGlobal: table => `describe_table {table: "${table}", include_global: true${on}}`,
    partsHelp: `parts: ${TABLE_PARTS.join(", ")}`,
    scripts: (table, category) => `discover_table_behavior {table: "${table}", categories: ["${category}"], details: ["scripts"]${on}}`,
    show: (table, parts) => `describe_table {table: "${table}", show: ["${parts}"]${on}}`,
    table: name => `describe_table {table: "${name}"${on}}`,
    view: (table, view) => `describe_table {table: "${table}", view: "${view}"${on}}`,
  };
}

function failure(what: string, error: unknown, next?: string) {
  const message = error instanceof Error ? error.message : "Unknown error";
  return { isError: true, content: [{ type: "text" as const, text: `${what}: ${message}${next ? `\n${next}` : ""}` }] };
}

/** Register `describe_table`: everything configured on one table, as a brief the model can read in one go. */
export function registerDescribeTableTool(server: McpServer): void {
  server.registerTool(
    "describe_table", {
    title: "Describe Table",
    annotations: annotationsFor("describe_table"),
    description:
      "START HERE for anything about a table. One call returns what a record of the table is made of and what acts on it, " +
      "so that nothing is missed because it was not asked for:\n" +
      "- where the table sits: the tables it extends, child tables, display field, scope, record count\n" +
      "- every column a record has, inherited ones included, with type, defining table, default and short choice lists\n" +
      "- what runs ON THE SERVER, and so applies to API calls and imports as well as forms: business rules, data policies, access controls, flows, legacy workflows\n" +
      "- what runs ONLY IN A FORM, and so does not apply to an API call: UI policies, client scripts, UI actions, the form layout\n\n" +
      "The text result is a brief: WHAT EXISTS counts every part first (a part that could not be read says so and is never shown as 0), " +
      "then each part at one line per item, then MORE with the exact calls for the rest. Conditions are cut to 100 characters and script bodies are not included. " +
      "A part that does not fit the size limit is counted, with the call that lists it; pass that part in `show` to get it in full.\n\n" +
      "Business rules and UI actions defined on the global table apply to every table; they are counted and not listed unless include_global is true " +
      "(an out-of-box instance has about 70 global business rules, nearly all of which only define functions for other scripts).\n\n" +
      "Read-only. Conditions are shown as stored and are not evaluated. Use discover_table_behavior for script bodies, and query_table for the records themselves.",
    inputSchema: {
      instance: instanceParam,
      table: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/).describe("Table name, e.g. incident or change_request. Not the label."),
      show: z.array(z.enum(TABLE_PARTS)).min(1).optional().describe("Return only these parts, in full: every item, conditions uncut, no size limit. Use after the brief names a part it did not list. Omit for the brief of everything."),
      brief: z.boolean().optional().describe("Only the counts of what exists (WHAT EXISTS), without the lists. Default false."),
      include_global: z.boolean().optional().describe("Also list business rules and UI actions defined on the global table. Default false: they are counted."),
      include_inactive: z.boolean().optional().describe("Also list inactive rules, policies, scripts, actions, access controls and columns. Default false."),
      view: z.string().regex(/^[a-zA-Z0-9_]{1,100}$/).optional().describe("Form view to describe, by name (e.g. ess). Default: the Default view. The brief lists the other views."),
      max_bytes: z.number().int().min(2000).max(1000000).optional().describe(`Size limit of the text in bytes; default ${TABLE_PROFILE_TEXT_BYTES}. Ignored with show.`),
    },
  }, async ({ instance, table, show, brief, include_global, include_inactive, view, max_bytes }) => {
    try {
      const parts = show ? [...new Set(show)] as TableFacetId[] : [];
      const profile: TableProfileResult = await withConnectionRetry(instance, sn => new TableProfile(sn).describe(table, {
        ...(parts.length > 0 ? { facets: parts } : {}),
        ...(include_global ? { includeGlobal: true } : {}),
        includeInactive: include_inactive ?? false,
        ...(view ? { view } : {}),
      }));
      const renderer = new TableProfileText();
      const options = { brief: brief ?? false, maxBytes: max_bytes, show: parts, wording: toolWording(instance) };
      return {
        // The brief is the answer. The structured part is the index and where to go next: the whole profile of a
        // real table is some 200 KB of JSON, which is what the brief exists to avoid.
        content: [{ type: "text" as const, text: renderer.render(profile, options).join("\n") }],
        structuredContent: {
          table: profile.table, records: profile.records, status: profile.status, facets: profile.facets, warnings: profile.warnings,
          next: renderer.next(profile, options),
        },
      };
    } catch (error) {
      if (isTableReadError(error) && error.warning.code === "not_found") {
        return failure("Table not found", error, `Find a table by its label: lookup_table {search_term: "<text>"${instance ? `, instance: "${instance}"` : ""}}`);
      }
      return failure("Describing the table failed", error);
    }
  });
}

type Permitted = Record<"write" | "execute", { allowed: boolean; decidedBy: string }>;

function instanceText(overview: InstanceOverviewResult, permitted: Permitted): string {
  const { application, customApplications, instance, updateSet, user, version } = overview;
  const lines: string[] = [[instance.alias, instance.url].filter(Boolean).join(" — ") || "ServiceNow instance"];
  if (version) lines.push(`  Release      ${[version.family, version.buildTag ?? version.build].filter(Boolean).join(" · ")}`);
  if (user) lines.push(`  Signed in    ${user.userName}${user.name && user.name !== user.userName ? ` (${user.name})` : ""}`);
  if (user?.roles) {
    const shown = user.roles.slice(0, 30);
    lines.push(`  Roles        ${user.roles.length === 0 ? "none" : `${user.roles.length}${user.roles.includes("admin") ? ", including admin" : ""}: ${shown.join(", ")}${user.roles.length > shown.length ? `, and ${user.roles.length - shown.length} more (all are in structuredContent)` : ""}`}`);
  }
  lines.push("", "WORKING IN");
  lines.push(`  Application  ${application ? `${application.name}${application.scope ? ` (${application.scope})` : ""}` : "could not be read"}`);
  if (updateSet) {
    lines.push(`  Update set   ${updateSet.name}${updateSet.state ? ` [${updateSet.state}]` : ""}`);
    if (updateSet.isDefault) lines.push("               This is a Default update set: changes captured in it are not meant to be moved to another instance. Create and select a named one before making changes that should move.");
    if (updateSet.state && updateSet.state !== "in progress") lines.push(`               It is ${updateSet.state}, so it captures nothing new.`);
  } else {
    lines.push("  Update set   could not be read");
  }
  lines.push("", "THIS SERVER MAY", "  read         yes");
  for (const verb of ["write", "execute"] as const) {
    const what = verb === "write" ? "change records and configuration" : "run scripts and tests on the instance";
    lines.push(`  ${verb.padEnd(12)} ${permitted[verb].allowed ? `yes   ${what}` : `no    refused by ${permitted[verb].decidedBy}; this is set in the server's environment and a tool call cannot change it`}`);
  }
  if (customApplications) {
    lines.push("", `APPLICATIONS DEVELOPED HERE (${customApplications.truncated ? `the first ${customApplications.count}; there are more` : customApplications.count})`);
    if (customApplications.listed.length === 0) lines.push("  none");
    for (const app of customApplications.listed) lines.push(`  ${app.scope}   ${app.name}${app.version ? `   ${app.version}` : ""}`);
  }
  if (overview.warnings.length > 0) {
    lines.push("", `INCOMPLETE (${overview.warnings.length} part(s) could not be read; what is shown above is still right)`);
    for (const warning of overview.warnings) lines.push(`  ${warning.message}`);
  }
  lines.push("", "NEXT", "  describe_table {table: \"<table>\"}   everything configured on a table: columns, rules, policies, access controls, form");
  return lines.join("\n");
}

/** Register `describe_instance`: where the caller is and what its changes will land in. */
export function registerDescribeInstanceTool(server: McpServer): void {
  server.registerTool(
    "describe_instance", {
    title: "Describe Instance",
    annotations: annotationsFor("describe_instance"),
    description:
      "START HERE on an instance you have not worked on in this session. One call says: which instance this is and its release; " +
      "who you are signed in as and the roles held; the application new work is created in and the update set that captures changes " +
      "(with a warning when it is a Default update set, or closed); whether this server may write or run scripts; " +
      "and the applications developed on the instance.\n\n" +
      "Call it before creating or changing configuration, so that the change lands in the application and update set the user intends. " +
      "Read-only. A part that cannot be read is listed under INCOMPLETE with the reason, and the rest is still returned.",
    inputSchema: {
      instance: instanceParam,
      applications: z.number().int().min(0).max(200).optional().describe("How many applications developed on the instance to list; default 25, 0 for none."),
    },
  }, async ({ instance, applications }) => {
    try {
      const overview = await withConnectionRetry(instance, sn => new InstanceOverview(sn).describe({ applications: applications ?? 25 }));
      // The policy of this process, as get_policy_status reports it. Contacts nothing.
      const decide = (verb: "write" | "execute") => {
        const decision = checkRequirement({ target: "instance", verbs: [verb] });
        return { allowed: decision.allowed, decidedBy: decision.decidingLayer };
      };
      const permitted: Permitted = { write: decide("write"), execute: decide("execute") };
      return { content: [{ type: "text" as const, text: instanceText(overview, permitted) }], structuredContent: { ...overview, permitted } };
    } catch (error) {
      return failure("Describing the instance failed", error, "Use get_auth_status to see the configured aliases.");
    }
  });
}
