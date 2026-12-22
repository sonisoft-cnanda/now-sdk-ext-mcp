import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { EffectiveColumn, EffectiveSchemaOptions, EffectiveSchemaResult, ServiceNowInstance } from '@sonisoft/now-sdk-ext-core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

const read = jest.fn<(table: string, options?: EffectiveSchemaOptions) => Promise<EffectiveSchemaResult>>();
const retry = jest.fn<(alias: string | undefined, operation: (instance: ServiceNowInstance) => Promise<unknown>) => Promise<unknown>>();
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  EffectiveSchema: jest.fn().mockImplementation(() => ({ read })),
  isTableReadError: (value: unknown) => (value as { name?: string } | undefined)?.name === 'TableReadError',
}));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: retry }));
const { registerLookupColumnsTool } = await import('../../../src/tools/lookup-columns.js');

let client: Client;
let server: McpServer;
const text = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0].text;
const column = (name: string, label: string, definedOn: string, extra: Partial<EffectiveColumn> = {}): EffectiveColumn => ({
  active: true, definedOn, inherited: definedOn !== 'incident', label, mandatory: false, name, readOnly: false, system: false, type: 'string', ...extra,
});
const schema = (columns: EffectiveColumn[]): EffectiveSchemaResult => ({
  ancestors: [{ label: 'Task', name: 'task', sysId: 'b'.repeat(32) }], columns,
  counts: { byTable: [], mandatory: 0, reference: 0, system: 0, total: columns.length, withChoices: 0 },
  status: 'complete', table: { label: 'Incident', name: 'incident', sysId: 'a'.repeat(32) }, warnings: [],
});
const COLUMNS = [
  column('caller_id', 'Caller', 'incident', { mandatory: true, maxLength: 32, reference: 'sys_user', type: 'reference' }),
  column('incident_state', 'Incident state', 'incident', { choices: { allowsNone: false, count: 6, kind: 'dropdown', table: 'incident' }, type: 'integer' }),
  column('number', 'Number', 'task', { default: { dynamic: true, from: 'task', source: 'dictionary', value: 'javascript:getNextObjNumberPadded();' }, maxLength: 40, readOnly: true }),
  column('short_description', 'Short description', 'task', { choices: { count: 10, kind: 'suggestion', table: 'task' }, maxLength: 160 }),
  column('state', 'State', 'task', { default: { dynamic: false, from: 'task', source: 'dictionary', value: '1' }, type: 'integer' }),
];

beforeEach(async () => {
  jest.clearAllMocks();
  retry.mockImplementation(async (_alias, operation) => operation({} as ServiceNowInstance));
  read.mockResolvedValue(schema(COLUMNS));
  ({ client, server } = await createTestClientServer(registerLookupColumnsTool));
});
afterEach(async () => { await client.close(); await server.close(); });
const call = (args: Record<string, unknown>) => client.callTool({ name: 'lookup_columns', arguments: args });

