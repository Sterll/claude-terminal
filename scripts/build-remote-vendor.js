'use strict';
/**
 * The three libraries the phone page needs, in one file of `remote-ui/vendor/`.
 *
 * The page is served as it is, by the app and by the account's server, which
 * has no build step: so this file is committed. Run it again after changing
 * one of these packages (`npm run build:remote-vendor`); a test fails until
 * then.
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'remote-ui', 'vendor', 'markdown.js');
const LANGUAGES = ['bash', 'c', 'cpp', 'csharp', 'css', 'diff', 'dockerfile', 'go', 'ini', 'java', 'javascript', 'json', 'kotlin', 'lua', 'markdown', 'php', 'powershell', 'python', 'ruby', 'rust', 'sql', 'swift', 'typescript', 'xml', 'yaml'];

async function build() {
  const source = [
    "export { Marked } from 'marked';",
    "export { default as DOMPurify } from 'dompurify';",
    "import hljs from 'highlight.js/lib/core';",
    ...LANGUAGES.map((name, i) => `import l${i} from 'highlight.js/lib/languages/${name}'; hljs.registerLanguage('${name}', l${i});`),
    'export { hljs };',
  ].join('\n');
  const { outputFiles } = await esbuild.build({
    stdin: { contents: source, resolveDir: ROOT, loader: 'js' },
    bundle: true, format: 'esm', minify: true, target: ['safari16.4', 'chrome110', 'firefox115'], legalComments: 'inline', charset: 'utf8', write: false, logLevel: 'error',
  });
  return outputFiles[0].text.replace(/\r\n/g, '\n');
}

module.exports = { build, OUT };

if (require.main === module) build().then(text => { fs.writeFileSync(OUT, text); console.log(`${path.relative(ROOT, OUT)}: ${Math.round(text.length / 1024)} KB`); }, err => { console.error(err.message); process.exit(1); });
