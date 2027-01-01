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

  // On page 1 without an explicit user LIMIT or FIELDS(*), omit LIMIT so Salesforce
  // returns the REAL `totalSize` and `done: false` / `nextRecordsUrl` instead of capping
  // `totalSize` to `pageSize` and hiding the pagination bar. The Rust driver already caps
  // materialized rows via `max_rows` and sends `Sforce-Query-Options: batchSize=200`.
  let paginated: string;
  if (offset > 0) {
    paginated = `${prefix}${base} LIMIT ${effectiveLimit} OFFSET ${offset}`;
  } else if (analysis.hasFieldsFunction || analysis.existingLimit !== null) {
    paginated = `${prefix}${base} LIMIT ${effectiveLimit}`;
  } else {
    paginated = `${prefix}${base}`;
  }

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
      title: detectedChildObject ?? colName,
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

/**
 * Returns column names in a Salesforce section whose cells contain nested SOQL
 * subquery JSON objects (`{"records":[...]}`).
 */
export function findSalesforceSubqueryColumnNames(section: Pick<TestSheetSection, "columns" | "workingRows">): string[] {
  const found: string[] = [];
  for (let colIdx = 0; colIdx < section.columns.length; colIdx += 1) {
    const colName = section.columns[colIdx]!;
    if (section.workingRows.some((row) => tryParseSubqueryCell(row[colIdx] ?? null) !== null)) {
      found.push(colName);
    }
  }
  return found;
}

/**
 * System / configuration sObjects that are NOT decomposed into standalone
 * Test Sheet sections by default. Fields referencing them (e.g.
 * `RecordType.DeveloperName`) remain as read-only dotted columns on the
 * owning business object section.
 */
export const SALESFORCE_SYSTEM_CONFIG_OBJECTS = new Set(["recordtype", "user", "group", "organization", "businesshours", "currencytype", "userrole", "permissionset", "datedconversionrate"]);

export interface SoqlFieldReference {
  /** Full raw dotted path, e.g. `Opp__r.Account__r.RecordType.DeveloperName`. */
  path: string;
  /** Split segments, e.g. `["Opp__r", "Account__r", "RecordType", "DeveloperName"]`. */
  segments: string[];
  /** Clause where this reference was observed. */
  clause: "select" | "where" | "orderby";
}

export interface SalesforceRelationNode {
  /** Canonical dotted relationship path, e.g. `Opp__r` or `Opp__r.Account__r`. */
  pathKey: string;
  /** Relationship hops from root sObject, e.g. `["Opp__r", "Account__r"]`. */
  hops: string[];
  /** Parent node's `pathKey` (empty string for depth-1 relations). */
  parentPathKey: string;
  /** Foreign-key field API name on the parent object, e.g. `Opp__c` or `Account__c`. */
  fkFieldName: string;
  /** Exact SOQL projection to fetch this node's Id from the root query, e.g. `Opp__r.Account__c`. */
  idProjection: string;
  /** Primary target sObject API name (first entry of `referenceTo`). */
  targetObject: string;
  /** All possible target sObjects from describe `referenceTo` (length > 1 for polymorphic lookups). */
  referenceTo: string[];
  /** Fields explicitly referenced in `SELECT` on this object (including non-decomposed config hops like `RecordType.DeveloperName`). */
  projectedFields: string[];
  /** Fields referenced in `WHERE` / `ORDER BY` on this object. */
  whereFields: string[];
  /** FK fields needed on this object so deeper decomposed child relations can cross-link in Test Sheet. */
  childFkFields: string[];
  /** True when the user explicitly projected at least one field of this object in `SELECT`. */
  hasExplicitSelect: boolean;
}

const SOQL_NON_FIELD_TOKENS = new Set([
  "select",
  "from",
  "where",
  "and",
  "or",
  "not",
  "in",
  "like",
  "includes",
  "excludes",
  "null",
  "true",
  "false",
  "asc",
  "desc",
  "nulls",
  "first",
  "last",
  "order",
  "by",
  "group",
  "having",
  "limit",
  "offset",
  "for",
  "view",
  "reference",
  "update",
  "yesterday",
  "today",
  "tomorrow",
  "last_week",
  "this_week",
  "next_week",
  "last_month",
  "this_month",
  "next_month",
  "last_90_days",
  "next_90_days",
  "this_quarter",
  "last_quarter",
  "next_quarter",
  "this_year",
  "last_year",
  "next_year",
  "this_fiscal_quarter",
  "last_fiscal_quarter",
  "next_fiscal_quarter",
  "this_fiscal_year",
  "last_fiscal_year",
  "next_fiscal_year",
  "typeof",
  "when",
  "then",
  "else",
  "end",
  "using",
  "scope",
  "with",
]);

/**
 * Replaces single-quoted string literals and inline comments with spaces so
 * keyword / identifier scanning never produces false positives inside strings.
 */
function maskSoqlLiteralsAndComments(sql: string): string {
  const out: string[] = [];
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (ch === "'") {
      out.push(" ");
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "\\") {
          out.push("  ");
          i += 2;
          continue;
        }
        out.push(" ");
        if (sql[i] === "'") break;
        i += 1;
      }
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      out.push("  ");
      i += 2;
      while (i < sql.length) {
        if (sql[i] === "*" && sql[i + 1] === "/") {
          out.push("  ");
          i += 1;
          break;
        }
        out.push(" ");
        i += 1;
      }
      continue;
    }
    out.push(ch);
  }
  return out.join("");
}

