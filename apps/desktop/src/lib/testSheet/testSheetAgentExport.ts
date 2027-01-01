import type { CellValue } from "@/lib/dataGrid/cellValue";
import { inferTestSheetRelations, type SectionLinkedRows } from "@/lib/testSheet/testSheetRelations";
import { parseSalesforceColumnExtra } from "@/lib/testSheet/testSheetSalesforce";
import type { TestSheetSection, TestSheetSession } from "@/types/testSheet";

export type MaskPolicy = "keep" | "pseudonym" | "partial" | "redact";

export type SensitiveCategory = "email" | "phone" | "name" | "address" | "secret" | "id" | "text";

export interface DetectedSensitiveColumn {
  sectionId: string;
  sectionTitle: string;
  colIndex: number;
  columnName: string;
  category: SensitiveCategory;
  reason: string;
  defaultPolicy: MaskPolicy;
}

export interface AgentExportColumnSchema {
  name: string;
  type: string;
  nullable?: boolean;
  primaryKey?: boolean;
  readOnly?: boolean;
  comment?: string;
  enumValues?: string[];
  referenceTo?: string[];
  maskPolicy?: MaskPolicy;
  sensitiveCategory?: SensitiveCategory;
}

export interface AgentExportSectionBundle {
  sectionId: string;
  title: string;
  tableName?: string;
  role: "main" | "parent" | "child" | "standalone";
  totalRowsInPage: number;
  exportedRows: number;
  recordTypes?: Array<{ id: string; developerName: string; name?: string }>;
  schema: AgentExportColumnSchema[];
  columns: string[];
  rows: CellValue[][];
}

export interface AgentExportRelationEdge {
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
}

export interface AgentExportBundle {
  version: 1;
  databaseType?: string;
  database?: string;
  schema?: string;
  privacyNotice: string;
  relations: AgentExportRelationEdge[];
  sections: AgentExportSectionBundle[];
}

export interface AgentExportOptions {
  /** Whether to export only currently visible columns (default: true). */
  visibleColumnsOnly?: boolean;
  /** Maximum rows exported per section (0 = unlimited). Default: 20. */
  maxRowsPerSection?: number;
  /** "linked-only" filters rows using `linkedRowsMap` when provided. */
  scope?: "current-page" | "linked-only";
  linkedRowsMap?: Record<string, SectionLinkedRows>;
  /** Map of `${sectionId}::${columnName.toLowerCase()}` -> override MaskPolicy. */
  policyOverrides?: Record<string, MaskPolicy>;
  /** When true, 15/18-char Salesforce Record IDs and Id columns are pseudonymized too. */
  maskRecordIds?: boolean;
  /** Whether to include Salesforce RecordType id:developerName mappings. Default: true. */
  includeRecordTypes?: boolean;
}

const CONFIG_OBJECTS_WITH_NON_PII_NAME = new Set(["recordtype", "profile", "permissionset", "permissionsetassignment", "organization", "businesshours", "currencytype", "userrole", "group", "contentdocumentlink"]);

const EMAIL_VALUE_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_VALUE_RE = /(?<!\d)(?:\+?\d{1,3}[-\s]?)?(?:0\d{1,4}[-\s]?\d{1,4}[-\s]?\d{3,4}|1[3-9]\d[-\s]?\d{4}[-\s]?\d{4}|\d{3}[-\s]\d{4}[-\s]\d{4})(?!\d)/g;
const JWT_OR_SECRET_RE = /(?:Bearer\s+[A-Za-z0-9\-._~+/]+=*|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|(?:sk|pk|AKIA|ghp|gho|xox[baprs])[-_][A-Za-z0-9]{12,})/g;
const CREDIT_CARD_RE = /(?<!\d)(?:\d{4}[-\s]?){3}\d{4}(?!\d)/g;
const SF_ID_RE = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/;

