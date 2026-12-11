/**
 * What one session sends another (tab_send, or the brief terminal_create
 * opens a session with) reaches a chat tab framed as that session's message
 * (src/renderer/ui/components/chat/sessionMessages.js), so neither the
 * session reading it nor the user takes it for the user's own prompt.
 */

const { formatMessage, parseMessages, framed, messageForTab, promptText, messagesHtml, sentToName } = require('../../src/renderer/ui/components/chat/sessionMessages');

const deps = {
  escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  renderMarkdown: (s) => `<p>${s}</p>`,
  t: (k) => k,
};

describe('a message from another session', () => {
  test('reads back with who sent it, trimmed, a quote in a name kept from closing the attribute', () => {
    const text = formatMessage({ text: '  The review is in: fix F1 to F3.\n\nReport when CI is green.  ', from: 'Checkout "plan"', tab: 't-3' });
    expect(text).toBe('<session-message from="Checkout \'plan\'" tab="t-3">\nThe review is in: fix F1 to F3.\n\nReport when CI is green.\n</session-message>');
    expect(parseMessages(text)).toEqual([{ from: 'Checkout \'plan\'', tab: 't-3', body: 'The review is in: fix F1 to F3.\n\nReport when CI is green.' }]);
  });

  test('from a session the app cannot name: still framed, without a name', () => {
    const text = formatMessage({ text: 'Go on' });
    expect(text).toBe('<session-message>\nGo on\n</session-message>');
    expect(parseMessages(text)).toEqual([{ from: '', tab: '', body: 'Go on' }]);
  });

  test('a name with an angle bracket in it does not end the tag early', () => {
    expect(parseMessages(formatMessage({ text: 'x', from: 'Export -> CSV' }))).toEqual([{ from: 'Export -> CSV', tab: '', body: 'x' }]);
  });

  test('anything else is not one: plain text, or a message with more around it', () => {
    expect(parseMessages('Fix the login')).toBeNull();
    expect(parseMessages('')).toBeNull();
    expect(parseMessages(`${formatMessage({ text: 'x' })}\n\nAnd one more thing`)).toBeNull();
    expect(parseMessages('<session-message>\nx\n</other-tag>')).toBeNull();
  });

  test('two in one user message: one each, in order', () => {
    const text = `${formatMessage({ text: 'A', from: 'One' })}\n\n${formatMessage({ text: 'B', from: 'Two' })}`;
    expect(parseMessages(text).map((m) => [m.from, m.body])).toEqual([['One', 'A'], ['Two', 'B']]);
  });
});

describe('framing what a session sends a tab', () => {
  const chat = { data: { mode: 'chat' } };
  const shell = { data: { mode: 'terminal' } };
  const sender = { data: { name: 'Checkout plan' } };

  test('a chat tab gets it framed with the sending tab\'s name and id', () => {
    expect(messageForTab('Go on', { to: chat, from: sender, fromTabId: 't-1' })).toBe('<session-message from="Checkout plan" tab="t-1">\nGo on\n</session-message>');
  });

  test('a sender the app cannot name (no stamp, or its tab gone) is still not the user', () => {
    expect(messageForTab('Go on', { to: chat })).toBe('<session-message>\nGo on\n</session-message>');
    expect(messageForTab('Go on', { to: chat, from: null, fromTabId: 't-gone' })).toBe('<session-message>\nGo on\n</session-message>');
  });

  test('a terminal gets what was typed; a command, or a message already framed, goes as it is', () => {
    expect(messageForTab('npm test', { to: shell, from: sender, fromTabId: 't-1' })).toBe('npm test');
    expect(messageForTab('/compact', { to: chat, from: sender, fromTabId: 't-1' })).toBe('/compact');
    const once = framed('x', { from: 'A' });
    expect(framed(once, { from: 'B' })).toBe(once);
    expect(messageForTab('   ', { to: chat })).toBe('   ');
  });

  test('a tab that is not found gets the text unframed, as sendToTab will refuse it anyway', () => {
    expect(messageForTab('Go on', { to: null })).toBe('Go on');
  });
});

describe('drawing it', () => {
  test('a tab is named after what a message asks, not after its frame', () => {
    expect(promptText(formatMessage({ text: 'Split the export', from: 'Plan' }))).toBe('Split the export');
    expect(promptText('Fix the login')).toBe('Fix the login');
  });

  test('open, under who sent it, its text escaped', () => {
    const host = document.createElement('div');
    host.innerHTML = messagesHtml(parseMessages(formatMessage({ text: 'Go on', from: 'Plan <x>' })), deps);
    const el = host.querySelector('details.chat-relayed-report');
    expect(el.open).toBe(true);
    expect(el.dataset.kind).toBe('message');
    expect(el.querySelector('.chat-relayed-kind').textContent).toBe('sessionMessages.from');
    expect(el.querySelector('.chat-relayed-from').textContent).toBe('Plan <x>');
    expect(el.querySelector('.chat-msg-content').innerHTML).toBe('<p>Go on</p>');

    host.innerHTML = messagesHtml(parseMessages(formatMessage({ text: 'Done here' })), deps);
    expect(host.querySelector('.chat-relayed-from').textContent).toBe('sessionMessages.otherSession');
  });

  test('the tab a message went to is read back from tab_send\'s answer', () => {
    expect(sentToName('Sent to tab t-3 (chat): "Export -> CSV".')).toBe('Export -> CSV');
    expect(sentToName('Sent to tab t-3 (chat): "a \\"quoted\\" name".')).toBe('a "quoted" name');
    expect(sentToName('Sent to tab t-3 (chat).')).toBe('');
    expect(sentToName('Tab not found: t-3.')).toBe('');
  });
});
