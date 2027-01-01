type ChatViewport = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">;

/** Return the last attached offset, or null while the reader is browsing history. */
export function syncChatScroll(
  view: ChatViewport,
  pinnedTop: number | null,
  reason: "scroll" | "layout" | "jump",
): number | null {
  if (reason !== "jump") {
    const gap = view.scrollHeight - view.scrollTop - view.clientHeight;
    // A queued scroll can run after new content grows but before ResizeObserver.
    // Only an actual move up the transcript should detach an already pinned view.
    if (gap >= 72 && (pinnedTop === null || view.scrollTop < pinnedTop)) return null;
    if (reason === "scroll") return view.scrollTop;
  }
  view.scrollTop = view.scrollHeight;
  return view.scrollTop;
}