const COLUMN_NAME_RULES: Array<{ category: SensitiveCategory; policy: MaskPolicy; re: RegExp; reason: string }> = [
  {
    category: "secret",
    policy: "redact",
    re: /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth|credential|cookie|session[_-]?id|jwt|bearer|ssn|my[_-]?number|national[_-]?id|id[_-]?card|passport|license[_-]?no|card[_-]?no|credit[_-]?card|cvv|bank[_-]?account|account[_-]?no|iban|マイナンバー|パスワード|秘密|口座|免許|身份证|密码|密钥)/i,
    reason: "Column name/comment indicates credential or sensitive identifier",
  },
  {
    category: "email",
    policy: "pseudonym",
    re: /(e[_-]?mail|mail[_-]?addr|メール|邮箱|电邮)/i,
    reason: "Column name/comment indicates email address",
  },
  {
    category: "phone",
    policy: "pseudonym",
    re: /(phone|mobile|cell|tel(?:ephone|no|number)?|fax|contact[_-]?no|sms|電話|携帯|電話番|手机|电话|联系方式)/i,
    reason: "Column name/comment indicates phone number",
  },
  {
    category: "address",
    policy: "partial",
    re: /(address|street|zip(?:code)?|postal|city|prefecture|state|province|residence|home[_-]?addr|billingstreet|shippingstreet|住所|郵便|都道府県|番地|建物|地址|邮编|住址)/i,
    reason: "Column name/comment indicates physical address",
  },
  {
    category: "name",
    policy: "pseudonym",
    re: /(^|_)(first[_-]?name|last[_-]?name|full[_-]?name|real[_-]?name|nick[_-]?name|user[_-]?name|display[_-]?name|person[_-]?name|customer[_-]?name|driver[_-]?name|owner[_-]?name|contact[_-]?name|kana|furigana|family[_-]?name|given[_-]?name|middle[_-]?name|surname|氏名|名前|姓|名|フリガナ|ふりがな|姓名|真实姓名|联系人)($|_|__c)/i,
    reason: "Column name/comment indicates personal name",
  },
];

export function columnPolicyKey(sectionId: string, columnName: string): string {
  return `${sectionId}::${columnName.toLowerCase()}`;
}

export function detectSensitiveColumns(section: TestSheetSection): DetectedSensitiveColumn[] {
  const tableName = (section.editability.tableMeta?.tableName ?? section.title ?? "").toLowerCase();
  const isConfigObject = CONFIG_OBJECTS_WITH_NON_PII_NAME.has(tableName);
  const metaByLower = new Map((section.editability.tableMeta?.columns ?? []).map((c) => [c.name.toLowerCase(), c]));
  const sampleRows = section.workingRows.slice(0, 50);

  const detected: DetectedSensitiveColumn[] = [];
  for (let colIdx = 0; colIdx < section.columns.length; colIdx += 1) {
    const colName = section.columns[colIdx]!;
    const lowerName = colName.toLowerCase();
    const meta = metaByLower.get(lowerName);
    const sfType = (meta?.data_type ?? section.columnTypes[colIdx] ?? "").toLowerCase();
    const comment = meta?.comment ?? "";
    const combinedLabel = `${colName} ${comment}`;

    // Skip plain primary key Id from auto-PII (controlled separately by maskRecordIds).
    if (lowerName === "id") continue;

    // L1: Salesforce / DB semantic data type.
    if (sfType === "email") {
      detected.push({
        sectionId: section.id,
        sectionTitle: section.title,
        colIndex: colIdx,
        columnName: colName,
        category: "email",
        reason: "Field type is email",
        defaultPolicy: "pseudonym",
      });
      continue;
    }
    if (sfType === "phone") {
      detected.push({
        sectionId: section.id,
        sectionTitle: section.title,
        colIndex: colIdx,
        columnName: colName,
        category: "phone",
        reason: "Field type is phone",
        defaultPolicy: "pseudonym",
      });
      continue;
    }

    // L1: Column name / comment keyword matching.
    let matchedRule: (typeof COLUMN_NAME_RULES)[number] | undefined;
    for (const rule of COLUMN_NAME_RULES) {
      if (rule.re.test(combinedLabel)) {
        matchedRule = rule;
        break;
      }
    }
    // Generic `Name` column on non-config business objects (e.g. Contact, Account, User, Lead).
    if (!matchedRule && lowerName === "name" && !isConfigObject && /^(user|contact|lead|account|driver|customer|member|employee|person)/i.test(tableName)) {
      matchedRule = {
        category: "name",
        policy: "pseudonym",
        re: /^name$/i,
        reason: "Person/customer Name column on business object",
      };
    }
    if (matchedRule) {
      detected.push({
        sectionId: section.id,
        sectionTitle: section.title,
        colIndex: colIdx,
        columnName: colName,
        category: matchedRule.category,
        reason: matchedRule.reason,
        defaultPolicy: matchedRule.policy,
      });
      continue;
    }

    // L2: Sample row value regex scan (catches PII inside generic memo/description columns).
    let emailHits = 0;
    let phoneHits = 0;
    let secretHits = 0;
    let cardHits = 0;
    for (const row of sampleRows) {
      const val = row[colIdx];
      if (typeof val !== "string" || val.length < 5) continue;
      if (EMAIL_VALUE_RE.test(val)) emailHits += 1;
      EMAIL_VALUE_RE.lastIndex = 0;
      if (JWT_OR_SECRET_RE.test(val)) secretHits += 1;
      JWT_OR_SECRET_RE.lastIndex = 0;
      if (CREDIT_CARD_RE.test(val)) cardHits += 1;
      CREDIT_CARD_RE.lastIndex = 0;
      if (val.length <= 40 && PHONE_VALUE_RE.test(val)) phoneHits += 1;
      PHONE_VALUE_RE.lastIndex = 0;
    }

    if (secretHits > 0 || cardHits > 0) {
      detected.push({
        sectionId: section.id,
        sectionTitle: section.title,
        colIndex: colIdx,
        columnName: colName,
        category: "secret",
        reason: "Sample values contain token/secret/card pattern",
        defaultPolicy: "redact",
      });
    } else if (emailHits > 0) {
      detected.push({
        sectionId: section.id,
        sectionTitle: section.title,
        colIndex: colIdx,
        columnName: colName,
        category: "email",
        reason: "Sample values contain email pattern",
        defaultPolicy: "pseudonym",
      });
    } else if (phoneHits > 0) {
      detected.push({
        sectionId: section.id,
        sectionTitle: section.title,
        colIndex: colIdx,
        columnName: colName,
        category: "phone",
        reason: "Sample values contain phone pattern",
        defaultPolicy: "pseudonym",
      });
    }
  }
  return detected;
}

