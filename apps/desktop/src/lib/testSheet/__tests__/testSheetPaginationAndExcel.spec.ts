import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useTestSheetStore } from "@/stores/testSheetStore";

const apiMocks = vi.hoisted(() => ({
  analyzeEditableQueryEditability: vi.fn(),
  executeMulti: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  excelComExport: vi.fn(),
  excelComRead: vi.fn(),
  getColumns: vi.fn(),
  listIndexes: vi.fn(),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    analyzeEditableQueryEditability: apiMocks.analyzeEditableQueryEditability,
    executeMulti: apiMocks.executeMulti,
    prepareQueryPaginationExecutionPlan: apiMocks.prepareQueryPaginationExecutionPlan,
    excelComExport: apiMocks.excelComExport,
    excelComRead: apiMocks.excelComRead,
    getColumns: apiMocks.getColumns,
    listIndexes: apiMocks.listIndexes,
  };
});

describe("Test Sheet Pagination, Excel No-Merge Import, and Dynamic Sections", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();

    apiMocks.analyzeEditableQueryEditability.mockResolvedValue({
      editable: true,
      analysis: {
        tableName: "users",
        schema: "public",
        selectStar: false,
        distinct: false,
        columns: [
          { resultName: "id", sourceName: "id", star: false, expression: "id" },
          { resultName: "name", sourceName: "name", star: false, expression: "name" },
        ],
      },
    });
    apiMocks.prepareQueryPaginationExecutionPlan.mockImplementation(async (opts: { pagination: { limit: number; offset: number } }) => ({
      sqlToExecute: `SELECT id, name FROM users LIMIT ${opts.pagination.limit} OFFSET ${opts.pagination.offset}`,
      pageProbeSql: `SELECT id, name FROM users LIMIT ${opts.pagination.limit + 1} OFFSET ${opts.pagination.offset}`,
      countSql: `SELECT COUNT(*) FROM users`,
      useAgentResultSession: false,
    }));
    apiMocks.getColumns.mockImplementation(async (_connId: string, _db: string, _schema: string, tableName: string) => {
      if (tableName === "products") {
        return [
          { name: "sku", data_type: "varchar", is_nullable: false, is_primary_key: true },
          { name: "title", data_type: "varchar", is_nullable: true, is_primary_key: false },
        ];
      }
      return [
        { name: "id", data_type: "int4", is_nullable: false, is_primary_key: true },
        { name: "name", data_type: "varchar", is_nullable: true, is_primary_key: false },
      ];
    });
    apiMocks.listIndexes.mockResolvedValue([]);
  });

  it("extracts paginated pages (default 100), navigates pages, allows unrestricted newRows, exports only current page, and replaces/creates sections from Excel", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "conn-pg",
        name: "Local PG",
        db_type: "postgres",
        driver_profile: "postgres",
        database: "appdb",
        schema: "public",
        host: "localhost",
        port: 5432,
        username: "postgres",
      } as never,
    ];

    const queryStore = useQueryStore();
    queryStore.tabs = [
      {
        id: "tab-1",
        mode: "query",
        title: "Query 1",
        connectionId: "conn-pg",
        database: "appdb",
        schema: "public",
        sql: "SELECT id, name FROM users",
        isExecuting: false,
      } as never,
    ];

    // Return 101 rows on page 1 to trigger hasMorePages = true while capping workingRows at 100,
    // followed by countSql returning 250 total rows -> 3 total pages.
    const page1ProbeRows = Array.from({ length: 101 }, (_, i) => [i + 1, `User ${i + 1}`]);
    apiMocks.executeMulti
      .mockResolvedValueOnce([
        {
          columns: ["id", "name"],
          column_types: ["int4", "varchar"],
          rows: page1ProbeRows,
          affected_rows: 101,
          execution_time_ms: 5,
        },
      ])
      .mockResolvedValueOnce([
        {
          columns: ["count"],
          column_types: ["int8"],
          rows: [[250]],
          affected_rows: 1,
          execution_time_ms: 2,
        },
      ]);

    const store = useTestSheetStore();
    const session = await store.exportFromQueryTab("tab-1");
    expect(session).toBeTruthy();
    expect(session!.pageSize).toBe(100);
    expect(session!.sections).toHaveLength(1);

    const sec = session!.sections[0]!;
    expect(sec.page).toBe(1);
    expect(sec.hasMorePages).toBe(true);
    expect(sec.totalRows).toBe(250);
    expect(sec.totalPages).toBe(3);
    expect(sec.workingRows).toHaveLength(100);

    // Appending rows can exceed pageSize without restriction.
    for (let i = 0; i < 5; i += 1) {
      store.addNewRow(session!.id, sec.id);
    }
    expect(sec.newRows).toHaveLength(5);

    // Exporting to Excel sends only currently displayed rows (100 workingRows + 5 newRows), skipping page 2+.
    apiMocks.excelComExport.mockResolvedValueOnce({
      workbookName: "Book1.xlsx",
      sheetName: "Sheet1",
      createdNewSheet: false,
      tablesWritten: 1,
      rowsWritten: 105,
    });
    await store.exportSessionToExcelCom(session!.id);
    expect(apiMocks.excelComExport).toHaveBeenCalledTimes(1);
    expect(apiMocks.excelComExport.mock.calls[0]![0].tables[0].rows).toHaveLength(105);

    // Navigating to page 2 loads page 2 rows.
    apiMocks.executeMulti.mockResolvedValueOnce([
      {
        columns: ["id", "name"],
        column_types: ["int4", "varchar"],
        rows: [[101, "User 101"]],
        affected_rows: 1,
        execution_time_ms: 3,
      },
    ]);
    await store.loadSectionPage(session!.id, sec.id, 2);
    expect(sec.page).toBe(2);
    expect(sec.hasMorePages).toBe(false);
    expect(sec.workingRows).toEqual([[101, "User 101"]]);

    // Reading from Excel replaces existing section completely (no merge) and dynamically creates extraTables.
    apiMocks.excelComRead.mockResolvedValueOnce({
      workbookName: "Book1.xlsx",
      sheetName: "Sheet1",
      tables: [
        {
          sectionId: sec.id,
          tableName: "users",
          matchedColumns: ["id", "name"],
          rows: [
            [1, "Excel Only 1"],
            [2, "Excel Only 2"],
          ],
          headerRow: 3,
          dataStartRow: 5,
          dataColOffset: 2,
        },
      ],
      extraTables: [
        {
          tableName: "products",
          title: "Catalog",
          columns: ["sku", "title"],
          columnTypes: ["varchar", "varchar"],
          rows: [["SKU-1", "Mouse"]],
          headerRow: 10,
          dataStartRow: 12,
          dataColOffset: 2,
        },
      ],
      unmatchedTables: [],
    });

    await store.importFromExcelCom(session!.id);
    expect(sec.workingRows).toEqual([
      [1, "Excel Only 1"],
      [2, "Excel Only 2"],
    ]);
    expect(sec.newRows).toEqual([]);
    expect(session!.sections).toHaveLength(2);
    expect(session!.sections[1]!.title).toBe("products (Catalog)");
    expect(session!.sections[1]!.workingRows).toEqual([["SKU-1", "Mouse"]]);
    expect(session!.sections[1]!.editability.editable).toBe(true);
  });

  it("computes totalRows, totalPages, and hasMorePages when backend omits pageProbeSql and returns an exact full page", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "conn-mysql",
        name: "Local MySQL",
        db_type: "mysql",
        driver_profile: "mysql",
        database: "appdb",
        host: "localhost",
        port: 3306,
        username: "root",
      } as never,
    ];

    const queryStore = useQueryStore();
    queryStore.tabs = [
      {
        id: "tab-mysql",
        mode: "query",
        title: "MySQL Query",
        connectionId: "conn-mysql",
        database: "appdb",
        sql: "SELECT id, name FROM users",
        isExecuting: false,
      } as never,
    ];

    // Real Rust build_query_pagination_execution_plan omits pageProbeSql and sets sqlToExecute with LIMIT 100.
    apiMocks.prepareQueryPaginationExecutionPlan.mockImplementation(async (opts: { pagination: { limit: number; offset: number } }) => ({
      sqlToExecute: `SELECT id, name FROM users LIMIT ${opts.pagination.limit} OFFSET ${opts.pagination.offset}`,
      pageSql: `SELECT id, name FROM users LIMIT ${opts.pagination.limit} OFFSET ${opts.pagination.offset}`,
      pageLimit: opts.pagination.limit,
      pageOffset: opts.pagination.offset,
      countSql: `SELECT COUNT(*) FROM users`,
      useAgentResultSession: false,
    }));

    apiMocks.executeMulti.mockImplementation(async (_connId: string, _db: string, sql: string) => {
      if (sql.includes("COUNT(*)")) {
        return [{ columns: ["COUNT(*)"], rows: [[250]], affected_rows: 0, execution_time_ms: 1 }];
      }
      if (sql.includes("OFFSET 100")) {
        return [
          {
            columns: ["id", "name"],
            column_types: ["int", "varchar"],
            rows: Array.from({ length: 100 }, (_, i) => [i + 101, `u${i + 101}`]),
            affected_rows: 0,
            execution_time_ms: 2,
          },
        ];
      }
      return [
        {
          columns: ["id", "name"],
          column_types: ["int", "varchar"],
          rows: Array.from({ length: 100 }, (_, i) => [i + 1, `u${i + 1}`]),
          affected_rows: 0,
          execution_time_ms: 2,
        },
      ];
    });

    const store = useTestSheetStore();
    const session = await store.exportFromQueryTab("tab-mysql");
    expect(session).not.toBeNull();
    const sec = session!.sections[0]!;
    expect(sec.workingRows).toHaveLength(100);
    expect(sec.page).toBe(1);
    expect(sec.totalRows).toBe(250);
    expect(sec.totalPages).toBe(3);
    expect(sec.hasMorePages).toBe(true);

    // Navigating to page 2 reuses knownTotalRows without re-running COUNT(*)
    const countCallsBefore = apiMocks.executeMulti.mock.calls.filter((c) => String(c[2]).includes("COUNT(*)")).length;
    await store.loadSectionPage(session!.id, sec.id, 2);
    const countCallsAfter = apiMocks.executeMulti.mock.calls.filter((c) => String(c[2]).includes("COUNT(*)")).length;
    expect(countCallsAfter).toBe(countCallsBefore);
    expect(sec.page).toBe(2);
    expect(sec.totalPages).toBe(3);
    expect(sec.hasMorePages).toBe(true);
    expect(sec.workingRows[0]).toEqual([101, "u101"]);
  });
});
