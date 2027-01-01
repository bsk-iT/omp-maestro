<p align="center">
  <a href="https://github.com/bsk-iT"><img src="docs/brand/logo.svg" alt="BSK" width="130"></a>
</p>

<h1 align="center">omp-maestro</h1>

<p align="center"><strong>OMP's main agent coordinates; subagents do the coding.</strong></p>

<p align="center"><a href="README.md">Português</a> · <strong>English</strong></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3b82f6?labelColor=24292f" alt="MIT license"></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white&labelColor=24292f" alt="TypeScript"></a>
  <a href="#tests"><img src="https://img.shields.io/badge/tests-Bun-f9f1e1?logo=bun&logoColor=white&labelColor=24292f" alt="Tests with Bun"></a>
  <a href="https://github.com/can1357/oh-my-pi"><img src="https://img.shields.io/badge/OMP-extension-ef4444?labelColor=24292f" alt="OMP extension"></a>
  <a href="#installation"><img src="https://img.shields.io/badge/Windows-PowerShell-0078d4?labelColor=24292f" alt="Windows PowerShell installer"></a>
  <a href="https://github.com/bsk-iT/omp-maestro"><img src="https://img.shields.io/badge/code-GitHub-8b5cf6?logo=github&labelColor=24292f" alt="Code on GitHub"></a>
</p>

<p align="center">Built by <a href="https://github.com/bsk-iT">bsk-iT</a> · Extension for <a href="https://github.com/can1357/oh-my-pi">Oh My Pi (OMP)</a> · Works with <a href="https://github.com/bsk-iT/omp-verdict">omp-verdict</a></p>

---

Telling a model to "just coordinate" does not stop it from editing everything itself. Maestro does: while it is on, the main agent plans, delegates and checks, and the coding tools belong to the subagents.

- **Actual blocking:** the policy denies by default, and every refusal tells the model what to do instead.
- **Automatic Git when you ask:** branch, commit, push and PR go through a dedicated tool and run with no new prompt (headless included) — nothing starts without your request, and the Verdict gates, the revalidation right before executing and the warnings in the result still hold.
- **Light:** one TypeScript extension, no server, no dependencies. When off, it adds nothing to the context and blocks nothing.

The extension's questions to the user are in Portuguese.

## Features

| Part | Contents |
|---|---|
| Coordination | the main agent delegates with `task`, follows up, asks questions and keeps Obsidian notes; shell, code editing and code reading are blocked for it. Exception: if the `verifier` fails because of a provider error and Verdict allows the main agent to review, it may read code and run tests, but not edit |
| Delegation routing | strict header at the start of a `task` item (`Project root:` plus a `bulk-read`/`code-write` marker). Maestro sets only `agent` (`scout`/`sonic`), never `model` |
| `maestro_git` | `status`, `diff`, `log`, `branch`, `commit`, `push` and `pr`, with no shell, no `force` and no direct push to `main` or `master` |
| Commit check | with a Verdict approval, compares the requested files with the approved ones; if any falls outside, only the approved ones commit by default and the rest is reported in the result — including the rest requires explicitly asking for it (`includeUnapproved:true`), and those enter unsealed, never as approved. When Verdict stays `unverified` over uncertain authorship, a partial seal approves only the attributed subset, under the same rule. If Verdict answers `verified` with `independent:false` (reviewer or not, e.g. self-review after a provider failure), the result shows the caveat and the durable record grants no full seal |
| Push/PR notice | computes the real commit interval for the destination (fresh remote refs, never stale local tracking) and classifies each commit from the durable local record: fully approved, approved subset, authorized with reservations (no seal) or external with no record. The destination is validated and pinned (single fetch=push URL, never displayed) and PR uses a fixed `gh --repo`. Pending local changes outside the interval neither enter nor block; a current Verdict technical FAIL blocks commit, push and PR |
| Subagent barrier | blocks, in their shell, the common Git commands that write, publish or discard work; reading, `git add`, tests and builds stay available |
| Project discovery | you only name the folder (e.g. "continue OpenRO") and Maestro finds the exact root under the known `Projetos` folders or in the optional local catalog. Each delegation opens with `Project root: <absolute path>`; an ambiguous name is never guessed or asked about |
| Multi-project fleet | one request across several projects becomes a plan of 2 to 10 targets (`maestro_fleet`), delegated one per root. Follow it with `/maestro fleet` and stop it with `/maestro stop`, deleting nothing; with Verdict armed, one project at a time |

