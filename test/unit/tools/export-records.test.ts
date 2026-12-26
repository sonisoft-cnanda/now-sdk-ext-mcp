import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ServiceNowInstance } from '@sonisoft/now-sdk-ext-core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

// Core's real field check, format names and file errors; the export itself is the test's.
const realCore = await import('@sonisoft/now-sdk-ext-core');
type ExportOptions = Parameters<typeof realCore.exportRecords>[1];
const exportRecords = jest.fn<(instance: ServiceNowInstance, options: ExportOptions) => Promise<Awaited<ReturnType<typeof realCore.exportRecords>>>>();
const schemaRead = jest.fn<(table: string) => Promise<unknown>>();
const retry = jest.fn<(alias: string | undefined, operation: (instance: ServiceNowInstance) => Promise<unknown>) => Promise<unknown>>();
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  checkQueryFields: realCore.checkQueryFields,
  describeRecordFileFormat: realCore.describeRecordFileFormat,
  exportRecords,
  fieldList: realCore.fieldList,
  isPolicyRefusal: realCore.isPolicyRefusal,
  queryFieldReader: () => (table: string) => schemaRead(table),
  recordFileFormat: realCore.recordFileFormat,
  RecordFileError: realCore.RecordFileError,
  RecordPageError: realCore.RecordPageError,
}));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: retry }));
const { registerExportRecordsTool } = await import('../../../src/tools/export-records.js');

const column = (name: string) => ({ active: true, definedOn: 'task', inherited: true, label: name, mandatory: false, name, readOnly: false, system: false, type: 'string' });
const incident = { ancestors: [], columns: ['active', 'number', 'short_description', 'sys_id'].map(column), counts: { byTable: [], mandatory: 0, reference: 0, system: 0, total: 4, withChoices: 0 }, status: 'complete', table: { label: 'incident', name: 'incident', sysId: 'a'.repeat(32) }, warnings: [] };

let client: Client;
let server: McpServer;
let dir: string;
const savedExportDir = process.env.NEX_EXPORT_DIR;
const text = (result: unknown) => ((result as { content: Array<{ text: string }> }).content[0].text);
const call = (args: Record<string, unknown>) => client.callTool({ name: 'export_records', arguments: { table: 'incident', ...args } });

beforeEach(async () => {
  jest.clearAllMocks();
  delete process.env.NEX_EXPORT_DIR;
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-export-records-')));
  retry.mockImplementation(async (_alias, operation) => operation({} as ServiceNowInstance));
  schemaRead.mockResolvedValue(incident);
  exportRecords.mockImplementation(async (_instance, options) => ({
    file: options.file, format: options.format ?? 'jsonl', written: 611, read: 611, pages: 1, repeated: 0, more: false, total: 611, bySysId: true,
    preview: [{ number: 'INC1' }, { number: 'INC2' }, { number: 'INC3' }],
  }));
  ({ client, server } = await createTestClientServer(sn => registerExportRecordsTool(sn)));
});
afterEach(async () => {
  await client.close();
  await server.close();
  fs.rmSync(dir, { force: true, recursive: true });
  if (savedExportDir === undefined) delete process.env.NEX_EXPORT_DIR;
  else process.env.NEX_EXPORT_DIR = savedExportDir;
});

