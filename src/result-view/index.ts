import { Disposable, window, workspace } from "vscode";
import { TextDecoder } from "util";
import { join } from "path";
import * as fs from "fs";
import * as path from "path";

import { QueryResultsView, Message, WebviewLocation } from "./queryResultsView";
import { BatchResult, Driver, extractTableNames } from "../shared/driver";
import { analyzePaging, buildPagedQuery, wholeTableSelect } from "../shared/sql-analysis";
import { getEngineMajorVersion } from "../shared/engine-version";
import { Global } from "../shared/global";
import { getPrimaryKeyColumnsQuery, buildFilteredTableQuery, ColumnFilter, ColumnSort } from "../shared/queries";
import { RowChange, buildStatementForChange } from "../shared/row-edit";
import { interpretPlanText, PlanInterpretation, extractNaturalScanTables, IndexMetadataRow } from "../shared/plan-parser";
import { ActualPlanNode } from "../shared/actual-plan";
import { logger } from "../logger/logger";
import { getOptions } from "../config";
import { ConnectionOptions } from "../interfaces";
import { getConnectionLabel } from "../shared/utils";
import { resultsPanelTitle } from "./results-title";
import { buildXlsxWorkbook } from "../shared/xlsx-writer";
import {
  EditorResultsCache,
  MultiResultsLayout,
  normalizeMultiResultsLayout,
  shouldSwitchResultsForEditor,
} from "./multi-results";

type ActualPlanResult = { nodes: ActualPlanNode[] } | { error: string };

type ResultSet = Array<any>;

/** Shape of a single result-set payload sent to the webview. */
export interface PreparedResultSet {
  /** Truncated to ~80 chars — display-only, used for the batch tab label. */
  sql: string;
  /** Untruncated statement text, used by the "🤖 Analyze" button so a long query isn't cut off mid-clause for the AI prompt. */
  fullSql: string;
  tableHeader: { title: string }[];
  tableBody: string[][];
  rowCount: number;
  durationMs: number;
  /** Epoch milliseconds the statement was sent — the Messages pane's clock column. */
  startedAt?: number;
  /** Firebird `MON$ATTACHMENT_ID` (`CURRENT_CONNECTION`) of the session that ran this statement, when known. */
  attachmentId?: number;
  message?: string;
  error?: string;
  /**
   * Where the failure is, in the source the batch was run from — `{ line, column }`, 1-based, and
   * already mapped onto the document when the run came from one (see extension.ts#runSqlBatch).
   * Present only alongside `error`.
   */
  errorPosition?: { line: number; column: number };
  /** Table name auto-detected from the statement's FROM clause, pre-filled for row editing. */
  editableTable?: string;
  /**
   * Set when the server returned more rows than `firebird.maxResultRows` and the extra ones were
   * dropped before reaching the webview. Carries the *original* row count so the grid can say how
   * much is missing rather than just that something is.
   */
  truncatedFrom?: number;
  /**
   * Set when rows were dropped but the total is *not* known — the statement asked the server for
   * one row more than it displays, so all that can be said is that there are more. Distinct from
   * `truncatedFrom` on purpose: reporting the probe's count as a total would be a lie.
   */
  moreRows?: boolean;
  /**
   * Set when rows were dropped because the serialized payload exceeded `firebird.maxResultBytes`
   * rather than (or in addition to) `firebird.maxResultRows`.
   */
  truncatedByBytes?: boolean;
  /** Present when this result can be re-issued as a window of itself (docs/roadmap/large-result-sets.md, phase 2). */
  paging?: PagingInfo;
}

/** What the grid needs to offer a server-side pager. */
export interface PagingInfo {
  /** The statement to re-issue, without any window clause of its own. */
  sql: string;
  /** Rows per page — `firebird.maxResultRows`, the same number that bounded the first page. */
  pageSize: number;
  /** Row offset of the page currently displayed. */
  offset: number;
  /** Whether a further page exists. Known without a COUNT(*) — see {@link ResultView.handleFetchPage}. */
  hasMore: boolean;
  /**
   * Whether the statement has a top-level ORDER BY. Without one, Firebird is free to return rows
   * in any order, so two pages of the same query may overlap or skip rows — the grid says so
   * rather than presenting the pages as a window onto a stable set.
   */
  ordered: boolean;
  /**
   * The table to re-query when filtering or sorting is pushed down, set only when the statement is
   * a plain whole-table SELECT. Anything else keeps plain paging: rewriting `SELECT ID FROM T
   * WHERE X > 5` as `SELECT * FROM T WHERE …` would silently drop the user's own predicate.
   */
  filterTable?: string;
}

/** Payload for the "applyChanges" message sent from the webview's edit toolbar. */
interface ApplyChangesRequest {
  requestId: string;
  tableName: string;
  columns: string[];
  changes: RowChange[];
}

