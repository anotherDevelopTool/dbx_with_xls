<script setup lang="ts">
import type { TestSheetLayoutPreset } from "@/types/testSheet";

export interface SnapLayoutSlotPreview {
  preset: TestSheetLayoutPreset;
  slotIndex: number;
}

defineProps<{
  visible: boolean;
  activePreset?: TestSheetLayoutPreset;
  hoveredSlot?: SnapLayoutSlotPreview | null;
}>();

const emit = defineEmits<{
  (e: "preview-slot", slot: SnapLayoutSlotPreview | null): void;
  (e: "drop-slot", slot: SnapLayoutSlotPreview, event: DragEvent): void;
}>();

function isSlotHovered(hoveredSlot: SnapLayoutSlotPreview | null | undefined, preset: TestSheetLayoutPreset, slotIndex: number): boolean {
  return hoveredSlot?.preset === preset && hoveredSlot?.slotIndex === slotIndex;
}

function handleDragOver(preset: TestSheetLayoutPreset, slotIndex: number, event: DragEvent) {
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = "move";
  }
  emit("preview-slot", { preset, slotIndex });
}

function handleDrop(preset: TestSheetLayoutPreset, slotIndex: number, event: DragEvent) {
  event.preventDefault();
  event.stopPropagation();
  emit("drop-slot", { preset, slotIndex }, event);
}
</script>

