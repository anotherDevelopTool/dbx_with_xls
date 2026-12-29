import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { ColumnInfo } from "@/types/database";
import type { TestSheetSection } from "@/types/testSheet";

export interface SalesforceSoqlAnalysis {
  sObject: string | null;
  selectItems: string[];
  hasGroupByOrAggregate: boolean;
  hasIdProjection: boolean;
  hasFieldsFunction: boolean;
  hasSubquery: boolean;
  existingLimit: number | null;
  existingOffset: number | null;
  cleanedSql: string;
}

export interface SalesforceColumnExtra {
  label?: string;
  updateable?: boolean;
  createable?: boolean;
  nillable?: boolean;
  relationshipName?: string;
  referenceTo?: string[];
  picklistValues?: Array<{ value: string; label?: string; active?: boolean }>;
}

export interface SalesforcePaginationBuildResult {
  sqlToExecute: string;
  useQueryLocator: boolean;
  effectiveLimit: number;
}

export function isSalesforceDatabaseType(dbType?: string | null): boolean {
  return (dbType ?? "").toLowerCase() === "salesforce";
}

/**
 * Strip leading block/line comments and trailing semicolons from a SOQL string.
 * Returns both the cleaned SOQL and whether a `queryAll` directive was present.
 */
export function stripSoqlLeadingDirectives(sql: string): { queryAll: boolean; sql: string } {
  let rest = sql.trim();
  let queryAll = false;
  while (rest.startsWith("/*") || rest.startsWith("--")) {
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/");
      if (end < 0) break;
      const body = rest.slice(2, end).trim().toLowerCase();
      if (body === "dbx:queryall" || body === "+ queryall") {
        queryAll = true;
      }
      rest = rest.slice(end + 2).trimStart();
    } else {
      const nl = rest.indexOf("\n");
      if (nl < 0) {
        rest = "";
        break;
      }
      rest = rest.slice(nl + 1).trimStart();
    }
  }
  rest = rest.replace(/;+\s*$/, "").trim();
  return { queryAll, sql: rest };
}

/**
 * Split a top-level comma-separated list while ignoring commas inside parentheses
 * (such as subqueries `(SELECT Id FROM Contacts)` or functions `FORMAT(Amount)`)
 * and single-quoted literals.
 */
function splitTopLevelCommas(segment: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inQuote = false;
  let start = 0;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (inQuote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "'") inQuote = false;
      continue;
    }
    if (ch === "'") {
      inQuote = true;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      const item = segment.slice(start, i).trim();
      if (item) parts.push(item);
      start = i + 1;
    }
  }
  const tail = segment.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Find the first top-level keyword (depth 0, outside single-quoted literals).
 */
function findTopLevelKeyword(sql: string, keyword: string, fromIndex = 0): number {
  const upper = sql.toUpperCase();
  const target = keyword.toUpperCase();
  const targetLen = target.length;
  let depth = 0;
  let inQuote = false;

  for (let i = fromIndex; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (inQuote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "'") inQuote = false;
      continue;
    }
    if (ch === "'") {
      inQuote = true;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && upper.startsWith(target, i)) {
      const beforeOk = i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1]!);
      const afterIdx = i + targetLen;
      const afterOk = afterIdx >= sql.length || !/[A-Za-z0-9_]/.test(sql[afterIdx]!);
      if (beforeOk && afterOk) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Lightweight SOQL parser for Test Sheet editability, pagination, and metadata
 * binding — handles SOQL-specific syntax (`FIELDS(ALL)`, `LAST_N_DAYS:7`,
 * `(SELECT ... FROM Contacts)`, dotted parent traversal) that trips generic
 * ANSI SQL parsers.
 */
