<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { CalendarClock, Check, ChevronDown, Clock, ExternalLink, Maximize2, MoveHorizontal, Sparkles, Undo2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { applyDateDeltaToCell, type DateTimeDelta } from "@/lib/testSheet/testSheetDate";
import {
  buildAdaptiveTimeScale,
  buildTestSheetTimelineModel,
  formatDurationCompact,
  formatElapsedDhms,
  formatShortTimestamp,
  formatTimestampForCell,
  snapTimestampMs,
  type TestSheetTimelineColumnRole,
  type TestSheetTimelineEvent,
  type TestSheetTimelineRowTrack,
  type TestSheetTimelineScale,
} from "@/lib/testSheet/testSheetChart";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { TestSheetSession } from "@/types/testSheet";

const props = defineProps<{
  session: TestSheetSession;
}>();

const emit = defineEmits<{
  (e: "jump-to-section", sectionId: string): void;
}>();

const { t } = useI18n();
const testSheetStore = useTestSheetStore();

const activeColumnOverrides = ref<Record<string, number[]>>({});
const selectedTrack = ref<TestSheetTimelineRowTrack | null>(null);
const selectedEvent = ref<TestSheetTimelineEvent | null>(null);
const hoveredEvent = ref<TestSheetTimelineEvent | null>(null);
const hoveredTrack = ref<TestSheetTimelineRowTrack | null>(null);
const hoverAnchor = ref<{ xPct: number; rowTrackId: string } | null>(null);

type AdjustScope = "all" | "table" | "row";
const adjustScope = ref<AdjustScope>("all");
const chartUndoStack = ref<string[][]>([]);
const sliderHours = ref(0);
const adjustColumnsOpen = ref(false);
/** Null means all temporal columns are targeted; otherwise only column names (lowercased) in this list. */
const customAdjustColumnNames = ref<string[] | null>(null);

const allTemporalColumnNames = computed<string[]>(() => {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const g of timelineModel.value.groups) {
    for (const col of g.availableColumns) {
      const lower = col.name.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        names.push(col.name);
      }
    }
  }
  return names;
});

function isAdjustColumnSelected(colName: string): boolean {
  if (customAdjustColumnNames.value === null) return true;
  return customAdjustColumnNames.value.includes(colName.toLowerCase());
}

function toggleAdjustColumnName(colName: string) {
  const lower = colName.toLowerCase();
  const allLower = allTemporalColumnNames.value.map((n) => n.toLowerCase());
  const current = new Set(customAdjustColumnNames.value ?? allLower);
  if (current.has(lower)) {
    current.delete(lower);
  } else {
    current.add(lower);
  }
  customAdjustColumnNames.value = current.size === allLower.length ? null : [...current];
}

function selectAllAdjustColumns() {
  customAdjustColumnNames.value = null;
}

const adjustColumnsSummary = computed(() => {
  if (customAdjustColumnNames.value === null) return t("testSheet.chartAdjustColumnsAll");
  return `${customAdjustColumnNames.value.length}/${allTemporalColumnNames.value.length}`;
});

interface TimelineDragState {
  mode: "event" | "track";
  track: TestSheetTimelineRowTrack;
  event?: TestSheetTimelineEvent;
  startTs: number;
  previewTs: number;
  deltaMs: number;
  svgRect: DOMRect;
  moved: boolean;
}

const dragState = ref<TimelineDragState | null>(null);
let cleanupDragListeners: (() => void) | null = null;

onBeforeUnmount(() => {
  cleanupDragListeners?.();
  cleanupDragListeners = null;
});

const timelineModel = computed(() => buildTestSheetTimelineModel(props.session.sections, activeColumnOverrides.value));

function toggleTableColumn(sectionId: string, currentActive: number[], colIndex: number) {
  const next = new Set(currentActive);
  if (next.has(colIndex)) {
    next.delete(colIndex);
  } else {
    next.add(colIndex);
  }
  activeColumnOverrides.value = {
    ...activeColumnOverrides.value,
    [sectionId]: [...next].sort((a, b) => a - b),
  };
}

function roleColor(role: TestSheetTimelineColumnRole): string {
  if (role === "create") return "#10b981";
  if (role === "update") return "#f59e0b";
  return "#0ea5e9";
}

function roleBadgeClass(role: TestSheetTimelineColumnRole, active: boolean): string {
  if (!active) {
    return "border-border bg-background text-muted-foreground hover:bg-muted";
  }
  if (role === "create") {
    return "border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300";
  }
  if (role === "update") {
    return "border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-300";
  }
  return "border-sky-300 bg-sky-50 text-sky-700 dark:border-sky-800 dark:bg-sky-950/50 dark:text-sky-300";
}

function roleLabel(role: TestSheetTimelineColumnRole): string {
  if (role === "create") return t("testSheet.chartTimelineCreate");
  if (role === "update") return t("testSheet.chartTimelineUpdate");
  return t("testSheet.chartTimelineOther");
}

const svgWidth = 820;
const svgPadLeft = 22;
const svgPadRight = 22;

const lockedTimeScale = ref<TestSheetTimelineScale | null>(null);

function fitTimeAxisToCurrentEvents() {
  lockedTimeScale.value = buildAdaptiveTimeScale(timelineModel.value.allEvents);
}

watch(
  () => `${props.session.id}:${props.session.exportedAt}:${Object.values(activeColumnOverrides.value).flat().join(",")}`,
  () => {
    lockedTimeScale.value = buildAdaptiveTimeScale(timelineModel.value.allEvents);
  },
  { immediate: true },
);

const timeScale = computed(() => lockedTimeScale.value ?? buildAdaptiveTimeScale(timelineModel.value.allEvents));

