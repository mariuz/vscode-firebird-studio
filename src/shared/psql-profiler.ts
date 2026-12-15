import { MAX_SOURCE_CAST_LENGTH } from "./queries";

const NANOS_PER_MS = 1_000_000;

export interface RawProfStatementRow {
  STATEMENT_ID: number;
  PARENT_STATEMENT_ID?: number | null;
  STATEMENT_TYPE?: string | null;
  PACKAGE_NAME?: string | null;
  ROUTINE_NAME?: string | null;
  SQL_TEXT?: string | null;
}

export interface RawProfRequestRow {
  STATEMENT_ID: number;
  REQUEST_ID?: number | null;
  CALLER_STATEMENT_ID?: number | null;
  TOTAL_ELAPSED_TIME?: number | string | null;
}

export interface RawProfPsqlStatRow {
  STATEMENT_ID: number;
  LINE_NUM: number;
  COLUMN_NUM?: number | null;
  COUNTER?: number | string | null;
  MIN_ELAPSED_TIME?: number | string | null;
  MAX_ELAPSED_TIME?: number | string | null;
  TOTAL_ELAPSED_TIME?: number | string | null;
}

export interface ProfiledStatementSummary {
  statementId: number;
  parentStatementId: number | null;
  statementType: string;
  packageName: string;
  routineName: string;
  /** Human-readable display label, e.g. `PROCEDURE CALC_TOTALS` or `SELECT * FROM ORDERS...`. */
  label: string;
  sqlText: string;
  executions: number;
  totalElapsedMs: number;
  avgElapsedMs: number;
  sharePct: number;
}

export interface ProfiledPsqlLineSummary {
  statementId: number;
  statementType: string;
  packageName: string;
  routineName: string;
  routineDisplay: string;
  lineNum: number;
  columnNum: number;
  counter: number;
  totalElapsedMs: number;
  minElapsedMs: number;
  maxElapsedMs: number;
  avgElapsedMs: number;
  sharePct: number;
  /** Trimmed source text of this PSQL line when available from `RDB$PROCEDURE_SOURCE` / `RDB$TRIGGER_SOURCE` / `SQL_TEXT`. */
  sourceLine: string;
}

export interface ScriptProfileReport {
  profileId: number;
  totalElapsedMs: number;
  statements: ProfiledStatementSummary[];
  psqlLines: ProfiledPsqlLineSummary[];
}

function assertIntegerId(id: number, label: string): void {
  if (!Number.isInteger(id)) {
    throw new Error(`Invalid ${label}.`);
  }
}

export function profilerStatementsQuery(schemaPrefix: string, profileId: number): string {
  assertIntegerId(profileId, "profile id");
  return `SELECT STATEMENT_ID,
                 PARENT_STATEMENT_ID,
                 TRIM(STATEMENT_TYPE) AS STATEMENT_TYPE,
                 TRIM(PACKAGE_NAME) AS PACKAGE_NAME,
                 TRIM(ROUTINE_NAME) AS ROUTINE_NAME,
                 CAST(SQL_TEXT AS VARCHAR(${MAX_SOURCE_CAST_LENGTH}) CHARACTER SET UTF8) AS SQL_TEXT
            FROM ${schemaPrefix}PLG$PROF_STATEMENTS
           WHERE PROFILE_ID = ${profileId}
        ORDER BY STATEMENT_ID;`;
}

export function profilerRequestsQuery(schemaPrefix: string, profileId: number): string {
  assertIntegerId(profileId, "profile id");
  return `SELECT STATEMENT_ID,
                 REQUEST_ID,
                 CALLER_STATEMENT_ID,
                 TOTAL_ELAPSED_TIME
            FROM ${schemaPrefix}PLG$PROF_REQUESTS
           WHERE PROFILE_ID = ${profileId};`;
}

export function profilerPsqlStatsQuery(schemaPrefix: string, profileId: number): string {
  assertIntegerId(profileId, "profile id");
  return `SELECT STATEMENT_ID,
                 LINE_NUM,
                 COLUMN_NUM,
                 COUNTER,
                 MIN_ELAPSED_TIME,
                 MAX_ELAPSED_TIME,
                 TOTAL_ELAPSED_TIME
            FROM ${schemaPrefix}PLG$PROF_PSQL_STATS
           WHERE PROFILE_ID = ${profileId};`;
}

/**
 * Excludes `RDB$PROFILER`'s own control calls (`START_SESSION`, `FLUSH`, `FINISH_SESSION`, etc.),
 * which Firebird records inside the active session before `FINISH_SESSION` runs.
 */
