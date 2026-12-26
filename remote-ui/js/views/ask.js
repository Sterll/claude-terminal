/**
 * What Claude is waiting for, and the way to answer it: a permission, a
 * question, a plan, or something only the user can do. The same card at the
 * foot of a conversation and, smaller, in the list of conversations.
 */
import { h, icon, replace } from '../dom.js';
import { t } from '../i18n.js';
import { ask as request, errorText } from '../store.js';
import { describeTool, kindOf, toolName, editRows, isAction, ICONS, tidy } from '../format.js';
import { markdown } from '../markdown.js';
import { toast, grow, busyButton } from '../ui.js';
import { diffView } from './diff.js';

const isEdit = name => ['edit', 'write'].includes(kindOf(name));
export function askTitle({ toolName: name }) {
  if (name === 'AskUserQuestion') return t('ask.question');
  if (name === 'ExitPlanMode' || name === 'EnterPlanMode') return t('ask.plan');
  if (isAction(name)) return t('ask.action');
  const key = { run: 'ask.command', edit: 'ask.edit', write: 'ask.write', read: 'ask.read', web: 'ask.web' }[kindOf(name)];
  return key ? t(key) : t('ask.tool', { tool: toolName(name) });
}

/** Sends the decision. The computer builds the real answer from its own copy of the request. */
async function decide(tabId, item, decision, more = {}) {
  try {
    const taken = await request('decide', { tabId, requestId: item.requestId, decision, ...more });
    if (!taken) toast(t('ask.gone'));
    return true;
  } catch (err) { toast(errorText(err), { bad: true }); return false; }
}
const noteField = (placeholder, rows = 1) => { const field = h('textarea.field', { rows, placeholder, 'aria-label': placeholder, maxLength: 10_000 }); grow(field, 140); return field; };

/** The request itself: what would be run, changed, opened. */
function detailOf({ toolName: name, input = {} }) {
  const parts = [];
  if (input.description && kindOf(name) === 'run') parts.push(h('p.ask-why', null, input.description));
  if (kindOf(name) === 'run') parts.push(h('pre.ask-command', { tabIndex: 0 }, input.command || ''));
  else if (isEdit(name)) parts.push(h('p.ask-file', null, icon('file'), input.file_path || input.notebook_path || ''), diffView(editRows(name, input), { max: 200 }));
  else {
    const entries = Object.entries(input).filter(([, value]) => value !== null && value !== undefined && value !== '');
    if (entries.length) parts.push(h('dl.ask-input', { tabIndex: 0 }, entries.map(([key, value]) => [h('dt', null, key), h('dd', null, typeof value === 'string' ? value : JSON.stringify(value, null, 1))])));
  }
  return parts;
}

// ── In a conversation ──

function permission(tabId, item, settled) {
  const act = (decision, more) => async () => { if (await decide(tabId, item, decision, more?.())) settled(); };
  const foot = h('div.ask-foot');
  const choices = () => replace(foot,
    h('div.ask-buttons', null, h('button.quiet', { onclick: refuse }, t('ask.deny')), busyButton('button.primary', null, t('ask.allow'), act('allow'))),
    item.always === false || item.matchedAskRule ? null : busyButton('button.link', null, t('ask.always'), act('always')));
  const refuse = () => {
    const why = noteField(t('ask.whyDeny'));
    replace(foot, why, h('div.ask-buttons', null, h('button.quiet', { onclick: choices }, t('common.back')), busyButton('button.danger', null, t('ask.denySend'), act('deny', () => ({ note: why.value })))));
    why.focus();
  };
  choices();
  return [h('div.ask-scroll', null, detailOf(item)), foot];
}

function plan(tabId, item, settled) {
  const foot = h('div.ask-foot');
  const choices = () => replace(foot, h('div.ask-buttons', null, h('button.quiet', { onclick: change }, t('ask.change')), busyButton('button.primary', null, t('ask.approve'), async () => { if (await decide(tabId, item, 'allow')) settled(); })));
  const change = () => {
    const what = noteField(t('ask.whatChange'), 2);
    replace(foot, what, h('div.ask-buttons', null, h('button.quiet', { onclick: choices }, t('common.back')), busyButton('button.primary', null, t('ask.sendChange'), async () => { if (await decide(tabId, item, 'deny', { note: what.value })) settled(); })));
    what.focus();
  };
  choices();
  return [h('div.ask-scroll.long', { tabIndex: 0 }, item.input?.plan ? markdown(item.input.plan) : null), foot];
}

function action(tabId, item, settled) {
  const { title, instructions } = item.input || {};
  const note = noteField(t('ask.note'));
  const act = decision => async () => { if (await decide(tabId, item, decision, { note: note.value })) settled(); };
  return [
    h('div.ask-scroll.long', { tabIndex: 0 }, title && h('h3', null, title), instructions && markdown(instructions)),
    h('div.ask-foot', null, note, h('div.ask-buttons', null, busyButton('button.quiet', null, t('ask.cannot'), act('deny')), busyButton('button.primary', null, t('ask.did'), act('allow')))),
  ];
}

