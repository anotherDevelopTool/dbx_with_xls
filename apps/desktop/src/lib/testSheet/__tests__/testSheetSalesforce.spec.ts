import { describe, expect, it, vi } from "vitest";
import { analyzeSalesforceSoql, buildSalesforceModstampProbeSql, buildSalesforcePaginatedSoql, computeSalesforceReadOnlyColumnIndexes, ensureSalesforceIdInSoql, extractSalesforceSubqueryChildSections, formatSalesforceColumnCommentWithPicklist } from "../testSheetSalesforce";
import { buildLinkedOverlayQuerySql, inferTestSheetRelations } from "../testSheetRelations";
import type { ColumnInfo } from "@/types/database";
import type { TestSheetSection } from "@/types/testSheet";

function makeSection(partial: Partial<TestSheetSection>): TestSheetSection {
  return {
    id: partial.id ?? "sec-1",
    statementIndex: 0,
    sql: partial.sql ?? "SELECT Id, Name FROM Account",
    executedSql: partial.executedSql ?? "SELECT Id, Name FROM Account",
    title: partial.title ?? "Account",
    columns: partial.columns ?? ["Id", "Name"],
    columnTypes: partial.columnTypes ?? ["string", "string"],
    hiddenColumnIndexes: partial.hiddenColumnIndexes ?? [],
    userHiddenColumnIndexes: [],
    baselineRows: partial.baselineRows ?? [],
    workingRows: partial.workingRows ?? [],
    dirtyRows: partial.dirtyRows ?? {},
    deletedRows: partial.deletedRows ?? [],
    newRows: partial.newRows ?? [],
    cellStyles: {},
    newRowStyles: {},
    columnWidths: {},
    editability: partial.editability ?? {
      editable: true,
      tableMeta: { tableName: partial.title ?? "Account", primaryKeys: ["Id"] },
      allowInsert: true,
      allowDelete: true,
    },
    customKeyColumns: [],
    executionTimeMs: 10,
    collapsed: false,
    heightPx: 200,
    ...partial,
  };
}

