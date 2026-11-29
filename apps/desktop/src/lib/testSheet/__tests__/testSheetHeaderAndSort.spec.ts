import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { resolveSectionColumnsMetadata } from "@/lib/testSheet/testSheetHeader";
import { getSectionPrimaryKeyColumnIndexes, getSectionWorkingRowOrder, readSectionVisualCell, readSectionVisualCellStyle, resolveSectionVisualRow, serializeVisualRangeToTsv } from "@/lib/testSheet/testSheetSelection";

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

describe("Test Sheet Column Header Metadata (Comments & Lengths) and Sorting", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("populates column comments (logical names) and field lengths from table metadata on export", async () => {
    const connStore = useConnectionStore();
    const queryStore = useQueryStore();
    const sheetStore = useTestSheetStore();

    connStore.connections.push({
      id: "conn-1",
      name: "MySQL",
      db_type: "mysql",
      host: "127.0.0.1",
      port: 3306,
      username: "root",
      database: "appdb",
    });

    vi.mocked(api.analyzeEditableQueryEditability).mockResolvedValue({
      editable: true,
      analysis: {
        tableName: "users",
        selectStar: true,
        distinct: false,
        columns: [],
      },
    } as Awaited<ReturnType<typeof api.analyzeEditableQueryEditability>>);

    vi.mocked(api.getColumns).mockResolvedValue([
      { name: "id", data_type: "bigint", is_nullable: false, is_primary_key: true, comment: "用户ID" },
      { name: "name", data_type: "varchar", character_maximum_length: 128, is_nullable: false, is_primary_key: false, comment: "用户名称" },
      { name: "balance", data_type: "decimal", numeric_precision: 12, numeric_scale: 2, is_nullable: true, is_primary_key: false, comment: "账户余额" },
    ]);
    vi.mocked(api.listIndexes).mockResolvedValue([]);

    vi.mocked(api.executeMulti).mockResolvedValue([
      {
        columns: ["id", "name", "balance"],
        column_types: ["bigint", "varchar", "decimal"],
        rows: [
          [10, "Bob", "12.50"],
          [2, "Alice", "100.00"],
          [1, "Carol", null],
        ],
        affected_rows: 0,
        execution_time_ms: 4,
      },
    ]);

    const tabId = queryStore.createTab("conn-1", "appdb", "Query 1", "query", undefined, "SELECT * FROM users;");
    const session = await sheetStore.exportFromQueryTab(tabId);
    expect(session).not.toBeNull();
    const section = session!.sections[0]!;

    expect(section.columnComments).toEqual(["用户ID", "用户名称", "账户余额"]);
    expect(section.columnTypeLabels).toEqual(["bigint", "varchar(128)", "decimal(12,2)"]);

    const pkSet = getSectionPrimaryKeyColumnIndexes(section);
    const meta = resolveSectionColumnsMetadata(section, pkSet, { databaseType: "mysql" });
    expect(meta.map((m) => ({ name: m.name, type: m.displayType, comment: m.comment, isPk: m.isPk, nullability: m.nullability }))).toEqual([
      { name: "id", type: "bigint", comment: "用户ID", isPk: true, nullability: "required" },
      { name: "name", type: "varchar(128)", comment: "用户名称", isPk: false, nullability: "required" },
      { name: "balance", type: "decimal(12,2)", comment: "账户余额", isPk: false, nullability: "nullable" },
    ]);
  });

  it("populates column comments and field lengths even for read-only JOIN / aggregation queries", async () => {
    const connStore = useConnectionStore();
    const queryStore = useQueryStore();
    const sheetStore = useTestSheetStore();

    connStore.connections.push({
      id: "conn-ro",
      name: "MySQL",
      db_type: "mysql",
      host: "127.0.0.1",
      port: 3306,
      username: "root",
      database: "appdb",
    });

    vi.mocked(api.analyzeEditableQueryEditability).mockResolvedValue({
      editable: false,
      reason: "complex-source",
    } as Awaited<ReturnType<typeof api.analyzeEditableQueryEditability>>);

    vi.mocked(api.getColumns).mockImplementation(async (_cid, _db, _schema, tableName) => {
      if (tableName === "orders") {
        return [
          { name: "order_no", data_type: "varchar", character_maximum_length: 32, is_nullable: false, is_primary_key: true, comment: "订单编号" },
          { name: "user_id", data_type: "bigint", is_nullable: false, is_primary_key: false, comment: "用户ID" },
        ];
      }
      return [
        { name: "id", data_type: "bigint", is_nullable: false, is_primary_key: true, comment: "用户ID" },
        { name: "user_name", data_type: "varchar", character_maximum_length: 64, is_nullable: false, is_primary_key: false, comment: "客户姓名" },
      ];
    });

    vi.mocked(api.executeMulti).mockResolvedValue([
      {
        columns: ["order_no", "user_name"],
        column_types: ["varchar", "varchar"],
        rows: [["ORD-1", "Alice"]],
        affected_rows: 0,
        execution_time_ms: 5,
      },
    ]);

    const tabId = queryStore.createTab("conn-ro", "appdb", "Join Query", "query", undefined, "SELECT o.order_no, u.user_name FROM orders o JOIN users u ON o.user_id = u.id;");
    const session = await sheetStore.exportFromQueryTab(tabId);
    const section = session!.sections[0]!;
    expect(section.editability.editable).toBe(false);
    expect(section.columnComments).toEqual(["订单编号", "客户姓名"]);
    expect(section.columnTypeLabels).toEqual(["varchar(32)", "varchar(64)"]);
  });

  it("sorts workingRows numerically/alphabetically while mapping edits, highlights, copy TSV, deletes, and clearing sort cleanly", async () => {
    const connStore = useConnectionStore();
    const queryStore = useQueryStore();
    const sheetStore = useTestSheetStore();

    connStore.connections.push({
      id: "conn-2",
      name: "Postgres",
      db_type: "postgres",
      host: "127.0.0.1",
      port: 5432,
      username: "postgres",
      database: "postgres",
    });

    vi.mocked(api.analyzeEditableQueryEditability).mockResolvedValue({
      editable: true,
      analysis: {
        tableName: "items",
        selectStar: true,
        distinct: false,
        columns: [],
      },
    } as Awaited<ReturnType<typeof api.analyzeEditableQueryEditability>>);

    vi.mocked(api.getColumns).mockResolvedValue([
      { name: "id", data_type: "integer", is_nullable: false, is_primary_key: true, comment: "主键" },
      { name: "title", data_type: "character varying", character_maximum_length: 50, is_nullable: true, is_primary_key: false, comment: "标题" },
    ]);
    vi.mocked(api.listIndexes).mockResolvedValue([]);
    vi.mocked(api.executeMulti).mockResolvedValue([
      {
        columns: ["id", "title"],
        column_types: ["integer", "character varying"],
        rows: [
          [10, "Zebra"],
          [2, "Alpha"],
          [100, "Mango"],
        ],
        affected_rows: 0,
        execution_time_ms: 2,
      },
    ]);

    const tabId = queryStore.createTab("conn-2", "postgres", "Items", "query", "public", "SELECT * FROM items;");
    const session = (await sheetStore.exportFromQueryTab(tabId))!;
    const section = session.sections[0]!;

    // Sort by numeric id ascending -> row order [1 (id=2), 0 (id=10), 2 (id=100)]
    sheetStore.sortSectionColumn(session.id, section.id, "id", 0, "asc", "integer");
    expect(getSectionWorkingRowOrder(section)).toEqual([1, 0, 2]);
    expect(resolveSectionVisualRow(section, 0)).toEqual({ kind: "existing", index: 1 });
    expect(readSectionVisualCell(section, 0, 0)).toBe(2);
    expect(readSectionVisualCell(section, 1, 0)).toBe(10);
    expect(readSectionVisualCell(section, 2, 0)).toBe(100);

    // Highlight visual row 0 (canonical row 1, id=2) and edit its title via pasteMatrix
    sheetStore.applyStyleToRange(session.id, section.id, { anchor: { visRow: 0, visCol: 0 }, focus: { visRow: 0, visCol: 1 } }, [0, 1], { backgroundColor: "#fef08a" });
    sheetStore.pasteMatrix(session.id, section.id, 0, 1, [["Alpha-Updated"]], [0, 1]);

    // Style & dirty edit landed on canonical index 1, not index 0!
    expect(section.cellStyles[1]?.[1]?.backgroundColor).toBe("#fef08a");
    expect(section.dirtyRows[1]?.[1]).toBe("Alpha-Updated");
    expect(section.dirtyRows[0]).toBeUndefined();
    expect(readSectionVisualCellStyle(section, 0, 1)?.backgroundColor).toBe("#fef08a");

    // Copy range copies in current visual sorted order
    expect(serializeVisualRangeToTsv(section, [0, 1], { minRow: 0, maxRow: 1, minCol: 0, maxCol: 1 })).toBe("2\tAlpha-Updated\n10\tZebra");

    // Delete visual row 2 (canonical index 2, id=100)
    sheetStore.deleteRowsInVisualRange(session.id, section.id, { anchor: { visRow: 2, visCol: 0 }, focus: { visRow: 2, visCol: 0 } });
    expect(section.deletedRows).toEqual([2]);

    // Clear sort -> back to original canonical row order [0, 1, 2], edits & styles preserved
    sheetStore.sortSectionColumn(session.id, section.id, null, null, null);
    expect(getSectionWorkingRowOrder(section)).toEqual([0, 1, 2]);
    expect(readSectionVisualCell(section, 1, 1)).toBe("Alpha-Updated");
    expect(readSectionVisualCellStyle(section, 1, 1)?.backgroundColor).toBe("#fef08a");
  });
});
