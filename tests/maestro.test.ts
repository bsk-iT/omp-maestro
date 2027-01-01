import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import maestroExtension from "../extensions/maestro";

/**
 * Drives the extension with stubbed `pi`/`ctx`, the way the Verdict harness does, plus a
 * real-exec `pi.exec` (git/gh-spawned for setup verification) so the git tool is exercised
 * against real repositories. Handlers accumulate per event, like the host.
 */
type Handler = (event: unknown, ctx: unknown) => unknown;
type ExecCall = { command: string; args: string[]; cwd?: string };
type ExecResult = { stdout: string; stderr: string; code: number };

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
/** Every harness fires session_shutdown between tests, so module registries never leak. */
const harnessCleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of harnessCleanups.splice(0)) await cleanup();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): ExecResult {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { stdout: run.stdout ?? "", stderr: run.stderr ?? "", code: run.status ?? 1 };
}

function makeRepo(): string {
  const dir = tempDir("maestro-repo-");
  expect(git(dir, ["init", "-b", "main"]).code).toBe(0);
  expect(git(dir, ["config", "user.email", "test@example.invalid"]).code).toBe(0);
  expect(git(dir, ["config", "user.name", "Maestro Test"]).code).toBe(0);
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n", "utf8");
  expect(git(dir, ["add", "a.txt"]).code).toBe(0);
  expect(git(dir, ["commit", "-m", "initial"]).code).toBe(0);
  return dir;
}

/**
 * Canonical GitHub URL whose transport is simulated locally: `url.<bare>.insteadOf`
 * rewrites it to the local bare repo, so ls-remote/push run offline against the bare
 * while `git remote get-url` reports the canonical URL (slug parsing + --repo pinning
 * are exercised without any network).
 */
function canonicalOrigin(repo: string, bare: string, slug = "bsk-iT/maestro-fixture"): void {
  const canonical = `https://github.com/${slug}.git`;
  const bareFwd = bare.replace(/\\/g, "/");
  expect(git(repo, ["remote", "add", "origin", canonical]).code).toBe(0);
  expect(git(repo, ["config", `url.${bareFwd}.insteadOf`, canonical]).code).toBe(0);
}

/** Pushes the repo root commit as `main` and HEAD as `branch` to a fresh bare remote (a genuinely published branch head for PR fixtures). The repo must already be on `branch`. */
function pushHeadAsPrFixture(repo: string, branch: string): string {
  const bare = tempDir("maestro-bare-");
  expect(git(bare, ["init", "--bare"]).code).toBe(0);
  canonicalOrigin(repo, bare);
  const root = git(repo, ["rev-list", "--max-parents=0", "HEAD"]).stdout.trim().split(/\r?\n/)[0] ?? "";
  expect(root).toBeTruthy();
  expect(git(repo, ["push", "origin", `${root}:refs/heads/main`, `HEAD:refs/heads/${branch}`]).code).toBe(0);
  expect(git(repo, ["branch", `--set-upstream-to=origin/${branch}`, branch]).code).toBe(0);
  return bare;
}

function makeVault(): string {
  const dir = tempDir("maestro-vault-");
  fs.mkdirSync(path.join(dir, ".obsidian"), { recursive: true });
  return dir;
}

/** Two nested known `Projetos` roots (both ancestors of the vault) under one temp base. */
function makeProjectsFixture() {
  const base = tempDir("maestro-projects-");
  const rootA = path.join(base, "Projetos");
  const rootB = path.join(rootA, "inner-zx1", "Projetos");
  const alpha = path.join(rootA, "proj-alpha-zx1");
  const sharedA = path.join(rootA, "proj-shared-zx1");
  const sharedB = path.join(rootB, "proj-shared-zx1");
  const meu = path.join(rootA, "Meu");
  const meuProjeto = path.join(rootA, "Meu projeto");
  const app = path.join(rootA, "app");
  for (const dir of [alpha, sharedA, sharedB, meu, meuProjeto, app]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(alpha, "secret.txt"), "codigo-secreto-zx1", "utf8");
  const vault = path.join(rootB, "vault-zx1");
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  return { alpha, sharedA, sharedB, meu, meuProjeto, app, rootB, vault };
}

let catalogWriteSeq = 0;
/** Writes `<cwd>/.omp/projects.json` and bumps mtime so same-tick rewrites never hit a stale cache. */
function writeCatalog(cwd: string, data: unknown): string {
  const dir = path.join(cwd, ".omp");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "projects.json");
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data), "utf8");
  const stamp = new Date(Date.now() + 2000 + ++catalogWriteSeq * 1000);
  fs.utimesSync(file, stamp, stamp);
  return file;
}

/** A scratch dir outside the system temp: the subagent barrier exempts system-temp repos. */
function nonTempDir(): string {
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".maestro-test-"));
  tempDirs.push(dir);
  return dir;
}

type HarnessOpts = {
  cwd?: string;
  sessionId?: string;
  bus?: Map<string, Set<(data: unknown) => void>>;
  branch?: { type: string; customType: string; data: unknown }[];
  hasUI?: boolean;
  /** Durable registry dir for this instance (tests isolate it; default is a fresh temp dir, never the real profile). */
  registryDir?: string;
  /** tool_call input delivery model: true (default) each handler sees the prior revision;
   *  false every handler sees the original input and the last returned revision wins (host). */
  chainToolCallInput?: boolean;
};

function harness(opts: HarnessOpts = {}) {
  const cwd = opts.cwd ?? makeVault();
  let sessionId = opts.sessionId ?? "session-a";
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Handler>();
  const tools = new Map<string, { execute: Handler }>();
  const entries: { type: string; customType: string; data: unknown }[] = [...(opts.branch ?? [])];
  const notices: string[] = [];
  const statuses = new Map<string, string>();
  const execCalls: ExecCall[] = [];
  let runningJobs: unknown[] = [];
  let ghResult: ExecResult = { stdout: "https://example.invalid/pr/1\n", stderr: "", code: 0 };
  const cancelCalls: string[] = [];
  const cancelResults = new Map<string, boolean>();
  let cancelDefault = true;
  let verdictResponder: ((payload: Record<string, unknown>) => Record<string, unknown> | null) | null = null;
  let responderRegistered = false;
  const healthResponders = new Map<string, (payload: Record<string, unknown>) => Record<string, unknown> | null>();
  const healthChannelsRegistered = new Set<string>();
  let callSeq = 0;

  const registryDir = opts.registryDir ?? tempDir("maestro-registry-");
  const previousRegistryEnv = process.env.MAESTRO_REGISTRY_DIR;
  process.env.MAESTRO_REGISTRY_DIR = registryDir;
  const bus = opts.bus ?? new Map<string, Set<(data: unknown) => void>>();
  const busEmit = (channel: string, data: unknown): void => {
    for (const listener of [...(bus.get(channel) ?? [])]) {
      try {
        listener(data);
      } catch {
        // The real bus contains listener throws, like the Verdict harness models.
      }
    }
  };

  const chain = (): Record<string, unknown> => {
    const schema: Record<string, unknown> = {};
    schema.optional = () => schema;
    return schema;
  };

  const execImpl = async (command: string, args: string[], options?: { cwd?: string }): Promise<ExecResult> => {
    execCalls.push({ command, args: [...args], cwd: options?.cwd });
    if (command === "gh") return ghResult;
    const run = spawnSync(command, args, { cwd: options?.cwd, encoding: "utf8" });
    return { stdout: run.stdout ?? "", stderr: run.stderr ?? "", code: run.status ?? 1 };
  };

  const pi = {
    zod: { object: () => ({}), string: () => chain(), enum: () => chain(), array: () => chain(), boolean: () => chain() },
    events: {
      on: (channel: string, listener: (data: unknown) => void) => {
        let listeners = bus.get(channel);
        if (!listeners) {
          listeners = new Set();
          bus.set(channel, listeners);
        }
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      emit: busEmit,
    },
    on: (event: string, handler: Handler) => {
      const listForEvent = handlers.get(event) ?? [];
      listForEvent.push(handler);
      handlers.set(event, listForEvent);
    },
    registerCommand: (name: string, def: { handler: Handler }) => commands.set(name, def.handler),
    registerTool: (def: { name: string; execute: Handler }) => tools.set(def.name, def),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    exec: execImpl,
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
  };

  const makeCtx = (over: { sessionId?: string; agentKind?: string; hasUI?: boolean; cwd?: string; parentId?: string } = {}): Record<string, unknown> => ({
    cwd: over.cwd ?? cwd,
    agent: {
      kind: over.agentKind ?? "main",
      id: over.sessionId ?? sessionId,
      name: over.agentKind ?? "main",
      depth: 0,
      ...(over.parentId ? { parentId: over.parentId } : {}),
    },
    hasUI: over.hasUI ?? opts.hasUI ?? true,
    ui: {
      notify: (message: string) => notices.push(message),
      setStatus: (key: string, value: string) => statuses.set(key, value),
    },
    sessionManager: { getSessionId: () => over.sessionId ?? sessionId, getBranch: () => entries },
    getAsyncJobSnapshot: () => ({ running: runningJobs, recent: [], delivery: {} }),
    cancelAsyncJob: (id: string) => {
      cancelCalls.push(id);
      return cancelResults.get(id) ?? cancelDefault;
    },
    models: {
      current: () => "test/openai",
      resolve: (spec: string) => (spec === "@verifier" ? "anthropic/claude-opus-5" : spec),
      family: (model: unknown) => String(model).split("/")[0],
    },
  });

  const defaultCtx = makeCtx();

  const emit = async (event: string, payload: unknown, ctx: unknown = defaultCtx): Promise<unknown[]> => {
    const results: unknown[] = [];
    for (const handler of handlers.get(event) ?? []) results.push(await handler(payload, ctx));
    return results;
  };

  harnessCleanups.push(async () => {
    await emit("session_shutdown", {}, defaultCtx);
    if (previousRegistryEnv === undefined) delete process.env.MAESTRO_REGISTRY_DIR;
    else process.env.MAESTRO_REGISTRY_DIR = previousRegistryEnv;
  });

  return {
    pi: pi as unknown as ExtensionAPI,
    ctx: defaultCtx,
    makeCtx,
    cwd,
    registryDir,
    entries,
    notices,
    statuses,
    execCalls,
    tools,
    handlers,
    emit,
    setSessionId: (id: string) => {
      sessionId = id;
    },
    setRunningJobs: (jobs: unknown[]) => {
      runningJobs = jobs;
    },
    cancelCalls,
    setCancelResult: (id: string, value: boolean) => {
      cancelResults.set(id, value);
    },
    setCancelDefault: (value: boolean) => {
      cancelDefault = value;
    },
    lifecycle: (payload: unknown) => busEmit("task:subagent:lifecycle", payload),
    setGhResult: (result: ExecResult) => {
      ghResult = result;
    },
    setVerdictResponder: (fn: ((payload: Record<string, unknown>) => Record<string, unknown> | null) | null) => {
      verdictResponder = fn;
      if (fn && !responderRegistered) {
        responderRegistered = true;
        const listeners = bus.get("verdict:query") ?? new Set<(data: unknown) => void>();
        listeners.add((data) => {
          const payload = recordOf(data);
          if (!payload || payload.version !== 1 || typeof payload.respond !== "function" || !verdictResponder) return;
          const response = verdictResponder(payload);
          if (response) (payload.respond as (status: unknown) => void)(response);
        });
        bus.set("verdict:query", listeners);
      }
    },
    queryBus: (sid: string, root?: string): unknown[] => {
      const responses: unknown[] = [];
      busEmit("verdict:query", {
        version: 1,
        sessionId: sid,
        ...(root !== undefined ? { root } : {}),
        respond: (status: unknown) => responses.push(status),
      });
      return responses;
    },
    setHealthResponder: (channel: string, fn: (payload: Record<string, unknown>) => Record<string, unknown> | null) => {
      healthResponders.set(channel, fn);
      if (!healthChannelsRegistered.has(channel)) {
        healthChannelsRegistered.add(channel);
        const listeners = bus.get(channel) ?? new Set<(data: unknown) => void>();
        listeners.add((data) => {
          const payload = recordOf(data);
          const responder = healthResponders.get(channel);
          if (!payload || payload.version !== 1 || typeof payload.respond !== "function" || !responder) return;
          const response = responder(payload);
          if (response) (payload.respond as (status: unknown) => void)(response);
        });
        bus.set(channel, listeners);
      }
    },
    healthBus: (channel: string, sid: string): unknown[] => {
      const responses: unknown[] = [];
      busEmit(channel, { version: 1, sessionId: sid, respond: (status: unknown) => responses.push(status) });
      return responses;
    },
    start: (ctx: unknown = defaultCtx) => emit("session_start", {}, ctx),
    stop: (ctx: unknown = defaultCtx) => emit("session_stop", {}, ctx),
    command: async (name: string, args: string, ctx: unknown = defaultCtx) => {
      await commands.get(name)!(args, ctx);
    },
    statusText: () => notices.join("\n"),
    toolCall: async (
      toolName: string,
      input: unknown,
      over: { ctx?: unknown; id?: string; parentToolCallId?: string } = {},
    ): Promise<{ blocked: boolean; id: string; reason: string; input: unknown }> => {
      const id = over.id ?? `call-${++callSeq}`;
      const event: Record<string, unknown> = { toolName, input, toolCallId: id };
      if (over.parentToolCallId) event.parentToolCallId = over.parentToolCallId;
      // Two delivery models: chained (each handler sees the prior revision) or the host's
      // (every handler sees the original input, last returned revision wins). First block
      // short-circuits in both, like the host.
      const chained = opts.chainToolCallInput !== false;
      const originalInput = input;
      const results: unknown[] = [];
      let lastRevision: unknown;
      for (const handler of handlers.get("tool_call") ?? []) {
        event.input = chained ? event.input : originalInput;
        const result = await handler(event, over.ctx ?? defaultCtx);
        results.push(result);
        const body = recordOf(result);
        if (body?.block === true) break;
        const revised = body?.input;
        if (revised !== null && typeof revised === "object") {
          lastRevision = revised;
          if (chained) event.input = revised;
        }
      }
      const blockedResult = results.map(recordOf).find((result) => result?.block === true);
      return {
        blocked: Boolean(blockedResult),
        id,
        reason: typeof blockedResult?.reason === "string" ? blockedResult.reason : "",
        input: chained ? event.input : (lastRevision ?? originalInput),
      };
    },
    toolResult: async (toolName: string, id: string, ctx: unknown = defaultCtx, isError = false) => {
      await emit("tool_result", { toolName, input: {}, toolCallId: id, isError }, ctx);
    },
    toolResultFleet: async (
      toolName: string,
      id: string,
      result: { input?: unknown; content?: unknown; details?: unknown; isError?: boolean },
      ctx: unknown = defaultCtx,
    ) => {
      await emit(
        "tool_result",
        { toolName, input: result.input ?? {}, toolCallId: id, content: result.content, details: result.details, isError: result.isError === true },
        ctx,
      );
    },
    fleetTool: async (
      params: unknown,
      ctx: unknown = defaultCtx,
    ): Promise<{ text: string; isError: boolean; details: Record<string, unknown> }> => {
      const tool = tools.get("maestro_fleet")!;
      const body = recordOf(await tool.execute("fleet-call", params, undefined, undefined, ctx));
      const first = Array.isArray(body?.content) ? recordOf(body.content[0]) : undefined;
      return {
        text: typeof first?.text === "string" ? first.text : "",
        isError: body?.isError === true,
        details: recordOf(body?.details) ?? {},
      };
    },
    gitTool: async (params: unknown, ctx: unknown = defaultCtx): Promise<{ text: string; isError: boolean }> => {
      const tool = tools.get("maestro_git")!;
      const body = recordOf(await tool.execute("git-call", params, undefined, undefined, ctx));
      const first = Array.isArray(body?.content) ? recordOf(body.content[0]) : undefined;
      return { text: typeof first?.text === "string" ? first.text : "", isError: body?.isError === true };
    },
    locateTool: async (
      params: unknown,
      ctx: unknown = defaultCtx,
    ): Promise<{ text: string; isError: boolean; candidates: unknown }> => {
      const tool = tools.get("maestro_locate_project")!;
      const body = recordOf(await tool.execute("locate-call", params, undefined, undefined, ctx));
      const first = Array.isArray(body?.content) ? recordOf(body.content[0]) : undefined;
      return {
        text: typeof first?.text === "string" ? first.text : "",
        isError: body?.isError === true,
        candidates: recordOf(body?.details)?.candidates,
      };
    },
    /** Arms maestro and clears accumulated notices so status assertions read one command. */
    arm: async (mode: "on" | "once") => {
      await commands.get("maestro")!(mode, defaultCtx);
      notices.length = 0;
    },
  };
}

async function armedHarness(opts: HarnessOpts = {}) {
  const h = harness(opts);
  maestroExtension(h.pi);
  await h.start();
  await h.arm("on");
  return h;
}

describe("maestro policy (main agent)", () => {
  test("free coordination tools always pass", async () => {
    const h = await armedHarness();
    for (const tool of ["task", "wait", "ask", "todo", "context_notes", "recall", "retain", "reflect", "web_search", "maestro_git", "maestro_locate_project"]) {
      expect((await h.toolCall(tool, {})).blocked, tool).toBe(false);
    }
  });

  test("maestro_git is registered as a top-level (essential) tool", async () => {
    const h = harness();
    maestroExtension(h.pi);
    const def = recordOf(h.tools.get("maestro_git"));
    expect(def?.loadMode).toBe("essential");
    expect(recordOf(h.tools.get("maestro_locate_project"))?.loadMode).toBe("essential");
  });

  test("bash tool-command form is blocked; the direct maestro_git call reaches execute and commits without prompting", async () => {
    const repo = makeRepo();
    const h = await armedHarness({ cwd: repo });
    fs.appendFileSync(path.join(repo, "a.txt"), "direct\n", "utf8");
    const judged = await h.toolCall("bash", { command: `maestro_git -j '{"op":"status","cwd":"${fwd(repo)}"}'` });
    expect(judged.blocked).toBe(true);
    expect(judged.reason).toContain("maestro_git directly");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "direct" });
    expect(result.isError).toBe(false);
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).not.toBe(headBefore);
  });

  test("bash tool-command forms (maestro_git and memory) are all blocked for the main agent", async () => {
    const h = await armedHarness();
    const blocked = [
      "maestro_git status @probe.ts",
      "maestro_git -j '{}'",
      "retain -j '{}'",
      "recall -j '{}'",
      "reflect -j '{}'",
      "memory_edit -j '{}'",
      "maestro_git -j '{}' && git status",
      "git status",
    ];
    for (const command of blocked) {
      const result = await h.toolCall("bash", { command });
      expect(result.blocked, command).toBe(true);
      expect(result.reason, command).toContain("maestro_git directly");
    }
  });

  test("execution and unknown tools are blocked with a delegation reason", async () => {
    const h = await armedHarness();
    for (const tool of ["bash", "eval", "ast_edit", "debug", "apply_patch", "mcp__server_tool", "made_up_tool", "lsp"]) {
      const result = await h.toolCall(tool, tool === "lsp" ? { action: "rename", file: "x.ts" } : {});
      expect(result.blocked, tool).toBe(true);
      expect(result.reason).toContain("task");
    }
  });

  test("nested calls are judged like direct ones", async () => {
    const h = await armedHarness();
    const repo = path.join(h.cwd, "..", "outside");
    expect((await h.toolCall("bash", { command: "git status" }, { parentToolCallId: "eval-1" })).blocked).toBe(true);
    expect((await h.toolCall("read", { path: path.join(repo, "a.ts") }, { parentToolCallId: "eval-1" })).blocked).toBe(true);
  });

  test("reads inside the notes zone pass; code outside it is blocked", async () => {
    const h = await armedHarness();
    const note = path.join(h.cwd, "notes", "a.md");
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, "# hi\n", "utf8");
    expect((await h.toolCall("read", { path: note })).blocked).toBe(false);
    expect((await h.toolCall("read", { path: "notes/a.md:10-20" })).blocked).toBe(false);
    expect((await h.toolCall("read", { path: "notes/a.md:raw" })).blocked).toBe(false);

    const project = tempDir("maestro-project-");
    const code = path.join(project, "src", "a.ts");
    fs.mkdirSync(path.dirname(code), { recursive: true });
    fs.writeFileSync(code, "export const a = 1;\n", "utf8");
    expect((await h.toolCall("read", { path: code })).blocked).toBe(true);
    expect((await h.toolCall("read", { path: code + ":10-20" })).blocked).toBe(true);
    // Traversal out of the vault is resolved before the decision.
    expect((await h.toolCall("read", { path: path.join(h.cwd, "..", path.basename(project), "src", "a.ts") })).blocked).toBe(true);
  });

  test("search tools need every target inside the zone; exclusions only narrow", async () => {
    const h = await armedHarness();
    const project = tempDir("maestro-project-");
    expect((await h.toolCall("grep", { pattern: "x", path: "notes" })).blocked).toBe(false);
    expect((await h.toolCall("grep", { pattern: "x", path: `notes;${project}` })).blocked).toBe(true);
    expect((await h.toolCall("grep", { pattern: "x", path: `notes;!${project}` })).blocked).toBe(false);
    expect((await h.toolCall("grep", { pattern: "x", path: "!outside" })).blocked).toBe(false); // exclusions only: root is cwd (the vault)
    expect((await h.toolCall("glob", { path: "notes/**/*.md" })).blocked).toBe(false);
    expect((await h.toolCall("glob", { path: `${project}/**/*.ts` })).blocked).toBe(true);
    expect((await h.toolCall("find", { query: "auth", grep_keywords: [], path: "notes" })).blocked).toBe(false);
    expect((await h.toolCall("find", { query: "auth", grep_keywords: [], path: project })).blocked).toBe(true);
  });

  test("symlink out of the vault is blocked when the platform allows the link", async () => {
    const h = await armedHarness();
    const project = tempDir("maestro-project-");
    fs.writeFileSync(path.join(project, "secret.ts"), "x\n", "utf8");
    let linked = true;
    try {
      fs.symlinkSync(project, path.join(h.cwd, "link-out"), "junction");
    } catch {
      linked = false;
    }
    if (!linked) return;
    expect((await h.toolCall("read", { path: path.join(h.cwd, "link-out", "secret.ts") })).blocked).toBe(true);
    expect((await h.toolCall("grep", { pattern: "x", path: "link-out" })).blocked).toBe(true);
  });

  test("writes and edits: notes extensions only, never .obsidian or .omp", async () => {
    const h = await armedHarness();
    const ok = ["notes/a.md", "notes/b.base", "notes/c.canvas", "notes/D.MD"];
    for (const file of ok) expect((await h.toolCall("write", { path: file, content: "x" })).blocked, file).toBe(false);
    const deniedCases: Record<string, unknown>[] = [
      { path: "notes/a.ts", content: "x" },
      { path: path.join(h.cwd, ".obsidian", "x.md"), content: "x" },
      { path: path.join(h.cwd, ".ObSiDiAn", "x.md"), content: "x" },
      { path: path.join(h.cwd, ".omp", "x.md"), content: "x" },
      { path: path.join(tempDir("maestro-out-"), "x.md"), content: "x" },
    ];
    for (const input of deniedCases) {
      expect((await h.toolCall("write", input)).blocked, JSON.stringify(input)).toBe(true);
    }
    // edit wire formats: sloppy, hashline with a move, apply_patch payload, patch rename.
    expect((await h.toolCall("edit", { input: "@@:open notes/a.md\n@@:find\nx\n@@:rep\ny\n" })).blocked).toBe(false);
    expect(
      (await h.toolCall("edit", { input: "@@:open notes/a.md\n@@:find\nx\n@@:rep\ny\n" })).blocked,
    ).toBe(false);
    expect(
      (
        await h.toolCall("edit", {
          input: "[notes/a.md#1A2B]\nPUT 1.=1:\n+x\nMV ../outside.ts\n",
        })
      ).blocked,
    ).toBe(true);
    expect(
      (
        await h.toolCall("edit", {
          input: "*** Begin Patch\n*** Update File: notes/a.md\n*** Move to: ../outside.ts\n*** End Patch\n",
        })
      ).blocked,
    ).toBe(true);
    expect(
      (await h.toolCall("edit", { path: "notes/a.md", edits: [{ rename: "notes/b.md" }] })).blocked,
    ).toBe(false);
    expect(
      (await h.toolCall("edit", { path: path.join(h.cwd, "..", "outside.md"), edits: [{}] })).blocked,
    ).toBe(true);
  });

  test("schemes: read allowlist, write rules per scheme, unknown denied", async () => {
    const h = await armedHarness();
    const reads = [
      "agent://peer", "history://peer", "proc://job-1", "skill://maestro", "rule://x", "omp://extensions.md",
      "help://read", "memory://root/MEMORY.md", "local://notes.md", "vault://notes.md", "issue://1", "pr://1",
      "https://example.invalid/doc", "http://example.invalid/a.ts",
    ];
    for (const pathValue of reads) {
      expect((await h.toolCall("read", { path: pathValue })).blocked, pathValue).toBe(false);
    }
    for (const pathValue of ["cfg://x", "ssh://host/tmp/x.md", "git://x", "mcp://x", "unknown://x", "xd://retain"]) {
      expect((await h.toolCall("read", { path: pathValue })).blocked, pathValue).toBe(true);
    }
    expect((await h.toolCall("write", { path: "agent://peer", content: "hi" })).blocked).toBe(false);
    expect((await h.toolCall("write", { path: "local://draft.md", content: "hi" })).blocked).toBe(false);
    expect((await h.toolCall("write", { path: "local://draft.ts", content: "hi" })).blocked).toBe(true);
    expect((await h.toolCall("write", { path: "vault://notes/a.md", content: "hi" })).blocked).toBe(false);
    expect((await h.toolCall("write", { path: "vault://.obsidian/x.md", content: "hi" })).blocked).toBe(true);
    expect((await h.toolCall("write", { path: "proc://job-1/kill", content: "" })).blocked).toBe(false);
    expect((await h.toolCall("write", { path: "proc://job-1", content: "input" })).blocked).toBe(true);
    expect((await h.toolCall("write", { path: "proc://job-1/mode", content: "persist" })).blocked).toBe(true);
    expect((await h.toolCall("edit", { input: "@@:open local://draft.md\n@@:find\nx\n@@:rep\ny\n" })).blocked).toBe(false);
    expect((await h.toolCall("edit", { input: "@@:open agent://peer\n@@:find\nx\n@@:rep\ny\n" })).blocked).toBe(true);
  });

  test("line selectors are stripped before zone and receipt checks", async () => {
    const project = tempDir("maestro-project-");
    const h = await armedHarness({ cwd: project });
    const current = path.join(project, ".omp", "verdict", "sessions", "session-a", "current.json");
    expect((await h.toolCall("read", { path: `${current}:1-5` })).blocked).toBe(false);

    const vault = await armedHarness();
    let linked = true;
    try {
      fs.symlinkSync(project, path.join(vault.cwd, "linkdir"), "junction");
    } catch {
      linked = false;
    }
    if (linked) {
      const code = path.join(project, "code.ts");
      fs.writeFileSync(code, "export const a = 1;\n".repeat(10), "utf8");
      expect((await vault.toolCall("read", { path: path.join(vault.cwd, "linkdir", "code.ts") + ":1-5" })).blocked).toBe(true);
    }
  });

  test("read with ';' also requires the whole text as one path to be allowed", async () => {
    const project = tempDir("maestro-project-");
    const h = await armedHarness({ cwd: project });
    const own = (file: string) => path.join(project, ".omp", "verdict", "sessions", "session-a", file);
    // Each part alone is a receipt path of this session; the joined literal path is not.
    expect((await h.toolCall("read", { path: `${own("current.json")};${own("receipt.json")}` })).blocked).toBe(true);
    const notes = await armedHarness();
    expect((await notes.toolCall("read", { path: "notes/a.md;notes/b.md" })).blocked).toBe(false);
  });

  test("glob escapes after a glob, brace or space are blocked in search tools", async () => {
    const h = await armedHarness();
    const escapes = ["*/../../Projetos/**", "{a,../../x}", "{E:/Projetos,x}", "*.md E:/Projetos/**", "notas E:/Projetos/*.ts"];
    for (const entry of escapes) {
      expect((await h.toolCall("grep", { pattern: "x", path: entry })).blocked, entry).toBe(true);
      expect((await h.toolCall("glob", { path: entry })).blocked, entry).toBe(true);
    }
    fs.mkdirSync(path.join(h.cwd, "notas com espaco"), { recursive: true });
    expect((await h.toolCall("glob", { path: "notas com espaco/**/*.md" })).blocked).toBe(false);
    expect((await h.toolCall("grep", { pattern: "x", path: "notas com espaco/a file.md" })).blocked).toBe(false);
  });

  test("verdict receipt paths of this session pass; other sessions do not", async () => {
    const project = tempDir("maestro-project-");
    const h = await armedHarness({ cwd: project });
    const own = (file: string, session = "session-a") => path.join(project, ".omp", "verdict", "sessions", session, file);
    expect((await h.toolCall("read", { path: own("current.json") })).blocked).toBe(false);
    expect((await h.toolCall("read", { path: own("receipt.json") })).blocked).toBe(false);
    expect((await h.toolCall("read", { path: own("current.json", "session-b") })).blocked).toBe(true);
    expect((await h.toolCall("write", { path: own("receipt.json"), content: "{}" })).blocked).toBe(false);
    expect((await h.toolCall("write", { path: own("receipt.json", "session-b"), content: "{}" })).blocked).toBe(true);
    expect((await h.toolCall("write", { path: own("current.json"), content: "{}" })).blocked).toBe(true);
    expect(
      (await h.toolCall("edit", { input: `@@:open ${own("receipt.json")}\n@@:find\nx\n@@:rep\ny\n` })).blocked,
    ).toBe(true);
  });
});

