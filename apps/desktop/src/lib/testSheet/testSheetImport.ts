import * as api from "@/lib/backend/api";
import type { TransactionExecutionProgress } from "@/lib/backend/tauri";
import type { CellValue } from "@/lib/dataGrid/cellValue";

export const TEST_SHEET_BATCH_SIZE = 200;

export interface TestSheetCommitExecutionOptions {
  executionId?: string;
  onProgress?: (progress: TransactionExecutionProgress) => void;
  signal?: { cancelled: boolean };
}
import type { DataGridSaveStatementOptions } from "@/lib/dataGrid/dataGridSql";
import { resolveFullSyncRowsWithAutoPrimaryKeys, resolveNewRowsWithAutoPrimaryKeys } from "@/lib/testSheet/testSheetPkGenerator";
import { isSalesforceDatabaseType, isSalesforceDeleteDmlStatement, isSalesforceTempRef, isValidSalesforceId, substituteTempRefsInDmlStatement, topologicalOrderSalesforceSections, validateSalesforceRequiredInsertFields } from "@/lib/testSheet/testSheetSalesforce";
import type { ConnectionConfig, DatabaseType } from "@/types/database";
import type { TestSheetImportPlan, TestSheetImportSectionPlan, TestSheetSection, TestSheetSectionChangeCounts, TestSheetSession } from "@/types/testSheet";

export function sectionChangeCounts(section: TestSheetSection): TestSheetSectionChangeCounts {
  const updates = Object.keys(section.dirtyRows).length;
  const inserts = section.newRows.length;
  const deletes = section.deletedRows.length;
  return {
    updates,
    inserts,
    deletes,
    total: updates + inserts + deletes,
  };
}

export function sectionFullSyncRowCount(section: TestSheetSection): { activeRows: number; deletes: number; total: number } {
  const activeRows = Math.max(0, section.workingRows.length - section.deletedRows.length) + section.newRows.length;
  return {
    activeRows,
    deletes: 0,
    total: activeRows,
  };
}

export function sessionTotalChangeCount(session: TestSheetSession): number {
  return session.sections.reduce((acc, sec) => acc + sectionChangeCounts(sec).total, 0);
}

export function sessionTotalFullSyncCount(session: TestSheetSession): number {
  return session.sections.reduce((acc, sec) => {
    if (!sec.editability.editable || !sec.editability.tableMeta) return acc;
    return acc + sectionFullSyncRowCount(sec).total;
  }, 0);
}

/**
 * Generates SQL statements for every dirty section in the user-chosen submission
 * order by delegating dialect quoting, PK/rowid matching, and validation to
 * `api.prepareDataGridSave`.
 */
