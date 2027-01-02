import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { EffectiveSchema, isPolicyRefusal, isTableReadError, SchemaDiscovery } from "@sonisoft/now-sdk-ext-core";
import { fieldLine, toSchemaDocument } from "../common/effective-schema.js";
import { withConnectionRetry } from "../common/connection.js";
import { hasTool } from "../common/session-tools.js";
import { annotationsFor } from "../common/annotations.js";

/**
 * Registers the discover_table_schema tool on the MCP server.
 *
 * Discovers the full schema of a ServiceNow table including all fields,
 * types, references, and optionally choice values, relationships,
 * UI policies, and business rules.
 */
/**
 * For a table that is not found: usually a label passed where the name belongs ("Configuration Item" for cmdb_ci).
 * Empty for any other error.
 */
function notFoundAdvice(error: unknown): string {
  return isTableReadError(error) && error.warning.code === "not_found"
    ? hasTool("lookup_table") ? " Find the table's name with lookup_table, which searches names and labels." : " Give the table's name, such as cmdb_ci, not its label."
    : "";
}

export function registerDiscoverTableSchemaTool(server: McpServer): void {
  server.registerTool(
    "discover_table_schema",
    {
      annotations: annotationsFor("discover_table_schema"),
      title: "Discover Table Schema",
      description:
        "List every column (field) a record of a table has: the ones the table defines AND the ones it " +
        "inherits from the tables it extends, each with the table that defines it. An incident lists its own " +
        "columns and number, state, priority and short_description from task.\n\n" +
        "Returns the table name, label and parent table, and one line per column: name, label, type, the " +
        "table a reference points to, mandatory, read-only, default, short choice lists (value and label), and " +
        "the defining table when it is not this one. Dictionary overrides on a child table are applied.\n\n" +
        "For everything else configured on the table as well (rules, policies, access controls, the form) " +
        "call describe_table instead: it includes these columns.\n\n" +
        "The optional sections cover the named table only and add: choice values of every choice column, " +
        "reference relationships, UI policies and business rules (names only).",
      inputSchema: {
        instance: z
          .string()
          .optional()
          .describe(
            "The ServiceNow instance auth alias (e.g., " +
              '"myinstance", "prod"). If not provided, falls back ' +
              "to the SN_AUTH_ALIAS environment variable."
          ),
        table: z
          .string()
          .describe(
            "The ServiceNow table name to discover (e.g., " +
              '"incident", "sys_user", "cmdb_ci").'
          ),
        own_only: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Only the columns the table itself defines, leaving out the inherited ones. Default false."
          ),
        include_choices: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Include choice values for fields that have them (e.g., " +
              "priority, state). Queries sys_choice."
          ),
        include_relationships: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Include relationship information extracted from reference fields."
          ),
        include_ui_policies: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Include UI policies defined on the table."
          ),
        include_business_rules: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Include business rules defined on the table."
          ),
      },
    },
    async ({
      instance,
      table,
      own_only,
      include_choices,
      include_relationships,
      include_ui_policies,
      include_business_rules,
    }) => {
      try {
        const schema = await withConnectionRetry(
          instance,
          async (snInstance) => {
            // The columns a record has: its own and the inherited ones. The older reader returned only the
            // table's own, which for incident left out state, priority and number.
            const document = toSchemaDocument(await new EffectiveSchema(snInstance).read(table, { ownOnly: own_only }));
            const extras = include_choices || include_relationships || include_ui_policies || include_business_rules;
            // The optional sections still come from the older reader, for the table itself.
            const extra = extras ? await new SchemaDiscovery(snInstance).discoverTableSchema(table, {
              includeChoiceTables: include_choices,
              includeRelationships: include_relationships,
              includeUIPolicies: include_ui_policies,
              includeBusinessRules: include_business_rules,
            }) : undefined;
            // A part the older reader could not read, or cut short, is said: an empty list would read as "none".
            return { ...document, choiceTables: extra?.choiceTables, relationships: extra?.relationships, uiPolicies: extra?.uiPolicies, businessRules: extra?.businessRules,
              partWarnings: extra?.warnings ?? [] };
          }
        );

        const lines: string[] = [];

        lines.push("=== Table Schema ===");
        lines.push(`Table: ${schema.table}`);
        lines.push(`Label: ${schema.label}`);
        if (schema.superClass) {
          lines.push(`Parent Class: ${schema.superClass}`);
        }
        const owners = [...new Set(schema.fields.map(field => field.definedOn))];
        const split = owners.map(owner => `${schema.fields.filter(field => field.definedOn === owner).length} ${owner === schema.table ? `defined on ${owner}` : `inherited from ${owner}`}`);
        lines.push(`Fields: ${schema.fields.length}${split.length ? ` (${split.join(", ")})` : ""}`);
        lines.push("");

        // One line per column: name [label] type, then what matters about it.
        lines.push("=== Fields ===");
        for (const field of schema.fields) lines.push(fieldLine(field, schema.table));
        // A read that was cut short or failed: the list above is then not the whole story.
        for (const warning of schema.warnings) lines.push("", `INCOMPLETE: ${warning.message}`);
        for (const warning of schema.partWarnings) lines.push("", `INCOMPLETE: ${warning}`);

        // Choice tables
        if (schema.choiceTables && schema.choiceTables.length > 0) {
          lines.push("");
          lines.push("=== Choice Values ===");
          for (const choiceTable of schema.choiceTables) {
            lines.push("");
            lines.push(`  Field: ${choiceTable.field}`);
            for (const choice of choiceTable.choices) {
              lines.push(`    ${choice.value} = ${choice.label}`);
            }
          }
        }

        // Relationships
        if (schema.relationships && schema.relationships.length > 0) {
          lines.push("");
          lines.push("=== Relationships ===");
          for (const rel of schema.relationships) {
            lines.push(`  ${rel.name} -> ${rel.relatedTable} (${rel.type})`);
          }
        }

        // UI Policies
        if (schema.uiPolicies && schema.uiPolicies.length > 0) {
          lines.push("");
          lines.push("=== UI Policies ===");
          for (const policy of schema.uiPolicies) {
            lines.push(
              `  ${policy.short_description || "(no description)"} [${policy.active ? "active" : "inactive"}] (sys_id: ${policy.sys_id})`
            );
          }
        }

        // Business Rules
        if (schema.businessRules && schema.businessRules.length > 0) {
          lines.push("");
          lines.push("=== Business Rules ===");
          for (const rule of schema.businessRules) {
            lines.push(
              `  ${rule.name || "(no name)"} [when: ${rule.when}, ${rule.active ? "active" : "inactive"}] (sys_id: ${rule.sys_id})`
            );
          }
        }

        lines.push("");
        lines.push(`=== ${schema.fields.length} field(s) discovered ===`);

        return {
          content: [
            {
              type: "text" as const,
              text: lines.join("\n"),
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error discovering table schema: ${message}${notFoundAdvice(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}

/**
 * Registers the explain_field tool on the MCP server.
 *
 * Gets a detailed explanation of a specific field on a table, including
 * type, constraints, help text, and available choice values.
 */
export function registerExplainFieldTool(server: McpServer): void {
  server.registerTool(
    "explain_field",
    {
      annotations: annotationsFor("explain_field"),
      title: "Explain Field",
      description:
        "Explain one column. By default, returns its label, type, length, mandatory, read-only, default, the table a " +
        "reference points to, the table that defines the column, and its choice values in list order.\n\n" +
        "Works for a column the table inherits: state on incident is defined on task, and asking for " +
        "incident.state returns it with the choice list incident has of its own. Dictionary overrides on " +
        "the table are applied. Choices are the active ones in English.\n\n" +
        "Set evidence: true to trace the active definition, origin and setting sources visible to the caller instead. " +
        "Check for unknowns and omissions. This mode excludes labels, choices, comments and default contents.\n\n" +
        "For an inherited field, distinguish the defining table from any override. This definition does not establish write access.",
      inputSchema: {
        evidence: z.boolean().optional().describe(
          "Instead return active definition, origin and setting sources in structuredContent.result and .evidence. " +
          "Caller-visible only; inspect unknowns and omissions. No labels, choices, comments or default contents."
        ),
        instance: z
          .string()
          .optional()
          .describe(
            "The ServiceNow instance auth alias (e.g., " +
              '"myinstance", "prod"). If not provided, falls back ' +
              "to the SN_AUTH_ALIAS environment variable."
          ),
        table: z
          .string()
          .describe(
            "The ServiceNow table name containing the field (e.g., " +
              '"incident", "sys_user").'
          ),
        field: z
          .string()
          .describe(
            "The field element name to explain (e.g., " +
              '"state", "priority", "assigned_to").'
          ),
      },
    },
    async ({ instance, table, field, evidence }) => {
      if (evidence) return (await import("../common/schema-evidence.js")).diagnose(instance, table, field);
      try {
        const found = await withConnectionRetry(
          instance,
          async (snInstance) => {
            // Resolved over the whole chain: an inherited column is found, with the choice list and the
            // overrides that apply on this table. The older reader looked at the named table only.
            const effective = await new EffectiveSchema(snInstance).read(table, { inlineChoices: 5000 });
            const column = effective.columns.find(candidate => candidate.name === field);
            const warnings = effective.warnings.map(warning => warning.message);
            // A dictionary that was cut short, or partly refused, cannot show that a column does not exist.
            const unread = effective.warnings.find(warning => warning.sourceTable === "sys_dictionary")?.message;
            if (!column) return { names: effective.columns.map(candidate => candidate.name), unread };
            // Comments are on the dictionary entry of the defining table; the older reader still fetches them.
            const entry = await new SchemaDiscovery(snInstance).explainField(column.definedOn, field).catch((error: unknown) => {
              if (isPolicyRefusal(error)) throw error;
              warnings.push("The comments and the help text of the column could not be read.");
              return undefined;
            });
            return { column, comments: entry?.comments, help: entry?.help, warnings };
          }
        );
        if (!found.column) {
          const wanted = field.toLowerCase();
          const close = found.names.filter(name => name.includes(wanted) || wanted.includes(name)).slice(0, 5);
          return {
            content: [{
              type: "text" as const,
              text: (found.unread
                ? `No column "${field}" among the columns of ${table} that could be read, but not all of them could: ${found.unread}`
                : `Table ${table} has no column "${field}", on itself or on the tables it extends.`) +
                `${close.length ? ` Similar: ${close.join(", ")}.` : ""}${hasTool("discover_table_schema") ? ` List its columns with discover_table_schema {table: "${table}"}.` : ""}`,
            }],
            isError: true,
          };
        }

        const column = found.column;
        const explanation = {
          field: column.name, table, label: column.label, type: column.type, maxLength: column.maxLength ?? 0,
          mandatory: column.mandatory, readOnly: column.readOnly, referenceTable: column.reference,
          comments: found.comments, help: found.help, choices: column.choices?.values ?? [],
        };

        const lines: string[] = [];

        lines.push("=== Field Explanation ===");
        lines.push(`Field: ${explanation.field}`);
        lines.push(`Table: ${explanation.table}`);
        if (column.definedOn !== table) lines.push(`Defined On: ${column.definedOn} (inherited)`);
        lines.push(`Label: ${explanation.label}`);
        lines.push(`Type: ${explanation.type}`);
        lines.push(`Max Length: ${explanation.maxLength}`);
        lines.push(`Mandatory: ${explanation.mandatory}`);
        lines.push(`Read Only: ${explanation.readOnly}`);
        if (column.default) lines.push(`Default: ${column.default.dynamic ? "(computed when the record is created)" : column.default.value}`);
        if (column.overriddenOn) lines.push(`Overridden On: ${column.overriddenOn}`);

        if (explanation.comments) {
          lines.push(`Comments: ${explanation.comments}`);
        }
        if (explanation.help) {
          lines.push(`Help: ${explanation.help}`);
        }
        if (explanation.referenceTable) {
          lines.push(`Reference Table: ${explanation.referenceTable}`);
        }
        if (column.choices?.kind === "suggestion") lines.push("The values below are suggestions: the field accepts any text.");
        if (column.choices?.dependsOn) lines.push(`Which values are offered depends on ${column.choices.dependsOn}.`);
        if (column.choices && column.choices.table !== column.definedOn) lines.push(`Choice list: ${column.choices.table}'s own.`);

        if (explanation.choices && explanation.choices.length > 0) {
          lines.push("");
          lines.push("=== Available Choices ===");
          for (const choice of explanation.choices) {
            lines.push(`  ${choice.value} = ${choice.label}`);
          }
          lines.push("");
          lines.push(`=== ${explanation.choices.length} choice(s) ===`);
        } else if (column.choices && column.choices.count > 0) {
          lines.push(`Choices: ${column.choices.count}, too many to list here. Read them with query_table {table: "sys_choice", ` +
            `query: "name=${column.choices.table}^element=${field}^inactive!=true", fields: "label,value,language"}${hasTool("export_records") ? ", or write them to a file with export_records" : ""}.`);
        }
        // What was not read can change the answer: an override that was not seen leaves the inherited setting.
        for (const warning of found.warnings ?? []) lines.push(`Incomplete: ${warning}`);

        return {
          content: [
            {
              type: "text" as const,
              text: lines.join("\n"),
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error explaining field: ${message}${notFoundAdvice(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}

/**
 * Registers the validate_catalog tool on the MCP server.
 *
 * Validates a catalog item's configuration, checking variables for
 * duplicates, missing names, inactive mandatory vars, and UI policy issues.
 */
export function registerValidateCatalogTool(server: McpServer): void {
  server.registerTool(
    "validate_catalog",
    {
      annotations: annotationsFor("validate_catalog"),
      title: "Validate Catalog Configuration",
      description:
        "Validate a catalog item's configuration on a ServiceNow instance. " +
        "Checks variables for duplicates, missing names, inactive mandatory " +
        "variables, and UI policy issues.\n\n" +
        "Returns a valid/invalid flag, error and warning counts, and each " +
        "issue with its severity, component, sys_id, description, and suggested fix.",
      inputSchema: {
        instance: z
          .string()
          .optional()
          .describe(
            "The ServiceNow instance auth alias (e.g., " +
              '"myinstance", "prod"). If not provided, falls back ' +
              "to the SN_AUTH_ALIAS environment variable."
          ),
        catalog_item_sys_id: z
          .string()
          .describe(
            "The sys_id of the catalog item to validate."
          ),
      },
    },
    async ({ instance, catalog_item_sys_id }) => {
      try {
        const result = await withConnectionRetry(
          instance,
          async (snInstance) => {
            const discovery = new SchemaDiscovery(snInstance);
            return await discovery.validateCatalogConfiguration(
              catalog_item_sys_id
            );
          }
        );

        const lines: string[] = [];

        lines.push("=== Catalog Validation Result ===");
        lines.push(`Catalog Item: ${catalog_item_sys_id}`);
        lines.push(`Valid: ${result.valid}`);
        lines.push(`Errors: ${result.errors}`);
        lines.push(`Warnings: ${result.warnings}`);

        if (result.issues.length > 0) {
          lines.push("");
          lines.push("=== Issues ===");
          for (const issue of result.issues) {
            lines.push("");
            lines.push(
              `  [${issue.severity.toUpperCase()}] ${issue.issue}`
            );
            lines.push(`    Component: ${issue.component}`);
            if (issue.sys_id) {
              lines.push(`    sys_id: ${issue.sys_id}`);
            }
            if (issue.fix) {
              lines.push(`    Fix: ${issue.fix}`);
            }
          }
        } else {
          lines.push("");
          lines.push("No issues found. The catalog item configuration is valid.");
        }

        lines.push("");
        lines.push(
          `=== ${result.issues.length} issue(s): ${result.errors} error(s), ${result.warnings} warning(s) ===`
        );

        return {
          content: [
            {
              type: "text" as const,
              text: lines.join("\n"),
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error validating catalog configuration: ${message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
