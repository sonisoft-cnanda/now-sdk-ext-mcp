import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

// Whether more transactions are running. Core's getTransactions returns no total and takes no offset.
const getTransactions = jest.fn<(options: Record<string, unknown>) => Promise<unknown[]>>();
const realCore = await import('@sonisoft/now-sdk-ext-core');
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({ ...realCore, ClusterTransactionManager: jest.fn().mockImplementation(() => ({ getTransactions })) }));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: async (_alias: unknown, operation: (instance: unknown) => Promise<unknown>) => operation({}) }));
const { registerListTransactionsTool } = await import('../../../src/tools/transactions.js');

let client: Client;
let server: McpServer;
const text = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0].text;
const rows = <T>(n: number, make: (index: number) => T): T[] => Array.from({ length: n }, (_unused, index) => make(index));
const id = (index: number): string => String(index).padStart(32, '0');
afterEach(async () => { await client.close(); await server.close(); });

const call = async (args: Record<string, unknown>) => text(await client.callTool({ name: 'list_transactions', arguments: args }));
const transaction = (index: number) => ({ sys_id: id(index), node_id: 'node1', user: 'admin', age: '0:00:01', type: 'REST', state: 'running', foreground: 'true', query_count: '1', url: '/api/now/table/incident?sysparm_query=x' });

beforeEach(async () => {
  jest.clearAllMocks();
  ({ client, server } = await createTestClientServer(registerListTransactionsTool));
});

describe('list_transactions says whether more may be running', () => {
  it('a full page may have more, against the default limit of 200 too', async () => {
    getTransactions.mockResolvedValue(rows(2, transaction));
    expect(await call({ limit: 2 })).toMatch(/\[end [0-9a-f]{12}\][^\n]*\nMore: more may match \(the result reached limit 2\)\. Narrow the query \(e\.g\. ageGREATERTHAN60000\) or raise limit \(max 1000\)\.$/);
    getTransactions.mockResolvedValue(rows(200, transaction));
    expect(await call({})).toContain('More: more may match (the result reached limit 200).');
  });

  it('a short page, or none, says none', async () => {
    getTransactions.mockResolvedValue(rows(1, transaction));
    expect(await call({ limit: 2 })).toMatch(/\nMore: none seen [^\n]*$/);
    getTransactions.mockResolvedValue([]);
    expect(await call({})).toBe('0 active transactions\nMore: none seen (no count available; records this user may not read are left out unsaid).');
  });
});