export async function buildTestSheetImportPlan(session: TestSheetSession, orderedSectionIds: string[], connection: ConnectionConfig | undefined, options: { includeDatabaseName?: boolean } = {}): Promise<TestSheetImportPlan> {
  const byId = new Map(session.sections.map((section) => [section.id, section]));
  const plans: TestSheetImportSectionPlan[] = [];
  let totalStatements = 0;
  let hasValidationError = false;

  for (const sectionId of orderedSectionIds) {
    const section = byId.get(sectionId);
    if (!section) continue;
    const counts = sectionChangeCounts(section);
    if (counts.total === 0) continue;

    const tableMeta = section.editability.tableMeta;
    if (!section.editability.editable || !tableMeta) {
      hasValidationError = true;
      plans.push({
        sectionId: section.id,
        title: section.title,
        tableName: tableMeta?.tableName ?? section.title,
        schema: tableMeta?.schema,
        counts,
        statements: [],
        rollbackStatements: [],
        keylessGuards: [],
        validationError: section.editability.reason ?? "This result set is read-only.",
      });
      continue;
    }

    const dbType = (connection?.db_type ?? session.databaseType) as DatabaseType | undefined;
    const isSalesforce = isSalesforceDatabaseType(dbType);
    const dirtyEntries: Array<[number, Array<[number, CellValue]>]> = Object.entries(section.dirtyRows).map(([rowKey, cols]) => [Number(rowKey), Object.entries(cols).map(([colKey, value]) => [Number(colKey), value] as [number, CellValue])]);

    // Never auto-generate client-side primary keys for Salesforce `Id` (server-generated 18-char Id).
    const { resolvedNewRows, generatedPkEdits, generatedCount } = isSalesforce ? { resolvedNewRows: section.newRows.map((r) => [...r]), generatedPkEdits: {}, generatedCount: 0 } : resolveNewRowsWithAutoPrimaryKeys(section);

    const stmtOptions: DataGridSaveStatementOptions = {
      databaseType: dbType,
      serverVersion: connection?.database_info?.productVersion,
      tableMeta,
      columns: section.columns,
      sourceColumns: section.editability.sourceColumns,
      rows: section.workingRows,
      dirtyRows: dirtyEntries,
      deletedRows: [...section.deletedRows],
      newRows: resolvedNewRows,
      includeDatabaseName: options.includeDatabaseName ?? false,
    };

    const prepared = await api.prepareDataGridSave(stmtOptions, connection?.driver_profile, TEST_SHEET_BATCH_SIZE);
    let validationError = prepared.validationError;
    if (isSalesforce && !validationError && resolvedNewRows.length > 0) {
      const reqCheck = validateSalesforceRequiredInsertFields(section, resolvedNewRows);
      if (reqCheck.message) {
        validationError = reqCheck.message;
      }
    }
    if (validationError) {
      hasValidationError = true;
    }

    // Track Salesforce insert statement positions so server-generated Ids backfill into newRows
    // and resolve any `@tmp:` placeholders referenced by child sections.
    let salesforceInsertTargets: TestSheetImportSectionPlan["salesforceInsertTargets"];
    if (isSalesforce && resolvedNewRows.length > 0) {
      const idColIndex = section.columns.findIndex((c) => c.toLowerCase() === "id");
      if (idColIndex >= 0) {
        const targets: NonNullable<TestSheetImportSectionPlan["salesforceInsertTargets"]> = [];
        let newRowCursor = 0;
        prepared.statements.forEach((stmt, localStmtIndex) => {
          if (stmt.includes('"op":"insert"')) {
            if (newRowCursor < resolvedNewRows.length) {
              const rawId = resolvedNewRows[newRowCursor]?.[idColIndex];
              const tempRef = isSalesforceTempRef(rawId) ? rawId.trim() : undefined;
              targets.push({ localStmtIndex, rowKind: "new", rowIndex: newRowCursor, idColIndex, tempRef });
              newRowCursor += 1;
            }
          }
        });
        if (targets.length > 0) salesforceInsertTargets = targets;
      }
    }

    totalStatements += prepared.statements.length;
    plans.push({
      sectionId: section.id,
      title: section.title,
      tableName: tableMeta.tableName,
      schema: tableMeta.schema,
      counts,
      statements: prepared.statements,
      rollbackStatements: prepared.rollbackStatements,
      keylessGuards: prepared.keylessGuards ?? [],
      boundStatements: prepared.boundStatements,
      executionSchema: prepared.executionSchema,
      generatedPkEdits: generatedCount > 0 ? generatedPkEdits : undefined,
      salesforceInsertTargets,
      validationError,
    });
  }

  return {
    sections: plans,
    totalStatements,
    hasValidationError,
  };
}

/**
 * Verifies any keyless-row safety guards and executes all prepared statements
 * across all tables inside a single database transaction.
 */
