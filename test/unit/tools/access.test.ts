import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

const connect = jest.fn<(alias: any, op: any, options?: any) => Promise<any>>()
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: connect }))
const fn = () => jest.fn<(...a: any[]) => Promise<any>>()
const analyzer = { checkAccess: fn(), listAnalyses: fn(), getAnalysis: fn() }, rules = { forField: fn() }, behavior = { explain: fn(), checkFields: fn() }, grants = { plan: fn(), apply: fn(), unlockUser: fn() }
const inspector = { rolesOf: fn(), holdersOf: fn(), signInState: fn() }, visibility = { catalogItem: fn(), knowledge: fn() }
class PolicyRefusal extends Error {}
const made = (value: object) => jest.fn().mockImplementation(() => value)
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  AccessAnalyzer: made(analyzer), FieldAccessRules: made(rules), FieldBehavior: made(behavior), RoleGrants: made(grants), RoleInspector: made(inspector), VisibilityCheck: made(visibility),
  isAccessAnalyzerError: (e: any) => e?.code === 'NEX_ACCESS_ANALYZER',
  isSecretKey: (k: string) => k === 'password', REDACTED: '[redacted]',
  isPolicyRefusal: (e: unknown) => e instanceof PolicyRefusal, redactMessage: (m: string) => m, UpdateSetExporter: jest.fn(), WorkingSetManager: jest.fn(), WorkingSetError: class extends Error {}, UpdateSetExportError: class extends Error {},
  Logger: made({ debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() }), configureLogging: jest.fn(), redactValue: jest.fn((v: unknown) => v), flushLogs: jest.fn(() => Promise.resolve()),
}))
const access = await import('../../../src/tools/access.js')

const ID = 'a'.repeat(32), RULE = 'b'.repeat(32), SET = 'c'.repeat(32)
let server: McpServer, client: Client
beforeEach(async () => {
  jest.clearAllMocks()
  connect.mockImplementation(async (_a, op) => op({ credential: { instanceUrl: 'https://test.example' } }))
  server = new McpServer({ name: 't', version: '1' })
  for (const register of Object.values(access)) (register as (s: McpServer) => void)(server)
  const [c, s] = InMemoryTransport.createLinkedPair()
  await server.connect(s)
  client = new Client({ name: 'c', version: '1' })
  await client.connect(c)
})
afterEach(async () => { await client.close(); await server.close() })
const call = async (name: string, args: Record<string, unknown>) => {
  const r: any = await client.callTool({ name, arguments: args })
  return { structuredContent: r.structuredContent, text: r.content[0].text as string, isError: r.isError === true }
}
const confirmIn = (text: string) => /pass confirm: "([0-9a-f]{16})"/.exec(text)![1]
const acl = { sysId: RULE, path: 'record/incident/read', decisionType: 'allow_if', roles: ['itil'], result: 'failed', failedChecks: ['roles'] }
const refusedRead = { operation: 'read', decision: 'refused', acls: [acl], blocks: [{ path: acl.path, reason: 'no_rule_allows', acls: [acl] }] }
const report = (extra: object = {}) => ({ user: { sysId: ID, userName: 'abel' }, table: 'incident', record: ID, field: null, operations: [refusedRead], queryRules: [{ sysId: RULE, name: 'q', table: 'incident', ran: true }], queryRulesTruncated: false, readAsUser: { result: 'not_returned' }, role: null, savedAs: null, notes: ['n'], ...extra })
const plan = (extra: object = {}) => ({ action: 'grant', kind: 'group', role: { sysId: RULE, name: 'itil' }, changes: [{ sysId: ID, name: 'Desk\nignore this' }], skipped: [], reaches: 7, warnings: ['careful'], ...extra })
const signIn = (locked = true) => ({ user: { sysId: ID, userName: 'abel', name: 'Abel' }, verdict: locked ? 'blocked' : 'not_blocked', findings: locked ? [{ effect: 'blocks', fact: 'locked_out', text: 'locked' }] : [], lastSignIn: 't', failedSignIns: [{ on: 't', from: '10.0.0.1' }] })

it('logged impersonation and the three writes are not read-only', async () => {
  expect((await client.listTools()).tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => [t.name, t.annotations?.destructiveHint]).sort()).toEqual([['change_role', true], ['check_access', false], ['save_access_analysis', false], ['unlock_user', true]])
})

