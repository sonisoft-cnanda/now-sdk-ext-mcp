import type { EffectiveColumn, EffectiveSchemaResult } from "@sonisoft/now-sdk-ext-core";

/** A column as the schema tools and resource return it: the keys they always had, plus where it comes from. */
export interface SchemaField {
  name: string;
  label: string;
  internalType: string;
  maxLength: number;
  mandatory: boolean;
  readOnly: boolean;
  referenceTable?: string;
  /** The stored default, as before. A dynamic default is in `default`. */
  defaultValue?: string;
  /** The table whose dictionary defines the column. */
  definedOn: string;
  inherited: boolean;
  default?: EffectiveColumn["default"];
  overriddenOn?: string;
  choices?: EffectiveColumn["choices"];
}

/** `table`, `label`, `superClass` and `fields` are as the schema tools always returned them. */
export interface SchemaDocument {
  table: string;
  label: string;
  /** The parent table's name. */
  superClass?: string;
  fields: SchemaField[];
  counts: EffectiveSchemaResult["counts"];
  status: EffectiveSchemaResult["status"];
  warnings: EffectiveSchemaResult["warnings"];
}

export function toField(column: EffectiveColumn): SchemaField {
  return {
    name: column.name,
    label: column.label,
    internalType: column.type,
    maxLength: column.maxLength ?? 0,
    mandatory: column.mandatory,
    readOnly: column.readOnly,
    ...(column.reference ? { referenceTable: column.reference } : {}),
    ...(column.default && !column.default.dynamic ? { defaultValue: column.default.value } : {}),
    definedOn: column.definedOn,
    inherited: column.inherited,
    ...(column.default ? { default: column.default } : {}),
    ...(column.overriddenOn ? { overriddenOn: column.overriddenOn } : {}),
    ...(column.choices ? { choices: column.choices } : {}),
  };
}

/** Core's effective schema in the shape the schema tools have always returned. */
export function toSchemaDocument(result: EffectiveSchemaResult): SchemaDocument {
  return {
    table: result.table.name,
    label: result.table.label || result.table.name,
    ...(result.ancestors[0] ? { superClass: result.ancestors[0].name } : {}),
    fields: result.columns.map(column => toField(column)),
    counts: result.counts,
    status: result.status,
    warnings: result.warnings,
  };
}

/** One line for a column: `state  State  integer  default 1 · choices: 1 New, 2 In Progress · from task`. */
export function fieldLine(field: SchemaField, table: string): string {
  const choices = field.choices;
  const values = choices?.values?.map(choice => `${choice.value} ${choice.label}`).join(", ");
  const notes = [
    field.referenceTable ? `-> ${field.referenceTable}` : "",
    field.mandatory ? "mandatory" : "",
    field.readOnly ? "read-only" : "",
    field.default ? (field.default.dynamic ? "default (computed)" : `default ${field.default.value}`) : "",
    field.overriddenOn ? `overridden on ${field.overriddenOn}` : "",
    choices ? `${choices.kind === "suggestion" ? "suggestions (any text allowed)" : "choices"}: ${values ?? `${choices.count}, use explain_field`}` : "",
    field.definedOn === table ? "" : `from ${field.definedOn}`,
  ].filter(Boolean);
  const type = field.internalType === "string" && field.maxLength ? `string(${field.maxLength})` : field.internalType;
  return `  ${field.name}  [${field.label}]  ${type}${notes.length ? `  ${notes.join(" · ")}` : ""}`;
}
