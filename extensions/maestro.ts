import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const ENTRY_TYPE = "bsk.maestro";
const QUERY_CHANNEL = "verdict:query";
const HEALTH_CHANNEL = "maestro:health";
const VERDICT_HEALTH_CHANNEL = "verdict:health";
const STATUS_KEY = "maestro";

/**
 * Principal instances (one entry per instance key, with agent id + current mode) and
 * child->parent links. Module scope on purpose: subagent sessions get a different
 * `pi.events` bus than the main session (proven in a real RPC session), but imported
 * factories share this module — the only channel that reaches a sub. Nothing here
 * caches a mode in a subagent: the walk reads the principal's entry at call time.
 */
const sharedPrincipals = new Map<string, { agentId: string; mode: Mode; cwd?: string }>();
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
  /** Partial seal: attributed subset approved while the global result stays `unverified`; absent unless a valid independent pass covers part of the current revision. */
  partialPaths?: string[];
  /** Additive v1: true ONLY for an authentic FAIL of the current revision (never for absence of review). */
  technicalFailure?: boolean;
  /** Authenticity of a `verified` answer: `false` with reviewer "main" is the main agent's self-review after a provider failure — never an independent full seal. Absent on old Verdicts. */
  independent?: boolean;
  reviewer?: string;
  /** Verdict revision string shown at question time; absent/`null` on old Verdicts and clean trees. */
  revision?: string;
  /** True when the root was fixed manually in the Verdict; absent on old Verdicts. */
  pinned?: boolean;
  /** Who fixed the root: operator (`/verdict on|once <folder>`) or delegation (Project root line / write destination). Absent on old Verdicts (= operator). */
  pinnedBy?: "operator" | "delegation" | null;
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
  maestro_locate_project: true,
  maestro_fleet: true,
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

/**
 * Known project roots for name-only discovery: `<volume>:\Projetos` and any ancestor of the
 * session cwd itself named `Projetos`. One directory listing each, depth 1, live — no disk
 * sweep; only directory paths ever leave this code, never contents.
 */
const PROJECTS_DIR = "Projetos";

const knownProjectRoots = (cwd: string): string[] => {
  const resolved = path.resolve(cwd);
  const roots: string[] = [path.join(path.parse(resolved).root, PROJECTS_DIR)];
  for (let dir = resolved; ; dir = path.dirname(dir)) {
    if (foldPath(path.basename(dir)) === foldPath(PROJECTS_DIR)) roots.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
  }
  const seen = new Set<string>();
  return roots.filter((root) => {
    const key = foldPath(path.resolve(root));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** Direct child directories of the known roots (names only; symlinks to dirs count). */
const projectDirs = (cwd: string): string[] => {
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const root of knownProjectRoots(cwd)) {
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const abs = path.join(root, name);
      let stat: fs.Stats | undefined;
      try {
        stat = fs.statSync(abs);
      } catch {
        stat = undefined;
      }
      if (!stat?.isDirectory()) continue;
      const key = foldPath(path.resolve(abs));
      if (seen.has(key)) continue;
      seen.add(key);
      dirs.push(abs);
    }
  }
  return dirs;
};

/** Exact folder-name match (case folded on win32, like paths); a bare name, never a path. */
const validProjectName = (value: unknown): string | null => {
  const name = text(value)?.trim();
  if (!name || name === "." || name === ".." || /[\\/]/.test(name) || /[\0-\u001f\u007f]/.test(name)) return null;
  return name;
};

type ProjectMention = { name: string; candidates: string[] };

/** A tracked file regenerated by a build: `path` is committed, `source` is the ignored build output it copies. */
type GeneratedCopy = { path: string; source: string };
type CatalogEntry = { name: string; root: string; aliases: string[]; generatedCopies?: GeneratedCopy[] };
type CatalogLoad = { file: string; status: "absent" | "ok" | "invalid"; entries: CatalogEntry[]; errors: string[] };

let catalogCache: { file: string; mtimeMs: number; ctimeMs: number; size: number; load: CatalogLoad } | null = null;

const catalogFileOf = (cwd: string): string => path.join(path.resolve(cwd), ".omp", "projects.json");

const isExistingDir = (dir: string): boolean => {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

/** Interpolation syntax in catalog data is refused: catalog text is data, never shell or instructions. */
const hasInterpolation = (value: string): boolean => /\$\{|\$\(|`|%[A-Za-z_][A-Za-z0-9_]*%/.test(value);

/** Catalog name/alias: same bare-name rules as folder names, plus no interpolation syntax. */
const validCatalogToken = (value: unknown): string | null => {
  const token = text(value)?.trim();
  if (!token || token === "." || token === ".." || /[\\/]/.test(token) || /[\0-\u001f\u007f-\u009f]/.test(token) || hasInterpolation(token)) return null;
  return token;
};

/** Generated-copy relpath: `/` separators only, no spaces (the literal command tokenizes on them), glob/pathspec/shell syntax or dot segments. */
const validGeneratedRelPath = (value: unknown): string | null => {
  const rel = text(value);
  if (!rel || rel !== rel.trim() || /\s/.test(rel) || /[\\]/.test(rel) || /[\0-\u001f\u007f-\u009f]/.test(rel) || hasInterpolation(rel)) return null;
  if (/[*?[\]{}:;'"`$|&<>()%#~^!]/.test(rel)) return null;
  const parts = rel.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("-"))) return null;
  return rel;
};

/** Parse `generatedCopies`; null = any defect poisons the whole list (fail closed, entry keeps resolving). */
const parseGeneratedCopies = (raw: unknown): GeneratedCopy[] | null => {
  if (!Array.isArray(raw)) return null;
  const copies: GeneratedCopy[] = [];
  for (const item of raw) {
    const body = record(item);
    const copyPath = body ? validGeneratedRelPath(body.path) : null;
    const source = body ? validGeneratedRelPath(body.source) : null;
    if (!copyPath || !source) return null;
    if (copies.some((kept) => foldPath(kept.path) === foldPath(copyPath) || foldPath(kept.source) === foldPath(source))) return null;
    copies.push({ path: copyPath, source });
  }
  return copies;
};

/**
 * Optional local catalog at `<cwd>/.omp/projects.json`: {"projects":[{"name":…,"root":…,"aliases":[…]}]}.
 * Never created here. Stat-only recheck per call; the file is re-read only when mtime/ctime/size
 * change (`force` in doctor). Invalid entries are skipped with an error for doctor and never
 * resolve; automatic discovery keeps working without the file.
 */
const loadCatalog = (cwd: string, force = false): CatalogLoad => {
  const file = catalogFileOf(cwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return { file, status: "absent", entries: [], errors: [] };
  }
  if (!stat.isFile()) return { file, status: "invalid", entries: [], errors: [`não é um arquivo regular: ${file}`] };
  if (
    !force &&
    catalogCache &&
    catalogCache.file === file &&
    catalogCache.mtimeMs === stat.mtimeMs &&
    catalogCache.ctimeMs === stat.ctimeMs &&
    catalogCache.size === stat.size
  ) {
    return catalogCache.load;
  }
  const errors: string[] = [];
  const entries: CatalogEntry[] = [];
  if (stat.size > 1024 * 1024) {
    errors.push(`arquivo grande demais (limite 1 MiB): ${file}`);
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      errors.push(`JSON inválido: ${error instanceof Error ? error.message : String(error)}`);
    }
    const body = errors.length ? undefined : record(parsed);
    if (!errors.length && !body) errors.push('a raiz deve ser um objeto com a chave "projects"');
    const listRaw = Array.isArray(body?.projects) ? (body.projects as unknown[]) : undefined;
    if (!errors.length && !listRaw) errors.push('"projects" deve ser uma lista de projetos');
    if (listRaw) {
      for (let index = 0; index < listRaw.length; index += 1) {
        const label = `projeto ${index + 1}`;
        const entry = record(listRaw[index]);
        if (!entry) {
          errors.push(`${label}: entrada não é um objeto`);
          continue;
        }
        const name = validCatalogToken(entry.name);
        if (!name) {
          errors.push(`${label}: "name" ausente ou inválido (nome puro, sem caminho)`);
          continue;
        }
        const shown = `${label} "${name}"`;
        const rawRoot = text(entry.root)?.trim();
        if (!rawRoot) {
          errors.push(`${shown}: "root" ausente ou inválido`);
          continue;
        }
        if (/[\0-\u001f\u007f-\u009f]/.test(rawRoot) || hasInterpolation(rawRoot)) {
          errors.push(`${shown}: "root" com caracteres de controle ou interpolação recusado: ${rawRoot}`);
          continue;
        }
        if (/^[\\/][\\/]/.test(rawRoot)) {
          errors.push(`${shown}: "root" de rede (UNC) recusado: ${rawRoot}`);
          continue;
        }
        if (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(rawRoot)) {
          errors.push(`${shown}: "root" deve ser caminho absoluto com drive no Windows: ${rawRoot}`);
          continue;
        }
        if (!path.isAbsolute(rawRoot)) {
          errors.push(`${shown}: "root" deve ser caminho absoluto local: ${rawRoot}`);
          continue;
        }
        if (rawRoot.split(/[\\/]+/).some((part) => part === "..")) {
          errors.push(`${shown}: "root" com segmento ".." recusado: ${rawRoot}`);
          continue;
        }
        const root = path.resolve(rawRoot);
        if (!isExistingDir(root)) {
          errors.push(`${shown}: raiz inexistente ou não é diretório: ${root}`);
          continue;
        }
        const aliases: string[] = [];
        let aliasesBad = false;
        if (entry.aliases !== undefined) {
          if (!Array.isArray(entry.aliases)) {
            errors.push(`${shown}: "aliases" deve ser uma lista de nomes`);
            aliasesBad = true;
          } else {
            for (const rawAlias of entry.aliases) {
              const alias = validCatalogToken(rawAlias);
              if (!alias) {
                errors.push(`${shown}: apelido inválido (nome puro, sem caminho): ${String(rawAlias)}`);
                aliasesBad = true;
                break;
              }
              if (foldPath(alias) !== foldPath(name) && !aliases.some((kept) => foldPath(kept) === foldPath(alias))) aliases.push(alias);
            }
          }
        }
        let generatedCopies: GeneratedCopy[] = [];
        if (entry.generatedCopies !== undefined) {
          const parsedCopies = parseGeneratedCopies(entry.generatedCopies);
          if (parsedCopies === null) {
            errors.push(`${shown}: "generatedCopies" inválido (lista de {path,source} relativos com "/", sem glob, escape ou duplicata); cópias ignoradas`);
          } else {
            generatedCopies = parsedCopies;
          }
        }
        if (!aliasesBad) entries.push(generatedCopies.length ? { name, root, aliases, generatedCopies } : { name, root, aliases });
      }
    }
  }
  const load: CatalogLoad = { file, status: errors.length ? "invalid" : "ok", entries, errors };
  catalogCache = { file, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, load };
  return load;
};

const catalogKeys = (entry: CatalogEntry): string[] => [entry.name, ...entry.aliases];

/** Distinct roots for one token: automatic discovery plus valid catalog entries, deduped by path equality. */
const resolveProjectCandidates = (cwd: string, query: string): string[] => {
  const wanted = foldPath(query.trim());
  const candidates: string[] = [];
  const add = (dir: string): void => {
    if (!candidates.some((kept) => samePath(kept, dir))) candidates.push(dir);
  };
  for (const dir of projectDirs(cwd)) {
    if (foldPath(path.basename(dir)) === wanted) add(dir);
  }
  for (const entry of loadCatalog(cwd).entries) {
    if (catalogKeys(entry).some((key) => foldPath(key) === wanted) && isExistingDir(entry.root)) add(entry.root);
  }
  return candidates;
};

/**
 * Names mentioned in the prompt, matched as whole phrases: discovered folder names plus
 * catalog names/aliases. Boundaries reject name characters (and a dot that continues a
 * name, as in `app.dev`), so punctuation around a citation still matches; a hit contained
 * in a longer hit at the same spot loses, so `Meu` inside a `Meu projeto` mention is not
 * a mention of folder `Meu`. Catalog roots are stat-checked only when a key actually hits.
 */
