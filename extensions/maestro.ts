import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const ENTRY_TYPE = "bsk.maestro";
const QUERY_CHANNEL = "verdict:query";
const STATUS_KEY = "maestro";

/**
 * Principal instances (one entry per instance key, with agent id + current mode) and
 * child->parent links. Module scope on purpose: subagent sessions get a different
 * `pi.events` bus than the main session (proven in a real RPC session), but imported
 * factories share this module — the only channel that reaches a sub. Nothing here
 * caches a mode in a subagent: the walk reads the principal's entry at call time.
 */
const sharedPrincipals = new Map<string, { agentId: string; mode: Mode }>();
const sharedChildren = new Map<string, string>();
let instanceSeq = 0;

type Mode = "off" | "on" | "once";

type VerdictAnswer = {
  result: string;
  root: string | null;
  reason: string;
  mainReview: boolean;
  /** Approved files relative to `root` (contract step 5); absent on an old Verdict. */
  paths?: string[];
  /** Verdict revision string shown at question time; absent/`null` on old Verdicts and clean trees. */
  revision?: string;
};

const FREE_TOOLS: Record<string, true> = {
  task: true,
  wait: true,
  ask: true,
  todo: true,
  context_notes: true,
  recall: true,
  retain: true,
  reflect: true,
  web_search: true,
  maestro_git: true,
};

const READ_SCHEMES: Record<string, true> = {
  agent: true,
  history: true,
  proc: true,
  skill: true,
  rule: true,
  omp: true,
  help: true,
  memory: true,
  artifact: true,
  local: true,
  vault: true,
  issue: true,
  pr: true,
};

const WRITE_EXTS: Record<string, true> = { ".md": true, ".base": true, ".canvas": true };

const READONLY_LSP_ACTIONS: Record<string, true> = {
  diagnostics: true,
  definition: true,
  type_definition: true,
  implementation: true,
  references: true,
  hover: true,
  symbols: true,
  status: true,
  capabilities: true,
};

const GIT_OPS = ["status", "diff", "log", "branch", "commit", "push", "pr"] as const;
type GitOp = (typeof GIT_OPS)[number];

const MAX_OUTPUT = 8000;
const BRANCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/]*$/;
const REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WINDOWS_DRIVE_RE = /^[a-z]:[\\/]/i;

/** Tool arguments and session entries arrive as untrusted JSON, so every read narrows first. */
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Absolute-path equality; NTFS ignores case, so win32 compares the resolved form folded. */
const samePath = (left: string, right: string): boolean => {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
};

const foldPath = (file: string): string => (process.platform === "win32" ? file.toLowerCase() : file);

// Deepest existing ancestor determines the real location: a symlink above a not-yet-created
// file must resolve before the zone check, or a link out of the vault would pass as inside.
const realpathOf = (absolute: string): string => {
  let current = absolute;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      tail.push(path.basename(current));
      current = parent;
    }
  }
};

const dirHasObsidian = (dir: string): boolean => {
  try {
    return fs.readdirSync(dir).some((name) => name.toLowerCase() === ".obsidian");
  } catch {
    return fs.existsSync(path.join(dir, ".obsidian"));
  }
};