/** Payload for the "analyzeResults" message sent from the webview's "🤖 Analyze" button. */
export interface AnalyzeResultsRequest {
  sql: string;
  headers: string[];
  rows: string[][];
}

/**
 * Payload for the "analyzePlan" message. Sent by both this webview's "Query Plan" tab (`sql`
 * always known -- the tab only exists alongside a specific statement) and, via the same
 * EventEmitter base, QueryPlanView's standalone panel (`sql` often unset -- see its own emit call
 * for why), so `sql` is optional here rather than required.
 */
export interface AnalyzePlanRequest {
  sql?: string;
  plan: string;
}

/**
 * Payload for the "revealStatement" message — a click on a failed statement's reported line.
 * Already document coordinates, 1-based, because extension.ts mapped them before the results were
 * handed over; the webview only echoes back what it was given.
 */
export interface RevealStatementRequest {
  line: number;
  column: number;
}

/** Payload for the "viewTableDiagram" message sent from the webview's "🗺 View Table Diagram" button. */
export interface ViewTableDiagramRequest {
  tableName: string;
  /** The connection the result came from, so the diagram opens on that database. */
  connection?: ConnectionOptions;
}

export default class ResultView extends QueryResultsView implements Disposable {
  private resultSet?: ResultSet;
  /**
   * The connection the rows on screen came from. Every follow-up query this panel makes (paging,
   * primary-key lookup, plans, Edit Data's Apply) runs on it explicitly.
   *
   * Those calls used to pass no connection, so the driver resolved one from `Global.activeConnection`.
   * That is the *focused editor's* connection, and while the results webview has focus there is no
   * focused text editor, so it fell back to the window-wide connection: whichever was picked last.
   * With two editors bound to two databases, applying an edit to a result from the first could run
   * the UPDATE against the second.
   */
  private resultConnection?: ConnectionOptions;
  private resultTableName?: string;
  /** The statement behind `resultSet`, when the caller knows it — see {@link display}. */
  private resultSql?: string;
  private probedForMore = false;
  private batchResults?: PreparedResultSet[];
  /** Whether a failed statement's line can be clicked back to its source — see {@link displayBatch}. */
  private revealable = false;
  private recordsPerPage!: string;
  /**
   * When true the webview will automatically enable edit mode as soon as the data loads.
   * Set by {@link displayEditable} (the "Edit Data" entry point); cleared on every other display().
   */
  private autoEdit = false;
  /** Keyed by statement SQL text, so switching back to an already-viewed "Query Plan" tab (or
   *  another statement that happens to share identical SQL) doesn't re-fetch. Cleared on every
   *  new display()/displayBatch() — a fresh set of results means any cached plan is stale. */
  private planCache = new Map<string, PlanInterpretation>();
  /** Same idea as planCache, for the "Actual Plan" tab (phase 3) — also avoids re-running the
   *  query (a real re-execution, not just a re-fetch) every time the user switches back to it. */
  private actualPlanCache = new Map<string, ActualPlanResult>();
  private pendingCompletionSound?: { hasError: boolean; soundFileData?: string };
  private currentDocumentUri?: string;
  private pinned = false;
  private followOverride?: boolean;
  private layoutOverride?: MultiResultsLayout;
  private editorSnapshots = new EditorResultsCache<{
    batchResults: PreparedResultSet[];
    recordsPerPage: string;
    revealable: boolean;
    connection?: ConnectionOptions;
  }>(8);

  constructor(private extensionPath: string) {
    super("resultview", "Firebird Query Results", "table");
    // Matches the view id contributed under `firebird-results-panel` in package.json. The view
    // itself is `when`-gated on the same setting read below, so a user on the default never sees an
    // extra Panel tab; this only says which id to reveal if they do turn it on.
    this.panelViewId = "firebird.queryResultsPanel";
  }

  /**
   * Triggers an in-process query completion audio cue when `firebird.query.playCompletionSound` is enabled.
   * If a custom audio file is specified via `firebird.query.completionSoundFile`, it is read and transferred
   * as base64 data; otherwise the results webview synthesizes a Web Audio chime directly.
   */
  public triggerCompletionSound(hasError = false): void {
    const { playCompletionSound, completionSoundFile } = getOptions();
    if (!playCompletionSound) {
      return;
    }

    try {
      if (typeof (window as any).playAudioCue === "function") {
        (window as any).playAudioCue(hasError ? "error" : "taskCompleted");
      }
    } catch {
      // ignore
    }

    let soundFileData: string | undefined;
    const soundFile = completionSoundFile?.trim();
    if (soundFile && soundFile !== "default") {
      try {
        if (fs.existsSync(soundFile)) {
          const buffer = fs.readFileSync(soundFile);
          const ext = path.extname(soundFile).toLowerCase();
          const mime = ext === ".mp3" ? "audio/mpeg" : (ext === ".ogg" ? "audio/ogg" : "audio/wav");
          soundFileData = `data:${mime};base64,${buffer.toString("base64")}`;
        }
      } catch (err: any) {
        logger.warn(`Failed to read completionSoundFile "${soundFile}": ${err?.message ?? err}`);
      }
    }

    if (this.webview) {
      this.send({
        command: "playCompletionSound",
        data: { hasError, soundFileData }
      });
    } else {
      this.pendingCompletionSound = { hasError, soundFileData };
    }
  }