const mentionedProjects = (cwd: string, prompt: string): ProjectMention[] => {
  if (!prompt) return [];
  const dirs = projectDirs(cwd);
  const catalog = loadCatalog(cwd);
  if (!dirs.length && !catalog.entries.length) return [];
  type Hit = { name: string; dir: string; start: number; end: number };
  const hits: Hit[] = [];
  const flags = process.platform === "win32" ? "giu" : "gu";
  const collect = (phrase: string, provideDir: () => string | null): void => {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<![\\p{L}\\p{N}_-])(?<![\\p{L}\\p{N}]\\.)${escaped}(?![\\p{L}\\p{N}_-])(?!\\.[\\p{L}\\p{N}])`, flags);
    let dir: string | null | undefined;
    for (const match of prompt.matchAll(re)) {
      if (dir === undefined) dir = provideDir();
      if (!dir) return;
      hits.push({ name: phrase, dir, start: match.index, end: match.index + match[0].length });
    }
  };
  for (const dir of dirs) collect(path.basename(dir), () => dir);
  for (const entry of catalog.entries) {
    for (const key of catalogKeys(entry)) collect(key, () => (isExistingDir(entry.root) ? entry.root : null));
  }
  const kept = hits.filter(
    (hit) => !hits.some((other) => other !== hit && other.start <= hit.start && hit.end <= other.end && other.end - other.start > hit.end - hit.start),
  );
  const groups = new Map<string, ProjectMention>();
  for (const hit of kept) {
    const key = foldPath(hit.name);
    const group = groups.get(key) ?? { name: hit.name, candidates: [] };
    if (!group.candidates.some((candidate) => samePath(candidate, hit.dir))) group.candidates.push(hit.dir);
    groups.set(key, group);
  }
  return [...groups.values()];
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

/**
 * Optional routing markers for delegate tasks under one strict header contract (see
 * routeHeaderOf): line 1 `Project root: <absolute local existing directory>`, line 2
 * exactly `Maestro route: bulk-read` (large/multi-file reading with one focused
 * question, scout) or `Maestro route: code-write` plus line 3 `Reference: <existing
 * file inside that root>` (repetitive generation, sonic). Routing only ever sets
 * `agent`; the header text stays byte-identical. Anything else parses to null.
 */
const ROUTE_BULK_READ = "Maestro route: bulk-read";
const ROUTE_CODE_WRITE = "Maestro route: code-write";
type RouteKind = "bulk-read" | "code-write";
const ROUTE_AGENTS: Record<RouteKind, string> = { "bulk-read": "scout", "code-write": "sonic" };

/** UNC in any spelling (\\server\share, //server/share, mixed slashes, \\?\ device paths). */
const isUncLike = (value: string): boolean => /^[\\/]{2}/.test(value);

/** Declared route root: absolute local existing directory, realpath-resolved; UNC (any spelling) refused. */
const validRouteRoot = (value: string): string | null => {
  const candidate = value.trim();
  if (!candidate || hasInterpolation(candidate) || /[\0-\u001f\u007f-\u009f]/.test(candidate) || isUncLike(candidate)) return null;
  if (process.platform === "win32" && !WINDOWS_DRIVE_RE.test(candidate)) return null;
  if (!path.isAbsolute(candidate)) return null;
  const resolved = path.resolve(candidate);
  if (process.platform === "win32" && !WINDOWS_DRIVE_RE.test(resolved)) return null;
  try {
    const real = fs.realpathSync(resolved);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
};

/** Separator-boundary containment on already-realpath-resolved paths (case folded on win32). */
const insideRealRoot = (realCandidate: string, realRoot: string): boolean => {
  if (samePath(realCandidate, realRoot)) return true;
  const root = foldPath(realRoot);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return foldPath(realCandidate).startsWith(prefix);
};

/**
 * Code-write Reference: a real local file inside the declared root only — no UNC (any
 * spelling, mixed included), no `..` segment at all, no drive-relative form, nothing
 * outside the real root (absolute paths outside included), and symlink escape refused
 * by comparing realpaths. A directory does not count.
 */
const validReferenceFile = (reference: string, realRoot: string): boolean => {
  if (!reference || hasInterpolation(reference) || /[\0-\u001f\u007f-\u009f]/.test(reference) || isUncLike(reference)) return false;
  if (reference.split(/[\\/]+/).includes("..")) return false;
  if (/^[a-zA-Z]:[^\\/]/.test(reference)) return false;
  if (process.platform === "win32" && path.isAbsolute(reference) && !WINDOWS_DRIVE_RE.test(reference)) return false;
  // Lexical containment first: an outside absolute never reaches realpath/stat at all.
  const lexical = path.resolve(realRoot, reference);
  if (!insideRealRoot(lexical, realRoot)) return false;
  let real: string;
  try {
    real = fs.realpathSync(lexical);
  } catch {
    return false;
  }
  if (!insideRealRoot(real, realRoot)) return false;
  try {
    return fs.statSync(real).isFile();
  } catch {
    return false;
  }
};

/**
 * The only routing contract: a strict header at the very start of the contract text —
 * line 1 `Project root: <absolute local existing directory>`, line 2 exactly the marker,
 * and for code-write line 3 `Reference: <file inside that root>`. Exactly one marker line
 * and (for code-write) exactly one Reference line across every contract text: a marker in
 * a Markdown example in the body or in a later step is a duplicate and invalidates the
 * header. No valid header, no routing — nothing is injected.
 */
const routeHeaderOf = (texts: string[]): { kind: RouteKind; root: string } | null => {
  const lines = (texts[0] ?? "").split(/\r?\n/);
  const allLines = texts.flatMap((text) => text.split(/\r?\n/));
  const markerCount = allLines.filter((line) => {
    const trimmed = line.trim();
    return trimmed === ROUTE_BULK_READ || trimmed === ROUTE_CODE_WRITE;
  }).length;
  if (markerCount !== 1) return null;
  const first = lines[0]?.trim() ?? "";
  if (!first.startsWith("Project root:")) return null;
  const root = validRouteRoot(first.slice("Project root:".length));
  if (root === null) return null;
  const second = lines[1]?.trim() ?? "";
  const kind: RouteKind | null = second === ROUTE_BULK_READ ? "bulk-read" : second === ROUTE_CODE_WRITE ? "code-write" : null;
  if (kind === null) return null;
  const referenceCount = allLines.filter((line) => line.trim().startsWith("Reference:")).length;
  if (kind === "bulk-read") return referenceCount === 0 ? { kind, root } : null;
  if (referenceCount !== 1) return null;
  const third = lines[2]?.trim() ?? "";
  if (!third.startsWith("Reference:")) return null;
  return validReferenceFile(third.slice("Reference:".length).trim(), root) ? { kind, root } : null;
};

/**
 * Contract texts of one item: `[task]`, or every step of `steps` (the header lives in the
 * first step only, but marker/Reference duplicates in later steps still invalidate it).
 * Both/neither/malformed = host validates; never routed here.
 */
const contractTextsOf = (item: Record<string, unknown>): string[] | null => {
  if (Array.isArray(item.steps)) {
    if (item.task !== undefined || item.steps.length === 0 || !item.steps.every((step) => typeof step === "string")) return null;
    return item.steps as string[];
  }
  const task = text(item.task);
  return task === undefined ? null : [task];
};

/**
 * Fleet (multi-project) state: a persisted plan plus the agents linked to each target by
 * their `Project root:` first line. `entregue` only means the agent finished -- never that
 * the work was approved (only the Verdict says that). An agent without evidence stays
 * `unknown`, shown as desconhecido, never as success.
 */
type FleetAgentStatus = "running" | "completed" | "failed" | "aborted" | "unknown" | "interrupted";
type FleetAgent = { id: string | null; jobId: string | null; status: FleetAgentStatus; toolCallId?: string; index?: number; stopMissed?: boolean };
type FleetTarget = { project: string; root: string; goal: string; stopped: boolean; agents: FleetAgent[] };
type FleetItemRef = { index: number; root: string };

const FLEET_AGENT_STATUSES: Record<string, FleetAgentStatus> = {
  running: "running",
  completed: "completed",
  failed: "failed",
  aborted: "aborted",
  unknown: "unknown",
  interrupted: "interrupted",
};

const fleetTargetState = (target: FleetTarget): string => {
  if (target.agents.some((agent) => agent.status === "running")) return "rodando";
  // Parado com agente sem evidência continua desconhecido: o stop o listou, ninguém apagou a dúvida.
  if (target.stopped && target.agents.some((agent) => agent.status === "unknown")) return "desconhecido";
  if (target.stopped) return "parado";
  const last = target.agents[target.agents.length - 1];
  if (!last) return "pendente";
  if (last.status === "completed") return "entregue";
  if (last.status === "interrupted") return "interrompido";
  if (last.status === "unknown") return "desconhecido";
  return "falhou";
};

const fleetAgentLabel = (status: FleetAgentStatus): string =>
  status === "running"
    ? "rodando"
    : status === "completed"
      ? "entregue"
      : status === "interrupted"
        ? "interrompido"
        : status === "unknown"
          ? "desconhecido"
          : status === "aborted"
            ? "parado"
            : "falhou";

/** First-line declared root of one task item (realpath-resolved), or null. */
const fleetGateRoot = (item: Record<string, unknown>): string | null => {
  const texts = contractTextsOf(item);
  if (texts === null) return null;
  const first = (texts[0] ?? "").split(/\r?\n/)[0]?.trim() ?? "";
  if (!first.startsWith("Project root:")) return null;
  return validRouteRoot(first.slice("Project root:".length));
};

/** Fleet binding root: the verifier never binds to a target. */
const fleetItemRoot = (item: Record<string, unknown>): string | null =>
  item.agent === "verifier" ? null : fleetGateRoot(item);

/** Indexed first-line roots of every item of a task call (batch or flat). */
const fleetBoundItems = (input: unknown): FleetItemRef[] => {
  const args = record(input);
  if (!args) return [];
  const items: unknown[] = Array.isArray(args.tasks) ? (args.tasks as unknown[]) : [args];
  const bound: FleetItemRef[] = [];
  items.forEach((item, index) => {
    const entry = record(item);
    const root = entry ? fleetItemRoot(entry) : null;
    if (root !== null) bound.push({ index, root });
  });
  return bound;
};

/** Persisted fleet snapshot narrowing: untrusted session data, invalid pieces drop out. */
const parseFleetSnapshot = (value: unknown): FleetTarget[] | null => {
  const body = record(value);
  if (!body || !Array.isArray(body.targets)) return null;
  const targets: FleetTarget[] = [];
  for (const raw of body.targets as unknown[]) {
    const entry = record(raw);
    const root = text(entry?.root)?.trim();
    const project = text(entry?.project)?.trim();
    if (!entry || !root || !project) continue;
    const agents: FleetAgent[] = [];
    for (const rawAgent of list(entry.agents)) {
      const agent = record(rawAgent);
      if (!agent) continue;
      agents.push({
        id: text(agent.id) ?? null,
        jobId: text(agent.jobId) ?? null,
        status: FLEET_AGENT_STATUSES[text(agent.status) ?? ""] ?? "unknown",
        ...(text(agent.toolCallId) ? { toolCallId: text(agent.toolCallId) } : {}),
        ...(typeof agent.index === "number" ? { index: agent.index } : {}),
        ...(agent.stopMissed === true ? { stopMissed: true } : {}),
      });
    }
    targets.push({ project, root, goal: text(entry.goal) ?? "", stopped: entry.stopped === true, agents });
  }
  return targets;
};

/** Item attributes whose meaning depends on the agent type: routing must not reinterpret them. */
const ROUTE_BLOCKER_ATTRS = ["outputSchema", "schemaMode", "tools", "effort"];

/**
 * Sync routing decision for one item: a valid strict header, plus explicit model, any
 * specialist agent (verifier included), or schema/tool/effort/isolated attributes keep
 * the item untouched. An explicit default `agent: "task"` (or an empty agent) is routable;
 * the item text is never rewritten. Profile availability is the host's bundled set (scout/
 * sonic ship bundled); if a host disabled one, its preflight refuses the spawn untouched
 * and the protocol's single retry on the default profile takes over.
 */
const itemRouteTarget = (item: Record<string, unknown>): string | null => {
  const model = item.model;
  if (typeof model === "string" ? model.trim() !== "" : model !== undefined) return null;
  const agent = item.agent;
  if (typeof agent === "string" ? agent.trim() !== "" && agent.trim() !== "task" : agent !== undefined) return null;
  if (ROUTE_BLOCKER_ATTRS.some((attr) => item[attr] !== undefined) || item.isolated === true) return null;
  const texts = contractTextsOf(item);
  if (texts === null) return null;
  const header = routeHeaderOf(texts);
  return header ? ROUTE_AGENTS[header.kind] : null;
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

type GeneratedCheckout = { rootArg: string; paths: string[] };

/**
 * The only generated-copy restore form: the whole bash command is literally
 * `git -C <absolute-root> checkout -- <registered paths>`. Quotes, escapes, env
 * prefixes, expansion, separators, redirections and extra options never parse.
 */
const parseGeneratedCheckout = (command: string): GeneratedCheckout | null => {
  if (/[\0-\u001f\u007f-\u009f"'`$;|&<>(){}\\]/.test(command)) return null;
  const tokens = command.trim().split(/[ \t]+/).filter(Boolean);
  if (tokens.length < 6 || tokens[0] !== "git" || tokens[1] !== "-C" || tokens[3] !== "checkout" || tokens[4] !== "--") return null;
  const rootArg = tokens[2];
  const absolute =
    (rootArg === "/" || WINDOWS_DRIVE_RE.test(rootArg) || /^\/(?:[^/]+\/)*[^/]+$/.test(rootArg)) &&
    !/[*?[\]{};'"`$|&<>()%#~^!\\]/.test(rootArg);
  if (!absolute || rootArg.split("/").some((part) => part === "." || part === "..")) return null;
  const paths = tokens.slice(5);
  if (paths.some((rel) => !validGeneratedRelPath(rel))) return null;
  if (new Set(paths.map(foldPath)).size !== paths.length) return null;
  return { rootArg, paths };
};

/**
 * Redirecting inherited environment cancels the exemption outright: `GIT_DIR`,
 * worktree/index/config/object redirects (and pathspec/attr/diff drivers) or a
 * shell startup file (`BASH_ENV`/`ENV`/`ZDOTDIR`, which can define a `git`
 * function) make the repository the checker sees differ from the one the executed
 * command touches. Refusing — not laundering the checker's env — because the
 * user's bash inherits the same host env. Presence counts even when empty
 * (`GIT_DIR=''` is a broken redirect, not unset); benign host vars
 * (`GIT_PAGER`, `GIT_EDITOR`, prompt/terminal flags) cannot redirect
 * anything and stay allowed.
 */
const REDIRECTING_GIT_ENV: Record<string, true> = {
  GIT_DIR: true,
  GIT_WORK_TREE: true,
  GIT_INDEX_FILE: true,
  GIT_NAMESPACE: true,
  GIT_OBJECT_DIRECTORY: true,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: true,
  GIT_COMMON_DIR: true,
  GIT_CEILING_DIRECTORIES: true,
  GIT_DISCOVERY_ACROSS_FILESYSTEM: true,
  GIT_IMPLICIT_WORK_TREE: true,
  GIT_GRAFT_FILE: true,
  GIT_REPLACE_REF_BASE: true,
  GIT_SPARSE_CHECKOUT_FILE: true,
  GIT_QUARANTINE_PATH: true,
  GIT_EXTERNAL_DIFF: true,
  GIT_ATTR_SOURCE: true,
  GIT_ATTR_NOSYSTEM: true,
  GIT_LITERAL_PATHSPECS: true,
  GIT_GLOB_PATHSPECS: true,
  GIT_NOGLOB_PATHSPECS: true,
  GIT_CONFIG: true,
  GIT_CONFIG_PARAMETERS: true,
  GIT_CONFIG_COUNT: true,
};

const hasRedirectingEnv = (): boolean => {
  for (const key of Object.keys(process.env)) {
    // Windows env keys are case-insensitive and keep their original spelling in
    // Object.keys(process.env); git honors `git_dir` there just like `GIT_DIR`.
    const folded = process.platform === "win32" ? key.toUpperCase() : key;
    if (folded.startsWith("GIT_CONFIG_") || REDIRECTING_GIT_ENV[folded] === true) return true;
    if (folded === "BASH_ENV" || folded === "ENV" || folded === "ZDOTDIR") return true;
    // An exported shell function named `git` travels as BASH_FUNC_git%% and would
    // replace the literal command the checker verified.
    if (folded.startsWith("BASH_FUNC_")) return true;
  }
  return false;
};

const gitRun = (repo: string, args: string[], literalPathspecs = true): { code: number; stdout: string } => {
  try {
    // check-ignore rejects literal-pathspec magic (exit 128); registered paths carry no magic chars anyway.
    const head = literalPathspecs ? ["-C", repo, "--literal-pathspecs"] : ["-C", repo];
    const run = spawnSync("git", [...head, ...args], {
      encoding: "utf8",
      timeout: 10000,
      // Guard checks are reads: never let git refresh/write the index stat cache.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    return { code: run.status ?? 1, stdout: run.stdout ?? "" };
  } catch {
    return { code: 1, stdout: "" };
  }
};

/** Regular non-symlink file under `rootReal`; every segment lstat-checked and the real path must stay put. */
const regularFileUnder = (rootReal: string, rel: string): string | null => {
  let current = rootReal;
  const parts = rel.split("/");
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
    if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return null;
  }
  const real = realpathOf(current);
  return insideRealRoot(real, rootReal) && samePath(real, current) ? current : null;
};

const fileSha256 = (file: string): string | null => {
  try {
    const hash = createHash("sha256");
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(64 * 1024);
      let read = 0;
      while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, read));
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
};

/**
 * Safety check for the exempt form, against the vault catalog only (`vaultCwd` is the
 * principal session cwd — never a target repo path): root is the real repo top, each
 * path is a registered copy tracked as one stage-0 regular file with nothing staged
 * or unmerged, its source is the ignored untracked build output under the same root,
 * and the worktree copy is either byte-identical to that source or already clean.
 * Any doubt = false; the generic git-write blocks then apply unchanged.
 */
const generatedCheckoutAllowed = (command: string, vaultCwd: string): boolean => {
  try {
    if (!vaultCwd || hasRedirectingEnv()) return false;
    const parsed = parseGeneratedCheckout(command);
    if (!parsed) return false;
    const rootReal = realpathOf(path.resolve(parsed.rootArg));
    if (!isExistingDir(rootReal)) return false;
    const copies = new Map<string, GeneratedCopy>();
    for (const entry of loadCatalog(vaultCwd).entries) {
      if (!entry.generatedCopies?.length || !samePath(realpathOf(path.resolve(entry.root)), rootReal)) continue;
      for (const copy of entry.generatedCopies) {
        const previous = copies.get(foldPath(copy.path));
        if (previous && !samePath(previous.source, copy.source)) return false;
        copies.set(foldPath(copy.path), copy);
      }
    }
    const wanted = parsed.paths.map((rel) => copies.get(foldPath(rel)));
    if (wanted.some((copy) => copy === undefined)) return false;
    const top = gitRun(rootReal, ["rev-parse", "--show-toplevel"]);
    if (top.code !== 0 || !samePath(realpathOf(top.stdout.trim()), rootReal)) return false;
    for (const copy of wanted as GeneratedCopy[]) {
      const target = regularFileUnder(rootReal, copy.path);
      const source = regularFileUnder(rootReal, copy.source);
      if (!target || !source) return false;
      if (gitRun(rootReal, ["check-ignore", "-q", "--", copy.source], false).code !== 0) return false;
      if (gitRun(rootReal, ["ls-files", "--error-unmatch", "--", copy.source]).code === 0) return false;
      const staged = gitRun(rootReal, ["ls-files", "-s", "--", copy.path]);
      const lines = staged.stdout.trim().split(/\r?\n/).filter(Boolean);
      if (staged.code !== 0 || lines.length !== 1 || !/^100(?:644|755) [0-9a-f]{40,64} 0\t/.test(lines[0])) return false;
      // skip-worktree (`S`) / assume-unchanged (lowercase tag) hide worktree state from
      // diff, so a "clean" diff under either flag proves nothing about the real file.
      const tag = gitRun(rootReal, ["ls-files", "-v", "--", copy.path]);
      const tagLines = tag.stdout.trim().split(/\r?\n/).filter(Boolean);
      if (tag.code !== 0 || tagLines.length !== 1 || !/^H[ \t]/.test(tagLines[0])) return false;
      if (gitRun(rootReal, ["ls-files", "-u", "--", copy.path]).stdout.trim()) return false;
      if (gitRun(rootReal, ["diff", "--cached", "--quiet", "--", copy.path]).code !== 0) return false;
      const clean = gitRun(rootReal, ["diff", "--quiet", "--", copy.path]).code === 0;
      if (clean) continue;
      const targetHash = fileSha256(target);
      const sourceHash = fileSha256(source);
      if (!targetHash || targetHash !== sourceHash) return false;
    }
    return true;
  } catch {
    return false;
  }
};

const PROTOCOL = [
  "MAESTRO ACTIVE: you coordinate, you do not execute code work yourself.",
  "Delegate every investigation, edit and test run to task subagents: parallelize independent work, give each subagent scope, acceptance criteria and one owner per file, and never let two subagents own the same file.",
  "Require each delivery to state: objective, files changed, decisions taken, verifications run with their results, risks and blockers. Delivery states are completed, blocked, failed and needs_revision; only the Verdict may call work verified — never claim verified yourself.",
  "Missing evidence means send the delivery back with the specific correction needed; do not assume it. With the Verdict active in this session, call the verifier after accepting a delivery and loop corrections through task until it passes — except when the Verdict reports `unverified` for this revision (for example uncertain authorship): that verdict is terminal for the revision. Stop looping the verifier for it, do not repeat corrections chasing an approval it cannot give, and do not ask the operator to confirm authorship. Tests and technical review by subagents may still run, but never call the work verified yourself. Never rearm, disable or reset the Verdict (or Maestro) to work around an `unverified`; report it plainly in the summary and keep new commits barred while armed (push/pr publish only the already-committed interval through maestro_git's per-commit gate).",
  "Project root per delegation round: before calling task for executors, put as the FIRST line of the task field of EACH executor (implementation, tests and verifier alike) exactly `Project root: <absolute existing directory>` of that round's project — one root per round, never mix projects in the same round; delegate separate rounds per root. Emit the line yourself in the task text; do not rewrite a task that already carries it.",
  "Resolve that directory from session evidence without making the operator type a full path: an absolute path already in the session, the session cwd when it is the project, a discovered candidate injected in this prompt, a valid entry of the local catalog (.omp/projects.json) by catalog name or alias, or maestro_locate_project with the exact folder name mentioned. Never open a blocking question just to pick a folder: if a name stays ambiguous or unresolved after that, continue the work that does not depend on the destination and list the candidates by name in your summary; never ask the operator for a path, never invent one, and never pick arbitrarily among candidates.",
  "Task routing header (the only accepted form, at the very start of the item text — in steps, in the first step only; never in shared batch context): line 1 exactly `Project root: <absolute local existing directory>`, line 2 exactly `Maestro route: bulk-read` (large/multi-file reading with one focused question) or exactly `Maestro route: code-write` followed by line 3 `Reference: <existing file inside that root>` (repetitive mechanical generation only) — Maestro then routes an otherwise default item (no explicit model, no specialist agent) to scout/sonic. No such header, or any extra marker/Reference line anywhere in the item text, routes nothing. Use a marker only when scout/sonic is among this host's available agent profiles; if the spawn fails preflight because the routed profile is unavailable, retry that delegation ONCE without the marker (default profile) — a preflight failure ran nothing, so the retry is safe, but never resend work that already started. Never put a verifier and marked executors in the same batch (Maestro refuses that batch): send the marked executors first and the verifier in a separate call after they settle. Never mark review, verifier, architectural or open-ended debugging work, and never mark code-write without a concrete existing Reference file inside the declared root. Maestro never sets model: explicit agent/model choices always win.",
  "Use maestro_git for branch, commit, push and PR only when the operator already asked for that operation; maestro_git executes without asking again (headless included) and keeps its Verdict gates, a fresh revalidation immediately before mutating, and observable warnings in the result. On a mixed commit (some requested paths outside the Verdict seal), only the sealed paths commit by default; pass includeUnapproved:true only when the operator explicitly asked to include the rest, and report those as included without seal, never as approved. Never start a publication nobody asked for. No-mistakes: inspect with `no-mistakes axi` (and `axi status`) before delegating anything, and only delegate `no-mistakes axi run --yes --intent ...` / `no-mistakes axi respond --yes` when the operator requested the pipeline, no authentic technical FAIL currently stands, and custody (`branch_sync` next_action) allows it; never a bare `axi --yes` with no subcommand. `--yes` drives eligible gates unattended but never waives non-negotiable gates (protected-path refusal, unvalidated test work, technical FAIL) and never duplicates a publication: when no-mistakes owns push/PR for the work, do not also publish it with maestro_git.",
  "Fleet requests (the same request across several projects): call maestro_fleet plan with targets [{project, goal}] (project = exact folder name, catalog name/alias or absolute existing path; 2 to 10 targets; an ambiguous, missing or repeated target refuses the whole plan), then delegate per target, each task opening with that target's Project root line. maestro_fleet status reports the per-target state plus the Verdict result for that root; maestro_fleet stop cancels the plan's running agents and undoes no file.",
  "With the Verdict armed, run one fleet target at a time -- finish it and review it before the next target; with the Verdict off, independent targets may run in parallel. A failed target does not block the others: send it to diagnosis, never retry automatically. When the operator says stop, call maestro_fleet stop at once. A stopped target takes no new task until a new plan. Close a fleet request with a per-target summary; publish per target with maestro_git only when the operator asks.",
].join("\n");

