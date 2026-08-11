import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ERROR_CODES } from "../core/errors.js";
import type { SerializedError } from "../core/errors.js";
import { isId } from "../core/ids.js";
import type { Id } from "../core/ids.js";
import type { ExecutorEvidence } from "../executors/executor.js";

export type PersistedTaskState = "queued" | "running" | "waiting_for_supervisor_review" | "completed" | "failed";
export type PersistedProposalState = "proposed" | "applying" | "applied";

export interface PersistedTask {
  readonly id: Id;
  readonly kind: "interactive" | "legacy";
  readonly workspaceId: string;
  readonly workspaceRoot?: string | undefined;
  readonly instruction: string;
  readonly state: PersistedTaskState;
  readonly threadId?: string | undefined;
  readonly output?: string | undefined;
  readonly error?: SerializedError | undefined;
  readonly evidence: readonly ExecutorEvidence[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PersistedProposal {
  readonly patchTaskId: Id;
  readonly workspaceId: string;
  readonly workspaceRoot: string;
  readonly baseHead: string;
  readonly state: PersistedProposalState;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StateStore {
  saveTask(task: PersistedTask): void;
  getTask(id: Id): PersistedTask | undefined;
  listTasks(): PersistedTask[];
  saveProposal(proposal: PersistedProposal): void;
  getProposal(id: Id): PersistedProposal | undefined;
  listProposals(): PersistedProposal[];
  transitionProposal(id: Id, from: PersistedProposalState, to: PersistedProposalState, updatedAt: string): boolean;
  close?(): void;
}

export class MemoryStateStore implements StateStore {
  private readonly tasks = new Map<Id, PersistedTask>();
  private readonly proposals = new Map<Id, PersistedProposal>();

  saveTask(task: PersistedTask): void {
    this.tasks.set(task.id, structuredClone(task));
  }

  getTask(id: Id): PersistedTask | undefined {
    const value = this.tasks.get(id);
    return value === undefined ? undefined : structuredClone(value);
  }

  listTasks(): PersistedTask[] {
    return [...this.tasks.values()].map((value) => structuredClone(value));
  }

  saveProposal(proposal: PersistedProposal): void {
    this.proposals.set(proposal.patchTaskId, structuredClone(proposal));
  }

  getProposal(id: Id): PersistedProposal | undefined {
    const value = this.proposals.get(id);
    return value === undefined ? undefined : structuredClone(value);
  }

  listProposals(): PersistedProposal[] {
    return [...this.proposals.values()].map((value) => structuredClone(value));
  }

  transitionProposal(id: Id, from: PersistedProposalState, to: PersistedProposalState, updatedAt: string): boolean {
    const current = this.proposals.get(id);
    if (current === undefined || current.state !== from) return false;
    this.proposals.set(id, structuredClone({ ...current, state: to, updatedAt }));
    return true;
  }
}

type TaskRow = {
  id: string;
  kind: string;
  workspace_id: string;
  workspace_root: string | null;
  instruction: string;
  state: string;
  thread_id: string | null;
  output: string | null;
  error_json: string | null;
  evidence_json: string;
  created_at: string;
  updated_at: string;
};

type ProposalRow = {
  patch_task_id: string;
  workspace_id: string;
  workspace_root: string;
  base_head: string;
  state: string;
  created_at: string;
  updated_at: string;
};

type LeaseRow = { owner_id: string; pid: number | bigint };

const TASK_STATES = new Set<PersistedTaskState>(["queued", "running", "waiting_for_supervisor_review", "completed", "failed"]);
const PROPOSAL_STATES = new Set<PersistedProposalState>(["proposed", "applying", "applied"]);
const ERROR_CODE_SET = new Set<string>(ERROR_CODES);

export class SqliteStateStore implements StateStore {
  private readonly db: DatabaseSync;
  private readonly ownerId = randomUUID();
  private readonly leased: boolean;
  private closed = false;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('interactive', 'legacy')),
        workspace_id TEXT NOT NULL,
        workspace_root TEXT,
        instruction TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'waiting_for_supervisor_review', 'completed', 'failed')),
        thread_id TEXT,
        output TEXT,
        error_json TEXT,
        evidence_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS patch_proposals (
        patch_task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        base_head TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('proposed', 'applying', 'applied')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bridge_lease (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        owner_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        started_at TEXT NOT NULL
      );
    `);
    this.leased = path !== ":memory:";
    if (this.leased) this.acquireLease();
  }

  saveTask(task: PersistedTask): void {
    this.db.prepare(`
      INSERT INTO tasks (
        id, kind, workspace_id, workspace_root, instruction, state, thread_id, output,
        error_json, evidence_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind=excluded.kind,
        workspace_id=excluded.workspace_id,
        workspace_root=excluded.workspace_root,
        instruction=excluded.instruction,
        state=excluded.state,
        thread_id=excluded.thread_id,
        output=excluded.output,
        error_json=excluded.error_json,
        evidence_json=excluded.evidence_json,
        updated_at=excluded.updated_at
    `).run(
      task.id,
      task.kind,
      task.workspaceId,
      task.workspaceRoot ?? null,
      task.instruction,
      task.state,
      task.threadId ?? null,
      task.output ?? null,
      task.error === undefined ? null : JSON.stringify(task.error),
      JSON.stringify(task.evidence),
      task.createdAt,
      task.updatedAt
    );
  }

  getTask(id: Id): PersistedTask | undefined {
    return taskFromRow(this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined);
  }

  listTasks(): PersistedTask[] {
    return (this.db.prepare("SELECT * FROM tasks").all() as TaskRow[])
      .map(taskFromRow)
      .filter((task): task is PersistedTask => task !== undefined);
  }

  saveProposal(proposal: PersistedProposal): void {
    this.db.prepare(`
      INSERT INTO patch_proposals (
        patch_task_id, workspace_id, workspace_root, base_head, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(patch_task_id) DO UPDATE SET
        workspace_id=excluded.workspace_id,
        workspace_root=excluded.workspace_root,
        base_head=excluded.base_head,
        state=excluded.state,
        updated_at=excluded.updated_at
    `).run(
      proposal.patchTaskId,
      proposal.workspaceId,
      proposal.workspaceRoot,
      proposal.baseHead,
      proposal.state,
      proposal.createdAt,
      proposal.updatedAt
    );
  }

  getProposal(id: Id): PersistedProposal | undefined {
    return proposalFromRow(this.db.prepare("SELECT * FROM patch_proposals WHERE patch_task_id = ?").get(id) as ProposalRow | undefined);
  }

  listProposals(): PersistedProposal[] {
    return (this.db.prepare("SELECT * FROM patch_proposals").all() as ProposalRow[])
      .map(proposalFromRow)
      .filter((proposal): proposal is PersistedProposal => proposal !== undefined);
  }

  transitionProposal(id: Id, from: PersistedProposalState, to: PersistedProposalState, updatedAt: string): boolean {
    const result = this.db.prepare(`
      UPDATE patch_proposals
      SET state = ?, updated_at = ?
      WHERE patch_task_id = ? AND state = ?
    `).run(to, updatedAt, id, from);
    return Number(result.changes) === 1;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.leased) {
      try {
        this.db.prepare("DELETE FROM bridge_lease WHERE singleton = 1 AND owner_id = ?").run(this.ownerId);
      } catch {
        // Best-effort cleanup. A dead PID is reclaimed on the next startup.
      }
    }
    this.db.close();
  }

  private acquireLease(): void {
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const lease = this.db.prepare("SELECT owner_id, pid FROM bridge_lease WHERE singleton = 1").get() as LeaseRow | undefined;
      if (lease !== undefined && processAlive(Number(lease.pid))) {
        throw new Error("State database is already in use by another bridge process.");
      }
      this.db.prepare("DELETE FROM bridge_lease WHERE singleton = 1").run();
      this.db.prepare("INSERT INTO bridge_lease (singleton, owner_id, pid, started_at) VALUES (1, ?, ?, ?)")
        .run(this.ownerId, process.pid, new Date().toISOString());
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* no active transaction */ }
      this.db.close();
      if (error instanceof Error && error.message === "State database is already in use by another bridge process.") throw error;
      throw new Error("Could not acquire exclusive access to the state database.");
    }
  }
}

function taskFromRow(row: TaskRow | undefined): PersistedTask | undefined {
  if (row === undefined || !isId(row.id) || (row.kind !== "interactive" && row.kind !== "legacy") ||
      row.workspace_id.length === 0 || row.instruction.length === 0 || !TASK_STATES.has(row.state as PersistedTaskState) ||
      (row.workspace_root !== null && !isAbsolute(row.workspace_root))) return undefined;
  try {
    const evidence = JSON.parse(row.evidence_json) as unknown;
    const error = row.error_json === null ? undefined : parseSerializedError(JSON.parse(row.error_json) as unknown);
    if (!Array.isArray(evidence) || (row.error_json !== null && error === undefined)) return undefined;
    return {
      id: row.id,
      kind: row.kind,
      workspaceId: row.workspace_id,
      ...(row.workspace_root === null ? {} : { workspaceRoot: row.workspace_root }),
      instruction: row.instruction,
      state: row.state as PersistedTaskState,
      ...(row.thread_id === null ? {} : { threadId: row.thread_id }),
      ...(row.output === null ? {} : { output: row.output }),
      ...(error === undefined ? {} : { error }),
      evidence: evidence as ExecutorEvidence[],
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  } catch {
    return undefined;
  }
}

function proposalFromRow(row: ProposalRow | undefined): PersistedProposal | undefined {
  if (row === undefined || !isId(row.patch_task_id) || row.workspace_id.length === 0 ||
      !isAbsolute(row.workspace_root) || !/^[0-9a-f]{40,64}$/u.test(row.base_head) ||
      !PROPOSAL_STATES.has(row.state as PersistedProposalState)) return undefined;
  return {
    patchTaskId: row.patch_task_id,
    workspaceId: row.workspace_id,
    workspaceRoot: row.workspace_root,
    baseHead: row.base_head,
    state: row.state as PersistedProposalState,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function parseSerializedError(value: unknown): SerializedError | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.code !== "string" || typeof record.message !== "string" || !ERROR_CODE_SET.has(record.code)) return undefined;
  return { code: record.code as SerializedError["code"], message: record.message };
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
