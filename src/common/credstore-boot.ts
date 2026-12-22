import { credentialStoreMode } from "./auth-config.js";

const mode = credentialStoreMode();
if (mode === "sn-credstore") {
  const core = await import("@sonisoft/now-sdk-ext-core");
  if (!("enableNativeCredentials" in core) || typeof core.enableNativeCredentials !== "function") {
    process.stderr.write(
      "now-sdk-ext-mcp: the bundled core does not support native credentials. " +
      "Upgrade the MCP package to a release with native credential support, " +
      "or set SN_CRED_STORE_DISABLE=1 to use the ServiceNow SDK credential store.\n",
    );
    process.exit(1);
  }
  core.enableNativeCredentials();
}

if (process.env.SN_CRED_STORE_DEBUG) {
  process.stderr.write(`now-sdk-ext-mcp: credential source: ${mode}\n`);
}
