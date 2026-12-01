//! Elastic table-position and schema-header inference over a 2D worksheet grid.
//!
//! Inspired by `XlApp.cs` table scanning: tables may start at any row or column,
//! optional logical-name / type-label rows may be present or omitted, and columns
//! may be reordered or partially present.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::{ExcelComReadColumnHint, ExcelComReadExtraTable, ExcelComReadTableHint, ExcelComReadTableResult};

#[derive(Debug, Clone, Copy)]
struct ClaimedRegion {
    top: usize,
    bottom: usize,
    left: usize,
    right: usize,
}

impl ClaimedRegion {
    fn contains(&self, row: usize, col: usize) -> bool {
        row >= self.top && row <= self.bottom && col >= self.left && col <= self.right
    }
}

fn cell_trimmed_string(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::String(s) => s.trim().to_string(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        other => other.to_string(),
    }
}

fn is_empty_cell(val: &Value) -> bool {
    match val {
        Value::Null => true,
        Value::String(s) => s.trim().is_empty(),
        _ => false,
    }
}

fn table_name_candidates(hint: &ExcelComReadTableHint) -> Vec<String> {
    let mut out = Vec::new();
    let trimmed = hint.table_name.trim();
    if !trimmed.is_empty() {
        out.push(trimmed.to_ascii_lowercase());
        if let Some((_, short)) = trimmed.rsplit_once('.') {
            let short_lower = short.trim().to_ascii_lowercase();
            if !short_lower.is_empty() && !out.contains(&short_lower) {
                out.push(short_lower);
            }
        }
    }
    if let Some(title) = hint.title.as_deref() {
        let title_lower = title.trim().to_ascii_lowercase();
        if !title_lower.is_empty() && !out.contains(&title_lower) {
            out.push(title_lower);
        }
    }
    out
}

fn matches_table_name(cell_text: &str, hint: &ExcelComReadTableHint) -> bool {
    if cell_text.is_empty() || cell_text.len() > 128 {
        return false;
    }
    let lower = cell_text.to_ascii_lowercase();
    table_name_candidates(hint).iter().any(|cand| cand == &lower)
}

/// Score a candidate header row by counting how many distinct hint columns match.
/// Returns `(match_count, first_matched_col_in_row)`.
fn score_header_row(
    row: &[Value],
    columns: &[ExcelComReadColumnHint],
    preferred_start_col: Option<usize>,
) -> (usize, Option<usize>) {
    let col_names: HashSet<String> = columns.iter().map(|c| c.name.trim().to_ascii_lowercase()).collect();
    let mut matched = HashSet::new();
    let mut first_col: Option<usize> = None;

    let scan_from = preferred_start_col.unwrap_or(0).min(row.len());
    for (c, cell) in row.iter().enumerate().skip(scan_from) {
        let txt = cell_trimmed_string(cell).to_ascii_lowercase();
        if !txt.is_empty() && col_names.contains(&txt) {
            matched.insert(txt);
            if first_col.is_none() {
                first_col = Some(c);
            }
        }
    }

    // If preferred_start_col yielded nothing, fall back to scanning the whole row from col 0.
    if matched.is_empty() && scan_from > 0 {
        for (c, cell) in row.iter().enumerate() {
            let txt = cell_trimmed_string(cell).to_ascii_lowercase();
            if !txt.is_empty() && col_names.contains(&txt) {
                matched.insert(txt);
                if first_col.is_none() {
                    first_col = Some(c);
                }
            }
        }
    }

    (matched.len(), first_col)
}

