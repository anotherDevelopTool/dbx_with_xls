import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useTestSheetStore } from "@/stores/testSheetStore";
import { buildTestSheetImportPlan } from "@/lib/testSheet/testSheetImport";
import { resolveFullSyncRowsWithAutoPrimaryKeys, resolveNewRowsWithAutoPrimaryKeys } from "@/lib/testSheet/testSheetPkGenerator";
import type { ConnectionConfig } from "@/types/database";
import type { TestSheetSection } from "@/types/testSheet";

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

function makeSection(overrides: Partial<TestSheetSection>): TestSheetSection {
  return {
    id: "sec-1",
    statementIndex: 0,
    sql: "SELECT * FROM t",
    executedSql: "SELECT * FROM t",
    title: "t",
    columns: ["id", "name"],
    columnTypes: ["varchar(36)", "varchar(64)"],
    hiddenColumnIndexes: [],
    userHiddenColumnIndexes: [],
    baselineRows: [],
    workingRows: [],
    dirtyRows: {},
    deletedRows: [],
    newRows: [],
    cellStyles: {},
    newRowStyles: {},
    columnWidths: {},
    customKeyColumns: [],
    executionTimeMs: 1,
    collapsed: false,
    heightPx: 200,
    editability: {
      editable: true,
      allowInsert: true,
      allowDelete: true,
      sourceColumns: ["id", "name"],
      tableMeta: {
        tableName: "t",
        primaryKeys: ["id"],
        columns: [
          { name: "id", data_type: "varchar(36)", is_nullable: false, is_primary_key: true },
          { name: "name", data_type: "varchar(64)", is_nullable: true },
        ],
      },
    },
    ...overrides,
  };
}

