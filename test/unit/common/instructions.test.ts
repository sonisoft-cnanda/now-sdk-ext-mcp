import { describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_CHARS, serverInstructions } from '../../../src/common/instructions.js';
import { resolveToolPackage } from '../../../src/common/tool-packages.js';
import { TOOL_PACKAGES } from '../../../src/config/tool-packages.js';
import { allToolNames } from '../../../src/tools/registry.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';
import { TOOL_REGISTRY } from '../../../src/tools/registry.js';

/** Registered whatever the package. */
const ALWAYS = ['list_tool_packages', 'get_policy_status', 'get_auth_status'];
const named = (text: string): string[] => [...new Set(text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [])];

describe('server instructions', () => {
  it.each(Object.keys(TOOL_PACKAGES))('%s: fit what a client keeps, and name only tools the session has', name => {
    const { tools } = resolveToolPackage(name);
    const text = serverInstructions(tools);
    expect(text.length).toBeLessThanOrEqual(MAX_CHARS);
    const have = new Set([...tools, ...ALWAYS]);
    expect(named(text).filter(word => !have.has(word))).toEqual([]);
    expect(text).toContain('query_table');
  });

  it('every tool they can name exists', () => {
    const everything = named(serverInstructions(allToolNames()));
    expect(everything.length).toBeGreaterThan(35);
    // A name in the table that no tool has would be dropped without a word: it is looked for in the source.
    const source = fs.readFileSync(path.join(process.cwd(), 'src/common/instructions.ts'), 'utf8');
    const written = [...source.matchAll(/tools: \[([^\]]+)\]/g)].flatMap(match => named(match[1]));
    const known = new Set(allToolNames());
    expect(written.filter(name => !known.has(name))).toEqual([]);
  });
});

/** Left out on purpose: undoing a revert runs a script on the instance, which a change manager's session does not get. */
const WITHHELD = new Set(['change_manager: revert_record_version points at rollback_script_execution']);

describe('a role package has the tools its own tools point at', () => {
  const all = allToolNames();
  // readonly is derived from the annotations: its descriptions say which tool makes the change, which it lacks by design.
  it.each(Object.keys(TOOL_PACKAGES).filter(name => name !== 'full' && name !== 'readonly'))('%s', async name => {
    const { tools } = resolveToolPackage(name);
    const { client, server } = await createTestClientServer(sn => { for (const tool of tools) TOOL_REGISTRY[tool](sn); });
    const listed = (await client.listTools()).tools;
    const have = new Set([...listed.map(tool => tool.name), ...ALWAYS]);
    const missing = listed.flatMap(tool => all
      .filter(other => !have.has(other) && new RegExp(`\\b${other}\\b`).test((tool.description ?? '') + JSON.stringify(tool.inputSchema)))
      .map(other => `${tool.name} points at ${other}`))
      .filter(gap => !WITHHELD.has(`${name}: ${gap}`));
    await client.close();
    await server.close();
    expect(missing).toEqual([]);
  });
});
