/**
 * Read-only MCP resources over `servicenow://` URIs.
 *
 * Resources are for stable, addressable reference data a client may want to
 * attach directly — table schemas, the current scope, the alias list. Tools stay
 * for actions. Before this, every one of those required a tool call, which costs
 * a round trip and puts transient reference data into the conversation as tool
 * output.
 *
 * INSTANCE-SCOPED RESOURCES:
 *
 * 1. Each resource is backed by the SAME core manager as its equivalent tool,
 *    and goes through `withConnectionRetry` exactly as tools do. A parallel
 *    fetch path is how you end up with a resource that returns nothing for
 *    users of the recommended credential setup while the tool beside it works.
 *
 * 2. Errors PROPAGATE rather than being returned as content. Tools return
 *    `{isError: true}` so a failure is visible in-band to a model that is
 *    reasoning about the result; a resource is attached, not reasoned over, so a
 *    failed read is a protocol error and the client decides how to surface it.
 *    Returning a JSON body describing a failure would look like successfully
 *    attached content that happens to say "failed".
 *
 * 3. The alias is part of the URI, not an implicit default. Tools take an
 *    optional `instance` argument; a resource has only its URI, so the instance
 *    has to be addressable — `servicenow://dev/schema/incident` is a different
 *    resource from `servicenow://prod/schema/incident`, and conflating them
 *    would be the cross-instance confusion the core guard exists to prevent.
 */

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ScopeManager, UpdateSetManager, SchemaDiscovery } from "@sonisoft/now-sdk-ext-core";
import { withConnectionRetry } from "../common/connection.js";
import { readAuthStatus } from "../common/auth-status.js";

function json(uri: string, body: unknown) {
    return {
        contents: [
            {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(body, null, 2),
            },
        ],
    };
}

/** Shares the local metadata reported by get_auth_status. */
function registerInstancesResource(server: McpServer): void {
    server.registerResource(
        "instances",
        "servicenow://instances",
        {
            title: "Configured ServiceNow instances",
            description:
                "Configured ServiceNow aliases, the alias selected by SN_AUTH_ALIAS, " +
                "and the server's credential source. Contains metadata only.",
            mimeType: "application/json",
        },
        async (uri) => json(uri.href, await readAuthStatus()),
    );
}

/**
 * Registers one alias-scoped resource template.
 *
 * `list` is explicitly `undefined` rather than omitted: the SDK requires the key
 * so that forgetting to enumerate is a decision rather than an oversight. These
 * cannot be enumerated anyway — listing every table on an instance would be a
 * very expensive `resources/list`.
 */
function registerAliasScopedResource(
    server: McpServer,
    name: string,
    uriTemplate: string,
    title: string,
    description: string,
    read: (alias: string, vars: Record<string, string>) => Promise<unknown>,
): void {
    server.registerResource(
        name,
        new ResourceTemplate(uriTemplate, { list: undefined }),
        { title, description, mimeType: "application/json" },
        async (uri, vars) => {
            // UriTemplate yields string | string[] per variable; these templates
            // only ever declare single-valued segments.
            const flat: Record<string, string> = {};
            for (const [k, v] of Object.entries(vars)) {
                flat[k] = Array.isArray(v) ? v[0] : v;
            }
            const alias = flat.alias;

            // The URI owning the alias is the headline guarantee of this module,
            // and without this it would rest on an SDK implementation detail:
            // resolveAlias() in connection.ts falls back on a FALSY alias
            // (`authAlias || process.env.SN_AUTH_ALIAS`), so an empty capture
            // would silently resolve against the ambient default — the exact
            // cross-instance confusion this design prevents.
            //
            // Verified that the current SDK matcher returns null rather than an
            // empty capture for `servicenow:///scope/current`, so this is not
            // reachable today. It is here so the guarantee is local rather than
            // dependent on that staying true.
            if (!alias) {
                throw new Error(
                    `Resource URI ${uri.href} has no instance alias. ` +
                        `Use servicenow://<alias>/... — the alias is never inferred from the environment.`,
                );
            }

            return json(uri.href, await read(alias, flat));
        },
    );
}

export function registerServiceNowResources(server: McpServer): void {
    registerInstancesResource(server);

    registerAliasScopedResource(
        server,
        "current-scope",
        "servicenow://{alias}/scope/current",
        "Current application scope",
        "The application scope currently selected on the instance, as get_current_scope reports it.",
        async (alias) =>
            withConnectionRetry(alias, async (snInstance) =>
                new ScopeManager(snInstance).getCurrentApplication(),
            ),
    );

    registerAliasScopedResource(
        server,
        "current-update-set",
        "servicenow://{alias}/update-set/current",
        "Current update set",
        "The update set currently capturing changes, as get_current_update_set reports it.",
        async (alias) =>
            withConnectionRetry(alias, async (snInstance) =>
                new UpdateSetManager(snInstance).getCurrentUpdateSet(),
            ),
    );

    registerAliasScopedResource(
        server,
        "table-schema",
        "servicenow://{alias}/schema/{table}",
        "Table schema",
        "Fields, types and references for a table. Mirrors discover_table_schema with its " +
            "optional sections off, so this stays cheap enough to attach as context.",
        async (alias, vars) =>
            withConnectionRetry(alias, async (snInstance) =>
                new SchemaDiscovery(snInstance).discoverTableSchema(vars.table, {
                    // The expensive sections are opt-in on the tool for good reason;
                    // a resource is attached rather than deliberately invoked, so it
                    // should not silently pull choices and business rules too.
                    includeChoiceTables: false,
                    includeRelationships: false,
                    includeUIPolicies: false,
                    includeBusinessRules: false,
                }),
            ),
    );
}
