/**
 * The flow authoring and custom action tools' annotations must ask for exactly what core's permission gate requires of
 * the requests each tool sends. flow-ops-policy.test.ts mocks core, so this file runs the REAL classifier and the REAL
 * core classes: a core floor rule that moves (publishing no longer execute, say) fails here, as does an annotation that
 * drifts from it.
 */
import { afterEach, describe, expect, it } from '@jest/globals'
import {
  ActionDesigner, FlowAuthoringManager, FlowPublisher, ServiceNowInstance, denyLayer, grantLayer, installPolicy, isPolicyRefusal, resetPolicyForTests,
} from '@sonisoft/now-sdk-ext-core'
// Internal to core (not in its barrel): the classifier the gate applies to every request.
import { classify } from '@sonisoft/now-sdk-ext-core/dist/policy/internal/Classify.js'
import { TOOL_ANNOTATIONS } from '../../../src/common/annotations.js'
import { resolveToolPackage } from '../../../src/common/tool-packages.js'

afterEach(() => resetPolicyForTests())

const ID = 'a'.repeat(32)
type Req = { method: string; path: string; query?: Record<string, string>; body?: unknown; requires?: { verbs: string[]; target: string } }
const get = (path: string): Req => ({ method: 'get', path })
const mutation: Req = { method: 'post', path: '/api/now/graphql', body: { query: 'mutation { global { snFlowDesigner { safeEdit(safeEditInput: {}) { id } } } }' } }
// FlowSafeEdit.readStatus goes through GraphQLRequest.query, which declares READ_ONLY.
const statusQuery: Req = { method: 'post', path: '/api/now/graphql', body: { query: 'query { global { snFlowDesigner { safeEdit(flowId: "x") { canUserEdit } } } }' },
  requires: { verbs: [], target: 'instance' } }
const version: Req = { method: 'post', path: '/api/now/processflow/versioning/create_version' }
const flowGets = [get(`/api/now/table/sys_hub_flow`), get(`/api/now/processflow/flow/${ID}`), get('/api/now/table/sys_update_xml')]

/** The requests each tool's core call sends, as core documents them (FlowAuthoring.md, Policy verbs). */
const REQUESTS: Record<string, Req[]> = {
  create_flow: [...flowGets, { method: 'post', path: '/api/now/processflow/flow', query: { param_only_properties: 'true' } }, mutation, version, statusQuery],
  plan_flow_update: [...flowGets, get('/api/now/table/sys_hub_action_type_definition'), get('/api/now/table/sys_dictionary')],
  update_flow: [...flowGets, statusQuery, mutation, version],
  export_flow: [...flowGets, get('/api/now/table/sys_hub_flow_version'), get('/api/now/table/sys_hub_flow_variable')],
  publish_flow: [...flowGets, { method: 'post', path: `/api/now/processflow/flow/${ID}/snapshot` }, version, statusQuery],
  activate_flow_actions: [{ method: 'post', path: '/api/now/wfa_fluent/activate_flows' }, { method: 'post', path: '/sys.scripts.do' }],
  get_flow_health: [get('/api/now/table/sys_hub_flow'), get('/api/now/table/sys_hub_trigger_instance_v2'), get('/api/now/table/sys_flow_record_trigger')],
  check_flow_publish_readiness: [get('/api/now/table/sys_ws_definition'), get('/api/now/table/sys_ws_operation'), get('/api/now/table/sys_plugins')],
  explain_flow_run: [get('/api/now/table/sys_hub_flow'), get('/api/now/table/incident'), get('/api/now/table/sys_flow_context'), get('/api/now/stats/sys_flow_context')],
  list_flow_executions: [get('/api/now/table/sys_flow_context')],
  get_flow_execution_report: [get('/api/now/table/sys_flow_context'), get('/api/now/table/sys_flow_log'), get('/api/now/table/sys_hub_step_instance')],
  test_flow_with_record: [...flowGets, get('/api/now/table/incident'), { method: 'post', path: `/api/now/processflow/flow/${ID}/test` }],
  test_subflow: [...flowGets, { method: 'post', path: `/api/now/processflow/flow/${ID}/test` }, get('/api/now/table/sys_flow_runtime_value')],
  get_flow_settings: [get('/api/now/table/sys_flow_execution_setting')],
  set_flow_settings: [get('/api/now/table/sys_flow_execution_setting'), { method: 'put', path: `/api/now/table/sys_flow_execution_setting/${ID}` },
    { method: 'post', path: '/api/now/table/sys_flow_execution_setting' }],
  copy_flow_verified: [...flowGets, { method: 'post', path: `/api/now/processflow/flow/${ID}/copy` }, { method: 'put', path: '/api/now/processflow/flow' }, version, mutation],
  delete_flow: [get('/api/now/table/sys_hub_flow'), statusQuery, mutation, get('/api/now/stats/sys_hub_flow_version'),
    { method: 'delete', path: `/api/now/table/sys_hub_flow/${ID}` }, { method: 'delete', path: `/api/now/table/sys_hub_flow_snapshot/${ID}` }],
  get_flow_edit_lock_status: [statusQuery],
  release_flow_edit_lock: [statusQuery, mutation],
  list_flow_action_step_types: [get('/api/now/processflow/action/step_types')],
  get_flow_action_definition: [get(`/api/now/processflow/action/action_types/${ID}`), get(`/api/now/processflow/action/action_types/${ID}/step_instances`)],
  validate_flow_action_definition: [],
  create_flow_action: [get('/api/now/table/sys_scope'), { method: 'post', path: '/api/now/table/sys_hub_action_type_definition' },
    { method: 'put', path: `/api/now/processflow/action/action_types/${ID}` }, get('/api/now/table/sys_update_xml')],
  update_flow_action: [get(`/api/now/processflow/action/action_types/${ID}`), { method: 'put', path: `/api/now/processflow/action/action_types/${ID}` }],
  test_flow_action: [get(`/api/now/processflow/action/action_types/${ID}`), { method: 'post', path: `/api/now/processflow/action/action_types/${ID}/test` },
    get('/api/now/table/sys_flow_context')],
  delete_flow_action: [get('/api/now/table/sys_hub_action_type_definition'), { method: 'delete', path: `/api/now/table/sys_hub_action_type_definition/${ID}` }],
}
const NEW_TOOLS = Object.keys(REQUESTS)

