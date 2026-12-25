import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

// ---- Mock external dependencies before importing the module under test ----

const mockWithConnectionRetry = jest.fn<(alias: any, op: any) => Promise<any>>()
jest.unstable_mockModule('../../../src/common/connection.js', () => ({
  withConnectionRetry: mockWithConnectionRetry,
}))

const mockListKnowledgeBases = jest.fn<(...args: any[]) => Promise<any>>()
const mockGetKnowledgeBase = jest.fn<(...args: any[]) => Promise<any>>()
const mockListCategories = jest.fn<(...args: any[]) => Promise<any>>()
const mockCreateCategory = jest.fn<(...args: any[]) => Promise<any>>()
const mockListArticles = jest.fn<(...args: any[]) => Promise<any>>()
const mockGetArticle = jest.fn<(...args: any[]) => Promise<any>>()
const mockCreateArticle = jest.fn<(...args: any[]) => Promise<any>>()
const mockUpdateArticle = jest.fn<(...args: any[]) => Promise<any>>()
const mockRunLifecycle = jest.fn<(...args: any[]) => Promise<any>>()
const mockPreviewLifecycle = jest.fn<(...args: any[]) => Promise<any>>()
class PolicyRefusal extends Error {}

jest.unstable_mockModule('@sonisoft/now-sdk-ext-core', () => ({
  KnowledgeManager: jest.fn().mockImplementation(() => ({
    listKnowledgeBases: mockListKnowledgeBases,
    getKnowledgeBase: mockGetKnowledgeBase,
    listCategories: mockListCategories,
    createCategory: mockCreateCategory,
    listArticles: mockListArticles,
    getArticle: mockGetArticle,
    createArticle: mockCreateArticle,
    updateArticle: mockUpdateArticle,
    runLifecycle: mockRunLifecycle,
    previewLifecycle: mockPreviewLifecycle,
  })),
  isPolicyRefusal: (e: unknown) => e instanceof PolicyRefusal,
  redactMessage: (m: string) => m,
}))

const {
  registerListKnowledgeBasesTool,
  registerGetKnowledgeBaseTool,
  registerListKbCategoriesTool,
  registerCreateKbCategoryTool,
  registerListKbArticlesTool,
  registerGetKbArticleTool,
  registerCreateKbArticleTool,
  registerUpdateKbArticleTool,
  registerPublishKbArticleTool,
  registerChangeKbArticleStateTool,
} = await import('../../../src/tools/knowledge.js')

// Helper to set up server + client for a specific tool
async function setupTool(registerFn: (server: McpServer) => void) {
  const server = new McpServer({ name: "test-server", version: "1.0.0" })
  registerFn(server)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "1.0.0" })
  await client.connect(clientTransport)
  return { server, client }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockWithConnectionRetry.mockImplementation(async (_alias: any, operation: any) => {
    return operation({})
  })
})

// ============================================================
// list_knowledge_bases
// ============================================================

describe('list_knowledge_bases tool', () => {
  let server: McpServer, client: Client

  beforeEach(async () => {
    ({ server, client } = await setupTool(registerListKnowledgeBasesTool))
  })
  afterEach(async () => { await client.close(); await server.close() })

  it('should be listed as a registered tool', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toContain('list_knowledge_bases')
  })

  it('should not require instance', async () => {
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'list_knowledge_bases')!
    expect(tool.inputSchema.required || []).not.toContain('instance')
  })

  it('should return formatted knowledge bases', async () => {
    mockListKnowledgeBases.mockResolvedValue([
      { sys_id: 'kb1', title: 'IT Knowledge', active: 'true' },
      { sys_id: 'kb2', title: 'HR Knowledge', active: 'true' },
    ])

    const result = await client.callTool({ name: 'list_knowledge_bases', arguments: {} })
    expect(result.isError).toBeFalsy()
    const text = (result.content as any[])[0].text
    expect(text).toContain('2 knowledge base(s)')
    expect(text).toContain('IT Knowledge')
    expect(text).toContain('HR Knowledge')
  })

  it('should return message when no KBs found', async () => {
    mockListKnowledgeBases.mockResolvedValue([])
    const result = await client.callTool({ name: 'list_knowledge_bases', arguments: {} })
    expect(result.isError).toBeFalsy()
    const text = (result.content as any[])[0].text
    expect(text).toContain('No knowledge bases found')
  })

  it('should return isError on failure', async () => {
    mockListKnowledgeBases.mockRejectedValue(new Error('API error'))
    const result = await client.callTool({ name: 'list_knowledge_bases', arguments: {} })
    expect(result.isError).toBe(true)
    expect((result.content as any[])[0].text).toContain('API error')
  })
})

