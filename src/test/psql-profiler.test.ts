import * as assert from "assert";
import * as vscode from "vscode";
import {
  buildScriptProfileReport,
  computeScaffoldTargetLine,
  isProfilerControlStatement,
  profilerPsqlStatsQuery,
  profilerRequestsQuery,
  profilerStatementsQuery,
} from "../shared/psql-profiler";
import { buildPsqlProfilerHtml, PsqlProfilerView } from "../psql-profiler-view";
import { Driver } from "../shared/driver";
import { ConnectionOptions } from "../interfaces";

const TEST_CONN: ConnectionOptions = {
  id: "fb6",
  host: "localhost",
  port: 3050,
  database: "/db/sales.fdb",
  user: "SYSDBA",
  password: "masterkey",
  role: null,
};

suite("Firebird 5+ SQL/PSQL Script Profiler (docs/roadmap/psql-profiler.md)", function () {
  test("query builders qualify PLG$PROFILER schema on Firebird 6+ and reject non-integer IDs", function () {
    assert.ok(profilerStatementsQuery("", 7).includes("FROM PLG$PROF_STATEMENTS"));
    assert.ok(profilerStatementsQuery("PLG$PROFILER.", 7).includes("FROM PLG$PROFILER.PLG$PROF_STATEMENTS"));
    assert.ok(profilerRequestsQuery("PLG$PROFILER.", 7).includes("FROM PLG$PROFILER.PLG$PROF_REQUESTS"));
    assert.ok(profilerPsqlStatsQuery("PLG$PROFILER.", 7).includes("FROM PLG$PROFILER.PLG$PROF_PSQL_STATS"));

    assert.throws(() => profilerStatementsQuery("", 1.5 as any), /Invalid profile id/);
    assert.throws(() => profilerRequestsQuery("", Number.NaN), /Invalid profile id/);
    assert.throws(() => profilerPsqlStatsQuery("", Infinity), /Invalid profile id/);
  });

  test("isProfilerControlStatement() strips RDB$PROFILER package and control SQL frames", function () {
    assert.strictEqual(
      isProfilerControlStatement({ STATEMENT_ID: 1, PACKAGE_NAME: "RDB$PROFILER", ROUTINE_NAME: "FLUSH" }),
      true
    );
    assert.strictEqual(
      isProfilerControlStatement({
        STATEMENT_ID: 2,
        SQL_TEXT: "SELECT RDB$PROFILER.START_SESSION(DESCRIPTION => 'test') FROM RDB$DATABASE",
      }),
      true
    );
    assert.strictEqual(
      isProfilerControlStatement({ STATEMENT_ID: 3, STATEMENT_TYPE: "PROCEDURE", ROUTINE_NAME: "CALC_TOTALS" }),
      false
    );
    assert.strictEqual(
      isProfilerControlStatement({ STATEMENT_ID: 4, STATEMENT_TYPE: "BLOCK", SQL_TEXT: "EXECUTE PROCEDURE CALC_TOTALS" }),
      false
    );
  });

  test("buildScriptProfileReport() ranks statements & PSQL lines, avoids root double-counting, and maps source lines", function () {
    const routineSources = new Map<string, string>([
      [
        "PROCEDURE:CALC_TOTALS",
        [
          "DECLARE VARIABLE X INTEGER;",
          "BEGIN",
          "  FOR SELECT AMOUNT FROM LEDGER INTO :X DO",
          "    TOTAL = TOTAL + :X;",
          "END",
        ].join("\n"),
      ],
    ]);

    const report = buildScriptProfileReport(
      99,
      [
        // Control statements that must be filtered out
        { STATEMENT_ID: 1, SQL_TEXT: "SELECT RDB$PROFILER.START_SESSION('x') FROM RDB$DATABASE" },
        { STATEMENT_ID: 2, PACKAGE_NAME: "RDB$PROFILER", ROUTINE_NAME: "FLUSH" },
        // Root caller statement (50 ms)
        { STATEMENT_ID: 10, STATEMENT_TYPE: "BLOCK", SQL_TEXT: "EXECUTE PROCEDURE CALC_TOTALS;" },
        // Nested procedure called by statement 10 (45 ms inside the 50 ms root call)
        { STATEMENT_ID: 11, STATEMENT_TYPE: "PROCEDURE", ROUTINE_NAME: "CALC_TOTALS" },
      ],
      [
        { STATEMENT_ID: 1, REQUEST_ID: 1, TOTAL_ELAPSED_TIME: 9_000_000 },
        { STATEMENT_ID: 10, REQUEST_ID: 2, TOTAL_ELAPSED_TIME: 50_000_000 },
        { STATEMENT_ID: 11, REQUEST_ID: 3, CALLER_STATEMENT_ID: 10, TOTAL_ELAPSED_TIME: 45_000_000 },
      ],
      [
        {
          STATEMENT_ID: 11,
          LINE_NUM: 3,
          COLUMN_NUM: 3,
          COUNTER: 1,
          MIN_ELAPSED_TIME: 30_000_000,
          MAX_ELAPSED_TIME: 30_000_000,
          TOTAL_ELAPSED_TIME: 30_000_000,
        },
        {
          STATEMENT_ID: 11,
          LINE_NUM: 4,
          COLUMN_NUM: 5,
          COUNTER: 500,
          MIN_ELAPSED_TIME: 10_000,
          MAX_ELAPSED_TIME: 90_000,
          TOTAL_ELAPSED_TIME: 10_000_000,
        },
        {
          STATEMENT_ID: 11,
          LINE_NUM: 4,
          COLUMN_NUM: 5,
          COUNTER: 500,
          MIN_ELAPSED_TIME: 8_000,
          MAX_ELAPSED_TIME: 120_000,
          TOTAL_ELAPSED_TIME: 5_000_000,
        },
      ],
      routineSources
    );

    // Root total is 50 ms (not 50 + 45 = 95 ms!)
    assert.strictEqual(report.totalElapsedMs, 50);
    assert.strictEqual(report.statements.length, 2);
    assert.strictEqual(report.statements[0].statementId, 10);
    assert.strictEqual(report.statements[1].label, "PROCEDURE CALC_TOTALS");
    assert.strictEqual(report.statements[1].totalElapsedMs, 45);

    // PSQL lines ranked hottest first (line 3: 30 ms, line 4 aggregated: 15 ms across 1000 hits)
    assert.strictEqual(report.psqlLines.length, 2);
    assert.strictEqual(report.psqlLines[0].lineNum, 3);
    assert.strictEqual(report.psqlLines[0].totalElapsedMs, 30);
    assert.strictEqual(report.psqlLines[0].sourceLine, "FOR SELECT AMOUNT FROM LEDGER INTO :X DO");

    assert.strictEqual(report.psqlLines[1].lineNum, 4);
    assert.strictEqual(report.psqlLines[1].counter, 1000);
    assert.strictEqual(report.psqlLines[1].totalElapsedMs, 15);
    assert.strictEqual(report.psqlLines[1].minElapsedMs, 0.008);
    assert.strictEqual(report.psqlLines[1].maxElapsedMs, 0.12);
    assert.strictEqual(report.psqlLines[1].sourceLine, "TOTAL = TOTAL + :X;");

    assert.strictEqual(computeScaffoldTargetLine("ALTER PROCEDURE CALC_TOTALS\nAS\n", 3), 5);
  });

  test("Driver.profileScript() rejects Firebird < 5 and executes full session + cascade cleanup on Firebird 6", async function () {
    const origClient = Driver.client;
    let engineVersion = "4.0.4";
    const executedSql: string[] = [];

    try {
      Driver.client = {
        async createConnection() { return { handle: 1 }; },
        async detach() {},
        async queryPromise(_c: any, sql: string) {
          executedSql.push(sql);
          if (sql.includes("ENGINE_VERSION")) {
            return [{ V: engineVersion }] as any;
          }
          if (sql.includes("START_SESSION")) {
            return [{ PROFILE_ID: 321 }] as any;
          }
          if (sql.includes("PLG$PROF_STATEMENTS")) {
            return [
              { STATEMENT_ID: 10, STATEMENT_TYPE: "PROCEDURE", ROUTINE_NAME: "P_WORK" },
              { STATEMENT_ID: 11, STATEMENT_TYPE: "TRIGGER", ROUTINE_NAME: "TR_AUD" },
            ] as any;
          }
          if (sql.includes("PLG$PROF_REQUESTS")) {
            return [
              { STATEMENT_ID: 10, REQUEST_ID: 1, TOTAL_ELAPSED_TIME: 25_000_000 },
              { STATEMENT_ID: 11, REQUEST_ID: 2, CALLER_STATEMENT_ID: 10, TOTAL_ELAPSED_TIME: 5_000_000 },
            ] as any;
          }
          if (sql.includes("PLG$PROF_PSQL_STATS")) {
            return [
              { STATEMENT_ID: 10, LINE_NUM: 2, COLUMN_NUM: 3, COUNTER: 4, MIN_ELAPSED_TIME: 1_000_000, MAX_ELAPSED_TIME: 5_000_000, TOTAL_ELAPSED_TIME: 12_000_000 },
            ] as any;
          }
          if (sql.includes("FROM RDB$PROCEDURES")) {
            return [{ PROCEDURE_NAME: "P_WORK", PROCEDURE_SOURCE: "BEGIN\n  SUSPEND;\nEND" }] as any;
          }
          if (sql.includes("FROM RDB$TRIGGERS")) {
            return [{ TRIGGER_NAME: "TR_AUD", TRIGGER_SOURCE: "AS\nBEGIN\nEND" }] as any;
          }
          return [] as any;
        },
      } as any;

      // Firebird 4.0 -> rejected with clear version gate error
      await assert.rejects(
        Driver.profileScript("EXECUTE PROCEDURE P_WORK;", TEST_CONN),
        /requires Firebird 5\.0 or newer/
      );

      // Firebird 6.0 -> full profile + PLG$PROFILER.PLG$PROF_SESSIONS cleanup
      executedSql.length = 0;
      engineVersion = "6.0.0";
      const out = await Driver.profileScript("EXECUTE PROCEDURE P_WORK;", TEST_CONN);
      assert.strictEqual(out.report.profileId, 321);
      assert.strictEqual(out.report.psqlLines[0].sourceLine, "SUSPEND;");
      assert.ok(out.routineSources["PROCEDURE:P_WORK"]);
      assert.ok(out.routineSources["TRIGGER:TR_AUD"]);
      assert.ok(
        executedSql.some(q => q.includes("DELETE FROM PLG$PROFILER.PLG$PROF_SESSIONS WHERE PROFILE_ID = 321")),
        "must delete PLG$PROF_SESSIONS row in finally"
      );
    } finally {
      Driver.client = origClient;
    }
  });

  test("buildPsqlProfilerHtml() and PsqlProfilerView render CSP-protected tables and open routine source on click", async function () {
    const origProfile = Driver.profileScript;
    let messageListener: ((msg: any) => void) | undefined;
    const win: any = vscode.window;
    const ws: any = vscode.workspace;
    const origCreatePanel = win.createWebviewPanel;
    const origOpenDoc = ws.openTextDocument;
    const origShowDoc = win.showTextDocument;

    let openedContent = "";
    let selectedLine = -1;

    try {
      (Driver as any).profileScript = async () => ({
        connectionOptions: TEST_CONN,
        routineSources: { "PROCEDURE:P_HOT": "BEGIN\n  X = 1;\n  Y = 2;\nEND" },
        report: {
          profileId: 7,
          totalElapsedMs: 12.5,
          statements: [
            {
              statementId: 1,
              parentStatementId: null,
              statementType: "PROCEDURE",
              packageName: "",
              routineName: "P_HOT",
              label: "PROCEDURE P_HOT",
              sqlText: "",
              executions: 1,
              totalElapsedMs: 12.5,
              avgElapsedMs: 12.5,
              sharePct: 100,
            },
          ],
          psqlLines: [
            {
              statementId: 1,
              statementType: "PROCEDURE",
              packageName: "",
              routineName: "P_HOT",
              routineDisplay: "P_HOT",
              lineNum: 3,
              columnNum: 3,
              counter: 10,
              totalElapsedMs: 9.2,
              minElapsedMs: 0.5,
              maxElapsedMs: 2.1,
              avgElapsedMs: 0.92,
              sharePct: 73.6,
              sourceLine: "Y = 2; /* <script> */",
            },
          ],
        },
      });

      win.createWebviewPanel = (_type: string, title: string) => ({
        title,
        iconPath: undefined,
        reveal: () => {},
        onDidDispose: () => ({ dispose: () => {} }),
        dispose: () => {},
        webview: {
          cspSource: "vscode-webview://test",
          html: "",
          postMessage: () => {},
          onDidReceiveMessage: (fn: (m: any) => void) => {
            messageListener = fn;
            return { dispose: () => {} };
          },
        },
      });

      ws.openTextDocument = async (opts: any) => {
        openedContent = opts.content;
        return { uri: { toString: () => "untitled:P_HOT.sql" }, getText: () => opts.content };
      };
      win.showTextDocument = async (_doc: any, opts: any) => {
        selectedLine = opts.selection.start.line;
      };

      const view = new PsqlProfilerView();
      await view.runAndShow("EXECUTE PROCEDURE P_HOT;", undefined, 0, TEST_CONN);

      const html = (view as any).panel.webview.html as string;
      assert.ok(html.includes("Content-Security-Policy"));
      assert.ok(html.includes("&lt;script&gt;"), "source line markup must be escaped");
      assert.ok(html.includes("12.50 ms"));

      // Simulate clicking the P_HOT : 3 jump link -> opens ALTER PROCEDURE P_HOT\nAS\n... at line index 4 (1-based line 5)
      assert.ok(messageListener);
      messageListener!({ command: "openSource", statementType: "PROCEDURE", routineName: "P_HOT", lineNum: 3, columnNum: 3 });
      await new Promise(r => setTimeout(r, 15));
      assert.ok(openedContent.startsWith("ALTER PROCEDURE P_HOT\nAS\nBEGIN"));
      assert.strictEqual(selectedLine, 4);

      // Empty report HTML renders empty-state placeholders cleanly
      const emptyHtml = buildPsqlProfilerHtml({ profileId: 1, totalElapsedMs: 0, statements: [], psqlLines: [] }, "localhost:sales.fdb");
      assert.ok(emptyHtml.includes("No user statements were recorded"));
      assert.ok(emptyHtml.includes("No PSQL line-level executions occurred"));

      // Second runAndShow reuses existing panel; test TRIGGER jump, BLOCK sourceDocument jump, and unavailable source fallback
      const sourceDoc: any = { uri: { toString: () => "file:///script.sql" } };
      (Driver as any).profileScript = async () => ({
        connectionOptions: TEST_CONN,
        routineSources: { "TRIGGER:TR_HOT": "AS\nBEGIN\n  NEW.ID = 1;\nEND" },
        report: {
          profileId: 8,
          totalElapsedMs: 0.004,
          statements: [
            {
              statementId: 2,
              parentStatementId: 1,
              statementType: "TRIGGER",
              packageName: "",
              routineName: "TR_HOT",
              label: "TRIGGER TR_HOT",
              sqlText: "",
              executions: 1,
              totalElapsedMs: 0.004,
              avgElapsedMs: 0.004,
              sharePct: 100,
            },
          ],
          psqlLines: [
            {
              statementId: 2,
              statementType: "TRIGGER",
              packageName: "",
              routineName: "TR_HOT",
              routineDisplay: "TR_HOT",
              lineNum: 3,
              columnNum: 3,
              counter: 1,
              totalElapsedMs: 0.004,
              minElapsedMs: 0,
              maxElapsedMs: 0.004,
              avgElapsedMs: 0.004,
              sharePct: 100,
              sourceLine: "",
            },
          ],
        },
      });

      await view.runAndShow("INSERT INTO T VALUES (1);", sourceDoc, 10, TEST_CONN);
      const html2 = (view as any).panel.webview.html as string;
      assert.ok(html2.includes("&lt;0.01 ms"));
      assert.ok(html2.includes("(source unavailable)"));

      // Trigger jump
      messageListener!({ command: "openSource", statementType: "TRIGGER", routineName: "TR_HOT", lineNum: 3, columnNum: 1 });
      await new Promise(r => setTimeout(r, 15));
      assert.ok(openedContent.startsWith("ALTER TRIGGER TR_HOT\n"));

      // Block jump to sourceDocument with baseLineOffset
      messageListener!({ command: "openSource", statementType: "BLOCK", routineName: "", lineNum: 2, columnNum: 1 });
      await new Promise(r => setTimeout(r, 15));
      assert.strictEqual(selectedLine, 11); // baseLineOffset 10 + line 2 - 1

      // Missing routine with no sourceDocument shows info notice; also cover non-openSource message & panel onDidDispose
      (view as any).sourceDocument = undefined;
      messageListener!({ command: "other" });
      messageListener!({ command: "openSource", statementType: "", routineName: "", lineNum: 0, columnNum: 0 });
      await new Promise(r => setTimeout(r, 10));

      view.dispose();
    } finally {
      (Driver as any).profileScript = origProfile;
      win.createWebviewPanel = origCreatePanel;
      ws.openTextDocument = origOpenDoc;
      win.showTextDocument = origShowDoc;
    }
  });

  test("buildScriptProfileReport() covers package-qualified routines, >72-char SQL labels, missing SQL fallbacks, and 0-request PSQL-only edge cases", function () {
    assert.strictEqual(computeScaffoldTargetLine("", 0), 1);

    const longSql = "SELECT " + "COL_NAME, ".repeat(12) + "FINAL_COL FROM BIG_ARCHIVE_TABLE";
    const report = buildScriptProfileReport(
      5,
      [
        { STATEMENT_ID: 1, STATEMENT_TYPE: "FUNCTION", PACKAGE_NAME: "PKG_MATH", ROUTINE_NAME: "FN_CALC" },
        { STATEMENT_ID: 2, STATEMENT_TYPE: "BLOCK", SQL_TEXT: longSql },
        { STATEMENT_ID: 3, STATEMENT_TYPE: null, PACKAGE_NAME: null, ROUTINE_NAME: null, SQL_TEXT: "" },
      ],
      // Only mutually calling requests -> exercises maxStmtMs fallback when rootElapsedMs === 0
      [
        { STATEMENT_ID: 999, TOTAL_ELAPSED_TIME: 1_000 }, // unknown statement ignored
        { STATEMENT_ID: 1, CALLER_STATEMENT_ID: 2, TOTAL_ELAPSED_TIME: -50 },
        { STATEMENT_ID: 2, CALLER_STATEMENT_ID: 1, TOTAL_ELAPSED_TIME: 0 },
      ],
      [
        { STATEMENT_ID: 999, LINE_NUM: 1, TOTAL_ELAPSED_TIME: 1_000 }, // unknown statement ignored
        { STATEMENT_ID: 1, LINE_NUM: 0, COLUMN_NUM: null, COUNTER: 0, MIN_ELAPSED_TIME: 0, MAX_ELAPSED_TIME: 0, TOTAL_ELAPSED_TIME: 2_000_000 },
        { STATEMENT_ID: 2, LINE_NUM: 1, COLUMN_NUM: 1, COUNTER: 2, MIN_ELAPSED_TIME: 0, MAX_ELAPSED_TIME: 1_000_000, TOTAL_ELAPSED_TIME: 1_000_000 },
        { STATEMENT_ID: 2, LINE_NUM: 1, COLUMN_NUM: 1, COUNTER: 1, MIN_ELAPSED_TIME: 500_000, MAX_ELAPSED_TIME: 800_000, TOTAL_ELAPSED_TIME: 500_000 },
      ]
    );

    assert.strictEqual(report.statements.find(s => s.statementId === 1)?.label, "FUNCTION PKG_MATH.FN_CALC");
    assert.ok(report.statements.find(s => s.statementId === 2)?.label.endsWith("..."));
    assert.strictEqual(report.statements.find(s => s.statementId === 3)?.label, "BLOCK #3");
    assert.strictEqual(report.psqlLines[0].routineDisplay, "PKG_MATH.FN_CALC");
    assert.strictEqual(report.psqlLines[0].sourceLine, "");
    assert.strictEqual(report.psqlLines[1].minElapsedMs, 0.5);
  });
});
