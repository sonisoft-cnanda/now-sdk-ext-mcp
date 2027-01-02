import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

const core = await import('@sonisoft/now-sdk-ext-core');
const explain = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const inspect = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const connect = jest.fn(async (_alias: string, op: (sn: object) => Promise<unknown>) => op({}));
const legacy = jest.fn(async () => ({ table: 'incident', unknown: [], displayConditions: [] }));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: connect }));
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  ...core,
  SchemaDiagnostics: class {
    explainColumn(...args: unknown[]) { return explain(...args); }
    inspectKeys(...args: unknown[]) { return inspect(...args); }
  },
  FieldBehavior: class { checkFields = legacy; },
}));
const { registerExplainFieldTool } = await import('../../../src/tools/schema.js');
const { registerCheckWriteFieldsTool } = await import('../../../src/tools/access.js');
let client: Client, server: McpServer;
beforeEach(async () => {
  jest.clearAllMocks();
  ({ client, server } = await createTestClientServer(s => { registerExplainFieldTool(s); registerCheckWriteFieldsTool(s); }));
});
afterEach(async () => { await client.close(); await server.close(); });
const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { instance: 'dev', table: 'incident', evidence: true, ...args } });
const field = () => call('explain_field', { field: 'state' });
const payload = () => call('check_write_fields', { fields: { state: 'secret-canary', password: 123, stte: { nested: 'secret-canary' } } });
const source = { coverage: 'complete', pages: 1, seen: 1, total: 1, stop: 'count', gaps: [], unavailableFields: [] };
const h = { id: 'h', relation: 'sys_db_object', seen: 2, coverage: 'complete' };
const d = { id: 'd', relation: 'sys_dictionary', ...source };
const scope = { table: 'incident', visibility: 'caller' };
const winner = { basis: 'derived', from: 'dr1', dependsOn: ['h', 'd'] };
const column = () => ({
  result: { origin: { ...winner, rule: 'furthest-active' }, selected: { ...winner, rule: 'nearest-active' }, settings: {
    mandatory: { basis: 'observed', from: 'or1', value: true }, readOnly: { basis: 'unknown', reason: 'flag-unknown' },
    reference: { basis: 'observed', from: 'dr1', value: null }, default: { basis: 'observed', from: 'dr1', value: 'configured' },
  } },
  evidence: { version: 1, kind: 'field', scope: { ...scope, field: 'state', includeInactive: false }, delivery: { state: 'full' },
    hierarchy: { names: ['incident', 'task'], root: 'task', edges: [{ child: 'incident', parent: 'task', parentRef: 't2', rowRef: 't2' }] },
    sources: [h, d, { id: 'o', relation: 'sys_dictionary_override', ...source, coverage: 'partial', gaps: ['field-unavailable'], unavailableFields: ['override_read_only'] }],
    definitions: [{ row: 'dr1', table: 'task', active: true }],
    overrides: [{ row: 'or1', table: 'incident', mandatory: true, readOnly: 'unknown', default: false }],
  },
});
const keys = () => ({
  result: { decisions: [{ field: 'state', membership: 'present', basis: 'observed', from: 'r1' },
    { field: 'stte', membership: 'unknown', basis: 'unknown', reason: 'unverified-inventory' }], omitted: { unsafe: 1, budget: 0 } },
  evidence: { version: 1, kind: 'keys', scope: { ...scope, tables: ['incident', 'task'] },
    delivery: { state: 'reduced', omitted: [{ section: 'decisions', reason: 'redaction', count: 1 }] },
    sources: [h, d], eligibleNames: 1, gaps: ['missing-sentinel'], decisions: [
      { field: 'state', dependsOn: ['h', 'd'], observations: [{ row: 'r1', owner: 'task', active: true }] },
      { field: 'stte', dependsOn: ['h', 'd'], observations: [], suggestions: { names: ['state'], matched: 1, bestCount: 1, uniqueness: 'unknown' } },
    ],
  },
});

it('advertises both modes and their limits in tools/list, including how to supply keys alone', async () => {
  const { tools } = await client.listTools();
  const { explain_field: fieldTool, check_write_fields: writeTool } = Object.fromEntries(tools.map(t => [t.name, t]));
  expect(fieldTool.description).toMatch(/By default.*choice values.*active ones in English/s);
  expect(fieldTool.description).toMatch(/evidence: true.*active definition, origin and setting sources visible to the caller.*unknowns and omissions/s);
  expect(fieldTool.description).toContain('excludes labels, choices, comments and default contents');
  expect(fieldTool.description).toContain('does not establish write access');
  expect(writeTool.description).toMatch(/By default.*unknown field names and display text in conditions.*does not validate all values or prove write access/);
  expect(writeTool.description).toMatch(/evidence: true.*caller-visible.*null placeholders.*No values or conditions are checked.*Unknown or omitted keys are unresolved/);
  expect(writeTool.inputSchema.properties?.fields).toMatchObject({
    description: expect.stringMatching(/Proposed values.*evidence: true.*null placeholders.*only keys/),
  });
});

