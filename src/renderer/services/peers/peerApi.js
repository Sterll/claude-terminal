/**
 * The `api` of a chat view whose conversation runs on another computer.
 *
 * The view (ChatView, option `peer`) is the one every tab uses. Only what is
 * written here reaches the other computer, or this one: any other call answers
 * "no", so a feature nobody taught about distance does nothing instead of
 * acting on a local file or session that happens to have the same name.
 *
 * The other computer answers `open` with the transcript, then the events the
 * transcript does not hold yet. What it sends meanwhile waits until the view
 * has drawn both, in order.
 */

'use strict';

/** The session id the view knows. The real one means nothing here. */
const VIEW_SESSION = 'peer';
const SMALLEST_PAGE = 25;

const LISTENERS = {
  onMessage: 'chat-message', onIdle: 'chat-idle', onDone: 'chat-done', onError: 'chat-error', onInitializing: 'chat-initializing',
  onPermissionRequest: 'chat-permission-request', onPermissionResolved: 'chat-permission-resolved', onPromptSuggestion: 'chat-prompt-suggestion',
};

/** What is not known answers no: a listener that never fires, a call that does not succeed. */
const refusal = name => (/^on[A-Z]/.test(name) ? () => () => {} : () => Promise.resolve({ success: false, error: 'Not available from another computer' }));
const closed = known => new Proxy(known, {
  // `then` must stay undefined, or awaiting the object would never end.
  get: (target, name) => (name in target ? target[name] : typeof name === 'string' && name !== 'then' ? refusal(name) : undefined),
});

/**
 * @param {object} deps
 * @param {string} deps.tabId the tab over there
 * @param {(op: string, args: object) => Promise<any>} deps.request rejects with a `code`
 * @param {(err: Error & { code?: string }) => string} deps.errorText
 * @param {(count: number) => string} deps.imagesText stands for images sent from over there
 * @param {object} deps.local this computer's own api, for what is about its screen
 * @param {() => void} deps.onReady the conversation is drawn
 * @param {(err: Error) => void} deps.onFailed it could not be opened
 */
function createPeerApi({ tabId, request, errorText, imagesText, local, onReady, onFailed }) {
  const listeners = new Map(); // channel -> Set of functions
  const sent = new Set(); // what this view drew itself, by uuid
  let opened = null; // the answer to `open`
  let ready = false;
  let waiting = [];

  const on = channel => fn => {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(fn);
    return () => listeners.get(channel).delete(fn);
  };

  function deliver(channel, data = {}) {
    let shown = data;
    if (channel === 'chat-user-message') {
      if (data.uuid && sent.has(data.uuid)) return;
      const count = Number(data.images) || 0;
      shown = { text: data.text || (count ? imagesText(count) : ''), images: [], uuid: data.uuid };
    } else if (channel === 'chat-error') {
      // Without its type: signing in again or changing account happens over there.
      shown = { error: data.error };
    }
    for (const fn of [...(listeners.get(channel) || [])]) {
      try { fn({ ...shown, sessionId: VIEW_SESSION }); } catch (err) { console.error('[Peer]', err); }
    }
  }

  const failed = err => deliver('chat-error', { error: errorText(err) });
  const choose = (kind, value) => request('choose', { tabId, kind, value }).then(() => ({ success: true }), err => ({ success: false, error: errorText(err) }));

  /** A transcript too heavy for one message is asked for again, shorter. */
  async function page(op, args) {
    for (let limit = args.limit; ; limit = Math.ceil(limit / 4)) {
      try { return await request(op, { ...args, tabId, limit }); }
      catch (err) { if (err.code !== 'too-large' || limit <= SMALLEST_PAGE) throw err; }
    }
  }

  const chat = closed({
    async loadHistory({ limit }) {
      if (opened) return page('history', { limit });
      const answer = await page('open', { limit });
      opened = answer;
      return { ...answer.history, success: true };
    },
    loadToolOutput: ({ toolUseId, agentCallId }) => request('tool-output', { tabId, toolUseId, agentCallId }).catch(err => ({ success: false, error: errorText(err) })),
    loadSubagentHistory: ({ agentCallId }) => request('subagent', { tabId, agentCallId }).catch(err => ({ success: false, error: errorText(err) })),
    loadToolImage: ({ toolUseId, agentCallId, index }) => request('image', { tabId, toolUseId, agentCallId, index, whole: true })
      .then(image => ({ success: true, image }), err => ({ success: false, error: errorText(err) })),
    async send({ text, images, documents, mentions, userMessageUuid: uuid }) {
      if (uuid) sent.add(uuid);
      // An error of the conversation, so the view stops showing a turn that never started.
      try { await request('send', { tabId, text, images, documents, mentions, uuid }); } catch (err) { failed(err); }
      return { success: true };
    },
    interrupt() { request('interrupt', { tabId }).catch(failed); },
    respondPermission: ({ requestId, result, images }) => request('answer', { tabId, requestId, result, images }),
    setModel: ({ model }) => choose('model', model),
    setEffort: ({ effort }) => choose('effort', effort),
    setPermissionMode: ({ mode }) => choose('mode', mode),
    close() {},
    // The menus' lists: which models exist does not depend on the computer.
    modelCatalog: (...args) => local.chat.modelCatalog(...args),
    ...Object.fromEntries(Object.entries(LISTENERS).map(([name, channel]) => [name, on(channel)])),
  });

  const namespaces = {
    chat,
    remote: closed({ onUserMessage: on('chat-user-message') }),
    dialog: closed({ openExternal: (...args) => local.dialog.openExternal(...args), saveFileDialog: (...args) => local.dialog.saveFileDialog(...args) }),
  };
  const api = new Proxy(namespaces, { get: (target, name) => (name in target ? target[name] : typeof name === 'string' && name !== 'then' ? closed({}) : undefined) });

  return {
    /** For ChatView's `peer` option. */
    peer: {
      api,
      sessionId: VIEW_SESSION,
      get running() { return !!opened?.running; },
      onReady() {
        for (const { channel, data } of opened?.events || []) deliver(channel, data);
        ready = true;
        for (const { channel, data } of waiting.splice(0)) deliver(channel, data);
        onReady();
      },
      onFailed,
    },
    /** An event of this conversation, from the other computer. */
    receive({ channel, data }) { if (ready) deliver(channel, data); else waiting.push({ channel, data }); },
  };
}

module.exports = { createPeerApi, VIEW_SESSION };
