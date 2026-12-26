/**
 * Where the page is, kept in the address after the #: the phone's own Back
 * gesture then does what it does in any app.
 */
let onRoute = () => {};
let depth = 0;

export const paths = {
  chats: () => '#/', projects: () => '#/projects',
  chat: tabId => `#/chat/${encodeURIComponent(tabId)}`,
  project: (id, part) => `#/project/${encodeURIComponent(id)}${part ? `/${part}` : ''}`,
  diff: (id, file) => `#/project/${encodeURIComponent(id)}/diff/${encodeURIComponent(file)}`,
  start: projectId => `#/new${projectId ? `/${encodeURIComponent(projectId)}` : ''}`,
};
export function parse(hash = location.hash) {
  const [name = '', ...rest] = hash.replace(/^#\/?/, '').split('/').map(part => { try { return decodeURIComponent(part); } catch { return part; } });
  if (name === 'chat' && rest[0]) return { name, tabId: rest[0] };
  if (name === 'project' && rest[0]) return rest[1] === 'diff' && rest[2] ? { name: 'diff', projectId: rest[0], file: rest[2] } : { name, projectId: rest[0], part: rest[1] === 'changes' ? 'changes' : 'chats' };
  if (name === 'new') return { name, projectId: rest[0] || null };
  return { name: name === 'projects' ? 'projects' : 'chats' };
}
export function go(hash, { instead = false } = {}) {
  if (hash === location.hash) return;
  if (instead) { history.replaceState({ depth }, '', hash); onRoute(parse()); return; }
  history.pushState({ depth: ++depth }, '', hash);
  onRoute(parse());
}
/** Back, or to `otherwise` when this page is where the user came in. */
export function back(otherwise = paths.chats()) { if (depth > 0) history.back(); else go(otherwise, { instead: true }); }

const closers = []; // open sheets, each one step of Back
/** @returns {() => void} closes it, as Back would */
export function layer(close) {
  closers.push(close);
  history.pushState({ depth: ++depth, sheet: true }, '', location.hash);
  return () => { if (closers.includes(close)) history.back(); };
}
export function start(fn) {
  onRoute = fn;
  history.replaceState({ depth: 0 }, '', location.hash || '#/');
  addEventListener('popstate', event => {
    depth = event.state?.depth ?? 0;
    const close = closers.pop();
    if (close) { close(); return; }
    onRoute(parse());
  });
  fn(parse());
}
