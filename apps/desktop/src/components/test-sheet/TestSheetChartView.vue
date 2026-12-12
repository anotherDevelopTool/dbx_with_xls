<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Clock, ExternalLink, Sparkles } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { buildAdaptiveTimeScale, buildTestSheetTimelineModel, formatDurationCompact, formatElapsedDhms, type TestSheetTimelineColumnRole, type TestSheetTimelineEvent, type TestSheetTimelineRowTrack } from "@/lib/testSheet/testSheetChart";
import type { TestSheetSession } from "@/types/testSheet";

const props = defineProps<{
  session: TestSheetSession;
}>();

const emit = defineEmits<{
  (e: "jump-to-section", sectionId: string): void;
}>();

const { t } = useI18n();

const activeColumnOverrides = ref<Record<string, number[]>>({});
const selectedTrack = ref<TestSheetTimelineRowTrack | null>(null);
const selectedEvent = ref<TestSheetTimelineEvent | null>(null);
const hoveredEvent = ref<TestSheetTimelineEvent | null>(null);
const hoveredTrack = ref<TestSheetTimelineRowTrack | null>(null);
const hoverAnchor = ref<{ xPct: number; rowTrackId: string } | null>(null);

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

const timeScale = computed(() => buildAdaptiveTimeScale(timelineModel.value.allEvents));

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
  const ev = hoveredEvent.value ?? selectedEvent.value;
  return ev ? tsToSvgX(ev.timestampMs) : null;
});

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
        <span class="inline-flex items-center gap-1"><Sparkles class="h-3 w-3 text-blue-500" /> {{ t("testSheet.chartTimelineClickHint") }}</span>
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
                    <!-- Lifespan bar -->
                    <line v-if="track.maxTs > track.minTs" :x1="tsToSvgX(track.minTs)" y1="32" :x2="tsToSvgX(track.maxTs)" y2="32" stroke="#64748b" stroke-opacity="0.55" stroke-width="3" stroke-linecap="round" />
                    <!-- Radial fan-out leader lines -->
                    <line v-for="pill in trackFanPills(track)" :key="`leader-${pill.id}`" :x1="pill.svgX" y1="32" :x2="fanLeaderTarget(pill).x2" :y2="fanLeaderTarget(pill).y2" stroke="#94a3b8" stroke-opacity="0.5" stroke-width="1" />
                    <!-- Events -->
                    <g v-for="ev in track.events" :key="ev.id" class="cursor-pointer" @mouseenter="onEventMouseEnter(track, ev)" @mouseleave="onEventMouseLeave" @click.stop="selectEvent(track, ev)">
                      <title>{{ eventTooltipText(track, ev) }}</title>
                      <circle
                        v-if="ev.role === 'create'"
                        :cx="tsToSvgX(ev.timestampMs)"
                        cy="32"
                        :r="selectedEvent?.id === ev.id ? 6.5 : hoveredEvent?.id === ev.id ? 6 : 4.5"
                        :fill="roleColor(ev.role)"
                        :stroke="selectedEvent?.id === ev.id ? '#2563eb' : ev.isDraft ? '#0f172a' : '#ffffff'"
                        stroke-width="1.5"
                      />
                      <rect v-else-if="ev.role === 'update'" :x="tsToSvgX(ev.timestampMs) - 4.5" y="27.5" width="9" height="9" :transform="`rotate(45 ${tsToSvgX(ev.timestampMs)} 32)`" :fill="roleColor(ev.role)" :stroke="selectedEvent?.id === ev.id ? '#2563eb' : '#ffffff'" stroke-width="1.5" />
                      <rect v-else :x="tsToSvgX(ev.timestampMs) - 4" y="28" width="8" height="8" rx="1.5" :fill="roleColor(ev.role)" :stroke="selectedEvent?.id === ev.id ? '#2563eb' : '#ffffff'" stroke-width="1.5" />
                    </g>
                  </svg>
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