/** The vault root governing a resolved path: itself or the nearest ancestor holding `.obsidian`. */
const zoneRootOf = (realAbsolute: string): string | null => {
  let start = realAbsolute;
  try {
    if (!fs.statSync(realAbsolute).isDirectory()) start = path.dirname(realAbsolute);
  } catch {
    start = path.dirname(realAbsolute);
  }
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (dirHasObsidian(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
  }
};

const hasForbiddenSegment = (file: string): boolean =>
  file
    .split(/[\\/]+/)
    .some((part) => {
      const lower = part.toLowerCase();
      return lower === ".obsidian" || lower === ".omp";
    });

const expandHome = (target: string): string => {
  if (target === "~") return os.homedir();
  if (target.startsWith("~/") || target.startsWith("~\\")) return path.join(os.homedir(), target.slice(2));
  return target;
};

/** Trailing read selectors (`:10-20`, `:raw`, `:5,960-973`, `:range:raw`) are not part of the path. */
const stripReadSelector = (target: string): string => {
  let current = target;
  for (let index = 0; index < 4; index += 1) {
    // A no-match replace returns the original string (truthy), so the range form needs its own step.
    let peeled = current.replace(/:(?:raw|img|conflicts)$/i, "");
    if (peeled === current) {
      peeled = current.replace(
        /:((?:L?\d+(?:(?:-|\.\.)\d*)?|L?\d+\+\d+|-\d+)(?:,(?:L?\d+(?:(?:-|\.\.)\d*)?|L?\d+\+\d+|-\d+))?)(?::raw)?$/i,
        "",
      );
    }
    if (peeled === current) break;
    current = peeled;
  }
  return current;
};

const schemeOf = (target: string): string | null => {
  if (WINDOWS_DRIVE_RE.test(target)) return null;
  if (target.startsWith("www.")) return "https";
  const match = target.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\//);
  return match ? match[1].toLowerCase() : null;
};

const isWebTarget = (target: string): boolean => /^https?:\/\//i.test(target) || target.startsWith("www.");

/** A `[path#TAG]` hashline wrapper names the plain path inside it. */
const unwrapTarget = (target: string): string => {
  const trimmed = target.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  const wrapped = trimmed.match(/^\[([^\]#]+)#[0-9A-Fa-f]{4}\]$/);
  return wrapped ? wrapped[1] : trimmed;
};

/**
 * All mutation targets of an `edit` call, in every wire mode (hashline, sloppy, apply_patch
 * payload, magic, patch/replace args), moves included. An unparseable call yields no targets,
 * which the policy denies.
 */
const editTargets = (input: unknown): string[] => {
  const args = record(input);
  if (!args) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | undefined): void => {
    if (raw === undefined) return;
    const target = unwrapTarget(raw);
    if (!target || seen.has(target)) return;
    seen.add(target);
    found.push(target);
  };
  push(text(args.path));
  for (const item of list(args.edits)) push(text(record(item)?.rename));

  const lines = (text(args.input) ?? "").split(/\r?\n/);
  const magicPath = (raw: string): boolean => /[\\/]/.test(raw) || /\.[A-Za-z0-9]{1,10}$/.test(raw.trim());
  let format: "sloppy" | "hashline" | "apply_patch" | "magic" | null = null;
  for (const line of lines) {
    if (/^@@\u200b?:(?:open|find|rep|repn|before|after)(?:\s|$)/.test(line)) {
      format = "sloppy";
      break;
    }
    if (/^\*\*\* (?:Add|Update|Delete) File:/.test(line) || /^\*\*\* Move to:/.test(line)) {
      format = "apply_patch";
      break;
    }
    if (/^\[[^\]#]+#[0-9A-Fa-f]{4}\]/.test(line)) {
      format = "hashline";
      break;
    }
    const magicHeader = line.match(/^#\s+(.+)$/);
    if (magicHeader && magicPath(magicHeader[1])) {
      format = "magic";
      break;
    }
  }
  let fenced = false;
  for (const line of lines) {
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (format === "hashline") {
      const section = line.match(/^\[([^\]#]+)#[0-9A-Fa-f]{4}\]/);
      if (section) {
        push(section[1]);
        continue;
      }
      const mv = line.match(/^MV\s+(.+)$/);
      if (mv) push(mv[1]);
      continue;
    }
    if (format === "sloppy") {
      const open = line.match(/^@@\u200b?:open\s+(.+)$/);
      if (open) push(open[1]);
      continue;
    }
    if (format === "apply_patch") {
      const header =
        line.match(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/) ?? line.match(/^\*\*\* Move to:\s*(.+)$/);
      if (header) push(header[1]);
      continue;
    }
    if (format === "magic" && !fenced) {
      const magic = line.match(/^#\s+(.+)$/);
      if (magic && magicPath(magic[1])) push(magic[1]);
    }
  }
  return found;
};

const taskCount = (input: unknown): number => {
  const args = record(input);
  if (!args) return 1;
  const tasks = args.tasks;
  return Array.isArray(tasks) && tasks.length ? tasks.length : 1;
};

const limitOutput = (body: string): string => {
  if (body.length <= MAX_OUTPUT) return body;
  const head = body.slice(0, 5500);
  const tail = body.slice(-2000);
  return `${head}\n[Maestro: output truncated (${body.length} chars total; head and tail shown, middle cut)]\n${tail}`;
};

/** Commit subjects are untrusted text shown in a dialog: control characters never reach the UI. */
const stripControlChars = (value: string): string => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");

const GIT_WRITE_ALWAYS: Record<string, true> = {
  commit: true,
  push: true,
  merge: true,
  rebase: true,
  reset: true,
  revert: true,
  "cherry-pick": true,
  am: true,
  pull: true,
  checkout: true,
  switch: true,
  restore: true,
  clean: true,
  "update-ref": true,
  init: true,
  gc: true,
  prune: true,
  repack: true,
};

/** Read-only subcommands. Anything unknown is denied by default: plumbing writes are the norm. */
const GIT_READ_ONLY: Record<string, true> = {
  status: true,
  diff: true,
  log: true,
  show: true,
  blame: true,
  annotate: true,
  "rev-parse": true,
  "ls-files": true,
  "ls-tree": true,
  "rev-list": true,
  fetch: true,
  grep: true,
  describe: true,
  "name-rev": true,
  shortlog: true,
  "cat-file": true,
  var: true,
  version: true,
  help: true,
  "ls-remote": true,
  "verify-commit": true,
  "verify-tag": true,
  "show-ref": true,
  "for-each-ref": true,
  "diff-tree": true,
  "diff-index": true,
  "diff-files": true,
  "count-objects": true,
  "check-ignore": true,
  "check-attr": true,
  "check-ref-format": true,
};

const commandWord = (token: string): string => {
  const base = token.split(/[\\/]/).pop() ?? token;
  return base.toLowerCase().replace(/\.exe$/, "");
};

const shortCluster = (token: string): string | null =>
  /^-[A-Za-z]/.test(token) ? token.slice(1).replace(/[^A-Za-z]/g, "").toLowerCase() : null;

const firstVerb = (args: string[], argFlags: Record<string, true>): string | undefined => {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--") return args[index + 1]?.toLowerCase();
    if (token.startsWith("-")) {
      if (argFlags[token.split("=")[0]]) index += 1;
      continue;
    }
    return token.toLowerCase();
  }
  return undefined;
};

/**
 * The write subcommand of a `git` call (args after `git`), or null for reads.
 * `add` is deliberately free: staging writes no history, publishes nothing and
 * discards nothing; the coordinator still controls the actual commit.
 */
const classifyGitArgs = (args: string[]): string | null => {
  const globalArgFlags = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"];
  let index = 0;
  while (index < args.length && args[index].startsWith("-")) {
    if (args[index] === "--") {
      index += 1;
      break;
    }
    index += globalArgFlags.includes(args[index].split("=")[0]) && !args[index].includes("=") ? 2 : 1;
  }
  if (index >= args.length) return null;
  const sub = args[index].toLowerCase();
  const rest = args.slice(index + 1);
  if (sub === "add") return null;
  if (GIT_WRITE_ALWAYS[sub] === true) return sub;
  if (GIT_READ_ONLY[sub] === true) return null;
  if (sub === "stash") {
    const verb = firstVerb(rest, { "-m": true, "--message": true });
    return verb === "list" || verb === "show" ? null : sub;
  }
  // Positional argument creates the ref unless an option forces listing
  // (--list/-l, --contains, --merged, --points-at, ...). Display-only options
  // (-v, --sort, --format, -a) do NOT force listing: `git branch -v topic`
  // creates topic. Mutating options always win.
  // Long options whose separate next argument is their VALUE (verified against
  // real git): it must not count as a positional refname. Optional-value
  // options (--color, --column, --abbrev) take values only via `=`.
  const BRANCH_TAG_VALUE_OPTS = ["--sort", "--format", "--contains", "--no-contains", "--points-at", "--forked", "--merged", "--no-merged"];
  if (sub === "tag") {
    let listingForce = false;
    let positional = false;
    for (let at = 0; at < rest.length; at += 1) {
      const token = rest[at];
      if (token.startsWith("--")) {
        const base = token.split("=")[0];
        if (["--delete", "--annotate", "--message", "--sign", "--local-user", "--edit", "--force", "--trailer"].includes(base)) return sub;
        if (["--list", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--verify"].includes(base)) listingForce = true;
        if (BRANCH_TAG_VALUE_OPTS.includes(base) && !token.includes("=")) at += 1;
        continue;
      }
      const cluster = shortCluster(token);
      if (cluster) {
        if (/[damfuey]/.test(cluster)) return sub;
        if (cluster.includes("l") || cluster.includes("v")) listingForce = true;
        continue;
      }
      positional = true;
    }
    return positional && !listingForce ? sub : null;
  }
  if (sub === "branch") {
    let listingForce = false;
    let positional = false;
    for (let at = 0; at < rest.length; at += 1) {
      const token = rest[at];
      if (token.startsWith("--")) {
        const base = token.split("=")[0];
        if (["--delete", "--delete-merged", "--move", "--copy", "--set-upstream-to", "--unset-upstream", "--edit-description", "--force"].includes(base)) return sub;
        if (["--list", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--show-current", "--forked"].includes(base)) listingForce = true;
        if (BRANCH_TAG_VALUE_OPTS.includes(base) && !token.includes("=")) at += 1;
        continue;
      }
      const cluster = shortCluster(token);
      if (cluster) {
        if (/[dcmuf]/.test(cluster)) return sub;
        if (cluster.includes("l")) listingForce = true;
        continue;
      }
      positional = true;
    }
    return positional && !listingForce ? sub : null;
  }
  if (sub === "worktree") {
    const verb = firstVerb(rest, {});
    return verb === undefined || verb === "list" ? null : sub;
  }
  if (sub === "remote") {
    const verb = firstVerb(rest, {});
    return verb === undefined || verb === "show" || verb === "get-url" ? null : sub;
  }
  if (sub === "config") {
    let positional = 0;
    let firstPositional: string | undefined;
    let readFlag = false;
    for (let at = 0; at < rest.length; at += 1) {
      const token = rest[at];
      if (token.startsWith("--")) {
        const base = token.split("=")[0];
        if (["--unset", "--unset-all", "--add", "--replace-all", "--rename-section", "--remove-section", "--edit"].includes(base)) return sub;
        if (base === "--list" || base === "--get" || base.startsWith("--get-")) readFlag = true;
        if ((base === "--file" || base === "--blob" || base === "--type") && !token.includes("=")) at += 1;
        continue;
      }
      const cluster = shortCluster(token);
      if (cluster) {
        if (cluster.includes("e")) return sub;
        if (cluster.includes("l")) readFlag = true;
        continue;
      }
      if (firstPositional === undefined) firstPositional = token.toLowerCase();
      positional += 1;
    }
    if (firstPositional === "get" || firstPositional === "list") return null;
    if (
      firstPositional === "set" || firstPositional === "unset" || firstPositional === "rename-section" ||
      firstPositional === "remove-section" || firstPositional === "edit"
    ) {
      return sub;
    }
    if (readFlag) return null;
    return positional >= 2 ? sub : null;
  }
  if (sub === "reflog") {
    const verb = firstVerb(rest, { "-n": true });
    return verb === "expire" || verb === "delete" || verb === "drop" || verb === "write" ? sub : null;
  }
  if (sub === "symbolic-ref") {
    let positional = 0;
    for (const token of rest) {
      if (token.startsWith("--")) {
        if (token.split("=")[0] === "--delete") return sub;
        continue;
      }
      const cluster = shortCluster(token);
      if (cluster) {
        if (cluster.includes("d")) return sub;
        continue;
      }
      positional += 1;
    }
    return positional >= 2 ? sub : null;
  }
  if (sub === "notes") {
    const verb = firstVerb(rest, { "-F": true, "-m": true, "--ref": true });
    return verb === undefined || verb === "list" || verb === "show" || verb === "get-ref" ? null : sub;
  }
  if (sub === "replace") return rest.some((token) => !token.startsWith("-")) ? sub : null;
  if (sub === "submodule") {
    const verb = firstVerb(rest, {});
    return verb === undefined || verb === "status" || verb === "summary" ? null : sub;
  }
  return sub;
};

/** The mutating `gh` subcommand of a call (args after `gh`), or null. */
const classifyGhArgs = (args: string[]): string | null => {
  let index = 0;
  while (index < args.length && args[index].startsWith("-")) {
    const token = args[index];
    index += ["--repo", "-R", "--hostname"].includes(token) && !token.includes("=") ? 2 : 1;
  }
  const first = args[index]?.toLowerCase();
  const second = args[index + 1]?.toLowerCase();
  if (first === "pr" && (second === "create" || second === "merge")) return `pr ${second}`;
  if (first === "release" && second === "create") return "release create";
  return null;
};

type ShellSegment = { tokens: string[] };

/**
 * Flat shell scan: unbracketed separators (`&&`, `;`, `|`, newline, `$(`, backticks,
 * subshell parens) start a new command position; quoted text, comments, redirections
 * and heredoc bodies never do. Not a parser — scripts still escape (see README).
 */
const shellSegments = (command: string): ShellSegment[] => {
  const segments: ShellSegment[] = [];
  let tokens: string[] = [];
  let tok = "";
  let hasTok = false;
  const flushTok = (dropBareDigits = false): void => {
    if (!hasTok) return;
    if (!(dropBareDigits && /^\d+$/.test(tok))) tokens.push(tok);
    tok = "";
    hasTok = false;
  };
  const pushSeg = (): void => {
    flushTok();
    if (tokens.length) segments.push({ tokens });
    tokens = [];
  };
  let quote: string | null = null;
  const heredocs: string[] = [];
  let index = 0;
  const length = command.length;
  while (index < length) {
    const ch = command[index];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        const next = command[index + 1] ?? "";
        if (next === "\n") {
          index += 2;
          continue;
        }
        if ('"\\$`'.includes(next)) {
          tok += next;
          hasTok = true;
          index += 2;
          continue;
        }
        tok += ch;
        index += 1;
        continue;
      }
      // Substitution inside double quotes still executes: command position resets.
      if (quote === '"' && ((ch === "$" && command[index + 1] === "(") || ch === "`")) {
        pushSeg();
        quote = null;
        index += ch === "$" ? 2 : 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        index += 1;
        continue;
      }
      tok += ch;
      index += 1;
      continue;
    }
    if (ch === "\\") {
      const next = command[index + 1];
      if (next === undefined) {
        index += 1;
        continue;
      }
      if (next !== "\n") {
        tok += next;
        hasTok = true;
      }
      index += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasTok = true;
      index += 1;
      continue;
    }
    if (ch === "#" && !hasTok) {
      while (index < length && command[index] !== "\n") index += 1;
      continue;
    }
    if (ch === "<" && command[index + 1] === "<") {
      flushTok();
      index += 2;
      if (command[index] === "-") index += 1;
      while (index < length && (command[index] === " " || command[index] === "\t")) index += 1;
      let delim = "";
      let delimQuote: string | null = null;
      while (index < length) {
        const inner = command[index];
        if (delimQuote) {
          if (inner === delimQuote) delimQuote = null;
          else delim += inner;
          index += 1;
          continue;
        }
        if (inner === '"' || inner === "'") {
          delimQuote = inner;
          index += 1;
          continue;
        }
        if (/[A-Za-z0-9_]/.test(inner)) {
          delim += inner;
          index += 1;
          continue;
        }
        break;
      }
      if (delim) heredocs.push(delim);
      continue;
    }
    if (ch === ">" || ch === "<") {
      flushTok(true);
      index += 1;
      if (command[index] === ch) index += 1;
      if (command[index] === "=") index += 1;
      if (index < length && !/[\s;&|()]/.test(command[index])) {
        while (index < length && !/[\s;&|()]/.test(command[index])) index += 1;
      }
      continue;
    }
    if (ch === "$" && command[index + 1] === "(") {
      pushSeg();
      index += 2;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      pushSeg();
      index += 1;
      while (heredocs.length && index < length) {
        const delim = heredocs.shift() as string;
        while (index < length) {
          let end = command.indexOf("\n", index);
          if (end < 0) end = length;
          const line = command.slice(index, end).replace(/^\t+/, "").trim();
          index = end < length ? end + 1 : length;
          if (line === delim) break;
        }
      }
      continue;
    }
    if (ch === "&" || ch === "|") {
      pushSeg();
      index += 1;
      if (command[index] === ch) index += 1;
      else if (ch === "|" && command[index] === "&") index += 1;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "`") {
      pushSeg();
      index += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushTok();
      index += 1;
      continue;
    }
    tok += ch;
    hasTok = true;
    index += 1;
  }
  pushSeg();
  return segments;
};

const inTempDir = (dir: string, tmpFold: string): boolean => {
  const target = foldPath(realpathOf(path.resolve(dir)));
  const prefix = tmpFold.endsWith(path.sep) ? tmpFold : tmpFold + path.sep;
  return target === tmpFold || target.startsWith(prefix);
};

/** Script text of a nested shell invocation (`bash -c`, `pwsh -Command`, `cmd /c`, `eval`), or null. */
const nestedScript = (word: string, args: string[]): string | null => {
  if (word === "eval") return args.length ? args.join(" ") : null;
  if (word === "cmd") {
    const at = args.findIndex((token) => /^\/[ck]$/i.test(token));
    return at >= 0 && args.length > at + 1 ? args.slice(at + 1).join(" ") : null;
  }
  if (word === "powershell" || word === "pwsh") {
    const at = args.findIndex((token) => /^-+(?:command|c)$/i.test(token));
    return at >= 0 && args.length > at + 1 ? args.slice(at + 1).join(" ") : null;
  }
  const at = args.findIndex((token) => /^-[A-Za-z]*c[A-Za-z]*$/.test(token));
  return at >= 0 && args.length > at + 1 ? args.slice(at + 1).join(" ") : null;
};

/** Env vars that can redirect the repository/index/objects; any occurrence cancels the temp exemption for the whole line. */
const GIT_ENV_CANCEL: Record<string, true> = {
  GIT_DIR: true,
  GIT_WORK_TREE: true,
  GIT_NAMESPACE: true,
  GIT_INDEX_FILE: true,
  GIT_OBJECT_DIRECTORY: true,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: true,
  GIT_COMMON_DIR: true,
};

/**
 * First write-git/`gh` call at command position, or null. The only temp exemption is
 * one absolute literal `git -C <inside-temp>`. `--git-dir`/`--work-tree`/
 * `--namespace` or a cancelling `GIT_*` assignment anywhere cancels it for the whole
 * line. No directory tracking and no cwd exemption: `cd` never relocates anything.
 */
const findWriteGit = (
  command: string,
  baseCwd: string,
  callCwd: string | undefined,
  cancelIn = false,
): string | null => {
  const tmpFold = foldPath(realpathOf(path.resolve(os.tmpdir())));
  const currentDir = callCwd ? path.resolve(baseCwd, expandHome(callCwd)) : path.resolve(baseCwd);
  const segments = shellSegments(command);
  let cancelExempt = cancelIn;
  for (const segment of segments) {
    for (const token of segment.tokens) {
      const base = token.split("=")[0];
      if (base === "--git-dir" || base === "--work-tree" || base === "--namespace") cancelExempt = true;
      else {
        const assignment = token.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
        if (assignment && GIT_ENV_CANCEL[assignment[1]] === true) cancelExempt = true;
      }
    }
  }
  for (const segment of segments) {
    const tokens = segment.tokens;
    let index = 0;
    for (;;) {
      while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1;
      if (index >= tokens.length) break;
      const word = commandWord(tokens[index]);
      // Shell keywords put the next word back at command position.
      if (
        word === "if" || word === "then" || word === "elif" || word === "else" ||
        word === "while" || word === "until" || word === "do" || word === "{" || tokens[index] === "!"
      ) {
        index += 1;
        continue;
      }
      if (word === "env") {
        index += 1;
        while (index < tokens.length && tokens[index].startsWith("-") && tokens[index] !== "-") {
          index += ["-u", "--unset", "-C", "--chdir"].includes(tokens[index]) ? 2 : 1;
        }
        continue;
      }
      if (word === "command" || word === "exec") {
        index += 1;
        while (index < tokens.length && tokens[index].startsWith("-")) index += tokens[index] === "-a" ? 2 : 1;
        continue;
      }
      if (word === "time") {
        index += 1;
        while (index < tokens.length && tokens[index].startsWith("-")) index += ["-o", "-f"].includes(tokens[index]) ? 2 : 1;
        continue;
      }
      if (word === "timeout") {
        index += 1;
        while (index < tokens.length && tokens[index].startsWith("-")) index += ["-k", "-s", "--signal", "--kill-after"].includes(tokens[index]) ? 2 : 1;
        if (index < tokens.length && /^\d+(\.\d+)?[smhd]?$/i.test(tokens[index])) index += 1;
        continue;
      }
      if (word === "nohup") {
        index += 1;
        continue;
      }
      break;
    }
    if (index >= tokens.length) continue;
    const word = commandWord(tokens[index]);
    if (word === "bash" || word === "sh" || word === "zsh" || word === "powershell" || word === "pwsh" || word === "cmd" || word === "eval") {
      const script = nestedScript(word, tokens.slice(index + 1));
      if (script !== null) {
        const hit = findWriteGit(script, currentDir, undefined, cancelExempt);
        if (hit) return hit;
      }
      continue;
    }
    if (word === "git") {
      const args = tokens.slice(index + 1);
      const cValues: (string | undefined)[] = [];
      let at = 0;
      while (at < args.length && args[at].startsWith("-")) {
        const token = args[at];
        const base = token.split("=")[0];
        const eqValue = token.includes("=") ? token.slice(token.indexOf("=") + 1) : undefined;
        if (token === "-C" || token.startsWith("-C=")) {
          cValues.push(eqValue ?? args[at + 1]);
          at = eqValue === undefined ? at + 2 : at + 1;
          continue;
        }
        at += ["-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"].includes(base) && eqValue === undefined ? 2 : 1;
      }
      const write = classifyGitArgs(args);
      if (write) {
        const only = cValues.length === 1 ? cValues[0] : undefined;
        const singleAbsTemp =
          only !== undefined && !only.includes("$") && path.isAbsolute(expandHome(only)) && inTempDir(path.resolve(expandHome(only)), tmpFold);
        if (!(!cancelExempt && singleAbsTemp)) return `git ${write}`;
      }
      continue;
    }
    if (word === "gh") {
      const write = classifyGhArgs(tokens.slice(index + 1));
      if (write) return `gh ${write}`;
    }
  }
  return null;
};

const stringLiterals = (region: string): string[] => {
  const found: string[] = [];
  const pattern = /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(region))) found.push(match[1] ?? match[2] ?? match[3] ?? "");
  return found;
};

const callRegion = (code: string, start: number): string => {
  let depth = 0;
  let seenParen = false;
  let templateCall = false;
  let quote: string | null = null;
  const limit = Math.min(code.length, start + 2000);
  for (let index = start; index < limit; index += 1) {
    const ch = code[index];
    if (quote) {
      if (ch === "\\") {
        index += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        if (templateCall) return code.slice(start, index + 1);
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "`") {
      quote = ch;
      if (!seenParen) templateCall = true;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      seenParen = true;
    } else if (ch === ")") {
      depth -= 1;
      if (seenParen && depth === 0) return code.slice(start, index + 1);
    }
  }
  return code.slice(start, Math.min(limit, start + 800));
};

/** Obvious writes only: the `commit` namespace and literal write-git inside shell spawns. */
const evalWriteGit = (code: string, baseCwd: string, callCwd: string | undefined): string | null => {
  if (/(?<![\w$.])commit\s*\.\s*(?:draft|only|commit)\s*\(/.test(code)) return "commit.draft";
  const callPattern = /(?:\bBun\s*\.\s*\$|\bsh|\$|subprocess\s*\.\s*\w+|os\s*\.\s*(?:system|popen)|\bPopen\b|\bcheck_output\b|\bcheck_call\b|\bexecSync\b|\bspawnSync\b|\bspawn\b|\bexec\b)\s*(?:\(|`)/g;
  let match: RegExpExecArray | null;
  while ((match = callPattern.exec(code))) {
    const region = callRegion(code, match.index);
    const literals = stringLiterals(region);
    for (const literal of literals) {
      const hit = findWriteGit(literal, baseCwd, callCwd);
      if (hit) return hit;
    }
    if (literals.length >= 2 && commandWord(literals[0]) === "git") {
      const write = classifyGitArgs(literals.slice(1));
      if (write) {
        // Array form mirrors the shell rules: only one absolute -C into temp exempts.
        const tmpFold = foldPath(realpathOf(path.resolve(os.tmpdir())));
        const argv = literals.slice(1);
        const cValues: (string | undefined)[] = [];
        let cancelled = false;
        for (let at = 0; at < argv.length && argv[at].startsWith("-"); at += 1) {
          const token = argv[at];
          const base = token.split("=")[0];
          const eqValue = token.includes("=") ? token.slice(token.indexOf("=") + 1) : undefined;
          if (base === "--git-dir" || base === "--work-tree" || base === "--namespace") cancelled = true;
          else if (token === "-C") {
            cValues.push(eqValue ?? argv[at + 1]);
            if (eqValue === undefined) at += 1;
          } else if (["-c", "--super-prefix", "--config-env"].includes(base) && eqValue === undefined) {
            at += 1;
          }
        }
        const only = cValues.length === 1 ? cValues[0] : undefined;
        const singleAbsTemp =
          only !== undefined && !only.includes("$") && path.isAbsolute(expandHome(only)) && inTempDir(path.resolve(expandHome(only)), tmpFold);
        if (!(!cancelled && singleAbsTemp)) return `git ${write}`;
      }
    }
  }
  return null;
};

const PROTOCOL = [
  "MAESTRO ACTIVE: you coordinate, you do not execute code work yourself.",
  "Delegate every investigation, edit and test run to task subagents: parallelize independent work, give each subagent scope, acceptance criteria and one owner per file, and never let two subagents own the same file.",
  "Require each delivery to state: objective, files changed, decisions taken, verifications run with their results, risks and blockers. Delivery states are completed, blocked, failed and needs_revision; only the Verdict may call work verified — never claim verified yourself.",
  "Missing evidence means send the delivery back with the specific correction needed; do not assume it. With the Verdict active in this session, call the verifier after accepting a delivery and loop corrections through task until it passes.",
  "Use maestro_git for branch, commit, push and PR only after the operator authorizes; it asks for confirmation itself.",
].join("\n");

export default function maestroExtension(pi: ExtensionAPI): void {
  let mode: Mode = "off";
  let ownerSession: string | null = null;
  let subInstance = false;
  let delegations = 0;
  const instanceKey = `instance-${++instanceSeq}`;
  let selfAgentId: string | null = null;
  let selfParentId: string | null = null;
  /** Hashes of commits maestro_git made with full Verdict approval, this instance only. */
  const approvedCommits = new Set<string>();
  const approvedCommitKey = (repoRoot: string, hash: string): string =>
    `${foldPath(realpathOf(path.resolve(repoRoot)))}\0${hash.trim().toLowerCase()}`;

  const noteAgent = (ctx: { agent?: { kind?: string; id?: string; parentId?: string } }): void => {
    if (typeof ctx.agent?.id === "string" && ctx.agent.id) {
      selfAgentId = ctx.agent.id;
      if (typeof ctx.agent.parentId === "string" && ctx.agent.parentId) selfParentId = ctx.agent.parentId;
    }
  };

  /** This instance's principal entry, refreshed from its current mode on every change. */
  const publishPrincipal = (): void => {
    if (!subInstance && selfAgentId && mode !== "off") {
      sharedPrincipals.set(instanceKey, { agentId: selfAgentId, mode });
    } else {
      sharedPrincipals.delete(instanceKey);
    }
  };

  // Walk child->parent links to the principal and read its registry entry now —
  // subagents cache no mode of their own, so off/once-expired/switch/late arming
  // all take effect on the next call. Two principals sharing one agent id: if any
  // entry with that id is armed, block (on doubt, block). Cycle-proof by `visited`.
  const parentArmed = (ctx: { agent?: { parentId?: string } }): boolean => {
    noteAgent(ctx);
    const selfId = ctx.agent?.id ?? selfAgentId;
    let current: string | null =
      (typeof ctx.agent?.parentId === "string" && ctx.agent.parentId ? ctx.agent.parentId : null) ??
      selfParentId ??
      (selfId ? (sharedChildren.get(selfId) ?? null) : null);
    const visited = new Set<string>();
    for (let depth = 0; current && depth < 64; depth += 1) {
      if (visited.has(current)) return false;
      visited.add(current);
      const entries = [...sharedPrincipals.values()].filter((entry) => entry.agentId === current);
      if (entries.length) return entries.some((entry) => entry.mode !== "off");
      current = sharedChildren.get(current) ?? null;
    }
    return false;
  };

  pi.on("session_shutdown", async () => {
    try {
      sharedPrincipals.delete(instanceKey);
      if (selfAgentId) sharedChildren.delete(selfAgentId);
    } catch {
      // Registry cleanup is best-effort at shutdown.
    }
  });

  const queryVerdict = (sessionId: string): VerdictAnswer | undefined => {
    let answer: VerdictAnswer | undefined;
    try {
      pi.events.emit(QUERY_CHANNEL, {
        version: 1,
        sessionId,
        respond: (status: unknown) => {
          const body = record(status);
          const result = text(body?.result);
          if (!body || body.version !== 1 || text(body.sessionId) !== sessionId || !result) return;
          const rawPaths = body.paths;
          const paths =
            Array.isArray(rawPaths) && rawPaths.every((entry) => typeof entry === "string")
              ? [...new Set(rawPaths as string[])]
              : undefined;
          answer = {
            result,
            root: text(body.root) ?? null,
            reason: text(body.reason) ?? "",
            mainReview: body.mainReview === true,
            paths,
            revision: typeof body.revision === "string" && body.revision ? body.revision : undefined,
          };
        },
      });
    } catch {
      return undefined;
    }
    return answer;
  };

  const setStatus = (ctx: { ui: { setStatus(key: string, value: string): void } }): void => {
    try {
      ctx.ui.setStatus(STATUS_KEY, mode === "off" ? "" : `[maestro:${mode}]`);
    } catch {
      // Headless contexts may lack a status surface; the mode itself already changed.
    }
  };

  const applyMode = (next: Mode, ctx: { ui: { setStatus(key: string, value: string): void } }): void => {
    mode = next;
    delegations = 0;
    pi.appendEntry(ENTRY_TYPE, { mode: next });
    publishPrincipal();
    setStatus(ctx);
  };

  const restore = (ctx: {
    agent?: { kind?: string; id?: string };
    cwd: string;
    sessionManager: { getSessionId(): string; getBranch(): unknown };
    ui: { setStatus(key: string, value: string): void; notify(message: string, level?: string): void };
  }): void => {
    noteAgent(ctx);
    ownerSession = ctx.sessionManager.getSessionId();
    delegations = 0;
    mode = "off";
    const branch = ctx.sessionManager.getBranch();
    if (Array.isArray(branch)) {
      for (let index = branch.length - 1; index >= 0; index -= 1) {
        const entry = record(branch[index]);
        if (!entry || text(entry.type) !== "custom" || text(entry.customType) !== ENTRY_TYPE) continue;
        const restored = text(record(entry.data)?.mode);
        if (restored === "on" || restored === "once" || restored === "off") mode = restored;
        break;
      }
    }
    publishPrincipal();
    setStatus(ctx);
    if (mode !== "off") {
      try {
        ctx.ui.notify(`Maestro restored: ${mode}.`, "info");
      } catch {
        // No UI surface; restored state still applies.
      }
    }
  };

  const belongsToSession = (ctx: {
    agent?: { kind?: string; id?: string };
    sessionManager: { getSessionId(): string; getBranch(): unknown };
    ui: { setStatus(key: string, value: string): void; notify(message: string, level?: string): void };
    cwd: string;
  }): string | null => {
    noteAgent(ctx);
    if (subInstance || ctx.agent?.kind === "sub") return null;
    const sessionId = ctx.sessionManager.getSessionId();
    if (!ownerSession) {
      ownerSession = sessionId;
      return sessionId;
    }
    if (sessionId !== ownerSession) {
      // omp://extensions.md (Session lifecycle) delivers switch/branch/tree/clear events,
      // but a main instance that meets a new id without one must restore from the new
      // session's branch — freeing the main agent on an id change would drop the policy.
      restore(ctx);
    }
    return sessionId;
  };

  /** Verdict receipt/current files of this session, the one path the gate itself owns. */
  const receiptFile = (cwd: string, sessionId: string, file: "current.json" | "receipt.json"): string =>
    realpathOf(path.join(cwd, ".omp", "verdict", "sessions", sessionId, file));

  const resolveFsTarget = (cwd: string, raw: string): string =>
    realpathOf(path.resolve(cwd, expandHome(stripReadSelector(unwrapTarget(raw)))));

  const readTargetAllowed = (cwd: string, sessionId: string, raw: string): boolean => {
    const target = unwrapTarget(raw);
    if (!target) return false;
    if (!schemeOf(target) && !isWebTarget(target)) {
      const real = resolveFsTarget(cwd, target);
      const receipt = foldPath(real) === foldPath(receiptFile(cwd, sessionId, "current.json"));
      const receiptFileHit = foldPath(real) === foldPath(receiptFile(cwd, sessionId, "receipt.json"));
      if (receipt || receiptFileHit) return true;
      return zoneRootOf(real) !== null;
    }
    if (isWebTarget(target)) return true;
    const scheme = schemeOf(target);
    return scheme !== null && READ_SCHEMES[scheme] === true;
  };

  const writeTargetAllowed = (cwd: string, sessionId: string, tool: string, raw: string): boolean => {
    const target = unwrapTarget(raw);
    if (!target || /\0/.test(target)) return false;
    const scheme = schemeOf(target);
    if (scheme === null && !isWebTarget(target)) {
      const real = resolveFsTarget(cwd, target);
      if (tool === "write" && foldPath(real) === foldPath(receiptFile(cwd, sessionId, "receipt.json"))) return true;
      if (hasForbiddenSegment(real)) return false;
      if (WRITE_EXTS[path.extname(real).toLowerCase()] !== true) return false;
      return zoneRootOf(real) !== null;
    }
    if (scheme === "agent") return tool === "write";
    if (scheme === "proc") return tool === "write" && /^proc:\/\/[^/?#]+\/kill$/i.test(target);
    if (scheme === "local" || scheme === "vault") {
      const urlPath = target.slice(target.indexOf("://") + 3);
      if (hasForbiddenSegment(urlPath)) return false;
      return WRITE_EXTS[path.extname(urlPath.split("?")[0]).toLowerCase()] === true;
    }
    return false;
  };

  /** Search-path list: `;` separates targets, `!` entries only narrow the named roots. */
  const splitSearchTargets = (cwd: string, raw: string | undefined, exclusions: boolean): string[] | null => {
    if (raw === undefined || raw.trim() === "") return [cwd];
    const targets: string[] = [];
    for (const piece of raw.split(";")) {
      const entry = piece.trim();
      if (!entry) return null;
      if (exclusions && entry.startsWith("!")) {
        const excluded = entry.slice(1).trim();
        if (!excluded || schemeOf(excluded)) continue;
        // Naming an existing file literally beats the exclusion reading, as in the tools.
        if (!fs.existsSync(path.resolve(cwd, expandHome(stripReadSelector(excluded))))) continue;
      }
      targets.push(entry);
    }
    return targets.length ? targets : [cwd];
  };

  const readLikeAllowed = (tool: string, input: unknown, cwd: string, sessionId: string): boolean => {
    const args = record(input);
    if (!args) return false;
    if (tool === "read") {
      const target = text(args.path);
      if (!target) return false;
      const entries = target.split(";").map((entry) => entry.trim());
      if (entries.some((entry) => !entry)) return false;
      // The tool may also honor the joined text as one literal path, so it must pass too.
      return entries.every((entry) => readTargetAllowed(cwd, sessionId, entry)) && readTargetAllowed(cwd, sessionId, target);
    }
    if (tool === "grep" || tool === "glob") {
      const targets = splitSearchTargets(cwd, text(args.path), true);
      if (!targets) return false;
      return targets.every((entry) => {
        if (schemeOf(entry) || isWebTarget(entry)) return readTargetAllowed(cwd, sessionId, entry);
        const stripped = stripReadSelector(unwrapTarget(entry));
        // Tools re-split globs on spaces and expand braces: after a glob char, `{` or
        // whitespace, a `..`, absolute/drive path or `~` can escape the checked base.
        const trigger = stripped.search(/[*?[{]|\s/);
        if (trigger >= 0) {
          const rest = stripped.slice(trigger);
          if (
            /[\\/]\.\.(?:[\\/]|$)/.test(rest) ||
            /[A-Za-z]:[\\/]/.test(rest) ||
            /(?:^|[\s{,])~/.test(rest) ||
            /(?:^|[\s{,])\//.test(rest)
          ) {
            return false;
          }
        }
        // A glob only ever reaches the literal base before its first glob segment.
        const segments = stripped.split(/[\\/]+/);
        const baseSegments: string[] = [];
        for (const segment of segments) {
          if (/[*?[{]/.test(segment)) break;
          baseSegments.push(segment);
        }
        const base = baseSegments.length ? baseSegments.join(path.sep) : ".";
        const real = realpathOf(path.resolve(cwd, expandHome(base)));
        return zoneRootOf(real) !== null;
      });
    }
    // find: one path, no lists or exclusions in its schema; a `;` is denied by the zone check.
    const target = text(args.path) ?? cwd;
    if (target.includes(";")) return false;
    if (schemeOf(target) || isWebTarget(target)) {
      if (!schemeOf(target)) return true;
      // find rejects trailing selectors itself; do not widen it past that.
      if (/:(?:\d|raw|conflicts)/i.test(target.slice(target.indexOf("://") + 3))) return false;
      return readTargetAllowed(cwd, sessionId, target);
    }
    return zoneRootOf(resolveFsTarget(cwd, stripReadSelector(target))) !== null;
  };

  const reviewable = (tool: string, input: unknown): boolean => {
    if (tool === "read" || tool === "grep" || tool === "glob" || tool === "find" || tool === "bash") return true;
    if (tool !== "lsp") return false;
    const action = text(record(input)?.action);
    return action !== undefined && READONLY_LSP_ACTIONS[action] === true;
  };

  const baseAllowed = (tool: string, input: unknown, cwd: string, sessionId: string): boolean => {
    if (FREE_TOOLS[tool] === true) return true;
    if (tool === "read" || tool === "grep" || tool === "glob" || tool === "find") {
      return readLikeAllowed(tool, input, cwd, sessionId);
    }
    if (tool === "write") {
      const target = text(record(input)?.path);
      return target !== undefined && writeTargetAllowed(cwd, sessionId, tool, target);
    }
    if (tool === "edit") {
      const targets = editTargets(input);
      return targets.length > 0 && targets.every((target) => writeTargetAllowed(cwd, sessionId, tool, target));
    }
    return false;
  };

  const SUB_GIT_BLOCK_REASON =
    "Maestro: git write commands are reserved for the coordinator while Maestro is on in the parent session. " +
    "Do not work around this block with scripts, eval tricks or other tools. Deliver the list of files to the coordinator " +
    "(main agent), which publishes with maestro_git after operator authorization. Read-only git (status, diff, log, show) remains available. " +
    "For a disposable test repository inside the system temp folder, the only exempt form is `git -C <absolute-temp-path> <write-command>`.";

  pi.on("tool_call", async (event, ctx) => {
    try {
      if (ctx.agent?.kind === "sub" || subInstance) {
        // Subagents keep the free policy; only history-writing git is barred, and only
        // while the parent session has Maestro on. No parent answer means free.
        try {
          const ev = record(event);
          const tool = text(ev?.toolName) ?? "";
          const args = record(ev?.input);
          let writeHit: string | null = null;
          if (tool === "bash") {
            const commandText = text(args?.command);
            if (commandText) writeHit = findWriteGit(commandText, ctx.cwd, text(args?.cwd));
          } else if (tool === "eval") {
            const codeText = text(args?.code);
            if (codeText) writeHit = evalWriteGit(codeText, ctx.cwd, text(args?.cwd));
          }
          if (!writeHit) return;
          if (!parentArmed(ctx)) return;
          return { block: true, reason: SUB_GIT_BLOCK_REASON };
        } catch (error) {
          pi.logger.warn("[maestro] subagent git barrier failed", error);
          return;
        }
      }
      if (mode === "off") return;
      const sessionId = belongsToSession(ctx);
      if (!sessionId) return;
      const ev = record(event);
      const tool = text(ev?.toolName) ?? "";
      const input = ev?.input;
      let allowed = baseAllowed(tool, input, ctx.cwd, sessionId);
      if (!allowed && reviewable(tool, input)) {
        // The query scans the Verdict's project tree, so it runs only on a would-be denial.
        allowed = queryVerdict(sessionId)?.mainReview === true;
      }
      if (allowed) return;
      return {
        block: true,
        reason:
          `Maestro: "${tool || "unknown tool"}" is not available to the main agent while Maestro is ${mode}. ` +
          "Delegate this work with task: give the subagent the scope, the acceptance criteria and one owner per file, then evaluate its delivery." +
          (tool === "bash" ? " Call maestro_git directly by name (as a tool call, not via bash) for git operations." : ""),
      };
    } catch (error) {
      pi.logger.warn("[maestro] policy check failed", error);
      return {
        block: true,
        reason: "Maestro: this call could not be checked against the policy, so it was blocked. Delegate the work with task.",
      };
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    try {
      if (mode === "off" || ctx.agent?.kind === "sub") return;
      if (!belongsToSession(ctx)) return;
      const ev = record(event);
      // Count only a task that actually ran: another extension may block the call after
      // this handler allowed it, and blocked calls emit no tool_result.
      if (text(ev?.toolName) === "task" && ev?.isError !== true) delegations += taskCount(ev?.input);
    } catch (error) {
      pi.logger.warn("[maestro] task tracking failed", error);
    }
  });

  pi.on("session_stop", async (_event, ctx) => {
    try {
      if (mode !== "once" || ctx.agent?.kind === "sub") return;
      const sessionId = belongsToSession(ctx);
      if (!sessionId) return;
      // Maestro never blocks the stop; `once` only disarms when the cycle truly settled.
      const running = ctx.getAsyncJobSnapshot?.()?.running ?? [];
      if (Array.isArray(running) && running.length > 0) return;
      if (delegations === 0) return;
      const verdict = queryVerdict(sessionId);
      if (verdict && (verdict.result === "pending" || verdict.result === "error")) return;
      applyMode("off", ctx);
      try {
        ctx.ui.notify("Maestro once: cycle settled, disarmed.", "info");
      } catch {
        // No UI surface; the disarm already persisted.
      }
    } catch (error) {
      pi.logger.warn("[maestro] once settle failed", error);
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      subInstance = ctx.agent?.kind === "sub";
      if (subInstance) {
        // Record only the parent link; the mode itself is read live at each call.
        noteAgent(ctx);
        if (selfAgentId && selfParentId) sharedChildren.set(selfAgentId, selfParentId);
        return;
      }
      restore(ctx);
    } catch (error) {
      pi.logger.warn("[maestro] restore failed", error);
    }
  });

  // omp://extensions.md "Session lifecycle" lists session_switch, session_clear,
  // session_branch and session_tree; provider handoff-session "live" keeps the same
  // sessionId, so there is no handoff event to handle.
  for (const eventName of ["session_switch", "session_branch", "session_tree"] as const) {
    pi.on(eventName, async (_event, ctx) => {
      try {
        if (ctx.agent?.kind === "sub" || subInstance) return;
        restore(ctx);
      } catch (error) {
        pi.logger.warn("[maestro] branch restore failed", error);
      }
    });
  }

  pi.on("session_clear", async (_event, ctx) => {
    try {
      if (ctx.agent?.kind === "sub" || subInstance) return;
      // Clear keeps the session id and history (same doc); adopt/restore only if it changed.
      belongsToSession(ctx);
    } catch (error) {
      pi.logger.warn("[maestro] clear adoption failed", error);
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    try {
      if (mode === "off" || ctx.agent?.kind === "sub" || subInstance) return;
      if (!belongsToSession(ctx)) return;
      const incoming: unknown = record(event)?.systemPrompt;
      const blocks = Array.isArray(incoming)
        ? incoming.filter((block): block is string => typeof block === "string")
        : typeof incoming === "string" && incoming
          ? [incoming]
          : [];
      // Read the chained base at call time, so this composes with another extension's
      // protocol block in either registration order.
      return { systemPrompt: [...blocks, PROTOCOL] };
    } catch (error) {
      pi.logger.warn("[maestro] protocol injection failed", error);
      return;
    }
  });

  pi.registerCommand("maestro", {
    description: "Coordination mode: on, once, off, status",
    handler: async (args, ctx) => {
      if (ctx.agent?.kind === "sub" || subInstance) {
        ctx.ui.notify("Maestro: not applicable to subagents.", "info");
        return;
      }
      const sessionId = belongsToSession(ctx) ?? ctx.sessionManager.getSessionId();
      const request = String(args || "").trim();
      const command = request.split(/\s+/, 1)[0].toLowerCase() || "status";
      if (command === "on" || command === "once") {
        applyMode(command, ctx);
        ctx.ui.notify(`Maestro: ${command}. The main agent coordinates via task now.`, "info");
        return;
      }
      if (command === "off") {
        applyMode("off", ctx);
        ctx.ui.notify("Maestro: off.", "info");
        return;
      }
      if (command !== "status") {
        ctx.ui.notify(`Maestro: unknown argument "${command}". Use on, once, off, or status.`, "info");
        return;
      }
      let running = 0;
      try {
        const snapshot = ctx.getAsyncJobSnapshot?.()?.running;
        running = Array.isArray(snapshot) ? snapshot.length : 0;
      } catch {
        running = 0;
      }
      const verdict = queryVerdict(sessionId);
      ctx.ui.notify(
        [
          `Maestro: ${mode}`,
          `delegations (cycle): ${delegations}`,
          `running jobs: ${running}`,
          verdict
            ? `verdict: ${verdict.result}${verdict.root ? ` (${verdict.root})` : ""}${verdict.reason ? ` — ${verdict.reason}` : ""}`
            : "verdict: absent",
        ].join("\n"),
        "info",
      );
    },
  });

  const gitResult = (body: string, isError: boolean, details: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: body }],
    details,
    ...(isError ? { isError: true } : {}),
  });

  type ExecDone = { code: number; stdout: string; stderr: string; combined: string };

  const runProcess = async (
    command: string,
    argv: string[],
    cwd: string,
    signal: AbortSignal | undefined,
  ): Promise<ExecDone> => {
    const raw: unknown = await pi.exec(command, argv, { cwd, signal });
    const body = record(raw);
    const stdout = text(body?.stdout) ?? "";
    const stderr = text(body?.stderr) ?? "";
    const codeValue = body?.code ?? body?.exitCode;
    const code = typeof codeValue === "number" ? codeValue : 1;
    return { code, stdout, stderr, combined: [stdout, stderr].filter(Boolean).join("\n") };
  };

  const validBranchName = (name: string): boolean =>
    BRANCH_NAME_RE.test(name) && !name.includes("..") && !name.endsWith("/") && !name.endsWith(".lock");

  type VerdictGate = { kind: "verified" | "partial" | "unapproved" | "blocked"; label: string; answer?: VerdictAnswer };

  const classifyVerdict = (answer: VerdictAnswer | undefined, repoRoot: string): VerdictGate => {
    if (!answer) return { kind: "unapproved", label: "Verdict ausente" };
    if (answer.root) {
      // Relation is judged on real paths: a Verdict root containing the repo, or inside
      // it, speaks for this work; an unrelated root only earns the warning path below.
      const rootReal = realpathOf(path.resolve(answer.root));
      const repoReal = realpathOf(path.resolve(repoRoot));
      const inside = (child: string, parent: string): boolean => {
        const relative = path.relative(parent, child);
        return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
      };
      const equal = foldPath(rootReal) === foldPath(repoReal);
      const containsRepo = inside(repoReal, rootReal);
      const insideRepo = inside(rootReal, repoReal);
      if (!containsRepo && !insideRepo) {
        return { kind: "unapproved", label: `sem aprovação do Verdict para este trabalho (Verdict responde por outro root: ${answer.root})` };
      }
      if (answer.result === "verified" && !equal && !containsRepo) {
        // Root strictly inside the repo: approval is real but partial — files outside
        // the root fall into the "fora da revisão" group instead of a blanket warning.
        return { kind: "partial", label: `verified apenas para ${answer.root} — sem aprovação do Verdict para arquivos fora dessa raiz`, answer };
      }
    }
    if (answer.result === "verified") return { kind: "verified", label: `verified (${answer.root ?? repoRoot})`, answer };
    if (answer.result === "off") return { kind: "unapproved", label: "sem aprovação do Verdict para este trabalho (Verdict desligado: off)", answer };
    if (answer.result === "clean") {
      return { kind: "unapproved", label: "sem aprovação do Verdict para este trabalho (Verdict clean, sem mudanças)", answer };
    }
    return {
      kind: "blocked",
      label: `Verdict ${answer.result}${answer.reason ? `: ${answer.reason}` : ""}`,
      answer,
    };
  };

  const z = pi.zod;

  pi.registerTool({
    name: "maestro_git",
    label: "Maestro Git",
    // Top-level tool, not a discoverable (xd:// / bash-command only) surface.
    loadMode: "essential",
    description:
      "Controlled git for the coordinator: status, diff and log are free; branch, commit, push and pr require operator confirmation. Paths are explicit; never force.",
    parameters: z.object({
      op: z.enum(GIT_OPS),
      cwd: z.string(),
      paths: z.array(z.string()).optional(),
      message: z.string().optional(),
      branch: z.string().optional(),
      remote: z.string().optional(),
      title: z.string().optional(),
      body: z.string().optional(),
      base: z.string().optional(),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const fail = (message: string, details: Record<string, unknown> = {}) => gitResult(message, true, details);
      try {
        if (ctx.agent?.kind === "sub" || subInstance) {
          return fail("Maestro Git: subagents do not use maestro_git; the coordinator publishes after authorization.");
        }
        const sessionId = belongsToSession(ctx) ?? ctx.sessionManager.getSessionId();
        if (mode === "off") return fail("Maestro Git: Maestro is off in this session. Turn it on with /maestro on first.");

        const args = record(params) ?? {};
        const opRaw = text(args.op);
        const op: GitOp | undefined = GIT_OPS.find((entry) => entry === opRaw);
        if (!op) return fail(`Maestro Git: unknown op "${opRaw ?? ""}". Use status, diff, log, branch, commit, push or pr.`);

        const cwd = text(args.cwd);
        if (!cwd || !path.isAbsolute(cwd)) return fail("Maestro Git: cwd must be an absolute path to a git repository.");
        let cwdStat: fs.Stats | undefined;
        try {
          cwdStat = fs.statSync(cwd);
        } catch {
          cwdStat = undefined;
        }
        if (!cwdStat?.isDirectory()) return fail(`Maestro Git: cwd is not an existing directory: ${cwd}`);

        const stringValues: string[] = [];
        for (const key of ["message", "branch", "remote", "title", "body", "base"]) {
          const value = text(args[key]);
          if (value !== undefined) stringValues.push(value);
        }
        let rawPaths = list(args.paths).filter((entry): entry is string => typeof entry === "string");
        /** Index/HEAD path folds; lets a tracked file replaced by a directory pass validation. */
        const trackedFolds = new Set<string>();
        if (list(args.paths).length !== rawPaths.length) return fail("Maestro Git: paths must be an array of strings.");
        stringValues.push(...rawPaths);
        if (stringValues.some((value) => value.startsWith("-") || /\0/.test(value))) {
          return fail("Maestro Git: argument values starting with '-' are refused.");
        }

        const top = await runProcess("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "--show-toplevel"], cwd, signal);
        if (top.code !== 0) return fail(`Maestro Git: not a git repository: ${cwd}\n${limitOutput(top.combined)}`);
        const repoRoot = realpathOf(top.stdout.trim().split(/\r?\n/)[0] ?? cwd);

        const branchNow = async (): Promise<string> => {
          const ref = await runProcess("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "--abbrev-ref", "HEAD"], repoRoot, signal);
          return ref.code === 0 ? ref.stdout.trim() : "";
        };

        const validatePaths = (paths: string[]): string | null => {
          for (const entry of paths) {
            if (!entry || path.isAbsolute(entry)) return `Maestro Git: path must be relative to the repository: ${entry}`;
            // Explicit files only: pathspec magic (`:`) and glob chars are refused, but
            // brackets/braces are literal filenames (e.g. Next.js routes) under --literal-pathspecs.
            if (entry.startsWith(":") || /[*?]/.test(entry)) {
              return `Maestro Git: pathspec magic and globs are refused; name explicit files: ${entry}`;
            }
            const resolved = path.resolve(repoRoot, entry);
            const relative = path.relative(repoRoot, resolved);
            if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
              return `Maestro Git: path escapes the repository: ${entry}`;
            }
            try {
              // A directory is refused — unless a tracked file was replaced by one
              // (its deletion is part of the commit the caller is naming explicitly).
              if (fs.statSync(resolved).isDirectory() && !trackedFolds.has(foldPath(resolved))) {
                return `Maestro Git: path is a directory; name explicit files: ${entry}`;
              }
            } catch {
              // Not-yet-created or deleted paths are files the caller named explicitly.
            }
          }
          return null;
        };

        const runOp = async (command: string, argv: string[]): Promise<ExecDone> => runProcess(command, argv, repoRoot, signal);
        const done = (opName: string, result: ExecDone, okText: string) => {
          const body = limitOutput([okText, result.combined].filter(Boolean).join("\n"));
          return gitResult(body, result.code !== 0, {
            op: opName,
            repo: repoRoot,
            exitCode: result.code,
            truncated: result.combined.length > MAX_OUTPUT,
          });
        };

        const repoRelative = (entry: string): string =>
          path.relative(repoRoot, path.resolve(repoRoot, entry)).replace(/\\/g, "/");
        const requestedFold = (entry: string): string =>
          foldPath(realpathOf(path.resolve(repoRoot, entry)));
        /** Approved folds plus a display label per entry; null when the answer carries no usable paths. */
        const approvedFoldMap = (answer: VerdictAnswer | undefined): Map<string, string> | null => {
          if (!answer || answer.result !== "verified" || !answer.root || !answer.paths) return null;
          const map = new Map<string, string>();
          const rootAbsolute = path.resolve(ctx.cwd, answer.root);
          for (const entry of answer.paths) {
            const absolute = path.resolve(rootAbsolute, entry);
            // Only approvals inside the Verdict root count; `../` escapes never approve.
            const rootRel = path.relative(rootAbsolute, absolute).replace(/\\/g, "/");
            if (rootRel === ".." || rootRel.startsWith("../") || path.isAbsolute(rootRel)) continue;
            const rel = path.relative(repoRoot, absolute).replace(/\\/g, "/");
            const insideRepo = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
            map.set(foldPath(realpathOf(absolute)), insideRepo ? rel : entry);
          }
          return map;
        };
        /** Pending-change folds (`-z` so renames arrive as two fields the parser joins back). */
        const pendingFolds = async (): Promise<Set<string>> => {
          const folds = new Set<string>();
          const result = await runOp("git", ["--no-pager", "--literal-pathspecs", "status", "--porcelain=v1", "-z", "--untracked-files=all"]);
          if (result.code !== 0) return folds;
          const fields = result.stdout.split("\0");
          for (let at = 0; at < fields.length; at += 1) {
            const field = fields[at];
            if (field.length < 4) continue;
            const status = field.slice(0, 2);
            folds.add(requestedFold(field.slice(3)));
            if ((status.includes("R") || status.includes("C")) && fields[at + 1]) {
              folds.add(requestedFold(fields[at + 1]));
              at += 1;
            }
          }
          return folds;
        };
        const stagedIndexNames = async (): Promise<string[]> => {
          const result = await runOp("git", ["--no-pager", "--literal-pathspecs", "diff", "--cached", "--root", "--name-only", "-z", "--no-renames"]);
          return result.code === 0 ? result.stdout.split("\0").filter(Boolean) : [];
        };
        const pathRelated = (left: string, right: string): boolean => {
          const norm = (value: string): string => {
            const rel = repoRelative(value);
            return process.platform === "win32" ? rel.toLowerCase() : rel;
          };
          const a = norm(left);
          const b = norm(right);
          return a !== b && (b.startsWith(`${a}/`) || a.startsWith(`${b}/`));
        };
        /** Real-index entries ("mode sha stage" per path fold) from `ls-files -s -z` output. */
        const parseIndexEntries = (stdout: string): Map<string, string> => {
          const entries = new Map<string, string>();
          for (const record of stdout.split("\0")) {
            if (!record) continue;
            const tab = record.indexOf("\t");
            if (tab <= 0) continue;
            entries.set(requestedFold(record.slice(tab + 1)), record.slice(0, tab));
          }
          return entries;
        };
        const realIndexEntries = async (paths: string[]): Promise<Map<string, string>> => {
          if (!paths.length) return new Map();
          const result = await runOp("git", ["--no-pager", "--literal-pathspecs", "ls-files", "-s", "-z", "--", ...paths]);
          return result.code === 0 ? parseIndexEntries(result.stdout) : new Map();
        };
        const relatedStagedOutside = async (confirmedPaths: string[]): Promise<string[]> => {
          const confirmed = new Set(confirmedPaths.map(requestedFold));
          const staged = await stagedIndexNames();
          return staged.filter((name) => !confirmed.has(requestedFold(name)) && confirmedPaths.some((entry) => pathRelated(name, entry)));
        };
        /** Label of an in-progress operation that would hijack a plain commit, or null. */
        const inProgressLabel = async (): Promise<string | null> => {
          const stateFiles: [string, string][] = [
            ["MERGE_HEAD", "merge em andamento"],
            ["CHERRY_PICK_HEAD", "cherry-pick em andamento"],
            ["REVERT_HEAD", "revert em andamento"],
            ["rebase-merge", "rebase em andamento"],
            ["rebase-apply", "rebase/am em andamento"],
            ["BISECT_LOG", "bisect em andamento"],
          ];
          const located = await runOp("git", [
            "--no-pager", "--literal-pathspecs", "rev-parse",
            ...stateFiles.flatMap(([name]) => ["--git-path", name]),
          ]);
          if (located.code === 0) {
            const lines = located.stdout.trim().split(/\r?\n/);
            for (let index = 0; index < stateFiles.length; index += 1) {
              const locatedPath = lines[index];
              if (locatedPath && fs.existsSync(path.resolve(repoRoot, locatedPath))) return stateFiles[index][1];
            }
          }
          const unmerged = await runOp("git", ["--no-pager", "--literal-pathspecs", "ls-files", "-u", "-z"]);
          if (unmerged.code === 0 && unmerged.stdout.trim()) return "entradas não mescladas no índice";
          const head = await runOp("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "--verify", "-q", "HEAD"]);
          if (head.code === 0) {
            const branch = await runOp("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "--abbrev-ref", "HEAD"]);
            if (branch.stdout.trim() === "HEAD") return "HEAD destacado (detached)";
          }
          return null;
        };

        const unpublishedLines = async (): Promise<string[]> => {
          const count = await runOp("git", ["--no-pager", "--literal-pathspecs", "rev-list", "--count", "HEAD", "--not", "--remotes"]);
          const total = count.code === 0 ? Number.parseInt(count.stdout.trim(), 10) : Number.NaN;
          if (!Number.isFinite(total)) return ["Commits ainda não publicados: não foi possível listar."];
          if (total === 0) return ["Commits ainda não publicados: nenhum."];
          const logRun = await runOp("git", ["--no-pager", "--literal-pathspecs", "log", "--format=%H%x09%s", "-n", "20", "HEAD", "--not", "--remotes"]);
          const lines: string[] = [`Commits ainda não publicados (${total}):`];
          if (logRun.code === 0) {
            for (const line of logRun.stdout.split(/\r?\n/)) {
              if (!line.trim()) continue;
              const tab = line.indexOf("\t");
              const hash = (tab >= 0 ? line.slice(0, tab) : line).trim();
              const subject = stripControlChars(tab >= 0 ? line.slice(tab + 1) : "").replace(/\s+/g, " ").trim().slice(0, 120);
              const mark = approvedCommits.has(approvedCommitKey(repoRoot, hash)) ? "" : " — sem registro de aprovação";
              lines.push(`${hash.slice(0, 8)} ${subject}${mark}`.trimEnd());
            }
          }
          const listed = lines.length - 1;
          if (total > listed) lines.push(`… e mais ${total - listed} commit(s) não listados`);
          return lines;
        };

        /**
         * Windows pathspecs are case-sensitive in git even on NTFS: replace each requested
         * name with the spelling from the index/HEAD (or a case-folded walk on disk), so
         * `A.TXT` commits the tracked `a.txt` instead of failing with "did not match".
         */
        const canonicalizePaths = async (paths: string[]): Promise<string[]> => {
          if (!paths.length) return paths;
          const byFold = new Map<string, string>();
          const harvest = (run: ExecDone): void => {
            if (run.code !== 0) return;
            for (const name of run.stdout.split("\0")) {
              if (!name) continue;
              const normalized = name.replace(/\\/g, "/");
              trackedFolds.add(foldPath(path.resolve(repoRoot, normalized)));
              const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
              if (!byFold.has(key)) byFold.set(key, normalized);
            }
          };
          harvest(await runOp("git", ["--no-pager", "--literal-pathspecs", "ls-files", "-z"]));
          harvest(await runOp("git", ["--no-pager", "--literal-pathspecs", "ls-tree", "-r", "--name-only", "-z", "HEAD"]));
          return paths.map((entry) => {
            const norm = repoRelative(entry);
            const tracked = byFold.get(process.platform === "win32" ? norm.toLowerCase() : norm);
            if (tracked) return tracked;
            if (process.platform !== "win32") return entry;
            let current = repoRoot;
            const actual: string[] = [];
            for (const part of norm.split("/")) {
              let names: string[];
              try {
                names = fs.readdirSync(current);
              } catch {
                return entry;
              }
              const found = names.find((name) => name.toLowerCase() === part.toLowerCase());
              if (!found) return entry;
              actual.push(found);
              current = path.join(current, found);
            }
            return actual.join("/");
          });
        };
        if (rawPaths.length) rawPaths = await canonicalizePaths(rawPaths);

        if (op === "status" || op === "diff" || op === "log") {
          if (rawPaths.length) {
            const problem = validatePaths(rawPaths);
            if (problem) return fail(problem, { op });
          }
          if (op === "status") {
            const result = await runOp("git", ["--no-pager", "--literal-pathspecs", "status", "--short", "--branch", ...(rawPaths.length ? ["--", ...rawPaths] : [])]);
            return done(op, result, `Status of ${repoRoot}:`);
          }
          if (op === "diff") {
            const head = await runOp("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "--verify", "HEAD"]);
            const base = ["--no-pager", "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv"];
            const argv = head.code === 0 ? [...base, "HEAD", "--", ...rawPaths] : [...base, "--", ...rawPaths];
            const result = await runOp("git", argv);
            return done(op, result, `Diff of ${repoRoot}:`);
          }
          const result = await runOp("git", [
            "--no-pager",
            "--literal-pathspecs",
            "log",
            "--no-ext-diff",
            "--no-textconv",
            "--oneline",
            "-20",
            ...(rawPaths.length ? ["--", ...rawPaths] : []),
          ]);
          return done(op, result, `Log of ${repoRoot}:`);
        }

        // Mutations from here on: confirm in pt-BR, with a fresh Verdict check at the end.
        const needsVerdict = op !== "branch";
        let branchName = "";
        let remoteName = "";
        let actionLabel = "";
        let filesLabel = "—";
        let messageLabel = "";

        if (op === "branch") {
          branchName = text(args.branch) ?? "";
          if (!branchName || !validBranchName(branchName)) return fail(`Maestro Git: invalid branch name "${branchName}".`, { op });
          actionLabel = `criar a branch ${branchName} e trocar para ela`;
        }
        if (op === "commit") {
          const message = text(args.message) ?? "";
          if (!message.trim()) return fail("Maestro Git: commit requires a non-empty message.", { op });
          if (!rawPaths.length) return fail("Maestro Git: commit requires explicit paths.", { op });
          const problem = validatePaths(rawPaths);
          if (problem) return fail(problem, { op });
          actionLabel = `commit de ${rawPaths.length} arquivo(s)`;
          filesLabel = rawPaths
            .map((entry) => path.relative(repoRoot, path.resolve(repoRoot, entry)).replace(/\\/g, "/"))
            .join("\n");
          messageLabel = message;
        }
        if (op === "push") {
          remoteName = text(args.remote) ?? "";
          if (!remoteName || !REMOTE_NAME_RE.test(remoteName)) return fail(`Maestro Git: invalid remote "${remoteName}".`, { op });
          branchName = await branchNow();
          if (!branchName || branchName === "HEAD") return fail("Maestro Git: cannot push from a detached HEAD.", { op });
          if (branchName === "main" || branchName === "master") {
            return fail(`Maestro Git: refusing to push branch ${branchName} directly. Publish from a feature branch.`, { op });
          }
          const remote = await runOp("git", ["--no-pager", "--literal-pathspecs", "remote", "get-url", remoteName]);
          if (remote.code !== 0) return fail(`Maestro Git: remote does not exist: ${remoteName}`, { op });
          actionLabel = `push da branch ${branchName} para ${remoteName} (com upstream)`;
          filesLabel = `branch ${branchName} -> ${remoteName}`;
        }
        if (op === "pr") {
          const title = text(args.title) ?? "";
          const body = text(args.body) ?? "";
          const base = text(args.base) ?? "";
          if (!title.trim() || !body.trim()) return fail("Maestro Git: pr requires a title and a body.", { op });
          if (!base || !validBranchName(base)) return fail(`Maestro Git: invalid base branch "${base}".`, { op });
          actionLabel = `criar PR com base em ${base}`;
          filesLabel = `branch atual -> ${base}`;
          messageLabel = title;
        }

        const pendingCommits = op === "push" || op === "pr" ? await unpublishedLines() : [];

        let gate: VerdictGate | undefined;
        let shownRevision: string | undefined;
        if (needsVerdict) {
          gate = classifyVerdict(queryVerdict(sessionId), repoRoot);
          if (gate.kind === "blocked") {
            return fail(`Maestro Git: blocked before confirmation — ${gate.label}. Fix the verification state first; nothing was asked or executed.`, { op });
          }
          shownRevision = gate.answer?.revision;
        }

        // Commit plan against the approved `paths`: verified without them means "could not check".
        let commitPaths = rawPaths;
        let commitFullyApproved = false;
        let approvedRequested: string[] = [];
        let unapprovedRequested: string[] = [];
        let approvedMap: Map<string, string> | null = null;
        let pathsUnknown = false;
        let pendingApprovedOutside: string[] = [];
        if (op === "commit" && (gate?.kind === "verified" || gate?.kind === "partial")) {
          approvedMap = approvedFoldMap(gate.answer);
          if (!approvedMap) {
            pathsUnknown = true;
          } else {
            for (const entry of rawPaths) {
              (approvedMap.has(requestedFold(entry)) ? approvedRequested : unapprovedRequested).push(entry);
            }
            if (!unapprovedRequested.length) {
              commitFullyApproved = true;
              const requested = new Set(rawPaths.map(requestedFold));
              const pending = await pendingFolds();
              for (const [fold, label] of approvedMap) {
                if (!requested.has(fold) && pending.has(fold)) pendingApprovedOutside.push(label);
              }
            }
          }
        }

        if (op === "commit") {
          const progress = await inProgressLabel();
          if (progress) {
            return fail(`Maestro Git: repositório com ${progress} — conclua esse estado antes de commitar com maestro_git; nada foi executado.`, { op });
          }
          const related = await relatedStagedOutside(rawPaths);
          if (related.length) {
            return fail(
              `Maestro Git: o índice real tem mudança preparada em caminho relacionado fora do pedido: ${related.join(", ")}; conclua ou inclua esses caminhos no pedido; nada foi executado.`,
              { op },
            );
          }
        }

        if (!ctx.hasUI) {
          return fail("Maestro Git: no UI available to confirm this action; nothing was executed.", { op });
        }
        const verdictLine = gate ? `Estado do Verdict: ${gate.label}` : "Estado do Verdict: não consultado para branch";
        if (approvedMap && unapprovedRequested.length) {
          if (typeof ctx.ui?.select !== "function") {
            return fail("Maestro Git: no UI available to choose which files to commit; nothing was executed.", { op });
          }
          const approvedList = approvedRequested.length ? approvedRequested.map(repoRelative).join("\n") : "(nenhum)";
          const unapprovedList = unapprovedRequested.map(repoRelative).join("\n");
          const groups = `Arquivos aprovados:\n${approvedList}\nFora da revisão do Verdict:\n${unapprovedList}`;
          const question = [
            `Maestro Git: confirmar commit — ${rawPaths.length} arquivo(s)${messageLabel ? `, mensagem: ${messageLabel}` : ""}`,
            verdictLine,
            "Como commitar?",
          ].join("\n");
          const options = [
            ...(approvedRequested.length
              ? [{ label: "Commitar só os aprovados", description: `Commite apenas os aprovados.\n${groups}` }]
              : []),
            { label: "Commitar todos", description: `Commite todos os ${rawPaths.length} arquivo(s), incluindo os fora da revisão.\n${groups}` },
            { label: "Cancelar", description: `Não commitar nada.\n${groups}` },
          ];
          const choice: unknown = await ctx.ui.select(question, options);
          if (choice === "Commitar só os aprovados") {
            commitPaths = approvedRequested;
            commitFullyApproved = true;
          } else if (choice === "Commitar todos") {
            commitPaths = rawPaths;
          } else {
            return fail(`Maestro Git: "commit" cancelled by the operator; nothing was executed.`, { op });
          }
        } else {
          if (typeof ctx.ui?.confirm !== "function") {
            return fail("Maestro Git: no UI available to confirm this action; nothing was executed.", { op });
          }
          const details = [
            `Repositório: ${repoRoot}`,
            `Ação: ${actionLabel}`,
            `Arquivos: ${filesLabel}`,
            ...(messageLabel ? [`Mensagem: ${messageLabel}`] : []),
            ...pendingCommits,
            ...(pathsUnknown ? ["Arquivos do Verdict: não foi possível conferir os arquivos (a resposta não trouxe paths; Verdict antigo?)."] : []),
            ...(pendingApprovedOutside.length
              ? ["Aviso: arquivos aprovados com mudança pendente fora deste commit:", ...pendingApprovedOutside.map((entry) => `- ${entry}`)]
              : []),
            verdictLine,
            "Autorizar esta ação?",
          ].join("\n");
          const accepted = await ctx.ui.confirm(`Maestro Git: confirmar ${op}`, details);
          if (!accepted) return fail(`Maestro Git: "${op}" declined by the operator; nothing was executed.`, { op });
        }

        if (needsVerdict && gate) {
          const fresh = classifyVerdict(queryVerdict(sessionId), repoRoot);
          if (fresh.kind === "blocked") {
            return fail(`Maestro Git: blocked after confirmation — ${fresh.label}. Nothing was executed.`, { op });
          }
          if ((gate.kind === "verified" || gate.kind === "partial") && fresh.kind !== "verified" && fresh.kind !== "partial") {
            return fail(
              `Maestro Git: the Verdict approval changed during confirmation (${fresh.label}); nothing was executed. Ask again.`,
              { op },
            );
          }
          if (shownRevision !== undefined && fresh.answer?.revision !== shownRevision) {
            return fail(
              `Maestro Git: a revisão do Verdict mudou durante a confirmação (revision ${shownRevision} → ${fresh.answer?.revision ?? "<none>"}); nada foi executado. Peça novamente.`,
              { op },
            );
          }
          if (approvedMap) {
            const freshMap = approvedFoldMap(fresh.answer);
            if (!freshMap) {
              return fail("Maestro Git: the approved file list could no longer be checked during confirmation; nothing was executed. Ask again.", { op });
            }
            const lost = approvedRequested.filter((entry) => !freshMap.has(requestedFold(entry)));
            if (lost.length) {
              return fail(
                `Maestro Git: a aprovação do Verdict mudou durante a confirmação: ${lost.map(repoRelative).join(", ")} deixou de ser aprovado; nada foi executado. Peça novamente.`,
                { op },
              );
            }
            commitFullyApproved = commitPaths.every((entry) => freshMap.has(requestedFold(entry)));
          }
          if (op === "commit") {
            const progressAgain = await inProgressLabel();
            if (progressAgain) {
              return fail(`Maestro Git: repositório com ${progressAgain} — conclua esse estado antes de commitar com maestro_git; nada foi executado.`, { op });
            }
          }
        }

        if (op === "branch") {
          const result = await runOp("git", ["--no-pager", "--literal-pathspecs", "checkout", "-b", branchName]);
          return done(op, result, `Branch ${branchName} created and checked out in ${repoRoot}:`);
        }
        if (op === "commit") {
          const message = text(args.message) ?? "";
          // Temporary-index method: build the commit in a throwaway index outside the
          // repo (GIT_INDEX_FILE), seeded from HEAD. The user's real index is never
          // touched until after a successful commit, and then only for committed paths.
          const tmpIndex = path.join(os.tmpdir(), `maestro-index-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`);
          // pi.exec cannot pass env, so spawn git directly: GIT_INDEX_FILE goes only
          // to this child (and its hooks), never to the shared process environment.
          const runTemp = (argv: string[], input?: string): Promise<ExecDone> => {
            const { promise, resolve } = Promise.withResolvers<ExecDone>();
            const child = spawn("git", argv, {
              cwd: repoRoot,
              env: { ...process.env, GIT_INDEX_FILE: tmpIndex },
              signal,
              windowsHide: true,
            });
            let stdout = "";
            let stderr = "";
            let overflow = false;
            const onData = (target: "stdout" | "stderr") => (chunk: Buffer): void => {
              const text = chunk.toString();
              if (stdout.length + stderr.length + text.length > 64 * 1024 * 1024) {
                overflow = true;
                child.kill();
                return;
              }
              if (target === "stdout") stdout += text;
              else stderr += text;
            };
            child.stdout?.on("data", onData("stdout"));
            child.stderr?.on("data", onData("stderr"));
            const finish = (code: number): void => {
              const body = [stdout, stderr].filter(Boolean).join("\n");
              resolve({ code, stdout, stderr, combined: overflow ? `${body}\n[output limit]` : body });
            };
            child.on("error", () => finish(1));
            child.on("close", (code) => finish(overflow ? 1 : (code ?? 1)));
            if (input !== undefined) child.stdin?.write(input);
            child.stdin?.end();
            return promise;
          };
          const cleanupTemp = (): void => {
            try {
              fs.rmSync(tmpIndex, { force: true });
              fs.rmSync(`${tmpIndex}.lock`, { force: true });
            } catch {
              // Temp cleanup is best-effort; the OS reaps os.tmpdir() yearly.
            }
          };
          try {
            const headRun = await runOp("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "--verify", "-q", "HEAD"]);
            const seeded = headRun.code === 0
              ? await runTemp(["--no-pager", "--literal-pathspecs", "read-tree", "HEAD"])
              : await runTemp(["--no-pager", "--literal-pathspecs", "read-tree", "--empty"]);
            if (seeded.code !== 0) return done(op, seeded, "Maestro Git: seeding the temporary index failed; nothing was committed:");
            // Prepared modes (e.g. `update-index --chmod=+x`) live only in the real
            // index: carry those entries into the temp index before applying disk
            // state, so a later `git add` under core.fileMode=false keeps the mode.
            const realEntries = await runOp("git", ["--no-pager", "--literal-pathspecs", "ls-files", "-s", "-z", "--", ...commitPaths]);
            if (realEntries.code === 0 && realEntries.stdout) {
              const loaded = await runTemp(["--no-pager", "--literal-pathspecs", "update-index", "-z", "--index-info"], realEntries.stdout);
              if (loaded.code !== 0) return done(op, loaded, "Maestro Git: carrying prepared index entries failed; nothing was committed:");
            }
            // Tracked file replaced by a directory: drop its entry from the temp index
            // first, or git add refuses to index the directory over the file.
            for (const entry of commitPaths) {
              // A tracked file sitting where a requested path's parent now is
              // (`a.txt` -> `a.txt/b`) blocks staging descendents; drop that exact
              // temp-index entry first (the full-diff invariant below then decides
              // whether its deletion may enter the commit at all).
              const parts = entry.split("/");
              for (let depth = 1; depth < parts.length; depth += 1) {
                const ancestor = parts.slice(0, depth).join("/");
                const listedAncestor = await runTemp(["--no-pager", "--literal-pathspecs", "ls-files", "-z", "--", ancestor]);
                if (listedAncestor.code !== 0 || !listedAncestor.stdout.split("\0").includes(ancestor)) continue;
                const dropped = await runTemp(["--no-pager", "--literal-pathspecs", "rm", "--cached", "--ignore-unmatch", "-q", "--", ancestor]);
                if (dropped.code !== 0) return done(op, dropped, "Maestro Git: staging a replaced ancestor failed; nothing was committed:");
              }
              let isDir = false;
              try {
                isDir = fs.statSync(path.resolve(repoRoot, entry)).isDirectory();
              } catch {
                isDir = false;
              }
              if (!isDir) continue;
              const listed = await runTemp(["--no-pager", "--literal-pathspecs", "ls-files", "-z", "--", entry]);
              if (listed.code !== 0 || !listed.stdout.split("\0").includes(entry)) continue;
              const removed = await runTemp(["--no-pager", "--literal-pathspecs", "rm", "-r", "--cached", "--ignore-unmatch", "-q", "--", entry]);
              if (removed.code !== 0) return done(op, removed, "Maestro Git: staging the replaced-file deletion failed; nothing was committed:");
            }
            const added = await runTemp(["--no-pager", "--literal-pathspecs", "add", "-A", "--", ...commitPaths]);
            if (added.code !== 0) return done(op, added, "Maestro Git: staging the given paths failed; nothing was committed:");
            // Full diff of the temp index against HEAD (no pathspec): anything outside
            // the confirmed list — a directory swapped for a file deleting children, a
            // submodule gitlink plus a stray — aborts before the commit exists.
            const staged = await runTemp(["--no-pager", "--literal-pathspecs", "diff", "--cached", "--root", "--name-only", "-z", "--no-renames"]);
            if (staged.code !== 0) return done(op, staged, "Maestro Git: could not list what the commit would change; nothing was committed:");
            const confirmed = new Set(commitPaths.map(requestedFold));
            const changed = staged.stdout.split("\0").filter(Boolean);
            const extras = changed.filter((name) => !confirmed.has(requestedFold(name)));
            if (extras.length) {
              return fail(
                `Maestro Git: o commit alteraria caminhos fora da lista confirmada: ${extras.join(", ")}; nada foi executado. Peça de novo incluindo esses caminhos.`,
                { op },
              );
            }
            if (!changed.length) {
              return fail("Maestro Git: nenhuma mudança nos caminhos pedidos — nada para commitar.", { op });
            }
            const unchanged = commitPaths.filter((entry) => !changed.some((name) => requestedFold(name) === requestedFold(entry)));
            const plannedTreeRun = await runTemp(["--no-pager", "--literal-pathspecs", "write-tree"]);
            if (plannedTreeRun.code !== 0) return done(op, plannedTreeRun, "Maestro Git: could not write the planned tree; nothing was committed:");
            const plannedTree = plannedTreeRun.stdout.trim();
            // Snapshot real-index entries right before committing: whoever stages new
            // content for a confirmed path during a slow hook must not lose it to reset.
            const preCommitEntries = await realIndexEntries(commitPaths);
            const expectedRun = await runOp("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "--verify", "-q", "HEAD"]);
            const expectedHead = expectedRun.code === 0 ? expectedRun.stdout.trim() : "";
            const result = await runTemp(["--no-pager", "--literal-pathspecs", "commit", "-m", message]);
            if (result.code !== 0) return done(op, result, "Maestro Git: commit failed:");
            // Post-commit conference, no fallbacks: read the new hash and its real file
            // list (plumbing diff-tree, immune to user diff config), and confirm the
            // parent is the HEAD seen before committing. Any failure here means: the
            // commit exists, but it is NOT recorded as approved and the real index is
            // NOT synced — the operator syncs manually after inspecting it.
            const headAfter = await runOp("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "HEAD"]);
            const newHead = headAfter.code === 0 ? headAfter.stdout.trim() : "";
            let postFailure: string | null = newHead ? null : "não foi possível ler o hash do commit";
            if (!postFailure) {
              const parentRun = await runOp("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "--verify", "-q", `${newHead}^`]);
              const parentOk = expectedHead
                ? parentRun.code === 0 && parentRun.stdout.trim() === expectedHead
                : parentRun.code !== 0;
              if (!parentOk) postFailure = "o pai do commit difere do HEAD anterior";
            }
            let committedNames: string[] = [];
            if (!postFailure) {
              const treeRun = await runOp("git", ["--no-pager", "--literal-pathspecs", "diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", "--no-renames", newHead]);
              if (treeRun.code === 0) committedNames = treeRun.stdout.split("\0").filter(Boolean);
              else postFailure = "não foi possível listar os arquivos do commit";
            }
            // Compare TREES, not names: a sibling swapped in by a post-commit hook has
            // the same parent and names but different content/tree.
            let commitTree = "";
            let tempTreeAfter = "";
            if (!postFailure) {
              const commitTreeRun = await runOp("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "--verify", "-q", `${newHead}^{tree}`]);
              const tempTreeRun = await runTemp(["--no-pager", "--literal-pathspecs", "write-tree"]);
              if (commitTreeRun.code === 0 && tempTreeRun.code === 0) {
                commitTree = commitTreeRun.stdout.trim();
                tempTreeAfter = tempTreeRun.stdout.trim();
              } else {
                postFailure = "não foi possível comparar as árvores do commit";
              }
            }
            const treeMatchesPlanned = !postFailure && commitTree !== "" && commitTree === plannedTree;
            const treeMatchesTemp = !postFailure && commitTree !== "" && commitTree === tempTreeAfter;
            const hookExtras = postFailure ? [] : committedNames.filter((name) => !confirmed.has(requestedFold(name)));
            const committedFolds = new Set(committedNames.map(requestedFold));
            const inCommit = committedNames.filter((name) => confirmed.has(requestedFold(name)));
            const droppedFromCommit = changed.filter((entry) => !committedFolds.has(requestedFold(entry)));
            // Sync only the intersection (confirmed ∩ actually committed); alien staged
            // work survives. A related path staged during the commit, or a confirmed
            // entry changed during it, must not be clobbered by reset: skip + warn.
            const stagedNow = postFailure ? [] : await stagedIndexNames();
            const changedFolds = new Set(changed.map(requestedFold));
            const conflictStaged = stagedNow.filter(
              (name) => !committedFolds.has(requestedFold(name)) && !changedFolds.has(requestedFold(name)) && inCommit.some((entry) => pathRelated(name, entry)),
            );
            const postCommitEntries = postFailure ? new Map<string, string>() : await realIndexEntries(inCommit);
            const changedDuringCommit = inCommit.filter(
              (entry) => postCommitEntries.get(requestedFold(entry)) !== preCommitEntries.get(requestedFold(entry)),
            );
            const syncPaths = postFailure || !treeMatchesTemp ? [] : inCommit.filter(
              (entry) => !conflictStaged.some((name) => pathRelated(name, entry)) && !changedDuringCommit.includes(entry),
            );
            const relatedSkipped = inCommit.filter((entry) => !syncPaths.includes(entry) && !changedDuringCommit.includes(entry));
            const sync: ExecDone = syncPaths.length
              ? await runOp("git", ["--no-pager", "--literal-pathspecs", "reset", "-q", "--", ...syncPaths])
              : { code: 0, stdout: "", stderr: "", combined: "" };
            const warnings: string[] = [];
            if (unchanged.length) warnings.push(`Sem mudança (avisado, commit segue): ${unchanged.map(repoRelative).join(", ")}`);
            if (postFailure) {
              warnings.push(
                `Aviso: o commit existe${newHead ? ` (${newHead.slice(0, 12)})` : ""}, mas a conferência pós-commit falhou (${postFailure}) — não registrado como aprovado e o índice real não foi sincronizado. Confira com git show --name-only HEAD e sincronize manualmente com: git reset -q -- ${changed.join(" ")}`,
              );
            }
            if (hookExtras.length) warnings.push(`Aviso: um hook acrescentou ao commit caminhos fora da lista confirmada: ${hookExtras.join(", ")} — este commit não foi registrado como aprovado.`);
            if (!postFailure && !treeMatchesPlanned) {
              warnings.push("Aviso: o conteúdo do commit mudou depois da revisão (árvore diferente da planejada) — não registrado como aprovado.");
            }
            if (!postFailure && !treeMatchesTemp) {
              warnings.push(
                `Aviso: a árvore do commit difere da do índice temporário — índice real não sincronizado. Confira com git show --name-only HEAD e sincronize manualmente com: git reset -q -- ${(inCommit.length ? inCommit : changed).join(" ")}`,
              );
            }
            if (droppedFromCommit.length && !postFailure) {
              warnings.push(`Aviso: ficou fora do commit (não sincronizado, índice real mantido): ${droppedFromCommit.join(", ")}`);
            }
            if (conflictStaged.length) {
              warnings.push(`Aviso: mudança preparada durante o commit em caminho relacionado (${conflictStaged.join(", ")}) — não sincronizado: ${relatedSkipped.join(", ")}`);
            }
            if (changedDuringCommit.length) {
              warnings.push(`Aviso: a entrada do índice real mudou durante o commit em ${changedDuringCommit.join(", ")} — não sincronizado; o conteúdo preparado foi mantido.`);
            }
            if (!postFailure && sync.code !== 0) {
              warnings.push(`Aviso: o índice real não foi sincronizado (${sync.combined.trim()}); o commit está válido. Corrija com: git reset -q -- ${syncPaths.join(" ")}`);
            }
            if (commitFullyApproved && !postFailure && treeMatchesPlanned && !hookExtras.length && newHead) {
              approvedCommits.add(approvedCommitKey(repoRoot, newHead));
            }
            return done(op, result, ["Committed exactly the given paths:", ...warnings].join("\n"));
          } finally {
            cleanupTemp();
          }
        }
        if (op === "push") {
          const result = await runOp("git", ["--no-pager", "--literal-pathspecs", "push", "-u", remoteName, branchName]);
          return done(op, result, `Pushed ${branchName} to ${remoteName}:`);
        }
        const result = await runOp("gh", [
          "pr",
          "create",
          "--title",
          text(args.title) ?? "",
          "--body",
          text(args.body) ?? "",
          "--base",
          text(args.base) ?? "",
        ]);
        return done(op, result, "Pull request created:");
      } catch (error) {
        pi.logger.warn("[maestro] git execution failed", error);
        return fail(`Maestro Git: execution failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });
}
