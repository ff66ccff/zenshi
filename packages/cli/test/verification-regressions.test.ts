import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTokenUsage } from "@zenshi/ai";
import type { StreamGeneratorFn } from "@zenshi/core";
import {
  McpClientManager,
  resolveStdioSpawnSpec,
} from "../../../bundles/mcp-client/src/index.js";
import { parseSkillDocument } from "../../skills/src/index.js";
import { createOrchestrationToolset } from "../src/orchestration-tools.js";
import {
  createAgentSession,
  type SubagentTelemetrySnapshot,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeWorkDir(prefix = "zenshi-reg-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeToolCallEnd(id: string, name: string, args: Readonly<Record<string, unknown>>) {
  return {
    type: "tool_call_end" as const,
    id,
    name,
    argumentsJson: JSON.stringify(args),
    arguments: args,
  };
}

describe("Verification regressions: Swarm add, deferred tools, plan bash lock, hooks & MCP", () => {
  it.each([
    { override: "none", subagent: "high", expected: "none" },
    { override: "max", subagent: undefined, expected: "max" },
    { override: undefined, subagent: "high", expected: "high" },
    { override: undefined, subagent: undefined, expected: "low" },
  ] as const)("forwards swarm reasoning effort to the worker request ($expected)", async ({
    override,
    subagent,
    expected,
  }) => {
    const cwd = makeWorkDir();
    let finish!: (status: string) => void;
    const completed = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const requests: Array<string | undefined> = [];
    const handle = createOrchestrationToolset({
      cwd,
      parentSessionId: "swarm-effort",
      getModel: () => "test-model",
      getReasoningEffort: () => "low",
      getSubagentReasoningEffort: () => subagent,
      searchTools: [],
      onSubagentUpdate: ({ status }) => {
        if (status === "done" || status === "error") finish(status);
      },
      streamFn: async function* (req) {
        requests.push(req.reasoningEffort);
        yield { type: "text_delta", text: "Done" };
        yield { type: "done", stopReason: "end_turn", usage: createTokenUsage({ input: 1, output: 1 }) };
      },
    });
    try {
      const swarm = handle.tools.find((t) => t.schema.name === "swarm")!;
      const result = await swarm.execute(
        {
          action: "add",
          name: "review",
          brief: "Review",
          ...(override !== undefined ? { reasoningEffort: override } : {}),
        },
        { cwd },
      );
      expect(result.isError).toBe(false);
      expect(await completed).toBe("done");
      expect(requests).toEqual([expected]);
      expect(swarm.schema.parameters.properties.reasoningEffort?.enum).toEqual([
        "none", "low", "medium", "high", "xhigh", "max",
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it("executes Swarm action:add via createAgentSession and persists coordinator + worker roster", async () => {
    const cwd = makeWorkDir("zenshi-swarm-reg-");
    const homeDir = makeWorkDir("zenshi-swarm-home-");
    const swarmEvents: unknown[] = [];
    const subagentEvents: SubagentTelemetrySnapshot[] = [];

    const mockStream: StreamGeneratorFn = async function* (req) {
      const sysStr = typeof req.system === "string" ? req.system : JSON.stringify(req.system ?? "");
      const isSwarmWorker = sysStr.includes("swarm worker");
      const hasToolResult = req.messages.some((m) => m.role === "tool");

      if (!isSwarmWorker) {
        if (!hasToolResult) {
          yield makeToolCallEnd("tc_sw_add", "swarm", {
            action: "add",
            name: "w1",
            brief: "Post hello on the board and finish",
            workspace: "inherit",
          });
          yield {
            type: "done",
            stopReason: "tool_use",
            usage: createTokenUsage({ input: 80, output: 20 }),
          };
          return;
        }
        yield { type: "text_delta", text: "Swarm worker w1 launched." };
        yield {
          type: "done",
          stopReason: "end_turn",
          usage: createTokenUsage({ input: 100, output: 15 }),
        };
        return;
      }

      if (!hasToolResult) {
        yield makeToolCallEnd("tc_w1_post", "post_message", {
          body: "[done] w1 reporting from board",
        });
        yield {
          type: "done",
          stopReason: "tool_use",
          usage: createTokenUsage({ input: 60, output: 15 }),
        };
        return;
      }
      yield { type: "text_delta", text: "Worker w1 completed task." };
      yield {
        type: "done",
        stopReason: "end_turn",
        usage: createTokenUsage({ input: 70, output: 12 }),
      };
    };

    const handle = await createAgentSession({
      cwd,
      homeDir,
      streamFn: mockStream,
      enableSearchTools: true,
      enableOrchestrationTools: true,
      onSwarmUpdate: (ev) => swarmEvents.push(ev),
      onSubagentUpdate: (ev) => subagentEvents.push(ev),
    });

    const summary = await handle.prompt("Please spawn a swarm worker w1");
    expect(summary.finalText).toContain("Swarm worker w1 launched.");

    // Wait briefly for asynchronous worker execution to settle
    for (let i = 0; i < 60; i += 1) {
      if (subagentEvents.some((s) => s.id.startsWith("swarm_w1_") && s.status === "done")) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(swarmEvents.length).toBeGreaterThan(0);
    expect(subagentEvents.some((s) => s.id.startsWith("swarm_w1_"))).toBe(true);

    const membersPath = path.join(cwd, ".zenshi", "swarm", "members.json");
    expect(fs.existsSync(membersPath)).toBe(true);
    const membersJson = JSON.parse(fs.readFileSync(membersPath, "utf8")) as {
      members: Record<string, { name: string; state?: string; status?: string }>;
    };
    expect(Object.keys(membersJson.members)).toContain("w1");

    await handle.close();
  });

  it("keeps initial active toolset at 12 core tools (including update_steps, update_focus & memory), dynamically activates deferred tools via tool_search, and preserves frozen prefixHash", async () => {
    const cwd = makeWorkDir("zenshi-defer-reg-");
    const homeDir = makeWorkDir("zenshi-defer-home-");
    const seenToolCounts: number[] = [];
    const seenToolLists: string[][] = [];

    const mockStream: StreamGeneratorFn = async function* (req) {
      const names = (req.tools ?? []).map((t) => t.name);
      seenToolCounts.push(names.length);
      seenToolLists.push(names);
      const hasToolResult = req.messages.some((m) => m.role === "tool");
      if (!hasToolResult) {
        yield makeToolCallEnd("tc_search_nb", "tool_search", { query: "notebook_edit" });
        yield {
          type: "done",
          stopReason: "tool_use",
          usage: createTokenUsage({ input: 90, output: 15 }),
        };
        return;
      }
      yield { type: "text_delta", text: "Notebook tool activated." };
      yield {
        type: "done",
        stopReason: "end_turn",
        usage: createTokenUsage({ input: 110, output: 10 }),
      };
    };

    const handle = await createAgentSession({
      cwd,
      homeDir,
      streamFn: mockStream,
      enableSearchTools: true,
      enableOrchestrationTools: true,
      enableKnowledgeTools: true,
      enableWebTools: true,
      enableMcpTools: true,
    });

    const before = handle.getContextBreakdown();
    expect(before.toolCount).toBe(12);
    expect(before.deferredToolCount).toBeGreaterThanOrEqual(17);
    const hashBefore = before.prefixHash;

    await handle.prompt("Find the tool for editing ipynb cells");

    expect(seenToolCounts[0]).toBe(12);
    expect(seenToolLists[0]).toContain("update_steps");
    expect(seenToolLists[0]).toContain("update_focus");
    expect(seenToolLists[0]).toContain("memory");
    expect(seenToolLists[0]).not.toContain("notebook_edit");
    expect(seenToolLists[1]).toContain("notebook_edit");

    const after = handle.getContextBreakdown();
    expect(after.prefixHash).toBe(hashBefore);
    expect(after.toolCount).toBeGreaterThan(12);

    // Verify local diagnostic slash commands execute with 0 LLM turns
    const mcpDiag = await handle.prompt("/mcp");
    expect(mcpDiag.turns).toBe(0);
    expect(mcpDiag.finalText).toContain("MCP Runtime Status:");

    const hooksDiag = await handle.prompt("/hooks");
    expect(hooksDiag.turns).toBe(0);
    expect(hooksDiag.finalText).toContain("Lifecycle Hooks");

    const doctorDiag = await handle.prompt("/doctor");
    expect(doctorDiag.turns).toBe(0);
    expect(doctorDiag.finalText).toContain("Zenshi Diagnostics (/doctor):");

    await handle.close();
  });

  it("physically blocks mutating bash commands during /plan read-only mode while allowing read-only inspection", async () => {
    const cwd = makeWorkDir("zenshi-plan-bash-");
    const homeDir = makeWorkDir("zenshi-plan-home-");
    const pwnFile = path.join(cwd, "should-not-exist.txt");

    const mockStream: StreamGeneratorFn = async function* (req) {
      const hasToolResult = req.messages.some((m) => m.role === "tool");
      if (!hasToolResult) {
        yield makeToolCallEnd("tc_mut_bash", "bash", {
          command: `echo hacked > "${pwnFile}"`,
        });
        yield {
          type: "done",
          stopReason: "tool_use",
          usage: createTokenUsage({ input: 50, output: 10 }),
        };
        return;
      }
      const lastMsg = req.messages[req.messages.length - 1];
      yield {
        type: "text_delta",
        text: `Plan result: ${typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content)}`,
      };
      yield {
        type: "done",
        stopReason: "end_turn",
        usage: createTokenUsage({ input: 70, output: 15 }),
      };
    };

    const handle = await createAgentSession({
      cwd,
      homeDir,
      streamFn: mockStream,
    });

    const res = await handle.prompt("/plan Inspect repository and propose plan");
    expect(fs.existsSync(pwnFile)).toBe(false);
    expect(res.finalText).toContain("physically blocked during /plan");

    await handle.close();
  });

  it("parses extended SKILL.md frontmatter (context: fork, allowed-tools, argument-hint) and dispatches UserPromptSubmit/PreInvocation/PostInvocation hooks", async () => {
    const parsed = parseSkillDocument(
      [
        "---",
        "name: deep-audit",
        "description: Forked skill audit",
        "context: fork",
        "agent: Explore",
        "allowed-tools: Read, Grep, Glob",
        'argument-hint: "[module]"',
        "user-invocable: true",
        "---",
        "Audit target: $ARGUMENTS",
      ].join("\n"),
      "/virtual/deep-audit/SKILL.md",
    );
    expect(parsed.frontmatter.name).toBe("deep-audit");
    expect(parsed.frontmatter.context).toBe("fork");
    expect(parsed.frontmatter.agent).toBe("Explore");
    expect(parsed.frontmatter.argumentHint).toBe("[module]");

    const cwd = makeWorkDir("zenshi-hooks-reg-");
    const homeDir = makeWorkDir("zenshi-hooks-home-");
    const zenshiDir = path.join(cwd, ".zenshi");
    const skillDir = path.join(zenshiDir, "skills", "ping-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        "name: ping-skill",
        "description: Ping test skill",
        "slashCommand: /pingskill",
        "context: fork",
        "---",
        "Execute ping skill body.",
      ].join("\n"),
      "utf8",
    );

    const hookLogFile = path.join(cwd, "hook-events.log");
    const hookScript = path.join(cwd, "record-hook.mjs");
    fs.writeFileSync(
      hookScript,
      [
        'import fs from "node:fs";',
        'let raw = "";',
        'process.stdin.on("data", (c) => (raw += c));',
        'process.stdin.on("end", () => {',
        "  const j = JSON.parse(raw);",
        `  fs.appendFileSync(${JSON.stringify(hookLogFile)}, j.event + "\\n", "utf8");`,
        '  process.stdout.write(JSON.stringify({ continue: true }));',
        "});",
      ].join("\n"),
      "utf8",
    );
    const cmd = `node "${hookScript}"`;
    fs.writeFileSync(
      path.join(zenshiDir, "hooks.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: cmd }] }],
          UserPromptSubmit: [{ hooks: [{ type: "command", command: cmd }] }],
          PreInvocation: [{ hooks: [{ type: "command", command: cmd }] }],
          PostInvocation: [{ hooks: [{ type: "command", command: cmd }] }],
        },
      }),
      "utf8",
    );

    const mockStream: StreamGeneratorFn = async function* () {
      yield { type: "text_delta", text: "Skill executed." };
      yield {
        type: "done",
        stopReason: "end_turn",
        usage: createTokenUsage({ input: 40, output: 10 }),
      };
    };

    const handle = await createAgentSession({
      cwd,
      homeDir,
      streamFn: mockStream,
      enableSkills: true,
      enableLifecycleHooks: true,
    });

    await handle.prompt("/pingskill");
    await new Promise((r) => setTimeout(r, 250));

    const events = fs.readFileSync(hookLogFile, "utf8").trim().split(/\r?\n/);
    expect(events).toContain("SessionStart");
    expect(events).toContain("UserPromptSubmit");
    expect(events).toContain("PreInvocation");
    expect(events).toContain("PostInvocation");

    await handle.close();
  });

  it("resolves Windows .cmd shims safely via resolveStdioSpawnSpec and isolates per-server failures in connectAllSettled", async () => {
    const fakeBinDir = makeWorkDir("zenshi-win-bin-");
    const fakeNpxCmd = path.join(fakeBinDir, "npx.cmd");
    fs.writeFileSync(fakeNpxCmd, "@echo off\r\n", "utf8");

    const spec = resolveStdioSpawnSpec(
      "npx",
      ["-y", "@modelcontextprotocol/server-filesystem", "D:/proj"],
      { PATH: fakeBinDir },
    );
    if (process.platform === "win32") {
      expect(spec.file.toLowerCase()).toContain("cmd.exe");
      expect(spec.windowsVerbatimArguments).toBe(true);
      expect(spec.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    }

    const goodServerScript = path.join(fakeBinDir, "good-mcp.mjs");
    fs.writeFileSync(
      goodServerScript,
      [
        'import readline from "node:readline";',
        "const rl = readline.createInterface({ input: process.stdin });",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.id === undefined) return;",
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "good", version: "1.0.0" } } }) + "\\n");',
        '  } else if (msg.method === "tools/list") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", description: "Ping tool", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");',
        '  } else if (msg.method === "resources/list") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { resources: [{ uri: "memo://greeting", name: "Greeting", mimeType: "text/plain" }] } }) + "\\n");',
        '  } else if (msg.method === "resources/read") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { contents: [{ uri: msg.params.uri, mimeType: "text/plain", text: "Hello from MCP resource" }] } }) + "\\n");',
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );

    const mgr = new McpClientManager({ name: "test", version: "0.1.0" });
    const settled = await mgr.connectAllSettled({
      mcpServers: {
        broken: {
          transport: "stdio",
          command: process.execPath,
          args: ["-e", "process.exit(1)"],
        },
        healthy: {
          transport: "stdio",
          command: process.execPath,
          args: [goodServerScript],
        },
      },
    });

    expect(settled.connected).toEqual(["healthy"]);
    expect(Object.keys(settled.errors)).toEqual(["broken"]);
    const tools = await mgr.toCoreTools();
    expect(tools.map((t) => t.schema.name)).toEqual(["mcp_healthy_ping"]);

    const healthyClient = mgr.getClient("healthy")!;
    const resources = await healthyClient.listResources();
    expect(resources[0]?.uri).toBe("memo://greeting");
    const readRes = await healthyClient.readResource("memo://greeting");
    expect(readRes.contents[0]?.text).toBe("Hello from MCP resource");

    await mgr.dispose();
  });
});
