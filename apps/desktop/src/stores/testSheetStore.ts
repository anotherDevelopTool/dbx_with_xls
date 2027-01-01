import { defineStore } from "pinia";
import { ref } from "vue";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { formatError } from "@/lib/backend/errorUtils";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import { formatMetadataColumnTypeLabel } from "@/lib/dataGrid/dataGridColumnType";
import { sortDataGridRowIndexes, type DataGridSortDirection } from "@/lib/dataGrid/dataGridSort";
import type { DataGridTableMeta } from "@/lib/dataGrid/dataGridSql";
import { loadTableColumns, loadTableMetadata } from "@/lib/metadata/tableMetadataCache";
import {
  allEditableColumnsWriteable,
  allPrimaryKeysPresent,
  analyzeQueryDisplayStructure,
  analyzeSelectStructureForDisplay,
  flattenSimpleDerivedTablesForDisplay,
  foldUnquotedPostgresMetadataIdentifier,
  hasUnparsedQuerySource,
  resolveMetadataColumnName,
  resolveSourceColumnsByOrdinal,
  sourceColumnsForResult,
  type EditableQueryInfo,
  type EditableQuerySource,
  type QueryDisplayStructure,
} from "@/lib/sql/sqlAnalysis";
import { buildQueryWithHiddenPrimaryKeys } from "@/lib/sql/editableQueryHiddenKeys";
import { queryTimeoutSecsForConnection } from "@/lib/sql/queryTimeout";
import { effectiveQueryResultMaxRows } from "@/lib/dataGrid/queryResultRowLimit";
import { connectionQueryExecutionSchema, connectionUsesDatabaseObjectTreeMode, effectiveDatabaseTypeForConnection, metadataSchemaForConnection } from "@/lib/database/jdbcDialect";
import { uuid } from "@/lib/common/utils";
import { buildDisplayedRowsForDiff, cellsEqual, computeTestSheetSectionDiff } from "@/lib/testSheet/testSheetDiff";
import { applyDateDeltaToCell, type DateTimeDelta } from "@/lib/testSheet/testSheetDate";
import { executeSalesforceStagedImportPlan, executeTestSheetFullSyncPlan, executeTestSheetImportPlan, sectionChangeCounts, sessionTotalChangeCount, TEST_SHEET_BATCH_SIZE, type TestSheetCommitExecutionOptions } from "@/lib/testSheet/testSheetImport";
import { buildCascadeClonePlan, buildLinkedOverlayQuerySql, collectPaginatedLinkedTargets, dedupeOverlayRows } from "@/lib/testSheet/testSheetRelations";
import { getTestSheetSnapshot, saveTestSheetSnapshot } from "@/lib/testSheet/testSheetSnapshots";
import { generateSmartFillValue, type TestSheetSmartFillMode } from "@/lib/testSheet/testSheetSmartFill";
import { getSectionPrimaryKeyColumnIndexes, getSectionVisibleColumnIndexes, mergeTestSheetCellStyle, normalizeVisualRange, readSectionVisualCell, readSectionVisualCellStyle, resolveSectionVisualRow } from "@/lib/testSheet/testSheetSelection";
import { computeDefaultHiddenColumnIndexes, deriveTestSheetStatementTitle, extractTestSheetStatements } from "@/lib/testSheet/testSheetSql";
import {
  analyzeSalesforceSoql,
  augmentRootSoqlForRelations,
  buildSalesforceModstampProbeSql,
  buildSalesforcePaginatedSoql,
  buildSalesforceParentSectionQueryPlan,
  computeSalesforceHiddenExtraColumnIndexes,
  computeSalesforceReadOnlyColumnIndexes,
  ensureSalesforceIdInSoql,
  extractRelationIdsFromRows,
  extractSalesforceSubqueryChildSections,
  findSalesforceSubqueryColumnNames,
  formatSalesforceColumnCommentWithPicklist,
  isSalesforceDatabaseType,
  isSalesforceTempRef,
  normalizeSalesforceSectionColumns,
  resolveSalesforceRelationChains,
  type SalesforceRelationNode,
} from "@/lib/testSheet/testSheetSalesforce";
import { buildSearchEnginePaginatedRequest, isSearchEngineDatabaseType, parseSearchEngineRequest, projectSearchEngineResultWithSchema } from "@/lib/testSheet/testSheetSearchEngine";
import type { ColumnInfo, ConnectionConfig, DatabaseType, QueryResult, QueryTab } from "@/types/database";
import type { TestSheetActiveSelection, TestSheetCellStyle, TestSheetDiffRow, TestSheetImportPlan, TestSheetLayoutPreset, TestSheetLinkedAnchorState, TestSheetSection, TestSheetSectionEditability, TestSheetSession, TestSheetViewMode, TestSheetVisualRange } from "@/types/testSheet";

function cloneRows(rows: readonly CellValue[][]): CellValue[][] {
  return rows.map((row) => [...row]);
}

function cloneNestedRecord<T extends object>(source: Record<number, Record<number, T>>): Record<number, Record<number, T>> {
  const copy: Record<number, Record<number, T>> = {};
  for (const [rKey, cols] of Object.entries(source)) {
    const colCopy: Record<number, T> = {};
    for (const [cKey, val] of Object.entries(cols)) {
      colCopy[Number(cKey)] = { ...val };
    }
    copy[Number(rKey)] = colCopy;
  }
  return copy;
}

function cloneDirtyRows(source: Record<number, Record<number, CellValue>>): Record<number, Record<number, CellValue>> {
  const copy: Record<number, Record<number, CellValue>> = {};
  for (const [rKey, cols] of Object.entries(source)) {
    copy[Number(rKey)] = { ...cols };
  }
  return copy;
}

interface SectionUndoSnapshot {
  workingRows: CellValue[][];
  dirtyRows: Record<number, Record<number, CellValue>>;
  deletedRows: number[];
  newRows: CellValue[][];
  cellStyles: Record<number, Record<number, TestSheetCellStyle>>;
  newRowStyles: Record<number, Record<number, TestSheetCellStyle>>;
}

const MAX_UNDO_HISTORY = 50;
const DEFAULT_TEST_SHEET_PAGE_SIZE = 100;

function normalizeTestSheetPageSize(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return DEFAULT_TEST_SHEET_PAGE_SIZE;
  }
  return Math.min(5000, Math.max(10, Math.floor(value)));
}

function editableSourcesFromAnalysis(analysis: EditableQueryInfo): EditableQuerySource[] {
  if (analysis.sources?.length) return analysis.sources;
  return [
    {
      key: `${analysis.tableAlias ?? analysis.tableName}:0`,
      catalog: analysis.catalog,
      catalogQuoted: analysis.catalogQuoted,
      schema: analysis.schema,
      schemaQuoted: analysis.schemaQuoted,
      tableName: analysis.tableName,
      tableNameQuoted: analysis.tableNameQuoted,
      alias: analysis.tableAlias,
    },
  ];
}

function bindSectionColumnsForSource(dbType: string, analysis: EditableQueryInfo, source: EditableQuerySource, tableColumns: readonly { name: string }[]): EditableQueryInfo {
  const metadataNames = tableColumns.map((col) => col.name);
  return {
    ...analysis,
    columns: analysis.columns.map((column) => {
      if (!column.sourceName) return column;
      if (column.sourceKey && column.sourceKey !== source.key) return column;
      if (!column.sourceKey && column.sourceQualifier) return column;
      const canonical = resolveMetadataColumnName(dbType, column.sourceName, column.sourceNameQuoted, metadataNames);
      if (!canonical) return column;
      return { ...column, sourceName: canonical, sourceKey: source.key };
    }),
  };
}

function expandStarColumns(analysis: EditableQueryInfo, source: EditableQuerySource, tableColumns: readonly { name: string }[]): EditableQueryInfo {
  if (analysis.selectStar || !analysis.columns.some((col) => col.star)) return analysis;
  return {
    ...analysis,
    columns: analysis.columns.flatMap((col) => {
      if (!col.star) return [col];
      if (col.sourceKey && col.sourceKey !== source.key) return [col];
      return tableColumns.map((tableCol) => ({
        resultName: tableCol.name,
        sourceName: tableCol.name,
        sourceKey: source.key,
        star: false,
        expression: tableCol.name,
      }));
    }),
  };
}

function resolveSectionMetadataTarget(sourceTab: Pick<QueryTab, "connectionId" | "database" | "schema" | "catalog">, source: EditableQuerySource, conn: ConnectionConfig | undefined, dbType: string, executionDatabase: string) {
  const qualifiedDatabase = dbType === "sqlserver" ? source.catalog : connectionUsesDatabaseObjectTreeMode(conn) ? source.schema : undefined;
  const database = qualifiedDatabase || executionDatabase || conn?.database || sourceTab.database;
  const foldedSchema = foldUnquotedPostgresMetadataIdentifier(dbType, source.schema, source.schemaQuoted);
  const rawSchema = foldedSchema || (dbType === "sqlserver" ? "" : sourceTab.schema) || "";
  const resolvedSchema = (dbType === "sqlserver" && !source.schema) || ((dbType === "postgres" || dbType === "kwdb") && !source.schema && !sourceTab.schema) ? "" : metadataSchemaForConnection(conn, database, rawSchema || undefined);
  const tableName = foldUnquotedPostgresMetadataIdentifier(dbType, source.tableName, source.tableNameQuoted) ?? source.tableName;
  const catalog = source.catalog ?? sourceTab.catalog;

  return {
    connectionId: sourceTab.connectionId,
    database,
    schema: resolvedSchema || "",
    tableName,
    databaseType: dbType,
    driverProfile: conn?.driver_profile || conn?.db_type,
    catalog,
    writeSchema: dbType === "sqlserver" && !source.schema ? undefined : resolvedSchema || undefined,
  };
}

interface LoadedDisplaySource {
  source: EditableQuerySource;
  columns: readonly ColumnInfo[];
  tableMeta?: DataGridTableMeta;
}

function buildOrdinalDisplayMetadataFromSources(
  dbType: string,
  analysis: EditableQueryInfo,
  resultColumns: readonly string[],
  loadedSources: readonly LoadedDisplaySource[],
  derivedOutputColumns?: ReadonlyMap<string, string[]>,
): {
  comments: Array<string | undefined>;
  typeLabels: Array<string | undefined>;
  sourceColumns: Array<string | undefined>;
} {
  const tableSources = loadedSources.map((loaded) => {
    const derived = derivedOutputColumns?.get(loaded.source.tableName);
    return {
      source: loaded.source,
      columns: derived ? derived.map((name) => ({ name })) : loaded.columns,
    };
  });
  const refs = resolveSourceColumnsByOrdinal(dbType, analysis, tableSources, resultColumns.length);
  const singleSource = loadedSources.length === 1 ? loadedSources[0] : undefined;
  const comments: Array<string | undefined> = [];
  const typeLabels: Array<string | undefined> = [];
  const sourceColumns: Array<string | undefined> = [];

  for (let i = 0; i < resultColumns.length; i += 1) {
    const ref = refs[i];
    const matchedSource = ref ? loadedSources.find((entry) => entry.source.key === ref.sourceKey) : undefined;
    let column = ref ? matchedSource?.columns.find((candidate) => candidate.name === ref.sourceColumn) : undefined;
    if (!ref && singleSource) {
      const projection = !analysis.selectStar && analysis.columns.length === resultColumns.length ? analysis.columns[i] : undefined;
      const candidateName = projection?.sourceName ?? resultColumns[i]?.trim();
      if (candidateName) {
        const lower = candidateName.toLowerCase();
        const matches = singleSource.columns.filter((col) => col.name.toLowerCase() === lower);
        if (matches.length === 1) column = matches[0];
      }
    }
    sourceColumns.push(column?.name ?? ref?.sourceColumn);
    comments.push(column?.comment?.trim() || undefined);
    typeLabels.push(
      column
        ? formatMetadataColumnTypeLabel({
            dataType: column.data_type,
            characterMaximumLength: column.character_maximum_length,
            numericPrecision: column.numeric_precision,
            numericScale: column.numeric_scale,
          }) || undefined
        : undefined,
    );
  }

  return { comments, typeLabels, sourceColumns };
}

async function resolveDisplayMetadataFromSql(
  sourceTab: Pick<QueryTab, "connectionId" | "database" | "schema" | "catalog">,
  sql: string,
  conn: ConnectionConfig | undefined,
  effectiveDbType: DatabaseType,
  executionDatabase: string,
): Promise<{
  tableMeta?: DataGridTableMeta;
  resolveForResult: (result: QueryResult) => {
    columnComments?: Array<string | undefined>;
    columnTypeLabels?: Array<string | undefined>;
    sourceColumns?: Array<string | undefined>;
  };
} | null> {
  const flattened = flattenSimpleDerivedTablesForDisplay(sql);
  if (hasUnparsedQuerySource(flattened) && !analyzeQueryDisplayStructure(flattened)) return null;
  let analysis = analyzeSelectStructureForDisplay(flattened);
  let displayStructure: QueryDisplayStructure | undefined;
  if (!analysis) {
    displayStructure = analyzeQueryDisplayStructure(flattened) ?? undefined;
    if (!displayStructure) return null;
    analysis = displayStructure.analysis;
  }
  const sources = editableSourcesFromAnalysis(analysis);
  if (!sources.length) return null;

  const loadedSources: LoadedDisplaySource[] = await Promise.all(
    sources.map(async (source) => {
      if (displayStructure?.derivedOutputColumns.has(source.tableName)) {
        return { source, columns: [] };
      }
      const metaReq = resolveSectionMetadataTarget(sourceTab, source, conn, effectiveDbType, executionDatabase);
      try {
        const loaded = await loadTableColumns({
          connectionId: metaReq.connectionId,
          database: metaReq.database,
          schema: metaReq.schema,
          tableName: metaReq.tableName,
          databaseType: metaReq.databaseType,
          driverProfile: metaReq.driverProfile,
          catalog: metaReq.catalog,
        });
        return {
          source,
          columns: loaded.columns,
          tableMeta: {
            catalog: metaReq.catalog,
            database: metaReq.database,
            schema: metaReq.writeSchema || loaded.schema,
            tableName: metaReq.tableName,
            primaryKeys: loaded.columns.filter((c) => c.is_primary_key).map((c) => c.name),
            columns: loaded.columns,
          },
        };
      } catch {
        return { source, columns: [] };
      }
    }),
  );

  const singleTableMeta = loadedSources.length === 1 ? loadedSources[0]?.tableMeta : undefined;
  return {
    tableMeta: singleTableMeta,
    resolveForResult: (result: QueryResult) => {
      if (!result.columns.length) return {};
      const info = buildOrdinalDisplayMetadataFromSources(effectiveDbType, analysis!, result.columns, loadedSources, displayStructure?.derivedOutputColumns);
      return {
        columnComments: info.comments,
        columnTypeLabels: info.typeLabels,
        sourceColumns: info.sourceColumns,
      };
    },
  };
}

interface ResolvedStatementMetaResult {
  editability: TestSheetSectionEditability;
  columnComments?: Array<string | undefined>;
  columnTypeLabels?: Array<string | undefined>;
  salesforceReadOnlyColumnIndexes?: number[];
}

