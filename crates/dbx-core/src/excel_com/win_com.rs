//! Windows COM Automation (`IDispatch` / `VARIANT` / `SAFEARRAY`) implementation for
//! interacting directly with a running `Excel.Application` instance.

use std::ffi::c_void;
use std::mem::ManuallyDrop;

use serde_json::{Number, Value};
use windows::Win32::Foundation::{
    DISP_E_EXCEPTION, DISP_E_PARAMNOTFOUND, HWND, LPARAM, RPC_E_CHANGED_MODE, S_FALSE, S_OK, VARIANT_BOOL,
    VARIANT_FALSE, VARIANT_TRUE,
};
use windows::Win32::System::Com::{
    CLSIDFromProgID, CoCreateInstance, CoInitializeEx, CoUninitialize, IDispatch, CLSCTX_LOCAL_SERVER,
    COINIT_APARTMENTTHREADED, DISPATCH_FLAGS, DISPATCH_METHOD, DISPATCH_PROPERTYGET, DISPATCH_PROPERTYPUT, DISPPARAMS,
    EXCEPINFO, SAFEARRAY, SAFEARRAYBOUND,
};
use windows::Win32::System::Ole::{
    GetActiveObject, SafeArrayCreate, SafeArrayGetElement, SafeArrayGetLBound, SafeArrayGetUBound, SafeArrayPutElement,
    DISPID_PROPERTYPUT,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, EnumDesktopWindows, OpenDesktopW, SetThreadDesktop, DESKTOP_CONTROL_FLAGS, HDESK,
};
use windows::Win32::System::Variant::{
    VariantClear, VariantInit, VARIANT, VT_ARRAY, VT_BOOL, VT_BSTR, VT_DATE, VT_DISPATCH, VT_EMPTY, VT_ERROR, VT_I2,
    VT_I4, VT_I8, VT_NULL, VT_R4, VT_R8, VT_UI4, VT_VARIANT,
};
use windows::Win32::UI::WindowsAndMessaging::{EnumChildWindows, EnumWindows, GetClassNameW};
use windows_core::{w, Interface, BOOL, BSTR, GUID, HRESULT, PCWSTR};

const OBJID_NATIVEOM: u32 = 0xFFFFFFF0;

#[link(name = "oleacc")]
extern "system" {
    fn AccessibleObjectFromWindow(
        hwnd: HWND,
        dwobjectid: u32,
        riid: *const GUID,
        ppvobject: *mut *mut c_void,
    ) -> HRESULT;
}

use super::sheet_parser::parse_tables_from_grid;
use super::{ExcelComExportRequest, ExcelComExportResult, ExcelComReadRequest, ExcelComReadResult};

const LOCALE_USER_DEFAULT: u32 = 0x0400;

struct ComApartmentGuard {
    should_uninit: bool,
    desktop: Option<HDESK>,
}

impl ComApartmentGuard {
    fn enter_sta() -> Result<Self, String> {
        // Attach a freshly spawned worker thread to the interactive "Default" desktop
        // before CoInitializeEx so EnumWindows, AccessibleObjectFromWindow, and
        // CoCreateInstance all operate on the user's visible desktop even when
        // dbx-web was launched from a non-interactive background runner.
        let desktop = unsafe {
            const DESKTOP_ACCESS: u32 = 0x0001 | 0x0002 | 0x0004 | 0x0008 | 0x0010 | 0x0020 | 0x0040 | 0x0080 | 0x0100;
            match OpenDesktopW(w!("Default"), DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_ACCESS) {
                Ok(hdesk) if !hdesk.is_invalid() => {
                    let _ = SetThreadDesktop(hdesk);
                    Some(hdesk)
                }
                _ => None,
            }
        };

        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        if hr == S_OK || hr == S_FALSE {
            Ok(Self { should_uninit: true, desktop })
        } else if hr == RPC_E_CHANGED_MODE {
            Ok(Self { should_uninit: false, desktop })
        } else {
            if let Some(hdesk) = desktop {
                unsafe {
                    let _ = CloseDesktop(hdesk);
                }
            }
            Err(format!("EXCEL_COM_INIT_FAILED: CoInitializeEx returned {hr:?}"))
        }
    }
}

