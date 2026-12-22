import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";

const userAlias = "fixture-user-grant";
const rejectedAlias = "fixture-revoked-grant";
const temporaryAlias = "fixture-temporary-grant";
const machineAlias = "fixture-machine-grant";
const sdkClientId = "543e5655f77746a28228c6009a599dfb";
const machineClientId = "fixture-machine-client-id";
const machineSecret = "fixture-machine-secret";
const machineAccess = "fixture-machine-access";
const expiredAccess = "fixture-expired-access";
const initialRefresh = "fixture-initial-refresh";
const rotatedAccess = "fixture-rotated-access";
const rotatedRefresh = "fixture-rotated-refresh";
const renewedAccess = "fixture-renewed-access";
const renewedRefresh = "fixture-renewed-refresh";
const rejectedRefresh = "fixture-rejected-refresh";
const temporaryRefresh = "fixture-temporary-refresh";
const privateError = "fixture-private-token-endpoint-error";
const csrf = "fixture-session-csrf";
const incident = { sys_id: "0123456789abcdef0123456789abcdef", number: "INC0000042" };
const secrets = [machineClientId, machineSecret, machineAccess, expiredAccess, initialRefresh,
  rotatedAccess, rotatedRefresh, renewedAccess, renewedRefresh, rejectedRefresh,
  temporaryRefresh, privateError, csrf, "fixture-session-cookie-"];

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function sendToken(response, access_token, refresh_token) {
  json(response, 200, { access_token, refresh_token, token_type: "Bearer", expires_in: 3600 });
}

async function readForm(request) {
  let body = "";
  for await (const chunk of request) body += chunk.toString();
  return new URLSearchParams(body);
}

async function tokenGrant(request, response, events) {
  const form = await readForm(request);
  const grant = form.get("grant_type");
  if (grant === "refresh_token" && form.size === 3 && form.get("client_id") === sdkClientId) {
    switch (form.get("refresh_token")) {
      case initialRefresh:
        events.push("refresh initial user grant");
        return sendToken(response, rotatedAccess, rotatedRefresh);
      case rotatedRefresh:
        events.push("refresh rotated user grant");
        return sendToken(response, renewedAccess, renewedRefresh);
      case rejectedRefresh:
        events.push("reject user grant");
        return json(response, 400, { error: "invalid_grant", error_description: privateError });
      case temporaryRefresh:
        events.push("temporary OAuth failure");
        return json(response, 503, { error: "temporarily_unavailable", error_description: privateError });
    }
  }
  if (grant === "client_credentials" && form.size === 3 && form.get("client_id") === machineClientId &&
      form.get("client_secret") === machineSecret) {
    events.push("exchange client grant");
    return sendToken(response, machineAccess);
  }
  events.push("unexpected OAuth request");
  return json(response, 400, { error: "invalid_request" });
}

// Reproduce the SDK's three requests to establish a cookie session from a user bearer token.
function fixtureServer(tls, events) {
  const sessions = new Map();
  return createServer(tls, async (request, response) => {
    response.setHeader("connection", "close");
    const { method, headers } = request;
    const { pathname, searchParams } = new URL(request.url, "https://localhost");
    const cookie = headers.cookie?.match(/(?:^|; )JSESSIONID=(fixture-session-cookie-\d+)(?:;|$)/)?.[1];
    const session = sessions.get(cookie);
    if (method === "POST" && pathname === "/oauth_token.do") {
      return tokenGrant(request, response, events);
    }
    if (method === "POST" && pathname === "/angular.do" && searchParams.get("sysparm_type") === "get_user" &&
        !headers.authorization) {
      if (!headers.cookie) {
        const id = `fixture-session-cookie-${sessions.size + 1}`;
        sessions.set(id, { authenticated: false });
        events.push("issue user cookie");
        response.writeHead(200, { "set-cookie": `JSESSIONID=${id}; Path=/; Secure; HttpOnly` }).end();
        return;
      }
      if (session?.authenticated) {
        events.push("issue CSRF token");
        response.writeHead(401, { "x-usertoken-response": csrf }).end();
        return;
      }
    }
    if (method === "GET" && pathname === "/api/now/table/sys_scope" && session &&
        [rotatedAccess, renewedAccess].some((token) => headers.authorization === `Bearer ${token}`)) {
      session.authenticated = true;
      events.push("attach user bearer to cookie");
      return json(response, 200, { result: [] });
    }
    if (method === "GET" && pathname === "/api/now/table/incident" && searchParams.get("sysparm_limit") === "1") {
      if (session?.authenticated && headers["x-usertoken"] === csrf && !headers.authorization) {
        events.push("query with user cookie");
        return json(response, 200, { result: [incident] });
      }
      if (headers.authorization === `Bearer ${machineAccess}` && !headers.cookie && !headers["x-usertoken"]) {
        events.push("query with machine bearer");
        return json(response, 200, { result: [incident] });
      }
    }
    events.push(`unexpected ${method} ${pathname}`);
    return json(response, 401, { error: "fixture authentication failed" });
  });
}

async function query(client, failure) {
  const result = await client.callTool({ name: "query_table", arguments: { table: "incident", limit: 1 } });
  const output = JSON.stringify(result);
  assertSafe(output);
  assert.equal(Boolean(result.isError), Boolean(failure), output);
  assert.match(output, failure ?? /INC0000042/);
}

