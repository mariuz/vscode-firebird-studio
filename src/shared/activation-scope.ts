/**
 * Pure helpers governing what work `activate()` performs immediately versus defers until the
 * current window actually engages with Firebird SQL (an open `.sql` / `.fbnb` document, a
 * `.vscode/firebird.json` workspace file, or opening the DB Explorer tree view).
 *
 * Why this matters (see ROADMAP.md, "Check that opening the Copilot window does not activate the
 * extension", mirroring vscode-mssql 1.48.1):
 *   - `contributes.chatInstructions` is static markdown (`when`-gated on `.sql`/`.fbnb`) and never
 *     activates the extension.
 *   - `contributes.chatParticipants` (`onChatParticipant:...`) and `contributes.languageModelTools`
 *     (`onLanguageModelTool:...`) activate only when `@firebird` is addressed or a `firebird_*`
 *     tool is invoked.
 *   - `contributes.mcpServerDefinitionProviders` (`onMcpCollection:firebird-mcp`) *does* wake the
 *     extension when the Copilot Chat / Agent window enumerates MCP providers, even in a workspace
 *     with no SQL files. Deferring global default-connection auto-activation (which creates the
 *     status-bar item and shows an "Active connection: ..." toast) until Firebird context is
 *     present keeps that background wakeup completely silent and side-effect-free.
 */

export interface FirebirdContextSignals {
  /** Workspace contains `.vscode/firebird.json` with at least one connection. */
  hasWorkspaceConnections: boolean;
  /** At least one open text document or notebook is SQL / Firebird Notebook. */
  hasSqlOrNotebookOpen: boolean;
  /** The user (or test harness) has expanded/opened the Firebird DB Explorer view. */
  explorerViewOpened: boolean;
}

export function isFirebirdDocumentLike(doc: {
  languageId?: string;
  uri?: { path?: string; fsPath?: string; toString(): string };
}): boolean {
  const lang = doc.languageId?.toLowerCase();
  if (lang === "sql" || lang === "firebird" || lang === "firebird-sql") {
    return true;
  }
  const rawPath = (doc.uri?.fsPath || doc.uri?.path || doc.uri?.toString() || "").toLowerCase();
  return rawPath.endsWith(".sql") || rawPath.endsWith(".fbnb");
}

export function hasOpenFirebirdDocuments(
  textDocuments: ReadonlyArray<{ languageId?: string; uri?: { path?: string; fsPath?: string; toString(): string } }> = [],
  notebookDocuments: ReadonlyArray<{ notebookType?: string; uri?: { toString(): string } }> = []
): boolean {
  if (textDocuments.some(isFirebirdDocumentLike)) {
    return true;
  }
  return notebookDocuments.some(
    nb => nb.notebookType === "firebird-notebook" || (nb.uri?.toString().toLowerCase().endsWith(".fbnb") ?? false)
  );
}

/**
 * Decides whether a global saved `isDefault` connection should auto-activate right now.
 * Workspace-scoped `.vscode/firebird.json` connections always activate immediately; global saved
 * defaults wait until the window shows any Firebird activity so opening Copilot Chat in an
 * unrelated Python/Rust/TS project never pops a Firebird connection toast or status-bar item.
 */
export function shouldAutoActivateGlobalDefault(signals: FirebirdContextSignals): boolean {
  return (
    signals.hasWorkspaceConnections ||
    signals.hasSqlOrNotebookOpen ||
    signals.explorerViewOpened
  );
}