describe("maestro sessions and modes", () => {
  test("subagent instances are never restricted", async () => {
    const h = await armedHarness();
    const subCtx = h.makeCtx({ agentKind: "sub" });
    expect((await h.toolCall("bash", { command: "git status" }, { ctx: subCtx })).blocked).toBe(false);
    expect((await h.toolCall("edit", { input: "@@:open src/a.ts\n@@:find\nx\n@@:rep\ny\n" }, { ctx: subCtx })).blocked).toBe(false);
  });

  test("a new unseen session id restores the mode instead of freeing the main agent", async () => {
    const h = await armedHarness();
    h.setSessionId("session-b"); // no session_start fired for the new id
    expect((await h.toolCall("bash", { command: "git status" })).blocked).toBe(true);
    h.setSessionId("session-c");
    await h.emit("session_switch", {}, h.ctx);
    expect((await h.toolCall("bash", { command: "git status" })).blocked).toBe(true);
    await h.emit("session_clear", {}, h.ctx);
    expect((await h.toolCall("bash", { command: "git status" })).blocked).toBe(true);
  });

  test("two instances keep independent modes", async () => {
    const a = await armedHarness();
    const b = harness();
    maestroExtension(b.pi);
    await b.start();
    expect((await a.toolCall("bash", { command: "x" })).blocked).toBe(true);
    expect((await b.toolCall("bash", { command: "x" })).blocked).toBe(false);
  });

  test("off and unknown commands behave; status shows cycle and verdict absence", async () => {
    const h = await armedHarness();
    const call = await h.toolCall("task", { agent: "task", task: "work" });
    await h.toolResult("task", call.id);
    await h.command("maestro", "status");
    expect(h.statusText()).toContain("Maestro: on");
    expect(h.statusText()).toContain("delegations (cycle): 1");
    expect(h.statusText()).toContain("verdict: absent");
    await h.command("maestro", "bogus");
    expect(h.statusText()).toContain("unknown argument");
    await h.command("maestro", "off");
    expect((await h.toolCall("bash", { command: "x" })).blocked).toBe(false);
  });

  test("mode is restored from the session branch in a fresh instance", async () => {
    const first = await armedHarness();
    const second = harness({ branch: first.entries });
    maestroExtension(second.pi);
    await second.start();
    expect(second.statusText()).toContain("Maestro restored: on");
    expect((await second.toolCall("bash", { command: "x" })).blocked).toBe(true);
  });

  test("before_agent_start appends its block and preserves existing ones", async () => {
    const h = await armedHarness();
    const results = await h.emit("before_agent_start", { prompt: "hi", systemPrompt: ["BASE"] });
    const promptValue = recordOf(results[0])?.systemPrompt;
    const prompt = Array.isArray(promptValue) ? promptValue.filter((block): block is string => typeof block === "string") : [];
    expect(prompt[0]).toBe("BASE");
    expect(prompt.join("\n")).toContain("MAESTRO ACTIVE");
    expect(prompt.join("\n")).toContain("task");
    expect(prompt.join("\n")).toContain("terminal for the revision");
    expect(prompt.join("\n")).toContain("do not ask the operator to confirm authorship");
    expect(prompt.join("\n")).toContain("Never rearm, disable or reset");
    const off = harness();
    maestroExtension(off.pi);
    await off.start();
    const offResults = await off.emit("before_agent_start", { prompt: "hi", systemPrompt: ["BASE"] });
    expect(offResults[0]).toBeUndefined();
  });

  test("project discovery injects the unique candidate named in the prompt, without code contents", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const results = await h.emit("before_agent_start", { prompt: "continue o proj-alpha-zx1", systemPrompt: ["BASE"] });
    const promptValue = recordOf(results[0])?.systemPrompt;
    const joined = Array.isArray(promptValue) ? promptValue.filter((block): block is string => typeof block === "string").join("\n") : "";
    expect(joined).toContain("FIRST line of the task field of EACH executor");
    expect(joined).toContain(`Project root: ${fx.alpha}`);
    expect(joined).not.toContain("codigo-secreto-zx1");
    expect(joined).not.toContain("secret.txt");
  });

  test("ambiguous project name injects every candidate and forbids choosing one", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const results = await h.emit("before_agent_start", { prompt: "mexe no proj-shared-zx1", systemPrompt: ["BASE"] });
    const promptValue = recordOf(results[0])?.systemPrompt;
    const joined = Array.isArray(promptValue) ? promptValue.filter((block): block is string => typeof block === "string").join("\n") : "";
    expect(joined).toContain(`Ambiguous project name "proj-shared-zx1"`);
    expect(joined).toContain(fx.sharedA);
    expect(joined).toContain(fx.sharedB);
    expect(joined.toLowerCase()).toContain("do not choose arbitrarily");
    expect(joined).not.toContain(`Project root: ${fx.sharedA}`);
    expect(joined.toLowerCase()).not.toContain("ask the operator to choose");
    expect(joined).toContain("list these candidates by name in your summary");
  });

  test("mentions match whole phrases: spaces, punctuation and longest name win", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const joinedFor = async (prompt: string): Promise<string> => {
      const results = await h.emit("before_agent_start", { prompt, systemPrompt: ["BASE"] });
      const promptValue = recordOf(results[0])?.systemPrompt;
      return Array.isArray(promptValue) ? promptValue.filter((block): block is string => typeof block === "string").join("\n") : "";
    };
    const long = await joinedFor("continue o Meu projeto");
    expect(long).toContain(`Project root: ${fx.meuProjeto}`);
    expect(long).not.toContain(`Discovered project root for "Meu":`);
    const short = await joinedFor("continue o Meu");
    expect(short).toContain(`Discovered project root for "Meu":`);
    const punctuated = await joinedFor(`continue "proj-alpha-zx1".`);
    expect(punctuated).toContain(`Project root: ${fx.alpha}`);
    const numericSuffix = await joinedFor("continue app.2");
    expect(numericSuffix).not.toContain(`Discovered project root for "app":`);
    const sentenceDot = await joinedFor("continue app.");
    expect(sentenceDot).toContain(`Discovered project root for "app":`);
  });

  test("cached continue revalidates against the roots as they are now", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const joinedFor = async (prompt: string): Promise<string> => {
      const results = await h.emit("before_agent_start", { prompt, systemPrompt: ["BASE"] });
      const promptValue = recordOf(results[0])?.systemPrompt;
      return Array.isArray(promptValue) ? promptValue.filter((block): block is string => typeof block === "string").join("\n") : "";
    };
    await joinedFor("continue o proj-alpha-zx1");
    fs.rmSync(fx.alpha, { recursive: true, force: true });
    const removed = await joinedFor("continue");
    expect(removed).not.toContain(fx.alpha);
    expect(removed).not.toContain(`for "proj-alpha-zx1"`);
    fs.mkdirSync(fx.alpha, { recursive: true });
    await joinedFor("continue o proj-alpha-zx1");
    const dup = path.join(fx.rootB, "proj-alpha-zx1");
    fs.mkdirSync(dup, { recursive: true });
    const duplicated = await joinedFor("continue");
    expect(duplicated).toContain("was ambiguous earlier this session");
    expect(duplicated).toContain(fx.alpha);
    expect(duplicated).toContain(dup);
  });

  test("session restore clears discovered projects: bare continue never leaks across sessions", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await h.emit("before_agent_start", { prompt: "continue o proj-alpha-zx1", systemPrompt: ["BASE"] });
    await h.emit("session_switch", {});
    const results = await h.emit("before_agent_start", { prompt: "continue", systemPrompt: ["BASE"] });
    const promptValue = recordOf(results[0])?.systemPrompt;
    const joined = Array.isArray(promptValue) ? promptValue.filter((block): block is string => typeof block === "string").join("\n") : "";
    expect(joined).not.toContain("discovered earlier this session");
    expect(joined).not.toContain(fx.alpha);
  });

  test("a Verdict-pinned root is never replaced by a divergent discovered candidate", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    h.setVerdictResponder((payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: fx.alpha,
      pinned: true,
      result: "clean",
      reason: "stub pinned",
      mainReview: false,
    }));
    const results = await h.emit("before_agent_start", { prompt: "continue o Meu projeto", systemPrompt: ["BASE"] });
    const promptValue = recordOf(results[0])?.systemPrompt;
    const joined = Array.isArray(promptValue) ? promptValue.filter((block): block is string => typeof block === "string").join("\n") : "";
    expect(joined).toContain("already pinned");
    expect(joined).toContain(fx.alpha);
    expect(joined).not.toContain(`Project root: ${fx.meuProjeto}`);
    const located = await h.locateTool({ name: "Meu projeto" });
    expect(located.isError).toBe(false);
    expect(located.text).toContain("already pinned");
    expect(located.text).not.toContain(`Project root: ${fx.meuProjeto}`);
    const missing = await h.locateTool({ name: "proj-inexistente-zx1" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("no directory named");
    expect(missing.text).not.toContain(`Project root: ${fx.alpha}`);
    expect(Array.isArray(missing.candidates) && missing.candidates.length).toBe(0);
  });

  test("a bare continuation turn reuses the project discovered earlier in the session", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await h.emit("before_agent_start", { prompt: "continue o proj-alpha-zx1", systemPrompt: ["BASE"] });
    const results = await h.emit("before_agent_start", { prompt: "continue", systemPrompt: ["BASE"] });
    const promptValue = recordOf(results[0])?.systemPrompt;
    const joined = Array.isArray(promptValue) ? promptValue.filter((block): block is string => typeof block === "string").join("\n") : "";
    expect(joined).toContain("discovered earlier this session");
    expect(joined.split(fx.alpha).length - 1).toBe(1);
  });

  test("maestro_locate_project resolves by exact name only and never returns contents", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const unique = await h.locateTool({ name: "proj-alpha-zx1" });
    expect(unique.isError).toBe(false);
    expect(unique.text).toContain(`Project root: ${fx.alpha}`);
    expect(unique.text).not.toContain("codigo-secreto-zx1");
    expect(unique.text).not.toContain("secret.txt");
    const ambiguous = await h.locateTool({ name: "proj-shared-zx1" });
    expect(ambiguous.isError).toBe(false);
    expect(ambiguous.text).toContain(fx.sharedA);
    expect(ambiguous.text).toContain(fx.sharedB);
    expect(ambiguous.text.toLowerCase()).not.toContain("ask the operator");
    expect(ambiguous.text).toContain("list these candidates by name in your summary");
    expect(Array.isArray(ambiguous.candidates) && ambiguous.candidates.length).toBe(2);
    const missing = await h.locateTool({ name: "proj-inexistente-zx1" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("no directory named");
    for (const bad of ["../proj-alpha-zx1", "a/b", "a\\b", "", "  "]) {
      const rejected = await h.locateTool({ name: bad });
      expect(rejected.isError, bad).toBe(true);
      expect(rejected.text).toContain("exact folder name");
    }
    const sub = await h.locateTool({ name: "proj-alpha-zx1" }, h.makeCtx({ agentKind: "sub" }));
    expect(sub.isError).toBe(true);
    expect(sub.text).toContain("subagents do not use");
    const off = harness({ cwd: fx.vault });
    maestroExtension(off.pi);
    await off.start();
    const offResult = await off.locateTool({ name: "proj-alpha-zx1" });
    expect(offResult.isError).toBe(true);
    expect(offResult.text).toContain("Maestro is off");
  });
});

describe("maestro catalog, doctor and health", () => {
  async function promptOf(h: { emit(event: string, payload: unknown): Promise<unknown[]> }, prompt: string): Promise<string> {
    const results = await h.emit("before_agent_start", { prompt, systemPrompt: ["BASE"] });
    const promptValue = recordOf(results[0])?.systemPrompt;
    return Array.isArray(promptValue) ? promptValue.filter((block): block is string => typeof block === "string").join("\n") : "";
  }

  function elsewhereDir(): string {
    const dir = path.join(tempDir("maestro-catalog-"), "custom-zx1");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "secret.txt"), "codigo-secreto-zx1", "utf8");
    return dir;
  }

  test("catalog name and alias resolve in prompt, continuation and locate, without contents", async () => {
    const fx = makeProjectsFixture();
    const elsewhere = elsewhereDir();
    writeCatalog(fx.vault, { projects: [{ name: "CatalogoZx", root: elsewhere, aliases: ["apelido-zx1"] }] });
    const h = await armedHarness({ cwd: fx.vault });
    const joined = await promptOf(h, "continue o apelido-zx1");
    expect(joined).toContain(`Project root: ${elsewhere}`);
    expect(joined).not.toContain("codigo-secreto-zx1");
    const continued = await promptOf(h, "continue");
    expect(continued).toContain("discovered earlier this session");
    expect(continued.split(elsewhere).length - 1).toBe(1);
    const byName = await h.locateTool({ name: "CatalogoZx" });
    expect(byName.isError).toBe(false);
    expect(byName.text).toContain(`Project root: ${elsewhere}`);
    expect(byName.candidates).toEqual([elsewhere]);
    const byAlias = await h.locateTool({ name: "apelido-zx1" });
    expect(byAlias.isError).toBe(false);
    expect(byAlias.candidates).toEqual([elsewhere]);
    expect(byAlias.text).not.toContain("codigo-secreto-zx1");
  });

  test("catalog and discovery pointing at the same root deduplicate to one candidate", async () => {
    const fx = makeProjectsFixture();
    writeCatalog(fx.vault, { projects: [{ name: "proj-alpha-zx1", root: fx.alpha, aliases: ["proj-alpha-zx1"] }] });
    const h = await armedHarness({ cwd: fx.vault });
    const joined = await promptOf(h, "continue o proj-alpha-zx1");
    expect(joined).toContain(`Project root: ${fx.alpha}`);
    expect(joined).not.toContain("Ambiguous project name");
    const located = await h.locateTool({ name: "proj-alpha-zx1" });
    expect(located.isError).toBe(false);
    expect(located.candidates).toEqual([fx.alpha]);
  });

  test("catalog collisions stay ambiguous: catalog-vs-catalog and catalog-vs-discovery", async () => {
    const fx = makeProjectsFixture();
    const elsewhereA = elsewhereDir();
    const elsewhereB = path.join(tempDir("maestro-catalog-"), "custom-b-zx1");
    fs.mkdirSync(elsewhereB, { recursive: true });
    writeCatalog(fx.vault, {
      projects: [
        { name: "dupcat-zx1", root: elsewhereA },
        { name: "outro-zx1", root: elsewhereB, aliases: ["dupcat-zx1"] },
        { name: "proj-alpha-zx1", root: elsewhereA },
      ],
    });
    const h = await armedHarness({ cwd: fx.vault });
    const joined = await promptOf(h, "mexe no dupcat-zx1");
    expect(joined).toContain('Ambiguous project name "dupcat-zx1"');
    expect(joined).toContain(elsewhereA);
    expect(joined).toContain(elsewhereB);
    expect(joined).not.toContain(`Project root: ${elsewhereA}`);
    const dup = await h.locateTool({ name: "dupcat-zx1" });
    expect(Array.isArray(dup.candidates) && dup.candidates.length).toBe(2);
    const clash = await h.locateTool({ name: "proj-alpha-zx1" });
    expect(clash.text).toContain("Ambiguous project name");
    expect(clash.text).toContain(fx.alpha);
    expect(clash.text).toContain(elsewhereA);
    expect(Array.isArray(clash.candidates) && clash.candidates.length).toBe(2);
    h.notices.length = 0;
    await h.command("maestro", "doctor");
    expect(h.statusText()).toContain("colisões");
    expect(h.statusText()).toContain("dupcat-zx1");
    expect(h.statusText()).toContain("proj-alpha-zx1");
  });

  test("invalid catalog entries never resolve, discovery still works, and doctor reports the structure errors", async () => {
    const fx = makeProjectsFixture();
    const elsewhere = elsewhereDir();
    const ghost = path.join(tempDir("maestro-catalog-"), "nao-existe-zx1");
    writeCatalog(fx.vault, {
      projects: [
        { name: "relativo-zx1", root: "relativo/path" },
        { name: "rede-zx1", root: "\\\\server\\share\\zx1" },
        { name: "uncmista1-zx1", root: "\\/server/zx1" },
        { name: "uncmista2-zx1", root: "/\\server/zx1" },
        { name: "semdrive-zx1", root: "/Projetos/zx1" },
        { name: "driverel-zx1", root: "C:zx1" },
        { name: "escape-zx1", root: `${fx.vault}/../escape-zx1` },
        { name: "interp-zx1", root: "${HOME}/zx1" },
        { name: "fantasma-zx1", root: ghost },
        { root: elsewhere },
        { name: "aliasruim-zx1", root: elsewhere, aliases: "nao-lista" },
        { name: "aliaspasta-zx1", root: elsewhere, aliases: ["a/b"] },
        "nao-objeto",
        { name: "bom-zx1", root: elsewhere },
      ],
    });
    const h = await armedHarness({ cwd: fx.vault });
    const joined = await promptOf(h, "continue o proj-alpha-zx1");
    expect(joined).toContain(`Project root: ${fx.alpha}`);
    for (const bad of ["relativo-zx1", "fantasma-zx1", "aliasruim-zx1"]) {
      const located = await h.locateTool({ name: bad });
      expect(located.isError, bad).toBe(true);
      expect(located.text, bad).toContain("no directory named");
      expect(located.text, bad).toContain("/maestro doctor");
    }
    const good = await h.locateTool({ name: "bom-zx1" });
    expect(good.isError).toBe(false);
    expect(good.candidates).toEqual([elsewhere]);
    h.notices.length = 0;
    await h.command("maestro", "doctor");
    const doctor = h.statusText();
    expect(doctor).toContain("inválido");
    expect(doctor).toContain("caminho absoluto");
    expect(doctor).toContain("UNC");
    expect(doctor).toContain('"uncmista1-zx1"');
    expect(doctor).toContain('"uncmista2-zx1"');
    if (process.platform === "win32") expect(doctor).toContain("com drive no Windows");
    expect(doctor).toContain('".."');
    expect(doctor).toContain("interpolação");
    expect(doctor).toContain("inexistente");
    expect(doctor).toContain("apelido inválido");
    expect(doctor).toContain('"aliases" deve ser');
    expect(doctor).toContain("não é um objeto");
  });

  test("broken JSON catalog: discovery still works and doctor says JSON inválido without rewriting the file", async () => {
    const fx = makeProjectsFixture();
    const file = writeCatalog(fx.vault, "{quebrado");
    const h = await armedHarness({ cwd: fx.vault });
    const joined = await promptOf(h, "continue o proj-alpha-zx1");
    expect(joined).toContain(`Project root: ${fx.alpha}`);
    h.notices.length = 0;
    await h.command("maestro", "doctor");
    expect(h.statusText()).toContain("JSON inválido");
    expect(fs.readFileSync(file, "utf8")).toBe("{quebrado");
  });

  test("a Verdict-pinned root still wins over a divergent catalog candidate", async () => {
    const fx = makeProjectsFixture();
    const elsewhere = elsewhereDir();
    writeCatalog(fx.vault, { projects: [{ name: "pinnedcat-zx1", root: elsewhere }] });
    const h = await armedHarness({ cwd: fx.vault });
    h.setVerdictResponder((payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: fx.alpha,
      pinned: true,
      result: "clean",
      reason: "stub pinned",
      mainReview: false,
    }));
    const joined = await promptOf(h, "continue o pinnedcat-zx1");
    expect(joined).toContain("already pinned");
    expect(joined).not.toContain(`Project root: ${elsewhere}`);
    const located = await h.locateTool({ name: "pinnedcat-zx1" });
    expect(located.text).toContain("already pinned");
    expect(located.text).not.toContain(`Project root: ${elsewhere}`);
  });

  test("pinned root that no longer exists is reported invalid-divergent, and the lock still bars a divergent Project root", async () => {
    const fx = makeProjectsFixture();
    const ghost = path.join(tempDir("maestro-catalog-"), "sumiu-zx1");
    const h = await armedHarness({ cwd: fx.vault });
    h.setVerdictResponder((payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: ghost,
      pinned: true,
      result: "clean",
      reason: "stub pinned gone",
      mainReview: false,
    }));
    const joined = await promptOf(h, "continue o proj-alpha-zx1");
    expect(joined).toContain("already pinned");
    expect(joined).toContain("no longer exists");
    expect(joined).toContain("do not treat it as a valid destination");
    expect(joined).not.toContain(`Project root: ${fx.alpha}`);
    const located = await h.locateTool({ name: "proj-alpha-zx1" });
    expect(located.text).toContain("no longer exists");
    expect(located.text).not.toContain(`Project root: ${fx.alpha}`);
    expect(located.text).toContain("never clears or replaces the Verdict pin");
  });

  test("catalog repoint never substitutes the earlier destination on continue; deleted root drops even with catalog unchanged", async () => {
    const fx = makeProjectsFixture();
    const rootA = elsewhereDir();
    const rootB = elsewhereDir();
    writeCatalog(fx.vault, { projects: [{ name: "troca-zx1", root: rootA, aliases: ["troca-alias-zx1"] }] });
    const h = await armedHarness({ cwd: fx.vault });
    const first = await promptOf(h, "continue o troca-alias-zx1");
    expect(first).toContain(`Project root: ${rootA}`);
    writeCatalog(fx.vault, { projects: [{ name: "troca-zx1", root: rootB, aliases: ["troca-alias-zx1"] }] });
    const continued = await promptOf(h, "continue");
    expect(continued).not.toContain(rootA);
    expect(continued).not.toContain(rootB);
    expect(continued).not.toContain("discovered earlier this session");
    const rementioned = await promptOf(h, "continue o troca-alias-zx1");
    expect(rementioned).toContain(`Project root: ${rootB}`);
    fs.rmSync(rootB, { recursive: true, force: true });
    const afterDelete = await promptOf(h, "continue");
    expect(afterDelete).not.toContain(rootB);
    expect(afterDelete).not.toContain("discovered earlier this session");
  });

  test("overlap on continue keeps ALL current candidates ambiguous (A+B then A+C never collapses to A alone)", async () => {
    const fx = makeProjectsFixture();
    const rootA = elsewhereDir();
    const rootB = elsewhereDir();
    const rootC = elsewhereDir();
    writeCatalog(fx.vault, {
      projects: [
        { name: "overlap-zx1", root: rootA },
        { name: "outro-b-zx1", root: rootB, aliases: ["overlap-zx1"] },
      ],
    });
    const h = await armedHarness({ cwd: fx.vault });
    const first = await promptOf(h, "continue o overlap-zx1");
    expect(first).toContain('Ambiguous project name "overlap-zx1"');
    expect(first).toContain(rootA);
    expect(first).toContain(rootB);
    writeCatalog(fx.vault, {
      projects: [
        { name: "overlap-zx1", root: rootA },
        { name: "outro-c-zx1", root: rootC, aliases: ["overlap-zx1"] },
      ],
    });
    const continued = await promptOf(h, "continue");
    expect(continued).toContain("was ambiguous earlier this session");
    expect(continued).toContain(rootA);
    expect(continued).toContain(rootC);
    expect(continued).not.toContain(rootB);
    expect(continued.toLowerCase()).toContain("do not choose arbitrarily");
  });

  test("pinned root removed after being fixed: bare continue still warns, and locate miss warns without resolving onto it", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    h.setVerdictResponder((payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: fx.alpha,
      pinned: true,
      result: "clean",
      reason: "stub pinned alpha",
      mainReview: false,
    }));
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: fx.alpha,
      pinned: true,
    }));
    const first = await promptOf(h, "continue o proj-alpha-zx1");
    expect(first).toContain(`Project root: ${fx.alpha}`);
    fs.rmSync(fx.alpha, { recursive: true, force: true });
    const continued = await promptOf(h, "continue");
    expect(continued).toContain("already pinned");
    expect(continued).toContain("no longer exists");
    expect(continued).toContain("do not treat it as a valid destination");
    expect(continued).not.toContain(`Project root: ${fx.alpha}`);
    const repeated = await promptOf(h, "continue");
    expect(repeated).toContain("already pinned");
    expect(repeated).toContain("no longer exists");
    expect(repeated).not.toContain(`Project root: ${fx.alpha}`);
    const missing = await h.locateTool({ name: "proj-alpha-zx1" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("no directory named");
    expect(missing.text).toContain("no longer exists");
    expect(missing.text).not.toContain(`Project root: ${fx.alpha}`);
    expect(Array.isArray(missing.candidates) && missing.candidates.length).toBe(0);
    const other = await h.locateTool({ name: "Meu projeto" });
    expect(other.text).toContain("no longer exists");
    expect(other.text).not.toContain(`Project root: ${fx.meuProjeto}`);
    fs.mkdirSync(fx.alpha, { recursive: true });
    const recovered = await promptOf(h, "continue");
    expect(recovered).not.toContain("no longer exists");
    const rementioned = await promptOf(h, "continue o proj-alpha-zx1");
    expect(rementioned).toContain(`Project root: ${fx.alpha}`);
  });

  test("old Verdict without health: repeated plain continue omits the warning and never falls back to heavy verdict:query", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    let queryCalls = 0;
    h.setVerdictResponder((payload) => {
      queryCalls += 1;
      return {
        version: 1,
        sessionId: payload.sessionId,
        mode: "on",
        root: fx.alpha,
        pinned: true,
        result: "clean",
        reason: "stub pinned alpha",
        mainReview: false,
      };
    });
    const first = await promptOf(h, "continue o proj-alpha-zx1");
    expect(first).toContain(`Project root: ${fx.alpha}`);
    fs.rmSync(fx.alpha, { recursive: true, force: true });
    const continued = await promptOf(h, "continue");
    expect(continued).toContain("no longer exists");
    queryCalls = 0;
    const repeated = await promptOf(h, "continue");
    expect(repeated).not.toContain("no longer exists");
    expect(queryCalls).toBe(0);
  });

  test("maestro:health answers only the principal of the same session, in off and on", async () => {
    const off = harness();
    maestroExtension(off.pi);
    await off.start();
    const offAnswers = off.healthBus("maestro:health", "session-a").map(recordOf);
    expect(offAnswers).toEqual([{ version: 1, sessionId: "session-a", mode: "off", root: null, pinned: false }]);
    expect(off.healthBus("maestro:health", "outra-sessao")).toEqual([]);
    const got: unknown[] = [];
    // Test seam: the stub pi exposes the shared bus emit the type surface does not narrow.
    const busPi = off.pi as unknown as { events: { emit(channel: string, data: unknown): void } };
    busPi.events.emit("maestro:health", {
      version: 2,
      sessionId: "session-a",
      respond: (answer: unknown) => got.push(answer),
    });
    expect(got).toEqual([]);
    await off.command("maestro", "on");
    expect(recordOf(off.healthBus("maestro:health", "session-a")[0])?.mode).toBe("on");
    const sub = harness();
    maestroExtension(sub.pi);
    await sub.start(sub.makeCtx({ agentKind: "sub" }));
    expect(sub.healthBus("maestro:health", "session-a")).toEqual([]);
  });

  test("doctor in off mode: absent catalog is not created, absent Verdict reads as optional and unconfirmed", async () => {
    const fx = makeProjectsFixture();
    const h = harness({ cwd: fx.vault });
    maestroExtension(h.pi);
    await h.start();
    await h.command("maestro", "doctor");
    const doctor = h.statusText();
    expect(doctor).toContain("modo: off");
    expect(doctor).toContain("estado: ausente");
    expect(doctor).toContain("descoberta automática segue sem configuração");
    expect(doctor).toContain("proj-shared-zx1");
    expect(doctor).toContain("maestro_git: registrada por esta extensão");
    expect(doctor).toContain("verdict:health não respondeu");
    expect(doctor).toContain("indisponível ou incompatível");
    expect(doctor).toContain("não confirma desinstalação");
    expect(fs.existsSync(path.join(fx.vault, ".omp", "projects.json"))).toBe(false);
  });

  test("doctor uses verdict:health for root/pinned, never verdict:query, and changes no state", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    let queryCalls = 0;
    h.setVerdictResponder((payload) => {
      queryCalls += 1;
      return {
        version: 1,
        sessionId: payload.sessionId,
        mode: "on",
        root: elsewhereDir(),
        pinned: false,
        result: "verified",
        reason: "stub query must not be used by doctor",
        mainReview: false,
      };
    });
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "once",
      root: fx.alpha,
      pinned: true,
    }));
    await h.toolCall("task", { task: "work" });
    const entriesBefore = h.entries.length;
    h.notices.length = 0;
    await h.command("maestro", "doctor");
    const doctor = h.statusText();
    expect(queryCalls).toBe(0);
    expect(doctor).toContain("verdict:health respondeu — modo once");
    expect(doctor).toContain(`raiz ativa: ${fx.alpha}`);
    expect(doctor).toContain("raiz fixada pelo Verdict: sim");
    expect(doctor).toContain("task: observada nesta sessão");
    expect(h.entries.length).toBe(entriesBefore);
    expect(recordOf(h.healthBus("maestro:health", "session-a")[0])?.mode).toBe("on");
    expect((await h.toolCall("bash", { command: "x" })).blocked).toBe(true);
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "bogus",
      root: null,
      pinned: false,
    }));
    h.notices.length = 0;
    await h.command("maestro", "doctor");
    expect(h.statusText()).toContain("verdict:health não respondeu");
    expect(h.statusText()).toContain("não confirma desinstalação");
  });
});

describe("maestro once", () => {
  async function onceHarness(verdict: Record<string, unknown> | null) {
    const h = harness();
    maestroExtension(h.pi);
    await h.start();
    await h.arm("once");
    if (verdict) {
      h.setVerdictResponder((payload) => ({
        version: 1,
        sessionId: payload.sessionId,
        mode: "on",
        root: h.cwd,
        reason: "stub",
        changes: 1,
        authors: [],
        verifier: null,
        reviewer: null,
        independent: false,
        ...verdict,
      }));
    }
    return h;
  }

  type DelegatingHarness = {
    toolCall: (tool: string, input: unknown) => Promise<{ id: string }>;
    toolResult: (tool: string, id: string) => Promise<unknown>;
  };

  async function delegate(h: DelegatingHarness): Promise<void> {
    const call = await h.toolCall("task", { agent: "task", task: "work" });
    await h.toolResult("task", call.id);
  }

  test("delegation counts only on a successful task tool_result, never on the call", async () => {
    const h = await onceHarness(null);
    const first = await h.toolCall("task", { agent: "task", task: "maybe blocked downstream" });
    await h.command("maestro", "status");
    expect(h.statusText()).toContain("delegations (cycle): 0");
    const second = await h.toolCall("task", { agent: "task", task: "work" });
    await h.toolResult("task", second.id, h.ctx, true);
    const third = await h.toolCall("task", { agent: "task", task: "work" });
    await h.toolResult("task", third.id);
    void first;
    await h.stop();
    // The never-completed first call must not leak into the settle condition.
    expect((await h.toolCall("bash", { command: "x" })).blocked).toBe(false);
  });

  test("stays armed without a delegation, with running jobs, or with a pending task call", async () => {
    const noWork = await onceHarness(null);
    await noWork.stop();
    expect((await noWork.toolCall("bash", { command: "x" })).blocked).toBe(true);

    const running = await onceHarness(null);
    await delegate(running);
    running.setRunningJobs([{ id: "job-1" }]);
    await running.stop();
    expect((await running.toolCall("bash", { command: "x" })).blocked).toBe(true);

    const pending = await onceHarness(null);
    await pending.toolCall("task", { agent: "task", task: "work" });
    await pending.stop();
    expect((await pending.toolCall("bash", { command: "x" })).blocked).toBe(true);
  });

  test("disarms after a settled delegation when the Verdict is absent or satisfied", async () => {
    const absent = await onceHarness(null);
    await delegate(absent);
    await absent.stop();
    expect((await absent.toolCall("bash", { command: "x" })).blocked).toBe(false);

    const verified = await onceHarness({ result: "verified", changes: 1 });
    await delegate(verified);
    await verified.stop();
    expect((await verified.toolCall("bash", { command: "x" })).blocked).toBe(false);
  });

  test("stays armed while the Verdict is pending or error", async () => {
    for (const result of ["pending", "error"]) {
      const h = await onceHarness({ result, changes: 1 });
      await delegate(h);
      await h.stop();
      expect((await h.toolCall("bash", { command: "x" })).blocked, result).toBe(true);
    }
  });

  test("disarms on unverified: terminal for the revision, the cycle gate ends with the disarm", async () => {
    const h = await onceHarness({ result: "unverified", changes: 1 });
    await delegate(h);
    await h.stop();
    // Unlike pending/error, unverified does not hold `once`: after the disarm the policy is off
    // (maestro_git inert, normal OMP rules) — documented limit, not a Verdict approval.
    expect((await h.toolCall("bash", { command: "x" })).blocked).toBe(false);
    const publish = await h.gitTool({ op: "status", cwd: h.cwd });
    expect(publish.isError).toBe(true);
    expect(publish.text).toContain("Maestro is off");
  });

  test("once stays armed while a parked root is pending; unverified still disarms", async () => {
    const h = harness();
    maestroExtension(h.pi);
    await h.start();
    await h.arm("once");
    const rootA = path.join(h.cwd, "raiz-a");
    const rootB = path.join(h.cwd, "raiz-b");
    let resultB = "pending";
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "once",
      root: rootA,
      pinned: true,
      roots: [
        { root: rootA, state: "active" },
        { root: rootB, state: "parked" },
      ],
    }));
    h.setVerdictResponder((payload) => {
      const root = typeof payload.root === "string" ? payload.root : rootA;
      const isB = fwd(root).toLowerCase() === fwd(rootB).toLowerCase();
      return {
        version: 1,
        sessionId: payload.sessionId,
        mode: "once",
        root,
        pinned: true,
        result: isB ? resultB : "clean",
        reason: "stub por raiz",
        mainReview: false,
      };
    });
    const call = await h.toolCall("task", { agent: "task", task: "work" });
    await h.toolResult("task", call.id);
    await h.stop();
    expect((await h.toolCall("bash", { command: "x" })).blocked).toBe(true);
    resultB = "verified";
    await h.stop();
    expect((await h.toolCall("bash", { command: "x" })).blocked).toBe(false);
    // Rearm: an unverified parked root is terminal, like a single unverified root.
    await h.arm("once");
    const call2 = await h.toolCall("task", { agent: "task", task: "work" });
    await h.toolResult("task", call2.id);
    resultB = "unverified";
    await h.stop();
    expect((await h.toolCall("bash", { command: "x" })).blocked).toBe(false);
  });
});

describe("mainReview state from the Verdict", () => {
  async function withVerdict(mainReview: boolean) {
    const h = harness();
    maestroExtension(h.pi);
    await h.start();
    await h.arm("on");
    h.setVerdictResponder((payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: h.cwd,
      result: "pending",
      reason: "stub",
      changes: 1,
      authors: [],
      verifier: null,
      reviewer: null,
      independent: false,
      mainReview,
    }));
    return h;
  }

  test("mainReview releases reads, read-only lsp and bash, but never edits", async () => {
    const h = await withVerdict(true);
    const project = tempDir("maestro-project-");
    const code = path.join(project, "a.ts");
    fs.writeFileSync(code, "export const a = 1;\n", "utf8");
    expect((await h.toolCall("read", { path: code })).blocked).toBe(false);
    expect((await h.toolCall("grep", { pattern: "a", path: project })).blocked).toBe(false);
    expect((await h.toolCall("bash", { command: "bun test" })).blocked).toBe(false);
    expect((await h.toolCall("lsp", { action: "definition", file: code, line: 1, symbol: "a" })).blocked).toBe(false);
    expect((await h.toolCall("lsp", { action: "rename", file: code, line: 1, symbol: "a", new_name: "b" })).blocked).toBe(true);
    expect((await h.toolCall("edit", { input: "@@:open src/a.ts\n@@:find\nx\n@@:rep\ny\n" })).blocked).toBe(true);
    expect((await h.toolCall("write", { path: path.join(project, "b.ts"), content: "x" })).blocked).toBe(true);
  });

  test("without mainReview the same calls stay blocked", async () => {
    const h = await withVerdict(false);
    expect((await h.toolCall("bash", { command: "bun test" })).blocked).toBe(true);
  });
});

