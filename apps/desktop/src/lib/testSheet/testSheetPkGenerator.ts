import { uuid } from "@/lib/common/utils";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { DataGridColumnInfo } from "@/lib/dataGrid/dataGridSql";
import { getSectionPrimaryKeyColumnIndexes } from "@/lib/testSheet/testSheetSelection";
import type { TestSheetSection } from "@/types/testSheet";

const UUID_HYPHEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_COMPACT_RE = /^[0-9a-f]{32}$/i;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const PREFIX_UUID_RE = /^([A-Za-z0-9_-]+[_-])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const DATE_SEQ_RE = /^(.*?)((?:19|20)\d{2}(?:[-_]?\d{2}[-_]?\d{2}))([-_]?)(\d{2,})$/;
const PREFIX_NUM_RE = /^([A-Za-z_-]+)(\d+)$/;
const NUMERIC_TYPE_RE = /\b(int|integer|bigint|smallint|tinyint|mediumint|serial|bigserial|smallserial|number|numeric|decimal)\b/i;
const CHAR_LEN_RE = /\((\d+)\)/;
const ULID_ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function isEmptyPkValue(value: CellValue | undefined): boolean {
  if (value === null || value === undefined) return true;
  return typeof value === "string" && value.trim() === "";
}

function isUpperHexSample(samples: readonly string[]): boolean {
  const letters = samples.join("").replace(/[^a-fA-F]/g, "");
  return letters.length > 0 && letters === letters.toUpperCase();
}

function isUpperAlphaSample(samples: readonly string[]): boolean {
  const letters = samples.join("").replace(/[^a-zA-Z]/g, "");
  return letters.length > 0 && letters === letters.toUpperCase();
}

