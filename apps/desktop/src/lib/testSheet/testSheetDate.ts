import { displayCellValue, type CellValue } from "@/lib/dataGrid/cellValue";

export interface DateTimeDelta {
  years?: number;
  months?: number;
  days?: number;
  hours?: number;
  minutes?: number;
  seconds?: number;
}

export interface ParsedDateTime {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number;
  minute: number;
  second: number;
  hasTime: boolean;
  hasSeconds: boolean;
  dateSep: "-" | "/";
  timeSep: " " | "T";
  fraction: string; // e.g. ".123" or ""
  tzSuffix: string; // e.g. "Z", "+08:00", or ""
}

const DATE_ONLY_RE = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})$/;
const DATE_TIME_RE = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})([ T])(\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?(\s?(?:Z|UTC|GMT|[+-]\d{2}(?::?\d{2})?))?$/i;

export function isDateLikeColumnType(typeName?: string, typeLabel?: string): boolean {
  for (const raw of [typeName, typeLabel]) {
    if (!raw) continue;
    const base = raw.trim().toLowerCase().split("(")[0]?.trim() ?? "";
    if (base === "date" || base === "datetime" || base === "datetime2" || base === "smalldatetime" || base === "timestamp" || base === "timestamptz" || base === "timestamp with time zone" || base === "timestamp without time zone" || base === "datetimeoffset") {
      return true;
    }
  }
  return false;
}

export function daysInMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

export function parseDateTimeString(raw: CellValue): ParsedDateTime | null {
  if (raw === null || raw === undefined || typeof raw === "boolean") return null;
  const text = (typeof raw === "string" ? raw : displayCellValue(raw)).trim();
  if (!text) return null;

  const dateMatch = DATE_ONLY_RE.exec(text);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const sep = dateMatch[2] === "/" ? "/" : "-";
    const month = Number(dateMatch[3]);
    const day = Number(dateMatch[4]);
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
    return {
      year,
      month,
      day,
      hour: 0,
      minute: 0,
      second: 0,
      hasTime: false,
      hasSeconds: false,
      dateSep: sep,
      timeSep: " ",
      fraction: "",
      tzSuffix: "",
    };
  }

  const dtMatch = DATE_TIME_RE.exec(text);
  if (!dtMatch) return null;

  const year = Number(dtMatch[1]);
  const dateSep = dtMatch[2] === "/" ? "/" : "-";
  const month = Number(dtMatch[3]);
  const day = Number(dtMatch[4]);
  const timeSep = dtMatch[5] === "T" ? "T" : " ";
  const hour = Number(dtMatch[6]);
  const minute = Number(dtMatch[7]);
  const hasSeconds = dtMatch[8] !== undefined;
  const second = hasSeconds ? Number(dtMatch[8]) : 0;
  const fraction = dtMatch[9] ?? "";
  const tzSuffix = dtMatch[10] ?? "";

  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    hasTime: true,
    hasSeconds,
    dateSep,
    timeSep,
    fraction,
    tzSuffix,
  };
}

export function formatParsedDateTime(p: ParsedDateTime): string {
  const datePart = `${pad4(p.year)}${p.dateSep}${pad2(p.month)}${p.dateSep}${pad2(p.day)}`;
  if (!p.hasTime) return datePart;
  const timePart = p.hasSeconds ? `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}${p.fraction}` : `${pad2(p.hour)}:${pad2(p.minute)}`;
  return `${datePart}${p.timeSep}${timePart}${p.tzSuffix}`;
}

export function shiftParsedDateTime(parsed: ParsedDateTime, delta: DateTimeDelta): string {
  const totalMonthsDelta = (delta.years ?? 0) * 12 + (delta.months ?? 0);

  let year = parsed.year;
  let month = parsed.month;
  let day = parsed.day;

  if (totalMonthsDelta !== 0) {
    const zeroBasedMonth = year * 12 + (month - 1) + totalMonthsDelta;
    year = Math.floor(zeroBasedMonth / 12);
    month = (((zeroBasedMonth % 12) + 12) % 12) + 1;
    const maxDay = daysInMonth(year, month);
    if (day > maxDay) day = maxDay;
  }

  const hasSubDayDelta = Boolean((delta.hours ?? 0) || (delta.minutes ?? 0) || (delta.seconds ?? 0));
  const ms = Date.UTC(year, month - 1, day, parsed.hour, parsed.minute, parsed.second) + (delta.days ?? 0) * 86_400_000 + (delta.hours ?? 0) * 3_600_000 + (delta.minutes ?? 0) * 60_000 + (delta.seconds ?? 0) * 1_000;

  const shifted = new Date(ms);
  const nextHasTime = parsed.hasTime || hasSubDayDelta;
  const nextHasSeconds = parsed.hasSeconds || Boolean(delta.seconds);

  return formatParsedDateTime({
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    hasTime: nextHasTime,
    hasSeconds: nextHasSeconds,
    dateSep: parsed.dateSep,
    timeSep: parsed.timeSep,
    fraction: parsed.fraction,
    tzSuffix: parsed.tzSuffix,
  });
}

export function applyDateDeltaToCell(value: CellValue, delta: DateTimeDelta): string | undefined {
  const parsed = parseDateTimeString(value);
  if (!parsed) return undefined;
  return shiftParsedDateTime(parsed, delta);
}

export function formatCurrentLocalDateTime(includeTime = true): string {
  const now = new Date();
  const datePart = `${pad4(now.getFullYear())}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  if (!includeTime) return datePart;
  return `${datePart} ${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
}
