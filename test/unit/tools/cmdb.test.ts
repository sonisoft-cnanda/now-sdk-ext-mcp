import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

// Whether more relationships or nodes exist. Core's CMDB readers return no total and take no offset: limit caps each
// direction's read, and the traversal reports only that it stopped.
const getRelationships = jest.fn<(options: Record<string, unknown>) => Promise<unknown>>();
const traverseGraph = jest.fn<(options: Record<string, unknown>) => Promise<unknown>>();
const realCore = await import('@sonisoft/now-sdk-ext-core');
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({ ...realCore, CMDBRelationships: jest.fn().mockImplementation(() => ({ getRelationships, traverseGraph })) }));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: async (_alias: unknown, operation: (instance: unknown) => Promise<unknown>) => operation({}) }));
const { registerGetCmdbRelationshipsTool, registerTraverseCmdbGraphTool } = await import('../../../src/tools/cmdb.js');

let client: Client;
let server: McpServer;
const text = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0].text;
const rows = <T>(n: number, make: (index: number) => T): T[] => Array.from({ length: n }, (_unused, index) => make(index));
const id = (index: number): string => String(index).padStart(32, '0');
afterEach(async () => { await client.close(); await server.close(); });

const CI = 'c'.repeat(32);
const call = async (name: string, args: Record<string, unknown>) => text(await client.callTool({ name, arguments: { ci_sys_id: CI, ...args } }));
const rel = (direction: string) => (index: number) => ({ relatedCI: { sys_id: id(index), name: `CI ${index}` }, direction, typeName: 'Depends on::Used by', relationshipSysId: id(index) });
const graph = (over: Record<string, unknown> = {}) => ({ rootCI: { sys_id: CI, name: 'root' }, nodes: [{ sysId: CI, name: 'root', className: 'cmdb_ci', depth: 0 }], edges: [], apiCallCount: 1, truncated: false, ...over });

beforeEach(async () => {
  jest.clearAllMocks();
  ({ client, server } = await createTestClientServer(server => { registerGetCmdbRelationshipsTool(server); registerTraverseCmdbGraphTool(server); }));
});

describe('get_cmdb_relationships says whether more may exist', () => {
  it('a direction that came back full may have more, and is named', async () => {
    getRelationships.mockResolvedValue({ ci: { sys_id: CI }, relationships: [...rows(2, rel('downstream')), ...rows(1, rel('upstream'))] });
    expect(await call('get_cmdb_relationships', { limit: 2 })).toMatch(/\n\nMore: more may match \(the result reached limit 2 downstream\)\. Raise limit \(max 1000\), filter by relation_type, or read cmdb_rel_ci with query_table \(parent= or child= the CI\), which pages\.$/);
    getRelationships.mockResolvedValue({ ci: { sys_id: CI }, relationships: [...rows(2, rel('downstream')), ...rows(2, rel('upstream'))] });
    expect(await call('get_cmdb_relationships', { limit: 2 })).toContain('(the result reached limit 2 downstream and upstream)');
  });

  it('short directions, or none, say none', async () => {
    getRelationships.mockResolvedValue({ ci: { sys_id: CI }, relationships: [...rows(1, rel('downstream')), ...rows(1, rel('upstream'))] });
    expect(await call('get_cmdb_relationships', { limit: 2 })).toMatch(/\n\nMore: none seen [^\n]*$/);
    getRelationships.mockResolvedValue({ ci: { sys_id: CI }, relationships: [] });
    expect(await call('get_cmdb_relationships', {})).toMatch(/No relationships found\.\n\nMore: none seen [^\n]*$/);
  });
});

describe('traverse_cmdb_graph says whether more may exist, in place of its truncation warning', () => {
  it('a traversal stopped by max_nodes may have more', async () => {
    traverseGraph.mockResolvedValue(graph({ truncated: true, truncationReason: 'Maximum node limit reached (50)' }));
    const output = await call('traverse_cmdb_graph', { max_nodes: 50 });
    expect(output).toContain('API calls made: 1\nMore: more may match (the result reached max_nodes 50). Raise max_nodes (max 1000), lower max_depth, filter by relation_type, or traverse again from a node at the edge.\n');
    expect(output).not.toContain('WARNING');
  });

  it('a traversal stopped by max_depth may have more', async () => {
    traverseGraph.mockResolvedValue(graph({ truncated: true, truncationReason: 'Maximum depth reached (2)' }));
    expect(await call('traverse_cmdb_graph', {})).toContain('More: more may match (the traversal reached max_depth 2). Raise max_depth (max 5), or traverse again from a node at depth 2.');
  });

  it('a complete traversal says none', async () => {
    traverseGraph.mockResolvedValue(graph());
    expect(await call('traverse_cmdb_graph', {})).toContain('API calls made: 1\nMore: none seen. At most 100 relationships per node');
  });
});
