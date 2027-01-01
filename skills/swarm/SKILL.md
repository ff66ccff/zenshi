---
name: swarm
description: Run parallel agents via board and git worktrees.
invoke: user-only
slash: true
allowedTools:
  - read
  - write
  - edit
  - bash
  - swarm
  - post_message
  - read_board
  - swarm_wait
metadata:
  icon: network
  category: orchestration
  command: swarm
---

# `/swarm` — Multi-Agent Board & Worktree Coordination

`swarm` is strictly `user-only` because spawning parallel agents multiplies token and compute budgets. Activate only when the user explicitly runs `/swarm` on a task that splits cleanly into independent ownership slices.

## Coordination Architecture
A swarm persists minimal, auditable local state under the session swarm directory:
- `board.jsonl`: Append-only message feed with monotonic sequence numbers (`#seq`), sender id, channel, and text.
- `members.json`: Live roster with worker state (`working`, `waiting`, `stopped`, `killed`), workspace mode, and read cursors.
- `plan.json`: High-level goal, per-worker ownership summaries, thread groupings, and optional visual artifact notes.

## Worker Reasoning
For `swarm` action `add`, set `reasoningEffort` to `none`, `low`, `medium`, `high`, `xhigh`, or `max`. The setting applies to every worker in that call, including groups created with `n` or `tasks`. Omit it to inherit the subagent setting, then the parent session setting.

## Workspace Isolation Modes
Choose the lowest-friction isolation mode that prevents concurrent write conflicts:
- **`inherit`**: Shared repository working directory. Use for read-only investigators, verifiers, or single-file authors with strictly disjoint file ownership.
- **`share`**: Dedicated Git worktree per worker (`.zenshi/worktrees/<name>` on branch `zenshi-swarm/<name>`), copying allowlisted local config via `.worktreeinclude`. Use for parallel code authors building or testing simultaneously.
- **`branch`**: Isolated local repository clone for high-risk refactors, schema migrations, or independent dependency experiments.

## Operating Discipline
1. **Explicit Briefs**: Every worker starts with clean context unless forked. State exact owned paths, forbidden paths, required checks, and concrete done criteria.
2. **Doorbell `@mention` Protocol**: Mention only the specific peer(s) expected to act next (`@verifier`, `@author`, or `@coordinator` on final delivery or blockers). Never post empty greetings or CC acknowledgements.
3. **Reference by `#seq`**: Cite earlier posts by sequence number instead of re-quoting long bodies.
4. **Completion Marker**: Prefix final delivery summaries with `[done]` after the target `@mention`, listing exact verification commands and counts.
5. **Independent Verification**: Separate authoring from verification—verifiers report concrete defects and authors apply fixes.
6. **Land Before Kill**: Merge or extract patches from `share`/`branch` worktrees before permanently killing workers, then clean up temporary worktrees.
