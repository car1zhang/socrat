import type { ChatTree, ChatTurn } from "@socrat/shared";

/** Root → head walk of the active path (pluto BuildMessages shape). */
export function activePath(chat: ChatTree): ChatTurn[] {
  const byId = new Map(chat.turns.map((t) => [t.id, t]));
  const path: ChatTurn[] = [];
  let cur = chat.activeId ? byId.get(chat.activeId) : undefined;
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    path.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return path.reverse();
}

/**
 * For each turn id on the active path, the number of child branches that
 * diverge from it (children not on the path). Only ids with a nonzero
 * count are present.
 */
export function inactiveBranchCounts(
  chat: ChatTree,
  path: ChatTurn[],
): Map<string, number> {
  const children = new Map<string, string[]>();
  for (const t of chat.turns) {
    if (!t.parentId) continue;
    const arr = children.get(t.parentId) ?? [];
    arr.push(t.id);
    children.set(t.parentId, arr);
  }
  const onPath = new Set(path.map((t) => t.id));
  const counts = new Map<string, number>();
  for (const t of path) {
    const kids = children.get(t.id) ?? [];
    const inactive = kids.filter((id) => !onPath.has(id)).length;
    if (inactive > 0) counts.set(t.id, inactive);
  }
  return counts;
}
