# NEX MCP Server — AI Agent Guidance

> This file provides AI coding assistants (Claude Code, Cursor, Windsurf, etc.) with comprehensive guidance on using the `now-sdk-ext-mcp` MCP server to automate ServiceNow platform operations. Copy this file to your project root or include it in your agent's context.

---

## Overview

`now-sdk-ext-mcp` (`@sonisoft/now-sdk-ext-mcp`) is an MCP (Model Context Protocol) server that exposes ServiceNow operations as tools your AI assistant can invoke directly. It provides 70+ tools across 18 categories covering data querying, script execution, flow management, testing, deployment, and more.

**Authentication** is handled via an optional `instance` parameter on every tool. Resolution order: tool `instance` parameter → `SN_AUTH_ALIAS` environment variable. If the user says "on my dev instance", pass `instance: "dev"`. If neither is available, the tool returns a clear error.

## Authentication

```
# Every tool accepts an optional "instance" parameter (the auth alias)
# If omitted, the SN_AUTH_ALIAS environment variable is used

# Auth aliases are configured with the bundled command:
nex-mcp-auth add dev12345 --alias dev --type oauth

# Or import the aliases you already use with now-sdk:
nex-mcp-auth import --from now-sdk
```

---

## Quick Reference

All tools at a glance:

| Tool | Description |
|------|-------------|
| **Data Querying** | |
| `query_table` | Query any ServiceNow table with encoded queries, field selection, display values |
| `count_records` | Count records on a table (server-side, efficient) |
| `aggregate_query` | Run aggregate functions (COUNT, AVG, MIN, MAX, SUM) without grouping |
| `aggregate_grouped` | Run aggregate functions grouped by field(s) for per-group breakdowns |
| `query_syslog` | Query system log for errors, warnings, debug output |
| **Schema & Discovery** | |
| `lookup_table` | Search for tables by name or label |
| `lookup_columns` | List or search columns on a table |
| `lookup_app` | Search for applications and plugins by name, scope, or plugin ID |
| `discover_table_schema` | Full table schema: fields, types, references, choices, business rules |
| `explain_field` | Detailed field explanation: type, constraints, help text, choice values |
| `validate_catalog` | Validate a catalog item's configuration |
| `list_instance_tables` | List tables with filtering by prefix, scope, extendability |
| `list_plugins` | List platform plugins with active status |
| **Script Execution** | |
| `execute_script` | Execute JavaScript via Scripts - Background (full GlideSystem API) |
| `preview_script_rollback` / `rollback_script_execution` | What undoing a recorded run would revert / undo it |
| `run_fix_script` | Show, and with `confirm` run, a stored fix script |
| **Code & Scripts** | |
| `code_search` | Search for code across the instance (business rules, script includes, etc.) |
| `list_code_search_groups` | List available code search groups |
| `list_code_search_tables` | List tables in a search group |
| `add_code_search_table` | Add a table to a search group |
| `pull_script` | Pull a script from instance to local file |
| `push_script` | Push a local script file to instance |
| **ATF Testing** | |
| `find_atf_tests` | Search for ATF tests by name, description, category |
| `run_atf_test` | Execute a single ATF test and wait for result |
| `run_atf_test_suite` | Execute an ATF test suite and wait for all tests |
| **Flow Designer** | |
| `execute_flow` | Execute a published flow (foreground or background) |
| `execute_subflow` | Execute a published subflow |
| `execute_action` | Execute a flow action |
| `test_flow` | Test a flow without requiring it to be published |
| `copy_flow` | Copy a flow into a target scoped application |
| `get_flow_context_status` | Get the status of a flow execution context |
| `get_flow_execution_details` | Per-action execution breakdown: inputs, outputs, timing |
| `get_flow_logs` | Execution log entries for a flow context |
| `get_flow_outputs` | Outputs from a completed flow execution |
| `get_flow_error` | Error message from a failed flow execution |
| `cancel_flow` | Cancel a running or paused flow execution |
| `get_flow_definition` | Design-time definition of a flow, subflow or action (summary or full) |
| `send_flow_message` | Resume a flow waiting for a message; then check its status |
| `create_browser_session` / `delete_browser_session` | Playwright storage-state file for an alias (path only, never cookies); delete it after |
| `debug_flow_start` / `debug_flow_run_to` | Debug a flow's draft for real (Test > Debug); run_to stops at a breakpoint and cancels |
| `debug_flow_step` / `debug_flow_inspect` / `debug_flow_breakpoints` | Step a paused run, read its step data, change breakpoints |
| `debug_flow_cancel` / `list_flow_debug_sessions` | End a run (works under deny-execute); find runs left open |
| **Task Management** | |
| `find_task` | Find a task by its number (INC, CHG, PRB, etc.) |
| `add_task_comment` | Add a comment or work note to any task record |
| `assign_task` | Assign a task to a user and/or group |
| `resolve_incident` | Resolve an incident with resolution notes |
| `close_incident` | Close an incident with close notes |
| `approve_change` | Approve a change request |
| **Batch & Bulk Operations** | |
| `batch_create_records` | Create multiple records with cross-references via saveAs |
| `batch_update_records` | Update multiple records across tables |
| `query_update_records` | Find-and-update records matching a query (dry-run by default) |
| `query_delete_records` | Find-and-delete records matching a query (dry-run by default; `preview_cascade` shows what else goes) |
| **Record Recovery** | |
| `find_record_references` | What refers to a record, before you delete or retire it |
| `list_deleted_records` / `restore_deleted_record` | Deleted records / restore one, optionally with what its delete took with it |
| `list_record_versions` / `revert_record_version` | A customization's versions and what changed / go back to one |
| `get_record_history` | A record's field changes, or its comments and work notes |
| **Attachments** | |
| `list_attachments` | List attachments on a record |
| `get_attachment_info` | Get metadata for a specific attachment |
| `upload_attachment` | Upload a file (base64) to a record |
| **Update Sets** | |
| `get_current_update_set` | Get the active update set for the session |
| `list_update_sets` | List update sets with filtering |
| `create_update_set` | Create a new update set |
| `set_current_update_set` | Make a set the user's working set (read back; reports the previous one) |
| `restore_update_set` | Put back the previous working set |
| `complete_update_set` | Complete a set after checking its capture count |
| `move_update_set_capture` | Move one capture between sets of its application (verified) |
| `export_update_set` | Export a set to an XML file (never returned to the model) |
| `load_update_set_xml` / `retrieve_update_set` | Bring a set onto a target instance, from its XML file or from a source |
| `preview_update_set` / `list_preview_problems` / `decide_preview_problem` | Preview it, and decide each problem |
| `commit_update_sets` | Commit one or more previewed sets, in order |
| `list_retrieved_update_sets` / `compare_update_sets` | Retrieved sets and what they hold / whether sets arrived on another instance |
| `recapture_record` | Capture a record anew, in full, into the current set |
| **Upgrades** | |
| `list_skipped_updates` / `decide_skipped_update` | Customized files that upgrades skipped / keep or revert one |
| `list_customizations` | Every customized file of an instance |
| **Access** | |
| `check_access` | Optional logged impersonation for one record read (`read_as_user` defaults to false; ask first). Always requires execute and write; admin and full packages only |
| `run_access_analysis` / `save_access_analysis` | Analyze a table, record or field without impersonation (`execute`; optional `with_role`) / save a record analysis without `with_role` only after approval of the preview (`confirm`) |
| `list_access_analyses` / `get_access_analysis` | Browse history / inspect by `sys_id`. Check history instead of repeating an uncertain save |
| `list_field_access_rules` | Every rule that could guard a field, and which ones are used |
| `list_user_roles` / `list_role_holders` | How a user comes by each role / who has a role |
| `check_user_sign_in` / `unlock_user` | What blocks a sign-in / unlock. Inspect sign-in state after an uncertain unlock |
| `check_visibility` | Whether a user sees a catalog item, article or knowledge base |
| `explain_field_behavior` / `check_write_fields` | Why a field is mandatory, read-only or hidden / names a write would drop |
| `change_role` | Grant or revoke a role for users, groups or other roles (`in_roles` requires `update_set`). Preview and obtain approval before `confirm`. Inspect roles after uncertain or partial changes; never repeat a batch |
| `inspect_update_set` | Inspect update set contents grouped by type |
| `clone_update_set` | Clone an update set (lossy: drops application, action, table; not for promotion) |
| `move_update_set_records` | Move records between update sets (unverified; prefer `move_update_set_capture`) |
| **Legacy Workflows (reads; validate stores its report)** | |
| `list_workflows` / `get_workflow` / `export_workflow` | Find and read Workflow Editor workflows |
| `outline_workflow` | Outline, node list, analysis or Mermaid view |
| `convert_workflow` | Plan the move to Flow Designer, with a Fluent skeleton |
| `validate_workflow` | The editor's validation report |
| `list_workflow_activity_types` | Activity types and how this instance defines one |
| **Store Repair** | |
| `repair_store_app` | Reinstall an installed app's version from the repository; trust only "Repaired" |
| **Operations** | |
| `list_transactions` | Active transactions on every cluster node |
| `kill_transaction` | Cancel one active transaction (confirm by repeating its sys_id) |
| `get_policy_status` | Whether write and execute are permitted, and why; always available |
| **Application Metadata** | |
| `insert_metadata_record` / `update_metadata_record` / `delete_metadata_record` | Write metadata through its form in a named application and set; verified |
| `add_table_column` / `remove_table_column` | Add or remove a column (working set required to add) |
| `get_choice_list` / `set_choice` / `remove_choice` | Read and change a column's choices |
| `get_form_layout` / `set_form_layout` | Read and replace a form section's layout |
| `get_list_layout` / `set_list_layout` | Read and replace a list's columns |
| **Access Controls** | |
| `list_acls` | List ACLs of a table, name or application, with their roles |
| `get_acl` | Read one ACL: roles, condition, script |
| `get_role_elevation` | Roles the user may elevate to (security_admin); optionally prove elevation |
| `create_acl` | Create an ACL in an application's update set (elevates itself) |
| `update_acl` | Change an ACL's fields, or (de)activate it |
| `delete_acl` | Delete an ACL and its role rows (confirm required) |
| `add_acl_role` / `remove_acl_role` | Add or remove one role of an ACL |
| **Application Scope** | |
| `get_current_scope` | Get the current application scope |
| `set_current_scope` | Change the active application scope |
| `list_scoped_apps` | List scoped applications on the instance |
| **App Management** | |
| `get_app_details` | Get application details (version, status, dependencies) |
| `validate_app_install` | Validate app install requirements |
| `search_store_apps` | Search the ServiceNow Store |
| `list_company_apps` | List company-internal applications |
| `install_store_app` | Install a store application |
| `update_store_app` | Update an installed store application |
| `install_from_app_repo` | Install from company app repository |
| `publish_to_app_repo` | Publish to company app repository |
| **Service Catalog** | |
| `list_catalog_items` | List catalog items with text search and filtering |
| `get_catalog_item` | Get catalog item details with variables |
| `list_catalog_categories` | List catalog categories |
| `get_catalog_category` | Get category details |
| `list_catalog_item_variables` | List variables (form fields) for a catalog item |
| `submit_catalog_request` | Submit a catalog request (order now) |
| **Knowledge Management** | |
| `list_knowledge_bases` | List knowledge bases |
| `get_knowledge_base` | Get KB details with article/category counts |
| `list_kb_categories` | List KB categories |
| `create_kb_category` | Create a KB category |
| `list_kb_articles` | List article summaries with filtering |
| `get_kb_article` | Get full article content |
| `create_kb_article` | Create a new article (always a draft) |
| `update_kb_article` | Update an existing article |
| `publish_kb_article` | Publish a draft through the base's publish flow; may end in review, not published |
| `change_kb_article_state` | Retire, republish, recall or check out an article |
| **CMDB** | |
| `get_cmdb_relationships` | Get direct CI relationships (upstream/downstream) |
| `traverse_cmdb_graph` | BFS traversal of CMDB relationship graph |
| **Health & Monitoring** | |
| `check_instance_health` | Consolidated health check (version, cluster, stuck jobs, semaphores) |
| **Workflows** | |
| `create_workflow` | Create a complete workflow from specification |
| **XML Records** | |
| `export_record_xml` | Export a record as ServiceNow unload XML |
| `import_records_xml` | Import XML records into an instance |

