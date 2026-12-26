import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

const connect = jest.fn<(alias: any, op: any, options?: any) => Promise<any>>()
jest.unstable_mockModule('../../../src/common/connection.js', () => ({ withConnectionRetry: connect }))
const fn = () => jest.fn<(...a: any[]) => Promise<any>>()
const manager = { previewRollback: fn(), runRollback: fn() }, runner = { plan: fn(), run: fn() }
class PolicyRefusal extends Error {}
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  ScriptRollbackManager: jest.fn().mockImplementation(() => manager), FixScriptRunner: jest.fn().mockImplementation(() => runner),
  isPolicyRefusal: (e: unknown) => e instanceof PolicyRefusal, redactMessage: (m: string) => m,
  WorkingSetManager: jest.fn(), UpdateSetExporter: jest.fn(), WorkingSetError: class extends Error {}, UpdateSetExportError: class extends Error {},
  Logger: jest.fn().mockImplementation(() => ({ debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() })),
  configureLogging: jest.fn(), redactValue: jest.fn((v: unknown) => v), flushLogs: jest.fn(() => Promise.resolve()),
}))
const tools = await import('../../../src/tools/script-rollback.js')

const RUN = 'a'.repeat(32), FIX = 'c'.repeat(32)
const plan = { executionId: RUN, started: '2026-12-24 10:00:00', executedBy: 'admin', script: 'gr.update();', rollbackContext: { sysId: 'b'.repeat(32), number: 'BAK1', state: 'recorded' },
  operations: [{ table: 'incident', operation: 'update', count: 2 }], total: 2 }
const fix = { sysId: FIX, name: 'Backfill', scope: 'global', recordForRollback: true, unloadable: false, script: 'gs.print(1);', updatedOn: '2026-12-01 00:00:00' }
let server: McpServer, client: Client
beforeEach(async () => {
  jest.clearAllMocks()
  connect.mockImplementation(async (_a, op) => op({ credential: { instanceUrl: 'https://test.example' } }))
  manager.previewRollback.mockResolvedValue(plan)
  manager.runRollback.mockResolvedValue({ ...plan, progressId: FIX, rolledBack: true })
  runner.plan.mockResolvedValue(fix)
  runner.run.mockResolvedValue({ ...fix, output: ['done'], executionHistoryId: RUN, platformError: null, cancelledByPlatform: false, warnings: [] })
  server = new McpServer({ name: 't', version: '1' })
  for (const register of Object.values(tools)) (register as (s: McpServer) => void)(server)
  const [c, s] = InMemoryTransport.createLinkedPair()
  await server.connect(s)
  client = new Client({ name: 'c', version: '1' })
  await client.connect(c)
})
afterEach(async () => { await client.close(); await server.close() })
const call = async (name: string, args: Record<string, unknown>) => {
  const r: any = await client.callTool({ name, arguments: args })
  return { text: r.content[0].text as string, isError: r.isError === true }
}

describe('annotations', () => {
  it('only the preview is read-only', async () => {
    const hints = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t.annotations?.readOnlyHint]))
    expect(hints).toEqual({ preview_script_rollback: true, rollback_script_execution: false, run_fix_script: false })
  })
})

describe('preview_script_rollback', () => {
  it('names the operations and changes nothing', async () => {
    const r = await call('preview_script_rollback', { execution_id: RUN })
    expect(r.text).toContain('incident 2 update')
    expect(r.text).toContain('Nothing was changed')
    expect(manager.runRollback).not.toHaveBeenCalled()
  })
  it('refuses a malformed id before connecting', async () => {
    expect((await call('preview_script_rollback', { execution_id: 'x^y' })).isError).toBe(true)
    expect(connect).not.toHaveBeenCalled()
  })
})

