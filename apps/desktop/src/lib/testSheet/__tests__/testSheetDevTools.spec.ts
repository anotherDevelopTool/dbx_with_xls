import { describe, expect, it } from "vitest";
import { buildCascadeClonePlan, buildLinkedOverlayQuerySql, collectPaginatedLinkedTargets, computeLinkedRowsMap, dedupeOverlayRows, inferTestSheetRelations } from "@/lib/testSheet/testSheetRelations";
import { createSnapshotFromSession } from "@/lib/testSheet/testSheetSnapshots";
import { buildDiffEvidenceHtml, buildDiffEvidenceMarkdown } from "@/lib/testSheet/testSheetDiffExport";
import { generateSmartFillValue, maskAddressValue, maskEmailValue, maskNameValue, maskPhoneValue } from "@/lib/testSheet/testSheetSmartFill";
import { isStatusLikeColumn, resolveStatusIconMeta } from "@/lib/testSheet/testSheetStatusIcon";
import type { TestSheetSection, TestSheetSession } from "@/types/testSheet";

function makeSection(overrides: Partial<TestSheetSection>): TestSheetSection {
  return {
    id: "sec-1",
    statementIndex: 0,
    sql: "SELECT * FROM orders",
    executedSql: "SELECT * FROM orders",
    title: "orders",
    columns: ["ORDER_ID", "FACILITY_ID", "ORDER_STATUS"],
    columnTypes: ["varchar(36)", "varchar(36)", "tinyint"],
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
      sourceColumns: ["ORDER_ID", "FACILITY_ID", "ORDER_STATUS"],
      tableMeta: {
        tableName: "orders",
        primaryKeys: ["ORDER_ID"],
        columns: [
          { name: "ORDER_ID", data_type: "varchar(36)", is_nullable: false, is_primary_key: true },
          { name: "FACILITY_ID", data_type: "varchar(36)", is_nullable: true, is_primary_key: false },
          { name: "ORDER_STATUS", data_type: "tinyint", is_nullable: true, is_primary_key: false },
        ],
      },
    },
    ...overrides,
  };
}

