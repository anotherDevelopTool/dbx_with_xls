use std::collections::{HashMap, HashSet};
use std::ops::ControlFlow;

use serde::{Deserialize, Serialize};
use sqlparser::ast::{
    visit_expressions, Expr, GroupByExpr, Ident, JoinConstraint, ObjectNamePart, Query, Select, SelectItem, SetExpr,
    Statement, TableFactor, TableWithJoins, With,
};
use sqlparser::dialect::{
    ClickHouseDialect, DuckDbDialect, GenericDialect, MsSqlDialect, MySqlDialect, OracleDialect, PostgreSqlDialect,
    SQLiteDialect,
};
use sqlparser::parser::Parser;

use dbx_types::models::connection::DatabaseType;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestSheetDecomposedTable {
    pub database: Option<String>,
    pub schema: Option<String>,
    pub table_name: String,
    pub sql_table_ref: String,
    pub qualifiers: Vec<String>,
    pub referenced_columns: Vec<String>,
    pub has_select_star: bool,
    pub fallback_sql: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestSheetSqlDecompositionPlan {
    pub should_decompose: bool,
    pub tables: Vec<TestSheetDecomposedTable>,
    pub ambiguous_columns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestSheetCorrelatedTableSqlRequest {
    pub sql: String,
    pub database_type: Option<DatabaseType>,
    pub schema: Option<String>,
    pub table_name: String,
    pub primary_keys: Vec<String>,
}

#[derive(Debug, Clone)]
struct TableOccurrence {
    database: Option<String>,
    schema: Option<String>,
    table_name: String,
    sql_table_ref: String,
    qualifier_ident: Ident,
    qualifier_lower: String,
    table_key: (String, String),
}

fn parse_single_query(sql: &str, database_type: Option<DatabaseType>) -> Option<Query> {
    let trimmed = sql.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = match database_type {
        Some(DatabaseType::Mysql | DatabaseType::Goldendb) => Parser::parse_sql(&MySqlDialect {}, trimmed),
        Some(
            DatabaseType::Postgres
            | DatabaseType::Kingbase
            | DatabaseType::OpenGauss
            | DatabaseType::Gaussdb
            | DatabaseType::Redshift,
        ) => Parser::parse_sql(&PostgreSqlDialect {}, trimmed),
        Some(DatabaseType::Sqlite) => Parser::parse_sql(&SQLiteDialect {}, trimmed),
        Some(DatabaseType::SqlServer) => Parser::parse_sql(&MsSqlDialect {}, trimmed),
        Some(DatabaseType::ClickHouse) => Parser::parse_sql(&ClickHouseDialect {}, trimmed),
        Some(DatabaseType::DuckDb) => Parser::parse_sql(&DuckDbDialect {}, trimmed),
        Some(DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng) => {
            Parser::parse_sql(&OracleDialect {}, trimmed)
        }
        _ => Parser::parse_sql(&GenericDialect {}, trimmed),
    }
    .or_else(|_| Parser::parse_sql(&GenericDialect {}, trimmed))
    .ok()?;

    if parsed.len() != 1 {
        return None;
    }
    match parsed.into_iter().next()? {
        Statement::Query(query) => Some(*query),
        _ => None,
    }
}

fn quote_ident(ident: &str, database_type: Option<DatabaseType>) -> String {
    match database_type {
        Some(DatabaseType::Mysql | DatabaseType::Goldendb | DatabaseType::ClickHouse | DatabaseType::DuckDb) => {
            format!("`{}`", ident.replace('`', "``"))
        }
        Some(DatabaseType::SqlServer) => format!("[{}]", ident.replace(']', "]]")),
        _ => format!("\"{}\"", ident.replace('"', "\"\"")),
    }
}

fn extract_name_parts(parts: &[ObjectNamePart]) -> (Option<String>, Option<String>, Option<String>) {
    let idents: Vec<String> = parts
        .iter()
        .filter_map(|part| match part {
            ObjectNamePart::Identifier(ident) => Some(ident.value.clone()),
            _ => None,
        })
        .collect();
    match idents.len() {
        0 => (None, None, None),
        1 => (None, None, Some(idents[0].clone())),
        2 => (None, Some(idents[0].clone()), Some(idents[1].clone())),
        _ => {
            let n = idents.len();
            (
                Some(idents[n - 3].clone()),
                Some(idents[n - 2].clone()),
                Some(idents[n - 1].clone()),
            )
        }
    }
}

fn collect_tables_from_factor(
    factor: &TableFactor,
    cte_names: &HashSet<String>,
    out: &mut Vec<TableOccurrence>,
    uses_cte: &mut bool,
) {
    match factor {
        TableFactor::Table { name, alias, .. } => {
            let (database, schema, Some(table_name)) = extract_name_parts(&name.0) else {
                return;
            };
            if schema.is_none() && database.is_none() && cte_names.contains(&table_name.to_ascii_lowercase()) {
                *uses_cte = true;
                return;
            }
            let qualifier_ident = alias
                .as_ref()
                .map(|a| a.name.clone())
                .or_else(|| {
                    name.0.last().and_then(|part| match part {
                        ObjectNamePart::Identifier(ident) => Some(ident.clone()),
                        _ => None,
                    })
                })
                .unwrap_or_else(|| Ident::new(table_name.clone()));
            let qualifier_lower = qualifier_ident.value.to_ascii_lowercase();
            let table_key = (
                schema.as_deref().unwrap_or("").to_ascii_lowercase(),
                table_name.to_ascii_lowercase(),
            );
            out.push(TableOccurrence {
                database,
                schema,
                table_name,
                sql_table_ref: name.to_string(),
                qualifier_ident,
                qualifier_lower,
                table_key,
            });
        }
        TableFactor::NestedJoin {
            table_with_joins, ..
        } => {
            collect_tables_from_twj(table_with_joins, cte_names, out, uses_cte);
        }
        _ => {}
    }
}

fn collect_tables_from_twj(
    twj: &TableWithJoins,
    cte_names: &HashSet<String>,
    out: &mut Vec<TableOccurrence>,
    uses_cte: &mut bool,
) {
    collect_tables_from_factor(&twj.relation, cte_names, out, uses_cte);
    for join in &twj.joins {
        collect_tables_from_factor(&join.relation, cte_names, out, uses_cte);
    }
}

fn collect_derived_queries_from_factor<'a>(factor: &'a TableFactor, out: &mut Vec<&'a Query>) {
    match factor {
        TableFactor::Derived { subquery, .. } => {
            out.push(subquery);
        }
        TableFactor::NestedJoin {
            table_with_joins, ..
        } => {
            collect_derived_queries_from_twj(table_with_joins, out);
        }
        _ => {}
    }
}

fn collect_derived_queries_from_twj<'a>(twj: &'a TableWithJoins, out: &mut Vec<&'a Query>) {
    collect_derived_queries_from_factor(&twj.relation, out);
    for join in &twj.joins {
        collect_derived_queries_from_factor(&join.relation, out);
    }
}

