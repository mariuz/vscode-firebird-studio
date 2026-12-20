import * as assert from 'assert';
import { Position } from 'vscode';
import {
  findActiveCall,
  resolveSignatureHelp,
  FIREBIRD_BUILTIN_SIGNATURES,
} from '../language-server/signature-model';
import { SqlSignatureHelpProvider } from '../language-server/signatureHelpProvider';
import { Schema } from '../interfaces';

suite('SQL Signature Help – findActiveCall & resolveSignatureHelp', function () {
  test('detects simple Firebird built-in call and active parameter index', function () {
    assert.deepStrictEqual(findActiveCall('SELECT REPLACE('), { name: 'REPLACE', activeParameter: 0 });
    assert.deepStrictEqual(findActiveCall("SELECT REPLACE(name, 'a', "), { name: 'REPLACE', activeParameter: 2 });
    assert.deepStrictEqual(findActiveCall("SELECT RDB$GET_CONTEXT('SYSTEM', "), {
      name: 'RDB$GET_CONTEXT',
      activeParameter: 1,
    });
  });

  test('ignores commas and parentheses inside single-quoted strings and SQL comments', function () {
    assert.deepStrictEqual(
      findActiveCall("SELECT REPLACE('a, (b), ''c''', /* ignore, (this) */ "),
      { name: 'REPLACE', activeParameter: 1 }
    );
    assert.deepStrictEqual(
      findActiveCall("SELECT IIF(x = 1, -- comment with , and (\n  'yes', "),
      { name: 'IIF', activeParameter: 2 }
    );
  });

  test('tracks nested calls and parenthesized sub-expressions accurately', function () {
    assert.deepStrictEqual(
      findActiveCall('SELECT COALESCE(TRIM(a), LPAD(b, '),
      { name: 'LPAD', activeParameter: 1 }
    );
    assert.deepStrictEqual(
      findActiveCall('SELECT COALESCE((a + b), '),
      { name: 'COALESCE', activeParameter: 1 }
    );
    // Once inner call closes, cursor is back in outer call
    assert.deepStrictEqual(
      findActiveCall('SELECT COALESCE(TRIM(a), '),
      { name: 'COALESCE', activeParameter: 1 }
    );
  });

  test('ignores SQL keywords followed by parentheses (not function calls)', function () {
    assert.strictEqual(findActiveCall('SELECT * FROM T WHERE ID IN (1, 2, '), undefined);
    assert.strictEqual(findActiveCall('SELECT (1 + 2'), undefined);
    assert.strictEqual(findActiveCall('SELECT * FROM T WHERE (a = 1'), undefined);
  });

  test('resolves built-in function signatures and clamps variadic parameter index', function () {
    assert.ok(FIREBIRD_BUILTIN_SIGNATURES.size >= 40);

    const iif = resolveSignatureHelp('SELECT IIF(x > 0, 1, ');
    assert.ok(iif);
    assert.strictEqual(iif.activeSignature, 0);
    assert.strictEqual(iif.activeParameter, 2);
    assert.strictEqual(iif.signatures[0].parameters.length, 3);
    assert.ok(iif.signatures[0].label.startsWith('IIF('));

    // Variadic COALESCE stays on last parameter (`...`) for 4th+ argument
    const coalesce = resolveSignatureHelp('SELECT COALESCE(a, b, c, d, ');
    assert.ok(coalesce);
    assert.strictEqual(coalesce.activeParameter, coalesce.signatures[0].parameters.length - 1);

    // Zero-arg function like GEN_UUID()
    const uuid = resolveSignatureHelp('SELECT GEN_UUID(');
    assert.ok(uuid);
    assert.strictEqual(uuid.signatures[0].parameters.length, 0);
    assert.strictEqual(uuid.activeParameter, 0);
  });

  test('resolves connected database stored procedures including schema-qualified names', function () {
    const procedures: Schema.Procedure[] = [
      {
        name: 'CALC_TAX',
        schema: 'SALES',
        inputs: [
          { name: 'AMOUNT', type: 'NUMERIC(15,2)' },
          { name: 'REGION', type: 'VARCHAR(10)' },
        ],
        outputs: [{ name: 'TAX', type: 'NUMERIC(15,2)' }],
      },
    ];

    const qualified = resolveSignatureHelp('SELECT * FROM SALES.CALC_TAX(100, ', procedures);
    assert.ok(qualified);
    assert.strictEqual(qualified.activeParameter, 1);
    assert.ok(qualified.signatures[0].label.includes('SALES.CALC_TAX(AMOUNT NUMERIC(15,2), REGION VARCHAR(10))'));
    assert.ok(qualified.signatures[0].label.includes('RETURNS (TAX NUMERIC(15,2))'));

    const bare = resolveSignatureHelp('EXECUTE PROCEDURE calc_tax(', procedures);
    assert.ok(bare);
    assert.strictEqual(bare.activeParameter, 0);

    // Unknown schema qualifier does not match SALES.CALC_TAX
    assert.strictEqual(resolveSignatureHelp('SELECT * FROM OTHER.CALC_TAX(', procedures), undefined);

    // Unqualified procedure without outputs or parameter types, and with custom description
    const simpleProcs: Schema.Procedure[] = [
      {
        name: 'PING_LOG',
        inputs: [{ name: 'MSG' }],
        description: 'Logs a ping message',
      },
    ];
    const simple = resolveSignatureHelp('SELECT * FROM "PING_LOG"(1, 2, 3', simpleProcs);
    assert.ok(simple);
    assert.strictEqual(simple.signatures[0].label, 'PING_LOG(MSG)');
    assert.strictEqual(simple.signatures[0].documentation, 'Logs a ping message');
    // Non-variadic clamps activeParameter to last parameter
    assert.strictEqual(simple.activeParameter, 0);
  });

  test('handles double-quoted identifiers, escaped quotes, unclosed comments, and statement resets', function () {
    // Double-quoted function name with escaped quote and statement terminator reset
    assert.deepStrictEqual(
      findActiveCall('SELECT 1; SELECT "COALESCE"(\'a\', "b""c", '),
      { name: 'COALESCE', activeParameter: 2 }
    );
    // Unclosed line/block comments after open call
    assert.deepStrictEqual(findActiveCall('SELECT REPLACE(a, -- trailing'), { name: 'REPLACE', activeParameter: 1 });
    assert.deepStrictEqual(findActiveCall('SELECT REPLACE(a, /* trailing'), { name: 'REPLACE', activeParameter: 1 });
    // Extra closing paren outside any call is ignored safely
    assert.strictEqual(findActiveCall('SELECT 1) + 2'), undefined);
    // Unmatched function name returns undefined from resolveSignatureHelp
    assert.strictEqual(resolveSignatureHelp('SELECT UNKNOWN_FUNC(1, '), undefined);
  });

  test('SqlSignatureHelpProvider returns SignatureHelp, handles no-match, no schemaProvider, and resolved procedures', async function () {
    const provider = new SqlSignatureHelpProvider({
      provideSchema: () => Promise.reject(new Error('not connected')),
    });
    const fakeDoc: any = {
      getText: () => "SELECT DATEADD(1, 'DAY', ",
    };
    const help = await provider.provideSignatureHelp(fakeDoc, new Position(0, 25));
    assert.ok(help);
    assert.strictEqual(help.signatures.length, 1);
    assert.strictEqual(help.activeParameter, 2);
    assert.ok(help.signatures[0].label.startsWith('DATEADD('));

    // Returns undefined when cursor is not inside a function call
    const noCallDoc: any = { getText: () => 'SELECT 1 FROM RDB$DATABASE' };
    assert.strictEqual(await provider.provideSignatureHelp(noCallDoc, new Position(0, 10)), undefined);

    // Works without a schemaProvider and with a schemaProvider returning procedures
    const offlineProvider = new SqlSignatureHelpProvider();
    const offlineHelp = await offlineProvider.provideSignatureHelp(fakeDoc, new Position(0, 25));
    assert.ok(offlineHelp);

    const schemaProvider = new SqlSignatureHelpProvider({
      provideSchema: () =>
        Promise.resolve({
          reservedKeywords: true,
          path: 'test.fdb',
          tables: [],
          procedures: [{ name: 'DO_WORK', inputs: [{ name: 'X', type: 'INT' }] }],
        }),
    });
    const procDoc: any = { getText: () => 'EXECUTE PROCEDURE DO_WORK(' };
    const procHelp = await schemaProvider.provideSignatureHelp(procDoc, new Position(0, 26));
    assert.ok(procHelp);
    assert.strictEqual(procHelp.signatures[0].label, 'DO_WORK(X INT)');
  });
});
