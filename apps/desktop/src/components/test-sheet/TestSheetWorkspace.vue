<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowDownToLine, ArrowLeft, ArrowUpFromLine, ChevronsDownUp, ChevronsUpDown, Database, FileSpreadsheet, GitCompareArrows, Loader2, RefreshCw, Upload } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useQueryStore } from "@/stores/queryStore";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { useToast } from "@/composables/useToast";
import { sectionChangeCounts, sessionTotalChangeCount, sessionTotalFullSyncCount } from "@/lib/testSheet/testSheetImport";
import TestSheetTableSection from "./TestSheetTableSection.vue";
import TestSheetDiffSection from "./TestSheetDiffSection.vue";
import TestSheetImportPreviewDialog from "./TestSheetImportPreviewDialog.vue";
import TestSheetFormatRibbon from "./TestSheetFormatRibbon.vue";
import type { QueryTab } from "@/types/database";
import type { TestSheetImportMode } from "@/types/testSheet";

const props = defineProps<{
  tab: QueryTab;
}>();

const { t } = useI18n();
const { toast } = useToast();
const queryStore = useQueryStore();
const testSheetStore = useTestSheetStore();

const importDialogOpen = ref(false);
const importDialogMode = ref<TestSheetImportMode>("changes");
const onlyChangedDiff = ref(true);
const isExcelComExporting = ref(false);
const isExcelComReading = ref(false);

const session = computed(() => testSheetStore.getSession(props.tab.testSheetSessionId));
const totalChanges = computed(() => (session.value ? sessionTotalChangeCount(session.value) : 0));
const totalFullSyncRows = computed(() => (session.value ? sessionTotalFullSyncCount(session.value) : 0));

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

function formatTimestamp(ms: number | undefined): string {
  if (!ms) return "";
  return new Date(ms).toLocaleTimeString();
}

function jumpToSourceTab() {
  if (!session.value) return;
  queryStore.switchTab(session.value.sourceTabId);
}

function scrollToSection(sectionId: string) {
  const prefix = session.value?.viewMode === "diff" ? "test-sheet-diff-" : "test-sheet-section-";
  const el = document.getElementById(`${prefix}${sectionId}`);
  el?.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function handleDiff() {
  if (!session.value) return;
  try {
    await testSheetStore.diffSession(session.value.id);
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 5000);
  }
}

async function handleRefreshBaseline() {
  if (!session.value) return;
  try {
    await testSheetStore.refreshBaseline(session.value.id);
    toast(t("testSheet.baselineRefreshed"), 2500);
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 5000);
  }
}

