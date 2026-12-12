import { executableStatementRanges, type SqlTextRange } from "@/lib/sql/sqlStatementRanges";
import { queryResultNameFromPreamble, queryResultSourceLabel } from "@/lib/sql/queryResultSource";
import { analyzeQueryDisplayStructure, flattenSimpleDerivedTablesForDisplay } from "@/lib/sql/sqlAnalysis";
import type { DatabaseType, QueryResult } from "@/types/database";

export interface TestSheetColumnVisibilityMeta {
  name: string;
  is_nullable?: boolean;
  column_default?: string | null;
}

export interface ComputeDefaultHiddenColumnIndexesOptions {
  columns: readonly string[];
  hiddenColumnIndexes?: readonly number[];
  primaryKeyColumnIndexes: ReadonlySet<number>;
  referencedColumns?: readonly string[];
  ambiguousColumns?: readonly string[];
  hasSelectStar?: boolean;
  columnMetadata?: readonly TestSheetColumnVisibilityMeta[];
}

/**
 * Computes which columns in a decomposed Test Sheet table section should be
 * hidden by default: keeps primary keys, SQL-referenced columns, and NOT NULL
 * columns without a default value visible, hiding all other columns.
 */
export function computeDefaultHiddenColumnIndexes(options: ComputeDefaultHiddenColumnIndexesOptions): number[] {
  if (options.hasSelectStar || options.columns.length === 0) return [];

  const backendHidden = new Set(options.hiddenColumnIndexes ?? []);
  const visibleNamesLower = new Set<string>();
  for (const name of options.referencedColumns ?? []) {
    if (name) visibleNamesLower.add(name.toLowerCase());
  }
  for (const name of options.ambiguousColumns ?? []) {
    if (name) visibleNamesLower.add(name.toLowerCase());
  }

  const metaByNameLower = new Map<string, TestSheetColumnVisibilityMeta>();
  for (const meta of options.columnMetadata ?? []) {
    metaByNameLower.set(meta.name.toLowerCase(), meta);
  }

  const hidden: number[] = [];
  let visibleCount = 0;

  for (let idx = 0; idx < options.columns.length; idx += 1) {
    if (backendHidden.has(idx)) continue;
    const colName = options.columns[idx] ?? "";
    const colLower = colName.toLowerCase();
    const meta = metaByNameLower.get(colLower);
    const isPk = options.primaryKeyColumnIndexes.has(idx);
    const isReferenced = visibleNamesLower.has(colLower);
    const isRequiredWithoutDefault = Boolean(meta && meta.is_nullable === false && (meta.column_default === null || meta.column_default === undefined || meta.column_default === ""));

    if (isPk || isReferenced || isRequiredWithoutDefault) {
      visibleCount += 1;
    } else {
      hidden.push(idx);
    }
  }

  // Safety guard: never hide every non-backend-hidden column.
  return visibleCount > 0 ? hidden : [];
}

export interface TestSheetStatementItem {
  statementIndex: number;
  sql: string;
  from: number;
  to: number;
  title: string;
}

/**
 * Splits a SQL script into executable statements and derives human-friendly
 * section titles (table name or SQL preamble comment) for the Test Sheet view.
 */
export function extractTestSheetStatements(sql: string, databaseType?: DatabaseType): TestSheetStatementItem[] {
  const ranges: SqlTextRange[] = executableStatementRanges(sql, databaseType);
  return ranges
    .map((range, index) => ({
      statementIndex: index,
      sql: range.sql.trim(),
      from: range.from,
      to: range.to,
      title: deriveTestSheetStatementTitle(range.sql, index, databaseType),
    }))
    .filter((item) => item.sql.length > 0);
}

export function deriveTestSheetStatementTitle(sql: string, index: number, databaseType?: DatabaseType, result?: Pick<QueryResult, "sourceName" | "sourceLabel">): string {
  if (result?.sourceLabel?.trim()) return result.sourceLabel.trim();
  if (result?.sourceName?.trim()) return result.sourceName.trim();

  const preambleName = queryResultNameFromPreamble(sql);
  if (preambleName) return preambleName;

  try {
    const flattened = flattenSimpleDerivedTablesForDisplay(sql);
    const structure = analyzeQueryDisplayStructure(flattened);
    if (structure) {
      const sources = structure.analysis.sources?.length ? structure.analysis.sources : [{ schema: structure.analysis.schema, tableName: structure.analysis.tableName }];
      if (sources.length > 0 && sources[0]?.tableName) {
        const first = sources[0];
        return first.schema ? `${first.schema}.${first.tableName}` : first.tableName;
      }
    }
    const sourceLabel = queryResultSourceLabel(sql, { databaseType });
    if (sourceLabel) return sourceLabel;
  } catch {
    // Fall back to simple regex / statement index below.
  }

  const fromMatch = sql.match(/\bfrom\s+([`"[]?[\w.$]+[`"\]]?)/i);
  if (fromMatch?.[1]) {
    return fromMatch[1].replace(/[`"[\]]/g, "");
  }
  return `Query #${index + 1}`;
}
