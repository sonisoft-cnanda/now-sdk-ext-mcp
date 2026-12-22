import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { evalOAuthGrants } from "./oauth-grants.mjs";

const alias = "fixture-dev";
const fixturePassword = "fabricated-password-never-log";
const sdkFixturePassword = "fabricated-sdk-password-never-log";
const fixtureRecord = { sys_id: "0123456789abcdef0123456789abcdef", number: "INC0000001" };
const runDir = await mkdtemp(join(tmpdir(), "now-sdk-ext-mcp-credstore-eval-"));
const storePath = join(runDir, "credentials.json");
let stderr = "";
let protocolErrors = 0;
const requests = [];
const clients = [];
const isolatedEnv = {
  PATH: process.env.PATH,
  HOME: runDir,
  XDG_CONFIG_HOME: join(runDir, "config"),
  XDG_STATE_HOME: join(runDir, "state"),
};

async function connect(env, allowedOrigin = null) {
  // Guard the SDK's real fetch so a regression cannot contact an external instance.
  const loopbackOnly = `data:text/javascript,${encodeURIComponent(`
    const fetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== ${JSON.stringify(allowedOrigin)}) throw new Error("Unexpected fixture origin");
      return fetch(input, { ...init, redirect: "error" });
    };
  `)}`;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", loopbackOnly, "dist/index.js"],
    cwd: process.cwd(),
    stderr: "pipe",
    env: { ...isolatedEnv, MCP_TOOL_PACKAGE: "readonly", SN_CRED_STORE_DEBUG: "1", ...env },
  });
  transport.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
  const client = new Client({ name: "credstore-integration-eval", version: "1.0.0" });
  client.onerror = () => { protocolErrors += 1; };
  clients.push({ client, transport });
  await client.connect(transport);
  return client;
}

function setup(args, env = isolatedEnv) {
  return spawnSync(process.execPath, ["dist/auth.js", ...args], { env, encoding: "utf8", timeout: 10000 });
}

function assertQuerySession(before, source) {
  const queryRequests = requests.slice(before);
  const logins = queryRequests.filter(({ loginSource }) => loginSource !== undefined);
  assert.deepEqual(logins.map(({ loginSource }) => loginSource), [source]);
  const reads = queryRequests.filter(({ method, url }) =>
    method === "GET" && /^\/api\/now\/table\/incident\?/.test(url ?? ""));
  assert.equal(reads.length, 1);
  assert.equal(reads[0].cookie, `JSESSIONID=fixture-${source}-session`);
}

const mockInstance = createServer(async (request, response) => {
  const observed = { method: request.method, url: request.url, cookie: request.headers.cookie };
  requests.push(observed);
  if (request.method === "POST" && request.url === "/angular.do?sysparm_type=view_form.login") {
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    const fields = new URLSearchParams(body);
    const password = fields.get("user_password");
    const source = password === sdkFixturePassword ? "sdk" : password === fixturePassword ? "native" : undefined;
    if (!source || fields.get("user_name") !== "fixture-user") {
      response.writeHead(401).end();
      return;
    }
    observed.loginSource = source;
    response.writeHead(200, {
      "content-type": "application/json",
      "set-cookie": `JSESSIONID=fixture-${source}-session; Path=/; HttpOnly`,
    }).end(JSON.stringify({ status: "success" }));
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ result: [fixtureRecord] }));
});