fn collect_expr_column_refs(expr: &Expr) -> Vec<(Option<String>, String)> {
    let mut refs = Vec::new();
    let _ = visit_expressions(expr, |node| {
        match node {
            Expr::Identifier(ident) => {
                refs.push((None, ident.value.clone()));
            }
            Expr::CompoundIdentifier(idents) if idents.len() >= 2 => {
                let n = idents.len();
                refs.push((Some(idents[n - 2].value.clone()), idents[n - 1].value.clone()));
            }
            _ => {}
        }
        ControlFlow::<()>::Continue(())
    });
    refs
}

fn split_top_level_and(expr: &Expr, out: &mut Vec<Expr>) {
    if let Expr::BinaryOp {
        left,
        op: sqlparser::ast::BinaryOperator::And,
        right,
    } = expr
    {
        split_top_level_and(left, out);
        split_top_level_and(right, out);
    } else if let Expr::Nested(inner) = expr {
        split_top_level_and(inner, out);
    } else {
        out.push(expr.clone());
    }
}

fn strip_table_qualifier_in_expr(expr: &Expr, qualifiers_lower: &HashSet<String>) -> Expr {
    let mut cloned = expr.clone();
    let _ = sqlparser::ast::visit_expressions_mut(&mut cloned, |node| {
        if let Expr::CompoundIdentifier(idents) = node {
            if idents.len() >= 2 {
                let n = idents.len();
                if qualifiers_lower.contains(&idents[n - 2].value.to_ascii_lowercase()) {
                    *node = Expr::Identifier(idents[n - 1].clone());
                }
            }
        }
        ControlFlow::<()>::Continue(())
    });
    cloned
}

fn is_plain_select_item(item: &SelectItem) -> bool {
    match item {
        SelectItem::Wildcard(_) | SelectItem::QualifiedWildcard(_, _) => true,
        SelectItem::UnnamedExpr(Expr::Identifier(_) | Expr::CompoundIdentifier(_)) => true,
        _ => false,
    }
}

fn select_has_group_by_or_distinct(select: &Select) -> bool {
    if select.distinct.is_some() || select.having.is_some() {
        return true;
    }
    match &select.group_by {
        GroupByExpr::All(_) => true,
        GroupByExpr::Expressions(exprs, _) => !exprs.is_empty(),
    }
}

