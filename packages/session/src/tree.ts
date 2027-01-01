import {
  type BranchLabelEntry,
  type CompactionEntry,
  type CustomEntry,
  type MessageEntry,
  type ModelChangeEntry,
  type NewBranchLabelEntry,
  type NewCompactionEntry,
  type NewCustomEntry,
  type NewMessageEntry,
  type NewModelChangeEntry,
  type NewSessionEntry,
  type SessionEntry,
  type SessionHeader,
  SessionEntryNotFoundError,
  SessionError,
  SessionSchemaError,
  generateEntryId,
  validateSessionEntry,
  validateSessionHeader,
} from "./schema.js";

/**
 * Summary descriptor for a leaf branch in the session tree (for CLI `/tree` and UI branch explorers).
 */
export interface BranchInfo {
  /** Leaf entry ID at the tip of this branch. */
  readonly leafId: string;
  /** The leaf entry itself. */
  readonly tipEntry: SessionEntry;
  /** Most recent non-empty bookmark label attached to the tip or nearest labeled ancestor on this branch tip. */
  readonly label: string | null;
  /** Total entries from root to this leaf (inclusive). */
  readonly depth: number;
  /** Number of `message` entries along this branch. */
  readonly messageCount: number;
  /** Whether this branch corresponds to the currently active leaf pointer. */
  readonly isActive: boolean;
  /** Timestamp (epoch ms) of the tip entry. */
  readonly updatedAt: number;
  /** Compact human-readable preview snippet from the latest message on this branch. */
  readonly preview: string;
}

/**
 * Recursive tree node returned by `SessionTree.getTree()`.
 */
export interface SessionTreeNode {
  readonly entry: SessionEntry;
  readonly depth: number;
  readonly label: string | null;
  readonly isActiveBranch: boolean;
  readonly isActiveLeaf: boolean;
  readonly children: readonly SessionTreeNode[];
}

/**
 * Options for initializing a `SessionTree`.
 */
export interface SessionTreeInit {
  readonly header: SessionHeader;
  readonly entries?: readonly SessionEntry[];
  readonly activeLeafId?: string | null;
}

const PREVIEW_MAX_CHARS = 80;

/**
 * Pure in-memory append-only branchable session tree.
 *
 * All tree nodes are immutable once appended. Calling `forkAt(entryId)` moves
 * the active leaf pointer to any historical node without mutating or deleting
 * sibling branches; subsequent appends create a new child branch off that node.
 */
export class SessionTree {
  readonly #header: SessionHeader;
  readonly #orderedEntries: SessionEntry[] = [];
  readonly #byId = new Map<string, SessionEntry>();
  readonly #childrenByParent = new Map<string | null, SessionEntry[]>();
  readonly #labelsByTarget = new Map<string, string>();
  #leafId: string | null = null;

  constructor(init: SessionTreeInit) {
    this.#header = validateSessionHeader(init.header);
    this.#childrenByParent.set(null, []);

    if (init.entries !== undefined) {
      for (const rawEntry of init.entries) {
        this.#insertValidatedEntry(validateSessionEntry(rawEntry));
      }
    }

    if (init.activeLeafId !== undefined) {
      if (init.activeLeafId !== null && !this.#byId.has(init.activeLeafId)) {
        throw new SessionEntryNotFoundError(init.activeLeafId);
      }
      this.#leafId = init.activeLeafId;
    }
  }

  /**
   * Returns the immutable session header.
   */
  getHeader(): SessionHeader {
    return this.#header;
  }

  /**
   * Returns the total number of tree entries across all branches.
   */
  get size(): number {
    return this.#orderedEntries.length;
  }

  /**
   * Returns the currently active leaf entry ID, or `null` if the tree is empty
   * or forked to root (`null`).
   */
  getLeafId(): string | null {
    return this.#leafId;
  }

  /**
   * Looks up any entry by ID across all branches.
   */
  getEntry(entryId: string): SessionEntry | undefined {
    return this.#byId.get(entryId);
  }

  /**
   * Checks whether an entry ID exists in the tree.
   */
  hasEntry(entryId: string): boolean {
    return this.#byId.has(entryId);
  }

  /**
   * Returns all entries in append order across all branches.
   */
  getEntries(): readonly SessionEntry[] {
    return this.#orderedEntries.slice();
  }

  /**
   * Returns direct child entries of `parentId` (pass `null` for root entries).
   */
  getChildren(parentId: string | null): readonly SessionEntry[] {
    const children = this.#childrenByParent.get(parentId);
    return children !== undefined ? children.slice() : [];
  }

  /**
   * Returns the latest non-empty bookmark label attached to `entryId`, if any.
   */
  getLabel(entryId: string): string | null {
    return this.#labelsByTarget.get(entryId) ?? null;
  }

