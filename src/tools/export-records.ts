import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  checkQueryFields,
  describeRecordFileFormat,
  exportRecords,
  fieldList,
  isPolicyRefusal,
  queryFieldReader,
  recordFileFormat,
  RecordFileError,
  RecordPageError,
  type ServiceNowInstance,
} from "@sonisoft/now-sdk-ext-core";
import fs from "node:fs";
import { access, constants, lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { withConnectionRetry } from "../common/connection.js";
import { hasTool } from "../common/session-tools.js";
import { annotationsFor } from "../common/annotations.js";

/**
 * export_records: every record a query matches, written to a file on this machine a page at a time, so that a large
 * result does not go into the model's context. Returns what was written: how many of how many, the file, and the
 * first three records. The pages are read by sys_id when the order is its own, so a table that changes during the
 * read repeats nothing (core's RecordPages).
 */
export function registerExportRecordsTool(server: McpServer): void {
  server.registerTool(
    "export_records",
    {
      annotations: annotationsFor("export_records"),
      title: "Export Records to a File",
      description:
        "Read every record a query matches and write them to a file on the machine this server runs on, a page " +
        "at a time, instead of returning them. Returns how many were written of how many match, the file's full " +
        "path, its format and the first three records; read the file in parts (head, grep, jq) rather than all " +
        "at once. Use it when query_table says more records match than you want in one result. If the instance " +
        "omits the total, the export stops before that page; use query_table to inspect individual windows.\n\n" +
        "The file is an absolute path ending in .jsonl (one record per line), .json (one array) or .csv (one " +
        "header line; a reference is its stored sys_id), in an existing writable directory, and inside the " +
        "server's NEX_EXPORT_DIR when that is set. An existing file is never overwritten. append adds to an " +
        "existing .jsonl or .csv, and only on a server with NEX_EXPORT_DIR set. The fields named in query and " +
        "fields are checked against the table first, as query_table does. Reads only from the instance; the only " +
        "thing written is the file.",
      inputSchema: {
        instance: z
          .string()
          .optional()
          .describe("The ServiceNow instance auth alias. If not provided, falls back to the SN_AUTH_ALIAS environment variable."),
        table: z.string().describe('The table to read, by name (e.g. "incident", "sys_user").'),
        query: z.string().optional().describe("An encoded query that selects the records. Omitted: every record of the table."),
        fields: z
          .string()
          .optional()
          .describe("Comma-separated columns to write. Omitted: every column. Naming them makes the file far smaller."),
        file: z
          .string()
          .min(1)
          .describe("The file to write: an absolute path ending in .jsonl, .json or .csv. A new file unless append."),
        append: z
          .boolean()
          .default(false)
          .describe("Add to the .jsonl or .csv file when it exists. Only on a server with NEX_EXPORT_DIR set."),
        display_value: z.boolean().default(false).describe("Write display values (labels, names) instead of stored values."),
        page_size: z.number().int().min(1).max(10000).default(1000).describe("Records read per request. Default 1000."),
        max_records: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Stop after this many records. Omitted: every matching record."),
        after_sys_id: z
          .string()
          .regex(/^[0-9a-f]{32}$/i)
          .optional()
          .describe("Resume an export that max_records stopped: only the records after this sys_id, as its result named it under 'More:'. Not with an ORDERBY or ^NQ in the query."),
        validate: z.boolean().default(true).describe("Check the fields of query and fields against the table first. Default true."),
      },
    },
    async ({ instance, table, query, fields, file, append, display_value, page_size, max_records, after_sys_id, validate }) => {
      // Start inspection at the original cursor: a failed page was not delivered, and earlier pages may be in the file.
      const inspect = () => hasTool("query_table")
        ? ` Inspect from the start with query_table using the same filter, offset 0${after_sys_id ? ` and after_sys_id ${after_sys_id}` : ""}. ` +
          "Advance offset by limit, not by the rows returned. An empty page does not prove completion."
        : "";
      try {
        // Before anything is read: where the records may go.
        const target = await checkExportFile(file, append);
        const notChecked: string[] = [];
        // Inside the operation that is tried again, as in query_table: a check that failed on a stale connection must
        // not let an unchecked query through on the fresh one.
        const checkFieldsOn = async (snInstance: ServiceNowInstance): Promise<void> => {
          if (validate === false) return;
          notChecked.length = 0;
          try {
            const check = await checkQueryFields(table, query, fieldList(fields), queryFieldReader(snInstance));
            if (check.unknown.length) {
              throw new Error(
                check.unknown
                  .map(entry => `unknown field '${entry.field}' on ${entry.table}${entry.path !== entry.field ? `, in '${entry.path}'` : ""}${entry.suggestion ? ` (did you mean ${entry.suggestion}?)` : ""}`)
                  .join("; ") + `. Nothing was written.${hasTool("lookup_columns") ? " lookup_columns lists the table's columns;" : " explain_field describes one column;"} validate: false skips the check.`
              );
            }
            if (check.schemaError) notChecked.push(`the fields were not checked: ${check.schemaError}`);
            // As query_table says them: a condition the instance ignores would put other records in the file.
            notChecked.push(...check.notChecked, ...check.unread.map(condition => `condition '${condition}' could not be read`));
          } catch (error) {
            if (isPolicyRefusal(error) || (error instanceof Error && error.message.startsWith("unknown field"))) throw error;
            notChecked.push(`the fields were not checked: ${error instanceof Error ? error.message : "the columns could not be read"}`);
          }
        };
        // Tried again on a stale connection only while nothing was written: a page that is in the file already would be
        // written a second time.
        const before = fileSize(target);
        let failure: unknown;
        const result = await withConnectionRetry(instance, async snInstance => {
          if (failure !== undefined && fileSize(target) !== before) throw failure;
          await checkFieldsOn(snInstance);
          return exportRecords(snInstance, {
            table,
            query: query ?? "",
            fields: fieldList(fields),
            displayValue: display_value,
            pageSize: page_size,
            maxRecords: max_records,
            file: target,
            format: recordFileFormat(target),
            append,
            ...(after_sys_id ? { afterSysId: after_sys_id } : {}),
          }).catch((error: unknown) => {
            failure = error;
            throw error;
          });
        });

        // Counted by the instance and not returned: records this user may not read. Known only when everything was read.
        const unreturned = !result.more && result.total !== undefined ? Math.max(result.total - result.read - result.repeated, 0) : 0;
        const of = result.total === undefined ? "" : result.read > result.total ? ` (${result.total} matched when the read began; the rest were created while it ran)` : ` of ${result.total} matching`;
        const lines = [
          `Wrote ${result.written} record${result.written === 1 ? "" : "s"}${of} to ${result.file}`,
          `Format: ${describeRecordFileFormat(result.format)}. Pages read: ${result.pages}.${fields ? ` Fields: ${fieldList(fields).join(", ")}.` : ""}`,
          result.total === undefined
            ? `More: unknown. No total was returned; the file may be incomplete.${inspect()}`
            : result.more
            ? `More: ${Math.max(result.total - result.read, 0)} more match. ` +
              (max_records !== undefined && result.read >= max_records ? `Stopped at max_records ${max_records}. ` : "") +
              (result.next && "afterSysId" in result.next
                ? `For the rest, call export_records again with after_sys_id ${result.next.afterSysId} and another file${canAppend(result.format) ? ", or this file with append" : ""}.`
                : "To have them all, export again to a new file without max_records.")
            : after_sys_id
              ? "More: none. Every record after that sys_id that matches and this user may read is in the file."
              : "More: none. Every matching record this user may read is in the file.",
        ];
        if (unreturned) lines.push(`${unreturned} counted by the instance were not returned: records this user may not read.`);
        if (result.repeated) lines.push(`${result.repeated} record(s) were read twice while the pages were read (the table changed meanwhile) and written once.`);
        for (const line of new Set(notChecked)) lines.push(`Not checked: ${line}`);
        if (result.preview.length) {
          lines.push(`First ${result.preview.length}:`);
          for (const record of result.preview) lines.push(brief(JSON.stringify(record)));
        }
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const advice = error instanceof RecordPageError ? ` Export incomplete.${inspect()}` :
          error instanceof RecordFileError && error.suggestions.length && error.code !== "exists" ? ` ${error.suggestions.join(" ")}` : "";
        return { content: [{ type: "text" as const, text: `Error exporting records: ${message}${advice}` }], isError: true };
      }
    }
  );
}

/** The size of a file, or undefined when there is none. */
const fileSize = (file: string): number | undefined => fs.statSync(file, { throwIfNoEntry: false })?.size;

/** The preview is a look at the shape: a whole script or article per record would defeat the file. */
const PREVIEW_CHARS = 400;
const brief = (line: string): string => line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS)}... (${line.length} characters)` : line;

/** Whether this server can add to a file of this format: see checkExportFile. */
const canAppend = (format: string): boolean => format !== "json" && process.env.NEX_EXPORT_DIR !== undefined;

/** Why a file was refused, said to the model. Never names a parameter it could set to get around the server's limits. */
class ExportFileError extends Error {}

const EXTENSIONS = new Set([".jsonl", ".json", ".csv"]);

/**
 * Where an export may go: an absolute path ending in .jsonl, .json or .csv, in an existing writable directory, inside
 * NEX_EXPORT_DIR when that is set. The file holds instance data, so it must not land on a dotfile, a key file or a
 * script by mistake or by an injected instruction. Adding to an existing file needs NEX_EXPORT_DIR, as replacing an
 * update set export does, and never follows a link. The same rules as export_update_set.
 */
async function checkExportFile(file: string, append: boolean): Promise<string> {
  const extension = extname(file).toLowerCase();
  if (!isAbsolute(file) || /[/\\]$/.test(file) || !EXTENSIONS.has(extension)) {
    throw new ExportFileError("The file must be an absolute path ending in .jsonl, .json or .csv.");
  }
  if (append && extension === ".json") throw new ExportFileError("A JSON array cannot be added to: write .jsonl or .csv to add to a file.");
  const root = process.env.NEX_EXPORT_DIR;
  let realRoot: string | undefined;
  if (root !== undefined) {
    realRoot = isAbsolute(root) ? await realpath(root).catch(() => undefined) : undefined;
    if (!realRoot || !(await stat(realRoot).then(s => s.isDirectory(), () => false))) {
      throw new ExportFileError("This server's export directory is misconfigured, so no file will be written until it is fixed.");
    }
  } else if (append) {
    throw new ExportFileError("This server only writes new files. Write the records to a new file.");
  }
  const directory = await realpath(dirname(resolve(file))).catch(() => undefined);
  if (!directory || !(await stat(directory).then(s => s.isDirectory(), () => false))) throw new ExportFileError(`The directory does not exist: ${dirname(file)}.`);
  if (realRoot) {
    const within = relative(realRoot, directory);
    if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) throw new ExportFileError(`The file must be inside the server's export directory, ${realRoot}.`);
  }
  if (!(await access(directory, constants.W_OK).then(() => true, () => false))) throw new ExportFileError(`The directory is not writable: ${directory}.`);
  const path = join(directory, basename(file));
  const existing = await lstat(path).catch(() => undefined);
  if (existing && !append) throw new ExportFileError(`${path} already exists, and is not overwritten. Write to a new file.`);
  if (existing && !existing.isFile()) throw new ExportFileError(`${path} is not a regular file.`);
  return path;
}

