import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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

function makeVault(): string {
  const dir = tempDir("maestro-vault-");
  fs.mkdirSync(path.join(dir, ".obsidian"), { recursive: true });
  return dir;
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
  let confirmAnswer = true;
  let confirmHook: (() => void) | null = null;
  const confirmCalls: { title: string; message: string }[] = [];
  let selectAnswer: string | undefined;
  let selectHook: (() => void) | null = null;
  const selectCalls: { title: string; options: { label: string; description?: string }[] }[] = [];
  let ghResult: ExecResult = { stdout: "https://example.invalid/pr/1\n", stderr: "", code: 0 };
  let verdictResponder: ((payload: Record<string, unknown>) => Record<string, unknown> | null) | null = null;
  let responderRegistered = false;
  let callSeq = 0;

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
    zod: { object: () => ({}), string: () => chain(), enum: () => chain(), array: () => chain() },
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
      confirm: async (title: string, message: string) => {
        confirmCalls.push({ title, message });
        confirmHook?.();
        return confirmAnswer;
      },
      select: async (title: string, options: { label: string; description?: string }[]) => {
        selectCalls.push({ title, options });
        selectHook?.();
        return selectAnswer;
      },
      notify: (message: string) => notices.push(message),
      setStatus: (key: string, value: string) => statuses.set(key, value),
    },
    sessionManager: { getSessionId: () => over.sessionId ?? sessionId, getBranch: () => entries },
    getAsyncJobSnapshot: () => ({ running: runningJobs, recent: [], delivery: {} }),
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
  });

  return {
    pi: pi as unknown as ExtensionAPI,
    ctx: defaultCtx,
    makeCtx,
    cwd,
    entries,
    notices,
    statuses,
    execCalls,
    confirmCalls,
    selectCalls,
    tools,
    handlers,
    emit,
    setSessionId: (id: string) => {
      sessionId = id;
    },
    setRunningJobs: (jobs: unknown[]) => {
      runningJobs = jobs;
    },
    setConfirmAnswer: (value: boolean) => {
      confirmAnswer = value;
    },
    setConfirmHook: (hook: (() => void) | null) => {
      confirmHook = hook;
    },
    setSelectAnswer: (value: string | undefined) => {
      selectAnswer = value;
    },
    setSelectHook: (hook: (() => void) | null) => {
      selectHook = hook;
    },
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
    queryBus: (sid: string): unknown[] => {
      const responses: unknown[] = [];
      busEmit("verdict:query", { version: 1, sessionId: sid, respond: (status: unknown) => responses.push(status) });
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
    ): Promise<{ blocked: boolean; id: string; reason: string }> => {
      const id = over.id ?? `call-${++callSeq}`;
      const event: Record<string, unknown> = { toolName, input, toolCallId: id };
      if (over.parentToolCallId) event.parentToolCallId = over.parentToolCallId;
      const results = await emit("tool_call", event, over.ctx ?? defaultCtx);
      const blockedResult = results.map(recordOf).find((result) => result?.block === true);
      return { blocked: Boolean(blockedResult), id, reason: typeof blockedResult?.reason === "string" ? blockedResult.reason : "" };
    },
    toolResult: async (toolName: string, id: string, ctx: unknown = defaultCtx, isError = false) => {
      await emit("tool_result", { toolName, input: {}, toolCallId: id, isError }, ctx);
    },
    gitTool: async (params: unknown, ctx: unknown = defaultCtx): Promise<{ text: string; isError: boolean }> => {
      const tool = tools.get("maestro_git")!;
      const body = recordOf(await tool.execute("git-call", params, undefined, undefined, ctx));
      const first = Array.isArray(body?.content) ? recordOf(body.content[0]) : undefined;
      return { text: typeof first?.text === "string" ? first.text : "", isError: body?.isError === true };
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
    for (const tool of ["task", "wait", "ask", "todo", "context_notes", "recall", "retain", "reflect", "web_search", "maestro_git"]) {
      expect((await h.toolCall(tool, {})).blocked, tool).toBe(false);
    }
  });

  test("maestro_git is registered as a top-level (essential) tool", async () => {
    const h = harness();
    maestroExtension(h.pi);
    const def = recordOf(h.tools.get("maestro_git"));
    expect(def?.loadMode).toBe("essential");
  });

  test("bash tool-command form is blocked; the direct maestro_git call reaches execute and confirmation", async () => {
    const repo = makeRepo();
    const h = await armedHarness({ cwd: repo });
    fs.appendFileSync(path.join(repo, "a.txt"), "direct\n", "utf8");
    const judged = await h.toolCall("bash", { command: `maestro_git -j '{"op":"status","cwd":"${fwd(repo)}"}'` });
    expect(judged.blocked).toBe(true);
    expect(judged.reason).toContain("maestro_git directly");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "direct" });
    expect(result.isError).toBe(false);
    expect(h.confirmCalls.length).toBe(1);
    expect(h.confirmCalls[0].title).toContain("confirmar commit");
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
    const off = harness();
    maestroExtension(off.pi);
    await off.start();
    const offResults = await off.emit("before_agent_start", { prompt: "hi", systemPrompt: ["BASE"] });
    expect(offResults[0]).toBeUndefined();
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
    expect(h.confirmCalls.length).toBe(0);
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

  test("branch creates and switches after confirmation", async () => {
    const { h, repo } = await gitHarness();
    const result = await h.gitTool({ op: "branch", cwd: repo, branch: "feature-x" });
    expect(result.isError).toBe(false);
    expect(git(repo, ["branch", "--show-current"]).stdout.trim()).toBe("feature-x");
    expect(h.confirmCalls.length).toBe(1);
    expect(h.confirmCalls[0].message).toContain("Repositório:");
    expect(h.confirmCalls[0].message).toContain("feature-x");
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

  test("pr runs gh with argv, title, body and base; no shell", async () => {
    const { h, repo } = await gitHarness();
    const result = await h.gitTool({ op: "pr", cwd: repo, title: "My PR", body: "Body text", base: "main" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("https://example.invalid/pr/1");
    const ghCall = h.execCalls.find((call) => call.command === "gh");
    expect(ghCall?.args).toEqual(["pr", "create", "--title", "My PR", "--body", "Body text", "--base", "main"]);

    const missing = await h.gitTool({ op: "pr", cwd: repo, title: "Only title", base: "main" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("title and a body");
  });

  test("pathspec magic and directories are refused; the confirm lists real files", async () => {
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
    expect(h.confirmCalls.length).toBe(0);
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).not.toContain("alien");

    fs.appendFileSync(path.join(repo, "a.txt"), "real\n", "utf8");
    const ok = await h.gitTool({ op: "commit", cwd: repo, paths: ["./a.txt"], message: "real" });
    expect(ok.isError).toBe(false);
    expect(h.confirmCalls[0].message).toContain("Arquivos: a.txt");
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
    expect(h.confirmCalls[0].message).toContain("Arquivos: src/[id].ts");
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
    expect(h.confirmCalls.length).toBe(0);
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

  test("merge in progress refuses the commit before any question", async () => {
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
    expect(h.confirmCalls.length).toBe(0);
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
    expect(rebase.h.confirmCalls.length).toBe(0);
    expect(git(rebase.repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);

    const detached = await gitHarness();
    expect(git(detached.repo, ["checkout", "-q", "--detach", "HEAD"]).code).toBe(0);
    fs.appendFileSync(path.join(detached.repo, "a.txt"), "more\n", "utf8");
    const refused2 = await detached.h.gitTool({ op: "commit", cwd: detached.repo, paths: ["a.txt"], message: "x" });
    expect(refused2.isError).toBe(true);
    expect(refused2.text).toContain("destacado");
  });

  test("prepared descendant outside the request refuses before the question", async () => {
    const { h, repo } = await gitHarness();
    fs.rmSync(path.join(repo, "a.txt"));
    fs.mkdirSync(path.join(repo, "a.txt"), { recursive: true });
    fs.writeFileSync(path.join(repo, "a.txt", "b"), "b\n", "utf8");
    expect(git(repo, ["add", "a.txt/b"]).code).toBe(0);
    fs.rmSync(path.join(repo, "a.txt", "b"));
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "x" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("a.txt/b");
    expect(h.confirmCalls.length).toBe(0);
    expect(git(repo, ["ls-files", "--error-unmatch", "a.txt/b"]).code).toBe(0);
  });

  test("prepared ancestor outside the request refuses before the question", async () => {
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
    expect(h.confirmCalls.length).toBe(0);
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

  test("refused without UI and when the operator declines", async () => {
    const { h, repo } = await gitHarness();
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const noUiCtx = h.makeCtx({ hasUI: false });
    fs.appendFileSync(path.join(repo, "a.txt"), "x\n", "utf8");
    const noUi = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "x" }, noUiCtx);
    expect(noUi.isError).toBe(true);
    expect(noUi.text).toContain("no UI");

    h.setConfirmAnswer(false);
    const declined = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "x" });
    expect(declined.isError).toBe(true);
    expect(declined.text).toContain("declined");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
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

  test("verdict states gate commit: blocked states refuse without asking, others warn", async () => {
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
      expect(h.confirmCalls.length, result).toBe(0);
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
      expect(h.confirmCalls.length, scenario.name).toBe(1);
      expect(h.confirmCalls[0].message, scenario.name).toContain(scenario.warn);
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
    expect(h.confirmCalls[0].message).toContain("sem aprovação do Verdict");
    expect(h.confirmCalls[0].message).toContain("outro root");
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
        expect(h.confirmCalls.length, scenario.name).toBe(0);
        expect(git(repo, ["rev-parse", "HEAD"]).stdout, scenario.name).toBe(headBefore);
      } else {
        expect(h.confirmCalls.length, scenario.name).toBe(1);
        expect(h.confirmCalls[0].message, scenario.name).toContain(scenario.warn);
      }
    }
  });

  test("a verdict state change during confirmation stops the commit", async () => {
    const { h, repo } = await gitHarness();
    let result = "verified";
    h.setVerdictResponder((payload) => ({
      version: 1, sessionId: payload.sessionId, mode: "on", root: repo, result,
      reason: "stub", changes: 1, authors: [], verifier: null, reviewer: null, independent: false,
    }));
    h.setConfirmHook(() => {
      result = "pending";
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
) {
  const repo = makeRepo();
  const h = await armedHarness({ cwd: repo });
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
      independent: false,
      ...(paths ? { paths } : {}),
      ...(revision ? { revision } : {}),
    };
  });
  return { h, repo };
}

describe("maestro_git: approved paths", () => {
  test("all requested approved (deletion included) commits with the single plain confirmation", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt", "deleted.txt"]);
    fs.writeFileSync(path.join(repo, "deleted.txt"), "gone\n", "utf8");
    expect(git(repo, ["add", "deleted.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "add deleted"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.rmSync(path.join(repo, "deleted.txt"));
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "deleted.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(h.selectCalls.length).toBe(0);
    expect(h.confirmCalls.length).toBe(1);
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
    expect(h.selectCalls.length).toBe(0);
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
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const line = (h.confirmCalls.at(-1)?.message ?? "").split("\n").find((entry) => entry.startsWith(short)) ?? "";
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
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const line = (h.confirmCalls.at(-1)?.message ?? "").split("\n").find((entry) => entry.startsWith(short)) ?? "";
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
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const context = h.confirmCalls.at(-1)?.message ?? "";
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
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const line = (h.confirmCalls.at(-1)?.message ?? "").split("\n").find((entry) => entry.startsWith(short)) ?? "";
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
    const pr = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(pr.isError).toBe(false);
    const line = (h.confirmCalls.at(-1)?.message ?? "").split("\n").find((entry) => entry.startsWith(short)) ?? "";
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
    expect(h.selectCalls.length).toBe(0);
    expect(h.confirmCalls[0].message).toContain("verified");
  });

  test("subdir root: file outside the root goes to the unapproved group and opens the choice", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["y.txt"], (dir) => path.join(dir, "sub"));
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    fs.writeFileSync(path.join(repo, "sub", "y.txt"), "why\n", "utf8");
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    h.setSelectAnswer("Commitar só os aprovados");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["sub/y.txt", "a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(h.selectCalls.length).toBe(1);
    expect(h.selectCalls[0].options.map((option) => option.label)).toContain("Commitar só os aprovados");
    const shown = h.selectCalls[0].options.map((option) => option.description ?? "").join("\n");
    expect(shown).toContain("sub/y.txt");
    expect(shown).toContain("Fora da revisão do Verdict:");
    expect(shown).toContain("a.txt");
    const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("sub/y.txt");
    expect(committed).not.toContain("\na.txt");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).not.toBe(headBefore);
  });

  test("subdir root: commit entirely inside the root stays a plain confirmation", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["y.txt"], (dir) => path.join(dir, "sub"));
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    fs.writeFileSync(path.join(repo, "sub", "y.txt"), "why\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["sub/y.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(h.selectCalls.length).toBe(0);
    expect(h.confirmCalls.length).toBe(1);
    expect(h.confirmCalls[0].message).toContain("verified apenas para");
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("sub/y.txt");
  });

  test("parent root: repo file outside the approved list opens the choice", async () => {
    const { h, repo } = await verifiedRepoHarness(
      () => [`${path.basename(repo)}/a.txt`],
      (dir) => path.dirname(dir),
    );
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    h.setSelectAnswer("Commitar só os aprovados");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(h.selectCalls.length).toBe(1);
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
    expect(h.selectCalls.length).toBe(0);
    expect(h.confirmCalls.length).toBe(1);
    expect(h.confirmCalls[0].message).toContain("sem aprovação do Verdict");
    expect(h.confirmCalls[0].message).toContain("outro root");
  });

  test("some unapproved: grouped question, 'só os aprovados' commits only those", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    h.setSelectAnswer("Commitar só os aprovados");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(h.confirmCalls.length).toBe(0);
    expect(h.selectCalls.length).toBe(1);
    const shown = `${h.selectCalls[0].title}\n${h.selectCalls[0].options.map((option) => option.description ?? "").join("\n")}`;
    expect(shown).toContain("Arquivos aprovados:");
    expect(shown).toContain("Fora da revisão do Verdict:");
    expect(shown).toContain("a.txt");
    expect(shown).toContain("b.txt");
    expect(h.selectCalls[0].options.map((option) => option.label)).toEqual([
      "Commitar só os aprovados",
      "Commitar todos",
      "Cancelar",
    ]);
    const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("a.txt");
    expect(committed).not.toContain("b.txt");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("b.txt");
  });

  test("some unapproved: 'todos' commits all; cancel and closed dialog commit nothing", async () => {
    const all = await verifiedRepoHarness(() => ["a.txt"]);
    fs.appendFileSync(path.join(all.repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(all.repo, "b.txt"), "bee\n", "utf8");
    all.h.setSelectAnswer("Commitar todos");
    const todos = await all.h.gitTool({ op: "commit", cwd: all.repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(todos.isError).toBe(false);
    const committed = git(all.repo, ["show", "--name-only", "--format=", "HEAD"]).stdout;
    expect(committed).toContain("a.txt");
    expect(committed).toContain("b.txt");

    const cancelled = await verifiedRepoHarness(() => ["a.txt"]);
    fs.appendFileSync(path.join(cancelled.repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(cancelled.repo, "b.txt"), "bee\n", "utf8");
    const headBefore = git(cancelled.repo, ["rev-parse", "HEAD"]).stdout;
    cancelled.h.setSelectAnswer("Cancelar");
    const byLabel = await cancelled.h.gitTool({ op: "commit", cwd: cancelled.repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(byLabel.isError).toBe(true);
    cancelled.h.setSelectAnswer(undefined);
    const byClose = await cancelled.h.gitTool({ op: "commit", cwd: cancelled.repo, paths: ["a.txt", "b.txt"], message: "work" });
    expect(byClose.isError).toBe(true);
    expect(git(cancelled.repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });

  test("none approved: only 'todos' or 'cancelar' are offered", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["other.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    h.setSelectAnswer("Commitar todos");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(h.selectCalls[0].options.map((option) => option.label)).toEqual(["Commitar todos", "Cancelar"]);
    expect(git(repo, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("a.txt");
  });

  test("old Verdict without paths warns it could not check the files", async () => {
    const { h, repo } = await verifiedRepoHarness(() => undefined);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(false);
    expect(h.selectCalls.length).toBe(0);
    expect(h.confirmCalls[0].message).toContain("não foi possível conferir os arquivos");
    expect(h.confirmCalls[0].message).toContain("verified");
  });

  test("rename: only the new name requested is outside the review; the old approval does not cover it", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["old.txt"]);
    fs.writeFileSync(path.join(repo, "old.txt"), "old\n", "utf8");
    expect(git(repo, ["add", "old.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "old"]).code).toBe(0);
    expect(git(repo, ["mv", "old.txt", "new.txt"]).code).toBe(0);
    fs.appendFileSync(path.join(repo, "new.txt"), "extra\n", "utf8");
    h.setSelectAnswer("Commitar todos");
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["new.txt"], message: "rename half" });
    expect(result.isError).toBe(false);
    expect(h.selectCalls[0].options.map((option) => option.label)).toEqual(["Commitar todos", "Cancelar"]);
    expect(h.selectCalls[0].options[0].description).toContain("Fora da revisão do Verdict:");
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
    expect(h.selectCalls.length).toBe(0);
    expect(h.confirmCalls[0].message).toContain("Aviso:");
    expect(h.confirmCalls[0].message).toContain("other.txt");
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
    expect(h.selectCalls.length).toBe(0);
    expect(h.confirmCalls[0].message).toContain("old.txt");
    expect(git(repo, ["status", "--porcelain"]).stdout).toContain("old.txt");
  });

  test("approval lost during the confirmation aborts before git add", async () => {
    let paths: string[] = ["a.txt"];
    const { h, repo } = await verifiedRepoHarness(() => paths);
    h.setConfirmHook(() => {
      paths = [];
    });
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("deixou de ser aprovado");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  });

  test("revision changed during the confirmation aborts even with same paths; same revision commits", async () => {
    let revision = "rev-1";
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"], (dir) => dir, () => revision);
    h.setConfirmHook(() => {
      revision = "rev-2";
    });
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const attempt = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(attempt.isError).toBe(true);
    expect(attempt.text).toContain("revisão do Verdict mudou");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
    h.setConfirmHook(null);
    const retry = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt"], message: "work" });
    expect(retry.isError).toBe(false);
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).not.toBe(headBefore);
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
    expect(refused.text).toContain("fora da lista confirmada");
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

  test("approval lost during the grouped question aborts before git add", async () => {
    let paths: string[] = ["a.txt"];
    const { h, repo } = await verifiedRepoHarness(() => paths);
    h.setSelectAnswer("Commitar só os aprovados");
    h.setSelectHook(() => {
      paths = [];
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

describe("maestro_git: approved-commit record at push/pr", () => {
  test("push lists unpublished commits; only maestro_git-approved ones lack the warning", async () => {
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
    const message = h.confirmCalls.at(-1)?.message ?? "";
    const totalNow = git(bare, ["rev-list", "--count", "refs/heads/feature-z"]).stdout.trim();
    expect(message).toContain(`(${totalNow})`);
    expect(message).not.toContain("\u001b");
    const lines = message.split("\n");
    const recordedLine = lines.find((line) => line.startsWith(short)) ?? "";
    expect(recordedLine).not.toContain("sem registro de aprovação");
    const directLine = lines.find((line) => line.includes("direct subject")) ?? "";
    expect(directLine).toContain("sem registro de aprovação");
    expect(git(bare, ["rev-parse", "--verify", "refs/heads/feature-z"]).code).toBe(0);

    const again = await h.gitTool({ op: "push", cwd: repo, remote: "origin" });
    expect(again.isError).toBe(false);
    expect(h.confirmCalls.at(-1)?.message ?? "").toContain("nenhum");
  });

  test("pr lists unpublished commits and warns about the unrecorded ones", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "direct\n", "utf8");
    expect(git(repo, ["add", "a.txt"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "direct work"]).code).toBe(0);
    const total = git(repo, ["rev-list", "--count", "HEAD", "--not", "--remotes"]).stdout.trim();
    const result = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(result.isError).toBe(false);
    const message = h.confirmCalls.at(-1)?.message ?? "";
    expect(message).toContain(`(${total})`);
    expect(message).toContain("sem registro de aprovação");
    expect(message).toContain("direct work");
  });

  test("a commit including unapproved files is not recorded as approved", async () => {
    const { h, repo } = await verifiedRepoHarness(() => ["a.txt"]);
    fs.appendFileSync(path.join(repo, "a.txt"), "more\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "bee\n", "utf8");
    h.setSelectAnswer("Commitar todos");
    const committed = await h.gitTool({ op: "commit", cwd: repo, paths: ["a.txt", "b.txt"], message: "mixed" });
    expect(committed.isError).toBe(false);
    const short = git(repo, ["rev-parse", "--short=8", "HEAD"]).stdout.trim();
    const result = await h.gitTool({ op: "pr", cwd: repo, title: "T", body: "B", base: "main" });
    expect(result.isError).toBe(false);
    const line = (h.confirmCalls.at(-1)?.message ?? "").split("\n").find((entry) => entry.startsWith(short)) ?? "";
    expect(line).toContain("sem registro de aprovação");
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
describe("composition with the real Verdict", () => {
  const verdictPath = path.resolve(import.meta.dir, "../../omp-verdict/extensions/verdict.ts");

  async function composed(order: "maestro-first" | "verdict-first") {
    const vault = makeVault();
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, "code.ts"), "export const a = 1;\n", "utf8");
    const h = harness({ cwd: vault });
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
    await h.command("verdict", `on "${repo}"`);
    return { h, repo, vault };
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

  test.skipIf(!fs.existsSync(verdictPath))("real Verdict: a change during confirmation makes the re-query answer pending and aborts", async () => {
    const { h, repo } = await composed("maestro-first");
    // Clean repo: the question shows with the "sem aprovação" warning;
    // writing to the repo during it must flip the re-query to pending.
    expect(git(repo, ["add", "code.ts"]).code).toBe(0);
    expect(git(repo, ["commit", "-m", "add code"]).code).toBe(0);
    h.setConfirmHook(() => {
      fs.appendFileSync(path.join(repo, "code.ts"), "during\n", "utf8");
    });
    const headBefore = git(repo, ["rev-parse", "HEAD"]).stdout;
    const result = await h.gitTool({ op: "commit", cwd: repo, paths: ["code.ts"], message: "work" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("pending");
    expect(git(repo, ["rev-parse", "HEAD"]).stdout).toBe(headBefore);
  }, 30000);
});
