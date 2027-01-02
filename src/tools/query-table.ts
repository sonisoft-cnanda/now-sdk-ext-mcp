import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as core from "@sonisoft/now-sdk-ext-core";
import { checkQueryFields, fieldList, inStableOrder, isPolicyRefusal, pageOf, pagesBySysId, queryAfter, queryFieldReader, TableAPIRequest } from "@sonisoft/now-sdk-ext-core";
import {
  withConnectionRetry,
  isRetryableResponse,
} from "../common/connection.js";
import { hasTool } from "../common/session-tools.js";
import { annotationsFor } from "../common/annotations.js";

interface TableResponse {
  result: Record<string, unknown>[];
}

/** The sys_id of a record as the Table API returns it: a string, or {value} with display values. */
function sysIdOf(value: unknown): string {
  if (typeof value === "string") return value;
  const inner = value && typeof value === "object" ? (value as { value?: unknown }).value : undefined;
  return typeof inner === "string" ? inner : "";
}

/** A field the table does not have, said as nex query says it. Nothing was queried. */
class UnknownFieldError extends Error {
  constructor(unknown: Array<{ field: string; path: string; suggestion?: string; table: string }>) {
    super(unknown.map(entry => `unknown field '${entry.field}' on ${entry.table}${entry.path !== entry.field ? `, in '${entry.path}'` : ""}` +
      `${entry.suggestion ? ` (did you mean ${entry.suggestion}?)` : ""}`).join("; ") +
      ". The Table API ignores a condition on a field the table does not have and returns unrelated records, so nothing was queried. " +
      `${hasTool("lookup_columns") ? "lookup_columns lists the table's columns" : hasTool("explain_field") ? "explain_field describes one column" : "Verify the column name"}; validate: false skips the check.`);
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
            "Records per page. Default is 20, max is 1000. Without a total, even an empty page may have more matches beyond it."
          ),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe(
            "Skip this many matching records: the page to read, when the query has its own ORDERBY. Pass the " +
            "offset the previous page names under 'More:'."
          ),
        after_sys_id: z
          .string()
          .regex(/^[0-9a-f]{32}$/i)
          .optional()
          .describe(
            "Read the records after this sys_id: the next page, as the previous page names it under 'More:'. " +
            "Records come sorted by sys_id unless the query has its own ORDERBY; reading after the last sys_id " +
            "neither repeats nor skips a record when the table changes between calls. Not with an ORDERBY or ^NQ " +
            "in the query (use offset)."
          ),
        display_value: z
          .boolean()
          .default(false)
          .describe(
            "When true, returns display values instead of internal values for " +
            "reference and choice fields. For example, assignment_group returns " +
            "the group name instead of the sys_id."
          ),
        coverage: z.boolean().optional().describe(
          "Set true for structuredContent.coverage: matched, partial or unknown counts for this window only. " +
          "After a cursor the total is relative to it. Gaps can overlap; do not sum them or infer access rights."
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
    async ({ instance, table, query, fields, limit, offset, after_sys_id, display_value, validate, coverage }) => {
      try {
        // Older Core installations must still load and serve ordinary queries.
        const { recordWindowCoverage } = core as { recordWindowCoverage?: (page: ReturnType<typeof pageOf>) => object };
        if (coverage && typeof recordWindowCoverage !== 'function') {
          throw new Error('coverage requires Core with recordWindowCoverage. Upgrade Core or omit coverage.');
        }
        // The cursor reads in sys_id order, which the caller's own order or ^NQ would break.
        if (after_sys_id && !pagesBySysId(query ?? "")) {
          return {
            content: [{ type: "text" as const, text: "after_sys_id reads the next records in sys_id order, so it does not go with an ORDERBY or ^NQ in the query. Page that query with offset." }],
            isError: true,
          };
        }
        const notChecked: string[] = [];
        const bySysId = pagesBySysId(query ?? "");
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
              sysparm_query: after_sys_id ? queryAfter(query ?? "", after_sys_id) : inStableOrder(query ?? ""),
            };
            // The next page is named by the last sys_id, so it is asked for; it is left out of what is shown.
            const named = fieldList(fields);
            if (named.length) queryParams.sysparm_fields = (bySysId && !named.includes("sys_id") ? [...named, "sys_id"] : named).join(",");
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
        const lastId = records.length ? sysIdOf(records[records.length - 1].sys_id) : "";
        const named = fieldList(fields);
        if (bySysId && named.length && !named.includes("sys_id")) for (const record of records) delete record.sys_id;
        const lines: string[] = [];

        lines.push("=== Query Results ===");
        lines.push(`Table: ${table}`);
        if (query) lines.push(`Query: ${query}`);
        if (fields) lines.push(`Fields: ${fields}`);
        // Whether more match is said as a fact with the offset to pass, not left to be inferred from the count:
        // a page shorter than limit is not the end (rows the user may not read are left out after counting).
        // After a sys_id, the instance counts what is left after it: the page is the start of that.
        // The limit is applied before unreadable rows are dropped, so a window can come back short, or empty, with
        // readable records behind it: the next page starts after the window. After a page with records in our own
        // order it starts after the last sys_id, which also holds when the table changes between calls.
        const start = offset ?? 0;
        const page = pageOf(records.length, start, limit, total);
        const hidden = total === undefined ? 0 : Math.max(Math.min(limit, total - start) - records.length, 0);
        const span = !records.length ? "none" : after_sys_id ? `the first ${records.length} after sys_id ${after_sys_id}` : `${start + 1}-${start + records.length + hidden}`;
        lines.push(`Records returned: ${records.length} (${span}${total === undefined ? "" : ` of ${total} ${after_sys_id ? "left after it" : "matching"}`})`);
        if (hidden > 0) lines.push(`Not returned: ${hidden} in this range, which this user may not read.`);
        const next = bySysId && /^[0-9a-f]{32}$/i.test(lastId)
          ? `after_sys_id ${lastId}${start > 0 ? ", without offset" : ""}`
          : `offset ${page.nextOffset ?? start + limit}`;
        const rest = total === undefined ? "more records may match" : `${total - start - limit} more match`;
        if (total === undefined && records.length < limit) {
          // Advance by the requested window, not the visible rows. The offset is relative to the original cursor.
          lines.push(`More: unknown. No total was returned; access rules can hide even a whole page. ` +
            `To check the next window, call query_table with the same arguments and offset ${start + limit}` +
            `${after_sys_id ? `, keeping after_sys_id ${after_sys_id}` : ""}. An empty page does not prove completion.`);
        } else if (total === undefined || page.more) {
          lines.push(`More: ${rest}. Call query_table again with the same arguments and ${next}.` +
            (total !== undefined && hasTool("export_records") ? " To read them all into a file instead, call export_records." : ""));
        } else {
          lines.push(`More: none. ${start > 0 || after_sys_id ? "This is the last page." : hidden ? "This window covers all matches." : "Every matching record is in this result."}`);
        }
        for (const line of new Set(notChecked)) lines.push(`Not checked: ${line}`);

        if (records.length === 0) {
          lines.push("");
          lines.push(total === undefined ? "No records returned on this page." :
            total ? `No records on this page; the query matches ${total} in all.` : "No records found matching the query.");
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
          ...(coverage && recordWindowCoverage ? { structuredContent: { coverage: recordWindowCoverage(page) } } : {}),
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
