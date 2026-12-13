import type { CellValue } from "@/lib/dataGrid/cellValue";
import { formatCodeCellDisplay, parseCodeCommentMap } from "@/lib/testSheet/testSheetCodeComment";
import type { TestSheetSection } from "@/types/testSheet";

export type TestSheetTimelineColumnRole = "create" | "update" | "other";

export interface TestSheetTimelineColumnMeta {
  index: number;
  name: string;
  role: TestSheetTimelineColumnRole;
}

export interface TestSheetTimelineEvent {
  id: string;
  trackId: string;
  sectionId: string;
  tableName: string;
  rowIndex: number;
  isDraft: boolean;
  columnIndex: number;
  columnName: string;
  role: TestSheetTimelineColumnRole;
  timestampMs: number;
  formattedTime: string;
  pkLabel: string;
}

export interface TestSheetTimelineRowTrack {
  id: string;
  sectionId: string;
  tableName: string;
  rowIndex: number;
  isDraft: boolean;
  label: string;
  subLabel: string;
  events: TestSheetTimelineEvent[];
  minTs: number;
  maxTs: number;
  durationMs: number | null;
  lastEventId: string | null;
  statusLabel: string;
  linkValues: Record<string, string>;
}

export interface TestSheetTimelineTableGroup {
  sectionId: string;
  tableName: string;
  availableColumns: TestSheetTimelineColumnMeta[];
  activeColumnIndexes: number[];
  tracks: TestSheetTimelineRowTrack[];
}

export interface TestSheetTimelineModel {
  groups: TestSheetTimelineTableGroup[];
  allEvents: TestSheetTimelineEvent[];
  minTs: number;
  maxTs: number;
}

function sectionTableName(section: Pick<TestSheetSection, "title" | "editability">): string {
  const metaName = section.editability.tableMeta?.tableName?.trim();
  if (metaName) return metaName;
  const parts = section.title.split(".");
  return (parts[parts.length - 1] || section.title).trim();
}

function isTemporalType(typeStr: string | undefined): boolean {
  if (!typeStr) return false;
  return /\b(date|time|timestamp|datetime|year)\b/i.test(typeStr);
}

export function classifyTimelineColumnRole(colName: string): TestSheetTimelineColumnRole {
  const lower = colName.toLowerCase();
  if (/(updated|update|modified|modify|mtime|confirm|confirmed|accept|accepted)/.test(lower)) {
    return "update";
  }
  if (/(created|create|ctime|insert|inserted|receive|received|dispatch|send|sent)/.test(lower)) {
    return "create";
  }
  return "other";
}

export function parseTimelineTimestamp(value: CellValue): number | null {
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "object") {
    return null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    if (value >= 1_000_000_000 && value <= 9_999_999_999) return value * 1000;
    if (value >= 1_000_000_000_000 && value <= 9_999_999_999_999) return value;
    return null;
  }
  const str = String(value).trim();
  if (!str) return null;
  if (!/^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)?/.test(str)) {
    return null;
  }
  const normalized = str.replace(/\//g, "-").replace(" ", "T");
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

export function detectTimelineColumnMetas(section: Pick<TestSheetSection, "columns" | "columnTypes" | "columnTypeLabels" | "workingRows">): {
  availableColumns: TestSheetTimelineColumnMeta[];
  defaultActiveIndexes: number[];
} {
  const availableColumns: TestSheetTimelineColumnMeta[] = [];
  const defaultActiveIndexes: number[] = [];

  for (let i = 0; i < section.columns.length; i += 1) {
    const colName = section.columns[i] ?? "";
    const typeLabel = section.columnTypeLabels?.[i] || section.columnTypes?.[i];
    const hasTemporalType = isTemporalType(typeLabel);
    const looksTemporalName = /(_at|_time|_date|time|date)$/i.test(colName);
    const hasSampleTimestamp = section.workingRows.slice(0, 12).some((row) => parseTimelineTimestamp(row[i] ?? null) !== null);

    if (!hasTemporalType && !looksTemporalName && !hasSampleTimestamp) continue;
    const role = classifyTimelineColumnRole(colName);
    availableColumns.push({ index: i, name: colName, role });
    if (role === "create" || role === "update") {
      defaultActiveIndexes.push(i);
    }
  }

  // If no explicit create/update columns matched, activate the first up to 2 temporal columns.
  if (defaultActiveIndexes.length === 0 && availableColumns.length > 0) {
    for (const col of availableColumns.slice(0, 2)) {
      defaultActiveIndexes.push(col.index);
    }
  }

  return { availableColumns, defaultActiveIndexes };
}

export function formatShortTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatDurationCompact(ms: number): string {
  if (ms < 0) return "";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  const totalHour = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHour < 24) return remMin > 0 ? `${totalHour}h ${remMin}m` : `${totalHour}h`;
  const days = Math.floor(totalHour / 24);
  const remHour = totalHour % 24;
  return remHour > 0 ? `${days}d ${remHour}h` : `${days}d`;
}

