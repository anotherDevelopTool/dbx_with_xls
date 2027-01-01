import { describe, expect, it } from "vitest";
import { buildAgentExportBundle, columnPolicyKey, detectSensitiveColumns, formatAgentBundleJson, formatAgentBundleMarkdown } from "../testSheetAgentExport";
import type { TestSheetSection, TestSheetSession } from "@/types/testSheet";

function makeSection(partial: Partial<TestSheetSection>): TestSheetSection {
  return {
    id: partial.id ?? "sec-1",
    statementIndex: 0,
    sql: "SELECT Id FROM Contact",
    executedSql: "SELECT Id FROM Contact",
    title: partial.title ?? "Contact",
    columns: partial.columns ?? ["Id", "Email", "Phone", "Name", "Memo__c"],
    columnTypes: partial.columnTypes ?? ["id", "email", "phone", "string", "textarea"],
    hiddenColumnIndexes: partial.hiddenColumnIndexes ?? [],
    userHiddenColumnIndexes: partial.userHiddenColumnIndexes ?? [],
    baselineRows: partial.workingRows ?? [],
    workingRows: partial.workingRows ?? [],
    dirtyRows: {},
    deletedRows: [],
    newRows: [],
    cellStyles: {},
    newRowStyles: {},
    columnWidths: {},
    editability: partial.editability ?? {
      editable: true,
      tableMeta: {
        tableName: partial.title ?? "Contact",
        primaryKeys: ["Id"],
        columns: [
          { name: "Id", data_type: "id", is_nullable: false, is_primary_key: true },
          { name: "Email", data_type: "email", is_nullable: true, is_primary_key: false, comment: "メール" },
          { name: "Phone", data_type: "phone", is_nullable: true, is_primary_key: false },
          { name: "Name", data_type: "string", is_nullable: false, is_primary_key: false },
          { name: "Memo__c", data_type: "textarea", is_nullable: true, is_primary_key: false },
        ],
      },
      allowInsert: true,
      allowDelete: true,
    },
    customKeyColumns: [],
    executionTimeMs: 1,
    collapsed: false,
    heightPx: 200,
    ...partial,
  };
}

function makeSession(sections: TestSheetSection[]): TestSheetSession {
  return {
    id: "sess-1",
    sourceTabId: "tab-1",
    sourceTabTitle: "Test",
    sourceSql: "SELECT Id FROM Contact",
    connectionId: "conn-1",
    database: "sf",
    databaseType: "salesforce",
    viewMode: "sheet",
    isExporting: false,
    isDiffing: false,
    isImporting: false,
    sections,
  };
}

describe("testSheetAgentExport", () => {
  it("detects PII columns via L1 type/name and L2 regex, while exempting config object Name", () => {
    const contact = makeSection({
      id: "sec-contact",
      title: "Contact",
      workingRows: [["003000000000001AAA", "alice@example.com", "090-1234-5678", "Alice Yamada", "Contact via bob@secret.jp"]],
    });
    const detected = detectSensitiveColumns(contact);
    const byName = new Map(detected.map((d) => [d.columnName, d.category]));
    expect(byName.get("Email")).toBe("email");
    expect(byName.get("Phone")).toBe("phone");
    expect(byName.get("Name")).toBe("name");
    expect(byName.get("Memo__c")).toBe("email");

    const profile = makeSection({
      id: "sec-profile",
      title: "Profile",
      columns: ["Id", "Name"],
      columnTypes: ["id", "string"],
      workingRows: [["00e000000000001AAA", "System Administrator"]],
      editability: {
        editable: true,
        tableMeta: {
          tableName: "Profile",
          primaryKeys: ["Id"],
          columns: [
            { name: "Id", data_type: "id", is_nullable: false, is_primary_key: true },
            { name: "Name", data_type: "string", is_nullable: false, is_primary_key: false },
          ],
        },
        allowInsert: false,
        allowDelete: false,
      },
    });
    expect(detectSensitiveColumns(profile)).toEqual([]);
  });

  it("pseudonymizes identical values deterministically across tables and includes concise schema", () => {
    const userSec = makeSection({
      id: "sec-user",
      title: "User",
      columns: ["Id", "Email", "Status__c", "ProfileId"],
      columnTypes: ["id", "email", "picklist", "reference"],
      workingRows: [["005000000000001AAA", "alice@example.com", "Active", "00e000000000001AAA"]],
      editability: {
        editable: true,
        tableMeta: {
          tableName: "User",
          primaryKeys: ["Id"],
          columns: [
            { name: "Id", data_type: "id", is_nullable: false, is_primary_key: true },
            { name: "Email", data_type: "email", is_nullable: true, is_primary_key: false, comment: "User Email" },
            { name: "Status__c", data_type: "picklist", is_nullable: true, is_primary_key: false, enum_values: ["Active", "Inactive"] },
            { name: "ProfileId", data_type: "reference", is_nullable: true, is_primary_key: false, extra: JSON.stringify({ referenceTo: ["Profile"] }) },
          ],
        },
        allowInsert: true,
        allowDelete: true,
      },
    });
    const contactSec = makeSection({
      id: "sec-contact",
      title: "Contact",
      columns: ["Id", "Email", "Phone", "Name", "Memo__c"],
      workingRows: [["003000000000001AAA", "alice@example.com", "090-1234-5678", "Alice Yamada", "ok"]],
      salesforceParentLink: { fromSectionId: "sec-user", fromFkField: "ProfileId" },
    });

    const bundle = buildAgentExportBundle(makeSession([userSec, contactSec]), {
      maskRecordIds: true,
      policyOverrides: {
        [columnPolicyKey("sec-contact", "Phone")]: "partial",
      },
    });

    const userEmail = bundle.sections[0]!.rows[0]![1];
    const contactEmail = bundle.sections[1]!.rows[0]![1];
    expect(userEmail).toBe("EMAIL_001");
    expect(contactEmail).toBe("EMAIL_001");
    expect(bundle.sections[1]!.rows[0]![2]).toBe("090****78");
    expect(bundle.sections[0]!.rows[0]![0]).toBe("ID_001");

    const statusSchema = bundle.sections[0]!.schema.find((s) => s.name === "Status__c");
    expect(statusSchema?.enumValues).toEqual(["Active", "Inactive"]);
    const profileIdSchema = bundle.sections[0]!.schema.find((s) => s.name === "ProfileId");
    expect(profileIdSchema?.referenceTo).toEqual(["Profile"]);

    const md = formatAgentBundleMarkdown(bundle);
    expect(md).toContain("EMAIL_001");
    expect(md).not.toContain("alice@example.com");
    expect(md).toContain("enum(Active\\|Inactive)");
    expect(md).toContain("ref(Profile)");
    expect(md).toContain("`Contact.Id` -> `User.ProfileId`");

    const json = formatAgentBundleJson(bundle);
    expect(JSON.parse(json).sections).toHaveLength(2);
  });
});