fn looks_like_type_or_marker_row(row: &[Value], col_span: (usize, usize), columns: &[ExcelComReadColumnHint]) -> bool {
    let (left, right) = col_span;
    let mut non_empty = 0usize;
    let mut metadata_hits = 0usize;

    let known_types: HashSet<String> = columns
        .iter()
        .filter_map(|c| c.type_label.as_deref())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    for c in left..=right.min(row.len().saturating_sub(1)) {
        let txt = cell_trimmed_string(&row[c]).to_ascii_lowercase();
        if txt.is_empty() {
            continue;
        }
        non_empty += 1;

        if known_types.contains(&txt) || matches!(txt.as_str(), "*" | "pk" | "key" | "✓" | "√") {
            metadata_hits += 1;
            continue;
        }

        // Common SQL type patterns (e.g. varchar(64), int4, bigint, timestamp, numeric(10,2))
        let base_type = txt.split('(').next().unwrap_or("").trim();
        if matches!(
            base_type,
            "varchar"
                | "nvarchar"
                | "char"
                | "nchar"
                | "text"
                | "int"
                | "int2"
                | "int4"
                | "int8"
                | "integer"
                | "bigint"
                | "smallint"
                | "tinyint"
                | "numeric"
                | "decimal"
                | "float"
                | "double"
                | "real"
                | "bool"
                | "boolean"
                | "date"
                | "time"
                | "datetime"
                | "datetime2"
                | "timestamp"
                | "timestamptz"
                | "uuid"
                | "json"
                | "jsonb"
                | "bytea"
                | "blob"
                | "clob"
        ) {
            metadata_hits += 1;
        }
    }

    non_empty > 0 && metadata_hits * 2 >= non_empty
}

fn extract_table_at_header(
    grid: &[Vec<Value>],
    hint: &ExcelComReadTableHint,
    header_row_idx: usize,
    start_col_idx: usize,
    all_hints: &[ExcelComReadTableHint],
    row_offset_1based: usize,
    col_offset_1based: usize,
) -> Option<(ExcelComReadTableResult, ClaimedRegion)> {
    let header_row = grid.get(header_row_idx)?;
    let hint_col_index: HashMap<String, usize> =
        hint.columns.iter().enumerate().map(|(idx, col)| (col.name.trim().to_ascii_lowercase(), idx)).collect();

    // Walk right from `start_col_idx` until an empty cell (contiguous column headers).
    let mut excel_col_to_hint_col: Vec<(usize, usize)> = Vec::new();
    let mut matched_columns: Vec<String> = Vec::new();
    let mut end_col_idx = start_col_idx;

    for c in start_col_idx..header_row.len() {
        let cell_txt = cell_trimmed_string(&header_row[c]);
        if cell_txt.is_empty() {
            break;
        }
        end_col_idx = c;
        if let Some(&hint_idx) = hint_col_index.get(&cell_txt.to_ascii_lowercase()) {
            excel_col_to_hint_col.push((c, hint_idx));
            let col_name = hint.columns[hint_idx].name.clone();
            if !matched_columns.contains(&col_name) {
                matched_columns.push(col_name);
            }
        }
    }

    if excel_col_to_hint_col.is_empty() {
        return None;
    }

    // Skip up to 2 optional metadata rows (e.g. type_label row or PK marker row).
    let mut data_start_idx = header_row_idx + 1;
    for _ in 0..2 {
        if let Some(candidate_row) = grid.get(data_start_idx) {
            if looks_like_type_or_marker_row(candidate_row, (start_col_idx, end_col_idx), &hint.columns) {
                data_start_idx += 1;
                continue;
            }
        }
        break;
    }

    // Read contiguous data rows until an all-empty row or another table's banner.
    let mut rows: Vec<Vec<Value>> = Vec::new();
    let mut last_row_idx = data_start_idx.saturating_sub(1);

    for r in data_start_idx..grid.len() {
        let row = &grid[r];

        // Stop if this row starts another known table banner in the span.
        let hits_another_table = (start_col_idx..=end_col_idx.min(row.len().saturating_sub(1))).any(|c| {
            let txt = cell_trimmed_string(&row[c]);
            !txt.is_empty()
                && all_hints.iter().any(|other| other.section_id != hint.section_id && matches_table_name(&txt, other))
        });
        if hits_another_table {
            break;
        }

        let all_empty = (start_col_idx..=end_col_idx).all(|c| row.get(c).is_none_or(is_empty_cell));
        if all_empty {
            break;
        }

        let mut out_row = vec![Value::Null; hint.columns.len()];
        for &(excel_c, hint_c) in &excel_col_to_hint_col {
            if let Some(val) = row.get(excel_c) {
                out_row[hint_c] = val.clone();
            }
        }
        rows.push(out_row);
        last_row_idx = r;
    }

    let result = ExcelComReadTableResult {
        section_id: hint.section_id.clone(),
        table_name: hint.table_name.clone(),
        matched_columns,
        rows,
        header_row: header_row_idx + row_offset_1based,
        data_start_row: data_start_idx + row_offset_1based,
        data_col_offset: start_col_idx + col_offset_1based,
    };

    let claimed = ClaimedRegion {
        top: header_row_idx,
        bottom: last_row_idx.max(header_row_idx),
        left: start_col_idx,
        right: end_col_idx,
    };

    Some((result, claimed))
}

