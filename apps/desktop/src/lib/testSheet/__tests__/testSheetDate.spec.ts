import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it } from "vitest";
import { applyDateDeltaToCell, isDateLikeColumnType, parseDateTimeString } from "@/lib/testSheet/testSheetDate";
import { useTestSheetStore } from "@/stores/testSheetStore";

describe("Test Sheet Date/Time Quick Adjustment", () => {
  it("recognizes date-like SQL column types", () => {
    expect(isDateLikeColumnType("date")).toBe(true);
    expect(isDateLikeColumnType("timestamp(6)")).toBe(true);
    expect(isDateLikeColumnType("datetime2")).toBe(true);
    expect(isDateLikeColumnType("varchar(64)")).toBe(false);
  });

  it("shifts dates by +1 day, +1 month (with end-of-month clamping), and custom offsets while preserving format", () => {
    expect(applyDateDeltaToCell("2026-12-01", { days: 1 })).toBe("2026-12-02");
    expect(applyDateDeltaToCell("2026/01/31", { months: 1 })).toBe("2026/02/28");
    expect(applyDateDeltaToCell("2024-01-31", { months: 1 })).toBe("2024-02-29");
    expect(applyDateDeltaToCell("2026-12-01 23:30:00", { hours: 2, minutes: 15 })).toBe("2026-12-02 01:45:00");
    expect(applyDateDeltaToCell("2026-12-01T10:20:30.123Z", { days: 1 })).toBe("2026-12-02T10:20:30.123Z");
    expect(applyDateDeltaToCell(null, { days: 1 })).toBeUndefined();
    expect(parseDateTimeString("2026-02-30")).toBeNull();
  });

  it("adjusts single and multi-cell same-column date selections in store with undo support", () => {
    setActivePinia(createPinia());
    const store = useTestSheetStore();
    store.sessions["sess-date"] = {
      id: "sess-date",
      sourceTabId: "tab-1",
      sourceTitle: "Test",
      connectionId: "c1",
      database: "db1",
      exportedAt: Date.now(),
      viewMode: "sheet",
      isExporting: false,
      isDiffing: false,
      isImporting: false,
      sections: [
        {
          id: "sec-1",
          statementIndex: 0,
          sql: "SELECT id, created_at FROM t",
          executedSql: "SELECT id, created_at FROM t",
          title: "t",
          columns: ["id", "created_at"],
          columnTypes: ["int4", "timestamp"],
          hiddenColumnIndexes: [],
          userHiddenColumnIndexes: [],
          baselineRows: [
            [1, "2026-12-01 09:00:00"],
            [2, "2026-01-31 10:00:00"],
          ],
          workingRows: [
            [1, "2026-12-01 09:00:00"],
            [2, "2026-01-31 10:00:00"],
          ],
          dirtyRows: {},
          deletedRows: [],
          newRows: [[3, "2026-12-31 23:59:59"]],
          cellStyles: {},
          newRowStyles: {},
          columnWidths: {},
          editability: { editable: true, allowInsert: true, allowDelete: true },
          customKeyColumns: [],
          executionTimeMs: 1,
          collapsed: false,
          heightPx: 200,
        },
      ],
    };

    const range = { anchor: { visRow: 0, visCol: 1 }, focus: { visRow: 2, visCol: 1 } };
    const updated = store.adjustDatesInRange("sess-date", "sec-1", range, [0, 1], { delta: { days: 1 } });
    expect(updated).toBe(3);

    const sec = store.sessions["sess-date"]!.sections[0]!;
    expect(sec.dirtyRows[0]?.[1]).toBe("2026-12-02 09:00:00");
    expect(sec.dirtyRows[1]?.[1]).toBe("2026-02-01 10:00:00");
    expect(sec.newRows[0]?.[1]).toBe("2027-01-01 23:59:59");

    // Undo restores all three cells cleanly
    store.undoSection("sess-date", "sec-1");
    expect(sec.dirtyRows).toEqual({});
    expect(sec.newRows[0]?.[1]).toBe("2026-12-31 23:59:59");

    // Exact custom date assignment
    store.adjustDatesInRange("sess-date", "sec-1", range, [0, 1], { exactValue: "2026-12-25 00:00:00" });
    expect(sec.dirtyRows[0]?.[1]).toBe("2026-12-25 00:00:00");
    expect(sec.dirtyRows[1]?.[1]).toBe("2026-12-25 00:00:00");
    expect(sec.newRows[0]?.[1]).toBe("2026-12-25 00:00:00");
  });
});
