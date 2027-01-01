# Zenshi Skills, Progressive Disclosure & Hooks Guide

Zenshi ships with 9 built-in skills and a deterministic progressive-disclosure loader (`@zenshi/skills`) designed to deliver rich domain workflows without blowing up the base system prompt budget.

---

## Built-In Skills (9 Canonical Skills)

Built-in skills live under `skills/` and are explicitly registered in `BUILTIN_SKILL_NAMES` (never blind-scanned):

| Skill Directory | Slash Command | Invoke Mode | Purpose |
| --- | --- | --- | --- |
| `grill-me` | `/grill-me` | `auto` | Structured requirements interrogation (`GrillMeSession`) turning ambiguous asks into a concise decision brief before coding |
| `swarm` | `/swarm` | `user-only` | Multi-agent parallel coordination using a shared message board and isolated git worktrees |
| `zenshi-ui-craft` | `/ui-craft` | `auto` | 4-layer anti-slop UI engineering harness: DTCG `tokens.json`, 6 archetypes, 7 layout primitives, 20-rule linter gate, and optional 3-viewport Playwright audit |
| `plan` | `/plan` | `auto` | Strict read-only codebase exploration (`PlanSession` + `assertPlanReadOnlyTool`) producing a validated DAG task plan (`validatePlanDag`) |
| `workflow` | `/workflow` | `auto` | Deterministic multi-stage fan-out and fan-in agent orchestration pipelines |
| `theme` | `/theme` | `auto` | JSONC theme design and WCAG 2.2 AA contrast validation |
| `plugin-dev` | `/plugin` | `user-only` | Scaffolding, manifest validation, testing, and `.lpkg` packaging for local and registry plugins |
| `generative-ui` | `/ui` | `auto` | Self-contained sandboxed HTML micro-widgets synchronized to active design tokens |
| `learn-memory` | `/learn` (alias `/memory`) | `auto` | Cross-session memory curation and durable repository rules gated by `MemoryCurationGate` with unified diff preview and explicit user confirmation |

---

## 4-Layer Progressive Disclosure Architecture

Rather than dumping every skill manual into turn 1, `@zenshi/skills` enforces strict layered loading so the base system prompt + core tools + skill catalog stays under `1,000` tokens (`COMBINED_BASE_TOKEN_LIMIT`):

| Layer | Loaded When | Budget / Guarantee | Contents |
| --- | --- | --- | --- |
| **Layer 0 — Core Kernel** | Always (prefix-cached) | `CORE_BASE_PROMPT_TOKENS` (checked against `measureBasePromptBudget()` in tests) | `BASE_SYSTEM_PROMPT` + 4 core primitive tool schemas (`read`, `write`, `edit`, `bash`) |
| **Layer 1 — Skill Index** | When entries fit | Layer 0 + Layer 1 `< 1,000` estimated tokens | Frontmatter `name` + concise one-line `description` (`renderSkillIndex()`) |
| **Layer 2 — Skill Body** | On slash command or auto-match | `<= 2,000` tokens recommended (`DEFAULT_SKILL_BODY_TOKEN_LIMIT`) | Active `SKILL.md` workflow instructions injected for the current turn |
| **Layer 3 — Targeted References** | On demand during active step | Loaded per sub-task only | Deep specs inside `skills/<name>/references/*.md` (for example `archetypes.md`, `tokens-schema.md`, `anti-patterns.md`) |

`renderSkillIndex()` considers eligible skills in discovery order. It skips entries that exceed the remaining budget and adds an overflow note only if it fits. Omitted skills stay available through their enabled slash commands. If the core already reaches the configured limit, the index is empty and `budget.withinBudget` is false.

Supplementary executable tooling (validators, linters, audit scripts) runs as tools or commands outside the prompt context so zero source boilerplate consumes context tokens.

### 5-Level Discovery Priority & Rule Budgeting

`discoverSkillsAndRules()` resolves skills and repository rule files deterministically from highest to lowest precedence (recording overrides cleanly in `OverriddenSkillRecord`):

1. Explicit CLI/runtime overrides
2. Nearest workspace `.zenshi/skills/` & `.zenshi/rules/` walking upward to git root
3. User global `~/.zenshi/skills/` & `~/.zenshi/rules/`
4. Plugin-contributed skills/rules declared in `zenshi-plugin.json`
5. Built-in skills (`BUILTIN_SKILL_NAMES`)

Repository rule files are individually capped at `24 KB` on clean line boundaries (`DEFAULT_RULE_FILE_MAX_BYTES = 24_000`) and globally budgeted at `20,000` tokens (`DEFAULT_GLOBAL_RULES_TOKEN_BUDGET`). Rules beyond the inline budget automatically downgrade to lightweight path pointers (`PointerBudgetedRule`) so the agent can `read` them only when relevant.

---

## Authoring a Custom Skill

Create a directory containing `SKILL.md` inside `<repo>/.zenshi/skills/<skill-name>/` (project-scoped) or `~/.zenshi/skills/<skill-name>/` (user-scoped):

```markdown
---
name: api-review
description: Audit HTTP route handlers for auth, validation, and idempotency gaps.
invoke: auto
slash: true
allowedTools:
  - read
metadata:
  category: security
  command: api-review
---

# API Route Review

1. Read changed route handlers and schema definitions first.
2. Check authentication middleware, input validation, and error status mapping.
3. Report findings grouped by severity with exact file paths and line ranges.
```

**Frontmatter tips:**
- Keep `description` to one crisp sentence (it appears in Layer 1 on every session).
- Use `invoke: user-only` for high-impact workflows that should only run when explicitly invoked by slash command.
- Keep heavy templates or long checklists in `references/*.md` and link to them from `SKILL.md` so Layer 2 stays compact.

---

## Authoring Lifecycle Hooks

`@zenshi/skills`'s `HookRunner` dispatches external command hooks across 6 lifecycle events:

- `SessionStart`
- `PreToolUse` (supports regex `matcher` against `toolName`)
- `PostToolUse` (supports regex `matcher` against `toolName`)
- `PreInvocation`
- `PostInvocation`
- `Stop`

### Example `hooks.json`

```json
{
  "PreToolUse": [
    {
      "matcher": "^bash$",
      "hooks": [
        {
          "type": "command",
          "command": "node",
          "args": ["./scripts/guard-shell.mjs"],
          "timeoutMs": 3000,
          "failMode": "fail-closed"
        }
      ]
    }
  ],
  "PostToolUse": [
    {
      "matcher": "^(write|edit)$",
      "hooks": [
        {
          "type": "command",
          "command": "node",
          "args": ["./scripts/post-edit-check.mjs"],
          "timeoutMs": 5000,
          "failMode": "fail-open"
        }
      ]
    }
  ]
}
```

### Hook Stdin / Stdout Contract & Trust Levels

- **Stdin JSON (`HookStdinPayload`):** Receives `event`, `sessionId`, `cwd`, `timestamp`, plus optional `toolName`, `toolInput`, `toolOutput`, `toolError`, `skillName`, `stopReason`, and `turnNumber`.
- **Stdout JSON (`HookStdoutResponse`):** Returns optional `decision` (`"allow"`, `"deny"`, `"block"`, `"continue"`, `"stop"`), `reason`, `additionalContext`, `updatedToolInput`, or `continuePrompt`.
- **Trust & Fail Mode (`resolveHookFailMode`):** Hooks carry a `trustLevel` (`"user"`, `"workspace"`, `"policy"`, `"security"`). Policy and security hooks default to `fail-closed` so errors or timeouts never silently bypass protection; user/workspace hooks default to `fail-open` unless `failMode: "fail-closed"` is explicitly set.
