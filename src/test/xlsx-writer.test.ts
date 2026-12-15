import * as assert from "assert";
import * as path from "path";
import * as zlib from "zlib";
import * as vscode from "vscode";
import {
  buildXlsxWorkbook,
  computeExcelColumnWidths,
  escapeXmlText,
  excelColumnName,
  sanitizeSheetName,
} from "../shared/xlsx-writer";
import {
  registerNotebookResultExport,
  serializeExport,
  serializeExportBytes,
  NOTEBOOK_RENDERER_ID,
} from "../sql-notebook/export";
import ResultView from "../result-view";
import { installWebviewStubs, loadWebviewModule } from "./webview-harness";

const RESULT_APP_JS = path.join(__dirname, "..", "..", "src", "result-view", "htmlContent", "js", "app.js");

/** Minimal ZIP reader for test assertions — verifies local headers and inflates every entry. */
function readZipEntries(zip: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let pos = 0;
  while (pos + 4 <= zip.length) {
    const sig = zip.readUInt32LE(pos);
    if (sig !== 0x04034b50) {
      break; // reached Central Directory (0x02014b50)
    }
    const method = zip.readUInt16LE(pos + 8);
    const compSize = zip.readUInt32LE(pos + 18);
    const uncompSize = zip.readUInt32LE(pos + 22);
    const nameLen = zip.readUInt16LE(pos + 26);
    const extraLen = zip.readUInt16LE(pos + 28);
    const name = zip.subarray(pos + 30, pos + 30 + nameLen).toString("utf8");
    const dataStart = pos + 30 + nameLen + extraLen;
    const comp = zip.subarray(dataStart, dataStart + compSize);
    const raw = method === 8 ? zlib.inflateRawSync(comp) : comp;
    assert.strictEqual(raw.length, uncompSize, `uncompressed size mismatch for ${name}`);
    out.set(name, raw.toString("utf8"));
    pos = dataStart + compSize;
  }
  // Verify Central Directory and End of Central Directory signatures follow
  assert.strictEqual(zip.readUInt32LE(pos), 0x02014b50, "missing central directory signature");
  assert.strictEqual(zip.readUInt32LE(zip.length - 22), 0x06054b50, "missing EOCD signature");
  return out;
}

