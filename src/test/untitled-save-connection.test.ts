import * as assert from "assert";
import * as vscode from "vscode";
import { Global, DocumentLike } from "../shared/global";
import { ConnectionOptions } from "../interfaces";

function conn(id: string, database: string): ConnectionOptions {
  return { id, host: "localhost", port: 3050, database, user: "SYSDBA", password: "x", role: null };
}

function doc(uriStr: string, text: string): DocumentLike {
  const scheme = uriStr.split(":")[0];
  return {
    uri: { scheme, toString: () => uriStr },
    getText: () => text,
  };
}

suite("Global — preserving per-editor connections across untitled Save As", function () {
  const DEV = conn("dev", "/data/dev.fdb");
  const PROD = conn("prod", "/data/prod.fdb");
  const STAGE = conn("stage", "/data/stage.fdb");

  let origActiveEditor: any;

  setup(function () {
    origActiveEditor = vscode.window.activeTextEditor;
    (Global as any)._globalActiveConnection = undefined;
    (Global as any).editorConnections = new Map();
    (Global as any).recentlyClosedUntitled = [];
    (Global as any).lastActiveUri = undefined;
  });

  teardown(function () {
    (vscode.window as any).activeTextEditor = origActiveEditor;
    (Global as any)._globalActiveConnection = undefined;
    (Global as any).editorConnections = new Map();
    (Global as any).recentlyClosedUntitled = [];
    (Global as any).lastActiveUri = undefined;
  });

  test("Order 1 (close before focus): saving an untitled editor carries its connection to the new file: URI", function () {
    const sql = "SELECT * FROM CUSTOMERS WHERE ACTIVE = 1;\n";
    const untitled = doc("untitled:Untitled-1", sql);
    const saved = doc("file:///workspace/customers.sql", sql);

    // Untitled-1 was bound to DEV, while another tab later switched the window-wide fallback to PROD.
    Global.setEditorConnection(untitled.uri.toString(), DEV);
    (Global as any)._globalActiveConnection = PROD;

    // Save As closes untitled:Untitled-1 and opens file:///workspace/customers.sql.
    Global.handleCloseTextDocument(untitled, 1000);
    assert.strictEqual(Global.hasEditorConnection(untitled.uri.toString()), false);

    (vscode.window as any).activeTextEditor = { document: saved };
    const prev = Global.trackActiveUri(saved.uri.toString());
    const adopted = Global.adoptSavedUntitledConnection(saved, { prevActiveUri: prev, now: 1200 });

    assert.strictEqual(adopted, true);
    assert.strictEqual(Global.getEditorConnection(saved.uri.toString())?.id, "dev");
    assert.strictEqual(Global.activeConnection?.id, "dev", "next query must run on DEV, not PROD");
  });

  test("Order 2 (focus before close): transfers binding when editor pane swaps to file: before untitled model disposes", function () {
    const sql = "SELECT COUNT(*) FROM ORDERS;\n";
    const untitled = doc("untitled:Untitled-2", sql);
    const saved = doc("file:///workspace/orders.sql", sql);

    Global.setEditorConnection(untitled.uri.toString(), DEV);
    (Global as any)._globalActiveConnection = PROD;
    Global.trackActiveUri(untitled.uri.toString());

    // Editor pane now displays saved file:, while untitled is still in workspace.textDocuments.
    (vscode.window as any).activeTextEditor = { document: saved };
    const prev = Global.trackActiveUri(saved.uri.toString());
    const adopted = Global.adoptSavedUntitledConnection(saved, {
      prevActiveUri: prev,
      openDocuments: [untitled, saved],
      visibleUris: new Set([saved.uri.toString()]),
      now: 2000,
    });

    assert.strictEqual(adopted, true);
    assert.strictEqual(Global.hasEditorConnection(untitled.uri.toString()), false);
    assert.strictEqual(Global.activeConnection?.id, "dev");

    // Subsequent close event on the disposed untitled model is a clean no-op.
    Global.handleCloseTextDocument(untitled, 2010);
    assert.strictEqual(Global.activeConnection?.id, "dev");
  });

  test("preserves an explicit 'none' (null) binding across Save As instead of attaching to the last global database", function () {
    const sql = "-- scratch query, intentionally disconnected\nSELECT 1 FROM RDB$DATABASE;";
    const untitled = doc("untitled:Untitled-3", sql);
    const saved = doc("file:///workspace/scratch.sql", sql);

    Global.setEditorConnection(untitled.uri.toString(), null);
    (Global as any)._globalActiveConnection = PROD;

    Global.handleCloseTextDocument(untitled, 3000);
    (vscode.window as any).activeTextEditor = { document: saved };
    const adopted = Global.adoptSavedUntitledConnection(saved, { now: 3100 });

    assert.strictEqual(adopted, true);
    assert.strictEqual(Global.hasEditorConnection(saved.uri.toString()), true);
    assert.strictEqual(Global.getEditorConnection(saved.uri.toString()), null);
    assert.strictEqual(Global.activeConnection, undefined);
  });

  test("Save All on a background untitled tab transfers its binding without disturbing the focused editor", function () {
    const activeDoc = doc("file:///workspace/prod.sql", "SELECT * FROM AUDIT_LOG;");
    const bgUntitled = doc("untitled:Untitled-4", "SELECT * FROM STAGING_ITEMS;");
    const bgSaved = doc("file:///workspace/staging.sql", "SELECT * FROM STAGING_ITEMS;");

    Global.setEditorConnection(activeDoc.uri.toString(), PROD);
    Global.setEditorConnection(bgUntitled.uri.toString(), STAGE);
    (Global as any)._globalActiveConnection = PROD;
    (vscode.window as any).activeTextEditor = { document: activeDoc };
    Global.trackActiveUri(activeDoc.uri.toString());

    Global.handleCloseTextDocument(bgUntitled, 4000);
    const adopted = Global.adoptSavedUntitledConnection(bgSaved, { now: 4050 });

    assert.strictEqual(adopted, true);
    assert.strictEqual(Global.getEditorConnection(bgSaved.uri.toString())?.id, "stage");
    assert.strictEqual(Global.activeConnection?.id, "prod", "focused editor keeps PROD");

    // Switching to the saved background tab later finds STAGE waiting for it.
    (vscode.window as any).activeTextEditor = { document: bgSaved };
    assert.strictEqual(Global.activeConnection?.id, "stage");
  });

  test("does not adopt a discarded untitled editor after the save window expires or when text differs", function () {
    const untitled = doc("untitled:Untitled-5", "SELECT * FROM A;");
    Global.setEditorConnection(untitled.uri.toString(), DEV);
    Global.handleCloseTextDocument(untitled, 1000);

    const differentFile = doc("file:///workspace/b.sql", "SELECT * FROM B;");
    assert.strictEqual(Global.adoptSavedUntitledConnection(differentFile, { now: 1100 }), false);

    const lateSameText = doc("file:///workspace/a.sql", "SELECT * FROM A;");
    const afterExpiry = 1000 + Global.UNTITLED_SAVE_WINDOW_MS + 1;
    assert.strictEqual(Global.adoptSavedUntitledConnection(lateSameText, { now: afterExpiry }), false);
    assert.strictEqual(Global.hasEditorConnection(lateSameText.uri.toString()), false);
  });

  test("never overwrites a file: document that already has its own binding", function () {
    const sql = "SELECT 1 FROM RDB$DATABASE;";
    const untitled = doc("untitled:Untitled-6", sql);
    const existing = doc("file:///workspace/existing.sql", sql);

    Global.setEditorConnection(existing.uri.toString(), PROD);
    Global.setEditorConnection(untitled.uri.toString(), DEV);
    Global.handleCloseTextDocument(untitled, 5000);

    assert.strictEqual(Global.adoptSavedUntitledConnection(existing, { now: 5050 }), false);
    assert.strictEqual(Global.getEditorConnection(existing.uri.toString())?.id, "prod");
  });

  test("closing a regular file: document drops its binding without stashing an untitled entry", function () {
    const fileDoc = doc("file:///workspace/temp.sql", "SELECT 1 FROM RDB$DATABASE;");
    Global.setEditorConnection(fileDoc.uri.toString(), DEV);
    Global.handleCloseTextDocument(fileDoc, 6000);

    assert.strictEqual(Global.hasEditorConnection(fileDoc.uri.toString()), false);
    assert.strictEqual((Global as any).recentlyClosedUntitled.length, 0);
  });

  test("handles undefined document, Order 2 background visibleUris scan, onAdopt callback, and status bar updates", function () {
    assert.strictEqual(Global.adoptSavedUntitledConnection(undefined), false);

    // Order 2 when a background untitled tab (not prevActiveUri) was replaced via Save All before close fired
    const active = doc("file:///workspace/active.sql", "SELECT 1;");
    const bgUntitled = doc("untitled:Untitled-9", "SELECT 99 FROM RDB$DATABASE;");
    const bgSaved = doc("file:///workspace/ninety-nine.sql", "SELECT 99 FROM RDB$DATABASE;");

    Global.setEditorConnection(active.uri.toString(), PROD);
    Global.setEditorConnection(bgUntitled.uri.toString(), STAGE);
    Global.trackActiveUri(active.uri.toString());

    const retargeted: Array<[string, string]> = [];
    const adopted = Global.adoptSavedUntitledConnection(bgSaved, {
      prevActiveUri: active.uri.toString(),
      openDocuments: [active, bgUntitled, bgSaved],
      visibleUris: new Set([active.uri.toString(), bgSaved.uri.toString()]),
      onAdopt: (from, to) => retargeted.push([from, to]),
    });

    assert.strictEqual(adopted, true);
    assert.deepStrictEqual(retargeted, [["untitled:Untitled-9", "file:///workspace/ninety-nine.sql"]]);
    assert.strictEqual(Global.getEditorConnection(bgSaved.uri.toString())?.id, "stage");

    // Status bar & embedded formatting + connection outcome reporting
    Global.initStatusBarItems();
    const emb = { ...DEV, id: "emb", embedded: true };
    Global.activeConnection = emb;
    Global.refreshStatusBarForActiveEditor();
    Global.reportConnectionOutcome("emb", new Error("ECONNRESET"));
    Global.reportConnectionOutcome("emb", undefined);
    Global.activeConnection = undefined;
    Global.refreshStatusBarForActiveEditor();
    assert.strictEqual(Global.globalActiveConnection, undefined);
  });
});
