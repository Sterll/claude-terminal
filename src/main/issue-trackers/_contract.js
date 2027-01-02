/**
 * The issue tracker adapter contract.
 *
 * An adapter is one file, `src/main/issue-trackers/<id>.tracker.js`, found by
 * `_registry.js` the way `*.node.js` files are found by the workflow registry.
 * This module says what such a file must export and checks it when the
 * registry loads it. The full contract, with the reasons behind each rule, is
 * `design/issue-trackers.md`; the shapes an adapter returns are sanitised by
 * `src/shared/issue-trackers.js`.
 *
 * @typedef {object} TrackerDefinition
 * @property {string} id                 lower-case id, also the prefix of every ref (`linear:ENG-142`)
 * @property {string} name               display name, a proper noun, never translated
 * @property {TrackerAuth} auth
 * @property {TrackerCapabilities} capabilities
 * @property {(ctx: ClientContext) => TrackerClient} createClient  must not do any I/O
 * @property {TrackerRefs} refs
 * @property {() => string|null} [server]  for a provider that can be self-hosted: the address the
 *           app's settings give for it, null for the provider's own. Read when a connection is made
 *           and kept with it, so a key never follows the setting to another server
 *
 * @typedef {object} TrackerAuth
 * @property {'apiKey'} type
 * @property {string|(() => string)} [helpUrl]  the page where a key is created; a function when it
 *           depends on `server()`
 * @property {string} [hintKey]          i18n key of one line on the permissions the key needs
 * @property {() => Promise<string|null>} [appAccount]  the credential the app already holds for this
 *           provider, from a sign-in made elsewhere in it. Read in the main process only, and
 *           offered as a way to connect without typing a key
 *
 * @typedef {object} TrackerCapabilities
 * @property {boolean} priority          false: every issue reports `priority: null`
 * @property {boolean} labels
 * @property {boolean} estimate
 * @property {boolean} comments          the detail view reads comments
 * @property {boolean} [dueDate]         false: no issue has a due date, so none is offered as a sort
 * @property {string[]} write            subset of WRITE_FIELDS; empty means read-only
 *
 * @typedef {object} ClientContext
 * @property {string} secret             the connection's credential, from the OS keychain
 * @property {typeof fetch} fetch        always use this one, never the global: tests inject it
 * @property {string|null} [server]      the address `server()` gave when the connection was made
 *
 * @typedef {object} TrackerClient       every method is async and rejects with `err.code` in ERROR_CODES
 * @property {() => Promise<{ user: object, workspace: { id: string, name: string, url?: string } }>} whoAmI
 * @property {() => Promise<object>} metadata                    keys, people, states, labels, facets
 * @property {(query: object, cursor: string|null) => Promise<{ issues: object[], next: string|null }>} listIssues
 * @property {(key: string) => Promise<object>} getIssue        issue + description, comments, children;
 *           takes a key as people type it, in any case, and answers with its real spelling
 * @property {(key: string, patch: object) => Promise<object>} [updateIssue]  required when write has state/assignee/priority
 * @property {(key: string, body: string) => Promise<object>} [addComment]    required when write has comment
 * @property {(input: { title: string, description: string|null, containerId: string|null }) => Promise<object>} [createIssue]
 *           required when write has create; resolves to the new issue. With no containerId the
 *           adapter picks the only container there is, or rejects: it never guesses between several
 *
 * @typedef {object} TrackerRefs         pure functions, no network
 * @property {(text: string, knownKeys: string[], context?: { server: string|null }) => string[]} fromText
 * @property {(call: { name: string, input: any, result: any }) => Array<{ key: string, action: 'read'|'write'|'create' }>} [fromToolCall]
 */

'use strict';

const { WRITE_FIELDS, ERROR_CODES, isProviderId } = require('../../shared/issue-trackers');

const AUTH_TYPES = ['apiKey'];
const CAPABILITY_FLAGS = ['priority', 'labels', 'estimate', 'comments'];
/** Flags an adapter may leave out: absent means it has the thing. */
const OPTIONAL_FLAGS = ['dueDate'];
const BASE_CLIENT_METHODS = ['whoAmI', 'metadata', 'listIssues', 'getIssue'];

const isFn = (v) => typeof v === 'function';

/**
 * Everything wrong with an adapter module, as sentences. Empty means it may be
 * registered. Checked statically: nothing here calls into the adapter.
 *
 * @param {any} def
 * @returns {string[]}
 */
