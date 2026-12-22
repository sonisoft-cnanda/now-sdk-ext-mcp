import * as credstore from "@sonisoft/sn-credstore";
import type { AliasInfo } from "@sonisoft/sn-credstore";
import { credentialStoreMode } from "./auth-config.js";

function publicAliasFields(info: AliasInfo, source: "vault" | "client_credentials") {
  const url = URL.parse(info.instanceUrl);
  return {
    alias: info.alias,
    source,
    isDefault: info.isDefault === true,
    ...(info.type === "oauth" || info.type === "basic" ? { type: info.type } : {}),
    instanceUrl: url && (url.protocol === "https:" || url.protocol === "http:") ? url.origin : null,
  };
}

const getClientCredentialAlias = "getClientCredentialAlias" in credstore ? credstore.getClientCredentialAlias : undefined;
export const nativeStoreSupported = typeof getClientCredentialAlias === "function" &&
  "resolveCredential" in credstore && typeof credstore.resolveCredential === "function";

type PublicAlias = ReturnType<typeof publicAliasFields>;

interface AuthStatus {
  defaultAlias: string | null;
  credentialStore: ReturnType<typeof credentialStoreMode>;
  aliases: PublicAlias[] | null;
  backend?: string | null;
  clientCredential?: PublicAlias | null;
  clientCredentialError?: string;
  aliasConflict?: { alias: string; precedence: "client_credentials"; warning: string };
  note?: string;
  error?: string;
  remediation?: string;
}

/** Metadata only. No credential resolution, network login, token refresh, or writes. */
export async function readAuthStatus(): Promise<AuthStatus> {
  const defaultAlias = process.env.SN_AUTH_ALIAS || null;
  const credentialStore = credentialStoreMode();
  const status = { defaultAlias, credentialStore };

  if (credentialStore === "sdk") {
    return {
      ...status,
      aliases: null,
      note: "SN_CRED_STORE_DISABLE selects the ServiceNow SDK credential store. " +
        "Run now-sdk auth --list from a session that can read that store.",
    };
  }

  if (typeof getClientCredentialAlias !== "function" || !nativeStoreSupported) {
    return {
      ...status,
      aliases: null,
      error: "The bundled credential store does not support native credential resolution.",
      remediation: "Upgrade the MCP package to a release with native credential support, or set " +
        "SN_CRED_STORE_DISABLE=1 to use the ServiceNow SDK credential store.",
    };
  }

  let clientCredential: PublicAlias | null = null;
  let clientCredentialError: string | undefined;
  try {
    const info: AliasInfo | undefined = getClientCredentialAlias();
    if (info) clientCredential = publicAliasFields(info, "client_credentials");
  } catch {
    clientCredentialError = "Check SN_CRED_STORE_CLIENT_ALIAS, SN_CRED_STORE_INSTANCE_URL, " +
      "SN_CRED_STORE_CLIENT_ID and the configured client secret or secret file.";
  }
  const clientStatus = { clientCredential, clientCredentialError };

  try {
    const summary = await credstore.listAliases();
    const stored = summary.aliases.map((item) => publicAliasFields(item, "vault"));
    const aliases = clientCredential ? [clientCredential, ...stored] : stored;
    // Core selects the client identity by alias before validating its configuration.
    const clientAlias = clientCredential?.alias ?? process.env.SN_CRED_STORE_CLIENT_ALIAS;
    const aliasConflict = stored.find((item) => item.alias === clientAlias);
    const backend = ["file", "systemd-creds", "keyring"].includes(summary.store) ? summary.store : null;
    return {
      ...status,
      ...clientStatus,
      backend,
      aliases,
      ...(aliasConflict && {
        aliasConflict: {
          alias: aliasConflict.alias,
          precedence: "client_credentials",
          warning: "This alias is configured in the vault and the environment. The environment client identity takes " +
            "precedence for this alias, even when its configuration is invalid. Set SN_CRED_STORE_CLIENT_ALIAS " +
            "to a distinct name and update SN_AUTH_ALIAS as needed.",
        },
      }),
      ...(aliases.length === 0 && {
        note: "No aliases are configured. Run nex-mcp-auth add <instance> or nex-mcp-auth import --from now-sdk in a terminal.",
      }),
    };
  } catch {
    // Backend exceptions may contain local paths or data from the store.
    return {
      ...status,
      ...clientStatus,
      aliases: null,
      error: "The stored aliases could not be read.",
      remediation: "Run nex-mcp-auth doctor in a terminal with the same credential-store environment.",
    };
  }
}
