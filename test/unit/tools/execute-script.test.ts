import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

// ---- Mock external dependencies before importing the module under test ----

const mockWithConnectionRetry = jest.fn<(alias: any, op: any) => Promise<any>>()
jest.unstable_mockModule('../../../src/common/connection.js', () => ({
  withConnectionRetry: mockWithConnectionRetry,
}))

const mockExecuteScript = jest.fn<(...args: any[]) => Promise<any>>()
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  BackgroundScriptExecutor: jest.fn().mockImplementation(() => ({
    executeScript: mockExecuteScript,
  })),
  redactMessage: (m: string) => m,
}))
/** A finished run as core returns it. */
const ran = (output: string[], extra: object = {}) =>
  ({ output, executionHistoryId: null, rollbackRequested: false, platformError: null, cancelledByPlatform: false, ...extra })

// Dynamic import after mocks (required for ESM)
const { registerExecuteScriptTool } = await import('../../../src/tools/execute-script.js')

describe('execute_script tool', () => {
  let server: McpServer
  let client: Client

  beforeEach(async () => {
    jest.clearAllMocks()

    mockWithConnectionRetry.mockImplementation(async (_alias: any, operation: any) => {
      return operation({})
    })

    server = new McpServer({ name: "test-server", version: "1.0.0" })
    registerExecuteScriptTool(server)

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)

    client = new Client({ name: "test-client", version: "1.0.0" })
    await client.connect(clientTransport)
  })

  afterEach(async () => {
    await client.close()
    await server.close()
  })

  describe('tool registration', () => {
    it('should be listed as a registered tool', async () => {
      const { tools } = await client.listTools()
      const names = tools.map((t) => t.name)
      expect(names).toContain('execute_script')
    })

    it('should have the expected input schema properties', async () => {
      const { tools } = await client.listTools()
      const tool = tools.find((t) => t.name === 'execute_script')!
      const props = tool.inputSchema.properties!
      expect(props).toHaveProperty('instance')
      expect(props).toHaveProperty('script')
      expect(props).toHaveProperty('scope')
      expect(props).toHaveProperty('params')
    })

    it('should not require instance (it is optional)', async () => {
      const { tools } = await client.listTools()
      const tool = tools.find((t) => t.name === 'execute_script')!
      expect(tool.inputSchema.required).toContain('script')
      expect(tool.inputSchema.required).not.toContain('instance')
    })
  })

  describe('script execution', () => {
    it('should execute a script and return output lines', async () => {
      // withConnectionRetry uses default mock implementation
      mockExecuteScript.mockResolvedValue(ran(['Hello from ServiceNow', 'Record count: 42']))

      const result = await client.callTool({
        name: 'execute_script',
        arguments: {
          instance: 'testinstance',
          script: 'gs.print("Hello from ServiceNow");',
          scope: 'global',
        },
      })

      expect(result.isError).toBeFalsy()
      const text = (result.content as any[])[0].text
      expect(text).toContain('Hello from ServiceNow')
      expect(text).toContain('Record count: 42')
    })

    it('should pass the instance alias to getServiceNowInstance', async () => {
      // withConnectionRetry uses default mock implementation
      mockExecuteScript.mockResolvedValue(ran(['ok']))

      await client.callTool({
        name: 'execute_script',
        arguments: {
          instance: 'myinstance',
          script: 'gs.print("test");',
        },
      })

      expect(mockWithConnectionRetry).toHaveBeenCalledWith('myinstance', expect.any(Function), { retry: false })
    })

    it('should pass undefined when instance is not provided', async () => {
      // withConnectionRetry uses default mock implementation
      mockExecuteScript.mockResolvedValue(ran(['ok']))

      await client.callTool({
        name: 'execute_script',
        arguments: {
          script: 'gs.print("test");',
        },
      })

      expect(mockWithConnectionRetry).toHaveBeenCalledWith(undefined, expect.any(Function), { retry: false })
    })

    it('should default scope to global', async () => {
      // withConnectionRetry uses default mock implementation
      mockExecuteScript.mockResolvedValue(ran(['ok']))

      await client.callTool({
        name: 'execute_script',
        arguments: {
          instance: 'testinstance',
          script: 'gs.print("test");',
        },
      })

      // BackgroundScriptExecutor is constructed with (instance, scope)
      const { BackgroundScriptExecutor } = await import('@sonisoft/now-sdk-ext-core')
      expect(BackgroundScriptExecutor).toHaveBeenCalledWith(
        expect.anything(),
        'global'
      )
    })
  })

  describe('parameter substitution', () => {
    it('should replace {placeholders} with param values', async () => {
      // withConnectionRetry uses default mock implementation
      mockExecuteScript.mockResolvedValue(ran(['Found 5 records']))

      await client.callTool({
        name: 'execute_script',
        arguments: {
          instance: 'testinstance',
          script: 'var gr = new GlideRecord("{table}"); gr.addQuery("{field}", "{value}");',
          scope: 'global',
          params: { table: 'incident', field: 'priority', value: '1' },
        },
      })

      const calledScript = mockExecuteScript.mock.calls[0][0]
      expect(calledScript).toContain('incident')
      expect(calledScript).toContain('priority')
      expect(calledScript).not.toContain('{table}')
      expect(calledScript).not.toContain('{field}')
    })

    it('should pass script unchanged when no params are provided', async () => {
      // withConnectionRetry uses default mock implementation
      mockExecuteScript.mockResolvedValue(ran(['ok']))

      const originalScript = 'gs.print("hello");'
      await client.callTool({
        name: 'execute_script',
        arguments: {
          instance: 'testinstance',
          script: originalScript,
          scope: 'global',
        },
      })

      const calledScript = mockExecuteScript.mock.calls[0][0]
      expect(calledScript).toBe(originalScript)
    })
  })

  describe('output formatting', () => {
    const call = async (args: object = {}) => {
      const r: any = await client.callTool({ name: 'execute_script', arguments: { script: 'x', ...args } })
      return { text: r.content[0].text as string, isError: r.isError === true }
    }

    it('returns the output as it was printed, with the execution id after it', async () => {
      mockExecuteScript.mockResolvedValue(ran(['one', '', '  {"a": "<b>"}'], { executionHistoryId: 'a'.repeat(32) }))
      expect((await call()).text).toBe(`one\n\n  {"a": "<b>"}\n\nExecution id: ${'a'.repeat(32)}`)
      mockExecuteScript.mockResolvedValue(ran(['one']))
      expect((await call()).text).toBe('one')
    })

    it('says how to get output when there is none', async () => {
      mockExecuteScript.mockResolvedValue(ran([]))
      const r = await call()
      expect(r.isError).toBe(false)
      expect(r.text).toContain('no output')
      expect(r.text).toContain('gs.print()')
    })

    it('passes the options, and nothing when they are not given', async () => {
      mockExecuteScript.mockResolvedValue(ran(['x'], { executionHistoryId: 'a'.repeat(32), rollbackRequested: true }))
      expect((await call({ record_for_rollback: true, timeout_seconds: 5 })).text).toContain('Recorded for rollback')
      expect(mockExecuteScript.mock.calls[0][3]).toEqual({ recordForRollback: true, timeoutMs: 5000 })
      await call()
      expect(mockExecuteScript.mock.calls[1][3]).toEqual({})
      expect((await call({ timeout_seconds: 0 })).isError).toBe(true)
      expect(mockExecuteScript).toHaveBeenCalledTimes(2)
    })

    it('is never retried: the script may have run', async () => {
      mockExecuteScript.mockResolvedValue(ran(['x']))
      await call()
      expect((mockWithConnectionRetry.mock.calls[0] as any[])[2]).toEqual({ retry: false })
    })

    it('a script that failed, or that the platform ended, is a tool error with its output', async () => {
      mockExecuteScript.mockResolvedValue(ran(['before', 'Script execution error: boom'], { platformError: 'Script execution error: boom' }))
      expect(await call()).toMatchObject({ isError: true, text: expect.stringMatching(/^before\n.*boom[^]*What it wrote before that stays/) })
      mockExecuteScript.mockResolvedValue(ran([], { cancelledByPlatform: true }))
      expect(await call()).toMatchObject({ isError: true, text: expect.stringContaining('ended the script') })
    })

    it('a script that completed before the cancel is an ordinary result that says it ran', async () => {
      const result = ran(['late'], { executionHistoryId: 'a'.repeat(32), rollbackRequested: true })
      const error = Object.assign(new Error('x'), { code: 'NEX_SCRIPT_STOPPED', timeoutMs: 5000, cancel: { status: 'finished', message: 'm' }, result })
      mockExecuteScript.mockRejectedValue(error)
      const r = await call({ timeout_seconds: 5 })
      expect(r.isError).toBe(false)
      expect(r.text).toMatch(/^late\n[^]*It ran: do not run it again\.\nExecution id: a{32}\nRecorded for rollback/)
      expect(r.text).not.toContain('did not finish')
      error.result = ran([], { platformError: 'Script execution error: boom' })
      expect((await call({ timeout_seconds: 5 })).isError).toBe(true)
    })

    it.each([
      ['cancelled', /The instance cancelled it/, false], ['not_confirmed', /STILL BE RUNNING/, true], ['failed', /STILL BE RUNNING/, true],
    ])('a stop that is %s says what is known', async (status, message, running) => {
      mockExecuteScript.mockRejectedValue(Object.assign(new Error('x'), { code: 'NEX_SCRIPT_STOPPED', timeoutMs: 5000, cancel: { status, message: 'm' } }))
      const r = await call({ timeout_seconds: 5 })
      expect(r.isError).toBe(true)
      expect(r.text).toMatch(message as RegExp)
      expect(r.text).toContain('did not finish in 5 seconds')
      expect(r.text.includes('list_transactions')).toBe(running)
    })
  })

  describe('error handling', () => {
    it('should return isError when credentials fail', async () => {
      mockWithConnectionRetry.mockRejectedValue(
        new Error('No credentials found for auth alias "bad-alias"')
      )

      const result = await client.callTool({
        name: 'execute_script',
        arguments: {
          instance: 'bad-alias',
          script: 'gs.print("test");',
          scope: 'global',
        },
      })

      expect(result.isError).toBe(true)
      const text = (result.content as any[])[0].text
      expect(text).toContain('Error executing script')
      expect(text).toContain('No credentials found')
    })

    it('should return isError when script execution fails', async () => {
      // withConnectionRetry uses default mock implementation
      mockExecuteScript.mockRejectedValue(
        new Error('Script Execution Request resulted in 403')
      )

      const result = await client.callTool({
        name: 'execute_script',
        arguments: {
          instance: 'testinstance',
          script: 'gs.print("test");',
          scope: 'global',
        },
      })

      expect(result.isError).toBe(true)
      const text = (result.content as any[])[0].text
      expect(text).toContain('Error executing script')
      expect(text).toContain('403')
    })

    it('should say the script was not run, and why, when the scope cannot be used', async () => {
      const message =
        "Scope 'x_acme_util' (Acme Utilities) is an installed store/repository application (sys_store_app). " +
        'Scripts - Background can only run in "global" or in an application developed on this instance (sys_app). ' +
        'Run the script in "global" and call the application\'s API fully qualified (e.g. x_acme_util.MyScriptInclude).'
      // The shape core's ScriptScopeError arrives in; recognised by code.
      mockExecuteScript.mockRejectedValue(Object.assign(new Error(message), {
        code: 'NEX_SCRIPT_SCOPE_UNAVAILABLE',
        reason: 'NOT_A_DEVELOPED_APP',
        scope: 'x_acme_util',
      }))

      const result = await client.callTool({
        name: 'execute_script',
        arguments: { script: 'gs.info("x");', scope: 'x_acme_util' },
      })

      expect(result.isError).toBe(true)
      const text = (result.content as any[])[0].text
      expect(text).toBe(`Script not run. ${message}`)
      expect(text).not.toContain('Error executing script')
    })

    it('should keep the generic text for errors carrying a different code', async () => {
      mockExecuteScript.mockRejectedValue(Object.assign(new Error('Session authentication failed.'), {
        code: 'NEX_SESSION_EXPIRED',
      }))

      const result = await client.callTool({
        name: 'execute_script',
        arguments: { script: 'gs.info("x");', scope: 'global' },
      })

      expect(result.isError).toBe(true)
      const text = (result.content as any[])[0].text
      expect(text).toBe('Error executing script: Session authentication failed.')
    })
  })
})
