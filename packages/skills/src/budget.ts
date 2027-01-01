/**
 * Deterministic token estimation, combined Layer 0 + Layer 1 budget checking,
 * and per-file / global rule budgeting with graceful pointer downgrade.
 */

/**
 * Baseline token footprint of `@zenshi/core`'s base system prompt + 4 core
 * primitive tool schemas (`read`, `write`, `edit`, `bash`). Checked against
 * measureBasePromptBudget() in tests to avoid a runtime dependency on core.
 */
export const CORE_BASE_PROMPT_TOKENS = 692;

/**
 * Hard ceiling (in estimated tokens) for Layer 0 (core base prompt + 4 tools)
 * combined with Layer 1 (compact skill index catalog).
 */
export const COMBINED_BASE_TOKEN_LIMIT = 1000;

/** Per-rule file size cap (24 KB), enforced strictly on line boundaries. */
export const DEFAULT_RULE_FILE_MAX_BYTES = 24_000;

/** Global inline rules token budget before downgrading remaining rules to path pointers. */
export const DEFAULT_GLOBAL_RULES_TOKEN_BUDGET = 20_000;

/** Recommended Layer 2 token ceiling for a single activated skill body. */
export const DEFAULT_SKILL_BODY_TOKEN_LIMIT = 2_000;

/**
 * Deterministic conservative token estimator aligned with `@zenshi/core`
 * (`estimatePromptTokens`) and `scripts/check-token-budget.mjs`.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let cjkChars = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkChars += 1;
    }
  }
  const nonCjk = text.length - cjkChars;
  return Math.ceil(nonCjk / 3.6 + cjkChars * 1.5);
}

export interface CombinedBudgetReport {
  readonly coreBaseTokens: number;
  readonly skillIndexTokens: number;
  readonly totalTokens: number;
  readonly limitTokens: number;
  readonly remainingTokens: number;
  readonly withinBudget: boolean;
}

/**
 * Measure combined Layer 0 (core base prompt + 4 tools) + Layer 1 (skill index)
 * token footprint against the strict `< 1,000` token ceiling.
 */
export function measureCombinedPromptBudget(
  skillIndexText: string,
  coreBaseTokens = CORE_BASE_PROMPT_TOKENS,
  limitTokens = COMBINED_BASE_TOKEN_LIMIT,
): CombinedBudgetReport {
  const skillIndexTokens = estimateTokens(skillIndexText);
  const totalTokens = coreBaseTokens + skillIndexTokens;
  return {
    coreBaseTokens,
    skillIndexTokens,
    totalTokens,
    limitTokens,
    remainingTokens: limitTokens - totalTokens,
    withinBudget: totalTokens < limitTokens,
  };
}

export interface RuleTruncationResult {
  readonly content: string;
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly finalBytes: number;
  readonly keptLines: number;
  readonly omittedLines: number;
}

function sliceUtf8Safe(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  let bytes = 0;
  let endIdx = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    endIdx += ch.length;
  }
  return input.slice(0, endIdx);
}

/**
 * Truncate a single rule file to `maxBytes` (default 24 KB) strictly on line
 * boundaries so lines are never cut mid-sentence or mid-codepoint.
 */
export function truncateRuleToByteLimit(
  content: string,
  maxBytes = DEFAULT_RULE_FILE_MAX_BYTES,
): RuleTruncationResult {
  const normalized = content.replace(/\r\n/g, "\n");
  const originalBytes = Buffer.byteLength(normalized, "utf8");
  const lines = normalized.split("\n");

  if (originalBytes <= maxBytes) {
    return {
      content: normalized,
      truncated: false,
      originalBytes,
      finalBytes: originalBytes,
      keptLines: lines.length,
      omittedLines: 0,
    };
  }

  const noticeTemplate = (omitted: number): string =>
    `\n[... truncated ${omitted} line(s) at ${maxBytes}-byte rule limit]`;
  const maxNoticeBytes = Buffer.byteLength(noticeTemplate(lines.length), "utf8");
  const budgetForBody = Math.max(0, maxBytes - maxNoticeBytes);

  const kept: string[] = [];
  let usedBytes = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const addition = kept.length === 0 ? line : `\n${line}`;
    const addBytes = Buffer.byteLength(addition, "utf8");

    if (usedBytes + addBytes > budgetForBody) {
      break;
    }
    kept.push(line);
    usedBytes += addBytes;
  }

  if (kept.length === 0 && budgetForBody > 0) {
    // Pathological single line exceeding maxBytes: safely slice on UTF-8 boundary.
    const safePrefix = sliceUtf8Safe(lines[0] ?? "", budgetForBody);
    const omitted = Math.max(1, lines.length - 1);
    const notice = noticeTemplate(omitted);
    const combined = `${safePrefix}${notice}`;
    return {
      content: combined,
      truncated: true,
      originalBytes,
      finalBytes: Buffer.byteLength(combined, "utf8"),
      keptLines: 1,
      omittedLines: omitted,
    };
  }

  const omittedLines = lines.length - kept.length;
  const notice = noticeTemplate(omittedLines);
  const combined = `${kept.join("\n")}${notice}`;
  return {
    content: combined,
    truncated: true,
    originalBytes,
    finalBytes: Buffer.byteLength(combined, "utf8"),
    keptLines: kept.length,
    omittedLines,
  };
}

