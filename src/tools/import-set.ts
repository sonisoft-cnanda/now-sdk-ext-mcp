import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as core from "@sonisoft/now-sdk-ext-core";
import { z } from "zod";
import { annotationsFor } from "../common/annotations.js";
import { withConnectionRetry } from "../common/connection.js";
import { INSTANCE_ALIAS_DESCRIPTION } from "../common/instance-param.js";

const instance = z.string().min(1).optional().describe(INSTANCE_ALIAS_DESCRIPTION);
const target = z.string().trim().min(1).max(160).regex(/^(?!.*(?:javascript|dynamic):)[^\p{Cc}^]+$/iu);
const limit = z.number().int().min(1).max(100);
const identifier = z.string().regex(/^[a-z_][a-z0-9_]{0,79}$/i);
const header = z.string().max(160).regex(/^[^\p{Cc}^]+$/u).refine(key =>
  !!key.trim() && ![...Object.getOwnPropertyNames(Object.prototype), "prototype"]
    .some(name => name.toLowerCase() === key.trim().toLowerCase()), "Expected a staging field or label");
const row = z.record(header, z.union([z.string(), z.number().finite(), z.boolean(), z.null()]))
  .refine(value => Object.keys(value).length > 0, "Expected at least one staging column");

// Structural boundary until the released core includes import inspection. Never require a named export at startup.
interface ImportReader {
  listMaps(target: string, options: { includeScripts: false }): Promise<unknown>;
  listRuns(target: string, options: { limit: number; errorLimit: 0 }): Promise<unknown>;
  readImportSet(numberOrSysId: string, rowLimit: number): Promise<unknown>;
  checkRows(table: string, rows: z.infer<typeof row>[]): Promise<unknown>;
}

function failure(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

async function inspect(
  alias: string | undefined, method: keyof ImportReader, read: (manager: ImportReader) => Promise<unknown>,
  schema: z.AnyZodObject, hint: string
): Promise<CallToolResult> {
  const Manager = (core as { ImportSetManager?: new (sn: core.ServiceNowInstance) => ImportReader }).ImportSetManager;
  if (typeof Manager?.prototype?.[method] !== "function") {
    return failure(`This installation lacks ImportSetManager.${method}. Upgrade to a compatible core release and restart MCP.`);
  }
  try {
    const result = await withConnectionRetry(alias, sn => read(new Manager(sn)));
    // Strip unknown fields recursively before either MCP representation leaves the server.
    const structuredContent = schema.parse(result);
    return { structuredContent, content: [{ type: "text", text: JSON.stringify(structuredContent) }] };
  } catch {
    return failure(`Import inspection failed. Check the instance alias with get_auth_status and verify read access. ${hint}`);
  }
}

const text = z.string();
const mapRef = z.object({ sys_id: text, name: text, target_table: text });
const mapsResult = z.object({
  matchedBy: z.enum(["source_table", "name", "sys_id"]),
  maps: z.array(mapRef.extend({
    source_table: text, active: text, order: text, run_script: text,
    entries: z.array(z.object({
      sys_id: text, map: text, source_field: text, target_field: text, coalesce: text,
      coalesce_empty_fields: text, use_source_script: text, choice_action: text, date_format: text,
    })),
    scripts: z.array(z.object({ sys_id: text, map: text, when: text, order: text, active: text })),
  })),
});
const runsResult = z.object({
  target: z.object({ type: z.enum(["import_set", "data_source"]), sys_id: text, name: text }),
  source: z.object({ sys_id: text, name: text, type: text, format: text }).nullable(),
  runs: z.array(z.object({
    sys_id: text, number: text, set: text, setNumber: text, sys_transform_map: text, state: text,
    total: text, processed: text, inserts: text, updates: text, ignored: text, skipped: text,
    errors: text, completed: text, run_time: text, sys_created_on: text,
  })),
  hasMore: z.boolean(),
});
const setResult = z.object({
  set: z.object({ sys_id: text, number: text, table_name: text, state: text, mode: text, data_source: text, sys_created_on: text }),
  rows: z.array(z.object({
    sys_id: text, sys_import_row: text, sys_import_state: text, sys_target_sys_id: text, sys_target_table: text,
    sys_transform_map: text, import_set_run: text, sys_row_error: z.string().regex(/^(?:[a-f0-9]{32})?$/i),
  })),
  hasMore: z.boolean(),
});
const checkResult = z.object({ maps: z.array(mapRef), mapping: z.record(header, identifier) });

export function registerListTransformMapsTool(server: McpServer): void {
  server.registerTool(
    "list_transform_maps",
    {
      annotations: annotationsFor("list_transform_maps"), title: "List Transform Maps",
      description: "Inspect visible transform maps (including inactive), field mappings, coalesce flags and script events without fetching or executing script bodies. If empty, try an exact map sys_id.",
      inputSchema: { instance, target: target.describe("Staging table, exact map name or map sys_id. Table names take precedence.") },
      outputSchema: mapsResult.shape,
    },
    ({ instance, target }) => inspect(instance, "listMaps", m => m.listMaps(target, { includeScripts: false }),
      mapsResult, "Try a single map sys_id.")
  );
}

export function registerListImportRunsTool(server: McpServer): void {
  server.registerTool(
    "list_import_runs",
    {
      annotations: annotationsFor("list_import_runs"), title: "List Import Runs",
      description: "List newest visible transform runs and counts, without error messages. Use get_import_set with a run's setNumber to inspect row statuses.",
      inputSchema: { instance, target: target.describe("Import set number (ISET…), exact data source name, or either sys_id."), limit: limit.default(10) },
      outputSchema: runsResult.shape,
    },
    ({ instance, target, limit }) => inspect(instance, "listRuns", m => m.listRuns(target, { limit, errorLimit: 0 }),
      runsResult, "Try the import set number or a unique data source sys_id.")
  );
}

export function registerGetImportSetTool(server: McpServer): void {
  server.registerTool(
    "get_import_set",
    {
      annotations: annotationsFor("get_import_set"), title: "Get Import Set",
      description: "Read one import set and its first visible row statuses, target and error references only, without staging values. After an import timeout, match list_import_runs with a unique staging marker and target values via query_table. Missing or conflicting evidence does not justify a retry.",
      inputSchema: {
        instance, numberOrSysId: z.string().regex(/^(?:ISET\d+|[a-f0-9]{32})$/i).describe("Import set number or sys_id, not a run ID."),
        rowLimit: limit.default(50),
      },
      outputSchema: setResult.shape,
    },
    ({ instance, numberOrSysId, rowLimit }) => inspect(instance, "readImportSet", m => m.readImportSet(numberOrSysId, rowLimit),
      setResult, "Check the set number with list_import_runs.")
  );
}

export function registerCheckImportRowsTool(server: McpServer): void {
  server.registerTool(
    "check_import_rows",
    {
      annotations: annotationsFor("check_import_rows"), title: "Check Import Rows",
      description: "Check sample row headers against staging metadata and list active transform maps. Use null placeholders, never secrets. No values are sent to ServiceNow or echoed; no insert, transform or value validation.",
      inputSchema: {
        instance, table: identifier.describe("Staging table extending sys_import_set_row."),
        rows: z.array(row).min(1).max(500).describe("Sample objects keyed by field name or unique column label, e.g. [{\"u_name\":null}]."),
      },
      outputSchema: checkResult.shape,
    },
    ({ instance, table, rows }) => inspect(instance, "checkRows", m => m.checkRows(table, rows),
      checkResult, "Use distinct staging field names and check for active maps with list_transform_maps.")
  );
}
