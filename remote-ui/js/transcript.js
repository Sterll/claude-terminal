/**
 * A conversation as blocks to draw, from its saved history and then from what
 * the computer sends while it goes on. No DOM: conversation.js draws, this
 * says what changed.
 *
 * Blocks, in order:
 *   { kind: 'user', text, images, pdfs, uuid, from?, status? }  status: 'sending' | 'queued' | 'failed'
 *   { kind: 'text', text, live, aborted }
 *   { kind: 'tools', items: [{ id, name, input, state, output, ... }] }
 *   { kind: 'notice', icon, text, values }                  text: a key of the locales
 *   { kind: 'error', text }
 * What was sent during a turn stays below it until the computer reads it.
 * Tool calls and thoughts in a row are one block: a turn is what Claude says,
 * with what it did in between.
 * An image, of a message or returned by a tool, is { base64, mediaType } when
 * it is here, else { index }: its place, to ask the computer for it.
 */
const FRAME = /^\s*<([a-z][\w-]*)(?:\s[^>]*)?>([\s\S]*)<\/\1>\s*$/;
const NAME = /^\s*<[a-z][\w-]*[^>]*\sfrom="([^"]*)"/;
const OUTPUT_KEPT = 4000;
/** Where a conversation went on in a new session, on a summary (contextHandoff.js in the app). */
const SUMMARY = /<context-handoff previous-session="[^"]*"[^>]*>[\s\S]*<\/context-handoff>\s*$/;
const SUMMARY_ASKED = /^\s*<context-handoff-request[\s/>]/;
const COMPACTED_ALONE = /^\s*\/compact Automatic compaction:/; // idleCompact.js: its own notice follows
const imagesOf = list => list.map((image, index) => (image?.base64 ? { base64: image.base64, mediaType: image.mediaType } : { index }));
const places = count => Array.from({ length: Number(count) || 0 }, (_, index) => ({ index }));

