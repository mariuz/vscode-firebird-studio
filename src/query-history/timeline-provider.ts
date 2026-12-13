import * as vscode from "vscode";
import { HistoryEntry, QueryHistoryItem, QueryHistoryProvider } from "./query-history-provider";

export interface TimelineItemLike {
  id?: string;
  label: string;
  timestamp: number;
  description?: string;
  tooltip?: string | vscode.MarkdownString;
  iconPath?: vscode.ThemeIcon;
  contextValue?: string;
  command?: vscode.Command;
}

export interface TimelineOptionsLike {
  readonly cursor?: string;
  readonly limit?: number;
}

export interface TimelineResultLike {
  readonly items: readonly TimelineItemLike[];
  readonly cursor?: string;
}

function summarizeSql(sql: string, maxLen = 60): string {
  const single = sql.replace(/\s+/g, " ").trim();
  return single.length > maxLen ? single.slice(0, maxLen - 3) + "..." : single;
}

export function historyEntryToTimelineItem(entry: HistoryEntry): TimelineItemLike {
  const label = summarizeSql(entry.sql) || "(empty query)";
  const parsedTs = Date.parse(entry.executedAt);
  const timestamp = Number.isFinite(parsedTs) ? parsedTs : 0;

  const TimelineItemCtor = (vscode as unknown as {
    TimelineItem?: new (l: string, ts: number) => TimelineItemLike;
  }).TimelineItem;
  const item: TimelineItemLike = typeof TimelineItemCtor === "function"
    ? new TimelineItemCtor(label, timestamp)
    : { label, timestamp };

  item.id = `firebird-history-${entry.id}`;
  item.contextValue = "firebirdTimelineQuery";
  item.iconPath = new vscode.ThemeIcon(entry.error ? "error" : "database");

  const parts: string[] = [];
  if (entry.connectionLabel) {
    parts.push(entry.connectionLabel);
  }
  if (entry.error) {
    parts.push("error");
  } else if (entry.rowCount !== undefined) {
    parts.push(`${entry.rowCount} row(s)`);
  }
  if (entry.durationMs !== undefined) {
    parts.push(`${entry.durationMs} ms`);
  }
  item.description = parts.join(" · ");

  const md = new vscode.MarkdownString();
  if (entry.connectionLabel) {
    md.appendMarkdown(`**${entry.connectionLabel}**\n\n`);
  }
  if (entry.error) {
    md.appendMarkdown(`Error: `);
    md.appendText(entry.error);
    md.appendMarkdown(`\n\n`);
  }
  md.appendMarkdown("```sql\n" + entry.sql.trim() + "\n```");
  item.tooltip = md;

  item.command = {
    command: "firebird.history.open",
    title: "Open Query",
    arguments: [new QueryHistoryItem(entry)],
  };

  return item;
}

/**
 * Surfaces per-file SQL execution history in VS Code's built-in Timeline view alongside Git
 * commits and Local History (`workspace.registerTimelineProvider`, finalized in VS Code 1.145).
 *
 * Feature-detected at runtime via {@link registerQueryTimelineIfSupported} so `engines.vscode`
 * remains `^1.110.0`.
 */
export class QueryTimelineProvider implements vscode.Disposable {
  private readonly _onDidChangeTimeline = new vscode.EventEmitter<vscode.Uri | undefined>();
  public readonly onDidChangeTimeline = this._onDidChangeTimeline.event;
  private readonly historySub: vscode.Disposable;

  constructor(private readonly history: QueryHistoryProvider) {
    this.historySub = this.history.onDidChangeDocumentHistory(docUri => {
      this._onDidChangeTimeline.fire(docUri ? vscode.Uri.parse(docUri) : undefined);
    });
  }

  provideTimeline(uri: vscode.Uri, options?: TimelineOptionsLike): TimelineResultLike {
    const all = this.history.getEntriesForDocument(uri.toString());
    const startIdx = options?.cursor
      ? Math.max(0, all.findIndex(e => e.id === options.cursor) + 1)
      : 0;
    const limit = options?.limit && options.limit > 0 ? options.limit : all.length;
    const slice = all.slice(startIdx, startIdx + limit);
    const hasMore = startIdx + slice.length < all.length;
    return {
      items: slice.map(historyEntryToTimelineItem),
      cursor: hasMore && slice.length > 0 ? slice[slice.length - 1].id : undefined,
    };
  }

  dispose(): void {
    this.historySub.dispose();
    this._onDidChangeTimeline.dispose();
  }
}

export function registerQueryTimelineIfSupported(
  history: QueryHistoryProvider,
  ws: {
    registerTimelineProvider?: (
      id: string,
      label: string,
      scheme: string | readonly string[],
      provider: QueryTimelineProvider
    ) => vscode.Disposable;
  } = vscode.workspace as unknown as {
    registerTimelineProvider?: (
      id: string,
      label: string,
      scheme: string | readonly string[],
      provider: QueryTimelineProvider
    ) => vscode.Disposable;
  }
): vscode.Disposable | undefined {
  if (typeof ws?.registerTimelineProvider !== "function") {
    return undefined;
  }
  const provider = new QueryTimelineProvider(history);
  const reg = ws.registerTimelineProvider(
    "firebird.queryHistory",
    "Firebird Executions",
    ["file", "untitled"],
    provider
  );
  return vscode.Disposable.from(provider, reg);
}
