import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { TestSheetDiffCellChange, TestSheetDiffMatchMode, TestSheetDiffRow, TestSheetSection, TestSheetSectionDiff } from "@/types/testSheet";

/**
 * Builds the effective rows currently displayed in Test Sheet for a section
 * (workingRows minus deletedRows, with dirtyRows cell edits applied, plus newRows).
 */
export function buildDisplayedRowsForDiff(section: Pick<TestSheetSection, "workingRows" | "dirtyRows" | "deletedRows" | "newRows">): CellValue[][] {
  const deleted = new Set(section.deletedRows);
  const rows: CellValue[][] = [];

  for (let r = 0; r < section.workingRows.length; r += 1) {
    if (deleted.has(r)) continue;
    const base = section.workingRows[r] ?? [];
    const dirty = section.dirtyRows[r];
    if (!dirty) {
      rows.push([...base]);
    } else {
      rows.push(base.map((val, c) => (Object.prototype.hasOwnProperty.call(dirty, c) ? (dirty[c] ?? null) : val)));
    }
  }

  for (const newRow of section.newRows) {
    rows.push([...newRow]);
  }

  return rows;
}

export interface ComputeTestSheetDiffOptions {
  baselineColumns: string[];
  baselineRows: CellValue[][];
  latestColumns: string[];
  latestRows: CellValue[][];
  hiddenColumnIndexes?: number[];
  keyColumns?: string[];
  customKeyColumns?: string[];
  computedAt?: number;
}

function normalizeCellValue(value: CellValue): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "object") return JSON.stringify(value);
  return `${typeof value}:${String(value)}`;
}

export function cellsEqual(a: CellValue, b: CellValue): boolean {
  if (a === b) return true;
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return false;
}

function visibleColumns(columns: string[], hiddenColumnIndexes: readonly number[]): string[] {
  const hidden = new Set(hiddenColumnIndexes);
  return columns.filter((_, idx) => !hidden.has(idx));
}

function rowToRecord(columns: string[], row: CellValue[]): Record<string, CellValue> {
  const record: Record<string, CellValue> = {};
  for (let i = 0; i < columns.length; i += 1) {
    record[columns[i]!] = row[i] ?? null;
  }
  return record;
}

function findColumnIndexCaseInsensitive(columns: string[], name: string): number {
  const exact = columns.indexOf(name);
  if (exact >= 0) return exact;
  const lower = name.toLowerCase();
  return columns.findIndex((col) => col.toLowerCase() === lower);
}

function resolveKeyColumns(baselineColumns: string[], latestColumns: string[], keyColumns: string[], customKeyColumns: string[]): { keys: string[]; mode: TestSheetDiffMatchMode } {
  const hasAll = (cols: string[]) => cols.length > 0 && cols.every((key) => findColumnIndexCaseInsensitive(baselineColumns, key) >= 0 && findColumnIndexCaseInsensitive(latestColumns, key) >= 0);

  if (hasAll(customKeyColumns)) {
    return { keys: customKeyColumns, mode: "custom-key" };
  }
  if (hasAll(keyColumns)) {
    return { keys: keyColumns, mode: "primary-key" };
  }
  return { keys: [], mode: "row-index" };
}

function buildCompositeKey(columns: string[], row: CellValue[], keys: string[]): string {
  return keys
    .map((key) => {
      const idx = findColumnIndexCaseInsensitive(columns, key);
      const val = idx >= 0 ? (row[idx] ?? null) : null;
      return `${key}=${normalizeCellValue(val)}`;
    })
    .join(" | ");
}

function buildKeyIndexMap(columns: string[], rows: CellValue[][], keys: string[]): Map<string, number> | null {
  const map = new Map<string, number>();
  for (let i = 0; i < rows.length; i += 1) {
    const composite = buildCompositeKey(columns, rows[i]!, keys);
    if (map.has(composite)) {
      return null;
    }
    map.set(composite, i);
  }
  return map;
}

/**
 * Computes row- and cell-level differences between a section's Export baseline
 * and a freshly executed result for the same SQL statement.
 */