export function createTranscript({ onChange = () => {} } = {}) {
  let blocks = [], serial = 0, running = false, prompt = null;
  let tools = new Map(); // tool use id -> { block, item }
  const asks = new Map(); // request id -> what is asked
  let stream = null; // the message being written: { id, parts: Map(index -> { block, item?, json }) }
  let known = new Set(); // uuids of the user's messages on screen

  const touch = block => { block.version = (block.version || 0) + 1; onChange(); };
  const isPending = block => block?.status === 'sending' || block?.status === 'queued';
  /** Where the turn is being written: above what still waits to be read. */
  function end() { let at = blocks.length; while (at && isPending(blocks[at - 1])) at--; return at; }
  const lastBlock = () => blocks[end() - 1];
  function add(block) {
    Object.assign(block, { id: `b${++serial}`, version: 0 });
    blocks.splice(isPending(block) ? blocks.length : end(), 0, block);
    onChange();
    return block;
  }
  function group() {
    const last = lastBlock();
    return last?.kind === 'tools' ? last : add({ kind: 'tools', items: [] });
  }
  function addItem(item, uuid) {
    const block = group();
    block.items.push(item);
    item.uuid = uuid;
    if (item.id) tools.set(item.id, { block, item });
    touch(block);
    return { block, item };
  }
  function addTool(id, name, input, uuid) {
    const there = tools.get(id);
    if (there) { there.item.input = input; there.item.uuid = uuid || there.item.uuid; touch(there.block); return there; }
    return addItem({ id, name, input: input || {}, state: 'running', output: null }, uuid);
  }
  function addUser({ text = '', images = [], pdfs = 0, uuid = null, status = null }) {
    if (uuid && known.has(uuid)) return null;
    if (uuid) known.add(uuid);
    if (COMPACTED_ALONE.test(text)) return null;
    if (SUMMARY_ASKED.test(text)) return add({ kind: 'notice', icon: 'compact', text: 'chat.summing' });
    if (SUMMARY.test(text)) {
      add({ kind: 'notice', icon: 'compact', text: 'chat.resumed' });
      text = text.replace(SUMMARY, '').trim();
      if (!text && !images.length && !pdfs) return null;
    }
    // What the CLI writes in the transcript when a turn is stopped.
    if (/^\[Request interrupted by user/.test(text)) return add({ kind: 'notice', icon: 'stop', text: 'chat.interrupted' });
    const frame = FRAME.exec(text);
    if (frame && frame[1] === 'question-answers') return add({ kind: 'user', text: readAnswers(frame[2]), images, pdfs, uuid, status });
    if (frame) return add({ kind: 'user', text: frame[2].trim(), images, pdfs, uuid, from: NAME.exec(text)?.[1] || frame[1].replace(/-/g, ' ') });
    return add({ kind: 'user', text, images, pdfs, uuid, status });
  }
  function readAnswers(body) {
    try { return Object.entries(JSON.parse(body)).map(([question, answer]) => `${question}\n${answer}`).join('\n\n'); } catch { return body.trim(); }
  }
  function finish(id, { output, failed = false, cut = false, length = 0, answers = null, images = [] }) {
    const there = tools.get(id);
    if (!there) return;
    Object.assign(there.item, { state: failed ? 'failed' : 'done', output: output ?? '', cut, length, answers, images });
    touch(there.block);
  }
  const contentText = content => (typeof content === 'string' ? content : Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : '');
  function finishFrom(part) {
    const text = contentText(part.content);
    finish(part.tool_use_id, { output: text.slice(0, OUTPUT_KEPT), cut: text.length > OUTPUT_KEPT, length: text.length, failed: part.is_error === true, images: Array.isArray(part.content) ? imagesOf(part.content.filter(entry => entry?.type === 'image').map(({ source }) => ({ base64: source?.data, mediaType: source?.media_type }))) : [] });
  }

  // ── The saved history ──

  function load({ messages = [] }, isRunning) {
    blocks = []; tools = new Map(); stream = null; known = new Set(); asks.clear(); prompt = null;
    for (const message of messages) {
      if (message.role === 'user') addUser({ text: message.typedText ?? message.text ?? '', images: Array.isArray(message.images) ? imagesOf(message.images) : [], pdfs: Number(message.documents) || 0, uuid: message.uuid });
      else if (message.role === 'assistant' && message.type === 'text') { if (message.text?.trim()) add({ kind: 'text', text: message.text, uuid: message.uuid, aborted: !!message.aborted }); }
      else if (message.role === 'assistant' && message.type === 'thinking') { if (message.text?.trim()) addItem({ name: 'Thought', input: {}, state: 'done', output: message.text }, message.uuid); }
      else if (message.role === 'assistant' && message.type === 'tool_use') addTool(message.toolUseId, message.toolName, message.toolInput, message.uuid);
      else if (message.role === 'tool_result') finish(message.toolUseId, { output: message.output, cut: !!message.outputTruncated, length: message.outputLength || 0, answers: message.answers || null, failed: message.isError === true, images: places(message.imageCount) });
      else if (message.role === 'notice') add({ kind: 'notice', icon: message.icon, text: message.icon === 'compact' ? 'chat.compacted' : null, plain: message.text });
      else if (message.role === 'error') add({ kind: 'error', text: message.text || '' });
    }
    // Nothing runs any more: a call without a result was cut short.
    if (!isRunning) settle();
    running = !!isRunning;
    onChange();
  }
  function settle() {
    for (const { block, item } of tools.values()) if (item.state === 'running') { item.state = 'stopped'; touch(block); }
    for (const block of blocks) if (block.live) { block.live = false; touch(block); }
    stream = null;
  }

  // ── As it goes ──

  function onStream(event) {
    if (event.type === 'message_start') { stream = { id: event.message?.id, parts: new Map() }; return; }
    if (!stream) return;
    if (event.type === 'content_block_start') {
      const part = event.content_block || {};
      if (part.type === 'text') stream.parts.set(event.index, { type: 'text', block: null, text: part.text || '' });
      else if (part.type === 'thinking') stream.parts.set(event.index, { type: 'thinking', ...addItem({ name: 'Thought', input: {}, state: 'running', output: '' }) });
      else if (part.type === 'tool_use') stream.parts.set(event.index, { type: 'tool_use', json: '', ...addTool(part.id, part.name, part.input) });
    } else if (event.type === 'content_block_delta') {
      const part = stream.parts.get(event.index), { delta } = event;
      if (!part) return;
      if (delta.type === 'text_delta') {
        part.text += delta.text;
        if (!part.block && part.text.trim()) part.block = add({ kind: 'text', text: '', live: true });
        if (part.block) { part.block.text = part.text; touch(part.block); }
      } else if (delta.type === 'thinking_delta') { part.item.output += delta.thinking; touch(part.block); }
      else if (delta.type === 'input_json_delta') part.json += delta.partial_json;
    } else if (event.type === 'content_block_stop') {
      const part = stream.parts.get(event.index);
      if (part?.type === 'text' && part.block) { part.block.live = false; touch(part.block); }
      if (part?.type === 'thinking') { part.item.state = 'done'; touch(part.block); }
      if (part?.type === 'tool_use' && part.json) { try { part.item.input = JSON.parse(part.json); touch(part.block); } catch { /* the whole message brings it */ } }
    }
  }
  /** The finished message repeats what was streamed: it settles those blocks rather than adding any. */
  function onAssistant({ message, uuid, supersedes }) {
    if (Array.isArray(supersedes) && supersedes.length) remove(new Set(supersedes));
    const streamed = stream && stream.id === message.id ? [...stream.parts.values()] : [];
    for (const part of message.content || []) {
      if (part.type === 'tool_use') { addTool(part.id, part.name, part.input, uuid); continue; }
      const text = part.type === 'text' ? part.text : part.type === 'thinking' ? part.thinking : '';
      const match = streamed.find(entry => entry.type === part.type && !entry.settled);
      if (match) match.settled = true;
      if (!text?.trim()) continue;
      if (part.type === 'text') {
        if (match?.block) { Object.assign(match.block, { text, live: false, uuid }); touch(match.block); } else add({ kind: 'text', text, uuid });
      } else if (match) { Object.assign(match.item, { output: text, state: 'done', uuid }); touch(match.block); } else addItem({ name: 'Thought', input: {}, state: 'done', output: text }, uuid);
    }
  }
  function remove(uuids) {
    blocks = blocks.filter(block => {
      if (block.kind !== 'tools') return !uuids.has(block.uuid);
      block.items = block.items.filter(item => !uuids.has(item.uuid));
      block.version++;
      return block.items.length > 0;
    });
    onChange();
  }
  function interrupted() {
    settle();
    const last = lastBlock();
    if (last?.text !== 'chat.interrupted') add({ kind: 'notice', icon: 'stop', text: 'chat.interrupted' });
  }
  function onResult(message) {
    running = false;
    const errors = (message.errors || []).map(String);
    if (message.subtype === 'error_max_turns') add({ kind: 'notice', icon: 'alert', text: 'chat.maxTurns' });
    else if (errors.length && errors.every(error => error.startsWith('[ede_diagnostic]'))) interrupted();
    else if (message.is_error) {
      const text = errors.join('\n') || (typeof message.result === 'string' ? message.result : '');
      const last = lastBlock();
      // An answer that is itself the error is already on screen.
      if (!(last?.kind === 'text' && last.text.trim() === text.trim())) add({ kind: 'error', text });
    }
    settle();
    onChange();
  }
  /** Where a message sent during a turn has got to: read at Claude's next step, or taken back before. */
  function onLifecycle({ command_uuid: uuid, state }) {
    const block = blocks.find(entry => entry.kind === 'user' && entry.uuid === uuid);
    if (!block || (state !== 'queued' && block.status !== 'queued')) return;
    if (state === 'cancelled') { blocks = blocks.filter(entry => entry !== block); known.delete(uuid); return; }
    block.status = state === 'queued' ? 'queued' : null;
    // Behind those already waiting, in the order they were sent
    if (state === 'queued') blocks = [...blocks.filter(entry => entry !== block), block];
    touch(block);
  }
  function onMessage(message) {
    if (!message || message.parent_tool_use_id) return; // a subagent's own: its call stands for it
    if (message.type === 'command_lifecycle') { onLifecycle(message); return; }
    if (message.type === 'stream_event') { running = true; onStream(message.event || {}); }
    else if (message.type === 'assistant') onAssistant(message);
    else if (message.type === 'user') { for (const part of Array.isArray(message.message?.content) ? message.message.content : []) if (part.type === 'tool_result') finishFrom(part); }
    else if (message.type === 'result') onResult(message);
    else if (message.type === 'system' && message.subtype === 'compact_boundary') add({ kind: 'notice', icon: 'compact', text: 'chat.compacted' });
  }

  const CHANNELS = {
    'chat-user-message'(data) {
      running = true; prompt = null;
      const mine = data.uuid && blocks.find(block => block.uuid === data.uuid && block.kind === 'user');
      if (!mine) { addUser({ text: data.text || '', images: places(data.images), pdfs: Number(data.documents) || 0, uuid: data.uuid }); return; }
      blocks.splice(blocks.indexOf(mine), 1);
      mine.status = null;
      if (SUMMARY.test(data.text || '')) add({ kind: 'notice', icon: 'compact', text: 'chat.resumed' });
      blocks.splice(end(), 0, mine);
      touch(mine);
    },
    'chat-message'(data) { onMessage(data.message); },
    'chat-initializing'() { running = true; },
    // The end of the turn before is told after the message that starts the next one.
    'chat-idle'() { if (lastBlock()?.kind === 'user') return; running = false; settle(); },
    'chat-done'() { running = false; asks.clear(); settle(); },
    'chat-error'(data) { running = false; asks.clear(); settle(); if (data.error) add({ kind: 'error', text: String(data.error) }); },
    'chat-permission-request'(data) { asks.set(data.requestId, data); },
    'chat-permission-resolved'(data) { asks.delete(data.requestId); },
    'chat-prompt-suggestion'(data) { prompt = data.suggestion || null; },
  };

  return {
    load,
    apply(channel, data = {}) { if (Object.prototype.hasOwnProperty.call(CHANNELS, channel)) { CHANNELS[channel](data); onChange(); } },
    /** Written here: on screen at once, confirmed when the computer says it has it. */
    sending(message) { running = true; prompt = null; return addUser({ ...message, status: 'sending' }); },
    status(uuid, status) {
      const block = blocks.find(entry => entry.uuid === uuid);
      if (block && !(status === 'queued' && block.status !== 'sending')) { block.status = status; touch(block); }
      if (status === 'failed' && !blocks.some(entry => entry.live)) running = false;
    },
    discard(uuid) { blocks = blocks.filter(block => block.uuid !== uuid); known.delete(uuid); onChange(); },
    settleAsk(id) { asks.delete(id); onChange(); },
    /** The whole result of one call, asked for by the user. */
    whole(id, output) { const there = tools.get(id); if (there) { Object.assign(there.item, { output, cut: false }); touch(there.block); } },
    get blocks() { return blocks; },
    get running() { return running; },
    get asks() { return [...asks.values()]; },
    get suggestion() { return prompt; },
    /** What the turn is doing now, for the line above the composer. */
    get doing() {
      if (!running) return null;
      const last = lastBlock();
      if (last?.kind === 'text' && last.live) return { key: 'chat.writing' };
      const item = last?.kind === 'tools' ? last.items[last.items.length - 1] : null;
      return item?.state === 'running' && item.name !== 'Thought' ? { key: 'chat.working', item } : { key: 'chat.thinking' };
    },
  };
}
