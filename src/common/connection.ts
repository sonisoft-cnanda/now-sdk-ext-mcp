import * as core from "@sonisoft/now-sdk-ext-core";
import type { ServiceNowSettingsInstance } from "@sonisoft/now-sdk-ext-core";
import { getLogger } from "./logging.js";
import { credentialStoreMode } from "./auth-config.js";

const log = getLogger("connection");

/** Cached instance with creation timestamp for TTL expiry. */
interface CacheEntry {
  instance: core.ServiceNowInstance;
  createdAt: number;
}

/** Cache TTL — 30 minutes. ServiceNow sessions typically expire after idle time. */
const CACHE_TTL_MS = 30 * 60 * 1000;

/**
 * An elevated instance is rebuilt sooner: a shorter window in which this process holds an elevated connection.
 * The evicted server session is not logged out; it stays elevated until the instance's idle timeout, but nothing
 * here can reach it once its cookie is dropped.
 */
const ELEVATED_CACHE_TTL_MS = 10 * 60 * 1000;

const instanceCache = new Map<string, CacheEntry>();

/** How a tool wants its connection: plain, or elevated to roles (e.g. security_admin) at every login. */
export interface ConnectionOptions {
  /**
   * Elevated privilege roles every session of the instance elevates to as it logs in, as the
   * Elevate Role dialog does. An elevated instance is cached apart from the plain one, so tools
   * that do not ask for elevation never run on an elevated session.
   */
  elevatedRoles?: readonly string[];
  /**
   * false: do not re-run the operation on a fresh connection after a transport error. For a write
   * that may have landed before its response was lost: a replay would report a change that applied
   * as a failure (role_already_present, acl_not_found) or apply it twice.
   */
  retry?: boolean;
}

/** The cache key: the alias, plus the elevated roles when there are any (core keys its sessions the same way). */
function cacheKey(alias: string, options?: ConnectionOptions): string {
  const roles = [...new Set(options?.elevatedRoles ?? [])].sort();
  return roles.length ? `${alias}#elevated:${roles.join(",")}` : alias;
}

/**
 * Resolves the auth alias from the explicit parameter or the SN_AUTH_ALIAS env var.
 * Throws if neither is available.
 */
function resolveAlias(authAlias?: string): string {
  const resolved = authAlias || process.env.SN_AUTH_ALIAS;
  if (!resolved) {
    throw new Error(
      "No instance specified. Either pass an instance alias " +
        '(e.g., "on my myinstance instance") or set the SN_AUTH_ALIAS environment variable. ' +
        'Use get_auth_status to see configured aliases.'
    );
  }
  return resolved;
}

async function resolveMcpCredentials(alias: string) {
  try {
    return await core.resolveSessionCredentials(alias);
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error)) throw error;
    if (error.code === "NEX_AUTH_STORE_UNAVAILABLE" && credentialStoreMode() === "sn-credstore") {
      const cause = "remediation" in error && typeof error.remediation === "string" ? `${error.remediation} ` : "";
      throw new core.SessionAuthError(error.code, `${cause}The MCP server now uses its bundled credential store by ` +
        "default. To keep using the ServiceNow SDK store, set `SN_CRED_STORE_DISABLE=1` in the MCP server environment. " +
        "To use the bundled store on a host without systemd-creds, run `nex-mcp-auth backend --set file` to choose the " +
        "unencrypted owner-only file backend, then `nex-mcp-auth import --from now-sdk`.");
    }
    if (error.code !== "NEX_AUTH_ALIAS_NOT_FOUND") throw error;

    const guidance = credentialStoreMode() === "sdk"
      ? "Check the ServiceNow SDK store with `now-sdk auth --list` or add the alias with " +
        "`now-sdk auth --add <instance> --alias <alias>`. If an older SDK stored it in the OS keyring, " +
        "run from a session that can unlock it."
      : "Use `nex-mcp-auth list` to check the bundled store or `nex-mcp-auth add <instance> --alias <alias>` to add it. " +
        "To reuse ServiceNow SDK aliases, run `nex-mcp-auth import --from now-sdk` from a session that can read " +
        "the SDK store. Use `--from keyring` for SDK 4.13 and earlier. To keep using the SDK store directly, set " +
        "`SN_CRED_STORE_DISABLE=1` in the MCP server environment.";
    const remediation = `No credentials found for auth alias ${JSON.stringify(alias)}. ${guidance}`;
    throw new core.SessionAuthError(error.code, remediation);
  }
}

