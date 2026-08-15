import { realpathSync } from "node:fs";
import { resolve } from "node:path";

import { CoreError, serializeError } from "../core/errors.js";
import type { SerializedError } from "../core/errors.js";
import { isId, newId } from "../core/ids.js";
import type { Id } from "../core/ids.js";
import type { Executor, ExecutorEvidence } from "../executors/executor.js";
import { MemoryStateStore } from "../state/state-store.js";
import type { PersistedTask, StateStore } from "../state/state-store.js";
import { RegisteredWorkspaceRegistry } from "../workspaces/registered-workspace-registry.js";

export interface RegisteredWorkspaceTaskRequest {
  readonly workspace_id: string;
  readonly instruction: string;
}

export type RegisteredWorkspaceTaskResult =
  | { readonly id: Id; readonly state: "completed"; readonly output: string }
  | { readonly id: Id; readonly state: "failed"; readonly error: SerializedError };

export type ExecutorFactory = (workspaceRoot: string) => Executor;
export type CompletedOutputTransform = (output: string) => string;
export type RegisteredWorkspaceTaskState = "queued" | "running" | "completed" | "failed";
export type ControlledTaskState = RegisteredWorkspaceTaskState | "waiting_for_supervisor_review";
export type TaskSnapshotDetail = "compact" | "standard" | "debug";

export interface TaskSnapshotOptions {
  readonly detail?: TaskSnapshotDetail | undefined;
  readonly since_revision?: string | undefined;
}

export interface ControlledTaskDebug {
  readonly kind: PersistedTask["kind"];
  readonly workspace_id: string;
  readonly thread_id?: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly evidence_count: number;
}

export interface ControlledTaskView {
  readonly taskId: Id;
  readonly state: ControlledTaskState;
  readonly ready?: boolean | undefined;
  readonly revision?: string | undefined;
  readonly unchanged?: boolean | undefined;
  readonly output?: string | undefined;
  readonly review_output?: string | undefined;
  readonly evidence?: readonly ExecutorEvidence[] | undefined;
  readonly error?: SerializedError | undefined;
  readonly debug?: ControlledTaskDebug | undefined;
}

export class RegisteredWorkspaceTaskService {
  readonly stateStore: StateStore;
  private readonly executors = new Map<Id, Executor>();

  constructor(
    private readonly registry: RegisteredWorkspaceRegistry,
    private readonly executorFactory: ExecutorFactory,
    stateStore: StateStore = new MemoryStateStore()
  ) {
    this.stateStore = stateStore;
    this.recoverInterruptedTasks();
  }

  runTask(request: RegisteredWorkspaceTaskRequest, transform?: CompletedOutputTransform): { taskId: Id } {
    const task = this.newTask("legacy", request);
    queueMicrotask(() => void this.runLegacy(task.id, transform));
    return { taskId: task.id };
  }

  status(taskId: unknown): { taskId: Id; state: RegisteredWorkspaceTaskState } | undefined {
    const task = this.get(taskId);
    if (task === undefined || task.kind !== "legacy" || task.state === "waiting_for_supervisor_review") return undefined;
    return { taskId: task.id, state: task.state };
  }

  result(taskId: unknown): RegisteredWorkspaceTaskResult | undefined {
    const task = this.get(taskId);
    if (task === undefined || task.kind !== "legacy" || (task.state !== "completed" && task.state !== "failed")) return undefined;
    return task.state === "completed"
      ? { id: task.id, state: "completed", output: task.output ?? "" }
      : { id: task.id, state: "failed", error: task.error ?? serializeError(new CoreError("INTERNAL_ERROR")) };
  }

  startTask(request: RegisteredWorkspaceTaskRequest): { taskId: Id } {
    const task = this.newTask("interactive", request);
    queueMicrotask(() => void this.executeInteractive(task.id));
    return { taskId: task.id };
  }

  taskView(taskId: unknown, options?: TaskSnapshotOptions): ControlledTaskView | undefined {
    const task = this.get(taskId);
    if (task === undefined) return undefined;
    if (options !== undefined) return snapshotTaskView(task, options);
    const base = {
      taskId: task.id,
      state: task.state,
      ...(task.kind === "interactive" ? { evidence: task.evidence } : {})
    };
    if (task.state === "queued" || task.state === "running") return { ...base, ready: false };
    if (task.state === "waiting_for_supervisor_review") return { ...base, ready: true, review_output: task.output ?? "" };
    if (task.state === "completed") return { ...base, ready: true, output: task.output ?? "" };
    return { ...base, ready: true, error: task.error ?? serializeError(new CoreError("INTERNAL_ERROR")) };
  }