export function isProfilerControlStatement(row: RawProfStatementRow): boolean {
  const pkg = (row.PACKAGE_NAME ?? "").trim().toUpperCase();
  if (pkg === "RDB$PROFILER") {
    return true;
  }
  const sql = (row.SQL_TEXT ?? "").trim().toUpperCase();
  if (!sql) {
    return false;
  }
  return (
    sql.includes("RDB$PROFILER.START_SESSION") ||
    sql.includes("RDB$PROFILER.FLUSH") ||
    sql.includes("RDB$PROFILER.FINISH_SESSION") ||
    sql.includes("RDB$PROFILER.CANCEL_SESSION")
  );
}

function nanosToMs(nanos: unknown): number {
  const n = Number(nanos);
  if (!Number.isFinite(n) || n <= 0) {
    return 0;
  }
  return n / NANOS_PER_MS;
}

function formatStatementLabel(
  statementType: string,
  packageName: string,
  routineName: string,
  sqlText: string,
  statementId: number
): string {
  if (routineName) {
    const qualified = packageName ? `${packageName}.${routineName}` : routineName;
    return statementType ? `${statementType} ${qualified}` : qualified;
  }
  const compact = sqlText.replace(/\s+/g, " ").trim();
  if (compact) {
    return compact.length > 72 ? compact.slice(0, 69) + "..." : compact;
  }
  return `${statementType || "STATEMENT"} #${statementId}`;
}

function extractLine(source: string | undefined, lineNum: number): string {
  if (!source || lineNum <= 0) {
    return "";
  }
  const lines = source.split(/\r?\n/);
  return (lines[lineNum - 1] ?? "").trim();
}

/**
 * Computes the 1-based editor line in an `ALTER PROCEDURE ... AS\n<body>` or `ALTER TRIGGER ...\n<body>`
 * scaffold that corresponds to `routineLineNum` (1-based within `<body>`).
 */
export function computeScaffoldTargetLine(scaffoldPrefixBeforeBody: string, routineLineNum: number): number {
  const prefixLines = scaffoldPrefixBeforeBody ? scaffoldPrefixBeforeBody.split(/\r?\n/).length - 1 : 0;
  return Math.max(1, prefixLines + Math.max(1, Math.floor(routineLineNum)));
}

/**
 * Aggregates raw `PLG$PROF_STATEMENTS`, `PLG$PROF_REQUESTS`, and `PLG$PROF_PSQL_STATS` rows into
 * ranked statement and PSQL-line summaries (hottest first).
 *
 * `routineSources` maps uppercase routine keys (e.g. `"PROCEDURE:CALC_TOTALS"`,
 * `"TRIGGER:TR_ORDERS_BI"`) to their catalog body text (`RDB$PROCEDURE_SOURCE` / `RDB$TRIGGER_SOURCE`)
 * so each PSQL line row carries its exact source text.
 */
