import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BASH_TOOL_SCHEMA, measureBasePromptBudget } from "@zenshi/core";
import { I18nProvider } from "../src/renderer/lib/i18n.js";
import { ChatCanvas } from "../src/renderer/components/chat/ChatCanvas.js";
import type { ChatMessage, SessionDetail } from "../src/shared/contracts.js";

function renderCanvas(
  messages: readonly ChatMessage[],
  status: "working" | "done" = "done",
  mode: "zh-CN" | "en-US" = "zh-CN",
  streamerMode = false,
): string {
  const session: SessionDetail = {
    summary: {
      id: "s-parity",
      projectId: "",
      title: "Parity test",
      cwd: "/repo",
      model: "group/smart",
      groupId: "group/smart",
      reasoningEffort: "medium",
      status,
      unreadCount: 0,
      messageCount: messages.length,
      leafId: messages[messages.length - 1]?.id ?? null,
      branchCount: 1,
      updatedAt: Date.now(),
      contextUsedTokens: 0,
      contextWindowTokens: 128000,
      cacheHitRatePct: 0,
      estimatedCostUsd: 0,
    },
    messages: [...messages],
    queuedTurns: [],
    branches: [],
  };
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      { mode },
      createElement(ChatCanvas, {
        session,
        streamerMode,
        conversationWidth: "760px",
        resolvedTheme: "light",
        savedScrollTop: 0,
        onScrollPositionChange: () => {},
        onForkMessage: () => {},
        onOpenArtifact: () => {},
        onCancelQueued: () => {},
        onReorderQueued: () => {},
        onQuickPrompt: () => {},
      }),
    ),
  );
}

describe("Live thinking and tool activity (#99)", () => {
  const now = 1_800_000_000_000;
  const assistant = {
    id: "reply", role: "assistant", parentId: null, content: "", createdAt: now - 161_000,
  } as const;
  const read = {
    id: "read", name: "read", argsJson: JSON.stringify({ path: "src/index.ts" }),
    argsSummary: "", status: "done", startedAt: now - 8000, durationMs: 5000,
  } as const;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("times initial waiting and the current thinking segment without capping long waits", () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    expect(renderCanvas([assistant], "working", "en-US")).toContain("Thinking (161s)");
    const message: ChatMessage = {
      ...assistant,
      segments: [{
        id: "thought", kind: "thinking", startedAt: now - 7200,
        thinking: "**Earlier action**\n- **Checking the imports**",
      }],
    };
    const live = renderCanvas([message], "working");
    expect(live).toContain("正在思考（7 秒）");
    expect(live).toContain("· Checking the imports");
    expect(live).not.toContain("· Earlier action");
    expect(renderCanvas([message], "working", "zh-CN", true)).not.toContain("· Checking the imports");
  });

  it("uses the last finish in a parallel batch, even without model thinking deltas", () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    const message = {
      ...assistant,
      toolCalls: [
        read,
        { ...read, id: "other", argsJson: JSON.stringify({ path: "older.ts" }),
          startedAt: now - 6000, durationMs: 1000 },
      ],
    };
    const live = renderCanvas([message], "working");
    expect(live).toContain("正在思考（3 秒）");
    expect(live).toContain("· 读取 index.ts");
    expect(live).not.toContain("older.ts");
    expect(renderCanvas([message], "working", "zh-CN", true)).not.toContain("index.ts");
    expect(renderCanvas([message], "done")).not.toContain("正在思考");
    expect(renderCanvas([{ ...message, content: "Done" }], "working")).not.toContain("正在思考");
  });

  it("shows the active file inside the existing group and suppresses it in streamer mode", () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    const message: ChatMessage = {
      ...assistant,
      toolCalls: [read, {
        ...read, id: "edit", name: "edit", status: "running",
        argsJson: JSON.stringify({ path: "src\\widget.ts", newText: "private draft" }),
      }],
    };
    const live = renderCanvas([message], "working");
    expect(live).toContain("正在编辑文件… widget.ts");
    expect(live).not.toContain("private draft");
    expect(live).not.toContain("正在思考");
    expect(renderCanvas([message], "working", "zh-CN", true)).not.toContain("widget.ts");
  });

  it("bounds search details and keeps incomplete arguments out of the collapsed row", () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    const search = {
      ...read, name: "grep", status: "running", argsSummary: "unstructured fallback",
    } as const;
    const pattern = "x".repeat(74) + "🔎" + "unshown";
    const live = renderCanvas([{
      ...assistant, toolCalls: [{ ...search, argsJson: JSON.stringify({ pattern }) }],
    }], "working", "en-US");
    expect(live).toContain("Searching " + "x".repeat(74) + "…");
    expect(live).not.toContain("unshown");
    const partial = renderCanvas([{
      ...assistant, toolCalls: [{ ...search, argsJson: "{" }],
    }], "working");
    expect(partial).not.toContain("unstructured fallback");
    expect(partial).not.toContain("正在思考");
  });

  it("never copies a failed command or its output into the thinking label", () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    const message: ChatMessage = {
      ...assistant,
      toolCalls: [read, {
        ...read, id: "check", name: "bash", status: "error", durationMs: 6000,
        argsJson: JSON.stringify({ command: "pytest --filter internal" }), output: "diagnostics",
      }],
    };
    const live = renderCanvas([message], "working", "en-US");
    expect(live).toContain("· Bash failed");
    expect(live).not.toContain("--filter");
    expect(live).not.toContain("diagnostics");
  });
});

