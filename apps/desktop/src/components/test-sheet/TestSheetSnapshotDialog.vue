<script setup lang="ts">
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Bookmark, Download, Plus, Trash2 } from "@lucide/vue";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { useToast } from "@/composables/useToast";
import { deleteTestSheetSnapshot, listTestSheetSnapshots, type TestSheetScenarioSnapshot } from "@/lib/testSheet/testSheetSnapshots";
import type { TestSheetSession } from "@/types/testSheet";

const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  session: TestSheetSession | undefined;
}>();

const { t } = useI18n();
const { toast } = useToast();
const testSheetStore = useTestSheetStore();

const snapshotName = ref("");
const snapshots = ref<TestSheetScenarioSnapshot[]>([]);

function reloadSnapshots() {
  if (!props.session) {
    snapshots.value = [];
    return;
  }
  snapshots.value = listTestSheetSnapshots({
    connectionId: props.session.connectionId,
    database: props.session.database,
  });
}

watch(
  [open, () => props.session?.id],
  ([isOpen]) => {
    if (!isOpen || !props.session) return;
    snapshotName.value = "";
    reloadSnapshots();
  },
  { immediate: true },
);

function handleSave() {
  if (!props.session) return;
  const saved = testSheetStore.saveScenarioSnapshot(props.session.id, snapshotName.value);
  if (saved) {
    snapshotName.value = "";
    reloadSnapshots();
    toast(t("testSheet.snapshotSavedToast", { name: saved.name }), 2500);
  }
}

function handleLoad(snap: TestSheetScenarioSnapshot) {
  if (!props.session) return;
  const { matchedTables } = testSheetStore.loadScenarioSnapshot(props.session.id, snap.id);
  toast(t("testSheet.snapshotLoadedToast", { name: snap.name, tables: matchedTables }), 3000);
  open.value = false;
}

function handleDelete(snap: TestSheetScenarioSnapshot) {
  deleteTestSheetSnapshot(snap.id);
  reloadSnapshots();
}

function totalRowsOf(snap: TestSheetScenarioSnapshot): number {
  return snap.sections.reduce((acc, s) => acc + s.workingRows.length + s.newRows.length, 0);
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-w-xl max-h-[80vh] flex flex-col">
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2">
          <Bookmark class="h-4 w-4 text-violet-600" />
          {{ t("testSheet.snapshotDialogTitle") }}
        </DialogTitle>
        <DialogDescription>
          {{ t("testSheet.snapshotDialogDesc") }}
        </DialogDescription>
      </DialogHeader>

      <div class="flex items-center gap-2">
        <input v-model="snapshotName" type="text" class="h-8 flex-1 rounded-md border bg-background px-2.5 text-xs outline-none focus:border-primary" :placeholder="t('testSheet.snapshotNamePlaceholder')" @keydown.enter="handleSave" />
        <Button size="sm" class="h-8 gap-1.5 text-xs" @click="handleSave">
          <Plus class="h-3.5 w-3.5" />
          {{ t("testSheet.snapshotSaveBtn") }}
        </Button>
      </div>

      <div class="flex-1 min-h-0 overflow-y-auto space-y-2 py-1">
        <div v-if="snapshots.length === 0" class="rounded-md border border-dashed p-6 text-center text-xs text-muted-foreground">
          {{ t("testSheet.snapshotEmpty") }}
        </div>
        <div v-for="snap in snapshots" :key="snap.id" class="flex items-center justify-between gap-2 rounded-md border bg-card px-3 py-2 text-xs">
          <div class="min-w-0">
            <div class="font-semibold text-foreground truncate">{{ snap.name }}</div>
            <div class="text-[11px] text-muted-foreground tabular-nums">{{ snap.sections.length }} {{ t("testSheet.snapshotTablesUnit") }} · {{ totalRowsOf(snap) }} {{ t("testSheet.snapshotRowsUnit") }} · {{ new Date(snap.createdAt).toLocaleString() }}</div>
          </div>
          <div class="flex shrink-0 items-center gap-1">
            <Button variant="outline" size="sm" class="h-7 gap-1 px-2 text-[11px]" @click="handleLoad(snap)">
              <Download class="h-3 w-3" />
              {{ t("testSheet.snapshotLoadBtn") }}
            </Button>
            <Button variant="ghost" size="icon" class="h-7 w-7 text-muted-foreground hover:text-red-600" @click="handleDelete(snap)">
              <Trash2 class="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </div>

      <DialogFooter>
        <Button variant="outline" size="sm" @click="open = false">
          {{ t("common.close") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
