import * as assert from "assert";
import * as path from "path";
import ResultView from "../result-view";
import {
  EditorResultsCache,
  normalizeMultiResultsLayout,
  shouldSwitchResultsForEditor,
} from "../result-view/multi-results";
import { ConnectionOptions } from "../interfaces";
import { installWebviewStubs, loadWebviewModule } from "./webview-harness";

const RESULT_APP_JS = path.join(__dirname, "..", "..", "src", "result-view", "htmlContent", "js", "app.js");

function conn(id: string, database: string): ConnectionOptions {
  return { id, host: "localhost", port: 3050, database, user: "SYSDBA", password: "x", role: null };
}

suite("Multi-results layout & Follow Active Editor (mssql 1.48.0)", function () {
  test("normalizeMultiResultsLayout() accepts tabs, split, stacked and defaults to tabs", function () {
    assert.strictEqual(normalizeMultiResultsLayout("tabs"), "tabs");
    assert.strictEqual(normalizeMultiResultsLayout("split"), "split");
    assert.strictEqual(normalizeMultiResultsLayout("stacked"), "stacked");
    assert.strictEqual(normalizeMultiResultsLayout("unknown"), "tabs");
    assert.strictEqual(normalizeMultiResultsLayout(undefined), "tabs");
  });

  test("shouldSwitchResultsForEditor() respects open, followActiveEditor, pinned, same-URI, and snapshot presence", function () {
    const base = {
      isViewOpen: true,
      followActiveEditor: true,
      isPinned: false,
      activeDocumentUri: "file:///b.sql",
      currentDocumentUri: "file:///a.sql",
      hasCachedSnapshot: true,
    };
    assert.strictEqual(shouldSwitchResultsForEditor(base), true);
    assert.strictEqual(shouldSwitchResultsForEditor({ ...base, isViewOpen: false }), false);
    assert.strictEqual(shouldSwitchResultsForEditor({ ...base, followActiveEditor: false }), false);
    assert.strictEqual(shouldSwitchResultsForEditor({ ...base, isPinned: true }), false);
    assert.strictEqual(shouldSwitchResultsForEditor({ ...base, activeDocumentUri: undefined }), false);
    assert.strictEqual(shouldSwitchResultsForEditor({ ...base, activeDocumentUri: "file:///a.sql" }), false);
    assert.strictEqual(shouldSwitchResultsForEditor({ ...base, hasCachedSnapshot: false }), false);
  });

  test("EditorResultsCache enforces bounded LRU eviction, retargeting on untitled Save As, and deletion", function () {
    const cache = new EditorResultsCache<string>(2);
    cache.set(undefined, "ignored");
    assert.strictEqual(cache.size, 0);

    cache.set("u1", "res1");
    cache.set("u2", "res2");
    // Touch u1 so u2 becomes oldest
    assert.strictEqual(cache.get("u1"), "res1");
    cache.set("u3", "res3");
    assert.strictEqual(cache.has("u2"), false, "u2 should have been evicted as least recently used");
    assert.strictEqual(cache.has("u1"), true);
    assert.strictEqual(cache.has("u3"), true);

    // Updating an existing key refreshes without increasing size
    cache.set("u1", "res1-updated");
    assert.strictEqual(cache.size, 2);
    assert.strictEqual(cache.get("u1"), "res1-updated");

    // Retarget untitled -> file
    assert.strictEqual(cache.retarget("missing", "file:///x.sql"), false);
    assert.strictEqual(cache.retarget("u1", "u1"), false);
    assert.strictEqual(cache.retarget("u1", "file:///saved.sql"), true);
    assert.strictEqual(cache.has("u1"), false);
    assert.strictEqual(cache.get("file:///saved.sql"), "res1-updated");

    assert.strictEqual(cache.delete(undefined), false);
    assert.strictEqual(cache.delete("file:///saved.sql"), true);
    cache.clear();
    assert.strictEqual(cache.size, 0);
    assert.strictEqual(cache.get("u3"), undefined);
  });

  test("ResultView swaps between editors when Follow Active Editor is active and locks when pinned", async function () {
    const DEV = conn("dev", "/db/DEV.FDB");
    const PROD = conn("prod", "/db/PROD.FDB");
    const view = new ResultView("/mock/path");

    try {
      view.displayBatch(
        [{ sql: "SELECT 1", rows: [{ ONE: 1 }], durationMs: 2 }],
        "10",
        true,
        DEV,
        "untitled:Untitled-1"
      );
      view.displayBatch(
        [{ sql: "SELECT 2", rows: [{ TWO: 2 }], durationMs: 3 }],
        "10",
        true,
        PROD,
        "file:///prod.sql"
      );
      assert.strictEqual((view as any).panel.title, "Results: PROD.FDB");

      // Default followActiveEditor is false: switching editor does not swap results
      assert.strictEqual(view.notifyActiveEditorChanged("untitled:Untitled-1"), false);
      assert.strictEqual((view as any).panel.title, "Results: PROD.FDB");

      // Enable Follow Active Editor + split layout via webview message
      view.handleMessage({
        command: "setMultiResultsState",
        data: { followActiveEditor: true, pinned: false, layout: "split" },
      } as any);

      // Untitled-1 was saved as file:///dev.sql — retarget its cached results
      view.retargetDocumentResults("untitled:Untitled-1", "file:///dev.sql");
      assert.strictEqual(view.notifyActiveEditorChanged("file:///dev.sql"), true);
      assert.strictEqual((view as any).panel.title, "Results: DEV.FDB");

      // Pinning locks DEV.FDB results even when focusing file:///prod.sql
      view.handleMessage({
        command: "setMultiResultsState",
        data: { pinned: true },
      } as any);
      assert.strictEqual(view.notifyActiveEditorChanged("file:///prod.sql"), false);
      assert.strictEqual((view as any).panel.title, "Results: DEV.FDB");

      // Unpinning allows switching again; evicting a closed document stops switching to it
      view.handleMessage({ command: "setMultiResultsState", data: { pinned: false } } as any);
      view.evictDocumentResults("file:///prod.sql");
      assert.strictEqual(view.notifyActiveEditorChanged("file:///prod.sql"), false);
    } finally {
      view.dispose();
    }
  });

  test("result-view app.js normalizeBatchLayout() and paneHeaderTitle()", function () {
    const restore = installWebviewStubs();
    try {
      const hooks = loadWebviewModule(RESULT_APP_JS).__test__;
      assert.strictEqual(hooks.normalizeBatchLayout("split"), "split");
      assert.strictEqual(hooks.normalizeBatchLayout("stacked"), "stacked");
      assert.strictEqual(hooks.normalizeBatchLayout("tabs"), "tabs");
      assert.strictEqual(hooks.normalizeBatchLayout("bogus"), "tabs");
      assert.strictEqual(hooks.paneHeaderTitle(0, { sql: "SELECT * FROM EMP" }), "#1 SELECT * FROM EMP");
      assert.strictEqual(hooks.paneHeaderTitle(1, {}), "#2 Query");
    } finally {
      restore();
    }
  });
});
