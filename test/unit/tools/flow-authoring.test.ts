import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

const mockWithConnectionRetry = jest.fn<(alias: any, op: any, options?: any) => Promise<any>>()
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: mockWithConnectionRetry }))

type Fn = ReturnType<typeof jest.fn<(...a: any[]) => Promise<any>>>
const fn = (): Fn => jest.fn<(...a: any[]) => Promise<any>>()
const authoring = { createFlowFromManifest: fn(), readFlowDefinition: fn() }
const updater = { updateFlowFromManifest: fn() }
const flowUpdater = { resolveTarget: fn() }
const exporter = { export: fn() }
const publisher = { publish: fn(), activateArtifacts: fn() }
const health = { getStatus: fn(), getStoredTrigger: fn(), checkPublishReadiness: fn() }
const why = { explain: fn() }
const reporter = { getFlowExecutionReport: fn(), listFlowExecutions: fn() }
const tester = { testFlowWithRecord: fn(), testSubflow: fn() }
const settings = { get: fn(), set: fn() }
const copier = { copyVerified: fn() }
const remover = { delete: fn() }
const safeEdit = { readStatus: fn(), releaseOwn: fn() }
const capture = { resolveContext: fn() }
const ctor = (o: unknown) => jest.fn().mockImplementation(() => o)
class PolicyRefusal extends Error {}
class CoreError extends Error { constructor(public code: string, message: string, public detail?: any) { super(message) } }

// The real key classifier and message redactor: redaction of structured results is tested against what core treats as a secret.
const realRedact = await import('@sonisoft/now-sdk-ext-core/dist/util/redact.js')
// The real offline planner: the change entries a subflow input update produces are tested in core's own shape.
const { planFlowUpdate, maskSensitiveChanges } = await import('@sonisoft/now-sdk-ext-core/dist/sn/flow/FlowUpdatePlanner.js')

const { maskSensitiveOutputs } = await import('@sonisoft/now-sdk-ext-core/dist/sn/flow/FlowSensitivity.js')
const { exportDefinitionToManifest, toCreateManifest } = await import('@sonisoft/now-sdk-ext-core/dist/sn/flow/FlowManifestExporter.js')

jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  maskSensitiveChanges, maskSensitiveOutputs, isSecretKey: realRedact.isSecretKey, REDACTED: realRedact.REDACTED,
  FlowAuthoringManager: ctor(authoring), FlowManifestUpdater: ctor(updater), FlowUpdater: ctor(flowUpdater), FlowManifestExporter: ctor(exporter),
  FlowPublisher: ctor(publisher), FlowHealth: ctor(health), FlowWhy: ctor(why), FlowExecutionReporter: ctor(reporter),
  FlowRecordTester: ctor(tester), FlowExecutionSettings: ctor(settings), FlowCopier: ctor(copier), FlowRemover: ctor(remover),
  FlowSafeEdit: ctor(safeEdit), FlowCaptureVerifier: ctor(capture),
  toCreateManifest,
  isPolicyRefusal: (e: unknown) => e instanceof PolicyRefusal,
  redactMessage: realRedact.redactMessage,
  // Modules imported alongside (working-set, logging).
  WorkingSetManager: jest.fn(), UpdateSetExporter: jest.fn(), WorkingSetError: class extends Error {}, UpdateSetExportError: class extends Error {},
  Logger: jest.fn().mockImplementation(() => ({ debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() })),
  configureLogging: jest.fn(), redactValue: jest.fn((v: unknown) => v), flushLogs: jest.fn(() => Promise.resolve()),
}))

const tools = await import('../../../src/tools/flow-authoring.js')
const { TOOL_ANNOTATIONS, annotationsFor } = await import('../../../src/common/annotations.js')

