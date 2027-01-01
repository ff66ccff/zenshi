import fs from "node:fs";
import path from "node:path";
import {
  applyRulesBudget,
  CORE_BASE_PROMPT_TOKENS,
  COMBINED_BASE_TOKEN_LIMIT,
  DEFAULT_SKILL_BODY_TOKEN_LIMIT,
  estimateTokens,
  measureCombinedPromptBudget,
  type BudgetedRulesResult,
  type CombinedBudgetReport,
  type RuleContentInput,
  type RulesBudgetOptions,
} from "./budget.js";
import { discoverSkillsAndRules } from "./discovery.js";
import { parseSkillDocument } from "./frontmatter.js";
import type {
  DiscoveredRule,
  DiscoveredSkill,
  DiscoveryDiagnostic,
  DiscoveryOptions,
  DiscoveryResult,
  OverriddenSkillRecord,
} from "./types.js";

export type SkillActivationErrorCode =
  | "SKILL_NOT_FOUND"
  | "USER_ONLY_REQUIRED"
  | "SLASH_DISABLED"
  | "INTERNAL_ONLY"
  | "RESOURCE_PATH_ESCAPE"
  | "RESOURCE_NOT_FOUND";

/**
 * Typed error raised when activating a skill or resolving a Layer 3 resource
 * violates invocation policy or directory containment boundaries.
 */
export class SkillLoaderError extends Error {
  public readonly code: SkillActivationErrorCode;
  public readonly skillName?: string;

  public constructor(code: SkillActivationErrorCode, message: string, skillName?: string) {
    super(message);
    this.name = "SkillLoaderError";
    this.code = code;
    this.skillName = skillName;
  }
}

export interface SkillIndexOptions {
  /**
   * Include `invoke: "user-only"` skills in the rendered Layer 1 catalog.
   * Defaults to `false` (for model auto-trigger index); set `true` when
   * measuring full catalog budget across all mounted skills.
   */
  readonly includeUserOnly?: boolean;
  /** Include `invoke: "internal"` skills. Defaults to `false`. */
  readonly includeInternal?: boolean;
  /** Maximum number of catalog entries. An overflow note is added if it fits. */
  readonly maxEntries?: number;
  /** Optional single-line description character guard for third-party skills. */
  readonly maxDescriptionChars?: number;
  /** Core base prompt token count reserved before rendering the index. */
  readonly coreBaseTokens?: number;
  /** Combined Layer 0 + Layer 1 token ceiling (default 1000). */
  readonly combinedLimitTokens?: number;
}

export interface SkillIndexResult {
  readonly text: string;
  readonly includedSkills: readonly DiscoveredSkill[];
  readonly omittedCount: number;
  readonly estimatedTokens: number;
  readonly budget: CombinedBudgetReport;
}

export interface SlashCommandDescriptor {
  readonly command: string;
  readonly aliases: readonly string[];
  readonly skillName: string;
  readonly description: string;
  readonly invoke: DiscoveredSkill["invoke"];
  readonly category?: string;
  readonly icon?: string;
}

export interface ParsedSlashInvocation {
  readonly matched: true;
  readonly command: string;
  readonly skill: DiscoveredSkill;
  readonly args: string;
}

export interface ActivateSkillOptions {
  /** Who triggered the activation: user slash command, model tool call, or explicit host API. */
  readonly trigger?: "slash" | "model" | "explicit";
  /** Optional arguments passed after `/command`. */
  readonly args?: string;
  /** Soft token warning threshold for Layer 2 skill body (default 2000). */
  readonly bodyTokenLimit?: number;
}

export interface TurnSkillMessage {
  readonly role: "user";
  readonly content: string;
  readonly metadata: {
    readonly kind: "skill-activation";
    readonly skillName: string;
    readonly trigger: "slash" | "model" | "explicit";
    readonly args?: string;
  };
}

export interface ActivatedSkillPayload {
  readonly skill: DiscoveredSkill;
  readonly body: string;
  readonly bodyEstimatedTokens: number;
  readonly exceedsRecommendedBodyBudget: boolean;
  readonly allowedTools?: readonly string[];
  /**
   * Turn-level message injected into the conversation tail.
   * NEVER mutates `@zenshi/core`'s byte-stable KV prompt prefix.
   */
  readonly turnMessage: TurnSkillMessage;
}