export function formatElapsedDhms(diffMs: number): string {
  const sign = diffMs < 0 ? "-" : "";
  const totalSec = Math.floor(Math.abs(diffMs) / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return `${sign}${days}天：${hours}小时：${minutes}分：${seconds}秒`;
}

export interface TestSheetTimelineGap {
  id: string;
  fromTs: number;
  toTs: number;
  durationMs: number;
  durationLabel: string;
  startRatio: number;
  endRatio: number;
  midRatio: number;
}

export interface TestSheetTimelineTick {
  ts: number;
  ratio: number;
  label: string;
}

export interface TestSheetTimelineScale {
  minTs: number;
  maxTs: number;
  gaps: TestSheetTimelineGap[];
  ticks: TestSheetTimelineTick[];
  contextDateLabel: string | null;
  mapTsToRatio: (ts: number) => number;
  mapRatioToTs: (ratio: number) => number;
}

export function formatAdaptiveTick(ms: number, spanMs: number, includeDate: boolean): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const datePart = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const fullDatePart = `${d.getFullYear()}-${datePart}`;
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const hms = `${hm}:${pad(d.getSeconds())}`;

  if (spanMs <= 15 * 60_000) {
    return includeDate ? `${datePart} ${hms}` : hms;
  }
  if (spanMs <= 6 * 3600_000) {
    return includeDate ? `${datePart} ${hm}` : hm;
  }
  if (spanMs <= 48 * 3600_000 && d.getHours() !== 0) {
    return `${datePart} ${hm}`;
  }
  if (spanMs <= 180 * 86_400_000) {
    return datePart;
  }
  return fullDatePart;
}

function startOfDayMs(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

function endOfDayMs(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
}

const FIVE_DAYS_MS = 5 * 86_400_000;

function sameCalendarDay(aMs: number, bMs: number): boolean {
  const a = new Date(aMs);
  const b = new Date(bMs);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function snapTimestampMs(ts: number, spanMs: number, fineGrained: boolean): number {
  if (fineGrained) {
    return Math.round(ts / 1000) * 1000;
  }
  let step = 60_000; // 1 min default
  if (spanMs <= 5 * 60_000) step = 5_000; // 5s
  else if (spanMs <= 30 * 60_000) step = 30_000; // 30s
  else if (spanMs <= 6 * 3600_000) step = 60_000; // 1m
  else if (spanMs <= 48 * 3600_000) step = 5 * 60_000; // 5m
  else if (spanMs <= 30 * 86_400_000) step = 30 * 60_000; // 30m
  else step = 3600_000; // 1h
  return Math.round(ts / step) * step;
}

export function formatTimestampForCell(ms: number, originalValue?: CellValue): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const timeStr = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (typeof originalValue === "string") {
    const trimmed = originalValue.trim();
    if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(trimmed)) {
      return trimmed.includes("/") ? dateStr.replace(/-/g, "/") : dateStr;
    }
    const sep = trimmed.includes("T") ? "T" : " ";
    const base = `${trimmed.includes("/") ? dateStr.replace(/-/g, "/") : dateStr}${sep}${timeStr}`;
    return base;
  }
  return `${dateStr} ${timeStr}`;
}

