const { load } = require('./harness');

const format = load('js/format.js');
const { detect } = load('js/i18n.js');
const { readable, contrast } = (() => { window.matchMedia = () => ({ matches: false, addEventListener() {} }); return load('js/look.js'); })();

test('a time is as short as it can be', () => {
  const now = new Date(2026, 11, 26, 15, 0).getTime(), ago = ms => format.when(now - ms, now);
  expect(ago(5000)).toBe('just now'); expect(ago(12 * 60_000)).toBe('12 min');
  expect(ago(3 * 3_600_000)).toMatch(/12:00/); expect(ago(24 * 3_600_000)).toBe('Yesterday');
  expect(ago(3 * 86_400_000)).toBe('Wed'); expect(ago(400 * 86_400_000)).toMatch(/2025/);
  expect(format.when(0)).toBe('');
  expect(format.period(now - 1000, now)).toBe('today'); expect(format.period(now - 30 * 86_400_000, now)).toBe('older');
});

test('git\'s diff becomes numbered rows, without its headers', () => {
  const rows = format.diffRows('diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@ -3,2 +3,3 @@ fn()\n same\n-old\n+new\n+--- not a header\n\\ No newline at end of file');
  expect(rows).toEqual([
    { type: 'hunk', text: 'fn()', line: null }, { type: 'same', text: 'same', line: 3 }, { type: 'del', text: 'old', line: 4 },
    { type: 'add', text: 'new', line: 4 }, { type: 'add', text: '--- not a header', line: 5 },
  ]);
  expect(format.diffRows('')).toEqual([]);
});

test('an edit shows what changes, and the lines around it as they are', () => {
  expect(format.editRows('Edit', { old_string: 'a\nb\nc', new_string: 'a\nB\nc' }).map(row => `${row.type} ${row.text}`)).toEqual(['same a', 'del b', 'add B', 'same c']);
  expect(format.editRows('Write', { content: 'x\ny\n' }).map(row => row.type)).toEqual(['add', 'add']);
});

test('a tool call in one line', () => {
  expect(format.describeTool('Read', { file_path: 'C:\\code\\site\\index.js' })).toMatchObject({ kind: 'read', subject: 'index.js' });
  expect(format.describeTool('Bash', { command: 'npm test\nmore', description: '' }).subject).toBe('npm test');
  expect(format.describeTool('mcp__claude_ai_Gmail__search_threads', { query: 'invoice' })).toEqual({ kind: 'other', verb: 'Gmail · search threads', subject: 'invoice' });
  expect(format.describeTool('Unknown')).toEqual({ kind: 'other', verb: 'Unknown', subject: '' });
  expect(format.isAction('mcp__claude-terminal__request_user_action')).toBe(true);
});

test('the language of the phone, or the closest one', () => {
  expect(detect(['fr-CA'])).toBe('fr'); expect(detect(['pt-PT'])).toBe('pt-BR'); expect(detect(['zh-TW', 'en'])).toBe('zh-CN');
  expect(detect(['de', 'es-MX'])).toBe('es'); expect(detect(['de'])).toBe('en');
});

test('any accent stays readable, light or dark', () => {
  for (const hex of ['#000000', '#ffffff', '#d97706', '#1e3a8a', '#ffff00']) for (const background of [[18, 17, 16], [246, 244, 239]]) expect(contrast(readable(hex, background), background)).toBeGreaterThanOrEqual(4.5);
});
