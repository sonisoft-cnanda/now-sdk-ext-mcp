import type {EffectiveColumn, TableAcl, TableBehaviorSummary, TableFacet, TableProfileResult} from '@sonisoft/now-sdk-ext-core'

/** A profile of `incident` (extending `task`) as core returns it, for the describe_table tests. No instance involved. */
const column = (name: string, definedOn: string, extra: Partial<EffectiveColumn> = {}): EffectiveColumn => ({
  active: true, definedOn, inherited: definedOn !== 'incident', label: name.replaceAll('_', ' ').replace(/^./, ch => ch.toUpperCase()), mandatory: false, name, readOnly: false, system: name.startsWith('sys_'), type: 'string', ...extra,
})
const item = (category: TableBehaviorSummary['category'], name: string, table: string, summary: Record<string, unknown>, index: number): TableBehaviorSummary => ({
  active: true, category, inherited: table !== 'incident', name, reference: {kind: category, sourceTable: `sys_${category}`, sysId: index.toString(16).padStart(32, '0')}, summary, table,
})
const acl = (name: string, operation: string, roles: string[], extra: Partial<TableAcl> = {}): TableAcl => ({
  active: true, hasCondition: false, hasScript: false, inherited: !name.startsWith('incident'), name, operation, roles, shadowed: false, sysId: 'a'.repeat(32), table: name.split('.')[0], type: 'record',
  ...(name.includes('.') ? {field: name.split('.')[1]} : {}), ...extra,
})
const facet = (id: TableFacet['id'], title: string, runs: TableFacet['runs'], total: number, byTable: Array<[string, number]>, summary?: TableFacet['summary']): TableFacet => ({
  byTable: byTable.map(([table, count], index) => ({count, inherited: index > 0, table})), id, runs, status: 'complete', title, total, ...(summary ? {summary} : {}),
})