export function buildAdaptiveTimeScale(events: readonly TestSheetTimelineEvent[]): TestSheetTimelineScale {
  if (events.length === 0) {
    return {
      minTs: 0,
      maxTs: 0,
      gaps: [],
      ticks: [],
      contextDateLabel: null,
      mapTsToRatio: () => 0.5,
      mapRatioToTs: () => Date.now(),
    };
  }

  const uniqueSorted = [...new Set(events.map((e) => e.timestampMs))].sort((a, b) => a - b);
  const minTs = uniqueSorted[0]!;
  const maxTs = uniqueSorted[uniqueSorted.length - 1]!;
  const totalSpan = maxTs - minTs;

  if (uniqueSorted.length === 1 || totalSpan <= 0) {
    // Provide a +/- 12 hour window around a single point so dragging/adjusting has room
    const halfWindow = 12 * 3600_000;
    return {
      minTs,
      maxTs,
      gaps: [],
      ticks: [{ ts: minTs, ratio: 0.5, label: formatAdaptiveTick(minTs, 0, true) }],
      contextDateLabel: formatShortTimestamp(minTs).slice(0, 10),
      mapTsToRatio: (ts) => Math.max(0, Math.min(1, 0.5 + (ts - minTs) / (halfWindow * 2))),
      mapRatioToTs: (ratio) => minTs + (ratio - 0.5) * halfWindow * 2,
    };
  }

  const allSameDay = sameCalendarDay(minTs, maxTs);
  const contextDateLabel = allSameDay ? formatShortTimestamp(minTs).slice(0, 10) : null;

  // Compress empty gaps ONLY when the gap exceeds 5 days (> 5 * 86_400_000 ms).
  const rawGaps: number[] = [];
  for (let i = 0; i < uniqueSorted.length - 1; i += 1) {
    rawGaps.push(uniqueSorted[i + 1]! - uniqueSorted[i]!);
  }

  interface Cluster {
    startTs: number;
    endTs: number;
    span: number;
    r0: number;
    r1: number;
  }

  const clusters: Cluster[] = [];
  let curStart = uniqueSorted[0]!;
  let curEnd = uniqueSorted[0]!;

  for (let i = 0; i < rawGaps.length; i += 1) {
    const gap = rawGaps[i]!;
    const nextTs = uniqueSorted[i + 1]!;
    const isCompressible = gap > FIVE_DAYS_MS;

    if (isCompressible) {
      clusters.push({ startTs: curStart, endTs: curEnd, span: curEnd - curStart, r0: 0, r1: 0 });
      curStart = nextTs;
      curEnd = nextTs;
    } else {
      curEnd = nextTs;
    }
  }
  clusters.push({ startTs: curStart, endTs: curEnd, span: curEnd - curStart, r0: 0, r1: 0 });

  // Align multi-day clusters to calendar day boundaries so ticks divide cleanly by day
  for (const c of clusters) {
    if (!sameCalendarDay(c.startTs, c.endTs)) {
      c.startTs = startOfDayMs(c.startTs);
      c.endTs = endOfDayMs(c.endTs) + 1;
      c.span = c.endTs - c.startTs;
    }
  }

  const gapCount = clusters.length - 1;
  const gapRatioEach = gapCount > 0 ? Math.min(0.07, 0.32 / gapCount) : 0;
  const totalGapRatio = gapCount * gapRatioEach;
  const availableForClusters = 1 - totalGapRatio;

  // Assign proportional widths with a readable floor for non-zero clusters
  const weights = clusters.map((c) => (c.span > 0 ? Math.max(c.span, totalSpan * 0.001) : 0));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const minClusterShare = clusters.length > 1 ? Math.min(0.16, availableForClusters / (clusters.length * 1.6)) : availableForClusters;

  const rawWidths = clusters.map((c, idx) => {
    if (c.span === 0 && clusters.length > 1) return Math.min(0.06, minClusterShare);
    if (totalWeight <= 0) return availableForClusters / clusters.length;
    return Math.max(minClusterShare, (weights[idx]! / totalWeight) * availableForClusters);
  });
  const widthSum = rawWidths.reduce((a, b) => a + b, 0) || 1;
  const clusterWidths = rawWidths.map((w) => (w / widthSum) * availableForClusters);

  let cursor = 0;
  const gaps: TestSheetTimelineGap[] = [];
  for (let i = 0; i < clusters.length; i += 1) {
    const c = clusters[i]!;
    const w = clusterWidths[i]!;
    c.r0 = cursor;
    c.r1 = cursor + w;
    cursor = c.r1;
    if (i < clusters.length - 1) {
      const nextC = clusters[i + 1]!;
      const gStart = cursor;
      const gEnd = cursor + gapRatioEach;
      const dur = nextC.startTs - c.endTs;
      gaps.push({
        id: `gap-${i}`,
        fromTs: c.endTs,
        toTs: nextC.startTs,
        durationMs: dur,
        durationLabel: formatDurationCompact(dur),
        startRatio: gStart,
        endRatio: gEnd,
        midRatio: (gStart + gEnd) / 2,
      });
      cursor = gEnd;
    }
  }

  const mapTsToRatio = (ts: number): number => {
    if (ts <= clusters[0]!.startTs) return clusters[0]!.r0;
    const last = clusters[clusters.length - 1]!;
    if (ts >= last.endTs) return last.r1;

    for (let i = 0; i < clusters.length; i += 1) {
      const c = clusters[i]!;
      if (ts >= c.startTs && ts <= c.endTs) {
        if (c.span <= 0) return (c.r0 + c.r1) / 2;
        return c.r0 + ((ts - c.startTs) / c.span) * (c.r1 - c.r0);
      }
      if (i < clusters.length - 1) {
        const nextC = clusters[i + 1]!;
        if (ts > c.endTs && ts < nextC.startTs) {
          const g = gaps[i]!;
          return g.startRatio + ((ts - c.endTs) / (nextC.startTs - c.endTs)) * (g.endRatio - g.startRatio);
        }
      }
    }
    return 0.5;
  };

  const mapRatioToTs = (ratio: number): number => {
    const clamped = Math.max(-0.15, Math.min(1.15, ratio));
    const first = clusters[0]!;
    const last = clusters[clusters.length - 1]!;
    if (clamped <= first.r0) {
      const refSpan = Math.max(first.span, 30 * 60_000);
      return first.startTs + ((clamped - first.r0) / Math.max(0.1, first.r1 - first.r0)) * refSpan;
    }
    if (clamped >= last.r1) {
      const refSpan = Math.max(last.span, 30 * 60_000);
      return last.endTs + ((clamped - last.r1) / Math.max(0.1, last.r1 - last.r0)) * refSpan;
    }
    for (let i = 0; i < clusters.length; i += 1) {
      const c = clusters[i]!;
      if (clamped >= c.r0 && clamped <= c.r1) {
        if (c.span <= 0) return c.startTs;
        return c.startTs + ((clamped - c.r0) / (c.r1 - c.r0)) * c.span;
      }
      if (i < clusters.length - 1) {
        const g = gaps[i]!;
        if (clamped > g.startRatio && clamped < g.endRatio) {
          return g.fromTs + ((clamped - g.startRatio) / (g.endRatio - g.startRatio)) * g.durationMs;
        }
      }
    }
    return minTs;
  };

  // Generate day-aligned ticks for multi-day clusters, or adaptive sub-day ticks within a single day
  const ticks: TestSheetTimelineTick[] = [];
  for (const c of clusters) {
    const widthFrac = c.r1 - c.r0;
    const includeDate = !allSameDay;
    if (c.span <= 0) {
      ticks.push({
        ts: c.startTs,
        ratio: (c.r0 + c.r1) / 2,
        label: formatAdaptiveTick(c.startTs, 0, true),
      });
      continue;
    }
    if (!sameCalendarDay(c.startTs, c.endTs - 1)) {
      const totalDays = Math.max(1, Math.round(c.span / 86_400_000));
      const maxTicks = widthFrac >= 0.55 ? 6 : 3;
      const dayStep = Math.max(1, Math.ceil(totalDays / maxTicks));
      for (let d = 0; d <= totalDays; d += dayStep) {
        const ts = Math.min(c.endTs, c.startTs + d * 86_400_000);
        ticks.push({
          ts,
          ratio: mapTsToRatio(ts),
          label: formatAdaptiveTick(ts, c.span, true),
        });
      }
      if (totalDays % dayStep !== 0) {
        ticks.push({
          ts: c.endTs,
          ratio: mapTsToRatio(c.endTs),
          label: formatAdaptiveTick(c.endTs - 1, c.span, true),
        });
      }
      continue;
    }
    const tickSteps = widthFrac >= 0.55 ? 4 : widthFrac >= 0.25 ? 2 : 1;
    for (let s = 0; s <= tickSteps; s += 1) {
      const ts = c.startTs + (c.span * s) / tickSteps;
      ticks.push({
        ts,
        ratio: mapTsToRatio(ts),
        label: formatAdaptiveTick(ts, c.span, includeDate),
      });
    }
  }

  return {
    minTs,
    maxTs,
    gaps,
    ticks,
    contextDateLabel,
    mapTsToRatio,
    mapRatioToTs,
  };
}

