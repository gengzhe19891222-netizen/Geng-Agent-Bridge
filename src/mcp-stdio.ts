#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { CodexExecutor } from "./executors/codex-executor.js";
import { serializeError } from "./core/errors.js";
import { RegisteredWorkspaceTaskService } from "./tasks/registered-workspace-task-service.js";
import type { ControlledTaskView } from "./tasks/registered-workspace-task-service.js";
import { ControlledPatchService } from "./tasks/controlled-patch-service.js";
import { RegisteredWorkspaceRegistry } from "./workspaces/registered-workspace-registry.js";
import { SqliteStateStore } from "./state/state-store.js";

const WorkspaceConfigSchema = z.array(z.object({
  id: z.string().min(1),
  root: z.string().min(1),
  allow_write: z.boolean().optional()
}).strict());

function jsonContent(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }]
  };
}

function unknownTask() {
  return {
    isError: true,
    ...jsonContent({ error: "UNKNOWN_TASK" })
  };
}

function taskResultPayload(view: ControlledTaskView) {
  return {
    task_id: view.taskId,
    state: view.state,
    ready: view.ready,
    ...(view.revision === undefined ? {} : { revision: view.revision }),
    ...(view.unchanged === undefined ? {} : { unchanged: view.unchanged }),
    ...(view.output === undefined ? {} : { output: view.output }),
    ...(view.review_output === undefined ? {} : { review_output: view.review_output }),
    ...(view.evidence === undefined ? {} : { evidence: view.evidence }),
    ...(view.error === undefined ? {} : { error: view.error }),
    ...(view.debug === undefined ? {} : { debug: view.debug })
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 1 && !(args.length === 3 && args[1] === "--state-db"))
    throw new Error("Usage: node dist/src/mcp-stdio.js /absolute/path/to/workspaces.json [--state-db /absolute/path/to/state.sqlite3]");
  const configPath = args[0];
  if (configPath === undefined) throw new Error("Workspace configuration path is required.");
  const explicitDbPath = args[2];
  if (explicitDbPath !== undefined && !isAbsolute(explicitDbPath)) throw new Error("State database path must be absolute.");
  const dbPath = explicitDbPath ?? join(homedir(), ".geng-engineering-bridge", "state.sqlite3");
  const stateStore = new SqliteStateStore(dbPath);
  process.once("exit", () => stateStore.close());
  const entries = WorkspaceConfigSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
  const registry = new RegisteredWorkspaceRegistry(entries);
  const service = new RegisteredWorkspaceTaskService(
    registry,
    (workspaceRoot) => new CodexExecutor(workspaceRoot), stateStore
  );
  const controlledPatches = new ControlledPatchService(registry, service);
  const server = new McpServer({ name: "engineering-bridge", version: "1.0.0-rc.1" });

  server.registerTool("run_task", {
    description: "Run a read-only Codex task in a pre-registered workspace. This tool does not modify workspace files.",
    inputSchema: {
      workspace_id: z.string().min(1),
      instruction: z.string().min(1)
    }
  }, ({ workspace_id, instruction }) => {
    const { taskId } = service.startTask({ workspace_id, instruction });
    return jsonContent({ task_id: taskId });
  });

  server.registerTool("task_result", {
    description: "Retrieve the completed output or safe error for a task. This tool is read-only.",
    inputSchema: {
      task_id: z.string(),
      since_revision: z.string().optional(),
      detail: z.enum(["compact", "standard", "debug"]).optional()
    }
  }, ({ task_id, since_revision, detail }) => {
    const view = service.taskView(task_id, { detail: detail ?? "standard", since_revision });
    if (view === undefined) return unknownTask();
    return jsonContent(taskResultPayload(view));
  });

  server.registerTool("control_task", {
    description: "Steer or interrupt a running task, continue a reviewed task, or accept reviewed output.",
    inputSchema: {
      task_id: z.string(),
      action: z.enum(["continue", "steer", "interrupt", "accept"]),
      instruction: z.string().optional()
    }
  }, async ({ task_id, action, instruction }) => {
    if (service.taskView(task_id) === undefined) return unknownTask();
    try {
      const view = await service.controlTask(task_id, action, instruction);
      return jsonContent({ task_id: view.taskId, state: view.state });
    } catch (error) {
      return { isError: true, ...jsonContent({ error: serializeError(error) }) };
    }
  });

  server.registerTool("generate_controlled_patch", {
    description: "Generate a read-only patch proposal for review in a write-enabled Git workspace; it does not apply changes.",
    inputSchema: {
      workspace_id: z.string().min(1),
      change_request: z.string().min(1)
    }
  }, async ({ workspace_id, change_request }) => {
    const proposal = await controlledPatches.generate({ workspace_id, change_request });
    return jsonContent({ task_id: proposal.taskId, base_head: proposal.baseHead });
  });

  server.registerTool("apply_controlled_patch", {
    description: "Apply one reviewed patch proposal after exact APPLY confirmation. This tool can modify validated tracked text files or add absent 100644 text files, but never stages, commits, or pushes.",
    inputSchema: {
      patch_task_id: z.string().min(1),
      confirmation: z.literal("APPLY")
    }
  }, async ({ patch_task_id, confirmation }) => jsonContent(
    await controlledPatches.apply({ patch_task_id, confirmation })
  ));

  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Failed to start engineering-bridge.";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