async function resolveStatementExecutionAndEditability(
  sourceTab: Pick<QueryTab, "connectionId" | "database" | "schema" | "catalog">,
  sql: string,
  conn: ConnectionConfig | undefined,
  effectiveDbType: DatabaseType | undefined,
  executionDatabase: string,
): Promise<{
  executedSql: string;
  editabilityPromise: (result: QueryResult) => Promise<ResolvedStatementMetaResult>;
}> {
  if (!effectiveDbType) {
    return {
      executedSql: sql,
      editabilityPromise: async () => ({
        editability: { editable: false, reason: "metadata-unavailable", allowInsert: false, allowDelete: false },
      }),
    };
  }

  // Dedicated Salesforce SOQL path: avoids generic sqlparser failures on SOQL syntax,
  // never expands to FIELDS(ALL), and kicks off describe metadata asynchronously so
  // the SOQL query itself does not wait on a 1MB sObject describe round-trip.
  if (isSalesforceDatabaseType(effectiveDbType)) {
    const sfAnalysis = analyzeSalesforceSoql(sql);
    if (!sfAnalysis.sObject) {
      return {
        executedSql: sfAnalysis.cleanedSql || sql,
        editabilityPromise: async () => ({
          editability: { editable: false, reason: "metadata-unavailable", allowInsert: false, allowDelete: false },
        }),
      };
    }

    const { sql: idPreparedSql, injectedId } = ensureSalesforceIdInSoql(sfAnalysis.cleanedSql);
    const sObjectName = sfAnalysis.sObject;

    // Kick off describe metadata fetch immediately in parallel with query execution.
    const metadataPromise = loadTableMetadata({
      connectionId: sourceTab.connectionId,
      database: executionDatabase,
      schema: undefined,
      tableName: sObjectName,
      databaseType: effectiveDbType,
      driverProfile: conn?.driver_profile,
      catalog: sourceTab.catalog,
    }).catch(() => null);

    return {
      executedSql: idPreparedSql,
      editabilityPromise: async (result: QueryResult): Promise<ResolvedStatementMetaResult> => {
        if (injectedId && result.columns.length > 0 && result.columns[0]?.toLowerCase() === "id") {
          const hidden = new Set(result.hidden_column_indexes ?? []);
          hidden.add(0);
          result.hidden_column_indexes = [...hidden];
        }

        const loaded = await metadataPromise;
        const metaCols = loaded?.metadata?.columns ?? [];
        const byLower = new Map<string, ColumnInfo>();
        for (const col of metaCols) {
          byLower.set(col.name.toLowerCase(), col);
        }

        const columnComments = result.columns.map((colName) => {
          const info = byLower.get(colName.toLowerCase());
          return info ? formatSalesforceColumnCommentWithPicklist(info) : undefined;
        });
        const columnTypeLabels = result.columns.map((colName) => {
          const info = byLower.get(colName.toLowerCase());
          return info
            ? formatMetadataColumnTypeLabel({
                dataType: info.data_type,
                characterMaximumLength: info.character_maximum_length,
                numericPrecision: info.numeric_precision,
                numericScale: info.numeric_scale,
              }) || undefined
            : undefined;
        });
        const sourceColumns = result.columns.map((colName) => {
          if (colName.includes(".")) return undefined;
          return byLower.get(colName.toLowerCase())?.name ?? colName;
        });

        const hasIdCol = result.columns.some((c) => c.toLowerCase() === "id");
        const tableMeta: DataGridTableMeta = {
          catalog: sourceTab.catalog,
          database: executionDatabase,
          schema: undefined,
          tableName: loaded?.metadata?.tableName || sObjectName,
          primaryKeys: hasIdCol ? ["Id"] : [],
          columns: metaCols,
        };
        const sfReadOnly = computeSalesforceReadOnlyColumnIndexes(result.columns, metaCols);
        const editable = !sfAnalysis.hasGroupByOrAggregate && hasIdCol;

        return {
          editability: {
            editable,
            reason: editable ? undefined : sfAnalysis.hasGroupByOrAggregate ? "complex-source" : "no-primary-key",
            tableMeta,
            sourceColumns,
            allowInsert: editable,
            allowDelete: editable,
          },
          columnComments,
          columnTypeLabels,
          salesforceReadOnlyColumnIndexes: sfReadOnly,
        };
      },
    };
  }

  // Dedicated OpenSearch / Elasticsearch / Easysearch path:
  // Fetches the index `_mapping` schema in parallel with the search request and
  // projects JSON documents (`_source` / `elasticsearch_raw_body`) into flat,
  // schema-typed table columns (enabling timeline, chart, sort, diff, and linking).
  if (isSearchEngineDatabaseType(effectiveDbType)) {
    const parsedReq = parseSearchEngineRequest(sql);
    const indexName = parsedReq.indexName || sourceTab.database || "";

    const metadataPromise = indexName
      ? loadTableMetadata({
          connectionId: sourceTab.connectionId,
          database: executionDatabase,
          schema: undefined,
          tableName: indexName,
          databaseType: effectiveDbType,
          driverProfile: conn?.driver_profile,
          catalog: sourceTab.catalog,
        }).catch(() => null)
      : Promise.resolve(null);

    return {
      executedSql: sql,
      editabilityPromise: async (result: QueryResult): Promise<ResolvedStatementMetaResult> => {
        const loaded = await metadataPromise;
        const metaCols = loaded?.metadata?.columns ?? [];
        const projected = projectSearchEngineResultWithSchema(result, metaCols);
        if (projected) {
          result.columns = projected.columns;
          result.column_types = projected.columnTypes;
          result.rows = projected.rows;
          if (projected.totalRows !== undefined) {
            result.affected_rows = projected.totalRows;
          }
        }
        const hasIdCol = result.columns.includes("_id");
        const tableMeta: DataGridTableMeta | undefined = indexName
          ? {
              catalog: sourceTab.catalog,
              database: executionDatabase,
              schema: undefined,
              tableName: loaded?.metadata?.tableName || indexName,
              primaryKeys: hasIdCol ? ["_id"] : [],
              columns: metaCols,
            }
          : undefined;
        return {
          editability: {
            editable: false,
            reason: "unsupported",
            tableMeta,
            sourceColumns: result.columns.map((c) => c),
            allowInsert: false,
            allowDelete: false,
          },
          columnTypeLabels: projected?.columnTypeLabels,
        };
      },
    };
  }

  try {
    const editability = await api.analyzeEditableQueryEditability(sql);
    if (!editability.editable) {
      const displayFallback = await resolveDisplayMetadataFromSql(sourceTab, sql, conn, effectiveDbType, executionDatabase);
      return {
        executedSql: sql,
        editabilityPromise: async (result: QueryResult) => {
          const display = displayFallback?.resolveForResult(result);
          return {
            editability: {
              editable: false,
              reason: editability.reason,
              tableMeta: displayFallback?.tableMeta,
              sourceColumns: display?.sourceColumns,
              allowInsert: false,
              allowDelete: false,
            },
            columnComments: display?.columnComments,
            columnTypeLabels: display?.columnTypeLabels,
          };
        },
      };
    }

    const sources = editableSourcesFromAnalysis(editability.analysis);
    if (sources.length !== 1) {
      const displayFallback = await resolveDisplayMetadataFromSql(sourceTab, sql, conn, effectiveDbType, executionDatabase);
      return {
        executedSql: sql,
        editabilityPromise: async (result: QueryResult) => {
          const display = displayFallback?.resolveForResult(result);
          return {
            editability: {
              editable: false,
              reason: "complex-source",
              tableMeta: displayFallback?.tableMeta,
              sourceColumns: display?.sourceColumns,
              allowInsert: false,
              allowDelete: false,
            },
            columnComments: display?.columnComments,
            columnTypeLabels: display?.columnTypeLabels,
          };
        },
      };
    }

    const source = sources[0]!;
    const metaReq = resolveSectionMetadataTarget(sourceTab, source, conn, effectiveDbType, executionDatabase);
    const loaded = await loadTableMetadata({
      connectionId: metaReq.connectionId,
      database: metaReq.database,
      schema: metaReq.schema,
      tableName: metaReq.tableName,
      databaseType: metaReq.databaseType,
      driverProfile: metaReq.driverProfile,
      catalog: metaReq.catalog,
    });
    const metadata = loaded.metadata;
    if (!metadata.columns.length) {
      return {
        executedSql: sql,
        editabilityPromise: async () => ({
          editability: { editable: false, reason: "metadata-unavailable", allowInsert: false, allowDelete: false },
        }),
      };
    }

    const tableMeta: DataGridTableMeta = {
      catalog: metaReq.catalog,
      database: metaReq.database,
      schema: metaReq.writeSchema || metadata.schema,
      tableName: metadata.tableName,
      primaryKeys: metadata.primaryKeys,
      columns: metadata.columns,
    };

    const isView = Boolean(metadata.tableType?.toUpperCase().includes("VIEW"));
    const primaryKeys = metadata.primaryKeys;
    const boundAnalysis = expandStarColumns(bindSectionColumnsForSource(effectiveDbType, editability.analysis, source, metadata.columns), source, metadata.columns);
    const displaySources: LoadedDisplaySource[] = [{ source, columns: metadata.columns, tableMeta }];

    if (isView) {
      return {
        executedSql: sql,
        editabilityPromise: async (result: QueryResult) => {
          const display = buildOrdinalDisplayMetadataFromSources(effectiveDbType, boundAnalysis, result.columns, displaySources);
          return {
            editability: {
              editable: false,
              reason: "metadata-unavailable",
              tableMeta,
              sourceColumns: display.sourceColumns,
              allowInsert: false,
              allowDelete: false,
            },
            columnComments: display.comments,
            columnTypeLabels: display.typeLabels,
          };
        },
      };
    }

    const existingResultNames = boundAnalysis.columns.map((c) => c.resultName);
    const missingPks = primaryKeys.filter((pk) => {
      if (boundAnalysis.selectStar) return false;
      return !boundAnalysis.columns.some((col) => (col.sourceName ?? col.resultName).toLowerCase() === pk.toLowerCase());
    });

    let executedSql = sql;
    let hiddenPks: Array<{ sourceName: string; alias: string }> = [];
    if (missingPks.length > 0) {
      const hiddenQuery = buildQueryWithHiddenPrimaryKeys({
        sql,
        databaseType: effectiveDbType,
        primaryKeys: missingPks,
        existingResultNames,
      });
      if (hiddenQuery?.sql) {
        executedSql = hiddenQuery.sql;
        hiddenPks = hiddenQuery.projections;
      }
    }

    return {
      executedSql,
      editabilityPromise: async (result: QueryResult): Promise<ResolvedStatementMetaResult> => {
        const display = buildOrdinalDisplayMetadataFromSources(effectiveDbType, boundAnalysis, result.columns, displaySources);
        const sourceCols = sourceColumnsForResult(boundAnalysis, result.columns, source.key, effectiveDbType, primaryKeys);
        if (sourceCols && hiddenPks.length > 0) {
          for (const proj of hiddenPks) {
            const idx = result.columns.findIndex((c) => c.toLowerCase() === proj.alias.toLowerCase());
            if (idx >= 0) sourceCols[idx] = proj.sourceName;
          }
        }
        const effectiveSourceCols = sourceCols ?? display.sourceColumns;

        if (result.execution_error) {
          return {
            editability: { editable: false, reason: "error", tableMeta, sourceColumns: effectiveSourceCols, allowInsert: false, allowDelete: false },
            columnComments: display.comments,
            columnTypeLabels: display.typeLabels,
          };
        }
        if (primaryKeys.length === 0) {
          return {
            editability: { editable: false, reason: "no-primary-key", tableMeta, sourceColumns: effectiveSourceCols, allowInsert: false, allowDelete: false },
            columnComments: display.comments,
            columnTypeLabels: display.typeLabels,
          };
        }

        let pkPresent = false;
        if (boundAnalysis.selectStar) {
          const metadataNames = metadata.columns.map((c) => c.name);
          const canonical = result.columns.flatMap((c) => {
            const name = resolveMetadataColumnName(effectiveDbType, c, undefined, metadataNames);
            return name ? [name] : [];
          });
          pkPresent = allPrimaryKeysPresent(primaryKeys, canonical);
        } else {
          pkPresent = primaryKeys.every((pk) => sourceCols?.some((sc) => sc?.toLowerCase() === pk.toLowerCase()));
        }

        if (!pkPresent) {
          return {
            editability: { editable: false, reason: "primary-key-not-returned", tableMeta, sourceColumns: effectiveSourceCols, allowInsert: false, allowDelete: false },
            columnComments: display.comments,
            columnTypeLabels: display.typeLabels,
          };
        }
        if (!allEditableColumnsWriteable(boundAnalysis, result.columns, undefined, effectiveDbType)) {
          return {
            editability: { editable: false, reason: "aliased-columns", tableMeta, sourceColumns: effectiveSourceCols, allowInsert: false, allowDelete: false },
            columnComments: display.comments,
            columnTypeLabels: display.typeLabels,
          };
        }
        return {
          editability: {
            editable: true,
            tableMeta,
            sourceColumns: effectiveSourceCols,
            allowInsert: true,
            allowDelete: true,
          },
          columnComments: display.comments,
          columnTypeLabels: display.typeLabels,
        };
      },
    };
  } catch {
    return {
      executedSql: sql,
      editabilityPromise: async () => ({
        editability: { editable: false, reason: "metadata-unavailable", allowInsert: false, allowDelete: false },
      }),
    };
  }
}