struct TableAcc {
    database: Option<String>,
    schema: Option<String>,
    table_name: String,
    sql_table_ref: String,
    qualifiers: Vec<String>,
    qualifiers_lower: HashSet<String>,
    referenced_columns: Vec<String>,
    referenced_lower: HashSet<String>,
    has_select_star: bool,
    /// One entry per scope where this table appeared and had static single-table predicates.
    scope_static_clauses: Vec<String>,
    saw_scope_without_static_pred: bool,
}

struct DecomposeCtx {
    table_index_by_key: HashMap<(String, String), usize>,
    accs: Vec<TableAcc>,
    ambiguous_columns: Vec<String>,
    ambiguous_lower: HashSet<String>,
    has_complex_structure: bool,
}

impl DecomposeCtx {
    fn new() -> Self {
        Self {
            table_index_by_key: HashMap::new(),
            accs: Vec::new(),
            ambiguous_columns: Vec::new(),
            ambiguous_lower: HashSet::new(),
            has_complex_structure: false,
        }
    }

    fn record_col_ref(
        &mut self,
        qual: Option<String>,
        col: String,
        scope_qualifiers: &HashMap<String, usize>,
        scope_table_count: usize,
    ) {
        if let Some(q) = qual {
            if let Some(&idx) = scope_qualifiers.get(&q.to_ascii_lowercase()) {
                let acc = &mut self.accs[idx];
                if acc.referenced_lower.insert(col.to_ascii_lowercase()) {
                    acc.referenced_columns.push(col);
                }
                return;
            }
        } else if scope_table_count == 1 {
            if let Some(&idx) = scope_qualifiers.values().next() {
                let acc = &mut self.accs[idx];
                if acc.referenced_lower.insert(col.to_ascii_lowercase()) {
                    acc.referenced_columns.push(col);
                }
                return;
            }
        }
        if self.ambiguous_lower.insert(col.to_ascii_lowercase()) {
            self.ambiguous_columns.push(col);
        }
    }

