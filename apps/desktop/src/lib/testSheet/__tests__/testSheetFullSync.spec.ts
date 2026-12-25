import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { buildTestSheetFullSyncPlan, sectionFullSyncRowCount, sessionTotalFullSyncCount } from "@/lib/testSheet/testSheetImport";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    analyzeEditableQueryEditability: vi.fn(),
    executeMulti: vi.fn(),
    getColumns: vi.fn(),
    listIndexes: vi.fn(),
    prepareDataGridUpsertSteps: vi.fn(),
    executeUpsertInTransaction: vi.fn(),
  };
});

describe("Test Sheet Full Sync to DB (Update-or-Insert in Single Transaction)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("includes untouched working rows, edited rows, deleted rows, and new rows (with auto-PK) in one transactional full-sync plan", async () => {
    const connStore = useConnectionStore();
    const queryStore = useQueryStore();
    const sheetStore = useTestSheetStore();

    connStore.connections = [
      {
        id: "conn-fs",
        name: "MySQL",
        db_type: "mysql",
        host: "127.0.0.1",
        port: 3306,
        username: "root",
        database: "appdb",
      },
    ];

    vi.mocked(api.analyzeEditableQueryEditability).mockImplementation(async (sql) => {
      const table = sql.includes("facilities") ? "facilities" : "users";
      return {
        editable: true,
        analysis: { tableName: table, selectStar: true, distinct: false, columns: [] },
      } as never;
    });

    vi.mocked(api.getColumns).mockImplementation(async (_cid, _db, _schema, table) => {
      if (table === "facilities") {
        return [
          { name: "id", data_type: "varchar(36)", is_nullable: false, is_primary_key: true },
          { name: "title", data_type: "varchar(64)", is_nullable: false, is_primary_key: false },
        ];
      }
      return [
        { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
        { name: "name", data_type: "varchar(64)", is_nullable: false, is_primary_key: false },
      ];
    });
    vi.mocked(api.listIndexes).mockResolvedValue([]);

    vi.mocked(api.executeMulti).mockImplementation(async (_cid, _db, sql) => {
      if (sql.includes("facilities")) {
        return [
          {
            columns: ["id", "title"],
            column_types: ["varchar", "varchar"],
            rows: [["fac-1", "Gym"]],
            affected_rows: 0,
            execution_time_ms: 2,
          },
        ];
      }
      return [
        {
          columns: ["id", "name"],
          column_types: ["int", "varchar"],
          rows: [
            [1, "Alice"],
            [2, "Bob"],
            [3, "Carol"],
          ],
          affected_rows: 0,
          execution_time_ms: 2,
        },
      ];
    });

    const tabId = queryStore.createTab("conn-fs", "appdb", "Multi", "query", undefined, "SELECT * FROM users;\nSELECT * FROM facilities;");
    const session = (await sheetStore.exportFromQueryTab(tabId))!;
    const usersSec = session.sections[0]!;
    const facSec = session.sections[1]!;

    // Edit 1 row, mark 1 row deleted, leave row 0 ("Alice") untouched, and add 1 new row with empty PK
    sheetStore.setCellValue(session.id, usersSec.id, 1, 1, "Bob-Edited");
    sheetStore.toggleDeleteRow(session.id, usersSec.id, 2);
    sheetStore.addNewRow(session.id, usersSec.id, [null, "Dave"]);

    // facilities has NO edits at all (0 dirty changes), yet Full Sync still counts it!
    // Full Sync is pure Upsert: never emits DELETE statements.
    expect(sectionFullSyncRowCount(usersSec)).toEqual({ activeRows: 3, deletes: 0, total: 3 });
    expect(sectionFullSyncRowCount(facSec)).toEqual({ activeRows: 1, deletes: 0, total: 1 });
    expect(sessionTotalFullSyncCount(session)).toBe(4);

    vi.mocked(api.prepareDataGridUpsertSteps).mockImplementation(async (options) => ({
      steps: [
        ...options.deletedRows.map((idx) => ({
          primarySql: `DELETE FROM \`${options.tableMeta.tableName}\` WHERE \`id\` = ${options.rows[idx]?.[0]}`,
        })),
        ...options.newRows.map((row) => ({
          primarySql: `UPDATE \`${options.tableMeta.tableName}\` SET ... WHERE \`id\` = ${JSON.stringify(row[0])}`,
          existsSql: `SELECT 1 FROM \`${options.tableMeta.tableName}\` WHERE \`id\` = ${JSON.stringify(row[0])}`,
          fallbackInsertSql: `INSERT INTO \`${options.tableMeta.tableName}\` VALUES (${row.map((v) => JSON.stringify(v)).join(", ")})`,
        })),
      ],
    }));

    const plan = await buildTestSheetFullSyncPlan(session, [usersSec.id, facSec.id], connStore.getConfig("conn-fs"));

    expect(plan.mode).toBe("full-sync");
    expect(plan.hasValidationError).toBe(false);
    expect(plan.sections).toHaveLength(2);
    // users has 0 deletes + 3 active rows (1 untouched + 1 edited + 1 new with auto-PK=4)
    expect(plan.sections[0]!.upsertSteps).toHaveLength(3);
    expect(plan.sections[0]!.generatedPkEdits).toEqual({ 0: { 0: 4 } });
    // facilities untouched row still included!
    expect(plan.sections[1]!.upsertSteps).toHaveLength(1);

    vi.mocked(api.executeUpsertInTransaction).mockResolvedValue({
      columns: [],
      rows: [],
      affected_rows: 4,
      execution_time_ms: 8,
    });

    const outcome = await sheetStore.commitImport(session.id, plan);
    expect(outcome.affectedRows).toBe(4);
    expect(api.executeUpsertInTransaction).toHaveBeenCalledTimes(1);
    const txSteps = vi.mocked(api.executeUpsertInTransaction).mock.calls[0]![2];
    expect(txSteps).toHaveLength(4);
    expect(txSteps.every((step) => !step.primarySql?.startsWith("DELETE"))).toBe(true);

    // Auto-generated PK echoed back & highlighted, baseline & deletedRows stay intact (since Full Sync never deletes)
    expect(usersSec.workingRows).toEqual([
      [1, "Alice"],
      [2, "Bob-Edited"],
      [3, "Carol"],
      [4, "Dave"],
    ]);
    expect(usersSec.deletedRows).toEqual([2]);
    expect(usersSec.cellStyles[3]?.[0]).toEqual({ backgroundColor: "#a7f3d0", bold: true });
    expect(usersSec.baselineRows).toEqual([
      [1, "Alice"],
      [2, "Bob"],
      [3, "Carol"],
    ]);
  });
});