export default function maestroExtension(pi: ExtensionAPI): void {
  let mode: Mode = "off";
  let ownerSession: string | null = null;
  let subInstance = false;
  let delegations = 0;
  /** Project names resolved by discovery/catalog this session (in memory only). */
  const sessionProjects = new Map<string, ProjectMention>();
  /** Tool names this principal instance has actually seen; doctor reports only what it observed. */
  const observedTools = new Set<string>();
  const instanceKey = `instance-${++instanceSeq}`;
  let selfAgentId: string | null = null;
  let selfParentId: string | null = null;
  /**
   * Durable local approval registry (outside any repo): one append-only NDJSON file per
   * canonical repo root (sha256 of the real folded path). Lines carry only the full
   * commit hash and its classification — no messages, paths, reasons or Verdict text.
   * Appending (never rewriting) lets tabs/processes record without overwriting each
   * other; any malformed/conflicting line poisons the whole file (fail closed: no seal).
   */
  type CommitRecordKind = "approved-full" | "approved-subset" | "authorized-reservations";
  const approvedRegistryDir = path.resolve(
    process.env.MAESTRO_REGISTRY_DIR || path.join(os.homedir(), ".omp", "maestro", "approved-commits"),
  );
  const COMMIT_KINDS: Record<string, true> = {
    "approved-full": true,
    "approved-subset": true,
    "authorized-reservations": true,
  };
  const registryRootKey = (repoRoot: string): string =>
    createHash("sha256").update(foldPath(realpathOf(path.resolve(repoRoot)))).digest("hex");
  const registryFileOf = (repoRoot: string): string =>
    path.join(approvedRegistryDir, `${registryRootKey(repoRoot)}.ndjson`);
  const readCommitRegistry = (repoRoot: string): { entries: Map<string, CommitRecordKind>; corrupt: boolean } => {
    const empty = (corrupt: boolean) => ({ entries: new Map<string, CommitRecordKind>(), corrupt });
    let content: string;
    try {
      content = fs.readFileSync(registryFileOf(repoRoot), "utf8");
    } catch {
      return empty(false);
    }
    if (content.length > 16 * 1024 * 1024) return empty(true);
    const lines = content.split("\n");
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    const entries = new Map<string, CommitRecordKind>();
    const rootKey = registryRootKey(repoRoot);
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line || "null");
      } catch {
        return empty(true);
      }
      const body = record(parsed);
      const hash = text(body?.hash)?.trim().toLowerCase() ?? "";
      const kind = text(body?.kind) ?? "";
      if (
        !body ||
        Object.keys(body).some((key) => !["v", "root", "hash", "kind"].includes(key)) ||
        body.v !== 1 ||
        body.root !== rootKey ||
        !/^[0-9a-f]{40,64}$/.test(hash) ||
        COMMIT_KINDS[kind] !== true
      ) {
        return empty(true);
      }
      const previous = entries.get(hash);
      if (previous !== undefined && previous !== kind) return empty(true);
      entries.set(hash, kind as CommitRecordKind);
    }
    return { entries, corrupt: false };
  };
  const recordCommit = (
    repoRoot: string,
    hash: string,
    kind: CommitRecordKind,
  ): { recorded: boolean; corrupt: boolean } => {
    const normalized = hash.trim().toLowerCase();
    if (!/^[0-9a-f]{40,64}$/.test(normalized)) return { recorded: false, corrupt: false };
    try {
      const current = readCommitRegistry(repoRoot);
      if (current.corrupt) return { recorded: false, corrupt: true };
      const existing = current.entries.get(normalized);
      if (existing === kind) return { recorded: true, corrupt: false };
      if (existing !== undefined) return { recorded: false, corrupt: false };
      fs.mkdirSync(approvedRegistryDir, { recursive: true });
      const line = `${JSON.stringify({ v: 1, root: registryRootKey(repoRoot), hash: normalized, kind })}\n`;
      fs.appendFileSync(registryFileOf(repoRoot), line, { flag: "a" });
      const after = readCommitRegistry(repoRoot);
      return { recorded: !after.corrupt && after.entries.get(normalized) === kind, corrupt: after.corrupt };
    } catch {
      return { recorded: false, corrupt: false };
    }
  };
  /** Current fleet plan (multi-project request) of this session; null = no plan. */
  let fleet: FleetTarget[] | null = null;
  /** toolCallId -> bound items of a task call not yet settled by its tool_result. */
  const pendingFleet = new Map<string, FleetItemRef[]>();
  const persistFleet = (): void => {
    if (!fleet) return;
    try {
      pi.appendEntry(ENTRY_TYPE, { fleet: { targets: fleet } });
    } catch {
      // Persistence is best-effort; the in-memory plan still coordinates this session.
    }
  };
  const fleetTargetForRoot = (root: string): FleetTarget | undefined =>
    fleet?.find((target) => samePath(target.root, root));
  /** Last principal ctx seen (tool_call/tool_result/command/tool): lifecycle events carry no ctx. */
  let fleetCtx: FleetCtx | null = null;
  const noteAgent = (ctx: { agent?: { kind?: string; id?: string; parentId?: string } }): void => {
    if (typeof ctx.agent?.id === "string" && ctx.agent.id) {
      selfAgentId = ctx.agent.id;
      if (typeof ctx.agent.parentId === "string" && ctx.agent.parentId) selfParentId = ctx.agent.parentId;
    }
  };

  /** This instance's principal entry, refreshed from its current mode on every change. `cwd` is the principal (vault) cwd. */
  const publishPrincipal = (cwd?: string): void => {
    if (!subInstance && selfAgentId && mode !== "off") {
      sharedPrincipals.set(instanceKey, { agentId: selfAgentId, mode, cwd: cwd ?? sharedPrincipals.get(instanceKey)?.cwd });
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

  /**
   * Principal (vault) cwd for a subagent, walked like `parentArmed` but read from the
   * principal's shared entry — never the sub's own ctx.cwd, which may be the target
   * project. That entry is published with the principal's cwd at arm/restore and
   * refreshed on each principal call, so a sub running inside the project still
   * resolves the catalog from the vault. No entry (or disagreeing entries) = null.
   */
  const parentCwd = (ctx: { agent?: { id?: string; parentId?: string } }): string | null => {
    noteAgent(ctx);
    const selfId = ctx.agent?.id ?? selfAgentId;
    let current: string | null =
      (typeof ctx.agent?.parentId === "string" && ctx.agent.parentId ? ctx.agent.parentId : null) ??
      selfParentId ??
      (selfId ? (sharedChildren.get(selfId) ?? null) : null);
    const visited = new Set<string>();
    for (let depth = 0; current && depth < 64; depth += 1) {
      if (visited.has(current)) return null;
      visited.add(current);
      const entries = [...sharedPrincipals.values()].filter((entry) => entry.agentId === current);
      if (entries.length) {
        const cwds = [...new Set(entries.flatMap((entry) => (typeof entry.cwd === "string" && entry.cwd ? [entry.cwd] : [])))];
        return cwds.length && cwds.every((cwd) => samePath(cwd, cwds[0])) ? cwds[0] : null;
      }
      current = sharedChildren.get(current) ?? null;
    }
    return null;
  };

  pi.on("session_shutdown", async () => {
    try {
      sharedPrincipals.delete(instanceKey);
      if (selfAgentId) sharedChildren.delete(selfAgentId);
    } catch {
      // Registry cleanup is best-effort at shutdown.
    }
  });

  const queryVerdict = (sessionId: string, root?: string): VerdictAnswer | undefined => {
    let answer: VerdictAnswer | undefined;
    try {
      pi.events.emit(QUERY_CHANNEL, {
        version: 1,
        sessionId,
        ...(root !== undefined ? { root } : {}),
        respond: (status: unknown) => {
          const body = record(status);
          const result = text(body?.result);
          if (!body || body.version !== 1 || text(body.sessionId) !== sessionId || !result) return;
          const rawPaths = body.paths;
          const paths =
            Array.isArray(rawPaths) && rawPaths.every((entry) => typeof entry === "string")
              ? [...new Set(rawPaths as string[])]
              : undefined;
          const rawPartialPaths = body.partialPaths;
          const partialPaths =
            Array.isArray(rawPartialPaths) && rawPartialPaths.every((entry) => typeof entry === "string")
              ? [...new Set(rawPartialPaths as string[])]
              : undefined;
          answer = {
            result,
            root: text(body.root) ?? null,
            reason: text(body.reason) ?? "",
            mainReview: body.mainReview === true,
            paths,
            partialPaths,
            technicalFailure: body.technicalFailure === true ? true : undefined,
            independent: body.independent === true ? true : body.independent === false ? false : undefined,
            reviewer: text(body.reviewer),
            revision: typeof body.revision === "string" && body.revision ? body.revision : undefined,
            pinned: body.pinned === true,
            pinnedBy:
              body.pinnedBy === "operator" || body.pinnedBy === "delegation"
                ? body.pinnedBy
                : body.pinnedBy === null
                  ? null
                  : undefined,
          };
        },
      });
    } catch {
      return undefined;
    }
    return answer;
  };

  type HealthAnswer = {
    mode: Mode;
    root: string | null;
    pinned: boolean;
    pinnedBy?: "operator" | "delegation" | null;
    roots?: { root: string; state: "active" | "parked" }[];
  };

  /** One synchronous health round-trip on `channel`; malformed or absent answers read as unavailable. */
  const queryHealth = (channel: string, sessionId: string): HealthAnswer | undefined => {
    let answer: HealthAnswer | undefined;
    try {
      pi.events.emit(channel, {
        version: 1,
        sessionId,
        respond: (status: unknown) => {
          const body = record(status);
          const modeValue = text(body?.mode);
          if (!body || body.version !== 1 || text(body.sessionId) !== sessionId) return;
          if (modeValue !== "off" && modeValue !== "once" && modeValue !== "on") return;
          if (body.root !== null && typeof body.root !== "string") return;
          if (typeof body.pinned !== "boolean") return;
          const roots = Array.isArray(body.roots)
            ? (body.roots as unknown[]).flatMap((entry) => {
                const item = record(entry);
                const itemRoot = text(item?.root);
                return item && itemRoot && (item.state === "active" || item.state === "parked")
                  ? [{ root: itemRoot, state: item.state as "active" | "parked" }]
                  : [];
              })
            : undefined;
          answer = {
            mode: modeValue,
            root: body.root as string | null,
            pinned: body.pinned,
            pinnedBy:
              body.pinnedBy === "operator" || body.pinnedBy === "delegation"
                ? body.pinnedBy
                : body.pinnedBy === null
                  ? null
                  : undefined,
            ...(roots !== undefined ? { roots } : {}),
          };
        },
      });
    } catch {
      return undefined;
    }
    return answer;
  };

  // Doctor contract: answer maestro:health only as the principal of the SAME session, in any
  // mode (off included). Maestro owns no project root: root is always null, pinned false.
  pi.events.on(HEALTH_CHANNEL, (data: unknown) => {
    try {
      if (subInstance) return;
      const request = record(data);
      const sessionId = text(request?.sessionId);
      if (!request || request.version !== 1 || !sessionId || typeof request.respond !== "function") return;
      if (!ownerSession || sessionId !== ownerSession) return;
      (request.respond as (answer: unknown) => void)({ version: 1, sessionId, mode, root: null, pinned: false });
    } catch {
      // A failed health answer reads as unavailable, never as a guessed state.
    }
  });

  const setStatus = (ctx: { ui: { setStatus(key: string, value: string): void } }): void => {
    try {
      ctx.ui.setStatus(STATUS_KEY, mode === "off" ? "" : `[maestro:${mode}]`);
    } catch {
      // Headless contexts may lack a status surface; the mode itself already changed.
    }
  };

  const applyMode = (next: Mode, ctx: { ui: { setStatus(key: string, value: string): void }; cwd?: string }): void => {
    mode = next;
    delegations = 0;
    pi.appendEntry(ENTRY_TYPE, { mode: next });
    publishPrincipal(ctx.cwd);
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
    // A restored/switched session starts discovery fresh: `continue` never carries a root across sessions.
    sessionProjects.clear();
    pendingFleet.clear();
    mode = "off";
    fleet = null;
    const branch = ctx.sessionManager.getBranch();
    if (Array.isArray(branch)) {
      let modeFound = false;
      let fleetFound = false;
      for (let index = branch.length - 1; index >= 0 && !(modeFound && fleetFound); index -= 1) {
        const entry = record(branch[index]);
        if (!entry || text(entry.type) !== "custom" || text(entry.customType) !== ENTRY_TYPE) continue;
        const data = record(entry.data);
        if (!modeFound) {
          const restored = text(data?.mode);
          if (restored === "on" || restored === "once" || restored === "off") {
            mode = restored;
            modeFound = true;
          }
        }
        if (!fleetFound) {
          const restoredFleet = parseFleetSnapshot(data?.fleet);
          if (restoredFleet !== null) {
            fleet = restoredFleet;
            fleetFound = true;
          }
        }
      }
    }
    // Restored plans keep their targets and settled agents; whatever was running when the
    // session stopped is interrupted now, never resumed silently.
    if (fleet) {
      for (const target of fleet) {
        for (const agent of target.agents) {
          if (agent.status === "running") agent.status = "interrupted";
        }
      }
    }
    publishPrincipal(ctx.cwd);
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
    publishPrincipal(ctx.cwd);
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

  /**
   * Revises a principal `task` call per item markers (batch or flat, `task` or `steps`):
   * planned items get `agent` set to the bundled profile (scout/sonic); text, context,
   * names and every other attribute pass through untouched, so Project root binding and
   * idempotence hold (an already-routed item carries a specialist agent and stays put).
   * Returns undefined when nothing changes, and never throws: routing failure is neutral.
   * If the host disabled the routed profile, its preflight refuses the spawn before
   * anything runs; the protocol's single retry without the marker covers that case.
   */
  const ROUTE_MIXED_BLOCK_REASON =
    "Maestro: routed executor markers and a verifier in the same task batch cannot compose safely " +
    "(tool_call input revisions are last-wins across extensions and handlers do not observe each other's revisions, " +
    "so one rewrite would clobber the other). Send the marked executors first, then call the verifier in a separate task call after they settle.";

  /** True when a batch mixes a verifier item with an executor carrying a valid route header. */
  const mixedRouteBatch = (input: unknown): boolean => {
    const args = record(input);
    if (!args || !Array.isArray(args.tasks)) return false;
    let verifier = false;
    let markedExecutor = false;
    for (const item of args.tasks) {
      const entry = record(item);
      if (!entry) continue;
      if (entry.agent === "verifier") {
        verifier = true;
        continue;
      }
      const texts = contractTextsOf(entry);
      if (texts !== null && routeHeaderOf(texts) !== null) markedExecutor = true;
    }
    return verifier && markedExecutor;
  };

  const routeTaskInput = (input: unknown): Record<string, unknown> | undefined => {
    try {
      const args = record(input);
      if (!args) return undefined;
      const batch = Array.isArray(args.tasks);
      if (batch && args.agent !== undefined) return undefined;
      const items: unknown[] = batch ? (args.tasks as unknown[]) : [args];
      let changed = false;
      const revised = items.map((item) => {
        const entry = record(item);
        const target = entry ? itemRouteTarget(entry) : null;
        if (target === null || !entry) return item;
        changed = true;
        return { ...entry, agent: target };
      });
      if (!changed) return undefined;
      return batch ? { ...args, tasks: revised } : (revised[0] as Record<string, unknown>);
    } catch (error) {
      pi.logger.warn("[maestro] task routing failed; leaving the call unchanged", error);
      return undefined;
    }
  };

  /**
   * Per-index agent/job evidence of a settled task call: `details.results`/
   * `details.progress` when the host carries them, else the spawned-agent lines of the
   * result content (`Spawned agent \`<id>\` (job \`<jobId>\`).` / batch `- \`...\``).
   */
  type FleetEvidence = { id?: string; jobId?: string; status?: FleetAgentStatus };
  const fleetEvidenceOf = (ev: Record<string, unknown>): Map<number, FleetEvidence> => {
    const byIndex = new Map<number, FleetEvidence>();
    const merge = (index: number, patch: FleetEvidence): void => {
      const current = byIndex.get(index) ?? {};
      byIndex.set(index, {
        id: patch.id ?? current.id,
        jobId: patch.jobId ?? current.jobId,
        status: patch.status ?? current.status,
      });
    };
    const detailsList = [record(ev.details), record(record(ev.result)?.details)];
    for (const details of detailsList) {
      list(details?.results).forEach((entry, position) => {
        const result = record(entry);
        const id = text(result?.id);
        if (!result || !id) return;
        const index = typeof result.index === "number" ? result.index : position;
        merge(index, {
          id,
          jobId: text(result.jobId) ?? undefined,
          status:
            result.aborted === true
              ? "aborted"
              : typeof result.exitCode === "number"
                ? result.exitCode === 0
                  ? "completed"
                  : "failed"
                : undefined,
        });
      });
      list(details?.progress).forEach((entry, position) => {
        const progress = record(entry);
        const id = text(progress?.id);
        if (!progress || !id) return;
        const index = typeof progress.index === "number" ? progress.index : position;
        // Real host shape: progress carries no jobId, but its `id` is agentId == job id.
        merge(index, { id, jobId: text(progress.jobId) ?? id });
      });
      const asyncJobId = text(record(details?.async)?.jobId);
      if (asyncJobId && !byIndex.get(0)?.jobId) merge(0, { jobId: asyncJobId });
    }
    const texts: string[] = [];
    for (const block of list(ev.content)) {
      const entry = record(block);
      const body = text(entry?.text);
      if (body) texts.push(body);
    }
    const joined = texts.join("\n");
    const spawned = [...joined.matchAll(/`([^`]+)`\s*\(job\s*`([^`]+)`\)/g)];
    spawned.forEach((match, position) => {
      merge(position, { id: match[1], jobId: match[2] });
    });
    return byIndex;
  };

  /** Settles pending task bindings at tool_result: attaches agent/job evidence per item. */
  const finalizeFleetTask = (ev: Record<string, unknown>): void => {
    if (!fleet) return;
    const callId = text(ev.toolCallId) ?? "";
    const pending = callId ? pendingFleet.get(callId) : undefined;
    if (callId) pendingFleet.delete(callId);
    const items = pending ?? fleetBoundItems(ev.input);
    if (!items.length) return;
    const evidence = fleetEvidenceOf(ev);
    let changed = false;
    for (const item of items) {
      const target = fleetTargetForRoot(item.root);
      if (!target) continue;
      const found = evidence.get(item.index);
      let agent =
        target.agents.find((entry) => entry.toolCallId === callId && entry.index === item.index) ??
        (found?.id ? target.agents.find((entry) => entry.id === found.id) : undefined);
      if (!agent) {
        agent = {
          id: found?.id ?? null,
          jobId: found?.jobId ?? null,
          status: found?.status ?? "unknown",
          ...(callId ? { toolCallId: callId } : {}),
          index: item.index,
        };
        target.agents.push(agent);
      } else {
        if (found?.id && !agent.id) agent.id = found.id;
        if (found?.jobId) agent.jobId = found.jobId;
        if (agent.status === "unknown" && found?.status) agent.status = found.status;
        if (callId && !agent.toolCallId) agent.toolCallId = callId;
        if (agent.index === undefined) agent.index = item.index;
      }
      // Born after a stop (pending at stop time): cancel now that id/job are known.
      if (target.stopped) tryCancelStoppedAgent(target, agent);
      changed = true;
    }
    if (changed) persistFleet();
  };

  const fleetStoppedReason = (target: FleetTarget): string =>
    `Maestro: o alvo ${stripControlChars(target.project)} (${target.root}) está parado (stop da frota) e não aceita novo task até um novo plano com maestro_fleet plan. ` +
    "Nenhuma delegação foi disparada para esse alvo.";

  /**
   * An agent born or resumed inside a stopped target is cancelled as soon as a job is
   * known (lifecycle or tool_result evidence). `stopped` itself is never cleared by an
   * agent lifecycle -- only a new plan clears it. A cancel that fails leaves the agent
   * running with stopMissed set, so status says the stop did not reach it.
   */
  const tryCancelStoppedAgent = (target: FleetTarget, agent: FleetAgent): void => {
    if (!target.stopped) return;
    if (agent.status !== "running" && agent.status !== "unknown") return;
    const ctx = fleetCtx;
    const jobId = agent.jobId ?? (ctx ? snapshotJobFor(ctx, agent) : null);
    let ok = false;
    if (jobId && ctx && typeof ctx.cancelAsyncJob === "function") {
      try {
        ok = ctx.cancelAsyncJob(jobId) === true;
      } catch {
        ok = false;
      }
    }
    if (ok && jobId) {
      agent.jobId = jobId;
      agent.status = "aborted";
      agent.stopMissed = false;
    } else if (agent.status === "running" || (ctx !== null && snapshotJobFor(ctx, agent) !== null)) {
      agent.stopMissed = true;
    }
  };

  /**
   * Agent lifecycle on the principal bus (payload shape as used by the Verdict's
   * authorship tracking: id, agent, status, parentToolCallId): `started` binds or
   * revives (a resumed agent counts as running again), finals settle the agent.
   * The verifier never defines a target's state.
   */
  pi.events.on("task:subagent:lifecycle", (data: unknown) => {
    try {
      if (subInstance || !fleet) return;
      const payload = record(data);
      const id = text(payload?.id);
      const status = text(payload?.status);
      if (!payload || !id || !status) return;
      if (text(payload.agent) === "verifier") return;
      const mapped: FleetAgentStatus | undefined =
        status === "started"
          ? "running"
          : status === "completed"
            ? "completed"
            : status === "failed"
              ? "failed"
              : status === "aborted"
                ? "aborted"
                : undefined;
      if (!mapped) return;
      for (const target of fleet) {
        const agent = target.agents.find((entry) => entry.id === id);
        if (!agent) continue;
        agent.status = mapped;
        if (mapped !== "running") agent.stopMissed = false;
        // `started` never clears `stopped`: a resumed/new agent in a stopped target is cancelled.
        if (target.stopped && mapped === "running") tryCancelStoppedAgent(target, agent);
        persistFleet();
        return;
      }
      const parent = text(payload.parentToolCallId);
      if (!parent) return;
      const pending = pendingFleet.get(parent);
      if (!pending?.length) return;
      const index = typeof payload.index === "number" ? payload.index : undefined;
      const item =
        (index !== undefined ? pending.find((entry) => entry.index === index) : undefined) ??
        pending.find(
          (entry) =>
            !fleetTargetForRoot(entry.root)?.agents.some((agent) => agent.toolCallId === parent && agent.index === entry.index),
        ) ??
        pending[0];
      const target = item ? fleetTargetForRoot(item.root) : undefined;
      if (!item || !target) return;
      const born: FleetAgent = { id, jobId: null, status: mapped, toolCallId: parent, index: item.index };
      target.agents.push(born);
      if (target.stopped && mapped === "running") tryCancelStoppedAgent(target, born);
      persistFleet();
    } catch (error) {
      pi.logger.warn("[maestro] fleet lifecycle tracking failed", error);
    }
  });

  const SUB_GIT_BLOCK_REASON =
    "Maestro: git write commands are reserved for the coordinator while Maestro is on in the parent session. " +
    "Do not work around this block with scripts, eval tricks or other tools. Deliver the list of files to the coordinator " +
    "(main agent), which publishes with maestro_git when the operator asks. Read-only git (status, diff, log, show) remains available. " +
    "For a disposable test repository inside the system temp folder, the only exempt form is `git -C <absolute-temp-path> <write-command>`. " +
    "The only other exempt form is the whole bash command `git -C <absolute-project> checkout -- <registered generated-copy paths>` restoring accidental build copies that match the ignored build output byte-for-byte.";

  pi.on("tool_call", async (event, ctx) => {
    try {
      if (ctx.agent?.kind !== "sub" && !subInstance) {
        const seenName = text(record(event)?.toolName);
        if (seenName) observedTools.add(seenName);
      }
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
            // Exempt only the exact verified form, catalog resolved from the principal (vault) cwd.
            if (commandText && !generatedCheckoutAllowed(commandText, parentCwd(ctx) ?? "")) {
              writeHit = findWriteGit(commandText, ctx.cwd, text(args?.cwd));
            }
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
      fleetCtx = ctx;
      const ev = record(event);
      const tool = text(ev?.toolName) ?? "";
      const input = ev?.input;
      // Resuming a stopped target's agent by message is a new delegation in disguise: refuse it like task.
      if (fleet && tool === "write") {
        const rawPath = text(record(input)?.path);
        const unwrapped = rawPath ? unwrapTarget(rawPath) : "";
        if (unwrapped && schemeOf(unwrapped) === "agent") {
          const name = unwrapped.slice(unwrapped.indexOf("://") + 3).split(/[/?#]/)[0] ?? "";
          const hit =
            foldPath(name) === "all"
              ? fleet.find((target) => target.stopped)
              : fleet.find((target) => target.stopped && target.agents.some((agent) => agent.id === name));
          if (hit) {
            return { block: true, reason: `${fleetStoppedReason(hit)} Nenhuma mensagem foi enviada.` };
          }
        }
      }
      let allowed = baseAllowed(tool, input, ctx.cwd, sessionId);
      if (!allowed && tool === "bash") {
        const commandText = text(record(input)?.command);
        allowed = commandText !== undefined && generatedCheckoutAllowed(commandText, ctx.cwd);
      }
      if (!allowed && reviewable(tool, input)) {
        // The query scans the Verdict's project tree, so it runs only on a would-be denial.
        allowed = queryVerdict(sessionId)?.mainReview === true;
      }
      if (allowed) {
        if (tool === "task") {
          if (mixedRouteBatch(input)) return { block: true, reason: ROUTE_MIXED_BLOCK_REASON };
          if (fleet) {
            const bound = fleetBoundItems(input);
            // Gate roots include the verifier: a stopped target refuses every item naming it,
            // and a rootless item (which would run on the Verdict's active root) is judged next.
            const argsRec = record(input);
            const rawItems: unknown[] = Array.isArray(argsRec?.tasks) ? (argsRec.tasks as unknown[]) : [argsRec];
            let rootless = false;
            const gateRoots: FleetItemRef[] = [];
            rawItems.forEach((item, index) => {
              const entry = record(item);
              const root = entry ? fleetGateRoot(entry) : null;
              if (root !== null) gateRoots.push({ index, root });
              else rootless = true;
            });
            const stoppedHit = gateRoots.find((item) => fleetTargetForRoot(item.root)?.stopped === true);
            if (stoppedHit) {
              const target = fleetTargetForRoot(stoppedHit.root);
              if (target) return { block: true, reason: fleetStoppedReason(target) };
            }
            if (rootless && fleet.some((target) => target.stopped)) {
              const health = queryHealth(VERDICT_HEALTH_CHANNEL, sessionId);
              const activeRoot = health?.root ?? null;
              if (!activeRoot) {
                return {
                  block: true,
                  reason:
                    "Maestro: com a frota ativa e um alvo parado, todo task precisa da linha Project root: <diretório absoluto do projeto> como primeira linha " +
                    "(não foi possível saber a raiz ativa pelo verdict:health). Nenhuma delegação foi disparada.",
                };
              }
              const hit = fleetTargetForRoot(realpathOf(path.resolve(activeRoot)));
              if (hit?.stopped) return { block: true, reason: fleetStoppedReason(hit) };
            }
            // Same running check as stop/plan: between the ack and `started` the agent is
            // still `unknown` locally, but the host snapshot already shows it running.
            const runningTarget = fleet.find((target) => target.agents.some((agent) => fleetAgentRunningNow(ctx, agent)));
            if (runningTarget) {
              // Only a real project switch: same-target rounds and items without a root line pass.
              const otherRoot = bound.find((item) => !samePath(item.root, runningTarget.root));
              if (otherRoot) {
                const health = queryHealth(VERDICT_HEALTH_CHANNEL, sessionId);
                if (health && health.mode !== "off") {
                  return {
                    block: true,
                    reason:
                      `Maestro: com o Verdict armado, um projeto por vez na frota -- ${runningTarget.root} ainda está rodando; ` +
                      `termine esse alvo antes de trocar para ${otherRoot.root}. Nenhuma delegação foi disparada.`,
                  };
                }
              }
            }
            const callId = text(ev.toolCallId);
            if (callId && bound.length) pendingFleet.set(callId, bound);
          }
          const routed = routeTaskInput(input);
          if (routed) return { input: routed };
        }
        return;
      }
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
      fleetCtx = ctx;
      const ev = record(event);
      // Count only a task that actually ran: another extension may block the call after
      // this handler allowed it, and blocked calls emit no tool_result.
      if (text(ev?.toolName) === "task" && ev?.isError !== true) {
        delegations += taskCount(ev?.input);
        finalizeFleetTask(ev);
      }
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
      // With several tracked roots, the parked ones settle this too: any pending/error
      // root keeps `once` armed. `unverified` stays terminal and never holds it.
      const health = queryHealth(VERDICT_HEALTH_CHANNEL, sessionId);
      const roots = health?.roots?.length ? [...health.roots] : undefined;
      if (roots) {
        if (health?.root && !roots.some((entry) => samePath(entry.root, health.root as string))) {
          roots.push({ root: health.root, state: "active" });
        }
        for (const entry of roots) {
          const answer = queryVerdict(sessionId, entry.root);
          if (answer && (answer.result === "pending" || answer.result === "error")) return;
        }
      } else {
        const verdict = queryVerdict(sessionId);
        if (verdict && (verdict.result === "pending" || verdict.result === "error")) return;
      }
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
      const sessionId = belongsToSession(ctx);
      if (!sessionId) return;
      const incoming: unknown = record(event)?.systemPrompt;
      const blocks = Array.isArray(incoming)
        ? incoming.filter((block): block is string => typeof block === "string")
        : typeof incoming === "string" && incoming
          ? [incoming]
          : [];
      // Read the chained base at call time, so this composes with another extension's
      // protocol block in either registration order.
      const mentions = mentionedProjects(ctx.cwd, text(record(event)?.prompt) ?? "");
      for (const mention of mentions) sessionProjects.set(foldPath(mention.name), mention);
      // A root the Verdict already pinned (manually or from an emitted line) wins over a fresh
      // candidate: never suggest a divergent Project root line against it. The heavy verdict:query
      // runs only when a discovery line would be produced. On plain turns (no mention, cache already
      // dropped — e.g. a pinned root removed and warned about last turn) the light verdict:health
      // supplies the pin instead, so a vanished pinned root keeps warning every turn without a
      // project scan. An old Verdict without health simply answers nothing here: no heavy fallback.
      const pinnedAnswer = mentions.length || sessionProjects.size ? queryVerdict(sessionId) : undefined;
      const healthPin = !mentions.length && !sessionProjects.size ? queryHealth(VERDICT_HEALTH_CHANNEL, sessionId) : undefined;
      // A root pinned by delegation (Project root line / write destination) does not bar a
      // project the operator explicitly names: its candidate is suggested again. Only an
      // operator pin (or an old Verdict without pinnedBy) keeps the suppression rule.
      const pinnedBy = pinnedAnswer?.pinnedBy ?? healthPin?.pinnedBy ?? null;
      const rawPinnedRoot =
        pinnedAnswer?.pinned === true ? pinnedAnswer.root : healthPin?.pinned === true ? healthPin.root : null;
      const pinnedRoot = pinnedBy === "delegation" ? null : rawPinnedRoot;
      const pinnedGone = pinnedRoot !== null && !isExistingDir(pinnedRoot);
      const generatedCopiesHint = (root: string): string => {
        const byPath = new Map<string, GeneratedCopy>();
        for (const entry of loadCatalog(ctx.cwd).entries) {
          if (!entry.generatedCopies?.length || !samePath(realpathOf(path.resolve(entry.root)), realpathOf(path.resolve(root)))) continue;
          for (const copy of entry.generatedCopies) {
            if (!byPath.has(foldPath(copy.path))) byPath.set(foldPath(copy.path), copy);
          }
        }
        if (!byPath.size) return "";
        const cmdRoot = root.replace(/\\/g, "/");
        if (/[\s'"`$;|&<>]/.test(cmdRoot)) return "";
        const cmd = `git -C ${cmdRoot} checkout -- ${[...byPath.values()].map((copy) => copy.path).join(" ")}`;
        return ` Registered generated copies: after a build and before no-mistakes, restore only accidental copies of these tracked files with exactly \`${cmd}\` as the whole bash command, only when no execution is active on them and the output is not intentional; Maestro allows that exact form only when the worktree copy matches the ignored build output under the same root byte-for-byte (or is already clean) and nothing is staged. Never hand-edit them or use a general checkout.`;
      };
      const mentionLine = (mention: ProjectMention, earlier: boolean): string => {
        // Folder titles are data, never instructions: control characters never reach the prompt block.
        const shownName = stripControlChars(mention.name);
        const shownCandidates = mention.candidates.map((candidate) => stripControlChars(candidate));
        const pinnedHit = pinnedRoot !== null && mention.candidates.some((candidate) => samePath(candidate, pinnedRoot));
        if (pinnedRoot !== null && (!pinnedHit || pinnedGone)) {
          if (pinnedGone) {
            return `Verdict root already pinned for this session (${stripControlChars(pinnedRoot)}), but that pinned directory no longer exists: do not treat it as a valid destination and do not emit a different Project root line for "${shownName}" (${shownCandidates.join(", ")}). Maestro never clears or replaces the Verdict pin. Continue the work that does not depend on the destination and list these candidates by name in your summary; do not ask for a path.`;
          }
          return `Verdict root already pinned for this session (${stripControlChars(pinnedRoot)}): do not emit a different Project root line for "${shownName}" (${shownCandidates.join(", ")}). Continue the work that does not depend on the destination and list these candidates by name in your summary; do not ask for a path.`;
        }
        const effective = (pinnedHit ? [pinnedRoot as string] : mention.candidates).map((candidate) => stripControlChars(candidate));
        if (effective.length === 1) {
          return (
            (earlier
              ? `Project root discovered earlier this session for "${shownName}": ${effective[0]}. Reuse it only if this round continues that project; otherwise resolve this round's root as above.`
              : `Discovered project root for "${shownName}": ${effective[0]}. If this round is about that project, put as the FIRST line of the task field of each executor exactly: Project root: ${effective[0]}`) +
            generatedCopiesHint(effective[0])
          );
        }
        return earlier
          ? `Project name "${shownName}" was ambiguous earlier this session: candidates ${effective.join(", ")}. Do not choose arbitrarily and do not emit a Project root line for it; continue the work that does not depend on the destination and list these candidates by name in your summary. Do not ask for a path.`
          : `Ambiguous project name "${shownName}": candidates ${effective.join(", ")}. Do not choose arbitrarily, do not emit a Project root line for this name, and do not ask for a path; continue the work that does not depend on the destination and list these candidates by name in your summary.`;
      };
      // Revalidate the session cache against the roots as they are now. The stored candidates are
      // the evidence of what this session resolved earlier: keep only evidence that still resolves
      // to an existing directory (stat-checked in resolveProjectCandidates, catalog changed or not).
      // Overlap with several current candidates keeps ALL current ones ambiguous (never hide the
      // ambiguity by keeping only the surviving overlap); a single surviving candidate narrows to
      // it; total loss (catalog repointed with no overlap, folder gone) drops the entry instead of
      // substituting a new destination as if it were the earlier one — `continue` never swaps roots.
      if (!mentions.length && sessionProjects.size) {
        for (const [key, mention] of [...sessionProjects]) {
          const fresh = resolveProjectCandidates(ctx.cwd, mention.name);
          const kept = mention.candidates.filter((candidate) => fresh.some((dir) => samePath(candidate, dir)));
          if (kept.length === mention.candidates.length && kept.length === fresh.length) continue;
          if (kept.length === 0) {
            sessionProjects.delete(key);
          } else if (fresh.length > 1) {
            sessionProjects.set(key, { name: mention.name, candidates: fresh });
          } else {
            sessionProjects.set(key, { name: mention.name, candidates: kept });
          }
        }
      }
      let discovery = mentions.length
        ? mentions.map((mention) => mentionLine(mention, false))
        : [...sessionProjects.values()].map((mention) => mentionLine(mention, true));
      // A pinned root that vanished must be reported even when revalidation dropped its cache
      // entry (or no candidate survives): warn standalone, never resolve any name onto it.
      if (pinnedGone && pinnedRoot !== null && !discovery.some((line) => line.includes("no longer exists"))) {
        discovery = [
          ...discovery,
          `Verdict root already pinned for this session (${stripControlChars(pinnedRoot)}), but that pinned directory no longer exists: do not treat it as a valid destination for any project name. Maestro never clears or replaces the Verdict pin. Continue the work that does not depend on the destination; do not ask for a path.`,
        ];
      }
      return { systemPrompt: [...blocks, [PROTOCOL, ...discovery].join("\n")] };
    } catch (error) {
      pi.logger.warn("[maestro] protocol injection failed", error);
      return;
    }
  });

  type FleetCtx = {
    cwd: string;
    getAsyncJobSnapshot?: () => { running?: unknown[] } | null;
    cancelAsyncJob?: (id: string) => boolean;
    ui: { notify(message: string, level?: string): void };
  };

  type FleetOutcome = { text: string; isError: boolean; details: Record<string, unknown> };

  const fleetStatusData = (sessionId: string, ctx?: FleetCtx | null): Record<string, unknown>[] =>
    (fleet ?? []).map((target) => {
      const answer = queryVerdict(sessionId, target.root);
      const foreign = answer?.root != null && !samePath(answer.root, target.root);
      return {
        project: target.project,
        root: target.root,
        goal: target.goal,
        state: ctx && target.agents.some((agent) => fleetAgentRunningNow(ctx, agent)) ? "rodando" : fleetTargetState(target),
        agents: target.agents.map((agent) => ({ id: agent.id, jobId: agent.jobId, status: agent.status, stopMissed: agent.stopMissed === true })),
        verdict: answer
          ? {
              result: answer.result,
              root: answer.root,
              reason: answer.reason,
              mainReview: answer.mainReview,
              ...(answer.paths ? { paths: answer.paths } : {}),
              ...(answer.revision !== undefined ? { revision: answer.revision } : {}),
              ...(answer.pinnedBy !== undefined ? { pinnedBy: answer.pinnedBy } : {}),
              foreignRoot: foreign,
            }
          : null,
      };
    });

  const recordOfFleetVerdict = (value: unknown): Record<string, unknown> | null => {
    const body = record(value);
    return body && typeof body.result === "string" ? body : null;
  };

  const fleetStatusText = (data: Record<string, unknown>[]): string => {
    if (!data.length) return "Maestro fleet: nenhum plano registrado nesta sessão. Crie um com maestro_fleet plan (op \"plan\", 2 a 10 alvos).";
    const lines = [`Maestro fleet: ${data.length} alvo(s)`];
    for (const target of data) {
      const agents = target.agents as { id: string | null; jobId: string | null; status: FleetAgentStatus; stopMissed?: boolean }[];
      const missedStop = agents.some((agent) => agent.stopMissed === true && agent.status === "running");
      lines.push(`- ${stripControlChars(String(target.project))}: ${target.root}`);
      lines.push(`  objetivo: ${stripControlChars(String(target.goal))}`);
      lines.push(`  estado: ${target.state}${missedStop ? " (stop não o alcançou: agente segue rodando)" : ""}`);
      lines.push(
        `  agentes: ${agents.length ? agents.map((agent) => `${agent.id ?? "desconhecido"} (job ${agent.jobId ?? "?"}, ${fleetAgentLabel(agent.status)}${agent.stopMissed === true && agent.status === "running" ? " — stop não o alcançou" : ""})`).join("; ") : "nenhum"}`,
      );
      const verdict = recordOfFleetVerdict(target.verdict);
      lines.push(
        !verdict
          ? "  verdict: ausente"
          : verdict.foreignRoot === true
            ? `  verdict: sem dados desta raiz (Verdict antigo responde por ${verdict.root}: ${verdict.result})`
            : `  verdict [${target.root}]: ${verdict.result}${verdict.reason ? ` — ${verdict.reason}` : ""}`,
      );
    }
    return lines.join("\n");
  };

  const fleetStatusOutcome = (sessionId: string, ctx?: FleetCtx | null): FleetOutcome => {
    const targets = fleetStatusData(sessionId, ctx ?? null);
    return { text: fleetStatusText(targets), isError: false, details: { targets } };
  };

  const resolveFleetProject = (ctx: FleetCtx, rawProject: string): { root: string } | { error: string } => {
    const project = rawProject.trim();
    if (path.isAbsolute(project) || WINDOWS_DRIVE_RE.test(project) || isUncLike(project)) {
      const root = isUncLike(project) ? null : validRouteRoot(project);
      return root !== null
        ? { root }
        : { error: `Maestro fleet: projeto "${stripControlChars(project)}" é um caminho absoluto inexistente ou inválido; o plano inteiro foi recusado, nada foi escolhido.` };
    }
    const name = validProjectName(project);
    if (!name) {
      return { error: `Maestro fleet: projeto "${stripControlChars(project)}" não é um nome de pasta válido; o plano inteiro foi recusado.` };
    }
    const candidates: string[] = [];
    for (const dir of resolveProjectCandidates(ctx.cwd, name)) {
      const real = realpathOf(path.resolve(dir));
      if (isExistingDir(real) && !candidates.some((kept) => samePath(kept, real))) candidates.push(real);
    }
    if (!candidates.length) {
      return { error: `Maestro fleet: projeto "${stripControlChars(project)}" não foi encontrado nas raízes conhecidas nem no catálogo local; o plano inteiro foi recusado, nada foi escolhido.` };
    }
    if (candidates.length > 1) {
      return { error: `Maestro fleet: projeto "${stripControlChars(project)}" é ambíguo (${candidates.join(", ")}); o plano inteiro foi recusado, nada foi escolhido.` };
    }
    return { root: candidates[0] };
  };

  const planFleet = (ctx: FleetCtx, rawTargets: unknown): FleetOutcome => {
    const fail = (text: string): FleetOutcome => ({ text, isError: true, details: {} });
    if (!Array.isArray(rawTargets) || rawTargets.length < 2 || rawTargets.length > 10) {
      return fail("Maestro fleet: plan exige targets com 2 a 10 alvos [{project, goal}]; o plano foi recusado.");
    }
    const targets: FleetTarget[] = [];
    for (const raw of rawTargets as unknown[]) {
      const entry = record(raw);
      const project = text(entry?.project)?.trim();
      const goal = text(entry?.goal)?.trim();
      if (!entry || !project || !goal) {
        return fail(`Maestro fleet: alvo inválido (${JSON.stringify(raw)?.slice(0, 80) ?? "?"}): project e goal são obrigatórios; o plano inteiro foi recusado.`);
      }
      const resolved = resolveFleetProject(ctx, project);
      if ("error" in resolved) return fail(resolved.error);
      const repeated = targets.find((target) => samePath(target.root, resolved.root));
      if (repeated) {
        return fail(
          `Maestro fleet: projeto "${stripControlChars(project)}" é repetido: repete a raiz ${resolved.root} já usada por "${stripControlChars(repeated.project)}"; o plano inteiro foi recusado, nada foi escolhido.`,
        );
      }
      targets.push({ project, root: resolved.root, goal, stopped: false, agents: [] });
    }
    const running = fleet?.find((target) => target.agents.some((agent) => fleetAgentRunningNow(ctx, agent)));
    if (running) {
      return fail(
        `Maestro fleet: o alvo ${running.root} ainda está rodando; um plano novo só pode substituir o atual quando nenhum alvo estiver rodando. Nada foi alterado.`,
      );
    }
    fleet = targets;
    pendingFleet.clear();
    persistFleet();
    const planText = [
      `Plano de frota registrado (${targets.length} alvos):`,
      ...targets.map((target) => `- ${stripControlChars(target.project)} (${target.root}): ${stripControlChars(target.goal)}`),
      "Delegue por alvo, abrindo cada task com Project root: <raiz do alvo> na primeira linha.",
    ].join("\n");
    try {
      ctx.ui.notify(planText, "info");
    } catch {
      // Headless contexts may lack a notify surface; the plan itself is already recorded.
    }
    return {
      text: planText,
      isError: false,
      details: { targets: targets.map((t) => ({ project: t.project, root: t.root, goal: t.goal, state: "pendente", agents: [] })) },
    };
  };

  const snapshotJobFor = (ctx: FleetCtx, agent: FleetAgent): string | null => {
    try {
      const running = ctx.getAsyncJobSnapshot?.()?.running;
      if (!Array.isArray(running) || !agent.id) return null;
      for (const entry of running) {
        const job = record(entry);
        if (text(job?.agentId) === agent.id || text(job?.agent) === agent.id) return text(job?.jobId) ?? text(job?.id) ?? null;
        if (text(job?.id) === agent.id) return agent.id;
      }
    } catch {
      return null;
    }
    return null;
  };

  /** Unknown-status agents count as running only with snapshot evidence; otherwise they stay unknown. */
  const fleetAgentRunningNow = (ctx: FleetCtx, agent: FleetAgent): boolean =>
    agent.status === "running" || (agent.status === "unknown" && snapshotJobFor(ctx, agent) !== null);

  const stopFleet = (ctx: FleetCtx, projectArg: string | undefined): FleetOutcome => {
    const fail = (text: string): FleetOutcome => ({ text, isError: true, details: {} });
    if (!fleet?.length) return fail("Maestro fleet: nenhum plano registrado nesta sessão; nada foi parado.");
    let targets = fleet;
    if (projectArg) {
      const wanted = projectArg.trim();
      const found = fleet.find(
        (target) =>
          foldPath(target.project) === foldPath(wanted) ||
          foldPath(path.basename(target.root)) === foldPath(wanted) ||
          (path.isAbsolute(wanted) && samePath(target.root, wanted)),
      );
      if (!found) return fail(`Maestro fleet: projeto "${stripControlChars(wanted)}" não está no plano atual; nada foi parado.`);
      targets = [found];
    }
    const stopped: { project: string; root: string; agentId: string | null; jobId: string }[] = [];
    const failed: { project: string; root: string; agentId: string | null; jobId: string | null; reason: string }[] = [];
    for (const target of targets) {
      // Always: even what the stop cannot reach is born into a stopped target afterwards.
      target.stopped = true;
      for (const agent of target.agents) {
        const snapJob = snapshotJobFor(ctx, agent);
        const jobId = agent.jobId ?? snapJob;
        if (agent.status === "unknown" && jobId === null) {
          failed.push({ project: target.project, root: target.root, agentId: agent.id, jobId: null, reason: "estado desconhecido (sem job para cancelar)" });
          continue;
        }
        if (agent.status !== "running" && agent.status !== "unknown") continue;
        let ok = false;
        let reason = "job desconhecido para cancelar";
        if (jobId && typeof ctx.cancelAsyncJob === "function") {
          try {
            ok = ctx.cancelAsyncJob(jobId) === true;
          } catch {
            ok = false;
          }
          reason = "cancelAsyncJob retornou false";
        }
        if (ok && jobId) {
          agent.status = "aborted";
          agent.jobId = jobId;
          agent.stopMissed = false;
          stopped.push({ project: target.project, root: target.root, agentId: agent.id, jobId });
        } else {
          if (agent.status === "running") agent.stopMissed = true;
          failed.push({ project: target.project, root: target.root, agentId: agent.id, jobId, reason });
        }
      }
    }
    persistFleet();
    const lines = [
      "Maestro fleet stop: nenhum arquivo foi apagado e nenhum trabalho foi desfeito.",
      ...(stopped.length
        ? [`parado: ${stopped.map((entry) => `${entry.agentId ?? "?"} (job ${entry.jobId})`).join("; ")}`]
        : ["parado: nenhum agente rodando parou agora"]),
      ...(failed.length
        ? [`não parou: ${failed.map((entry) => `${entry.agentId ?? "?"} (job ${entry.jobId ?? "?"} -- ${entry.reason})`).join("; ")}`]
        : []),
    ];
    return { text: lines.join("\n"), isError: failed.length > 0, details: { stopped, failed, targets: targets.map((t) => t.root) } };
  };

  /**
   * Read-only diagnostics in pt-BR, in any mode: catalog + discovery state, tools this
   * instance can observe, and Verdict health/root via verdict:health only (never
   * verdict:query). Persists nothing and changes no mode, session or approval state.
   */
  const runDoctor = (ctx: { cwd: string; ui: { notify(message: string, level?: string): void } }, sessionId: string): void => {
    const cwd = path.resolve(ctx.cwd);
    const catalog = loadCatalog(cwd, true);
    const discovered = projectDirs(cwd);
    const byKey = new Map<string, { label: string; roots: string[] }>();
    const addRoot = (label: string, root: string): void => {
      const key = foldPath(label);
      const group = byKey.get(key) ?? { label, roots: [] };
      if (!group.roots.some((kept) => samePath(kept, root))) group.roots.push(root);
      byKey.set(key, group);
    };
    for (const entry of catalog.entries) {
      for (const key of catalogKeys(entry)) addRoot(key, entry.root);
    }
    for (const dir of discovered) addRoot(path.basename(dir), dir);
    const collisions = [...byKey.values()].filter((group) => group.roots.length > 1);
    const knownRoots = knownProjectRoots(cwd).filter((root) => isExistingDir(root));
    const verdictHealth = queryHealth(VERDICT_HEALTH_CHANNEL, sessionId);
    const toolState = (name: string, registered: boolean): string =>
      registered
        ? "registrada por esta extensão"
        : observedTools.has(name)
          ? "observada nesta sessão"
          : "não observada nesta sessão";
    const shownEntries = catalog.entries.slice(0, 20);
    ctx.ui.notify(
      [
        "Maestro doctor",
        `modo: ${mode}`,
        `sessão: ${sessionId}`,
        `catálogo local: ${catalog.file}`,
        catalog.status === "absent"
          ? "  estado: ausente — descoberta automática segue sem configuração"
          : `  estado: ${catalog.entries.length} projeto(s) válido(s)${catalog.errors.length ? `, ${catalog.errors.length} erro(s) (inválido)` : ""}`,
        ...catalog.errors.map((error) => `  - erro: ${error}`),
        ...shownEntries.map(
          (entry) => `  - "${entry.name}" -> ${entry.root}${entry.aliases.length ? ` (apelidos: ${entry.aliases.join(", ")})` : ""}`,
        ),
        ...(catalog.entries.length > shownEntries.length ? [`  - … e mais ${catalog.entries.length - shownEntries.length} projeto(s)`] : []),
        "descoberta automática:",
        `  raízes conhecidas: ${knownRoots.length ? knownRoots.join(", ") : "nenhuma acessível"}`,
        `  diretórios encontrados: ${discovered.length}`,
        `  colisões: ${collisions.length ? "" : "nenhuma"}`,
        ...collisions.map((group) => `  - "${group.label}": ${group.roots.join(", ")}`),
        "ferramentas:",
        `  task: ${toolState("task", false)}`,
        `  wait: ${toolState("wait", false)}`,
        `  maestro_git: ${toolState("maestro_git", true)}`,
        `  maestro_locate_project: ${toolState("maestro_locate_project", true)}`,
        `  maestro_fleet: ${toolState("maestro_fleet", true)}`,
        "verdict (parceiro opcional):",
        verdictHealth
          ? `  verdict:health respondeu — modo ${verdictHealth.mode}`
          : "  verdict:health não respondeu — indisponível ou incompatível; a ausência de resposta não confirma desinstalação",
        `raiz ativa: ${verdictHealth ? (verdictHealth.root ?? "nenhuma") : "indisponível (sem resposta do verdict:health)"}`,
        verdictHealth ? `raiz fixada pelo Verdict: ${verdictHealth.pinned ? "sim" : "não"}` : "",
        verdictHealth?.roots?.length
          ? `raízes acompanhadas pelo Verdict: ${verdictHealth.roots.map((entry) => `${entry.root} (${entry.state})`).join(", ")}`
          : "",
      ]
        .filter((line) => line !== "")
        .join("\n"),
      "info",
    );
  };

  pi.registerCommand("maestro", {
    description: "Coordination mode: on, once, off, status, doctor, fleet, stop",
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
      if (command === "doctor") {
        runDoctor(ctx, sessionId);
        return;
      }
      if (command === "fleet") {
        fleetCtx = ctx;
        const outcome = fleetStatusOutcome(sessionId, ctx);
        ctx.ui.notify(outcome.text, "info");
        return;
      }
      if (command === "stop") {
        fleetCtx = ctx;
        const rest = request.replace(/^\S+/, "").trim();
        const outcome = stopFleet(ctx, rest || undefined);
        ctx.ui.notify(outcome.text, outcome.isError ? "warning" : "info");
        return;
      }
      if (command !== "status") {
        ctx.ui.notify(`Maestro: unknown argument "${command}". Use on, once, off, status, doctor, fleet, or stop.`, "info");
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

  type VerdictGate = {
    kind: "verified" | "partial" | "partial-paths" | "unapproved" | "blocked" | "technical-failure";
    label: string;
    answer?: VerdictAnswer;
    answers?: VerdictAnswer[];
    revisions?: string[];
  };

  /**
   * Usable partial seal from an answer, or null: only a global `unverified` with a root
   * may carry one, and every entry must be a clean relative path. Anything malformed is
   * ignored (the answer stays blocked/unapproved exactly as before this field existed).
   */
  const validPartialPaths = (answer: VerdictAnswer): string[] | null => {
    if (answer.result !== "unverified" || !answer.root || typeof answer.revision !== "string" || !answer.revision) return null;
    if (!Array.isArray(answer.partialPaths) || !answer.partialPaths.length) return null;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of answer.partialPaths) {
      if (typeof entry !== "string" || !entry.trim()) return null;
      const normalized = entry.replace(/\\/g, "/");
      if (normalized.startsWith("/") || /^[a-z]:\//i.test(normalized) || normalized.split("/").includes("..")) return null;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
    return out.length ? out : null;
  };

  /**
   * Non-independent approval: any `verified` answer explicitly marked
   * independent:false (self-review fallback, with or without a reviewer name) —
   * usable, but never an independent full seal. Absent field (old Verdict) is not false.
   */
  const isSelfVerified = (answer: VerdictAnswer | undefined): boolean =>
    answer?.result === "verified" && answer.independent === false;

  const gateRevisions = (answers: VerdictAnswer[]): string[] =>
    answers.flatMap((answer) => (typeof answer.revision === "string" && answer.revision ? [answer.revision] : []));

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
      // Authentic FAIL outranks even a verified answer for a sub-root (checked after relation).
      if (answer.technicalFailure === true) {
        return {
          kind: "technical-failure",
          label: `FAIL técnico do Verdict na revisão vigente${typeof answer.revision === "string" && answer.revision ? ` (${answer.revision})` : ""}${answer.reason ? `: ${answer.reason}` : ""}`,
          answer,
        };
      }
      if (answer.result === "verified" && !equal && !containsRepo) {
        // Root strictly inside the repo: approval is real but partial — files outside
        // the root fall into the "fora da revisão" group instead of a blanket warning.
        return {
          kind: "partial",
          label: `verified apenas para ${answer.root} — sem aprovação do Verdict para arquivos fora dessa raiz${isSelfVerified(answer) ? " (independent:false — sem aprovação independente integral)" : ""}`,
          answer,
        };
      }
    }
    // Authentic FAIL of the current revision blocks every mutation op, even past a
    // reconference; absence of review (no technicalFailure) never reads as FAIL.
    // It also outranks any partial seal or contradictory `verified` in the same answer.
    if (answer.technicalFailure === true) {
      return {
        kind: "technical-failure",
        label: `FAIL técnico do Verdict na revisão vigente${typeof answer.revision === "string" && answer.revision ? ` (${answer.revision})` : ""}${answer.reason ? `: ${answer.reason}` : ""}`,
        answer,
      };
    }
    if (answer.result === "verified") {
      return {
        kind: "verified",
        label: `verified (${answer.root ?? repoRoot})${isSelfVerified(answer) ? " (independent:false — sem aprovação independente integral)" : ""}`,
        answer,
      };
    }
    if (answer.result === "off") return { kind: "unapproved", label: "sem aprovação do Verdict para este trabalho (Verdict desligado: off)", answer };
    if (answer.result === "clean") {
      return { kind: "unapproved", label: "sem aprovação do Verdict para este trabalho (Verdict clean, sem mudanças)", answer };
    }
    const partialPaths = validPartialPaths(answer);
    if (partialPaths) {
      return {
        kind: "partial-paths",
        label: `aprovado parcial — Verdict unverified: ${partialPaths.length} arquivo(s) atribuído(s) com selo parcial (${answer.root}); demais mudanças sem autoria confirmada`,
        answer,
      };
    }
    return {
      kind: "blocked",
      label: `Verdict ${answer.result}${answer.reason ? `: ${answer.reason}` : ""}`,
      answer,
    };
  };

  /** Real-path relation either way: equal, inside the repo, or containing it. */
  const pathsRelatedReal = (left: string, right: string): boolean => {
    const a = realpathOf(path.resolve(left));
    const b = realpathOf(path.resolve(right));
    const inside = (child: string, parent: string): boolean => {
      const relative = path.relative(parent, child);
      return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    };
    return inside(a, b) || inside(b, a);
  };

  /**
   * Combined gate over every tracked root related to this repo: any related root blocks,
   * verified roots union their approval (paths checked against all of them), and the
   * revisions cover every consulted answer.
   */
  const combineVerdictAnswers = (answers: VerdictAnswer[], repoRoot: string): VerdictGate => {
    if (!answers.length) return { kind: "unapproved", label: "Verdict ausente", answers, revisions: [] };
    const gates = answers.map((answer) => classifyVerdict(answer, repoRoot));
    const technical = gates.find((gate) => gate.kind === "technical-failure");
    if (technical) return { ...technical, answers, revisions: gateRevisions(answers) };
    const blocked = gates.find((gate) => gate.kind === "blocked");
    if (blocked) return { ...blocked, answers, revisions: gateRevisions(answers) };
    const verifiedOnes = gates.filter((gate) => gate.kind === "verified" || gate.kind === "partial");
    const partialOnes = gates.filter((gate) => gate.kind === "partial-paths");
    // Precedence: blocked > partial-paths > verified. A partial seal on any related
    // root carries its restrictions and wording over a full approval elsewhere: no
    // full-root seal is claimed while a related root stays unverified-partial.
    if (partialOnes.length) {
      const labels = [...new Set(partialOnes.map((gate) => gate.label))];
      if (verifiedOnes.length) labels.push("selo parcial prevalece sobre verified de raiz(es) relacionada(s) — sem selo pleno de raiz");
      return {
        kind: "partial-paths",
        label: labels.join("; "),
        answer: partialOnes[0].answer,
        answers,
        revisions: gateRevisions(answers),
      };
    }
    if (verifiedOnes.length) {
      return {
        kind: verifiedOnes.some((gate) => gate.kind === "partial") ? "partial" : "verified",
        label: [...new Set(verifiedOnes.map((gate) => gate.label))].join("; "),
        answer: verifiedOnes[0].answer,
        answers,
        revisions: gateRevisions(answers),
      };
    }
    return { ...gates[0], answers, revisions: gateRevisions(answers) };
  };

  /**
   * Root-aware gate for one repository. With `roots` in verdict:health, every tracked root
   * related to the repo (equal, inside or containing) is consulted with its own `root` --
   * asking only for the repo root would read clean/off for a pending subfolder. Without
   * `roots` (old Verdict answering health), the single no-root query of the previous
   * contract applies; with no health answer at all, ask for the repo root as today.
   */
  const queryVerdictGate = (sessionId: string, repoRoot: string): VerdictGate => {
    const health = queryHealth(VERDICT_HEALTH_CHANNEL, sessionId);
    if (health && health.roots !== undefined) {
      const related: string[] = [];
      for (const entry of health.roots) {
        if (pathsRelatedReal(entry.root, repoRoot) && !related.some((kept) => samePath(kept, entry.root))) {
          related.push(entry.root);
        }
      }
      const answers: VerdictAnswer[] = [];
      for (const root of related.length ? related : [repoRoot]) {
        const answer = queryVerdict(sessionId, root);
        if (answer) answers.push(answer);
      }
      return combineVerdictAnswers(answers, repoRoot);
    }
    const answer = health ? queryVerdict(sessionId) : queryVerdict(sessionId, repoRoot);
    const gate = classifyVerdict(answer, repoRoot);
    return { ...gate, answers: answer ? [answer] : [], revisions: answer ? gateRevisions([answer]) : [] };
  };

  const z = pi.zod;

  pi.registerTool({
    name: "maestro_locate_project",
    label: "Maestro Locate Project",
    // Top-level tool, like maestro_git: the coordinator calls it by name.
    loadMode: "essential",
    description:
      "Locate a project directory by exact folder name under the known project roots (a Projetos folder on this session's volume or an ancestor of it) or by name/alias in the optional local catalog (.omp/projects.json). Returns directory paths only — never file contents — and never scans the whole disk.",
    parameters: z.object({
      name: z.string(),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        if (ctx.agent?.kind === "sub" || subInstance) {
          return gitResult("Maestro locate: subagents do not use maestro_locate_project; the coordinator resolves the project root.", true, {});
        }
        if (mode === "off") return gitResult("Maestro locate: Maestro is off in this session. Turn it on with /maestro on first.", true, {});
        const name = validProjectName(record(params)?.name);
        if (!name) return gitResult("Maestro locate: name must be one exact folder name, without path separators.", true, {});
        const found = resolveProjectCandidates(ctx.cwd, name);
        // Absence is absence: a pinned root under another name is never a candidate for this name.
        if (!found.length) {
          const catalog = loadCatalog(ctx.cwd);
          const catalogNote =
            catalog.status === "absent"
              ? ""
              : ` The local catalog at ${catalog.file} did not resolve "${name}"${catalog.errors.length ? " (it has errors — run /maestro doctor)" : ""}.`;
          const earlyPinned = queryVerdict(belongsToSession(ctx) ?? ctx.sessionManager.getSessionId());
          const earlyPinnedRoot = earlyPinned?.pinned === true ? earlyPinned.root : null;
          const pinnedNote =
            earlyPinnedRoot !== null && !isExistingDir(earlyPinnedRoot)
              ? ` Also: the Verdict root already pinned for this session (${stripControlChars(earlyPinnedRoot)}) no longer exists — do not treat it as a valid destination for "${stripControlChars(name)}" or any other name; Maestro never clears or replaces the Verdict pin.`
              : "";
          return gitResult(
            `Maestro locate: no directory named "${name}" under the known project roots (Projetos on this volume or above this session) or in the local catalog. Nothing was scanned beyond them.${catalogNote}${pinnedNote} Prefer session evidence or a delegated read-only discovery; never invent a path and do not ask for one — continue the work that does not depend on the destination and name the unresolved folder in your summary.`,
            true,
            { candidates: found },
          );
        }
        // A root the Verdict already pinned wins: a divergent candidate is reported, never promoted.
        // A delegation pin (pinnedBy) is the exception: the explicitly named project is suggested again.
        const pinnedAnswer = queryVerdict(belongsToSession(ctx) ?? ctx.sessionManager.getSessionId());
        const pinnedRoot =
          pinnedAnswer?.pinned === true && pinnedAnswer.pinnedBy !== "delegation" ? pinnedAnswer.root : null;
        const pinnedHit = pinnedRoot !== null && found.some((candidate) => samePath(candidate, pinnedRoot));
        const pinnedGone = pinnedRoot !== null && !isExistingDir(pinnedRoot);
        if (pinnedRoot !== null && (!pinnedHit || pinnedGone)) {
          if (pinnedGone) {
            return gitResult(
              `Verdict root already pinned for this session (${stripControlChars(pinnedRoot)}), but that pinned directory no longer exists: do not treat it as a valid destination and do not emit a different Project root line for "${stripControlChars(name)}" (${found.map((candidate) => stripControlChars(candidate)).join(", ")}). Maestro never clears or replaces the Verdict pin. Continue the work that does not depend on the destination and list these candidates by name in your summary; do not ask for a path.`,
              false,
              { candidates: found },
            );
          }
          return gitResult(
            `Verdict root already pinned for this session (${stripControlChars(pinnedRoot)}): do not emit a different Project root line for "${stripControlChars(name)}" (${found.map((candidate) => stripControlChars(candidate)).join(", ")}). Continue the work that does not depend on the destination and list these candidates by name in your summary; do not ask for a path.`,
            false,
            { candidates: found },
          );
        }
        const candidates = pinnedRoot !== null ? [pinnedRoot] : found;
        if (candidates.length === 1) {
          sessionProjects.set(foldPath(name), { name, candidates });
          return gitResult(
            `Project root candidate for "${name}": ${candidates[0]}\nIf this round is about that project, put as the FIRST line of the task field of each executor exactly: Project root: ${candidates[0]}`,
            false,
            { candidates },
          );
        }
        sessionProjects.set(foldPath(name), { name, candidates });
        return gitResult(
          `Ambiguous project name "${name}": candidates ${candidates.join(", ")}. Do not choose arbitrarily, do not emit a Project root line for this name, and do not ask for a path; continue the work that does not depend on the destination and list these candidates by name in your summary.`,
          false,
          { candidates },
        );
      } catch (error) {
        pi.logger.warn("[maestro] locate failed", error);
        return gitResult("Maestro locate: discovery failed; nothing beyond the known project roots was scanned.", true, {});
      }
    },
  });

  pi.registerTool({
    name: "maestro_fleet",
    label: "Maestro Fleet",
    // Top-level tool, like maestro_git: the coordinator calls it by name.
    loadMode: "essential",
    description:
      "Multi-project fleet coordination: plan (2-10 targets [{project, goal}], project = exact folder name, catalog name/alias or absolute existing local path), status (per-target root, goal, linked agents, state and the Verdict result queried for that root) and stop (cancel the plan's running agents, optionally only one project's; never touches jobs outside the plan and undoes no file).",
    parameters: z.object({
      op: z.enum(["plan", "status", "stop"]),
      targets: z
        .array(
          z.object({
            project: z.string(),
            goal: z.string(),
          }),
        )
        .optional(),
      project: z.string().optional(),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        if (ctx.agent?.kind === "sub" || subInstance) {
          return gitResult("Maestro fleet: subagents do not use maestro_fleet; the coordinator runs the fleet.", true, {});
        }
        if (mode === "off") return gitResult("Maestro fleet: Maestro is off in this session. Turn it on with /maestro on first.", true, {});
        const sessionId = belongsToSession(ctx) ?? ctx.sessionManager.getSessionId();
        fleetCtx = ctx;
        const args = record(params) ?? {};
        const op = text(args.op);
        if (op === "status") {
          const outcome = fleetStatusOutcome(sessionId, ctx);
          return gitResult(outcome.text, outcome.isError, outcome.details);
        }
        if (op === "plan") {
          const outcome = planFleet(ctx, args.targets);
          return gitResult(outcome.text, outcome.isError, outcome.details);
        }
        if (op === "stop") {
          const outcome = stopFleet(ctx, text(args.project));
          return gitResult(outcome.text, outcome.isError, outcome.details);
        }
        return gitResult(`Maestro fleet: unknown op "${op ?? ""}". Use plan, status or stop.`, true, {});
      } catch (error) {
        pi.logger.warn("[maestro] fleet execution failed", error);
        return gitResult(`Maestro fleet: execution failed: ${error instanceof Error ? error.message : String(error)}; the fleet state was not changed by this call.`, true, {});
      }
    },
  });

  pi.registerTool({
    name: "maestro_git",
    label: "Maestro Git",
    // Top-level tool, not a discoverable (xd:// / bash-command only) surface.
    loadMode: "essential",
    description:
      "Controlled git for the coordinator: status, diff and log are free; branch, commit, push and pr execute without prompts when the operator already requested them (headless included), keeping Verdict gates, fresh revalidation and warnings in the result. Paths are explicit; never force. On a mixed commit only sealed paths commit by default; includeUnapproved:true deliberately includes the rest without any seal.",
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
      includeUnapproved: z.boolean().optional(),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const fail = (message: string, details: Record<string, unknown> = {}) => gitResult(message, true, details);
      try {
        if (ctx.agent?.kind === "sub" || subInstance) {
          return fail("Maestro Git: subagents do not use maestro_git; the coordinator publishes when requested.");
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
        /**
         * Approved folds (union over every verified related root, plus any usable partial
         * seal) plus a display label per entry; null when a verified answer carries no
         * usable paths (old Verdict) or no answer carries any approval at all.
         */
        const approvedFoldMap = (answers: VerdictAnswer[]): Map<string, string> | null => {
          const verified = answers.filter((answer) => answer.result === "verified");
          const partials = answers.filter((answer) => validPartialPaths(answer));
          if (!verified.length && !partials.length) return null;
          const map = new Map<string, string>();
          const addEntries = (answer: VerdictAnswer, entries: readonly string[]): void => {
            const rootAbsolute = path.resolve(ctx.cwd, answer.root as string);
            for (const entry of entries) {
              const absolute = path.resolve(rootAbsolute, entry);
              // Only approvals inside that Verdict root count; `../` escapes never approve.
              const rootRel = path.relative(rootAbsolute, absolute).replace(/\\/g, "/");
              if (rootRel === ".." || rootRel.startsWith("../") || path.isAbsolute(rootRel)) continue;
              const rel = path.relative(repoRoot, absolute).replace(/\\/g, "/");
              const insideRepo = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
              map.set(foldPath(realpathOf(absolute)), insideRepo ? rel : entry);
            }
          };
          for (const answer of verified) {
            if (!answer.root || !answer.paths) return null;
            addEntries(answer, answer.paths);
          }
          for (const answer of partials) addEntries(answer, validPartialPaths(answer) as string[]);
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

        /**
         * Real publication interval for push/pr, resolved from FRESH remote refs
         * (`ls-remote`, read-only — never the possibly-stale local tracking refs and
         * never an indiscriminate `--not --remotes`). Push: local HEAD minus the
         * destination branch tip; a brand-new remote branch excludes every current
         * head OF THAT REMOTE, so already-published history is not relisted. PR: the
         * remote head of the current branch minus the fresh base tip. The plan is
         * re-resolved immediately before executing and must match exactly.
         */
        type PublishCategory = CommitRecordKind | "external";
        type PublishPlan = {
          branch: string;
          remote: string;
          headHash: string;
          localHeadHash: string;
          base: string;
          baseTip: string | null;
          remoteTip: string | null;
          hashes: string[];
          lines: string[];
          counts: Record<PublishCategory, number>;
          corrupt: boolean;
          destHash: string;
          slug: string | null;
          unknownTips: number;
          fingerprint: string;
        };
        const HASH_RE = /^[0-9a-f]{40,64}$/;
        /** Error text may echo the destination URL — never surface it (it can carry credentials). */
        const scrubDest = (value: string, secrets: string[]): string =>
          secrets
            .reduce((acc, secret) => (secret ? acc.split(secret).join("<destino>") : acc), value)
            .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1<redacted>@");
        const lsRemoteRefs = async (
          remote: string,
          refs: string[],
          secrets: string[] = [],
        ): Promise<{ refs: Map<string, string>; error: string }> => {
          const empty = { refs: new Map<string, string>(), error: "" };
          if (!remote || remote.startsWith("-")) return { ...empty, error: "remoto inválido" };
          const run = await runOp("git", ["--no-pager", "--literal-pathspecs", "ls-remote", remote, ...refs]);
          if (run.code !== 0) return { ...empty, error: scrubDest(limitOutput(run.combined), secrets) };
          const refsFound = new Map<string, string>();
          for (const line of run.stdout.split(/\r?\n/)) {
            const tab = line.indexOf("\t");
            if (tab <= 0) continue;
            const hash = line.slice(0, tab).trim().toLowerCase();
            const ref = line.slice(tab + 1).trim();
            if (HASH_RE.test(hash) && ref) refsFound.set(ref, hash);
          }
          return { refs: refsFound, error: "" };
        };
        /**
         * Which of these hashes exist as commit objects locally, in ONE batch spawn
         * (`cat-file --batch-check` on stdin; pi.exec cannot feed stdin, hence the
         * direct spawn like the temp-index path). Remote tips from `ls-remote` may
         * name objects this clone never fetched — feeding them to rev-list would fail.
         */
        const localExistingCommits = async (hashes: string[]): Promise<Set<string>> => {
          const wanted = [...new Set(hashes.filter((hash) => HASH_RE.test(hash)))];
          const existing = new Set<string>();
          if (!wanted.length) return existing;
          const { promise, resolve } = Promise.withResolvers<ExecDone>();
          const child = spawn("git", ["--no-pager", "--literal-pathspecs", "cat-file", "--batch-check"], {
            cwd: repoRoot,
            signal,
            windowsHide: true,
          });
          let stdout = "";
          let stderr = "";
          child.stdout?.on("data", (chunk: Buffer) => {
            stdout += chunk.toString();
          });
          child.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          child.on("error", () => resolve({ code: 1, stdout, stderr, combined: stderr }));
          child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr, combined: [stdout, stderr].filter(Boolean).join("\n") }));
          child.stdin?.write(`${wanted.join("\n")}\n`);
          child.stdin?.end();
          const doneBatch = await promise;
          if (doneBatch.code !== 0) return existing;
          for (const line of doneBatch.stdout.split(/\r?\n/)) {
            const match = /^([0-9a-f]{40,64}) commit(?:\s|$)/i.exec(line.trim());
            if (match) existing.add(match[1].toLowerCase());
          }
          return existing;
        };
        /** GitHub `owner/repo` slug from a remote URL, or null (never returns credentials/host secrets). */
        const githubSlug = (rawUrl: string): string | null => {
          const url = rawUrl.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
          const schemeForm = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]+@)?([^/]+)\/([^/]+)\/([^/]+)$/i.exec(url);
          const scpForm = schemeForm ? null : /^(?:[^/@]+@)?([^:/]+):([^/]+)\/([^/]+)$/.exec(url);
          const match = schemeForm ?? scpForm;
          if (!match) return null;
          const [, host, owner, repo] = match;
          if (!["github.com", "ssh.github.com"].includes(host.toLowerCase())) return null;
          if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo) || repo === "." || repo === "..") return null;
          return `${owner}/${repo}`;
        };
        /**
         * The one destination a push/PR may target: exactly one fetch URL and one push
         * URL, identical, non-mirror. The URL itself is only hashed into the plan
         * fingerprint (never shown, never in argv) so a swap — even to a same-tip
         * destination — diverges the plan and aborts at revalidation.
         */
        const validateRemoteDest = async (
          remote: string,
        ): Promise<{ destHash: string; slug: string | null; url: string } | { error: string }> => {
          // Raw configured URLs (config), NOT `get-url`: get-url expands url.*.insteadOf
          // rewrites, hiding the configured identity (and its slug) behind the target.
          const readConfig = async (key: string): Promise<string[]> => {
            const run = await runOp("git", ["--no-pager", "--literal-pathspecs", "config", "--get-all", key]);
            if (run.code !== 0) return [];
            return run.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          };
          const fetchUrls = await readConfig(`remote.${remote}.url`);
          const pushConfigured = await readConfig(`remote.${remote}.pushurl`);
          const pushUrls = pushConfigured.length ? pushConfigured : fetchUrls;
          if (fetchUrls.length !== 1 || pushUrls.length !== 1) {
            return { error: `o remoto ${remote} tem vários ou nenhum URL de fetch/push configurado — destino deve ser único` };
          }
          if (fetchUrls[0] !== pushUrls[0]) {
            return { error: `os URLs de fetch e push do remoto ${remote} diferem — destino ambíguo recusado` };
          }
          const readExpanded = async (push: boolean): Promise<string[]> => {
            const run = await runOp("git", [
              "--no-pager", "--literal-pathspecs", "remote", "get-url", ...(push ? ["--push"] : []), "--all", remote,
            ]);
            if (run.code !== 0) return [];
            return run.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          };
          const expandedFetch = await readExpanded(false);
          const expandedPush = await readExpanded(true);
          if (expandedFetch.length !== 1 || expandedPush.length !== 1 || expandedFetch[0] !== expandedPush[0]) {
            return { error: `os destinos efetivos de fetch/push do remoto ${remote} diferem — destino ambíguo recusado` };
          }
          const insteadRulesRun = await runOp("git", [
            "--no-pager", "--literal-pathspecs", "config", "--get-regexp", "^url\\..*\\.(insteadOf|pushInsteadOf)$",
          ]);
          const insteadRules = insteadRulesRun.code === 0
            ? insteadRulesRun.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).sort().join("\n")
            : "";
          const mirror = await runOp("git", ["--no-pager", "--literal-pathspecs", "config", "--get", `remote.${remote}.mirror`]);
          if (mirror.code === 0 && mirror.stdout.trim().toLowerCase() === "true") {
            return { error: `o remoto ${remote} é espelho (mirror) — recusado, publicaria refs além da confirmada` };
          }
          return {
            destHash: createHash("sha256").update(`${fetchUrls[0]}\n${insteadRules}\n${expandedFetch[0]}`).digest("hex"),
            slug: githubSlug(fetchUrls[0]),
            url: fetchUrls[0],
          };
        };
        const intervalHashes = async (fromHash: string, excludes: string[]): Promise<string[] | null> => {
          if (!HASH_RE.test(fromHash)) return null;
          const safeExcludes = excludes.filter((hash) => HASH_RE.test(hash));
          const run = await runOp("git", [
            "--no-pager", "--literal-pathspecs", "rev-list", fromHash,
            ...(safeExcludes.length ? ["--not", ...safeExcludes] : []),
          ]);
          if (run.code !== 0) return null;
          return run.stdout.split(/\r?\n/).map((hash) => hash.trim().toLowerCase()).filter((hash) => HASH_RE.test(hash));
        };
        const buildPublishPlan = async (plan: {
          branch: string;
          remote: string;
          headHash: string;
          localHeadHash: string;
          base: string;
          baseTip: string | null;
          remoteTip: string | null;
          hashes: string[];
          destHash: string;
          slug: string | null;
          unknownTips: number;
          seenTips: string[];
        }): Promise<PublishPlan> => {
          const registry = readCommitRegistry(repoRoot);
          const counts: Record<PublishCategory, number> = {
            "approved-full": 0,
            "approved-subset": 0,
            "authorized-reservations": 0,
            external: 0,
          };
          for (const hash of plan.hashes) {
            const kind = registry.corrupt ? undefined : registry.entries.get(hash);
            counts[kind ?? "external"] += 1;
          }
          const categoryLabel = (hash: string): string => {
            const kind = registry.corrupt ? undefined : registry.entries.get(hash);
            if (kind === "approved-full") return "aprovado integral (registro local)";
            if (kind === "approved-subset") return "subconjunto aprovado (registro local, sem selo integral)";
            if (kind === "authorized-reservations") return "autorizado com ressalvas, sem selo (registro local)";
            return registry.corrupt
              ? "externo, sem registro de aprovação (registro local corrompido)"
              : "externo, sem registro de aprovação";
          };
          const shown = plan.hashes.slice(0, 20);
          const subjects = new Map<string, string>();
          if (shown.length) {
            const logRun = await runOp("git", [
              "--no-pager", "--literal-pathspecs", "log", "--no-walk", "--format=%H%x09%s", ...shown,
            ]);
            if (logRun.code === 0) {
              for (const line of logRun.stdout.split(/\r?\n/)) {
                const tab = line.indexOf("\t");
                if (tab <= 0) continue;
                subjects.set(
                  line.slice(0, tab).trim().toLowerCase(),
                  stripControlChars(line.slice(tab + 1)).replace(/\s+/g, " ").trim().slice(0, 120),
                );
              }
            }
          }
          const lines = shown.map(
            (hash) => `${hash.slice(0, 8)} ${(subjects.get(hash) ?? "").trim()} — ${categoryLabel(hash)}`.trimEnd(),
          );
          return {
            ...plan,
            lines,
            counts,
            corrupt: registry.corrupt,
            fingerprint: [plan.branch, plan.remote, plan.destHash, plan.slug ?? "", plan.headHash, plan.localHeadHash, plan.base, plan.baseTip ?? "", plan.remoteTip ?? "", [...new Set(plan.seenTips)].sort().join(","), String(plan.unknownTips), plan.hashes.join(",")].join("|"),
          };
        };
        const resolvePushPlan = async (
          remote: string,
          branch: string,
          localHeadHash: string,
        ): Promise<{ plan: PublishPlan } | { error: string }> => {
          const dest = await validateRemoteDest(remote);
          if ("error" in dest) return { error: dest.error };
          const tipRun = await lsRemoteRefs(remote, [`refs/heads/${branch}`], [dest.url]);
          if (tipRun.error) return { error: `não foi possível consultar o destino ${remote}/${branch}: ${tipRun.error}` };
          const remoteTip = tipRun.refs.get(`refs/heads/${branch}`) ?? null;
          let excludes: string[];
          let unknownTips = 0;
          let seenTips: string[];
          if (remoteTip) {
            seenTips = [remoteTip];
            const existing = await localExistingCommits([remoteTip]);
            if (!existing.has(remoteTip)) {
              return { error: `a ponta do destino ${remote}/${branch} (${remoteTip.slice(0, 12)}) não está no objeto local: execute git fetch ${remote} antes (o maestro_git não executa fetch); nada foi executado` };
            }
            const ancestor = await runOp("git", ["--no-pager", "--literal-pathspecs", "merge-base", "--is-ancestor", remoteTip, localHeadHash]);
            if (ancestor.code !== 0) {
              return { error: `o destino ${remote}/${branch} (${remoteTip.slice(0, 12)}) não é ancestral do HEAD local (${localHeadHash.slice(0, 12)}): push seria rejeitado ou divergiu — integre antes; nada foi executado` };
            }
            excludes = [remoteTip];
          } else {
            const headsRun = await lsRemoteRefs(remote, ["refs/heads/*"], [dest.url]);
            if (headsRun.error) return { error: `não foi possível listar as branches de ${remote}: ${headsRun.error}` };
            const allTips = [...new Set(headsRun.refs.values())];
            seenTips = allTips;
            const existing = await localExistingCommits(allTips);
            excludes = allTips.filter((tip) => existing.has(tip));
            unknownTips = allTips.length - excludes.length;
          }
          const hashes = await intervalHashes(localHeadHash, excludes);
          if (!hashes) return { error: "não foi possível calcular o intervalo real do push" };
          return {
            plan: await buildPublishPlan({
              branch, remote, headHash: localHeadHash, localHeadHash,
              base: "", baseTip: null, remoteTip, hashes,
              destHash: dest.destHash, slug: dest.slug, unknownTips, seenTips,
            }),
          };
        };
        const resolvePrPlan = async (
          branch: string,
          base: string,
          localHeadHash: string,
        ): Promise<{ plan: PublishPlan } | { error: string }> => {
          const upstreamRun = await runOp("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
          const upstreamRef = upstreamRun.code === 0 ? upstreamRun.stdout.trim() : "";
          const upstreamRemote = upstreamRef.startsWith("refs/remotes/")
            ? upstreamRef.slice("refs/remotes/".length).split("/")[0]
            : "";
          let candidates: string[];
          if (upstreamRemote) {
            candidates = [upstreamRemote];
          } else {
            const listRun = await runOp("git", ["--no-pager", "--literal-pathspecs", "remote"]);
            candidates = listRun.code === 0 ? listRun.stdout.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean) : [];
          }
          const found: { remote: string; headHash: string; baseTip: string }[] = [];
          let lastError = "";
          let anyRunOk = false;
          let missingBaseRemote = "";
          for (const remote of candidates) {
            const run = await lsRemoteRefs(remote, [`refs/heads/${branch}`, `refs/heads/${base}`]);
            if (run.error) {
              lastError = run.error;
              continue;
            }
            anyRunOk = true;
            const headHash = run.refs.get(`refs/heads/${branch}`);
            if (!headHash) continue;
            const baseTip = run.refs.get(`refs/heads/${base}`);
            if (!baseTip) {
              missingBaseRemote = remote;
              continue;
            }
            found.push({ remote, headHash, baseTip });
          }
          if (!found.length && missingBaseRemote) {
            return { error: `a branch base ${base} não existe no remoto ${missingBaseRemote}; nada foi executado` };
          }
          if (!found.length && lastError && !anyRunOk) {
            return { error: `não foi possível consultar o head remoto da branch ${branch}: ${lastError}` };
          }
          if (!found.length) {
            return {
              error: upstreamRemote
                ? `a branch ${branch} não está publicada em ${upstreamRemote} (head remoto não localizado): faça push antes — o pr não publica branch sozinho`
                : `a branch ${branch} não está publicada em nenhum remoto${lastError ? ` (${lastError})` : ""}: faça push antes — o pr não publica branch sozinho`,
            };
          }
          if (found.length > 1) {
            return { error: `a branch ${branch} existe publicada em vários remotos (${found.map((entry) => entry.remote).join(", ")}): defina o upstream e peça de novo` };
          }
          const [{ remote, headHash, baseTip }] = found;
          const dest = await validateRemoteDest(remote);
          if ("error" in dest) return { error: dest.error };
          if (!dest.slug) {
            return { error: `o remoto ${remote} não é um destino GitHub reconhecido (host/owner/repo não identificado): o PR exige fixar o destino com gh --repo; nada foi executado` };
          }
          const existing = await localExistingCommits([headHash, baseTip]);
          const missingTip = [headHash, baseTip].find((tip) => !existing.has(tip));
          if (missingTip) {
            return { error: `a ponta remota ${missingTip.slice(0, 12)} (head ou base) não está no objeto local: execute git fetch ${remote} antes (o maestro_git não executa fetch); nada foi executado` };
          }
          const hashes = await intervalHashes(headHash, [baseTip]);
          if (!hashes) return { error: "não foi possível calcular o intervalo real do PR" };
          return {
            plan: await buildPublishPlan({
              branch, remote, headHash, localHeadHash, base, baseTip, remoteTip: null, hashes,
              destHash: dest.destHash, slug: dest.slug, unknownTips: 0, seenTips: [headHash, baseTip],
            }),
          };
        };
        const publishPlanLines = (plan: PublishPlan): string[] => {
          const total = plan.hashes.length;
          const unsealed = plan.counts["authorized-reservations"] + plan.counts.external;
          const lines: string[] = [
            plan.base
              ? `PR: ${plan.remote}/${plan.branch} (${plan.headHash.slice(0, 12)}) → base ${plan.base} (${(plan.baseTip ?? "").slice(0, 12)})`
              : `Destino do push: ${plan.remote}/${plan.branch} (${plan.remoteTip ? plan.remoteTip.slice(0, 12) : "branch nova no remoto"}) ← HEAD ${plan.headHash.slice(0, 12)}`,
            `Intervalo real a publicar (${total} commit(s)): aprovado integral: ${plan.counts["approved-full"]}; subconjunto aprovado: ${plan.counts["approved-subset"]}; autorizado com ressalvas: ${plan.counts["authorized-reservations"]}; externo sem registro: ${plan.counts.external}`,
            ...plan.lines,
          ];
          if (total > plan.lines.length) lines.push(`… e mais ${total - plan.lines.length} commit(s) não listados`);
          if (unsealed > 0) {
            lines.push(`Atenção: ${unsealed} commit(s) do intervalo estão sem selo integral (autorizado com ressalvas ou externo, sem registro de aprovação integral) — a operação pedida publica mesmo assim; autorização manual não vira revisão do Verdict.`);
          }
          if (plan.counts["approved-subset"] > 0) {
            lines.push("Subconjunto aprovado vale só para aqueles commits; não é selo integral do intervalo nem da árvore.");
          }
          if (plan.corrupt) {
            lines.push("Registro local de aprovação corrompido/ilegível: nenhum commit recebe selo neste intervalo.");
          }
          if (plan.unknownTips > 0) {
            lines.push(`Limite conservador: ${plan.unknownTips} ponta(s) remota(s) não estão no objeto local, então o intervalo pode incluir commits já publicados por elas — git fetch ${plan.remote} resolveria; nada foi buscado automaticamente.`);
          }
          if (plan.base && plan.headHash !== plan.localHeadHash) {
            lines.push(`O head remoto (${plan.headHash.slice(0, 12)}) difere do HEAD local (${plan.localHeadHash.slice(0, 12)}): o PR cobre só o intervalo do head remoto; commits locais fora dele não entram.`);
          }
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

        // Mutations from here on: no prompts — the caller already requested the
        // operation. A fresh Verdict check still runs immediately before executing.
        const needsVerdict = op !== "branch";
        let branchName = "";
        let remoteName = "";
        let publishBase = "";
        let publishPlan: PublishPlan | null = null;

        if (op === "branch") {
          branchName = text(args.branch) ?? "";
          if (!branchName || !validBranchName(branchName)) return fail(`Maestro Git: invalid branch name "${branchName}".`, { op });
        }
        if (op === "commit") {
          const message = text(args.message) ?? "";
          if (!message.trim()) return fail("Maestro Git: commit requires a non-empty message.", { op });
          if (!rawPaths.length) return fail("Maestro Git: commit requires explicit paths.", { op });
          const problem = validatePaths(rawPaths);
          if (problem) return fail(problem, { op });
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
        }
        if (op === "pr") {
          const title = text(args.title) ?? "";
          const body = text(args.body) ?? "";
          const base = text(args.base) ?? "";
          if (!title.trim() || !body.trim()) return fail("Maestro Git: pr requires a title and a body.", { op });
          if (!base || !validBranchName(base)) return fail(`Maestro Git: invalid base branch "${base}".`, { op });
          branchName = await branchNow();
          if (!branchName || branchName === "HEAD") return fail("Maestro Git: cannot open a PR from a detached HEAD.", { op });
          publishBase = base;
        }

        let gate: VerdictGate | undefined;
        if (needsVerdict) {
          gate = queryVerdictGate(sessionId, repoRoot);
          // Authentic technical FAIL blocks every mutation op before anything runs.
          if (gate.kind === "technical-failure") {
            return fail(`Maestro Git: blocked before execution — ${gate.label}. Nothing was executed.`, { op });
          }
          // Tree-state blocks bind the commit (which publishes the tree); push/pr
          // publish the resolved commit interval instead, classified per commit below.
          if (op === "commit" && gate.kind === "blocked") {
            return fail(`Maestro Git: blocked before execution — ${gate.label}. Fix the verification state first; nothing was executed.`, { op });
          }
        }

        let pendingCommits: string[] = [];
        if (op === "push" || op === "pr") {
          const headRun = await runOp("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "--verify", "-q", "HEAD"]);
          const localHead = headRun.code === 0 ? headRun.stdout.trim().toLowerCase() : "";
          if (!HASH_RE.test(localHead)) return fail("Maestro Git: não foi possível ler o HEAD local; nada foi executado.", { op });
          const resolved =
            op === "push"
              ? await resolvePushPlan(remoteName, branchName, localHead)
              : await resolvePrPlan(branchName, publishBase, localHead);
          if ("error" in resolved) return fail(`Maestro Git: ${resolved.error}.`, { op });
          publishPlan = resolved.plan;
          if (!publishPlan.hashes.length) {
            return fail(
              op === "push"
                ? `Maestro Git: nada para publicar — o intervalo real para ${remoteName}/${branchName} está vazio (${localHead.slice(0, 12)} já está no destino); nada foi executado.`
                : `Maestro Git: nada para publicar — o intervalo real do PR ${branchName} → ${publishBase} está vazio; nada foi executado.`,
              { op },
            );
          }
          pendingCommits = publishPlanLines(publishPlan);
          if ((await pendingFolds()).size) {
            pendingCommits.push("Mudanças locais pendentes não entram nesta publicação: o intervalo acima é só de commits já feitos.");
          }
        }

        // Commit plan against the approved `paths`: verified without them means "could not check".
        let commitPaths = rawPaths;
        let commitFullyApproved = false;
        let approvedRequested: string[] = [];
        let unapprovedRequested: string[] = [];
        let approvedMap: Map<string, string> | null = null;
        let pathsUnknown = false;
        let pendingApprovedOutside: string[] = [];
        if (op === "commit" && (gate?.kind === "verified" || gate?.kind === "partial" || gate?.kind === "partial-paths")) {
          approvedMap = approvedFoldMap(gate.answers ?? []);
          if (!approvedMap) {
            // A partial seal that cannot be checked never degrades into a plain
            // unsealed commit: nothing is executed.
            if (gate.kind === "partial-paths") {
              return fail("Maestro Git: a lista do selo parcial do Verdict não pôde ser conferida; nada foi executado. Peça de novo.", { op });
            }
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

        // No prompts: the caller already requested this operation, so the selection
        // is decided here and every warning travels in the tool result instead of a
        // dialog. A mixed commit defaults to the sealed subset only; including the
        // rest requires the caller's explicit includeUnapproved:true and is never
        // treated as approved.
        const preWarnings: string[] = [];
        if (gate) preWarnings.push(`Estado do Verdict: ${gate.label}`);
        let selfVerified = (gate?.answers ?? (gate?.answer ? [gate.answer] : [])).some(isSelfVerified);
        if (selfVerified && op === "commit") {
          preWarnings.push("Aviso: Verdict verified com independent:false (revisão não independente, ex.: auto-revisão do agente principal após falha do provedor) — NÃO é aprovação independente integral; o commit será registrado como autorizado com ressalvas, sem selo.");
        }
        if (pathsUnknown) {
          preWarnings.push("Arquivos do Verdict: não foi possível conferir os arquivos (a resposta não trouxe paths; Verdict antigo?).");
        }
        if (gate?.kind === "partial-paths" && op === "commit") {
          preWarnings.push("Selo parcial: vale somente para os arquivos aprovados pedidos; mudanças fora deles seguem unverified e sem selo.");
        }
        if (pendingApprovedOutside.length) {
          preWarnings.push("Aviso: arquivos aprovados com mudança pendente fora deste commit:", ...pendingApprovedOutside.map((entry) => `- ${entry}`));
        }
        if (approvedMap && unapprovedRequested.length) {
          const partialMode = gate?.kind === "partial-paths";
          if (args.includeUnapproved === true) {
            commitPaths = rawPaths;
            preWarnings.push(
              partialMode
                ? `Aviso: ${unapprovedRequested.length} caminho(s) fora do selo parcial incluído(s) por includeUnapproved — autoria incerta/não confirmada, sem selo: ${unapprovedRequested.map(repoRelative).join(", ")}`
                : `Aviso: ${unapprovedRequested.length} caminho(s) fora da revisão do Verdict incluído(s) por includeUnapproved — sem selo, nunca registrados como aprovados: ${unapprovedRequested.map(repoRelative).join(", ")}`,
            );
          } else {
            if (!approvedRequested.length) {
              return fail(
                `Maestro Git: nenhum dos caminhos pedidos está no selo do Verdict; nada foi executado (commit vazio evitado). Se o operador pediu incluir todos, repita com includeUnapproved:true — eles entram sem selo, nunca como aprovados. Fora do selo: ${unapprovedRequested.map(repoRelative).join(", ")}`,
                { op },
              );
            }
            commitPaths = approvedRequested;
            commitFullyApproved = true;
            preWarnings.push(
              partialMode
                ? `Aviso: só o subconjunto selado foi commitado; fora do selo parcial (autoria incerta/não confirmada) ficou de fora: ${unapprovedRequested.map(repoRelative).join(", ")}`
                : `Aviso: só os arquivos aprovados foram commitados; fora da revisão do Verdict ficou de fora: ${unapprovedRequested.map(repoRelative).join(", ")}`,
            );
          }
        }

        // Seal eligibility is decided at selection time (sealed subset only, or
        // every requested file approved); a later gain in the fresh map never
        // elevates an includeUnapproved commit into a sealed one.
        const sealEligibleAtConfirm = commitFullyApproved;
        if (needsVerdict && gate) {
          const fresh = queryVerdictGate(sessionId, repoRoot);
          // Independence lost at revalidation downgrades the record (same revision/paths
          // still commit, now unsealed); independence gained never promotes it back.
          if ((fresh.answers ?? (fresh.answer ? [fresh.answer] : [])).some(isSelfVerified) && !selfVerified) {
            selfVerified = true;
            if (op === "commit") {
              preWarnings.push("Aviso: a reconferência do Verdict veio com independent:false (aprovação não independente) — NÃO é aprovação independente integral; o commit será registrado como autorizado com ressalvas, sem selo.");
            }
          }
          if (fresh.kind === "technical-failure") {
            return fail(`Maestro Git: blocked before execution — ${fresh.label}. Nothing was executed.`, { op });
          }
          if (op === "commit" && fresh.kind === "blocked") {
            return fail(`Maestro Git: blocked before execution — ${fresh.label}. Nothing was executed.`, { op });
          }
          if (op === "commit" && gate.kind === "partial-paths" && !(fresh.revisions ?? []).length) {
            return fail("Maestro Git: a revisão do Verdict veio vazia na reconferência do selo parcial; nada foi executado. Peça novamente.", { op });
          }
          if (
            op === "commit" &&
            (gate.kind === "verified" || gate.kind === "partial" || gate.kind === "partial-paths") &&
            !(fresh.kind === "verified" || fresh.kind === "partial" || fresh.kind === "partial-paths")
          ) {
            return fail(
              `Maestro Git: the Verdict approval changed before execution (${fresh.label}); nothing was executed. Ask again.`,
              { op },
            );
          }
          if (op === "commit" && gate.revisions?.length && (fresh.revisions ?? []).join("|") !== gate.revisions.join("|")) {
            return fail(
              `Maestro Git: a revisão do Verdict mudou antes da execução (revision ${gate.revisions.join("|")} → ${(fresh.revisions ?? []).join("|") || "<none>"}); nada foi executado. Peça novamente.`,
              { op },
            );
          }
          if (approvedMap) {
            const freshMap = approvedFoldMap(fresh.answers ?? []);
            if (!freshMap) {
              return fail("Maestro Git: the approved file list could no longer be checked before execution; nothing was executed. Ask again.", { op });
            }
            const lost = approvedRequested.filter((entry) => !freshMap.has(requestedFold(entry)));
            if (lost.length) {
              return fail(
                `Maestro Git: a aprovação do Verdict mudou antes da execução: ${lost.map(repoRelative).join(", ")} deixou de ser aprovado; nada foi executado. Peça novamente.`,
                { op },
              );
            }
            // Any change to the approved set itself (gain or loss) rejects: the
            // selection was made against the initial set, never against a new one.
            const sameApprovedSet =
              freshMap.size === approvedMap.size && [...approvedMap.keys()].every((fold) => freshMap.has(fold));
            if (!sameApprovedSet) {
              return fail("Maestro Git: o conjunto de arquivos aprovados do Verdict mudou antes da execução; nada foi executado. Peça novamente.", { op });
            }
            commitFullyApproved = sealEligibleAtConfirm && commitPaths.every((entry) => freshMap.has(requestedFold(entry)));
          }
          if (op === "commit") {
            const progressAgain = await inProgressLabel();
            if (progressAgain) {
              return fail(`Maestro Git: repositório com ${progressAgain} — conclua esse estado antes de commitar com maestro_git; nada foi executado.`, { op });
            }
          }
        }

        if ((op === "push" || op === "pr") && publishPlan) {
          const branchAgain = await branchNow();
          const headAgainRun = await runOp("git", ["--no-pager", "--literal-pathspecs", "rev-parse", "--verify", "-q", "HEAD"]);
          const headAgain = headAgainRun.code === 0 ? headAgainRun.stdout.trim().toLowerCase() : "";
          if (branchAgain !== branchName || !HASH_RE.test(headAgain)) {
            return fail(`Maestro Git: a branch/HEAD mudou antes da execução (${branchName} → ${branchAgain || "<none>"}); nada foi executado. Peça novamente.`, { op });
          }
          const resolvedAgain =
            op === "push"
              ? await resolvePushPlan(remoteName, branchName, headAgain)
              : await resolvePrPlan(branchName, publishBase, headAgain);
          if ("error" in resolvedAgain) {
            return fail(`Maestro Git: blocked before execution — ${resolvedAgain.error}. Nothing was executed.`, { op });
          }
          if (resolvedAgain.plan.fingerprint !== publishPlan.fingerprint) {
            return fail("Maestro Git: o intervalo/destino mudou antes da execução (HEAD, branch, destino ou base); nada foi executado. Peça novamente.", { op });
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
            // Staging split: paths already in the temp index (tracked in HEAD, or
            // carried staged entries) go through `add -u`, which updates tracked
            // content/deletions even under ignored directories (e.g. a tracked DLL
            // in bin/) where plain `add -A -- <path>` refuses as ignored. Paths not
            // in the temp index are new: a git-ignored new path is refused outright,
            // never forced in.
            const tempListed = await runTemp(["--no-pager", "--literal-pathspecs", "ls-files", "-z", "--", ...commitPaths]);
            if (tempListed.code !== 0) return done(op, tempListed, "Maestro Git: staging the given paths failed; nothing was committed:");
            const inTempFolds = new Set(tempListed.stdout.split("\0").filter(Boolean).map(requestedFold));
            const trackedPaths = commitPaths.filter((entry) => inTempFolds.has(requestedFold(entry)));
            const newPaths = commitPaths.filter((entry) => !inTempFolds.has(requestedFold(entry)));
            if (newPaths.length) {
              // Stdin entries are literal pathnames; --literal-pathspecs would be
              // misread as pathspec magic by check-ignore's stdin mode.
              const checkIgnored = await runTemp(
                ["--no-pager", "check-ignore", "-z", "--stdin"],
                `${newPaths.join("\0")}\0`,
              );
              if (checkIgnored.code !== 0 && checkIgnored.code !== 1) {
                return done(op, checkIgnored, "Maestro Git: staging the given paths failed; nothing was committed:");
              }
              const ignoredNew = checkIgnored.stdout.split("\0").filter(Boolean);
              if (ignoredNew.length) {
                return fail(
                  `Maestro Git: caminho(s) novo(s) ignorado(s) pelo Git não entra(m) no commit sem forçar: ${repoRelative(ignoredNew[0])}${ignoredNew.length > 1 ? ` (+${ignoredNew.length - 1})` : ""}; nada foi executado.`,
                  { op },
                );
              }
            }
            if (trackedPaths.length) {
              const updated = await runTemp(["--no-pager", "--literal-pathspecs", "add", "-u", "--", ...trackedPaths]);
              if (updated.code !== 0) return done(op, updated, "Maestro Git: staging the given paths failed; nothing was committed:");
            }
            if (newPaths.length) {
              const added = await runTemp(["--no-pager", "--literal-pathspecs", "add", "-A", "--", ...newPaths]);
              if (added.code !== 0) return done(op, added, "Maestro Git: staging the given paths failed; nothing was committed:");
            }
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
                `Maestro Git: o commit alteraria caminhos fora da lista selecionada: ${extras.join(", ")}; nada foi executado. Peça de novo incluindo esses caminhos.`,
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
            if (hookExtras.length) warnings.push(`Aviso: um hook acrescentou ao commit caminhos fora da lista selecionada: ${hookExtras.join(", ")} — este commit não foi registrado como aprovado.`);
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
            if (!postFailure && treeMatchesPlanned && !hookExtras.length && newHead) {
              const recordKind: CommitRecordKind = selfVerified
                ? "authorized-reservations"
                : commitFullyApproved
                  ? gate?.kind === "partial-paths" || approvedRequested.length < rawPaths.length
                    ? "approved-subset"
                    : "approved-full"
                  : "authorized-reservations";
              const recorded = recordCommit(repoRoot, newHead, recordKind);
              if (!recorded.recorded) {
                warnings.push(
                  recorded.corrupt
                    ? "Aviso: o registro local de aprovação está corrompido/ilegível — este commit não foi registrado e aparece como externo sem selo."
                    : "Aviso: este commit não foi registrado no registro local de aprovação — ele aparece como externo sem selo.",
                );
              }
            }
            return done(op, result, ["Committed exactly the given paths:", ...preWarnings, ...warnings].join("\n"));
          } finally {
            cleanupTemp();
          }
        }
        if (op === "push") {
          const confirmedHash = publishPlan?.headHash ?? "";
          if (!HASH_RE.test(confirmedHash)) {
            return fail("Maestro Git: o plano resolvido não fixou o hash a publicar; nada foi executado. Peça novamente.", { op });
          }
          const result = await runOp("git", ["--no-pager", "--literal-pathspecs", "push", "-u", "--no-tags", "--no-follow-tags", "--no-recurse-submodules", remoteName, `${confirmedHash}:refs/heads/${branchName}`]);
          let trackingNote = "";
          if (result.code === 0) {
            // `-u` does not learn the upstream from a hash refspec; restore the usual
            // tracking now that exactly the confirmed hash is published.
            const tracking = await runOp("git", ["--no-pager", "--literal-pathspecs", "branch", `--set-upstream-to=${remoteName}/${branchName}`, branchName]);
            if (tracking.code !== 0) trackingNote = `\nAviso: o tracking da branch não foi fixado (${scrubDest(limitOutput(tracking.combined), [])}); fixe com: git branch --set-upstream-to=${remoteName}/${branchName} ${branchName}`;
          }
          return done(op, result, [`Pushed ${branchName} to ${remoteName}:`, ...pendingCommits, ...preWarnings, trackingNote].filter(Boolean).join("\n"));
        }
        if (!publishPlan?.slug) {
          return fail("Maestro Git: o destino GitHub do PR não foi fixado (sem --repo validado); nada foi executado. Peça novamente.", { op });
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
          "--head",
          branchName,
          "--repo",
          publishPlan.slug,
        ]);
        return done(op, result, ["Pull request created:", ...pendingCommits, ...preWarnings].join("\n"));
      } catch (error) {
        pi.logger.warn("[maestro] git execution failed", error);
        return fail(`Maestro Git: execution failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });
}