// ============================================================
// get_knowledge_base
// ============================================================

describe('get_knowledge_base tool', () => {
  let server: McpServer, client: Client

  beforeEach(async () => {
    ({ server, client } = await setupTool(registerGetKnowledgeBaseTool))
  })
  afterEach(async () => { await client.close(); await server.close() })

  it('should be listed as a registered tool', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toContain('get_knowledge_base')
  })

  it('should require sys_id', async () => {
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'get_knowledge_base')!
    expect(tool.inputSchema.required).toContain('sys_id')
  })

  it('should return KB details with counts', async () => {
    mockGetKnowledgeBase.mockResolvedValue({
      knowledgeBase: { sys_id: 'kb1', title: 'IT KB', active: 'true' },
      articleCount: 42,
      categoryCount: 5,
    })

    const result = await client.callTool({
      name: 'get_knowledge_base',
      arguments: { sys_id: 'kb1' },
    })

    expect(result.isError).toBeFalsy()
    const text = (result.content as any[])[0].text
    expect(text).toContain('IT KB')
    expect(text).toContain('Articles: 42')
    expect(text).toContain('Categories: 5')
  })

  it('should return isError on failure', async () => {
    mockGetKnowledgeBase.mockRejectedValue(new Error('Not found'))
    const result = await client.callTool({
      name: 'get_knowledge_base',
      arguments: { sys_id: 'bad' },
    })
    expect(result.isError).toBe(true)
  })
})

// ============================================================
// list_kb_categories
// ============================================================

describe('list_kb_categories tool', () => {
  let server: McpServer, client: Client

  beforeEach(async () => {
    ({ server, client } = await setupTool(registerListKbCategoriesTool))
  })
  afterEach(async () => { await client.close(); await server.close() })

  it('should be listed as a registered tool', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toContain('list_kb_categories')
  })

  it('should return formatted categories', async () => {
    mockListCategories.mockResolvedValue([
      { sys_id: 'cat1', label: 'Networking', active: 'true' },
    ])

    const result = await client.callTool({ name: 'list_kb_categories', arguments: {} })
    expect(result.isError).toBeFalsy()
    const text = (result.content as any[])[0].text
    expect(text).toContain('1 category')
    expect(text).toContain('Networking')
  })

  it('should pass filter options to core library', async () => {
    mockListCategories.mockResolvedValue([])

    await client.callTool({
      name: 'list_kb_categories',
      arguments: { knowledge_base_sys_id: 'kb1', active: true },
    })

    expect(mockListCategories).toHaveBeenCalledWith(
      expect.objectContaining({ knowledgeBaseSysId: 'kb1', active: true })
    )
  })
})

// ============================================================
// create_kb_category
// ============================================================

describe('create_kb_category tool', () => {
  let server: McpServer, client: Client

  beforeEach(async () => {
    ({ server, client } = await setupTool(registerCreateKbCategoryTool))
  })
  afterEach(async () => { await client.close(); await server.close() })

  it('should be listed as a registered tool', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toContain('create_kb_category')
  })

  it('should require label and knowledge_base_sys_id', async () => {
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'create_kb_category')!
    expect(tool.inputSchema.required).toContain('label')
    expect(tool.inputSchema.required).toContain('knowledge_base_sys_id')
  })

  it('should create a category and return success', async () => {
    mockCreateCategory.mockResolvedValue({
      sys_id: 'newcat1',
      label: 'VPN Issues',
    })

    const result = await client.callTool({
      name: 'create_kb_category',
      arguments: { label: 'VPN Issues', knowledge_base_sys_id: 'kb1' },
    })

    expect(result.isError).toBeFalsy()
    const text = (result.content as any[])[0].text
    expect(text).toContain('VPN Issues')
    expect(text).toContain('created successfully')
    expect(text).toContain('newcat1')
  })

  it('should return isError on failure', async () => {
    mockCreateCategory.mockRejectedValue(new Error('Duplicate label'))
    const result = await client.callTool({
      name: 'create_kb_category',
      arguments: { label: 'Dup', knowledge_base_sys_id: 'kb1' },
    })
    expect(result.isError).toBe(true)
  })
})

// ============================================================
// list_kb_articles
// ============================================================

