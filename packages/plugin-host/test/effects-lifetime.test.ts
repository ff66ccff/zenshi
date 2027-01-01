import { describe, expect, it, vi } from "vitest";
import { HostEffectScope } from "@zenshi/plugin-host";

describe("HostEffectScope child lifetimes", () => {
  it("detaches a manually disposed child from the parent cleanup stack", async () => {
    const parent = new HostEffectScope({ label: "parent" });
    const child = parent.fork("child");
    const childCleanup = vi.fn();

    child.onDispose(childCleanup);
    expect(parent.size).toBe(1);
    expect(parent.totalSize).toBe(2);

    await child.dispose();

    expect(childCleanup).toHaveBeenCalledOnce();
    expect(child.disposed).toBe(true);
    expect(parent.size).toBe(0);
    expect(parent.totalSize).toBe(0);

    await parent.dispose();
    expect(childCleanup).toHaveBeenCalledOnce();
  });

  it("preserves parent LIFO cleanup when a child remains mounted", async () => {
    const parent = new HostEffectScope({ label: "parent" });
    const child = parent.fork("child");
    const trace: string[] = [];

    child.onDispose(() => {
      trace.push("child");
    });
    parent.onDispose(() => {
      trace.push("parent");
    });

    await parent.dispose();

    expect(trace).toEqual(["parent", "child"]);
    expect(parent.size).toBe(0);
    expect(parent.totalSize).toBe(0);
  });
});