const CATEGORY_PREFIX: Record<SensitiveCategory, string> = {
  email: "EMAIL",
  phone: "PHONE",
  name: "NAME",
  address: "ADDR",
  secret: "SECRET",
  id: "ID",
  text: "TEXT",
};

export interface Pseudonymizer {
  mask(value: CellValue, category: SensitiveCategory, policy: MaskPolicy): CellValue;
  redactInlineText(text: string): string;
}

function partialMaskValue(raw: string, category: SensitiveCategory): string {
  if (category === "email") {
    const at = raw.indexOf("@");
    if (at > 0) {
      const local = raw.slice(0, at);
      const domain = raw.slice(at + 1);
      const head = local.slice(0, 1);
      return `${head}***@${domain}`;
    }
  }
  if (category === "phone") {
    const digits = raw.replace(/\D/g, "");
    if (digits.length >= 6) {
      return `${digits.slice(0, 3)}****${digits.slice(-2)}`;
    }
  }
  if (raw.length <= 2) return `${raw[0] ?? "*"}*`;
  return `${raw.slice(0, 1)}***${raw.slice(-1)}`;
}

export function createPseudonymizer(): Pseudonymizer {
  const maps = new Map<SensitiveCategory, Map<string, string>>();
  const counters = new Map<SensitiveCategory, number>();

  const getToken = (raw: string, category: SensitiveCategory): string => {
    let catMap = maps.get(category);
    if (!catMap) {
      catMap = new Map();
      maps.set(category, catMap);
    }
    const existing = catMap.get(raw);
    if (existing) return existing;
    const nextNum = (counters.get(category) ?? 0) + 1;
    counters.set(category, nextNum);
    const token = `${CATEGORY_PREFIX[category]}_${String(nextNum).padStart(3, "0")}`;
    catMap.set(raw, token);
    return token;
  };

  const redactInlineText = (text: string): string =>
    text
      .replace(EMAIL_VALUE_RE, (m) => getToken(m.toLowerCase(), "email"))
      .replace(JWT_OR_SECRET_RE, (m) => getToken(m, "secret"))
      .replace(CREDIT_CARD_RE, (m) => getToken(m, "secret"))
      .replace(PHONE_VALUE_RE, (m) => getToken(m, "phone"));

  const mask = (value: CellValue, category: SensitiveCategory, policy: MaskPolicy): CellValue => {
    if (value === null || value === undefined) return value;
    const raw = String(value);
    if (!raw.trim()) return value;
    if (policy === "keep") {
      return typeof value === "string" ? redactInlineText(value) : value;
    }
    if (policy === "redact") {
      return "[REDACTED]";
    }
    if (policy === "partial") {
      return partialMaskValue(raw, category);
    }
    // Consistent pseudonymization across all sections in this export.
    const key = category === "email" ? raw.trim().toLowerCase() : raw.trim();
    return getToken(key, category);
  };

  return { mask, redactInlineText };
}