---

## ServiceNow Platform Concepts

Understanding these concepts is essential for constructing correct tool parameters.

### Encoded Query Syntax

Most query tools accept an `query` parameter using ServiceNow's encoded query syntax. This is the same format used in list view URL parameters.

**Operators:**

| Operator | Meaning | Example |
|----------|---------|---------|
| `=` | Equals | `active=true` |
| `!=` | Not equals | `state!=7` |
| `LIKE` | Contains | `short_descriptionLIKEnetwork` |
| `STARTSWITH` | Starts with | `numberSTARTSWITHINC` |
| `ENDSWITH` | Ends with | `nameENDSWITHUtils` |
| `>` | Greater than | `priority>2` |
| `<` | Less than | `priority<3` |
| `>=` | Greater or equal | `sys_created_on>=2024-01-01` |
| `<=` | Less or equal | `reassignment_count<=2` |
| `IN` | In list | `stateIN1,2,3` |
| `NOT IN` | Not in list | `stateNOT IN6,7` |
| `ISEMPTY` | Is empty/null | `assigned_toISEMPTY` |
| `ISNOTEMPTY` | Is not empty | `assigned_toISNOTEMPTY` |
| `INSTANCEOF` | Table hierarchy | `sys_class_nameINSTANCEOFtask` |

**Combining conditions:**

| Separator | Meaning | Example |
|-----------|---------|---------|
| `^` | AND | `active=true^priority=1` |
| `^OR` | OR | `priority=1^ORpriority=2` |
| `^NQ` | New query (UNION) | `active=true^NQstate=6` |

**Ordering:**

| Syntax | Meaning |
|--------|---------|
| `ORDERBY<field>` | Ascending sort |
| `ORDERBYDESC<field>` | Descending sort |

**Examples:**
```
# Active P1 incidents assigned to someone
active=true^priority=1^assigned_toISNOTEMPTY

# Incidents created this year, ordered newest first
sys_created_on>=2024-01-01^ORDERBYDESCsys_created_on

# Open or in-progress, not priority 5
stateIN1,2^priority!=5

# Records in a specific scope
sys_scopeSTARTSWITHx_acme_
```

### GlideSystem API (for `execute_script`)

The `execute_script` tool runs JavaScript on the instance via Scripts - Background. You have full access to the GlideSystem API. Output is captured from `gs.print()` calls.

**Key classes and functions:**

