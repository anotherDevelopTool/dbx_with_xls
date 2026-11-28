import * as api from "@/lib/backend/api";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { DataGridSaveStatementOptions } from "@/lib/dataGrid/dataGridSql";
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

export function sessionTotalChangeCount(session: TestSheetSession): number {
  return session.sections.reduce((acc, sec) => acc + sectionChangeCounts(sec).total, 0);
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

    const stmtOptions: DataGridSaveStatementOptions = {
      databaseType: (connection?.db_type ?? session.databaseType) as DatabaseType | undefined,
      serverVersion: connection?.database_info?.productVersion,
      tableMeta,
      columns: section.columns,
      sourceColumns: section.editability.sourceColumns,
      rows: section.workingRows,
      dirtyRows: dirtyEntries,
      deletedRows: [...section.deletedRows],
      newRows: section.newRows,
      includeDatabaseName: options.includeDatabaseName ?? false,
    };

    const prepared = await api.prepareDataGridSave(stmtOptions, connection?.driver_profile);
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
export async function executeTestSheetImportPlan(session: TestSheetSession, plan: TestSheetImportPlan): Promise<{ affectedRows: number }> {
  if (plan.hasValidationError) {
    const firstError = plan.sections.find((sec) => sec.validationError)?.validationError;
    throw new Error(firstError ?? "Import validation failed.");
  }

  for (const sectionPlan of plan.sections) {
    for (const guard of sectionPlan.keylessGuards) {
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

  const result = await api.executeInTransaction(session.connectionId, session.database, allStatements, executionSchema, session.catalog, allBoundStatements);

  return { affectedRows: result?.affected_rows ?? 0 };
}