describe('list_kb_articles tool', () => {
  let server: McpServer, client: Client

  beforeEach(async () => {
    ({ server, client } = await setupTool(registerListKbArticlesTool))
  })
  afterEach(async () => { await client.close(); await server.close() })

  it('should be listed as a registered tool', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toContain('list_kb_articles')
  })

  it('should return formatted article summaries', async () => {
    mockListArticles.mockResolvedValue([
      { sys_id: 'art1', number: 'KB0010001', short_description: 'How to reset password', workflow_state: 'published' },
      { sys_id: 'art2', number: 'KB0010002', short_description: 'VPN setup guide', workflow_state: 'draft' },
    ])

    const result = await client.callTool({ name: 'list_kb_articles', arguments: {} })
    expect(result.isError).toBeFalsy()
    const text = (result.content as any[])[0].text
    expect(text).toContain('2 article(s)')
    expect(text).toContain('KB0010001')
    expect(text).toContain('How to reset password')
    expect(text).toContain('published')
  })

  it('should pass filter options to core library', async () => {
    mockListArticles.mockResolvedValue([])

    await client.callTool({
      name: 'list_kb_articles',
      arguments: { workflow_state: 'draft', text_search: 'VPN' },
    })

    expect(mockListArticles).toHaveBeenCalledWith(
      expect.objectContaining({ workflowState: 'draft', textSearch: 'VPN' })
    )
  })
})

// ============================================================
// get_kb_article
// ============================================================

describe('get_kb_article tool', () => {
  let server: McpServer, client: Client

  beforeEach(async () => {
    ({ server, client } = await setupTool(registerGetKbArticleTool))
  })
  afterEach(async () => { await client.close(); await server.close() })

  it('should be listed as a registered tool', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toContain('get_kb_article')
  })

  it('should require sys_id', async () => {
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'get_kb_article')!
    expect(tool.inputSchema.required).toContain('sys_id')
  })

  it('should return full article with body', async () => {
    mockGetArticle.mockResolvedValue({
      sys_id: 'art1',
      number: 'KB0010001',
      short_description: 'Password Reset',
      workflow_state: 'published',
      active: 'true',
      article_type: 'text',
      kb_knowledge_base: 'kb1',
      kb_category: 'cat1',
      text: '<p>Steps to reset your password...</p>',
    })

    const result = await client.callTool({
      name: 'get_kb_article',
      arguments: { sys_id: 'art1' },
    })

    expect(result.isError).toBeFalsy()
    const text = (result.content as any[])[0].text
    expect(text).toContain('Password Reset')
    expect(text).toContain('KB0010001')
    expect(text).toContain('published')
    expect(text).toContain('Steps to reset your password')
  })
})

// ============================================================
// create_kb_article
// ============================================================

describe('create_kb_article tool', () => {
  let server: McpServer, client: Client

  beforeEach(async () => {
    ({ server, client } = await setupTool(registerCreateKbArticleTool))
  })
  afterEach(async () => { await client.close(); await server.close() })

  it('should be listed as a registered tool', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toContain('create_kb_article')
  })

  it('should require short_description and knowledge_base_sys_id', async () => {
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'create_kb_article')!
    expect(tool.inputSchema.required).toContain('short_description')
    expect(tool.inputSchema.required).toContain('knowledge_base_sys_id')
  })

  it('should create an article and return success', async () => {
    mockCreateArticle.mockResolvedValue({
      sys_id: 'newart1',
      number: 'KB0010003',
      short_description: 'New Article',
      workflow_state: 'draft',
    })

    const result = await client.callTool({
      name: 'create_kb_article',
      arguments: {
        short_description: 'New Article',
        knowledge_base_sys_id: 'kb1',
        text: '<p>Article content</p>',
      },
    })

    expect(result.isError).toBeFalsy()
    const text = (result.content as any[])[0].text
    expect(text).toContain('New Article')
    expect(text).toContain('created successfully')
    expect(text).toContain('KB0010003')
    expect(text).toContain('draft')
  })

  it('should pass all options to core library', async () => {
    mockCreateArticle.mockResolvedValue({
      sys_id: 'x', number: 'KB001', short_description: 'Test', workflow_state: 'draft',
    })

    await client.callTool({
      name: 'create_kb_article',
      arguments: {
        short_description: 'Test',
        knowledge_base_sys_id: 'kb1',
        text: '<p>body</p>',
        category_sys_id: 'cat1',
        workflow_state: 'draft',
      },
    })

    expect(mockCreateArticle).toHaveBeenCalledWith(
      expect.objectContaining({
        shortDescription: 'Test',
        knowledgeBaseSysId: 'kb1',
        text: '<p>body</p>',
        categorySysId: 'cat1',
      })
    )
  })
})

// ============================================================
// update_kb_article
// ============================================================

