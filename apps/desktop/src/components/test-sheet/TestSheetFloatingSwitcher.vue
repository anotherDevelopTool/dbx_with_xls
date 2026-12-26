<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowLeft, ArrowLeftRight, ArrowUpDown, Code2, FileSpreadsheet, GripHorizontal, GripVertical, X } from "@lucide/vue";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { sessionTotalChangeCount } from "@/lib/testSheet/testSheetImport";
import type { TestSheetSession } from "@/types/testSheet";

type FloatingOrientation = "horizontal" | "vertical";

interface PersistedFloatingState {
  orientation: FloatingOrientation;
  /** Stored as normalized 0..1 ratios of the container's available travel range so resizing keeps placement intuitive. */
  xRatio: number | null;
  yRatio: number | null;
}

const STORAGE_KEY = "dbx:test-sheet-floating-switcher";

function loadInitialState(): PersistedFloatingState {
  try {
    const raw = safeLocalStorageGet(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PersistedFloatingState>;
      return {
        orientation: parsed.orientation === "vertical" ? "vertical" : "horizontal",
        xRatio: typeof parsed.xRatio === "number" && Number.isFinite(parsed.xRatio) ? Math.min(1, Math.max(0, parsed.xRatio)) : null,
        yRatio: typeof parsed.yRatio === "number" && Number.isFinite(parsed.yRatio) ? Math.min(1, Math.max(0, parsed.yRatio)) : null,
      };
    }
  } catch {
    // Ignore storage errors
  }
  return { orientation: "horizontal", xRatio: null, yRatio: null };
}

// Shared reactive state across SQL editor and Test Sheet views so drag & orientation stay in sync
const sharedState = ref<PersistedFloatingState>(loadInitialState());

function persistState() {
  try {
    safeLocalStorageSet(STORAGE_KEY, JSON.stringify(sharedState.value));
  } catch {
    // Ignore storage errors
  }
}

const props = withDefaults(
  defineProps<{
    sessions: TestSheetSession[];
    activeSessionId?: string | null;
    defaultCorner?: "top-right" | "bottom-right";
  }>(),
  {
    activeSessionId: null,
    defaultCorner: "top-right",
  },
);

const emit = defineEmits<{
  select: [session: TestSheetSession];
  close: [sessionId: string];
  backToSql: [];
}>();

const { t } = useI18n();
const barRef = ref<HTMLElement | null>(null);
const isDragging = ref(false);
const dragPos = ref<{ left: number; top: number } | null>(null);
const containerTick = ref(0);

let dragStartClientX = 0;
let dragStartClientY = 0;
let dragStartLeft = 0;
let dragStartTop = 0;
let resizeObserver: ResizeObserver | null = null;

const isVertical = computed(() => sharedState.value.orientation === "vertical");

const EDGE_MARGIN = 10;

function getParentBounds() {
  const el = barRef.value;
  const parent = el?.parentElement ?? null;
  if (!el || !parent) return null;
  const parentW = parent.clientWidth;
  const parentH = parent.clientHeight;
  const elW = el.offsetWidth;
  const elH = el.offsetHeight;
  if (parentW <= 0 || parentH <= 0 || elW <= 0 || elH <= 0) return null;
  const maxLeft = Math.max(EDGE_MARGIN, parentW - elW - EDGE_MARGIN);
  const maxTop = Math.max(EDGE_MARGIN, parentH - elH - EDGE_MARGIN);
  return { parentW, parentH, elW, elH, maxLeft, maxTop };
}

function clampPosition(left: number, top: number) {
  const bounds = getParentBounds();
  if (!bounds) return { left, top };
  return {
    left: Math.min(bounds.maxLeft, Math.max(EDGE_MARGIN, Math.round(left))),
    top: Math.min(bounds.maxTop, Math.max(EDGE_MARGIN, Math.round(top))),
  };
}

