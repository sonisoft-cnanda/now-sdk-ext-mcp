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

// The real key classifier and message redactor: redaction of structured results is tested against what core treats as a secret.
const realRedact = await import('@sonisoft/now-sdk-ext-core/dist/util/redact.js')
const { maskSensitiveOutputs } = await import('@sonisoft/now-sdk-ext-core/dist/sn/flow/FlowSensitivity.js')

jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  maskSensitiveOutputs, isSecretKey: realRedact.isSecretKey, REDACTED: realRedact.REDACTED,
  ActionDesigner: jest.fn().mockImplementation(() => designer),
  FlowCaptureVerifier: jest.fn().mockImplementation(() => capture),
  validateActionDefinition,
  isPolicyRefusal: (e: unknown) => e instanceof PolicyRefusal,
  redactMessage: realRedact.redactMessage,
  WorkingSetManager: jest.fn(), UpdateSetExporter: jest.fn(), WorkingSetError: class extends Error {}, UpdateSetExportError: class extends Error {},
  Logger: jest.fn().mockImplementation(() => ({ debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() })),
  configureLogging: jest.fn(), redactValue: jest.fn((v: unknown) => v), flushLogs: jest.fn(() => Promise.resolve()),
}))

const tools = await import('../../../src/tools/flow-action-design.js')
const { redactStructured } = await import('../../../src/common/structured-redaction.js')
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
    ok: { contextId: CTX, status: 'complete', state: 'COMPLETE', outputs: { result: { value: 'seen hi', hasValue: true } }, sensitiveOutputs: [] } },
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

  it.each(CASES.filter(({ tool }) => tool !== 'test_flow_action'))('$tool returns isError with the core code on failure', async ({ tool, args, core }) => {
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

  it('test_flow_action maps wait and returns the outputs', async () => {
    designer.testAction.mockResolvedValue(CASES[4].ok)
    const { text } = await call('test_flow_action', { sys_id: A, inputs: { message: 'hi' }, wait: true, timeout_seconds: 20 })
    expect(designer.testAction).toHaveBeenCalledWith({ actionSysId: A, inputs: { message: 'hi' }, wait: true, timeoutSeconds: 20 })
    expect(text).toContain('completed (read back from sys_flow_context')
    expect(text).toContain(CTX)
    expect(text).toContain('seen hi')
  })

  it('reports dispatch without implying completion or output verification', async () => {
    designer.testAction.mockResolvedValue({ contextId: CTX, status: 'dispatched', state: 'DISPATCHED', outputs: null })
    const { text } = await call('test_flow_action', { sys_id: A, inputs: {} })
    expect(text).toContain(`dispatched, context ${CTX}`)
    expect(text).toContain('get_flow_context_status')
    expect(text).not.toMatch(/completed|output/)
  })

  it.each([[], ['Step instances could not be checked: unavailable.']].map(warnings => ({ warnings })))('does not infer step absence from an empty list with warnings $warnings', async ({ warnings }) => {
    designer.deleteAction.mockResolvedValue({ sysId: A, scope: 'global', deleted: true, stepInstancesRemaining: [], warnings })
    const { text } = await call('delete_flow_action', { sys_id: A, confirm: A })
    expect(text).toContain('read back as gone')
    expect(text).toContain('could NOT be checked')
    expect(text).not.toContain('No step instances point at it')
    for (const warning of warnings) expect(text).toContain(warning)
  })

  it('says no step instances point at it only when core checked', async () => {
    designer.deleteAction.mockResolvedValue({ sysId: A, scope: 'global', deleted: true, stepInstancesRemaining: [], stepInstancesChecked: true, warnings: [] })
    expect((await call('delete_flow_action', { sys_id: A, confirm: A })).text).toContain('No step instances point at it any more')
  })

  it('reports remaining step instances when found', async () => {
    designer.deleteAction.mockResolvedValue({ sysId: A, scope: 'global', deleted: true, stepInstancesRemaining: [CTX], warnings: [] })
    const { text } = await call('delete_flow_action', { sys_id: A, confirm: A })
    expect(text).toContain(`Step instances still pointing at it: ${CTX}`)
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

  it('test_flow_action treats a lost dispatch answer as an unknown outcome, never as "nothing ran"', async () => {
    // What core throws when the POST was sent and the response was lost (or had no usable context id).
    designer.testAction.mockRejectedValue(new CoreError('action_test_dispatch_failed', 'Action designer: action_test_dispatch_failed: the action test was not dispatched',
      { sysId: A, scope: 'global', providerMessage: 'socket hang up' }))
    const r = await call('test_flow_action', { sys_id: A, inputs: { message: 'hi' } })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('Outcome unknown')
    expect(r.text).toContain('may have run and changed records')
    expect(r.text).toContain('list_flow_executions')
    expect(r.text).not.toMatch(/nothing ran/i)
    expect(r.text).not.toContain('did not start')
  })

  it('adds the may-have-written warning to a write failure whose code does not state the outcome', async () => {
    designer.updateAction.mockRejectedValue(new CoreError('action_api_error', 'Action designer: action_api_error'))
    const r = await call('update_flow_action', { sys_id: A, definition })
    expect(r.text).toContain('may have reached the instance')
  })
})

/** The JSON between a result's data fence markers. */
const fenced = (text: string): unknown => {
  const m = /\[data (\w+)\][^\n]*\n([\s\S]*)\n\[end \1\]/.exec(text)
  expect(m).not.toBeNull()
  return JSON.parse(m![2])
}

describe('structured credential redaction', () => {
  it('masks neutral password2 outputs core marked sensitive, and shows the ordinary ones', async () => {
    designer.testAction.mockResolvedValue({ contextId: CTX, status: 'complete', state: 'COMPLETE', sensitiveOutputs: ['pin'],
      outputs: { pin: { value: 'pin-SYNTH', displayValue: 'display-SYNTH', hasValue: true }, access_token: { value: 'tok-SYNTH', hasValue: true }, note: { value: 'fine', hasValue: true } } })
    const { text } = await call('test_flow_action', { sys_id: A, inputs: {}, wait: true })
    expect(text).not.toContain('SYNTH')
    expect(fenced(text)).toEqual({ pin: '[redacted]', access_token: '[redacted]', note: { value: 'fine', hasValue: true } })
    expect(designer.getDefinition).not.toHaveBeenCalled()
  })

  it('shows no output value when core classified nothing, and never an unvalidated context id', async () => {
    designer.testAction.mockResolvedValue({ contextId: 'context-SYNTH', status: 'complete', state: 'COMPLETE', outputs: { note: { value: 'x-SYNTH' } } })
    const { text } = await call('test_flow_action', { sys_id: A, inputs: {}, wait: true })
    expect(text).not.toContain('SYNTH')
    expect(fenced(text)).toEqual({ note: '[redacted]' })
  })

  it.each([['create_flow_action', { scope: 'global' }], ['update_flow_action', { sys_id: A }]])('%s refuses a [redacted] placeholder before connecting', async (tool, args) => {
    const r = await call(tool, { ...args, definition: { ...definition, inputs: [{ name: 'pin', type: 'password2', default_value: '[redacted]' }] } })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('contains a [redacted] placeholder')
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  it.each(['definition_invalid', 'action_test_outputs_missing'])('omits free-form paths and output names for %s', async (code) => {
    designer.testAction.mockRejectedValue(new CoreError(code, 'message-SYNTH', { path: 'path-SYNTH', missing: ['missing-SYNTH'] }))
    const { text, isError } = await call('test_flow_action', { sys_id: A, inputs: {}, wait: true })
    expect(isError).toBe(true)
    expect(text).toContain(code)
    expect(text).not.toMatch(/SYNTH|in the detail/)
  })

  it('keeps test failure remediation and context without echoing instance messages or detail values', async () => {
    designer.testAction.mockRejectedValue(new CoreError('action_test_failed', 'message-SYNTH', {
      contextId: CTX, state: 'state-SYNTH', providerMessage: 'provider-SYNTH', missing: ['missing-SYNTH'],
    }))
    const result = await client.callTool({ name: 'test_flow_action', arguments: { sys_id: A, inputs: {}, wait: true } })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain('SYNTH')
    expect(JSON.stringify(result)).toContain('action_test_failed')
    expect(JSON.stringify(result)).toContain(CTX)
    expect(JSON.stringify(result)).toContain('get_flow_execution_report')
  })

  it('get_flow_action_definition masks a credential field inside an encoded field map, and only that', async () => {
    const map = (value: string) => ({ name: 'values', type: 'template_value', value })
    designer.getDefinition.mockResolvedValue({ ...definition, id: A, scope: 'global', steps: [{ ...definition.steps[0], extended_inputs: [
      map('name=Bob^user_password=saved-SYNTH-9^^more-SYNTH^city=Rome'), map('user_password={{action.pin}}^name=Al'), map('name=user_password^city=Rome')] }] })
    const { text } = await call('get_flow_action_definition', { sys_id: A })
    expect(text).not.toContain('SYNTH')
    const inputs = (fenced(text) as any).steps[0].extended_inputs.map((i: any) => i.value)
    expect(inputs).toEqual(['name=Bob^user_password=[redacted]^city=Rome', 'user_password={{action.pin}}^name=Al', 'name=user_password^city=Rome'])
    expect(text).toContain('Do not pass this document back to update_flow_action')
  })

  it.each([
    ['password=pw-SYNTH^name=Bob', 'password=[redacted]^name=Bob'], ['token=tok-SYNTH', 'token=[redacted]'],
    ['api_key=ak-SYNTH^url=https://x', 'api_key=[redacted]^url=https://x'], ['name=Al^password={{action.pin}}^city=Rome', 'name=Al^password={{action.pin}}^city=Rome'],
    ['password=[redacted]^name=Bob', 'password=[redacted]^name=Bob'], ['password=^name=Bob', 'password=^name=Bob'],
    ['password=a-SYNTH^user_password=b-SYNTH', 'password=[redacted]^user_password=[redacted]'],
    ['see token: tk-SYNTH here', 'see token: [redacted] here'], ['priority=1^short_description=hello', 'priority=1^short_description=hello'],
  ])('redacts the string %s without damaging the text around it', (value, expected) => {
    expect(redactStructured({ value }).value).toEqual({ value: expected })
  })

  it('get_flow_action_definition masks a value beside a credential name, keeps the document parseable, and says not to pass it back as-is', async () => {
    const withSecret = { ...definition, id: A, scope: 'global',
      inputs: [{ name: 'password', type: 'password2', label: 'Password', default_value: 'pw-SYNTH-1', mandatory: true },
        { name: 'note', type: 'string', default_value: 'token: tk-SYNTH-3 pasted into a note' }],
      steps: [{ ...definition.steps[0], extended_inputs: [{ name: 'api_key', type: 'string', value: 'key-SYNTH-2' }, { name: 'message', value: '{{action.message}}' }] }] }
    designer.getDefinition.mockResolvedValue(withSecret)
    const { text } = await call('get_flow_action_definition', { sys_id: A })
    expect(text).not.toContain('pw-SYNTH-1')
    expect(text).not.toContain('key-SYNTH-2')
    expect(text).not.toContain('tk-SYNTH-3')
    const doc: any = fenced(text)
    expect(JSON.stringify(doc)).not.toContain('tk-SYNTH-3')
    expect(doc.inputs[1].default_value).toBe('token: [redacted] pasted into a note')
    expect(doc.inputs[0]).toEqual({ name: 'password', type: 'password2', label: 'Password', default_value: '[redacted]', mandatory: true })
    expect(doc.steps[0].extended_inputs[0].value).toBe('[redacted]')
    expect(doc.steps[0].extended_inputs[1].value).toBe('{{action.message}}')
    expect(text).toContain('Do not pass this document back to update_flow_action as it is')
    expect(text).not.toContain('pass it back whole')
  })

  it.each(['password', 'password2', 'PASSWORD2', 'Password (2 Way Encrypted)'])('masks the value fields of an input of type %j whatever its name', async (type) => {
    const neutral = { ...definition, id: A, scope: 'global',
      inputs: [{ name: 'pin', type, label: 'PIN', default_value: 'demo-SYNTH-4', value: 'val-SYNTH-5', mandatory: false },
        { name: 'note', type: 'string', default_value: 'plain' }],
      steps: [{ ...definition.steps[0], extended_inputs: [{ name: 'code', internal_type: { value: type, display_value: 'x' }, value: 'ext-SYNTH-6' }] }] }
    designer.getDefinition.mockResolvedValue(neutral)
    const { text } = await call('get_flow_action_definition', { sys_id: A })
    for (const v of ['demo-SYNTH-4', 'val-SYNTH-5', 'ext-SYNTH-6']) expect(text).not.toContain(v)
    const doc: any = fenced(text)
    expect(doc.inputs[0]).toEqual({ name: 'pin', type, label: 'PIN', default_value: '[redacted]', value: '[redacted]', mandatory: false })
    expect(doc.inputs[1].default_value).toBe('plain')
    expect(doc.steps[0].extended_inputs[0].value).toBe('[redacted]')
    expect(text).toContain('3 credential-like value(s)')
  })

  it('a definition with no credentials comes back unchanged and without the warning', async () => {
    designer.getDefinition.mockResolvedValue({ id: A, scope: 'global', ...definition })
    const { text } = await call('get_flow_action_definition', { sys_id: A })
    expect(fenced(text)).toEqual({ id: A, scope: 'global', ...definition })
    expect(text).not.toContain('credential-like')
  })
})

