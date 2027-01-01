import type { CellValue } from "@/lib/dataGrid/cellValue";
import { resolveNewRowsWithAutoPrimaryKeys } from "@/lib/testSheet/testSheetPkGenerator";
import { getSectionPrimaryKeyColumnIndexes } from "@/lib/testSheet/testSheetSelection";
import { collectExistingSalesforceTempRefs, isSalesforceDatabaseType, nextSalesforceTempRef, parseSalesforceColumnExtra } from "@/lib/testSheet/testSheetSalesforce";
import type { TestSheetSection, TestSheetSession } from "@/types/testSheet";

export interface TestSheetTableRelation {
  leftSectionId: string;
  leftColIndex: number;
  leftColName: string;
  rightSectionId: string;
  rightColIndex: number;
  rightColName: string;
  source: "sql-join" | "pk-column";
}

export interface TestSheetLinkedAnchor {
  sectionId: string;
  rowKind: "existing" | "new";
  rowIndex: number;
}

export interface SectionLinkedRows {
  existing: Set<number>;
  newRows: Set<number>;
}

export interface CascadeCloneSectionAddition {
  sectionId: string;
  rows: CellValue[][];
}

export interface CascadeClonePlan {
  additions: CascadeCloneSectionAddition[];
  totalClonedRows: number;
  clonedTableCount: number;
}