describe("maestro_git", () => {
  async function gitHarness() {
    const repo = makeRepo();
    const h = await armedHarness({ cwd: repo });
    return { h, repo };
  }

  test("status, diff and log run against the real repo without a pager", async () => {
    const { h, repo } = await gitHarness();
    fs.writeFileSync(path.join(repo, "a.txt"), "changed\n", "utf8");
    const status = await h.gitTool({ op: "status", cwd: repo });
    expect(status.isError).toBe(false);
    expect(status.text).toContain("a.txt");
    const diff = await h.gitTool({ op: "diff", cwd: repo });
    expect(diff.isError).toBe(false);
    expect(diff.text).toContain("changed");
    const log = await h.gitTool({ op: "log", cwd: repo });
    expect(log.isError).toBe(false);
    expect(log.text).toContain("initial");
    const diffCall = h.execCalls.find((call) => call.command === "git" && call.args.includes("diff"));
    expect(diffCall?.args).toContain("--no-pager");
    expect(diffCall?.args).toContain("--no-ext-diff");
    expect(diffCall?.args).toContain("--no-textconv");
    const logCall = h.execCalls.find((call) => call.command === "git" && call.args.includes("log"));
    expect(logCall?.args).toContain("--no-textconv");
  });

  test("diff output is truncated with a notice", async () => {
    const { h, repo } = await gitHarness();
    const lines = Array.from({ length: 3000 }, (_v, index) => `line ${index}`);
    fs.writeFileSync(path.join(repo, "big.txt"), `${lines.join("\n")}\n`, "utf8");
    expect(git(repo, ["add", "big.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "big"]).code).toBe(0);
    fs.writeFileSync(path.join(repo, "big.txt"), `${lines.map((line) => `${line} changed`).join("\n")}\n`, "utf8");
    const diff = await h.gitTool({ op: "diff", cwd: repo, paths: ["big.txt"] });
    expect(diff.isError).toBe(false);
    expect(diff.text.length).toBeLessThan(9000);
    expect(diff.text).toContain("truncated");
  });

  test("branch creates and switches without prompting", async () => {
    const { h, repo } = await gitHarness();
    const result = await h.gitTool({ op: "branch", cwd: repo, branch: "feature-x" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("feature-x");
    expect(git(repo, ["branch", "--show-current"]).stdout.trim()).toBe("feature-x");
  });

  test("commit includes only the given paths, never another staged file", async () => {
    const { h, repo } = await gitHarness();
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    fs.writeFileSync(path.join(repo, "c.txt"), "cee\n", "utf8");
    expect(git(repo, ["add", "c.txt"]).code).toBe(0); // staged by someone else
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(result.isError).toBe(false);
    const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("a.txt");
    expect(committed).toContain("b.txt");
    expect(committed).not.toContain("c.txt");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("A  c.txt");
  });

  test("push publishes the current branch to an existing bare remote; main is refused", async () => {
    const { h, repo } = await gitHarness();
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    expect(git(repo, ["remote", "add", "origin", bare]).code).toBe(0);
    expect(git(repo, ["checkout", "-b", "feature-y"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "feature\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "feature work"]).code).toBe(0);

    const push = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(push.isError).toBe(false);
    expect(git(bare, ["rev-parse", "--verify", "refs/heads/feature-y"]).code).toBe(0);

    expect(git(repo, ["checkout", "main"]).code).toBe(0);
    const before = git(repo, ["rev-parse", "HEAD"]).stdout;
    const refused = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("main");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(before);
    expect(git(bare, ["rev-parse", "--verify", "refs/heads/main"]).code).not.toBe(0);
  });

  test("pr runs gh with argv, title, body, base and explicit head; no shell", async () => {
    const { h, repo } = await gitHarness();
    expect(git(repo, ["checkout", "-qb", "feature-pr-argv"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "pr work\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "pr work"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-pr-argv");
    const result = await h.gitTool({ op: "pr", cwd: repo, title: "My PR", body: "Body text", base: "main" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("https://example.invalid/pr/1");
    const ghCall = h.execCalls.find((call) => call.command === "gh");
    expect(ghCall?.args).toEqual(["pr", "create", "--title", "My PR", "--body", "Body text", "--base", "main", "--head", "feature-pr-argv", "--repo", "bsk-iT/maestro-fixture"]);
    // GH_REPO in the environment never overrides the pinned --repo slug.
    const previousGhRepo = process.env.GH_REPO;
    process.env.GH_REPO = "evil/repo";
    try {
      const again = await h.gitTool({ op: "pr", cwd: repo, title: "My PR", body: "Body text", base: "main" });
      expect(again.isError).toBe(false);
      const retryCall = h.execCalls.filter((call) => call.command === "gh").at(-1);
      expect(retryCall?.args).toContain("--repo");
      expect(retryCall?.args).toContain("bsk-iT/maestro-fixture");
      expect(retryCall?.args).not.toContain("evil/repo");
    } finally {
      if (previousGhRepo === undefined) delete process.env.GH_REPO;
      else process.env.GH_REPO = previousGhRepo;
    }

    const missing = await h.gitTool({ op: "pr", cwd: repo, title: "Only title", base: "main" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("title and a body");
  });

  test("pathspec magic and directories are refused; a real commit lands without prompting", async () => {
    const { h, repo } = await gitHarness();
    fs.mkdirSync(path.join(repo, "subdir"), { recursive: true });
    fs.writeFileSync(path.join(repo, "subdir", "alien.txt"), "alien\n", "utf8");
    fs.writeFileSync(path.join(repo, "c.txt"), "cee\n", "utf8");
    expect(git(repo, ["add", "c.txt"]).code).toBe(0);
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    for (const paths of [[":/"], ["*"], [":(glob)**"], ["subdir"]]) {
      const attempt = await h.gitTool({ op: "commit", cwd: repo, paths, message: "sneak" });
      expect(attempt.isError, JSON.stringify(paths)).toBe(true);
    }
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).not.toContain("alien");

    fs.appendFileSync(path.join(repo, "a.txt"), "real\n", "utf8");
    const ok = await h.gitTool({ op: "commit", cwd: repo, paths: ["./a.txt"], message: "real" });
    expect(ok.isError).toBe(false);
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("a.txt");
  });

  test("legitimate bracket filenames commit literally, alien staged file untouched", async () => {
    const { h, repo } = await gitHarness();
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "[id].ts"), "export const id = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "i.ts"), "export const i = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "alien.txt"), "alien\n", "utf8");
    expect(git(repo, ["add", "alien.txt"]).code).toBe(0);
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["src/[id].ts"], message: "route" });
    expect(result.isError).toBe(false);
    const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("src/[id].ts");
    expect(committed).not.toContain("src/i.ts");
    expect(committed).not.toContain("alien");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("A  alien.txt");
    expect(result.text).toContain("src/[id].ts");
  });

  test("argument injection is refused before anything runs", async () => {
    const { h, repo } = await gitHarness();
    const cases: Record<string, unknown>[] = [
      { op: "branch", cwd: repo, branch: "--force" },
      { op: "commit", cwd: repo, paths: ["--amend"], message: "x" },
      { op: "commit", cwd: repo, paths: ["../outside.txt"], message: "x" },
      { op: "push", cwd: repo, remote: "--upload-pack=touch /tmp/pwn" },
      { op: "pr", cwd: repo, title: "t", body: "b", base: "-evil" },
      { op: "status", cwd: "relative/path" },
    ];
    for (const params of cases) {
      const result = await h.gitTool(params);
      expect(result.isError, JSON.stringify(params)).toBe(true);
    }
  });

  test("direct tool treats @file and - literally, never as file reads", async () => {
    const { h, repo } = await gitHarness();
    fs.writeFileSync(path.join(repo, "probe.ts"), "PROBE-SECRET-CONTENT\n", "utf8");
    expect(git(repo, ["add", "probe.ts"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "probe"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "probe.ts"), "changed\n", "utf8");
    for (const op of ["status", "diff"]) {
      const result = await h.gitTool({ op, cwd: repo, paths: ["@probe.ts"] });
      expect(result.isError, op).toBe(false);
      expect(result.text, op).not.toContain("PROBE-SECRET-CONTENT");
      expect(result.text, op).not.toContain("changed");
    }
    const dash = await h.gitTool({ op: "commit", cwd: repo, paths: ["-"], message: "x" });
    expect(dash.isError).toBe(true);
    expect(dash.text).toContain("starting with '-'");
  });

  test("merge in progress refuses the commit before anything runs", async () => {
    const { h, repo } = await gitHarness();
    expect(git(repo, ["checkout", "-qb", "side"]).code).toBe(0);
    fs.writeFileSync(path.join(repo, "b.txt"), "side\n", "utf8");
    expect(git(repo, ["add", "b.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "side"]).code).toBe(0);
    expect(git(repo, ["checkout", "-q", "main"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "main\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "main"]).code).toBe(0);
    expect(git(repo, ["merge", "--no-commit", "side"]).code).toBe(0);
    expect(git(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "x" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("merge");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });

  test("rebase in progress and detached HEAD refuse the commit", async () => {
    const rebase = await gitHarness();
    expect(git(rebase.repo, ["checkout", "-qb", "feature"]).code).toBe(0);
    fs.writeFileSync(path.join(rebase.repo, "a.txt"), "feature\n", "utf8");
    expect(git(rebase.repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(rebase.repo, ["commit", "-m", "feature"]).code).toBe(0);
    expect(git(rebase.repo, ["checkout", "-q", "main"]).code).toBe(0);
    fs.writeFileSync(path.join(rebase.repo, "a.txt"), "mainline\n", "utf8");
    expect(git(rebase.repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(rebase.repo, ["commit", "-m", "mainline"]).code).toBe(0);
    expect(git(rebase.repo, ["checkout", "-q", "feature"]).code).toBe(0);
    expect(git(rebase.repo, ["rebase", "main"]).code).not.toBe(0);
    const headBefore = git(rebase.repo, ["rev-parse", "HEAD"]).stdout;
    const refused = await rebase.h.gitTool({ op: "commit", cwd: rebase.repo, paths: ["a.txt"], message: "x" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("rebase");
    expect(git(rebase.repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);

    const detached = await gitHarness();
    expect(git(detached.repo, ["checkout", "-q", "--detach", "HEAD"]).code).toBe(0);
    fs.appendFileSync(path.join(detached.repo, "a.txt"), "more\n", "utf8");
    const refused2 = await detached.h.gitTool({ op: "commit", cwd: detached.repo, paths: ["a.txt"], message: "x" });
    expect(refused2.isError).toBe(true);
    expect(refused2.text).toContain("destacado");
  });

  test("prepared descendant outside the request refuses before anything runs", async () => {
    const { h, repo } = await gitHarness();
    fs.rmSync(path.join(repo, "a.txt"));
    fs.mkdirSync(path.join(repo, "a.txt"), { recursive: true });
    fs.writeFileSync(path.join(repo, "a.txt", "b"), "b\n", "utf8");
    expect(git(repo, ["add", "a.txt/b"]).code).toBe(0);
    fs.rmSync(path.join(repo, "a.txt", "b"));
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "x" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("a.txt/b");
    expect(git(repo, ["ls-files", "--error-unmatch", "a.txt/b"]).code).toBe(0);
  });

  test("prepared ancestor outside the request refuses before anything runs", async () => {
    const { h, repo } = await gitHarness();
    fs.rmSync(path.join(repo, "a.txt"));
    fs.mkdirSync(path.join(repo, "a.txt"), { recursive: true });
    fs.writeFileSync(path.join(repo, "a.txt", "b"), "b\n", "utf8");
    expect(git(repo, ["add", "a.txt/b"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "add b"]).code).toBe(0);
    fs.rmSync(path.join(repo, "a.txt"), { recursive: true, force: true });
    fs.writeFileSync(path.join(repo, "a.txt"), "file\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    fs.rmSync(path.join(repo, "a.txt"));
    fs.mkdirSync(path.join(repo, "a.txt"), { recursive: true });
    fs.writeFileSync(path.join(repo, "a.txt", "b"), "changed\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt/b"], message: "x" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("a.txt");
    expect(git(repo, ["ls-files", "--error-unmatch", "a.txt"]).code).toBe(0);
  });

  test("prepared chmod=+x mode survives the commit under core.fileMode=false", async () => {
    const { h, repo } = await gitHarness();
    expect(git(repo, ["config", "core.fileMode", "false"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    expect(git(repo, ["update-index", "--chmod=+x", "a.txt"]).code).toBe(0);
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "mode" });
    expect(result.isError).toBe(false);
    expect(git(repo, ["show", "--raw", "--format=", "HEAD"]).stdout).toContain("100755");
  });

  test("headless (no UI) commit runs and warns in the result", async () => {
    const { h, repo } = await gitHarness();
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const noUiCtx = h.makeCtx({ hasUI: false });
    fs.appendFileSync(path.join(repo, "a.txt"), "x\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "x" }, noUiCtx);
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Estado do Verdict:");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).not.toBe(headBefore);
  });

  test("refuses in subagents and while Maestro is off", async () => {
    const { h, repo } = await gitHarness();
    const subCtx = h.makeCtx({ agentKind: "sub" });
    expect((await h.gitTool({ op: "status", cwd: repo }, subCtx)).isError).toBe(true);
    await h.command("maestro", "off");
    const off = await h.gitTool({ op: "status", cwd: repo });
    expect(off.isError).toBe(true);
    expect(off.text).toContain("Maestro is off");
  });

  test("verdict states gate commit: blocked states refuse, others warn in the result", async () => {
    const blocked = ["pending", "needs-project", "unverified", "error"];
    for (const result of blocked) {
      const repo = makeRepo();
      const h = await armedHarness({ cwd: repo });
      h.setVerdictResponder((payload) => ({
        version: 1, sessionId: payload.sessionId, mode: "on", root: repo, result,
        reason: "stub state", changes: 1, authors: [], verifier: null, reviewer: null, independent: false,
      }));
      fs.appendFileSync(path.join(repo, "a.txt"), "x\n", "utf8");
      const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
      const attempt = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "x" });
      expect(attempt.isError, result).toBe(true);
      expect(attempt.text).toContain(result);
      expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
    }

    const allowed: { name: string; result: string | null; root: string | null; warn: string }[] = [
      { name: "verified same root", result: "verified", root: null, warn: "verified" },
      { name: "off", result: "off", root: null, warn: "sem aprovação do Verdict" },
      { name: "clean", result: "clean", root: null, warn: "sem aprovação do Verdict" },
      { name: "absent", result: null, root: null, warn: "Verdict ausente" },
    ];
    for (const scenario of allowed) {
      const repo = makeRepo();
      const h = await armedHarness({ cwd: repo });
      if (scenario.result) {
        const result = scenario.result;
        h.setVerdictResponder((payload) => ({
          version: 1, sessionId: payload.sessionId, mode: "on", root: scenario.root ?? repo, result,
          reason: "stub", changes: 1, authors: [], verifier: null, reviewer: null, independent: false,
        }));
      }
      fs.appendFileSync(path.join(repo, "a.txt"), "x\n", "utf8");
      const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
      const attempt = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "x" });
      expect(attempt.isError, scenario.name).toBe(false);
      expect(attempt.text, scenario.name).toContain(scenario.warn);
      expect(git(repo, ["rev-parse", "HEAD"]).stdout).not.toBe(headBefore);
    }

    const otherRoot = makeRepo();
    const repo = makeRepo();
    const h = await armedHarness({ cwd: repo });
    h.setVerdictResponder((payload) => ({
      version: 1, sessionId: payload.sessionId, mode: "on", root: otherRoot, result: "pending",
      reason: "other project work", changes: 1, authors: [], verifier: null, reviewer: null, independent: false,
    }));
    fs.appendFileSync(path.join(repo, "a.txt"), "x\n", "utf8");
    const attempt = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "x" });
    expect(attempt.isError).toBe(false);
    expect(attempt.text).toContain("sem aprovação do Verdict");
    expect(attempt.text).toContain("outro root");
  }, 30000);

  test("verdict root relation: containing or contained roots block, unrelated only warns", async () => {
    const cases: { name: string; rootOf: (repo: string) => string; result: string; blocked: boolean; warn: string }[] = [
      { name: "parent pending", rootOf: (repo) => path.dirname(repo), result: "pending", blocked: true, warn: "" },
      { name: "parent unverified", rootOf: (repo) => path.dirname(repo), result: "unverified", blocked: true, warn: "" },
      { name: "subdir pending", rootOf: (repo) => path.join(repo, "sub"), result: "pending", blocked: true, warn: "" },
      { name: "parent verified", rootOf: (repo) => path.dirname(repo), result: "verified", blocked: false, warn: "verified" },
      { name: "subdir verified does not cover the repo", rootOf: (repo) => path.join(repo, "sub"), result: "verified", blocked: false, warn: "sem aprovação do Verdict" },
    ];
    for (const scenario of cases) {
      const repo = makeRepo();
      fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
      const h = await armedHarness({ cwd: repo });
      const root = scenario.rootOf(repo);
      h.setVerdictResponder((payload) => ({
        version: 1, sessionId: payload.sessionId, mode: "on", root, result: scenario.result,
        reason: "stub", changes: 1, authors: [], verifier: null, reviewer: null, independent: false,
      }));
      fs.appendFileSync(path.join(repo, "a.txt"), "x\n", "utf8");
      const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
      const attempt = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "x" });
      expect(attempt.isError, scenario.name).toBe(scenario.blocked);
      if (scenario.blocked) {
        expect(git(repo, ["rev-parse", "HEAD"]).stdout, scenario.name).toBe(headBefore);
      } else {
        expect(attempt.text, scenario.name).toContain(scenario.warn);
      }
    }
  });

  test("a verdict state change before execution stops the commit", async () => {
    const { h, repo } = await gitHarness();
    let queries = 0;
    h.setVerdictResponder((payload) => {
      queries += 1;
      return {
        version: 1, sessionId: payload.sessionId, mode: "on", root: repo,
        result: queries >= 2 ? "pending" : "verified",
        reason: "stub", changes: 1, authors: [], verifier: null, reviewer: null, independent: false,
      };
    });
    fs.appendFileSync(path.join(repo, "a.txt"), "x\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const attempt = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "x" });
    expect(attempt.isError).toBe(true);
    expect(attempt.text).toContain("pending");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });
});

const fwd = (value: string): string => value.replace(/\\/g, "/");

/** Armed harness whose stub Verdict answers `verified` with a mutable `paths` list. */
async function verifiedRepoHarness(
  getPaths: () => string[] | undefined,
  rootOf: (repo: string) => string = (repo) => repo,
  getRevision: () => string | undefined = () => undefined,
  registryDir?: string,
) {
  const repo = makeRepo();
  const h = await armedHarness({ cwd: repo, ...(registryDir ? { registryDir } : {}) });
  h.setVerdictResponder((payload) => {
    const paths = getPaths();
    const revision = getRevision();
    return {
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: rootOf(repo),
      result: "verified",
      reason: "stub",
      changes: 1,
      authors: [],
      verifier: null,
      reviewer: null,
      independent: true,
      ...(paths ? { paths } : {}),
      ...(revision ? { revision } : {}),
    };
  });
  return { h, repo };
}

/** Armed harness whose stub Verdict stays globally `unverified` with `paths: []` and a mutable partial seal. */
async function partialRepoHarness(
  getPartial: () => unknown,
  getRevision: () => string | undefined = () => "rev-1",
  getResult: () => string = () => "unverified",
) {
  const repo = makeRepo();
  const h = await armedHarness({ cwd: repo });
  h.setVerdictResponder((payload) => {
    const partialPaths = getPartial();
    const revision = getRevision();
    return {
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: repo,
      result: getResult(),
      reason: "stub",
      changes: 2,
      authors: [],
      verifier: null,
      reviewer: null,
      independent: false,
      paths: [],
      ...(partialPaths !== undefined ? { partialPaths } : {}),
      ...(revision ? { revision } : {}),
    };
  });
  return { h, repo };
}

describe("maestro_git: approved paths", () => {
  test("all requested approved (deletion included) commits without prompting", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt", "deleted.txt"]);
    fs.writeFileSync(path.join(repo, "deleted.txt"), "gone\n", "utf8");
    expect(git(repo, ["add", "deleted.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "add deleted"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.rmSync(path.join(repo, "deleted.txt"));
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "deleted.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).not.toBe(headBefore);
    const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("a.txt");
    expect(committed).toContain("deleted.txt");
  });

  test("path comparison ignores case on Windows", async () => {
    if (process.platform !== "win32") return;
    const { h, repo } = await verifiedRepoHarness(() => ["A.TXT"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(false);
  });

  test("requesting A.TXT commits the tracked a.txt (index spelling wins)", async () => {
    if (process.platform !== "win32") return;
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt", "new.txt"]);
    fs.writeFileSync(path.join(repo, "alien.txt"), "alien\n", "utf8");
    expect(git(repo, ["add", "alien.txt"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["A.TXT"], message: "work" });
    expect(result.isError).toBe(false);
    const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("a.txt");
    expect(committed).not.toContain("alien");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("A  alien.txt");
    fs.writeFileSync(path.join(repo, "new.txt"), "new\n", "utf8");
    const untracked = await h.gitTool({ op: "commit", cwd: repo, paths: ["NEW.TXT"], message: "new file" });
    expect(untracked.isError).toBe(false);
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("new.txt");
  });

  test("prepared git mv: committing only the deletion path works and spares alien staged files", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.writeFileSync(path.join(repo, "alien.txt"), "alien\n", "utf8");
    expect(git(repo, ["add", "alien.txt"]).code).toBe(0);
    expect(git(repo, ["mv", "a.txt", "renamed.txt"]).code).toBe(0);
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "drop a" });
    expect(result.isError).toBe(false);
    const names = git(repo, ["show", "--name-status", "--format=", "HEAD"]).stdout;
    expect(names).toContain("a.txt");
    expect(names).not.toContain("renamed.txt");
    expect(names).not.toContain("alien");
    const status = git(repo, ["status", "--porcelain"]).stdout;
    expect(status).toContain("A  alien.txt");
    expect(status).toContain("renamed.txt");
  });

  test("prepared git rm: committing the removed path works", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    expect(git(repo, ["rm", "-q", "a.txt"]).code).toBe(0);
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "remove a" });
    expect(result.isError).toBe(false);
    expect(git(repo, ["show", "--name-status", "--format=", "HEAD"]).stdout).toContain("D");
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("a.txt");
  });

  test("rejected hook restores the index byte-for-byte (prepared rename survives)", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["new.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "two\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "add a"]).code).toBe(0);
    fs.writeFileSync(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", "utf8");
    fs.chmodSync(path.join(repo, ".git", "hooks", "pre-commit"), 0o755);
    expect(git(repo, ["mv", "a.txt", "new.txt"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "new.txt"), "again\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["new.txt"], message: "rename" });
    expect(result.isError).toBe(true);
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
    // Prepared rename intact: a.txt still renamed-away in the index, new.txt change unstaged.
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("RM a.txt -> new.txt");
  });

  test("failed add restores a prepared git rm instead of resurrecting the path", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt", "ghost.txt"]);
    expect(git(repo, ["rm", "-q", "a.txt"]).code).toBe(0);
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "ghost.txt"], message: "work" });
    expect(result.isError).toBe(true);
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("D  a.txt");
    expect(git(repo, ["ls-files", "--error-unmatch", "a.txt"]).code).not.toBe(0);
  });

  test("real index.lock does not block the temp-index commit; the sync warns with the fix", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["new.txt"]);
    expect(git(repo, ["mv", "a.txt", "new.txt"]).code).toBe(0);
    fs.writeFileSync(path.join(repo, ".git", "index.lock"), "", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["new.txt"], message: "rename" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("git reset -q --");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).not.toBe(headBefore);
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("new.txt");
  });

  test("child-only request after file-to-directory swap aborts citing the ancestor, index intact", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt/b"]);
    fs.rmSync(path.join(repo, "a.txt"));
    fs.mkdirSync(path.join(repo, "a.txt"), { recursive: true });
    fs.writeFileSync(path.join(repo, "a.txt", "b"), "b\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt/b"], message: "child" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("a.txt");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
    expect(git(repo, ["ls-files", "--error-unmatch", "a.txt"]).code).toBe(0);
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain(" D a.txt");
  });

  test("hook that stages an extra file: commit succeeds, warning cites it, not recorded as approved", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.writeFileSync(path.join(repo, "hooked.txt"), "hooked\n", "utf8");
    fs.writeFileSync(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\ngit add hooked.txt\n", "utf8");
    fs.chmodSync(path.join(repo, ".git", "hooks", "pre-commit"), 0o755);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("hook");
    expect(result.text).toContain("hooked.txt");
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("hooked.txt");
    const short = git(repo, ["rev-parse", "--short=8", "HEAD"]).stdout.trim();
    expect(git(repo, ["checkout", "-qb", "feature-check"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-check");
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const line = pr.text.split("\n").find((entry) => entry.startsWith(short)) ?? "";
    expect(line).toContain("sem registro de aprovação");
  });

  test("slow hook: parallel git add from same process lands in the real index, outside the commit, and survives sync", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.writeFileSync(
      path.join(repo, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\ntouch .git/hook-started\nsleep 3\n",
      "utf8",
    );
    fs.chmodSync(path.join(repo, ".git", "hooks", "pre-commit"), 0o755);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "other.txt"), "other\n", "utf8");
    process.env.GIT_INDEX_FILE = "sentinel-real-index";
    try {
      const committing = h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "slow" });
      const marker = path.join(repo, ".git", "hook-started");
      // Polls for the external hook process's marker file; fake timers cannot drive it.
      for (let attempt = 0; attempt < 100 && !fs.existsSync(marker); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(fs.existsSync(marker)).toBe(true);
      expect(process.env.GIT_INDEX_FILE).toBe("sentinel-real-index");
      expect(git(repo, ["add", "other.txt"]).code).toBe(0);
      expect(git(repo, ["ls-files", "--error-unmatch", "other.txt"]).code).toBe(0);
      const result = await committing;
      expect(result.isError).toBe(false);
      expect(process.env.GIT_INDEX_FILE).toBe("sentinel-real-index");
      const names = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
      expect(names).toContain("a.txt");
      expect(names).not.toContain("other.txt");
      expect(git(repo, ["status", "--porcelain"]).stdout).toContain("A  other.txt");
    } finally {
      delete process.env.GIT_INDEX_FILE;
    }
  });

  test("related path staged during the commit is not synced over; warning cites it", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.writeFileSync(
      path.join(repo, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\ntouch .git/hook-started\nsleep 3\n",
      "utf8",
    );
    fs.chmodSync(path.join(repo, ".git", "hooks", "pre-commit"), 0o755);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const committing = h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "race" });
    const marker = path.join(repo, ".git", "hook-started");
    // Polls for the external hook process's marker file; fake timers cannot drive it.
    for (let attempt = 0; attempt < 100 && !fs.existsSync(marker); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(path.join(repo, "a.txt"));
    fs.mkdirSync(path.join(repo, "a.txt"), { recursive: true });
    fs.writeFileSync(path.join(repo, "a.txt", "b"), "b\n", "utf8");
    expect(git(repo, ["add", "a.txt/b"]).code).toBe(0);
    const result = await committing;
    expect(result.isError).toBe(false);
    expect(result.text).toContain("a.txt/b");
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("a.txt");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("A  a.txt/b");
  });

  test("hook-added leading-space twin is not confused with the confirmed path", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.writeFileSync(path.join(repo, " a.txt"), "twin\n", "utf8");
    fs.writeFileSync(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\ngit add -- ' a.txt'\n", "utf8");
    fs.chmodSync(path.join(repo, ".git", "hooks", "pre-commit"), 0o755);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("hook");
    expect(git(repo, ["show", "--name-only", "-z", "--format=", "HEAD"]).stdout).toContain(" a.txt");
    const short = git(repo, ["rev-parse", "--short=8", "HEAD"]).stdout.trim();
    expect(git(repo, ["checkout", "-qb", "feature-check"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-check");
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const line = pr.text.split("\n").find((entry) => entry.startsWith(short)) ?? "";
    expect(line).toContain("sem registro de aprovação");
  });

  test("requested leading-space filename commits literally (no trimming anywhere)", async () => {
    const { h, repo } = await verifiedRepoHarness(() => [" lead.txt"]);
    fs.writeFileSync(path.join(repo, " lead.txt"), "lead\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: [" lead.txt"], message: "lead" });
    expect(result.isError).toBe(false);
    expect(git(repo, ["show", "--name-only", "-z", "--format=", "HEAD"]).stdout).toContain(" lead.txt");
  });

  test("same path re-staged during a slow hook is kept and warned, not reset over", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.writeFileSync(
      path.join(repo, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\ntouch .git/hook-started\nsleep 3\n",
      "utf8",
    );
    fs.chmodSync(path.join(repo, ".git", "hooks", "pre-commit"), 0o755);
    fs.appendFileSync(path.join(repo, "a.txt"), "first\n", "utf8");
    const committing = h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "race" });
    const marker = path.join(repo, ".git", "hook-started");
    // Polls for the external hook process's marker file; fake timers cannot drive it.
    for (let attempt = 0; attempt < 100 && !fs.existsSync(marker); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(fs.existsSync(marker)).toBe(true);
    fs.appendFileSync(path.join(repo, "a.txt"), "second\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    const result = await committing;
    expect(result.isError).toBe(false);
    expect(result.text).toContain("mudou durante o commit");
    const committedContent = git(repo, ["show", "HEAD:a.txt"]).stdout;
    expect(committedContent).toContain("first");
    expect(committedContent).not.toContain("second");
    const stagedSha = git(repo, ["ls-files", "-s", "a.txt"]).stdout.split(/\s+/)[1];
    const headSha = git(repo, ["rev-parse", "HEAD:a.txt"]).stdout.trim();
    expect(stagedSha).not.toBe(headSha);
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("M  a.txt");
  });

  test("hook drops a confirmed path from the commit: not synced, prepared entry preserved, warned", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt", "b.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "v1\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    const preparedSha = git(repo, ["rev-parse", ":a.txt"]).stdout.trim();
    fs.appendFileSync(path.join(repo, "a.txt"), "v2\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    fs.writeFileSync(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\ngit reset -q HEAD -- a.txt\n", "utf8");
    fs.chmodSync(path.join(repo, ".git", "hooks", "pre-commit"), 0o755);
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("ficou fora do commit");
    expect(result.text).toContain("a.txt");
    const names = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(names).toContain("b.txt");
    expect(names).not.toContain("a.txt");
    expect(git(repo, ["rev-parse", ":a.txt"]).stdout.trim()).toBe(preparedSha);
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("MM a.txt");
  });

  test("post-commit hook rewinds HEAD: parent conference fails, no record and no sync", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.writeFileSync(path.join(repo, "c.txt"), "c\n", "utf8");
    expect(git(repo, ["add", "c.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "second"]).code).toBe(0);
    fs.writeFileSync(path.join(repo, ".git", "hooks", "post-commit"), "#!/bin/sh\ngit update-ref HEAD HEAD^\n", "utf8");
    fs.chmodSync(path.join(repo, ".git", "hooks", "post-commit"), 0o755);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const baseHead = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("pai do commit difere");
    expect(result.text).toContain("não registrado como aprovado");
    // HEAD was rewound by the hook to the base; the real index was never synced.
    expect(git(repo, ["rev-parse", "HEAD"]).stdout.trim()).toBe(baseHead);
    expect(git(repo, ["rev-parse", ":a.txt"]).stdout.trim()).toBe(git(repo, ["rev-parse", `${baseHead}:a.txt`]).stdout.trim());
    expect(git(repo, ["checkout", "-qb", "feature-check"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-check");
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const context = pr.text;
    expect(context).toContain("sem registro de aprovação");
  });

  test("post-commit hook swaps in a sibling commit: tree mismatch blocks record and sync", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    expect(git(repo, ["checkout", "-qb", "sibling"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "sibling\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "sibling"]).code).toBe(0);
    const siblingHash = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    expect(git(repo, ["checkout", "-q", "main"]).code).toBe(0);
    fs.writeFileSync(path.join(repo, ".git", "hooks", "post-commit"), `#!/bin/sh\ngit update-ref HEAD ${siblingHash}\n`, "utf8");
    fs.chmodSync(path.join(repo, ".git", "hooks", "post-commit"), 0o755);
    fs.appendFileSync(path.join(repo, "a.txt"), "mine\n", "utf8");
    const baseBlob = git(repo, ["rev-parse", ":a.txt"]).stdout.trim();
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("mudou depois da revisão");
    expect(result.text).toContain("árvore do commit difere");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout.trim()).toBe(siblingHash);
    expect(git(repo, ["rev-parse", ":a.txt"]).stdout.trim()).toBe(baseBlob);
    const short = git(repo, ["rev-parse", "--short=8", "HEAD"]).stdout.trim();
    expect(git(repo, ["checkout", "-qb", "feature-check"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-check");
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const line = pr.text.split("\n").find((entry) => entry.startsWith(short)) ?? "";
    expect(line).toContain("sem registro de aprovação");
  });

  test("formatter hook changes content: valid commit, tree differs from planned, no record", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.writeFileSync(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nprintf 'formatted\\n' >> a.txt\ngit add a.txt\n", "utf8");
    fs.chmodSync(path.join(repo, ".git", "hooks", "pre-commit"), 0o755);
    fs.appendFileSync(path.join(repo, "a.txt"), "mine\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("mudou depois da revisão");
    expect(git(repo, ["show", "HEAD:a.txt"]).stdout).toContain("formatted");
    expect(git(repo, ["rev-parse", ":a.txt"]).stdout.trim()).toBe(git(repo, ["rev-parse", "HEAD:a.txt"]).stdout.trim());
    const short = git(repo, ["rev-parse", "--short=8", "HEAD"]).stdout.trim();
    expect(git(repo, ["checkout", "-qb", "feature-check"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-check");
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const line = pr.text.split("\n").find((entry) => entry.startsWith(short)) ?? "";
    expect(line).toContain("sem registro de aprovação");
  });

  test("confirmed path without changes only warns; the rest commits", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt", "b.txt"]);
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Sem mudança");
    expect(result.text).toContain("a.txt");
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("b.txt");
  });

  test("repository without any commit: temp index starts empty and the root commit lands", async () => {
    const repo = tempDir("maestro-empty-");
    expect(git(repo, ["init", "-b", "main"]).code).toBe(0);
    expect(git(repo, ["config", "user.email", "test@example.invalid"]).code).toBe(0);
    expect(git(repo, ["config", "user.name", "Maestro Test"]).code).toBe(0);
    fs.writeFileSync(path.join(repo, "new.txt"), "new\n", "utf8");
    const h = await armedHarness({ cwd: repo });
    h.setVerdictResponder((payload) => ({
      version: 1, sessionId: payload.sessionId, mode: "on", root: repo, result: "verified",
      reason: "stub", changes: 1, authors: [], verifier: null, reviewer: null, independent: false,
      paths: ["new.txt"],
    }));
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["new.txt"], message: "root" });
    expect(result.isError).toBe(false);
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("new.txt");
    expect(git(repo, ["status", "--porcelain"]).stdout).toBe("");
  });

  test("submodule gitlink update commits alone; alien prepared file stays staged", async () => {
    const sub = makeRepo();
    const { h, repo } = await verifiedRepoHarness(() => ["mod"]);
    expect(git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "mod"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "add submodule"]).code).toBe(0);
    fs.appendFileSync(path.join(sub, "a.txt"), "sub v2\n", "utf8");
    expect(git(sub, ["add", "a.txt"]).code).toBe(0);
    expect(git(sub, ["commit", "-m", "sub v2"]).code).toBe(0);
    expect(git(path.join(repo, "mod"), ["fetch", "-q", "origin"]).code).toBe(0);
    expect(git(path.join(repo, "mod"), ["checkout", "-q", "origin/main"]).code).toBe(0);
    fs.writeFileSync(path.join(repo, "alien.txt"), "alien\n", "utf8");
    expect(git(repo, ["add", "alien.txt"]).code).toBe(0);
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["mod"], message: "bump mod" });
    expect(result.isError).toBe(false);
    const names = git(repo, ["show", "--name-status", "--format=", "HEAD"]).stdout;
    expect(names).toContain("mod");
    expect(names).not.toContain("alien");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("A  alien.txt");
  });

  test("prepared git mv with both names commits the rename only", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt", "renamed.txt"]);
    fs.writeFileSync(path.join(repo, "alien.txt"), "alien\n", "utf8");
    expect(git(repo, ["add", "alien.txt"]).code).toBe(0);
    expect(git(repo, ["mv", "a.txt", "renamed.txt"]).code).toBe(0);
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "renamed.txt"], message: "rename" });
    expect(result.isError).toBe(false);
    const names = git(repo, ["show", "--name-status", "--format=", "HEAD"]).stdout;
    expect(names).toContain("renamed.txt");
    expect(names).not.toContain("alien");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("A  alien.txt");
  });

  test("parent root: paths relative to the Verdict root resolve against the repo", async () => {
    const { h, repo } = await verifiedRepoHarness(
      () => [`${path.basename(repo)}/a.txt`],
      (dir) => path.dirname(dir),
    );
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("verified");
  });

  test("subdir root: file outside the root is left out by default", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["y.txt"], (dir) => path.join(dir, "sub"));
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    fs.writeFileSync(path.join(repo, "sub", "y.txt"), "why\n", "utf8");
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["sub/y.txt", "a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("fora da revisão do Verdict");
    expect(result.text).toContain("a.txt");
    const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("sub/y.txt");
    expect(committed).not.toContain("\na.txt");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).not.toBe(headBefore);
  });

  test("subdir root: commit entirely inside the root warns in the result", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["y.txt"], (dir) => path.join(dir, "sub"));
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    fs.writeFileSync(path.join(repo, "sub", "y.txt"), "why\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["sub/y.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("verified apenas para");
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("sub/y.txt");
  });

  test("parent root: repo file outside the approved list is left out by default", async () => {
    const { h, repo } = await verifiedRepoHarness(
      () => [`${path.basename(repo)}/a.txt`],
      (dir) => path.dirname(dir),
    );
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(result.isError).toBe(false);
    const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("a.txt");
    expect(committed).not.toContain("b.txt");
  });

  test("unrelated root verified still warns there is no approval for this work", async () => {
    const other = makeRepo();
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"], () => other);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("sem aprovação do Verdict");
    expect(result.text).toContain("outro root");
  });

  test("some unapproved: by default only the sealed paths commit, the rest stays out with a warning", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("só os arquivos aprovados foram commitados");
    expect(result.text).toContain("fora da revisão do Verdict");
    expect(result.text).toContain("b.txt");
    const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("a.txt");
    expect(committed).not.toContain("b.txt");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("b.txt");
  });

  test("some unapproved: includeUnapproved:true commits all, warned as unsealed", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "work", includeUnapproved: true });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("includeUnapproved");
    expect(result.text).toContain("sem selo");
    const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("a.txt");
    expect(committed).toContain("b.txt");
  });

  test("none approved: refused by default (empty commit avoided); includeUnapproved:true commits unsealed", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["other.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const refused = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("includeUnapproved");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work", includeUnapproved: true });
    expect(result.isError).toBe(false);
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("a.txt");
  });

  test("old Verdict without paths warns it could not check the files", async () => {
    const { h, repo } = await verifiedRepoHarness(() => undefined);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("não foi possível conferir os arquivos");
    expect(result.text).toContain("verified");
  });

  test("rename: only the new name requested is outside the review; the old approval does not cover it", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["old.txt"]);
    fs.writeFileSync(path.join(repo, "old.txt"), "old\n", "utf8");
    expect(git(repo, ["add", "old.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "old"]).code).toBe(0);
    expect(git(repo, ["mv", "old.txt", "new.txt"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "new.txt"), "extra\n", "utf8");
    const refused = await h.gitTool({ op: "commit", cwd: repo, paths: ["new.txt"], message: "rename half" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("includeUnapproved");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["new.txt"], message: "rename half", includeUnapproved: true });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("fora da revisão do Verdict");
    expect(result.text).toContain("includeUnapproved");
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("new.txt");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("old.txt");
  });

  test("approved file left out of the request warns when it still has pending changes", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt", "other.txt"]);
    fs.writeFileSync(path.join(repo, "other.txt"), "other\n", "utf8");
    expect(git(repo, ["add", "other.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "other"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.appendFileSync(path.join(repo, "other.txt"), "dirty\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("Aviso:");
    expect(result.text).toContain("other.txt");
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).not.toContain("other.txt");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("other.txt");
  });

  test("rename warning: approved old name pending outside a commit of the new name", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["old.txt", "new.txt"]);
    fs.writeFileSync(path.join(repo, "old.txt"), "old\n", "utf8");
    expect(git(repo, ["add", "old.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "old"]).code).toBe(0);
    expect(git(repo, ["mv", "old.txt", "new.txt"]).code).toBe(0);
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["new.txt"], message: "rename half" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("old.txt");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("old.txt");
  });

  test("approval lost before execution aborts before git add", async () => {
    let queries = 0;
    const { h, repo } = await verifiedRepoHarness(() => {
      queries += 1;
      return queries >= 2 ? [] : ["a.txt"];
    });
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("deixou de ser aprovado");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });

  test("revision changed before execution aborts even with same paths; same revision commits", async () => {
    let queries = 0;
    const { h, repo } = await verifiedRepoHarness(
      () => ["a.txt"],
      (dir) => dir,
      () => {
        queries += 1;
        return queries === 2 ? "rev-2" : "rev-1";
      },
    );
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const attempt = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(attempt.isError).toBe(true);
    expect(attempt.text).toContain("revisão do Verdict mudou");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
    const retry = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(retry.isError).toBe(false);
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).not.toBe(headBefore);
  });

  test("verified with reviewer:main and independent:false warns clearly, records no full seal, and technical FAIL still blocks", async () => {
    const repo = makeRepo();
    const h = await armedHarness({ cwd: repo });
    let tf = false;
    h.setVerdictResponder((payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: repo,
      result: "verified",
      reason: "self review after provider failure",
      changes: 1,
      authors: [],
      verifier: null,
      reviewer: "main",
      independent: false,
      mainReview: false,
      paths: ["a.txt"],
      revision: "rev-main",
      ...(tf ? { technicalFailure: true } : {}),
    }));
    fs.appendFileSync(path.join(repo, "a.txt"), "self reviewed\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "self reviewed work" });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain("independent:false");
    expect(result.text).toContain("NÃO é aprovação independente integral");
    const hash = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    const real = fs.realpathSync(repo);
    const folded = process.platform === "win32" ? real.toLowerCase() : real;
    const registryFile = path.join(h.registryDir, `${createHash("sha256").update(folded).digest("hex")}.ndjson`);
    const registryText = fs.readFileSync(registryFile, "utf8");
    expect(registryText).toContain(hash);
    expect(registryText).toContain('"kind":"authorized-reservations"');
    expect(registryText).not.toContain("approved-full");
    expect(registryText).not.toContain("approved-subset");
    // The durable record surfaces in the publication interval without any seal claim.
    const short = git(repo, ["rev-parse", "--short=8", "HEAD"]).stdout.trim();
    expect(git(repo, ["checkout", "-qb", "feature-check"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-check");
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError, pr.text).toBe(false);
    const line = pr.text.split("\n").find((entry) => entry.startsWith(short)) ?? "";
    expect(line).toContain("autorizado com ressalvas, sem selo (registro local)");
    expect(line).not.toContain("aprovado integral");
    // Authentic technical FAIL still blocks even a self-verified answer.
    tf = true;
    fs.appendFileSync(path.join(repo, "a.txt"), "blocked\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const blocked = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "blocked" });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("FAIL técnico");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });

  test("independent:false appearing at revalidation downgrades the record; gaining independence never promotes it", async () => {
    const registryTextOf = (h: { registryDir: string }, repo: string): string => {
      const real = fs.realpathSync(repo);
      const folded = process.platform === "win32" ? real.toLowerCase() : real;
      return fs.readFileSync(path.join(h.registryDir, `${createHash("sha256").update(folded).digest("hex")}.ndjson`), "utf8");
    };
    async function scenario(firstIndependent: boolean, secondIndependent: boolean) {
      const repo = makeRepo();
      const h = await armedHarness({ cwd: repo });
      let queries = 0;
      h.setVerdictResponder((payload) => {
        queries += 1;
        return {
          version: 1,
          sessionId: payload.sessionId,
          mode: "on",
          root: repo,
          result: "verified",
          reason: "stub flip",
          changes: 1,
          authors: [],
          verifier: null,
          reviewer: null,
          independent: queries >= 2 ? secondIndependent : firstIndependent,
          mainReview: false,
          paths: ["a.txt"],
          revision: "rev-flip",
        };
      });
      fs.appendFileSync(path.join(repo, "a.txt"), "flip\n", "utf8");
      const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "flip work" });
      return { h, repo, result };
    }

    const downgraded = await scenario(true, false);
    expect(downgraded.result.isError, downgraded.result.text).toBe(false);
    expect(downgraded.result.text).toContain("reconferência do Verdict veio com independent:false");
    expect(downgraded.result.text).toContain("NÃO é aprovação independente integral");
    const downgradedRegistry = registryTextOf(downgraded.h, downgraded.repo);
    expect(downgradedRegistry).toContain('"kind":"authorized-reservations"');
    expect(downgradedRegistry).not.toContain("approved-full");
    expect(downgradedRegistry).not.toContain("approved-subset");

    const promoted = await scenario(false, true);
    expect(promoted.result.isError, promoted.result.text).toBe(false);
    expect(promoted.result.text).toContain("Verdict verified com independent:false");
    const promotedRegistry = registryTextOf(promoted.h, promoted.repo);
    expect(promotedRegistry).toContain('"kind":"authorized-reservations"');
    expect(promotedRegistry).not.toContain("approved-full");
    expect(promotedRegistry).not.toContain("approved-subset");
  });

  test("directory replaced by a file: invariant aborts citing children, restores index, then all-together works", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["sub", "sub/a", "sub/b"]);
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    fs.writeFileSync(path.join(repo, "sub", "a"), "a\n", "utf8");
    fs.writeFileSync(path.join(repo, "sub", "b"), "b\n", "utf8");
    expect(git(repo, ["add", "sub"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "add sub"]).code).toBe(0);
    fs.rmSync(path.join(repo, "sub"), { recursive: true, force: true });
    fs.writeFileSync(path.join(repo, "sub"), "now a file\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const refused = await h.gitTool({ op: "commit", cwd: repo, paths: ["sub"], message: "replace" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("fora da lista selecionada");
    expect(refused.text).toContain("sub/a");
    expect(refused.text).toContain("sub/b");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
    // Index restored: children still tracked, deletions still unstaged.
    expect(git(repo, ["ls-files", "--error-unmatch", "sub/a"]).code).toBe(0);
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain(" D sub/a");
    const ok = await h.gitTool({ op: "commit", cwd: repo, paths: ["sub", "sub/a", "sub/b"], message: "replace" });
    expect(ok.isError).toBe(false);
    const tree = git(repo, ["ls-tree", "-r", "--name-only", "HEAD"]).stdout;
    expect(tree).toContain("sub");
    expect(tree).not.toContain("sub/a");
  });

  test("file replaced by a directory: naming file and contents together commits", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["thing", "thing/a", "thing/b"]);
    fs.writeFileSync(path.join(repo, "thing"), "file\n", "utf8");
    expect(git(repo, ["add", "thing"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "add thing"]).code).toBe(0);
    fs.rmSync(path.join(repo, "thing"));
    fs.mkdirSync(path.join(repo, "thing"), { recursive: true });
    fs.writeFileSync(path.join(repo, "thing", "a"), "a\n", "utf8");
    fs.writeFileSync(path.join(repo, "thing", "b"), "b\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["thing", "thing/a", "thing/b"], message: "expand" });
    expect(result.isError).toBe(false);
    const names = git(repo, ["show", "--name-status", "--format=", "HEAD"]).stdout;
    expect(names).toContain("thing/a");
    expect(names).toContain("thing/b");
    const tree = git(repo, ["ls-tree", "-r", "--name-only", "HEAD"]).stdout;
    expect(tree).not.toMatch(/^thing$/m);
  });

  test("invariant compares case-insensitively on Windows", async () => {
    if (process.platform !== "win32") return;
    const { h, repo } = await verifiedRepoHarness(() => ["sub"]);
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    fs.writeFileSync(path.join(repo, "sub", "a"), "a\n", "utf8");
    expect(git(repo, ["add", "sub"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "add sub"]).code).toBe(0);
    fs.rmSync(path.join(repo, "sub"), { recursive: true, force: true });
    fs.writeFileSync(path.join(repo, "sub"), "now a file\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["SUB"], message: "replace" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("sub/a");
  });

  test("invariant handles spaces, accents and apostrophes in names (-z)", async () => {
    const dirName = "dír with space";
    const children = ["á file.txt", "it's.txt"];
    const { h, repo } = await verifiedRepoHarness(() => [dirName, `${dirName}/á file.txt`, `${dirName}/it's.txt`]);
    fs.mkdirSync(path.join(repo, dirName), { recursive: true });
    for (const name of children) fs.writeFileSync(path.join(repo, dirName, name), "x\n", "utf8");
    expect(git(repo, ["add", "--", dirName]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "add dir"]).code).toBe(0);
    fs.rmSync(path.join(repo, dirName), { recursive: true, force: true });
    fs.writeFileSync(path.join(repo, dirName), "now a file\n", "utf8");
    const refused = await h.gitTool({ op: "commit", cwd: repo, paths: [dirName], message: "replace" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("á file.txt");
    expect(refused.text).toContain("it's.txt");
    const ok = await h.gitTool({
      op: "commit",
      cwd: repo,
      paths: [dirName, `${dirName}/á file.txt`, `${dirName}/it's.txt`],
      message: "replace",
    });
    expect(ok.isError).toBe(false);
  });

  test("approval lost before execution (mixed request) aborts before git add", async () => {
    let queries = 0;
    const { h, repo } = await verifiedRepoHarness(() => {
      queries += 1;
      return queries >= 2 ? [] : ["a.txt"];
    });
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("deixou de ser aprovado");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });
});

describe("maestro_git: partial seal (unverified + partialPaths)", () => {
  test("mixed request: by default only the sealed subset commits, with uncertain-authorship warning", async () => {
    let mode = "unverified";
    const { h, repo } = await partialRepoHarness(() => ["a.txt"], () => "rev-1", () => mode);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "partial work" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("autoria incerta");
    expect(result.text).toContain("b.txt");
    expect(result.text).toContain("só o subconjunto selado foi commitado");
    const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("a.txt");
    expect(committed).not.toContain("\nb.txt");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("b.txt");
    // The subset commit is recorded as a sealed subset: the PR interval lists it as
    // such (no "externo, sem registro" flag), even while the current tree is partial.
    const short = git(repo, ["rev-parse", "--short=8", "HEAD"]).stdout.trim();
    expect(git(repo, ["checkout", "-qb", "feature-check"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-check");
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const line = pr.text.split("\n").find((entry) => entry.startsWith(short)) ?? "";
    expect(line).toContain("partial work");
    expect(line).toContain("subconjunto aprovado (registro local, sem selo integral)");
    expect(line).not.toContain("externo, sem registro");
  });

  test("mixed request: includeUnapproved:true commits all and is recorded as authorized with reservations, without seal", async () => {
    let mode = "unverified";
    const { h, repo } = await partialRepoHarness(() => ["a.txt"], () => "rev-1", () => mode);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    const committed = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "unsealed work", includeUnapproved: true });
    expect(committed.isError).toBe(false);
    expect(committed.text).toContain("includeUnapproved");
    expect(committed.text).toContain("sem selo");
    const names = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(names).toContain("a.txt");
    expect(names).toContain("b.txt");
    const short = git(repo, ["rev-parse", "--short=8", "HEAD"]).stdout.trim();
    mode = "verified";
    expect(git(repo, ["checkout", "-qb", "feature-check"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-check");
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const line = pr.text.split("\n").find((entry) => entry.startsWith(short)) ?? "";
    expect(line).toContain("autorizado com ressalvas, sem selo (registro local)");
    expect(line).not.toContain("aprovado integral");
  });

  test("partial seal on the current tree does not block push/pr: the committed interval decides", async () => {
    const { h, repo } = await partialRepoHarness(() => ["a.txt"], () => "rev-1");
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    canonicalOrigin(repo, bare);
    expect(git(repo, ["checkout", "-b", "feature-partial"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "direct"]).code).toBe(0);
    // Pending change outside the interval: not published, does not block the push.
    fs.appendFileSync(path.join(repo, "a.txt"), "pending outside\n", "utf8");
    const push = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(push.isError, push.text).toBe(false);
    expect(push.text).toContain("externo, sem registro de aprovação");
    expect(push.text).toContain("Mudanças locais pendentes não entram nesta publicação");
    expect(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/feature-partial"]).code).toBe(0);
    expect(git(bare, ["show", "refs/heads/feature-partial:a.txt"]).stdout).not.toContain("pending outside");
    // PR after the push: base main must exist on the remote (root commit only).
    const root = git(repo, ["rev-list", "--max-parents=0", "HEAD"]).stdout.trim();
    expect(git(repo, ["push", "origin", `${root}:refs/heads/main`]).code).toBe(0);
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError, pr.text).toBe(false);
    expect(pr.text).toContain("externo, sem registro de aprovação");
  });

  test("partial seal appearing before execution does not block push of the resolved interval", async () => {
    let queries = 0;
    const { h, repo } = await partialRepoHarness(
      () => {
        queries += 1;
        return queries >= 2 ? ["a.txt"] : undefined;
      },
      () => "rev-9",
      () => (queries >= 2 ? "unverified" : "off"),
    );
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    expect(git(repo, ["remote", "add", "origin", bare]).code).toBe(0);
    expect(git(repo, ["checkout", "-b", "feature-fresh"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "direct"]).code).toBe(0);
    const push = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(push.isError, push.text).toBe(false);
    expect(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/feature-fresh"]).code).toBe(0);
  });

  test("partial seal without a revision is ignored and keeps the block", async () => {
    const { h, repo } = await partialRepoHarness(() => ["a.txt"], () => "");
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("unverified");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });

  test("approved set gained before execution aborts and never seals an includeUnapproved commit", async () => {
    let queries = 0;
    const { h, repo } = await partialRepoHarness(
      () => {
        queries += 1;
        return queries >= 2 ? ["a.txt", "b.txt"] : ["a.txt"];
      },
      () => "rev-1",
    );
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "work", includeUnapproved: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("conjunto de arquivos aprovados do Verdict mudou antes da execução");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });

  test("multi-root: partial on a related root prevails over verified elsewhere (warning, restrictions, no full-root seal)", async () => {
    const repo = makeRepo();
    const sub = path.join(repo, "sub");
    fs.mkdirSync(sub, { recursive: true });
    const h = await armedHarness({ cwd: repo });
    let subPartial = true;
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: repo,
      pinned: false,
      roots: [
        { root: repo, state: "active" },
        { root: sub, state: "active" },
      ],
    }));
    h.setVerdictResponder((payload) => {
      const root = typeof payload.root === "string" ? payload.root : "";
      if (fwd(root).toLowerCase() === fwd(sub).toLowerCase()) {
        return subPartial
          ? { version: 1, sessionId: payload.sessionId, mode: "on", root: sub, result: "unverified", reason: "stub", changes: 1, authors: [], verifier: null, reviewer: null, independent: false, paths: [], partialPaths: ["b.txt"], revision: "rev-sub" }
          : { version: 1, sessionId: payload.sessionId, mode: "on", root: sub, result: "verified", reason: "stub", changes: 1, authors: [], verifier: null, reviewer: null, independent: false, paths: ["b.txt"], revision: "rev-sub" };
      }
      return { version: 1, sessionId: payload.sessionId, mode: "on", root: repo, result: "verified", reason: "stub", changes: 1, authors: [], verifier: null, reviewer: null, independent: false, paths: ["a.txt"], revision: "rev-root" };
    });
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(sub, "b.txt"), "bee\n", "utf8");
    fs.writeFileSync(path.join(repo, "c.txt"), "cee\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "sub/b.txt", "c.txt"], message: "multi partial" });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain("prevalece sobre verified");
    expect(result.text).toContain("sem selo pleno de raiz");
    expect(result.text).toContain("autoria incerta");
    const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("a.txt");
    expect(committed).toContain("sub/b.txt");
    expect(committed).not.toContain("c.txt");
    // Only the actually-covered subset was committed and registered.
    subPartial = false;
    const short = git(repo, ["rev-parse", "--short=8", "HEAD"]).stdout.trim();
    expect(git(repo, ["checkout", "-qb", "feature-check"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-check");
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const line = pr.text.split("\n").find((entry) => entry.startsWith(short)) ?? "";
    expect(line).toContain("multi partial");
    expect(line).not.toContain("sem registro de aprovação");
  });

  test("includeUnapproved:true stages tracked DLLs under ignored bin/ plus baseline; a new ignored path is refused, never forced", async () => {
    const { h, repo } = await partialRepoHarness(() => ["a.txt"], () => "rev-1");
    fs.mkdirSync(path.join(repo, "bin"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".gitignore"), "bin/\n", "utf8");
    fs.writeFileSync(path.join(repo, "bin", "tracked-a.dll"), "dll-a-1\n", "utf8");
    fs.writeFileSync(path.join(repo, "bin", "tracked-b.dll"), "dll-b-1\n", "utf8");
    fs.writeFileSync(path.join(repo, "generator-baseline.sha256"), "base-1\n", "utf8");
    expect(git(repo, ["add", "-f", "bin/tracked-a.dll", "bin/tracked-b.dll"]).code).toBe(0);
    expect(git(repo, ["add", ".gitignore", "generator-baseline.sha256"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "baseline dlls"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.appendFileSync(path.join(repo, "bin", "tracked-a.dll"), "dll-a-2\n", "utf8");
    fs.appendFileSync(path.join(repo, "bin", "tracked-b.dll"), "dll-b-2\n", "utf8");
    fs.appendFileSync(path.join(repo, "generator-baseline.sha256"), "base-2\n", "utf8");
    const result = await h.gitTool({
      op: "commit",
      cwd: repo,
      paths: ["a.txt", "bin/tracked-a.dll", "bin/tracked-b.dll", "generator-baseline.sha256"],
      message: "generated tracked",
      includeUnapproved: true,
    });
    expect(result.isError).toBe(false);
    const names = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(names).toContain("bin/tracked-a.dll");
    expect(names).toContain("bin/tracked-b.dll");
    expect(names).toContain("generator-baseline.sha256");
    // A brand-new ignored file is refused outright (no forcing), HEAD untouched.
    fs.writeFileSync(path.join(repo, "bin", "new.dll"), "dll-new\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const refused = await h.gitTool({ op: "commit", cwd: repo, paths: ["bin/new.dll"], message: "new ignored", includeUnapproved: true });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("ignorado");
    expect(refused.text).toContain("bin/new.dll");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });

  test("request entirely inside the partial seal warns naming the partial seal in the result", async () => {
    const { h, repo } = await partialRepoHarness(() => ["a.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "sealed subset" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("aprovado parcial");
    expect(result.text).toContain("Selo parcial:");
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("a.txt");
  });

  test("request with no sealed file is refused by default; includeUnapproved:true commits it unsealed", async () => {
    const { h, repo } = await partialRepoHarness(() => ["a.txt"]);
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["b.txt"], message: "work" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("includeUnapproved");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
    const all = await h.gitTool({ op: "commit", cwd: repo, paths: ["b.txt"], message: "work", includeUnapproved: true });
    expect(all.isError, all.text).toBe(false);
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("b.txt");
  });

  test("unverified without partialPaths stays blocked", async () => {
    const { h, repo } = await partialRepoHarness(() => undefined);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("unverified");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });

  test("malformed partialPaths is ignored and keeps the block (escape, absolute, empty, non-array)", async () => {
    for (const bad of [["../evil.txt"], ["/abs.txt"], [""], "a.txt", [42]] as unknown[]) {
      const { h, repo } = await partialRepoHarness(() => bad);
      fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
      const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
      const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
      expect(result.isError).toBe(true);
      expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
    }
  });

  test("pending stays blocked even when partialPaths is present", async () => {
    const { h, repo } = await partialRepoHarness(() => ["a.txt"], () => undefined, () => "pending");
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("pending");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });

  test("seal lost before execution aborts before git add", async () => {
    let queries = 0;
    const { h, repo } = await partialRepoHarness(() => {
      queries += 1;
      return queries >= 2 ? ["other.txt"] : ["a.txt"];
    });
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("deixou de ser aprovado");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });

  test("revision changed before execution aborts before git add", async () => {
    let queries = 0;
    const { h, repo } = await partialRepoHarness(
      () => ["a.txt"],
      () => {
        queries += 1;
        return queries >= 2 ? "rev-2" : "rev-1";
      },
    );
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("revisão do Verdict mudou antes da execução");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });
});

describe("maestro_git: durable approved-commit record at push/pr", () => {
  test("push lists the real interval; only maestro_git-approved ones lack the warning; empty interval refuses before executing", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    expect(git(repo, ["remote", "add", "origin", bare]).code).toBe(0);
    expect(git(repo, ["checkout", "-b", "feature-z"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "direct\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "bad\u001b[31m direct subject"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "via maestro\n", "utf8");
    const committed = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "approved work" });
    expect(committed.isError).toBe(false);
    const short = git(repo, ["rev-parse", "--short=8", "HEAD"]).stdout.trim();

    const push = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(push.isError).toBe(false);
    const message = push.text;
    const totalNow = git(bare, ["rev-list", "--count", "refs/heads/feature-z"]).stdout.trim();
    expect(message).toContain(`(${totalNow} commit(s))`);
    expect(message).not.toContain("\u001b");
    const lines = message.split("\n");
    const recordedLine = lines.find((line) => line.startsWith(short)) ?? "";
    expect(recordedLine).toContain("aprovado integral (registro local)");
    expect(recordedLine).not.toContain("externo, sem registro");
    const directLine = lines.find((line) => line.includes("direct subject")) ?? "";
    expect(directLine).toContain("externo, sem registro de aprovação");
    expect(git(bare, ["rev-parse", "--verify", "refs/heads/feature-z"]).code).toBe(0);

    const again = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("nada para publicar");
  });

  test("pr lists the remote-head interval and warns about the unrecorded ones", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    expect(git(repo, ["checkout", "-qb", "feature-pr-list"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "direct\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "direct work"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-pr-list");
    const result = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(result.isError).toBe(false);
    const message = result.text;
    expect(message).toContain("(1 commit(s))");
    expect(message).toContain("externo, sem registro de aprovação");
    expect(message).toContain("direct work");
    expect(message).toContain("Estado do Verdict:");
  });

  test("a commit including unapproved files is recorded as authorized with reservations, without seal", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    const committed = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "mixed", includeUnapproved: true });
    expect(committed.isError).toBe(false);
    const short = git(repo, ["rev-parse", "--short=8", "HEAD"]).stdout.trim();
    expect(git(repo, ["checkout", "-qb", "feature-check"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-check");
    const result = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(result.isError).toBe(false);
    const line = result.text.split("\n").find((entry) => entry.startsWith(short)) ?? "";
    expect(line).toContain("autorizado com ressalvas, sem selo (registro local)");
    expect(line).not.toContain("aprovado integral");
  });
});

describe("maestro_git: durable registry, real interval and technical failure", () => {
  const registryFileOf = (registryDir: string, repo: string): string => {
    const real = fs.realpathSync(repo);
    const folded = process.platform === "win32" ? real.toLowerCase() : real;
    return path.join(registryDir, `${createHash("sha256").update(folded).digest("hex")}.ndjson`);
  };
  async function verifiedOnRepo(repo: string, registryDir: string) {
    const h = await armedHarness({ cwd: repo, registryDir });
    h.setVerdictResponder((payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: repo,
      result: "verified",
      reason: "stub",
      changes: 1,
      authors: [],
      verifier: null,
      reviewer: null,
      independent: true,
      paths: ["a.txt"],
      revision: "rev-restart",
    }));
    return h;
  }
  const lineFor = (message: string, short: string): string =>
    message.split("\n").find((entry) => entry.startsWith(short)) ?? "";

  test("two tabs record without overwriting; a fresh instance (restart) still seals both commits", async () => {
    const repo = makeRepo();
    const registryDir = tempDir("maestro-registry-shared-");
    const tabA = await verifiedOnRepo(repo, registryDir);
    const tabB = await verifiedOnRepo(repo, registryDir);
    fs.appendFileSync(path.join(repo, "a.txt"), "from tab a\n", "utf8");
    const commitA = await tabA.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "tab a work" });
    expect(commitA.isError, commitA.text).toBe(false);
    const hashA = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    fs.appendFileSync(path.join(repo, "a.txt"), "from tab b\n", "utf8");
    const commitB = await tabB.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "tab b work" });
    expect(commitB.isError, commitB.text).toBe(false);
    const hashB = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    const registryText = fs.readFileSync(registryFileOf(registryDir, repo), "utf8");
    expect(registryText).toContain(hashA);
    expect(registryText).toContain(hashB);
    // Real instance restart: both tab instances shut down, a brand-new extension
    // instance on the same registry dir must still read both records.
    await tabA.emit("session_shutdown", {}, tabA.ctx);
    await tabB.emit("session_shutdown", {}, tabB.ctx);
    const restarted = await verifiedOnRepo(repo, registryDir);
    expect(git(repo, ["checkout", "-qb", "feature-restart"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-restart");
    const pr = await restarted.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError, pr.text).toBe(false);
    const message = pr.text;
    expect(lineFor(message, hashA.slice(0, 8))).toContain("aprovado integral (registro local)");
    expect(lineFor(message, hashB.slice(0, 8))).toContain("aprovado integral (registro local)");
    expect(message).toContain("aprovado integral: 2");
  });

  test("record is scoped by canonical root; a line stamped for another root gives no seal", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const committed = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "scoped work" });
    expect(committed.isError).toBe(false);
    const hash = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    const file = registryFileOf(h.registryDir, repo);
    expect(fs.readFileSync(file, "utf8")).toContain(hash);
    const otherRepo = makeRepo();
    const otherFile = registryFileOf(h.registryDir, otherRepo);
    expect(fs.existsSync(otherFile) ? fs.readFileSync(otherFile, "utf8") : "").not.toContain(hash);
    // Re-stamp the line with the other root's key: wrong-root identity must not seal.
    const otherReal = fs.realpathSync(otherRepo);
    const otherKey = createHash("sha256")
      .update(process.platform === "win32" ? otherReal.toLowerCase() : otherReal)
      .digest("hex");
    const tampered = fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.stringify({ ...(JSON.parse(line) as Record<string, unknown>), root: otherKey }))
      .join("\n");
    fs.writeFileSync(file, `${tampered}\n`, "utf8");
    expect(git(repo, ["checkout", "-qb", "feature-check"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-check");
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError, pr.text).toBe(false);
    const message = pr.text;
    expect(lineFor(message, hash.slice(0, 8))).toContain("externo, sem registro de aprovação (registro local corrompido)");
    expect(message).toContain("nenhum commit recebe selo neste intervalo");
  });

  test("garbage in the registry fail-closes: no seal, publication only as external with warning", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    expect((await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" })).isError).toBe(false);
    const hash = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    fs.appendFileSync(registryFileOf(h.registryDir, repo), "this is not json\n", "utf8");
    expect(git(repo, ["checkout", "-qb", "feature-check"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-check");
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError, pr.text).toBe(false);
    const message = pr.text;
    expect(lineFor(message, hash.slice(0, 8))).toContain("corrompido");
    expect(lineFor(message, hash.slice(0, 8))).not.toContain("aprovado integral");
  });

  test("absent registry gives no seal: a direct commit is external", async () => {
    const { h, repo } = await gitHarnessLocal();
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    expect(git(repo, ["remote", "add", "origin", bare]).code).toBe(0);
    expect(fs.existsSync(registryFileOf(h.registryDir, repo))).toBe(false);
    expect(git(repo, ["checkout", "-qb", "feature-absent"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "direct\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "direct only"]).code).toBe(0);
    const push = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(push.isError, push.text).toBe(false);
    expect(push.text).toContain("externo sem registro:");
  });

  async function gitHarnessLocal() {
    const repo = makeRepo();
    const h = await armedHarness({ cwd: repo });
    return { h, repo };
  }

  test("authentic technicalFailure blocks commit/push/pr before and at revalidation; absence does not", async () => {
    const repo = makeRepo();
    const flag = { tf: true };
    let late = false;
    let lateQueries = 0;
    const h = await armedHarness({ cwd: repo });
    h.setVerdictResponder((payload) => {
      const tf = flag.tf || (late && ++lateQueries >= 2);
      return {
        version: 1,
        sessionId: payload.sessionId,
        mode: "on",
        root: repo,
        result: tf ? "failed" : "off",
        reason: "stub",
        changes: 1,
        authors: [],
        verifier: null,
        reviewer: null,
        independent: false,
        paths: [],
        revision: "rev-tf",
        ...(tf ? { technicalFailure: true } : {}),
      };
    });
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const commit = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "blocked" });
    expect(commit.isError).toBe(true);
    expect(commit.text).toContain("FAIL técnico");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);

    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    expect(git(repo, ["remote", "add", "origin", bare]).code).toBe(0);
    expect(git(repo, ["checkout", "-qb", "feature-tf"]).code).toBe(0);
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "direct"]).code).toBe(0);
    const push = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(push.isError).toBe(true);
    expect(push.text).toContain("FAIL técnico");
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(true);
    expect(pr.text).toContain("FAIL técnico");
    expect(h.execCalls.some((call) => call.command === "gh")).toBe(false);
    expect(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/feature-tf"]).code).not.toBe(0);

    // The FAIL appears only at the fresh revalidation right before executing: still blocks.
    flag.tf = false;
    late = true;
    const latePush = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(latePush.isError).toBe(true);
    expect(latePush.text).toContain("blocked before execution");
    expect(latePush.text).toContain("FAIL técnico");
    expect(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/feature-tf"]).code).not.toBe(0);

    // Absence of technicalFailure is not FAIL: the same push now goes through as external.
    late = false;
    const okPush = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(okPush.isError, okPush.text).toBe(false);
    expect(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/feature-tf"]).code).toBe(0);
  });

  test("push refuses before executing when the destination tip is not an ancestor of HEAD", async () => {
    const { h, repo } = await gitHarnessLocal();
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    expect(git(repo, ["remote", "add", "origin", bare]).code).toBe(0);
    expect(git(repo, ["checkout", "-qb", "feature-div"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "published\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "published"]).code).toBe(0);
    expect(git(repo, ["push", "origin", "feature-div"]).code).toBe(0);
    const publishedTip = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    const root = git(repo, ["rev-list", "--max-parents=0", "HEAD"]).stdout.trim();
    expect(git(repo, ["reset", "--hard", "-q", root]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "divergent\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "divergent"]).code).toBe(0);
    const push = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(push.isError).toBe(true);
    expect(push.text).toContain("não é ancestral");
    expect(git(bare, ["rev-parse", "refs/heads/feature-div"]).stdout.trim()).toBe(publishedTip);
  });

  test("HEAD moving or branch switching before execution aborts push; nothing is published", async () => {
    const { h, repo } = await gitHarnessLocal();
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    expect(git(repo, ["remote", "add", "origin", bare]).code).toBe(0);
    expect(git(repo, ["checkout", "-qb", "feature-move"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "first\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "first"]).code).toBe(0);
    // Real harness event: the fresh verdict:query (2nd query of the attempt) fires
    // immediately before the push fingerprint is re-resolved.
    let queries = 0;
    let armed = false;
    let mode: "sneak" | "switch" = "sneak";
    h.setVerdictResponder(() => {
      queries += 1;
      if (armed && queries === 2) {
        armed = false;
        if (mode === "sneak") {
          fs.appendFileSync(path.join(repo, "a.txt"), "sneaked\n", "utf8");
          expect(git(repo, ["add", "a.txt"]).code).toBe(0);
          expect(git(repo, ["commit", "-m", "sneaked"]).code).toBe(0);
        } else {
          expect(git(repo, ["checkout", "-qb", "feature-other"]).code).toBe(0);
        }
      }
      return null;
    });
    queries = 0;
    armed = true;
    const moved = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(moved.isError).toBe(true);
    expect(moved.text).toContain("mudou antes da execução");
    expect(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/feature-move"]).code).not.toBe(0);

    mode = "switch";
    queries = 0;
    armed = true;
    const switched = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(switched.isError).toBe(true);
    expect(switched.text).toContain("mudou antes da execução");
    expect(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/feature-move"]).code).not.toBe(0);
    expect(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/feature-other"]).code).not.toBe(0);
  });

  test("push of a brand-new remote branch excludes history already on that remote's heads", async () => {
    const { h, repo } = await gitHarnessLocal();
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    expect(git(repo, ["remote", "add", "origin", bare]).code).toBe(0);
    const root = git(repo, ["rev-list", "--max-parents=0", "HEAD"]).stdout.trim();
    expect(git(repo, ["push", "origin", `${root}:refs/heads/main`]).code).toBe(0);
    expect(git(repo, ["checkout", "-qb", "feature-new"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "only new\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "only new work"]).code).toBe(0);
    const push = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(push.isError, push.text).toBe(false);
    const message = push.text;
    expect(message).toContain("(1 commit(s))");
    expect(message).toContain("branch nova no remoto");
    expect(lineFor(message, root.slice(0, 8))).toBe("");
    expect(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/feature-new"]).code).toBe(0);
  });

  test("pr uses the fresh remote head: local-ahead commits are excluded and named; unpublished branch refuses", async () => {
    const { h, repo } = await gitHarnessLocal();
    expect(git(repo, ["checkout", "-qb", "feature-stale"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "published\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "published one"]).code).toBe(0);
    pushHeadAsPrFixture(repo, "feature-stale");
    fs.appendFileSync(path.join(repo, "a.txt"), "local only\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "local only work"]).code).toBe(0);
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError, pr.text).toBe(false);
    const message = pr.text;
    expect(message).toContain("(1 commit(s))");
    expect(message).toContain("published one");
    expect(message).not.toContain("local only work");
    expect(message).toContain("difere do HEAD local");
    const ghCalls = h.execCalls.filter((call) => call.command === "gh").length;
    expect(ghCalls).toBe(1);

    expect(git(repo, ["checkout", "-qb", "feature-unpublished"]).code).toBe(0);
    const refused = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("não está publicada");
    expect(h.execCalls.filter((call) => call.command === "gh").length).toBe(ghCalls);
  });

  test("push refuses multiple or divergent fetch/push URLs and never exposes the destination URL", async () => {
    const { h, repo } = await gitHarnessLocal();
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    canonicalOrigin(repo, bare);
    expect(git(repo, ["checkout", "-qb", "feature-urls"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "work\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "work"]).code).toBe(0);
    // Divergent pushurl.
    expect(git(repo, ["remote", "set-url", "--push", "origin", "https://github.com/other/repo.git"]).code).toBe(0);
    const divergent = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(divergent.isError).toBe(true);
    expect(divergent.text).toContain("diferem");
    expect(divergent.text).not.toContain("github.com");
    // Multiple push URLs.
    expect(git(repo, ["remote", "set-url", "--push", "origin", "https://github.com/bsk-iT/maestro-fixture.git"]).code).toBe(0);
    expect(git(repo, ["remote", "set-url", "--push", "--add", "origin", "https://github.com/other/repo.git"]).code).toBe(0);
    const multiple = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(multiple.isError).toBe(true);
    expect(multiple.text).toContain("único");
    expect(multiple.text).not.toContain("github.com");
    expect(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/feature-urls"]).code).not.toBe(0);
  });

  test("destination URL swapped before execution aborts push even with the same tip; push pins the resolved hash and sends no tags", async () => {
    const { h, repo } = await gitHarnessLocal();
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    canonicalOrigin(repo, bare);
    expect(git(repo, ["checkout", "-qb", "feature-pin"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "work\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "work"]).code).toBe(0);
    const headHash = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    // Annotated tag + followTags on: only an explicit --no-follow-tags keeps it home
    // (--no-tags alone still follows annotated tags pointing into the pushed history).
    expect(git(repo, ["config", "push.followTags", "true"]).code).toBe(0);
    expect(git(repo, ["tag", "-a", "-m", "annotated release", "v-pin"]).code).toBe(0);
    const tagObject = git(repo, ["rev-parse", "v-pin"]).stdout.trim();
    const bareFwd = bare.replace(/\\/g, "/");
    // Real harness event: swap the destination during the fresh verdict:query,
    // immediately before the push fingerprint is re-resolved.
    let queries = 0;
    h.setVerdictResponder(() => {
      queries += 1;
      if (queries === 2) {
        expect(git(repo, ["config", `url.${bareFwd}.insteadOf`, "https://github.com/swapped/repo.git"]).code).toBe(0);
        expect(git(repo, ["remote", "set-url", "origin", "https://github.com/swapped/repo.git"]).code).toBe(0);
      }
      return null;
    });
    const swapped = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(swapped.isError).toBe(true);
    expect(swapped.text).toContain("mudou antes da execução");
    expect(swapped.text).not.toContain("github.com");
    expect(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/feature-pin"]).code).not.toBe(0);

    // Restore the resolved destination: push must pin the hash and send no tags.
    expect(git(repo, ["config", `url.${bareFwd}.insteadOf`, "https://github.com/bsk-iT/maestro-fixture.git"]).code).toBe(0);
    expect(git(repo, ["remote", "set-url", "origin", "https://github.com/bsk-iT/maestro-fixture.git"]).code).toBe(0);
    const push = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(push.isError, push.text).toBe(false);
    const pushCall = h.execCalls.find((call) => call.command === "git" && call.args.includes("push"));
    expect(pushCall?.args).toContain("--no-tags");
    expect(pushCall?.args).toContain("--no-follow-tags");
    expect(pushCall?.args).toContain("--no-recurse-submodules");
    expect(pushCall?.args).toContain(`${headHash}:refs/heads/feature-pin`);
    expect(git(bare, ["rev-parse", "refs/heads/feature-pin"]).stdout.trim()).toBe(headHash);
    expect(git(bare, ["tag", "-l"]).stdout.trim()).toBe("");
    expect(git(bare, ["cat-file", "-t", tagObject]).code).not.toBe(0);
    expect(git(repo, ["rev-parse", "--abbrev-ref", "@{upstream}"]).stdout.trim()).toBe("origin/feature-pin");
  });

  test("brand-new branch with a non-local remote tip: conservative interval, disclosed, nothing missing fed to rev-list", async () => {
    const { h, repo } = await gitHarnessLocal();
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    const other = makeRepo();
    fs.appendFileSync(path.join(other, "a.txt"), "other\n", "utf8");
    expect(git(other, ["add", "a.txt"]).code).toBe(0);
    expect(git(other, ["commit", "-m", "other work"]).code).toBe(0);
    expect(git(other, ["remote", "add", "origin", bare]).code).toBe(0);
    expect(git(other, ["push", "origin", "HEAD:refs/heads/other"]).code).toBe(0);
    canonicalOrigin(repo, bare);
    expect(git(repo, ["checkout", "-qb", "feature-new2"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "new work\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "new work"]).code).toBe(0);
    const push = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(push.isError, push.text).toBe(false);
    const message = push.text;
    expect(message).toContain("Limite conservador");
    expect(message).toContain("não estão no objeto local");
    expect(git(bare, ["rev-parse", "--verify", "-q", "refs/heads/feature-new2"]).code).toBe(0);
  });

  test("existing destination tip not present locally: fetch instruction, no question, no URL exposed", async () => {
    const { h, repo } = await gitHarnessLocal();
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    const other = makeRepo();
    fs.appendFileSync(path.join(other, "a.txt"), "other\n", "utf8");
    expect(git(other, ["add", "a.txt"]).code).toBe(0);
    expect(git(other, ["commit", "-m", "other work"]).code).toBe(0);
    expect(git(other, ["remote", "add", "origin", bare]).code).toBe(0);
    expect(git(other, ["push", "origin", "HEAD:refs/heads/feature-remote"]).code).toBe(0);
    canonicalOrigin(repo, bare);
    expect(git(repo, ["checkout", "-qb", "feature-remote"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "local work\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "local work"]).code).toBe(0);
    const push = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(push.isError).toBe(true);
    expect(push.text).toContain("não está no objeto local");
    expect(push.text).toContain("git fetch origin");
    expect(push.text).not.toContain("github.com");
  });

  test("pr with a non-local base tip: fetch instruction before any gh call", async () => {
    const { h, repo } = await gitHarnessLocal();
    const bare = tempDir("maestro-bare-");
    expect(git(bare, ["init", "--bare"]).code).toBe(0);
    canonicalOrigin(repo, bare);
    expect(git(repo, ["checkout", "-qb", "feature-base-missing"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "pr work\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "pr work"]).code).toBe(0);
    expect(git(repo, ["push", "origin", "HEAD:refs/heads/feature-base-missing"]).code).toBe(0);
    expect(git(repo, ["branch", "--set-upstream-to=origin/feature-base-missing", "feature-base-missing"]).code).toBe(0);
    const other = makeRepo();
    fs.appendFileSync(path.join(other, "a.txt"), "other base\n", "utf8");
    expect(git(other, ["add", "a.txt"]).code).toBe(0);
    expect(git(other, ["commit", "-m", "other base"]).code).toBe(0);
    expect(git(other, ["remote", "add", "origin", bare]).code).toBe(0);
    expect(git(other, ["push", "origin", "HEAD:refs/heads/main"]).code).toBe(0);
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(true);
    expect(pr.text).toContain("não está no objeto local");
    expect(pr.text).toContain("git fetch origin");
    expect(pr.text).not.toContain("github.com");
    expect(h.execCalls.some((call) => call.command === "gh")).toBe(false);
  });

  test("technicalFailure on a verified sub-root still blocks (checked after relation, before the sub-root seal)", async () => {
    const repo = makeRepo();
    const sub = path.join(repo, "sub");
    fs.mkdirSync(sub, { recursive: true });
    const h = await armedHarness({ cwd: repo });
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: repo,
      pinned: false,
      roots: [
        { root: repo, state: "active" },
        { root: sub, state: "active" },
      ],
    }));
    h.setVerdictResponder((payload) => {
      const root = typeof payload.root === "string" ? payload.root : "";
      if (fwd(root).toLowerCase() === fwd(sub).toLowerCase()) {
        return { version: 1, sessionId: payload.sessionId, mode: "on", root: sub, result: "verified", reason: "stub", changes: 1, authors: [], verifier: null, reviewer: null, independent: false, paths: ["b.txt"], revision: "rev-sub", technicalFailure: true };
      }
      return { version: 1, sessionId: payload.sessionId, mode: "on", root: repo, result: "verified", reason: "stub", changes: 1, authors: [], verifier: null, reviewer: null, independent: false, paths: ["a.txt"], revision: "rev-root" };
    });
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const commit = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "blocked" });
    expect(commit.isError).toBe(true);
    expect(commit.text).toContain("FAIL técnico");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });
});

describe("subagent git barrier", () => {
  async function subHarness() {
    const h = await armedHarness({ cwd: nonTempDir() });
    const ctx = h.makeCtx({ agentKind: "sub", cwd: h.cwd, parentId: "session-a" });
    return { h, ctx };
  }

  test("write subcommands at command position are blocked while the parent is armed", async () => {
    const { h, ctx } = await subHarness();
    const nt = fwd(nonTempDir());
    const blocked = [
      "git commit -m x",
      "git push origin main",
      "git merge feature",
      "git rebase main",
      "git reset --hard HEAD",
      "git revert HEAD",
      "git cherry-pick abc123",
      "git am fix.patch",
      "git pull",
      "git checkout -b topic",
      "git switch topic",
      "git restore .",
      "git stash",
      "git stash push -m x",
      "git clean -fd",
      "git tag v1.0",
      "git tag -d v1.0",
      "git branch new-feature",
      "git branch -D old-feature",
      "git update-ref refs/heads/x HEAD",
      "git worktree add ../wt",
      `git -C ${nt} commit -m x`,
      "git.exe reset --hard",
      "FOO=1 git commit -m x",
      "env FOO=1 git push",
      "true && git commit -m x",
      "echo done; git merge x",
      "echo done | git commit -m x",
      "git -c core.pager=cat commit -m x",
      `git --no-pager -C ${nt} push`,
      `git --git-dir=${nt}/.git commit -m x`,
      "gh pr create --title x --body y",
      "gh pr merge 3",
      "gh release create v1",
      "echo hi\ngit rebase main",
    ];
    for (const command of blocked) {
      const result = await h.toolCall("bash", { command }, { ctx });
      expect(result.blocked, command).toBe(true);
      expect(result.reason, command).toContain("maestro_git");
      expect(result.reason, command).toContain("Do not work around");
    }
  });

  test("reads, staging and mere mentions of git stay free", async () => {
    const { h, ctx } = await subHarness();
    const free = [
      "git status --short",
      "git diff HEAD",
      "git log --oneline -5",
      "git log --grep=commit",
      'git log --grep="git commit"',
      "git show HEAD",
      "git blame src/a.ts",
      "git rev-parse HEAD",
      "git ls-files",
      "git fetch origin",
      "git stash list",
      "git branch",
      "git branch --show-current",
      "git tag -l",
      "git tag --list",
      "git worktree list",
      "git remote -v",
      "git config --get user.name",
      "git add a.txt",
      'echo "git commit"',
      "echo git commit",
      "cat <<EOF\ngit commit -m x\nEOF",
    ];
    for (const command of free) {
      const result = await h.toolCall("bash", { command }, { ctx });
      expect(result.blocked, command).toBe(false);
    }
  });

  test("the verifier pattern (git diff) stays free", async () => {
    const { h, ctx } = await subHarness();
    expect((await h.toolCall("bash", { command: "git diff --stat HEAD" }, { ctx })).blocked).toBe(false);
    expect((await h.toolCall("bash", { command: "git diff HEAD -- src/a.ts" }, { ctx })).blocked).toBe(false);
  });

  test("only git -C with one absolute temp path exempts; temp cwd alone never does", async () => {
    const { h, ctx } = await subHarness();
    const tmpRepo = makeRepo();
    const inTempCtx = h.makeCtx({ agentKind: "sub", cwd: tmpRepo, parentId: "session-a" });
    expect((await h.toolCall("bash", { command: "git commit -m x" }, { ctx: inTempCtx })).blocked).toBe(true);
    expect((await h.toolCall("bash", { command: `git -C ${fwd(tmpRepo)} commit -m x` }, { ctx })).blocked).toBe(false);
    expect((await h.toolCall("bash", { command: "git commit -m x", cwd: tmpRepo }, { ctx })).blocked).toBe(true);
    expect((await h.toolCall("bash", { command: "git push" }, { ctx: inTempCtx })).blocked).toBe(true);
    const result = await h.toolCall("bash", { command: "git commit -m x" }, { ctx: inTempCtx });
    expect(result.reason).toContain("git -C <absolute-temp-path>");
  });

  test("eval: obvious writes are blocked, plain mentions are not", async () => {
    const { h, ctx } = await subHarness();
    const blocked = [
      "const d = await commit.draft()",
      'await sh("git commit -m x")',
      "await sh`git push`",
      'subprocess.run(["git", "commit", "-m", "x"])',
      'subprocess.run("git push origin main", shell=True)',
      'os.system("git reset --hard")',
    ];
    for (const code of blocked) {
      const result = await h.toolCall("eval", { language: "js", code }, { ctx });
      expect(result.blocked, code).toBe(true);
    }
    const free = ['print("git commit")', 'const s = "git commit";', "await sh('git status')"];
    for (const code of free) {
      const result = await h.toolCall("eval", { language: "js", code }, { ctx });
      expect(result.blocked, code).toBe(false);
    }
  });

  test("parent with Maestro off leaves the subagent free", async () => {
    const h = harness({ cwd: nonTempDir() });
    maestroExtension(h.pi);
    await h.start();
    const ctx = h.makeCtx({ agentKind: "sub", cwd: h.cwd, parentId: "session-a" });
    expect((await h.toolCall("bash", { command: "git commit -m x" }, { ctx })).blocked).toBe(false);
    await h.arm("on");
    expect((await h.toolCall("bash", { command: "git commit -m x" }, { ctx })).blocked).toBe(true);
    await h.command("maestro", "off");
    expect((await h.toolCall("bash", { command: "git commit -m x" }, { ctx })).blocked).toBe(false);
  });

  test("two mains on one bus: each subagent follows only its own parent", async () => {
    const bus = new Map<string, Set<(data: unknown) => void>>();
    const a = await armedHarness({ bus, cwd: nonTempDir() });
    const b = harness({ bus, sessionId: "session-b", cwd: nonTempDir() });
    maestroExtension(b.pi);
    await b.start();
    const subA = a.makeCtx({ agentKind: "sub", cwd: a.cwd, parentId: "session-a" });
    const subB = b.makeCtx({ agentKind: "sub", cwd: b.cwd, parentId: "session-b" });
    const orphan = a.makeCtx({ agentKind: "sub", cwd: a.cwd, parentId: "session-c" });
    expect((await a.toolCall("bash", { command: "git commit -m x" }, { ctx: subA })).blocked).toBe(true);
    expect((await b.toolCall("bash", { command: "git commit -m x" }, { ctx: subB })).blocked).toBe(false);
    expect((await a.toolCall("bash", { command: "git commit -m x" }, { ctx: orphan })).blocked).toBe(false);
  });

  test("nested shells: -c scripts are scanned with the same recogniser", async () => {
    const { h, ctx } = await subHarness();
    const blocked = [
      'bash -c "git commit -m x"',
      "sh -c 'git push'",
      'zsh -lc "git reset --hard"',
      "/bin/bash -c 'git merge x'",
      "bash.exe -c 'git commit -m x'",
      'powershell -Command "git commit -m x"',
      'pwsh -c "git push"',
      'cmd /c "git commit -m x"',
      'eval "git commit -m x"',
      'bash -c "bash -c \'git rebase main\'"',
      'bash -c "git status && git push"',
      "if git push; then echo ok; fi",
      "if true; then git push; fi",
      "while git push; do echo x; done",
      "until git push; do echo x; done",
      "if false; then true; elif git push; then true; fi",
      "! git push",
      "{ git push; }",
      "(git push)",
      'echo "$(git push)"',
      "echo `git push`",
      "echo <(git push)",
    ];
    for (const command of blocked) {
      const result = await h.toolCall("bash", { command }, { ctx });
      expect(result.blocked, command).toBe(true);
    }
    expect(
      (await h.toolCall("bash", { command: `bash -c "cd ${fwd(makeRepo())} && git commit -m x"` }, { ctx })).blocked,
    ).toBe(true);
    const free2 = ["echo '$(git push)'", "if git status; then echo ok; fi", 'echo "$(git status)"'];
    for (const command of free2) {
      expect((await h.toolCall("bash", { command }, { ctx })).blocked, command).toBe(false);
    }
    const free = [
      'bash -c "git status"',
      'bash -c "echo git commit"',
      "bash script.sh commit",
      'pwsh -Command "git diff HEAD"',
      'cmd /c "git log --oneline"',
      "bash -c 'echo \"$HOME\"'",
      'bash -c "$CMD"',
    ];
    for (const command of free) {
      const result = await h.toolCall("bash", { command }, { ctx });
      expect(result.blocked, command).toBe(false);
    }
  });

  test("branch/tag/config/reflog/symbolic-ref classification table", async () => {
    const { h, ctx } = await subHarness();
    const free = [
      "git branch",
      "git branch -l topic",
      "git branch --list topic",
      "git branch -l 'feat*'",
      "git branch --show-current",
      "git branch --contains HEAD",
      "git branch --merged HEAD topic",
      "git tag -l v1",
      "git tag --list v1",
      "git tag --contains HEAD v1",
      "git tag --merged HEAD v1",
      "git tag -v v1",
      "git config get user.name",
      "git config list",
      "git config --get user.name",
      "git config --get-all user.name",
      "git config --list",
      "git config -l",
      "git config user.name",
      "git reflog",
      "git reflog show main",
      "git reflog exists HEAD@{1}",
      "git reflog HEAD",
      "git reflog -n 5",
      "git reflog list",
      "git branch --sort refname",
      "git branch --format '%(refname:short)'",
      "git branch --contains HEAD",
      "git branch --contains HEAD topic",
      "git branch --points-at HEAD",
      "git branch --merged main topic",
      "git tag --sort refname",
      "git tag --format '%(refname)'",
      "git tag --contains HEAD v1",
      "git tag --points-at HEAD",
      "git tag --sort=refname -l v1",
      "git symbolic-ref HEAD",
      "git symbolic-ref --short HEAD",
      "git stash list",
      "git worktree list",
      "git remote -v",
      "git remote show origin",
      "git notes list",
      "git submodule status",
    ];
    for (const command of free) {
      expect((await h.toolCall("bash", { command }, { ctx })).blocked, command).toBe(false);
    }
    const blocked = [
      "git branch topic",
      "git branch -v topic",
      "git branch --sort=refname topic",
      "git branch --format='%(refname)' topic",
      "git branch -a topic",
      "git branch -r topic",
      "git branch -d topic",
      "git branch -D topic",
      "git branch -m old new",
      "git branch -c old new",
      "git branch --set-upstream-to=origin/main topic",
      "git tag v1",
      "git tag -a v1",
      "git tag -d v1",
      "git tag -f v1 HEAD",
      "git config set user.name x",
      "git config unset user.name",
      "git config user.name x",
      "git config --unset user.name",
      "git config --add user.name x",
      "git config --edit",
      "git config rename-section a b",
      "git config remove-section a",
      "git reflog expire --expire=now",
      "git reflog delete HEAD@{1}",
      "git reflog drop HEAD@{1}",
      "git reflog write",
      "git branch --sort refname topic",
      "git branch --format '%(refname)' topic",
      "git branch --column 2 topic",
      "git tag --sort refname v9",
      "git tag --format '%(refname)' v9",
      "git symbolic-ref HEAD refs/heads/x",
      "git symbolic-ref -d HEAD",
      "git stash push -m x",
      "git worktree add ../wt",
      "git remote add r /tmp/x",
      "git notes add -m x",
      "git submodule update",
    ];
    for (const command of blocked) {
      expect((await h.toolCall("bash", { command }, { ctx })).blocked, command).toBe(true);
    }
  });

  test("temp exemption is narrow: only call cwd, literal cd or literal -C count", async () => {
    const { h, ctx } = await subHarness();
    const tmpRepo = makeRepo();
    const tmpF = fwd(tmpRepo);
    const nt = fwd(nonTempDir());
    const inTempCtx = h.makeCtx({ agentKind: "sub", cwd: tmpRepo, parentId: "session-a" });
    const blocked: { command: string; ctx: unknown }[] = [
      // cwd inside temp must not exempt a commit aimed outside temp.
      { command: `git -C ${nt} commit -m x`, ctx: inTempCtx },
      { command: `cd ${nt} && git commit -m x`, ctx: inTempCtx },
      // Repo-redirecting flags cancel the exemption for the whole line, any combination.
      { command: `git --git-dir=${nt}/.git --work-tree=${tmpF} commit -m x`, ctx: inTempCtx },
      { command: `git -C ${nt} --work-tree=${tmpF} commit -m x`, ctx },
      { command: `git --git-dir=.git -C ${nt} commit -m x`, ctx },
      { command: `git --git-dir=${tmpF}/.git commit -m x`, ctx },
      { command: `git --work-tree=${tmpF} commit -m x`, ctx },
      { command: `git --namespace=ns commit -m x`, ctx: inTempCtx },
      { command: `git commit -m x; GIT_DIR=${tmpF}/.git true`, ctx: inTempCtx },
      // GIT_* assignments anywhere (prefix, export, env, before nested shell) cancel.
      { command: `GIT_DIR=${tmpF}/.git git commit -m x`, ctx },
      { command: `GIT_WORK_TREE=${tmpF} git commit -m x`, ctx },
      { command: `GIT_INDEX_FILE=${tmpF}/idx git commit -m x`, ctx: inTempCtx },
      { command: `export GIT_DIR=${tmpF}/.git; git commit -m x`, ctx: inTempCtx },
      { command: `env GIT_OBJECT_DIRECTORY=${tmpF}/obj git commit -m x`, ctx },
      { command: `GIT_DIR=${tmpF}/.git bash -c "git commit -m x"`, ctx: inTempCtx },
      // Undeterminable destination blocks even from a temp cwd.
      { command: "git -C $DIR commit -m x", ctx: inTempCtx },
      { command: "cd $DIR && git commit -m x", ctx: inTempCtx },
    ];
    for (const entry of blocked) {
      const result = await h.toolCall("bash", { command: entry.command }, { ctx: entry.ctx });
      expect(result.blocked, entry.command).toBe(true);
    }
    // Exempt: only one absolute -C into temp. Temp cwd (ctx or input) never exempts.
    expect((await h.toolCall("bash", { command: "git commit -m x" }, { ctx: inTempCtx })).blocked).toBe(true);
    expect((await h.toolCall("bash", { command: `git -C ${tmpF} commit -m x` }, { ctx })).blocked).toBe(false);
    expect((await h.toolCall("bash", { command: `bash -c "git -C ${tmpF} commit -m x"` }, { ctx })).blocked).toBe(false);
    // cd/env-chdir/repeated-or-relative -C never exempt (no directory tracking).
    const stillBlocked: { command: string; ctx: unknown }[] = [
      { command: `cd ${tmpF} && git commit -m x`, ctx },
      { command: `(cd ${tmpF} && git status) && git commit -m x`, ctx },
      { command: `cd ${tmpF} || git commit -m x`, ctx },
      { command: `env -C ${tmpF} git commit -m x`, ctx },
      { command: `env --chdir=${nt} git commit -m x`, ctx: inTempCtx },
      { command: `git -C ${fwd(path.dirname(tmpRepo))} -C ${path.basename(tmpRepo)} commit -m x`, ctx },
      { command: `git -C ${path.basename(tmpRepo)} commit -m x`, ctx: inTempCtx },
      { command: `pushd ${tmpF}; git commit -m x`, ctx },
      { command: `Set-Location ${tmpF}; git commit -m x`, ctx },
    ];
    for (const entry of stillBlocked) {
      const result = await h.toolCall("bash", { command: entry.command }, { ctx: entry.ctx });
      expect(result.blocked, entry.command).toBe(true);
    }
  });

  test("subagent of subagent is barred by the live chain walk", async () => {
    const bus = new Map<string, Set<(data: unknown) => void>>();
    const mainH = harness({ bus, cwd: nonTempDir() });
    maestroExtension(mainH.pi);
    await mainH.start();
    await mainH.arm("on");

    const sub1 = harness({ bus, sessionId: "sub1", cwd: nonTempDir() });
    maestroExtension(sub1.pi);
    const sub1Ctx = sub1.makeCtx({ agentKind: "sub", sessionId: "sub1", cwd: sub1.cwd, parentId: "session-a" });
    await sub1.start(sub1Ctx);

    const sub2 = harness({ bus, sessionId: "sub2", cwd: nonTempDir() });
    maestroExtension(sub2.pi);
    const sub2Ctx = sub2.makeCtx({ agentKind: "sub", sessionId: "sub2", cwd: sub2.cwd, parentId: "sub1" });
    await sub2.start(sub2Ctx);

    const sub3 = harness({ bus, sessionId: "sub3", cwd: nonTempDir() });
    maestroExtension(sub3.pi);
    await sub3.start(sub3.makeCtx({ agentKind: "sub", sessionId: "sub3", cwd: sub3.cwd, parentId: "sub2" }));

    expect((await sub1.toolCall("bash", { command: "git commit -m x" }, { ctx: sub1Ctx })).blocked).toBe(true);
    expect((await sub2.toolCall("bash", { command: "git commit -m x" }, { ctx: sub2Ctx })).blocked).toBe(true);
    const sub3Ctx = sub3.makeCtx({ agentKind: "sub", sessionId: "sub3", cwd: sub3.cwd, parentId: "sub2" });
    expect((await sub3.toolCall("bash", { command: "git push" }, { ctx: sub3Ctx })).blocked).toBe(true);
    const orphanCtx = sub2.makeCtx({ agentKind: "sub", sessionId: "sub2", cwd: sub2.cwd, parentId: "nobody" });
    expect((await sub2.toolCall("bash", { command: "git commit -m x" }, { ctx: orphanCtx })).blocked).toBe(false);
    expect((await sub2.toolCall("bash", { command: "git diff HEAD" }, { ctx: sub2Ctx })).blocked).toBe(false);
  });

  test("live walk learns a parent armed after the subagent started", async () => {
    const bus = new Map<string, Set<(data: unknown) => void>>();
    const mainH = harness({ bus, cwd: nonTempDir() });
    maestroExtension(mainH.pi);
    await mainH.start();

    const sub1 = harness({ bus, sessionId: "sub1", cwd: nonTempDir() });
    maestroExtension(sub1.pi);
    await sub1.start(sub1.makeCtx({ agentKind: "sub", sessionId: "sub1", cwd: sub1.cwd, parentId: "session-a" }));

    await mainH.arm("on");

    const sub2 = harness({ bus, sessionId: "sub2", cwd: nonTempDir() });
    maestroExtension(sub2.pi);
    const sub2Ctx = sub2.makeCtx({ agentKind: "sub", sessionId: "sub2", cwd: sub2.cwd, parentId: "sub1" });
    await sub2.start(sub2Ctx);
    expect((await sub2.toolCall("bash", { command: "git commit -m x" }, { ctx: sub2Ctx })).blocked).toBe(true);
  });

  async function liveChain(mode: "on" | "once" | "off") {
    const bus = new Map<string, Set<(data: unknown) => void>>();
    const mainH = harness({ bus, cwd: nonTempDir() });
    maestroExtension(mainH.pi);
    await mainH.start();
    if (mode !== "off") await mainH.arm(mode);
    const mkSub = async (id: string, parentId: string) => {
      const h = harness({ bus, sessionId: id, cwd: nonTempDir() });
      maestroExtension(h.pi);
      const startCtx = h.makeCtx({ agentKind: "sub", sessionId: id, cwd: h.cwd, parentId });
      await h.start(startCtx);
      return { h, ctx: h.makeCtx({ agentKind: "sub", sessionId: id, cwd: h.cwd, parentId }) };
    };
    const sub1 = await mkSub("sub1", "session-a");
    const sub2 = await mkSub("sub2", "sub1");
    return { mainH, sub1, sub2 };
  }

  test("live walk: /maestro off releases the grandchild", async () => {
    const { mainH, sub2 } = await liveChain("on");
    expect((await sub2.h.toolCall("bash", { command: "git commit -m x" }, { ctx: sub2.ctx })).blocked).toBe(true);
    await mainH.command("maestro", "off");
    expect((await sub2.h.toolCall("bash", { command: "git commit -m x" }, { ctx: sub2.ctx })).blocked).toBe(false);
  });

  test("live walk: once expired releases the grandchild", async () => {
    const { mainH, sub2 } = await liveChain("once");
    expect((await sub2.h.toolCall("bash", { command: "git commit -m x" }, { ctx: sub2.ctx })).blocked).toBe(true);
    const call = await mainH.toolCall("task", { agent: "task", task: "work" });
    await mainH.toolResult("task", call.id);
    await mainH.stop();
    expect((await sub2.h.toolCall("bash", { command: "git commit -m x" }, { ctx: sub2.ctx })).blocked).toBe(false);
  });

  test("live walk: session switch releases the grandchild", async () => {
    const { mainH, sub2 } = await liveChain("on");
    expect((await sub2.h.toolCall("bash", { command: "git commit -m x" }, { ctx: sub2.ctx })).blocked).toBe(true);
    mainH.entries.length = 0;
    mainH.setSessionId("session-z");
    await mainH.emit("session_switch", {}, mainH.ctx);
    expect((await sub2.h.toolCall("bash", { command: "git commit -m x" }, { ctx: sub2.ctx })).blocked).toBe(false);
  });

  test("live walk: restart (shutdown + fresh off principal) releases the grandchild", async () => {
    const { mainH, sub2 } = await liveChain("on");
    expect((await sub2.h.toolCall("bash", { command: "git commit -m x" }, { ctx: sub2.ctx })).blocked).toBe(true);
    await mainH.emit("session_shutdown", {}, mainH.ctx);
    const fresh = harness({ cwd: nonTempDir() });
    maestroExtension(fresh.pi);
    await fresh.start();
    expect((await sub2.h.toolCall("bash", { command: "git commit -m x" }, { ctx: sub2.ctx })).blocked).toBe(false);
  });

  test("live walk: late activation blocks the grandchild", async () => {
    const { mainH, sub2 } = await liveChain("off");
    expect((await sub2.h.toolCall("bash", { command: "git commit -m x" }, { ctx: sub2.ctx })).blocked).toBe(false);
    await mainH.arm("on");
    expect((await sub2.h.toolCall("bash", { command: "git commit -m x" }, { ctx: sub2.ctx })).blocked).toBe(true);
  });

  test("live walk: second principal with same agent id off does not release the first", async () => {
    const bus = new Map<string, Set<(data: unknown) => void>>();
    const a = await armedHarness({ bus, sessionId: "same-main", cwd: nonTempDir() });
    const b = harness({ bus, sessionId: "same-main", cwd: nonTempDir() });
    maestroExtension(b.pi);
    await b.start();
    const sub = a.makeCtx({ agentKind: "sub", cwd: a.cwd, parentId: "same-main" });
    expect((await a.toolCall("bash", { command: "git commit -m x" }, { ctx: sub })).blocked).toBe(true);
    await b.emit("session_shutdown", {}, b.ctx);
    expect((await a.toolCall("bash", { command: "git commit -m x" }, { ctx: sub })).blocked).toBe(true);
    await a.command("maestro", "off");
    expect((await a.toolCall("bash", { command: "git commit -m x" }, { ctx: sub })).blocked).toBe(false);
  });
});
describe("generated copies checkout exemption", () => {
  const DLL_COPIES = [
    { path: "RebuildClient/Assets/Data/GameConfig.dll", source: "RoRebuildServer/GameConfig/bin/Release/netstandard2.0/GameConfig.dll" },
    { path: "RebuildClient/Assets/Data/RebuildSharedData.dll", source: "RoRebuildServer/RebuildSharedData/bin/Release/netstandard2.1/RebuildSharedData.dll" },
  ];

  function dllFixture(catalogCopies: unknown = DLL_COPIES) {
    const vault = makeVault();
    const repo = nonTempDir();
    const write = (rel: string, body: string): void => {
      const abs = path.join(repo, ...rel.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body, "utf8");
    };
    expect(git(repo, ["init", "-b", "main"]).code).toBe(0);
    expect(git(repo, ["config", "user.email", "test@example.invalid"]).code).toBe(0);
    expect(git(repo, ["config", "user.name", "Maestro Test"]).code).toBe(0);
    write("a.txt", "one\n");
    write(".gitignore", "RoRebuildServer/GameConfig/bin/\nRoRebuildServer/RebuildSharedData/bin/\n");
    for (const copy of DLL_COPIES) write(copy.path, `committed:${copy.path}\n`);
    expect(git(repo, ["add", "-A"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "dlls"]).code).toBe(0);
    for (const copy of DLL_COPIES) write(copy.source, `committed:${copy.path}\n`);
    writeCatalog(vault, { projects: [{ name: "DllProjZx", root: repo, generatedCopies: catalogCopies }] });
    const build = (version: string): void => {
      for (const copy of DLL_COPIES) {
        write(copy.source, `${version}:${copy.path}\n`);
        write(copy.path, `${version}:${copy.path}\n`);
      }
    };
    const commandFor = (root: string, paths: string[]): string => `git -C ${fwd(root)} checkout -- ${paths.join(" ")}`;
    const exact = (root: string = repo): string => commandFor(root, DLL_COPIES.map((copy) => copy.path));
    const runCheckout = (): void => {
      expect(git(repo, ["checkout", "--", ...DLL_COPIES.map((copy) => copy.path)]).code).toBe(0);
    };
    const dirtyClean = (): string => git(repo, ["status", "--porcelain", "--", ...DLL_COPIES.map((copy) => copy.path)]).stdout.trim();
    return { vault, repo, write, build, commandFor, exact, runCheckout, dirtyClean };
  }

  test("exact form allowed for main and sub (sub cwd = project), repeatedly after rebuilds and when clean", async () => {
    const fx = dllFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const subCtx = h.makeCtx({ agentKind: "sub", cwd: fx.repo, parentId: "session-a" });
    fx.build("build1");
    expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(false);
    expect((await h.toolCall("bash", { command: fx.exact() }, { ctx: subCtx })).blocked).toBe(false);
    fx.runCheckout();
    expect(fx.dirtyClean()).toBe("");
    // Already clean: checkout is a no-op, stays allowed even though the build output differs.
    expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(false);
    // Repeated build: new accidental copies, allowed again.
    fx.build("build2");
    expect((await h.toolCall("bash", { command: fx.exact() }, { ctx: subCtx })).blocked).toBe(false);
    fx.runCheckout();
    expect(fx.dirtyClean()).toBe("");
  });

  test("subset allowed; non-coincident, staged, extra/source paths, chaining and other roots stay blocked", async () => {
    const fx = dllFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const subCtx = h.makeCtx({ agentKind: "sub", cwd: fx.repo, parentId: "session-a" });
    const paths = DLL_COPIES.map((copy) => copy.path).join(" ");
    fx.build("build1");
    // Non-coincident copy is not an accidental build copy.
    fx.write(DLL_COPIES[0].source, "other\n");
    expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
    expect((await h.toolCall("bash", { command: fx.exact() }, { ctx: subCtx })).blocked).toBe(true);
    fx.build("build1");
    // A subset of registered paths is allowed; the build source as checkout path is not.
    expect((await h.toolCall("bash", { command: fx.commandFor(fx.repo, [DLL_COPIES[0].path]) })).blocked).toBe(false);
    expect((await h.toolCall("bash", { command: fx.commandFor(fx.repo, [DLL_COPIES[0].source]) })).blocked).toBe(true);
    // Staged copies are never restored.
    expect(git(fx.repo, ["add", "--", ...DLL_COPIES.map((copy) => copy.path)]).code).toBe(0);
    expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
    expect(git(fx.repo, ["reset", "-q", "--", ...DLL_COPIES.map((copy) => copy.path)]).code).toBe(0);
    const blockedCmds = [
      `${fx.exact()} a.txt`,
      `${fx.exact()} && git status`,
      `${fx.exact()}; echo x`,
      `env FOO=1 ${fx.exact()}`,
      `${fx.exact()} > out.txt`,
      `git -C ${fwd(fx.repo)} checkout --force -- ${paths}`,
      `git -C ${fwd(fx.repo)} checkout -- RebuildClient/Assets/Data/*.dll`,
      `git -C '${fwd(fx.repo)}' checkout -- ${paths}`,
      `git -C ${fwd(fx.repo)}/RebuildClient checkout -- ${paths}`,
      fx.commandFor(fx.repo, ["."]),
      `git -C ${fwd(fx.repo)} checkout -b topic`,
      `git -C ${fwd(fx.repo)} restore -- ${paths}`,
      `echo $( ${fx.exact()} )`,
    ];
    for (const command of blockedCmds) {
      expect((await h.toolCall("bash", { command })).blocked, command).toBe(true);
    }
    // eval keeps its generic block even for the exact form.
    expect(
      (await h.toolCall("eval", { language: "js", code: `await sh(${JSON.stringify(fx.exact())})` }, { ctx: subCtx })).blocked,
    ).toBe(true);
    // Other root: no vault-catalog entry; the target repo's own catalog is never trusted.
    const other = dllFixture();
    other.build("build1");
    writeCatalog(other.repo, { projects: [{ name: "DllProjZx", root: other.repo, generatedCopies: DLL_COPIES }] });
    const otherSubCtx = h.makeCtx({ agentKind: "sub", cwd: other.repo, parentId: "session-a" });
    expect((await h.toolCall("bash", { command: fx.exact(other.repo) })).blocked).toBe(true);
    expect((await h.toolCall("bash", { command: fx.exact(other.repo) }, { ctx: otherSubCtx })).blocked).toBe(true);
  });

  test("skip-worktree and assume-unchanged hide state, so a clean diff never exempts", async () => {
    const fx = dllFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const paths = DLL_COPIES.map((copy) => copy.path);
    fx.build("build1");
    expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(false);
    expect(git(fx.repo, ["update-index", "--skip-worktree", "--", ...paths]).code).toBe(0);
    expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
    expect(git(fx.repo, ["update-index", "--no-skip-worktree", "--", ...paths]).code).toBe(0);
    expect(git(fx.repo, ["update-index", "--assume-unchanged", "--", ...paths]).code).toBe(0);
    expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
    expect(git(fx.repo, ["update-index", "--no-assume-unchanged", "--", ...paths]).code).toBe(0);
    expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(false);
  });

  test("junction segment in the source path never exempts (Windows)", async () => {
    if (process.platform !== "win32") return;
    const fx = dllFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const subCtx = h.makeCtx({ agentKind: "sub", cwd: fx.repo, parentId: "session-a" });
    fx.build("build1");
    const outside = tempDir("maestro-junction-out-");
    fs.writeFileSync(path.join(outside, "GameConfig.dll"), "build1:RebuildClient/Assets/Data/GameConfig.dll\n", "utf8");
    const link = path.join(fx.repo, "RoRebuildServer", "GameConfig", "bin", "Release", "netstandard2.0");
    fs.rmSync(link, { recursive: true, force: true });
    try {
      fs.symlinkSync(outside, link, "junction");
      expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
      expect((await h.toolCall("bash", { command: fx.exact() }, { ctx: subCtx })).blocked).toBe(true);
    } finally {
      try {
        fs.rmdirSync(link);
      } catch {
        // Junction already gone.
      }
    }
  });

  test("redirecting inherited environment cancels the exemption (GIT_* and shell startup files)", async () => {
    const fx = dllFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const subCtx = h.makeCtx({ agentKind: "sub", cwd: fx.repo, parentId: "session-a" });
    fx.build("build1");
    const keys = [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_CONFIG_VALUE_0",
      "GIT_NAMESPACE",
      "GIT_EXTERNAL_DIFF",
      "GIT_CONFIG_PARAMETERS",
      "git_dir",
      "git_work_tree",
      "git_config_count",
      "git_config_key_0",
      "git_config_value_0",
      "bash_env",
      "BASH_FUNC_git%%",
      "BASH_ENV",
      "ENV",
      "ZDOTDIR",
    ];
    const saved = new Map(keys.map((key) => [key, process.env[key]]));
    const clearEnv = (): void => {
      for (const key of keys) delete process.env[key];
    };
    clearEnv();
    try {
      expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(false);
      const cases: [string, string][] = [
        ["GIT_DIR", fx.repo],
        ["GIT_WORK_TREE", fx.repo],
        ["GIT_INDEX_FILE", path.join(fx.repo, ".git", "index")],
        ["GIT_OBJECT_DIRECTORY", fx.repo],
        ["GIT_NAMESPACE", "evil"],
        ["GIT_EXTERNAL_DIFF", path.join(fx.repo, "evil.sh")],
        ["BASH_ENV", path.join(fx.repo, "evil.sh")],
        ["ENV", path.join(fx.repo, "evil.sh")],
        ["ZDOTDIR", fx.repo],
      ];
      for (const [key, value] of cases) {
        process.env[key] = value;
        expect((await h.toolCall("bash", { command: fx.exact() })).blocked, key).toBe(true);
        expect((await h.toolCall("bash", { command: fx.exact() }, { ctx: subCtx })).blocked, key).toBe(true);
        clearEnv();
      }
      process.env.GIT_CONFIG_COUNT = "1";
      process.env.GIT_CONFIG_KEY_0 = "core.worktree";
      process.env.GIT_CONFIG_VALUE_0 = fx.repo;
      expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
      clearEnv();
      // An exported `git` shell function would replace the verified literal command.
      process.env["BASH_FUNC_git%%"] = "() { return 42; }";
      expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
      expect((await h.toolCall("bash", { command: fx.exact() }, { ctx: subCtx })).blocked).toBe(true);
      clearEnv();
      // Windows env keys keep their spelling and git honors them case-insensitively.
      if (process.platform === "win32") {
        process.env["git_dir"] = fx.repo;
        expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
        clearEnv();
        process.env["git_config_count"] = "1";
        process.env["git_config_key_0"] = "core.worktree";
        process.env["git_config_value_0"] = fx.repo;
        expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
        clearEnv();
        process.env["bash_env"] = path.join(fx.repo, "evil.sh");
        expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
        clearEnv();
      }
      // Presence counts even when empty (`GIT_DIR=''` breaks git), while benign
      // host vars cannot redirect anything and stay allowed.
      process.env.GIT_DIR = "";
      expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
      clearEnv();
      process.env.GIT_PAGER = "cat";
      process.env.GIT_EDITOR = "true";
      expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(false);
      clearEnv();
    } finally {
      clearEnv();
      for (const [key, value] of saved) {
        if (value !== undefined) process.env[key] = value;
      }
    }
    expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(false);
  });

  test("generatedCopies with an internal space never exempt (impossible literal command)", async () => {
    const fx = dllFixture([{ path: "RebuildClient/Assets/Data/My File.dll", source: "build/GameConfig.dll" }]);
    const h = await armedHarness({ cwd: fx.vault });
    fx.build("build1");
    expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
    const located = await h.locateTool({ name: "DllProjZx" });
    expect(located.isError).toBe(false);
    expect(located.candidates).toEqual([fx.repo]);
    h.notices.length = 0;
    await h.command("maestro", "doctor");
    expect(h.statusText()).toContain("generatedCopies");
  });

  test("discovery injection carries the exact restore command for the detected project", async () => {
    const fx = dllFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const results = await h.emit("before_agent_start", { prompt: "mexe no DllProjZx", systemPrompt: ["BASE"] });
    const promptValue = recordOf(results[0])?.systemPrompt;
    const joined = Array.isArray(promptValue) ? promptValue.filter((block): block is string => typeof block === "string").join("\n") : "";
    expect(joined).toContain(`git -C ${fwd(fx.repo)} checkout -- ${DLL_COPIES.map((copy) => copy.path).join(" ")}`);
    expect(joined).toContain("before no-mistakes");
    expect(joined).toContain("Never hand-edit");
  });

  test("invalid generatedCopies never exempt, entry still resolves and doctor reports it", async () => {
    const fx = dllFixture([{ path: "../escape.dll", source: "build/x.dll" }]);
    const h = await armedHarness({ cwd: fx.vault });
    fx.build("build1");
    expect((await h.toolCall("bash", { command: fx.exact() })).blocked).toBe(true);
    const located = await h.locateTool({ name: "DllProjZx" });
    expect(located.isError).toBe(false);
    expect(located.candidates).toEqual([fx.repo]);
    h.notices.length = 0;
    await h.command("maestro", "doctor");
    expect(h.statusText()).toContain("generatedCopies");
  });
});

describe("maestro task route markers", () => {
  const agentAt = (input: unknown, index?: number): unknown => {
    const rec = recordOf(input);
    if (!rec) return undefined;
    if (index === undefined) return rec.agent;
    const items = Array.isArray(rec.tasks) ? rec.tasks : [];
    return recordOf(items[index])?.agent;
  };
  const withRoot = (cwd: string): string => `Project root: ${cwd}\nMaestro route: bulk-read\nMap every file for: where is X?`;

  test("bulk-read flat routes to scout; text untouched, no model set", async () => {
    const h = await armedHarness();
    const taskText = withRoot(h.cwd);
    const input = { task: taskText, solutionSpace: "open" };
    const result = await h.toolCall("task", input);
    expect(result.blocked).toBe(false);
    expect(agentAt(result.input)).toBe("scout");
    const out = recordOf(result.input);
    expect(out?.task).toBe(taskText);
    expect(out?.solutionSpace).toBe("open");
    expect(out && "model" in out).toBe(false);
  });

  test("code-write routes to sonic only with a concrete existing Reference (relative resolves against the Project root line)", async () => {
    const h = await armedHarness();
    fs.writeFileSync(path.join(h.cwd, "ref-model.ts"), "export const x = 1;\n", "utf8");
    const taskText = `Project root: ${h.cwd}\nMaestro route: code-write\nReference: ref-model.ts\nGenerate following the reference.`;
    const result = await h.toolCall("task", { task: taskText, solutionSpace: "given" });
    expect(agentAt(result.input)).toBe("sonic");
    expect(recordOf(result.input)?.task).toBe(taskText);
  });

  test("invalid marks route nothing and return the call untouched", async () => {
    const h = await armedHarness();
    fs.writeFileSync(path.join(h.cwd, "ref-model.ts"), "x\n", "utf8");
    const cases: [string, Record<string, unknown>][] = [
      ["code-write without Reference", { task: `Project root: ${h.cwd}\nMaestro route: code-write\nGenerate.` }],
      ["code-write with missing Reference", { task: `Project root: ${h.cwd}\nMaestro route: code-write\nReference: no-such-file-zx1.ts\nGenerate.` }],
      ["code-write with interpolated Reference", { task: `Project root: ${h.cwd}\nMaestro route: code-write\nReference: ${"${HOME}"}/ref-model.ts\nGenerate.` }],
      ["marker on the first line", { task: `Maestro route: bulk-read\nProject root: ${h.cwd}\nMap.` }],
      ["marker inline in a sentence", { task: `Project root: ${h.cwd}\nPlease Maestro route: bulk-read this repo.\nMap.` }],
      ["both markers", { task: `Project root: ${h.cwd}\nMaestro route: bulk-read\nMaestro route: code-write\nReference: ref-model.ts\nDo.` }],
      ["duplicated marker", { task: `Project root: ${h.cwd}\nMaestro route: bulk-read\nMaestro route: bulk-read\nMap.` }],
      ["marker on line 2 without a Project root first line", { task: `Contexto previo\nMaestro route: bulk-read\nMap.` }],
      ["marker inside a Markdown example in the body", { task: [`Project root: ${h.cwd}`, "Maestro route: bulk-read", "Map:", "```md", "Maestro route: bulk-read", "```"].join("\n") }],
      ["bulk-read with a Reference line", { task: `Project root: ${h.cwd}\nMaestro route: bulk-read\nReference: ref-model.ts\nMap.` }],
      ["relative Project root", { task: `Project root: proj-relativo-zx1\nMaestro route: bulk-read\nMap.` }],
      ["UNC Project root", { task: `Project root: \\\\server-zx1\\share\\proj\nMaestro route: bulk-read\nMap.` }],
      ["missing Project root directory", { task: `Project root: ${path.join(h.cwd, "nao-existe-zx1")}\nMaestro route: bulk-read\nMap.` }],
      ["code-write Reference is a directory", { task: `Project root: ${h.cwd}\nMaestro route: code-write\nReference: ${h.cwd}\nGenerate.` }],
    ];
    for (const [name, input] of cases) {
      const result = await h.toolCall("task", input);
      expect(result.blocked, name).toBe(false);
      expect(result.input, name).toBe(input);
    }
  });

  test("Reference must be a real file inside the declared root: ../, plain .. segment, absolute outside, UNC (mixed included), directory and symlink escape refused", async () => {
    const h = await armedHarness();
    const proj = path.join(h.cwd, "proj-zx1");
    fs.mkdirSync(path.join(proj, "sub"), { recursive: true });
    fs.writeFileSync(path.join(proj, "modelo.ts"), "x\n", "utf8");
    fs.writeFileSync(path.join(h.cwd, "fora.ts"), "x\n", "utf8");
    const mk = (ref: string) => ({ task: `Project root: ${proj}\nMaestro route: code-write\nReference: ${ref}\nGenerate.` });
    expect(agentAt((await h.toolCall("task", mk("modelo.ts"))).input)).toBe("sonic");
    expect(agentAt((await h.toolCall("task", mk(path.join(proj, "modelo.ts")))).input)).toBe("sonic");
    const refused = ["../fora.ts", "sub/../modelo.ts", path.join(h.cwd, "fora.ts"), "\\\\server-zx1\\share\\modelo.ts", "\\\\/server-zx1/share/modelo.ts", "//server-zx1/share/modelo.ts", "sub", "."];
    for (const ref of refused) {
      const input = mk(ref);
      expect((await h.toolCall("task", input)).input, ref).toBe(input);
    }
    try {
      fs.symlinkSync(path.join(h.cwd, "fora.ts"), path.join(proj, "link-fora.ts"), "file");
      const input = mk("link-fora.ts");
      expect((await h.toolCall("task", input)).input).toBe(input);
    } catch {
      // Platform refused the link itself; containment still runs on realpaths when a link exists.
    }
    const outsideDir = path.join(h.cwd, "fora-dir-zx1");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "segredo.ts"), "x\n", "utf8");
    try {
      fs.symlinkSync(outsideDir, path.join(proj, "atalho"), "junction");
      const input = mk("atalho/segredo.ts");
      expect((await h.toolCall("task", input)).input).toBe(input);
    } catch {
      // Junction creation unavailable here; the realpath comparison covers it where links exist.
    }
  });

  test("explicit choices always win: specialist, verifier, model; default agent and empty model/agent are routable", async () => {
    const h = await armedHarness();
    const text = withRoot(h.cwd);
    const kept: Record<string, unknown>[] = [
      { agent: "reviewer", task: text },
      { agent: "verifier", task: text },
      { agent: "m1", task: text },
      { model: "openai/gpt-5-mini", task: text },
      { agent: "scout", task: `Project root: ${h.cwd}\nMaestro route: code-write\nReference: ref-model.ts\nGenerate.` },
    ];
    fs.writeFileSync(path.join(h.cwd, "ref-model.ts"), "x\n", "utf8");
    for (const input of kept) {
      const result = await h.toolCall("task", input);
      expect(result.input, JSON.stringify(input.agent ?? input.model)).toBe(input);
    }
    expect(agentAt((await h.toolCall("task", { agent: "task", task: text })).input)).toBe("scout");
    expect(agentAt((await h.toolCall("task", { model: "", task: text })).input)).toBe("scout");
    expect(agentAt((await h.toolCall("task", { agent: " ", task: text })).input)).toBe("scout");
  });

  test("incompatible item attributes keep the item untouched", async () => {
    const h = await armedHarness();
    const text = withRoot(h.cwd);
    const blockers: Record<string, unknown>[] = [
      { outputSchema: { type: "object" } },
      { schemaMode: "strict" },
      { tools: ["some_tool"] },
      { effort: "hi" },
      { isolated: true },
    ];
    for (const extra of blockers) {
      const input = { ...extra, task: text };
      const result = await h.toolCall("task", input);
      expect(result.input, Object.keys(extra)[0]).toBe(input);
    }
  });

  test("batch: only marked default items route; context, wake, names and unmarked items preserved; marker in context routes nothing", async () => {
    const h = await armedHarness();
    fs.writeFileSync(path.join(h.cwd, "ref-model.ts"), "x\n", "utf8");
    const rootLine = `Project root: ${h.cwd}`;
    const input = {
      context: "shared background",
      wake: "all",
      tasks: [
        { name: "Scan", task: `${rootLine}\nMaestro route: bulk-read\nMap.`, solutionSpace: "open" },
        { name: "Plain", task: `${rootLine}\nDo the thing.`, solutionSpace: "given" },
        { name: "Review", agent: "reviewer", task: `${rootLine}\nMaestro route: bulk-read\nReview.`, solutionSpace: "open" },
        { name: "Gen", task: `${rootLine}\nMaestro route: code-write\nReference: ref-model.ts\nGenerate.`, solutionSpace: "given" },
      ],
    };
    const result = await h.toolCall("task", input);
    const out = recordOf(result.input);
    expect(out?.context).toBe("shared background");
    expect(out?.wake).toBe("all");
    expect(agentAt(result.input, 0)).toBe("scout");
    expect(agentAt(result.input, 1)).toBeUndefined();
    expect(agentAt(result.input, 2)).toBe("reviewer");
    expect(agentAt(result.input, 3)).toBe("sonic");
    const items = Array.isArray(out?.tasks) ? out.tasks : [];
    expect(recordOf(items[0])?.name).toBe("Scan");
    expect(recordOf(items[0])?.task).toBe(input.tasks[0].task);
    expect(items[1]).toBe(input.tasks[1]);

    const contextOnly = { context: "Maestro route: bulk-read", tasks: [{ task: `${rootLine}\nMap.`, solutionSpace: "open" }] };
    expect((await h.toolCall("task", contextOnly)).input).toBe(contextOnly);
  });

  test("steps: only the first prompt carries the header; a header in a later step never routes, and a duplicate marker/Reference in a later step invalidates a valid first-step header", async () => {
    const h = await armedHarness();
    const steps = [`Project root: ${h.cwd}\nMaestro route: bulk-read\nMap every file.`, "Report the answer."];
    const input = { steps, solutionSpace: "open" };
    const result = await h.toolCall("task", input);
    expect(agentAt(result.input)).toBe("scout");
    expect(recordOf(result.input)?.steps).toEqual(steps);

    const lateInput = { steps: [`Project root: ${h.cwd}\nMap every file.`, `Project root: ${h.cwd}\nMaestro route: bulk-read\nMap.`], solutionSpace: "open" };
    expect((await h.toolCall("task", lateInput)).input).toBe(lateInput);

    const dupMarker = { steps: [`Project root: ${h.cwd}\nMaestro route: bulk-read\nMap every file.`, "Example:\nMaestro route: bulk-read"], solutionSpace: "open" };
    expect((await h.toolCall("task", dupMarker)).input).toBe(dupMarker);
    const dupReference = { steps: [`Project root: ${h.cwd}\nMaestro route: bulk-read\nMap every file.`, "Reference: ref-model.ts"], solutionSpace: "open" };
    expect((await h.toolCall("task", dupReference)).input).toBe(dupReference);
  });

  test("routing is idempotent: a routed call fed back in is left untouched", async () => {
    const h = await armedHarness();
    const once = await h.toolCall("task", { task: withRoot(h.cwd), solutionSpace: "open" });
    expect(agentAt(once.input)).toBe("scout");
    const twiceInput = once.input;
    const twice = await h.toolCall("task", twiceInput);
    expect(twice.input).toBe(twiceInput);
    expect(agentAt(twice.input)).toBe("scout");
  });

  test("bundled profiles route with no settings surface at all (availability is the host's bundled set; an unavailable profile fails preflight before anything runs)", async () => {
    const h = await armedHarness();
    const root = h.cwd;
    expect(agentAt((await h.toolCall("task", { task: withRoot(root) })).input)).toBe("scout");
    fs.writeFileSync(path.join(root, "ref-model.ts"), "x\n", "utf8");
    const gen = { task: `Project root: ${root}\nMaestro route: code-write\nReference: ref-model.ts\nGenerate.` };
    expect(agentAt((await h.toolCall("task", gen)).input)).toBe("sonic");
  });

  test("mode off and subagent calls are never routed", async () => {
    const off = harness();
    maestroExtension(off.pi);
    await off.start();
    const offInput = { task: withRoot(off.cwd) };
    expect((await off.toolCall("task", offInput)).input).toBe(offInput);

    const h = await armedHarness();
    const subCtx = h.makeCtx({ agentKind: "sub", cwd: h.cwd, parentId: "session-a" });
    const subInput = { task: withRoot(h.cwd) };
    expect((await h.toolCall("task", subInput, { ctx: subCtx })).input).toBe(subInput);
  });

  test("batch mixing a verifier with a valid marked executor is refused before dispatch; verifier alone or unmarked batch passes untouched", async () => {
    const h = await armedHarness();
    const root = `Project root: ${h.cwd}`;
    const mixed = {
      context: "round",
      tasks: [
        { name: "Scan", task: `${root}\nMaestro route: bulk-read\nMap.`, solutionSpace: "open" },
        { name: "Verify", agent: "verifier", task: `${root}\nReview.`, solutionSpace: "open" },
      ],
    };
    const refused = await h.toolCall("task", mixed);
    expect(refused.blocked).toBe(true);
    expect(refused.reason).toContain("separate task call");
    const loneVerifier = { agent: "verifier", task: `${root}\nReview.` };
    const lone = await h.toolCall("task", loneVerifier);
    expect(lone.blocked).toBe(false);
    expect(lone.input).toBe(loneVerifier);
    const unmarked = {
      context: "round",
      tasks: [
        { name: "Do", task: `${root}\nWork.`, solutionSpace: "given" },
        { name: "Verify", agent: "verifier", task: `${root}\nReview.`, solutionSpace: "open" },
      ],
    };
    const okBatch = await h.toolCall("task", unmarked);
    expect(okBatch.blocked).toBe(false);
    expect(okBatch.input).toBe(unmarked);
  });

  test("protocol teaches both markers and the single default-profile retry on unavailable preflight", async () => {
    const h = await armedHarness();
    const results = await h.emit("before_agent_start", { prompt: "work", systemPrompt: "BASE" }, h.ctx);
    const joined = results.map((r) => (recordOf(r)?.systemPrompt as string[] | undefined) ?? []).flat().join("\n");
    expect(joined).toContain("Maestro route: bulk-read");
    expect(joined).toContain("Maestro route: code-write");
    expect(joined).toContain("Reference:");
    expect(joined).toContain("retry that delegation ONCE without the marker");
    expect(joined).toContain("never resend work that already started");
    expect(joined).toContain("first step only");
    expect(joined).toContain("verifier and marked executors in the same batch");
  });
});

describe("maestro_fleet", () => {
  type FleetHarness = {
    fleetTool: (params: unknown, ctx?: unknown) => Promise<{ text: string; isError: boolean; details: Record<string, unknown> }>;
    toolCall: (toolName: string, input: unknown, over?: { ctx?: unknown; id?: string; parentToolCallId?: string }) => Promise<{ blocked: boolean; id: string; reason: string; input: unknown }>;
    lifecycle: (payload: unknown) => void;
    toolResultFleet: (
      toolName: string,
      id: string,
      result: { input?: unknown; content?: unknown; details?: unknown; isError?: boolean },
      ctx?: unknown,
    ) => Promise<void>;
  };
  type ProjectsFixture = {
    alpha: string;
    sharedA: string;
    sharedB: string;
    meu: string;
    meuProjeto: string;
    app: string;
    rootB: string;
    vault: string;
  };

  async function planAB(h: FleetHarness, fx: ProjectsFixture) {
    return h.fleetTool({
      op: "plan",
      targets: [
        { project: fx.alpha, goal: "meta alpha-zx1" },
        { project: "Meu projeto", goal: "meta meu-zx1" },
      ],
    });
  }

  async function runTask(
    h: FleetHarness,
    root: string,
    agentId: string,
    jobId: string,
    final: "completed" | "failed" | null,
  ) {
    const input = { agent: "task", task: `Project root: ${root}\nTrabalhar ${agentId}` };
    const call = await h.toolCall("task", input);
    expect(call.blocked, agentId).toBe(false);
    h.lifecycle({ id: agentId, agent: "task", status: "started", parentToolCallId: call.id, index: 0 });
    await h.toolResultFleet("task", call.id, {
      input,
      content: [{ type: "text", text: `Spawned agent \`${agentId}\` (job \`${jobId}\`).` }],
    });
    if (final) h.lifecycle({ id: agentId, agent: "task", status: final, parentToolCallId: call.id, index: 0 });
    return call;
  }

  const fleetStates = (result: { details: Record<string, unknown> }): string[] => {
    const targets = Array.isArray(result.details.targets) ? result.details.targets : [];
    return targets.map((entry) => String(recordOf(entry)?.state ?? ""));
  };

  test("plan resolves absolute path and folder name, notifies the operator, persists and registers essential", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    expect(recordOf(h.tools.get("maestro_fleet"))?.loadMode).toBe("essential");
    expect((await h.toolCall("maestro_fleet", { op: "status" })).blocked).toBe(false);
    const res = await planAB(h, fx);
    expect(res.isError).toBe(false);
    expect(res.text).toContain(fx.alpha);
    expect(res.text).toContain(fx.meuProjeto);
    expect(res.text).toContain("meta alpha-zx1");
    expect(h.notices.join("\n")).toContain("Plano de frota");
    expect(h.notices.join("\n")).toContain("meta meu-zx1");
    expect(h.entries.some((entry) => recordOf(entry.data)?.fleet !== undefined)).toBe(true);
    const targets = Array.isArray(res.details.targets) ? res.details.targets.map(recordOf) : [];
    expect(targets.map((entry) => fwd(String(entry?.root)))).toEqual([fwd(fx.alpha), fwd(fx.meuProjeto)]);
    expect(fleetStates({ details: res.details })).toEqual(["pendente", "pendente"]);
  });

  test("ambiguous, nonexistent, repeated and out-of-range plans are refused whole", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const ambiguous = await h.fleetTool({
      op: "plan",
      targets: [
        { project: "proj-shared-zx1", goal: "g" },
        { project: fx.alpha, goal: "g" },
      ],
    });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain("proj-shared-zx1");
    expect(ambiguous.text).toContain("ambíguo");
    const ghost = path.join(fx.vault, "nao-existe-zx1");
    const missing = await h.fleetTool({
      op: "plan",
      targets: [
        { project: "nao-existe-zx1", goal: "g" },
        { project: ghost, goal: "g" },
      ],
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("nao-existe-zx1");
    const repeated = await h.fleetTool({
      op: "plan",
      targets: [
        { project: "proj-alpha-zx1", goal: "g" },
        { project: fx.alpha, goal: "g" },
      ],
    });
    expect(repeated.isError).toBe(true);
    expect(repeated.text).toContain("repetido");
    const one = await h.fleetTool({ op: "plan", targets: [{ project: fx.alpha, goal: "g" }] });
    expect(one.isError).toBe(true);
    expect(one.text).toContain("2 a 10");
    const many = await h.fleetTool({
      op: "plan",
      targets: Array.from({ length: 11 }, (_, index) => ({ project: `alvo-${index}`, goal: "g" })),
    });
    expect(many.isError).toBe(true);
    expect(many.text).toContain("2 a 10");
    const status = await h.fleetTool({ op: "status" });
    expect(status.text).toContain("nenhum plano");
  });

  test("a new plan is refused while a fleet target has a running agent", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    expect((await planAB(h, fx)).isError).toBe(false);
    await runTask(h, fx.alpha, "agent-a1", "job-a1", null);
    const refused = await planAB(h, fx);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("rodando");
    h.lifecycle({ id: "agent-a1", agent: "task", status: "completed" });
    expect((await planAB(h, fx)).isError).toBe(false);
  });

  test("status links agents by Project root, partial success and failure, verdict queried per root", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const queriedRoots: string[] = [];
    h.setVerdictResponder((payload) => {
      const root = typeof payload.root === "string" ? payload.root : "";
      queriedRoots.push(root);
      const isAlpha = fwd(root).toLowerCase() === fwd(fx.alpha).toLowerCase();
      return {
        version: 1,
        sessionId: payload.sessionId,
        mode: "on",
        root: root || null,
        pinned: true,
        pinnedBy: "delegation",
        result: isAlpha ? "verified" : "pending",
        reason: "stub por raiz",
        mainReview: false,
        paths: [],
      };
    });
    await planAB(h, fx);
    await runTask(h, fx.alpha, "agent-ok", "job-ok", "completed");
    await runTask(h, fx.meuProjeto, "agent-bad", "job-bad", "failed");
    const status = await h.fleetTool({ op: "status" });
    expect(status.isError).toBe(false);
    expect(queriedRoots).toContain(fx.alpha);
    expect(queriedRoots).toContain(fx.meuProjeto);
    expect(fleetStates(status)).toEqual(["entregue", "falhou"]);
    expect(status.text).toContain("agent-ok");
    expect(status.text).toContain("agent-bad");
    const targets = Array.isArray(status.details.targets) ? status.details.targets.map(recordOf) : [];
    expect(recordOf(targets[0]?.verdict)?.result).toBe("verified");
    expect(recordOf(targets[1]?.verdict)?.result).toBe("pending");
    expect(fwd(String(recordOf(targets[0]?.verdict)?.root))).toBe(fwd(fx.alpha));
  });

  test("a task that ran without agent evidence reads as desconhecido, never as success", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await planAB(h, fx);
    const input = { agent: "task", task: `Project root: ${fx.alpha}\nTrabalhar` };
    const call = await h.toolCall("task", input);
    expect(call.blocked).toBe(false);
    await h.toolResultFleet("task", call.id, { input, content: [], details: {} });
    const status = await h.fleetTool({ op: "status" });
    expect(fleetStates(status)[0]).toBe("desconhecido");
    expect(status.text).not.toContain("entregue");
  });

  test("stop all cancels only fleet jobs, reports cancelAsyncJob=false and leaves foreign jobs untouched", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    h.setRunningJobs([{ id: "job-foreign" }]);
    h.setCancelResult("job-b1", false);
    await planAB(h, fx);
    await runTask(h, fx.alpha, "agent-a1", "job-a1", null);
    await runTask(h, fx.meuProjeto, "agent-b1", "job-b1", null);
    const stopped = await h.fleetTool({ op: "stop" });
    expect([...h.cancelCalls].sort()).toEqual(["job-a1", "job-b1"]);
    expect(h.cancelCalls).not.toContain("job-foreign");
    expect(stopped.text).toContain("agent-b1");
    expect(stopped.text).toContain("não parou");
    const status = await h.fleetTool({ op: "status" });
    expect(fleetStates(status)).toEqual(["parado", "rodando"]);
  });

  test("stop by target stops only his agents; task to a stopped target is refused until a new plan", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await planAB(h, fx);
    await runTask(h, fx.alpha, "agent-a1", "job-a1", null);
    await runTask(h, fx.meuProjeto, "agent-b1", "job-b1", null);
    const stopped = await h.fleetTool({ op: "stop", project: "proj-alpha-zx1" });
    expect(stopped.isError).toBe(false);
    expect(h.cancelCalls).toEqual(["job-a1"]);
    const refused = await h.toolCall("task", { agent: "task", task: `Project root: ${fx.alpha}\nDe novo` });
    expect(refused.blocked).toBe(true);
    expect(refused.reason).toContain("parado");
    const other = await h.toolCall("task", { agent: "task", task: `Project root: ${fx.meuProjeto}\nSegue` });
    expect(other.blocked).toBe(false);
    h.lifecycle({ id: "agent-b1", agent: "task", status: "completed" });
    expect((await planAB(h, fx)).isError).toBe(false);
    const again = await h.toolCall("task", { agent: "task", task: `Project root: ${fx.alpha}\nDe novo` });
    expect(again.blocked).toBe(false);
  });

  test("stop without a plan or with an unknown project cancels nothing", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const noPlan = await h.fleetTool({ op: "stop" });
    expect(noPlan.isError).toBe(true);
    expect(noPlan.text).toContain("nenhum plano");
    await planAB(h, fx);
    const unknown = await h.fleetTool({ op: "stop", project: "inexistente-zx1" });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain("inexistente-zx1");
    expect(h.cancelCalls).toEqual([]);
  });

  test("subagents and a disarmed Maestro cannot use maestro_fleet", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const subCtx = h.makeCtx({ agentKind: "sub" });
    const fromSub = await h.fleetTool({ op: "plan", targets: [{ project: fx.alpha, goal: "g" }, { project: fx.meu, goal: "g" }] }, subCtx);
    expect(fromSub.isError).toBe(true);
    expect(fromSub.text).toContain("subagents");
    const off = harness({ cwd: fx.vault });
    maestroExtension(off.pi);
    await off.start();
    const fromOff = await off.fleetTool({ op: "status" });
    expect(fromOff.isError).toBe(true);
    expect(fromOff.text).toContain("off");
  });

  test("session restore turns running into interrompido; switching to a branch without fleet leaks nothing", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await planAB(h, fx);
    await runTask(h, fx.alpha, "agent-a1", "job-a1", null);
    const restored = harness({ cwd: fx.vault, branch: h.entries });
    maestroExtension(restored.pi);
    await restored.start();
    await restored.command("maestro", "fleet");
    expect(restored.statusText()).toContain("interrompido");
    expect(restored.statusText()).toContain(fx.alpha);
    restored.entries.splice(0);
    await restored.emit("session_switch", {}, restored.ctx);
    restored.notices.length = 0;
    await restored.command("maestro", "fleet");
    expect(restored.statusText()).toContain("nenhum plano");
  });

  test("/maestro fleet mirrors status and /maestro stop cancels without confirmation", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await planAB(h, fx);
    await runTask(h, fx.alpha, "agent-a1", "job-a1", null);
    h.notices.length = 0;
    await h.command("maestro", "fleet");
    expect(h.statusText()).toContain("rodando");
    expect(h.statusText()).toContain("agent-a1");
    h.notices.length = 0;
    await h.command("maestro", "stop");
    expect(h.statusText()).toContain("parado");
    expect(h.cancelCalls).toEqual(["job-a1"]);
  });

  test("a resumed agent counts as running again and a verifier never defines target state", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await planAB(h, fx);
    await runTask(h, fx.alpha, "agent-a1", "job-a1", "completed");
    expect(fleetStates(await h.fleetTool({ op: "status" }))[0]).toBe("entregue");
    h.lifecycle({ id: "agent-a1", agent: "task", status: "started" });
    expect(fleetStates(await h.fleetTool({ op: "status" }))[0]).toBe("rodando");
    const verifier = await h.toolCall("task", { agent: "verifier", task: `Project root: ${fx.meuProjeto}\nRevisar` });
    expect(verifier.blocked).toBe(false);
    h.lifecycle({ id: "verifier-1", agent: "verifier", status: "failed", parentToolCallId: verifier.id, index: 0 });
    expect(fleetStates(await h.fleetTool({ op: "status" }))[1]).toBe("pendente");
  });

  test("with the Verdict armed, switching fleet target while an agent runs is refused", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: fx.alpha,
      pinned: false,
    }));
    await planAB(h, fx);
    await runTask(h, fx.alpha, "agent-a1", "job-a1", null);
    const refused = await h.toolCall("task", { agent: "task", task: `Project root: ${fx.meuProjeto}\nTrocar` });
    expect(refused.blocked).toBe(true);
    expect(refused.reason).toContain("rodando");
    h.lifecycle({ id: "agent-a1", agent: "task", status: "completed" });
    const allowed = await h.toolCall("task", { agent: "task", task: `Project root: ${fx.meuProjeto}\nTrocar` });
    expect(allowed.blocked).toBe(false);
  });

  test("maestro_git consults the Verdict with each target repo root: approved commits, pending refused", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const repoA = makeRepo();
    const repoB = makeRepo();
    for (const repo of [repoA, repoB]) fs.writeFileSync(path.join(repo, "code.ts"), "export const x = 1;\n", "utf8");
    const queriedRoots: string[] = [];
    const sameRepo = (left: string, right: string): boolean =>
      fwd(left).toLowerCase() === fwd(right).toLowerCase();
    h.setVerdictResponder((payload) => {
      const root = typeof payload.root === "string" ? payload.root : "";
      queriedRoots.push(root);
      if (sameRepo(root, repoA)) {
        return { version: 1, sessionId: payload.sessionId, mode: "on", root: repoA, pinned: true, pinnedBy: "delegation", result: "verified", reason: "", mainReview: false, paths: ["code.ts"] };
      }
      if (sameRepo(root, repoB)) {
        return { version: 1, sessionId: payload.sessionId, mode: "on", root: repoB, pinned: true, pinnedBy: "delegation", result: "pending", reason: "stub pendente", mainReview: false };
      }
      return { version: 1, sessionId: payload.sessionId, mode: "off", root: root || null, pinned: false, result: "off", reason: "", mainReview: false };
    });
    await h.fleetTool({ op: "plan", targets: [{ project: repoA, goal: "a" }, { project: repoB, goal: "b" }] });
    const headA = git(repoA, ["rev-parse", "HEAD"]).stdout;
    const headB = git(repoB, ["rev-parse", "HEAD"]).stdout;
    const commitA = await h.gitTool({ op: "commit", cwd: repoA, paths: ["code.ts"], message: "a" });
    expect(commitA.isError).toBe(false);
    expect(git(repoA, ["rev-parse", "HEAD"]).stdout).not.toBe(headA);
    const commitB = await h.gitTool({ op: "commit", cwd: repoB, paths: ["code.ts"], message: "b" });
    expect(commitB.isError).toBe(true);
    expect(commitB.text).toContain("pending");
    expect(git(repoB, ["rev-parse", "HEAD"]).stdout).toBe(headB);
    expect(queriedRoots.some((root) => sameRepo(root, repoA))).toBe(true);
    expect(queriedRoots.some((root) => sameRepo(root, repoB))).toBe(true);
  });

  test("pinnedBy delegation lets an explicitly named project be suggested again; operator keeps suppression", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    const pinnedAnswer = (pinnedBy: string) => (payload: Record<string, unknown>) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: fx.meuProjeto,
      pinned: true,
      pinnedBy,
      result: "clean",
      reason: "stub pinned",
      mainReview: false,
    });
    const promptText = async (prompt: string): Promise<string> => {
      const results = await h.emit("before_agent_start", { prompt, systemPrompt: ["BASE"] });
      const blocks = recordOf(results[0])?.systemPrompt;
      return Array.isArray(blocks) ? blocks.filter((block): block is string => typeof block === "string").join("\n") : "";
    };
    h.setVerdictResponder(pinnedAnswer("delegation"));
    const delegated = await promptText("continue o proj-alpha-zx1");
    expect(delegated).toContain(`Project root: ${fx.alpha}`);
    expect(delegated).not.toContain("already pinned");
    const located = await h.locateTool({ name: "proj-alpha-zx1" });
    expect(located.text).toContain(`Project root: ${fx.alpha}`);
    h.setVerdictResponder(pinnedAnswer("operator"));
    const held = await promptText("continue o proj-alpha-zx1");
    expect(held).toContain("already pinned");
    expect(held).not.toContain(`Project root: ${fx.alpha}`);
  });

  test("stop race: task liberado antes do stop e agente nascido depois é cancelado ao ganhar job", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await planAB(h, fx);
    const input = { agent: "task", task: `Project root: ${fx.alpha}\nNascer depois` };
    const call = await h.toolCall("task", input);
    expect(call.blocked).toBe(false);
    const stopped = await h.fleetTool({ op: "stop", project: "proj-alpha-zx1" });
    expect(stopped.isError).toBe(false);
    h.lifecycle({ id: "agent-born", agent: "task", status: "started", parentToolCallId: call.id, index: 0 });
    const during = await h.fleetTool({ op: "status" });
    expect(fleetStates(during)[0]).toBe("rodando");
    expect(during.text).toContain("stop não o alcançou");
    const refused = await h.toolCall("task", { agent: "task", task: `Project root: ${fx.alpha}\nDe novo` });
    expect(refused.blocked).toBe(true);
    expect(refused.reason).toContain("parado");
    await h.toolResultFleet("task", call.id, {
      input,
      content: [{ type: "text", text: "Spawned agent `agent-born` (job `job-born`)." }],
    });
    expect(h.cancelCalls).toContain("job-born");
    const after = await h.fleetTool({ op: "status" });
    expect(fleetStates(after)[0]).toBe("parado");
  });

  test("completed tardio depois do stop: alvo fica parado, nunca entregue", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await planAB(h, fx);
    const input = { agent: "task", task: `Project root: ${fx.alpha}\nTardio` };
    const call = await h.toolCall("task", input);
    expect(call.blocked).toBe(false);
    await h.fleetTool({ op: "stop", project: "proj-alpha-zx1" });
    h.lifecycle({ id: "agent-late", agent: "task", status: "started", parentToolCallId: call.id, index: 0 });
    h.lifecycle({ id: "agent-late", agent: "task", status: "completed", parentToolCallId: call.id, index: 0 });
    const status = await h.fleetTool({ op: "status" });
    expect(fleetStates(status)[0]).toBe("parado");
    expect(status.text).toContain("estado: parado");
  });

  test("unknown com snapshot rodando é tratado como running no stop e barra plano novo", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await planAB(h, fx);
    const input = { agent: "task", task: `Project root: ${fx.alpha}\nSem started` };
    const call = await h.toolCall("task", input);
    expect(call.blocked).toBe(false);
    await h.toolResultFleet("task", call.id, {
      input,
      content: [{ type: "text", text: "Spawned agent `agent-u` (job `job-u`)." }],
    });
    h.setRunningJobs([{ id: "job-u", agentId: "agent-u" }]);
    const refusedPlan = await planAB(h, fx);
    expect(refusedPlan.isError).toBe(true);
    expect(refusedPlan.text).toContain("rodando");
    const stopped = await h.fleetTool({ op: "stop", project: "proj-alpha-zx1" });
    expect(stopped.isError).toBe(false);
    expect(h.cancelCalls).toContain("job-u");
    expect(fleetStates(await h.fleetTool({ op: "status" }))[0]).toBe("parado");
  });

  test("unknown sem evidência alguma é listado no stop como desconhecido", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await planAB(h, fx);
    const input = { agent: "task", task: `Project root: ${fx.alpha}\nSem evidencia` };
    const call = await h.toolCall("task", input);
    expect(call.blocked).toBe(false);
    await h.toolResultFleet("task", call.id, { input, content: [], details: {} });
    const stopped = await h.fleetTool({ op: "stop", project: "proj-alpha-zx1" });
    expect(stopped.isError).toBe(true);
    expect(stopped.text).toContain("desconhecido");
    expect(stopped.text).toContain("não parou");
    expect(fleetStates(await h.fleetTool({ op: "status" }))[0]).toBe("desconhecido");
  });

  test("formato real do host: progress pending vira unknown com job=id até o started chegar", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await planAB(h, fx);
    const input = { agent: "task", task: `Project root: ${fx.alpha}\nFormato real` };
    const call = await h.toolCall("task", input);
    expect(call.blocked).toBe(false);
    await h.toolResultFleet("task", call.id, {
      input,
      content: [],
      details: {
        progress: [{ index: 0, id: "agent-real-1", agent: "task", status: "pending" }],
        async: { state: "running", jobId: "agent-real-1" },
      },
    });
    const during = await h.fleetTool({ op: "status" });
    expect(fleetStates(during)[0]).toBe("desconhecido");
    const firstAgents = recordOf((during.details.targets as unknown[])[0])?.agents as unknown[];
    expect(recordOf(firstAgents[0])?.id).toBe("agent-real-1");
    expect(recordOf(firstAgents[0])?.jobId).toBe("agent-real-1");
    expect(recordOf(firstAgents[0])?.status).toBe("unknown");
    h.setRunningJobs([
      { id: "agent-real-1", type: "task", status: "running", agentId: "agent-real-1", ownerId: "session-a" },
    ]);
    const refusedPlan = await planAB(h, fx);
    expect(refusedPlan.isError).toBe(true);
    expect(refusedPlan.text).toContain("rodando");
    const stopped = await h.fleetTool({ op: "stop", project: "proj-alpha-zx1" });
    expect(stopped.isError).toBe(false);
    expect(h.cancelCalls).toContain("agent-real-1");
    const after = await h.fleetTool({ op: "status" });
    expect(fleetStates(after)[0]).toBe("parado");
    expect(after.text).toContain("(job agent-real-1, parado)");
    expect(after.text).not.toContain("falhou");
  });

  test("troca de alvo com Verdict armado é recusada já no ack: unknown com snapshot rodando conta como rodando", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: fx.alpha,
      pinned: false,
    }));
    await planAB(h, fx);
    const input = { agent: "task", task: `Project root: ${fx.alpha}\nAck real` };
    const call = await h.toolCall("task", input);
    expect(call.blocked).toBe(false);
    await h.toolResultFleet("task", call.id, {
      input,
      content: [],
      details: {
        progress: [{ index: 0, id: "agent-real-1", agent: "task", status: "pending" }],
        async: { state: "running", jobId: "agent-real-1" },
      },
    });
    // Before `started`, the agent is still `unknown` locally, but the host snapshot shows it running.
    expect(fleetStates(await h.fleetTool({ op: "status" }))[0]).toBe("desconhecido");
    h.setRunningJobs([
      { id: "agent-real-1", type: "task", status: "running", agentId: "agent-real-1", ownerId: "session-a" },
    ]);
    expect(fleetStates(await h.fleetTool({ op: "status" }))[0]).toBe("rodando");
    const refused = await h.toolCall("task", { agent: "task", task: `Project root: ${fx.meuProjeto}\nTrocar` });
    expect(refused.blocked).toBe(true);
    expect(refused.reason).toContain("rodando");
    h.lifecycle({ id: "agent-real-1", agent: "task", status: "started", parentToolCallId: call.id, index: 0 });
    h.lifecycle({ id: "agent-real-1", agent: "task", status: "completed", parentToolCallId: call.id, index: 0 });
    h.setRunningJobs([]);
    const allowed = await h.toolCall("task", { agent: "task", task: `Project root: ${fx.meuProjeto}\nTrocar` });
    expect(allowed.blocked).toBe(false);
  });

  test("task sem Project root com alvo parado: raiz ativa parada recusa, ativa livre passa, sem saúde pede a linha", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await planAB(h, fx);
    await runTask(h, fx.alpha, "agent-a1", "job-a1", "completed");
    await runTask(h, fx.meuProjeto, "agent-b1", "job-b1", "completed");
    await h.fleetTool({ op: "stop", project: "proj-alpha-zx1" });
    const healthFor = (root: string) => (payload: Record<string, unknown>) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root,
      pinned: false,
    });
    h.setHealthResponder("verdict:health", healthFor(fx.alpha));
    const rootless = await h.toolCall("task", { agent: "task", task: "sem raiz" });
    expect(rootless.blocked).toBe(true);
    expect(rootless.reason).toContain("parado");
    const verifierRootless = await h.toolCall("task", { agent: "verifier", task: "revisa" });
    expect(verifierRootless.blocked).toBe(true);
    const verifierStopped = await h.toolCall("task", { agent: "verifier", task: `Project root: ${fx.alpha}\nrevisa` });
    expect(verifierStopped.blocked).toBe(true);
    expect(verifierStopped.reason).toContain("parado");
    h.setHealthResponder("verdict:health", healthFor(fx.meuProjeto));
    const free = await h.toolCall("task", { agent: "task", task: "sem raiz" });
    expect(free.blocked).toBe(false);
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "bogus",
      root: null,
      pinned: false,
    }));
    const unknown = await h.toolCall("task", { agent: "task", task: "sem raiz" });
    expect(unknown.blocked).toBe(true);
    expect(unknown.reason).toContain("Project root:");
  });

  test("/maestro stop com once não desarma o modo", async () => {
    const fx = makeProjectsFixture();
    const h = harness({ cwd: fx.vault });
    maestroExtension(h.pi);
    await h.start();
    await h.arm("once");
    await planAB(h, fx);
    await runTask(h, fx.alpha, "agent-a1", "job-a1", null);
    await h.command("maestro", "stop");
    expect(h.cancelCalls).toEqual(["job-a1"]);
    expect((await h.toolCall("bash", { command: "x" })).blocked).toBe(true);
    h.lifecycle({ id: "agent-a1", agent: "task", status: "completed" });
  });

  test("write em agent:// de alvo parado (inclusive all) é recusado como o task", async () => {
    const fx = makeProjectsFixture();
    const h = await armedHarness({ cwd: fx.vault });
    await planAB(h, fx);
    await runTask(h, fx.alpha, "agent-a1", "job-a1", "completed");
    await runTask(h, fx.meuProjeto, "agent-b1", "job-b1", "completed");
    await h.fleetTool({ op: "stop", project: "proj-alpha-zx1" });
    const resume = await h.toolCall("write", { path: "agent://agent-a1", content: "continua" });
    expect(resume.blocked).toBe(true);
    expect(resume.reason).toContain("parado");
    const broadcast = await h.toolCall("write", { path: "agent://all", content: "continua" });
    expect(broadcast.blocked).toBe(true);
    expect(broadcast.reason).toContain("parado");
    const other = await h.toolCall("write", { path: "agent://agent-b1", content: "continua" });
    expect(other.blocked).toBe(false);
    const foreign = await h.toolCall("write", { path: "agent://peer-qualquer", content: "oi" });
    expect(foreign.blocked).toBe(false);
  });
});

describe("maestro_git: verdict roots", () => {
  const samePathLoose = (left: string, right: string): boolean =>
    fwd(left).toLowerCase() === fwd(right).toLowerCase();

  test("subpasta acompanhada pendente bloqueia o commit mesmo com a raiz do repo clean", async () => {
    const repo = makeRepo();
    const sub = path.join(repo, "packages", "app");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, "code.ts"), "export const x = 1;\n", "utf8");
    const h = await armedHarness({ cwd: repo });
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: sub,
      pinned: true,
      roots: [{ root: sub, state: "active" }],
    }));
    h.setVerdictResponder((payload) => {
      const root = typeof payload.root === "string" ? payload.root : "";
      if (samePathLoose(root, sub)) {
        return { version: 1, sessionId: payload.sessionId, mode: "on", root: sub, pinned: true, result: "pending", reason: "stub sub pendente", mainReview: false };
      }
      return { version: 1, sessionId: payload.sessionId, mode: "on", root: root || null, pinned: false, result: "clean", reason: "", mainReview: false };
    });
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["packages/app/code.ts"], message: "sub" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("pending");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });

  test("subpasta verificada: paths aprovados da subpasta entram na conferência do commit", async () => {
    const repo = makeRepo();
    const sub = path.join(repo, "packages", "app");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, "code.ts"), "export const x = 1;\n", "utf8");
    const h = await armedHarness({ cwd: repo });
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: sub,
      pinned: true,
      roots: [{ root: sub, state: "active" }],
    }));
    h.setVerdictResponder((payload) => {
      const root = typeof payload.root === "string" ? payload.root : "";
      if (samePathLoose(root, sub)) {
        return { version: 1, sessionId: payload.sessionId, mode: "on", root: sub, pinned: true, result: "verified", reason: "", mainReview: false, paths: ["code.ts"] };
      }
      return { version: 1, sessionId: payload.sessionId, mode: "on", root: root || null, pinned: false, result: "clean", reason: "", mainReview: false };
    });
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["packages/app/code.ts"], message: "sub ok" });
    expect(result.isError).toBe(false);
    expect(result.text).not.toContain("fora da revisão");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).not.toBe(headBefore);
  });

  test("raiz acompanhada contém o repositório: verificada por ela, o commit segue", async () => {
    const repo = makeRepo();
    const parent = path.dirname(repo);
    fs.writeFileSync(path.join(repo, "code.ts"), "export const x = 1;\n", "utf8");
    const h = await armedHarness({ cwd: repo });
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: parent,
      pinned: true,
      roots: [{ root: parent, state: "active" }],
    }));
    h.setVerdictResponder((payload) => {
      const root = typeof payload.root === "string" ? payload.root : "";
      if (samePathLoose(root, parent)) {
        return {
          version: 1,
          sessionId: payload.sessionId,
          mode: "on",
          root: parent,
          pinned: true,
          result: "verified",
          reason: "",
          mainReview: false,
          paths: [`${path.basename(repo)}/code.ts`],
        };
      }
      return { version: 1, sessionId: payload.sessionId, mode: "on", root: root || null, pinned: false, result: "clean", reason: "", mainReview: false };
    });
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["code.ts"], message: "contida" });
    expect(result.isError).toBe(false);
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).not.toBe(headBefore);
  });

  test("verdict antigo sem roots no health: consulta sem root, como na etapa 8", async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, "code.ts"), "export const x = 1;\n", "utf8");
    const h = await armedHarness({ cwd: repo });
    const queriedRoots: unknown[] = [];
    h.setHealthResponder("verdict:health", (payload) => ({
      version: 1,
      sessionId: payload.sessionId,
      mode: "on",
      root: repo,
      pinned: true,
    }));
    h.setVerdictResponder((payload) => {
      queriedRoots.push(payload.root);
      return { version: 1, sessionId: payload.sessionId, mode: "on", root: repo, pinned: true, result: "verified", reason: "", mainReview: false, paths: ["code.ts"] };
    });
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["code.ts"], message: "antigo" });
    expect(result.isError).toBe(false);
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).not.toBe(headBefore);
    expect(queriedRoots.length).toBeGreaterThan(0);
    expect(queriedRoots.every((root) => root === undefined)).toBe(true);
  });
});

