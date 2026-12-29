import { describe, expect, it } from "vitest";
import { buildSearchEnginePaginatedRequest, parseSearchEngineRequest, projectSearchEngineResultWithSchema, splitSearchEngineRestStatements } from "../testSheetSearchEngine";
import { extractTestSheetStatements } from "../testSheetSql";
import type { ColumnInfo, QueryResult } from "@/types/database";

describe("testSheetSearchEngine (OpenSearch / Elasticsearch)", () => {
  it("splits multi-request REST DSL blocks and extracts index names", () => {
    const script = ["GET /orders/_search", '{ "query": { "match_all": {} } }', "", "POST /users/_search", '{ "query": { "term": { "active": true } } }'].join("\n");

    const blocks = splitSearchEngineRestStatements(script);
    expect(blocks).toHaveLength(2);
    expect(blocks![0]!.title).toBe("orders");
    expect(blocks![1]!.title).toBe("users");

    const extracted = extractTestSheetStatements(script, "elasticsearch");
    expect(extracted).toHaveLength(2);
    expect(extracted[0]!.title).toBe("orders");
    expect(extracted[1]!.title).toBe("users");

    expect(parseSearchEngineRequest("SELECT * FROM audit_logs WHERE level = 'ERROR'").indexName).toBe("audit_logs");
  });

  it("injects from, size, and track_total_hits into _search REST requests", () => {
    const res = buildSearchEnginePaginatedRequest('GET /orders/_search\n{"query":{"match_all":{}}}', 3, 50);
    expect(res.isSearchRest).toBe(true);
    const bodyText = res.sqlToExecute.split("\n").slice(1).join("\n");
    const body = JSON.parse(bodyText);
    expect(body.from).toBe(100);
    expect(body.size).toBe(50);
    expect(body.track_total_hits).toBe(true);
    expect(body.query).toEqual({ match_all: {} });

    const noBody = buildSearchEnginePaginatedRequest("GET /orders/_search", 1, 25);
    const noBodyJson = JSON.parse(noBody.sqlToExecute.split("\n").slice(1).join("\n"));
    expect(noBodyJson).toEqual({ from: 0, size: 25, track_total_hits: true });
  });

  it("projects raw OpenSearch JSON hits into a schema-typed flat table using index mapping", () => {
    const mappingCols: ColumnInfo[] = [
      { name: "order_no", data_type: "text", is_nullable: true, is_primary_key: false },
      { name: "order_no.keyword", data_type: "keyword", is_nullable: true, is_primary_key: false },
      { name: "created_at", data_type: "date", is_nullable: true, is_primary_key: false },
      { name: "customer", data_type: "object", is_nullable: true, is_primary_key: false },
      { name: "customer.name", data_type: "text", is_nullable: true, is_primary_key: false },
      { name: "customer.name.keyword", data_type: "keyword", is_nullable: true, is_primary_key: false },
      { name: "customer.vip", data_type: "boolean", is_nullable: true, is_primary_key: false },
      { name: "items", data_type: "nested", is_nullable: true, is_primary_key: false },
      { name: "items.sku", data_type: "keyword", is_nullable: true, is_primary_key: false },
    ];

    const rawBody = JSON.stringify({
      hits: {
        total: { value: 42, relation: "eq" },
        hits: [
          {
            _index: "orders",
            _id: "doc-1",
            _source: {
              order_no: "ORD-001",
              created_at: "2026-12-29T10:00:00Z",
              customer: { name: "Alice", vip: true },
              items: [{ sku: "SKU-1", qty: 2 }],
              extra_note: "rush",
            },
          },
          {
            _index: "orders",
            _id: "doc-2",
            _source: {
              order_no: "ORD-002",
              created_at: "2026-12-29T11:30:00Z",
              customer: { name: "Bob", vip: false },
              items: [],
            },
          },
        ],
      },
    });

    const qr: QueryResult = {
      columns: ["_id", "order_no"],
      rows: [],
      affected_rows: 2,
      execution_time_ms: 15,
      elasticsearch_raw_body: rawBody,
    };

    const projected = projectSearchEngineResultWithSchema(qr, mappingCols);
    expect(projected).not.toBeNull();
    // Deduplicates `.keyword`, expands `customer` object to leaf columns, keeps `items` nested as JSON, appends dynamic `extra_note`.
    expect(projected!.columns).toEqual(["_id", "order_no", "created_at", "customer.name", "customer.vip", "items", "extra_note"]);
    expect(projected!.columnTypes).toEqual(["keyword", "text", "date", "text", "boolean", "nested", "text"]);
    expect(projected!.totalRows).toBe(42);
    expect(projected!.rows[0]).toEqual(["doc-1", "ORD-001", "2026-12-29T10:00:00Z", "Alice", true, '[{"sku":"SKU-1","qty":2}]', "rush"]);
    expect(projected!.rows[1]).toEqual(["doc-2", "ORD-002", "2026-12-29T11:30:00Z", "Bob", false, "[]", null]);
  });

  it("expands JSON-string object cells from tabular rows when raw body is absent", () => {
    const mappingCols: ColumnInfo[] = [
      { name: "meta", data_type: "object", is_nullable: true, is_primary_key: false },
      { name: "meta.region", data_type: "keyword", is_nullable: true, is_primary_key: false },
      { name: "meta.latency_ms", data_type: "integer", is_nullable: true, is_primary_key: false },
    ];

    const qr: QueryResult = {
      columns: ["_id", "meta"],
      rows: [["id-1", '{"region":"ap-northeast-1","latency_ms":128}']],
      affected_rows: 1,
      execution_time_ms: 8,
    };

    const projected = projectSearchEngineResultWithSchema(qr, mappingCols);
    expect(projected!.columns).toEqual(["_id", "meta.region", "meta.latency_ms"]);
    expect(projected!.columnTypes).toEqual(["keyword", "keyword", "integer"]);
    expect(projected!.rows).toEqual([["id-1", "ap-northeast-1", 128]]);
  });
});