function normalizeIdent(raw: string): string {
  return raw
    .replace(/^[`"'[\]]+|[`"'[\]]+$/g, "")
    .trim()
    .toLowerCase();
}

function sectionTableName(section: Pick<TestSheetSection, "title" | "editability">): string {
  const metaName = section.editability.tableMeta?.tableName;
  if (metaName) return normalizeIdent(metaName);
  const title = section.title.replace(/\s*\(.*\)$/, "");
  const dot = title.lastIndexOf(".");
  return normalizeIdent(dot >= 0 ? title.slice(dot + 1) : title);
}

function findColumnIndex(section: Pick<TestSheetSection, "columns" | "editability">, colName: string): number {
  const target = normalizeIdent(colName);
  if (!target) return -1;
  const sourceCols = section.editability.sourceColumns;
  if (sourceCols) {
    const idx = sourceCols.findIndex((c) => c && normalizeIdent(c) === target);
    if (idx >= 0) return idx;
  }
  return section.columns.findIndex((c) => normalizeIdent(c) === target);
}

function effectiveRow(section: TestSheetSection, kind: "existing" | "new", rowIndex: number): CellValue[] | undefined {
  if (kind === "new") return section.newRows[rowIndex];
  const base = section.workingRows[rowIndex];
  if (!base) return undefined;
  const dirty = section.dirtyRows[rowIndex];
  if (!dirty) return base;
  const merged = [...base];
  for (const [colKey, val] of Object.entries(dirty)) {
    merged[Number(colKey)] = val;
  }
  return merged;
}

function isNonEmptyKeyValue(val: CellValue | undefined): boolean {
  if (val === null || val === undefined) return false;
  return !(typeof val === "string" && val.trim() === "");
}

function keyStr(val: CellValue | undefined): string {
  return val === null || val === undefined ? "" : String(val).trim();
}

/**
 * Infers column-level relations across Test Sheet sections from:
 * 1) `FROM/JOIN ... ON a.col = b.col` clauses in `sourceSql`
 * 2) Matching primary-key column names across sections (e.g., `orders.ORDER_ID` <-> `order_send_drivers.ORDER_ID`)
 */
export function inferTestSheetRelations(sections: readonly TestSheetSection[], sourceSql?: string): TestSheetTableRelation[] {
  if (sections.length < 2) return [];
  const relations: TestSheetTableRelation[] = [];
  const seen = new Set<string>();
  const explicitPairs = new Set<string>();
  const pairKey = (idA: string, idB: string) => (idA < idB ? `${idA}|${idB}` : `${idB}|${idA}`);

  const addRelation = (leftSec: TestSheetSection, leftCol: number, rightSec: TestSheetSection, rightCol: number, source: "sql-join" | "pk-column", isExplicit = false) => {
    if (leftSec.id === rightSec.id || leftCol < 0 || rightCol < 0) return;
    const [aSec, aCol, bSec, bCol] = leftSec.id < rightSec.id ? [leftSec, leftCol, rightSec, rightCol] : [rightSec, rightCol, leftSec, leftCol];
    const sig = `${aSec.id}:${aCol}|${bSec.id}:${bCol}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    if (isExplicit) {
      explicitPairs.add(pairKey(aSec.id, bSec.id));
    }
    relations.push({
      leftSectionId: aSec.id,
      leftColIndex: aCol,
      leftColName: aSec.columns[aCol] ?? "",
      rightSectionId: bSec.id,
      rightColIndex: bCol,
      rightColName: bSec.columns[bCol] ?? "",
      source,
    });
  };

  // Exclude auto-split subquery child sections from table-name lookup so FK references
  // never accidentally point to a subquery child instead of the real parent sObject section.
  const sectionByTable = new Map<string, TestSheetSection>();
  for (const sec of sections) {
    if (sec.isSubqueryChild) continue;
    const tbl = sectionTableName(sec);
    if (tbl && !sectionByTable.has(tbl)) {
      sectionByTable.set(tbl, sec);
    }
  }

  // 0. Explicit parent-to-child SOQL subquery split sections & explicit decomposed Salesforce links.
  const sectionById = new Map<string, TestSheetSection>(sections.map((s) => [s.id, s]));
  for (const sec of sections) {
    if (sec.isSubqueryChild && sec.parentSectionId) {
      const parentSec = sectionById.get(sec.parentSectionId);
      if (parentSec) {
        const parentIdIdx = findColumnIndex(parentSec, "id");
        if (parentIdIdx >= 0 && sec.columns.length > 0) {
          addRelation(parentSec, parentIdIdx, sec, 0, "sql-join", true);
        }
      }
    }
    if (sec.salesforceParentLink) {
      const fromSec = sectionById.get(sec.salesforceParentLink.fromSectionId);
      if (fromSec) {
        const fkIdx = findColumnIndex(fromSec, sec.salesforceParentLink.fromFkField);
        const targetIdIdx = findColumnIndex(sec, "id");
        if (fkIdx >= 0 && targetIdIdx >= 0) {
          addRelation(fromSec, fkIdx, sec, targetIdIdx, "sql-join", true);
        }
      }
    }
  }

  // 1. Parse alias -> table mappings and equality predicates from sourceSql
  if (sourceSql) {
    const aliasToTable = new Map<string, string>();
    const tableRefRe = /\b(?:from|join)\s+([`"\w.]+)(?:\s+(?:as\s+)?([`"\w]+))?/gi;
    const sqlKeywords = new Set(["on", "where", "inner", "left", "right", "full", "cross", "join", "group", "order", "having", "limit", "union", "set", "values"]);
    let m: RegExpExecArray | null;
    while ((m = tableRefRe.exec(sourceSql)) !== null) {
      const rawTable = m[1] ?? "";
      const dot = rawTable.lastIndexOf(".");
      const tbl = normalizeIdent(dot >= 0 ? rawTable.slice(dot + 1) : rawTable);
      if (!tbl) continue;
      aliasToTable.set(tbl, tbl);
      const maybeAlias = m[2] ? normalizeIdent(m[2]) : "";
      if (maybeAlias && !sqlKeywords.has(maybeAlias)) {
        aliasToTable.set(maybeAlias, tbl);
      }
    }

    const eqRe = /([`"\w]+)\.([`"\w]+)\s*=\s*([`"\w]+)\.([`"\w]+)/g;
    while ((m = eqRe.exec(sourceSql)) !== null) {
      const lAlias = normalizeIdent(m[1] ?? "");
      const lColName = normalizeIdent(m[2] ?? "");
      const rAlias = normalizeIdent(m[3] ?? "");
      const rColName = normalizeIdent(m[4] ?? "");
      const lTable = aliasToTable.get(lAlias) ?? lAlias;
      const rTable = aliasToTable.get(rAlias) ?? rAlias;
      const lSec = sectionByTable.get(lTable);
      const rSec = sectionByTable.get(rTable);
      if (!lSec || !rSec || lSec.id === rSec.id) continue;
      const lCol = findColumnIndex(lSec, lColName);
      const rCol = findColumnIndex(rSec, rColName);
      addRelation(lSec, lCol, rSec, rCol, "sql-join");
    }
  }

  // 2. Supplement with PK column name matches across sections
  for (const sec of sections) {
    const pkIndexes = getSectionPrimaryKeyColumnIndexes(sec);
    for (const pkIdx of pkIndexes) {
      const pkName = normalizeIdent(sec.editability.sourceColumns?.[pkIdx] ?? sec.columns[pkIdx] ?? "");
      if (!pkName || pkName === "id") continue; // Skip generic `id` to avoid false-positive cross-table matches
      for (const other of sections) {
        if (other.id === sec.id) continue;
        const otherCol = findColumnIndex(other, pkName);
        if (otherCol >= 0) {
          addRelation(sec, pkIdx, other, otherCol, "pk-column");
        }
      }
    }
  }

  // 3. Salesforce metadata `referenceTo` & `<sObject>Id` convention (handles generic `Id` PKs).
  // Skip any section pair that already has an explicit SOQL/subquery link so unrelated or
  // bidirectional fields (e.g. `Account.ContractManager__c` -> `Contact`) never hijack linking.
  for (const sec of sections) {
    if (sec.isSubqueryChild) continue;
    const metaCols = sec.editability.tableMeta?.columns ?? [];
    const metaByLower = new Map(metaCols.map((c) => [c.name.toLowerCase(), c]));
    for (let colIdx = 0; colIdx < sec.columns.length; colIdx += 1) {
      const rawCol = sec.editability.sourceColumns?.[colIdx] ?? sec.columns[colIdx] ?? "";
      const normCol = normalizeIdent(rawCol);
      if (!normCol || normCol === "id" || normCol.includes(".")) continue;

      const meta = metaByLower.get(normCol);
      const extra = parseSalesforceColumnExtra(meta?.extra);
      let matchedViaMetadata = false;
      if (extra.referenceTo && extra.referenceTo.length > 0) {
        for (const targetObj of extra.referenceTo) {
          const targetSec = sectionByTable.get(normalizeIdent(targetObj));
          if (!targetSec || targetSec.id === sec.id) continue;
          if (explicitPairs.has(pairKey(sec.id, targetSec.id))) {
            matchedViaMetadata = true;
            continue;
          }
          const targetIdIdx = findColumnIndex(targetSec, "id");
          if (targetIdIdx >= 0) {
            addRelation(sec, colIdx, targetSec, targetIdIdx, "pk-column");
            matchedViaMetadata = true;
          }
        }
      }

      if (!matchedViaMetadata && normCol.endsWith("id") && normCol.length > 2) {
        const stem = normCol.slice(0, -2);
        const targetSec = sectionByTable.get(stem);
        if (targetSec && targetSec.id !== sec.id && !explicitPairs.has(pairKey(sec.id, targetSec.id))) {
          const targetIdIdx = findColumnIndex(targetSec, "id");
          if (targetIdIdx >= 0) {
            addRelation(sec, colIdx, targetSec, targetIdIdx, "pk-column");
          }
        }
      }
    }
  }

  return relations;
}

export interface LinkedOverlayQueryTarget {
  sectionId: string;
  tableName: string;
  schema?: string;
  joinColName: string;
  values: string[];
  selectColumns?: string[];
}

function quoteSqlIdent(ident: string, dbType?: string): string {
  const clean = ident.replace(/^[`"'[\]]+|[`"'[\]]+$/g, "").trim();
  if (dbType === "postgres" || dbType === "sqlite" || dbType === "duckdb" || dbType === "oracle") {
    return `"${clean.replace(/"/g, '""')}"`;
  }
  return `\`${clean.replace(/`/g, "``")}\``;
}

