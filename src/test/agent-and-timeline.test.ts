import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { isAgentManagedWorkspace } from "../shared/agent-workspace";
import { decideWhatsNewAction } from "../shared/changelog-notice";
import { Global } from "../shared/global";
import { QueryHistoryProvider } from "../query-history/query-history-provider";
import {
  QueryTimelineProvider,
  historyEntryToTimelineItem,
  registerQueryTimelineIfSupported,
} from "../query-history/timeline-provider";
import { createMockContext } from "./mocks/vscode";
import { ConnectionOptions } from "../interfaces";

function conn(id: string, database: string): ConnectionOptions {
  return { id, host: "localhost", port: 3050, database, user: "SYSDBA", password: "x", role: null };
}

suite("Agent-managed workspace behavior (VS Code 1.150+ workspace.isAgentManaged)", function () {
  test("isAgentManagedWorkspace() feature-detects strictly boolean true", function () {
    assert.strictEqual(isAgentManagedWorkspace({}), false);
    assert.strictEqual(isAgentManagedWorkspace({ isAgentManaged: false }), false);
    assert.strictEqual(isAgentManagedWorkspace({ isAgentManaged: undefined }), false);
    assert.strictEqual(isAgentManagedWorkspace({ isAgentManaged: "true" }), false);
    assert.strictEqual(isAgentManagedWorkspace({ isAgentManaged: true }), true);
  });

  test("decideWhatsNewAction() defers What's New in an agent window without burning LastShownVersionKey", function () {
    assert.strictEqual(decideWhatsNewAction("0.2.9", "0.3.0", true), "defer");
    assert.strictEqual(decideWhatsNewAction(undefined, "0.3.0", true), "defer");
    assert.strictEqual(decideWhatsNewAction("0.3.0", "0.3.0", false), "none");
    assert.strictEqual(decideWhatsNewAction(undefined, "0.3.0", false), "recordOnly");
    assert.strictEqual(decideWhatsNewAction("0.2.9", "0.3.0", false), "showAndRecord");
  });

  test("Global.activeConnection suppresses showInformationMessage toast when workspace.isAgentManaged is true", function () {
    const ws: any = vscode.workspace;
    const win: any = vscode.window;
    const origShowInfo = win.showInformationMessage;
    const origAgent = ws.isAgentManaged;
    const shown: string[] = [];
    win.showInformationMessage = (msg: string) => {
      shown.push(msg);
      return Promise.resolve(undefined);
    };

    try {
      (Global as any)._globalActiveConnection = undefined;
      ws.isAgentManaged = true;
      Global.activeConnection = conn("c1", "/data/agent.fdb");
      assert.strictEqual(Global.activeConnection?.id, "c1", "activeConnection must still be set for tools");
      assert.strictEqual(shown.length, 0, "must not pop an interactive toast inside an agent window");

      ws.isAgentManaged = false;
      Global.activeConnection = conn("c2", "/data/human.fdb");
      assert.strictEqual(shown.length, 1);
      assert.ok(shown[0].includes("human.fdb"));
    } finally {
      ws.isAgentManaged = origAgent;
      win.showInformationMessage = origShowInfo;
      (Global as any)._globalActiveConnection = undefined;
    }
  });
});

