import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { KnowledgeManager, isPolicyRefusal, type KnowledgeLifecycleAction, type KnowledgeLifecyclePreview, type KnowledgeLifecycleResult } from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { annotationsFor } from "../common/annotations.js";
import { clean, cleanMessage, text as textResult } from "../common/tool-text.js";
import { moreFromPage, nextPage } from "../common/more-line.js";

/**
 * Instance parameter description shared across knowledge tools.
 */
const INSTANCE_DESC =
  "The ServiceNow instance auth alias to use. " +
  'Find configured aliases with `get_auth_status` (e.g., "myinstance", "prod", "test"). ' +
  'The user will typically refer to this by name when saying things like "on my myinstance instance". ' +
  "If not provided, falls back to the SN_AUTH_ALIAS environment variable.";

// ============================================================
// 1. list_knowledge_bases
// ============================================================

export function registerListKnowledgeBasesTool(server: McpServer): void {
  server.registerTool(
    "list_knowledge_bases",
    {
      annotations: annotationsFor("list_knowledge_bases"),
      title: "List Knowledge Bases",
      description:
        "List knowledge bases on a ServiceNow instance. Returns knowledge base records " +
        "from the kb_knowledge_base table with optional filtering by active status and " +
        "encoded query. Use this to discover available KBs before browsing articles or categories.",
      inputSchema: {
        instance: z.string().optional().describe(INSTANCE_DESC),
        query: z
          .string()
          .optional()
          .describe(
            "Optional encoded query to filter knowledge bases " +
            '(e.g., "titleLIKEIT" to find KBs with "IT" in the title).'
          ),
        active: z
          .boolean()
          .optional()
          .describe("Filter by active status. Omit to return all."),
        limit: z
          .number()
          .int()
          .min(1)
          .default(20)
          .describe("Maximum number of records to return (default 20)."),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Number of records to skip for pagination (default 0)."),
      },
    },
    async ({ instance, query, active, limit, offset }) => {
      try {
        const results = await withConnectionRetry(instance, async (snInstance) => {
          const mgr = new KnowledgeManager(snInstance);
          return await mgr.listKnowledgeBases({ query, active, limit, offset });
        });

        // Core returns no total, so only a full page says more may match.
        const more = moreFromPage(results.length, limit, nextPage("list_knowledge_bases", offset + results.length), offset + results.length).line;
        if (results.length === 0) {
          return {
            content: [{ type: "text" as const, text: `No knowledge bases found.\n${more}` }],
          };
        }

        const lines = results.map(
          (kb) =>
            `- ${kb.title} (sys_id: ${kb.sys_id}, active: ${kb.active})`
        );
        return {
          content: [
            {
              type: "text" as const,
              text: `Found ${results.length} knowledge base(s):\n\n${lines.join("\n")}\n\n${more}`,
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: `Error listing knowledge bases: ${message}` }],
          isError: true,
        };
      }
    }
  );
}

// ============================================================
// 2. get_knowledge_base
// ============================================================

export function registerGetKnowledgeBaseTool(server: McpServer): void {
  server.registerTool(
    "get_knowledge_base",
    {
      annotations: annotationsFor("get_knowledge_base"),
      title: "Get Knowledge Base Details",
      description:
        "Get details of a specific knowledge base by sys_id, including the total number " +
        "of articles and categories. Use this to understand the scope of a KB before " +
        "browsing its contents.",
      inputSchema: {
        instance: z.string().optional().describe(INSTANCE_DESC),
        sys_id: z.string().describe("The sys_id of the knowledge base."),
      },
    },
    async ({ instance, sys_id }) => {
      try {
        const result = await withConnectionRetry(instance, async (snInstance) => {
          const mgr = new KnowledgeManager(snInstance);
          return await mgr.getKnowledgeBase(sys_id);
        });

        const kb = result.knowledgeBase;
        const text =
          `Knowledge Base: ${kb.title}\n` +
          `sys_id: ${kb.sys_id}\n` +
          `Active: ${kb.active}\n` +
          `Articles: ${result.articleCount}\n` +
          `Categories: ${result.categoryCount}`;

        return {
          content: [{ type: "text" as const, text }],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: `Error getting knowledge base: ${message}` }],
          isError: true,
        };
      }
    }
  );
}