function quoteSqlLiteral(raw: string): string {
  return `'${raw.replace(/'/g, "''")}'`;
}

/**
 * Builds a lightweight `SELECT * FROM <table> WHERE <joinCol> IN (...)` query
 * to pull linked rows from DB when a related section is paginated.
 * For Salesforce SOQL, emits unquoted identifiers and an explicit field list
 * (since SOQL forbids backticks and `SELECT *`).
 */
export function buildLinkedOverlayQuerySql(target: LinkedOverlayQueryTarget, databaseType?: string, limit = 200, options?: { queryAll?: boolean }): string | null {
  const uniqueValues = [...new Set(target.values.map((v) => v.trim()).filter(Boolean))].slice(0, 100);
  if (uniqueValues.length === 0 || !target.tableName || !target.joinColName) return null;
  const inList = uniqueValues.map(quoteSqlLiteral).join(", ");

  if (isSalesforceDatabaseType(databaseType)) {
    const cleanTable = target.tableName.replace(/[^A-Za-z0-9_]/g, "");
    const cleanJoinCol = target.joinColName.replace(/[^A-Za-z0-9_.]/g, "");
    if (!cleanTable || !cleanJoinCol) return null;
    const cols = (target.selectColumns ?? []).map((c) => c.trim()).filter((c) => /^[A-Za-z_][A-Za-z0-9_.]*$/.test(c));
    const uniqueCols = [...new Set(cols.length > 0 ? cols : ["Id", cleanJoinCol])];
    const prefix = options?.queryAll ? "/* dbx:queryAll */ " : "";
    return `${prefix}SELECT ${uniqueCols.join(", ")} FROM ${cleanTable} WHERE ${cleanJoinCol} IN (${inList}) LIMIT ${Math.min(limit, 2000)}`;
  }

  const tableIdent = target.schema ? `${quoteSqlIdent(target.schema, databaseType)}.${quoteSqlIdent(target.tableName, databaseType)}` : quoteSqlIdent(target.tableName, databaseType);
  const colIdent = quoteSqlIdent(target.joinColName, databaseType);
  return `SELECT * FROM ${tableIdent} WHERE ${colIdent} IN (${inList}) LIMIT ${limit}`;
}

