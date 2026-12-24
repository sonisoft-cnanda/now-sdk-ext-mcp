/**
 * The server's instructions: what a client gives the model before it has read a single tool description.
 *
 * With 170 tools, many clients do not load the descriptions at all until the model searches for a tool, and these
 * lines are what it searches from. So they are a map from tasks to tool names, in the words a user would use, not
 * documentation. Rules:
 *   - at most MAX_CHARS: Claude Code cuts instructions at 2 KB, and what is cut is lost without a word;
 *   - only tools this session has (MCP_TOOL_PACKAGE filters them): a name that cannot be called is worse than none;
 *   - the most useful lines first.
 */
export const MAX_CHARS = 2000;

/** One line: the task, then the tools for it in the order to try them. `note` is said only when the line is. */
interface Line {
  task: string;
  tools: string[];
  note?: string;
}

const LINES: Line[] = [
  { task: "Where am I, and may I change things", tools: ["describe_instance"], note: "call it before any change" },
  { task: "Everything on a table (columns, rules, ACLs, form)", tools: ["describe_table"] },
  { task: "A table's name from its label", tools: ["lookup_table"] },
  { task: "One column, its choices", tools: ["explain_field", "lookup_columns"] },
  { task: "Records", tools: ["query_table", "count_records", "aggregate_grouped"] },
  { task: "All matching records, to a file", tools: ["export_records"] },
  { task: "A ticket", tools: ["find_task", "assign_task", "resolve_incident", "add_task_comment"] },
  { task: "Text in scripts", tools: ["code_search"] },
  { task: "What a script or rule does", tools: ["get_behavior_details"] },
  { task: "Which update set captures changes", tools: ["set_current_update_set", "create_update_set", "inspect_update_set"] },
  { task: "Change columns, choices, forms, lists", tools: ["add_table_column", "set_choice", "set_form_layout", "insert_metadata_record"] },
  { task: "Access controls", tools: ["list_acls", "create_acl"] },
  { task: "Flow Designer: read or change a flow", tools: ["get_flow_definition", "create_flow", "update_flow", "publish_flow"] },
  { task: "Run or test a flow", tools: ["test_flow_with_record", "test_flow", "execute_flow"] },
  { task: "Why a flow run failed (context id)", tools: ["get_flow_execution_report"] },
  { task: "A flow's runs; why it did not run for a record", tools: ["list_flow_executions", "explain_flow_run"] },
  { task: "Logs", tools: ["query_syslog"] },
  { task: "Move an update set to another instance", tools: ["retrieve_update_set", "load_update_set_xml", "preview_update_set", "commit_update_sets"] },
  { task: "After an upgrade", tools: ["list_skipped_updates"] },
  { task: "Undo: deleted record, changed customization, script run", tools: ["restore_deleted_record", "revert_record_version", "rollback_script_execution"] },
  { task: "What uses a record", tools: ["find_record_references"] },
  { task: "Tests", tools: ["find_atf_tests", "run_atf_test"] },
  { task: "Anything no other tool does", tools: ["execute_script"], note: "last resort" },
];

/** The instructions for a session with these tools. */
export function serverInstructions(tools: Iterable<string>): string {
  const have = new Set(tools);
  const lines = [
    "Tools for live ServiceNow instances. Pass `instance` (a stored alias) when the user names one; the default is used otherwise.",
    "",
    "Start from the task:",
  ];
  for (const { task, tools: wanted, note } of LINES) {
    const present = wanted.filter(name => have.has(name));
    if (present.length) lines.push(`- ${task}: ${present.join(", ")}${note ? ` (${note})` : ""}`);
  }
  lines.push(
    "",
    "Lists end with a \"More:\" line. It, not the number of rows, says whether more match and how to read them.",
    "If a tool you expect is missing or refused: list_tool_packages, get_policy_status, get_auth_status."
  );
  return lines.join("\n");
}
