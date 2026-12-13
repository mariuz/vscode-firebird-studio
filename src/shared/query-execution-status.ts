import * as vscode from "vscode";

/**
 * Formats elapsed seconds as a human-friendly string (e.g. "0s", "14s", "1m 05s", "1h 02m 03s").
 * Exported as pure function for unit testing.
 */
export function formatExecutionTime(seconds: number): string {
  if (seconds < 0) {
    seconds = 0;
  }
  const s = Math.floor(seconds);
  if (s < 60) {
    return `${s}s`;
  }
  const minutes = Math.floor(s / 60);
  const remainingSec = s % 60;
  const padSec = remainingSec.toString().padStart(2, "0");
  if (minutes < 60) {
    return `${minutes}m ${padSec}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMin = (minutes % 60).toString().padStart(2, "0");
  return `${hours}h ${remainingMin}m ${padSec}s`;
}

/**
 * Truncates SQL statement text for task panel or status tooltip display.
 * Strips leading/trailing whitespace and replaces newlines with single spaces.
 */
export function truncateSql(sql: string, maxLength: number = 60): string {
  if (!sql || !sql.trim()) {
    return "Query";
  }
  const flattened = sql.trim().replace(/\s+/g, " ");
  if (flattened.length <= maxLength) {
    return flattened;
  }
  return flattened.substring(0, maxLength - 1).trim() + "…";
}

/**
 * Per-statement record counters read from `MON$STATEMENTS` + `MON$RECORD_STATS` (`MON$STAT_GROUP = 3`)
 * while a query is executing on a known `MON$ATTACHMENT_ID`.
 */
export interface LiveStatementStats {
  seqReads: number;
  idxReads: number;
  inserts: number;
  updates: number;
  deletes: number;
}

export function parseLiveStatementRow(row: Record<string, unknown> | undefined): LiveStatementStats | undefined {
  if (!row || typeof row !== "object") {
    return undefined;
  }
  const num = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  };
  return {
    seqReads: num(row.SEQ_READS),
    idxReads: num(row.IDX_READS),
    inserts: num(row.RECORD_INSERTS),
    updates: num(row.RECORD_UPDATES),
    deletes: num(row.RECORD_DELETES),
  };
}

export function formatCompactCount(count: number): string {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (n < 1_000) {
    return String(n);
  }
  if (n < 1_000_000) {
    const k = n / 1_000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
  }
  const m = n / 1_000_000;
  return `${m >= 100 ? Math.round(m) : Number(m.toFixed(1))}M`;
}

export function formatLiveRecordProgress(stats: LiveStatementStats | undefined): string {
  if (!stats) {
    return "";
  }
  const reads = stats.seqReads + stats.idxReads;
  const writes = stats.inserts + stats.updates + stats.deletes;
  if (reads > 0 && writes > 0) {
    return `${formatCompactCount(reads)} records read · ${formatCompactCount(writes)} modified`;
  }
  if (reads > 0) {
    return `${formatCompactCount(reads)} records read`;
  }
  if (writes > 0) {
    return `${formatCompactCount(writes)} records modified`;
  }
  return "";
}

export function formatLiveRecordTooltip(
  stats: LiveStatementStats | undefined,
  attachmentId?: number
): string {
  const lines: string[] = [];
  if (typeof attachmentId === "number" && Number.isFinite(attachmentId)) {
    lines.push(`Attachment ID: #${attachmentId}`);
  }
  if (stats) {
    const reads = stats.seqReads + stats.idxReads;
    const writes = stats.inserts + stats.updates + stats.deletes;
    if (reads > 0) {
      lines.push(
        `Records read: ${reads.toLocaleString("en-US")} (${stats.seqReads.toLocaleString("en-US")} sequential · ${stats.idxReads.toLocaleString("en-US")} indexed)`
      );
    }
    if (writes > 0) {
      lines.push(
        `Records modified: ${writes.toLocaleString("en-US")} (${stats.inserts.toLocaleString("en-US")} inserted · ${stats.updates.toLocaleString("en-US")} updated · ${stats.deletes.toLocaleString("en-US")} deleted)`
      );
    }
  }
  return lines.join("\n");
}

/** Minimum elapsed ms before polling MON$STATEMENTS from a second attachment (sub-2s queries pay zero poll cost). */
export const LIVE_PROGRESS_MIN_ELAPSED_MS = 2000;

/**
 * Represents an active in-flight query execution, allowing cancellation and live progress updates.
 */
export interface ActiveQueryExecution {
  id: string;
  sql: string;
  startedAt: number;
  connectionOptions?: { host?: string; database?: string };
  attachmentId?: number;
  liveStats?: LiveStatementStats;
  pollProgress?: () => Promise<LiveStatementStats | undefined>;
  cancel: () => Promise<void>;
}

/**
 * Registry and UI manager for query execution status bar indicator and cancellation.
 */
