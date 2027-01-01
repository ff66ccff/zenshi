import fsp from "node:fs/promises";
import path from "node:path";
import { atomicWriteUtf8, withPathQueue } from "./fs-utils.js";

export type MemberState = "working" | "waiting" | "stopped" | "killed";

export type WorkspaceMode = "inherit" | "share" | "branch";

export const SWARM_REASONING_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export type SwarmReasoningEffort = (typeof SWARM_REASONING_EFFORTS)[number];

export function isSwarmReasoningEffort(value: unknown): value is SwarmReasoningEffort {
  return SWARM_REASONING_EFFORTS.some((effort) => effort === value);
}

export interface SwarmMemberRecord {
  readonly name: string;
  readonly role?: string;
  readonly state: MemberState;
  readonly workspaceMode: WorkspaceMode;
  readonly workspacePath: string;
  readonly branchName?: string;
  readonly model?: string;
  /** Explicit launch override. Omit to let the executor inherit its defaults. */
  readonly reasoningEffort?: SwarmReasoningEffort;
  readonly group?: string;
  readonly brief?: string;
  readonly addedBy?: string;
  readonly forkedFrom?: string;
  readonly channels?: readonly string[];
  readonly lastReadSeq: number;
  readonly lastPostSeq: number;
  readonly waitSince?: number;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly killedAt?: string;
}