## Local catalog (optional)

Outside the `Projetos` folders, declare projects in the session's `.omp/projects.json` (Maestro never creates that file):

```json
{"projects":[{"name":"OpenRO","root":"E:/Projetos/OpenRO","aliases":["ro-local"]}]}
```

An entry may declare `generatedCopies` — tracked files a build regenerates and copies (e.g. DLLs): `{"path":"RebuildClient/Assets/Data/GameConfig.dll","source":"RoRebuildServer/GameConfig/bin/Release/netstandard2.0/GameConfig.dll"}` (relative paths with `/`, no spaces, globs or escapes; invalid entries lose only the copies and show up in doctor). With that, the injected block tells the coordinator to restore only accidental post-build copies, before no-mistakes, with the whole literal command `git -C <root> checkout -- <paths>` — allowed for the main agent and subagents only when the copy is byte-identical to the ignored build output under the same root (or already clean), with nothing staged/conflicted, no skip-worktree or symlinks, and no redirecting environment (`GIT_DIR` and kin, `GIT_CONFIG_*`, `BASH_ENV`, etc.). Intentional output and active execution are never replaced through this path.

## How it works

1. `/maestro once` turns the mode on.
2. The main agent splits the request and delegates investigation, code and tests to `task` subagents, opening each executor task with the round's `Project root: <absolute directory>` line (one root per round).
3. With [omp-verdict](https://github.com/bsk-iT/omp-verdict) active, the `verifier` reviews the result.
4. When you ask, the main agent publishes commit, push and PR through `maestro_git` with no new prompt — warnings land in the result. With no-mistakes, `axi run --yes --intent ...` / `axi respond --yes` only runs when the pipeline was requested, no authentic technical FAIL stands, and custody allows it; whoever publishes through the pipeline does not publish again through `maestro_git`.

Verdict is optional. Without it, Maestro coordinates as usual and tells you there is no independent approval.

## Installation

Requirements: [OMP](https://github.com/can1357/oh-my-pi), Git and Windows PowerShell. Opening a PR also needs the [GitHub CLI](https://cli.github.com).

```powershell
git clone https://github.com/bsk-iT/omp-maestro.git
powershell -ExecutionPolicy Bypass -File .\omp-maestro\deploy.ps1
```

The installer copies the extension to `~/.omp/agent/extensions/`, backing up the file it replaces, and leaves `config.yml` alone. Use `-DryRun` to see what it would do. Restart OMP to load the extension.

## Usage

| Command | Action |
|---|---|
| `/maestro once` | **Recommended.** Covers one work cycle, fixes included, then disarms |
| `/maestro on` | Stays on for the session |
| `/maestro off` | Turns it off and returns to regular OMP |
| `/maestro status` | Shows mode, delegations, running jobs and Verdict's state |
| `/maestro doctor` | Read-only diagnostics in any mode: catalog, discovery, tools and Verdict — changing nothing |
| `/maestro fleet` | Multi-project fleet status: per target, root, linked agents, state and that root's Verdict |
| `/maestro stop` | Stops the fleet's agents right away, no confirmation (all of them, or one project's) — deleting and undoing nothing |

To publish through `maestro_git`, use `/maestro on`: the tool only works while Maestro is on, and `once` may disarm before the commit.

## Limits

- **Not a sandbox.** Scripts, hooks, MCP tools and commands assembled at run time can get past the subagents' Git barrier.
- **The approval record is local and minimal.** Commits approved through `maestro_git` are kept in an append-only file under `~/.omp/maestro/approved-commits/` (outside the repo; only the hashed root, the full commit hash and the classification — no messages, paths or reasons). A missing or corrupt file grants no seal: commits show up as external. The `MAESTRO_REGISTRY_DIR` variable overrides that directory.
- **Repository hooks run** on the commits and pushes you authorize, as in regular Git.
- **Name discovery is narrow:** known `Projetos` folders only, exact names, no disk sweep. Beyond them, only the local catalog resolves; with no candidate, the main agent continues with destination-independent work.

The [technical reference](docs/REFERENCIA.md), in Portuguese, has the full list of what is allowed, how the commit works and every known limit.

## Tests

```sh
bun test
```

The composition test uses an `omp-verdict` clone next to this repository and is skipped if there is none.

## License

[MIT](LICENSE).
