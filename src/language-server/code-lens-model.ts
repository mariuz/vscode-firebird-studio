/**
 * Pure CodeLens computation for Firebird SQL editors (following vscode-mssql #23371).
 * Emits inline Run, Explain Plan, and active/bound connection actions above SQL statements.
 */

import { splitStatementsWithOffsets } from "../shared/sql-splitter";

export const DEFAULT_MAX_CODELENS_STATEMENTS = 50;

export interface SqlCodeLensSpec {
  /** Character offset in the document where the lens should appear. */
  offset: number;
  title: string;
  tooltip: string;
  command: "firebird.chooseActive" | "firebird.runCurrentStatement" | "firebird.showEstimatedPlan";
  arguments?: any[];
}

export interface ComputeSqlCodeLensesOptions {
  enabled: boolean;
  /** Human-readable label for the document's bound or active Firebird connection, if any. */
  connectionLabel?: string;
  /** URI string of the document, passed along so Run Statement targets the right editor/origin. */
  documentUri?: string;
  /** Upper bound on statements receiving lenses so huge dump scripts stay snappy. */
  maxStatements?: number;
}

const EXPLAINABLE_LEADING_RE = /^(?:SELECT|WITH|UPDATE|DELETE)\b/i;

function stripLeadingComments(sql: string): string {
  let text = sql;
  for (;;) {
    const trimmed = text.replace(/^\s+/, "");
    if (trimmed.startsWith("--")) {
      const nl = trimmed.indexOf("\n");
      text = nl === -1 ? "" : trimmed.slice(nl + 1);
      continue;
    }
    if (trimmed.startsWith("/*")) {
      const end = trimmed.indexOf("*/");
      text = end === -1 ? "" : trimmed.slice(end + 2);
      continue;
    }
    return trimmed;
  }
}

/**
 * Computes the CodeLens descriptors for a `.sql` document.
 *
 * - Returns `[]` when disabled.
 * - Always places a connection switcher lens at the top of the script (attached to the first
 *   statement's line when statements exist, or offset 0 in an empty file).
 * - Places `$(play) Run` on every statement (up to `maxStatements`), plus `$(graph) Explain Plan`
 *   on explainable queries (`SELECT`, `WITH`, `UPDATE`, `DELETE`).
 */
export function computeSqlCodeLenses(
  text: string,
  options: ComputeSqlCodeLensesOptions
): SqlCodeLensSpec[] {
  if (!options.enabled) {
    return [];
  }

  const maxStatements = options.maxStatements ?? DEFAULT_MAX_CODELENS_STATEMENTS;
  const statements = splitStatementsWithOffsets(text);
  const connectionLens = (offset: number): SqlCodeLensSpec => ({
    offset,
    title: options.connectionLabel
      ? `$(database) ${options.connectionLabel}`
      : "$(plug) Select Firebird Connection",
    tooltip: options.connectionLabel
      ? `Active Firebird connection: ${options.connectionLabel} — click to switch`
      : "No active Firebird connection — click to choose one",
    command: "firebird.chooseActive",
  });

  if (statements.length === 0) {
    return [connectionLens(0)];
  }

  const lenses: SqlCodeLensSpec[] = [];
  const limit = Math.min(statements.length, maxStatements);
  let lastLineStartOffset = -1;

  for (let i = 0; i < limit; i++) {
    const stmt = statements[i];
    // Compute the start offset of the line containing `stmt.start` so two tiny statements on one
    // line (`SELECT 1; SELECT 2;`) don't duplicate lenses on the same line.
    const lineStart = text.lastIndexOf("\n", Math.max(0, stmt.start - 1)) + 1;
    if (i > 0 && lineStart === lastLineStartOffset) {
      continue;
    }
    lastLineStartOffset = lineStart;

    if (i === 0) {
      lenses.push(connectionLens(stmt.start));
    }

    lenses.push({
      offset: stmt.start,
      title: "$(play) Run",
      tooltip: "Execute this Firebird SQL statement",
      command: "firebird.runCurrentStatement",
      arguments: [{ sql: stmt.text, baseOffset: stmt.start, documentUri: options.documentUri }],
    });

    if (EXPLAINABLE_LEADING_RE.test(stripLeadingComments(stmt.text))) {
      lenses.push({
        offset: stmt.start,
        title: "$(graph) Explain Plan",
        tooltip: "Show graphical execution plan for this statement",
        command: "firebird.showEstimatedPlan",
        arguments: [stmt.text],
      });
    }
  }

  return lenses;
}