describe('update_kb_article tool', () => {
  let server: McpServer, client: Client

  beforeEach(async () => {
    ({ server, client } = await setupTool(registerUpdateKbArticleTool))
  })
  afterEach(async () => { await client.close(); await server.close() })

  it('should be listed as a registered tool', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toContain('update_kb_article')
  })

  it('should require sys_id', async () => {
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'update_kb_article')!
    expect(tool.inputSchema.required).toContain('sys_id')
  })

  it('should update an article and return success', async () => {
    mockUpdateArticle.mockResolvedValue({
      sys_id: 'art1',
      short_description: 'Updated Title',
      workflow_state: 'draft',
    })

    const result = await client.callTool({
      name: 'update_kb_article',
      arguments: { sys_id: 'art1', short_description: 'Updated Title' },
    })

    expect(result.isError).toBeFalsy()
    const text = (result.content as any[])[0].text
    expect(text).toContain('Updated Title')
    expect(text).toContain('updated successfully')
  })

  it('should return isError on failure', async () => {
    mockUpdateArticle.mockRejectedValue(new Error('Not found'))
    const result = await client.callTool({
      name: 'update_kb_article',
      arguments: { sys_id: 'bad' },
    })
    expect(result.isError).toBe(true)
  })
})

// ============================================================
// workflow_state, publish_kb_article, change_kb_article_state
// ============================================================

const ART = 'a'.repeat(32), REP = 'c'.repeat(32)
const snap = (state: string, sysId = ART) => ({ sysId, number: 'KB0010001', version: '1.0', state, latest: true })
const outcome = (action: string, from: string, status: string, ok: boolean, extra: object = {}) =>
  ({ action, user: 'admin', article: snap(from), allowed: true, refusal: null, status, ok, after: null, ...extra })

describe('article state tools', () => {
  let server: McpServer, client: Client
  beforeEach(async () => {
    ({ server, client } = await setupTool((s) => {
      for (const register of [registerCreateKbArticleTool, registerUpdateKbArticleTool, registerPublishKbArticleTool, registerChangeKbArticleStateTool]) register(s)
    }))
  })
  afterEach(async () => { await client.close(); await server.close() })
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await client.callTool({ name, arguments: args })
    return { text: r.content[0].text as string, isError: r.isError === true }
  }

  it.each([
    ['create_kb_article', { short_description: 'x', knowledge_base_sys_id: 'kb1', additional_fields: { workflow_state: 'published' } }],
    ['update_kb_article', { sys_id: ART, workflow_state: 'published' }],
    ['update_kb_article', { sys_id: ART, additional_fields: { workflow_state: 'published' } }],
  ])('%s refuses to set workflow_state before connecting: %j', async (tool, args) => {
    const r = await call(tool, args)
    expect(r.isError).toBe(true)
    expect(r.text).toContain('publish_kb_article')
    expect(r.text).toContain('Nothing was sent')
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
  })

  it('create_kb_article rejects workflow_state published in its schema', async () => {
    expect((await call('create_kb_article', { short_description: 'x', knowledge_base_sys_id: 'kb1', workflow_state: 'published' })).isError).toBe(true)
    expect(mockCreateArticle).not.toHaveBeenCalled()
  })

  it('publish reports the state read back, once and without a retry', async () => {
    mockRunLifecycle.mockResolvedValue(outcome('publish', 'draft', 'published', true, { after: snap('published'), process: { type: 'flow', name: 'Instant Publish' } }))
    const r = await call('publish_kb_article', { sys_id: ART })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('"draft" -> "published" (read back)')
    expect(r.text).toContain('Process: flow "Instant Publish"')
    expect(mockRunLifecycle).toHaveBeenCalledWith('publish', ART, {})
    expect((mockWithConnectionRetry.mock.calls[0] as any[])[2]).toEqual({ retry: false })
  })

  it('publish into review is a success that says it is not published', async () => {
    mockRunLifecycle.mockResolvedValue(outcome('publish', 'draft', 'in_review', true, { after: snap('review') }))
    const r = await call('publish_kb_article', { sys_id: 'KB0010001' })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('NOT published yet')
  })

  it('a refusal, an unchanged article and a platform error are tool errors', async () => {
    mockRunLifecycle.mockResolvedValue(outcome('publish', 'published', 'refused', false, { allowed: false, refusal: { code: 'wrong_state', message: 'must be draft' } }))
    expect(await call('publish_kb_article', { sys_id: ART })).toMatchObject({ isError: true, text: expect.stringContaining('Refused: wrong_state: must be draft') })
    mockRunLifecycle.mockResolvedValue(outcome('publish', 'draft', 'unchanged', false, { after: snap('draft') }))
    expect(await call('publish_kb_article', { sys_id: ART })).toMatchObject({ isError: true, text: expect.stringContaining('state did not change') })
    mockRunLifecycle.mockResolvedValue(outcome('publish', 'draft', 'failed', false, { error: 'boom', after: snap('draft') }))
    expect(await call('publish_kb_article', { sys_id: ART })).toMatchObject({ isError: true, text: expect.stringContaining('Platform error: boom') })
  })

  it('preview runs only the check, even when the action is not possible', async () => {
    mockPreviewLifecycle.mockResolvedValue({ action: 'retire', user: 'admin', article: snap('draft'), allowed: false, refusal: { code: 'wrong_state', message: 'x' } })
    const r = await call('change_kb_article_state', { action: 'retire', article: ART, preview: true })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('retire is NOT possible. Nothing was changed.')
    expect(mockRunLifecycle).not.toHaveBeenCalled()
  })

  it('change_kb_article_state passes a replacement for retire only, and names a new version', async () => {
    mockRunLifecycle.mockResolvedValue(outcome('retire', 'published', 'pending_retirement', true, { after: snap('pending_retirement') }))
    expect((await call('change_kb_article_state', { action: 'retire', article: ART, replacement: REP })).text).toContain('NOT retired yet')
    expect(mockRunLifecycle).toHaveBeenCalledWith('retire', ART, { replacement: REP })
    mockRunLifecycle.mockClear()
    expect((await call('change_kb_article_state', { action: 'recall', article: ART, replacement: REP })).isError).toBe(true)
    expect(mockRunLifecycle).not.toHaveBeenCalled()
    mockRunLifecycle.mockResolvedValue(outcome('checkout', 'published', 'checked_out', true, { after: snap('published'), newVersion: snap('draft', REP) }))
    expect((await call('change_kb_article_state', { action: 'checkout', article: 'KB0010001' })).text).toContain(`New draft version: ${REP}`)
  })

  it('rejects a query in the article id, and reports policy refusals and unknown outcomes', async () => {
    expect((await call('publish_kb_article', { sys_id: 'KB1^ORactive=true' })).isError).toBe(true)
    expect(mockWithConnectionRetry).not.toHaveBeenCalled()
    mockRunLifecycle.mockRejectedValue(new PolicyRefusal('needs execute'))
    expect((await call('publish_kb_article', { sys_id: ART })).text).toBe('Error (publish_kb_article): refused by policy: needs execute')
    mockRunLifecycle.mockRejectedValue(new Error('outcome is unknown'))
    expect((await call('publish_kb_article', { sys_id: ART })).text).toContain('read it with get_kb_article before trying again')
  })
})