describe('lookup_columns through MCP', () => {
  it('is registered read-only, requires only the table, and says it includes inherited columns', async () => {
    const tool = (await client.listTools()).tools.find(candidate => candidate.name === 'lookup_columns')!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.inputSchema.required).toEqual(['table']);
    expect(tool.description).toContain('Columns the table inherits are included');
  });

  it('finds a column the table inherits, and says which table defines it', async () => {
    // The reason this tool was rewritten: a search for "state" on incident found incident_state and not state.
    const output = text(await call({ table: 'incident', search_term: 'state', instance: 'dev' }));
    expect(retry.mock.calls[0][0]).toBe('dev');
    expect(read).toHaveBeenCalledWith('incident', { inlineChoices: 0 });
    expect(output).toContain('=== Columns for table: incident ===\nSearch: "state"\nFound: 2 column(s)');
    expect(output).toContain('1. incident_state (Incident state)\n   Type: integer\n   Mandatory: false | Read-only: false');
    expect(output).toContain('2. state (State)\n   Type: integer\n   Mandatory: false | Read-only: false\n   Defined on: task (inherited)\n   Default: 1');
  });

  it('matches the label as well as the name, ignoring case', async () => {
    const output = text(await call({ table: 'incident', search_term: 'CALLER' }));
    expect(output).toContain('Found: 1 column(s)');
    expect(output).toContain('1. caller_id (Caller)\n   Type: reference -> sys_user\n   Mandatory: true | Read-only: false\n   Max length: 32');
    expect(output).not.toContain('Defined on');
  });

  it('lists every column without a search term, up to the limit, and says when there are more', async () => {
    expect(text(await call({ table: 'incident' }))).toContain('Found: 5 column(s)\n');
    const limited = text(await call({ table: 'incident', limit: 2 }));
    expect(limited).toContain('Found: 5 column(s), showing the first 2\nMore: 3 more match. Narrow the query or raise limit.\n');
    expect(limited).toContain('2. incident_state');
    expect(limited).not.toContain('3. number');
  });

  it('does not present a computed default as a value, and points at explain_field for choices', async () => {
    const output = text(await call({ table: 'incident' }));
    expect(output).toContain('   Default: (computed when the record is created)');
    expect(output).not.toContain('getNextObjNumberPadded');
    expect(output).toContain('   Choices: 6; values with explain_field {table: "incident", field: "incident_state"}');
    expect(output).toContain('   Choices: 10 suggestions (any text allowed); values with explain_field {table: "incident", field: "short_description"}');
  });

  it('ends with the tip about element names', async () => {
    expect(text(await call({ table: 'incident' }))).toContain('Tip: Use column element names (left of parentheses)');
  });

  it('says what to try when nothing matches', async () => {
    const output = text(await call({ table: 'incident', search_term: 'zzz' }));
    expect(output).toContain('Found: 0 column(s)');
    expect(output).toContain('No columns matching "zzz" found on table "incident" or the tables it extends.');
    expect(output).toContain('discover_table_schema {table: "incident"}');
  });

  it('says so when the list is incomplete', async () => {
    read.mockResolvedValue({ ...schema(COLUMNS), status: 'partial', warnings: [{ code: 'truncated', message: 'More than 20000 columns.' }] });
    expect(text(await call({ table: 'incident' }))).toContain('INCOMPLETE: More than 20000 columns.');
  });

  it('rejects a table name that is not one before reaching the instance', async () => {
    const result = await call({ table: 'incident^ORactive=true' });
    expect(result.isError).toBe(true);
    expect(retry).not.toHaveBeenCalled();
  });

  it('names the tool that finds a table when the table does not exist', async () => {
    read.mockRejectedValue(Object.assign(new Error('Table nope was not found, or this user cannot read its definition.'), { name: 'TableReadError', warning: { code: 'not_found' } }));
    const result = await call({ table: 'nope' });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Error looking up columns: Table nope was not found, or this user cannot read its definition. Find the table name with lookup_table.');
  });

  it('reports any other failure as an error result', async () => {
    read.mockRejectedValue(new Error('socket hang up'));
    const result = await call({ table: 'incident' });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Error looking up columns: socket hang up');
  });
});

describe('lookup_columns says whether more match', () => {
  // Every column is read, so the total is always known: the cap is this tool's own, with no offset.
  it('names how many more when the matches are more than the limit', async () => {
    expect(text(await call({ table: 'incident', limit: 2 }))).toContain('More: 3 more match. Narrow the query or raise limit.');
    expect(text(await call({ table: 'incident', search_term: 'state', limit: 1 }))).toContain('Found: 2 column(s), showing the first 1\nMore: 1 more match.');
  });

  it('says none when every match is shown, including exactly limit of them', async () => {
    expect(text(await call({ table: 'incident' }))).toContain('Found: 5 column(s)\nMore: none.\n');
    expect(text(await call({ table: 'incident', limit: 5 }))).toContain('Found: 5 column(s)\nMore: none.\n');
    expect(text(await call({ table: 'incident', search_term: 'zzz' }))).toContain('Found: 0 column(s)\nMore: none.\n');
  });
});
