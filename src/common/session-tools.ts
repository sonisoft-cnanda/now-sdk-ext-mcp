/**
 * The tools this session has, for result texts that point at another tool. A package (MCP_TOOL_PACKAGE) leaves tools
 * out, and a result that says "call X" where there is no X is a dead end. Unset (tests, direct use), every tool counts
 * as present.
 */
let session: ReadonlySet<string> | undefined;

export function setSessionTools(names: Iterable<string> | undefined): void {
  session = names === undefined ? undefined : new Set(names);
}

export function hasTool(name: string): boolean {
  return session === undefined || session.has(name);
}