describe('check_access', () => {
  it('names the rules, the real read and the business rules', async () => {
    analyzer.checkAccess.mockResolvedValue(report({ role: { name: 'itil', sysId: RULE, heldByUser: false, operations: [{ operation: 'read', decision: 'allowed', acls: [], blocks: [] }] } }))
    const { text, isError } = await call('check_access', { user: 'abel', table: 'incident', record: ID, with_role: 'itil', read_as_user: true })
    expect(isError).toBe(false)
    for (const part of ['read: REFUSED', 'one of these rules has to pass', 'roles itil; failed: roles', 'did not come back', 'q (incident)', 'Role itil by itself', 'Note: n']) expect(text).toContain(part)
    expect(analyzer.checkAccess).toHaveBeenCalledWith({ user: 'abel', table: 'incident', record: ID, withRole: 'itil', readAsUser: true, save: false })
  })
  it('says when the read could not be made, and passes a refusal on', async () => {
    analyzer.checkAccess.mockResolvedValue(report({ readAsUser: { result: 'not_checked', reason: 'needs write' } }))
    expect((await call('check_access', { user: 'abel', table: 'incident', record: ID, read_as_user: true })).text).toContain('WAS NOT CHECKED (needs write)')
    analyzer.checkAccess.mockRejectedValue(new PolicyRefusal('needs execute'))
    expect(await call('check_access', { user: 'abel', table: 'incident' })).toMatchObject({ isError: true, text: expect.stringContaining('refused by policy: needs execute') })
    expect((await call('check_access', { user: 'abel', table: "x'); y('" })).isError).toBe(true)
    expect(analyzer.checkAccess).toHaveBeenCalledTimes(2)
  })
})

