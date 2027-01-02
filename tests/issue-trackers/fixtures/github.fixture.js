/**
 * Contract fixture for the GitHub adapter: a fake GitHub GraphQL endpoint over
 * invented accounts and repositories. Nothing here is real data.
 *
 * It runs the document it is sent rather than recognising it: the selection is
 * parsed and resolved, so a field the adapter forgets to ask for is missing
 * here as it would be from GitHub, and one GitHub does not have is an error.
 *
 * Searches are evaluated too, with the behaviours of the real one that the
 * adapter is written around, each checked against public repositories:
 * - only the advanced search reads parentheses and OR, and there `repo:a repo:b`
 *   is an AND, which nothing matches;
 * - a `repo:` or `user:` anywhere limits the whole search, so
 *   `(repo:a OR assignee:x)` finds nothing outside `a`;
 * - a pull request is found unless `is:issue` is there.
 * A qualifier it does not know is an error, so a new one cannot slip past the
 * tests unevaluated.
 */

'use strict';

const SECRET = 'github-fixture-token';
const ENDPOINT = 'https://api.github.com/graphql';
const VIEWER = 'ada';
const NOW = Date.parse('2026-12-20T09:00:00.000Z');
const hoursAgo = (h) => new Date(NOW - h * 3_600_000).toISOString();

const USERS = ['ada', 'grace', 'alan', 'margaret'].map((login, i) => ({
  id: `U_${login}`, databaseId: 100 + i, login, avatarUrl: `https://avatars.example.com/${login}`, url: `https://github.com/${login}`,
}));

const LABELS = {
  bug: { name: 'bug', color: 'd73a4a' },
  Bug: { name: 'Bug', color: 'b60205' },
  docs: { name: 'documentation', color: '0075ca' },
  first: { name: 'good first issue', color: '7057ff' },
};

/** What the viewer may do in each, and who an issue there can be assigned to. Most recently pushed first. */
const REPOSITORIES = [
  { name: 'ada/app', permission: 'ADMIN', labels: ['bug', 'docs', 'first'], people: ['ada', 'grace'] },
  { name: 'acme/api.server', permission: 'WRITE', labels: ['Bug'], people: ['ada', 'grace', 'alan'] },
  { name: 'ada/site', permission: 'ADMIN', labels: ['docs'], people: ['ada'] },
  { name: 'acme/handbook', permission: 'READ', labels: ['docs'], people: ['grace'] },
  { name: 'hopper/tools', permission: 'READ', labels: ['bug'], people: ['margaret'], member: false },
  { name: 'ada/attic', permission: 'ADMIN', labels: [], people: ['ada'], archived: true },
];

/** [repository, number, title, state, close reason, author, assignees, labels, extra] */
const ROWS = [
  ['ada/app', 12, 'Crash when the tab closes', 'OPEN', null, 'grace', ['ada'], ['bug'], {
    body: 'Seen twice today, both times on a long transcript.',
    comments: [
      { id: 'C_1', author: 'grace', body: 'Happens with the split view too.', at: 5 },
      { id: 'C_2', author: null, body: 'Same here.', at: 4 },
    ],
  }],
  ['ada/app', 14, 'Keep the transcript position', 'OPEN', null, 'ada', [], ['bug', 'first'], { parent: 'ada/app#12', body: 'Part of the crash.' }],
  ['acme/api.server', 12, 'Rate limit the public endpoints', 'OPEN', null, 'alan', ['grace', 'alan'], ['Bug'], { body: 'Nothing stops a client that loops.' }],
  ['ada/app', 9, 'Document the export format', 'CLOSED', 'COMPLETED', 'ada', ['ada'], ['docs'], { parent: 'ada/app#12' }],
  ['ada/site', 3, 'Dark theme for the docs', 'CLOSED', 'NOT_PLANNED', 'grace', [], ['docs'], {}],
  ['ada/app', 8, 'The tab crashes on close', 'CLOSED', 'DUPLICATE', 'grace', [], ['bug'], {}],
  ['acme/handbook', 40, 'Explain the release calendar', 'OPEN', null, 'grace', ['ada'], ['docs'], {}],
  ['acme/handbook', 41, 'Typo on the first page', 'OPEN', null, 'grace', ['grace'], [], {}],
  ['hopper/tools', 7, 'Support a second output format', 'OPEN', null, 'ada', [], ['bug'], { comments: [] }],
  ['hopper/tools', 8, 'Somebody else entirely', 'OPEN', null, 'margaret', ['margaret'], [], {}],
  ['ada/attic', 1, 'Left behind when this was archived', 'OPEN', null, 'ada', ['ada'], [], {}],
  ['ada/app', 13, 'Fix the crash when the tab closes', 'OPEN', null, 'ada', ['ada'], ['bug'], { pull: true }],
];

