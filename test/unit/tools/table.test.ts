import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { InstanceOverviewOptions, InstanceOverviewResult, ServiceNowInstance, TableProfileOptions, TableProfileResult } from '@sonisoft/now-sdk-ext-core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';
import { incidentProfile } from '../../helpers/table-profile.js';

const describeTable = jest.fn<(table: string, options: TableProfileOptions) => Promise<TableProfileResult>>();
const describeInstance = jest.fn<(options: InstanceOverviewOptions) => Promise<InstanceOverviewResult>>();
const checkRequirement = jest.fn<(requirement: { verbs: string[] }) => { allowed: boolean; decidingLayer: string }>();
const retry = jest.fn<(alias: string | undefined, operation: (instance: ServiceNowInstance) => Promise<unknown>) => Promise<unknown>>();
// The readers are replaced; the renderer is core's own, so the text asserted here is what a model reads.
const actual = await import('@sonisoft/now-sdk-ext-core');
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  checkRequirement,
  InstanceOverview: jest.fn().mockImplementation(() => ({ describe: describeInstance })),
  isTableReadError: (value: unknown) => (value as { name?: string } | undefined)?.name === 'TableReadError',
  PLAIN_WORDING: actual.PLAIN_WORDING,
  TABLE_PROFILE_TEXT_BYTES: actual.TABLE_PROFILE_TEXT_BYTES,
  TableProfile: jest.fn().mockImplementation(() => ({ describe: describeTable })),
  TableProfileText: actual.TableProfileText,
}));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: retry }));
const { registerDescribeInstanceTool, registerDescribeTableTool, TABLE_PARTS } = await import('../../../src/tools/table.js');

let client: Client;
let server: McpServer;
const text = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0].text;
const overview: InstanceOverviewResult = {
  application: { name: 'Global', scope: 'global', sysId: 'global' },
  customApplications: { count: 1, listed: [{ name: 'Acme', scope: 'x_acme_app', sysId: '2'.repeat(32), version: '1.0.0' }], truncated: false },
  instance: { alias: 'dev', url: 'https://dev.example.com' },
  status: 'complete',
  updateSet: { isDefault: true, name: 'Default', state: 'in progress', sysId: '3'.repeat(32) },
  user: { name: 'Pat Developer', roles: ['admin', 'itil'], sysId: '1'.repeat(32), userName: 'pat.dev' },
  version: { buildTag: 'glide-xanadu-patch4', family: 'Xanadu' },
  warnings: [],
};

beforeEach(async () => {
  jest.clearAllMocks();
  retry.mockImplementation(async (_alias, operation) => operation({} as ServiceNowInstance));
  describeTable.mockResolvedValue(incidentProfile());
  describeInstance.mockResolvedValue(overview);
  checkRequirement.mockImplementation(requirement => (requirement.verbs[0] === 'write' ? { allowed: false, decidingLayer: 'NEX_POLICY_DENY' } : { allowed: true, decidingLayer: 'default (changes permitted)' }));
  ({ client, server } = await createTestClientServer(sn => { registerDescribeTableTool(sn); registerDescribeInstanceTool(sn); }));
});
afterEach(async () => { await client.close(); await server.close(); });

