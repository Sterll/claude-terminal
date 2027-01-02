/**
 * GitHub Issues adapter.
 *
 * The workspace is the signed-in GitHub user. The list holds the issues of
 * the repositories they own or can write to, plus the ones assigned to them or
 * opened by them anywhere else; never a pull request, and nothing from an
 * archived repository, where no issue can change any more.
 *
 * Everything goes through GraphQL, and lists through its `search` field:
 * - The REST search API allows 30 requests a minute for the whole account,
 *   which typing in the search box alone would use up. GraphQL counts points,
 *   5000 an hour, and a page of issues costs one or two.
 * - `GET /issues` has no text search, no assignee filter and mixes pull
 *   requests into its pages.
 * - One request brings a page complete: labels, assignees, repository, parent
 *   and sub-issue progress. REST would need more of them per issue.
 *
 * The list is a few searches, usually two, sent in one request and merged here
 * (`searchesFor`, `mergeStreams`). GitHub accepts a single
 * `(repo:a OR assignee:@me)` and quietly answers it with the issues of `a`
 * only: a `repo:` or `user:` in a search limits the whole of it, whatever it
 * is OR-ed with. A search also stops at its first 1000 results.
 *
 * On an Enterprise Server this needs version 3.19 or later, the first with
 * sub-issues and the `ISSUE_ADVANCED` search (the one that reads parentheses).
 */

'use strict';

const { trackerError } = require('./_contract');
const { LIMITS } = require('../../shared/issue-trackers');

const PUBLIC_API_HOST = 'api.github.com';

/**
 * Open, and the two ways GitHub closes an issue. Shared by every repository,
 * so none has a container. A duplicate reads as not planned: GitHub closes it
 * for another issue's sake, and closing one by hand needs that issue's number.
 */
const STATES = Object.freeze([
  { id: 'open', name: 'Open', category: 'todo', color: '#3fb950', position: 0 },
  { id: 'completed', name: 'Completed', category: 'done', color: '#a371f7', position: 1 },
  { id: 'not_planned', name: 'Not planned', category: 'canceled', color: '#9198a1', position: 2 },
]);
const [OPEN, COMPLETED, NOT_PLANNED] = STATES;
const CLOSE_REASONS = { completed: 'COMPLETED', not_planned: 'NOT_PLANNED' };

/** The permissions that let someone push, hence triage and create issues. */
const WRITE_PERMISSIONS = ['ADMIN', 'MAINTAIN', 'WRITE'];

/**
 * The user's repositories, most recently pushed first. Past this many pages the
 * oldest are left out (an issue there still shows when it is assigned to the
 * user, opened by them, or in a repository of their own).
 */
const REPOSITORY_PAGE = 100;
const REPOSITORY_MAX_PAGES = 2;
const ACCOUNT_TTL_MS = 10 * 60 * 1000;
/**
 * Labels and assignable people come apart, and only for the repositories the
 * user can write to: in a large public one they merely read, listing its
 * people takes GitHub three seconds, and it cuts a request off after ten.
 */
const DETAILS_PAGE = 20;

/** How many repositories a bare number typed in the search is looked up in. */
const LOOKUP_MAX = 30;

/** How many repositories one search names. GitHub answered one naming 225, and a 502 to one naming 250. */
const SEARCH_MAX_REPOSITORIES = 100;

const ISSUE_FIELDS = `
  fragment IssueFields on Issue {
    id number title url state stateReason createdAt updatedAt
    repository { nameWithOwner }
    author { login }
    assignees(first: 10) { nodes { login avatarUrl } }
    labels(first: 20) { nodes { name color } }
    parent { number title url state stateReason repository { nameWithOwner } subIssuesSummary { total completed } }
    subIssuesSummary { total completed }
  }`;

// ── Addresses and keys ───────────────────────────────────────────────────────

/**
 * Where a server answers and where its pages are. GitHub.com and Enterprise
 * Cloud with data residency (`api.acme.ghe.com`) have an API host of their
 * own; an Enterprise Server serves its API under `/api`.
 *
 * @param {string|null} server an https origin, null for github.com
 */
function addressOf(server) {
  const host = server ? new URL(server).host : PUBLIC_API_HOST;
  return host.startsWith('api.')
    ? { graphql: `https://${host}/graphql`, web: host.slice(4) }
    : { graphql: `https://${host}/api/graphql`, web: host };
}

/** The server set in Settings, GitHub, null for github.com. Required on use: it loads the credential store. */
function configuredServer() {
  const origin = require('../services/GitHubAuthService').getApiOrigin();
  return new URL(origin).host === PUBLIC_API_HOST ? null : origin;
}

// An underscore for the managed users of an enterprise (`octocat_acme`).
const OWNER = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
const NAME = '[A-Za-z0-9._-]{1,100}';
const REPOSITORY = new RegExp(`^${OWNER}/${NAME}$`);
const LOGIN = new RegExp(`^${OWNER}$`);
const KEY = new RegExp(`^(${OWNER})/(${NAME})#(\\d{1,9})$`);