suite("Query Timeline provider (VS Code 1.145+ workspace.registerTimelineProvider)", function () {
  let history: QueryHistoryProvider;

  setup(function () {
    const ctx = createMockContext() as unknown as vscode.ExtensionContext;
    history = new QueryHistoryProvider(ctx);
  });

  teardown(function () {
    history.dispose();
  });

  test("registerQueryTimelineIfSupported() is a graceful no-op on VS Code builds before 1.145", function () {
    const reg = registerQueryTimelineIfSupported(history, {});
    assert.strictEqual(reg, undefined);
  });

  test("registers for file and untitled schemes when registerTimelineProvider is available", function () {
    let captured: { id: string; label: string; scheme: any; provider: any } | undefined;
    let disposed = false;
    const reg = registerQueryTimelineIfSupported(history, {
      registerTimelineProvider(id, label, scheme, provider) {
        captured = { id, label, scheme, provider };
        return { dispose: () => { disposed = true; } };
      },
    });

    assert.ok(reg);
    assert.ok(captured);
    assert.strictEqual(captured!.id, "firebird.queryHistory");
    assert.deepStrictEqual(captured!.scheme, ["file", "untitled"]);

    reg!.dispose();
    assert.strictEqual(disposed, true);
  });

  test("lists only executions from the requested document, newest first, with cursor/limit paging", async function () {
    const fileA = "file:///proj/a.sql";
    const fileB = "file:///proj/b.sql";

    await history.add({ sql: "SELECT 1 FROM RDB$DATABASE", durationMs: 5, rowCount: 1, connectionLabel: "localhost:dev.fdb", documentUri: fileA });
    // Ensure distinct ids across rapid adds
    await new Promise(r => setTimeout(r, 2));
    await history.add({ sql: "SELECT * FROM OTHER", durationMs: 9, rowCount: 4, connectionLabel: "localhost:prod.fdb", documentUri: fileB });
    await new Promise(r => setTimeout(r, 2));
    await history.add({ sql: "SELECT * FROM BROKEN", durationMs: 3, error: "Table unknown BROKEN", connectionLabel: "localhost:dev.fdb", documentUri: fileA });
    await new Promise(r => setTimeout(r, 2));
    // Tree action without documentUri must not appear in fileA's timeline
    await history.add({ sql: "SELECT FIRST 100 * FROM CUSTOMERS", durationMs: 2, rowCount: 10 });

    const provider = new QueryTimelineProvider(history);
    const changedUris: Array<string | undefined> = [];
    provider.onDidChangeTimeline(u => changedUris.push(u?.toString()));

    const page1 = provider.provideTimeline(vscode.Uri.parse(fileA), { limit: 1 });
    assert.strictEqual(page1.items.length, 1);
    assert.ok(page1.items[0].label.includes("BROKEN"));
    assert.strictEqual((page1.items[0].iconPath as vscode.ThemeIcon).id, "error");
    assert.ok(page1.items[0].description?.includes("localhost:dev.fdb"));
    assert.ok(page1.items[0].description?.includes("error"));
    assert.ok(page1.cursor, "expected a cursor when more entries remain");

    const page2 = provider.provideTimeline(vscode.Uri.parse(fileA), { cursor: page1.cursor, limit: 5 });
    assert.strictEqual(page2.items.length, 1);
    assert.ok(page2.items[0].label.includes("SELECT 1"));
    assert.strictEqual((page2.items[0].iconPath as vscode.ThemeIcon).id, "database");
    assert.ok(page2.items[0].description?.includes("1 row(s)"));
    assert.strictEqual(page2.cursor, undefined);

    await history.add({ sql: "COMMIT", durationMs: 1, documentUri: fileA });
    assert.deepStrictEqual(changedUris, [fileA]);

    provider.dispose();
  });

  test("retargetDocument() moves an untitled buffer's executions onto its saved file: URI", async function () {
    const untitledUri = "untitled:Untitled-1";
    const savedUri = "file:///proj/saved.sql";

    await history.add({ sql: "SELECT * FROM EMPLOYEE", durationMs: 12, rowCount: 42, documentUri: untitledUri });
    assert.strictEqual(history.getEntriesForDocument(untitledUri).length, 1);
    assert.strictEqual(history.getEntriesForDocument(savedUri).length, 0);

    const moved = await history.retargetDocument(untitledUri, savedUri);
    assert.strictEqual(moved, true);
    assert.strictEqual(history.getEntriesForDocument(untitledUri).length, 0);
    assert.strictEqual(history.getEntriesForDocument(savedUri).length, 1);

    // No-op when nothing matches
    assert.strictEqual(await history.retargetDocument(untitledUri, savedUri), false);
  });

  test("historyEntryToTimelineItem() uses vscode.TimelineItem constructor when present", function () {
    class FakeTimelineItem {
      constructor(public label: string, public timestamp: number) {}
    }
    (vscode as any).TimelineItem = FakeTimelineItem;
    try {
      const item = historyEntryToTimelineItem({
        id: "123",
        sql: "SELECT   *\n  FROM   SALES",
        executedAt: "2026-12-13T10:00:00.000Z",
        rowCount: 7,
        durationMs: 11,
        connectionLabel: "localhost:sales.fdb",
      });
      assert.ok(item instanceof FakeTimelineItem);
      assert.strictEqual(item.label, "SELECT * FROM SALES");
      assert.strictEqual(item.timestamp, Date.parse("2026-12-13T10:00:00.000Z"));
      assert.strictEqual(item.command?.command, "firebird.history.open");
    } finally {
      delete (vscode as any).TimelineItem;
    }
  });

  test("handles long SQL truncation, empty SQL, invalid dates, default options, delete, and clear", async function () {
    const uriStr = "file:///proj/edge.sql";
    const longSql = "SELECT " + "A, ".repeat(30) + "B FROM SOME_VERY_LONG_TABLE_NAME";
    const edgeItem = historyEntryToTimelineItem({
      id: "e1",
      sql: longSql,
      executedAt: "not-a-date",
    });
    assert.ok(edgeItem.label.endsWith("..."));
    assert.strictEqual(edgeItem.timestamp, 0);
    assert.strictEqual(edgeItem.description, "");

    const blankItem = historyEntryToTimelineItem({
      id: "e2",
      sql: "   ",
      executedAt: "2026-12-13T10:00:00.000Z",
    });
    assert.strictEqual(blankItem.label, "(empty query)");

    await history.add({ sql: "SELECT 1", durationMs: 2, documentUri: uriStr });
    const provider = new QueryTimelineProvider(history);
    const events: Array<string | undefined> = [];
    provider.onDidChangeTimeline(u => events.push(u?.toString()));

    // Default options (no cursor or limit) returns all entries for the URI
    const all = provider.provideTimeline(vscode.Uri.parse(uriStr));
    assert.strictEqual(all.items.length, 1);
    assert.strictEqual(all.cursor, undefined);

    // Deleting and clearing fire timeline notifications
    const entryId = history.getEntries()[0].id;
    await history.delete(entryId);
    await history.clear();
    history.refresh();
    assert.deepStrictEqual(events, [uriStr, undefined, undefined]);
    assert.deepStrictEqual(history.getEntriesForDocument(""), []);
    assert.strictEqual(await history.retargetDocument("", uriStr), false);
    assert.strictEqual(await history.retargetDocument(uriStr, uriStr), false);

    provider.dispose();
  });
});

