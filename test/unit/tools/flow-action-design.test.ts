import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

const mockWithConnectionRetry = jest.fn<(alias: any, op: any, options?: any) => Promise<any>>()
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: mockWithConnectionRetry }))

type Fn = ReturnType<typeof jest.fn<(...a: any[]) => Promise<any>>>
const fn = (): Fn => jest.fn<(...a: any[]) => Promise<any>>()
const designer = { getStepTypes: fn(), getDefinition: fn(), createAction: fn(), updateAction: fn(), testAction: fn(), deleteAction: fn() }
const capture = { resolveContext: fn() }
const validateActionDefinition = jest.fn()
class PolicyRefusal extends Error {}
class CoreError extends Error { constructor(public code: string, message: string, public detail?: any) { super(message) } }

jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  ActionDesigner: jest.fn().mockImplementation(() => designer),
  FlowCaptureVerifier: jest.fn().mockImplementation(() => capture),
  validateActionDefinition,
  isPolicyRefusal: (e: unknown) => e instanceof PolicyRefusal,
  redactMessage: (m: string) => m.replace(/secret-\w+/g, '[redacted]'),
  WorkingSetManager: jest.fn(), UpdateSetExporter: jest.fn(), WorkingSetError: class extends Error {}, UpdateSetExportError: class extends Error {},
  Logger: jest.fn().mockImplementation(() => ({ debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() })),
  configureLogging: jest.fn(), redactValue: jest.fn((v: unknown) => v), flushLogs: jest.fn(() => Promise.resolve()),
}))

const tools = await import('../../../src/tools/flow-action-design.js')
const { TOOL_ANNOTATIONS, annotationsFor } = await import('../../../src/common/annotations.js')

const A = 'a'.repeat(32), SET = 'c'.repeat(32), CTX = 'e'.repeat(32)
const context = { intended: { sysId: SET, name: 'STORY-1 work', state: 'in progress', application: 'global' }, effective: { sysId: SET, name: 'STORY-1 work' }, aligned: true }
const definition = { name: 'Echo', inputs: [{ name: 'message', type: 'string' }], outputs: [{ name: 'result', type: 'string' }],
  steps: [{ cid: 's1', step_type: { id: 'script' }, inputs: [], outputs: [], extended_inputs: [{ name: 'message', type: 'string', value: '{{action.message}}' }], extended_outputs: [] }] }
const saved = { sysId: A, scope: 'global', status: 'verified', httpWriteConfirmed: true, definition, captureContext: context,
  capture: { status: 'captured', updateName: `sys_hub_action_type_definition_${A}`, updateSetSysId: SET, attempts: 1, records: [] }, warnings: [] }

let server: McpServer, client: Client
beforeEach(async () => {
  jest.clearAllMocks()
  mockWithConnectionRetry.mockImplementation(async (_a: any, op: any) => op({}))
  capture.resolveContext.mockResolvedValue(context)
  server = new McpServer({ name: 't', version: '1' })
  for (const [n, r] of Object.entries(tools)) if (n.startsWith('register')) (r as (s: McpServer) => void)(server)
  const [c, s] = InMemoryTransport.createLinkedPair(); await server.connect(s)
  client = new Client({ name: 'c', version: '1' }); await client.connect(c)
})
afterEach(async () => { await client.close(); await server.close() })
const call = async (name: string, args: Record<string, unknown>) => {
  const r: any = await client.callTool({ name, arguments: args })
  return { text: r.content[0].text as string, isError: r.isError === true }
}

const CASES: Array<{ tool: string; args: Record<string, unknown>; core: Fn; ok: unknown; idArg: string; write: boolean }> = [
  { tool: 'list_flow_action_step_types', args: { scope: 'global' }, core: designer.getStepTypes, idArg: 'scope', write: false,
    ok: [{ name: 'Script', sys_id: 'f'.repeat(32), inputs: [] }] },
  { tool: 'get_flow_action_definition', args: { sys_id: A }, core: designer.getDefinition, idArg: 'sys_id', write: false, ok: { id: A, scope: 'global', ...definition } },
  { tool: 'create_flow_action', args: { scope: 'global', definition }, core: designer.createAction, idArg: 'scope', write: true, ok: saved },
  { tool: 'update_flow_action', args: { sys_id: A, definition }, core: designer.updateAction, idArg: 'sys_id', write: true, ok: saved },
  { tool: 'test_flow_action', args: { sys_id: A, inputs: { message: 'hi' } }, core: designer.testAction, idArg: 'sys_id', write: true,
    ok: { contextId: CTX, status: 'complete', state: 'COMPLETE', outputs: { result: { value: 'seen hi', hasValue: true } } } },
  { tool: 'delete_flow_action', args: { sys_id: A, confirm: A }, core: designer.deleteAction, idArg: 'sys_id', write: true,
    ok: { sysId: A, scope: 'global', deleted: true, stepInstancesRemaining: [], warnings: [] } },
]