  async controlTask(
    taskId: unknown,
    action: "continue" | "steer" | "interrupt" | "accept",
    instruction?: string
  ): Promise<ControlledTaskView> {
    const task = this.get(taskId);
    if (task === undefined || task.kind !== "interactive") throw new CoreError("INVALID_STATE_TRANSITION");

    if (action === "accept") {
      if (task.state !== "waiting_for_supervisor_review") throw new CoreError("INVALID_STATE_TRANSITION");
      this.save({ ...task, state: "completed" });
    } else if (action === "continue") {
      if (task.state !== "waiting_for_supervisor_review" || !instruction?.trim()) {
        throw new CoreError("INVALID_STATE_TRANSITION");
      }
      await this.verifyPersistedWorkspace(task);
      this.save({ ...task, instruction, state: "queued" });
      queueMicrotask(() => void this.executeInteractive(task.id));
    } else if (action === "steer") {
      const executor = this.executors.get(task.id);
      if (task.state !== "running" || !instruction?.trim() || executor?.steer === undefined) {
        throw new CoreError("INVALID_STATE_TRANSITION");
      }
      await executor.steer(instruction);
    } else {
      const executor = this.executors.get(task.id);
      if (task.state !== "running" || executor?.interrupt === undefined) throw new CoreError("INVALID_STATE_TRANSITION");
      await executor.interrupt();
    }
    return this.taskView(task.id)!;
  }

  private recoverInterruptedTasks(): void {
    for (const task of this.stateStore.listTasks()) {
      if (task.state === "queued" || task.state === "running") {
        this.save({
          ...task,
          state: "failed",
          output: undefined,
          error: serializeError(new CoreError("BRIDGE_RESTARTED"))
        });
      }
    }
  }

  private newTask(kind: PersistedTask["kind"], request: RegisteredWorkspaceTaskRequest): PersistedTask {
    const now = new Date().toISOString();
    const task: PersistedTask = {
      id: newId(),
      kind,
      workspaceId: request.workspace_id,
      instruction: request.instruction,
      state: "queued",
      evidence: [],
      createdAt: now,
      updatedAt: now
    };
    this.stateStore.saveTask(task);
    return task;
  }

  private get(value: unknown): PersistedTask | undefined {
    return isId(value) ? this.stateStore.getTask(value) : undefined;
  }

  private save(task: PersistedTask): void {
    this.stateStore.saveTask({ ...task, updatedAt: nextRevision(task.updatedAt) });
  }

  private async executeInteractive(taskId: Id): Promise<void> {
    let task = this.stateStore.getTask(taskId);
    if (task === undefined || task.kind !== "interactive") return;
    this.save({ ...task, state: "running" });

    try {
      const registration = this.registry.resolveExecution(task.workspaceId);
      const canonicalRoot = canonicalPath(registration.root);
      if (task.workspaceRoot !== undefined && task.workspaceRoot !== canonicalRoot) {
        throw new CoreError("WORKSPACE_PRECONDITION_FAILED");
      }
      task = this.stateStore.getTask(taskId) ?? task;
      this.save({ ...task, workspaceRoot: canonicalRoot });

      const executor = this.executorFactory(canonicalRoot);
      this.executors.set(taskId, executor);
      const result = await executor.execute({
        taskId,
        instruction: task.instruction,
        sandbox: "read-only",
        threadId: task.threadId,
        onEvidence: (evidence) => {
          const current = this.stateStore.getTask(taskId);
          if (current !== undefined) this.save({ ...current, evidence: evidence.slice(-50) });
        }
      });
      this.executors.delete(taskId);
      task = this.stateStore.getTask(taskId) ?? task;
      const common = {
        ...task,
        threadId: result.threadId ?? task.threadId,
        evidence: (result.evidence ?? task.evidence).slice(-50)
      };
      if (result.kind === "failed") {
        this.save({ ...common, state: "failed", error: result.error, output: undefined });
      } else if (result.kind === "interrupted") {
        this.save({
          ...common,
          state: "failed",
          output: undefined,
          error: serializeError(new CoreError("CODEX_EXECUTION_FAILED"))
        });
      } else {
        this.save({ ...common, state: "waiting_for_supervisor_review", output: result.output, error: undefined });
      }
    } catch (error) {
      this.executors.delete(taskId);
      task = this.stateStore.getTask(taskId) ?? task;
      this.save({ ...task, state: "failed", output: undefined, error: serializeError(error) });
    }
  }