```javascript
// GlideRecord — query and manipulate records
var gr = new GlideRecord('incident');
gr.addQuery('active', true);
gr.addQuery('priority', '1');
gr.setLimit(10);
gr.orderByDesc('sys_created_on');
gr.query();
while (gr.next()) {
    gs.print(gr.number + ': ' + gr.short_description);
}

// GlideRecord — create a record
var gr = new GlideRecord('incident');
gr.initialize();
gr.short_description = 'New incident from script';
gr.priority = 3;
gr.category = 'software';
var sys_id = gr.insert();
gs.print('Created: ' + sys_id);

// GlideRecord — update a record
var gr = new GlideRecord('incident');
if (gr.get('number', 'INC0010042')) {
    gr.priority = 1;
    gr.update();
    gs.print('Updated ' + gr.number);
}

// GlideAggregate — efficient counting and aggregation
var ga = new GlideAggregate('incident');
ga.addQuery('active', true);
ga.addAggregate('COUNT');
ga.query();
if (ga.next()) {
    gs.print('Active incidents: ' + ga.getAggregate('COUNT'));
}

// GlideAggregate — group by
var ga = new GlideAggregate('incident');
ga.addQuery('active', true);
ga.addAggregate('COUNT');
ga.groupBy('priority');
ga.orderByAggregate('COUNT', 'priority');
ga.query();
while (ga.next()) {
    gs.print('Priority ' + ga.priority + ': ' + ga.getAggregate('COUNT'));
}

// GlideDateTime — date/time operations
var gdt = new GlideDateTime();
gs.print('Now: ' + gdt.getDisplayValue());
gdt.addDaysUTC(-7);
gs.print('7 days ago: ' + gdt.getValue());

// gs utility functions
gs.print(gs.now());                          // Current date-time
gs.print(gs.getUserID());                    // Current user sys_id
gs.print(gs.getUserName());                  // Current username
gs.print(gs.hasRole('admin'));               // Role check
gs.print(gs.getProperty('glide.servlet.uri')); // System property
gs.print(gs.tableExists('incident'));        // Table existence check

// GlideRecord — encoded query (same syntax as query tools)
var gr = new GlideRecord('incident');
gr.addEncodedQuery('active=true^priority=1^assigned_toISNOTEMPTY');
gr.query();
gs.print('Matching records: ' + gr.getRowCount());

// GlideElement — field operations
var gr = new GlideRecord('incident');
gr.addQuery('active', true);
gr.setLimit(1);
gr.query();
if (gr.next()) {
    gs.print('Display value: ' + gr.priority.getDisplayValue());
    gs.print('Reference: ' + gr.assigned_to.getRefRecord().getDisplayValue());
    gs.print('Is empty: ' + gr.work_notes.nil());
}

// GlideSysAttachment — working with attachments
var sa = new GlideSysAttachment();
var content = sa.getContent('sys_attachment', attachment_sys_id);

// Scoped script execution — use the scope parameter
// execute_script with scope: "x_acme_my_app" runs in that app's context
```

**Parameter substitution** — The `execute_script` tool supports a `params` object. Reference params in your script with `{key}`:

```javascript
// Tool call: execute_script({ script: "...", params: { table: "incident", field: "priority", value: "1" } })
var gr = new GlideRecord('{table}');
gr.addQuery('{field}', '{value}');
gr.query();
gs.print('Count: ' + gr.getRowCount());
```

### Table Hierarchy

ServiceNow uses single-table inheritance. Key relationships:

```
task
├── incident
├── change_request
│   ├── change_request_imac
│   └── std_change_proposal
├── problem
├── sc_request
├── sc_req_item
├── sc_task
├── kb_submission
└── sn_si_incident (Security Incident)

cmdb
└── cmdb_ci
    ├── cmdb_ci_computer
    │   ├── cmdb_ci_server
    │   └── cmdb_ci_pc_hardware
    ├── cmdb_ci_service
    │   └── cmdb_ci_service_auto
    ├── cmdb_ci_appl
    └── cmdb_ci_database

sys_metadata
├── sys_script (Business Rules)
├── sys_script_include (Script Includes)
├── sys_ui_script (UI Scripts)
├── sys_ui_action (UI Actions)
├── sys_script_client (Client Scripts)
├── sys_ui_page (UI Pages)
└── sys_ui_policy (UI Policies)
```

Use `INSTANCEOF` in encoded queries to query across a hierarchy: `sys_class_nameINSTANCEOFtask` finds all tasks including incidents, changes, etc.

### Common Tables

| Table | Label | Description |
|-------|-------|-------------|
| `incident` | Incident | IT incidents |
| `change_request` | Change Request | Change management |
| `problem` | Problem | Problem management |
| `sc_request` | Request | Service catalog requests |
| `sc_req_item` | Request Item | Individual catalog items ordered |
| `sc_task` | Catalog Task | Tasks spawned from catalog requests |
| `kb_knowledge` | Knowledge | Knowledge articles |
| `kb_knowledge_base` | Knowledge Base | Knowledge base containers |
| `cmdb_ci` | Configuration Item | CMDB base CI table |
| `sys_user` | User | User records |
| `sys_user_group` | Group | User groups |
| `sys_script_include` | Script Include | Reusable server-side scripts |
| `sys_script` | Business Rule | Table-triggered server-side logic |
| `sys_ui_script` | UI Script | Client-side script libraries |
| `sys_ui_policy` | UI Policy | Dynamic form behavior |
| `sys_choice` | Choice | Choice list values |
| `sys_db_object` | Table | Table definitions |
| `sys_dictionary` | Dictionary Entry | Field/column definitions |
| `sys_properties` | System Property | Configuration properties |
| `syslog` | System Log | Application and debug logs |
| `sys_update_set` | Update Set | Change tracking containers |
| `sys_app` | Application | Scoped applications |
| `sc_cat_item` | Catalog Item | Service catalog items |
| `sc_category` | Category | Catalog categories |
| `sys_flow_context` | Flow Context | Flow execution records |

### Application Scopes

ServiceNow applications run in scopes that control access and namespacing:

- **Global scope** (`global`): Default scope, can access everything
- **Scoped apps** (`x_<vendor>_<app>`): Isolated namespace with controlled cross-scope access
- The `execute_script` tool has a `scope` parameter (default: `"global"`)
- Use `get_current_scope` / `set_current_scope` to manage the session scope
- Scope affects which tables and records scripts can access

### Update Sets

Update sets track configuration changes for migration between instances:

- All customizations are captured in the current update set
- Use `create_update_set` (with `application`) → `set_current_update_set` before making changes, and note the previous working set it reports
- Use `inspect_update_set` to review what was captured, then `complete_update_set` with that count
- Put the user's working set back with `restore_update_set`
- Ship a Complete set with `export_update_set`; do not use `clone_update_set` for backups or promotion (it drops columns)

### Application Metadata

- Prefer the metadata tools to `execute_script`, `batch_*` or `push_script` for script includes, business rules, UI
  actions, properties, columns, choices and layouts. They write through the record's form in the application and update set
  you name, and verify the capture. Scripts and the Table API capture into the user's current set, often the wrong one.
- Column adds and layout saves need the update set to be the working set: `set_current_update_set` first, then
  `restore_update_set` afterwards.
- Read before replacing a layout (`get_form_layout`, `get_list_layout`): the save takes the whole new list.

### Access Controls (ACLs)

- One ACL secures one operation on one object (`incident`, `incident.number`, `incident.*`, a UI page, ...).
  A record needs a passing table ACL and a passing field ACL.
- Roles on one ACL are alternatives; the roles, condition and script are all required. Deny-Unless ACLs
  (`decision_type: "deny"`) are checked first and grant nothing alone.
- The platform puts `snc_internal` on an ACL with no role, and back when the last role is removed:
  beside another role it lets every internal user pass. `create_acl` with `roles` removes it.
- Changing an ACL needs the elevated `security_admin` role. The ACL write tools elevate their own
  session (cached apart, so no other tool runs elevated) and write into the `update_set` you name.