export async function executeTestSheetImportPlan(session: TestSheetSession, plan: TestSheetImportPlan, options?: TestSheetCommitExecutionOptions): Promise<{ affectedRows: number }> {
  if (plan.hasValidationError) {
    const firstError = plan.sections.find((sec) => sec.validationError)?.validationError;
    throw new Error(firstError ?? "Import validation failed.");
  }

  for (const sectionPlan of plan.sections) {
    for (const guard of sectionPlan.keylessGuards) {
      if (options?.signal?.cancelled) {
        throw new Error("Transaction cancelled by user.");
      }
      const checkResult = await api.executeQuery(session.connectionId, session.database, guard.sql, sectionPlan.executionSchema ?? session.schema);
      const count = Number(checkResult?.rows?.[0]?.[0]);
      if (!Number.isFinite(count)) {
        throw new Error(`Keyless safety guard verification failed for ${sectionPlan.title}.`);
      }
      if (count > guard.maxMatchedRows) {
        throw new Error(guard.message);
      }
      if (count < (guard.minMatchedRows ?? 0)) {
        throw new Error(guard.minMessage ?? guard.message);
      }
    }
  }

  const allStatements = plan.sections.flatMap((sec) => sec.statements);
  if (allStatements.length === 0) {
    return { affectedRows: 0 };
  }

  const allBoundStatements = plan.sections.some((sec) => sec.boundStatements?.length) ? plan.sections.flatMap((sec) => sec.boundStatements ?? sec.statements.map((sql) => ({ previewSql: sql, sql, blobParameters: [] }))) : undefined;

  const executionSchemas = new Set(plan.sections.map((sec) => sec.executionSchema).filter((s): s is string => Boolean(s)));
  const executionSchema = executionSchemas.size === 1 ? [...executionSchemas][0] : session.schema;

  if (options?.signal?.cancelled) {
    throw new Error("Transaction cancelled by user.");
  }

  const unlisten = options?.executionId && options?.onProgress ? await api.onTxProgress(options.executionId, options.onProgress) : undefined;
  try {
    const result = options?.executionId
      ? await api.executeInTransaction(session.connectionId, session.database, allStatements, executionSchema, session.catalog, allBoundStatements, options.executionId)
      : await api.executeInTransaction(session.connectionId, session.database, allStatements, executionSchema, session.catalog, allBoundStatements);
    applySalesforceCreatedIdsToPlan(plan, result?.rows);
    return { affectedRows: result?.affected_rows ?? 0 };
  } finally {
    unlisten?.();
  }
}

/**
 * Maps `[statement_index, "insert", object, new_id]` rows returned by
 * Salesforce SObject Collections batch DML back onto `generatedPkEdits` /
 * `generatedWorkingPkEdits` so `commitImport` backfills and highlights the
 * server-generated 18-char `Id` cells in the grid.
 */
function applySalesforceCreatedIdsToPlan(plan: TestSheetImportPlan, resultRows?: CellValue[][]): void {
  if (!resultRows || resultRows.length === 0) return;
  const createdByGlobalStmt = new Map<number, string>();
  for (const row of resultRows) {
    const stmtIdx = Number(row[0]);
    const op = String(row[1] ?? "");
    const newId = String(row[3] ?? "");
    if (Number.isFinite(stmtIdx) && op === "insert" && newId) {
      createdByGlobalStmt.set(stmtIdx, newId);
    }
  }
  if (createdByGlobalStmt.size === 0) return;

  let offset = 0;
  for (const secPlan of plan.sections) {
    if (secPlan.salesforceInsertTargets?.length) {
      for (const target of secPlan.salesforceInsertTargets) {
        const newId = createdByGlobalStmt.get(offset + target.localStmtIndex);
        if (!newId) continue;
        if (target.rowKind === "existing") {
          if (!secPlan.generatedWorkingPkEdits) secPlan.generatedWorkingPkEdits = {};
          if (!secPlan.generatedWorkingPkEdits[target.rowIndex]) secPlan.generatedWorkingPkEdits[target.rowIndex] = {};
          secPlan.generatedWorkingPkEdits[target.rowIndex]![target.idColIndex] = newId;
        } else {
          if (!secPlan.generatedPkEdits) secPlan.generatedPkEdits = {};
          if (!secPlan.generatedPkEdits[target.rowIndex]) secPlan.generatedPkEdits[target.rowIndex] = {};
          secPlan.generatedPkEdits[target.rowIndex]![target.idColIndex] = newId;
        }
      }
    }
    offset += secPlan.statements.length;
  }
}

/**
 * Builds a single-transaction plan that writes every active row on screen back
 * to the database (UPDATE first by PK; if not matched or updatable, INSERT).
 */
