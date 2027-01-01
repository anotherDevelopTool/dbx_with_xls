import { describe, expect, it, vi } from "vitest";
import {
  analyzeSalesforceSoql,
  augmentRootSoqlForRelations,
  buildSalesforceModstampProbeSql,
  buildSalesforcePaginatedSoql,
  buildSalesforceParentSectionQueryPlan,
  buildSalesforceParentSectionSql,
  computeSalesforceHiddenExtraColumnIndexes,
  computeSalesforceReadOnlyColumnIndexes,
  ensureSalesforceIdInSoql,
  extractRelationIdsFromRows,
  extractSalesforceSubqueryChildSections,
  extractSoqlDottedFieldReferences,
  formatSalesforceColumnCommentWithPicklist,
  formatSalesforceRecordTypeIdDisplay,
  getSalesforceColumnDropdownOptions,
  isSalesforceTempRef,
  isValidSalesforceId,
  nextSalesforceTempRef,
  normalizeSalesforceSectionColumns,
  resolveSalesforceRelationChains,
  substituteTempRefsInDmlStatement,
  topologicalOrderSalesforceSections,
  validateSalesforceRequiredInsertFields,
} from "../testSheetSalesforce";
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
    // Page 1 without explicit LIMIT or FIELDS(*) omits LIMIT so Salesforce returns real totalSize & nextRecordsUrl.
    const p1 = buildSalesforcePaginatedSoql("SELECT Id, Name FROM Account;", 1, 100, { queryAll: true });
    expect(p1.useQueryLocator).toBe(false);
    expect(p1.sqlToExecute).toBe("/* dbx:queryAll */ SELECT Id, Name FROM Account");
    expect(p1.effectiveLimit).toBe(100);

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
    expect(children[0]!.title).toBe("Contact");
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

  it("parses MemberManagement__c -> Opp__r -> Account__r, skips RecordType, augments root SOQL, and builds parent queries", async () => {
    const soql = `
      SELECT
        Opp__c,
        Opp__r.BillDetail__c,
        Opp__r.RecordType.DeveloperName,
        Opp__r.Qty__c,
        Amount__c,
        ManYearMonth__c
      FROM MemberManagement__c
      WHERE Amount__c != 0
        AND Opp__r.RecordType.DeveloperName IN ('YobuzoOppRecordType', 'YobuzoOrderFee')
        AND Opp__r.Account__r.RecordType.DeveloperName IN ('CorporateTaxi', 'IndividualTaxi')
    `.trim();

    const refs = extractSoqlDottedFieldReferences(soql);
    expect(refs.map((r) => `${r.clause}:${r.path}`)).toEqual(["select:Opp__r.BillDetail__c", "select:Opp__r.RecordType.DeveloperName", "select:Opp__r.Qty__c", "where:Opp__r.RecordType.DeveloperName", "where:Opp__r.Account__r.RecordType.DeveloperName"]);

    const describeMap: Record<string, ColumnInfo[]> = {
      MemberManagement__c: [
        { name: "Id", data_type: "id", is_nullable: false, is_primary_key: true },
        { name: "Opp__c", data_type: "reference", is_nullable: true, is_primary_key: false, extra: JSON.stringify({ relationshipName: "Opp__r", referenceTo: ["Opportunity"] }) },
        { name: "Amount__c", data_type: "currency", is_nullable: true, is_primary_key: false },
        { name: "ManYearMonth__c", data_type: "string", is_nullable: true, is_primary_key: false },
      ],
      Opportunity: [
        { name: "Id", data_type: "id", is_nullable: false, is_primary_key: true },
        { name: "Name", data_type: "string", is_nullable: false, is_primary_key: false },
        { name: "BillDetail__c", data_type: "string", is_nullable: true, is_primary_key: false },
        { name: "Qty__c", data_type: "double", is_nullable: true, is_primary_key: false },
        { name: "RecordTypeId", data_type: "reference", is_nullable: true, is_primary_key: false, extra: JSON.stringify({ relationshipName: "RecordType", referenceTo: ["RecordType"] }) },
        { name: "Account__c", data_type: "reference", is_nullable: true, is_primary_key: false, extra: JSON.stringify({ relationshipName: "Account__r", referenceTo: ["Account"] }) },
      ],
      Account: [
        { name: "Id", data_type: "id", is_nullable: false, is_primary_key: true },
        { name: "Name", data_type: "string", is_nullable: false, is_primary_key: false },
        { name: "Type", data_type: "picklist", is_nullable: true, is_primary_key: false },
        { name: "RecordTypeId", data_type: "reference", is_nullable: true, is_primary_key: false, extra: JSON.stringify({ relationshipName: "RecordType", referenceTo: ["RecordType"] }) },
        { name: "SystemModstamp", data_type: "datetime", is_nullable: false, is_primary_key: false },
      ],
    };

    const nodes = await resolveSalesforceRelationChains("MemberManagement__c", soql, async (obj) => describeMap[obj] ?? []);
    // Only Opp__r (Opportunity) and Opp__r.Account__r (Account) are decomposed; RecordType is skipped.
    expect(nodes.map((n) => `${n.pathKey}->${n.targetObject}`)).toEqual(["Opp__r->Opportunity", "Opp__r.Account__r->Account"]);

    const oppNode = nodes[0]!;
    expect(oppNode.fkFieldName).toBe("Opp__c");
    expect(oppNode.idProjection).toBe("Opp__c");
    expect(oppNode.projectedFields).toEqual(["BillDetail__c", "RecordType.DeveloperName", "Qty__c"]);
    expect(oppNode.childFkFields).toEqual(["Account__c"]);
    expect(oppNode.hasExplicitSelect).toBe(true);

    const accNode = nodes[1]!;
    expect(accNode.fkFieldName).toBe("Account__c");
    expect(accNode.idProjection).toBe("Opp__r.Account__c");
    expect(accNode.whereFields).toEqual(["RecordType.DeveloperName"]);
    expect(accNode.hasExplicitSelect).toBe(false);

    // Augment root query: strips user dotted Opp__r.* fields, injects Id and internal Opp__r.Account__c.
    const augmented = augmentRootSoqlForRelations(soql, nodes);
    expect(augmented.injectedId).toBe(true);
    expect(augmented.injectedFields).toEqual(["Id", "Opp__r.Account__c"]);
    expect(augmented.sql.startsWith("SELECT Id, Opp__c, Amount__c, ManYearMonth__c, Opp__r.Account__c FROM")).toBe(true);
    expect(augmented.sql).not.toContain("Opp__r.BillDetail__c");
    expect(augmented.sql).toContain("WHERE Amount__c != 0");

    // Extract distinct IDs from root result rows
    const sampleCols = ["Id", "Opp__c", "Opp__r.Account__c"];
    const sampleRows = [
      ["a01000000000001AAA", "006000000000001AAA", "001000000000001AAA"],
      ["a01000000000002AAA", "006000000000001AAA", "001000000000002AAA"],
    ];
    expect(extractRelationIdsFromRows(sampleCols, sampleRows, "Opp__c")).toEqual(["006000000000001AAA"]);
    expect(extractRelationIdsFromRows(sampleCols, sampleRows, "Opp__r.Account__c")).toEqual(["001000000000001AAA", "001000000000002AAA"]);

    // Build parent SQL queries: RecordType.DeveloperName is converted to writable RecordTypeId (never dotted).
    const oppSql = buildSalesforceParentSectionSql(oppNode, ["006000000000001AAA"], describeMap.Opportunity!);
    expect(oppSql).toBe("SELECT Id, BillDetail__c, RecordTypeId, Qty__c, Account__c, Name FROM Opportunity WHERE Id IN ('006000000000001AAA')");

    // Account had no explicit SELECT fields -> includes core describe fields + RecordTypeId (no dotted fields).
    const accSql = buildSalesforceParentSectionSql(accNode, ["001000000000001AAA", "001000000000002AAA"], describeMap.Account!, { queryAll: true });
    expect(accSql).toBe("/* dbx:queryAll */ SELECT Id, RecordTypeId, Name, Type, SystemModstamp FROM Account WHERE Id IN ('001000000000001AAA', '001000000000002AAA')");

    // Full-field mode: fetches ALL describe fields while keeping only the concise own columns visible.
    const oppMetaWithExtras: ColumnInfo[] = [...describeMap.Opportunity!, { name: "ExtraNote__c", data_type: "string", is_nullable: true, is_primary_key: false }, { name: "InternalFlag__c", data_type: "boolean", is_nullable: true, is_primary_key: false }];
    const oppPlan = buildSalesforceParentSectionQueryPlan(oppNode, ["006000000000001AAA"], oppMetaWithExtras, { includeAllFields: true });
    expect(oppPlan).not.toBeNull();
    expect(oppPlan!.allSelectedColumns).toContain("ExtraNote__c");
    expect(oppPlan!.allSelectedColumns).toContain("InternalFlag__c");
    expect(oppPlan!.allSelectedColumns.some((c) => c.includes("."))).toBe(false);
    expect(oppPlan!.visibleColumns).toEqual(["Id", "BillDetail__c", "RecordTypeId", "Qty__c", "Account__c", "Name"]);

    const hiddenExtras = computeSalesforceHiddenExtraColumnIndexes(oppPlan!.allSelectedColumns, oppPlan!.visibleColumns);
    expect(hiddenExtras.map((i) => oppPlan!.allSelectedColumns[i])).toEqual(["ExtraNote__c", "InternalFlag__c"]);

    // Normalize section: moves Id to column 0, forces Id visible, and strips dotted columns.
    const dirtySec = makeSection({
      id: "sec-norm",
      title: "MemberManagement__c",
      columns: ["Opp__c", "Opp__r.Account__c", "Amount__c", "Id"],
      workingRows: [["006x1", "001x1", 100, "a01x1"]],
      baselineRows: [["006x1", "001x1", 100, "a01x1"]],
      hiddenColumnIndexes: [3],
      userHiddenColumnIndexes: [1, 3],
      salesforceReadOnlyColumnIndexes: [3],
    });
    normalizeSalesforceSectionColumns(dirtySec);
    expect(dirtySec.columns).toEqual(["Id", "Opp__c", "Amount__c"]);
    expect(dirtySec.workingRows).toEqual([["a01x1", "006x1", 100]]);
    expect(dirtySec.hiddenColumnIndexes).toEqual([]);
    expect(dirtySec.userHiddenColumnIndexes).toEqual([]);
    expect(dirtySec.salesforceReadOnlyColumnIndexes).toEqual([0]);

    // Verify RecordTypeId dropdown & id:developerName display and picklist dropdown options.
    const rtSection = makeSection({
      id: "sec-rt",
      title: "Account",
      columns: ["Id", "RecordTypeId", "StageName"],
      salesforceRecordTypes: [
        { id: "012000000000001AAA", developerName: "CorporateTaxi" },
        { id: "012000000000002AAA", developerName: "IndividualTaxi" },
      ],
      editability: {
        editable: true,
        tableMeta: {
          tableName: "Account",
          primaryKeys: ["Id"],
          columns: [
            {
              name: "StageName",
              data_type: "picklist",
              is_nullable: true,
              is_primary_key: false,
              extra: JSON.stringify({
                picklistValues: [
                  { value: "P1", label: "Prospecting", active: true },
                  { value: "Old", label: "Deprecated", active: false },
                ],
              }),
            },
          ],
        },
        allowInsert: true,
        allowDelete: true,
      },
    });
    expect(formatSalesforceRecordTypeIdDisplay(rtSection, 1, "012000000000001AAA")).toBe("012000000000001AAA:CorporateTaxi");
    expect(getSalesforceColumnDropdownOptions(rtSection, 1)).toEqual([
      { value: "012000000000001AAA", label: "012000000000001AAA:CorporateTaxi" },
      { value: "012000000000002AAA", label: "012000000000002AAA:IndividualTaxi" },
    ]);
    expect(getSalesforceColumnDropdownOptions(rtSection, 2)).toEqual([{ value: "P1", label: "P1:Prospecting" }]);

    // Verify real Rust driver format (`ColumnInfo.enum_values`) without `extra.picklistValues`
    const enumSection = makeSection({
      id: "sec-enum",
      title: "Opportunity",
      columns: ["Id", "Status__c"],
      editability: {
        editable: true,
        tableMeta: {
          tableName: "Opportunity",
          primaryKeys: ["Id"],
          columns: [
            {
              name: "Status__c",
              data_type: "picklist",
              is_nullable: true,
              is_primary_key: false,
              enum_values: ["Draft", "Approved", "Closed"],
            },
          ],
        },
        allowInsert: true,
        allowDelete: true,
      },
    });
    expect(getSalesforceColumnDropdownOptions(enumSection, 1)).toEqual([
      { value: "Draft", label: "Draft" },
      { value: "Approved", label: "Approved" },
      { value: "Closed", label: "Closed" },
    ]);

    // Root query full-field augmentation also includes extra describe fields and hides them.
    const rootMetaWithExtras: ColumnInfo[] = [...describeMap.MemberManagement__c!, { name: "AuditMemo__c", data_type: "string", is_nullable: true, is_primary_key: false }];
    const rootFull = augmentRootSoqlForRelations(soql, nodes, rootMetaWithExtras);
    expect(rootFull.injectedFields).toEqual(["Id", "AuditMemo__c", "Opp__r.Account__c"]);
    expect(rootFull.visibleFields).toEqual(["Opp__c", "Amount__c", "ManYearMonth__c", "Id"]);
    const rootResultCols = ["Id", "Opp__r.Account__c", "AuditMemo__c", "Opp__c", "Amount__c", "ManYearMonth__c"];
    const rootHidden = computeSalesforceHiddenExtraColumnIndexes(rootResultCols, rootFull.visibleFields);
    expect(rootHidden.map((i) => rootResultCols[i])).toEqual(["Opp__r.Account__c", "AuditMemo__c"]);
  });

  it("handles @tmp refs, pre-flight required-field validation, DML substitution, and topological commit order", () => {
    expect(isValidSalesforceId("001000000000001AAA")).toBe(true);
    expect(isValidSalesforceId("@tmp:Account#1")).toBe(false);
    expect(isSalesforceTempRef("@tmp:Account#1")).toBe(true);
    expect(nextSalesforceTempRef("Account", ["@tmp:Account#1"])).toBe("@tmp:Account#2");

    // Pre-flight validation flags missing required createable fields while skipping Id & defaultedOnCreate
    const oppSection = makeSection({
      id: "sec-opp",
      title: "Opportunity",
      columns: ["Id", "Name", "StageName", "Account__c"],
      editability: {
        editable: true,
        tableMeta: {
          tableName: "Opportunity",
          primaryKeys: ["Id"],
          columns: [
            { name: "Id", data_type: "id", is_nullable: false, is_primary_key: true, extra: JSON.stringify({ createable: false }) },
            { name: "Name", data_type: "string", is_nullable: false, is_primary_key: false, extra: JSON.stringify({ createable: true, defaultedOnCreate: false }) },
            { name: "StageName", data_type: "picklist", is_nullable: false, is_primary_key: false, extra: JSON.stringify({ createable: true, defaultedOnCreate: false }) },
            { name: "Account__c", data_type: "reference", is_nullable: true, is_primary_key: false, extra: JSON.stringify({ createable: true, referenceTo: ["Account"] }) },
          ],
        },
        allowInsert: true,
        allowDelete: true,
      },
    });

    const invalid = validateSalesforceRequiredInsertFields(oppSection, [["@tmp:Opportunity#1", "New Opp", "", "@tmp:Account#1"]]);
    expect(invalid.missing).toEqual([{ rowIndex: 0, fields: ["StageName"] }]);
    expect(invalid.message).toContain("StageName");

    const valid = validateSalesforceRequiredInsertFields(oppSection, [["@tmp:Opportunity#1", "New Opp", "Prospecting", "@tmp:Account#1"]]);
    expect(valid.missing).toEqual([]);

    // Substitute `@tmp:` ref inside a DBX SALESFORCE DML insert payload
    const dml = 'DBX SALESFORCE DML\n{"op":"insert","object":"Opportunity","fields":{"Name":"New Opp","Account__c":"@tmp:Account#1"}}';
    const substituted = substituteTempRefsInDmlStatement(dml, new Map([["@tmp:Account#1", "001REAL00000001AAA"]]));
    expect(substituted).toContain('"Account__c":"001REAL00000001AAA"');

    // Topological order places Account -> Opportunity -> MemberManagement__c
    const accSection = makeSection({
      id: "sec-acc",
      title: "Account",
      columns: ["Id", "Name"],
      editability: {
        editable: true,
        tableMeta: { tableName: "Account", primaryKeys: ["Id"], columns: [{ name: "Id", data_type: "id", is_nullable: false, is_primary_key: true }] },
        allowInsert: true,
        allowDelete: true,
      },
    });
    const mmSection = makeSection({
      id: "sec-mm",
      title: "MemberManagement__c",
      columns: ["Id", "Opp__c"],
      editability: {
        editable: true,
        tableMeta: {
          tableName: "MemberManagement__c",
          primaryKeys: ["Id"],
          columns: [{ name: "Opp__c", data_type: "reference", is_nullable: true, is_primary_key: false, extra: JSON.stringify({ referenceTo: ["Opportunity"] }) }],
        },
        allowInsert: true,
        allowDelete: true,
      },
    });

    const ordered = topologicalOrderSalesforceSections([mmSection, oppSection, accSection]);
    expect(ordered.map((s) => s.title)).toEqual(["Account", "Opportunity", "MemberManagement__c"]);
  });

  it("does not duplicate plain FK fields like Account__c when SELECT FIELDS(ALL) is used", () => {
    const soql = "select FIELDS(ALL) from Custom_Opportunity__c where RecordType.DeveloperName in ('YobuzoOppRecordType','YobuzoOrderFee') order by Account__r.Name,RecordTypeId,StartDate__c";
    const nodes = [
      {
        pathKey: "Account__r",
        hops: ["Account__r"],
        parentPathKey: "",
        fkFieldName: "Account__c",
        idProjection: "Account__c",
        targetObject: "Account",
        referenceTo: ["Account"],
        projectedFields: [],
        whereFields: ["Name"],
        childFkFields: [],
        hasExplicitSelect: false,
      },
    ];
    const aug = augmentRootSoqlForRelations(soql, nodes);
    expect(aug.injectedFields).toEqual([]);
    expect(aug.sql).not.toContain("SELECT Account__c");
    expect(aug.sql).toBe("SELECT FIELDS(ALL) from Custom_Opportunity__c where RecordType.DeveloperName in ('YobuzoOppRecordType','YobuzoOrderFee') order by Account__r.Name,RecordTypeId,StartDate__c");
  });

  it("preserves parent-to-child subqueries containing dotted fields (e.g. PermissionSetAssignments) during root augmentation", () => {
    const soql = "SELECT Id, Profile.Name, (SELECT PermissionSet.Name FROM PermissionSetAssignments) FROM User";
    const aug = augmentRootSoqlForRelations(soql, []);
    expect(aug.sql).toContain("(SELECT PermissionSet.Name FROM PermissionSetAssignments)");
    expect(aug.sql).not.toContain("Profile.Name");
  });

  it("always filters decomposed parent sections (including Profile) with WHERE Id IN (...)", () => {
    const profileNode = {
      id: "profile",
      targetObject: "Profile",
      relationshipPath: "Profile",
      parentNodeId: null,
      fkFieldName: "ProfileId",
      idProjection: "ProfileId",
      depth: 1,
      projectedFields: ["Name"],
      whereFields: [],
      childFkFields: [],
      hasExplicitSelect: true,
    };
    const profileMeta: ColumnInfo[] = [
      { name: "Id", data_type: "id", is_nullable: false, is_primary_key: true },
      { name: "Name", data_type: "string", is_nullable: false, is_primary_key: false },
    ];
    const plan = buildSalesforceParentSectionQueryPlan(profileNode, ["00e000000000001AAA", "00e000000000002AAA"], profileMeta);
    expect(plan).not.toBeNull();
    expect(plan!.sql).toContain("FROM Profile WHERE Id IN ('00e000000000001AAA', '00e000000000002AAA')");
  });

  it("uses explicit salesforceParentLink and ignores reverse referenceTo (e.g. Account.ContractManager__c -> Contact)", () => {
    const contactSec = makeSection({
      id: "sec-contact",
      title: "Contact",
      columns: ["Id", "AccountId", "Name"],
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
    const accountSec = makeSection({
      id: "sec-account",
      title: "Account",
      columns: ["Id", "Name", "ContractManager__c"],
      salesforceParentLink: { fromSectionId: "sec-contact", fromFkField: "AccountId" },
      editability: {
        editable: true,
        tableMeta: {
          tableName: "Account",
          primaryKeys: ["Id"],
          columns: [{ name: "ContractManager__c", data_type: "reference", is_nullable: true, is_primary_key: false, extra: JSON.stringify({ referenceTo: ["Contact"] }) }],
        },
        allowInsert: true,
        allowDelete: true,
      },
    });
    const subChildSec = makeSection({
      id: "sec-sub-cm",
      title: "Contact → Account",
      columns: ["ContactId", "Name"],
      isSubqueryChild: true,
      parentSectionId: "sec-contact",
      editability: {
        editable: false,
        tableMeta: { tableName: "Account", primaryKeys: ["Id"] },
        allowInsert: false,
        allowDelete: false,
      },
    });

    const rels = inferTestSheetRelations([accountSec, contactSec, subChildSec]);
    // Must contain EXACTLY 2 relations: Contact.AccountId <-> Account.Id, and Contact.Id <-> subChild.ContactId.
    // Must NOT include Account.ContractManager__c <-> Contact.Id or link Contact.AccountId to the subquery child.
    expect(rels).toHaveLength(2);
    const pairSummaries = rels.map((r) => `${r.leftSectionId}.${r.leftColName}=${r.rightSectionId}.${r.rightColName}`).sort();
    expect(pairSummaries).toEqual(["sec-account.Id=sec-contact.AccountId", "sec-contact.Id=sec-sub-cm.ContactId"]);

    // Topological order remains Account -> Contact -> SubqueryChild even with cyclic ContractManager__c referenceTo.
    const topo = topologicalOrderSalesforceSections([contactSec, subChildSec, accountSec]);
    expect(topo.map((s) => s.id)).toEqual(["sec-account", "sec-contact", "sec-sub-cm"]);
  });
});