fn is_identifier_like(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() || t.len() > 64 {
        return false;
    }
    let mut chars = t.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '.' || ch == '-')
}

fn collect_contiguous_header_span(
    row: &[Value],
    start_col: usize,
    claimed: &[ClaimedRegion],
    r: usize,
) -> Vec<(usize, String)> {
    let mut cols = Vec::new();
    for c in start_col..row.len() {
        if claimed.iter().any(|reg| reg.contains(r, c)) {
            break;
        }
        let txt = cell_trimmed_string(&row[c]);
        if txt.is_empty() {
            break;
        }
        cols.push((c, txt));
    }
    cols
}

fn discover_extra_tables(
    grid: &[Vec<Value>],
    claimed: &mut Vec<ClaimedRegion>,
    hints: &[ExcelComReadTableHint],
    row_offset_1based: usize,
    col_offset_1based: usize,
) -> Vec<ExcelComReadExtraTable> {
    let mut extras = Vec::new();
    let is_claimed =
        |claimed: &[ClaimedRegion], r: usize, c: usize| -> bool { claimed.iter().any(|region| region.contains(r, c)) };

    let mut r = 0usize;
    while r < grid.len() {
        let mut c = 0usize;
        while c < grid[r].len() {
            if is_claimed(claimed, r, c) {
                c += 1;
                continue;
            }
            let txt = cell_trimmed_string(&grid[r][c]);
            if txt.is_empty() {
                c += 1;
                continue;
            }

            // Check if (r, c) is a table banner (1-2 non-empty cells in this row, identifier-like).
            let row_non_empty: Vec<usize> = grid[r]
                .iter()
                .enumerate()
                .skip(c)
                .filter(|(col_i, v)| !is_claimed(claimed, r, *col_i) && !is_empty_cell(v))
                .map(|(col_i, _)| col_i)
                .collect();

            let mut banner_table_name: Option<String> = None;
            let mut banner_title: Option<String> = None;
            let mut header_row_idx: Option<usize> = None;
            let mut header_start_col = c;

            if row_non_empty.len() <= 2 && is_identifier_like(&txt) {
                // Probe next 1..=3 rows for a contiguous multi-column header row starting at `c`.
                let probe_end = (r + 4).min(grid.len());
                for probe_r in (r + 1)..probe_end {
                    let span = collect_contiguous_header_span(&grid[probe_r], c, claimed, probe_r);
                    if span.len() >= 2 {
                        // If the next row also has >= span.len() identifier-like headers (comment row + physical name row),
                        // prefer the physical column name row.
                        let next_span = grid
                            .get(probe_r + 1)
                            .map(|nr| collect_contiguous_header_span(nr, c, claimed, probe_r + 1))
                            .unwrap_or_default();
                        if next_span.len() >= span.len()
                            && next_span.iter().all(|(_, name)| is_identifier_like(name))
                            && !looks_like_type_or_marker_row(&grid[probe_r + 1], (c, c + next_span.len() - 1), &[])
                        {
                            header_row_idx = Some(probe_r + 1);
                        } else {
                            header_row_idx = Some(probe_r);
                        }
                        banner_table_name = Some(txt.clone());
                        if row_non_empty.len() == 2 {
                            let title_txt = cell_trimmed_string(&grid[r][row_non_empty[1]]);
                            if !title_txt.is_empty() {
                                banner_title = Some(title_txt);
                            }
                        }
                        break;
                    }
                }
            }

            // Fallback: standalone header row of >= 2 identifier-like columns without a banner.
            if header_row_idx.is_none() {
                let span = collect_contiguous_header_span(&grid[r], c, claimed, r);
                if span.len() >= 2 && span.iter().all(|(_, name)| is_identifier_like(name)) {
                    header_row_idx = Some(r);
                    header_start_col = c;
                    banner_table_name = Some(format!("excel_table_{}", extras.len() + 1));
                }
            }

            let Some(hdr_r) = header_row_idx else {
                c += 1;
                continue;
            };

            let span = collect_contiguous_header_span(&grid[hdr_r], header_start_col, claimed, hdr_r);
            if span.len() < 2 {
                c += 1;
                continue;
            }
            let end_col = span.last().map(|(idx, _)| *idx).unwrap_or(header_start_col);
            let columns: Vec<String> = span.iter().map(|(_, name)| name.clone()).collect();

            // Skip optional type/marker row(s) below the header row.
            let mut data_start_idx = hdr_r + 1;
            let mut column_types: Vec<String> = Vec::new();
            for _ in 0..2 {
                if let Some(candidate_row) = grid.get(data_start_idx) {
                    if looks_like_type_or_marker_row(candidate_row, (header_start_col, end_col), &[]) {
                        if column_types.is_empty() {
                            column_types = (header_start_col..=end_col)
                                .map(|col_i| candidate_row.get(col_i).map(cell_trimmed_string).unwrap_or_default())
                                .collect();
                        }
                        data_start_idx += 1;
                        continue;
                    }
                }
                break;
            }

            let mut rows: Vec<Vec<Value>> = Vec::new();
            let mut last_row_idx = data_start_idx.saturating_sub(1);
            for data_r in data_start_idx..grid.len() {
                let row = &grid[data_r];
                if (header_start_col..=end_col).any(|col_i| is_claimed(claimed, data_r, col_i)) {
                    break;
                }
                let hits_known_table = (header_start_col..=end_col.min(row.len().saturating_sub(1))).any(|col_i| {
                    let cell_t = cell_trimmed_string(&row[col_i]);
                    !cell_t.is_empty() && hints.iter().any(|h| matches_table_name(&cell_t, h))
                });
                if hits_known_table {
                    break;
                }
                let all_empty = (header_start_col..=end_col).all(|col_i| row.get(col_i).is_none_or(is_empty_cell));
                if all_empty {
                    break;
                }
                let out_row: Vec<Value> =
                    (header_start_col..=end_col).map(|col_i| row.get(col_i).cloned().unwrap_or(Value::Null)).collect();
                rows.push(out_row);
                last_row_idx = data_r;
            }

            // Require at least 1 data row if there was no explicit table banner.
            if banner_title.is_none() && r == hdr_r && rows.is_empty() {
                c += 1;
                continue;
            }

            claimed.push(ClaimedRegion {
                top: r,
                bottom: last_row_idx.max(hdr_r),
                left: header_start_col,
                right: end_col,
            });

            extras.push(ExcelComReadExtraTable {
                table_name: banner_table_name.unwrap_or_else(|| format!("excel_table_{}", extras.len() + 1)),
                title: banner_title,
                columns,
                column_types,
                rows,
                header_row: hdr_r + row_offset_1based,
                data_start_row: data_start_idx + row_offset_1based,
                data_col_offset: header_start_col + col_offset_1based,
            });

            c = end_col + 1;
        }
        r += 1;
    }

    extras
}