export interface SwarmChannelRecord {
  readonly name: string;
  readonly topic?: string;
  readonly createdBy: string;
  readonly archived: boolean;
  readonly subscribers: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SwarmMembersFile {
  readonly schemaVersion: 1;
  readonly title: string;
  readonly sessionId?: string;
  readonly updatedAt: string;
  readonly members: Readonly<Record<string, SwarmMemberRecord>>;
  readonly channels?: Readonly<Record<string, SwarmChannelRecord>>;
}

export interface UpsertMemberInput {
  readonly name: string;
  readonly role?: string;
  readonly state?: MemberState;
  readonly workspaceMode: WorkspaceMode;
  readonly workspacePath: string;
  readonly branchName?: string;
  readonly model?: string;
  readonly reasoningEffort?: SwarmReasoningEffort;
  readonly group?: string;
  readonly brief?: string;
  readonly addedBy?: string;
  readonly forkedFrom?: string;
  readonly channels?: readonly string[];
  readonly lastReadSeq?: number;
  readonly lastPostSeq?: number;
  readonly waitSince?: number;
}

export interface UpdateMemberStateOptions {
  readonly waitSince?: number | null;
  readonly model?: string;
  readonly workspacePath?: string;
  readonly branchName?: string;
  readonly channels?: readonly string[];
}

const WORKER_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{0,23}$/;

/**
 * Validate a worker roster name: lowercase, starting with a letter or digit,
 * up to 24 chars of `[a-z0-9_-]`, and never a reserved name (`all`,
 * `coordinator`, or `coordinator-*`).
 */
export function validateWorkerName(name: string): void {
  if (!WORKER_NAME_REGEX.test(name)) {
    throw new Error(
      `Invalid worker name "${name}": must match /^[a-z0-9][a-z0-9_-]{0,23}$/.`,
    );
  }
  if (name === "all" || name === "coordinator" || name.startsWith("coordinator-")) {
    throw new Error(`Worker name "${name}" is reserved.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMemberState(value: unknown): value is MemberState {
  return (
    value === "working" ||
    value === "waiting" ||
    value === "stopped" ||
    value === "killed"
  );
}

function isWorkspaceMode(value: unknown): value is WorkspaceMode {
  return value === "inherit" || value === "share" || value === "branch";
}

function parseMemberRecord(raw: unknown): SwarmMemberRecord | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.name !== "string" ||
    !isMemberState(raw.state) ||
    !isWorkspaceMode(raw.workspaceMode) ||
    typeof raw.workspacePath !== "string" ||
    typeof raw.lastReadSeq !== "number" ||
    typeof raw.lastPostSeq !== "number" ||
    typeof raw.startedAt !== "string" ||
    typeof raw.updatedAt !== "string"
  ) {
    return undefined;
  }

  const channels = Array.isArray(raw.channels)
    ? raw.channels
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim().toLowerCase())
    : undefined;

  return {
    name: raw.name,
    ...(typeof raw.role === "string" ? { role: raw.role } : {}),
    state: raw.state,
    workspaceMode: raw.workspaceMode,
    workspacePath: raw.workspacePath,
    ...(typeof raw.branchName === "string" ? { branchName: raw.branchName } : {}),
    ...(typeof raw.model === "string" ? { model: raw.model } : {}),
    ...(isSwarmReasoningEffort(raw.reasoningEffort) ? { reasoningEffort: raw.reasoningEffort } : {}),
    ...(typeof raw.group === "string" ? { group: raw.group } : {}),
    ...(typeof raw.brief === "string" ? { brief: raw.brief } : {}),
    ...(typeof raw.addedBy === "string" ? { addedBy: raw.addedBy } : {}),
    ...(typeof raw.forkedFrom === "string" ? { forkedFrom: raw.forkedFrom } : {}),
    ...(channels && channels.length > 0 ? { channels } : {}),
    lastReadSeq: raw.lastReadSeq,
    lastPostSeq: raw.lastPostSeq,
    ...(typeof raw.waitSince === "number" ? { waitSince: raw.waitSince } : {}),
    startedAt: raw.startedAt,
    updatedAt: raw.updatedAt,
    ...(typeof raw.killedAt === "string" ? { killedAt: raw.killedAt } : {}),
  };
}

function parseChannelRecord(raw: unknown): SwarmChannelRecord | undefined {
  if (!isRecord(raw) || typeof raw.name !== "string") return undefined;
  const now = new Date(0).toISOString();
  const subscribers = Array.isArray(raw.subscribers)
    ? raw.subscribers
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim().toLowerCase())
    : [];
  return {
    name: raw.name.trim().toLowerCase(),
    ...(typeof raw.topic === "string" && raw.topic.trim().length > 0 ? { topic: raw.topic.trim() } : {}),
    createdBy: typeof raw.createdBy === "string" ? raw.createdBy : "coordinator",
    archived: raw.archived === true,
    subscribers: [...new Set(subscribers)],
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now,
  };
}

function createEmptyRoster(title = "Zenshi Swarm", sessionId?: string): SwarmMembersFile {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    title,
    ...(sessionId !== undefined ? { sessionId } : {}),
    updatedAt: now,
    members: {},
    channels: {
      main: {
        name: "main",
        topic: "Shared swarm coordination board",
        createdBy: "coordinator",
        archived: false,
        subscribers: [],
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

/**
 * Atomic JSON-backed roster store (`members.json`) tracking swarm member states,
 * workspace isolation metadata, and board read/post sequence watermarks.
 */
export class MemberRosterStore {
  public readonly filePath: string;

  public constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  public async init(title?: string, sessionId?: string): Promise<SwarmMembersFile> {
    return await withPathQueue(this.filePath, async () => {
      const existing = await this.readUnlocked();
      if (existing !== undefined) {
        const nextTitle = title !== undefined ? title : existing.title;
        const nextSessionId = sessionId !== undefined ? sessionId : existing.sessionId;
        if (nextTitle !== existing.title || nextSessionId !== existing.sessionId) {
          const updated: SwarmMembersFile = {
            ...existing,
            title: nextTitle,
            ...(nextSessionId !== undefined ? { sessionId: nextSessionId } : {}),
            updatedAt: new Date().toISOString(),
          };
          await this.writeUnlocked(updated);
          return updated;
        }
        return existing;
      }
      const initial = createEmptyRoster(title ?? "Zenshi Swarm", sessionId);
      await this.writeUnlocked(initial);
      return initial;
    });
  }

  private async readUnlocked(): Promise<SwarmMembersFile | undefined> {
    let raw: string;
    try {
      raw = await fsp.readFile(this.filePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        return undefined;
      }
      throw err;
    }

    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.members)) {
      throw new Error(`Invalid members.json format at ${this.filePath}`);
    }

    const members: Record<string, SwarmMemberRecord> = {};
    for (const [key, value] of Object.entries(parsed.members)) {
      const record = parseMemberRecord(value);
      if (record !== undefined) {
        members[key] = record;
      }
    }

    const channels: Record<string, SwarmChannelRecord> = {};
    if (isRecord(parsed.channels)) {
      for (const [key, value] of Object.entries(parsed.channels)) {
        const ch = parseChannelRecord(value);
        if (ch !== undefined) {
          channels[key.toLowerCase()] = ch;
        }
      }
    }
    if (!channels.main) {
      const ts = typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString();
      channels.main = {
        name: "main",
        topic: "Shared swarm coordination board",
        createdBy: "coordinator",
        archived: false,
        subscribers: [],
        createdAt: ts,
        updatedAt: ts,
      };
    }

    return {
      schemaVersion: 1,
      title: typeof parsed.title === "string" ? parsed.title : "Zenshi Swarm",
      ...(typeof parsed.sessionId === "string" && parsed.sessionId.trim().length > 0
        ? { sessionId: parsed.sessionId }
        : {}),
      updatedAt:
        typeof parsed.updatedAt === "string"
          ? parsed.updatedAt
          : new Date().toISOString(),
      members,
      channels,
    };
  }

  private async writeUnlocked(data: SwarmMembersFile): Promise<void> {
    await atomicWriteUtf8(this.filePath, `${JSON.stringify(data, null, 2)}\n`);
  }

  public async load(): Promise<SwarmMembersFile> {
    const existing = await this.readUnlocked();
    return existing ?? createEmptyRoster();
  }

  public async setTitle(title: string): Promise<SwarmMembersFile> {
    const trimmed = title.trim();
    if (trimmed.length === 0) {
      throw new Error("Swarm title cannot be empty.");
    }
    return await withPathQueue(this.filePath, async () => {
      const current = (await this.readUnlocked()) ?? createEmptyRoster(trimmed);
      const next: SwarmMembersFile = {
        ...current,
        title: trimmed,
        updatedAt: new Date().toISOString(),
      };
      await this.writeUnlocked(next);
      return next;
    });
  }

  public async getMember(name: string): Promise<SwarmMemberRecord | undefined> {
    const roster = await this.load();
    return roster.members[name];
  }

  public async listMembers(): Promise<readonly SwarmMemberRecord[]> {
    const roster = await this.load();
    return Object.values(roster.members);
  }

  public async upsertMember(input: UpsertMemberInput): Promise<SwarmMemberRecord> {
    return await withPathQueue(this.filePath, async () => {
      const current = (await this.readUnlocked()) ?? createEmptyRoster();
      const existing = current.members[input.name];
      if (existing && existing.state === "killed") {
        throw new Error(
          `Member "${input.name}" is permanently killed and cannot be revived.`,
        );
      }
      const now = new Date().toISOString();
      const reasoningEffort = input.reasoningEffort ?? existing?.reasoningEffort;
      const record: SwarmMemberRecord = {
        name: input.name,
        ...(input.role !== undefined
          ? { role: input.role }
          : existing?.role !== undefined
            ? { role: existing.role }
            : {}),
        state: input.state ?? existing?.state ?? "working",
        workspaceMode: input.workspaceMode,
        workspacePath: input.workspacePath,
        ...(input.branchName !== undefined
          ? { branchName: input.branchName }
          : existing?.branchName !== undefined
            ? { branchName: existing.branchName }
            : {}),
        ...(input.model !== undefined
          ? { model: input.model }
          : existing?.model !== undefined
            ? { model: existing.model }
            : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...(input.group !== undefined
          ? { group: input.group }
          : existing?.group !== undefined
            ? { group: existing.group }
            : {}),
        ...(input.brief !== undefined
          ? { brief: input.brief }
          : existing?.brief !== undefined
            ? { brief: existing.brief }
            : {}),
        ...(input.addedBy !== undefined
          ? { addedBy: input.addedBy }
          : existing?.addedBy !== undefined
            ? { addedBy: existing.addedBy }
            : {}),
        ...(input.forkedFrom !== undefined
          ? { forkedFrom: input.forkedFrom }
          : existing?.forkedFrom !== undefined
            ? { forkedFrom: existing.forkedFrom }
            : {}),
        ...(input.channels !== undefined
          ? { channels: [...new Set(input.channels.map((c) => c.trim().toLowerCase()).filter(Boolean))] }
          : existing?.channels !== undefined
            ? { channels: existing.channels }
            : {}),
        lastReadSeq: input.lastReadSeq ?? existing?.lastReadSeq ?? 0,
        lastPostSeq: input.lastPostSeq ?? existing?.lastPostSeq ?? 0,
        ...(input.waitSince !== undefined
          ? { waitSince: input.waitSince }
          : existing?.waitSince !== undefined
            ? { waitSince: existing.waitSince }
            : {}),
        startedAt: existing?.startedAt ?? now,
        updatedAt: now,
      };

      const next: SwarmMembersFile = {
        ...current,
        updatedAt: now,
        members: {
          ...current.members,
          [input.name]: record,
        },
      };
      await this.writeUnlocked(next);
      return record;
    });
  }

  public async updateState(
    name: string,
    state: MemberState,
    extra: UpdateMemberStateOptions = {},
  ): Promise<SwarmMemberRecord> {
    return await withPathQueue(this.filePath, async () => {
      const current = (await this.readUnlocked()) ?? createEmptyRoster();
      const existing = current.members[name];
      if (!existing) {
        throw new Error(`Unknown swarm member "${name}".`);
      }
      if (existing.state === "killed" && state !== "killed") {
        throw new Error(`Member "${name}" is permanently killed and cannot transition to "${state}".`);
      }

      const now = new Date().toISOString();
      const waitSince =
        extra.waitSince === null
          ? undefined
          : extra.waitSince !== undefined
            ? extra.waitSince
            : state === "working" || state === "killed"
              ? undefined
              : existing.waitSince;

      const updated: SwarmMemberRecord = {
        ...existing,
        state,
        ...(extra.model !== undefined ? { model: extra.model } : {}),
        ...(extra.workspacePath !== undefined ? { workspacePath: extra.workspacePath } : {}),
        ...(extra.branchName !== undefined ? { branchName: extra.branchName } : {}),
        ...(extra.channels !== undefined ? { channels: [...new Set(extra.channels.map((c) => c.trim().toLowerCase()).filter(Boolean))] } : {}),
        ...(waitSince !== undefined ? { waitSince } : {}),
        ...(state === "killed" ? { killedAt: existing.killedAt ?? now } : {}),
        updatedAt: now,
      };
      if (waitSince === undefined && "waitSince" in updated) {
        const { waitSince: _omitted, ...clean } = updated;
        const next: SwarmMembersFile = {
          ...current,
          updatedAt: now,
          members: {
            ...current.members,
            [name]: clean,
          },
        };
        await this.writeUnlocked(next);
        return clean;
      }

      const next: SwarmMembersFile = {
        ...current,
        updatedAt: now,
        members: {
          ...current.members,
          [name]: updated,
        },
      };
      await this.writeUnlocked(next);
      return updated;
    });
  }

  public async markRead(name: string, seq: number): Promise<SwarmMemberRecord | undefined> {
    return await withPathQueue(this.filePath, async () => {
      const current = await this.readUnlocked();
      if (!current) return undefined;
      const existing = current.members[name];
      if (!existing) return undefined;

      const nextReadSeq = Math.max(existing.lastReadSeq, seq);
      if (nextReadSeq === existing.lastReadSeq) {
        return existing;
      }
      const now = new Date().toISOString();
      const updated: SwarmMemberRecord = {
        ...existing,
        lastReadSeq: nextReadSeq,
        updatedAt: now,
      };
      await this.writeUnlocked({
        ...current,
        updatedAt: now,
        members: {
          ...current.members,
          [name]: updated,
        },
      });
      return updated;
    });
  }

  public async markPosted(name: string, seq: number): Promise<SwarmMemberRecord | undefined> {
    return await withPathQueue(this.filePath, async () => {
      const current = await this.readUnlocked();
      if (!current) return undefined;
      const existing = current.members[name];
      if (!existing) return undefined;

      const now = new Date().toISOString();
      const updated: SwarmMemberRecord = {
        ...existing,
        lastPostSeq: Math.max(existing.lastPostSeq, seq),
        lastReadSeq: Math.max(existing.lastReadSeq, seq),
        updatedAt: now,
      };
      await this.writeUnlocked({
        ...current,
        updatedAt: now,
        members: {
          ...current.members,
          [name]: updated,
        },
      });
      return updated;
    });
  }

  public async markKilled(name: string): Promise<SwarmMemberRecord> {
    return await this.updateState(name, "killed", { waitSince: null });
  }

  public async listChannels(): Promise<readonly SwarmChannelRecord[]> {
    const roster = await this.load();
    return Object.values(roster.channels ?? {});
  }

  public async upsertChannel(input: {
    readonly name: string;
    readonly topic?: string;
    readonly createdBy?: string;
    readonly subscribers?: readonly string[];
    readonly archived?: boolean;
  }): Promise<SwarmChannelRecord> {
    const cleanName = input.name.trim().toLowerCase().replace(/^#/, "");
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(cleanName)) {
      throw new Error(`Invalid channel name "${input.name}".`);
    }
    if (cleanName === "main" && input.archived === true) {
      throw new Error('Cannot archive the default "main" channel.');
    }

    return await withPathQueue(this.filePath, async () => {
      const current = (await this.readUnlocked()) ?? createEmptyRoster();
      const existing = current.channels?.[cleanName];
      const now = new Date().toISOString();
      const mergedSubs = [
        ...new Set(
          [...(existing?.subscribers ?? []), ...(input.subscribers ?? [])]
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean),
        ),
      ];
      const record: SwarmChannelRecord = {
        name: cleanName,
        ...(input.topic !== undefined
          ? { topic: input.topic.trim() }
          : existing?.topic !== undefined
            ? { topic: existing.topic }
            : {}),
        createdBy: existing?.createdBy ?? input.createdBy ?? "coordinator",
        archived: input.archived ?? existing?.archived ?? false,
        subscribers: mergedSubs,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };

      const nextMembers = { ...current.members };
      for (const sub of mergedSubs) {
        const mem = nextMembers[sub];
        if (mem) {
          const nextCh = [...new Set([...(mem.channels ?? []), cleanName])];
          nextMembers[sub] = { ...mem, channels: nextCh, updatedAt: now };
        }
      }

      await this.writeUnlocked({
        ...current,
        updatedAt: now,
        members: nextMembers,
        channels: {
          ...(current.channels ?? {}),
          [cleanName]: record,
        },
      });
      return record;
    });
  }

  public async setChannelSubscription(
    channelName: string,
    memberName: string,
    subscribed: boolean,
  ): Promise<SwarmChannelRecord> {
    const cleanCh = channelName.trim().toLowerCase().replace(/^#/, "");
    const cleanMember = memberName.trim().toLowerCase();
    if (!cleanCh || !cleanMember) {
      throw new Error("Channel and member name are required.");
    }
    if (cleanCh === "main" && !subscribed) {
      throw new Error('Cannot unsubscribe from the default "main" channel.');
    }

    return await withPathQueue(this.filePath, async () => {
      const current = (await this.readUnlocked()) ?? createEmptyRoster();
      const existingCh = current.channels?.[cleanCh];
      if (!existingCh) {
        throw new Error(`Unknown channel "#${cleanCh}". Create it first.`);
      }
      if (existingCh.archived && subscribed) {
        throw new Error(`Channel "#${cleanCh}" is archived.`);
      }
      const now = new Date().toISOString();
      const nextSubs = subscribed
        ? [...new Set([...existingCh.subscribers, cleanMember])]
        : existingCh.subscribers.filter((s) => s !== cleanMember);

      const updatedCh: SwarmChannelRecord = {
        ...existingCh,
        subscribers: nextSubs,
        updatedAt: now,
      };

      const nextMembers = { ...current.members };
      const existingMember = nextMembers[cleanMember];
      if (existingMember) {
        const curList = existingMember.channels ?? [];
        const nextList = subscribed
          ? [...new Set([...curList, cleanCh])]
          : curList.filter((c) => c !== cleanCh);
        nextMembers[cleanMember] = {
          ...existingMember,
          channels: nextList,
          updatedAt: now,
        };
      }

      await this.writeUnlocked({
        ...current,
        updatedAt: now,
        members: nextMembers,
        channels: {
          ...(current.channels ?? {}),
          [cleanCh]: updatedCh,
        },
      });
      return updatedCh;
    });
  }
}