/** `owner/repo#123` in its parts, or null. */
function parseKey(key) {
  const m = KEY.exec(typeof key === 'string' ? key.trim() : '');
  return m ? { owner: m[1], name: m[2], number: Number(m[3]) } : null;
}

const formatKey = (owner, name, number) => `${owner}/${name}#${number}`;

// ── Transport ────────────────────────────────────────────────────────────────

/** A token that can travel as a header value. Anything else makes `fetch` throw an error that quotes it. */
const WELL_FORMED_KEY = /^[\x21-\x7E]+$/;

/** What a list leaves out rather than fails on: a repository gone, or one the token may not read. */
const PER_ITEM_ERRORS = ['NOT_FOUND', 'FORBIDDEN'];

const NEEDS = 'It needs write access to the repository and, on the token, the "repo" scope (classic) or the Issues permission, read and write (fine-grained)';

/** A system error code such as ENOTFOUND, never free text that could quote the request. */
function networkCode(err) {
  const code = err?.cause?.code ?? err?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(code) ? code : null;
}

/**
 * GitHub says "too many requests" in several ways: a 429, a 403 with one of
 * its two limit headers, or a 200 carrying an error.
 */
function isRateLimited(res, errors, message) {
  if (res.status === 429 || errors.some((e) => /^RATE_LIMIT/.test(e.type || ''))) return true;
  if (res.status === 403 && (res.headers?.get?.('retry-after') || res.headers?.get?.('x-ratelimit-remaining') === '0')) return true;
  return /\brate limit/i.test(message);
}

/** When to come back: the delay given, the hour's reset, or the minute GitHub asks for when it gives neither. */
function retryAfterMs(headers) {
  const seconds = Number(headers?.get?.('retry-after'));
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  const resetAt = Number(headers?.get?.('x-ratelimit-reset')) * 1000;
  if (headers?.get?.('x-ratelimit-remaining') === '0' && resetAt > Date.now()) return resetAt - Date.now();
  return 60_000;
}

/**
 * One GraphQL round trip, with GitHub's failures mapped onto ERROR_CODES. The
 * messages are read after "GitHub returned an error:".
 *
 * `subject` names the root field the request is about: only a "not found"
 * there is NOT_FOUND, the ticket being gone. With `partial`, an item GitHub
 * will not give is left out and the rest stands, so that one organization
 * asking for single sign-on does not empty the list of every other.
 */