describe('describe_table through MCP', () => {
  it('is registered read-only, and its description says to start with it and what it separates', async () => {
    const { tools } = await client.listTools();
    const tool = tools.find(candidate => candidate.name === 'describe_table')!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.description).toMatch(/^START HERE for anything about a table/);
    expect(tool.description).toContain('ON THE SERVER');
    expect(tool.description).toContain('ONLY IN A FORM');
    expect(tool.inputSchema.required).toEqual(['table']);
  });

  it('returns the brief as text: the index first, the lists, then the calls for more', async () => {
    const result = await client.callTool({ name: 'describe_table', arguments: { table: 'incident' } });
    const brief = text(result);
    expect(result.isError).toBeFalsy();
    expect(brief).toMatch(/^incident — Incident\n/);
    expect(brief.indexOf('WHAT EXISTS')).toBeLessThan(brief.indexOf('\nCOLUMNS'));
    expect(brief.indexOf('\nBUSINESS RULES')).toBeLessThan(brief.indexOf('\nMORE'));
    expect(describeTable).toHaveBeenCalledWith('incident', { includeInactive: false });
  });

  it('names tool calls, not CLI commands, wherever the brief points onward', async () => {
    const brief = text(await client.callTool({ name: 'describe_table', arguments: { table: 'incident', max_bytes: 4000 } }));
    expect(brief).toContain('List them with: describe_table {table: "incident", include_global: true}');
    expect(brief).toMatch(/NOT LISTED[\s\S]*describe_table \{table: "incident", show: \["[a-z_]+"\]\}/);
    expect(brief).toContain('discover_table_behavior {table: "incident", categories: ["business_rules"], details: ["scripts"]}');
    expect(brief).toContain('describe_table {table: "task"}');
    expect(brief).not.toMatch(/\bnex /);
  });

  it('carries the instance alias into the calls it names, so a follow-up lands on the same instance', async () => {
    const brief = text(await client.callTool({ name: 'describe_table', arguments: { table: 'incident', instance: 'dev' } }));
    expect(retry.mock.calls[0][0]).toBe('dev');
    expect(brief).toContain('describe_table {table: "task", instance: "dev"}');
  });

  it('keeps the structured part small: the table, the index and what to call next, not every item', async () => {
    const result = await client.callTool({ name: 'describe_table', arguments: { table: 'incident' } });
    const structured = result.structuredContent as Record<string, unknown>;
    expect(Object.keys(structured).sort()).toEqual(['facets', 'next', 'records', 'status', 'table', 'warnings']);
    expect((structured.facets as unknown[]).length).toBe(incidentProfile().facets.length);
    expect((structured.next as Array<{ command: string }>).map(entry => entry.command)).toContain('describe_table {table: "task"}');
  });

  it('show returns the named parts in full and asks core for those only', async () => {
    const brief = text(await client.callTool({ name: 'describe_table', arguments: { table: 'incident', show: ['acls', 'acls', 'business_rules'] } }));
    expect(describeTable).toHaveBeenCalledWith('incident', { facets: ['acls', 'business_rules'], includeInactive: false });
    expect(brief).toContain('\nACCESS CONTROLS');
    expect(brief).not.toContain('\nCOLUMNS\n');
  });

  it('passes include_global, include_inactive and view through; brief gives the counts only', async () => {
    const brief = text(await client.callTool({ name: 'describe_table', arguments: { table: 'incident', include_global: true, include_inactive: true, view: 'ess', brief: true } }));
    expect(describeTable).toHaveBeenCalledWith('incident', { includeGlobal: true, includeInactive: true, view: 'ess' });
    expect(brief).toContain('WHAT EXISTS');
    expect(brief).not.toContain('\nCOLUMNS\n');
  });

  it('rejects a table name that is not one, an unknown part and a bad view before reaching the instance', async () => {
    for (const args of [{ table: 'incident^ORactive=true' }, { table: 'incident', show: ['rules'] }, { table: 'incident', view: 'a b' }, { table: 'incident', show: [] }]) {
      const result = await client.callTool({ name: 'describe_table', arguments: args });
      expect(result.isError).toBe(true);
    }
    expect(retry).not.toHaveBeenCalled();
  });

  it('accepts every part the brief names', () => {
    expect([...TABLE_PARTS].sort()).toEqual(incidentProfile().facets.map(facet => facet.id).sort());
  });

  it('says how to find the table when it does not exist', async () => {
    describeTable.mockRejectedValue(Object.assign(new Error('Table nope was not found, or this user cannot read its definition.'), { name: 'TableReadError', warning: { code: 'not_found', message: 'x' } }));
    const result = await client.callTool({ name: 'describe_table', arguments: { table: 'nope', instance: 'dev' } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^Table not found: Table nope was not found/);
    expect(text(result)).toContain('lookup_table {search_term: "<text>", instance: "dev"}');
  });

  it('reports any other failure as an error result, not an exception', async () => {
    describeTable.mockRejectedValue(new Error('socket hang up'));
    const result = await client.callTool({ name: 'describe_table', arguments: { table: 'incident' } });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Describing the table failed: socket hang up');
  });
});

describe('describe_instance through MCP', () => {
  it('is registered read-only and takes no required input', async () => {
    const tool = (await client.listTools()).tools.find(candidate => candidate.name === 'describe_instance')!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.description).toMatch(/^START HERE on an instance/);
    expect(tool.inputSchema.required ?? []).toEqual([]);
  });

  it('says where the session is, what it works in and what the server may do', async () => {
    const result = await client.callTool({ name: 'describe_instance', arguments: { instance: 'dev' } });
    const output = text(result);
    expect(retry.mock.calls[0][0]).toBe('dev');
    expect(describeInstance).toHaveBeenCalledWith({ applications: 25 });
    expect(output).toMatch(/^dev — https:\/\/dev\.example\.com\n/);
    expect(output).toMatch(/Signed in +pat\.dev \(Pat Developer\)/);
    expect(output).toMatch(/Roles +2, including admin: admin, itil/);
    expect(output).toMatch(/Application +Global \(global\)/);
    expect(output).toContain('This is a Default update set');
    expect(output).toMatch(/write +no {4}refused by NEX_POLICY_DENY; this is set in the server's environment and a tool call cannot change it/);
    expect(output).toMatch(/execute +yes/);
    expect(output).toContain('x_acme_app   Acme   1.0.0');
    expect(output).toContain('describe_table {table: "<table>"}');
  });

  it('returns the overview and what is permitted as structured content', async () => {
    const result = await client.callTool({ name: 'describe_instance', arguments: { applications: 0 } });
    expect(describeInstance).toHaveBeenCalledWith({ applications: 0 });
    expect(result.structuredContent).toMatchObject({
      application: { scope: 'global' }, user: { userName: 'pat.dev' },
      permitted: { write: { allowed: false, decidedBy: 'NEX_POLICY_DENY' }, execute: { allowed: true } },
    });
  });

  it('lists what could not be read, and says "could not be read" where the value would be', async () => {
    describeInstance.mockResolvedValue({ ...overview, application: undefined, updateSet: undefined, status: 'partial', warnings: [{ code: 'request_failed', message: 'Could not read the current application and update set: HTTP 500' }] });
    const output = text(await client.callTool({ name: 'describe_instance', arguments: {} }));
    expect(output).toMatch(/Application +could not be read/);
    expect(output).toContain('INCOMPLETE (1 part(s) could not be read; what is shown above is still right)\n  Could not read the current application and update set: HTTP 500');
  });

  it('never returns a credential: only the alias and the URL', async () => {
    const result = await client.callTool({ name: 'describe_instance', arguments: {} });
    expect(JSON.stringify(result)).not.toMatch(/password|token|secret/i);
  });

  it('reports a failure as an error result that names the tool for aliases', async () => {
    describeInstance.mockRejectedValue(new Error('No credential for alias "nope".'));
    const result = await client.callTool({ name: 'describe_instance', arguments: { instance: 'nope' } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Use get_auth_status to see the configured aliases.');
  });
});