impl Drop for ComApartmentGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe { CoUninitialize() };
        }
        if let Some(hdesk) = self.desktop.take() {
            unsafe {
                let _ = CloseDesktop(hdesk);
            }
        }
    }
}

struct OwnedVariant(VARIANT);

impl OwnedVariant {
    fn empty() -> Self {
        Self(unsafe { VariantInit() })
    }

    fn missing() -> Self {
        let mut v = Self::empty();
        unsafe {
            let inner = &mut *v.0.Anonymous.Anonymous;
            inner.vt = VT_ERROR;
            inner.Anonymous.scode = DISP_E_PARAMNOTFOUND.0;
        }
        v
    }

    fn from_str(s: &str) -> Self {
        let mut v = Self::empty();
        let bstr = BSTR::from(s);
        unsafe {
            let inner = &mut *v.0.Anonymous.Anonymous;
            inner.vt = VT_BSTR;
            inner.Anonymous.bstrVal = ManuallyDrop::new(bstr);
        }
        v
    }

    fn from_i32(val: i32) -> Self {
        let mut v = Self::empty();
        unsafe {
            let inner = &mut *v.0.Anonymous.Anonymous;
            inner.vt = VT_I4;
            inner.Anonymous.lVal = val;
        }
        v
    }

    fn from_bool(val: bool) -> Self {
        let mut v = Self::empty();
        unsafe {
            let inner = &mut *v.0.Anonymous.Anonymous;
            inner.vt = VT_BOOL;
            inner.Anonymous.boolVal = if val { VARIANT_TRUE } else { VARIANT_FALSE };
        }
        v
    }

    fn from_dispatch(disp: &IDispatch) -> Self {
        let mut v = Self::empty();
        unsafe {
            let inner = &mut *v.0.Anonymous.Anonymous;
            inner.vt = VT_DISPATCH;
            inner.Anonymous.pdispVal = ManuallyDrop::new(Some(disp.clone()));
        }
        v
    }

    fn from_safearray_2d(psa: *mut SAFEARRAY) -> Self {
        let mut v = Self::empty();
        unsafe {
            let inner = &mut *v.0.Anonymous.Anonymous;
            inner.vt = VT_ARRAY | VT_VARIANT;
            inner.Anonymous.parray = psa;
        }
        v
    }

    fn as_dispatch(&self) -> Result<DispatchObj, String> {
        unsafe {
            let inner = &*self.0.Anonymous.Anonymous;
            if inner.vt == VT_DISPATCH {
                if let Some(disp) = inner.Anonymous.pdispVal.as_ref() {
                    return Ok(DispatchObj(disp.clone()));
                }
            }
            Err(format!("EXCEL_COM_TYPE_MISMATCH: Expected IDispatch, got vt={:?}", inner.vt))
        }
    }

    fn as_i32(&self) -> Option<i32> {
        unsafe {
            let inner = &*self.0.Anonymous.Anonymous;
            match inner.vt {
                VT_I4 => Some(inner.Anonymous.lVal),
                VT_I2 => Some(i32::from(inner.Anonymous.iVal)),
                VT_UI4 => i32::try_from(inner.Anonymous.ulVal).ok(),
                VT_R8 => Some(inner.Anonymous.dblVal as i32),
                _ => None,
            }
        }
    }

    fn as_bool(&self) -> Option<bool> {
        unsafe {
            let inner = &*self.0.Anonymous.Anonymous;
            if inner.vt == VT_BOOL {
                Some(inner.Anonymous.boolVal != VARIANT_FALSE)
            } else {
                None
            }
        }
    }

    fn to_json_value(&self) -> Value {
        variant_to_json(&self.0)
    }
}

impl Drop for OwnedVariant {
    fn drop(&mut self) {
        unsafe {
            let _ = VariantClear(&mut self.0);
        }
    }
}