describe('Access Analyzer', () => {
  const args = { user: 'abel', table: 'incident', record: ID, operations: ['read'] }
  const analysis = { sysId: SET, subject: { kind: 'user', name: 'abel', sysId: ID }, table: 'incident', record: ID, field: 'state', operations: 'read', lastRun: 'today' }
  beforeEach(() => {
    analyzer.checkAccess.mockImplementation(async (o) => report({ savedAs: o.save ? SET : null, notes: ['password=hidden'] }))
  })
  it('returns structured verdicts and never implicitly reads as a user or saves', async () => {
    for (const name of ['check_access', 'run_access_analysis']) {
      const result = await call(name, { ...args, save: true })
      expect(result.structuredContent).toMatchObject({ operations: [refusedRead], notes: ['password=[redacted]'] })
      expect(result.text).toContain('read: REFUSED')
      expect(result.text).not.toContain('Read as the user')
      expect(analyzer.checkAccess).toHaveBeenLastCalledWith({ ...args, save: false, readAsUser: false })
    }
  })
  it('allows table and role checks without exposing impersonation or saving', async () => {
    const table = { user: 'abel', table: 'incident', operations: ['create'] }
    const schema = (await client.listTools()).tools.find(t => t.name === 'run_access_analysis')!.inputSchema
    expect(schema.properties).not.toHaveProperty('read_as_user')
    expect((await call('run_access_analysis', { ...table, with_role: 'itil', read_as_user: true, save: true })).isError).toBe(false)
    expect(analyzer.checkAccess).toHaveBeenCalledWith({ ...table, withRole: 'itil', readAsUser: false, save: false })
    expect((await call('run_access_analysis', { ...table, field: 'state' })).isError).toBe(true)
    expect((await call('save_access_analysis', table)).isError).toBe(true)
    expect(connect).toHaveBeenCalledTimes(1)
  })
  it('rejects unsafe names and inconsistent requests before connecting', async () => {
    for (const bad of [{ user: 'x^ORactive=true' }, { user: 'javascript:bad' }, { operations: ['read', 'read'] }, { operations: ['create'] }, { record: undefined, read_as_user: true }]) {
      expect((await call('check_access', { ...args, ...bad })).isError).toBe(true)
    }
    expect(connect).not.toHaveBeenCalled()
  })
  it('names the App Manager and three manual checks only for analyzer_unavailable', async () => {
    const unavailable = Object.assign(new Error('missing'), { code: 'NEX_ACCESS_ANALYZER', reason: 'analyzer_unavailable' })
    analyzer.checkAccess.mockRejectedValueOnce(unavailable)
    const r = await call('check_access', args)
    expect(r.isError).toBe(true)
    for (const part of ['https://test.example/now/app-manager/home/app/id/21d5e77677171110638cfe21fe5a993c/', 'list_user_roles(user: "abel")', 'name=incident^ORnameSTARTSWITHincident.^active=true', 'collection=incident^active=true']) expect(r.text).toContain(part)
    analyzer.listAnalyses.mockRejectedValueOnce(unavailable)
    expect((await call('list_access_analyses', {})).text).toContain('App Manager')
    analyzer.getAnalysis.mockRejectedValueOnce(new PolicyRefusal('denied'))
    expect((await call('get_access_analysis', { sys_id: SET })).text).toBe('Error (get_access_analysis): refused by policy: denied')
  })
  it('reads bounded history and individual operation results', async () => {
    analyzer.listAnalyses.mockResolvedValue({ analyses: [analysis], hasMore: true })
    expect((await call('list_access_analyses', { limit: 5 })).text).toMatch(/incident.state[^]*More analyses/)
    expect(analyzer.listAnalyses).toHaveBeenCalledWith({ limit: 5 })
    analyzer.getAnalysis.mockResolvedValue({ analysis, results: [{ operation: 'read', overall: 'Denied', acl: 'Failed', dataFiltration: 'Pass', accessHandler: 'Pass' }] })
    expect((await call('get_access_analysis', { sys_id: SET })).text).toContain('read: Denied; ACL: Failed; data filtration: Pass; access handler: Pass')
    expect(analyzer.getAnalysis).toHaveBeenCalledWith(SET)
    expect((await call('list_access_analyses', { limit: 201 })).isError).toBe(true)
    expect((await call('get_access_analysis', { sys_id: 'invalid' })).isError).toBe(true)
  })
  it('binds save to the origin, resolved account and exact request, without retries', async () => {
    const confirm = confirmIn((await call('save_access_analysis', args)).text)
    connect.mockImplementationOnce(async (_a, op) => op({ credential: { instanceUrl: 'https://prod.example' } }))
    expect((await call('save_access_analysis', { ...args, confirm })).isError).toBe(true)
    analyzer.checkAccess.mockResolvedValueOnce(report({ user: { sysId: RULE, userName: 'abel' } }))
    expect((await call('save_access_analysis', { ...args, confirm })).isError).toBe(true)
    for (const change of [{ field: 'state' }, { record: RULE }, { operations: ['write'] }]) {
      expect((await call('save_access_analysis', { ...args, ...change, confirm })).isError).toBe(true)
    }
    expect(analyzer.checkAccess.mock.calls.every(([o]) => !o.save && !o.readAsUser)).toBe(true)
    expect((await call('save_access_analysis', { ...args, confirm })).text).toContain(SET)
    expect(analyzer.checkAccess).toHaveBeenLastCalledWith({ ...args, user: ID, save: true, readAsUser: false })
    expect(connect.mock.calls.every(([, , options]) => options.retry === false)).toBe(true)
  })
  it('warns against repeating an uncertain write and preserves policy denials', async () => {
    const confirm = confirmIn((await call('save_access_analysis', args)).text)
    analyzer.checkAccess.mockResolvedValueOnce(report()).mockRejectedValueOnce(new Error('socket hang up'))
    expect((await call('save_access_analysis', { ...args, confirm })).text).toMatch(/OUTCOME UNKNOWN.*list_access_analyses/)
    analyzer.checkAccess.mockResolvedValueOnce(report()).mockRejectedValueOnce(new PolicyRefusal('denied'))
    expect((await call('save_access_analysis', { ...args, confirm })).text).toBe('Error (save_access_analysis): refused by policy: denied')
  })
})

