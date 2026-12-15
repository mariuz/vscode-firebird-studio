import * as vscode from "vscode";
import { ConnectionOptions } from "../interfaces";
import { Driver } from "../shared/driver";
import { ScriptProfileReport, computeScaffoldTargetLine } from "../shared/psql-profiler";
import { getConnectionLabel, getDatabaseFileName } from "../shared/utils";
import { logger } from "../logger/logger";

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0.00 ms";
  }
  if (ms < 0.01) {
    return "&lt;0.01 ms";
  }
  return `${ms.toFixed(2)} ms`;
}

export function buildPsqlProfilerHtml(
  report: ScriptProfileReport,
  connectionLabel: string,
  cspSource = ""
): string {
  const hottestUnit = report.statements[0]?.label ?? "—";
  const hottestLine = report.psqlLines[0]
    ? `${report.psqlLines[0].routineDisplay} : line ${report.psqlLines[0].lineNum}`
    : "—";

  const stmtRows = report.statements
    .map(st => {
      const pct = Math.max(0, Math.min(100, st.sharePct));
      return `<tr>
        <td><span class="type-badge">${escapeHtml(st.statementType)}</span></td>
        <td class="code-cell" title="${escapeHtml(st.sqlText || st.label)}">${escapeHtml(st.label)}</td>
        <td class="num">${st.executions}</td>
        <td class="num">${fmtMs(st.totalElapsedMs)}</td>
        <td class="num">${fmtMs(st.avgElapsedMs)}</td>
        <td class="bar-cell">
          <div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
          <span class="pct-label">${pct.toFixed(1)}%</span>
        </td>
      </tr>`;
    })
    .join("");

  const lineRows = report.psqlLines
    .map(ln => {
      const pct = Math.max(0, Math.min(100, ln.sharePct));
      return `<tr>
        <td>
          <button type="button" class="jump-link"
            data-type="${escapeHtml(ln.statementType)}"
            data-routine="${escapeHtml(ln.routineName)}"
            data-pkg="${escapeHtml(ln.packageName)}"
            data-line="${ln.lineNum}"
            data-col="${ln.columnNum}"
            title="Open source at line ${ln.lineNum}">
            ${escapeHtml(ln.routineDisplay)} : ${ln.lineNum}
          </button>
        </td>
        <td class="code-cell">${ln.sourceLine ? escapeHtml(ln.sourceLine) : '<span class="muted">(source unavailable)</span>'}</td>
        <td class="num">${ln.counter.toLocaleString("en-US")}</td>
        <td class="num">${fmtMs(ln.totalElapsedMs)}</td>
        <td class="num">${fmtMs(ln.avgElapsedMs)}</td>
        <td class="num">${fmtMs(ln.maxElapsedMs)}</td>
        <td class="bar-cell">
          <div class="bar-track"><div class="bar-fill bar-fill-hot" style="width:${pct.toFixed(1)}%"></div></div>
          <span class="pct-label">${pct.toFixed(1)}%</span>
        </td>
      </tr>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${cspSource ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${cspSource}; script-src 'unsafe-inline';">` : ""}
  <title>Firebird SQL/PSQL Script Profiler</title>
  <style>
    :root {
      --bg: var(--vscode-editor-background, #1e1e1e);
      --fg: var(--vscode-editor-foreground, #cccccc);
      --card: var(--vscode-sideBar-background, #252526);
      --border: var(--vscode-panel-border, rgba(128,128,128,0.28));
      --muted: var(--vscode-descriptionForeground, #8b949e);
      --link: var(--vscode-textLink-foreground, #3794ff);
      --accent: var(--vscode-progressBar-background, #0e70c0);
      --hot: var(--vscode-editorWarning-foreground, #d29922);
      --font: var(--vscode-font-family, sans-serif);
      --mono: var(--vscode-editor-font-family, monospace);
    }
    * { box-sizing: border-box; }
    body { background: var(--bg); color: var(--fg); font-family: var(--font); font-size: 13px; margin: 0; padding: 20px 24px 40px; }
    header { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1px solid var(--border); padding-bottom: 12px; margin-bottom: 16px; gap: 12px; flex-wrap: wrap; }
    h1 { font-size: 17px; margin: 0; }
    h2 { font-size: 14px; margin: 22px 0 8px; }
    .sub { color: var(--muted); font-size: 12px; }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 5px; padding: 10px 12px; }
    .kpi-label { color: var(--muted); font-size: 11px; text-transform: uppercase; }
    .kpi-val { font-size: 15px; font-weight: 600; margin-top: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); vertical-align: middle; }
    th { color: var(--muted); font-weight: 600; }
    td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .code-cell { font-family: var(--mono); word-break: break-word; }
    .type-badge { display: inline-block; font-size: 10px; font-weight: 600; padding: 1px 6px; border-radius: 3px; background: rgba(56,139,253,0.18); }
    .jump-link { background: none; border: none; color: var(--link); cursor: pointer; font-family: var(--mono); font-size: 12px; padding: 0; text-align: left; text-decoration: underline; }
    .bar-cell { width: 150px; white-space: nowrap; }
    .bar-track { display: inline-block; width: 92px; height: 7px; background: rgba(128,128,128,0.2); border-radius: 3px; overflow: hidden; vertical-align: middle; margin-right: 6px; }
    .bar-fill { height: 100%; background: var(--accent); }
    .bar-fill-hot { background: var(--hot); }
    .pct-label { font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .muted { color: var(--muted); font-style: italic; }
    .empty { color: var(--muted); padding: 10px 0; font-style: italic; }
  </style>
</head>
<body>
  <header>
    <h1>SQL / PSQL Script Profiler (RDB$PROFILER)</h1>
    <span class="sub">${escapeHtml(connectionLabel)} · Session #${report.profileId}</span>
  </header>

  <div class="kpis">
    <div class="kpi"><div class="kpi-label">Total Profiled Time</div><div class="kpi-val">${fmtMs(report.totalElapsedMs)}</div></div>
    <div class="kpi"><div class="kpi-label">Compiled Units</div><div class="kpi-val">${report.statements.length}</div></div>
    <div class="kpi"><div class="kpi-label">PSQL Lines Executed</div><div class="kpi-val">${report.psqlLines.length}</div></div>
    <div class="kpi" title="${escapeHtml(hottestUnit)}"><div class="kpi-label">Hottest Unit</div><div class="kpi-val">${escapeHtml(hottestUnit)}</div></div>
    <div class="kpi" title="${escapeHtml(hottestLine)}"><div class="kpi-label">Hottest PSQL Line</div><div class="kpi-val">${escapeHtml(hottestLine)}</div></div>
  </div>

  <h2>Hottest Statements &amp; Routines</h2>
  ${
    report.statements.length === 0
      ? '<div class="empty">No user statements were recorded in this profiler session.</div>'
      : `<table>
          <thead><tr><th>Type</th><th>Statement / Routine</th><th class="num">Executions</th><th class="num">Total</th><th class="num">Avg</th><th>Share</th></tr></thead>
          <tbody>${stmtRows}</tbody>
        </table>`
  }

  <h2>Hottest PSQL Lines (Procedures, Triggers &amp; Blocks)</h2>
  ${
    report.psqlLines.length === 0
      ? '<div class="empty">No PSQL line-level executions occurred (run a stored procedure, trigger-firing DML, or EXECUTE BLOCK to inspect line-by-line timings).</div>'
      : `<table>
          <thead><tr><th>Routine : Line</th><th>PSQL Source Line</th><th class="num">Hits</th><th class="num">Total</th><th class="num">Avg</th><th class="num">Max</th><th>Share</th></tr></thead>
          <tbody>${lineRows}</tbody>
        </table>`
  }

  <script>
    (function () {
      const vscode = acquireVsCodeApi();
      document.addEventListener("click", function (ev) {
        const btn = ev.target && ev.target.closest ? ev.target.closest(".jump-link") : null;
        if (!btn) { return; }
        vscode.postMessage({
          command: "openSource",
          statementType: btn.getAttribute("data-type") || "",
          routineName: btn.getAttribute("data-routine") || "",
          packageName: btn.getAttribute("data-pkg") || "",
          lineNum: Number(btn.getAttribute("data-line")) || 1,
          columnNum: Number(btn.getAttribute("data-col")) || 1,
        });
      });
    })();
  </script>
</body>
</html>`;
}

export class PsqlProfilerView implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private sourceDocument?: vscode.TextDocument;
  private baseLineOffset = 0;
  private routineSources: Record<string, string> = {};

  public async runAndShow(
    sql?: string,
    sourceDoc?: vscode.TextDocument,
    baseLineOffset = 0,
    connectionOptions?: ConnectionOptions
  ): Promise<void> {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Firebird: Profiling SQL / PSQL script via RDB$PROFILER…",
      },
      () => Driver.profileScript(sql, connectionOptions)
    );

    this.sourceDocument = sourceDoc;
    this.baseLineOffset = baseLineOffset;
    this.routineSources = result.routineSources;

    const dbName = getDatabaseFileName(result.connectionOptions.database);
    const title = `PSQL Profiler: ${dbName}`;
    const connLabel = getConnectionLabel(result.connectionOptions);

    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(
        "firebirdPsqlProfiler",
        title,
        vscode.ViewColumn.Two,
        { enableScripts: true, retainContextWhenHidden: true, enableFindWidget: true }
      );
      this.panel.iconPath = new vscode.ThemeIcon("flame");
      this.panel.onDidDispose(() => {
        this.panel = undefined;
      });
      this.panel.webview.onDidReceiveMessage(msg => {
        if (msg?.command === "openSource") {
          void this.openRoutineOrScriptLine(msg);
        }
      });
    } else {
      this.panel.title = title;
      this.panel.reveal(vscode.ViewColumn.Two);
    }

    this.panel.webview.html = buildPsqlProfilerHtml(
      result.report,
      connLabel,
      (this.panel.webview as { cspSource?: string }).cspSource ?? ""
    );
  }

  private async openRoutineOrScriptLine(msg: {
    statementType: string;
    routineName: string;
    lineNum: number;
    columnNum: number;
  }): Promise<void> {
    const type = (msg.statementType || "").toUpperCase();
    const routine = (msg.routineName || "").trim();
    const lineNum = Math.max(1, Number(msg.lineNum) || 1);
    const colNum = Math.max(1, Number(msg.columnNum) || 1);

    if (routine) {
      const key = `${type}:${routine.toUpperCase()}`;
      const body = this.routineSources[key];
      if (body) {
        const prefix =
          type === "TRIGGER"
            ? `ALTER TRIGGER ${routine}\n`
            : `ALTER PROCEDURE ${routine}\nAS\n`;
        const targetLine = computeScaffoldTargetLine(prefix, lineNum);
        const doc = await vscode.workspace.openTextDocument({
          language: "sql",
          content: `${prefix}${body.trim()}\n`,
        });
        const pos = new vscode.Position(Math.max(0, targetLine - 1), Math.max(0, colNum - 1));
        await vscode.window.showTextDocument(doc, {
          viewColumn: vscode.ViewColumn.One,
          selection: new vscode.Range(pos, pos),
        });
        return;
      }
    }

    if (this.sourceDocument) {
      const pos = new vscode.Position(
        Math.max(0, this.baseLineOffset + lineNum - 1),
        Math.max(0, colNum - 1)
      );
      await vscode.window.showTextDocument(this.sourceDocument, {
        viewColumn: vscode.ViewColumn.One,
        selection: new vscode.Range(pos, pos),
      });
    } else {
      logger.showInfo(`Routine source is not available in this session for ${routine || type} line ${lineNum}.`);
    }
  }

  public dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
  }
}