fn variant_to_json(var: &VARIANT) -> Value {
    unsafe {
        let inner = &*var.Anonymous.Anonymous;
        match inner.vt {
            VT_EMPTY | VT_NULL | VT_ERROR => Value::Null,
            VT_BSTR => {
                let s = inner.Anonymous.bstrVal.to_string();
                Value::String(s)
            }
            VT_I2 => Value::Number(Number::from(inner.Anonymous.iVal)),
            VT_I4 => Value::Number(Number::from(inner.Anonymous.lVal)),
            VT_I8 => Value::Number(Number::from(inner.Anonymous.llVal)),
            VT_UI4 => Value::Number(Number::from(inner.Anonymous.ulVal)),
            VT_R4 => {
                let f = f64::from(inner.Anonymous.fltVal);
                Number::from_f64(f).map_or(Value::Null, Value::Number)
            }
            VT_R8 => {
                let f = inner.Anonymous.dblVal;
                if f.is_finite() && f.fract() == 0.0 && f >= (i64::MIN as f64) && f <= (i64::MAX as f64) {
                    Value::Number(Number::from(f as i64))
                } else {
                    Number::from_f64(f).map_or(Value::Null, Value::Number)
                }
            }
            VT_DATE => {
                // Excel Value2 returns dates as OLE Automation f64 serial numbers when not formatted as text.
                let f = inner.Anonymous.dblVal;
                Number::from_f64(f).map_or(Value::Null, Value::Number)
            }
            VT_BOOL => Value::Bool(inner.Anonymous.boolVal != VARIANT_BOOL(0)),
            _ => Value::Null,
        }
    }
}

fn json_to_excel_variant(val: &Value) -> OwnedVariant {
    match val {
        Value::Null => OwnedVariant::empty(),
        Value::Bool(b) => OwnedVariant::from_str(if *b { "true" } else { "false" }),
        Value::Number(n) => OwnedVariant::from_str(&n.to_string()),
        Value::String(s) => OwnedVariant::from_str(s),
        other => OwnedVariant::from_str(&other.to_string()),
    }
}

#[derive(Clone)]
struct DispatchObj(IDispatch);

impl DispatchObj {
    fn disp_id(&self, name: &str) -> Result<i32, String> {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let pcw = PCWSTR(wide.as_ptr());
        let mut dispid = 0i32;
        unsafe {
            self.0
                .GetIDsOfNames(&GUID::zeroed(), &pcw, 1, LOCALE_USER_DEFAULT, &mut dispid)
                .map_err(|e| format!("EXCEL_COM_DISPID_ERROR ({name}): {e}"))?;
        }
        Ok(dispid)
    }

    fn invoke_raw(
        &self,
        name: &str,
        flags: DISPATCH_FLAGS,
        args_forward: &[OwnedVariant],
    ) -> Result<OwnedVariant, String> {
        let dispid = self.disp_id(name)?;
        // COM DISPPARAMS expects arguments in reverse order.
        let mut reversed: Vec<VARIANT> = args_forward.iter().rev().map(|ov| unsafe { std::ptr::read(&ov.0) }).collect();

        let mut named_put = DISPID_PROPERTYPUT;
        let is_put = (flags.0 & DISPATCH_PROPERTYPUT.0) != 0;

        let dp = DISPPARAMS {
            rgvarg: if reversed.is_empty() { std::ptr::null_mut() } else { reversed.as_mut_ptr() },
            rgdispidNamedArgs: if is_put { &mut named_put } else { std::ptr::null_mut() },
            cArgs: reversed.len() as u32,
            cNamedArgs: if is_put { 1 } else { 0 },
        };

        let mut result = OwnedVariant::empty();
        let mut excep = EXCEPINFO::default();

        let hr = unsafe {
            self.0.Invoke(
                dispid,
                &GUID::zeroed(),
                LOCALE_USER_DEFAULT,
                flags,
                &dp,
                Some(&mut result.0),
                Some(&mut excep),
                None,
            )
        };

        // Prevent double-free of borrowed VARIANT bit-copies in `reversed`.
        std::mem::forget(reversed);

        if let Err(err) = hr {
            if err.code() == DISP_E_EXCEPTION {
                let desc = excep.bstrDescription.to_string();
                let src = excep.bstrSource.to_string();
                return Err(format!("EXCEL_COM_EXCEPTION ({name}): [{src}] {desc}"));
            }
            return Err(format!("EXCEL_COM_INVOKE_ERROR ({name}): {err}"));
        }

        Ok(result)
    }