function validateTracker(def) {
  const problems = [];
  if (!def || typeof def !== 'object') return ['module does not export an object'];

  if (!isProviderId(def.id)) problems.push('id: expected lower-case letters, digits and dashes, 2 to 32 characters');
  if (typeof def.name !== 'string' || !def.name.trim()) problems.push('name: missing');

  if (!def.auth || !AUTH_TYPES.includes(def.auth.type)) {
    problems.push(`auth.type: expected one of ${AUTH_TYPES.join(', ')}`);
  } else {
    const { helpUrl, hintKey, appAccount } = def.auth;
    if (helpUrl != null && !isFn(helpUrl) && !/^https:\/\//.test(helpUrl)) problems.push('auth.helpUrl: must be an https URL');
    if (hintKey != null && !/^tickets\.[\w.]+$/.test(hintKey)) problems.push('auth.hintKey: expected an i18n key under "tickets."');
    if (appAccount != null && !isFn(appAccount)) problems.push('auth.appAccount: expected a function when present');
  }
  if (def.server != null && !isFn(def.server)) problems.push('server: expected a function when present');

  const caps = def.capabilities;
  if (!caps || typeof caps !== 'object') {
    problems.push('capabilities: missing');
  } else {
    for (const flag of CAPABILITY_FLAGS) {
      if (typeof caps[flag] !== 'boolean') problems.push(`capabilities.${flag}: expected a boolean`);
    }
    for (const flag of OPTIONAL_FLAGS) {
      if (caps[flag] !== undefined && typeof caps[flag] !== 'boolean') problems.push(`capabilities.${flag}: expected a boolean when present`);
    }
    if (!Array.isArray(caps.write)) {
      problems.push('capabilities.write: expected an array (empty for a read-only tracker)');
    } else {
      for (const field of caps.write) {
        if (!WRITE_FIELDS.includes(field)) problems.push(`capabilities.write: unknown field "${field}"`);
      }
      if (caps.write.includes('priority') && caps.priority !== true) {
        problems.push('capabilities.write: "priority" needs capabilities.priority');
      }
      if (caps.write.includes('comment') && caps.comments !== true) {
        problems.push('capabilities.write: "comment" needs capabilities.comments');
      }
    }
  }

  if (!isFn(def.createClient)) problems.push('createClient: expected a function');

  if (!def.refs || !isFn(def.refs.fromText)) problems.push('refs.fromText: expected a function');
  else if (def.refs.fromToolCall != null && !isFn(def.refs.fromToolCall)) {
    problems.push('refs.fromToolCall: expected a function when present');
  }

  return problems;
}

/**
 * The client methods an adapter has to implement, given what it declares
 * writable. A read-only tracker implements the four base methods only.
 *
 * @param {TrackerDefinition} def
 * @returns {string[]}
 */
function requiredClientMethods(def) {
  const write = def?.capabilities?.write || [];
  const methods = [...BASE_CLIENT_METHODS];
  if (write.some((f) => ['state', 'assignee', 'priority'].includes(f))) methods.push('updateIssue');
  if (write.includes('comment')) methods.push('addComment');
  if (write.includes('create')) methods.push('createIssue');
  return methods;
}

/** @returns {string[]} */
function validateClient(def, client) {
  if (!client || typeof client !== 'object') return ['createClient() did not return an object'];
  return requiredClientMethods(def)
    .filter((m) => !isFn(client[m]))
    .map((m) => `client.${m}: expected a function`);
}

/**
 * The error an adapter rejects with. `code` is what the UI branches on, so an
 * adapter maps its provider's failures onto ERROR_CODES rather than leaking
 * HTTP statuses or GraphQL error shapes into the app.
 *
 * @param {string} code one of ERROR_CODES
 * @param {string} message English, like every main-process error
 * @param {{ retryAfterMs?: number, cause?: unknown }} [extra]
 */
function trackerError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = ERROR_CODES.includes(code) ? code : 'PROVIDER';
  if (Number.isFinite(extra.retryAfterMs)) err.retryAfterMs = extra.retryAfterMs;
  if (extra.cause !== undefined) err.cause = extra.cause;
  return err;
}

module.exports = {
  AUTH_TYPES,
  CAPABILITY_FLAGS,
  OPTIONAL_FLAGS,
  validateTracker,
  requiredClientMethods,
  validateClient,
  trackerError,
};
