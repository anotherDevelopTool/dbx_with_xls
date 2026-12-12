<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { AlignCenter, AlignLeft, AlignRight, ArrowDownToLine, Bold, Eraser, Italic, PaintBucket, Palette, Redo2, Strikethrough, Underline, Undo2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { normalizeVisualRange, rangeDimensions, readSectionVisualCell, readSectionVisualCellStyle } from "@/lib/testSheet/testSheetSelection";
import type { TestSheetCellAlign, TestSheetSection, TestSheetSession } from "@/types/testSheet";

const props = defineProps<{
  session: TestSheetSession;
}>();

const { t } = useI18n();
const testSheetStore = useTestSheetStore();

const BG_SWATCHES = [
  "#fef08a", // Pale Yellow
  "#bbf7d0", // Mint Green
  "#bae6fd", // Sky Blue
  "#fecaca", // Soft Red
  "#e9d5ff", // Lavender
  "#fed7aa", // Peach
  "#e2e8f0", // Soft Gray
  "#fde047", // Highlight Yellow
  "#86efac", // Vivid Mint
  "#93c5fd", // Soft Azure
  "#fda4af", // Rose
  "#cbd5e1", // Slate
];

const TEXT_SWATCHES = ["#111827", "#dc2626", "#16a34a", "#2563eb", "#d97706", "#7c3aed", "#0891b2", "#64748b", "#ffffff"];

const bgPopoverOpen = ref(false);
const textPopoverOpen = ref(false);
const formulaInput = ref("");
const formulaFocused = ref(false);

const activeSelection = computed(() => {
  const sel = testSheetStore.activeSelection;
  if (!sel || sel.sessionId !== props.session.id) return null;
  return sel;
});

const activeSection = computed<TestSheetSection | undefined>(() => {
  const sel = activeSelection.value;
  if (!sel) return undefined;
  return props.session.sections.find((sec) => sec.id === sel.sectionId);
});

const visibleColIndexes = computed(() => (activeSection.value ? testSheetStore.sectionVisibleColIndexes(activeSection.value) : []));

const normalizedRange = computed(() => (activeSelection.value ? normalizeVisualRange(activeSelection.value) : null));

const focusColIndex = computed(() => {
  const sel = activeSelection.value;
  if (!sel) return undefined;
  return visibleColIndexes.value[sel.focus.visCol];
});

const focusCellValue = computed(() => {
  const sec = activeSection.value;
  const sel = activeSelection.value;
  const colIdx = focusColIndex.value;
  if (!sec || !sel || colIdx === undefined) return null;
  return readSectionVisualCell(sec, sel.focus.visRow, colIdx);
});

const focusCellStyle = computed(() => {
  const sec = activeSection.value;
  const sel = activeSelection.value;
  const colIdx = focusColIndex.value;
  if (!sec || !sel || colIdx === undefined) return undefined;
  return readSectionVisualCellStyle(sec, sel.focus.visRow, colIdx);
});

const selectionLabel = computed(() => {
  const sec = activeSection.value;
  const sel = activeSelection.value;
  const norm = normalizedRange.value;
  const colIdx = focusColIndex.value;
  if (!sec || !sel || !norm || colIdx === undefined) return t("testSheet.noCellSelected");
  const colName = sec.columns[colIdx] ?? `#${sel.focus.visCol + 1}`;
  const dims = rangeDimensions(norm);
  const rowTag = `R${sel.focus.visRow + 1}`;
  if (dims.rows > 1 || dims.cols > 1) {
    return `${sec.title} · ${rowTag} ${colName} (${dims.rows}×${dims.cols})`;
  }
  return `${sec.title} · ${rowTag} ${colName}`;
});

const canFillDown = computed(() => {
  const sec = activeSection.value;
  const norm = normalizedRange.value;
  return Boolean(sec?.editability.editable && norm && norm.maxRow > norm.minRow);
});

watch(
  [focusCellValue, () => activeSelection.value?.sectionId, () => activeSelection.value?.focus.visRow, () => activeSelection.value?.focus.visCol],
  ([val]) => {
    if (formulaFocused.value) return;
    if (val === null || val === undefined) {
      formulaInput.value = "";
    } else if (typeof val === "object") {
      formulaInput.value = JSON.stringify(val);
    } else {
      formulaInput.value = String(val);
    }
  },
  { immediate: true },
);

function parseFormulaValue(raw: string, existing: unknown) {
  if (raw === "" && existing === null) return null;
  if (typeof existing === "number" && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && String(parsed) === raw.trim()) return parsed;
  }
  if (typeof existing === "boolean") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return raw;
}