    fn get(&self, name: &str) -> Result<OwnedVariant, String> {
        self.invoke_raw(name, DISPATCH_PROPERTYGET, &[])
    }

    fn get_indexed(&self, name: &str, args: &[OwnedVariant]) -> Result<OwnedVariant, String> {
        self.invoke_raw(name, DISPATCH_PROPERTYGET, args)
    }

    fn put(&self, name: &str, val: OwnedVariant) -> Result<(), String> {
        self.invoke_raw(name, DISPATCH_PROPERTYPUT, &[val]).map(|_| ())
    }

    fn call(&self, name: &str, args: &[OwnedVariant]) -> Result<OwnedVariant, String> {
        self.invoke_raw(name, DISPATCH_METHOD, args)
    }

    fn cell(&self, row_1based: i32, col_1based: i32) -> Result<DispatchObj, String> {
        self.get_indexed("Cells", &[OwnedVariant::from_i32(row_1based), OwnedVariant::from_i32(col_1based)])?
            .as_dispatch()
    }

    fn range(&self, top_left: &DispatchObj, bottom_right: &DispatchObj) -> Result<DispatchObj, String> {
        self.get_indexed(
            "Range",
            &[OwnedVariant::from_dispatch(&top_left.0), OwnedVariant::from_dispatch(&bottom_right.0)],
        )?
        .as_dispatch()
    }
}

struct ScreenUpdatingGuard {
    excel: DispatchObj,
    prev: bool,
}

impl ScreenUpdatingGuard {
    fn suppress(excel: &DispatchObj) -> Self {
        let prev = excel.get("ScreenUpdating").ok().and_then(|v| v.as_bool()).unwrap_or(true);
        let _ = excel.put("ScreenUpdating", OwnedVariant::from_bool(false));
        Self { excel: excel.clone(), prev }
    }
}

impl Drop for ScreenUpdatingGuard {
    fn drop(&mut self) {
        let _ = self.excel.put("ScreenUpdating", OwnedVariant::from_bool(self.prev));
    }
}

fn window_class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 256];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    if len <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..len as usize])
}

fn excel_app_from_excel7_window(hwnd_excel7: HWND) -> Option<DispatchObj> {
    let mut raw_ptr: *mut c_void = std::ptr::null_mut();
    let hr = unsafe { AccessibleObjectFromWindow(hwnd_excel7, OBJID_NATIVEOM, &IDispatch::IID, &mut raw_ptr) };
    if hr.is_err() || raw_ptr.is_null() {
        return None;
    }
    let disp = unsafe { IDispatch::from_raw(raw_ptr) };
    let window_obj = DispatchObj(disp);
    window_obj.get("Application").and_then(|v| v.as_dispatch()).ok()
}

unsafe extern "system" fn enum_child_excel7_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let out = &mut *(lparam.0 as *mut Option<DispatchObj>);
    if window_class_name(hwnd) == "EXCEL7" {
        if let Some(app) = excel_app_from_excel7_window(hwnd) {
            if app.get("ActiveWorkbook").and_then(|v| v.as_dispatch()).is_ok() {
                *out = Some(app);
                return BOOL(0);
            }
        }
    }
    BOOL(1)
}

unsafe extern "system" fn enum_top_xlmain_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let out = &mut *(lparam.0 as *mut Option<DispatchObj>);
    let cls = window_class_name(hwnd);
    if cls == "XLMAIN" {
        let mut found: Option<DispatchObj> = None;
        let _ = EnumChildWindows(
            Some(hwnd),
            Some(enum_child_excel7_proc),
            LPARAM(&mut found as *mut Option<DispatchObj> as isize),
        );
        if found.is_some() {
            *out = found;
            return BOOL(0);
        }
    } else if cls == "EXCEL7" {
        if let Some(app) = excel_app_from_excel7_window(hwnd) {
            if app.get("ActiveWorkbook").and_then(|v| v.as_dispatch()).is_ok() {
                *out = Some(app);
                return BOOL(0);
            }
        }
    }
    BOOL(1)
}