describe("testSheetSalesforce", () => {
  it("analyzes SOQL with parent-to-child subquery, dotted fields, and trailing semicolon", () => {
    const sql = "/* dbx:queryAll */ SELECT Id, Name, Account.Owner.Name, (SELECT Id, LastName FROM Contacts) FROM Account WHERE LastModifiedDate = LAST_N_DAYS:7 LIMIT 50;";
    const a = analyzeSalesforceSoql(sql);
    expect(a.sObject).toBe("Account");
    expect(a.hasIdProjection).toBe(true);
    expect(a.hasSubquery).toBe(true);
    expect(a.hasGroupByOrAggregate).toBe(false);
    expect(a.existingLimit).toBe(50);
    expect(a.selectItems).toHaveLength(4);
  });

  it("injects Id when missing on single-object non-aggregate SOQL without expanding FIELDS(ALL)", () => {
    const res = ensureSalesforceIdInSoql("SELECT Name, Industry FROM Account WHERE Industry = 'Tech';");
    expect(res.injectedId).toBe(true);
    expect(res.sql).toBe("SELECT Id, Name, Industry FROM Account WHERE Industry = 'Tech'");

    const agg = ensureSalesforceIdInSoql("SELECT StageName, COUNT(Id) FROM Opportunity GROUP BY StageName");
    expect(agg.injectedId).toBe(false);

    const fieldsAll = ensureSalesforceIdInSoql("SELECT FIELDS(ALL) FROM Account LIMIT 100");
    expect(fieldsAll.injectedId).toBe(false);
  });

  it("builds paginated SOQL honoring FIELDS(ALL) 200 cap, OFFSET 2000 cap, and queryAll", () => {
    const p1 = buildSalesforcePaginatedSoql("SELECT Id, Name FROM Account;", 1, 100, { queryAll: true });
    expect(p1.useQueryLocator).toBe(false);
    expect(p1.sqlToExecute).toBe("/* dbx:queryAll */ SELECT Id, Name FROM Account LIMIT 100");

    const p2 = buildSalesforcePaginatedSoql("SELECT Id, Name FROM Account LIMIT 500", 2, 100);
    expect(p2.useQueryLocator).toBe(false);
    expect(p2.sqlToExecute).toBe("SELECT Id, Name FROM Account LIMIT 100 OFFSET 100");

    const fieldsCap = buildSalesforcePaginatedSoql("SELECT FIELDS(ALL) FROM Account", 1, 500);
    expect(fieldsCap.effectiveLimit).toBe(200);
    expect(fieldsCap.sqlToExecute).toBe("SELECT FIELDS(ALL) FROM Account LIMIT 200");

    const deep = buildSalesforcePaginatedSoql("SELECT Id, Name FROM Account", 22, 100);
    expect(deep.useQueryLocator).toBe(true);
  });

  it("builds lightweight SystemModstamp probe SQL for fast DB Diff", () => {
    const sql = buildSalesforceModstampProbeSql("Account", ["001000000000001AAA", "001000000000002AAA", "bad-id"], true);
    expect(sql).toBe("/* dbx:queryAll */ SELECT Id, SystemModstamp FROM Account WHERE Id IN ('001000000000001AAA', '001000000000002AAA')");
  });

  it("identifies Salesforce read-only columns and formats picklist code meanings", () => {
    const meta: ColumnInfo[] = [
      { name: "Id", data_type: "id", is_nullable: false, is_primary_key: true, extra: JSON.stringify({ updateable: false }) },
      { name: "Name", data_type: "string", is_nullable: false, is_primary_key: false, comment: "Account Name", extra: JSON.stringify({ updateable: true }) },
      {
        name: "StageName",
        data_type: "picklist",
        is_nullable: false,
        is_primary_key: false,
        comment: "Stage",
        extra: JSON.stringify({
          updateable: true,
          picklistValues: [
            { value: "P1", label: "Prospecting", active: true },
            { value: "CW", label: "Closed Won", active: true },
          ],
        }),
      },
      { name: "Formula__c", data_type: "string", is_nullable: true, is_primary_key: false, extra: JSON.stringify({ updateable: false }) },
    ];
    const readOnly = computeSalesforceReadOnlyColumnIndexes(["Id", "Name", "Account.Owner.Name", "Formula__c"], meta);
    expect(readOnly).toEqual([0, 2, 3]);
    expect(formatSalesforceColumnCommentWithPicklist(meta[2]!)).toBe("Stage (P1:Prospecting, CW:Closed Won)");
  });

  it("splits parent-to-child subquery JSON cells into linked child sections", () => {
    const parent = makeSection({
      id: "sec-account",
      title: "Account",
      columns: ["Id", "Name", "Contacts"],
      workingRows: [
        [
          "001x1",
          "Acme",
          JSON.stringify({
            totalSize: 2,
            done: true,
            records: [
              { attributes: { type: "Contact" }, Id: "003x1", LastName: "Ann" },
              { attributes: { type: "Contact" }, Id: "003x2", LastName: "Bob" },
            ],
          }),
        ],
      ],
    });
    const children = extractSalesforceSubqueryChildSections(parent, () => "sec-child-1");
    expect(children).toHaveLength(1);
    expect(children[0]!.title).toBe("Account → Contact");
    expect(children[0]!.isSubqueryChild).toBe(true);
    expect(children[0]!.parentSectionId).toBe("sec-account");
    expect(children[0]!.columns).toEqual(["AccountId", "Id", "LastName"]);
    expect(children[0]!.workingRows).toEqual([
      ["001x1", "003x1", "Ann"],
      ["001x1", "003x2", "Bob"],
    ]);

    const relations = inferTestSheetRelations([parent, ...children]);
    expect(relations).toHaveLength(1);
    expect(relations[0]!.leftSectionId).toBe("sec-account");
    expect(relations[0]!.rightSectionId).toBe("sec-child-1");
  });

  it("infers Salesforce referenceTo relations and builds SOQL-safe cross-page overlay queries", () => {
    const accSec = makeSection({
      id: "sec-acc",
      title: "Account",
      columns: ["Id", "Name"],
      editability: {
        editable: true,
        tableMeta: { tableName: "Account", primaryKeys: ["Id"] },
        allowInsert: true,
        allowDelete: true,
      },
    });
    const conSec = makeSection({
      id: "sec-con",
      title: "Contact",
      columns: ["Id", "AccountId", "LastName"],
      editability: {
        editable: true,
        tableMeta: {
          tableName: "Contact",
          primaryKeys: ["Id"],
          columns: [{ name: "AccountId", data_type: "reference", is_nullable: true, is_primary_key: false, extra: JSON.stringify({ referenceTo: ["Account"] }) }],
        },
        allowInsert: true,
        allowDelete: true,
      },
    });

    const rels = inferTestSheetRelations([accSec, conSec]);
    expect(rels).toHaveLength(1);
    expect(rels[0]!.leftColName).toBe("Id");
    expect(rels[0]!.rightColName).toBe("AccountId");

    const overlaySql = buildLinkedOverlayQuerySql(
      {
        sectionId: "sec-con",
        tableName: "Contact",
        joinColName: "AccountId",
        values: ["001x1"],
        selectColumns: ["Id", "AccountId", "LastName"],
      },
      "salesforce",
      200,
      { queryAll: true },
    );
    expect(overlaySql).toBe("/* dbx:queryAll */ SELECT Id, AccountId, LastName FROM Contact WHERE AccountId IN ('001x1') LIMIT 200");
    // Suppress unused vi warning
    expect(vi).toBeDefined();
  });
});
