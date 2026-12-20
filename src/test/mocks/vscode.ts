/**
 * Minimal mock of the 'vscode' module for unit tests that run outside the VS Code
 * extension host.  Only the APIs used by the modules under test are implemented.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

// ── DiagnosticSeverity ────────────────────────────────────────────────────────
export enum DiagnosticSeverity {
  Error = 0,
  Warning = 1,
  Information = 2,
  Hint = 3,
}

// ── ProgressLocation ──────────────────────────────────────────────────────────
export enum ProgressLocation {
  SourceControl = 1,
  Window = 10,
  Notification = 15,
}

// ── Position ──────────────────────────────────────────────────────────────────
export class Position {
  constructor(public readonly line: number, public readonly character: number) {}
}

// ── Range ─────────────────────────────────────────────────────────────────────
export class Range {
  constructor(
    public readonly start: Position,
    public readonly end: Position,
  ) {}
}

// ── Diagnostic ────────────────────────────────────────────────────────────────
export class Diagnostic {
  public code: string | number | undefined;
  public source: string | undefined;
  constructor(
    public readonly range: Range,
    public readonly message: string,
    public readonly severity: DiagnosticSeverity = DiagnosticSeverity.Error,
  ) {}
}

// ── DiagnosticCollection ──────────────────────────────────────────────────────
export function createDiagnosticCollection(_name?: string) {
  const store = new Map<string, Diagnostic[]>();
  return {
    set(uri: { toString(): string }, diags: Diagnostic[]) {
      store.set(uri.toString(), diags);
    },
    get(uri: { toString(): string }): Diagnostic[] {
      return store.get(uri.toString()) ?? [];
    },
    delete(uri: { toString(): string }) {
      store.delete(uri.toString());
    },
    clear() {
      store.clear();
    },
    dispose() {
      store.clear();
    },
  };
}

// ── SignatureHelp & CodeLens ──────────────────────────────────────────────────
export class ParameterInformation {
  constructor(
    public label: string | [number, number],
    public documentation?: string | MarkdownString
  ) {}
}

export class SignatureInformation {
  public parameters: ParameterInformation[] = [];
  constructor(
    public label: string,
    public documentation?: string | MarkdownString
  ) {}
}

export class SignatureHelp {
  public signatures: SignatureInformation[] = [];
  public activeSignature = 0;
  public activeParameter = 0;
}

export class CodeLens {
  public command?: { title: string; command: string; tooltip?: string; arguments?: any[] };
  constructor(
    public range: Range,
    command?: { title: string; command: string; tooltip?: string; arguments?: any[] }
  ) {
    this.command = command;
  }
  get isResolved(): boolean {
    return Boolean(this.command);
  }
}

// ── languages namespace ───────────────────────────────────────────────────────
export const languages = {
  createDiagnosticCollection,
  registerSignatureHelpProvider: (_selector: any, _provider: any, ..._triggers: string[]) => ({ dispose: () => { /* no-op */ } }),
  registerCodeLensProvider: (_selector: any, _provider: any) => ({ dispose: () => { /* no-op */ } }),
};

// ── TreeItemCollapsibleState ──────────────────────────────────────────────────
export enum TreeItemCollapsibleState {
  None = 0,
  Collapsed = 1,
  Expanded = 2,
}

// ── TreeItem ──────────────────────────────────────────────────────────────────
export class TreeItem {
  public tooltip: string | undefined;
  public description: string | undefined;
  public contextValue: string | undefined;
  public command: any;
  public iconPath: any;
  constructor(
    public readonly label: string,
    public readonly collapsibleState: TreeItemCollapsibleState = TreeItemCollapsibleState.None,
  ) {}
}

// ── ThemeIcon & ThemeColor ────────────────────────────────────────────────────
export class ThemeIcon {
  constructor(public readonly id: string) {}
}

export class ThemeColor {
  constructor(public readonly id: string) {}
}

// ── Disposable ────────────────────────────────────────────────────────────────
export class Disposable {
  constructor(private readonly _callOnDispose?: () => any) {}

  static from(...disposableLikes: Array<{ dispose: () => any } | undefined>): Disposable {
    return new Disposable(() => {
      for (const d of disposableLikes) {
        d?.dispose?.();
      }
    });
  }

  dispose(): any {
    return this._callOnDispose?.();
  }
}

// ── EventEmitter ─────────────────────────────────────────────────────────────
export class EventEmitter<T> {
  private _listeners: Array<(e: T) => void> = [];

  get event() {
    return (listener: (e: T) => void) => {
      this._listeners.push(listener);
      return { dispose: () => {
        const idx = this._listeners.indexOf(listener);
        if (idx !== -1) {
          this._listeners.splice(idx, 1);
        }
      } };
    };
  }

  fire(data: T) {
    for (const l of [...this._listeners]) {
      l(data);
    }
  }

  dispose() {
    this._listeners = [];
  }
}

// ── CancellationTokenSource ──────────────────────────────────────────────────
export class CancellationTokenSource {
  private _emitter = new EventEmitter<void>();
  private _isCancellationRequested = false;