/**
 * Identifies paginated non-anchor sections that need an on-demand DB lookup
 * for the given anchor row's join values.
 */
export function collectPaginatedLinkedTargets(session: Pick<TestSheetSession, "sections" | "sourceSql">, anchor: TestSheetLinkedAnchor | null | undefined): LinkedOverlayQueryTarget[] {
  if (!anchor) return [];
  const byId = new Map(session.sections.map((s) => [s.id, s]));
  const anchorSec = byId.get(anchor.sectionId);
  if (!anchorSec) return [];

  const relations = inferTestSheetRelations(session.sections, session.sourceSql);
  const targets: LinkedOverlayQueryTarget[] = [];
  const seen = new Set<string>();

  for (const rel of relations) {
    let srcColIdx = -1;
    let dstSec: TestSheetSection | undefined;
    let dstColIdx = -1;
    if (rel.leftSectionId === anchor.sectionId) {
      srcColIdx = rel.leftColIndex;
      dstSec = byId.get(rel.rightSectionId);
      dstColIdx = rel.rightColIndex;
    } else if (rel.rightSectionId === anchor.sectionId) {
      srcColIdx = rel.rightColIndex;
      dstSec = byId.get(rel.leftSectionId);
      dstColIdx = rel.leftColIndex;
    } else {
      continue;
    }
    if (!dstSec || seen.has(dstSec.id)) continue;
    const isPaginated = (dstSec.totalPages ?? 1) > 1 || Boolean(dstSec.hasMorePages);
    if (!isPaginated) continue;

    const tblName = dstSec.editability.tableMeta?.tableName;
    const joinColName = dstSec.editability.sourceColumns?.[dstColIdx] ?? dstSec.columns[dstColIdx];
    if (!tblName || !joinColName) continue;

    const val = effectiveRow(anchorSec, anchor.rowKind, anchor.rowIndex)?.[srcColIdx];
    if (!isNonEmptyKeyValue(val)) continue;

    seen.add(dstSec.id);
    targets.push({
      sectionId: dstSec.id,
      tableName: tblName,
      schema: dstSec.editability.tableMeta?.schema,
      joinColName,
      values: [keyStr(val)],
      selectColumns: dstSec.columns.filter((c) => Boolean(c && !c.startsWith("_"))),
    });
  }
  return targets;
}