describe("Test Sheet Dev/QA Productivity Extensions", () => {
  const sourceSql = `
    SELECT * FROM orders o
    INNER JOIN order_send_drivers osd ON osd.ORDER_ID = o.ORDER_ID
    LEFT JOIN facilities fac ON fac.FACILITY_ID = o.FACILITY_ID
  `;

  function makeLinkedSession(): TestSheetSession {
    const orders = makeSection({
      id: "sec-orders",
      title: "orders",
      workingRows: [
        ["003875e7-3e7b-4128-9aa4-356c90578545", "fac-1", 2],
        ["113875e7-3e7b-4128-9aa4-356c90578545", "fac-2", 9],
      ],
    });
    const osd = makeSection({
      id: "sec-osd",
      title: "order_send_drivers",
      columns: ["OSD_ID", "ORDER_ID", "DRIVER_ID"],
      columnTypes: ["varchar(36)", "varchar(36)", "varchar(36)"],
      workingRows: [
        ["aa3875e7-3e7b-4128-9aa4-356c90578545", "003875e7-3e7b-4128-9aa4-356c90578545", "drv-1"],
        ["bb3875e7-3e7b-4128-9aa4-356c90578545", "003875e7-3e7b-4128-9aa4-356c90578545", "drv-2"],
        ["cc3875e7-3e7b-4128-9aa4-356c90578545", "113875e7-3e7b-4128-9aa4-356c90578545", "drv-3"],
      ],
      editability: {
        editable: true,
        allowInsert: true,
        allowDelete: true,
        sourceColumns: ["OSD_ID", "ORDER_ID", "DRIVER_ID"],
        tableMeta: {
          tableName: "order_send_drivers",
          primaryKeys: ["OSD_ID"],
          columns: [
            { name: "OSD_ID", data_type: "varchar(36)", is_nullable: false, is_primary_key: true },
            { name: "ORDER_ID", data_type: "varchar(36)", is_nullable: false, is_primary_key: false },
            { name: "DRIVER_ID", data_type: "varchar(36)", is_nullable: false, is_primary_key: false },
          ],
        },
      },
    });
    const facilities = makeSection({
      id: "sec-fac",
      title: "facilities",
      columns: ["FACILITY_ID", "FACILITY_NAME"],
      columnTypes: ["varchar(36)", "varchar(64)"],
      workingRows: [
        ["fac-1", "Tokyo Clinic"],
        ["fac-2", "Osaka Clinic"],
      ],
      editability: {
        editable: true,
        allowInsert: true,
        allowDelete: true,
        sourceColumns: ["FACILITY_ID", "FACILITY_NAME"],
        tableMeta: {
          tableName: "facilities",
          primaryKeys: ["FACILITY_ID"],
          columns: [
            { name: "FACILITY_ID", data_type: "varchar(36)", is_nullable: false, is_primary_key: true },
            { name: "FACILITY_NAME", data_type: "varchar(64)", is_nullable: true, is_primary_key: false },
          ],
        },
      },
    });
    return {
      id: "sess-1",
      sourceTabId: "tab-1",
      sourceTitle: "test_query.sql",
      sourceSql,
      connectionId: "conn-1",
      database: "taxi",
      exportedAt: Date.now(),
      viewMode: "sheet",
      isExporting: false,
      isDiffing: false,
      isImporting: false,
      sections: [orders, osd, facilities],
    };
  }

  it("infers SQL join relations and resolves linked rows across multiple tables", () => {
    const session = makeLinkedSession();
    const rels = inferTestSheetRelations(session.sections, session.sourceSql);
    expect(rels.length).toBeGreaterThanOrEqual(2);

    const linked = computeLinkedRowsMap(session, { sectionId: "sec-orders", rowKind: "existing", rowIndex: 0 });
    expect([...linked["sec-orders"]!.existing]).toEqual([0]);
    expect([...linked["sec-osd"]!.existing]).toEqual([0, 1]);
    expect([...linked["sec-fac"]!.existing]).toEqual([0]);
  });

  it("cascade-clones anchor row and matching child rows with remapped FK and fresh PKs without cloning lookup parent", () => {
    const session = makeLinkedSession();
    const plan = buildCascadeClonePlan(session, { sectionId: "sec-orders", rowKind: "existing", rowIndex: 0 });
    expect(plan.clonedTableCount).toBe(2);
    expect(plan.totalClonedRows).toBe(3);

    const orderAdd = plan.additions.find((a) => a.sectionId === "sec-orders")!;
    const osdAdd = plan.additions.find((a) => a.sectionId === "sec-osd")!;
    const newOrderId = String(orderAdd.rows[0]![0]);
    expect(newOrderId).not.toBe("003875e7-3e7b-4128-9aa4-356c90578545");
    expect(osdAdd.rows).toHaveLength(2);
    expect(osdAdd.rows[0]![1]).toBe(newOrderId);
    expect(osdAdd.rows[1]![1]).toBe(newOrderId);
    expect(osdAdd.rows[0]![0]).not.toBe("aa3875e7-3e7b-4128-9aa4-356c90578545");
    expect(osdAdd.rows[0]![0]).not.toBe(osdAdd.rows[1]![0]);
  });

  it("creates scenario snapshot merging dirty edits and excluding deleted rows", () => {
    const session = makeLinkedSession();
    session.sections[0]!.dirtyRows = { 0: { 2: 4 } };
    session.sections[0]!.deletedRows = [1];
    const snap = createSnapshotFromSession(session, "Case A");
    expect(snap.name).toBe("Case A");
    expect(snap.sections[0]!.workingRows).toEqual([["003875e7-3e7b-4128-9aa4-356c90578545", "fac-1", 4]]);
  });

  it("exports Markdown and HTML DB Diff evidence with code comment meanings", () => {
    const session = makeLinkedSession();
    session.lastDiffAt = 1700000000000;
    session.sections[0]!.columnComments = ["Order ID", "Facility", "0: 未処理 2: 受付済 9: キャンセル"];
    session.sections[0]!.diff = {
      computedAt: 1700000000000,
      latestColumns: ["ORDER_ID", "ORDER_STATUS"],
      latestRows: [["003875e7-3e7b-4128-9aa4-356c90578545", 9]],
      matchMode: "primary-key",
      keyColumns: ["ORDER_ID"],
      addedCount: 0,
      removedCount: 0,
      modifiedCount: 1,
      unchangedCount: 0,
      rows: [
        {
          kind: "modified",
          keyLabel: "003875e7-3e7b-4128-9aa4-356c90578545",
          values: { ORDER_ID: "003875e7-3e7b-4128-9aa4-356c90578545", ORDER_STATUS: 9 },
          changes: { ORDER_STATUS: { oldValue: 2, newValue: 9 } },
        },
      ],
    };

    const md = buildDiffEvidenceMarkdown(session);
    expect(md).toContain("# DB Diff Evidence");
    expect(md).toContain("2：受付済");
    expect(md).toContain("9：キャンセル");

    const html = buildDiffEvidenceHtml(session);
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("2：受付済");
    expect(html).toContain("9：キャンセル");
  });

  it("masks sensitive values and fills comment code enums sequentially", () => {
    expect(maskPhoneValue("090-1234-5678")).toBe("090****5678");
    expect(maskNameValue("山田太郎")).toBe("山***");
    expect(maskEmailValue("alice@example.com")).toBe("al***@example.com");
    expect(maskAddressValue("東京都千代田区丸の内1-1")).toBe("東京都千代田****");

    const comment = "0: 未処理 1: 拒否 2: 受付";
    expect(generateSmartFillValue({ mode: "code-enum-seq", currentValue: null, rowOffset: 0, columnComment: comment, isNumericColumn: true })).toBe(0);
    expect(generateSmartFillValue({ mode: "code-enum-seq", currentValue: null, rowOffset: 1, columnComment: comment, isNumericColumn: true })).toBe(1);
    expect(generateSmartFillValue({ mode: "code-enum-seq", currentValue: null, rowOffset: 2, columnComment: comment, isNumericColumn: true })).toBe(2);
    expect(generateSmartFillValue({ mode: "code-enum-seq", currentValue: null, rowOffset: 3, columnComment: comment, isNumericColumn: true })).toBe(0);
  });

  it("builds cross-page overlay lookup SQL and deduplicates fetched rows against current page", () => {
    const session = makeLinkedSession();
    const osd = session.sections[1]!;
    osd.totalPages = 5;
    osd.hasMorePages = true;

    const targets = collectPaginatedLinkedTargets(session, { sectionId: "sec-orders", rowKind: "existing", rowIndex: 0 });
    expect(targets).toHaveLength(1);
    expect(targets[0]!.sectionId).toBe("sec-osd");
    expect(targets[0]!.joinColName).toBe("ORDER_ID");
    expect(targets[0]!.values).toEqual(["003875e7-3e7b-4128-9aa4-356c90578545"]);

    const sql = buildLinkedOverlayQuerySql(targets[0]!, "mysql", 200);
    expect(sql).toBe("SELECT * FROM `order_send_drivers` WHERE `ORDER_ID` IN ('003875e7-3e7b-4128-9aa4-356c90578545') LIMIT 200");

    // One duplicate already on page (aa3875e7...), one new from page 2 (dd3875e7...)
    const extra = dedupeOverlayRows(
      osd,
      ["DRIVER_ID", "ORDER_ID", "OSD_ID"],
      [
        ["drv-1", "003875e7-3e7b-4128-9aa4-356c90578545", "aa3875e7-3e7b-4128-9aa4-356c90578545"],
        ["drv-9", "003875e7-3e7b-4128-9aa4-356c90578545", "dd3875e7-3e7b-4128-9aa4-356c90578545"],
      ],
    );
    expect(extra).toEqual([["dd3875e7-3e7b-4128-9aa4-356c90578545", "003875e7-3e7b-4128-9aa4-356c90578545", "drv-9"]]);
  });

  it("maps STATUS comment labels and raw strings to semantic icon kinds", () => {
    expect(isStatusLikeColumn("ORDER_STATUS", false)).toBe(true);
    expect(isStatusLikeColumn("ENTRY_FLG", true)).toBe(true);
    expect(isStatusLikeColumn("USER_NAME", false)).toBe(false);

    const map = new Map([
      ["0", "未処理"],
      ["1", "受けない"],
      ["2", "受け付ける"],
      ["3", "配車中"],
      ["9", "キャンセル"],
    ]);
    expect(resolveStatusIconMeta(0, map)?.kind).toBe("pending");
    expect(resolveStatusIconMeta(1, map)?.kind).toBe("error");
    expect(resolveStatusIconMeta(2, map)?.kind).toBe("success");
    expect(resolveStatusIconMeta(3, map)?.kind).toBe("active");
    expect(resolveStatusIconMeta(9, map)?.kind).toBe("error");
    expect(resolveStatusIconMeta("PENDING")?.kind).toBe("pending");
    expect(resolveStatusIconMeta("FAILED")?.kind).toBe("error");
  });
});
