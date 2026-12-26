'use strict';
/**
 * This computer's conversations, for the user's other computers and phones.
 *
 * For a computer it is off until the user allows it on this very machine
 * (`cloud-account.json`, which neither the renderer nor a sync can write): a
 * computer that may drive another can have Claude run anything on it. A phone
 * was linked one by one, for this and nothing else, so it needs no more than
 * that. `isAllowed` tells them apart by the guest's name.
 *
 * Only what is listed in OPERATIONS can be asked, and only about a chat tab
 * open here or a project registered here. A path is never taken from the other
 * side, nor given to it. A message goes through the tab itself, in the
 * renderer, exactly as if it had been typed there: its sleep, its compaction
 * and its queue are the tab's business, and the user sees it arrive.
 *
 * Opening a conversation that is being written gives its transcript, plus what
 * the transcript does not hold yet: the last messages are kept here as the
 * events that drew them, and those already written are left out by uuid.
 *
 * A conversation that went on in a new session, on a summary of the one before
 * (chat/contextHandoff.js), is one conversation: its history goes on into the
 * session before. A phone gets no image with the history nor as Claude reads
 * one, only that it is there, and asks for those it shows.
 */

const { isUserActionTool, cannotMessage } = require('../../shared/user-action');

const KEPT = 6; // messages kept as events, per session
const FORWARDED = new Set(['chat-message', 'chat-idle', 'chat-done', 'chat-error', 'chat-initializing',
  'chat-permission-request', 'chat-permission-resolved', 'chat-user-message', 'chat-prompt-suggestion']);
const MAX_TEXT = 1024 * 1024;
const MAX_ATTACHMENTS = 20;
const MAX_ASK_TEXT = 2000; // of each text of a request, in the list
const IMAGE_TRIES_MS = [0, 400, 1500]; // an image just read is written to the transcript a moment later
/** The session a conversation goes on from, named by its opening prompt. */
const CONTINUES = /<context-handoff previous-session="([A-Za-z0-9_-]+)"/;
const isPhone = guest => !guest.startsWith('pc:');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const refuse = (code, message) => Object.assign(new Error(message), { code });

/** What a tool is asked to do, short enough for a list. `cut` says something is missing. */
function shorten(value, state) {
  if (typeof value === 'string') { if (value.length <= MAX_ASK_TEXT) return value; state.cut = true; return value.slice(0, MAX_ASK_TEXT); }
  if (Array.isArray(value)) { if (value.length > 40) state.cut = true; return value.slice(0, 40).map(item => shorten(item, state)); }
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shorten(item, state)]));
  return value;
}

/** An event without the weight a phone would not show. */
function lighten(event) {
  const message = event.channel === 'chat-message' && event.data?.message;
  if (!message || message.type !== 'user') return event;
  const { tool_use_result: _whole, ...rest } = message;
  const content = message.message?.content;
  const light = part => (part?.type === 'image' ? { type: 'image' } : part?.type === 'tool_result' && Array.isArray(part.content) ? { ...part, content: part.content.map(light) } : part);
  return { ...event, data: { ...event.data, message: { ...rest, message: { ...message.message, content: Array.isArray(content) ? content.map(light) : content } } } };
}

/** Two text fragments of one block are one fragment, for whoever draws them. */
function foldDelta(events, data) {
  const event = data.message?.type === 'stream_event' && data.message.event;
  const last = events[events.length - 1]?.data?.message;
  const before = last?.type === 'stream_event' && last.event;
  if (!event || !before || event.type !== 'content_block_delta' || before.type !== 'content_block_delta') return false;
  if (event.index !== before.index || event.delta?.type !== before.delta?.type) return false;
  const field = { text_delta: 'text', thinking_delta: 'thinking', input_json_delta: 'partial_json' }[event.delta.type];
  if (!field) return false;
  // Rebuilt, not changed in place: the same object is on its way elsewhere.
  events[events.length - 1] = { channel: 'chat-message', data: { ...data, message: { ...last, event: { ...before, delta: { ...before.delta, [field]: before.delta[field] + event.delta[field] } } } } };
  return true;
}