describe('export_records', () => {
  it('is marked as writing a new local file, not as changing the instance', async () => {
    const [tool] = (await client.listTools()).tools;
    expect(tool.name).toBe('export_records');
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it('writes every page and returns only what was written: how many of how many, the file and the first three', async () => {
    const file = path.join(dir, 'incidents.jsonl');
    const result = await call({ query: 'active=true', fields: 'number,short_description', file });
    expect(result.isError).toBeFalsy();
    expect(exportRecords.mock.calls[0][1]).toMatchObject({ table: 'incident', query: 'active=true', fields: ['number', 'short_description'], file, format: 'jsonl', pageSize: 1000, append: false });
    expect(text(result)).toBe([
      `Wrote 611 records of 611 matching to ${file}`,
      'Format: JSON Lines. Pages read: 1. Fields: number, short_description.',
      'More: none. Every matching record this user may read is in the file.',
      'First 3:',
      '{"number":"INC1"}',
      '{"number":"INC2"}',
      '{"number":"INC3"}',
    ].join('\n'));
  });

  it('says how many it did not write when max_records stopped it, and how many the user may not read', async () => {
    exportRecords.mockResolvedValueOnce({ file: path.join(dir, 'a.csv'), format: 'csv', written: 100, read: 100, pages: 1, repeated: 0, more: true, total: 611, bySysId: true, preview: [] });
    expect(text(await call({ file: path.join(dir, 'a.csv'), max_records: 100 }))).toContain('More: 511 more match. Stopped at max_records 100. To have them all, export again to a new file without max_records.');
    exportRecords.mockResolvedValueOnce({ file: path.join(dir, 'b.jsonl'), format: 'jsonl', written: 600, read: 600, pages: 1, repeated: 0, more: false, total: 611, bySysId: true, preview: [] });
    expect(text(await call({ file: path.join(dir, 'b.jsonl') }))).toContain('11 counted by the instance were not returned: records this user may not read.');
  });

  it('names a resume that does not write the first records again, and offers append only where it works', async () => {
    const stopped = { written: 100, read: 100, pages: 1, repeated: 0, more: true, total: 611, bySysId: true, preview: [], next: { afterSysId: 'c'.repeat(32) } };
    exportRecords.mockResolvedValueOnce({ ...stopped, file: path.join(dir, 'a.jsonl'), format: 'jsonl' });
    const first = text(await call({ file: path.join(dir, 'a.jsonl'), max_records: 100 }));
    expect(first).toContain(`For the rest, call export_records again with after_sys_id ${'c'.repeat(32)} and another file.`);
    process.env.NEX_EXPORT_DIR = dir;
    exportRecords.mockResolvedValueOnce({ ...stopped, file: path.join(dir, 'b.jsonl'), format: 'jsonl' });
    expect(text(await call({ file: path.join(dir, 'b.jsonl'), max_records: 100 }))).toContain('and another file, or this file with append.');
    exportRecords.mockResolvedValueOnce({ ...stopped, file: path.join(dir, 'c.json'), format: 'json' });
    expect(text(await call({ file: path.join(dir, 'c.json'), max_records: 100 }))).toContain('and another file.');
    await call({ file: path.join(dir, 'd.jsonl'), after_sys_id: 'c'.repeat(32) });
    expect(exportRecords.mock.calls[3][1]).toMatchObject({ afterSysId: 'c'.repeat(32) });
  });

  it('reports a missing total before the failed page and preserves the starting cursor for inspection', async () => {
    const cursor = 'a'.repeat(32);
    exportRecords.mockRejectedValueOnce(new realCore.RecordPageError('No total. The file holds the 2 records read before that.'));
    const result = await call({ file: path.join(dir, 'partial.jsonl'), after_sys_id: cursor });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('holds the 2 records read before that. Export incomplete.');
    expect(text(result)).toContain(`offset 0 and after_sys_id ${cursor}`);
    expect(text(result)).toContain('Advance offset by limit');
    expect(exportRecords).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])('does not certify an uncounted export of %i rows even if core returns more false', async read => {
    const file = path.join(dir, 'unknown.jsonl');
    exportRecords.mockResolvedValueOnce({ file, format: 'jsonl', written: read, read, pages: 1, repeated: 0, more: false, bySysId: true, preview: [] });
    const output = text(await call({ file }));
    expect(output).toContain('More: unknown.');
    expect(output).toContain('query_table');
    expect(output).not.toMatch(/More: none|Every matching/);
  });

  it('is tried again on a stale connection only while nothing was written', async () => {
    // As withConnectionRetry does it: once more after a connection error.
    retry.mockImplementation(async (_alias, operation) => {
      try { return await operation({} as ServiceNowInstance); } catch { return operation({} as ServiceNowInstance); }
    });
    exportRecords.mockRejectedValueOnce(new Error('fetch failed'));
    expect((await call({ file: path.join(dir, 'fresh.jsonl'), validate: false })).isError).toBeFalsy();
    expect(exportRecords).toHaveBeenCalledTimes(2);
    // A page is in the file: a second run would write it twice.
    exportRecords.mockClear();
    exportRecords.mockImplementationOnce(async (_instance, options) => { fs.writeFileSync(options.file, '{"a":1}\n'); throw new Error('fetch failed; the file holds the 1 record read before that.'); });
    const result = await call({ file: path.join(dir, 'part.jsonl'), validate: false });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('holds the 1 record read before that');
    expect(exportRecords).toHaveBeenCalledTimes(1);
  });

  it('keeps a long record out of the preview', async () => {
    exportRecords.mockResolvedValueOnce({ file: path.join(dir, 'a.jsonl'), format: 'jsonl', written: 1, read: 1, pages: 1, repeated: 0, more: false, total: 1, bySysId: true, preview: [{ script: 'x'.repeat(5000) }] });
    const output = text(await call({ file: path.join(dir, 'a.jsonl') }));
    expect(output).toContain('... (5013 characters)');
    expect(output.length).toBeLessThan(1500);
  });

  it('refuses an unknown field before anything is written', async () => {
    const result = await call({ query: 'priorty=1', file: path.join(dir, 'x.jsonl') });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("unknown field 'priorty' on incident");
    expect(exportRecords).not.toHaveBeenCalled();
  });

  it.each([
    ['relative.jsonl', false, 'must be an absolute path ending in .jsonl, .json or .csv'],
    ['/abs/notes.txt', false, 'must be an absolute path ending in .jsonl, .json or .csv'],
    ['__dir__/missing/x.jsonl', false, 'The directory does not exist'],
    ['__dir__/x.json', true, 'A JSON array cannot be added to'],
    ['__dir__/x.jsonl', true, 'This server only writes new files'],
  ])('refuses %s (append %s) before anything is read', async (file, append, message) => {
    const result = await call({ file: file.replace('__dir__', dir), append });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(message);
    expect(retry).not.toHaveBeenCalled();
  });

  it('never overwrites a file, and adds to one only inside NEX_EXPORT_DIR', async () => {
    const file = path.join(dir, 'there.jsonl');
    fs.writeFileSync(file, '{"number":"INC0"}\n');
    expect(text(await call({ file }))).toContain('already exists, and is not overwritten');
    process.env.NEX_EXPORT_DIR = dir;
    const appended = await call({ file, append: true });
    expect(appended.isError).toBeFalsy();
    expect(exportRecords.mock.calls[0][1]).toMatchObject({ file, append: true });
    const outside = await call({ file: path.join(os.tmpdir(), 'elsewhere.jsonl') });
    expect(text(outside)).toContain("must be inside the server's export directory");
  });
});
