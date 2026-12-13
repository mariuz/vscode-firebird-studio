import { ConnectionOptions } from "../interfaces";
import { getConnectionLabel, getDatabaseFileName } from "../shared/utils";

/** The results panel's title when nothing says which database the rows came from. */
export const DEFAULT_RESULTS_TITLE = "Firebird Query Results";

/**
 * The title of the results panel for a run against `conn`, plus a longer description for hosts
 * that can show one (the bottom-Panel `WebviewView`).
 *
 * Connections bind per editor (`firebird.newEditorConnectionBehavior`), so two editors can send
 * results from two databases into one panel. Before this, both were titled "Firebird Query
 * Results" and nothing said which was which. The title names the database file, which is what
 * tells two results apart. The description adds host and schema, for when two servers have a
 * database with the same name.
 */
export function resultsPanelTitle(conn: ConnectionOptions | undefined): { title: string; description: string } {
  if (!conn || !conn.database) {
    return { title: DEFAULT_RESULTS_TITLE, description: "" };
  }
  const dbName = getDatabaseFileName(conn.database);
  const schema = conn.defaultSchema ? ` · schema ${conn.defaultSchema}` : "";
  return {
    title: `Results: ${dbName}`,
    description: `${getConnectionLabel(conn)}${schema}`,
  };
}
