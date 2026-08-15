# Architecture

This document describes the Engineering Bridge V1 / 1.0.0 candidate behavior. It does not claim that a 1.0.0 tag, release, or publication exists.

Engineering Bridge is a local STDIO MCP server with five tools and four small layers:

1. `src/mcp-stdio.ts` loads trusted workspace configuration, registers `run_task`, `task_result`, `control_task`, `generate_controlled_patch`, and `apply_controlled_patch`, and connects the MCP STDIO transport.
2. `RegisteredWorkspaceRegistry` maps fixed caller-visible IDs to absolute configured roots. MCP callers cannot register paths.
3. `RegisteredWorkspaceTaskService` assigns UUID task IDs and persists serializable task, review, thread, output, safe error, and bounded evidence state through a small store backed by Node's built-in SQLite.
4. `CodexExecutor` starts the local `codex app-server --stdio` protocol with fixed read-only task settings. `ControlledPatchService` separately records proposal metadata and uses fixed Git commands to validate and apply reviewed patches.

This Geng-specific increment adds only a local SQLite database; upstream rc.1 used process-local maps. A file-backed state database has a single-live-process lease so one Bridge instance cannot recover another live instance's tasks. There is no HTTP server, UI, account system, background daemon, remote transport, authentication, or general command runner, and no claimed remote ChatGPT connectivity.

## Read-only supervised task flow

`run_task` is always read-only. It resolves a registered workspace and starts Codex with approval `never`, a read-only sandbox policy, and network access disabled. The executor starts native app-server threads with `thread/start`; after supervisor feedback it preserves the returned thread ID and uses `thread/resume`, followed by a new turn, so the conversation continues on the same Codex thread.

`task_result` reports `queued` or `running` with `ready: false`. A successful turn moves to `waiting_for_supervisor_review` with `ready: true` and `review_output`. The response also includes the bounded, locally persisted `evidence` collected from command-execution and file-change protocol items. Evidence is diagnostic task output, not authorization to write or proof that a requested semantic result is correct.

`control_task` supplies the supervisor transitions. `continue` requires a non-empty instruction while waiting for review and resumes the same thread for another read-only turn. `steer` requires a non-empty instruction while a turn is running and sends it to that turn. `interrupt` is valid only while running; an interrupted turn ends in `failed`, not in a resumable review state. `accept` is valid only while waiting for review and promotes the reviewed output to `completed` as `output`.

State is durable. Restarted queued/running tasks fail with `BRIDGE_RESTARTED`; terminal tasks remain queryable. Waiting reviews with a thread ID remain reviewable: accept is local, while continue first requires the workspace ID to still map to the persisted canonical real root, then creates a fresh executor and resumes that Codex thread. Executor objects and process handles are never persisted. There is no automatic timeout or acceptance.

These executor parameters restrict writes performed by Codex, but Bridge does not create OS-level filesystem read containment. A same-user Codex process may read paths outside the workspace when the operating system permits it.

## Controlled patch flow

Controlled writes are a separate path and require a registration with `allow_write: true`. `generate_controlled_patch` verifies that the configured root resolves to the Git top-level, that tracked state and the index are clean, and that HEAD exists. It records the base HEAD and schedules Codex, still read-only, to produce a textual unified-diff proposal. Proposal and legacy task records are durable; `applying` recovers conservatively to `proposed`.

`apply_controlled_patch` requires confirmation equal to exact, case-sensitive `APPLY`, a known completed proposal that has not already been applied, and a proposal workspace that still resolves to the same currently registered write-enabled root. It then requires the original HEAD, a clean tracked worktree and index, and a safe unified text patch. Targets may modify existing tracked regular files or add an ordinary text file using exact mode 100644 when that path is absent from base HEAD, the current index, and the worktree. Bridge then runs fixed `git apply --check` and `git apply` commands without a shell. It does not run tests, stage, commit, or push.

The generation prompt asks Codex for a narrow valid diff, but prompt compliance is not a security boundary. Patch validation is code-enforced; whether the proposed semantic change is desirable remains a human review decision.
