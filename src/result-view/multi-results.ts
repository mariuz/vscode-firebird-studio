export type MultiResultsLayout = "tabs" | "split" | "stacked";

export function normalizeMultiResultsLayout(value: unknown): MultiResultsLayout {
  if (value === "split" || value === "stacked" || value === "tabs") {
    return value;
  }
  return "tabs";
}

export interface EditorFocusSwitchInput {
  isViewOpen: boolean;
  followActiveEditor: boolean;
  isPinned: boolean;
  activeDocumentUri: string | undefined;
  currentDocumentUri: string | undefined;
  hasCachedSnapshot: boolean;
}

/**
 * Decides whether changing editor focus should swap the displayed results to the newly focused
 * SQL editor's last execution snapshot.
 */
export function shouldSwitchResultsForEditor(input: EditorFocusSwitchInput): boolean {
  if (!input.isViewOpen || !input.followActiveEditor || input.isPinned) {
    return false;
  }
  if (!input.activeDocumentUri || input.activeDocumentUri === input.currentDocumentUri) {
    return false;
  }
  return input.hasCachedSnapshot;
}

/**
 * Bounded LRU cache mapping document URIs (`file:///...` or `untitled:...`) to their most recent
 * query result snapshot so "Follow Active Editor" can restore each editor's results on tab switch
 * without unbounded memory growth.
 */
export class EditorResultsCache<T> {
  private readonly store = new Map<string, T>();

  constructor(private readonly maxEntries = 8) {}

  public set(uri: string | undefined, snapshot: T): void {
    if (!uri) {
      return;
    }
    if (this.store.has(uri)) {
      this.store.delete(uri);
    }
    this.store.set(uri, snapshot);
    while (this.store.size > this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.store.delete(oldestKey);
    }
  }

  public get(uri: string | undefined): T | undefined {
    if (!uri || !this.store.has(uri)) {
      return undefined;
    }
    const val = this.store.get(uri)!;
    // Refresh LRU order
    this.store.delete(uri);
    this.store.set(uri, val);
    return val;
  }

  public has(uri: string | undefined): boolean {
    return !!uri && this.store.has(uri);
  }

  public retarget(fromUri: string, toUri: string): boolean {
    if (!fromUri || !toUri || fromUri === toUri || !this.store.has(fromUri)) {
      return false;
    }
    const val = this.store.get(fromUri)!;
    this.store.delete(fromUri);
    this.set(toUri, val);
    return true;
  }

  public delete(uri: string | undefined): boolean {
    if (!uri) {
      return false;
    }
    return this.store.delete(uri);
  }

  public get size(): number {
    return this.store.size;
  }

  public clear(): void {
    this.store.clear();
  }
}