fn find_active_excel_via_windows() -> Option<DispatchObj> {
    let mut found: Option<DispatchObj> = None;
    unsafe {
        if let Ok(hdesk) = OpenDesktopW(w!("Default"), DESKTOP_CONTROL_FLAGS(0), false, 0x0040 | 0x0100) {
            if !hdesk.is_invalid() {
                let _ = EnumDesktopWindows(
                    Some(hdesk),
                    Some(enum_top_xlmain_proc),
                    LPARAM(&mut found as *mut Option<DispatchObj> as isize),
                );
                let _ = CloseDesktop(hdesk);
            }
        }
        if found.is_none() {
            let _ = EnumWindows(Some(enum_top_xlmain_proc), LPARAM(&mut found as *mut Option<DispatchObj> as isize));
        }
    }
    found
}

fn connect_active_excel(create_if_missing: bool) -> Result<(DispatchObj, DispatchObj, DispatchObj), String> {
    let excel = if let Some(app) = find_active_excel_via_windows() {
        app
    } else {
        let clsid = unsafe { CLSIDFromProgID(w!("Excel.Application")) }
            .map_err(|e| format!("EXCEL_NOT_REGISTERED: Excel.Application is not registered ({e})"))?;

        let mut unknown = None;
        if unsafe { GetActiveObject(&clsid, None, &mut unknown) }.is_ok() {
            let disp: IDispatch = unknown
                .ok_or_else(|| "NO_ACTIVE_EXCEL: Excel COM object unavailable.".to_string())?
                .cast()
                .map_err(|e| format!("EXCEL_COM_CAST_ERROR: {e}"))?;
            DispatchObj(disp)
        } else if create_if_missing {
            let disp: IDispatch = unsafe { CoCreateInstance(&clsid, None, CLSCTX_LOCAL_SERVER) }
                .map_err(|e| format!("EXCEL_CREATE_INSTANCE_FAILED: Could not start Excel.Application ({e})"))?;
            let app = DispatchObj(disp);
            let _ = app.put("Visible", OwnedVariant::from_bool(true));
            let _ = app.put("UserControl", OwnedVariant::from_bool(true));
            if let Ok(workbooks) = app.get("Workbooks").and_then(|v| v.as_dispatch()) {
                let count = workbooks.get("Count").ok().and_then(|v| v.as_i32()).unwrap_or(0);
                if count == 0 {
                    let _ = workbooks.call("Add", &[]);
                }
            }
            app
        } else {
            return Err(
                "NO_ACTIVE_EXCEL: No running Excel instance with an open workbook found. Please open Excel and a workbook first.".to_string(),
            );
        }
    };

    let workbook = excel
        .get("ActiveWorkbook")
        .and_then(|v| v.as_dispatch())
        .map_err(|_| "NO_ACTIVE_WORKBOOK: Excel is open, but no active workbook was found. Please open or create a workbook first.".to_string())?;

    let sheet = workbook
        .get("ActiveSheet")
        .and_then(|v| v.as_dispatch())
        .map_err(|_| "NO_ACTIVE_SHEET: Active workbook has no active worksheet.".to_string())?;

    Ok((excel, workbook, sheet))
}

fn is_worksheet_blank(sheet: &DispatchObj) -> Result<bool, String> {
    let used = sheet.get("UsedRange")?.as_dispatch()?;
    let rows_count = used.get("Rows")?.as_dispatch()?.get("Count")?.as_i32().unwrap_or(0);
    let cols_count = used.get("Columns")?.as_dispatch()?.get("Count")?.as_i32().unwrap_or(0);
    if rows_count > 1 || cols_count > 1 {
        return Ok(false);
    }
    let val = used.get("Value2")?.to_json_value();
    Ok(match val {
        Value::Null => true,
        Value::String(s) => s.trim().is_empty(),
        _ => false,
    })
}

fn rgb_to_ole(r: u8, g: u8, b: u8) -> i32 {
    i32::from(r) | (i32::from(g) << 8) | (i32::from(b) << 16)
}