    fn visit_select(&mut self, select: &Select, cte_names: &HashSet<String>, outer_query: Option<&Query>) {
        // Recurse into any derived tables in FROM
        for twj in &select.from {
            let mut derived = Vec::new();
            collect_derived_queries_from_twj(twj, &mut derived);
            if !derived.is_empty() {
                self.has_complex_structure = true;
            }
            for sub in derived {
                self.visit_query(sub, cte_names);
            }
        }

        let mut occurrences = Vec::new();
        let mut uses_cte = false;
        for twj in &select.from {
            collect_tables_from_twj(twj, cte_names, &mut occurrences, &mut uses_cte);
        }

        let mut scope_qualifiers: HashMap<String, usize> = HashMap::new();
        let mut scope_table_indices: Vec<usize> = Vec::new();
        let mut scope_seen_tables: HashSet<usize> = HashSet::new();

        for occ in &occurrences {
            let idx = if let Some(&existing) = self.table_index_by_key.get(&occ.table_key) {
                existing
            } else {
                let idx = self.accs.len();
                self.table_index_by_key.insert(occ.table_key.clone(), idx);
                self.accs.push(TableAcc {
                    database: occ.database.clone(),
                    schema: occ.schema.clone(),
                    table_name: occ.table_name.clone(),
                    sql_table_ref: occ.sql_table_ref.clone(),
                    qualifiers: Vec::new(),
                    qualifiers_lower: HashSet::new(),
                    referenced_columns: Vec::new(),
                    referenced_lower: HashSet::new(),
                    has_select_star: false,
                    scope_static_clauses: Vec::new(),
                    saw_scope_without_static_pred: false,
                });
                idx
            };
            let acc = &mut self.accs[idx];
            if acc.qualifiers_lower.insert(occ.qualifier_lower.clone()) {
                acc.qualifiers.push(occ.qualifier_ident.value.clone());
            }
            acc.qualifiers_lower.insert(occ.table_name.to_ascii_lowercase());
            scope_qualifiers.insert(occ.qualifier_lower.clone(), idx);
            scope_qualifiers.insert(occ.table_name.to_ascii_lowercase(), idx);
            if scope_seen_tables.insert(idx) {
                scope_table_indices.push(idx);
            }
        }

        if select_has_group_by_or_distinct(select)
            || select.projection.iter().any(|item| !is_plain_select_item(item))
        {
            self.has_complex_structure = true;
        }

        let scope_table_count = scope_table_indices.len();

        // 1. SELECT projection
        for item in &select.projection {
            match item {
                SelectItem::Wildcard(_) => {
                    for &idx in &scope_table_indices {
                        self.accs[idx].has_select_star = true;
                    }
                }
                SelectItem::QualifiedWildcard(kind, _) => {
                    if let sqlparser::ast::SelectItemQualifiedWildcardKind::ObjectName(obj_name) = kind {
                        if let (_, _, Some(qual)) = extract_name_parts(&obj_name.0) {
                            if let Some(&idx) = scope_qualifiers.get(&qual.to_ascii_lowercase()) {
                                self.accs[idx].has_select_star = true;
                            }
                        }
                    }
                }
                SelectItem::UnnamedExpr(expr)
                | SelectItem::ExprWithAlias { expr, .. }
                | SelectItem::ExprWithAliases { expr, .. } => {
                    for (q, c) in collect_expr_column_refs(expr) {
                        self.record_col_ref(q, c, &scope_qualifiers, scope_table_count);
                    }
                }
            }
        }

        // 2. JOIN ON / USING
        for twj in &select.from {
            for join in &twj.joins {
                match &join.join_operator {
                    sqlparser::ast::JoinOperator::Join(c)
                    | sqlparser::ast::JoinOperator::Inner(c)
                    | sqlparser::ast::JoinOperator::Left(c)
                    | sqlparser::ast::JoinOperator::LeftOuter(c)
                    | sqlparser::ast::JoinOperator::Right(c)
                    | sqlparser::ast::JoinOperator::RightOuter(c)
                    | sqlparser::ast::JoinOperator::FullOuter(c)
                    | sqlparser::ast::JoinOperator::CrossJoin(c)
                    | sqlparser::ast::JoinOperator::Semi(c)
                    | sqlparser::ast::JoinOperator::LeftSemi(c)
                    | sqlparser::ast::JoinOperator::RightSemi(c)
                    | sqlparser::ast::JoinOperator::Anti(c)
                    | sqlparser::ast::JoinOperator::LeftAnti(c)
                    | sqlparser::ast::JoinOperator::RightAnti(c)
                    | sqlparser::ast::JoinOperator::StraightJoin(c) => match c {
                        JoinConstraint::On(expr) => {
                            for (q, c_name) in collect_expr_column_refs(expr) {
                                self.record_col_ref(q, c_name, &scope_qualifiers, scope_table_count);
                            }
                        }
                        JoinConstraint::Using(obj_names) => {
                            for obj in obj_names {
                                if let (_, _, Some(col)) = extract_name_parts(&obj.0) {
                                    self.record_col_ref(None, col, &scope_qualifiers, scope_table_count);
                                }
                            }
                        }
                        _ => {}
                    },
                    _ => {}
                }
            }
        }

        // 3. WHERE + static single-table predicate fallback
        let mut scope_preds_by_table: HashMap<usize, Vec<String>> = HashMap::new();
        if let Some(where_expr) = &select.selection {
            for (q, c) in collect_expr_column_refs(where_expr) {
                self.record_col_ref(q, c, &scope_qualifiers, scope_table_count);
            }

            let mut conjuncts = Vec::new();
            split_top_level_and(where_expr, &mut conjuncts);
            for pred in conjuncts {
                let refs = collect_expr_column_refs(&pred);
                let mut target_idx: Option<usize> = None;
                let mut single_table_only = !refs.is_empty();
                for (q, _) in &refs {
                    let resolved = if let Some(qual) = q {
                        scope_qualifiers.get(&qual.to_ascii_lowercase()).copied()
                    } else if scope_table_count == 1 && !uses_cte {
                        scope_table_indices.first().copied()
                    } else {
                        None
                    };
                    match (target_idx, resolved) {
                        (_, None) => {
                            single_table_only = false;
                            break;
                        }
                        (None, Some(idx)) => target_idx = Some(idx),
                        (Some(prev), Some(idx)) if prev != idx => {
                            single_table_only = false;
                            break;
                        }
                        _ => {}
                    }
                }
                if single_table_only {
                    if let Some(idx) = target_idx {
                        let rewritten = strip_table_qualifier_in_expr(&pred, &self.accs[idx].qualifiers_lower);
                        scope_preds_by_table
                            .entry(idx)
                            .or_default()
                            .push(rewritten.to_string());
                    }
                }
            }
        }

        for &idx in &scope_table_indices {
            if let Some(preds) = scope_preds_by_table.get(&idx) {
                let clause = if preds.len() == 1 {
                    preds[0].clone()
                } else {
                    format!("({})", preds.join(" AND "))
                };
                self.accs[idx].scope_static_clauses.push(clause);
            } else {
                self.accs[idx].saw_scope_without_static_pred = true;
            }
        }

        // 4. GROUP BY, HAVING, ORDER BY
        if let GroupByExpr::Expressions(exprs, _) = &select.group_by {
            for expr in exprs {
                for (q, c) in collect_expr_column_refs(expr) {
                    self.record_col_ref(q, c, &scope_qualifiers, scope_table_count);
                }
            }
        }
        if let Some(having_expr) = &select.having {
            for (q, c) in collect_expr_column_refs(having_expr) {
                self.record_col_ref(q, c, &scope_qualifiers, scope_table_count);
            }
        }
        if let Some(order_by) = outer_query.and_then(|q| q.order_by.as_ref()) {
            if let sqlparser::ast::OrderByKind::Expressions(order_exprs) = &order_by.kind {
                for oe in order_exprs {
                    for (q, c) in collect_expr_column_refs(&oe.expr) {
                        self.record_col_ref(q, c, &scope_qualifiers, scope_table_count);
                    }
                }
            }
        }
    }