const positionStyle = computed<Record<string, string>>(() => {
  void containerTick.value;
  if (dragPos.value) {
    return {
      left: `${dragPos.value.left}px`,
      top: `${dragPos.value.top}px`,
    };
  }
  const { xRatio, yRatio } = sharedState.value;
  if (xRatio !== null && yRatio !== null) {
    const bounds = getParentBounds();
    if (bounds) {
      const travelX = Math.max(0, bounds.maxLeft - EDGE_MARGIN);
      const travelY = Math.max(0, bounds.maxTop - EDGE_MARGIN);
      const left = Math.round(EDGE_MARGIN + xRatio * travelX);
      const top = Math.round(EDGE_MARGIN + yRatio * travelY);
      return { left: `${left}px`, top: `${top}px` };
    }
  }
  if (props.defaultCorner === "bottom-right") {
    return { right: "16px", bottom: "12px" };
  }
  return { right: "16px", top: "8px" };
});

function onDragStart(event: PointerEvent) {
  if (event.button !== 0) return;
  const el = barRef.value;
  const parent = el?.parentElement ?? null;
  if (!el || !parent) return;

  event.preventDefault();
  event.stopPropagation();

  const elRect = el.getBoundingClientRect();
  const parentRect = parent.getBoundingClientRect();
  dragStartLeft = elRect.left - parentRect.left;
  dragStartTop = elRect.top - parentRect.top;
  dragStartClientX = event.clientX;
  dragStartClientY = event.clientY;
  isDragging.value = true;
  dragPos.value = clampPosition(dragStartLeft, dragStartTop);

  (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
  window.addEventListener("pointermove", onDragMove);
  window.addEventListener("pointerup", onDragEnd);
  window.addEventListener("pointercancel", onDragEnd);
}

function onDragMove(event: PointerEvent) {
  if (!isDragging.value) return;
  const dx = event.clientX - dragStartClientX;
  const dy = event.clientY - dragStartClientY;
  dragPos.value = clampPosition(dragStartLeft + dx, dragStartTop + dy);
}

function onDragEnd() {
  if (!isDragging.value) return;
  isDragging.value = false;
  window.removeEventListener("pointermove", onDragMove);
  window.removeEventListener("pointerup", onDragEnd);
  window.removeEventListener("pointercancel", onDragEnd);

  const bounds = getParentBounds();
  if (dragPos.value && bounds) {
    const travelX = Math.max(1, bounds.maxLeft - EDGE_MARGIN);
    const travelY = Math.max(1, bounds.maxTop - EDGE_MARGIN);
    sharedState.value = {
      ...sharedState.value,
      xRatio: Math.min(1, Math.max(0, (dragPos.value.left - EDGE_MARGIN) / travelX)),
      yRatio: Math.min(1, Math.max(0, (dragPos.value.top - EDGE_MARGIN) / travelY)),
    };
    persistState();
  }
  dragPos.value = null;
  containerTick.value++;
}

function toggleOrientation() {
  sharedState.value = {
    ...sharedState.value,
    orientation: sharedState.value.orientation === "vertical" ? "horizontal" : "vertical",
  };
  persistState();
  void nextTick(() => {
    containerTick.value++;
  });
}

onMounted(() => {
  const el = barRef.value;
  const parent = el?.parentElement ?? null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      containerTick.value++;
    });
    if (parent) resizeObserver.observe(parent);
    if (el) resizeObserver.observe(el);
  }
  void nextTick(() => {
    containerTick.value++;
  });
});

watch(
  () => [props.sessions.length, props.activeSessionId, sharedState.value.orientation, sharedState.value.xRatio, sharedState.value.yRatio],
  () => {
    void nextTick(() => {
      containerTick.value++;
    });
  },
);

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  window.removeEventListener("pointermove", onDragMove);
  window.removeEventListener("pointerup", onDragEnd);
  window.removeEventListener("pointercancel", onDragEnd);
});
</script>

