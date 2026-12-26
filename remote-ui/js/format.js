/** Dates, tool calls and diffs, in words. Pure, except for the language. */
import { t, language } from './i18n.js';

const DAY = 86_400_000;
const startOfDay = at => new Date(at).setHours(0, 0, 0, 0);

/** Short, for the end of a row. */
export function when(at, now = Date.now()) {
  if (!at) return '';
  const past = now - at;
  if (past < 60_000) return t('time.now');
  if (past < 3_600_000) return new Intl.NumberFormat(language, { style: 'unit', unit: 'minute', unitDisplay: 'short' }).format(Math.floor(past / 60_000));
  if (at >= startOfDay(now)) return new Date(at).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' });
  if (at >= startOfDay(now) - DAY) return t('time.yesterday');
  if (past < 6 * DAY) return new Date(at).toLocaleDateString(language, { weekday: 'short' });
  return new Date(at).toLocaleDateString(language, { day: 'numeric', month: 'short', ...(new Date(at).getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }) });
}
export function until(at, now = Date.now()) {
  const left = Date.parse(at) - now;
  if (!(left > 0)) return '';
  const relative = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
  return left < 3_600_000 ? relative.format(Math.ceil(left / 60_000), 'minute') : left < 2 * DAY ? relative.format(Math.round(left / 3_600_000), 'hour') : relative.format(Math.round(left / DAY), 'day');
}
export function period(at, now = Date.now()) {
  const today = startOfDay(now);
  return at >= today ? 'today' : at >= today - DAY ? 'yesterday' : at >= today - 6 * DAY ? 'week' : 'older';
}

const KINDS = {
  Bash: 'run', PowerShell: 'run', BashOutput: 'run', KillShell: 'run', Read: 'read', NotebookRead: 'read', Edit: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit', Write: 'write',
  Grep: 'search', Glob: 'search', LS: 'search', ToolSearch: 'search', WebFetch: 'web', WebSearch: 'web', Task: 'agent', Agent: 'agent', TodoWrite: 'todo', TaskCreate: 'todo', TaskUpdate: 'todo',
  ExitPlanMode: 'plan', EnterPlanMode: 'plan', AskUserQuestion: 'question', Thought: 'thought',
};
export const ICONS = { run: 'terminal', read: 'file', edit: 'edit', write: 'edit', search: 'search', web: 'globe', agent: 'agent', todo: 'list', plan: 'list', question: 'chats', thought: 'thought', other: 'tool' };
export const kindOf = name => KINDS[name] || 'other';
/** `mcp__my-server__do_thing` as a person would say it. */
export function toolName(name) {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name || '');
  return mcp ? `${mcp[1].replace(/^claude_ai_/, '').replace(/[_-]+/g, ' ')} · ${mcp[2].replace(/_/g, ' ')}` : String(name || '');
}
export const fileName = path => String(path || '').split(/[\\/]/).filter(Boolean).pop() || '';
const firstLine = text => String(text || '').trim().split('\n')[0].replace(/^#+\s*/, '');
/** French puts a space before these, which must not start a line. */
export const tidy = text => String(text || '').replace(/ ([?!:;»])/g, '\u00a0$1').replace(/« /g, '«\u00a0');

/** @returns {{ kind: string, verb: string, subject: string }} one line on a tool call */
export function describeTool(name, input = {}) {
  const kind = kindOf(name);
  const subject = {
    run: () => firstLine(input.description || input.command),
    read: () => fileName(input.file_path || input.notebook_path), edit: () => fileName(input.file_path || input.notebook_path), write: () => fileName(input.file_path),
    search: () => input.pattern || input.query || input.path, web: () => input.query || String(input.url || '').replace(/^https?:\/\//, ''),
    agent: () => firstLine(input.description || input.prompt), todo: () => firstLine(input.subject || ''), question: () => input.questions?.[0]?.question,
  }[kind];
  return { kind, verb: kind === 'other' ? toolName(name) : t(`tool.${kind}`), subject: String((subject ? subject() : firstLine(Object.values(input).find(value => typeof value === 'string'))) || '').slice(0, 200) };
}

/** Is it one of the app's own "the user has to do this" calls. */
export const isAction = name => /^mcp__.+__request_user_action$/.test(name || '');

/**
 * A unified diff as rows. Git's own headers go: the file is named above it.
 * @returns {{ type: 'add'|'del'|'same'|'hunk', text: string, line: number|null }[]}
 */
export function diffRows(text) {
  const rows = [];
  let before = 0, after = 0, inside = false;
  for (const line of String(text || '').split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunk) { before = +hunk[1]; after = +hunk[2]; inside = true; rows.push({ type: 'hunk', text: hunk[3].trim(), line: null }); continue; }
    if (!inside || line.startsWith('\\')) continue;
    if (line.startsWith('diff --git')) { inside = false; continue; }
    if (line[0] === '+') rows.push({ type: 'add', text: line.slice(1), line: after++ });
    else if (line[0] === '-') rows.push({ type: 'del', text: line.slice(1), line: before++ });
    else if (line[0] === ' ') { rows.push({ type: 'same', text: line.slice(1), line: after++ }); before++; }
  }
  return rows;
}
/** What an Edit or a Write is about to change, without line numbers: the call does not know them. */
export function editRows(name, input = {}) {
  const lines = (type, text) => (text ? String(text).replace(/\n$/, '').split('\n').map(line => ({ type, text: line, line: null })) : []);
  if (kindOf(name) === 'write') return lines('add', input.content);
  const edits = Array.isArray(input.edits) ? input.edits : [input];
  return edits.flatMap((edit, i) => [...(i ? [{ type: 'hunk', text: '', line: null }] : []), ...common(lines('del', edit.old_string), lines('add', edit.new_string ?? edit.new_source))]);
}
/** The lines both sides start and end with are context, not a change. */
function common(before, after) {
  let start = 0, end = 0;
  while (start < before.length && start < after.length && before[start].text === after[start].text) start++;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end].text === after[after.length - 1 - end].text) end++;
  const same = rows => rows.map(row => ({ ...row, type: 'same' }));
  return [...same(before.slice(0, start)), ...before.slice(start, before.length - end), ...after.slice(start, after.length - end), ...same(before.slice(before.length - end))];
}
