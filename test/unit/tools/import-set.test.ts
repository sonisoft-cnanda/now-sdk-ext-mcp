import { afterAll, beforeEach, expect, it, jest } from '@jest/globals';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

const realCore = await import('@sonisoft/now-sdk-ext-core');
const read = jest.fn<(...args: unknown[]) => Promise<unknown>>();
class ImportSetManager {
  listMaps(...args: unknown[]) { return read('maps', ...args); }
  listRuns(...args: unknown[]) { return read('runs', ...args); }
  readImportSet(...args: unknown[]) { return read('set', ...args); }
  checkRows(...args: unknown[]) { return read('check', ...args); }
}
const connect = jest.fn(async (_alias: string | undefined, operation: (sn: unknown) => Promise<unknown>) => operation({}));
const connection = await import('../../../src/common/connection.js');
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({ ...realCore, ImportSetManager }));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ ...connection, withConnectionRetry: connect }));
const { TOOL_REGISTRY } = await import('../../../src/tools/registry.js');
const { resolveToolPackage } = await import('../../../src/common/tool-packages.js');
const { guardServer, initPolicy } = await import('../../../src/common/guard.js');
const names = ['list_transform_maps', 'list_import_runs', 'get_import_set', 'check_import_rows'];
const previous = process.env.NEX_POLICY_DENY;
process.env.NEX_POLICY_DENY = 'all';
initPolicy();
const { client, server } = await createTestClientServer(server => {
  const guarded = guardServer(server);
  for (const name of names) TOOL_REGISTRY[name](guarded);
});
afterAll(async () => {
  if (previous === undefined) delete process.env.NEX_POLICY_DENY;
  else process.env.NEX_POLICY_DENY = previous;
  await client.close();
  await server.close();
});
beforeEach(() => jest.clearAllMocks());
const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
const ref = { sys_id: 'a'.repeat(32), name: 'Users', target_table: 'sys_user' };

it('advertises read-only input and output schemas in inspection packages', async () => {
  for (const pack of ['full', 'readonly', 'admin', 'developer']) {
    expect(resolveToolPackage(pack).tools).toEqual(expect.arrayContaining(names));
  }
  const { tools } = await client.listTools();
  expect(tools).toHaveLength(4);
  for (const tool of tools) {
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.inputSchema.properties).toHaveProperty('instance');
    expect(tool.outputSchema?.type).toBe('object');
  }
  expect(connect).not.toHaveBeenCalled();
});

it('uses the alias and excludes script bodies from both representations', async () => {
  read.mockResolvedValueOnce({ matchedBy: 'source_table', maps: [{ ...ref, source_table: 'u_users', active: 'true',
    order: '10', run_script: 'true', script: 'PRIVATE', entries: [],
    scripts: [{ sys_id: 's', map: ref.sys_id, when: 'onBefore', order: '1', active: 'true', script: 'PRIVATE' }] }] });
  const result = await call('list_transform_maps', { instance: 'synthetic', target: 'u_users', includeScripts: true });
  expect(connect).toHaveBeenCalledWith('synthetic', expect.any(Function));
  expect(read).toHaveBeenCalledWith('maps', 'u_users', { includeScripts: false });
  expect(result.structuredContent).toMatchObject({ maps: [{ scripts: [{ when: 'onBefore' }] }] });
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
});

it('disables run error details and strips extra source fields', async () => {
  read.mockResolvedValueOnce({ target: { type: 'data_source', sys_id: 's', name: 'Users' },
    source: { sys_id: 's', name: 'Users', type: 'File', format: 'CSV', password: 'PRIVATE' },
    runs: [], hasMore: false, errorRows: { message: 'PRIVATE' } });
  const result = await call('list_import_runs', { target: 'Users' });
  expect(connect).toHaveBeenCalledWith(undefined, expect.any(Function));
  expect(read).toHaveBeenCalledWith('runs', 'Users', { limit: 10, errorLimit: 0 });
  expect(result.structuredContent).toMatchObject({ runs: [], hasMore: false });
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
});

it('returns only set metadata and bounded status records', async () => {
  read.mockResolvedValueOnce({ set: { sys_id: 'i', number: 'ISET1', table_name: 'u_users', state: 'loaded', mode: 'async', data_source: '', sys_created_on: '' },
    rows: [{ sys_id: 'r', sys_import_row: '1', sys_import_state: 'error', sys_target_sys_id: '', sys_target_table: '',
      sys_transform_map: '', import_set_run: '', sys_row_error: '', u_name: 'PRIVATE' }], hasMore: true });
  const result = await call('get_import_set', { numberOrSysId: 'ISET1', rowLimit: 1 });
  expect(read).toHaveBeenCalledWith('set', 'ISET1', 1);
  expect(result.structuredContent).toMatchObject({ rows: [{ sys_import_state: 'error' }], hasMore: true });
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
});

it('returns header resolution, not input values or exception text', async () => {
  const args = { table: 'u_users', rows: [{ Name: 'PRIVATE' }] };
  const expected = { maps: [ref], mapping: { Name: 'u_name' } };
  read.mockResolvedValueOnce({ ...expected, rows: args.rows }).mockRejectedValueOnce(new Error('PRIVATE'));
  const result = await call('check_import_rows', args);
  expect(read).toHaveBeenCalledWith('check', args.table, args.rows);
  expect(result.structuredContent).toEqual(expected);
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
  const failure = await call('check_import_rows', args);
  expect(failure.isError).toBe(true);
  expect(JSON.stringify(failure)).not.toContain('PRIVATE');
});

it.each([
  ['list_transform_maps', { target: 'u_users^ORactive=true' }],
  ['list_import_runs', { target: 'Users', limit: 101 }],
  ['get_import_set', { numberOrSysId: 'not-a-set' }],
  ['check_import_rows', { table: 'u_users', rows: [{ Name: {} }] }],
  ['check_import_rows', { table: 'u_users', rows: [{ constructor: null }] }],
] as const)('rejects invalid %s before connecting', async (name, args) => {
  expect((await call(name, args)).isError).toBe(true);
  expect(connect).not.toHaveBeenCalled();
});

it('gates missing core methods before auth', async () => {
  const method = ImportSetManager.prototype.readImportSet;
  Reflect.deleteProperty(ImportSetManager.prototype, 'readImportSet');
  try {
    const result = await call('get_import_set', { numberOrSysId: 'ISET1' });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('compatible core');
    expect(connect).not.toHaveBeenCalled();
  } finally {
    ImportSetManager.prototype.readImportSet = method;
  }
});
