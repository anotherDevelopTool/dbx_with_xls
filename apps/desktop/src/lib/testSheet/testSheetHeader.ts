import { dataGridTypeVisualClass } from "@/lib/dataGrid/dataGridCellTextVisual";
import type { ColumnIndexKind } from "@/lib/dataGrid/dataGridColumnIndexIcon";
import { dataGridColumnCommentFor } from "@/lib/dataGrid/dataGridColumnLookup";
import { compactHeaderColumnType, formatMetadataColumnTypeLabel, resolveDataGridTypeVisualKind, resolveHeaderColumnType, shortHeaderTypeName } from "@/lib/dataGrid/dataGridColumnType";
import type { DataGridColumnInfo } from "@/lib/dataGrid/dataGridSql";
import { gaussdbMTypeDisplayName } from "@/lib/table/postgresDataTypeHelp";
import type { DatabaseType } from "@/types/database";
import type { TestSheetSection } from "@/types/testSheet";

export interface TestSheetResolvedColumnMeta {
  index: number;
  name: string;
  isPk: boolean;
  indexKind?: ColumnIndexKind;
  /** Compact declared type + length/precision (e.g. `varchar(50)`), formatted identically to DataGrid. */
  displayType: string;
  /** Unshortened/full declared type + length/precision for tooltip & type-aware sorting. */
  tooltipType?: string;
  /** Column comment / logical name (伦理名称). */
  comment?: string;
  nullability?: "nullable" | "required";
  sourceText?: string;
  typeClass: string;
}

function shortTypeName(typeName: string, databaseType?: DatabaseType, driverProfile?: string): string {
  if (databaseType === "gaussdb" && driverProfile?.toLowerCase() === "gaussdb-m") {
    return gaussdbMTypeDisplayName(typeName);
  }
  return shortHeaderTypeName(typeName);
}

type TestSheetColumnInfo = DataGridColumnInfo & {
  character_maximum_length?: number | null;
  numeric_precision?: number | null;
  numeric_scale?: number | null;
};

export function formatSectionColumnMetadataType(column: TestSheetColumnInfo, databaseType?: DatabaseType, driverProfile?: string): string {
  return formatMetadataColumnTypeLabel({
    dataType: shortTypeName(column.data_type, databaseType, driverProfile),
    characterMaximumLength: column.character_maximum_length,
    numericPrecision: column.numeric_precision,
    numericScale: column.numeric_scale,
  });
}

function lookupColumnInfo(columns: readonly DataGridColumnInfo[] | undefined, columnName: string, sourceName?: string): TestSheetColumnInfo | undefined {
  if (!columns?.length) return undefined;
  const targets = [sourceName, columnName].filter((v): v is string => Boolean(v?.trim()));
  for (const target of targets) {
    const exact = columns.find((col) => col.name === target);
    if (exact) return exact;
  }
  for (const target of targets) {
    const lower = target.toLowerCase();
    const ci = columns.find((col) => col.name.toLowerCase() === lower);
    if (ci) return ci;
  }
  return undefined;
}

export function resolveSectionColumnsMetadata(
  section: Pick<TestSheetSection, "columns" | "columnTypes" | "columnComments" | "columnTypeLabels" | "hiddenColumnIndexes" | "editability">,
  pkIndexes: ReadonlySet<number>,
  options?: {
    databaseType?: DatabaseType;
    driverProfile?: string;
  },
): TestSheetResolvedColumnMeta[] {
  const tableMeta = section.editability.tableMeta;
  const sourceColumns = section.editability.sourceColumns;
  const databaseType = options?.databaseType;
  const driverProfile = options?.driverProfile;

  const columnTypeMap = new Map<string, string>();
  const commentMap = new Map<string, string>();
  if (tableMeta?.columns) {
    for (const col of tableMeta.columns) {
      const formatted = formatSectionColumnMetadataType(col, databaseType, driverProfile);
      if (formatted) {
        columnTypeMap.set(col.name, formatted);
        const lowerName = col.name.toLowerCase();
        if (!columnTypeMap.has(lowerName)) columnTypeMap.set(lowerName, formatted);
      }
      if (col.comment) {
        commentMap.set(col.name, col.comment);
        const lowerName = col.name.toLowerCase();
        if (!commentMap.has(lowerName)) commentMap.set(lowerName, col.comment);
      }
    }
  }

  return section.columns.map((name, index) => {
    const sourceName = sourceColumns?.[index];
    const columnInfo = lookupColumnInfo(tableMeta?.columns, name, sourceName);
    const tableColumnType = columnTypeMap.get(sourceName ?? name) ?? columnTypeMap.get((sourceName ?? name).toLowerCase());
    const resolvedType = resolveHeaderColumnType({
      tableColumnType,
      displayColumnType: section.columnTypeLabels?.[index],
      resultColumnTypes: section.columnTypes,
      actualColIdx: index,
    });
    const displayType = resolvedType ? shortTypeName(compactHeaderColumnType(resolvedType), databaseType, driverProfile) : "";
    const tooltipType = tableColumnType ?? (section.columnTypeLabels?.[index] || displayType || undefined);

    const ordinalComments = section.columnComments;
    const comment = ordinalComments !== undefined ? ordinalComments[index]?.trim() || undefined : dataGridColumnCommentFor(commentMap, name, sourceName);

    const isPk = pkIndexes.has(index);
    const nullability = columnInfo ? (columnInfo.is_nullable ? "nullable" : "required") : undefined;
    const qualifiedTable = tableMeta?.tableName ? (tableMeta.schema ? `${tableMeta.schema}.${tableMeta.tableName}` : tableMeta.tableName) : undefined;
    const sourceColumnLabel = sourceName ?? columnInfo?.name;
    const sourceText = qualifiedTable && sourceColumnLabel ? `${qualifiedTable}.${sourceColumnLabel}` : undefined;

    return {
      index,
      name,
      isPk,
      indexKind: isPk ? "primary" : undefined,
      displayType,
      tooltipType,
      comment: comment || undefined,
      nullability,
      sourceText,
      typeClass: displayType ? dataGridTypeVisualClass(resolveDataGridTypeVisualKind(displayType, databaseType)) : "",
    };
  });
}
