# Changelog

All notable changes to Claude Terminal are documented in this file.

## [1.5.1] - 2026-12-26

### Added
- **Chat**: an image returned by a tool or an MCP server shows as an image in its card, and any image path in a tool's output opens on click. An image whose file is gone, or on another machine, is read back from the conversation
- **Chat**: each call inside a subagent's card opens on its result, images included, and the card of a subagent is filled again in a conversation you reopen
- **Session Replay**: images returned by a tool are shown, and each call of a group opens on its own
- **Chat**: when Claude's API does not answer, the chat says so and which attempt is running, instead of looking like it is thinking
- **Chat**: Claude Code's own warnings are shown, a full disk included
- **Phone**: the images Claude reads show in the conversation, as do the ones you sent. Tap one to see it whole

### Fixed
- **Chat**, **Session Replay**: a tool that failed no longer wears a green check. It is marked failed, refused or interrupted, a group says how many of its calls failed, and an edit that did not go through says why and is not counted as a change
- **Chat**: a tool's check appears once it has answered, not as soon as it starts
- **Chat**: a reopened conversation keeps the messages received while Claude was working, PDFs sent without text and the questions you turned down, and shows the files you cited by name instead of their whole content
- **Chat**: scrolling back through a conversation no longer loses the result of a tool
- **Chat**: a tool card opened while its tool was still running now shows the result once it arrives
- **Chat**: the card of an image Claude read shows the image as it was then, not what the file became since
- **Phone**: a conversation keeps its whole history, including what came before it was summed up, and older messages load as you scroll up
- **Phone**: the keyboard stays open when you send a message
- **Phone**: past conversations are listed by what you wrote, without the summary they went on from

## [1.5.0] - 2026-12-26

### Added
- **Devices**: one account for all your computers and phones. Sign in once in your browser, add the next device with a single link or QR code, remove one and it is cut off at once
- **Sync**: end-to-end encrypted. Your devices hold the key and the server cannot read anything. A recovery key opens the account if you lose them all
- **Sync**: what a sync replaced or deleted can be restored for 30 days, and a large disappearance asks before it is deleted everywhere
- **Projects**: a project of another computer waits until you clone it or choose its folder, instead of arriving with a path that does not exist
- **Time tracking**: hours worked on your computers add up
- **Chat**: attach images to your answer when Claude asks a question, asks you to do something, or when you turn down a plan or a tool call: paste them, drop them on the card or pick them, up to five
- **Devices**: drive one computer from another. Read the chat conversations open on it, answer Claude, approve what it asks, stop it, change the model or start a new conversation. Off until you allow it on that computer, and end-to-end encrypted like the rest
- **Phone**: the page is new from end to end. Conversations that wait for you come first and are answered from the list. Inside: Claude's work grouped by step, clear requests for commands, edits, questions and plans, stop, model, effort and permission mode, photos, PDFs and project files
- **Phone**: resume a past conversation, start one with its own model and mode, close one
- **Phone**: review a project's changes file by file, commit the ones you choose with a proposed message, push and pull
- **Phone**: notifications when Claude waits for you or is done and you are away from the computer, encrypted for your phone
- **Phone**: light and dark, six languages, and a choice between your computers. When the one you use goes off, the page waits for it instead of moving to another
- **Devices**: a count on the tab says how many conversations on your other computers are waiting for you

### Changed
- **Devices** replaces Connectivity and its three tabs. A phone on the same Wi-Fi still works without an account
- **Server**: rewritten as an account server, with one install command, HTTPS included. Existing servers start with no account and most no longer update by themselves: run the install command again on the server, update the app, then sign in once on each device
- **Workflows**: the webhook address shown in the trigger is now the one that works. Copy it again from the workflow
- **Phone**: the page and the app have to be of the same generation. Update the app on your computer, and your own server if you have one: the page says which one is behind

### Removed
- **Cloud**: Claude sessions running on the server, project uploads, API keys, the admin interface and the per-item sync checkboxes. Remote SSH projects and claude.ai/code cover working on another machine