describe("Test Sheet Auto Primary Key Generation & Echo-back", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("generates hyphenated UUID v4 matching existing UUID PK format and preserves non-empty PKs", () => {
    const sec = makeSection({
      workingRows: [["003875e7-3e7b-4128-9aa4-356c90578545", "Existing"]],
      newRows: [
        [null, "Auto Row"],
        ["11111111-1111-4111-8111-111111111111", "Manual Row"],
        ["", "Blank String PK"],
      ],
    });

    const out = resolveNewRowsWithAutoPrimaryKeys(sec);
    expect(out.generatedCount).toBe(2);
    expect(out.resolvedNewRows[0]![0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(out.resolvedNewRows[1]![0]).toBe("11111111-1111-4111-8111-111111111111");
    expect(out.resolvedNewRows[2]![0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(out.resolvedNewRows[0]![0]).not.toBe(out.resolvedNewRows[2]![0]);
    expect(out.generatedPkEdits).toEqual({
      0: { 0: out.resolvedNewRows[0]![0] },
      2: { 0: out.resolvedNewRows[2]![0] },
    });
  });

  it("generates compact 32-char hex UUID, integer sequences, zero-padded IDs, and prefix+number IDs", () => {
    // Compact uppercase 32-char hex
    const compactSec = makeSection({
      workingRows: [["003875E73E7B41289AA4356C90578545", "A"]],
      newRows: [[null, "B"]],
    });
    const compactOut = resolveNewRowsWithAutoPrimaryKeys(compactSec);
    expect(compactOut.resolvedNewRows[0]![0]).toMatch(/^[0-9A-F]{32}$/);

    // Integer sequence
    const intSec = makeSection({
      columnTypes: ["int", "varchar(64)"],
      workingRows: [
        [10, "Ten"],
        [12, "Twelve"],
      ],
      newRows: [
        [null, "Next1"],
        [null, "Next2"],
      ],
      editability: {
        editable: true,
        allowInsert: true,
        allowDelete: true,
        sourceColumns: ["id", "name"],
        tableMeta: {
          tableName: "t",
          primaryKeys: ["id"],
          columns: [
            { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
            { name: "name", data_type: "varchar(64)", is_nullable: true },
          ],
        },
      },
    });
    const intOut = resolveNewRowsWithAutoPrimaryKeys(intSec);
    expect(intOut.resolvedNewRows.map((r) => r[0])).toEqual([13, 14]);

    // Zero-padded numeric string
    const padSec = makeSection({
      workingRows: [["0008", "Eight"]],
      newRows: [[null, "Nine"]],
    });
    expect(resolveNewRowsWithAutoPrimaryKeys(padSec).resolvedNewRows[0]![0]).toBe("0009");

    // Prefix + number
    const prefixSec = makeSection({
      workingRows: [
        ["FAC_004", "A"],
        ["FAC_009", "B"],
      ],
      newRows: [[null, "C"]],
    });
    expect(resolveNewRowsWithAutoPrimaryKeys(prefixSec).resolvedNewRows[0]![0]).toBe("FAC_010");
  });

  it("echoes auto-generated PK back into Sheet workingRows and highlights it after commitImport", async () => {
    const connectionStore = useConnectionStore();
    const conn: ConnectionConfig = {
      id: "conn-pk",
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
    queryStore.tabs.find((t) => t.id === tabId)!.sql = "SELECT * FROM facilities;";

    vi.mocked(api.analyzeEditableQueryEditability).mockResolvedValue({
      editable: true,
      analysis: {
        tableName: "facilities",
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
      { name: "facility_id", data_type: "varchar(36)", is_nullable: false, is_primary_key: true },
      { name: "facility_name", data_type: "varchar(64)", is_nullable: true, is_primary_key: false },
    ]);
    vi.mocked(api.listIndexes).mockResolvedValue([]);
    vi.mocked(api.executeMulti).mockResolvedValue([
      {
        columns: ["facility_id", "facility_name"],
        column_types: ["varchar(36)", "varchar(64)"],
        rows: [["003875e7-3e7b-4128-9aa4-356c90578545", "Existing Hospital"]],
        affected_rows: 0,
        execution_time_ms: 2,
        sourceName: "facilities",
      },
    ]);

    const testSheetStore = useTestSheetStore();
    const session = (await testSheetStore.exportFromQueryTab(tabId))!;
    const section = session.sections[0]!;

    // Append row with empty PK
    testSheetStore.addNewRow(session.id, section.id, [null, "New Clinic"]);

    vi.mocked(api.prepareDataGridSave).mockImplementation(async (opts) => {
      const generatedPk = opts.newRows[0]?.[0];
      return {
        statements: [`INSERT INTO facilities (facility_id, facility_name) VALUES ('${String(generatedPk)}', 'New Clinic')`],
        rollbackStatements: [],
        keylessGuards: [],
      };
    });
    vi.mocked(api.executeInTransaction).mockResolvedValue({
      columns: [],
      rows: [],
      affected_rows: 1,
      execution_time_ms: 4,
    });

    const plan = await buildTestSheetImportPlan(session, [section.id], conn);
    const generatedId = plan.sections[0]?.generatedPkEdits?.[0]?.[0];
    expect(typeof generatedId).toBe("string");
    expect(String(generatedId)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(plan.sections[0]?.statements[0]).toContain(String(generatedId));

    await testSheetStore.commitImport(session.id, plan);

    expect(section.newRows).toEqual([]);
    expect(section.workingRows).toEqual([
      ["003875e7-3e7b-4128-9aa4-356c90578545", "Existing Hospital"],
      [generatedId, "New Clinic"],
    ]);
    // Auto-generated PK cell in the committed row is highlighted
    expect(section.cellStyles[1]?.[0]).toEqual({
      backgroundColor: "#a7f3d0",
      bold: true,
    });
  });

  it("infers Snowflake BigInt, ULID, prefix+UUID, date+sequence, fixed-length codes, and majority-matched UUIDs", () => {
    // 1. Snowflake / 19-digit BigInt
    const snowSec = makeSection({
      columnTypes: ["bigint", "varchar(64)"],
      workingRows: [
        ["1735045470123456789", "A"],
        ["1735045470123456790", "B"],
      ],
      newRows: [[null, "C"]],
    });
    expect(resolveNewRowsWithAutoPrimaryKeys(snowSec).resolvedNewRows[0]![0]).toBe("1735045470123456791");

    // 2. ULID
    const ulidSec = makeSection({
      workingRows: [["01ARZ3NDEKTSV4RRFFQ69G5FAV", "A"]],
      newRows: [[null, "B"]],
    });
    expect(resolveNewRowsWithAutoPrimaryKeys(ulidSec).resolvedNewRows[0]![0]).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    // 3. Prefix + UUID
    const prefixUuidSec = makeSection({
      columnTypes: ["varchar(64)", "varchar(64)"],
      workingRows: [["usr_003875e7-3e7b-4128-9aa4-356c90578545", "A"]],
      newRows: [[null, "B"]],
      editability: {
        editable: true,
        allowInsert: true,
        allowDelete: true,
        sourceColumns: ["id", "name"],
        tableMeta: {
          tableName: "t",
          primaryKeys: ["id"],
          columns: [
            { name: "id", data_type: "varchar(64)", is_nullable: false, is_primary_key: true },
            { name: "name", data_type: "varchar(64)", is_nullable: true },
          ],
        },
      },
    });
    expect(resolveNewRowsWithAutoPrimaryKeys(prefixUuidSec).resolvedNewRows[0]![0]).toMatch(/^usr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    // 4. Date + sequence
    const dateSeqSec = makeSection({
      workingRows: [
        ["ORD-20261224-001", "A"],
        ["ORD-20261224-009", "B"],
      ],
      newRows: [[null, "C"]],
    });
    expect(resolveNewRowsWithAutoPrimaryKeys(dateSeqSec).resolvedNewRows[0]![0]).toBe("ORD-20261224-010");

    // 5. Fixed-length uppercase random code
    const codeSec = makeSection({
      workingRows: [
        ["AB12CD34EF", "A"],
        ["ZX98CV76BN", "B"],
      ],
      newRows: [[null, "C"]],
    });
    expect(resolveNewRowsWithAutoPrimaryKeys(codeSec).resolvedNewRows[0]![0]).toMatch(/^[A-Z0-9]{10}$/);

    // 6. Majority match (4 UUIDs + 1 legacy outlier)
    const noisyUuidSec = makeSection({
      workingRows: [
        ["003875e7-3e7b-4128-9aa4-356c90578545", "1"],
        ["113875e7-3e7b-4128-9aa4-356c90578545", "2"],
        ["223875e7-3e7b-4128-9aa4-356c90578545", "3"],
        ["333875e7-3e7b-4128-9aa4-356c90578545", "4"],
        ["legacy-row", "5"],
      ],
      newRows: [[null, "New"]],
    });
    expect(resolveNewRowsWithAutoPrimaryKeys(noisyUuidSec).resolvedNewRows[0]![0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("fills empty PKs in both workingRows and newRows during Full Sync", () => {
    const sec = makeSection({
      workingRows: [
        ["003875e7-3e7b-4128-9aa4-356c90578545", "Keep"],
        ["", "Cleared Working Row"],
      ],
      newRows: [[null, "New Row"]],
    });
    const out = resolveFullSyncRowsWithAutoPrimaryKeys(sec, [...sec.workingRows, ...sec.newRows], [0, 1]);
    expect(out.generatedCount).toBe(2);
    expect(out.resolvedRows[0]![0]).toBe("003875e7-3e7b-4128-9aa4-356c90578545");
    expect(out.resolvedRows[1]![0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(out.resolvedRows[2]![0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(out.generatedWorkingPkEdits).toEqual({ 1: { 0: out.resolvedRows[1]![0] } });
    expect(out.generatedNewPkEdits).toEqual({ 0: { 0: out.resolvedRows[2]![0] } });
  });
});
