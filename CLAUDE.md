# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Claude Terminal is a cross-platform Electron desktop application (**v1.4.1**) for managing Claude Code projects. It bundles an integrated terminal, a Claude Agent SDK chat UI, full Git workflow, a visual workflow automation editor, parallel task orchestration, a Control Tower for multi-agent supervision, a workspace knowledge base, multi-account Claude switching, voice dictation, an artifact library, cloud sync, a PWA remote control, and a plugin/skill ecosystem. Primary target: Windows 10/11 with NSIS installer. Also builds for macOS (DMG) and Linux (AppImage / Snap / Flatpak).

**Repository:** `github.com/Sterll/claude-terminal` | **License:** GPL-3.0 | **Author:** Yanis

## Build & Development Commands

```bash
npm install              # Install dependencies (Node >=22.13, runs electron-rebuild for node-pty and keytar)
npm start                # Build renderer + run app
npm run start:dev        # Run with DevTools enabled
npm run start:inspect    # Run with remote debugging port 9222
npm run watch            # Build renderer in watch mode (esbuild)
npm run build:renderer   # Build renderer only -> dist/renderer.bundle.js
npm run build            # Build installer for current platform -> build/
npm run build:win        # Windows NSIS installer
npm run build:mac        # macOS DMG
npm run build:linux      # Linux AppImage
npm run publish          # Build and publish Windows installer to update server
npm test                 # Run Jest tests (jsdom, 413 test files)
npm run test:watch       # Jest in watch mode
npm run check:docs       # Fail if CLAUDE.md or the README translations have drifted
npm run lint             # ESLint over main, renderer, shared, MCP servers and scripts
npm run lint:fix         # ESLint with --fix
npm run test:e2e         # Playwright smoke test against the real Electron app
npm run test:remote-live # Opt-in: remote SSH modules against a real sshd (CT_REMOTE_LIVE_DEST)
```

**Important:** Always run `npm run build:renderer` after modifying anything under `src/renderer/`, `src/project-types/`, or `renderer.js`.

### Installing without a native toolchain

A clone installs anywhere. What a missing toolchain costs you is three
features, not the install:

| Missing | Effect |
|---------|--------|
| `node-pty` | No terminals |
| `keytar` | No GitHub token or Groq key |
| `better-sqlite3` | No SQLite connections; the other four drivers are pure JS |

`postinstall` prints exactly that and exits 0, so `npm install` succeeds and
everything that does not touch a native module works. `npm run postinstall` on
a machine that does have a compiler is the whole fix.

**`better-sqlite3` is an `optionalDependency` on purpose, and it is the one
piece of this that is not our doing.** It declares `"gypfile": false` and ships
eight NAPI prebuilds in its own tarball, including `win32-x64`, and that
prebuild loads and answers queries under Electron 43 with no rebuild at all -
which is why `postinstall` does not rebuild it. But npm 11 runs `node-gyp
rebuild` for any dependency carrying a `binding.gyp` without an explicit
`install` script, and it does that during dependency installation, before
`postinstall` exists to soften anything. As a regular dependency that aborted
`npm install` **and** `npm ci` outright. As an optional one, npm drops the
package and carries on, so the cost is a missing SQLite driver instead of a
clone nobody can build. Neither the prebuild nor the failure is inspectable
from CI: the GitHub runners ship a toolchain, so a green CI says nothing about
whether a fresh clone installs.

`scripts/runtime-smoke.cjs` is what would catch the package genuinely going
missing on CI, since it opens a real database.

### Running from a clone on Linux

On Linux, `postinstall` also runs `scripts/linux-desktop-entry.cjs`, which adds the
checkout to the application menu: `~/.local/share/applications/claude-terminal.desktop`
plus the icon under `~/.local/share/icons/hicolor/512x512/apps/`. The entry runs
`scripts/linux-launch.cjs` with the absolute `node` that ran the install, because a
launcher started from the menu does not source the shell profile and so has no
nvm/fnm/volta `npm` on its PATH. The launcher builds the renderer, adds `--no-sandbox`
when npm's `chrome-sandbox` is not root-owned and setuid, and sets `CHROME_DESKTOP` so
the window's app_id matches the entry and the dock shows the icon. It only replaces an
entry it wrote or a hand-made `npm start` one for this checkout; skipped in CI, as root, or with
`CLAUDE_TERMINAL_NO_DESKTOP_ENTRY=1`. The AppImage has its own integration
(`LinuxDesktopIntegration.js`) and is left alone.

## Architecture Overview

```
Electron Main Process (Node.js)
├── main.js                          # Bootstrap, lifecycle, single-instance lock, global shortcuts
├── src/main/preload.js              # IPC bridge (window.electron_api)
├── src/main/preload-quickpicker.js  # Preload for Quick Picker window
├── src/main/ipc/                    # 41 IPC files, 410 handlers total
├── src/main/services/               # 53 services
├── src/main/windows/                # 5 window managers
├── src/main/utils/                  # 36 utilities
├── src/main/issue-trackers/         # Ticket provider adapters (*.tracker.js) + contract
└── src/main/workflow-nodes/         # 31 workflow node types (*.node.js)

Electron Renderer Process (Browser)
├── renderer.js                      # Entry point (bundled by esbuild -> dist/renderer.bundle.js)
├── src/renderer/index.js            # Module loader & initialization
├── src/renderer/core/               # DI container, BaseService/Component/Panel, ApiProvider
├── src/renderer/state/              # 16 observable state modules
├── src/renderer/services/           # 32 services + modular markdown renderer + mention sources
├── src/renderer/ui/companion/       # Claude companion desk pet: ClaudeCompanion (behaviour), sprite (pixel art, colours, accessories, props), sound (Web Audio), prompt (the first-launch question)
├── src/renderer/ambience/           # App themes: ThemeEngine, animated scenes (canvas), palette derivation, procedural ambient sound
├── src/renderer/ui/components/      # 33 UI components
├── src/renderer/ui/panels/          # 28 UI panels
├── src/renderer/features/           # Keyboard shortcuts, quick picker, drag-drop
├── src/renderer/events/             # Claude event bus (hook + scraping providers)
├── src/renderer/workflow-fields/    # 14 custom UI fields for workflow nodes
├── src/renderer/workflow-triggers/  # 12 trigger types (definition + configurator)
├── src/renderer/viewers/            # PDF viewer + 3D (three.js) viewer
├── src/renderer/i18n/               # EN/FR/ES/ID/zh-CN/pt-BR locales (5323 keys each)
└── src/renderer/utils/              # DOM, color, format, paths, icons, syntax highlighting, editor launch, projectFs (local/remote fs facade), nestedRepos (sub-folder repositories of a folder project and the one picked), focusGuard (keeps the user's focus and caret across a tab update an agent made)

Project Types (Plugin System)
└── src/project-types/               # general, api, fivem, minecraft, python, webapp, discord

Shared code
└── src/shared/                      # 31 modules shared between main, renderer and the MCP server

Styles
└── styles/                          # 38 modular CSS files (~66,900 lines total)

MCP Servers (shipped with the app)
└── resources/mcp-servers/
    ├── claude-terminal-mcp.js       # Unified MCP server
    ├── database-mcp-server.js       # Specialized DB server
    └── tools/                       # 27 tool modules (auto-registered) + 4 shared helpers

Remote UI (PWA for mobile)
└── remote-ui/                       # Web interface bundled as extraResources
```

## Main Process (`src/main/`)

### IPC Handlers (`src/main/ipc/`)