function commitFormulaBar() {
  formulaFocused.value = false;
  const sec = activeSection.value;
  const sel = activeSelection.value;
  const colIdx = focusColIndex.value;
  if (!sec || !sel || colIdx === undefined || !sec.editability.editable) return;
  const existingCount = sec.workingRows.length;
  if (sel.focus.visRow < existingCount) {
    const orig = sec.workingRows[sel.focus.visRow]?.[colIdx] ?? null;
    testSheetStore.setCellValue(props.session.id, sec.id, sel.focus.visRow, colIdx, parseFormulaValue(formulaInput.value, orig));
  } else {
    const newRowIdx = sel.focus.visRow - existingCount;
    const orig = sec.newRows[newRowIdx]?.[colIdx] ?? null;
    testSheetStore.updateNewRowCell(props.session.id, sec.id, newRowIdx, colIdx, parseFormulaValue(formulaInput.value, orig));
  }
}

function revertFormulaBar() {
  formulaFocused.value = false;
  const val = focusCellValue.value;
  formulaInput.value = val === null || val === undefined ? "" : typeof val === "object" ? JSON.stringify(val) : String(val);
}

function setFocusNull() {
  const sec = activeSection.value;
  const sel = activeSelection.value;
  if (!sec || !sel || !sec.editability.editable) return;
  testSheetStore.clearRangeValues(props.session.id, sec.id, sel, visibleColIndexes.value);
}

function toggleFlag(flag: "bold" | "italic" | "underline" | "strikethrough") {
  const sec = activeSection.value;
  const sel = activeSelection.value;
  if (!sec || !sel) return;
  testSheetStore.toggleStyleFlagOnRange(props.session.id, sec.id, sel, visibleColIndexes.value, flag);
}

function setBgColor(color: string | undefined) {
  const sec = activeSection.value;
  const sel = activeSelection.value;
  if (!sec || !sel) return;
  testSheetStore.applyStyleToRange(props.session.id, sec.id, sel, visibleColIndexes.value, { backgroundColor: color });
  bgPopoverOpen.value = false;
}

function setTextColor(color: string | undefined) {
  const sec = activeSection.value;
  const sel = activeSelection.value;
  if (!sec || !sel) return;
  testSheetStore.applyStyleToRange(props.session.id, sec.id, sel, visibleColIndexes.value, { textColor: color });
  textPopoverOpen.value = false;
}

function setAlign(align: TestSheetCellAlign) {
  const sec = activeSection.value;
  const sel = activeSelection.value;
  if (!sec || !sel) return;
  const nextAlign = focusCellStyle.value?.align === align ? undefined : align;
  testSheetStore.applyStyleToRange(props.session.id, sec.id, sel, visibleColIndexes.value, { align: nextAlign });
}

function clearFormatting() {
  const sec = activeSection.value;
  const sel = activeSelection.value;
  if (!sec || !sel) return;
  testSheetStore.clearFormattingInRange(props.session.id, sec.id, sel, visibleColIndexes.value);
}

function handleFillDown() {
  const sec = activeSection.value;
  const sel = activeSelection.value;
  if (!sec || !sel) return;
  testSheetStore.fillDownRange(props.session.id, sec.id, sel, visibleColIndexes.value);
}

function handleUndo() {
  if (!activeSection.value) return;
  testSheetStore.undoSection(props.session.id, activeSection.value.id);
}

function handleRedo() {
  if (!activeSection.value) return;
  testSheetStore.redoSection(props.session.id, activeSection.value.id);
}
</script>

