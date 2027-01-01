import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  ChatCanvas,
  FOLLOW_BOTTOM_THRESHOLD_PX,
  SCROLL_BOTTOM_BTN_THRESHOLD_PX,
  classifyWheelScrollIntent,
  computeScrollBottomButtonVisible,
  isEditableEventTarget,
  observeUserPromptClamp,
  shouldSuppressProgrammaticScroll,
} from "../src/renderer/components/chat/ChatCanvas.js";
import {
  SwarmTab,
  formatSwarmConcurrencyLabel,
} from "../src/renderer/components/aux-pane/SwarmTab.js";
import { I18nProvider, translateMessage } from "../src/renderer/lib/i18n.js";
import type { SessionDetail, SwarmOverviewSnapshot } from "../src/shared/contracts.js";

function makeSession(): SessionDetail {
  const now = 1_700_000_000_000;
  return {
    summary: {
      id: "sess-88-90",
      title: "Scroll and width test",
      projectId: "proj-1",
      cwd: "D:\\Work",
      createdAt: now,
      updatedAt: now,
      messageCount: 2,
      active: true,
    },
    messages: [
      {
        id: "m1",
        role: "user",
        content: "Check auto-scroll behavior and prose width across viewport sizes.",
        timestamp: now,
      },
      {
        id: "m2",
        role: "assistant",
        content: "First paragraph with prose.\n\n- Bullet one\n- Bullet two\n\n1. Step one\n2. Step two",
        timestamp: now + 10,
      },
    ],
    branches: [],
    queuedTurns: [],
  };
}

function makeSwarm(): SwarmOverviewSnapshot {
  return {
    active: true,
    goal: "Parallel verification",
    members: [
      {
        name: "coordinator",
        role: "Lead",
        state: "working",
        model: "gpt-5.4",
      },
    ],
    threads: [],
    messages: [],
    screenshots: [],
  };
}

