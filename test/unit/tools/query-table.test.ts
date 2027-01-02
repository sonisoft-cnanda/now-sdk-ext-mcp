import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

// ---- Mock external dependencies before importing the module under test ----

const mockWithConnectionRetry = jest.fn<(alias: any, op: any) => Promise<any>>()
const mockIsRetryableResponse = jest.fn<(resp: any) => boolean>()
jest.unstable_mockModule('../../../src/common/connection.js', () => ({
  withConnectionRetry: mockWithConnectionRetry,
  isRetryableResponse: mockIsRetryableResponse,
}))

const mockGet = jest.fn<(...args: any[]) => Promise<any>>()
// Core's real field check runs; only the columns it reads are the test's.
const realCore = await import('@sonisoft/now-sdk-ext-core')
const column = (name: string, reference?: string) => ({ active: true, definedOn: 'task', inherited: true, label: name, mandatory: false, name, readOnly: false, system: false, type: reference ? 'reference' : 'string', ...(reference ? { reference } : {}) })
const schemaFor = (table: string, names: Array<[string, string?]>) => ({ ancestors: [], columns: names.map(([name, reference]) => column(name, reference)),
  counts: { byTable: [], mandatory: 0, reference: 0, system: 0, total: names.length, withChoices: 0 }, status: 'complete', table: { label: table, name: table, sysId: 'a'.repeat(32) }, warnings: [] })
const mockSchemaRead = jest.fn<(table: string) => Promise<any>>()
const defaultSchemas: Record<string, any> = {
  incident: schemaFor('incident', [['active'], ['caller_id', 'sys_user'], ['number'], ['priority'], ['short_description'], ['sys_id']]),
  sys_user: schemaFor('sys_user', [['department'], ['email'], ['sys_id']]),
}
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  checkQueryFields: realCore.checkQueryFields,
  inStableOrder: realCore.inStableOrder,
  pageOf: realCore.pageOf,
  recordWindowCoverage: realCore.recordWindowCoverage,
  pagesBySysId: realCore.pagesBySysId,
  queryAfter: realCore.queryAfter,
  fieldList: realCore.fieldList,
  isPolicyRefusal: realCore.isPolicyRefusal,
  queryFieldReader: () => (table: string) => mockSchemaRead(table),
  TableAPIRequest: jest.fn().mockImplementation(() => ({
    get: mockGet,
  })),
}))

// Dynamic import after mocks (required for ESM)
const { registerQueryTableTool } = await import('../../../src/tools/query-table.js')