function assertSafe(output) {
  assert(secrets.every((secret) => !output.includes(secret)), "sensitive fixture data crossed the MCP/log boundary");
}

export async function evalOAuthGrants({ connect, runDir, stderr }) {
  const key = join(runDir, "fixture-tls-key.pem");
  const cert = join(runDir, "fixture-tls-cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert],
  { stdio: "pipe", timeout: 10000 });
  const events = [];
  const service = fixtureServer({ key: await readFile(key), cert: await readFile(cert) }, events);
  try {
    await new Promise((resolve, reject) => {
      service.once("error", reject);
      service.listen(0, "127.0.0.1", resolve);
    });
    const { port } = service.address();
    const instanceUrl = `https://127.0.0.1:${port}`;
    const expired = Math.floor(Date.now() / 1000) - 60;
    const vaultPath = join(runDir, "oauth-vault.json");
    const env = { NODE_EXTRA_CA_CERTS: cert, SN_CRED_STORE: "file", SN_CRED_STORE_PATH: vaultPath };
    const vault = Object.fromEntries([
      [userAlias, initialRefresh], [rejectedAlias, rejectedRefresh], [temporaryAlias, temporaryRefresh],
    ].map(([alias, refresh_token]) => [alias, { alias, isDefault: alias === userAlias, creds: {
      type: "oauth", instanceUrl, access_token: expiredAccess, refresh_token, token_type: "Bearer", expires_at: expired,
    } }]));
    await writeFile(vaultPath, JSON.stringify(vault), { mode: 0o600 });

    const userEnv = { ...env, SN_AUTH_ALIAS: userAlias };
    const sdkSession = ["issue user cookie", "attach user bearer to cookie", "issue CSRF token", "query with user cookie"];
    const user = await connect(userEnv, instanceUrl);
    const status = await user.callTool({ name: "get_auth_status", arguments: {} });
    assertSafe(JSON.stringify(status));
    assert.equal(status.structuredContent.defaultAlias, userAlias);
    assert.equal(status.structuredContent.clientCredential, null);
    assert.equal(status.structuredContent.aliases.find(({ alias }) => alias === userAlias)?.source, "vault");
    assert.deepEqual(events, []);

    await query(user);
    await query(user);
    await user.close();
    assert.deepEqual(events.splice(0), ["refresh initial user grant", ...sdkSession, "query with user cookie"]);
    const afterRotation = JSON.parse(await readFile(vaultPath, "utf8"));
    const credential = afterRotation[userAlias].creds;
    assert(credential.access_token === rotatedAccess && credential.refresh_token === rotatedRefresh);
    assert(credential.expires_at > Date.now() / 1000);

    const restarted = await connect(userEnv, instanceUrl);
    await query(restarted);
    await restarted.close();
    assert.deepEqual(events.splice(0), sdkSession, "a fresh MCP process should reuse the persisted access token");

    credential.expires_at = expired;
    await writeFile(vaultPath, JSON.stringify(afterRotation));
    const later = await connect(userEnv, instanceUrl);
    await query(later);
    await later.close();
    assert.deepEqual(events.splice(0), ["refresh rotated user grant", ...sdkSession]);
    const beforeFailure = await readFile(vaultPath, "utf8");
    assert(JSON.parse(beforeFailure)[userAlias].creds.refresh_token === renewedRefresh);

    const secretFile = join(runDir, "oauth-client-secret");
    await writeFile(secretFile, machineSecret, { mode: 0o600 });
    const machineEnv = {
      SN_CRED_STORE_CLIENT_ALIAS: machineAlias, SN_CRED_STORE_INSTANCE_URL: instanceUrl,
      SN_CRED_STORE_CLIENT_ID: machineClientId, SN_CRED_STORE_CLIENT_SECRET_FILE: secretFile,
    };
    const rejected = await connect({ ...env, ...machineEnv, SN_AUTH_ALIAS: rejectedAlias }, instanceUrl);
    await query(rejected, /OAuth renewal was rejected.+nex-mcp-auth add/);
    await rejected.close();
    assert.deepEqual(events.splice(0), ["reject user grant"], "a revoked user grant must not fall back to the configured machine alias");
    const temporary = await connect({ ...env, SN_AUTH_ALIAS: temporaryAlias }, instanceUrl);
    await query(temporary, /OAuth token request failed/);
    await temporary.close();
    assert.deepEqual(events.splice(0), ["temporary OAuth failure"]);
    assert(await readFile(vaultPath, "utf8") === beforeFailure, "failed refreshes rewrote stored credentials");

    const missingVault = join(runDir, "no-machine-vault.json");
    const machine = await connect({ ...env, ...machineEnv, SN_AUTH_ALIAS: machineAlias, SN_CRED_STORE_PATH: missingVault }, instanceUrl);
    await query(machine);
    await query(machine);
    await machine.close();
    assert.deepEqual(events, ["exchange client grant", "query with machine bearer", "query with machine bearer"]);
    await assert.rejects(readFile(missingVault), { code: "ENOENT" });
  } finally {
    await new Promise((resolve) => service.close(resolve));
    assertSafe(stderr());
  }
}
