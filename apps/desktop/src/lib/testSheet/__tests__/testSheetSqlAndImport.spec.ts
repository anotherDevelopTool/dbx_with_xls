import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { computed, nextTick, watch } from "vue";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { extractTestSheetStatements } from "@/lib/testSheet/testSheetSql";
import { buildTestSheetImportPlan, executeTestSheetImportPlan } from "@/lib/testSheet/testSheetImport";
import type { ConnectionConfig } from "@/types/database";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    analyzeEditableQueryEditability: vi.fn(),
    executeMulti: vi.fn(),
    getColumns: vi.fn(),
    listIndexes: vi.fn(),
    prepareDataGridSave: vi.fn(),
    executeInTransaction: vi.fn(),
  };
});

describe("Test Sheet SQL, Store, Import ordering, and Baseline Refresh", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("splits multi-statement SQL and derives section titles", () => {
    const stmts = extractTestSheetStatements("SELECT * FROM users LIMIT 10;\nSELECT * FROM facilities LIMIT 10;", "mysql");
    expect(stmts).toHaveLength(2);
    expect(stmts[0]?.title).toBe("users");
    expect(stmts[1]?.title).toBe("facilities");
  });

  it("exports multiple tables into one session, tracks edits/inserts/deletes, commits in custom order while keeping baseline, and supports diff + baseline refresh", async () => {
    const connectionStore = useConnectionStore();
    const conn: ConnectionConfig = {
      id: "conn-1",
      name: "local-mysql",
      db_type: "mysql",
      host: "127.0.0.1",
      port: 3306,
      username: "root",
      password: "root",
      database: "taxi",
    };
    connectionStore.connections = [conn];

    const queryStore = useQueryStore();
    const tabId = queryStore.createTab(conn.id, "taxi");
    const sourceTab = queryStore.tabs.find((t) => t.id === tabId)!;
    sourceTab.sql = "SELECT * FROM users LIMIT 10;\nSELECT * FROM facilities LIMIT 10;";

    vi.mocked(api.analyzeEditableQueryEditability).mockImplementation(async (sql) => {
      const tableName = sql.includes("facilities") ? "facilities" : "users";
      return {
        editable: true,
        analysis: {
          tableName,
          tableNameQuoted: false,
          selectStar: true,
          columns: [],
          distinct: false,
          allowInsert: true,
          allowDelete: true,
          allowInsertDelete: true,
        },
      } as never;
    });

    vi.mocked(api.getColumns).mockImplementation(async (_connId, _db, _schema, table) => [
      { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
      { name: "name", data_type: "varchar(64)", is_nullable: false, is_primary_key: false },
      ...(table === "facilities" ? [{ name: "city", data_type: "varchar(64)", is_nullable: true, is_primary_key: false }] : []),
    ]);
    vi.mocked(api.listIndexes).mockResolvedValue([]);

    let execCount = 0;
    vi.mocked(api.executeMulti).mockImplementation(async (_c, _d, sql) => {
      execCount += 1;
      if (sql.includes("users")) {
        // On diff (after export's first 2 calls), return updated row in DB
        const nameVal = execCount > 2 ? "Alice-DB" : "Alice";
        return [
          {
            columns: ["id", "name"],
            column_types: ["int", "varchar"],
            rows: [[1, nameVal]],
            affected_rows: 0,
            execution_time_ms: 4,
            sourceName: "users",
          },
        ];
      }
      return [
        {
          columns: ["id", "name", "city"],
          column_types: ["int", "varchar", "varchar"],
          rows: [
            [10, "HQ", "Tokyo"],
            [11, "Branch", "Osaka"],
          ],
          affected_rows: 0,
          execution_time_ms: 5,
          sourceName: "facilities",
        },
      ];
    });

    const testSheetStore = useTestSheetStore();
    const session = await testSheetStore.exportFromQueryTab(tabId);
    expect(session).not.toBeNull();
    expect(session!.sections).toHaveLength(2);
    expect(session!.sections[0]!.editability.editable).toBe(true);
    expect(session!.sections[1]!.editability.editable).toBe(true);

    // Edit cell on users, add row + delete row on facilities, and test matrix paste
    const usersSec = session!.sections[0]!;
    const facSec = session!.sections[1]!;

    testSheetStore.setCellValue(session!.id, usersSec.id, 0, 1, "Alice-Edited");
    testSheetStore.toggleDeleteRow(session!.id, facSec.id, 1);
    testSheetStore.pasteMatrix(session!.id, facSec.id, 2, 0, [[12, "NewSite", "Kyoto"]], [0, 1, 2]);
    expect(facSec.newRows).toEqual([[12, "NewSite", "Kyoto"]]);

    // Build import plan with reversed table submission order: facilities first, then users
    vi.mocked(api.prepareDataGridSave).mockImplementation(async (opts) => ({
      statements: [`/* ${opts.tableMeta.tableName} */`],
      rollbackStatements: [],
      keylessGuards: [],
    }));
    vi.mocked(api.executeInTransaction).mockResolvedValue({
      columns: [],
      rows: [],
      affected_rows: 3,
      execution_time_ms: 8,
    });

    const plan = await buildTestSheetImportPlan(session!, [facSec.id, usersSec.id], conn);
    expect(plan.sections.map((s) => s.tableName)).toEqual(["facilities", "users"]);
    expect(plan.totalStatements).toBe(2);

    await testSheetStore.commitImport(session!.id, plan);
    expect(api.executeInTransaction).toHaveBeenCalledWith("conn-1", "taxi", ["/* facilities */", "/* users */"], undefined, undefined, undefined);

    // Working rows updated and dirty flags cleared, while baselineRows stays at initial Export snapshot!
    expect(usersSec.workingRows).toEqual([[1, "Alice-Edited"]]);
    expect(usersSec.baselineRows).toEqual([[1, "Alice"]]);
    expect(usersSec.dirtyRows).toEqual({});
    expect(facSec.workingRows).toEqual([
      [10, "HQ", "Tokyo"],
      [12, "NewSite", "Kyoto"],
    ]);
    expect(facSec.baselineRows).toEqual([
      [10, "HQ", "Tokyo"],
      [11, "Branch", "Osaka"],
    ]);

    // Diff compares current displayed Sheet data ("Alice-Edited") vs latest DB ("Alice-DB")
    await testSheetStore.diffSession(session!.id);
    expect(session!.viewMode).toBe("diff");
    expect(usersSec.diff?.modifiedCount).toBe(1);
    expect(usersSec.diff?.rows[0]?.changes.name).toEqual({
      column: "name",
      oldValue: "Alice-Edited",
      newValue: "Alice-DB",
    });

    // Refresh baseline pulls latest DB ("Alice-DB") and resets diff to 0 changes
    await testSheetStore.refreshBaseline(session!.id);
    expect(usersSec.baselineRows).toEqual([[1, "Alice-DB"]]);
    expect(usersSec.diff?.modifiedCount).toBe(0);
    expect(usersSec.diff?.unchangedCount).toBe(1);

    // Ensure executeTestSheetImportPlan handles empty plan cleanly
    await expect(executeTestSheetImportPlan(session!, { sections: [], totalStatements: 0, hasValidationError: false })).resolves.toEqual({ affectedRows: 0 });
  });

  it("reactively transitions isExporting from true to false and populates sections through Vue proxy", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [
      {
        id: "conn-react",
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
    const tabId = queryStore.createTab("conn-react", "taxi");
    const sourceTab = queryStore.tabs.find((t) => t.id === tabId)!;
    sourceTab.sql = "SELECT * FROM users LIMIT 10;";

    vi.mocked(api.analyzeEditableQueryEditability).mockResolvedValue({
      editable: false,
      reason: "complex-source",
    } as never);

    let resolveQuery!: (val: unknown) => void;
    vi.mocked(api.executeMulti).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveQuery = resolve;
        }) as never,
    );

    const testSheetStore = useTestSheetStore();
    const observedStates: Array<{ isExporting: boolean | undefined; sectionCount: number }> = [];
    const trackedSession = computed(() => testSheetStore.getSessionForSourceTab(tabId));
    const stopWatch = watch(
      () => ({
        isExporting: trackedSession.value?.isExporting,
        sectionCount: trackedSession.value?.sections.length ?? 0,
      }),
      (next) => {
        observedStates.push(next);
      },
      { immediate: true },
    );

    const exportPromise = testSheetStore.exportFromQueryTab(tabId);
    await nextTick();
    expect(trackedSession.value?.isExporting).toBe(true);

    await vi.waitFor(() => {
      expect(typeof resolveQuery).toBe("function");
    });

    resolveQuery([
      {
        columns: ["id", "name"],
        column_types: ["int", "varchar"],
        rows: [[1, "Alice"]],
        affected_rows: 0,
        execution_time_ms: 3,
        sourceName: "users",
      },
    ]);

    await exportPromise;
    await nextTick();
    stopWatch();

    expect(trackedSession.value?.isExporting).toBe(false);
    expect(trackedSession.value?.sections).toHaveLength(1);
    expect(observedStates).toContainEqual({ isExporting: true, sectionCount: 0 });
    expect(observedStates[observedStates.length - 1]).toEqual({ isExporting: false, sectionCount: 1 });
  });
});