export interface RuleContentInput {
  readonly id: string;
  readonly filePath: string;
  readonly content: string;
}

export interface InlineBudgetedRule {
  readonly mode: "inline";
  readonly id: string;
  readonly filePath: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly omittedLines: number;
  readonly byteSize: number;
  readonly estimatedTokens: number;
}

export interface PointerBudgetedRule {
  readonly mode: "pointer";
  readonly id: string;
  readonly filePath: string;
  readonly pointerLine: string;
  readonly originalTokens: number;
  readonly pointerTokens: number;
  readonly reason: "global-budget-exceeded";
}

export type BudgetedRule = InlineBudgetedRule | PointerBudgetedRule;

export interface RulesBudgetOptions {
  readonly perFileMaxBytes?: number;
  readonly globalTokenBudget?: number;
}

export interface BudgetedRulesResult {
  readonly entries: readonly BudgetedRule[];
  readonly inlineCount: number;
  readonly pointerCount: number;
  readonly totalInlineTokens: number;
  readonly totalPointerTokens: number;
  readonly totalTokens: number;
  readonly globalTokenBudget: number;
  readonly withinInlineBudget: boolean;
}

/**
 * Apply per-file 24 KB line-boundary truncation followed by the global rules
 * token budget, gracefully downgrading overflow rules to compact path pointers.
 */
export function applyRulesBudget(
  rules: readonly RuleContentInput[],
  options: RulesBudgetOptions = {},
): BudgetedRulesResult {
  const perFileMaxBytes = options.perFileMaxBytes ?? DEFAULT_RULE_FILE_MAX_BYTES;
  const globalTokenBudget = options.globalTokenBudget ?? DEFAULT_GLOBAL_RULES_TOKEN_BUDGET;

  const entries: BudgetedRule[] = [];
  let inlineTokens = 0;
  let pointerTokens = 0;
  let inlineCount = 0;
  let pointerCount = 0;

  for (const rule of rules) {
    const truncated = truncateRuleToByteLimit(rule.content, perFileMaxBytes);
    const ruleTokens = estimateTokens(truncated.content);

    if (inlineTokens + ruleTokens <= globalTokenBudget) {
      entries.push({
        mode: "inline",
        id: rule.id,
        filePath: rule.filePath,
        content: truncated.content,
        truncated: truncated.truncated,
        omittedLines: truncated.omittedLines,
        byteSize: truncated.finalBytes,
        estimatedTokens: ruleTokens,
      });
      inlineTokens += ruleTokens;
      inlineCount += 1;
    } else {
      const pointerLine = `- [rule] ${rule.id}: ${rule.filePath} (read on demand)`;
      const pTokens = estimateTokens(pointerLine);
      entries.push({
        mode: "pointer",
        id: rule.id,
        filePath: rule.filePath,
        pointerLine,
        originalTokens: ruleTokens,
        pointerTokens: pTokens,
        reason: "global-budget-exceeded",
      });
      pointerTokens += pTokens;
      pointerCount += 1;
    }
  }

  return {
    entries,
    inlineCount,
    pointerCount,
    totalInlineTokens: inlineTokens,
    totalPointerTokens: pointerTokens,
    totalTokens: inlineTokens + pointerTokens,
    globalTokenBudget,
    withinInlineBudget: inlineTokens <= globalTokenBudget,
  };
}