/**
 * Strips parenthesized subqueries `(SELECT ...)` while preserving regular
 * function calls like `FORMAT(Amount)`.
 */
function maskSubqueries(maskedSql: string): string {
  const chars = maskedSql.split("");
  let i = 0;
  while (i < chars.length) {
    if (chars[i] === "(") {
      const lookahead = maskedSql
        .slice(i + 1)
        .trimStart()
        .toUpperCase();
      if (lookahead.startsWith("SELECT ")) {
        let depth = 1;
        chars[i] = " ";
        i += 1;
        while (i < chars.length && depth > 0) {
          if (chars[i] === "(") depth += 1;
          else if (chars[i] === ")") depth -= 1;
          chars[i] = " ";
          i += 1;
        }
        continue;
      }
    }
    i += 1;
  }
  return chars.join("");
}

/**
 * Extracts dotted field references (e.g. `Opp__r.RecordType.DeveloperName`,
 * `Opp__r.Account__r.RecordType.DeveloperName`) from `SELECT`, `WHERE`, and
 * `ORDER BY` clauses of a top-level SOQL query.
 */
export function extractSoqlDottedFieldReferences(rawSql: string): SoqlFieldReference[] {
  const { sql: cleaned } = stripSoqlLeadingDirectives(rawSql);
  const analysis = analyzeSalesforceSoql(cleaned);
  if (!analysis.sObject) return [];

  const masked = maskSubqueries(maskSoqlLiteralsAndComments(cleaned));
  const selectIdx = findTopLevelKeyword(masked, "SELECT", 0);
  const fromIdx = findTopLevelKeyword(masked, "FROM", 6);
  if (selectIdx < 0 || fromIdx < 0) return [];

  const whereIdx = findTopLevelKeyword(masked, "WHERE", fromIdx);
  const groupIdx = findTopLevelKeyword(masked, "GROUP", fromIdx);
  const orderIdx = findTopLevelKeyword(masked, "ORDER", fromIdx);
  const limitIdx = findTopLevelKeyword(masked, "LIMIT", fromIdx);
  const offsetIdx = findTopLevelKeyword(masked, "OFFSET", fromIdx);
  const forIdx = findTopLevelKeyword(masked, "FOR", fromIdx);

  const nextAfterWhere = [groupIdx, orderIdx, limitIdx, offsetIdx, forIdx].filter((idx) => whereIdx >= 0 && idx > whereIdx);
  const whereEnd = nextAfterWhere.length > 0 ? Math.min(...nextAfterWhere) : masked.length;

  const nextAfterOrder = [limitIdx, offsetIdx, forIdx].filter((idx) => orderIdx >= 0 && idx > orderIdx);
  const orderEnd = nextAfterOrder.length > 0 ? Math.min(...nextAfterOrder) : masked.length;

  const slices: Array<{ text: string; clause: "select" | "where" | "orderby" }> = [{ text: masked.slice(selectIdx + 6, fromIdx), clause: "select" }];
  if (whereIdx >= 0) {
    slices.push({ text: masked.slice(whereIdx + 5, whereEnd), clause: "where" });
  }
  if (orderIdx >= 0) {
    slices.push({ text: masked.slice(orderIdx + 5, orderEnd), clause: "orderby" });
  }

  const refs: SoqlFieldReference[] = [];
  const seen = new Set<string>();
  const dottedRe = /\b([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+)\b/g;

  for (const slice of slices) {
    dottedRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = dottedRe.exec(slice.text)) !== null) {
      const path = m[1]!;
      const segments = path.split(".");
      if (segments.length < 2) continue;
      if (SOQL_NON_FIELD_TOKENS.has(segments[0]!.toLowerCase())) continue;
      const key = `${slice.clause}:${path.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ path, segments, clause: slice.clause });
    }
  }

  return refs;
}

function isSystemConfigObject(sObjectName: string): boolean {
  return SALESFORCE_SYSTEM_CONFIG_OBJECTS.has(sObjectName.toLowerCase());
}

/**
 * Walks relationship hops discovered in a SOQL query using `describe` metadata
 * to resolve each business relationship into a `SalesforceRelationNode`.
 *
 * System configuration objects (e.g. `RecordType`, `Profile`, `User`) are NOT
 * decomposed into separate nodes; instead, fields referencing them stay on the
 * nearest owning business object as read-only dotted columns.
 */
export async function resolveSalesforceRelationChains(rootObject: string, rawSql: string, loadFields: (sObject: string) => Promise<ColumnInfo[]>): Promise<SalesforceRelationNode[]> {
  const refs = extractSoqlDottedFieldReferences(rawSql);
  if (refs.length === 0) return [];

  const fieldsCache = new Map<string, ColumnInfo[]>();
  const getFields = async (obj: string): Promise<ColumnInfo[]> => {
    const key = obj.toLowerCase();
    const cached = fieldsCache.get(key);
    if (cached) return cached;
    try {
      const cols = await loadFields(obj);
      fieldsCache.set(key, cols);
      return cols;
    } catch {
      fieldsCache.set(key, []);
      return [];
    }
  };

  const nodeByPath = new Map<string, SalesforceRelationNode>();
  const orderedNodes: SalesforceRelationNode[] = [];
  const rootFields = await getFields(rootObject);
  if (rootFields.length === 0) return [];

  for (const ref of refs) {
    const relSegments = ref.segments.slice(0, -1);
    let currentObj = rootObject;
    let currentFields = rootFields;
    let lastDecomposedKey = "";
    const resolvedHops: string[] = [];

    for (let i = 0; i < relSegments.length && i < 5; i += 1) {
      const relSeg = relSegments[i]!;
      const relField = currentFields.find((f) => {
        const extra = parseSalesforceColumnExtra(f.extra);
        return extra.relationshipName?.toLowerCase() === relSeg.toLowerCase();
      });
      if (!relField) break;
      const extra = parseSalesforceColumnExtra(relField.extra);
      const refTo = extra.referenceTo ?? [];
      if (refTo.length === 0) break;

      const canonicalRelName = extra.relationshipName || relSeg;
      const targetObject = refTo[0]!;
      resolvedHops.push(canonicalRelName);

      // Stop decomposing when hitting a system/config object (e.g. RecordType);
      // attach the remaining dotted field path to the nearest owning business node.
      if (isSystemConfigObject(targetObject)) {
        if (lastDecomposedKey) {
          const ownerNode = nodeByPath.get(lastDecomposedKey);
          if (ownerNode) {
            const relLeaf = ref.segments.slice(ownerNode.hops.length).join(".");
            const targetList = ref.clause === "select" ? ownerNode.projectedFields : ownerNode.whereFields;
            if (relLeaf && !targetList.some((f) => f.toLowerCase() === relLeaf.toLowerCase())) {
              targetList.push(relLeaf);
            }
            if (ref.clause === "select") ownerNode.hasExplicitSelect = true;
          }
        }
        break;
      }

      const pathKey = resolvedHops.join(".");
      let node = nodeByPath.get(pathKey);
      if (!node) {
        const idProjection = resolvedHops.length === 1 ? relField.name : `${resolvedHops.slice(0, -1).join(".")}.${relField.name}`;
        node = {
          pathKey,
          hops: [...resolvedHops],
          parentPathKey: lastDecomposedKey,
          fkFieldName: relField.name,
          idProjection,
          targetObject,
          referenceTo: [...refTo],
          projectedFields: [],
          whereFields: [],
          childFkFields: [],
          hasExplicitSelect: false,
        };
        nodeByPath.set(pathKey, node);
        orderedNodes.push(node);

        // Ensure the parent node projects this hop's FK field so cross-table linking works.
        if (lastDecomposedKey) {
          const parentNode = nodeByPath.get(lastDecomposedKey);
          if (parentNode && !parentNode.childFkFields.some((f) => f.toLowerCase() === relField.name.toLowerCase())) {
            parentNode.childFkFields.push(relField.name);
          }
        }
      }

      // If this is the final relationship hop, record the leaf field on this node.
      if (i === relSegments.length - 1) {
        const leaf = ref.segments[ref.segments.length - 1]!;
        const targetList = ref.clause === "select" ? node.projectedFields : node.whereFields;
        if (leaf && !targetList.some((f) => f.toLowerCase() === leaf.toLowerCase())) {
          targetList.push(leaf);
        }
        if (ref.clause === "select") node.hasExplicitSelect = true;
      }

      lastDecomposedKey = pathKey;
      currentObj = targetObject;
      currentFields = await getFields(currentObj);
    }
  }

  return orderedNodes;
}

/**
 * Augments the root SOQL query with missing `Id`, parent relationship ID
 * projections (e.g. `Opp__c`, `Opp__r.Account__c`), and (when `rootMetaColumns`
 * is provided) all remaining projectable fields from `describe` metadata so
 * the full object record is fetched while keeping unreferenced columns hidden.
 *
 * Preserves ALL `WHERE`, `ORDER BY`, `LIMIT`, and `OFFSET` clauses untouched.
 */
export function augmentRootSoqlForRelations(rawSql: string, nodes: readonly SalesforceRelationNode[], rootMetaColumns?: readonly ColumnInfo[]): { sql: string; injectedFields: string[]; injectedId: boolean; visibleFields: string[] } {
  const { sql: cleaned } = stripSoqlLeadingDirectives(rawSql);
  const analysis = analyzeSalesforceSoql(cleaned);
  if (!analysis.sObject || analysis.hasGroupByOrAggregate) {
    return { sql: cleaned || rawSql, injectedFields: [], injectedId: false, visibleFields: [] };
  }

  const existingLower = new Set<string>();
  const hasFieldsAll = analysis.selectItems.some((item) => /^FIELDS\s*\(\s*(ALL|STANDARD)\s*\)$/i.test(item.trim()));
  const decomposedPrefixes = nodes.map((n) => `${n.pathKey.toLowerCase()}.`);

  // Keep only the root object's own fields in SELECT (never pull other objects' dotted columns
  // into the root section's own columns).
  const ownSelectItems: string[] = [];
  const visibleFields: string[] = [];
  const visibleLower = new Set<string>();
  const addVisible = (f: string) => {
    const clean = f.trim();
    if (!clean || clean.includes(".")) return;
    const lower = clean.toLowerCase();
    if (!visibleLower.has(lower)) {
      visibleLower.add(lower);
      visibleFields.push(clean);
    }
  };
  for (const item of analysis.selectItems) {
    const clean = item.trim();
    const lower = clean.toLowerCase();
    // Always preserve parent-to-child subqueries like `(SELECT PermissionSet.Name FROM PermissionSetAssignments)`
    // even when their inner SELECT contains dotted paths.
    const isSubquery = clean.startsWith("(");
    if (!isSubquery) {
      const isDecomposedDotted = decomposedPrefixes.some((p) => lower.startsWith(p));
      if (isDecomposedDotted || lower.includes(".")) continue;
    }
    ownSelectItems.push(clean);
    existingLower.add(lower);
    if (!isSubquery) addVisible(clean);
  }

  const injectedFields: string[] = [];
  let injectedId = false;

  if (!hasFieldsAll && !existingLower.has("id")) {
    injectedFields.push("Id");
    existingLower.add("id");
    injectedId = true;
    addVisible("Id");
  }

  // Only inject dotted `idProjection` (e.g. `Opp__r.Account__c`) temporarily so the root query
  // returns grandparent IDs in one round-trip; `normalizeSalesforceSectionColumns` strips them
  // from the displayed root section right after extracting the IDs.
  // When `FIELDS(ALL)` / `FIELDS(STANDARD)` is present, skip injecting plain fields (like
  // `Account__c`) because Salesforce already includes them and rejects duplicates.
  const hasFieldsCustom = analysis.selectItems.some((item) => /^FIELDS\s*\(\s*CUSTOM\s*\)$/i.test(item.trim()));
  const tempIdProjections: string[] = [];
  for (const node of nodes) {
    const proj = node.idProjection;
    if (existingLower.has(proj.toLowerCase())) continue;
    if (proj.includes(".")) {
      tempIdProjections.push(proj);
      existingLower.add(proj.toLowerCase());
      continue;
    }
    const alreadyCoveredByFieldsFn = hasFieldsAll || (hasFieldsCustom && proj.toLowerCase().endsWith("__c"));
    if (!alreadyCoveredByFieldsFn) {
      injectedFields.push(proj);
      existingLower.add(proj.toLowerCase());
    }
  }

  // Append all remaining projectable fields from describe metadata (bounded safely
  // for Salesforce's REST GET URL length limit).
  if (!hasFieldsAll && rootMetaColumns && rootMetaColumns.length > 0) {
    const fromIdx = findTopLevelKeyword(cleaned, "FROM", 6);
    const tailLen = fromIdx >= 0 ? cleaned.length - fromIdx : 0;
    let charBudget = 10_000 - tailLen - ownSelectItems.join(", ").length - injectedFields.join(", ").length - tempIdProjections.join(", ").length;
    let fieldCount = ownSelectItems.length + injectedFields.length + tempIdProjections.length;
    for (const col of rootMetaColumns) {
      if (fieldCount >= 250 || charBudget <= 64) break;
      const name = col.name.trim();
      if (!name || name.includes(".")) continue;
      const lower = name.toLowerCase();
      if (existingLower.has(lower)) continue;
      injectedFields.push(name);
      existingLower.add(lower);
      charBudget -= name.length + 2;
      fieldCount += 1;
    }
  }

  const fromIdx = findTopLevelKeyword(cleaned, "FROM", 6);
  const fromClauseAndTail = fromIdx >= 0 ? cleaned.slice(fromIdx) : "";
  const allSelectParts = [...(injectedFields.includes("Id") ? ["Id"] : []), ...ownSelectItems, ...injectedFields.filter((f) => f !== "Id"), ...tempIdProjections];
  if (allSelectParts.length === 0 || !fromClauseAndTail) {
    return { sql: cleaned, injectedFields: [], injectedId: false, visibleFields };
  }

  return {
    sql: `SELECT ${allSelectParts.join(", ")} ${fromClauseAndTail}`,
    injectedFields: [...injectedFields, ...tempIdProjections],
    injectedId,
    visibleFields,
  };
}

const CORE_PARENT_FIELD_NAMES = ["Name", "RecordTypeId", "Status", "StageName", "Type", "OwnerId", "CreatedDate", "LastModifiedDate", "SystemModstamp"];

export interface SalesforceParentSectionQueryPlan {
  sql: string;
  /** Columns that should be visible by default (matching the concise previous view). */
  visibleColumns: string[];
  /** All columns included in the SELECT list (priority visible + remaining describe fields). */
  allSelectedColumns: string[];
}

/**
 * Builds a single-object parent SOQL query plan (`SELECT <all fields> FROM <Target> WHERE Id IN (...)`)
 * for a decomposed relationship node.
 *
 * - Always fetches ALL projectable fields from `describe` metadata (capped safely
 *   for REST GET URL limits) so the user can toggle any column visible without re-querying.
 * - Returns `visibleColumns` containing ONLY the columns originally referenced / core
 *   summary fields so everything else starts hidden in `userHiddenColumnIndexes`.
 */
export function buildSalesforceParentSectionQueryPlan(
  node: SalesforceRelationNode,
  ids: readonly string[],
  targetMetaColumns: readonly ColumnInfo[],
  options: {
    queryAll?: boolean;
    maxCoreColumns?: number;
    includeAllFields?: boolean;
    maxFields?: number;
    maxSelectChars?: number;
  } = {},
): SalesforceParentSectionQueryPlan | null {
  const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter((id) => /^[A-Za-z0-9]{15,18}$/.test(id)))].slice(0, 400);
  if (uniqueIds.length === 0) return null;

  const metaByLower = new Map<string, ColumnInfo>();
  for (const col of targetMetaColumns) {
    metaByLower.set(col.name.toLowerCase(), col);
  }

  const selected: string[] = [];
  const seen = new Set<string>();
  const addField = (fieldName: string): string | null => {
    const clean = fieldName.trim();
    if (!clean) return null;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) return clean;
    if (!clean.includes(".") && metaByLower.size > 0) {
      const canonical = metaByLower.get(lower)?.name;
      if (!canonical) return null;
      seen.add(canonical.toLowerCase());
      selected.push(canonical);
      return canonical;
    }
    seen.add(lower);
    selected.push(clean);
    return clean;
  };

  addField("Id");
  // Convert any dotted relationship field (e.g. `RecordType.DeveloperName`) into its own
  // writable FK column (e.g. `RecordTypeId`) and never project related-object dotted columns.
  const allReferenced = [...node.projectedFields, ...node.whereFields];
  for (const f of allReferenced) {
    const dot = f.indexOf(".");
    if (dot > 0) {
      const relName = f.slice(0, dot).toLowerCase();
      const fkCandidate = targetMetaColumns.find((meta) => {
        const extra = parseSalesforceColumnExtra(meta.extra);
        return extra.relationshipName?.toLowerCase() === relName;
      });
      if (fkCandidate) {
        addField(fkCandidate.name);
      } else if (relName === "recordtype" && metaByLower.has("recordtypeid")) {
        addField("RecordTypeId");
      }
      continue;
    }
    addField(f);
  }
  for (const f of node.childFkFields) {
    if (!f.includes(".")) addField(f);
  }

  const maxCore = options.maxCoreColumns ?? 15;
  if (!node.hasExplicitSelect) {
    for (const core of CORE_PARENT_FIELD_NAMES) {
      if (selected.length >= maxCore) break;
      if (metaByLower.has(core.toLowerCase())) {
        addField(core);
      }
    }
    for (const col of targetMetaColumns) {
      if (selected.length >= maxCore) break;
      const t = (col.data_type ?? "").toLowerCase();
      if (["string", "picklist", "date", "datetime", "currency", "double", "boolean"].includes(t)) {
        addField(col.name);
      }
    }
  } else if (metaByLower.has("name")) {
    addField("Name");
  }

  // Snapshot the concise default-visible column set BEFORE appending extra describe fields.
  // Exclude `RecordType.DeveloperName` — `RecordTypeId` displays as `id:developerName` instead.
  const visibleColumns = selected.filter((name) => name.toLowerCase() !== "recordtype.developername");

  // Append all remaining projectable fields from describe metadata (respecting URL limits).
  const includeAll = options.includeAllFields !== false;
  if (includeAll && targetMetaColumns.length > 0) {
    const maxFields = options.maxFields ?? 250;
    const maxChars = options.maxSelectChars ?? 10_000;
    let charUsed = selected.join(", ").length;
    for (const col of targetMetaColumns) {
      if (selected.length >= maxFields || charUsed >= maxChars) break;
      const name = col.name.trim();
      if (!name || name.includes(".")) continue;
      if (seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      selected.push(name);
      charUsed += name.length + 2;
    }
  }

  const prefix = options.queryAll ? "/* dbx:queryAll */ " : "";
  const inList = uniqueIds.map((id) => `'${id}'`).join(", ");
  const sql = `${prefix}SELECT ${selected.join(", ")} FROM ${node.targetObject} WHERE Id IN (${inList})`;
  return {
    sql,
    visibleColumns,
    allSelectedColumns: selected,
  };
}

/**
 * Convenience wrapper returning just the parent SOQL string.
 */
export function buildSalesforceParentSectionSql(node: SalesforceRelationNode, ids: readonly string[], targetMetaColumns: readonly ColumnInfo[], options: { queryAll?: boolean; maxCoreColumns?: number; includeAllFields?: boolean } = {}): string | null {
  const plan = buildSalesforceParentSectionQueryPlan(node, ids, targetMetaColumns, {
    ...options,
    includeAllFields: options.includeAllFields ?? false,
  });
  return plan?.sql ?? null;
}

/**
 * Returns raw column indexes that should be hidden by default (`userHiddenColumnIndexes`)
 * so only `visibleFieldNames` (and primary key `Id`) appear initially while all
 * other fetched fields remain available in the column picker.
 */
export function computeSalesforceHiddenExtraColumnIndexes(columns: readonly string[], visibleFieldNames: readonly string[], hiddenColumnIndexes: readonly number[] = []): number[] {
  const backendHidden = new Set(hiddenColumnIndexes);
  const visibleLower = new Set(visibleFieldNames.map((f) => f.trim().toLowerCase()));
  const hidden: number[] = [];
  for (let i = 0; i < columns.length; i += 1) {
    if (backendHidden.has(i)) continue;
    const col = (columns[i] ?? "").trim().toLowerCase();
    if (!col || col === "id") continue;
    if (!visibleLower.has(col)) {
      hidden.push(i);
    }
  }
  return hidden;
}

/**
 * Extracts distinct non-empty Salesforce record IDs for a relation node's
 * `idProjection` column from the root query result rows.
 */
export function extractRelationIdsFromRows(columns: readonly string[], rows: readonly CellValue[][], idProjection: string): string[] {
  const colIdx = columns.findIndex((c) => c.toLowerCase() === idProjection.toLowerCase());
  if (colIdx < 0) return [];
  const ids = new Set<string>();
  for (const row of rows) {
    const val = row[colIdx];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (/^[A-Za-z0-9]{15,18}$/.test(trimmed)) {
        ids.add(trimmed);
      }
    }
  }
  return [...ids];
}

export const SALESFORCE_TEMP_REF_PREFIX = "@tmp:";

export function isValidSalesforceId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{15,18}$/.test(value.trim());
}

export function isSalesforceTempRef(value: unknown): value is string {
  return typeof value === "string" && value.trim().startsWith(SALESFORCE_TEMP_REF_PREFIX);
}

/**
 * Generates a unique draft placeholder reference like `@tmp:Account#1` so
 * cloned/new parent records can be linked from child FK columns before
 * Salesforce assigns the real 18-character `Id` on commit.
 */
export function nextSalesforceTempRef(objectName: string, existingRefs: Iterable<string>): string {
  const cleanObj = (objectName || "Record").replace(/[^A-Za-z0-9_]/g, "") || "Record";
  const used = new Set<string>();
  for (const ref of existingRefs) {
    if (ref) used.add(ref.trim());
  }
  let n = 1;
  while (used.has(`${SALESFORCE_TEMP_REF_PREFIX}${cleanObj}#${n}`)) {
    n += 1;
  }
  return `${SALESFORCE_TEMP_REF_PREFIX}${cleanObj}#${n}`;
}

/**
 * Collects all `@tmp:...` placeholder strings currently present in a set of sections.
 */
export function collectExistingSalesforceTempRefs(sections: readonly Pick<TestSheetSection, "newRows" | "workingRows" | "dirtyRows">[]): Set<string> {
  const refs = new Set<string>();
  for (const sec of sections) {
    for (const row of sec.newRows) {
      for (const cell of row) {
        if (isSalesforceTempRef(cell)) refs.add(cell.trim());
      }
    }
    for (const row of sec.workingRows) {
      for (const cell of row) {
        if (isSalesforceTempRef(cell)) refs.add(cell.trim());
      }
    }
    for (const cols of Object.values(sec.dirtyRows)) {
      for (const val of Object.values(cols)) {
        if (isSalesforceTempRef(val)) refs.add(val.trim());
      }
    }
  }
  return refs;
}

export interface SalesforceRequiredFieldValidationResult {
  missing: Array<{ rowIndex: number; fields: string[] }>;
  message?: string;
}

/**
 * Pre-flight validation for Salesforce insert rows using `describe` metadata.
 * Flags any row missing a field where `nillable === false`, `defaultedOnCreate !== true`,
 * and `createable !== false` (excluding server-generated `Id` and dotted columns).
 */
export function validateSalesforceRequiredInsertFields(section: Pick<TestSheetSection, "title" | "columns" | "editability">, insertRows: readonly CellValue[][]): SalesforceRequiredFieldValidationResult {
  if (insertRows.length === 0) return { missing: [] };
  const metaCols = section.editability.tableMeta?.columns ?? [];
  if (metaCols.length === 0) return { missing: [] };

  const requiredCols: Array<{ colIndex: number; name: string }> = [];
  for (const col of metaCols) {
    const name = col.name;
    if (!name || name.toLowerCase() === "id" || name.includes(".")) continue;
    const extra = parseSalesforceColumnExtra(col.extra) as SalesforceColumnExtra & { defaultedOnCreate?: boolean };
    if (col.is_nullable === false && extra.createable !== false && extra.defaultedOnCreate !== true) {
      const colIndex = section.columns.findIndex((c) => c.toLowerCase() === name.toLowerCase());
      if (colIndex >= 0) {
        requiredCols.push({ colIndex, name });
      }
    }
  }

  if (requiredCols.length === 0) return { missing: [] };

  const missing: Array<{ rowIndex: number; fields: string[] }> = [];
  for (let r = 0; r < insertRows.length; r += 1) {
    const row = insertRows[r] ?? [];
    const rowMissing: string[] = [];
    for (const req of requiredCols) {
      const val = row[req.colIndex];
      if (val === null || val === undefined || (typeof val === "string" && val.trim() === "")) {
        rowMissing.push(req.name);
      }
    }
    if (rowMissing.length > 0) {
      missing.push({ rowIndex: r, fields: rowMissing });
    }
  }

  if (missing.length === 0) return { missing: [] };
  const preview = missing
    .slice(0, 3)
    .map((m) => `Row #${m.rowIndex + 1} (${m.fields.join(", ")})`)
    .join("; ");
  return {
    missing,
    message: `${section.title}: missing required Salesforce field(s) on ${missing.length} insert row(s): ${preview}`,
  };
}

/**
 * Replaces `@tmp:...` placeholders inside a `DBX SALESFORCE DML` JSON statement
 * with the real 18-character Salesforce IDs returned by earlier topological stages.
 */
export function substituteTempRefsInDmlStatement(statement: string, tempRefToRealId: ReadonlyMap<string, string>): string {
  if (tempRefToRealId.size === 0 || !statement.includes(SALESFORCE_TEMP_REF_PREFIX)) {
    return statement;
  }
  const nl = statement.indexOf("\n");
  if (nl < 0) return statement;
  const header = statement.slice(0, nl);
  const bodyRaw = statement.slice(nl + 1);
  try {
    const parsed = JSON.parse(bodyRaw) as Record<string, unknown>;
    let changed = false;
    if (isSalesforceTempRef(parsed.id)) {
      const real = tempRefToRealId.get(parsed.id.trim());
      if (real) {
        parsed.id = real;
        changed = true;
      }
    }
    if (parsed.fields && typeof parsed.fields === "object" && !Array.isArray(parsed.fields)) {
      const fields = parsed.fields as Record<string, unknown>;
      for (const [k, v] of Object.entries(fields)) {
        if (isSalesforceTempRef(v)) {
          const real = tempRefToRealId.get(v.trim());
          if (real) {
            fields[k] = real;
            changed = true;
          }
        }
      }
    }
    return changed ? `${header}\n${JSON.stringify(parsed)}` : statement;
  } catch {
    return statement;
  }
}

/**
 * Returns true if a `DBX SALESFORCE DML` statement is a `delete` operation.
 */
export function isSalesforceDeleteDmlStatement(statement: string): boolean {
  return statement.includes('"op":"delete"') || statement.includes('"op": "delete"');
}

/**
 * Topologically orders Salesforce sections so referenced parent objects come
 * FIRST (for Insert/Update: `Account` -> `Opportunity` -> `MemberManagement__c`).
 * For Delete, callers simply reverse this order.
 */
export function topologicalOrderSalesforceSections<T extends Pick<TestSheetSection, "id" | "columns" | "editability" | "salesforceParentLink" | "isSubqueryChild" | "parentSectionId">>(sections: readonly T[]): T[] {
  if (sections.length <= 1) return [...sections];
  const byId = new Map<string, T>(sections.map((s) => [s.id, s]));
  const byTable = new Map<string, T>();
  for (const s of sections) {
    if (s.isSubqueryChild) continue;
    const tbl = (s.editability.tableMeta?.tableName ?? "").toLowerCase();
    if (tbl && !byTable.has(tbl)) byTable.set(tbl, s);
  }

  // Edge: parent -> child (parent must be displayed & inserted before child).
  const children = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  const explicitPairs = new Set<string>();
  const pairKey = (idA: string, idB: string) => (idA < idB ? `${idA}|${idB}` : `${idB}|${idA}`);
  const addEdge = (parentId: string, childId: string, isExplicit: boolean) => {
    if (parentId === childId) return;
    const set = children.get(parentId);
    if (!set || set.has(childId)) return;
    set.add(childId);
    inDegree.set(childId, (inDegree.get(childId) ?? 0) + 1);
    if (isExplicit) explicitPairs.add(pairKey(parentId, childId));
  };

  for (const s of sections) {
    children.set(s.id, new Set());
    inDegree.set(s.id, 0);
  }

  // 1. Explicit SOQL parent-child links & subquery split links (immune to bidirectional referenceTo cycles).
  for (const sec of sections) {
    if (sec.salesforceParentLink) {
      // `sec` is the parent sObject (e.g. Account); `fromSectionId` is the child (e.g. Contact).
      addEdge(sec.id, sec.salesforceParentLink.fromSectionId, true);
    }
    if (sec.isSubqueryChild && sec.parentSectionId) {
      // `parentSectionId` is the owner (e.g. Contact); `sec` is the subquery child.
      addEdge(sec.parentSectionId, sec.id, true);
    }
  }

  // 2. Fallback to describe `referenceTo` only for pairs without an explicit link.
  for (const child of sections) {
    if (child.isSubqueryChild) continue;
    const metaCols = child.editability.tableMeta?.columns ?? [];
    for (const col of metaCols) {
      const extra = parseSalesforceColumnExtra(col.extra);
      if (!extra.referenceTo?.length) continue;
      for (const target of extra.referenceTo) {
        const parent = byTable.get(target.toLowerCase());
        if (!parent || parent.id === child.id) continue;
        if (explicitPairs.has(pairKey(parent.id, child.id))) continue;
        addEdge(parent.id, child.id, false);
      }
    }
  }

  const queue: string[] = [];
  for (const s of sections) {
    if ((inDegree.get(s.id) ?? 0) === 0) {
      queue.push(s.id);
    }
  }

  const ordered: T[] = [];
  const emitted = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (emitted.has(id)) continue;
    emitted.add(id);
    const sec = byId.get(id);
    if (sec) ordered.push(sec);
    for (const childId of children.get(id) ?? []) {
      const next = (inDegree.get(childId) ?? 1) - 1;
      inDegree.set(childId, next);
      if (next === 0) queue.push(childId);
    }
  }

  for (const s of sections) {
    if (!emitted.has(s.id)) ordered.push(s);
  }
  return ordered;
}

export interface SalesforceDropdownOption {
  value: string;
  label: string;
}

/**
 * Returns dropdown options for a Salesforce `RecordTypeId` or `picklist` column,
 * or `null` when the column uses standard free-text inline editing.
 */
export function getSalesforceColumnDropdownOptions(section: Pick<TestSheetSection, "columns" | "editability" | "salesforceRecordTypes">, colIndex: number): SalesforceDropdownOption[] | null {
  const colName = (section.columns[colIndex] ?? "").trim();
  if (!colName) return null;

  if (colName.toLowerCase() === "recordtypeid" && section.salesforceRecordTypes?.length) {
    return section.salesforceRecordTypes.map((rt) => ({
      value: rt.id,
      label: rt.developerName ? `${rt.id}:${rt.developerName}` : rt.id,
    }));
  }

  const metaCols = section.editability.tableMeta?.columns ?? [];
  const meta = metaCols.find((c) => c.name.toLowerCase() === colName.toLowerCase());
  if (!meta) return null;
  const dtype = (meta.data_type ?? "").toLowerCase();
  const extra = parseSalesforceColumnExtra(meta.extra);

  // Build label lookup from `extra.picklistValues` if present.
  const labelByValue = new Map<string, string>();
  if (extra.picklistValues?.length) {
    for (const p of extra.picklistValues) {
      if (p && p.value && p.active !== false && p.label) {
        labelByValue.set(p.value, p.label);
      }
    }
  }

  // Primary source: Rust Salesforce driver populates active picklist values in `ColumnInfo.enum_values`.
  const enumValues = (meta as { enum_values?: string[] | null }).enum_values;
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    return enumValues
      .filter((v) => typeof v === "string" && v.length > 0)
      .map((v) => {
        const lbl = labelByValue.get(v);
        return {
          value: v,
          label: lbl && lbl !== v ? `${v}:${lbl}` : v,
        };
      });
  }

  // Fallback source: `extra.picklistValues` (e.g. legacy metadata or test fixtures).
  if ((dtype === "picklist" || dtype === "multipicklist" || extra.picklistValues?.length) && extra.picklistValues?.length) {
    const active = extra.picklistValues.filter((p) => p && p.value && p.active !== false);
    if (active.length > 0) {
      return active.map((p) => ({
        value: p.value,
        label: p.label && p.label !== p.value ? `${p.value}:${p.label}` : p.value,
      }));
    }
  }
  return null;
}