  /**
   * Read per `show()` rather than cached, so changing the setting takes effect on the next query
   * instead of the next window. A results view already open stays where it is — the two hosts are
   * different objects and a live webview cannot be moved between them.
   */
  protected preferredLocation(): WebviewLocation {
    return getOptions().queryResultsLocation;
  }

  /**
   * Records which connection the incoming result came from, and titles the panel after it.
   * Callers that know the connection pass it. The fallback reads the active connection at display
   * time, which is right for every caller that displays as soon as its query returns.
   */
  private labelWith(connection: ConnectionOptions | undefined): void {
    this.resultConnection = connection ?? Global.activeConnection;
    const { title, description } = resultsPanelTitle(this.resultConnection);
    this.setHostTitle(title, description);
  }

  /**
   * Display a single (legacy) result set. `tableName`, when known, pre-fills row editing.
   *
   * `source` describes where the rows came from, for callers that build their own statement:
   * `sql` is that statement *without* any row limit, so the pager can re-issue it as a window, and
   * `probedForMore` says the caller asked for one row more than the cap allows — which is the only
   * way this path can tell "exactly a capful of rows" from "a capful, and there are more".
   */
  display(
    resultSet: any,
    recordsPerPage: string,
    tableName?: string,
    source?: { sql?: string; probedForMore?: boolean; connection?: ConnectionOptions }
  ) {
    this.labelWith(source?.connection);
    this.resultSet = resultSet;
    this.resultTableName = tableName;
    this.resultSql = source?.sql;
    this.probedForMore = source?.probedForMore === true;
    this.batchResults = undefined;
    this.recordsPerPage = recordsPerPage;
    this.autoEdit = false;
    this.planCache.clear();
    this.actualPlanCache.clear();
    this.triggerCompletionSound(false);
    this.show(join(this.extensionPath, "src", "result-view", "htmlContent", "index.html"));
  }

  /**
   * Like {@link display}, but opens the grid with row-editing already enabled.
   *
   * Used by the "Edit Data" tree-context command (`firebird.table.editData`). The webview receives
   * `autoEdit: true` in the `message` payload and simulates a click on the "Enable Editing" button
   * as soon as the data renders, so the user lands in edit mode without an extra click.
   */
  displayEditable(
    resultSet: any,
    recordsPerPage: string,
    tableName: string,
    source?: { sql?: string; probedForMore?: boolean; connection?: ConnectionOptions }
  ) {
    this.display(resultSet, recordsPerPage, tableName, source);
    this.autoEdit = true;
  }

  /**
   * Display results from a batch run (multiple statements).
   *
   * `revealable` says the batch came from a document that is still open, so a failed statement's
   * reported line can be a link back to it. Bookmarks and history re-runs pass nothing: their SQL
   * has no place in an editor to jump to, and offering a dead link is worse than printing the
   * line plainly.
   *
   * `connection` is the connection the batch *ran on*, captured by the caller when the run
   * started. Reading the active connection here instead would mislabel a long run if the user
   * switched editors while it ran.
   */
  displayBatch(
    batchResults: BatchResult[],
    recordsPerPage: string,
    revealable = false,
    connection?: ConnectionOptions,
    documentUri?: string
  ) {
    this.labelWith(connection);
    this.currentDocumentUri = documentUri;
    this.revealable = revealable;
    this.batchResults = batchResults.map(r => this.prepareBatchResult(r));
    this.resultSet = undefined;
    this.recordsPerPage = recordsPerPage;
    this.planCache.clear();
    this.actualPlanCache.clear();
    if (documentUri) {
      this.editorSnapshots.set(documentUri, {
        batchResults: this.batchResults,
        recordsPerPage,
        revealable,
        connection: this.resultConnection,
      });
    }
    const hasError = batchResults.some(r => !!r.error);
    this.triggerCompletionSound(hasError);
    this.show(join(this.extensionPath, "src", "result-view", "htmlContent", "index.html"));
  }

