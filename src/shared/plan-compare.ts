import { interpretPlanText, PlanNode } from "./plan-parser";

export const STRUCTURAL_ONLY_NOTE =
  "Firebird PLAN output carries no per-operator cost or row-count estimates; comparison is structural (access paths, indexes, join order, and join/sort operators).";

export type ScanDiffStatus =
  | "improved"
  | "regressed"
  | "access-changed"
  | "reordered"
  | "added"
  | "removed"
  | "unchanged";

export interface FlattenedScan {
  /** 1-based scan execution order across the entire plan. */
  order: number;
  /** 0-based top-level PLAN block index (subqueries emit multiple PLAN blocks). */
  blockIndex: number;
  /** Table or alias token as emitted by Firebird. */
  table: string;
  /** Scan method: NATURAL, INDEX, or ORDER. */
  method: "NATURAL" | "INDEX" | "ORDER";
  /** Index names used by INDEX / ORDER scans (empty for NATURAL). */
  indexes: string[];
  /** Human-readable access label, e.g. "NATURAL", "INDEX (IDX_EMP_DEPT)", "ORDER PK_EMP". */
  accessLabel: string;
  /** Enclosing wrapper operators from outermost to innermost, e.g. "SORT > JOIN". */
  wrapperPath: string;
}

export interface ScanComparisonRow {
  table: string;
  status: ScanDiffStatus;
  baseline?: FlattenedScan;
  candidate?: FlattenedScan;
  /** Concise human-readable explanation of what changed for this table scan. */
  detail: string;
}

export interface OperatorChange {
  blockIndex: number;
  baselineOperators: string[];
  candidateOperators: string[];
  detail: string;
}

export interface PlanComparisonSummary {
  identical: boolean;
  improvedScans: number;
  regressedScans: number;
  changedScans: number;
  reorderedScans: number;
  addedScans: number;
  removedScans: number;
  unchangedScans: number;
  joinOrderChanged: boolean;
  operatorBlocksChanged: number;
  headline: string;
}

export interface PlanComparison {
  note: string;
  summary: PlanComparisonSummary;
  scans: ScanComparisonRow[];
  operatorChanges: OperatorChange[];
}

export function formatScanAccess(node: Extract<PlanNode, { kind: "scan" }>): {
  method: "NATURAL" | "INDEX" | "ORDER";
  indexes: string[];
  accessLabel: string;
} {
  if (node.method === "NATURAL") {
    return { method: "NATURAL", indexes: [], accessLabel: "NATURAL" };
  }
  if (node.method === "ORDER") {
    return { method: "ORDER", indexes: [node.index], accessLabel: `ORDER ${node.index}` };
  }
  return {
    method: "INDEX",
    indexes: [...node.indexes],
    accessLabel: `INDEX (${node.indexes.join(", ")})`,
  };
}

export function flattenPlanScans(blocks: PlanNode[]): FlattenedScan[] {
  const scans: FlattenedScan[] = [];

  function walk(node: PlanNode, blockIndex: number, wrappers: string[]): void {
    if (node.kind === "scan") {
      const access = formatScanAccess(node);
      scans.push({
        order: scans.length + 1,
        blockIndex,
        table: node.table,
        method: access.method,
        indexes: access.indexes,
        accessLabel: access.accessLabel,
        wrapperPath: wrappers.join(" > "),
      });
      return;
    }
    const nextWrappers = [...wrappers, node.kind];
    for (const child of node.children) {
      walk(child, blockIndex, nextWrappers);
    }
  }

  blocks.forEach((block, idx) => walk(block, idx, []));
  return scans;
}

function collectBlockOperators(node: PlanNode): string[] {
  if (node.kind === "scan") {
    return [];
  }
  const ops: string[] = [node.kind];
  for (const child of node.children) {
    ops.push(...collectBlockOperators(child));
  }
  return ops;
}

function compareBlockOperators(baselineBlocks: PlanNode[], candidateBlocks: PlanNode[]): OperatorChange[] {
  const maxBlocks = Math.max(baselineBlocks.length, candidateBlocks.length);
  const changes: OperatorChange[] = [];

  for (let i = 0; i < maxBlocks; i++) {
    const baseOps = i < baselineBlocks.length ? collectBlockOperators(baselineBlocks[i]) : [];
    const candOps = i < candidateBlocks.length ? collectBlockOperators(candidateBlocks[i]) : [];
    if (baseOps.join(",") === candOps.join(",")) {
      continue;
    }
    const left = baseOps.length > 0 ? baseOps.join(" > ") : "(single scan)";
    const right = candOps.length > 0 ? candOps.join(" > ") : "(single scan)";
    changes.push({
      blockIndex: i,
      baselineOperators: baseOps,
      candidateOperators: candOps,
      detail: `Block #${i + 1} operators: ${left} -> ${right}`,
    });
  }

  return changes;
}

