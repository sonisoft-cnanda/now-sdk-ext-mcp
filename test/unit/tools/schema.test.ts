import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { EffectiveSchemaOptions, EffectiveSchemaResult, ServiceNowInstance } from '@sonisoft/now-sdk-ext-core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

const read = jest.fn<(table: string, options?: EffectiveSchemaOptions) => Promise<EffectiveSchemaResult>>();
const discoverTableSchema = jest.fn<(table: string, options: Record<string, unknown>) => Promise<Record<string, unknown>>>();
const explainField = jest.fn<(table: string, field: string) => Promise<Record<string, unknown>>>();
const retry = jest.fn<(alias: string | undefined, operation: (instance: ServiceNowInstance) => Promise<unknown>) => Promise<unknown>>();
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  EffectiveSchema: jest.fn().mockImplementation(() => ({ read })),
  isPolicyRefusal: () => false,
  isTableReadError: (value: unknown) => (value as { name?: string } | undefined)?.name === 'TableReadError',
  SchemaDiscovery: jest.fn().mockImplementation(() => ({ discoverTableSchema, explainField })),
}));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: retry }));
const { registerDiscoverTableSchemaTool, registerExplainFieldTool } = await import('../../../src/tools/schema.js');
const { toSchemaDocument } = await import('../../../src/common/effective-schema.js');

let client: Client;
let server: McpServer;
const text = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0].text;
const schema = (): EffectiveSchemaResult => ({
  ancestors: [{ label: 'Task', name: 'task', sysId: 'b'.repeat(32) }],
  columns: [
    { active: true, definedOn: 'incident', inherited: false, label: 'Caller', mandatory: true, maxLength: 32, name: 'caller_id', readOnly: false, reference: 'sys_user', system: false, type: 'reference' },
    { active: true, choices: { allowsNone: true, count: 2, kind: 'dropdown', table: 'incident', values: [{ label: 'New', value: '1' }, { label: 'Resolved', value: '6' }] },
      default: { dynamic: false, from: 'task', source: 'dictionary', value: '1' }, definedOn: 'task', inherited: true, label: 'State', mandatory: false, maxLength: 40, name: 'state', readOnly: false, system: false, type: 'integer' },
    { active: true, default: { dynamic: true, from: 'task', source: 'dictionary', value: 'javascript:getNextObjNumberPadded();' }, definedOn: 'task', inherited: true, label: 'Number', mandatory: false, maxLength: 40, name: 'number', readOnly: true, system: false, type: 'string' },
    { active: true, choices: { count: 3, kind: 'suggestion', table: 'task' }, definedOn: 'task', inherited: true, label: 'Short description', mandatory: false, maxLength: 160, name: 'short_description', readOnly: false, system: false, type: 'string' },
  ],
  counts: { byTable: [{ count: 1, inherited: false, table: 'incident' }, { count: 3, inherited: true, table: 'task' }], mandatory: 1, reference: 1, system: 0, total: 4, withChoices: 2 },
  status: 'complete',
  table: { label: 'Incident', name: 'incident', sysId: 'a'.repeat(32) },
  warnings: [],
});

beforeEach(async () => {
  jest.clearAllMocks();
  retry.mockImplementation(async (_alias, operation) => operation({} as ServiceNowInstance));
  read.mockResolvedValue(schema());
  discoverTableSchema.mockResolvedValue({ businessRules: [{ active: true, name: 'incident query', sys_id: 'c'.repeat(32), when: 'before' }] });
  explainField.mockResolvedValue({ comments: 'The state of the task.' });
  ({ client, server } = await createTestClientServer(sn => { registerDiscoverTableSchemaTool(sn); registerExplainFieldTool(sn); }));
});
afterEach(async () => { await client.close(); await server.close(); });