export function buildAgentExportBundle(session: TestSheetSession, options: AgentExportOptions = {}): AgentExportBundle {
  const visibleOnly = options.visibleColumnsOnly !== false;
  const maxRows = options.maxRowsPerSection ?? 20;
  const scope = options.scope ?? "current-page";
  const maskRecordIds = Boolean(options.maskRecordIds);
  const includeRecordTypes = options.includeRecordTypes !== false;
  const overrides = options.policyOverrides ?? {};
  const pseudonymizer = createPseudonymizer();

  const hasDecomposed = session.sections.some((sec) => Boolean(sec.salesforceParentLink || sec.isSubqueryChild));
  const titleById = new Map(session.sections.map((s) => [s.id, s.editability.tableMeta?.tableName ?? s.title]));

  const inferredRelations = inferTestSheetRelations(session.sections);
  const relations: AgentExportRelationEdge[] = inferredRelations.map((rel) => ({
    fromTable: titleById.get(rel.leftSectionId) ?? rel.leftSectionId,
    fromColumn: rel.leftColName,
    toTable: titleById.get(rel.rightSectionId) ?? rel.rightSectionId,
    toColumn: rel.rightColName,
  }));

  const sections: AgentExportSectionBundle[] = [];
  for (const sec of session.sections) {
    const role: AgentExportSectionBundle["role"] = sec.isSubqueryChild ? "child" : sec.salesforceParentLink ? "parent" : session.linkFilterOnly && session.linkedAnchor?.sectionId === sec.id ? "main" : hasDecomposed ? "main" : "standalone";

    const hiddenSet = new Set<number>([...sec.hiddenColumnIndexes, ...sec.userHiddenColumnIndexes]);
    const colIndexes: number[] = [];
    for (let i = 0; i < sec.columns.length; i += 1) {
      if (visibleOnly && hiddenSet.has(i)) continue;
      colIndexes.push(i);
    }

    const detected = detectSensitiveColumns(sec);
    const detectedByCol = new Map(detected.map((d) => [d.colIndex, d]));
    const metaByLower = new Map((sec.editability.tableMeta?.columns ?? []).map((c) => [c.name.toLowerCase(), c]));
    const pkSet = new Set((sec.editability.tableMeta?.primaryKeys ?? []).map((k) => k.toLowerCase()));
    const readOnlySet = new Set(sec.salesforceReadOnlyColumnIndexes ?? []);

    const schema: AgentExportColumnSchema[] = [];
    const colPolicies: Array<{ category: SensitiveCategory; policy: MaskPolicy }> = [];

    for (const colIdx of colIndexes) {
      const colName = sec.columns[colIdx]!;
      const lower = colName.toLowerCase();
      const meta = metaByLower.get(lower);
      const det = detectedByCol.get(colIdx);
      const override = overrides[columnPolicyKey(sec.id, colName)];
      const extra = parseSalesforceColumnExtra(meta?.extra);
      const isIdCol = lower === "id" || pkSet.has(lower);

      let category: SensitiveCategory = det?.category ?? "text";
      let policy: MaskPolicy = override ?? det?.defaultPolicy ?? "keep";
      if (!override && maskRecordIds && (isIdCol || extra.referenceTo?.length)) {
        category = "id";
        policy = "pseudonym";
      }

      colPolicies.push({ category, policy });

      const enumValues = meta?.enum_values?.length ? meta.enum_values.slice(0, 25) : undefined;
      const entry: AgentExportColumnSchema = {
        name: colName,
        type: meta?.data_type ?? sec.columnTypes[colIdx] ?? "string",
      };
      if (meta?.is_nullable !== undefined) entry.nullable = meta.is_nullable;
      if (pkSet.has(lower) || meta?.is_primary_key) entry.primaryKey = true;
      if (readOnlySet.has(colIdx)) entry.readOnly = true;
      if (meta?.comment) entry.comment = meta.comment;
      if (enumValues) entry.enumValues = enumValues;
      if (extra.referenceTo?.length) entry.referenceTo = extra.referenceTo;
      if (policy !== "keep") {
        entry.maskPolicy = policy;
        entry.sensitiveCategory = category;
      }
      schema.push(entry);
    }

    let rowIndexes = sec.workingRows.map((_, idx) => idx);
    if (scope === "linked-only" && options.linkedRowsMap && session.linkedAnchor) {
      const isAnchor = session.linkedAnchor.sectionId === sec.id;
      if (!isAnchor) {
        const allowed = options.linkedRowsMap[sec.id]?.existing;
        if (allowed) {
          rowIndexes = rowIndexes.filter((idx) => allowed.has(idx));
        }
      }
    }
    const cappedIndexes = maxRows > 0 ? rowIndexes.slice(0, maxRows) : rowIndexes;

    const rows: CellValue[][] = cappedIndexes.map((rIdx) => {
      const srcRow = sec.workingRows[rIdx] ?? [];
      return colIndexes.map((colIdx, pos) => {
        const val = srcRow[colIdx] ?? null;
        const { category, policy } = colPolicies[pos]!;
        if (maskRecordIds && typeof val === "string" && SF_ID_RE.test(val.trim()) && policy === "keep") {
          return pseudonymizer.mask(val.trim(), "id", "pseudonym");
        }
        return pseudonymizer.mask(val, category, policy);
      });
    });

    sections.push({
      sectionId: sec.id,
      title: sec.title,
      tableName: sec.editability.tableMeta?.tableName,
      role,
      totalRowsInPage: sec.workingRows.length,
      exportedRows: rows.length,
      recordTypes: includeRecordTypes && sec.salesforceRecordTypes?.length ? sec.salesforceRecordTypes : undefined,
      schema,
      columns: colIndexes.map((i) => sec.columns[i]!),
      rows,
    });
  }

  return {
    version: 1,
    databaseType: session.databaseType,
    database: session.database,
    schema: session.schema,
    privacyNotice: "PII columns have been locally masked before export. Identical sensitive values share deterministic placeholders within this bundle (e.g. EMAIL_001) to preserve cross-table relationships.",
    relations,
    sections,
  };
}