### Fixed
- **Sync**: a deleted project no longer comes back, renaming twice no longer raises a conflict, and paths, hooks and ports of one computer no longer reach another
- **Security**: cloning a project on the server left the GitHub token in its git configuration, and a persistent Wi-Fi PIN was sent to the relay
- **Accounts**: the summary stays preselected in every account switch dialog (#374)
- **Workspaces**: a workspace written by another window or by the sync is no longer overwritten
- **Chat**: stopping Claude from a phone no longer leaves an internal error code in the conversation

## [1.4.5] - 2026-12-22

### Added
- **Models**: Opus 5.6 and Sonnet 5.6 appear in the model picker for accounts that have access to them, priced at their published rates. The bundled Claude Code is now 2.1.355
- **Chat**: choose where Claude Code compacts a conversation on its own (Settings, Claude): the CLI default, which depends on the model, the full window, or a size of your own. The context gauge marks the real compaction point the CLI reports
- **Chat**: a file rewind now checks first what it would do, shows the CLI's reason when it is refused, and warns when some files were left untouched
- **Chat**: a reply cut off by an interrupt or a broken stream is marked "Reply interrupted"
- **Tasks**: durations are shown on background shell tasks
- **Sessions**: archive and unarchive past sessions, locally and over SSH. Archived sessions are hidden by default, with an "Archived (n)" toggle to show them

### Fixed
- **Chat**: a refused or dropped attempt disappears once its replacement arrives, instead of staying in the conversation
- **Chat**: settings now reach the CLI without a command-line argument, which removes a deprecation warning. Remote hosts with an older `claude` keep the previous way
- **Tasks**: background tasks the CLI closed when a session resumed no longer stay "running", which also kept their tab from hibernating
- **Settings**: the default compaction label no longer claims a single figure
- **Project bar**: the git tools no longer cover the project tabs
- **Topics**: a session is never moved down the row while you are looking at it (#371)

## [1.4.4] - 2026-12-19

### Changed
- **Taskbar**: on Windows, sessions waiting on you show as a dot in the accent colour on the taskbar icon, with the count in its tooltip, instead of Electron's generic number. The collapsed sidebar's Dashboard badge becomes a small dot on the icon corner

### Fixed
- **Voice**: the microphone picker in Settings, Voice lists every microphone again. The app refused the media permission check Chromium makes before listing devices, so only the system default was offered
- **Settings**: dropdown menus open right under their button and on a solid surface, instead of offset or see-through inside a floating or glass pane

## [1.4.3] - 2026-12-19

### Changed
- **Voice**: Settings, Voice has a microphone picker, falling back to the default one when the chosen mic is gone, and a test with a live level bar. The page is redrawn: the engine as a two-way switch, the local models as cards

### Fixed
- **Voice**: a take no longer stops 1.2 s after the click when nothing loud enough came in. Silence only ends a take once someone spoke; before that it waits up to 8 s, and room noise under the speech level does not count, so a pause before speaking or a quiet microphone no longer ends on "Nothing heard"
- **Chat**: the stop and send buttons stay side by side after the mic button

## [1.4.2] - 2026-12-19

### Added
- **Voice**: dictate into a chat or a terminal tab. The words are inserted where you would have typed, never sent, from the composer's mic button or a push-to-talk shortcut that works over any app. Two engines: Whisper running locally on your GPU (no account, no audio leaves the machine, the model downloaded once and checked against a pinned hash) or Groq with your own key. Set it up in Settings, Voice
- **Topics**: group the sessions that work on one thing into a topic, drawn like Chrome's tab groups on a bar above the sessions. Each topic's chip says what its sessions are doing, closing a tab hands over inside its topic, and a session another session opens joins its topic (#330, #342)
- **Your turn**: a button at the end of the sessions bar (Ctrl+Shift+J) takes you through every session waiting on you, oldest first, and back to where you started (#332)
- **Dashboard**: a Cockpit tab opens first, with every Claude session on a board by who has the move (you, working, pending, resting), and a tile saying how long sessions waited on you this week compared with last week (#334, #355)
- **Pilot**: a topic can have a pilot session that plans its work. The other sessions report to it, a session it briefed reports before it rests, and work they find can become a ticket with its own session in one click. In a piloted topic, a session that opens sessions leads them and hears when their work is done (#344, #346, #353, #358)
- **Sessions**: put a conversation on hold until a date, from the tab's menu or from the session itself. It comes back on its own when the date arrives, even after a restart, and the jobs a chat session schedules are kept by the app instead of being lost when the CLI restarts (#294, #326)
- **Sessions**: continue a claude.ai/code session on this machine from the resume dialog (#324)
- **Chat**: a conversation left idle is compacted before its prompt cache expires, so the next message no longer writes the whole history back at twice the input price (#317)
- **Chat**: a message one session sends another is shown as coming from that session, not as your prompt, and a session another one put on hold shows as waiting on it (#338, #336)
- **Chat**: a question cut off by quitting the app is asked again when the conversation is restored (#360)
- **Accounts**: moving a long conversation to another account can carry a summary instead of its whole history, which the new account would otherwise write to its cache again at twice the input price (#285)
- **Tickets**: start a ticket's session in its own git worktree, and a ticket Claude creates is linked to the session that created it (#305, #310)
- **Tabs**: a tab whose session finished while you were elsewhere is marked until you open it (#304)
- **Automations**: a task sets its own turn limit (30 before, now up to 500), and its notification carries the final reply instead of every message of the run (#362)
- **MCP**: `terminal_create` can name the new tab, give it its first message and link it to a ticket, and a tab closed in the last 10 minutes is answered with who closed it instead of "Tab not found" (#303, #292)

### Changed
- **Chat**: the composer shows on a session's Conversation tab only (#293)
- **Chat**: the hook reports `/compact` prints are folded under one summary line, which turns to a warning when a hook failed (#349)
- **Accounts**: the dialogs that move a conversation to another account are redrawn (#321)

### Fixed
- **Chat**: the background tasks of a session that went away are settled instead of staying "running" until a restart, and a finished `/compact` is no longer replayed when the next session opens (#364, #365)
- **Chat**: tab names, prompt enhancement, commit messages and PR descriptions cost far fewer tokens (a tab title used to send ~41k), and a tab is no longer named after another tab's message
- **Projects**: a folder project holding a network share that stopped answering no longer freezes the app (#369)
- **Chat**: the preview an option of a question carries is shown next to the options (#359)
- **Chat**: a question card with both a single-choice and a multiple-choice question reads each one on its own (#319)
- **Chat**: a question answered elsewhere, such as on claude.ai, shows its answers instead of freezing (#302)
- **Chat**: an answered action card stays in the conversation, with the answer (#328)
- **Chat**: a message sent to a tab while the previous one is still going out waits for it instead of being dropped (#323)
- **Chat**: what a background agent writes no longer lands in the main conversation (#296)
- **Tabs**: the tabs are saved when the app quits, and the tab that was active comes back active (#300)
- **MCP**: `tab_send` reaches a tab `terminal_create` just opened, `tab_read_output` returns a chat tab's messages, and `terminal_create` no longer reports "unknown error" for a tab that did open (#301, #340)
- **MCP**: an agent that finds another tab waiting on a question leaves it to that tab instead of asking it again (#347)
- **Tickets**: the tabs say when no tracker is connected, and follow a tracker being connected or disconnected (#314, #316)
- **Settings**: searching by a setting's English name works in a translated interface, Settings opens when clicked right after launch, and unpinning a sidebar tab lasts past a restart (#309, #291, #312)
- **Hooks**: the startup check that repairs Claude Code's hooks runs again; it read the settings before they were loaded (#348)
- **Notifications**: eight messages that appeared as an empty toast show their text again (#283)
- **Windows**: two processes writing the same file no longer fail with `EPERM` (#289)
- **Projects**: the terminal count in a project's hover card is translated, and worktree tabs lose a stray top border (#290, #307)

### Performance
- **Themes**: the ambient themes no longer recompute the styles of the whole window on every change, which cost hundreds of milliseconds on a long conversation (#367)

## [1.4.1] - 2026-12-08

### Added
- **Chat**: a session that needs you says so. A question asked in prose is turned into a question card, a new `request_user_action` tool shows an action card handled the same way, and a tab whose background tasks are still running shows a hollow dot and counts as working (#281)
- **Cloud sync**: choose what syncs item by item. Skills, agents, global knowledge, workspaces and context packs each have their own toggle and a list with all/none, and a category that stopped syncing says so next to its toggle
- **Cloud sync**: global knowledge, workspaces and context packs now sync. A self-hosted relay needs updating to accept them; an older one is detected and those categories are set aside with the reason
- **Command palette**: a search pill in the titlebar opens it, so it is no longer reachable only by keyboard

### Changed
- **Control Tower**: live sessions are grouped by what they need from you (waiting, working, resting), and a permission, question or plan is settled in place
- **Dashboard**: every section is drawn the same way, metric tiles show the last seven days, and Pull and Push say how many commits they will move
- **Companion**: the pixel Claude stays hidden until you say you want it, in the setup wizard or in a one-time question
- **Telemetry**: anonymous telemetry is on by default for new installs, but nothing is sent until a first-launch notice has been shown, with its own Disable button. Error reports stay off until you turn them on, and a choice to disable is never reversed
- **Chat**: a conversation width saved by the old default is moved to full width once; a width picked afterwards is kept

### Fixed
- **Cloud sync**: a skill linked into `~/.claude/skills` no longer stops every skill from syncing, and a machine that syncs for the first time no longer overwrites the cloud copy
- **MCP**: `plugin_install`, `plugin_uninstall`, `marketplace_install` and `marketplace_uninstall` now actually install and uninstall, instead of reporting work that never ran
- **MCP**: `plugin_list` and `plugin_catalog` read installed plugins and marketplaces in the format the CLI writes, instead of always answering "No plugins installed"
- **MCP**: `tab_wait_any` returns when a watched tab is closed instead of waiting for its timeout (#272)
- **Chat**: pasting reaches the input of a tab that was switched from terminal mode (#266)
- **Chat**: the transcript's scrollbar is no longer hidden under the session side column (#267)
- **Chat**: an image read again after being rewritten shows its new content
- **Settings**: the accounts list updates when an account is connected (#270)
- **Tickets**: a link written to `issue-links.json` from outside the app shows without reopening the session (#274), and a ticket key typed in the search comes first (#275)

### Performance
- **Startup**: the dashboards of every project are no longer loaded one second after launch, which cost several seconds of main-process work on a long project list
- **Dashboard**: the line count is reused while HEAD has not moved, instead of reading every source file again at each launch

## [1.4.0] - 2026-11-27

### Added
- **Terminal**: choose the shell plain tabs run (PowerShell 7, cmd, Git Bash, WSL, a shell from `/etc/shells` or a custom program) and the terminal application "Open in external terminal" starts, in Settings > General (#255)
- **Terminal**: file paths printed in the terminal, and OSC 8 file links, open in the Files screen and reveal in the tree. Alt+Left / Alt+Right or the mouse back and forward buttons return to the terminal and reopen the file (#264)
- **GitHub**: connect where it is missing. The chat Git tab, pull requests, issues, the dashboard and the clone wizard offer the sign-in on the spot, by Device Flow or a personal access token, and say "Reconnect GitHub" when a stored token has expired
- **Projects**: a first launch offers the folders Claude Code was already used in on this machine, most recent first, all ticked
- **Accounts**: a first launch on a machine with no Claude login opens the sign-in once, and the account it connects becomes the default, so a plain `claude` in a terminal tab is signed in too
- **Accounts**: a chat that dies of a refused login shows a Reconnect button that signs the account back in and picks the turn up again, a signed-out account says so in Settings, and a startup toast names the ones something runs on
- **Git**: a warning with an Install Git action when git is missing from the machine
- **Discovery**: a small toast names a feature at the moment it helps (split view, automations, the commit message generator, context handoff, the database screen, tickets, a second account), at most once a day and never during a turn. It can be turned off in Settings
- **Empty screens**: Database, Workflows, Parallel tasks, Control Tower, Plugins, Dashboard, Files and the Git tab of a folder that is not a repository say what they are for and offer one click to start
- **Themes**: app themes with animated scenes, a focus layout, a one-screen New project dialog, a notes vault with MCP tools and an optional pixel Claude companion (#263)
- **Models**: Fable 5.2 is added and Fable 5.1 moves to the legacy tier. Mythos 5.2 and 5.1 are offered only to the accounts that can use them (#262)

### Changed
- **Chat**: the conversation uses the full width of the window by default. Comfortable and narrow stay available in Settings > Themes
- **Chat**: the session side column and its collapsed strip are restyled, with an icon per section, a calmer task list and a Show more on long histories
- **Settings**: the page uses the full width, and group titles and sidebar headings are in sentence case
- **Toolbar**: the actions, prompts and branch menus are restyled
- Bundled Claude Code updated (Agent SDK 0.3.322)

### Fixed
- **Usage**: the weekly bar stays visible when a rate-limit event only names the session window
- **Chat**: one listener per channel is shared by all chat tabs, which ends the MaxListenersExceededWarning past ten tabs
- **Files**: a missing file is no longer reported as a failure, since the error code now reaches the renderer through the preload bridge
- **Git**: the changes panel keeps its content inside its frame, and its close, Generate PR and Commit buttons are no longer pushed past the right edge
- **Git**: the Install Git button in the Git tab answers clicks again
- **Chrome**: chat sessions start with `--chrome`, so the browser tools load again (#258)
- **Navigation**: Escape is no longer swallowed in sidebar mode, so terminals and dialogs receive it (#243, #261)
- **Terminal**: the close dialog remembers a "Quit" choice

## [1.3.9] - 2026-11-03

### Added
- **Terminal**: split view. Up to four tabs of one project side by side, split right or down (`Ctrl+Shift+D` / `Ctrl+Shift+S`, rebindable) with resizable panes, and the layout comes back with the session
- **Tabs**: a session that waits on you (a permission, a question, a plan) or whose last turn ended on an error says so on its tab, in the project bar and in the project list
- **Chat**: a side column beside the conversation, collapsed by default: an on-demand brief of the session (what it is for, where it stands, what was decided), the branches it worked on with their pull requests, and its linked tickets
- **Chat**: choose the effort subagents run at, in the chat settings or per Claude step of an automation ("Inherit" by default), SSH chats included (Claude Code 2.1.316+ on the host)
- **Chat**: an opt-in setting refuses file writes outside the project folder, in every permission mode. A session with it on loses EnterWorktree / ExitWorktree, and shell commands and MCP tools are not covered (Claude Code 2.1.314+)
- **Terminal**: on macOS and Linux, terminal tabs read Claude Code's own status (OSC 7501) to know when a session waits on you, SSH tabs included

### Changed
- Bundled Claude Code updated to 2.1.316 (Agent SDK 0.3.316). The `haiku` alias now points at Haiku 5.5

### Fixed
- **Windows**: without Git for Windows, Claude Terminal's hooks no longer block every tool call (Claude Code 2.1.298+ refused them all, in terminals and in chat). Hooks already installed are repaired at startup
- **Terminal**: tabs show again that Claude is working when hooks are off, and in SSH tabs. Claude Code now animates its title with half circles instead of braille
- **Cost**: Haiku 5.5 and Sonnet 5.5 are priced at their published rates (Haiku 5.5 was counted at ten times its price), Haiku 5.5's long-prompt tier included. The offline model picker offers Haiku 5.5
- **Chat**: `/mcp` reconnects the MCP servers a live session lost (#244)
- **Chat**: a tab woken from idle sleep no longer reopens on an empty "Conversation resumed" after a restart
- **MCP**: tabs an agent opens, types into or closes stay in the background, and your active tab, focus and caret are left alone
- **Remote Control**: claude.ai learns the session's Claude Code version as soon as it connects
- **Chat**: fork subagents are labelled "Fork of this conversation"
- **Chat**: a new chat tab keeps its name in the sessions list, and a tab saved before it learned its conversation's id reopens as a new conversation instead of failing to resume on every restart (#249)
- **Tickets**: a Linear ticket Claude creates in a session is suggested for it, instead of being keyed to a ticket its description links to (#251)
- **Windows**: a session created right after the sessions list was read no longer stays hidden from it (#253)

## [1.3.8] - 2026-10-27

### Added
- **Chat**: long conversations can hand themselves off. Past a context threshold you choose in the chat settings (off by default), the session writes a summary and the tab carries on in a fresh session that opens on it, under a divider. The previous session stays whole in the history
- **Chat**: the same threshold now also bounds subagents and turns that run far past it, and each subagent card shows its own context window
- **Chat**: idle conversations go to sleep. A tab left alone for 15 minutes (Settings > Chat, 0 to disable) closes its Claude process to free memory; the conversation stays on screen and your next message resumes it
- **Accounts**: a signed-out account can be reconnected in place, without deleting and re-adding it
- **Setup**: the first-launch wizard detects whether Claude Code is installed and can install it for you

### Fixed
- Terminal: the last row of the terminal, where Claude Code shows its status line, is no longer cut off (#242)

## [1.3.7] - 2026-10-20

### Security
- Agents can no longer approve another tab's permission prompts. The MCP tool that answers a tab's prompt can now only deny; granting is back behind an opt-in under Settings > Claude > Agent orchestration, with a warning while it is on. Reported and fixed by Benoît Lelevé (@bleleve)
- Agents can no longer type into a terminal tab that is showing the Claude Code approval dialog, unless that same opt-in is on
- Always Allow now allows only the tool you clicked, instead of switching the whole conversation to bypass permissions. The old behaviour is available as an opt-in setting under the permission modes, with a warning while it is on

### Added
- **Tickets**: connect an issue tracker and work with its tickets from the app. Settings > Tickets stores a personal API key in your OS credential store. A new Tickets screen lists every ticket of your workspace as a list or a board, with search, filters, grouping, sub-issues and a detail pane where you can change status, assignee and priority or comment. You can start a Claude session from a ticket (optionally on the tracker's branch), each chat has a Tickets tab, and `@tickets` mentions a ticket in your prompt. The app suggests tickets it notices in a session and only links them when you say yes (#238, @bleleve)
- **Linear**: the first supported tracker, connected with a personal API key, with sub-issue progress on every ticket (#239, @bleleve)
- **Chat Git tab**: every chat session has a Git tab listing the pull requests it worked on, grouped by what needs you, with their CI status as a dot on the tab. Fix it, Resolve, Update and Address review buttons draft the right prompt in the composer (#237, @bleleve)
- **Accounts**: "Connect an account" signs a new Claude account in through the CLI's own `claude auth login`, without touching the login your machine already uses. If the browser cannot reach the app, paste the code it shows (#240, @bleleve)
- **Accounts**: saved accounts are now recognised by their Claude profile, so connecting an account you already saved no longer creates a duplicate
- **Automations**: each automation can choose which Claude account it runs as, and can be skipped automatically when that account is above a usage threshold you set
- **Automations**: the Cost tab has a new Automations view showing what each automation costs, how many runs it made, and which accounts it used. Task cards and run history show the account used
- **Git**: a project that is a plain folder holding several repositories now works with them. The Git tab, toolbar actions, Changes panel and dashboard list the repositories one or two folders down and act on the one you pick, remembered per project

### Fixed
- Usage: an account that hit its limit no longer keeps showing the figure from before the limit, and no longer reads 100% after the limit resets (#235, #233, @bleleve)
- macOS: the login password prompt for Claude's Keychain entries no longer comes back after every update and every few minutes (#231, @bleleve)
- macOS: downloaded builds are now signed so they open through Privacy & Security > Open Anyway instead of being reported as damaged (#241, @bleleve)
- macOS: account switches no longer expose credentials to other local users while they are written
- Modals: pressing Escape or Tab in a modal opened from another modal now only affects the top one
- Chat: the context window gauge reads the real size reported by Claude, so models with a 1M window no longer show over 300%
- Chat: Always Allow no longer turns off every later permission prompt for every tool
- Accounts: deleting an account that an automation uses is refused before the confirmation, not after
- Automations: sessions created by automation steps are cleaned up correctly for project paths containing a dot or a space, and the xhigh effort level is honoured by older agent steps

## [1.3.6] - 2026-10-03

### Added
- **Remote SSH Projects**: open a project that lives on another machine over SSH, IntelliJ Gateway style. Add a host with the system's own OpenSSH (ProxyJump, identity file, optional agent forwarding, host key verification handled by OpenSSH itself), then browse its folders and open, create or clone a project there. Terminals, quick actions, Claude Code chat, git, file browsing/editing and diffs all run on the host, with a connection badge that reconnects on its own and keeps tabs alive across the drop (inside tmux if you enable it). Features that only make sense locally are shown disabled, with the reason as a tooltip (#224)
- **Dashboard**: the project page and the overview now open on a weekly briefing: this week's cost, time and commits, your last Claude sessions with a Resume button, and what's waiting (uncommitted files, commits to push or pull, failing CI, open PRs, TODO count), plus a 14-day chart of cost against commits
- **Cost tab**: see API-equivalent Claude spend by account, project, model and day, for this week, last week, 7/30 days, this month or all time; a weekly-limit card splits a shared account's usage between this machine's share and everyone else's
- **Chat**: commands that act on the machine or the account rather than the conversation (/design-login, /login, /logout, /permissions, /plugin...) now open in a Claude terminal tab instead of failing silently in the chat
- **Skills & Agents**: compact cards with a filter that matches name, description and tool names, instead of one long scroll

### Fixed
- Git panel: committing, pulling or pushing no longer throws an error afterward
- Git: files with spaces or accented characters in their name can be staged again
- Projects: a project created or edited by an MCP tool is picked up again instead of being silently ignored, and a projects file that fails to parse can no longer wipe the projects you already have
- A modal no longer closes itself the moment its own button makes it re-render
- Chat: the input placeholder goes back to normal after a turn ends, instead of staying on the last hint
- Global shortcuts now answer on Wayland, and Ctrl+Shift+T opens a terminal
- Time tracking: the week total no longer resets when the week crosses a month boundary
- Cost: a shared account's weekly usage percentage is now split fairly between the machines using it
- Clicking a release notification now opens the full What's New panel instead of a dead link
- Skills and agents with a multi-line description now display correctly
- The accent color is now followed consistently across the interface, instead of reverting to the default orange in places
- Hooks left pointing at a removed Claude Terminal install are now cleaned up automatically
- Accounts: the Claude Design access grant now stays with the account it was issued to
- Parallel tasks: a project with no run yet shows a proper empty state

## [1.3.5] - 2026-09-30

### Added
- **Database**: connect to a Redis server over TLS, as an ACL user, or straight from a connection URL
- **Database**: a Redis server overview sits beside the key tree, the query tab is wider, and commands and keys now autocomplete
- **Database**: every Redis value type can be browsed a page at a time, and a key can be edited, given a new expiry, renamed or deleted in place
- **Accounts**: the limit switch offer shows each account's usage, with accounts that are already spent greyed out (#225)
- **Chat**: Sonnet 5.5 joins the model picker, Sonnet 5 moves down to "More models", and the SDK moves to 0.3.284 (#226)
- **i18n**: Brazilian Portuguese (pt-BR) is now available (#222)
- **Linux**: `npm install` adds a source checkout entry to the application menu (#223, contributed by @policarpojonathan)

### Changed
- Database: the Redis key tree is capped and repaints on its own, keeping large databases responsive

### Fixed
- Chat: a model a served catalog appends after the usual list now files correctly under "More models" instead of the main list (#228)
- Chat: a catalog row is labelled by the model it actually resolves to
- Database: browsing a Redis connection now shows the database it was configured for, instead of always the cache
- Database (MCP tools): the configured Redis database is reported correctly, no longer selecting from the cache
- Terminal, Notifications (Linux): Wayland notifications stay clickable and the glyph atlas repaints correctly, without affecting other platforms
- Terminal (Linux): the glyph atlas repaints when the window regains focus, and Wayland toasts no longer steal focus from the app (#221)
- Sessions: a worktree name with braces in it now displays without the stray characters

## [1.3.4] - 2026-09-23

### Added
- **Chat**: Opus 5.5 is in the model picker, and the picker now updates itself when the CLI learns about a new model instead of keeping the name the previous one gave
- **Chat**: the model and reasoning-effort pickers can be used while a turn is running, like the permission-mode picker beside them. The choice applies to the next turn, and the chip says so until it does
- **Settings**: GPU terminal rendering can be turned off, for graphics drivers that leave ghost characters behind or draw the caret a column away from the text
- **Files**: markdown can be read rendered or as source, a file the session touched adds a diff view, and a reload button re-reads from disk

### Changed
- Opus 5 moves to the "More models" section of the picker, following the CLI, and stays selectable everywhere it was before

### Performance
- Chat: a long conversation left open for days no longer grows the app's memory the way it did. The part of the transcript well above what you are reading is now held as markup rather than as live elements, which measured 33x smaller per message and around 1 GB on a window open for four days

### Fixed
- Chat: an "Enhanced" prompt scrolled far enough back keeps its badge working, so the original prompt stays reachable
- Chat: a filtered table read back later comes back with its search box and its hidden rows agreeing
- Chat: a spinner no longer stays frozen after the conversation scrolls past it and back
- Chat: changing the model twice during one turn now reports the switch the session actually made, and a failed switch returns to the model it is really running
- Chat: a message queued behind a model change is sent after the change reaches Claude, not beside it
- Usage: the titlebar chip recovers on its own after a credential store refuses once, instead of going quiet for the rest of the session, and its tooltip says when it will try again
- Usage: repeated failures now stop the retries rather than reopening the credential store every hour, which on macOS meant a password prompt behind the window
- The `usage_get` and `usage_refresh` tools work at all, report the account they describe, mark figures that are no longer current, and no longer clamp usage past 100% down to 100%
- Files: "Open in editor" reports when the editor did not start, anywhere in the app, and finds a macOS editor whose command-line shortcut was never installed
- Files: "Reference in chat" attaches to a conversation of the project you are browsing, and opens one when there is none
- Files: rendered markdown uses the app's typography instead of the browser's defaults
- Notifications: the toast window is sized to the card it draws, so nothing is clipped

## [1.3.3] - 2026-09-22

### Added
- **Settings**: a terminal font size setting, applied live to every open terminal (#181)
- **Settings**: a search field, so a setting can be found by name instead of by memory
- **Command palette**: Ctrl+P now searches settings, knowledge entries, workspace docs, kanban cards and past sessions, not just projects and commands
- **Project types**: a third-party project type can be added as a folder in `~/.claude-terminal/project-types/`, a manifest and its translations, opt-in twice, with no third-party code ever running
- **Tabs**: the close confirmation can remember your answer, reversible from Settings → Claude → Terminal
- **Database**: the Add Connection picker is themed instead of drawn by the OS, with a colour per driver and keyboard navigation
- **Notifications**: desktop notifications now match the in-app toasts
- **Dashboard**: the first load draws the page greyed out instead of a spinner, so nothing jumps when the data lands
- **Chat**: the composer shows how long the current turn has been running
- **Control Tower**: failed workflow runs, unavailable triggers and sync conflicts now appear as alerts, and a trigger that failed to register is retried (#194)
- **Long operations**: database exports, AI commit messages and PR descriptions, clones and project scaffolding can be cancelled and retried from what you already filled in, without overwriting a destination that already exists (#194)
- **macOS and Linux**: background work a finished Claude command left running is now detected and stopped, with a toast naming what was stopped. Can be turned off in settings (#203)

### Changed
- The app now runs on Electron 43.7 and Node 24.15 (#190)
- Database connection credentials move to the OS keychain instead of sitting in the config file (#188)
- Installing without a C++ toolchain now works: the only thing missing is the SQLite driver, and the supported Node version starts at 22.13

### Performance
- Opening a stored conversation reads it from its end: about three times faster on a large transcript, and tool output is no longer cut short
- The five heaviest panels, the terminal emulator and each project type's code now load the first time they are used, taking roughly 1 MB out of every startup
- Chat: reading back through a long conversation no longer slows the window down, because the transcript now keeps only what is around you mounted on both sides instead of everything above
- Leaving the app in the background no longer freezes it for seconds at a time when a long conversation is open
- Dragging a tab to reorder it is smooth again

### Fixed
- The project overview no longer prints a token embedded in a git remote URL
- Copy buttons work again everywhere in the app
- Minimising to the tray no longer stalls a running orchestration
- A tab told to wait after a message no longer reports finished before the turn has started
- A locked worktree can be removed
- Chat: a diagram that fails to parse no longer leaves its error graphic floating over the window
- Chat: clicking an image in a tool card opens it instead of collapsing the card
- The collapsed sidebar no longer paints its icons over the footer
- A notification's close button stays at its right edge
- Projects: a folder dropped inside itself no longer vanishes, subfolders left out of a parent's list are drawn again, and the list repaints when another window or process changes it
- Terminals: an error from the terminal backend no longer takes the whole app down
- Terminals: every terminal is attributed to its project and opens under the account that project is bound to
- Terminals: the tab of a restarted quick action stays where it was
- Chat: a tab's background tasks survive a restart, a reload and an account switch instead of disappearing (#204, #205, #206)
- Chat: closing a tab while its session is still starting now cancels the startup (#197)
- Chat: a restored conversation no longer jumps back to the bottom when the input takes focus (#196)
- Chat: the assistant no longer writes the em dashes its own instructions forbid
- Files: the copy button, the line-numbers toggle and mermaid diagrams now work in the Files pane instead of being visible but dead (#200, #201)
- "Open in editor" works again, everywhere in the app, and says so when it cannot: it was reporting success before the editor had even failed to start. On macOS an editor whose command line shim was never installed is opened as an application instead (#209)
- Files: "Reference in chat" no longer needs a chat tab to already be open, markdown is styled like it is in chat, a markdown file can be read rendered or as source, and the view you picked is remembered (#209)
- Chat: the model and effort pickers can be used while a turn is running. The pick is held until the turn ends rather than refused, so it cannot land halfway through an answer
- Dashboard: picking projects no longer waits for data to finish loading (#185)
- The sidebar entries are left-aligned again (#199)
- The MCP registry is reachable again on networks with a system-trusted certificate (#195, #196)
- Accounts: the signed-in account no longer signs itself out, repeated reads of the same credential are merged, and automatic retries stop for a refused or unavailable credential until you refresh
- Sync: resource files, both agent formats and deletions are now carried across, ZIP filenames are preserved and versions compared properly (#191, #192)
- Cloud: an import is staged before it lands, an existing destination is preserved, and a failed upload is kept so it can be retried (#187, #188)
- Notifications: no more notification for a permission the current mode has already answered
- Usage: the units in the reset countdown are translated
- Sessions: the sessions window shows its dates in your language
- Data: an unreadable time tracking file, artifact index, plugin manifest, marketplace list or `~/.claude.json` is now left untouched instead of being replaced by an empty one
- Updates: an update installs silently, so a cancelled installer can no longer leave you with no app at all
- Workflows: run again after the runtime update, and a regex you wrote is evaluated somewhere it can be stopped (#189, #190)
- The file bridge available to the interface is denied access to credentials and startup files, its filesystem access now goes through the main process, and the quick picker and notification windows run sandboxed (#191, #192, #193, #194)
- Git commands refuse quoted arguments in their string form, and web project route detection runs without a shell
- The plaintext secret backups older versions left behind are replaced with verified encrypted copies (#194)
- The installer no longer ships the renderer sourcemaps

## [1.3.2] - 2026-09-09

### Added
- **Updates**: a "What's new" panel appears after restarting into a new version, leading with anything that moved and following with the full release notes
- **Dashboard**: a project timeline merging every record the app already keeps, so "what happened to this project" has one screen instead of six

### Fixed
- Remote control (claude.ai / mobile): fully translated PWA, ships with a content-security-policy, accessible icon buttons, a replayed transcript that survives more than one turn, correct conversation scoping for the composer and spinner, faster updates, and no more dropped or mixed-up phone connections
- Accounts: "refresh usage" now re-reads every account's credential store, and a usage-limit switch keeps the conversation going
- Projects: stop losing `projects.json` data written by other processes
- Usage: the usage bar no longer freezes on a pending Keychain prompt
- Sessions: a session that enters a worktree stays attached to its project
- Shortcuts: the default push-to-talk shortcut no longer freezes the keyboard on Linux
- Chat: Enter and Tab now select an @mention instead of throwing an error
- Sidebar: the expanded rail no longer overflows the window
- Links opened from chat or the dashboard now open in the browser again

## [1.3.1] - 2026-09-09

### Added
- **Claude Remote Control**: put a chat session on claude.ai and the Claude mobile app, decided per conversation rather than globally (#140)
- **Claude in Chrome**: let chat sessions drive the browser through the Claude extension, adding the `claude-in-chrome` MCP server and its 22 browser tools (#137)
- **Chat**: model, effort and permission mode are now per conversation and legible at a glance, with "Use for new conversations" as the only way to change the default (#156)
- **Chat**: accept text files and PDFs as attachments, not just images (#163)
- **Accounts**: per-account usage shown in Settings (#138)
- **Files**: the project tree can sit beside the chat again
- **Tabs**: confirm before a tab's x closes a session or a project (#139)

### Fixed
- Account switching: keep the typed message, resume with the CLI session id, resend the opening turn when there is nothing to resume, and offer the switch when a spend cap is reported in-band (#142, #150, #154, #162)
- Chat: replay a resumed conversation the way it was shown (#165)
- Chat: read the context gauge and the window frames without extra API calls (#146)
- Chat: timed-out permission prompts no longer surface as harness errors (#148)
- Chat: the model label no longer reads "Default" while a turn starts (#144)
- Chat: artifact action buttons restored (#158)
- Usage: stop re-reading the credential store on every poll; the topbar refresh gesture re-reads credentials too (#135, #160)
- Artifacts: hide the screen while it cannot be populated (#136)
- Tasks: background tasks no longer all read "0m" in the drawer (#133)
- Tabs: drop login errors that had been saved as session names (#132)
- Project: scan block and HTML comments for TODOs (#155)
- Navigation: drop the project bar's empty row in column mode
- Tests: retry the move-session teardown so Windows cannot fail the run (#152)

## [1.3.0] - 2026-09-05

### Added
- **Voice**: microphone capture with Groq transcription, a hands-free session profile, verbatim dictation and focused-tab routing. The API key lives in the OS credential store and never reaches the renderer
- **Accounts**: multiple Claude accounts with per-project binding (#121)
- **Artifacts**: artifact library and a per-conversation Documents tab (#115)
- **Files**: a Files screen with per-session diffs rendered like GitHub (#107)
- **Tasks**: a background tasks drawer, scoped to the session (#120)
- **Navigation**: choose between a project tab bar and the projects sidebar, chosen once in the setup wizard (#86, #101, #112, #122)
- **Chat**: model picker built from the CLI catalog instead of a hard-coded list (#117)
- **Chat**: Ctrl+F search in the conversation transcript, translated into every locale
- **Sessions**: move a session to another project (#85); real session titles, searchable ids (#84)
- **Tabs**: lockable custom names, pinned tabs, fixed session ordering (#106)
- **Sidebar**: navigation grouped by scope so it fits again (#96)
- **Settings**: the chat turn limit is now exposed
- **MCP**: cross-project session search and recap, `ui_navigate` and `ui_state`, and project names resolved the way they are spoken

### Fixed
- Accounts: read Claude credentials from the macOS Keychain; stop switching from rolling back MCP tokens or overwriting the outgoing snapshot (#79)
- Chat: chat sessions are no longer capped at 100 turns (#80); the applied cap is reported, and unattended hands-free sessions stay bounded
- Chat: stop reporting "success" after an in-band API error (#103)
- Chat: the CLI login error no longer becomes a tab name (#129)
- Chat: mention picker items selectable with the keyboard
- Chat: background tasks settle from the live set, not just the bookends (#114, #119)
- Sessions: long sessions no longer freeze the app (#82)
- Events: hook events routed by session id, not by project (#111)
- Settings: concurrent writers can no longer wipe settings.json
- Terminal: keep the session when switching between chat and terminal (#89)
- Usage: limit bars built from the API rather than a hardcoded Sonnet (#97)
- Accessibility: replayed chat history dimmed by colour instead of opacity, higher tool-detail contrast (#88)
- Release: one macOS arch no longer cancels the other; mac sha512 computed from the authenticated asset download (#123, #124)

### Performance
- Bound the mounted transcript and pause idle animations while the window is unfocused (#105)

## [1.2.1] - [1.2.18]

Eighteen incremental releases between 1.2.0 and 1.3.0, not individually written up
here. See the tag-to-tag comparison on GitHub for the full list:
<https://github.com/Sterll/claude-terminal/compare/v1.2.0...v1.2.18>

## [1.2.0] - 2026-03-15

### Added
- **Database**: query history, saved queries, and SQL autocompletion
- **Database**: export results, row counts, row selection, column resize and FK visualization
- **Database**: cell viewer modal, sidebar resize, connection string display, explain plan and multi-tab queries
- **Database**: Redis support via MCP tools
- **Database**: MariaDB support
- **Git**: 13 new operations — rebase, tags, blame, fetch, rename branch, remote delete, file history, commit file diffs, issues, PR merge
- **Git**: smart commit multi-group workflow (split changes by area with per-group messages)
- **Git**: conflict resolution (ours/theirs), branch search filter, diff viewer with line numbers, button loading states
- **Sessions**: delete sessions from UI, filter by git branch, export as Markdown/JSON
- **Sessions**: CLAUDE.md review prompt after significant sessions
- **Chat**: initializing state indicator, interruption marker, permission timeout UX
- **Chat**: project-contextual followup suggestions
- **Chat**: async skill/agent generation with real-time progress display
- **Chat**: 20+ improvements from audit (2 batches)
- **File Explorer**: copy, duplicate, content search, sorting and configurable ignore patterns
- **Dashboard**: yearly contribution graph (GitHub-style)
- **Time Tracking**: daily goal, period comparison and data export
- **Time Tracking**: stat tooltips (streak, avg, sessions, top project)
- **Kanban**: priority levels and due dates
- **Quick Actions**: variable substitution and custom environment variables
- **Projects**: archive, tags, and per-project chat settings
- **Projects**: search/filter in project list
- **Projects**: close terminals on project delete, sync rename to tabs
- **Remote**: push notifications for mobile PWA (done, error, permission)
- **Remote**: persistent PIN, connected clients management (kick)
- **Settings**: import/export settings as JSON
- **Settings**: custom editor support
- **Settings**: performance tab with disable animations toggle
- **Settings**: validation, save feedback, setup wizard rerun
- **Plugins**: uninstall plugins from UI
- **Updater**: changelog fetch and native OS notification
- **UI/UX**: improved quick picker (performance, clickable prefixes, i18n)
- **UI/UX**: improved modals, toasts, and file explorer accessibility
- **UI/UX**: sidebar scroll preservation, active tab persistence, tooltips
- **Tests**: +93 tests from audit, IPC/security/integration tests, service tests, state/i18n coherence tests, utils tests

### Changed
- Drag-drop improved with handles and invalid drop feedback
- TODO suggestions moved from placeholder to followup chips
- Project item borders and drag-active outlines removed for cleaner look

### Performance
- Throttle dragover and disable transitions during drag
- Reduce-motion media query support

### Fixed
- Chat race conditions in naming/suggestion flows and cleanup leaks
- Memory leaks in dashboard, state, and marketplace listeners
- RemoteServer and RemotePanel (4 bugs)
- File Explorer drag listener accumulation and move conflict
- Terminal (5 bugs across terminal-related files)
- IPC error handling and git utils hardening
- State mutation prevention, locked backup, and data loss bugs
- CSS vendor fix for xterm and litegraph runtime refs
- Services cleanup and error resilience on shutdown

## [1.1.1] - 2026-03-11

### Added
- **Database**: toggle for allowing destructive queries (DROP, DELETE, TRUNCATE) with safety confirmation
- **Control Tower**: collapsible agent cards for a cleaner multi-session overview

### Changed
- Spanish language badge added to README and CI workflow

### Fixed
- Database MCP module resolution in packaged app

## [1.0.2] - 2026-03-03

### Added
- **Cloud Upload Progress**: real-time progress bar with percentage tracking in cloud panel and toast notifications

### Changed
- Cloud upload optimized with store mode, real progress tracking, and dynamic timeout
- Workflow node descriptions and database config field labels now fully translated

### Fixed
- Cloud server file size limit increased from 100MB to 5GB
- Cloud upload Content-Length header set correctly for multipart uploads
- Workflow keyboard shortcuts no longer fire when canvas is hidden
- Workflow field renderers now access required global variables
- Project-type tabs excluded from session restore to prevent orphan tabs
- Copy-paste now works in project-type read-only consoles (FiveM, Minecraft, etc.)
- Window state save no longer fails when antivirus locks the settings file on Windows

## [1.0.0] - 2026-03-02

### Added
- **Workflow Engine**: full visual automation system with custom canvas engine, Unreal Blueprint-style typed data pins, 15+ node types (shell, git, HTTP, Claude, condition, loop, transform, switch, subworkflow, database, file, project, time, variable, trigger), AI assistant for real-time graph editing, undo/redo, copy/paste, snap-to-grid, minimap, comments, and run history with live loop progress
- **Workflow Node Registry**: modular `.node.js` architecture with generic field renderer, custom field renderers, trigger registries, and IPC-exposed node definitions
- **Workflow Community Hub**: publish and browse community workflows with author identity
- **Cloud Sync**: self-hosted Docker relay server with project upload, auto-sync via file watcher, incremental sync with conflict resolution, diff modal for local vs cloud comparison, headless Claude sessions, user profiles, and automated install script with reverse proxy and SSL setup
- **Database Panel**: multi-driver support (SQLite, MySQL, PostgreSQL, MongoDB) with split-pane data browser, inline editing, SQL query editor with syntax highlighting and templates, insert/delete rows, search filter, and connection pooling
- **MCP Server**: unified `claude-terminal` MCP server exposing workflow tools (create, edit, trigger, diagnose, variables, run logs), database tools (query, export, schema, stats), project and time tracking tools, quick action triggers, and FiveM/WebApp project tools
- **Telemetry**: anonymous opt-in telemetry with consent UI, geolocation disclosure, feature usage pings, admin dashboard with charts, and privacy-first batching
- **WebApp Live Preview**: webview replacing iframe, visual feedback with multi-pin annotations, responsive breakpoint checker, auto-detect visual problems scanner, ruler spacing measurement tool, and accessibility audit with axe-core
- **Remote Control**: redesigned mobile PWA with modern dark theme, cloud relay integration, chat event buffering for late-joining clients, tabbed local/cloud layout, and help guide
- **Session Restore**: save and restore full workspace sessions across restarts
- **Terminal Session Persistence**: persist terminal sessions with Claude session resume support
- **Markdown Viewer**: integrated viewer for `.md` files in the terminal panel
- **Dashboard Insights**: project insights section with commit heatmap and health badges
- **File Explorer Watcher**: automatic file tree updates on filesystem changes
- **Tab Context Menus**: right-click context menu on all tab types (terminal, chat, etc.)
- **Terminal Shortcuts Settings**: configurable terminal shortcuts with Ctrl+Tab tab switching
- **Window State Persistence**: remember window position, size, and maximized state across restarts
- **Dotfile Visibility**: settings toggle to show/hide dotfiles in file explorer
- **Tab Renaming**: opt-in terminal tab renaming on slash commands
- **Chat Question Preview**: markdown preview for question options in chat
- **Snapcraft & Flatpak**: Linux packaging for Snap Store and Flathub
- **i18n Project Types**: full internationalization support for all project-type panels

### Changed
- Workflow editor completely rebuilt: replaced LiteGraph with custom canvas engine, Blueprint-style visual redesign, shared schema as single source of truth, BFS execution order
- Remote panel redesigned with tabbed local/cloud layout and dedicated Cloud sidebar tab
- Database connection cards redesigned with polished action buttons
- Workflow step picker redesigned with pipeline layout and card grid
- Mobile PWA redesigned with modern dark theme and syntax highlighting for tool outputs
- Git changes panel now includes inline diff viewer and stash management
- Worktrees open as tabs in the same project instead of creating new projects
- Pane divider improved with better constraints and bug fixes
- Cross-platform shell detection improved with graceful SIGTERM before SIGKILL
- Project save uses exponential backoff retry on failure

### Fixed
- **Security**: CSP headers on all windows, SQL/NoSQL injection prevention, shell injection protection, XSS sanitization, path traversal validation on Windows, ReDoS protection in workflow regex, git clone URL scheme validation, increased PIN entropy from 4 to 6 digits, atomic writes for config files, WebSocket session token revocation on disconnect
- **Performance**: event delegation for project list drag-and-drop and workflow cards, LRU cache limits for dashboard, async PATH resolution, throttled workflow render loop (30fps), chat streaming optimization with memory cleanup, connection pool limits with idle eviction
- **Stability**: MCP auto-restart on unexpected process crash, PTY cleanup on exit, terminal event listener disposal to prevent memory leaks, AbortSignal memory leak fix in parallel workflow loops, chat post-close rejection handling, notification bell state persistence across restarts
- Shift+Enter race condition in terminal and chat input eliminated
- Windows taskbar pin preserved across updates
- Ctrl+Shift+V paste fixed via Electron clipboard IPC fallback

## [0.7.4] - 2026-02-13

### Added
- **Python project type**: auto-detect Python version, virtual environment, dependencies, and entry point
- **API project type**: integrated PTY console, route tester with variables, framework detection (Express, FastAPI, Django, Flask, etc.)
- **Per-project settings**: dedicated modal for project-specific configuration
- **Git commit graph**: visual branch/author filters and commit graph in history panel
- **AI commit messages via GitHub Models API**: replaces Claude CLI approach, with toggle in settings
- **Custom notifications**: BrowserWindow-based notifications replacing native OS notifications
- **Session resume redesign**: improved conversation resume panel with optimizations

### Changed
- Git changes panel redesigned with tracked/untracked collapsible sections
- New project wizard completely redesigned: card grid, progress bar, dynamic type colors
- API routes panel redesigned with improved tester UI
- Terminal PTY output batching improved for large buffers
- Session search optimized with materialization and O(1) lookup

### Fixed
- Python detection now triggers on sidebar and dashboard render
- Quick actions dropdown properly closes other dropdowns before opening
- Git commit message generation properly awaits async call
- Settings saved synchronously before language reload

## [0.7.3] - 2026-02-12

### Added
- **Adaptive terminal state detection**: content-verified ready with `detectCompletionSignal()` and `parseClaudeTitle()`
- **Tool/task detection from OSC title**: auto-names tabs, detects 13 Claude tools
- **Substatus indicator**: yellow pulse for tool calls vs thinking
- **ARIA accessibility**: roles, landmarks, focus-visible styles across the app
- **Reduce motion setting**: disable all animations (OS preference or manual)
- **Background CPU savings**: pause animations when window is hidden
- **Crash logging**: global error handlers with auto-restart and `~/.claude-terminal/crash.log`

### Changed
- Adaptive debounce: 1.5s after thinking, 4s after tool call (was fixed 8s)
- Event delegation for project lists, git branches, tooltips (fewer DOM listeners)
- Adaptive PTY data batching: 4ms idle / 16ms flooding (was fixed 16ms)
- Git queries split into fast-local and heavier batches for faster dashboard
- `getBranches()` skips network fetch by default (faster load)
- Keyboard shortcuts: replaced next/prev terminal with new project, new terminal, toggle file explorer
- Reduced console noise: verbose logs moved to `console.debug`

### Fixed
- Defensive error handling for all process spawns (PTY, MCP, Claude CLI)
- Atomic project save with backup/restore on failure
- GitHub OAuth poll timeout guard (10min max)
- Git exec timeout with explicit process kill
- Editor open error handling

## [0.7.2] - 2026-02-12

### Added
- **Plugin Management**: browse, install plugins from configured marketplaces via Claude CLI
- **Community Marketplaces**: add third-party plugin marketplaces by GitHub URL
- Plugin category filtering and search
- Plugin README viewer in detail modal

### Changed
- Silence verbose debug logs in usage and GitHub services
- Improved single instance lock messaging

### Fixed
- Plugin install command syntax and scope auto-confirmation
- Banner updated with correct app icon

## [0.7.1] - 2026-02-11

### Changed
- Switch license from MIT to GPL-3.0
- Add brand banner to README
- Remove local settings from version control
- Polish global styles and remove dead CSS

### Fixed
- Unify git tab toasts with global toast component

## [0.7.0] - 2026-01-XX

### Added
- **MCP Registry**: browse and search MCP servers from the interface
- **File Explorer**: multi-select, search, git status indicators, inline rename
- **Skill Marketplace**: search, install and cache skills from the community
- Custom NSIS installer images

### Fixed
- Adaptive debounce to prevent false terminal ready status
- Weekly usage percentage parsing order
- Context menu positioning and hide/show race condition
- Updater stale pending cache on version match

## [0.6.0] - 2025-12-XX

### Added
- **Git Tab**: commit history, stash management and PR management
- **Setup Wizard**: first-launch configuration experience
- **Branded Installer**: custom NSIS wizard with branding
- Modular project type registry with FiveM and WebApp plugins
- Session scanning from .jsonl files
- Collapsible projects panel toggle
- Sidebar reorganization with section labels and compact layout

### Changed
- Spawn Claude directly via cmd.exe on Windows
- Improve session titles and memory markdown parser

### Fixed
- Time tracking: calculate today time from sessions with periodic checkpoints
- Terminal: debounced ready detection with broader spinner regex
- Git: use rebase strategy for pull
- GitHub: add timeout to HTTPS requests to prevent hangs
- Context menu: open at cursor position
- Projects: switch in visual sidebar order with Ctrl+arrows

## [0.5.0] - 2025-11-XX

### Added
- **Multi-project Dashboard**: overview with disk cache and type detection
- **GitHub Actions**: status display in dashboard with live CI bar
- **Pull Requests**: section in dashboard
- Quick actions redesign as dropdown with terminal reuse and custom presets
- Settings moved from modal to inline tab
- Unit tests with Jest setup

### Fixed
- Code stats: use git ls-files for accurate counting
- Git: per-project pull/push button state
- Usage: weekly percentage parsing

## [0.4.0] - 2025-10-XX

### Added
- Resizable projects panel
- Compact mode with hover tooltip
- File explorer media preview (images, video, audio)
- Dev instance alongside production

### Fixed
- Replace node require calls with preload API
- Handle non-array details in git toast

## [0.3.0] - 2025-09-XX

### Added
- Dashboard with per-project statistics
- MCP server management
- System tray integration
- Desktop notifications
- Global quick project picker (Ctrl+Shift+P)
- Time tracking with idle detection

## [0.2.0] - 2025-08-XX

### Added
- Multi-terminal management with tabs
- Git integration (branches, pull, push, merge)
- Project folders with drag-and-drop
- Keyboard shortcuts (customizable)
- i18n support (English, French)

## [0.1.0] - 2025-07-XX

### Added
- Initial release
- Electron app with integrated terminal
- Project management
- xterm.js with WebGL rendering
- Basic git operations
