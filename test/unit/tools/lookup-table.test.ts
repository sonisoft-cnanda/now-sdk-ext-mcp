import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { ServiceNowInstance, TableSearchOptions, TableSearchResult } from '@sonisoft/now-sdk-ext-core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

const search = jest.fn<(term: string, options?: TableSearchOptions) => Promise<TableSearchResult>>();
const retry = jest.fn<(alias: string | undefined, operation: (instance: ServiceNowInstance) => Promise<unknown>) => Promise<unknown>>();
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  TableHierarchy: jest.fn().mockImplementation(() => ({ search })),
  isTableReadError: (value: unknown) => (value as { name?: string } | undefined)?.name === 'TableReadError',
}));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: retry }));
const { registerLookupTableTool } = await import('../../../src/tools/lookup-table.js');

let client: Client;
let server: McpServer;
const text = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0].text;
const call = (args: Record<string, unknown>) => client.callTool({ name: 'lookup_table', arguments: args });
const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const found: TableSearchResult = {
  term: 'incident', total: 2, truncated: false,
  tables: [
    { name: 'incident', label: 'Incident', sysId: A, extends: { name: 'task', label: 'Task' }, scope: 'global', extendable: true, numberPrefix: 'INC', matched: 'both' },
    { name: 'incident_alert', label: 'Incident Alert', sysId: B, extendable: false, matched: 'both' },
  ],
};

beforeEach(async () => {
  jest.clearAllMocks();
  retry.mockImplementation(async (_alias, operation) => operation({} as ServiceNowInstance));
  search.mockResolvedValue(found);
  ({ client, server } = await createTestClientServer(registerLookupTableTool));
});
afterEach(async () => { await client.close(); await server.close(); });

describe('lookup_table through MCP', () => {
  it('is registered read-only and requires only the search term', async () => {
    const tool = (await client.listTools()).tools.find(candidate => candidate.name === 'lookup_table')!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.inputSchema.required).toEqual(['search_term']);
    expect(Object.keys(tool.inputSchema.properties ?? {}).sort()).toEqual(['instance', 'limit', 'search_term']);
    expect(tool.description).toContain('The best matches come first');
  });

  it('uses core\'s table search, which the CLI uses too, with the alias and the limit', async () => {
    await call({ search_term: 'incident', instance: 'dev', limit: 10 });
    expect(retry.mock.calls[0][0]).toBe('dev');
    expect(search).toHaveBeenCalledWith('incident', { limit: 10 });
    await call({ search_term: 'incident' });
    expect(search).toHaveBeenLastCalledWith('incident', { limit: 25 });
  });

  it('prints each table with the parent by name, where the label alone used to be printed', async () => {
    expect(text(await call({ search_term: 'incident' }))).toBe([
      '=== Table Search Results ===',
      'Search: "incident"',
      'Found: 2 table(s)',
      'More: none.',
      '',
      '1. incident (Incident)',
      `   sys_id: ${A}`,
      '   Extends: task (Task)',
      '   Extendable: true',
      '   Number prefix: INC',
      '   Scope: global',
      '',
      '2. incident_alert (Incident Alert)',
      `   sys_id: ${B}`,
      '   Extendable: false',
      '',
      'Tip: Use the table name (not label) with query_table or in GlideRecord scripts. Use describe_table for everything configured on a table, or lookup_columns for its columns.',
    ].join('\n'));
  });

  it('says how many there are when not all are shown', async () => {
    search.mockResolvedValue({ ...found, total: 40 });
    expect(text(await call({ search_term: 'incident' }))).toContain('Found: 40 table(s), the 2 nearest shown');
    search.mockResolvedValue({ ...found, total: 500, truncated: true });
    expect(text(await call({ search_term: 'incident' }))).toContain('Found: more than 500 table(s), the 2 nearest shown');
  });

  it('reports no match as a result, not an error', async () => {
    search.mockResolvedValue({ term: 'zzz', tables: [], total: 0, truncated: false });
    const result = await call({ search_term: 'zzz' });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain('Found: 0 table(s)');
    expect(text(result)).toContain('No tables found matching your search.');
  });

  it('reports a failed read, a refused term and a failed connection as errors', async () => {
    search.mockRejectedValue(Object.assign(new Error('x'), { name: 'TableReadError', warning: { code: 'permission_denied', message: 'sys_db_object could not be read: HTTP 403.' } }));
    const denied = await call({ search_term: 'incident' });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toBe('Error looking up tables: sys_db_object could not be read: HTTP 403.');
    search.mockRejectedValue(new Error('A table search needs a term of 1 to 80 characters, without ^ or a line break.'));
    expect(text(await call({ search_term: 'a^b' }))).toContain('A table search needs a term of 1 to 80 characters');
    retry.mockRejectedValue(new Error('No credentials found for alias "nope"'));
    const failed = await call({ search_term: 'incident', instance: 'nope' });
    expect(failed.isError).toBe(true);
    expect(text(failed)).toBe('Error looking up tables: No credentials found for alias "nope"');
  });
});

describe('lookup_table says whether more match', () => {
  // Core counts the matches (up to the 500 it reads) and takes no offset.
  it('names how many more when the total is larger than the page', async () => {
    search.mockResolvedValue({ ...found, total: 40 });
    expect(text(await call({ search_term: 'incident' }))).toContain('Found: 40 table(s), the 2 nearest shown\nMore: 38 more match. Narrow the query or raise limit.\n');
  });

  it('says the count is a lower bound when core stopped counting', async () => {
    search.mockResolvedValue({ ...found, total: 500, truncated: true });
    expect(text(await call({ search_term: 'incident' }))).toContain('More: at least 498 more match. Narrow the query or raise limit.');
  });

  it('says none when every match is shown, and when there is none', async () => {
    expect(text(await call({ search_term: 'incident', limit: 2 }))).toContain('Found: 2 table(s)\nMore: none.\n');
    search.mockResolvedValue({ term: 'zzz', tables: [], total: 0, truncated: false });
    expect(text(await call({ search_term: 'zzz' }))).toContain('Found: 0 table(s)\nMore: none.\n');
  });
});