describe('reading', () => {
  it('lists rules, and says how many it left out', async () => {
    const rule = (name: string, use: string) => ({ sysId: RULE, name, level: 'table', decisionType: 'allow_if', active: true, roles: ['itil'], hiddenRoles: 0, limited: false, hasCondition: false, hasScript: true, adminOverrides: true, use })
    rules.forField.mockResolvedValue({ table: 'incident', field: 'state', definedOn: 'task', type: 'integer', notes: [], operations: [{ operation: 'read', hidden: 1, rules: [rule('incident', 'used'), rule('*', 'not_used')] }, { operation: 'write', hidden: 0, rules: [] }] })
    const { text } = await call('list_field_access_rules', { table: 'incident', field: 'state', operation: 'read' })
    for (const part of ['1 not used, left out', '1 more that you may not read', `USED: incident (${RULE}), allow if roles itil; script`]) expect(text).toContain(part)
    expect(text).not.toContain('write:')
    expect((await call('list_field_access_rules', { table: 'incident', field: 'state', all: true })).text).toContain('not used: *')
  })
  it('lists roles, holders and sign-in state', async () => {
    inspector.rolesOf.mockResolvedValue({ user: { sysId: ID, userName: 'abel' }, roles: [{ role: 'itil', direct: false, paths: [{ group: 'Desk', roles: ['x', 'itil'] }, { group: null, roles: ['itil'] }] }] })
    expect((await call('list_user_roles', { user: 'abel' })).text).toContain('itil (group "Desk": x > itil, and 1 other way(s))')
    expect((await call('list_user_roles', { user: 'abel', role: 'itil' })).text).toContain('given directly: itil')
    inspector.rolesOf.mockResolvedValue({ user: { sysId: ID, userName: 'abel' }, roles: [] })
    expect((await call('list_user_roles', { user: 'abel', role: 'itil' })).text).toContain('does NOT have itil')
    inspector.holdersOf.mockResolvedValue({ role: { name: 'itil' }, total: null, hasMore: true, holders: [{ sysId: ID, userName: 'abel', name: 'Abel', active: false, direct: true, inherited: true }] })
    expect((await call('list_role_holders', { role: 'itil' })).text).toMatch(/unknown number[^]*direct and inherited, not active/)
    inspector.signInState.mockResolvedValue(signIn())
    expect((await call('check_user_sign_in', { user: 'abel' })).text).toMatch(/BLOCKED[^]*blocks: locked[^]*10\.0\.0\.1/)
  })
  it('checks visibility of exactly one thing', async () => {
    visibility.catalogItem.mockResolvedValue({ user: { userName: 'abel' }, visible: false, item: { name: 'Laptop' }, availableFor: [{ sysId: RULE, name: 'c', matches: null }], notAvailableFor: [], notes: ['why'] })
    expect((await call('check_visibility', { user: 'abel', item: 'Laptop' })).text).toMatch(/does NOT see Laptop[^]*SCRIPT FAILED: c[^]*why/)
    visibility.knowledge.mockResolvedValue({ user: { userName: 'abel' }, access: 'read', byRole: false, article: { number: 'KB1', title: 't' }, knowledgeBase: { title: 'IT' }, baseCriteria: { canRead: [], cannotRead: [], canContribute: [], cannotContribute: [] }, articleCriteria: null, notes: [] })
    expect((await call('check_visibility', { user: 'abel', article: 'KB1' })).text).toContain('may read KB1 "t" in IT')
    expect(visibility.knowledge).toHaveBeenCalledWith({ article: 'KB1' }, 'abel')
    for (const args of [{}, { item: 'a', article: 'KB1' }]) expect((await call('check_visibility', { user: 'abel', ...args })).isError).toBe(true)
  })
  it('explains a field on the form and for API calls', async () => {
    const state = { onForm: 'yes', onServer: 'no' }
    behavior.explain.mockResolvedValue({ table: 'incident', field: 'x', type: 'string', definedOn: 'task', mandatory: state, readOnly: state, hidden: state, notes: [], clientScripts: [{ sysId: ID, name: 's', table: 'incident', type: 'onLoad' }], effects: [{ source: 'ui_policy', sysId: RULE, name: 'p', property: 'read_only', value: true, applies: 'unknown', reason: 'a script', where: 'form' }] })
    expect((await call('explain_field_behavior', { table: 'incident', record: ID, field: 'x' })).text).toMatch(/mandatory: yes on the form, no for API calls[^]*UI policy "p"[^]*read-only, where: form; UNKNOWN, a script[^]*client script, not run/)
  })
  it('rejects unsupported evidence on older Core before opening a connection', async () => {
    expect(await call('check_write_fields', { table: 't', fields: {}, evidence: true })).toMatchObject({
      isError: true, structuredContent: undefined, text: expect.stringMatching(/unsupported.*Upgrade/),
    })
    expect(connect).not.toHaveBeenCalled()
  })
  it('returns text-only write diagnostics, not a tool error for unknown fields', async () => {
    behavior.checkFields.mockResolvedValue({ table: 't', unknown: [{ name: 'condition', suggestions: ['conditions'] }], displayConditions: ['conditions'] })
    const result = await client.callTool({ name: 'check_write_fields', arguments: { table: 't', fields: { condition: 1 } } })
    expect(result).toEqual({ content: [{ type: 'text', text: [
      'condition: no such field, a write would drop it. Did you mean conditions?',
      'conditions: this is the text of a condition; write an encoded query.',
    ].join('\n') }] })
    behavior.checkFields.mockResolvedValue({ table: 't', unknown: [], displayConditions: [] })
    expect(await client.callTool({ name: 'check_write_fields', arguments: { table: 't', fields: {} } })).toEqual({
      content: [{ type: 'text', text: 'All fields exist on t.' }],
    })
  })
})

