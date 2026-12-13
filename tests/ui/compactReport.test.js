/**
 * /compact's output, condensed: "Compacted" followed by one report per hook,
 * each carrying the hook's whole command line. Printed as is, a tool with a
 * long inline-shell hook turned every compaction notice into a wall of text.
 */

const { parseCompactReport, buildCompactReport } = require('../../src/renderer/ui/components/chat/compactReport');
const { escapeHtml } = require('../../src/renderer/utils/dom');

// A hook command with brackets of its own, the shape that buried the notice
const SHELL_HOOK = 'if [ -z "${HOME-}" ]; then printf \'{}\\n\'; else case "${OSTYPE-}" in msys*) [ -f "$X" ] && exit 0 ;; esac; fi';
const LAUNCHER = '"/Users/me/.claude-terminal/hooks/claude-terminal-hook-handler.sh" PreCompact';

const REAL = `Compacted PreCompact [${LAUNCHER}] failed: /bin/sh: /Users/me/.claude-terminal/hooks/claude-terminal-hook-handler.sh: No such file or directory
PostCompact [${SHELL_HOOK}] completed successfully: {}`;

const t = (key, params = {}) => key + (Object.keys(params).length ? ' ' + JSON.stringify(params) : '');

describe('parseCompactReport', () => {
  test('reads each hook of a real report, brackets in the command included', () => {
    expect(parseCompactReport(REAL)).toEqual({
      hooks: [
        {
          event: 'PreCompact',
          command: LAUNCHER,
          ok: false,
          output: '/bin/sh: /Users/me/.claude-terminal/hooks/claude-terminal-hook-handler.sh: No such file or directory',
        },
        { event: 'PostCompact', command: SHELL_HOOK, ok: true, output: '{}' },
      ],
    });
  });

  test('a hook that printed nothing has no colon and no output', () => {
    const report = parseCompactReport('Compacted PreCompact [run-me] completed successfully\nPostCompact [other] failed');
    expect(report.hooks).toEqual([
      { event: 'PreCompact', command: 'run-me', ok: true, output: '' },
      { event: 'PostCompact', command: 'other', ok: false, output: '' },
    ]);
  });

  test('keeps an output that runs over several lines', () => {
    const report = parseCompactReport('Compacted PreCompact [x] failed: line one\nline two\nPostCompact [y] completed successfully');
    expect(report.hooks[0].output).toBe('line one\nline two');
    expect(report.hooks[1].event).toBe('PostCompact');
  });

  test('is null when there is no hook to report', () => {
    expect(parseCompactReport('Compacted')).toBeNull();
    expect(parseCompactReport('Compacted   ')).toBeNull();
  });

  test('is null for any other command output', () => {
    expect(parseCompactReport('Total cost: $0.12')).toBeNull();
    expect(parseCompactReport('')).toBeNull();
    expect(parseCompactReport(undefined)).toBeNull();
  });

  test('is null for a shape it does not know, so the text is shown as it came', () => {
    expect(parseCompactReport('Compacted (ctrl+o to see full summary)')).toBeNull();
    expect(parseCompactReport('Compacted PreCompact [x] skipped')).toBeNull();
  });
});

describe('buildCompactReport', () => {
  const build = (text) => buildCompactReport(parseCompactReport(text), { t, escapeHtml, icon: '&#9889;' });

  test('summarises in one line and folds the hooks', () => {
    const el = build(REAL);
    expect(el.classList.contains('chat-system-notice')).toBe(true);
    expect(el.classList.contains('has-failure')).toBe(true);

    const details = el.querySelector('details');
    expect(details.open).toBe(false);
    expect(details.querySelector('summary').textContent).toBe('chat.compactHooksFailed {"failed":1,"total":2}');
    expect(el.querySelectorAll('.chat-compact-hook')).toHaveLength(2);
    expect(el.querySelector('.chat-compact-hook.failed .chat-compact-hook-event').textContent).toBe('PreCompact');
  });

  test('says when every hook succeeded', () => {
    const el = build('Compacted PostCompact [ok-hook] completed successfully: {}');
    expect(el.classList.contains('has-failure')).toBe(false);
    expect(el.querySelector('summary').textContent).toBe('chat.compactHooksOk {"total":1}');
  });

  test('keeps the whole command, in the tooltip and the line', () => {
    const command = build(REAL).querySelectorAll('.chat-compact-hook-command')[1];
    expect(command.getAttribute('title')).toBe(SHELL_HOOK);
    expect(command.textContent).toBe(SHELL_HOOK);
  });

  test('shows the output only for a hook that printed something', () => {
    const el = build('Compacted PreCompact [a] failed: boom\nPostCompact [b] completed successfully');
    const outputs = el.querySelectorAll('.chat-compact-hook-output');
    expect(outputs).toHaveLength(1);
    expect(outputs[0].textContent).toBe('boom');
  });

  test('renders hook text as text, never as markup', () => {
    const el = build('Compacted PreCompact [<img src=x onerror="alert(1)">] failed: <b>x</b>');
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('b')).toBeNull();
    expect(el.querySelector('.chat-compact-hook-output').textContent).toBe('<b>x</b>');
  });

  test('a quote in the command stays in the tooltip, never opens an attribute', () => {
    const cmd = 'echo " onmouseover="x';
    const noQuoteEscape = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    for (const esc of [escapeHtml, noQuoteEscape]) {
      const el = buildCompactReport(parseCompactReport(`Compacted PreCompact [${cmd}] failed: boom`), { t, escapeHtml: esc, icon: '' });
      expect(el.querySelector('.chat-compact-hook-command').title).toBe(cmd);
      expect(el.querySelector('[onmouseover]')).toBeNull();
    }
  });
});
