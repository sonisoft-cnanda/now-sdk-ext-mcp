import { describe, expect, it } from "@jest/globals";
import { createTestClientServer } from "../../helpers/mcp-test-helpers.js";
import { TOOL_REGISTRY } from "../../../src/tools/registry.js";

async function listSchemas() {
  const { client, server } = await createTestClientServer((mcp) => {
    for (const register of Object.values(TOOL_REGISTRY)) register(mcp);
  });
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
  }
}

describe("instance alias guidance in tools/list", () => {
  it("gives optional reads concise discovery and fallback guidance for both generic variants", async () => {
    const tools = await listSchemas();
    const concise = "ServiceNow auth alias (e.g. dev), default SN_AUTH_ALIAS. Use get_auth_status to find aliases.";
    for (const tool of tools.filter((t) => t.annotations?.readOnlyHint)) {
      expect(tool.inputSchema.properties?.instance ?? {}).not.toMatchObject({
        description: expect.stringContaining("The user will typically refer to this by name"),
      });
    }
    for (const name of ["get_current_scope", "run_access_analysis", "get_flow_logs", "find_task"]) {
      const schema = tools.find((t) => t.name === name)!.inputSchema;
      expect(schema.properties?.instance).toEqual({ type: "string", description: concise });
      expect(schema.required ?? []).not.toContain("instance");
    }
  });

  it("keeps source and destination distinct and leaves write guidance intact", async () => {
    const tools = await listSchemas();
    const compare = tools.find((t) => t.name === "compare_update_sets")!.inputSchema;
    expect(compare.required).toContain("source_instance");
    expect(compare.required).not.toContain("instance");
    expect(compare.properties).toMatchObject({
      source_instance: { description: "Auth alias of the instance where the sets were made." },
      instance: { description: "Auth alias of the instance where they should have been committed." },
    });
    for (const name of ["save_access_analysis", "execute_flow"]) {
      expect(tools.find((t) => t.name === name)!.inputSchema.properties?.instance).toMatchObject({
        description: expect.stringContaining("The user will typically refer to this by name"),
      });
    }
  });
});