/**
 * @param {object} deps
 * @param {object} deps.chat ChatService
 * @param {(projectPath: string, sessionId: string, options: object) => Promise<object>} deps.readHistory
 * @param {(projectPath: string, sessionId: string, toolUseId: string) => Promise<object>} deps.readToolOutput
 * @param {(projectPath: string, sessionId: string, which: object) => Promise<{ base64: string, mediaType: string }|null>} [deps.readImage]
 * @param {(projectPath: string, sessionId: string, agentCallId: string) => Promise<object>} [deps.readSubagent]
 * @param {(image: { base64: string, mediaType: string }) => { base64: string, mediaType: string }} [deps.shrinkImage] for a thumbnail
 * @param {() => Promise<{ id: string, name: string }[]>} deps.projects
 * @param {() => Promise<object>} [deps.about] this computer, for a phone
 * @param {object} [deps.operations] what can be asked about a project (peerProjects.js)
 * @param {(command: object) => Promise<any>} deps.command done by the renderer, which owns the tabs
 * @param {(guest: string, ev: string, data: any) => void} deps.emit
 * @param {() => string[]} deps.guests
 * @param {(guest: string) => boolean} deps.isAllowed
 * @param {(tabs: object[]) => void} [deps.onTabs] as a guest sees them, whenever they change
 */
