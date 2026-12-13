/**
 * Results are labelled with, and re-query against, the connection they came from.
 *
 * Before this, every follow-up query the results panel made (paging, primary-key lookup, plans,
 * Edit Data's Apply) passed no connection, so the driver resolved `Global.activeConnection`. While
 * the results webview has focus there is no active text editor, so that resolves to the
 * window-wide connection: whichever was picked last. A history re-run on its original connection,
 * or a run in one of two editors bound to two databases, could then apply an edit to the other
 * database. These tests drive ResultView directly with Driver stubbed, so they see which
 * connection each statement is sent to.
 */

import * as assert from "assert";
import * as vscode from "vscode";
import ResultView from "../result-view";
import { resultsPanelTitle, DEFAULT_RESULTS_TITLE } from "../result-view/results-title";
import { Driver } from "../shared/driver";
import { Global } from "../shared/global";
import { ConnectionOptions } from "../interfaces";

function conn(id: string, database: string, extra: Partial<ConnectionOptions> = {}): ConnectionOptions {
  return { id, host: "db.example", port: 3050, database, user: "SYSDBA", password: "x", role: null, ...extra };
}

suite("resultsPanelTitle()", function () {
  test("names the database file, not the whole path", function () {
    const t = resultsPanelTitle(conn("a", "/var/lib/firebird/data/EMPLOYEE.FDB"));
    assert.strictEqual(t.title, "Results: EMPLOYEE.FDB");
    assert.strictEqual(t.description, "db.example:EMPLOYEE.FDB");
  });

  test("handles Windows paths", function () {
    assert.strictEqual(resultsPanelTitle(conn("a", "C:\\data\\SALES.FDB")).title, "Results: SALES.FDB");
  });

  test("marks embedded databases and a default schema in the description", function () {
    const t = resultsPanelTitle(conn("a", "/tmp/local.fdb", { embedded: true, defaultSchema: "SALES" }));
    assert.strictEqual(t.description, "[embedded] local.fdb · schema SALES");
  });

  test("falls back to the old generic title when no connection is known", function () {
    assert.deepStrictEqual(resultsPanelTitle(undefined), { title: DEFAULT_RESULTS_TITLE, description: "" });
  });
});

