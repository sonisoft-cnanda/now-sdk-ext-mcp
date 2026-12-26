import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { AssignTaskOptions, ServiceNowInstance, TaskRecord } from '@sonisoft/now-sdk-ext-core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

const assignTask = jest.fn<(options: AssignTaskOptions) => Promise<TaskRecord>>();
const retry = jest.fn<(alias: string | undefined, operation: (instance: ServiceNowInstance) => Promise<unknown>) => Promise<unknown>>();
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  TaskOperations: jest.fn().mockImplementation(() => ({ assignTask })),
}));
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: retry }));
const { registerAssignTaskTool } = await import('../../../src/tools/task.js');

let client: Client;
let server: McpServer;
const text = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0].text;
const call = (args: Record<string, unknown>) => client.callTool({ name: 'assign_task', arguments: args });
const RECORD = 'a'.repeat(32);

beforeEach(async () => {
  jest.clearAllMocks();
  retry.mockImplementation(async (_alias, operation) => operation({} as ServiceNowInstance));
  assignTask.mockResolvedValue({ number: 'INC0010001', sys_id: RECORD } as TaskRecord);
  ({ client, server } = await createTestClientServer(registerAssignTaskTool));
});
afterEach(async () => { await client.close(); await server.close(); });

describe('assign_task through MCP', () => {
  it('requires the table and the record, and takes a user, a group, or both', async () => {
    const tool = (await client.listTools()).tools.find(candidate => candidate.name === 'assign_task')!;
    // assigned_to used to be required, so a task could not be given to a group alone.
    expect(tool.inputSchema.required).toEqual(['table', 'record_sys_id']);
    expect(tool.description).toContain('to a user, to an assignment group, or to both');
  });

  it('assigns to a group alone', async () => {
    const result = await call({ table: 'incident', record_sys_id: RECORD, assignment_group: 'Service Desk' });
    expect(result.isError).toBeFalsy();
    expect(assignTask).toHaveBeenCalledWith({ table: 'incident', recordSysId: RECORD, assignedTo: undefined, assignmentGroup: 'Service Desk' });
    expect(text(result)).toBe(`Task incident/${RECORD} (INC0010001) assigned successfully to group Service Desk.`);
  });

  it('names the user and the group when both are given', async () => {
    expect(text(await call({ table: 'incident', record_sys_id: RECORD, assigned_to: 'admin', assignment_group: 'Service Desk' })))
      .toBe(`Task incident/${RECORD} (INC0010001) assigned successfully to admin, group Service Desk.`);
  });

  it('reports core\'s error when the instance did not find the user', async () => {
    assignTask.mockRejectedValue(new Error('The instance did not find user "nosuchuser": the field was saved empty.'));
    const result = await call({ table: 'incident', record_sys_id: RECORD, assigned_to: 'nosuchuser' });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Error assigning task: The instance did not find user "nosuchuser": the field was saved empty.');
  });
});
