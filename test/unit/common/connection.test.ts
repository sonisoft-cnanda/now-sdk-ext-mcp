import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'

// Mock the credentials module before importing connection
jest.unstable_mockModule('@servicenow/sdk-cli/dist/auth/index.js', () => ({
  getCredentials: jest.fn(),
}))

// Mock the core library
jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  resolveSessionCredentials: async (alias: string) => (await import('@servicenow/sdk-cli/dist/auth/index.js')).getCredentials(alias),
  SessionAuthError: class extends Error {
    constructor(readonly code: string, readonly remediation: string) {
      super(remediation)
    }
  },
  ServiceNowInstance: jest.fn().mockImplementation((settings: any) => ({
    getHost: () => settings?.credential?.instanceUrl ?? 'https://test.service-now.com',
    getUserName: () => settings?.credential?.username ?? 'test-user',
    _settings: settings,
  })),
  // connection.ts logs through core now, so the mock has to carry the logging
  // surface too — otherwise the import fails before any assertion runs.
  Logger: jest.fn().mockImplementation(() => ({
    debug: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
  })),
  configureLogging: jest.fn(),
  redactValue: jest.fn((value: unknown) => value),
  flushLogs: jest.fn(() => Promise.resolve()),
}))

// Dynamic imports after mocks are set up (required for ESM)
const { getCredentials } = await import('@servicenow/sdk-cli/dist/auth/index.js')
const { ServiceNowInstance, SessionAuthError } = await import('@sonisoft/now-sdk-ext-core')
const { getServiceNowInstance, withConnectionRetry, clearInstance } = await import('../../../src/common/connection.js')

const mockGetCredentials = getCredentials as jest.MockedFunction<typeof getCredentials>

