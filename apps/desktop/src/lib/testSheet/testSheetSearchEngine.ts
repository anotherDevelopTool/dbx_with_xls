import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { QueryResult } from "@/types/database";

export interface SearchEngineMappingColumn {
  name: string;
  data_type?: string | null;
}

export interface ParsedSearchEngineRequest {
  isRest: boolean;
  method?: string;
  path?: string;
  indexName?: string;
  endpoint?: string;
  bodyText?: string;
}

export interface SearchEngineStatementRange {
  sql: string;
  from: number;
  to: number;
  title: string;
}

export interface SearchEngineSchemaProjection {
  columns: string[];
  columnTypes: string[];
  columnTypeLabels: Array<string | undefined>;
  rows: CellValue[][];
  totalRows?: number;
}

const REST_LINE_RE = /^(GET|POST|PUT|DELETE|HEAD)\s+(\S+)\s*$/i;
const REST_HEADER_RE = /^\s*(GET|POST|PUT|DELETE|HEAD)\s+(\S+)(?:\r?\n([\s\S]*))?$/i;

export function isSearchEngineDatabaseType(dbType?: string | null): boolean {
  const norm = (dbType ?? "").toLowerCase();
  return norm === "elasticsearch" || norm === "easysearch" || norm === "opensearch";
}

/**
 * Extracts index name and REST metadata from an OpenSearch / Elasticsearch
 * Dev-Console REST request (`GET /orders/_search\n{...}`) or SQL statement
 * (`SELECT * FROM orders`).
 */
export function parseSearchEngineRequest(raw: string): ParsedSearchEngineRequest {
  const trimmed = raw.trim();
  const restMatch = REST_HEADER_RE.exec(trimmed);
  if (restMatch) {
    const method = restMatch[1]!.toUpperCase();
    const rawPath = restMatch[2]!;
    const bodyText = (restMatch[3] ?? "").trim();
    const pathWithoutQuery = rawPath.split("?")[0] ?? rawPath;
    const segments = pathWithoutQuery.replace(/^\/+/, "").split("/").filter(Boolean);

    let indexName: string | undefined;
    let endpoint: string | undefined;
    if (segments.length >= 2) {
      if (!segments[0]!.startsWith("_")) {
        indexName = segments[0];
        endpoint = segments[1];
      } else {
        endpoint = segments[0];
      }
    } else if (segments.length === 1) {
      if (segments[0]!.startsWith("_")) {
        endpoint = segments[0];
      } else {
        indexName = segments[0];
      }
    }

    return {
      isRest: true,
      method,
      path: rawPath,
      indexName,
      endpoint,
      bodyText,
    };
  }

  // Fallback for OpenSearch / Elasticsearch SQL (`SELECT ... FROM index_name`)
  const fromMatch = /\bFROM\s+["`]?([A-Za-z0-9_.*-]+)["`]?/i.exec(trimmed);
  return {
    isRest: false,
    indexName: fromMatch?.[1],
  };
}

/**
 * Splits a multi-request OpenSearch / Elasticsearch Dev-Console script into
 * individual request blocks. Returns `null` when the script does not use REST
 * verb headers (so callers fall back to SQL statement splitting).
 */
export function splitSearchEngineRestStatements(raw: string): SearchEngineStatementRange[] | null {
  const lines = raw.split(/\r?\n/);
  const starts: Array<{ lineIdx: number; offset: number }> = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (REST_LINE_RE.test(trimmed)) {
      starts.push({ lineIdx: i, offset });
    }
    offset += line.length + 1;
  }

  if (starts.length === 0) return null;

  const ranges: SearchEngineStatementRange[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const startOffset = starts[i]!.offset;
    const endOffset = i + 1 < starts.length ? starts[i + 1]!.offset : raw.length;
    const chunk = raw.slice(startOffset, endOffset).trim();
    if (!chunk) continue;
    const parsed = parseSearchEngineRequest(chunk);
    const title = parsed.indexName || parsed.path || `Search #${ranges.length + 1}`;
    ranges.push({
      sql: chunk,
      from: startOffset,
      to: endOffset,
      title,
    });
  }
  return ranges;
}

/**
 * Injects `from`, `size`, and `track_total_hits: true` into an OpenSearch /
 * Elasticsearch `_search` REST DSL request for pagination without an extra
 * `COUNT(*)` round-trip.
 */
export function buildSearchEnginePaginatedRequest(raw: string, page: number, pageSize: number): { sqlToExecute: string; isSearchRest: boolean } {
  const parsed = parseSearchEngineRequest(raw);
  if (!parsed.isRest || !parsed.method || !parsed.path) {
    return { sqlToExecute: raw, isSearchRest: false };
  }

  const endpoint = (parsed.endpoint ?? "").toLowerCase();
  if (endpoint !== "_search") {
    return { sqlToExecute: raw, isSearchRest: false };
  }

  let bodyObj: Record<string, unknown> = {};
  if (parsed.bodyText) {
    try {
      const candidate = JSON.parse(parsed.bodyText);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        bodyObj = { ...(candidate as Record<string, unknown>) };
      } else {
        return { sqlToExecute: raw, isSearchRest: true };
      }
    } catch {
      // Unparseable JSON body: pass through untouched so the server reports the exact syntax error.
      return { sqlToExecute: raw, isSearchRest: true };
    }
  }

  const safePage = Math.max(1, Math.floor(page));
  const safeSize = Math.max(1, Math.floor(pageSize));
  bodyObj.from = (safePage - 1) * safeSize;
  bodyObj.size = safeSize;
  if (bodyObj.track_total_hits === undefined) {
    bodyObj.track_total_hits = true;
  }

  return {
    sqlToExecute: `${parsed.method} ${parsed.path}\n${JSON.stringify(bodyObj, null, 2)}`,
    isSearchRest: true,
  };
}