  private async runLegacy(taskId: Id, transform?: CompletedOutputTransform): Promise<void> {
    let task = this.stateStore.getTask(taskId);
    if (task === undefined || task.kind !== "legacy") return;
    this.save({ ...task, state: "running" });

    try {
      const root = this.registry.resolve(task.workspaceId);
      const canonicalRoot = canonicalPath(root);
      task = this.stateStore.getTask(taskId) ?? task;
      if (task.workspaceRoot !== undefined && task.workspaceRoot !== canonicalRoot) {
        throw new CoreError("WORKSPACE_PRECONDITION_FAILED");
      }
      this.save({ ...task, workspaceRoot: canonicalRoot });
      const executor = this.executorFactory(canonicalRoot);
      const result = await executor.execute({ taskId, instruction: task.instruction });
      task = this.stateStore.getTask(taskId) ?? task;
      if (result.kind === "completed") {
        this.save({ ...task, state: "completed", output: transform === undefined ? result.output : transform(result.output), error: undefined });
      } else {
        this.save({
          ...task,
          state: "failed",
          output: undefined,
          error: result.kind === "failed" ? result.error : serializeError(new CoreError("CODEX_EXECUTION_FAILED"))
        });
      }
    } catch (error) {
      task = this.stateStore.getTask(taskId) ?? task;
      this.save({ ...task, state: "failed", output: undefined, error: serializeError(error) });
    }
  }

  private async verifyPersistedWorkspace(task: PersistedTask): Promise<void> {
    if (task.workspaceRoot === undefined) throw new CoreError("WORKSPACE_PRECONDITION_FAILED");
    const registration = this.registry.resolveExecution(task.workspaceId);
    const currentRoot = canonicalPath(registration.root);
    if (currentRoot !== task.workspaceRoot) throw new CoreError("WORKSPACE_PRECONDITION_FAILED");
  }
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(resolve(path));
  } catch {
    throw new CoreError("WORKSPACE_PRECONDITION_FAILED");
  }
}

function snapshotTaskView(task: PersistedTask, options: TaskSnapshotOptions): ControlledTaskView {
  const detail = options.detail ?? "standard";
  const base = {
    taskId: task.id,
    state: task.state,
    ready: task.state !== "queued" && task.state !== "running",
    revision: task.updatedAt
  };
  if (options.since_revision === task.updatedAt) {
    const unchanged = { ...base, unchanged: true };
    return task.state === "failed"
      ? { ...unchanged, error: task.error ?? serializeError(new CoreError("INTERNAL_ERROR")) }
      : unchanged;
  }

  const common = {
    ...base,
    ...(options.since_revision === undefined ? {} : { unchanged: false }),
    ...(detail !== "compact" && task.kind === "interactive" ? { evidence: task.evidence } : {}),
    ...(detail === "debug" ? { debug: taskDebug(task) } : {})
  };
  if (task.state === "queued" || task.state === "running") return common;
  if (task.state === "waiting_for_supervisor_review") return { ...common, review_output: task.output ?? "" };
  if (task.state === "completed") return { ...common, output: task.output ?? "" };
  return { ...common, error: task.error ?? serializeError(new CoreError("INTERNAL_ERROR")) };
}

function taskDebug(task: PersistedTask): ControlledTaskDebug {
  return {
    kind: task.kind,
    workspace_id: task.workspaceId,
    ...(task.threadId === undefined ? {} : { thread_id: task.threadId }),
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    evidence_count: task.evidence.length
  };
}

function nextRevision(previous: string): string {
  const candidate = new Date().toISOString();
  const previousTime = Date.parse(previous);
  const candidateTime = Date.parse(candidate);
  if (!Number.isFinite(previousTime) || !Number.isFinite(candidateTime) || candidateTime > previousTime) return candidate;
  return new Date(previousTime + 1).toISOString();
}
