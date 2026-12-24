import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { annotationsFor } from "../common/annotations.js";
import { readAuthStatus } from "../common/auth-status.js";

export function registerGetAuthStatusTool(server: McpServer): void {
  server.registerTool(
    "get_auth_status",
    {
      annotations: annotationsFor("get_auth_status"),
      title: "Get ServiceNow Authentication Status",
      description: "Show configured ServiceNow aliases, the alias selected by SN_AUTH_ALIAS, and which " +
        "credential store this server uses. Run this when a tool cannot find credentials or an alias has conflicting sources. " +
        "This reads local metadata and makes no connection to ServiceNow. Configure aliases separately with nex-mcp-auth.",
      inputSchema: {},
    },
    async () => {
      const status = await readAuthStatus();
      return {
        content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
        structuredContent: { ...status },
      };
    },
  );
}