export function incidentProfile(): TableProfileResult {
  const columns = [
    column('caller_id', 'incident', {mandatory: true, reference: 'sys_user', type: 'reference'}),
    column('close_code', 'incident', {choices: {allowsNone: true, count: 9, kind: 'dropdown', table: 'incident'}, label: 'Resolution code'}),
    column('hold_reason', 'incident', {choices: {allowsNone: true, count: 2, kind: 'dropdown', table: 'incident', values: [{label: 'Awaiting Caller', value: '1'}, {label: 'Awaiting Change', value: '5'}]}, type: 'integer'}),
    column('number', 'task', {default: {dynamic: true, from: 'task', source: 'dictionary', value: 'javascript:getNextObjNumberPadded();'}, readOnly: true}),
    column('state', 'task', {
      choices: {allowsNone: false, count: 3, kind: 'dropdown', table: 'incident', values: [{label: 'New', value: '1'}, {label: 'In Progress', value: '2'}, {label: 'Resolved', value: '6'}]},
      default: {dynamic: false, from: 'incident', source: 'override', value: '1'}, overriddenOn: 'incident', type: 'integer',
    }),
    column('close_notes', 'task', {label: 'Resolution notes', maxLength: 4000}),
    column('sys_created_on', 'task', {type: 'glide_date_time'}),
    column('sys_id', 'task', {type: 'GUID'}),
  ]
  const behavior = [
    item('business_rules', 'Populate resolved by and resolved at', 'incident', {condition: 'stateCHANGESTO6', operations: ['update'], order: 50, when: 'before'}, 1),
    item('business_rules', 'Abort resolve without resolution data', 'task', {aborts: true, condition: 'stateCHANGESTO6^close_notesISEMPTY', operations: ['update'], order: 200, when: 'before'}, 2),
    item('business_rules', 'Incident autoclose', 'incident', {condition: `state=6^${'sys_updated_onRELATIVELT@dayofweek@ago@7^'.repeat(6)}active=true`, operations: ['update'], when: 'async'}, 3),
    item('data_policies', 'Resolution notes required to resolve or close', 'task', {
      applyImportSet: true, applySoap: true, conditions: 'stateIN6,7', enforceUi: true, fields: [{field: 'close_notes', mandatory: 'true', readOnly: 'ignore'}],
    }, 4),
    item('flows', 'Incident - Resolution follow-up', 'incident', {condition: 'stateCHANGESTO6', on: ['update'], trigger: 'record_update'}, 5),
    item('ui_policies', 'Make close info mandatory when resolved or closed', 'incident', {
      conditions: 'stateIN6,7', fields: [{field: 'close_code', mandatory: 'true', readOnly: 'ignore', visible: 'ignore'}, {field: 'resolved_by', mandatory: 'ignore', readOnly: 'true', visible: 'ignore'}], reverseIfFalse: true,
    }, 6),
    item('client_scripts', 'Validate resolution info on submit', 'incident', {type: 'onSubmit'}, 7),
    item('ui_actions', 'Resolve', 'incident', {actionName: 'resolve_incident', condition: 'current.state != 6', form: ['button']}, 8),
  ]
  const acls = [
    acl('incident', 'read', ['itil', 'sn_incident_read']),
    acl('incident.*', 'write', ['itil']),
    acl('incident.resolved_by', 'write', ['incident_manager'], {hasScript: true}),
    acl('task', 'read', ['task_reader'], {shadowed: true, shadowedBy: 'incident'}),
  ]
  return {
    acls,
    asOf: '2026-12-20T17:00:00.000Z',
    behavior,
    columns,
    facets: [
      facet('columns', 'Columns', 'n/a', 8, [['incident', 3], ['task', 5]], {mandatory: 1, reference: 1, system: 2, withChoices: 3}),
      facet('business_rules', 'Business rules', 'server', 3, [['incident', 2], ['task', 1]], {globalNotListed: 69, globalWithOperation: 2}),
      facet('data_policies', 'Data policies', 'server', 1, [['incident', 0], ['task', 1]]),
      facet('acls', 'Access controls', 'server', 4, [['incident', 3], ['task', 1]], {fieldLevel: 2, shadowed: 1, tableLevel: 2}),
      facet('flows', 'Flows', 'server', 1, [['incident', 1]]),
      facet('workflows', 'Workflows (legacy)', 'server', 0, [['incident', 0]]),
      facet('ui_policies', 'UI policies', 'form', 1, [['incident', 1]]),
      facet('client_scripts', 'Client scripts', 'form', 1, [['incident', 1]]),
      facet('ui_actions', 'UI actions', 'form', 1, [['incident', 1]], {globalNotListed: 45}),
      facet('form', 'Form sections', 'form', 2, [['incident', 2]], {fields: 4, otherViews: ['Self Service', 'Major incidents'], view: 'Default view'}),
      facet('state_models', 'State models', 'n/a', 0, [['incident', 0]]),
    ],
    form: {
      fieldCount: 4, inherited: false,
      otherViews: [{name: 'ess', title: 'Self Service'}, {name: 'Major incidents', title: 'Major incidents'}],
      sections: [
        {caption: '', elements: [{column: 'left', kind: 'field', name: 'number', position: 1}, {column: 'right', kind: 'field', name: 'state', position: 3}, {column: 'full', kind: 'formatter', name: 'activity.xml', position: 5}], position: 0, sysId: 'b'.repeat(32)},
        {caption: 'Resolution Information', elements: [{column: 'left', kind: 'field', name: 'close_code', position: 1}, {column: 'full', kind: 'field', name: 'close_notes', position: 3}], position: 1, sysId: 'c'.repeat(32)},
      ],
      sectionsFrom: 'incident', status: 'complete', table: 'incident', view: {name: '', title: 'Default view'}, warnings: [],
    },
    records: 14_207,
    status: 'complete',
    table: {
      access: {accessibleFrom: 'public', create: true, delete: true, read: true, update: true, webServices: true},
      ancestors: [{label: 'Task', name: 'task', sysId: 'd'.repeat(32)}],
      children: {count: 0, names: [], truncated: false},
      displayField: {name: 'number', source: 'dictionary', table: 'task'},
      extendable: true, label: 'Incident', name: 'incident', numberPrefix: 'INC', scope: {name: 'global', sysId: 'global'}, sysId: 'e'.repeat(32), warnings: [],
    },
    warnings: [],
  }
}
