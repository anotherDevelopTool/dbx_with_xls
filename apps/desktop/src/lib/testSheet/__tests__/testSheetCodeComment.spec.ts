import { describe, expect, it } from "vitest";
import { formatCodeCellDisplay, parseCodeCommentMap } from "@/lib/testSheet/testSheetCodeComment";

describe("testSheetCodeComment", () => {
  it("parses colon, fullwidth colon, equals, dash, arrow, and bracketed code hints", () => {
    const zh = parseCodeCommentMap("用户状态: 0:禁用, 1:启用, 2:待审核");
    expect(zh.get("0")).toBe("禁用");
    expect(zh.get("1")).toBe("启用");
    expect(zh.get("2")).toBe("待审核");
    expect(zh.has("用户状态")).toBe(false);

    const jp = parseCodeCommentMap("削除フラグ（0：未削除、1：削除済）");
    expect(jp.get("0")).toBe("未削除");
    expect(jp.get("1")).toBe("削除済");

    const eq = parseCodeCommentMap("status: 0=Pending, 1=Active, 2=Closed");
    expect(eq.get("0")).toBe("Pending");
    expect(eq.get("1")).toBe("Active");
    expect(eq.get("2")).toBe("Closed");

    const dash = parseCodeCommentMap("0-未処理 1-処理中 2-完了");
    expect(dash.get("0")).toBe("未処理");
    expect(dash.get("1")).toBe("処理中");
    expect(dash.get("2")).toBe("完了");

    const arrow = parseCodeCommentMap("A->Admin / U=>User");
    expect(arrow.get("A")).toBe("Admin");
    expect(arrow.get("U")).toBe("User");

    const bracketed = parseCodeCommentMap("区分 1（個人） 2（法人）");
    expect(bracketed.get("1")).toBe("個人");
    expect(bracketed.get("2")).toBe("法人");
  });

  it("avoids false positives on URLs, timestamps, and plain prose descriptions", () => {
    expect(parseCodeCommentMap("Callback URL: https://example.com/hook").size).toBe(0);
    expect(parseCodeCommentMap("Created time e.g. 2025-01-01 09:00:00").size).toBe(0);
    expect(parseCodeCommentMap("Note: user input remarks").size).toBe(0);
    expect(parseCodeCommentMap("備考: ユーザー入力欄").size).toBe(0);
  });

  it("formats mapped cell values as code值：code的意义 while leaving NULL and unmapped values intact", () => {
    const map = parseCodeCommentMap("0:無効, 1:有効, A:Active");
    expect(formatCodeCellDisplay(1, map)).toBe("1：有効");
    expect(formatCodeCellDisplay("0", map)).toBe("0：無効");
    expect(formatCodeCellDisplay("a", map)).toBe("a：Active");
    expect(formatCodeCellDisplay(9, map)).toBe("9");
    expect(formatCodeCellDisplay(null, map)).toBe("NULL");
    expect(formatCodeCellDisplay(undefined, map)).toBe("NULL");
  });
});
