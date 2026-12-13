import { describe, expect, it } from "vitest";
import { buildDisplayedRowsForDiff, computeTestSheetSectionDiff } from "@/lib/testSheet/testSheetDiff";

describe("computeTestSheetSectionDiff", () => {
  it("matches rows by primary key and reports added, modified, removed, and unchanged", () => {
    const diff = computeTestSheetSectionDiff({
      baselineColumns: ["id", "name", "status"],
      baselineRows: [
        [1, "alice", "active"],
        [2, "bob", "active"],
        [3, "carol", "inactive"],
      ],
      latestColumns: ["id", "name", "status"],
      latestRows: [
        [1, "alice", "active"],
        [2, "bob-updated", "suspended"],
        [4, "dave", "pending"],
      ],
      keyColumns: ["id"],
    });

    expect(diff.matchMode).toBe("primary-key");
    expect(diff.keyColumns).toEqual(["id"]);
    expect(diff.unchangedCount).toBe(1);
    expect(diff.modifiedCount).toBe(1);
    expect(diff.removedCount).toBe(1);
    expect(diff.addedCount).toBe(1);

    const modified = diff.rows.find((row) => row.kind === "modified");
    expect(modified?.changes).toEqual({
      name: { column: "name", oldValue: "bob", newValue: "bob-updated" },
      status: { column: "status", oldValue: "active", newValue: "suspended" },
    });

    const removed = diff.rows.find((row) => row.kind === "removed");
    expect(removed?.values).toEqual({ id: 3, name: "carol", status: "inactive" });

    const added = diff.rows.find((row) => row.kind === "added");
    expect(added?.values).toEqual({ id: 4, name: "dave", status: "pending" });
  });

  it("supports custom key columns and excludes hidden columns from display diff", () => {
    const diff = computeTestSheetSectionDiff({
      baselineColumns: ["code", "qty", "__DBX_ROWID"],
      baselineRows: [
        ["A1", 10, "r1"],
        ["B2", 20, "r2"],
      ],
      latestColumns: ["code", "qty", "__DBX_ROWID"],
      latestRows: [
        ["B2", 25, "r2"],
        ["A1", 10, "r1"],
      ],
      hiddenColumnIndexes: [2],
      customKeyColumns: ["code"],
    });

    expect(diff.matchMode).toBe("custom-key");
    expect(diff.latestColumns).toEqual(["code", "qty"]);
    expect(diff.unchangedCount).toBe(1);
    expect(diff.modifiedCount).toBe(1);
    expect(diff.rows.find((r) => r.kind === "modified")?.changes).toEqual({
      qty: { column: "qty", oldValue: 20, newValue: 25 },
    });
  });

  it("falls back to row-index matching when no keys or duplicate keys exist", () => {
    const diff = computeTestSheetSectionDiff({
      baselineColumns: ["tag", "val"],
      baselineRows: [
        ["dup", 1],
        ["dup", 2],
      ],
      latestColumns: ["tag", "val"],
      latestRows: [
        ["dup", 1],
        ["dup", 99],
      ],
      keyColumns: ["tag"],
    });

    expect(diff.matchMode).toBe("row-index");
    expect(diff.unchangedCount).toBe(1);
    expect(diff.modifiedCount).toBe(1);
  });

  it("builds current displayed rows from workingRows + dirtyRows - deletedRows + newRows for diffing against latest DB", () => {
    const displayed = buildDisplayedRowsForDiff({
      workingRows: [
        [1, "Alice"],
        [2, "Bob"],
      ],
      dirtyRows: { 0: { 1: "Alice-Edited" } },
      deletedRows: [1],
      newRows: [[3, "Charlie"]],
    });

    expect(displayed).toEqual([
      [1, "Alice-Edited"],
      [3, "Charlie"],
    ]);

    const diff = computeTestSheetSectionDiff({
      baselineColumns: ["id", "name"],
      baselineRows: displayed,
      latestColumns: ["id", "name"],
      latestRows: [
        [1, "Alice-Edited"],
        [2, "Bob"],
      ],
      keyColumns: ["id"],
    });

    expect(diff.unchangedCount).toBe(1);
    expect(diff.addedCount).toBe(1); // id=2 exists in latest DB but deleted in Sheet
    expect(diff.removedCount).toBe(1); // id=3 exists in Sheet draft but not in DB yet
  });
});
