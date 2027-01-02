/**
 * Tool name -> registration function.
 *
 * index.ts used to call all 86 registration functions directly, which meant the
 * only way to know which tools exist was to read 86 lines of imports. Nothing
 * could ask "which tools are there?" without registering them.
 *
 * This table makes the set addressable, so a package can name a subset and
 * something can register exactly that. It is the same shape as TOOL_ANNOTATIONS
 * in common/annotations.ts — deliberately, since they are keyed identically and
 * a test asserts they cover the same set. Two tables that must agree are worth
 * having only if something checks that they do.
 *
 * GENERATED-ISH: derived from src/tools/*.ts, but checked in and maintained by
 * hand. A new tool has to be added here or it cannot be registered at all —
 * which is the point, and is asserted by a test rather than left to memory.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  registerCheckImportRowsTool,
  registerGetImportSetTool,
  registerListImportRunsTool,
  registerListTransformMapsTool,
} from "./import-set.js";

import {
  registerAddTableColumnTool,
  registerDeleteMetadataRecordTool,
  registerGetChoiceListTool,
  registerGetFormLayoutTool,
  registerGetListLayoutTool,
  registerInsertMetadataRecordTool,
  registerRemoveChoiceTool,
  registerRemoveTableColumnTool,
  registerSetChoiceTool,
  registerSetFormLayoutTool,
  registerSetListLayoutTool,
  registerUpdateMetadataRecordTool,
} from "../tools/metadata.js";
import {
  registerConvertWorkflowTool,
  registerExportWorkflowTool,
  registerGetWorkflowTool,
  registerListWorkflowActivityTypesTool,
  registerListWorkflowsTool,
  registerOutlineWorkflowTool,
  registerValidateWorkflowTool,
} from "../tools/workflow-read.js";
import { registerRepairStoreAppTool } from "../tools/store-repair.js";
import { registerGetFlowDefinitionTool, registerSendFlowMessageTool } from "../tools/flow-design.js";
import {
  registerActivateFlowActionsTool,
  registerCheckFlowPublishReadinessTool,
  registerCopyFlowVerifiedTool,
  registerCreateFlowTool,
  registerDeleteFlowTool,
  registerExplainFlowRunTool,
  registerExportFlowTool,
  registerGetFlowEditLockStatusTool,
  registerGetFlowExecutionReportTool,
  registerGetFlowHealthTool,
  registerGetFlowSettingsTool,
  registerListFlowExecutionsTool,
  registerPlanFlowUpdateTool,
  registerPublishFlowTool,
  registerReleaseFlowEditLockTool,
  registerSetFlowSettingsTool,
  registerTestFlowWithRecordTool,
  registerTestSubflowTool,
  registerUpdateFlowTool,
} from "../tools/flow-authoring.js";
import {
  registerCreateFlowActionTool,
  registerDeleteFlowActionTool,
  registerGetFlowActionDefinitionTool,
  registerListFlowActionStepTypesTool,
  registerTestFlowActionTool,
  registerUpdateFlowActionTool,
  registerValidateFlowActionDefinitionTool,
} from "../tools/flow-action-design.js";
import { registerCreateBrowserSessionTool, registerDeleteBrowserSessionTool } from "../tools/browser-session.js";
import {
  registerDebugFlowBreakpointsTool,
  registerDebugFlowCancelTool,
  registerDebugFlowInspectTool,
  registerDebugFlowRunToTool,
  registerDebugFlowStartTool,
  registerDebugFlowStepTool,
  registerListFlowDebugSessionsTool,
} from "../tools/flow-debug.js";
import { registerKillTransactionTool, registerListTransactionsTool } from "../tools/transactions.js";
import {
  registerAddAclRoleTool,
  registerCreateAclTool,
  registerDeleteAclTool,
  registerGetAclTool,
  registerGetRoleElevationTool,
  registerListAclsTool,
  registerRemoveAclRoleTool,
  registerUpdateAclTool,
} from "../tools/acl.js";
import {
  registerCompleteUpdateSetTool,
  registerExportUpdateSetTool,
  registerMoveUpdateSetCaptureTool,
  registerRestoreUpdateSetTool,
} from "../tools/working-set.js";
import {
  registerAggregateGroupedTool,
  registerAggregateQueryTool,
  registerCountRecordsTool,
} from "../tools/aggregate.js";
import {
  registerGetAppDetailsTool,
  registerInstallFromAppRepoTool,
  registerInstallStoreAppTool,
  registerListCompanyAppsTool,
  registerPublishToAppRepoTool,
  registerSearchStoreAppsTool,
  registerUpdateStoreAppTool,
  registerValidateAppInstallTool,
} from "../tools/app-manager.js";
import {
  registerRunAtfTestSuiteTool,
  registerRunAtfTestTool,
} from "../tools/atf.js";
import {
  registerGetAttachmentInfoTool,
  registerListAttachmentsTool,
  registerUploadAttachmentTool,
} from "../tools/attachment.js";
import {
  registerBatchCreateRecordsTool,
  registerBatchUpdateRecordsTool,
} from "../tools/batch.js";
import { registerDiscoverTableBehaviorTool, registerGetBehaviorDetailsTool } from "../tools/behavior.js";
import { registerDescribeInstanceTool, registerDescribeTableTool } from "../tools/table.js";
import {
  registerGetCatalogCategoryTool,
  registerGetCatalogItemTool,
  registerListCatalogCategoriesTool,
  registerListCatalogItemVariablesTool,
  registerListCatalogItemsTool,
  registerSubmitCatalogRequestTool,
} from "../tools/catalog.js";
import {
  registerGetCmdbRelationshipsTool,
  registerTraverseCmdbGraphTool,
} from "../tools/cmdb.js";
import {
  registerAddCodeSearchTableTool,
  registerCodeSearchTool,
  registerListCodeSearchGroupsTool,
  registerListCodeSearchTablesTool,
} from "../tools/codesearch.js";
import {
  registerListInstanceTablesTool,
  registerListPluginsTool,
} from "../tools/discovery.js";
import {
  registerListDeletedRecordsTool,
  registerRestoreDeletedRecordTool,
  registerFindRecordReferencesTool,
  registerListRecordVersionsTool,
  registerRevertRecordVersionTool,
  registerGetRecordHistoryTool,
} from "../tools/record-recovery.js";
import {
  registerListRetrievedUpdateSetsTool,
  registerRetrieveUpdateSetTool,
  registerLoadUpdateSetXmlTool,
  registerPreviewUpdateSetTool,
  registerListPreviewProblemsTool,
  registerDecidePreviewProblemTool,
  registerCommitUpdateSetsTool,
  registerCompareUpdateSetsTool,
  registerRecaptureRecordTool,
} from "../tools/update-set-promotion.js";
import {
  registerListSkippedUpdatesTool,
  registerDecideSkippedUpdateTool,
  registerListCustomizationsTool,
} from "../tools/upgrade-review.js";
import {
  registerCheckAccessTool,
  registerRunAccessAnalysisTool,
  registerListAccessAnalysesTool,
  registerGetAccessAnalysisTool,
  registerSaveAccessAnalysisTool,
  registerListFieldAccessRulesTool,
  registerListUserRolesTool,
  registerListRoleHoldersTool,
  registerCheckUserSignInTool,
  registerCheckVisibilityTool,
  registerExplainFieldBehaviorTool,
  registerCheckWriteFieldsTool,
  registerChangeRoleTool,
  registerUnlockUserTool,
} from "../tools/access.js";
import {
  registerPreviewScriptRollbackTool,
  registerRollbackScriptExecutionTool,
  registerRunFixScriptTool,
} from "../tools/script-rollback.js";
import {
  registerExecuteScriptTool,
} from "../tools/execute-script.js";
import {
  registerFindAtfTestsTool,
} from "../tools/find-atf-tests.js";
import {
  registerCancelFlowTool,
  registerCopyFlowTool,
  registerExecuteActionTool,
  registerExecuteFlowTool,
  registerExecuteSubflowTool,
  registerGetFlowContextStatusTool,
  registerGetFlowErrorTool,
  registerGetFlowExecutionDetailsTool,
  registerGetFlowLogsTool,
  registerGetFlowOutputsTool,
  registerTestFlowTool,
} from "../tools/flow.js";
import {
  registerCheckInstanceHealthTool,
} from "../tools/health.js";
import {
  registerChangeKbArticleStateTool,
  registerCreateKbArticleTool,
  registerCreateKbCategoryTool,
  registerGetKbArticleTool,
  registerGetKnowledgeBaseTool,
  registerListKbArticlesTool,
  registerListKbCategoriesTool,
  registerListKnowledgeBasesTool,
  registerPublishKbArticleTool,
  registerUpdateKbArticleTool,
} from "../tools/knowledge.js";
import {
  registerLookupAppTool,
} from "../tools/lookup-app.js";
import {
  registerLookupColumnsTool,
} from "../tools/lookup-columns.js";
import {
  registerLookupTableTool,
} from "../tools/lookup-table.js";
import {
  registerQueryDeleteRecordsTool,
  registerQueryUpdateRecordsTool,
} from "../tools/query-batch.js";
import {
  registerQuerySyslogTool,
} from "../tools/query-syslog.js";
import {
  registerQueryTableTool,
} from "../tools/query-table.js";
import {
  registerExportRecordsTool,
} from "../tools/export-records.js";
import {
  registerDiscoverTableSchemaTool,
  registerExplainFieldTool,
  registerValidateCatalogTool,
} from "../tools/schema.js";
import {
  registerGetCurrentScopeTool,
  registerListScopedAppsTool,
  registerSetCurrentScopeTool,
} from "../tools/scope.js";
import {
  registerPullScriptTool,
  registerPushScriptTool,
} from "../tools/scriptsync.js";
import {
  registerAddTaskCommentTool,
  registerApproveChangeTool,
  registerAssignTaskTool,
  registerCloseIncidentTool,
  registerFindTaskTool,
  registerResolveIncidentTool,
} from "../tools/task.js";
import {
  registerCloneUpdateSetTool,
  registerCreateUpdateSetTool,
  registerGetCurrentUpdateSetTool,
  registerInspectUpdateSetTool,
  registerListUpdateSetsTool,
  registerMoveUpdateSetRecordsTool,
  registerSetCurrentUpdateSetTool,
} from "../tools/updateset.js";
import {
  registerCreateWorkflowTool,
} from "../tools/workflow.js";
import {
  registerExportRecordXmlTool,
  registerImportRecordsXmlTool,
} from "../tools/xml-record.js";

/** Registers exactly one tool on the server. */
export type ToolRegistrar = (server: McpServer) => void;

