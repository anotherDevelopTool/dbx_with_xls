import type { CSSProperties } from "vue";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { TestSheetCellStyle, TestSheetSection, TestSheetVisualRange } from "@/types/testSheet";

export interface NormalizedVisualRange {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
}

export function normalizeVisualRange(range: TestSheetVisualRange): NormalizedVisualRange {
  return {
    minRow: Math.min(range.anchor.visRow, range.focus.visRow),
    maxRow: Math.max(range.anchor.visRow, range.focus.visRow),
    minCol: Math.min(range.anchor.visCol, range.focus.visCol),
    maxCol: Math.max(range.anchor.visCol, range.focus.visCol),
  };
}

export function isCellInVisualRange(range: NormalizedVisualRange | null, visRow: number, visCol: number): boolean {
  if (!range) return false;
  return visRow >= range.minRow && visRow <= range.maxRow && visCol >= range.minCol && visCol <= range.maxCol;
}

export function getSectionPrimaryKeyColumnIndexes(section: Pick<TestSheetSection, "columns" | "hiddenColumnIndexes" | "editability">): Set<number> {
  const backendHidden = new Set(section.hiddenColumnIndexes);
  const pkNames = new Set((section.editability.tableMeta?.primaryKeys ?? []).map((name) => name.toLowerCase()));
  const result = new Set<number>();
  if (pkNames.size === 0) return result;

  for (let i = 0; i < section.columns.length; i += 1) {
    if (backendHidden.has(i)) continue;
    const canonicalName = section.editability.sourceColumns?.[i] ?? section.columns[i];
    if (canonicalName && pkNames.has(canonicalName.toLowerCase())) {
      result.add(i);
    }
  }
  return result;
}

export function getSectionVisibleColumnIndexes(section: Pick<TestSheetSection, "columns" | "hiddenColumnIndexes" | "userHiddenColumnIndexes">): number[] {
  const hidden = new Set(section.hiddenColumnIndexes);
  for (const idx of section.userHiddenColumnIndexes ?? []) {
    hidden.add(idx);
  }
  const indexes: number[] = [];
  for (let i = 0; i < section.columns.length; i += 1) {
    if (!hidden.has(i)) indexes.push(i);
  }
  return indexes;
}

export function rangeDimensions(range: NormalizedVisualRange | null): { rows: number; cols: number } {
  if (!range) return { rows: 0, cols: 0 };
  return {
    rows: range.maxRow - range.minRow + 1,
    cols: range.maxCol - range.minCol + 1,
  };
}

export interface ResolvedVisualRowTarget {
  kind: "existing" | "new";
  index: number;
}

export function getSectionWorkingRowOrder(section: Pick<TestSheetSection, "workingRows" | "sortedRowOrder">): number[] {
  const count = section.workingRows.length;
  if (section.sortedRowOrder && section.sortedRowOrder.length === count) {
    return section.sortedRowOrder;
  }
  return Array.from({ length: count }, (_, idx) => idx);
}

export function resolveSectionVisualRow(section: Pick<TestSheetSection, "workingRows" | "sortedRowOrder">, visRow: number): ResolvedVisualRowTarget {
  const existingCount = section.workingRows.length;
  if (visRow < existingCount) {
    const order = section.sortedRowOrder;
    const canonicalIndex = order && order.length === existingCount ? (order[visRow] ?? visRow) : visRow;
    return { kind: "existing", index: canonicalIndex };
  }
  return { kind: "new", index: visRow - existingCount };
}

export function readSectionVisualCell(section: Pick<TestSheetSection, "workingRows" | "dirtyRows" | "newRows" | "sortedRowOrder">, visRow: number, colIndex: number): CellValue {
  const target = resolveSectionVisualRow(section, visRow);
  if (target.kind === "existing") {
    const dirty = section.dirtyRows[target.index];
    if (dirty && Object.prototype.hasOwnProperty.call(dirty, colIndex)) {
      return dirty[colIndex] ?? null;
    }
    return section.workingRows[target.index]?.[colIndex] ?? null;
  }
  return section.newRows[target.index]?.[colIndex] ?? null;
}