function extractMaxLength(dataType: string | undefined): number | undefined {
  if (!dataType) return undefined;
  const m = CHAR_LEN_RE.exec(dataType);
  if (!m?.[1]) return undefined;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function matchesMajority<T>(samples: readonly T[], predicate: (item: T) => boolean): T[] {
  if (samples.length === 0) return [];
  const matched = samples.filter(predicate);
  const threshold = samples.length <= 2 ? samples.length : Math.ceil(samples.length * 0.8);
  return matched.length >= threshold ? matched : [];
}

function randomFromAlphabet(length: number, alphabet: string): string {
  const bytes = new Uint8Array(Math.max(1, length));
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return out;
}

function generateUlid(lowercase: boolean): string {
  let time = Date.now();
  let timeChars = "";
  for (let i = 0; i < 10; i += 1) {
    const mod = time % 32;
    timeChars = ULID_ENCODING[mod]! + timeChars;
    time = Math.floor(time / 32);
  }
  const randChars = randomFromAlphabet(16, ULID_ENCODING);
  const id = timeChars + randChars;
  return lowercase ? id.toLowerCase() : id;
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
  const uuidSamples = matchesMajority(strSamples, (s) => UUID_HYPHEN_RE.test(s));
  if (uuidSamples.length > 0) {
    const upper = isUpperHexSample(uuidSamples);
    return () => nextUnique(() => (upper ? uuid().toUpperCase() : uuid()));
  }

  // 2. Compact 32-char hex UUID (no hyphens)
  const compactUuidSamples = matchesMajority(strSamples, (s) => UUID_COMPACT_RE.test(s));
  if (compactUuidSamples.length > 0) {
    const upper = isUpperHexSample(compactUuidSamples);
    return () =>
      nextUnique(() => {
        const compact = uuid().replace(/-/g, "");
        return upper ? compact.toUpperCase() : compact;
      });
  }

  // 3. ULID (26-char Crockford Base32)
  const ulidSamples = matchesMajority(strSamples, (s) => ULID_RE.test(s) && !/^\d+$/.test(s));
  if (ulidSamples.length > 0) {
    const lowercase = !isUpperAlphaSample(ulidSamples);
    return () => nextUnique(() => generateUlid(lowercase));
  }

  // 4. Prefix + hyphenated UUID (e.g. usr_003875e7-3e7b-4128-9aa4-356c90578545)
  if (strSamples.length > 0) {
    const prefixUuidParsed = strSamples.map((s) => PREFIX_UUID_RE.exec(s)).filter((m): m is RegExpExecArray => Boolean(m));
    if (prefixUuidParsed.length >= (strSamples.length <= 2 ? strSamples.length : Math.ceil(strSamples.length * 0.8))) {
      const counts = new Map<string, number>();
      for (const m of prefixUuidParsed) {
        counts.set(m[1]!, (counts.get(m[1]!) ?? 0) + 1);
      }
      const bestPrefix = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? prefixUuidParsed[0]![1]!;
      const upper = isUpperHexSample(prefixUuidParsed.map((m) => m[2]!));
      return () =>
        nextUnique(() => {
          const id = upper ? uuid().toUpperCase() : uuid();
          const candidate = `${bestPrefix}${id}`;
          return maxLen && candidate.length > maxLen ? randomAlnum(maxLen) : candidate;
        });
    }
  }

  // 5. Date + sequence (e.g. 20261224-0001, ORD-20261224-001, 202612240001)
  if (strSamples.length > 0) {
    const dateParsed = strSamples.map((s) => DATE_SEQ_RE.exec(s)).filter((m): m is RegExpExecArray => Boolean(m) && (m![1]!.length > 0 || m![3]!.length > 0 || m![4]!.length >= 3));
    if (dateParsed.length >= (strSamples.length <= 2 ? strSamples.length : Math.ceil(strSamples.length * 0.8))) {
      let bestMatch = dateParsed[0]!;
      let maxDateKey = bestMatch[2]!.replace(/[-_]/g, "");
      for (const m of dateParsed) {
        const dKey = m[2]!.replace(/[-_]/g, "");
        if (dKey > maxDateKey) {
          maxDateKey = dKey;
          bestMatch = m;
        }
      }
      const prefix = bestMatch[1]!;
      const dateStr = bestMatch[2]!;
      const sep = bestMatch[3]!;
      const sameDateMatches = dateParsed.filter((m) => m[1] === prefix && m[2] === dateStr && m[3] === sep);
      const padLen = sameDateMatches.reduce((acc, m) => Math.max(acc, m[4]!.length), bestMatch[4]!.length);
      let maxSeq = sameDateMatches.reduce<bigint>((acc, m) => {
        const n = BigInt(m[4]!);
        return n > acc ? n : acc;
      }, 0n);
      return () =>
        nextUnique(() => {
          maxSeq += 1n;
          const suffix = maxSeq.toString().padStart(padLen, "0");
          const candidate = `${prefix}${dateStr}${sep}${suffix}`;
          return maxLen && candidate.length > maxLen ? randomAlnum(maxLen) : candidate;
        });
    }
  }

  // 6. Numeric / BigInt / Snowflake sequence (1, 2, 3, "0001", or 18-digit Snowflake IDs)
  const numericSamples = matchesMajority(nonEmpty, (v) => (typeof v === "number" && Number.isSafeInteger(v)) || (typeof v === "string" && /^\d+$/.test(v.trim())));
  if (numericSamples.length > 0) {
    const hasNumberType = numericSamples.some((v) => typeof v === "number") || NUMERIC_TYPE_RE.test(effectiveType);
    const numStrSamples = numericSamples.filter((v): v is string => typeof v === "string").map((s) => s.trim());
    const maxPaddedLen = numStrSamples.reduce((acc, s) => (s.startsWith("0") && s.length > 1 ? Math.max(acc, s.length) : acc), 0);
    let currentMax = numericSamples.reduce<bigint>((acc, v) => {
      const n = BigInt(typeof v === "number" ? String(v) : String(v).trim());
      return n > acc ? n : acc;
    }, 0n);
    return () =>
      nextUnique(() => {
        currentMax += 1n;
        if (maxPaddedLen > 0) return currentMax.toString().padStart(maxPaddedLen, "0");
        if (hasNumberType && currentMax <= BigInt(Number.MAX_SAFE_INTEGER) && typeof numericSamples[0] === "number") {
          return Number(currentMax);
        }
        if (hasNumberType && currentMax <= BigInt(Number.MAX_SAFE_INTEGER) && numStrSamples.length === 0) {
          return Number(currentMax);
        }
        if (typeof numericSamples[0] === "string" || currentMax > BigInt(Number.MAX_SAFE_INTEGER)) {
          return currentMax.toString();
        }
        return Number(currentMax);
      });
  }

  // 7. Prefix + number sequence (e.g. USR_001 -> USR_002, FAC-010 -> FAC-011)
  if (strSamples.length > 0) {
    const parsed = strSamples.map((s) => PREFIX_NUM_RE.exec(s)).filter((m): m is RegExpExecArray => Boolean(m));
    if (parsed.length >= (strSamples.length <= 2 ? strSamples.length : Math.ceil(strSamples.length * 0.8))) {
      const counts = new Map<string, number>();
      for (const m of parsed) {
        counts.set(m[1]!, (counts.get(m[1]!) ?? 0) + 1);
      }
      const prefix = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? parsed[0]![1]!;
      const samePrefix = parsed.filter((m) => m[1] === prefix);
      const padLen = samePrefix.reduce((acc, m) => Math.max(acc, m[2]!.length), 0);
      let maxSuffix = samePrefix.reduce<bigint>((acc, m) => {
        const n = BigInt(m[2]!);
        return n > acc ? n : acc;
      }, 0n);
      return () =>
        nextUnique(() => {
          maxSuffix += 1n;
          const suffix = maxSuffix.toString().padStart(padLen, "0");
          const candidate = `${prefix}${suffix}`;
          return maxLen && candidate.length > maxLen ? randomAlnum(maxLen) : candidate;
        });
    }
  }

  // 8. Fixed-length random alphanumeric / NanoID (e.g. 21-char NanoID or 10-char uppercase code)
  if (strSamples.length > 0) {
    const lenCounts = new Map<number, number>();
    for (const s of strSamples) {
      if (s.length >= 6 && s.length <= 32) {
        lenCounts.set(s.length, (lenCounts.get(s.length) ?? 0) + 1);
      }
    }
    const [modeLen, modeCount] = [...lenCounts.entries()].sort((a, b) => b[1] - a[1])[0] ?? [0, 0];
    const threshold = strSamples.length <= 2 ? strSamples.length : Math.ceil(strSamples.length * 0.8);
    if (modeLen >= 6 && modeCount >= threshold) {
      const sameLenSamples = strSamples.filter((s) => s.length === modeLen);
      if (sameLenSamples.every((s) => /^[A-Z0-9]+$/.test(s))) {
        return () => nextUnique(() => randomFromAlphabet(modeLen, "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"));
      }
      if (sameLenSamples.every((s) => /^[a-z0-9]+$/.test(s))) {
        return () => nextUnique(() => randomFromAlphabet(modeLen, "0123456789abcdefghijklmnopqrstuvwxyz"));
      }
      if (sameLenSamples.every((s) => /^[A-Za-z0-9]+$/.test(s))) {
        return () => nextUnique(() => randomFromAlphabet(modeLen, "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"));
      }
      if (sameLenSamples.every((s) => /^[A-Za-z0-9_-]+$/.test(s))) {
        return () => nextUnique(() => randomFromAlphabet(modeLen, "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-"));
      }
    }
  }

  // 9. Fallback using column schema type when table had 0 rows or arbitrary strings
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

export interface PreparedFullSyncRowsWithAutoPks {
  resolvedRows: CellValue[][];
  generatedNewPkEdits: Record<number, Record<number, CellValue>>;
  generatedWorkingPkEdits: Record<number, Record<number, CellValue>>;
  generatedCount: number;
}

function collectExistingPkValues(section: Pick<TestSheetSection, "workingRows" | "dirtyRows" | "newRows">, extraRows: readonly CellValue[][], colIdx: number): CellValue[] {
  const existingValues: CellValue[] = [];
  for (let r = 0; r < section.workingRows.length; r += 1) {
    const dirty = section.dirtyRows[r];
    const val = dirty && Object.prototype.hasOwnProperty.call(dirty, colIdx) ? dirty[colIdx] : section.workingRows[r]?.[colIdx];
    if (!isEmptyPkValue(val)) existingValues.push(val!);
  }
  for (const row of extraRows) {
    const val = row[colIdx];
    if (!isEmptyPkValue(val)) existingValues.push(val!);
  }
  return existingValues;
}

/**
 * Fills empty primary-key cells in draft `newRows` using values inferred from
 * existing primary-key formatting (UUID v4, compact hex UUID, ULID, Snowflake/BigInt,
 * date+sequence, prefix+number, fixed-length random code) without mutating draft rows.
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

    const existingValues = collectExistingPkValues(section, resolvedNewRows, colIdx);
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

/**
 * Fills empty primary-key cells across ALL active screen rows in Full Sync mode
 * (both `workingRows` with cleared/empty PKs and `newRows`).
 */
export function resolveFullSyncRowsWithAutoPrimaryKeys(
  section: Pick<TestSheetSection, "columns" | "columnTypes" | "hiddenColumnIndexes" | "workingRows" | "dirtyRows" | "newRows" | "editability">,
  activeScreenRows: readonly CellValue[][],
  workingRowSourceIndexes: readonly number[],
): PreparedFullSyncRowsWithAutoPks {
  const resolvedRows = activeScreenRows.map((row) => [...row]);
  const generatedNewPkEdits: Record<number, Record<number, CellValue>> = {};
  const generatedWorkingPkEdits: Record<number, Record<number, CellValue>> = {};
  let generatedCount = 0;

  if (resolvedRows.length === 0) {
    return { resolvedRows, generatedNewPkEdits, generatedWorkingPkEdits, generatedCount };
  }

  const pkIndexes = getSectionPrimaryKeyColumnIndexes(section);
  if (pkIndexes.size === 0) {
    return { resolvedRows, generatedNewPkEdits, generatedWorkingPkEdits, generatedCount };
  }

  const columnsMeta = section.editability.tableMeta?.columns ?? [];
  const workingActiveCount = workingRowSourceIndexes.length;

  for (const colIdx of pkIndexes) {
    const needsGeneration = resolvedRows.some((row) => isEmptyPkValue(row[colIdx]));
    if (!needsGeneration) continue;

    const existingValues = collectExistingPkValues(section, resolvedRows, colIdx);
    const physicalName = (section.editability.sourceColumns?.[colIdx] ?? section.columns[colIdx] ?? "").toLowerCase();
    const colInfo = columnsMeta.find((c) => c.name.toLowerCase() === physicalName);
    const colType = section.columnTypes[colIdx];
    const generateNext = buildPkColumnGenerator(existingValues, colInfo, colType);

    for (let idx = 0; idx < resolvedRows.length; idx += 1) {
      const row = resolvedRows[idx]!;
      if (!isEmptyPkValue(row[colIdx])) continue;
      const generated = generateNext();
      row[colIdx] = generated;
      generatedCount += 1;
      if (idx < workingActiveCount) {
        const workingIdx = workingRowSourceIndexes[idx]!;
        if (!generatedWorkingPkEdits[workingIdx]) generatedWorkingPkEdits[workingIdx] = {};
        generatedWorkingPkEdits[workingIdx][colIdx] = generated;
      } else {
        const newRowIdx = idx - workingActiveCount;
        if (!generatedNewPkEdits[newRowIdx]) generatedNewPkEdits[newRowIdx] = {};
        generatedNewPkEdits[newRowIdx][colIdx] = generated;
      }
    }
  }

  return { resolvedRows, generatedNewPkEdits, generatedWorkingPkEdits, generatedCount };
}
