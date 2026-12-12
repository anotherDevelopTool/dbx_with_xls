<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowDown, ArrowUp, ArrowUpDown, Check, ChevronDown, ChevronLeft, ChevronRight, Code2, Columns2, Columns3, Eraser, KeyRound, Loader2, Lock, Plus, RotateCcw, Search, Trash2, Undo2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import CustomContextMenu, { type ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import LightDropdownMenu from "@/components/ui/LightDropdownMenu.vue";
import DataGridColumnHeader from "@/components/grid/DataGridColumnHeader.vue";
import { useTheme } from "@/composables/useTheme";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { parseDataGridClipboard, rememberDataGridClipboardCopy } from "@/lib/dataGrid/dataGridClipboard";
import { copyToClipboard } from "@/lib/common/clipboard";
import { displayCellValue, type CellValue } from "@/lib/dataGrid/cellValue";
import { createDataGridSortMenuItems, dataGridColumnIsSorted, dataGridSelectedSortMenuValue, type DataGridColumnSortState } from "@/lib/dataGrid/dataGridContextMenu";
import { reserveDataGridHeaderLine } from "@/lib/dataGrid/dataGridHeaderLayout";
import type { DataGridSortDirection } from "@/lib/dataGrid/dataGridSort";
import { formatCurrentLocalDateTime, isDateLikeColumnType, parseDateTimeString, type DateTimeDelta } from "@/lib/testSheet/testSheetDate";
import { formatCodeCellDisplay, parseCodeCommentMap } from "@/lib/testSheet/testSheetCodeComment";
import { resolveSectionColumnsMetadata } from "@/lib/testSheet/testSheetHeader";
import { sectionChangeCounts } from "@/lib/testSheet/testSheetImport";
import {
  expandMatrixForRange,
  extractVisualRangeMatrix,
  getSectionPrimaryKeyColumnIndexes,
  getSectionWorkingRowOrder,
  isCellInVisualRange,
  normalizeVisualRange,
  readSectionVisualCell,
  readSectionVisualCellStyle,
  resolveSectionVisualRow,
  serializeVisualRangeToTsv,
  testSheetCellStyleToCss,
  type NormalizedVisualRange,
} from "@/lib/testSheet/testSheetSelection";
import { useToast } from "@/composables/useToast";
import type { TestSheetSection, TestSheetVisualRange } from "@/types/testSheet";

const props = defineProps<{
  sessionId: string;
  section: TestSheetSection;
}>();

const { t } = useI18n();
const { toast } = useToast();
const { isDark } = useTheme();
const connectionStore = useConnectionStore();
const settingsStore = useSettingsStore();
const testSheetStore = useTestSheetStore();

const showSql = ref(false);
const columnsPopoverOpen = ref(false);
const columnSearchQuery = ref("");
const openSortMenuCol = ref<number | null>(null);
const editingCell = ref<{ visRow: number; colIndex: number } | null>(null);
const editText = ref("");
const editorInputRef = ref<HTMLInputElement | null>(null);
const containerRef = ref<HTMLElement | null>(null);

const isDraggingSelection = ref(false);
const isDraggingRowSelection = ref(false);
const isDraggingFill = ref(false);
const fillSourceRange = ref<TestSheetVisualRange | null>(null);
const fillPreviewRange = ref<TestSheetVisualRange | null>(null);

const contextMenuRef = ref<InstanceType<typeof CustomContextMenu> | null>(null);
const contextTarget = ref<{ kind: "cell" | "column"; visRow: number; visCol: number; colIndex: number; colName?: string; colType?: string } | null>(null);

const dateDialogOpen = ref(false);
const dateDialogMode = ref<"offset" | "exact">("offset");
const dateDialogRange = ref<TestSheetVisualRange | null>(null);
const dateOffset = ref({ years: 0, months: 0, days: 0, hours: 0, minutes: 0, seconds: 0 });
const dateExactValue = ref("");

function openCustomDateDialog(range: TestSheetVisualRange, sampleColIndex: number) {
  const norm = normalizeVisualRange(range);
  const sampleVal = readSectionVisualCell(props.section, norm.minRow, sampleColIndex);
  dateDialogRange.value = range;
  dateDialogMode.value = "offset";
  dateOffset.value = { years: 0, months: 0, days: 0, hours: 0, minutes: 0, seconds: 0 };
  dateExactValue.value = sampleVal !== null && sampleVal !== undefined ? displayCellValue(sampleVal) : formatCurrentLocalDateTime(true);
  dateDialogOpen.value = true;
}

function applyDatePresetOffset(delta: DateTimeDelta) {
  dateOffset.value = {
    years: delta.years ?? 0,
    months: delta.months ?? 0,
    days: delta.days ?? 0,
    hours: delta.hours ?? 0,
    minutes: delta.minutes ?? 0,
    seconds: delta.seconds ?? 0,
  };
}

function confirmCustomDateDialog() {
  if (!dateDialogRange.value) return;
  if (dateDialogMode.value === "offset") {
    testSheetStore.adjustDatesInRange(props.sessionId, props.section.id, dateDialogRange.value, visibleColIndexes.value, {
      delta: { ...dateOffset.value },
    });
  } else if (dateExactValue.value.trim()) {
    testSheetStore.adjustDatesInRange(props.sessionId, props.section.id, dateDialogRange.value, visibleColIndexes.value, {
      exactValue: dateExactValue.value.trim(),
    });
  }
  dateDialogOpen.value = false;
}

const isVerticalSplit = ref(false);
const splitRatio = ref(0.45);
const activePane = ref<"left" | "right">("left");
const activePanes = computed(() => (isVerticalSplit.value ? (["left", "right"] as const) : (["left"] as const)));
const splitContainerRef = ref<HTMLElement | null>(null);
const paneRefs: Record<"left" | "right", HTMLElement | null> = { left: null, right: null };
let isSyncingPaneScroll = false;

function setPaneRef(pane: "left" | "right", el: unknown) {
  paneRefs[pane] = el instanceof HTMLElement ? el : null;
  containerRef.value = paneRefs[activePane.value] ?? paneRefs.left;
}

function handlePaneScroll(pane: "left" | "right") {
  if (!isVerticalSplit.value || isSyncingPaneScroll) return;
  const src = paneRefs[pane];
  const other = paneRefs[pane === "left" ? "right" : "left"];
  if (!src || !other || other.scrollTop === src.scrollTop) return;
  isSyncingPaneScroll = true;
  other.scrollTop = src.scrollTop;
  requestAnimationFrame(() => {
    isSyncingPaneScroll = false;
  });
}

function toggleVerticalSplit() {
  isVerticalSplit.value = !isVerticalSplit.value;
  if (!isVerticalSplit.value) {
    activePane.value = "left";
    containerRef.value = paneRefs.left;
  } else {
    void nextTick(() => {
      if (paneRefs.left && paneRefs.right) {
        paneRefs.right.scrollTop = paneRefs.left.scrollTop;
      }
    });
  }
}

function startResizeSplit(startEvent: PointerEvent) {
  startEvent.preventDefault();
  const container = splitContainerRef.value;
  if (!container) return;
  const rect = container.getBoundingClientRect();
  if (rect.width <= 0) return;
  const onMove = (moveEvent: PointerEvent) => {
    const next = (moveEvent.clientX - rect.left) / rect.width;
    splitRatio.value = Math.max(0.2, Math.min(0.8, next));
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

const counts = computed(() => sectionChangeCounts(props.section));
const deletedSet = computed(() => new Set(props.section.deletedRows));
const backendHiddenSet = computed(() => new Set(props.section.hiddenColumnIndexes));
const userHiddenSet = computed(() => new Set(props.section.userHiddenColumnIndexes ?? []));
const pkColumnSet = computed(() => getSectionPrimaryKeyColumnIndexes(props.section));

const session = computed(() => testSheetStore.getSession(props.sessionId));
const connectionConfig = computed(() => (session.value ? connectionStore.getConfig(session.value.connectionId) : undefined));
const showColumnCommentsInHeader = computed(() => settingsStore.editorSettings.showColumnCommentsInHeader);
const showColumnTypesInHeader = computed(() => settingsStore.editorSettings.showColumnTypesInHeader);
const showColumnHeaderTooltips = computed(() => settingsStore.editorSettings.showColumnHeaderTooltips !== false);
const showIndexIndicatorsInHeader = computed(() => settingsStore.editorSettings.showIndexIndicatorsInHeader !== false);

const columnHeaderLabels = computed(() => ({
  copyColumnName: t("grid.copyColumnName"),
  copyColumnComment: t("grid.copyColumnComment"),
  columnName: t("grid.columnName"),
  columnSource: t("grid.columnSource"),
  columnType: t("grid.columnType"),
  columnComment: t("grid.columnComment"),
  nullable: t("structureEditor.nullable"),
  yes: t("structureEditor.yes"),
  no: t("structureEditor.no"),
  columnIndex: t("grid.tableInfoIndexes"),
  primaryIndex: t("grid.columnPrimaryIndex"),
  uniqueIndex: t("grid.columnUniqueIndex"),
  regularIndex: t("grid.columnRegularIndex"),
}));

const sortMenuLabels = computed(() => ({
  databaseAscending: t("grid.sortDatabaseAscending"),
  databaseDescending: t("grid.sortDatabaseDescending"),
  currentPageAscending: t("grid.sortAscending"),
  currentPageDescending: t("grid.sortDescending"),
  clear: t("grid.clearSort"),
}));

const resolvedColumnMeta = computed(() =>
  resolveSectionColumnsMetadata(props.section, pkColumnSet.value, {
    databaseType: session.value?.databaseType,
    driverProfile: connectionConfig.value?.driver_profile || connectionConfig.value?.db_type,
  }),
);

const selectableColumns = computed(() =>
  resolvedColumnMeta.value
    .map((meta) => ({
      ...meta,
      type: meta.displayType,
      headerType: showColumnTypesInHeader.value ? meta.displayType : "",
      headerComment: showColumnCommentsInHeader.value ? (meta.comment ?? "") : "",
      isVisible: !userHiddenSet.value.has(meta.index),
    }))
    .filter((col) => !backendHiddenSet.value.has(col.index)),
);

const filteredSelectableColumns = computed(() => {
  const q = columnSearchQuery.value.trim().toLowerCase();
  if (!q) return selectableColumns.value;
  return selectableColumns.value.filter((col) => col.name.toLowerCase().includes(q) || col.type.toLowerCase().includes(q) || (col.comment?.toLowerCase().includes(q) ?? false));
});

const visibleColumns = computed(() => selectableColumns.value.filter((col) => col.isVisible));
const columnCodeMaps = computed(() => {
  const map = new Map<number, Map<string, string>>();
  for (const meta of resolvedColumnMeta.value) {
    const parsed = parseCodeCommentMap(meta.comment);
    if (parsed.size > 0) {
      map.set(meta.index, parsed);
    }
  }
  return map;
});
const reserveTypeLine = computed(() => reserveDataGridHeaderLine(showColumnTypesInHeader.value, selectableColumns.value, (col) => col.headerType));
const reserveCommentLine = computed(() => reserveDataGridHeaderLine(showColumnCommentsInHeader.value, selectableColumns.value, (col) => col.headerComment));
const displayedWorkingRowOrder = computed(() => getSectionWorkingRowOrder(props.section));
const hasUserHiddenColumns = computed(() => (props.section.userHiddenColumnIndexes?.length ?? 0) > 0);
const hasNonPkColumns = computed(() => selectableColumns.value.some((col) => !col.isPk));

function currentSortState(): DataGridColumnSortState {
  return {
    column: props.section.sortColumn ?? null,
    columnIndex: props.section.sortColumnIndex ?? null,
    direction: props.section.sortDirection ?? "asc",
    mode: "local",
  };
}

function isColumnSorted(column: string, colIndex: number): boolean {
  return dataGridColumnIsSorted(currentSortState(), column, colIndex);
}

function sortMenuItemsForColumn(column: string, colIndex: number) {
  return createDataGridSortMenuItems({
    column,
    columnIndex: colIndex,
    state: currentSortState(),
    databaseSortEnabled: false,
    labels: sortMenuLabels.value,
    icons: {
      database: ArrowUpDown,
      ascending: ArrowUp,
      descending: ArrowDown,
      clear: Eraser,
    },
  });
}

function selectedSortValueForColumn(column: string, colIndex: number): string | undefined {
  return dataGridSelectedSortMenuValue(currentSortState(), column, colIndex);
}

function handleSelectSort(value: string, column: string, colIndex: number, columnType?: string) {
  openSortMenuCol.value = null;
  if (value === "clear") {
    testSheetStore.sortSectionColumn(props.sessionId, props.section.id, null, null, null);
    return;
  }
  const [, dir] = value.split("-") as [string, DataGridSortDirection];
  testSheetStore.sortSectionColumn(props.sessionId, props.section.id, column, colIndex, dir, columnType);
}

function handleToggleSort(column: string, colIndex: number, columnType?: string) {
  openSortMenuCol.value = null;
  const sorted = isColumnSorted(column, colIndex);
  if (!sorted) {
    testSheetStore.sortSectionColumn(props.sessionId, props.section.id, column, colIndex, "asc", columnType);
  } else if (props.section.sortDirection === "asc") {
    testSheetStore.sortSectionColumn(props.sessionId, props.section.id, column, colIndex, "desc", columnType);
  } else {
    testSheetStore.sortSectionColumn(props.sessionId, props.section.id, null, null, null);
  }
}

function copyHeaderText(text: string | undefined) {
  if (!text) return;
  void copyToClipboard(text);
  toast(t("grid.copied"), 1500);
}

function autoFitSectionColumn(colIndex: number, name: string, headerType?: string, headerComment?: string) {
  const samples: string[] = [name, headerType ?? "", headerComment ?? ""];
  const limit = Math.min(props.section.workingRows.length, 50);
  for (let i = 0; i < limit; i += 1) {
    samples.push(formatCellDisplay(existingCellValue(i, colIndex)));
  }
  let maxUnits = 0;
  for (const s of samples) {
    let units = 0;
    for (const ch of s) {
      units += ch.charCodeAt(0) > 255 ? 1.8 : 1;
    }
    if (units > maxUnits) maxUnits = units;
  }
  const width = Math.max(120, Math.min(480, Math.ceil(maxUnits * 7.5 + 48)));
  testSheetStore.setColumnWidth(props.sessionId, props.section.id, colIndex, width);
}

const visibleColIndexes = computed(() => visibleColumns.value.map((col) => col.index));
const totalDataRows = computed(() => props.section.workingRows.length + props.section.newRows.length);
const hasTrailingBlankRow = computed(() => props.section.editability.editable && props.section.editability.allowInsert);
const blankRowVisIndex = computed(() => totalDataRows.value);
const totalVisualRows = computed(() => totalDataRows.value + (hasTrailingBlankRow.value ? 1 : 0));

const currentSelection = computed(() => testSheetStore.getSelectionForSection(props.sessionId, props.section.id));

const normalizedSelection = computed<NormalizedVisualRange | null>(() => {
  const sel = currentSelection.value;
  return sel ? normalizeVisualRange(sel) : null;
});

const normalizedFillPreview = computed<NormalizedVisualRange | null>(() => {
  if (!isDraggingFill.value || !fillPreviewRange.value) return null;
  return normalizeVisualRange(fillPreviewRange.value);
});

const editabilityHint = computed(() => {
  if (props.section.editability.editable) return t("testSheet.editable");
  switch (props.section.editability.reason) {
    case "no-primary-key":
      return t("testSheet.readonlyNoPk");
    case "primary-key-not-returned":
      return t("testSheet.readonlyPkMissing");
    case "complex-source":
    case "aggregation":
    case "cte":
    case "set-operation":
      return t("testSheet.readonlyComplexSql");
    case "error":
      return t("testSheet.readonlyError");
    default:
      return t("testSheet.readonly");
  }
});

function isLightHexColor(hex: string | undefined): boolean {
  if (!hex || !hex.startsWith("#")) return false;
  const raw = hex.slice(1);
  if (raw.length !== 6) return false;
  const r = Number.parseInt(raw.slice(0, 2), 16);
  const g = Number.parseInt(raw.slice(2, 4), 16);
  const b = Number.parseInt(raw.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return false;
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6;
}

function getColumnWidthStyle(colIndex: number) {
  const width = props.section.columnWidths?.[colIndex];
  if (!width) return undefined;
  return { width: `${width}px`, minWidth: `${width}px`, maxWidth: `${width}px` };
}

function getCellInlineCss(visRow: number, colIndex: number) {
  const style = readSectionVisualCellStyle(props.section, visRow, colIndex);
  if (!style) return undefined;
  const css = testSheetCellStyleToCss(style);
  if (style.backgroundColor && !style.textColor && isLightHexColor(style.backgroundColor)) {
    css.color = "#111827";
  }
  return css;
}

function formatCellDisplay(value: CellValue, colIndex?: number): string {
  if (session.value?.showCodeCommentLabels === false) {
    return formatCodeCellDisplay(value, undefined);
  }
  const codeMap = colIndex !== undefined ? columnCodeMaps.value.get(colIndex) : undefined;
  return formatCodeCellDisplay(value, codeMap);
}

function toEditorString(value: CellValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function parseEditorInput(raw: string, originalValue: CellValue): CellValue {
  if (raw === "" && originalValue === null) return null;
  if (typeof originalValue === "number" && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && String(parsed) === raw.trim()) return parsed;
  }
  if (typeof originalValue === "boolean") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return raw;
}

function existingCellValue(rowIndex: number, colIndex: number): CellValue {
  const dirty = props.section.dirtyRows[rowIndex];
  if (dirty && Object.prototype.hasOwnProperty.call(dirty, colIndex)) {
    return dirty[colIndex] ?? null;
  }
  return props.section.workingRows[rowIndex]?.[colIndex] ?? null;
}

function isCellDirty(rowIndex: number, colIndex: number): boolean {
  const dirty = props.section.dirtyRows[rowIndex];
  return Boolean(dirty && Object.prototype.hasOwnProperty.call(dirty, colIndex));
}

function isFocusCell(visRow: number, visCol: number): boolean {
  const sel = currentSelection.value;
  return Boolean(sel && sel.focus.visRow === visRow && sel.focus.visCol === visCol);
}

function isSelectedCell(visRow: number, visCol: number): boolean {
  return isCellInVisualRange(normalizedSelection.value, visRow, visCol);
}

function isFillHandleCell(visRow: number, visCol: number): boolean {
  const norm = normalizedSelection.value;
  if (!norm || editingCell.value || !props.section.editability.editable) return false;
  if (hasTrailingBlankRow.value && norm.maxRow >= blankRowVisIndex.value) return false;
  return norm.maxRow === visRow && norm.maxCol === visCol;
}

function isCellEditing(visRow: number, colIndex: number): boolean {
  return editingCell.value?.visRow === visRow && editingCell.value.colIndex === colIndex;
}

function setRange(anchorRow: number, anchorCol: number, focusRow: number, focusCol: number) {
  if (totalVisualRows.value === 0 || visibleColumns.value.length === 0) return;
  const maxR = totalVisualRows.value - 1;
  const maxC = visibleColumns.value.length - 1;
  testSheetStore.setActiveSelection({
    sessionId: props.sessionId,
    sectionId: props.section.id,
    anchor: {
      visRow: Math.max(0, Math.min(maxR, anchorRow)),
      visCol: Math.max(0, Math.min(maxC, anchorCol)),
    },
    focus: {
      visRow: Math.max(0, Math.min(maxR, focusRow)),
      visCol: Math.max(0, Math.min(maxC, focusCol)),
    },
  });
}

function handleCellPointerDown(event: PointerEvent, visRow: number, visCol: number) {
  if (event.button !== 0) return;
  const col = visibleColumns.value[visCol];
  if (!col) return;
  if (editingCell.value && (editingCell.value.visRow !== visRow || editingCell.value.colIndex !== col.index)) {
    commitInlineEdit();
  }
  containerRef.value?.focus({ preventScroll: true });

  if (event.shiftKey && currentSelection.value) {
    setRange(currentSelection.value.anchor.visRow, currentSelection.value.anchor.visCol, visRow, visCol);
  } else {
    setRange(visRow, visCol, visRow, visCol);
  }
  isDraggingSelection.value = true;
}

function handleCellPointerEnter(visRow: number, visCol: number) {
  if (isDraggingRowSelection.value && currentSelection.value && visibleColumns.value.length > 0) {
    setRange(currentSelection.value.anchor.visRow, 0, visRow, visibleColumns.value.length - 1);
    return;
  }
  if (isDraggingSelection.value && currentSelection.value) {
    setRange(currentSelection.value.anchor.visRow, currentSelection.value.anchor.visCol, visRow, visCol);
    return;
  }
  if (isDraggingFill.value && fillSourceRange.value) {
    const src = normalizeVisualRange(fillSourceRange.value);
    const deltaDown = visRow > src.maxRow ? visRow - src.maxRow : 0;
    const deltaRight = visCol > src.maxCol ? visCol - src.maxCol : 0;
    if (deltaDown >= deltaRight) {
      fillPreviewRange.value = {
        anchor: { visRow: src.minRow, visCol: src.minCol },
        focus: { visRow: Math.max(src.maxRow, visRow), visCol: src.maxCol },
      };
    } else {
      fillPreviewRange.value = {
        anchor: { visRow: src.minRow, visCol: src.minCol },
        focus: { visRow: src.maxRow, visCol: Math.max(src.maxCol, visCol) },
      };
    }
  }
}

function handleGlobalPointerUp() {
  if (isDraggingSelection.value) {
    isDraggingSelection.value = false;
  }
  if (isDraggingRowSelection.value) {
    isDraggingRowSelection.value = false;
  }
  if (isDraggingFill.value) {
    isDraggingFill.value = false;
    if (fillSourceRange.value && fillPreviewRange.value) {
      const filled = testSheetStore.fillRangeFromSource(props.sessionId, props.section.id, fillSourceRange.value, fillPreviewRange.value, visibleColIndexes.value);
      if (filled > 0) {
        const preview = normalizeVisualRange(fillPreviewRange.value);
        setRange(preview.minRow, preview.minCol, preview.maxRow, preview.maxCol);
      }
    }
    fillSourceRange.value = null;
    fillPreviewRange.value = null;
  }
}

window.addEventListener("pointerup", handleGlobalPointerUp);
onBeforeUnmount(() => {
  window.removeEventListener("pointerup", handleGlobalPointerUp);
});

function startFillHandleDrag(event: PointerEvent) {
  event.preventDefault();
  event.stopPropagation();
  if (!currentSelection.value || !props.section.editability.editable) return;
  const norm = normalizeVisualRange(currentSelection.value);
  const srcRange: TestSheetVisualRange = {
    anchor: { visRow: norm.minRow, visCol: norm.minCol },
    focus: { visRow: norm.maxRow, visCol: norm.maxCol },
  };
  fillSourceRange.value = srcRange;
  fillPreviewRange.value = srcRange;
  isDraggingFill.value = true;
}

function handleRowHeaderPointerDown(event: PointerEvent, visRow: number) {
  if (event.button !== 0 || visibleColumns.value.length === 0) return;
  if (editingCell.value) {
    commitInlineEdit();
  }
  containerRef.value?.focus({ preventScroll: true });
  const lastCol = visibleColumns.value.length - 1;
  if (event.shiftKey && currentSelection.value) {
    setRange(currentSelection.value.anchor.visRow, 0, visRow, lastCol);
  } else {
    setRange(visRow, 0, visRow, lastCol);
  }
  isDraggingRowSelection.value = true;
}

function handleRowHeaderPointerEnter(visRow: number) {
  if (!isDraggingRowSelection.value || !currentSelection.value || visibleColumns.value.length === 0) return;
  setRange(currentSelection.value.anchor.visRow, 0, visRow, visibleColumns.value.length - 1);
}

function selectEntireColumn(event: MouseEvent, visCol: number) {
  if (totalVisualRows.value === 0) return;
  containerRef.value?.focus({ preventScroll: true });
  const lastRow = totalDataRows.value > 0 ? totalDataRows.value - 1 : 0;
  if (event.shiftKey && currentSelection.value) {
    setRange(0, currentSelection.value.anchor.visCol, lastRow, visCol);
  } else {
    setRange(0, visCol, lastRow, visCol);
  }
}

function selectAllCells() {
  if (totalVisualRows.value === 0 || visibleColumns.value.length === 0) return;
  containerRef.value?.focus({ preventScroll: true });
  const lastRow = totalDataRows.value > 0 ? totalDataRows.value - 1 : 0;
  setRange(0, 0, lastRow, visibleColumns.value.length - 1);
}

function startInlineEdit(visRow: number, visCol: number, seedText?: string) {
  if (!props.section.editability.editable) return;
  const col = visibleColumns.value[visCol];
  if (!col) return;
  const resolved = resolveSectionVisualRow(props.section, visRow);
  if (resolved.kind === "existing" && deletedSet.value.has(resolved.index)) return;

  setRange(visRow, visCol, visRow, visCol);
  editingCell.value = { visRow, colIndex: col.index };
  const current = readSectionVisualCell(props.section, visRow, col.index);
  editText.value = seedText !== undefined ? seedText : toEditorString(current);
  void nextTick(() => {
    const el = Array.isArray(editorInputRef.value) ? editorInputRef.value[0] : editorInputRef.value;
    if (el) {
      el.focus();
      if (seedText === undefined) el.select();
    }
  });
}

function commitInlineEdit() {
  const target = editingCell.value;
  if (!target) return;
  editingCell.value = null;
  const resolved = resolveSectionVisualRow(props.section, target.visRow);
  if (resolved.kind === "existing") {
    const orig = props.section.workingRows[resolved.index]?.[target.colIndex] ?? null;
    testSheetStore.setCellValue(props.sessionId, props.section.id, resolved.index, target.colIndex, parseEditorInput(editText.value, orig));
  } else {
    const orig = props.section.newRows[resolved.index]?.[target.colIndex] ?? null;
    testSheetStore.updateNewRowCell(props.sessionId, props.section.id, resolved.index, target.colIndex, parseEditorInput(editText.value, orig));
  }
}

function cancelInlineEdit() {
  editingCell.value = null;
  containerRef.value?.focus({ preventScroll: true });
}

function moveSelection(deltaRow: number, deltaCol: number, extendRange = false) {
  const sel = currentSelection.value;
  if (!sel || visibleColumns.value.length === 0 || totalVisualRows.value === 0) return;
  const nextRow = Math.max(0, Math.min(totalVisualRows.value - 1, sel.focus.visRow + deltaRow));
  const nextCol = Math.max(0, Math.min(visibleColumns.value.length - 1, sel.focus.visCol + deltaCol));
  if (extendRange) {
    setRange(sel.anchor.visRow, sel.anchor.visCol, nextRow, nextCol);
  } else {
    setRange(nextRow, nextCol, nextRow, nextCol);
  }
}

function copySelectionToClipboard() {
  const norm = normalizedSelection.value;
  if (!norm) return;
  const matrix = extractVisualRangeMatrix(props.section, visibleColIndexes.value, norm);
  const tsv = serializeVisualRangeToTsv(props.section, visibleColIndexes.value, norm);
  rememberDataGridClipboardCopy(tsv, matrix);
  void copyToClipboard(tsv);
}

function handleTableKeydown(event: KeyboardEvent) {
  if (editingCell.value) {
    if (event.key === "Enter") {
      event.preventDefault();
      commitInlineEdit();
      moveSelection(event.shiftKey ? -1 : 1, 0, false);
      containerRef.value?.focus({ preventScroll: true });
    } else if (event.key === "Tab") {
      event.preventDefault();
      commitInlineEdit();
      moveSelection(0, event.shiftKey ? -1 : 1, false);
      containerRef.value?.focus({ preventScroll: true });
    } else if (event.key === "Escape") {
      event.preventDefault();
      cancelInlineEdit();
    }
    return;
  }

  const sel = currentSelection.value;
  if (!sel) return;

  const ctrl = event.ctrlKey || event.metaKey;
  const lowerKey = event.key.toLowerCase();

  if (ctrl && lowerKey === "c") {
    event.preventDefault();
    copySelectionToClipboard();
    return;
  }
  if (ctrl && lowerKey === "a") {
    event.preventDefault();
    selectAllCells();
    return;
  }
  if (ctrl && lowerKey === "z" && !event.shiftKey) {
    event.preventDefault();
    testSheetStore.undoSection(props.sessionId, props.section.id);
    return;
  }
  if ((ctrl && lowerKey === "y") || (ctrl && event.shiftKey && lowerKey === "z")) {
    event.preventDefault();
    testSheetStore.redoSection(props.sessionId, props.section.id);
    return;
  }
  if (ctrl && lowerKey === "d") {
    event.preventDefault();
    testSheetStore.fillDownRange(props.sessionId, props.section.id, sel, visibleColIndexes.value);
    return;
  }
  if (ctrl && lowerKey === "b") {
    event.preventDefault();
    testSheetStore.toggleStyleFlagOnRange(props.sessionId, props.section.id, sel, visibleColIndexes.value, "bold");
    return;
  }
  if (ctrl && lowerKey === "i") {
    event.preventDefault();
    testSheetStore.toggleStyleFlagOnRange(props.sessionId, props.section.id, sel, visibleColIndexes.value, "italic");
    return;
  }
  if (ctrl && lowerKey === "u") {
    event.preventDefault();
    testSheetStore.toggleStyleFlagOnRange(props.sessionId, props.section.id, sel, visibleColIndexes.value, "underline");
    return;
  }

  if (event.key === "ArrowDown") {
    event.preventDefault();
    moveSelection(1, 0, event.shiftKey);
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    moveSelection(-1, 0, event.shiftKey);
  } else if (event.key === "ArrowRight") {
    event.preventDefault();
    moveSelection(0, 1, event.shiftKey);
  } else if (event.key === "ArrowLeft") {
    event.preventDefault();
    moveSelection(0, -1, event.shiftKey);
  } else if (event.key === "Tab") {
    event.preventDefault();
    moveSelection(0, event.shiftKey ? -1 : 1, false);
  } else if (event.key === "Enter" || event.key === "F2") {
    event.preventDefault();
    startInlineEdit(sel.focus.visRow, sel.focus.visCol);
  } else if (event.key === "Delete" || event.key === "Backspace") {
    if (!props.section.editability.editable) return;
    event.preventDefault();
    testSheetStore.clearRangeValues(props.sessionId, props.section.id, sel, visibleColIndexes.value);
  } else if (event.key.length === 1 && !ctrl && !event.altKey) {
    if (!props.section.editability.editable) return;
    event.preventDefault();
    startInlineEdit(sel.focus.visRow, sel.focus.visCol, event.key);
  }
}

function handleTablePaste(event: ClipboardEvent) {
  const sel = currentSelection.value;
  if (editingCell.value || !sel || !props.section.editability.editable) return;
  const text = event.clipboardData?.getData("text/plain");
  if (!text) return;
  event.preventDefault();
  const parsed = parseDataGridClipboard(text);
  if (parsed.length === 0) return;

  const norm = normalizeVisualRange(sel);
  const expanded = expandMatrixForRange(parsed, norm);
  const startColIdx = visibleColIndexes.value[norm.minCol];
  if (startColIdx === undefined) return;
  const applied = testSheetStore.pasteMatrix(props.sessionId, props.section.id, norm.minRow, startColIdx, expanded, visibleColIndexes.value);
  if (applied > 0) {
    const pastedEndRow = norm.minRow + expanded.length - 1;
    const pastedWidth = Math.max(1, ...expanded.map((r) => r.length));
    const pastedEndCol = Math.min(visibleColumns.value.length - 1, norm.minCol + pastedWidth - 1);
    setRange(norm.minRow, norm.minCol, pastedEndRow, pastedEndCol);
    toast(t("testSheet.pastedCells", { count: applied }), 2000);
  }
}

function handleAddRow() {
  const newIdx = testSheetStore.addNewRow(props.sessionId, props.section.id);
  if (newIdx >= 0 && visibleColumns.value.length > 0) {
    const visRow = props.section.workingRows.length + newIdx;
    startInlineEdit(visRow, 0);
  }
}

function handleDeleteActiveOrSelected() {
  const sel = currentSelection.value;
  if (!sel) return;
  testSheetStore.deleteRowsInVisualRange(props.sessionId, props.section.id, sel);
}

function openCellContextMenu(event: MouseEvent, visRow: number, visCol: number) {
  event.preventDefault();
  const col = visibleColumns.value[visCol];
  if (!col) return;
  const norm = normalizedSelection.value;
  if (!norm || !isCellInVisualRange(norm, visRow, visCol)) {
    setRange(visRow, visCol, visRow, visCol);
  }
  contextTarget.value = { kind: "cell", visRow, visCol, colIndex: col.index };
  contextMenuRef.value?.onContextMenu(event, contextMenuItems.value);
}

function openColumnContextMenu(event: MouseEvent, colIndex: number, visCol: number) {
  event.preventDefault();
  const col = visibleColumns.value[visCol];
  if (totalVisualRows.value > 0) {
    setRange(0, visCol, totalVisualRows.value - 1, visCol);
  }
  contextTarget.value = { kind: "column", visRow: 0, visCol, colIndex, colName: col?.name, colType: col?.tooltipType || col?.headerType };
  contextMenuRef.value?.onContextMenu(event, contextMenuItems.value);
}

const contextMenuItems = computed<ContextMenuItem[]>(() => {
  const target = contextTarget.value;
  const sel = currentSelection.value;
  if (!target) return [];

  const targetColMeta = resolvedColumnMeta.value[target.colIndex];
  const colName = target.colName ?? targetColMeta?.name ?? "";
  const colType = target.colType ?? targetColMeta?.tooltipType ?? targetColMeta?.displayType;
  const columnSortItems: ContextMenuItem[] = [
    {
      label: t("grid.sortAscending"),
      action: () => {
        testSheetStore.sortSectionColumn(props.sessionId, props.section.id, colName, target.colIndex, "asc", colType);
      },
    },
    {
      label: t("grid.sortDescending"),
      action: () => {
        testSheetStore.sortSectionColumn(props.sessionId, props.section.id, colName, target.colIndex, "desc", colType);
      },
    },
    ...(isColumnSorted(colName, target.colIndex)
      ? [
          {
            label: t("grid.clearSort"),
            action: () => {
              testSheetStore.sortSectionColumn(props.sessionId, props.section.id, null, null, null);
            },
          },
        ]
      : []),
  ];

  const canHideCol = !pkColumnSet.value.has(target.colIndex);
  const columnVisibilityItems: ContextMenuItem[] = [
    ...(canHideCol
      ? [
          {
            label: t("testSheet.contextHideColumn"),
            action: () => {
              testSheetStore.toggleSectionColumnVisibility(props.sessionId, props.section.id, target.colIndex);
            },
          },
        ]
      : []),
    ...(pkColumnSet.value.size > 0 && hasNonPkColumns.value
      ? [
          {
            label: t("testSheet.columnsPresetOnlyPk"),
            action: () => {
              testSheetStore.applySectionColumnPreset(props.sessionId, props.section.id, "only-pk");
            },
          },
        ]
      : []),
    ...(hasUserHiddenColumns.value
      ? [
          {
            label: t("testSheet.contextShowAllColumns"),
            action: () => {
              testSheetStore.applySectionColumnPreset(props.sessionId, props.section.id, "all");
            },
          },
        ]
      : []),
  ];

  const editable = props.section.editability.editable;
  const norm = sel ? normalizeVisualRange(sel) : null;
  const isTrailingBlank = target.kind === "cell" && target.visRow >= totalDataRows.value;
  const multiRows = norm ? Math.min(norm.maxRow, totalDataRows.value - 1) > norm.minRow : false;
  const resolvedTargetRow = resolveSectionVisualRow(props.section, target.visRow);
  const isExisting = resolvedTargetRow.kind === "existing";
  const canonicalRowIndex = resolvedTargetRow.index;
  const isDeleted = target.kind === "cell" && isExisting && deletedSet.value.has(canonicalRowIndex);

  const isSingleColSelection = target.kind === "column" || (norm !== null && norm.minCol === norm.maxCol);
  const selectedColIndex = target.kind === "column" ? target.colIndex : norm !== null && norm.minCol === norm.maxCol ? visibleColIndexes.value[norm.minCol] : undefined;
  const isDateColumn = selectedColIndex !== undefined && isDateLikeColumnType(props.section.columnTypes?.[selectedColIndex], props.section.columnTypeLabels?.[selectedColIndex]);
  let hasParseableDateCell = false;
  if (isSingleColSelection && selectedColIndex !== undefined && !isTrailingBlank && norm) {
    const maxCheckRow = Math.min(norm.maxRow, totalDataRows.value - 1);
    for (let r = norm.minRow; r <= maxCheckRow; r += 1) {
      const cellVal = readSectionVisualCell(props.section, r, selectedColIndex);
      if (parseDateTimeString(cellVal)) {
        hasParseableDateCell = true;
        break;
      }
    }
  }
  const showDateAdjustMenu = editable && !isDeleted && isSingleColSelection && selectedColIndex !== undefined && (isDateColumn || hasParseableDateCell);

  const effectiveRange = sel ?? { anchor: { visRow: 0, visCol: target.visCol }, focus: { visRow: Math.max(0, totalDataRows.value - 1), visCol: target.visCol } };
  const dateAdjustItems: ContextMenuItem[] = showDateAdjustMenu
    ? [
        {
          label: t("testSheet.contextAdjustDate"),
          children: [
            {
              label: t("testSheet.contextDatePlus1Hour"),
              action: () => {
                testSheetStore.adjustDatesInRange(props.sessionId, props.section.id, effectiveRange, visibleColIndexes.value, { delta: { hours: 1 } });
              },
            },
            {
              label: t("testSheet.contextDatePlus1Day"),
              action: () => {
                testSheetStore.adjustDatesInRange(props.sessionId, props.section.id, effectiveRange, visibleColIndexes.value, { delta: { days: 1 } });
              },
            },
            {
              label: t("testSheet.contextDatePlus1Month"),
              action: () => {
                testSheetStore.adjustDatesInRange(props.sessionId, props.section.id, effectiveRange, visibleColIndexes.value, { delta: { months: 1 } });
              },
            },
            {
              label: t("testSheet.contextDateMinus1Hour"),
              action: () => {
                testSheetStore.adjustDatesInRange(props.sessionId, props.section.id, effectiveRange, visibleColIndexes.value, { delta: { hours: -1 } });
              },
            },
            {
              label: t("testSheet.contextDateMinus1Day"),
              action: () => {
                testSheetStore.adjustDatesInRange(props.sessionId, props.section.id, effectiveRange, visibleColIndexes.value, { delta: { days: -1 } });
              },
            },
            {
              label: t("testSheet.contextDateMinus1Month"),
              action: () => {
                testSheetStore.adjustDatesInRange(props.sessionId, props.section.id, effectiveRange, visibleColIndexes.value, { delta: { months: -1 } });
              },
            },
            {
              label: t("testSheet.contextDateCustom"),
              action: () => {
                openCustomDateDialog(effectiveRange, selectedColIndex!);
              },
            },
          ],
        },
      ]
    : [];

  if (target.kind === "column") {
    return [...dateAdjustItems, ...columnSortItems, ...columnVisibilityItems];
  }
  if (!sel || !norm) return columnVisibilityItems;

  return [
    {
      label: t("testSheet.contextCopyCell"),
      action: copySelectionToClipboard,
    },
    ...dateAdjustItems,
    ...(editable && !isDeleted
      ? [
          {
            label: t("testSheet.contextSetNull"),
            action: () => {
              testSheetStore.clearRangeValues(props.sessionId, props.section.id, sel, visibleColIndexes.value);
            },
          },
        ]
      : []),
    ...(editable && multiRows
      ? [
          {
            label: `${t("testSheet.fillDown")} (Ctrl+D)`,
            action: () => {
              testSheetStore.fillDownRange(props.sessionId, props.section.id, sel, visibleColIndexes.value);
            },
          },
        ]
      : []),
    {
      label: t("testSheet.styleBold"),
      action: () => {
        testSheetStore.toggleStyleFlagOnRange(props.sessionId, props.section.id, sel, visibleColIndexes.value, "bold");
      },
    },
    {
      label: t("testSheet.contextHighlightYellow"),
      action: () => {
        testSheetStore.applyStyleToRange(props.sessionId, props.section.id, sel, visibleColIndexes.value, { backgroundColor: "#fef08a" });
      },
    },
    {
      label: t("testSheet.contextHighlightGreen"),
      action: () => {
        testSheetStore.applyStyleToRange(props.sessionId, props.section.id, sel, visibleColIndexes.value, { backgroundColor: "#bbf7d0" });
      },
    },
    {
      label: t("testSheet.clearFormatting"),
      action: () => {
        testSheetStore.clearFormattingInRange(props.sessionId, props.section.id, sel, visibleColIndexes.value);
      },
    },
    ...columnVisibilityItems,
    ...(isExisting && isCellDirty(canonicalRowIndex, target.colIndex)
      ? [
          {
            label: t("testSheet.contextRevertCell"),
            action: () => {
              const orig = props.section.workingRows[canonicalRowIndex]?.[target.colIndex] ?? null;
              testSheetStore.setCellValue(props.sessionId, props.section.id, canonicalRowIndex, target.colIndex, orig);
            },
          },
        ]
      : []),
    ...(editable && props.section.editability.allowInsert
      ? [
          {
            label: t("testSheet.addRow"),
            action: handleAddRow,
          },
        ]
      : []),
    ...(editable && !isTrailingBlank && (isExisting ? props.section.editability.allowDelete : true)
      ? [
          {
            label: multiRows ? t("testSheet.contextDeleteSelectedRows", { count: norm.maxRow - norm.minRow + 1 }) : isExisting ? (isDeleted ? t("testSheet.contextRestoreRow") : t("testSheet.contextDeleteRow")) : t("testSheet.contextRemoveDraftRow"),
            danger: multiRows || !isDeleted,
            action: () => {
              if (multiRows) {
                testSheetStore.deleteRowsInVisualRange(props.sessionId, props.section.id, sel);
              } else if (isExisting) {
                testSheetStore.toggleDeleteRow(props.sessionId, props.section.id, canonicalRowIndex);
              } else {
                testSheetStore.removeNewRow(props.sessionId, props.section.id, resolvedTargetRow.index);
                testSheetStore.clearActiveSelection(props.sessionId);
              }
            },
          },
        ]
      : []),
  ];
});

function startResizeColumn(startEvent: MouseEvent, colIndex: number, thElement: HTMLElement | null) {
  startEvent.preventDefault();
  startEvent.stopPropagation();
  const initialX = startEvent.clientX;
  const initialWidth = props.section.columnWidths?.[colIndex] ?? thElement?.getBoundingClientRect().width ?? 140;
  const onMove = (moveEvent: MouseEvent) => {
    testSheetStore.setColumnWidth(props.sessionId, props.section.id, colIndex, initialWidth + (moveEvent.clientX - initialX));
  };
  const onUp = () => {
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
  };
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
}

function startResizeHeight(startEvent: PointerEvent) {
  startEvent.preventDefault();
  const initialY = startEvent.clientY;
  const initialHeight = props.section.heightPx;
  const onMove = (moveEvent: PointerEvent) => {
    testSheetStore.setSectionHeight(props.sessionId, props.section.id, initialHeight + (moveEvent.clientY - initialY));
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}
</script>

<template>
  <section :id="`test-sheet-section-${section.id}`" class="rounded-lg border border-slate-300/90 bg-background shadow-[0_3px_10px_rgba(15,23,42,0.08)] dark:border-slate-700/85 dark:shadow-[0_3px_12px_rgba(0,0,0,0.45)] overflow-hidden">
    <div
      class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-300/80 bg-slate-100/95 px-3 py-2 text-xs shadow-[inset_0_1px_0_rgba(255,255,255,0.85),0_1px_2px_rgba(15,23,42,0.05)] dark:border-slate-700 dark:bg-slate-800/85 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_1px_2px_rgba(0,0,0,0.25)]"
    >
      <div class="flex min-w-0 items-center gap-2">
        <button
          type="button"
          class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-muted text-muted-foreground"
          :aria-label="section.collapsed ? t('testSheet.expandSection') : t('testSheet.collapseSection')"
          @click="testSheetStore.toggleSectionCollapsed(sessionId, section.id)"
        >
          <ChevronRight v-if="section.collapsed" class="h-3.5 w-3.5" />
          <ChevronDown v-else class="h-3.5 w-3.5" />
        </button>
        <span class="font-mono text-[11px] text-muted-foreground">#{{ section.statementIndex + 1 }}</span>
        <span class="font-semibold text-foreground truncate max-w-[280px]" :title="section.title">{{ section.title }}</span>
        <span class="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums">
          {{ t("testSheet.rowCount", { count: section.workingRows.length }) }}
        </span>
        <div
          v-if="(section.totalPages ?? 1) > 1 || (section.page ?? 1) > 1 || section.hasMorePages || section.isLoadingPage"
          class="flex items-center gap-0.5 rounded border bg-background px-1 py-0.5 text-[10px]"
          :title="section.totalRows !== undefined ? `${section.page ?? 1} / ${section.totalPages ?? '?'} (${section.totalRows})` : undefined"
        >
          <button
            type="button"
            class="inline-flex h-4 w-4 items-center justify-center rounded hover:bg-muted disabled:opacity-40"
            :title="t('testSheet.prevPageTooltip')"
            :disabled="(section.page ?? 1) <= 1 || section.isLoadingPage"
            @click="testSheetStore.loadSectionPage(sessionId, section.id, (section.page ?? 1) - 1)"
          >
            <ChevronLeft class="h-3 w-3" />
          </button>
          <span class="px-1 font-medium tabular-nums">
            <Loader2 v-if="section.isLoadingPage" class="inline h-2.5 w-2.5 animate-spin" />
            <template v-else>{{ section.page ?? 1 }} / {{ section.totalPages ?? "?" }}</template>
          </span>
          <button
            type="button"
            class="inline-flex h-4 w-4 items-center justify-center rounded hover:bg-muted disabled:opacity-40"
            :title="t('testSheet.nextPageTooltip')"
            :disabled="!section.hasMorePages || section.isLoadingPage"
            @click="testSheetStore.loadSectionPage(sessionId, section.id, (section.page ?? 1) + 1)"
          >
            <ChevronRight class="h-3 w-3" />
          </button>
        </div>
        <span class="rounded px-1.5 py-0.5 text-[10px] font-medium" :class="section.editability.editable ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'bg-amber-500/10 text-amber-700 dark:text-amber-300'">
          {{ editabilityHint }}
        </span>
        <div v-if="counts.total > 0" class="flex items-center gap-1 text-[10px] font-semibold">
          <span v-if="counts.inserts > 0" class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300">+{{ counts.inserts }}</span>
          <span v-if="counts.updates > 0" class="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">~{{ counts.updates }}</span>
          <span v-if="counts.deletes > 0" class="rounded bg-red-500/15 px-1.5 py-0.5 text-red-700 dark:text-red-300">-{{ counts.deletes }}</span>
        </div>
      </div>
      <div class="flex items-center gap-1">
        <Button
          v-if="visibleColumns.length > 1"
          variant="ghost"
          size="sm"
          class="h-6 gap-1 px-2 text-[11px]"
          :class="isVerticalSplit ? 'bg-blue-100/90 text-blue-700 hover:bg-blue-200/80 dark:bg-blue-900/45 dark:text-blue-200' : ''"
          :title="isVerticalSplit ? t('testSheet.unsplitColumnsTooltip') : t('testSheet.splitColumnsTooltip')"
          :aria-pressed="isVerticalSplit"
          @click="toggleVerticalSplit"
        >
          <Columns2 class="h-3 w-3" />
          <span>{{ t("testSheet.splitColumnsButton") }}</span>
        </Button>
        <Popover v-if="selectableColumns.length > 0" v-model:open="columnsPopoverOpen">
          <PopoverTrigger as-child>
            <Button variant="ghost" size="sm" class="h-6 gap-1 px-2 text-[11px]" :class="hasUserHiddenColumns ? 'bg-blue-100/90 text-blue-700 hover:bg-blue-200/80 dark:bg-blue-900/45 dark:text-blue-200' : ''" :title="t('testSheet.columnsTooltip')">
              <Columns3 class="h-3 w-3" />
              <span>{{ t("testSheet.columnsButton") }}</span>
              <span class="rounded px-1 text-[10px] tabular-nums" :class="hasUserHiddenColumns ? 'bg-blue-600 text-white dark:bg-blue-400 dark:text-slate-950' : 'bg-muted text-muted-foreground'"> {{ visibleColumns.length }}/{{ selectableColumns.length }} </span>
            </Button>
          </PopoverTrigger>
          <PopoverContent class="w-72 p-2.5 space-y-2" align="end">
            <div class="flex items-center gap-1.5 rounded-md border bg-background px-2 py-1">
              <Search class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <input v-model="columnSearchQuery" type="text" class="w-full bg-transparent text-xs outline-none placeholder:text-muted-foreground" :placeholder="t('testSheet.columnsSearchPlaceholder')" />
            </div>

            <div class="flex items-center gap-1">
              <Button variant="outline" size="sm" class="h-6 flex-1 px-1.5 text-[11px]" :disabled="!hasUserHiddenColumns" @click="testSheetStore.applySectionColumnPreset(sessionId, section.id, 'all')">
                {{ t("testSheet.columnsPresetAll") }}
              </Button>
              <Button variant="outline" size="sm" class="h-6 flex-1 px-1.5 text-[11px]" :disabled="pkColumnSet.size === 0 || !hasNonPkColumns" @click="testSheetStore.applySectionColumnPreset(sessionId, section.id, 'only-pk')">
                {{ t("testSheet.columnsPresetOnlyPk") }}
              </Button>
              <Button variant="outline" size="sm" class="h-6 flex-1 px-1.5 text-[11px]" :disabled="!hasNonPkColumns" @click="testSheetStore.applySectionColumnPreset(sessionId, section.id, 'invert')">
                {{ t("testSheet.columnsPresetInvert") }}
              </Button>
            </div>

            <div v-if="pkColumnSet.size > 0" class="flex items-center gap-1 text-[10px] text-muted-foreground">
              <Lock class="h-3 w-3 text-amber-600 dark:text-amber-400" />
              <span>{{ t("testSheet.columnsPkLockedHint") }}</span>
            </div>

            <div class="max-h-60 overflow-y-auto space-y-0.5 pr-0.5">
              <button
                v-for="col in filteredSelectableColumns"
                :key="col.index"
                type="button"
                class="flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-xs transition-colors"
                :class="col.isPk ? 'cursor-default bg-muted/40 opacity-90' : 'hover:bg-muted cursor-pointer'"
                :disabled="col.isPk"
                @click="!col.isPk && testSheetStore.toggleSectionColumnVisibility(sessionId, section.id, col.index)"
              >
                <div class="flex min-w-0 items-center gap-2">
                  <span class="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-xs border" :class="col.isVisible ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500' : 'border-input bg-background'">
                    <Check v-if="col.isVisible" class="h-2.5 w-2.5" />
                  </span>
                  <KeyRound v-if="col.isPk" class="h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" />
                  <div class="flex min-w-0 flex-col">
                    <span class="truncate font-mono text-[11px]" :class="col.isPk ? 'font-semibold' : ''">{{ col.name }}</span>
                    <span v-if="col.comment" class="truncate text-[10px] text-muted-foreground">{{ col.comment }}</span>
                  </div>
                </div>
                <div class="flex shrink-0 items-center gap-1">
                  <span v-if="col.isPk" class="rounded bg-amber-500/15 px-1 py-0.5 text-[9px] font-semibold text-amber-700 dark:text-amber-300">PK</span>
                  <span v-if="col.type" class="max-w-[72px] truncate text-[10px] text-muted-foreground">{{ col.type }}</span>
                </div>
              </button>
              <div v-if="filteredSelectableColumns.length === 0" class="py-3 text-center text-[11px] text-muted-foreground">
                {{ t("testSheet.columnsNoMatch") }}
              </div>
            </div>
          </PopoverContent>
        </Popover>
        <Button variant="ghost" size="sm" class="h-6 gap-1 px-2 text-[11px]" @click="showSql = !showSql">
          <Code2 class="h-3 w-3" />
          SQL
        </Button>
        <Button v-if="section.editability.editable && section.editability.allowInsert" variant="ghost" size="sm" class="h-6 gap-1 px-2 text-[11px] text-emerald-700 hover:text-emerald-800 dark:text-emerald-300" @click="handleAddRow">
          <Plus class="h-3 w-3" />
          {{ t("testSheet.addRow") }}
        </Button>
        <Button v-if="section.editability.editable && section.editability.allowDelete" variant="ghost" size="sm" class="h-6 gap-1 px-2 text-[11px] text-red-600 hover:text-red-700 dark:text-red-300" :disabled="!currentSelection" @click="handleDeleteActiveOrSelected">
          <Trash2 class="h-3 w-3" />
          {{ t("testSheet.deleteRow") }}
        </Button>
        <Button v-if="counts.total > 0" variant="ghost" size="sm" class="h-6 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground" @click="testSheetStore.revertSectionChanges(sessionId, section.id)">
          <RotateCcw class="h-3 w-3" />
          {{ t("testSheet.revertSection") }}
        </Button>
      </div>
    </div>

    <div v-if="showSql" class="border-b bg-muted/20 px-3 py-2 font-mono text-[11px] text-foreground/90 whitespace-pre-wrap break-all">
      {{ section.sql }}
    </div>

    <div v-if="!section.collapsed">
      <div v-if="section.error" class="p-3 text-xs text-red-600 dark:text-red-400">
        {{ section.error }}
      </div>
      <div v-else-if="visibleColumns.length === 0" class="p-3 text-xs text-muted-foreground">
        {{ t("testSheet.noTabularColumns") }}
      </div>
      <div v-else>
        <div ref="splitContainerRef" class="flex min-w-0 overflow-hidden" :style="{ height: `${section.heightPx}px` }">
          <template v-for="(pane, paneIdx) in activePanes" :key="pane">
            <div
              :ref="(el) => setPaneRef(pane, el)"
              tabindex="0"
              class="relative h-full min-w-0 overflow-auto outline-none select-none"
              :class="isVerticalSplit && pane === 'left' ? 'shrink-0' : 'flex-1'"
              :style="isVerticalSplit && pane === 'left' ? { width: `${splitRatio * 100}%` } : undefined"
              @pointerdown="
                activePane = pane;
                containerRef = paneRefs[pane];
              "
              @scroll="handlePaneScroll(pane)"
              @keydown="handleTableKeydown"
              @paste="handleTablePaste"
            >
              <table class="w-max min-w-full border-collapse text-xs">
                <thead class="sticky top-0 z-20 shadow-[inset_0_-1px_0_var(--border)]">
                  <tr>
                    <th
                      v-if="pane === 'left'"
                      class="sticky left-0 z-30 w-12 min-w-12 border-r bg-[rgb(239,239,239)] dark:bg-[rgb(32,32,34)] px-2 py-1.5 text-center font-mono text-[11px] font-medium text-muted-foreground cursor-pointer hover:bg-gray-200 dark:hover:bg-gray-800"
                      :title="t('testSheet.selectAllCells')"
                      @click="selectAllCells"
                    >
                      #
                    </th>
                    <th v-for="(col, visCol) in visibleColumns" :key="col.index" class="relative min-w-[120px] max-w-[320px] border-r p-0 align-top text-left font-medium text-foreground" :style="getColumnWidthStyle(col.index)">
                      <DataGridColumnHeader
                        class="w-full !border-r-0 cursor-pointer"
                        :name="col.name"
                        :actual-column-index="col.index"
                        :visible-column-index="visCol"
                        :selected="Boolean(normalizedSelection && visCol >= normalizedSelection.minCol && visCol <= normalizedSelection.maxCol)"
                        :dark="isDark"
                        :tooltip-disabled="!showColumnHeaderTooltips"
                        :column-type="col.headerType"
                        :column-comment="col.headerComment"
                        :show-type-line="reserveTypeLine"
                        :show-comment-line="reserveCommentLine"
                        :tooltip-column-type="col.tooltipType"
                        :tooltip-column-comment="col.comment"
                        :tooltip-column-source="col.sourceText"
                        :column-nullability="col.nullability"
                        :type-class="col.typeClass"
                        :copy-column-name-label="columnHeaderLabels.copyColumnName"
                        :copy-column-comment-label="columnHeaderLabels.copyColumnComment"
                        :column-name-label="columnHeaderLabels.columnName"
                        :column-source-label="columnHeaderLabels.columnSource"
                        :column-type-label="columnHeaderLabels.columnType"
                        :column-comment-label="columnHeaderLabels.columnComment"
                        :nullable-label="columnHeaderLabels.nullable"
                        :yes-label="columnHeaderLabels.yes"
                        :no-label="columnHeaderLabels.no"
                        :column-index-label="columnHeaderLabels.columnIndex"
                        :column-primary-index-label="columnHeaderLabels.primaryIndex"
                        :column-unique-index-label="columnHeaderLabels.uniqueIndex"
                        :column-regular-index-label="columnHeaderLabels.regularIndex"
                        :column-index-kind="showIndexIndicatorsInHeader ? col.indexKind : undefined"
                        @click="selectEntireColumn($event, visCol)"
                        @contextmenu="openColumnContextMenu($event, col.index, visCol)"
                        @resize-start="startResizeColumn($event, col.index, ($event.target as HTMLElement | null)?.closest('th') ?? null)"
                        @auto-fit="autoFitSectionColumn(col.index, col.name, col.headerType, col.headerComment)"
                        @copy-name="copyHeaderText(col.name)"
                        @copy-comment="copyHeaderText(col.comment)"
                      >
                        <template #actions>
                          <LightDropdownMenu
                            :items="sortMenuItemsForColumn(col.name, col.index)"
                            :open="openSortMenuCol === col.index"
                            :selected-value="selectedSortValueForColumn(col.name, col.index)"
                            check-position="none"
                            align="end"
                            content-class="w-max min-w-28 p-0.5"
                            item-class="gap-1 rounded-none px-1.5 py-0.5 text-xs"
                            item-icon-class="h-3 w-3"
                            :match-trigger-width="false"
                            @update:open="(value: boolean) => (openSortMenuCol = value ? col.index : null)"
                            @select="(value: string) => handleSelectSort(value, col.name, col.index, col.tooltipType || col.headerType)"
                          >
                            <template #trigger="{ open, toggle }">
                              <button
                                type="button"
                                class="flex h-4 w-4 shrink-0 items-center justify-center rounded"
                                :class="isColumnSorted(col.name, col.index) ? 'bg-primary text-primary-foreground opacity-100 shadow-sm hover:bg-primary/90' : 'text-muted-foreground opacity-80 hover:bg-accent hover:text-foreground'"
                                :title="t('grid.sortOptions')"
                                :aria-label="t('grid.sortOptions')"
                                aria-haspopup="menu"
                                :aria-expanded="open"
                                @pointerdown.stop
                                @mousedown.stop
                                @click.stop="$event.shiftKey ? handleToggleSort(col.name, col.index, col.tooltipType || col.headerType) : toggle()"
                                @contextmenu.prevent.stop="toggle"
                              >
                                <ArrowUp v-if="isColumnSorted(col.name, col.index) && section.sortDirection === 'asc'" class="h-3 w-3 shrink-0" />
                                <ArrowDown v-else-if="isColumnSorted(col.name, col.index) && section.sortDirection === 'desc'" class="h-3 w-3 shrink-0" />
                                <ArrowUpDown v-else class="h-3 w-3 shrink-0" />
                              </button>
                            </template>
                          </LightDropdownMenu>
                        </template>
                      </DataGridColumnHeader>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(rowIndex, visRow) in displayedWorkingRowOrder" :key="`row-${rowIndex}`" class="border-b transition-colors hover:bg-muted/20" :class="deletedSet.has(rowIndex) ? 'bg-red-500/10 text-red-700/80 dark:text-red-300/80 line-through' : ''">
                    <td
                      v-if="pane === 'left'"
                      class="sticky left-0 z-10 border-r bg-background/95 px-2 py-1 text-center font-mono text-[11px] text-muted-foreground cursor-pointer hover:bg-muted"
                      :class="[deletedSet.has(rowIndex) ? 'bg-red-500/15 text-red-700 dark:text-red-300 font-semibold' : '', normalizedSelection && visRow >= normalizedSelection.minRow && visRow <= normalizedSelection.maxRow ? 'bg-primary/10 text-foreground font-medium' : '']"
                      @pointerdown="handleRowHeaderPointerDown($event, visRow)"
                      @pointerenter="handleRowHeaderPointerEnter(visRow)"
                      @contextmenu="openCellContextMenu($event, visRow, 0)"
                    >
                      <span v-if="deletedSet.has(rowIndex)">-</span>
                      <span v-else>{{ visRow + 1 }}</span>
                    </td>
                    <td
                      v-for="(col, visCol) in visibleColumns"
                      :key="col.index"
                      class="relative max-w-[320px] border-r px-2.5 py-1 font-mono text-[12px] whitespace-nowrap overflow-hidden text-ellipsis cursor-cell"
                      :class="[
                        isFocusCell(visRow, visCol) ? 'ring-2 ring-inset ring-primary bg-primary/10' : isSelectedCell(visRow, visCol) ? 'bg-primary/10 ring-1 ring-inset ring-primary/40' : '',
                        isCellInVisualRange(normalizedFillPreview, visRow, visCol) ? 'outline-1 outline-dashed outline-primary/70' : '',
                        isCellDirty(rowIndex, col.index) && !readSectionVisualCellStyle(section, visRow, col.index)?.backgroundColor ? 'bg-amber-500/15 dark:bg-amber-500/20' : '',
                        existingCellValue(rowIndex, col.index) === null ? 'text-muted-foreground/60 italic' : 'text-foreground',
                      ]"
                      :style="[getColumnWidthStyle(col.index), getCellInlineCss(visRow, col.index)]"
                      :title="isCellDirty(rowIndex, col.index) ? `${t('testSheet.baselineValue')}: ${formatCellDisplay(section.baselineRows[rowIndex]?.[col.index] ?? null, col.index)}` : formatCellDisplay(existingCellValue(rowIndex, col.index), col.index)"
                      @pointerdown="handleCellPointerDown($event, visRow, visCol)"
                      @pointerenter="handleCellPointerEnter(visRow, visCol)"
                      @dblclick="startInlineEdit(visRow, visCol)"
                      @contextmenu="openCellContextMenu($event, visRow, visCol)"
                    >
                      <span v-if="isCellDirty(rowIndex, col.index)" class="pointer-events-none absolute top-0 right-0 h-0 w-0 border-t-[6px] border-l-[6px] border-t-amber-500 border-l-transparent" />
                      <input v-if="isCellEditing(visRow, col.index) && activePane === pane" ref="editorInputRef" v-model="editText" type="text" class="h-5 w-full bg-background px-1 font-mono text-[12px] text-foreground outline-none border border-primary rounded-xs" @blur="commitInlineEdit" />
                      <span v-else>{{ formatCellDisplay(existingCellValue(rowIndex, col.index), col.index) }}</span>
                      <div v-if="isFillHandleCell(visRow, visCol)" class="absolute right-0 bottom-0 z-20 h-2 w-2 cursor-crosshair bg-primary ring-1 ring-background" :title="t('testSheet.fillHandleHint')" @pointerdown="startFillHandleDrag" />
                    </td>
                  </tr>

                  <tr v-for="(newRow, newIdx) in section.newRows" :key="`new-${newIdx}`" class="border-b bg-emerald-500/10 hover:bg-emerald-500/15">
                    <td
                      v-if="pane === 'left'"
                      class="sticky left-0 z-10 border-r bg-emerald-500/15 px-1.5 py-1 text-center font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 cursor-pointer"
                      :class="normalizedSelection && section.workingRows.length + newIdx >= normalizedSelection.minRow && section.workingRows.length + newIdx <= normalizedSelection.maxRow ? 'ring-1 ring-inset ring-primary/50' : ''"
                      @pointerdown="handleRowHeaderPointerDown($event, section.workingRows.length + newIdx)"
                      @pointerenter="handleRowHeaderPointerEnter(section.workingRows.length + newIdx)"
                      @contextmenu="openCellContextMenu($event, section.workingRows.length + newIdx, 0)"
                    >
                      <div class="flex items-center justify-center gap-1">
                        <span>+</span>
                        <button type="button" class="rounded p-0.5 hover:bg-emerald-500/20" :title="t('testSheet.contextRemoveDraftRow')" @pointerdown.stop @click.stop="testSheetStore.removeNewRow(sessionId, section.id, newIdx)">
                          <Undo2 class="h-2.5 w-2.5" />
                        </button>
                      </div>
                    </td>
                    <td
                      v-for="(col, visCol) in visibleColumns"
                      :key="col.index"
                      class="relative max-w-[320px] border-r px-2.5 py-1 font-mono text-[12px] whitespace-nowrap overflow-hidden text-ellipsis cursor-cell"
                      :class="[
                        isFocusCell(section.workingRows.length + newIdx, visCol) ? 'ring-2 ring-inset ring-primary bg-primary/10' : isSelectedCell(section.workingRows.length + newIdx, visCol) ? 'bg-primary/10 ring-1 ring-inset ring-primary/40' : '',
                        isCellInVisualRange(normalizedFillPreview, section.workingRows.length + newIdx, visCol) ? 'outline-1 outline-dashed outline-primary/70' : '',
                        (newRow[col.index] ?? null) === null ? 'text-muted-foreground/60 italic' : 'text-foreground',
                      ]"
                      :style="[getColumnWidthStyle(col.index), getCellInlineCss(section.workingRows.length + newIdx, col.index)]"
                      @pointerdown="handleCellPointerDown($event, section.workingRows.length + newIdx, visCol)"
                      @pointerenter="handleCellPointerEnter(section.workingRows.length + newIdx, visCol)"
                      @dblclick="startInlineEdit(section.workingRows.length + newIdx, visCol)"
                      @contextmenu="openCellContextMenu($event, section.workingRows.length + newIdx, visCol)"
                    >
                      <input
                        v-if="isCellEditing(section.workingRows.length + newIdx, col.index) && activePane === pane"
                        ref="editorInputRef"
                        v-model="editText"
                        type="text"
                        class="h-5 w-full bg-background px-1 font-mono text-[12px] text-foreground outline-none border border-primary rounded-xs"
                        @blur="commitInlineEdit"
                      />
                      <span v-else>{{ formatCellDisplay(newRow[col.index] ?? null, col.index) }}</span>
                      <div v-if="isFillHandleCell(section.workingRows.length + newIdx, visCol)" class="absolute right-0 bottom-0 z-20 h-2 w-2 cursor-crosshair bg-primary ring-1 ring-background" :title="t('testSheet.fillHandleHint')" @pointerdown="startFillHandleDrag" />
                    </td>
                  </tr>

                  <tr v-if="hasTrailingBlankRow" key="trailing-blank" class="border-b bg-muted/10 hover:bg-muted/25">
                    <td
                      v-if="pane === 'left'"
                      class="sticky left-0 z-10 border-r bg-muted/30 px-2 py-1 text-center font-mono text-[11px] italic text-muted-foreground cursor-pointer hover:bg-muted"
                      :class="normalizedSelection && blankRowVisIndex >= normalizedSelection.minRow && blankRowVisIndex <= normalizedSelection.maxRow ? 'bg-primary/10 text-primary font-semibold' : ''"
                      :title="t('testSheet.trailingBlankRowHint')"
                      @pointerdown="handleRowHeaderPointerDown($event, blankRowVisIndex)"
                      @pointerenter="handleRowHeaderPointerEnter(blankRowVisIndex)"
                      @contextmenu="openCellContextMenu($event, blankRowVisIndex, 0)"
                    >
                      *
                    </td>
                    <td
                      v-for="(col, visCol) in visibleColumns"
                      :key="col.index"
                      class="relative max-w-[320px] border-r px-2.5 py-1 font-mono text-[12px] whitespace-nowrap overflow-hidden text-ellipsis cursor-cell text-foreground"
                      :class="[isFocusCell(blankRowVisIndex, visCol) ? 'ring-2 ring-inset ring-primary bg-primary/10' : isSelectedCell(blankRowVisIndex, visCol) ? 'bg-primary/10 ring-1 ring-inset ring-primary/40' : '']"
                      :style="getColumnWidthStyle(col.index)"
                      :title="t('testSheet.trailingBlankRowHint')"
                      @pointerdown="handleCellPointerDown($event, blankRowVisIndex, visCol)"
                      @pointerenter="handleCellPointerEnter(blankRowVisIndex, visCol)"
                      @dblclick="startInlineEdit(blankRowVisIndex, visCol)"
                      @contextmenu="openCellContextMenu($event, blankRowVisIndex, visCol)"
                    >
                      <input
                        v-if="isCellEditing(blankRowVisIndex, col.index) && activePane === pane"
                        ref="editorInputRef"
                        v-model="editText"
                        type="text"
                        class="h-5 w-full bg-background px-1 font-mono text-[12px] text-foreground outline-none border border-primary rounded-xs"
                        @blur="commitInlineEdit"
                      />
                      <span v-else class="inline-block min-h-[1em]">&nbsp;</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div
              v-if="isVerticalSplit && paneIdx === 0"
              class="relative z-30 flex w-1.5 shrink-0 cursor-col-resize items-center justify-center bg-slate-300/85 hover:bg-blue-500/80 dark:bg-slate-700 dark:hover:bg-blue-500 transition-colors"
              :title="t('testSheet.resizeSplitHint')"
              @pointerdown="startResizeSplit"
            >
              <div class="h-6 w-0.5 rounded-full bg-slate-500/60 dark:bg-slate-400/60" />
            </div>
          </template>
        </div>
        <div class="h-1.5 cursor-row-resize bg-border/40 hover:bg-primary/40 transition-colors" :title="t('testSheet.resizeHeightHint')" @pointerdown="startResizeHeight" />
      </div>
    </div>

    <CustomContextMenu ref="contextMenuRef" :items="contextMenuItems" />

    <Dialog v-model:open="dateDialogOpen">
      <DialogContent class="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>{{ t("testSheet.customDateDialogTitle") }}</DialogTitle>
        </DialogHeader>

        <div class="space-y-3 py-1 text-xs">
          <div class="flex rounded-md border bg-muted/40 p-0.5">
            <button type="button" class="flex-1 rounded px-2.5 py-1 font-medium transition-colors" :class="dateDialogMode === 'offset' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'" @click="dateDialogMode = 'offset'">
              {{ t("testSheet.customDateModeOffset") }}
            </button>
            <button type="button" class="flex-1 rounded px-2.5 py-1 font-medium transition-colors" :class="dateDialogMode === 'exact' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'" @click="dateDialogMode = 'exact'">
              {{ t("testSheet.customDateModeExact") }}
            </button>
          </div>

          <div v-if="dateDialogMode === 'offset'" class="space-y-2.5">
            <div class="flex flex-wrap gap-1.5">
              <button type="button" class="rounded border px-2 py-0.5 hover:bg-muted" @click="applyDatePresetOffset({ days: 7 })">+7d</button>
              <button type="button" class="rounded border px-2 py-0.5 hover:bg-muted" @click="applyDatePresetOffset({ days: -7 })">-7d</button>
              <button type="button" class="rounded border px-2 py-0.5 hover:bg-muted" @click="applyDatePresetOffset({ years: 1 })">+1y</button>
              <button type="button" class="rounded border px-2 py-0.5 hover:bg-muted" @click="applyDatePresetOffset({ hours: 1 })">+1h</button>
              <button type="button" class="rounded border px-2 py-0.5 hover:bg-muted" @click="applyDatePresetOffset({ minutes: 30 })">+30m</button>
            </div>
            <div class="grid grid-cols-3 gap-2">
              <label class="space-y-1">
                <span class="text-[11px] text-muted-foreground">{{ t("testSheet.dateUnitYears") }}</span>
                <input v-model.number="dateOffset.years" type="number" class="h-7 w-full rounded border bg-background px-2 font-mono text-xs" />
              </label>
              <label class="space-y-1">
                <span class="text-[11px] text-muted-foreground">{{ t("testSheet.dateUnitMonths") }}</span>
                <input v-model.number="dateOffset.months" type="number" class="h-7 w-full rounded border bg-background px-2 font-mono text-xs" />
              </label>
              <label class="space-y-1">
                <span class="text-[11px] text-muted-foreground">{{ t("testSheet.dateUnitDays") }}</span>
                <input v-model.number="dateOffset.days" type="number" class="h-7 w-full rounded border bg-background px-2 font-mono text-xs" />
              </label>
              <label class="space-y-1">
                <span class="text-[11px] text-muted-foreground">{{ t("testSheet.dateUnitHours") }}</span>
                <input v-model.number="dateOffset.hours" type="number" class="h-7 w-full rounded border bg-background px-2 font-mono text-xs" />
              </label>
              <label class="space-y-1">
                <span class="text-[11px] text-muted-foreground">{{ t("testSheet.dateUnitMinutes") }}</span>
                <input v-model.number="dateOffset.minutes" type="number" class="h-7 w-full rounded border bg-background px-2 font-mono text-xs" />
              </label>
              <label class="space-y-1">
                <span class="text-[11px] text-muted-foreground">{{ t("testSheet.dateUnitSeconds") }}</span>
                <input v-model.number="dateOffset.seconds" type="number" class="h-7 w-full rounded border bg-background px-2 font-mono text-xs" />
              </label>
            </div>
          </div>

          <div v-else class="space-y-2">
            <div class="flex items-center gap-2">
              <input v-model="dateExactValue" type="text" placeholder="YYYY-MM-DD HH:mm:ss" class="h-8 flex-1 rounded border bg-background px-2.5 font-mono text-xs" />
              <Button type="button" size="sm" variant="outline" class="h-8 px-2.5 text-xs" @click="dateExactValue = formatCurrentLocalDateTime(true)">
                {{ t("testSheet.dateNow") }}
              </Button>
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" size="sm" @click="dateDialogOpen = false">{{ t("common.cancel") }}</Button>
          <Button type="button" size="sm" @click="confirmCustomDateDialog">{{ t("common.apply") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>
</template>