- Every ACL write is a security change: tell the user who gains or loses access and get their go-ahead.
- Roles shown as `<sys_id> (hidden)` are ones the session cannot read (security_admin until elevated,
  nobody and maint always). Never remove a role you cannot name.

---

## Tool Reference

### Data Querying

#### `query_table`

Query any ServiceNow table. Returns records matching specified criteria.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias for the target instance |
| `table` | string | yes | — | Table name to query |
| `query` | string | no | — | Encoded query string for filtering |
| `fields` | string | no | all | Comma-separated field names to return |
| `limit` | number | no | `20` | Maximum records (max 1000) |
| `display_value` | boolean | no | `false` | Return display values for reference/choice fields |

**Examples:**
```
# Active P1 incidents, showing key fields
query_table(table: "incident", query: "active=true^priority=1", fields: "number,short_description,state,assigned_to", display_value: true)

# Recent changes ordered by creation date
query_table(table: "change_request", query: "ORDERBYDESCsys_created_on", limit: 5)

# Users in a specific group
query_table(table: "sys_user_grmember", query: "group.name=Network", fields: "user.name,user.email")
```

#### `count_records`

Count records on a table. Uses the Stats API for efficient server-side counting — much faster than querying all records.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `table` | string | yes | — | Table name |
| `query` | string | no | — | Encoded query to filter |

```
count_records(table: "incident", query: "active=true^priority=1")
```

#### `aggregate_query`

Run aggregate functions (COUNT, AVG, MIN, MAX, SUM) on a table without grouping.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `table` | string | yes | — | Table name |
| `query` | string | no | — | Encoded query to filter |
| `count` | boolean | no | — | Include COUNT |
| `avg_fields` | string[] | no | — | Fields for AVG |
| `min_fields` | string[] | no | — | Fields for MIN |
| `max_fields` | string[] | no | — | Fields for MAX |
| `sum_fields` | string[] | no | — | Fields for SUM |

```
aggregate_query(table: "incident", query: "active=true", count: true, avg_fields: ["reassignment_count"])
```

#### `aggregate_grouped`

Grouped aggregate queries — ideal for breakdowns and dashboards.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `table` | string | yes | — | Table name |
| `group_by` | string[] | yes | — | Fields to group by |
| `query` | string | no | — | Encoded query to filter |
| `count` | boolean | no | — | Include COUNT per group |
| `avg_fields` | string[] | no | — | Fields for AVG per group |
| `min_fields` | string[] | no | — | Fields for MIN per group |
| `max_fields` | string[] | no | — | Fields for MAX per group |
| `sum_fields` | string[] | no | — | Fields for SUM per group |
| `having` | string | no | — | HAVING clause (e.g., `"count>10"`) |
| `display_value` | string | no | — | Display value handling |

```
# Incident count by priority
aggregate_grouped(table: "incident", group_by: ["priority"], count: true, query: "active=true")

# Multi-group with having filter
aggregate_grouped(table: "incident", group_by: ["priority", "state"], count: true, having: "count>5")
```

#### `query_syslog`

Query the system log. Results ordered newest-first.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `query` | string | no | — | Encoded query for filtering |
| `level` | string | no | — | Filter by level: `error`, `warning`, `info`, `debug` |
| `source` | string | no | — | Filter by log source |
| `limit` | number | no | `50` | Maximum entries (max 500) |
| `table` | string | no | `syslog` | `syslog` or `syslog_app_scope` |

```
query_syslog(level: "error", limit: 20)
query_syslog(query: "messageLIKEACL", source: "security")
```

---

### Schema & Discovery

#### `lookup_table`

Search for tables by name or label. Queries `sys_db_object`.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `search_term` | string | yes | — | Table name or label to search for |
| `limit` | number | no | `25` | Maximum results (max 100) |

```
lookup_table(search_term: "incident")
lookup_table(search_term: "cmdb_ci")
```

#### `lookup_columns`

List or search columns on a table. Queries `sys_dictionary`.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `table` | string | yes | — | Table name |
| `search_term` | string | no | — | Filter by element name or label |
| `limit` | number | no | `50` | Maximum columns (max 200) |

```
lookup_columns(table: "incident", search_term: "caller")
```

#### `discover_table_schema`

Full table schema including fields, types, references, and optionally choices, relationships, UI policies, and business rules.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `table` | string | yes | — | Table name |
| `include_choices` | boolean | no | — | Include choice values |
| `include_relationships` | boolean | no | — | Include relationship info |
| `include_ui_policies` | boolean | no | — | Include UI policies |
| `include_business_rules` | boolean | no | — | Include business rules |

```
discover_table_schema(table: "incident", include_choices: true, include_business_rules: true)
```

#### `explain_field`

Get detailed explanation of a specific field.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `table` | string | yes | — | Table name |
| `field` | string | yes | — | Field element name |

```
explain_field(table: "incident", field: "state")
```

#### `list_instance_tables`

List tables with optional filtering.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `name_prefix` | string | no | — | Filter by name prefix |
| `scope` | string | no | — | Filter by application scope |
| `extendable_only` | boolean | no | — | Only extendable tables |
| `query` | string | no | — | Encoded query |
| `limit` | number | no | `50` | Max tables (max 500) |
| `offset` | number | no | — | Pagination offset |

#### `list_plugins`

List platform plugins.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `name_prefix` | string | no | — | Filter by name prefix |
| `active_only` | boolean | no | `true` | Only active plugins |
| `query` | string | no | — | Encoded query |
| `limit` | number | no | `50` | Max plugins (max 500) |

---

### Script Execution

#### `execute_script`