export async function buildTestSheetFullSyncPlan(session: TestSheetSession, orderedSectionIds: string[], connection: ConnectionConfig | undefined, options: { includeDatabaseName?: boolean } = {}): Promise<TestSheetImportPlan> {
  const byId = new Map(session.sections.map((section) => [section.id, section]));
  const plans: TestSheetImportSectionPlan[] = [];
  let totalStatements = 0;
  let hasValidationError = false;

  for (const sectionId of orderedSectionIds) {
    const section = byId.get(sectionId);
    if (!section) continue;
    const syncCounts = sectionFullSyncRowCount(section);
    if (syncCounts.total === 0) continue;

    const counts: TestSheetSectionChangeCounts = {
      updates: Math.max(0, section.workingRows.length - section.deletedRows.length),
      inserts: section.newRows.length,
      deletes: 0,
      total: syncCounts.total,
    };

    const tableMeta = section.editability.tableMeta;
    if (!section.editability.editable || !tableMeta) {
      hasValidationError = true;
      plans.push({
        sectionId: section.id,
        title: section.title,
        tableName: tableMeta?.tableName ?? section.title,
        schema: tableMeta?.schema,
        counts,
        statements: [],
        rollbackStatements: [],
        keylessGuards: [],
        validationError: section.editability.reason ?? "This result set is read-only.",
      });
      continue;
    }

    const deletedSet = new Set(section.deletedRows);
    const activeScreenRows: CellValue[][] = [];
    const workingRowSourceIndexes: number[] = [];
    for (let rowIdx = 0; rowIdx < section.workingRows.length; rowIdx += 1) {
      if (deletedSet.has(rowIdx)) continue;
      const merged = [...(section.workingRows[rowIdx] ?? [])];
      const dirty = section.dirtyRows[rowIdx];
      if (dirty) {
        for (const [colKey, val] of Object.entries(dirty)) {
          merged[Number(colKey)] = val;
        }
      }
      workingRowSourceIndexes.push(rowIdx);
      activeScreenRows.push(merged);
    }

    for (const row of section.newRows) {
      activeScreenRows.push([...row]);
    }

    const dbType = (connection?.db_type ?? session.databaseType) as DatabaseType | undefined;
    if (isSalesforceDatabaseType(dbType)) {
      // Salesforce Full Sync (pure Upsert, zero DELETEs, zero client-side Id generation):
      // - Rows with a non-empty Id -> SObject Collections PATCH (update)
      // - Rows with an empty Id    -> SObject Collections POST (insert + server Id backfill)
      const idColIndex = section.columns.findIndex((c) => c.toLowerCase() === "id");
      const updateRows: CellValue[][] = [];
      const updateDirtyEntries: Array<[number, Array<[number, CellValue]>]> = [];
      const insertRows: CellValue[][] = [];
      const insertTargetMeta: Array<{ rowKind: "existing" | "new"; rowIndex: number }> = [];

      const workingActiveCount = workingRowSourceIndexes.length;
      for (let i = 0; i < activeScreenRows.length; i += 1) {
        const row = activeScreenRows[i]!;
        const rowKind: "existing" | "new" = i < workingActiveCount ? "existing" : "new";
        const rowIndex = rowKind === "existing" ? workingRowSourceIndexes[i]! : i - workingActiveCount;
        const rawId = idColIndex >= 0 ? row[idColIndex] : null;
        // Only treat valid 15/18-char Salesforce Ids as Updates; empty or `@tmp:` values are Inserts.
        const hasRealId = isValidSalesforceId(rawId) && !isSalesforceTempRef(rawId);
        if (hasRealId) {
          const localIdx = updateRows.length;
          updateRows.push(row);
          const colChanges: Array<[number, CellValue]> = [];
          for (let colIdx = 0; colIdx < section.columns.length; colIdx += 1) {
            if (colIdx === idColIndex) continue;
            colChanges.push([colIdx, row[colIdx] ?? null]);
          }
          updateDirtyEntries.push([localIdx, colChanges]);
        } else {
          insertRows.push(row);
          insertTargetMeta.push({ rowKind, rowIndex });
        }
      }

      const prepared = await api.prepareDataGridSave(
        {
          databaseType: dbType,
          serverVersion: connection?.database_info?.productVersion,
          tableMeta,
          columns: section.columns,
          sourceColumns: section.editability.sourceColumns,
          rows: updateRows,
          dirtyRows: updateDirtyEntries,
          deletedRows: [],
          newRows: insertRows,
          includeDatabaseName: options.includeDatabaseName ?? false,
        },
        connection?.driver_profile,
        TEST_SHEET_BATCH_SIZE,
      );
      let validationError = prepared.validationError;
      if (!validationError && insertRows.length > 0) {
        const reqCheck = validateSalesforceRequiredInsertFields(section, insertRows);
        if (reqCheck.message) {
          validationError = reqCheck.message;
        }
      }
      if (validationError) {
        hasValidationError = true;
      }

      const salesforceInsertTargets: NonNullable<TestSheetImportSectionPlan["salesforceInsertTargets"]> = [];
      if (idColIndex >= 0 && insertTargetMeta.length > 0) {
        let insertCursor = 0;
        prepared.statements.forEach((stmt, localStmtIndex) => {
          if (stmt.includes('"op":"insert"') && insertCursor < insertTargetMeta.length) {
            const meta = insertTargetMeta[insertCursor]!;
            const rawId = insertRows[insertCursor]?.[idColIndex];
            const tempRef = isSalesforceTempRef(rawId) ? rawId.trim() : undefined;
            salesforceInsertTargets.push({
              localStmtIndex,
              rowKind: meta.rowKind,
              rowIndex: meta.rowIndex,
              idColIndex,
              tempRef,
            });
            insertCursor += 1;
          }
        });
      }

      totalStatements += prepared.statements.length;
      plans.push({
        sectionId: section.id,
        title: section.title,
        tableName: tableMeta.tableName,
        schema: tableMeta.schema,
        counts: {
          updates: updateRows.length,
          inserts: insertRows.length,
          deletes: 0,
          total: updateRows.length + insertRows.length,
        },
        statements: prepared.statements,
        rollbackStatements: [],
        keylessGuards: [],
        executionSchema: prepared.executionSchema,
        salesforceInsertTargets: salesforceInsertTargets.length > 0 ? salesforceInsertTargets : undefined,
        validationError,
      });
      continue;
    }

    const { resolvedRows, generatedNewPkEdits, generatedWorkingPkEdits } = resolveFullSyncRowsWithAutoPrimaryKeys(section, activeScreenRows, workingRowSourceIndexes);

    // Pure Upsert: never emit any DELETE statements during Full Sync.
    const prepared = await api.prepareDataGridUpsertSteps(
      {
        databaseType: (connection?.db_type ?? session.databaseType) as DatabaseType | undefined,
        serverVersion: connection?.database_info?.productVersion,
        tableMeta,
        columns: section.columns,
        sourceColumns: section.editability.sourceColumns,
        rows: section.workingRows,
        dirtyRows: [],
        deletedRows: [],
        newRows: resolvedRows,
        includeDatabaseName: options.includeDatabaseName ?? false,
      },
      connection?.driver_profile,
      TEST_SHEET_BATCH_SIZE,
    );

    if (prepared.validationError) {
      hasValidationError = true;
    }

    const previewStatements = prepared.steps
      .map((step) => {
        if (step.primarySql && step.fallbackInsertSql) {
          return `${step.primarySql};\n  -- fallback INSERT if not matched:\n  ${step.fallbackInsertSql}`;
        }
        if (step.primarySql) return step.primarySql;
        if (step.existsSql && step.fallbackInsertSql) {
          return `-- INSERT if not exists (${step.existsSql}):\n${step.fallbackInsertSql}`;
        }
        return step.fallbackInsertSql ?? "";
      })
      .filter(Boolean);

    totalStatements += prepared.steps.length;
    plans.push({
      sectionId: section.id,
      title: section.title,
      tableName: tableMeta.tableName,
      schema: tableMeta.schema,
      counts,
      statements: previewStatements,
      rollbackStatements: [],
      keylessGuards: [],
      upsertSteps: prepared.steps,
      executionSchema: prepared.executionSchema,
      generatedPkEdits: Object.keys(generatedNewPkEdits).length > 0 ? generatedNewPkEdits : undefined,
      generatedWorkingPkEdits: Object.keys(generatedWorkingPkEdits).length > 0 ? generatedWorkingPkEdits : undefined,
      validationError: prepared.validationError,
    });
  }

  return {
    mode: "full-sync",
    sections: plans,
    totalStatements,
    hasValidationError,
  };
}

