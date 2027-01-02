import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import type { AliasInfo, StoreSummary } from '@sonisoft/sn-credstore'

// Mocked before import: the resource module reaches the credential store and core.
const mockListAliases = jest.fn<() => Promise<StoreSummary>>()
const mockGetClientCredentialAlias = jest.fn<() => AliasInfo | undefined>()
const mockResolveCredential = jest.fn()
jest.unstable_mockModule('@sonisoft/sn-credstore', () => ({
  listAliases: mockListAliases,
  getClientCredentialAlias: mockGetClientCredentialAlias,
  resolveCredential: mockResolveCredential,
}))
jest.unstable_mockModule('../../../src/common/connection.js', () => ({
  withConnectionRetry: jest.fn(),
}))
const mockSchemaRead = jest.fn<(table: string, options?: object) => Promise<unknown>>()
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  ScopeManager: jest.fn().mockImplementation(() => ({ getCurrentApplication: jest.fn() })),
  UpdateSetManager: jest.fn().mockImplementation(() => ({ getCurrentUpdateSet: jest.fn() })),
  EffectiveSchema: jest.fn().mockImplementation(() => ({ read: mockSchemaRead })),
}))

const { withConnectionRetry } = await import('../../../src/common/connection.js')
const { registerServiceNowResources } = await import('../../../src/resources/servicenow.js')
const { registerGetAuthStatusTool } = await import('../../../src/tools/auth-status.js')
const { createTestClientServer } = await import('../../helpers/mcp-test-helpers.js')

const mockRetry = withConnectionRetry as jest.MockedFunction<any>

async function connect() {
  return createTestClientServer((server) => {
    registerServiceNowResources(server)
    registerGetAuthStatusTool(server)
  })
}