describe("Execution stream, command summary, tool-group, timer & Steps behavior", () => {
  it("exposes toolSummary on bash schema while keeping core prompt budget under 1000 tokens", () => {
    const props = BASH_TOOL_SCHEMA.parameters["properties"] as Record<string, unknown>;
    expect(props["toolSummary"]).toBeTruthy();
    const budget = measureBasePromptBudget();
    expect(budget.withinBudget).toBe(true);
    expect(budget.totalTokens).toBeLessThan(1000);
  });

  it("renders standalone bash with clean toolSummary, no verb/$ prefix, and no settled right-side duration", () => {
    const now = Date.now();
    const html = renderCanvas(
      [
        { id: "u1", parentId: null, role: "user", content: "Check services", createdAt: now - 9000 },
        {
          id: "a1",
          parentId: "u1",
          role: "assistant",
          content: "先检查服务。",
          createdAt: now - 8000,
          toolCalls: [
            {
              id: "tc-bash-1",
              name: "bash",
              argsSummary: "",
              argsJson: JSON.stringify({
                command: "$ErrorActionPreference='SilentlyContinue' Get-Service",
                toolSummary: "检查系统服务状态",
              }),
              status: "done",
              startedAt: now - 7500,
              durationMs: 7200,
              output: "OK",
            },
          ],
          segments: [
            { id: "s1", kind: "text", content: "先检查服务。" },
            { id: "s2", kind: "tools", toolCallIds: ["tc-bash-1"] },
          ],
        },
      ],
      "working",
    );

    expect(html).toContain("检查系统服务状态");
    expect(html).not.toContain("执行命令 $");
    expect(html).not.toContain("$ErrorActionPreference");
    expect(html).not.toContain("7.2s");
    expect(html).not.toContain('data-testid="tool-group-collapsible"');
  });

  it("groups single non-terminal tool into ToolGroupCollapsible and hides elapsed timer once settled", () => {
    const now = Date.now();
    const htmlLive = renderCanvas(
      [
        { id: "u1", parentId: null, role: "user", content: "Inspect", createdAt: now - 9000 },
        {
          id: "a1",
          parentId: "u1",
          role: "assistant",
          content: "",
          createdAt: now - 8000,
          toolCalls: [
            {
              id: "tc-read-done",
              name: "read",
              argsSummary: "src/index.ts",
              argsJson: JSON.stringify({ path: "src/index.ts" }),
              status: "done",
              startedAt: now - 6000,
              durationMs: 1400,
              output: "export {};",
            },
            {
              id: "tc-edit-run",
              name: "edit",
              argsSummary: "src/index.ts",
              argsJson: JSON.stringify({ path: "src/index.ts" }),
              status: "running",
              startedAt: now - 2500,
            },
          ],
          segments: [
            { id: "s1", kind: "tools", toolCallIds: ["tc-read-done"] },
            { id: "s-mid", kind: "text", content: "继续编辑文件。" },
            { id: "s2", kind: "tools", toolCallIds: ["tc-edit-run"] },
          ],
        },
      ],
      "working",
    );

    // Settled single read collapses into ToolGroupCollapsible without elapsed timer;
    // running edit collapses into ToolGroupCollapsible WITH live elapsed timer.
    expect(htmlLive).toContain("已探索文件");
    expect(htmlLive).toContain("正在编辑文件…");
    const elapsedMatches = htmlLive.match(/data-testid="tool-group-elapsed"/g) ?? [];
    expect(elapsedMatches.length).toBe(1);
  });

  it("collapses even a 1-tool settled turn into worked-summary-group with integer duration and collapses Steps on completion while expanding Steps while running", () => {
    const now = Date.now();
    const messages: ChatMessage[] = [
      { id: "u1", parentId: null, role: "user", content: "Run checklist", createdAt: now - 29_000 },
      {
        id: "a1",
        parentId: "u1",
        role: "assistant",
        content: "All done.",
        createdAt: now - 28_000,
        toolCalls: [
          {
            id: "tc-steps",
            name: "update_steps",
            argsSummary: "",
            argsJson: JSON.stringify({
              steps: [
                { title: "Inspect config", status: "done" },
                { title: "Apply patch", status: "in_progress" },
                { title: "Run verification", status: "pending" },
              ],
            }),
            status: "done",
            startedAt: now - 27_000,
            durationMs: 10,
          },
          {
            id: "tc-bash-only",
            name: "bash",
            argsSummary: "",
            argsJson: JSON.stringify({ command: "pnpm test", toolSummary: "Run test suite" }),
            status: "done",
            startedAt: now - 26_000,
            durationMs: 7200,
            output: "PASS",
          },
        ],
        segments: [
          { id: "s1", kind: "tools", toolCallIds: ["tc-steps", "tc-bash-only"] },
          { id: "s2", kind: "text", content: "All done." },
        ],
      },
    ];

    // While running: Steps card is expanded by default
    const liveHtml = renderCanvas(messages, "working");
    expect(liveHtml).toContain('data-testid="step-plan-chip" aria-expanded="true"');

    // After turn finishes: Steps collapses to compact chip, and single-tool turn collapses into `已工作 7s` (integer seconds)
    const settledHtml = renderCanvas(messages, "done");
    expect(settledHtml).toContain('data-testid="worked-summary-group"');
    expect(settledHtml).toContain("已工作 7s");
    expect(settledHtml).not.toContain("已工作 7.2s");
    expect(settledHtml).toContain('data-testid="step-plan-chip" aria-expanded="false"');
  });
});