export const useTestSheetStore = defineStore("testSheet", () => {
  const sessions = ref<Record<string, TestSheetSession>>({});
  const sourceTabToSessionId = ref<Record<string, string>>({});
  const sourceTabSessionIds = ref<Record<string, string[]>>({});
  const activeSelection = ref<TestSheetActiveSelection | null>(null);
  const sectionHistory = ref<Record<string, { past: SectionUndoSnapshot[]; future: SectionUndoSnapshot[] }>>({});

  function captureSnapshot(section: TestSheetSection): SectionUndoSnapshot {
    return {
      workingRows: cloneRows(section.workingRows),
      dirtyRows: cloneDirtyRows(section.dirtyRows),
      deletedRows: [...section.deletedRows],
      newRows: cloneRows(section.newRows),
      cellStyles: cloneNestedRecord(section.cellStyles),
      newRowStyles: cloneNestedRecord(section.newRowStyles),
    };
  }

  function restoreSnapshot(section: TestSheetSection, snapshot: SectionUndoSnapshot) {
    section.workingRows = cloneRows(snapshot.workingRows);
    section.dirtyRows = cloneDirtyRows(snapshot.dirtyRows);
    section.deletedRows = [...snapshot.deletedRows];
    section.newRows = cloneRows(snapshot.newRows);
    section.cellStyles = cloneNestedRecord(snapshot.cellStyles);
    section.newRowStyles = cloneNestedRecord(snapshot.newRowStyles);
  }

  function pushUndoSnapshot(section: TestSheetSection) {
    const entry = sectionHistory.value[section.id] ?? { past: [], future: [] };
    entry.past.push(captureSnapshot(section));
    if (entry.past.length > MAX_UNDO_HISTORY) {
      entry.past.shift();
    }
    entry.future = [];
    sectionHistory.value[section.id] = entry;
  }

  function canUndo(sectionId: string | undefined): boolean {
    return Boolean(sectionId && (sectionHistory.value[sectionId]?.past.length ?? 0) > 0);
  }

  function canRedo(sectionId: string | undefined): boolean {
    return Boolean(sectionId && (sectionHistory.value[sectionId]?.future.length ?? 0) > 0);
  }

  function undoSection(sessionId: string, sectionId: string): boolean {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    const entry = sectionHistory.value[sectionId];
    if (!section || !entry || entry.past.length === 0) return false;
    entry.future.push(captureSnapshot(section));
    const previous = entry.past.pop()!;
    restoreSnapshot(section, previous);
    return true;
  }

  function redoSection(sessionId: string, sectionId: string): boolean {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    const entry = sectionHistory.value[sectionId];
    if (!section || !entry || entry.future.length === 0) return false;
    entry.past.push(captureSnapshot(section));
    const next = entry.future.pop()!;
    restoreSnapshot(section, next);
    return true;
  }

  function setActiveSelection(selection: TestSheetActiveSelection | null) {
    activeSelection.value = selection
      ? {
          sessionId: selection.sessionId,
          sectionId: selection.sectionId,
          anchor: { ...selection.anchor },
          focus: { ...selection.focus },
        }
      : null;
  }

  function clearActiveSelection(sessionId?: string) {
    if (!sessionId || activeSelection.value?.sessionId === sessionId) {
      activeSelection.value = null;
    }
  }

  function getSelectionForSection(sessionId: string, sectionId: string): TestSheetActiveSelection | null {
    const sel = activeSelection.value;
    if (!sel || sel.sessionId !== sessionId || sel.sectionId !== sectionId) return null;
    return sel;
  }

  function sectionVisibleColIndexes(section: Pick<TestSheetSection, "columns" | "hiddenColumnIndexes" | "userHiddenColumnIndexes">): number[] {
    return getSectionVisibleColumnIndexes(section);
  }

  function clampActiveSelectionForSection(sessionId: string, section: TestSheetSection) {
    const sel = getSelectionForSection(sessionId, section.id);
    if (!sel) return;
    const visibleCount = getSectionVisibleColumnIndexes(section).length;
    if (visibleCount === 0) {
      activeSelection.value = null;
      return;
    }
    const maxCol = visibleCount - 1;
    setActiveSelection({
      sessionId,
      sectionId: section.id,
      anchor: { visRow: sel.anchor.visRow, visCol: Math.min(sel.anchor.visCol, maxCol) },
      focus: { visRow: sel.focus.visRow, visCol: Math.min(sel.focus.visCol, maxCol) },
    });
  }

  function setUserHiddenColumns(sessionId: string, section: TestSheetSection, rawHidden: Iterable<number>) {
    const backendHidden = new Set(section.hiddenColumnIndexes);
    const pkIndexes = getSectionPrimaryKeyColumnIndexes(section);
    const next = new Set<number>();
    for (const idx of rawHidden) {
      if (idx >= 0 && idx < section.columns.length && !backendHidden.has(idx) && !pkIndexes.has(idx)) {
        next.add(idx);
      }
    }
    section.userHiddenColumnIndexes = [...next].sort((a, b) => a - b);
    clampActiveSelectionForSection(sessionId, section);
  }

  function toggleSectionColumnVisibility(sessionId: string, sectionId: string, colIndex: number) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section) return;
    const pkIndexes = getSectionPrimaryKeyColumnIndexes(section);
    if (pkIndexes.has(colIndex) || section.hiddenColumnIndexes.includes(colIndex)) return;
    const next = new Set(section.userHiddenColumnIndexes);
    if (next.has(colIndex)) {
      next.delete(colIndex);
    } else {
      next.add(colIndex);
    }
    setUserHiddenColumns(sessionId, section, next);
  }

  function applySectionColumnPreset(sessionId: string, sectionId: string, preset: "all" | "only-pk" | "invert") {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section) return;
    const backendHidden = new Set(section.hiddenColumnIndexes);
    const pkIndexes = getSectionPrimaryKeyColumnIndexes(section);
    if (preset === "all") {
      setUserHiddenColumns(sessionId, section, []);
      return;
    }
    if (preset === "only-pk") {
      if (pkIndexes.size === 0) return;
      const allNonPk: number[] = [];
      for (let i = 0; i < section.columns.length; i += 1) {
        if (!backendHidden.has(i) && !pkIndexes.has(i)) allNonPk.push(i);
      }
      setUserHiddenColumns(sessionId, section, allNonPk);
      return;
    }
    const currentHidden = new Set(section.userHiddenColumnIndexes);
    const inverted: number[] = [];
    for (let i = 0; i < section.columns.length; i += 1) {
      if (backendHidden.has(i) || pkIndexes.has(i)) continue;
      if (!currentHidden.has(i)) inverted.push(i);
    }
    setUserHiddenColumns(sessionId, section, inverted);
  }

  function getSession(sessionId: string | undefined): TestSheetSession | undefined {
    return sessionId ? sessions.value[sessionId] : undefined;
  }

  function getSessionForSourceTab(sourceTabId: string | undefined): TestSheetSession | undefined {
    if (!sourceTabId) return undefined;
    const sessionId = sourceTabToSessionId.value[sourceTabId];
    return sessionId ? sessions.value[sessionId] : undefined;
  }

  function getSessionsForSourceTab(sourceTabId: string | undefined): TestSheetSession[] {
    if (!sourceTabId) return [];
    const ids = sourceTabSessionIds.value[sourceTabId] ?? [];
    return ids.map((id) => sessions.value[id]).filter((s): s is TestSheetSession => Boolean(s));
  }

  function getTotalDirtyCountForSourceTab(sourceTabId: string | undefined): number {
    const list = getSessionsForSourceTab(sourceTabId);
    return list.reduce((acc, s) => acc + sessionTotalChangeCount(s), 0);
  }

  function setViewMode(sessionId: string, mode: TestSheetViewMode) {
    const session = sessions.value[sessionId];
    if (session) session.viewMode = mode;
  }

  function toggleSectionCollapsed(sessionId: string, sectionId: string, collapsed?: boolean) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (section) section.collapsed = collapsed ?? !section.collapsed;
  }

  function setAllSectionsCollapsed(sessionId: string, collapsed: boolean) {
    const session = sessions.value[sessionId];
    if (!session) return;
    for (const section of session.sections) {
      section.collapsed = collapsed;
    }
  }

  const manualHeightSections = new Set<string>();

  function computeTargetSectionHeightPx(rowCount: number): number {
    const visibleRows = Math.min(20, Math.max(0, rowCount)) + 1;
    return 72 + visibleRows * 28;
  }

  function setSectionHeight(sessionId: string, sectionId: string, heightPx: number) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (section) {
      manualHeightSections.add(sectionId);
      section.heightPx = Math.max(88, Math.min(2000, Math.round(heightPx)));
    }
  }

  function rebalanceSectionHeights(sessionId: string, containerHeightPx: number) {
    const session = sessions.value[sessionId];
    if (!session || session.sections.length === 0 || containerHeightPx <= 0) return;
    const active = session.sections.filter((s) => !s.collapsed && !manualHeightSections.has(s.id));
    if (active.length === 0) return;

    const chromePerSection = 54;
    const paddingAndGaps = 32 + Math.max(0, session.sections.length - 1) * 16;
    const manualUsed = session.sections.filter((s) => !s.collapsed && manualHeightSections.has(s.id)).reduce((sum, s) => sum + s.heightPx + chromePerSection, 0);
    const collapsedUsed = session.sections.filter((s) => s.collapsed).length * 40;
    const availableBodyPx = Math.max(0, containerHeightPx - paddingAndGaps - manualUsed - collapsedUsed - active.length * chromePerSection);

    const items = active.map((sec) => {
      const rowCount = sec.workingRows.length + sec.newRows.length;
      const weight = Math.max(1, Math.min(20, rowCount));
      const minRequiredPx = computeTargetSectionHeightPx(rowCount);
      return { sec, rowCount, weight, minRequiredPx };
    });

    const totalRequired = items.reduce((sum, it) => sum + it.minRequiredPx, 0);

    if (totalRequired < availableBodyPx) {
      const extra = availableBodyPx - totalRequired;
      const hasMultiRow = items.some((other) => other.rowCount > 1);
      const multiWeight = items.reduce((sum, it) => sum + (it.rowCount <= 1 && hasMultiRow ? 0 : it.weight), 0) || 1;
      let assigned = 0;
      for (const it of items) {
        const share = !hasMultiRow ? extra / items.length : it.rowCount <= 1 ? 0 : (it.weight / multiWeight) * extra;
        const h = Math.round(it.minRequiredPx + share);
        it.sec.heightPx = h;
        assigned += h;
      }
      // Absorb any rounding delta into the last active section so no bottom gap remains
      const delta = availableBodyPx - assigned;
      if (delta !== 0 && items.length > 0) {
        const last = items[items.length - 1]!;
        last.sec.heightPx = Math.max(last.minRequiredPx, last.sec.heightPx + delta);
      }
    } else {
      // Guarantee each section displays min(actualRows, 20) + 1 rows; outer container scrolls if needed
      for (const it of items) {
        it.sec.heightPx = it.minRequiredPx;
      }
    }
  }

  function setSectionCustomKeyColumns(sessionId: string, sectionId: string, keyColumns: string[]) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section) return;
    section.customKeyColumns = [...keyColumns];
    if (section.diff && !section.diff.error) {
      section.diff = computeTestSheetSectionDiff({
        baselineColumns: section.columns,
        baselineRows: buildDisplayedRowsForDiff(section),
        latestColumns: section.diff.latestColumns,
        latestRows: section.diff.latestRows,
        hiddenColumnIndexes: section.hiddenColumnIndexes,
        keyColumns: section.editability.tableMeta?.primaryKeys,
        customKeyColumns: section.customKeyColumns,
        computedAt: section.diff.computedAt,
      });
    }
  }

  function setColumnWidth(sessionId: string, sectionId: string, colIndex: number, widthPx: number) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section) return;
    if (!section.columnWidths) section.columnWidths = {};
    section.columnWidths[colIndex] = Math.max(72, Math.min(640, Math.round(widthPx)));
  }

  function reorderSections(sessionId: string, fromSectionId: string, toSectionId: string): void {
    const session = sessions.value[sessionId];
    if (!session || fromSectionId === toSectionId) return;
    const fromIdx = session.sections.findIndex((s) => s.id === fromSectionId);
    const toIdx = session.sections.findIndex((s) => s.id === toSectionId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;

    // When a non-stack Snap Layout is active and either section occupies a slot,
    // swap / replace slots directly so dropping any card or tab onto a slotted
    // target gives immediate visual feedback.
    if (session.layoutState && session.layoutState.preset !== "stack") {
      const slots = session.layoutState.slots;
      const entries = Object.entries(slots);
      const fromSlotEntry = entries.find(([, id]) => id === fromSectionId);
      const toSlotEntry = entries.find(([, id]) => id === toSectionId);
      if (fromSlotEntry && toSlotEntry) {
        slots[Number(fromSlotEntry[0])] = toSectionId;
        slots[Number(toSlotEntry[0])] = fromSectionId;
      } else if (toSlotEntry) {
        slots[Number(toSlotEntry[0])] = fromSectionId;
      } else if (fromSlotEntry) {
        slots[Number(fromSlotEntry[0])] = toSectionId;
      }
      if (fromSlotEntry || toSlotEntry) {
        // Also swap positions in `sections` so tab chip order mirrors the swap.
        const temp = session.sections[fromIdx]!;
        session.sections[fromIdx] = session.sections[toIdx]!;
        session.sections[toIdx] = temp;
        return;
      }
    }

    const [moved] = session.sections.splice(fromIdx, 1);
    if (moved) {
      session.sections.splice(toIdx, 0, moved);
    }
  }

  function assignSectionToLayoutSlot(sessionId: string, sectionId: string, preset: TestSheetLayoutPreset, slotIndex: number): void {
    const session = sessions.value[sessionId];
    if (!session) return;
    if (preset === "stack") {
      // Moving to stack resets the layout and moves the dragged section to the top if desired.
      const idx = session.sections.findIndex((s) => s.id === sectionId);
      if (idx > 0) {
        const [moved] = session.sections.splice(idx, 1);
        if (moved) session.sections.unshift(moved);
      }
      session.layoutState = { preset: "stack", slots: {} };
      return;
    }

    const validIds = new Set(session.sections.map((s) => s.id));
    if (!validIds.has(sectionId)) return;

    const prevSlots = session.layoutState?.preset === preset ? { ...session.layoutState.slots } : {};
    // Remove stale IDs and remove the dragged section from any previous slot.
    const nextSlots: Record<number, string> = {};
    for (const [k, v] of Object.entries(prevSlots)) {
      const idx = Number(k);
      if (validIds.has(v) && v !== sectionId) {
        nextSlots[idx] = v;
      }
    }

    if (preset === "left-1-right-all") {
      // Slot 0 pins the left main section; every other section stacks in the right column.
      if (slotIndex === 0) {
        session.layoutState = { preset, slots: { 0: sectionId } };
      } else {
        const prevLeftId = session.layoutState?.preset === preset ? session.layoutState.slots[0] : undefined;
        const leftId = prevLeftId && prevLeftId !== sectionId && validIds.has(prevLeftId) ? prevLeftId : session.sections.find((s) => s.id !== sectionId)?.id;
        session.layoutState = {
          preset,
          slots: leftId ? { 0: leftId } : {},
        };
      }
      return;
    }

    const slotCount = preset === "grid-2x2" ? 4 : preset === "left-1-right-2" ? 3 : 2;
    nextSlots[slotIndex] = sectionId;

    // Auto-fill remaining empty slots with unassigned sections in display order so the chosen layout immediately feels balanced.
    const usedIds = new Set(Object.values(nextSlots));
    for (let i = 0; i < slotCount; i += 1) {
      if (!nextSlots[i]) {
        const nextSec = session.sections.find((s) => !usedIds.has(s.id));
        if (nextSec) {
          nextSlots[i] = nextSec.id;
          usedIds.add(nextSec.id);
        }
      }
    }

    session.layoutState = { preset, slots: nextSlots };
  }

  function resetSectionLayout(sessionId: string): void {
    const session = sessions.value[sessionId];
    if (!session) return;
    session.layoutState = { preset: "stack", slots: {} };
  }

  function applyCellValueMutation(section: TestSheetSection, rowIndex: number, colIndex: number, value: CellValue): boolean {
    const baseRow = section.workingRows[rowIndex];
    if (!baseRow) return false;
    const original = baseRow[colIndex] ?? null;
    if (cellsEqual(original, value)) {
      if (section.dirtyRows[rowIndex] && Object.prototype.hasOwnProperty.call(section.dirtyRows[rowIndex], colIndex)) {
        delete section.dirtyRows[rowIndex][colIndex];
        if (Object.keys(section.dirtyRows[rowIndex]).length === 0) {
          delete section.dirtyRows[rowIndex];
        }
        return true;
      }
      return false;
    }
    const existing = section.dirtyRows[rowIndex]?.[colIndex];
    if (existing !== undefined && cellsEqual(existing, value)) return false;
    if (!section.dirtyRows[rowIndex]) {
      section.dirtyRows[rowIndex] = {};
    }
    section.dirtyRows[rowIndex][colIndex] = value;
    return true;
  }

  function applyTimelineTimestampEdits(sessionId: string, edits: Array<{ sectionId: string; rowIndex: number; colIndex: number; isDraft: boolean; value: CellValue }>): string[] {
    const session = sessions.value[sessionId];
    if (!session || edits.length === 0) return [];
    const bySection = new Map<string, typeof edits>();
    for (const edit of edits) {
      if (!bySection.has(edit.sectionId)) bySection.set(edit.sectionId, []);
      bySection.get(edit.sectionId)!.push(edit);
    }
    const touchedSectionIds: string[] = [];
    for (const [sectionId, secEdits] of bySection.entries()) {
      const section = session.sections.find((item) => item.id === sectionId);
      if (!section || !section.editability.editable) continue;
      pushUndoSnapshot(section);
      let mutated = false;
      for (const item of secEdits) {
        if (item.isDraft) {
          const draftRow = section.newRows[item.rowIndex];
          if (!draftRow) continue;
          if (!cellsEqual(draftRow[item.colIndex] ?? null, item.value)) {
            draftRow[item.colIndex] = item.value;
            mutated = true;
          }
        } else {
          const baseRow = section.workingRows[item.rowIndex];
          if (!baseRow) continue;
          const current = section.dirtyRows[item.rowIndex] && Object.prototype.hasOwnProperty.call(section.dirtyRows[item.rowIndex], item.colIndex) ? section.dirtyRows[item.rowIndex][item.colIndex] : (baseRow[item.colIndex] ?? null);
          if (!cellsEqual(current ?? null, item.value)) {
            applyCellValueMutation(section, item.rowIndex, item.colIndex, item.value);
            mutated = true;
          }
        }
      }
      if (mutated) {
        touchedSectionIds.push(sectionId);
      } else {
        sectionHistory.value[sectionId]?.past.pop();
      }
    }
    return touchedSectionIds;
  }

  function setCellValue(sessionId: string, sectionId: string, rowIndex: number, colIndex: number, value: CellValue, options?: { recordHistory?: boolean }) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section || !section.editability.editable) return;
    if (options?.recordHistory !== false) {
      const baseRow = section.workingRows[rowIndex];
      if (!baseRow) return;
      const current = section.dirtyRows[rowIndex] && Object.prototype.hasOwnProperty.call(section.dirtyRows[rowIndex], colIndex) ? section.dirtyRows[rowIndex][colIndex] : (baseRow[colIndex] ?? null);
      if (cellsEqual(current ?? null, value)) return;
      pushUndoSnapshot(section);
    }
    applyCellValueMutation(section, rowIndex, colIndex, value);
  }

  function addNewRow(sessionId: string, sectionId: string, initialValues?: CellValue[], options?: { recordHistory?: boolean }): number {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section || !section.editability.editable || !section.editability.allowInsert) return -1;
    if (options?.recordHistory !== false) pushUndoSnapshot(section);
    const row = section.columns.map((_, idx) => initialValues?.[idx] ?? null);
    section.newRows.push(row);
    return section.newRows.length - 1;
  }

  function updateNewRowCell(sessionId: string, sectionId: string, newRowIndex: number, colIndex: number, value: CellValue, options?: { recordHistory?: boolean }) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section || !section.editability.editable || !section.editability.allowInsert) return;
    if (newRowIndex === section.newRows.length) {
      // Materialize trailing blank row only when a non-empty value is entered.
      if (value === null || value === "") return;
      if (options?.recordHistory !== false) pushUndoSnapshot(section);
      const created = section.columns.map((_, idx) => (idx === colIndex ? value : null));
      section.newRows.push(created);
      return;
    }
    const row = section.newRows[newRowIndex];
    if (!row) return;
    if (cellsEqual(row[colIndex] ?? null, value)) return;
    if (options?.recordHistory !== false) pushUndoSnapshot(section);
    row[colIndex] = value;
  }

  function removeNewRow(sessionId: string, sectionId: string, newRowIndex: number) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section) return;
    if (newRowIndex >= 0 && newRowIndex < section.newRows.length) {
      pushUndoSnapshot(section);
      section.newRows.splice(newRowIndex, 1);
      // Shift newRowStyles keys above the removed draft row.
      const nextStyles: Record<number, Record<number, TestSheetCellStyle>> = {};
      for (const [key, val] of Object.entries(section.newRowStyles)) {
        const idx = Number(key);
        if (idx < newRowIndex) nextStyles[idx] = val;
        else if (idx > newRowIndex) nextStyles[idx - 1] = val;
      }
      section.newRowStyles = nextStyles;
    }
  }

  function toggleDeleteRow(sessionId: string, sectionId: string, rowIndex: number) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section || !section.editability.editable || !section.editability.allowDelete) return;
    pushUndoSnapshot(section);
    const existingIdx = section.deletedRows.indexOf(rowIndex);
    if (existingIdx >= 0) {
      section.deletedRows.splice(existingIdx, 1);
    } else {
      section.deletedRows.push(rowIndex);
    }
  }

  function deleteRowsInVisualRange(sessionId: string, sectionId: string, range: TestSheetVisualRange) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section || !section.editability.editable) return;
    const norm = normalizeVisualRange(range);
    pushUndoSnapshot(section);

    const newIndicesToRemove: number[] = [];
    for (let r = norm.minRow; r <= norm.maxRow; r += 1) {
      const target = resolveSectionVisualRow(section, r);
      if (target.kind === "existing") {
        if (section.editability.allowDelete && !section.deletedRows.includes(target.index)) {
          section.deletedRows.push(target.index);
        }
      } else if (target.index < section.newRows.length) {
        newIndicesToRemove.push(target.index);
      }
    }
    if (newIndicesToRemove.length > 0) {
      const removeSet = new Set(newIndicesToRemove);
      const nextNewRows: CellValue[][] = [];
      const nextNewStyles: Record<number, Record<number, TestSheetCellStyle>> = {};
      section.newRows.forEach((row, idx) => {
        if (!removeSet.has(idx)) {
          const targetIdx = nextNewRows.length;
          nextNewRows.push(row);
          if (section.newRowStyles[idx]) {
            nextNewStyles[targetIdx] = section.newRowStyles[idx];
          }
        }
      });
      section.newRows = nextNewRows;
      section.newRowStyles = nextNewStyles;
    }
  }

  function revertSectionChanges(sessionId: string, sectionId: string) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section) return;
    if (Object.keys(section.dirtyRows).length === 0 && section.deletedRows.length === 0 && section.newRows.length === 0) return;
    pushUndoSnapshot(section);
    section.dirtyRows = {};
    section.deletedRows = [];
    section.newRows = [];
    section.newRowStyles = {};
    reapplySectionSort(section);
  }

  function setVisualCellValue(section: TestSheetSection, visRow: number, colIndex: number, value: CellValue): boolean {
    const target = resolveSectionVisualRow(section, visRow);
    if (target.kind === "existing") {
      return applyCellValueMutation(section, target.index, colIndex, value);
    }
    if (!section.editability.allowInsert) return false;
    const newRowIdx = target.index;
    while (section.newRows.length <= newRowIdx) {
      section.newRows.push(section.columns.map(() => null));
    }
    const row = section.newRows[newRowIdx]!;
    if (cellsEqual(row[colIndex] ?? null, value)) return false;
    row[colIndex] = value;
    return true;
  }

  function buildEffectiveWorkingRows(section: TestSheetSection): CellValue[][] {
    return section.workingRows.map((row, rowIdx) => {
      const dirty = section.dirtyRows[rowIdx];
      if (!dirty) return row;
      const merged = [...row];
      for (const [colKey, val] of Object.entries(dirty)) {
        merged[Number(colKey)] = val;
      }
      return merged;
    });
  }

  function reapplySectionSort(section: TestSheetSection, columnTypeOverride?: string) {
    const colIdx = section.sortColumnIndex;
    const dir = section.sortDirection;
    if (colIdx == null || !dir || colIdx < 0 || colIdx >= section.columns.length) {
      section.sortColumn = null;
      section.sortColumnIndex = null;
      section.sortDirection = null;
      section.sortedRowOrder = undefined;
      return;
    }
    const effectiveType = columnTypeOverride ?? (section.columnTypeLabels?.[colIdx]?.trim() || undefined) ?? (section.columnTypes?.[colIdx]?.trim() || undefined);
    section.sortedRowOrder = sortDataGridRowIndexes(buildEffectiveWorkingRows(section), colIdx, dir, effectiveType);
  }

  function sortSectionColumn(sessionId: string, sectionId: string, column: string | null, columnIndex: number | null, direction: DataGridSortDirection | null, columnType?: string) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section) return;
    if (!direction || column === null || columnIndex === null || columnIndex < 0 || columnIndex >= section.columns.length) {
      section.sortColumn = null;
      section.sortColumnIndex = null;
      section.sortDirection = null;
      section.sortedRowOrder = undefined;
    } else {
      section.sortColumn = column;
      section.sortColumnIndex = columnIndex;
      section.sortDirection = direction;
      reapplySectionSort(section, columnType);
    }
    if (activeSelection.value?.sessionId === sessionId && activeSelection.value?.sectionId === sectionId) {
      activeSelection.value = null;
    }
  }

  const NON_TEXT_EMPTY_AS_NULL_RE = /\b(int|integer|bigint|smallint|tinyint|mediumint|decimal|numeric|float|double|real|bit|bool|boolean|date|datetime|timestamp|time|year|json|jsonb)\b/i;
  const NUMERIC_PASTE_TYPE_RE = /\b(int|integer|bigint|smallint|tinyint|mediumint|decimal|numeric|float|double|real)\b/i;

  function normalizePastedCellValue(section: TestSheetSection, colIndex: number, raw: CellValue | undefined): CellValue {
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== "string") return raw;
    const trimmed = raw.trim();
    if (trimmed.toUpperCase() === "NULL") return null;
    const colMeta = section.editability.tableMeta?.columns?.find((c) => c.name.toLowerCase() === (section.editability.sourceColumns?.[colIndex] ?? section.columns[colIndex] ?? "").toLowerCase());
    const typeText = `${colMeta?.data_type ?? ""} ${section.columnTypes[colIndex] ?? ""} ${section.columnTypeLabels?.[colIndex] ?? ""}`;
    if (trimmed === "" && NON_TEXT_EMPTY_AS_NULL_RE.test(typeText)) {
      return null;
    }
    if (NUMERIC_PASTE_TYPE_RE.test(typeText) && /^-?\d+(\.\d+)?$/.test(trimmed)) {
      // Preserve leading-zero strings or >15-digit BigInt/Snowflake IDs as strings to avoid precision loss.
      const integerPart = trimmed.replace(/^-/, "").split(".")[0] ?? "";
      if (!(integerPart.length > 1 && integerPart.startsWith("0")) && integerPart.length <= 15) {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    return raw;
  }

  function pasteMatrix(sessionId: string, sectionId: string, startVisualRow: number, startColIndex: number, matrix: CellValue[][], visibleColIndexes: number[]): number {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section || !section.editability.editable || matrix.length === 0) return 0;

    const startVisColIdx = visibleColIndexes.indexOf(startColIndex);
    if (startVisColIdx < 0) return 0;

    pushUndoSnapshot(section);
    let applied = 0;

    for (let r = 0; r < matrix.length; r += 1) {
      const targetVisualRow = startVisualRow + r;
      if (targetVisualRow >= section.workingRows.length && !section.editability.allowInsert) break;
      const values = matrix[r] ?? [];
      for (let c = 0; c < values.length; c += 1) {
        const targetColIdx = visibleColIndexes[startVisColIdx + c];
        if (targetColIdx === undefined) break;
        // Skip read-only Salesforce columns (Id on existing rows, dotted parent columns, updateable=false).
        if (section.salesforceReadOnlyColumnIndexes?.includes(targetColIdx)) {
          const colName = section.columns[targetColIdx] ?? "";
          if (targetVisualRow < section.workingRows.length || colName.toLowerCase() === "id" || colName.includes(".")) {
            continue;
          }
        }
        const normalized = normalizePastedCellValue(section, targetColIdx, values[c]);
        setVisualCellValue(section, targetVisualRow, targetColIdx, normalized);
        applied += 1;
      }
    }
    return applied;
  }

  function clearRangeValues(sessionId: string, sectionId: string, range: TestSheetVisualRange, visibleColIndexes: readonly number[]): number {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section || !section.editability.editable) return 0;
    const norm = normalizeVisualRange(range);
    const maxDataRow = Math.min(norm.maxRow, section.workingRows.length + section.newRows.length - 1);
    if (maxDataRow < norm.minRow) return 0;
    pushUndoSnapshot(section);
    let cleared = 0;
    for (let r = norm.minRow; r <= maxDataRow; r += 1) {
      for (let c = norm.minCol; c <= norm.maxCol; c += 1) {
        const colIndex = visibleColIndexes[c];
        if (colIndex === undefined) continue;
        if (setVisualCellValue(section, r, colIndex, null)) cleared += 1;
      }
    }
    return cleared;
  }

  function fillDownRange(sessionId: string, sectionId: string, range: TestSheetVisualRange, visibleColIndexes: readonly number[]): number {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section || !section.editability.editable) return 0;
    const norm = normalizeVisualRange(range);
    if (norm.maxRow <= norm.minRow) return 0;
    pushUndoSnapshot(section);
    let filled = 0;
    for (let c = norm.minCol; c <= norm.maxCol; c += 1) {
      const colIndex = visibleColIndexes[c];
      if (colIndex === undefined) continue;
      const sourceVal = readSectionVisualCell(section, norm.minRow, colIndex);
      for (let r = norm.minRow + 1; r <= norm.maxRow; r += 1) {
        if (setVisualCellValue(section, r, colIndex, sourceVal)) filled += 1;
      }
    }
    return filled;
  }

  function adjustDatesInRange(sessionId: string, sectionId: string, range: TestSheetVisualRange, visibleColIndexes: readonly number[], options: { delta?: DateTimeDelta; exactValue?: string }): number {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section || !section.editability.editable) return 0;
    const norm = normalizeVisualRange(range);
    const maxDataRow = Math.min(norm.maxRow, section.workingRows.length + section.newRows.length - 1);
    if (maxDataRow < norm.minRow) return 0;

    pushUndoSnapshot(section);
    let updated = 0;
    for (let r = norm.minRow; r <= maxDataRow; r += 1) {
      for (let c = norm.minCol; c <= norm.maxCol; c += 1) {
        const colIndex = visibleColIndexes[c];
        if (colIndex === undefined) continue;
        if (options.exactValue !== undefined) {
          if (setVisualCellValue(section, r, colIndex, options.exactValue)) updated += 1;
        } else if (options.delta) {
          const currentVal = readSectionVisualCell(section, r, colIndex);
          const shifted = applyDateDeltaToCell(currentVal, options.delta);
          if (shifted !== undefined && setVisualCellValue(section, r, colIndex, shifted)) {
            updated += 1;
          }
        }
      }
    }
    return updated;
  }

  function fillRangeFromSource(sessionId: string, sectionId: string, sourceRange: TestSheetVisualRange, targetRange: TestSheetVisualRange, visibleColIndexes: readonly number[]): number {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section || !section.editability.editable) return 0;
    const src = normalizeVisualRange(sourceRange);
    const dst = normalizeVisualRange(targetRange);
    const srcRows = src.maxRow - src.minRow + 1;
    const srcCols = src.maxCol - src.minCol + 1;
    if (srcRows <= 0 || srcCols <= 0) return 0;

    pushUndoSnapshot(section);
    let filled = 0;
    for (let r = dst.minRow; r <= dst.maxRow; r += 1) {
      if (r >= section.workingRows.length && !section.editability.allowInsert) break;
      const srcRowOffset = (((r - src.minRow) % srcRows) + srcRows) % srcRows;
      for (let c = dst.minCol; c <= dst.maxCol; c += 1) {
        if (r >= src.minRow && r <= src.maxRow && c >= src.minCol && c <= src.maxCol) continue;
        const targetColIdx = visibleColIndexes[c];
        const srcColOffset = (((c - src.minCol) % srcCols) + srcCols) % srcCols;
        const srcColIdx = visibleColIndexes[src.minCol + srcColOffset];
        if (targetColIdx === undefined || srcColIdx === undefined) continue;
        const val = readSectionVisualCell(section, src.minRow + srcRowOffset, srcColIdx);
        if (setVisualCellValue(section, r, targetColIdx, val)) filled += 1;
      }
    }
    return filled;
  }

  function mutateVisualCellStyle(section: TestSheetSection, visRow: number, colIndex: number, nextStyle: TestSheetCellStyle | undefined) {
    const target = resolveSectionVisualRow(section, visRow);
    const targetMap = target.kind === "existing" ? section.cellStyles : section.newRowStyles;
    const rowKey = target.index;
    if (!nextStyle) {
      if (targetMap[rowKey]) {
        delete targetMap[rowKey][colIndex];
        if (Object.keys(targetMap[rowKey]).length === 0) {
          delete targetMap[rowKey];
        }
      }
      return;
    }
    if (!targetMap[rowKey]) {
      targetMap[rowKey] = {};
    }
    targetMap[rowKey][colIndex] = nextStyle;
  }

  function applyStyleToRange(sessionId: string, sectionId: string, range: TestSheetVisualRange, visibleColIndexes: readonly number[], patch: Partial<TestSheetCellStyle>) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section) return;
    const norm = normalizeVisualRange(range);
    pushUndoSnapshot(section);
    for (let r = norm.minRow; r <= norm.maxRow; r += 1) {
      for (let c = norm.minCol; c <= norm.maxCol; c += 1) {
        const colIndex = visibleColIndexes[c];
        if (colIndex === undefined) continue;
        const current = readSectionVisualCellStyle(section, r, colIndex);
        mutateVisualCellStyle(section, r, colIndex, mergeTestSheetCellStyle(current, patch));
      }
    }
  }

  function toggleStyleFlagOnRange(sessionId: string, sectionId: string, range: TestSheetVisualRange, visibleColIndexes: readonly number[], flag: "bold" | "italic" | "underline" | "strikethrough") {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section) return;
    const norm = normalizeVisualRange(range);
    let allEnabled = true;
    let cellCount = 0;
    for (let r = norm.minRow; r <= norm.maxRow; r += 1) {
      for (let c = norm.minCol; c <= norm.maxCol; c += 1) {
        const colIndex = visibleColIndexes[c];
        if (colIndex === undefined) continue;
        cellCount += 1;
        if (!readSectionVisualCellStyle(section, r, colIndex)?.[flag]) {
          allEnabled = false;
          break;
        }
      }
      if (!allEnabled) break;
    }
    if (cellCount === 0) return;
    applyStyleToRange(sessionId, sectionId, range, visibleColIndexes, { [flag]: !allEnabled });
  }

  function clearFormattingInRange(sessionId: string, sectionId: string, range: TestSheetVisualRange, visibleColIndexes: readonly number[]) {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section) return;
    const norm = normalizeVisualRange(range);
    pushUndoSnapshot(section);
    for (let r = norm.minRow; r <= norm.maxRow; r += 1) {
      for (let c = norm.minCol; c <= norm.maxCol; c += 1) {
        const colIndex = visibleColIndexes[c];
        if (colIndex === undefined) continue;
        mutateVisualCellStyle(section, r, colIndex, undefined);
      }
    }
  }

  async function executeSingleStatement(connectionId: string, database: string, sql: string, schema: string | undefined, catalog: string | undefined, timeoutSecs: number, maxRows: number | undefined, onExecutionId?: (executionId: string) => void): Promise<QueryResult> {
    const executionId = uuid();
    onExecutionId?.(executionId);
    const results = await api.executeMulti(connectionId, database, sql, schema, executionId, {
      maxRows,
      catalog,
      timeoutSecs,
    });
    const firstTabular = results.find((item) => item.columns.length > 0 && !item.server_message);
    return firstTabular ?? results[results.length - 1] ?? { columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 };
  }

  async function fetchPaginatedStatementPage(
    connectionId: string,
    database: string,
    sql: string,
    effectiveDbType: DatabaseType | undefined,
    schema: string | undefined,
    catalog: string | undefined,
    page: number,
    pageSize: number,
    timeoutSecs: number,
    knownTotalRows?: number,
    onExecutionId?: (executionId: string) => void,
    shouldAbort?: () => boolean,
    sfOptions?: { queryAll?: boolean; nextRecordsUrl?: string },
  ): Promise<{ result: QueryResult; hasMorePages: boolean; totalRows?: number; totalPages?: number; nextRecordsUrl?: string }> {
    // Dedicated Salesforce SOQL pagination:
    // - Zero extra COUNT(*) round-trip (Salesforce `/query` returns `totalSize` in `affected_rows`).
    // - Respects FIELDS(*) LIMIT <= 200 and OFFSET <= 2000; uses QueryLocator cursor beyond 2000.
    if (isSalesforceDatabaseType(effectiveDbType)) {
      const sfPlan = buildSalesforcePaginatedSoql(sql, page, pageSize, { queryAll: sfOptions?.queryAll });
      let raw: QueryResult;
      if (sfPlan.useQueryLocator && sfOptions?.nextRecordsUrl) {
        const execId = uuid();
        onExecutionId?.(execId);
        raw = await api.executeQuery(connectionId, database, sfPlan.sqlToExecute, schema, execId, {
          timeoutSecs,
          maxRows: sfPlan.effectiveLimit,
          resultSessionId: sfOptions.nextRecordsUrl,
          catalog,
        });
      } else {
        raw = await executeSingleStatement(connectionId, database, sfPlan.sqlToExecute, schema, catalog, timeoutSecs, sfPlan.effectiveLimit, onExecutionId);
      }

      const collectedRows = [...raw.rows];
      let hasMore = Boolean(raw.has_more);
      let nextCursor = raw.session_id ?? undefined;
      let hop = 0;
      const MAX_CURSOR_FILL_HOPS = 5;

      // Salesforce REST may shrink a single response batch below LIMIT (e.g. 72 of 100 rows)
      // when parent-to-child subqueries are present. Follow `nextRecordsUrl` to fill the page
      // so rows 73-100 are not skipped when navigating to page 2.
      while (collectedRows.length < sfPlan.effectiveLimit && hasMore && nextCursor && hop < MAX_CURSOR_FILL_HOPS && !shouldAbort?.() && !raw.execution_error) {
        hop += 1;
        const remaining = sfPlan.effectiveLimit - collectedRows.length;
        const execId = uuid();
        onExecutionId?.(execId);
        const nextRaw = await api.executeQuery(connectionId, database, sfPlan.sqlToExecute, schema, execId, {
          timeoutSecs,
          maxRows: remaining,
          resultSessionId: nextCursor,
          catalog,
        });
        if (nextRaw.execution_error || !nextRaw.rows?.length) {
          hasMore = false;
          nextCursor = undefined;
          break;
        }
        collectedRows.push(...nextRaw.rows);
        hasMore = Boolean(nextRaw.has_more);
        nextCursor = nextRaw.session_id ?? undefined;
      }

      const rows = collectedRows.slice(0, sfPlan.effectiveLimit);
      const serverTotal = typeof raw.affected_rows === "number" && raw.affected_rows >= 0 ? raw.affected_rows : undefined;
      // On page > 1, Salesforce `LIMIT n OFFSET m` caps `totalSize` to `n`, so preserve
      // the real `knownTotalRows` captured on page 1 (e.g. 310 -> stays 2/4 instead of 2/2).
      const totalRows = page > 1 && knownTotalRows !== undefined && knownTotalRows > 0 ? knownTotalRows : serverTotal !== undefined && (serverTotal > 0 || rows.length === 0) ? serverTotal : (knownTotalRows ?? (page - 1) * pageSize + rows.length);
      const totalPages = Math.max(page, Math.ceil(totalRows / pageSize));
      const hasMorePages = hasMore || page < totalPages;
      return {
        result: {
          ...raw,
          rows,
        },
        hasMorePages,
        totalRows,
        totalPages,
        nextRecordsUrl: nextCursor,
      };
    }

    // Dedicated OpenSearch / Elasticsearch / Easysearch pagination:
    // Injects `from`/`size`/`track_total_hits` into `_search` REST DSL bodies
    // without issuing a separate SQL `COUNT(*)` query.
    if (isSearchEngineDatabaseType(effectiveDbType)) {
      const { sqlToExecute } = buildSearchEnginePaginatedRequest(sql, page, pageSize);
      const raw = await executeSingleStatement(connectionId, database, sqlToExecute, schema, catalog, timeoutSecs, pageSize, onExecutionId);
      let serverTotal: number | undefined;
      if (raw.elasticsearch_raw_body) {
        try {
          const parsedBody = JSON.parse(raw.elasticsearch_raw_body) as { hits?: { total?: number | { value?: number } } };
          const tot = parsedBody?.hits?.total;
          if (typeof tot === "number") serverTotal = tot;
          else if (tot && typeof tot === "object" && typeof tot.value === "number") serverTotal = tot.value;
        } catch {
          // ignore
        }
      }
      if (serverTotal === undefined && typeof raw.affected_rows === "number" && raw.affected_rows > 0) {
        serverTotal = raw.affected_rows;
      }
      const rows = raw.rows.slice(0, pageSize);
      const totalRows = serverTotal ?? knownTotalRows ?? (page - 1) * pageSize + rows.length;
      const totalPages = Math.max(page, Math.ceil(totalRows / pageSize));
      const hasMorePages = Boolean(raw.has_more) || page < totalPages;
      return {
        result: {
          ...raw,
          rows,
        },
        hasMorePages,
        totalRows,
        totalPages,
      };
    }

    let sqlToRun = sql;
    let stripRowNumCol: string | undefined;
    let countSql: string | undefined;

    try {
      const plan = await api.prepareQueryPaginationExecutionPlan({
        sql,
        queryBaseSql: sql,
        databaseType: effectiveDbType,
        pagination: { limit: pageSize, offset: Math.max(0, (page - 1) * pageSize) },
        useAgentCursor: false,
      });
      if (!plan.paginationError && (plan.pageProbeSql || plan.sqlToExecute)) {
        sqlToRun = plan.pageProbeSql || plan.sqlToExecute;
        stripRowNumCol = plan.paginationRowNumberColumn;
        countSql = plan.countSql;
      }
    } catch {
      // Fallback to direct statement execution capped at pageSize + 1.
    }

    const raw = await executeSingleStatement(connectionId, database, sqlToRun, schema, catalog, timeoutSecs, pageSize + 1, onExecutionId);
    const definitelyHasMore = raw.rows.length > pageSize || Boolean(raw.has_more) || Boolean(raw.truncated);
    // When sqlToRun is server-paginated (LIMIT pageSize) without pageProbeSql, a full page may have more rows.
    const mayHaveMore = !definitelyHasMore && raw.rows.length === pageSize;
    let columns = [...raw.columns];
    let columnTypes = [...(raw.column_types ?? [])];
    let hiddenColumnIndexes = [...(raw.hidden_column_indexes ?? [])];
    let rows = raw.rows.slice(0, pageSize);

    if (stripRowNumCol) {
      const stripIdx = columns.indexOf(stripRowNumCol);
      if (stripIdx >= 0) {
        columns = columns.filter((_, idx) => idx !== stripIdx);
        columnTypes = columnTypes.filter((_, idx) => idx !== stripIdx);
        hiddenColumnIndexes = hiddenColumnIndexes.filter((idx) => idx !== stripIdx).map((idx) => (idx > stripIdx ? idx - 1 : idx));
        rows = rows.map((row) => row.filter((_, idx) => idx !== stripIdx));
      }
    }

    let totalRows: number | undefined = knownTotalRows;
    let totalPages: number | undefined;
    let hasMorePages = definitelyHasMore;

    if (!definitelyHasMore && !mayHaveMore) {
      if (rows.length > 0 || page === 1 || totalRows === undefined) {
        totalRows = (page - 1) * pageSize + rows.length;
      }
      totalPages = totalRows !== undefined ? Math.max(1, Math.ceil(totalRows / pageSize)) : Math.max(1, page);
      hasMorePages = false;
    } else {
      if (totalRows === undefined && countSql && !shouldAbort?.()) {
        try {
          const countRes = await executeSingleStatement(connectionId, database, countSql, schema, catalog, timeoutSecs, 1, onExecutionId);
          const rawCount = countRes.rows[0]?.[0];
          const parsedCount = rawCount !== null && rawCount !== undefined ? Number(rawCount) : Number.NaN;
          if (Number.isFinite(parsedCount) && parsedCount >= 0) {
            totalRows = Math.floor(parsedCount);
          }
        } catch {
          // Total count is optional; keep pagination functional even if countSql fails.
        }
      }
      if (totalRows !== undefined) {
        totalPages = Math.max(page, Math.ceil(totalRows / pageSize));
        hasMorePages = page < totalPages;
      } else {
        hasMorePages = definitelyHasMore || mayHaveMore;
      }
    }

    return {
      result: {
        ...raw,
        columns,
        column_types: columnTypes,
        hidden_column_indexes: hiddenColumnIndexes,
        rows,
      },
      hasMorePages,
      totalRows,
      totalPages,
    };
  }

  const cancelledExportSessions = new Set<string>();
  const activeExportExecutionIds = new Map<string, string>();

  async function cancelExport(sessionId: string): Promise<void> {
    cancelledExportSessions.add(sessionId);
    const session = sessions.value[sessionId];
    if (session) {
      session.exportCancelled = true;
      if (session.exportProgress) {
        session.exportProgress.isCancelling = true;
      }
    }
    const execId = activeExportExecutionIds.get(sessionId);
    if (execId) {
      await api.cancelQuery(execId).catch(() => {});
    }
  }

  async function exportFromQueryTab(sourceTabId: string, sqlOverride?: string, pageSizeOverride?: number): Promise<TestSheetSession | null> {
    const queryStore = useQueryStore();
    const connectionStore = useConnectionStore();
    const settingsStore = useSettingsStore();

    const sourceTab = queryStore.tabs.find((tab) => tab.id === sourceTabId);
    if (!sourceTab || sourceTab.mode !== "query") return null;

    const conn = connectionStore.getConfig(sourceTab.connectionId);
    if (!conn) return null;

    const sql = (sqlOverride ?? sourceTab.sql).trim();
    const effectiveDbType = effectiveDatabaseTypeForConnection(conn);
    const statements = extractTestSheetStatements(sql, effectiveDbType);
    if (statements.length === 0) return null;

    const normalizedSqlKey = sql.replace(/\s+/g, " ").trim().toLowerCase();
    const existingIds = sourceTabSessionIds.value[sourceTabId] ?? [];
    const matchedExistingId = existingIds.find((id) => {
      const s = sessions.value[id];
      return s && (s.sourceSql ?? "").replace(/\s+/g, " ").trim().toLowerCase() === normalizedSqlKey;
    });
    const existingSession = matchedExistingId ? sessions.value[matchedExistingId] : undefined;
    const sessionId = existingSession ? existingSession.id : uuid();
    const pageSize = normalizeTestSheetPageSize(pageSizeOverride ?? existingSession?.pageSize);
    const executionDatabase = sourceTab.database || conn.database || "";
    const executionSchema = connectionQueryExecutionSchema(conn, executionDatabase, sourceTab.schema, false);
    const startedAt = Date.now();
    const derivedTitle = statements.length === 1 ? statements[0]!.title : `${sourceTab.title || sourceTab.database || conn.name} (${statements.length})`;

    const rawSession: TestSheetSession = {
      id: sessionId,
      sourceTabId: sourceTab.id,
      sourceTitle: derivedTitle,
      sourceSql: sql,
      connectionId: sourceTab.connectionId,
      database: executionDatabase,
      schema: executionSchema,
      catalog: sourceTab.catalog,
      databaseType: effectiveDbType,
      exportedAt: startedAt,
      viewMode: "sheet",
      pageSize,
      isExporting: true,
      exportCancelled: false,
      exportProgress: {
        totalStatements: statements.length,
        completedStatements: 0,
        currentTitle: statements[0]?.title ?? "",
        startedAt,
        estimatedRemainingMs: null,
      },
      isDiffing: false,
      isImporting: false,
      sections: [],
    };
    sessions.value[sessionId] = rawSession;
    sourceTabToSessionId.value[sourceTabId] = sessionId;
    if (!existingIds.includes(sessionId)) {
      sourceTabSessionIds.value[sourceTabId] = [...existingIds, sessionId];
    }
    cancelledExportSessions.delete(sessionId);
    activeExportExecutionIds.delete(sessionId);
    const session = sessions.value[sessionId]!;
    const isCancelled = () => cancelledExportSessions.has(sessionId);

    try {
      queryStore.openTestSheetTab({
        sessionId,
        sourceTab,
        title: `Test Sheet: ${session.sourceTitle}`,
      });

      const timeoutSecs = queryTimeoutSecsForConnection(conn, settingsStore.editorSettings.globalQueryTimeoutSecs);
      const previousSections = existingSession?.sections ?? [];

      interface ExpandedExtractionTask {
        statementIndex: number;
        sql: string;
        fallbackSql?: string;
        title: string;
        defaultVisibilityRule?: {
          referencedColumns: string[];
          ambiguousColumns: string[];
          hasSelectStar: boolean;
        };
        sfRelationNodes?: SalesforceRelationNode[];
        sfRootObject?: string;
      }

      const loadSfFieldsForObject = async (sObjectName: string): Promise<ColumnInfo[]> => {
        if (!effectiveDbType) return [];
        const loaded = await loadTableMetadata({
          connectionId: sourceTab.connectionId,
          database: executionDatabase,
          schema: undefined,
          tableName: sObjectName,
          databaseType: effectiveDbType,
          driverProfile: conn?.driver_profile,
          catalog: sourceTab.catalog,
        });
        return loaded.metadata.columns;
      };

      const sfRecordTypeCache = new Map<string, Array<{ id: string; developerName: string; name?: string }>>();
      const loadSfRecordTypesForObject = async (sObjectName: string): Promise<Array<{ id: string; developerName: string; name?: string }>> => {
        const cleanObj = sObjectName.replace(/[^A-Za-z0-9_]/g, "");
        if (!cleanObj || !isSalesforceDatabaseType(effectiveDbType)) return [];
        const key = cleanObj.toLowerCase();
        const cached = sfRecordTypeCache.get(key);
        if (cached) return cached;
        try {
          const rtSql = `SELECT Id, DeveloperName, Name FROM RecordType WHERE SobjectType = '${cleanObj}' AND IsActive = true ORDER BY DeveloperName`;
          const res = await executeSingleStatement(sourceTab.connectionId, executionDatabase, rtSql, executionSchema, sourceTab.catalog, timeoutSecs, 200);
          if (res.execution_error || !res.rows?.length) {
            sfRecordTypeCache.set(key, []);
            return [];
          }
          const idIdx = res.columns.findIndex((c) => c.toLowerCase() === "id");
          const devIdx = res.columns.findIndex((c) => c.toLowerCase() === "developername");
          const nameIdx = res.columns.findIndex((c) => c.toLowerCase() === "name");
          const list: Array<{ id: string; developerName: string; name?: string }> = [];
          for (const row of res.rows) {
            const id = idIdx >= 0 ? String(row[idIdx] ?? "").trim() : "";
            const developerName = devIdx >= 0 ? String(row[devIdx] ?? "").trim() : "";
            const name = nameIdx >= 0 ? String(row[nameIdx] ?? "").trim() : undefined;
            if (id) list.push({ id, developerName, name });
          }
          sfRecordTypeCache.set(key, list);
          return list;
        } catch {
          sfRecordTypeCache.set(key, []);
          return [];
        }
      };

      const extractionTasks: ExpandedExtractionTask[] = [];
      for (const stmt of statements) {
        if (isCancelled()) break;

        // Salesforce SOQL path: resolve `__r` parent relationship chains via describe metadata
        // instead of passing SOQL to the generic ANSI SQL decomposer.
        if (isSalesforceDatabaseType(effectiveDbType)) {
          const sfAnalysis = analyzeSalesforceSoql(stmt.sql);
          let sfRelationNodes: SalesforceRelationNode[] | undefined;
          if (sfAnalysis.sObject && !sfAnalysis.hasGroupByOrAggregate) {
            const resolvedNodes = await resolveSalesforceRelationChains(sfAnalysis.sObject, stmt.sql, loadSfFieldsForObject).catch(() => []);
            if (isCancelled()) break;
            if (resolvedNodes.length > 0) {
              sfRelationNodes = resolvedNodes;
            }
          }
          extractionTasks.push({
            statementIndex: extractionTasks.length,
            sql: stmt.sql,
            title: sfAnalysis.sObject || stmt.title,
            sfRelationNodes,
            sfRootObject: sfAnalysis.sObject ?? undefined,
          });
          continue;
        }

        const decomposition = await api.analyzeTestSheetSqlDecomposition(stmt.sql, effectiveDbType).catch(() => null);
        if (isCancelled()) break;
        if (decomposition?.shouldDecompose && decomposition.tables.length > 0) {
          for (const tableTarget of decomposition.tables) {
            if (isCancelled()) break;
            const tableTitle = tableTarget.schema ? `${tableTarget.schema}.${tableTarget.tableName}` : tableTarget.tableName;
            let targetSql = tableTarget.fallbackSql;
            if (decomposition.tables.length > 1 && effectiveDbType) {
              try {
                const metaReq = resolveSectionMetadataTarget(sourceTab, { key: tableTarget.tableName, schema: tableTarget.schema ?? undefined, tableName: tableTarget.tableName }, conn, effectiveDbType, executionDatabase);
                const loaded = await loadTableColumns({
                  connectionId: metaReq.connectionId,
                  database: metaReq.database,
                  schema: metaReq.schema,
                  tableName: metaReq.tableName,
                  databaseType: metaReq.databaseType,
                  driverProfile: metaReq.driverProfile,
                  catalog: metaReq.catalog,
                });
                const primaryKeys = loaded.columns.filter((c) => c.is_primary_key).map((c) => c.name);
                if (primaryKeys.length > 0) {
                  const correlated = await api
                    .buildTestSheetCorrelatedTableSql({
                      sql: stmt.sql,
                      databaseType: effectiveDbType,
                      schema: tableTarget.schema,
                      tableName: tableTarget.tableName,
                      primaryKeys,
                    })
                    .catch(() => null);
                  if (correlated) {
                    targetSql = correlated;
                  }
                }
              } catch {
                // Fall back to static single-table SQL when metadata or correlation fails.
              }
            }
            extractionTasks.push({
              statementIndex: extractionTasks.length,
              sql: targetSql,
              fallbackSql: targetSql !== tableTarget.fallbackSql ? tableTarget.fallbackSql : undefined,
              title: tableTitle,
              defaultVisibilityRule: {
                referencedColumns: tableTarget.referencedColumns,
                ambiguousColumns: decomposition.ambiguousColumns,
                hasSelectStar: tableTarget.hasSelectStar,
              },
            });
          }
        } else {
          extractionTasks.push({
            statementIndex: extractionTasks.length,
            sql: stmt.sql,
            title: stmt.title,
          });
        }
      }

      if (session.exportProgress) {
        session.exportProgress.totalStatements = extractionTasks.length;
        session.exportProgress.currentTitle = extractionTasks[0]?.title ?? "";
      }

      const builtSlots: Array<TestSheetSection[] | undefined> = Array.from({ length: extractionTasks.length });
      let completedTasks = 0;
      const concurrency = isSalesforceDatabaseType(effectiveDbType) ? Math.min(4, Math.max(1, extractionTasks.length)) : 1;
      let nextTaskIndex = 0;

      const flushBuiltSections = () => {
        const flat: TestSheetSection[] = [];
        for (const slot of builtSlots) {
          if (slot) flat.push(...slot);
        }
        session.sections = flat;
      };

      const runTask = async (taskIdx: number) => {
        const stmt = extractionTasks[taskIdx]!;
        if (isCancelled()) return;
        if (session.exportProgress) {
          session.exportProgress.currentTitle = stmt.title;
        }
        let prepared = await resolveStatementExecutionAndEditability(sourceTab, stmt.sql, conn, effectiveDbType, executionDatabase);
        if (isCancelled()) return;

        // Phase 2a (Salesforce): augment root SOQL with missing Id, chain FK projections,
        // AND all remaining projectable fields from describe metadata (even when there are no
        // decomposed parent relation nodes — e.g. `SELECT Id, Profile.Name, (SELECT ... FROM PermissionSetAssignments) FROM User`).
        let sfAugment: { sql: string; injectedFields: string[]; injectedId: boolean; visibleFields: string[] } | undefined;
        const rootSfAnalysis = isSalesforceDatabaseType(effectiveDbType) ? analyzeSalesforceSoql(stmt.sql) : null;
        if (rootSfAnalysis?.sObject && !rootSfAnalysis.hasGroupByOrAggregate) {
          const rootObjName = stmt.sfRootObject ?? rootSfAnalysis.sObject;
          const rootMetaCols = await loadSfFieldsForObject(rootObjName).catch(() => [] as ColumnInfo[]);
          sfAugment = augmentRootSoqlForRelations(stmt.sql, stmt.sfRelationNodes ?? [], rootMetaCols);
          prepared = {
            ...prepared,
            executedSql: sfAugment.sql,
          };
        }

        try {
          const trackExecutionId = (execId: string) => {
            activeExportExecutionIds.set(sessionId, execId);
          };
          let pageData = await fetchPaginatedStatementPage(sourceTab.connectionId, executionDatabase, prepared.executedSql, effectiveDbType, executionSchema, sourceTab.catalog, 1, pageSize, timeoutSecs, undefined, trackExecutionId, isCancelled, { queryAll: session.salesforceQueryAll });
          if (isCancelled()) return;
          if (pageData.result.execution_error && stmt.fallbackSql) {
            prepared = await resolveStatementExecutionAndEditability(sourceTab, stmt.fallbackSql, conn, effectiveDbType, executionDatabase);
            if (isCancelled()) return;
            pageData = await fetchPaginatedStatementPage(sourceTab.connectionId, executionDatabase, prepared.executedSql, effectiveDbType, executionSchema, sourceTab.catalog, 1, pageSize, timeoutSecs, undefined, trackExecutionId, isCancelled, { queryAll: session.salesforceQueryAll });
            if (isCancelled()) return;
          }
          const { result, hasMorePages, totalRows, totalPages, nextRecordsUrl } = pageData;
          const resolvedMeta = await prepared.editabilityPromise(result);
          const editability = resolvedMeta.editability;
          const baselineRows = cloneRows(result.rows as CellValue[][]);
          const workingRows = cloneRows(result.rows as CellValue[][]);
          const title = stmt.defaultVisibilityRule ? stmt.title : deriveTestSheetStatementTitle(stmt.sql, stmt.statementIndex, effectiveDbType, result);
          const prevSec = previousSections.find((item) => item.statementIndex === stmt.statementIndex && item.title === title);
          const columns = [...result.columns];
          const hiddenColumnIndexes = [...(result.hidden_column_indexes ?? [])];

          // Capture Id -> SystemModstamp map when present for fast Salesforce DB Diff.
          let lastModstampById: Record<string, string> | undefined;
          if (isSalesforceDatabaseType(effectiveDbType)) {
            const idIdx = columns.findIndex((c) => c.toLowerCase() === "id");
            const modIdx = columns.findIndex((c) => c.toLowerCase() === "systemmodstamp");
            if (idIdx >= 0 && modIdx >= 0) {
              const map: Record<string, string> = {};
              for (const r of workingRows) {
                const idVal = r[idIdx];
                const modVal = r[modIdx];
                if (typeof idVal === "string" && idVal && typeof modVal === "string" && modVal) {
                  map[idVal] = modVal;
                }
              }
              if (Object.keys(map).length > 0) lastModstampById = map;
            }
          }

          const candidateSection: TestSheetSection = {
            id: uuid(),
            statementIndex: stmt.statementIndex,
            sql: stmt.sql,
            executedSql: prepared.executedSql,
            title,
            columns,
            columnTypes: [...(result.column_types ?? [])],
            columnComments: resolvedMeta.columnComments,
            columnTypeLabels: resolvedMeta.columnTypeLabels,
            hiddenColumnIndexes,
            userHiddenColumnIndexes: [],
            baselineRows,
            workingRows,
            dirtyRows: {},
            deletedRows: [],
            newRows: [],
            cellStyles: {},
            newRowStyles: {},
            columnWidths: prevSec && prevSec.columns.length === columns.length ? { ...prevSec.columnWidths } : {},
            editability,
            customKeyColumns: [],
            error: result.execution_error ? formatError(result.error) : undefined,
            executionTimeMs: result.execution_time_ms ?? 0,
            collapsed: false,
            heightPx: computeTargetSectionHeightPx(result.rows.length),
            page: 1,
            pageSize,
            hasMorePages,
            totalRows,
            totalPages,
            nextRecordsUrl,
            salesforceReadOnlyColumnIndexes: resolvedMeta.salesforceReadOnlyColumnIndexes,
            lastModstampById,
          };
          if (prevSec && prevSec.columns.join("\0") === columns.join("\0") && prevSec.userHiddenColumnIndexes?.length) {
            const backendHidden = new Set(hiddenColumnIndexes);
            const pkIndexes = getSectionPrimaryKeyColumnIndexes(candidateSection);
            candidateSection.userHiddenColumnIndexes = prevSec.userHiddenColumnIndexes.filter((idx) => idx >= 0 && idx < columns.length && !backendHidden.has(idx) && !pkIndexes.has(idx));
          } else if (stmt.defaultVisibilityRule && columns.length > 0 && !result.execution_error) {
            const pkIndexes = getSectionPrimaryKeyColumnIndexes(candidateSection);
            candidateSection.userHiddenColumnIndexes = computeDefaultHiddenColumnIndexes({
              columns,
              hiddenColumnIndexes,
              primaryKeyColumnIndexes: pkIndexes,
              referencedColumns: stmt.defaultVisibilityRule.referencedColumns,
              ambiguousColumns: stmt.defaultVisibilityRule.ambiguousColumns,
              hasSelectStar: stmt.defaultVisibilityRule.hasSelectStar,
              columnMetadata: editability.tableMeta?.columns,
            });
          }

          const slotSections: TestSheetSection[] = [candidateSection];
          if (isSalesforceDatabaseType(effectiveDbType) && !result.execution_error) {
            if (candidateSection.columns.some((c) => c.toLowerCase() === "recordtypeid")) {
              const rootObj = candidateSection.editability.tableMeta?.tableName ?? stmt.sfRootObject;
              if (rootObj) {
                const rts = await loadSfRecordTypesForObject(rootObj);
                if (rts.length > 0) candidateSection.salesforceRecordTypes = rts;
              }
            }
            // Hide `RecordType.DeveloperName` on root section when present.
            candidateSection.columns.forEach((colName, idx) => {
              if (colName.toLowerCase() === "recordtype.developername" && !candidateSection.userHiddenColumnIndexes.includes(idx)) {
                candidateSection.userHiddenColumnIndexes.push(idx);
              }
            });
            const subqueryColNames = findSalesforceSubqueryColumnNames(candidateSection);
            const subqueryChildren = extractSalesforceSubqueryChildSections(candidateSection, uuid);
            if (subqueryChildren.length > 0) {
              slotSections.push(...subqueryChildren);
            }

            // Hide extra auto-fetched describe fields on the root section (keep only originally
            // selected own fields + Id visible; skip when `FIELDS(...)` was explicitly used).
            if (sfAugment) {
              const usesFieldsFn = sfAugment.visibleFields.some((f) => /^FIELDS\s*\(/i.test(f));
              if (!usesFieldsFn) {
                const extraHidden = computeSalesforceHiddenExtraColumnIndexes(candidateSection.columns, sfAugment.visibleFields, candidateSection.hiddenColumnIndexes);
                const autoHidden = new Set([...candidateSection.userHiddenColumnIndexes, ...extraHidden]);
                candidateSection.userHiddenColumnIndexes = [...autoHidden];
              }
            }

            // Phase 2b (Salesforce relation decomposition): concurrently fetch each decomposed
            // parent object with ALL its own fields, then normalize every section so `Id` is
            // always column 0, dotted columns from other objects are stripped, and extracted
            // JSON subquery columns are removed from the parent section.
            if (stmt.sfRelationNodes?.length) {
              const sectionIdByPathKey = new Map<string, string>();
              const parentIdsByPathKey = new Map<string, string>();
              for (const n of stmt.sfRelationNodes) {
                parentIdsByPathKey.set(n.pathKey, uuid());
              }
              sectionIdByPathKey.set("", candidateSection.id);
              for (const [k, id] of parentIdsByPathKey.entries()) {
                sectionIdByPathKey.set(k, id);
              }

              const parentSections = await Promise.all(
                stmt.sfRelationNodes.map(async (node, nodeIdx): Promise<TestSheetSection | null> => {
                  if (isCancelled()) return null;
                  const parentSectionId = parentIdsByPathKey.get(node.pathKey) ?? uuid();
                  const fromSectionId = sectionIdByPathKey.get(node.parentPathKey) ?? candidateSection.id;
                  const ids = extractRelationIdsFromRows(candidateSection.columns, candidateSection.workingRows, node.idProjection);
                  if (ids.length === 0) return null;
                  const targetMetaCols = await loadSfFieldsForObject(node.targetObject).catch(() => [] as ColumnInfo[]);
                  if (isCancelled()) return null;
                  const parentPlan = buildSalesforceParentSectionQueryPlan(node, ids, targetMetaCols, {
                    queryAll: session.salesforceQueryAll,
                    includeAllFields: true,
                  });
                  if (!parentPlan) return null;
                  const parentSql = parentPlan.sql;

                  try {
                    const parentPrepared = await resolveStatementExecutionAndEditability(sourceTab, parentSql, conn, effectiveDbType, executionDatabase);
                    if (isCancelled()) return null;
                    const parentPage = await fetchPaginatedStatementPage(sourceTab.connectionId, executionDatabase, parentPrepared.executedSql, effectiveDbType, executionSchema, sourceTab.catalog, 1, Math.min(Math.max(pageSize, ids.length), 2000), timeoutSecs, undefined, undefined, isCancelled, {
                      queryAll: session.salesforceQueryAll,
                    });
                    if (isCancelled()) return null;
                    const pResult = parentPage.result;
                    const pMeta = await parentPrepared.editabilityPromise(pResult);
                    const pBaseline = cloneRows(pResult.rows as CellValue[][]);
                    const pWorking = cloneRows(pResult.rows as CellValue[][]);
                    const pCols = [...pResult.columns];
                    const pBackendHidden = [...(pResult.hidden_column_indexes ?? [])];
                    const pUserHidden = computeSalesforceHiddenExtraColumnIndexes(pCols, parentPlan.visibleColumns, pBackendHidden);

                    const rtPromise = pCols.some((c) => c.toLowerCase() === "recordtypeid") ? loadSfRecordTypesForObject(node.targetObject) : Promise.resolve([]);
                    const pModstampPromise = Promise.resolve().then(() => {
                      const pIdIdx = pCols.findIndex((c) => c.toLowerCase() === "id");
                      const pModIdx = pCols.findIndex((c) => c.toLowerCase() === "systemmodstamp");
                      if (pIdIdx < 0 || pModIdx < 0) return undefined;
                      const map: Record<string, string> = {};
                      for (const r of pWorking) {
                        const idVal = r[pIdIdx];
                        const modVal = r[pModIdx];
                        if (typeof idVal === "string" && idVal && typeof modVal === "string" && modVal) {
                          map[idVal] = modVal;
                        }
                      }
                      return Object.keys(map).length > 0 ? map : undefined;
                    });
                    const [salesforceRecordTypes, pModstamp] = await Promise.all([rtPromise, pModstampPromise]);

                    // Always hide `RecordType.DeveloperName` since `RecordTypeId` renders as `id:developerName`.
                    const finalParentHidden = new Set(pUserHidden);
                    pCols.forEach((colName, idx) => {
                      if (colName.toLowerCase() === "recordtype.developername") {
                        finalParentHidden.add(idx);
                      }
                    });

                    return {
                      id: parentSectionId,
                      statementIndex: stmt.statementIndex * 100 + nodeIdx + 1,
                      sql: parentSql,
                      executedSql: parentPrepared.executedSql,
                      title: node.targetObject,
                      columns: pCols,
                      columnTypes: [...(pResult.column_types ?? [])],
                      columnComments: pMeta.columnComments,
                      columnTypeLabels: pMeta.columnTypeLabels,
                      hiddenColumnIndexes: pBackendHidden,
                      userHiddenColumnIndexes: [...finalParentHidden],
                      baselineRows: pBaseline,
                      workingRows: pWorking,
                      dirtyRows: {},
                      deletedRows: [],
                      newRows: [],
                      cellStyles: {},
                      newRowStyles: {},
                      columnWidths: {},
                      editability: pMeta.editability,
                      customKeyColumns: [],
                      error: pResult.execution_error ? formatError(pResult.error) : undefined,
                      executionTimeMs: pResult.execution_time_ms ?? 0,
                      collapsed: false,
                      heightPx: computeTargetSectionHeightPx(pResult.rows.length),
                      page: 1,
                      pageSize: Math.min(Math.max(pageSize, ids.length), 2000),
                      hasMorePages: parentPage.hasMorePages,
                      totalRows: parentPage.totalRows,
                      totalPages: parentPage.totalPages,
                      nextRecordsUrl: parentPage.nextRecordsUrl,
                      salesforceReadOnlyColumnIndexes: pMeta.salesforceReadOnlyColumnIndexes,
                      salesforceRecordTypes: salesforceRecordTypes.length > 0 ? salesforceRecordTypes : undefined,
                      salesforceParentLink: { fromSectionId, fromFkField: node.fkFieldName },
                      lastModstampById: pModstamp,
                    };
                  } catch (parentErr) {
                    return {
                      id: uuid(),
                      statementIndex: stmt.statementIndex * 100 + nodeIdx + 1,
                      sql: parentSql,
                      executedSql: parentSql,
                      title: node.targetObject,
                      columns: [],
                      columnTypes: [],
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
                      editability: { editable: false, reason: "error", allowInsert: false, allowDelete: false },
                      customKeyColumns: [],
                      error: parentErr instanceof Error ? parentErr.message : String(parentErr),
                      executionTimeMs: 0,
                      collapsed: false,
                      heightPx: 180,
                      page: 1,
                      pageSize,
                      hasMorePages: false,
                    };
                  }
                }),
              );

              for (const sec of parentSections) {
                if (sec) {
                  normalizeSalesforceSectionColumns(sec, { stripDotted: true });
                  slotSections.push(sec);
                }
              }
              normalizeSalesforceSectionColumns(candidateSection, { stripDotted: true, stripColumns: subqueryColNames });
              // Display order: keep the main/root table first, followed by its subquery children
              // and decomposed parent objects. (Commit/save staging still uses topological order.)
            } else {
              normalizeSalesforceSectionColumns(candidateSection, { stripDotted: true, stripColumns: subqueryColNames });
            }
          }
          builtSlots[taskIdx] = slotSections;
        } catch (err) {
          if (isCancelled()) return;
          builtSlots[taskIdx] = [
            {
              id: uuid(),
              statementIndex: stmt.statementIndex,
              sql: stmt.sql,
              executedSql: prepared.executedSql,
              title: stmt.title,
              columns: [],
              columnTypes: [],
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
              editability: { editable: false, reason: "error", allowInsert: false, allowDelete: false },
              customKeyColumns: [],
              error: err instanceof Error ? err.message : String(err),
              executionTimeMs: 0,
              collapsed: false,
              heightPx: 180,
              page: 1,
              pageSize,
              hasMorePages: false,
            },
          ];
        }

        completedTasks += 1;
        const elapsedMs = Date.now() - startedAt;
        const avgPerStmt = completedTasks > 0 ? elapsedMs / completedTasks : 0;
        const remaining = extractionTasks.length - completedTasks;
        session.exportProgress = {
          totalStatements: extractionTasks.length,
          completedStatements: completedTasks,
          currentTitle: stmt.title,
          startedAt,
          estimatedRemainingMs: remaining > 0 ? Math.round(avgPerStmt * remaining) : 0,
        };
        flushBuiltSections();
      };

      if (concurrency <= 1) {
        for (let i = 0; i < extractionTasks.length; i += 1) {
          if (isCancelled()) break;
          await runTask(i);
        }
      } else {
        const workers = Array.from({ length: concurrency }, async () => {
          while (!isCancelled()) {
            const idx = nextTaskIndex;
            nextTaskIndex += 1;
            if (idx >= extractionTasks.length) break;
            await runTask(idx);
          }
        });
        await Promise.all(workers);
      }
      session.exportedAt = Date.now();
      return session;
    } finally {
      activeExportExecutionIds.delete(sessionId);
      session.isExporting = false;
      session.exportProgress = undefined;
    }
  }

  async function loadSectionPage(sessionId: string, sectionId: string, targetPage: number): Promise<void> {
    const session = sessions.value[sessionId];
    const sec = session?.sections.find((s) => s.id === sectionId);
    if (!session || !sec || sec.isLoadingPage || targetPage < 1) return;

    const connectionStore = useConnectionStore();
    const settingsStore = useSettingsStore();
    const conn = connectionStore.getConfig(session.connectionId);
    const timeoutSecs = queryTimeoutSecsForConnection(conn, settingsStore.editorSettings.globalQueryTimeoutSecs);
    const pageSize = normalizeTestSheetPageSize(sec.pageSize ?? session.pageSize);

    sec.isLoadingPage = true;
    try {
      const { result, hasMorePages, totalRows, totalPages, nextRecordsUrl } = await fetchPaginatedStatementPage(session.connectionId, session.database, sec.executedSql, session.databaseType, session.schema, session.catalog, targetPage, pageSize, timeoutSecs, sec.totalRows, undefined, undefined, {
        queryAll: session.salesforceQueryAll,
        nextRecordsUrl: targetPage > (sec.page ?? 1) ? sec.nextRecordsUrl : undefined,
      });
      if (result.execution_error) {
        throw new Error(formatError(result.error));
      }
      if (isSearchEngineDatabaseType(session.databaseType)) {
        const projected = projectSearchEngineResultWithSchema(result, sec.editability.tableMeta?.columns ?? []);
        if (projected) {
          result.columns = projected.columns;
          result.column_types = projected.columnTypes;
          result.rows = projected.rows;
          sec.columns = [...projected.columns];
          sec.columnTypes = [...projected.columnTypes];
          sec.columnTypeLabels = projected.columnTypeLabels;
        }
      }
      let nextRows = cloneRows(result.rows as CellValue[][]);
      if (isSalesforceDatabaseType(session.databaseType)) {
        // Re-extract any subquery child sections (e.g. `PermissionSetAssignment`) from the
        // new page's raw result so they stay 100% in sync with the current page of `User`.
        const rawSnapshot: TestSheetSection = {
          ...sec,
          columns: [...result.columns],
          workingRows: cloneRows(result.rows as CellValue[][]),
        };
        const refreshedChildren = extractSalesforceSubqueryChildSections(rawSnapshot, uuid);
        for (const refreshed of refreshedChildren) {
          const existingChild = session.sections.find((s) => s.isSubqueryChild && s.parentSectionId === sec.id && s.title.toLowerCase() === refreshed.title.toLowerCase());
          if (existingChild) {
            existingChild.columns = refreshed.columns;
            existingChild.columnTypes = refreshed.columnTypes;
            existingChild.baselineRows = refreshed.baselineRows;
            existingChild.workingRows = refreshed.workingRows;
            existingChild.dirtyRows = {};
            existingChild.deletedRows = [];
            existingChild.newRows = [];
            existingChild.totalRows = refreshed.totalRows;
            existingChild.totalPages = 1;
            existingChild.hasMorePages = false;
            existingChild.heightPx = computeTargetSectionHeightPx(refreshed.workingRows.length);
            delete sectionHistory.value[existingChild.id];
          }
        }

        // Align incoming rows to the normalized `sec.columns` order (Id first, no dotted/JSON cols).
        const rawIdxByLower = new Map(result.columns.map((c, idx) => [c.toLowerCase(), idx]));
        nextRows = nextRows.map((rawRow) =>
          sec.columns.map((col) => {
            const idx = rawIdxByLower.get(col.toLowerCase());
            return idx !== undefined ? (rawRow[idx] ?? null) : null;
          }),
        );
      }

      sec.page = targetPage;
      sec.pageSize = pageSize;
      sec.hasMorePages = hasMorePages;
      if (totalRows !== undefined) sec.totalRows = totalRows;
      if (totalPages !== undefined) sec.totalPages = totalPages;
      if (nextRecordsUrl !== undefined) sec.nextRecordsUrl = nextRecordsUrl;
      sec.baselineRows = cloneRows(nextRows);
      sec.workingRows = nextRows;
      sec.dirtyRows = {};
      sec.deletedRows = [];
      sec.cellStyles = {};
      delete sectionHistory.value[sec.id];
      reapplySectionSort(sec);

      // Universal Salesforce pagination sync: recursively refresh all decomposed
      // parent sections linked from the current page (e.g. User -> Profile,
      // MemberManagement__c -> Opportunity -> Account) using the new page's FK IDs.
      if (isSalesforceDatabaseType(session.databaseType)) {
        const visited = new Set<string>([sec.id]);
        const queue: TestSheetSection[] = [sec];
        while (queue.length > 0) {
          const currentSec = queue.shift()!;
          const dependentParents = session.sections.filter((s) => s.salesforceParentLink?.fromSectionId === currentSec.id && !visited.has(s.id));
          for (const parentSec of dependentParents) {
            visited.add(parentSec.id);
            const fkField = parentSec.salesforceParentLink!.fromFkField;
            const linkedIds = extractRelationIdsFromRows(currentSec.columns, currentSec.workingRows, fkField).slice(0, 400);
            if (linkedIds.length === 0) {
              parentSec.baselineRows = [];
              parentSec.workingRows = [];
              parentSec.dirtyRows = {};
              parentSec.deletedRows = [];
              parentSec.cellStyles = {};
              parentSec.page = 1;
              parentSec.totalRows = 0;
              parentSec.totalPages = 1;
              parentSec.hasMorePages = false;
              parentSec.nextRecordsUrl = undefined;
              parentSec.heightPx = computeTargetSectionHeightPx(0);
              delete sectionHistory.value[parentSec.id];
              queue.push(parentSec);
              continue;
            }
            const baseSql = parentSec.executedSql.replace(/\s+WHERE\b[\s\S]*$/i, "").trimEnd();
            const inList = linkedIds.map((id) => `'${id}'`).join(", ");
            const refreshedSql = `${baseSql} WHERE Id IN (${inList})`;
            parentSec.isLoadingPage = true;
            try {
              const parentPageSize = Math.min(Math.max(pageSize, linkedIds.length), 2000);
              const pPage = await fetchPaginatedStatementPage(session.connectionId, session.database, refreshedSql, session.databaseType, session.schema, session.catalog, 1, parentPageSize, timeoutSecs, undefined, undefined, undefined, {
                queryAll: session.salesforceQueryAll,
              });
              if (pPage.result.execution_error) {
                parentSec.error = formatError(pPage.result.error);
                continue;
              }
              const pRawIdx = new Map(pPage.result.columns.map((c, idx) => [c.toLowerCase(), idx]));
              const pAlignedRows = cloneRows(pPage.result.rows as CellValue[][]).map((rawRow) =>
                parentSec.columns.map((col) => {
                  const idx = pRawIdx.get(col.toLowerCase());
                  return idx !== undefined ? (rawRow[idx] ?? null) : null;
                }),
              );
              parentSec.sql = refreshedSql;
              parentSec.executedSql = refreshedSql;
              parentSec.error = undefined;
              parentSec.executionTimeMs = pPage.result.execution_time_ms ?? 0;
              parentSec.page = 1;
              parentSec.pageSize = parentPageSize;
              parentSec.hasMorePages = pPage.hasMorePages;
              parentSec.totalRows = pPage.totalRows ?? pAlignedRows.length;
              parentSec.totalPages = pPage.totalPages ?? 1;
              parentSec.nextRecordsUrl = pPage.nextRecordsUrl;
              parentSec.baselineRows = cloneRows(pAlignedRows);
              parentSec.workingRows = pAlignedRows;
              parentSec.dirtyRows = {};
              parentSec.deletedRows = [];
              parentSec.cellStyles = {};
              parentSec.heightPx = computeTargetSectionHeightPx(pAlignedRows.length);
              delete sectionHistory.value[parentSec.id];
              reapplySectionSort(parentSec);
              queue.push(parentSec);
            } finally {
              parentSec.isLoadingPage = false;
            }
          }
        }
      }
    } finally {
      sec.isLoadingPage = false;
    }
  }

  async function setSessionPageSize(sessionId: string, newPageSize: number): Promise<void> {
    const session = sessions.value[sessionId];
    if (!session || session.isExporting) return;
    const normalized = normalizeTestSheetPageSize(newPageSize);
    session.pageSize = normalized;
    await exportFromQueryTab(session.sourceTabId, session.sourceSql, normalized);
  }

  async function diffSession(sessionId: string, sectionId?: string): Promise<TestSheetSession | null> {
    const session = sessions.value[sessionId];
    if (!session || session.isDiffing) return null;

    const queryStore = useQueryStore();
    const connectionStore = useConnectionStore();
    const settingsStore = useSettingsStore();
    const conn = connectionStore.getConfig(session.connectionId);
    const timeoutSecs = queryTimeoutSecsForConnection(conn, settingsStore.editorSettings.globalQueryTimeoutSecs);
    const targets = (sectionId ? session.sections.filter((sec) => sec.id === sectionId) : session.sections).filter((sec) => !sec.isSubqueryChild);

    queryStore.activateTestSheetTab(sessionId);
    session.isDiffing = true;
    try {
      const diffOneSection = async (section: TestSheetSection) => {
        try {
          const page = Math.max(1, section.page ?? 1);
          const pageSize = normalizeTestSheetPageSize(section.pageSize ?? session.pageSize);

          // Fast Salesforce SystemModstamp probe: when the section has cached modstamps,
          // no local edits/deletes/inserts, and all org records match their last modstamp,
          // skip the full-width SOQL re-fetch.
          if (isSalesforceDatabaseType(session.databaseType) && section.lastModstampById && section.editability.tableMeta?.tableName && sectionChangeCounts(section).total === 0) {
            const cachedIds = Object.keys(section.lastModstampById);
            const probeSql = buildSalesforceModstampProbeSql(section.editability.tableMeta.tableName, cachedIds, session.salesforceQueryAll);
            if (probeSql) {
              try {
                const probeRes = await executeSingleStatement(session.connectionId, session.database, probeSql, session.schema, session.catalog, timeoutSecs, cachedIds.length + 1);
                if (!probeRes.execution_error && probeRes.rows.length === cachedIds.length) {
                  let allUnchanged = true;
                  for (const row of probeRes.rows) {
                    const id = String(row[0] ?? "");
                    const mod = String(row[1] ?? "");
                    if (!id || section.lastModstampById[id] !== mod) {
                      allUnchanged = false;
                      break;
                    }
                  }
                  if (allUnchanged) {
                    section.diff = computeTestSheetSectionDiff({
                      baselineColumns: section.columns,
                      baselineRows: buildDisplayedRowsForDiff(section),
                      latestColumns: section.columns,
                      latestRows: section.baselineRows,
                      hiddenColumnIndexes: section.hiddenColumnIndexes,
                      keyColumns: section.editability.tableMeta?.primaryKeys,
                      customKeyColumns: section.customKeyColumns,
                    });
                    return;
                  }
                }
              } catch {
                // Fall back to full section re-fetch if SystemModstamp probe fails.
              }
            }
          }

          const { result: latestResult } = await fetchPaginatedStatementPage(session.connectionId, session.database, section.executedSql || section.sql, session.databaseType, session.schema, session.catalog, page, pageSize, timeoutSecs, section.totalRows, undefined, undefined, {
            queryAll: session.salesforceQueryAll,
          });
          if (latestResult.execution_error) {
            section.diff = {
              computedAt: Date.now(),
              latestColumns: section.columns,
              latestRows: [],
              matchMode: "row-index",
              keyColumns: [],
              addedCount: 0,
              removedCount: 0,
              modifiedCount: 0,
              unchangedCount: 0,
              rows: [],
              error: formatError(latestResult.error) || "Diff query execution failed",
            };
            return;
          }
          if (isSearchEngineDatabaseType(session.databaseType)) {
            const projected = projectSearchEngineResultWithSchema(latestResult, section.editability.tableMeta?.columns ?? []);
            if (projected) {
              latestResult.columns = projected.columns;
              latestResult.column_types = projected.columnTypes;
              latestResult.rows = projected.rows;
            }
          }
          section.diff = computeTestSheetSectionDiff({
            baselineColumns: section.columns,
            baselineRows: buildDisplayedRowsForDiff(section),
            latestColumns: latestResult.columns,
            latestRows: latestResult.rows as CellValue[][],
            hiddenColumnIndexes: section.hiddenColumnIndexes,
            keyColumns: section.editability.tableMeta?.primaryKeys,
            customKeyColumns: section.customKeyColumns,
          });
        } catch (err) {
          section.diff = {
            computedAt: Date.now(),
            latestColumns: section.columns,
            latestRows: [],
            matchMode: "row-index",
            keyColumns: [],
            addedCount: 0,
            removedCount: 0,
            modifiedCount: 0,
            unchangedCount: 0,
            rows: [],
            error: err instanceof Error ? err.message : String(err),
          };
        }
      };

      if (isSalesforceDatabaseType(session.databaseType) && targets.length > 1) {
        let nextIdx = 0;
        const diffConcurrency = Math.min(4, targets.length);
        await Promise.all(
          Array.from({ length: diffConcurrency }, async () => {
            while (nextIdx < targets.length) {
              const cur = nextIdx;
              nextIdx += 1;
              await diffOneSection(targets[cur]!);
            }
          }),
        );
      } else {
        for (const section of targets) {
          await diffOneSection(section);
        }
      }
      session.lastDiffAt = Date.now();
      session.viewMode = "diff";
      return session;
    } finally {
      session.isDiffing = false;
    }
  }

  async function toggleSalesforceQueryAll(sessionId: string): Promise<void> {
    const session = sessions.value[sessionId];
    if (!session || session.isExporting || !isSalesforceDatabaseType(session.databaseType)) return;
    session.salesforceQueryAll = !session.salesforceQueryAll;
    await exportFromQueryTab(session.sourceTabId, session.sourceSql, session.pageSize);
  }

  async function refreshBaseline(sessionId: string, sectionId?: string): Promise<void> {
    const session = sessions.value[sessionId];
    if (!session || session.isExporting || session.isDiffing) return;

    const connectionStore = useConnectionStore();
    const settingsStore = useSettingsStore();
    const conn = connectionStore.getConfig(session.connectionId);
    const timeoutSecs = queryTimeoutSecsForConnection(conn, settingsStore.editorSettings.globalQueryTimeoutSecs);
    const maxRows = effectiveQueryResultMaxRows(settingsStore.editorSettings.queryResultMaxRowsEnabled, settingsStore.editorSettings.queryResultMaxRows);

    const targets = sectionId ? session.sections.filter((sec) => sec.id === sectionId) : session.sections;
    session.isDiffing = true;
    try {
      for (const section of targets) {
        const latestResult = await executeSingleStatement(session.connectionId, session.database, section.executedSql || section.sql, session.schema, session.catalog, timeoutSecs, maxRows);
        if (latestResult.execution_error) {
          throw new Error(formatError(latestResult.error) || `Failed to refresh baseline for ${section.title}`);
        }
        section.columns = [...latestResult.columns];
        section.columnTypes = [...(latestResult.column_types ?? [])];
        section.hiddenColumnIndexes = [...(latestResult.hidden_column_indexes ?? [])];
        section.baselineRows = cloneRows(latestResult.rows as CellValue[][]);
        if (sectionChangeCounts(section).total === 0) {
          section.workingRows = cloneRows(latestResult.rows as CellValue[][]);
          reapplySectionSort(section);
        }
        section.diff = computeTestSheetSectionDiff({
          baselineColumns: section.columns,
          baselineRows: section.baselineRows,
          latestColumns: latestResult.columns,
          latestRows: latestResult.rows as CellValue[][],
          hiddenColumnIndexes: section.hiddenColumnIndexes,
          keyColumns: section.editability.tableMeta?.primaryKeys,
          customKeyColumns: section.customKeyColumns,
        });
      }
      if (!sectionId) {
        session.exportedAt = Date.now();
      }
      session.lastDiffAt = Date.now();
    } finally {
      session.isDiffing = false;
    }
  }

  async function commitImport(sessionId: string, plan: TestSheetImportPlan, options?: TestSheetCommitExecutionOptions): Promise<{ affectedRows: number }> {
    const session = sessions.value[sessionId];
    if (!session) throw new Error("Test Sheet session not found.");
    session.isImporting = true;

    const replaceTempRefsAcrossSession = (resolved: ReadonlyMap<string, string>) => {
      if (resolved.size === 0) return;
      for (const sec of session.sections) {
        for (const row of sec.workingRows) {
          for (let c = 0; c < row.length; c += 1) {
            const v = row[c];
            if (isSalesforceTempRef(v)) {
              const real = resolved.get(v.trim());
              if (real) row[c] = real;
            }
          }
        }
        for (const cols of Object.values(sec.dirtyRows)) {
          for (const [cKey, v] of Object.entries(cols)) {
            if (isSalesforceTempRef(v)) {
              const real = resolved.get(v.trim());
              if (real) cols[Number(cKey)] = real;
            }
          }
        }
        for (const row of sec.newRows) {
          for (let c = 0; c < row.length; c += 1) {
            const v = row[c];
            if (isSalesforceTempRef(v)) {
              const real = resolved.get(v.trim());
              if (real) row[c] = real;
            }
          }
        }
      }
    };

    const applyCommittedSection = (section: TestSheetSection, sectionPlan: TestSheetImportPlan["sections"][number] | undefined, includeDeletes: boolean) => {
      for (const [rowKey, cols] of Object.entries(section.dirtyRows)) {
        const rowIdx = Number(rowKey);
        const row = section.workingRows[rowIdx];
        if (!row) continue;
        for (const [colKey, value] of Object.entries(cols)) {
          row[Number(colKey)] = value;
        }
      }
      if (sectionPlan?.generatedWorkingPkEdits) {
        for (const [rowKey, cols] of Object.entries(sectionPlan.generatedWorkingPkEdits)) {
          const rowIdx = Number(rowKey);
          const row = section.workingRows[rowIdx];
          if (!row) continue;
          if (!section.cellStyles[rowIdx]) section.cellStyles[rowIdx] = {};
          for (const [colKey, pkVal] of Object.entries(cols)) {
            const colIdx = Number(colKey);
            row[colIdx] = pkVal;
            section.cellStyles[rowIdx][colIdx] = {
              ...section.cellStyles[rowIdx][colIdx],
              backgroundColor: "#a7f3d0",
              bold: true,
            };
          }
        }
      }
      const deletedSet = includeDeletes && plan.mode !== "full-sync" ? new Set(section.deletedRows) : new Set<number>();
      const remappedStyles: Record<number, Record<number, TestSheetCellStyle>> = {};
      const nextWorkingRows: CellValue[][] = [];
      section.workingRows.forEach((row, idx) => {
        if (!deletedSet.has(idx)) {
          const newIdx = nextWorkingRows.length;
          nextWorkingRows.push(row);
          if (section.cellStyles[idx]) {
            remappedStyles[newIdx] = section.cellStyles[idx];
          }
        }
      });
      section.workingRows = nextWorkingRows;
      section.newRows.forEach((row, idx) => {
        const newIdx = section.workingRows.length;
        const nextRow = [...row];
        if (section.newRowStyles[idx]) {
          remappedStyles[newIdx] = { ...section.newRowStyles[idx] };
        }
        const generatedCols = sectionPlan?.generatedPkEdits?.[idx];
        if (generatedCols) {
          if (!remappedStyles[newIdx]) remappedStyles[newIdx] = {};
          for (const [colKey, pkVal] of Object.entries(generatedCols)) {
            const colIdx = Number(colKey);
            nextRow[colIdx] = pkVal;
            remappedStyles[newIdx][colIdx] = {
              ...remappedStyles[newIdx][colIdx],
              backgroundColor: "#a7f3d0",
              bold: true,
            };
          }
        }
        section.workingRows.push(nextRow);
      });
      section.cellStyles = remappedStyles;
      section.dirtyRows = {};
      if (includeDeletes && plan.mode !== "full-sync") {
        section.deletedRows = [];
      }
      section.newRows = [];
      section.newRowStyles = {};
      reapplySectionSort(section);
      delete sectionHistory.value[section.id];
    };

    try {
      // Salesforce staged topological commit: preserves partial success & resolves `@tmp:` refs.
      if (isSalesforceDatabaseType(session.databaseType)) {
        const stagedOutcome = await executeSalesforceStagedImportPlan(
          session,
          plan,
          {
            onStageCommitted: (secPlan, resolvedTempRefs) => {
              const section = session.sections.find((s) => s.id === secPlan.sectionId);
              if (section) {
                applyCommittedSection(section, secPlan, false);
              }
              replaceTempRefsAcrossSession(resolvedTempRefs);
            },
            onDeletesCommitted: (secPlan) => {
              const section = session.sections.find((s) => s.id === secPlan.sectionId);
              if (!section) return;
              const deletedSet = new Set(section.deletedRows);
              const remappedStyles: Record<number, Record<number, TestSheetCellStyle>> = {};
              const nextWorkingRows: CellValue[][] = [];
              section.workingRows.forEach((row, idx) => {
                if (!deletedSet.has(idx)) {
                  const newIdx = nextWorkingRows.length;
                  nextWorkingRows.push(row);
                  if (section.cellStyles[idx]) {
                    remappedStyles[newIdx] = section.cellStyles[idx];
                  }
                }
              });
              section.workingRows = nextWorkingRows;
              section.cellStyles = remappedStyles;
              section.deletedRows = [];
              reapplySectionSort(section);
              delete sectionHistory.value[section.id];
            },
          },
          options,
        );
        replaceTempRefsAcrossSession(stagedOutcome.resolvedTempRefs);
        session.lastImportAt = Date.now();
        return { affectedRows: stagedOutcome.affectedRows };
      }

      const outcome = plan.mode === "full-sync" ? await executeTestSheetFullSyncPlan(session, plan, options) : await executeTestSheetImportPlan(session, plan, options);
      const committedIds = new Set(plan.sections.map((sec) => sec.sectionId));
      for (const section of session.sections) {
        if (!committedIds.has(section.id)) continue;
        const sectionPlan = plan.sections.find((secPlan) => secPlan.sectionId === section.id);
        applyCommittedSection(section, sectionPlan, true);
      }
      session.lastImportAt = Date.now();
      return outcome;
    } finally {
      session.isImporting = false;
    }
  }

  function closeSession(sessionId: string | undefined) {
    if (!sessionId) return;
    const session = sessions.value[sessionId];
    if (session) {
      for (const sec of session.sections) {
        delete sectionHistory.value[sec.id];
      }
      const list = (sourceTabSessionIds.value[session.sourceTabId] ?? []).filter((id) => id !== sessionId);
      if (list.length > 0) {
        sourceTabSessionIds.value[session.sourceTabId] = list;
        if (sourceTabToSessionId.value[session.sourceTabId] === sessionId) {
          sourceTabToSessionId.value[session.sourceTabId] = list[list.length - 1]!;
        }
      } else {
        delete sourceTabSessionIds.value[session.sourceTabId];
        if (sourceTabToSessionId.value[session.sourceTabId] === sessionId) {
          delete sourceTabToSessionId.value[session.sourceTabId];
        }
      }
      const queryStore = useQueryStore();
      const ownerTab = queryStore.tabs.find((t) => t.id === session.sourceTabId);
      if (ownerTab && ownerTab.activeTestSheetSessionId === sessionId) {
        ownerTab.activeTestSheetSessionId = null;
      }
    }
    clearActiveSelection(sessionId);
    delete sessions.value[sessionId];
  }

  async function exportSessionToExcelCom(sessionId: string) {
    const session = sessions.value[sessionId];
    if (!session) {
      throw new Error("Test Sheet session not found.");
    }

    const tables = session.sections
      .filter((sec) => !sec.error && sec.columns.length > 0)
      .map((sec) => {
        const visibleCols = getSectionVisibleColumnIndexes(sec);
        const pkSet = new Set(getSectionPrimaryKeyColumnIndexes(sec));
        const deletedSet = new Set(sec.deletedRows);
        const rowOrder = sec.sortedRowOrder && sec.sortedRowOrder.length === sec.workingRows.length ? sec.sortedRowOrder : sec.workingRows.map((_, idx) => idx);

        const rows: CellValue[][] = [];
        for (const workingIdx of rowOrder) {
          if (deletedSet.has(workingIdx)) continue;
          const baseRow = sec.workingRows[workingIdx] ?? [];
          const dirty = sec.dirtyRows[workingIdx];
          rows.push(visibleCols.map((colIdx) => (dirty && Object.prototype.hasOwnProperty.call(dirty, colIdx) ? dirty[colIdx] : (baseRow[colIdx] ?? null))));
        }
        for (const newRow of sec.newRows) {
          rows.push(visibleCols.map((colIdx) => newRow[colIdx] ?? null));
        }

        return {
          tableName: sec.editability.tableMeta?.tableName || sec.title,
          title: sec.title,
          columns: visibleCols.map((colIdx) => ({
            name: sec.columns[colIdx],
            comment: sec.columnComments?.[colIdx],
            typeLabel: sec.columnTypeLabels?.[colIdx],
            isPrimaryKey: pkSet.has(colIdx),
          })),
          rows,
        };
      });

    if (tables.length === 0) {
      throw new Error("No tables available in Test Sheet to write to Excel.");
    }

    return api.excelComExport({ tables });
  }

  async function importFromExcelCom(sessionId: string) {
    const session = sessions.value[sessionId];
    if (!session) {
      throw new Error("Test Sheet session not found.");
    }

    const hints = session.sections
      .filter((sec) => !sec.error && sec.columns.length > 0)
      .map((sec) => {
        const pkSet = new Set(getSectionPrimaryKeyColumnIndexes(sec));
        return {
          sectionId: sec.id,
          tableName: sec.editability.tableMeta?.tableName || sec.title,
          title: sec.title,
          columns: sec.columns.map((name, colIdx) => ({
            name,
            comment: sec.columnComments?.[colIdx],
            typeLabel: sec.columnTypeLabels?.[colIdx],
            isPrimaryKey: pkSet.has(colIdx),
          })),
        };
      });

    const result = await api.excelComRead({ tables: hints });

    // Replace existing matched sections completely using Excel as the source of truth (no merge).
    for (const tableRes of result.tables) {
      const sec = session.sections.find((s) => s.id === tableRes.sectionId);
      if (!sec) continue;

      pushUndoSnapshot(sec);

      sec.workingRows = cloneRows(tableRes.rows);
      sec.dirtyRows = {};
      sec.deletedRows = [];
      sec.newRows = [];
      sec.cellStyles = {};
      sec.newRowStyles = {};
      sec.sortedRowOrder = undefined;
      sec.sortColumn = null;
      sec.sortColumnIndex = null;
      sec.sortDirection = null;
    }

    // Dynamically create sections for any extra tables found in Excel that are not yet in Test Sheet.
    const connectionStore = useConnectionStore();
    const conn = connectionStore.getConfig(session.connectionId);
    for (const extra of result.extraTables ?? []) {
      let tableMeta: DataGridTableMeta | undefined;
      let columnComments: Array<string | undefined> | undefined;
      let columnTypeLabels: Array<string | undefined> | undefined;

      if (conn && session.databaseType && !extra.tableName.startsWith("excel_table_")) {
        const rawTable = extra.tableName.includes(".") ? extra.tableName.split(".").pop()! : extra.tableName;
        const rawSchema = extra.tableName.includes(".") ? extra.tableName.split(".")[0] : session.schema || "";
        try {
          const loaded = await loadTableColumns({
            connectionId: session.connectionId,
            database: session.database,
            schema: rawSchema,
            tableName: rawTable,
            databaseType: session.databaseType,
            driverProfile: conn.driver_profile || conn.db_type,
            catalog: session.catalog,
          });
          if (loaded.columns.length > 0) {
            tableMeta = {
              catalog: session.catalog,
              database: session.database,
              schema: loaded.schema || rawSchema,
              tableName: rawTable,
              primaryKeys: loaded.columns.filter((c) => c.is_primary_key).map((c) => c.name),
              columns: loaded.columns,
            };
            columnComments = extra.columns.map((colName) => {
              const found = loaded.columns.find((c) => c.name.toLowerCase() === colName.toLowerCase());
              return found?.comment?.trim() || undefined;
            });
            columnTypeLabels = extra.columns.map((colName, idx) => {
              const found = loaded.columns.find((c) => c.name.toLowerCase() === colName.toLowerCase());
              return found
                ? formatMetadataColumnTypeLabel({
                    dataType: found.data_type,
                    characterMaximumLength: found.character_maximum_length,
                    numericPrecision: found.numeric_precision,
                    numericScale: found.numeric_scale,
                  }) ||
                    extra.columnTypes[idx] ||
                    undefined
                : extra.columnTypes[idx] || undefined;
            });
          }
        } catch {
          // Table may not exist in DB; keep section editable-free or display-only.
        }
      }

      const nextIndex = session.sections.length;
      const newSec: TestSheetSection = {
        id: uuid(),
        statementIndex: nextIndex,
        sql: `SELECT * FROM ${extra.tableName}`,
        executedSql: `SELECT * FROM ${extra.tableName}`,
        title: extra.title ? `${extra.tableName} (${extra.title})` : extra.tableName,
        columns: [...extra.columns],
        columnTypes: extra.columns.map((_, idx) => extra.columnTypes[idx] || "text"),
        columnComments,
        columnTypeLabels: columnTypeLabels ?? (extra.columnTypes.length ? extra.columnTypes.map((t) => t || undefined) : undefined),
        hiddenColumnIndexes: [],
        userHiddenColumnIndexes: [],
        baselineRows: [],
        workingRows: cloneRows(extra.rows),
        dirtyRows: {},
        deletedRows: [],
        newRows: [],
        cellStyles: {},
        newRowStyles: {},
        columnWidths: {},
        editability: tableMeta
          ? {
              editable: true,
              tableMeta,
              sourceColumns: [...extra.columns],
              allowInsert: true,
              allowDelete: true,
            }
          : {
              editable: false,
              reason: "metadata-unavailable",
              allowInsert: false,
              allowDelete: false,
            },
        customKeyColumns: [],
        executionTimeMs: 0,
        collapsed: false,
        heightPx: Math.min(340, Math.max(180, 68 + extra.rows.length * 30)),
        page: 1,
        pageSize: normalizeTestSheetPageSize(session.pageSize),
        hasMorePages: false,
      };
      session.sections.push(newSec);
    }

    return result;
  }

  // --- Feature 1: Cross-table row linking & filtering (with cross-page DB overlay lookup) ---
  const LINKED_OVERLAY_LIMIT = 200;
  const linkedLookupSeqBySession = new Map<string, number>();

  function clearAllLinkedOverlays(session: TestSheetSession) {
    for (const sec of session.sections) {
      sec.linkedOverlayRows = undefined;
      sec.linkedOverlayLoading = false;
      sec.linkedOverlayTruncated = false;
    }
  }

  async function fetchLinkedOverlaysForAnchor(sessionId: string, anchor: TestSheetLinkedAnchorState, seq: number) {
    const session = sessions.value[sessionId];
    if (!session) return;
    const targets = collectPaginatedLinkedTargets(session, anchor);
    if (targets.length === 0) return;

    const connectionStore = useConnectionStore();
    const settingsStore = useSettingsStore();
    const conn = connectionStore.getConfig(session.connectionId);
    const timeoutSecs = queryTimeoutSecsForConnection(conn, settingsStore.editorSettings.globalQueryTimeoutSecs);

    for (const target of targets) {
      const sec = session.sections.find((s) => s.id === target.sectionId);
      if (!sec) continue;
      sec.linkedOverlayLoading = true;
    }

    await Promise.all(
      targets.map(async (target) => {
        const sql = buildLinkedOverlayQuerySql(target, session.databaseType, LINKED_OVERLAY_LIMIT, { queryAll: session.salesforceQueryAll });
        const sec = session.sections.find((s) => s.id === target.sectionId);
        if (!sql || !sec) {
          if (sec) sec.linkedOverlayLoading = false;
          return;
        }
        try {
          const res = await executeSingleStatement(session.connectionId, session.database, sql, target.schema ?? session.schema, session.catalog, timeoutSecs, LINKED_OVERLAY_LIMIT);
          // Discard stale responses if the user already switched rows or cleared linking.
          if (linkedLookupSeqBySession.get(sessionId) !== seq) return;
          if (!res.execution_error && res.rows) {
            const extra = dedupeOverlayRows(sec, res.columns ?? [], res.rows as CellValue[][]);
            sec.linkedOverlayRows = extra.length > 0 ? extra : undefined;
            sec.linkedOverlayTruncated = res.rows.length >= LINKED_OVERLAY_LIMIT;
          }
        } catch {
          // Silently ignore overlay lookup failures; in-page linked rows remain shown.
        } finally {
          if (linkedLookupSeqBySession.get(sessionId) === seq) {
            sec.linkedOverlayLoading = false;
          }
        }
      }),
    );
  }

  function setLinkedAnchor(sessionId: string, anchor: TestSheetLinkedAnchorState | null, options?: { preserveFilter?: boolean }) {
    const session = sessions.value[sessionId];
    if (!session) return;
    const nextSeq = (linkedLookupSeqBySession.get(sessionId) ?? 0) + 1;
    linkedLookupSeqBySession.set(sessionId, nextSeq);
    clearAllLinkedOverlays(session);
    session.linkedAnchor = anchor;
    if (!anchor) {
      session.linkFilterOnly = false;
      return;
    }
    if (!options?.preserveFilter) {
      // Automatically hide unrelated rows in other tables while keeping a one-click unhide toggle.
      session.linkFilterOnly = true;
    }
    void fetchLinkedOverlaysForAnchor(sessionId, anchor, nextSeq);
  }

  function clearLinkedAnchor(sessionId: string) {
    setLinkedAnchor(sessionId, null);
  }

  function toggleLinkFilterOnly(sessionId: string) {
    const session = sessions.value[sessionId];
    if (!session || !session.linkedAnchor) return;
    session.linkFilterOnly = !session.linkFilterOnly;
  }

  // --- Feature 2: Cascade Clone ---
  function cascadeCloneRow(sessionId: string, sectionId: string, rowKind: "existing" | "new", rowIndex: number): { clonedTables: number; clonedRows: number } {
    const session = sessions.value[sessionId];
    if (!session) return { clonedTables: 0, clonedRows: 0 };
    const plan = buildCascadeClonePlan(session, { sectionId, rowKind, rowIndex });
    if (plan.totalClonedRows === 0) return { clonedTables: 0, clonedRows: 0 };

    const byId = new Map(session.sections.map((s) => [s.id, s]));
    for (const addition of plan.additions) {
      const sec = byId.get(addition.sectionId);
      if (!sec) continue;
      pushUndoSnapshot(sec);
      for (const row of addition.rows) {
        const newIdx = sec.newRows.length;
        sec.newRows.push([...row]);
        const pkSet = getSectionPrimaryKeyColumnIndexes(sec);
        if (pkSet.size > 0) {
          if (!sec.newRowStyles[newIdx]) sec.newRowStyles[newIdx] = {};
          for (const pkIdx of pkSet) {
            sec.newRowStyles[newIdx][pkIdx] = { backgroundColor: "#a7f3d0", bold: true };
          }
        }
      }
    }
    const anchorSec = byId.get(sectionId);
    if (anchorSec && anchorSec.newRows.length > 0) {
      session.linkedAnchor = { sectionId, rowKind: "new", rowIndex: anchorSec.newRows.length - 1 };
    }
    return { clonedTables: plan.clonedTableCount, clonedRows: plan.totalClonedRows };
  }

  // --- Feature 3: Scenario Snapshots ---
  function saveScenarioSnapshot(sessionId: string, name: string) {
    const session = sessions.value[sessionId];
    if (!session) return null;
    return saveTestSheetSnapshot(session, name);
  }

  function loadScenarioSnapshot(sessionId: string, snapshotId: string): { matchedTables: number } {
    const session = sessions.value[sessionId];
    if (!session) return { matchedTables: 0 };
    const snap = getTestSheetSnapshot(snapshotId);
    if (!snap) return { matchedTables: 0 };

    let matchedTables = 0;
    for (const snapSec of snap.sections) {
      const target = session.sections.find((s) => {
        const sTable = (s.editability.tableMeta?.tableName ?? s.title).toLowerCase();
        return s.title.toLowerCase() === snapSec.title.toLowerCase() || sTable === snapSec.tableName.toLowerCase();
      });
      if (!target) continue;
      pushUndoSnapshot(target);
      const colMap = target.columns.map((col) => snapSec.columns.findIndex((c) => c.toLowerCase() === col.toLowerCase()));
      const remapRow = (row: CellValue[]): CellValue[] => colMap.map((idx) => (idx >= 0 ? (row[idx] ?? null) : null));
      target.workingRows = snapSec.workingRows.map(remapRow);
      target.newRows = snapSec.newRows.map(remapRow);
      target.dirtyRows = {};
      target.deletedRows = [];
      target.cellStyles = {};
      target.newRowStyles = {};
      reapplySectionSort(target);
      matchedTables += 1;
    }
    return { matchedTables };
  }

  // --- Feature 4: Bidirectional single-row Diff actions ---
  function mapDiffRecordToSectionRow(section: TestSheetSection, record: Record<string, CellValue>): CellValue[] {
    return section.columns.map((col) => {
      if (Object.prototype.hasOwnProperty.call(record, col)) return record[col] ?? null;
      const lower = col.toLowerCase();
      const matchedKey = Object.keys(record).find((k) => k.toLowerCase() === lower);
      return matchedKey ? (record[matchedKey] ?? null) : null;
    });
  }

  function buildSheetRowFromDiffRow(section: TestSheetSection, rowDiff: TestSheetDiffRow): CellValue[] {
    if (rowDiff.kind === "removed") {
      return mapDiffRecordToSectionRow(section, rowDiff.values);
    }
    const mergedRecord: Record<string, CellValue> = { ...rowDiff.values };
    for (const [colName, change] of Object.entries(rowDiff.changes)) {
      mergedRecord[colName] = change.oldValue;
    }
    return mapDiffRecordToSectionRow(section, mergedRecord);
  }

  function pullDiffRowFromDb(sessionId: string, sectionId: string, rowDiff: TestSheetDiffRow): boolean {
    const session = sessions.value[sessionId];
    const section = session?.sections.find((s) => s.id === sectionId);
    if (!session || !section || !section.editability.editable) return false;

    pushUndoSnapshot(section);
    const pkIndexes = [...getSectionPrimaryKeyColumnIndexes(section)];
    const findWorkingIdxByKey = (targetRow: CellValue[]): number => {
      if (pkIndexes.length === 0) return -1;
      return section.workingRows.findIndex((row, rIdx) => {
        const dirty = section.dirtyRows[rIdx];
        return pkIndexes.every((cIdx) => {
          const cur = dirty && Object.prototype.hasOwnProperty.call(dirty, cIdx) ? dirty[cIdx] : row[cIdx];
          return cellsEqual(cur, targetRow[cIdx]);
        });
      });
    };

    if (rowDiff.kind === "added") {
      section.workingRows.push(mapDiffRecordToSectionRow(section, rowDiff.values));
    } else if (rowDiff.kind === "modified") {
      const latestRow = mapDiffRecordToSectionRow(section, rowDiff.values);
      const idx = findWorkingIdxByKey(latestRow);
      if (idx >= 0) {
        section.workingRows[idx] = latestRow;
        delete section.dirtyRows[idx];
      } else {
        section.workingRows.push(latestRow);
      }
    } else if (rowDiff.kind === "removed") {
      const sheetRow = mapDiffRecordToSectionRow(section, rowDiff.values);
      const idx = findWorkingIdxByKey(sheetRow);
      if (idx >= 0) {
        section.workingRows.splice(idx, 1);
        delete section.dirtyRows[idx];
      }
    } else {
      return false;
    }

    reapplySectionSort(section);
    void diffSession(sessionId, sectionId);
    return true;
  }

  async function pushDiffRowToDb(sessionId: string, sectionId: string, rowDiff: TestSheetDiffRow): Promise<boolean> {
    const session = sessions.value[sessionId];
    const section = session?.sections.find((s) => s.id === sectionId);
    if (!session || !section || !section.editability.editable || !section.editability.tableMeta) return false;
    if (rowDiff.kind !== "modified" && rowDiff.kind !== "removed") return false;

    const sheetRow = buildSheetRowFromDiffRow(section, rowDiff);
    const connectionStore = useConnectionStore();
    const conn = connectionStore.getConfig(session.connectionId);
    const prepared = await api.prepareDataGridUpsertSteps(
      {
        databaseType: (conn?.db_type ?? session.databaseType) as DatabaseType | undefined,
        serverVersion: conn?.database_info?.productVersion,
        tableMeta: section.editability.tableMeta,
        columns: section.columns,
        sourceColumns: section.editability.sourceColumns,
        rows: section.workingRows,
        dirtyRows: [],
        deletedRows: [],
        newRows: [sheetRow],
        includeDatabaseName: false,
      },
      conn?.driver_profile,
      TEST_SHEET_BATCH_SIZE,
    );
    if (prepared.validationError) {
      throw new Error(prepared.validationError);
    }
    if (prepared.steps.length === 0) return false;
    await api.executeUpsertInTransaction(session.connectionId, session.database, prepared.steps, prepared.executionSchema ?? session.schema, session.catalog);
    await diffSession(sessionId, sectionId);
    return true;
  }

  // --- Feature 5: In-place Verify Source SQL ---
  async function verifySourceSql(sessionId: string) {
    const session = sessions.value[sessionId];
    if (!session) return;
    const queryStore = useQueryStore();
    const sql = (session.sourceSql || queryStore.tabs.find((t) => t.id === session.sourceTabId)?.sql || "").trim();
    if (!sql) return;

    const prevRowCount = session.verifyResult?.rows ? session.verifyResult.rows.length : undefined;
    session.verifyResult = {
      open: true,
      loading: true,
      columns: session.verifyResult?.columns ?? [],
      rows: session.verifyResult?.rows ?? [],
      prevRowCount,
      executionTimeMs: session.verifyResult?.executionTimeMs,
      ranAt: session.verifyResult?.ranAt,
    };

    try {
      const connectionStore = useConnectionStore();
      const settingsStore = useSettingsStore();
      const conn = connectionStore.getConfig(session.connectionId);
      const timeoutSecs = queryTimeoutSecsForConnection(conn, settingsStore.editorSettings.globalQueryTimeoutSecs);
      const maxRows = effectiveQueryResultMaxRows(settingsStore.editorSettings.queryResultMaxRowsEnabled, settingsStore.editorSettings.queryResultMaxRows);
      const res = await executeSingleStatement(session.connectionId, session.database, sql, session.schema, session.catalog, timeoutSecs, maxRows);
      const errorMsg = res.execution_error ? res.messages?.[0]?.message || "Query execution failed." : undefined;
      session.verifyResult = {
        open: true,
        loading: false,
        error: errorMsg,
        columns: res.columns ?? [],
        rows: (res.rows ?? []) as CellValue[][],
        prevRowCount,
        executionTimeMs: res.execution_time_ms,
        ranAt: Date.now(),
      };
    } catch (err) {
      session.verifyResult = {
        open: true,
        loading: false,
        error: formatError(err),
        columns: session.verifyResult?.columns ?? [],
        rows: session.verifyResult?.rows ?? [],
        prevRowCount,
        ranAt: Date.now(),
      };
    }
  }

  function closeVerifyResult(sessionId: string) {
    const session = sessions.value[sessionId];
    if (!session?.verifyResult) return;
    session.verifyResult.open = false;
  }

  // --- Feature 6: Smart Fill & Masking ---
  function applySmartFillToRange(sessionId: string, sectionId: string, range: TestSheetVisualRange, visibleColIndexes: readonly number[], mode: TestSheetSmartFillMode): number {
    const section = sessions.value[sessionId]?.sections.find((item) => item.id === sectionId);
    if (!section || !section.editability.editable) return 0;
    const norm = normalizeVisualRange(range);
    const maxDataRow = Math.min(norm.maxRow, section.workingRows.length + section.newRows.length - 1);
    if (maxDataRow < norm.minRow) return 0;

    pushUndoSnapshot(section);
    let updated = 0;
    for (let c = norm.minCol; c <= norm.maxCol; c += 1) {
      const colIndex = visibleColIndexes[c];
      if (colIndex === undefined) continue;
      const colComment = section.columnComments?.[colIndex];
      const typeStr = `${section.columnTypes[colIndex] ?? ""} ${section.columnTypeLabels?.[colIndex] ?? ""}`;
      const isNumericColumn = NUMERIC_PASTE_TYPE_RE.test(typeStr);
      for (let r = norm.minRow; r <= maxDataRow; r += 1) {
        const cur = readSectionVisualCell(section, r, colIndex);
        const next = generateSmartFillValue({
          mode,
          currentValue: cur,
          rowOffset: r - norm.minRow,
          columnComment: colComment,
          isNumericColumn,
        });
        if (next !== undefined && setVisualCellValue(section, r, colIndex, next)) {
          updated += 1;
        }
      }
    }
    return updated;
  }

  return {
    sessions,
    sourceTabToSessionId,
    sourceTabSessionIds,
    activeSelection,
    getSession,
    getSessionForSourceTab,
    getSessionsForSourceTab,
    getTotalDirtyCountForSourceTab,
    setActiveSelection,
    clearActiveSelection,
    getSelectionForSection,
    sectionVisibleColIndexes,
    toggleSectionColumnVisibility,
    applySectionColumnPreset,
    canUndo,
    canRedo,
    undoSection,
    redoSection,
    setViewMode,
    toggleSectionCollapsed,
    setAllSectionsCollapsed,
    setSectionHeight,
    reorderSections,
    assignSectionToLayoutSlot,
    resetSectionLayout,
    setColumnWidth,
    setSectionCustomKeyColumns,
    sortSectionColumn,
    setCellValue,
    applyTimelineTimestampEdits,
    addNewRow,
    updateNewRowCell,
    removeNewRow,
    toggleDeleteRow,
    deleteRowsInVisualRange,
    revertSectionChanges,
    pasteMatrix,
    clearRangeValues,
    fillDownRange,
    adjustDatesInRange,
    fillRangeFromSource,
    applyStyleToRange,
    toggleStyleFlagOnRange,
    clearFormattingInRange,
    exportFromQueryTab,
    cancelExport,
    setLinkedAnchor,
    clearLinkedAnchor,
    toggleLinkFilterOnly,
    cascadeCloneRow,
    saveScenarioSnapshot,
    loadScenarioSnapshot,
    pullDiffRowFromDb,
    pushDiffRowToDb,
    verifySourceSql,
    closeVerifyResult,
    applySmartFillToRange,
    rebalanceSectionHeights,
    loadSectionPage,
    setSessionPageSize,
    toggleSalesforceQueryAll,
    diffSession,
    refreshBaseline,
    commitImport,
    exportSessionToExcelCom,
    importFromExcelCom,
    closeSession,
  };
});
