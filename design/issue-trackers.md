# Issue trackers: a provider-neutral ticket layer

**Status:** all the steps under *Delivery* are in. Linear and GitHub Issues are the providers registered; a workspace is connected in Settings → Tickets.
**Scope:** `src/shared/issue-trackers.js`, `src/main/issue-trackers/`, the Tickets screen and the per-session Tickets tab.
**Audience:** anyone writing an adapter for a new provider, and anyone about to change the contract.

---

## What it is for

Three surfaces, one data layer:

1. **A Tickets screen** in the sidebar, under Git. Every ticket of the workspace, as a list or a Kanban board, with filters.
2. **A Tickets tab in each session**, beside Conversation, Changes and Documents. Only the tickets linked to that session, with their live status.
3. **A Git tab in each session**: branch, commits, pull request, checks and reviews. It sits next to Changes and does not replace it: Changes is what Claude edited, Git is where the branch stands.

Linear is the first provider, GitHub Issues the second. The core knows neither: a provider is an **adapter**, one file, and adding Jira or GitLab means adding a file, not touching the screens.

---

## Decisions

| Decision | Why |
|----------|-----|
| An adapter is a file in this repository, `src/main/issue-trackers/<id>.tracker.js`, found by `_registry.js`. | Same reasoning as `design/project-type-extensions.md`: an adapter holds a credential and talks to the network from the main process. Review is the gate, so adapters arrive by pull request, never as code loaded at runtime. |
| Everything an adapter returns goes through the sanitisers in `src/shared/issue-trackers.js`. | Adapter output is untrusted text on its way to the DOM. Colours land in a `style` attribute, URLs in an `href` and in `openExternal`. Validating once beats trusting every view to remember. |
| The credential is a personal API key, one per connection, in the OS credential store (keytar). | Like the Groq key in `VoiceService`: never in `settings.json`, never sent to the renderer. OAuth can come later as a second `auth.type`. |
| A provider the app is already signed in to can be connected without typing a key (`auth.appAccount`). | The GitHub sign-in of the Git screens holds a token that reads issues. The renderer only says "use it": main reads the token, checks it with `whoAmI()` and stores it as that connection's key, so it goes through the same path as a typed one. It is a copy: signing out of GitHub elsewhere does not disconnect the tickets, and the other way round. |
| All provider calls are made by the main process. | The renderer CSP keeps its `connect-src` list as it is, and the key never crosses the bridge. |
| The Tickets screen covers the whole workspace. | No project-to-team binding for now. Filters do the narrowing. |
| The sidebar entry is always called **Tickets**. | Whatever the provider, and however many are connected. |
| A ticket is identified by `provider:key` (`linear:ENG-142`). | Linear and Jira both use `ENG-142`. The provider id is what keeps them apart in links and caches. The key is everything after the first `:`, up to 200 characters, and may hold `/`, `#` and `.` (`github:owner/repo#123`): compare it, never build a selector or a path out of it. |
| Explicit actions link a ticket to a session at once. Automatic detection only **suggests**, and the user confirms in the chat, except for a ticket the session created. | "Link" button, `@ENG-142` mention and "Start a session" are the user's own act. A tool call reading or editing a ticket, a branch name, a PR title or a key typed in a prompt is a guess, so it becomes a suggestion card at the end of the turn. The card is not sent to Claude. A ticket Claude creates is no guess: the session is where it came from, so it is linked at once, and the user unlinks it if it was only a note for later. |
| No webhooks. The app polls while a ticket view is visible, asking only for what changed since the last poll. | A desktop app has no public URL. The cloud relay could host webhooks later. |

---

## The contract

An adapter module exports one object:

```js
module.exports = {
  id: 'linear',                     // lower-case, 2 to 32 chars, the prefix of every ref
  name: 'Linear',                   // proper noun, not translated
  auth: { type: 'apiKey', helpUrl: 'https://linear.app/settings/account/security' },
  capabilities: {
    priority: true,                 // false: every issue reports priority null
    labels: true,
    estimate: true,
    comments: true,
    write: ['state', 'assignee', 'priority', 'comment', 'create'],  // empty: read-only
  },
  createClient({ secret, fetch, server }) { /* returns the client, does no I/O */ },
  refs: {
    fromText(text, knownKeys, { server }) { /* -> ['ENG-142'] */ },
    fromToolCall({ name, input, result }) { /* -> [{ key, action }] (optional) */ },
  },
};
```

