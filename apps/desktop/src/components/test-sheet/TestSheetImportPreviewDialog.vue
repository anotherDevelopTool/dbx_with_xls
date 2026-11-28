<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowDown, ArrowUp, Loader2, Network, Upload } from "@lucide/vue";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { useToast } from "@/composables/useToast";
import { assessProductionSql } from "@/lib/database/productionSafety";
import { buildTestSheetImportPlan, sectionChangeCounts } from "@/lib/testSheet/testSheetImport";
import type { TestSheetImportPlan, TestSheetSession } from "@/types/testSheet";

const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  session: TestSheetSession | undefined;
}>();

const { t } = useI18n();
const { toast } = useToast();
const connectionStore = useConnectionStore();
const productionSafetyStore = useProductionSafetyStore();
const testSheetStore = useTestSheetStore();

const orderedSectionIds = ref<string[]>([]);
const plan = ref<TestSheetImportPlan | null>(null);
const buildingPlan = ref(false);
const sortingByFk = ref(false);
const submitting = ref(false);
const submitError = ref("");

const dirtySections = computed(() => {
  if (!props.session) return [];
  const byId = new Map(props.session.sections.map((sec) => [sec.id, sec]));
  return orderedSectionIds.value.map((id) => byId.get(id)).filter((sec): sec is NonNullable<typeof sec> => Boolean(sec && sectionChangeCounts(sec).total > 0));
});

const allPreviewStatements = computed(() => {
  if (!plan.value) return [];
  return plan.value.sections.flatMap((sec) => sec.statements);
});

async function rebuildPlan() {
  if (!props.session) {
    plan.value = null;
    return;
  }
  buildingPlan.value = true;
  submitError.value = "";
  try {
    const conn = connectionStore.getConfig(props.session.connectionId);
    plan.value = await buildTestSheetImportPlan(props.session, orderedSectionIds.value, conn);
  } catch (err) {
    submitError.value = err instanceof Error ? err.message : String(err);
  } finally {
    buildingPlan.value = false;
  }
}

watch(
  [open, () => props.session?.id],
  ([isOpen]) => {
    if (!isOpen || !props.session) return;
    orderedSectionIds.value = props.session.sections.filter((sec) => sectionChangeCounts(sec).total > 0).map((sec) => sec.id);
    void rebuildPlan();
  },
  { immediate: true },
);

function moveSection(index: number, delta: -1 | 1) {
  const target = index + delta;
  if (target < 0 || target >= orderedSectionIds.value.length) return;
  const next = [...orderedSectionIds.value];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved!);
  orderedSectionIds.value = next;
  void rebuildPlan();
}

async function sortByFkOrder() {
  if (!props.session || dirtySections.value.length <= 1) return;
  sortingByFk.value = true;
  submitError.value = "";
  try {
    const tableNames = dirtySections.value.map((sec) => sec.editability.tableMeta?.tableName).filter((name): name is string => Boolean(name));
    if (tableNames.length <= 1) return;
    const sorted = await api.sortTablesByFkDependency({
      connectionId: props.session.connectionId,
      database: props.session.database,
      schema: props.session.schema ?? "",
      tables: tableNames,
      parentsFirst: true,
    });
    const remaining = [...orderedSectionIds.value];
    const nextOrder: string[] = [];
    for (const tableName of sorted) {
      const idx = remaining.findIndex((id) => {
        const sec = props.session!.sections.find((s) => s.id === id);
        return sec?.editability.tableMeta?.tableName.toLowerCase() === tableName.toLowerCase();
      });
      if (idx >= 0) {
        nextOrder.push(remaining.splice(idx, 1)[0]!);
      }
    }
    nextOrder.push(...remaining);
    orderedSectionIds.value = nextOrder;
    await rebuildPlan();
  } catch (err) {
    submitError.value = err instanceof Error ? err.message : String(err);
  } finally {
    sortingByFk.value = false;
  }
}

