import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";

import type { Id } from "../../src/core/ids.js";
import type { Executor } from "../../src/executors/executor.js";
import { MemoryStateStore, SqliteStateStore } from "../../src/state/state-store.js";
import { RegisteredWorkspaceTaskService } from "../../src/tasks/registered-workspace-task-service.js";
import { RegisteredWorkspaceRegistry } from "../../src/workspaces/registered-workspace-registry.js";

const TASK_ID = "33333333-3333-4333-8333-333333333333" as Id;
const LEGACY_TASK_ID = "44444444-4444-4444-8444-444444444444" as Id;
const T1 = "2026-08-15T00:00:00.000Z";
const T2 = "2026-08-15T00:00:01.000Z";

type SnapshotOptions = { detail?: "compact" | "standard" | "debug"; since_revision?: string };
type Snapshot = Record<string, unknown>;

function serviceWith(store: MemoryStateStore): RegisteredWorkspaceTaskService {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bridge-workspace-")));
  const registry = new RegisteredWorkspaceRegistry([{ id: "known", root }]);
  const executor: Executor = {
    async execute() {
      return { kind: "completed", output: "unused" };
    }
  };
  return new RegisteredWorkspaceTaskService(registry, () => executor, store);
}

function taskView(service: RegisteredWorkspaceTaskService, taskId: Id, options?: SnapshotOptions): Snapshot {
  const view = (service.taskView as unknown as (id: unknown, opts?: SnapshotOptions) => Snapshot | undefined)(taskId, options);
  assert.ok(view);
  return view;
}

test("task snapshot exposes revision while preserving standard task_result fields", () => {
  const store = new MemoryStateStore();
  store.saveTask({
    id: TASK_ID,
    kind: "interactive",
    workspaceId: "known",
    instruction: "inspect",
    state: "waiting_for_supervisor_review",
    output: "review text",
    evidence: [{ id: "cmd-1", type: "commandExecution", status: "completed", command: "git status --short" }],
    createdAt: T1,
    updatedAt: T1
  });

  const view = taskView(serviceWith(store), TASK_ID, { detail: "standard" });

  assert.equal(view.taskId, TASK_ID);
  assert.equal(view.state, "waiting_for_supervisor_review");
  assert.equal(view.ready, true);
  assert.equal(view.review_output, "review text");
  assert.equal(Array.isArray(view.evidence), true);
  assert.equal(view.revision, T1);
  assert.equal("unchanged" in view, false);
});

test("task snapshot returns a minimal unchanged payload for matching since_revision", () => {
  const store = new MemoryStateStore();
  store.saveTask({
    id: TASK_ID,
    kind: "interactive",
    workspaceId: "known",
    instruction: "inspect",
    state: "waiting_for_supervisor_review",
    output: "large review text",
    evidence: [{ id: "cmd-1", type: "commandExecution", status: "completed", command: "git status --short" }],
    createdAt: T1,
    updatedAt: T1
  });

  const view = taskView(serviceWith(store), TASK_ID, { detail: "compact", since_revision: T1 });

  assert.deepEqual(Object.keys(view).sort(), ["ready", "revision", "state", "taskId", "unchanged"].sort());
  assert.equal(view.unchanged, true);
  assert.equal(view.revision, T1);
  assert.equal(view.state, "waiting_for_supervisor_review");
  assert.equal(view.ready, true);
});

test("unchanged compact snapshots still surface safe error details", () => {
  const store = new MemoryStateStore();
  const error = { code: "CODEX_EXECUTION_FAILED", message: "Codex execution failed." } as const;
  store.saveTask({
    id: TASK_ID,
    kind: "interactive",
    workspaceId: "known",
    instruction: "inspect",
    state: "failed",
    error,
    evidence: [{ id: "cmd-1", type: "commandExecution", status: "failed", command: "npm test" }],
    createdAt: T1,
    updatedAt: T1
  });

  const view = taskView(serviceWith(store), TASK_ID, { detail: "compact", since_revision: T1 });

  assert.equal(view.unchanged, true);
  assert.deepEqual(view.error, error);
  assert.equal("evidence" in view, false);
});

