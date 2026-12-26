import type { CellValue } from "@/lib/dataGrid/cellValue";
import { uuid } from "@/lib/common/utils";
import type { TestSheetSession } from "@/types/testSheet";

export interface TestSheetSnapshotSection {
  title: string;
  tableName: string;
  columns: string[];
  workingRows: CellValue[][];
  newRows: CellValue[][];
}

export interface TestSheetScenarioSnapshot {
  id: string;
  name: string;
  createdAt: number;
  connectionId: string;
  database: string;
  sourceTitle: string;
  sections: TestSheetSnapshotSection[];
}

const STORAGE_KEY = "dbx:test-sheet:scenario-snapshots:v1";

function cloneRows(rows: readonly CellValue[][]): CellValue[][] {
  return rows.map((row) => [...row]);
}

function readAllRaw(): TestSheetScenarioSnapshot[] {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as TestSheetScenarioSnapshot[]) : [];
  } catch {
    return [];
  }
}

function writeAllRaw(items: TestSheetScenarioSnapshot[]) {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota errors gracefully
  }
}

export function listTestSheetSnapshots(filter?: { connectionId?: string; database?: string }): TestSheetScenarioSnapshot[] {
  const all = readAllRaw().sort((a, b) => b.createdAt - a.createdAt);
  if (!filter?.connectionId && !filter?.database) return all;
  return all.filter((item) => (!filter.connectionId || item.connectionId === filter.connectionId) && (!filter.database || item.database === filter.database));
}

export function createSnapshotFromSession(session: TestSheetSession, name: string): TestSheetScenarioSnapshot {
  const trimmed = name.trim() || `${session.sourceTitle} (${new Date().toLocaleTimeString()})`;
  const sections: TestSheetSnapshotSection[] = session.sections.map((sec) => {
    const deletedSet = new Set(sec.deletedRows);
    const mergedWorking: CellValue[][] = [];
    for (let r = 0; r < sec.workingRows.length; r += 1) {
      if (deletedSet.has(r)) continue;
      const row = [...(sec.workingRows[r] ?? [])];
      const dirty = sec.dirtyRows[r];
      if (dirty) {
        for (const [colKey, val] of Object.entries(dirty)) {
          row[Number(colKey)] = val;
        }
      }
      mergedWorking.push(row);
    }
    return {
      title: sec.title,
      tableName: sec.editability.tableMeta?.tableName ?? sec.title,
      columns: [...sec.columns],
      workingRows: mergedWorking,
      newRows: cloneRows(sec.newRows),
    };
  });

  return {
    id: uuid(),
    name: trimmed,
    createdAt: Date.now(),
    connectionId: session.connectionId,
    database: session.database,
    sourceTitle: session.sourceTitle,
    sections,
  };
}

export function saveTestSheetSnapshot(session: TestSheetSession, name: string): TestSheetScenarioSnapshot {
  const snapshot = createSnapshotFromSession(session, name);
  const all = readAllRaw();
  all.unshift(snapshot);
  writeAllRaw(all.slice(0, 50));
  return snapshot;
}

export function deleteTestSheetSnapshot(snapshotId: string): boolean {
  const all = readAllRaw();
  const next = all.filter((item) => item.id !== snapshotId);
  if (next.length === all.length) return false;
  writeAllRaw(next);
  return true;
}

export function getTestSheetSnapshot(snapshotId: string): TestSheetScenarioSnapshot | undefined {
  return readAllRaw().find((item) => item.id === snapshotId);
}