async function handleReExport() {
  if (!session.value) return;
  try {
    await testSheetStore.exportFromQueryTab(session.value.sourceTabId);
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

async function handleReadFromExcelCom() {
  if (!session.value || isExcelComReading.value) return;
  isExcelComReading.value = true;
  try {
    const res = await testSheetStore.importFromExcelCom(session.value.id);
    const totalRows = res.tables.reduce((acc, item) => acc + item.rows.length, 0);
    toast(
      t("testSheet.excelComReadSuccess", {
        tables: res.tables.length,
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
  <div class="flex h-full min-h-0 flex-col bg-background">
    <div v-if="!session" class="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
      {{ t("testSheet.sessionExpired") }}
    </div>

    <template v-else>
      <div class="shrink-0 border-b bg-muted/20 px-4 py-2 space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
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
          </div>

          <div class="flex flex-wrap items-center gap-1.5">
            <div class="flex h-7 items-center rounded-md border border-blue-200/80 bg-blue-50/70 p-0.5 text-xs dark:border-blue-800/50 dark:bg-blue-950/35">
              <button
                type="button"
                class="h-6 rounded px-2.5 font-medium transition-colors"
                :class="session.viewMode === 'sheet' ? 'bg-blue-600 text-white shadow-xs dark:bg-blue-500' : 'text-blue-700 hover:bg-blue-100/70 dark:text-blue-200 dark:hover:bg-blue-900/40'"
                @click="testSheetStore.setViewMode(session.id, 'sheet')"
              >
                {{ t("testSheet.sheetView") }}
              </button>
              <button
                type="button"
                class="h-6 rounded px-2.5 font-medium transition-colors"
                :class="session.viewMode === 'diff' ? 'bg-blue-600 text-white shadow-xs dark:bg-blue-500' : 'text-blue-700 hover:bg-blue-100/70 dark:text-blue-200 dark:hover:bg-blue-900/40'"
                @click="testSheetStore.setViewMode(session.id, 'diff')"
              >
                {{ t("testSheet.diffView") }}
              </button>
            </div>

            <Button size="sm" variant="default" class="h-7 gap-1.5 bg-blue-600 px-2.5 text-xs text-white hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600" :disabled="totalChanges === 0 || session.isImporting || session.isExporting" @click="openApplyDialog('changes')">
              <Upload class="h-3.5 w-3.5" />
              {{ t("testSheet.workspaceImportButton") }}
              <span v-if="totalChanges > 0" class="rounded bg-white/20 px-1 text-[10px] tabular-nums">{{ totalChanges }}</span>
            </Button>

            <Button
              size="sm"
              variant="default"
              class="h-7 gap-1.5 bg-sky-600 px-2.5 text-xs text-white hover:bg-sky-700 dark:bg-sky-500 dark:hover:bg-sky-600"
              :title="t('testSheet.workspaceFullSyncTooltip')"
              :disabled="totalFullSyncRows === 0 || session.isImporting || session.isExporting"
              @click="openApplyDialog('full-sync')"
            >
              <Database class="h-3.5 w-3.5" />
              {{ t("testSheet.workspaceFullSyncButton") }}
              <span v-if="totalFullSyncRows > 0" class="rounded bg-white/20 px-1 text-[10px] tabular-nums">{{ totalFullSyncRows }}</span>
            </Button>

            <Button
              size="sm"
              variant="outline"
              class="h-7 gap-1.5 border-blue-200 bg-blue-50/90 px-2.5 text-xs text-blue-700 hover:bg-blue-100 hover:text-blue-800 dark:border-blue-800/60 dark:bg-blue-950/40 dark:text-blue-200 dark:hover:bg-blue-900/60"
              :disabled="session.isDiffing || session.isExporting"
              @click="handleDiff"
            >
              <Loader2 v-if="session.isDiffing" class="h-3.5 w-3.5 animate-spin" />
              <GitCompareArrows v-else class="h-3.5 w-3.5" />
              {{ t("testSheet.workspaceDiffButton") }}
            </Button>

            <Button
              size="sm"
              variant="outline"
              class="h-7 gap-1.5 border-blue-200 bg-blue-50/90 px-2.5 text-xs text-blue-700 hover:bg-blue-100 hover:text-blue-800 dark:border-blue-800/60 dark:bg-blue-950/40 dark:text-blue-200 dark:hover:bg-blue-900/60"
              :disabled="session.isDiffing || session.isExporting"
              @click="handleRefreshBaseline"
            >
              <RefreshCw class="h-3.5 w-3.5" />
              {{ t("testSheet.refreshBaseline") }}
            </Button>

            <Button size="sm" variant="ghost" class="h-7 gap-1 bg-blue-50/70 px-2 text-xs text-blue-700 hover:bg-blue-100 hover:text-blue-800 dark:bg-blue-950/35 dark:text-blue-200 dark:hover:bg-blue-900/50" :disabled="session.isExporting" @click="handleReExport">
              {{ t("testSheet.reExport") }}
            </Button>

            <Button
              size="sm"
              variant="outline"
              class="h-7 gap-1.5 border-emerald-200 bg-emerald-50/80 px-2.5 text-xs text-emerald-700 hover:bg-emerald-100 hover:text-emerald-800 dark:border-emerald-800/60 dark:bg-emerald-950/35 dark:text-emerald-200 dark:hover:bg-emerald-900/50"
              :title="t('testSheet.excelComExportTooltip')"
              :disabled="isExcelComExporting || isExcelComReading || session.isExporting"
              @click="handleExportToExcelCom"
            >
              <Loader2 v-if="isExcelComExporting" class="h-3.5 w-3.5 animate-spin" />
              <ArrowUpFromLine v-else class="h-3.5 w-3.5" />
              {{ t("testSheet.excelComExportButton") }}
            </Button>

            <Button
              size="sm"
              variant="outline"
              class="h-7 gap-1.5 border-emerald-200 bg-emerald-50/80 px-2.5 text-xs text-emerald-700 hover:bg-emerald-100 hover:text-emerald-800 dark:border-emerald-800/60 dark:bg-emerald-950/35 dark:text-emerald-200 dark:hover:bg-emerald-900/50"
              :title="t('testSheet.excelComReadTooltip')"
              :disabled="isExcelComReading || isExcelComExporting || session.isExporting"
              @click="handleReadFromExcelCom"
            >
              <Loader2 v-if="isExcelComReading" class="h-3.5 w-3.5 animate-spin" />
              <ArrowDownToLine v-else class="h-3.5 w-3.5" />
              {{ t("testSheet.excelComReadButton") }}
            </Button>

            <Button variant="ghost" size="icon" class="h-7 w-7" :title="t('testSheet.expandAll')" @click="testSheetStore.setAllSectionsCollapsed(session.id, false)">
              <ChevronsUpDown class="h-3.5 w-3.5" />
            </Button>
            <Button variant="ghost" size="icon" class="h-7 w-7" :title="t('testSheet.collapseAll')" @click="testSheetStore.setAllSectionsCollapsed(session.id, true)">
              <ChevronsDownUp class="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="flex flex-wrap items-center gap-1">
            <button v-for="sec in session.sections" :key="sec.id" type="button" class="inline-flex items-center gap-1 rounded border bg-background px-2 py-0.5 text-[11px] hover:bg-muted transition-colors" @click="scrollToSection(sec.id)">
              <span class="font-mono text-muted-foreground">#{{ sec.statementIndex + 1 }}</span>
              <span class="font-medium">{{ sec.title }}</span>
              <span v-if="sectionChangeCounts(sec).total > 0" class="rounded bg-amber-500/20 px-1 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                {{ sectionChangeCounts(sec).total }}
              </span>
            </button>
          </div>

          <div v-if="session.viewMode === 'diff'" class="flex items-center gap-3 text-[11px]">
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
      </div>

      <TestSheetFormatRibbon v-if="session.viewMode === 'sheet' && !session.isExporting" :session="session" />

      <div class="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
        <div v-if="session.isExporting" class="flex items-center gap-2 rounded-md border p-4 text-xs text-muted-foreground">
          <Loader2 class="h-4 w-4 animate-spin" />
          {{ t("testSheet.exporting") }}
        </div>

        <template v-else-if="session.viewMode === 'sheet'">
          <TestSheetTableSection v-for="sec in session.sections" :key="sec.id" :session-id="session.id" :section="sec" />
        </template>

        <template v-else>
          <TestSheetDiffSection v-for="sec in visibleDiffSections" :key="sec.id" :session-id="session.id" :section="sec" :only-changes="onlyChangedDiff" />
        </template>
      </div>

      <TestSheetImportPreviewDialog v-model:open="importDialogOpen" :session="session" :mode="importDialogMode" />
    </template>
  </div>
</template>