describe('rollback_script_execution', () => {
  const shown = async () => call('rollback_script_execution', { execution_id: RUN })
  const confirmIn = (text: string) => /pass confirm: "([0-9a-f]{16})"/.exec(text)![1]
  it('without confirm says what would be reverted and where, and changes nothing', async () => {
    const r = await shown()
    expect(r.isError).toBe(false)
    for (const part of ['On https://test.example', 'incident 2 update', 'Nothing was changed', 'gr.update();']) expect(r.text).toContain(part)
    expect(manager.runRollback).not.toHaveBeenCalled()
  })
  it('rolls back the plan that was shown, once, and never retries', async () => {
    const r = await call('rollback_script_execution', { execution_id: RUN, confirm: confirmIn((await shown()).text) })
    expect(r).toMatchObject({ isError: false, text: expect.stringContaining('read back as rolled_back') })
    expect(manager.runRollback).toHaveBeenCalledTimes(1)
    const [planned, { timeoutMs }] = manager.runRollback.mock.calls[0]
    expect(planned).toBe(plan)
    expect(timeoutMs).toBeGreaterThan(40_000)
    expect(timeoutMs).toBeLessThanOrEqual(45_000)
    expect(connect.mock.calls.every((c) => (c as any[])[2]?.retry === false)).toBe(true)
  })
  it('a confirm value for another plan or a clone changes nothing, nor does the execution id', async () => {
    const confirm = confirmIn((await shown()).text)
    manager.previewRollback.mockResolvedValueOnce({ ...plan, total: 3, operations: [{ table: 'incident', operation: 'update', count: 3 }] })
    expect(await call('rollback_script_execution', { execution_id: RUN, confirm })).toMatchObject({ isError: true, text: expect.stringContaining('confirm does not match') })
    connect.mockImplementation(async (_a, op) => op({ credential: { instanceUrl: 'https://prod.example' } }))
    expect((await call('rollback_script_execution', { execution_id: RUN, confirm })).isError).toBe(true)
    expect((await call('rollback_script_execution', { execution_id: RUN, confirm: RUN })).isError).toBe(true)
    expect(manager.runRollback).not.toHaveBeenCalled()
  })
  it('passes on an unknown outcome and a policy refusal', async () => {
    const confirm = confirmIn((await shown()).text)
    manager.runRollback.mockRejectedValue(Object.assign(new Error('Lost. '.repeat(200)), { code: 'NEX_ROLLBACK_OUTCOME_UNKNOWN' }))
    expect(await call('rollback_script_execution', { execution_id: RUN, confirm })).toMatchObject({ isError: true, text: expect.stringMatching(/OUTCOME UNKNOWN.*Do not call this again; read the record named above/) })
    manager.runRollback.mockRejectedValue(new PolicyRefusal('needs write'))
    const refusal = await call('rollback_script_execution', { execution_id: RUN, confirm })
    expect(refusal.text).toContain('refused by policy: needs write')
    expect(refusal.text).not.toContain('OUTCOME UNKNOWN')
  })
})

describe('run_fix_script', () => {
  it('without confirm returns the plan and the value to confirm with', async () => {
    const r = await call('run_fix_script', { identifier: 'Backfill' })
    expect(r.isError).toBe(false)
    expect(r.text).toMatch(/pass confirm: "[0-9a-f]{16}"\. It would be cancelled after 40 seconds/)
    expect(r.text).toContain('gs.print(1);')
    expect(runner.run).not.toHaveBeenCalled()
  })
  const token = async () => /pass confirm: "([0-9a-f]{16})"/.exec((await call('run_fix_script', { identifier: 'Backfill' })).text)![1]
  it.each([['script', 'gs.print(2);'], ['scope', 'x_app'], ['recordForRollback', false]])('a confirm runs nothing once the %s has changed', async (field, value) => {
    const confirm = await token()
    runner.plan.mockResolvedValue({ ...fix, [field]: value })
    const r = await call('run_fix_script', { identifier: 'Backfill', confirm })
    expect(r).toMatchObject({ isError: true, text: expect.stringContaining('may have been edited since it was shown') })
    expect(runner.run).not.toHaveBeenCalled()
  })
  it('a confirm value of one instance runs nothing on its clone', async () => {
    const confirm = await token()
    connect.mockImplementation(async (_a, op) => op({ credential: { instanceUrl: 'https://prod.example' } }))
    expect((await call('run_fix_script', { identifier: 'Backfill', confirm })).isError).toBe(true)
    expect(runner.run).not.toHaveBeenCalled()
  })
  it('the sys_id is not a confirm', async () => {
    expect((await call('run_fix_script', { identifier: 'Backfill', confirm: FIX })).isError).toBe(true)
    expect(runner.run).not.toHaveBeenCalled()
  })
  it('runs the script that was shown, once, under a client timeout by default, and says how to undo it', async () => {
    const confirm = await token()
    connect.mockClear()
    const r = await call('run_fix_script', { identifier: 'Backfill', confirm })
    expect(r.text).toMatch(/^done\n/)
    expect(r.text).toContain('Recorded for rollback')
    expect(runner.run).toHaveBeenCalledWith(fix, { timeoutMs: 40_000 })
    expect((connect.mock.calls[0] as any[])[2]).toEqual({ retry: false })
    await call('run_fix_script', { identifier: 'Backfill', confirm, timeout_seconds: 120 })
    expect(runner.run).toHaveBeenLastCalledWith(fix, { timeoutMs: 120_000 })
  })
  it('one that completed after the timeout is not an error', async () => {
    const confirm = await token()
    runner.run.mockRejectedValue(Object.assign(new Error('x'), { code: 'NEX_SCRIPT_STOPPED', timeoutMs: 40000, cancel: { status: 'finished', message: 'm' },
      result: { output: ['late'], executionHistoryId: RUN, rollbackRequested: true, platformError: null, cancelledByPlatform: false } }))
    expect(await call('run_fix_script', { identifier: 'Backfill', confirm })).toMatchObject({ isError: false, text: expect.stringContaining('do not run it again') })
  })
  it('a stopped script that may still run says so', async () => {
    runner.run.mockRejectedValue(Object.assign(new Error('x'), { code: 'NEX_SCRIPT_STOPPED', timeoutMs: 240000, cancel: { status: 'not_confirmed', message: 'm' } }))
    expect(await call('run_fix_script', { identifier: 'Backfill', confirm: await token() })).toMatchObject({ isError: true, text: expect.stringContaining('STILL BE RUNNING') })
  })
})