function ratioToSvgX(ratio: number): number {
  const usable = svgWidth - svgPadLeft - svgPadRight;
  return svgPadLeft + ratio * usable;
}

function ratioToPercent(ratio: number): number {
  return 2.6 + ratio * 94.8;
}

function tsToSvgX(ts: number): number {
  return ratioToSvgX(timeScale.value.mapTsToRatio(ts));
}

const timelineTicks = computed(() =>
  timeScale.value.ticks.map((tick) => ({
    ...tick,
    xPct: ratioToPercent(tick.ratio),
    svgX: ratioToSvgX(tick.ratio),
  })),
);

const timelineGaps = computed(() =>
  timeScale.value.gaps.map((gap) => {
    const x1 = ratioToSvgX(gap.startRatio);
    const x2 = ratioToSvgX(gap.endRatio);
    const mid = (x1 + x2) / 2;
    return {
      ...gap,
      x1,
      x2,
      width: Math.max(8, x2 - x1),
      mid,
      leftPct: ratioToPercent(gap.midRatio),
    };
  }),
);

const totalSpanLabel = computed(() => {
  const { minTs, maxTs, allEvents } = timelineModel.value;
  if (allEvents.length === 0 || maxTs <= minTs) return "";
  return formatDurationCompact(maxTs - minTs);
});

const totalTracks = computed(() => timelineModel.value.groups.reduce((sum, g) => sum + g.tracks.length, 0));

function isTrackCorrelated(track: TestSheetTimelineRowTrack): boolean {
  const sel = selectedTrack.value;
  if (!sel) return false;
  if (sel.id === track.id) return true;
  for (const [col, val] of Object.entries(sel.linkValues)) {
    if (track.linkValues[col] && track.linkValues[col] === val) return true;
  }
  return false;
}

const activeCrosshairX = computed<number | null>(() => {
  if (dragState.value) {
    return tsToSvgX(dragState.value.previewTs);
  }
  const ev = hoveredEvent.value ?? selectedEvent.value;
  return ev ? tsToSvgX(ev.timestampMs) : null;
});

function isSectionEditable(sectionId: string): boolean {
  const sec = props.session.sections.find((s) => s.id === sectionId);
  return Boolean(sec?.editability.editable);
}

function readRawCellValue(sectionId: string, rowIndex: number, colIndex: number, isDraft: boolean): CellValue {
  const sec = props.session.sections.find((s) => s.id === sectionId);
  if (!sec) return null;
  if (isDraft) return sec.newRows[rowIndex]?.[colIndex] ?? null;
  const dirty = sec.dirtyRows[rowIndex];
  if (dirty && Object.prototype.hasOwnProperty.call(dirty, colIndex)) {
    return dirty[colIndex] ?? null;
  }
  return sec.workingRows[rowIndex]?.[colIndex] ?? null;
}

function clientXToSnappedTs(clientX: number, rect: DOMRect, fineGrained: boolean): number {
  const padPx = (svgPadLeft / svgWidth) * rect.width;
  const usablePx = Math.max(1, rect.width - padPx * 2);
  const ratio = (clientX - rect.left - padPx) / usablePx;
  const rawTs = timeScale.value.mapRatioToTs(ratio);
  const span = Math.max(60_000, timeScale.value.maxTs - timeScale.value.minTs);
  return snapTimestampMs(rawTs, span, fineGrained);
}