fn apply_fill_color(range: &DispatchObj, rgb: (u8, u8, u8)) {
    if let Ok(interior) = range.get("Interior").and_then(|v| v.as_dispatch()) {
        // xlSolid = 1
        let _ = interior.put("Pattern", OwnedVariant::from_i32(1));
        let _ = interior.put("Color", OwnedVariant::from_i32(rgb_to_ole(rgb.0, rgb.1, rgb.2)));
    }
}

fn apply_thin_borders(range: &DispatchObj) {
    if let Ok(borders) = range.get("Borders").and_then(|v| v.as_dispatch()) {
        // xlContinuous = 1, xlThin = 2
        let _ = borders.put("LineStyle", OwnedVariant::from_i32(1));
        let _ = borders.put("Weight", OwnedVariant::from_i32(2));
    }
}

fn write_2d_block(
    sheet: &DispatchObj,
    start_row: i32,
    start_col: i32,
    rows: &[Vec<Value>],
) -> Result<DispatchObj, String> {
    let row_count = rows.len() as u32;
    let col_count = rows.first().map_or(0, Vec::len) as u32;
    if row_count == 0 || col_count == 0 {
        return Err("EMPTY_EXCEL_BLOCK: Cannot write 0x0 range.".to_string());
    }

    let bounds =
        [SAFEARRAYBOUND { cElements: row_count, lLbound: 1 }, SAFEARRAYBOUND { cElements: col_count, lLbound: 1 }];
    let psa = unsafe { SafeArrayCreate(VT_VARIANT, 2, bounds.as_ptr()) };
    if psa.is_null() {
        return Err("EXCEL_SAFEARRAY_ALLOC_FAILED: Failed to allocate 2D SAFEARRAY.".to_string());
    }

    for (r_idx, row) in rows.iter().enumerate() {
        for (c_idx, cell) in row.iter().enumerate() {
            let ov = json_to_excel_variant(cell);
            let indices = [(r_idx + 1) as i32, (c_idx + 1) as i32];
            let hr = unsafe { SafeArrayPutElement(psa, indices.as_ptr(), &ov.0 as *const VARIANT as *const c_void) };
            if hr.is_err() {
                return Err(format!("EXCEL_SAFEARRAY_PUT_FAILED at ({}, {}): {hr:?}", r_idx + 1, c_idx + 1));
            }
        }
    }

    let top_left = sheet.cell(start_row, start_col)?;
    let bottom_right = sheet.cell(start_row + row_count as i32 - 1, start_col + col_count as i32 - 1)?;
    let range = sheet.range(&top_left, &bottom_right)?;
    let _ = range.put("NumberFormat", OwnedVariant::from_str("@"));
    range.put("Value2", OwnedVariant::from_safearray_2d(psa))?;
    Ok(range)
}