    fn visit_set_expr(&mut self, set_expr: &SetExpr, cte_names: &HashSet<String>, outer_query: Option<&Query>) {
        match set_expr {
            SetExpr::Select(select) => {
                self.visit_select(select, cte_names, outer_query);
            }
            SetExpr::SetOperation { left, right, .. } => {
                self.has_complex_structure = true;
                self.visit_set_expr(left, cte_names, None);
                self.visit_set_expr(right, cte_names, None);
            }
            SetExpr::Query(subquery) => {
                self.has_complex_structure = true;
                self.visit_query(subquery, cte_names);
            }
            _ => {}
        }
    }

    fn visit_query(&mut self, query: &Query, parent_ctes: &HashSet<String>) {
        let mut cte_names = parent_ctes.clone();
        if let Some(with) = &query.with {
            self.has_complex_structure = true;
            for cte in &with.cte_tables {
                // Visit CTE body with CTEs defined so far
                self.visit_query(&cte.query, &cte_names);
                cte_names.insert(cte.alias.name.value.to_ascii_lowercase());
            }
        }
        self.visit_set_expr(query.body.as_ref(), &cte_names, Some(query));
    }
}

pub fn analyze_test_sheet_sql_decomposition(
    sql: &str,
    database_type: Option<DatabaseType>,
) -> TestSheetSqlDecompositionPlan {
    let empty = TestSheetSqlDecompositionPlan {
        should_decompose: false,
        tables: Vec::new(),
        ambiguous_columns: Vec::new(),
    };

    let Some(query) = parse_single_query(sql, database_type) else {
        return empty;
    };

    let mut ctx = DecomposeCtx::new();
    ctx.visit_query(&query, &HashSet::new());

    if ctx.accs.is_empty() {
        return empty;
    }

    let should_decompose = ctx.accs.len() > 1 || ctx.has_complex_structure;
    if !should_decompose {
        return empty;
    }

    let tables = ctx
        .accs
        .into_iter()
        .map(|acc| {
            let fallback_sql = if acc.saw_scope_without_static_pred || acc.scope_static_clauses.is_empty() {
                format!("SELECT * FROM {}", acc.sql_table_ref)
            } else if acc.scope_static_clauses.len() == 1 {
                // Strip redundant outer parens if any
                let clause = acc.scope_static_clauses[0]
                    .strip_prefix('(')
                    .and_then(|s| s.strip_suffix(')'))
                    .unwrap_or(&acc.scope_static_clauses[0]);
                format!("SELECT * FROM {} WHERE {}", acc.sql_table_ref, clause)
            } else {
                format!(
                    "SELECT * FROM {} WHERE {}",
                    acc.sql_table_ref,
                    acc.scope_static_clauses.join(" OR ")
                )
            };
            TestSheetDecomposedTable {
                database: acc.database,
                schema: acc.schema,
                table_name: acc.table_name,
                sql_table_ref: acc.sql_table_ref,
                qualifiers: acc.qualifiers,
                referenced_columns: acc.referenced_columns,
                has_select_star: acc.has_select_star,
                fallback_sql,
            }
        })
        .collect();

    TestSheetSqlDecompositionPlan {
        should_decompose: true,
        tables,
        ambiguous_columns: ctx.ambiguous_columns,
    }
}

struct CorrelatedScope<'a> {
    select: &'a Select,
    cte_names: HashSet<String>,
    active_with: Option<&'a With>,
}

fn collect_correlated_scopes<'a>(
    query: &'a Query,
    parent_ctes: &HashSet<String>,
    parent_with: Option<&'a With>,
    out: &mut Vec<CorrelatedScope<'a>>,
) {
    let mut cte_names = parent_ctes.clone();
    let active_with = query.with.as_ref().or(parent_with);
    if let Some(with) = &query.with {
        for cte in &with.cte_tables {
            collect_correlated_scopes(&cte.query, &cte_names, parent_with, out);
            cte_names.insert(cte.alias.name.value.to_ascii_lowercase());
        }
    }
    collect_correlated_scopes_from_set_expr(query.body.as_ref(), &cte_names, active_with, out);
}