function escapeMdCell(value: CellValue): string {
  if (value === null || value === undefined) return "NULL";
  const text = String(value).replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

export function formatAgentBundleMarkdown(bundle: AgentExportBundle): string {
  const lines: string[] = [];
  lines.push("# DBX Masked Data & Schema Context");
  lines.push("");
  if (bundle.databaseType) lines.push(`- **Database Type**: \`${bundle.databaseType}\``);
  if (bundle.database) lines.push(`- **Database**: \`${bundle.database}\``);
  if (bundle.schema) lines.push(`- **Schema**: \`${bundle.schema}\``);
  lines.push(`- **Privacy**: ${bundle.privacyNotice}`);
  lines.push("");

  if (bundle.relations.length > 0) {
    lines.push("## Relations");
    for (const r of bundle.relations) {
      lines.push(`- \`${r.fromTable}.${r.fromColumn}\` -> \`${r.toTable}.${r.toColumn}\``);
    }
    lines.push("");
  }

  for (const sec of bundle.sections) {
    const roleTag = sec.role === "standalone" ? "" : ` [${sec.role.toUpperCase()}]`;
    lines.push(`## ${sec.title}${roleTag}`);
    lines.push(`Exported ${sec.exportedRows} / ${sec.totalRowsInPage} rows.`);
    lines.push("");
    if (sec.recordTypes?.length) {
      lines.push("### RecordTypes");
      lines.push(sec.recordTypes.map((rt) => `- \`${rt.id}\`: \`${rt.developerName}\`${rt.name ? ` (${rt.name})` : ""}`).join("\n"));
      lines.push("");
    }
    lines.push("### Schema");
    lines.push("| Column | Type | Flags | Reference / Enum | Comment |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const col of sec.schema) {
      const flags: string[] = [];
      if (col.primaryKey) flags.push("PK");
      if (col.nullable === false) flags.push("NOT NULL");
      if (col.readOnly) flags.push("RO");
      if (col.maskPolicy) flags.push(`MASK:${col.maskPolicy}`);
      const refOrEnum = [col.referenceTo?.length ? `ref(${col.referenceTo.join(",")})` : "", col.enumValues?.length ? `enum(${col.enumValues.join("|")})` : ""].filter(Boolean).join(" ");
      lines.push(`| \`${col.name}\` | \`${col.type}\` | ${flags.join(", ")} | ${escapeMdCell(refOrEnum || "")} | ${escapeMdCell(col.comment ?? "")} |`);
    }
    lines.push("");

    lines.push("### Data (Masked)");
    if (sec.rows.length === 0) {
      lines.push("_No rows._");
    } else {
      lines.push(`| ${sec.columns.map((c) => escapeMdCell(c)).join(" | ")} |`);
      lines.push(`| ${sec.columns.map(() => "---").join(" | ")} |`);
      for (const row of sec.rows) {
        lines.push(`| ${row.map((cell) => escapeMdCell(cell)).join(" | ")} |`);
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function formatAgentBundleJson(bundle: AgentExportBundle): string {
  return JSON.stringify(bundle, null, 2);
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 3.8));
}