suite("Excel (.xlsx) export — src/shared/xlsx-writer.ts", function () {
  test("excelColumnName() converts 0-based indices to A1 column letters", function () {
    assert.strictEqual(excelColumnName(-1), "A");
    assert.strictEqual(excelColumnName(0), "A");
    assert.strictEqual(excelColumnName(25), "Z");
    assert.strictEqual(excelColumnName(26), "AA");
    assert.strictEqual(excelColumnName(51), "AZ");
    assert.strictEqual(excelColumnName(52), "BA");
    assert.strictEqual(excelColumnName(701), "ZZ");
    assert.strictEqual(excelColumnName(702), "AAA");
  });

  test("sanitizeSheetName() strips forbidden Excel characters and caps at 31 chars", function () {
    assert.strictEqual(sanitizeSheetName(undefined), "Results");
    assert.strictEqual(sanitizeSheetName("  [Sales:2026/Q4*?]  "), "Sales 2026 Q4");
    assert.strictEqual(sanitizeSheetName("///"), "Results");
    assert.strictEqual(sanitizeSheetName("A".repeat(50)).length, 31);
  });

  test("escapeXmlText() strips illegal XML 1.0 control bytes and escapes XML entities", function () {
    assert.strictEqual(
      escapeXmlText("A\x00B\x07C & <tag> \"q\" 's'\nnext"),
      "ABC &amp; &lt;tag&gt; &quot;q&quot; &apos;s&apos;\nnext"
    );
  });

  test("computeExcelColumnWidths() pads headers for AutoFilter arrows and clamps between 10 and 60", function () {
    const widths = computeExcelColumnWidths(
      ["ID", "DESCRIPTION"],
      [
        ["1", "Short"],
        ["2", "X".repeat(120)],
      ]
    );
    assert.strictEqual(widths[0], 10); // min clamp
    assert.strictEqual(widths[1], 60); // max clamp
  });

  test("buildXlsxWorkbook() emits formatted headers, frozen row 1, AutoFilter, auto-sized cols, and safe types", function () {
    const buf = buildXlsxWorkbook(
      ["ID", "CUSTOMER_NAME", "ZIP_CODE", "BIG_TOKEN"],
      [
        [101, "Acme & Co <West>", "02139", "90071992547409931"],
        ["102", null, undefined, "3.14"],
      ],
      { sheetName: "Customer's Orders" }
    );

    const files = readZipEntries(buf);
    for (const required of [
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/workbook.xml",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/worksheets/sheet1.xml",
    ]) {
      assert.ok(files.has(required), `missing OpenXML part: ${required}`);
    }

    const styles = files.get("xl/styles.xml")!;
    assert.ok(styles.includes("<b/>"), "header font must be bold");
    assert.ok(styles.includes('patternType="gray125"'), "fill index 1 must be Excel-reserved gray125");
    assert.ok(styles.includes('fillId="2"'), "header xf must reference custom fill index 2");

    const wb = files.get("xl/workbook.xml")!;
    assert.ok(wb.includes("_xlnm._FilterDatabase"), "workbook must declare AutoFilter definedName");
    assert.ok(wb.includes("&apos;Customer&apos;&apos;s Orders&apos;!$A$1:$D$3"));

    const sheet = files.get("xl/worksheets/sheet1.xml")!;
    // ECMA-376 strict child ordering: sheetViews -> sheetFormatPr -> cols -> sheetData -> autoFilter
    const iViews = sheet.indexOf("<sheetViews>");
    const iCols = sheet.indexOf("<cols>");
    const iData = sheet.indexOf("<sheetData>");
    const iFilter = sheet.indexOf("<autoFilter ");
    assert.ok(iViews < iCols && iCols < iData && iData < iFilter, "ECMA-376 worksheet element order violated");

    assert.ok(sheet.includes('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'));
    assert.ok(sheet.includes('<autoFilter ref="A1:D3"/>'));
    assert.ok(sheet.includes('<c r="A1" s="1" t="inlineStr">'), "header cells must carry style s=1");
    assert.ok(sheet.includes('<c r="A2"><v>101</v></c>'), "numeric number value emitted as number");
    assert.ok(sheet.includes('<c r="A3"><v>102</v></c>'), "numeric string emitted as number");
    assert.ok(sheet.includes('Acme &amp; Co &lt;West&gt;'), "special XML chars escaped in inlineStr");
    assert.ok(sheet.includes('<c r="C2" t="inlineStr"><is><t xml:space="preserve">02139</t></is></c>'), "leading-zero ZIP kept as string");
    assert.ok(sheet.includes('<c r="D2" t="inlineStr"><is><t xml:space="preserve">90071992547409931</t></is></c>'), ">53-bit integer kept as string to prevent float rounding");
    assert.ok(!sheet.includes('r="B3"'), "SQL NULL cell must be omitted/blank, not text");

    // Options opt-out (no freeze, no autoFilter, empty headers)
    const minimal = readZipEntries(buildXlsxWorkbook([], [], { freezeHeader: false, autoFilter: false }));
    const minSheet = minimal.get("xl/worksheets/sheet1.xml")!;
    assert.ok(!minSheet.includes("<pane "));
    assert.ok(!minSheet.includes("<autoFilter "));
  });

  test("SQL Notebook serializeExportBytes() emits real .xlsx binary by default and UTF-8 TSV for .tsv paths", function () {
    const msg = {
      type: "exportResult" as const,
      headers: ["ID", "LABEL"],
      rows: [["1", "Alpha"], ["2", null]],
    };
    const xlsxBytes = serializeExportBytes(msg, "excel", "/tmp/out.xlsx");
    assert.strictEqual(xlsxBytes.readUInt32LE(0), 0x04034b50, ".xlsx export must be a PKZIP OpenXML archive");

    const tsvBytes = serializeExportBytes(msg, "excel", "/tmp/out.tsv");
    assert.strictEqual(tsvBytes.toString("utf8"), "ID\tLABEL\n1\tAlpha\n2\t");

    const csvBytes = serializeExportBytes(msg, "csv", "/tmp/out.csv");
    assert.strictEqual(csvBytes.toString("utf8"), "ID,LABEL\n1,Alpha\n2,");
    assert.strictEqual(JSON.parse(serializeExport(msg, "json")).length, 2);
    assert.ok(serializeExport(msg, "markdown").includes("| ID | LABEL |"));
    assert.strictEqual(serializeExport(msg, "excel"), "ID\tLABEL\n1\tAlpha\n2\t");
  });

  test("registerNotebookResultExport() handles missing API, non-export messages, empty rows, and .xlsx save with truncation notice", async function () {
    // 1. Graceful fallback when notebooks.createRendererMessaging is absent
    const fallbackDisp = registerNotebookResultExport();
    fallbackDisp.dispose();

    // 2. Full messaging channel flow
    let handler: ((ev: { message: any }) => Promise<void>) | undefined;
    (vscode as any).notebooks = {
      createRendererMessaging(id: string) {
        assert.strictEqual(id, NOTEBOOK_RENDERER_ID);
        return {
          onDidReceiveMessage(fn: (ev: { message: any }) => Promise<void>) {
            handler = fn;
            return { dispose: () => {} };
          },
        };
      },
    };
    const win: any = vscode.window;
    const ws: any = vscode.workspace;
    const origPick = win.showQuickPick;
    const origSave = win.showSaveDialog;
    const origWrite = ws.fs.writeFile;
    let savedBuf: Uint8Array | undefined;

    try {
      const disp = registerNotebookResultExport();
      assert.ok(handler);

      // Ignored non-export message
      await handler!({ message: { type: "other" } });
      // Empty rows guard
      await handler!({ message: { type: "exportResult", headers: ["A"], rows: [] } });

      // Full .xlsx export with truncation notice
      win.showQuickPick = (items: any[]) => Promise.resolve(items.find(i => i.format === "excel"));
      win.showSaveDialog = () => Promise.resolve({ fsPath: "/tmp/notebook.xlsx" });
      ws.fs.writeFile = (_u: any, b: Uint8Array) => {
        savedBuf = b;
        return Promise.resolve();
      };
      await handler!({
        message: {
          type: "exportResult",
          headers: ["ID"],
          rows: [["1"]],
          truncated: true,
          totalRowCount: 5000,
        },
      });
      assert.ok(savedBuf && Buffer.from(savedBuf).readUInt32LE(0) === 0x04034b50);
      disp.dispose();
    } finally {
      delete (vscode as any).notebooks;
      win.showQuickPick = origPick;
      win.showSaveDialog = origSave;
      ws.fs.writeFile = origWrite;
    }
  });

  test("Query Results Grid prepareGridXlsxRows() & ResultView exportXlsx share the formatted workbook writer", async function () {
    const restore = installWebviewStubs();
    let writtenBytes: Uint8Array | undefined;
    const win: any = vscode.window;
    const ws: any = vscode.workspace;
    const origSave = win.showSaveDialog;
    const origWrite = ws.fs.writeFile;

    try {
      const hooks = loadWebviewModule(RESULT_APP_JS).__test__;
      const payload = hooks.prepareGridXlsxRows(
        ["ID", "NOTE", "LITERAL"],
        [
          ["", "1", hooks.NULL_SENTINEL, "<null>"],
          ["", "2", "hello", "world"],
        ],
        [1, 2, 3]
      );
      assert.deepStrictEqual(payload, {
        headers: ["ID", "NOTE", "LITERAL"],
        rows: [
          ["1", null, "<null>"],
          ["2", "hello", "world"],
        ],
      });

      win.showSaveDialog = () => Promise.resolve({ fsPath: "/tmp/grid-export.xlsx" });
      ws.fs.writeFile = (_uri: any, bytes: Uint8Array) => {
        writtenBytes = bytes;
        return Promise.resolve();
      };

      const view = new ResultView("/mock/path");
      view.handleMessage({ command: "exportXlsx", data: payload } as any);
      await new Promise(r => setTimeout(r, 20));
      view.dispose();

      assert.ok(writtenBytes, "ResultView should have written an .xlsx file");
      const entries = readZipEntries(Buffer.from(writtenBytes!));
      const sheet = entries.get("xl/worksheets/sheet1.xml")!;
      assert.ok(sheet.includes('state="frozen"'));
      assert.ok(sheet.includes("<autoFilter "));
      assert.ok(!sheet.includes('r="B2"'), "NULL_SENTINEL must export as blank cell");
      assert.ok(sheet.includes("&lt;null&gt;"), "literal '<null>' VARCHAR preserved as string");

      // Also cover ResultView exportXlsx guards: empty headers, cancelled save dialog, and writeFile error
      const guardView = new ResultView("/mock/path");
      guardView.handleMessage({ command: "exportXlsx", data: {} } as any); // empty headers guard
      win.showSaveDialog = () => Promise.resolve(undefined);
      guardView.handleMessage({ command: "exportXlsx", data: payload } as any); // cancelled dialog
      await new Promise(r => setTimeout(r, 10));

      win.showSaveDialog = () => Promise.resolve({ fsPath: "/tmp/fail.xlsx" });
      ws.fs.writeFile = () => Promise.reject(new Error("ENOSPC"));
      guardView.handleMessage({ command: "exportXlsx", data: payload } as any); // write failure
      await new Promise(r => setTimeout(r, 10));
      guardView.dispose();
    } finally {
      win.showSaveDialog = origSave;
      ws.fs.writeFile = origWrite;
      restore();
    }
  });
});