// ============================================================
// 3. list_kb_categories
// ============================================================

export function registerListKbCategoriesTool(server: McpServer): void {
  server.registerTool(
    "list_kb_categories",
    {
      annotations: annotationsFor("list_kb_categories"),
      title: "List Knowledge Categories",
      description:
        "List knowledge base categories from the kb_category table. Filter by knowledge " +
        "base, parent category, active status, or encoded query. Use this to understand " +
        "a KB's taxonomy before creating or categorizing articles.",
      inputSchema: {
        instance: z.string().optional().describe(INSTANCE_DESC),
        knowledge_base_sys_id: z
          .string()
          .optional()
          .describe("Filter categories by knowledge base sys_id."),
        parent_category: z
          .string()
          .optional()
          .describe("Filter by parent category sys_id to get subcategories."),
        query: z.string().optional().describe("Optional encoded query for additional filtering."),
        active: z.boolean().optional().describe("Filter by active status. Omit to return all."),
        limit: z.number().int().min(1).default(20).describe("Maximum number of records to return (default 20)."),
        offset: z.number().int().min(0).default(0).describe("Number of records to skip for pagination (default 0)."),
      },
    },
    async ({ instance, knowledge_base_sys_id, parent_category, query, active, limit, offset }) => {
      try {
        const results = await withConnectionRetry(instance, async (snInstance) => {
          const mgr = new KnowledgeManager(snInstance);
          return await mgr.listCategories({
            knowledgeBaseSysId: knowledge_base_sys_id,
            parentCategory: parent_category,
            query,
            active,
            limit,
            offset,
          });
        });

        // Core returns no total, so only a full page says more may match.
        const more = moreFromPage(results.length, limit, nextPage("list_kb_categories", offset + results.length), offset + results.length).line;
        if (results.length === 0) {
          return {
            content: [{ type: "text" as const, text: `No categories found.\n${more}` }],
          };
        }

        const lines = results.map(
          (cat) => `- ${cat.label} (sys_id: ${cat.sys_id}, active: ${cat.active})`
        );
        return {
          content: [
            {
              type: "text" as const,
              text: `Found ${results.length} category(ies):\n\n${lines.join("\n")}\n\n${more}`,
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: `Error listing categories: ${message}` }],
          isError: true,
        };
      }
    }
  );
}

// ============================================================
// 4. create_kb_category
// ============================================================

export function registerCreateKbCategoryTool(server: McpServer): void {
  server.registerTool(
    "create_kb_category",
    {
      annotations: annotationsFor("create_kb_category"),
      title: "Create Knowledge Category",
      description:
        "Create a new category in a knowledge base. Requires a label and the knowledge " +
        "base sys_id. Optionally set a parent category for subcategories.\n\n" +
        "IMPORTANT: This creates a new category on the instance.",
      inputSchema: {
        instance: z.string().optional().describe(INSTANCE_DESC),
        label: z.string().describe("The display label for the new category."),
        knowledge_base_sys_id: z
          .string()
          .describe("The sys_id of the knowledge base to create the category in."),
        parent_category: z
          .string()
          .optional()
          .describe("Optional parent category sys_id for creating subcategories."),
        active: z
          .boolean()
          .optional()
          .describe("Whether the category is active (default true)."),
      },
    },
    async ({ instance, label, knowledge_base_sys_id, parent_category, active }) => {
      try {
        const result = await withConnectionRetry(instance, async (snInstance) => {
          const mgr = new KnowledgeManager(snInstance);
          return await mgr.createCategory({
            label,
            knowledgeBaseSysId: knowledge_base_sys_id,
            parentCategory: parent_category,
            active,
          });
        });

        return {
          content: [
            {
              type: "text" as const,
              text: `Category '${result.label}' created successfully (sys_id: ${result.sys_id}).`,
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: `Error creating category: ${message}` }],
          isError: true,
        };
      }
    }
  );
}

