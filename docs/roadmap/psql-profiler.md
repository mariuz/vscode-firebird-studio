# SQL & PSQL Script Profiler (`RDB$PROFILER`, Firebird 5.0+)

> Inspired by `vscode-mssql` 1.48.0's *Query Performance Dashboard*, adapted to Firebird's actual engine architecture.

## Context & Premise Check

SQL Server has a persistent *Query Store* with historical plan snapshots and plan forcing; Firebird has neither. What Firebird **5.0 and newer** ships instead is the built-in `Default_Profiler` plugin exposed through the `RDB$PROFILER` system package, which records nanosecond-resolution timings across:

- **`PLG$PROF_STATEMENTS`** — every compiled DSQL block, `EXECUTE BLOCK`, stored `PROCEDURE`, stored `FUNCTION`, and fired `TRIGGER` touched during the session (`STATEMENT_ID`, `PARENT_STATEMENT_ID`, `STATEMENT_TYPE`, `PACKAGE_NAME`, `ROUTINE_NAME`, `SQL_TEXT`).
- **`PLG$PROF_REQUESTS`** — invocation counts and `TOTAL_ELAPSED_TIME` (nanoseconds) per compiled unit, plus caller/callee relationships (`CALLER_STATEMENT_ID`).
- **`PLG$PROF_PSQL_STATS`** — **line-by-line and column-by-column PSQL execution counters** (`LINE_NUM`, `COLUMN_NUM`, `COUNTER`, `MIN_ELAPSED_TIME`, `MAX_ELAPSED_TIME`, `TOTAL_ELAPSED_TIME`), seeing *inside* stored procedures, functions, triggers, and `EXECUTE BLOCK` bodies.

## Session Lifecycle & Invariants

Every lesson already verified live for `ActualPlan` (`src/shared/actual-plan.ts`) applies here:

1. **Engine version gate (`>= 5`)**: `RDB$PROFILER` does not exist on Firebird 3.0 or 4.0. Gated upfront via `isProfilerSupported(majorVersion)`.
2. **Firebird 6.0 SQL schema prefix**: Firebird 5.0 creates `PLG$PROF_*` unqualified; Firebird 6.0 places them in `PLG$PROFILER.PLG$PROF_*` (`profilerSchemaPrefix(majorVersion)`).
3. **Single dedicated attachment, sequential queries**: `RDB$PROFILER` is attachment-scoped. `START_SESSION`, the user's script statements, `FLUSH`, `FINISH_SESSION(FALSE)`, the harvest `SELECT`s, and the cleanup `DELETE` all execute sequentially on one checked-out connection.
4. **Stop before reading**: `FINISH_SESSION(FALSE)` runs immediately after `FLUSH` and *before* reading `PLG$PROF_*`, so the diagnostic `SELECT`s do not profile themselves.
5. **Filtering profiler control noise**: `START_SESSION` profiles its own wrapper `SELECT` and `RDB$PROFILER.*` routine calls (`PACKAGE_NAME = 'RDB$PROFILER'`). `isProfilerControlStatement()` strips those frames before computing percentages.
6. **Zero left-behind database rows**: `DELETE FROM [PLG$PROFILER.]PLG$PROF_SESSIONS WHERE PROFILE_ID = <id>` runs in `finally`, cascading to every child table.

## Source Correlation & Click-to-Jump

- **`BLOCK` statements** carry their own `SQL_TEXT` and correspond to statements in the user's editor script; clicking a `BLOCK` statement or PSQL line jumps directly to that statement + line in the source editor.
- **`PROCEDURE` and `TRIGGER` routines** record `LINE_NUM` 1-based relative to `RDB$PROCEDURE_SOURCE` / `RDB$TRIGGER_SOURCE`. During harvest, the profiler fetches the routine body once per distinct routine so the **Hottest PSQL Lines** table renders the exact offending PSQL line inline, and clicking a row opens the routine's `ALTER PROCEDURE` / `ALTER TRIGGER` buffer positioned directly on `headerLines + LINE_NUM`.
