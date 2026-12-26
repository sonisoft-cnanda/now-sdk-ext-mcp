import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

// Whether more tables or plugins exist. Core's InstanceDiscovery readers take an offset but return no total, so only a
// full page says more may exist, with the offset for the next one.
const listTables = jest.fn<(options: Record<string, unknown>) => Promise<unknown[]>>();
const listPlugins = jest.fn<(options: Record<string, unknown>) => Promise<unknown[]>>();
const realCore = await import('@sonisoft/now-sdk-ext-core');
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({ ...realCore, InstanceDiscovery: jest.fn().mockImplementation(() => ({ listTables, listPlugins })) }));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: async (_alias: unknown, operation: (instance: unknown) => Promise<unknown>) => operation({}) }));
const { registerListInstanceTablesTool, registerListPluginsTool } = await import('../../../src/tools/discovery.js');

let client: Client;
let server: McpServer;
const text = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0].text;
const rows = <T>(n: number, make: (index: number) => T): T[] => Array.from({ length: n }, (_unused, index) => make(index));
const id = (index: number): string => String(index).padStart(32, '0');
afterEach(async () => { await client.close(); await server.close(); });

const call = async (name: string, args: Record<string, unknown>) => text(await client.callTool({ name, arguments: args }));
const table = (index: number) => ({ name: `u_t${index}`, label: `T ${index}` });
const plugin = (index: number) => ({ id: `com.x${index}`, name: `X ${index}`, active: 'active' });

beforeEach(async () => {
  jest.clearAllMocks();
  ({ client, server } = await createTestClientServer(server => { registerListInstanceTablesTool(server); registerListPluginsTool(server); }));
});

describe('list_instance_tables says whether more may exist', () => {
  it('a full page may have more, and names the next offset', async () => {
    listTables.mockResolvedValue(rows(5, table));
    expect(await call('list_instance_tables', { limit: 5, offset: 10 })).toMatch(/=== 5 table\(s\) returned ===\nMore: more may match \(the result reached limit 5\)\. Call list_instance_tables again with the same arguments and offset 15\.$/);
  });

  it('a short page says none', async () => {
    listTables.mockResolvedValue(rows(4, table));
    expect(await call('list_instance_tables', { limit: 5 })).toMatch(/\nMore: none seen [^\n]*$/);
  });
});

describe('list_plugins says whether more may exist', () => {
  it('takes an offset, which core already did, and passes it', async () => {
    listPlugins.mockResolvedValue([]);
    await call('list_plugins', { limit: 5, offset: 5 });
    expect(listPlugins).toHaveBeenCalledWith(expect.objectContaining({ limit: 5, offset: 5 }));
  });

  it('a full page may have more, and names the next offset', async () => {
    listPlugins.mockResolvedValue(rows(5, plugin));
    expect(await call('list_plugins', { limit: 5 })).toMatch(/=== 5 plugin\(s\) returned ===\nMore: more may match \(the result reached limit 5\)\. Call list_plugins again with the same arguments and offset 5\.$/);
  });

  it('a short page says none', async () => {
    listPlugins.mockResolvedValue(rows(1, plugin));
    expect(await call('list_plugins', { limit: 5, offset: 5 })).toMatch(/\nMore: none seen [^\n]*$/);
  });
});