// ============================================================
// 5. list_kb_articles
// ============================================================

export function registerListKbArticlesTool(server: McpServer): void {
  server.registerTool(
    "list_kb_articles",
    {
      annotations: annotationsFor("list_kb_articles"),
      title: "List Knowledge Articles",
      description:
        "List knowledge article summaries from the kb_knowledge table. Returns lightweight " +
        "records without body content for efficiency. Filter by knowledge base, category, " +
        "workflow state (draft/published/retired), text search on title, or encoded query.\n\n" +
        "Use get_kb_article to retrieve the full article body content.",
      inputSchema: {
        instance: z.string().optional().describe(INSTANCE_DESC),
        knowledge_base_sys_id: z
          .string()
          .optional()
          .describe("Filter articles by knowledge base sys_id."),
        category_sys_id: z
          .string()
          .optional()
          .describe("Filter articles by category sys_id."),
        workflow_state: z
          .enum(["draft", "published", "retired"])
          .optional()
          .describe("Filter by workflow state: 'draft', 'published', or 'retired'."),
        text_search: z
          .string()
          .optional()
          .describe("Search articles by title (short_description contains this text)."),
        query: z.string().optional().describe("Optional encoded query for additional filtering."),
        limit: z.number().int().min(1).default(20).describe("Maximum number of records to return (default 20)."),
        offset: z.number().int().min(0).default(0).describe("Number of records to skip for pagination (default 0)."),
      },
    },
    async ({ instance, knowledge_base_sys_id, category_sys_id, workflow_state, text_search, query, limit, offset }) => {
      try {
        const results = await withConnectionRetry(instance, async (snInstance) => {
          const mgr = new KnowledgeManager(snInstance);
          return await mgr.listArticles({
            knowledgeBaseSysId: knowledge_base_sys_id,
            categorySysId: category_sys_id,
            workflowState: workflow_state,
            textSearch: text_search,
            query,
            limit,
            offset,
          });
        });

        // Core returns no total, so only a full page says more may match.
        const more = moreFromPage(results.length, limit, nextPage("list_kb_articles", offset + results.length), offset + results.length).line;
        if (results.length === 0) {
          return {
            content: [{ type: "text" as const, text: `No articles found.\n${more}` }],
          };
        }

        const lines = results.map(
          (a) =>
            `- ${a.number}: ${a.short_description} (state: ${a.workflow_state}, sys_id: ${a.sys_id})`
        );
        return {
          content: [
            {
              type: "text" as const,
              text: `Found ${results.length} article(s):\n\n${lines.join("\n")}\n\n${more}`,
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: `Error listing articles: ${message}` }],
          isError: true,
        };
      }
    }
  );
}

// ============================================================
// 6. get_kb_article
// ============================================================

export function registerGetKbArticleTool(server: McpServer): void {
  server.registerTool(
    "get_kb_article",
    {
      annotations: annotationsFor("get_kb_article"),
      title: "Get Knowledge Article",
      description:
        "Get the full content of a knowledge article by sys_id, including the HTML body text. " +
        "Use this when you need to read, review, or extract content from an article.",
      inputSchema: {
        instance: z.string().optional().describe(INSTANCE_DESC),
        sys_id: z.string().describe("The sys_id of the knowledge article."),
      },
    },
    async ({ instance, sys_id }) => {
      try {
        const article = await withConnectionRetry(instance, async (snInstance) => {
          const mgr = new KnowledgeManager(snInstance);
          return await mgr.getArticle(sys_id);
        });

        const text =
          `Article: ${article.short_description}\n` +
          `Number: ${article.number}\n` +
          `sys_id: ${article.sys_id}\n` +
          `Workflow State: ${article.workflow_state}\n` +
          `Active: ${article.active}\n` +
          `Article Type: ${article.article_type || "N/A"}\n` +
          `KB: ${article.kb_knowledge_base}\n` +
          `Category: ${article.kb_category || "N/A"}\n\n` +
          `--- Body ---\n${article.text || article.wiki || "(No body content)"}`;

        return {
          content: [{ type: "text" as const, text }],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: `Error getting article: ${message}` }],
          isError: true,
        };
      }
    }
  );
}

