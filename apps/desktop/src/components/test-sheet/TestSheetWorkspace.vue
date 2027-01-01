<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowLeft, Bookmark, ChevronsDownUp, ChevronsUpDown, Clock, DatabaseZap, FileCode2, FileSpreadsheet, FileText, GitCompareArrows, Link2, Loader2, Palette, PlayCircle, RotateCw, ShieldCheck, Tag, Unlink, Upload, X } from "@lucide/vue";
import ExcelActionIcon from "@/components/icons/ExcelActionIcon.vue";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useQueryStore } from "@/stores/queryStore";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { useToast } from "@/composables/useToast";
import { copyToClipboard } from "@/lib/common/clipboard";
import { displayCellValue } from "@/lib/dataGrid/cellValue";
import { sectionChangeCounts, sessionTotalChangeCount, sessionTotalFullSyncCount } from "@/lib/testSheet/testSheetImport";
import { computeLinkedRowsMap } from "@/lib/testSheet/testSheetRelations";
import { buildDiffEvidenceHtml, buildDiffEvidenceMarkdown } from "@/lib/testSheet/testSheetDiffExport";
import { isSalesforceDatabaseType } from "@/lib/testSheet/testSheetSalesforce";
import TestSheetTableSection from "./TestSheetTableSection.vue";
import TestSheetSnapLayoutBar, { type SnapLayoutSlotPreview } from "./TestSheetSnapLayoutBar.vue";
import TestSheetDiffSection from "./TestSheetDiffSection.vue";
import TestSheetChartView from "./TestSheetChartView.vue";
import TestSheetImportPreviewDialog from "./TestSheetImportPreviewDialog.vue";
import TestSheetSnapshotDialog from "./TestSheetSnapshotDialog.vue";
import TestSheetAgentExportDialog from "./TestSheetAgentExportDialog.vue";
import TestSheetFormatRibbon from "./TestSheetFormatRibbon.vue";
import type { QueryTab } from "@/types/database";
import type { TestSheetImportMode, TestSheetLayoutPreset, TestSheetSection } from "@/types/testSheet";

const props = defineProps<{
  tab: QueryTab;
  sessionId?: string;
}>();

const { t } = useI18n();
const { toast } = useToast();
const queryStore = useQueryStore();
const testSheetStore = useTestSheetStore();

const importDialogOpen = ref(false);
const importDialogMode = ref<TestSheetImportMode>("changes");
const snapshotDialogOpen = ref(false);
const agentExportDialogOpen = ref(false);
const onlyChangedDiff = ref(true);
const showFormatRibbon = ref(false);
const isExcelComExporting = ref(false);
const isExcelComReading = ref(false);
const sectionsContainerRef = ref<HTMLElement | null>(null);
let sectionsResizeObserver: ResizeObserver | null = null;

const effectiveSessionId = computed(() => props.sessionId ?? props.tab.activeTestSheetSessionId ?? props.tab.testSheetSessionId);
const session = computed(() => testSheetStore.getSession(effectiveSessionId.value));
const sourceTabSessions = computed(() => (session.value ? testSheetStore.getSessionsForSourceTab(session.value.sourceTabId) : []));
const totalChanges = computed(() => (session.value ? sessionTotalChangeCount(session.value) : 0));
const totalFullSyncRows = computed(() => (session.value ? sessionTotalFullSyncCount(session.value) : 0));
const linkedRowsMap = computed(() => (session.value ? computeLinkedRowsMap(session.value, session.value.linkedAnchor) : {}));

async function handleCopyDiffMarkdown() {
  if (!session.value) return;
  const md = buildDiffEvidenceMarkdown(session.value, { showCodeCommentLabels: session.value.showCodeCommentLabels === true });
  await copyToClipboard(md);
  toast(t("testSheet.diffEvidenceCopiedToast"), 2500);
}

function handleDownloadDiffHtml() {
  if (!session.value) return;
  const html = buildDiffEvidenceHtml(session.value, { showCodeCommentLabels: session.value.showCodeCommentLabels === true });
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `db-diff-evidence-${Date.now()}.html`;
  a.click();
  URL.revokeObjectURL(url);
  toast(t("testSheet.diffEvidenceExportedToast"), 2500);
}

function applyProportionalHeights() {
  const s = session.value;
  const el = sectionsContainerRef.value;
  if (!s || !el || s.viewMode !== "sheet") return;
  const h = el.clientHeight;
  if (h > 0) {
    testSheetStore.rebalanceSectionHeights(s.id, h);
  }
}

