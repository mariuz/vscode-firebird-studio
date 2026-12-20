import * as assert from 'assert';
import { Position } from 'vscode';
import { computeSqlCodeLenses } from '../language-server/code-lens-model';
import { SqlCodeLensProvider } from '../language-server/codeLensProvider';

suite('SQL Editor CodeLens – computeSqlCodeLenses & SqlCodeLensProvider', function () {
  test('returns empty list when disabled', function () {
    const lenses = computeSqlCodeLenses('SELECT 1 FROM RDB$DATABASE;', {
      enabled: false,
      connectionLabel: 'sales.fdb',
    });
    assert.deepStrictEqual(lenses, []);
  });

  test('shows a single connection switcher lens on an empty document', function () {
    const disconnected = computeSqlCodeLenses('', { enabled: true });
    assert.strictEqual(disconnected.length, 1);
    assert.strictEqual(disconnected[0].command, 'firebird.chooseActive');
    assert.ok(disconnected[0].title.includes('Select Firebird Connection'));

    const connected = computeSqlCodeLenses('   -- only comment\n', {
      enabled: true,
      connectionLabel: 'Production (sales.fdb)',
    });
    assert.strictEqual(connected.length, 1);
    assert.strictEqual(connected[0].title, '$(database) Production (sales.fdb)');
  });

  test('emits connection, Run, and Explain Plan lenses for queries and Run-only for DDL', function () {
    const sql = [
      'SELECT * FROM CUSTOMERS;',
      '',
      'CREATE TABLE LOGS (ID INT);',
      '',
      'UPDATE CUSTOMERS SET ACTIVE = 1 WHERE ID = 5;',
    ].join('\n');

    const lenses = computeSqlCodeLenses(sql, {
      enabled: true,
      connectionLabel: 'dev.fdb',
      documentUri: 'file:///tmp/test.sql',
    });

    // Stmt 1 (SELECT): connection + Run + Explain Plan (3)
    // Stmt 2 (CREATE TABLE): Run only (1)
    // Stmt 3 (UPDATE): Run + Explain Plan (2)
    assert.strictEqual(lenses.length, 6);
    assert.strictEqual(lenses[0].command, 'firebird.chooseActive');
    assert.strictEqual(lenses[1].command, 'firebird.runCurrentStatement');
    assert.strictEqual(lenses[1].arguments?.[0]?.sql, 'SELECT * FROM CUSTOMERS');
    assert.strictEqual(lenses[1].arguments?.[0]?.documentUri, 'file:///tmp/test.sql');
    assert.strictEqual(lenses[2].command, 'firebird.showEstimatedPlan');
    assert.strictEqual(lenses[2].arguments?.[0], 'SELECT * FROM CUSTOMERS');

    assert.strictEqual(lenses[3].command, 'firebird.runCurrentStatement');
    assert.strictEqual(lenses[3].arguments?.[0]?.sql, 'CREATE TABLE LOGS (ID INT)');

    assert.strictEqual(lenses[4].command, 'firebird.runCurrentStatement');
    assert.strictEqual(lenses[5].command, 'firebird.showEstimatedPlan');

    // Leading line and block comments before SELECT still produce Explain Plan lens
    const commented = computeSqlCodeLenses(
      '-- header comment\n/* block comment */\nSELECT 1 FROM RDB$DATABASE;',
      { enabled: true, connectionLabel: 'dev.fdb' }
    );
    assert.strictEqual(commented.length, 3);
    assert.strictEqual(commented[2].command, 'firebird.showEstimatedPlan');
  });

  test('deduplicates multiple statements sharing one line and caps at maxStatements', function () {
    const sameLine = computeSqlCodeLenses('SELECT 1 FROM RDB$DATABASE; SELECT 2 FROM RDB$DATABASE;', {
      enabled: true,
      connectionLabel: 'dev.fdb',
    });
    // Only the first statement on line 0 emits lenses: connection + Run + Explain Plan
    assert.strictEqual(sameLine.length, 3);

    const many = Array.from({ length: 10 }, (_, i) => `SELECT ${i} FROM RDB$DATABASE;`).join('\n');
    const capped = computeSqlCodeLenses(many, { enabled: true, maxStatements: 3 });
    // Stmt 0 (3 lenses) + Stmt 1 (2 lenses) + Stmt 2 (2 lenses) = 7
    assert.strictEqual(capped.length, 7);
  });

  test('SqlCodeLensProvider maps offsets to Ranges and fires onDidChangeCodeLenses on refresh()', function () {
    let enabled = true;
    let label: string | undefined = 'sales.fdb';
    const provider = new SqlCodeLensProvider(
      () => enabled,
      () => label
    );

    let fired = 0;
    provider.onDidChangeCodeLenses(() => { fired++; });

    const text = 'SELECT 1 FROM RDB$DATABASE;\nSELECT 2 FROM RDB$DATABASE;';
    const fakeDoc: any = {
      uri: { toString: () => 'file:///tmp/q.sql' },
      getText: () => text,
      positionAt: (offset: number) => {
        const before = text.slice(0, offset);
        const lines = before.split('\n');
        return new Position(lines.length - 1, lines[lines.length - 1].length);
      },
    };

    const lenses = provider.provideCodeLenses(fakeDoc);
    assert.strictEqual(lenses.length, 5);
    assert.strictEqual(lenses[0].range.start.line, 0);
    assert.strictEqual(lenses[3].range.start.line, 1);

    label = 'staging.fdb';
    provider.refresh();
    assert.strictEqual(fired, 1);

    enabled = false;
    assert.deepStrictEqual(provider.provideCodeLenses(fakeDoc), []);
    provider.dispose();
  });
});
