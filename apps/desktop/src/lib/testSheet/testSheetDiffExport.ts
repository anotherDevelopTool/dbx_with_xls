import type { CellValue } from "@/lib/dataGrid/cellValue";
import { formatCodeCellDisplay, parseCodeCommentMap } from "@/lib/testSheet/testSheetCodeComment";
import type { TestSheetSection, TestSheetSession } from "@/types/testSheet";

function formatEvidenceCell(value: CellValue | undefined, codeMap?: ReadonlyMap<string, string>): string {
  if (value === null || value === undefined) return "NULL";
  if (codeMap && codeMap.size > 0) {
    return formatCodeCellDisplay(value, codeMap);
  }
  return String(value);
}

function escapeMd(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function buildCodeMapByColumnName(section: TestSheetSection, enabled: boolean): Map<string, Map<string, string>> {
  const result = new Map<string, Map<string, string>>();
  if (!enabled || !section.columnComments) return result;
  section.columns.forEach((col, idx) => {
    const map = parseCodeCommentMap(section.columnComments?.[idx]);
    if (map.size > 0) result.set(col, map);
  });
  return result;
}

function collectRelevantColumns(section: TestSheetSection): string[] {
  const diff = section.diff;
  if (!diff) return [];
  const colSet = new Set<string>();
  for (const keyCol of diff.keyColumns) {
    if (diff.latestColumns.includes(keyCol)) colSet.add(keyCol);
  }
  for (const row of diff.rows) {
    if (row.kind === "modified") {
      for (const colName of Object.keys(row.changes)) colSet.add(colName);
    } else if (row.kind === "added" || row.kind === "removed") {
      for (const colName of diff.latestColumns.slice(0, 8)) colSet.add(colName);
    }
  }
  if (colSet.size === 0) {
    return diff.latestColumns.slice(0, 8);
  }
  return diff.latestColumns.filter((c) => colSet.has(c));
}

export function buildDiffEvidenceMarkdown(session: TestSheetSession, options: { showCodeCommentLabels?: boolean } = {}): string {
  const showCodes = options.showCodeCommentLabels ?? true;
  const lines: string[] = [];
  lines.push(`# DB Diff Evidence — ${session.sourceTitle}`);
  lines.push("");
  lines.push(`- **Database**: \`${session.database}\``);
  lines.push(`- **Captured At**: ${new Date(session.lastDiffAt ?? Date.now()).toLocaleString()}`);
  lines.push("");

  let totalChanges = 0;
  for (const section of session.sections) {
    const diff = section.diff;
    if (!diff) continue;
    const changedRows = diff.rows.filter((r) => r.kind !== "unchanged");
    totalChanges += changedRows.length;
    lines.push(`## ${section.title} (+${diff.addedCount} / ~${diff.modifiedCount} / -${diff.removedCount})`);
    lines.push("");
    if (changedRows.length === 0) {
      lines.push("_No differences detected._");
      lines.push("");
      continue;
    }

    const cols = collectRelevantColumns(section);
    const codeMaps = buildCodeMapByColumnName(section, showCodes);
    const headers = ["Status", ...cols.map((c) => escapeMd(c))];
    lines.push(`| ${headers.join(" | ")} |`);
    lines.push(`| ${headers.map(() => "---").join(" | ")} |`);

    for (const row of changedRows) {
      const statusLabel = row.kind === "added" ? "+ Added (DB)" : row.kind === "removed" ? "- Removed (DB)" : "~ Modified";
      const cells = cols.map((col) => {
        const map = codeMaps.get(col);
        const change = row.changes[col];
        if (row.kind === "modified" && change) {
          const before = formatEvidenceCell(change.oldValue, map);
          const after = formatEvidenceCell(change.newValue, map);
          return escapeMd(`~~${before}~~ → **${after}**`);
        }
        return escapeMd(formatEvidenceCell(row.values[col], map));
      });
      lines.push(`| ${statusLabel} | ${cells.join(" | ")} |`);
    }
    lines.push("");
  }

  if (totalChanges === 0) {
    lines.push("> All compared tables are identical to the latest database state.");
  }

  return lines.join("\n");
}

export function buildDiffEvidenceHtml(session: TestSheetSession, options: { showCodeCommentLabels?: boolean } = {}): string {
  const showCodes = options.showCodeCommentLabels ?? true;
  const bodyParts: string[] = [];
  bodyParts.push(`<h1>DB Diff Evidence — ${escapeHtml(session.sourceTitle)}</h1>`);
  bodyParts.push(`<p class="meta">Database: <code>${escapeHtml(session.database)}</code> · Captured: ${escapeHtml(new Date(session.lastDiffAt ?? Date.now()).toLocaleString())}</p>`);

  for (const section of session.sections) {
    const diff = section.diff;
    if (!diff) continue;
    const changedRows = diff.rows.filter((r) => r.kind !== "unchanged");
    bodyParts.push(`<h2>${escapeHtml(section.title)} <span class="badge add">+${diff.addedCount}</span> <span class="badge mod">~${diff.modifiedCount}</span> <span class="badge del">-${diff.removedCount}</span></h2>`);
    if (changedRows.length === 0) {
      bodyParts.push(`<p class="empty">No differences detected.</p>`);
      continue;
    }

    const cols = collectRelevantColumns(section);
    const codeMaps = buildCodeMapByColumnName(section, showCodes);
    bodyParts.push("<table><thead><tr><th>Status</th>");
    for (const col of cols) {
      bodyParts.push(`<th>${escapeHtml(col)}</th>`);
    }
    bodyParts.push("</tr></thead><tbody>");

    for (const row of changedRows) {
      bodyParts.push(`<tr class="row-${row.kind}"><td class="status">${escapeHtml(row.kind.toUpperCase())}</td>`);
      for (const col of cols) {
        const map = codeMaps.get(col);
        const change = row.changes[col];
        if (row.kind === "modified" && change) {
          const before = escapeHtml(formatEvidenceCell(change.oldValue, map));
          const after = escapeHtml(formatEvidenceCell(change.newValue, map));
          bodyParts.push(`<td class="changed"><del>${before}</del> → <strong>${after}</strong></td>`);
        } else {
          bodyParts.push(`<td>${escapeHtml(formatEvidenceCell(row.values[col], map))}</td>`);
        }
      }
      bodyParts.push("</tr>");
    }
    bodyParts.push("</tbody></table>");
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>DB Diff Evidence - ${escapeHtml(session.sourceTitle)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 24px; color: #1e293b; background: #fff; }
  h1 { font-size: 20px; margin: 0 0 8px; }
  h2 { font-size: 15px; margin: 20px 0 8px; }
  .meta { font-size: 12px; color: #64748b; margin-bottom: 16px; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 11px; font-family: monospace; }
  .badge.add { background: #dcfce7; color: #166534; }
  .badge.mod { background: #fef3c7; color: #92400e; }
  .badge.del { background: #fee2e2; color: #991b1b; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; margin-bottom: 16px; }
  th, td { border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; font-family: ui-monospace, monospace; }
  th { background: #f8fafc; }
  tr.row-added { background: #f0fdf4; }
  tr.row-removed { background: #fef2f2; }
  tr.row-modified td.changed { background: #fffbeb; }
  del { color: #dc2626; opacity: 0.8; }
  strong { color: #15803d; }
  .empty { font-size: 12px; color: #94a3b8; font-style: italic; }
</style>
</head>
<body>
${bodyParts.join("\n")}
</body>
</html>`;
}
