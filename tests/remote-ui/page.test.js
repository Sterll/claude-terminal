/**
 * What the page is made of. It is served as it is, by the app and by the
 * account's server: nothing else would notice a missing file, a text left out
 * of a language, or a policy that drifted.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ROOT, PAGE, load } = require('./harness');

const read = name => fs.readFileSync(path.join(PAGE, name), 'utf8');
const html = read('index.html');
const walk = dir => fs.readdirSync(path.join(PAGE, dir), { withFileTypes: true }).flatMap(entry => (entry.isDirectory() ? walk(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]));
const modules = walk('js');
const code = modules.filter(name => !name.includes('/locales/')).map(read).join('\n');

describe('the policy', () => {
  const parse = text => Object.fromEntries(text.split(';').map(part => part.trim().split(/\s+/)).filter(([name]) => name).map(([name, ...sources]) => [name, sources]));
  const meta = parse(/http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1]);
  const header = parse([...fs.readFileSync(path.join(ROOT, 'src/main/services/RemoteServer.js'), 'utf8').matchAll(/^\s*"([a-z-]+ [^"]*)",$/gm)].map(match => match[1]).join(';'));

  test('nothing inline, nothing from elsewhere', () => {
    expect(meta['script-src']).toEqual(["'self'"]); expect(meta['style-src']).toEqual(["'self'"]);
    expect(meta['object-src']).toEqual(["'none'"]); expect(meta['base-uri']).toEqual(["'none'"]);
    expect(html).not.toMatch(/\son[a-z]+=|\sstyle=|<style|<script(?![^>]*\ssrc=)/i);
  });
  test('the header is the same, plus the one rule a browser only takes from a header', () => {
    expect(header).toEqual({ ...meta, 'frame-ancestors': ["'none'"] });
  });
});

describe('the files', () => {
  test('all that is named exists', () => {
    const named = [...html.matchAll(/(?:href|src)="\/([^"]+)"/g), ...read('sw.js').matchAll(/'\/([\w./-]+\.\w+)'/g)].map(match => match[1]);
    named.push(...JSON.parse(read('manifest.json')).icons.map(icon => icon.src.replace(/^\//, '')));
    for (const name of named) expect([name, fs.existsSync(path.join(PAGE, name))]).toEqual([name, true]);
  });
  test('every module is asked for at once, not one after the other', () => {
    const preloaded = [...html.matchAll(/rel="modulepreload" href="\/([^"]+)"/g)].map(match => match[1]).filter(name => name.startsWith('js/'));
    const needed = modules.filter(name => name !== 'js/main.js' && (!name.includes('/locales/') || name === 'js/locales/en.js'));
    expect(preloaded.filter(name => name !== 'js/main.js').sort()).toEqual(needed.sort());
  });
  test('the libraries are those of package.json (npm run build:remote-vendor)', () => {
    const fresh = execFileSync(process.execPath, ['-e', "require('./scripts/build-remote-vendor').build().then(text => process.stdout.write(text))"], { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    expect(read('vendor/markdown.js').replace(/\r\n/g, '\n') === fresh).toBe(true);
  });
});

describe('the texts', () => {
  const texts = Object.fromEntries(['en', 'fr', 'es', 'pt-BR', 'id', 'zh-CN'].map(name => [name, load(`js/locales/${name}.js`).default]));

  test.each(Object.keys(texts))('%s says everything English says, with the same blanks to fill', name => {
    expect(Object.keys(texts[name]).sort()).toEqual(Object.keys(texts.en).sort());
    const blanks = text => (text.match(/\{\w+\}/g) || []).sort().join();
    for (const [key, text] of Object.entries(texts[name])) {
      if (!key.endsWith('.one')) expect([key, blanks(text)]).toEqual([key, blanks(texts.en[key])]);
      expect([key, /[\u2013\u2014]/.test(text)]).toEqual([key, false]);
    }
  });
  test('every text the page asks for exists, and none is left over', () => {
    const asked = new Set([...code.matchAll(/'([a-z]+\.[\w.]+)'/gi)].map(match => match[1]));
    const families = [...code.matchAll(/`([a-z]+\.)\$\{/gi)].map(match => match[1]);
    const plain = key => key.replace(/\.(one|other)$/, '');
    for (const [, key] of code.matchAll(/\bt\('([^']+)'/g)) expect([key, key in texts.en || `${key}.other` in texts.en]).toEqual([key, true]);
    expect(Object.keys(texts.en).filter(key => !asked.has(key) && !asked.has(plain(key)) && !families.some(family => key.startsWith(family)))).toEqual([]);
  });
});