export interface SkillResourceInventory {
  readonly skillName: string;
  readonly references: readonly string[];
  readonly scripts: readonly string[];
  readonly examples: readonly string[];
  readonly resources: readonly string[];
}

export interface ResolvedSkillResource {
  readonly skillName: string;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly category: "references" | "scripts" | "examples" | "resources" | "other";
  readonly byteSize: number;
}

const RESOURCE_SUBDIRS = ["references", "scripts", "examples", "resources"] as const;

function safeRealpath(targetPath: string): string {
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(targetPath)
      : fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isContainedWithin(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  if (rel === "") return true;
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return true;
}

function normalizeDescription(description: string, maxChars?: number): string {
  const collapsed = description.replace(/\s+/g, " ").trim();
  if (maxChars !== undefined && collapsed.length > maxChars) {
    return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return collapsed;
}

/**
 * Render the Layer 1 compact skill index catalog (ONLY `name` + ultra-concise
 * trigger `description`). Output is deterministic and byte-stable for identical
 * discovered skill sets.
 */
export function renderSkillIndex(
  skills: readonly DiscoveredSkill[],
  options: SkillIndexOptions = {},
): SkillIndexResult {
  const includeUserOnly = options.includeUserOnly ?? false;
  const includeInternal = options.includeInternal ?? false;
  const maxEntries = Math.trunc(options.maxEntries ?? 30);
  const coreBaseTokens = options.coreBaseTokens ?? CORE_BASE_PROMPT_TOKENS;
  const combinedLimitTokens = options.combinedLimitTokens ?? COMBINED_BASE_TOKEN_LIMIT;

  const eligible = skills.filter((skill) => {
    if (skill.invoke === "internal" && !includeInternal) return false;
    if (skill.invoke === "user-only" && !includeUserOnly) return false;
    return true;
  });

  const includedSkills: DiscoveredSkill[] = [];
  let text = "";
  let budget = measureCombinedPromptBudget(text, coreBaseTokens, combinedLimitTokens);

  // Measure the exact serialized candidate so rounding happens once for the
  // whole index, including the heading and line breaks.
  function tryAppend(line: string): boolean {
    const candidate = `${text || "Skills:"}\n${line}`;
    const next = measureCombinedPromptBudget(candidate, coreBaseTokens, combinedLimitTokens);
    if (!next.withinBudget) return false;
    text = candidate;
    budget = next;
    return true;
  }

  for (const skill of eligible) {
    if (includedSkills.length >= maxEntries || budget.remainingTokens <= 1) break;
    const desc = normalizeDescription(skill.description, options.maxDescriptionChars);
    if (tryAppend(`- ${skill.name}: ${desc}`)) includedSkills.push(skill);
  }
  const omittedCount = eligible.length - includedSkills.length;
  if (omittedCount > 0 && includedSkills.length > 0) {
    tryAppend(`(${omittedCount} more skills available via skill search)`);
  }

  return {
    text,
    includedSkills,
    omittedCount,
    estimatedTokens: budget.skillIndexTokens,
    budget,
  };
}

/**
 * Build the slash command palette entries for all skills with `slash === true`.
 */
export function listSlashCommands(
  skills: readonly DiscoveredSkill[],
): readonly SlashCommandDescriptor[] {
  const result: SlashCommandDescriptor[] = [];
  for (const skill of skills) {
    if (!skill.slash || !skill.slashCommand) continue;
    const aliases = skill.slashTriggers.filter((t) => t !== skill.slashCommand);
    result.push({
      command: skill.slashCommand,
      aliases,
      skillName: skill.name,
      description: skill.description,
      invoke: skill.invoke,
      ...(skill.metadata?.category !== undefined ? { category: skill.metadata.category } : {}),
      ...(skill.metadata?.icon !== undefined ? { icon: skill.metadata.icon } : {}),
    });
  }
  return result;
}

function listSubdirFiles(skillDir: string, subdir: string): readonly string[] {
  const root = path.join(skillDir, subdir);
  if (!fs.existsSync(root)) return [];
  try {
    if (!fs.statSync(root).isDirectory()) return [];
  } catch {
    return [];
  }

  const out: string[] = [];
  const walk = (currentDir: string, relPrefix: string): void => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const abs = path.join(currentDir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : `${subdir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  walk(root, "");
  return out;
}

interface CachedSkillBody {
  readonly mtimeMs: number;
  readonly body: string;
}

/**
 * Stateful 4-layer progressive disclosure skill & rule loader.
 *
 * - Layer 0+1: holds only parsed frontmatter metadata (bodies stay unloaded on disk).
 * - Layer 2: lazily loads full `SKILL.md` body into a turn-level message payload
 *   on `/slash` invocation or explicit activation (never mutating the stable system prefix).
 * - Layer 3: resolves and reads `references/` and `scripts/` on demand with strict
 *   realpath containment checks.
 */
export class SkillLoader {
  private discovery: DiscoveryResult;
  private readonly skillsByName = new Map<string, DiscoveredSkill>();
  private readonly slashMap = new Map<string, DiscoveredSkill>();
  private readonly bodyCache = new Map<string, CachedSkillBody>();
  private readonly loadedBodyNames = new Set<string>();
  private readonly options: DiscoveryOptions;

  public constructor(options: DiscoveryOptions = {}) {
    this.options = options;
    this.discovery = discoverSkillsAndRules(options);
    this.rebuildIndexes();
  }

  private rebuildIndexes(): void {
    this.skillsByName.clear();
    this.slashMap.clear();
    for (const skill of this.discovery.skills) {
      this.skillsByName.set(skill.name, skill);
      for (const trigger of skill.slashTriggers) {
        const key = trigger.toLowerCase();
        if (!this.slashMap.has(key)) {
          this.slashMap.set(key, skill);
        }
      }
    }
  }

  /** Re-run 5-level discovery and drop cached Layer 2 skill bodies. */
  public reload(overrideOptions?: DiscoveryOptions): DiscoveryResult {
    this.discovery = discoverSkillsAndRules(overrideOptions ?? this.options);
    this.bodyCache.clear();
    this.loadedBodyNames.clear();
    this.rebuildIndexes();
    return this.discovery;
  }

  public get skills(): readonly DiscoveredSkill[] {
    return this.discovery.skills;
  }

  public get overriddenSkills(): readonly OverriddenSkillRecord[] {
    return this.discovery.overriddenSkills;
  }

  public get rules(): readonly DiscoveredRule[] {
    return this.discovery.rules;
  }

  public get diagnostics(): readonly DiscoveryDiagnostic[] {
    return this.discovery.diagnostics;
  }

  public get repoRoot(): string | undefined {
    return this.discovery.repoRoot;
  }

  public getSkill(name: string): DiscoveredSkill | undefined {
    return this.skillsByName.get(name);
  }

  /** Returns true only for skills whose Layer 2 body has actually been lazy-loaded. */
  public isBodyLoaded(skillName: string): boolean {
    return this.loadedBodyNames.has(skillName);
  }

  /** Render Layer 1 compact index catalog without loading any Layer 2 skill bodies. */
  public renderIndex(options?: SkillIndexOptions): SkillIndexResult {
    return renderSkillIndex(this.discovery.skills, options);
  }

  /** List all slash commands exposed to the user UI / CLI palette. */
  public listSlashCommands(): readonly SlashCommandDescriptor[] {
    return listSlashCommands(this.discovery.skills);
  }

  /**
   * Parse raw user input like `"/grill-me build an auth module"` and match it
   * against registered slash commands and aliases.
   */
  public resolveSlashInvocation(userInput: string): ParsedSlashInvocation | undefined {
    const trimmed = userInput.trim();
    if (!trimmed.startsWith("/")) return undefined;
    const match = /^(\/[a-zA-Z0-9][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (!match) return undefined;
    const command = (match[1] ?? "").toLowerCase();
    const args = (match[2] ?? "").trim();
    const skill = this.slashMap.get(command);
    if (!skill || !skill.slash) return undefined;
    return {
      matched: true,
      command,
      skill,
      args,
    };
  }

  /**
   * Layer 2 lazy activation: loads the full `SKILL.md` body from disk on demand
   * and returns a turn-level message payload that appends to the conversation
   * tail without ever mutating `@zenshi/core`'s stable KV prompt prefix.
   */
  public activateSkill(
    nameOrCommand: string,
    options: ActivateSkillOptions = {},
  ): ActivatedSkillPayload {
    const trigger = options.trigger ?? "explicit";
    const trimmed = nameOrCommand.trim();
    let skill: DiscoveredSkill | undefined;
    let derivedArgs = options.args;

    if (trimmed.startsWith("/")) {
      const parsed = this.resolveSlashInvocation(trimmed);
      if (parsed) {
        skill = parsed.skill;
        if (derivedArgs === undefined && parsed.args.length > 0) {
          derivedArgs = parsed.args;
        }
      } else {
        const bare = trimmed.slice(1).split(/\s+/)[0] ?? "";
        const byName = this.skillsByName.get(bare);
        if (byName && !byName.slash) {
          throw new SkillLoaderError(
            "SLASH_DISABLED",
            `Skill '${byName.name}' does not expose a slash command.`,
            byName.name,
          );
        }
      }
    } else {
      skill = this.skillsByName.get(trimmed);
    }

    if (!skill) {
      throw new SkillLoaderError(
        "SKILL_NOT_FOUND",
        `Skill '${nameOrCommand}' was not found in discovered skills.`,
        nameOrCommand,
      );
    }

    if (trigger === "model" && skill.invoke === "user-only") {
      throw new SkillLoaderError(
        "USER_ONLY_REQUIRED",
        `Skill '${skill.name}' is marked invoke="user-only" and cannot be activated autonomously by the model.`,
        skill.name,
      );
    }

    if (trigger === "model" && skill.invoke === "internal") {
      throw new SkillLoaderError(
        "INTERNAL_ONLY",
        `Skill '${skill.name}' is internal-only and cannot be activated directly by the model.`,
        skill.name,
      );
    }

    if (trigger === "slash" && !skill.slash) {
      throw new SkillLoaderError(
        "SLASH_DISABLED",
        `Skill '${skill.name}' has slash=false and cannot be invoked via slash command.`,
        skill.name,
      );
    }

    const body = this.readSkillBodyLazy(skill);
    const bodyEstimatedTokens = estimateTokens(body);
    const limit = skill.maxContextTokens ?? options.bodyTokenLimit ?? DEFAULT_SKILL_BODY_TOKEN_LIMIT;

    const headerParts = [`<skill_activation name="${skill.name}" trigger="${trigger}">`];
    if (skill.allowedTools && skill.allowedTools.length > 0) {
      headerParts.push(`Allowed tools: ${skill.allowedTools.join(", ")}`);
    }
    if (derivedArgs && derivedArgs.length > 0) {
      headerParts.push(`User arguments: ${derivedArgs}`);
    }
    headerParts.push("", body, "</skill_activation>");

    return {
      skill,
      body,
      bodyEstimatedTokens,
      exceedsRecommendedBodyBudget: bodyEstimatedTokens > limit,
      ...(skill.allowedTools !== undefined ? { allowedTools: skill.allowedTools } : {}),
      turnMessage: {
        role: "user",
        content: headerParts.join("\n"),
        metadata: {
          kind: "skill-activation",
          skillName: skill.name,
          trigger,
          ...(derivedArgs !== undefined ? { args: derivedArgs } : {}),
        },
      },
    };
  }

  private readSkillBodyLazy(skill: DiscoveredSkill): string {
    const stat = fs.statSync(skill.filePath);
    const cached = this.bodyCache.get(skill.filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      this.loadedBodyNames.add(skill.name);
      return cached.body;
    }

    const raw = fs.readFileSync(skill.filePath, "utf8");
    const parsed = parseSkillDocument(raw, skill.filePath);
    this.bodyCache.set(skill.filePath, {
      mtimeMs: stat.mtimeMs,
      body: parsed.body,
    });
    this.loadedBodyNames.add(skill.name);
    return parsed.body;
  }

  /**
   * Layer 3 inventory: list on-demand `references/`, `scripts/`, `examples/`,
   * and `resources/` files under a skill's directory without reading contents.
   */
  public listSkillResources(skillName: string): SkillResourceInventory {
    const skill = this.skillsByName.get(skillName);
    if (!skill) {
      throw new SkillLoaderError(
        "SKILL_NOT_FOUND",
        `Skill '${skillName}' was not found.`,
        skillName,
      );
    }
    return {
      skillName: skill.name,
      references: listSubdirFiles(skill.dirPath, "references"),
      scripts: listSubdirFiles(skill.dirPath, "scripts"),
      examples: listSubdirFiles(skill.dirPath, "examples"),
      resources: listSubdirFiles(skill.dirPath, "resources"),
    };
  }

  /**
   * Layer 3 path resolver: securely resolves a relative path inside a skill
   * directory (e.g. `references/spec-brief-template.md` or `scripts/check.mjs`)
   * with strict realpath containment preventing directory traversal or symlink escapes.
   */
  public resolveSkillResource(skillName: string, relativeResourcePath: string): ResolvedSkillResource {
    const skill = this.skillsByName.get(skillName);
    if (!skill) {
      throw new SkillLoaderError(
        "SKILL_NOT_FOUND",
        `Skill '${skillName}' was not found.`,
        skillName,
      );
    }

    const normalizedRel = relativeResourcePath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (normalizedRel.length === 0 || path.isAbsolute(relativeResourcePath)) {
      throw new SkillLoaderError(
        "RESOURCE_PATH_ESCAPE",
        `Resource path '${relativeResourcePath}' must be relative to skill '${skillName}'.`,
        skillName,
      );
    }

    const skillDirReal = safeRealpath(skill.dirPath);
    const candidate = path.resolve(skillDirReal, normalizedRel);
    if (!isContainedWithin(skillDirReal, candidate)) {
      throw new SkillLoaderError(
        "RESOURCE_PATH_ESCAPE",
        `Resource path '${relativeResourcePath}' escapes skill '${skillName}' directory.`,
        skillName,
      );
    }

    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      throw new SkillLoaderError(
        "RESOURCE_NOT_FOUND",
        `Resource '${relativeResourcePath}' does not exist in skill '${skillName}'.`,
        skillName,
      );
    }

    const candidateReal = safeRealpath(candidate);
    if (!isContainedWithin(skillDirReal, candidateReal)) {
      throw new SkillLoaderError(
        "RESOURCE_PATH_ESCAPE",
        `Resolved symlink for '${relativeResourcePath}' escapes skill '${skillName}' directory.`,
        skillName,
      );
    }

    const firstSegment = normalizedRel.split("/")[0];
    const category: ResolvedSkillResource["category"] = RESOURCE_SUBDIRS.includes(
      firstSegment as (typeof RESOURCE_SUBDIRS)[number],
    )
      ? (firstSegment as ResolvedSkillResource["category"])
      : "other";

    return {
      skillName: skill.name,
      relativePath: normalizedRel,
      absolutePath: candidateReal,
      category,
      byteSize: fs.statSync(candidateReal).size,
    };
  }

  /**
   * Layer 3 lazy reader: resolves and reads a skill's reference document or script.
   */
  public readSkillResource(skillName: string, relativeResourcePath: string): string {
    const resolved = this.resolveSkillResource(skillName, relativeResourcePath);
    return fs.readFileSync(resolved.absolutePath, "utf8");
  }

  /**
   * Load all discovered rules from disk and enforce per-file 24 KB line-boundary
   * truncation + global rules token budget with graceful downgrade to path pointers.
   */
  public loadBudgetedRules(options?: RulesBudgetOptions): BudgetedRulesResult {
    const inputs: RuleContentInput[] = [];
    for (const rule of this.discovery.rules) {
      try {
        const content = fs.readFileSync(rule.realPath, "utf8");
        inputs.push({
          id: rule.id,
          filePath: rule.realPath,
          content,
        });
      } catch {
        // Skip transiently unreadable rule files rather than breaking session startup.
      }
    }
    return applyRulesBudget(inputs, options);
  }
}