| File | Handlers | Key Operations |
|------|---------:|----------------|
| `terminal.ipc.js` | 7 | Create PTY (node-pty), input, resize, kill, and respawn a remote (SSH) tab whose connection dropped. A plain shell tab runs the shell chosen in Settings (`terminalShell`, read from settings.json in main by `terminalShells.resolveShell`, never from the request); `terminal-shell-options` lists the shells, terminal applications and Windows Terminal profiles installed here, `terminal-open-external` opens the chosen terminal application on a local folder and refuses a URI (`openExternalTerminal`). A remote project's PTY is resolved in main from its `ssh-remote://` path (`projectTarget` + `SshHostService.ptyLaunch`); closing a remote tab ends its tmux session |
| `git.ipc.js` | 73 | Whether this machine can run git at all (`git-availability`, a local `git --version` cached for the run), status, branches, pull/push/merge/rebase, clone, stash, cherry-pick, revert, tag, blame, worktree, AI commit message, PR description, inline diff. A `projectPath` that is an `ssh-remote://` URI is resolved through `projectTarget` before any handler runs and refused, in that handler's own result shape, when its profile is unknown or it lies outside every registered project; remote worktrees come back as URIs and are never granted; a remote clone runs on the host and never fetches the local GitHub token, the chat Git tab's session summary and per-session overview, and the repositories in the sub-folders of a project folder that is not one (`git-nested-repos`) |
| `chat.ipc.js` | 30 | Agent SDK streaming sessions, permissions, interrupt, model/effort/permission-mode switching, per-account model access, tab name generation, fork/rewind, skill/agent generation, session recap, MCP server reconnect, the handoff summary an account switch carries, and the renderer's answer to `PilotGuard` (which pilot a tab reports to) |
| `github.ipc.js` | 26 | OAuth Device Flow (with `github-cancel-auth`, so a closed sign-in stops polling), workflow runs, PRs, issues, reviews, GitHub Enterprise, repo search |
| `issue-trackers.ipc.js` | 19 | Ticket tracker providers and connections (connect with a personal API key, test, disconnect; keys go in, only masked forms come out), plus metadata, issue pages, issue detail, the writes (update state / assignee / priority, add a comment, create a ticket in a container: `issue-trackers:create-issue`, which an adapter declares with `create` and resolves without ever guessing between several containers), and the session ↔ ticket links (`issue-links:*`) |
| `dialog.ipc.js` | 24 | Window controls, file/folder dialogs, open in explorer/editor/browser, notifications, updates + release notes, startup, clipboard, the dock badge. A remote file opens in VS Code, Cursor or Windsurf as `<editor> --remote ssh-remote+<alias or user@host> <path on the host>`, any other editor is refused; `watch-file` on a URI polls its remote stat every 3 s |
| `workflow.ipc.js` | 19 | Create/list/run/cancel workflows, run logs, diagnose, variables, test node |
| `remote.ipc.js` | 11 | PIN auth, WS server info/start/stop, notify projects/session/tab/time |
| `database.ipc.js` | 15 | Multi-driver queries (SQLite/MySQL/PostgreSQL/MongoDB/Redis), schema, export, structured Redis key browser |
| `cloud-projects.ipc.js` | 11 | Cloud project upload / download / listing |
| `parallel.ipc.js` | 9 | Parallel task orchestration across git worktrees |
| `knowledge.ipc.js` | 9 | Global knowledge CRUD, pin, enable, search, CLAUDE.md block preview/sync |
| `accounts.ipc.js` | 13 | Multiple Claude accounts: connect (`claude auth login`, URL + code), capture, list, switch, rename, delete (refused while a project or an automation still uses the account), per-project binding |
| `plugin.ipc.js` | 8 | Installed plugins, catalog, marketplaces, install/uninstall via Claude CLI PTY |
| `cloud-sync.ipc.js` | 9 | Bidirectional desktop <-> cloud sync with per-entity toggles, and `cloud:sync-items`, the per-item selection lists (read-only: the selection itself is a setting the renderer writes) |
| `artifacts.ipc.js` | 8 | Artifact library: list, get, versions, search, stats, delete |
| `workspace.ipc.js` | 7 | Workspace list/overview/search/read/write docs/concept links |
| `marketplace.ipc.js` | 7 | Skills search/featured/readme/install/uninstall from `skills.sh` |
| `claude.ipc.js` | 14 | Session listing, conversation history (tail-first read), full tool output, move session, session brief (the cached one read for free, a new one written by Haiku only on request), Control Tower agent supervision. A remote (SSH) project's history is read on its host over the channel and fed to the same parsers: the listing is one request cached by (profile, project path, directory mtime), history stays tail-first (`readRange` on the end only), delete is a remote `rm`, move is refused, and a host that is not connected answers `{ disconnected: true }` when asked `withStatus` instead of an empty list. `claude-discover-projects` lists the folders Claude Code was already used in on this machine, for the first-launch import (`claudeProjectDiscovery.js`). `claude-cloud-sessions` lists the account's sessions on claude.ai/code, which repository each local project is a checkout of and which sessions were already brought over; `claude-cloud-local-sessions` and `claude-cloud-link` let a teleport tab find and record the local copy (`ClaudeCloudSessionsService`) |
| `voice.ipc.js` | 6 | Groq transcription, API key in the OS credential store, model selection |
| `remote-control.ipc.js` | 6 | Claude Remote Control (claude.ai bridge): status, enable/disable per session |
| `errorLog.ipc.js` | 6 | Error log entries, stats, patterns, export, clear |
| `usage.ipc.js` | 5 | Claude usage data (OAuth API primary, PTY `/usage` fallback), monitor |
| `hooks.ipc.js` | 5 | Install/remove/status/verify hooks in `~/.claude/settings.json` |
| `cloud-relay.ipc.js` | 5 | Cloud relay WSS connection |
| `chrome.ipc.js` | 4 | Claude in Chrome: status, install/remove native messaging host, open the extension page |
| `mcpRegistry.ipc.js` | 3 | Browse/search/detail `registry.modelcontextprotocol.io` |
| `explorer.ipc.js` | 4 | File explorer watcher (start/stop/onChanges). An `ssh-remote://` directory goes to `remoteDirPoller` instead of chokidar, and `explorer:setVisible` is what lets it poll: only while the explorer is on screen and the window focused |
| `mcp.ipc.js` | 2 | Start/stop MCP server processes |
| `discord-rpc.ipc.js` | 2 | Discord Rich Presence enable/disable |
| `project.ipc.js` | 1 | TODO/FIXME/HACK/XXX scanning, project stats. A remote project's scan is one `git grep` (fallback `grep -rnI`) on its host, classified locally with the same patterns; `project-init-git` runs on the host, scaffolding refuses a remote destination |
| `time.ipc.js` | 1 | Time tracking snapshot |
| `cost.ipc.js` | 3 | API-equivalent cost report per account / project / model / day, the per-automation report (with current names swapped in from the workflow store), this machine's share of an account's weekly percentage, and the two listeners it registers: live-account changes on `AccountManager`, weekly readings on `UsageService.onSample` |
| `telemetry.ipc.js` | 1 | Anonymous telemetry (opt-out, gated on the first-launch notice) |
| `preview.ipc.js` | 1 | Serves ```html markdown blocks over the `ct-preview://` scheme (see below) |
| `project-types.ipc.js` | 2 | List declarative project-type extensions from `~/.claude-terminal/project-types/`, create that directory |
| `ssh.ipc.js` | 13 | SSH host profiles (list/save/delete/test, identity file picker), "Verify host" (OpenSSH's own host key prompt in a local PTY whose argv main builds from the stored profile), connect/disconnect/status, network-online retry, and the Open Remote Project browser: list directories, mkdir, `git init`. `ssh-clone` goes through `cancellableOperation.handle`, so it is not in the count. Every handler takes a profile id, never a host, user or port. `ssh-fs` is the remote file API (`createSshFs`): one handler with an allowlisted `op` (stat, readdir, readFile, writeFile, mkdir, rm, rename, copy, listFiles, grep, cacheMedia, privatePaths) whose paths are URIs authorised in main: inside a registered project after POSIX normalisation, writes canonicalised with `cd -P` and refused outside the canonical root, the remote blocklist on the normalised and canonical paths, the project's private memory on the host as the one grant outside a root. Media previews are downloaded to `remote-cache/<projectId>/media/`, size capped |
| `vault.ipc.js` | 12 | The notes vault (Obsidian-compatible), see `VaultService`: status, Obsidian's known vaults, connect (a folder dialog shown by main, or a vault id from Obsidian's list, never a path from the renderer), disconnect, options, search, read, resolve a link, append to the daily note, create a note, open in Obsidian, reveal in the file manager |
| `session-wait.ipc.js` | 7 | Conversations on hold until a date (`SessionWaitService`): list (waits and scheduled jobs), set (from the tab's menu, always `setBy: 'user'`), update what a wait says or whether it resumes on its own, clear, and rekey a conversation resumed under a new CLI id. Plus a scheduled job's delete (the banner) and `cron-fired` (its prompt went in). A session sets its own wait or job in main (`SessionWaitGuard`), never through here |
| `fivem.ipc.js` | - | Delegated to `src/project-types/fivem/` |
| `cloud-shared.js` | - | Helpers shared by the three cloud IPC files |
| `index.js` | - | Orchestrator - registers all handlers |

**Total: 410 IPC handlers across 41 files.**

### Services (`src/main/services/`)

| Service | Purpose |
|---------|---------|
| `AccountManager.js` | Multiple Claude OAuth accounts: snapshots the CLI's live credential store into `~/.claude-terminal/accounts/` and swaps the active credentials on demand. The live store is the macOS login Keychain on darwin, `~/.claude/.credentials.json` elsewhere. Login itself stays the CLI's job: `startLogin()` runs `claude auth login` straight into a new account's own store and leaves the machine-wide login alone, `captureCurrent()` saves whoever `claude /login` last put in the machine-wide store |
| `ArtifactService.js` | Main-process facade over `src/shared/artifact-store.js` (shared verbatim with the MCP server process). Adds the two things only main can do: broadcast `artifacts-changed` to every window, and poll for out-of-process writes from the MCP tools |
| `ModelCatalogService.js` | Builds the chat picker's two-tier model catalog: `primary` from whatever the CLI advertises (`initializationResult().models`) minus its `default` alias, `legacy` from the hand-curated list minus anything primary already covers, plus the CLI rows a newer version of their family supersedes (`splitSuperseded`): the published catalog the CLI can serve instead of its compiled list appends every older model after the current lineup, with no field to tell them apart. Follows CLI upgrades on its own, which is the point - hard-coded lists went stale the day Fable 5.1 shipped. The disk cache is keyed on the SDK binary's version as well as its age, because the model list is compiled into that binary: after an update a young cache still describes the previous CLI. A refresh that changes the catalog is pushed to every window (`onChange`) |
| `ModelAccessService.js` | Which models an account may run, from `GET /v1/models` called with that account's OAuth token (read through `UsageService.readOAuthToken`, so its Keychain cache and back-off apply). The only signal that tells an account admitted to Mythos apart: the CLI's menu lists no Mythos even for one, and the usage API has no Mythos limit. Also what puts Fable 5.2 in the menu when the CLI's per-account menu still offers Fable 5.1 (seen on 0.3.322); the CLI's row then moves to More models. Cached 6 h per account, fails closed (`null` adds nothing), served over `chat-model-access` |
| `VoiceService.js` | Speech-to-text. The renderer captures the mic and hands over raw PCM; anything needing a secret or the network happens here. Groq is the only backend for now (a local Whisper burns CPU exactly when the user is gaming and is worse in French). The API key lives in the OS credential store, never in settings.json, and is never sent to the renderer |
| `ErrorLogService.js` | Centralized error collection, classification and pattern detection. Captures IPC/service errors, uncaught exceptions/rejections, and every `console.error`/`console.warn` from main. `console.error` maps to `warning`, not `critical`: main has ~208 console.error sites and most are caught-and-degraded paths, so `critical` stays reserved for uncaught failures |
| `TerminalOutputCapture.js` | Writes a rolling tail of each project's terminal output to `~/.claude-terminal/terminals/output/<projectId>.log`. That path was already read by the MCP `terminal_read_output` tool and the `terminal` workflow node, but nothing wrote it - this is the missing writer. Buffered and flushed on a timer, capped and trimmed from the head |
| `DiscordRpcService.js` | Discord Rich Presence, VSCode-style. Zero-dependency implementation of the Discord IPC protocol over the local client socket (named pipe on Windows, unix socket elsewhere). Only the public application Client ID is needed; nothing leaves the device |
| `OrphanReaper.js` | Stops what a Claude session leaves spinning: a command that backgrounds work with `&` forks a subshell which keeps the tool shell's whole command line and is re-parented to pid 1 when that shell exits, so nothing collects it. A `ps` sweep every 60 s, restricted to that signature, kills an orphaned childless hot process per pid and an orphaned tool shell whose group is hot as a group. Idle orphans are never touched, and a kill needs the same verdict on two consecutive sweeps. "Hot" is the CPU time accumulated *between* those two sweeps rather than `%CPU`, because Linux reports that as a whole-life average and would read a long-idle process as busy. POSIX only; `start()` is a no-op on win32 |
| `LinuxDesktopIntegration.js` | Registers/updates an XDG `.desktop` file and icon on every Linux launch, so an AppImage shipped without AppImageLauncher still appears in the application menu and survives the versioned-filename change on each release |
| `TerminalService.js` | node-pty management, adaptive output batching (4/16/32 ms), Claude CLI launch with `--resume`. A remote (SSH) project takes its own branch before any local check: node-pty runs the system ssh with `-tt` and one remote command `/bin/sh -c <q(script)>` (a login shell in the project directory, tmux when the profile opts in, or `claude` through the login shell), no `existsSync`, no account overlay. ssh exiting 255 is `terminal-disconnected`, never `terminal-exit`, fires no workflow trigger, and `respawn()` brings the tab back under the same id |
| `ChatService.js` | Claude Agent SDK bridge: streaming input mode, `maxTurns: 100`, permission forwarding, persistent haiku naming session, fork/rewind. A remote (SSH) session is the same `sdk.query()` plus the SDK's `spawnClaudeCodeProcess` hook (`sshClaudeSpawn.js`): local home as cwd, no account overlay, no Claude in Chrome server, no model catalog ingestion, and ssh failures reported as sentences about the host, a lost connection as `errorType: 'connection_lost'` |
| `UserWaitGuard.js` | A tab's chat session waits on the user through a tool, never in prose, because a turn ending on a question or on instructions leaves the tab looking at rest. Three parts, on tab sessions only (`tabId` passed by `ChatView`): a system-prompt paragraph (questions and decisions through `AskUserQuestion`, what only the user can do through `request_user_action`); a `PreToolUse` hook that sends every `request_user_action` call to the permission prompt (`permissionDecision: 'ask'` reaches `canUseTool` even under `bypassPermissions`) marked `shown`, where `ChatService` treats it like `AskUserQuestion`: never auto-approved, never timed out; and a `Stop` hook that sends a turn whose last two paragraphs ask something or hand a step to the user (`waitsOnUser`: a `?` outside code and URLs, or an English/French hand-off phrase) back once to ask it with the right tool. The model has the last word: the second stop of a turn (`stop_hook_active`) always ends it |
| `SessionWaitGuard.js` | How a tab's chat session puts itself on hold until a date. A `PreToolUse` hook records a `session_wait_until` call for the calling conversation in `SessionWaitService` and lets it through marked `recorded` (refused, with what to send instead, for a date that is not one, already past or a year away). A `Stop` hook sends a turn whose last two paragraphs put the next step on a date still ahead (`futureDatesIn`: ISO days, dd/mm, written-out months in English and French; a date written without its year and recently past is a fact, not a plan) back once to set the wait, unless the conversation already waits or `UserWaitGuard` sends the turn back anyway. The instruction itself is a line of `UserWaitGuard`'s system-prompt paragraph. It also answers the CLI's `CronCreate` / `CronList` / `CronDelete` for the calling conversation: the CLI keeps those jobs in the memory of a process the app restarts at will (18 of 24 one-shot jobs from chat tabs never fired), so the call is declined and the job kept by `SessionWaitService`, the decline's reason worded as the CLI's own result plus a line that the declined status is expected. A session without an id yet, or a store failure, leaves the job to the CLI |
| `SessionWaitService.js` | Conversations on hold until a date, in `session-waits.json` keyed by CLI session id, so a wait survives its tab and a restart (a tab's id does not). The only writer. A check every 30 s marks each wait whose time has come `dueAt` (on disk first, then `session-wait-due`), which is how a wait that came due while the app was closed is picked up at the next launch; the renderer settles it. A session moving its own date keeps the user's choice to resume on its own. An unreadable file blocks every write instead of starting from empty. The same file keeps each conversation's scheduled jobs (`shared/session-cron.js`), on the same clock: due once (`session-cron-due`), moved on by `cronFired` (a one-shot job deleted, a recurring one to its next match, gone after 7 days like the CLI's own) |
| `PilotGuard.js` | What a topic's sessions report to its pilot (`pilot_report`), and the question a session sends through its pilot, asked once. The MCP server cannot tell which session called it, so a `PreToolUse` hook on each local tab's chat session asks the renderer (`chat-pilot-child-query`, answered by `services/PilotReports.js`) whether the tab has a pilot: its topic's, or for a tab outside any topic, the pilot of the topic it names. If so the report goes to the renderer (`chat-pilot-report`) and the call goes through marked `delivered`, with the pilot's name; otherwise the tool says nothing was sent. After a `question` report, the session's own `AskUserQuestion` is denied until a message reaches it (`messageReached`, from `ChatService.startSession` / `sendMessage`), so the user answers once, in the pilot, and `UserWaitGuard`'s Stop check leaves its prose wait alone meanwhile (`waitsOnPilot`). A topic's session does not file tickets: a tracker's create tool (`create_issue` and its kin, Linear's `save_issue` without an `id`; `filesTicket`) called by a session with a pilot is denied, and what it would have filed goes to the pilot as found work. Unless the user just approved it there: an `AskUserQuestion` the user answered (`userAnswered`, from `ChatService.resolvePermission`) lets the session's tickets through until the next message reaches it. A renderer that does not answer within 3 s is a "no" |
| `SessionCallerStamp.js` | Which tab a call to another tab comes from. Every session shares the MCP server, so `tab_send` and `terminal_create` cannot tell their caller; a `PreToolUse` hook on each tab's chat session adds `callerTabId` to the call's input, with no permission decision, so the call still goes through the session's permissions. A session in a terminal tab has no hook, so its calls name no one |
| `GitHubAuthService.js` | GitHub OAuth Device Flow + API, keytar storage, GitHub Enterprise support (Client ID: `Ov23liYfl42qwDVVk99l`, which GitHub answered 404 to on 2026-11-11, so the sign-in falls back to a personal access token). A 401 on any request made with the stored token drops that token (only if it is still the stored one) and is remembered in memory, and every exported read or write is wrapped (`withAuthState`) so it says so the same way: a read becomes `{ authenticated: false, expired: true }` instead of an `API error: 401` on an empty list, a write carries `code: GITHUB_TOKEN_EXPIRED` or `GITHUB_NOT_CONNECTED`. `getAuthStatus` only drops the token on a 401: a rate limit or an outage used to sign the user out. Starting a Device Flow supersedes the previous one, and `cancelDeviceFlow` wakes its poll |
| `ClaudeCloudSessionsService.js` | The account's Claude Code sessions on claude.ai/code, read from `GET /v1/code/sessions` (the endpoint the CLI's `--teleport` picker reads; undocumented, so every failure comes back as a `reason`, never a throw) with the OAuth token, filtered like the CLI (no archived sessions, no `bridge` Remote Control mirrors), cached a minute per account. `repoSlugsByPath()` matches each to the local projects that are checkouts of its repository. The move itself is `claude --teleport <id>` in a terminal tab (`TerminalService` `teleportSessionId`), shown in the resume dialog's claude.ai tab and in Connectivity → claude.ai. The CLI writes the local copy (new id, whole cloud history, the session's claude.ai URL in a `remote_session_change` attachment) only once something is recorded in the tab; `terminal/teleportLink.js` watches for it and the link goes to `~/.claude-terminal/cloud-session-links.json`, so the card then resumes that copy instead of making a second |
| `UsageService.js` | Claude usage via OAuth API (`api.anthropic.com/api/oauth/usage`) with PTY fallback, 5 min staleness. A credential store that gives back no usable token parks the account on an **escalating, bounded** backoff (5 min doubling to 1 h), not on `Infinity`: that never recovered, so one unreadable store or one token caught between two CLI rotations froze the chip for the life of the process. `getUsageData().retryAt` carries the next attempt so the tooltip can say "waiting" rather than leaving the user with a chip that stopped |
| `SessionGitService.js` | Everything the chat's **Git tab** shows, read-only. `summary(cwd)`: branch, upstream and drift, uncommitted counts, the branch's own commits against its base, and its pull request with checks and reviews. The base comes from the remote the branch *tracks* first (a branch pushed to a fork is measured against the fork's main), and the PR is looked up on that repository under the fork's owner, then on origin; a 403 from an organization's SAML SSO (its `X-GitHub-SSO` page) or a repository GitHub hides is said as such, not read as "no pull request". `overview({ projectPath, sessionId })`: the worktrees one session worked in, from `SessionActivityService`, each with its summary, plus the pull requests it opened that no worktree carries. Only git calls that fail as control flow, so a tab polled every 30 s never fills the error log. A running GitHub Actions check carries the step its job is on (one `actions/jobs/:id` read each, four per read across all its pull requests, since a matrix can run dozens) and a failed one its job id, which the tab's Fix it uses to put the job's log in the session's composer |
| `SessionActivityService.js` | Where one Claude session actually worked, read back from its transcript for the Git tab: every entry's `cwd`, the worktree `EnterWorktree` entered and the branch it reported, the files `Edit`/`Write` touched, and the pull request URL `gh pr create` printed on a line of its own. Only fields the transcript structures: a URL that merely appears in some output is not the session's. Read incrementally, one read of a session at a time (two at once advanced the shared offset twice), and found again when Claude Code moves the file with the session's cwd. The overview keeps the worktrees of the project's own repository, the project folder only if the session changed a file git tracks there (every session starts in it, and the notes it writes there are untracked), and a removed worktree by the branch it was on |
| `SessionBriefService.js` | The chat's session brief: what a conversation is for, where it stands, what was decided, what to know before carrying on. Written by Haiku (`ChatService.runHaikuPrompt`) from the transcript, and only when the user asks, since each one is a model call. The transcript is condensed first: prompts and replies kept, one line per tool call, tool output and thinking dropped, the user's `AskUserQuestion` answers and `ExitPlanMode` plans kept because they are decisions, and the middle elided past ~60k characters, never the ends. Cached per session in `session-briefs/` with a cursor into the transcript (last uuid + messages after it), so reopening costs nothing and says how many messages came since, and an update sends the previous brief plus those messages only. A cursor the transcript no longer contains, after a rewind, means a full read. `status()` runs at every turn end of the visible tab, so it never parses the whole transcript: nothing at all without a cached brief, and the last 400 messages with one (a cursor older than that is reported as "400+") |
| `IssueTrackerService.js` | Ticket tracker connections. A connection is an adapter from `src/main/issue-trackers/` plus a personal API key; the key goes to the OS credential store (one keychain account per connection) and `issue-trackers.json` keeps the workspace and user, never the key. A key is checked with the provider (`whoAmI`) before anything is stored, reconnecting a workspace replaces its key rather than adding a twin, and an unreadable store is refused, not reset |
| `IssueLinkService.js` | Which tickets belong to which Claude session, in `issue-links.json` keyed by session. A link is `linked`, `suggested` (automatic detection, waiting for the user's yes in the chat) or `dismissed` (said no, or unlinked: detection never proposes it again for that session, only an explicit link brings it back). A chat tab has no CLI session id before its first message, so it starts under a provisional `tab:<id>` key that `rekey` moves to the real id; a fork `copy`s its parent's links. Every change is broadcast as `issue-links-changed` |
| `IssueDetectionService.js` | Automatic ticket detection, which *suggests* (`IssueLinkService.suggest`): the user answers in a card in the conversation. The exception is a ticket Claude creates through a tracker tool, linked to its session at once (`IssueLinkService.link`), since that session is where it came from. Reads a tracker's own MCP tool calls in chat sessions (subscribed to `ChatService.addEventListener`, each `tool_use` paired with its `tool_result` since a creation's key is only in the result) and in terminal sessions (the `PostToolUse` hook, forwarded by `HookEventServer`); typed prompts (the `UserPromptSubmit` hook for terminals, the renderer for chats, since only it knows the typed text apart from resolved mentions); and the branch name and PR title the Git tab reads. Claude's own prose is never read. A key is suggested or linked only once the tracker confirms the ticket exists, and never when the session already linked or dismissed it |
| `McpService.js` | MCP server child process spawning with env vars, force-kill via taskkill |
| `MarketplaceService.js` | Skill marketplace (`skills.sh/api/search`), git clone install, caching (5-30 min TTL) |
| `McpRegistryService.js` | MCP server registry browsing (`registry.modelcontextprotocol.io/v0.1`), pagination, caching |
| `PluginService.js` | Read plugin metadata, PTY-based `/plugin install` |
| `InstallRequestService.js` | Runs the plugin and skill installs the MCP tools ask for (`plugin_install`, `plugin_uninstall`, `marketplace_install`, `marketplace_uninstall`) through `PluginService` / `MarketplaceService`, and answers each in `<plugins\|marketplace>/responses/<requestId>.json`, which the tool waits on. Fed by the generic MCP trigger poller in `services/index.js`. A request without a `requestId` (the old fire-and-forget format, possibly weeks old) or older than 5 minutes is dropped, never run: nobody is waiting for it. Before it existed nothing read those trigger directories, so all four tools reported installs that never happened |
| `UpdaterService.js` | electron-updater, 30 min periodic checks, stale cache cleanup. `quitAndInstall(true, true)`, never the bare call: electron-updater defaults `isSilent` to false, which drops the `/S` and pops the NSIS wizard after the app has already quit — and the installer only relaunches the app on `${isForceRun} && ${Silent}`. See the note under `build-assets/installer-custom.nsh` |
| `ChromeBridgeService.js` | Claude in Chrome: detects the browser extension, installs the native messaging host (adopting Claude Code's rather than clobbering it), and turns on the CLI's own `--chrome` integration in chat sessions |
| `HooksService.js` | 15 Claude hook types, non-destructive install, auto-backup/repair. On Windows every hook is written in the exec form (`command` + `args`, no shell): `node` + the handler, or the launcher through `cmd.exe /d /c` (PowerShell only for a launcher path cmd would split). Without Git for Windows the CLI runs a shell-form hook through PowerShell, where the old `"<launcher>" Key` is a parse error, and since CLI 2.1.298 a failing PreToolUse/PermissionRequest hook blocks the tool call. The startup verify rewrites hooks left in the old form; with hooks off, `pruneDeadHooks` rewrites live ones in place, keeping their own script |
| `HookEventServer.js` | HTTP server on `127.0.0.1:0`, receives POST from hook handler |
| `RemoteServer.js` | WebSocket + HTTP for PWA, dynamic port, 6-digit PIN auth, broadcast updates |
| `RemoteControlService.js` | Claude Code Remote Control: mirrors chat sessions to claude.ai / the Claude mobile app over the SDK bridge, and routes prompts, interrupts and permission answers back |
| `DatabaseService.js` | Multi-driver pooling (SQLite/MySQL/PostgreSQL/MongoDB/Redis), schema, idle eviction |
| `WorkflowService.js` | Workflow automation orchestrator (central) |
| `WorkflowRunner.js` | Execute a single workflow run (variables, conditions, data flow) |
| `WorkflowScheduler.js` | Trigger management (cron, webhook, hook, on_workflow). A `file_change` / `git_event` target that is a remote (SSH) project is skipped with one warning and reported as an error in the trigger health, with the `workflowTriggers` reason |
| `WorkflowStorage.js` | Persist workflow definitions + run history |
| `ParallelTaskService.js` | Decompose a feature into independent sub-tasks, one git worktree + branch each, AI merge agent. Its `branch -D` calls go through `git.execGitCallback`, so no git call bypasses the remote fork. `startRun` and `cleanupRun` refuse a remote (SSH) project for every caller with the `parallelTasks` reason (`{ success: false, error, code: 'REMOTE_UNSUPPORTED', reasonKey }`) |
| `WorkspaceService.js` | Workspace knowledge base: docs, concept links, full-text search |
| `KnowledgeService.js` | Global knowledge base shared by every project; syncs a marked block into `~/.claude/CLAUDE.md` |
| `CloudRelayClient.js` | WSS client to self-hosted cloud relay |
| `SyncEngine.js` | Bidirectional desktop <-> cloud sync of 12 entities, conflict resolution, file watchers, per-entity toggles. `start()` pulls **then pushes**: watchers are the only other trigger, so anything edited with the app shut down used to stay on that machine for good. The first sync of an entity on a machine is the dangerous one, because the server only checks for a conflict when it is handed a `clientHash` and a machine with no sync meta has none: a push with no meta probes the server first and raises a conflict rather than overwriting, a pull with no meta does the same, and an **empty** local store is the one case that just takes the cloud copy, which is what setting up a second machine looks like. One entity that cannot be read or written names itself in `getStatus().entityErrors` and no longer aborts the pull of the others. Five entities are selectable **item by item** (`src/shared/sync-selection.js`): every read and the local half of every pull comparison goes through `_readEntity`, every write through `_writeEntity`, so a push and its own comparison can never hash different bytes |
| `TelemetryService.js` | Anonymous telemetry, **opt-out**. `telemetryEnabled` is true for a fresh install, so the flag alone is not the gate: nothing is sent until `telemetryConsentShown` is set, which only the first-launch notice (or the setup wizard) writes once it is on screen with its own Disable button. A default is not a notice. Error reports are a third gate, `telemetryCategories.errors`, false by default, since a stack trace is the one payload that can carry something of the user's even with home paths stripped. Nothing here writes `telemetryEnabled`: a user who turns it off stays off, with no re-prompt and no re-enable |
| `CostService.js` | Prices what Claude Code consumed on this machine at API list rates (`src/shared/model-pricing.js`), from the transcripts under `~/.claude/projects`. The transcripts do not record the account, so attribution is rebuilt, most specific first: the account a chat session started on (`ChatService` reports it at `init`), the project's binding, then whichever account held the machine-wide login at that moment, from a timeline `AccountManager.onLiveChange` feeds. That timeline only starts when this service first runs; older work goes to the account live at that point and is reported as `estimatedCost`. Claude Code writes one message several times while it streams, the early copies with a partial `output_tokens`, so every counter keeps its maximum rather than its first value. First scan reads in 4 MB chunks and yields between them; later ones read only the bytes appended since. `getQuotaEstimate` answers who is using a shared account: the weekly percentage counts every person on it and this machine sees only its own spend, but over any stretch the percentage rose by at least that spend divided by the price of 1%. Each pair of recorded readings (`cost/usage-samples.json`, one per `UsageService` fetch) therefore gives a floor on that price, widened by one point for whole-percent rounding; the best floor bounds this machine's share from above and everyone else's from below. It is exact over any stretch where only this machine worked, and is never a guess: with a single reading it says it cannot separate the shares yet. **Automations are priced separately.** A workflow Claude step runs in a throwaway session whose transcript `ChatService.runSinglePrompt` deletes as soon as the step ends, so the scan never holds it; `recordAutomationRun` reads that transcript (and its subagents') just before the deletion and appends one line to `cost/automation-runs.jsonl`, tagged with the workflow, the run and the account the step ran on. Only turns newer than the step count, because a step that resumes a conversation runs in a fork carrying copies of that conversation's turns. The file is append-only JSON Lines, so a torn last line loses that step and nothing else, and nothing ever rewrites it. `getAutomationReport` aggregates it per automation; those steps also feed `spendSeries`, since they are this machine's spend |
| `ProjectTypeExtensionService.js` | Discovers third-party project types in `~/.claude-terminal/project-types/`. Reads and validates a declarative manifest and hands the renderer inert JSON — it never `require()`s what it finds, in either process. Off by default, per-extension opt-in on top, and it never rejects: a broken extension yields one entry in `problems[]` and nothing else. Design note: `design/project-type-extensions.md` |
| `FivemService.js` | Re-export (delegated to `src/project-types/fivem`) |
| `SshHostService.js` | Remote SSH hosts (design: `design/remote-ssh.md`). Owns `remote-hosts.json` (atomic write, `.bak`, `REMOTE_HOSTS_UNREADABLE` on a parse failure, never synced, no free-form ssh option), a pool of up to three channel lanes per profile (a request with no idle lane waits at the host for the first lane that frees up or opens, never in a busy lane's queue; the keepalive pings any idle lane), `resolveAlias()` (`ssh -G` for an ssh_config alias, shown by the profile test), the handshake capabilities (login PATH, git, claude), and the connection state machine broadcast as `ssh-status-changed`. Backoff 1, 2, 4, 8, 16, then 30 s; never retries an auth or host key failure; reads wait for a reconnect within their own timeout, writes fail fast with `reason: 'disconnected'`. Nothing connects at startup |
| `VaultService.js` | The user's notes vault (Obsidian-compatible Markdown folder). Owns `~/.claude-terminal/vault.json` (which folder, `mcpRead` / `mcpWrite`), a file `rendererSecurity` keeps from the renderer; the folder only ever comes from a dialog main shows or from Obsidian's `obsidian.json` (read only). Every read and write goes through `src/shared/vault-store.js` (containment after `realpath`, dot folders and Obsidian's excluded files skipped, writes only add, atomic), the note format through `src/shared/vault-format.js` (frontmatter, wikilinks, embeds, tags, link resolution, daily note paths) |

### Windows (`src/main/windows/`)

| Window | Purpose |
|--------|---------|
| `MainWindow.js` | 1400x900, frameless, tray minimize, `Ctrl+Arrow` tab navigation |
| `QuickPickerWindow.js` | 600x400, always-on-top, transparent - Command Palette (`Ctrl+P` / `Ctrl+Shift+P`) |
| `SetupWizardWindow.js` | 900x650, 11-step first-launch wizard (including Claude Code detection and install) |
| `TrayManager.js` | System tray with context menu (Open, Quick Pick, New Terminal, Quit) |
| `NotificationWindow.js` | Custom toast with stacking, click-through transparency, action buttons |

### Utilities (`src/main/utils/`)

| Utility | Purpose |
|---------|---------|
| `paths.js` | Path constants (`~/.claude-terminal/`, `~/.claude/`), `ensureDataDir()`, `loadAccentColor()`, `managedSettingsPaths()` |
| `claudeBridge.js` | Dynamic ESM loader for the Agent SDK's Remote Control bridge, with feature detection over its `@alpha` surface |
| `claudeCredentials.js` | Reads/writes the CLI's live credential store across platforms (macOS Keychain vs `~/.claude/.credentials.json`), used by `AccountManager` |
| `macKeychain.js` | The CLI's Keychain items, read and written through `/usr/bin/security` exactly as the CLI does, never through keytar. Every one of those items trusts `security` and nothing else, so an in-process read makes this app the requester and macOS asks for the login password; "Always Allow" pins the app's code signature, which an ad-hoc signed build changes on every update. keytar stays for the secrets the app creates itself |
| `claudeConfig.js` | Single guarded read/modify/write boundary for `~/.claude.json`, under a cross-process lock. Refuses to write when the file changed underneath, since the Claude CLI rewrites it continuously |
| `sdkCli.js` | Locates the bundled Agent SDK CLI binary, including inside `app.asar.unpacked` |
| `claudeCode.js` | Is Claude Code installed, and which `claude` a local terminal tab runs: by name when it is on the PATH (unchanged), by path when installed where the PATH does not reach yet (`~/.local/bin`, the npm shim), else the SDK's binary with `DISABLE_AUTOUPDATER=1`, so a machine that never installed Claude Code still gets working Claude terminal tabs. Also runs Anthropic's official installer (`install.ps1` / `install.sh`) for the setup wizard's Claude Code step, whose handlers live in `SetupWizardWindow.js` because the wizard runs before `registerAllHandlers()` on first launch |
| `claudeProjectDiscovery.js` | The folders Claude Code was already used in here, for the first-launch import. The `~/.claude/projects/<encoded>` names cannot be decoded (every non-alphanumeric character became a dash), so the path is the `cwd` the CLI writes on its lines, read from the last 64 KB of the newest transcript, then its first 64 KB, at most three transcripts a directory. Leaves out folders that are gone, the home folder, the temp folder, the app's install folder (the cwd a session without one falls back to), `~/.claude-terminal`, `.claude/worktrees` and any linked git worktree (a `.git` file pointing into `worktrees/`; a submodule's is kept), and the paths already registered. Most recent first |
| `claudeLogin.js` | Drives `claude auth login` over pipes for `AccountManager.startLogin()`: hands over the sign-in URL (unwrapped from its OSC 8 hyperlink), writes the pasted `code#state` back, reports refusals, cancels and times out. `CLAUDE_SECURESTORAGE_CONFIG_DIR` picks the store the login lands in, a scratch `CLAUDE_CONFIG_DIR` keeps the `oauthAccount` it records out of `~/.claude.json`, and `ANTHROPIC_BASE_URL` and the key variables are scrubbed so the fresh token goes nowhere else |
| `oauthProfile.js` | Asks `api.anthropic.com/api/oauth/profile` who an OAuth token belongs to (account, email, organisation). The identity `AccountManager` refuses a duplicate on, for a capture and for an account saved before identities were recorded (`recordIdentity`, fed by `UsageService` with a token the API just accepted). Not `~/.claude.json`: after an account switch its `oauthAccount` still names whoever ran `claude /login` last. Never rejects |
| `fileLock.js` | Cross-process advisory lock, used by the workflow store and by concurrent settings writers |
| `rendererSecurity.js` | The privilege boundary for the sandboxed windows. Wraps `ipcMain.handle`/`on` once so every handler answers only the registered main frame at its expected document URL, denies navigation and `window.open`, and gates renderer filesystem access behind an allowlist whose `canonical()` resolves existing ancestors so a new child under a symlink cannot escape. Keeps the credential and startup denials (`.ssh`, `.aws`, `.gnupg`, `.credentials.json`, shell rc files, autostart) above any grant. A remote (SSH) project is never granted: `projectGrantPaths()` skips any project with a `remote` block or an `ssh-remote://` path, worktrees included |
| `syncBundles.js` | Builds and validates the bounded payloads `SyncEngine` exchanges. `bundleHandler` covers the stores that are a list of self-describing items (skills, agents: both agent formats, deletion markers); `treeHandler` covers the stores that are a folder of files (global knowledge, workspace KB), with an optional index file written **last** so it never names an entry whose file has not landed. **Reads follow symbolic links, writes never create one.** A skill the user keeps elsewhere and links into `~/.claude/skills` is still that machine's skill, and refusing it failed the whole bundle: 3 links stopped 30 skills from syncing for five months. Containment stays where escape matters, on the write side (`safePath` refuses every component; `leaf: 'allow'` is read-only). A dangling link is skipped, and a link pointing at an already-walked directory terminates instead of recursing until the 5 MiB / 10 000-file caps trip. Both handlers expose a `selection` (`{ list, filter }`) so the engine can hold individual items back; a tree describes its items with `idOf` / `fromIndex` / `filterIndex`, which is why an index file inside the tree travels as a parsed object rather than as one more file |
| `rendererFiles.js` | Main-process half of the sandboxed renderer's `fs`/`path` bridge. Authorizes every path through `rendererSecurity.permitted()` before touching disk, and refuses a `readFile` whose flag would truncate. Its `PATH_METHODS` list is mirrored in `preload.js` because a sandboxed preload cannot import a shared constant; `tests/security/rendererBridgeSurface.test.js` keeps the two and the renderer's real usage in agreement |
| `cancellableOperation.js` | Registry behind the cancel/retry affordances: long local operations (database export, clone, scaffolding, large HTTP downloads) register here so the renderer can cancel one by id and retry it from its retained inputs |
| `runCommand.js` | Spawns an external command as a cancellable operation, streaming progress |
| `exportTable.js` | Database export as a cancellable, resumable operation |
| `projectCreation.js` | Git init and web scaffolding for a new project, preserving an existing destination rather than overwriting it |
| `secretBackups.js` | Finds the legacy plaintext secret backups earlier versions left behind and replaces them with verified encrypted copies. Recovery needs the original machine's keychain and writes to a separate, explicitly chosen file |
| `git.js` | 20+ git operations via `execGit()`, `checkGitAvailable()` (a local `git --version`, asked once at startup so a fresh install hears that git is missing, with an Install Git toast and the same button in the Git tab's empty state), status parsing, safe.directory, 15s timeout, worktree support. `findNestedRepos()` lists the repositories one or two folders below a project folder that is not one itself (outermost only, dependencies and hidden folders skipped), each with its branch, drift and change count: a readdir walk locally, one request on a remote host. `execGitResult`, `spawnGit` and `execGitCallback` route an `ssh-remote://` path to its host over the command channel before the local `existsSync` bail-out, with the same result contracts and a new `disconnected` reason; read-only commands share a 2 s cache per host, dropped by any write. The local argv of every command is pinned by `tests/utils/gitLocalArgv.test.js` |
| `commitMessageGenerator.js` | AI commit via GitHub Models API (gpt-4o-mini), heuristic fallback |
| `prDescriptionGenerator.js` | AI-generated PR descriptions |
| `shell.js` | Shell utilities, PATH resolution (macOS/Linux) |
| `httpCache.js` | Disk HTTP response cache |
| `machineId.js` | Stable machine identifier (telemetry + relay) |
| `zipProject.js` | Zip project for cloud upload (`archiver`) |
| `formatDuration.js` | Duration formatting helper |
| `terminalShells.js` | Issue #255: which shell a plain shell tab runs and which terminal application "Open in external terminal" starts. Detects what is installed (PowerShell 7, cmd, Git Bash found through git on PATH, WSL; `/etc/shells` on POSIX; Windows Terminal, macOS and Linux terminal apps), reads Windows Terminal's JSONC profiles, and resolves the settings: an id this machine lacks (a synced setting) opens the default shell with a notice in the tab, or refuses the external launch with a code the renderer translates. Never a shell, except Windows' `cmd /d /s /c start "" /D ...`, the only way to a console of its own outside the app's job object (a detached process gets none), built from quoted arguments that refuse `"` and `%`. Every function takes `deps` so all three platforms are tested anywhere |
| `inheritedEnv.js` | The environment the app was started with, for the shells it opens. The Agent SDK sets `NoDefaultCurrentDirectoryInExePath=1` in this process when it loads, and terminal tabs inherited it, so `cmd` stopped running a `.bat` from the current directory (node-gyp's winpty build, hence `npm run build` from the app's own terminal). Required first in `main.js`; `shellEnv()` puts the startup value back (absent if it was absent) under the PTY's extras |
| `sshCommand.js` | System OpenSSH discovery (System32 OpenSSH, then `where.exe`; `/usr/bin/ssh`, then `command -v`) and the argv builder: `--` right before the destination, `BatchMode=yes` for every non-interactive process, keepalives, ControlMaster on POSIX clients only, `-A` only when the profile opts in, never `StrictHostKeyChecking=no` |
| `sshDriver.js` | The POSIX sh driver sent over stdin on every lane (never written to the remote disk), the handshake script and its parser. The protocol is documented at the top of the file |
| `sshChannel.js` | One lane of the command channel: ready-marker scan past rc noise, a pure frame parser, FIFO queue, per-request timeout and `maxBuffer`, cancellation on a sibling lane (process group, then the request's process tree from `ps`, since dash as `/bin/sh` has no job control without a terminal), PUT uploads |
| `remoteFs.js` | File-system operations as one-line scripts over a lane (`stat`, `readdir` in one round trip, capped reads, `readRange` and forward `readLines` in chunks, atomic writes, `listFiles`, `grep`, `canonicalize` for the `ssh-fs` containment checks, the batched `listDirs` the explorer poller uses; reads over 256 KB can go through a one-shot exec), the one-request session listing (`listSessionFiles`: size, mtime, capped head and the title/timestamp lines of the tail of each transcript), plus the remote read/write blocklist |
| `sshClaudeSpawn.js` | Remote chat sessions: `prepareRemoteChat` resolves the project URI in main, connects the host and checks the handshake for `claude` (missing: "Claude Code is not installed on <host>"; older than the bundled CLI: a warning naming both versions), and `createRemoteSpawn` is the SDK's `spawnClaudeCodeProcess` hook: `ssh -T -o BatchMode=yes ... /bin/sh -c q(cd -- <path> && exec env <allowlist> <claude> <args>)`, never the command or cwd the SDK computed, never a local variable or credential on the remote command line. Also classifies ssh failures of a chat (255 and 127 only) |
| `remoteDirPoller.js` | Change detection for expanded remote directories: one batched `listDirs` per host every 4 s, diffed into the same `{ type, path, isDirectory }` changes chokidar emits. Only while the explorer is on screen and the window focused, never for a host that is not connected (the snapshots are kept, so the first listing after a reconnect is the resync), and replaced by a one-shot `inotifywait -m` when the handshake found one |
| `projectTarget.js` | `resolveTarget()`, the one place a path forks between local and remote. A local path comes back untouched; an `ssh-remote://` URI resolves only with a configured profile and inside a project registered in projects.json |

### Workflow Engine (`src/main/workflow-nodes/`)

**31 node types**, one `*.node.js` file each: `trigger`, `shell`, `claude`, `code`, `condition`, `loop`, `git`, `http`, `db`, `file`, `notify`, `notify_discord`, `log`, `variable`, `get_variable`, `transform`, `switch`, `wait`, `time`, `project`, `subworkflow`, `webhook`, `terminal`, `template`, `retry`, `error_handler`, `parallel_spawn`, `quickaction`, `session_recap`, `kanban_create_card`, `workspace_write_doc`.

Each node exports a schema + `execute(inputs, context)` and is auto-registered by `_registry.js`. `_projects.js` is a shared helper, not a node.

> There is **no** `src/main/workflow-triggers/`. Trigger definitions live entirely on the renderer side, in `src/renderer/workflow-triggers/` - the main process only needs the trigger *type* string, which `WorkflowScheduler` dispatches on.

### Issue Trackers (`src/main/issue-trackers/`)

Provider-neutral ticket layer behind the Tickets screen and the per-session Tickets tab. A provider is **one adapter file**, `<id>.tracker.js`, auto-registered by `_registry.js`; `_contract.js` states and checks what it must export. Whatever an adapter returns goes through the sanitisers in `src/shared/issue-trackers.js` (normalised issue, state categories, priority scale, query shape) before anything else sees it, because it is untrusted text on its way to `style` and `href` attributes.

Adapters are repository code, never loaded at runtime, for the reason `design/project-type-extensions.md` gives. Every adapter must pass `tests/issue-trackers/contract.test.js` with its own network fixture; `tests/issue-trackers/fake.tracker.js` is a complete adapter kept deliberately unlike Linear, the first real provider, so the core cannot quietly assume Linear. The contract, the decisions and the delivery plan are in **`design/issue-trackers.md`**.

`linear.tracker.js` is the one adapter shipped: Linear's GraphQL API with a personal key, sent bare in `Authorization` as Linear expects. Its `issues(sort:)` argument is marked internal, so only `createdAt`/`updatedAt` are ordered by the server and the `priority`/`due` sorts apply to the returned page. Every issue carries its `parent` (key, title, state); Linear has no count field, so the sub-issue progress (`subIssues: { total, done }`, done meaning done or canceled) of each listed issue and of each listed issue's parent comes from one extra `SubIssues` request per page, filtered on `parent.id`, a few points per child instead of a nested connection per issue. That request is decoration: if it fails the list stands without counts. Its fixture (`tests/issue-trackers/fixtures/linear.fixture.js`) is a fake endpoint over an invented workspace that *evaluates* the `IssueFilter` it receives and errors on a clause it does not know, so the filter tests check which issues come back rather than the shape of the filter. Connections are managed by `IssueTrackerService` and set up in Settings → Tickets (`ticketsSettings`). The service also serves the screens: `metadata()` (cached 10 min per connection), `listIssues()`, `getIssue()`, `updateIssue()` (only the fields the adapter declares writable, refused before any request otherwise) and `addComment()`, each result through the shared sanitisers, an unusable issue dropped and logged rather than drawn half-empty. `stateCategories` and `stateIds` are one Status filter (a state matches either); every other clause combines with AND.

## Renderer Process (`src/renderer/`)

### Initialization Flow (`src/renderer/index.js`)

1. Platform detection (class `platform-{win32|darwin|linux}` on body)
2. `utils.ensureDirectories()` - create data dirs
3. `state.initializeState()` - load all state modules
4. Load i18n with saved language or auto-detect
5. Initialize settings (apply accent color, custom agent/tool colors)
6. Register MCP, WebApp, FiveM, Workflow, Cloud event listeners
7. Initialize Claude event bus (hooks/scraping providers)
8. Load disk-cached dashboard data
9. Preload all projects (500 ms delay)

### Core (`src/renderer/core/`)

- `ServiceContainer.js` - lightweight DI container
- `BaseService.js`, `BaseComponent.js`, `BasePanel.js` - base classes
- `ApiProvider.js` - global API/IPC provider

### State Management (`src/renderer/state/`)

Base class `State.js`: observable, `subscribe()`, batched notifications via `requestAnimationFrame`.

| Module | Key state |
|--------|-----------|
| `projects.state.js` | projects[], folders[], rootOrder[], selectedProjectFilter, openedProjectId - CRUD, folder nesting, atomic writes, three-way merge on save, polled watch for writes from other processes |
| `projects.merge.js` | Three-way merge (base / ours / theirs) for projects.json, so a kanban board or worktree project written by another process survives a save from this renderer |
| `terminals.state.js` | terminals Map, activeTerminal, detailTerminal |
| `settings.state.js` | editor, accentColor, language, defaultTerminalMode, chatModel, pinnedTabs, sidebarOrder, shortcuts |
| `timeTracking.state.js` | per-session, 15 min idle, midnight rollover, monthly archival |
| `mcp.state.js` | mcps[], mcpProcesses, selectedMcp, 1000-entry log limit |
| `git.state.js` | gitOperations Map, gitRepoStatus Map |
| `fivem.state.js` | FiveM resource scanning state |
| `database.state.js` | Active connections, queries, schema |
| `workflows.state.js` | Workflow definitions, runs, history |
| `workspace.state.js` | Workspaces, KB docs, concept links, search |
| `parallelTask.state.js` | Parallel runs, tasks, branches |
| `accounts.state.js` | Claude accounts, active account, per-project binding, per-account usage |
| `backgroundTasks.state.js` | Background tasks per session, feeding the chat's tasks drawer |
| `errorLog.state.js` | Error log entries, level/domain filters, detected patterns |
| `remoteHosts.state.js` | Mirror of the SSH host profiles and each host's connection state (`ssh-status-changed`), for the remote project badges. Lists only, never connects at startup; `connectProjectHost()` runs when the user opens a remote project, and a host no open project uses is disconnected after 10 minutes. Forwards the window `online` event to main |

### Services (`src/renderer/services/`)

| Service | Purpose |
|---------|---------|
| `TerminalService.js` | xterm.js + WebGL (10k scrollback), mount, fit, IPC wrappers |
| `xtermLoader.js` | The one place `@xterm/*` is loaded. 719 KB of emulator that used to be in the startup bundle because five files require()d it at the top level, now fetched when a terminal is actually mounted. The core must be awaited before `new Terminal()`; the WebGL addon is attached afterwards, fire-and-forget, and is not fetched at all when the machine has no WebGL2 context — it has a DOM-renderer fallback, the core does not |
| `ProjectService.js` | Add/delete/open projects, editor integration, git status check |
| `SettingsService.js` | Accent color DOM application, notification permissions, window title |
| `DashboardService.js` | `buildXxxHtml()` helpers, data caching (30s TTL), disk cache. The project page and the overview open on a briefing built by `dashboard/briefing.js`: the week's cost, time and commits, the last Claude sessions with a Resume button, and what is waiting (uncommitted files, commits to push or pull, failing CI, open PRs, TODO count). It reads only what the app already collects (git, GitHub, time tracking, `CostService`, `claude.sessions`, the TODO scan), caches each source per project so the several paints of one render share a single fetch, and folds the older sections (code stats, contributors, commit graphs) into a closed `details` at the bottom |
| `TimeTrackingDashboard.js` | Charts & stats |
| `GitTabService.js` | Git UI helpers, status display |
| `McpService.js` | Load/save MCP configs from `~/.claude.json` |
| `SkillService.js` | Load skills from `~/.claude/skills/` with YAML frontmatter |
| `AgentService.js` | Load agents from `~/.claude/agents/` |
| `ArchiveService.js` | Monthly time tracking archival |
| `FivemService.js` | FiveM IPC wrapper |
| `ContextPromptService.js` | Library: context packs + prompt templates |
| `MarkdownRenderer.js` | Rich markdown with mermaid, katex, trees, timelines, compare, metrics, discord blocks, workspace blocks, parallel blocks, etc. |
| `NodeRegistry.js` | Cache workflow node schemas |
| `WorkflowGraphEngine.js` | Custom canvas graph editor - a zero-dependency Blueprint-style node editor that **replaced LiteGraph.js**. Split into `GraphModel` (nodes, links, typed pins, serialize), `GraphRenderer` (tinted headers, pins, widgets, links) and `GraphInteraction` (pan, zoom, drag, hit testing) |
| `ProjectTimeline.js` | Merges the six per-project record sets the app keeps in separate screens (commits, sessions, tracked time, workflow runs, parallel runs, artifacts) into one chronological list. Collects nothing new: the work is normalising six record shapes and three spellings of a timestamp onto one `{ ts, kind, title, subtitle }`. Every source loads independently and may fail on its own — a project with no remote, no workflows and no artifacts is the normal case, not an error |
| `DiffRenderer.js` | Renders a unified diff the way GitHub does: two gutters, hunk headers, syntax highlighting, word-level marks. Input is Claude Code's `structuredPatch`, which every file-editing tool call already carries in the transcript |
| `ArtifactService.js` | Renderer side of the artifact library |
| `ModelCatalogClient.js` | Renderer cache over `ModelCatalogService`. Loaded once per window, then kept current by `chat-model-catalog-changed` pushes; `subscribe()` is how the chat footer learns to repaint. **A push repaints; it never re-derives a running conversation.** The handler does not talk to the SDK, so moving the chip or the effort level on a tab that already has a session would leave the footer naming something the turn is not using, and would arrive without the parking a mid-turn pick goes through. Only a tab with no `sessionId` re-resolves — that is the one this exists for, the one that opened against the offline fallback before the CLI answered |
| `VoiceCaptureService.js` | Microphone capture, VAD and PCM hand-off to `VoiceService` in main |
| `MentionSourceRegistry.js` | Pluggable registry feeding **both** the ChatView `@`-mention dropdown (`surface: 'mention'`) and the Ctrl+P quick picker (`surface: 'palette'`). Sources live in `mention-sources/`. A source may give its chip a `chipLabel` and a `resolve(data, ctx)` that computes the chip's content at send time; `@tickets` uses both, sending the ticket's current status, description, comments and sub-issues, and linking it to the session. A source's `id` must equal its keyword without the `@`: the dropdown filters on the id as the user types |
| `BackgroundTaskReconciler.js` | Decides when a background-task card whose end was never announced should be settled anyway. The CLI describes tasks through two feeds: `task_started`/`task_notification` are edge bookends and the only source that knows *how* a task ended; `background_tasks_changed` carries the full live set and is authoritative about *whether* one still runs |
| `IdleAnimationPauser.js` | Pauses every infinite CSS animation while the window is unfocused. A composited animation forces a compositor frame per vsync and the cost grows with document size - on a 68k-node transcript a single 13px spinner cost ~30% of a core. All perpetual animations here are "still working" indicators, so freezing them while the user is elsewhere changes nothing actionable |
| `WorkflowSchemaCache.js` | Workflow schema cache |
| `SessionRecapService.js` | Auto-generated session summaries |
| `PilotReports.js` | What a topic's sessions send up to its pilot (`PilotGuard` in main holds the call, this side knows the topics). `done`, `ready` and `question` go straight to the pilot as a `<pilot-report>` message (`chat/relayedReports.js`), short by rule: a done report's details are cut at 600 characters, its links and proof line apart. A question also holds the reporting tab (`onHold` of kind `question`, `terminal/sessionHold.js`). Found work lands as a card on the pilot (`termData.pilotReports`, `chat/pilotReports.js`) for the user to turn into a ticket and a session of its own, hand to Claude, or ignore. The ticket (`openSession`) goes in the reporting session's tracker and its ticket's team (`ticketRef`), else the only connected tracker that can create one and its only team, else a team the user picks on the card's button, never the first of several; where it goes is asked as the card lands (`resolveTarget`), the button is drawn only where it can succeed, and the card shows each step (ticket, worktree, session) while it runs, a second click making nothing. Nothing goes into a pilot's conversation while it waits on the user (`pendingPermission`): the report is held on its card, saved with the tab, and every held report goes as one message once the prompt is settled (`releaseHeld`). A pilot with cards to act on reads as waiting on the user on its chip, its row, the board and "Your turn" (`topics.js openReports`) |
| `SessionWaits.js` | Dated waits, renderer side. Puts each wait on the chat tabs of its conversation (`termData.wait`, not saved with the tab: a restored tab gets it back from main), which is what the tab's clock and the chat's banner (`chat/waitBanner`) read. A due wait brings its conversation back: reopened in a background chat tab if closed, then its prompt sent (`auto`, the user's choice per wait) or a notification and a Resume in the banner. Settled once the conversation works again after being seen idle, or when the user closes its tab. Waits due at launch wait for `ready()`, after the restore, so a tab is never opened twice |
| `TicketSessions.js` | A ticket's session in a worktree of its own, started from the Tickets screen, from a session's Tickets tab (one ticket, or every linked one without a session, in that tab's topic, which it pilots, or a new topic first: `forTab`), or from a pilot's found-work card: a git worktree beside the project (the "New worktree" modal's `<project>-<branch>` rule) on the tracker's branch name or `key-slug`, reused when one already has the branch, an existing local or remote branch checked out rather than recreated. The chat opens there named after the ticket (name locked), the ticket linked, and an English brief (worktree, branch, open a pull request, then the ticket; in a topic with a pilot, what goes to the pilot and that found work is reported rather than filed) left in the composer from the Tickets screen, sent at once from a Tickets tab or a card. The tab records its ticket (`ticketRef`, `ticketConnectionId`, saved with it; also set by `terminal_create` with a `ticket`), which is how a Tickets tab finds the session already on a ticket. A worktree git refuses is an error toast and no session, never a fallback to the project's folder. Goes through the existing `git-worktree-*` handlers only |
| `ProjectTypeExtensionLoader.js` | Renderer side of third-party project types. Returns before the IPC call when `projectTypeExtensionsEnabled` is false, so a machine that has never opted in never looks at the directory, and folds every load failure into one Toast rather than a stack of them. Written not to reject: it runs on the boot path |
| `TerminalSessionService.js` | Session naming, pins, history |
| `BuiltinSystemPrompts.js` | Built-in system prompts |
| `markdown/` | Modular renderer subsystem (configure, streaming, postProcess, interactivity, blocks) |
| `discovery/` | Contextual feature suggestions: a toast naming a feature at the moment it helps ("Show me" / "Don't show again"). `engine.js` owns every reason to stay quiet, and none of it is per rule: at most one suggestion in 24 hours across all rules, never while a Claude turn runs in any tab or a card waits for an answer, never over a modal or with the window in the background, not in the first 90 s, and never again once dismissed, acted on, shown `maxShows` times or inside the rule's cooldown. A match at a bad moment is held (10 min) and offered when the moment clears. A rule never fires for a feature already in use: `usedWhen` keys (`tab:<id>` is recorded for every screen opened) plus an optional live `isUsed` probe, remembered once true. Rules are declarative, one `rules/<id>.rule.js` each plus a line in `rules/index.js`: triggers, condition, i18n keys, action, cooldown. Signals are observed (tab counts, opened project, hook prompts, active screen, every screen switch) or reported through `report()` / `markUsed()` by their owners (ChatView, GitChangesPanel, the usage chip, the command palette). State is `discovery.json` (prompt hashes and counts, never prompt text); unreadable means no suggestion and no write for the session. `discoverySuggestionsEnabled` turns it all off. Navigation is the renderer's, through `setCallbacks`, as in `WhatsNew`; an `action` of `{ type: 'palette' }` instead dispatches `ct-open-palette`, the one way into the command palette the titlebar pill and the tray also take. Parallel Tasks are left to the chat's `parallel-suggest` block |

### UI Components (`src/renderer/ui/components/`)

`ProjectList`, `ProjectBar`, `TerminalManager`, `ChatView`, `FileExplorer`, `FileViewer`, `Modal`, `CustomizePicker`, `QuickActions`, `ContextMenu`, `Tab`, `Toast`, `ClaudeMdSuggestionModal`, `AccountMenu`, `AccountSwitchModal`, `accountSwitchCarry`, `AccountLoginModal`, `TranscriptPruner`, `WhatsNew`, `ControlTowerIncidents`, `usageChip`, `accountUsage`, `RemoteProjectModal`, `RemoteHostBadge`, `ticketsSettings`, `AmbiencePopover`, `NewProjectModal`, `EmptyState`, `ProjectImportModal`, `GitHubConnectModal`, `terminalShellSettings`, `settingsSearchMatching`, `MoveBoard`.

`NewProjectModal` is "New project" in one screen: source (existing folder / create / clone / template), name, location, a type chip row preselected from the folder's content (`utils/newProject.js` `detectProjectType`), colour and group, the per-type fields behind "More options", and "start a conversation right away". Everything that would make Create fail is checked as the user types (`validateDraft`), including a duplicate before a clone starts. The parent folder of the last creation is `projectsRootDir`, granted to the renderer at boot by `rendererSecurity` (never the home folder or a filesystem root, `isGrantableProjectsRoot`) and used as the folder dialog's `defaultPath`. A folder dropped on the projects list or the project bar opens it prefilled, then the folder dialog on that folder, since only the dialog grants a path. A project can carry its own picture as its glyph (Customize, Icon tab, "Image…"): `utils/projectImage.js` reads the file the dialog granted, crops it to a centred 96px square and stores it on the project as a small webp data: URL (`project.image`, `setProjectImage`), re-checked by `isSafeImage` before every render since projects.json is writable by other processes. `AmbiencePopover` is the titlebar's ambience button: theme strip, sound, animation, zen mode.

`RemoteProjectModal` is "Open Remote Project" (choose an SSH host, browse its directories, open, create, `git init` or clone a folder) and also hosts the SSH profile editor that Settings → SSH hosts reuses, plus the "Verify host" view, a small xterm running OpenSSH's own host key prompt. `RemoteHostBadge` draws the host label and the state-coloured dot remote projects carry in `ProjectList` and `ProjectBar`, and `refuseForRemote()` turns a capability row of `src/shared/remote-capabilities.js` into a toast so a disabled action never fails silently.

`EmptyState` is the one empty-screen block every panel shares (`createEmptyState` / `mountEmptyState`): a title, a sentence saying what the screen is for in terms of the user's problem, one primary action, optional example chips and secondary links. It never acts before a click: an example pre-fills the panel's existing form or wizard, which the user still confirms. An item carrying `requires: { project, feature }` is checked with `can()` from `src/shared/remote-capabilities.js`; refused, it is drawn disabled, its click does nothing, and the row's translated reason is shown under it. Its text goes in through `textContent`; `icon` is the only markup and must be a static SVG from the caller. Its strings live under `emptyStates.*`.

> `ChatView.js` is 8,641 lines, `renderer.js` 7,654 and `TerminalManager.js` 4,539 - still the three largest files in the repo, ~20,800 lines between them, and still past the point where they should be split. Splitting is underway and has its own conventions, below. Prefer adding new chat behaviour as a sibling module over growing `ChatView.js` further.

**`components/chat/` and `components/terminal/`** hold what has been lifted out so far, following `src/renderer/services/markdown/`: `chat/` has `gitTab` (the session's Git tab. Its open pull requests' checks are the session's CI, shown as a dot on the tab button and the only thing it reads while hidden. Nothing is read while the chat is off screen, and the first read waits until the chat is first shown, so restored background tabs cost nothing at startup; this replaced the project bar's CI pill, which read the project folder's branch and so never followed a worktree. A session that worked in worktrees is drawn as a list of its pull requests rather than a card per worktree, and the rows that need the user are counted on the tab button), `sessionPrs` (what that list is made of, pure: a row per pull request or per branch that needs one, one verdict each from the first rule that applies, so a red check is never hidden behind a pending review; groups for what needs the user, what waits on someone else, ready and done; and the prompts its buttons draft for conflicts, a base to merge in and a review to address), `ticketsTab` (the session's Tickets tab: linked tickets with live status, nested under their parent the way the Tickets screen nests them, an unlinked parent shown for context with a button to link it, Link search, state menu, pending suggestions, and a recap of the session drafted as a comment, published only on an explicit click; each linked ticket opens a session of its own in its worktree and this tab's topic, or shows the one already on it, and "Open N sessions" opens one for every ticket without, after a confirm, through `TicketSessions.forTab`), `ticketSuggestionCard` (the card in the conversation asking about detected tickets; DOM only, never sent to Claude nor exported, one per batch gathered over 600 ms and shown at the end of a turn), `ticketsWiring` (what ties the Tickets tab to the conversation: those cards, the Git tab's branch and PR title handed to detection, the recap draft), `sessionMessages` (what one session sends another, `tab_send` or a `terminal_create` brief, framed as `<session-message from tab>` on its way in so neither the receiving session nor the user takes it for the user's prompt, with `sender="pilot"` when it comes from the receiver's topic's pilot; drawn apart from the user's pills, open under who sent it, and in the sending chat as a folded "To" line in place of the tool card), `relayedReports` (a report to a topic's pilot as the pilot reads it, `<pilot-report kind from tab title>`, and as the chat draws it: the same frame folded to one line, three or more in one message folded into a single line with a tally per kind), `pilotReports` (the cards above a pilot's composer: found work to hand to Claude or ignore, held reports grouped into one line that leads to the prompt they wait on, the older cards folded past three; what a card offers is built in one place, `actionsFor`), `liveCards`, `resultParsing`, `compactReport` (folds the hook reports `/compact` prints, each with its whole command line, under one summary line), `contextSuggestions`, `followupChips`, `lightbox`, `exportConversation`, `contextUsage`, `contextHandoff` (past the threshold set in the chat settings, the session writes a handoff summary as one more turn at the end of a turn, and the tab carries on in a new session whose first prompt carries it, under a divider; a message typed meanwhile is held and opens that session; both prompts are tagged so a replay draws them as a notice and a divider; while it is on, each session also hands the CLI an `autoCompactWindow` 10% above the threshold, through the SDK's flag settings, which is what bounds a subagent's window and a turn that runs far past the threshold, and each subagent card shows its own window), `idleHibernation` (a chat tab idle for `chatHibernateMinutes`, 15 by default and 0 for never, closes its CLI process and goes back to the state of a restored tab, so the next message resumes it with `--resume`; never the open tab, nor while a turn, an unanswered card, a queued message or switch, the handoff summary, a running background task, a claude.ai mirror or a lost SSH connection is in play, nor a session that could not be resumed. Nothing on screen changes, and the close and the wake carry `hibernate` so the workflow triggers do not see a session end and start), `idleCompact` (see "Idle compaction" under Key Implementation Details), `transcriptSearch`, `attachmentTray`, `elapsedTimer`, `sidePanel` (the column beside the transcript: the session brief on top, then its branches and its tickets, its background tasks last once it has some, scrolled as one. Each section folds from its header, which sticks to the top while its section scrolls under it. It starts collapsed. Collapsing the column, and each fold, is one choice for every chat tab, a body class remembered in localStorage; collapsed, it leaves a strip on the right edge, like the projects column's on the left. The strip and a folded header keep the signals: a dot when the brief is behind or a detected ticket waits, a red one when a branch needs the user, a pulse while a task runs. A task starting never reopens or unfolds anything), `sideGit` (that column's Branches: every branch the session worked on, one line each, with its pull request as a chip coloured by the Git tab's verdict. It reads nothing itself, only what the Git tab last read (`onOverview`); a row opens the Git tab on that row (`gitTab.reveal`), the chip opens the pull request), `sideTickets` (that column's Tickets: linked tickets by state, then detected ones with Link and Ignore on the row. Ticket states come from the Tickets tab's cache (`getIssue` / `loadIssues`), shared so the tab and the column never read one ticket twice within 30 s; a row opens the tab on that ticket), `sessionBrief` (the brief at the top of that column: the cached one is read when the column is on screen and at each turn end, a hidden tab marked stale catches up when shown again, and a new one waits for a click; the update button is always there, greyed while there is nothing new. `sessionBriefEnabled`, beside AI tab naming in the settings, turns it off and stops those reads: the column is then the tasks' alone, and only there once the tab has some), `remoteSession` (the host bar, host hold, "connection lost" banner and resume of a remote SSH chat), `projectMentions` (`@git` and `@todos`, read on the host of a remote project and failing closed while it is away), `orphanSubagents` (frames from a subagent with no card left, a background agent past the turn that launched it or one launched before the tab was restored: they open a card of their own, named from the background-task records, instead of being drawn as the session's own and pushing an open question out of view), `actionCard` (what a `request_user_action` card becomes once answered: it stays where it was asked, as one line saying how it ended, the user's note or reason under it and the steps a click away. It has no tool card above it, so this is the call's only trace in the conversation. A replay draws it from the tool_result, the transcript's only record of the answer, read back by `readUserActionResult` in `src/shared/user-action.js`) and `questionPreview` (the `preview` an AskUserQuestion option carries, a draft or a mockup the CLI shows beside the options: one pane per option, the selection deciding which one shows); `terminal/` has `fileLinks` (clickable file paths that open in the Files screen), `osc52`, `programStatus` (OSC 7501, the Program Status Protocol: it answers the CLI's `OSC 7501 ; ?` probe through the PTY and reads the main session's `state` / `kind` back, background tasks with an `id` ignored. The answered CLI drops the spinner and sparkle from its tab title, so the title is handed to the working / ready machine with that prefix rebuilt from the state. Windows ConPTY answers the probe batch's DA1 itself and never passes a reply through, so there the CLI never confirms and titles go through untouched), `claudeSignals`, `keyBindings`, `sessionCards`, `markdownViewer`, `remoteTab` (the host badge, host hold, "connection lost" overlay and respawn of a remote SSH tab), `splitLayout` (the split view: up to four tabs of one project side by side, a binary tree per project whose leaves are tab ids, one tab per pane under the single tab bar, the focused pane being the active terminal; see "Split view" under Key Implementation Details) `topics` (tab topics, pure: a topic lives on its tabs (`termData.topic`) and nowhere else, so it ends when its last tab closes and there is nothing to clean up; the palette, the tab menu's entries, what a session asks of the user as a topic's chip and its row read it (`topicRowRank`), who can pilot a topic (`canPilot`, a chat session) and the sessions that keep its pilot open (`pilotChildren`), and the tab a close hands over to inside its group), `topicDialog` (a new topic's name and colour, like Chrome's tab group editor, and for a chat tab an unticked "This topic has a pilot" box), `tabStrip` (keeps the active tab in view in the sessions bar, past the topic's sticky pilot, and in place while a topic's row sorts itself), `yourTurn` (the "Your turn" button at the end of the sessions bar and its shortcut, Ctrl+Shift+J by default: every session waiting on the user in any topic or project, read as its topic's chip reads it (`topicRowRank` 0), opened oldest first, the caret listing them with why and for how long, then a way back to the tab the tour started from) and `ticketsButton` (one button in the session bar for the active terminal-mode Claude session: the Tickets component in a popover, keyed by the CLI session id the hooks report, and a toast with a Review action for what detection finds in any terminal session, once per ticket).

Two things make this harder than it looks and set the shape of the modules. `ChatView.js`'s body is a single ~8,600-line closure, so every helper in it closes over the same mutable session state; a unit only comes out as a `createXxx(deps)` factory taking its dependencies explicitly, reading late-bound ones (`getPruner`, `getInputEl`, `getProject`) through getters, and owning its own `destroy()` rather than leaving listeners for `createChatView`'s to remember. And the units have real couplings worth naming rather than hiding: `attachmentTray` reaches the mention rail because an attached file *is* a chip there, and `transcriptSearch` has to suspend the pruner because it walks the mounted tree.

The tests are the point, not the line count. Everything listed above was unreachable from a test while it sat mid-closure, and `sessionCards` is what that costs: `renderer.js` held a second copy of four of its functions, and that copy's date formatter knew only French, so the sessions modal showed Spanish, Indonesian and Chinese users their dates in en-US. Extract with cover, or the next copy drifts the same way.

`ProjectBar` vs `ProjectList` is the `navigationMode` setting: a horizontal project tab bar, or the classic projects sidebar column.

`layoutMode: 'focus'` (`src/renderer/ui/focusLayout.js`) is a layer over either: one header in the titlebar (project and session menus, a new-session button, the git tools row, a Cmd/Ctrl+K search field, a Screens grid, a Stats popover holding the usage and time widgets, a running-tasks pill shown only while background work runs (its popover lists running and just-finished tasks from `backgroundTasks.state.js`), ambience, settings) while the sidebar, the project bar and the session row are hidden, not removed. Every menu drives those hidden elements (a screen is its nav tab's click, a session its tab's click, a right-click on a session row is forwarded to the tab's own context menu), so no behaviour is duplicated. The tools row and the two titlebar widgets are moved, like `navigationMode.js` moves its shared nodes, and given back on the way out. The command palette also opens in-app on Cmd+K (macOS) / Ctrl+K (elsewhere, except inside a terminal, where Ctrl+K is the shell's) and lists every screen as "Go to".

### UI Panels (`src/renderer/ui/panels/`)

| Panel | Purpose |
|-------|---------|
| `SettingsPanel` | App settings, accent color, language, editor, startup, hooks |
| `GitChangesPanel` | Git status, staging, commit, push/pull, inline diff viewer, worktree switcher |
| `McpPanel` | MCP servers (start/stop, config, logs) |
| `PluginsPanel` | Claude Code plugins (browse, install, uninstall, update checks) |
| `SkillsAgentsPanel` | Skills + agents library with syntax-highlighted editor |
| `MarketplacePanel` | Skill marketplace search + install |
| `MemoryEditor` | Edit global / settings / project `CLAUDE.md` + Global Knowledge entries |
| `ShortcutsManager` | Customizable keyboard shortcuts |
| `RemotePanel` | Remote control (PIN, QR code, server status) |
| `ControlTowerPanel` | Every live Claude session on one board, grouped by what it needs from the user - waiting, working, resting - and never by project, because "who is blocked" is the only ordering a board of a dozen sessions stays readable under. The project is a label on the row. Three things are done without leaving it, which is the whole reason it exists: settle a permission, a question or a plan; interrupt a turn in flight; restart a resting session from a one-line composer. Everything else is one click into the tab. Drawn with the dashboard's own `sectionHeadHtml` / `icon`, so the two screens that summarise the user's work cannot drift. Colour is reserved for meaning (the status dot, and a tinted edge on the section that is the user's turn); the status is said in words on the row rather than in a badge. `refresh()` is the one "the world may have moved" entry point: sweep the terminals, then draw - `_render()` itself never scans, so an event handler that moved one agent pays for a draw and nothing more |
| `ParallelTaskPanel` | Parallel run orchestration (start/cancel/merge/cleanup), per-task diff, terminal |
| `SessionReplayPanel` | Timeline replay of past sessions, video-scrubber, Q&A cards |
| `WorkflowPanel` | Visual node-based workflow editor (custom canvas engine), run history, AI assistant. Its "simple mode" tab is `TasksView` |
| `WorkflowMarketplacePanel` | Share / import workflows |
| `WorkflowHelpers.js` | Helpers for the workflow panel |
| `WorkspacePanel` | Workspace KB + advisor chat + concept links |
| `DatabasePanel` | Multi-driver data browser, SQL editor, Redis tree-view |
| `KanbanPanel` | Kanban board (tasks by column) |
| `CloudPanel` | Cloud sync with per-entity toggles, project upload/download, diff modal |
| `ConnectivityPanel` | Unified local remote + cloud connectivity status (Local / Relay / claude.ai sub-tabs). The relay sub-tab used to read "Cloud", which users took for Claude's own cloud; claude.ai/code sessions are listed under claude.ai |
| `ClaudeRemotePanel` | Connectivity → claude.ai: the conversations currently shared, with a way back to each tab. Its settings live in Settings → Claude → Remote Control |
| `FilesPanel` | The file explorer as a screen of its own: project tree on the left, selected file on the right, per-session diffs rendered like GitHub via `DiffRenderer`. Reuses `FileExplorer` rather than rewriting its 60 KB of behaviour, so it binds to the same fixed ids. The right pane is `FileViewer`, which reads a file up to three ways: rendered, source (markdown only, since every other text file is already its own source) and the session's diff. Its markdown borrows the chat's typography by carrying `chat-msg-content`, because that is the only class the app's markdown rules are scoped to. Nothing is cached, so its reload button is a repaint |
| `ArtifactsPanel` | Gallery of **published** artifacts for the current project - the local equivalent of Claude Desktop's artifact list. These come from the SDK's `Artifact` tool, so each has a real title, subtitle, emoji and shareable URL. Deliberately not the extracts the store also holds |
| `TasksView` | The "simple mode" tab of the workflow panel. A task is a workflow with `mode: 'simple'`; the user edits what / when / where and `src/shared/simple-task.js` compiles the cron expression, graph and steps. It writes the same workflow object the advanced editor writes, through the same `workflow.save` IPC |
| `ErrorLogPanel` | Error log viewer with level/domain filtering, pattern detection, AI diagnosis and export |
| `IssuesPanel` | The **Tickets** screen, under Git in the sidebar: every ticket of the connected workspace (whole workspace, not the current project), quick "mine" chips, search, Status / Assignee / Priority / Labels menus plus one per facet the adapter declares, grouping and sorting, and a detail pane with description, sub-issues and comments. A **List / Board** toggle: the board's columns are the shared categories the tracker uses when several teams are listed (or when its states belong to no team) and that team's real states when one is, and dragging a card writes the state (in category mode, the first state of the card's own team in that category). State, assignee and priority also change from the detail pane, and **Start a session** opens a chat on a chosen project with the ticket linked and its content prefilled, unsent, in the ticket's own topic, none, or an open one (a pilot's listed first and named so): by default in its own git worktree (`TicketSessions.js`), otherwise optionally checking out the branch name the tracker gives (created if new; a failure is said and does not stop the session) and moving the ticket to its team's first started state, each offered only when the tracker has one. Writes are optimistic, undone on refusal, and bump the request sequence so a refresh already in flight cannot paint the old state back; a moved card survives background refreshes until the view changes, so a card dropped on Done does not vanish from a view of open tickets. The `dragover` handler reads the column from the event target and only writes a class when the column changes. Sub-issues sit under their parent, Linear-style (`nestIssues` in `issueView.js`): under the parent row when it is listed, otherwise under a context row drawn from what the child carries, shared by its siblings, so a sub-issue grouped apart from its parent still shows where it belongs; a parent shows its sub-issue progress (`1/3`) on the list, the board and the detail, and a sub-issue's detail leads back to its parent. Lazy-loaded. Its pure half (view to query, issues to groups, all HTML) is `issues/issueView.js`; the Status menu merges same-named states across teams and sends a whole category as a category. Refreshes every 60 s only while shown, focused, and not mid-drag or mid-write, drops any answer older than the latest request, and keeps its state when the tab is left |
| `ThemeStudio` | Settings → Themes: theme gallery with live thumbnails, the theme editor (scene, scene parameters, palette, glass, terminal colours, soundscape, with a WCAG contrast badge and live preview through `ThemeEngine.preview`), JSON import/export (clipboard), and the scene, sound and layout options. Writes settings only |
| `CostPanel` | The Cost tab: API-equivalent cost per account, project, model and day, for this week, last week, 7 / 30 days, this month or all time. Its weekly-limit card splits each account's percentage into this machine's share (a maximum) and everyone else's (a minimum), with the price floor of 1% behind it, from `CostService.getQuotaEstimate`. A second view, **Automations**, shows what each automation cost (runs, cost, cost per run, the accounts it spent, last run) from `CostService.getAutomationReport`; those runs are not in the overview, whose transcripts never hold them |

A project dashboard has four sub-views, switched by `viewOf`/`setView` and rendered from `DashboardService`: **Cockpit** (the default), **Project**, **Kanban** (delegated to `KanbanPanel`) and **Timeline**; the all-projects dashboard has **Cockpit** and **Projects**. The view picked last is kept per dashboard in the `dashboardViews` setting. The Cockpit is the sessions board (`MoveBoard`, columns from the pure `services/dashboard/moves.js`): every Claude session, grouped by topic, in the column of who has the move (you / working / pending / resting), with the count of cards waiting on the user on the Dashboard tab and the dock. Above the board, the all-projects Cockpit says **Agents waited on you** (`services/dashboard/waits.js` pure, `services/dashboard/waitLog.js` state and file, started at boot): the time sessions spent blocked on the user, read with the board's own `sessionMove` (a plan, a question, a pilot's open reports, an action, a permission, a CLI waiting for an answer, a dated wait whose date has come; not an unread result, not an error), each session counted on its own, summed per day in `agent-waits.json` and compared with the same days of last week. A gap of more than 5 min between snapshots (a one-minute tick runs even hidden) is a machine asleep, not a wait; waits still open at quit count up to it and are written synchronously. An unreadable `agent-waits.json` latches saving off for the session, as `timetracking.json` does. The Cockpit and the timeline load their own data and skip the project scans: the board reads each session's pull requests through `git.sessionOverview`, at most once a minute per session and only while it is on screen, and the timeline goes through `ProjectTimeline`, which caches the collected events for 30 s so changing the period or a filter chip redraws without six more round trips, and `invalidateCache()` drops that cache alongside the dashboard one.

### Features (`src/renderer/features/`)

| Feature | Role |
|---------|------|
| `KeyboardShortcuts.js` | `Ctrl+T` new terminal, `Ctrl+W` close, `Ctrl+P` command palette, `Ctrl+,` settings, `Ctrl+Tab`/`Ctrl+Shift+Tab` terminals, `Ctrl+Shift+E` sessions, `Ctrl+Shift+D` / `Ctrl+Shift+S` split right / down, `Ctrl+Arrow` switch terminal/project, `Escape` close overlays |
| `QuickPicker.js` | Command Palette - fuzzy search over projects, commands, quick actions |
| `DragDrop.js` | HTML5 drag-drop for projects/folders + files-from-explorer into chat |
| `FileLinkHistory.js` | Back / forward for the jump a clicked terminal path makes into the Files screen: Alt+Left or the mouse back button returns to the terminal, Alt+Right or forward reopens the file. Listens in the capture phase (xterm eats keydown otherwise) and only consumes a gesture when there is a step to take from the current screen |
| `mcpTabTicket.js` | The ticket an agent passes `terminal_create`, turned into the link a new chat tab starts with: the `{ ref, connectionId, title }` the Tickets panel passes as `initialTickets`. Each connected tracker is asked for the key in turn; one no tracker knows gives a note for the tool's answer instead of a link |

**Global shortcuts** (main process): `Ctrl+Shift+P` quick picker, `Ctrl+Shift+T` new terminal.

### Events System (`src/renderer/events/`)

| Module | Purpose |
|--------|---------|
| `ClaudeEventBus.js` | Pub-sub for SESSION_START/END, TOOL_START/END, PROMPT_SUBMIT |
| `HooksProvider.js` | Event detection via Claude hooks (HTTP event server) |
| `ScrapingProvider.js` | Fallback event detection via terminal output parsing |
| `index.js` | Provider selection, wires consumers (time tracking, notifications, dashboard) |

### Workflow UI (`src/renderer/workflow-fields/`, `src/renderer/workflow-triggers/`)

**14 custom fields:** `account-picker`, `agent-picker`, `claude-config`, `cron-picker`, `cwd-picker`, `db-config`, `loop-config`, `project-config`, `skill-picker`, `sql-editor`, `subworkflow-picker`, `time-config`, `trigger-config`, `variable-autocomplete`, plus `_registry.js`.

**12 trigger types**, one `*.trigger.js` each: `manual`, `cron`, `hook`, `webhook`, `on_workflow`, `chat_message`, `file_change`, `git_event`, `project_opened`, `terminal_exit_code`, `claude_session_start`, `claude_session_end`.

### Viewers (`src/renderer/viewers/`)

- `pdf-viewer.js` - PDF rendering via `pdfjs-dist`
- `three-viewer.js` - 3D model (.glb/.gltf/.obj) via `three`

### Internationalization (`src/renderer/i18n/locales/`)

- **Languages:** French (default), English (fallback), Spanish, Indonesian, Simplified Chinese, Brazilian Portuguese (`fr.json`, `en.json`, `es.json`, `id.json`, `zh-CN.json`, `pt-BR.json`)
- **Keys:** 5323 per locale, all six in exact sync (enforced by `tests/i18n/i18n-coherence.test.js`)
- **Loading:** only `en.json` is bundled eagerly, as the guaranteed-loaded fallback for `t()`; the others are fetched by `initI18n()`
- **Detection:** auto-detect from `navigator.language`, `DEFAULT_LANGUAGE` is `fr`
- **Usage:** `t('projects.openFolder')`, `t('key', { count: 5 })`, `data-i18n="..."` for static HTML
- Error messages in main process must be in English.

## Project Types (`src/project-types/`)

Pluggable type system: `base-type.js` + `registry.js`. Types: `general`, `api`, `fivem`, `minecraft`, `python`, `webapp`, `discord`.

Each type is split in two. `<type>/meta.js` is its **identity** — id, nameKey, descKey,
category, icon — required eagerly by `discoverAll()`, because the wizard and the sidebar
draw from it at boot. `<type>/index.js` is its **behaviour**, and it is `import()`ed by
`ensureLoaded()` only when something needs it: the boot path loads the types present in
`projects.json`, the new-project wizard and the settings panel load all of them, and a
`projectsState` subscription catches a type that arrives later (drag-drop, the MCP
`project_create` tool, a cloud pull, the three-way merge). A type that is not loaded
answers every hook with the BASE_TYPE no-op, so anything that can reach a hook must have
awaited the load first — the three caller shapes and why each is safe are documented in
the header of `registry.js`. `index.js` spreads its own `meta.js` so the identity has one
source of truth.

Callers that hold a project ask `registry.forProject(project)`, not `get(project.type)`:
for a local project it is exactly that, and a remote (SSH) project always gets the general
type, so no type dashboard, run panel, sidebar button, menu item, per-type setting or delete
hook runs for one (the `typeDashboards` row of `src/shared/remote-capabilities.js`).

Each type typically provides `main/[Type]Service.js`, `main/[type].ipc.js`, `renderer/[Type]Dashboard.js`, `renderer/[Type]ProjectList.js`, `renderer/[Type]RendererService.js`, `renderer/[Type]State.js`, `renderer/[Type]TerminalPanel.js`, `renderer/[Type]Wizard.js`, `i18n/{en,fr,es}.json`.

**Discord** also ships a code generator, embed builder, and component builder for visual Discord bot development.

### Third-party extensions

The registry also loads types from `~/.claude-terminal/project-types/<name>/`, and they are **declarative only**: a `project-type.json` manifest plus optional `i18n/<lang>.json` files. No third-party JavaScript runs, in either process. `src/project-types/external-type.js` builds the descriptor out of the manifest using first-party code, so an extension contributes strings, a colour and detection markers — never behaviour.

That restriction is the design, not a stage of it. The renderer half of a project type would hold the whole `electron_api` surface and the main half unrestricted Node; and because the CSP here is `script-src 'self' 'unsafe-eval'`, a `new Function(source)` loader would *work*, which is what makes the wrong implementation the easy one. The full argument, including what it would take to open the main half later, is in **`design/project-type-extensions.md`** — read it before widening this.

Two consent gates, both required: `projectTypeExtensionsEnabled` (off by default) and the per-extension `enabledProjectTypeExtensions` allowlist. The gate is checked in the renderer *and* re-checked in `ProjectTypeExtensionService`, so a renderer bug is not enough to turn the feature on. Nothing is ever fetched — an extension is a folder the user put there.

Ids are registered as `ext-<id>` so an extension cannot shadow a built-in, and its translations are namespaced `ext.<id>.name` / `ext.<id>.description` so it cannot reword a first-party string. A worked example lives at `src/project-types/examples/rust/` and is validated by the test suite; it is documentation, not a migration. `registerAllMainHandlers()`, `initializeAll()`, `cleanupAll()` and `getAllPreloadBridges()` in `registry.js` remain **dead code** — every built-in's main half is still wired by hand in `src/main/ipc/index.js`.

## Remote Control & Cloud

- **`remote-ui/`** - PWA (`app.js`, `index.html`, `style.css`, `sw.js`, `manifest.json`, `i18n.js`, icons). Bundled as `extraResources`.
- **`RemoteServer.js`** - Dynamic-port WebSocket server, 6-digit PIN auth, QR code via `qrcode` package.
- **`CloudRelayClient.js`** - Self-hosted Docker relay (WSS), allows remote-ui access outside local Wi-Fi.
- **`SyncEngine.js`** - Bidirectional desktop <-> cloud sync. 12 entities, one toggle each: `settings`, `projects`, `timetracking`, `mcp`, `skills`, `agents`, `memory` (global `CLAUDE.md`), `hooks`, `plugins`, `knowledge` (the global knowledge base), `workspaces` (the workspace KB) and `context` (context packs + prompt templates, together because they are the two halves of the `@context` / `@prompt` mentions). File watchers with a conflict diff modal; a file that does not exist yet is watched through its parent directory, since watching nothing meant the first one the user created was never pushed until restart. The server's `ALLOWED_ENTITIES` (`cloud/src/cloud/EntityStore.ts`) is a hardcoded allowlist, so **a new entity type needs the relay redeployed** or it answers 400; a type it rejects is parked for the session with that reason rather than retried, and repeated push failures back off 2s, 4s, 8s to a 5 min cap.
- **Per-item sync selection** (`src/shared/sync-selection.js`, `settings.cloudSyncItems`) - `skills`, `agents`, `knowledge`, `workspaces` and `context` are chosen item by item, not only whole. Three rules, each of which removes a class of bug:
  - **Absent means included.** Only an explicit `false` holds an item back, so a skill created tomorrow travels without being ticked and the map lists nothing but exceptions.
  - **Unticking is never destructive.** An excluded item is left out of the payload *and* of the deletion markers, and a write skips it: it stays as it is here, in the cloud and on the other machine. `syncMeta` records what was actually applied, which is what stops the next read mistaking an untick for a deletion.
  - **The selection is shared, never per machine.** It rides in `settings`, so both machines filter identically and agree on the entity hash. A per-machine selection cannot work over one blob per entity - each machine would see a hash it disagrees with and push its own version back, forever. Making it per machine means one entity per item on the relay, not a filter.

  The lists are read over `cloud:sync-items` (`syncEngine.listItems()`) from the **unfiltered** local payload, since the held-back items are exactly the ones the user needs to see in order to tick them again, and the Cloud panel loads them on first open - reading every skill is ~800 KiB.
- **Cross-machine notifications** - Desktop notifications when a cloud session finishes.
- **Session resume from cloud** - Pick up any session from another machine.

### Remote SSH projects

Design: `design/remote-ssh.md`. A project can live on another machine and be driven over the
system OpenSSH client; the app stays the UI. The pieces, end to end:

- **Transport** - `SshHostService` owns the host profiles (`remote-hosts.json`, no secrets,
  never synced), up to three channel lanes per host speaking a framed protocol to a POSIX `sh`
  driver sent over stdin (`sshChannel.js`, `sshDriver.js`), the handshake (login PATH, git,
  claude) and the state machine with automatic reconnect. No agent or daemon is ever installed
  on the host (section 9 of the design says why). ControlMaster only on POSIX clients, since
  Windows OpenSSH has none.
- **Identity** - a remote project's `path` is `ssh-remote://<profileId><posix path>`; main
  resolves it through `projectTarget.resolveTarget()` and nothing the renderer sends ever names
  a host, user or port.
- **What runs on the host** - terminals and quick actions (`TerminalService` remote branch),
  Claude chat (`sshClaudeSpawn.js` through the SDK's `spawnClaudeCodeProcess`), session
  history (`claude.ipc.js`), git (`git.js`), files (`ssh-fs` and `projectFs.js`), the
  explorer poller (`remoteDirPoller.js`) and VS Code family editors over Remote-SSH.
- **What does not** - every row of `src/shared/remote-capabilities.js`, which is the single
  policy table: `typeDashboards`, `parallelTasks`, `workflowNodes`, `workflowTriggers`,
  `localMcpTools`, `hooks`, `openInExplorer`, `openExternalTerminal`, `openInEditor` (except the VS Code
  family), `crossRootTransfer`, `accountBinding`, `cloudUpload`, `sessionMove`,
  `pathAttachment`, `localMentions`, `overviewAutoExpand`, `projectMcpConfig`,
  `databaseDetect`, `mcpProjectTools`, `costReport` (the cost figures price this machine's
  transcripts, which a remote CLI never writes). Each row has an i18n `reasonKey` the renderer shows
  as a tooltip on the greyed control (or a toast through `refuseForRemote()`) and an English
  `message` main refuses with (`refusal()`, `refusalError()`, `assertLocalPaths()`, code
  `REMOTE_UNSUPPORTED`). `can(project, feature)` answers `{ ok: true }` for every local
  project without reading the table, which is what keeps local code paths unchanged. Design
  section 8 lists the same rows with a Capability column, and
  `tests/shared/remoteCapabilities.test.js` fails when the two drift apart.
- **Security** - `BatchMode=yes` for every non-interactive ssh, `--` before the destination,
  never `StrictHostKeyChecking=no`, agent forwarding only on opt-in, passwords only ever typed
  into OpenSSH's own prompt. `rendererSecurity` never grants a remote project; `ssh-fs`
  authorises every path in main (inside a registered project, writes canonicalised on the host,
  a remote blocklist for `~/.ssh` and friends). Remote commands are built by
  `remote-shell.js` (`q()` refuses control characters) and the remote chat gets an env
  allowlist, never a local credential.
- **Adding a feature** - if it reads local files, spawns a local process or watches a local
  folder, it must either work over the channel or add a row to `remote-capabilities.js`
  (with its reason in all six locales and a line in design section 8), grey its control with
  the reason, and refuse in main. A URI never exists locally, so an unported path fails closed,
  but "fails closed" is not the same as telling the user why.

## HTML Pages

| File | Lines | Purpose |
|------|------:|---------|
| `index.html` | 1017 | Main app: titlebar, sidebar (customizable + pinned tabs), content panels, modals |
| `quick-picker.html` | 531 | Command Palette (inline Node script) |
| `setup-wizard.html` | 2362 | 11-step onboarding with embedded EN/FR/ES/ID/pt-BR translations |
| `notification.html` | 398 | Desktop toast on the theme's colours: one line for a finished task (the whole card opens it, a countdown ring on the icon, held while hovered), buttons only when there is a choice |

## CSS Architecture (`styles/` - 38 files, ~66,900 lines)

### CSS Variables (`:root` in `base.css`)

```css
/* Colors */
--bg-primary: #0d0d0d;  --bg-secondary: #151515;  --bg-tertiary: #1a1a1a;
--bg-hover: #252525;    --bg-active: #2a2a2a;     --border-color: #2d2d2d;
--accent: #d97706;      --accent-hover: #f59e0b;   --accent-dim: rgba(217,119,6,0.15);
--accent-rgb: 217,119,6;   /* kept in sync by applyAccentColor() */
--success: #22c55e;  --warning: #f59e0b;  --danger: #ef4444;  --info: #3b82f6;  --purple: #a855f7;

/* Text ramp - every step clears WCAG AA (4.5:1) on bg-primary/secondary/tertiary.
   Do not darken these: secondary was lifted from #888 and muted from #555
   precisely to reach AA, and the ramp keeps one visible step per level. */
--text-primary: #e0e0e0;  --text-secondary: #a7a7a7;
--text-tertiary: #969696; --text-muted: #858585;

/* Premium model tier (Fable, Mythos). Violet, never the accent, so it reads as
   "this one costs more" and not as "selected". */
--premium-color: #a78bfa;  --premium-text: #c4b5fd;  --premium-rgb: 167,139,250;

/* Layout */
--radius: 8px;  --radius-sm: 4px;  --sidebar-width: 200px;  --projects-panel-width: 350px;

/* Typography (rem-based) */
--font-2xs: 0.625rem;  --font-xs: 0.6875rem;  --font-sm: 0.8125rem;
--font-base: 0.875rem; --font-md: 1rem;       --font-lg: 1.125rem;
```

Every colour in the app is expected to come from these variables. The **theme system**
(`src/renderer/ambience/`, see "App themes and ambience" under Key Implementation Details)
rewrites them inline on `:root` from a theme's four-colour palette; the `classic` theme
leaves base.css untouched. There is still no light mode and no `prefers-color-scheme`:
the ~2,600 hard-coded colour literals across the stylesheets are tuned for dark surfaces,
so theme palettes stay dark even over a bright scene. `--ct-bg`, `--ct-surface`,
`--ct-surface-2` and `--ct-text` are solid copies of the palette that `ambience.css`
mixes into the translucent pane tokens.

### CSS Files (biggest first)

| File | Lines | Section |
|------|------:|---------|
| `workflow.css` | 7506 | Visual workflow editor (custom canvas engine) |
| `chat.css` | 5583 | Chat UI, messages, permissions, thinking, subagents |
| `projects.css` | 4627 | Project list, tree, project bar, drag-drop, customize |
| `git.css` | 4285 | Git panel, diff view, worktrees, commit graph |
| `dashboard.css` | 4015 | Briefing (metric tiles, resume, needs attention, activity chart), the shared section head, the view switch, overview cards, timeline, stats cards, heatmap, health badges |
| `settings.css` | 3166 | Settings forms |
| `database.css` | 3014 | DB panel, SQL editor, Redis tree |
| `terminal.css` | 2484 | xterm, tabs, loading |
| `markdown-blocks.css` | 2381 | Custom markdown blocks |
| `modals.css` | 2348 | Modals |
| `parallel.css` | 2333 | Parallel tasks |
| `fivem.css` | 2164 | FiveM-specific |
| `skills.css` | 1812 | Skills + agents panel (compact `.sa-*` cards, filter) |
| `session-replay.css` | 1605 | Session Replay timeline |
| `layout.css` | 1503 | Sidebar, grid, the titlebar command-palette pill |
| `time-tracking.css` | 1436 | Time tracking charts |
| `memory.css` | 1147 | CLAUDE.md editor + global knowledge |
| `cloud.css` | 956 | Cloud sync |
| `tickets.css` | 951 | Tickets screen: toolbar, filter menus, grouped rows, detail pane |
| `empty-state.css` | 201 | The shared empty-state block (`EmptyState.js`): icon, purpose line, primary action, example chips, links, remote refusal reason |
| `control-tower.css` | 509 | Control Tower |
| `workspace.css` | 824 | Workspace KB |
| `mcp.css` | 816 | MCP management |
| `discord-theme.css` | 739 | Discord builder theme |
| `kanban.css` | 692 | Kanban board |
| `artifacts.css` | 554 | Artifact library |
| `remote.css` | 811 | SSH remote projects: host badges, Open Remote Project, profile editor, remote terminal and chat tabs, the Git panel and dashboard notes while a host is away, remote roots in the file explorer, and the controls disabled for a remote project |
| `files.css` | 450 | Files screen |
| `errorlog.css` | 430 | Error log panel |
| `cost.css` | 443 | Cost panel |
| `xterm.css` | 285 | xterm vendor |
| `ambience.css` | 1992 | Ambient scene layer, translucent pane tokens and glass, layout options (floating panes, conversation width, fonts, radius, zen), Theme Studio, titlebar ambience popover |
| `companion.css` | 461 | Claude companion: sprite layers, idle/walk/run/eat/sleep/held animations, breathing and stretch poses, speech bubble, session indicator, focus timer ring, particles, ball and cookie, right-click menu with colour swatches and accessory previews |
| `focus-layout.css` | 648 | Focus layout: the one-header titlebar, its project / session / screens / stats popovers, the chat tabs as a compact segmented control in their own slot |
| `focus-layout.css` | 673 | Focus layout: the one-header titlebar, its project / session / screens / stats popovers, the chat tabs as a compact segmented control in their own slot |
| `new-project.css` | 209 | One-screen New project dialog |
| `base.css` | 312 | Variables, fonts, reset |
| `diff.css` | 106 | DiffRenderer output |
| `index.css` | 29 | Entry point - @imports all of the above, bundled by esbuild |

`litegraph.css` is gone: the workflow editor no longer uses LiteGraph.

### Naming Convention

```css
.component-name { }            /* Base */
.component-name.state { }      /* State modifier (e.g. .project-item.active) */
.component-name[data-x] { }    /* Data attribute conditional */
.component-name:has(.child) {} /* Parent selector */
```

## Preload Bridge (`src/main/preload.js`)

Exposes API namespaces on `window.electron_api`:

`terminal` | `git` (72 methods) | `github` | `chat` | `claude` | `accounts` | `mcp` | `mcpRegistry` | `mcpTerminal` | `mcpTab` | `marketplace` | `plugins` | `dialog` | `explorer` | `window` | `app` | `notification` | `usage` | `project` | `hooks` | `updates` | `setupWizard` | `lifecycle` | `quickPicker` | `tray` | `fivem` | `webapp` | `api` | `python` | `minecraft` | `discord` | `discordRpc` | `remote` | `remoteControl` | `workspace` | `workflow` | `parallel` | `database` | `time` | `telemetry` | `cloud` | `knowledge` | `artifacts` | `chrome` | `errorLog` | `voice` | `preview` | `controlTower` | `projectTypes` | `cost` | `ssh` | `issueTrackers` | `issueLinks` | `vault` | `sessionWait`

Also exposes `window.electron_nodeModules`: `path`, `fs` (sync + promises, guarded by a system-path blocklist in `preload.js`), `os.homedir()`, a small allowlist of `process.env` vars, and `__dirname`.

**`child_process` is deliberately NOT exposed.** Never add it: the renderer displays model-authored markdown, so a bridge to process spawning would turn any HTML injection into code execution.

## Data Storage

```
~/.claude-terminal/                    # App data directory
├── projects.json                      # Projects with folder hierarchy & quick actions
├── settings.json                      # User preferences (accent, language, editor, shortcuts, pinnedTabs, sidebarOrder)
├── vault.json                         # Notes vault folder and its MCP read/write switches (main only, blocked for the renderer)
├── timetracking.json                  # Time tracking data (v2 format)
├── agent-waits.json                   # Time Claude sessions spent blocked on the user, summed per day, 120 days kept (dashboard/waitLog.js)
├── marketplace.json                   # Installed skills manifest
├── session-names.json                 # Session display names
├── session-waits.json                 # Conversations on hold until a date, by CLI session id (SessionWaitService)
├── background-tasks.json              # Background task history, keyed by tab (owner), survives restarts
├── cloud-session-links.json           # claude.ai/code sessions brought over, by cloud id -> local transcript
├── knowledge/
│   ├── index.json                     # Global knowledge entry metadata
│   └── entries/<slug>.md              # One markdown file per entry
├── session-pins.json                  # Pinned sessions
├── session-topics.json                # The topic a conversation was in when its tab closed, put back on resume
├── discovery.json                     # Feature suggestions: last shown, per-rule dismissals and counters, features seen in use
├── session-briefs/<sessionId>.json    # Cached session briefs + their transcript cursor (SessionBriefService)
├── issue-trackers.json                # Ticket tracker connections (workspace, user; never the key)
├── issue-links.json                   # Which tickets each Claude session is linked to, and how
├── remote-hosts.json                  # SSH host profiles (main process only, never synced, no secrets)
├── ssh/                               # ControlMaster sockets, mode 0700 (POSIX clients only)
├── remote-cache/<projectId>/          # Remote projects: dashboard.json, and media/ (previews downloaded from the host, size and age capped)
├── parallel-runs.json                 # Parallel task run history
├── accounts/                          # Snapshots of the CLI credential store, one per named account
├── artifacts/
│   ├── index.json                     # Artifact metadata (also written directly by the MCP tools)
│   └── <id>/                          # Artifact versions
├── terminals/output/<projectId>.log   # Rolling terminal output tail (TerminalOutputCapture)
├── usage.json                         # Focused account's usage, mirrored for the MCP tools
├── cost/account-timeline.json         # Live-account switches and per-session accounts, for cost attribution
├── cost/usage-samples.json            # Weekly usage readings per account, 35 days, for the shared-account split
├── cost/automation-runs.jsonl         # One line per automation Claude step: workflow, run, account, tokens per model
├── usage/triggers/                    # Re-fetch requests dropped by the MCP usage_refresh tool
├── workflows/
│   ├── definitions.json               # Workflow graphs (single-writer protocol, see _workflowStore.js)
│   └── triggers/                      # Trigger configs
├── hooks/port                         # Hook event server port file
├── worktrees/{runId}/                 # Git worktrees for parallel runs
└── archives/YYYY/MM/archive-data.json # Archived time tracking sessions

~/.claude/                             # Claude Code directory
├── settings.json                      # Claude Code settings (with hooks)
├── .claude.json                       # MCP server configurations
├── .credentials.json                  # OAuth tokens
├── skills/                            # Installed skills (SKILL.md + files)
├── agents/                            # Custom agents (AGENT.md + files)
├── projects/{encoded-path}/           # Session data per project (.jsonl + index)
└── plugins/                           # Installed plugins + marketplaces

OS credential store (via keytar)       # GitHub token, Groq API key, ticket tracker API keys
                                       # (Windows Credential Manager / macOS Keychain / Linux libsecret)
```

Secrets never go in `settings.json`. On macOS the Claude CLI keeps its own credentials in
the login Keychain rather than `~/.claude/.credentials.json`; `claudeCredentials.js` hides
that difference from `AccountManager`, and reaches those items through `/usr/bin/security`
(`macKeychain.js`) rather than keytar, so reading them never raises a password dialog.

## Key Dependencies

| Package | Version | Purpose |
|---------|---------|---------|
| `electron` | ^43.7.0 | Desktop framework (Chromium ~140) |
| `@anthropic-ai/claude-agent-sdk` | ^0.3.322 | Claude Code streaming chat |
| `@xterm/xterm` + addons | ^6.0.0 | Terminal emulator (WebGL, fit) |
| `node-pty` | ^1.1.0 | PTY process management |
| `keytar` | ^7.9.0 | OS credential storage |
| `better-sqlite3` | ^13.0.3 | SQLite driver (optional: npm builds it needlessly, see above) |
| `mysql2` / `pg` / `mongodb` / `ioredis` | - | DB drivers |
| `marked` | ^17.0.3 | Markdown |
| `mermaid` | ^11.13.0 | Diagrams in chat markdown |
| `katex` | ^0.16.38 | Math rendering |
| `highlight.js` | ^11.11.1 | Code syntax |
| `dompurify` | ^3.3.1 | XSS sanitization |
| `pdfjs-dist` | ^5.5.207 | PDF viewer |
| `three` | ^0.183.2 | 3D model viewer |
| `chokidar` | ^5.0.0 | File watcher |
| `archiver` + `extract-zip` | - | Cloud project zip |
| `electron-updater` | ^6.1.7 | Auto-update |
| `ws` | ^8.19.0 | WebSocket (remote + cloud relay) |
| `qrcode` | ^1.5.4 | QR code for remote |
| `esbuild` | ^0.27.2 | Renderer bundling (ESM + code splitting, Chrome 120, sourcemaps) |
| `jest` + jsdom | ^29.7.0 | Unit tests |
| `eslint` + `@eslint/js` | ^10.10.0 | Flat-config lint over main / renderer / shared / MCP / scripts |
| `playwright` | ^1.58.2 | `_electron` driver for the E2E smoke test, plus marketing screenshots |
| `axe-core` | - | Accessibility audit (WebApp Live Preview) |
| `sharp` / `ffmpeg-static` | - | Asset + video processing for marketing scripts |

There is **no** LiteGraph dependency any more, and no TypeScript: the app is plain
CommonJS JavaScript with JSDoc types. `cloud/` and `hub-worker/` are separate packages
with their own `package.json` (the cloud relay is TypeScript, the hub is a Cloudflare
Worker); neither is bundled into the desktop app.

## Key Implementation Details

- **Context isolation is ON:** `contextIsolation: true` + `nodeIntegration: false` in all 5 windows, with the `electron_api` bridge exposed via `contextBridge`. The two secondary windows (Quick Picker, Notification) also run `sandbox: true`; the main and setup windows follow in the next step of that migration, which is what the preload rewrite is for
- **Navigation is blocked in main, not by the CSP.** `index.html` and `quick-picker.html` used to carry `navigate-to 'none'`, a directive Chromium never implemented, so it protected nothing. `rendererSecurity.guardWindow()` denies `will-navigate`, `will-redirect` and `window.open` against the window's own expected document URL instead. Same intent, somewhere it actually runs
- **CSP:** `index.html` sets `script-src 'self' 'unsafe-eval'` with **no** `'unsafe-inline'`. This is the app's most important control — it means HTML injected into the chat cannot execute script. Do not relax it.
- **HTML preview scheme:** ```` ```html ```` markdown blocks are served over a dedicated `ct-preview://` scheme, not a `blob:` URL. `blob:`, `data:` and `srcdoc` documents inherit the creating page's CSP, so a blob preview was either blocked outright or rendered with its inline scripts stripped. The custom scheme gives the preview its own origin and its own (permissive) CSP without touching the renderer's.
- **Single instance:** `app.requestSingleInstanceLock()` prevents multiple instances
- **Tray integration:** close button minimizes to tray, `app-quit` for real exit
- **Frameless window:** custom titlebar in HTML/CSS with `-webkit-app-region: drag`
- **Terminal:** xterm.js (WebGL) in renderer, node-pty (PowerShell default) in main, adaptive batching. **The WebGL glyph atlas is cut for the metrics in force when it is built, and nothing re-cuts it on its own.** Anything that changes how a cell is measured leaves xterm redrawing on the old advance widths, which reads as ghost characters and a caret a column away from the text. Two things do change them: the font stack resolving after first paint (`Cascadia Code` first, then `Consolas`, then `monospace`), handled by a `document.fonts.ready` repaint in `attachWebglAddon`; and the font-size setting, which must call `clearGlyphAtlas()` **before** it refits, or the atlas is rebuilt from the old measurements on the way past. `terminalWebglRenderer` (on by default) turns the renderer off entirely and falls back to the DOM one. That setting exists because the same symptoms also come from graphics drivers we cannot probe for — issue #207 — and because `--disable-gpu` is not a workaround: Electron still answers `getContext('webgl2')` through SwiftShader, so the addon attaches anyway
- **Chat:** Agent SDK streaming input mode, async iterator, multi-turn, fork/rewind via SDK checkpointing
- **AI commits / PR descriptions:** GitHub Models API (`gpt-4o-mini`, free tier) with heuristic fallback
- **Hooks:** 15 hook types into `~/.claude/settings.json`, HTTP event server for real-time events
- **Time tracking:** 15 min idle timeout, 2 min output idle, 30 min session merge, midnight rollover, monthly archival
- **Renderer bundling:** esbuild ESM with code splitting -> `dist/renderer.bundle.js` + shared `dist/chunk-*.js`, sourcemaps, target `chrome120`. Three things are deliberately kept out of the startup graph and `import()`ed on demand: the five heaviest panels and the Tickets screen, on first tab open (`_LAZY_PANELS` in `renderer.js`); `@xterm/*`, when a terminal is first mounted (`src/renderer/services/xtermLoader.js`); and the renderer half of each project type, when a project of that type is opened (`ensureLoaded()` in `src/project-types/registry.js`, plus `_typeModule()` in `renderer.js` for the handful of type modules `renderer.js` reaches directly). Together that is ~1 MB, a third of what every startup used to parse. Splitting rather than standalone per-feature bundles is what keeps a single instance of each observable state module: `ApiState` and `DiscordState` are reached both from `renderer.js` and from their own type, and one module graph means esbuild hoists each into one shared chunk. Note a `require()` inside a function body is still a static edge to esbuild, so making something lazy means an actual `import()`
- **Persistence:** atomic writes (temp + rename), `.bak` backup files, corruption recovery. Tab state (`terminal-sessions.json`) is saved 2 s after a change, a timer that never fires once the app quits, so `app-will-quit` also writes it with `saveTerminalSessionsSync()`: synchronously, since an awaited write is cut by the window unloading, and on that signal because main sends it before killing the PTYs whose exits close their tabs. At restart the active tab is picked by its saved index (`activeTabIndex`), the cwd only as a fallback: several tabs usually share the project folder
- **A parse failure must abort, never "start fresh".** Every JSON store in the app is a read-modify-write of the whole collection, so answering an unreadable file with `{}` or `[]` means the next edit rewrites it with that one edit alone and drops everything else. There is no cross-process lock anywhere, and several of these files have a second writer — the Claude CLI rewrites `~/.claude.json` continuously, the MCP tools write `artifacts/index.json` directly — so a read landing mid-write produces truncated JSON on its own, without anything being corrupt. Distinguish **absent** (legitimate, start empty) from **unreadable** (throw, leave the file alone). Reference shapes: `SyncEngine.readJsonForMerge()`, `HooksService.readClaudeSettings()` (`SETTINGS_UNREADABLE`), `WorkflowStorage` / `_workflowStore.js` ("Refusing to mutate…"). This is not hypothetical — `~/.claude.json` (projects map, `oauthAccount`, per-project MCP servers), `installed_plugins.json`, `marketplace.json`, `knowledge/index.json`, `artifacts/index.json` and the workspace `docs-index.json` / `links.json` each shipped a version that wiped itself this way.
  - `timetracking.json` is the one store whose contents exist nowhere else, so refusing to write is not enough: `timeTracking.state.js` latches `loadFailed` on an unreadable load and blocks every save for the session, because there the destruction happens in `save()`, not in `loadData()`. It also copies the file aside as `.corrupted.<ts>` and raises the same critical notification `projects.state.js` uses — the transient `.bak` cannot help, it is unlinked as soon as a write succeeds.
  - `McpService.saveMcps` diffs against what is on disk *now* rather than rebuilding `mcpServers` wholesale: a server added by `claude mcp add` between load and save is not ours to delete.
  - Read the manifest **before** the destructive step. `installPlugin` and `addMarketplace` both copy or clone first and record second; reading first means a bad manifest leaves no orphan directory behind.
- **Updates:** generic provider, 30 min periodic checks, differential packages. The install is silent (`quitAndInstall(true, true)`) and `customInit` in `build-assets/installer-custom.nsh` is deliberately empty — it used to `SetSilent normal`, which ran from `.onInit` and cancelled electron-updater's `/S`, turning every auto-update into a wizard that appeared after the app had quit. NSIS removes the old version (`RMDir /r $INSTDIR` plus the shortcuts) *before* extracting the new one, so an update the user can interrupt is an update that can leave no app installed at all. `customInstall` restores the desktop **and** Start Menu links, because electron-builder skips recreating either when `$keepShortcuts` is true, which is exactly the upgrade path
- **Remote control (local):** WS server with PIN auth, QR code, PWA in `remote-ui/`
- **Remote Control (claude.ai):** decided per conversation, never globally. `claudeRemoteControlEnabled` only says the feature may be used; a session reaches claude.ai when the user asks for it in that tab, via the footer button or the local `/remote-control` command (`enableForSession` / `disableForSession`). Nothing is backfilled: claude.ai joins from the moment it is enabled. Attaches the session to `@anthropic-ai/claude-agent-sdk/bridge` so it appears at claude.ai/code and in the Claude mobile app. The bridge export is ESM-only and `@alpha` — loaded through `src/main/utils/claudeBridge.js`, which resolves it out of `app.asar.unpacked` and feature-detects every function it uses. `claudeRemoteControlDrive` decides between a read-only mirror (`outboundOnly`) and full driving; `claudeRemoteControlTerminals` adds `--rc` to the CLI in terminal tabs. Honours the `disableRemoteControl` kill switch, read from Claude Code's own managed-settings file (`managedSettingsPaths()` in `src/main/utils/paths.js`) rather than from this app's user-writable settings.json, so a user cannot lift an org policy
- **Model, effort and permission mode are per conversation:** the chat footer's chip (model · effort, right) and mode picker (left, as Claude Desktop places it) change the current tab only. The stored `chatModel` / `effortLevel` / `executionMode` are the defaults a new tab starts from, moved only through each menu's "Use for new conversations" row — a pick never writes them, so the last choice in one tab cannot silently become every later tab's. The model menu lists models only: the CLI's `default` alias is read for the model it points at (`recommendedModelId`, surfaced as the catalog's `recommended`) and then dropped (`dropDefaultAlias`), so an unpinned tab shows that model **by name** instead of a "Default (recommended)" row that stood for whichever model the CLI favoured that week. `chatModel: null` still means "nothing pinned"; pinning always stores a concrete id. Modes are the SDK's (`default`, `acceptEdits`, `plan`, `bypassPermissions`, `auto`), mapped to the legacy `executionMode` spellings in `src/shared/permission-modes.js`; `ChatService.setPermissionMode` switches mid-session and moves the app-side auto-approval with it. Fable and Mythos are a hand-curated premium tier (`PREMIUM_FAMILIES` in `src/shared/model-options.js`, hand-curated because the CLI catalog says nothing about it): violet chip and composer border, "Premium" badge in the menu, a tag on the tab, and a dismissible notice above the composer when a new tab inherits it. What the UI says about it is that the family draws on its own usage limit — the model-scoped `limits` entry the usage API returns beside `session` and `weekly_all` — and that this also counts toward overall usage; on a subscription it is not billed on top, so no string may say it is. Mythos is reserved to the accounts admitted to it, so no list shown to every account names it (`LEGACY_MODELS`, `FALLBACK_PRIMARY`, `MODEL_OPTIONS`, the PWA's fallback tier). The CLI's menu does not carry it either, even for an admitted account, so its rows live in `ACCOUNT_GATED_MODELS` and `withAccountModels` adds them to a chat tab's catalog when `ModelAccessService` lists them for that tab's account (`ModelCatalogClient.catalogFor`). The other pickers read the shared catalog and never show it. `max` effort turns the effort segment warning-coloured. Every (re)start and every mid-session switch leaves a line in the transcript
- **Subagent effort is one environment variable:** `chatSubagentEffort` in the chat settings (empty by default) becomes `CLAUDE_CODE_SUBAGENT_EFFORT` (CLI 2.1.316+) when a chat session or a workflow Claude step starts: the effort subagents run at when neither their definition nor the Agent tool call names one. `ChatService` reads it from settings.json at each start, like the other main-process consumers of user settings, so a change applies from the next session, and a step's own `subagentEffort` (the claude-config field, "inherit" by default) wins over it. Unset, nothing is set and subagents inherit the session's effort; a value the user exported themselves is left alone. It is on the remote env allowlist (`sshClaudeSpawn.js`), so an SSH chat gets it too
- **Writes outside the project are refused on request, not by default:** `chatBlockWritesOutsideCwd` (off) adds `permissions.blockWritesOutsideWorkingDirectories` to a chat session's flag settings (`options.settings`, beside the handoff's `autoCompactWindow`), which the SDK passes to the CLI as inline `--settings` JSON, so a remote CLI gets it the same way. From CLI 2.1.314, Write, Edit and NotebookEdit then refuse any path outside the working directories in every permission mode, bypass included, and EnterWorktree / ExitWorktree leave the toolset, which is why it is opt-in: a session that works in worktrees loses them. Shell commands and MCP tools are not covered, and the setting is read-only over MCP, since an agent must not lift the boundary it runs under
- **A mid-turn model or effort pick is held, not refused.** The composer queues the next message during a turn and the permission-mode picker stays live, so the two beside them may not be dead controls. `selectModel`/`selectEffort` wrap their SDK call in a closure; while `isStreaming` it is parked on `pendingModelPush`/`pendingEffortPush` and `flushPendingSelection()` runs it when the turn ends. The footer label moves at once, because that is the conversation's setting from then on, and `.selection-pending` says the running turn is still on the old one. Three things the parking has to get right, each of which was wrong once: the queued message goes out **after** the push, not beside it (`api.chat.send` reaches the CLI queue immediately, so a message handed over first is a message the next turn runs under the model the user just left — it is parked on `pendingQueuedSends` and drained by the same flush); a second pick inherits the first one's `baseline` rather than recomputing it, since the footer has already moved and the session has not, so the transcript line and the failed-switch revert both name what is actually running; and only a *definitive* turn end releases the park, which is why `setStreaming` takes `turnEnded` — a compact boundary and a tool-less `message_stop` both lower the spinner while the SDK may still be answering
- **Cloud sync:** self-hosted Docker relay, per-entity toggles, file watcher, conflict diff modal
- **Claude in Chrome:** opt-in (`chromeBridgeEnabled`). Starts chat sessions with the CLI's `--chrome` flag, which loads the `claude-in-chrome` MCP server (22 browser tools) in-process. Registering that server ourselves does not work: the CLI reserves the name and drops it from a caller's `mcpServers`, which is why sessions once had no browser tools at all. Chrome reaches it through a native messaging host manifest whose name (`com.anthropic.claude_code_browser_extension`) is fixed by the extension and therefore shared with Claude Code, so an existing working manifest is adopted, never overwritten
- **Parallel tasks:** git worktrees per sub-task, AI merge agent, persisted run state
- **Workflows:** custom canvas editor (no LiteGraph), 31 nodes / 12 trigger types, AI assistant for graph editing, webhook/cron/hook/file/git/session triggers. A workflow with `mode: 'simple'` is a "task": `src/shared/simple-task.js` compiles it into the same graph the advanced editor produces, so both paths write one object through one `workflow.save` IPC
- **Workspace:** cross-project KB with advisor chat, concept links, `@workspace` mention
- **Usage reads the credential store on a bounded ladder, and eventually stops.** A store read that yields no usable token parks the account for 5, 10, 20, 40 then 60 minutes; a usable token clears the ladder and an explicit refresh restarts it. That interval used to be `Infinity`, so one transient failure — an expired token between two CLI rotations, a 401, a refused Keychain — froze the chip for the life of the process. But capping the interval bounds only how *often*: after `TOKEN_BACKOFF_GIVE_UP` consecutive failures the automatic retry stops altogether, because on darwin each reopen of a refused store is a password dialog raised behind the window, and one an hour forever is the timer-driven prompt the `Infinity` was there to prevent. Only the explicit refresh lifts it. `retryAt` and `gaveUp` ride on **both** `getUsageData` (the 30 s poll) and `getFetchState` (the refresh), since the chip reads one on each path and the tooltip has to distinguish waiting from broken from stopped
- **Multiple accounts:** `AccountManager` snapshots the CLI's live credential store per named account and swaps it on demand; a project can be bound to one. Login itself is never reimplemented: "Connect an account" runs the CLI's own `claude auth login` with `CLAUDE_SECURESTORAGE_CONFIG_DIR` pointed at the new account's store, shows the URL it prints and writes back the `code#state` the page gives when the browser redirect cannot reach the CLI, so the account starts on a grant of its own and the machine-wide login is never touched. A duplicate is caught on `accountUuid` + `organizationUuid` from the scratch config, since a fresh token never matches a fingerprint. "Save current account" still captures whoever `claude /login` last put in the machine-wide store. On a fresh profile (no projects) with no saved account and nothing in the machine-wide store, the main window opens that same sign-in once as a welcome (`maybeShowAccountOnboarding` in `AccountLoginModal.js`, latched by `accountOnboardingDone` whatever the answer), and the account it connects is made the default, so a terminal tab's plain `claude` is signed in too. Once that modal is settled, never at the same time, the same fresh profile is offered the folders Claude Code was already used in (`maybeShowProjectImport` in `ProjectImportModal.js`, latched by `projectImportDone`, left unset when the discovery failed so the next launch asks again): one checkbox per folder, all ticked, most recent first with the date of the last session, each added through `addProject` as a general project, a folder added meanwhile not offered twice. A lost login is said where it is met: a local chat that dies of one gets `errorType: 'auth'` (`ChatService._isAuthError`) or an in-band `authentication_failed`, and its banner carries a Reconnect button (`reconnectForConversation`) that signs the conversation's account back in (an unbound one's machine-wide account, written back there with `setDefault`) and restarts the tab on it with the refused turn picked up. `UsageService` reports `signedOut` only when a store that answered holds no token or still the token the API refused, never for an expired token the CLI will renew nor for a Keychain that did not answer; Settings, Accounts paints those rows with a primary Reconnect button, and `warnSignedOutAccounts` raises one toast per signed-out account something runs on (the default, the live one, a bound one) 20 s after startup. Switching mid-conversation resumes with the CLI session id, and MCP tokens are deliberately left alone. **A switch re-reads the whole conversation**: every saved account is usually its own organization and the prompt cache is never shared across organizations, so the first turn on the new account writes the entire history to the cache at twice the input price (measured: every switch rewrote 400k-800k tokens, the cost of dozens of ordinary turns at once). When a conversation holds at least 50k tokens, both switch paths (the limit offer and the project's account menu) say so and offer to carry a handoff summary instead (`accountSwitchCarry.js`, last choice kept in `accountSwitchCarry`): written by the conversation's own session while its account can still answer (cache read, `contextHandoff.startNow`), otherwise by a forked resume on the new account with Haiku and `DISABLE_PROMPT_CACHING` (`ChatService.writeHandoffSummary`). That brief keeps what was done short and spells out every interrupted action in enough detail to relaunch it; no summary falls back to the full history. **One account authenticates from exactly one store at a time**: the account holding the machine-wide login gets no `CLAUDE_SECURESTORAGE_CONFIG_DIR` overlay, because two stores refreshing the same OAuth grant sign each other out - a refresh rotates the refresh token and invalidates whichever copy the other store still holds, and the CLI blanks the loser to `accessToken: ''`. For the same reason a snapshot is a decaying asset, not an archive: `startCredentialWatch()` re-reads the machine-wide store every 5 min so the snapshot tracks the CLI's rotations, and `ensureAccountStore()` copies a bound account's own store back the same way. `isRotationOf()` is what attributes a refreshed store to the account that owns it - note `refreshTokenExpiresAt` is recomputed on every rotation and drifts by a round-trip, so it is matched within a tolerance, never for equality
- **GitHub is connected where it is missing, not in Settings.** `GitHubConnectModal.connectGitHub({ reconnect })` is the one sign-in: the Device Flow (`startAuth` / `pollToken`, the code copied and github.com opened on one click, closing it cancels the poll in main), else, when GitHub refuses to start one, the personal access token form Settings uses. One modal at a time: a second caller gets the same promise. A sign-in, a token saved in Settings and a disconnect are announced on `window` as `ct-github-auth-changed` (`onGitHubAuthChanged`), and every view below reads again on it, so connecting from one refreshes the others. Each view says it once, labelled "Reconnect GitHub" when main reported `expired` (a 401): the chat Git tab's branch card and session notice (the button signs in on the spot instead of opening Settings), the Git panel's Pull requests and Issues sub-tabs (one line with the button in place of a create form and a "No pull requests" that was a guess; a write refused for the login is one toast with the button, `githubAuthFailure`, instead of "Bad credentials"), the dashboard briefing (one "Connect GitHub" row in What's waiting, one for all projects in the overview, and a CI card that says "GitHub not connected" rather than "No CI"), and the new-project clone source, which signs in over its dialog and then lists the private repositories
- **What travels with an account is what the CLI's `/logout` deletes:** `claudeAiOauth`, `organizationUuid`, `trustedDeviceToken`, `enterpriseGateway` and `designOauth` (`ACCOUNT_KEYS` in `AccountManager`). A snapshot keeps exactly those, and a swap drops the outgoing account's before laying the incoming one's on, so a key the incoming snapshot lacks is absent rather than inherited. Everything else in the store, `mcpOAuth` above all, belongs to the machine and stays. Snapshotting `claudeAiOauth` alone used to hand one account's Claude Design grant (`/design-login`) to whichever account was switched in next
- **Terminal-only CLI commands open in a terminal:** the chat drives the CLI headless, where every `local-jsx` command answers "isn't available in this environment". Those that act on the machine or the account rather than on the conversation (`/design-login`, `/login`, `/logout`, `/permissions`, `/plugin`... listed in `src/shared/terminal-commands.js`) are caught in `handleSend` and run as `claude /<command>` in a new Claude terminal tab, on the account the conversation runs on (`conversationAccountId()`). Anything the CLI also runs headless (`/config`, `/design consent`...) is left to it, and `/mcp` is the chat's own: it reconnects the servers the conversation lost through `Query.reconnectMcpServer`. The command line is built from user input and goes through `cmd.exe /c` or a shell, so `TerminalService.create` re-validates it against the same allowlist and refuses any argument that is not a plain word. In a remote (SSH) project the tab is a remote Claude terminal: the command runs on the host, against the host's own login and with no account overlay, quoted once more by `terminalClaudeScript()`; a reconnect runs it again unless the tab has a conversation to resume
- **Voice:** the renderer captures the mic and sends raw PCM to main; the Groq key stays in the OS credential store and never crosses to the renderer. Transcription output goes to the screen only, routed to the focused tab
- **Artifacts:** `src/shared/artifact-store.js` is shared verbatim with the MCP server process, which writes `index.json` directly. Since an out-of-process writer cannot reach a BrowserWindow, `ArtifactService` polls the file and broadcasts `artifacts-changed`
- **Notes vault:** an Obsidian-compatible folder of Markdown notes, no Obsidian required. `VaultService` (main) and `resources/mcp-servers/tools/vault.js` share `src/shared/vault-store.js` and `src/shared/vault-format.js` verbatim, like the artifact store, so the app and Claude see the same notes through the same rules. In the renderer: the `@vault` mention source (`services/mention-sources/vault.source.js`: a cited note reaches Claude fenced as user data, with its tags, links and backlinks) and the session brief's "Save to daily note" (`ui/components/chat/sessionBrief.js`, `vault.appendDaily`). The Notes screen those two refer to (the `notes` tab, `ct-vault-open`) is not part of this tree yet, so connecting a vault has no UI here
- **Telemetry is opt-out, and the notice is what makes that legitimate.** `telemetryEnabled` defaults to true, but `TelemetryService` sends nothing until `telemetryConsentShown` is set, and the only thing that sets it is the first-launch notice: a persistent toast (`showTelemetryNotice` in `renderer.js`) that says telemetry is on and carries its own Disable button, plus a Details modal listing every field. Deliberately not a modal with a preselected Accept, which is a pre-ticked consent box. Changing the default cannot flip a past decision: an existing install already carries an explicit `telemetryEnabled` in settings.json. And nothing in the app ever re-enables it or asks again - a withdrawal has to stay withdrawn (GDPR art. 7(3)), so there is no reminder that writes the flag back. Error reports (`telemetryCategories.errors`) stay off until the user asks. Every field, the endpoint and the deletion route are documented in `website/privacy.html` and the six READMEs; when the payload changes, those change in the same commit
- **Error log:** every `console.error`/`console.warn` in main is mirrored into `ErrorLogService`, but as `warning`. `critical` is reserved for `uncaughtException` and `unhandledRejection`, so the panel's critical count means "the app broke", not "something logged"
- **Transcript virtualisation:** `TranscriptPruner` keeps a two-sided window over the mounted transcript, because interaction latency in the chat scales with the number of mounted elements rather than with what is visible (measured: ~1.4 s to reveal a 68k-node pane, ~1 s per keystroke; 149 ms / 29 ms at ~5k). Entries more than a buffer above the viewport go to an `above` store and those below to a `below` store, both remounting before the reader reaches them, and what streams in while they read history is absorbed rather than left to grow the tail. Three things this needs and the earlier one-sided version did not: geometry, which a hidden pane does not have (`clientHeight === 0` falls back to the original count-based, pinned-only rule rather than detaching everything); scroll compensation on prune, measured across the marker row since that is inserted above the viewport too; and remounting the *deficit* rather than a fixed chunk, since a fixed batch is inserted at the boundary, pushes the viewport further from it, and is handed straight back to the next prune. Both boundaries carry a marker row that doubles as the insertion anchor, which is what lets this compose with the disk-history pager instead of fighting it. `drainBelow()` exists for the scroll-to-bottom affordance: without it the jump lands on a marker rather than the newest turn. **The far side of `above` is markup, not nodes.** A detached entry is still a full Blink tree with its listeners: measured in this document, 10k of them cost 34 118 bytes of renderer RSS each, against 1 017 for the same entry held as its own `outerHTML`. Past `serializeAfter` detached entries, anything the caller vouches for through `canSerialize` is flattened to a string and rebuilt on remount. Two rules keep that safe, and both are load-bearing: only `above` is ever flattened, because `below` is where the stream appends while the reader is scrolled up; and `canSerialize` is an **allowlist** that refuses by default, because rebuilding drops any listener bound to that element. `ChatView` marks `data-serializable` on prose turns only, which is why its rewind and fork buttons are delegated from the transcript root rather than bound per message — and the enhanced-prompt badge with them, which was missed once and cost the original prompt of every message scrolled far enough back. Anything bound to the element goes: a property too, so `injectInlineImages` hands its `onerror` to a capturing listener on the root. The flatten also writes live form values back to their attributes first (`_reflectFormState`), because `outerHTML` keeps attributes and drops properties, and one feature can sit on both sides of that line — the markdown table filter held its text in `input.value` and its hidden rows in `style.display`, so a rebuilt table came back with an empty box over rows that were still filtered
- **Idle compaction:** a conversation idle for more than an hour has lost its prompt cache (the CLI caches with a 1 h TTL), and its next call writes the whole history back into it at twice the input price. Measured over ten days on one machine: 283 such resumes of more than 50k tokens, median 420k, a third of them woken by the CLI itself with a `<task-notification>` the app never sees. `chat/idleCompact.js`, on by default (`idleCompactEnabled`, Settings → Claude beside the handoff), above 100k tokens and never mid-turn: at 54 min without an API call on the main loop, the tab runs the CLI's own `/compact`, which on a warm cache reads the history from the cache rather than writing it (measured on CLI 0.3.322: 193.6k read and 3k written for a 196.6k context, also after a resume in a new process, which is how a sleeping tab is compacted before going back to sleep). Past the hour, the message that would wake the conversation is held: with no background task running, Haiku summarizes the transcript from outside with no cache (`ChatService.writeHandoffSummary`, as for an account switch) and the message opens a new session on that summary (`contextHandoff.summarizeElsewhere` with reason `idle`); with tasks still running, or a transcript a forked resume cannot read, the session is compacted in place first. A slash command is never held (`bypassesGuard`): most of them (`/context`, `/cost`, `/usage`, `/status`, `/help`) never reach the API, so compacting for one would pay for nothing, and the next plain message is guarded as usual. At most three warm compactions run at once across tabs; a tab closed mid-compaction gives its slot back in `destroy()`, and a slot still held after 10 minutes is released anyway, so a CLI that never answers cannot stop every later compaction. Every path of a message to a chat tab goes through `handleSend` (the composer, `tab_send`, dated waits), so the guard covers them all; an answer to a question card is a tool result mid-turn and is not touched. The last call's time comes from the stream live and from the transcript on a restored tab (`contextAt` beside `contextTokens` in `chat-load-history`). The compaction sends `/compact` with fixed instructions, which is how a replay draws it as a line rather than a prompt; each path leaves a line with the size before and after
- **Idle animation pausing:** all infinite CSS animations stop while the window is unfocused. On a large transcript a single composited spinner measured ~30% of a core, and every perpetual animation in the app is a "still working" indicator, so freezing them costs the user nothing. **`document.getAnimations()` must never be called on a live document**: it is superlinear in document size, measured in this app at 0 ms / 786 nodes, 534 ms / 21k, 13.4 s / 81k and 97 s / 200k. `IdleAnimationPauser` used to call it on every blur and on a 100 ms debounce after each animation start while blurred, which is where a renderer pegged at a full core for days came from, and why tabbing back into the app froze it for seconds. It now learns each element from its own `animationstart`, reads only that element's computed style, and pauses through the `.ct-anim-idle` class, so both tracking and pausing cost the number of live spinners rather than the number of nodes
- **Tab topics** (`components/terminal/topics.js`): a topic groups the sessions that work on one thing, drawn like Chrome's tab groups on a bar of their own above the sessions bar, with a "No topic" chip for the rest; the sessions bar shows the open group, the active tab's. **A topic lives on its tabs** (`termData.topic = { id, name, color }`, saved in `terminal-sessions.json`) and nowhere else: making one is putting a tab in it, and it ends when its last tab closes, so there is no store to keep in step and nothing a crash can orphan. Every tab element stays in `#terminals-tabs`, where the code that orders, saves, filters and splits tabs reads it; a tab of another group only carries `out-of-group`. A chip says what its sessions are doing (waiting on the user, a result to read, at work) and a topic's row puts its pilot first, then the pinned tabs, then what waits on the user, then unread results (`topicRowRank`), sorting in place without moving the user's tab on screen (`tabStrip.js`). Closing the tab on screen hands over inside its group, to its pilot before the tab beside it. A topic may have a **pilot** (`termData.topicRole = 'pilot'`, one per topic, a chat session only): the session that plans the topic, which the others report to (`pilot_report`, `PilotGuard`, `PilotReports`). **The pilot is opt-in**: a topic has one only when the user ticks "This topic has a pilot" in the new topic dialog (unticked by default) or picks "Make this the topic's pilot" in a chat tab's menu, and the pilot's menu has "Stop piloting". Left unticked, a topic only groups tabs, exactly as before pilots existed: no role, no rename, and its tabs close as usual. Sessions that join a topic (opened by another session, from a ticket, moved by the user) never pilot it on their own. A pilot goes by its topic's name, locked against the AI naming; stopping gives the name back to the AI naming only when piloting put the lock (`pilotNameLock`), keeps its reports as cards (a held one waits for a click again rather than starting a turn) and lifts the guards below. It stays a chat, sticks at the start of the sessions bar while the row scrolls, and stays open while a Claude session of its topic is (`closeTerminal` refuses, `closeTopic` and the batch closes close it last); an exit, a failed resume or a removed project still close it. Its role and its pending reports are saved with the tab, and a resumed conversation that piloted its topic pilots it again when the topic has none. A conversation's topic outlives its tab in `session-topics.json`, so resuming it puts it back. A session started from a ticket joins the ticket's topic, keyed on the ticket, unless the start menu picks an open one
- **Split view** (`components/terminal/splitLayout.js`): up to four tabs of one project on screen at once, one tab per pane, under the one tab bar. The focused pane *is* the active terminal, so every reader of `getActiveTerminal()` keeps meaning "where the user types"; activating a tab that is not on screen puts it in the focused pane and hides the one it replaces, never closes it. **No wrapper moves in the DOM**: the panes are `.split-pane` plus `--pane-left/top/width/height` on wrappers that stay stacked in `#terminals-container`, read only under `.terminals-container.is-split`. That keeps xterm's WebGL canvas and the chat's `TranscriptPruner` attached, and leaves the refit to each xterm's existing `ResizeObserver` (cell metrics do not change with a pane, so the glyph atlas is not re-cut). The layout is a binary tree per project, panes at least 360x200 px and 15-85 %: a split that would go under that is refused with a toast. Project-type consoles (FiveM, WebApp, API...) are refused too, their menu entries disabled with the reason and their drop refused on screen, because they drive their own views off `.active`. A visible pane counts as open: chat hibernation and notification suppression ask `isTerminalShown()` / the wrapper, not the active id. Saved in `terminal-sessions.json` as a `split` entry per project whose leaves are indices into its `tabs`, computed from the tab ids at save time. The split shortcuts (`Ctrl+Shift+D` / `Ctrl+Shift+S` by default, not `Ctrl+Shift+\`, which `e.key` reports as `|` and AZERTY cannot type) are rebindable; the xterm key handler steps aside for them as bound (`isSplitShortcut` in `keyBindings.js`), because xterm answers Ctrl, Ctrl+Alt and Alt letter chords with control characters
- **A session that needs the user says so outside its transcript.** `termData.attention` is `input` while it waits on a permission, question or plan, `error` after a turn that ended on an error banner and `result` after a chat turn that finished while its tab was not on screen; `TerminalManager.setTerminalAttention()` is the one writer, and the tab (`.attention-*`: blue ring / red dot, tinted when off-screen; a green ring for `result`, which only the tab shows), the project bar's session pill, the sidebar's terminal count and a collapsed folder's count all draw from it. It is deliberately not a `status`: a failed chat turn is still ready for the next message, and MCP's `tab_wait` reads `status === 'ready'` as exactly that. Chat tabs derive it from `onStatusChange` (`appendError` marks the turn, so it ends on `error` instead of `idle`; a clean end on a tab not on screen is `result`; opening the tab or starting the next turn clears either). Terminal tabs read it off the hooks (an approval the mode does not settle itself, AskUserQuestion / ExitPlanMode, cleared by whatever the session does next), or, with hooks off or on a remote host, off the session's OSC 7501 status once it speaks it (`blocked` on a permission or a question is `input`, `error` and a signed-out `blocked` are `error`), else off the screen through the strict `detectPermissionDialog()`. Exactly one of the three per tab (`attentionSource()` in `terminal/programStatus.js`), so no two sources overwrite each other
- **Drag-reorder handlers measure before they write:** `dragover` fires on every pointer move, and a `getBoundingClientRect()` that follows a style write in the same document cannot be answered from the cached layout. The four tab-reorder handlers (sidebar rail and its Customize modal in `renderer.js`, `ProjectBar`, `TerminalManager`) each used to write a marker class and then measure, forcing one full synchronous layout per event over a document holding the chat transcript and the file tree, which is what made moving a tab freeze the window for seconds. They now read first and skip every write while the drop position is unchanged, which is most events. `ProjectList` reaches the same place by throttling to 50 ms instead. When adding another reorder surface, follow the same shape
- **External editor launches report their failure:** `spawn` raises a missing binary asynchronously, so `openInEditor` awaits the child's `spawn`/`error` before answering and the preload bridge is `invoke`, not `send`. Renderer callers go through `src/renderer/utils/editor.js`, which toasts on `success: false`. On macOS a GUI editor whose CLI shim was never installed (the default for VS Code) falls back to `open -a <bundle>`; before this, "Open in editor" was simply a button that did nothing, anywhere in the app
- **Remote SSH projects** (`design/remote-ssh.md`): a remote project is a `general` project whose `path` is `ssh-remote://<profileId><posix path>` and whose `remote` block holds `{ profileId, path, hostLabel }`. The URI is its identity, deduped exactly and case-sensitively, and it fails closed everywhere nothing was taught about it yet: it is not absolute, so `rendererSecurity` never grants it (and skips the project explicitly anyway), `fs.existsSync` answers false, and the startup git sweep, dashboard preload, missing-path check and session restore all skip it before probing. Nothing connects at startup; opening the project or clicking its badge does. Terminal tabs and quick actions run on the host over `ssh -tt`, resolved in main from the URI (the renderer never names a host); a dropped connection leaves the tab under a "connection lost" overlay and respawns it when the host is back (Claude tabs with `--resume`, shells in the same directory or reattached to their tmux session), automatic respawns never follow an auth or host key failure, and remote tabs come back from the last run when the project is opened, not at boot. Tab ownership is by project id as soon as a remote project is involved (`sameProject()`), and with hooks on, remote tabs get their events from the scraping provider (their CLI never reaches the local hook server). Chat runs the host's own `claude` through the SDK's `spawnClaudeCodeProcess` hook (`sshClaudeSpawn.js`), resolved in main from the URI with no account and no launch context from the renderer; the remote command line carries an env allowlist only, never PATH, HOME or a credential. A lost connection is `connection_lost`, and the tab resumes with the CLI session id once the host is back. The tab says that this app's MCP tools and Claude in Chrome do not reach a remote CLI, refuses local path attachments, and drops the `@errors` and `@selection` mentions. Session history, replay, changes and export are read from the remote `~/.claude/projects` over the channel by the same parsers; while the host is away the views say where the history is rather than show an empty list. Git runs on the host through the same `git.js` primitives (`[ -d dir ] || exit 96; cd -- dir && GIT_TERMINAL_PROMPT=0 exec git -c protocol.ext.allow=never ...`), so the Git panel, branch dropdown, dashboard, commit messages, PR descriptions, worktrees, stats and TODO scan keep their result contracts; a host that is away is `reason: 'disconnected'`, which the Git panel shows as "reconnecting to <host>" rather than "not a git repository". The startup sweep still skips remote projects and fills them in when their host connects; the dashboard of one whose host is away shows its last known data from `~/.claude-terminal/remote-cache/<projectId>/` and asks the host nothing. Files go through `src/renderer/utils/projectFs.js`, which hands a local path the very `fs.promises` and `path` it always had and a URI an adapter over the async `ssh-fs` IPC with POSIX path rules, so the explorer, the Files screen, file tabs, the Memory editor (the host's own `~/.claude/projects/<encoded>/` for private instructions and memory), context packs and the chat's `@file`, `@project`, Read/Edit cards and artifact capture work on the host and never touch the synchronous fs bridge. A directory is one request, a name search one `git ls-files` and a content search one `git grep`; expanded remote directories are polled in one batched request per host (or watched with `inotifywait`) only while the explorer is on screen and the window focused; a remote root whose host is not connected is shown with a Connect button rather than loaded, so selection never connects. Images, video, audio, PDF and 3D previews are downloaded once into `remote-cache/<projectId>/media/` and shown through the existing `file://` paths, leaving the CSP untouched. Open in editor launches `<editor> --remote ssh-remote+<alias>` for VS Code, Cursor and Windsurf and is disabled with the reason for every other editor; Reveal in Explorer is disabled; a move, paste or drop between a local root and a remote one is refused with a toast
- **App themes and ambience** (`src/renderer/ambience/`): a theme is data (`themes.js`: id, category, scene + scene params, a four-colour palette, glass values, terminal colours, soundscape), the same shape for the ~30 built-ins, the user's `customThemes` and an imported JSON. `ThemeEngine` is driven by settings alone and subscribed to them, so every surface (Theme Studio, the titlebar popover, the palette's zen command, MCP `settings_set`) only writes a key: it applies the derived tokens (`palette.js`, every text step forced to WCAG AA), mounts `AmbientBackground` (one fixed canvas at z-index -1 plus a scrim, below device resolution, capped at 30 fps and 12 fps unfocused, stopped while hidden, one still frame under reduced motion, a scene that throws replaced by a gradient), registers the derived `ambient` xterm theme, plays the soundscape (`AmbientSound.js`, Web Audio generated live, no file) and sets the layout classes. `ambience.css` makes the scene show through by redefining the `--bg-*` tokens as translucent mixes **inside the three panes only** (titlebar, sidebar, content), so page backgrounds turn transparent, cards turn to glass and popovers, menus and modals outside the panes stay opaque; one `backdrop-filter` per pane, never per message. A theme's `render` is `smooth` or `pixel`: the pixel renderer draws the scene at one canvas pixel per tile (`cell` CSS px), scales it up with `image-rendering: pixelated`, and a CSS gradient layer draws the gaps; a pixel-native scene (`neonrain`, with the 5x7 LED font in `scenes/_pixelfont.js`) reads `env.cell` and draws tile by tile, any other scene is simply drawn coarser. A theme's `tagline` shows above an empty conversation (`--theme-tagline`). Scenes (`scenes/*.js`) share one contract (`scenes/_kit.js`): `create(ctx, env) -> { resize, render(time, dt), destroy }`, deterministic, static layers pre-rendered on resize, a full frame at any `time`. Choosing a theme writes its accent to `accentColor` and its terminal colours to `terminalTheme`, both still overridable from their own settings; the settings panel's autosave reads those from its own controls, so `ThemeStudio` moves them to match (`onSettingsDomSync`)
- **Claude companion** (`src/renderer/ui/companion/`, `styles/companion.css`): a pixel Claude that lives along the bottom of the window. `sprite.js` draws it as SVG rects on the 14x14 grid of `claude-mascot.svg` (a viewBox with room above the head for accessories), in seven colours, with eight accessories and one face per mood; `sound.js` synthesises its sounds with Web Audio (purr, boing, thud, pop, chomp, chime, and filtered noise that follows the breathing), off by default; `ClaudeCompanion.js` is the behaviour. Play: drag and throw it (gravity, wall and floor bounces, dizzy after a hard hit), stroke it (pointer moving over it with no button: hearts, purring, a stroke counter), click to hop, a ball it chases and kicks (bored after four kicks until the user touches it again), a cookie it runs to and eats. Unwind: guided breathing (double-click: 4 in, 4 hold, 6 out, five cycles) and a guided stretch, both one step list run by `startRoutine`; a 25 minute focus timer then a 5 minute break, shown as a ring on the companion; after 45 minutes of Claude work it offers a stretch, late at night (23:00-05:00, at most hourly) it yawns and suggests bed; an offer is taken by the next click within 30 s. It reads `terminalsState` per terminal (chat tabs and hook-driven PTY tabs both write it; basic, FiveM and web app terminals are skipped): thinking dots while any turn runs, a "!" while one waits on the user (`attention: 'input'`), when a click opens that tab through `focusTerminalTab` in renderer.js (shared with notification clicks), and a celebration naming the project when a turn of more than 4 s ends. A greeting by time of day once a day; asleep after four idle minutes; a short wander otherwise. Asked for, never imposed: hidden until `companionPromptDone`, set by the setup wizard's companion step or, for a profile that skipped it, by the one-time question in `prompt.js` (`maybeAskForCompanion`, after the other first-launch modals, waiting while any modal is open, dismissing it counts as no; a profile that had already hidden it is not asked). Then driven by `settings.companionEnabled` (the ambience popover toggles it and settles the question too, the menu's Hide writes it); position, colour, accessory, sound and counters live in localStorage (`ct-companion`). The rAF loop only runs while something moves; behaviour runs on a 4-13 s timer. Under reduced motion it neither wanders, flies nor chases
- **The command palette has one permanent affordance:** the `#titlebar-search` pill in `index.html`'s titlebar, wired to `openCommandPalette()` in `renderer.js`. Before it, the palette was reachable only by `Ctrl+K` / `Ctrl+P` / `Ctrl+Shift+P` and the tray, so nothing on screen said it existed outside `layoutMode: 'focus'`, which has its own `.focus-search` in the focus bar (hence the one rule in `focus-layout.css` hiding the titlebar's). The chord's `kbd` text is written by the renderer, because macOS types it with ⌘. The nudge for someone who still navigates by clicking is `discovery/rules/commandPalette.rule.js`, counting `nav:screen` signals; opening the palette by any route marks `command-palette` used and retires it for good
- **The dashboard is drawn in one vocabulary** (`dashboard/briefing.js`, `styles/dashboard.css`): every block on the page - the briefing cards, the folded statistics sections and the overview's folder groups - opens on the same head, `Brief.sectionHeadHtml()`: a 14px glyph that goes accent while the block is hovered, a sentence-case title, the row count as a pill, and a right slot the block fills (the activity legend). Rows put their glyph in a fixed 16px slot so titles line up down a column, and a needs-attention row carries the glyph for *what it is* - an arrow up for commits to push, a pencil for changed files - rather than one triangle per tone, which is the same reason the chat's task rows dropped their coloured bars. Colour is reserved for meaning: the metric tiles tint their icon slot with the tone, and the code-statistics figures that used to be four large accent numbers are plain text. The three briefing cards are built by `buildResumeCardHtml` / `buildTodoCardHtml` / `buildActivityCardHtml` rather than inline, because the first paint and `wireBriefing`'s repaint describe the same card and used to be able to drift. The icon set is static markup in `briefing.js`; `icon()` interpolates its argument, so nothing from a project, a branch or a host may reach it.
- **Press feedback and motion:** `src/renderer/ui/pressFeedback.js` gives every clickable control a 240 ms give through one delegated `pointerdown` and the Web Animations API on the individual `scale` property (so it composes with a control's own `transform` and plays through its own `transition`); drag sources get a brightness pulse instead, since the reorder handlers measure rects mid-drag. Screens, settings panels, sessions and menus animate in from `ambience.css`. All of it is off under reduced motion. `uiBorders` ('subtle' by default) fades borders and drops the structural separators between panes; `ambientBrightness` dims the scene with one CSS `brightness()` on the canvas
- **Security:** `dompurify` for all user-rendered markdown; never inject untrusted HTML into chat/dashboard

## Testing

```bash
npm test                    # Run all 413 unit test files (jsdom environment)
npm run test:watch          # Watch mode
npm run check:docs          # Verify this file and the READMEs still match the tree
npm run lint                # ESLint (see below)
npm run test:e2e            # Playwright smoke test against the real Electron app
```

### Unit tests (Jest)

- **Framework:** Jest with jsdom, 413 test files
- **Setup:** `tests/setup.js` mocks `window.electron_nodeModules`, `window.electron_api`, `requestAnimationFrame`
- **Pattern:** `**/tests/**/*.test.js`
- **Directories:**
  - `core/` - BaseComponent, BasePanel, ApiProvider, ServiceContainer
  - `events/` - hook session routing, permission-notification suppression by permission mode, a terminal tab's waiting flag read off the hooks (remote tabs and the scraping provider alongside the hooks are in `ui/terminalRemoteTab`)
  - `features/` - shortcuts, the control tower board (sections by what a session needs, the three inline actions, and the status derivation behind each row: a restored session that must not read as working, a stuck "working" title demoting without turning green, a finished session holding its green until it is opened, one row per tab when a chat tab switches to terminal mode), files dock, setup wizard, tab focus, ui_navigate, the account binding + project attribution every `terminal.create` call has to send, the trigger wire that makes an MCP `project_create`/`update`/`delete` reach a running window, and the MCP tab tools (`terminal_create`, `tab_send`, `tab_close`, `chat_respond_permission`) running in the background: the active tab, the shown project, the focus and the caret stay the user's, and the `name` / `prompt` / `ticket` `terminal_create` forwards, with the ticket lookup behind it, and the closed-tab trace: the reason each close path records (only the user's own gestures say `user`) and what `tab_status` / `tab_send` / `tab_wait` answer from it
  - `i18n/` - i18n, coherence across the 6 locales, unused/missing key usage
  - `integration/` - state persistence
  - `issue-trackers/` - adapter discovery and the contract suite every ticket provider adapter must pass, run against a fake tracker deliberately unlike Linear; the Linear adapter's filter translation (end to end, against a fixture that evaluates the filter), error mapping and MCP tool-call detection
  - `ipc/` - accounts usage, claude, hooks, project, usage, workflow save, ssh (no handler takes a host from the renderer; browse lists directories only; Verify host runs the argv main built), the remote project guards on `terminal-create` and `chat-start`, the remote path guard of every git handler (an unknown profile or a path outside every registered project refused before any ssh process, worktrees never granted, a remote clone with no local token, untracked heads in one request), the remote TODO scan and `project-init-git` (a remote terminal or chat is resolved in main and never takes a launch context or an account from the renderer, a host without `claude` is said, a local call is unchanged), `terminal-respawn`, and the tmux cleanup on `terminal-kill`, remote session history (sessions, history, replay, changes, tool output and export equal to the local readers over an in-memory host and over a real sh, tail-first reads asking only for the tail, the listing cache, the `disconnected` marker, remote delete and the move refusal), the external-editor launch (the macOS bundle fallback, the failure that has to come back as `success: false` rather than as a console line, and the `--remote ssh-remote+<alias>` argv for a remote file), the `ssh-fs` remote file API (containment after normalisation, a write through a symlinked directory refused by a real sh, the blocklist, the private memory grant, one request per listing and per search, writes atomic and failing fast while reconnecting, the media cache, the CSP left unchanged), and the explorer's remote directory poller (chokidar's payload shape, polling only while active and connected, the resync after a reconnect, inotifywait), and the main-side refusals of the local-only features for a remote project (cloud upload, zip and git, and database detection refused with the capability message before any disk, git or network call; local paths unchanged)
  - `remote-ui/` - hierarchy
  - `security/` - security tests, including the renderer fs bridge denylist and the MCP `chat_respond_permission` tool, which may deny a chat tab's permission request but grants one only when the user turned on `mcpPermissionGrantsEnabled`, itself read-only over MCP; `tab_send` refusing to type into a terminal tab that shows the CLI's approval dialog, under the same opt-in; and `alwaysAllowBypassesSession`, the opt-in that brings back Always Allow switching the conversation to bypass, also read-only over MCP
  - `services/` - ChatService, the GitHub login states (a 401 read as `expired` and the token dropped, a 403 or 5xx keeping it, codes on refused writes, a newer token never dropped by an older refusal, the Device Flow cancelled and superseded), AccountManager, IssueTrackerService (where a ticket tracker key may go: the credential store, never the file or the renderer), IssueLinkService, IssueDetectionService, ArtifactService, DatabaseService, DashboardService, DiffRenderer, HooksService, KnowledgeService, MarkdownRenderer, ModelCatalogService, ModelAccessService (Mythos access per account), RemoteServer, RemoteControlService, UsageService, VoiceService, WorkflowRunner, the workflow engine suite, the lazy `xtermLoader`, the lazy project-type registry, the `~/.claude.json` merge in `McpService.saveMcps`, the plugin-manifest guard in `PluginService.installPlugin`, the silent-install arguments in `UpdaterService.quitAndInstall`, the mermaid failure containment in `postProcess` (`suppressErrorRendering` plus the temp-element cleanup, neither of which shows until a diagram fails), the corruption guards shared by `MarketplaceService`, `WorkspaceService` and `KnowledgeService`, the PTY `'error'` listener `TerminalService.create` registers so node-pty cannot rethrow a socket error into the main process, the em dash ban in `BuiltinSystemPrompts` (present on every path, and obeyed by the prompt text itself), the feature suggestions (`discovery*`: the daily cap, cooldowns, dismissals, the global switch, nothing during a turn, a waiting card or a modal, nothing for a feature in use, an unreadable `discovery.json`, each rule on its own, and the wiring against the real terminals state), and `SshHostService` (backoff schedule, no retry after auth or host key failures, the status sequence, reads waiting and writes failing fast, the unreadable-store abort, profile validation, the PTY launch context, the lane pool under a burst and behind a slow request, the keepalive on an idle lane when lane 0 is stuck, `ssh -G` alias resolution, and a real handshake against `tests/helpers/fake-ssh.js`), and remote terminals in `TerminalService` (the ssh argv, a cwd round-tripped through a real sh, exit 255 as a disconnect, respawn, tmux, a terminal-only CLI command handed over from a remote chat, and the local spawn pinned byte for byte), the remote dashboard (`remote-cache/<projectId>/dashboard.json`, the project type from the remote stats listing, nothing asked of a host that is away, a new render once it connects), and remote chat sessions in `ChatService` (the local options object pinned field by field, the spawn hook only for a remote project, no Chrome server, no account overlay, no catalog ingestion, stderr piped, ssh failures and `connection_lost`), and the local-only workflow parts for remote projects (every node that runs here refuses a URI, a remote run context or a picked remote project id with the `workflowNodes` reason, the legacy Claude step never falls back to `~`, the scheduler never watches a remote project and says why in the trigger health, parallel runs are refused in main, `registry.forProject` gives a remote project the general type), and the dashboard type note of a remote project recorded with another type, and `PilotGuard` (a report delivered or not, the question a session sent through its pilot asked once) with its wiring in `ChatService`, and the agents' waits (`agentWaits`: what counts as a wait, a machine asleep kept out, the week against the same days of last week, and `agent-waits.json` absent, kept, unreadable and flushed at quit)
  - `shared/` - context usage, cron, issue trackers (the sanitisers between adapter output and the DOM), model options, permission modes, redis command allowlist, simple-task, terminal-only CLI commands, remote paths, remote capabilities (every row of design section 8 is in the table and the other way round, each with its reason in all six locales and an English message for main), and the remote shell quoting (round-tripped through a real `/bin/sh -c`, and fish/tcsh when installed)
  - `smoke/` - every module parses and loads
  - `state/` - State plus each state module, including the latched save block `timeTracking.state.js` applies to an unreadable `timetracking.json`, remote projects in `projects.state.js` (case-sensitive URI dedupe, no missing-path flag, no account binding) and `remoteHosts.state.js` (nothing connects at startup or on the restore path, the idle disconnect)
  - `styles/` - the CSS custom-property contract: no stylesheet may read `var(--x)` bare for a token nothing declares. That is invalid at computed-value time, so the **whole** declaration drops silently - it shipped an invisible terminal spinner, square overview cards and four rules rendering in the wrong font before anything caught it. Properties the app sets per element from JS are allowlisted with the site that sets them, and the allowlist is itself checked for entries that have gone stale. Also the session column's overlay contract: while `.chat-side` is open the transcript gives up its width (less the rail) as a margin, never a transform or padding, since either left the transcript's scrollbar under the opaque column
  - `ui/` - the first-launch project import (all ticked, only the ticked added, asked once, a failed discovery asked again, a folder added meanwhile not offered), the GitHub sign-in (Device Flow, token form fallback, cancel stopping the poll, one modal for two callers) and the line each view shows without GitHub, the attention flag on a tab (waiting on an answer, ended on an error, finished off screen) and how a chat turn reaches it, the split view (the layout tree, the minimum pane size, saved indices, panes drawn without moving a wrapper, the project filter, closing a pane, the drop zones measured once per drag, the handles, the type consoles refused, and the xterm key handler stepping aside for the split shortcuts as bound), the Tickets screen against the real service and the fake tracker (stale answers dropped, search debounced, a board drop on a tracker whose states belong to no team, view remembered without the search text) and its pure view module, again with the Linear adapter for what only a tracker with teams, priorities and branch names exercises (status ids across teams, a board of one team's states, starting a session on the tracker's branch), the session's Tickets tab and the terminal Tickets button, the Settings → Tickets connection cards (the key leaves the input whatever the answer, network names are escaped), chat account switch, chat limit error, the switch offer's per-account usage and the accounts it greys out (`accountUsage.blockingLimit`), replayed tool output, task widget, tasks drawer, ClaudeRemotePanel, navigation mode, kanban live refresh, toast, the drag-reorder invariant that keeps a tab drag from forcing a layout per pointer move, the Files viewer's rendered/source/diff modes and its reload button, and the flattened far side of the transcript store (what may be held as markup, that a rebuilt entry keeps its dataset and its delegated handlers, and that a listener bound to the element does not survive, which is the whole reason the rule is an allowlist), and Open Remote Project (a saved profile carries no secret field, the browser lists directories only, clone names the host by profile id, the created project is a URI-shaped `general` project) with the host badge states, remote terminal tabs (overlay, respawn rules, the resume watchdog keyed on the host being connected, ownership by project id, scraping events with hooks on), remote quick actions (`$HOME` left literal, the host path, typed once the host answers), remote files (the explorer, the Files viewer, file tabs, the Memory editor and context packs read and write through `ssh.fs` and never the sync bridge, one request per directory and per search, local/remote moves refused, Open in editor and Reveal in Explorer gated), the Git panel's "reconnecting to <host>" banner for a host that is away, the git sweep filling remote projects in once their host connects, the Control Tower branch read from the host and never from `.git/HEAD`, and remote chat tabs (the start carries no account, the host bar, the connection-lost banner and the resume with the CLI session id, local path attachments refused), and the controls disabled for a remote project with their reason as tooltip (type menu items and settings, Open in Explorer, non VS Code editors, the account picker, New run and the run picker, the workflow cwd, project and trigger pickers, the Automations sheet, the workflow editor's custom dropdown, the Cloud upload picker) while the same controls render unchanged for a local project, plus no local fs or git from the MCP panel, the Control Tower or database detection, and the composer showing on a session's Conversation tab only (a chip added from outside still lands in it), and a session another one put on hold through `tab_send`: the pause mark, the banner naming the sender, the hold lifted by the next message whoever sends it, and a topic's pilot: who can pilot, the row it leads, the close it refuses, the reports its sessions send it (straight to it, or held while it waits on the user) and the cards and frames they are drawn in
  - `utils/` - the discovery of the folders Claude Code was used in (path from `cwd`, never the directory name; worktrees, temp, home, install folder and missing folders left out; tail then head), attachments, color, commit messages, drop paths, file icons, file lock, format, frontmatter, git (including the argv shape of every command built from a path or a tag name, the local argv of every exported command pinned against a recorded snapshot, and remote git: the quoted script, the failure mapping, the 2 s read cache, cancellation at quit, worktrees as URIs, and stats, TODO grep and untracked heads run through a real sh), http cache, session search, shell, syntax highlight, tool registry, the `projectFs` facade, and the SSH transport: argv builder, frame parser, lanes, `remoteFs` (with its forward line walk) and `projectTarget`, and the remote chat spawn hook (what reaches the remote command line, run through a real sh with a stand-in `claude`), run against a real local sh through `tests/helpers/fake-ssh.js` (Git for Windows' `sh.exe` on Windows, skipped when there is none)

### Lint (`eslint.config.js`)

Flat config, ESLint 10. Two things it deliberately does not do:

- **No formatting rules, and no Prettier.** The codebase is hand-formatted and
  consistently so; a reformatting pass would rewrite most of ~144k lines and bury
  every `git blame` that currently explains why something is the way it is.
- **Nothing that would need a mass `eslint-disable` sweep to go green.** A lint run
  that is red on arrival gets ignored, and then it guards nothing. Rules that fire
  widely on existing working code are `warn`; `npm run lint` fails on errors only.
  `require-await` is off outright: async-without-await is a convention here (the MCP
  tool-module contract, the uniformly-async IPC handlers, test mocks mirroring async
  signatures), so its 497 hits were all non-actionable.

What it is for is the third thing - the architectural boundaries this file describes
in prose, which until now were enforced by nobody:

| Boundary | Rule |
|----------|------|
| The renderer never gets `child_process`, `fs`, `net`, `electron`... | `no-restricted-syntax` on the `require()` call |
| The renderer never reaches into `src/main/` | same |
| The main process never requires `src/renderer/` | same |
| No `document` / `navigator` / `localStorage` in main | `no-restricted-globals` |

`no-restricted-imports` only understands ESM `import`, and the `no-restricted-modules`
rule that covered `require()` was removed in ESLint 7, so these are written as esquery
selectors over the `require()` call shape instead.

These are not hypothetical. The renderer/electron rule was added after five click
handlers were found calling `require('electron').shell.openExternal(...)` from renderer
code, which throws under `contextIsolation` - so none of those buttons had ever worked.
If one of these rules fires, the fix is a new IPC handler, not an `eslint-disable`.

Two documented exceptions, both real:

- `src/main/workflow-nodes/**` may use `document` and `window`. Each `*.node.js` exports
  both an `execute()` that runs in main and that node's config-panel UI;
  `workflow.ipc.js` ships the UI half to the renderer as source text (`fn.toString()`)
  where it is rehydrated with `new Function()`. Those functions only ever run in the
  renderer.
- `src/renderer/viewers/**` is ESM, not CommonJS: both viewers are built as separate
  bundles and pulled in with a dynamic `import()`.

### E2E smoke (`tests/e2e/smoke.js`)

All 158 Jest suites run in jsdom against a mocked `window.electron_api`, so nothing
in the repository asserts that the application actually starts. Every regression of
the shape "the window opens but panel X throws on first render" has had to be found
by a human opening the app. This covers that gap and only that.

It uses Playwright's `_electron` driver (no `@playwright/test`; it is a plain Node
script, run with `node tests/e2e/smoke.js`) and asserts three things:

1. The window opens and the custom titlebar renders.
2. Every sidebar tab opens without a renderer console error or uncaught page error,
   attributed to the tab that produced it.
3. `ErrorLogService` recorded no `critical` entry - which, per that service, means no
   `uncaughtException` and no `unhandledRejection` in the main process.

`CT_E2E_ELECTRON` names another Electron binary to launch, for a checkout whose
`node_modules` holds none (a git worktree sharing another checkout's dependencies).

Isolation is the fiddly part, and there are three separate reasons for it:

- `HOME` / `USERPROFILE` point at a throwaway directory, so `os.homedir()` relocates
  **both** `~/.claude-terminal` and `~/.claude`, in the main process and the renderer
  alike. That is why the env is overridden rather than teaching `paths.js` a
  `CT_DATA_DIR`: only one of those two directories is this app's data.
- `--user-data-dir` gives Electron its own profile, which also scopes
  `app.requestSingleInstanceLock()`. Without it the launch would hit the developer's
  already-running instance and quit immediately.
- `settings.json` is seeded with `setupCompleted: true`, because a genuinely
  first-launch profile opens the setup wizard instead of the main window. Networked
  and background features are seeded off, so a failure means a panel threw rather
  than a relay being unreachable.

Kept out of `npm test`: it needs a display (`xvfb-run` on Linux CI) and a built
renderer bundle. Running it locally also needs the native modules built against
Electron's ABI (`npm run postinstall`), which on Windows means a Python and MSVC
toolchain for `node-pty`.

It does pass without those, because it opens every tab but never spawns a
terminal or reads a credential. That is worth knowing before reading a green
run as "the natives are fine": it covers first render of all 20 panels, not
`node-pty` or `keytar`. `npm run test:runtime` is the one that covers those.

### Remote SSH live harness (`scripts/remote-ssh-live.cjs`)

Every remote SSH test in `npm test` runs against `tests/helpers/fake-ssh.js`, a
stand-in that execs the local sh, so none of them meets a real sshd, a ProxyJump,
Windows OpenSSH, dash as `/bin/sh` or a dropped network. `npm run test:remote-live`
does: plain Node, the real main-process modules with Electron stubbed, against a
throwaway host. Opt-in and never in CI: without `CT_REMOTE_LIVE_DEST=[user@]host[:port]`
it exits 0 at once. `CT_REMOTE_LIVE_JUMP` adds a ProxyJump; `CT_REMOTE_LIVE_ADMIN`
(a root route to the host that does not use its network, such as
`ssh -p 2222 root@pve pct exec 990 --`) unlocks the scenarios that need root:
host key states from a dedicated known_hosts, a user without a key, a network
drop, an sshd restart, login shells, and the check that nothing is left running
on the host. It never writes the user's known_hosts and never copies a credential;
the header of the script lists every variable. Its first run found three bugs
the fake could not show (design/remote-ssh.md sections 2.3 and 6). It also
drives the execution side: remote PTYs through node-pty (exit codes, a killed
sshd session versus `exit 255`, tmux reattach, tcsh and fish), quick actions
with `$BRANCH` read on the host, and a chat through `ChatService` and the
Agent SDK over ssh against a `claude` installed on the host but never logged
in, so the expected end of a chat there is the CLI's own "Not logged in".

## CI/CD

**GitHub Actions (`.github/workflows/`):**

- `ci.yml` - triggers on push to `main` and PRs. Four jobs:
  - `lint` - Ubuntu only, `npm run check:docs` then `npm run lint`, installed with `--ignore-scripts` so no native rebuild is needed. Fast, fails first.
  - `test` - matrix Node 22 + 24 on windows-latest, ubuntu-latest, macos-latest: `npm ci`, `build:renderer`, `test`. 22 is the floor `engines.node` declares, so it is exercised rather than assumed.
  - `coverage` - Ubuntu only, deliberately off the test matrix: instrumenting the two largest renderer files roughly triples the suite, and coverage is a property of the tests rather than of the platform. The thresholds in `package.json` are a ratchet set just below what was measured, never an aspiration.
  - `e2e` - Ubuntu only, under `xvfb-run`, and **blocking**. It shipped `continue-on-error` for one commit; in that window it failed twice while the run still reported `success`, so nobody saw it. A test that cannot fail the build reports nothing. Flakiness under Xvfb is worth seeing and fixing rather than muting.
- `release.yml` - triggers on `v*` tags. Builds NSIS (Windows x64), DMG (macOS arm64 + x64), AppImage (Linux x64). Six jobs: `create-release` runs first and alone, then the three build jobs, `merge-mac-yml`, and `release-ready`.
  - **`create-release` exists because the build jobs cannot be trusted to create the release.** Each runs `electron-builder --publish always`, and electron-builder creates the release itself when it finds none for the tag. Four jobs starting in the same second all found none, and two created one: v1.3.3 produced **two drafts** with the assets split between them, so each updater manifest described half the build. Creating it once up front removes the race, and the release id is passed down so nothing downstream searches by tag again.
  - The release is left a **draft** on purpose - the notes are written by hand, and publishing is the last manual step. `release-ready` is what keeps a draft from being silently forgotten the way v1.3.3's was: it fails the run if a second release appeared for the tag or if any of the seven expected assets is missing, and writes the draft's URL and asset list into the job summary.
  - Listings use `?per_page=100` rather than `--paginate`. With `--jq`, `gh` applies the filter per page and emits one array per page, so a `length` over it would return one number per page rather than one.
- `i18n-badge.yml` - updates i18n coverage badges (gist `ec1241ea62520261790ef5a411b4b212`).

**Installer:** electron-builder config in `electron-builder.config.js`. AppId: `com.yanis.claude-terminal`. NSIS per-user install. Publishes to GitHub releases.

## Bundled Resources

- `resources/bundled-skills/` - `create-skill`, `create-agents` guides
- `resources/hooks/claude-terminal-hook-handler.js` - Node script called by Claude hooks, POSTs events over HTTP
- `resources/mcp-servers/` - shipped MCP servers (see below)
- `assets/` - `icon.ico`, `icon.png`, `claude-mascot.svg`, `mascot-dance.svg`
- `website/` - landing page, changelog, privacy, legal, mascot demo, OG generator
- `remote-ui/` - PWA bundled via `extraResources`

## MCP Tools (`resources/mcp-servers/`)

Claude Terminal ships its own unified MCP server (`claude-terminal-mcp.js`), auto-configured by the app. Tool modules are loaded dynamically from `resources/mcp-servers/tools/` - a new `.js` file there is auto-registered. A specialized `database-mcp-server.js` is also shipped.

**Tool module interface:**
```javascript
module.exports = {
  tools: [{ name, description, inputSchema }],
  handle: async (toolName, args) => ({ content: [{ type: 'text', text }], isError? }),
  cleanup: async () => {}
};
```

**Env vars available in MCP tools:** `CT_DATA_DIR` (`~/.claude-terminal/`), `CT_PROJECT_PATH` (current project).

**Available tool modules (27):**

Files prefixed with `_` are shared helpers, not tool modules — the loader ignores them because they export no `tools`/`handle`. `_workflowStore.js` owns the single definitions.json writer protocol (cross-process lock, atomic write, reload signal) used by both `workflow.js` and `automation.js`. `_installRequests.js` is the request/response with the app that `plugins.js` and `marketplace.js` install through (see `InstallRequestService`): on timeout it takes a request back that the app has not picked up, so a closed app never runs it at its next start.

| Module | Key tools |
|--------|-----------|
| `projects.js` | `project_list`, `project_info`, `project_todos`. On a remote (SSH) project, `project_info`, `project_todos` and `project_stats` say it lives on its host and is not readable from the MCP server, and `project_create` refuses an `ssh-remote://` path |
| `timetracking.js` | `time_today`, `time_week`, `time_summary`, `time_project` |
| `sessions.js` | `session_list`, `session_replay`, `session_search` (cross-project keyword search over past conversations, index-free), `session_recap` (compact "where are we at" digest) |
| `database.js` | `db_query`, `db_list_tables`, `db_describe_table`, `db_schema_full`, `db_stats`, `db_export` |
| `webapp.js` | `webapp_stack`, `webapp_scripts`, `webapp_start`, `webapp_stop` |
| `fivem.js` | `fivem_command`, `fivem_list_resources`, `fivem_read_manifest`, `fivem_resource_files`, `fivem_server_cfg` |
| `discord.js` | `discord_bot_status`, `discord_list_commands` |
| `workflow.js` | Create/list/run/cancel/diagnose + run logs + variables (graph workflows; node tools refuse `mode: 'simple'`) |
| `automation.js` | `automation_list`, `automation_get`, `automation_create`, `automation_update`, `automation_enable`, `automation_delete` — compiles via `src/shared/simple-task.js` |
| `parallel.js` | `parallel_list_runs`, `parallel_run_detail`, `parallel_start_run`, `parallel_cancel_run`, `parallel_cleanup_run`, `parallel_merge_run` |
| `workspace.js` | `workspace_list`, `workspace_info`, `workspace_read_doc`, `workspace_write_doc`, `workspace_search`, `workspace_add_link` |
| `knowledge.js` | `knowledge_list`, `knowledge_get`, `knowledge_search`, `knowledge_write`, `knowledge_delete` — cross-project facts, available in every session |
| `control-tower.js` | `control_tower_agents`, `control_tower_interrupt` |
| `kanban.js` | Kanban columns + tasks (add / move / update / filter / stats) |
| `terminal.js` | `terminal_create`, `terminal_list`, `terminal_send_command`, `terminal_read_output`, `terminal_close`. `terminal_create` takes a `name` for the new tab (kept as given, the first message does not rename it) and, for a chat tab, a first message (`prompt`) and a ticket key (`ticket`), looked up in each connected tracker by `features/mcpTabTicket.js` and linked from the start; a key no tracker knows is said in the answer, and the tab opens all the same |
| `tabs.js` | Tab orchestration with permission control. A tab closed in the last 10 minutes is answered from its trace (`closed` in `tabs.json`: who closed it, when) instead of `Tab not found`; the reason codes and their phrases are in `CLOSED_BY_PHRASES`. What `tab_send` sends a chat tab arrives framed as the calling session's message (`<session-message>`, see `chat/sessionMessages.js`), and its answer names the tab. `tab_send` with `hold` keeps the chat tab it writes to on hold until the next message reaches it (`terminal/sessionHold.js`), naming the sender from the `callerTabId` that `SessionCallerStamp` adds. `tab_close` refuses a topic's pilot while sessions of its topic are open |
| `user-action.js` | `request_user_action`: a session waits for the user to do something only they can do (create an API key, run a command on their machine, sign in). The wait is the permission prompt, which `UserWaitGuard` forces and the chat draws as an action card: Done lets the call through with the user's note, "I can't" refuses it with their reason. A call not marked `shown` was seen by nobody (a terminal tab) and says so |
| `pilot.js` | `pilot_report`: a session of a topic reports to the topic's pilot, the session that plans it. `done` (its work landed) and `ready` (its part waits on the pilot) hand over the next step, `question` puts a decision that changes the topic's plan to the user through the pilot, and anything else is work found outside its own, which the user may turn into a ticket and a session from the pilot's card (a ticket the session files itself is refused and comes this way). The server cannot tell which session called it; `PilotGuard` delivers the report and marks the call `delivered`, and an unmarked call (no pilot, which is most topics since a pilot is opt-in, or a terminal tab) says nothing was reported and to tell the user instead, with no card or message anywhere |
| `session-wait.js` | `session_wait_until`: a session whose next step cannot happen before a date puts its conversation on hold until then, with why and the message to send then. The server cannot tell which session called it; `SessionWaitGuard` records the wait and marks the call `recorded`, and an unmarked call (a terminal tab, an automation) says nothing can bring it back. `cron_delete`: cancels a job a chat session scheduled with CronCreate, which the app keeps instead of the CLI; the CLI's own CronDelete checks its id against the CLI's (empty) list before any hook runs, so it cannot. Same pattern: `SessionWaitGuard` cancels the job and marks the call `cancelled` |
| `sidebar.js` | `ui_navigate` (switch the displayed panel, live via the `tabs/triggers` pipeline), `ui_state` (read back which panel is showing), `sidebar_get_pinned`, `sidebar_set_pinned` |
| `marketplace.js` | Skill marketplace tools. `marketplace_install` takes the `owner/repo/skill` Install id `marketplace_search` prints (a bare id only when one repository publishes it) and waits for the app to clone it; `marketplace_uninstall` only removes a skill `marketplace.json` records, never one written by hand |
| `plugins.js` | Plugin install / list / catalog. `plugin_list` and `plugin_catalog` read the files as the CLI writes them: `installed_plugins.json` v2 is an object keyed by `<name>@<marketplace>` holding an array of installs (the first is active), `known_marketplaces.json` an object keyed by marketplace name. `plugin_install` / `plugin_uninstall` resolve `name@marketplace` against those files first, then wait for the app's answer |
| `settings.js` | `settings_get`, `settings_set` |
| `usage.js` | `usage_get`, `usage_refresh` — reads the `usage.json` `UsageService` mirrors after each fetch, and asks for a re-fetch through `usage/triggers/`, which the same service sweeps on a short interval (`fs.watch` drops a file created just after the watch is armed, which is precisely this case). Both halves were missing: nothing wrote the file and nothing read the directory, so one tool always answered "no data" and the other reported a refresh that never happened |
| `artifacts.js` | `artifact_list`, `artifact_get`, `artifact_search`, `artifact_versions`, `artifact_stats`, `artifact_delete` — reads the same `src/shared/artifact-store.js` the app uses, hence the poll-for-out-of-process-writes in `ArtifactService` |
| `vault.js` | `vault_search`, `vault_read`, `vault_backlinks` (while `mcpRead` is on), `vault_daily_append`, `vault_create_note` (only once the user turned `mcpWrite` on; off by default) — reads `vault.json` for the folder and goes through the same `src/shared/vault-store.js` as the app; writes only ever add |
| `errorlog.js` | `errorlog_entries`, `errorlog_stats`, `errorlog_patterns`, `errorlog_export`, `errorlog_clear` |

## Conventions

- **Commits:** `feat(scope): description` in English, imperative mood
- **IPC pattern:** Service (main) -> IPC handler -> Preload bridge -> Renderer service
- **Dashboard sections:** `buildXxxHtml()` in `DashboardService.js`
- **CSS:** `.component-name.state` pattern, CSS variables, 38 modular files in `styles/`. No colour literals outside `base.css` - every hard-coded hex is a colour the theme system cannot reach
- **i18n:** add keys to all six locales (`en`, `fr`, `es`, `id`, `zh-CN`, `pt-BR`) - `tests/i18n/i18n-coherence.test.js` fails otherwise; use `t('dot.path')`. Main-process error messages stay in English.
- **State updates:** `state.set()` / `state.setProp()`, subscribe with `state.subscribe()`
- **File I/O:** atomic writes for user data (temp + rename), `.bak` backup
- **Project types:** extend `base-type.js`, register in `registry.js`, provide service + IPC + dashboard + i18n. Look a project's type up with `registry.forProject(project)`, which keeps type hooks away from remote projects
- **Remote projects:** a feature that reads local files, spawns a local process or watches a local folder either works over the SSH channel or gets a row in `src/shared/remote-capabilities.js` (reason in all six locales, a line in `design/remote-ssh.md` section 8), a greyed control with that reason, and a refusal in main. Local behaviour must not move: `can()` answers `{ ok: true }` for a local project
- **Empty states:** a screen with nothing to show uses `EmptyState` (`src/renderer/ui/components/EmptyState.js`), not a panel-local `*-empty` block: what the screen is for, one click to start through the panel's existing "new" handler, nothing created before that click, and `requires` for an action a remote project cannot run.
- **Markdown:** prefer the rich custom blocks (tree, timeline, compare, metrics, api, tabs, discord-embed, workspace-doc, git-commit, workspace-links...) over plain bullet lists.
- **Security:** sanitize user-supplied markdown with `dompurify`; never inject untrusted HTML into chat or dashboard panels.
- **Lint:** `npm run lint` before pushing. The boundary rules encode the main/renderer split described above - if one fires, the fix is a new IPC handler, not an `eslint-disable`.
- **This file:** `npm run check:docs` verifies the counts and paths above against the actual tree. When you add an IPC file, a service, a panel, a node type or a locale, update the matching table in the same commit. A `CLAUDE.md` that sends the reader to a directory that no longer exists is worse than no `CLAUDE.md`.
- **README:** it ships in the app's six locales — `README.md` (English, the base GitHub renders) plus `README.{fr,es,id,zh-CN,pt-BR}.md`. The same `check:docs` run compares the five translations against the English one: identical heading structure, a language switcher reaching every other file, and internal anchors that resolve. Only the *shape* is checked, never the prose. A section added on one side only fails the build, so add or remove a section in all six at once. Anchors are generated from the translated heading text, so a cross-reference cannot be copied verbatim from the English file.
