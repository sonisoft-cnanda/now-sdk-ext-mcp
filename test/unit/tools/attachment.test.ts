import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

// Whether more attachments exist. Core's listAttachments returns no total and takes no offset, so only a full page
// says more may exist.
const listAttachments = jest.fn<(options: Record<string, unknown>) => Promise<unknown[]>>();
const realCore = await import('@sonisoft/now-sdk-ext-core');
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({ ...realCore, AttachmentManager: jest.fn().mockImplementation(() => ({ listAttachments })) }));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: async (_alias: unknown, operation: (instance: unknown) => Promise<unknown>) => operation({}) }));
const { registerListAttachmentsTool } = await import('../../../src/tools/attachment.js');

let client: Client;
let server: McpServer;
const text = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0].text;
const rows = <T>(n: number, make: (index: number) => T): T[] => Array.from({ length: n }, (_unused, index) => make(index));
const id = (index: number): string => String(index).padStart(32, '0');
afterEach(async () => { await client.close(); await server.close(); });

const call = async (args: Record<string, unknown>) => text(await client.callTool({ name: 'list_attachments', arguments: { table: 'incident', record_sys_id: 'a'.repeat(32), ...args } }));
const attachment = (index: number) => ({ sys_id: id(index), file_name: `f${index}.txt`, content_type: 'text/plain', size_bytes: '1' });

beforeEach(async () => {
  jest.clearAllMocks();
  ({ client, server } = await createTestClientServer(registerListAttachmentsTool));
});

describe('list_attachments says whether more may exist', () => {
  it('a full page may have more, and says how to read them', async () => {
    listAttachments.mockResolvedValue(rows(3, attachment));
    expect(await call({ limit: 3 })).toMatch(/\n\nMore: more may match \(the result reached limit 3\)\. Raise limit \(max 200\) for the rest, or read sys_attachment with query_table \(table_name and table_sys_id\), which pages\.$/);
    expect(listAttachments).toHaveBeenCalledWith(expect.objectContaining({ limit: 3 }));
  });

  it('a short page, or none, says none', async () => {
    listAttachments.mockResolvedValue(rows(2, attachment));
    expect(await call({ limit: 3 })).toMatch(/\n\nMore: none seen [^\n]*$/);
    listAttachments.mockResolvedValue([]);
    expect(await call({})).toMatch(/No attachments found on this record\.\n\nMore: none seen [^\n]*$/);
  });
});