// ============================================================
// 7. create_kb_article
// ============================================================

export function registerCreateKbArticleTool(server: McpServer): void {
  server.registerTool(
    "create_kb_article",
    {
      annotations: annotationsFor("create_kb_article"),
      title: "Create Knowledge Article",
      description:
        "Create a new knowledge article in a specified knowledge base. The article is " +
        "always created as a draft. Use publish_kb_article to publish it through the " +
        "knowledge base's own process.\n\n" +
        "The body content can be provided as HTML (text field) or wiki markup (wiki field). " +
        "HTML is the more common format.\n\n" +
        "IMPORTANT: This creates a new article on the instance.",
      inputSchema: {
        instance: z.string().optional().describe(INSTANCE_DESC),
        short_description: z
          .string()
          .describe("The article title/short description."),
        knowledge_base_sys_id: z
          .string()
          .describe("The sys_id of the knowledge base to create the article in."),
        text: z
          .string()
          .optional()
          .describe("The article body content in HTML format."),
        wiki: z
          .string()
          .optional()
          .describe("The article body content in wiki markup format (alternative to HTML)."),
        category_sys_id: z
          .string()
          .optional()
          .describe("The sys_id of the category to assign the article to."),
        article_type: z
          .string()
          .optional()
          .describe("The article type (e.g., 'text', 'wiki'). Defaults to platform default."),
        workflow_state: z
          .enum(["draft"])
          .optional()
          .describe("Always 'draft'. Publish with publish_kb_article afterwards."),
        additional_fields: z
          .record(z.string())
          .optional()
          .describe("Optional additional fields to set on the article record as key-value pairs (not workflow_state)."),
      },
    },
    async ({
      instance,
      short_description,
      knowledge_base_sys_id,
      text,
      wiki,
      category_sys_id,
      article_type,
      additional_fields,
    }) => {
      if (additional_fields?.workflow_state !== undefined) return stateRefusal("create_kb_article");
      try {
        const article = await withConnectionRetry(instance, async (snInstance) => {
          const mgr = new KnowledgeManager(snInstance);
          return await mgr.createArticle({
            shortDescription: short_description,
            knowledgeBaseSysId: knowledge_base_sys_id,
            text,
            wiki,
            categorySysId: category_sys_id,
            articleType: article_type,
            additionalFields: additional_fields,
          });
        });

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Article '${article.short_description}' created successfully.\n` +
                `Number: ${article.number}\n` +
                `sys_id: ${article.sys_id}\n` +
                `Workflow State: ${article.workflow_state}`,
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: `Error creating article: ${message}` }],
          isError: true,
        };
      }
    }
  );
}

// ============================================================
// 8. update_kb_article
// ============================================================

export function registerUpdateKbArticleTool(server: McpServer): void {
  server.registerTool(
    "update_kb_article",
    {
      annotations: annotationsFor("update_kb_article"),
      title: "Update Knowledge Article",
      description:
        "Update an existing knowledge article's fields. Only the fields provided will " +
        "be modified; all others remain unchanged. It cannot change the workflow state: use " +
        "publish_kb_article or change_kb_article_state, which run the knowledge base's own process.\n\n" +
        "IMPORTANT: This modifies the article on the instance.",
      inputSchema: {
        instance: z.string().optional().describe(INSTANCE_DESC),
        sys_id: z.string().describe("The sys_id of the article to update."),
        short_description: z.string().optional().describe("Updated article title."),
        text: z.string().optional().describe("Updated body content in HTML format."),
        wiki: z.string().optional().describe("Updated body content in wiki markup format."),
        knowledge_base_sys_id: z
          .string()
          .optional()
          .describe("Move the article to a different knowledge base."),
        category_sys_id: z
          .string()
          .optional()
          .describe("Change the article's category."),
        workflow_state: z
          .string()
          .optional()
          .describe("Refused here. Use publish_kb_article or change_kb_article_state."),
        article_type: z.string().optional().describe("Change the article type."),
        active: z.boolean().optional().describe("Set the article's active flag."),
        additional_fields: z
          .record(z.string())
          .optional()
          .describe("Optional additional fields to update as key-value pairs (not workflow_state)."),
      },
    },
    async ({
      instance,
      sys_id,
      short_description,
      text,
      wiki,
      knowledge_base_sys_id,
      category_sys_id,
      workflow_state,
      article_type,
      active,
      additional_fields,
    }) => {
      if (workflow_state !== undefined || additional_fields?.workflow_state !== undefined) return stateRefusal("update_kb_article");
      try {
        const article = await withConnectionRetry(instance, async (snInstance) => {
          const mgr = new KnowledgeManager(snInstance);
          return await mgr.updateArticle(sys_id, {
            shortDescription: short_description,
            text,
            wiki,
            knowledgeBaseSysId: knowledge_base_sys_id,
            categorySysId: category_sys_id,
            articleType: article_type,
            active,
            additionalFields: additional_fields,
          });
        });

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Article '${article.short_description}' updated successfully.\n` +
                `sys_id: ${article.sys_id}\n` +
                `Workflow State: ${article.workflow_state}`,
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: `Error updating article: ${message}` }],
          isError: true,
        };
      }
    }
  );
}