/// Infer table positions and extract rows from a 2D worksheet grid.
///
/// `row_offset_1based` and `col_offset_1based` are the 1-based Excel coordinates of
/// `grid[0][0]` (typically `1, 1` when reading from `A1` to `UsedRange` end).
pub fn parse_tables_from_grid(
    grid: &[Vec<Value>],
    hints: &[ExcelComReadTableHint],
    row_offset_1based: usize,
    col_offset_1based: usize,
) -> (Vec<ExcelComReadTableResult>, Vec<ExcelComReadExtraTable>, Vec<String>) {
    let mut results: Vec<ExcelComReadTableResult> = Vec::new();
    let mut matched_section_ids: HashSet<String> = HashSet::new();
    let mut claimed: Vec<ClaimedRegion> = Vec::new();

    let is_claimed =
        |claimed: &[ClaimedRegion], r: usize, c: usize| -> bool { claimed.iter().any(|region| region.contains(r, c)) };

    // Pass 1: Locate tables by table-name banner, then probe 1..=5 rows below for column headers.
    for r in 0..grid.len() {
        for c in 0..grid[r].len() {
            if is_claimed(&claimed, r, c) {
                continue;
            }
            let txt = cell_trimmed_string(&grid[r][c]);
            if txt.is_empty() {
                continue;
            }

            let Some(hint) =
                hints.iter().find(|h| !matched_section_ids.contains(&h.section_id) && matches_table_name(&txt, h))
            else {
                continue;
            };

            let min_required = if hint.columns.len() <= 1 { 1 } else { 2.min(hint.columns.len()) };
            let probe_end = (r + 6).min(grid.len());
            let mut best_row: Option<(usize, usize, usize)> = None; // (row_idx, score, first_col)

            for probe_r in (r + 1)..probe_end {
                let (score, first_col) = score_header_row(&grid[probe_r], &hint.columns, Some(c));
                if score >= min_required {
                    if let Some(fc) = first_col {
                        // Prefer the later row if consecutive rows both score at least as high
                        // (handles logical-name rows that happen to echo physical column names).
                        let should_replace = match best_row {
                            None => true,
                            Some((prev_r, prev_score, _)) => {
                                score > prev_score || (probe_r == prev_r + 1 && score >= prev_score)
                            }
                        };
                        if should_replace {
                            best_row = Some((probe_r, score, fc));
                        }
                    }
                }
            }

            if let Some((hdr_r, _, start_c)) = best_row {
                if let Some((res, mut region)) =
                    extract_table_at_header(grid, hint, hdr_r, start_c, hints, row_offset_1based, col_offset_1based)
                {
                    region.top = r;
                    claimed.push(region);
                    matched_section_ids.insert(hint.section_id.clone());
                    results.push(res);
                }
            }
        }
    }

    // Pass 2: Fallback for tables without a table-name banner (just column headers + data).
    for hint in hints {
        if matched_section_ids.contains(&hint.section_id) || hint.columns.is_empty() {
            continue;
        }
        let min_required = if hint.columns.len() <= 2 { hint.columns.len() } else { (hint.columns.len() + 1) / 2 };

        let mut best_match: Option<(usize, usize, usize)> = None;
        for r in 0..grid.len() {
            if grid[r].iter().enumerate().all(|(c, _)| is_claimed(&claimed, r, c)) {
                continue;
            }
            let (score, first_col) = score_header_row(&grid[r], &hint.columns, None);
            if score >= min_required {
                if let Some(fc) = first_col {
                    if !is_claimed(&claimed, r, fc) && best_match.is_none_or(|(_, best_s, _)| score > best_s) {
                        best_match = Some((r, score, fc));
                    }
                }
            }
        }

        if let Some((hdr_r, _, start_c)) = best_match {
            if let Some((res, region)) =
                extract_table_at_header(grid, hint, hdr_r, start_c, hints, row_offset_1based, col_offset_1based)
            {
                claimed.push(region);
                matched_section_ids.insert(hint.section_id.clone());
                results.push(res);
            }
        }
    }

    // Pass 3: Discover any extra tables in Excel that do not match existing Test Sheet sections.
    let extra_tables = discover_extra_tables(grid, &mut claimed, hints, row_offset_1based, col_offset_1based);

    let unmatched =
        hints.iter().filter(|h| !matched_section_ids.contains(&h.section_id)).map(|h| h.table_name.clone()).collect();

    (results, extra_tables, unmatched)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_hint(section_id: &str, table_name: &str, cols: &[(&str, Option<&str>)]) -> ExcelComReadTableHint {
        ExcelComReadTableHint {
            section_id: section_id.to_string(),
            table_name: table_name.to_string(),
            title: None,
            columns: cols
                .iter()
                .map(|(name, type_label)| ExcelComReadColumnHint {
                    name: (*name).to_string(),
                    comment: None,
                    type_label: type_label.map(str::to_string),
                    is_primary_key: *name == "id",
                })
                .collect(),
        }
    }

    #[test]
    fn infers_multiple_tables_at_arbitrary_offsets_with_reordered_columns() {
        let grid = vec![
            vec![json!(null), json!(null), json!(null), json!(null), json!(null)],
            vec![json!(null), json!(null), json!("users"), json!("User table"), json!(null)],
            vec![json!(null), json!(null), json!("邮箱"), json!("ID"), json!("用户名")],
            vec![json!(null), json!(null), json!("email"), json!("id"), json!("name")],
            vec![json!(null), json!(null), json!("varchar(100)"), json!("int4"), json!("varchar(50)")],
            vec![json!(null), json!(null), json!("a@x.com"), json!(1), json!("Alice")],
            vec![json!(null), json!(null), json!("b@x.com"), json!(2), json!("Bob")],
            vec![json!(null), json!(null), json!(null), json!(null), json!(null)],
            vec![json!("orders"), json!(null), json!(null), json!(null), json!(null)],
            vec![json!("id"), json!("amount"), json!(null), json!(null), json!(null)],
            vec![json!(101), json!(99.5), json!(null), json!(null), json!(null)],
        ];

        let hints = vec![
            make_hint(
                "s1",
                "public.users",
                &[("id", Some("int4")), ("name", Some("varchar(50)")), ("email", Some("varchar(100)"))],
            ),
            make_hint("s2", "orders", &[("id", Some("int4")), ("amount", Some("numeric"))]),
        ];

        let (tables, extra_tables, unmatched) = parse_tables_from_grid(&grid, &hints, 1, 1);
        assert!(unmatched.is_empty());
        assert!(extra_tables.is_empty());
        assert_eq!(tables.len(), 2);

        // users started at row 2 (0-based 1), col C (0-based 2 -> 1-based 3)
        assert_eq!(tables[0].section_id, "s1");
        assert_eq!(tables[0].header_row, 4);
        assert_eq!(tables[0].data_start_row, 6);
        assert_eq!(tables[0].data_col_offset, 3);
        assert_eq!(tables[0].rows.len(), 2);
        // Reordered back into [id, name, email]
        assert_eq!(tables[0].rows[0], vec![json!(1), json!("Alice"), json!("a@x.com")]);
        assert_eq!(tables[0].rows[1], vec![json!(2), json!("Bob"), json!("b@x.com")]);

        // orders started at col A (1-based 1), without comment/type rows
        assert_eq!(tables[1].section_id, "s2");
        assert_eq!(tables[1].header_row, 10);
        assert_eq!(tables[1].data_start_row, 11);
        assert_eq!(tables[1].data_col_offset, 1);
        assert_eq!(tables[1].rows, vec![vec![json!(101), json!(99.5)]]);
    }

    #[test]
    fn falls_back_to_header_matching_without_table_banner() {
        let grid = vec![vec![json!(null), json!("id"), json!("name")], vec![json!(null), json!(10), json!("Charlie")]];
        let hints = vec![make_hint("s1", "users", &[("id", None), ("name", None)])];

        let (tables, extra_tables, unmatched) = parse_tables_from_grid(&grid, &hints, 1, 1);
        assert!(unmatched.is_empty());
        assert!(extra_tables.is_empty());
        assert_eq!(tables.len(), 1);
        assert_eq!(tables[0].rows, vec![vec![json!(10), json!("Charlie")]]);
    }

    #[test]
    fn discovers_extra_tables_not_present_in_test_sheet_hints() {
        let grid = vec![
            vec![json!(null), json!("products"), json!("Product Catalog"), json!(null)],
            vec![json!(null), json!("sku"), json!("title"), json!("price")],
            vec![json!(null), json!("varchar(32)"), json!("varchar(128)"), json!("numeric(10,2)")],
            vec![json!(null), json!("SKU-01"), json!("Keyboard"), json!(199)],
            vec![json!(null), json!("SKU-02"), json!("Mouse"), json!(89)],
        ];
        let hints = vec![make_hint("s1", "users", &[("id", None), ("name", None)])];

        let (tables, extra_tables, unmatched) = parse_tables_from_grid(&grid, &hints, 1, 1);
        assert!(tables.is_empty());
        assert_eq!(unmatched, vec!["users".to_string()]);
        assert_eq!(extra_tables.len(), 1);
        assert_eq!(extra_tables[0].table_name, "products");
        assert_eq!(extra_tables[0].title.as_deref(), Some("Product Catalog"));
        assert_eq!(extra_tables[0].columns, vec!["sku", "title", "price"]);
        assert_eq!(extra_tables[0].column_types, vec!["varchar(32)", "varchar(128)", "numeric(10,2)"]);
        assert_eq!(extra_tables[0].rows.len(), 2);
        assert_eq!(extra_tables[0].rows[0], vec![json!("SKU-01"), json!("Keyboard"), json!(199)]);
    }
}
