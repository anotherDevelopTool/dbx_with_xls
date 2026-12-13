import { describe, expect, it } from "vitest";
import { buildAdaptiveTimeScale, buildTestSheetTimelineModel, formatDurationCompact, formatElapsedDhms, formatTimestampForCell, snapTimestampMs } from "@/lib/testSheet/testSheetChart";
import type { TestSheetSection } from "@/types/testSheet";

function makeSection(partial: Partial<TestSheetSection> & Pick<TestSheetSection, "id" | "title" | "columns">): TestSheetSection {
  return {
    statementIndex: 0,
    sql: `SELECT * FROM ${partial.title}`,
    executedSql: `SELECT * FROM ${partial.title}`,
    columnTypes: partial.columns.map(() => "varchar"),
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
    editability: {
      editable: true,
      allowInsert: true,
      allowDelete: true,
      tableMeta: {
        tableName: partial.title,
        primaryKeys: [partial.columns[0]!],
      },
    },
    customKeyColumns: [],
    executionTimeMs: 1,
    collapsed: false,
    heightPx: 200,
    page: 1,
    pageSize: 100,
    hasMorePages: false,
    ...partial,
  };
}

describe("testSheetChart timeline", () => {
  it("builds per-row tracks for orders and order_send_drivers with create/update roles and durations", () => {
    const secOrders = makeSection({
      id: "s-orders",
      title: "orders",
      columns: ["ORDER_ID", "ORDER_APPOINT_TIME", "CREATED_TIME", "UPDATED_TIME"],
      columnTypes: ["varchar", "datetime", "datetime", "datetime"],
      workingRows: [["ord-1", "2026-12-10 12:00:00", "2026-12-10 09:00:00", "2026-12-10 09:15:30"]],
    });
    const secOsd = makeSection({
      id: "s-osd",
      title: "order_send_drivers",
      columns: ["ID", "ORDER_ID", "DRIVER_ID", "CREATED_TIME", "UPDATED_TIME"],
      columnTypes: ["varchar", "varchar", "varchar", "datetime", "datetime"],
      workingRows: [
        ["osd-1", "ord-1", "drv-A", "2026-12-10 09:01:00", "2026-12-10 09:03:00"],
        ["osd-2", "ord-1", "drv-B", "2026-12-10 09:02:00", null],
      ],
    });

    const timeline = buildTestSheetTimelineModel([secOrders, secOsd]);
    expect(timeline.groups).toHaveLength(2);
    expect(timeline.groups[0]!.tracks).toHaveLength(1);
    expect(timeline.groups[0]!.tracks[0]!.durationMs).toBe(930_000);
    expect(formatDurationCompact(930_000)).toBe("15m 30s");

    const osdTracks = timeline.groups[1]!.tracks;
    expect(osdTracks).toHaveLength(2);
    expect(osdTracks[0]!.subLabel).toContain("drv-A");
    expect(osdTracks[0]!.events.map((e) => e.role)).toEqual(["create", "update"]);
    expect(osdTracks[0]!.linkValues.order_id).toBe("ord-1");
    expect(osdTracks[1]!.events).toHaveLength(1);
  });

  it("supports toggling additional temporal columns like ORDER_APPOINT_TIME", () => {
    const secOrders = makeSection({
      id: "s-orders",
      title: "orders",
      columns: ["ORDER_ID", "ORDER_APPOINT_TIME", "CREATED_TIME", "UPDATED_TIME"],
      columnTypes: ["varchar", "datetime", "datetime", "datetime"],
      workingRows: [["ord-1", "2026-12-10 12:00:00", "2026-12-10 09:00:00", "2026-12-10 09:15:30"]],
    });

    const timeline = buildTestSheetTimelineModel([secOrders], {
      "s-orders": [1, 2, 3],
    });
    expect(timeline.groups[0]!.tracks[0]!.events).toHaveLength(3);
    expect(timeline.groups[0]!.tracks[0]!.events[2]!.role).toBe("other");
  });

  it("adapts tick precision to minutes/seconds when clustered within one hour and compresses multi-year gaps", () => {
    const secSameHour = makeSection({
      id: "s-hour",
      title: "order_send_drivers",
      columns: ["ID", "CREATED_TIME", "UPDATED_TIME"],
      columnTypes: ["varchar", "datetime", "datetime"],
      workingRows: [
        ["1", "2026-12-12 09:05:10", "2026-12-12 09:12:20"],
        ["2", "2026-12-12 09:08:00", "2026-12-12 09:18:45"],
      ],
    });
    const hourTimeline = buildTestSheetTimelineModel([secSameHour]);
    const hourScale = buildAdaptiveTimeScale(hourTimeline.allEvents);
    expect(hourScale.contextDateLabel).toBe("2026-12-12");
    expect(hourScale.gaps).toHaveLength(0);
    // Concentrated within ~13m -> HH:mm:ss precision
    expect(hourScale.ticks[0]!.label).toMatch(/^\d{2}:\d{2}:\d{2}$/);

    const secCrossYear = makeSection({
      id: "s-year",
      title: "orders",
      columns: ["ORDER_ID", "CREATED_TIME", "UPDATED_TIME"],
      columnTypes: ["varchar", "datetime", "datetime"],
      workingRows: [
        ["ord-old", "2024-01-10 08:00:00", "2026-12-12 09:00:00"],
        ["ord-new-1", "2026-12-12 09:05:00", "2026-12-12 09:20:00"],
        ["ord-new-2", "2026-12-14 09:10:00", "2026-12-14 09:40:00"],
      ],
    });
    const yearTimeline = buildTestSheetTimelineModel([secCrossYear]);
    const yearScale = buildAdaptiveTimeScale(yearTimeline.allEvents);
    // Only the >5 day gap (2024 -> 2026-12-12) should be compressed; the 2-day gap (12-12 -> 12-14) stays uncompressed
    expect(yearScale.gaps).toHaveLength(1);
    const clusterStart = yearScale.mapTsToRatio(Date.parse("2026-12-12T00:00:00"));
    const clusterEnd = yearScale.mapTsToRatio(Date.parse("2026-12-14T23:59:59"));
    expect(clusterEnd - clusterStart).toBeGreaterThan(0.35);
    expect(formatElapsedDhms((2 * 86400 + 3 * 3600 + 4 * 60 + 5) * 1000)).toBe("2天：3小时：4分：5秒");
  });

  it("extracts STATUS code:meaning label for the last timestamp event of each track", () => {
    const secOsd = makeSection({
      id: "s-status",
      title: "order_send_drivers",
      columns: ["ID", "ORDER_CONFIRMED_STATUS", "CREATED_TIME", "UPDATED_TIME"],
      columnTypes: ["varchar", "tinyint", "datetime", "datetime"],
      columnComments: ["ID", "0:未処理, 1:受けない, 2:受け付ける", "作成日時", "更新日時"],
      workingRows: [["osd-1", 2, "2026-12-12 09:00:00", "2026-12-12 09:05:00"]],
    });

    const timeline = buildTestSheetTimelineModel([secOsd]);
    const track = timeline.groups[0]!.tracks[0]!;
    expect(track.statusLabel).toBe("2：受け付ける");
    expect(track.lastEventId).toBe(track.events[1]!.id);
  });

  it("inverts adaptive scale ratios to timestamps and formats snapped cell values", () => {
    const sec = makeSection({
      id: "s-drag",
      title: "orders",
      columns: ["ORDER_ID", "CREATED_TIME", "UPDATED_TIME"],
      columnTypes: ["varchar", "datetime", "datetime"],
      workingRows: [["ord-1", "2026-12-13 09:00:00", "2026-12-13 10:00:00"]],
    });
    const timeline = buildTestSheetTimelineModel([sec]);
    const scale = buildAdaptiveTimeScale(timeline.allEvents);
    const midTs = scale.mapRatioToTs(0.5);
    expect(Math.abs(midTs - Date.parse("2026-12-13T09:30:00"))).toBeLessThan(1000);
    expect(snapTimestampMs(Date.parse("2026-12-13T09:30:22"), 3_600_000, false)).toBe(Date.parse("2026-12-13T09:30:00"));
    expect(formatTimestampForCell(Date.parse("2026-12-13T09:30:00"), "2026-12-13 09:00:00")).toBe("2026-12-13 09:30:00");
    expect(formatTimestampForCell(Date.parse("2026-12-13T09:30:00"), "2026-12-13")).toBe("2026-12-13");
  });
});
