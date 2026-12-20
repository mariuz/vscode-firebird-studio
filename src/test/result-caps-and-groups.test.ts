import * as assert from 'assert';
import * as vscode from 'vscode';
import { capEncodedRowsByBytes } from '../result-view';
import { getOptions } from '../config';
import { NodeHost } from '../nodes/node-host';
import { installWebviewStubs, loadWebviewModule } from './webview-harness';
import * as path from 'path';

suite('Result Payload Byte Cap (firebird.maxResultBytes) & Default Group Expansion', function () {
  test('capEncodedRowsByBytes returns rows unchanged when disabled (0) or within limit', function () {
    const rows = [
      ['1', 'alpha'],
      ['2', 'beta'],
    ];
    assert.deepStrictEqual(capEncodedRowsByBytes(rows, 0), { rows });
    assert.deepStrictEqual(capEncodedRowsByBytes(rows, 1024), { rows });
  });

  test('capEncodedRowsByBytes trims rows once UTF-8 byte budget is exceeded while keeping at least 1 row', function () {
    const bigCell = 'x'.repeat(200);
    const rows = [
      ['1', bigCell],
      ['2', bigCell],
      ['3', bigCell],
    ];
    // Budget fits 1 row (~210 bytes) but not 2 (~420 bytes)
    const trimmed = capEncodedRowsByBytes(rows, 300, 10);
    assert.strictEqual(trimmed.rows.length, 1);
    assert.strictEqual(trimmed.truncatedFrom, 10);
    assert.strictEqual(trimmed.truncatedByBytes, true);

    // Even when the very first row exceeds maxBytes, keep row 0 so the grid is never blank
    const tinyBudget = capEncodedRowsByBytes(rows, 10);
    assert.strictEqual(tinyBudget.rows.length, 1);
    assert.strictEqual(tinyBudget.truncatedFrom, 3);
    assert.strictEqual(tinyBudget.truncatedByBytes, true);
  });

  test('webview truncationNote mentions firebird.maxResultBytes when truncatedByBytes is set', function () {
    const restore = installWebviewStubs();
    try {
      const appJs = path.resolve(__dirname, '../../src/result-view/htmlContent/js/app.js');
      const hooks = loadWebviewModule(appJs).__test__;
      const byteNote = hooks.truncationNote(500, 12, false, true);
      assert.ok(byteNote.includes('12 of 500 rows'), byteNote);
      assert.ok(byteNote.includes('firebird.maxResultBytes'), byteNote);

      const rowNote = hooks.truncationNote(500, 100, false, false);
      assert.ok(rowNote.includes('firebird.maxResultRows'), rowNote);
    } finally {
      restore();
    }
  });

  test('NodeHost respects firebird.explorer.defaultGroupExpansion setting', function () {
    const originalGetConfig = vscode.workspace.getConfiguration;
    let expansionSetting: string = 'collapsed';
    (vscode.workspace as any).getConfiguration = () => ({
      get: (key: string, def?: any) => {
        if (key === 'explorer.defaultGroupExpansion') { return expansionSetting; }
        return def;
      },
    });

    try {
      const ctx: any = { extensionPath: '/tmp/ext' };
      const host = new NodeHost('Clients', [], [], 'Clients', true);

      assert.strictEqual(getOptions().defaultGroupExpansion, 'collapsed');
      assert.strictEqual(host.getTreeItem(ctx).collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);

      expansionSetting = 'expanded';
      assert.strictEqual(getOptions().defaultGroupExpansion, 'expanded');
      assert.strictEqual(host.getTreeItem(ctx).collapsibleState, vscode.TreeItemCollapsibleState.Expanded);

      // Invalid setting values fall back cleanly to declared defaults
      expansionSetting = 'bogus';
      assert.strictEqual(getOptions().defaultGroupExpansion, 'collapsed');
    } finally {
      (vscode.workspace as any).getConfiguration = originalGetConfig;
    }
  });

  test('getOptions validates maxResultBytes and editor.codeLens.enabled with safe fallbacks', function () {
    const originalGetConfig = vscode.workspace.getConfiguration;
    let overrides: Record<string, any> = {};
    (vscode.workspace as any).getConfiguration = () => ({
      get: (key: string, def?: any) => (key in overrides ? overrides[key] : def),
    });

    try {
      overrides = { maxResultBytes: 1024, 'editor.codeLens.enabled': false };
      assert.strictEqual(getOptions().maxResultBytes, 1024);
      assert.strictEqual(getOptions().editorCodeLensEnabled, false);

      overrides = { maxResultBytes: -5, 'editor.codeLens.enabled': 'yes' };
      assert.strictEqual(getOptions().maxResultBytes, 52428800);
      assert.strictEqual(getOptions().editorCodeLensEnabled, true);
    } finally {
      (vscode.workspace as any).getConfiguration = originalGetConfig;
    }
  });
});
