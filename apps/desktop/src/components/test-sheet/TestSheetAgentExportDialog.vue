<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { Check, Copy, Download, ShieldCheck } from "@lucide/vue";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { copyToClipboard } from "@/lib/common/clipboard";
import { useToast } from "@/composables/useToast";
import type { SectionLinkedRows } from "@/lib/testSheet/testSheetRelations";
import { buildAgentExportBundle, columnPolicyKey, detectSensitiveColumns, estimateTokens, formatAgentBundleJson, formatAgentBundleMarkdown, type DetectedSensitiveColumn, type MaskPolicy } from "@/lib/testSheet/testSheetAgentExport";
import type { TestSheetSession } from "@/types/testSheet";

const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  session: TestSheetSession | undefined;
  linkedRowsMap?: Record<string, SectionLinkedRows>;
}>();

const { toast } = useToast();

const exportFormat = ref<"markdown" | "json">("markdown");
const exportScope = ref<"current-page" | "linked-only">("current-page");
const maxRowsPerSection = ref<number>(20);
const visibleColumnsOnly = ref(true);
const maskRecordIds = ref(false);
const includeRecordTypes = ref(true);
const policyOverrides = ref<Record<string, MaskPolicy>>({});
const copied = ref(false);

const hasLinkedAnchor = computed(() => Boolean(props.session?.linkedAnchor));

watch(open, (isOpen) => {
  if (!isOpen) return;
  copied.value = false;
  policyOverrides.value = {};
  exportScope.value = props.session?.linkFilterOnly && props.session?.linkedAnchor ? "linked-only" : "current-page";
});

const detectedColumns = computed<DetectedSensitiveColumn[]>(() => {
  if (!props.session) return [];
  const all: DetectedSensitiveColumn[] = [];
  for (const sec of props.session.sections) {
    all.push(...detectSensitiveColumns(sec));
  }
  return all;
});

function getEffectivePolicy(item: DetectedSensitiveColumn): MaskPolicy {
  return policyOverrides.value[columnPolicyKey(item.sectionId, item.columnName)] ?? item.defaultPolicy;
}

function setPolicy(item: DetectedSensitiveColumn, policy: MaskPolicy) {
  policyOverrides.value = {
    ...policyOverrides.value,
    [columnPolicyKey(item.sectionId, item.columnName)]: policy,
  };
}

const exportBundle = computed(() => {
  if (!props.session) return null;
  return buildAgentExportBundle(props.session, {
    visibleColumnsOnly: visibleColumnsOnly.value,
    maxRowsPerSection: maxRowsPerSection.value,
    scope: exportScope.value,
    linkedRowsMap: props.linkedRowsMap,
    policyOverrides: policyOverrides.value,
    maskRecordIds: maskRecordIds.value,
    includeRecordTypes: includeRecordTypes.value,
  });
});

const previewText = computed(() => {
  if (!exportBundle.value) return "";
  return exportFormat.value === "json" ? formatAgentBundleJson(exportBundle.value) : formatAgentBundleMarkdown(exportBundle.value);
});

const estimatedTokenCount = computed(() => estimateTokens(previewText.value));

async function handleCopy() {
  if (!previewText.value) return;
  await copyToClipboard(previewText.value);
  copied.value = true;
  toast(`Copied masked ${exportFormat.value.toUpperCase()} (~${estimatedTokenCount.value} tokens)`);
  setTimeout(() => {
    copied.value = false;
  }, 1800);
}

