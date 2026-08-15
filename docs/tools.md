# MCP tool reference

This is the tool surface for the Engineering Bridge V1 / 1.0.0 candidate. It does not assert a tag, release, or publication. The local STDIO MCP server exposes exactly five tools.

## `run_task`

Inputs: `workspace_id`, `instruction`.

Starts a supervised Codex task and returns `task_id`. `run_task` is always read-only: it uses approval `never`, a read-only sandbox policy, and disabled network access. An unknown workspace becomes a failed task; it does not grant access to a new path.

## `task_result`

Inputs: `task_id`, optional `since_revision`, and optional `detail`.

`detail` may be `compact`, `standard`, or `debug`. When omitted, `detail` defaults to `standard` so existing clients that call `task_result({ task_id })` keep receiving the normal state/readiness/output-or-error shape. All successful responses include `task_id`, `state`, `ready`, and `revision`.

`revision` is an opaque per-task snapshot token derived from the persisted task update marker. Clients may compare it for equality with a later `task_result` call for the same task, but must not treat it as a business timestamp, a global sequence number, or an ordering token across different tasks.

If `since_revision` equals the task's current `revision`, Bridge returns an unchanged snapshot with `unchanged:true` and a minimal payload:

```json
{
  "task_id": "33333333-3333-4333-8333-333333333333",
  "state": "completed",
  "ready": true,
  "revision": "2026-08-15T00:00:00.000Z",
  "unchanged": true
}
```

For failed tasks, an unchanged snapshot still includes the safe serialized `error` so a supervisor does not miss a terminal failure:

```json
{
  "task_id": "33333333-3333-4333-8333-333333333333",
  "state": "failed",
  "ready": true,
  "revision": "2026-08-15T00:00:00.000Z",
  "unchanged": true,
  "error": { "code": "BRIDGE_RESTARTED", "message": "The task was interrupted by a bridge restart." }
}
```

If `since_revision` is absent, `unchanged` is omitted. If `since_revision` is present and differs from the current `revision`, Bridge returns the current snapshot with `unchanged:false`.

For full snapshots, `compact` returns the supervisor-critical fields only: state/readiness/revision, `review_output` for `waiting_for_supervisor_review`, `output` for `completed`, and safe `error` for `failed`. It omits bounded evidence and debug metadata.

For full snapshots, `standard` is the default compatibility level. It returns the core task state, readiness, and `revision`; interactive tasks include bounded `evidence`; successful review turns include `review_output`; completed legacy/proposal tasks and accepted interactive tasks include `output`; failures include a safe `{code,message}` `error`.

For full snapshots, `debug` returns the standard snapshot plus a `debug` object with bounded metadata such as task kind, workspace ID, persisted thread ID when present, created/updated markers, and evidence count. It does not expose raw Codex stderr or partial failed output.

An unknown task ID returns `UNKNOWN_TASK`.

## `control_task`

Inputs: `task_id`, `action`, and optional `instruction`.

The actions are state-specific:

- `continue`: while `waiting_for_supervisor_review`, requires a non-empty instruction and the workspace ID to still map to the persisted canonical real root, then queues another read-only turn and preserves app-server thread continuity with `thread/resume`.
- `steer`: while `running`, requires a non-empty instruction and steers the active turn.
- `interrupt`: while `running`, interrupts the active turn. When interruption completes, the task ends as `failed`.
- `accept`: while `waiting_for_supervisor_review`, marks the reviewed output `completed` without starting another turn.

Invalid actions for the current state return `INVALID_STATE_TRANSITION`. State persists across restart: queued/running work fails with `BRIDGE_RESTARTED`; waiting review can be accepted or continued; a persisted thread ID is reused when present. There is no automatic timeout or acceptance.

## `generate_controlled_patch`

Inputs: `workspace_id`, `change_request`.

Requires a write-enabled Git top-level with a clean tracked worktree and index. It records and returns `base_head`, starts a separate read-only proposal task, and does not modify files. Proposal metadata and task results persist locally.

## `apply_controlled_patch`

Inputs: `patch_task_id`, `confirmation`.

Confirmation must equal `APPLY` exactly. The proposal must be known, completed, and not already applied. A recovered proposal must still resolve to the same currently registered, write-enabled workspace root. The tool rechecks that binding, the canonical Git root, clean tracked state and index, and exact base HEAD before validating and applying the patch once. It can modify existing tracked regular text files or add an absent ordinary text file from an exact 100644 text diff. A new target must be absent from base HEAD, the current index, and the worktree. It never tests, stages, commits, or pushes.

The five-tool surface does not implement alpha.4 project binding.

The required workspace-config positional argument is unchanged. Optional `--state-db /absolute/path/state.sqlite3` selects the local database; otherwise Bridge uses `~/.geng-engineering-bridge/state.sqlite3`. One live Bridge process may hold a file-backed state DB at a time.