function gateVerbs(requests: Req[]): string[] {
  const verbs = new Set<string>()
  for (const r of requests) {
    const decided = classify({ headers: null, json: null, query: r.query ?? null, body: r.body ?? null, method: r.method, path: r.path, ...(r.requires ? { requires: r.requires as any } : {}) })
    decided.verbs.forEach((v) => verbs.add(v))
  }
  return [...verbs].sort()
}

describe('annotations and core gate agree for every new tool', () => {
  it.each(NEW_TOOLS)('%s', (tool) => {
    expect(TOOL_ANNOTATIONS[tool]).toBeDefined()
    expect([...(TOOL_ANNOTATIONS[tool].verbs ?? [])].sort()).toEqual(gateVerbs(REQUESTS[tool]))
    expect(TOOL_ANNOTATIONS[tool].readOnlyHint).toBe(gateVerbs(REQUESTS[tool]).length === 0)
  })

  it('the classifier sees what the table assumes', () => {
    // Guards the fixtures themselves: a mutation is a write, the status query is a read, publishing needs execute.
    expect(gateVerbs([mutation])).toEqual(['write'])
    expect(gateVerbs([statusQuery])).toEqual([])
    expect(gateVerbs([{ method: 'post', path: `/api/now/processflow/flow/${ID}/snapshot` }])).toEqual(['execute', 'write'])
  })
})

const instance = () => new ServiceNowInstance({ alias: 'policy-test-unreachable', host: 'https://policy-test.invalid' })
const manifest = { name: 'Gate check', scope: 'global', trigger: { type: 'record_create', table: 'incident' }, actions: [] }

describe('core refuses before reaching the instance', () => {
  it('publishing under an execute deny', async () => {
    installPolicy([denyLayer('test-deny', ['execute']), grantLayer('default', ['write', 'execute'])])
    const error = await new FlowPublisher(instance()).publish({ flowSysId: ID }).catch((e) => e)
    expect(isPolicyRefusal(error)).toBe(true)
  })

  it('saving a custom action under an execute deny', async () => {
    installPolicy([denyLayer('test-deny', ['execute']), grantLayer('default', ['write', 'execute'])])
    const definition = { name: 'Echo', inputs: [], outputs: [], steps: [{ cid: 's1', step_type: {}, inputs: [], outputs: [], extended_inputs: [], extended_outputs: [] }] }
    const error = await new ActionDesigner(instance()).createAction('global', definition as any).catch((e) => e)
    expect(isPolicyRefusal(error)).toBe(true)
  })

  it('creating a flow under a write deny, but not under an execute deny', async () => {
    installPolicy([denyLayer('test-deny', ['write']), grantLayer('default', ['write', 'execute'])])
    expect(isPolicyRefusal(await new FlowAuthoringManager(instance()).createFlowFromManifest(manifest).catch((e) => e))).toBe(true)
    resetPolicyForTests()
    installPolicy([denyLayer('test-deny', ['execute']), grantLayer('default', ['write', 'execute'])])
    // Past the gate it reaches its first read, which fails for want of a credential (no network).
    const error = await new FlowAuthoringManager(instance()).createFlowFromManifest(manifest).catch((e) => e)
    expect(isPolicyRefusal(error)).toBe(false)
  })
})

describe('package membership', () => {
  const readonly = new Set(resolveToolPackage('readonly').tools)

  it('plan_flow_update is in the read-only package and update_flow is not', () => {
    expect(readonly.has('plan_flow_update')).toBe(true)
    expect(readonly.has('update_flow')).toBe(false)
  })

  it('no write or execute tool is in the read-only package; every read is', () => {
    for (const tool of NEW_TOOLS) expect(readonly.has(tool)).toBe(TOOL_ANNOTATIONS[tool].readOnlyHint === true)
  })

  it('flow_developer and change_manager carry every new tool', () => {
    for (const pkg of ['flow_developer', 'change_manager']) {
      const tools = new Set(resolveToolPackage(pkg).tools)
      expect(NEW_TOOLS.filter((t) => !tools.has(t))).toEqual([])
    }
  })
})