function startDragEvent(track: TestSheetTimelineRowTrack, ev: TestSheetTimelineEvent, startEvent: PointerEvent) {
  if (startEvent.button !== 0 || !isSectionEditable(track.sectionId)) return;
  const svgEl = (startEvent.currentTarget as Element | null)?.closest("svg");
  if (!svgEl) return;
  startEvent.preventDefault();
  const svgRect = svgEl.getBoundingClientRect();
  dragState.value = {
    mode: "event",
    track,
    event: ev,
    startTs: ev.timestampMs,
    previewTs: ev.timestampMs,
    deltaMs: 0,
    svgRect,
    moved: false,
  };

  const onMove = (moveEvent: PointerEvent) => {
    const state = dragState.value;
    if (!state) return;
    const nextTs = clientXToSnappedTs(moveEvent.clientX, state.svgRect, moveEvent.shiftKey);
    if (Math.abs(moveEvent.clientX - startEvent.clientX) > 3) {
      state.moved = true;
    }
    state.previewTs = nextTs;
    state.deltaMs = nextTs - state.startTs;
  };

  const onUp = () => {
    cleanupDragListeners?.();
    cleanupDragListeners = null;
    const state = dragState.value;
    dragState.value = null;
    if (!state) return;
    if (!state.moved || Math.abs(state.deltaMs) < 1000 || !state.event) {
      selectEvent(track, ev);
      return;
    }
    const rawVal = readRawCellValue(state.event.sectionId, state.event.rowIndex, state.event.columnIndex, state.event.isDraft);
    const nextValue = formatTimestampForCell(state.previewTs, rawVal);
    const touched = testSheetStore.applyTimelineTimestampEdits(props.session.id, [
      {
        sectionId: state.event.sectionId,
        rowIndex: state.event.rowIndex,
        colIndex: state.event.columnIndex,
        isDraft: state.event.isDraft,
        value: nextValue,
      },
    ]);
    if (touched.length > 0) {
      chartUndoStack.value.push(touched);
    }
  };

  cleanupDragListeners = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

function startDragTrackBar(track: TestSheetTimelineRowTrack, startEvent: PointerEvent) {
  if (startEvent.button !== 0 || !isSectionEditable(track.sectionId)) return;
  const svgEl = (startEvent.currentTarget as Element | null)?.closest("svg");
  if (!svgEl) return;
  startEvent.preventDefault();
  const svgRect = svgEl.getBoundingClientRect();
  const startAnchorTs = clientXToSnappedTs(startEvent.clientX, svgRect, startEvent.shiftKey);
  dragState.value = {
    mode: "track",
    track,
    startTs: startAnchorTs,
    previewTs: startAnchorTs,
    deltaMs: 0,
    svgRect,
    moved: false,
  };

  const onMove = (moveEvent: PointerEvent) => {
    const state = dragState.value;
    if (!state) return;
    const nextTs = clientXToSnappedTs(moveEvent.clientX, state.svgRect, moveEvent.shiftKey);
    if (Math.abs(moveEvent.clientX - startEvent.clientX) > 3) {
      state.moved = true;
    }
    state.previewTs = nextTs;
    state.deltaMs = nextTs - state.startTs;
  };

  const onUp = () => {
    cleanupDragListeners?.();
    cleanupDragListeners = null;
    const state = dragState.value;
    dragState.value = null;
    if (!state || !state.moved || Math.abs(state.deltaMs) < 1000) return;
    const edits = state.track.events.map((ev) => {
      const rawVal = readRawCellValue(ev.sectionId, ev.rowIndex, ev.columnIndex, ev.isDraft);
      return {
        sectionId: ev.sectionId,
        rowIndex: ev.rowIndex,
        colIndex: ev.columnIndex,
        isDraft: ev.isDraft,
        value: formatTimestampForCell(ev.timestampMs + state.deltaMs, rawVal),
      };
    });
    const touched = testSheetStore.applyTimelineTimestampEdits(props.session.id, edits);
    if (touched.length > 0) {
      chartUndoStack.value.push(touched);
    }
  };

  cleanupDragListeners = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

function getScopedEvents(): TestSheetTimelineEvent[] {
  let base: TestSheetTimelineEvent[];
  if (adjustScope.value === "row" && selectedTrack.value) {
    base = timelineModel.value.allEvents.filter((ev) => ev.trackId === selectedTrack.value!.id);
  } else if (adjustScope.value === "table" && selectedTrack.value) {
    base = timelineModel.value.allEvents.filter((ev) => ev.sectionId === selectedTrack.value!.sectionId);
  } else {
    base = timelineModel.value.allEvents;
  }
  if (customAdjustColumnNames.value === null) return base;
  const allowed = new Set(customAdjustColumnNames.value);
  return base.filter((ev) => allowed.has(ev.columnName.toLowerCase()));
}

function applyBatchDeltaMs(deltaMs: number) {
  const scoped = getScopedEvents();
  if (scoped.length === 0 || deltaMs === 0) return;
  const edits = scoped
    .filter((ev) => isSectionEditable(ev.sectionId))
    .map((ev) => {
      const rawVal = readRawCellValue(ev.sectionId, ev.rowIndex, ev.columnIndex, ev.isDraft);
      return {
        sectionId: ev.sectionId,
        rowIndex: ev.rowIndex,
        colIndex: ev.columnIndex,
        isDraft: ev.isDraft,
        value: formatTimestampForCell(ev.timestampMs + deltaMs, rawVal),
      };
    });
  const touched = testSheetStore.applyTimelineTimestampEdits(props.session.id, edits);
  if (touched.length > 0) {
    chartUndoStack.value.push(touched);
  }
}

function applyBatchCalendarDelta(delta: DateTimeDelta) {
  const scoped = getScopedEvents();
  if (scoped.length === 0) return;
  const edits = scoped
    .filter((ev) => isSectionEditable(ev.sectionId))
    .map((ev) => {
      const rawVal = readRawCellValue(ev.sectionId, ev.rowIndex, ev.columnIndex, ev.isDraft);
      const nextVal = applyDateDeltaToCell(rawVal, delta);
      if (nextVal === undefined) return null;
      return {
        sectionId: ev.sectionId,
        rowIndex: ev.rowIndex,
        colIndex: ev.columnIndex,
        isDraft: ev.isDraft,
        value: nextVal,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
  const touched = testSheetStore.applyTimelineTimestampEdits(props.session.id, edits);
  if (touched.length > 0) {
    chartUndoStack.value.push(touched);
  }
}

function alignScopedLatestToNow() {
  const scoped = getScopedEvents();
  if (scoped.length === 0) return;
  const maxScopedTs = scoped.reduce((m, ev) => Math.max(m, ev.timestampMs), Number.NEGATIVE_INFINITY);
  if (!Number.isFinite(maxScopedTs)) return;
  applyBatchDeltaMs(Date.now() - maxScopedTs);
}

function undoLastChartAdjustment() {
  const batch = chartUndoStack.value.pop();
  if (!batch) return;
  for (const secId of batch) {
    testSheetStore.undoSection(props.session.id, secId);
  }
}

function commitSliderHours() {
  const hours = sliderHours.value;
  sliderHours.value = 0;
  if (hours !== 0) {
    applyBatchDeltaMs(hours * 3_600_000);
  }
}

const scopedEventIdsForSlider = computed(() => {
  if (sliderHours.value === 0) return null;
  return new Set(getScopedEvents().map((e) => e.id));
});

function effectiveEventTs(track: TestSheetTimelineRowTrack, ev: TestSheetTimelineEvent): number {
  const state = dragState.value;
  if (state) {
    if (state.mode === "event" && state.event?.id === ev.id) return state.previewTs;
    if (state.mode === "track" && state.track.id === track.id) return ev.timestampMs + state.deltaMs;
  }
  if (sliderHours.value !== 0 && scopedEventIdsForSlider.value?.has(ev.id)) {
    return ev.timestampMs + sliderHours.value * 3_600_000;
  }
  return ev.timestampMs;
}

const globalFirstCreateTs = computed<number | null>(() => {
  const firstCreate = timelineModel.value.allEvents.find((ev) => ev.role === "create");
  return firstCreate ? firstCreate.timestampMs : (timelineModel.value.allEvents[0]?.timestampMs ?? null);
});

function rowCreateTs(track: TestSheetTimelineRowTrack): number | null {
  const createEv = track.events.find((ev) => ev.role === "create");
  return createEv ? createEv.timestampMs : (track.events[0]?.timestampMs ?? null);
}

function eventElapsedText(track: TestSheetTimelineRowTrack, ev: TestSheetTimelineEvent): string {
  const baseTs = rowCreateTs(track) ?? globalFirstCreateTs.value;
  if (baseTs === null) return formatElapsedDhms(0);
  return formatElapsedDhms(ev.timestampMs - baseTs);
}

function eventGlobalElapsedText(track: TestSheetTimelineRowTrack, ev: TestSheetTimelineEvent): string | null {
  const globalTs = globalFirstCreateTs.value;
  const rowTs = rowCreateTs(track);
  if (globalTs === null || rowTs === null || globalTs === rowTs) return null;
  return formatElapsedDhms(ev.timestampMs - globalTs);
}

function eventTooltipText(track: TestSheetTimelineRowTrack, ev: TestSheetTimelineEvent): string {
  const lines = [`${ev.tableName} · ${ev.columnName}`, `${ev.formattedTime}`, `${t("testSheet.chartTimelineElapsedFromRowCreate")}: ${eventElapsedText(track, ev)}`];
  const globalElapsed = eventGlobalElapsedText(track, ev);
  if (globalElapsed) {
    lines.push(`${t("testSheet.chartTimelineElapsedFromFirstCreate")}: ${globalElapsed}`);
  }
  return lines.join("\n");
}

function onEventMouseEnter(track: TestSheetTimelineRowTrack, ev: TestSheetTimelineEvent) {
  hoveredEvent.value = ev;
  hoveredTrack.value = track;
  hoverAnchor.value = {
    xPct: ratioToPercent(timeScale.value.mapTsToRatio(ev.timestampMs)),
    rowTrackId: track.id,
  };
}

function onEventMouseLeave() {
  hoveredEvent.value = null;
  hoveredTrack.value = null;
  hoverAnchor.value = null;
}

interface FanPill {
  id: string;
  text: string;
  xPct: number;
  svgX: number;
  placement: "top-left" | "top-right" | "bottom-left" | "bottom-right";
  kind: "column" | "status";
  role: TestSheetTimelineColumnRole;
}

function trackFanPills(track: TestSheetTimelineRowTrack): FanPill[] {
  const pills: FanPill[] = [];
  const total = track.events.length;
  for (let i = 0; i < total; i += 1) {
    const ev = track.events[i]!;
    const ratio = timeScale.value.mapTsToRatio(ev.timestampMs);
    const xPct = ratioToPercent(ratio);
    const svgX = ratioToSvgX(ratio);
    const nearRight = xPct > 74;
    const isTop = i % 2 === 0;
    const goLeft = nearRight || (i === 0 && total > 1 && xPct > 18);
    const colPlacement: FanPill["placement"] = isTop ? (goLeft ? "top-left" : "top-right") : goLeft ? "bottom-left" : "bottom-right";

    pills.push({
      id: `${ev.id}:col`,
      text: ev.columnName,
      xPct,
      svgX,
      placement: colPlacement,
      kind: "column",
      role: ev.role,
    });

    if (ev.id === track.lastEventId && track.statusLabel) {
      // Fan STATUS pill onto the opposite vertical ray so it never overlaps the column pill or icon
      const statusPlacement: FanPill["placement"] = isTop ? (nearRight ? "bottom-left" : "bottom-right") : nearRight ? "top-left" : "top-right";
      pills.push({
        id: `${ev.id}:status`,
        text: track.statusLabel,
        xPct,
        svgX,
        placement: statusPlacement,
        kind: "status",
        role: ev.role,
      });
    }
  }
  return pills;
}

function fanLeaderTarget(pill: FanPill): { x2: number; y2: number } {
  const dx = pill.placement.endsWith("left") ? -8 : 8;
  const y2 = pill.placement.startsWith("top") ? 15 : 49;
  return { x2: pill.svgX + dx, y2 };
}

function fanPillStyle(pill: FanPill): Record<string, string> {
  const isTop = pill.placement.startsWith("top");
  const isLeft = pill.placement.endsWith("left");
  return {
    left: `${pill.xPct}%`,
    ...(isTop ? { top: "2px" } : { bottom: "2px" }),
    transform: isLeft ? "translateX(calc(-100% - 8px))" : "translateX(8px)",
  };
}

function selectEvent(track: TestSheetTimelineRowTrack, ev: TestSheetTimelineEvent) {
  if (selectedEvent.value?.id === ev.id) {
    selectedEvent.value = null;
    selectedTrack.value = null;
  } else {
    selectedEvent.value = ev;
    selectedTrack.value = track;
  }
}

function selectTrack(track: TestSheetTimelineRowTrack) {
  if (selectedTrack.value?.id === track.id && !selectedEvent.value) {
    selectedTrack.value = null;
  } else {
    selectedTrack.value = track;
    selectedEvent.value = track.events[0] ?? null;
  }
}
</script>

<template>
  <div class="flex h-full min-h-[520px] flex-col gap-3">
    <!-- Top Summary & Legend -->
    <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-3 py-2 text-xs">
      <div class="flex flex-wrap items-center gap-3">
        <span class="inline-flex items-center gap-1.5 font-medium text-foreground">
          <Clock class="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
          {{ t("testSheet.chartTimelineTitle") }}
        </span>
        <span class="text-muted-foreground tabular-nums">
          {{ t("testSheet.chartTimelineStats", { tables: timelineModel.groups.length, rows: totalTracks, events: timelineModel.allEvents.length }) }}
        </span>
        <span v-if="totalSpanLabel" class="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-foreground">
          {{ t("testSheet.chartTimelineSpan", { span: totalSpanLabel }) }}
        </span>
        <span v-if="timelineGaps.length > 0" class="rounded bg-amber-100/80 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950/50 dark:text-amber-200">
          {{ t("testSheet.chartTimelineCompressedNotice", { count: timelineGaps.length }) }}
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
        <span class="inline-flex items-center gap-1"><span class="inline-block h-2.5 w-2.5 rounded-full bg-emerald-500" /> {{ t("testSheet.chartTimelineCreate") }}</span>
        <span class="inline-flex items-center gap-1"><span class="inline-block h-2.5 w-2.5 rotate-45 bg-amber-500" /> {{ t("testSheet.chartTimelineUpdate") }}</span>
        <span class="inline-flex items-center gap-1"><span class="inline-block h-2.5 w-2.5 rounded-xs bg-sky-500" /> {{ t("testSheet.chartTimelineOther") }}</span>
        <span class="inline-flex items-center gap-1"><MoveHorizontal class="h-3 w-3 text-blue-500" /> {{ t("testSheet.chartTimelineDragHint") }}</span>
        <span class="inline-flex items-center gap-1"><Sparkles class="h-3 w-3 text-blue-500" /> {{ t("testSheet.chartTimelineClickHint") }}</span>
      </div>
    </div>

    <!-- Quick Batch Time-Adjustment Bar -->
    <div v-if="timelineModel.allEvents.length > 0" class="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-3 py-1.5 text-[11px]">
      <div class="flex flex-wrap items-center gap-2">
        <span class="inline-flex items-center gap-1 font-medium text-foreground">
          <CalendarClock class="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
          {{ t("testSheet.chartAdjustTitle") }}
        </span>
        <div class="flex items-center rounded border bg-background p-0.5 text-[10px]">
          <button type="button" class="rounded px-2 py-0.5 font-medium transition-colors" :class="adjustScope === 'all' ? 'bg-blue-600 text-white' : 'text-muted-foreground hover:bg-muted'" @click="adjustScope = 'all'">
            {{ t("testSheet.chartAdjustScopeAll") }}
          </button>
          <button type="button" class="rounded px-2 py-0.5 font-medium transition-colors disabled:opacity-40" :class="adjustScope === 'table' ? 'bg-blue-600 text-white' : 'text-muted-foreground hover:bg-muted'" :disabled="!selectedTrack" @click="adjustScope = 'table'">
            {{ t("testSheet.chartAdjustScopeTable") }}
          </button>
          <button type="button" class="rounded px-2 py-0.5 font-medium transition-colors disabled:opacity-40" :class="adjustScope === 'row' ? 'bg-blue-600 text-white' : 'text-muted-foreground hover:bg-muted'" :disabled="!selectedTrack" @click="adjustScope = 'row'">
            {{ t("testSheet.chartAdjustScopeRow") }}
          </button>
        </div>

        <!-- Customizable Target Time Columns -->
        <Popover v-if="allTemporalColumnNames.length > 0" v-model:open="adjustColumnsOpen">
          <PopoverTrigger as-child>
            <Button size="sm" variant="outline" class="h-6 gap-1 px-2 text-[10px]" :class="customAdjustColumnNames !== null ? 'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-950/50 dark:text-blue-200' : ''" :title="t('testSheet.chartAdjustColumnsTooltip')">
              <span>{{ t("testSheet.chartAdjustColumnsLabel") }}: {{ adjustColumnsSummary }}</span>
              <ChevronDown class="h-3 w-3 opacity-70" />
            </Button>
          </PopoverTrigger>
          <PopoverContent class="w-56 p-2 space-y-1.5" align="start">
            <div class="flex items-center justify-between border-b pb-1 text-[11px]">
              <span class="font-medium text-foreground">{{ t("testSheet.chartAdjustColumnsLabel") }}</span>
              <button type="button" class="text-[10px] text-blue-600 hover:underline dark:text-blue-400" @click="selectAllAdjustColumns">
                {{ t("testSheet.chartAdjustColumnsAll") }}
              </button>
            </div>
            <div class="max-h-48 overflow-y-auto space-y-0.5">
              <button v-for="colName in allTemporalColumnNames" :key="colName" type="button" class="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left font-mono text-[11px] hover:bg-muted" @click="toggleAdjustColumnName(colName)">
                <span class="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border" :class="isAdjustColumnSelected(colName) ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/40'">
                  <Check v-if="isAdjustColumnSelected(colName)" class="h-2.5 w-2.5" />
                </span>
                <span class="truncate">{{ colName }}</span>
              </button>
            </div>
          </PopoverContent>
        </Popover>
      </div>

      <!-- 24-Hour Relative Slider (-12h .. +12h, step 1h) -->
      <div class="flex items-center gap-2 rounded border bg-background px-2 py-0.5">
        <span class="text-[10px] text-muted-foreground tabular-nums">-12{{ t("testSheet.chartUnitHour") }}</span>
        <input v-model.number="sliderHours" type="range" min="-12" max="12" step="1" class="h-1.5 w-32 accent-blue-600 cursor-pointer" :title="t('testSheet.chartAdjustSliderTooltip')" @change="commitSliderHours" />
        <span class="text-[10px] text-muted-foreground tabular-nums">+12{{ t("testSheet.chartUnitHour") }}</span>
        <span class="min-w-[46px] text-right font-mono text-[10px] font-semibold tabular-nums" :class="sliderHours === 0 ? 'text-muted-foreground' : 'text-blue-600 dark:text-blue-400'"> {{ sliderHours > 0 ? `+${sliderHours}` : sliderHours }}{{ t("testSheet.chartUnitHour") }} </span>
      </div>

      <div class="flex flex-wrap items-center gap-1">
        <Button size="sm" variant="outline" class="h-6 px-1.5 text-[10px]" @click="applyBatchCalendarDelta({ months: -1 })">-1{{ t("testSheet.chartUnitMonth") }}</Button>
        <Button size="sm" variant="outline" class="h-6 px-1.5 text-[10px]" @click="applyBatchDeltaMs(-86_400_000)">-1{{ t("testSheet.chartUnitDay") }}</Button>
        <Button size="sm" variant="outline" class="h-6 px-1.5 text-[10px]" @click="applyBatchDeltaMs(-3_600_000)">-1{{ t("testSheet.chartUnitHour") }}</Button>
        <Button size="sm" variant="outline" class="h-6 px-1.5 text-[10px]" @click="applyBatchDeltaMs(-600_000)">-10{{ t("testSheet.chartUnitMinute") }}</Button>
        <span class="mx-0.5 h-4 w-px bg-border" />
        <Button size="sm" variant="outline" class="h-6 px-1.5 text-[10px]" @click="applyBatchDeltaMs(600_000)">+10{{ t("testSheet.chartUnitMinute") }}</Button>
        <Button size="sm" variant="outline" class="h-6 px-1.5 text-[10px]" @click="applyBatchDeltaMs(3_600_000)">+1{{ t("testSheet.chartUnitHour") }}</Button>
        <Button size="sm" variant="outline" class="h-6 px-1.5 text-[10px]" @click="applyBatchDeltaMs(86_400_000)">+1{{ t("testSheet.chartUnitDay") }}</Button>
        <Button size="sm" variant="outline" class="h-6 px-1.5 text-[10px]" @click="applyBatchCalendarDelta({ months: 1 })">+1{{ t("testSheet.chartUnitMonth") }}</Button>
        <span class="mx-0.5 h-4 w-px bg-border" />
        <Button size="sm" variant="secondary" class="h-6 px-2 text-[10px]" :title="t('testSheet.chartAdjustAlignNowTooltip')" @click="alignScopedLatestToNow">
          {{ t("testSheet.chartAdjustAlignNow") }}
        </Button>
        <Button size="sm" variant="outline" class="h-6 gap-1 px-2 text-[10px]" :title="t('testSheet.chartAdjustFitAxisTooltip')" @click="fitTimeAxisToCurrentEvents">
          <Maximize2 class="h-3 w-3" />
          {{ t("testSheet.chartAdjustFitAxis") }}
        </Button>
        <Button size="sm" variant="ghost" class="h-6 gap-1 px-2 text-[10px]" :disabled="chartUndoStack.length === 0" @click="undoLastChartAdjustment">
          <Undo2 class="h-3 w-3" />
          {{ t("testSheet.chartAdjustUndo") }}
        </Button>
      </div>
    </div>

    <!-- Main Timeline Area -->
    <div class="flex flex-1 flex-col rounded-md border bg-card overflow-hidden">
      <div v-if="timelineModel.allEvents.length === 0" class="flex flex-1 items-center justify-center p-8 text-xs text-muted-foreground">
        {{ t("testSheet.chartTimelineEmpty") }}
      </div>

      <div v-else class="flex-1 overflow-auto">
        <!-- Sticky Global Time Axis -->
        <div class="sticky top-0 z-20 grid grid-cols-[290px_1fr] items-end gap-3 border-b bg-card/95 px-3 py-2 text-[10px] text-muted-foreground backdrop-blur-xs">
          <div class="flex items-center justify-between gap-2 font-medium text-foreground">
            <span>{{ t("testSheet.chartTimelineTableColumns") }}</span>
            <span v-if="timeScale.contextDateLabel" class="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              {{ timeScale.contextDateLabel }}
            </span>
          </div>
          <div class="relative h-6">
            <span
              v-for="gap in timelineGaps"
              :key="`axis-gap-${gap.id}`"
              class="absolute top-0 -translate-x-1/2 rounded bg-amber-100/90 px-1 py-0.2 font-mono text-[9px] text-amber-800 dark:bg-amber-950/70 dark:text-amber-200"
              :style="{ left: `${gap.leftPct}%` }"
              :title="t('testSheet.chartTimelineGapTooltip', { span: gap.durationLabel })"
            >
              // {{ gap.durationLabel }}
            </span>
            <span v-for="(tick, tickIdx) in timelineTicks" :key="`${tick.ts}-${tickIdx}`" class="absolute bottom-0 -translate-x-1/2 whitespace-nowrap tabular-nums" :style="{ left: `${tick.xPct}%` }">
              {{ tick.label }}
            </span>
          </div>
        </div>

        <div class="divide-y">
          <div v-for="group in timelineModel.groups" :key="group.sectionId" class="py-2">
            <!-- Table Group Header + Multi-Column Toggle Pills -->
            <div class="flex flex-wrap items-center justify-between gap-2 px-3 pb-2">
              <div class="flex items-center gap-2">
                <button type="button" class="inline-flex items-center gap-1 text-xs font-semibold text-foreground hover:text-primary" @click="emit('jump-to-section', group.sectionId)">
                  <span>{{ group.tableName }}</span>
                  <ExternalLink class="h-3 w-3 text-muted-foreground" />
                </button>
                <span class="rounded bg-muted px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                  {{ group.tracks.length }}
                </span>
              </div>

              <div v-if="group.availableColumns.length > 0" class="flex flex-wrap items-center gap-1">
                <button
                  v-for="col in group.availableColumns"
                  :key="col.index"
                  type="button"
                  class="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-mono transition-colors"
                  :class="roleBadgeClass(col.role, group.activeColumnIndexes.includes(col.index))"
                  @click="toggleTableColumn(group.sectionId, group.activeColumnIndexes, col.index)"
                >
                  <span class="inline-block h-1.5 w-1.5 rounded-full" :style="{ backgroundColor: roleColor(col.role) }" />
                  <span>{{ col.name }}</span>
                </button>
              </div>
              <span v-else class="text-[11px] text-muted-foreground italic">{{ t("testSheet.chartTimelineNoTimeCols") }}</span>
            </div>

            <!-- Per-Row Tracks -->
            <div v-if="group.tracks.length > 0" class="space-y-1 px-3">
              <div
                v-for="track in group.tracks"
                :key="track.id"
                class="grid grid-cols-[290px_1fr] items-center gap-3 rounded border px-2.5 py-1 transition-colors"
                :class="[
                  selectedTrack?.id === track.id ? 'border-blue-400 bg-blue-50/50 dark:border-blue-700 dark:bg-blue-950/30' : isTrackCorrelated(track) ? 'border-blue-200 bg-blue-50/25 dark:border-blue-900/60 dark:bg-blue-950/15' : 'border-border/60 bg-background/60 hover:bg-muted/30',
                  selectedTrack && !isTrackCorrelated(track) ? 'opacity-45' : 'opacity-100',
                ]"
              >
                <!-- Track Identity & Duration -->
                <div class="min-w-0 cursor-pointer space-y-0.5" @click="selectTrack(track)">
                  <div class="flex items-center justify-between gap-1.5">
                    <span class="truncate font-mono text-[11px] font-medium text-foreground" :title="track.label">
                      {{ track.label }}
                    </span>
                    <span v-if="track.durationMs !== null" class="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] tabular-nums text-muted-foreground" :title="t('testSheet.chartTimelineDurationHint')">
                      {{ formatDurationCompact(track.durationMs) }}
                    </span>
                  </div>
                  <div v-if="track.subLabel" class="truncate font-mono text-[10px] text-muted-foreground" :title="track.subLabel">
                    {{ track.subLabel }}
                  </div>
                </div>

                <!-- Track Timeline SVG (h-16 gives vertical fan-out room above & below y=32) -->
                <div class="relative h-16 w-full">
                  <svg :viewBox="`0 0 ${svgWidth} 64`" preserveAspectRatio="none" class="h-16 w-full overflow-visible">
                    <!-- Compressed empty gap bands -->
                    <g v-for="gap in timelineGaps" :key="`band-${gap.id}`">
                      <rect :x="gap.x1" y="0" :width="gap.width" height="64" fill="#f59e0b" fill-opacity="0.08" />
                      <line :x1="gap.mid - 3" y1="10" :x2="gap.mid + 1" y2="54" stroke="#d97706" stroke-opacity="0.65" stroke-width="1.2" />
                      <line :x1="gap.mid + 1" y1="10" :x2="gap.mid + 5" y2="54" stroke="#d97706" stroke-opacity="0.65" stroke-width="1.2" />
                    </g>
                    <!-- Vertical time gridlines -->
                    <line v-for="(tick, tickIdx) in timelineTicks" :key="`g-${tick.ts}-${tickIdx}`" :x1="tick.svgX" y1="0" :x2="tick.svgX" y2="64" stroke="currentColor" stroke-opacity="0.08" stroke-dasharray="2 2" />
                    <!-- Crosshair line -->
                    <line v-if="activeCrosshairX !== null" :x1="activeCrosshairX" y1="0" :x2="activeCrosshairX" y2="64" stroke="#3b82f6" stroke-opacity="0.55" stroke-width="1.2" stroke-dasharray="3 2" />
                    <!-- Track baseline -->
                    <line x1="0" y1="32" :x2="svgWidth" y2="32" stroke="currentColor" stroke-opacity="0.12" stroke-width="1" />
                    <!-- Lifespan bar (drag horizontally to shift entire row's timestamps together) -->
                    <line
                      v-if="track.maxTs > track.minTs"
                      :x1="tsToSvgX(dragState?.mode === 'track' && dragState.track.id === track.id ? track.minTs + dragState.deltaMs : track.minTs)"
                      y1="32"
                      :x2="tsToSvgX(dragState?.mode === 'track' && dragState.track.id === track.id ? track.maxTs + dragState.deltaMs : track.maxTs)"
                      y2="32"
                      :stroke="dragState?.mode === 'track' && dragState.track.id === track.id ? '#2563eb' : '#64748b'"
                      stroke-opacity="0.65"
                      stroke-width="4"
                      stroke-linecap="round"
                      :class="isSectionEditable(track.sectionId) ? 'cursor-grab active:cursor-grabbing' : 'cursor-default'"
                      @pointerdown.stop="startDragTrackBar(track, $event)"
                    />
                    <!-- Radial fan-out leader lines -->
                    <line v-for="pill in trackFanPills(track)" :key="`leader-${pill.id}`" :x1="pill.svgX" y1="32" :x2="fanLeaderTarget(pill).x2" :y2="fanLeaderTarget(pill).y2" stroke="#94a3b8" stroke-opacity="0.5" stroke-width="1" />
                    <!-- Events -->
                    <g v-for="ev in track.events" :key="ev.id" :class="isSectionEditable(track.sectionId) ? 'cursor-ew-resize' : 'cursor-pointer'" @mouseenter="onEventMouseEnter(track, ev)" @mouseleave="onEventMouseLeave" @pointerdown.stop="startDragEvent(track, ev, $event)">
                      <title>{{ eventTooltipText(track, ev) }}</title>
                      <circle
                        v-if="ev.role === 'create'"
                        :cx="tsToSvgX(effectiveEventTs(track, ev))"
                        cy="32"
                        :r="selectedEvent?.id === ev.id ? 6.5 : hoveredEvent?.id === ev.id ? 6 : 4.5"
                        :fill="roleColor(ev.role)"
                        :stroke="selectedEvent?.id === ev.id ? '#2563eb' : ev.isDraft ? '#0f172a' : '#ffffff'"
                        stroke-width="1.5"
                      />
                      <rect
                        v-else-if="ev.role === 'update'"
                        :x="tsToSvgX(effectiveEventTs(track, ev)) - 4.5"
                        y="27.5"
                        width="9"
                        height="9"
                        :transform="`rotate(45 ${tsToSvgX(effectiveEventTs(track, ev))} 32)`"
                        :fill="roleColor(ev.role)"
                        :stroke="selectedEvent?.id === ev.id ? '#2563eb' : '#ffffff'"
                        stroke-width="1.5"
                      />
                      <rect v-else :x="tsToSvgX(effectiveEventTs(track, ev)) - 4" y="28" width="8" height="8" rx="1.5" :fill="roleColor(ev.role)" :stroke="selectedEvent?.id === ev.id ? '#2563eb' : '#ffffff'" stroke-width="1.5" />
                    </g>
                  </svg>
                  <!-- Live Drag Preview Pill -->
                  <div
                    v-if="dragState && dragState.moved && dragState.track.id === track.id"
                    class="pointer-events-none absolute -top-2 z-40 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-md border border-blue-400 bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white shadow-md"
                    :style="{ left: `${Math.min(86, Math.max(14, ratioToPercent(timeScale.mapTsToRatio(dragState.previewTs))))}%` }"
                  >
                    <span v-if="dragState.mode === 'event'">{{ formatShortTimestamp(dragState.previewTs) }}</span>
                    <span v-else>{{ t("testSheet.chartTimelineRowShift") }}</span>
                    <span class="ml-1.5 font-mono opacity-90">({{ dragState.deltaMs >= 0 ? "+" : "-" }}{{ formatDurationCompact(Math.abs(dragState.deltaMs)) }})</span>
                  </div>
                  <!-- Fan-out floating pills (time column names + final STATUS code:meaning) -->
                  <span
                    v-for="pill in trackFanPills(track)"
                    :key="pill.id"
                    class="pointer-events-none absolute z-10 max-w-[155px] truncate rounded border px-1.5 py-0.5 text-[10px] leading-none shadow-2xs backdrop-blur-xs"
                    :class="[
                      pill.kind === 'status' ? 'border-blue-300/90 bg-blue-50/95 font-semibold text-blue-800 dark:border-blue-700 dark:bg-blue-950/90 dark:text-blue-200' : 'border-border/80 bg-background/90 font-mono text-muted-foreground',
                      selectedTrack && !isTrackCorrelated(track) ? 'opacity-35' : 'opacity-95',
                    ]"
                    :style="fanPillStyle(pill)"
                  >
                    {{ pill.text }}
                  </span>
                  <!-- Instant Floating Tooltip on Hover -->
                  <div
                    v-if="hoveredEvent && hoveredTrack?.id === track.id && hoverAnchor?.rowTrackId === track.id"
                    class="pointer-events-none absolute -top-2 z-30 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-md border bg-popover px-2.5 py-1.5 text-[11px] text-popover-foreground shadow-md"
                    :style="{ left: `${Math.min(86, Math.max(14, hoverAnchor.xPct))}%` }"
                  >
                    <div class="font-semibold">{{ hoveredEvent.columnName }} · {{ hoveredEvent.formattedTime }}</div>
                    <div class="font-mono text-emerald-600 dark:text-emerald-400">{{ t("testSheet.chartTimelineElapsedFromRowCreate") }}: {{ eventElapsedText(track, hoveredEvent) }}</div>
                    <div v-if="eventGlobalElapsedText(track, hoveredEvent)" class="font-mono text-blue-600 dark:text-blue-400">{{ t("testSheet.chartTimelineElapsedFromFirstCreate") }}: {{ eventGlobalElapsedText(track, hoveredEvent) }}</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Hover / Selected Event Detail Bar -->
      <div v-if="hoveredEvent || selectedEvent" class="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/30 px-3 py-1.5 text-[11px]">
        <div class="flex flex-wrap items-center gap-2">
          <span class="rounded px-1.5 py-0.5 font-medium text-white" :style="{ backgroundColor: roleColor((hoveredEvent || selectedEvent)!.role) }">
            {{ roleLabel((hoveredEvent || selectedEvent)!.role) }}
          </span>
          <span class="font-semibold">{{ (hoveredEvent || selectedEvent)!.tableName }}</span>
          <span class="font-mono text-foreground">{{ (hoveredEvent || selectedEvent)!.columnName }} = {{ (hoveredEvent || selectedEvent)!.formattedTime }}</span>
          <span class="font-mono text-muted-foreground">{{ (hoveredEvent || selectedEvent)!.pkLabel }}</span>
        </div>
        <div class="flex items-center gap-1.5">
          <Button
            v-if="selectedTrack"
            size="sm"
            variant="ghost"
            class="h-6 px-2 text-[11px]"
            @click="
              selectedTrack = null;
              selectedEvent = null;
            "
          >
            {{ t("testSheet.chartTimelineClearSelection") }}
          </Button>
          <Button v-if="selectedEvent" size="sm" variant="outline" class="h-6 gap-1 px-2 text-[11px]" @click="emit('jump-to-section', selectedEvent.sectionId)">
            <ExternalLink class="h-3 w-3" />
            {{ t("testSheet.chartJumpToSheet") }}
          </Button>
        </div>
      </div>
    </div>
  </div>
</template>
