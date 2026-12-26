import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { EffectiveSchema, isTableReadError } from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { annotationsFor } from "../common/annotations.js";
import { moreFromTotal } from "../common/more-line.js";

/**
 * Registers the lookup_columns tool on the MCP server.
 *
 * Searches the columns a record of a table has, by name or label. Useful for validating a column name and for
 * finding the internal name behind a label before building a query or a script.
 *
 * It used to query sys_dictionary for the one table name, so a search on incident did not find state, priority
 * or number, which incident inherits from task. It reads core's EffectiveSchema now, as discover_table_schema does.
 */
export function registerLookupColumnsTool(server: McpServer): void {
  server.registerTool(
    "lookup_columns",
    {
      annotations: annotationsFor("lookup_columns"),
      title: "Lookup Table Columns",
      description:
        "Search the columns (fields) of a ServiceNow table by name or label. Columns the table inherits are " +
        "included: a search for \"state\" on incident finds state, which task defines.\n\n" +
        "Use this tool to:\n" +
        "- Validate a column name before using it in a query or script\n" +
        "- Find the internal element name when you only know the display label\n" +
        "- Check a column's type, whether it is mandatory or read-only, and what a reference points to\n\n" +
        "Returns, for each match: element name (internal), label, type, reference target, mandatory and " +
        "read-only, maximum length, default, and the table that defines it when that is a parent table.\n\n" +
        "For every column at once use discover_table_schema; for one column's choice values, explain_field; " +
        "for the rules, policies and access controls on the table as well, describe_table.",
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
          .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/)
          .describe(
            "The internal table name to look up columns for (e.g., " +
              '"incident", "cmdb_ci_server", "sys_user"). ' +
              "Use lookup_table first if you are unsure of the exact table name."
          ),
        search_term: z
          .string()
          .optional()
          .describe(
            "Optional filter to search columns by element name or label. " +
              "Case-insensitive partial matching (contains). " +
              'Examples: "assigned", "priority", "sys_created". ' +
              "If omitted, returns the columns in name order, the table's own first."
          ),
        limit: z
          .number()
          .min(1)
          .max(200)
          .default(50)
          .describe(
            "Maximum number of columns to return. Default is 50, max is 200."
          ),
      },
    },
    async ({ instance, table, search_term, limit }) => {
      try {
        const schema = await withConnectionRetry(instance, snInstance => new EffectiveSchema(snInstance).read(table, { inlineChoices: 0 }));
        const wanted = search_term?.trim().toLowerCase();
        const matching = wanted
          ? schema.columns.filter(column => column.name.toLowerCase().includes(wanted) || column.label.toLowerCase().includes(wanted))
          : schema.columns;
        const columns = matching.slice(0, limit);

        const lines: string[] = [];
        lines.push(`=== Columns for table: ${table} ===`);
        if (search_term) {
          lines.push(`Search: "${search_term}"`);
        }
        lines.push(`Found: ${matching.length} column(s)${matching.length > columns.length ? `, showing the first ${columns.length}` : ""}`);
        // Every column is read, so the total is known; the cap is this tool's own, with no offset.
        lines.push(moreFromTotal("lookup_columns", columns.length, matching.length).line);

        if (columns.length === 0) {
          lines.push("");
          lines.push(search_term
            ? `No columns matching "${search_term}" found on table "${table}" or the tables it extends. ` +
              `Try a shorter search term, or list every column with discover_table_schema {table: "${table}"}.`
            : `No columns found for table "${table}". Verify the table name is correct using lookup_table.`);
        } else {
          columns.forEach((column, index) => {
            lines.push("");
            lines.push(`${index + 1}. ${column.name}` + (column.label ? ` (${column.label})` : ""));
            lines.push(`   Type: ${column.type}${column.reference ? ` -> ${column.reference}` : ""}`);
            lines.push(`   Mandatory: ${column.mandatory} | Read-only: ${column.readOnly}`);
            if (column.inherited) lines.push(`   Defined on: ${column.definedOn} (inherited)`);
            if (column.maxLength) lines.push(`   Max length: ${column.maxLength}`);
            if (column.default) lines.push(`   Default: ${column.default.dynamic ? "(computed when the record is created)" : column.default.value}`);
            if (column.choices) lines.push(`   Choices: ${column.choices.count}${column.choices.kind === "suggestion" ? " suggestions (any text allowed)" : ""}; values with explain_field {table: "${table}", field: "${column.name}"}`);
          });

          lines.push("");
          lines.push(
            "Tip: Use column element names (left of parentheses) in encoded queries, " +
              "GlideRecord scripts, and the fields parameter of query_table."
          );
        }
        for (const warning of schema.warnings) lines.push("", `INCOMPLETE: ${warning.message}`);

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const next = isTableReadError(error) && error.warning.code === "not_found" ? " Find the table name with lookup_table." : "";
        return { content: [{ type: "text" as const, text: `Error looking up columns: ${message}${next}` }], isError: true };
      }
    }
  );
}