function seed() {
  return ROWS.map(([repository, number, title, state, reason, author, assignees, labels, extra], i) => ({
    repository, number, title, state, reason, author, assignees, labels,
    body: extra.body || '',
    parent: extra.parent || null,
    pull: !!extra.pull,
    comments: (extra.comments || []).map((c) => ({ id: c.id, author: c.author, body: c.body, createdAt: hoursAgo(c.at) })),
    createdAt: hoursAgo(1000 - number * 10),
    updatedAt: hoursAgo(i * 5),
  }));
}

let issues = seed();
let requests = [];

/** Restore the seed data. Contract tests write to it. */
function reset() {
  issues = seed();
  requests = [];
}

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const keyOf = (row) => `${row.repository}#${row.number}`;
const idOf = (row) => `I_${keyOf(row)}`;
const repositoryNamed = (name) => REPOSITORIES.find((r) => same(r.name, name));

// ── Search ───────────────────────────────────────────────────────────────────

class GraphQLError extends Error {
  constructor(message, type = null) {
    super(message);
    this.type = type;
  }
}

const TERM = /\(|\)|-?[a-z]+:(?:"(?:[^"\\]|\\.)*"|[^\s()",]+)(?:,(?:"(?:[^"\\]|\\.)*"|[^\s()",]+))*|"(?:[^"\\]|\\.)*"|[^\s()]+/g;
const unquote = (s) => (s.startsWith('"') ? s.slice(1, -1).replace(/\\(.)/g, '$1') : s);
const valuesOf = (s) => (s.match(/"(?:[^"\\]|\\.)*"|[^",]+/g) || []).map(unquote);
const person = (login) => (login === '@me' ? VIEWER : login);

function matchQualifier(row, name, value, values) {
  const repository = repositoryNamed(row.repository);
  switch (name) {
    case 'is':
      if (value === 'issue') return !row.pull;
      if (value === 'open' || value === 'closed') return same(row.state, value);
      break;
    case 'reason':
      if (['completed', 'not planned', 'duplicate'].includes(value)) return same((row.reason || '').replace('_', ' '), value);
      break;
    case 'archived': return String(!!repository.archived) === value;
    case 'repo': return same(row.repository, value);
    case 'user': return same(row.repository.split('/')[0], person(value));
    case 'assignee': return row.assignees.some((a) => same(a, person(value)));
    case 'author': return same(row.author, person(value));
    case 'involves': return [row.author, ...row.assignees, ...row.comments.map((c) => c.author)].some((a) => same(a, person(value)));
    case 'no':
      if (value === 'assignee') return !row.assignees.length;
      break;
    case 'label': return row.labels.some((l) => values.some((v) => same(LABELS[l].name, v)));
    case 'updated':
      if (value.startsWith('>')) return Date.parse(row.updatedAt) > Date.parse(value.slice(1));
      break;
    case 'in':
      if (value === 'title') return true; // `in:title,body`, where words are looked for below
      break;
    default:
  }
  throw new GraphQLError(`fixture does not evaluate ${name}:${value}`);
}

/** The search as a function of a row: a space is AND, and OR binds tighter inside its parentheses. */
function compileSearch(text) {
  const tokens = text.match(TERM) || [];
  const scopes = []; // every repo: and user: that is not excluded
  let at = 0;
  const term = () => {
    const token = tokens[at++];
    if (token === '(') {
      const inner = any();
      if (tokens[at++] !== ')') throw new GraphQLError('unbalanced parentheses');
      return inner;
    }
    const m = /^(-?)([a-z]+):(.+)$/s.exec(token);
    if (!m) {
      const word = unquote(token).toLowerCase();
      return (row) => `${row.title}\n${row.body}`.toLowerCase().includes(word);
    }
    const values = valuesOf(m[3]);
    const test = (row) => matchQualifier(row, m[2], values[0], values);
    if (m[1]) return (row) => !test(row);
    if (m[2] === 'repo' || m[2] === 'user') scopes.push(test);
    return test;
  };
  const all = () => {
    const terms = [];
    while (at < tokens.length && tokens[at] !== ')' && tokens[at] !== 'OR') terms.push(term());
    return (row) => terms.every((t) => t(row));
  };
  const any = () => {
    const sides = [all()];
    while (tokens[at] === 'OR') {
      at++;
      sides.push(all());
    }
    return (row) => sides.some((s) => s(row));
  };
  const matches = any();
  return (row) => matches(row) && (!scopes.length || scopes.some((s) => s(row)));
}