describe("Issues #88, #90, #91 regressions", () => {
  it("#88: separates follow (70px) and button (100px) thresholds to prevent flicker", () => {
    expect(FOLLOW_BOTTOM_THRESHOLD_PX).toBe(70);
    expect(SCROLL_BOTTOM_BTN_THRESHOLD_PX).toBe(100);

    expect(
      computeScrollBottomButtonVisible({ following: true, distFromBottom: 200, messageCount: 3 }),
    ).toBe(false);
    expect(
      computeScrollBottomButtonVisible({ following: false, distFromBottom: 85, messageCount: 3 }),
    ).toBe(false);
    expect(
      computeScrollBottomButtonVisible({ following: false, distFromBottom: 100, messageCount: 3 }),
    ).toBe(false);
    expect(
      computeScrollBottomButtonVisible({ following: false, distFromBottom: 101, messageCount: 3 }),
    ).toBe(true);
    expect(
      computeScrollBottomButtonVisible({ following: false, distFromBottom: 300, messageCount: 0 }),
    ).toBe(false);
  });

  it("#88: wheel classifier ignores ctrl pinch, horizontal wheel, and nested scrollable containers", () => {
    const scroller = {
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 1400,
      parentElement: null,
    } as unknown as HTMLElement;

    expect(
      classifyWheelScrollIntent({
        ctrlKey: true,
        deltaX: 0,
        deltaY: -40,
        target: scroller,
        scroller,
      }),
    ).toBe("ignore");

    expect(
      classifyWheelScrollIntent({
        ctrlKey: false,
        deltaX: 60,
        deltaY: -10,
        target: scroller,
        scroller,
      }),
    ).toBe("ignore");

    expect(
      classifyWheelScrollIntent({
        ctrlKey: false,
        deltaX: 0,
        deltaY: -1,
        target: scroller,
        scroller,
      }),
    ).toBe("ignore");

    expect(
      classifyWheelScrollIntent({
        ctrlKey: false,
        deltaX: 0,
        deltaY: -20,
        target: scroller,
        scroller,
      }),
    ).toBe("detach");

    expect(
      classifyWheelScrollIntent({
        ctrlKey: false,
        deltaX: 0,
        deltaY: 20,
        target: scroller,
        scroller,
      }),
    ).toBe("down");

    if (typeof HTMLElement !== "undefined") {
      const outer = document.createElement("div");
      const inner = document.createElement("div");
      outer.appendChild(inner);
      Object.defineProperty(inner, "scrollHeight", { value: 400 });
      Object.defineProperty(inner, "clientHeight", { value: 100 });
      Object.defineProperty(inner, "scrollTop", { value: 50, writable: true });
      inner.style.overflowY = "auto";

      // Inner still has scroll room upward -> ignore outer detach
      expect(
        classifyWheelScrollIntent({
          ctrlKey: false,
          deltaX: 0,
          deltaY: -20,
          target: inner,
          scroller: outer,
        }),
      ).toBe("ignore");

      // Inner at top edge -> outer receives upward wheel and detaches
      inner.scrollTop = 0;
      expect(
        classifyWheelScrollIntent({
          ctrlKey: false,
          deltaX: 0,
          deltaY: -20,
          target: inner,
          scroller: outer,
        }),
      ).toBe("detach");
    }
  });

  it("#88: programmatic scroll suppression guards layout growth and respects recent user intent", () => {
    const target = { top: 1000, createdAt: 100, expiresAt: 320, behavior: "instant" as const };

    expect(
      shouldSuppressProgrammaticScroll({
        scrollTop: 1001,
        target,
        lastUserScrollIntentAt: 50,
        now: 120,
        currentlyFollowing: true,
      }),
    ).toBe("suppress");

    // Layout grew right after pin with no user intent -> repin
    expect(
      shouldSuppressProgrammaticScroll({
        scrollTop: 1050,
        target,
        lastUserScrollIntentAt: 50,
        now: 140,
        currentlyFollowing: true,
      }),
    ).toBe("repin");

    // User scrolled after pin -> do not suppress
    expect(
      shouldSuppressProgrammaticScroll({
        scrollTop: 900,
        target,
        lastUserScrollIntentAt: 110,
        now: 150,
        currentlyFollowing: false,
      }),
    ).toBe("none");

    // Expired target -> do not suppress
    expect(
      shouldSuppressProgrammaticScroll({
        scrollTop: 1000,
        target,
        lastUserScrollIntentAt: 50,
        now: 500,
        currentlyFollowing: true,
      }),
    ).toBe("none");

    // Smooth button scroll does not flicker while animating downward
    const smoothTarget = { top: 1000, createdAt: 100, expiresAt: 750, behavior: "smooth" as const };
    expect(
      shouldSuppressProgrammaticScroll({
        scrollTop: 600,
        target: smoothTarget,
        lastUserScrollIntentAt: 50,
        now: 250,
        currentlyFollowing: true,
      }),
    ).toBe("suppress");
  });

  it("#88: recognizes editable keyboard targets and wires overflowAnchor + ResizeObserver", () => {
    expect(isEditableEventTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableEventTarget({ tagName: "TEXTAREA" } as unknown as EventTarget)).toBe(true);
    expect(isEditableEventTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(isEditableEventTarget({ tagName: "DIV", isContentEditable: false } as unknown as EventTarget)).toBe(false);

    const chatSrc = readFileSync(
      resolve(__dirname, "../src/renderer/components/chat/ChatCanvas.tsx"),
      "utf8",
    );
    expect(chatSrc).toContain("overflowAnchor");
    expect(chatSrc).toContain("programmaticScrollTargetRef");
    expect(chatSrc).toContain("lastUserScrollIntentRef");
    expect(chatSrc).toContain("ro.observe(scroller)");
    expect(chatSrc).toContain("if (inner) ro.observe(inner)");
    expect(chatSrc).toContain("onTouchStart=");
    expect(chatSrc).toContain("onTouchMove=");
    expect(chatSrc).toContain("onPointerDown=");
  });

  it("#90: removes hardcoded max-w-[65ch] / max-w-[68ch] caps from ChatCanvas transcript prose", () => {
    const chatSrc = readFileSync(
      resolve(__dirname, "../src/renderer/components/chat/ChatCanvas.tsx"),
      "utf8",
    );
    expect(chatSrc).not.toContain("max-w-[65ch]");
    expect(chatSrc).not.toContain("max-w-[68ch]");

    const html = renderToStaticMarkup(
      <I18nProvider mode="zh-CN">
        <ChatCanvas
          session={makeSession()}
          conversationWidth="920px"
          onScrollPositionChange={() => {}}
          onForkMessage={() => {}}
          onRevertMessage={() => {}}
          onRetryMessage={() => {}}
          onContinueTurn={() => {}}
          onEditMessage={() => {}}
          onOpenArtifact={() => {}}
          onOpenChangesPane={() => {}}
          onOpenAuxTab={() => {}}
          onCancelQueued={() => {}}
          onReorderQueued={() => {}}
          onPromoteQueued={() => {}}
          onQuickPrompt={() => {}}
        />
      </I18nProvider>,
    );
    expect(html).not.toContain("max-w-[65ch]");
    expect(html).not.toContain("max-w-[68ch]");
    expect(html).toContain("max-width:920px");
  });

  it("#90: updates the prompt clamp when the same text reflows and stops observing on cleanup", () => {
    const text = { scrollHeight: 340 };
    const onChange = vi.fn();
    const observe = vi.fn();
    const disconnect = vi.fn();
    let resize: (() => void) | undefined;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe = observe;
      disconnect = disconnect;
    });
    try {
      const cleanup = observeUserPromptClamp(text as HTMLParagraphElement, onChange);
      expect(onChange).toHaveBeenLastCalledWith(true);
      resize?.();
      expect(onChange).toHaveBeenCalledOnce();
      text.scrollHeight = 300;
      resize?.();
      expect(onChange).toHaveBeenLastCalledWith(false);
      text.scrollHeight = 301;
      resize?.();
      expect(onChange).toHaveBeenLastCalledWith(true);
      expect(observe).toHaveBeenCalledWith(text);
      cleanup?.();
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("#91: removes max={32} cap in SettingsView and updates i18n copy", () => {
    const settingsSrc = readFileSync(
      resolve(__dirname, "../src/renderer/components/settings/SettingsView.tsx"),
      "utf8",
    );
    const markerIdx = settingsSrc.indexOf('data-testid="global-max-workers-input"');
    expect(markerIdx).toBeGreaterThan(-1);
    const block = settingsSrc.slice(Math.max(0, markerIdx - 120), markerIdx + 950);
    expect(block).not.toContain("max={32}");
    expect(block).not.toContain("Math.min(32");

    const descZh = translateMessage("zh-CN", "settings.models.globalMaxWorkersDesc");
    const descEn = translateMessage("en-US", "settings.models.globalMaxWorkersDesc");
    expect(descZh).toContain("默认不限");
    expect(descZh).toContain("429");
    expect(descZh).not.toContain("1–32");
    expect(descEn).toContain("Default unlimited");
    expect(descEn).toContain("429");
    expect(descEn).not.toContain("1–32");
  });

  it("#91: SwarmTab renders clickable concurrency badge for unlimited and uncapped values", () => {
    expect(
      formatSwarmConcurrencyLabel(undefined, (k, v) => translateMessage("zh-CN", k, v)),
    ).toBe("不限");
    expect(
      formatSwarmConcurrencyLabel(0, (k, v) => translateMessage("en-US", k, v)),
    ).toBe("Unlimited");
    expect(
      formatSwarmConcurrencyLabel(48, (k, v) => translateMessage("zh-CN", k, v)),
    ).toBe("上限 48");
    expect(
      formatSwarmConcurrencyLabel(48, (k, v) => translateMessage("en-US", k, v)),
    ).toBe("Cap 48");

    const htmlUnlimited = renderToStaticMarkup(
      <I18nProvider mode="zh-CN">
        <SwarmTab swarm={makeSwarm()} />
      </I18nProvider>,
    );
    expect(htmlUnlimited).toContain('data-testid="swarm-concurrency-badge"');
    expect(htmlUnlimited).toContain("不限");

    const htmlCapped = renderToStaticMarkup(
      <I18nProvider mode="en-US">
        <SwarmTab swarm={makeSwarm()} maxParallelWorkers={64} />
      </I18nProvider>,
    );
    expect(htmlCapped).toContain('data-testid="swarm-concurrency-badge"');
    expect(htmlCapped).toContain("Cap 64");
  });
});
