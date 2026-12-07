# now-sdk-ext-mcp

MCP (Model Context Protocol) server that wraps `@sonisoft/now-sdk-ext-core` to enable AI systems (Claude, etc.) to interact directly with ServiceNow instances.

## Project Overview

This is a TypeScript MCP server built on `@modelcontextprotocol/sdk` (v1.x). It exposes ServiceNow operations as MCP tools that AI assistants can invoke — executing background scripts, querying data, running ATF tests, tailing logs, and more.

## Architecture

- **Framework**: `@modelcontextprotocol/sdk` v1.x (official MCP TypeScript SDK)
- **Core Library**: `@sonisoft/now-sdk-ext-core` (see package.json for the range) — provides all ServiceNow communication (auth, HTTP, WebSocket, script execution, ATF, syslog, etc.)
- **Transport**: stdio (standard for local MCP servers used by Claude Desktop, VS Code, Cursor, etc.)
- **Auth**: Instance resolution follows a fallback chain: tool `instance` parameter → `SN_AUTH_ALIAS` env var. If the user says "on my myinstance instance", the AI passes `instance: "myinstance"`. If no instance is mentioned, the env var is used. The connection manager in `src/common/connection.ts` resolves the alias to credentials via `@servicenow/sdk-cli`'s credential store and caches instances per alias.

## Directory Structure

```
src/
├── index.ts                 # Server entry point — creates McpServer, registers tools, starts stdio transport
├── tools/                   # MCP tool implementations (one file per tool or logical group)
│   └── execute-script.ts    # execute_script tool — runs JS via Scripts - Background
└── common/
    └── connection.ts        # ServiceNow connection manager — lazy-init ServiceNowInstance
dist/                        # Compiled JS output (gitignored)
```

## Sibling Projects

- **Core library**: `../nowsdk-ext-core` (`@sonisoft/now-sdk-ext-core`)
- **CLI**: `../nowsdk-ext-cli` (`@sonisoft/now-sdk-ext-cli`)

The CLI is the reference implementation for how to use the core library. When adding new MCP tools, look at the corresponding CLI command in `now-sdk-ext-cli/src/commands/` for the usage pattern.

## Key Patterns

- All ServiceNow HTTP communication goes through `ServiceNowRequest` from the core library, which handles auth, CSRF tokens, cookies, and session management automatically.
- `BackgroundScriptExecutor` posts to `/sys.scripts.do` with a CSRF token, parses the XML response, and returns structured `BackgroundScriptExecutionResult`.
- Authentication uses `getCredentials()` from `@servicenow/sdk-cli` which reads from the ServiceNow CLI's stored credential system (same credentials used by `nex` CLI).
- The MCP server MUST NOT write to stdout — it is reserved for JSON-RPC, and one stray byte desynchronises the client's parser for the whole session. Use `getLogger()` from `src/common/logging.js`, which writes to stderr and redacts credentials; or the MCP logging context (`ctx.mcpReq.log()`). Do not use `console.log`/`console.error` directly: a raw `console.error` stringifies whatever it is handed, and an auth or HTTP failure carries a live session.
- `initLogging()` runs at the very top of `src/index.ts`, before anything constructs a core manager. Core's loggers are field initializers, and until NEX-3 merely constructing one created `./logs/` in whatever directory the client launched this server from. File logging is now off unless `NEX_LOG_FILE` or `NEX_LOG_DIR` is set.

- **Every tool is permission-checked** by a Proxy over `registerTool` installed in
  `src/index.ts`. Do not change `ToolRegistrar` to pass config — every registration and
  `registry.test.ts` depend on its current shape. A tool with no entry in
  `TOOL_ANNOTATIONS` throws at REGISTRATION, so the server will not start.
- `verbs` and `target` live on `TOOL_ANNOTATIONS` and are stripped by `annotationsFor`
  before they reach the client. Note `ARBITRARY` is no longer identical to
  `OVERWRITE_ONCE` — that identity is what made the verb underivable.
- Refusals are **returned** as `isError` results, never thrown, and must not name a
  parameter the model could set.

## Build & Run

```bash
npm run build          # Compile TypeScript to dist/
npm run dev            # Build + run (for local testing)
node dist/index.js     # Run the compiled server directly
```

## Adding New Tools

1. Create a new file in `src/tools/` (or add to an existing one if logically related).
2. Export a function that takes the `McpServer` instance and calls `server.registerTool()`.
3. Import and call that function from `src/index.ts`.
4. Use Zod schemas for input validation (the SDK handles this automatically).
5. Return `{ content: [{ type: "text", text: "..." }] }` from tool handlers.
6. Reference the corresponding CLI command for the expected behavior and data flow.

## Tool Parameter Convention