/**
 * Executes all full-sync upsert steps across every section inside ONE single
 * backend database transaction.
 */
export async function executeTestSheetFullSyncPlan(session: TestSheetSession, plan: TestSheetImportPlan, options?: TestSheetCommitExecutionOptions): Promise<{ affectedRows: number }> {
  if (plan.hasValidationError) {
    const firstError = plan.sections.find((sec) => sec.validationError)?.validationError;
    throw new Error(firstError ?? "Full sync validation failed.");
  }

  // Salesforce Full Sync uses `DBX SALESFORCE DML` statements executed via
  // SObject Collections (200 records/call) in `executeInTransaction`.
  if (isSalesforceDatabaseType(session.databaseType)) {
    return executeTestSheetImportPlan(session, plan, options);
  }

  const allSteps = plan.sections.flatMap((sec) => sec.upsertSteps ?? []);
  if (allSteps.length === 0) {
    return { affectedRows: 0 };
  }

  const executionSchemas = new Set(plan.sections.map((sec) => sec.executionSchema).filter((s): s is string => Boolean(s)));
  const executionSchema = executionSchemas.size === 1 ? [...executionSchemas][0] : session.schema;

  if (options?.signal?.cancelled) {
    throw new Error("Transaction cancelled by user.");
  }

  const unlisten = options?.executionId && options?.onProgress ? await api.onTxProgress(options.executionId, options.onProgress) : undefined;
  try {
    const result = options?.executionId
      ? await api.executeUpsertInTransaction(session.connectionId, session.database, allSteps, executionSchema, session.catalog, options.executionId)
      : await api.executeUpsertInTransaction(session.connectionId, session.database, allSteps, executionSchema, session.catalog);
    return { affectedRows: result?.affected_rows ?? 0 };
  } finally {
    unlisten?.();
  }
}