/**
 * Maps fetched DB rows into the section's column order and excludes any rows
 * whose primary key already exists in `workingRows` or `newRows`.
 */
export function dedupeOverlayRows(section: Pick<TestSheetSection, "columns" | "workingRows" | "dirtyRows" | "newRows" | "hiddenColumnIndexes" | "editability">, fetchedColumns: readonly string[], fetchedRows: readonly CellValue[][]): CellValue[][] {
  const colIndexMap = section.columns.map((col) => fetchedColumns.findIndex((fc) => normalizeIdent(fc) === normalizeIdent(col)));
  const pkIndexes = [...getSectionPrimaryKeyColumnIndexes(section)];

  const serializeKey = (row: readonly CellValue[]): string | null => {
    if (pkIndexes.length === 0) return null;
    const parts: string[] = [];
    for (const idx of pkIndexes) {
      const val = row[idx];
      if (!isNonEmptyKeyValue(val)) return null;
      parts.push(keyStr(val));
    }
    return JSON.stringify(parts);
  };

  const existingKeys = new Set<string>();
  for (let r = 0; r < section.workingRows.length; r += 1) {
    const row = effectiveRow(section as TestSheetSection, "existing", r);
    const key = row ? serializeKey(row) : null;
    if (key) existingKeys.add(key);
  }
  for (let r = 0; r < section.newRows.length; r += 1) {
    const row = effectiveRow(section as TestSheetSection, "new", r);
    const key = row ? serializeKey(row) : null;
    if (key) existingKeys.add(key);
  }

  const extra: CellValue[][] = [];
  for (const rawRow of fetchedRows) {
    const mapped = colIndexMap.map((idx) => (idx >= 0 ? (rawRow[idx] ?? null) : null));
    const key = serializeKey(mapped);
    if (key) {
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
    }
    extra.push(mapped);
  }
  return extra;
}

/**
 * Computes all linked rows across every section reachable from `anchor` via inferred relations (up to 2 hops).
 */