describe('every custom action tool', () => {
  it('covers every registered tool', async () => {
    const { tools: listed } = await client.listTools()
    expect(listed.map((t) => t.name).sort()).toEqual([...CASES.map((c) => c.tool), 'validate_flow_action_definition'].sort())
  })

  it.each(CASES)('$tool registers with its annotation', async ({ tool, write }) => {
    const { tools: listed } = await client.listTools()
    expect(listed.find((x) => x.name === tool)!.annotations).toEqual(annotationsFor(tool))
    expect(TOOL_ANNOTATIONS[tool].readOnlyHint).toBe(!write)
  })

  it.each(CASES)('$tool rejects an invalid sys_id or scope by schema', async ({ tool, args, idArg }) => {
    const r = await call(tool, { ...args, [idArg]: 'nope', ...(args.confirm ? { confirm: 'nope' } : {}) })
    expect(r.isError).toBe(true)
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  it.each(CASES)('$tool formats success', async ({ tool, args, core, ok, write }) => {
    core.mockResolvedValue(ok)
    const r = await call(tool, args)
    expect(r.isError).toBe(false)
    expect(core).toHaveBeenCalledTimes(1)
    expect(mockWithConnectionRetry.mock.calls[0][2]).toEqual(write ? { retry: false } : undefined)
  })

  it.each(CASES)('$tool returns isError with the core code on failure', async ({ tool, args, core }) => {
    core.mockRejectedValue(new CoreError('action_create_partial', 'Action create partial.', { sysId: A, status: 'parent_created_definition_unverified', mismatches: ['steps[0].inputs'] }))
    const r = await call(tool, args)
    expect(r.isError).toBe(true)
    expect(r.text).toContain(`Error (${tool}): action_create_partial: Action create partial.`)
    expect(r.text).toContain(`sys_id ${A}; status parent_created_definition_unverified; paths steps[0].inputs`)
    expect(r.text).toContain('remove it with delete_flow_action')
  })

  it.each(CASES)('$tool reports a policy refusal as refused', async ({ tool, args, core }) => {
    core.mockRejectedValue(new PolicyRefusal('Running scripts or flows is not permitted in this session (NEX_POLICY_DENY).'))
    const r = await call(tool, args)
    expect(r.isError).toBe(true)
    expect(r.text).toContain(`Error (${tool}): refused by policy`)
  })
})

describe('specific behaviour', () => {
  it('create_flow_action maps scope and definition, and reports read-back and capture', async () => {
    designer.createAction.mockResolvedValue(saved)
    const { text } = await call('create_flow_action', { scope: 'global', definition, update_set: SET })
    expect(designer.createAction).toHaveBeenCalledWith('global', definition)
    expect(text).toContain(`Created custom action Echo (${A}) in scope global.`)
    expect(text).toContain('Read back and verified')
    expect(text).toContain(`Capture: captured in update set STORY-1 work (${SET})`)
  })

  it('refuses a write when the update set is not the expected one', async () => {
    const r = await call('update_flow_action', { sys_id: A, definition, update_set: 'f'.repeat(32) })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('Nothing was written')
    expect(designer.updateAction).not.toHaveBeenCalled()
  })

  it('test_flow_action maps wait and returns the outputs as data', async () => {
    designer.testAction.mockResolvedValue(CASES[4].ok)
    const { text } = await call('test_flow_action', { sys_id: A, inputs: { message: 'hi' }, wait: true, timeout_seconds: 20 })
    expect(designer.testAction).toHaveBeenCalledWith({ actionSysId: A, inputs: { message: 'hi' }, wait: true, timeoutSeconds: 20 })
    expect(text).toContain('completed (read back from sys_flow_context')
    expect(text).toContain('seen hi')
  })

  it('delete_flow_action refuses when confirm differs', async () => {
    const r = await call('delete_flow_action', { sys_id: A, confirm: 'f'.repeat(32) })
    expect(r.text).toContain('confirm must repeat sys_id exactly. Nothing was sent.')
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  it('validate_flow_action_definition never contacts the instance', async () => {
    const ok = await call('validate_flow_action_definition', { definition, sys_id: A })
    expect(validateActionDefinition).toHaveBeenCalledWith(definition, { sysId: A })
    expect(ok.text).toContain('structurally valid')
    validateActionDefinition.mockImplementationOnce(() => { throw new CoreError('definition_invalid', 'Action definition invalid.', { path: 'steps[0].cid' }) })
    const bad = await call('validate_flow_action_definition', { definition })
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain('definition_invalid')
    expect(bad.text).toContain('path steps[0].cid')
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })
})