function createPeerHost({ chat, readHistory, readToolOutput, readImage = async () => null, readSubagent = async () => ({ success: false }), shrinkImage = image => image, projects, about = async () => ({}), operations = {}, command, emit, guests, isAllowed, onTabs = () => {} }) {
  let tabs = new Map(); // tabId -> what the renderer says of it, paths included
  const watching = new Map(); // guest -> Set of tabIds
  const recent = new Map(); // sessionId -> { tabId, groups, asks, running }
  const before = new Map(); // tabId -> the sessions it went on from, as last read
  let unsubscribe = null;

  // ── What the transcript does not hold yet ──

  function record(channel, data) {
    const sessionId = data?.sessionId;
    if (!sessionId || !FORWARDED.has(channel)) return null;
    let entry = recent.get(sessionId);
    if (!entry) {
      const tabId = chat.sessions.get(sessionId)?.tabId;
      if (!tabId) return null; // an automation's, not a tab's
      recent.set(sessionId, entry = { tabId, groups: [], asks: new Map(), running: false });
    }
    const group = () => { const { groups } = entry; if (!groups.length) groups.push({ uuids: new Set(), events: [] }); return groups[groups.length - 1]; };
    const open = () => { entry.groups.push({ uuids: new Set(), events: [] }); if (entry.groups.length > KEPT) entry.groups.shift(); return group(); };
    if (channel === 'chat-user-message') {
      const own = open();
      if (data.uuid) own.uuids.add(data.uuid);
      own.events.push({ channel, data });
      entry.running = true;
    } else if (channel === 'chat-message') {
      const { message } = data;
      if (!message?.parent_tool_use_id) {
        const mine = message?.type === 'stream_event' && message.event?.type === 'message_start' ? open() : group();
        if ((message?.type === 'assistant' || message?.type === 'user') && message.uuid) mine.uuids.add(message.uuid);
        if (message?.type === 'result') entry.running = false; else if (message?.type === 'stream_event') entry.running = true;
        if (!foldDelta(mine.events, data)) mine.events.push({ channel, data });
      }
    } else if (channel === 'chat-permission-request') entry.asks.set(data.requestId, { channel, data });
    else if (channel === 'chat-permission-resolved') entry.asks.delete(data.requestId);
    else if (channel === 'chat-done' || channel === 'chat-error') { entry.running = false; entry.asks.clear(); }
    return entry.tabId;
  }

  function onEvent(channel, data) {
    if (channel === 'session:closed') { recent.delete(data?.sessionId); return; }
    const tabId = record(channel, data);
    if (!tabId) return;
    for (const [guest, open] of watching) {
      if (open.has(tabId) && isAllowed(guest)) emit(guest, 'chat', { tabId, ...(isPhone(guest) ? lighten({ channel, data }) : { channel, data }) });
    }
  }

  // ── Asked from elsewhere ──

  const tabOf = tabId => { const tab = tabs.get(tabId); if (!tab) throw refuse('no-tab', 'This conversation is no longer open there'); return tab; };
  /** The live session of a tab, null while it sleeps. */
  function sessionOf(tabId) {
    let found = null;
    for (const [id, session] of chat.sessions) if (session.tabId === tabId && !session._streamEnded) found = { id, session };
    return found;
  }
  const cliIdOf = tabId => sessionOf(tabId)?.session.sdkSessionId || tabs.get(tabId)?.cliSessionId || null;
  /** Without the paths: they mean nothing there, and are nobody's business. */
  const shown = ({ projectPath: _path, cliSessionId: _id, ...tab }) => ({ ...tab, asks: asksOf(tab.tabId) });
  /** What the tab waits on, to be read and answered without opening it. */
  function asksOf(tabId) {
    const live = sessionOf(tabId), asks = live && recent.get(live.id)?.asks;
    return [...(asks?.values() || [])].map(({ data }) => {
      const state = {};
      const input = shorten(data.input || {}, state);
      return { requestId: data.requestId, toolName: data.toolName, input, always: !data.matchedAskRule, ...state };
    });
  }
  const listed = () => [...tabs.values()].map(shown);

  async function historyOf(tabId, { limit, until } = {}) {
    const sessionId = cliIdOf(tabId), { projectPath } = tabOf(tabId);
    const empty = { success: true, messages: [], total: 0, truncated: false, contextTokens: 0, contextAt: 0 };
    if (!sessionId || !projectPath) return empty;
    const most = Math.min(Math.max(Number(limit) || 400, 1), 20_000), stop = typeof until === 'string' ? until : undefined;
    const read = (id, options) => readHistory(projectPath, id, options).catch(err => { console.warn('[Peer] History unreadable:', err.message); return null; });
    const last = await read(sessionId, { limit: most, until: stop });
    if (!last) return empty;
    const history = { ...empty, ...last, success: true }, sessions = [sessionId];
    while (!stop && !history.truncated) {
      const previous = CONTINUES.exec(history.messages.find(message => message.role === 'user')?.text || '')?.[1];
      if (!previous || sessions.includes(previous)) break;
      const room = most - history.messages.length;
      if (room <= 0) { history.truncated = true; break; }
      const older = await read(previous, { limit: room });
      if (!older?.messages.length) break; // deleted since
      sessions.push(previous);
      Object.assign(history, { messages: [...older.messages, ...history.messages], truncated: !!older.truncated });
    }
    if (sessions.length > 1) history.total = history.truncated ? null : history.messages.length;
    before.set(tabId, sessions.slice(1));
    return history;
  }
  /** The sessions something of this conversation may be in, the last one first. */
  function sessionsOf(tabId) {
    const current = cliIdOf(tabId);
    if (!current) throw refuse('invalid', 'This conversation has no history yet');
    return [current, ...(before.get(tabId) || [])];
  }
  /** What a guest is sent of a history: a phone asks for the images it shows. */
  const historyFor = (guest, history) => (!isPhone(guest) ? history : { ...history, messages: history.messages.map(message => (Array.isArray(message.images) ? { ...message, images: message.images.map(() => ({})) } : message)) });

  const content = ({ text, images, documents, mentions }) => {
    if (typeof text !== 'string' || text.length > MAX_TEXT) throw refuse('invalid', 'This message cannot be sent');
    const list = (value, keep) => (Array.isArray(value) ? value.slice(0, MAX_ATTACHMENTS).filter(keep) : []);
    const file = item => typeof item?.base64 === 'string' && typeof item.mediaType === 'string';
    return {
      text,
      images: list(images, file).map(({ base64, mediaType }) => ({ base64, mediaType })),
      documents: list(documents, file).map(({ base64, mediaType, name }) => ({ base64, mediaType, name: String(name || 'document.pdf').slice(0, 200) })),
      mentions: list(mentions, item => typeof item?.content === 'string').map(({ label, content: body }) => ({ label: String(label || '').slice(0, 200), content: body })),
    };
  };
  /** An answer read over there is no longer one to read here. */
  const seen = tabId => { command({ type: 'seen', tabId }).catch(() => {}); };
  const messageId = uuid => (/^[\w-]{8,64}$/.test(uuid || '') ? uuid : null);

  const OPERATIONS = {
    list: async () => ({ projects: await projects(), tabs: listed() }),
    about,
    ...operations,

    async open(guest, { tabId, limit }) {
      tabOf(tabId);
      const history = await historyOf(tabId, { limit });
      const tab = tabOf(tabId), live = sessionOf(tabId), entry = live && recent.get(live.id);
      // From here to the answer nothing waits, so no event falls in between.
      const events = [];
      if (entry) {
        const written = new Set(history.messages.map(message => message.uuid).filter(Boolean));
        const last = entry.groups[entry.groups.length - 1];
        // All up to the last one written is history. A prompt queued in the
        // middle of a turn never gets a line of its own there: drawn from its
        // event, it would come after what answered it.
        let from = 0;
        entry.groups.forEach((group, index) => {
          const whole = group.uuids.size > 0 && [...group.uuids].every(uuid => written.has(uuid));
          if (whole && !(group === last && entry.running && !group.events.some(ended))) from = index + 1;
        });
        const again = new Set();
        for (const group of entry.groups.slice(from)) {
          for (const uuid of group.uuids) again.add(uuid);
          events.push(...group.events);
        }
        // A message half written is drawn from its events, not twice.
        if (again.size) history.messages = history.messages.filter(message => !again.has(message.uuid));
        events.push(...entry.asks.values());
      }
      if (!watching.has(guest)) watching.set(guest, new Set());
      watching.get(guest).add(tabId);
      seen(tabId);
      return { tab: shown(tab), history: historyFor(guest, history), events: isPhone(guest) ? events.map(lighten) : events, running: entry ? entry.running : tab.column === 'working' };
    },
    async history(guest, { tabId, limit, until }) { return historyFor(guest, await historyOf(tabId, { limit, until })); },
    async 'tool-output'(_guest, { tabId, toolUseId, agentCallId }) {
      const { projectPath } = tabOf(tabId);
      if (typeof toolUseId !== 'string') throw refuse('invalid', 'No such output');
      let answer;
      for (const sessionId of sessionsOf(tabId)) {
        answer = await readToolOutput(projectPath, sessionId, toolUseId, typeof agentCallId === 'string' ? agentCallId : undefined);
        if (answer?.success) break;
      }
      return answer;
    },
    /** What a subagent did, by the Agent call that started it. */
    async subagent(_guest, { tabId, agentCallId }) {
      const { projectPath } = tabOf(tabId);
      if (typeof agentCallId !== 'string') throw refuse('invalid', 'No such subagent');
      let answer;
      for (const sessionId of sessionsOf(tabId)) {
        answer = await readSubagent(projectPath, sessionId, agentCallId);
        if (answer?.success) break;
      }
      return answer;
    },
    /** One image: the nth a tool returned, or the nth of a message. Small unless asked whole. */
    async image(_guest, { tabId, toolUseId, agentCallId, uuid, index, whole }) {
      const { projectPath } = tabOf(tabId), named = value => typeof value === 'string' && /^[\w-]{1,100}$/.test(value);
      if (!(named(toolUseId) || named(uuid))) throw refuse('invalid', 'No such image');
      const which = { ...(named(toolUseId) ? { toolUseId, ...(named(agentCallId) ? { agentCallId } : {}) } : { uuid }), index: Math.min(Math.max(Math.trunc(Number(index)) || 0, 0), 99) };
      for (const pause of IMAGE_TRIES_MS) {
        if (pause) await wait(pause);
        for (const sessionId of sessionsOf(tabId)) {
          const image = await readImage(projectPath, sessionId, which);
          if (image) return whole === true ? image : shrinkImage(image);
        }
      }
      throw refuse('no-image', 'This image is no longer in the history');
    },
    async leave(guest, { tabId }) { if (watching.get(guest)?.delete(tabId)) seen(tabId); },

    async send(_guest, { tabId, uuid, ...message }) { tabOf(tabId); return command({ type: 'send', tabId, uuid: messageId(uuid), ...content(message) }); },
    async start(_guest, { projectId, uuid, choices, ...message }) {
      if (!(await projects()).some(project => project.id === projectId)) throw refuse('no-project', 'This project is not on that computer');
      const picked = Object.fromEntries(['model', 'effort', 'mode'].map(kind => [kind, choices?.[kind]]).filter(([, value]) => typeof value === 'string' && value));
      return command({ type: 'start', projectId, uuid: messageId(uuid), choices: picked, ...content(message) });
    },
    async interrupt(_guest, { tabId }) { tabOf(tabId); return command({ type: 'interrupt', tabId }); },
    async answer(_guest, { tabId, requestId, result, images }) {
      tabOf(tabId);
      const asked = chat.pendingPermissions.get(requestId);
      // Only a prompt of the conversation on their screen.
      if (!asked || asked.sessionId !== sessionOf(tabId)?.id) return false;
      if (!result || !['allow', 'deny'].includes(result.behavior)) throw refuse('invalid', 'Not an answer');
      return chat.resolvePermission(requestId, result, { images });
    },
    /**
     * The same in the user's words: what to send back is put together here,
     * from the request itself, so a phone never repeats a command to allow it.
     */
    async decide(guest, { tabId, requestId, decision, answers, note, images }) {
      tabOf(tabId);
      const live = sessionOf(tabId), data = live && recent.get(live.id)?.asks.get(requestId)?.data;
      if (!data || !['allow', 'always', 'deny'].includes(decision)) return false;
      const said = typeof note === 'string' ? note.trim().slice(0, 20_000) : '';
      const action = isUserActionTool(data.toolName);
      if (decision === 'deny') {
        const message = action ? cannotMessage(said) : said || (data.toolName === 'ExitPlanMode' ? 'User rejected the plan' : 'User denied this action');
        return OPERATIONS.answer(guest, { tabId, requestId, result: { behavior: 'deny', message } });
      }
      const updatedInput = { ...data.input };
      if (data.toolName === 'AskUserQuestion') {
        if (!answers || typeof answers !== 'object') throw refuse('invalid', 'Not an answer');
        const texts = (data.input?.questions || []).map(({ question }) => [question, answers[question]]).filter(([, text]) => typeof text === 'string');
        updatedInput.answers = Object.fromEntries(texts);
      }
      if (action && said) updatedInput.note = said;
      const result = { behavior: 'allow', updatedInput };
      // As the desktop's "Always allow": what the CLI suggests, or this tool for the session.
      if (decision === 'always' && !data.matchedAskRule) {
        result.updatedPermissions = data.suggestions?.length ? data.suggestions : [{ type: 'addRules', rules: [{ toolName: data.toolName }], behavior: 'allow', destination: 'session' }];
      }
      return OPERATIONS.answer(guest, { tabId, requestId, result, images });
    },
    async close(_guest, { tabId }) { tabOf(tabId); return command({ type: 'close', tabId }); },
    async choose(_guest, { tabId, kind, value }) {
      tabOf(tabId);
      if (!['model', 'effort', 'mode'].includes(kind) || typeof value !== 'string') throw refuse('invalid', 'Not a choice');
      return command({ type: 'choose', tabId, kind, value });
    },
  };
  const ended = ({ data }) => data?.message?.type === 'stream_event' && data.message.event?.type === 'message_stop';

  return {
    start() { if (!unsubscribe) unsubscribe = chat.addEventListener(onEvent); },
    stop() { unsubscribe?.(); unsubscribe = null; watching.clear(); recent.clear(); },
    async request(guest, op, args) {
      if (!Object.prototype.hasOwnProperty.call(OPERATIONS, op)) throw refuse('unknown', 'This computer runs another version of the app');
      if (!isAllowed(guest)) throw refuse('not-allowed', 'This computer does not allow it');
      return OPERATIONS[op](guest, args);
    },
    /** The renderer's tabs, whenever they change. */
    setTabs(list) {
      tabs = new Map((Array.isArray(list) ? list : []).filter(tab => typeof tab?.tabId === 'string').map(tab => [tab.tabId, tab]));
      for (const tabId of before.keys()) if (!tabs.has(tabId)) before.delete(tabId);
      const now = listed();
      for (const guest of guests()) if (isAllowed(guest)) emit(guest, 'tabs', { tabs: now });
      onTabs(now);
    },
    /** The user allowed it, or took it back. */
    allowedChanged() {
      for (const guest of [...watching.keys()]) if (!isAllowed(guest)) watching.delete(guest);
      for (const guest of guests()) emit(guest, 'allowed', { allowed: isAllowed(guest) });
    },
    gone(guest) { watching.delete(guest); },
    openSessions: () => new Set([...tabs.keys()].map(cliIdOf).filter(Boolean)),
  };
}

module.exports = { createPeerHost };