export const TOOL_REGISTRY: Record<string, ToolRegistrar> = {
  // ---- application metadata (forms, columns, choices, layouts)
  add_table_column: registerAddTableColumnTool,
  delete_metadata_record: registerDeleteMetadataRecordTool,
  get_choice_list: registerGetChoiceListTool,
  get_form_layout: registerGetFormLayoutTool,
  get_list_layout: registerGetListLayoutTool,
  insert_metadata_record: registerInsertMetadataRecordTool,
  remove_choice: registerRemoveChoiceTool,
  remove_table_column: registerRemoveTableColumnTool,
  set_choice: registerSetChoiceTool,
  set_form_layout: registerSetFormLayoutTool,
  set_list_layout: registerSetListLayoutTool,
  update_metadata_record: registerUpdateMetadataRecordTool,
  // ---- legacy workflows, read-only
  convert_workflow: registerConvertWorkflowTool,
  export_workflow: registerExportWorkflowTool,
  get_workflow: registerGetWorkflowTool,
  list_workflow_activity_types: registerListWorkflowActivityTypesTool,
  list_workflows: registerListWorkflowsTool,
  outline_workflow: registerOutlineWorkflowTool,
  validate_workflow: registerValidateWorkflowTool,
  // ---- store application repair
  repair_store_app: registerRepairStoreAppTool,
  // ---- flow design and messages
  get_flow_definition: registerGetFlowDefinitionTool,
  send_flow_message: registerSendFlowMessageTool,
  // ---- flow authoring and lifecycle
  activate_flow_actions: registerActivateFlowActionsTool,
  check_flow_publish_readiness: registerCheckFlowPublishReadinessTool,
  copy_flow_verified: registerCopyFlowVerifiedTool,
  create_flow: registerCreateFlowTool,
  delete_flow: registerDeleteFlowTool,
  explain_flow_run: registerExplainFlowRunTool,
  export_flow: registerExportFlowTool,
  get_flow_edit_lock_status: registerGetFlowEditLockStatusTool,
  get_flow_execution_report: registerGetFlowExecutionReportTool,
  get_flow_health: registerGetFlowHealthTool,
  get_flow_settings: registerGetFlowSettingsTool,
  list_flow_executions: registerListFlowExecutionsTool,
  plan_flow_update: registerPlanFlowUpdateTool,
  publish_flow: registerPublishFlowTool,
  release_flow_edit_lock: registerReleaseFlowEditLockTool,
  set_flow_settings: registerSetFlowSettingsTool,
  test_flow_with_record: registerTestFlowWithRecordTool,
  test_subflow: registerTestSubflowTool,
  update_flow: registerUpdateFlowTool,
  // ---- custom flow actions
  create_flow_action: registerCreateFlowActionTool,
  delete_flow_action: registerDeleteFlowActionTool,
  get_flow_action_definition: registerGetFlowActionDefinitionTool,
  list_flow_action_step_types: registerListFlowActionStepTypesTool,
  test_flow_action: registerTestFlowActionTool,
  update_flow_action: registerUpdateFlowActionTool,
  validate_flow_action_definition: registerValidateFlowActionDefinitionTool,
  // ---- browser sessions for Playwright
  create_browser_session: registerCreateBrowserSessionTool,
  delete_browser_session: registerDeleteBrowserSessionTool,
  // ---- flow debugger (Workflow Studio Test > Debug)
  debug_flow_breakpoints: registerDebugFlowBreakpointsTool,
  debug_flow_cancel: registerDebugFlowCancelTool,
  debug_flow_inspect: registerDebugFlowInspectTool,
  debug_flow_run_to: registerDebugFlowRunToTool,
  debug_flow_start: registerDebugFlowStartTool,
  debug_flow_step: registerDebugFlowStepTool,
  list_flow_debug_sessions: registerListFlowDebugSessionsTool,
  // ---- cluster transactions
  kill_transaction: registerKillTransactionTool,
  list_transactions: registerListTransactionsTool,
  // ---- access controls and role elevation
  add_acl_role: registerAddAclRoleTool,
  create_acl: registerCreateAclTool,
  delete_acl: registerDeleteAclTool,
  get_acl: registerGetAclTool,
  get_role_elevation: registerGetRoleElevationTool,
  list_acls: registerListAclsTool,
  remove_acl_role: registerRemoveAclRoleTool,
  update_acl: registerUpdateAclTool,
  // ---- aggregate
  aggregate_grouped: registerAggregateGroupedTool,
  aggregate_query: registerAggregateQueryTool,
  count_records: registerCountRecordsTool,
  // ---- app-manager
  get_app_details: registerGetAppDetailsTool,
  install_from_app_repo: registerInstallFromAppRepoTool,
  install_store_app: registerInstallStoreAppTool,
  list_company_apps: registerListCompanyAppsTool,
  publish_to_app_repo: registerPublishToAppRepoTool,
  search_store_apps: registerSearchStoreAppsTool,
  update_store_app: registerUpdateStoreAppTool,
  validate_app_install: registerValidateAppInstallTool,
  // ---- atf
  run_atf_test: registerRunAtfTestTool,
  run_atf_test_suite: registerRunAtfTestSuiteTool,
  // ---- attachment
  get_attachment_info: registerGetAttachmentInfoTool,
  list_attachments: registerListAttachmentsTool,
  upload_attachment: registerUploadAttachmentTool,
  // ---- batch
  batch_create_records: registerBatchCreateRecordsTool,
  batch_update_records: registerBatchUpdateRecordsTool,
  // ---- catalog
  get_catalog_category: registerGetCatalogCategoryTool,
  get_catalog_item: registerGetCatalogItemTool,
  list_catalog_categories: registerListCatalogCategoriesTool,
  list_catalog_item_variables: registerListCatalogItemVariablesTool,
  list_catalog_items: registerListCatalogItemsTool,
  submit_catalog_request: registerSubmitCatalogRequestTool,
  // ---- cmdb
  get_cmdb_relationships: registerGetCmdbRelationshipsTool,
  traverse_cmdb_graph: registerTraverseCmdbGraphTool,
  // ---- codesearch
  add_code_search_table: registerAddCodeSearchTableTool,
  code_search: registerCodeSearchTool,
  list_code_search_groups: registerListCodeSearchGroupsTool,
  list_code_search_tables: registerListCodeSearchTablesTool,
  discover_table_behavior: registerDiscoverTableBehaviorTool,
  get_behavior_details: registerGetBehaviorDetailsTool,
  // ---- discovery
  list_instance_tables: registerListInstanceTablesTool,
  list_plugins: registerListPluginsTool,
  // ---- execute-script
  execute_script: registerExecuteScriptTool,
  preview_script_rollback: registerPreviewScriptRollbackTool,
  rollback_script_execution: registerRollbackScriptExecutionTool,
  run_fix_script: registerRunFixScriptTool,
  // ---- record-recovery
  list_deleted_records: registerListDeletedRecordsTool,
  restore_deleted_record: registerRestoreDeletedRecordTool,
  find_record_references: registerFindRecordReferencesTool,
  list_record_versions: registerListRecordVersionsTool,
  revert_record_version: registerRevertRecordVersionTool,
  get_record_history: registerGetRecordHistoryTool,
  // ---- update-set-promotion
  list_retrieved_update_sets: registerListRetrievedUpdateSetsTool,
  retrieve_update_set: registerRetrieveUpdateSetTool,
  load_update_set_xml: registerLoadUpdateSetXmlTool,
  preview_update_set: registerPreviewUpdateSetTool,
  list_preview_problems: registerListPreviewProblemsTool,
  decide_preview_problem: registerDecidePreviewProblemTool,
  commit_update_sets: registerCommitUpdateSetsTool,
  compare_update_sets: registerCompareUpdateSetsTool,
  recapture_record: registerRecaptureRecordTool,
  // ---- upgrade-review
  list_skipped_updates: registerListSkippedUpdatesTool,
  decide_skipped_update: registerDecideSkippedUpdateTool,
  list_customizations: registerListCustomizationsTool,
  // ---- access
  check_access: registerCheckAccessTool,
  run_access_analysis: registerRunAccessAnalysisTool,
  list_access_analyses: registerListAccessAnalysesTool,
  get_access_analysis: registerGetAccessAnalysisTool,
  save_access_analysis: registerSaveAccessAnalysisTool,
  list_field_access_rules: registerListFieldAccessRulesTool,
  list_user_roles: registerListUserRolesTool,
  list_role_holders: registerListRoleHoldersTool,
  check_user_sign_in: registerCheckUserSignInTool,
  check_visibility: registerCheckVisibilityTool,
  explain_field_behavior: registerExplainFieldBehaviorTool,
  check_write_fields: registerCheckWriteFieldsTool,
  change_role: registerChangeRoleTool,
  unlock_user: registerUnlockUserTool,
  // ---- find-atf-tests
  find_atf_tests: registerFindAtfTestsTool,
  // ---- flow
  cancel_flow: registerCancelFlowTool,
  copy_flow: registerCopyFlowTool,
  execute_action: registerExecuteActionTool,
  execute_flow: registerExecuteFlowTool,
  execute_subflow: registerExecuteSubflowTool,
  get_flow_context_status: registerGetFlowContextStatusTool,
  get_flow_error: registerGetFlowErrorTool,
  get_flow_execution_details: registerGetFlowExecutionDetailsTool,
  get_flow_logs: registerGetFlowLogsTool,
  get_flow_outputs: registerGetFlowOutputsTool,
  test_flow: registerTestFlowTool,
  // ---- health
  check_instance_health: registerCheckInstanceHealthTool,
  // ---- knowledge
  change_kb_article_state: registerChangeKbArticleStateTool,
  create_kb_article: registerCreateKbArticleTool,
  create_kb_category: registerCreateKbCategoryTool,
  get_kb_article: registerGetKbArticleTool,
  get_knowledge_base: registerGetKnowledgeBaseTool,
  list_kb_articles: registerListKbArticlesTool,
  list_kb_categories: registerListKbCategoriesTool,
  list_knowledge_bases: registerListKnowledgeBasesTool,
  publish_kb_article: registerPublishKbArticleTool,
  update_kb_article: registerUpdateKbArticleTool,
  // ---- lookup-app
  lookup_app: registerLookupAppTool,
  // ---- lookup-columns
  lookup_columns: registerLookupColumnsTool,
  // ---- lookup-table
  lookup_table: registerLookupTableTool,
  // ---- query-batch
  query_delete_records: registerQueryDeleteRecordsTool,
  query_update_records: registerQueryUpdateRecordsTool,
  // ---- query-syslog
  query_syslog: registerQuerySyslogTool,
  // ---- query-table
  query_table: registerQueryTableTool,
  export_records: registerExportRecordsTool,
  // ---- table: start here
  describe_instance: registerDescribeInstanceTool,
  describe_table: registerDescribeTableTool,
  // ---- schema
  discover_table_schema: registerDiscoverTableSchemaTool,
  explain_field: registerExplainFieldTool,
  validate_catalog: registerValidateCatalogTool,
  // ---- scope
  get_current_scope: registerGetCurrentScopeTool,
  list_scoped_apps: registerListScopedAppsTool,
  set_current_scope: registerSetCurrentScopeTool,
  // ---- scriptsync
  pull_script: registerPullScriptTool,
  push_script: registerPushScriptTool,
  // ---- task
  add_task_comment: registerAddTaskCommentTool,
  approve_change: registerApproveChangeTool,
  assign_task: registerAssignTaskTool,
  close_incident: registerCloseIncidentTool,
  find_task: registerFindTaskTool,
  resolve_incident: registerResolveIncidentTool,
  // ---- updateset
  clone_update_set: registerCloneUpdateSetTool,
  create_update_set: registerCreateUpdateSetTool,
  complete_update_set: registerCompleteUpdateSetTool,
  export_update_set: registerExportUpdateSetTool,
  move_update_set_capture: registerMoveUpdateSetCaptureTool,
  restore_update_set: registerRestoreUpdateSetTool,
  get_current_update_set: registerGetCurrentUpdateSetTool,
  inspect_update_set: registerInspectUpdateSetTool,
  list_update_sets: registerListUpdateSetsTool,
  move_update_set_records: registerMoveUpdateSetRecordsTool,
  set_current_update_set: registerSetCurrentUpdateSetTool,
  // ---- import sets
  list_transform_maps: registerListTransformMapsTool,
  list_import_runs: registerListImportRunsTool,
  get_import_set: registerGetImportSetTool,
  check_import_rows: registerCheckImportRowsTool,
  // ---- workflow
  create_workflow: registerCreateWorkflowTool,
  // ---- xml-record
  export_record_xml: registerExportRecordXmlTool,
  import_records_xml: registerImportRecordsXmlTool,
};

/** Every tool name this server knows how to register. */
export function allToolNames(): string[] {
    return Object.keys(TOOL_REGISTRY);
}