watch(
  sectionsContainerRef,
  (el) => {
    sectionsResizeObserver?.disconnect();
    if (el && typeof ResizeObserver !== "undefined") {
      if (!sectionsResizeObserver) {
        sectionsResizeObserver = new ResizeObserver(() => {
          applyProportionalHeights();
        });
      }
      sectionsResizeObserver.observe(el);
      void nextTick(applyProportionalHeights);
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  sectionsResizeObserver?.disconnect();
  sectionsResizeObserver = null;
});

watch(
  () => [session.value?.id, session.value?.viewMode, session.value?.isExporting, session.value?.sections.map((s) => `${s.id}:${s.workingRows.length}:${s.newRows.length}:${s.collapsed}`).join(",")],
  () => {
    void nextTick(applyProportionalHeights);
  },
);

function openApplyDialog(mode: TestSheetImportMode) {
  importDialogMode.value = mode;
  importDialogOpen.value = true;
}

const diffSummary = computed(() => {
  const s = session.value;
  if (!s) return { changedTables: 0, added: 0, modified: 0, removed: 0 };
  let changedTables = 0;
  let added = 0;
  let modified = 0;
  let removed = 0;
  for (const sec of s.sections) {
    if (!sec.diff || sec.diff.error) continue;
    if (sec.diff.addedCount + sec.diff.modifiedCount + sec.diff.removedCount > 0) {
      changedTables += 1;
    }
    added += sec.diff.addedCount;
    modified += sec.diff.modifiedCount;
    removed += sec.diff.removedCount;
  }
  return { changedTables, added, modified, removed };
});

const visibleDiffSections = computed(() => {
  const s = session.value;
  if (!s) return [];
  if (!onlyChangedDiff.value) return s.sections;
  const changed = s.sections.filter((sec) => sec.diff && (sec.diff.error || sec.diff.addedCount + sec.diff.modifiedCount + sec.diff.removedCount > 0));
  return changed.length > 0 ? changed : s.sections;
});

const showCodeCommentLabels = computed({
  get: () => session.value?.showCodeCommentLabels === true,
  set: (value: boolean) => {
    if (session.value) {
      session.value.showCodeCommentLabels = value;
    }
  },
});

const showRelativeTimeHints = computed({
  get: () => session.value?.showRelativeTimeHints === true,
  set: (value: boolean) => {
    if (session.value) {
      session.value.showRelativeTimeHints = value;
    }
  },
});

function formatTimestamp(ms: number | undefined): string {
  if (!ms) return "";
  return new Date(ms).toLocaleTimeString();
}

function jumpToSourceTab() {
  if (!session.value) return;
  queryStore.closeActiveTestSheetOverlay(session.value.sourceTabId);
  queryStore.switchTab(session.value.sourceTabId);
}

function handleCloseSession(id: string) {
  const currentId = session.value?.id;
  const siblings = sourceTabSessions.value.filter((s) => s.id !== id);
  testSheetStore.closeSession(id);
  if (id === currentId && siblings.length > 0) {
    queryStore.activateTestSheetTab(siblings[0].id, siblings[0].sourceTabId);
  }
}

function scrollToSection(sectionId: string) {
  const prefix = session.value?.viewMode === "diff" ? "test-sheet-diff-" : "test-sheet-section-";
  const el = document.getElementById(`${prefix}${sectionId}`);
  el?.scrollIntoView({ behavior: "smooth", block: "start" });
}

const draggingSectionId = ref<string | null>(null);
const dragOverSectionId = ref<string | null>(null);
const hoveredSnapSlot = ref<SnapLayoutSlotPreview | null>(null);

const hasDecomposedRelations = computed(() => Boolean(session.value?.sections.some((sec) => Boolean(sec.salesforceParentLink || sec.isSubqueryChild))));

function isMainTableSection(sec: TestSheetSection): boolean {
  const s = session.value;
  if (!s) return false;
  if (s.linkFilterOnly && s.linkedAnchor) {
    return s.linkedAnchor.sectionId === sec.id;
  }
  return hasDecomposedRelations.value && !sec.salesforceParentLink && !sec.isSubqueryChild;
}

const activeLayoutPreset = computed<TestSheetLayoutPreset>(() => session.value?.layoutState?.preset ?? "stack");

const slottedLayoutEntries = computed<Array<{ slotIndex: number; section: TestSheetSection }>>(() => {
  const s = session.value;
  if (!s || activeLayoutPreset.value === "stack") return [];
  const slots = s.layoutState?.slots ?? {};
  const byId = new Map(s.sections.map((sec) => [sec.id, sec]));
  const maxSlots = activeLayoutPreset.value === "grid-2x2" ? 4 : activeLayoutPreset.value === "left-1-right-2" ? 3 : activeLayoutPreset.value === "left-1-right-all" ? 1 : 2;
  const entries: Array<{ slotIndex: number; section: TestSheetSection }> = [];
  for (let i = 0; i < maxSlots; i += 1) {
    const id = slots[i];
    if (!id) continue;
    const sec = byId.get(id);
    if (sec) entries.push({ slotIndex: i, section: sec });
  }
  return entries;
});

const unslottedSections = computed<TestSheetSection[]>(() => {
  const s = session.value;
  if (!s) return [];
  if (activeLayoutPreset.value === "stack" || slottedLayoutEntries.value.length === 0) {
    return s.sections;
  }
  const slottedIds = new Set(slottedLayoutEntries.value.map((e) => e.section.id));
  return s.sections.filter((sec) => !slottedIds.has(sec.id));
});

const activeLayoutGridClass = computed(() => {
  switch (activeLayoutPreset.value) {
    case "split-50-50":
      return "grid grid-cols-1 gap-3 lg:grid-cols-2 items-start";
    case "split-66-33":
      return "grid grid-cols-1 gap-3 lg:grid-cols-[2fr_1fr] items-start";
    case "left-1-right-2":
      return "grid grid-cols-1 gap-3 lg:grid-cols-2 items-start";
    case "grid-2x2":
      return "grid grid-cols-1 gap-3 lg:grid-cols-2 items-start";
    default:
      return "space-y-4";
  }
});

function layoutSlotClass(slotIndex: number): string {
  if (activeLayoutPreset.value === "left-1-right-2" && slotIndex === 0) {
    return "min-w-0 lg:row-span-2";
  }
  return "min-w-0";
}

function ghostPreviewRectClass(preview: SnapLayoutSlotPreview): string {
  switch (preview.preset) {
    case "stack":
      return "inset-4";
    case "split-50-50":
      return preview.slotIndex === 0 ? "top-4 bottom-4 left-4 right-[calc(50%+0.375rem)]" : "top-4 bottom-4 left-[calc(50%+0.375rem)] right-4";
    case "split-66-33":
      return preview.slotIndex === 0 ? "top-4 bottom-4 left-4 right-[calc(33.333%+0.375rem)]" : "top-4 bottom-4 left-[calc(66.666%+0.375rem)] right-4";
    case "left-1-right-2":
      if (preview.slotIndex === 0) return "top-4 bottom-4 left-4 right-[calc(50%+0.375rem)]";
      if (preview.slotIndex === 1) return "top-4 bottom-[calc(50%+0.375rem)] left-[calc(50%+0.375rem)] right-4";
      return "top-[calc(50%+0.375rem)] bottom-4 left-[calc(50%+0.375rem)] right-4";
    case "left-1-right-all":
      return preview.slotIndex === 0 ? "top-4 bottom-4 left-4 right-[calc(50%+0.375rem)]" : "top-4 bottom-4 left-[calc(50%+0.375rem)] right-4";
    case "grid-2x2":
      if (preview.slotIndex === 0) return "top-4 bottom-[calc(50%+0.375rem)] left-4 right-[calc(50%+0.375rem)]";
      if (preview.slotIndex === 1) return "top-4 bottom-[calc(50%+0.375rem)] left-[calc(50%+0.375rem)] right-4";
      if (preview.slotIndex === 2) return "top-[calc(50%+0.375rem)] bottom-4 left-4 right-[calc(50%+0.375rem)]";
      return "top-[calc(50%+0.375rem)] bottom-4 left-[calc(50%+0.375rem)] right-4";
  }
}

function handleSectionDragStart(sectionId: string, event: DragEvent) {
  draggingSectionId.value = sectionId;
  dragOverSectionId.value = sectionId;
  hoveredSnapSlot.value = null;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", sectionId);
  }
}

function handleSectionDragOver(sectionId: string, event: DragEvent) {
  if (!draggingSectionId.value) return;
  event.preventDefault();
  hoveredSnapSlot.value = null;
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = "move";
  }
  if (dragOverSectionId.value !== sectionId) {
    dragOverSectionId.value = sectionId;
  }
}