  /**
   * Called when the focused text editor changes. When "Follow Active Editor" is enabled and the
   * results panel is open and unpinned, restores the newly focused editor's cached results without
   * re-executing any SQL.
   */
  public notifyActiveEditorChanged(documentUri: string | undefined): boolean {
    const followActiveEditor = this.followOverride ?? getOptions().followActiveEditor;
    const shouldSwitch = shouldSwitchResultsForEditor({
      isViewOpen: Boolean(this.webview),
      followActiveEditor,
      isPinned: this.pinned,
      activeDocumentUri: documentUri,
      currentDocumentUri: this.currentDocumentUri,
      hasCachedSnapshot: this.editorSnapshots.has(documentUri),
    });
    if (!shouldSwitch || !documentUri) {
      return false;
    }
    const snap = this.editorSnapshots.get(documentUri);
    if (!snap) {
      return false;
    }
    this.currentDocumentUri = documentUri;
    this.labelWith(snap.connection);
    this.batchResults = snap.batchResults;
    this.resultSet = undefined;
    this.recordsPerPage = snap.recordsPerPage;
    this.revealable = snap.revealable;
    this.planCache.clear();
    this.actualPlanCache.clear();
    void this.sendData();
    return true;
  }

  public retargetDocumentResults(fromUri: string, toUri: string): void {
    this.editorSnapshots.retarget(fromUri, toUri);
    if (this.currentDocumentUri === fromUri) {
      this.currentDocumentUri = toUri;
    }
  }

  public evictDocumentResults(documentUri: string): void {
    this.editorSnapshots.delete(documentUri);
  }

  handleMessage(message: Message): void {
    if (message.command === "getData") {
      void this.sendData();
      return;
    }

    if (message.command === "fetchPage") {
      void this.handleFetchPage(message.data as { requestId: string; sql: string; offset: number });
      return;
    }

    if (message.command === "getPrimaryKey") {
      this.handleGetPrimaryKey(message.data as { requestId: string; tableName: string });
      return;
    }

    if (message.command === "applyChanges") {
      this.handleApplyChanges(message.data as ApplyChangesRequest);
      return;
    }

    if (message.command === "revealStatement") {
      // Same EventEmitter delegation as "analyzeResults" below: this class has no idea which
      // document the batch came from, and extension.ts — which chose the text that was run — does.
      this.emit("revealStatement", message.data as RevealStatementRequest);
      return;
    }

    if (message.command === "analyzeResults") {
      // Delegated to extension.ts (which owns the Copilot/schema-provider wiring) via this
      // EventEmitter base class, the same way this whole class avoids depending on src/copilot
      // directly.
      this.emit("analyzeResults", message.data as AnalyzeResultsRequest);
      return;
    }

    if (message.command === "getQueryPlan") {
      this.handleGetQueryPlan(message.data as { requestId: string; sql: string });
      return;
    }

    if (message.command === "analyzePlan") {
      // Same delegation pattern as "analyzeResults" above -- the "🤖 Analyze" button inside a
      // "Query Plan" tab (phase 6, docs/roadmap/query-plan-visualizer.md).
      this.emit("analyzePlan", message.data as AnalyzePlanRequest);
      return;
    }

    if (message.command === "getActualPlan") {
      this.handleGetActualPlan(message.data as { requestId: string; sql: string });
      return;
    }

    if (message.command === "viewTableDiagram") {
      // "🗺 View Table Diagram" (docs/roadmap/query-results-enhancements.md, phase 5). Delegated
      // to extension.ts, the same as "analyzeResults"/"analyzePlan" above -- it owns the shared
      // SchemaDesigner instance, and this view only ever knows a table *name*, not a
      // ConnectionOptions to open it against (that comes from Global.activeConnection on the
      // extension-host side, the same source row editing's own applyChanges() already resolves
      // its connection from).
      this.emit("viewTableDiagram", { ...(message.data as ViewTableDiagramRequest), connection: this.resultConnection });
      return;
    }

    if (message.command === "exportXlsx") {
      void this.handleExportXlsx(
        message.data as { headers?: string[]; rows?: Array<Array<string | null>> }
      );
      return;
    }

    if (message.command === "setMultiResultsState") {
      const payload = message.data as {
        pinned?: boolean;
        followActiveEditor?: boolean;
        layout?: string;
      };
      if (typeof payload?.pinned === "boolean") {
        this.pinned = payload.pinned;
      }
      if (typeof payload?.followActiveEditor === "boolean") {
        this.followOverride = payload.followActiveEditor;
      }
      if (payload?.layout !== undefined) {
        this.layoutOverride = normalizeMultiResultsLayout(payload.layout);
      }
      return;
    }
  }