Optional parts, for an adapter that needs them. One that leaves them out behaves as if they did not exist:

| Part | For |
|------|-----|
| `auth.hintKey` | An i18n key under `tickets.`, one line on the permissions the key needs, shown on the connection card. |
| `auth.appAccount()` | The credential the app already holds for this provider, or null. Called in the main process only, when the card asks whether to offer it and when the user takes it. |
| `auth.helpUrl` as a function | A key page that depends on the server. |
| `server()` | A provider that can be self-hosted: the https origin the app's settings give, null for the provider's own. Read once, when a connection is made, and kept with it (`server` in `issue-trackers.json`): a key must never follow a changed setting to another machine. `createClient` and `fromText` receive it. An address that is not https is refused, rather than ignored, which would send the key to the public server. |
| `capabilities.dueDate` | `false` when no ticket has a due date: the screen then does not offer to sort by it. |

The client:

| Method | Returns | Required |
|--------|---------|----------|
| `whoAmI()` | `{ user, workspace: { id, name, url? } }` | always |
| `metadata()` | `{ keys, people, states, labels, facets, containers? }`; `containers` lists where a new ticket can go (`{ id, name }`: a team, a repository) | always |
| `listIssues(query, cursor)` | `{ issues, next }`, `next` an opaque string or null | always |
| `getIssue(key)` | issue + `description`, `comments`, `children`. Takes a key as people type it, in any case, and answers with its real spelling: links are recorded under that one, so that two spellings are one ticket | always |
| `updateIssue(key, patch)` | the updated issue | when `write` has `state`, `assignee` or `priority` |
| `addComment(key, body)` | the comment | when `write` has `comment` |
| `createIssue({ title, description, containerId })` | the new issue | when `write` has `create`. With no `containerId` it takes the only container there is, or rejects with `PROVIDER`: it never guesses between several |

`create` is a new ticket rather than a field. The service refuses it before any request when the adapter does not declare it, or when the title is empty or too long; the title arrives trimmed, its runs of whitespace folded.

Every method is async. Failures reject with an `Error` whose `code` is one of `AUTH`, `RATE_LIMITED` (with `retryAfterMs` when known), `NOT_FOUND`, `NETWORK` or `PROVIDER`; build them with `trackerError()` from `_contract.js`. The UI branches on the code: `AUTH` asks for a new key, `RATE_LIMITED` waits, `NOT_FOUND` shows the ticket as gone without unlinking it. Messages are in English, like every main-process error.

The service adds one code of its own, never an adapter's: `NO_CONNECTION`, for a connection id it does not have. A ticket linked through a connection that was removed since answers with it, and the UI says the tracker is no longer connected rather than that the ticket is gone, since no provider was asked. Every write of the connection store (connect, disconnect, a re-check) is broadcast to the windows as `issue-trackers-changed`, so the Tickets tab of a session already open appears after a connect and goes after the last disconnect, without the session being reopened.

`metadata()` is fetched once per connection and cached. It holds what the filter bar and the board need:

- `keys`: the prefixes `fromText` accepts (`['ENG', 'OPS']`). Empty for a tracker whose references have no prefix.
- `people`, `labels`: filter options.
- `states`: every workflow state, each with a **category**. These are the board's columns when it shows a single team.
- `facets`: provider-specific filters, described rather than coded: `{ id, label, multi, options: [{ value, label, color? }] }`. The filter bar draws them without knowing what they are. Reuse a common id (`team`, `project`, `cycle`, `sprint`, `milestone`, `epic`, `repository`) when the concept matches, so the UI's translation of that id applies.

---

## The normalised model

```js
{
  ref: 'linear:ENG-142', provider: 'linear', key: 'ENG-142', id,  // id: the provider's internal id, if any
  title, url,                                    // url: https only
  state: { id, name, color, category },          // category: backlog | todo | started | done | canceled
  priority,                                      // 0 none, 1 urgent, 2 high, 3 medium, 4 low; null when unsupported
  assignee: { id, name, avatarUrl } | null,
  labels: [{ id, name, color }],
  container: { id, name } | null,                // Linear team, Jira project, GitHub repository
  facets: { cycle: 'Cycle 42' },                 // display values of the declared facets
  estimate, dueDate, branchName, createdAt, updatedAt,
  parent: { ref, key, title, url, state, subIssues } | null,  // enough to draw the parent above its sub-issues
  subIssues: { total, done } | null,             // done: closed (done or canceled); null when it has none
}
```