export function buildScriptProfileReport(
  profileId: number,
  rawStatements: RawProfStatementRow[],
  rawRequests: RawProfRequestRow[],
  rawPsqlStats: RawProfPsqlStatRow[],
  routineSources: ReadonlyMap<string, string> = new Map()
): ScriptProfileReport {
  const userStatements = new Map<number, RawProfStatementRow>();
  for (const st of rawStatements) {
    if (!isProfilerControlStatement(st)) {
      userStatements.set(Number(st.STATEMENT_ID), st);
    }
  }

  // Aggregate requests by STATEMENT_ID
  const reqAgg = new Map<number, { count: number; elapsedNanos: number; isRoot: boolean }>();
  for (const req of rawRequests) {
    const stmtId = Number(req.STATEMENT_ID);
    if (!userStatements.has(stmtId)) {
      continue;
    }
    const cur = reqAgg.get(stmtId) ?? { count: 0, elapsedNanos: 0, isRoot: true };
    cur.count += 1;
    cur.elapsedNanos += Math.max(0, Number(req.TOTAL_ELAPSED_TIME) || 0);
    if (req.CALLER_STATEMENT_ID != null && userStatements.has(Number(req.CALLER_STATEMENT_ID))) {
      cur.isRoot = false;
    }
    reqAgg.set(stmtId, cur);
  }

  // Aggregate PSQL line stats by (STATEMENT_ID, LINE_NUM, COLUMN_NUM)
  const lineAgg = new Map<
    string,
    {
      statementId: number;
      lineNum: number;
      columnNum: number;
      counter: number;
      totalNanos: number;
      minNanos: number;
      maxNanos: number;
    }
  >();

  for (const row of rawPsqlStats) {
    const stmtId = Number(row.STATEMENT_ID);
    if (!userStatements.has(stmtId)) {
      continue;
    }
    const lineNum = Number(row.LINE_NUM) || 0;
    const colNum = Number(row.COLUMN_NUM) || 0;
    const key = `${stmtId}:${lineNum}:${colNum}`;
    const counter = Math.max(0, Number(row.COUNTER) || 0);
    const totalNanos = Math.max(0, Number(row.TOTAL_ELAPSED_TIME) || 0);
    const minNanos = Math.max(0, Number(row.MIN_ELAPSED_TIME) || 0);
    const maxNanos = Math.max(0, Number(row.MAX_ELAPSED_TIME) || 0);

    const existing = lineAgg.get(key);
    if (!existing) {
      lineAgg.set(key, {
        statementId: stmtId,
        lineNum,
        columnNum: colNum,
        counter,
        totalNanos,
        minNanos,
        maxNanos,
      });
    } else {
      existing.counter += counter;
      existing.totalNanos += totalNanos;
      existing.minNanos = existing.minNanos === 0 ? minNanos : Math.min(existing.minNanos, minNanos || existing.minNanos);
      existing.maxNanos = Math.max(existing.maxNanos, maxNanos);
    }
  }

  // Total wall-clock profiled time: sum root requests (so nested routine calls are not double-counted
  // in the headline total); fall back to max statement elapsed if every request had a caller.
  let rootElapsedMs = 0;
  let maxStmtMs = 0;
  for (const [, agg] of reqAgg) {
    const ms = nanosToMs(agg.elapsedNanos);
    if (ms > maxStmtMs) {
      maxStmtMs = ms;
    }
    if (agg.isRoot) {
      rootElapsedMs += ms;
    }
  }
  const totalElapsedMs = rootElapsedMs > 0 ? rootElapsedMs : maxStmtMs;

  const statements: ProfiledStatementSummary[] = [];
  for (const [stmtId, st] of userStatements) {
    const statementType = (st.STATEMENT_TYPE ?? "BLOCK").trim().toUpperCase();
    const packageName = (st.PACKAGE_NAME ?? "").trim();
    const routineName = (st.ROUTINE_NAME ?? "").trim();
    const sqlText = (st.SQL_TEXT ?? "").trim();
    const agg = reqAgg.get(stmtId);
    const executions = agg?.count ?? 0;
    const stmtMs = nanosToMs(agg?.elapsedNanos ?? 0);
    const avgElapsedMs = executions > 0 ? stmtMs / executions : 0;
    const sharePct = totalElapsedMs > 0 ? Math.min(100, (stmtMs / totalElapsedMs) * 100) : 0;

    statements.push({
      statementId: stmtId,
      parentStatementId: st.PARENT_STATEMENT_ID != null ? Number(st.PARENT_STATEMENT_ID) : null,
      statementType,
      packageName,
      routineName,
      label: formatStatementLabel(statementType, packageName, routineName, sqlText, stmtId),
      sqlText,
      executions,
      totalElapsedMs: stmtMs,
      avgElapsedMs,
      sharePct,
    });
  }
  statements.sort((a, b) => b.totalElapsedMs - a.totalElapsedMs || a.statementId - b.statementId);

  const totalPsqlMs = Array.from(lineAgg.values()).reduce((sum, l) => sum + nanosToMs(l.totalNanos), 0);
  const psqlDenominator = totalElapsedMs > 0 ? totalElapsedMs : totalPsqlMs;

  const psqlLines: ProfiledPsqlLineSummary[] = [];
  for (const item of lineAgg.values()) {
    const st = userStatements.get(item.statementId)!;
    const statementType = (st.STATEMENT_TYPE ?? "BLOCK").trim().toUpperCase();
    const packageName = (st.PACKAGE_NAME ?? "").trim();
    const routineName = (st.ROUTINE_NAME ?? "").trim();
    const sqlText = (st.SQL_TEXT ?? "").trim();

    const sourceKey = `${statementType}:${routineName.toUpperCase()}`;
    const bodySource = routineName ? routineSources.get(sourceKey) : sqlText;
    const sourceLine = extractLine(bodySource ?? sqlText, item.lineNum);

    const totalMs = nanosToMs(item.totalNanos);
    const minMs = nanosToMs(item.minNanos);
    const maxMs = nanosToMs(item.maxNanos);
    const avgMs = item.counter > 0 ? totalMs / item.counter : 0;
    const sharePct = psqlDenominator > 0 ? Math.min(100, (totalMs / psqlDenominator) * 100) : 0;
    const routineDisplay = routineName
      ? (packageName ? `${packageName}.${routineName}` : routineName)
      : formatStatementLabel(statementType, packageName, routineName, sqlText, item.statementId);

    psqlLines.push({
      statementId: item.statementId,
      statementType,
      packageName,
      routineName,
      routineDisplay,
      lineNum: item.lineNum,
      columnNum: item.columnNum,
      counter: item.counter,
      totalElapsedMs: totalMs,
      minElapsedMs: minMs,
      maxElapsedMs: maxMs,
      avgElapsedMs: avgMs,
      sharePct,
      sourceLine,
    });
  }
  psqlLines.sort((a, b) => b.totalElapsedMs - a.totalElapsedMs || b.counter - a.counter);

  return {
    profileId,
    totalElapsedMs,
    statements,
    psqlLines,
  };
}