try {
  await new Promise((resolve, reject) => {
    mockInstance.once("error", reject);
    mockInstance.listen(0, "127.0.0.1", resolve);
  });
  const address = mockInstance.address();
  assert(address && typeof address === "object");

  const keyStore = {
    [alias]: {
      alias,
      isDefault: true,
      creds: {
        type: "basic",
        instanceUrl: `http://127.0.0.1:${address.port}`,
        username: "fixture-user",
        password: fixturePassword,
      },
    },
  };
  const otherAlias = "fixture-keep";
  keyStore[otherAlias] = { ...keyStore[alias], alias: otherAlias, isDefault: false };
  await writeFile(storePath, JSON.stringify(keyStore), { mode: 0o600 });
  await chmod(storePath, 0o600);

  const storeEnv = { SN_CRED_STORE: "file", SN_CRED_STORE_PATH: storePath };
  const client = await connect({ ...storeEnv, SN_AUTH_ALIAS: alias }, keyStore[alias].creds.instanceUrl);
  const status = await client.callTool({ name: "get_auth_status", arguments: {} });
  assert.equal(status.structuredContent.credentialStore, "sn-credstore");
  assert.equal(status.structuredContent.defaultAlias, alias);
  assert.equal(status.structuredContent.aliases[0].alias, alias);
  const instances = await client.readResource({ uri: "servicenow://instances" });
  assert.deepEqual(JSON.parse(instances.contents[0].text), status.structuredContent);

  const sdkStoreEnv = {
    SN_SDK_CREDENTIALS_DIR: join(runDir, "sdk"),
    SN_SDK_KEY_SOURCE: "env",
    SN_SDK_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  };
  const sdkStorePath = join(sdkStoreEnv.SN_SDK_CREDENTIALS_DIR, "credentials.enc");
  const sdkCreds = { ...keyStore[alias].creds, password: sdkFixturePassword };
  const sdkSeed = spawnSync(process.execPath, ["--input-type=commonjs", "-e", `
    const { readFileSync } = require("node:fs");
    const { join } = require("node:path");
    const { credentialsFilePath } = require("@servicenow/sdk-cli/dist/auth/credential-store/file-store.js");
    const { write } = require("@servicenow/sdk-cli/dist/auth/credential-store/index.js");
    if (credentialsFilePath() !== join(process.env.HOME, "sdk", "credentials.enc")) {
      throw new Error("Unexpected SDK fixture path");
    }
    write(JSON.parse(readFileSync(0, "utf8"))).catch(() => { process.exitCode = 1; });
  `], {
    env: { ...isolatedEnv, ...sdkStoreEnv },
    input: JSON.stringify({ [alias]: { ...keyStore[alias], creds: sdkCreds } }),
    timeout: 10000,
  });
  assert.equal(sdkSeed.status, 0, "could not seed the isolated SDK credential store");
  const sdkStoreBefore = await readFile(sdkStorePath);
  assert.equal(sdkStoreBefore.includes(sdkFixturePassword), false);
  const sdk = await connect({
    ...storeEnv, ...sdkStoreEnv, SN_AUTH_ALIAS: alias, SN_CRED_STORE_ENABLE: "1", SN_CRED_STORE_DISABLE: "1",
  }, sdkCreds.instanceUrl);
  const sdkStatus = await sdk.callTool({ name: "get_auth_status", arguments: {} });
  assert.equal(sdkStatus.structuredContent.credentialStore, "sdk");
  assert.equal(sdkStatus.structuredContent.aliases, null);

  const secretFile = join(runDir, "client-secret");
  const clientSecret = "fabricated-client-secret";
  await writeFile(secretFile, clientSecret, { mode: 0o600 });
  const machineConfig = {
    SN_CRED_STORE_INSTANCE_URL: "https://fixture.service-now.com",
    SN_CRED_STORE_CLIENT_ID: "fabricated-client-id",
  };
  const headless = await connect({
    ...storeEnv,
    ...machineConfig,
    SN_AUTH_ALIAS: alias,
    SN_CRED_STORE_ENABLE: "1",
    SN_CRED_STORE_DISABLE: "false",
    SN_CRED_STORE_CLIENT_ALIAS: alias,
    SN_CRED_STORE_CLIENT_SECRET_FILE: secretFile,
  }, keyStore[alias].creds.instanceUrl);
  const headlessStatus = await headless.callTool({ name: "get_auth_status", arguments: {} });
  assert.equal(headlessStatus.structuredContent.clientCredential.alias, alias);
  assert.equal(headlessStatus.structuredContent.clientCredential.instanceUrl, "https://fixture.service-now.com");
  assert.deepEqual(headlessStatus.structuredContent.aliases.filter((entry) => entry.alias === alias).map(({ source, instanceUrl }) => ({ source, instanceUrl })), [
    { source: "client_credentials", instanceUrl: "https://fixture.service-now.com" },
    { source: "vault", instanceUrl: `http://127.0.0.1:${address.port}` },
  ]);
  assert.equal(headlessStatus.structuredContent.aliasConflict.precedence, "client_credentials");
  assert.match(headlessStatus.structuredContent.aliasConflict.warning, /takes precedence/);
  assert.equal(JSON.stringify(headlessStatus).includes(clientSecret), false);
  assert.equal(JSON.stringify(headlessStatus).includes(secretFile), false);
  assert.equal(JSON.stringify(headlessStatus).includes("fabricated-client-id"), false);
  assert.equal(requests.length, 0, "auth status contacted the mock ServiceNow instance");
  await rm(secretFile);
  const rejectedClient = await headless.callTool({ name: "query_table", arguments: { table: "incident", limit: 1 } });
  assert.equal(rejectedClient.isError, true);
  assert.match(JSON.stringify(rejectedClient), /client secret source/);
  assert.equal(JSON.stringify(rejectedClient).includes(secretFile), false);
  assert.equal(requests.length, 0, "a failing client identity fell back to the stored basic credentials");

  const unshadowed = await headless.callTool({
    name: "query_table",
    arguments: { instance: otherAlias, table: "incident", limit: 1 },
  });
  assert.equal(unshadowed.isError, undefined);
  assert(requests.some(({ url }) => /^\/api\/now\/table\/incident\?/.test(url ?? "")),
    "the same MCP process could not reach the mock with an unshadowed basic alias");

  const beforeBasicQuery = requests.length;
  const success = await client.callTool({
    name: "query_table",
    arguments: { table: "incident", fields: "sys_id,number", limit: 1 },
  });
  const successText = JSON.stringify(success);
  assert.equal(success.isError, undefined);
  assert.match(successText, /INC0000001/);
  assertQuerySession(beforeBasicQuery, "native");

  const beforeSdkQuery = requests.length;
  const sdkResult = await sdk.callTool({
    name: "query_table",
    arguments: { table: "incident", fields: "sys_id,number", limit: 1 },
  });
  const sdkResultText = JSON.stringify(sdkResult);
  assert.equal(sdkResult.isError, undefined);
  assert.match(sdkResultText, /INC0000001/);
  assertQuerySession(beforeSdkQuery, "sdk");
  assert((await readFile(sdkStorePath)).equals(sdkStoreBefore), "the SDK read modified the encrypted store fixture");
  assert.equal(await readFile(storePath, "utf8"), JSON.stringify(keyStore));

  const requestCount = requests.length;
  const failure = await client.callTool({
    name: "query_table",
    arguments: { instance: "missing-fixture", table: "incident", limit: 1 },
  });
  const failureText = JSON.stringify(failure);
  assert.equal(failure.isError, true);
  // This is a stored-credential miss for an explicit alias, not the separate
  // no-alias-supplied path. Assert the stable contract across core releases.
  assert.match(failureText, /credential/i);
  assert.match(failureText, /nex-mcp-auth add/);
  assert.match(failureText, /nex-mcp-auth import --from now-sdk/);
  assert.match(failureText, /SN_CRED_STORE_DISABLE=1/);
  assert.equal(requests.length, requestCount, "an unknown alias fell back to the default ServiceNow instance");

  const setupHelp = setup(["--help"]);
  assert.equal(setupHelp.status, 0);
  assert.match(setupHelp.stdout, /nex-mcp-auth add|add <instance>/);
  const setupAliases = setup(["list", "--json"], { ...isolatedEnv, ...storeEnv });
  assert.equal(setupAliases.status, 0, setupAliases.stderr);
  assert.match(setupAliases.stdout, /fixture-dev/);
  const nativeDoctor = setup(["doctor", "--json"], { ...isolatedEnv, ...storeEnv });
  assert.equal(nativeDoctor.status, 0, nativeDoctor.stderr);
  const nativeReport = JSON.parse(nativeDoctor.stdout);
  assert.equal(nativeReport.source, "sn-credstore");
  assert.equal(nativeReport.nativeSupported, true);
  const missingClientSecretDoctor = setup(["doctor", "--json"], {
    ...isolatedEnv, ...storeEnv, ...machineConfig, SN_AUTH_ALIAS: alias, SN_CRED_STORE_CLIENT_ALIAS: alias,
  });
  assert.equal(missingClientSecretDoctor.status, 1);
  const missingClientSecretReport = JSON.parse(missingClientSecretDoctor.stdout);
  assert.match(missingClientSecretReport.clientCredentialError, /client secret/);
  assert.equal(missingClientSecretReport.aliasConflict.precedence, "client_credentials");
  assert.equal(missingClientSecretReport.clientCredential, null);
  assert.equal(missingClientSecretDoctor.stdout.includes("fabricated-client-id"), false);

  const machineAlias = "fixture-machine";
  const unreadableEnv = {
    ...storeEnv,
    ...machineConfig,
    SN_CRED_STORE_PATH: runDir, // A directory cannot be read as a vault file.
    SN_CRED_STORE_CLIENT_ALIAS: machineAlias,
    SN_CRED_STORE_CLIENT_SECRET: clientSecret,
  };
  for (const [defaultAlias, exitCode] of [[undefined, 1], [alias, 1], [machineAlias, 0]]) {
    const env = { ...isolatedEnv, ...unreadableEnv, ...(defaultAlias && { SN_AUTH_ALIAS: defaultAlias }) };
    const result = setup(["doctor", "--json"], env);
    assert.equal(result.status, exitCode, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.aliases, null);
    assert.equal(report.clientCredential.alias, machineAlias);
    assert.equal(report.errorCode, "STORE_UNAVAILABLE");
    assert.match(report.remediation, /SN_CRED_STORE_PATH/);
    assert.doesNotMatch(result.stdout, /doctor|EISDIR/);
    assert.equal(result.stdout.includes(runDir), false);
    assert.equal(result.stdout.includes(clientSecret), false);
  }
  const unreadableDoctor = setup(["doctor"], { ...isolatedEnv, ...unreadableEnv, SN_AUTH_ALIAS: alias });
  assert.equal(unreadableDoctor.status, 1);
  assert.match(unreadableDoctor.stdout, /\[STORE_UNAVAILABLE\]/);
  assert.match(unreadableDoctor.stdout, /SN_CRED_STORE_PATH/);
  const unreadable = await connect({ ...unreadableEnv, SN_AUTH_ALIAS: alias });
  const unreadableStatus = await unreadable.callTool({ name: "get_auth_status", arguments: {} });
  assert.equal(unreadableStatus.structuredContent.errorCode, "STORE_UNAVAILABLE");
  assert.match(unreadableStatus.structuredContent.remediation, /SN_CRED_STORE_PATH/);
  assert.equal(JSON.stringify(unreadableStatus).includes(runDir), false);
  assert.equal(JSON.stringify(unreadableStatus).includes(clientSecret), false);

  const sdkDoctorEnv = { ...isolatedEnv, SN_CRED_STORE_DISABLE: "1", SN_CRED_STORE_ENABLE: "1" };
  const sdkDoctor = setup(["doctor"], sdkDoctorEnv);
  assert.equal(sdkDoctor.status, 0, sdkDoctor.stderr);
  assert.match(sdkDoctor.stdout, /Credential source: ServiceNow SDK/i);
  assert.doesNotMatch(sdkDoctor.stdout, /shim/i);
  const sdkReport = JSON.parse(setup(["doctor", "--json"], sdkDoctorEnv).stdout);
  assert.equal(sdkReport.source, "sdk");
  assert.equal(sdkReport.nativeSupported, true);
  assert.equal(sdkReport.aliases, null);
  for (const args of [["show", alias, "--reveal"], ["import", "--stdin"],
    ["add", "example", "--password", fixturePassword], ["backend", "--set", "keyring"],
    ["delete", "--all", "--yes"], ["delete", "all", "--yes"], ["delete", "toString", "--yes"],
    ["delete", alias, "--yes", "--all"], ["delete", alias, "--yes=" + fixturePassword]]) {
    const result = setup(args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.includes(fixturePassword), false);
  }
  const storedBeforeDelete = await readFile(storePath, "utf8");
  const unconfirmed = setup(["delete", alias], { ...isolatedEnv, ...storeEnv });
  assert.equal(unconfirmed.status, 1);
  assert.match(unconfirmed.stderr, /requires terminal confirmation or --yes/);
  assert.equal(await readFile(storePath, "utf8"), storedBeforeDelete);
  const deleted = setup(["delete", alias, "--yes"], { ...isolatedEnv, ...storeEnv });
  assert.equal(deleted.status, 0, deleted.stderr);
  const afterDelete = JSON.parse(await readFile(storePath, "utf8"));
  assert.deepEqual(Object.keys(afterDelete), [otherAlias]);
  assert.deepEqual(afterDelete[otherAlias].creds, keyStore[otherAlias].creds);
  const setBackend = setup(["backend", "--set", "file"]);
  assert.equal(setBackend.status, 0, setBackend.stderr);
  const configured = JSON.parse(await readFile(join(isolatedEnv.XDG_CONFIG_HOME, "sn-credstore", "config.json"), "utf8"));
  assert.equal(configured.store, "file");
  const overridden = setup(["backend", "--set", "systemd-creds"], { ...isolatedEnv, ...storeEnv });
  assert.equal(overridden.status, 1);
  assert.match(overridden.stderr, /Unset SN_CRED_STORE/);
  assert.equal(JSON.parse(await readFile(join(isolatedEnv.XDG_CONFIG_HOME, "sn-credstore", "config.json"), "utf8")).store, "file");

  const observableOutput = `${successText}\n${sdkResultText}\n${failureText}\n${JSON.stringify(status)}\n${setupAliases.stdout}\n${nativeDoctor.stdout}\n${stderr}`;
  assert(!observableOutput.includes(fixturePassword), "credential material crossed the MCP/log boundary");
  assert(!observableOutput.includes(sdkFixturePassword), "SDK credential material crossed the MCP/log boundary");
  assert.match(stderr, /credential source: sn-credstore/);
  assert.match(stderr, /credential source: sdk/);
  assert.doesNotMatch(stderr, /shim installed/);

  await evalOAuthGrants({ connect, runDir, stderr: () => stderr });
  assert.equal(protocolErrors, 0, "MCP server emitted invalid protocol data or had a transport error");

  process.stderr.write("credstore MCP eval passed: local setup, headless user and client grants, and secret non-disclosure\n");
} finally {
  for (const { client, transport } of clients) {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
  await new Promise((resolve) => mockInstance.close(resolve));
  await rm(runDir, { recursive: true, force: true });
}
