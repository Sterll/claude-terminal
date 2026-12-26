/**
 * The phone page's own modules, run in jsdom. They are native ES modules with
 * no build step, which Jest does not load: esbuild joins them first, in a
 * process of its own (it refuses to run inside jsdom).
 */
const { execFileSync } = require('child_process');
const path = require('path');

// The page has them, jsdom does not.
for (const name of ['TextEncoder', 'TextDecoder']) global[name] = global[name] || require('util')[name];

const ROOT = path.join(__dirname, '..', '..');
const PAGE = path.join(ROOT, 'remote-ui');
const bundles = new Map();

/** A fresh copy of a module and all it imports: `load('js/format.js')`. */
function load(entry, names = {}) {
  if (!bundles.has(entry)) {
    const build = `process.stdout.write(require('esbuild').buildSync({ entryPoints: [${JSON.stringify(path.join(PAGE, entry))}], bundle: true, format: 'cjs', write: false, logLevel: 'error' }).outputFiles[0].text)`;
    bundles.set(entry, execFileSync(process.execPath, ['-e', build], { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
  }
  const module = { exports: {} };
  new Function('module', 'exports', ...Object.keys(names), bundles.get(entry))(module, module.exports, ...Object.values(names));
  return module.exports;
}

const flush = async (turns = 20) => { for (let i = 0; i < turns; i++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); };

/** The whole page over the Wi-Fi line, with a computer whose answers are `answers[op]`. */
async function openPage({ answers = {}, hash = '', token = 'tok', language = 'en' } = {}) {
  const page = { asked: [], sockets: [], listeners: [], get socket() { return page.sockets.at(-1); } };
  class Socket {
    constructor(url) { this.url = url; this.readyState = 0; page.sockets.push(this); }
    send(text) {
      const { type, data } = JSON.parse(text);
      if (type !== 'ask') { page.pinged = true; return; }
      page.asked.push(data);
      const answer = answers[data.op];
      Promise.resolve().then(() => (typeof answer === 'function' ? answer(data.args) : answer)).then(
        result => this.say('answer', { id: data.id, ok: true, result: result ?? null }),
        err => this.say('answer', { id: data.id, ok: false, code: err.code, error: err.message }));
    }
    close() { this.readyState = 3; }
    say(type, data) { this.onmessage?.({ data: JSON.stringify({ type, data }) }); }
    drop(code = 1006) { this.readyState = 3; this.onclose({ code }); }
    hello(more = {}) { this.readyState = 1; this.say('hello', { version: 2, computer: 'OFFICE', models: [{ value: 'claude-opus-5-6', name: 'Opus 5.6', efforts: ['low', 'high'] }], modes: ['default', 'plan'], defaults: { model: 'claude-opus-5-6', effort: 'high', mode: 'default' }, usage: [], ...more }); }
  }
  localStorage.clear();
  if (token) localStorage.setItem('ct-lan', token);
  localStorage.setItem('ct-language', language);
  document.head.innerHTML = '<meta name="theme-color" content="">';
  document.body.innerHTML = '<div id="app"></div>';
  window.history.replaceState(null, '', `/${hash}`);
  for (const target of [window, document]) {
    const add = target.addEventListener;
    page.listeners.push(() => { target.addEventListener = add; });
    target.addEventListener = function (type, fn, options) { page.listeners.push(() => target.removeEventListener(type, fn, options)); return add.call(target, type, fn, options); };
  }
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  global.ResizeObserver = window.ResizeObserver = class { observe() {} disconnect() {} };
  Element.prototype.scrollTo = function () {};
  global.fetch = window.fetch = page.fetch = jest.fn(async () => ({ ok: true, json: async () => ({}) }));
  load('js/main.js', { WebSocket: Socket });
  await flush();
  Object.assign(page, {
    event: (ev, data) => page.socket.say('event', { ev, data }),
    close() { for (const undo of page.listeners.reverse()) undo(); },
  });
  return page;
}

module.exports = { ROOT, PAGE, load, flush, openPage };
