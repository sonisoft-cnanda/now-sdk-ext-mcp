import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkQueryFields, fieldList, isPolicyRefusal, queryFieldReader, TableAPIRequest } from "@sonisoft/now-sdk-ext-core";
import {
  withConnectionRetry,
  isRetryableResponse,
} from "../common/connection.js";
import { annotationsFor } from "../common/annotations.js";

interface TableResponse {
  result: Record<string, unknown>[];
}

/** A field the table does not have, said as nex query says it. Nothing was queried. */
class UnknownFieldError extends Error {
  constructor(unknown: Array<{ field: string; path: string; suggestion?: string; table: string }>) {
    super(unknown.map(entry => `unknown field '${entry.field}' on ${entry.table}${entry.path !== entry.field ? `, in '${entry.path}'` : ""}` +
      `${entry.suggestion ? ` (did you mean ${entry.suggestion}?)` : ""}`).join("; ") +
      ". The Table API ignores a condition on a field the table does not have and returns unrelated records, so nothing was queried. " +
      "lookup_columns lists the table's columns; validate: false skips the check.");
    this.name = "UnknownFieldError";
  }
}

/**
 * Registers the query_table tool on the MCP server.
 *
 * General-purpose tool for querying any ServiceNow table via the Table API.
 */
export function registerQueryTableTool(server: McpServer): void {
  server.registerTool(
    "query_table",
    {
      annotations: annotationsFor("query_table"),
      title: "Query ServiceNow Table",
      description:
        "Query any ServiceNow table using the Table API. Returns records matching " +
        "the specified criteria. Supports encoded query strings, field selection, " +
        "and display value resolution.\n\n" +
        "Use this for general-purpose data retrieval from any table (incident, " +
        "sys_user, cmdb_ci, change_request, etc.).\n\n" +
        "Every field named in query and fields is checked first against the table's columns, inherited " +
        "ones included and dot-walks followed: the Table API ignores a condition on a field the table does not " +
        "have and returns unrelated records. An unknown field is an error naming the column most likely meant. " +
        "validate: false skips the check. A response that is not a list of records is an error, never an empty result.",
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
            "The ServiceNow table name to query (e.g., \"incident\", " +
            '"sys_user", "cmdb_ci_server"). This is the internal ' +
            "table name, not the label."
          ),
        query: z
          .string()
          .optional()
          .describe(
            "A ServiceNow encoded query string to filter records. " +
            'Examples: "active=true^priority=1", ' +
            '"short_descriptionLIKEnetwork^state!=7", ' +
            '"sys_created_on>javascript:gs.daysAgoStart(7)". ' +
            "If omitted, returns all records up to the limit."
          ),
        fields: z
          .string()
          .optional()
          .describe(
            "Comma-separated list of field names to return (e.g., " +
            '"sys_id,number,short_description,state"). ' +
            "If omitted, all fields are returned. Specifying fields " +
            "improves performance and readability."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(20)
          .describe(
            "Records per page. Default is 20, max is 1000. The output says how many match in all and, when more " +
            "do, the offset to pass for the next page."
          ),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe(
            "Skip this many matching records: the page to read. Pass the offset the previous page names under " +
            "'More:'. Records come sorted by sys_id unless the query has its own ORDERBY, so pages do not overlap."
          ),
        display_value: z
          .boolean()
          .default(false)
          .describe(
            "When true, returns display values instead of internal values for " +
            "reference and choice fields. For example, assignment_group returns " +
            "the group name instead of the sys_id."
          ),
        validate: z
          .boolean()
          .default(true)
          .describe(
            "Check the fields named in query and fields against the table's columns before querying. " +
            "Default true. Set false only for a field the check cannot know, such as a dynamic one."
          ),
      },
    },
    async ({ instance, table, query, fields, limit, offset, display_value, validate }) => {
      try {
        const notChecked: string[] = [];
        const response = await withConnectionRetry(
          instance,
          async (snInstance) => {
            // The same check as nex query (core's QueryFields): an unknown field is refused before the query.
            if (validate !== false) {
              let check: Awaited<ReturnType<typeof checkQueryFields>> | undefined;
              try {
                check = await checkQueryFields(table, query, fieldList(fields), queryFieldReader(snInstance));
              } catch (error) {
                if (isPolicyRefusal(error)) throw error;
                notChecked.push(`the fields were not checked: ${error instanceof Error ? error.message : "the columns could not be read"}`);
              }
              if (check?.unknown.length) throw new UnknownFieldError(check.unknown);
              if (check?.schemaError) notChecked.push(`the fields were not checked: ${check.schemaError}`);
              for (const line of [...(check?.notChecked ?? []), ...(check?.unread ?? []).map(condition => `condition '${condition}' could not be read`)]) notChecked.push(line);
            }
            const tableApi = new TableAPIRequest(snInstance);

            // A sort order, so that one page does not repeat or skip records of another: ORDERBYsys_id when the
            // query has none. The instance applies no fixed order otherwise.
            const queryParams: Record<string, string | number> = {
              sysparm_limit: limit,
              sysparm_offset: offset ?? 0,
              sysparm_query: /(?:^|\^)ORDERBY/.test(query ?? "") ? (query as string) : query ? `${query}^ORDERBYsys_id` : "ORDERBYsys_id",
            };
            if (fields) queryParams.sysparm_fields = fields;
            if (display_value) queryParams.sysparm_display_value = "true";

            const resp = await tableApi.get<TableResponse>(table, queryParams);

            // If the response looks like a dead session, throw so
            // withConnectionRetry can evict the cache and retry.
            if (isRetryableResponse(resp)) {
              const status = resp?.status ?? "unknown";
              const statusText = resp?.statusText ?? "No response";
              throw new Error(
                `HTTP ${status} ${statusText} querying table "${table}"`
              );
            }

            return resp;
          }
        );

        if (response.status !== 200) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error querying table "${table}": HTTP ${response.status} ${response.statusText}`,
              },
            ],
            isError: true,
          };
        }

        // Only a list of records is a result. A missing or malformed result used to read as "no records".
        const result: unknown = (response.bodyObject as { result?: unknown } | undefined)?.result;
        if (!Array.isArray(result) || result.some(row => row === null || typeof row !== "object" || Array.isArray(row))) {
          const shape = result === undefined ? "no result" : result === null ? "result null" : Array.isArray(result) ? "a result with entries that are not records" : `result ${typeof result}`;
          return {
            content: [{ type: "text" as const, text: `Error querying table "${table}": the instance returned no list of records (HTTP 200 with ${shape}).` }],
            isError: true,
          };
        }
        const records = result as Record<string, unknown>[];
        const totalHeader = (response.headers as Record<string, unknown> | undefined)?.["x-total-count"];
        const total = typeof totalHeader === "string" && /^\d+$/.test(totalHeader) ? Number(totalHeader) : undefined;
        const lines: string[] = [];

        lines.push("=== Query Results ===");
        lines.push(`Table: ${table}`);
        if (query) lines.push(`Query: ${query}`);
        if (fields) lines.push(`Fields: ${fields}`);
        // Whether more match is said as a fact with the offset to pass, not left to be inferred from the count:
        // a page shorter than limit is not the end (rows the user may not read are left out after counting).
        const start = offset ?? 0;
        const more = total === undefined ? records.length >= limit : start + records.length < total && records.length > 0;
        const span = records.length ? `${start + 1}-${start + records.length}` : "none";
        lines.push(`Records returned: ${records.length} (${span}${total === undefined ? "" : ` of ${total} matching`})`);
        lines.push(more
          ? `More: ${total === undefined ? "more records may match" : `${total - start - records.length} more match`}. Call query_table again with the same arguments and offset ${start + Math.max(records.length, 1)}.`
          : `More: none. ${start > 0 ? "This is the last page." : "Every matching record is in this result."}`);
        for (const line of notChecked) lines.push(`Not checked: ${line}`);

        if (records.length === 0) {
          lines.push("");
          lines.push(total ? `No records on this page; the query matches ${total} in all.` : "No records found matching the query.");
        } else {
          records.forEach((record, index) => {
            lines.push("");
            lines.push(`--- Record ${index + 1} ---`);
            lines.push(JSON.stringify(record, null, 2));
          });
        }

        lines.push("");
        lines.push(`=== ${records.length} record(s) returned ===`);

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
              text: error instanceof UnknownFieldError ? message : `Error querying table: ${message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
