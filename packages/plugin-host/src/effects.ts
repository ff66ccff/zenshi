/**
 * Revertible effects scope with strict LIFO disposal, nested parent/child scopes,
 * and context invalidation semantics.
 */

import type { Disposable, DisposeFn, EffectScope } from "@zenshi/plugin-sdk";

export interface HostEffectScopeOptions {
  readonly label?: string;
  readonly onError?: (error: unknown, scopeLabel: string) => void;
}

interface DisposerEntry {
  readonly id: number;
  readonly fn: DisposeFn;
  active: boolean;
}

/**
 * Host-managed EffectScope guaranteeing:
 * - Strict LIFO teardown of all registered cleanup callbacks.
 * - Hierarchical child scopes automatically disposed when parent disposes.
 * - `invalidate()` immediately blocks future registrations on stale contexts.
 * - Disposer exceptions never abort remaining cleanups.
 */
export class HostEffectScope implements EffectScope {
  readonly label: string;
  private readonly onError?: (error: unknown, scopeLabel: string) => void;
  private readonly parent?: HostEffectScope;
  private readonly children = new Set<HostEffectScope>();
  private parentDisposer?: Disposable;
  private readonly entries: DisposerEntry[] = [];
  private readonly preDisposeHooks: DisposeFn[] = [];
  private nextEntryId = 1;
  private _disposed = false;
  private _disposing = false;
  private _invalidated = false;

  constructor(options: HostEffectScopeOptions = {}, parent?: HostEffectScope) {
    this.label = options.label ?? "anonymous-scope";
    if (options.onError) {
      this.onError = options.onError;
    }
    if (parent) {
      this.parent = parent;
    }
  }

  get disposed(): boolean {
    return this._disposed;
  }

  get invalidated(): boolean {
    return this._invalidated || this._disposed;
  }

  /** Number of active registered disposers on this scope (excluding child scopes). */
  get size(): number {
    let count = 0;
    for (const entry of this.entries) {
      if (entry.active) {
        count += 1;
      }
    }
    return count;
  }

  /** Total active disposers including all descendant child scopes. */
  get totalSize(): number {
    let total = this.size;
    for (const child of this.children) {
      total += child.totalSize;
    }
    return total;
  }

  /**
   * Mark this scope (and its children) invalidated so stale callbacks cannot register new effects.
   */
  invalidate(): void {
    if (this._invalidated) {
      return;
    }
    this._invalidated = true;
    for (const child of this.children) {
      child.invalidate();
    }
  }

  /**
   * Create a nested child scope automatically disposed before earlier parent disposers.
   */
  fork(label?: string): HostEffectScope {
    if (this._invalidated || this._disposed) {
      throw new Error(`Cannot fork invalidated or disposed scope "${this.label}".`);
    }
    const child = new HostEffectScope(
      {
        label: label ?? `${this.label}:child`,
        ...(this.onError ? { onError: this.onError } : {}),
      },
      this,
    );
    this.children.add(child);
    // Register child disposal in LIFO order on parent so creation order is respected.
    child.parentDisposer = this.onDispose(async () => {
      this.children.delete(child);
      await child.dispose();
    });
    return child;
  }

  /**
   * Register an internal pre-dispose hook that runs BEFORE this scope's LIFO disposers
   * (used by the seam registry to cascade-suspend downstream consumers before provider cleanup).
   */
  addPreDisposeHook(fn: DisposeFn): Disposable {
    if (this._disposed) {
      return { dispose(): void {} };
    }
    this.preDisposeHooks.push(fn);
    let active = true;
    return {
      dispose: (): void => {
        if (!active) {
          return;
        }
        active = false;
        const idx = this.preDisposeHooks.lastIndexOf(fn);
        if (idx !== -1) {
          this.preDisposeHooks.splice(idx, 1);
        }
      },
    };
  }

  onDispose(fn: DisposeFn): Disposable {
    if (this._invalidated || this._disposed) {
      throw new Error(`Cannot register disposer on invalidated or disposed scope "${this.label}".`);
    }
    const entry: DisposerEntry = {
      id: this.nextEntryId++,
      fn,
      active: true,
    };
    this.entries.push(entry);

    return {
      dispose: (): void | Promise<void> => {
        if (!entry.active) {
          return;
        }
        entry.active = false;
        const idx = this.entries.indexOf(entry);
        if (idx !== -1) {
          this.entries.splice(idx, 1);
        }
        return entry.fn();
      },
    };
  }

  async dispose(): Promise<void> {
    if (this._disposed || this._disposing) {
      return;
    }
    this._disposing = true;
    this._invalidated = true;

    const errors: unknown[] = [];

    // 1. Run pre-dispose hooks first (e.g., cascade-suspend downstream seam consumers in reverse DAG order).
    while (this.preDisposeHooks.length > 0) {
      const hook = this.preDisposeHooks.pop();
      if (!hook) {
        continue;
      }
      try {
        await hook();
      } catch (err: unknown) {
        errors.push(err);
        this.onError?.(err, this.label);
      }
    }

    // 2. Run all registered disposers in strict LIFO order.
    while (this.entries.length > 0) {
      const entry = this.entries.pop();
      if (!entry || !entry.active) {
        continue;
      }
      entry.active = false;
      try {
        await entry.fn();
      } catch (err: unknown) {
        errors.push(err);
        this.onError?.(err, this.label);
      }
    }

    // 3. Ensure any remaining child scopes are disposed even if not already torn down.
    const remainingChildren = Array.from(this.children).reverse();
    this.children.clear();
    for (const child of remainingChildren) {
      try {
        await child.dispose();
      } catch (err: unknown) {
        errors.push(err);
        this.onError?.(err, this.label);
      }
    }

    this._disposed = true;
    this._disposing = false;
    this.parent?.children.delete(this);

    // A manually disposed child must also remove the automatic parent cleanup entry.
    // The handle is already inactive when the parent is the caller, so this is safe
    // during both direct child disposal and parent-driven LIFO teardown.
    const parentDisposer = this.parentDisposer;
    this.parentDisposer = undefined;
    await parentDisposer?.dispose();

    if (errors.length > 0 && !this.onError) {
      if (errors.length === 1) {
        throw errors[0];
      }
      throw new AggregateError(
        errors,
        `Scope "${this.label}" encountered ${errors.length} error(s) during LIFO disposal.`,
      );
    }
  }
}
