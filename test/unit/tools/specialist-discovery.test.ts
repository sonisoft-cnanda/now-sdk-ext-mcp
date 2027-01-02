import { expect, it } from '@jest/globals';
import { resolveToolPackage } from '../../../src/common/tool-packages.js';
import { TOOL_PACKAGES } from '../../../src/config/tool-packages.js';
import { TOOL_REGISTRY } from '../../../src/tools/registry.js';
import { createTestClientServer } from '../../helpers/mcp-test-helpers.js';

it('exposes the evidence boundaries and follow-up reads through tools/list', async () => {
  const { client, server } = await createTestClientServer(s => {
    for (const name of ['explain_field', 'check_write_fields', 'get_choice_list', 'get_import_set'] as const) TOOL_REGISTRY[name](s);
  });
  try {
    const { tools } = await client.listTools();
    const descriptions = Object.fromEntries(tools.map(t => [t.name, t.description]));
    expect(descriptions.explain_field).toMatch(/inherited field.*does not establish write access/);
    expect(descriptions.check_write_fields).toMatch(/payload.*does not validate all values.*explain_field.*stored values/);
    expect(descriptions.get_choice_list).toMatch(/stored choice values.*display labels.*500/);
    expect(descriptions.get_import_set).toMatch(/timeout.*list_import_runs.*query_table.*retry/);
    expect(tools.every(t => t.annotations?.readOnlyHint)).toBe(true);
  } finally {
    await client.close();
    await server.close();
  }
});

const schemaRoles = ['full', 'readonly', 'developer', 'admin', 'flow_developer'];
const writerRoles = ['full', 'developer'];
const exposure: Record<string, string[]> = {
  discover_table_schema: schemaRoles,
  explain_field: schemaRoles,
  lookup_columns: schemaRoles,
  check_write_fields: ['full', 'readonly', 'developer', 'admin'],
  get_choice_list: ['full', 'readonly', 'developer'],
  set_choice: writerRoles,
  remove_choice: writerRoles,
  insert_metadata_record: writerRoles,
  update_metadata_record: writerRoles,
};

it.each(Object.keys(TOOL_PACKAGES))('%s exposes the expected field readers and writers', async role => {
  const { client, server } = await createTestClientServer(s => {
    for (const name of resolveToolPackage(role).tools) TOOL_REGISTRY[name](s);
  });
  try {
    const { tools } = await client.listTools();
    const eligible = ['explain_field', 'check_write_fields'].filter(name => exposure[name].includes(role));
    expect(tools.filter(t => Object.hasOwn(t.inputSchema.properties ?? {}, 'evidence')).map(t => t.name).sort()).toEqual(eligible.sort());
    const listed = tools.map(t => t.name).filter(name => name in exposure);
    expect(listed.sort()).toEqual(Object.keys(exposure).filter(name => exposure[name].includes(role)).sort());
  } finally {
    await client.close();
    await server.close();
  }
});

it('keeps read inputs separate from the shared choice and metadata write schemas', async () => {
  const { client, server } = await createTestClientServer(s => {
    for (const name of Object.keys(exposure)) TOOL_REGISTRY[name](s);
  });
  try {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map(t => [t.name, t]));
    const read = { readOnlyHint: true, openWorldHint: true };
    const write = { readOnlyHint: false, openWorldHint: true, destructiveHint: true, idempotentHint: true };
    const string = { type: 'string' };
    const flag = { type: 'boolean', default: false };
    const identifier = { type: 'string', pattern: '^[a-z0-9_]{1,80}$' };
    const choice = { table: identifier, column: identifier, language: { type: 'string', pattern: '^[a-z][a-z_]{1,9}$' } };
    const checkRead = (name: string, required: string[], properties: Record<string, unknown>) => {
      const tool = byName[name];
      expect(tool.annotations).toEqual(read);
      expect(tool.outputSchema).toBeUndefined();
      const inputs = { instance: string, ...properties };
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false, required, properties: inputs });
      expect(Object.keys(tool.inputSchema.properties!).sort()).toEqual(Object.keys(inputs).sort());
    };
    checkRead('discover_table_schema', ['table'], {
      table: string, own_only: flag, include_choices: flag, include_relationships: flag,
      include_ui_policies: flag, include_business_rules: flag,
    });
    const evidence = { type: 'boolean', description: expect.stringContaining('structuredContent') };
    checkRead('explain_field', ['table', 'field'], { table: string, field: string, evidence });
    checkRead('get_choice_list', ['table', 'column'], choice);
    checkRead('check_write_fields', ['table', 'fields'], {
      table: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]{0,79}$' },
      fields: { type: 'object', propertyNames: { maxLength: 100 }, additionalProperties: {} }, evidence,
    });
    const target = ['instance', 'table', 'scope', 'scope_id', 'update_set', 'acknowledge_upgrade_skip'];
    for (const name of ['set_choice', 'remove_choice']) {
      const options = name === 'set_choice' ? ['label', 'sequence', 'inactive', 'hint'] : ['confirm_in_use'];
      expect(Object.keys(byName[name].inputSchema.properties!).sort()).toEqual(
        [...target, 'column', 'language', 'value', ...options].sort(),
      );
      expect(byName[name].annotations).toEqual({ ...write, idempotentHint: name === 'set_choice' });
      expect(byName[name].inputSchema).toMatchObject({
        required: ['table', 'column', 'value', 'update_set'],
        properties: { ...choice, value: { type: 'string', minLength: 1, maxLength: 40 } },
      });
    }
    for (const name of ['insert_metadata_record', 'update_metadata_record']) {
      const update = name === 'update_metadata_record';
      expect(Object.keys(byName[name].inputSchema.properties!).sort()).toEqual(
        [...target, 'view', 'fields', 'variables', 'variable_field', update ? 'sys_id' : 'initial_query'].sort(),
      );
      expect(byName[name].annotations).toEqual({ ...write, destructiveHint: update, idempotentHint: update });
      expect(byName[name].inputSchema).toMatchObject({
        required: update ? ['table', 'update_set', 'sys_id'] : ['table', 'update_set'],
        properties: {
          table: identifier, variables: { $ref: '#/properties/fields' },
          fields: { type: 'object', additionalProperties: { anyOf: [
            string, { type: 'number' }, { type: 'boolean' }, { type: 'null' },
            { type: 'array', items: string }, { type: 'object', additionalProperties: false },
          ] } },
        },
      });
    }
  } finally {
    await client.close();
    await server.close();
  }
});