  private async handleExportXlsx(data: {
    headers?: string[];
    rows?: Array<Array<string | null>>;
  }): Promise<void> {
    const headers = Array.isArray(data?.headers) ? data.headers : [];
    const rows = Array.isArray(data?.rows) ? data.rows : [];
    if (headers.length === 0) {
      logger.showError("There are no columns to export.");
      return;
    }
    const target = await window.showSaveDialog({
      title: "Export Query Results to Excel (.xlsx)",
      filters: { "Excel Workbook": ["xlsx"], "All files": ["*"] },
    });
    if (!target) {
      return;
    }
    try {
      const xlsx = buildXlsxWorkbook(headers, rows, {
        sheetName: this.resultTableName || "Query Results",
      });
      await workspace.fs.writeFile(target, xlsx);
      logger.showInfo(`Exported ${rows.length} row(s) to ${target.fsPath}`);
    } catch (err: any) {
      logger.error(`Excel export failed: ${err?.message ?? err}`);
      logger.showError(`Could not export Excel workbook: ${err?.message ?? err}`);
    }
  }

  /**
   * Builds the webview's initial payload, including whether each result can be paged.
   *
   * Async only because of the engine-version probe — OFFSET/FETCH is Firebird 3+, and asking is
   * cheaper and more honest than assuming. The probe is cached per connection, so this costs a
   * round trip once.
   */
  private async sendData(): Promise<void> {
    const {
      shortcuts, resultsFontSize, resultsFontFamily, maxResultRows,
      messagesDefaultOpen, messagesIncludeTimestamps,
      freezeFirstColumnByDefault, showBatchMessages, highlightNullValues,
      multiResultsLayout, followActiveEditor,
    } = getOptions();
    const effectiveLayout = this.layoutOverride ?? multiResultsLayout;
    const effectiveFollow = this.followOverride ?? followActiveEditor;
    const engineMajor = await this.engineMajorVersion();

    if (this.batchResults) {
      const results = this.batchResults.map(r => ({
        ...r,
        paging: buildPagingInfo(r.fullSql, engineMajor, maxResultRows, r.truncatedFrom != null || r.moreRows === true),
      }));
      this.send({
        command: "batchData",
        data: {
          results, recordsPerPage: this.recordsPerPage, shortcuts, resultsFontSize, resultsFontFamily,
          revealable: this.revealable, messagesDefaultOpen, messagesIncludeTimestamps,
          freezeFirstColumnByDefault, showBatchMessages, highlightNullValues,
          multiResultsLayout: effectiveLayout,
          followActiveEditor: effectiveFollow,
          pinned: this.pinned,
        },
      });
    } else if (!this.resultSet) {
      this.send({
        command: "message",
        data: {
          tableHeader: [], tableBody: [], recordsPerPage: this.recordsPerPage, shortcuts,
          resultsFontSize, resultsFontFamily, freezeFirstColumnByDefault, highlightNullValues,
        },
      });
    } else {
      const prepared = this.getPreparedResults();
      this.send({
        command: "message",
        data: {
          ...prepared,
          editableTable: this.resultTableName,
          autoEdit: this.autoEdit,
          shortcuts,
          resultsFontSize,
          resultsFontFamily,
          freezeFirstColumnByDefault,
          highlightNullValues,
          paging: buildPagingInfo(
            this.resultSql,
            engineMajor,
            maxResultRows,
            prepared.truncatedFrom != null || prepared.moreRows === true
          ),
        },
      });
    }

    if (this.pendingCompletionSound) {
      this.send({
        command: "playCompletionSound",
        data: this.pendingCompletionSound,
      });
      this.pendingCompletionSound = undefined;
    }
  }

  private async engineMajorVersion(): Promise<number> {
    try {
      const conn = this.resultConnection;
      return await getEngineMajorVersion(conn?.id ?? Global.activeConnection?.id, sql => Driver.runQuery(sql, conn));
    } catch {
      return 0; // no paging rather than a failed page fetch in the user's face
    }
  }

  /**
   * Fetches one page of a pageable statement by re-issuing it with an OFFSET/FETCH window.
   *
   * Asks the server for one row more than the page holds, and reports `hasMore` from whether that
   * extra row arrived. This is the answer to the design doc's "accurate row count" question: no
   * blind `COUNT(*)` is issued alongside every page — on a large table that costs as much as the
   * page itself — so the grid can say which rows it is showing and whether more exist, but not how
   * many there are in total.
   */
  private async handleFetchPage(data: {
    requestId: string;
    sql: string;
    offset: number;
    table?: string;
    filters?: ColumnFilter[];
    sort?: ColumnSort;
  }): Promise<void> {
    const { requestId, sql, offset, table, filters, sort } = data;
    const pageSize = getOptions().maxResultRows;
    try {
      if (!Number.isInteger(pageSize) || pageSize <= 0) {
        throw new Error("Paging needs a positive firebird.maxResultRows.");
      }
      // Filters and sort are pushed into the statement rather than applied to the page, so they
      // cover the whole table (docs/roadmap/large-result-sets.md, phase 3). The SQL is built here
      // and never in the webview: identifier validation and value binding belong on this side.
      const base = table ? buildFilteredTableQuery(table, filters ?? [], sort) : { sql, params: [] };
      const rows: any[] =
        (await Driver.runQuery(buildPagedQuery(base.sql, offset, pageSize + 1), this.resultConnection, base.params)) ?? [];
      const hasMore = rows.length > pageSize;
      const page = hasMore ? rows.slice(0, pageSize) : rows;
      const decoder = new TextDecoder();
      this.send({
        command: "pageResult",
        data: {
          requestId,
          offset,
          hasMore,
          rowCount: page.length,
          tableBody: page.map(row => encodeRow(row, decoder)),
        },
      });
    } catch (err: any) {
      logger.error(err);
      this.send({ command: "pageResult", data: { requestId, offset, error: err?.message ?? String(err) } });
    }
  }