/**
 * Formats a Salesforce `RecordTypeId` cell value as `<id>:<developerName>`.
 * Returns `null` if the column is not `RecordTypeId` or no matching RecordType is loaded.
 */
export function formatSalesforceRecordTypeIdDisplay(section: Pick<TestSheetSection, "columns" | "salesforceRecordTypes">, colIndex: number | undefined, value: CellValue): string | null {
  if (colIndex === undefined || typeof value !== "string" || !value.trim()) return null;
  const colName = (section.columns[colIndex] ?? "").trim().toLowerCase();
  if (colName !== "recordtypeid" || !section.salesforceRecordTypes?.length) return null;
  const raw = value.trim();
  const rt = section.salesforceRecordTypes.find((r) => r.id === raw || (raw.length === 15 && r.id.startsWith(raw)));
  if (!rt || !rt.developerName) return null;
  return `${raw}:${rt.developerName}`;
}

/**
 * Normalizes a Salesforce `TestSheetSection` in-place:
 * 1. Strips dotted columns belonging to other related objects (so each section
 *    strictly contains only its own object's fields).
 * 2. Moves `Id` to column index `0` and ensures it is ALWAYS visible.
 * 3. Remaps all ordinal metadata arrays, rows, and index lists accordingly.
 */
export function normalizeSalesforceSectionColumns(section: TestSheetSection, options: { stripDotted?: boolean; stripColumns?: readonly string[] } = { stripDotted: true }): void {
  const cols = section.columns;
  if (cols.length === 0) return;

  const stripDotted = options.stripDotted !== false;
  const stripLower = new Set((options.stripColumns ?? []).map((c) => c.trim().toLowerCase()));
  const oldBackendHidden = new Set(section.hiddenColumnIndexes);
  const oldUserHidden = new Set(section.userHiddenColumnIndexes);
  const oldReadOnly = new Set(section.salesforceReadOnlyColumnIndexes ?? []);

  const keptIndexes: number[] = [];
  for (let i = 0; i < cols.length; i += 1) {
    const name = cols[i] ?? "";
    if (stripDotted && name.includes(".")) continue;
    if (stripLower.has(name.trim().toLowerCase())) continue;
    keptIndexes.push(i);
  }

  // Always move `Id` to position 0.
  const idPos = keptIndexes.findIndex((idx) => (cols[idx] ?? "").toLowerCase() === "id");
  if (idPos > 0) {
    const [idOldIdx] = keptIndexes.splice(idPos, 1);
    keptIndexes.unshift(idOldIdx!);
  }

  const unchanged = keptIndexes.length === cols.length && keptIndexes.every((oldIdx, newIdx) => oldIdx === newIdx);
  if (unchanged) {
    if (idPos === 0) {
      section.hiddenColumnIndexes = section.hiddenColumnIndexes.filter((idx) => idx !== 0);
      section.userHiddenColumnIndexes = section.userHiddenColumnIndexes.filter((idx) => idx !== 0);
    }
    return;
  }

  section.columns = keptIndexes.map((idx) => cols[idx]!);
  section.columnTypes = keptIndexes.map((idx) => section.columnTypes[idx] ?? "");
  if (section.columnComments) {
    section.columnComments = keptIndexes.map((idx) => section.columnComments?.[idx]);
  }
  if (section.columnTypeLabels) {
    section.columnTypeLabels = keptIndexes.map((idx) => section.columnTypeLabels?.[idx]);
  }
  if (section.editability.sourceColumns) {
    section.editability.sourceColumns = keptIndexes.map((idx) => section.editability.sourceColumns?.[idx]);
  }
  section.baselineRows = section.baselineRows.map((row) => keptIndexes.map((idx) => row[idx] ?? null));
  section.workingRows = section.workingRows.map((row) => keptIndexes.map((idx) => row[idx] ?? null));
  section.newRows = section.newRows.map((row) => keptIndexes.map((idx) => row[idx] ?? null));

  const nextBackendHidden: number[] = [];
  const nextUserHidden: number[] = [];
  const nextReadOnly: number[] = [];
  keptIndexes.forEach((oldIdx, newIdx) => {
    const isId = (cols[oldIdx] ?? "").toLowerCase() === "id";
    if (!isId && oldBackendHidden.has(oldIdx)) nextBackendHidden.push(newIdx);
    if (!isId && oldUserHidden.has(oldIdx)) nextUserHidden.push(newIdx);
    if (oldReadOnly.has(oldIdx)) nextReadOnly.push(newIdx);
  });

  section.hiddenColumnIndexes = nextBackendHidden;
  section.userHiddenColumnIndexes = nextUserHidden;
  section.salesforceReadOnlyColumnIndexes = nextReadOnly;
}
