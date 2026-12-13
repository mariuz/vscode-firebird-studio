import * as vscode from "vscode";

const HISTORY_KEY = "firebird.queryHistory";
const MAX_HISTORY = 50;

export interface HistoryEntry {
  id: string;
  sql: string;
  executedAt: string; // ISO date string
  rowCount?: number;
  durationMs?: number;
  error?: string;
  /** id of the saved connection the query ran against, if any (used to replay against the same database). */
  connectionId?: string;
  /** human-readable label for the connection at the time the query ran, e.g. "localhost:test.fdb". */
  connectionLabel?: string;
  /** URI of the SQL editor document this execution originated from, if any (feeds the VS Code 1.145+ Timeline view). */
  documentUri?: string;
}

export class QueryHistoryItem extends vscode.TreeItem {
  constructor(public readonly entry: HistoryEntry) {
    super(QueryHistoryItem.label(entry), vscode.TreeItemCollapsibleState.None);
    this.tooltip = entry.connectionLabel ? `${entry.connectionLabel}\n${entry.sql}` : entry.sql;
    this.description = QueryHistoryItem.description(entry);
    this.contextValue = "historyEntry";
    this.command = {
      command: "firebird.history.open",
      title: "Open Query",
      arguments: [this],
    };
  }

  private static label(entry: HistoryEntry): string {
    const single = entry.sql.replace(/\s+/g, " ").trim();
    return single.length > 60 ? single.slice(0, 57) + "..." : single;
  }

  private static description(entry: HistoryEntry): string {
    const date = new Date(entry.executedAt);
    const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const conn = entry.connectionLabel ? `${entry.connectionLabel} · ` : "";
    if (entry.error) {
      return `${conn}${time} — error`;
    }
    const rows = entry.rowCount !== undefined ? ` — ${entry.rowCount} row(s)` : "";
    return `${conn}${time}${rows}`;
  }
}

export class QueryHistoryProvider
  implements vscode.TreeDataProvider<QueryHistoryItem>, vscode.Disposable
{
  private _onDidChangeTreeData = new vscode.EventEmitter<QueryHistoryItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private _onDidChangeDocumentHistory = new vscode.EventEmitter<string | undefined>();
  readonly onDidChangeDocumentHistory = this._onDidChangeDocumentHistory.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  getTreeItem(element: QueryHistoryItem): vscode.TreeItem {
    return element;
  }

  getChildren(): QueryHistoryItem[] {
    const entries = this.getEntries();
    return entries.map(e => new QueryHistoryItem(e));
  }

  /** Returns all stored entries (most-recent first). */
  getEntries(): HistoryEntry[] {
    return this.context.globalState.get<HistoryEntry[]>(HISTORY_KEY) ?? [];
  }

  /** Returns stored entries that originated from `documentUri` (most-recent first). */
  getEntriesForDocument(documentUri: string): HistoryEntry[] {
    if (!documentUri) {
      return [];
    }
    return this.getEntries().filter(e => e.documentUri === documentUri);
  }

  /** Adds an entry to the front of the history. */
  async add(entry: Omit<HistoryEntry, "id" | "executedAt">): Promise<void> {
    const entries = this.getEntries();
    const newEntry: HistoryEntry = {
      id: Date.now().toString(),
      executedAt: new Date().toISOString(),
      ...entry,
    };
    const updated = [newEntry, ...entries].slice(0, MAX_HISTORY);
    await this.context.globalState.update(HISTORY_KEY, updated);
    this._onDidChangeTreeData.fire(undefined);
    this._onDidChangeDocumentHistory.fire(newEntry.documentUri);
  }

  /**
   * Re-associates history entries recorded against an `untitled:` URI with its saved `file:` URI
   * when the user saves an untitled SQL buffer to disk, so executions run before saving stay
   * visible in the saved file's Timeline view.
   */
  async retargetDocument(fromUri: string, toUri: string): Promise<boolean> {
    if (!fromUri || !toUri || fromUri === toUri) {
      return false;
    }
    const entries = this.getEntries();
    let changed = false;
    const updated = entries.map(e => {
      if (e.documentUri === fromUri) {
        changed = true;
        return { ...e, documentUri: toUri };
      }
      return e;
    });
    if (!changed) {
      return false;
    }
    await this.context.globalState.update(HISTORY_KEY, updated);
    this._onDidChangeTreeData.fire(undefined);
    this._onDidChangeDocumentHistory.fire(toUri);
    return true;
  }

  /** Removes a single entry by id. */
  async delete(id: string): Promise<void> {
    const existing = this.getEntries();
    const target = existing.find(e => e.id === id);
    const entries = existing.filter(e => e.id !== id);
    await this.context.globalState.update(HISTORY_KEY, entries);
    this._onDidChangeTreeData.fire(undefined);
    this._onDidChangeDocumentHistory.fire(target?.documentUri);
  }

  /** Clears all history entries. */
  async clear(): Promise<void> {
    await this.context.globalState.update(HISTORY_KEY, []);
    this._onDidChangeTreeData.fire(undefined);
    this._onDidChangeDocumentHistory.fire(undefined);
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
    this._onDidChangeDocumentHistory.fire(undefined);
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
    this._onDidChangeDocumentHistory.dispose();
  }
}
