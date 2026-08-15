import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Id } from "../../src/core/ids.js";
import { SqliteStateStore } from "../../src/state/state-store.js";

const TASK_ID = "11111111-1111-4111-8111-111111111111" as Id;
const PROPOSAL_ID = "22222222-2222-4222-8222-222222222222" as Id;

test("SQLite state survives closing and reopening the database", () => {
  const path = join(mkdtempSync(join(tmpdir(), "bridge-state-")), "state.sqlite3");
  const first = new SqliteStateStore(path);
  first.saveTask({ id: TASK_ID, kind: "interactive", workspaceId: "known",
    instruction: "inspect", state: "waiting_for_supervisor_review", threadId: "thread-1", output: "review",
    evidence: [{ id: "one", type: "commandExecution", status: "completed", command: "git status" }],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z" });
  first.saveTask({ id: PROPOSAL_ID, kind: "legacy", workspaceId: "known", workspaceRoot: "/registered/root",
    instruction: "prepare patch", state: "completed", output: "diff --git ...", evidence: [],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z" });
  first.saveProposal({ patchTaskId: PROPOSAL_ID, workspaceId: "known",
    workspaceRoot: "/registered/root", baseHead: "a".repeat(40), state: "proposed",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z" });
  first.close();
  const second = new SqliteStateStore(path);
  assert.equal(second.getTask(TASK_ID)?.threadId, "thread-1");
  assert.equal(second.getTask(TASK_ID)?.evidence.length, 1);
  assert.equal(second.getProposal(PROPOSAL_ID)?.baseHead, "a".repeat(40));
  second.close();
});


test("proposal state transitions are compare-and-set", () => {
  const path = join(mkdtempSync(join(tmpdir(), "bridge-state-transition-")), "state.sqlite3");
  const store = new SqliteStateStore(path);
  store.saveTask({ id: PROPOSAL_ID, kind: "legacy", workspaceId: "known", workspaceRoot: "/registered/root",
    instruction: "prepare patch", state: "completed", output: "diff", evidence: [],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z" });
  store.saveProposal({ patchTaskId: PROPOSAL_ID, workspaceId: "known", workspaceRoot: "/registered/root",
    baseHead: "a".repeat(40), state: "proposed", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z" });
  assert.equal(store.transitionProposal(PROPOSAL_ID, "proposed", "applying", "2026-01-01T00:00:02.000Z"), true);
  assert.equal(store.transitionProposal(PROPOSAL_ID, "proposed", "applying", "2026-01-01T00:00:03.000Z"), false);
  assert.equal(store.getProposal(PROPOSAL_ID)?.state, "applying");
  store.close();
});

test("a file-backed state database allows only one live store", () => {
  const path = join(mkdtempSync(join(tmpdir(), "bridge-state-lease-")), "state.sqlite3");
  const first = new SqliteStateStore(path);
  assert.throws(() => new SqliteStateStore(path), /already in use/u);
  first.close();
  const second = new SqliteStateStore(path);
  second.close();
});
