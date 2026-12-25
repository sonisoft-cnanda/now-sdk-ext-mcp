import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

// Whether more scoped applications exist. Core's listApplications returns no total and takes no offset.
const listApplications = jest.fn<(options: Record<string, unknown>) => Promise<unknown[]>>();
const realCore = await import('@sonisoft/now-sdk-ext-core');
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({ ...realCore, ScopeManager: jest.fn().mockImplementation(() => ({ listApplications })) }));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: async (_alias: unknown, operation: (instance: unknown) => Promise<unknown>) => operation({}) }));
const { registerListScopedAppsTool } = await import('../../../src/tools/scope.js');

let client: Client;
let server: McpServer;
const text = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0].text;
const rows = <T>(n: number, make: (index: number) => T): T[] => Array.from({ length: n }, (_unused, index) => make(index));
const id = (index: number): string => String(index).padStart(32, '0');
afterEach(async () => { await client.close(); await server.close(); });

const call = async (args: Record<string, unknown>) => text(await client.callTool({ name: 'list_scoped_apps', arguments: args }));
const app = (index: number) => ({ name: `App ${index}`, sys_id: id(index), scope: `x_app${index}`, version: '1.0', active: 'true' });

beforeEach(async () => {
  jest.clearAllMocks();
  ({ client, server } = await createTestClientServer(registerListScopedAppsTool));
});

describe('list_scoped_apps says whether more may exist', () => {
  it('a full page may have more', async () => {
    listApplications.mockResolvedValue(rows(3, app));
    expect(await call({ limit: 3 })).toMatch(/\nMore: more may match \(the result reached limit 3\)\. Narrow the query \(e\.g\. nameLIKE or scopeSTARTSWITH\) or raise limit \(max 200\)\.$/);
  });

  it('a short page, or none, says none', async () => {
    listApplications.mockResolvedValue(rows(2, app));
    expect(await call({ limit: 3 })).toMatch(/\nMore: none seen [^\n]*$/);
    listApplications.mockResolvedValue([]);
    expect(await call({})).toBe('No scoped applications found matching the criteria.\nMore: none seen (no count available; records this user may not read are left out unsaid).');
  });
});
