import * as assert from "assert";
import * as path from "path";
import {
  STRUCTURAL_ONLY_NOTE,
  comparePlanTexts,
  comparePlans,
  flattenPlanScans,
  formatScanAccess,
} from "../shared/plan-compare";
import { parsePlan } from "../shared/plan-parser";
import { installWebviewStubs, loadWebviewModule } from "./webview-harness";

const PLAN_VIEW_APP_JS = path.join(__dirname, "..", "..", "src", "query-plan-view", "htmlContent", "js", "app.js");

suite("Execution plan comparison — src/shared/plan-compare.ts", function () {
  test("formatScanAccess() formats NATURAL, INDEX, and ORDER scans", function () {
    assert.deepStrictEqual(
      formatScanAccess({ kind: "scan", table: "EMP", method: "NATURAL" }),
      { method: "NATURAL", indexes: [], accessLabel: "NATURAL" }
    );
    assert.deepStrictEqual(
      formatScanAccess({ kind: "scan", table: "EMP", method: "INDEX", indexes: ["IDX_A", "IDX_B"] }),
      { method: "INDEX", indexes: ["IDX_A", "IDX_B"], accessLabel: "INDEX (IDX_A, IDX_B)" }
    );
    assert.deepStrictEqual(
      formatScanAccess({ kind: "scan", table: "EMP", method: "ORDER", index: "PK_EMP" }),
      { method: "ORDER", indexes: ["PK_EMP"], accessLabel: "ORDER PK_EMP" }
    );
  });

  test("identical plans report identical: true and carry the structural-only disclosure note", function () {
    const plan = parsePlan("PLAN JOIN (EMP INDEX (PK_EMP), DEPT INDEX (PK_DEPT))");
    const res = comparePlans(plan, plan);
    assert.strictEqual(res.note, STRUCTURAL_ONLY_NOTE);
    assert.strictEqual(res.summary.identical, true);
    assert.strictEqual(res.summary.unchangedScans, 2);
    assert.strictEqual(res.summary.headline, "Plans are structurally identical.");
    assert.deepStrictEqual(res.operatorChanges, []);
  });

  test("flags NATURAL -> INDEX upgrade as improved and INDEX -> NATURAL as regressed", function () {
    const upgraded = comparePlanTexts(
      "PLAN JOIN (ORDERS NATURAL, CUSTOMERS INDEX (PK_CUST))",
      "PLAN JOIN (ORDERS INDEX (IDX_ORDERS_CUST), CUSTOMERS INDEX (PK_CUST))"
    );
    assert.ok(!("error" in upgraded));
    assert.strictEqual(upgraded.comparison.summary.improvedScans, 1);
    assert.strictEqual(upgraded.comparison.summary.unchangedScans, 1);
    assert.strictEqual(upgraded.comparison.scans[0].status, "improved");
    assert.ok(upgraded.comparison.scans[0].detail.includes("NATURAL -> INDEX (IDX_ORDERS_CUST)"));
    assert.ok(upgraded.comparison.summary.headline.includes("1 scan upgraded from NATURAL to index"));

    const regressed = comparePlanTexts(
      "PLAN (ORDERS ORDER PK_ORDERS)",
      "PLAN (ORDERS NATURAL)"
    );
    assert.ok(!("error" in regressed));
    assert.strictEqual(regressed.comparison.summary.regressedScans, 1);
    assert.strictEqual(regressed.comparison.scans[0].status, "regressed");
    assert.ok(regressed.comparison.scans[0].detail.includes("ORDER PK_ORDERS -> NATURAL"));
  });

  test("detects index selection changes, join-order flips, and wrapper operator shifts (SORT/HASH/JOIN)", function () {
    const res = comparePlanTexts(
      "PLAN SORT (JOIN (A INDEX (IDX_A1), B INDEX (IDX_B1)))",
      "PLAN HASH (B INDEX (IDX_B1), A INDEX (IDX_A2))"
    );
    assert.ok(!("error" in res));
    const { comparison } = res;
    assert.strictEqual(comparison.summary.joinOrderChanged, true);
    assert.strictEqual(comparison.summary.changedScans, 1);
    assert.strictEqual(comparison.summary.reorderedScans, 1);
    assert.strictEqual(comparison.operatorChanges.length, 1);
    assert.ok(comparison.operatorChanges[0].detail.includes("SORT > JOIN -> HASH"));

    const scanB = comparison.scans.find(s => s.table === "B")!;
    assert.strictEqual(scanB.status, "reordered");
    assert.ok(scanB.detail.includes("join position #2 -> #1"));

    const scanA = comparison.scans.find(s => s.table === "A")!;
    assert.strictEqual(scanA.status, "access-changed");
    assert.ok(scanA.detail.includes("INDEX (IDX_A1) -> INDEX (IDX_A2)"));
  });

  test("handles added/removed tables, self-joins, and cross-block subquery matching", function () {
    const res = comparePlanTexts(
      "PLAN (OLD_T NATURAL)\nPLAN (SHARED INDEX (IX_S))",
      "PLAN JOIN (SHARED INDEX (IX_S), NEW_T INDEX (IX_N))"
    );
    assert.ok(!("error" in res));
    const { comparison } = res;
    assert.strictEqual(comparison.summary.addedScans, 1);
    assert.strictEqual(comparison.summary.removedScans, 1);
    assert.strictEqual(comparison.scans.find(s => s.table === "NEW_T")?.status, "added");
    assert.strictEqual(comparison.scans.find(s => s.table === "OLD_T")?.status, "removed");
    assert.ok(comparison.scans.find(s => s.table === "SHARED"));

    // Repeated same-table scans in a UNION
    const unionScans = flattenPlanScans(parsePlan("PLAN SORT (T NATURAL, T INDEX (IX_T))"));
    assert.strictEqual(unionScans.length, 2);
    assert.strictEqual(unionScans[0].order, 1);
    assert.strictEqual(unionScans[1].order, 2);
  });

  test("comparePlanTexts() reports clear baseline vs candidate parse errors", function () {
    const badBase = comparePlanTexts("NOT A PLAN", "PLAN (T NATURAL)");
    assert.ok("error" in badBase);
    assert.ok(badBase.error.startsWith("Baseline plan:"));

    const badCand = comparePlanTexts("PLAN (T NATURAL)", "NOT A PLAN");
    assert.ok("error" in badCand);
    assert.ok(badCand.error.startsWith("Candidate plan:"));
  });
});

