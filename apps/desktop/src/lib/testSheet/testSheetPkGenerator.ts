import { uuid } from "@/lib/common/utils";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { DataGridColumnInfo } from "@/lib/dataGrid/dataGridSql";
import { getSectionPrimaryKeyColumnIndexes } from "@/lib/testSheet/testSheetSelection";
import type { TestSheetSection } from "@/types/testSheet";

const UUID_HYPHEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_COMPACT_RE = /^[0-9a-f]{32}$/i;
const PREFIX_NUM_RE = /^([A-Za-z_-]+)(\d+)$/;
const NUMERIC_TYPE_RE = /\b(int|integer|bigint|smallint|tinyint|mediumint|serial|bigserial|smallserial|number|numeric|decimal)\b/i;
const CHAR_LEN_RE = /\((\d+)\)/;

function isEmptyPkValue(value: CellValue | undefined): boolean {
  if (value === null || value === undefined) return true;
  return typeof value === "string" && value.trim() === "";
}

function isUpperHexSample(samples: readonly string[]): boolean {
  const letters = samples.join("").replace(/[^a-fA-F]/g, "");
  return letters.length > 0 && letters === letters.toUpperCase();
}

function extractMaxLength(dataType: string | undefined): number | undefined {
  if (!dataType) return undefined;
  const m = CHAR_LEN_RE.exec(dataType);
  if (!m?.[1]) return undefined;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function randomAlnum(length: number): string {
  const raw = (uuid().replace(/-/g, "") + uuid().replace(/-/g, "")).slice(0, Math.max(1, length));
  return raw;
}

type PkNextGenerator = () => CellValue;

function buildPkColumnGenerator(existingValues: readonly CellValue[], colInfo: DataGridColumnInfo | undefined, colType: string | undefined): PkNextGenerator {
  const usedKeys = new Set<string>();
  const nonEmpty: CellValue[] = [];
  for (const v of existingValues) {
    if (!isEmptyPkValue(v)) {
      nonEmpty.push(v);
      usedKeys.add(String(v));
    }
  }

  const nextUnique = (produce: () => CellValue): CellValue => {
    for (let attempt = 0; attempt < 10_000; attempt += 1) {
      const candidate = produce();
      const key = String(candidate);
      if (!usedKeys.has(key)) {
        usedKeys.add(key);
        return candidate;
      }
    }
    const fallback = uuid();
    usedKeys.add(fallback);
    return fallback;
  };

  const strSamples = nonEmpty.filter((v): v is string => typeof v === "string").map((s) => s.trim());
  const effectiveType = colInfo?.data_type || colType || "";
  const maxLen = extractMaxLength(effectiveType);

  // 1. Standard hyphenated UUID (e.g. 003875e7-3e7b-4128-9aa4-356c90578545)
  if (strSamples.length > 0 && strSamples.every((s) => UUID_HYPHEN_RE.test(s))) {
    const upper = isUpperHexSample(strSamples);
    return () => nextUnique(() => (upper ? uuid().toUpperCase() : uuid()));
  }

  // 2. Compact 32-char hex UUID (no hyphens)
  if (strSamples.length > 0 && strSamples.every((s) => UUID_COMPACT_RE.test(s))) {
    const upper = isUpperHexSample(strSamples);
    return () =>
      nextUnique(() => {
        const compact = uuid().replace(/-/g, "");
        return upper ? compact.toUpperCase() : compact;
      });
  }

  // 3. Numeric / integer sequence (1, 2, 3 or zero-padded "0001", "0002")
  const allNumeric = nonEmpty.length > 0 && nonEmpty.every((v) => (typeof v === "number" && Number.isSafeInteger(v)) || (typeof v === "string" && /^\d+$/.test(v.trim())));
  if (allNumeric) {
    const hasNumberType = nonEmpty.some((v) => typeof v === "number") || NUMERIC_TYPE_RE.test(effectiveType);
    const maxPaddedLen = strSamples.reduce((acc, s) => (s.startsWith("0") && s.length > 1 ? Math.max(acc, s.length) : acc), 0);
    let currentMax = nonEmpty.reduce<number>((acc, v) => {
      const n = typeof v === "number" ? v : Number.parseInt(String(v).trim(), 10);
      return Number.isSafeInteger(n) && n > acc ? n : acc;
    }, 0);
    return () =>
      nextUnique(() => {
        currentMax += 1;
        if (hasNumberType && maxPaddedLen === 0) return currentMax;
        if (maxPaddedLen > 0) return String(currentMax).padStart(maxPaddedLen, "0");
        return typeof nonEmpty[0] === "number" ? currentMax : String(currentMax);
      });
  }

  // 4. Prefix + number sequence (e.g. USR_001 -> USR_002, FAC-010 -> FAC-011)
  if (strSamples.length > 0) {
    const parsed = strSamples.map((s) => PREFIX_NUM_RE.exec(s));
    if (parsed.every((m): m is RegExpExecArray => Boolean(m)) && new Set(parsed.map((m) => m![1])).size === 1) {
      const prefix = parsed[0]![1]!;
      const padLen = parsed.reduce((acc, m) => Math.max(acc, m![2]!.length), 0);
      let maxSuffix = parsed.reduce((acc, m) => Math.max(acc, Number.parseInt(m![2]!, 10)), 0);
      return () =>
        nextUnique(() => {
          maxSuffix += 1;
          const suffix = String(maxSuffix).padStart(padLen, "0");
          const candidate = `${prefix}${suffix}`;
          return maxLen && candidate.length > maxLen ? randomAlnum(maxLen) : candidate;
        });
    }
  }

  // 5. Fallback using column schema type when table had 0 rows or arbitrary strings
  if (NUMERIC_TYPE_RE.test(effectiveType) && nonEmpty.length === 0) {
    let seq = 0;
    return () =>
      nextUnique(() => {
        seq += 1;
        return seq;
      });
  }

  if (maxLen !== undefined && maxLen < 36) {
    const targetLen = Math.min(maxLen, strSamples[0]?.length && strSamples[0].length <= maxLen ? Math.max(8, strSamples[0].length) : maxLen);
    return () => nextUnique(() => randomAlnum(targetLen));
  }

  return () => nextUnique(() => uuid());
}

export interface PreparedNewRowsWithAutoPks {
  resolvedNewRows: CellValue[][];
  generatedPkEdits: Record<number, Record<number, CellValue>>;
  generatedCount: number;
}

/**
 * Fills empty primary-key cells in draft `newRows` using values inferred from
 * existing primary-key formatting (UUID v4, compact hex UUID, integer/padded
 * sequence, prefix+number, etc.) without mutating the section's draft rows until commit.
 */
export function resolveNewRowsWithAutoPrimaryKeys(section: Pick<TestSheetSection, "columns" | "columnTypes" | "hiddenColumnIndexes" | "workingRows" | "dirtyRows" | "newRows" | "editability">): PreparedNewRowsWithAutoPks {
  const resolvedNewRows = section.newRows.map((row) => [...row]);
  const generatedPkEdits: Record<number, Record<number, CellValue>> = {};
  let generatedCount = 0;

  if (resolvedNewRows.length === 0) {
    return { resolvedNewRows, generatedPkEdits, generatedCount };
  }

  const pkIndexes = getSectionPrimaryKeyColumnIndexes(section);
  if (pkIndexes.size === 0) {
    return { resolvedNewRows, generatedPkEdits, generatedCount };
  }

  const columnsMeta = section.editability.tableMeta?.columns ?? [];

  for (const colIdx of pkIndexes) {
    const needsGeneration = resolvedNewRows.some((row) => isEmptyPkValue(row[colIdx]));
    if (!needsGeneration) continue;

    const existingValues: CellValue[] = [];
    for (let r = 0; r < section.workingRows.length; r += 1) {
      const dirty = section.dirtyRows[r];
      const val = dirty && Object.prototype.hasOwnProperty.call(dirty, colIdx) ? dirty[colIdx] : section.workingRows[r]?.[colIdx];
      if (val !== undefined) existingValues.push(val);
    }
    for (const row of resolvedNewRows) {
      const val = row[colIdx];
      if (!isEmptyPkValue(val)) existingValues.push(val!);
    }

    const physicalName = (section.editability.sourceColumns?.[colIdx] ?? section.columns[colIdx] ?? "").toLowerCase();
    const colInfo = columnsMeta.find((c) => c.name.toLowerCase() === physicalName);
    const colType = section.columnTypes[colIdx];
    const generateNext = buildPkColumnGenerator(existingValues, colInfo, colType);

    for (let rowIdx = 0; rowIdx < resolvedNewRows.length; rowIdx += 1) {
      const row = resolvedNewRows[rowIdx]!;
      if (!isEmptyPkValue(row[colIdx])) continue;
      const generated = generateNext();
      row[colIdx] = generated;
      if (!generatedPkEdits[rowIdx]) generatedPkEdits[rowIdx] = {};
      generatedPkEdits[rowIdx][colIdx] = generated;
      generatedCount += 1;
    }
  }

  return { resolvedNewRows, generatedPkEdits, generatedCount };
}