// ============================================================
// Whether more match: core returns no total, so only a full page says more may match
// ============================================================

describe('knowledge lists say whether more may match', () => {
  const textOf = (result: any) => (result.content as any[])[0].text as string
  const cases = [
    { tool: 'list_knowledge_bases', register: registerListKnowledgeBasesTool, mock: mockListKnowledgeBases, row: (i: number) => ({ sys_id: `kb${i}`, title: `KB ${i}`, active: 'true' }), empty: 'No knowledge bases found.' },
    { tool: 'list_kb_categories', register: registerListKbCategoriesTool, mock: mockListCategories, row: (i: number) => ({ sys_id: `c${i}`, label: `Cat ${i}`, active: 'true' }), empty: 'No categories found.' },
    { tool: 'list_kb_articles', register: registerListKbArticlesTool, mock: mockListArticles, row: (i: number) => ({ sys_id: `a${i}`, number: `KB00${i}`, short_description: 'x', workflow_state: 'published' }), empty: 'No articles found.' },
  ]

  for (const { tool, register, mock, row, empty } of cases) {
    it(`${tool}: a full page names the next offset; a short or empty page says none`, async () => {
      const { server, client } = await setupTool(register)
      try {
        mock.mockResolvedValue(Array.from({ length: 3 }, (_unused, i) => row(i)))
        expect(textOf(await client.callTool({ name: tool, arguments: { limit: 3, offset: 6 } })))
          .toMatch(new RegExp(`\\n\\nMore: more may match \\(the result reached limit 3\\)\\. Call ${tool} again with the same arguments and offset 9\\.$`))
        mock.mockResolvedValue([row(0)])
        expect(textOf(await client.callTool({ name: tool, arguments: { limit: 3, offset: 9 } }))).toMatch(/\n\nMore: none seen [^\n]*$/)
        mock.mockResolvedValue([])
        expect(textOf(await client.callTool({ name: tool, arguments: { offset: 9 } }))).toBe(`${empty}\nMore: none seen (no count available; records this user may not read are left out unsaid).`)
      } finally { await client.close(); await server.close() }
    })
  }
})