<template>
  <div
    v-if="sessions.length > 0"
    ref="barRef"
    :style="positionStyle"
    class="pointer-events-auto absolute z-30 flex rounded-xl border border-border/90 bg-popover/96 text-xs text-popover-foreground shadow-[0_8px_24px_rgba(15,23,42,0.14),0_0_0_1px_rgba(15,23,42,0.06)] backdrop-blur-md transition-shadow dark:border-slate-600/80 dark:shadow-[0_10px_28px_rgba(0,0,0,0.55),0_0_0_1px_rgba(255,255,255,0.08)]"
    :class="[isVertical ? 'w-[184px] flex-col items-stretch gap-1 p-1.5' : 'max-w-[75%] flex-row flex-wrap items-center gap-1 p-1', isDragging ? 'ring-2 ring-ring/50 shadow-2xl select-none' : '']"
  >
    <!-- Header controls: drag handle + subtle icon + orientation toggle -->
    <div class="flex shrink-0 items-center gap-0.5" :class="isVertical ? 'justify-between border-b border-border/70 pb-1 px-0.5' : 'pr-1 border-r border-border/70'">
      <button type="button" class="inline-flex h-6 w-5 shrink-0 cursor-grab items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground active:cursor-grabbing" :title="t('testSheet.dragFloatingBarTooltip')" @pointerdown="onDragStart">
        <GripHorizontal v-if="isVertical" class="h-3.5 w-3.5" />
        <GripVertical v-else class="h-3.5 w-3.5" />
      </button>
      <FileSpreadsheet class="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
      <button type="button" class="inline-flex h-6 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground" :title="t('testSheet.toggleFloatingBarOrientation')" @click.stop="toggleOrientation">
        <ArrowLeftRight v-if="isVertical" class="h-3 w-3" />
        <ArrowUpDown v-else class="h-3 w-3" />
      </button>
    </div>

    <!-- Unified switcher chips: SQL editor + open Test Sheet sessions -->
    <div class="flex min-w-0 gap-1" :class="isVertical ? 'flex-col items-stretch' : 'flex-row flex-wrap items-center'">
      <button
        type="button"
        class="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors"
        :class="[isVertical ? 'w-full justify-start' : '', !activeSessionId ? 'border-border bg-secondary text-secondary-foreground font-semibold shadow-2xs' : 'border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground']"
        :title="t('testSheet.backToSql')"
        @click="emit('backToSql')"
      >
        <ArrowLeft v-if="activeSessionId" class="h-3 w-3 shrink-0" />
        <Code2 v-else class="h-3 w-3 shrink-0" />
        <span>{{ activeSessionId ? t("testSheet.backToSql") : "SQL" }}</span>
      </button>

      <div
        v-for="tsSession in sessions"
        :key="tsSession.id"
        class="group inline-flex h-6 items-center rounded-md border text-[11px] transition-colors"
        :class="[
          isVertical ? 'w-full justify-between' : 'max-w-[190px]',
          activeSessionId === tsSession.id ? 'border-emerald-600/80 bg-emerald-600 text-white shadow-2xs dark:border-emerald-400/80 dark:bg-emerald-500/90 dark:text-slate-950' : 'border-transparent bg-muted/60 text-foreground/85 hover:bg-accent hover:text-accent-foreground',
        ]"
      >
        <button type="button" class="inline-flex h-full min-w-0 flex-1 items-center gap-1.5 px-2 text-left" :title="tsSession.sourceSql" @click="emit('select', tsSession)">
          <span v-if="activeSessionId === tsSession.id" class="h-1.5 w-1.5 shrink-0 rounded-full bg-white dark:bg-slate-950" aria-hidden="true" />
          <span class="truncate" :class="activeSessionId === tsSession.id ? 'font-semibold' : 'font-medium'">{{ tsSession.sourceTitle }}</span>
          <span v-if="tsSession.sections.length > 0" class="shrink-0 text-[10px]" :class="activeSessionId === tsSession.id ? 'opacity-80' : 'text-muted-foreground'">({{ tsSession.sections.length }})</span>
          <span v-if="sessionTotalChangeCount(tsSession) > 0" class="shrink-0 rounded px-1 text-[10px] font-semibold" :class="activeSessionId === tsSession.id ? 'bg-white/20 text-white dark:bg-slate-950/20 dark:text-slate-950' : 'bg-amber-500/20 text-amber-700 dark:text-amber-300'">
            {{ sessionTotalChangeCount(tsSession) }}
          </span>
        </button>
        <button
          type="button"
          class="mr-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded transition-colors"
          :class="activeSessionId === tsSession.id ? 'text-white/75 hover:bg-white/20 hover:text-white dark:text-slate-950/75 dark:hover:bg-slate-950/15 dark:hover:text-slate-950' : 'text-muted-foreground opacity-70 hover:bg-destructive/15 hover:text-destructive group-hover:opacity-100'"
          :title="t('testSheet.closeSessionTooltip')"
          @click.stop="emit('close', tsSession.id)"
        >
          <X class="h-2.5 w-2.5" />
        </button>
      </div>
    </div>
  </div>
</template>