  /**
   * Phase 4 of docs/roadmap/query-plan-visualizer.md — the per-statement "Query Plan" tab, as an
   * alternative to opening the standalone QueryPlanView panel via firebird.showEstimatedPlan.
   * Fetches/parses through the exact same interpretPlanText() path that panel uses, so the two
   * surfaces render identically for the same plan.
   */
  private async handleGetQueryPlan(data: { requestId: string; sql: string }): Promise<void> {
    const { requestId, sql } = data;
    let result = this.planCache.get(sql);
    if (!result) {
      try {
        const planText = await Driver.getQueryPlan(sql, this.resultConnection);
        let indexMetadata: IndexMetadataRow[] | undefined;
        try {
          const preliminary = interpretPlanText(planText);
          if (!("error" in preliminary) && preliminary.blocks) {
            const naturalTables = extractNaturalScanTables(preliminary.blocks);
            if (naturalTables.length > 0) {
              indexMetadata = await Driver.getTableIndexMetadata(naturalTables, this.resultConnection);
            }
          }
        } catch {
          // ignore metadata failure, fallback to heuristic hint without catalogue details
        }
        result = interpretPlanText(planText, indexMetadata);
      } catch (err: any) {
        result = { error: err?.message ?? String(err), raw: "" };
      }
      this.planCache.set(sql, result);
    }
    this.send({ command: "queryPlanResult", data: { requestId, ...result } });
  }

  /**
   * "Actual Plan" (phase 3) — re-runs the statement for real via Driver.getActualPlan() to
   * collect Firebird 5.0+'s RDB$PROFILER per-record-source stats. Distinct cache from
   * planCache/getQueryPlan above: a different data shape (ActualPlanNode[], not PlanNode[]) and a
   * genuinely different cost to repeat (a live re-execution, not just a re-parse).
   */
  private async handleGetActualPlan(data: { requestId: string; sql: string }): Promise<void> {
    const { requestId, sql } = data;
    let result = this.actualPlanCache.get(sql);
    if (!result) {
      try {
        const nodes = await Driver.getActualPlan(sql, this.resultConnection);
        result = { nodes };
      } catch (err: any) {
        result = { error: err?.message ?? String(err) };
      }
      this.actualPlanCache.set(sql, result);
    }
    this.send({ command: "actualPlanResult", data: { requestId, ...result } });
  }

  /** Looks up a table's primary key columns, for targeting UPDATE/DELETE at a single row. */
  private async handleGetPrimaryKey(data: { requestId: string; tableName: string }): Promise<void> {
    const columns = await this.fetchPrimaryKeyColumns(data.tableName);
    this.send({ command: "primaryKey", data: { requestId: data.requestId, columns } });
  }

  private async fetchPrimaryKeyColumns(tableName: string): Promise<string[]> {
    if (!tableName) {
      return [];
    }
    try {
      const rows = await Driver.runQuery(getPrimaryKeyColumnsQuery(tableName), this.resultConnection);
      return (rows ?? []).map((r: any) => (r.FIELD_NAME ?? "").toString().trim()).filter(Boolean);
    } catch (err) {
      logger.error(err);
      return [];
    }
  }