export function computeLinkedRowsMap(session: Pick<TestSheetSession, "sections" | "sourceSql">, anchor: TestSheetLinkedAnchor | null | undefined): Record<string, SectionLinkedRows> {
  const result: Record<string, SectionLinkedRows> = {};
  if (!anchor) return result;
  const byId = new Map(session.sections.map((s) => [s.id, s]));
  const anchorSec = byId.get(anchor.sectionId);
  if (!anchorSec) return result;

  const relations = inferTestSheetRelations(session.sections, session.sourceSql);
  const ensure = (secId: string): SectionLinkedRows => {
    if (!result[secId]) {
      result[secId] = { existing: new Set<number>(), newRows: new Set<number>() };
    }
    return result[secId]!;
  };

  if (anchor.rowKind === "existing") {
    ensure(anchor.sectionId).existing.add(anchor.rowIndex);
  } else {
    ensure(anchor.sectionId).newRows.add(anchor.rowIndex);
  }

  // BFS up to 2 hops from anchor section
  const visitedSections = new Set<string>([anchor.sectionId]);
  let frontier = [anchor.sectionId];

  for (let hop = 0; hop < 2 && frontier.length > 0; hop += 1) {
    const nextFrontier: string[] = [];
    for (const srcId of frontier) {
      const srcSec = byId.get(srcId);
      const srcLinked = result[srcId];
      if (!srcSec || !srcLinked) continue;

      for (const rel of relations) {
        let srcColIdx = -1;
        let dstId = "";
        let dstColIdx = -1;
        if (rel.leftSectionId === srcId) {
          srcColIdx = rel.leftColIndex;
          dstId = rel.rightSectionId;
          dstColIdx = rel.rightColIndex;
        } else if (rel.rightSectionId === srcId) {
          srcColIdx = rel.rightColIndex;
          dstId = rel.leftSectionId;
          dstColIdx = rel.leftColIndex;
        } else {
          continue;
        }
        if (visitedSections.has(dstId)) continue;
        const dstSec = byId.get(dstId);
        if (!dstSec) continue;

        const srcValues = new Set<string>();
        for (const rIdx of srcLinked.existing) {
          const val = effectiveRow(srcSec, "existing", rIdx)?.[srcColIdx];
          if (isNonEmptyKeyValue(val)) srcValues.add(keyStr(val));
        }
        for (const rIdx of srcLinked.newRows) {
          const val = effectiveRow(srcSec, "new", rIdx)?.[srcColIdx];
          if (isNonEmptyKeyValue(val)) srcValues.add(keyStr(val));
        }
        if (srcValues.size === 0) continue;

        const dstLinked = ensure(dstId);
        let matchedAny = false;
        for (let r = 0; r < dstSec.workingRows.length; r += 1) {
          const val = effectiveRow(dstSec, "existing", r)?.[dstColIdx];
          if (isNonEmptyKeyValue(val) && srcValues.has(keyStr(val))) {
            dstLinked.existing.add(r);
            matchedAny = true;
          }
        }
        for (let r = 0; r < dstSec.newRows.length; r += 1) {
          const val = effectiveRow(dstSec, "new", r)?.[dstColIdx];
          if (isNonEmptyKeyValue(val) && srcValues.has(keyStr(val))) {
            dstLinked.newRows.add(r);
            matchedAny = true;
          }
        }
        if (matchedAny) {
          visitedSections.add(dstId);
          nextFrontier.push(dstId);
        }
      }
    }
    frontier = nextFrontier;
  }

  return result;
}

/**
 * Clones an anchor row with a freshly generated PK, and cascades the clone to all
 * child sections whose join/FK column references the anchor PK — rewriting child FKs
 * to the new anchor PK and generating fresh child PKs where distinct.
 */