/**
 * Returns a ServiceNowInstance using the configured credential provider in core.
 *
 * Resolution order: explicit authAlias parameter → SN_AUTH_ALIAS env var.
 * Throws if neither is available.
 *
 * Instances are cached per alias with a 30-minute TTL so that repeated
 * calls reuse the same session, but stale sessions are automatically
 * refreshed. This allows the AI to work with multiple instances in a
 * single conversation (e.g., myinstance and prod).
 */
export async function getServiceNowInstance(
  authAlias?: string,
  options?: ConnectionOptions
): Promise<core.ServiceNowInstance> {
  const resolvedAlias = resolveAlias(authAlias);
  const key = cacheKey(resolvedAlias, options);

  const cached = instanceCache.get(key);
  if (cached) {
    const age = Date.now() - cached.createdAt;
    if (age < (key === resolvedAlias ? CACHE_TTL_MS : ELEVATED_CACHE_TTL_MS)) {
      return cached.instance;
    }
    // TTL expired — evict and create fresh
    log.debug("Cache TTL expired, refreshing session", { alias: resolvedAlias });
    instanceCache.delete(key);
  }

  const credential = await resolveMcpCredentials(resolvedAlias);

  const snSettings: ServiceNowSettingsInstance = {
    alias: resolvedAlias,
    credential,
    credentialProvider: () => resolveMcpCredentials(resolvedAlias),
    ...(options?.elevatedRoles?.length ? { elevatedRoles: [...options.elevatedRoles] } : {}),
  };

  const instance = new core.ServiceNowInstance(snSettings);
  if (options?.elevatedRoles?.length) {
    // An audit trail of elevated connections: the session stays elevated on the instance until its idle timeout.
    log.info("Created an elevated connection; it elevates at each login", { alias: resolvedAlias, roles: [...options.elevatedRoles] });
  }
  instanceCache.set(key, {
    instance,
    createdAt: Date.now(),
  });
  return instance;
}

/**
 * Evicts a cached instance so the next call to getServiceNowInstance()
 * creates a fresh connection. With options, only that (plain or elevated) instance.
 */
export function clearInstance(authAlias?: string, options?: ConnectionOptions): void {
  const resolved = authAlias || process.env.SN_AUTH_ALIAS;
  if (resolved) {
    instanceCache.delete(cacheKey(resolved, options));
  }
}

const RETRYABLE_PATTERNS =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|fetch failed|No response|Body not XML/i;

/**
 * Returns true if the error looks like a transient connection or stale-session
 * problem that could be fixed by creating a fresh ServiceNowInstance.
 */
function isRetryableError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "object" && "code" in error &&
      typeof error.code === "string" && /^(NEX_AUTH_|NEX_SESSION_)/.test(error.code)) return false;
  const msg = error instanceof Error ? error.message : String(error);
  return RETRYABLE_PATTERNS.test(msg);
}

/**
 * Returns true if an HTTP response indicates a stale or dead session.
 */
export function isRetryableResponse(
  response: { status?: number; statusText?: string } | null | undefined
): boolean {
  if (!response || response.status == null) return true; // no response at all
  if (response.status === 401) return true; // session expired
  return false;
}

/**
 * Executes an operation against a ServiceNow instance with automatic retry.
 *
 * On the first attempt, uses the (possibly cached) instance. If the operation
 * throws a retryable error, the cached instance is evicted and the operation
 * is retried once with a fresh connection.
 *
 * Usage:
 * ```ts
 * return withConnectionRetry(instance, async (snInstance) => {
 *   // ... use snInstance ...
 * });
 * ```
 */
export async function withConnectionRetry<T>(
  authAlias: string | undefined,
  operation: (instance: core.ServiceNowInstance) => Promise<T>,
  options?: ConnectionOptions
): Promise<T> {
  const snInstance = await getServiceNowInstance(authAlias, options);
  try {
    return await operation(snInstance);
  } catch (error) {
    if (isRetryableError(error) && options?.retry === false) {
      // Not replayed (the operation may have landed), but the failed connection is not reused either.
      log.warn("Connection error on an operation that is not retried; dropping the connection", { error });
      // Only if it is still the cached one: a concurrent caller may already have replaced it with a fresh one.
      const key = cacheKey(resolveAlias(authAlias), options);
      if (instanceCache.get(key)?.instance === snInstance) instanceCache.delete(key);
      throw error;
    }
    if (isRetryableError(error)) {
      // The error went into the message before, unredacted — an auth or HTTP failure
      // here carries a live session. As metadata it goes through redaction.
      log.warn("Retryable error, refreshing session and retrying", { error });
      clearInstance(authAlias, options);
      const freshInstance = await getServiceNowInstance(authAlias, options);
      return await operation(freshInstance);
    }
    throw error;
  }
}
