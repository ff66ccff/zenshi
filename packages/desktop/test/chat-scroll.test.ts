import { describe, expect, it } from "vitest";
import { syncChatScroll } from "../src/renderer/components/chat/chat-scroll.js";

// Like Chromium, clamp writes to the maximum scroll offset.
function viewport(height = 1000) {
  let top = 0;
  return {
    clientHeight: 400,
    scrollHeight: height,
    get scrollTop() { return top; },
    set scrollTop(value: number) {
      top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
    },
  };
}

describe("chat auto-follow (#88)", () => {
  it("keeps following when a queued scroll arrives after a large layout change", () => {
    const view = viewport();
    let anchor = syncChatScroll(view, null, "jump");
    expect(anchor).toBe(600);
    view.scrollHeight += 350;
    // The event from the previous jump runs before ResizeObserver.
    anchor = syncChatScroll(view, anchor, "scroll");
    expect(anchor).toBe(600);
    expect(syncChatScroll(view, anchor, "layout")).toBe(950);
    expect(view.scrollTop).toBe(950);
  });

  it("follows a short transcript as it starts to overflow", () => {
    const view = viewport(150);
    const anchor = syncChatScroll(view, null, "jump");
    expect(anchor).toBe(0);
    view.scrollHeight = 900;
    expect(syncChatScroll(view, anchor, "layout")).toBe(500);
  });

  it("preserves scrollback even if layout runs before the user's scroll event", () => {
    const view = viewport();
    let anchor = syncChatScroll(view, null, "jump");
    view.scrollTop = 300;
    view.scrollHeight += 200;
    anchor = syncChatScroll(view, anchor, "layout");
    expect(anchor).toBeNull();
    expect(view.scrollTop).toBe(300);
    view.scrollTop = 500;
    anchor = syncChatScroll(view, anchor, "scroll");
    expect(anchor).toBeNull();
    expect(syncChatScroll(view, anchor, "layout")).toBeNull();
    expect(view.scrollTop).toBe(500);
    expect(syncChatScroll(view, anchor, "jump")).toBe(800);
  });

  it("reattaches inside the existing 72px threshold and follows the next update", () => {
    const view = viewport();
    view.scrollTop = 528;
    expect(syncChatScroll(view, null, "scroll")).toBeNull();
    view.scrollTop = 529;
    const anchor = syncChatScroll(view, null, "scroll");
    expect(anchor).toBe(529);
    view.scrollHeight += 200;
    expect(syncChatScroll(view, anchor, "layout")).toBe(800);
  });

  it("keeps intermediate downward events during a smooth jump attached", () => {
    const view = viewport();
    view.scrollTop = 100;
    const start = view.scrollTop;
    view.scrollTop = 225;
    expect(syncChatScroll(view, start, "scroll")).toBe(225);
  });
});