export function computeTestSheetSectionDiff(options: ComputeTestSheetDiffOptions): TestSheetSectionDiff {
  const hidden = options.hiddenColumnIndexes ?? [];
  const baseVisCols = visibleColumns(options.baselineColumns, hidden);
  const latestVisCols = visibleColumns(options.latestColumns, hidden);
  const displayCols = Array.from(new Set([...baseVisCols, ...latestVisCols]));

  const resolved = resolveKeyColumns(options.baselineColumns, options.latestColumns, options.keyColumns ?? [], options.customKeyColumns ?? []);

  let matchMode: TestSheetDiffMatchMode = resolved.mode;
  let activeKeys = resolved.keys;

  let baseKeyMap: Map<string, number> | null = null;
  let latestKeyMap: Map<string, number> | null = null;

  if (activeKeys.length > 0) {
    baseKeyMap = buildKeyIndexMap(options.baselineColumns, options.baselineRows, activeKeys);
    latestKeyMap = buildKeyIndexMap(options.latestColumns, options.latestRows, activeKeys);
    if (!baseKeyMap || !latestKeyMap) {
      // Duplicate keys in result set: fall back to positional row alignment.
      matchMode = "row-index";
      activeKeys = [];
    }
  }

  const diffRows: TestSheetDiffRow[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let modifiedCount = 0;
  let unchangedCount = 0;

  if (matchMode !== "row-index" && baseKeyMap && latestKeyMap) {
    const matchedLatest = new Set<number>();

    for (let baseIdx = 0; baseIdx < options.baselineRows.length; baseIdx += 1) {
      const baseRow = options.baselineRows[baseIdx]!;
      const key = buildCompositeKey(options.baselineColumns, baseRow, activeKeys);
      const latestIdx = latestKeyMap.get(key);
      const baseRecord = rowToRecord(options.baselineColumns, baseRow);

      if (latestIdx === undefined) {
        removedCount += 1;
        diffRows.push({
          kind: "removed",
          keyLabel: key,
          baselineRowIndex: baseIdx,
          values: baseRecord,
          changes: {},
        });
        continue;
      }

      matchedLatest.add(latestIdx);
      const latestRow = options.latestRows[latestIdx]!;
      const latestRecord = rowToRecord(options.latestColumns, latestRow);
      const changes: Record<string, TestSheetDiffCellChange> = {};

      for (const col of displayCols) {
        const oldVal = baseRecord[col] ?? null;
        const newVal = latestRecord[col] ?? null;
        if (!cellsEqual(oldVal, newVal)) {
          changes[col] = { column: col, oldValue: oldVal, newValue: newVal };
        }
      }

      if (Object.keys(changes).length > 0) {
        modifiedCount += 1;
        diffRows.push({
          kind: "modified",
          keyLabel: key,
          baselineRowIndex: baseIdx,
          latestRowIndex: latestIdx,
          values: latestRecord,
          changes,
        });
      } else {
        unchangedCount += 1;
        diffRows.push({
          kind: "unchanged",
          keyLabel: key,
          baselineRowIndex: baseIdx,
          latestRowIndex: latestIdx,
          values: latestRecord,
          changes: {},
        });
      }
    }

    for (let latestIdx = 0; latestIdx < options.latestRows.length; latestIdx += 1) {
      if (matchedLatest.has(latestIdx)) continue;
      const latestRow = options.latestRows[latestIdx]!;
      const key = buildCompositeKey(options.latestColumns, latestRow, activeKeys);
      addedCount += 1;
      diffRows.push({
        kind: "added",
        keyLabel: key,
        latestRowIndex: latestIdx,
        values: rowToRecord(options.latestColumns, latestRow),
        changes: {},
      });
    }
  } else {
    const maxLen = Math.max(options.baselineRows.length, options.latestRows.length);
    for (let idx = 0; idx < maxLen; idx += 1) {
      const hasBase = idx < options.baselineRows.length;
      const hasLatest = idx < options.latestRows.length;
      const keyLabel = `#${idx + 1}`;

      if (hasBase && !hasLatest) {
        removedCount += 1;
        diffRows.push({
          kind: "removed",
          keyLabel,
          baselineRowIndex: idx,
          values: rowToRecord(options.baselineColumns, options.baselineRows[idx]!),
          changes: {},
        });
      } else if (!hasBase && hasLatest) {
        addedCount += 1;
        diffRows.push({
          kind: "added",
          keyLabel,
          latestRowIndex: idx,
          values: rowToRecord(options.latestColumns, options.latestRows[idx]!),
          changes: {},
        });
      } else {
        const baseRecord = rowToRecord(options.baselineColumns, options.baselineRows[idx]!);
        const latestRecord = rowToRecord(options.latestColumns, options.latestRows[idx]!);
        const changes: Record<string, TestSheetDiffCellChange> = {};

        for (const col of displayCols) {
          const oldVal = baseRecord[col] ?? null;
          const newVal = latestRecord[col] ?? null;
          if (!cellsEqual(oldVal, newVal)) {
            changes[col] = { column: col, oldValue: oldVal, newValue: newVal };
          }
        }

        if (Object.keys(changes).length > 0) {
          modifiedCount += 1;
          diffRows.push({
            kind: "modified",
            keyLabel,
            baselineRowIndex: idx,
            latestRowIndex: idx,
            values: latestRecord,
            changes,
          });
        } else {
          unchangedCount += 1;
          diffRows.push({
            kind: "unchanged",
            keyLabel,
            baselineRowIndex: idx,
            latestRowIndex: idx,
            values: latestRecord,
            changes: {},
          });
        }
      }
    }
  }

  return {
    computedAt: options.computedAt ?? Date.now(),
    latestColumns: displayCols,
    latestRows: options.latestRows,
    matchMode,
    keyColumns: activeKeys,
    addedCount,
    removedCount,
    modifiedCount,
    unchangedCount,
    rows: diffRows,
  };
}