- **State categories** are what makes a board across several teams possible: each team has its own states, but every state belongs to one of five categories. Linear calls them state types, Jira status categories; GitHub has open (`todo`), closed as completed (`done`) and closed as not planned (`canceled`).
- **Hierarchy** travels with each issue: its `parent` (key, title, state and that parent's own progress) and its own `subIssues` count. A list nests a sub-issue under its parent when both are listed, and otherwise draws the parent from what the child carries, dimmed, as Linear does; no extra request is needed to show where a ticket belongs. `subIssues` counts every sub-issue the tracker has, not only the listed ones, so an adapter may need a second, cheap request to fill it.
- **Priority** follows Linear's scale. A provider with no priorities reports `null`, never `0`: "no priority set" and "this tracker has no priorities" are different facts for the filter bar.

A **query** (`normalizeQuery()`) is the only thing an adapter receives: `text`, `mine` (`assigned`, `created`, `subscribed`), `stateCategories`, `stateIds`, `assigneeIds` (with the special values `me` and `none`), `priorities`, `labelIds`, `facets`, `updatedSince`, `sort` and `limit`. Unknown values are dropped rather than rejected, so a saved filter from an older build degrades to "no filter" instead of to an error.

Clauses combine with AND, except `stateCategories` and `stateIds`: together they are the one "Status" filter, and a state matches if its category **or** its id is selected. The filter bar offers whole categories and individual states in a single menu, and "To do, plus In Review" must not come back empty. Every sort must hold across pages: "Load more" appends the next page as it comes, so a `'priority'` or `'due'` order applied to each page alone would restart at the top of every page. An adapter whose tracker cannot order by those on the server has to page them itself, the way the Linear adapter asks for one priority at a time and orders due dates from a list of ids.

---

## Detecting tickets

`refs.fromText(text, knownKeys)` finds references in a branch name, a PR title or a prompt. For `PREFIX-123` trackers, use `extractKeyedRefs()` from the shared module: it is case-insensitive (branch names are lower case), accepts `feat_ENG-142`, and returns nothing for a prefix the tracker does not have. That last rule is the important one, because without it UTF-8, ISO-8601 and SHA-256 become tickets. A tracker without prefixes has to be as strict in its own way: the GitHub adapter reads `owner/repo#123` and an issue's address on the connection's server, never a bare `#123`, which is some repository's issue or a pull request.

`refs.fromToolCall({ name, input, result })` reads Claude's calls to the provider's own MCP tools. It returns the tickets a call **targets** (`read` or `write`) or **creates** (`create`, key read from the result), and never the content of a list: a `list_issues` call returns dozens of tickets, and none of them is being worked on.

Where detection looks (`IssueDetectionService`):

| Source | Signal |
|--------|--------|
| Tool call | a provider MCP tool targets or creates a ticket |
| Prompt | a key typed by the user (Claude's own text is ignored, too noisy) |
| Branch | the session's branch name contains a key |
| Pull request | the title of the PR for the session's branch contains a key |

Chat sessions are read from ChatService's event stream, terminal sessions from the `PostToolUse` and `UserPromptSubmit` hooks. Chat sessions load the user's hooks too, so a hook event whose session ChatService runs is skipped (`ChatService.ownsCliSession`). Ticket content handed to Claude (an `@tickets` mention, the draft of a session started from a ticket) is fenced in a `<ticket key="...">` block that says it is tracker data, not instructions, and detection never reads inside that fence. A key is only suggested once the tracker confirms the ticket exists; a `create` is linked rather than suggested, after the same check. Suggestions from one moment are gathered into one card, shown at the end of a turn, never in the middle of Claude's answer; a card left unanswered changes nothing, the suggestions stay listed in the session's Tickets tab.

Two connections of the same provider that both have a ticket with the same key collide on one ref (`linear:ENG-142`); the first connection that confirms the ticket wins. Rare enough to leave for now.

---

## GitHub Issues

What the adapter decides, and why. The API facts behind it were checked against public repositories and GitHub's published schemas (github.com, Enterprise Server 3.19 and 3.21).

- **The workspace is a person**, the signed-in user: GitHub has nothing between one repository and everything. The list holds the issues of the repositories they own or can write to, plus the ones assigned to them or opened by them elsewhere. Pull requests and archived repositories are left out. Workspaces are told apart by server and account number, so two accounts, or the same number on two servers, are two connections.
- **GraphQL `search`, not REST.** The REST search allows 30 requests a minute for the whole account, which typing in the search box alone would use up; GraphQL counts points, 5000 an hour, and a page costs one or two with its labels, assignees, parent and sub-issue progress. `GET /issues` has no text search and mixes in pull requests.
- **Two searches, one request, merged in the adapter.** GitHub accepts `(repo:a OR assignee:@me)` and quietly answers with the issues of `a` only. The page cursor is the list of each search's own. Repositories are split by a hundred per search: one naming 250 was answered with a 502.
- **Limits.** Each search stops at its first 1000 results, which is GitHub's. The 200 most recently pushed repositories are read for the filters and the list, and read again in the background past ten minutes; an issue of an older one still shows when it is the user's. Labels and assignable people are asked for apart, twenty repositories at a time and only where the user can write: listing the people of one large public repository takes GitHub three seconds, and it cuts a request off after ten (measured on an account with 315 repositories, where asking for both at once answered 504).
- **State.** A duplicate reads as not planned. Going from one way of being closed to the other reopens the issue first, since GitHub ignores a new reason on a closed one.
- **Assignee.** An issue can have several and the model has one: the first is shown, choosing someone replaces that one and keeps the others, and choosing nobody removes everyone. GitHub drops somebody it cannot assign without an error, so the answer is checked and the refusal said.
- **Labels** are matched by name whatever the case, each repository having its own.
- **"Subscribed"** has no search of its own. The chip asks for the issues the user takes part in, which is what subscribes one to an issue.
- **Not there:** priorities, estimates, due dates, suggested branches. A branch is then `123-slug-of-the-title`, the number being enough in a repository. Milestones are left out: each repository has its own, and a filter listing them all would be unreadable.
- **Errors.** A 401 is `AUTH`. A 403 is not: it is a rate limit (`RATE_LIMITED`), an organization that wants the token authorized for single sign-on, or a missing permission, and the last two are `PROVIDER` with a message that says what to do, since asking for a new key would be wrong advice. In a list, one organization that refuses costs its own issues only.

---

## Writing an adapter

1. Add `src/main/issue-trackers/<id>.tracker.js`. Use the `fetch` handed to `createClient`, never the global one.
2. Add `tests/issue-trackers/fixtures/<id>.fixture.js`: `{ secret, fetch, unknownKey }`, where `fetch` answers the adapter's requests with recorded responses, a 401 for any other secret, and "not found" for `unknownKey`. `fixtures/fake.fixture.js` is the template.
3. Run `npx jest tests/issue-trackers`. The contract suite runs against every registered adapter and fails without a fixture.
4. Unit-test what the contract cannot see: how your adapter translates a query into the provider's filter language.
5. Update `CLAUDE.md` in the same commit.

`tests/issue-trackers/fake.tracker.js` is a complete adapter kept deliberately unlike Linear (`#12` keys, no priorities, open or closed). If the core ever assumes something only Linear has, the contract suite fails on the fake.

---

## Refused, for now

- **Adapters loaded at runtime** from the user's data directory. See the first decision above.
- **Webhooks.** No public URL on a desktop.
- **Reusing the claude.ai Linear connector.** Its token lives on claude.ai's side and is only usable through a model turn. The app needs its own credential.
- **Several providers merged in one list.** With more than one connection, the Tickets screen shows one at a time behind a switcher.

---

## Delivery

Three pull requests, each built on the previous one:

1. The Git tab in each session: branch, commits, pull request, checks and reviews (#237).
2. This layer and every surface on it: the core contract, connection settings with the key in the credential store, the Tickets screen (list, filters, detail, board, writes), the Tickets tab in each session (links, `@` mention, automatic detection and its confirmation card), starting a session from a ticket, the recap comment, and terminal sessions. All of it is tested against `tests/issue-trackers/fake.tracker.js`, which ships nothing.
3. The Linear adapter, its fixture, and the tests that need what only Linear has: priorities, teams with their own workflows, cycles, prefixed keys in branch names.

Then GitHub Issues, the first provider whose keys name a repository, that can be self-hosted, and that the app may be signed in to already. Those three are what the optional parts of the contract are for.
