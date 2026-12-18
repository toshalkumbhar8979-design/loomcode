```
 ██╗      ██████╗  ██████╗ ███╗   ███╗      ██████╗ ██████╗ ██████╗ ███████╗
 ██║     ██╔═══██╗██╔═══██╗████╗ ████║     ██╔════╝██╔═══██╗██╔══██╗██╔════╝
 ██║     ██║   ██║██║   ██║██╔████╔██║     ██║     ██║   ██║██║  ██║█████╗
 ██║     ██║   ██║██║   ██║██║╚██╔╝██║     ██║     ██║   ██║██║  ██║██╔══╝
 ███████╗╚██████╔╝╚██████╔╝██║ ╚═╝ ██║     ╚██████╗██████╔╝██████╔╝███████╗
 ╚══════╝ ╚═════╝  ╚═════╝ ╚═╝     ╚═╝      ╚═════╝╚═════╝ ╚═════╝ ╚══════╝
```

[![npm version](https://img.shields.io/npm/v/loom-agent?style=flat&color=blue)](https://www.npmjs.com/package/loom-agent)
[![License: MIT](https://img.shields.io/npm/l/loom-agent?style=flat&color=green)](LICENSE)
[![Platform: Win/Mac/Linux](https://img.shields.io/badge/platform-Win--Mac--Linux-orange)](#)
[![Website: loomcluster.in](https://img.shields.io/badge/website-loomcluster.in-success)](https://loomcluster.in/)

![Loom Code splash](docs/screenshot.png)

An AI-powered coding agent for the terminal with multi-provider support and a full terminal UI.

## Features

- Full OpenTUI interface with slash commands, autocomplete, and ESC-to-interrupt
- Build / Plan / Chat modes 
- Per-model reasoning effort: the model picker offers supported levels after selection and `/effort` changes them later; `ultra` enables proactive multi-agent delegation in Build mode
- OpenCode-style agents — primary agents (`build`/`plan`/`chat`) plus delegating subagents (`explore`, `scout`, `general`) invoked automatically via the `task` tool or manually via `@agent` mentions
- LOOM.md / AGENTS.md project memory (cwd + parent directories) 
- Multi-provider: Anthropic, OpenAI, NVIDIA, Google Gemini, OpenRouter, Local (Ollama), and custom OpenAI-compatible servers (LM Studio, vLLM, Atomic Chat, …) — with automatic retries (Retry-After aware), rate-limit waits, quota-driven model switching, and compact-and-retry on context overflow
- Built-in tools: read, write, edit (multi-edit), bash (timeouts + interrupt), grep/glob (ripgrep-accelerated), repo_map (ranked file/symbol map), tool_search (loads deferred schemas), webfetch, todowrite, todoread, tasks — results capped at 100k chars
- Adaptive tool schemas: optional built-ins and MCP tools load on demand through `tool_search`, keeping requests lean when servers expose many tools
- Opt-in formatter + LSP verification: `formatter: true` formats writes/edits; `lsp: true` appends fresh diagnostics to the same tool result so the agent fixes type/lint errors in the same turn
- LSP commands and tools: `/lsp` status/check/rename/references/code actions with multi-file workspace edits, dry runs, and overlapped-edit protection
- Unified checkpoints: `/checkpoint`, `/checkpoints`, and `/rewind` restore both the working tree and conversation state together
- GitHub workflows: `/github issue <n>`, `/github pr <n>`, and `/github ci [run]` drive issue-to-PR, PR review, and failed-CI repair through the authenticated `gh` CLI
- Offline semantic code search: `/index` and the `semantic_search` tool use a cached, incremental TF-IDF index at `.loom/semantic-index.json` (no embeddings or network)
- Permission profiles (`read-only`, `balanced`, `strict`, `full`) plus a redacted, rotating audit log at `.loom/audit.jsonl` with `/audit` tail/on/off/clear/export
- Plugin system: project/global plugins under `.loom/plugins` and `~/.loom/plugins` can add tools (`plugin__<id>__<tool>`), hooks, and MCP servers
- Multi-agent orchestration: review/fix loops and parallel specialist reviews via the `orchestrate` tool
- Browser UI: `loom web` serves the shared-session web app; `loom attach <url>` connects a line-mode terminal to the same server
- Agentic tool loop (multiple tool calls per turn)
- MCP (Model Context Protocol) server integration — MCP tools are permission-gated (`mcp` rule, default ask)
- Drag-to-copy selections; paste text, clipboard images, and file paths (attachments are sent to vision-capable models)
- Session memory, /undo, /redo, /compact, /reset, /fork
- Automatic npm/GitHub update check with a live in-TUI upgrade prompt, install output, and one-key restart (background, non-blocking)
- Background structured compaction: summaries warm at 60% context and apply at the next safe boundary, preserving goal, state, files, decisions, tests, errors, and next steps
- One-shot print mode: `loom -p "query"`
- Editor integration via the Agent Client Protocol (ACP): `loom acp` (JSON-RPC over stdio) so Zed, JetBrains, and Neovim plugins can drive Loom as their coding agent
- OpenCode-style agent harness: main orchestrator agent delegates to specialist subagents (`research`, `coder`, `reviewer`, `tester`, `web`, `explore`, `scout`) via the `task` tool, while the manual-only `security` subagent runs only from `/security` or `@security` — and a drive-to-completion loop keeps working while todos are still open
- Headless browser tool (`browser`) — navigate, click, fill, read the DOM, and screenshot real pages from the `web` agent
- Usage & billing tracking per session + lifetime
- Hooks: `userPromptSubmit` (block or inject context before a prompt runs) and `subagentStop` in `.loom/hooks.json`

## Prerequisites

- **[bun](https://bun.sh) >= 1.0** (required for the full TUI). Without bun, only the line-mode REPL runs.
- **Node.js >= 18** (for non-TUI mode and package scripts)
- **An API key** from at least one provider, or a local/custom server:

| Provider | Sign-up | Key type |
|----------|---------|----------|
| Anthropic | [console.anthropic.com](https://console.anthropic.com) | Claude API key |
| OpenAI | [platform.openai.com](https://platform.openai.com) | API key |
| NVIDIA | [build.nvidia.com](https://build.nvidia.com) | NIM API key (free tier available) |
| Google | [aistudio.google.com](https://aistudio.google.com) | Gemini API key (free tier available) |
| OpenRouter | [openrouter.ai](https://openrouter.ai) | OpenRouter API key |
| Local / custom | Ollama, LM Studio, vLLM, Atomic Chat, … | No key needed by default (optional) |

Install from npm (global — installs the `loom` command):
```bash
npm install -g loom-agent
```

Or run from source:
```bash
npm install -g .
# or
npm link
```

### Install notes (npm warnings)

All of the following are **benign** — Loom runs on its own bundled Bun runtime;
npm only checks install-time metadata against the Node you ran npm with.

- **`EBADENGINE … @opentui/core … node >=26.4.0`** — the TUI framework's
  engines field expects a very new Node; Loom executes it under the pinned
  Bun binary shipped as an optional dependency. Not enforced (npm
  `engine-strict` is off by default).
- **`deprecated glob@9.3.5`** — a transitive copy inside `@opentui/solid`'s
  babel toolchain. npm ignores a *dependency's* `overrides` field, so Loom's
  own override only applies when developing inside this repository. Cosmetic.
- **`allow-scripts … loom-agent / esbuild`** (npm ≥ 11) — install scripts
  are blocked until approved. Nothing breaks: the `loom` shim re-spawns the
  bundled Bun itself, and esbuild's binary ships inside its platform package.
  To also run the shim-rewrite optimization and silence the notice once:
  `npm approve-scripts loom-agent esbuild`.
- **`EPERM` unlinking `opentui.dll` during an upgrade** — a running
  `loom`/`loom-tui` holds the DLL. Close it, then reinstall; leftover
  `.loom-agent-*` temp folders are removed by the next successful
  postinstall (or delete them manually).

## Setup

1. **Install bun** (for the full TUI):
   ```bash
   # macOS / Linux
   curl -fsSL https://bun.sh/install | bash

   # Windows
   powershell -c "irm bun.sh/install.ps1 | iex"
   ```

2. **Configure API keys** — pick one method:
   ```bash
   # a) Environment variables (.env)
   cp .env.example .env
   # Edit .env with your key:
   # ANTHROPIC_API_KEY=sk-ant-...
   # NVIDIA_API_KEY=nvapi-...
   # OPENAI_API_KEY=sk-...

   # b) Interactive setup in the TUI
   loom
   > /connect nvidia

   # c) Encrypted vault + provider sign-in
   loom auth login anthropic
   loom auth list
   ```

3. **Initialize project memory** (optional):
   ```bash
   loom
   > /init
   ```
   Creates `LOOM.md` with a project-specific template.

## Usage

```bash
loom                              # interactive TUI session
loom "explain this project"       # start with initial prompt
loom -c                           # continue the newest session in this project
loom -s <session-id>              # resume a saved session (works from any cwd)
loom -p "list files in src/"      # one-shot, print result, exit
cat logs.txt | loom -p "explain"  # analyze piped content
loom --version
loom --help
loom --basic                      # skip TUI, use line-mode REPL
loom acp                          # ACP subprocess mode for editor integrations
loom web [--port 4096] [--no-open] # browser UI (shared sessions, SSE streaming)
loom attach <url>                 # line-mode terminal attached to `loom web`
loom auth login [provider]        # sign in with an API key or provider OAuth
loom auth list                    # list saved credentials (secrets redacted)
loom auth status                  # credential + token expiry status
loom auth logout <provider>       # remove one credential
loom auth logout --all            # wipe the vault
```

Paste clipboard images or copied files with `Ctrl+V` (or `Alt+V` if your
terminal captures `Ctrl+V`). Pasting works while the permission prompt is open.
Images appear inline as `[ image 1 ]`, `[ image 2 ]` tokens and files as
`[ file 1: name ]`; tokens are highlighted, move as one unit, and backspace
deletes the whole token. Text files up to 256 KB are inlined and larger/binary
files are attached by path. `Esc` clears pending attachments.

## Skills

Loom uses model-driven skills, the same pattern as OpenCode: the prompt lists
each enabled skill's ID, name, and description, and the model loads an exact
skill only when it clearly applies to the current task.

- Skills are discovered recursively under `~/.loom/skills`,
  `~/.agents/skills`, and `.loom/skills`. A skill is a directory with a
  `SKILL.md`; a root-level `.md` file in a skill source is also accepted.
- The read-only `skill` tool loads one exact ID, adds the Markdown body without
  frontmatter, and returns the skill's base directory plus up to ten supporting
  file paths. Supporting files are read only when the skill says to.
- No keyword matcher auto-loads skills. Toggle skills on/off from `/skills`, or
  add IDs to `skillDisabled` in `config.json`.
- Skills with `disable-model-invocation: true` stay available for explicit
  loading but are hidden from the model's list.
- Browse more skills at [skills.sh](https://skills.sh).

## Custom OpenAI-compatible providers

Use `/connect`, choose **`+ OpenAI-compatible...`**, then enter a display name,
base URL, and the exact model ID your server reports. Loom saves it under
`customProviders`, registers it immediately, and switches the live session to
that model — no restart and no code changes.

```
Name:      Atomic Chat
Base URL:  http://127.0.0.1:1337/v1
Model ID:  AtomicChat/Qwen4-35B-A3B-Uncensored-AD-IQ2_XS
```

- A bare origin such as `http://127.0.0.1:1337` becomes
  `http://127.0.0.1:1337/v1`; URLs with a path are kept as entered.
- Custom providers are keyless by default. If your server requires a key, set
  it with `/key` or `<ID>_API_KEY` (for example `ATOMIC_CHAT_API_KEY`).
- Add more model IDs from `/models` → **Custom model ID**, and change the
  endpoint with `/baseurl`. Model IDs are sent to the server verbatim.
- A custom entry can override a models.dev provider with the same ID, but it
  can never shadow a built-in provider. Custom endpoints are excluded from
  automatic budget routing so a local server is never selected silently.

Equivalent config:

```json
"customProviders": {
  "atomic-chat": {
    "name": "Atomic Chat",
    "baseUrl": "http://127.0.0.1:1337/v1",
    "models": ["AtomicChat/Qwen4-35B-A3B-Uncensored-AD-IQ2_XS"]
  }
}
```

## Provider accounts (`loom auth`)

`loom auth` stores credentials in an encrypted vault at `~/.loom/auth.json`
(AES-256-GCM). The vault key lives in `~/.loom/auth.key`; on Windows it is
protected with DPAPI for the current user, and scrypt is used when
`LOOM_AUTH_KEY` is set. Saved keys are never written to `config.json` and
`loom auth list` redacts secrets.

- **API key accounts** work for every provider: `loom auth login openai`.
  Run `loom auth login` for the interactive provider menu; `-p/--provider` and
  `-m/--method` skip the pickers for scripts.
- **OAuth accounts** are available where supported: OpenRouter, Anthropic
  Claude, ChatGPT/Codex, Google Gemini, and GitHub Copilot (device flow).
  `loom auth login openai` offers ChatGPT or an API key; `anthropic` offers a
  browser sign-in or an API key. Google browser sign-in asks for a Desktop-app
  OAuth client once and stores it in the encrypted vault, or reads
  `LOOM_GOOGLE_OAUTH_CLIENT_ID` and `LOOM_GOOGLE_OAUTH_CLIENT_SECRET`; the API key
  method remains available.
- OAuth access tokens refresh automatically before a request. A failed refresh
  asks you to run `loom auth login <provider>` again.
- `LOOM_AUTH_KEY` protects the vault with a passphrase (scrypt) instead of the
  local key file. `LOOM_AUTH_NO_DPAPI=1` disables the Windows DPAPI wrapper;
  it does not disable encryption.

Environment keys still work, but saved config/vault credentials take
precedence. See `.env.example` for names.

## Editor integration (ACP)

Loom implements the [Agent Client Protocol (ACP)](https://agentclientprotocol.com)
as `loom acp` — a JSON-RPC-over-stdio subprocess server that any ACP-compatible
editor can launch, the same mechanism opencode uses with Zed. Zed, JetBrains,
and Neovim (Avante.nvim / CodeCompanion.nvim) all support ACP agents; you only
configure the agent command `loom acp`, then chat from the editor while Loom
runs real tools in your repo.

Zed (add to `~/.config/zed/settings.json`, then Command Palette → `agent: new thread`):

```json
{
  "agent_servers": {
    "Loom Code": { "type": "custom", "command": "loom", "args": ["acp"], "env": {} }
  }
}
```

Full transport spec, JetBrains/Neovim configs, the protocol walkthrough, and a
self-test client (`node scripts/acp-smoke.js`) live in **[docs/acp.md](docs/acp.md)**.

## Web UI (`loom web`)

`loom web` starts a local browser interface that drives the same core session
loop as the TUI and ACP, so providers, tools, MCP servers, and saved sessions
are shared. The self-contained UI offers a responsive thread rail with search,
streaming Markdown/tool/reasoning output, Build/Plan/Chat modes, and
light/dark themes. It supports live Server-Sent Events streaming, session
browsing and resume, MCP server status, optional password auth via
`LOOM_SERVER_PASSWORD`, mDNS, CORS, and `--hostname`/`--port`/`--no-open`
flags. `loom attach <url>` connects a line-mode terminal to a running web
server and shares its sessions. See **[docs/web.md](docs/web.md)** for security
notes, configuration, CLI flags, and the HTTP API.

## Slash Commands (57 total)

Typing `/` shows a curated shortlist of the ten most-used commands; keep typing
to search the full list (for example `/san` finds `/sandbox`).

| Command | Args | Description |
|---------|------|-------------|
| `/help` | — | Show help |
| `/agents` | — | List agents |
| `/review` | `[commit\|branch\|pr]` | Review changes with the reviewer subagent |
| `/security` | `[path\|commit\|deps]` | Audit for vulnerabilities with the security subagent |
| `/update` | - | Check for a newer version |
| `/build` | — | Build mode — full tools |
| `/plan` | — | Plan mode — read only |
| `/chat` | — | Chat mode — no tools |
| `/connect` | `[provider]` | Connect a provider, including a custom OpenAI-compatible server |
| `/key` | — | Edit API key |
| `/baseurl` | `[provider] [url]` | Set provider base URL |
| `/models` | — | Model picker |
| `/providers` | — | List providers |
| `/status` | — | Connection status |
| `/doctor` | — | Runtime, config, credential and project diagnostics |
| `/usage` | — | Token usage & billing |
| `/budget` | `free\|cheap\|best\|auto` | Budget level |
| `/new` | — | New session |
| `/clear` | — | Clear the chat |
| `/restore` | — | Restore files from a restore point |
| `/checkpoint` | `[label]` | Save files + conversation state |
| `/checkpoints` | — | List saved checkpoints |
| `/rewind` | `[number\|id\|last]` | Rewind files + conversation to a checkpoint |
| `/settings` | — | Settings — details, thinking, vim |
| `/sessions` | — | Browse saved sessions (this project) |
| `/fork` | — | Fork the current session |
| `/attach` | `<path>` | Attach a file by path |
| `/resume` | — | Resume the latest session in this project |
| `/continue` | — | Alias for `/resume` |
| `/theme` | — | Switch UI theme |
| `/graph` | — | Memory graph |
| `/skills` | `install\|remove` | Browse/toggle skills (model loads via `skill`); see skills.sh |
| `/mcp` | `add\|remove\|toggle` | Manage MCP servers |
| `/connectors` | `add\|remove\|toggle` | Manage connectors — presets (supabase, railway, vercel, …) or one-liners; also `loom add connector` |
| `/permissions` | `profile <name>\|auto\|reset` | Permission profile + rules |
| `/exit` | — | Quit Loom Code |
| `/subagents` | — | Subagent runs |
| `/context` | — | Context window usage (live estimate) |
| `/think` | `off\|low\|medium\|high` | Thinking budget |
| `/effort` | `[level]` | Reasoning effort picker or set level |
| `/approve` | — | Approve plan → Build |
| `/tasks` | — | Background tasks |
| `/share` | — | Export chat as HTML |
| `/worktree` | `<name>` | New git worktree |
| `/sandbox` | `setup\|status\|on\|off\|rm` | Docker sandbox (opt-in `sandbox` tool; host untouched) |
| `/style` | `[preset\|text]` | Output style preset |
| `/vim` | — | Toggle vim editing |
| `/remember` | `<fact>` | Save a fact to LOOM.md |
| `/compact` | — | Summarize older messages to free context |
| `/undo` | — | Undo the last exchange |
| `/redo` | — | Redo the last undone exchange |
| `/undo-files` | — | Rewind working tree to last undo point |
| `/export` | — | Export chat as markdown |
| `/github` | `issue <n>\|pr <n>\|ci [run]` | GitHub issue-to-PR, PR review, and CI repair workflows |
| `/index` | `[query\|rebuild]` | Semantic code search or rebuild the local index |
| `/lsp` | `check\|rename\|refs\|actions` | LSP status, diagnostics, rename, references, code actions |
| `/audit` | `tail [n]\|on\|off\|clear\|export` | Inspect or manage the audit log |

Aliases still work when typed but are hidden from the picker to keep it
clean: `/model` → `/models`, `/thinking` + `/details` → `/settings`.

`/effort` opens the effort picker when run without arguments; `/effort <level>`
saves directly. Levels are clamped to what the active model supports (Claude
4.6+/5.x, GPT-5/6, and modern DeepSeek models have model-specific subsets;
unsupported models ignore it). `default` leaves the provider/model default
unspecified. `ultra` is client-side: it sends the provider's maximum effort and
adds proactive multi-agent delegation guidance (`spawn_agents`/`task`) in Build
mode only, never in Plan/Chat or subagent runs (child sessions and `@agent` turns).

`/rewind` restores a unified checkpoint (working tree plus conversation);
`/restore` restores file-only restore points captured automatically before
each prompt.

## Checkpoints, GitHub workflows, search, and plugins

### Unified checkpoints and rewind

The TUI captures a checkpoint before each turn pairing a file restore point
with the conversation transcript, todos, and display state. Use:

- `/checkpoint [label]` — save the current files and conversation state.
- `/checkpoints` — list saved checkpoints newest first.
- `/rewind [number|id|last]` — restore the working tree and conversation to a
  checkpoint (files are restored first; the transcript and todos follow).

Checkpoints are stored per project in `~/.loom/checkpoints.json` (capped at 20);
file snapshots live in `~/.loom/restore.json` (override with
`LOOM_CHECKPOINTS_FILE` / `LOOM_RESTORE_FILE`). `/restore` and `/undo-files`
remain available for file-only restore points.

### GitHub workflows (`/github`)

With the GitHub CLI (`gh`) authenticated, `/github` drives three workflows
against the current repository:

- `/github issue <number|url>` — fetches the issue, creates branch
  `loom/issue-<n>` (or a supplied branch), and prompts the coder agent to
  implement it and prepare a PR.
- `/github pr <number|url>` — fetches the PR diff and prompts the reviewer
  agent for a structured review.
- `/github ci [run-id]` — diagnoses the latest failed workflow run (or a
  specific run id) and prompts the coder agent to fix it.

### Semantic search and LSP

`/index <query>` searches the local offline semantic index and `/index rebuild`
rebuilds it (and `/index status` shows stats). The index is cached at
`.loom/semantic-index.json`, updated incrementally by mtime/size, and requires
no network or embedding model. The `semantic_search` tool exposes the same
engine to the agent.

`/lsp` manages opt-in Language Server Protocol servers (`on`, `off`, per-server
toggles), diagnostics (`check <file>`), multi-file `rename`, `refs`/`references`,
and `actions`/`code-actions` at 1-based `file line:col` positions. Renames
support `--dry-run`; edits are UTF-16/CRLF-safe and overlap-checked. The `lsp`
tool exposes the same operations to the agent when enabled.

### Plugins (`.loom/plugins` and `~/.loom/plugins`)

Each plugin is a directory with a `plugin.json` manifest (or a `package.json`
with a `loom` section, or just `index.js`). Project plugins under
`.loom/plugins` override global plugins with the same id. Entry modules export
`tools`, `hooks` (`preToolUse`, `postToolUse`, `stop`, `userPromptSubmit`,
`subagentStop`), and/or `mcpServers`. Plugin tools are namespaced as
`plugin__<pluginId>__<toolName>` and gated by the `plugin` permission key
(default ask); command hooks can block (`preToolUse`, `userPromptSubmit`) or
observe tool lifecycle events.

### Multi-agent orchestration

The `orchestrate` tool runs a bounded coder/reviewer fix loop (up to 5
iterations) or parallel specialist reviews (up to 4 reviewers), aggregates
severity-tagged findings, and enforces approval/usage limits. Reviewers return
structured `approved`/`summary`/`issues` JSON that is parsed and normalized.

## Keybindings

Every key is configurable from `~/.loom/tui.json` (`keybinds`, `leader`,
`leader_timeout`) — see [docs/keybinds.md](docs/keybinds.md) for the full
action list, syntax, and opencode-compatible aliases. The defaults:

| Key | Action |
|-----|--------|
| **ESC** | Interrupt current operation (aborts API requests) / close dialogs / clear the draft |
| **Ctrl+C** | Exit (copies a text selection first) |
| **Ctrl+P** | Open command palette |
| **Ctrl+X** | Leader key — the next key runs a leader binding |
| **Ctrl+X** then **b / p** | Build mode / Plan mode |
| **Ctrl+X** then **n / l / x / c** | New session / sessions list / export / compact |
| **Ctrl+X** then **m / a / j / h / e** | Model picker / agents / subagents / help / editor |
| **Ctrl+X** then **q** | Quit |
| **Tab** | Next suggestion, or cycle mode (Build → Plan → Chat) |
| **Ctrl+A** | Select the whole draft (readline-style) |
| **Shift+Enter** | Insert a newline in the draft |

## Agents

Loom Code agent architecture: the user talks to a
**primary agent** (picked by the active mode), and that primary can delegate
focused work to **subagents** — either **automatically**, by calling the `task`
tool when a subtask warrants it, or **manually**, when you prefix a message with
`@agent`.

### Primaries (matched to your mode)

| Agent | Mode | Tools | Role |
|-------|------|-------|------|
| `build` | Build | all tools (`*`) | Full development work — editing, shell, anything. |
| `plan`  | Plan  | read-only + `task` | Analyze and produce an ordered plan. Never edits files or runs shell commands; delegates heavy investigation to subagents. |
| `chat`  | Chat  | none              | Conversation only. |

### Subagents (delegated to via the `task` tool or `@agent` mentions)

| Agent | Tools | Role |
|-------|-------|------|
| `explore` | read-only, minus `task` | Fast read-only codebase exploration: search symbols, read files, list files. Never modifies anything and never delegates (no recursion). |
| `scout`   | `read`, `glob`, `grep`, `webfetch` | External research: fetch docs, check APIs and dependencies. Read-only. |
| `general` | all tools, minus `task` | General-purpose autonomous subagent for self-contained implementation tasks, bug fixes, and multi-step work. |
| `architect` | read-only, minus `task` | Maps system boundaries, risks, and a minimal implementation plan for broad changes. |
| `coder` / `tester` / `reviewer` | scoped tools, minus `task` | Implement, verify, and review focused work packages. |
| `security` | scoped tools, minus `task` | Manual-only adversarial audit via `/security` or `@security`; never auto-delegated. |

Every subagent cannot delegate further (subagents never get the `task` tool),
so delegation always terminates. Tools run on the normal user system by default;
the Docker sandbox is used only when the user or the agent explicitly selects
the `sandbox` tool / `sandbox: true`.

For parallel coding, set `worktree: true` on a `task` or `spawn_agents` item.
Each run gets its own `loom/wt-*` branch under `.loom/worktrees`, so edits cannot
collide with the main checkout or with other coders. The result lists changed
files and saves a binary-safe patch under `.loom/patches`; review it and apply
with `git apply --3way <patch>`. The worktree starts from `HEAD`, so uncommitted
changes in the main checkout are not included; commit or stash them first if the
coder needs them.

### Three ways to invoke a subagent

1. **Automatic — the main agent calls `task` itself.** When a turn would
   benefit from a focused subagent (e.g. a fast read-only sweep before editing),
   the primary calls the `task` tool with an agent id and a prompt. Progress
   streams into a dedicated panel in the chat:

   ```
   ┌ @explore  finished · done ─────────────┐
   │ │ grep · read                          │
   │ child findings…                        │
   └────────────────────────────────────────┘
   ```

2. **Manual — `@agent` mentions.** Prefix your message with `@agent` to force
   the whole turn onto that subagent:

   ```
   @explore find the bug
   @scout what's the latest Stripe API for refunds?
   ```

   The `@agent` prefix is stripped from the user bubble shown in chat, so only
   your query renders. Type `@` to open an autocomplete of available subagents.

3. **Built-in review — `/review [target]`.** Runs the `reviewer` subagent on
   uncommitted changes by default, or on a commit hash, branch, or PR:

   ```
   /review
   /review 12ab34c
   /review feature/auth
   /review https://github.com/org/repo/pull/42
   ```

   The reviewer reads the full changed files, not just the diff, and returns
   severity-ranked findings with file:line references.

4. **Built-in security audit - `/security [target]`.** Runs the `security`
   subagent on the whole repository by default, or on a path, diff/commit,
   manifest, or URL:

   ```
   /security
   /security src/tools
   /security HEAD~3
   /security package.json
   ```

   The auditor maps trust boundaries, traces untrusted input to dangerous
   sinks, runs dependency/scanner checks, and reports CONFIRMED vs UNCONFIRMED
   findings with file:line evidence, impact, and a concrete fix. This agent is
   manual-only: the orchestrator never delegates to it automatically, so audit
   runs start only from `/security` or an explicit `@security` mention.

### Listing, configuring, and extending agents

- **`/agents`** — prints the active registry (id, mode, tool set, model).
- **Custom subagents** — add to `~/.loom/config.json`:

  ```json
  {
    "agents": {
      "reviewer": {
        "mode": "subagent",
        "description": "Reads diffs and flags risky changes before commit.",
        "tools": ["read", "glob", "grep", "diff"],
        "prompt": "You are a cautious code reviewer. Read the diff and list risk points.",
        "model": "anthropic/claude-sonnet-4-20250514"
      },
      "explore": { "disable": true }
    }
  }
  ```

  Custom `mode: "subagent"` entries need a `description`; built-ins can be
  disabled with `"disable": true`. Tool patterns use last-match-wins semantics:
  `["*"]` (all), `["read","glob"]` (only those), `["*","!task"]` (all except
  delegation), `["mcp__*"]` (wildcards).

## Troubleshooting

### "bun not found — full TUI requires bun"
Install bun from [bun.sh](https://bun.sh). If bun is already installed but not found, add `~/.bun/bin` to your `PATH`.

### "API key is invalid or expired"
Run `/connect <provider>` in the TUI and paste a new key. For environment variables, check your `.env` file.

### "403 Forbidden: the API key is not authorized"
Your key doesn't have access to the selected model. Some providers (especially NVIDIA NIM and OpenRouter) require accepting model terms on their website first.

### "402 quota exceeded"
Your API billing tier or rate limit has been reached. Upgrade your plan or switch to a different provider.

### TUI is slow or flickering
Try launching with `--basic` to use the line-mode REPL instead, which is lighter.

## Project Structure

```
LoomCode/
├── bin/
│   ├── loom.js              # CLI entry point
│   ├── loomcode.js          # Alternative binary name
│   └── loom-tui.js          # TUI launcher
├── src/
│   ├── index.js             # Bootstraps CLI
│   ├── core/
│   │   ├── cli.js           # Interactive REPL + slash commands
│   │   ├── session.js       # Conversation + agent tool loop
│   │   ├── agents.js        # agent registry + subagent runner
│   │   ├── permissions.js   # Command permission checks + profiles
│   │   ├── audit-log.js     # Redacted, rotating audit log
│   │   ├── checkpoints.js   # Unified file + conversation checkpoints
│   │   ├── github-workflows.js # Issue-to-PR, PR review, CI repair
│   │   ├── lsp.js           # LSP client + diagnostics/refactor tools
│   │   ├── orchestration.js # Review/fix loops + parallel review
│   │   ├── plugins.js       # Plugin loader (tools/hooks/MCP)
│   │   ├── semantic-index.js # Offline TF-IDF semantic search
│   │   ├── platform.js      # OS/platform detection
│   │   ├── pty.js           # PTY-backed shell streaming
│   │   ├── session-store.js # Persisted sessions
│   │   ├── restore.js       # Snapshot/restore project file tree
│   │   ├── usage.js         # Token/cost tracking
│   │   └── plugin-cmd.js    # Subcommand backend
│   ├── providers/
│   │   ├── index.js         # ProviderRouter dispatch
│   │   ├── openai-compat.js # OpenAI-compatible provider base
│   │   ├── anthropic.js     # Anthropic Claude connector
│   │   ├── openai.js        # OpenAI GPT connector
│   │   ├── nvidia.js        # NVIDIA NIM connector
│   │   ├── google.js        # Google Gemini connector
│   │   ├── openrouter.js    # OpenRouter connector
│   │   ├── local.js         # Local (Ollama) connector
│   │   └── custom.js        # Custom provider host
│   ├── tools/
│   │   └── index.js         # read/write/edit/bash/grep/glob/repo_map/webfetch/todowrite/task
│   ├── config/
│   │   ├── settings.js      # ~/.loom/config.json persistence
│   │   └── provider-cmd.js  # /connect command logic
│   ├── web/
│   │   ├── web-server.js     # Browser UI HTTP server + SSE streaming
│   │   ├── attach.js         # Line-mode terminal attachment client
│   │   ├── index.html        # Single-page web client
│   │   └── graph-view.html   # Force-directed memory graph view
│   └── tui/
│       ├── App.tsx           # Root component + keyboard routing + slash commands
│       ├── design.ts         # Palette, themes, glyphs, wordmarks, splash robot
│       ├── store.ts          # SolidJS signals + session wiring
│       ├── keybinds.ts       # Configurable keymap
│       ├── markdown.tsx      # Markdown renderer + code highlighting
│       ├── toolkit.ts        # Tool output formatting helpers
│       ├── reports.ts        # /help, /status, /keybinds text
│       ├── suite-home.ts     # Temp HOME for the interactive test suite
│       ├── test-interactive.tsx  # 54 keyboard-interaction tests
│       ├── shell/
│       │   ├── Boot.tsx      # Splash: anchored robot head, tagline, composer
│       │   ├── LoomBar.tsx   # Composer + status rows
│       │   └── Stage.tsx     # Transcript: messages, tools, diffs, todos
│       └── overlays/
│           ├── Layer.tsx     # Modal frame
│           ├── Deck.tsx      # Command palette
│           ├── Pickers.tsx   # Provider/model/theme/settings modals
│           ├── Sheets.tsx    # Help, MCP, sandbox, subagents, sessions
│           ├── Gate.tsx      # Permission + question prompts
│           └── Toasts.tsx    # Transient notices
├── package.json
├── LOOM.md                    # Developer reference
├── scripts/
│   └── harness-eval.js        # Offline agent-loop evaluation suite
└── .gitignore
```

## Harness evaluation

`bun run eval:harness` runs deterministic, offline scenarios through the real
agent loop and tools in throwaway workspaces. A scripted fake provider emits
tool calls and final replies, so no API key or network access is required.
Scenarios cover read/edit, `repo_map`, model-loaded skills, adaptive
`tool_search`, drive-to-completion, plan-mode guards, explicit permission
denies, tool-result dedupe, and background structured compaction.

```bash
bun run eval:harness
bun run eval:harness -- --scenario read-edit
bun run eval:harness -- --json
```

The command exits non-zero when any scenario fails and prints a pass/fail score.

## Configuration

Config is stored at `~/.loom/config.json` (permissions: 0600). Includes:
- `provider` — default LLM provider
- `model` — per-provider model IDs (editable in source or via `/model`)
- `apiKeys` — API keys from `/connect` or manual edit
- `baseUrls` — per-provider endpoint overrides
- `customProviders` — user-defined OpenAI-compatible providers (name, base URL,
  model IDs)
- `maxTokens`, `temperature` — model settings
- `effortLevel` — reasoning effort for supported models: `default`, `low`,
  `medium`, `high`, `xhigh`, `max`, or `ultra` (client mode: maximum provider
  effort plus proactive Build-mode subagent delegation). Choose it after
  picking a model or with `/effort`; unsupported levels clamp to the active
  model's highest supported level
- `requestTimeoutMs`, `toolTimeoutMs`, `subagentTimeoutMs` — hard production
  limits for model calls, tools, and delegated work (defaults: 10m, 3m, 15m)
- `toolSchemaMode` — `auto` (default) hides optional/MCP schemas only when the
  full schema exceeds the budget; `search` always hides them behind
  `tool_search`; `all` always sends every schema
- `compactThreshold` — auto-compact at this fraction of the context window
  (default `0.75`)
- `compactBackgroundThreshold` — warm a structured summary in the background at
  this fraction (default `0.6`; `0`/`false` disables it)
- `permission` — OpenCode-style permission tree (see below)
- `permissionProfile` — named permission profile: `balanced` (default),
  `read-only`, `strict`, or `full`
- `permissionRules` — rules saved from the permission popup ("Always allow"/"Never")
- `auditLog` — append a redacted audit log to `<cwd>/.loom/audit.jsonl`
  (default `true`; `LOOM_AUDIT_FILE` overrides the path)
- `formatter`, `lsp` — opt-in post-edit formatting and LSP diagnostics (both
  `false` by default; `true` enables all built-ins, or use an object of
  per-tool overrides)

API keys can also be set via environment variables: `.env` or `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `NVIDIA_API_KEY`, `GOOGLE_API_KEY`, `OPENROUTER_API_KEY` etc.

`websearch` needs no key: it tries Brave (`BRAVE_API_KEY`) or Tavily
(`TAVILY_API_KEY`) when configured, then TinyFish's free keyless MCP search
(optional `TINYFISH_API_KEY`), then open-source SearXNG, DuckDuckGo, and
Wikipedia. Point `SEARXNG_URL` at a self-hosted instance (or set
`SEARXNG_INSTANCES` to a comma-separated list) for keyless, private search.

## Permissions

Every tool call resolves through an OpenCode-style permission tree, so you can
allow or block specific tools, commands, and file patterns without retyping a
prompt each time. The last matching rule wins; `*` matches any run of
characters and `?` a single one, and `~`/`$HOME` are expanded in paths.

```jsonc
{
  "permission": {
    "bash": {
      "*": "allow",                    // allow shell commands...
      "git push --force": "deny"       // ...except destructive ones
    },
    "edit": { "*": "ask", "src/**": "allow" },
    "read": {
      "*": "allow",
      "*.env": "deny",                 // secrets stay off-limits by default
      "*.env.example": "allow"
    },
    "external_directory": "ask"        // reads/writes outside the project dir
  }
}
```

Available permission keys: `read`, `edit` (covers edit/write), `glob`, `grep`,
`bash`, `task`, `skill`, `lsp`, `question`, `webfetch`, `websearch`, `browser`,
`mcp`, `plugin`, `external_directory` (paths outside the working directory), and
`doom_loop` (three identical tool calls in a row). Most tools default to
`allow`; `edit`/`task`/`skill`/`mcp`/`plugin`/`question`/`external_directory`/
`doom_loop` default to `ask`, and `bash` allows normal commands but still asks
for dangerous heuristics (`rm -rf`, `sudo`, force-push, …) unless an exact saved
rule permits them. `read` denies `*.env`/`*.env.*` files (except
`*.env.example`); `browser` interactive actions (`click`/`fill`/`press`) ask.

### Permission profiles

Named profiles set a baseline tree layered beneath your `config.permission`
rules and saved session rules:

| Profile | Behavior |
|---------|----------|
| `read-only` | Read/search/web research only; edits, shell, delegation, MCP/plugins, and external paths denied |
| `balanced` | Default built-in tree (normal shell allowed; edits, delegation, skills, MCP/plugins, and risky actions ask) |
| `strict` | Ask before shell, edits, delegation, network, skills, browser interaction, and MCP/plugins; deny doom loops |
| `full` | Allow tools and external paths; destructive shell heuristics still ask unless auto mode approves them |

Use `/permissions profile <name>`, `/permissions` to show the active profile and
resolved rules, `/permissions auto` to toggle auto-approval, or
`/permissions reset` to clear saved session rules. Aliases such as `readonly`,
`default`, `safe`, and `trusted` are accepted. `question` stays `ask` in every
profile so the ask tool never bypasses the permission flow.

Precedence: safety heuristics for dangerous bash → exact session rule → session
`*` rule → agent-scoped tree → `config.permission` → active profile → built-in
defaults. `full` allows tools/paths/doom-loop rules but built-in destructive
bash heuristics still ask unless auto mode approves them.

### Audit log

When `auditLog` is enabled (the default), Loom appends JSONL events to
`<cwd>/.loom/audit.jsonl` (override with `LOOM_AUDIT_FILE`) for tool calls
(decision, source, auto/approved status, error, duration, truncated input/result
preview), permission/profile changes, and saved-rule transitions. Sensitive
keys and secret-looking values are redacted, values are bounded, and the file
rotates to `.1` at 2 MB. Use `/audit` to inspect status/tail, toggle logging
(`/audit on|off`, persisted in config), clear the log, or export it to another
path; `/audit tail [n]` defaults to 20 rows and clamps at 200.

When the model asks for permission, the TUI popup offers Allow, Always allow,
Deny, or a typed answer. "Always allow"/"Never" persist a rule to
`permissionRules`. Run `loom --auto` (or `/permissions auto` in the TUI, or
Ctrl+P → the palette) to auto-approve `ask` results — explicit `deny` rules
still block. A muted `auto` indicator appears in the status row while enabled.

Per-agent overrides live in the agent's own config
(`agent.<id>.permission`, same shape, applied on top of the global tree):

```jsonc
{
  "agent": {
    "explore": { "mode": "subagent", "permission": { "edit": "deny" } }
  }
}
```

## Adding a New Provider

For any OpenAI-compatible HTTP server, use `/connect` → **`+ OpenAI-compatible...`**
instead of adding code. To add a provider with a different API shape, register
it in `src/providers/<name>.js` exporting `{ chat, stream, models }`:

```js
async function chat(messages, options) {
  // call API, return { content: '...', toolCalls: [{...}], usage: {{...}} }
}
async function stream(messages, options, onDelta) {
  // stream response, return { content, toolCalls, usage }
}
const models = [
  { id: 'my-model', name: 'My Model', provider: 'myname', context: 128000, priceIn: 0.50, priceOut: 2.00 }
];
module.exports = { chat, stream, models };
```

Then add it in `src/providers/index.js` under `PROVIDERS`.

## License

MIT
