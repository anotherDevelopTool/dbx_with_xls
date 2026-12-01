//! Windows COM Automation integration for direct `Excel.Application` interop.
//!
//! Provides two operations for Test Sheet:
//! 1. Exporting one or more Test Sheet tables into the active Excel workbook's
//!    active worksheet (creating a new blank worksheet if the active one is non-empty).
//! 2. Reading data back from the active worksheet with elastic table-position and
//!    column-header inference.

pub mod sheet_parser;

#[cfg(windows)]
mod win_com;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelComExportColumn {
    pub name: String,
    #[serde(default)]
    pub comment: Option<String>,
    #[serde(default)]
    pub type_label: Option<String>,
    #[serde(default)]
    pub is_primary_key: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelComExportTable {
    pub table_name: String,
    #[serde(default)]
    pub title: Option<String>,
    pub columns: Vec<ExcelComExportColumn>,
    pub rows: Vec<Vec<Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelComExportRequest {
    pub tables: Vec<ExcelComExportTable>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelComExportResult {
    pub workbook_name: String,
    pub sheet_name: String,
    pub created_new_sheet: bool,
    pub tables_written: usize,
    pub rows_written: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelComReadColumnHint {
    pub name: String,
    #[serde(default)]
    pub comment: Option<String>,
    #[serde(default)]
    pub type_label: Option<String>,
    #[serde(default)]
    pub is_primary_key: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelComReadTableHint {
    pub section_id: String,
    pub table_name: String,
    #[serde(default)]
    pub title: Option<String>,
    pub columns: Vec<ExcelComReadColumnHint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelComReadRequest {
    pub tables: Vec<ExcelComReadTableHint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelComReadTableResult {
    pub section_id: String,
    pub table_name: String,
    /// Column names (from `ExcelComReadTableHint::columns`) matched in Excel.
    pub matched_columns: Vec<String>,
    /// Rows aligned to `ExcelComReadTableHint::columns` order (`null` for unmatched columns).
    pub rows: Vec<Vec<Value>>,
    /// 1-based Excel row index where the column header was detected.
    pub header_row: usize,
    /// 1-based Excel row index where data rows start.
    pub data_start_row: usize,
    /// 1-based Excel column index where the table starts.
    pub data_col_offset: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelComReadExtraTable {
    pub table_name: String,
    #[serde(default)]
    pub title: Option<String>,
    pub columns: Vec<String>,
    #[serde(default)]
    pub column_types: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    /// 1-based Excel row index where the column header was detected.
    pub header_row: usize,
    /// 1-based Excel row index where data rows start.
    pub data_start_row: usize,
    /// 1-based Excel column index where the table starts.
    pub data_col_offset: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelComReadResult {
    pub workbook_name: String,
    pub sheet_name: String,
    pub tables: Vec<ExcelComReadTableResult>,
    #[serde(default)]
    pub extra_tables: Vec<ExcelComReadExtraTable>,
    pub unmatched_tables: Vec<String>,
}

/// Export Test Sheet tables into the currently active Excel workbook's active sheet.
///
/// Runs on a dedicated STA thread so COM apartment state never conflicts with Tokio workers.
pub async fn export_tables_to_active_excel(request: ExcelComExportRequest) -> Result<ExcelComExportResult, String> {
    if request.tables.is_empty() {
        return Err("NO_TABLES_TO_EXPORT: No tables available to write to Excel.".to_string());
    }

    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(move || win_com::export_tables_to_active_excel_sta(&request))
            .await
            .map_err(|err| format!("EXCEL_COM_TASK_JOIN_ERROR: {err}"))?
    }

    #[cfg(not(windows))]
    {
        let _ = request;
        Err("EXCEL_COM_UNSUPPORTED_OS: Direct Excel COM automation is only supported on Windows.".to_string())
    }
}

/// Read table data from the currently active Excel workbook's active sheet using elastic
/// table-position and header inference.
pub async fn read_tables_from_active_excel(request: ExcelComReadRequest) -> Result<ExcelComReadResult, String> {
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(move || win_com::read_tables_from_active_excel_sta(&request))
            .await
            .map_err(|err| format!("EXCEL_COM_TASK_JOIN_ERROR: {err}"))?
    }

    #[cfg(not(windows))]
    {
        let _ = request;
        Err("EXCEL_COM_UNSUPPORTED_OS: Direct Excel COM automation is only supported on Windows.".to_string())
    }
}