// ============================================================
// 9. publish_kb_article, change_kb_article_state
// ============================================================

/** Writing workflow_state directly would skip the knowledge base's flows, approvals and versioning. */
function stateRefusal(tool: string) {
  return {
    ...textResult([`Error (${tool}): an article's state is not changed through this tool: that would skip the knowledge base's flows, approvals and versioning. ` +
      "Use publish_kb_article or change_kb_article_state. Nothing was sent."]),
    isError: true,
  };
}

const ARTICLE_ID = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,40}$/, "an article number or a 32-character sys_id")
  .describe("The article: its sys_id (that exact version), or its number such as KB0010023 (its latest version).");
const PREVIEW = z.boolean().optional().describe("Only check whether it is possible and which process would run; nothing changes. Default false.");

const OUTCOME: Record<KnowledgeLifecycleResult["status"], string> = {
  published: "It is published: users with access to the knowledge base can see it.",
  in_review: "It is NOT published yet: the knowledge base requires approval and the article is in review. Do not work around the approval.",
  scheduled: "It is scheduled to be published later.",
  retired: "It is retired.",
  pending_retirement: "It is NOT retired yet: the knowledge base requires approval to retire it.",
  draft: "It is a draft again.",
  checked_out: "A new draft version was made; the published version is unchanged.",
  refused: "Nothing was changed.",
  unchanged: "The platform's method ran but the state did not change; other fields may have. Read the article before trying again.",
  other_state: "The knowledge base's process moved it to a state of its own. Tell the user which one.",
  failed: "The platform's method failed. Read the article before trying again.",
};

function processLine(r: KnowledgeLifecyclePreview): string[] {
  return [
    ...(r.process ? [`Process: ${r.process.type}${r.process.name ? ` "${clean(r.process.name)}"` : ""}`] : []),
    ...(r.approvals ? [`Approvals still requested: ${r.approvals}`] : []),
  ];
}