function search({ query, type, first, after }) {
  if (type !== 'ISSUE_ADVANCED') throw new GraphQLError(`fixture only has the advanced search, not ${type}`);
  const sort = /(?:^|\s)sort:(created|updated)-desc(?=\s|$)/.exec(query);
  if (!sort) throw new GraphQLError('fixture expects a sort: a search without one is ranked by relevance');
  const field = `${sort[1]}At`;
  const found = issues.filter(compileSearch(query.replace(sort[0], ' '))).sort((a, b) => b[field].localeCompare(a[field]));
  const start = after ? Number(after.replace('cursor:', '')) : 0;
  const slice = found.slice(start, start + first);
  return {
    edges: slice.map((row, i) => ({ cursor: `cursor:${start + i + 1}`, node: issueNode(row) })),
    pageInfo: { hasNextPage: start + first < found.length, endCursor: slice.length ? `cursor:${start + slice.length}` : null },
  };
}

// ── Objects, as GitHub's schema has them ─────────────────────────────────────

const userNode = (login) => USERS.find((u) => same(u.login, login)) || null;
const list = (nodes) => ({ first, last }) => ({
  nodes: last ? nodes.slice(-last) : nodes.slice(0, first),
  pageInfo: { hasNextPage: !last && nodes.length > first, endCursor: null },
});

function issueNode(row) {
  const children = issues.filter((r) => r.parent === keyOf(row));
  const parent = issues.find((r) => keyOf(r) === row.parent);
  return {
    id: idOf(row),
    number: row.number,
    title: row.title,
    url: `https://github.com/${row.repository}/${row.pull ? 'pull' : 'issues'}/${row.number}`,
    state: row.state,
    stateReason: row.reason,
    body: row.body,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    repository: () => repositoryNode(repositoryNamed(row.repository)),
    author: userNode(row.author),
    assignees: list(row.assignees.map(userNode)),
    labels: list(row.labels.map((l) => LABELS[l])),
    parent: () => (parent ? issueNode(parent) : null),
    subIssuesSummary: { total: children.length, completed: children.filter((c) => c.state === 'CLOSED').length },
    subIssues: (args) => list(children.map(issueNode))(args),
    comments: list(row.comments.map(commentNode)),
  };
}

const commentNode = (c) => ({ id: c.id, body: c.body, createdAt: c.createdAt, author: c.author ? userNode(c.author) : null });

function repositoryNode(r) {
  return {
    id: `R_${r.name}`,
    nameWithOwner: r.name,
    viewerPermission: r.permission,
    owner: { login: r.name.split('/')[0] },
    labels: list(r.labels.map((l) => LABELS[l])),
    assignableUsers: list(r.people.map(userNode)),
    issue: ({ number }) => {
      const row = issues.find((i) => same(i.repository, r.name) && i.number === number && !i.pull);
      if (!row) throw new GraphQLError(`Could not resolve to an Issue with the number of ${number}.`, 'NOT_FOUND');
      return issueNode(row);
    },
  };
}

function rowOf(id, action) {
  const row = issues.find((r) => idOf(r) === id);
  if (!row) throw new GraphQLError(`Could not resolve to a node with the global id of '${id}'`, 'NOT_FOUND');
  if (action && repositoryNamed(row.repository).permission === 'READ') {
    throw new GraphQLError(`${VIEWER} does not have the correct permissions to execute \`${action}\``, 'FORBIDDEN');
  }
  return row;
}

const touched = (row) => {
  row.updatedAt = new Date(NOW).toISOString();
  return { issue: issueNode(row) };
};