pub fn export_tables_to_active_excel_sta(request: &ExcelComExportRequest) -> Result<ExcelComExportResult, String> {
    let _com = ComApartmentGuard::enter_sta()?;
    let (excel, workbook, mut sheet) = connect_active_excel(true)?;
    let _ = excel.put("Visible", OwnedVariant::from_bool(true));

    let mut created_new_sheet = false;
    if !is_worksheet_blank(&sheet)? {
        let worksheets = workbook.get("Worksheets")?.as_dispatch()?;
        let count = worksheets.get("Count")?.as_i32().unwrap_or(1);
        let last_sheet = worksheets.get_indexed("Item", &[OwnedVariant::from_i32(count)])?.as_dispatch()?;
        sheet = worksheets
            .call(
                "Add",
                &[
                    OwnedVariant::missing(),
                    OwnedVariant::from_dispatch(&last_sheet.0),
                    OwnedVariant::missing(),
                    OwnedVariant::missing(),
                ],
            )?
            .as_dispatch()?;
        created_new_sheet = true;
    }

    let _screen_guard = ScreenUpdatingGuard::suppress(&excel);

    const START_COL: i32 = 2; // Column B (matching XlApp.cs convention)
    let mut cur_row: i32 = 1;
    let mut total_rows_written: usize = 0;

    for table in &request.tables {
        let col_count = table.columns.len().max(1) as i32;

        // 1. Table banner row: [table_name, title/remark]
        let banner_cols = col_count.max(2);
        let mut banner_row = vec![Value::Null; banner_cols as usize];
        banner_row[0] = Value::String(table.table_name.clone());
        if let Some(title) = table.title.as_deref().filter(|t| !t.trim().is_empty() && *t != table.table_name) {
            banner_row[1] = Value::String(title.to_string());
        }
        let banner_range = write_2d_block(&sheet, cur_row, START_COL, &[banner_row])?;
        apply_fill_color(&banner_range, (219, 234, 254)); // Soft blue banner
        if let Ok(font) = banner_range.get("Font").and_then(|v| v.as_dispatch()) {
            let _ = font.put("Bold", OwnedVariant::from_bool(true));
        }
        apply_thin_borders(&banner_range);
        cur_row += 1;

        // 2. Build header block: optional comments row + physical column names + optional type_labels row
        let has_comments = table.columns.iter().any(|c| c.comment.as_deref().is_some_and(|s| !s.trim().is_empty()));
        let has_types = table.columns.iter().any(|c| c.type_label.as_deref().is_some_and(|s| !s.trim().is_empty()));

        let mut grid_block: Vec<Vec<Value>> = Vec::new();
        if has_comments {
            grid_block
                .push(table.columns.iter().map(|c| Value::String(c.comment.clone().unwrap_or_default())).collect());
        }
        let col_name_offset = grid_block.len() as i32;
        grid_block.push(table.columns.iter().map(|c| Value::String(c.name.clone())).collect());
        if has_types {
            grid_block
                .push(table.columns.iter().map(|c| Value::String(c.type_label.clone().unwrap_or_default())).collect());
        }
        let header_row_count = grid_block.len() as i32;

        for data_row in &table.rows {
            let mut normalized = Vec::with_capacity(col_count as usize);
            for i in 0..(col_count as usize) {
                normalized.push(data_row.get(i).cloned().unwrap_or(Value::Null));
            }
            grid_block.push(normalized);
            total_rows_written += 1;
        }

        let full_range = write_2d_block(&sheet, cur_row, START_COL, &grid_block)?;
        apply_thin_borders(&full_range);

        // Style header block
        let hdr_tl = sheet.cell(cur_row, START_COL)?;
        let hdr_br = sheet.cell(cur_row + header_row_count - 1, START_COL + col_count - 1)?;
        let hdr_range = sheet.range(&hdr_tl, &hdr_br)?;
        apply_fill_color(&hdr_range, (239, 246, 255)); // Light slate-blue header

        // Bold the physical column name row and highlight PK columns
        let name_row_abs = cur_row + col_name_offset;
        let name_tl = sheet.cell(name_row_abs, START_COL)?;
        let name_br = sheet.cell(name_row_abs, START_COL + col_count - 1)?;
        if let Ok(name_range) = sheet.range(&name_tl, &name_br) {
            if let Ok(font) = name_range.get("Font").and_then(|v| v.as_dispatch()) {
                let _ = font.put("Bold", OwnedVariant::from_bool(true));
            }
        }
        for (idx, col) in table.columns.iter().enumerate() {
            if col.is_primary_key {
                if let Ok(pk_cell) = sheet.cell(name_row_abs, START_COL + idx as i32) {
                    apply_fill_color(&pk_cell, (254, 243, 199)); // Soft amber highlight for PK
                }
            }
        }

        cur_row += grid_block.len() as i32 + 2;
    }

    // Auto-fit columns and return focus to B1
    if let Ok(cols) = sheet.get("Columns").and_then(|v| v.as_dispatch()) {
        let _ = cols.call("AutoFit", &[]);
    }
    if let Ok(b1) = sheet.cell(1, START_COL) {
        let _ = b1.call("Select", &[]);
    }

    let workbook_name = workbook
        .get("Name")
        .ok()
        .map(|v| v.to_json_value())
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "Workbook".to_string());
    let sheet_name = sheet
        .get("Name")
        .ok()
        .map(|v| v.to_json_value())
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "Sheet".to_string());

    Ok(ExcelComExportResult {
        workbook_name,
        sheet_name,
        created_new_sheet,
        tables_written: request.tables.len(),
        rows_written: total_rows_written,
    })
}

