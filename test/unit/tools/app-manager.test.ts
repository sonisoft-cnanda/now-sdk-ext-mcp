import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

// Whether more store applications exist. Core's searchApplications takes an offset but drops the total the Store
// response carries, so only a full page says more may exist, with the offset for the next one.
const searchApplications = jest.fn<(options: Record<string, unknown>) => Promise<unknown[]>>();
const realCore = await import('@sonisoft/now-sdk-ext-core');
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({ ...realCore, ApplicationManager: jest.fn().mockImplementation(() => ({ searchApplications })) }));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: async (_alias: unknown, operation: (instance: unknown) => Promise<unknown>) => operation({}) }));
const { registerSearchStoreAppsTool } = await import('../../../src/tools/app-manager.js');

let client: Client;
let server: McpServer;
const text = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0].text;
const rows = <T>(n: number, make: (index: number) => T): T[] => Array.from({ length: n }, (_unused, index) => make(index));
const id = (index: number): string => String(index).padStart(32, '0');
afterEach(async () => { await client.close(); await server.close(); });

const call = async (args: Record<string, unknown>) => text(await client.callTool({ name: 'search_store_apps', arguments: { tab_context: 'installed', ...args } }));
const app = (index: number) => ({ name: `App ${index}`, sys_id: id(index), version: '1.0.0', isInstalled: true });

beforeEach(async () => {
  jest.clearAllMocks();
  ({ client, server } = await createTestClientServer(registerSearchStoreAppsTool));
});

describe('search_store_apps says whether more may exist', () => {
  it('takes an offset and passes it to core', async () => {
    const tool = (await client.listTools()).tools.find(candidate => candidate.name === 'search_store_apps')!;
    expect(Object.keys(tool.inputSchema.properties ?? {})).toContain('offset');
    searchApplications.mockResolvedValue([]);
    await call({ limit: 10, offset: 20 });
    expect(searchApplications).toHaveBeenCalledWith(expect.objectContaining({ limit: 10, offset: 20 }));
  });

  it('a full page may have more, and names the next offset', async () => {
    searchApplications.mockResolvedValue(rows(10, app));
    expect(await call({ limit: 10, offset: 20 })).toContain('Found: 10 application(s)\nMore: more may match (the result reached limit 10). Call search_store_apps again with the same arguments and offset 30.\n');
  });

  it('a short page says none', async () => {
    searchApplications.mockResolvedValue(rows(4, app));
    expect(await call({ limit: 10 })).toContain('Found: 4 application(s)\nMore: none seen (no count available; records this user may not read are left out unsaid).\n');
  });
});
