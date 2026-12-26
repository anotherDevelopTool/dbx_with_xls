<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowLeftToLine, ArrowRightToLine, ChevronDown, ChevronRight, KeyRound, Loader2, RefreshCw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { useToast } from "@/composables/useToast";
import { displayCellValue, type CellValue } from "@/lib/dataGrid/cellValue";
import type { TestSheetDiffRow, TestSheetSection } from "@/types/testSheet";

const props = defineProps<{
  sessionId: string;
  section: TestSheetSection;
  onlyChanges: boolean;
}>();

const { t } = useI18n();
const { toast } = useToast();
const testSheetStore = useTestSheetStore();
const pushingRowKey = ref<string | null>(null);

async function handlePullFromDb(row: TestSheetDiffRow) {
  const ok = testSheetStore.pullDiffRowFromDb(props.sessionId, props.section.id, row);
  if (ok) {
    toast(t("testSheet.diffPulledRowToast"), 2200);
  }
}

async function handlePushToDb(row: TestSheetDiffRow) {
  if (pushingRowKey.value) return;
  pushingRowKey.value = `${row.kind}:${row.keyLabel}`;
  try {
    const ok = await testSheetStore.pushDiffRowToDb(props.sessionId, props.section.id, row);
    if (ok) {
      toast(t("testSheet.diffPushedRowToast"), 2500);
    }
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 4000);
  } finally {
    pushingRowKey.value = null;
  }
}

const diff = computed(() => props.section.diff);

const hasAnyChange = computed(() => {
  if (!diff.value) return false;
  return diff.value.addedCount > 0 || diff.value.removedCount > 0 || diff.value.modifiedCount > 0;
});

const visibleRows = computed(() => {
  if (!diff.value) return [];
  if (!props.onlyChanges) return diff.value.rows;
  return diff.value.rows.filter((row) => row.kind !== "unchanged");
});

const availableKeyColumns = computed(() => {
  const hidden = new Set(props.section.hiddenColumnIndexes);
  return props.section.columns.filter((_, idx) => !hidden.has(idx));
});

const matchModeLabel = computed(() => {
  if (!diff.value) return "";
  if (diff.value.matchMode === "primary-key") {
    return `${t("testSheet.matchModePk")}: ${diff.value.keyColumns.join(", ")}`;
  }
  if (diff.value.matchMode === "custom-key") {
    return `${t("testSheet.matchModeCustom")}: ${diff.value.keyColumns.join(", ")}`;
  }
  return t("testSheet.matchModeRowIndex");
});

function formatVal(value: CellValue): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "object") return JSON.stringify(value);
  return displayCellValue(value);
}

