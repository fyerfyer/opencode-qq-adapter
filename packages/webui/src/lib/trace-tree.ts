import type { RunStatus, TraceSpanRecord } from "@/api/types";

export interface TraceTreeNode {
  span: TraceSpanRecord;
  children: TraceTreeNode[];
}

/**
 * Build a parent/child tree from flat spans. Unknown parents, self-references
 * and cycles are promoted to the top level so no span is ever dropped.
 */
export function buildTraceTree(spans: TraceSpanRecord[]): TraceTreeNode[] {
  const sorted = [...spans].sort((left, right) => {
    if (left.startedAt !== right.startedAt) return left.startedAt - right.startedAt;
    if (left.seq !== right.seq) return left.seq - right.seq;
    return left.id.localeCompare(right.id);
  });
  const nodes = new Map<string, TraceTreeNode>();
  for (const span of sorted) nodes.set(span.id, { span, children: [] });
  const roots: TraceTreeNode[] = [];
  const attached = new Set<string>();
  for (const span of sorted) {
    const node = nodes.get(span.id);
    if (node === undefined) continue;
    const parent = span.parentId !== null ? nodes.get(span.parentId) : undefined;
    if (
      parent !== undefined &&
      parent.span.id !== span.id &&
      !createsCycle(nodes, span.id, parent.span.id)
    ) {
      parent.children.push(node);
      attached.add(span.id);
    } else {
      roots.push(node);
    }
  }
  // Promote any node left in a cycle (not attached to a root) so it stays visible.
  const reachable = new Set<string>();
  const visit = (node: TraceTreeNode): void => {
    if (reachable.has(node.span.id)) return;
    reachable.add(node.span.id);
    for (const child of node.children) visit(child);
  };
  for (const root of roots) visit(root);
  for (const node of nodes.values()) {
    if (!reachable.has(node.span.id)) {
      roots.push(node);
      visit(node);
    }
  }
  roots.sort((left, right) => {
    if (left.span.kind === "run" && right.span.kind !== "run") return -1;
    if (right.span.kind === "run" && left.span.kind !== "run") return 1;
    if (left.span.startedAt !== right.span.startedAt) {
      return left.span.startedAt - right.span.startedAt;
    }
    return left.span.seq - right.span.seq;
  });
  return roots;
}

function createsCycle(
  nodes: Map<string, TraceTreeNode>,
  childId: string,
  parentId: string,
): boolean {
  let current: string | null = parentId;
  const seen = new Set<string>();
  while (current !== null) {
    if (current === childId) return true;
    if (seen.has(current)) return true;
    seen.add(current);
    const node = nodes.get(current);
    current = node?.span.parentId ?? null;
  }
  return false;
}

export interface FlatTraceNode {
  node: TraceTreeNode;
  depth: number;
}

export function flattenTraceTree(
  roots: TraceTreeNode[],
  expanded: ReadonlySet<string>,
): FlatTraceNode[] {
  const flat: FlatTraceNode[] = [];
  const seen = new Set<string>();
  const walk = (node: TraceTreeNode, depth: number): void => {
    if (seen.has(node.span.id)) return;
    seen.add(node.span.id);
    flat.push({ node, depth });
    if (!expanded.has(node.span.id)) return;
    for (const child of node.children) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  return flat;
}

export function collectDefaultExpandedIds(roots: TraceTreeNode[]): string[] {
  const ids = new Set<string>();
  for (const root of roots) {
    if (root.children.length > 0) ids.add(root.span.id);
    for (const child of root.children) {
      if (child.children.length > 0) ids.add(child.span.id);
    }
  }
  return [...ids];
}

export function collectExpandableIds(roots: TraceTreeNode[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const walk = (node: TraceTreeNode): void => {
    if (seen.has(node.span.id)) return;
    seen.add(node.span.id);
    if (node.children.length > 0) ids.push(node.span.id);
    for (const child of node.children) walk(child);
  };
  for (const root of roots) walk(root);
  return ids;
}

export function isActiveRunStatus(status: RunStatus | string): boolean {
  return status === "queued" || status === "running" || status === "waiting_permission";
}

export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value < 1) return "<1ms";
  if (value < 1000) return `${Math.round(value)}ms`;
  const seconds = value / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(2) : seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = Math.round(seconds % 60);
  return `${minutes}m ${remaining}s`;
}

export function formatSpanTokens(attributes: Record<string, unknown>): string | null {
  const tokens = attributes.tokens;
  if (tokens === null || typeof tokens !== "object" || Array.isArray(tokens)) return null;
  const record = tokens as Record<string, unknown>;
  const input = numberValue(record.input);
  const output = numberValue(record.output);
  if (input === 0 && output === 0) return null;
  return `${input} in / ${output} out`;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