export function buildTestSheetTimelineModel(sections: readonly TestSheetSection[], activeColumnOverrides: Record<string, number[]> = {}): TestSheetTimelineModel {
  const groups: TestSheetTimelineTableGroup[] = [];
  const allEvents: TestSheetTimelineEvent[] = [];
  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = Number.NEGATIVE_INFINITY;

  for (const sec of sections) {
    const { availableColumns, defaultActiveIndexes } = detectTimelineColumnMetas(sec);
    const activeColumnIndexes = activeColumnOverrides[sec.id] ?? defaultActiveIndexes;
    const activeMetaMap = new Map<number, TestSheetTimelineColumnMeta>();
    for (const meta of availableColumns) {
      if (activeColumnIndexes.includes(meta.index)) {
        activeMetaMap.set(meta.index, meta);
      }
    }

    const tableName = sectionTableName(sec);
    const pkCols = sec.editability.tableMeta?.primaryKeys ?? [];
    const pkColIndexes = pkCols.map((pk) => sec.columns.findIndex((c) => c.toLowerCase() === pk.toLowerCase())).filter((idx) => idx >= 0);

    // Pick up to 2 extra descriptive non-PK, non-temporal columns (e.g. driver_id, status) for track label
    const temporalSet = new Set(availableColumns.map((c) => c.index));
    const pkSet = new Set(pkColIndexes);
    const statusColumns: Array<{ index: number; name: string; codeMap: Map<string, string> }> = [];
    for (let c = 0; c < sec.columns.length; c += 1) {
      const colName = sec.columns[c] ?? "";
      if (/status/i.test(colName)) {
        statusColumns.push({
          index: c,
          name: colName,
          codeMap: parseCodeCommentMap(sec.columnComments?.[c]),
        });
      }
    }

    const descriptorColIndexes: number[] = [];
    for (let c = 0; c < sec.columns.length; c += 1) {
      if (pkSet.has(c) || temporalSet.has(c)) continue;
      const lower = (sec.columns[c] ?? "").toLowerCase();
      if (lower.endsWith("_id") || lower.includes("status") || lower.includes("name") || lower.includes("type") || lower.includes("flg")) {
        descriptorColIndexes.push(c);
        if (descriptorColIndexes.length >= 2) break;
      }
    }

    const deletedSet = new Set(sec.deletedRows);
    const tracks: TestSheetTimelineRowTrack[] = [];

    const processRow = (rowIndex: number, rawRow: readonly CellValue[], isDraft: boolean) => {
      const dirty = !isDraft ? sec.dirtyRows[rowIndex] : undefined;
      const getVal = (colIdx: number): CellValue => (dirty && colIdx in dirty ? (dirty[colIdx] ?? null) : (rawRow[colIdx] ?? null));

      const pkParts = (pkColIndexes.length > 0 ? pkColIndexes : [0]).map((idx) => {
        const val = getVal(idx);
        return val === null || val === undefined ? "NULL" : String(val);
      });
      const label = pkParts.join(" / ");

      const subParts: string[] = [];
      for (const idx of descriptorColIndexes) {
        const val = getVal(idx);
        if (val !== null && val !== undefined && String(val).trim() !== "") {
          subParts.push(`${sec.columns[idx]}=${String(val)}`);
        }
      }
      const subLabel = subParts.join(" · ");

      const linkValues: Record<string, string> = {};
      for (let c = 0; c < sec.columns.length; c += 1) {
        const colName = sec.columns[c]?.toLowerCase() ?? "";
        if (!colName.endsWith("_id") && colName !== "id" && !pkSet.has(c)) continue;
        const val = getVal(c);
        if (val !== null && val !== undefined && String(val).trim() !== "") {
          linkValues[colName] = String(val).trim();
        }
      }

      const trackId = `${sec.id}:${isDraft ? "new" : "row"}:${rowIndex}`;
      const rowEvents: TestSheetTimelineEvent[] = [];
      let rowMinTs = Number.POSITIVE_INFINITY;
      let rowMaxTs = Number.NEGATIVE_INFINITY;

      for (const [colIdx, meta] of activeMetaMap.entries()) {
        const ts = parseTimelineTimestamp(getVal(colIdx));
        if (ts === null) continue;
        if (ts < rowMinTs) rowMinTs = ts;
        if (ts > rowMaxTs) rowMaxTs = ts;
        if (ts < minTs) minTs = ts;
        if (ts > maxTs) maxTs = ts;

        const ev: TestSheetTimelineEvent = {
          id: `${trackId}:${colIdx}`,
          trackId,
          sectionId: sec.id,
          tableName,
          rowIndex,
          isDraft,
          columnIndex: colIdx,
          columnName: meta.name,
          role: meta.role,
          timestampMs: ts,
          formattedTime: formatShortTimestamp(ts),
          pkLabel: label,
        };
        rowEvents.push(ev);
        allEvents.push(ev);
      }

      if (rowEvents.length === 0) return;
      rowEvents.sort((a, b) => a.timestampMs - b.timestampMs);
      const lastEventId = rowEvents[rowEvents.length - 1]?.id ?? null;

      const statusParts: string[] = [];
      for (const st of statusColumns) {
        const val = getVal(st.index);
        if (val === null || val === undefined || String(val).trim() === "") continue;
        statusParts.push(formatCodeCellDisplay(val, st.codeMap));
      }
      const statusLabel = statusParts.join(" · ");

      tracks.push({
        id: trackId,
        sectionId: sec.id,
        tableName,
        rowIndex,
        isDraft,
        label,
        subLabel,
        events: rowEvents,
        minTs: rowMinTs,
        maxTs: rowMaxTs,
        durationMs: rowMaxTs > rowMinTs ? rowMaxTs - rowMinTs : null,
        lastEventId,
        statusLabel,
        linkValues,
      });
    };

    for (let r = 0; r < sec.workingRows.length; r += 1) {
      if (deletedSet.has(r)) continue;
      processRow(r, sec.workingRows[r] ?? [], false);
    }
    for (let n = 0; n < sec.newRows.length; n += 1) {
      processRow(n, sec.newRows[n] ?? [], true);
    }

    // Sort tracks chronologically by earliest timestamp
    tracks.sort((a, b) => a.minTs - b.minTs);

    groups.push({
      sectionId: sec.id,
      tableName,
      availableColumns,
      activeColumnIndexes,
      tracks,
    });
  }

  allEvents.sort((a, b) => a.timestampMs - b.timestampMs);
  if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) {
    minTs = 0;
    maxTs = 0;
  }

  return { groups, allEvents, minTs, maxTs };
}
