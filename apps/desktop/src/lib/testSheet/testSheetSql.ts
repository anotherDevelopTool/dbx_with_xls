import { executableStatementRanges, type SqlTextRange } from "@/lib/sql/sqlStatementRanges";
import { queryResultNameFromPreamble, queryResultSourceLabel } from "@/lib/sql/queryResultSource";
import { analyzeQueryDisplayStructure, flattenSimpleDerivedTablesForDisplay } from "@/lib/sql/sqlAnalysis";
import type { DatabaseType, QueryResult } from "@/types/database";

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
