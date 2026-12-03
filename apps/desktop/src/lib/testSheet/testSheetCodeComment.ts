import { displayCellValue, type CellValue } from "@/lib/dataGrid/cellValue";

const URL_PATTERN = /\b(?:https?|ftp):\/\/\S+/gi;
const VALID_CODE_PATTERN = /^-?[A-Za-z0-9_-]{1,24}$/;
const SINGLE_PAIR_CODE_PATTERN = /^(?:-?\d+|[A-Z0-9_-]{1,6})$/;
const HAS_LETTER_PATTERN = /\p{L}/u;

interface RawPair {
  code: string;
  meaning: string;
}

function cleanMeaning(raw: string): string {
  return raw
    .trim()
    .replace(/^[\s:：=＝\-–—>]+/, "")
    .replace(/[\s,，、;；|/.。]+$/, "")
    .trim();
}

function isValidCodeMeaning(code: string, meaning: string): boolean {
  if (!VALID_CODE_PATTERN.test(code)) return false;
  if (!meaning || meaning.length > 80) return false;
  if (!HAS_LETTER_PATTERN.test(meaning)) return false;
  return true;
}

function parseBracketedPairs(text: string): RawPair[] {
  const pairs: RawPair[] = [];
  const bracketPattern = /(?:^|[\s,，、;；|/])(['"`]?)(-?[A-Za-z0-9_-]{1,24})\1\s*(?:[(（]([^()（）]{1,80})[)）]|[[【]([^[\]【】]{1,80})[\]】])/g;
  for (const match of text.matchAll(bracketPattern)) {
    const code = match[2] ?? "";
    const inner = (match[3] ?? match[4] ?? "").trim();
    // Skip group headers such as "status(0:off, 1:on)" so inner pairs are parsed in Pass 2.
    if (!inner || /[:：=＝]/.test(inner)) continue;
    const meaning = cleanMeaning(inner);
    if (isValidCodeMeaning(code, meaning)) {
      pairs.push({ code, meaning });
    }
  }
  return pairs;
}

function parseSeparatedPairs(text: string): RawPair[] {
  const pairs: RawPair[] = [];
  const chunks = text.split(/[,，、;；|\n()（）[\]【】]+/);

  for (const chunk of chunks) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;

    // Split on "/" only when both sides look like separate entries, not inside meanings unless needed.
    const subChunks = trimmed.includes("/") ? trimmed.split("/") : [trimmed];
    for (const sub of subChunks) {
      const part = sub.trim();
      if (!part) continue;

      const markerPattern = /(?:^|\s)(['"`]?)(-?[A-Za-z0-9_-]{1,24})\1\s*(?:[:：=＝]|->|=>|\s+-\s+|(?<=\d)-)/g;
      const matches: Array<{ code: string; valueStart: number; matchStart: number }> = [];
      for (const m of part.matchAll(markerPattern)) {
        const code = m[2] ?? "";
        const full = m[0] ?? "";
        const matchStart = m.index ?? 0;
        const valueStart = matchStart + full.length;
        matches.push({ code, valueStart, matchStart });
      }

      for (let i = 0; i < matches.length; i += 1) {
        const current = matches[i]!;
        const next = matches[i + 1];
        const rawSlice = part.slice(current.valueStart, next ? next.matchStart : part.length);
        const meaning = cleanMeaning(rawSlice);
        if (isValidCodeMeaning(current.code, meaning)) {
          pairs.push({ code: current.code, meaning });
        }
      }
    }
  }

  return pairs;
}

/**
 * Extracts a `code -> meaning` lookup map from a database column comment.
 * Supports common formats like:
 * - `状态: 0:禁用, 1:启用`
 * - `ステータス（0：無効、1：有効）`
 * - `0=Pending, 1=Active`
 * - `0-未処理 1-処理中`
 * - `0(OFF) 1(ON)`
 */
export function parseCodeCommentMap(comment?: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!comment || !comment.trim()) return map;

  const sanitized = comment.replace(/\r\n/g, "\n").replace(URL_PATTERN, " ");
  const separated = parseSeparatedPairs(sanitized);
  const bracketed = parseBracketedPairs(sanitized);

  const combined = [...separated];
  for (const item of bracketed) {
    if (!combined.some((existing) => existing.code === item.code)) {
      combined.push(item);
    }
  }

  if (combined.length === 0) return map;
  if (combined.length === 1 && !SINGLE_PAIR_CODE_PATTERN.test(combined[0]!.code)) {
    return map;
  }

  for (const { code, meaning } of combined) {
    if (!map.has(code)) {
      map.set(code, meaning);
    }
  }
  return map;
}

/**
 * Formats a Test Sheet cell value for display, appending `：meaning` when the
 * column comment defines a meaning for that code value.
 */
export function formatCodeCellDisplay(value: CellValue, codeMap?: ReadonlyMap<string, string>): string {
  if (value === null || value === undefined) return "NULL";
  const base = typeof value === "object" ? JSON.stringify(value) : displayCellValue(value);
  if (!codeMap || codeMap.size === 0) return base;

  const exact = codeMap.get(base);
  if (exact) return `${base}：${exact}`;

  const lower = base.toLowerCase();
  for (const [code, meaning] of codeMap.entries()) {
    if (code.toLowerCase() === lower) {
      return `${base}：${meaning}`;
    }
  }

  return base;
}