Execute JavaScript on the instance via Scripts - Background. Full GlideSystem API access. See the [GlideSystem API](#glidesystem-api-for-execute_script) section for scripting patterns.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `script` | string | yes | — | JavaScript code to execute |
| `scope` | string | no | `"global"` | Application scope |
| `params` | object | no | — | Key-value pairs for `{key}` substitution |
| `record_for_rollback` | boolean | no | `false` | Record what the script changes so the run can be undone |
| `timeout_seconds` | number | no | none | Cancel the script on the instance after this long |

> **Warning**: This executes code directly on the instance. Prefer read-only operations unless modification is explicitly intended.

For a script that changes records, set `record_for_rollback: true` and keep the execution id from the result. To undo it, call `rollback_script_execution` without `confirm`, show the user what would be reverted and on which instance, and pass the `confirm` value it returned when they agree. `execute_script` is not retried after a connection error: the script may have run, so check before running it again. If a result says a script may still be running, do not run it again.

```
# Count active incidents
execute_script(script: "var gr = new GlideRecord('incident'); gr.addQuery('active', true); gr.query(); gs.print('Count: ' + gr.getRowCount());")

# With parameter substitution
execute_script(
  script: "var gr = new GlideRecord('{table}'); gr.addQuery('active', true); gr.query(); gs.print(gr.getRowCount());",
  params: { table: "incident" }
)

# In a specific scope
execute_script(script: "gs.print(gs.getCurrentScopeName());", scope: "x_acme_my_app")
```

---

### Code & Scripts

#### `code_search`

Search for code across the instance using the Code Search API.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `term` | string | yes | — | Search term |
| `search_group` | string | no | — | Search group NAME to scope the search |
| `table` | string | no | — | Specific table to search within |
| `current_app` | string | no | — | Application scope to limit results |
| `search_all_scopes` | boolean | no | — | Search across all scopes |
| `limit` | number | no | — | Max results |

```
code_search(term: "getRowCount")
code_search(term: "IncidentUtils", table: "sys_script_include")
```

#### `pull_script` / `push_script`

Pull scripts from instance to local files, or push local scripts to instance.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `instance` | string | no | Auth alias |
| `script_name` | string | yes | Name of the script record |
| `script_type` | string | yes | Type: `sys_script_include`, `sys_script`, `sys_ui_script`, `sys_ui_action`, `sys_script_client` |
| `file_path` | string | yes | Local file path |

```
pull_script(script_name: "IncidentUtils", script_type: "sys_script_include", file_path: "./scripts/IncidentUtils.js")
push_script(script_name: "IncidentUtils", script_type: "sys_script_include", file_path: "./scripts/IncidentUtils.js")
```

---

### ATF Testing

#### `find_atf_tests`

Search for ATF tests.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `search_term` | string | no | — | Search in name and description |
| `category` | string | no | — | Filter by category |
| `active` | boolean | no | `true` | Filter by active status |
| `limit` | number | no | `25` | Max tests (max 100) |

#### `run_atf_test`

Execute a single ATF test. Waits for completion and returns result.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `instance` | string | no | Auth alias |
| `test_sys_id` | string | yes | Sys_id of the test |

#### `run_atf_test_suite`

Execute a test suite. Identify by name or sys_id.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `instance` | string | no | Auth alias |
| `suite_name` | string | exclusive | Suite name |
| `suite_sys_id` | string | exclusive | Suite sys_id |
| `browser_name` | string | no | Browser for UI tests |
| `browser_version` | string | no | Browser version |
| `os_name` | string | no | OS for UI tests |
| `os_version` | string | no | OS version |

---

### Flow Designer

#### `execute_flow` / `execute_subflow` / `execute_action`

Execute published flows, subflows, or actions. In foreground mode (default), blocks until completion. In background mode, returns a context ID for polling.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `scoped_name` | string | yes | — | Scoped name (e.g., `"global.my_flow"`) |
| `inputs` | object | no | — | Input name-value pairs |
| `mode` | string | no | `"foreground"` | `"foreground"` or `"background"` |
| `timeout` | number | no | — | Timeout in ms (foreground only) |
| `quick` | boolean | no | — | Skip execution detail records |
| `scope` | string | no | — | Scope context |

> Flows with approval/wait steps **must** use background mode.

```
execute_flow(scoped_name: "global.my_flow", inputs: { record: "INC0010042" })
execute_flow(scoped_name: "global.approval_flow", mode: "background")
```

#### `test_flow`

Test a flow without requiring it to be published. Same API as the "Test" button in Flow Designer.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `instance` | string | no | Auth alias |
| `flow_id` | string | yes | Flow sys_id or scoped name |
| `output_map` | object | yes | Maps trigger output variable names to test values |
| `scope` | string | no | Scope sys_id |

```
test_flow(flow_id: "abc123", output_map: { record: "INC0010042" })
```

#### `copy_flow`

Copy an existing flow into a target scoped application. Best-practice first step for modifying any flow.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `instance` | string | no | Auth alias |
| `source_flow_id` | string | yes | Source flow sys_id or scoped name |
| `name` | string | yes | Display name for the copy |
| `target_scope` | string | yes | Scope sys_id of target application |

#### Diagnostic Tools

| Tool | Parameter | Returns |
|------|-----------|---------|
| `get_flow_context_status` | `context_id` | Quick state: COMPLETE, ERROR, IN_PROGRESS, WAITING, QUEUED, CANCELLED |
| `get_flow_execution_details` | `context_id` | Per-action breakdown: inputs, outputs, timing, state |
| `get_flow_logs` | `context_id`, `limit`, `order_direction` | Execution log entries |
| `get_flow_outputs` | `context_id` | Flow-level output values |
| `get_flow_error` | `context_id` | Error message from failed execution |
| `cancel_flow` | `context_id`, `reason` | Cancel running/paused execution |

---

### Task Management

#### `find_task`

Find a task by its number (e.g., INC0010001, CHG0030002).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `instance` | string | no | Auth alias |
| `table` | string | yes | Table name (e.g., `incident`, `change_request`) |
| `number` | string | yes | Task number |

#### `add_task_comment`

Add a comment or work note to any task-based record.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `table` | string | yes | — | Table name |
| `record_sys_id` | string | yes | — | Record sys_id |
| `comment` | string | yes | — | Comment text |
| `is_work_note` | boolean | no | `false` | If true, adds internal work note |

#### `assign_task`

Assign a task to a user and optionally a group.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `instance` | string | no | Auth alias |
| `table` | string | yes | Table name |
| `record_sys_id` | string | yes | Record sys_id |
| `assigned_to` | string | yes | User sys_id or user_name |
| `assignment_group` | string | no | Group sys_id |

#### `resolve_incident` / `close_incident`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `instance` | string | no | Auth alias |
| `sys_id` | string | yes | Incident sys_id |
| `resolution_notes` / `close_notes` | string | yes | Notes |
| `close_code` | string | no | Close code |

#### `approve_change`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `instance` | string | no | Auth alias |
| `sys_id` | string | yes | Change request sys_id |
| `comments` | string | no | Approval comments |

---

### Batch & Bulk Operations

#### `batch_create_records`

Create multiple records with cross-references. Operations execute sequentially, supporting variable references via saveAs/substitution.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `operations` | array | yes | — | List of `{ table, data, saveAs? }` |
| `transaction` | boolean | no | `true` | Stop on first error |

```
batch_create_records(operations: [
  { table: "sys_user_group", data: { name: "My Team" }, saveAs: "group1" },
  { table: "incident", data: { short_description: "Test", assignment_group: "${group1}" } }
])
```

#### `batch_update_records`

Update multiple records across tables.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `updates` | array | yes | — | List of `{ table, sysId, data }` |
| `stop_on_error` | boolean | no | `false` | Stop on first error |

#### `query_update_records` / `query_delete_records`

Find records matching a query and update/delete them. **Dry-run by default** — set `confirm: true` to execute.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `table` | string | yes | — | Table name |
| `query` | string | yes | — | Encoded query |
| `data` | object | yes (update only) | — | Fields to set |
| `confirm` | boolean | no | `false` | `true` to execute, `false` for dry-run |
| `limit` | number | no | `200` | Max records |
| `preview_cascade` | boolean | no (delete only) | `false` | In a dry run, also show what the delete takes with it |

> **Safety**: Always run with `confirm: false` first to preview affected records, then set `confirm: true`.

```
# Preview (dry run)
query_update_records(table: "incident", query: "active=true^priority=5", data: { priority: "4" }, confirm: false)

# Execute
query_update_records(table: "incident", query: "active=true^priority=5", data: { priority: "4" }, confirm: true)
```

---

### Update Set Promotion and Upgrades

`instance` is always the instance that is changed: the target.

`load_update_set_xml` (or `retrieve_update_set`) → `preview_update_set` → `decide_preview_problem` for each problem → `commit_update_sets` → `compare_update_sets`

- A commit applies everything the sets hold, scripts included, and overwrites what the target has. Without `confirm` the tool returns what it would apply and on which instance. Show the user that, and pass `confirm` only when they agree.
- Each preview problem, and each skipped update, is the user's decision. Never decide them to get a set committed.
- A large preview or commit can outlast the call. It then says OUTCOME UNKNOWN and carries on: look at `list_retrieved_update_sets`, and do not call it again to find out.
- `load_update_set_xml` reads only `.xml` files, inside `NEX_EXPORT_DIR` when the server sets one.
- `decide_skipped_update` with `revert` overwrites a customization, is captured in the current update set, and can be undone with `rollback_script_execution`.

### Record Recovery

All take `instance`, `table` (the record's own class: `incident`, not `task`) and `sys_id`.

| Tool | Other parameters | Notes |
|------|------------------|-------|
| `find_record_references` | `where`: `data` or `configuration`; `scripts`; `limit` | Up to 45 seconds. `PARTIAL`: tell the user that something was not searched |
| `list_deleted_records` | `deleted_by`, `since`, `limit`; `table` optional, no `sys_id` | An empty list proves nothing |
| `restore_deleted_record` | `with_related`, `confirm` | Changes records. `with_related` only when the delete recorded its cascade |
| `list_record_versions` | `compare`: a version number; `limit` | Version 1 is the newest |
| `revert_record_version` | `version`, `confirm` | Captured in the current update set; `rollback_script_execution` undoes it |
| `get_record_history` | `field`, `since`, `limit`, `journal` | `journal: true` returns comments and work notes |

`restore_deleted_record` and `revert_record_version` return a plan with a `confirm` value. Show the user the plan and pass the value back only when they agree. If an outcome is unknown, look at the record; do not call the tool again to find out.

### Attachments

#### `list_attachments`

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `table` | string | yes | — | Table name |
| `record_sys_id` | string | yes | — | Record sys_id |
| `limit` | number | no | `50` | Max attachments (max 200) |

#### `get_attachment_info`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `instance` | string | no | Auth alias |
| `sys_id` | string | yes | Attachment sys_id |

#### `upload_attachment`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `instance` | string | no | Auth alias |
| `table` | string | yes | Table name |
| `record_sys_id` | string | yes | Record sys_id |
| `file_name` | string | yes | File name with extension |
| `content_type` | string | yes | MIME type |
| `content_base64` | string | yes | Base64-encoded file content |

---

### Update Sets

| Tool | Key Parameters | Description |
|------|---------------|-------------|
| `get_current_update_set` | `instance` | Get active update set |
| `list_update_sets` | `query`, `limit` | List with filtering |
| `create_update_set` | `name`, `application` (required), `description` | Create in an application; duplicate-checked |
| `set_current_update_set` | `sys_id` | Make it the working set; reports the previous one |
| `restore_update_set` | `application`, `update_set` | Put the previous working set back |
| `complete_update_set` | `sys_id`, `expected_captures` | Complete after checking the count |
| `move_update_set_capture` | `capture`, `source_set`, `target_set`, `reason` | Verified single-capture move |
| `export_update_set` | `sys_id`, `output`, `replace`, `include_incomplete` | XML file, mode 0600 |
| `inspect_update_set` | `sys_id` | List components grouped by type |
| `clone_update_set` | `source_sys_id`, `new_name` | Clone with all records |
| `move_update_set_records` | `target_update_set_id`, `record_sys_ids` or `source_update_set` | Move records between sets |

---

### Application Metadata

| Tool | Key Parameters | Description |
|------|---------------|-------------|
| `insert_metadata_record` | `table`, `fields`, `scope`/`scope_id`, `update_set` | Insert through the form; verified with its capture |
| `update_metadata_record` | `table`, `sys_id`, `fields`, target | Change fields |
| `delete_metadata_record` | `table`, `sys_id`, `confirm_table`, `confirm_sys_id`, target | Delete (platform Delete) |
| `add_table_column` / `remove_table_column` | `table`, `column`, `label`, `type` / `confirm` | Column add needs the working set |
| `get_choice_list` / `set_choice` / `remove_choice` | `table`, `column`, `value` | Choice lists |
| `get_form_layout` / `set_form_layout` | `section`, `elements` | Whole-section replace; needs the working set |
| `get_list_layout` / `set_list_layout` | `table`, `view`, `columns` | Whole-list replace; needs the working set |

Code (scripts, server conditions, Jelly, `javascript:`) also needs `execute`.

---

### Access Controls

| Tool | Key Parameters | Description |
|------|---------------|-------------|
| `list_acls` | `table`, `name`, `scope`/`scope_id`, `operation`, `type`, `active`, `elevate` | List with roles (needs one of table, name, scope) |
| `get_acl` | `sys_id`, `elevate` | One ACL with roles, condition, script; JSON included |
| `get_role_elevation` | `elevate` (boolean) | Elevatable roles; with `elevate`, elevates a session to security_admin and proves it |
| `create_acl` | `scope`/`scope_id`, `update_set`, `operation`, `type`, `table`, `field`, `name`, `roles`, `condition`, `script`, `admin_overrides`, `decision_type`, `active` | Create; staged inactive until its roles are verified |
| `update_acl` | `sys_id`, target, `active`, `condition`, `script`, `admin_overrides`, `decision_type`, `description`, `operation` | Change fields |
| `delete_acl` | `sys_id`, `confirm` (= `sys_id`), target | Delete with its role rows |
| `add_acl_role` / `remove_acl_role` | `sys_id`, `role`, target | One role |

Target on every write: `scope` (scope name or `"global"`) or `scope_id`, and `update_set` (required: an
In progress set of that application, e.g. from `create_update_set`). For an installed Store application,
also `acknowledge_upgrade_skip`, only after the user's review.

---

### Application Scope

| Tool | Key Parameters | Description |
|------|---------------|-------------|
| `get_current_scope` | `instance` | Get current scope |
| `set_current_scope` | `app_sys_id` | Change scope (validates and records previous) |
| `list_scoped_apps` | `query`, `limit` | List scoped applications |
| `lookup_app` | `search_term`, `type` (`all`/`app`/`plugin`) | Search apps and plugins |

---

### App Management

| Tool | Key Parameters | Description |
|------|---------------|-------------|
| `get_app_details` | `app_id` | Version, status, dependencies |
| `validate_app_install` | `packages` | Validate install requirements |
| `search_store_apps` | `tab_context`, `search_key` | Browse/search the Store |
| `list_company_apps` | `scope`, `installed_only` | Company-internal apps |
| `install_store_app` | `app_id`, `version` | Install from Store |
| `update_store_app` | `app_id`, `version` | Update installed app |
| `install_from_app_repo` | `scope`, `sys_id`, `version` | Install from company repo |
| `publish_to_app_repo` | `scope`, `sys_id`, `version` | Publish to company repo |

---

### Service Catalog

| Tool | Key Parameters | Description |
|------|---------------|-------------|
| `list_catalog_items` | `text_search`, `category_sys_id`, `active` | Browse catalog items |
| `get_catalog_item` | `sys_id`, `include_variables` | Item details with form fields |
| `list_catalog_categories` | `parent_sys_id`, `catalog_sys_id` | Browse categories |
| `get_catalog_category` | `sys_id` | Category details with item count |
| `list_catalog_item_variables` | `catalog_item_sys_id` | Form fields for a catalog item |
| `submit_catalog_request` | `catalog_item_sys_id`, `quantity`, `variables` | Place an order |

```
# Browse catalog → select item → submit request
list_catalog_items(text_search: "laptop")
get_catalog_item(sys_id: "<item-id>", include_variables: true)
submit_catalog_request(catalog_item_sys_id: "<item-id>", variables: { requested_for: "<user-id>", justification: "New hire" })
```

---

### Knowledge Management

| Tool | Key Parameters | Description |
|------|---------------|-------------|
| `list_knowledge_bases` | `query`, `active` | List knowledge bases |
| `get_knowledge_base` | `sys_id` | KB details with counts |
| `list_kb_categories` | `knowledge_base_sys_id`, `parent_category` | List categories |
| `create_kb_category` | `label`, `knowledge_base_sys_id` | Create category |
| `list_kb_articles` | `knowledge_base_sys_id`, `workflow_state`, `text_search` | List articles |
| `get_kb_article` | `sys_id` | Full article content |
| `create_kb_article` | `short_description`, `knowledge_base_sys_id`, `text` | Create (always a draft) |
| `update_kb_article` | `sys_id`, field updates | Update article (not its state) |
| `publish_kb_article` | `sys_id`, `preview` | Run the base's publish flow. Where approval is required the article is in review afterwards, NOT published: say so |
| `change_kb_article_state` | `action` (retire, republish, recall, checkout), `article`, `replacement`, `preview` | Change the state through the base's own flows |

---

### CMDB

#### `get_cmdb_relationships`

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `ci_sys_id` | string | yes | — | Configuration Item sys_id |
| `direction` | string | no | `"both"` | `"upstream"`, `"downstream"`, `"both"` |
| `relation_type` | string | no | — | Filter by relationship type |
| `limit` | number | no | `100` | Max relationships (max 1000) |

#### `traverse_cmdb_graph`

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `ci_sys_id` | string | yes | — | Root CI sys_id |
| `direction` | string | no | `"both"` | Traversal direction |
| `max_depth` | number | no | `2` | Max depth (1-5) |
| `relation_type` | string | no | — | Filter to specific relationship type |
| `max_nodes` | number | no | `200` | Max nodes to visit (max 1000) |

---

### Health & Monitoring

#### `check_instance_health`

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `include_version` | boolean | no | `true` | Version/build info |
| `include_cluster` | boolean | no | `true` | Cluster node status |
| `include_stuck_jobs` | boolean | no | `true` | Stuck scheduled jobs |
| `include_semaphores` | boolean | no | `true` | Active semaphore count |
| `include_operational_counts` | boolean | no | `true` | Operational counts |

---

### Workflows

#### `create_workflow`

Create a complete workflow from a single specification.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instance` | string | no | env var | Auth alias |
| `name` | string | yes | — | Workflow name |
| `table` | string | yes | — | Target table |
| `description` | string | no | — | Description |
| `activities` | array | yes | — | Activity definitions |
| `transitions` | array | no | — | Transitions between activities |
| `publish` | boolean | no | `false` | Publish after creation |
| `start_activity` | string | no | — | Start activity (required when publishing) |

---

### XML Records

| Tool | Key Parameters | Description |
|------|---------------|-------------|
| `export_record_xml` | `table`, `sys_id` | Export as ServiceNow unload XML |
| `import_records_xml` | `xml_content`, `target_table` | Import XML into instance |

---

## Workflow Guides

### 1. Flow Development Lifecycle

The complete develop-test-diagnose-iterate cycle:

```
Step 1: Copy an existing flow to customize
→ copy_flow(source_flow_id: "global.change__standard", name: "My Custom Flow", target_scope: "<scope-id>")
  Returns: newFlowSysId

Step 2: Test the flow (doesn't require publishing)
→ test_flow(flow_id: "<flow-id>", output_map: { record: "INC0010042" })
  Returns: contextId

Step 3: Inspect what each action did
→ get_flow_execution_details(context_id: "<ctx>")

Step 4: Check execution logs for errors/debug info
→ get_flow_logs(context_id: "<ctx>")

Step 5: If issues found, modify the flow and go back to Step 2

Step 6: When ready, publish for production use
```

### 2. Flow Diagnostics Decision Tree

After executing a flow, use this guide to diagnose:

| I need to know... | Tool | What it returns |
|-------------------|------|-----------------|
| Did it succeed or fail? | `get_flow_context_status` | Quick state: COMPLETE, ERROR, IN_PROGRESS, etc. |
| What did each action do? | `get_flow_execution_details` | Per-action breakdown: inputs, outputs, timing, state |
| Why did it fail? | `get_flow_execution_details` then `get_flow_logs` | Details: which action failed. Logs: error messages |
| What were the outputs? | `get_flow_outputs` | Flow-level output values |
| What error message? | `get_flow_error` | Quick error lookup |
| Step-by-step debug trail | `get_flow_logs` with `order_direction: "asc"` | Chronological log entries |
| Most recent error only | `get_flow_logs` with `limit: 5, order_direction: "desc"` | Latest entries first |

**Typical diagnostic sequence:**
```
1. Quick check
→ get_flow_context_status(context_id: "<ctx>")

If ERROR:
→ get_flow_execution_details(context_id: "<ctx>")   // See which action failed
→ get_flow_logs(context_id: "<ctx>")                 // See error details

If COMPLETE:
→ get_flow_execution_details(context_id: "<ctx>")   // Verify all actions succeeded
→ get_flow_outputs(context_id: "<ctx>")              // Check output values
```

### 3. Query & Investigate

Explore a table's structure and data:

```
Step 1: Discover table schema
→ discover_table_schema(table: "incident", include_choices: true)

Step 2: Find specific columns
→ lookup_columns(table: "incident", search_term: "caller")

Step 3: Query records
→ query_table(table: "incident", query: "active=true^priority=1", fields: "number,short_description,state", limit: 10)

Step 4: Count records matching criteria
→ count_records(table: "incident", query: "active=true^priority=1")

Step 5: Group by field for breakdown
→ aggregate_grouped(table: "incident", group_by: ["priority"], count: true, query: "active=true")
```

### 4. Testing

#### ATF Tests
```
# Find tests
→ find_atf_tests(search_term: "Incident Management")

# Run a single test
→ run_atf_test(test_sys_id: "<test-id>")

# Run a test suite
→ run_atf_test_suite(suite_name: "Incident Management Tests")
```

#### Flow Testing
```
# Test → diagnose → iterate loop
→ test_flow(flow_id: "<flow-id>", output_map: { record: "INC0010042" })
→ get_flow_execution_details(context_id: "<ctx>")
→ get_flow_logs(context_id: "<ctx>")
```

### 5. Deployment

#### Update Sets
```
# Create a set in the application you are changing
→ create_update_set(name: "FEAT-1234 My Feature", application: "<sys_scope sys_id or global>")

# Make it the working set; keep the previous working set it reports
→ set_current_update_set(sys_id: "<us-id>")

# Make changes...

# Review what was captured, then complete with that count
→ inspect_update_set(sys_id: "<us-id>")
→ complete_update_set(sys_id: "<us-id>", expected_captures: <n>)

# Put the previous working set back
→ restore_update_set(application: "<previous.application>", update_set: "<previous.updateSet>")

# Ship it as XML (a file on this machine; the XML is never returned)
→ export_update_set(sys_id: "<us-id>", output: "/work/exports/feat-1234.xml")
```

#### Store Apps
```
# Search for available apps
→ search_store_apps(tab_context: "available_for_you", search_key: "vulnerability")

# Check for updates
→ search_store_apps(tab_context: "updates")

# Install an app
→ install_store_app(app_id: "<id>", version: "4.2.0")

# Update an installed app
→ update_store_app(app_id: "<id>", version: "16.0.0")
```

#### Company App Repository
```
# List available company apps
→ list_company_apps()

# Install from company repo
→ install_from_app_repo(scope: "x_acme_my_app", sys_id: "<id>", version: "1.2.0")
```

### 6. Script Development

```
Step 1: Pull a script from the instance
→ pull_script(script_name: "IncidentUtils", script_type: "sys_script_include", file_path: "./scripts/IncidentUtils.js")

Step 2: Edit locally with your IDE

Step 3: Push back to instance
→ push_script(script_name: "IncidentUtils", script_type: "sys_script_include", file_path: "./scripts/IncidentUtils.js")

Step 4: Test with execute_script
→ execute_script(script: "var iu = new IncidentUtils(); gs.print(iu.someMethod());")
```

### 7. Diagnostics

```
# Full health check
→ check_instance_health()

# Query syslog for recent errors
→ query_syslog(level: "error", limit: 20)

# Search code for patterns
→ code_search(term: "getRowCount")
```

### 8. Task Management

```
# Find a task
→ find_task(table: "incident", number: "INC0010042")

# Assign it
→ assign_task(table: "incident", record_sys_id: "<id>", assigned_to: "admin", assignment_group: "<group-id>")

# Add a comment
→ add_task_comment(table: "incident", record_sys_id: "<id>", comment: "Investigating the reported issue")

# Add a work note (internal only)
→ add_task_comment(table: "incident", record_sys_id: "<id>", comment: "Root cause: DNS misconfiguration", is_work_note: true)

# Resolve
→ resolve_incident(sys_id: "<id>", resolution_notes: "Fixed DNS configuration. Service restored.")

# Close
→ close_incident(sys_id: "<id>", close_notes: "Confirmed with caller. No recurrence.")

# Approve a change
→ approve_change(sys_id: "<id>", comments: "Reviewed and approved.")
```

### 9. Knowledge Base Management

```
# Find or create a knowledge base
→ list_knowledge_bases(active: true)

# Create a category
→ create_kb_category(label: "Networking", knowledge_base_sys_id: "<kb-id>")

# Create an article
→ create_kb_article(short_description: "VPN Troubleshooting Guide", knowledge_base_sys_id: "<kb-id>", category_sys_id: "<cat-id>", text: "<p>Steps to troubleshoot VPN...</p>")

# Publish when ready (where the base requires approval it goes to review instead; the result says which)
→ publish_kb_article(sys_id: "<article-id>")
```

### 10. Service Catalog

```
# Browse catalog
→ list_catalog_items(text_search: "laptop")

# Get item details with variables
→ get_catalog_item(sys_id: "<item-id>", include_variables: true)

# Submit a request
→ submit_catalog_request(catalog_item_sys_id: "<item-id>", variables: { requested_for: "<user-id>", justification: "New hire equipment" })
```

### 11. CMDB Exploration

```
# Find a CI's relationships
→ get_cmdb_relationships(ci_sys_id: "<ci-id>", direction: "downstream")

# Traverse the dependency graph
→ traverse_cmdb_graph(ci_sys_id: "<ci-id>", direction: "upstream", max_depth: 3)
```

---

## Decision Guide

### "I want to..."

| Goal | Tool | Key Parameters |
|------|------|----------------|
| Query any table | `query_table` | `table`, `query`, `fields`, `limit`, `display_value` |
| Count records | `count_records` | `table`, `query` |
| Get statistics (AVG, SUM, etc.) | `aggregate_query` | `table`, `avg_fields`, `sum_fields`, `count` |
| Group records by field | `aggregate_grouped` | `table`, `group_by`, `count`, `having` |
| Discover table structure | `discover_table_schema` | `table`, `include_choices`, `include_business_rules` |
| Explain a field | `explain_field` | `table`, `field` |
| Find a table | `lookup_table` | `search_term` |
| Find an application | `lookup_app` | `search_term`, `type` |
| Run a script | `execute_script` | `script`, `scope`, `params`, `record_for_rollback`, `timeout_seconds` |
| Test a flow (draft) | `test_flow` | `flow_id`, `output_map` |
| Run a published flow | `execute_flow` | `scoped_name`, `inputs`, `mode` |
| Check flow result | `get_flow_execution_details` | `context_id` |
| See flow errors | `get_flow_error` or `get_flow_logs` | `context_id` |
| Copy a flow | `copy_flow` | `source_flow_id`, `name`, `target_scope` |
| Run ATF tests | `run_atf_test` or `run_atf_test_suite` | `test_sys_id` or `suite_name` |
| Search code | `code_search` | `term`, `search_group` |
| Install a store app | `install_store_app` | `app_id`, `version` |
| Install from company repo | `install_from_app_repo` | `scope`, `sys_id` |
| Bulk update safely | `query_update_records` | `table`, `query`, `data`, `confirm` |
| Bulk delete safely | `query_delete_records` | `table`, `query`, `confirm` |
| Create update set | `create_update_set` | `name`, `application` |
| Add or change a script include, rule or property | `insert_metadata_record` / `update_metadata_record` | `table`, `fields`, `scope`, `update_set` |
| Add a column | `add_table_column` | `table`, `column`, `label`, `type`, `scope`, `update_set` |
| Change a form or list layout | `set_current_update_set`, then `get_form_layout` → `set_form_layout` / `get_list_layout` → `set_list_layout` | `section` / `table` |
| See who an ACL lets in | `list_acls` / `get_acl` | `table` or `sys_id` |
| Change an ACL (security change) | `create_acl` / `update_acl` / `add_acl_role` | `scope`, `update_set` |
| Check role elevation | `get_role_elevation` | `elevate: true` |
| Export a record | `export_record_xml` | `table`, `sys_id` |
| Pull a script | `pull_script` | `script_name`, `script_type`, `file_path` |
| Push a script | `push_script` | `script_name`, `script_type`, `file_path` |
| Check instance health | `check_instance_health` | |
| Check system logs | `query_syslog` | `level`, `source`, `limit` |
| Add a task comment | `add_task_comment` | `table`, `record_sys_id`, `comment`, `is_work_note` |
| Resolve an incident | `resolve_incident` | `sys_id`, `resolution_notes` |
| Approve a change | `approve_change` | `sys_id`, `comments` |
| Submit catalog request | `submit_catalog_request` | `catalog_item_sys_id`, `variables` |
| Create KB article | `create_kb_article` | `short_description`, `knowledge_base_sys_id`, `text` |
| Explore CMDB dependencies | `traverse_cmdb_graph` | `ci_sys_id`, `direction`, `max_depth` |

---

## Safety Rules

1. **`query_update_records` and `query_delete_records` are dry-run by default.** Always run with `confirm: false` first to preview affected records, then set `confirm: true` to execute.
2. **`execute_script` runs code directly on the instance.** Prefer read-only operations unless modification is explicitly intended. Review scripts before execution.
3. **Always verify the target instance.** Double-check the `instance` parameter when working with production instances.
4. **Use update sets for configuration changes.** Create and set an update set before making customizations so changes can be tracked and migrated.
5. **Script scope matters.** The `scope` parameter in `execute_script` controls which application context the script runs in, affecting table and API access.
6. **ACL changes are security changes.** Before `create_acl`, `update_acl`, `delete_acl`, `add_acl_role` or `remove_acl_role`, tell the user who gains or loses access and get their go-ahead. Never write `sys_security_acl` or `sys_security_acl_role` with batch, bulk, XML import or `execute_script`: those skip elevation, verification and the update-set target.

---

## Common Errors and Resolution

| Error | Cause | Resolution |
|-------|-------|------------|
| `No instance specified` | No `instance` parameter and no `SN_AUTH_ALIAS` env var | Pass `instance` or set `SN_AUTH_ALIAS` |
| `No credentials found for auth alias "xxx"` | Alias not configured | Check `get_auth_status`, then run `nex-mcp-auth add <instance> --alias xxx` or `nex-mcp-auth import --from now-sdk` |
| `ECONNREFUSED` | Instance unreachable | Check instance URL and network connectivity |
| `401 Unauthorized` | Invalid or expired credentials | Sign in again: `nex-mcp-auth add <instance> --alias <alias>` |
| `ACL restriction` | Insufficient permissions | Ensure the authenticated user has required roles |
| `role elevation failed: not_elevatable` | The user may not elevate to security_admin | Report it; do not grant the role or switch credentials |
| `partially_applied` (ACL tools) | An ACL create or delete stopped part way | `get_acl` the named ACL and report; do not retry blindly |
| `Body not XML` | Stale session or bad response | Tool auto-retries; if persistent, check instance health |