test("compact snapshot omits evidence but keeps supervisor-critical review and error fields", () => {
  const store = new MemoryStateStore();
  store.saveTask({
    id: TASK_ID,
    kind: "interactive",
    workspaceId: "known",
    instruction: "inspect",
    state: "waiting_for_supervisor_review",
    output: "review text",
    evidence: [{ id: "cmd-1", type: "commandExecution", status: "completed", command: "git status --short" }],
    createdAt: T1,
    updatedAt: T1
  });
  const service = serviceWith(store);

  const review = taskView(service, TASK_ID, { detail: "compact" });

  assert.equal(review.review_output, "review text");
  assert.equal("evidence" in review, false);

  store.saveTask({
    id: TASK_ID,
    kind: "interactive",
    workspaceId: "known",
    instruction: "inspect",
    state: "failed",
    error: { code: "CODEX_EXECUTION_FAILED", message: "Codex execution failed." },
    evidence: [{ id: "cmd-1", type: "commandExecution", status: "failed", command: "git status --short" }],
    createdAt: T1,
    updatedAt: T2
  });

  const failed = taskView(service, TASK_ID, { detail: "compact" });
  assert.deepEqual(failed.error, { code: "CODEX_EXECUTION_FAILED", message: "Codex execution failed." });
  assert.equal("evidence" in failed, false);
});

test("stale since_revision returns a changed compact snapshot with a new revision", () => {
  const store = new MemoryStateStore();
  store.saveTask({
    id: TASK_ID,
    kind: "interactive",
    workspaceId: "known",
    instruction: "inspect",
    state: "completed",
    output: "old output",
    evidence: [],
    createdAt: T1,
    updatedAt: T1
  });
  const service = serviceWith(store);
  assert.equal(taskView(service, TASK_ID, { since_revision: T1 }).unchanged, true);

  store.saveTask({
    id: TASK_ID,
    kind: "interactive",
    workspaceId: "known",
    instruction: "inspect",
    state: "waiting_for_supervisor_review",
    output: "review text",
    evidence: [{ id: "cmd-2", type: "commandExecution", status: "completed", command: "npm test" }],
    createdAt: T1,
    updatedAt: T2
  });

  const changed = taskView(service, TASK_ID, { detail: "compact", since_revision: T1 });
  assert.equal(changed.unchanged, false);
  assert.equal(changed.revision, T2);
  assert.equal(changed.review_output, "review text");
});

test("service-generated observable changes advance revision even within one millisecond", async () => {
  const store = new MemoryStateStore();
  store.saveTask({
    id: TASK_ID,
    kind: "interactive",
    workspaceId: "known",
    workspaceRoot: realpathSync(mkdtempSync(join(tmpdir(), "bridge-revision-workspace-"))),
    instruction: "inspect",
    state: "waiting_for_supervisor_review",
    output: "review text",
    evidence: [],
    createdAt: T1,
    updatedAt: T1
  });
  const service = serviceWith(store);
  assert.equal(taskView(service, TASK_ID, { since_revision: T1 }).unchanged, true);

  const RealDate = Date;
  const FixedDate = class extends RealDate {
    constructor(value?: string | number | Date) {
      super(value ?? T1);
    }
    static now(): number { return new RealDate(T1).getTime(); }
  } as DateConstructor;
  globalThis.Date = FixedDate;
  try {
    await service.controlTask(TASK_ID, "accept");
  } finally {
    globalThis.Date = RealDate;
  }

  const changed = taskView(service, TASK_ID, { detail: "compact", since_revision: T1 });
  assert.equal(changed.unchanged, false);
  assert.equal(changed.state, "completed");
  assert.notEqual(changed.revision, T1);
});

