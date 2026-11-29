import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { expandMatrixForRange, normalizeVisualRange, serializeVisualRangeToTsv, testSheetCellStyleToCss } from "@/lib/testSheet/testSheetSelection";
import { sectionChangeCounts } from "@/lib/testSheet/testSheetImport";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    analyzeEditableQueryEditability: vi.fn(),
    executeMulti: vi.fn(),
    getColumns: vi.fn(),
    listIndexes: vi.fn(),
  };
});

describe("Test Sheet Excel Range Selection, Styling, Fill, and Undo/Redo", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("normalizes rectangular ranges, serializes TSV, and expands 1x1 paste into multi-cell selection", () => {
    const norm = normalizeVisualRange({
      anchor: { visRow: 2, visCol: 2 },
      focus: { visRow: 0, visCol: 1 },
    });
    expect(norm).toEqual({ minRow: 0, maxRow: 2, minCol: 1, maxCol: 2 });

    const section = {
      workingRows: [
        [1, "Alice", "Tokyo"],
        [2, "Bob", "Osaka"],
        [3, "Carol", "Kyoto"],
      ],
      dirtyRows: { 1: { 1: "Bob-Edited" } },
      newRows: [],
    };
    const tsv = serializeVisualRangeToTsv(section, [0, 1, 2], { minRow: 0, maxRow: 1, minCol: 1, maxCol: 2 });
    expect(tsv).toBe("Alice\tTokyo\nBob-Edited\tOsaka");

    const expanded = expandMatrixForRange([["X"]], { minRow: 0, maxRow: 1, minCol: 0, maxCol: 2 });
    expect(expanded).toEqual([
      ["X", "X", "X"],
      ["X", "X", "X"],
    ]);

    expect(testSheetCellStyleToCss({ bold: true, italic: true, underline: true, backgroundColor: "#fef08a", textColor: "#dc2626", align: "center" })).toEqual({
      fontWeight: 700,
      fontStyle: "italic",
      textDecorationLine: "underline",
      backgroundColor: "#fef08a",
      color: "#dc2626",
      textAlign: "center",
    });
  });

  it("applies range formatting without polluting DB dirty counts, supports smart toggle, fill down, and undo/redo", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "conn-xl",
        name: "local-mysql",
        db_type: "mysql",
        host: "127.0.0.1",
        port: 3306,
        username: "root",
        password: "root",
        database: "taxi",
      },
    ];
    const queryStore = useQueryStore();
    const tabId = queryStore.createTab("conn-xl", "taxi");
    queryStore.tabs.find((t) => t.id === tabId)!.sql = "SELECT * FROM users;";

    vi.mocked(api.analyzeEditableQueryEditability).mockResolvedValue({
      editable: true,
      analysis: {
        tableName: "users",
        tableNameQuoted: false,
        selectStar: true,
        columns: [],
        distinct: false,
        allowInsert: true,
        allowDelete: true,
        allowInsertDelete: true,
      },
    } as never);
    vi.mocked(api.getColumns).mockResolvedValue([
      { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
      { name: "status", data_type: "varchar(32)", is_nullable: true, is_primary_key: false },
    ]);
    vi.mocked(api.listIndexes).mockResolvedValue([]);
    vi.mocked(api.executeMulti).mockResolvedValue([
      {
        columns: ["id", "status"],
        column_types: ["int", "varchar"],
        rows: [
          [1, "ACTIVE"],
          [2, "PENDING"],
          [3, "CLOSED"],
        ],
        affected_rows: 0,
        execution_time_ms: 2,
        sourceName: "users",
      },
    ]);

    const testSheetStore = useTestSheetStore();
    const session = (await testSheetStore.exportFromQueryTab(tabId))!;
    const section = session.sections[0]!;
    const visibleCols = testSheetStore.sectionVisibleColIndexes(section);
    const range = { anchor: { visRow: 0, visCol: 1 }, focus: { visRow: 2, visCol: 1 } };

    // Apply background fill + bold across rows 0..2 col 1
    testSheetStore.applyStyleToRange(session.id, section.id, range, visibleCols, { backgroundColor: "#fef08a" });
    testSheetStore.toggleStyleFlagOnRange(session.id, section.id, range, visibleCols, "bold");
    expect(section.cellStyles[0]?.[1]).toEqual({ backgroundColor: "#fef08a", bold: true });
    expect(section.cellStyles[2]?.[1]).toEqual({ backgroundColor: "#fef08a", bold: true });
    // Visual formatting must NOT create DB pending changes
    expect(sectionChangeCounts(section).total).toBe(0);

    // Smart toggle off when all selected cells are bold
    testSheetStore.toggleStyleFlagOnRange(session.id, section.id, range, visibleCols, "bold");
    expect(section.cellStyles[0]?.[1]?.bold).toBeUndefined();
    expect(section.cellStyles[0]?.[1]?.backgroundColor).toBe("#fef08a");

    // Fill down top row ("ACTIVE") across rows 0..2
    testSheetStore.fillDownRange(session.id, section.id, range, visibleCols);
    expect(section.dirtyRows[1]?.[1]).toBe("ACTIVE");
    expect(section.dirtyRows[2]?.[1]).toBe("ACTIVE");
    expect(sectionChangeCounts(section).updates).toBe(2);

    // Undo restores data, Redo reapplies
    expect(testSheetStore.undoSection(session.id, section.id)).toBe(true);
    expect(sectionChangeCounts(section).updates).toBe(0);
    expect(testSheetStore.redoSection(session.id, section.id)).toBe(true);
    expect(sectionChangeCounts(section).updates).toBe(2);

    // Clear formatting strips styles on the selected range
    testSheetStore.clearFormattingInRange(session.id, section.id, range, visibleCols);
    expect(section.cellStyles[0]).toBeUndefined();

    // Non-PK column visibility: PK column (0) stays locked visible; non-PK columns can be toggled & preset
    testSheetStore.setActiveSelection({
      sessionId: session.id,
      sectionId: section.id,
      anchor: { visRow: 0, visCol: 1 },
      focus: { visRow: 0, visCol: 1 },
    });
    testSheetStore.toggleSectionColumnVisibility(session.id, section.id, 0);
    expect(testSheetStore.sectionVisibleColIndexes(section)).toEqual([0, 1]);

    testSheetStore.applySectionColumnPreset(session.id, section.id, "only-pk");
    expect(section.userHiddenColumnIndexes).toEqual([1]);
    expect(testSheetStore.sectionVisibleColIndexes(section)).toEqual([0]);
    expect(testSheetStore.activeSelection?.focus.visCol).toBe(0);

    testSheetStore.applySectionColumnPreset(session.id, section.id, "invert");
    expect(section.userHiddenColumnIndexes).toEqual([]);
    expect(testSheetStore.sectionVisibleColIndexes(section)).toEqual([0, 1]);

    testSheetStore.toggleSectionColumnVisibility(session.id, section.id, 1);
    expect(section.userHiddenColumnIndexes).toEqual([1]);
    testSheetStore.applySectionColumnPreset(session.id, section.id, "all");
    expect(section.userHiddenColumnIndexes).toEqual([]);

    // Trailing blank row behavior: clearRangeValues on blank row is a no-op;
    // updateNewRowCell or pasteMatrix at workingRows.length + newRows.length appends draft rows.
    const blankRowIdx = section.workingRows.length + section.newRows.length;
    expect(testSheetStore.clearRangeValues(session.id, section.id, { anchor: { visRow: blankRowIdx, visCol: 0 }, focus: { visRow: blankRowIdx, visCol: 1 } }, [0, 1])).toBe(0);
    expect(section.newRows).toHaveLength(0);

    testSheetStore.updateNewRowCell(session.id, section.id, 0, 1, "DRAFT");
    expect(section.newRows).toEqual([[null, "DRAFT"]]);

    const nextBlankIdx = section.workingRows.length + section.newRows.length;
    testSheetStore.pasteMatrix(
      session.id,
      section.id,
      nextBlankIdx,
      0,
      [
        [10, "ROW-A"],
        [11, "ROW-B"],
      ],
      [0, 1],
    );
    expect(section.newRows).toEqual([
      [null, "DRAFT"],
      [10, "ROW-A"],
      [11, "ROW-B"],
    ]);
  });
});