function handleSectionDragLeave(sectionId: string) {
  if (dragOverSectionId.value === sectionId) {
    dragOverSectionId.value = null;
  }
}

function handleSectionDrop(targetSectionId: string, event: DragEvent) {
  event.preventDefault();
  const fromId = draggingSectionId.value ?? event.dataTransfer?.getData("text/plain") ?? null;
  draggingSectionId.value = null;
  dragOverSectionId.value = null;
  hoveredSnapSlot.value = null;
  if (!session.value || !fromId || fromId === targetSectionId) return;
  testSheetStore.reorderSections(session.value.id, fromId, targetSectionId);
}

function handleSnapLayoutDrop(slot: SnapLayoutSlotPreview, event: DragEvent) {
  const fromId = draggingSectionId.value ?? event.dataTransfer?.getData("text/plain") ?? null;
  draggingSectionId.value = null;
  dragOverSectionId.value = null;
  hoveredSnapSlot.value = null;
  if (!session.value || !fromId) return;
  testSheetStore.assignSectionToLayoutSlot(session.value.id, fromId, slot.preset, slot.slotIndex);
}

function handleSectionDragEnd() {
  draggingSectionId.value = null;
  dragOverSectionId.value = null;
  hoveredSnapSlot.value = null;
}

async function jumpToSheetSection(sectionId: string) {
  if (!session.value) return;
  testSheetStore.setViewMode(session.value.id, "sheet");
  await nextTick();
  scrollToSection(sectionId);
}

async function handleDiff() {
  if (!session.value) return;
  try {
    await testSheetStore.diffSession(session.value.id);
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 5000);
  }
}

async function handleReExport() {
  if (!session.value) return;
  try {
    await testSheetStore.exportFromQueryTab(session.value.sourceTabId, session.value.sourceSql);
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 5000);
  }
}

async function handleExportToExcelCom() {
  if (!session.value || isExcelComExporting.value) return;
  isExcelComExporting.value = true;
  try {
    const res = await testSheetStore.exportSessionToExcelCom(session.value.id);
    const key = res.createdNewSheet ? "testSheet.excelComExportSuccessNewSheet" : "testSheet.excelComExportSuccess";
    toast(
      t(key, {
        tables: res.tablesWritten,
        rows: res.rowsWritten,
        sheet: res.sheetName,
        workbook: res.workbookName,
      }),
      4000,
    );
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 6000);
  } finally {
    isExcelComExporting.value = false;
  }
}

const pageSizeOptions = [50, 100, 200, 500, 1000];

const selectedPageSize = computed({
  get: () => session.value?.pageSize ?? 100,
  set: (val: number) => {
    if (!session.value) return;
    void testSheetStore.setSessionPageSize(session.value.id, Number(val)).catch((err) => {
      toast(err instanceof Error ? err.message : String(err), 5000);
    });
  },
});

const exportProgressPercent = computed(() => {
  const prog = session.value?.exportProgress;
  if (!prog || prog.totalStatements <= 0) return 0;
  return Math.min(100, Math.round((prog.completedStatements / prog.totalStatements) * 100));
});

