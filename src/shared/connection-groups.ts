import { ConnectionOptions } from "../interfaces";

export interface ConnectionGroupNode {
  /** Display segment for this tree folder (or host / "(embedded)" when ungrouped). */
  label: string;
  /** Slash-joined path from the root group down to this node. */
  fullPath: string;
  /** True when created from an explicit `conn.group` rather than default host grouping. */
  isExplicitGroup: boolean;
  /** Nested child group folders, in insertion order. */
  subgroups: ConnectionGroupNode[];
  /** Connections attached directly at this folder level. */
  connections: ConnectionOptions[];
}

/**
 * Splits an explicit group string on `/`, trimming whitespace and discarding empty segments
 * (`"Clients / Acme / Prod"` -> `["Clients", "Acme", "Prod"]`). Returns `[]` when unset or blank.
 */
export function parseGroupPath(group: string | undefined): string[] {
  if (!group) {
    return [];
  }
  return group
    .split("/")
    .map(segment => segment.trim())
    .filter(segment => segment.length > 0);
}

/** Recursively collects every connection inside `node` and all of its descendant subgroups. */
export function collectGroupConnections(node: ConnectionGroupNode): ConnectionOptions[] {
  const all: ConnectionOptions[] = [...node.connections];
  for (const sub of node.subgroups) {
    all.push(...collectGroupConnections(sub));
  }
  return all;
}

/**
 * Organizes saved + workspace connections into a hierarchy of folders:
 * - Explicit `conn.group` values use `/` for nested folders (e.g. `"Clients/Acme/Production"`),
 *   with single-level names (`"Production"`) staying backward-compatible one-level roots.
 * - Ungrouped connections fall back to a flat root bucket by `conn.host` (or `"(embedded)"`),
 *   never splitting host strings on `/`.
 */
export function buildConnectionGroupTree(
  connections: { [key: string]: ConnectionOptions }
): ConnectionGroupNode[] {
  const roots: ConnectionGroupNode[] = [];
  const explicitRoots = new Map<string, ConnectionGroupNode>();
  const hostRoots = new Map<string, ConnectionGroupNode>();

  for (const id of Object.keys(connections)) {
    const conn = connections[id];
    conn.id = id;
    const segments = parseGroupPath(conn.group);

    if (segments.length === 0) {
      const hostKey = conn.embedded ? "(embedded)" : conn.host;
      let hostNode = hostRoots.get(hostKey);
      if (!hostNode) {
        hostNode = {
          label: hostKey,
          fullPath: hostKey,
          isExplicitGroup: false,
          subgroups: [],
          connections: [],
        };
        hostRoots.set(hostKey, hostNode);
        roots.push(hostNode);
      }
      hostNode.connections.push(conn);
      continue;
    }

    let rootNode = explicitRoots.get(segments[0]);
    if (!rootNode) {
      rootNode = {
        label: segments[0],
        fullPath: segments[0],
        isExplicitGroup: true,
        subgroups: [],
        connections: [],
      };
      explicitRoots.set(segments[0], rootNode);
      roots.push(rootNode);
    }

    let current: ConnectionGroupNode = rootNode;
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i];
      let next: ConnectionGroupNode | undefined = current.subgroups.find(s => s.label === seg);
      if (!next) {
        next = {
          label: seg,
          fullPath: `${current.fullPath}/${seg}`,
          isExplicitGroup: true,
          subgroups: [],
          connections: [],
        };
        current.subgroups.push(next);
      }
      current = next;
    }

    current.connections.push(conn);
  }

  return roots;
}