fn collect_correlated_scopes_from_set_expr<'a>(
    set_expr: &'a SetExpr,
    cte_names: &HashSet<String>,
    active_with: Option<&'a With>,
    out: &mut Vec<CorrelatedScope<'a>>,
) {
    match set_expr {
        SetExpr::Select(select) => {
            for twj in &select.from {
                let mut derived = Vec::new();
                collect_derived_queries_from_twj(twj, &mut derived);
                for sub in derived {
                    collect_correlated_scopes(sub, cte_names, active_with, out);
                }
            }
            out.push(CorrelatedScope {
                select,
                cte_names: cte_names.clone(),
                active_with,
            });
        }
        SetExpr::SetOperation { left, right, .. } => {
            collect_correlated_scopes_from_set_expr(left, cte_names, active_with, out);
            collect_correlated_scopes_from_set_expr(right, cte_names, active_with, out);
        }
        SetExpr::Query(subquery) => {
            collect_correlated_scopes(subquery, cte_names, active_with, out);
        }
        _ => {}
    }
}

pub fn build_test_sheet_correlated_table_sql(req: &TestSheetCorrelatedTableSqlRequest) -> Option<String> {
    if req.primary_keys.is_empty() {
        return None;
    }
    let query = parse_single_query(&req.sql, req.database_type)?;
    let mut scopes = Vec::new();
    collect_correlated_scopes(&query, &HashSet::new(), None, &mut scopes);

    let target_schema_lower = req.schema.as_deref().unwrap_or("").to_ascii_lowercase();
    let target_table_lower = req.table_name.to_ascii_lowercase();

    // First collect all qualifiers across all scopes to avoid outer alias collision.
    let mut all_existing_qualifiers = HashSet::new();
    let mut matched_scopes: Vec<(&CorrelatedScope, Vec<TableOccurrence>, bool)> = Vec::new();
    let mut sql_table_ref: Option<String> = None;

    for scope in &scopes {
        let mut occurrences = Vec::new();
        let mut uses_cte = false;
        for twj in &scope.select.from {
            collect_tables_from_twj(twj, &scope.cte_names, &mut occurrences, &mut uses_cte);
        }
        for occ in &occurrences {
            all_existing_qualifiers.insert(occ.qualifier_lower.clone());
        }
        let matching: Vec<TableOccurrence> = occurrences
            .into_iter()
            .filter(|occ| {
                occ.table_key.1 == target_table_lower
                    && (target_schema_lower.is_empty()
                        || occ.table_key.0.is_empty()
                        || occ.table_key.0 == target_schema_lower)
            })
            .collect();
        if !matching.is_empty() {
            if sql_table_ref.is_none() {
                sql_table_ref = Some(matching[0].sql_table_ref.clone());
            }
            matched_scopes.push((scope, matching, uses_cte));
        }
    }

    let sql_table_ref = sql_table_ref?;
    if matched_scopes.is_empty() {
        return None;
    }

    let mut outer_alias = "__dbx_t".to_string();
    let mut suffix = 1usize;
    while all_existing_qualifiers.contains(&outer_alias.to_ascii_lowercase()) {
        outer_alias = format!("__dbx_t_{suffix}");
        suffix += 1;
    }

    let mut exists_clauses = Vec::with_capacity(matched_scopes.len());
    for (scope, matching, uses_cte) in matched_scopes {
        let mut match_clauses = Vec::with_capacity(matching.len());
        for occ in &matching {
            let q = occ.qualifier_ident.to_string();
            let pk_eqs: Vec<String> = req
                .primary_keys
                .iter()
                .map(|pk| {
                    let q_pk = quote_ident(pk, req.database_type);
                    format!("{outer_alias}.{q_pk} = {q}.{q_pk}")
                })
                .collect();
            match_clauses.push(pk_eqs.join(" AND "));
        }
        let correlation = if match_clauses.len() == 1 {
            match_clauses.into_iter().next().unwrap()
        } else {
            format!("({})", match_clauses.join(" OR "))
        };

        let from_sql = scope
            .select
            .from
            .iter()
            .map(|t| t.to_string())
            .collect::<Vec<_>>()
            .join(", ");

        let inner_where = match &scope.select.selection {
            Some(orig_where) => format!("({correlation}) AND ({orig_where})"),
            None => correlation,
        };

        let with_prefix = if uses_cte {
            scope
                .active_with
                .map(|w| format!("{w} "))
                .unwrap_or_default()
        } else {
            String::new()
        };

        // If HAVING is present without GROUP BY (e.g., referencing SELECT aliases like START_TIME),
        // preserve the SELECT projection so HAVING alias resolution remains valid inside EXISTS.
        let has_having = scope.select.having.is_some();
        let select_list = if has_having {
            scope
                .select
                .projection
                .iter()
                .map(|p| p.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        } else {
            "1".to_string()
        };

        let group_by_sql = match &scope.select.group_by {
            GroupByExpr::All(_) => format!(" {}", scope.select.group_by),
            GroupByExpr::Expressions(exprs, _) if !exprs.is_empty() => format!(" {}", scope.select.group_by),
            _ => String::new(),
        };

        let having_sql = scope
            .select
            .having
            .as_ref()
            .map(|h| format!(" HAVING {h}"))
            .unwrap_or_default();

        exists_clauses.push(format!(
            "EXISTS ({with_prefix}SELECT {select_list} FROM {from_sql} WHERE {inner_where}{group_by_sql}{having_sql})"
        ));
    }

    Some(format!(
        "SELECT * FROM {sql_table_ref} {outer_alias} WHERE {}",
        exists_clauses.join(" OR ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decomposes_multi_table_join_and_collects_columns() {
        let sql = r#"
select
date_format(order_send_drivers.created_time, '%Y-%m') as create_month,
drivers.driver_nickname,
case
when order_send_drivers.order_confirmed_status = 0 then '未処理'
when order_send_drivers.order_confirmed_status = 1 then '受けない'
when order_send_drivers.order_confirmed_status = 2 then '受け付ける'
when order_send_drivers.order_confirmed_status = 3 then '受けない'
end as order_confirmed_status,
company.co_name
from
order_send_drivers
inner join orders on orders.order_id = order_send_drivers.order_id
inner join drivers on order_send_drivers.driver_id = drivers.driver_id
inner join company on drivers.co_id = company.co_id
inner join facilities on facilities.facility_id = orders.facility_id
where order_send_drivers.created_time >='2023-09-01 00:00:00' and company.co_type = 0 and facilities.facility_type <> 5
order by create_month,drivers.driver_id,order_confirmed_status
"#;

        let plan = analyze_test_sheet_sql_decomposition(sql, Some(DatabaseType::Mysql));
        assert!(plan.should_decompose);
        let names: Vec<&str> = plan.tables.iter().map(|t| t.table_name.as_str()).collect();
        assert_eq!(
            names,
            vec!["order_send_drivers", "orders", "drivers", "company", "facilities"]
        );

        let osd = &plan.tables[0];
        assert!(osd.referenced_columns.contains(&"created_time".to_string()));
        assert!(osd.referenced_columns.contains(&"order_confirmed_status".to_string()));
        assert!(osd.referenced_columns.contains(&"order_id".to_string()));
        assert!(osd.referenced_columns.contains(&"driver_id".to_string()));
        assert_eq!(
            osd.fallback_sql,
            "SELECT * FROM order_send_drivers WHERE created_time >= '2023-09-01 00:00:00'"
        );

        let orders = &plan.tables[1];
        assert!(orders.referenced_columns.contains(&"order_id".to_string()));
        assert!(orders.referenced_columns.contains(&"facility_id".to_string()));
        assert_eq!(orders.fallback_sql, "SELECT * FROM orders");

        let correlated_orders = build_test_sheet_correlated_table_sql(&TestSheetCorrelatedTableSqlRequest {
            sql: sql.to_string(),
            database_type: Some(DatabaseType::Mysql),
            schema: None,
            table_name: "orders".to_string(),
            primary_keys: vec!["order_id".to_string()],
        })
        .expect("correlated sql");
        assert!(correlated_orders.starts_with("SELECT * FROM orders __dbx_t WHERE EXISTS (SELECT 1 FROM "));
        assert!(correlated_orders.contains("__dbx_t.`order_id` = orders.`order_id`"));
        assert!(!correlated_orders.contains("ORDER BY"));
    }

    #[test]
    fn skips_simple_single_table_select() {
        let plan = analyze_test_sheet_sql_decomposition(
            "SELECT id, name FROM users WHERE active = 1 ORDER BY id",
            Some(DatabaseType::Mysql),
        );
        assert!(!plan.should_decompose);
    }

    #[test]
    fn decomposes_single_table_with_computed_expressions() {
        let plan = analyze_test_sheet_sql_decomposition(
            "SELECT date_format(created_time, '%Y-%m') AS m, count(*) FROM orders WHERE status = 1 GROUP BY m",
            Some(DatabaseType::Mysql),
        );
        assert!(plan.should_decompose);
        assert_eq!(plan.tables.len(), 1);
        assert_eq!(
            plan.tables[0].fallback_sql,
            "SELECT * FROM orders WHERE status = 1"
        );
    }

    #[test]
    fn decomposes_cte_with_union_all_and_preserves_with_in_exists() {
        let sql = r#"
WITH base_result AS (
 SELECT DISTINCT
 nd.NOTIFICATION_TYPE,
 nd.ORDER_ID,
 fac.FACILITY_TYPE,
 1 AS IS_ACCEPTABLE
 FROM notifications_driver nd
 INNER JOIN order_send_drivers osd ON osd.ORDER_ID = nd.ORDER_ID AND osd.DRIVER_ID = nd.DRIVER_ID
 INNER JOIN orders o ON o.ORDER_ID = nd.ORDER_ID
 LEFT JOIN facilities fac ON fac.FACILITY_ID = o.FACILITY_ID
 WHERE nd.DRIVER_ID = 'd303' AND o.ORDER_STATUS = 9
 UNION ALL
 SELECT DISTINCT
 nd.NOTIFICATION_TYPE,
 nd.ORDER_ID,
 fac.FACILITY_TYPE,
 0 AS IS_ACCEPTABLE
 FROM notifications_driver nd
 INNER JOIN order_send_drivers osd ON osd.ORDER_ID = nd.ORDER_ID AND osd.DRIVER_ID = nd.DRIVER_ID
 INNER JOIN orders o ON o.ORDER_ID = nd.ORDER_ID
 LEFT JOIN facilities fac ON fac.FACILITY_ID = o.FACILITY_ID
 WHERE nd.DRIVER_ID = 'd303' AND nd.RECEIVE_TIME >= CURDATE() - INTERVAL 1 DAY
),
page_result AS (
 SELECT b1.* FROM base_result b1 LIMIT 5 OFFSET 0
)
SELECT p.ORDER_ID, b2_o.ORDER_ID WAY_BACK_ORDER_ID
FROM page_result p
LEFT JOIN orders b2_o ON b2_o.FROM_ID = p.ORDER_ID
LEFT JOIN order_send_drivers b2_osd ON b2_osd.ORDER_ID = b2_o.ORDER_ID
"#;

        let plan = analyze_test_sheet_sql_decomposition(sql, Some(DatabaseType::Mysql));
        assert!(plan.should_decompose);
        let names: Vec<&str> = plan.tables.iter().map(|t| t.table_name.as_str()).collect();
        assert_eq!(
            names,
            vec!["notifications_driver", "order_send_drivers", "orders", "facilities"]
        );

        // notifications_driver appears in both UNION ALL branches of base_result
        let correlated_nd = build_test_sheet_correlated_table_sql(&TestSheetCorrelatedTableSqlRequest {
            sql: sql.to_string(),
            database_type: Some(DatabaseType::Mysql),
            schema: None,
            table_name: "notifications_driver".to_string(),
            primary_keys: vec!["ID".to_string()],
        })
        .expect("correlated nd");
        assert!(correlated_nd.contains(" OR EXISTS "));
        assert!(correlated_nd.contains("__dbx_t.`ID` = nd.`ID`"));

        // orders appears in base_result (2 branches) AND outer query (referencing page_result CTE)
        let correlated_orders = build_test_sheet_correlated_table_sql(&TestSheetCorrelatedTableSqlRequest {
            sql: sql.to_string(),
            database_type: Some(DatabaseType::Mysql),
            schema: None,
            table_name: "orders".to_string(),
            primary_keys: vec!["ORDER_ID".to_string()],
        })
        .expect("correlated orders");
        assert!(correlated_orders.contains("EXISTS (WITH base_result AS"));
        assert!(correlated_orders.contains("page_result"));
        assert!(correlated_orders.contains("__dbx_t.`ORDER_ID` = b2_o.`ORDER_ID`"));
        assert!(correlated_orders.contains("__dbx_t.`ORDER_ID` = o.`ORDER_ID`"));
    }

    #[test]
    fn preserves_projection_when_having_references_select_aliases() {
        let sql = r#"
SELECT DISTINCT
 o.ORDER_ID,
 DATE_FORMAT(o.ORDER_APPOINT_TIME, '%Y-%m-%d %H:%i') START_TIME,
 DATE_FORMAT(DATE_ADD(o.ORDER_APPOINT_TIME, INTERVAL o.ORDER_DURATION MINUTE), '%Y-%m-%d %H:%i') END_TIME
FROM order_send_drivers osd
INNER JOIN orders o ON o.ORDER_ID = osd.ORDER_ID
WHERE osd.DRIVER_ID = 'd303'
HAVING DATE_FORMAT(START_TIME, '%Y-%m-%d') >= '2026-11-29'
"#;
        let correlated = build_test_sheet_correlated_table_sql(&TestSheetCorrelatedTableSqlRequest {
            sql: sql.to_string(),
            database_type: Some(DatabaseType::Mysql),
            schema: None,
            table_name: "orders".to_string(),
            primary_keys: vec!["ORDER_ID".to_string()],
        })
        .expect("correlated having sql");
        assert!(correlated.contains("START_TIME"));
        assert!(correlated.contains("HAVING"));
        assert!(correlated.contains("__dbx_t.`ORDER_ID` = o.`ORDER_ID`"));
    }
}