suite("ResultView — follow-up queries use the result's own connection", function () {
  const DEV = conn("dev", "/data/DEV.FDB");
  const PROD = conn("prod", "/data/PROD.FDB");

  let calls: { sql: string; connection?: ConnectionOptions }[];
  let restore: Array<() => void>;
  let warnings: string[];
  let view: ResultView;
  let createdTitles: string[];

  setup(function () {
    calls = [];
    warnings = [];
    createdTitles = [];
    restore = [];

    const origRunQuery = Driver.runQuery;
    (Driver as any).runQuery = async (sql: string, connection?: ConnectionOptions) => {
      calls.push({ sql, connection });
      if (/RDB\$RELATION_CONSTRAINTS|PRIMARY KEY/i.test(sql)) { return [{ FIELD_NAME: "ID" }]; }
      return [];
    };
    restore.push(() => { (Driver as any).runQuery = origRunQuery; });

    const win: any = vscode.window;
    const origWarn = win.showWarningMessage;
    win.showWarningMessage = (msg: string) => { warnings.push(msg); return Promise.resolve("Apply"); };
    restore.push(() => { win.showWarningMessage = origWarn; });

    const origCreate = win.createWebviewPanel;
    win.createWebviewPanel = (...args: any[]) => {
      createdTitles.push(args[1]);
      return origCreate(...args);
    };
    restore.push(() => { win.createWebviewPanel = origCreate; });

    // The window-wide connection is PROD, as it would be after the user last picked it in another
    // editor. No text editor is active, as when the results webview has focus.
    (Global as any)._globalActiveConnection = PROD;
    restore.push(() => { (Global as any)._globalActiveConnection = undefined; });

    view = new ResultView("/mock/path");
  });

  teardown(function () {
    view.dispose();
    restore.reverse().forEach(r => r());
  });

  function batch(): any[] {
    return [{ sql: "SELECT * FROM CUSTOMERS", rows: [{ ID: 1, NAME: "a" }], durationMs: 1 }];
  }

  test("a batch is titled after the connection it ran on, not the active one", function () {
    view.displayBatch(batch(), "10", false, DEV);
    assert.deepStrictEqual(createdTitles, ["Results: DEV.FDB"]);
  });

  test("an open panel is retitled by the next result", function () {
    view.displayBatch(batch(), "10", false, DEV);
    view.displayBatch(batch(), "10", false, PROD);
    assert.strictEqual((view as any).panel.title, "Results: PROD.FDB");
  });

  test("Edit Data's Apply runs every statement on the result's connection and names it", async function () {
    view.displayBatch(batch(), "10", false, DEV);
    view.handleMessage({
      command: "applyChanges",
      data: {
        requestId: "r1", tableName: "CUSTOMERS", columns: ["ID", "NAME"],
        changes: [{ type: "update", originalRow: ["1", "a"], values: [{ colIndex: 1, value: "b" }] }],
      },
    } as any);
    await new Promise(r => setTimeout(r, 20));

    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0].includes("on db.example:DEV.FDB"), `confirmation should name the database: ${warnings[0]}`);
    assert.ok(calls.length >= 2, "expected a primary-key lookup and an UPDATE");
    const update = calls.find(c => /^UPDATE/i.test(c.sql));
    assert.ok(update, "an UPDATE should have been issued");
    for (const c of calls) {
      assert.strictEqual(c.connection?.id, "dev", `${c.sql.slice(0, 40)}… went to ${c.connection?.id ?? "the active connection"}`);
    }
  });

  test("a primary-key lookup goes to the result's connection", async function () {
    view.displayBatch(batch(), "10", false, DEV);
    view.handleMessage({ command: "getPrimaryKey", data: { requestId: "r2", tableName: "CUSTOMERS" } } as any);
    await new Promise(r => setTimeout(r, 20));
    assert.ok(calls.length > 0);
    assert.ok(calls.every(c => c.connection?.id === "dev"));
  });

  test("without an explicit connection, the active one at display time is captured", function () {
    view.display([{ ID: 1 }], "10");
    assert.strictEqual((view as any).resultConnection, PROD);
    assert.deepStrictEqual(createdTitles, ["Results: PROD.FDB"]);
  });

  test("the table-diagram request carries the result's connection", function () {
    let emitted: any;
    view.on("viewTableDiagram", (d: any) => { emitted = d; });
    view.displayBatch(batch(), "10", false, DEV);
    view.handleMessage({ command: "viewTableDiagram", data: { tableName: "CUSTOMERS" } } as any);
    assert.strictEqual(emitted.connection, DEV);
    assert.strictEqual(emitted.tableName, "CUSTOMERS");
  });

  test("bottom-Panel WebviewView host displays the connection description and clears it when unknown", function () {
    (Global as any)._globalActiveConnection = undefined;
    let disposeHandler: (() => void) | undefined;
    const fakeView: any = {
      description: undefined,
      show: () => {},
      webview: { options: {}, html: "", postMessage: () => {}, onDidReceiveMessage: () => ({ dispose: () => {} }) },
      onDidDispose: (fn: () => void) => { disposeHandler = fn; return { dispose: () => {} }; },
    };

    // Label before resolveWebviewView — pending description is applied on resolve
    view.display([{ ID: 1 }], "10", "CUSTOMERS", { connection: DEV });
    view.resolveWebviewView(fakeView);
    assert.strictEqual(fakeView.description, "db.example:DEV.FDB");

    // Retitling while resolved updates description in place; undefined connection clears it
    view.displayEditable([{ ID: 1 }], "10", "CUSTOMERS", { connection: PROD });
    assert.strictEqual(fakeView.description, "db.example:PROD.FDB");

    view.display([{ ID: 1 }], "10");
    assert.strictEqual(fakeView.description, undefined);

    disposeHandler?.();
  });

  test("fetchPage, getQueryPlan, and getActualPlan all route to the result's captured connection", async function () {
    let planConn: ConnectionOptions | undefined;
    let indexConn: ConnectionOptions | undefined;
    let actualConn: ConnectionOptions | undefined;

    const origPlan = Driver.getQueryPlan;
    const origIdx = Driver.getTableIndexMetadata;
    const origActual = Driver.getActualPlan;
    (Driver as any).getQueryPlan = async (_sql: string, c?: ConnectionOptions) => {
      planConn = c;
      return "PLAN (CUSTOMERS NATURAL)";
    };
    (Driver as any).getTableIndexMetadata = async (_tables: string[], c?: ConnectionOptions) => {
      indexConn = c;
      return [];
    };
    (Driver as any).getActualPlan = async (_sql: string, c?: ConnectionOptions) => {
      actualConn = c;
      return [];
    };
    restore.push(() => {
      (Driver as any).getQueryPlan = origPlan;
      (Driver as any).getTableIndexMetadata = origIdx;
      (Driver as any).getActualPlan = origActual;
    });

    view.displayBatch(batch(), "10", false, DEV);
    view.handleMessage({ command: "getData", data: {} } as any);
    view.handleMessage({
      command: "fetchPage",
      data: { requestId: "p1", sql: "SELECT * FROM CUSTOMERS", offset: 0, table: "CUSTOMERS", filters: [] },
    } as any);
    view.handleMessage({ command: "getQueryPlan", data: { requestId: "qp1", sql: "SELECT * FROM CUSTOMERS" } } as any);
    view.handleMessage({ command: "getActualPlan", data: { requestId: "ap1", sql: "SELECT * FROM CUSTOMERS" } } as any);
    await new Promise(r => setTimeout(r, 30));

    assert.strictEqual(planConn?.id, "dev");
    assert.strictEqual(indexConn?.id, "dev");
    assert.strictEqual(actualConn?.id, "dev");
    assert.ok(calls.every(c => c.connection?.id === "dev"));
  });

  test("applyChanges handles validation guards, modal cancellation, insert/delete counts, and driver errors", async function () {
    const sent: any[] = [];
    view.displayBatch(batch(), "10", false, DEV);
    (view as any).panel.webview.postMessage = (m: any) => sent.push(m);

    // Guard 1: missing tableName
    view.handleMessage({ command: "applyChanges", data: { requestId: "g1", tableName: "", columns: ["ID"], changes: [{ type: "delete" }] } } as any);
    // Guard 2: empty changes
    view.handleMessage({ command: "applyChanges", data: { requestId: "g2", tableName: "CUSTOMERS", columns: ["ID"], changes: [] } } as any);
    await new Promise(r => setTimeout(r, 10));
    assert.strictEqual(sent.filter(m => m.command === "applyResult" && m.data.cancelled).length, 2);

    // Guard 3: user cancels confirmation modal
    (vscode.window as any).showWarningMessage = () => Promise.resolve(undefined);
    view.handleMessage({
      command: "applyChanges",
      data: {
        requestId: "g3",
        tableName: "CUSTOMERS",
        columns: ["ID", "NAME"],
        changes: [
          { type: "insert", values: [{ colIndex: 0, value: "2" }, { colIndex: 1, value: "x" }] },
          { type: "delete", originalRow: ["1", "a"] },
        ],
      },
    } as any);
    await new Promise(r => setTimeout(r, 15));
    assert.strictEqual(sent.filter(m => m.command === "applyResult" && m.data.cancelled).length, 3);

    // Driver failure during Apply still targets DEV and reports failure result
    (vscode.window as any).showWarningMessage = () => Promise.resolve("Apply");
    (Driver as any).runQuery = async (sql: string, c?: ConnectionOptions) => {
      calls.push({ sql, connection: c });
      if (/^DELETE/i.test(sql)) { throw new Error("FK violation"); }
      return [{ FIELD_NAME: "ID" }];
    };
    view.handleMessage({
      command: "applyChanges",
      data: {
        requestId: "g4",
        tableName: "CUSTOMERS",
        columns: ["ID", "NAME"],
        changes: [{ type: "delete", originalRow: ["1", "a"] }],
      },
    } as any);
    await new Promise(r => setTimeout(r, 20));
    const applied = sent.find(m => m.command === "applyResult" && m.data.requestId === "g4");
    assert.ok(applied);
    assert.strictEqual(applied.data.results[0].error, "FK violation");
    assert.ok(calls.every(c => c.connection?.id === "dev"));
  });
});
