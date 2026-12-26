// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import { createStatementGutterMarkerDom, shouldShowStatementGutter } from "@/lib/editor/codemirrorStatementGutter";
import { isCompoundMultiTableQuerySql } from "@/lib/testSheet/testSheetSql";

describe("CodeMirror statement gutter marker", () => {
  it("keeps gutter visibility controlled by the run-button preference", () => {
    expect(shouldShowStatementGutter(false)).toBe(false);
    expect(shouldShowStatementGutter(true)).toBe(true);
  });

  it("keeps execution status inside the run button column", () => {
    const marker = createStatementGutterMarkerDom({
      canExecute: true,
      executeLabel: "Execute SQL",
      status: "success",
      statusLabel: "1 statement succeeded",
    });

    expect(marker.tagName).toBe("BUTTON");
    expect(marker.classList.contains("cm-run-statement-marker")).toBe(true);
    expect(marker.querySelectorAll(".cm-statement-execution-badge--success")).toHaveLength(1);
    expect(marker.getAttribute("aria-label")).toBe("Execute SQL. 1 statement succeeded");
  });

  it("renders a standalone status marker when run buttons are disabled", () => {
    const marker = createStatementGutterMarkerDom({
      canExecute: false,
      executeLabel: "Execute SQL",
      status: "error",
      statusLabel: "1 statement failed",
    });

    expect(marker.tagName).toBe("SPAN");
    expect(marker.classList.contains("cm-statement-execution-marker--error")).toBe(true);
    expect(marker.querySelectorAll(".cm-statement-execution-badge")).toHaveLength(0);
    expect(marker.getAttribute("aria-label")).toBe("1 statement failed");
  });

  it("renders an animated running marker", () => {
    const marker = createStatementGutterMarkerDom({
      canExecute: false,
      executeLabel: "Execute SQL",
      status: "running",
      statusLabel: "1 statement running",
    });

    expect(marker.classList.contains("cm-statement-execution-marker--running")).toBe(true);
    expect(marker.querySelector(".cm-statement-execution-spinner")).not.toBeNull();
    expect(marker.getAttribute("aria-label")).toBe("1 statement running");
  });
});

describe("isCompoundMultiTableQuerySql", () => {
  it("returns false for single-table SELECT and DML statements", () => {
    expect(isCompoundMultiTableQuerySql("SELECT * FROM orders WHERE id = 1")).toBe(false);
    expect(isCompoundMultiTableQuerySql("-- join comment\nSELECT * FROM orders WHERE note = 'JOIN users'")).toBe(false);
    expect(isCompoundMultiTableQuerySql("UPDATE orders SET status = 1 WHERE id = 1")).toBe(false);
    expect(isCompoundMultiTableQuerySql("WITH cte AS (SELECT * FROM orders) SELECT * FROM cte")).toBe(false);
  });

  it("returns true for 2+ table JOIN, UNION, comma-join, and multi-table subquery/CTE", () => {
    expect(isCompoundMultiTableQuerySql("SELECT * FROM orders o INNER JOIN order_send_drivers osd ON o.id = osd.order_id")).toBe(true);
    expect(isCompoundMultiTableQuerySql("SELECT * FROM orders, facilities WHERE orders.facility_id = facilities.id")).toBe(true);
    expect(isCompoundMultiTableQuerySql("SELECT * FROM orders WHERE id IN (SELECT order_id FROM order_send_drivers)")).toBe(true);
    expect(isCompoundMultiTableQuerySql("SELECT id FROM orders UNION ALL SELECT id FROM orders")).toBe(true);
  });
});