  /**
   * Builds and executes the SQL for a batch of pending row edits (update/insert/delete),
   * after an explicit confirmation, and reports the outcome via a native notification.
   */
  private async handleApplyChanges(data: ApplyChangesRequest): Promise<void> {
    const { requestId, tableName, columns, changes } = data;

    if (!tableName) {
      logger.showError("Enter a table name before applying changes.");
      this.send({ command: "applyResult", data: { requestId, cancelled: true } });
      return;
    }
    if (!changes || changes.length === 0) {
      this.send({ command: "applyResult", data: { requestId, cancelled: true } });
      return;
    }

    const counts = { update: 0, insert: 0, delete: 0 };
    changes.forEach(c => counts[c.type]++);
    const summary = ([
      counts.update ? `${counts.update} update(s)` : null,
      counts.insert ? `${counts.insert} insert(s)` : null,
      counts.delete ? `${counts.delete} delete(s)` : null,
    ].filter(Boolean) as string[]).join(", ");

    const target = this.resultConnection ? ` on ${getConnectionLabel(this.resultConnection)}` : "";
    const answer = await window.showWarningMessage(
      `Apply ${summary} to ${tableName}${target}?`,
      { modal: true },
      "Apply"
    );
    if (answer !== "Apply") {
      this.send({ command: "applyResult", data: { requestId, cancelled: true } });
      return;
    }

    const pkColumns = await this.fetchPrimaryKeyColumns(tableName);

    const results: { changeIndex: number; sql: string; error?: string }[] = [];
    for (let i = 0; i < changes.length; i++) {
      let sql = "";
      try {
        sql = buildStatementForChange(tableName, columns, pkColumns, changes[i]);
        await Driver.runQuery(sql, this.resultConnection);
        results.push({ changeIndex: i, sql });
      } catch (err: any) {
        results.push({ changeIndex: i, sql, error: err?.message ?? String(err) });
        logger.error(`Row edit failed: ${sql || "(could not build statement)"} -> ${err?.message ?? err}`);
      }
    }

    const failed = results.filter(r => r.error);
    if (failed.length === 0) {
      logger.showInfo(`Applied ${results.length} change(s) to ${tableName}. Re-run the query to see the updated data.`);
    } else {
      logger.showError(
        `${failed.length} of ${results.length} change(s) to ${tableName} failed. Check logs for details.`,
        ["Show Logs"]
      ).then(sel => {
        if (sel === "Show Logs") {
          logger.showOutput();
        }
      });
    }

    this.send({ command: "applyResult", data: { requestId, results } });
  }

  /* prepare results before displaying */
  private getPreparedResults(): {
    tableHeader: object[];
    tableBody: string[][];
    recordsPerPage: string;
    truncatedFrom?: number;
    truncatedByBytes?: boolean;
    moreRows?: boolean;
  } {
    const decoder = new TextDecoder();
    const tableHeader: object[] = [];
    const tableBody: string[][] = [];

    if (!this.resultSet || this.resultSet.length === 0) {
      return { tableHeader: [], tableBody: [], recordsPerPage: this.recordsPerPage };
    }
    for (const field in this.resultSet[0]) {
      if (Object.prototype.hasOwnProperty.call(this.resultSet[0], field)) {
        tableHeader.push({ title: field });
      }
    }
    const opts = getOptions();
    const capped = capRows(this.resultSet, opts.maxResultRows);
    const encoded = capped.rows.map((row: any) => encodeRow(row, decoder));
    const byteCapped = capEncodedRowsByBytes(encoded, opts.maxResultBytes, capped.truncatedFrom ?? this.resultSet.length);
    for (const row of byteCapped.rows) {
      tableBody.push(row);
    }
    // When the caller asked for one row more than it displays, the extra row proves there are more
    // but says nothing about how many — so `truncatedFrom`, which the grid renders as a total, must
    // not carry it. See PreparedResultSet.moreRows.
    if (this.probedForMore && !byteCapped.truncatedByBytes) {
      return {
        tableHeader,
        tableBody,
        recordsPerPage: this.recordsPerPage,
        moreRows: capped.truncatedFrom != null || undefined,
      };
    }
    return {
      tableHeader,
      tableBody,
      recordsPerPage: this.recordsPerPage,
      truncatedFrom: byteCapped.truncatedFrom ?? capped.truncatedFrom,
      truncatedByBytes: byteCapped.truncatedByBytes,
    };
  }

  private prepareBatchResult(r: BatchResult): PreparedResultSet {
    const decoder = new TextDecoder();
    const editableTable = extractTableNames(r.sql)[0];
    const fullSql = r.sql.replace(/\s+/g, " ").trim();
    const sql = fullSql.length > 80 ? fullSql.slice(0, 77) + "..." : fullSql;

    if (r.error) {
      return {
        sql, fullSql, tableHeader: [], tableBody: [], rowCount: 0, durationMs: r.durationMs,
        startedAt: r.startedAt, attachmentId: r.attachmentId, error: r.error, errorPosition: r.errorPosition,
      };
    }
    if (r.message || !r.rows || r.rows.length === 0) {
      return {
        sql, fullSql, tableHeader: [], tableBody: [], rowCount: 0, durationMs: r.durationMs,
        startedAt: r.startedAt, attachmentId: r.attachmentId, message: r.message,
      };
    }

    const tableHeader = Object.keys(r.rows[0]).map(f => ({ title: f }));
    const opts = getOptions();
    const capped = capRows(r.rows, opts.maxResultRows);
    const encoded = capped.rows.map((row: any) => encodeRow(row, decoder));
    const byteCapped = capEncodedRowsByBytes(encoded, opts.maxResultBytes, capped.truncatedFrom ?? r.rows.length);
    const tableBody = byteCapped.rows;
    // rowCount stays the number of rows actually shown, so the grid's own count never disagrees
    // with what is in it; `truncatedFrom` is what tells the user rows were dropped.
    return {
      sql, fullSql, tableHeader, tableBody, rowCount: tableBody.length, durationMs: r.durationMs,
      startedAt: r.startedAt, attachmentId: r.attachmentId, editableTable,
      truncatedFrom: byteCapped.truncatedFrom ?? capped.truncatedFrom,
      truncatedByBytes: byteCapped.truncatedByBytes,
    };
  }
}