<template>
  <Transition
    enter-active-class="transition duration-150 ease-out"
    enter-from-class="opacity-0 -translate-y-2 scale-95"
    enter-to-class="opacity-100 translate-y-0 scale-100"
    leave-active-class="transition duration-100 ease-in"
    leave-from-class="opacity-100 translate-y-0 scale-100"
    leave-to-class="opacity-0 -translate-y-2 scale-95"
  >
    <div
      v-if="visible"
      class="pointer-events-auto fixed left-1/2 top-16 z-50 -translate-x-1/2 flex items-center gap-3 rounded-xl border border-slate-300/90 bg-white/85 px-3.5 py-2.5 shadow-[0_12px_36px_rgba(15,23,42,0.22)] backdrop-blur-md dark:border-slate-600/80 dark:bg-slate-900/85 dark:shadow-[0_12px_36px_rgba(0,0,0,0.55)]"
      @dragleave.self="emit('preview-slot', null)"
    >
      <!-- 1. Stack (default 100%) -->
      <div class="group grid h-11 w-16 grid-cols-1 gap-1" title="Stack (Default 100%)">
        <div
          class="rounded-[4px] border transition-colors"
          :class="
            isSlotHovered(hoveredSlot, 'stack', 0)
              ? 'border-sky-600 bg-sky-500/85 shadow-inner dark:border-sky-300 dark:bg-sky-500/80'
              : activePreset === 'stack' || !activePreset
                ? 'border-sky-500/60 bg-sky-500/15 dark:border-sky-400/50 dark:bg-sky-400/15'
                : 'border-slate-400/70 bg-slate-200/80 dark:border-slate-500/70 dark:bg-slate-700/70'
          "
          @dragover="handleDragOver('stack', 0, $event)"
          @drop="handleDrop('stack', 0, $event)"
        />
      </div>

      <!-- 2. Split 50 / 50 -->
      <div class="grid h-11 w-16 grid-cols-2 gap-1" title="Split 50 / 50">
        <div
          v-for="idx in [0, 1]"
          :key="idx"
          class="rounded-[4px] border transition-colors"
          :class="
            isSlotHovered(hoveredSlot, 'split-50-50', idx)
              ? 'border-sky-600 bg-sky-500/85 shadow-inner dark:border-sky-300 dark:bg-sky-500/80'
              : activePreset === 'split-50-50'
                ? 'border-sky-500/60 bg-sky-500/15 dark:border-sky-400/50 dark:bg-sky-400/15'
                : 'border-slate-400/70 bg-slate-200/80 dark:border-slate-500/70 dark:bg-slate-700/70'
          "
          @dragover="handleDragOver('split-50-50', idx, $event)"
          @drop="handleDrop('split-50-50', idx, $event)"
        />
      </div>

      <!-- 3. Split 66 / 33 -->
      <div class="grid h-11 w-16 grid-cols-[2fr_1fr] gap-1" title="Split 66 / 33">
        <div
          v-for="idx in [0, 1]"
          :key="idx"
          class="rounded-[4px] border transition-colors"
          :class="
            isSlotHovered(hoveredSlot, 'split-66-33', idx)
              ? 'border-sky-600 bg-sky-500/85 shadow-inner dark:border-sky-300 dark:bg-sky-500/80'
              : activePreset === 'split-66-33'
                ? 'border-sky-500/60 bg-sky-500/15 dark:border-sky-400/50 dark:bg-sky-400/15'
                : 'border-slate-400/70 bg-slate-200/80 dark:border-slate-500/70 dark:bg-slate-700/70'
          "
          @dragover="handleDragOver('split-66-33', idx, $event)"
          @drop="handleDrop('split-66-33', idx, $event)"
        />
      </div>

      <!-- 4. Left 1 + Right 2 -->
      <div class="grid h-11 w-16 grid-cols-2 grid-rows-2 gap-1" title="Left 1 + Right 2">
        <div
          class="row-span-2 rounded-[4px] border transition-colors"
          :class="
            isSlotHovered(hoveredSlot, 'left-1-right-2', 0)
              ? 'border-sky-600 bg-sky-500/85 shadow-inner dark:border-sky-300 dark:bg-sky-500/80'
              : activePreset === 'left-1-right-2'
                ? 'border-sky-500/60 bg-sky-500/15 dark:border-sky-400/50 dark:bg-sky-400/15'
                : 'border-slate-400/70 bg-slate-200/80 dark:border-slate-500/70 dark:bg-slate-700/70'
          "
          @dragover="handleDragOver('left-1-right-2', 0, $event)"
          @drop="handleDrop('left-1-right-2', 0, $event)"
        />
        <div
          v-for="idx in [1, 2]"
          :key="idx"
          class="rounded-[4px] border transition-colors"
          :class="
            isSlotHovered(hoveredSlot, 'left-1-right-2', idx)
              ? 'border-sky-600 bg-sky-500/85 shadow-inner dark:border-sky-300 dark:bg-sky-500/80'
              : activePreset === 'left-1-right-2'
                ? 'border-sky-500/60 bg-sky-500/15 dark:border-sky-400/50 dark:bg-sky-400/15'
                : 'border-slate-400/70 bg-slate-200/80 dark:border-slate-500/70 dark:bg-slate-700/70'
          "
          @dragover="handleDragOver('left-1-right-2', idx, $event)"
          @drop="handleDrop('left-1-right-2', idx, $event)"
        />
      </div>

      <!-- 5. Left 1 + Right All (remaining stacked) -->
      <div class="grid h-11 w-16 grid-cols-2 grid-rows-3 gap-0.5" title="Left 1 + Right All">
        <div
          class="row-span-3 rounded-[4px] border transition-colors"
          :class="
            isSlotHovered(hoveredSlot, 'left-1-right-all', 0)
              ? 'border-sky-600 bg-sky-500/85 shadow-inner dark:border-sky-300 dark:bg-sky-500/80'
              : activePreset === 'left-1-right-all'
                ? 'border-sky-500/60 bg-sky-500/15 dark:border-sky-400/50 dark:bg-sky-400/15'
                : 'border-slate-400/70 bg-slate-200/80 dark:border-slate-500/70 dark:bg-slate-700/70'
          "
          @dragover="handleDragOver('left-1-right-all', 0, $event)"
          @drop="handleDrop('left-1-right-all', 0, $event)"
        />
        <div
          v-for="idx in [1, 2, 3]"
          :key="idx"
          class="rounded-[3px] border transition-colors"
          :class="
            isSlotHovered(hoveredSlot, 'left-1-right-all', 1)
              ? 'border-sky-600 bg-sky-500/85 shadow-inner dark:border-sky-300 dark:bg-sky-500/80'
              : activePreset === 'left-1-right-all'
                ? 'border-sky-500/60 bg-sky-500/15 dark:border-sky-400/50 dark:bg-sky-400/15'
                : 'border-slate-400/70 bg-slate-200/80 dark:border-slate-500/70 dark:bg-slate-700/70'
          "
          @dragover="handleDragOver('left-1-right-all', 1, $event)"
          @drop="handleDrop('left-1-right-all', 1, $event)"
        />
      </div>

      <!-- 6. Grid 2x2 -->
      <div class="grid h-11 w-16 grid-cols-2 grid-rows-2 gap-1" title="Grid 2×2">
        <div
          v-for="idx in [0, 1, 2, 3]"
          :key="idx"
          class="rounded-[4px] border transition-colors"
          :class="
            isSlotHovered(hoveredSlot, 'grid-2x2', idx)
              ? 'border-sky-600 bg-sky-500/85 shadow-inner dark:border-sky-300 dark:bg-sky-500/80'
              : activePreset === 'grid-2x2'
                ? 'border-sky-500/60 bg-sky-500/15 dark:border-sky-400/50 dark:bg-sky-400/15'
                : 'border-slate-400/70 bg-slate-200/80 dark:border-slate-500/70 dark:bg-slate-700/70'
          "
          @dragover="handleDragOver('grid-2x2', idx, $event)"
          @drop="handleDrop('grid-2x2', idx, $event)"
        />
      </div>
    </div>
  </Transition>
</template>