function formatRemainingEta(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || ms <= 0) return "";
  const secs = Math.max(1, Math.ceil(ms / 1000));
  if (secs < 60) return `~${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `~${mins}m ${rem}s`;
}

async function handleReadFromExcelCom() {
  if (!session.value || isExcelComReading.value) return;
  isExcelComReading.value = true;
  try {
    const res = await testSheetStore.importFromExcelCom(session.value.id);
    const totalTables = res.tables.length + (res.extraTables?.length ?? 0);
    const totalRows = res.tables.reduce((acc, item) => acc + item.rows.length, 0) + (res.extraTables ?? []).reduce((acc, item) => acc + item.rows.length, 0);
    toast(
      t("testSheet.excelComReadSuccess", {
        tables: totalTables,
        rows: totalRows,
        sheet: res.sheetName,
      }),
      4000,
    );
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 6000);
  } finally {
    isExcelComReading.value = false;
  }
}
</script>

<template>
  <div class="relative flex h-full min-h-0 flex-col bg-slate-100/90 dark:bg-slate-950/70">
    <div v-if="!session" class="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
      {{ t("testSheet.sessionExpired") }}
    </div>

    <template v-else>
      <div class="mx-3 mt-2 shrink-0 rounded-lg border border-slate-300/90 bg-background px-3 py-1.5 space-y-1.5 shadow-[0_2px_8px_rgba(15,23,42,0.08)] dark:border-slate-700/80 dark:shadow-[0_2px_10px_rgba(0,0,0,0.45)]">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <!-- Left: Context Info (top-left) + Result Quick-Jump Chips (bottom-left) -->
          <div class="flex min-w-0 flex-1 flex-col justify-between gap-2 self-stretch">
            <div class="flex flex-wrap items-center gap-2 text-xs">
              <FileSpreadsheet class="h-4 w-4 text-blue-600 dark:text-blue-400" />
              <span class="font-semibold text-foreground">{{ session.sourceTitle }}</span>
              <span class="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                {{ session.database || "-" }}<template v-if="session.schema">.{{ session.schema }}</template>
              </span>
              <span class="text-[11px] text-muted-foreground">
                {{ t("testSheet.exportedAt", { time: formatTimestamp(session.exportedAt) }) }}
              </span>
              <Button variant="ghost" size="sm" class="h-6 gap-1 px-2 text-[11px]" @click="jumpToSourceTab">
                <ArrowLeft class="h-3 w-3" />
                {{ t("testSheet.backToSql") }}
              </Button>
              <Button variant="ghost" size="sm" class="h-6 w-6 p-0 text-muted-foreground hover:text-destructive" :title="t('testSheet.closeSessionTooltip')" @click="handleCloseSession(session.id)">
                <X class="h-3.5 w-3.5" />
              </Button>
            </div>

            <div class="flex flex-wrap items-center gap-1">
              <button
                v-for="sec in session.sections"
                :key="sec.id"
                type="button"
                draggable="true"
                class="inline-flex cursor-grab items-center gap-1 rounded border bg-background px-2 py-0.5 text-[11px] hover:bg-muted active:cursor-grabbing transition-all"
                :class="[
                  draggingSectionId === sec.id ? 'opacity-45' : '',
                  dragOverSectionId === sec.id && draggingSectionId && draggingSectionId !== sec.id ? 'ring-2 ring-primary/70 border-primary/70 bg-primary/10' : '',
                  isMainTableSection(sec) ? 'border-blue-400/80 bg-blue-50/70 dark:border-blue-500/60 dark:bg-blue-950/35' : '',
                ]"
                @click="scrollToSection(sec.id)"
                @dragstart="handleSectionDragStart(sec.id, $event)"
                @dragover="handleSectionDragOver(sec.id, $event)"
                @dragleave="handleSectionDragLeave(sec.id)"
                @drop="handleSectionDrop(sec.id, $event)"
                @dragend="handleSectionDragEnd"
              >
                <span v-if="isMainTableSection(sec)" class="h-1.5 w-1.5 shrink-0 rounded-full bg-blue-600 dark:bg-blue-400" />
                <span class="font-mono text-muted-foreground">#{{ sec.statementIndex + 1 }}</span>
                <span :class="isMainTableSection(sec) ? 'font-semibold text-blue-900 dark:text-blue-100' : 'font-medium'">{{ sec.title }}</span>
                <span v-if="sectionChangeCounts(sec).total > 0" class="rounded bg-amber-500/20 px-1 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                  {{ sectionChangeCounts(sec).total }}
                </span>
              </button>
              <button
                v-if="activeLayoutPreset !== 'stack'"
                type="button"
                class="inline-flex items-center gap-1 rounded border border-sky-400/70 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-800 hover:bg-sky-100 dark:border-sky-500/60 dark:bg-sky-500/20 dark:text-sky-200 dark:hover:bg-sky-500/30 transition-colors"
                title="Reset layout to single-column stack"
                @click="testSheetStore.resetSectionLayout(session.id)"
              >
                <X class="h-3 w-3" />
                Reset Layout
              </button>
            </div>
          </div>

          <!-- Top-Right: Compact 2-Row Excel-Style Ribbon Toolbox -->
          <div class="flex max-w-full shrink-0 flex-nowrap items-stretch justify-end gap-0.5 overflow-x-auto">
            <!-- Group 1: View & Pagination -->
            <div class="flex flex-col justify-between border-r border-slate-200/90 pr-1.5 dark:border-slate-800">
              <div class="flex flex-col gap-0.5">
                <div class="flex h-5 items-center rounded border border-blue-200/80 bg-blue-50/70 p-0.5 text-[10px] dark:border-blue-800/50 dark:bg-blue-950/35">
                  <button
                    type="button"
                    class="h-4 rounded px-1.5 font-medium leading-none transition-colors"
                    :class="session.viewMode === 'sheet' ? 'bg-blue-600 text-white shadow-xs dark:bg-blue-500' : 'text-blue-700 hover:bg-blue-100/70 dark:text-blue-200 dark:hover:bg-blue-900/40'"
                    @click="testSheetStore.setViewMode(session.id, 'sheet')"
                  >
                    {{ t("testSheet.sheetView") }}
                  </button>
                  <button
                    type="button"
                    class="h-4 rounded px-1.5 font-medium leading-none transition-colors"
                    :class="session.viewMode === 'diff' ? 'bg-blue-600 text-white shadow-xs dark:bg-blue-500' : 'text-blue-700 hover:bg-blue-100/70 dark:text-blue-200 dark:hover:bg-blue-900/40'"
                    @click="testSheetStore.setViewMode(session.id, 'diff')"
                  >
                    {{ t("testSheet.diffView") }}
                  </button>
                </div>
                <div class="flex h-5 items-center justify-between gap-1 rounded border bg-background px-1.5 text-[10px]" :title="t('testSheet.pageSizeTooltip')">
                  <span class="text-muted-foreground">{{ t("testSheet.pageSizeLabel") }}</span>
                  <select v-model.number="selectedPageSize" class="bg-transparent font-medium text-foreground outline-none cursor-pointer tabular-nums" :disabled="session.isExporting" :aria-label="t('testSheet.pageSizeTooltip')">
                    <option v-for="opt in pageSizeOptions" :key="opt" :value="opt">{{ opt }}</option>
                  </select>
                </div>
              </div>
              <div class="mt-0.5 text-center text-[9px] leading-none text-muted-foreground select-none">
                {{ t("testSheet.ribbonGroupViewPage") }}
              </div>
            </div>

            <!-- Group 2: DB Sync -->
            <div class="flex flex-col justify-between border-r border-slate-200/90 px-1.5 dark:border-slate-800">
              <div class="flex items-center gap-0.5">
                <button
                  type="button"
                  class="relative flex h-10 min-w-[44px] flex-col items-center justify-center gap-0.5 rounded px-1 text-[10px] font-medium transition-colors disabled:opacity-40"
                  :class="totalChanges > 0 ? 'text-blue-700 hover:bg-blue-50 dark:text-blue-300 dark:hover:bg-blue-950/40' : 'text-muted-foreground'"
                  :title="t('testSheet.workspaceImportTooltip')"
                  :aria-label="t('testSheet.workspaceImportButton')"
                  :disabled="totalChanges === 0 || session.isImporting || session.isExporting"
                  @click="openApplyDialog('changes')"
                >
                  <Upload class="h-3.5 w-3.5" />
                  <span class="leading-none">{{ t("testSheet.ribbonCommitChanges") }}</span>
                  <span v-if="totalChanges > 0" class="absolute top-0 right-0 rounded-full bg-blue-600 px-1 text-[9px] leading-tight text-white tabular-nums">{{ totalChanges }}</span>
                </button>
                <button
                  type="button"
                  class="relative flex h-10 min-w-[44px] flex-col items-center justify-center gap-0.5 rounded px-1 text-[10px] font-medium transition-colors disabled:opacity-40"
                  :class="totalFullSyncRows > 0 ? 'text-sky-700 hover:bg-sky-50 dark:text-sky-300 dark:hover:bg-sky-950/40' : 'text-muted-foreground'"
                  :title="t('testSheet.workspaceFullSyncTooltip')"
                  :aria-label="t('testSheet.workspaceFullSyncButton')"
                  :disabled="totalFullSyncRows === 0 || session.isImporting || session.isExporting"
                  @click="openApplyDialog('full-sync')"
                >
                  <DatabaseZap class="h-3.5 w-3.5" />
                  <span class="leading-none">{{ t("testSheet.ribbonFullSync") }}</span>
                  <span v-if="totalFullSyncRows > 0" class="absolute top-0 right-0 rounded-full bg-sky-600 px-1 text-[9px] leading-tight text-white tabular-nums">{{ totalFullSyncRows }}</span>
                </button>
              </div>
              <div class="mt-0.5 text-center text-[9px] leading-none text-muted-foreground select-none">
                {{ t("testSheet.ribbonGroupDbSync") }}
              </div>
            </div>

            <!-- Group 3: Compare & Refresh -->
            <div class="flex flex-col justify-between border-r border-slate-200/90 px-1.5 dark:border-slate-800">
              <div class="flex items-center gap-0.5">
                <button
                  type="button"
                  class="flex h-10 min-w-[42px] flex-col items-center justify-center gap-0.5 rounded px-1 text-[10px] font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-40 dark:text-blue-300 dark:hover:bg-blue-950/40 transition-colors"
                  :title="t('testSheet.workspaceDiffTooltip')"
                  :aria-label="t('testSheet.workspaceDiffButton')"
                  :disabled="session.isDiffing || session.isExporting"
                  @click="handleDiff"
                >
                  <Loader2 v-if="session.isDiffing" class="h-3.5 w-3.5 animate-spin" />
                  <GitCompareArrows v-else class="h-3.5 w-3.5" />
                  <span class="leading-none">{{ t("testSheet.ribbonDiffDb") }}</span>
                </button>
                <button
                  type="button"
                  class="flex h-10 min-w-[42px] flex-col items-center justify-center gap-0.5 rounded px-1 text-[10px] font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-40 dark:text-blue-300 dark:hover:bg-blue-950/40 transition-colors"
                  :title="t('testSheet.reExportTooltip')"
                  :aria-label="t('testSheet.reExport')"
                  :disabled="session.isExporting"
                  @click="handleReExport"
                >
                  <Loader2 v-if="session.isExporting" class="h-3.5 w-3.5 animate-spin" />
                  <RotateCw v-else class="h-3.5 w-3.5" />
                  <span class="leading-none">{{ t("testSheet.ribbonReExport") }}</span>
                </button>
                <button
                  type="button"
                  class="flex h-10 min-w-[44px] flex-col items-center justify-center gap-0.5 rounded px-1 text-[10px] font-medium text-violet-700 hover:bg-violet-50 disabled:opacity-40 dark:text-violet-300 dark:hover:bg-violet-950/40 transition-colors"
                  :title="t('testSheet.snapshotDialogTitle')"
                  :disabled="session.isExporting"
                  @click="snapshotDialogOpen = true"
                >
                  <Bookmark class="h-3.5 w-3.5" />
                  <span class="leading-none">{{ t("testSheet.ribbonSnapshots") }}</span>
                </button>
                <button
                  type="button"
                  class="flex h-10 min-w-[42px] flex-col items-center justify-center gap-0.5 rounded px-1 text-[10px] font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-40 dark:text-emerald-300 dark:hover:bg-emerald-950/40 transition-colors"
                  title="Copy masked data & schema for Agent"
                  :disabled="session.isExporting || session.sections.length === 0"
                  @click="agentExportDialogOpen = true"
                >
                  <ShieldCheck class="h-3.5 w-3.5" />
                  <span class="leading-none">Agent</span>
                </button>
                <button
                  type="button"
                  class="flex h-10 min-w-[44px] flex-col items-center justify-center gap-0.5 rounded px-1 text-[10px] font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-40 dark:text-indigo-300 dark:hover:bg-indigo-950/40 transition-colors"
                  :title="t('testSheet.verifySourceSqlTooltip')"
                  :disabled="session.verifyResult?.loading || session.isExporting"
                  @click="testSheetStore.verifySourceSql(session.id)"
                >
                  <Loader2 v-if="session.verifyResult?.loading" class="h-3.5 w-3.5 animate-spin" />
                  <PlayCircle v-else class="h-3.5 w-3.5" />
                  <span class="leading-none">{{ t("testSheet.ribbonVerifySql") }}</span>
                </button>
              </div>
              <div class="mt-0.5 text-center text-[9px] leading-none text-muted-foreground select-none">
                {{ t("testSheet.ribbonGroupCompareRefresh") }}
              </div>
            </div>

            <!-- Group 4: Display & View Tools (strictly 2 rows) -->
            <div class="flex flex-col justify-between border-r border-slate-200/90 px-1.5 dark:border-slate-800">
              <div class="grid grid-flow-col grid-rows-2 gap-x-1 gap-y-0.5">
                <button
                  type="button"
                  class="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10px] whitespace-nowrap transition-colors"
                  :class="showFormatRibbon ? 'bg-blue-100/90 text-blue-700 font-medium dark:bg-blue-900/50 dark:text-blue-200' : 'text-foreground hover:bg-muted'"
                  :title="showFormatRibbon ? t('testSheet.hideFormatRibbonTooltip') : t('testSheet.showFormatRibbonTooltip')"
                  :aria-label="t('testSheet.formatRibbonToggle')"
                  :aria-pressed="showFormatRibbon"
                  @click="showFormatRibbon = !showFormatRibbon"
                >
                  <Palette class="h-3 w-3" />
                  <span>{{ t("testSheet.ribbonFormatBar") }}</span>
                </button>
                <button
                  type="button"
                  class="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10px] whitespace-nowrap transition-colors"
                  :class="showCodeCommentLabels ? 'bg-blue-100/90 text-blue-700 font-medium dark:bg-blue-900/50 dark:text-blue-200' : 'text-foreground hover:bg-muted'"
                  :title="t('testSheet.showCodeMeaningsTooltip')"
                  :aria-label="t('testSheet.showCodeMeanings')"
                  :aria-pressed="showCodeCommentLabels"
                  @click="showCodeCommentLabels = !showCodeCommentLabels"
                >
                  <Tag class="h-3 w-3" />
                  <span>{{ t("testSheet.showCodeMeanings") }}</span>
                </button>
                <button
                  type="button"
                  class="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10px] whitespace-nowrap transition-colors"
                  :class="showRelativeTimeHints ? 'bg-blue-100/90 text-blue-700 font-medium dark:bg-blue-900/50 dark:text-blue-200' : 'text-foreground hover:bg-muted'"
                  :title="t('testSheet.showRelativeTimeHintsTooltip')"
                  :aria-label="t('testSheet.showRelativeTimeHints')"
                  :aria-pressed="showRelativeTimeHints"
                  @click="showRelativeTimeHints = !showRelativeTimeHints"
                >
                  <Clock class="h-3 w-3" />
                  <span>{{ t("testSheet.showRelativeTimeHints") }}</span>
                </button>
                <button
                  type="button"
                  class="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10px] whitespace-nowrap transition-colors"
                  :class="session.viewMode === 'chart' ? 'bg-blue-100/90 text-blue-700 font-medium dark:bg-blue-900/50 dark:text-blue-200' : 'text-foreground hover:bg-muted'"
                  :title="t('testSheet.chartTimelineTitle')"
                  :aria-label="t('testSheet.chartView')"
                  :aria-pressed="session.viewMode === 'chart'"
                  @click="testSheetStore.setViewMode(session.id, session.viewMode === 'chart' ? 'sheet' : 'chart')"
                >
                  <Clock class="h-3 w-3" />
                  <span>{{ t("testSheet.chartView") }}</span>
                </button>
                <button type="button" class="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10px] whitespace-nowrap text-foreground hover:bg-muted transition-colors" :title="t('testSheet.expandAll')" @click="testSheetStore.setAllSectionsCollapsed(session.id, false)">
                  <ChevronsUpDown class="h-3 w-3" />
                  <span>{{ t("testSheet.ribbonExpandAll") }}</span>
                </button>
                <button type="button" class="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10px] whitespace-nowrap text-foreground hover:bg-muted transition-colors" :title="t('testSheet.collapseAll')" @click="testSheetStore.setAllSectionsCollapsed(session.id, true)">
                  <ChevronsDownUp class="h-3 w-3" />
                  <span>{{ t("testSheet.ribbonCollapseAll") }}</span>
                </button>
                <button
                  v-if="isSalesforceDatabaseType(session.databaseType)"
                  type="button"
                  class="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10px] whitespace-nowrap transition-colors"
                  :class="session.salesforceQueryAll ? 'bg-amber-100/90 text-amber-800 font-medium dark:bg-amber-900/50 dark:text-amber-200' : 'text-foreground hover:bg-muted'"
                  title="Include soft-deleted and archived Salesforce records (/queryAll)"
                  :aria-pressed="Boolean(session.salesforceQueryAll)"
                  :disabled="session.isExporting"
                  @click="testSheetStore.toggleSalesforceQueryAll(session.id)"
                >
                  <DatabaseZap class="h-3 w-3" />
                  <span>queryAll</span>
                </button>
              </div>
              <div class="mt-0.5 text-center text-[9px] leading-none text-muted-foreground select-none">
                {{ t("testSheet.ribbonGroupDisplay") }}
              </div>
            </div>

            <!-- Group 5: Excel Interop (Far Right) -->
            <div class="flex flex-col justify-between pl-1.5">
              <div class="flex items-center gap-0.5">
                <button
                  type="button"
                  class="flex h-10 min-w-[44px] flex-col items-center justify-center gap-0.5 rounded px-1 text-[10px] font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-40 dark:text-emerald-300 dark:hover:bg-emerald-950/40 transition-colors"
                  :title="t('testSheet.excelComExportTooltip')"
                  :aria-label="t('testSheet.excelComExportButton')"
                  :disabled="isExcelComExporting || isExcelComReading || session.isExporting"
                  @click="handleExportToExcelCom"
                >
                  <Loader2 v-if="isExcelComExporting" class="h-3.5 w-3.5 animate-spin" />
                  <ExcelActionIcon v-else direction="export" class="h-3.5 w-3.5" />
                  <span class="leading-none">{{ t("testSheet.ribbonExportExcel") }}</span>
                </button>
                <button
                  type="button"
                  class="flex h-10 min-w-[44px] flex-col items-center justify-center gap-0.5 rounded px-1 text-[10px] font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-40 dark:text-emerald-300 dark:hover:bg-emerald-950/40 transition-colors"
                  :title="t('testSheet.excelComReadTooltip')"
                  :aria-label="t('testSheet.excelComReadButton')"
                  :disabled="isExcelComReading || isExcelComExporting || session.isExporting"
                  @click="handleReadFromExcelCom"
                >
                  <Loader2 v-if="isExcelComReading" class="h-3.5 w-3.5 animate-spin" />
                  <ExcelActionIcon v-else direction="import" class="h-3.5 w-3.5" />
                  <span class="leading-none">{{ t("testSheet.ribbonReadExcel") }}</span>
                </button>
              </div>
              <div class="mt-0.5 text-center text-[9px] leading-none text-muted-foreground select-none">
                {{ t("testSheet.ribbonGroupExcel") }}
              </div>
            </div>
          </div>
        </div>

        <div v-if="session.viewMode === 'sheet' && session.linkedAnchor" class="flex items-center justify-between gap-2 border-t border-sky-200/80 bg-sky-50/70 px-2.5 py-1 text-[11px] text-sky-800 dark:border-sky-800/50 dark:bg-sky-950/35 dark:text-sky-200">
          <span class="flex items-center gap-1.5 font-medium">
            <Link2 class="h-3.5 w-3.5" />
            {{ t("testSheet.linkedBannerActive") }}
          </span>
          <div class="flex items-center gap-1.5">
            <Button size="sm" :variant="session.linkFilterOnly ? 'default' : 'outline'" class="h-6 gap-1 px-2 text-[11px]" @click="testSheetStore.toggleLinkFilterOnly(session.id)">
              <Link2 class="h-3 w-3" />
              {{ session.linkFilterOnly ? t("testSheet.linkFilterShowingOnly") : t("testSheet.linkFilterShowOnlyBtn") }}
            </Button>
            <Button size="sm" variant="ghost" class="h-6 gap-1 px-2 text-[11px]" @click="testSheetStore.clearLinkedAnchor(session.id)">
              <Unlink class="h-3 w-3" />
              {{ t("testSheet.linkClearBtn") }}
            </Button>
          </div>
        </div>

        <div v-if="session.viewMode === 'diff'" class="flex items-center justify-between gap-3 border-t border-slate-200/80 pt-1.5 text-[11px] dark:border-slate-800">
          <div class="flex items-center gap-1.5">
            <Button size="sm" variant="outline" class="h-6 gap-1 px-2 text-[11px]" :disabled="!session.lastDiffAt" @click="handleCopyDiffMarkdown">
              <FileText class="h-3 w-3" />
              {{ t("testSheet.copyDiffMarkdown") }}
            </Button>
            <Button size="sm" variant="outline" class="h-6 gap-1 px-2 text-[11px]" :disabled="!session.lastDiffAt" @click="handleDownloadDiffHtml">
              <FileCode2 class="h-3 w-3" />
              {{ t("testSheet.exportDiffHtml") }}
            </Button>
          </div>
          <div class="flex items-center gap-3">
            <div v-if="session.lastDiffAt" class="flex items-center gap-1.5">
              <span class="text-muted-foreground">{{ t("testSheet.diffSummaryTables", { count: diffSummary.changedTables }) }}</span>
              <span v-if="diffSummary.added > 0" class="font-semibold text-emerald-600">+{{ diffSummary.added }}</span>
              <span v-if="diffSummary.modified > 0" class="font-semibold text-amber-600">~{{ diffSummary.modified }}</span>
              <span v-if="diffSummary.removed > 0" class="font-semibold text-red-600">-{{ diffSummary.removed }}</span>
            </div>
            <label class="flex items-center gap-1.5 cursor-pointer select-none">
              <Switch v-model="onlyChangedDiff" />
              <span>{{ t("testSheet.onlyChanges") }}</span>
            </label>
          </div>
        </div>
        <div v-if="session.isExporting && session.exportProgress" class="space-y-1 rounded border border-blue-200/80 bg-blue-50/60 px-2.5 py-1.5 text-[11px] dark:border-blue-800/50 dark:bg-blue-950/30">
          <div class="flex items-center justify-between gap-2">
            <span class="flex items-center gap-1.5 font-medium text-blue-700 dark:text-blue-200">
              <Loader2 class="h-3 w-3 animate-spin" />
              {{
                t("testSheet.extractProgressLabel", {
                  completed: session.exportProgress.completedStatements,
                  total: session.exportProgress.totalStatements,
                  title: session.exportProgress.currentTitle || "-",
                })
              }}
            </span>
            <div class="flex items-center gap-2">
              <span v-if="formatRemainingEta(session.exportProgress.estimatedRemainingMs)" class="tabular-nums text-muted-foreground">
                {{ t("testSheet.extractEta", { eta: formatRemainingEta(session.exportProgress.estimatedRemainingMs) }) }}
              </span>
              <Button
                size="sm"
                variant="outline"
                class="h-5 border-red-300/80 bg-background px-2 text-[10px] text-red-600 hover:bg-red-50 hover:text-red-700 dark:border-red-800/70 dark:text-red-400 dark:hover:bg-red-950/50"
                :disabled="session.exportProgress.isCancelling"
                @click="testSheetStore.cancelExport(session.id)"
              >
                {{ session.exportProgress.isCancelling ? t("testSheet.cancellingExport") : t("testSheet.cancelExport") }}
              </Button>
            </div>
          </div>
          <div class="h-1.5 w-full overflow-hidden rounded-full bg-blue-200/70 dark:bg-blue-900/50">
            <div class="h-full bg-blue-600 transition-all duration-200 dark:bg-blue-400" :style="{ width: `${exportProgressPercent}%` }" />
          </div>
        </div>
      </div>

      <TestSheetFormatRibbon v-if="session.viewMode === 'sheet' && showFormatRibbon" :session="session" />

      <TestSheetSnapLayoutBar :visible="session.viewMode === 'sheet' && Boolean(draggingSectionId)" :active-preset="activeLayoutPreset" :hovered-slot="hoveredSnapSlot" @preview-slot="hoveredSnapSlot = $event" @drop-slot="handleSnapLayoutDrop" />

      <div ref="sectionsContainerRef" class="relative flex-1 min-h-0 overflow-y-auto p-3.5 space-y-4">
        <Transition enter-active-class="transition duration-120 ease-out" enter-from-class="opacity-0 scale-98" enter-to-class="opacity-100 scale-100" leave-active-class="transition duration-100 ease-in" leave-from-class="opacity-100 scale-100" leave-to-class="opacity-0 scale-98">
          <div v-if="session.viewMode === 'sheet' && draggingSectionId && hoveredSnapSlot" class="pointer-events-none fixed inset-x-0 bottom-0 top-28 z-40">
            <div class="absolute rounded-xl border-2 border-sky-500/80 bg-sky-500/15 shadow-[0_0_24px_rgba(14,165,233,0.25)] backdrop-blur-[1px] transition-all duration-150" :class="ghostPreviewRectClass(hoveredSnapSlot)" />
          </div>
        </Transition>

        <template v-if="session.viewMode === 'sheet'">
          <div v-if="session.exportCancelled" class="flex items-center justify-between gap-2 rounded-md border border-amber-300/80 bg-amber-50/70 px-3 py-2 text-xs text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/35 dark:text-amber-200">
            <span>{{ t("testSheet.exportCancelledNotice", { count: session.sections.length }) }}</span>
            <Button size="sm" variant="ghost" class="h-6 px-2 text-[11px]" @click="handleReExport">
              {{ t("testSheet.reExport") }}
            </Button>
          </div>
          <div v-if="activeLayoutPreset === 'left-1-right-all' && slottedLayoutEntries.length > 0" class="grid grid-cols-1 gap-3 lg:grid-cols-2 items-start">
            <div class="min-w-0">
              <TestSheetTableSection
                :session-id="session.id"
                :section="slottedLayoutEntries[0]!.section"
                :linked-rows="linkedRowsMap[slottedLayoutEntries[0]!.section.id]"
                :link-filter-only="Boolean(session.linkFilterOnly && session.linkedAnchor)"
                :is-link-anchor-section="session.linkedAnchor?.sectionId === slottedLayoutEntries[0]!.section.id"
                :is-main-section="isMainTableSection(slottedLayoutEntries[0]!.section)"
                :is-dragging="draggingSectionId === slottedLayoutEntries[0]!.section.id"
                :is-drag-over="dragOverSectionId === slottedLayoutEntries[0]!.section.id && Boolean(draggingSectionId) && draggingSectionId !== slottedLayoutEntries[0]!.section.id"
                @section-drag-start="handleSectionDragStart(slottedLayoutEntries[0]!.section.id, $event)"
                @section-drag-over="handleSectionDragOver(slottedLayoutEntries[0]!.section.id, $event)"
                @section-drag-leave="handleSectionDragLeave(slottedLayoutEntries[0]!.section.id)"
                @section-drop="handleSectionDrop(slottedLayoutEntries[0]!.section.id, $event)"
                @section-drag-end="handleSectionDragEnd"
              />
            </div>
            <div v-if="unslottedSections.length > 0" class="min-w-0 space-y-4">
              <TestSheetTableSection
                v-for="sec in unslottedSections"
                :key="sec.id"
                :session-id="session.id"
                :section="sec"
                :linked-rows="linkedRowsMap[sec.id]"
                :link-filter-only="Boolean(session.linkFilterOnly && session.linkedAnchor)"
                :is-link-anchor-section="session.linkedAnchor?.sectionId === sec.id"
                :is-main-section="isMainTableSection(sec)"
                :is-dragging="draggingSectionId === sec.id"
                :is-drag-over="dragOverSectionId === sec.id && Boolean(draggingSectionId) && draggingSectionId !== sec.id"
                @section-drag-start="handleSectionDragStart(sec.id, $event)"
                @section-drag-over="handleSectionDragOver(sec.id, $event)"
                @section-drag-leave="handleSectionDragLeave(sec.id)"
                @section-drop="handleSectionDrop(sec.id, $event)"
                @section-drag-end="handleSectionDragEnd"
              />
            </div>
          </div>
          <template v-else>
            <div v-if="activeLayoutPreset !== 'stack' && slottedLayoutEntries.length > 0" :class="activeLayoutGridClass">
              <div v-for="entry in slottedLayoutEntries" :key="entry.section.id" :class="layoutSlotClass(entry.slotIndex)">
                <TestSheetTableSection
                  :session-id="session.id"
                  :section="entry.section"
                  :linked-rows="linkedRowsMap[entry.section.id]"
                  :link-filter-only="Boolean(session.linkFilterOnly && session.linkedAnchor)"
                  :is-link-anchor-section="session.linkedAnchor?.sectionId === entry.section.id"
                  :is-main-section="isMainTableSection(entry.section)"
                  :is-dragging="draggingSectionId === entry.section.id"
                  :is-drag-over="dragOverSectionId === entry.section.id && Boolean(draggingSectionId) && draggingSectionId !== entry.section.id"
                  @section-drag-start="handleSectionDragStart(entry.section.id, $event)"
                  @section-drag-over="handleSectionDragOver(entry.section.id, $event)"
                  @section-drag-leave="handleSectionDragLeave(entry.section.id)"
                  @section-drop="handleSectionDrop(entry.section.id, $event)"
                  @section-drag-end="handleSectionDragEnd"
                />
              </div>
            </div>
            <div v-if="unslottedSections.length > 0" class="space-y-4">
              <TestSheetTableSection
                v-for="sec in unslottedSections"
                :key="sec.id"
                :session-id="session.id"
                :section="sec"
                :linked-rows="linkedRowsMap[sec.id]"
                :link-filter-only="Boolean(session.linkFilterOnly && session.linkedAnchor)"
                :is-link-anchor-section="session.linkedAnchor?.sectionId === sec.id"
                :is-main-section="isMainTableSection(sec)"
                :is-dragging="draggingSectionId === sec.id"
                :is-drag-over="dragOverSectionId === sec.id && Boolean(draggingSectionId) && draggingSectionId !== sec.id"
                @section-drag-start="handleSectionDragStart(sec.id, $event)"
                @section-drag-over="handleSectionDragOver(sec.id, $event)"
                @section-drag-leave="handleSectionDragLeave(sec.id)"
                @section-drop="handleSectionDrop(sec.id, $event)"
                @section-drag-end="handleSectionDragEnd"
              />
            </div>
          </template>
        </template>

        <template v-else-if="session.viewMode === 'chart'">
          <TestSheetChartView :session="session" @jump-to-section="jumpToSheetSection" />
        </template>

        <template v-else>
          <TestSheetDiffSection v-for="sec in visibleDiffSections" :key="sec.id" :session-id="session.id" :section="sec" :only-changes="onlyChangedDiff" />
        </template>
      </div>

      <!-- In-place Verify Source SQL Bottom Drawer -->
      <div v-if="session.verifyResult?.open" class="shrink-0 border-t-2 border-indigo-400/50 bg-card shadow-lg">
        <div class="flex items-center justify-between gap-2 border-b bg-indigo-50/60 px-3 py-1.5 text-xs dark:bg-indigo-950/30">
          <div class="flex items-center gap-2 font-medium text-indigo-800 dark:text-indigo-200">
            <PlayCircle class="h-3.5 w-3.5" />
            <span>{{ t("testSheet.verifyDrawerTitle") }}</span>
            <span v-if="!session.verifyResult.loading && !session.verifyResult.error" class="font-mono text-[11px] text-muted-foreground tabular-nums">
              {{ t("testSheet.verifyRowCount", { count: session.verifyResult.rows.length }) }}
              <template v-if="session.verifyResult.prevRowCount !== undefined"> ({{ session.verifyResult.prevRowCount }} → {{ session.verifyResult.rows.length }}) </template>
              <template v-if="session.verifyResult.executionTimeMs !== undefined"> · {{ session.verifyResult.executionTimeMs }}ms </template>
            </span>
          </div>
          <div class="flex items-center gap-1">
            <Button size="sm" variant="ghost" class="h-6 gap-1 px-2 text-[11px]" :disabled="session.verifyResult.loading" @click="testSheetStore.verifySourceSql(session.id)">
              <Loader2 v-if="session.verifyResult.loading" class="h-3 w-3 animate-spin" />
              <RotateCw v-else class="h-3 w-3" />
              {{ t("testSheet.verifyRerunBtn") }}
            </Button>
            <Button size="icon" variant="ghost" class="h-6 w-6" @click="testSheetStore.closeVerifyResult(session.id)">
              <X class="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
        <div class="max-h-56 overflow-auto">
          <div v-if="session.verifyResult.loading" class="flex items-center gap-2 p-3 text-xs text-muted-foreground">
            <Loader2 class="h-3.5 w-3.5 animate-spin" />
            {{ t("common.loading") }}
          </div>
          <div v-else-if="session.verifyResult.error" class="p-3 text-xs text-red-600 dark:text-red-400">
            {{ session.verifyResult.error }}
          </div>
          <div v-else-if="session.verifyResult.rows.length === 0" class="p-3 text-xs text-muted-foreground">
            {{ t("testSheet.verifyEmptyResult") }}
          </div>
          <table v-else class="w-max min-w-full border-collapse text-xs">
            <thead class="sticky top-0 bg-muted/95">
              <tr>
                <th class="border-r border-b px-2 py-1 text-center font-mono text-[10px] text-muted-foreground">#</th>
                <th v-for="col in session.verifyResult.columns" :key="col" class="border-r border-b px-2.5 py-1 text-left font-medium whitespace-nowrap">
                  {{ col }}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, rIdx) in session.verifyResult.rows" :key="rIdx" class="border-b hover:bg-muted/20">
                <td class="border-r px-2 py-1 text-center font-mono text-[10px] text-muted-foreground">{{ rIdx + 1 }}</td>
                <td v-for="(val, cIdx) in row" :key="cIdx" class="max-w-[280px] truncate border-r px-2.5 py-1 font-mono text-[11px]">
                  {{ val === null || val === undefined ? "NULL" : displayCellValue(val) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <TestSheetImportPreviewDialog v-model:open="importDialogOpen" :session="session" :mode="importDialogMode" />
      <TestSheetSnapshotDialog v-model:open="snapshotDialogOpen" :session="session" />
      <TestSheetAgentExportDialog v-model:open="agentExportDialogOpen" :session="session" :linked-rows-map="linkedRowsMap" />
    </template>
  </div>
</template>
