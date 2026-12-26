import type { CellValue } from "@/lib/dataGrid/cellValue";

export type TestSheetStatusIconKind = "pending" | "active" | "success" | "warning" | "error" | "neutral";

export interface TestSheetStatusIconMeta {
  kind: TestSheetStatusIconKind;
  colorClass: string;
}

const ERROR_RE = /キャンセル|受けない|拒否|失敗|エラー|無効|削除|取消|拒绝|失败|错误|无效|删除|cancel|reject|declin|fail|error|invalid|deleted|disabled|abort/i;
const WARNING_RE = /保留|一時停止|期限切|遅延|警告|暂停|过期|延迟|retry|hold|pause|paused|warn|warning|expir|delay|partial/i;
const SUCCESS_RE = /完了|確定|受け付ける|受託|承認|有効|済|完成|成功|已确认|已接受|启用|有效|done|complet|success|approv|accept|confirm|enabled|verified|\bok\b/i;
const ACTIVE_RE = /処理中|配車中|配送中|走行中|進行中|受付中|运行中|处理中|进行中|配送中|派车中|processing|running|in[_ -]?progress|assigned|dispatch|sending|active|working/i;
const PENDING_RE = /未処理|未受付|待機|未着手|待处理|待接单|待派单|等待|未开始|草稿|pending|init|initial|wait|waiting|draft|queued|todo|\bnew\b/i;

export function isStatusLikeColumn(colName: string, hasCodeMap: boolean): boolean {
  if (/(?:^|_)(?:status|state)$/i.test(colName)) return true;
  return hasCodeMap && /(?:status|state|result|flg|flag|type)$/i.test(colName);
}

/**
 * Classifies a STATUS/FLG cell value into a semantic icon category by checking
 * its comment-mapped label first (supports JP/CN/EN), falling back to raw text.
 */
export function resolveStatusIconMeta(value: CellValue, codeMap?: ReadonlyMap<string, string>): TestSheetStatusIconMeta | null {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  const meaning = codeMap?.get(raw) ?? "";
  const candidate = meaning || raw;

  if (ERROR_RE.test(candidate)) {
    return { kind: "error", colorClass: "text-rose-600 dark:text-rose-400" };
  }
  if (WARNING_RE.test(candidate)) {
    return { kind: "warning", colorClass: "text-amber-600 dark:text-amber-400" };
  }
  if (SUCCESS_RE.test(candidate)) {
    return { kind: "success", colorClass: "text-emerald-600 dark:text-emerald-400" };
  }
  if (ACTIVE_RE.test(candidate)) {
    return { kind: "active", colorClass: "text-sky-600 dark:text-sky-400" };
  }
  if (PENDING_RE.test(candidate)) {
    return { kind: "pending", colorClass: "text-slate-500 dark:text-slate-400" };
  }
  return meaning ? { kind: "neutral", colorClass: "text-muted-foreground" } : null;
}
