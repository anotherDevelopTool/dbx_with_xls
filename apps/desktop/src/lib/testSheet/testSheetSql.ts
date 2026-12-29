import { executableStatementRanges, type SqlTextRange } from "@/lib/sql/sqlStatementRanges";
import { queryResultNameFromPreamble, queryResultSourceLabel } from "@/lib/sql/queryResultSource";
import { analyzeQueryDisplayStructure, flattenSimpleDerivedTablesForDisplay } from "@/lib/sql/sqlAnalysis";
import { isSearchEngineDatabaseType, parseSearchEngineRequest, splitSearchEngineRestStatements } from "@/lib/testSheet/testSheetSearchEngine";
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
  if (isSearchEngineDatabaseType(databaseType)) {
    const restBlocks = splitSearchEngineRestStatements(sql);
    if (restBlocks && restBlocks.length > 0) {
      return restBlocks.map((block, index) => ({
        statementIndex: index,
        sql: block.sql,
        from: block.from,
        to: block.to,
        title: block.title,
      }));
    }
  }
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

  if (isSearchEngineDatabaseType(databaseType)) {
    const parsed = parseSearchEngineRequest(sql);
    if (parsed.indexName) return parsed.indexName;
  }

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

/**
 * Strips SQL comments and string literals so lightweight keyword/table checks
 * never trigger false positives on comment text or quoted values.
 */
function stripSqlCommentsAndLiterals(sql: string): string {
  let out = "";
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql[i];
    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i + 2);
      if (nl === -1) break;
      out += " ";
      i = nl + 1;
      continue;
    }
    if (ch === "#") {
      const nl = sql.indexOf("\n", i + 1);
      if (nl === -1) break;
      out += " ";
      i = nl + 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) break;
      out += " ";
      i = end + 2;
      continue;
    }
    if (ch === "'") {
      out += " '' ";
      i++;
      while (i < len) {
        if (sql[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Returns true when a SQL statement is a compound / multi-table query (2+ tables,
 * JOIN, UNION/INTERSECT/EXCEPT, comma-join in FROM, or multi-table CTE/subquery),
 * and false for single-table SELECTs or non-SELECT statements.
 */
export function isCompoundMultiTableQuerySql(sql: string): boolean {
  const cleaned = stripSqlCommentsAndLiterals(sql).trim();
  if (!cleaned) return false;
  const head = cleaned.replace(/^\(+\s*/, "");
  if (!/^(?:SELECT|WITH)\b/i.test(head)) return false;

  // Fast paths: explicit JOIN or set operations (UNION / INTERSECT / EXCEPT)
  if (/\bJOIN\b/i.test(cleaned)) return true;
  if (/\b(?:UNION|INTERSECT|EXCEPT)\b/i.test(cleaned)) return true;

  // Collect CTE names declared in a leading WITH clause so they are not counted as physical tables
  const cteNames = new Set<string>();
  const cteRegex = /(?:^|\bWITH\s+(?:RECURSIVE\s+)?|,)\s*([`"[]?[A-Za-z_][\w$]*[`"\]]?)\s*(?:\([^)]*\))?\s+AS\s*\(/gi;
  if (/^WITH\b/i.test(head)) {
    let m: RegExpExecArray | null;
    while ((m = cteRegex.exec(cleaned)) !== null) {
      if (m[1]) cteNames.add(m[1].replace(/[`"[\]]/g, "").toLowerCase());
    }
  }

  // Scan FROM clauses: count real table references and detect comma-joins (FROM a, b)
  const tables = new Set<string>();
  let tableRefCount = 0;
  const fromRegex = /\bFROM\b/gi;
  let fromMatch: RegExpExecArray | null;
  while ((fromMatch = fromRegex.exec(cleaned)) !== null) {
    let pos = fromMatch.index + fromMatch[0].length;
    let depth = 0;
    let expectTable = true;
    while (pos < cleaned.length) {
      const rest = cleaned.slice(pos);
      const ws = rest.match(/^\s+/);
      if (ws) {
        pos += ws[0].length;
        continue;
      }
      const ch = cleaned[pos];
      if (ch === "(") {
        depth++;
        expectTable = false;
        pos++;
        continue;
      }
      if (ch === ")") {
        if (depth === 0) break;
        depth--;
        pos++;
        continue;
      }
      if (ch === ";") break;
      if (depth === 0) {
        if (/^(?:WHERE|GROUP|ORDER|HAVING|LIMIT|OFFSET|FETCH|FOR|INTO|UNION|INTERSECT|EXCEPT|WINDOW|QUALIFY|SET|VALUES|ON|USING)\b/i.test(rest)) {
          break;
        }
        if (ch === ",") {
          expectTable = true;
          pos++;
          continue;
        }
        if (expectTable) {
          const ident = rest.match(/^([`"[]?[A-Za-z_][\w$]*(?:[`"\]]?\s*\.\s*[`"[]?[A-Za-z_][\w$]*)*[`"\]]?)/);
          if (ident?.[1]) {
            const normalized = ident[1].replace(/[`"[\]\s]/g, "").toLowerCase();
            if (normalized && normalized !== "dual" && !cteNames.has(normalized)) {
              tables.add(normalized);
              tableRefCount++;
              if (tables.size >= 2 || tableRefCount >= 2) return true;
            }
            pos += ident[0].length;
            expectTable = false;
            continue;
          }
        }
      }
      // Advance to next token boundary
      const token = rest.match(/^[^\s(),;]+/);
      pos += token ? token[0].length : 1;
    }
  }

  return tables.size >= 2 || tableRefCount >= 2;
}