export function analyzeSalesforceSoql(rawSql: string): SalesforceSoqlAnalysis {
  const { sql: cleanedSql } = stripSoqlLeadingDirectives(rawSql);
  const empty: SalesforceSoqlAnalysis = {
    sObject: null,
    selectItems: [],
    hasGroupByOrAggregate: false,
    hasIdProjection: false,
    hasFieldsFunction: false,
    hasSubquery: false,
    existingLimit: null,
    existingOffset: null,
    cleanedSql,
  };

  const selectIdx = findTopLevelKeyword(cleanedSql, "SELECT", 0);
  if (selectIdx !== 0) return empty;
  const fromIdx = findTopLevelKeyword(cleanedSql, "FROM", 6);
  if (fromIdx < 0) return empty;

  const selectClause = cleanedSql.slice(6, fromIdx).trim();
  const selectItems = splitTopLevelCommas(selectClause);

  const afterFrom = cleanedSql.slice(fromIdx + 4).trimStart();
  const objMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(afterFrom);
  const sObject = objMatch ? objMatch[1]! : null;

  const hasSubquery = selectItems.some((item) => item.trim().startsWith("("));
  const hasFieldsFunction = selectItems.some((item) => /^FIELDS\s*\(\s*(ALL|STANDARD|CUSTOM)\s*\)$/i.test(item.trim()));
  const hasIdProjection = selectItems.some((item) => /^Id$/i.test(item.trim()) || /^FIELDS\s*\(\s*(ALL|STANDARD)\s*\)$/i.test(item.trim()));

  const hasGroupBy = findTopLevelKeyword(cleanedSql, "GROUP", fromIdx) >= 0;
  const hasAggregateFn = selectItems.some((item) => /^(COUNT|COUNT_DISTINCT|SUM|AVG|MIN|MAX)\s*\(/i.test(item.trim()));
  const hasGroupByOrAggregate = hasGroupBy || hasAggregateFn;

  let existingLimit: number | null = null;
  const limitIdx = findTopLevelKeyword(cleanedSql, "LIMIT", fromIdx);
  if (limitIdx >= 0) {
    const m = /^LIMIT\s+(\d+)/i.exec(cleanedSql.slice(limitIdx));
    if (m) existingLimit = Number(m[1]);
  }

  let existingOffset: number | null = null;
  const offsetIdx = findTopLevelKeyword(cleanedSql, "OFFSET", fromIdx);
  if (offsetIdx >= 0) {
    const m = /^OFFSET\s+(\d+)/i.exec(cleanedSql.slice(offsetIdx));
    if (m) existingOffset = Number(m[1]);
  }

  return {
    sObject,
    selectItems,
    hasGroupByOrAggregate,
    hasIdProjection,
    hasFieldsFunction,
    hasSubquery,
    existingLimit,
    existingOffset,
    cleanedSql,
  };
}

/**
 * Injects `Id` into a single-object, non-aggregate SOQL query when missing so
 * Test Sheet can edit, diff, and link rows without expanding to `FIELDS(ALL)`.
 */
export function ensureSalesforceIdInSoql(rawSql: string): { sql: string; injectedId: boolean } {
  const analysis = analyzeSalesforceSoql(rawSql);
  if (!analysis.sObject || analysis.hasGroupByOrAggregate || analysis.hasIdProjection) {
    return { sql: analysis.cleanedSql || rawSql, injectedId: false };
  }
  const rest = analysis.cleanedSql.slice(6).trimStart();
  return {
    sql: `SELECT Id, ${rest}`,
    injectedId: true,
  };
}

/**
 * Builds a paginated SOQL query without wrapping in `SELECT COUNT(*)`.
 * - Respects Salesforce `FIELDS(*)` LIMIT <= 200 cap.
 * - Uses `LIMIT n OFFSET m` up to Salesforce's 2000 OFFSET limit.
 * - Signals `useQueryLocator: true` when offset > 2000.
 * - Prepends `/* dbx:queryAll *\/` when `options.queryAll` is enabled.
 */
export function buildSalesforcePaginatedSoql(rawSql: string, page: number, pageSize: number, options: { queryAll?: boolean } = {}): SalesforcePaginationBuildResult {
  const { queryAll: inlineQueryAll, sql: cleaned } = stripSoqlLeadingDirectives(rawSql);
  const analysis = analyzeSalesforceSoql(cleaned);
  const effectiveQueryAll = Boolean(options.queryAll || inlineQueryAll);
  const prefix = effectiveQueryAll ? "/* dbx:queryAll */ " : "";

  const safePage = Math.max(1, Math.floor(page));
  const maxPageSize = analysis.hasFieldsFunction ? Math.min(pageSize, 200) : Math.min(pageSize, 2000);
  const offset = (safePage - 1) * maxPageSize;

  if (offset > 2000) {
    return {
      sqlToExecute: `${prefix}${cleaned}`,
      useQueryLocator: true,
      effectiveLimit: maxPageSize,
    };
  }

  // Strip trailing LIMIT / OFFSET from top-level query if present so we can apply
  // the requested page window cleanly (while respecting an explicit smaller LIMIT on page 1).
  let base = cleaned;
  const fromIdx = findTopLevelKeyword(base, "FROM", 6);
  if (fromIdx >= 0) {
    const offsetIdx = findTopLevelKeyword(base, "OFFSET", fromIdx);
    const limitIdx = findTopLevelKeyword(base, "LIMIT", fromIdx);
    const cutIdx = limitIdx >= 0 && offsetIdx >= 0 ? Math.min(limitIdx, offsetIdx) : limitIdx >= 0 ? limitIdx : offsetIdx;
    if (cutIdx >= 0) {
      // Preserve any trailing clauses only if they aren't LIMIT/OFFSET (e.g. FOR VIEW)
      const tail = base.slice(cutIdx);
      const strippedTail = tail
        .replace(/\bLIMIT\s+\d+/i, "")
        .replace(/\bOFFSET\s+\d+/i, "")
        .trim();
      base = `${base.slice(0, cutIdx).trim()}${strippedTail ? ` ${strippedTail}` : ""}`;
    }
  }

  const effectiveLimit = safePage === 1 && analysis.existingLimit !== null && analysis.existingLimit > 0 ? Math.min(analysis.existingLimit, maxPageSize) : maxPageSize;

  const paginated = offset > 0 ? `${prefix}${base} LIMIT ${effectiveLimit} OFFSET ${offset}` : `${prefix}${base} LIMIT ${effectiveLimit}`;

  return {
    sqlToExecute: paginated,
    useQueryLocator: false,
    effectiveLimit,
  };
}

/**
 * Builds a lightweight `SystemModstamp` probe query for Salesforce DB Diff so
 * unchanged sObjects can skip re-fetching all columns.
 */
export function buildSalesforceModstampProbeSql(sObject: string, ids: string[], queryAll = false): string | null {
  const cleanObject = sObject.replace(/[^A-Za-z0-9_]/g, "");
  const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter((id) => /^[A-Za-z0-9]{15,18}$/.test(id)))].slice(0, 400);
  if (!cleanObject || uniqueIds.length === 0) return null;
  const inList = uniqueIds.map((id) => `'${id}'`).join(", ");
  const prefix = queryAll ? "/* dbx:queryAll */ " : "";
  return `${prefix}SELECT Id, SystemModstamp FROM ${cleanObject} WHERE Id IN (${inList})`;
}