/**
 * Decides whether a result gets a pager, and with what.
 *
 * `hasMore` is the gate rather than pageability alone: a result that fits inside the cap is
 * complete, and offering to fetch a next page that is known to be empty is noise. `offset: 0`
 * because the rows on screen are always the first page — every path that opens this view fetches
 * from the start.
 */
export function buildPagingInfo(
  sql: string | undefined,
  engineMajorVersion: number,
  pageSize: number,
  hasMore: boolean
): PagingInfo | undefined {
  if (!sql || !hasMore || !Number.isInteger(pageSize) || pageSize <= 0) {
    return undefined;
  }
  const analysis = analyzePaging(sql, engineMajorVersion);
  if (!analysis.pageable) {
    return undefined;
  }
  return {
    sql,
    pageSize,
    offset: 0,
    hasMore: true,
    ordered: analysis.ordered,
    filterTable: wholeTableSelect(sql),
  };
}

/**
 * Applies the `firebird.maxResultRows` cap to a set of already-fetched rows.
 *
 * Worth being precise about what this is and is not: the pure-JS driver returns a whole result
 * set in a single callback, with no streaming loop to stop, so for arbitrary user SQL the server
 * has already produced every row by the time this runs. Capping here bounds what crosses into the
 * webview — which is what actually falls over on a large table — but it does not save the server
 * or the driver any work. The genuine server-side limit is `selectAllRecordsQuery()`'s FIRST
 * clause, which only applies where the extension writes the query itself.
 */
export function capRows<T>(rows: T[], maxRows: number): { rows: T[]; truncatedFrom?: number } {
  if (!Number.isInteger(maxRows) || maxRows <= 0 || rows.length <= maxRows) {
    return { rows };
  }
  return { rows: rows.slice(0, maxRows), truncatedFrom: rows.length };
}

/**
 * Applies the `firebird.maxResultBytes` serialized payload cap to encoded grid rows so wide BLOB
 * or VARCHAR rows cannot overwhelm the webview even when row count is below `maxResultRows`.
 * Always keeps at least the first row so a single oversized row still renders.
 */
export function capEncodedRowsByBytes(
  encodedRows: string[][],
  maxBytes: number,
  originalCount?: number
): { rows: string[][]; truncatedFrom?: number; truncatedByBytes?: boolean } {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0 || encodedRows.length <= 1) {
    return { rows: encodedRows };
  }

  let totalBytes = 0;
  const kept: string[][] = [];
  for (let i = 0; i < encodedRows.length; i++) {
    const row = encodedRows[i];
    let rowBytes = 2; // JSON array brackets overhead
    for (let c = 0; c < row.length; c++) {
      rowBytes += Buffer.byteLength(row[c], "utf8") + 3; // quotes + comma overhead
    }
    if (kept.length > 0 && totalBytes + rowBytes > maxBytes) {
      return {
        rows: kept,
        truncatedFrom: originalCount ?? encodedRows.length,
        truncatedByBytes: true,
      };
    }
    kept.push(row);
    totalBytes += rowBytes;
  }

  return { rows: kept };
}

/**
 * Turns a driver row into the string[] the grid holds. Values are sent as **raw text**, apart from
 * NULL, which becomes the NULL_SENTINEL (row-edit.ts). Escaping happens in the webview's
 * renderCell(), and only for display, because Edit Data, copy and charts all need the raw value.
 */
function encodeRow(row: any, decoder: TextDecoder): string[] {
  return Object.keys(row).map(field => {
    const v = row[field];
    if (v === null || v === undefined) { return "&lt;null&gt;"; }
    if (v instanceof Buffer) { return decoder.decode(v); }
    if (Object.prototype.toString.call(v) === "[object Date]") { return new Date(v).toLocaleDateString(); }
    if (typeof v === "object") { return JSON.stringify(v, null, "\t"); }
    return v.toString();
  });
}