describe('discover_table_schema through MCP', () => {
  it('lists the columns a record has, inherited ones included, and says where they come from', async () => {
    const output = text(await client.callTool({ name: 'discover_table_schema', arguments: { table: 'incident', instance: 'dev' } }));
    expect(retry.mock.calls[0][0]).toBe('dev');
    expect(read).toHaveBeenCalledWith('incident', { ownOnly: false });
    expect(output).toContain('Parent Class: task');
    expect(output).toContain('Fields: 4 (1 defined on incident, 3 inherited from task)');
    expect(output).toContain('  caller_id  [Caller]  reference  -> sys_user · mandatory');
    expect(output).toContain('  state  [State]  integer  default 1 · choices: 1 New, 6 Resolved · from task');
  });

  it('keeps the default text-only schema, including computed defaults and suggestions', async () => {
    const result = await client.callTool({ name: 'discover_table_schema', arguments: { table: 'incident' } });
    expect(result).toEqual({ content: [{ type: 'text', text: [
      '=== Table Schema ===',
      'Table: incident',
      'Label: Incident',
      'Parent Class: task',
      'Fields: 4 (1 defined on incident, 3 inherited from task)',
      '',
      '=== Fields ===',
      '  caller_id  [Caller]  reference  -> sys_user · mandatory',
      '  state  [State]  integer  default 1 · choices: 1 New, 6 Resolved · from task',
      '  number  [Number]  string(40)  read-only · default (computed) · from task',
      '  short_description  [Short description]  string(160)  suggestions (any text allowed): 3, use explain_field · from task',
      '',
      '=== 4 field(s) discovered ===',
    ].join('\n') }] });
  });

  it('does not call the older reader unless an optional section is asked for', async () => {
    await client.callTool({ name: 'discover_table_schema', arguments: { table: 'incident' } });
    expect(discoverTableSchema).not.toHaveBeenCalled();
    const output = text(await client.callTool({ name: 'discover_table_schema', arguments: { table: 'incident', include_business_rules: true } }));
    expect(discoverTableSchema).toHaveBeenCalledWith('incident', expect.objectContaining({ includeBusinessRules: true, includeChoiceTables: false }));
    expect(output).toContain('=== Business Rules ===\n  incident query [when: before, active]');
  });

  it('own_only leaves the inherited columns to core to drop', async () => {
    await client.callTool({ name: 'discover_table_schema', arguments: { table: 'incident', own_only: true } });
    expect(read).toHaveBeenCalledWith('incident', { ownOnly: true });
  });

  it('says so when the list is incomplete', async () => {
    read.mockResolvedValue({ ...schema(), status: 'partial', warnings: [{ code: 'permission_denied', message: 'Reading sys_choice failed (HTTP 403).' }] });
    expect(text(await client.callTool({ name: 'discover_table_schema', arguments: { table: 'incident' } }))).toContain('INCOMPLETE: Reading sys_choice failed (HTTP 403).');
  });

  it('reports a table that cannot be read as an error result', async () => {
    read.mockRejectedValue(new Error('Table nope was not found, or this user cannot read its definition.'));
    const result = await client.callTool({ name: 'discover_table_schema', arguments: { table: 'nope' } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Table nope was not found');
  });

  it('describes itself as including inherited columns, and points at describe_table for the rest', async () => {
    const tool = (await client.listTools()).tools.find(candidate => candidate.name === 'discover_table_schema')!;
    expect(tool.description).toContain('inherits');
    expect(tool.description).toContain('describe_table');
  });
});

describe('explain_field through MCP', () => {
  it('finds a column the table inherits, with the table\'s own choice list', async () => {
    const result = await client.callTool({ name: 'explain_field', arguments: { table: 'incident', field: 'state' } });
    expect(read).toHaveBeenCalledWith('incident', { inlineChoices: 5000 });
    expect(explainField).toHaveBeenCalledWith('task', 'state');
    expect(result).toEqual({ content: [{ type: 'text', text: [
      '=== Field Explanation ===',
      'Field: state',
      'Table: incident',
      'Defined On: task (inherited)',
      'Label: State',
      'Type: integer',
      'Max Length: 40',
      'Mandatory: false',
      'Read Only: false',
      'Default: 1',
      'Comments: The state of the task.',
      "Choice list: incident's own.",
      '',
      '=== Available Choices ===',
      '  1 = New',
      '  6 = Resolved',
      '',
      '=== 2 choice(s) ===',
    ].join('\n') }] });
  });

  it('still answers when the comments cannot be read', async () => {
    explainField.mockRejectedValue(new Error('HTTP 403'));
    const result = await client.callTool({ name: 'explain_field', arguments: { table: 'incident', field: 'caller_id' } });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain('Reference Table: sys_user');
    expect(text(result)).not.toContain('Defined On');
  });

  it('says what could not be read, and how to read a choice list too long to print', async () => {
    const partial = schema();
    partial.columns[1].choices = { allowsNone: true, count: 5001, kind: 'dropdown', table: 'incident' };
    partial.warnings = [{ code: 'request_failed', message: 'sys_dictionary_override could not be read.', sourceTable: 'sys_dictionary_override' }];
    read.mockResolvedValue(partial);
    explainField.mockRejectedValue(new Error('HTTP 403'));
    const output = text(await client.callTool({ name: 'explain_field', arguments: { table: 'incident', field: 'state' } }));
    expect(output).toContain('Incomplete: sys_dictionary_override could not be read.');
    expect(output).toContain('Incomplete: The comments and the help text of the column could not be read.');
    expect(output).toContain('Choices: 5001, too many to list here. Read them with query_table {table: "sys_choice", query: "name=incident^element=state^inactive!=true"');
  });

  it('does not say that a column is absent when the dictionary was not read to the end', async () => {
    read.mockResolvedValue({ ...schema(), warnings: [{ code: 'truncated', message: 'The column list is incomplete.', sourceTable: 'sys_dictionary' }] });
    const result = await client.callTool({ name: 'explain_field', arguments: { table: 'incident', field: 'u_far' } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('that could be read, but not all of them could: The column list is incomplete.');
  });

  it('names similar columns and the tool that lists them when the column does not exist', async () => {
    const result = await client.callTool({ name: 'explain_field', arguments: { table: 'incident', field: 'stat' } });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Table incident has no column "stat", on itself or on the tables it extends. Similar: state. List its columns with discover_table_schema {table: "incident"}.');
    expect(explainField).not.toHaveBeenCalled();
  });
});

describe('toSchemaDocument', () => {
  it('keeps the keys the schema tools and resource always returned, and names the parent table', () => {
    const document = toSchemaDocument(schema());
    expect(document).toMatchObject({ table: 'incident', label: 'Incident', superClass: 'task' });
    expect(document.fields[0]).toMatchObject({ name: 'caller_id', label: 'Caller', internalType: 'reference', maxLength: 32, mandatory: true, readOnly: false, referenceTable: 'sys_user', definedOn: 'incident', inherited: false });
    expect(document.fields[2].defaultValue).toBeUndefined();
    expect(document.fields[1].defaultValue).toBe('1');
  });
});

describe('a table that is not found', () => {
  it('points both schema tools at lookup_table: the usual cause is a label where the name belongs', async () => {
    read.mockRejectedValue(Object.assign(new Error('x'), { name: 'TableReadError', message: 'Table Configuration Item was not found, or this user cannot read its definition.',
      warning: { code: 'not_found', message: 'Table Configuration Item was not found, or this user cannot read its definition.', sourceTable: 'sys_db_object' } }));
    for (const [name, args] of [['discover_table_schema', { table: 'Configuration Item' }], ['explain_field', { table: 'Configuration Item', field: 'name' }]] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect((result.content as Array<{ text: string }>)[0].text).toContain("was not found, or this user cannot read its definition. Find the table's name with lookup_table");
    }
  });
});