interface NormalizedDoc {
  _id?: CellValue;
  _index?: CellValue;
  _score?: CellValue;
  source: Record<string, unknown>;
}

function parseTotalHits(total: unknown): number | undefined {
  if (typeof total === "number" && Number.isFinite(total)) return total;
  if (total && typeof total === "object") {
    const val = (total as Record<string, unknown>).value;
    if (typeof val === "number" && Number.isFinite(val)) return val;
  }
  return undefined;
}

function extractDocsFromRawBody(rawBody: string): { docs: NormalizedDoc[]; totalRows?: number } | null {
  try {
    const body = JSON.parse(rawBody) as Record<string, unknown>;
    if (!body || typeof body !== "object") return null;

    // Standard `_search` response
    const hitsObj = body.hits as Record<string, unknown> | undefined;
    if (hitsObj && Array.isArray(hitsObj.hits)) {
      const docs: NormalizedDoc[] = [];
      for (const hit of hitsObj.hits) {
        if (!hit || typeof hit !== "object") continue;
        const h = hit as Record<string, unknown>;
        const src = h._source && typeof h._source === "object" && !Array.isArray(h._source) ? (h._source as Record<string, unknown>) : {};
        docs.push({
          _id: (h._id ?? null) as CellValue,
          _index: (h._index ?? null) as CellValue,
          _score: (h._score ?? null) as CellValue,
          source: src,
        });
      }
      return { docs, totalRows: parseTotalHits(hitsObj.total) };
    }

    // Single `_doc/{id}` response
    if (body._source && typeof body._source === "object" && !Array.isArray(body._source)) {
      return {
        docs: [
          {
            _id: (body._id ?? null) as CellValue,
            _index: (body._index ?? null) as CellValue,
            source: body._source as Record<string, unknown>,
          },
        ],
        totalRows: 1,
      };
    }

    // `_mget` response
    if (Array.isArray(body.docs)) {
      const docs: NormalizedDoc[] = [];
      for (const entry of body.docs) {
        if (!entry || typeof entry !== "object") continue;
        const e = entry as Record<string, unknown>;
        if (e.found === false) continue;
        const src = e._source && typeof e._source === "object" && !Array.isArray(e._source) ? (e._source as Record<string, unknown>) : {};
        docs.push({
          _id: (e._id ?? null) as CellValue,
          _index: (e._index ?? null) as CellValue,
          source: src,
        });
      }
      return { docs, totalRows: docs.length };
    }
  } catch {
    // ignore invalid JSON
  }
  return null;
}

function tryParseJsonObjectCell(val: CellValue): unknown {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

function extractDocsFromQueryResultRows(result: QueryResult): NormalizedDoc[] {
  const cols = result.columns ?? [];
  const rows = (result.rows ?? []) as CellValue[][];
  const docs: NormalizedDoc[] = [];

  for (const row of rows) {
    const doc: NormalizedDoc = { source: {} };
    for (let i = 0; i < cols.length; i += 1) {
      const col = cols[i]!;
      const cell = row[i] ?? null;
      if (col === "_id") {
        doc._id = cell;
      } else if (col === "_index") {
        doc._index = cell;
      } else if (col === "_score") {
        doc._score = cell;
      } else if (col === "_source") {
        const parsed = tryParseJsonObjectCell(cell);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          Object.assign(doc.source, parsed as Record<string, unknown>);
        }
      } else {
        doc.source[col] = tryParseJsonObjectCell(cell);
      }
    }
    docs.push(doc);
  }
  return docs;
}

function collectDynamicLeafPaths(obj: Record<string, unknown>, nestedPaths: Set<string>, prefix = "", out: string[] = [], depth = 0): string[] {
  for (const [key, val] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (nestedPaths.has(path) || Array.isArray(val) || depth >= 5) {
      out.push(path);
    } else if (val && typeof val === "object") {
      const subObj = val as Record<string, unknown>;
      if (Object.keys(subObj).length === 0) {
        out.push(path);
      } else {
        collectDynamicLeafPaths(subObj, nestedPaths, path, out, depth + 1);
      }
    } else {
      out.push(path);
    }
  }
  return out;
}