test("debug snapshot includes explicit debug metadata beyond standard evidence", () => {
  const store = new MemoryStateStore();
  store.saveTask({
    id: TASK_ID,
    kind: "interactive",
    workspaceId: "known",
    instruction: "inspect",
    state: "completed",
    threadId: "thread-1",
    output: "done",
    evidence: [{ id: "cmd-1", type: "commandExecution", status: "completed", command: "git status --short" }],
    createdAt: T1,
    updatedAt: T2
  });

  const standard = taskView(serviceWith(store), TASK_ID, { detail: "standard" });
  const debug = taskView(serviceWith(store), TASK_ID, { detail: "debug" });

  assert.equal("debug" in standard, false);
  assert.deepEqual(debug.debug, {
    kind: "interactive",
    workspace_id: "known",
    thread_id: "thread-1",
    created_at: T1,
    updated_at: T2,
    evidence_count: 1
  });
});

test("MCP task_result supports compact unchanged snapshots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-mcp-snapshot-"));
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "bridge-mcp-workspace-")));
  const configPath = join(dir, "workspaces.json");
  const dbPath = join(dir, "state.sqlite3");
  writeFileSync(configPath, `${JSON.stringify([{ id: "known", root: workspace }])}\n`);

  const store = new SqliteStateStore(dbPath);
  store.saveTask({
    id: TASK_ID,
    kind: "interactive",
    workspaceId: "known",
    instruction: "inspect",
    state: "waiting_for_supervisor_review",
    output: "review text",
    evidence: [{ id: "cmd-1", type: "commandExecution", status: "completed", command: "git status --short" }],
    createdAt: T1,
    updatedAt: T1
  });
  store.close();

  const client = await startMcp(configPath, dbPath);
  try {
    const response = await client.callTool("task_result", { task_id: TASK_ID, detail: "compact", since_revision: T1 });
    const payload = toolPayload(response);
    assert.deepEqual(Object.keys(payload).sort(), ["ready", "revision", "state", "task_id", "unchanged"].sort());
    assert.equal(payload.unchanged, true);
    assert.equal(payload.revision, T1);
  } finally {
    await client.close();
  }
});

test("MCP task_result default remains standard and adds revision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-mcp-standard-"));
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "bridge-mcp-standard-workspace-")));
  const configPath = join(dir, "workspaces.json");
  const dbPath = join(dir, "state.sqlite3");
  writeFileSync(configPath, `${JSON.stringify([{ id: "known", root: workspace }])}\n`);

  const store = new SqliteStateStore(dbPath);
  store.saveTask({
    id: TASK_ID,
    kind: "interactive",
    workspaceId: "known",
    instruction: "inspect",
    state: "waiting_for_supervisor_review",
    output: "review text",
    evidence: [{ id: "cmd-1", type: "commandExecution", status: "completed", command: "git status --short" }],
    createdAt: T1,
    updatedAt: T1
  });
  store.close();

  const client = await startMcp(configPath, dbPath);
  try {
    const response = await client.callTool("task_result", { task_id: TASK_ID });
    const payload = toolPayload(response);
    assert.equal(payload.task_id, TASK_ID);
    assert.equal(payload.state, "waiting_for_supervisor_review");
    assert.equal(payload.ready, true);
    assert.equal(payload.review_output, "review text");
    assert.equal(Array.isArray(payload.evidence), true);
    assert.equal(payload.revision, T1);
    assert.equal("unchanged" in payload, false);
  } finally {
    await client.close();
  }
});