const ROOT = {
  query: {
    viewer: () => ({
      ...userNode(VIEWER),
      repositories: ({ first, after, isArchived, affiliations }) => {
        if (!affiliations.includes('ORGANIZATION_MEMBER')) throw new GraphQLError('fixture expects organization repositories to be asked for');
        const all = REPOSITORIES.filter((r) => r.member !== false && !!r.archived === isArchived);
        const start = after ? Number(after) : 0;
        return {
          // GitHub takes three seconds to list the people of one large public
          // repository, and cuts the whole request off after ten.
          nodes: all.slice(start, start + first).map(repositoryNode).map((r) => ({ ...r, assignableUsers: () => { throw new TimedOut(); } })),
          pageInfo: { hasNextPage: start + first < all.length, endCursor: String(start + first) },
        };
      },
    }),
    repository: ({ owner, name }) => {
      const r = repositoryNamed(`${owner}/${name}`);
      if (!r) throw new GraphQLError(`Could not resolve to a Repository with the name '${owner}/${name}'.`, 'NOT_FOUND');
      return repositoryNode(r);
    },
    user: ({ login }) => {
      if (!userNode(login)) throw new GraphQLError(`Could not resolve to a User with the login of '${login}'.`, 'NOT_FOUND');
      return userNode(login);
    },
    search,
  },
  mutation: {
    closeIssue: ({ input }) => {
      const row = rowOf(input.issueId, 'CloseIssue');
      // Already closed: GitHub answers with the issue and ignores the new reason.
      if (row.state === 'OPEN') Object.assign(row, { state: 'CLOSED', reason: input.stateReason });
      return touched(row);
    },
    reopenIssue: ({ input }) => {
      const row = rowOf(input.issueId, 'ReopenIssue');
      Object.assign(row, { state: 'OPEN', reason: 'REOPENED' });
      return touched(row);
    },
    updateIssue: ({ input }) => {
      const row = rowOf(input.id, 'UpdateIssue');
      // Someone who cannot be assigned there is dropped without a word.
      const allowed = repositoryNamed(row.repository).people;
      row.assignees = input.assigneeIds.map((id) => USERS.find((u) => u.id === id).login).filter((login) => allowed.includes(login));
      return touched(row);
    },
    createIssue: ({ input }) => {
      const r = REPOSITORIES.find((x) => `R_${x.name}` === input.repositoryId);
      const number = Math.max(0, ...issues.filter((i) => i.repository === r.name).map((i) => i.number)) + 1;
      const row = {
        repository: r.name, number, title: input.title, body: input.body || '', state: 'OPEN', reason: null, author: VIEWER,
        assignees: [], labels: [], parent: null, pull: false, comments: [], createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(),
      };
      issues.push(row);
      return { issue: issueNode(row) };
    },
    addComment: ({ input }) => {
      const row = rowOf(input.subjectId);
      const comment = { id: `C_${row.comments.length + 100}`, author: VIEWER, body: input.body, createdAt: new Date(NOW).toISOString() };
      row.comments.push(comment);
      return { commentEdge: { node: commentNode(comment) } };
    },
  },
};

class TimedOut extends Error {}

// ── A GraphQL reader, as much of one as the adapter's documents need ─────────

