/** One conversation: what was said, what Claude does now, and what it waits for. */
import { h, icon, replace } from '../dom.js';
import { t } from '../i18n.js';
import { ask, state, tabOf, isOnline, errorText, onEvent } from '../store.js';
import { createTranscript } from '../transcript.js';
import { describeTool, editRows, ICONS, isAction, fileName } from '../format.js';
import { markdown } from '../markdown.js';
import { go, back, paths } from '../router.js';
import { topBar, iconButton, sheet, spinner, toast, busyButton } from '../ui.js';
import { picture } from './picture.js';
import { composer } from './composer.js';
import { askPanel } from './ask.js';
import { diffView } from './diff.js';

const PAGE = 200; // entries of the history, a tool call and its result being two
const NEAR_TOP = 900; // px from the start of what is loaded where the rest is asked for
const PINNED = 80; // px from the end that still count as the end
const outbox = new Map(); // uuid -> the message, until the computer has it
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : ([1e7] + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, c => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));

export function conversationView(root, { tabId }) {
  const transcript = createTranscript({ onChange: () => paintSoon() });
  const drawn = new Map(); // block id -> { el, version }
  const opened = new Set(); // cards the user unfolded, by block or tool id
  const lines = h('div.lines'), older = h('div.older'), scroll = h('main.scroll.talk', { tabIndex: -1 }, older, lines);
  const latest = h('button.latest', { hidden: true, 'aria-label': t('chat.latest'), onclick: () => { pinned = true; toEnd('smooth'); } }, icon('down'));
  const doing = h('div.doing', { role: 'status', hidden: true }), suggestion = h('div.suggestion', { hidden: true }), panel = h('div.dock');
  let ready = false, waitingEvents = [], limit = PAGE, truncated = false, pinned = true, queued = false, destroyed = false, docked = null, closed = false, left = false, reading = false, whole = false, loaded = 0;

  const write = composer({
    draft: tabId, projectId: () => tabOf(tabId)?.projectId || null,
    choices: () => tabOf(tabId)?.choices || state.about?.defaults || {},
    onPick: pick, onSend: message => { post(message); }, onStop: stop,
  });
  const title = topBar({ title: '', subtitle: h('p'), actions: [iconButton('more', t('common.more'), menu)] });
  root.append(title, scroll, h('footer.foot.chat-foot', null, latest, doing, suggestion, panel));

  // ── Drawing ──

  function drawTool(item, block) {
    const { kind, verb, subject } = describeTool(item.name, item.input);
    const key = item.id || `${block.id}:${block.items.indexOf(item)}`;
    const body = h('div.tool-body');
    const fillBody = () => {
      const parts = [];
      if (kind === 'thought') parts.push(h('div.thought', null, item.output));
      else {
        if (kind === 'run') parts.push(h('pre.ask-command', { tabIndex: 0 }, item.input.command || ''));
        else if (kind === 'edit' || kind === 'write') parts.push(h('p.ask-file', null, item.input.file_path || item.input.notebook_path || ''), diffView(editRows(item.name, item.input), { max: 400 }));
        else if (kind === 'question') parts.push(...answersOf(item));
        else if (item.input.plan) parts.push(markdown(item.input.plan));
        else if (isAction(item.name)) parts.push(item.input.title && h('strong', null, item.input.title), item.input.instructions && markdown(item.input.instructions));
        else if (kind === 'todo' && Array.isArray(item.input.todos)) parts.push(h('ul.todos', null, item.input.todos.map(todo => h(`li.${String(todo.status).replace(/\W/g, '')}`, null, todo.content))));
        else { const text = Object.entries(item.input).map(([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join('\n'); if (text) parts.push(h('pre.ask-command', { tabIndex: 0 }, text)); }
        if (kind !== 'question' && kind !== 'edit' && kind !== 'write' && item.output) parts.push(h('p.tool-label', null, t(item.cut ? 'tool.cut' : 'tool.output')), h('pre.output', { tabIndex: 0 }, item.output));
        else if (item.state === 'failed' && item.output) parts.push(h('pre.output.bad', { tabIndex: 0 }, item.output));
        if (item.cut && item.id) parts.push(busyButton('button.link', null, t('tool.whole'), async () => {
          try { const whole = await ask('tool-output', { tabId, toolUseId: item.id }); if (whole.success) transcript.whole(item.id, whole.output); else toast(t('tool.noOutput')); } catch (err) { toast(errorText(err), { bad: true }); }
        }));
      }
      replace(body, parts);
    };
    const el = h(`details.tool.${item.state}`, { open: opened.has(key), ontoggle: event => { if (event.target !== el) return; if (el.open) { opened.add(key); fillBody(); } else opened.delete(key); } },
      h('summary', null, icon(ICONS[kind]), h('span.tool-verb', null, verb), h('span.tool-subject', null, subject), item.state === 'running' ? h('i.spin') : item.state === 'failed' ? icon('alert') : null), body);
    if (el.open) fillBody();
    return el;
  }
  function answersOf(item) {
    return (item.input.questions || []).map(q => h('p.answered', null, h('span', null, q.question), h('strong', null, item.answers?.[q.question] || '')));
  }
  /** One line for all that was done between two things Claude said. */
  function drawTools(block) {
    const items = block.items.filter(item => item.name !== 'Thought' || item.output?.trim() || item.state === 'running');
    if (!items.length) return h('div', { hidden: true });
    if (items.length === 1) return h('div.tools.one', null, drawTool(items[0], block));
    const real = items.filter(item => item.name !== 'Thought'), failed = real.filter(item => item.state === 'failed').length;
    const now = [...items].reverse().find(item => item.state === 'running');
    const last = now || real[real.length - 1] || items[items.length - 1], { verb, subject } = describeTool(last.name, last.input);
    const head = [now ? h('i.spin') : icon(failed ? 'alert' : 'check'), h('span.tool-verb', null, real.length ? t('tools.count', { count: real.length }) : verb), h('span.tool-subject', null, now || real.length < 2 ? `${verb} ${subject}` : failed ? t('tools.failed', { count: failed }) : summary(real))];
    const el = h('details.tools', { open: opened.has(block.id), ontoggle: event => { if (event.target !== el) return; if (el.open) opened.add(block.id); else opened.delete(block.id); } }, h('summary', null, head), h('div.tools-list', null, items.map(item => drawTool(item, block))));
    return el;
  }
  /** What a tool returned to look at stays in view: nobody unfolds a list to find an image. */
  function withImages(block, el) {
    const shown = block.items.flatMap(item => (item.images || []).map((image, i) => picture({ tabId, toolUseId: item.id, index: i, image, name: fileName(item.input.file_path) || describeTool(item.name, item.input).subject || t('chat.image') })));
    return shown.length ? h('div.tools-seen', null, el, h('div.pictures', null, shown)) : el;
  }
  /** "Lire 3, Modifier": what kind of work it was. */
  function summary(items) {
    const counts = new Map();
    for (const item of items) { const { verb } = describeTool(item.name, item.input); counts.set(verb, (counts.get(verb) || 0) + 1); }
    return [...counts].map(([verb, count]) => (count > 1 ? `${verb} ${count}` : verb)).join(', ');
  }
  const DRAW = {
    user: block => h(`div.said${block.from ? '.from' : ''}`, null, block.from ? h('small', null, `${t('chat.fromSession')} · ${block.from}`) : null,
      block.images.length ? h('div.pictures', null, block.images.map((image, i) => picture({ tabId, uuid: block.uuid, index: i, image, name: t('chat.image') }))) : null,
      block.text ? h('div.bubble', null, block.text) : null, block.pdfs ? h('small', null, t('chat.pdfs', { count: block.pdfs })) : null,
      block.status === 'queued' && transcript.running ? h('small', null, t('chat.queued')) : null,
      block.status === 'failed' ? h('span.failed', null, t('chat.notSent'), h('button.link', { onclick: () => again(block) }, t('common.retry'))) : null),
    text: block => { const el = markdown(block.text, { live: block.live }); if (block.aborted) el.append(h('p.notice', null, t('chat.interrupted'))); return el; },
    tools: block => withImages(block, drawTools(block)),
    notice: block => (block.icon === 'command' && !block.text ? h('p.notice', null, block.plain) : h('p.notice', null, block.text ? t(block.text) : block.plain)),
    error: block => h('div.error', { role: 'alert' }, icon('alert'), h('div', null, h('strong', null, t('chat.error')), block.text ? h('p', null, block.text) : null)),
  };
  function paint() {
    queued = false;
    if (destroyed || !ready) return;
    const { blocks } = transcript, there = new Set();
    let at = lines.firstChild;
    for (const block of blocks) {
      there.add(block.id);
      let entry = drawn.get(block.id);
      if (!entry || entry.version !== block.version) {
        const el = DRAW[block.kind](block);
        el.classList.add('block');
        if (entry) { if (at === entry.el) at = el; entry.el.replaceWith(el); }
        drawn.set(block.id, entry = { el, version: block.version });
      }
      if (entry.el !== at) lines.insertBefore(entry.el, at); else at = at.nextSibling;
    }
    for (const [id, { el }] of drawn) if (!there.has(id)) { el.remove(); drawn.delete(id); }
    if (!blocks.length && !lines.firstChild) lines.append(h('p.none.first', null, t('chat.empty')));
    else if (blocks.length) lines.querySelector('.first')?.remove();
    replace(older, truncated ? busyButton('button.quiet.small', null, t('chat.older'), more) : null);
    paintFoot();
    if (pinned) toEnd();
  }
  function paintSoon() { if (!queued && ready) { queued = true; requestAnimationFrame(paint); } }

  function paintFoot() {
    const now = transcript.doing;
    doing.hidden = !now || transcript.asks.length > 0;
    if (now) { const tool = now.item && describeTool(now.item.name, now.item.input); replace(doing, h('i.pulse'), h('span', null, tool ? `${tool.verb} ${tool.subject}` : t(now.key))); }
    write.running = transcript.running;
    const item = transcript.asks[0], idea = !item && !transcript.running ? transcript.suggestion : null;
    suggestion.hidden = !idea;
    if (idea) replace(suggestion, h('button', { onclick: () => { suggestion.hidden = true; write.insert(idea); write.field.focus(); } }, idea));
    // What is there stays in place: taking a field out, even to put it back,
    // closes the keyboard on whoever types in it.
    const key = closed ? 'closed' : item ? `ask:${item.requestId}` : 'write';
    if (key === docked && panel.firstChild) return;
    docked = key;
    if (closed) { replace(panel, h('p.none', null, t('chat.closed'))); return; }
    replace(panel, item ? askPanel(tabId, item, () => { transcript.settleAsk(item.requestId); }) : write.el);
    write.fit();
  }
  const toEnd = (behavior = 'instant') => scroll.scrollTo({ top: scroll.scrollHeight, behavior });
  scroll.addEventListener('scroll', () => { pinned = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < PINNED; latest.hidden = pinned; if (!pinned && truncated && !whole && scroll.scrollTop < NEAR_TOP) more(); }, { passive: true });
  // The keyboard, a card or a longer message takes room: the end stays in view.
  const sizes = new ResizeObserver(() => { if (pinned) toEnd(); });
  sizes.observe(scroll); sizes.observe(lines);

  // ── Talking with the computer ──

  /** A transcript too heavy for one message is asked for again, shorter. */
  async function read(op, size) {
    for (let count = size; ; count = Math.ceil(count / 3)) {
      try { return await ask(op, { tabId, limit: count }); }
      catch (err) { if (err.code !== 'too-large' || count <= 10) throw err; }
    }
  }
  async function load() {
    waitingEvents = []; ready = false;
    if (!lines.childNodes.length) replace(older, spinner(t('chat.loading')));
    try {
      const answer = await read('open', limit);
      if (destroyed) return;
      whole = false;
      show(answer);
    } catch (err) {
      if (destroyed) return;
      if (err.code === 'no-tab') { closed = true; truncated = false; ready = true; replace(older); paintFoot(); return; }
      if (err.code === 'offline') return; // the banner says it, and it comes back by itself
      replace(older, h('p.none', null, errorText(err)), h('button.quiet', { onclick: load }, t('common.retry')));
    }
  }
  /** `still`: the line did not drop, so what was on its way still is. */
  function show({ history, events, running }, { still = false } = {}) {
    const mine = transcript.blocks.filter(block => block.status).map(block => ({ ...block }));
    drawn.clear(); replace(lines);
    truncated = !!history.truncated;
    transcript.load(history, running);
    for (const { channel, data } of [...events, ...waitingEvents]) transcript.apply(channel, data);
    // Not confirmed when the line dropped: the computer has it, or it never left.
    for (const { uuid: id, text, images, pdfs, status } of mine) {
      if (transcript.blocks.some(block => block.uuid === id)) outbox.delete(id);
      else if (still && status !== 'failed') { transcript.sending({ text, images, pdfs, uuid: id }); if (status === 'queued') transcript.status(id, status); }
      else if (outbox.has(id)) { transcript.sending({ text, images, pdfs, uuid: id }); transcript.status(id, 'failed'); }
    }
    ready = true; closed = false;
    paint();
    loaded = history.messages.length;
  }
  /** What came before, asked for as the user gets near it. The screen does not move under them. */
  async function more() {
    if (reading || !ready || !isOnline()) return;
    reading = true;
    pinned = false;
    const size = limit * 3;
    waitingEvents = []; ready = false;
    try {
      const answer = await read('open', size);
      if (destroyed) return;
      limit = size;
      // As much as one message carries: asking again would bring the same.
      whole = answer.history.messages.length <= loaded;
      const height = scroll.scrollHeight, top = scroll.scrollTop;
      show(answer, { still: true });
      scroll.scrollTop = top + scroll.scrollHeight - height;
    } catch (err) {
      if (destroyed) return;
      ready = true; whole = true; // the button is there to try again
      for (const { channel, data } of waitingEvents) transcript.apply(channel, data);
      paint();
      if (err.code !== 'offline') toast(errorText(err), { bad: true });
    } finally { reading = false; }
  }

  async function deliver(id, message) {
    transcript.status(id, 'sending');
    try {
      await ask('send', { tabId, uuid: id, ...message }, 60_000);
      outbox.delete(id);
      transcript.status(id, 'queued');
    } catch (err) { transcript.status(id, 'failed'); toast(errorText(err), { bad: true }); }
  }
  function post({ text, files }) {
    const id = uuid();
    const message = {
      text,
      images: files.filter(file => file.kind === 'image').map(({ base64, mediaType }) => ({ base64, mediaType })),
      documents: files.filter(file => file.kind === 'pdf').map(({ base64, mediaType, name }) => ({ base64, mediaType, name })),
    };
    outbox.set(id, message);
    pinned = true;
    transcript.sending({ text, images: message.images, pdfs: message.documents.length, uuid: id });
    deliver(id, message);
  }
  function again(block) { const message = outbox.get(block.uuid); if (message) deliver(block.uuid, message); }
  function stop() { ask('interrupt', { tabId }).catch(err => toast(errorText(err), { bad: true })); }
  function pick(kind, value) {
    const tab = tabOf(tabId);
    if (tab) tab.choices = { ...tab.choices, [kind]: value }; // the computer says it again in a moment
    ask('choose', { tabId, kind, value }).catch(err => toast(errorText(err), { bad: true }));
  }
  function menu() {
    const tab = tabOf(tabId);
    const { close } = sheet(tab?.name || '', () => h('div.rows', null,
      tab?.projectId ? h('button.row', { onclick: () => { close(); setTimeout(() => go(paths.project(tab.projectId, 'changes')), 60); } }, icon('branch'), h('span.row-main', null, h('strong', null, t('chat.changes')))) : null,
      h('button.row', { onclick: async () => {
        close();
        try { await ask('close', { tabId }); left = true; back(); } catch (err) { toast(err.code === 'pilot' ? t('chat.cannotClose') : errorText(err), { bad: true }); }
      } }, icon('close'), h('span.row-main', null, h('strong', null, t('chat.close')), h('span.row-place', null, t('chat.closeHint'))))));
  }

  const unlisten = onEvent((ev, data) => {
    if (ev === 'chat' && data.tabId === tabId) { if (ready) transcript.apply(data.channel, data.data); else waitingEvents.push(data); }
  });
  function update() {
    const tab = tabOf(tabId);
    if (tab) {
      title.querySelector('h1').textContent = tab.name || tab.projectName;
      title.querySelector('p').textContent = [tab.projectName, tab.topic].filter(Boolean).join(' · ');
      write.update();
    } else if (state.listed && isOnline() && ready && !closed && !left) { closed = true; paintFoot(); }
  }
  update();
  if (isOnline()) load(); else { replace(older, spinner(t('chat.loading'))); panel.append(write.el); docked = 'write'; write.fit(); }
  return {
    update, online: load,
    destroy() { destroyed = true; unlisten(); sizes.disconnect(); if (isOnline()) ask('leave', { tabId }).catch(() => {}); },
  };
}
