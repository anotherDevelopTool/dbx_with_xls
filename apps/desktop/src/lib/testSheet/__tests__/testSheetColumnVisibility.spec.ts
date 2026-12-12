import { describe, expect, it } from "vitest";
import { computeDefaultHiddenColumnIndexes } from "@/lib/testSheet/testSheetSql";

describe("computeDefaultHiddenColumnIndexes", () => {
  it("keeps primary keys, SQL-referenced columns, and NOT NULL columns without default visible", () => {
    const columns = ["id", "order_id", "driver_id", "remark", "required_code", "optional_flag"];
    const hidden = computeDefaultHiddenColumnIndexes({
      columns,
      primaryKeyColumnIndexes: new Set([0]),
      referencedColumns: ["order_id", "driver_id"],
      columnMetadata: [
        { name: "id", is_nullable: false, column_default: null },
        { name: "order_id", is_nullable: false, column_default: null },
        { name: "driver_id", is_nullable: true, column_default: null },
        { name: "remark", is_nullable: true, column_default: null },
        { name: "required_code", is_nullable: false, column_default: null },
        { name: "optional_flag", is_nullable: false, column_default: "0" },
      ],
    });

    // remark (3) and optional_flag (5, has default '0') should be hidden
    expect(hidden).toEqual([3, 5]);
  });

  it("shows all columns when SELECT * is used", () => {
    const hidden = computeDefaultHiddenColumnIndexes({
      columns: ["id", "name", "extra"],
      primaryKeyColumnIndexes: new Set([0]),
      hasSelectStar: true,
    });
    expect(hidden).toEqual([]);
  });

  it("respects backend hidden columns and ambiguous columns", () => {
    const hidden = computeDefaultHiddenColumnIndexes({
      columns: ["__rowid", "id", "status", "unused"],
      hiddenColumnIndexes: [0],
      primaryKeyColumnIndexes: new Set([1]),
      ambiguousColumns: ["status"],
    });
    expect(hidden).toEqual([3]);
  });
});
