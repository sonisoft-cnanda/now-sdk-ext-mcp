import { nativeStoreSupported, readAuthStatus } from "./auth-status.js";

/** Diagnose the credential path selected for the MCP server in this environment. */
export async function runAuthDoctor(json: boolean): Promise<number> {
  const core = await import("@sonisoft/now-sdk-ext-core");
  const nativeSupported = nativeStoreSupported &&
    "enableNativeCredentials" in core && typeof core.enableNativeCredentials === "function";
  const { credentialStore: source, ...details } = await readAuthStatus();
  const setupError = source === "sn-credstore" && !nativeSupported ?
    "The bundled packages do not support native credentials. Upgrade the MCP package or set " +
      "SN_CRED_STORE_DISABLE=1 to use the ServiceNow SDK credential store." : undefined;
  const report = { source, nativeSupported, ...details, ...(setupError && { setupError }) };

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const label = source === "sdk" ? "ServiceNow SDK" : "bundled credential store";
    const lines = [
      `Credential source: ${label}`,
      `Native credential support: ${nativeSupported ? "available" : "unavailable"}`,
      `SN_AUTH_ALIAS: ${details.defaultAlias ?? "unset"}`,
    ];
    if (details.backend) lines.push(`Backend: ${details.backend}`);
    const aliases = details.aliases ?? (details.clientCredential ? [details.clientCredential] : []);
    for (const info of aliases) {
      lines.push(`  ${JSON.stringify(info.alias)} (${info.source})  ${info.instanceUrl ?? "origin unavailable"}`);
    }
    if (details.note) lines.push(details.note);
    if (setupError) lines.push(setupError);
    else if (details.error) {
      lines.push(details.errorCode ? `[${details.errorCode}] ${details.error}` : details.error);
      if (details.remediation) lines.push(details.remediation);
    }
    if (details.clientCredentialError) lines.push(details.clientCredentialError);
    if (details.aliasConflict) lines.push(details.aliasConflict.warning);
    process.stdout.write(`${lines.join("\n")}\n`);
  }

  const selectedAliasDependsOnVault = details.clientCredential?.alias !== details.defaultAlias;
  return setupError || details.clientCredentialError || (details.error && selectedAliasDependsOnVault) ? 1 : 0;
}
