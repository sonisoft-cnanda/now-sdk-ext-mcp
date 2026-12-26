import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

// Whether more update sets match. Core's listUpdateSets returns no total and takes no offset.
const listUpdateSets = jest.fn<(options: Record<string, unknown>) => Promise<unknown[]>>();
const realCore = await import('@sonisoft/now-sdk-ext-core');
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({ ...realCore, UpdateSetManager: jest.fn().mockImplementation(() => ({ listUpdateSets })) }));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: async (_alias: unknown, operation: (instance: unknown) => Promise<unknown>) => operation({}) }));
const { registerListUpdateSetsTool } = await import('../../../src/tools/updateset.js');

let client: Client;
let server: McpServer;
const text = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0].text;
const rows = <T>(n: number, make: (index: number) => T): T[] => Array.from({ length: n }, (_unused, index) => make(index));
const id = (index: number): string => String(index).padStart(32, '0');
afterEach(async () => { await client.close(); await server.close(); });

const call = async (args: Record<string, unknown>) => text(await client.callTool({ name: 'list_update_sets', arguments: args }));
const updateSet = (index: number) => ({ name: `Story ${index}`, sys_id: id(index), state: 'in progress' });

beforeEach(async () => {
  jest.clearAllMocks();
  ({ client, server } = await createTestClientServer(registerListUpdateSetsTool));
});

describe('list_update_sets says whether more may match', () => {
  it('a full page may have more', async () => {
    listUpdateSets.mockResolvedValue(rows(3, updateSet));
    expect(await call({ limit: 3 })).toMatch(/\n\nMore: more may match \(the result reached limit 3\)\. Narrow the query \(e\.g\. state=in progress\) or raise limit \(max 500\)\.$/);
  });

  it('a short page, or none, says none', async () => {
    listUpdateSets.mockResolvedValue(rows(2, updateSet));
    expect(await call({ limit: 3 })).toMatch(/\n\nMore: none seen [^\n]*$/);
    listUpdateSets.mockResolvedValue([]);
    expect(await call({})).toBe('No update sets found matching the criteria.\nMore: none seen (no count available; records this user may not read are left out unsaid).');
  });
});
