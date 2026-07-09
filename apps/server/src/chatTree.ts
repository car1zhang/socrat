import { randomUUID } from "node:crypto";
import type { ChatTree, ChatTurn } from "@socrat/shared";

/**
 * Pure ChatTree helpers, ported from pluto's tree.go: flat turns with
 * parentId links, an active head, and path-from-root replay. Branching =
 * adding a child to a non-head turn; reverting = moving the head back.
 * Nothing is ever deleted — abandoned continuations stay as inactive
 * branches.
 */

export function newTurnId(): string {
  return randomUUID().slice(0, 8);
}

export function turnById(tree: ChatTree, id: string): ChatTurn | undefined {
  return tree.turns.find((t) => t.id === id);
}

export function children(tree: ChatTree, parentId: string | null): ChatTurn[] {
  return tree.turns
    .filter((t) => t.parentId === parentId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Root-first list of turn ids ending at `headId`. */
export function pathFromRoot(tree: ChatTree, headId: string): string[] {
  const path: string[] = [];
  let cur: string | null = headId;
  const guard = new Set<string>();
  while (cur !== null && !guard.has(cur)) {
    guard.add(cur);
    path.push(cur);
    cur = turnById(tree, cur)?.parentId ?? null;
  }
  return path.reverse();
}

/** The turns on the active path, root-first. Empty if no active head. */
export function activePath(tree: ChatTree): ChatTurn[] {
  if (tree.activeId === null) return [];
  return pathFromRoot(tree, tree.activeId)
    .map((id) => turnById(tree, id))
    .filter((t): t is ChatTurn => t !== undefined);
}

/**
 * Append a turn as a child of `parentId` (null = new root) and move the
 * active head to it. Returns the new tree and the created turn.
 */
export function appendTurn(
  tree: ChatTree,
  parentId: string | null,
  turn: Omit<ChatTurn, "id" | "parentId" | "createdAt">,
): { tree: ChatTree; turn: ChatTurn } {
  if (parentId !== null && !turnById(tree, parentId)) {
    throw new Error(`parent turn ${parentId} not found`);
  }
  // 8-hex ids can collide within a tree; regenerate rather than corrupt.
  let id = newTurnId();
  while (turnById(tree, id)) id = newTurnId();
  const created: ChatTurn = {
    ...turn,
    id,
    parentId,
    createdAt: new Date().toISOString(),
  };
  return {
    tree: { ...tree, turns: [...tree.turns, created], activeId: created.id },
    turn: created,
  };
}

/**
 * Move the active head to an existing turn. The continuation beyond it is
 * preserved as an inactive branch. Branch-from-message is the same head move
 * — the next appended turn forks a new child there.
 */
export function revertTo(tree: ChatTree, turnId: string): ChatTree {
  if (!turnById(tree, turnId)) throw new Error(`turn ${turnId} not found`);
  return { ...tree, activeId: turnId };
}

/** Count of leaf heads not on the active path (inactive branches). */
export function inactiveBranchCount(tree: ChatTree): number {
  const active = new Set(
    tree.activeId ? pathFromRoot(tree, tree.activeId) : [],
  );
  const hasChildren = new Set(
    tree.turns.map((t) => t.parentId).filter((p): p is string => p !== null),
  );
  return tree.turns.filter((t) => !hasChildren.has(t.id) && !active.has(t.id))
    .length;
}

/**
 * All turns NOT on the active path, grouped by the branch point they hang
 * off. Used by the Summarizer to describe tangents.
 */
export function inactiveTurns(tree: ChatTree): ChatTurn[] {
  const active = new Set(
    tree.activeId ? pathFromRoot(tree, tree.activeId) : [],
  );
  return tree.turns.filter((t) => !active.has(t.id));
}
