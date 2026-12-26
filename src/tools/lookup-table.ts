import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isTableReadError, TableHierarchy } from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { annotationsFor } from "../common/annotations.js";
import { moreFromTotal } from "../common/more-line.js";

/**
 * Registers the lookup_table tool on the MCP server.
 *
 * Finds tables by name or label through core's TableHierarchy.search, the same search `nex table --search`
 * uses, so the two give the same tables in the same order. It used to query sys_db_object itself: results came
 * back in name order, so a search for "incident" could list incident_alert before incident, and the parent was
 * printed as its label where a query needs its name.
 */
export function registerLookupTableTool(server: McpServer): void {
  server.registerTool(
    "lookup_table",
    {
      annotations: annotationsFor("lookup_table"),
      title: "Lookup Table",
      description:
        "Find ServiceNow tables by name or label. Use it when you have a label (\"Configuration Item\") and need " +
        "the internal name (cmdb_ci), or to check that a table name exists before using it.\n\n" +
        "Matching is case-insensitive and partial, on the name and on the label. The best matches come first: " +
        "an exact name, then an exact label, then names and labels that start with the term, then the rest by name.\n\n" +
        "Returns for each table: its name, label, the table it extends (by name), whether it can be extended, " +
        "its number prefix and its application scope. No match is an empty result, not an error.\n\n" +
        "Next: describe_table for everything configured on a table; lookup_columns for its columns.",
      inputSchema: {
        instance: z
          .string()
          .optional()
          .describe(
            "The ServiceNow instance auth alias (e.g., " +
              '"myinstance", "prod"). If not provided, falls back ' +
              "to the SN_AUTH_ALIAS environment variable."
          ),
        search_term: z
          .string()
          .describe(
            "Part of a table name or label, 1 to 80 characters. Case-insensitive partial matching (contains). " +
              'Examples: "incident", "cmdb_ci", "Change Request".'
          ),
        limit: z
          .number()
          .min(1)
          .max(100)
          .default(25)
          .describe("Maximum number of results to return. Default is 25, max is 100."),
      },
    },
    async ({ instance, search_term, limit }) => {
      try {
        const found = await withConnectionRetry(instance, async (snInstance) =>
          new TableHierarchy(snInstance).search(search_term, { limit })
        );

        const lines: string[] = [];
        lines.push("=== Table Search Results ===");
        lines.push(`Search: "${found.term}"`);
        const shown = found.tables.length;
        const total = found.truncated ? `more than ${found.total}` : String(found.total);
        lines.push(`Found: ${total} table(s)${shown < found.total || found.truncated ? `, the ${shown} nearest shown` : ""}`);
        // Core counts the matches (up to the 500 it reads) and takes no offset: the rest are reached by a narrower
        // term or a higher limit. When it stopped counting, the total is a lower bound.
        lines.push(moreFromTotal("lookup_table", shown, found.total, undefined, found.truncated).line);

        if (shown === 0) {
          lines.push("");
          lines.push(
            "No tables found matching your search. " +
              "Try a shorter or different search term."
          );
        } else {
          found.tables.forEach((table, index) => {
            lines.push("");
            lines.push(`${index + 1}. ${table.name}` + (table.label ? ` (${table.label})` : ""));
            lines.push(`   sys_id: ${table.sysId}`);
            if (table.extends) {
              // The name first: it is what a query or a script needs. The label alone used to be printed.
              lines.push(`   Extends: ${table.extends.name}${table.extends.label && table.extends.label !== table.extends.name ? ` (${table.extends.label})` : ""}`);
            }
            lines.push(`   Extendable: ${table.extendable === true ? "true" : "false"}`);
            if (table.numberPrefix) {
              lines.push(`   Number prefix: ${table.numberPrefix}`);
            }
            if (table.scope) {
              lines.push(`   Scope: ${table.scope}`);
            }
          });

          lines.push("");
          lines.push(
            "Tip: Use the table name (not label) with query_table or in GlideRecord scripts. " +
              "Use describe_table for everything configured on a table, or lookup_columns for its columns."
          );
        }

        return {
          content: [
            {
              type: "text" as const,
              text: lines.join("\n"),
            },
          ],
        };
      } catch (error) {
        const message = isTableReadError(error)
          ? error.warning.message
          : error instanceof Error ? error.message : String(error);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error looking up tables: ${message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