  get token() {
    return {
      isCancellationRequested: this._isCancellationRequested,
      onCancellationRequested: (listener: () => void) => {
        return this._emitter.event(listener);
      }
    };
  }

  cancel(): void {
    if (!this._isCancellationRequested) {
      this._isCancellationRequested = true;
      this._emitter.fire();
    }
  }

  dispose(): void {
    this._emitter.dispose();
  }
}

// ── Uri ───────────────────────────────────────────────────────────────────────
export class Uri {
  private constructor(private readonly _str: string) {}
  static parse(str: string): Uri { return new Uri(str); }
  static file(path: string): Uri { return new Uri(`file://${path}`); }
  toString(): string { return this._str; }
}

// ── workspace ─────────────────────────────────────────────────────────────────
export const workspace = {
  onDidOpenTextDocument: (_handler: any) => ({ dispose: () => { /* no-op */ } }),
  onDidChangeTextDocument: (_handler: any) => ({ dispose: () => { /* no-op */ } }),
  onDidCloseTextDocument: (_handler: any) => ({ dispose: () => { /* no-op */ } }),
  onDidSaveTextDocument: (_handler: any) => ({ dispose: () => { /* no-op */ } }),
  onDidChangeWorkspaceFolders: (_handler: any) => ({ dispose: () => { /* no-op */ } }),
  onDidChangeConfiguration: (_handler: any) => ({ dispose: () => { /* no-op */ } }),
  createFileSystemWatcher: (_glob: string) => ({
    onDidChange: (_handler: any) => ({ dispose: () => { /* no-op */ } }),
    onDidCreate: (_handler: any) => ({ dispose: () => { /* no-op */ } }),
    onDidDelete: (_handler: any) => ({ dispose: () => { /* no-op */ } }),
    dispose: () => { /* no-op */ },
  }),
  workspaceFolders: undefined as { name: string; uri: { fsPath: string } }[] | undefined,
  textDocuments: [] as any[],
  openTextDocument: (options?: any) => Promise.resolve({
    uri: { fsPath: "untitled:mock.md", toString: () => "untitled:mock.md" },
    getText: () => typeof options === "object" && options.content ? options.content : "",
  }),
  getConfiguration: (_section?: string) => ({
    get: (_key: string, defaultValue?: any) => defaultValue,
    has: (_key: string) => false,
    inspect: (_key: string) => undefined,
    update: (_key: string, _value: any) => Promise.resolve(),
  }),
  registerTextDocumentContentProvider: (_scheme: string, _provider: any) => ({ dispose: () => { /* no-op */ } }),
  fs: {
    writeFile: (_uri: any, _content: Uint8Array) => Promise.resolve(),
  },
};

// ── window ────────────────────────────────────────────────────────────────────

/** Minimal OutputChannel stub */
class FakeOutputChannel {
  appendLine(_value: string) { /* no-op */ }
  append(_value: string) { /* no-op */ }
  replace(_value: string) { /* no-op */ }
  clear() { /* no-op */ }
  show() { /* no-op */ }
  hide() { /* no-op */ }
  dispose() { /* no-op */ }
}

export const window = {
  createOutputChannel: (_name: string) => new FakeOutputChannel(),
  showInformationMessage: (_msg: string, ..._rest: any[]) => Promise.resolve(undefined),
  showWarningMessage: (_msg: string, ..._rest: any[]) => Promise.resolve(undefined),
  showErrorMessage: (_msg: string, ..._rest: any[]) => Promise.resolve(undefined),
  showTextDocument: (_doc: any, ..._rest: any[]) => Promise.resolve(undefined),
  withProgress: <R>(_options: any, task: (progress: { report: (val: any) => void }, token: any) => Promise<R>): Promise<R> => {
    return task({ report: () => {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) });
  },
  createStatusBarItem: (_alignment?: any, _priority?: number) => ({
    text: '',
    tooltip: '',
    command: '',
    show: () => { /* no-op */ },
    hide: () => { /* no-op */ },
    dispose: () => { /* no-op */ },
  }),
  showInputBox: (_options?: any) => Promise.resolve(undefined as string | undefined),
  showQuickPick: (_items: any, _options?: any) => Promise.resolve(undefined),
  showSaveDialog: (_options?: any) => Promise.resolve(undefined as any),
  createWebviewPanel: (_viewType?: string, _title?: string, _showOptions?: any, options?: any) => ({
    viewType: _viewType,
    title: _title,
    options: options || {},
    reveal: () => { /* no-op */ },
    webview: { html: '', postMessage: () => {}, onDidReceiveMessage: () => ({ dispose: () => {} }), asWebviewUri: (uri: any) => uri },
    onDidDispose: () => ({ dispose: () => {} }),
    dispose: () => { /* no-op */ },
  }),
  registerWebviewViewProvider: (_viewId: string, _provider: any, _options?: any) => ({ dispose: () => {} }),
  onDidChangeActiveTextEditor: (_handler: any) => ({ dispose: () => {} }),
  activeTextEditor: undefined as any,
  visibleTextEditors: [] as any[],
};

