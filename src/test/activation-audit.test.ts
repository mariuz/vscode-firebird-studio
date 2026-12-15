import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  hasOpenFirebirdDocuments,
  isFirebirdDocumentLike,
  shouldAutoActivateGlobalDefault,
} from "../shared/activation-scope";
import { registerMcpServer, notifyMcpExposureChanged, openMcpWriteAuditLog } from "../mcp-server";
import { CredentialStore } from "../shared/credential-store";
import { Constants } from "../config";
import { createMockContext } from "./mocks/vscode";

suite("Copilot window background activation audit (mssql 1.48.1)", function () {
  const pkgPath = path.join(__dirname, "..", "..", "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

  test("package.json keeps narrow activationEvents and scopes chatInstructions to .sql/.fbnb", function () {
    assert.deepStrictEqual(pkg.activationEvents, ["onLanguage:sql", "onNotebook:firebird-notebook"]);
    assert.ok(!pkg.activationEvents.includes("*"));
    assert.ok(!pkg.activationEvents.includes("onStartupFinished"));

    const instructions = pkg.contributes?.chatInstructions ?? [];
    assert.strictEqual(instructions.length, 1);
    assert.match(instructions[0].when, /\.sql/);
    assert.match(instructions[0].when, /\.fbnb/);
  });

  test("isFirebirdDocumentLike() and hasOpenFirebirdDocuments() detect SQL and .fbnb notebooks only", function () {
    assert.strictEqual(isFirebirdDocumentLike({ languageId: "typescript", uri: { toString: () => "file:///a.ts" } }), false);
    assert.strictEqual(isFirebirdDocumentLike({ languageId: "sql" }), true);
    assert.strictEqual(isFirebirdDocumentLike({ languageId: "plaintext", uri: { fsPath: "/tmp/q.sql", toString: () => "file:///tmp/q.sql" } }), true);
    assert.strictEqual(isFirebirdDocumentLike({ languageId: "plaintext", uri: { path: "/tmp/n.fbnb", toString: () => "file:///tmp/n.fbnb" } }), true);

    assert.strictEqual(hasOpenFirebirdDocuments([], []), false);
    assert.strictEqual(
      hasOpenFirebirdDocuments([{ languageId: "python", uri: { toString: () => "file:///main.py" } }], []),
      false
    );
    assert.strictEqual(
      hasOpenFirebirdDocuments([], [{ notebookType: "jupyter-notebook", uri: { toString: () => "file:///a.ipynb" } }]),
      false
    );
    assert.strictEqual(
      hasOpenFirebirdDocuments([], [{ notebookType: "firebird-notebook", uri: { toString: () => "file:///a.fbnb" } }]),
      true
    );
    assert.strictEqual(
      hasOpenFirebirdDocuments([{ languageId: "sql" }], []),
      true
    );
  });

  test("shouldAutoActivateGlobalDefault() suppresses unsolicited toast/status-bar on background Copilot wakeup", function () {
    assert.strictEqual(
      shouldAutoActivateGlobalDefault({
        hasWorkspaceConnections: false,
        hasSqlOrNotebookOpen: false,
        explorerViewOpened: false,
      }),
      false
    );
    assert.strictEqual(
      shouldAutoActivateGlobalDefault({
        hasWorkspaceConnections: true,
        hasSqlOrNotebookOpen: false,
        explorerViewOpened: false,
      }),
      true
    );
    assert.strictEqual(
      shouldAutoActivateGlobalDefault({
        hasWorkspaceConnections: false,
        hasSqlOrNotebookOpen: true,
        explorerViewOpened: false,
      }),
      true
    );
    assert.strictEqual(
      shouldAutoActivateGlobalDefault({
        hasWorkspaceConnections: false,
        hasSqlOrNotebookOpen: false,
        explorerViewOpened: true,
      }),
      true
    );
  });

  test("registerMcpServer() creates no storage directory or fs.watch on registration until a write-enabled server resolves", async function () {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "fb-mcp-lazy-"));
    const storageDir = path.join(tmpBase, "global-storage");
    const ctx = {
      ...(createMockContext() as any),
      globalStorageUri: { fsPath: storageDir },
    } as unknown as vscode.ExtensionContext;
    CredentialStore.setContext(ctx);

    let capturedProvider: any;
    class FakeMcpStdioServerDefinition {
      public env: Record<string, string> = {};
      constructor(public label: string, public command: string, public args: string[], env: Record<string, string>) {
        this.env = env;
      }
    }
    (vscode as any).McpStdioServerDefinition = FakeMcpStdioServerDefinition;
    (vscode as any).lm = {
      registerMcpServerDefinitionProvider(_id: string, provider: any) {
        capturedProvider = provider;
        return { dispose: () => {} };
      },
    };

    const ws: any = vscode.workspace;
    const origGetConfig = ws.getConfiguration;
    let mcpEnabled = false;
    ws.getConfiguration = (section?: string) => {
      const base = origGetConfig(section);
      return {
        ...base,
        get: (key: string, def?: any) => (key === "mcp.enabled" ? mcpEnabled : base.get(key, def)),
      };
    };

    let reg: vscode.Disposable | undefined;
    try {
      reg = registerMcpServer(ctx);
      assert.ok(capturedProvider);
      // Default mcp.enabled = false: returns [], touches zero disk paths
      assert.strictEqual(capturedProvider.provideMcpServerDefinitions().length, 0);
      assert.strictEqual(fs.existsSync(storageDir), false);

      // mcp.enabled = true: registration + enumeration (what opening Copilot Chat triggers) still touches zero disk paths!
      mcpEnabled = true;
      const defs = capturedProvider.provideMcpServerDefinitions();
      assert.strictEqual(defs.length, 1);
      assert.strictEqual(fs.existsSync(storageDir), false, "must not mkdirSync during Copilot MCP enumeration");

      // Resolving with only read-only connections still creates no audit watcher/directory
      await ctx.globalState.update(Constants.ConectionsKey, {
        ro: { id: "ro", host: "localhost", port: 3050, database: "/db/ro.fdb", user: "SYSDBA", role: null, mcpExposed: true, mcpWriteEnabled: false },
      });
      const resolvedRo = await capturedProvider.resolveMcpServerDefinition(defs[0], undefined);
      assert.strictEqual(fs.existsSync(storageDir), false);
      assert.strictEqual(resolvedRo.env.FIREBIRD_MCP_AUDIT_LOG_PATH, undefined);

      // Resolving with a write-enabled connection lazily creates the audit log directory & watcher
      await ctx.globalState.update(Constants.ConectionsKey, {
        rw: { id: "rw", host: "localhost", port: 3050, database: "/db/rw.fdb", user: "SYSDBA", role: null, mcpExposed: true, mcpWriteEnabled: true },
      });
      const resolvedRw = await capturedProvider.resolveMcpServerDefinition(defs[0], undefined);
      assert.strictEqual(fs.existsSync(storageDir), true);
      assert.ok(resolvedRw.env.FIREBIRD_MCP_AUDIT_LOG_PATH?.endsWith("mcp-write-audit.log"));

      // Live exposure notification + openMcpWriteAuditLog before and after audit log creation
      let defChanged = 0;
      capturedProvider.onDidChangeMcpServerDefinitions(() => { defChanged++; });
      notifyMcpExposureChanged();
      assert.strictEqual(defChanged, 1);

      await openMcpWriteAuditLog(ctx); // file doesn't exist yet -> graceful info message
      const logPath = resolvedRw.env.FIREBIRD_MCP_AUDIT_LOG_PATH;
      fs.writeFileSync(
        logPath,
        JSON.stringify({ timestamp: "2026-12-15T10:00:00Z", connectionId: "rw", sql: "UPDATE T SET A=1", success: true }) + "\n" +
        JSON.stringify({ timestamp: "2026-12-15T10:00:01Z", connectionId: "rw", sql: "DELETE FROM T", success: false, error: "FK" }) + "\n"
      );
      await new Promise(r => setTimeout(r, 40));
      await openMcpWriteAuditLog(ctx);
    } finally {
      ws.getConfiguration = origGetConfig;
      reg?.dispose();
      delete (vscode as any).lm;
      delete (vscode as any).McpStdioServerDefinition;
      // Also exercise graceful no-op when vscode.lm is absent
      const noopReg = registerMcpServer(ctx);
      noopReg.dispose();
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