test("MCP task_result preserves legacy proposal output in the default payload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-mcp-legacy-proposal-"));
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "bridge-mcp-legacy-workspace-")));
  const configPath = join(dir, "workspaces.json");
  const dbPath = join(dir, "state.sqlite3");
  const patch = "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n";
  writeFileSync(configPath, `${JSON.stringify([{ id: "known", root: workspace }])}\n`);

  const store = new SqliteStateStore(dbPath);
  store.saveTask({
    id: LEGACY_TASK_ID,
    kind: "legacy",
    workspaceId: "known",
    workspaceRoot: workspace,
    instruction: "prepare a patch",
    state: "completed",
    output: patch,
    evidence: [],
    createdAt: T1,
    updatedAt: T1
  });
  store.saveProposal({
    patchTaskId: LEGACY_TASK_ID,
    workspaceId: "known",
    workspaceRoot: workspace,
    baseHead: "0123456789abcdef0123456789abcdef01234567",
    state: "proposed",
    createdAt: T1,
    updatedAt: T1
  });
  store.close();

  const client = await startMcp(configPath, dbPath);
  try {
    const response = await client.callTool("task_result", { task_id: LEGACY_TASK_ID });
    const payload = toolPayload(response);
    assert.equal(payload.task_id, LEGACY_TASK_ID);
    assert.equal(payload.state, "completed");
    assert.equal(payload.ready, true);
    assert.equal(payload.output, patch);
    assert.equal(payload.revision, T1);
    assert.equal("review_output" in payload, false);
    assert.equal("evidence" in payload, false);
    assert.equal("unchanged" in payload, false);
  } finally {
    await client.close();
  }
});

test("MCP task_result keeps a safe legacy restart error in compact unchanged payloads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-mcp-legacy-restart-"));
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "bridge-mcp-legacy-restart-workspace-")));
  const configPath = join(dir, "workspaces.json");
  const dbPath = join(dir, "state.sqlite3");
  const error = { code: "BRIDGE_RESTARTED", message: "The task was interrupted by a bridge restart." } as const;
  writeFileSync(configPath, `${JSON.stringify([{ id: "known", root: workspace }])}\n`);

  const store = new SqliteStateStore(dbPath);
  store.saveTask({
    id: LEGACY_TASK_ID,
    kind: "legacy",
    workspaceId: "known",
    workspaceRoot: workspace,
    instruction: "prepare a patch",
    state: "failed",
    error,
    evidence: [],
    createdAt: T1,
    updatedAt: T1
  });
  store.close();

  const client = await startMcp(configPath, dbPath);
  try {
    const response = await client.callTool("task_result", {
      task_id: LEGACY_TASK_ID,
      detail: "compact",
      since_revision: T1
    });
    const payload = toolPayload(response);
    assert.deepEqual(
      Object.keys(payload).sort(),
      ["error", "ready", "revision", "state", "task_id", "unchanged"].sort()
    );
    assert.equal(payload.state, "failed");
    assert.equal(payload.ready, true);
    assert.equal(payload.revision, T1);
    assert.equal(payload.unchanged, true);
    assert.deepEqual(payload.error, error);
  } finally {
    await client.close();
  }
});

type JsonRpcMessage = { id?: number; result?: unknown; error?: unknown; method?: string };

async function startMcp(configPath: string, dbPath: string): Promise<{
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}> {
  const child = spawn(process.execPath, ["dist/src/mcp-stdio.js", configPath, "--state-db", dbPath], {
    cwd: process.cwd(),
    stdio: ["pipe", "pipe", "pipe"]
  });
  child.stderr.resume();
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line) as JsonRpcMessage;
      if (message.id === undefined) continue;
      const waiter = pending.get(message.id);
      if (waiter === undefined) continue;
      pending.delete(message.id);
      if (message.error !== undefined) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    }
  });
  child.on("error", (error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  });

  const request = (method: string, params: unknown): Promise<unknown> => {
    const id = nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    const promise = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject }));
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return promise;
  };

  await request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "snapshot-test", version: "0.0.0" }
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);

  return {
    callTool: (name: string, args: Record<string, unknown>) => request("tools/call", { name, arguments: args }),
    close: () => new Promise<void>((resolve) => {
      child.once("close", () => resolve());
      child.kill();
    })
  };
}

function toolPayload(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  const content = (value as { content?: unknown }).content;
  assert.equal(Array.isArray(content), true);
  const contentItems = content as Array<{ text?: unknown }>;
  const first = contentItems[0];
  const text = first?.text;
  assert.equal(typeof text, "string");
  if (typeof text !== "string") throw new TypeError("missing tool text payload");
  const parsed = JSON.parse(text);
  assert.equal(typeof parsed, "object");
  assert.notEqual(parsed, null);
  return parsed as Record<string, unknown>;
}