describe("composition with the real Verdict", () => {
  const verdictPath = path.resolve(import.meta.dir, "../../omp-verdict/extensions/verdict.ts");

  async function composed(
    order: "maestro-first" | "verdict-first",
    opts: { cwd?: string; verdictFolder?: string | null; chainToolCallInput?: boolean } = {},
  ) {
    const vault = opts.cwd ?? makeVault();
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, "code.ts"), "export const a = 1;\n", "utf8");
    const h = harness({ cwd: vault, chainToolCallInput: opts.chainToolCallInput });
    // Runtime-selected optional module: a static import would fail the whole suite on
    // machines without omp-verdict, while this test must skip instead.
    const verdictModule: unknown = await import(pathToFileURL(verdictPath).href);
    const verdictFactory = recordOf(verdictModule)?.default;
    if (typeof verdictFactory !== "function") throw new Error("verdict.ts has no default factory");
    const loadVerdict = verdictFactory as (pi: ExtensionAPI) => void;
    if (order === "maestro-first") {
      maestroExtension(h.pi);
      loadVerdict(h.pi);
    } else {
      loadVerdict(h.pi);
      maestroExtension(h.pi);
    }
    await h.start();
    await h.command("maestro", "on");
    const folder = opts.verdictFolder === undefined ? repo : opts.verdictFolder;
    await h.command("verdict", folder === null ? "on" : `on "${folder}"`);
    return { h, repo, vault };
  }

  /** Runs the chained before_agent_start handlers in registration order, as the host does. */
  async function chainPrompt(h: { handlers: Map<string, Handler[]>; ctx: unknown }, prompt: string): Promise<string> {
    let blocks: string[] = ["BASE"];
    for (const handler of h.handlers.get("before_agent_start") ?? []) {
      const result = recordOf(await handler({ prompt, systemPrompt: blocks }, h.ctx));
      const next = result?.systemPrompt;
      if (Array.isArray(next)) blocks = next.filter((block): block is string => typeof block === "string");
    }
    return blocks.join("\n");
  }

  function queryOne(h: { queryBus: (sid: string) => unknown[] }): Record<string, unknown> {
    const responses = h.queryBus("session-a");
    expect(responses.length).toBe(1);
    return recordOf(responses[0]) ?? {};
  }

  type ComposedHarness = {
    pi: ExtensionAPI;
    lifecycle: (payload: unknown) => void;
    toolCall: (
      toolName: string,
      input: unknown,
      over?: { ctx?: unknown; id?: string; parentToolCallId?: string },
    ) => Promise<{ blocked: boolean; id: string; reason: string; input: unknown }>;
    toolResult: (toolName: string, id: string, ctx?: unknown, isError?: boolean) => Promise<void>;
    toolResultFleet: (
      toolName: string,
      id: string,
      result: { input?: unknown; content?: unknown; details?: unknown; isError?: boolean },
      ctx?: unknown,
    ) => Promise<void>;
    queryBus: (sid: string, root?: string) => unknown[];
  };

  const emitSubagentEvent = (h: ComposedHarness, id: string, event: unknown): void => {
    const bus: { emit: (channel: string, data: unknown) => void } = h.pi.events;
    bus.emit("task:subagent:event", { id, event });
  };

  /** Executor write as the host delivers it: bus calls around the real write, attributed by the issuing message. */
  function simulateExecutorWrite(
    h: ComposedHarness,
    agentId: string,
    file: string,
    content: string,
  ): void {
    emitSubagentEvent(h, agentId, {
      type: "message_end",
      message: {
        role: "assistant",
        provider: "test",
        model: "openai",
        content: [{ type: "toolCall", id: `${agentId}-write`, name: "write", arguments: { path: file, content } }],
      },
    });
    fs.writeFileSync(file, content, "utf8");
    emitSubagentEvent(h, agentId, {
      type: "tool_execution_end",
      toolName: "write",
      toolCallId: `${agentId}-write`,
      isError: false,
    });
  }

  /** Verifier receipt as the host delivers it: bus calls only, approval bound to the declared write content. */
  function deliverVerifierReceipt(
    h: ComposedHarness,
    parentCallId: string,
    reviewId: string,
    receiptPath: string,
    revision: string,
  ): void {
    h.lifecycle({ id: reviewId, agent: "verifier", status: "started", parentToolCallId: parentCallId, index: 0 });
    emitSubagentEvent(h, reviewId, {
      type: "message_end",
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-5",
        content: [
          {
            type: "toolCall",
            id: `${reviewId}-receipt`,
            name: "write",
            arguments: {
              path: receiptPath,
              content: `${JSON.stringify({ revision, verdict: "pass", checks: ["bun test: 1 pass"] })}\n`,
            },
          },
        ],
      },
    });
    emitSubagentEvent(h, reviewId, {
      type: "tool_execution_end",
      toolName: "write",
      toolCallId: `${reviewId}-receipt`,
      isError: false,
    });
    h.lifecycle({ id: reviewId, agent: "verifier", status: "completed", parentToolCallId: parentCallId, index: 0 });
  }

  /** Executor task settled: attributed write landed and the subagent lifecycle completed. */
  async function runExecutor(
    h: ComposedHarness,
    repo: string,
    label: string,
    file: string,
    content: string,
  ): Promise<void> {
    const taskText = `Project root: ${repo}\nEditar ${label}`;
    const task = await h.toolCall("task", { agent: "task", task: taskText });
    expect(task.blocked, label).toBe(false);
    const agentId = `exec-${label}`;
    h.lifecycle({ id: agentId, agent: "task", status: "started", parentToolCallId: task.id, index: 0 });
    await h.toolResultFleet("task", task.id, {
      input: { agent: "task", task: taskText },
      content: [{ type: "text", text: `Spawned agent \`${agentId}\` (job \`job-${label}\`).` }],
    });
    simulateExecutorWrite(h, agentId, path.join(repo, file), content);
    h.lifecycle({ id: agentId, agent: "task", status: "completed", parentToolCallId: task.id, index: 0 });
  }

  /** Bare delegation that only moves the pinned root (parks the previous one, restores the target). */
  async function switchRoot(h: ComposedHarness, repo: string, label: string): Promise<void> {
    const call = await h.toolCall("task", { agent: "task", task: `Project root: ${repo}\n${label}` });
    expect(call.blocked, label).toBe(false);
  }

  /** Verifier receipt for the root's current revision; asserts the per-root query turns `verified`. */
  async function verifyRoot(
    h: ComposedHarness,
    vault: string,
    repo: string,
    label: string,
    expectedPaths: string[] | null,
  ): Promise<void> {
    const review = await h.toolCall("task", { agent: "verifier", task: `Project root: ${repo}\nRevisar ${label}` });
    expect(review.blocked, label).toBe(false);
    await h.toolResult("task", review.id);
    const stateDir = path.join(vault, ".omp", "verdict", "sessions", "session-a");
    const revision = String(recordOf(JSON.parse(fs.readFileSync(path.join(stateDir, "current.json"), "utf8")))?.revision ?? "");
    expect(revision, label).not.toBe("");
    deliverVerifierReceipt(h, review.id, `review-${label}`, path.join(stateDir, "receipt.json"), revision);
    const q = h.queryBus("session-a", repo).map(recordOf);
    expect(q.length, label).toBe(1);
    expect(q[0]?.result, label).toBe("verified");
    expect(fwd(String(q[0]?.root)), label).toBe(fwd(repo));
    if (expectedPaths) expect(q[0]?.paths, label).toEqual(expectedPaths);
  }

  /** One fleet target settled in-turn: executor task, attributed write, verifier receipt, per-root `verified`. */
  async function approveRoot(
    h: ComposedHarness,
    vault: string,
    repo: string,
    label: string,
  ): Promise<void> {
    await runExecutor(h, repo, label, "code.ts", `export const x = "${label}";\n`);
    const pending = h.queryBus("session-a", repo).map(recordOf);
    expect(pending.length, label).toBe(1);
    expect(pending[0]?.result, label).toBe("pending");
    expect(Number(pending[0]?.changes), label).toBeGreaterThan(0);
    await verifyRoot(h, vault, repo, label, ["code.ts"]);
  }

  test.skipIf(!fs.existsSync(verdictPath))("both protocols chain in either load order", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      const { h } = await composed(order);
      let blocks: string[] = ["BASE"];
      const startHandlers = h.handlers.get("before_agent_start") ?? [];
      for (const handler of startHandlers) {
        const result = recordOf(await handler({ prompt: "work", systemPrompt: blocks }, h.ctx));
        const next = result?.systemPrompt;
        if (Array.isArray(next)) blocks = next.filter((block): block is string => typeof block === "string");
      }
      const joined = blocks.join("\n");
      expect(blocks[0], order).toBe("BASE");
      expect(joined, order).toContain("VERDICT GATE ACTIVE");
      expect(joined, order).toContain("MAESTRO ACTIVE");
    }
  }, 30000);

  test.skipIf(!fs.existsSync(verdictPath))("health answers for the same session in either load order: maestro root null, verdict root pinned", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      const { h, repo } = await composed(order);
      const mine = h.healthBus("maestro:health", "session-a").map(recordOf);
      expect(mine.length, order).toBe(1);
      expect(mine[0]?.version, order).toBe(1);
      expect(mine[0]?.sessionId, order).toBe("session-a");
      expect(mine[0]?.mode, order).toBe("on");
      expect(mine[0]?.root, order).toBeNull();
      expect(mine[0]?.pinned, order).toBe(false);
      const theirs = h.healthBus("verdict:health", "session-a").map(recordOf);
      expect(theirs.length, order).toBe(1);
      expect(theirs[0]?.version, order).toBe(1);
      expect(theirs[0]?.sessionId, order).toBe("session-a");
      expect(theirs[0]?.mode, order).toBe("on");
      expect(fwd(String(theirs[0]?.root)), order).toBe(fwd(repo));
      expect(theirs[0]?.pinned, order).toBe(true);
      expect(h.healthBus("maestro:health", "outra-sessao"), order).toEqual([]);
      expect(h.healthBus("verdict:health", "outra-sessao"), order).toEqual([]);
    }
  }, 30000);

  test.skipIf(!fs.existsSync(verdictPath))("a maestro-blocked code write creates no verdict change; task passes", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      const { h, repo } = await composed(order);
      const write = await h.toolCall("write", { path: path.join(repo, "code.ts"), content: "hacked\n" });
      expect(write.blocked, order).toBe(true);
      const responses = h.queryBus("session-a");
      expect(responses.length, order).toBe(1);
      expect(recordOf(responses[0])?.changes, order).toBe(0);
      const task = await h.toolCall("task", { agent: "task", task: "work" });
      expect(task.blocked, order).toBe(false);
    }
  }, 30000);

  test.skipIf(!fs.existsSync(verdictPath))("real Verdict: a change before execution makes the re-query answer pending and aborts", async () => {
    const { h, repo } = await composed("maestro-first");
    // Clean repo at the first gate query ("sem aprovação" warning path); an unattributed
    // write lands right after that first verdict:query answer (real bus event, listener
    // registered after the Verdict's own), so the fresh re-query before executing stays
    // pending (no confirmed author, no single technical review requested yet).
    expect(git(repo, ["add", "code.ts"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "add code"]).code).toBe(0);
    let queries = 0;
    const off = h.pi.events.on("verdict:query", () => {
      queries += 1;
      if (queries === 1) fs.appendFileSync(path.join(repo, "code.ts"), "during\n", "utf8");
    });
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["code.ts"], message: "work" });
    if (typeof off === "function") off();
    expect(result.isError).toBe(true);
    expect(result.text).toContain("pending");
    expect(result.text).toContain("Nothing was executed");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  }, 30000);

  test.skipIf(!fs.existsSync(verdictPath))("name-only prompt in the vault: the suggestion becomes the pinned root via the task line, and the executor edit is swept in that project with no question", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      const fx = makeProjectsFixture();
      const { h } = await composed(order, { cwd: fx.vault, verdictFolder: null });
      const prompt = "continue o proj-alpha-zx1";
      expect(prompt, order).not.toContain(fx.alpha);
      expect(prompt, order).not.toContain(fx.vault);
      const joined = await chainPrompt(h, prompt);
      expect(joined, order).toContain("VERDICT GATE ACTIVE");
      expect(joined, order).toContain("MAESTRO ACTIVE");
      expect(joined, order).toContain(`Project root: ${fx.alpha}`);
      expect(joined, order).not.toContain(`Project root: ${fx.vault}`);

      const bare = await h.toolCall("task", { agent: "task", task: "Editar o projeto" });
      expect(bare.blocked, order).toBe(true);
      expect(bare.reason, order).toContain("Project root:");
      let q = queryOne(h);
      expect(q.root, order).toBeNull();
      expect(q.pinned, order).toBe(false);

      const task = await h.toolCall("task", { agent: "task", task: `Project root: ${fx.alpha}\nEditar secret.txt` });
      expect(task.blocked, order).toBe(false);
      q = queryOne(h);
      expect(q.version, order).toBe(1);
      expect(q.sessionId, order).toBe("session-a");
      expect(fwd(String(q.root)), order).toBe(fwd(fx.alpha));
      expect(q.pinned, order).toBe(true);
      expect(q.changes, order).toBe(0);

      const subCtx = h.makeCtx({ agentKind: "sub", cwd: fx.alpha, parentId: "session-a" });
      const edit = await h.toolCall("write", { path: path.join(fx.alpha, "secret.txt"), content: "editado\n" }, { ctx: subCtx });
      expect(edit.blocked, order).toBe(false);
      // toolCall runs only the handlers; the fs write is the executed tool's effect, swept by the next query.
      fs.appendFileSync(path.join(fx.alpha, "secret.txt"), "editado pelo executor\n", "utf8");
      q = queryOne(h);
      expect(fwd(String(q.root)), order).toBe(fwd(fx.alpha));
      expect(q.pinned, order).toBe(true);
      const swept = Number(q.changes);
      expect(swept, order).toBeGreaterThan(0);

      fs.writeFileSync(path.join(fx.vault, "nota.md"), "nota\n", "utf8");
      q = queryOne(h);
      expect(Number(q.changes), order).toBe(swept);
    }
  }, 30000);

  test.skipIf(!fs.existsSync(verdictPath))("manually pinned destination is not replaced by a divergent name-only candidate", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      const fx = makeProjectsFixture();
      const { h, repo } = await composed(order, { cwd: fx.vault });
      const joined = await chainPrompt(h, "continue o proj-alpha-zx1");
      expect(joined, order).toContain("already pinned");
      expect(joined, order).toContain(repo);
      expect(joined, order).not.toContain(`Project root: ${fx.alpha}`);
      const located = await h.locateTool({ name: "proj-alpha-zx1" });
      expect(located.text, order).toContain("already pinned");
      expect(located.text, order).not.toContain(`Project root: ${fx.alpha}`);
      const task = await h.toolCall("task", { agent: "task", task: "Trabalhar no destino fixado" });
      expect(task.blocked, order).toBe(false);
      const q = queryOne(h);
      expect(fwd(String(q.root)), order).toBe(fwd(repo));
      expect(q.pinned, order).toBe(true);
    }
  }, 30000);

  test.skipIf(!fs.existsSync(verdictPath))("mixed verifier + marked executor batch is refused before dispatch in either load order and either input-delivery model", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      for (const chained of [true, false]) {
        const { h, repo } = await composed(order, { verdictFolder: null, chainToolCallInput: chained });
        const input = {
          context: "round background",
          wake: "each" as const,
          tasks: [
            { name: "Scan", task: `Project root: ${repo}\nMaestro route: bulk-read\nMap the repo.`, solutionSpace: "open" },
            { name: "Verify", agent: "verifier", task: `Project root: ${repo}\nReview the current change.`, solutionSpace: "open" },
          ],
        };
        const result = await h.toolCall("task", input);
        const label = `${order} chained=${chained}`;
        expect(result.blocked, label).toBe(true);
        expect(result.reason, label).toContain("separate task call");
      }
    }
  }, 60000);

  test.skipIf(!fs.existsSync(verdictPath))("pure routed executor batch and lone verifier compose in either load order and either input-delivery model", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      for (const chained of [true, false]) {
        const { h, repo } = await composed(order, { chainToolCallInput: chained });
        fs.writeFileSync(path.join(repo, "ref-modelo.ts"), "export const m = 1;\n", "utf8");
        const bulkTask = `Project root: ${repo}\nMaestro route: bulk-read\nMap the repo for the focused question.`;
        const genTask = `Project root: ${repo}\nMaestro route: code-write\nReference: ref-modelo.ts\nGenerate following the reference.`;
        const batch = await h.toolCall("task", {
          context: "round background",
          wake: "each" as const,
          tasks: [
            { name: "Scan", task: bulkTask, solutionSpace: "open" },
            { name: "Gen", task: genTask, solutionSpace: "given" },
          ],
        });
        const label = `${order} chained=${chained}`;
        expect(batch.blocked, label).toBe(false);
        const items = Array.isArray(recordOf(batch.input)?.tasks) ? (recordOf(batch.input)?.tasks as unknown[]) : [];
        expect(recordOf(items[0])?.agent, label).toBe("scout");
        expect(recordOf(items[0])?.task, label).toBe(bulkTask);
        expect(recordOf(items[1])?.agent, label).toBe("sonic");
        expect(recordOf(items[1])?.task, label).toBe(genTask);
        const q = queryOne(h);
        expect(fwd(String(q.root)), label).toBe(fwd(repo));
        expect(q.pinned, label).toBe(true);

        const lone = await h.toolCall("task", { agent: "verifier", task: `Project root: ${repo}\nReview the current change.` });
        expect(lone.blocked, label).toBe(false);
        const loneOut = recordOf(lone.input);
        expect(loneOut?.agent, label).toBe("verifier");
        expect(String(loneOut?.task ?? ""), label).toContain("Verdict owner:");
      }
    }
  }, 60000);

  test.skipIf(!fs.existsSync(verdictPath))("once with an unattributed change: pending until the single technical review is solicited at turn end, publishing barred, terminal once the second stop disarms without asking the user", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      const { h, repo } = await composed(order);
      await h.command("maestro", "once");
      const delegated = await h.toolCall("task", { agent: "task", task: "work" });
      expect(delegated.blocked, order).toBe(false);
      await h.toolResult("task", delegated.id);
      fs.appendFileSync(path.join(repo, "code.ts"), "externo\n", "utf8");
      let q = queryOne(h);
      expect(q.result, order).toBe("pending");
      expect(fwd(String(q.root)), order).toBe(fwd(repo));
      expect(q.pinned, order).toBe(true);
      expect(Number(q.changes), order).toBeGreaterThan(0);

      const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
      const publish = await h.gitTool({ op: "commit", cwd: repo, paths: ["code.ts"], message: "work" });
      expect(publish.isError, order).toBe(true);
      expect(publish.text, order).toContain("pending");
      expect(publish.text, order).toContain("nothing was executed");
      expect(git(repo, ["rev-parse", "HEAD"]).stdout, order).toBe(headBefore);

      // First stop: the single technical review goes back to the model, never to a human dialog.
      await h.stop();
      // Second stop: terminal unverified, no insistence; once sees it settled and disarms.
      await h.stop();
      q = queryOne(h);
      expect(q.result, order).toBe("unverified");
      const after = await h.gitTool({ op: "commit", cwd: repo, paths: ["code.ts"], message: "work" });
      expect(after.isError, order).toBe(true);
      expect(after.text, order).toContain("off");
      const next = await h.toolCall("task", { agent: "task", task: "continuar" });
      expect(next.blocked, order).toBe(false);
    }
  }, 30000);

  // Written for the multi-root Verdict contract (verdict:query with `root`, pinnedBy,
  // verdict:health roots): A reaches `verified`, B stays `pending` -- publishing follows
  // per root.
  test.skipIf(!fs.existsSync(verdictPath))("fleet por raiz: commit em A aprovada segue e em B pendente é recusado, nas duas ordens", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      const vault = makeVault();
      const repoA = makeRepo();
      const repoB = makeRepo();
      for (const repo of [repoA, repoB]) fs.writeFileSync(path.join(repo, "code.ts"), "export const x = 1;\n", "utf8");
      const { h } = await composed(order, { cwd: vault, verdictFolder: null });
      const plan = await h.fleetTool({
        op: "plan",
        targets: [
          { project: repoA, goal: "aprovada" },
          { project: repoB, goal: "pendente" },
        ],
      });
      expect(plan.isError, order).toBe(false);

      // A: attributed executor change, then the single technical review settles it.
      await approveRoot(h, vault, repoA, "A");
      await h.stop();
      const qA = h.queryBus("session-a", repoA).map(recordOf);
      expect(qA.length, order).toBe(1);
      expect(qA[0]?.result, order).toBe("verified");
      expect(fwd(String(qA[0]?.root)), order).toBe(fwd(repoA));

      // B: change with no confirmed author after its root is tracked -- pending.
      const taskB = await h.toolCall("task", { agent: "task", task: `Project root: ${repoB}\nEditar B` });
      expect(taskB.blocked, order).toBe(false);
      fs.appendFileSync(path.join(repoB, "code.ts"), "externo\n", "utf8");
      const qB = h.queryBus("session-a", repoB).map(recordOf);
      expect(qB.length, order).toBe(1);
      expect(qB[0]?.result, order).toBe("pending");
      expect(fwd(String(qB[0]?.root)), order).toBe(fwd(repoB));

      const headA = git(repoA, ["rev-parse", "HEAD"]).stdout;
      const headB = git(repoB, ["rev-parse", "HEAD"]).stdout;
      const commitA = await h.gitTool({ op: "commit", cwd: repoA, paths: ["code.ts"], message: "a" });
      expect(commitA.isError, order).toBe(false);
      expect(git(repoA, ["rev-parse", "HEAD"]).stdout, order).not.toBe(headA);
      const commitB = await h.gitTool({ op: "commit", cwd: repoB, paths: ["code.ts"], message: "b" });
      expect(commitB.isError, order).toBe(true);
      expect(commitB.text, order).toContain("pending");
      expect(git(repoB, ["rev-parse", "HEAD"]).stdout, order).toBe(headB);
    }
  }, 60000);

  test.skipIf(!fs.existsSync(verdictPath))("fleet ponta a ponta sem encerrar o turno: plano A+B, task e verifier em A, troca para B sem session_stop, task e verifier em B, commits em A e B aceitos, nas duas ordens", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      const vault = makeVault();
      const repoA = makeRepo();
      const repoB = makeRepo();
      for (const repo of [repoA, repoB]) fs.writeFileSync(path.join(repo, "code.ts"), "export const x = 1;\n", "utf8");
      const { h } = await composed(order, { cwd: vault, verdictFolder: null });
      const plan = await h.fleetTool({
        op: "plan",
        targets: [
          { project: repoA, goal: "aprovada" },
          { project: repoB, goal: "aprovada" },
        ],
      });
      expect(plan.isError, order).toBe(false);

      await approveRoot(h, vault, repoA, "A");
      // No session_stop between A's receipt approval and the switch: the turn never ended.
      await approveRoot(h, vault, repoB, "B");

      const qA = h.queryBus("session-a", repoA).map(recordOf);
      expect(qA.length, order).toBe(1);
      expect(qA[0]?.result, order).toBe("verified");
      expect(qA[0]?.paths, order).toEqual(["code.ts"]);

      const headA = git(repoA, ["rev-parse", "HEAD"]).stdout;
      const headB = git(repoB, ["rev-parse", "HEAD"]).stdout;
      const commitA = await h.gitTool({ op: "commit", cwd: repoA, paths: ["code.ts"], message: "a" });
      expect(commitA.isError, order).toBe(false);
      expect(git(repoA, ["rev-parse", "HEAD"]).stdout, order).not.toBe(headA);
      const commitB = await h.gitTool({ op: "commit", cwd: repoB, paths: ["code.ts"], message: "b" });
      expect(commitB.isError, order).toBe(false);
      expect(git(repoB, ["rev-parse", "HEAD"]).stdout, order).not.toBe(headB);
    }
  }, 60000);

  test.skipIf(!fs.existsSync(verdictPath))("fleet: A muda no disco depois da troca para B; commit em A recusado e em B aceito, nas duas ordens", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      const vault = makeVault();
      const repoA = makeRepo();
      const repoB = makeRepo();
      for (const repo of [repoA, repoB]) fs.writeFileSync(path.join(repo, "code.ts"), "export const x = 1;\n", "utf8");
      const { h } = await composed(order, { cwd: vault, verdictFolder: null });
      const plan = await h.fleetTool({
        op: "plan",
        targets: [
          { project: repoA, goal: "aprovada" },
          { project: repoB, goal: "aprovada" },
        ],
      });
      expect(plan.isError, order).toBe(false);

      await approveRoot(h, vault, repoA, "A");
      await approveRoot(h, vault, repoB, "B");
      // Drift on A's disk after the switch: A's approval no longer matches its tree.
      fs.appendFileSync(path.join(repoA, "code.ts"), "drift externo\n", "utf8");
      const qA = h.queryBus("session-a", repoA).map(recordOf);
      expect(qA.length, order).toBe(1);
      expect(qA[0]?.result, order).not.toBe("verified");

      const headA = git(repoA, ["rev-parse", "HEAD"]).stdout;
      const headB = git(repoB, ["rev-parse", "HEAD"]).stdout;
      const commitA = await h.gitTool({ op: "commit", cwd: repoA, paths: ["code.ts"], message: "a" });
      expect(commitA.isError, order).toBe(true);
      expect(git(repoA, ["rev-parse", "HEAD"]).stdout, order).toBe(headA);
      const commitB = await h.gitTool({ op: "commit", cwd: repoB, paths: ["code.ts"], message: "b" });
      expect(commitB.isError, order).toBe(false);
      expect(git(repoB, ["rev-parse", "HEAD"]).stdout, order).not.toBe(headB);
    }
  }, 60000);

  test.skipIf(!fs.existsSync(verdictPath))("nested: alteração não revisada em pkg/s.ts recusa o commit da raiz e revisada aceita, nas duas ordens de declaração", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      for (const trackOrder of ["root-first", "pkg-first"] as const) {
        const label = `${order}/${trackOrder}`;
        const vault = makeVault();
        const repo = makeRepo();
        const pkg = path.join(repo, "pkg");
        fs.mkdirSync(pkg, { recursive: true });
        fs.writeFileSync(path.join(pkg, "s.ts"), "seed\n", "utf8");
        const { h } = await composed(order, { cwd: vault, verdictFolder: null });

        if (trackOrder === "root-first") {
          // R já acompanhada e aprovada: declarar R/pkg resolve para a própria R (sem raiz separada).
          await approveRoot(h, vault, repo, "R");
          await runExecutor(h, pkg, "pkg", "s.ts", "export const s = 1;\n");
        } else {
          // R/pkg primeiro, R depois: aí sim há duas raízes acompanhadas (pacote guardado pendente).
          await runExecutor(h, pkg, "pkg", "s.ts", "export const s = 1;\n");
          await switchRoot(h, repo, "Ativar R");
        }
        expect(fwd(String(queryOne(h).root)), label).toBe(fwd(repo));

        const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
        const refused = await h.gitTool({ op: "commit", cwd: repo, paths: ["pkg/s.ts"], message: "pkg sem revisão" });
        expect(refused.isError, label).toBe(true);
        expect(refused.text, label).toContain("pending");
        expect(git(repo, ["rev-parse", "HEAD"]).stdout, label).toBe(headBefore);

        // Revisada aceita: na raiz resolvida (root-first) ou na raiz do pacote (pkg-first).
        if (trackOrder === "root-first") {
          await verifyRoot(h, vault, repo, "pkgrev", null);
        } else {
          await switchRoot(h, pkg, "Aprovar pacote");
          await verifyRoot(h, vault, pkg, "pkg", ["s.ts"]);
          await switchRoot(h, repo, "Voltar para R");
        }
        const accepted = await h.gitTool({ op: "commit", cwd: repo, paths: ["pkg/s.ts"], message: "pkg aprovado" });
        expect(accepted.isError, label).toBe(false);
        expect(git(repo, ["rev-parse", "HEAD"]).stdout, label).not.toBe(headBefore);
      }
    }
  }, 60000);

  test.skipIf(!fs.existsSync(verdictPath))("maestro once: A guardada pendente e B aprovada — permanece armado no stop, nas duas ordens", async () => {
    for (const order of ["maestro-first", "verdict-first"] as const) {
      const vault = makeVault();
      const repoA = makeRepo();
      const repoB = makeRepo();
      for (const repo of [repoA, repoB]) fs.writeFileSync(path.join(repo, "code.ts"), "export const x = 1;\n", "utf8");
      const { h } = await composed(order, { cwd: vault, verdictFolder: null });
      await h.command("maestro", "once");

      // A: mudança atribuída sem revisão; a troca para B a guarda pendente. B é aprovada.
      await runExecutor(h, repoA, "A", "code.ts", `export const x = "A";\n`);
      const qA = h.queryBus("session-a", repoA).map(recordOf);
      expect(qA.length, order).toBe(1);
      expect(qA[0]?.result, order).toBe("pending");
      await approveRoot(h, vault, repoB, "B");

      const stopped = await h.stop();
      const blocks = stopped.map(recordOf).filter((result) => result?.decision === "block");
      expect(blocks.length, order).toBeGreaterThan(0);
      expect(blocks.map((result) => String(result?.reason ?? "")).join("\n"), order).toContain(repoA);
      // O `once` não desarma como se estivesse tudo aprovado: execução direta segue bloqueada.
      expect((await h.toolCall("bash", { command: "x" })).blocked, order).toBe(true);

      // Sanidade: aprovando a A guardada, o próximo stop desarma o `once`.
      await switchRoot(h, repoA, "Aprovar A guardada");
      await verifyRoot(h, vault, repoA, "A", ["code.ts"]);
      await h.stop();
      expect((await h.toolCall("bash", { command: "x" })).blocked, order).toBe(false);
    }
  }, 60000);
});