describe('getServiceNowInstance', () => {
  const originalEnv = process.env

  beforeEach(() => {
    jest.clearAllMocks()
    // Reset the module-level cache by clearing mocks — the cache uses a Map
    // keyed by alias, so fresh mocks give fresh behavior
    process.env = { ...originalEnv }
    delete process.env.SN_AUTH_ALIAS
    delete process.env.SN_CRED_STORE_DISABLE
    delete process.env.SN_CRED_STORE_ENABLE
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('should resolve credentials using the provided alias', async () => {
    mockGetCredentials.mockResolvedValue({
      type: 'basic',
      username: 'admin',
      password: 'secret',
      instanceUrl: 'https://testinstance.service-now.com',
    })

    const instance = await getServiceNowInstance('testinstance')

    expect(mockGetCredentials).toHaveBeenCalledWith('testinstance')
    expect(instance).toBeDefined()
  })

  it('should fall back to SN_AUTH_ALIAS env var when no alias is passed', async () => {
    process.env.SN_AUTH_ALIAS = 'env-instance'
    mockGetCredentials.mockResolvedValue({
      type: 'basic',
      username: 'admin',
      password: 'secret',
      instanceUrl: 'https://env-instance.service-now.com',
    })

    const instance = await getServiceNowInstance()

    expect(mockGetCredentials).toHaveBeenCalledWith('env-instance')
    expect(instance).toBeDefined()
  })

  it('should throw when no alias is provided and env var is not set', async () => {
    await expect(getServiceNowInstance()).rejects.toThrow(
      'No instance specified'
    )
    expect(mockGetCredentials).not.toHaveBeenCalled()
  })

  it('preserves the missing-alias code and gives native setup and upgrade guidance', async () => {
    mockGetCredentials.mockRejectedValue(Object.assign(new Error('core native guidance'), {
      code: 'NEX_AUTH_ALIAS_NOT_FOUND',
    }))

    await expect(getServiceNowInstance('bad-native-alias')).rejects.toMatchObject({
      code: 'NEX_AUTH_ALIAS_NOT_FOUND',
      message: expect.stringMatching(/"bad-native-alias".*nex-mcp-auth add.*nex-mcp-auth import --from now-sdk.*SN_CRED_STORE_DISABLE=1/),
    })
  })

  it('preserves the missing-alias code and gives SDK guidance when disable overrides enable', async () => {
    process.env.SN_CRED_STORE_DISABLE = '1'
    process.env.SN_CRED_STORE_ENABLE = '1'
    mockGetCredentials.mockRejectedValue(Object.assign(new Error('Set SN_CRED_STORE_ENABLE=1'), {
      code: 'NEX_AUTH_ALIAS_NOT_FOUND',
    }))

    const result = getServiceNowInstance('bad-sdk-alias')
    await expect(result).rejects.toMatchObject({
      code: 'NEX_AUTH_ALIAS_NOT_FOUND',
      message: expect.stringMatching(/"bad-sdk-alias".*now-sdk auth --list.*now-sdk auth --add/),
    })
    await expect(result).rejects.not.toThrow(/SN_CRED_STORE_ENABLE|nex-mcp-auth/)
  })

  it.each(['NEX_AUTH_REAUTH_REQUIRED', 'NEX_AUTH_TEMPORARY'])(
    'passes credential lookup errors with code %s through unchanged',
    async (code) => {
      const error = Object.assign(new Error('core guidance'), { code })
      mockGetCredentials.mockRejectedValue(error)

      await expect(getServiceNowInstance('lookup-failed')).rejects.toBe(error)
    }
  )

  it('explains the changed default and the opt-out when the bundled store has no usable backend', async () => {
    mockGetCredentials.mockRejectedValue(new SessionAuthError('NEX_AUTH_STORE_UNAVAILABLE', 'Upgrade to systemd >= 256.'))

    await expect(getServiceNowInstance('no-backend')).rejects.toMatchObject({
      code: 'NEX_AUTH_STORE_UNAVAILABLE',
      remediation: expect.stringMatching(/^Upgrade to systemd >= 256\. .*SN_CRED_STORE_DISABLE=1.*nex-mcp-auth backend --set file/),
    })
  })

  it('leaves an unavailable SDK store error unchanged', async () => {
    process.env.SN_CRED_STORE_DISABLE = '1'
    const error = new SessionAuthError('NEX_AUTH_STORE_UNAVAILABLE', 'core guidance')
    mockGetCredentials.mockRejectedValue(error)

    await expect(getServiceNowInstance('sdk-store-locked')).rejects.toBe(error)
  })

  it('gives migration guidance if the alias disappears before a session renews', async () => {
    const error = Object.assign(new Error('core native guidance'), { code: 'NEX_AUTH_ALIAS_NOT_FOUND' })
    mockGetCredentials.mockResolvedValueOnce({
      type: 'basic', username: 'fixture-user', password: 'fabricated', instanceUrl: 'https://fixture.invalid',
    }).mockRejectedValueOnce(error)

    await getServiceNowInstance('removed-before-renewal')
    const settings = jest.mocked(ServiceNowInstance).mock.calls[0]![0]
    const renewal = settings.credentialProvider!()
    await expect(renewal).rejects.toBeInstanceOf(SessionAuthError)
    await expect(renewal).rejects.toMatchObject({
      code: 'NEX_AUTH_ALIAS_NOT_FOUND',
      remediation: expect.stringContaining('nex-mcp-auth import --from now-sdk'),
    })
  })

  it('should cache instances per alias', async () => {
    mockGetCredentials.mockResolvedValue({
      type: 'basic',
      username: 'admin',
      password: 'secret',
      instanceUrl: 'https://cached.service-now.com',
    })

    const first = await getServiceNowInstance('cached-test')
    const second = await getServiceNowInstance('cached-test')

    expect(first).toBe(second)
    // getCredentials should only be called once for the same alias
    expect(mockGetCredentials).toHaveBeenCalledTimes(1)
  })

  it('caches an elevated instance apart from the plain one, and passes the roles on', async () => {
    mockGetCredentials.mockResolvedValue({
      type: 'basic', username: 'admin', password: 'secret', instanceUrl: 'https://elevated.service-now.com',
    })

    const plain = await getServiceNowInstance('elevated-test')
    const elevated = await getServiceNowInstance('elevated-test', { elevatedRoles: ['security_admin'] })

    expect(elevated).not.toBe(plain)
    expect((plain as any)._settings.elevatedRoles).toBeUndefined()
    expect((elevated as any)._settings.elevatedRoles).toEqual(['security_admin'])
    // Each is reused on its own: a plain call never gets the elevated instance.
    expect(await getServiceNowInstance('elevated-test')).toBe(plain)
    expect(await getServiceNowInstance('elevated-test', { elevatedRoles: ['security_admin'] })).toBe(elevated)
    expect(await getServiceNowInstance('elevated-test', { elevatedRoles: [] })).toBe(plain)
  })

  it('reuses one elevated instance whatever the order of its roles', async () => {
    mockGetCredentials.mockResolvedValue({
      type: 'basic', username: 'admin', password: 'secret', instanceUrl: 'https://order.service-now.com',
    })
    const ab = await getServiceNowInstance('order-test', { elevatedRoles: ['b_role', 'a_role'] })
    expect(await getServiceNowInstance('order-test', { elevatedRoles: ['a_role', 'b_role'] })).toBe(ab)
    expect(await getServiceNowInstance('order-test', { elevatedRoles: ['a_role'] })).not.toBe(ab)
  })

  it('should maintain separate cache entries for different aliases', async () => {
    mockGetCredentials.mockImplementation(async (alias: string) => ({
      type: 'basic',
      username: 'admin',
      password: 'secret',
      instanceUrl: `https://${alias}.service-now.com`,
    }))

    const instanceA = await getServiceNowInstance('instance-a')
    const instanceB = await getServiceNowInstance('instance-b')

    expect(instanceA).not.toBe(instanceB)
    expect(mockGetCredentials).toHaveBeenCalledTimes(2)
    expect(mockGetCredentials).toHaveBeenCalledWith('instance-a')
    expect(mockGetCredentials).toHaveBeenCalledWith('instance-b')
  })

  it.each(['explicit', 'environment'])('binds the credential provider to the resolved %s alias', async (selection) => {
    const alias = `provider-${selection}`
    process.env.SN_AUTH_ALIAS = alias
    const initial = {
      type: 'basic' as const,
      username: 'fixture-user',
      password: 'fabricated-initial',
      instanceUrl: 'https://fixture.invalid',
    }
    const renewed = { ...initial, password: 'fabricated-renewed' }
    mockGetCredentials.mockResolvedValueOnce(initial).mockResolvedValueOnce(renewed)

    await getServiceNowInstance(selection === 'explicit' ? alias : undefined)
    process.env.SN_AUTH_ALIAS = 'changed-after-resolution'
    const settings = jest.mocked(ServiceNowInstance).mock.calls[0]![0]

    expect(settings.credential).toEqual(initial)
    expect(typeof settings.credentialProvider).toBe('function')
    await expect(settings.credentialProvider!()).resolves.toEqual(renewed)
    expect(mockGetCredentials.mock.calls).toEqual([[alias], [alias]])
  })

  it.each(['NEX_AUTH_REAUTH_REQUIRED', 'NEX_AUTH_TEMPORARY', 'NEX_SESSION_EXPIRED'])('does not replay an operation or evict its session for %s', async (code) => {
    const alias = `no-replay-${code}`
    mockGetCredentials.mockResolvedValue({
      type: 'basic',
      username: 'fixture-user',
      password: 'fabricated',
      instanceUrl: 'https://fixture.invalid',
    })
    const cached = await getServiceNowInstance(alias)
    const error = Object.assign(new Error('fetch failed: ECONNRESET'), { code })
    const operation = jest.fn<() => Promise<void>>().mockRejectedValue(error)

    await expect(withConnectionRetry(alias, operation)).rejects.toBe(error)

    expect(operation).toHaveBeenCalledTimes(1)
    expect(operation).toHaveBeenCalledWith(cached)
    expect(await getServiceNowInstance(alias)).toBe(cached)
    expect(mockGetCredentials).toHaveBeenCalledTimes(1)
  })

  it('rethrows a scope error unchanged, without replaying the operation', async () => {
    // execute_script recognises core's ScriptScopeError by `code`, so the wrapper
    // must hand back the very same object rather than a rebuilt one.
    const alias = 'scope-error'
    mockGetCredentials.mockResolvedValue({
      type: 'basic',
      username: 'fixture-user',
      password: 'fabricated',
      instanceUrl: 'https://fixture.invalid',
    })
    const cached = await getServiceNowInstance(alias)
    const error = Object.assign(new Error("No application with scope 'x_typo' exists on this instance."), {
      code: 'NEX_SCRIPT_SCOPE_UNAVAILABLE',
      reason: 'SCOPE_NOT_FOUND',
    })
    const operation = jest.fn<() => Promise<void>>().mockRejectedValue(error)

    await expect(withConnectionRetry(alias, operation)).rejects.toBe(error)

    expect(operation).toHaveBeenCalledTimes(1)
    expect(await getServiceNowInstance(alias)).toBe(cached)
  })

  it('still retries a transport failure once with a fresh instance', async () => {
    const alias = 'retry-transport'
    mockGetCredentials.mockResolvedValue({
      type: 'basic',
      username: 'fixture-user',
      password: 'fabricated',
      instanceUrl: 'https://fixture.invalid',
    })
    const error = Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })
    const operation = jest.fn<(instance: InstanceType<typeof ServiceNowInstance>) => Promise<string>>()
      .mockRejectedValueOnce(error).mockResolvedValueOnce('recovered')

    await expect(withConnectionRetry(alias, operation)).resolves.toBe('recovered')

    expect(operation).toHaveBeenCalledTimes(2)
    expect(mockGetCredentials.mock.calls).toEqual([[alias], [alias]])
    expect(operation.mock.calls[0]![0]).not.toBe(operation.mock.calls[1]![0])
  })

  it('does not replay an operation that asks for no retry', async () => {
    mockGetCredentials.mockResolvedValue({
      type: 'basic', username: 'fixture-user', password: 'fabricated', instanceUrl: 'https://fixture.invalid',
    })
    const error = Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })
    const operation = jest.fn<(instance: InstanceType<typeof ServiceNowInstance>) => Promise<string>>().mockRejectedValue(error)
    const first = await getServiceNowInstance('no-retry', { elevatedRoles: ['security_admin'] })
    await expect(withConnectionRetry('no-retry', operation, { elevatedRoles: ['security_admin'], retry: false })).rejects.toBe(error)
    expect(operation).toHaveBeenCalledTimes(1)
    // The failed connection is dropped: the next call builds a fresh one.
    expect(await getServiceNowInstance('no-retry', { elevatedRoles: ['security_admin'] })).not.toBe(first)
  })

  it('keeps a connection a concurrent caller already replaced when a no-retry operation fails', async () => {
    mockGetCredentials.mockResolvedValue({
      type: 'basic', username: 'fixture-user', password: 'fabricated', instanceUrl: 'https://fixture.invalid',
    })
    const options = { elevatedRoles: ['security_admin'], retry: false }
    let replacement: unknown
    const error = Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })
    const operation = jest.fn<(instance: InstanceType<typeof ServiceNowInstance>) => Promise<string>>().mockImplementation(async () => {
      // Another caller's failure evicted this connection and a third built a fresh one, before this one fails.
      clearInstance('concurrent', options)
      replacement = await getServiceNowInstance('concurrent', options)
      throw error
    })
    await expect(withConnectionRetry('concurrent', operation, options)).rejects.toBe(error)
    expect(operation).toHaveBeenCalledTimes(1)
    expect(await getServiceNowInstance('concurrent', options)).toBe(replacement)
  })

  it('retries an elevated operation on a fresh elevated instance, leaving the plain one cached', async () => {
    const alias = 'retry-elevated'
    mockGetCredentials.mockResolvedValue({
      type: 'basic', username: 'fixture-user', password: 'fabricated', instanceUrl: 'https://fixture.invalid',
    })
    const plain = await getServiceNowInstance(alias)
    const error = Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })
    const operation = jest.fn<(instance: InstanceType<typeof ServiceNowInstance>) => Promise<string>>()
      .mockRejectedValueOnce(error).mockResolvedValueOnce('recovered')

    await expect(withConnectionRetry(alias, operation, { elevatedRoles: ['security_admin'] })).resolves.toBe('recovered')

    for (const [instance] of operation.mock.calls) expect((instance as any)._settings.elevatedRoles).toEqual(['security_admin'])
    expect(operation.mock.calls[0]![0]).not.toBe(operation.mock.calls[1]![0])
    expect(await getServiceNowInstance(alias)).toBe(plain)
  })
})