function parse(source) {
  const tokens = source.match(/\.\.\.|\$?[A-Za-z_]\w*|-?\d+|"(?:[^"\\]|\\.)*"|[{}()[\]:!=]/g) || [];
  let at = 0;
  const next = () => tokens[at++];
  const expect = (token) => {
    if (next() !== token) throw new GraphQLError(`Parse error: expected ${token}, got ${tokens[at - 1]}`);
  };
  const value = () => {
    const token = next();
    if (token === '[') {
      const items = [];
      while (tokens[at] !== ']') items.push(value());
      at++;
      return { items };
    }
    if (token === '{') return { fields: pairs('}') };
    if (token.startsWith('$')) return { variable: token.slice(1) };
    if (/^-?\d/.test(token) || token.startsWith('"')) return { literal: JSON.parse(token) };
    return { literal: { true: true, false: false, null: null }[token] ?? token };
  };
  const pairs = (end) => {
    const out = {};
    while (tokens[at] !== end) {
      const name = next();
      expect(':');
      out[name] = value();
    }
    at++;
    return out;
  };
  const selection = () => {
    expect('{');
    const fields = [];
    while (tokens[at] !== '}') {
      if (tokens[at] === '...') {
        at++;
        fields.push({ spread: next() });
        continue;
      }
      let name = next();
      let alias = name;
      if (tokens[at] === ':') {
        at++;
        name = next();
      }
      const field = { alias, name, args: {}, selection: null };
      if (tokens[at] === '(') {
        at++;
        field.args = pairs(')');
      }
      if (tokens[at] === '{') field.selection = selection();
      fields.push(field);
    }
    at++;
    return fields;
  };

  const doc = { fragments: {}, declared: [] };
  while (at < tokens.length) {
    const kind = next();
    if (kind === 'fragment') {
      const name = next();
      expect('on');
      next();
      doc.fragments[name] = selection();
      continue;
    }
    if (kind !== 'query' && kind !== 'mutation') throw new GraphQLError(`Parse error at ${kind}`);
    doc.kind = kind;
    doc.name = next();
    if (tokens[at] === '(') {
      while (next() !== ')') if (tokens[at - 1].startsWith('$')) doc.declared.push(tokens[at - 1].slice(1));
    }
    doc.selection = selection();
  }
  for (const name of doc.declared) {
    if (tokens.filter((t) => t === `$${name}`).length < 2) throw new GraphQLError(`Variable $${name} is declared by ${doc.name} but not used`);
  }
  return doc;
}

function execute(doc, variables) {
  const errors = [];
  const resolveValue = (v) => {
    if (v.items) return v.items.map(resolveValue);
    if (v.fields) return Object.fromEntries(Object.entries(v.fields).map(([k, x]) => [k, resolveValue(x)]));
    if (!v.variable) return v.literal;
    if (!doc.declared.includes(v.variable)) throw new GraphQLError(`Variable $${v.variable} is used by ${doc.name} but not declared`);
    return variables[v.variable];
  };
  const select = (object, fields, path) => {
    const out = {};
    for (const field of fields) {
      if (field.spread) {
        Object.assign(out, select(object, doc.fragments[field.spread], path));
        continue;
      }
      const here = [...path, field.alias];
      if (!(field.name in object)) throw new GraphQLError(`Field '${field.name}' doesn't exist (at ${here.join('.')})`);
      let found = object[field.name];
      try {
        const args = Object.fromEntries(Object.entries(field.args).map(([k, v]) => [k, resolveValue(v)]));
        if (typeof found === 'function') found = found(args);
      } catch (err) {
        if (!(err instanceof GraphQLError) || !err.type) throw err;
        errors.push({ type: err.type, path: here, message: err.message });
        found = null;
      }
      if (found !== null && typeof found === 'object' && !field.selection) throw new GraphQLError(`Field '${field.name}' needs a selection`);
      const one = (x, i) => (x === null || !field.selection ? x : select(x, field.selection, i === undefined ? here : [...here, i]));
      out[field.alias] = Array.isArray(found) ? found.map(one) : one(found);
    }
    return out;
  };
  const data = select(ROOT[doc.kind], doc.selection, []);
  return errors.length ? { data, errors } : { data };
}

// ── Endpoint ─────────────────────────────────────────────────────────────────

function reply(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
  };
}

async function fetch(url, init = {}) {
  if (url !== ENDPOINT) throw new Error(`unexpected URL ${url}`);
  if (init.headers?.Authorization !== `Bearer ${SECRET}`) return reply(401, { message: 'Bad credentials' });
  if (!init.headers['User-Agent']) return reply(403, { message: 'Request forbidden by administrative rules. Please make sure your request has a User-Agent header.' });
  const { query, variables } = JSON.parse(init.body);
  try {
    const doc = parse(query);
    requests.push({ name: doc.name, query, variables });
    return reply(200, execute(doc, variables || {}));
  } catch (err) {
    if (err instanceof TimedOut) return reply(504, null);
    if (err instanceof GraphQLError) return reply(200, { errors: [{ message: err.message, type: err.type || undefined }] });
    throw err;
  }
}

/** Change a seeded issue for one test; reset() restores it. */
function patch(key, fields) {
  Object.assign(issues.find((i) => keyOf(i) === key), fields);
}

module.exports = {
  secret: SECRET,
  unknownKey: 'ada/app#99999',
  fetch,
  reply,
  reset,
  patch,
  /** The documents answered since the last reset(), to count them or check them against GitHub's schema. */
  requests: () => requests.slice(),
};