suite("QueryPlanView Compare mode — renderComparisonHtml()", function () {
  let hooks: any;
  let restore: () => void;

  suiteSetup(function () {
    restore = installWebviewStubs();
    hooks = loadWebviewModule(PLAN_VIEW_APP_JS).__test__;
  });
  suiteTeardown(function () { restore(); });

  test("renders guidance when no baseline is pinned, error notices, and escaped comparison tables", function () {
    const emptyHtml = hooks.renderComparisonHtml({ baseline: null, candidateRaw: "PLAN (T NATURAL)" });
    assert.ok(emptyHtml.includes("Pin Current as Baseline"));

    const errHtml = hooks.renderComparisonHtml({
      baseline: { raw: "PLAN (T NATURAL)", label: "Base" },
      error: "Bad <plan>",
    });
    assert.ok(errHtml.includes("Bad &lt;plan&gt;"));

    const waitingHtml = hooks.renderComparisonHtml({
      baseline: { raw: "PLAN (T NATURAL)", label: "Pinned 10:00" },
      comparison: null,
    });
    assert.ok(waitingHtml.includes("Pinned 10:00"));

    const compared = comparePlanTexts(
      "PLAN SORT (EMP NATURAL)",
      "PLAN (EMP ORDER IDX_EMP_NAME)"
    );
    assert.ok(!("error" in compared));
    const diffHtml = hooks.renderComparisonHtml({
      baseline: { raw: "PLAN SORT (EMP NATURAL)", label: "Before Index" },
      candidateRaw: "PLAN (EMP ORDER IDX_EMP_NAME)",
      candidateLabel: "After Index",
      comparison: compared.comparison,
    });
    assert.ok(diffHtml.includes("compare-badge-improved"));
    assert.ok(diffHtml.includes("IMPROVED"));
    assert.ok(diffHtml.includes("Before Index"));
    assert.ok(diffHtml.includes("After Index"));
    assert.ok(diffHtml.includes("no per-operator cost"));
  });
});