async function handleConfirmImport() {
  if (!props.session || !plan.value || plan.value.hasValidationError || plan.value.totalStatements === 0 || submitting.value) return;

  const conn = connectionStore.getConfig(props.session.connectionId);
  const fullSql = allPreviewStatements.value.join(";\n");
  const productionAssessment = assessProductionSql(fullSql, conn, props.session.database);
  if (productionAssessment.active && productionAssessment.isMutation) {
    const confirmed = await productionSafetyStore.requestConfirmation({
      sql: fullSql,
      connectionName: conn?.name,
      database: props.session.database,
      productionDatabases: productionAssessment.databases,
      source: t("testSheet.importTitle"),
    });
    if (!confirmed) return;
  }

  submitting.value = true;
  submitError.value = "";
  try {
    const result = await testSheetStore.commitImport(props.session.id, plan.value);
    toast(t("testSheet.importSuccess", { tables: plan.value.sections.length, rows: result.affectedRows }), 3500);
    open.value = false;
  } catch (err) {
    submitError.value = err instanceof Error ? err.message : String(err);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-w-3xl max-h-[85vh] flex flex-col">
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2">
          <Upload class="h-4 w-4 text-emerald-600" />
          {{ t("testSheet.importTitle") }}
        </DialogTitle>
        <DialogDescription>
          {{ t("testSheet.importDescription") }}
        </DialogDescription>
      </DialogHeader>

      <div class="flex-1 min-h-0 overflow-y-auto space-y-4 py-1">
        <div v-if="dirtySections.length === 0" class="rounded-md border p-4 text-center text-xs text-muted-foreground">
          {{ t("testSheet.noPendingChanges") }}
        </div>

        <template v-else>
          <div class="space-y-2">
            <div class="flex items-center justify-between">
              <span class="text-xs font-medium text-foreground">{{ t("testSheet.tableExecutionOrder") }}</span>
              <Button v-if="dirtySections.length > 1" variant="outline" size="sm" class="h-7 gap-1.5 text-xs" :disabled="sortingByFk || buildingPlan" @click="sortByFkOrder">
                <Loader2 v-if="sortingByFk" class="h-3.5 w-3.5 animate-spin" />
                <Network v-else class="h-3.5 w-3.5" />
                {{ t("testSheet.sortByFk") }}
              </Button>
            </div>

            <div class="divide-y rounded-md border bg-card">
              <div v-for="(sec, index) in dirtySections" :key="sec.id" class="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                <div class="flex min-w-0 items-center gap-2">
                  <span class="w-5 text-center font-mono text-muted-foreground">{{ index + 1 }}</span>
                  <span class="font-semibold truncate">{{ sec.title }}</span>
                  <span v-if="sectionChangeCounts(sec).inserts > 0" class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300"> +{{ sectionChangeCounts(sec).inserts }} </span>
                  <span v-if="sectionChangeCounts(sec).updates > 0" class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"> ~{{ sectionChangeCounts(sec).updates }} </span>
                  <span v-if="sectionChangeCounts(sec).deletes > 0" class="rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] text-red-700 dark:text-red-300"> -{{ sectionChangeCounts(sec).deletes }} </span>
                  <span v-if="plan?.sections.find((p) => p.sectionId === sec.id)?.validationError" class="text-[11px] text-red-600 dark:text-red-400">
                    {{ plan?.sections.find((p) => p.sectionId === sec.id)?.validationError }}
                  </span>
                </div>
                <div class="flex shrink-0 items-center gap-1">
                  <Button variant="ghost" size="icon" class="h-6 w-6" :disabled="index === 0 || buildingPlan" @click="moveSection(index, -1)">
                    <ArrowUp class="h-3.5 w-3.5" />
                  </Button>
                  <Button variant="ghost" size="icon" class="h-6 w-6" :disabled="index === dirtySections.length - 1 || buildingPlan" @click="moveSection(index, 1)">
                    <ArrowDown class="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </div>
          </div>

          <div class="space-y-1.5">
            <div class="flex items-center justify-between text-xs">
              <span class="font-medium text-foreground">{{ t("testSheet.sqlPreviewTitle") }}</span>
              <span class="text-muted-foreground tabular-nums">
                {{ t("testSheet.statementCount", { count: plan?.totalStatements ?? 0 }) }}
              </span>
            </div>
            <div v-if="buildingPlan" class="flex items-center gap-2 rounded-md border p-3 text-xs text-muted-foreground">
              <Loader2 class="h-3.5 w-3.5 animate-spin" />
              {{ t("common.loading") }}
            </div>
            <pre v-else class="max-h-60 overflow-auto rounded-md border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap break-all">{{ allPreviewStatements.join(";\n") || "--" }}</pre>
          </div>
        </template>

        <div v-if="submitError" class="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-300">
          {{ submitError }}
        </div>
      </div>

      <DialogFooter>
        <Button variant="outline" size="sm" :disabled="submitting" @click="open = false">
          {{ t("common.cancel") }}
        </Button>
        <Button size="sm" class="gap-1.5" :disabled="submitting || buildingPlan || !plan || plan.hasValidationError || plan.totalStatements === 0" @click="handleConfirmImport">
          <Loader2 v-if="submitting" class="h-3.5 w-3.5 animate-spin" />
          <Upload v-else class="h-3.5 w-3.5" />
          {{ t("testSheet.confirmImport") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