  /**
   * Returns a read-only map of all currently active `entryId -> label` bookmarks.
   */
  getAllLabels(): ReadonlyMap<string, string> {
    return new Map(this.#labelsByTarget);
  }

  /**
   * Finds the most recently labeled entry ID matching `label`, or `null` if none.
   */
  resolveLabel(label: string): string | null {
    let matchedId: string | null = null;
    for (const [entryId, currentLabel] of this.#labelsByTarget.entries()) {
      if (currentLabel === label) {
        matchedId = entryId;
      }
    }
    return matchedId;
  }

  /**
   * Moves the active leaf pointer to any existing historical entry ID without
   * overwriting or deleting sibling branches. Pass `null` to start a new root branch.
   */
  forkAt(entryId: string | null): string | null {
    if (entryId !== null && !this.#byId.has(entryId)) {
      throw new SessionEntryNotFoundError(entryId);
    }
    this.#leafId = entryId;
    return this.#leafId;
  }

  /**
   * Appends a new entry onto the active leaf (or an explicit `input.parentId`),
   * advancing the active leaf pointer to the newly appended entry.
   */
  append(input: NewMessageEntry): MessageEntry;
  append(input: NewCompactionEntry): CompactionEntry;
  append(input: NewBranchLabelEntry): BranchLabelEntry;
  append(input: NewModelChangeEntry): ModelChangeEntry;
  append(input: NewCustomEntry): CustomEntry;
  append(input: NewSessionEntry): SessionEntry;
  append(input: NewSessionEntry): SessionEntry {
    const resolved = this.prepareEntry(input);
    this.#insertValidatedEntry(resolved);
    return resolved;
  }

  /**
   * Resolves and validates a `NewSessionEntry` against the current tree state
   * without mutating the tree (used by `SessionStore` to persist before committing).
   */
  prepareEntry(input: NewSessionEntry): SessionEntry {
    const id = input.id ?? generateEntryId();
    const parentId = input.parentId !== undefined ? input.parentId : this.#leafId;
    const timestamp = input.timestamp ?? Date.now();

    if (this.#byId.has(id)) {
      throw new SessionError(
        "DUPLICATE_ENTRY_ID",
        `Duplicate session entry ID: ${id}`,
      );
    }
    if (parentId !== null && !this.#byId.has(parentId)) {
      throw new SessionEntryNotFoundError(parentId);
    }
    if (parentId === id) {
      throw new SessionError(
        "CYCLE_DETECTED",
        `Session entry ${id} cannot reference itself as parentId.`,
      );
    }

    const candidate = {
      ...input,
      id,
      parentId,
      timestamp,
    };

    const validated = validateSessionEntry(candidate);
    if (validated.kind === "branch_label" && !this.#byId.has(validated.targetId)) {
      throw new SessionEntryNotFoundError(validated.targetId);
    }
    return validated;
  }

  /**
   * Commits an already-validated entry (produced by `prepareEntry`) into the tree.
   */
  commitPreparedEntry(entry: SessionEntry): SessionEntry {
    this.#insertValidatedEntry(entry);
    return entry;
  }

  /**
   * Deterministically walks from the root entry to `leafId` (defaults to the active leaf).
   * Returns entries ordered oldest (root) to newest (leaf).
   */
  getBranch(leafId: string | null | undefined = this.#leafId): SessionEntry[] {
    if (leafId === null || leafId === undefined) {
      return [];
    }
    const start = this.#byId.get(leafId);
    if (start === undefined) {
      throw new SessionEntryNotFoundError(leafId);
    }

    const reversed: SessionEntry[] = [];
    const visited = new Set<string>();
    let cursor: SessionEntry | undefined = start;

    while (cursor !== undefined) {
      if (visited.has(cursor.id)) {
        throw new SessionError(
          "CYCLE_DETECTED",
          `Cycle detected in session tree at entry ${cursor.id}.`,
        );
      }
      visited.add(cursor.id);
      reversed.push(cursor);
      if (cursor.parentId === null) {
        break;
      }
      cursor = this.#byId.get(cursor.parentId);
      if (cursor === undefined) {
        throw new SessionError(
          "BROKEN_PARENT_LINK",
          `Missing parent entry ${reversed[reversed.length - 1]?.parentId ?? "unknown"} in session tree.`,
        );
      }
    }

    reversed.reverse();
    return reversed;
  }

  /**
   * Finds the lowest common ancestor entry ID of two entries, or `null` if they belong
   * to disjoint root subtrees.
   */
  findCommonAncestor(entryIdA: string, entryIdB: string): string | null {
    const branchA = this.getBranch(entryIdA);
    const branchB = this.getBranch(entryIdB);
    let lca: string | null = null;
    const minLen = Math.min(branchA.length, branchB.length);
    for (let i = 0; i < minLen; i += 1) {
      const a = branchA[i];
      const b = branchB[i];
      if (a !== undefined && b !== undefined && a.id === b.id) {
        lca = a.id;
      } else {
        break;
      }
    }
    return lca;
  }

  /**
   * Lists all leaf branches in the tree (every entry with zero children),
   * ordered deterministically by append order of the leaf tip.
   */
  listBranches(): BranchInfo[] {
    const branches: BranchInfo[] = [];

    for (const entry of this.#orderedEntries) {
      const children = this.#childrenByParent.get(entry.id);
      if (children !== undefined && children.length > 0) {
        continue;
      }

      const path = this.getBranch(entry.id);
      let messageCount = 0;
      let latestMessage: MessageEntry | undefined;
      for (const node of path) {
        if (node.kind === "message") {
          messageCount += 1;
          latestMessage = node;
        }
      }

      let label = this.#labelsByTarget.get(entry.id) ?? null;
      if (label === null && entry.kind !== "message") {
        // If trailing non-message metadata (e.g. branch_label / model_change) sits directly on
        // the branch tip without further messages, resolve the label attached to the tip message.
        for (let i = path.length - 2; i >= 0; i -= 1) {
          const ancestor = path[i];
          if (ancestor === undefined) {
            break;
          }
          const ancestorChildren = this.#childrenByParent.get(ancestor.id);
          if (ancestorChildren !== undefined && ancestorChildren.length > 1) {
            break;
          }
          const ancestorLabel = this.#labelsByTarget.get(ancestor.id);
          if (ancestorLabel !== undefined) {
            label = ancestorLabel;
            break;
          }
          if (ancestor.kind === "message") {
            break;
          }
        }
      }

      branches.push({
        leafId: entry.id,
        tipEntry: entry,
        label,
        depth: path.length,
        messageCount,
        isActive: this.#leafId === entry.id,
        updatedAt: entry.timestamp,
        preview: latestMessage !== undefined ? buildMessagePreview(latestMessage) : "",
      });
    }

    return branches;
  }

  /**
   * Returns a nested tree representation from all root entries down to every leaf,
   * annotated with labels and active-branch flags for CLI `/tree` and UI explorers.
   */
  getTree(): SessionTreeNode[] {
    const activePathIds = new Set<string>();
    if (this.#leafId !== null) {
      for (const entry of this.getBranch(this.#leafId)) {
        activePathIds.add(entry.id);
      }
    }

    // Fill each sibling list in append order without recursing down long sessions.
    const roots: SessionTreeNode[] = [];
    const pending = [{ entries: this.#childrenByParent.get(null) ?? [], depth: 0, nodes: roots }];
    while (pending.length > 0) {
      const { entries, depth, nodes } = pending.pop()!;
      for (const entry of entries) {
        const children: SessionTreeNode[] = [];
        nodes.push({
          entry,
          depth,
          label: this.#labelsByTarget.get(entry.id) ?? null,
          isActiveBranch: activePathIds.has(entry.id),
          isActiveLeaf: this.#leafId === entry.id,
          children,
        });
        const childEntries = this.#childrenByParent.get(entry.id);
        if (childEntries !== undefined && childEntries.length > 0) {
          pending.push({ entries: childEntries, depth: depth + 1, nodes: children });
        }
      }
    }
    return roots;
  }

  #insertValidatedEntry(entry: SessionEntry): void {
    if (this.#byId.has(entry.id)) {
      throw new SessionError(
        "DUPLICATE_ENTRY_ID",
        `Duplicate session entry ID: ${entry.id}`,
      );
    }
    if (entry.parentId !== null && !this.#byId.has(entry.parentId)) {
      throw new SessionSchemaError(
        `Entry ${entry.id} references missing parentId: ${entry.parentId}`,
      );
    }
    if (entry.parentId === entry.id) {
      throw new SessionError(
        "CYCLE_DETECTED",
        `Session entry ${entry.id} cannot reference itself as parentId.`,
      );
    }

    this.#orderedEntries.push(entry);
    this.#byId.set(entry.id, entry);

    let siblings = this.#childrenByParent.get(entry.parentId);
    if (siblings === undefined) {
      siblings = [];
      this.#childrenByParent.set(entry.parentId, siblings);
    }
    siblings.push(entry);

    if (!this.#childrenByParent.has(entry.id)) {
      this.#childrenByParent.set(entry.id, []);
    }

    if (entry.kind === "branch_label") {
      if (entry.label === null || entry.label.trim().length === 0) {
        this.#labelsByTarget.delete(entry.targetId);
      } else {
        this.#labelsByTarget.set(entry.targetId, entry.label);
      }
    }

    this.#leafId = entry.id;
  }
}

function buildMessagePreview(message: MessageEntry): string {
  const chunks: string[] = [];
  for (const part of message.content) {
    if (part.type === "text" && part.text.trim().length > 0) {
      chunks.push(part.text.trim());
    } else if (part.type === "tool_call") {
      chunks.push(`[tool:${part.name}]`);
    } else if (part.type === "tool_result") {
      chunks.push(`[result:${part.toolName ?? part.toolCallId}]`);
    }
  }
  if (chunks.length === 0 && message.toolCalls !== undefined && message.toolCalls.length > 0) {
    const names = message.toolCalls.map((tc) => tc.name).join(",");
    chunks.push(`[tool:${names}]`);
  }

  const singleLine = chunks.join(" ").replace(/\s+/g, " ").trim();
  if (singleLine.length <= PREVIEW_MAX_CHARS) {
    return singleLine;
  }
  return `${singleLine.slice(0, PREVIEW_MAX_CHARS - 1)}…`;
}