async function request(ctx, query, variables = {}, { subject = null, partial = false } = {}) {
  if (typeof ctx.secret !== 'string' || !WELL_FORMED_KEY.test(ctx.secret)) {
    throw trackerError('AUTH', 'The token is malformed');
  }
  let res;
  try {
    res = await ctx.fetch(ctx.address.graphql, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ctx.secret}`,
        'User-Agent': 'Claude-Terminal', // GitHub refuses a request without one
      },
      body: JSON.stringify({ query, variables }),
    });
  } catch (err) {
    // Not err.message, and not err as the cause: a fetch error can quote the
    // headers it was given, the token among them.
    const code = networkCode(err);
    throw trackerError('NETWORK', `${ctx.address.web} is unreachable${code ? ` (${code})` : ''}`);
  }

  let body = null;
  try {
    body = await res.json();
  } catch {
    // An HTML error page or an empty body: handled by the status checks below.
  }
  const errors = (Array.isArray(body?.errors) ? body.errors : []).filter((e) => e && typeof e === 'object');
  const message = String(errors[0]?.message || body?.message || '');

  if (res.status === 401) throw trackerError('AUTH', 'GitHub rejected the token');
  if ((!res.ok || errors.length) && isRateLimited(res, errors, message)) {
    throw trackerError('RATE_LIMITED', 'GitHub rate limit reached', { retryAfterMs: retryAfterMs(res.headers) });
  }
  if (res.ok && body?.data && errors.every((e) => partial && PER_ITEM_ERRORS.includes(e.type))) return body.data;

  // The key is good and the organization wants it authorized: AUTH would ask for a new one.
  if (/^required/i.test(res.headers?.get?.('x-github-sso') || '') || /SAML enforcement|single sign-on/i.test(message)) {
    throw trackerError('PROVIDER', 'the organization requires single sign-on, and the token is not authorized for it yet. Authorize it on GitHub, in Settings, Developer settings, Personal access tokens, Configure SSO');
  }
  if (subject && errors.some((e) => e.type === 'NOT_FOUND' && e.path?.[0] === subject)) {
    throw trackerError('NOT_FOUND', message || 'Not found on GitHub');
  }
  if (res.status === 403 || errors.some((e) => ['FORBIDDEN', 'INSUFFICIENT_SCOPES'].includes(e.type))) {
    throw trackerError('PROVIDER', `the token is not allowed to do this. ${NEEDS}`);
  }
  // A server that has no GraphQL at that address, not a ticket that is gone.
  if (res.status === 404) throw trackerError('PROVIDER', `no GitHub API at ${ctx.address.web}. Check the API URL in the GitHub settings`);
  throw trackerError('PROVIDER', message || `HTTP ${res.status}`);
}

// ── Mapping ──────────────────────────────────────────────────────────────────

/** GitHub shows people by their login everywhere, and it is what its searches take. */
function toPerson(actor) {
  return actor?.login ? { id: actor.login, name: actor.login, avatarUrl: actor.avatarUrl || null } : null;
}

function stateOf(node) {
  if (node?.state !== 'CLOSED') return OPEN;
  return ['NOT_PLANNED', 'DUPLICATE'].includes(node.stateReason) ? NOT_PLANNED : COMPLETED;
}

const nodesOf = (connection) => (connection?.nodes || []).filter(Boolean);

/** Labels are matched by name, in any case: each repository has its own `bug`, with its own id. */
function toLabel(label) {
  return { id: label.name.toLowerCase(), name: label.name, color: label.color ? `#${label.color}` : null };
}

function progressOf(summary) {
  return summary?.total ? { total: summary.total, done: summary.completed } : null;
}

const keyOf = (node) => `${node.repository.nameWithOwner}#${node.number}`;

function toIssue(node) {
  const repository = node.repository.nameWithOwner;
  return {
    key: keyOf(node),
    id: node.id,
    title: node.title,
    url: node.url,
    state: stateOf(node),
    priority: null,
    assignee: toPerson(nodesOf(node.assignees)[0]),
    labels: nodesOf(node.labels).map(toLabel),
    container: { id: repository, name: repository },
    facets: { repository },
    estimate: null,
    dueDate: null,
    branchName: null,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    parent: node.parent
      ? { key: keyOf(node.parent), title: node.parent.title, url: node.parent.url, state: stateOf(node.parent), subIssues: progressOf(node.parent.subIssuesSummary) }
      : null,
    subIssues: progressOf(node.subIssuesSummary),
  };
}

// ── Queries ──────────────────────────────────────────────────────────────────

const quoted = (text) => `"${String(text).replace(/[\\"]/g, '\\$&')}"`;
const anyOf = (qualifiers) => (qualifiers.length === 1 ? qualifiers[0] : `(${qualifiers.join(' OR ')})`);

/** The states a query keeps. Categories and states are one filter: a state matches either. */
function wantedStates(q) {
  const all = !q.stateCategories.length && !q.stateIds.length;
  return new Set(STATES.filter((s) => all || q.stateCategories.includes(s.category) || q.stateIds.includes(s.id)).map((s) => s.id));
}

/**
 * Those states in search terms. Written as what to leave out, since an open
 * issue has no reason: "open or completed" is "not one of the other reasons".
 */
function stateQualifiers(wanted) {
  if (wanted.size === 1 && wanted.has(OPEN.id)) return ['is:open'];
  return [
    ...(wanted.has(OPEN.id) ? [] : ['is:closed']),
    ...(wanted.has(COMPLETED.id) ? [] : ['-reason:completed']),
    ...(wanted.has(NOT_PLANNED.id) ? [] : ['-reason:"not planned"', '-reason:duplicate']),
  ];
}

/** The repositories picked in the filter bar. One saved for another tracker has another shape and is no filter here. */
const pickedRepositories = (q) => (q.facets.repository || []).filter((r) => REPOSITORY.test(r));

/** What every search of a query carries, whichever repositories it looks in. */
function qualifiersOf(q, wanted) {
  const out = ['is:issue', 'archived:false', ...stateQualifiers(wanted)];

  // Each word on its own and quoted: in any order, and never read as a
  // qualifier (`label:bug` typed in the box is text, like everything else).
  const words = q.text.split(/\s+/).map((w) => w.replace(/["\\]/g, '')).filter(Boolean);
  if (words.length) out.push(...words.map(quoted), 'in:title,body');

  if (q.mine === 'assigned') out.push('assignee:@me');
  if (q.mine === 'created') out.push('author:@me');
  // No search knows subscriptions. Taking part is what subscribes one to an issue.
  if (q.mine === 'subscribed') out.push('involves:@me');

  const assignees = q.assigneeIds
    .map((id) => (id === 'me' ? 'assignee:@me' : id === 'none' ? 'no:assignee' : LOGIN.test(id) ? `assignee:${id}` : null))
    .filter(Boolean);
  if (assignees.length) out.push(anyOf(assignees));
  if (q.labelIds.length) out.push(`label:${q.labelIds.map(quoted).join(',')}`);
  if (q.updatedSince) out.push(`updated:>${q.updatedSince}`);

  // No priorities and no due dates: those sorts read as "last updated".
  out.push(`sort:${q.sort === 'created' ? 'created' : 'updated'}-desc`);
  return out;
}

/**
 * The provider-neutral query as GitHub searches, none when nothing can match.
 * Usually two: the user's repositories, and what is theirs elsewhere. More when
 * the repositories are too many for one search.
 *
 * @param {object} q a normalizeQuery() result
 * @param {{ login: string, repositories: Array<{ id: string, owner: string }> }} account
 * @returns {string[]}
 */
function searchesFor(q, { login, repositories }) {
  const wanted = wantedStates(q);
  if (!wanted.size) return [];
  const qualifiers = qualifiersOf(q, wanted);
  const search = (...scope) => [...scope, ...qualifiers].join(' ');

  const picked = pickedRepositories(q);
  if (picked.length) return [search(anyOf(picked.map((r) => `repo:${r}`)))];
  if (q.mine) return [search()]; // wherever it is

  const own = repositories.some((r) => r.owner === login);
  const scope = [
    ...(own ? [`user:${login}`] : []),
    // By name, not by last push: a page must split them as the page before did.
    ...repositories.filter((r) => r.owner !== login).map((r) => `repo:${r.id}`).sort(),
  ];
  const searches = [];
  for (let i = 0; i < scope.length; i += SEARCH_MAX_REPOSITORIES) searches.push(search(anyOf(scope.slice(i, i + SEARCH_MAX_REPOSITORIES))));
  return [
    ...searches,
    search(anyOf(['assignee:@me', 'author:@me']), ...(own ? [`-user:${login}`] : [])),
  ];
}

/**
 * The issues a search text names rather than describes: a full key, an
 * issue's address, or a number, which is how people say a key out loud: that
 * number, in the repositories picked or in the latest ones. `repo#123` is the
 * form tabs are named with.
 *
 * @returns {Array<{ owner: string, name: string, number: number }>}
 */
function namedBy(q, { repositories }, web) {
  const full = parseKey(q.text) || (/^https?:\/\/\S+$/.test(q.text) ? parseKey(fromText(q.text, [], { web })[0]) : null);
  if (full) return [full];
  const m = new RegExp(`^(${NAME})?#(\\d{1,9})$|^(\\d{1,9})$`).exec(q.text);
  if (!m) return [];
  const picked = pickedRepositories(q);
  const known = picked.length ? picked : repositories.map((r) => r.id);
  const within = m[1] ? known.filter((r) => r.slice(r.indexOf('/') + 1).toLowerCase() === m[1].toLowerCase()) : known;
  return within.slice(0, LOOKUP_MAX).map((r) => ({ owner: r.slice(0, r.indexOf('/')), name: r.slice(r.indexOf('/') + 1), number: Number(m[2] || m[3]) }));
}

/** Whether an issue passes a query's filters, for one fetched by its key rather than found by a search. */
function passesFilters(node, q, login) {
  const logins = nodesOf(node.assignees).map((a) => a.login.toLowerCase());
  const me = login.toLowerCase();
  const labels = nodesOf(node.labels).map((l) => l.name.toLowerCase());
  const picked = pickedRepositories(q).map((r) => r.toLowerCase());
  const mine = { assigned: logins.includes(me), created: node.author?.login.toLowerCase() === me };
  return wantedStates(q).has(stateOf(node).id)
    && (!q.mine || (q.mine === 'subscribed' ? mine.assigned || mine.created : mine[q.mine]))
    && (!q.assigneeIds.length || q.assigneeIds.some((id) => (id === 'none' ? !logins.length : logins.includes(id === 'me' ? me : id.toLowerCase()))))
    && (!q.labelIds.length || q.labelIds.some((id) => labels.includes(id.toLowerCase())))
    && (!picked.length || picked.includes(node.repository.nameWithOwner.toLowerCase()))
    && (!q.updatedSince || Date.parse(node.updatedAt) > Date.parse(q.updatedSince));
}

/**
 * One page out of several sorted searches: always the newest of their heads,
 * an issue two of them found counted once. `at` is where each is left, after
 * the last result taken from it, or null once it has nothing more.
 *
 * @param {Array<{ edges: Array<{ cursor: string, node: object|null }>, hasNext: boolean, after: string }>} streams
 */
function mergeStreams(streams, limit, field) {
  const nodes = [];
  const seen = new Set();
  const heads = streams.map(() => 0);
  const headOf = (i) => streams[i].edges[heads[i]] || null;
  const dateOf = (i) => Date.parse(headOf(i)?.node?.[field]) || 0;
  for (;;) {
    // A result GitHub would not give (null), or one already taken: passed over
    // even on a full page, so that the next page does not start with it.
    streams.forEach((_, i) => {
      while (headOf(i) && (!headOf(i).node?.id || seen.has(headOf(i).node.id))) heads[i]++;
    });
    const live = streams.map((_, i) => i).filter((i) => headOf(i));
    if (!live.length || nodes.length >= limit) break;
    const newest = live.reduce((a, b) => (dateOf(b) > dateOf(a) ? b : a));
    const { node } = headOf(newest);
    seen.add(node.id);
    nodes.push(node);
  }
  const at = streams.map((s, i) => {
    if (heads[i] >= s.edges.length && !s.hasNext) return null;
    return heads[i] ? s.edges[heads[i] - 1].cursor : s.after;
  });
  return { nodes, at };
}

/** A page cursor is a list with each search's own, '' at its start and null at its end. Anything else is refused. */
function readCursor(cursor, count) {
  if (!cursor) return Array(count).fill('');
  let at = null;
  try {
    at = JSON.parse(cursor);
  } catch {
    // Falls through to the refusal below.
  }
  if (!Array.isArray(at) || at.length !== count || !at.every((c) => c === null || typeof c === 'string')) {
    throw trackerError('PROVIDER', 'Invalid page cursor');
  }
  return at;
}

// ── Client ───────────────────────────────────────────────────────────────────

function createClient({ secret, fetch, server = null }) {
  const ctx = { secret, fetch, address: addressOf(server) };
  let account = null; // { at, value: Promise } of the last readAccount()

  /** The user and the repositories they can write to. */
  async function readAccount() {
    const repositories = [];
    let login = '';
    let viewer = null;
    let after = null;
    for (let page = 0; page < REPOSITORY_MAX_PAGES; page++) {
      const data = await request(ctx, `query Repositories($first: Int!, $after: String) {
        viewer {
          login avatarUrl
          repositories(
            first: $first, after: $after, isArchived: false, hasIssuesEnabled: true,
            affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER],
            ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER],
            orderBy: { field: PUSHED_AT, direction: DESC }
          ) {
            nodes {
              id nameWithOwner viewerPermission
              owner { login }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`, { first: REPOSITORY_PAGE, after }, { partial: true });
      viewer = data.viewer;
      login = viewer.login;
      for (const r of nodesOf(viewer.repositories)) {
        if (!WRITE_PERMISSIONS.includes(r.viewerPermission)) continue;
        repositories.push({ id: r.nameWithOwner, nodeId: r.id, owner: r.owner.login });
      }
      const { hasNextPage, endCursor } = viewer.repositories.pageInfo;
      if (!hasNextPage || !endCursor) break;
      after = endCursor;
    }
    return { login, viewer, repositories };
  }

  /**
   * Every list needs it, so it is kept: the request a list costs is then the
   * list's own. Reading it takes seconds, so an old one still serves while the
   * next is read, and stays if that one fails.
   */
  function getAccount({ refresh = false } = {}) {
    if (account && !refresh) {
      if (Date.now() - account.at < ACCOUNT_TTL_MS) return account.value;
      account.at = Date.now();
      const { value } = account;
      readAccount().then((next) => { if (account?.value === value) account = { at: Date.now(), value: Promise.resolve(next) }; }, () => {});
      return value;
    }
    const entry = { at: Date.now(), value: readAccount() };
    account = entry;
    entry.value.catch(() => { if (account === entry) account = null; });
    return entry.value;
  }

  /** Labels and people of some repositories, for the menus: what GitHub will not give of them is left out. */
  async function readDetails(repositories) {
    const variables = {};
    repositories.forEach((r, i) => { [variables[`owner${i}`], variables[`name${i}`]] = r.id.split('/'); });
    try {
      const data = await request(ctx, `query Details(${repositories.map((_, i) => `$owner${i}: String!, $name${i}: String!`).join(', ')}) {
        ${repositories.map((_, i) => `at${i}: repository(owner: $owner${i}, name: $name${i}) { labels(first: 100) { nodes { name color } } assignableUsers(first: 100) { nodes { login avatarUrl } } }`).join('\n')}
      }`, variables, { partial: true });
      return repositories.map((_, i) => data[`at${i}`]).filter(Boolean);
    } catch (err) {
      if (err.code !== 'PROVIDER') throw err;
      return [];
    }
  }

  /** The issues at these places, leaving out the numbers that are nothing there, or a pull request. */
  async function lookUp(places) {
    const variables = { number: places[0].number };
    places.forEach((p, i) => { variables[`owner${i}`] = p.owner; variables[`name${i}`] = p.name; });
    const data = await request(ctx, `query Named($number: Int!, ${places.map((_, i) => `$owner${i}: String!, $name${i}: String!`).join(', ')}) {
      ${places.map((_, i) => `at${i}: repository(owner: $owner${i}, name: $name${i}) { issue(number: $number) { ...IssueFields } }`).join('\n')}
    }
    ${ISSUE_FIELDS}`, variables, { partial: true });
    return places.map((_, i) => data[`at${i}`]?.issue).filter(Boolean);
  }

  /** One request for the next page of every search that has one. */
  async function searchPage(searches, at, limit, field) {
    const asked = searches.map((_, i) => i).filter((i) => at[i] !== null);
    if (!asked.length) return { nodes: [], at };
    const variables = { first: limit };
    for (const i of asked) {
      variables[`query${i}`] = searches[i];
      variables[`after${i}`] = at[i] || null;
    }
    const data = await request(ctx, `query Issues($first: Int!, ${asked.map((i) => `$query${i}: String!, $after${i}: String`).join(', ')}) {
      ${asked.map((i) => `search${i}: search(type: ISSUE_ADVANCED, query: $query${i}, first: $first, after: $after${i}) {
        edges { cursor node { ...IssueFields } }
        pageInfo { hasNextPage }
      }`).join('\n')}
    }
    ${ISSUE_FIELDS}`, variables, { partial: true });
    const merged = mergeStreams(asked.map((i) => ({
      edges: (data[`search${i}`]?.edges || []).filter(Boolean),
      hasNext: !!data[`search${i}`]?.pageInfo?.hasNextPage,
      after: at[i],
    })), limit, field);
    const left = at.slice();
    asked.forEach((i, n) => { left[i] = merged.at[n]; });
    return { nodes: merged.nodes, at: left };
  }

  /** A key's parts, or the "not found" a malformed one deserves. */
  function placeOf(key) {
    const place = parseKey(key);
    if (!place) throw trackerError('NOT_FOUND', `${key} is not a GitHub issue: expected owner/repo#123`);
    return place;
  }

  return {
    async whoAmI() {
      const { viewer } = await request(ctx, 'query Viewer { viewer { databaseId login avatarUrl url } }');
      const { web } = ctx.address;
      return {
        user: toPerson(viewer),
        // By number, which a renamed account keeps, and by server: the same
        // number is somebody else on another one.
        workspace: {
          id: `${web}/${viewer.databaseId}`,
          name: server ? `${viewer.login} (${web})` : viewer.login,
          url: viewer.url,
        },
      };
    },

    async metadata() {
      const { viewer, repositories } = await getAccount({ refresh: true });
      const people = new Map([[viewer.login, toPerson(viewer)]]);
      const labels = new Map();
      const chunks = [];
      for (let i = 0; i < repositories.length; i += DETAILS_PAGE) chunks.push(repositories.slice(i, i + DETAILS_PAGE));
      for (const r of (await Promise.all(chunks.map(readDetails))).flat()) {
        for (const p of nodesOf(r.assignableUsers)) if (!people.has(p.login)) people.set(p.login, toPerson(p));
        for (const l of nodesOf(r.labels)) if (!labels.has(l.name.toLowerCase())) labels.set(l.name.toLowerCase(), toLabel(l));
      }
      return {
        keys: [], // a key starts with its repository, not with a prefix
        people: [...people.values()],
        states: STATES,
        labels: [...labels.values()].sort((a, b) => a.name.localeCompare(b.name)),
        facets: [{ id: 'repository', label: 'Repository', multi: true, options: repositories.map((r) => ({ value: r.id, label: r.id })) }],
        containers: repositories.map((r) => ({ id: r.id, name: r.id })),
      };
    },

    async listIssues(query, cursor) {
      const me = await getAccount();
      const searches = searchesFor(query, me);
      if (!searches.length) return { issues: [], next: null };
      const at = readCursor(cursor, searches.length);

      // An issue named in the search comes first, on the first page, and is
      // left out of every page of the rest: ranked by date with the issues
      // that mention its number, it would be anywhere.
      const places = namedBy(query, me, ctx.address.web);
      const named = places.length && !cursor ? (await lookUp(places)).filter((n) => passesFilters(n, query, me.login)) : [];
      const asNamed = new Set([...places.map((p) => formatKey(p.owner, p.name, p.number)), ...named.map(keyOf)].map((k) => k.toLowerCase()));

      const page = await searchPage(searches, at, Math.max(1, query.limit - named.length), query.sort === 'created' ? 'createdAt' : 'updatedAt');
      // The search index runs a little behind the issues it lists: one closed
      // a moment ago is still found among the open ones, already closed.
      const wanted = wantedStates(query);
      const rest = page.nodes.filter((n) => !asNamed.has(keyOf(n).toLowerCase()) && wanted.has(stateOf(n).id));
      return {
        issues: [...named, ...rest].map(toIssue),
        next: page.at.some((c) => c !== null) ? JSON.stringify(page.at) : null,
      };
    },

    async getIssue(key) {
      const place = placeOf(key);
      const data = await request(ctx, `query Issue($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          issue(number: $number) {
            ...IssueFields
            body
            comments(last: 100) { nodes { id body createdAt author { login avatarUrl } } }
            subIssues(first: 100) { nodes { ...IssueFields } }
          }
        }
      }
      ${ISSUE_FIELDS}`, place, { subject: 'repository' });
      const node = data.repository?.issue;
      if (!node) throw trackerError('NOT_FOUND', `No GitHub issue ${key}`);
      return {
        ...toIssue(node),
        description: node.body || null,
        comments: nodesOf(node.comments)
          .filter((c) => c.body)
          .map((c) => ({ id: c.id, body: c.body, createdAt: c.createdAt, author: toPerson(c.author) })),
        children: nodesOf(node.subIssues).map(toIssue),
      };
    },

    /**
     * Two requests: mutations take GitHub's own ids, and what to send depends
     * on where the issue stands. Every change goes in the second, in order.
     */
    async updateIssue(key, patch) {
      const target = patch.stateId === undefined ? null : STATES.find((s) => s.id === patch.stateId);
      if (target === undefined) throw trackerError('PROVIDER', `unknown state ${patch.stateId}`);
      if (!target && patch.assigneeId === undefined) throw trackerError('PROVIDER', 'nothing to update');

      const before = await request(ctx, `query IssueToUpdate($owner: String!, $name: String!, $number: Int!${patch.assigneeId ? ', $login: String!' : ''}) {
        repository(owner: $owner, name: $name) {
          issue(number: $number) { ...IssueFields assignedTo: assignees(first: 20) { nodes { id } } }
        }
        ${patch.assigneeId ? 'person: user(login: $login) { id }' : ''}
      }
      ${ISSUE_FIELDS}`, { ...placeOf(key), ...(patch.assigneeId ? { login: patch.assigneeId } : {}) }, { subject: 'repository' });
      const node = before.repository?.issue;
      if (!node) throw trackerError('NOT_FOUND', `No GitHub issue ${key}`);

      const declared = ['$id: ID!'];
      const variables = { id: node.id };
      const steps = [];
      const current = stateOf(node);
      if (target && target !== current) {
        // GitHub ignores a new reason on an issue that is already closed, so
        // going from one way of being closed to the other reopens it first.
        if (current !== OPEN) steps.push('reopened: reopenIssue(input: { issueId: $id }) { issue { ...IssueFields } }');
        if (target !== OPEN) {
          declared.push('$reason: IssueClosedStateReason!');
          variables.reason = CLOSE_REASONS[target.id];
          steps.push('closed: closeIssue(input: { issueId: $id, stateReason: $reason }) { issue { ...IssueFields } }');
        }
      }
      if (patch.assigneeId !== undefined) {
        // An issue may have several assignees and the app shows the first:
        // choosing someone replaces that one, and "no one" means no one.
        const others = nodesOf(node.assignedTo).slice(1).map((a) => a.id);
        declared.push('$assignees: [ID!]!');
        variables.assignees = patch.assigneeId ? [...new Set([before.person.id, ...others])] : [];
        steps.push('assigned: updateIssue(input: { id: $id, assigneeIds: $assignees }) { issue { ...IssueFields } }');
      }
      if (!steps.length) return toIssue(node); // already there

      const data = await request(ctx, `mutation IssueUpdate(${declared.join(', ')}) {
        ${steps.join('\n')}
      }
      ${ISSUE_FIELDS}`, variables);
      const after = (data.assigned || data.closed || data.reopened)?.issue;
      // GitHub drops a change it will not make and still answers "done":
      // said here, or the ticket would just jump back on the screen.
      const logins = nodesOf(after?.assignees).map((a) => a.login.toLowerCase());
      const assigned = patch.assigneeId === undefined || (patch.assigneeId ? logins.includes(patch.assigneeId.toLowerCase()) : !logins.length);
      if (!after || !assigned || (target && stateOf(after) !== target)) {
        throw trackerError('PROVIDER', `GitHub did not change ${key}. ${NEEDS}`);
      }
      return toIssue(after);
    },

    /** A new issue in a repository. With none given, the user's only one; with several, the caller has to choose. */
    async createIssue({ title, description = null, containerId = null }) {
      const { repositories } = await getAccount();
      let repository = repositories.find((r) => r.id === containerId);
      if (!repository && !containerId) {
        if (repositories.length !== 1) throw trackerError('PROVIDER', 'GitHub needs a repository for a new issue: choose one');
        [repository] = repositories;
      }
      let repositoryId = repository?.nodeId;
      if (!repositoryId) {
        // Not one of theirs, but the one the ticket in hand lives in.
        if (!REPOSITORY.test(containerId)) throw trackerError('PROVIDER', `${containerId} is not a GitHub repository`);
        const [owner, name] = containerId.split('/');
        repositoryId = (await request(ctx, 'query Repository($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }', { owner, name })).repository?.id;
      }
      const data = await request(ctx, `mutation IssueCreate($repositoryId: ID!, $title: String!, $body: String) {
        createIssue(input: { repositoryId: $repositoryId, title: $title, body: $body }) { issue { ...IssueFields } }
      }
      ${ISSUE_FIELDS}`, { repositoryId, title, body: description });
      if (!data.createIssue?.issue) throw trackerError('PROVIDER', 'GitHub did not create the issue');
      return toIssue(data.createIssue.issue);
    },

    async addComment(key, body) {
      const { repository } = await request(ctx, `query IssueId($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) { issue(number: $number) { id } }
      }`, placeOf(key), { subject: 'repository' });
      if (!repository?.issue) throw trackerError('NOT_FOUND', `No GitHub issue ${key}`);
      const data = await request(ctx, `mutation CommentAdd($subjectId: ID!, $body: String!) {
        addComment(input: { subjectId: $subjectId, body: $body }) { commentEdge { node { id body createdAt author { login avatarUrl } } } }
      }`, { subjectId: repository.issue.id, body });
      const comment = data.addComment?.commentEdge?.node;
      if (!comment) throw trackerError('PROVIDER', `GitHub did not add the comment to ${key}`);
      return { id: comment.id, body: comment.body, createdAt: comment.createdAt, author: toPerson(comment.author) };
    },
  };
}

// ── References ───────────────────────────────────────────────────────────────

/**
 * The issues a text names in full: `owner/repo#123`, or an issue's address on
 * the connection's own server. A bare `#123` is some repository's issue, or a
 * pull request, and is not guessed.
 *
 * @param {string} text
 * @param {string[]} _knownKeys none: these keys have no prefix
 * @param {{ server?: string|null, web?: string }} [context]
 */
function fromText(text, _knownKeys, { server = null, web = addressOf(server).web } = {}) {
  if (typeof text !== 'string' || !text) return [];
  const scanned = text.slice(0, LIMITS.scanChars);
  const host = web.replace(/[.]/g, '\\.');
  // Not inside a longer path or host: `evilgithub.com/a/b/issues/1`, `x/a/b#1`.
  const written = new RegExp(`(?<![\\w./#-])(${OWNER})/(${NAME})#(\\d{1,9})(?!\\w)`, 'g');
  const linked = new RegExp(`(?<![\\w.-])${host}/(${OWNER})/(${NAME})/issues/(\\d{1,9})(?!\\w)`, 'gi');
  const found = [...scanned.matchAll(written), ...scanned.matchAll(linked)].sort((a, b) => a.index - b.index);
  const out = new Map(); // one per issue, whatever the case it is typed in
  for (const [, owner, name, number] of found) {
    const key = formatKey(owner, name, Number(number));
    if (!out.has(key.toLowerCase())) out.set(key.toLowerCase(), key);
  }
  return [...out.values()];
}

/** Whatever a tool result looks like (string, content blocks, object), as text. */
function resultText(result) {
  if (typeof result === 'string') return result;
  if (Array.isArray(result)) return result.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('\n');
  if (result && Array.isArray(result.content)) return resultText(result.content);
  try {
    return JSON.stringify(result) || '';
  } catch {
    return '';
  }
}

/**
 * The number of the issue a tool just created, from its address in the
 * result, in the repository it was asked for: a description that links to
 * another issue is not that issue. None when the server only opened a form
 * for the user to send.
 */
function createdNumber(result, owner, name) {
  const at = new RegExp(`/${owner}/${name.replace(/[.]/g, '\\.')}/issues/(\\d{1,9})(?!\\w)`, 'i');
  const text = resultText(result).slice(0, 200_000);
  let own = null;
  try {
    own = JSON.parse(text);
  } catch {
    // Plain text: the address is looked for in all of it.
  }
  const url = own && typeof own === 'object' ? own.url || own.html_url : null;
  return at.exec(typeof url === 'string' ? url : text)?.[1] || null;
}

const READ_TOOLS = /^(?:issue_read|get_issue|get_issue_comments)$/;
const CREATE_TOOLS = /^(?:issue_write|create_issue)$/;
/** `issue_write` and its kin, and the one-field tools the server offers in their place when asked to. */
const WRITE_TOOLS = /^(?:issue_write|add_issue_comment|sub_issue_write|(?:add|remove|reprioritize)_sub_issue|set_issue_fields|assign_copilot_to_issue(?:_with_intent)?|update_issue(?:_\w+)?)$/;

/**
 * GitHub's official MCP server (github/github-mcp-server), whatever it was
 * named when it was added. `issue_read` and `issue_write` are its tools today,
 * the latter told "create" or "update" by its `method`; `get_issue`,
 * `create_issue` and `update_issue` are the ones it had before, which an
 * older copy still answers to. Only issues a call targets or creates count:
 * what `list_issues` and `search_issues` return is never looked at.
 */
function fromToolCall({ name: tool, input, result } = {}) {
  const parts = typeof tool === 'string' ? tool.split('__') : [];
  if (parts.length !== 3 || parts[0] !== 'mcp' || !/github/i.test(parts[1])) return [];
  const { owner, repo, method, issue_number: number } = input && typeof input === 'object' ? input : {};
  if (typeof owner !== 'string' || typeof repo !== 'string' || !REPOSITORY.test(`${owner}/${repo}`)) return [];
  const one = (n, action) => (parseKey(`${owner}/${repo}#${n}`) ? [{ key: formatKey(owner, repo, n), action }] : []);

  if (CREATE_TOOLS.test(parts[2]) && (method === 'create' || parts[2] === 'create_issue')) {
    return one(createdNumber(result, owner, repo), 'create');
  }
  if (READ_TOOLS.test(parts[2])) return one(number, 'read');
  if (WRITE_TOOLS.test(parts[2])) return one(number, 'write');
  return [];
}

module.exports = {
  id: 'github',
  name: 'GitHub',
  auth: {
    type: 'apiKey',
    // A classic token: a fine-grained one only reaches a single owner's
    // repositories, and the list spans every repository the user writes to.
    helpUrl: () => `https://${addressOf(configuredServer()).web}/settings/tokens/new?scopes=repo&description=Claude%20Terminal`,
    hintKey: 'tickets.settings.hintGithub',
    appAccount: () => require('../services/GitHubAuthService').getToken(),
  },
  server: configuredServer,
  capabilities: {
    priority: false,
    labels: true,
    estimate: false,
    comments: true,
    dueDate: false,
    write: ['state', 'assignee', 'comment', 'create'],
  },
  createClient,
  refs: { fromText, fromToolCall },
  // Exposed for the adapter's own tests, not part of the contract.
  _internals: { searchesFor, mergeStreams, addressOf },
};