function toggleKeyColumn(columnName: string) {
  const current = props.section.customKeyColumns.length ? [...props.section.customKeyColumns] : [...(props.section.editability.tableMeta?.primaryKeys ?? [])];
  const idx = current.indexOf(columnName);
  if (idx >= 0) {
    current.splice(idx, 1);
  } else {
    current.push(columnName);
  }
  testSheetStore.setSectionCustomKeyColumns(props.sessionId, props.section.id, current);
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
  <section :id="`test-sheet-diff-${section.id}`" class="rounded-md border bg-card shadow-xs overflow-hidden">
    <div class="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs">
      <div class="flex min-w-0 items-center gap-2">
        <button type="button" class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-muted text-muted-foreground" @click="testSheetStore.toggleSectionCollapsed(sessionId, section.id)">
          <ChevronRight v-if="section.collapsed" class="h-3.5 w-3.5" />
          <ChevronDown v-else class="h-3.5 w-3.5" />
        </button>
        <span class="font-mono text-[11px] text-muted-foreground">#{{ section.statementIndex + 1 }}</span>
        <span class="font-semibold text-foreground truncate max-w-[260px]">{{ section.title }}</span>

        <template v-if="diff && !diff.error">
          <span v-if="!hasAnyChange" class="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {{ t("testSheet.noChanges") }}
          </span>
          <template v-else>
            <span v-if="diff.addedCount > 0" class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300"> +{{ diff.addedCount }} </span>
            <span v-if="diff.modifiedCount > 0" class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"> ~{{ diff.modifiedCount }} </span>
            <span v-if="diff.removedCount > 0" class="rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-red-700 dark:text-red-300"> -{{ diff.removedCount }} </span>
          </template>
          <span class="rounded bg-muted/80 px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {{ matchModeLabel }}
          </span>
        </template>
      </div>

      <div class="flex items-center gap-1">
        <DropdownMenu v-if="availableKeyColumns.length > 0">
          <DropdownMenuTrigger as-child>
            <Button variant="ghost" size="sm" class="h-6 gap-1 px-2 text-[11px]">
              <KeyRound class="h-3 w-3" />
              {{ t("testSheet.matchKeyColumns") }}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" class="max-h-64 overflow-y-auto">
            <DropdownMenuCheckboxItem v-for="col in availableKeyColumns" :key="col" :model-value="diff?.keyColumns.includes(col) ?? false" @select.prevent="toggleKeyColumn(col)">
              {{ col }}
            </DropdownMenuCheckboxItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <Button variant="ghost" size="sm" class="h-6 gap-1 px-2 text-[11px]" @click="testSheetStore.diffSession(sessionId, section.id)">
          <RefreshCw class="h-3 w-3" />
          {{ t("testSheet.reDiffSection") }}
        </Button>
      </div>
    </div>

    <div v-if="!section.collapsed">
      <div v-if="!diff" class="p-3 text-xs text-muted-foreground">
        {{ t("testSheet.diffNotRunYet") }}
      </div>
      <div v-else-if="diff.error" class="p-3 text-xs text-red-600 dark:text-red-400">
        {{ diff.error }}
      </div>
      <div v-else-if="visibleRows.length === 0" class="p-3 text-xs text-muted-foreground">
        {{ t("testSheet.noDiffRowsVisible") }}
      </div>
      <div v-else>
        <div class="overflow-auto" :style="{ height: `${section.heightPx}px` }">
          <table class="w-max min-w-full border-collapse text-xs">
            <thead class="sticky top-0 z-20 bg-muted/95 backdrop-blur-xs shadow-[inset_0_-1px_0_var(--border)]">
              <tr>
                <th class="sticky left-0 z-30 w-16 min-w-16 border-r bg-muted/95 px-2 py-1.5 text-center font-mono text-[11px] font-medium text-muted-foreground">
                  {{ t("testSheet.diffStatusCol") }}
                </th>
                <th v-for="col in diff.latestColumns" :key="col" class="min-w-[130px] max-w-[340px] border-r px-2.5 py-1.5 text-left font-medium text-foreground whitespace-nowrap">
                  {{ col }}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(row, rIdx) in visibleRows"
                :key="rIdx"
                class="border-b"
                :class="{
                  'bg-emerald-500/10': row.kind === 'added',
                  'bg-red-500/10 text-red-700/85 dark:text-red-300/85': row.kind === 'removed',
                  'bg-amber-500/5': row.kind === 'modified',
                }"
              >
                <td
                  class="sticky left-0 z-10 border-r bg-background/95 px-2 py-1 text-center font-mono text-[11px] font-semibold"
                  :class="{
                    'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300': row.kind === 'added',
                    'bg-red-500/15 text-red-700 dark:text-red-300': row.kind === 'removed',
                    'bg-amber-500/15 text-amber-700 dark:text-amber-300': row.kind === 'modified',
                    'text-muted-foreground': row.kind === 'unchanged',
                  }"
                >
                  <div class="flex items-center justify-center gap-1">
                    <span>{{ row.kind === "added" ? "+" : row.kind === "removed" ? "-" : row.kind === "modified" ? "~" : "=" }}</span>
                    <template v-if="section.editability.editable && row.kind !== 'unchanged'">
                      <button type="button" class="rounded p-0.5 text-muted-foreground hover:bg-background/80 hover:text-sky-600" :title="t('testSheet.diffPullRowTooltip')" @click="handlePullFromDb(row)">
                        <ArrowLeftToLine class="h-3 w-3" />
                      </button>
                      <button
                        v-if="row.kind === 'modified' || row.kind === 'removed'"
                        type="button"
                        class="rounded p-0.5 text-muted-foreground hover:bg-background/80 hover:text-emerald-600 disabled:opacity-40"
                        :disabled="pushingRowKey !== null"
                        :title="t('testSheet.diffPushRowTooltip')"
                        @click="handlePushToDb(row)"
                      >
                        <Loader2 v-if="pushingRowKey === `${row.kind}:${row.keyLabel}`" class="h-3 w-3 animate-spin" />
                        <ArrowRightToLine v-else class="h-3 w-3" />
                      </button>
                    </template>
                  </div>
                </td>
                <td v-for="col in diff.latestColumns" :key="col" class="max-w-[340px] border-r px-2.5 py-1 font-mono text-[12px] align-top" :class="row.changes[col] ? 'bg-amber-500/15 dark:bg-amber-500/20' : ''">
                  <div v-if="row.changes[col]" class="flex flex-col gap-0.5 leading-tight">
                    <span class="text-[11px] text-red-600 line-through dark:text-red-400">
                      {{ formatVal(row.changes[col]!.oldValue) }}
                    </span>
                    <span class="font-semibold text-emerald-700 dark:text-emerald-300"> → {{ formatVal(row.changes[col]!.newValue) }} </span>
                  </div>
                  <span v-else class="block truncate" :class="[row.kind === 'removed' ? 'line-through' : '', (row.values[col] ?? null) === null ? 'text-muted-foreground/60 italic' : '']">
                    {{ formatVal(row.values[col] ?? null) }}
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="h-1.5 cursor-row-resize bg-border/40 hover:bg-primary/40 transition-colors" @pointerdown="startResizeHeight" />
      </div>
    </div>
  </section>
</template>