/** One question at a time, each keeping what was picked when one goes back to it. */
function questions(tabId, item, settled) {
  const list = item.input?.questions || [];
  const given = list.map(() => ({ picked: new Set(), other: '' }));
  const box = h('div.ask-questions');
  const answerOf = i => given[i].other.trim() || [...given[i].picked].join(', ');
  const show = i => {
    const q = list[i], mine = given[i], last = i === list.length - 1;
    const next = busyButton('button.primary', null, last ? t('ask.send') : t('ask.next'), async () => {
      if (!last) { show(i + 1); return; }
      const answers = Object.fromEntries(list.map((entry, n) => [entry.question, answerOf(n)]));
      if (await decide(tabId, item, 'allow', { answers })) settled();
    });
    const check = () => { next.disabled = !answerOf(i); };
    const other = noteField(t('ask.other'));
    other.value = mine.other;
    const preview = h('div.ask-preview');
    const options = (q.options || []).map(option => h('button.option', {
      role: q.multiSelect ? 'checkbox' : 'radio', onclick: () => {
        if (q.multiSelect) { if (!mine.picked.delete(option.label)) mine.picked.add(option.label); } else mine.picked = new Set([option.label]);
        mine.other = ''; other.value = '';
        paint();
      },
    }, h('span.option-mark'), h('span.option-text', null, h('strong', null, option.label), option.description && h('small', null, option.description))));
    const paint = () => {
      options.forEach((el, n) => el.setAttribute('aria-checked', String(mine.picked.has(q.options[n].label))));
      const shown = (q.options || []).find(option => mine.picked.has(option.label) && option.preview);
      replace(preview, shown ? markdown(`\`\`\`\n${shown.preview}\n\`\`\``) : null);
      check();
    };
    other.addEventListener('input', () => { mine.other = other.value; if (other.value) { mine.picked.clear(); } paint(); });
    replace(box,
      h('div.ask-scroll.long', null,
        list.length > 1 ? h('p.ask-step', null, t('ask.step', { n: i + 1, total: list.length })) : null,
        h('p.ask-question', null, tidy(q.question)), q.multiSelect ? h('p.ask-step', null, t('ask.several')) : null,
        h('div.options', { role: q.multiSelect ? 'group' : 'radiogroup', 'aria-label': q.question }, options), preview, other),
      h('div.ask-foot', null, h('div.ask-buttons', null, i > 0 ? h('button.quiet', { onclick: () => show(i - 1) }, t('ask.previous')) : null, next)));
    paint();
  };
  if (list.length) show(0);
  return [box];
}

/** @returns {HTMLElement} the card that takes the composer's place until it is answered */
export function askPanel(tabId, item, settled) {
  const build = item.toolName === 'AskUserQuestion' ? questions : item.toolName === 'ExitPlanMode' || item.toolName === 'EnterPlanMode' ? plan : isAction(item.toolName) ? action : permission;
  return h('section.ask', { 'aria-label': askTitle(item) }, h('h2.ask-title', null, askTitle(item)), build(tabId, item, settled));
}

// ── In the list ──

/** The short form: enough to decide without opening, or the way in when it is not. */
export function askBrief(tab, open) {
  const item = tab.asks?.[0];
  if (!item) {
    const title = tab.reason === 'error' || tab.reason === 'report' || tab.reason === 'due' || tab.reason === 'question' || tab.reason === 'plan' || tab.reason === 'permission' || tab.reason === 'action' ? t(`ask.${tab.reason}`) : t('ask.input');
    return [h('p.brief-title', null, title), tab.detail && h('p.brief-text', null, tab.detail), h('div.ask-buttons', null, h('button.quiet', { onclick: open }, t('home.open')))];
  }
  const { input = {} } = item;
  const act = (decision, more) => async () => { await decide(tab.tabId, item, decision, more); };
  const title = h('p.brief-title', null, askTitle(item));
  if (item.toolName === 'AskUserQuestion') {
    const [only, ...others] = input.questions || [];
    const quick = only && !others.length && !item.cut && !only.multiSelect && only.options?.length <= 4 && !only.options.some(option => option.preview);
    return [title, h('p.brief-question', null, tidy(only?.question)), quick
      ? h('div.brief-options', null, only.options.map(option => busyButton('button.quiet', null, option.label, act('allow', { answers: { [only.question]: option.label } }))), h('button.link', { onclick: open }, t('ask.other')))
      : h('div.ask-buttons', null, h('button.primary', { onclick: open }, t('home.answer')))];
  }
  if (item.toolName === 'ExitPlanMode' || item.toolName === 'EnterPlanMode') return [title, h('div.ask-buttons', null, h('button.primary', { onclick: open }, t('home.readPlan')))];
  if (isAction(item.toolName)) return [title, h('p.brief-question', null, tidy(input.title)), h('div.ask-buttons', null, h('button.primary', { onclick: open }, t('home.open')))];
  const { subject } = describeTool(item.toolName, input);
  const what = kindOf(item.toolName) === 'run' ? h('pre.ask-command.small', null, input.command) : subject && h('p.brief-text', null, icon(ICONS[kindOf(item.toolName)]), subject);
  // Never a button to allow what is not all on screen.
  const whole = kindOf(item.toolName) === 'run' ? !item.cut && String(input.command || '').length < 400 : false;
  return [title, what, h('div.ask-buttons', null,
    busyButton('button.quiet', null, t('ask.deny'), act('deny')),
    whole ? busyButton('button.primary', null, t('ask.allow'), act('allow')) : h('button.primary', { onclick: open }, t('home.showAll')))];
}