Every tool that interacts with a ServiceNow instance should include an optional `instance` parameter (the auth alias). Resolution order: tool parameter → `SN_AUTH_ALIAS` env var. This means:
- If the user says "on my myinstance instance", the AI passes `instance: "myinstance"`.
- If no instance is mentioned and `SN_AUTH_ALIAS` is set, it's used as the default.
- If neither is available, the tool returns a clear error asking the user to specify one.

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `SN_AUTH_ALIAS` | _(none)_ | Default auth alias used when the tool's `instance` parameter is omitted |
| `SN_CRED_STORE_ENABLE` | _(unset)_ | Opt in to `@sonisoft/sn-credstore` instead of the OS keyring |
| `SN_CRED_STORE_DISABLE` | _(unset)_ | Hard off switch; wins over `SN_CRED_STORE_ENABLE` |
| `SN_CRED_STORE` | `systemd-creds` | Credential store backend: `systemd-creds`, `file`, or `auto` |
| `SN_CRED_STORE_PATH` | _(XDG state dir)_ | Override the credential store location |
| `SN_CRED_STORE_DEBUG` | _(unset)_ | Verbose credential-store diagnostics on stderr |
| `NEX_LOG_FILE` | _(off)_ | `1`/`true` writes a log file to `$XDG_STATE_HOME/now-sdk-ext/logs`. Off by default — this server's cwd is chosen by its client |
| `NEX_LOG_DIR` | _(state dir)_ | Directory for log files. Implies `NEX_LOG_FILE`; an explicit `NEX_LOG_FILE=0` still wins |
| `NEX_LOG_LEVEL` | `info` | `error`, `warn`, `info`, `http`, `verbose`, `debug`, `silly`. Diagnostics always go to stderr, never stdout |
| `NEX_EXPORT_DIR` | _(unset)_ | Absolute directory `export_update_set` must write inside (and may replace files in). Unset, exports only create new files. Always an absolute `.xml` path |
| `NEX_BROWSER_SESSION_DIR` | _(unset)_ | Absolute directory for `create_browser_session` files; must be ours and 0700. Unset: a private per-user dir under the temp dir, same check |

## Credential Storage

An MCP server is always launched as a non-interactive child process, which cannot
unlock the OS keyring that `now-sdk` keeps credentials behind. Up to SDK 4.13 the
failure is silent — `KeyChain.getPassword()` swallows the error and returns `null`,
so every tool call reports "no credentials" regardless of what is stored. From SDK
4.14 the credentials live in `~/.now-sdk/credentials.enc` with the key in the
keyring, and tool calls fail with `NEX_AUTH_STORE_UNAVAILABLE` (the lookup leaves the
credentials unchanged; never run `now-sdk auth --delete all` to "fix" it). Import them once from a
desktop session with `sn-credstore import --from now-sdk` (or `--from keyring` for
now-sdk 4.13 and older).

`src/common/credstore-boot.ts` is imported first by `src/index.ts`. It does
nothing unless `SN_CRED_STORE_ENABLE=1` is set in the server's `env` block, in
which case it redirects the SDK's credential storage to `@sonisoft/sn-credstore`,
a headless-safe store several concurrent processes can share. Opting in is the
usual choice for this server; the default stays on the keyring so behaviour is
unchanged for anyone who has not asked.

The boot module writes only to **stderr** — stdout is the JSON-RPC transport, and
a non-protocol byte there breaks the client's parser.

## Releasing & Publishing

**Publishing to npm uses a Trusted Publisher (OIDC), not an auth token.** npmjs is
phasing token-based publishing out, so nothing here should reintroduce it.

Practically, that means:

- The workflow needs `permissions: id-token: write`. Without it npm cannot mint
  the OIDC credential and the publish fails with an auth error that reads like a
  missing token — which is the wrong thing to go looking for.
- The package must be registered as a trusted publisher on npmjs, bound to this
  repository and workflow file. Renaming `publish.yml`, or publishing from a
  different workflow, breaks that binding.
- `--provenance` works because of the same OIDC identity, which is why published
  versions carry SLSA attestations.
- Do NOT add an `NPM_TOKEN` back. If publishing fails, the fix is in the trusted
  publisher configuration on npmjs, not a new secret.

The release chain:

1. Merge to `main` → `release.yml` runs `semantic-release` (conventional commits,
   angular preset). It bumps the version, tags, and cuts a GitHub release.
   `npmPublish` is `false` — semantic-release never publishes.
2. That GitHub release fires `publish.yml`, which builds and publishes.

Step 2 fires **only** because `release.yml` runs semantic-release with
`RELEASE_TOKEN` rather than the default `GITHUB_TOKEN`. GitHub suppresses events
raised by `GITHUB_TOKEN` so a workflow cannot trigger further workflows. Since
`release.yml` falls back (`secrets.RELEASE_TOKEN || secrets.GITHUB_TOKEN`),
removing that secret leaves releases working while publishing silently stops.

`publish.yml` also accepts `workflow_dispatch` for backfilling a version, dry
runs, or republishing a specific ref. It skips when the version already exists on
npm, so re-running it is a no-op rather than an error.

## Conventions

- ES Modules (`"type": "module"` in package.json)
- TypeScript strict mode
- Target ES2022, module Node16
- Match the patterns and style of the sibling `now-sdk-ext-core` and `now-sdk-ext-cli` projects
