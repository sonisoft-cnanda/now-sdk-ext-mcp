import { expect, it, jest } from '@jest/globals';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

// Simulate a published core that predates ImportSetManager entirely.
const connect = jest.fn();
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({}));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: connect }));
const { registerListTransformMapsTool } = await import('../../../src/tools/import-set.js');

it('can load and advertise the tool without the export and gives upgrade guidance before auth', async () => {
  const { client, server } = await createTestClientServer(registerListTransformMapsTool);
  try {
    expect((await client.listTools()).tools[0].name).toBe('list_transform_maps');
    const result = await client.callTool({ name: 'list_transform_maps', arguments: { target: 'u_users' } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('compatible core');
    expect(connect).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
  }
});