it('returns only the projected column and reports unknown settings and source gaps', async () => {
  explain.mockResolvedValueOnce(column());
  const reply = await field();
  expect(reply.structuredContent).toEqual(column());
  expect(reply.content).toEqual([{ type: 'text', text: expect.stringMatching(/selected task.*mandatory true .*override on incident.*readOnly unknown.*partial/) }]);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(connect).toHaveBeenCalledWith('dev', expect.any(Function));
  expect(explain).toHaveBeenCalledTimes(1);
  expect(explain).toHaveBeenCalledWith('incident', 'state');
});

it.each(['nearer definition', 'tied definition', 'ignored override', 'unknown switch', 'tied override', 'origin override'])('rejects contradictory witnesses: %s', async defect => {
  const report = column();
  const e = report.evidence;
  if (defect.endsWith('definition')) {
    e.sources[1] = { ...d, seen: 2, total: 2 };
    e.definitions.push({ row: 'dr2', table: defect === 'nearer definition' ? 'incident' : 'task', active: true });
  }
  if (defect === 'ignored override') e.overrides[0].default = true;
  if (defect === 'unknown switch') Object.assign(e.overrides[0], { default: 'unknown' });
  if (defect === 'origin override') e.overrides[0].table = 'task';
  if (defect === 'tied override') {
    Object.assign(e.sources[2], { seen: 2, total: 2 });
    e.overrides.push({ ...e.overrides[0], row: 'or2' });
  }
  explain.mockResolvedValueOnce(report);
  const reply = await field();
  expect(reply.isError).toBe(true);
  expect(reply.structuredContent).toBeUndefined();
});

it('passes only keys once, preserves omissions and does not turn unknowns into a pass', async () => {
  inspect.mockResolvedValueOnce(keys());
  const reply = await payload();
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(inspect).toHaveBeenCalledWith('incident', ['state', 'password', 'stte']);
  expect(legacy).not.toHaveBeenCalled();
  expect(reply.structuredContent).toEqual(keys());
  expect(reply.content).toEqual([{ type: 'text', text: expect.stringMatching(/stte: unknown.*Incomplete.*values and conditions not checked.*omitted/) }]);
  expect(JSON.stringify(reply)).not.toMatch(/password|secret-canary|All fields exist/);
});

it('accounts for keys dropped by record parsing and transport-only redactions', async () => {
  for (const name of ['__proto__', 'private_key']) {
    inspect.mockResolvedValueOnce(keys());
    const reply = await call('check_write_fields', { fields: { state: null, stte: null, [name]: 'secret-canary' } });
    expect(reply.structuredContent).toEqual(keys());
    expect(JSON.stringify(reply)).not.toMatch(/secret-canary|__proto__|private_key/);
  }
});

it('keeps false text-only and rejects non-boolean opt-in before dispatch', async () => {
  expect(await call('check_write_fields', { fields: {}, evidence: false })).toEqual({ content: [{ type: 'text', text: 'All fields exist on incident.' }] });
  expect((await call('explain_field', { field: 'state', evidence: 'true' })).isError).toBe(true);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(legacy).toHaveBeenCalledTimes(1);
  expect(inspect).not.toHaveBeenCalled();
  expect(explain).not.toHaveBeenCalled();
});

it('withholds damaged or oversized reports, redactions and raw failures', async () => {
  const invalid = async (reply: Awaited<ReturnType<typeof call>>) => {
    expect(reply.isError).toBe(true);
    expect(reply.structuredContent).toBeUndefined();
    expect(JSON.stringify(reply)).not.toMatch(/secret-canary|password|All fields exist/);
  };
  for (const mutate of [
    r => r.evidence.version++, r => r.evidence.scope.table = 'task', r => r.evidence.scope.field = 'number',
    r => r.evidence.hierarchy.edges[0].rowRef = 't1', r => r.result.selected.from = 'dr2',
    r => r.evidence.definitions[0].active = false, r => r.evidence.overrides[0].mandatory = false,
    r => r.result.settings.default.value = 'password=secret-canary', r => Object.assign(r.evidence, { script: 'secret-canary' }),
    r => r.evidence.definitions.push(...Array(500).fill(r.evidence.definitions[0])),
  ] as Array<(r: ReturnType<typeof column>) => unknown>) {
    const report = column(); mutate(report); explain.mockResolvedValueOnce(report); await invalid(await field());
  }
  for (const mutate of [
    r => r.result.decisions[0].from = 'r2', r => r.evidence.decisions[0].observations[0].owner = 'problem',
    r => r.result.omitted.unsafe++, r => r.evidence.decisions[1].field = 'other', r => r.evidence.scope.tables.reverse(),
  ] as Array<(r: ReturnType<typeof keys>) => unknown>) {
    const report = keys(); mutate(report); inspect.mockResolvedValueOnce(report); await invalid(await payload());
  }
  inspect.mockRejectedValueOnce(new Error('secret-canary'));
  await invalid(await payload());
});
