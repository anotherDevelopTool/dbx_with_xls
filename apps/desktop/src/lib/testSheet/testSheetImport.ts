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

    const dirtyEntries: Array<[number, Array<[number, CellValue]>]> = Object.entries(section.dirtyRows).map(([rowKey, cols]) => [Number(rowKey), Object.entries(cols).map(([colKey, value]) => [Number(colKey), value] as [number, CellValue])]);

    const { resolvedNewRows, generatedPkEdits, generatedCount } = resolveNewRowsWithAutoPrimaryKeys(section);

    const stmtOptions: DataGridSaveStatementOptions = {
      databaseType: (connection?.db_type ?? session.databaseType) as DatabaseType | undefined,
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
    if (prepared.validationError) {
      hasValidationError = true;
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
      validationError: prepared.validationError,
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
    return { affectedRows: result?.affected_rows ?? 0 };
  } finally {
    unlisten?.();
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