// ── ExtensionContext helpers ──────────────────────────────────────────────────

// ── StatusBarAlignment ────────────────────────────────────────────────────────
export enum ConfigurationTarget {
  Global = 1,
  Workspace = 2,
  WorkspaceFolder = 3,
}

export enum StatusBarAlignment {
  Left = 1,
  Right = 2,
}

// ── ViewColumn ────────────────────────────────────────────────────────────────
export enum ViewColumn {
  Active = -1,
  Beside = -2,
  One = 1,
  Two = 2,
}

// ── commands namespace ────────────────────────────────────────────────────────
export const commands = {
  registerCommand: (_command: string, _callback: (...args: any[]) => any) => ({ dispose: () => { /* no-op */ } }),
  executeCommand: (_command: string, ..._rest: any[]) => Promise.resolve(undefined),
};

// ── extensions namespace ──────────────────────────────────────────────────────
export const extensions = {
  getExtension: (_id: string) => undefined,
};

// ── env namespace ─────────────────────────────────────────────────────────────
export const env = {
  openExternal: (_uri: any) => Promise.resolve(true),
};

// ── QuickPickItemKind ─────────────────────────────────────────────────────────
export enum QuickPickItemKind {
  Separator = -1,
  Default = 0,
}

// ── CompletionItemKind ────────────────────────────────────────────────────────
export enum CompletionItemKind {
  Text = 0,
  Method = 1,
  Function = 2,
  Constructor = 3,
  Field = 4,
  Variable = 5,
  Class = 6,
  Interface = 7,
  Module = 8,
  Property = 9,
  Unit = 10,
  Value = 11,
  Enum = 12,
  Keyword = 13,
  Snippet = 14,
  Color = 15,
  File = 16,
  Reference = 17,
  Folder = 18,
  EnumMember = 19,
  Constant = 20,
  Struct = 21,
  Event = 22,
  Operator = 23,
  TypeParameter = 24,
}

// ── MarkdownString ────────────────────────────────────────────────────────────
export class MarkdownString {
  value: string;
  isTrusted?: boolean;
  constructor(value = '') {
    this.value = value;
  }
  appendMarkdown(value: string): this {
    this.value += value;
    return this;
  }
  appendText(value: string): this {
    this.value += value;
    return this;
  }
}

// ── CompletionItem ────────────────────────────────────────────────────────────
export class CompletionItem {
  label: string;
  kind?: CompletionItemKind;
  detail?: string;
  documentation?: MarkdownString | string;
  insertText?: string;
  filterText?: string;
  sortText?: string;
  preselect?: boolean;
  constructor(label: string, kind?: CompletionItemKind) {
    this.label = label;
    this.kind = kind;
  }
}

// ── CompletionTriggerKind ─────────────────────────────────────────────────────
export enum CompletionTriggerKind {
  Invoke = 0,
  TriggerCharacter = 1,
  TriggerForIncompleteCompletions = 2,
}

// ── LanguageModelChatMessage ──────────────────────────────────────────────────
export enum LanguageModelChatMessageRole {
  User = 1,
  Assistant = 2,
}

export class LanguageModelChatMessage {
  constructor(public role: LanguageModelChatMessageRole, public content: string, public name?: string) {}
  static User(content: string, name?: string): LanguageModelChatMessage {
    return new LanguageModelChatMessage(LanguageModelChatMessageRole.User, content, name);
  }
  static Assistant(content: string, name?: string): LanguageModelChatMessage {
    return new LanguageModelChatMessage(LanguageModelChatMessageRole.Assistant, content, name);
  }
}

/** Creates a minimal ExtensionContext mock with an in-memory globalState and SecretStorage. */
export function createMockContext() {
  const store = new Map<string, any>();
  const secretsStore = new Map<string, string>();
  const subscriptions: any[] = [];
  return {
    subscriptions,
    extensionPath: '/tmp/mock-extension',
    extensionUri: Uri.file('/tmp/mock-extension'),
    globalState: {
      get<T>(key: string, defaultValue?: T): T {
        return store.has(key) ? store.get(key) as T : (defaultValue as T);
      },
      async update(key: string, value: any): Promise<void> {
        store.set(key, value);
      },
      keys: () => [...store.keys()],
      setKeysForSync: (_keys: string[]) => { /* no-op */ },
    },
    secrets: {
      get: (key: string) => Promise.resolve(secretsStore.get(key)),
      store: (key: string, value: string) => { secretsStore.set(key, value); return Promise.resolve(); },
      delete: (key: string) => { secretsStore.delete(key); return Promise.resolve(); },
      // VS Code 1.105+. Present here so CredentialStore's orphan reconciliation is testable
      // outside a real extension host.
      keys: () => Promise.resolve([...secretsStore.keys()]),
      onDidChange: (_handler: any) => ({ dispose: () => { /* no-op */ } }),
    },
  };
}