export function parseSalesforceColumnExtra(extra?: string | null): SalesforceColumnExtra {
  if (!extra) return {};
  try {
    const parsed = JSON.parse(extra);
    if (parsed && typeof parsed === "object") {
      return parsed as SalesforceColumnExtra;
    }
  } catch {
    // ignore malformed extra
  }
  return {};
}

/**
 * Returns true if a Salesforce column cannot be written back on update
 * (primary `Id`, dotted parent-relationship columns like `Account.Name`,
 * or describe metadata marked `updateable: false`).
 */
export function isSalesforceReadOnlyColumn(columnName: string, colInfo?: ColumnInfo): boolean {
  if (!columnName) return true;
  if (columnName.toLowerCase() === "id") return true;
  if (columnName.includes(".")) return true;
  if (!colInfo) return false;
  const extra = parseSalesforceColumnExtra(colInfo.extra);
  if (extra.updateable === false) return true;
  return false;
}

/**
 * Computes the set of raw column indexes that should be read-only in a
 * Salesforce Test Sheet section.
 */
export function computeSalesforceReadOnlyColumnIndexes(columns: string[], metaColumns?: ColumnInfo[]): number[] {
  const byLower = new Map<string, ColumnInfo>();
  for (const col of metaColumns ?? []) {
    byLower.set(col.name.toLowerCase(), col);
  }
  const readOnly: number[] = [];
  for (let i = 0; i < columns.length; i += 1) {
    const name = columns[i] ?? "";
    if (isSalesforceReadOnlyColumn(name, byLower.get(name.toLowerCase()))) {
      readOnly.push(i);
    }
  }
  return readOnly;
}

/**
 * Formats a Salesforce Picklist column's describe values into a comment-style
 * code-meaning string compatible with Test Sheet's `Code Meanings` parser
 * (e.g. `Stage (Prospecting: Prospecting, Closed Won: Closed Won)`).
 */
export function formatSalesforceColumnCommentWithPicklist(col: ColumnInfo): string | undefined {
  const baseLabel = (col.comment ?? "").trim();
  const extra = parseSalesforceColumnExtra(col.extra);
  const picklist = extra.picklistValues?.filter((p) => p && p.value && p.active !== false);
  if (picklist && picklist.length > 0 && picklist.length <= 40) {
    const pairs = picklist
      .map((p) => {
        const lbl = (p.label ?? "").trim();
        return lbl && lbl !== p.value ? `${p.value}:${lbl}` : null;
      })
      .filter((item): item is string => Boolean(item));
    if (pairs.length > 0) {
      return baseLabel ? `${baseLabel} (${pairs.join(", ")})` : pairs.join(", ");
    }
  }
  return baseLabel || undefined;
}

interface ParsedSubqueryCell {
  totalSize?: number;
  done?: boolean;
  records: Array<Record<string, unknown>>;
}

function tryParseSubqueryCell(cell: CellValue): ParsedSubqueryCell | null {
  if (typeof cell !== "string" || !cell.startsWith("{") || !cell.includes('"records"')) return null;
  try {
    const parsed = JSON.parse(cell) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.records)) {
      return {
        totalSize: typeof parsed.totalSize === "number" ? parsed.totalSize : parsed.records.length,
        done: typeof parsed.done === "boolean" ? parsed.done : true,
        records: parsed.records.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object"),
      };
    }
  } catch {
    // ignore truncated or non-JSON string
  }
  return null;
}