<template>
  <div class="mx-3 mt-2 shrink-0 rounded-lg border border-slate-300/90 bg-background px-3 py-1.5 space-y-1.5 shadow-[0_2px_8px_rgba(15,23,42,0.08)] dark:border-slate-700/80 dark:shadow-[0_2px_10px_rgba(0,0,0,0.45)]">
    <div class="flex flex-wrap items-center gap-1 text-xs">
      <div class="flex items-center gap-0.5 pr-1.5 border-r border-border/60">
        <Button variant="ghost" size="icon" class="h-6 w-6" :title="`${t('testSheet.undo')} (Ctrl+Z)`" :disabled="!testSheetStore.canUndo(activeSection?.id)" @click="handleUndo">
          <Undo2 class="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="icon" class="h-6 w-6" :title="`${t('testSheet.redo')} (Ctrl+Y)`" :disabled="!testSheetStore.canRedo(activeSection?.id)" @click="handleRedo">
          <Redo2 class="h-3.5 w-3.5" />
        </Button>
      </div>

      <div class="flex items-center gap-0.5 pr-1.5 border-r border-border/60">
        <Button variant="ghost" size="icon" class="h-6 w-6" :class="focusCellStyle?.bold ? 'bg-accent text-accent-foreground' : ''" :title="`${t('testSheet.styleBold')} (Ctrl+B)`" :disabled="!activeSelection" @click="toggleFlag('bold')">
          <Bold class="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="icon" class="h-6 w-6" :class="focusCellStyle?.italic ? 'bg-accent text-accent-foreground' : ''" :title="`${t('testSheet.styleItalic')} (Ctrl+I)`" :disabled="!activeSelection" @click="toggleFlag('italic')">
          <Italic class="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="icon" class="h-6 w-6" :class="focusCellStyle?.underline ? 'bg-accent text-accent-foreground' : ''" :title="`${t('testSheet.styleUnderline')} (Ctrl+U)`" :disabled="!activeSelection" @click="toggleFlag('underline')">
          <Underline class="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="icon" class="h-6 w-6" :class="focusCellStyle?.strikethrough ? 'bg-accent text-accent-foreground' : ''" :title="t('testSheet.styleStrikethrough')" :disabled="!activeSelection" @click="toggleFlag('strikethrough')">
          <Strikethrough class="h-3.5 w-3.5" />
        </Button>
      </div>

      <div class="flex items-center gap-0.5 pr-1.5 border-r border-border/60">
        <Popover v-model:open="bgPopoverOpen">
          <PopoverTrigger as-child>
            <Button variant="ghost" size="sm" class="h-6 gap-1 px-1.5 text-[11px]" :title="t('testSheet.styleFillColor')" :disabled="!activeSelection">
              <span class="flex flex-col items-center">
                <PaintBucket class="h-3 w-3" />
                <span class="mt-0.5 h-1 w-3.5 rounded-xs border border-border/60" :style="{ backgroundColor: focusCellStyle?.backgroundColor || 'transparent' }" />
              </span>
            </Button>
          </PopoverTrigger>
          <PopoverContent class="w-52 p-2.5 space-y-2" align="start">
            <div class="text-[11px] font-medium text-muted-foreground">{{ t("testSheet.styleFillColor") }}</div>
            <div class="grid grid-cols-6 gap-1.5">
              <button v-for="color in BG_SWATCHES" :key="color" type="button" class="h-5 w-5 rounded border border-border/70 transition-transform hover:scale-110" :style="{ backgroundColor: color }" :title="color" @click="setBgColor(color)" />
            </div>
            <div class="flex items-center justify-between gap-2 pt-1 border-t">
              <label class="flex items-center gap-1.5 text-[11px] text-muted-foreground cursor-pointer">
                <span>{{ t("testSheet.customColor") }}</span>
                <input type="color" class="h-5 w-7 cursor-pointer rounded border border-border bg-transparent p-0" :value="focusCellStyle?.backgroundColor || '#fef08a'" @input="setBgColor(($event.target as HTMLInputElement).value)" />
              </label>
              <Button variant="ghost" size="sm" class="h-6 px-2 text-[11px]" @click="setBgColor(undefined)">
                {{ t("testSheet.clearColor") }}
              </Button>
            </div>
          </PopoverContent>
        </Popover>

        <Popover v-model:open="textPopoverOpen">
          <PopoverTrigger as-child>
            <Button variant="ghost" size="sm" class="h-6 gap-1 px-1.5 text-[11px]" :title="t('testSheet.styleTextColor')" :disabled="!activeSelection">
              <span class="flex flex-col items-center">
                <Palette class="h-3 w-3" />
                <span class="mt-0.5 h-1 w-3.5 rounded-xs border border-border/60" :style="{ backgroundColor: focusCellStyle?.textColor || 'currentColor' }" />
              </span>
            </Button>
          </PopoverTrigger>
          <PopoverContent class="w-48 p-2.5 space-y-2" align="start">
            <div class="text-[11px] font-medium text-muted-foreground">{{ t("testSheet.styleTextColor") }}</div>
            <div class="grid grid-cols-5 gap-1.5">
              <button v-for="color in TEXT_SWATCHES" :key="color" type="button" class="h-5 w-5 rounded border border-border/70 transition-transform hover:scale-110" :style="{ backgroundColor: color }" :title="color" @click="setTextColor(color)" />
            </div>
            <div class="flex items-center justify-between gap-2 pt-1 border-t">
              <label class="flex items-center gap-1.5 text-[11px] text-muted-foreground cursor-pointer">
                <span>{{ t("testSheet.customColor") }}</span>
                <input type="color" class="h-5 w-7 cursor-pointer rounded border border-border bg-transparent p-0" :value="focusCellStyle?.textColor || '#111827'" @input="setTextColor(($event.target as HTMLInputElement).value)" />
              </label>
              <Button variant="ghost" size="sm" class="h-6 px-2 text-[11px]" @click="setTextColor(undefined)">
                {{ t("testSheet.clearColor") }}
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      </div>

      <div class="flex items-center gap-0.5 pr-1.5 border-r border-border/60">
        <Button variant="ghost" size="icon" class="h-6 w-6" :class="focusCellStyle?.align === 'left' ? 'bg-accent text-accent-foreground' : ''" :title="t('testSheet.alignLeft')" :disabled="!activeSelection" @click="setAlign('left')">
          <AlignLeft class="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="icon" class="h-6 w-6" :class="focusCellStyle?.align === 'center' ? 'bg-accent text-accent-foreground' : ''" :title="t('testSheet.alignCenter')" :disabled="!activeSelection" @click="setAlign('center')">
          <AlignCenter class="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="icon" class="h-6 w-6" :class="focusCellStyle?.align === 'right' ? 'bg-accent text-accent-foreground' : ''" :title="t('testSheet.alignRight')" :disabled="!activeSelection" @click="setAlign('right')">
          <AlignRight class="h-3.5 w-3.5" />
        </Button>
      </div>

      <div class="flex items-center gap-0.5 pr-1.5 border-r border-border/60">
        <Button variant="ghost" size="sm" class="h-6 gap-1 px-1.5 text-[11px]" :title="t('testSheet.clearFormatting')" :disabled="!activeSelection" @click="clearFormatting">
          <Eraser class="h-3.5 w-3.5" />
          <span class="hidden sm:inline">{{ t("testSheet.clearFormattingShort") }}</span>
        </Button>
        <Button variant="ghost" size="sm" class="h-6 gap-1 px-1.5 text-[11px]" :title="`${t('testSheet.fillDown')} (Ctrl+D)`" :disabled="!canFillDown" @click="handleFillDown">
          <ArrowDownToLine class="h-3.5 w-3.5" />
          <span class="hidden sm:inline">{{ t("testSheet.fillDown") }}</span>
        </Button>
      </div>

      <div class="ml-auto text-[11px] text-muted-foreground font-mono truncate max-w-[320px]" :title="selectionLabel">
        {{ selectionLabel }}
      </div>
    </div>

    <div class="flex items-center gap-2 text-xs">
      <div class="flex h-6 min-w-[140px] max-w-[240px] items-center rounded border bg-muted/40 px-2 font-mono text-[11px] text-muted-foreground truncate">
        {{ selectionLabel }}
      </div>
      <div class="flex flex-1 items-center rounded border bg-background px-2 focus-within:ring-1 focus-within:ring-primary">
        <span class="mr-2 select-none font-serif italic text-xs font-semibold text-muted-foreground">fx</span>
        <input
          v-model="formulaInput"
          type="text"
          class="h-6 w-full bg-transparent font-mono text-xs text-foreground outline-none disabled:cursor-not-allowed disabled:opacity-60"
          :disabled="!activeSelection || !activeSection?.editability.editable"
          :placeholder="activeSelection ? (focusCellValue === null ? 'NULL' : '') : t('testSheet.formulaPlaceholder')"
          @focus="formulaFocused = true"
          @blur="commitFormulaBar"
          @keydown.enter.prevent="commitFormulaBar"
          @keydown.escape.prevent="revertFormulaBar"
        />
        <button v-if="activeSelection && activeSection?.editability.editable" type="button" class="ml-1 shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground" :title="t('testSheet.contextSetNull')" @mousedown.prevent="setFocusNull">
          NULL
        </button>
      </div>
    </div>
  </div>
</template>