async function lifecycle(tool: string, instance: string | undefined, action: KnowledgeLifecycleAction, id: string, preview: boolean, replacement?: string) {
  try {
    const options = replacement ? { replacement } : {};
    const result = await withConnectionRetry<KnowledgeLifecyclePreview | KnowledgeLifecycleResult>(
      instance,
      (sn) => {
        const manager = new KnowledgeManager(sn);
        return preview ? manager.previewLifecycle(action, id, options) : manager.runLifecycle(action, id, options);
      },
      { retry: false }
    );
    const { article, refusal } = result;
    const who = `Article ${clean(article.number)} (${clean(article.sysId)}${article.version ? `, version ${clean(article.version)}` : ""})`;
    const why = refusal ? [`Refused: ${refusal.code}: ${cleanMessage(refusal.message)}`] : [];
    if (!("status" in result)) {
      return textResult([`${who} is "${clean(article.state)}". ${action} is ${result.allowed ? "possible" : "NOT possible"}. Nothing was changed.`, ...why, ...processLine(result)]);
    }
    const lines = [
      `${who}: ${action} ${result.ok ? "done" : "NOT done"}, status ${result.status}` + (result.after ? `, state "${clean(article.state)}" -> "${clean(result.after.state)}" (read back)` : "") + ".",
      OUTCOME[result.status],
      ...why,
      ...processLine(result),
      ...(result.newVersion ? [`New draft version: ${clean(result.newVersion.sysId)} (version ${clean(result.newVersion.version ?? "")})`] : []),
      ...(result.error ? [`Platform error: ${cleanMessage(result.error)}`] : []),
    ];
    return { ...textResult(lines), ...(result.ok ? {} : { isError: true }) };
  } catch (error) {
    const message = cleanMessage(error instanceof Error ? error.message : String(error));
    const lines = isPolicyRefusal(error)
      ? [`Error (${tool}): refused by policy: ${message}`]
      : [`Error (${tool}): ${message}`, ...(preview ? [] : ["If the request reached the instance the article may have changed: read it with get_kb_article before trying again."])];
    return { ...textResult(lines), isError: true };
  }
}

export function registerPublishKbArticleTool(server: McpServer): void {
  server.registerTool(
    "publish_kb_article",
    {
      annotations: annotationsFor("publish_kb_article"),
      title: "Publish Knowledge Article",
      description:
        "Publish a draft knowledge article the way its Publish button does: the knowledge base's own publish flow runs. Where the " +
        "base requires approval the article goes to review and is NOT published; the result says which happened. Use preview " +
        "to see the process first.\n\n" +
        "IMPORTANT: once published the article is visible to everyone with access to the knowledge base. Only when the user asked.",
      inputSchema: {
        instance: z.string().optional().describe(INSTANCE_DESC),
        sys_id: ARTICLE_ID,
        preview: PREVIEW,
      },
    },
    async ({ instance, sys_id, preview }) => lifecycle("publish_kb_article", instance, "publish", sys_id, preview === true)
  );
}

export function registerChangeKbArticleStateTool(server: McpServer): void {
  server.registerTool(
    "change_kb_article_state",
    {
      annotations: annotationsFor("change_kb_article_state"),
      title: "Change Knowledge Article State",
      description:
        "Retire, republish, recall or check out a knowledge article the way its form's buttons do, through the knowledge base's own " +
        "flows, approvals and versioning. retire: from published; may need approval; replacement names the article to use instead. " +
        "republish: from retired, straight to published with no approval. recall: takes an article in review or scheduled back to " +
        "draft and cancels its pending approvals. checkout: makes a new draft version of a published article, to edit and then " +
        "publish_kb_article. The result is read back.\n\n" +
        "IMPORTANT: this changes what readers see. Only when the user asked; use preview to check first.",
      inputSchema: {
        instance: z.string().optional().describe(INSTANCE_DESC),
        action: z.enum(["retire", "republish", "recall", "checkout"]).describe("What to do."),
        article: ARTICLE_ID,
        replacement: z.string().regex(/^[0-9a-f]{32}$/).optional().describe("retire only: sys_id of the published article that replaces this one."),
        preview: PREVIEW,
      },
    },
    async ({ instance, action, article, replacement, preview }) => {
      if (replacement && action !== "retire") {
        return { ...textResult(["Error (change_kb_article_state): replacement is only for retire. Nothing was sent."]), isError: true };
      }
      return lifecycle("change_kb_article_state", instance, action, article, preview === true, replacement);
    }
  );
}