export function readSectionVisualCellStyle(section: Pick<TestSheetSection, "workingRows" | "cellStyles" | "newRowStyles" | "sortedRowOrder">, visRow: number, colIndex: number): TestSheetCellStyle | undefined {
  const target = resolveSectionVisualRow(section, visRow);
  if (target.kind === "existing") {
    return section.cellStyles?.[target.index]?.[colIndex];
  }
  return section.newRowStyles?.[target.index]?.[colIndex];
}

function formatTsvCell(value: CellValue): string {
  if (value === null || value === undefined) return "";
  const str = typeof value === "object" ? JSON.stringify(value) : String(value);
  if (str.includes("\t") || str.includes("\n") || str.includes("\r") || str.includes('"')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function extractVisualRangeMatrix(section: Pick<TestSheetSection, "workingRows" | "dirtyRows" | "newRows" | "sortedRowOrder">, visibleColIndexes: readonly number[], range: NormalizedVisualRange): CellValue[][] {
  const matrix: CellValue[][] = [];
  for (let r = range.minRow; r <= range.maxRow; r += 1) {
    const rowCells: CellValue[] = [];
    for (let c = range.minCol; c <= range.maxCol; c += 1) {
      const colIndex = visibleColIndexes[c];
      if (colIndex === undefined) continue;
      rowCells.push(readSectionVisualCell(section, r, colIndex));
    }
    matrix.push(rowCells);
  }
  return matrix;
}

export function serializeVisualRangeToTsv(section: Pick<TestSheetSection, "workingRows" | "dirtyRows" | "newRows" | "sortedRowOrder">, visibleColIndexes: readonly number[], range: NormalizedVisualRange): string {
  return extractVisualRangeMatrix(section, visibleColIndexes, range)
    .map((row) => row.map(formatTsvCell).join("\t"))
    .join("\n");
}

/**
 * If copying a single 1x1 value into a multi-cell selection, replicates that value across
 * the whole target rectangle (standard spreadsheet fill-paste behavior).
 */
export function expandMatrixForRange(matrix: CellValue[][], range: NormalizedVisualRange | null): CellValue[][] {
  if (!range || matrix.length !== 1 || matrix[0]?.length !== 1) return matrix;
  const dims = rangeDimensions(range);
  if (dims.rows <= 1 && dims.cols <= 1) return matrix;
  const val = matrix[0]?.[0] ?? null;
  return Array.from({ length: dims.rows }, () => Array.from({ length: dims.cols }, () => val));
}

export function mergeTestSheetCellStyle(existing: TestSheetCellStyle | undefined, patch: Partial<TestSheetCellStyle>): TestSheetCellStyle | undefined {
  const next: TestSheetCellStyle = { ...existing, ...patch };
  if (!next.bold) delete next.bold;
  if (!next.italic) delete next.italic;
  if (!next.underline) delete next.underline;
  if (!next.strikethrough) delete next.strikethrough;
  if (!next.backgroundColor) delete next.backgroundColor;
  if (!next.textColor) delete next.textColor;
  if (!next.align) delete next.align;
  return Object.keys(next).length > 0 ? next : undefined;
}

export function testSheetCellStyleToCss(style: TestSheetCellStyle | undefined): CSSProperties {
  if (!style) return {};
  const css: CSSProperties = {};
  if (style.bold) css.fontWeight = 700;
  if (style.italic) css.fontStyle = "italic";
  const decorations: string[] = [];
  if (style.underline) decorations.push("underline");
  if (style.strikethrough) decorations.push("line-through");
  if (decorations.length > 0) css.textDecorationLine = decorations.join(" ");
  if (style.backgroundColor) css.backgroundColor = style.backgroundColor;
  if (style.textColor) css.color = style.textColor;
  if (style.align) css.textAlign = style.align;
  return css;
}