function readDottedPath(source: Record<string, unknown>, dottedPath: string): unknown {
  if (Object.prototype.hasOwnProperty.call(source, dottedPath)) {
    return source[dottedPath];
  }
  const parts = dottedPath.split(".");
  let current: unknown = source;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== "object" || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function toGridCellValue(val: unknown): CellValue {
  if (val === undefined || val === null) return null;
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") return val;
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

/**
 * Projects OpenSearch / Elasticsearch JSON documents (`_source` hits or tabular
 * rows with JSON-string object cells) into a flat, schema-typed table using
 * the index's `_mapping` columns:
 * - Orders & types columns from `_mapping` (`date`, `keyword`, `long`, etc.).
 * - Expands nested `object` properties into dotted leaf columns (`user.name`).
 * - Deduplicates `.keyword` / `.raw` multi-field sub-fields when the parent
 *   scalar field already exists.
 * - Keeps `nested` array fields as single JSON cells and appends any dynamic
 *   unmapped fields so zero data is lost.
 */
export function projectSearchEngineResultWithSchema(result: QueryResult, mappingColumns: readonly SearchEngineMappingColumn[]): SearchEngineSchemaProjection | null {
  const fromRaw = result.elasticsearch_raw_body ? extractDocsFromRawBody(result.elasticsearch_raw_body) : null;
  const docs = fromRaw ? fromRaw.docs : extractDocsFromQueryResultRows(result);
  const totalRows = fromRaw?.totalRows ?? (typeof result.affected_rows === "number" && result.affected_rows > 0 ? result.affected_rows : undefined);

  if (docs.length === 0 && mappingColumns.length === 0) {
    return null;
  }

  const typeByPath = new Map<string, string>();
  const nestedPaths = new Set<string>();
  const parentObjectPaths = new Set<string>();

  for (const col of mappingColumns) {
    const name = col.name;
    const dtype = (col.data_type || "unknown").toLowerCase();
    typeByPath.set(name, dtype);
    if (dtype === "nested") {
      nestedPaths.add(name);
    }
    const dot = name.lastIndexOf(".");
    if (dot > 0) {
      parentObjectPaths.add(name.slice(0, dot));
    }
  }

  // Filter schema columns to clean projected leaf fields:
  // 1. Skip pure `object` containers that have leaf children in the mapping.
  // 2. Skip children underneath `nested` array fields (keep the `nested` array field itself).
  // 3. Skip multi-field sub-fields (e.g. `title.keyword`, `name.raw`) whose parent is a scalar.
  const schemaLeafColumns: string[] = [];
  for (const col of mappingColumns) {
    const name = col.name;
    const dtype = (col.data_type || "unknown").toLowerCase();

    // Under a `nested` array path -> skip child leaf; parent array holds the JSON array.
    let insideNested = false;
    for (const np of nestedPaths) {
      if (name.startsWith(`${np}.`)) {
        insideNested = true;
        break;
      }
    }
    if (insideNested) continue;

    // Pure `object` container with leaf children -> skip container so leaf columns are shown instead.
    if (dtype === "object" && parentObjectPaths.has(name)) {
      continue;
    }

    // Multi-field sub-field (parent exists and is not `object`/`nested`, e.g. `text` -> `text.keyword`).
    const dot = name.lastIndexOf(".");
    if (dot > 0) {
      const parentName = name.slice(0, dot);
      const parentType = typeByPath.get(parentName);
      if (parentType && parentType !== "object" && parentType !== "nested") {
        continue;
      }
    }

    schemaLeafColumns.push(name);
  }

  const columns: string[] = [];
  const seen = new Set<string>();
  const pushCol = (name: string) => {
    if (!seen.has(name)) {
      seen.add(name);
      columns.push(name);
    }
  };

  // Always place `_id` first when present in hits so Diff & Linking have a stable primary key.
  const hasId = docs.some((d) => d._id !== undefined && d._id !== null);
  if (hasId) pushCol("_id");

  // Add schema-defined leaf columns.
  for (const col of schemaLeafColumns) {
    pushCol(col);
  }

  // Append any unmapped / dynamic fields present in actual documents.
  for (const doc of docs) {
    const dynamicPaths = collectDynamicLeafPaths(doc.source, nestedPaths);
    for (const p of dynamicPaths) {
      pushCol(p);
    }
  }

  if (columns.length === 0) return null;

  const rows: CellValue[][] = docs.map((doc) =>
    columns.map((col) => {
      if (col === "_id") return doc._id ?? null;
      if (col === "_index") return doc._index ?? null;
      if (col === "_score") return doc._score ?? null;
      return toGridCellValue(readDottedPath(doc.source, col));
    }),
  );

  const columnTypes: string[] = columns.map((col, idx) => {
    if (col === "_id" || col === "_index") return "keyword";
    if (col === "_score") return "float";
    const mapped = typeByPath.get(col);
    if (mapped) return mapped;
    // Infer fallback type from data
    for (const row of rows) {
      const v = row[idx];
      if (v === null || v === undefined) continue;
      if (typeof v === "boolean") return "boolean";
      if (typeof v === "number") return "double";
      return "text";
    }
    return "unknown";
  });

  const columnTypeLabels: Array<string | undefined> = columnTypes.map((t) => (t && t !== "unknown" ? t : undefined));

  return {
    columns,
    columnTypes,
    columnTypeLabels,
    rows,
    totalRows,
  };
}