const F = 'a'.repeat(32), R = 'b'.repeat(32), SET = 'c'.repeat(32), V = 'd'.repeat(32), CTX = 'e'.repeat(32)
const context = { intended: { sysId: SET, name: 'STORY-1 work', state: 'in progress', application: 'global' }, effective: { sysId: SET, name: 'STORY-1 work' }, aligned: true }
const captured = { status: 'captured', flowSysId: F, updateSetSysId: SET, expectedVersionSysId: V, attempts: 2, records: [] }
const version = { sysId: V, flow: F, type: 'Autosave', createdOn: '', updatedOn: '' }
const manifest = { name: 'P1 note', scope: 'global', trigger: { type: 'record_create', table: 'incident', condition: 'priority=1' }, actions: [] }
const flowRow = { sysId: F, name: 'P1 note', status: 'draft', active: false }
let server: McpServer, client: Client
beforeEach(async () => {
  jest.clearAllMocks()
  mockWithConnectionRetry.mockImplementation(async (_a: any, op: any) => op({}))
  capture.resolveContext.mockResolvedValue(context)
  flowUpdater.resolveTarget.mockResolvedValue({ sysId: F, name: 'P1 note', scope: 'global', type: 'flow', active: false, status: 'draft', draft: true })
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

/** Every tool: valid arguments, the core method it calls, and a success value for it. */
const CASES: Array<{ tool: string; args: Record<string, unknown>; core: Fn; ok: unknown; idArg?: string }> = [
  { tool: 'create_flow', args: { manifest, update_set: SET }, core: authoring.createFlowFromManifest,
    ok: { success: true, stage: 'complete', name: 'P1 note', type: 'flow', flowSysId: F, steps: [], version, editLock: { status: 'released' }, captureContext: context, capture: captured, warnings: [] } },
  { tool: 'plan_flow_update', args: { flow: F, manifest: { trigger: { condition: 'priority=2' } } }, core: updater.updateFlowFromManifest, idArg: 'flow',
    ok: { flow: flowRow, preview: true, unchanged: false, version: null, lock: 'not_acquired', warnings: [], changes: [{ component: 'trigger', input: 'condition', before: 'priority=1', after: 'priority=2' }], keptSteps: [], keptValues: [] } },
  { tool: 'update_flow', args: { flow: F, manifest: { trigger: { condition: 'priority=2' } }, update_set: SET }, core: updater.updateFlowFromManifest, idArg: 'flow',
    ok: { flow: flowRow, preview: false, unchanged: false, version, lock: 'released', captureContext: context, capture: captured, warnings: [], changes: [{ component: 'trigger', input: 'condition', before: 'priority=1', after: 'priority=2' }], keptSteps: [], keptValues: [] } },
  { tool: 'export_flow', args: { flow: F }, core: exporter.export, idArg: 'flow',
    ok: { success: true, flow: { sysId: F, name: 'P1 note', type: 'flow', scope: 'global', active: false, status: 'draft' }, manifest, unsupported: [], warnings: [], source: 'processflow' } },
  { tool: 'publish_flow', args: { flow: F, update_set: SET }, core: publisher.publish, idArg: 'flow',
    ok: { flowSysId: F, type: 'flow', via: 'processflow/snapshot', scope: 'global', active: true, masterSnapshot: R, status: 'published', versionRecord: V,
      version: { ...version, type: 'Activate/Publish' }, lease: { status: 'absent' }, captureContext: context, capture: captured, rawResponse: {}, warnings: [] } },
  { tool: 'activate_flow_actions', args: { action_sys_ids: [F] }, core: publisher.activateArtifacts, idArg: 'action_sys_ids',
    ok: { via: 'wfa_fluent', httpStatus: 200, summary: { total: 1, succeeded: 1, failed: 0 }, results: [{ sysId: F, success: true, raw: {} }] } },
  { tool: 'get_flow_health', args: { flow: F }, core: health.getStatus, idArg: 'flow',
    ok: { flow: { sysId: F, name: 'P1 note', type: 'flow' }, ok: true, checks: [{ name: 'Published', ok: true, detail: 'master snapshot set' }] } },
  { tool: 'check_flow_publish_readiness', args: {}, core: health.checkPublishReadiness,
    ok: { ok: true, checks: [{ name: 'wfa_fluent API', ok: true, detail: 'present' }] } },
  { tool: 'explain_flow_run', args: { flow: F, record_table: 'incident', record: 'INC0010001' }, core: why.explain, idArg: 'flow',
    ok: { flow: { sysId: F, name: 'P1 note', type: 'flow', active: true }, record: { table: 'incident', sysId: R, label: 'INC0010001' }, trigger: null,
      state: { ok: true, checks: [] }, tableCoverage: { covered: true, triggerTable: 'incident', ancestors: ['task'] }, condition: { value: 'priority=1', tested: true, matched: false, groups: [] },
      referenceComparisons: [], executions: { count: 0, sampled: 0, hasMore: false, latest: [] }, verdict: 'would_not_run', reasons: ['trigger condition did not match'], interpretation: 'x' } },
  { tool: 'list_flow_executions', args: { flow: F }, core: reporter.listFlowExecutions, idArg: 'flow',
    ok: { success: true, hasMore: false, executions: [{ sysId: CTX, name: 'P1 note', state: 'COMPLETE', createdUtc: '2026-01-01 00:00:00', runTimeMs: 12, sourceRecord: R, errorMessage: null }] } },
  { tool: 'get_flow_execution_report', args: { context_id: CTX }, core: reporter.getFlowExecutionReport, idArg: 'context_id',
    ok: { success: true, execution: { sysId: CTX, name: 'P1 note', kind: 'flow', state: 'ERROR', errorMessage: 'boom' }, version: { isLatest: true }, stepData: { reporting: 'BASIC' }, failedSteps: [{ message: 'boom' }] } },
  { tool: 'test_flow_with_record', args: { flow: F, record_sys_id: R }, core: tester.testFlowWithRecord, idArg: 'record_sys_id',
    ok: { success: true, contextId: CTX, flow: { sysId: F, name: 'P1 note', type: 'flow', scope: 'global' }, dispatched: true, status: 'completed', passed: true,
      execution: { sysId: CTX, state: 'COMPLETE', errorMessage: null, runTimeMs: 40 } } },
  { tool: 'test_subflow', args: { flow: F, inputs: { ticket: 'INC1' } }, core: tester.testSubflow, idArg: 'flow',
    ok: { success: true, contextId: CTX, flow: { sysId: F, name: 'Summary', type: 'subflow', scope: 'global' }, dispatched: true, status: 'accepted' } },
  { tool: 'get_flow_settings', args: { sys_id: F, kind: 'flow' }, core: settings.get, idArg: 'sys_id', ok: { sysId: R, reporting: 'BASIC', logging: '' } },
  { tool: 'set_flow_settings', args: { sys_id: F, kind: 'flow', reporting: 'FULL' }, core: settings.set, idArg: 'sys_id',
    ok: { target: { sysId: F, kind: 'flow' }, before: null, changes: { reporting: 'FULL' }, written: false, verified: null, after: null, notes: [] } },
  { tool: 'copy_flow_verified', args: { source_flow: F, name: 'Copy of P1 note' }, core: copier.copyVerified, idArg: 'source_flow',
    ok: { newFlowSysId: R, version: { ...version, type: 'Save' }, lease: 'released', capture: captured, sourceUnchanged: true, sourceDigest: 'f'.repeat(64), verified: ['trigger types'], notVerified: ['step inputs'] } },
  { tool: 'delete_flow', args: { flow: F, confirm: F }, core: remover.delete, idArg: 'flow',
    ok: { success: true, flow: { sysId: F, name: 'P1 note', active: false, status: 'draft', scope: 'global', scopeName: 'Global' }, owned: { versions: 2 }, remaining: { versions: 0 },
      orphaned: false, snapshots: { attempted: true, found: [], deleted: [], failed: [], remaining: [] }, releasedOwnEditSession: false, updateSetSysId: SET, warnings: [] } },
  { tool: 'get_flow_edit_lock_status', args: { flow: F }, core: safeEdit.readStatus, idArg: 'flow', ok: { canUserEdit: false, currentEditor: null } },
  { tool: 'release_flow_edit_lock', args: { flow: F, confirm: F }, core: safeEdit.releaseOwn, idArg: 'flow',
    ok: { released: true, before: { canUserEdit: true, currentEditor: null }, after: { canUserEdit: false, currentEditor: null } } },
]

const WRITES = new Set(['create_flow', 'update_flow', 'publish_flow', 'activate_flow_actions', 'test_flow_with_record', 'test_subflow', 'set_flow_settings',
  'copy_flow_verified', 'delete_flow', 'release_flow_edit_lock'])

function primeHelpers() {
  // Tools that call a second core method alongside the one under test.
  health.getStoredTrigger.mockResolvedValue({ sysId: R, type: 'record_create', table: 'incident', condition: 'priority=1', inputs: {} })
  safeEdit.readStatus.mockResolvedValue({ canUserEdit: true, currentEditor: null })
}

describe('every flow authoring tool', () => {
  it('covers every registered tool', async () => {
    const { tools: listed } = await client.listTools()
    expect(listed.map((t) => t.name).sort()).toEqual(CASES.map((c) => c.tool).sort())
  })

  it.each(CASES)('$tool registers with its annotation', async ({ tool }) => {
    const { tools: listed } = await client.listTools()
    const t = listed.find((x) => x.name === tool)!
    expect(t.annotations).toEqual(annotationsFor(tool))
    expect(TOOL_ANNOTATIONS[tool].readOnlyHint).toBe(!WRITES.has(tool))
  })

  it.each(CASES.filter((c) => c.idArg))('$tool rejects an invalid sys_id by schema', async ({ tool, args, idArg }) => {
    const bad = idArg === 'action_sys_ids' ? ['nope'] : 'nope'
    const r = await call(tool, { ...args, [idArg!]: bad, ...(args.confirm ? { confirm: bad } : {}) })
    expect(r.isError).toBe(true)
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  it.each(CASES)('$tool formats success', async ({ tool, args, core, ok }) => {
    primeHelpers()
    core.mockResolvedValue(ok)
    const r = await call(tool, args)
    expect(r.isError).toBe(false)
    expect(core).toHaveBeenCalledTimes(1)
    expect(r.text.length).toBeGreaterThan(20)
    // Writes are never replayed after a transport error.
    expect(mockWithConnectionRetry.mock.calls[0][2]).toEqual(WRITES.has(tool) ? { retry: false } : undefined)
  })

  it.each(CASES)('$tool returns isError with the core code on failure', async ({ tool, args, core }) => {
    primeHelpers()
    core.mockRejectedValue(new CoreError('read_failed', 'Flow read failed', { httpStatus: 500 }))
    const r = await call(tool, args)
    expect(r.isError).toBe(true)
    expect(r.text).toContain(`Error (${tool}): read_failed: Flow read failed`)
    expect(r.text).toContain('Detail: HTTP 500')
    expect(r.text).toContain('A read the result depends on failed')
  })

  it.each(CASES)('$tool reports a policy refusal as refused, with nothing sent', async ({ tool, args, core }) => {
    primeHelpers()
    core.mockRejectedValue(new PolicyRefusal('Changing instance data is not permitted in this session (NEX_POLICY_DENY).'))
    const r = await call(tool, args)
    expect(r.isError).toBe(true)
    expect(r.text).toContain(`Error (${tool}): refused by policy: Changing instance data is not permitted`)
    expect(r.text).not.toContain('may have reached')
  })
})

describe('create_flow', () => {
  it('passes the manifest and dry_run, and states what was read back and captured', async () => {
    authoring.createFlowFromManifest.mockResolvedValue(CASES[0].ok)
    const { text } = await call('create_flow', { manifest, update_set: SET })
    expect(authoring.createFlowFromManifest).toHaveBeenCalledWith(manifest, { dryRun: false })
    expect(text).toContain(`Created flow P1 note (${F}) as a draft`)
    expect(text).toContain('Read back and verified')
    expect(text).toContain(`Version: Autosave ${V} (read back`)
    expect(text).toContain('Edit lock: released.')
    expect(text).toContain(`Capture: captured in update set STORY-1 work (${SET})`)
  })

  it('warns, not fails, on a capture other than captured', async () => {
    authoring.createFlowFromManifest.mockResolvedValue({ ...(CASES[0].ok as any), capture: { ...captured, status: 'missing', diagnosis: 'No row yet' } })
    const r = await call('create_flow', { manifest, update_set: SET })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('Warning: capture missing in update set STORY-1 work')
    expect(r.text).toContain('Re-check with inspect_update_set')
  })

  it('refuses before writing when the current update set is not the expected one', async () => {
    const r = await call('create_flow', { manifest, update_set: 'f'.repeat(32) })
    expect(r.isError).toBe(true)
    expect(r.text).toContain(`the current update set is STORY-1 work (${SET})`)
    expect(r.text).toContain('Nothing was written')
    expect(authoring.createFlowFromManifest).not.toHaveBeenCalled()
    authoring.createFlowFromManifest.mockResolvedValue(CASES[0].ok)
    expect((await call('create_flow', { manifest, update_set: SET })).isError).toBe(false)
  })

  it('reports a dry run as nothing written', async () => {
    authoring.createFlowFromManifest.mockResolvedValue({ success: true, stage: 'planned', name: 'P1 note', type: 'flow', warnings: [],
      plan: { steps: [{ kind: 'action', order: '1', name: 'Log' }], trigger: { definition: { name: 'Created' }, condition: 'priority=1' }, warnings: [] } })
    const { text } = await call('create_flow', { manifest, dry_run: true, update_set: SET })
    expect(authoring.createFlowFromManifest).toHaveBeenCalledWith(manifest, { dryRun: true })
    expect(text).toContain('planned, nothing was written. 1 step(s), trigger Created')
  })

  it('names what happened to the draft after a failure', async () => {
    authoring.createFlowFromManifest.mockResolvedValue({ success: false, stage: 'content_saved', name: 'P1 note', type: 'flow', flowSysId: F,
      draftDisposition: 'kept', contentOutcome: 'unknown', errorMessage: 'read-back failed', warnings: [] })
    const r = await call('create_flow', { manifest, update_set: SET })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('stopped at stage content_saved: read-back failed')
    expect(r.text).toContain('The draft was kept')
    expect(r.text).toContain(`Draft sys_id: ${F}`)
  })

  it('refuses a prototype key in the manifest by schema', async () => {
    const r: any = await client.callTool({ name: 'create_flow', arguments: JSON.parse('{"manifest":{"__proto__":{"x":1}}}') })
    expect(r.isError).toBe(true)
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })
})

describe('plan_flow_update and update_flow', () => {
  it('plans as a preview, and writes only from update_flow', async () => {
    updater.updateFlowFromManifest.mockResolvedValue(CASES[1].ok)
    const plan = await call('plan_flow_update', { flow: F, manifest: { trigger: { condition: 'priority=2' } } })
    expect(updater.updateFlowFromManifest).toHaveBeenCalledWith(F, { trigger: { condition: 'priority=2' } }, { preview: true, allowPublished: false })
    expect(plan.text).toContain('1 change(s). Nothing was locked or written.')
    expect(plan.text).toContain('"after": "priority=2"')

    updater.updateFlowFromManifest.mockResolvedValue(CASES[2].ok)
    const upd = await call('update_flow', { flow: F, manifest: { trigger: { condition: 'priority=2' } }, allow_published: true, update_set: SET })
    expect(updater.updateFlowFromManifest).toHaveBeenLastCalledWith(F, { trigger: { condition: 'priority=2' } }, { preview: false, allowPublished: true })
    expect(upd.text).toContain('1 change(s) written')
    expect(upd.text).toContain('every other part is as before')
    expect(upd.text).toContain('Edit lock: released.')
    expect(upd.text).toContain('Capture: captured')
  })

  it('reports the runtime preservation of a published flow', async () => {
    updater.updateFlowFromManifest.mockResolvedValue({ ...(CASES[2].ok as any),
      runtime: { verified: true, before: {}, after: {}, designTimeChanges: [{ field: 'status', before: 'published', after: 'draft', reason: 'checkout' }] } })
    const { text } = await call('update_flow', { flow: F, manifest: {}, allow_published: true, update_set: SET })
    expect(text).toContain('runtime state')
    expect(text).toContain('Design-time change: status published -> draft.')
  })

  it('on a published flow without allow_published returns the refusal naming the option', async () => {
    updater.updateFlowFromManifest.mockRejectedValue(new CoreError('flow_published', 'The flow is published.', undefined))
    const r = await call('update_flow', { flow: F, manifest: { trigger: { condition: 'priority=2' } }, update_set: SET })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('flow_published')
    expect(r.text).toContain('allow_published: true')
  })

  it('reports an incomplete update with its stage and lock', async () => {
    const e: any = new CoreError('update_incomplete', 'Update incomplete: changes may already be persisted.')
    e.stage = 'patch_acknowledged'; e.lock = 'released'; e.problems = [{ path: 'actions[x].inputs.log_message', message: 'differs' }]
    updater.updateFlowFromManifest.mockRejectedValue(e)
    const r = await call('update_flow', { flow: F, manifest: {}, update_set: SET })
    expect(r.text).toContain('stage patch_acknowledged; edit lock released; read-back problems at actions[x].inputs.log_message')
    expect(r.text).toContain('may already be saved')
  })

  it('writes nothing for an unchanged manifest', async () => {
    updater.updateFlowFromManifest.mockResolvedValue({ ...(CASES[2].ok as any), unchanged: true, version: null, lock: 'not_acquired', changes: [] })
    expect((await call('update_flow', { flow: F, manifest, update_set: SET })).text).toContain('nothing was locked or written')
  })
})

describe('export_flow', () => {
  const pin = (where: string) => ({ name: 'pin', parameter: { type: 'password2' }, value: { value: `SYNTH-${where}` } })
  it.each([false, true])('masks flattened inputs from the real exporter (for_create=%s)', async (for_create) => {
    const exported = exportDefinitionToManifest({
      id: F, name: 'P1 note', triggerInstances: [{ type: 'record_create', inputs: [
        { name: 'table', value: 'incident' }, { name: 'condition', value: 'priority=1^EQ' }, pin('trigger'),
      ] }],
      actionInstances: [
        { order: 1, name: 'Notify', inputs: [pin('action'), { name: 'url', parameter: { type: 'string' }, value: { value: 'https://x' } }] },
        { order: 4, name: 'Recover', parent: 'catch', inputs: [pin('handler')] },
      ],
      subFlowInstances: [{ order: 2, name: 'Child', inputs: [pin('call')] }],
      flowLogicInstances: [{ order: 0, name: 'Top Level Try' }, { order: 3, name: 'Top Level Catch', id: 'catch' }],
    }, {}, { maskSensitive: true })
    exporter.export.mockResolvedValue({ success: true, source: 'processflow', ...exported })
    const { text, isError } = await call('export_flow', { flow: F, action_type_by: 'name', scope: 'global', for_create })
    expect(isError).toBe(false)
    expect(exporter.export).toHaveBeenCalledWith(F, { scope: 'global', actionTypeBy: 'name', maskSensitive: true })
    expect(exporter.export).toHaveBeenCalledTimes(1)
    expect(authoring.readFlowDefinition).not.toHaveBeenCalled()
    expect(text).not.toContain('SYNTH-')
    expect(text).toContain('4 credential-like value(s)')
    expect(text).toContain(`Do not pass this document back to ${for_create ? 'create_flow' : 'update_flow'} as it is`)
    const { manifest: m } = fenced(text) as any
    const inputs = { pin: '[redacted]' }
    expect(m.trigger).toEqual({ type: 'record_create', table: 'incident', condition: 'priority=1', inputs })
    expect(m.actions[0]).toEqual({ type: 'Notify', order: 1, inputs: { ...inputs, url: 'https://x' } })
    expect(m.subflows).toEqual([{ order: 2, subflow: 'Child', inputs }])
    expect(for_create ? m.errorHandling.actions[0] : m.actions[1]).toMatchObject({ type: 'Recover', inputs })
    expect(text).toContain('Masked by field type or name: trigger input "pin"')
  })

  it.each([false, true])('masks subflow defaults even when only the version payload knew the type (for_create=%s)', async (for_create) => {
    const exported = exportDefinitionToManifest({ id: F, name: 'Sub', type: 'subflow', inputs: [
      { name: 'pin', type_label: 'Password (2 Way Encrypted)', default_value: 'SYNTH-pin' },
      { name: 'count', type: 'integer', defaultValue: '3' },
    ], outputs: [{ name: 'code', internal_type: 'password2', defaultValue: 'SYNTH-code' }] }, {}, { maskSensitive: true })
    exporter.export.mockResolvedValue({ success: true, source: 'version_payload', ...exported })
    const { text } = await call('export_flow', { flow: F, for_create })
    expect(authoring.readFlowDefinition).not.toHaveBeenCalled()
    expect(text).not.toContain('SYNTH-')
    expect(text).toContain('2 credential-like value(s)')
    const { manifest: m } = fenced(text) as any
    expect(m.inputs).toEqual([{ name: 'pin', defaultValue: '[redacted]' }, { name: 'count', type: 'integer', defaultValue: '3' }])
    expect(m.outputs[0].defaultValue).toBe('[redacted]')
  })
})

describe('publish_flow', () => {
  it('says the flow now runs, and what was read back', async () => {
    publisher.publish.mockResolvedValue(CASES[4].ok)
    const { text } = await call('publish_flow', { flow: F, update_set: SET })
    expect(publisher.publish).toHaveBeenCalledWith({ flowSysId: F })
    expect(text).toContain('it now runs on its trigger')
    expect(text).toContain(`Read back: active, master snapshot ${R}`)
    expect(text).toContain('Edit lock: none held')
    const { tools: listed } = await client.listTools()
    expect(listed.find((t) => t.name === 'publish_flow')!.description).toContain('starts running on its trigger')
  })
})

describe('explain_flow_run', () => {
  it('rejects a malformed table or record before any call', async () => {
    for (const args of [{ record_table: 'incident;drop', record: 'INC1' }, { record_table: 'incident', record: 'INC1^ORactive=true' }, { record_table: 'incident', record: 'a\nb' }]) {
      expect((await call('explain_flow_run', { flow: F, ...args })).isError).toBe(true)
    }
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  it('maps the options and leads with the verdict', async () => {
    why.explain.mockResolvedValue(CASES[8].ok)
    const { text } = await call('explain_flow_run', { flow: F, record_table: 'incident', record: 'INC0010001', context_limit: 5 })
    expect(why.explain).toHaveBeenCalledWith({ flow: F, recordTable: 'incident', record: 'INC0010001', contextLimit: 5 })
    expect(text).toMatch(/^Verdict: would_not_run/)
    expect(text).toContain('trigger condition did not match')
  })
})

describe('test runs', () => {
  it('maps wait and timeout, and reports a failed run as an error with the next step', async () => {
    tester.testFlowWithRecord.mockResolvedValue({ ...(CASES[11].ok as any), passed: false, execution: { sysId: CTX, state: 'ERROR', errorMessage: 'step failed', runTimeMs: 5 } })
    const r = await call('test_flow_with_record', { flow: F, record_sys_id: R, wait: true, timeout_seconds: 30 })
    expect(tester.testFlowWithRecord).toHaveBeenCalledWith({ flowId: F, recordSysId: R, wait: true, timeoutSeconds: 30 })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('ERROR, 5 ms, NOT passed: step failed')
    expect(r.text).toContain(`get_flow_execution_report on ${CTX}`)
  })

  it('says whether a failed dispatch may have started', async () => {
    tester.testSubflow.mockResolvedValue({ success: false, errorMessage: 'Subflow inputs invalid; subflow was not dispatched', dispatched: false })
    expect((await call('test_subflow', { flow: F })).text).toContain('It was not dispatched: nothing ran.')
    expect(tester.testSubflow).toHaveBeenCalledWith({ flowId: F, inputs: {}, wait: false, timeoutSeconds: 45 })
  })
})

describe('settings', () => {
  it('set_flow_settings requires a level', async () => {
    const r = await call('set_flow_settings', { sys_id: F, kind: 'flow' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('give reporting or logging')
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  it('previews by default and writes only with confirm', async () => {
    settings.set.mockResolvedValue(CASES[14].ok)
    const preview = await call('set_flow_settings', { sys_id: F, kind: 'flow', reporting: 'FULL' })
    expect(settings.set).toHaveBeenCalledWith({ sysId: F, kind: 'flow' }, { reporting: 'FULL', write: false })
    expect(preview.text).toContain('Preview: nothing was written')
    settings.set.mockResolvedValue({ ...(CASES[14].ok as any), written: true, verified: true, after: { sysId: R, reporting: 'FULL', logging: '' } })
    const written = await call('set_flow_settings', { sys_id: F, kind: 'flow', reporting: 'FULL', confirm: true })
    expect(settings.set).toHaveBeenLastCalledWith({ sysId: F, kind: 'flow' }, { reporting: 'FULL', write: true })
    expect(written.text).toContain('Written and read back: reporting FULL')
    expect(written.text).toContain('Capture: not claimed')
  })
})

describe('confirmations', () => {
  it('release_flow_edit_lock and delete_flow refuse when confirm differs from flow', async () => {
    for (const tool of ['release_flow_edit_lock', 'delete_flow']) {
      const r = await call(tool, { flow: F, confirm: R })
      expect(r.isError).toBe(true)
      expect(r.text).toContain('confirm must repeat flow exactly. Nothing was sent.')
    }
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  it('never releases another user\'s lock', async () => {
    safeEdit.readStatus.mockResolvedValue({ canUserEdit: false, currentEditor: 'abel.tuter' })
    const r = await call('release_flow_edit_lock', { flow: F, confirm: F })
    expect(r.text).toContain('abel.tuter has the flow open')
    expect(safeEdit.releaseOwn).not.toHaveBeenCalled()
  })

  it('delete_flow passes allow_active and snapshot removal', async () => {
    remover.delete.mockResolvedValue(CASES[16].ok)
    const { text } = await call('delete_flow', { flow: F, confirm: F, allow_active: true, keep_snapshots: true })
    expect(remover.delete).toHaveBeenCalledWith({ flowSysId: F, allowActive: true, removeSnapshots: false })
    expect(text).toContain('read back as gone')
    expect(text).toContain(`DELETE row in ${SET} (not verified)`)
  })

  it('copy_flow_verified maps the options and names a partial copy on failure', async () => {
    copier.copyVerified.mockRejectedValue(new CoreError('copy_incomplete', 'Copy stopped at save.', { stage: 'save', newFlowSysId: R }))
    const r = await call('copy_flow_verified', { source_flow: F, name: 'Copy', target_scope: 'global' })
    expect(copier.copyVerified).toHaveBeenCalledWith({ sourceFlowId: F, name: 'Copy', targetScope: 'global' })
    expect(r.text).toContain(`Detail: stage save; copy ${R}`)
    expect(r.text).toContain('remove it with delete_flow')
  })
})

/** The JSON between a result's data fence markers. */
const fenced = (text: string): unknown => {
  const m = /\[data (\w+)\][^\n]*\n([\s\S]*)\n\[end \1\]/.exec(text)
  expect(m).not.toBeNull()
  return JSON.parse(m![2])
}

describe('values that reach an encoded query are refused before any request', () => {
  it.each([
    'javascript:gs.getUserID()', 'JavaScript:gs.log(1)', ' javascript:x', 'INC1^ORactive=true', 'INC1=1', 'INC 0010001', 'INC1\n', 'a:b', '',
  ])('explain_flow_run refuses record %j', async (record) => {
    const r = await call('explain_flow_run', { flow: F, record_table: 'incident', record })
    expect(r.isError).toBe(true)
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
    expect(why.explain).not.toHaveBeenCalled()
  })

  it.each([R, 'INC0010001', 'KB0001.v2', 'CHG-12_3'])('explain_flow_run accepts record %j', async (record) => {
    why.explain.mockResolvedValue(CASES[8].ok)
    expect((await call('explain_flow_run', { flow: F, record_table: 'incident', record })).isError).toBe(false)
    expect(why.explain).toHaveBeenCalledWith({ flow: F, recordTable: 'incident', record })
  })

  it('explain_flow_run tells the model what a record may be', async () => {
    const { tools: listed } = await client.listTools()
    const schema: any = listed.find((t) => t.name === 'explain_flow_run')!.inputSchema
    expect(schema.properties.record.description).toContain("letters, digits, '-', '_' and '.' only")
  })

  it.each(['javascript:gs.getUserID()', 'Copy javascript: x', 'a^b'])('copy_flow_verified refuses name %j', async (name) => {
    const r = await call('copy_flow_verified', { source_flow: F, name })
    expect(r.isError).toBe(true)
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  it('copy_flow_verified\'s name pattern, as a client sees it in the JSON Schema (no flags), accepts a name and refuses the rest', async () => {
    const { tools: listed } = await client.listTools()
    const schema: any = listed.find((t) => t.name === 'copy_flow_verified')!.inputSchema
    const pattern = new RegExp(schema.properties.name.pattern)
    for (const ok of ['Copy', 'P1 note (copy) — été', 'Java script: notes']) expect(pattern.test(ok)).toBe(true)
    for (const no of ['Copy\u0007', 'a\nb', 'x\u007f', 'y\u0085', 'a^b', 'javascript:x', 'JavaScript :x', 'Copy JAVASCRIPT:1']) expect(pattern.test(no)).toBe(false)
    expect((await call('copy_flow_verified', { source_flow: F, name: 'Copy\u0001' })).isError).toBe(true)
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  const bad: Array<[string, Record<string, unknown>]> = [
    ['name', { ...manifest, name: 'javascript:gs.getUserID()' }],
    ['action type', { ...manifest, actions: [{ type: 'Log^ORname=x' }] }],
    ['trigger table', { ...manifest, trigger: { ...manifest.trigger, table: 'javascript:x' } }],
    ['subflow', { name: 'S', scope: 'global', type: 'subflow', subflows: [{ subflow: 'JAVASCRIPT : gs.log(1)' }] }],
    ['stage set', { ...manifest, stageTemplate: 'javascript:1' }],
  ]
  it.each(bad)('create_flow, plan_flow_update and update_flow refuse a manifest whose %s is query-capable', async (_what, m) => {
    for (const [tool, args] of [['create_flow', { manifest: m, update_set: SET }], ['create_flow', { manifest: m, update_set: SET, dry_run: true }],
      ['plan_flow_update', { flow: F, manifest: m }], ['update_flow', { flow: F, manifest: m, update_set: SET }]] as const) {
      const r = await call(tool, args)
      expect(r.isError).toBe(true)
      expect(r.text).toContain('invalid_input')
      expect(r.text).toContain('Nothing was sent.')
    }
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  it('a manifest whose step inputs mention javascript: is still accepted (content, not a lookup)', async () => {
    authoring.createFlowFromManifest.mockResolvedValue(CASES[0].ok)
    const m = { ...manifest, actions: [{ type: 'Run Script', inputs: { script: 'var x = "javascript:";' } }] }
    expect((await call('create_flow', { manifest: m, update_set: SET })).isError).toBe(false)
  })
})

describe('update set is required where capture matters', () => {
  it('create_flow and publish_flow require update_set in their schema', async () => {
    const { tools: listed } = await client.listTools()
    for (const tool of ['create_flow', 'publish_flow']) {
      expect((listed.find((t) => t.name === tool)!.inputSchema as any).required).toContain('update_set')
      expect((await call(tool, tool === 'create_flow' ? { manifest } : { flow: F })).isError).toBe(true)
    }
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  it('update_flow requires update_set unless preview, and points read-only callers at plan_flow_update', async () => {
    const r = await call('update_flow', { flow: F, manifest: {} })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('give update_set')
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
    updater.updateFlowFromManifest.mockResolvedValue(CASES[1].ok)
    expect((await call('update_flow', { flow: F, manifest: {}, preview: true })).isError).toBe(false)
    const { tools: listed } = await client.listTools()
    expect(listed.find((t) => t.name === 'update_flow')!.description).toContain('plan_flow_update, the read-only tool')
  })
})

describe('descriptions', () => {
  it('delete_flow says only another user\'s session refuses it, and that the caller\'s own is released', async () => {
    const { tools: listed } = await client.listTools()
    const d = listed.find((t) => t.name === 'delete_flow')!.description!
    expect(d).toContain('ANOTHER user')
    expect(d).toContain('your own edit session on it')
    expect(d).toContain('is released first')
  })

  it('activate_flow_actions says the script fallback needs execute', async () => {
    const { tools: listed } = await client.listTools()
    expect(listed.find((t) => t.name === 'activate_flow_actions')!.description).toContain('needs execute')
  })
})

describe('outcomes of failed writes', () => {
  it('a test result with no proof of non-dispatch is an unknown outcome', async () => {
    tester.testFlowWithRecord.mockResolvedValue({ success: false, errorMessage: 'Flow test dispatch failed: socket hang up', dispatched: true })
    const r = await call('test_flow_with_record', { flow: F, record_sys_id: R })
    expect(r.text).toContain('Outcome unknown')
    expect(r.text).not.toMatch(/nothing ran/i)
    tester.testFlowWithRecord.mockResolvedValue({ success: false, errorMessage: 'odd' })
    expect((await call('test_flow_with_record', { flow: F, record_sys_id: R })).text).toContain('Outcome unknown')
  })

  it('a coded failure of a write keeps the may-have-written warning unless the code states the outcome', async () => {
    publisher.publish.mockRejectedValue(new CoreError('scope_unknown', 'no scope'))
    expect((await call('publish_flow', { flow: F, update_set: SET })).text).toContain('may have reached the instance')
    publisher.publish.mockRejectedValue(new CoreError('publish_outcome_unknown', 'no answer'))
    const unknown = await call('publish_flow', { flow: F, update_set: SET })
    expect(unknown.text).toContain('the flow may be published')
    expect(unknown.text).not.toContain('may have reached the instance')
  })

  it('an activation refused without a status says it may have published', async () => {
    publisher.activateArtifacts.mockRejectedValue(new CoreError('publish_rejected', 'rejected', { providerMessage: 'ECONNRESET' }))
    expect((await call('activate_flow_actions', { action_sys_ids: [F] })).text).toContain('the publish may have happened')
  })
})

describe('structured credential redaction', () => {
  it('test_subflow masks outputs named like credentials and keeps valid JSON', async () => {
    tester.testSubflow.mockResolvedValue({ ...(CASES[12].ok as any), status: 'completed', passed: true,
      execution: { sysId: CTX, state: 'COMPLETE', errorMessage: null, runTimeMs: 3 },
      outputs: { access_token: { value: 'tok-SYNTH-9', hasValue: true }, refresh_token: 'rt-SYNTH-8', ticket: { value: 'INC1', hasValue: true }, pin: { value: 'pin-SYNTH-7', displayValue: 'pin-SYNTH-7' } },
      sensitiveOutputs: ['pin'] })
    const { text } = await call('test_subflow', { flow: F, wait: true })
    expect(text).not.toContain('tok-SYNTH-9')
    expect(text).not.toContain('rt-SYNTH-8')
    expect(text).not.toContain('pin-SYNTH-7')
    expect(fenced(text)).toEqual({ access_token: '[redacted]', refresh_token: '[redacted]', ticket: { value: 'INC1', hasValue: true }, pin: '[redacted]' })
    expect(text).toContain('3 credential-like value(s)')
  })

  it.each([['plan_flow_update', {}], ['update_flow', { preview: true }]])('%s masks a changed field map that holds a credential field, as the real planner reports it', async (tool, args) => {
    const plan = await planFlowUpdate({ id: F, name: 'Flow', type: 'flow', scope: 'global', triggerInstances: [], actionInstances: [{ id: R, order: '1', uiUniqueIdentifier: 'ui-1',
      actionTypeSysId: V, actionType: { name: 'Create Record' }, inputs: [{ name: 'values', parameter: { type: 'template_value' }, value: 'name=Bob^user_password=old-SYNTH-7' }] }] },
      { actions: [{ order: 1, inputs: { values: { name: 'Al', user_password: 'new-SYNTH-8' } } }] })
    updater.updateFlowFromManifest.mockResolvedValue({ ...(CASES[1].ok as any), changes: plan.changes, plan })
    const { text } = await call(tool, { flow: F, manifest: { actions: [] }, ...args })
    expect(text).not.toContain('SYNTH')
    expect((fenced(text) as any).changes[0]).toMatchObject({ input: 'values', before: '[redacted]', after: '[redacted]' })
  })

  it('get_flow_health keeps the table and condition and withholds the values of untyped trigger inputs', async () => {
    health.getStatus.mockResolvedValue(CASES.find((c) => c.tool === 'get_flow_health')!.ok)
    health.getStoredTrigger.mockResolvedValue({ sysId: R, triggerType: 'record_create', table: 'incident', condition: 'priority=1', inputsDecoded: true,
      inputs: { table: 'incident', condition: 'priority=1', region: 'pw-SYNTH-9', empty: '' } })
    const { text } = await call('get_flow_health', { flow: F })
    expect(text).not.toContain('SYNTH')
    expect(text).toContain('"inputs":{"table":"incident","condition":"priority=1","region":"[redacted]","empty":""}')
  })

  it('test_subflow shows no output value when core classified nothing', async () => {
    tester.testSubflow.mockResolvedValue({ ...(CASES[12].ok as any), outputs: { note: { value: 'x-SYNTH' } } })
    const { text } = await call('test_subflow', { flow: F, wait: true })
    expect(fenced(text)).toEqual({ note: '[redacted]' })
  })

  it.each([
    ['create_flow', { update_set: SET }], ['create_flow', { update_set: SET, dry_run: true }], ['plan_flow_update', { flow: F }],
    ['update_flow', { flow: F, preview: true }], ['update_flow', { flow: F, update_set: SET }],
  ])('%s %j refuses a manifest with a [redacted] placeholder before connecting', async (tool, args) => {
    for (const value of ['[redacted]', 'name=Bob^user_password=[redacted]^name=Al', 'token: [redacted] in a note']) {
      const r = await call(tool, { ...args, manifest: { ...manifest, actions: [{ type: 'Log', inputs: { values: value } }] } })
      expect(r.isError).toBe(true)
      expect(r.text).toContain('contains a [redacted] placeholder')
      expect(r.text).toContain('Nothing was sent')
    }
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  it('descriptions say where the update set is not checked', async () => {
    const { tools: listed } = await client.listTools()
    const about = (name: string) => listed.find((t) => t.name === name)!.description
    expect(about('activate_flow_actions')).toContain('no update_set parameter')
    expect(about('copy_flow_verified')).toContain('If omitted, no expected ID is checked')
  })

  it('export_flow masks a credential input and never offers the redacted manifest for resubmission as-is', async () => {
    exporter.export.mockResolvedValue({ ...(CASES[3].ok as any),
      manifest: { ...manifest, actions: [{ type: 'REST', inputs: { password: 'pw-SYNTH-7', client_secret: { value: 'cs-SYNTH-6' }, url: 'https://x' } }] } })
    const { text } = await call('export_flow', { flow: F })
    expect(text).not.toContain('pw-SYNTH-7')
    expect(text).not.toContain('cs-SYNTH-6')
    const doc: any = fenced(text)
    expect(doc.manifest.actions[0].inputs).toEqual({ password: '[redacted]', client_secret: '[redacted]', url: 'https://x' })
    expect(text).toContain('Do not pass this document back to update_flow as it is')
  })

  // The shapes core's FlowUpdatePlanner gives a change: {component, order, type, input, before, after}.
  const coreChanges = [
    { component: 'action', order: 1, type: 'REST Step', input: 'password', sensitive: true, before: 'old-SYNTH-1', after: 'new-SYNTH-2' },
    { component: 'subflow', order: 2, type: 'Login', input: 'client_secret', before: { value: 'old-SYNTH-3' }, after: 'new-SYNTH-4' },
    { component: 'input', input: 'api_key', before: 'old-SYNTH-5', after: 'new-SYNTH-6' },
    { component: 'action', order: 3, type: 'Log', input: 'message', before: 'hello', after: 'bye' },
  ]
  const secrets = ['old-SYNTH-1', 'new-SYNTH-2', 'old-SYNTH-3', 'new-SYNTH-4', 'old-SYNTH-5', 'new-SYNTH-6']
  const checkChanges = (text: string) => {
    for (const v of secrets) expect(text).not.toContain(v)
    const doc: any = fenced(text)
    expect(doc.changes[0]).toEqual({ component: 'action', order: 1, type: 'REST Step', input: 'password', sensitive: true, before: '[redacted]', after: '[redacted]' })
    expect(doc.changes[1].before).toBe('[redacted]')
    expect(doc.changes[2]).toEqual({ component: 'input', input: 'api_key', before: '[redacted]', after: '[redacted]' })
    expect(doc.changes[3]).toEqual(coreChanges[3])
    expect(text).toContain('6 credential-like value(s)')
  }

  it('plan_flow_update masks the before and after of a change to a credential input', async () => {
    updater.updateFlowFromManifest.mockResolvedValue({ ...(CASES[1].ok as any), changes: coreChanges })
    checkChanges((await call('plan_flow_update', { flow: F, manifest: { actions: [{ order: 1, inputs: { password: 'new-SYNTH-2' } }] } })).text)
  })

  it('update_flow masks the before and after of a change to a credential input', async () => {
    updater.updateFlowFromManifest.mockResolvedValue({ ...(CASES[2].ok as any), changes: coreChanges })
    checkChanges((await call('update_flow', { flow: F, manifest: { actions: [{ order: 1, inputs: { password: 'new-SYNTH-2' } }] }, update_set: SET })).text)
  })

  it.each([['field', { field: 'password', operation: '=', value: 'v-SYNTH-7' }], ['inputName', { inputName: 'token', value: 'v-SYNTH-7' }],
    ['element', { element: 'client_secret', displayValue: 'v-SYNTH-7' }], ['key', { key: 'api_key', value: 'v-SYNTH-7' }],
    ['type', { name: 'neutral', type: 'Password2', default_value: 'v-SYNTH-7' }]] as const)('masks a value beside a credential named by %s', async (_by, entry) => {
    exporter.export.mockResolvedValue({ ...(CASES[3].ok as any), manifest: { ...manifest, notes: [entry] } })
    const { text } = await call('export_flow', { flow: F })
    expect(text).not.toContain('v-SYNTH-7')
    expect(text).toContain('1 credential-like value(s)')
  })

  // A saved subflow with a password2 input under a neutral name; core's change entry for it carries no field type.
  const subflowDefinition = (pinLabel: string) => ({
    id: F, name: 'Sub', type: 'subflow', scope: 'global', status: 'draft', outputs: [], actions: [], flowLogics: [], subflows: [], triggerInstances: [],
    inputs: [
      { id: R, name: 'pin', label: pinLabel, type: 'password2', type_label: 'Password (2 Way Encrypted)', order: 1, mandatory: false, defaultValue: 'old-SYNTH-10' },
      { id: V, name: 'count', label: 'Count', type: 'integer', type_label: 'Integer', order: 2, mandatory: false, defaultValue: '3' },
    ],
  })
  const labelOnly = { inputs: [{ name: 'pin', label: 'PIN code' }, { name: 'count', defaultValue: '5' }] }
  const planned = async (_flow: unknown, m: unknown, options: any) => {
    const plan = await planFlowUpdate(subflowDefinition('PIN'), m)
    const base = { flow: { ...flowRow, name: 'Sub' }, unchanged: plan.unchanged, warnings: [], changes: plan.changes, keptSteps: plan.keptSteps, keptValues: plan.keptValues, plan }
    return options.preview
      ? { ...base, preview: true, version: null, lock: 'not_acquired' }
      : { ...base, preview: false, version, lock: 'released', captureContext: context, capture: captured, definition: subflowDefinition('PIN code') }
  }
  const checkSubflowInputs = (text: string) => {
    expect(text).not.toContain('old-SYNTH-10')
    const doc: any = fenced(text)
    expect(doc.changes).toEqual([
      { component: 'input', input: 'pin', sensitive: true, before: '[redacted]', after: '[redacted]' },
      { component: 'input', input: 'count', before: '3', after: '5' },
    ])
    expect(text).toContain('2 credential-like value(s)')
  }

  it('the real planner gives a label-only change of a password input its saved default (the shape this guards)', async () => {
    const plan = await planFlowUpdate(subflowDefinition('PIN'), labelOnly)
    expect(plan.changes[0]).toEqual({ component: 'input', input: 'pin', sensitive: true, before: 'old-SYNTH-10', after: 'old-SYNTH-10' })
  })

  it('plan_flow_update never shows the saved default of a password input whose label alone changes', async () => {
    updater.updateFlowFromManifest.mockImplementation(planned)
    checkSubflowInputs((await call('plan_flow_update', { flow: F, manifest: labelOnly })).text)
  })

  it.each([['a preview', { preview: true }], ['a write', { update_set: SET }]] as const)(
    'update_flow never shows the saved default of a password input whose label alone changes (%s)', async (_what, extra) => {
      updater.updateFlowFromManifest.mockImplementation(planned)
      const { text, isError } = await call('update_flow', { flow: F, manifest: labelOnly, ...extra })
      expect(isError).toBe(false)
      checkSubflowInputs(text)
    })

  it('masks a subflow input change whose field type is not known, and keeps a deleted field\'s id', async () => {
    updater.updateFlowFromManifest.mockResolvedValue({ ...(CASES[1].ok as any), changes: [
      { component: 'output', input: 'code', sensitive: true, before: 'old-SYNTH-11', after: 'new-SYNTH-12' },
      { component: 'input', input: 'gone', before: R, after: null },
    ], plan: { patch: { flowId: F, inputs: { delete: [R] } }, reduced: { deleteInputs: ['gone'] } } })
    const { text } = await call('plan_flow_update', { flow: F, manifest: { deleteInputs: ['gone'] } })
    expect(text).not.toContain('SYNTH-1')
    expect(fenced(text).changes).toEqual([
      { component: 'output', input: 'code', sensitive: true, before: '[redacted]', after: '[redacted]' },
      { component: 'input', input: 'gone', before: R, after: null },
    ])
  })

  // A type change without a default: core keeps the saved (password) default as the new one.
  const retyped = { inputs: [{ name: 'pin', type: 'string', type_label: 'String' }] }
  it('the real planner carries the saved default of a password input over a type change without a default', async () => {
    const plan = await planFlowUpdate(subflowDefinition('PIN'), retyped)
    expect(plan.changes).toEqual([{ component: 'input', input: 'pin', sensitive: true, before: 'old-SYNTH-10', after: 'old-SYNTH-10' }])
  })

  const modes = [['plan_flow_update', {}], ['update_flow', { preview: true }], ['update_flow', { update_set: SET }]] as const
  it.each(modes)('%s masks both sides of a password retype even with a new plain default (%j)', async (tool, extra) => {
    updater.updateFlowFromManifest.mockImplementation(planned)
    for (const input of [retyped.inputs[0], { ...retyped.inputs[0], defaultValue: 'plain-1' }]) {
      const { text, isError } = await call(tool, { flow: F, manifest: { inputs: [input] }, ...extra })
      expect(isError).toBe(false)
      expect(text).not.toContain('old-SYNTH-10')
      expect(text).not.toContain('plain-1')
      expect(fenced(text).changes).toEqual([{ component: 'input', input: 'pin', sensitive: true, before: '[redacted]', after: '[redacted]' }])
      expect(text).toContain('2 credential-like value(s)')
    }
  })

  // A saved flow whose action and subflow steps have a password2 input under a neutral name.
  const stepDefinition = () => ({
    id: F, name: 'Flow', type: 'flow', scope: 'global', status: 'draft', inputs: [], outputs: [], flowLogicInstances: [], flowVariables: [],
    triggerInstances: [{ id: CTX, inputs: [{ name: 'region', value: { value: 'trigger-SYNTH-24' }, parameter: { type: 'password2' } }] }],
    actionInstances: [{ id: V, order: '1', uiUniqueIdentifier: 'u1', parent: '', actionTypeSysId: CTX, actionType: { name: 'Login', id: CTX },
      inputs: [{ name: 'pin', value: { value: 'demo-SYNTH-20' }, displayValue: { value: 'demo-SYNTH-20' }, parameter: { type: 'password2' } },
        { name: 'log_level', value: { value: 'info' }, displayValue: { value: 'info' }, parameter: { type: 'choice' } }] }],
    subFlowInstances: [{ id: R, order: '2', uiUniqueIdentifier: 'u2', parent: '', subflowSysId: SET, subFlow: { name: 'Sub', id: SET },
      inputs: [{ id: 'i1', name: 'code', value: { value: 'sub-SYNTH-21' }, displayValue: { value: 'sub-SYNTH-21' }, parameter: { type: 'password2' } },
        { id: 'i2', name: 'note', value: { value: 'n1' }, displayValue: { value: 'n1' }, parameter: { type: 'string' } }] }],
  })
  const stepManifest = { trigger: { inputs: { region: 'new-SYNTH-25' } }, actions: [{ order: 1, inputs: { pin: 'new-SYNTH-22', log_level: 'warn' } }], subflows: [{ order: 2, inputs: { code: 'new-SYNTH-23', note: 'n2' } }] }
  const plannedSteps = async (_flow: unknown, m: unknown, options: any) => {
    const plan = await planFlowUpdate(stepDefinition(), m)
    const base = { flow: { ...flowRow, name: 'Flow' }, unchanged: plan.unchanged, warnings: [], changes: plan.changes, keptSteps: plan.keptSteps, keptValues: plan.keptValues, plan }
    return options.preview
      ? { ...base, preview: true, version: null, lock: 'not_acquired' }
      : { ...base, preview: false, version, lock: 'released', captureContext: context, capture: captured, definition: stepDefinition() }
  }
  const stepSecrets = ['demo-SYNTH-20', 'sub-SYNTH-21', 'new-SYNTH-22', 'new-SYNTH-23', 'trigger-SYNTH-24', 'new-SYNTH-25']

  it('the real planner gives a password step input\'s saved value as before (the shape this guards)', async () => {
    const plan = await planFlowUpdate(stepDefinition(), stepManifest)
    expect(plan.changes).toEqual([
      { component: 'trigger', input: 'region', sensitive: true, before: 'trigger-SYNTH-24', after: 'new-SYNTH-25' },
      { component: 'action', order: 1, type: 'Login', input: 'pin', sensitive: true, before: 'demo-SYNTH-20', after: 'new-SYNTH-22' },
      { component: 'action', order: 1, type: 'Login', input: 'log_level', before: 'info', after: 'warn' },
      { component: 'subflow', order: 2, type: 'Sub', input: 'code', sensitive: true, before: 'sub-SYNTH-21', after: 'new-SYNTH-23' },
      { component: 'subflow', order: 2, type: 'Sub', input: 'note', before: 'n1', after: 'n2' },
    ])
  })

  it.each(modes)(
    '%s uses planned trigger and action sensitivity even if a separate read would see a stale revision (%j)', async (tool, extra) => {
      const stale = stepDefinition()
      stale.triggerInstances[0].inputs[0].parameter.type = 'string'
      stale.actionInstances[0].inputs[0].parameter.type = 'string'
      authoring.readFlowDefinition.mockResolvedValue({ success: true, ...stale })
      updater.updateFlowFromManifest.mockImplementation(plannedSteps)
      const { text, isError } = await call(tool, { flow: F, manifest: stepManifest, ...extra })
      expect(isError).toBe(false)
      for (const v of stepSecrets) expect(text).not.toContain(v)
      expect(fenced(text).changes).toEqual([
        { component: 'trigger', input: 'region', sensitive: true, before: '[redacted]', after: '[redacted]' },
        { component: 'action', order: 1, type: 'Login', input: 'pin', sensitive: true, before: '[redacted]', after: '[redacted]' },
        { component: 'action', order: 1, type: 'Login', input: 'log_level', before: 'info', after: 'warn' },
        { component: 'subflow', order: 2, type: 'Sub', input: 'code', sensitive: true, before: '[redacted]', after: '[redacted]' },
        { component: 'subflow', order: 2, type: 'Sub', input: 'note', before: 'n1', after: 'n2' },
      ])
      expect(text).toContain('6 credential-like value(s)')
      expect(flowUpdater.resolveTarget).not.toHaveBeenCalled()
      expect(authoring.readFlowDefinition).not.toHaveBeenCalled()
    })

  it('keeps a change to a step itself (insert, delete, parent) and an empty value', async () => {
    updater.updateFlowFromManifest.mockResolvedValue({ ...(CASES[1].ok as any), changes: [
      { component: 'action', order: 4, type: 'Log', input: 'insert', before: null, after: { parent: '' } },
      { component: 'action', order: 3, type: 'Log', input: 'delete', before: V, after: null },
      { component: 'action', order: 3, type: 'Log', input: 'parent', before: '', after: 'u9' },
      { component: 'action', order: 3, type: 'Log', input: 'message', before: 'hello', after: '' },
    ] })
    const { text } = await call('plan_flow_update', { flow: F, manifest: {} })
    expect(fenced(text).changes).toEqual([
      { component: 'action', order: 4, type: 'Log', input: 'insert', before: null, after: { parent: '' } },
      { component: 'action', order: 3, type: 'Log', input: 'delete', before: V, after: null },
      { component: 'action', order: 3, type: 'Log', input: 'parent', before: '', after: 'u9' },
      { component: 'action', order: 3, type: 'Log', input: 'message', before: 'hello', after: '' },
    ])
  })

  it('a cut document says it is incomplete and must not be passed back', async () => {
    exporter.export.mockResolvedValue({ ...(CASES[3].ok as any), manifest: { ...manifest, description: 'x'.repeat(90_000) } })
    const { text } = await call('export_flow', { flow: F })
    expect(text).toContain('INCOMPLETE and not valid JSON: do not pass it back to update_flow')
  })
})

