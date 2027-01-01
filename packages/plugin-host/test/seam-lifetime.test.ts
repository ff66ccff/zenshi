import { describe, expect, it, vi } from "vitest";
import { definePlugin, defineSeam } from "@zenshi/plugin-sdk";
import { HostEffectScope, MicroSeamKernel, SeamCycleError, SeamRegistry } from "@zenshi/plugin-host";

describe("seam consumer lifetimes", () => {
  it("tears down nested subscriptions before their parent and restores them once on replacement", async () => {
    const kernel = new MicroSeamKernel();
    const outer = defineSeam<string>("test.outer", "Replaceable service");
    const inner = defineSeam<string>("test.inner", "Independent service");
    const trace: string[] = [];

    await kernel.mountPlugin(
      definePlugin({
        id: "nested-consumer",
        activate(ctx) {
          ctx.consume(outer, async (version) => {
            await Promise.resolve();
            ctx.consume(inner, (value) => {
              trace.push(`use ${version}:${value}`);
              return () => {
                trace.push(`release ${version}:${value}`);
              };
            });
            return () => {
              trace.push(`release ${version}`);
            };
          });
        },
      }),
    );

    kernel.provideHostSeam(inner, "a");
    const provider = kernel.provideHostSeam(outer, "v1");
    await kernel.seams.whenIdle();
    await kernel.seams.replaceProvider(outer, "v2");
    await kernel.seams.replaceProvider(inner, "b");
    await provider.dispose();
    await kernel.seams.replaceProvider(inner, "c");

    expect(trace).toEqual([
      "use v1:a",
      "release v1:a",
      "release v1",
      "use v2:a",
      "release v2:a",
      "use v2:b",
      "release v2:b",
      "release v2",
    ]);
    expect(kernel.seams.subscriptionCount).toBe(1);
    await kernel.dispose();
    expect(kernel.seams.subscriptionCount).toBe(0);
  });

  it.each(["provide", "consume"] as const)(
    "rejects a late %s from an async consumer after withdrawal",
    async (operation) => {
      const errors: unknown[] = [];
      const registry = new SeamRegistry({
        onConsumerError: (_plugin, _seam, error) => errors.push(error),
      });
      const owner = new HostEffectScope();
      const source = defineSeam<string>("test.source", "Source service");
      const other = defineSeam<string>("test.other", "Other service");
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const provider = registry.provide(source, "v1", owner, "host");
      registry.consume(
        source,
        async (value) => {
          await gate;
          if (operation === "provide") {
            registry.provide(other, value, owner, "consumer");
          } else {
            registry.consume(other, () => {}, owner, "consumer");
          }
        },
        owner,
        "consumer",
      );

      await provider.dispose();
      resume();
      await registry.whenIdle();

      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toContain(`Cannot ${operation} seam "test.other"`);
      expect(registry.has(other)).toBe(false);
      expect(registry.subscriptionCount).toBe(1);
      await owner.dispose();
    },
  );

  it("reports an uncaught nested cycle to the consumer error listener once", async () => {
    const onConsumerError = vi.fn();
    const registry = new SeamRegistry({ onConsumerError });
    const owner = new HostEffectScope();
    const source = defineSeam<string>("test.cycle", "Source service");
    registry.consume(
      source,
      () => {
        registry.consume(source, () => {}, owner, "consumer");
      },
      owner,
      "consumer",
    );

    registry.provide(source, "v1", owner, "host");
    await registry.whenIdle();
    expect(onConsumerError).toHaveBeenCalledExactlyOnceWith(
      "consumer",
      source.id,
      expect.any(SeamCycleError),
    );
    await owner.dispose();
  });

  it("rolls back a pending nested subscription even without an error listener", async () => {
    const registry = new SeamRegistry();
    const owner = new HostEffectScope();
    const source = defineSeam<string>("test.source", "Source service");
    const pending = defineSeam<string>("test.pending", "Service arriving after rollback");
    const onPending = vi.fn();
    registry.consume(
      source,
      () => {
        registry.consume(pending, onPending, owner, "consumer");
        throw new Error("activation failed");
      },
      owner,
      "consumer",
    );

    registry.provide(source, "v1", owner, "host");
    await registry.whenIdle();
    registry.provide(pending, "late", owner, "host");
    await registry.whenIdle();
    expect(onPending).not.toHaveBeenCalled();
    expect(registry.subscriptionCount).toBe(1);
    await owner.dispose();
  });
});
