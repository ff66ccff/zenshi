import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BASE_SYSTEM_PROMPT,
  buildStablePromptPrefix,
  CORE_TOOL_SCHEMAS,
  measureBasePromptBudget,
} from "@zenshi/core";
import {
  applyRulesBudget,
  BUILTIN_SKILL_NAMES,
  COMBINED_BASE_TOKEN_LIMIT,
  CORE_BASE_PROMPT_TOKENS,
  DEFAULT_RULE_FILE_MAX_BYTES,
  estimateTokens,
  renderSkillIndex,
  resolveDefaultBuiltinSkillsDir,
  SkillLoader,
  SkillLoaderError,
  truncateRuleToByteLimit,
  type DiscoveredSkill,
} from "../src/index.js";

function indexSkill(
  name: string,
  description: string,
  invoke: DiscoveredSkill["invoke"] = "auto",
): DiscoveredSkill {
  return {
    name,
    description,
    invoke,
    slash: true,
    slashTriggers: [`/${name}`],
    dirPath: `/skills/${name}`,
    filePath: `/skills/${name}/SKILL.md`,
    sourceLayer: "workspace-hierarchical",
    priority: 2,
  };
}

describe("progressive disclosure, combined <1K token budget, and KV prefix stability", () => {
  it("reserves the measured core footprint by default", () => {
    expect(CORE_BASE_PROMPT_TOKENS).toBe(measureBasePromptBudget().totalTokens);
  });

  it("skips oversized entries without crowding out later skills or counting hidden skills", () => {
    const first = indexSkill("brief", "Short   description");
    const last = indexSkill("review", "Review changes");
    const skills = [
      first,
      indexSkill("verbose", "文".repeat(300)),
      indexSkill("private", "Private", "internal"),
      indexSkill("manual", "Manual", "user-only"),
      last,
    ];
    const result = renderSkillIndex(skills);
    expect(result.includedSkills).toEqual([first, last]);
    expect(result.omittedCount).toBe(1);
    expect(result.text).toBe(
      "Skills:\n- brief: Short description\n- review: Review changes\n(1 more skills available via skill search)",
    );
    expect(result.budget.totalTokens).toBe(
      measureBasePromptBudget().totalTokens + estimateTokens(result.text),
    );
    expect(result.budget.withinBudget).toBe(true);
    expect(renderSkillIndex(skills, { maxEntries: 2 })).toEqual(result);
  });

  it("counts the heading, separators and overflow notice against the exclusive limit", () => {
    const first = indexSkill("brief", "Short");
    const skills = [first, indexSkill("second", "Another")];
    const options = { maxEntries: 1, coreBaseTokens: 10 };
    const line = "Skills:\n- brief: Short";
    const exactLimit = options.coreBaseTokens + estimateTokens(line);
    const tight = renderSkillIndex(skills, { ...options, combinedLimitTokens: exactLimit + 1 });
    expect(tight.text).toBe(line);
    expect(tight.budget.remainingTokens).toBe(1);
    expect(tight.omittedCount).toBe(1);
    expect(renderSkillIndex([first], { ...options, combinedLimitTokens: exactLimit })).toMatchObject({
      text: "",
      includedSkills: [],
      omittedCount: 1,
      budget: { withinBudget: true },
    });
  });

  it("keeps @zenshi/core + ALL built-in skills L0+L1 index strictly under 1,000 tokens", () => {
    const coreBudget = measureBasePromptBudget();
    expect(coreBudget.totalTokens).toBeLessThan(COMBINED_BASE_TOKEN_LIMIT);

    const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "zenshi-budget-cwd-"));
    const tmpGlobal = fs.mkdtempSync(path.join(os.tmpdir(), "zenshi-budget-global-"));
    try {
      const loader = new SkillLoader({
        cwd: tmpCwd,
        globalDir: tmpGlobal,
        builtinSkillsDir: resolveDefaultBuiltinSkillsDir(),
        builtinSkillNames: BUILTIN_SKILL_NAMES,
      });

      // Verify all real built-in skills loaded with zero error diagnostics
      expect(loader.diagnostics.filter((d) => d.level === "error")).toEqual([]);
      expect(loader.skills).toHaveLength(BUILTIN_SKILL_NAMES.length);
      expect(loader.skills.map((s) => s.name)).toEqual([...BUILTIN_SKILL_NAMES]);

      // Worst-case full catalog including ALL built-in skills (even user-only skills)
      const fullIndex = loader.renderIndex({
        includeUserOnly: true,
        coreBaseTokens: coreBudget.totalTokens,
      });
      expect(fullIndex.includedSkills).toHaveLength(BUILTIN_SKILL_NAMES.length);
      expect(fullIndex.estimatedTokens).toBeLessThan(375);
      expect(fullIndex.budget.totalTokens).toBeLessThan(1000);
      expect(fullIndex.budget.withinBudget).toBe(true);

      // Independent cross-check against raw core + serialized tools + rendered index
      const rawCombined = `${BASE_SYSTEM_PROMPT}\n${JSON.stringify(CORE_TOOL_SCHEMAS)}\n${fullIndex.text}`;
      expect(estimateTokens(rawCombined)).toBeLessThan(1000);

      // Default model auto-trigger index excludes user-only skills (swarm, goal, plugin-dev)
      const autoIndex = loader.renderIndex({
        includeUserOnly: false,
        coreBaseTokens: coreBudget.totalTokens,
      });
      const autoNames = autoIndex.includedSkills.map((s) => s.name);
      expect(autoNames).not.toContain("swarm");
      expect(autoNames).not.toContain("goal");
      expect(autoNames).not.toContain("plugin-dev");
      expect(autoNames).toContain("grill-me");
      expect(autoNames).toContain("zenshi-ui-craft");
      expect(autoIndex.budget.totalTokens).toBeLessThan(fullIndex.budget.totalTokens);

      // Exhausting the budget omits the index without loading or disabling skills.
      expect(loader.renderIndex({ combinedLimitTokens: coreBudget.totalTokens })).toMatchObject({
        text: "",
        includedSkills: [],
        omittedCount: autoNames.length,
        budget: { withinBudget: false },
      });
      expect(loader.renderIndex({ maxEntries: 0 }).omittedCount).toBe(autoNames.length);
      expect(loader.isBodyLoaded("plan")).toBe(false);
      expect(loader.resolveSlashInvocation("/plan")?.skill.name).toBe("plan");
    } finally {
      fs.rmSync(tmpCwd, { recursive: true, force: true });
      fs.rmSync(tmpGlobal, { recursive: true, force: true });
    }
  });

  it("lazy-loads Layer 2 skill bodies into turn messages without mutating @zenshi/core stable KV prefix", () => {
    const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "zenshi-prefix-cwd-"));
    const tmpGlobal = fs.mkdtempSync(path.join(os.tmpdir(), "zenshi-prefix-global-"));
    try {
      const loader = new SkillLoader({
        cwd: tmpCwd,
        globalDir: tmpGlobal,
        builtinSkillsDir: resolveDefaultBuiltinSkillsDir(),
      });

      const indexBefore = loader.renderIndex();
      const prefixBefore = buildStablePromptPrefix({
        cwd: tmpCwd,
        platform: process.platform,
        staticInstructions: indexBefore.text,
      });

      // Layer 2 bodies MUST remain unloaded until activation
      expect(loader.isBodyLoaded("grill-me")).toBe(false);
      expect(loader.isBodyLoaded("swarm")).toBe(false);

      // Model cannot self-activate user-only skills
      expect(() => loader.activateSkill("swarm", { trigger: "model" })).toThrow(SkillLoaderError);
      try {
        loader.activateSkill("plugin-dev", { trigger: "model" });
      } catch (err) {
        expect(err).toBeInstanceOf(SkillLoaderError);
        expect((err as SkillLoaderError).code).toBe("USER_ONLY_REQUIRED");
      }

      // User slash commands resolve aliases and lazily inject Layer 2 into turn message
      const grillActivation = loader.activateSkill("/grill-me design a cache layer", {
        trigger: "slash",
      });
      expect(loader.isBodyLoaded("grill-me")).toBe(true);
      expect(loader.isBodyLoaded("plan")).toBe(false);
      expect(grillActivation.turnMessage.role).toBe("user");
      expect(grillActivation.turnMessage.metadata).toEqual({
        kind: "skill-activation",
        skillName: "grill-me",
        trigger: "slash",
        args: "design a cache layer",
      });
      expect(grillActivation.turnMessage.content).toContain("5-Dimension Completeness Checklist");

      // Slash aliases resolve accurately
      expect(loader.resolveSlashInvocation("/plugin init")?.skill.name).toBe("plugin-dev");
      expect(loader.resolveSlashInvocation("/ui chart")?.skill.name).toBe("generative-ui");
      expect(loader.resolveSlashInvocation("/learn rule")?.skill.name).toBe("learn-memory");
      expect(loader.resolveSlashInvocation("/memory list")?.skill.name).toBe("learn-memory");
      expect(loader.resolveSlashInvocation("/ui-craft button")?.skill.name).toBe("zenshi-ui-craft");

      // Activating /swarm via explicit slash succeeds
      const swarmActivation = loader.activateSkill("/swarm split into 2 workers", {
        trigger: "slash",
      });
      expect(swarmActivation.skill.name).toBe("swarm");
      expect(swarmActivation.turnMessage.metadata.args).toBe("split into 2 workers");

      // Verify @zenshi/core stable KV prefix remains 100% byte-identical after activations!
      const indexAfter = loader.renderIndex();
      const prefixAfter = buildStablePromptPrefix({
        cwd: tmpCwd,
        platform: process.platform,
        staticInstructions: indexAfter.text,
      });
      expect(prefixAfter.prefixHash).toBe(prefixBefore.prefixHash);
      expect(Buffer.compare(prefixAfter.canonicalBytes, prefixBefore.canonicalBytes)).toBe(0);
    } finally {
      fs.rmSync(tmpCwd, { recursive: true, force: true });
      fs.rmSync(tmpGlobal, { recursive: true, force: true });
    }
  });

  it("resolves Layer 3 references on demand and blocks directory traversal escapes", () => {
    const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "zenshi-l3-cwd-"));
    const tmpGlobal = fs.mkdtempSync(path.join(os.tmpdir(), "zenshi-l3-global-"));
    try {
      const loader = new SkillLoader({
        cwd: tmpCwd,
        globalDir: tmpGlobal,
        builtinSkillsDir: resolveDefaultBuiltinSkillsDir(),
      });

      const inv = loader.listSkillResources("grill-me");
      expect(inv.references).toContain("references/spec-brief-template.md");

      const content = loader.readSkillResource("grill-me", "references/spec-brief-template.md");
      expect(content).toContain("# Spec Brief Template");

      // Escape attempts must be blocked
      expect(() => loader.resolveSkillResource("grill-me", "../swarm/SKILL.md")).toThrow(
        SkillLoaderError,
      );
      expect(() =>
        loader.resolveSkillResource("grill-me", path.resolve(tmpCwd, "outside.txt")),
      ).toThrow(SkillLoaderError);
    } finally {
      fs.rmSync(tmpCwd, { recursive: true, force: true });
      fs.rmSync(tmpGlobal, { recursive: true, force: true });
    }
  });

  it("enforces per-file 24 KB line-boundary truncation and global rule budget downgrade to pointers", () => {
    // Build a 30 KB rule file with 500 distinct lines
    const longLines = Array.from(
      { length: 500 },
      (_, idx) => `Rule line ${String(idx + 1).padStart(3, "0")}: enforce strict typing and clean boundaries.`,
    );
    const largeRuleText = longLines.join("\n");
    expect(Buffer.byteLength(largeRuleText, "utf8")).toBeGreaterThan(DEFAULT_RULE_FILE_MAX_BYTES);

    const truncated = truncateRuleToByteLimit(largeRuleText, DEFAULT_RULE_FILE_MAX_BYTES);
    expect(truncated.truncated).toBe(true);
    expect(truncated.finalBytes).toBeLessThanOrEqual(DEFAULT_RULE_FILE_MAX_BYTES);
    expect(truncated.omittedLines).toBeGreaterThan(0);

    // Every kept line before the truncation marker must be an intact original line (line-boundary guarantee)
    const resultLines = truncated.content.split("\n");
    const lastContentLine = resultLines[resultLines.length - 2];
    expect(longLines).toContain(lastContentLine);

    // Global budget downgrade to path pointer
    const budgeted = applyRulesBudget(
      [
        { id: "r1", filePath: "/repo/.zenshi/rules/r1.md", content: "A".repeat(360) }, // ~100 tokens
        { id: "r2", filePath: "/repo/.zenshi/rules/r2.md", content: "B".repeat(360) }, // ~100 tokens
        { id: "r3", filePath: "/repo/.zenshi/rules/r3.md", content: "C".repeat(360) }, // exceeds 220 budget -> pointer
      ],
      { globalTokenBudget: 220 },
    );

    expect(budgeted.inlineCount).toBe(2);
    expect(budgeted.pointerCount).toBe(1);
    expect(budgeted.withinInlineBudget).toBe(true);
    expect(budgeted.entries[0]?.mode).toBe("inline");
    expect(budgeted.entries[1]?.mode).toBe("inline");
    expect(budgeted.entries[2]?.mode).toBe("pointer");
    if (budgeted.entries[2]?.mode === "pointer") {
      expect(budgeted.entries[2].pointerLine).toContain("/repo/.zenshi/rules/r3.md");
      expect(budgeted.entries[2].reason).toBe("global-budget-exceeded");
    }
  });

  it("loads disk rules through SkillLoader.loadBudgetedRules(), exposes all 9 slash commands, and guards internal skills", () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "zenshi-loader-e2e-"));
    const tmpGlobal = fs.mkdtempSync(path.join(os.tmpdir(), "zenshi-loader-global-"));
    try {
      fs.mkdirSync(path.join(tmpRepo, ".git"), { recursive: true });
      const rulesDir = path.join(tmpRepo, ".zenshi", "rules");
      fs.mkdirSync(rulesDir, { recursive: true });
      fs.writeFileSync(path.join(rulesDir, "01-short.md"), "# Short Rule\nUse strict TS.\n", "utf8");
      fs.writeFileSync(
        path.join(rulesDir, "02-huge.md"),
        Array.from({ length: 450 }, (_, i) => `Line ${i}: rule detail text padding to exceed 24KB limit.`).join("\n"),
        "utf8",
      );

      // Add a workspace internal skill (slash: false)
      const internalDir = path.join(tmpRepo, ".zenshi", "skills", "bg-monitor");
      fs.mkdirSync(internalDir, { recursive: true });
      fs.writeFileSync(
        path.join(internalDir, "SKILL.md"),
        "---\nname: bg-monitor\ndescription: Internal background stall detector.\ninvoke: internal\n---\nInternal body.\n",
        "utf8",
      );

      const loader = new SkillLoader({
        cwd: tmpRepo,
        globalDir: tmpGlobal,
        builtinSkillsDir: resolveDefaultBuiltinSkillsDir(),
      });

      const slashCommands = loader.listSlashCommands().map((c) => c.command);
      expect(slashCommands).toEqual(
        expect.arrayContaining([
          "/grill-me",
          "/swarm",
          "/ui-craft",
          "/plan",
          "/workflow",
          "/theme",
          "/plugin",
          "/ui",
          "/learn",
        ]),
      );
      expect(slashCommands).not.toContain("/bg-monitor");

      // Internal skill blocked for both model and slash triggers, allowed for explicit host trigger
      expect(() => loader.activateSkill("bg-monitor", { trigger: "model" })).toThrow(SkillLoaderError);
      expect(() => loader.activateSkill("/bg-monitor", { trigger: "slash" })).toThrow(SkillLoaderError);
      const explicitAct = loader.activateSkill("bg-monitor", { trigger: "explicit" });
      expect(explicitAct.body.trim()).toBe("Internal body.");

      // Disk rules loaded with 24 KB truncation + global budget downgrade
      const loadedRules = loader.loadBudgetedRules({ globalTokenBudget: 200 });
      expect(loadedRules.entries).toHaveLength(2);
      expect(loadedRules.entries[0]?.mode).toBe("inline");
      expect(loadedRules.entries[1]?.mode).toBe("pointer");

      // Reload clears cached bodies
      expect(loader.isBodyLoaded("bg-monitor")).toBe(true);
      loader.reload();
      expect(loader.isBodyLoaded("bg-monitor")).toBe(false);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
      fs.rmSync(tmpGlobal, { recursive: true, force: true });
    }
  });
});