function classifyMatchedPair(base: FlattenedScan, cand: FlattenedScan): {
  status: ScanDiffStatus;
  detail: string;
} {
  if (base.method === "NATURAL" && cand.method !== "NATURAL") {
    const orderNote = base.order !== cand.order ? ` (position #${base.order} -> #${cand.order})` : "";
    return {
      status: "improved",
      detail: `NATURAL -> ${cand.accessLabel}${orderNote}`,
    };
  }

  if (base.method !== "NATURAL" && cand.method === "NATURAL") {
    const orderNote = base.order !== cand.order ? ` (position #${base.order} -> #${cand.order})` : "";
    return {
      status: "regressed",
      detail: `${base.accessLabel} -> NATURAL${orderNote}`,
    };
  }

  if (base.accessLabel !== cand.accessLabel) {
    return {
      status: "access-changed",
      detail: `${base.accessLabel} -> ${cand.accessLabel}`,
    };
  }

  if (base.order !== cand.order || base.wrapperPath !== cand.wrapperPath) {
    const parts: string[] = [];
    if (base.order !== cand.order) {
      parts.push(`join position #${base.order} -> #${cand.order}`);
    }
    if (base.wrapperPath !== cand.wrapperPath) {
      parts.push(`operators ${base.wrapperPath || "(none)"} -> ${cand.wrapperPath || "(none)"}`);
    }
    return {
      status: "reordered",
      detail: `${cand.accessLabel} (${parts.join(", ")})`,
    };
  }

  return {
    status: "unchanged",
    detail: cand.accessLabel,
  };
}

function buildHeadline(
  identical: boolean,
  improved: number,
  regressed: number,
  changed: number,
  reordered: number,
  added: number,
  removed: number,
  operatorBlocksChanged: number
): string {
  if (identical) {
    return "Plans are structurally identical.";
  }
  const parts: string[] = [];
  if (improved > 0) {
    parts.push(`${improved} scan${improved === 1 ? "" : "s"} upgraded from NATURAL to index`);
  }
  if (regressed > 0) {
    parts.push(`${regressed} scan${regressed === 1 ? "" : "s"} regressed to NATURAL`);
  }
  if (changed > 0) {
    parts.push(`${changed} index access change${changed === 1 ? "" : "s"}`);
  }
  if (reordered > 0) {
    parts.push(`${reordered} scan${reordered === 1 ? "" : "s"} reordered`);
  }
  if (added > 0) {
    parts.push(`${added} scan${added === 1 ? "" : "s"} added`);
  }
  if (removed > 0) {
    parts.push(`${removed} scan${removed === 1 ? "" : "s"} removed`);
  }
  if (parts.length === 0 && operatorBlocksChanged > 0) {
    parts.push(`${operatorBlocksChanged} operator block${operatorBlocksChanged === 1 ? "" : "s"} changed`);
  }
  return parts.join(" · ");
}

/**
 * Structurally diffs two parsed Firebird execution plans (`baseline` vs `candidate`).
 */