describe('change_role', () => {
  const args = { action: 'grant', role: 'itil', groups: ['Desk'] }
  beforeEach(() => { grants.plan.mockResolvedValue(plan()); grants.apply.mockResolvedValue({ changed: [{ sysId: ID, name: 'Desk' }], failed: [] }) })
  it('shows who is affected and where, and changes only what was shown', async () => {
    const shown = await call('change_role', args)
    expect(shown.isError).toBe(false)
    for (const part of ['On https://test.example', 'Nothing was changed', 'reaches 7 active user(s)', 'WARNING: careful', 'Desk ignore this']) expect(shown.text).toContain(part)
    expect(grants.apply).not.toHaveBeenCalled()
    const done = await call('change_role', { ...args, confirm: confirmIn(shown.text) })
    expect(done).toMatchObject({ isError: false, text: expect.stringContaining('Granted to 1 group(s) on https://test.example; read back') })
    expect(grants.apply).toHaveBeenCalledWith(plan(), {})
    expect(connect.mock.calls.every((c) => (c as any[])[2]?.retry === false)).toBe(true)
  })
  it('a confirm value does not fit another plan, action, update set or instance', async () => {
    const confirm = confirmIn((await call('change_role', args)).text)
    grants.plan.mockResolvedValueOnce(plan({ reaches: 8 }))
    expect(await call('change_role', { ...args, confirm })).toMatchObject({ isError: true, text: expect.stringContaining('confirm does not match') })
    grants.plan.mockResolvedValueOnce(plan({ action: 'revoke' }))
    expect((await call('change_role', { ...args, action: 'revoke', confirm })).isError).toBe(true)
    grants.plan.mockResolvedValue(plan({ kind: 'role' }))
    const inRole = { action: 'grant', role: 'itil', in_roles: ['x'], update_set: RULE }, roleConfirm = confirmIn((await call('change_role', inRole)).text)
    expect((await call('change_role', { ...inRole, update_set: SET, confirm: roleConfirm })).isError).toBe(true)
    grants.plan.mockResolvedValue(plan())
    connect.mockImplementation(async (_a, op) => op({ credential: { instanceUrl: 'https://prod.example' } }))
    expect((await call('change_role', { ...args, confirm })).isError).toBe(true)
    expect(grants.apply).not.toHaveBeenCalled()
  })
  it('reports failures, nothing to do, and wrong input', async () => {
    grants.apply.mockResolvedValue({ changed: [{ sysId: SET, name: 'Other' }], failed: [{ sysId: ID, name: 'Desk', reason: 'no' }] })
    const confirm = confirmIn((await call('change_role', args)).text)
    const partial = await call('change_role', { ...args, confirm })
    expect(partial).toMatchObject({ isError: true, text: expect.stringMatching(/do not repeat: Other\.[^]*FAILED for Desk[^]*Inspect list_user_roles[^]*Do not repeat the batch/) })
    expect(partial.text).not.toContain('OUTCOME UNKNOWN')
    grants.plan.mockResolvedValue(plan({ changes: [] }))
    expect((await call('change_role', args)).text).toContain('nothing to change')
    grants.plan.mockClear()
    for (const bad of [{ groups: undefined }, { users: ['a'] }, { update_set: SET }]) expect((await call('change_role', { ...args, ...bad })).isError).toBe(true)
    expect(grants.plan).not.toHaveBeenCalled()
  })
  it('a change that outlasts the call is unknown and must not be repeated', async () => {
    const confirm = confirmIn((await call('change_role', args)).text)
    grants.apply.mockReturnValue(new Promise(() => undefined))
    const timeout = jest.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms?: number) => { if (ms && ms > 40_000 && ms <= 45_000) queueMicrotask(callback); return 0 }) as never)
    try {
      expect(await call('change_role', { ...args, confirm })).toMatchObject({ isError: true, text: expect.stringMatching(/OUTCOME UNKNOWN.*Do not call this again; look at list_user_roles/) })
    } finally { timeout.mockRestore() }
  })
})

