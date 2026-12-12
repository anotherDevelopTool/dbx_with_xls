import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useTestSheetStore } from "@/stores/testSheetStore";
import type { ConnectionConfig } from "@/types/database";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    analyzeEditableQueryEditability: vi.fn(),
    analyzeTestSheetSqlDecomposition: vi.fn(),
    cancelQuery: vi.fn(),
    executeMulti: vi.fn(),
    getColumns: vi.fn(),
    listIndexes: vi.fn(),
    prepareQueryPaginationExecutionPlan: vi.fn(),
  };
});

describe("Test Sheet Export Cancellation", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("cancels active query via cancelQuery, stops remaining statements, and keeps extracted sections", async () => {
    const connectionStore = useConnectionStore();
    const conn: ConnectionConfig = {
      id: "conn-cancel",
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
    const sourceTab = queryStore.tabs.find((t) => t.id === tabId)!;
    sourceTab.sql = "SELECT * FROM users;\nSELECT * FROM orders;";

    vi.mocked(api.analyzeTestSheetSqlDecomposition).mockResolvedValue({
      shouldDecompose: false,
      tables: [],
      ambiguousColumns: [],
    });
    vi.mocked(api.prepareQueryPaginationExecutionPlan).mockResolvedValue({
      paginationError: undefined,
      sqlToExecute: "SELECT * FROM users LIMIT 100 OFFSET 0",
    } as never);
    vi.mocked(api.analyzeEditableQueryEditability).mockResolvedValue({
      editable: false,
      reason: "no-primary-key",
    });
    vi.mocked(api.cancelQuery).mockResolvedValue(true);

    const testSheetStore = useTestSheetStore();
    let callCount = 0;
    let capturedSecondExecId = "";

    vi.mocked(api.executeMulti).mockImplementation(async (_cid, _db, _sql, _schema, execId) => {
      callCount += 1;
      if (callCount === 1) {
        return [
          {
            columns: ["id", "name"],
            rows: [[1, "Alice"]],
            affected_rows: 0,
            execution_time_ms: 5,
          },
        ];
      }
      capturedSecondExecId = execId;
      const activeSession = Object.values(testSheetStore.sessions)[0]!;
      await testSheetStore.cancelExport(activeSession.id);
      throw new Error("Query cancelled");
    });

    const session = await testSheetStore.exportFromQueryTab(tabId);
    expect(session).not.toBeNull();
    expect(session!.isExporting).toBe(false);
    expect(session!.exportCancelled).toBe(true);
    expect(session!.sections).toHaveLength(1);
    expect(session!.sections[0]!.title).toBe("users");
    expect(api.cancelQuery).toHaveBeenCalledWith(capturedSecondExecId);
  });
});
