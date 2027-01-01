import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { DataGridSortDirection } from "@/lib/dataGrid/dataGridSort";
import type { DataGridSaveGuard, DataGridUpsertStep, BlobBoundStatement } from "@/lib/backend/tauri";
import type { DataGridTableMeta } from "@/lib/dataGrid/dataGridSql";
import type { QueryEditabilityReason } from "@/lib/sql/sqlAnalysis";
import type { DatabaseType } from "@/types/database";

export type TestSheetViewMode = "sheet" | "diff" | "chart";

export type TestSheetCellAlign = "left" | "center" | "right";

export interface TestSheetCellStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  backgroundColor?: string;
  textColor?: string;
  align?: TestSheetCellAlign;
}

export interface TestSheetVisualCoord {
  /** 0-based visual row index across workingRows followed by newRows. */
  visRow: number;
  /** 0-based visual column index within the visible columns array. */
  visCol: number;
}

export interface TestSheetVisualRange {
  anchor: TestSheetVisualCoord;
  focus: TestSheetVisualCoord;
}

export interface TestSheetActiveSelection extends TestSheetVisualRange {
  sessionId: string;
  sectionId: string;
}

export type TestSheetDiffMatchMode = "primary-key" | "custom-key" | "row-index";

export type TestSheetDiffRowKind = "added" | "removed" | "modified" | "unchanged";

export interface TestSheetDiffCellChange {
  column: string;
  oldValue: CellValue;
  newValue: CellValue;
}

export interface TestSheetDiffRow {
  kind: TestSheetDiffRowKind;
  keyLabel: string;
  baselineRowIndex?: number;
  latestRowIndex?: number;
  values: Record<string, CellValue>;
  changes: Record<string, TestSheetDiffCellChange>;
}

export interface TestSheetSectionDiff {
  computedAt: number;
  latestColumns: string[];
  latestRows: CellValue[][];
  matchMode: TestSheetDiffMatchMode;
  keyColumns: string[];
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  unchangedCount: number;
  rows: TestSheetDiffRow[];
  error?: string;
}

export interface TestSheetSectionEditability {
  editable: boolean;
  reason?: QueryEditabilityReason | "error" | "no-result" | "unsupported";
  tableMeta?: DataGridTableMeta;
  sourceColumns?: Array<string | undefined>;
  allowInsert: boolean;
  allowDelete: boolean;
}

export interface TestSheetSection {
  id: string;
  statementIndex: number;
  sql: string;
  executedSql: string;
  title: string;
  columns: string[];
  columnTypes: string[];
  /** Ordinal column comments (logical names) resolved from DB table metadata. */
  columnComments?: Array<string | undefined>;
  /** Ordinal column type labels carrying declared length/precision from table metadata. */
  columnTypeLabels?: Array<string | undefined>;
  hiddenColumnIndexes: number[];
  /** Non-PK column indexes hidden by the user in Sheet edit view. */
  userHiddenColumnIndexes: number[];
  /** Current in-sheet sort column name. */
  sortColumn?: string | null;
  /** Current in-sheet sort column index within `columns`. */
  sortColumnIndex?: number | null;
  /** Current in-sheet sort direction (`asc` / `desc`). */
  sortDirection?: DataGridSortDirection | null;
  /** Canonical workingRows indices in visual display order when sorted. */
  sortedRowOrder?: number[];
  /** Immutable baseline snapshot captured on Export or explicit "Refresh Baseline". */
  baselineRows: CellValue[][];
  /** Mutable grid rows reflecting committed Import edits (starts equal to baselineRows). */
  workingRows: CellValue[][];
  /** Pending cell edits keyed by workingRows index -> column index -> new value. */
  dirtyRows: Record<number, Record<number, CellValue>>;
  /** Pending deleted row indexes inside workingRows. */
  deletedRows: number[];
  /** Pending inserted rows appended after workingRows. */
  newRows: CellValue[][];
  /** Extra rows fetched on demand from DB for paginated child tables when linked rows are not on the current page. */
  linkedOverlayRows?: CellValue[][];
  linkedOverlayLoading?: boolean;
  linkedOverlayTruncated?: boolean;
  /** Visual formatting styles for existing rows (workingRowIndex -> colIndex -> style). */
  cellStyles: Record<number, Record<number, TestSheetCellStyle>>;
  /** Visual formatting styles for inserted draft rows (newRowIndex -> colIndex -> style). */
  newRowStyles: Record<number, Record<number, TestSheetCellStyle>>;
  /** User-resized column widths keyed by raw column index. */
  columnWidths: Record<number, number>;
  editability: TestSheetSectionEditability;
  customKeyColumns: string[];
  diff?: TestSheetSectionDiff;
  error?: string;
  executionTimeMs: number;
  collapsed: boolean;
  heightPx: number;
  /** 1-based current page index for paginated SELECT extraction. */
  page?: number;
  /** Max rows per page for this section (default 100). */
  pageSize?: number;
  /** Whether a subsequent page exists in the DB for this section. */
  hasMorePages?: boolean;
  /** Total row count returned by countSql (when available). */
  totalRows?: number;
  /** Total page count computed from totalRows and pageSize. */
  totalPages?: number;
  /** True while loading another page for this section. */
  isLoadingPage?: boolean;
  /** Salesforce QueryLocator nextRecordsUrl cursor for >2000 offset pagination. */
  nextRecordsUrl?: string;
  /** Raw column indexes that are read-only in Salesforce (Id, dotted parent columns, updateable=false). */
  salesforceReadOnlyColumnIndexes?: number[];
  /** Salesforce RecordType options for this sObject (used for `id:developerName` display and dropdown editing). */
  salesforceRecordTypes?: Array<{ id: string; developerName: string; name?: string }>;
  /** True when this section was auto-split from a Salesforce parent-to-child subquery column. */
  isSubqueryChild?: boolean;
  /** Parent section ID when `isSubqueryChild` is true. */
  parentSectionId?: string;
  /** Explicit SOQL relationship origin for a decomposed Salesforce parent section (prevents reverse/unrelated `referenceTo` collisions). */
  salesforceParentLink?: { fromSectionId: string; fromFkField: string };
  /** Cached Id -> SystemModstamp map for fast Salesforce DB Diff probing. */
  lastModstampById?: Record<string, string>;
}