export interface SalesforceStagedCommitCallbacks {
  /** Called immediately after a section's Insert/Update stage succeeds so partial progress is preserved. */
  onStageCommitted: (sectionPlan: TestSheetImportSectionPlan, resolvedTempRefs: ReadonlyMap<string, string>) => void;
  /** Called after reverse-topological Deletes succeed for a section. */
  onDeletesCommitted?: (sectionPlan: TestSheetImportSectionPlan) => void;
}

/**
 * Executes a Salesforce multi-section plan in topological order:
 * 1. Parent Inserts/Updates run FIRST (`Account` -> `Opportunity` -> `MemberManagement__c`).
 * 2. After each stage, returned 18-char Salesforce `Id`s are mapped from `@tmp:...`
 *    and substituted into downstream child DML statements before executing the next stage.
 * 3. Deletes run in REVERSE topological order (`MemberManagement__c` -> `Opportunity` -> `Account`).
 * 4. Calls `onStageCommitted` after every successful stage so partial failures never
 *    lose already-committed `Id`s or cause duplicate inserts on retry.
 */
export async function executeSalesforceStagedImportPlan(session: TestSheetSession, plan: TestSheetImportPlan, callbacks: SalesforceStagedCommitCallbacks, options?: TestSheetCommitExecutionOptions): Promise<{ affectedRows: number; resolvedTempRefs: Map<string, string> }> {
  if (plan.hasValidationError) {
    const firstError = plan.sections.find((sec) => sec.validationError)?.validationError;
    throw new Error(firstError ?? "Salesforce import validation failed.");
  }

  const sectionById = new Map(session.sections.map((s) => [s.id, s]));
  const planById = new Map(plan.sections.map((p) => [p.sectionId, p]));
  const orderedSections = topologicalOrderSalesforceSections(plan.sections.map((p) => sectionById.get(p.sectionId)).filter((s): s is TestSheetSection => Boolean(s)));
  const orderedPlans = orderedSections.map((s) => planById.get(s.id)).filter((p): p is TestSheetImportSectionPlan => Boolean(p));

  const tempRefToRealId = new Map<string, string>();
  let totalAffected = 0;

  // Stage 1..N: Inserts & Updates in parent-first topological order.
  for (const secPlan of orderedPlans) {
    if (options?.signal?.cancelled) {
      throw new Error("Transaction cancelled by user.");
    }
    const upsertStmts: Array<{ origIdx: number; sql: string }> = [];
    secPlan.statements.forEach((stmt, idx) => {
      if (!isSalesforceDeleteDmlStatement(stmt)) {
        upsertStmts.push({
          origIdx: idx,
          sql: substituteTempRefsInDmlStatement(stmt, tempRefToRealId),
        });
      }
    });
    if (upsertStmts.length === 0) continue;

    const sqlList = upsertStmts.map((item) => item.sql);
    const unlisten = options?.executionId && options?.onProgress ? await api.onTxProgress(options.executionId, options.onProgress) : undefined;
    let result;
    try {
      result = options?.executionId
        ? await api.executeInTransaction(session.connectionId, session.database, sqlList, secPlan.executionSchema ?? session.schema, session.catalog, undefined, options.executionId)
        : await api.executeInTransaction(session.connectionId, session.database, sqlList, secPlan.executionSchema ?? session.schema, session.catalog);
    } finally {
      unlisten?.();
    }

    totalAffected += result?.affected_rows ?? 0;

    // Map returned 18-char Salesforce Ids back onto this stage's targets and `@tmp:` refs.
    const createdByLocalIdx = new Map<number, string>();
    for (const row of result?.rows ?? []) {
      const compactIdx = Number(row[0]);
      const op = String(row[1] ?? "");
      const newId = String(row[3] ?? "");
      if (Number.isFinite(compactIdx) && op === "insert" && newId) {
        const origIdx = upsertStmts[compactIdx]?.origIdx;
        if (origIdx !== undefined) {
          createdByLocalIdx.set(origIdx, newId);
        }
      }
    }

    if (secPlan.salesforceInsertTargets?.length) {
      for (const target of secPlan.salesforceInsertTargets) {
        const newId = createdByLocalIdx.get(target.localStmtIndex);
        if (!newId) continue;
        if (target.tempRef) {
          tempRefToRealId.set(target.tempRef, newId);
        }
        if (target.rowKind === "existing") {
          if (!secPlan.generatedWorkingPkEdits) secPlan.generatedWorkingPkEdits = {};
          if (!secPlan.generatedWorkingPkEdits[target.rowIndex]) secPlan.generatedWorkingPkEdits[target.rowIndex] = {};
          secPlan.generatedWorkingPkEdits[target.rowIndex]![target.idColIndex] = newId;
        } else {
          if (!secPlan.generatedPkEdits) secPlan.generatedPkEdits = {};
          if (!secPlan.generatedPkEdits[target.rowIndex]) secPlan.generatedPkEdits[target.rowIndex] = {};
          secPlan.generatedPkEdits[target.rowIndex]![target.idColIndex] = newId;
        }
      }
    }

    callbacks.onStageCommitted(secPlan, tempRefToRealId);
  }

  // Stage N+1..M: Deletes in child-first reverse topological order (skip in Full Sync mode).
  if (plan.mode !== "full-sync") {
    const deleteOrder = [...orderedPlans].reverse();
    for (const secPlan of deleteOrder) {
      if (options?.signal?.cancelled) {
        throw new Error("Transaction cancelled by user.");
      }
      const deleteStmts = secPlan.statements.filter((stmt) => isSalesforceDeleteDmlStatement(stmt)).map((stmt) => substituteTempRefsInDmlStatement(stmt, tempRefToRealId));
      if (deleteStmts.length === 0) continue;

      const unlisten = options?.executionId && options?.onProgress ? await api.onTxProgress(options.executionId, options.onProgress) : undefined;
      let result;
      try {
        result = options?.executionId
          ? await api.executeInTransaction(session.connectionId, session.database, deleteStmts, secPlan.executionSchema ?? session.schema, session.catalog, undefined, options.executionId)
          : await api.executeInTransaction(session.connectionId, session.database, deleteStmts, secPlan.executionSchema ?? session.schema, session.catalog);
      } finally {
        unlisten?.();
      }
      totalAffected += result?.affected_rows ?? 0;
      callbacks.onDeletesCommitted?.(secPlan);
    }
  }

  return { affectedRows: totalAffected, resolvedTempRefs: tempRefToRealId };
}