function handleDownload() {
  if (!previewText.value || !props.session) return;
  const ext = exportFormat.value === "json" ? "json" : "md";
  const mime = exportFormat.value === "json" ? "application/json;charset=utf-8" : "text/markdown;charset=utf-8";
  const blob = new Blob([previewText.value], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `dbx-masked-context.${ext}`;
  a.click();
  URL.revokeObjectURL(url);
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-w-5xl max-h-[88vh] flex flex-col gap-3">
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2 text-base">
          <ShieldCheck class="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
          Copy Masked Context for Agent
        </DialogTitle>
        <DialogDescription class="text-xs"> All PII masking runs locally before copy/export. Identical sensitive values share deterministic placeholders (e.g. <code>EMAIL_001</code>) to preserve cross-table relationships. </DialogDescription>
      </DialogHeader>

      <!-- Controls -->
      <div class="flex flex-wrap items-center gap-3 rounded-md border bg-muted/35 px-3 py-2 text-xs">
        <div class="flex items-center gap-1 rounded border bg-background p-0.5">
          <button type="button" class="rounded px-2 py-0.5 font-medium transition-colors" :class="exportFormat === 'markdown' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted'" @click="exportFormat = 'markdown'">Markdown</button>
          <button type="button" class="rounded px-2 py-0.5 font-medium transition-colors" :class="exportFormat === 'json' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted'" @click="exportFormat = 'json'">JSON</button>
        </div>

        <label v-if="hasLinkedAnchor" class="flex items-center gap-1.5">
          <span class="text-muted-foreground">Scope</span>
          <select v-model="exportScope" class="h-6 rounded border bg-background px-1.5 text-xs">
            <option value="current-page">Current page</option>
            <option value="linked-only">Linked rows only</option>
          </select>
        </label>

        <label class="flex items-center gap-1.5">
          <span class="text-muted-foreground">Rows/table</span>
          <select v-model.number="maxRowsPerSection" class="h-6 rounded border bg-background px-1.5 text-xs">
            <option :value="10">10</option>
            <option :value="20">20</option>
            <option :value="50">50</option>
            <option :value="100">100</option>
            <option :value="0">All</option>
          </select>
        </label>

        <label class="flex items-center gap-1.5 cursor-pointer select-none">
          <Switch v-model="visibleColumnsOnly" />
          <span>Visible cols only</span>
        </label>

        <label class="flex items-center gap-1.5 cursor-pointer select-none">
          <Switch v-model="maskRecordIds" />
          <span>Mask Record IDs</span>
        </label>

        <label class="flex items-center gap-1.5 cursor-pointer select-none">
          <Switch v-model="includeRecordTypes" />
          <span>Include RecordTypes</span>
        </label>

        <span class="ml-auto font-mono text-[11px] text-muted-foreground tabular-nums">~{{ estimatedTokenCount.toLocaleString() }} tokens</span>
      </div>

      <!-- Body: PII rules + Live preview -->
      <div class="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden md:grid-cols-[310px_1fr]">
        <div class="flex min-h-0 flex-col rounded-md border bg-background">
          <div class="flex items-center justify-between border-b bg-muted/40 px-2.5 py-1.5 text-[11px] font-medium">
            <span>Detected PII Fields ({{ detectedColumns.length }})</span>
          </div>
          <div class="min-h-0 flex-1 overflow-y-auto p-2 space-y-1.5 text-xs">
            <div v-if="detectedColumns.length === 0" class="p-2 text-[11px] text-muted-foreground">No obvious PII columns detected. Inline email/phone/token patterns are still redacted automatically.</div>
            <div v-for="item in detectedColumns" :key="`${item.sectionId}-${item.colIndex}`" class="flex items-center justify-between gap-2 rounded border px-2 py-1.5">
              <div class="min-w-0">
                <div class="flex items-center gap-1.5">
                  <span class="truncate font-mono text-[11px] font-medium" :title="item.reason">{{ item.columnName }}</span>
                  <span class="rounded bg-amber-500/15 px-1 py-0.2 text-[9px] font-semibold uppercase text-amber-700 dark:text-amber-300">{{ item.category }}</span>
                </div>
                <div class="truncate text-[10px] text-muted-foreground">{{ item.sectionTitle }}</div>
              </div>
              <select :value="getEffectivePolicy(item)" class="h-6 shrink-0 rounded border bg-background px-1 text-[11px]" @change="setPolicy(item, ($event.target as HTMLSelectElement).value as MaskPolicy)">
                <option value="pseudonym">Pseudonym</option>
                <option value="partial">Partial</option>
                <option value="redact">Redact</option>
                <option value="keep">Keep</option>
              </select>
            </div>
          </div>
        </div>

        <div class="flex min-h-0 flex-col rounded-md border bg-background">
          <div class="flex items-center justify-between border-b bg-muted/40 px-2.5 py-1.5 text-[11px] font-medium">
            <span>Masked Preview ({{ exportFormat.toUpperCase() }})</span>
            <span class="text-[10px] text-muted-foreground">{{ exportBundle?.sections.length ?? 0 }} table(s)</span>
          </div>
          <pre class="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre">{{ previewText }}</pre>
        </div>
      </div>

      <DialogFooter class="flex items-center justify-between gap-2">
        <Button variant="outline" size="sm" class="gap-1.5" @click="handleDownload">
          <Download class="h-3.5 w-3.5" />
          Download .{{ exportFormat === "json" ? "json" : "md" }}
        </Button>
        <div class="flex items-center gap-2">
          <Button variant="ghost" size="sm" @click="open = false">Close</Button>
          <Button size="sm" class="gap-1.5" @click="handleCopy">
            <Check v-if="copied" class="h-3.5 w-3.5" />
            <Copy v-else class="h-3.5 w-3.5" />
            {{ copied ? "Copied" : `Copy ${exportFormat.toUpperCase()}` }}
          </Button>
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