function flattenChildJsonRecord(obj: Record<string, unknown>, prefix = "", out: Record<string, CellValue> = {}, depth = 0): Record<string, CellValue> {
  for (const [key, value] of Object.entries(obj)) {
    if (key === "attributes") continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value) && depth < 5) {
      flattenChildJsonRecord(value as Record<string, unknown>, path, out, depth + 1);
    } else if (Array.isArray(value) || (value && typeof value === "object")) {
      out[path] = JSON.stringify(value);
    } else {
      out[path] = (value ?? null) as CellValue;
    }
  }
  return out;
}

/**
 * Splits parent-to-child SOQL subquery columns (e.g. `Contacts` JSON cells
 * containing `{"records":[...]}`) into synthetic linked child sections so
 * users can inspect, sort, timeline-view, and cross-table highlight child
 * records directly alongside the parent section.
 */
export function extractSalesforceSubqueryChildSections(parentSection: TestSheetSection, createId: () => string): TestSheetSection[] {
  const childSections: TestSheetSection[] = [];
  const parentIdColIdx = parentSection.columns.findIndex((c) => c.toLowerCase() === "id");

  for (let colIdx = 0; colIdx < parentSection.columns.length; colIdx += 1) {
    const colName = parentSection.columns[colIdx]!;
    const collectedRecords: Array<{ parentId: CellValue; flat: Record<string, CellValue> }> = [];
    let detectedSubquery = false;
    let detectedChildObject: string | undefined;

    for (const row of parentSection.workingRows) {
      const parsed = tryParseSubqueryCell(row[colIdx] ?? null);
      if (!parsed) continue;
      detectedSubquery = true;
      const parentId = parentIdColIdx >= 0 ? (row[parentIdColIdx] ?? null) : null;
      for (const rec of parsed.records) {
        if (!detectedChildObject && rec.attributes && typeof rec.attributes === "object") {
          const t = (rec.attributes as Record<string, unknown>).type;
          if (typeof t === "string" && t) detectedChildObject = t;
        }
        collectedRecords.push({
          parentId,
          flat: flattenChildJsonRecord(rec),
        });
      }
    }

    if (!detectedSubquery) continue;

    const childCols: string[] = [];
    const seenCols = new Set<string>();
    const fkColName = parentIdColIdx >= 0 ? `${parentSection.title}Id` : "_ParentId";
    if (parentIdColIdx >= 0) {
      childCols.push(fkColName);
      seenCols.add(fkColName.toLowerCase());
    }
    for (const item of collectedRecords) {
      for (const key of Object.keys(item.flat)) {
        if (!seenCols.has(key.toLowerCase())) {
          seenCols.add(key.toLowerCase());
          childCols.push(key);
        }
      }
    }

    const childRows: CellValue[][] = collectedRecords.map((item) =>
      childCols.map((c, idx) => {
        if (idx === 0 && parentIdColIdx >= 0) return item.parentId;
        return item.flat[c] ?? null;
      }),
    );

    const visibleCount = Math.min(20, Math.max(1, childRows.length)) + 1;
    const heightPx = Math.max(140, Math.min(680, 74 + visibleCount * 29));

    childSections.push({
      id: createId(),
      statementIndex: parentSection.statementIndex,
      sql: parentSection.sql,
      executedSql: parentSection.executedSql,
      title: `${parentSection.title} → ${detectedChildObject ?? colName}`,
      columns: childCols,
      columnTypes: childCols.map(() => "string"),
      hiddenColumnIndexes: [],
      userHiddenColumnIndexes: [],
      baselineRows: childRows.map((r) => [...r]),
      workingRows: childRows.map((r) => [...r]),
      dirtyRows: {},
      deletedRows: [],
      newRows: [],
      cellStyles: {},
      newRowStyles: {},
      columnWidths: {},
      editability: {
        editable: false,
        reason: "complex-source",
        tableMeta: detectedChildObject
          ? {
              tableName: detectedChildObject,
              primaryKeys: childCols.some((c) => c.toLowerCase() === "id") ? ["Id"] : [],
            }
          : undefined,
        allowInsert: false,
        allowDelete: false,
      },
      customKeyColumns: [],
      executionTimeMs: 0,
      collapsed: false,
      heightPx,
      page: 1,
      pageSize: Math.max(100, childRows.length),
      hasMorePages: false,
      totalRows: childRows.length,
      totalPages: 1,
      isSubqueryChild: true,
      parentSectionId: parentSection.id,
    });
  }

  return childSections;
}
