import type { CellValue } from "@/lib/dataGrid/cellValue";
import { parseCodeCommentMap } from "@/lib/testSheet/testSheetCodeComment";

export type TestSheetSmartFillMode = "mask-phone" | "mask-name" | "mask-email" | "mask-address" | "fake-phone" | "fake-name" | "fake-email" | "code-enum-seq" | "code-enum-random";

const SAMPLE_NAMES = ["山田太郎", "佐藤花子", "鈴木一郎", "高橋美咲", "田中健太", "伊藤さくら", "渡辺翔太", "小林優子", "加藤大輔", "吉田真由"];

export function maskPhoneValue(value: CellValue): string {
  const raw = value === null || value === undefined ? "" : String(value).trim();
  if (!raw) return "090-****-0000";
  const digits = raw.replace(/\D/g, "");
  if (digits.length >= 10) {
    return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
  }
  if (raw.length >= 5) {
    return `${raw.slice(0, 2)}***${raw.slice(-2)}`;
  }
  return "****";
}

export function maskNameValue(value: CellValue): string {
  const raw = value === null || value === undefined ? "" : String(value).trim();
  if (!raw) return "***";
  if (raw.length === 1) return "*";
  if (raw.length === 2) return `${raw[0]}*`;
  return `${raw[0]}${"*".repeat(Math.min(4, raw.length - 1))}`;
}

export function maskEmailValue(value: CellValue): string {
  const raw = value === null || value === undefined ? "" : String(value).trim();
  const at = raw.indexOf("@");
  if (at <= 0) return "user***@example.com";
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1);
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}***@${domain}`;
}

export function maskAddressValue(value: CellValue): string {
  const raw = value === null || value === undefined ? "" : String(value).trim();
  if (!raw) return "***";
  if (raw.length <= 4) return `${raw.slice(0, 1)}***`;
  return `${raw.slice(0, Math.min(6, Math.ceil(raw.length / 2)))}****`;
}

export function generateSmartFillValue(options: { mode: TestSheetSmartFillMode; currentValue: CellValue; rowOffset: number; columnComment?: string; isNumericColumn?: boolean }): CellValue | undefined {
  const { mode, currentValue, rowOffset, columnComment, isNumericColumn } = options;
  switch (mode) {
    case "mask-phone":
      return maskPhoneValue(currentValue);
    case "mask-name":
      return maskNameValue(currentValue);
    case "mask-email":
      return maskEmailValue(currentValue);
    case "mask-address":
      return maskAddressValue(currentValue);
    case "fake-phone": {
      const suffix = String(1000 + ((rowOffset * 73 + 17) % 9000)).padStart(4, "0");
      return `090-0000-${suffix}`;
    }
    case "fake-name":
      return `${SAMPLE_NAMES[rowOffset % SAMPLE_NAMES.length]}${rowOffset >= SAMPLE_NAMES.length ? rowOffset + 1 : ""}`;
    case "fake-email":
      return `test_user_${rowOffset + 1}@example.test`;
    case "code-enum-seq":
    case "code-enum-random": {
      const codeMap = parseCodeCommentMap(columnComment);
      const codes = [...codeMap.keys()];
      if (codes.length === 0) return undefined;
      const picked = mode === "code-enum-seq" ? codes[rowOffset % codes.length]! : codes[Math.floor(Math.random() * codes.length)]!;
      if (isNumericColumn && /^-?\d+$/.test(picked)) {
        return Number(picked);
      }
      return picked;
    }
  }
}