export class QueryExecutionManager {
  private static instance?: QueryExecutionManager;
  private statusBarItem?: vscode.StatusBarItem;
  private activeExecutions = new Map<string, ActiveQueryExecution>();
  private pollInFlight = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private isEnabled = true;

  private constructor() {}

  public static getInstance(): QueryExecutionManager {
    if (!QueryExecutionManager.instance) {
      QueryExecutionManager.instance = new QueryExecutionManager();
    }
    return QueryExecutionManager.instance;
  }

  public setEnabled(enabled: boolean): void {
    this.isEnabled = enabled;
    if (!enabled && this.statusBarItem) {
      this.statusBarItem.hide();
    } else if (enabled && this.activeExecutions.size > 0) {
      this.updateStatusBar();
      this.statusBarItem?.show();
    }
  }

  public registerExecution(execution: ActiveQueryExecution): vscode.Disposable {
    this.activeExecutions.set(execution.id, execution);
    if (!this.timer) {
      this.timer = setInterval(() => this.onTick(), 1000);
      this.timer.unref?.();
    }
    this.updateStatusBar();

    return {
      dispose: () => {
        this.activeExecutions.delete(execution.id);
        this.pollInFlight.delete(execution.id);
        if (this.activeExecutions.size === 0) {
          if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
          }
          this.statusBarItem?.hide();
        } else {
          this.updateStatusBar();
        }
      }
    };
  }

  public updateExecution(
    id: string,
    patch: Partial<Pick<ActiveQueryExecution, "sql" | "attachmentId" | "liveStats" | "pollProgress">>
  ): void {
    const current = this.activeExecutions.get(id);
    if (!current) {
      return;
    }
    Object.assign(current, patch);
    this.updateStatusBar();
  }

  public getActiveCount(): number {
    return this.activeExecutions.size;
  }

  public getActiveExecutions(): ActiveQueryExecution[] {
    return Array.from(this.activeExecutions.values());
  }

  public async cancelLatest(): Promise<boolean> {
    const list = this.getActiveExecutions();
    if (list.length === 0) {
      return false;
    }
    // Cancel the most recently registered active query
    const latest = list[list.length - 1];
    await latest.cancel();
    return true;
  }

  public async cancelAll(): Promise<void> {
    const list = this.getActiveExecutions();
    await Promise.all(list.map(e => e.cancel()));
  }

  private onTick(): void {
    this.updateStatusBar();
    void this.pollLatestProgress();
  }

  /**
   * Polls `MON$STATEMENTS` + `MON$RECORD_STATS` for the latest running query once it has been
   * executing for at least {@link LIVE_PROGRESS_MIN_ELAPSED_MS}. Public so unit tests can drive
   * polling deterministically without timer sleeps.
   */
  public async pollLatestProgress(now: number = Date.now()): Promise<void> {
    if (!this.isEnabled || this.activeExecutions.size === 0) {
      return;
    }
    const list = this.getActiveExecutions();
    const latest = list[list.length - 1];
    if (!latest.pollProgress) {
      return;
    }
    if (now - latest.startedAt < LIVE_PROGRESS_MIN_ELAPSED_MS) {
      return;
    }
    if (this.pollInFlight.has(latest.id)) {
      return;
    }
    this.pollInFlight.add(latest.id);
    try {
      const stats = await latest.pollProgress();
      if (stats && this.activeExecutions.has(latest.id)) {
        latest.liveStats = stats;
        this.updateStatusBar();
      }
    } catch {
      // Monitoring poll errors are strictly non-fatal and must never disturb the running query.
    } finally {
      this.pollInFlight.delete(latest.id);
    }
  }

  private updateStatusBar(): void {
    if (!this.isEnabled) {
      this.statusBarItem?.hide();
      return;
    }
    if (this.activeExecutions.size === 0) {
      this.statusBarItem?.hide();
      return;
    }

    if (!this.statusBarItem) {
      this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
      this.statusBarItem.command = "firebird.cancelQuery";
    }

    const list = this.getActiveExecutions();
    const latest = list[list.length - 1];
    const elapsedSec = (Date.now() - latest.startedAt) / 1000;
    const formattedTime = formatExecutionTime(elapsedSec);
    const liveProgress = formatLiveRecordProgress(latest.liveStats);
    const innerStatus = liveProgress ? `${formattedTime} · ${liveProgress}` : formattedTime;

    const countText = list.length > 1 ? ` (${list.length} running)` : "";
    this.statusBarItem.text = `$(sync~spin) Executing query... (${innerStatus})${countText}`;
    const extraTooltip = formatLiveRecordTooltip(latest.liveStats, latest.attachmentId);
    this.statusBarItem.tooltip = [
      `Executing: ${truncateSql(latest.sql, 80)}`,
      `Elapsed: ${formattedTime}`,
      ...(extraTooltip ? [extraTooltip] : []),
      "Click to cancel query.",
    ].join("\n");
    this.statusBarItem.show();
  }

  public dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.statusBarItem?.dispose();
    this.statusBarItem = undefined;
    this.activeExecutions.clear();
  }
}