export function buildCascadeClonePlan(session: Pick<TestSheetSession, "sections" | "sourceSql" | "databaseType">, anchor: TestSheetLinkedAnchor): CascadeClonePlan {
  const byId = new Map(session.sections.map((s) => [s.id, s]));
  const anchorSec = byId.get(anchor.sectionId);
  if (!anchorSec || !anchorSec.editability.editable || !anchorSec.editability.allowInsert) {
    return { additions: [], totalClonedRows: 0, clonedTableCount: 0 };
  }

  const sourceRow = effectiveRow(anchorSec, anchor.rowKind, anchor.rowIndex);
  if (!sourceRow) {
    return { additions: [], totalClonedRows: 0, clonedTableCount: 0 };
  }

  const isSalesforce = isSalesforceDatabaseType(session.databaseType);
  const usedTempRefs = isSalesforce ? collectExistingSalesforceTempRefs(session.sections) : new Set<string>();
  const allocTempRef = (sec: TestSheetSection): string => {
    const ref = nextSalesforceTempRef(sec.editability.tableMeta?.tableName ?? sec.title, usedTempRefs);
    usedTempRefs.add(ref);
    return ref;
  };

  const anchorPkIndexes = [...getSectionPrimaryKeyColumnIndexes(anchorSec)];
  const clonedAnchorDraft = [...sourceRow];
  const oldAnchorPkValues = new Map<number, string>();
  for (const pkIdx of anchorPkIndexes) {
    const oldVal = sourceRow[pkIdx];
    if (isNonEmptyKeyValue(oldVal)) {
      oldAnchorPkValues.set(pkIdx, keyStr(oldVal));
    }
    clonedAnchorDraft[pkIdx] = isSalesforce ? allocTempRef(anchorSec) : null;
  }

  let finalAnchorRow: CellValue[];
  if (isSalesforce) {
    finalAnchorRow = clonedAnchorDraft;
  } else {
    const anchorResolved = resolveNewRowsWithAutoPrimaryKeys({
      ...anchorSec,
      newRows: [...anchorSec.newRows, clonedAnchorDraft],
    });
    finalAnchorRow = anchorResolved.resolvedNewRows[anchorResolved.resolvedNewRows.length - 1] ?? clonedAnchorDraft;
  }

  const additions: CascadeCloneSectionAddition[] = [{ sectionId: anchorSec.id, rows: [finalAnchorRow] }];
  let totalClonedRows = 1;

  // Cascade to directly linked child sections whose join column references an anchor PK column
  const relations = inferTestSheetRelations(session.sections, session.sourceSql);
  const anchorPkSet = new Set(anchorPkIndexes);

  for (const rel of relations) {
    let anchorColIdx = -1;
    let childSecId = "";
    let childColIdx = -1;
    if (rel.leftSectionId === anchorSec.id && anchorPkSet.has(rel.leftColIndex)) {
      anchorColIdx = rel.leftColIndex;
      childSecId = rel.rightSectionId;
      childColIdx = rel.rightColIndex;
    } else if (rel.rightSectionId === anchorSec.id && anchorPkSet.has(rel.rightColIndex)) {
      anchorColIdx = rel.rightColIndex;
      childSecId = rel.leftSectionId;
      childColIdx = rel.leftColIndex;
    } else {
      continue;
    }

    const oldPk = oldAnchorPkValues.get(anchorColIdx);
    const newPk = finalAnchorRow[anchorColIdx];
    if (!oldPk || !isNonEmptyKeyValue(newPk)) continue;

    const childSec = byId.get(childSecId);
    if (!childSec || !childSec.editability.editable || !childSec.editability.allowInsert) continue;
    // Skip if already added to avoid duplicate clones when multiple join predicates exist
    if (additions.some((a) => a.sectionId === childSec.id)) continue;

    const childPkIndexes = getSectionPrimaryKeyColumnIndexes(childSec);
    // Avoid cloning parent lookup tables where the referenced column IS the sole PK of the other table (e.g. facilities.FACILITY_ID)
    if (childPkIndexes.size === 1 && childPkIndexes.has(childColIdx)) {
      continue;
    }

    const matchedChildDrafts: CellValue[][] = [];
    for (let r = 0; r < childSec.workingRows.length; r += 1) {
      const row = effectiveRow(childSec, "existing", r);
      if (!row || keyStr(row[childColIdx]) !== oldPk) continue;
      const draft = [...row];
      draft[childColIdx] = newPk;
      for (const cPkIdx of childPkIndexes) {
        if (cPkIdx !== childColIdx) {
          draft[cPkIdx] = isSalesforce ? allocTempRef(childSec) : null;
        }
      }
      matchedChildDrafts.push(draft);
    }
    for (let r = 0; r < childSec.newRows.length; r += 1) {
      const row = effectiveRow(childSec, "new", r);
      if (!row || keyStr(row[childColIdx]) !== oldPk) continue;
      const draft = [...row];
      draft[childColIdx] = newPk;
      for (const cPkIdx of childPkIndexes) {
        if (cPkIdx !== childColIdx) {
          draft[cPkIdx] = isSalesforce ? allocTempRef(childSec) : null;
        }
      }
      matchedChildDrafts.push(draft);
    }

    if (matchedChildDrafts.length === 0) continue;

    if (isSalesforce) {
      additions.push({ sectionId: childSec.id, rows: matchedChildDrafts });
      totalClonedRows += matchedChildDrafts.length;
    } else {
      const childResolved = resolveNewRowsWithAutoPrimaryKeys({
        ...childSec,
        newRows: [...childSec.newRows, ...matchedChildDrafts],
      });
      const finalChildRows = childResolved.resolvedNewRows.slice(childSec.newRows.length);
      additions.push({ sectionId: childSec.id, rows: finalChildRows });
      totalClonedRows += finalChildRows.length;
    }
  }

  return {
    additions,
    totalClonedRows,
    clonedTableCount: additions.length,
  };
}