export function comparePlans(baselineBlocks: PlanNode[], candidateBlocks: PlanNode[]): PlanComparison {
  const baseScans = flattenPlanScans(baselineBlocks);
  const candScans = flattenPlanScans(candidateBlocks);

  const matchedBase = new Set<number>();
  const matchedCand = new Map<number, number>(); // candIdx -> baseIdx

  // Pass 1: match by (blockIndex, uppercase table, occurrence within block)
  const baseByBlockTable = new Map<string, number[]>();
  baseScans.forEach((s, idx) => {
    const key = `${s.blockIndex}:${s.table.toUpperCase()}`;
    const list = baseByBlockTable.get(key) ?? [];
    list.push(idx);
    baseByBlockTable.set(key, list);
  });

  const candBlockSeen = new Map<string, number>();
  candScans.forEach((s, candIdx) => {
    const key = `${s.blockIndex}:${s.table.toUpperCase()}`;
    const occ = candBlockSeen.get(key) ?? 0;
    candBlockSeen.set(key, occ + 1);
    const candidates = baseByBlockTable.get(key);
    if (candidates && occ < candidates.length) {
      const baseIdx = candidates[occ];
      matchedBase.add(baseIdx);
      matchedCand.set(candIdx, baseIdx);
    }
  });

  // Pass 2: match remaining scans by uppercase table name across blocks (when subqueries shifted)
  const unmatchedBaseByTable = new Map<string, number[]>();
  baseScans.forEach((s, idx) => {
    if (matchedBase.has(idx)) {
      return;
    }
    const key = s.table.toUpperCase();
    const list = unmatchedBaseByTable.get(key) ?? [];
    list.push(idx);
    unmatchedBaseByTable.set(key, list);
  });

  candScans.forEach((s, candIdx) => {
    if (matchedCand.has(candIdx)) {
      return;
    }
    const list = unmatchedBaseByTable.get(s.table.toUpperCase());
    if (list && list.length > 0) {
      const baseIdx = list.shift()!;
      matchedBase.add(baseIdx);
      matchedCand.set(candIdx, baseIdx);
    }
  });

  const rows: ScanComparisonRow[] = [];

  candScans.forEach((cand, candIdx) => {
    const baseIdx = matchedCand.get(candIdx);
    if (baseIdx === undefined) {
      rows.push({
        table: cand.table,
        status: "added",
        candidate: cand,
        detail: `Added scan: ${cand.accessLabel} (#${cand.order})`,
      });
      return;
    }
    const base = baseScans[baseIdx];
    const classified = classifyMatchedPair(base, cand);
    rows.push({
      table: cand.table,
      status: classified.status,
      baseline: base,
      candidate: cand,
      detail: classified.detail,
    });
  });

  baseScans.forEach((base, baseIdx) => {
    if (matchedBase.has(baseIdx)) {
      return;
    }
    rows.push({
      table: base.table,
      status: "removed",
      baseline: base,
      detail: `Removed scan: ${base.accessLabel} (was #${base.order})`,
    });
  });

  const operatorChanges = compareBlockOperators(baselineBlocks, candidateBlocks);

  let improvedScans = 0;
  let regressedScans = 0;
  let changedScans = 0;
  let reorderedScans = 0;
  let addedScans = 0;
  let removedScans = 0;
  let unchangedScans = 0;
  let joinOrderChanged = false;

  for (const r of rows) {
    if (r.baseline && r.candidate && r.baseline.order !== r.candidate.order) {
      joinOrderChanged = true;
    }
    switch (r.status) {
      case "improved":
        improvedScans++;
        break;
      case "regressed":
        regressedScans++;
        break;
      case "access-changed":
        changedScans++;
        break;
      case "reordered":
        reorderedScans++;
        break;
      case "added":
        addedScans++;
        break;
      case "removed":
        removedScans++;
        break;
      case "unchanged":
        unchangedScans++;
        break;
    }
  }

  const identical =
    improvedScans === 0 &&
    regressedScans === 0 &&
    changedScans === 0 &&
    reorderedScans === 0 &&
    addedScans === 0 &&
    removedScans === 0 &&
    operatorChanges.length === 0;

  return {
    note: STRUCTURAL_ONLY_NOTE,
    summary: {
      identical,
      improvedScans,
      regressedScans,
      changedScans,
      reorderedScans,
      addedScans,
      removedScans,
      unchangedScans,
      joinOrderChanged,
      operatorBlocksChanged: operatorChanges.length,
      headline: buildHeadline(
        identical,
        improvedScans,
        regressedScans,
        changedScans,
        reorderedScans,
        addedScans,
        removedScans,
        operatorChanges.length
      ),
    },
    scans: rows,
    operatorChanges,
  };
}

/**
 * Parses two raw Firebird `PLAN (...)` strings and returns their structural comparison, or `{ error }`.
 */
export function comparePlanTexts(
  baselineRaw: string,
  candidateRaw: string
): { comparison: PlanComparison; baselineBlocks: PlanNode[]; candidateBlocks: PlanNode[] } | { error: string } {
  const baseParsed = interpretPlanText(baselineRaw);
  if ("error" in baseParsed) {
    return { error: `Baseline plan: ${baseParsed.error}` };
  }
  const candParsed = interpretPlanText(candidateRaw);
  if ("error" in candParsed) {
    return { error: `Candidate plan: ${candParsed.error}` };
  }
  return {
    comparison: comparePlans(baseParsed.blocks, candParsed.blocks),
    baselineBlocks: baseParsed.blocks,
    candidateBlocks: candParsed.blocks,
  };
}
