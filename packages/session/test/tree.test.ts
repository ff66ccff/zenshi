import { describe, expect, it } from "vitest";
import {
  SessionEntryNotFoundError,
  SessionError,
  SessionTree,
  createSessionHeader,
} from "../src/index.js";

describe("SessionTree branching, forkAt, labels, and tree queries", () => {
  function makeTree(): SessionTree {
    return new SessionTree({
      header: createSessionHeader({
        cwd: "D:\\Workspace",
        sessionId: "ses_tree_test",
      }),
    });
  }

  it("does not reread the shared history or reformat its preview as more tips are added", () => {
    const tree = makeTree();
    const shared = tree.prepareEntry({
      kind: "message",
      role: "user",
      content: [{ type: "text", text: "  Shared\n prompt " }],
    });
    // Count work on a real entry without making the test depend on wall-clock timing.
    let parentReads = 0;
    let contentReads = 0;
    const observed = new Proxy(shared, {
      get(target, key, receiver) {
        if (key === "parentId") parentReads += 1;
        if (key === "content") contentReads += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    tree.commitPreparedEntry(observed);
    for (let i = 0; i < 64; i++) {
      tree.append({ kind: "model_change", model: "local" });
    }
    const fork = tree.getLeafId();
    function measure(tips: number) {
      parentReads = 0;
      contentReads = 0;
      const branches = tree.listBranches();
      expect(branches).toHaveLength(tips);
      expect(branches.every((b) => b.depth === 66 && b.messageCount === 1)).toBe(true);
      expect(branches.every((b) => b.preview === "Shared prompt")).toBe(true);
      return { parentReads, contentReads };
    }

    tree.append({ kind: "model_change", model: "local", parentId: fork });
    const single = measure(1);
    for (let i = 1; i < 128; i++) {
      tree.append({ kind: "model_change", model: "local", parentId: fork });
    }
    expect(measure(128)).toEqual(single);
  });

  it("keeps labels local to unbranched metadata tails and lists interleaved tips in append order", () => {
    const tree = makeTree();
    const message = tree.append({
      kind: "message",
      role: "user",
      content: [{ type: "text", text: "First" }],
    });
    const bookmark = tree.append({ kind: "branch_label", targetId: message.id, label: "start" });
    const left = tree.append({ kind: "model_change", model: "left" });
    const beforeFork = tree.listBranches();
    expect(beforeFork[0]?.label).toBe("start");

    const other = tree.append({ kind: "model_change", model: "other", parentId: null });
    const right = tree.append({ kind: "model_change", model: "right", parentId: bookmark.id });
    const labeled = tree.append({ kind: "branch_label", targetId: right.id, label: "right tip" });
    tree.forkAt(left.id);
    const branches = tree.listBranches();
    expect(branches.map((b) => b.leafId)).toEqual([left.id, other.id, labeled.id]);
    expect(branches).toMatchObject([
      { label: null, preview: "First", depth: 3, messageCount: 1, isActive: true },
      { label: null, preview: "", depth: 1, messageCount: 0, isActive: false },
      { label: "right tip", preview: "First", depth: 4, messageCount: 1, isActive: false },
    ]);
    expect(branches[2]?.tipEntry).toBe(labeled);
    expect(beforeFork[0]?.label).toBe("start");
  });

  it("preserves sibling branches completely intact across multi-level forkAt operations", () => {
    const tree = makeTree();

    const u1 = tree.append({
      kind: "message",
      role: "user",
      content: [{ type: "text", text: "Design the storage engine" }],
    });
    const a1 = tree.append({
      kind: "message",
      role: "assistant",
      content: [{ type: "text", text: "Let's evaluate options A and B." }],
    });

    // Branch A: SQLite approach
    const u2a = tree.append({
      kind: "message",
      role: "user",
      content: [{ type: "text", text: "Try SQLite first" }],
    });
    const a2a = tree.append({
      kind: "message",
      role: "assistant",
      content: [{ type: "text", text: "SQLite prototype complete." }],
    });

    // Fork back to a1 without modifying or deleting Branch A.
    expect(tree.forkAt(a1.id)).toBe(a1.id);
    expect(tree.getLeafId()).toBe(a1.id);

    // Branch B: Append-only JSONL approach
    const u2b = tree.append({
      kind: "message",
      role: "user",
      content: [{ type: "text", text: "Actually try append-only JSONL" }],
    });
    const a2b = tree.append({
      kind: "message",
      role: "assistant",
      content: [{ type: "text", text: "JSONL prototype complete." }],
    });

    // Nested fork inside Branch B off u2b
    tree.forkAt(u2b.id);
    const a2bAlt = tree.append({
      kind: "message",
      role: "assistant",
      content: [{ type: "text", text: "JSONL with crash-safe tail quarantine." }],
    });

    // All three leaf branches remain intact and independently walkable.
    expect(tree.getBranch(a2a.id).map((e) => e.id)).toEqual([u1.id, a1.id, u2a.id, a2a.id]);
    expect(tree.getBranch(a2b.id).map((e) => e.id)).toEqual([u1.id, a1.id, u2b.id, a2b.id]);
    expect(tree.getBranch(a2bAlt.id).map((e) => e.id)).toEqual([u1.id, a1.id, u2b.id, a2bAlt.id]);

    // Active leaf is a2bAlt.
    expect(tree.getLeafId()).toBe(a2bAlt.id);
    expect(tree.findCommonAncestor(a2a.id, a2b.id)).toBe(a1.id);
    expect(tree.findCommonAncestor(a2b.id, a2bAlt.id)).toBe(u2b.id);

    const branches = tree.listBranches();
    expect(branches).toHaveLength(3);
    expect(branches.map((b) => ({ leafId: b.leafId, depth: b.depth, active: b.isActive }))).toEqual([
      { leafId: a2a.id, depth: 4, active: false },
      { leafId: a2b.id, depth: 4, active: false },
      { leafId: a2bAlt.id, depth: 4, active: true },
    ]);

    const roots = tree.getTree();
    expect(roots).toHaveLength(1);
    const rootNode = roots[0]!;
    expect(rootNode.entry.id).toBe(u1.id);
    expect(rootNode.isActiveBranch).toBe(true);
    expect(rootNode.isActiveLeaf).toBe(false);

    const a1Node = rootNode.children[0]!;
    expect(a1Node.children).toHaveLength(2);
    expect(a1Node.children[0]!.isActiveBranch).toBe(false); // Branch A
    expect(a1Node.children[1]!.isActiveBranch).toBe(true); // Branch B
    expect(a1Node.children[1]!.children).toHaveLength(2);
    expect(a1Node.children[1]!.children[0]!.isActiveLeaf).toBe(false);
    expect(a1Node.children[1]!.children[1]!.isActiveLeaf).toBe(true);
  });

  it("supports forking to root (null) to create an independent sibling root branch", () => {
    const tree = makeTree();
    const r1 = tree.append({
      kind: "message",
      role: "user",
      content: [{ type: "text", text: "Root 1" }],
    });

    expect(tree.forkAt(null)).toBeNull();
    expect(tree.getBranch()).toEqual([]);

    const r2 = tree.append({
      kind: "message",
      role: "user",
      content: [{ type: "text", text: "Root 2" }],
    });

    expect(r2.parentId).toBeNull();
    expect(tree.findCommonAncestor(r1.id, r2.id)).toBeNull();
    expect(tree.getTree()).toHaveLength(2);
    expect(tree.listBranches().map((b) => b.leafId)).toEqual([r1.id, r2.id]);
  });

  it("tracks branch labels without creating spurious branches and supports renaming/clearing", () => {
    const tree = makeTree();
    const u1 = tree.append({
      kind: "message",
      role: "user",
      content: [{ type: "text", text: "Initial task" }],
    });
    const a1 = tree.append({
      kind: "message",
      role: "assistant",
      content: [{ type: "text", text: "Baseline done" }],
    });

    // Label the active leaf a1 -> stays a single branch whose label resolves to "baseline".
    tree.append({ kind: "branch_label", targetId: a1.id, label: "baseline" });
    expect(tree.getLabel(a1.id)).toBe("baseline");
    expect(tree.resolveLabel("baseline")).toBe(a1.id);

    let branches = tree.listBranches();
    expect(branches).toHaveLength(1);
    expect(branches[0]?.label).toBe("baseline");
    expect(branches[0]?.messageCount).toBe(2);
    expect(branches[0]?.preview).toBe("Baseline done");

    // Rename label on a1, then clear it.
    tree.append({ kind: "branch_label", targetId: a1.id, label: "baseline-v2" });
    expect(tree.getLabel(a1.id)).toBe("baseline-v2");
    expect(tree.listBranches()[0]?.label).toBe("baseline-v2");

    tree.append({ kind: "branch_label", targetId: a1.id, label: null });
    expect(tree.getLabel(a1.id)).toBeNull();
    expect(tree.listBranches()[0]?.label).toBeNull();

    // Labeling an interior node (u1) does not leak onto new child message branches.
    tree.append({ kind: "branch_label", targetId: u1.id, label: "root-prompt" });
    tree.forkAt(u1.id);
    const alt = tree.append({
      kind: "message",
      role: "assistant",
      content: [{ type: "text", text: "Alternative path" }],
    });

    branches = tree.listBranches();
    const altBranch = branches.find((b) => b.leafId === alt.id);
    expect(altBranch?.label).toBeNull();
    expect(tree.getLabel(u1.id)).toBe("root-prompt");
    expect(tree.getAllLabels().get(u1.id)).toBe("root-prompt");
  });

  it("throws typed errors on missing entries, duplicate IDs, and invalid parent links", () => {
    const tree = makeTree();
    const u1 = tree.append({
      kind: "message",
      role: "user",
      content: [{ type: "text", text: "hello" }],
    });

    expect(() => tree.forkAt("nonexistent")).toThrow(SessionEntryNotFoundError);
    expect(() => tree.getBranch("nonexistent")).toThrow(SessionEntryNotFoundError);
    expect(() =>
      tree.append({
        id: u1.id,
        kind: "message",
        role: "assistant",
        content: [{ type: "text", text: "duplicate id" }],
      }),
    ).toThrow(SessionError);
    expect(() =>
      tree.append({
        id: "self_cycle",
        parentId: "self_cycle",
        kind: "message",
        role: "assistant",
        content: [{ type: "text", text: "cycle" }],
      }),
    ).toThrow(SessionError);
    expect(() =>
      tree.append({
        kind: "branch_label",
        targetId: "does_not_exist",
        label: "bad",
      }),
    ).toThrow(SessionEntryNotFoundError);
  });
});