describe('servicenow:// resources', () => {
  const env = process.env

  beforeEach(() => {
    jest.clearAllMocks()
    mockListAliases.mockReset()
    mockGetClientCredentialAlias.mockReset()
    process.env = { ...env }
    delete process.env.NOW_SDK_KEYCHAIN_PATCHED
    delete process.env.SN_CRED_STORE_ENABLE
    delete process.env.SN_CRED_STORE_DISABLE
    delete process.env.SN_CRED_STORE_CLIENT_ALIAS
    delete process.env.SN_AUTH_ALIAS
  })

  afterEach(() => { process.env = env })

  describe('discovery', () => {
    it('advertises the static resource and the templated ones separately', async () => {
      const { client } = await connect()

      const { resources } = await client.listResources()
      const { resourceTemplates } = await client.listResourceTemplates()

      expect(resources.map((r) => r.uri)).toContain('servicenow://instances')
      expect(resourceTemplates.map((t) => t.uriTemplate).sort()).toEqual([
        'servicenow://{alias}/schema/{table}',
        'servicenow://{alias}/scope/current',
        'servicenow://{alias}/update-set/current',
      ])
    })
  })

  describe('servicenow://instances', () => {
    it('reports the SDK credential store when disable overrides enable', async () => {
      process.env.SN_AUTH_ALIAS = 'dev'
      process.env.SN_CRED_STORE_DISABLE = '1'
      process.env.SN_CRED_STORE_ENABLE = '1'
      process.env.NOW_SDK_KEYCHAIN_PATCHED = '1'
      const { client } = await connect()

      const res = await client.readResource({ uri: 'servicenow://instances' })
      const body = JSON.parse(res.contents[0].text as string)

      expect(body.credentialStore).toBe('sdk')
      expect(body.aliases).toBeNull()
      expect(body.defaultAlias).toBe('dev')
      expect(body.note).toContain('now-sdk auth --list')
      expect(mockListAliases).not.toHaveBeenCalled()
      expect(mockGetClientCredentialAlias).not.toHaveBeenCalled()
    })

    it('lists native aliases by default and keeps MCP alias selection explicit', async () => {
      mockListAliases.mockResolvedValue({
        store: 'file', description: 'Fixture store', path: '/private/store-path',
        aliases: [{ alias: 'dev', isDefault: true, type: 'oauth', instanceUrl: 'https://dev.service-now.com' }],
      })
      const { client } = await connect()

      const body = JSON.parse(
        (await client.readResource({ uri: 'servicenow://instances' })).contents[0].text as string
      )

      expect(body.credentialStore).toBe('sn-credstore')
      expect(body.backend).toBe('file')
      expect(body.defaultAlias).toBeNull()
      expect(body.aliases).toHaveLength(1)
      expect(body.aliases[0].alias).toBe('dev')
      expect(body.path).toBeUndefined()
    })

    it('shares public metadata with the read-only tool without exposing credentials', async () => {
      const alias = {
        alias: 'dev', isDefault: true, type: 'basic' as const,
        instanceUrl: 'https://user:SUPER-SECRET-URL@dev.service-now.com/path?token=SUPER-SECRET-TOKEN',
        username: 'fixture-admin', password: 'SUPER-SECRET', access_token: 'SUPER-SECRET-TOKEN',
      }
      mockListAliases.mockResolvedValue({
        store: 'file', description: 'Fixture store', path: '/private/store-path', aliases: [alias],
      })
      const { client } = await connect()

      const text = (await client.readResource({ uri: 'servicenow://instances' })).contents[0].text as string
      const statusTool = (await client.listTools()).tools.find(({ name }) => name === 'get_auth_status')
      const result = await client.callTool({ name: 'get_auth_status', arguments: {} })

      expect(statusTool?.annotations?.readOnlyHint).toBe(true)
      expect(statusTool?.inputSchema?.properties).toEqual({})
      expect(result.structuredContent).toEqual(JSON.parse(text))
      expect(result.structuredContent?.aliases).toEqual([
        { alias: 'dev', source: 'vault', isDefault: true, type: 'basic', instanceUrl: 'https://dev.service-now.com' },
      ])
      expect(mockResolveCredential).not.toHaveBeenCalled()
      expect(text).not.toContain('SUPER-SECRET')
      expect(text).not.toContain('fixture-admin')
      expect(JSON.stringify(result)).not.toContain('SUPER-SECRET')
    })

    it.each([
      ['STORE_UNAVAILABLE', 'SN_CRED_STORE_PATH'],
      ['STORE_DECRYPT_FAILED', 'host and user account'],
      ['STORE_CORRUPT', 'backup'],
      ['PLAINTEXT_NOT_PERMITTED', 'encrypted backend'],
    ])('sanitizes %s while reporting the headless client alias', async (code, guidance) => {
      process.env.SN_AUTH_ALIAS = 'machine'
      mockGetClientCredentialAlias.mockReturnValue({
        alias: 'machine', isDefault: false, type: 'oauth', instanceUrl: 'https://dev.service-now.com',
      })
      mockListAliases.mockRejectedValue(Object.assign(new Error('private payload'), {
        code,
        remediation: 'private path',
      }))
      const { client } = await connect()

      const text = (await client.readResource({ uri: 'servicenow://instances' })).contents[0].text as string
      const body = JSON.parse(text)

      expect(body.defaultAlias).toBe('machine')
      expect(body.clientCredential.alias).toBe('machine')
      expect(body.aliases).toBeNull()
      expect(body.error).toBe('The stored aliases could not be read.')
      expect(body.errorCode).toBe(code)
      expect(body.remediation).toContain(guidance)
      const result = await client.callTool({ name: 'get_auth_status', arguments: {} })
      expect(result.structuredContent).toEqual(body)
      expect(JSON.stringify(result)).not.toMatch(/private|doctor/)
      expect(mockResolveCredential).not.toHaveBeenCalled()
    })

    it('keeps unrecognized error codes private', async () => {
      mockListAliases.mockRejectedValue(Object.assign(new Error('private payload'), { code: 'private code' }))
      const { client } = await connect()
      const result = await client.callTool({ name: 'get_auth_status', arguments: {} })

      expect(result.structuredContent?.errorCode).toBeUndefined()
      expect(result.structuredContent?.remediation).toContain('nex-mcp-auth backend')
      expect(JSON.stringify(result)).not.toMatch(/private|doctor/)
    })

    it('reports both origins and client precedence for an alias conflict', async () => {
      mockGetClientCredentialAlias.mockReturnValue({
        alias: 'dev', isDefault: false, type: 'oauth', instanceUrl: 'https://headless.service-now.com',
      })
      mockListAliases.mockResolvedValue({
        store: 'file', description: 'Fixture store', path: '/private/store-path',
        aliases: [{ alias: 'dev', isDefault: true, type: 'basic', instanceUrl: 'https://stored.service-now.com' }],
      })
      const { client } = await connect()
      const result = await client.callTool({ name: 'get_auth_status', arguments: {} })

      expect(result.structuredContent?.aliases).toMatchObject([
        { alias: 'dev', source: 'client_credentials', instanceUrl: 'https://headless.service-now.com' },
        { alias: 'dev', source: 'vault', instanceUrl: 'https://stored.service-now.com' },
      ])
      expect(result.structuredContent?.aliasConflict).toMatchObject({
        alias: 'dev', precedence: 'client_credentials', warning: expect.stringContaining('takes precedence'),
      })
    })

    it('reports a conflict even when the client configuration is invalid', async () => {
      process.env.SN_CRED_STORE_CLIENT_ALIAS = 'dev'
      mockGetClientCredentialAlias.mockImplementation(() => { throw new Error('private metadata') })
      mockListAliases.mockResolvedValue({
        store: 'file', description: 'Fixture store', path: '/private/store-path',
        aliases: [{ alias: 'dev', isDefault: true, type: 'basic', instanceUrl: 'https://stored.service-now.com' }],
      })
      const { client } = await connect()
      const result = await client.callTool({ name: 'get_auth_status', arguments: {} })

      expect(result.structuredContent?.clientCredential).toBeNull()
      expect(result.structuredContent?.clientCredentialError).toContain('SN_CRED_STORE_CLIENT_ALIAS')
      expect(result.structuredContent?.aliasConflict).toMatchObject({ alias: 'dev', precedence: 'client_credentials' })
      expect(JSON.stringify(result)).not.toContain('private metadata')
    })
  })

  describe('alias-scoped resources', () => {
    it('passes the alias FROM THE URI, not an ambient default', async () => {
      // The whole reason the alias is in the URI: servicenow://prod/... must not
      // resolve against whatever SN_AUTH_ALIAS happens to be.
      process.env.SN_AUTH_ALIAS = 'dev'
      mockRetry.mockResolvedValue({ scope: 'x_app' })
      const { client } = await connect()

      await client.readResource({ uri: 'servicenow://prod/scope/current' })

      expect(mockRetry).toHaveBeenCalledTimes(1)
      expect(mockRetry.mock.calls[0][0]).toBe('prod')
    })

    it('routes through withConnectionRetry like the tools do', async () => {
      mockRetry.mockResolvedValue({ sysId: 'abc', name: 'Dev set' })
      const { client } = await connect()

      const body = JSON.parse(
        (await client.readResource({ uri: 'servicenow://dev/update-set/current' })).contents[0].text as string
      )

      expect(mockRetry).toHaveBeenCalled()
      expect(body.name).toBe('Dev set')
    })

    it('propagates a read failure rather than returning it as content', async () => {
      // Tools return {isError:true} so a model reasoning about the result can see
      // the failure in-band. A resource is attached, not reasoned over, so a
      // failed read is a protocol error — returning a JSON body saying "failed"
      // would look like successfully attached content.
      mockRetry.mockRejectedValue(new Error('No credentials found for auth alias "prod"'))
      const { client } = await connect()

      await expect(
        client.readResource({ uri: 'servicenow://prod/scope/current' })
      ).rejects.toThrow(/No credentials found/)
    })

    it('extracts both variables from the schema template', async () => {
      mockRetry.mockResolvedValue({ table: 'incident', fields: [] })
      const { client } = await connect()

      await client.readResource({ uri: 'servicenow://prod/schema/incident' })

      expect(mockRetry.mock.calls[0][0]).toBe('prod')
    })

    it('reads the columns a record has, inherited ones included, without choice values', async () => {
      // The resource is attached as context, so it stays cheap; and it must not stop at the table's own columns.
      mockSchemaRead.mockResolvedValue({
        ancestors: [{ label: 'Task', name: 'task', sysId: 'b'.repeat(32) }],
        columns: [{ active: true, definedOn: 'task', inherited: true, label: 'State', mandatory: false, maxLength: 40, name: 'state', readOnly: false, system: false, type: 'integer', choices: { count: 2, kind: 'dropdown', table: 'incident', allowsNone: true } }],
        counts: { byTable: [], mandatory: 0, reference: 0, system: 0, total: 1, withChoices: 1 },
        status: 'complete', table: { label: 'Incident', name: 'incident', sysId: 'a'.repeat(32) }, warnings: [],
      })
      mockRetry.mockImplementation(async (_alias: unknown, operation: (instance: object) => Promise<unknown>) => operation({}))
      const { client } = await connect()

      const result = await client.readResource({ uri: 'servicenow://prod/schema/incident' })

      expect(mockSchemaRead).toHaveBeenCalledWith('incident', { inlineChoices: 0 })
      const document = JSON.parse((result.contents[0] as { text: string }).text)
      expect(document).toEqual({
        table: 'incident', label: 'Incident', superClass: 'task', status: 'complete', warnings: [],
        counts: { byTable: [], mandatory: 0, reference: 0, system: 0, total: 1, withChoices: 1 },
        fields: [{
          name: 'state', label: 'State', internalType: 'integer', definedOn: 'task', inherited: true,
          maxLength: 40, mandatory: false, readOnly: false,
          choices: { count: 2, kind: 'dropdown', table: 'incident', allowsNone: true },
        }],
      })
    })
  })
})