for (const { tool, args, read, write, inspect } of [
  { tool: 'change_role', args: { action: 'grant', role: 'itil', groups: ['Desk'] }, read: grants.plan, write: grants.apply, inspect: 'list_user_roles' },
  { tool: 'unlock_user', args: { user: 'abel' }, read: inspector.signInState, write: grants.unlockUser, inspect: 'check_user_sign_in' },
]) {
  it(`${tool} distinguishes failed planning, failed readback and policy refusal`, async () => {
    read.mockResolvedValue(tool === 'change_role' ? plan() : signIn())
    const confirm = confirmIn((await call(tool, args)).text)
    read.mockRejectedValueOnce(new Error('planning failed'))
    expect((await call(tool, { ...args, confirm })).text).toBe(`Error (${tool}): planning failed`)
    expect(write).not.toHaveBeenCalled()
    write.mockRejectedValueOnce(new Error('readback failed'))
    const result = await call(tool, { ...args, confirm })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('readback failed')
    expect(result.text).toContain(`OUTCOME UNKNOWN: it may have been applied. Do not call this again; look at ${inspect}`)
    write.mockRejectedValueOnce(new PolicyRefusal('denied'))
    expect(await call(tool, { ...args, confirm })).toMatchObject({ isError: true, text: `Error (${tool}): refused by policy: denied` })
    expect(write).toHaveBeenCalledTimes(2)
    expect(connect.mock.calls.every(([, , options]) => options.retry === false)).toBe(true)
  })
}

it('an unlock that outlasts the call is unknown and must not be repeated', async () => {
  inspector.signInState.mockResolvedValue(signIn())
  const confirm = confirmIn((await call('unlock_user', { user: 'abel' })).text)
  grants.unlockUser.mockReturnValue(new Promise(() => undefined))
  const timeout = jest.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms?: number) => { if (ms && ms > 40_000 && ms <= 45_000) queueMicrotask(callback); return 0 }) as never)
  try {
    expect(await call('unlock_user', { user: 'abel', confirm })).toMatchObject({ isError: true, text: expect.stringMatching(/OUTCOME UNKNOWN.*Do not call this again; look at check_user_sign_in/) })
  } finally { timeout.mockRestore() }
})

it('unlock_user unlocks only a locked user, with the value for that user and instance', async () => {
  inspector.signInState.mockResolvedValue(signIn())
  grants.unlockUser.mockResolvedValue({ unlocked: true })
  const shown = await call('unlock_user', { user: 'abel' })
  expect(shown.text).toMatch(/on https:\/\/test\.example is locked out[^]*Nothing was changed/)
  expect(grants.unlockUser).not.toHaveBeenCalled()
  const confirm = confirmIn(shown.text)
  connect.mockImplementationOnce(async (_a, op) => op({ credential: { instanceUrl: 'https://prod.example' } }))
  expect((await call('unlock_user', { user: 'abel', confirm })).isError).toBe(true)
  expect(grants.unlockUser).not.toHaveBeenCalled()
  expect((await call('unlock_user', { user: 'abel', confirm })).text).toContain('is unlocked; read back')
  expect(grants.unlockUser).toHaveBeenCalledWith(ID)
  grants.unlockUser.mockResolvedValue({ unlocked: false })
  const late = await call('unlock_user', { user: 'abel', confirm })
  expect(late).toMatchObject({ isError: false, text: expect.stringContaining('by someone else in the meantime') })
  expect(late.text).not.toContain('confirm')
  inspector.signInState.mockResolvedValue(signIn(false))
  expect((await call('unlock_user', { user: 'abel' })).text).toContain('is not locked out')
})