export interface TestSheetExportProgress {
  totalStatements: number;
  completedStatements: number;
  currentTitle: string;
  startedAt: number;
  estimatedRemainingMs: number | null;
  isCancelling?: boolean;
}

export interface TestSheetVerifyQueryResult {
  open: boolean;
  loading: boolean;
  error?: string;
  columns: string[];
  rows: CellValue[][];
  prevRowCount?: number;
  executionTimeMs?: number;
  ranAt?: number;
}

export interface TestSheetLinkedAnchorState {
  sectionId: string;
  rowKind: "existing" | "new";
  rowIndex: number;
}

export interface TestSheetSession {
  id: string;
  sourceTabId: string;
  sourceTitle: string;
  /** Original SQL from the source Query Tab (used for relation inference & in-place verification). */
  sourceSql?: string;
  connectionId: string;
  database: string;
  schema?: string;
  catalog?: string;
  databaseType?: DatabaseType;
  exportedAt: number;
  lastDiffAt?: number;
  lastImportAt?: number;
  viewMode: TestSheetViewMode;
  pageSize?: number;
  /** Whether cell values with comment code mappings render as "code：meaning" (default: false). */
  showCodeCommentLabels?: boolean;
  /** Whether temporal cells render inline relative time micro-bars and delta badges (default: false). */
  showRelativeTimeHints?: boolean;
  /** Active cross-table link anchor row for highlighting/filtering related rows across sections. */
  linkedAnchor?: TestSheetLinkedAnchorState | null;
  /** When true and `linkedAnchor` is set, non-anchor sections filter to only linked rows. */
  linkFilterOnly?: boolean;
  /** Salesforce only: when true, queries route to `/queryAll` to include soft-deleted / archived records. */
  salesforceQueryAll?: boolean;
  /** Optional Snap Layout arrangement for side-by-side / grid viewing of result sections. */
  layoutState?: TestSheetLayoutState;
  /** Live in-place verification result for re-running `sourceSql`. */
  verifyResult?: TestSheetVerifyQueryResult;
  isExporting: boolean;
  exportCancelled?: boolean;
  exportProgress?: TestSheetExportProgress;
  isDiffing: boolean;
  isImporting: boolean;
  sections: TestSheetSection[];
}

export interface TestSheetSectionChangeCounts {
  updates: number;
  inserts: number;
  deletes: number;
  total: number;
}

export type TestSheetImportMode = "changes" | "full-sync";

export interface TestSheetImportSectionPlan {
  sectionId: string;
  title: string;
  tableName: string;
  schema?: string;
  counts: TestSheetSectionChangeCounts;
  statements: string[];
  rollbackStatements: string[];
  keylessGuards: DataGridSaveGuard[];
  boundStatements?: BlobBoundStatement[];
  upsertSteps?: DataGridUpsertStep[];
  executionSchema?: string;
  /** Auto-generated PK values per newRowIndex -> colIndex -> value to echo & highlight after commit. */
  generatedPkEdits?: Record<number, Record<number, CellValue>>;
  /** Auto-generated PK values per workingRowIndex -> colIndex -> value in Full Sync mode. */
  generatedWorkingPkEdits?: Record<number, Record<number, CellValue>>;
  /** Maps Salesforce insert statements (0-based within this section's statements) to grid rows for server Id backfill and `@tmp:` resolution. */
  salesforceInsertTargets?: Array<{ localStmtIndex: number; rowKind: "existing" | "new"; rowIndex: number; idColIndex: number; tempRef?: string }>;
  validationError?: string;
}

export type TestSheetLayoutPreset = "stack" | "split-50-50" | "split-66-33" | "left-1-right-2" | "left-1-right-all" | "grid-2x2";

export interface TestSheetLayoutState {
  preset: TestSheetLayoutPreset;
  /** Maps slot index (0-based) to `TestSheetSection.id`. */
  slots: Record<number, string>;
}

export interface TestSheetImportPlan {
  mode?: TestSheetImportMode;
  sections: TestSheetImportSectionPlan[];
  totalStatements: number;
  hasValidationError: boolean;
}