fn read_used_range_grid(sheet: &DispatchObj) -> Result<(Vec<Vec<Value>>, usize, usize), String> {
    let used = sheet.get("UsedRange")?.as_dispatch()?;
    let start_row = used.get("Row")?.as_i32().unwrap_or(1).max(1) as usize;
    let start_col = used.get("Column")?.as_i32().unwrap_or(1).max(1) as usize;
    let row_count = used.get("Rows")?.as_dispatch()?.get("Count")?.as_i32().unwrap_or(0).max(0) as usize;
    let col_count = used.get("Columns")?.as_dispatch()?.get("Count")?.as_i32().unwrap_or(0).max(0) as usize;

    if row_count == 0 || col_count == 0 {
        return Ok((Vec::new(), start_row, start_col));
    }

    let val = used.get("Value2")?;
    unsafe {
        let inner = &*val.0.Anonymous.Anonymous;
        if (inner.vt.0 & VT_ARRAY.0) == 0 {
            // Single-cell UsedRange returns a scalar VARIANT
            return Ok((vec![vec![val.to_json_value()]], start_row, start_col));
        }

        let psa = inner.Anonymous.parray;
        if psa.is_null() {
            return Ok((Vec::new(), start_row, start_col));
        }

        let r_lbound = SafeArrayGetLBound(psa, 1).map_err(|e| format!("SAFEARRAY_LBOUND_1: {e}"))?;
        let r_ubound = SafeArrayGetUBound(psa, 1).map_err(|e| format!("SAFEARRAY_UBOUND_1: {e}"))?;
        let c_lbound = SafeArrayGetLBound(psa, 2).map_err(|e| format!("SAFEARRAY_LBOUND_2: {e}"))?;
        let c_ubound = SafeArrayGetUBound(psa, 2).map_err(|e| format!("SAFEARRAY_UBOUND_2: {e}"))?;

        let mut grid = Vec::with_capacity((r_ubound - r_lbound + 1).max(0) as usize);
        for r in r_lbound..=r_ubound {
            let mut row_vec = Vec::with_capacity((c_ubound - c_lbound + 1).max(0) as usize);
            for c in c_lbound..=c_ubound {
                let mut elem = OwnedVariant::empty();
                let indices = [r, c];
                SafeArrayGetElement(psa, indices.as_ptr(), &mut elem.0 as *mut VARIANT as *mut c_void)
                    .map_err(|e| format!("SAFEARRAY_GET ({r},{c}): {e}"))?;
                row_vec.push(elem.to_json_value());
            }
            grid.push(row_vec);
        }

        Ok((grid, start_row, start_col))
    }
}

pub fn read_tables_from_active_excel_sta(request: &ExcelComReadRequest) -> Result<ExcelComReadResult, String> {
    let _com = ComApartmentGuard::enter_sta()?;
    let (_excel, workbook, sheet) = connect_active_excel(false)?;

    let workbook_name = workbook
        .get("Name")
        .ok()
        .map(|v| v.to_json_value())
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "Workbook".to_string());
    let sheet_name = sheet
        .get("Name")
        .ok()
        .map(|v| v.to_json_value())
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "Sheet".to_string());

    let (grid, start_row, start_col) = read_used_range_grid(&sheet)?;
    if grid.is_empty() {
        return Err(format!("EXCEL_SHEET_EMPTY: Worksheet '{sheet_name}' in '{workbook_name}' has no data."));
    }

    let (tables, extra_tables, unmatched_tables) = parse_tables_from_grid(&grid, &request.tables, start_row, start_col);
    if tables.is_empty() && extra_tables.is_empty() {
        return Err(format!(
            "NO_MATCHED_TABLES_IN_SHEET: Could not infer any matching Test Sheet tables in '{sheet_name}'."
        ));
    }

    Ok(ExcelComReadResult { workbook_name, sheet_name, tables, extra_tables, unmatched_tables })
}