describe('query_table tool', () => {
  let server: McpServer
  let client: Client

  beforeEach(async () => {
    jest.clearAllMocks()
    mockSchemaRead.mockImplementation(async (table: string) => { if (defaultSchemas[table]) return defaultSchemas[table]; throw new Error(`Table ${table} was not found, or this user cannot read its definition.`) })
    mockWithConnectionRetry.mockImplementation(async (_alias: any, operation: any) => {
      return operation({})
    })
    mockIsRetryableResponse.mockReturnValue(false)

    server = new McpServer({ name: "test-server", version: "1.0.0" })
    registerQueryTableTool(server)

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
      expect(names).toContain('query_table')
    })

    it('should have the expected input schema properties', async () => {
      const { tools } = await client.listTools()
      const tool = tools.find((t) => t.name === 'query_table')!
      const props = tool.inputSchema.properties!
      expect(props).toHaveProperty('instance')
      expect(props).toHaveProperty('table')
      expect(props).toHaveProperty('query')
      expect(props).toHaveProperty('fields')
      expect(props).toHaveProperty('limit')
      expect(props).toHaveProperty('display_value')
    })

    it('should require table but not instance', async () => {
      const { tools } = await client.listTools()
      const tool = tools.find((t) => t.name === 'query_table')!
      expect(tool.inputSchema.required).toContain('table')
      expect(tool.inputSchema.required).not.toContain('instance')
    })
  })

  describe('current window coverage', () => {
    it('advertises optional coverage and keeps cursor text identical', async () => {
      const tool = (await client.listTools()).tools.find(t => t.name === 'query_table')!
      expect(tool.inputSchema.properties?.coverage).toMatchObject({type: 'boolean'})
      expect(tool.inputSchema.required).not.toContain('coverage')
      const args = {table: 'incident', limit: 2, after_sys_id: 'a'.repeat(32)}
      mockGet.mockResolvedValue({status: 200, headers: {'x-total-count': '3'}, bodyObject: {result: [{sys_id: 'b'.repeat(32)}]}})
      const plain = await client.callTool({name: 'query_table', arguments: args})
      const detailed = await client.callTool({name: 'query_table', arguments: {...args, coverage: true}})
      expect(plain.structuredContent).toBeUndefined()
      expect(detailed.content).toEqual(plain.content)
      expect(detailed.structuredContent).toEqual({coverage: {state: 'partial', expectedInWindow: 2, returned: 1, unreturned: 1}})
      expect(mockGet).toHaveBeenCalledTimes(2)
    })

    it('does not carry previous gaps forward or infer a missing total', async () => {
      const args = {table: 'incident', coverage: true, limit: 2, offset: 2}
      for (const [headers, expected] of [
        [{'x-total-count': '3'}, {state: 'partial', expectedInWindow: 1, returned: 0, unreturned: 1}],
        [{'x-total-count': '2'}, {state: 'matched', expectedInWindow: 0, returned: 0, unreturned: 0}],
        [{}, {state: 'unknown'}],
      ] as const) {
        mockGet.mockResolvedValue({status: 200, headers, bodyObject: {result: []}})
        const result = await client.callTool({name: 'query_table', arguments: args})
        expect(result.structuredContent).toEqual({coverage: expected})
      }
    })
  })

  describe('table querying', () => {
    it('should query a table and return formatted records', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockResolvedValue({
        bodyObject: {
          result: [
            { sys_id: 'abc', number: 'INC001', short_description: 'Test incident' },
            { sys_id: 'def', number: 'INC002', short_description: 'Another incident' },
          ],
        },
        status: 200,
        statusText: 'OK',
      })

      const result = await client.callTool({
        name: 'query_table',
        arguments: {
          table: 'incident',
          query: 'active=true',
          fields: 'sys_id,number,short_description',
        },
      })

      expect(result.isError).toBeFalsy()
      const text = (result.content as any[])[0].text
      expect(text).toContain('Table: incident')
      expect(text).toContain('Query: active=true')
      expect(text).toContain('Fields: sys_id,number,short_description')
      expect(text).toContain('Records returned: 2')
      expect(text).toContain('INC001')
      expect(text).toContain('INC002')
      expect(text).toContain('--- Record 1 ---')
      expect(text).toContain('--- Record 2 ---')
    })

    it('should pass the instance alias to getServiceNowInstance', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockResolvedValue({
        bodyObject: { result: [] },
        status: 200,
        statusText: 'OK',
      })

      await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident', instance: 'myinstance' },
      })

      expect(mockWithConnectionRetry).toHaveBeenCalledWith('myinstance', expect.any(Function))
    })

    it('should include sysparm_query when query parameter is provided', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockResolvedValue({
        bodyObject: { result: [] },
        status: 200,
        statusText: 'OK',
      })

      await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident', query: 'priority=1' },
      })

      expect(mockGet).toHaveBeenCalledWith(
        'incident',
        expect.objectContaining({ sysparm_query: 'priority=1^ORDERBYsys_id' })
      )
    })

    it('should include sysparm_fields when fields parameter is provided', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockResolvedValue({
        bodyObject: { result: [] },
        status: 200,
        statusText: 'OK',
      })

      await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident', fields: 'sys_id,number' },
      })

      expect(mockGet).toHaveBeenCalledWith(
        'incident',
        expect.objectContaining({ sysparm_fields: 'sys_id,number' })
      )
    })

    it('should set sysparm_display_value when display_value is true', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockResolvedValue({
        bodyObject: { result: [] },
        status: 200,
        statusText: 'OK',
      })

      await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident', display_value: true },
      })

      expect(mockGet).toHaveBeenCalledWith(
        'incident',
        expect.objectContaining({ sysparm_display_value: 'true' })
      )
    })

    it('should not include sysparm_display_value when display_value is false', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockResolvedValue({
        bodyObject: { result: [] },
        status: 200,
        statusText: 'OK',
      })

      await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident' },
      })

      const queryParams = mockGet.mock.calls[0][1] as Record<string, unknown>
      expect(queryParams).not.toHaveProperty('sysparm_display_value')
    })

    it('should use default limit of 20', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockResolvedValue({
        bodyObject: { result: [] },
        status: 200,
        statusText: 'OK',
      })

      await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident' },
      })

      expect(mockGet).toHaveBeenCalledWith(
        'incident',
        expect.objectContaining({ sysparm_limit: 20 })
      )
    })

    it('should respect custom limit parameter', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockResolvedValue({
        bodyObject: { result: [] },
        status: 200,
        statusText: 'OK',
      })

      await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident', limit: 100 },
      })

      expect(mockGet).toHaveBeenCalledWith(
        'incident',
        expect.objectContaining({ sysparm_limit: 100 })
      )
    })
  })

  describe('output formatting', () => {
    it('limits an empty result to the current page when the total is unknown', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockResolvedValue({
        bodyObject: { result: [] },
        status: 200,
        statusText: 'OK',
      })

      const result = await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident' },
      })

      const text = (result.content as any[])[0].text
      expect(text).toContain('Records returned: 0')
      expect(text).toContain('No records returned on this page.')
      expect(text).toContain('More: unknown.')
      expect(text).toContain('offset 20')
    })

    it('should format each record as JSON', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockResolvedValue({
        bodyObject: {
          result: [{ sys_id: 'abc', name: 'Test Record' }],
        },
        status: 200,
        statusText: 'OK',
      })

      const result = await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident' },
      })

      const text = (result.content as any[])[0].text
      // Verify it's valid JSON inside the output
      expect(text).toContain('"sys_id": "abc"')
      expect(text).toContain('"name": "Test Record"')
    })
  })

  describe('error handling', () => {
    it('should return isError when credentials fail', async () => {
      mockWithConnectionRetry.mockRejectedValue(
        new Error('No credentials found for auth alias "bad"')
      )

      const result = await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident' },
      })

      expect(result.isError).toBe(true)
      const text = (result.content as any[])[0].text
      expect(text).toContain('Error querying table')
      expect(text).toContain('No credentials found')
    })

    it('should return isError when API returns non-200 status', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockResolvedValue({
        bodyObject: null,
        status: 403,
        statusText: 'Forbidden',
      })

      const result = await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident' },
      })

      expect(result.isError).toBe(true)
      const text = (result.content as any[])[0].text
      expect(text).toContain('HTTP 403')
      expect(text).toContain('Forbidden')
    })

    it('should return isError when TableAPIRequest.get() throws', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockRejectedValue(new Error('Network error'))

      const result = await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident' },
      })

      expect(result.isError).toBe(true)
      const text = (result.content as any[])[0].text
      expect(text).toContain('Error querying table')
      expect(text).toContain('Network error')
    })

    it('should handle null response from TableAPIRequest', async () => {
      // withConnectionRetry uses default mock implementation
      mockGet.mockResolvedValue(null)

      const result = await client.callTool({
        name: 'query_table',
        arguments: { table: 'incident' },
      })

      expect(result.isError).toBe(true)
      const text = (result.content as any[])[0].text
      expect(text).toContain('Error querying table')
    })
  })

  describe('pages', () => {
    const ok = (result: unknown, headers: Record<string, string> = {}) => ({ status: 200, statusText: 'OK', headers, bodyObject: { result } })
    const callTool = (args: Record<string, unknown>) => client.callTool({ name: 'query_table', arguments: { table: 'incident', ...args } })
    const text = (result: any) => (result.content as any[])[0].text as string
    const rows = (n: number) => Array.from({ length: n }, (_unused, index) => ({ number: `INC${index}` }))
    beforeEach(() => {
      mockWithConnectionRetry.mockImplementation(async (_alias: any, op: any) => op({}))
      mockIsRetryableResponse.mockReturnValue(false)
    })

    it('passes offset, and sorts by sys_id unless the query has its own order, so that pages do not overlap', async () => {
      mockGet.mockResolvedValue(ok(rows(2), { 'x-total-count': '5' }))
      await callTool({ query: 'active=true', limit: 2, offset: 2 })
      expect(mockGet.mock.calls[0][1]).toMatchObject({ sysparm_limit: 2, sysparm_offset: 2, sysparm_query: 'active=true^ORDERBYsys_id' })
      await callTool({ query: 'active=true^ORDERBYDESCnumber' })
      expect(mockGet.mock.calls[1][1]).toMatchObject({ sysparm_offset: 0, sysparm_query: 'active=true^ORDERBYDESCnumber' })
      await callTool({})
      expect(mockGet.mock.calls[2][1]).toMatchObject({ sysparm_query: 'ORDERBYsys_id' })
    })

    it('names the next offset while more match, and says when the last page is reached', async () => {
      mockGet.mockResolvedValue(ok(rows(2), { 'x-total-count': '5' }))
      expect(text(await callTool({ limit: 2, offset: 2 }))).toContain('Records returned: 2 (3-4 of 5 matching)\nMore: 1 more match. Call query_table again with the same arguments and offset 4.')
      mockGet.mockResolvedValue(ok(rows(1), { 'x-total-count': '5' }))
      expect(text(await callTool({ limit: 2, offset: 4 }))).toContain('Records returned: 1 (5-5 of 5 matching)\nMore: none. This is the last page.')
      mockGet.mockResolvedValue(ok(rows(3), { 'x-total-count': '3' }))
      expect(text(await callTool({ limit: 20 }))).toContain('More: none. Every matching record is in this result.')
    })

    it('goes by the total, not by a short page: rows the user may not read are left out after counting', async () => {
      mockGet.mockResolvedValue(ok(rows(15), { 'x-total-count': '40' }))
      const page = text(await callTool({ limit: 20 }))
      // The next page starts after the window of 20: offset 15 would read five of these records again.
      expect(page).toContain('Records returned: 15 (1-20 of 40 matching)')
      expect(page).toContain('Not returned: 5 in this range, which this user may not read.')
      expect(page).toContain('More: 20 more match. Call query_table again with the same arguments and offset 20.')
    })

    it('an empty window is not the end while the total says more match', async () => {
      // Measured: a table answered 0 rows with X-Total-Count 54.
      mockGet.mockResolvedValue(ok([], { 'x-total-count': '54' }))
      expect(text(await callTool({ limit: 20 }))).toContain('More: 34 more match. Call query_table again with the same arguments and offset 20.')
      expect(text(await callTool({ limit: 20, offset: 40 }))).toContain('More: none.')
    })

    it('an empty window after a sys_id goes on inside that range', async () => {
      const id = 'a'.repeat(32)
      mockGet.mockResolvedValue(ok([], { 'x-total-count': '30' }))
      expect(text(await callTool({ limit: 20, after_sys_id: id }))).toContain('Call query_table again with the same arguments and offset 20.')
      mockGet.mockResolvedValue(ok([{ number: 'INC9', sys_id: 'b'.repeat(32) }], { 'x-total-count': '70' }))
      const next = text(await callTool({ limit: 20, after_sys_id: id, offset: 20 }))
      expect(mockGet.mock.calls[1][1]).toMatchObject({ sysparm_offset: 20, sysparm_query: `sys_id>${id}^ORDERBYsys_id` })
      expect(next).toContain(`after_sys_id ${'b'.repeat(32)}, without offset.`)
    })

    it('names the next page by the last sys_id when the order is its own, and reads after it', async () => {
      const id = (n: number) => `${String(n).padStart(4, '0')}${'a'.repeat(28)}`
      mockGet.mockResolvedValue(ok([{ number: 'INC1', sys_id: id(1) }, { number: 'INC2', sys_id: id(2) }], { 'x-total-count': '5' }))
      const first = text(await callTool({ query: 'active=true', fields: 'number', limit: 2 }))
      // sys_id was asked for to name the next page, and is not shown: fields did not name it.
      expect(mockGet.mock.calls[0][1]).toMatchObject({ sysparm_fields: 'number,sys_id' })
      expect(first).not.toContain(id(1) + '"')
      expect(first).toContain(`More: 3 more match. Call query_table again with the same arguments and after_sys_id ${id(2)}. To read them all into a file instead, call export_records.`)
      mockGet.mockResolvedValue(ok([{ number: 'INC3', sys_id: id(3) }], { 'x-total-count': '1' }))
      const second = text(await callTool({ query: 'active=true', fields: 'number', limit: 2, after_sys_id: id(2) }))
      expect(mockGet.mock.calls[1][1]).toMatchObject({ sysparm_offset: 0, sysparm_query: `active=true^sys_id>${id(2)}^ORDERBYsys_id` })
      expect(second).toContain(`Records returned: 1 (the first 1 after sys_id ${id(2)} of 1 left after it)`)
      expect(second).toContain('More: none. This is the last page.')
    })

    it('refuses after_sys_id with a query that has its own order', async () => {
      for (const args of [{ query: 'ORDERBYnumber', after_sys_id: 'a'.repeat(32) }, { query: 'a=1^NQb=2', after_sys_id: 'a'.repeat(32) }]) {
        const result = await callTool(args)
        expect(result.isError).toBe(true)
        expect(text(result)).toContain('after_sys_id reads the next records in sys_id order')
      }
      expect(mockGet).not.toHaveBeenCalled()
    })

    it.each([0, 1])('without a total, advances a window of %i visible records relative to its cursor', async count => {
      const cursor = 'a'.repeat(32)
      mockGet.mockResolvedValue(ok(count ? [{ sys_id: 'b'.repeat(32) }] : []))
      const page = text(await callTool({ after_sys_id: cursor, offset: 20, limit: 20 }))
      expect(page).toContain('More: unknown.')
      expect(page).toContain(`offset 40, keeping after_sys_id ${cursor}`)
      expect(page).not.toMatch(/More: none|last page|Every matching|No records found|call export_records/)
    })

    it('without a total, a full page says that more may match', async () => {
      mockGet.mockResolvedValue(ok(rows(2)))
      expect(text(await callTool({ limit: 2 }))).toContain('More: more records may match. Call query_table again with the same arguments and offset 2.')
    })
  })

  describe('fields the table does not have, and responses that are not a list (NSE-6, NSE-32)', () => {
    const ok = (result: unknown, headers: Record<string, string> = {}) => ({ status: 200, statusText: 'OK', headers, bodyObject: { result } })
    const callTool = (args: Record<string, unknown>) => client.callTool({ name: 'query_table', arguments: { table: 'incident', ...args } })
    const text = (result: any) => (result.content as any[])[0].text as string
    beforeEach(() => {
      mockWithConnectionRetry.mockImplementation(async (_alias: any, op: any) => op({}))
      mockIsRetryableResponse.mockReturnValue(false)
    })

    it('refuses an unknown field in the query before querying, with the column meant', async () => {
      const result = await callTool({ query: 'active=true^priorty=1' })
      expect(result.isError).toBe(true)
      expect(text(result)).toMatch(/^unknown field 'priorty' on incident \(did you mean priority\?\)\. The Table API ignores/)
      expect(mockGet).not.toHaveBeenCalled()
    })

    it('follows a dot-walk, and checks the fields list too', async () => {
      const walk = await callTool({ query: 'caller_id.departmnt=IT' })
      expect(text(walk)).toContain("unknown field 'departmnt' on sys_user, in 'caller_id.departmnt' (did you mean department?)")
      const listed = await callTool({ fields: 'number,shortdescription' })
      expect(text(listed)).toContain("unknown field 'shortdescription' on incident")
      expect(mockGet).not.toHaveBeenCalled()
    })

    it('queries with validate: false, and says what it could not check when the columns cannot be read', async () => {
      mockGet.mockResolvedValue(ok([{ number: 'INC1' }]))
      expect((await callTool({ query: 'priorty=1', validate: false })).isError).toBeFalsy()
      expect(mockSchemaRead).not.toHaveBeenCalled()
      mockSchemaRead.mockRejectedValue(new Error('HTTP 403'))
      const unread = await callTool({ query: 'priority=1' })
      expect(unread.isError).toBeFalsy()
      expect(text(unread)).toContain('Not checked: the fields were not checked')
    })

    it.each([[undefined, 'no result'], [null, 'result null'], [{ a: 1 }, 'result object'], [[1, 2], 'a result with entries that are not records']])(
      'reports a result of %j as an error, never as no records', async (result, shape) => {
        mockGet.mockResolvedValue(ok(result))
        const outcome = await callTool({ query: 'active=true' })
        expect(outcome.isError).toBe(true)
        expect(text(outcome)).toBe(`Error querying table "incident": the instance returned no list of records (HTTP 200 with ${shape}).`)
      })

    it('says how many match in all when the instance gives the total', async () => {
      mockGet.mockResolvedValue(ok([{ number: 'INC1' }, { number: 'INC2' }], { 'x-total-count': '57' }))
      const paged = text(await callTool({ query: 'active=true', limit: 2 }))
      expect(paged).toContain('Records returned: 2 (1-2 of 57 matching)')
      expect(paged).toContain('More: 55 more match. Call query_table again with the same arguments and offset 2.')
      mockGet.mockResolvedValue(ok([], { 'x-total-count': '0' }))
      expect(text(await callTool({ query: 'active=true' }))).toContain('No records found matching the query.')
    })
  })
})

