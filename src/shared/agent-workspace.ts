import { workspace } from "vscode";

/**
 * Runtime feature-detected wrapper around `workspace.isAgentManaged` (finalized in VS Code 1.150).
 *
 * Kept behind a structural check rather than bumping `engines.vscode` above `^1.110.0`, so the
 * extension remains installable in Cursor, VSCodium, and older stable VS Code builds while still
 * suppressing unsolicited human-facing toasts/modals inside the Agents window on 1.150+.
 */
export function isAgentManagedWorkspace(
  ws: { isAgentManaged?: unknown } = workspace as { isAgentManaged?: unknown }
): boolean {
  return ws?.isAgentManaged === true;
}