suite("Release workflow — OIDC Trusted Publishing & fallback invariants", function () {
  const workflowPath = path.join(__dirname, "..", "..", ".github", "workflows", "release.yml");
  const yaml = fs.readFileSync(workflowPath, "utf8");

  test("grants id-token: write for VS Marketplace OIDC exchange", function () {
    assert.match(yaml, /id-token:\s*write/);
  });

  test("runs on Node >= 22 so @vscode/vsce 4.x (--oidc) can execute", function () {
    const match = /node-version:\s*"?(\d+)"?/.exec(yaml);
    assert.ok(match, "expected node-version in release.yml");
    assert.ok(Number(match![1]) >= 22, `expected Node >= 22, found ${match![1]}`);
  });

  test("keeps both OIDC (--oidc) and VSCE_PAT fallback steps plus explicit skip warning", function () {
    assert.match(yaml, /vsce@\^4 publish --oidc/);
    assert.match(yaml, /VSCE_TRUSTED_PUBLISHING/);
    assert.match(yaml, /VSCE_PAT:\s*\$\{\{\s*secrets\.VSCE_PAT\s*\}\}/);
    assert.match(yaml, /::warning::Neither VSCE_TRUSTED_PUBLISHING \(OIDC\) nor VSCE_PAT is configured/);
  });
});
