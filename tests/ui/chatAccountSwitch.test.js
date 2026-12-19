/**
 * Account switch after a usage limit — what the restart carries.
 *
 * The rule is "whatever the CLI never wrote down", and two different things can
 * fall under it.
 *
 * A message the CLI never answered: the offer leaves the composer usable, so a
 * follow-up can be sent while it is on screen and still be unanswered when the
 * switch aborts the process. Main hands those back.
 *
 * The turn that opened the tab, but only when a limit was refused before the
 * SDK's init message — no CLI session existed, so no session file holds it, and
 * it exists nowhere but the bubble on screen.
 *
 * Once a real session id exists the opposite holds for anything acknowledged:
 * it is already on disk, and sending it again would post the same message
 * twice.
 *
 * Which leaves the resume with nothing to send — and a resume answers nothing
 * by itself. The CLI comes back up on a transcript whose last turn was refused
 * and then waits, so a limit-driven switch asks for that turn back. A switch
 * asked for from the account menu on an idle tab has no turn to ask for.
 */

const { parseHandoffRequest, parseHandoffSeed } = require('../../src/renderer/ui/components/chat/contextHandoff');

jest.mock('../../src/renderer/ui/components/AccountSwitchModal', () => ({
  showAccountSwitchModal: jest.fn(async () => ({ accountId: 'acc-team', carry: 'full' })),
}));

/**
 * api mock: `on*` captures its callback, everything else records the call and
 * answers from `responses` (keyed `namespace.method`) or with a bare success.
 */
function makeApiMock(listeners, calls, responses = {}) {
  const ns = (namespace) => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) {
        listeners[method] = args[0];
        return () => {};
      }
      calls.push({ namespace, method, args });
      return Promise.resolve(responses[`${namespace}.${method}`] || { success: true, messages: [] });
    }
  });
  return new Proxy({}, { get: (_t, namespace) => ns(namespace) });
}

// jsdom ships no crypto.randomUUID; the send path tags each user message with one.
let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `uuid-${++uuidSeq}` },
  configurable: true,
});

describe('chat account switch', () => {
  let listeners, calls, wrapper, view, sessionId, responses;

  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); };

  /** The options of the last chat.start — the restart the switch fired. */
  const lastStart = () => [...calls].reverse().find(c => c.namespace === 'chat' && c.method === 'start')?.args[0];

  /** Give the tab a real CLI session id, the way the SDK's first message does. */
  const giveSessionId = () => listeners.onMessage({
    sessionId,
    message: {
      type: 'assistant', session_id: 'real-uuid-1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    },
  });

  const callsOf = (method) => calls.filter(c => c.namespace === 'chat' && c.method === method);
  const notices = () => [...wrapper.querySelectorAll('.chat-system-notice-text')].map(el => el.textContent);

  /** A turn whose last frame puts `tokens` in the context window. */
  const fillContext = async (tokens) => {
    listeners.onMessage({
      sessionId,
      message: {
        type: 'assistant', session_id: 'real-uuid-1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'working' }], usage: { input_tokens: 10, cache_read_input_tokens: tokens } },
      },
    });
    listeners.onMessage({ sessionId, message: { type: 'result', subtype: 'success', result: 'working' } });
    await flush();
  };

  /** The next limit offer is answered with this account, and this carry. */
  const answerOffer = (carry) => require('../../src/renderer/ui/components/AccountSwitchModal')
    .showAccountSwitchModal.mockResolvedValueOnce({ accountId: 'acc-team', carry });

  const hitLimit = async () => {
    listeners.onAccountLimit({
      sessionId, error: 'Usage limit reached', activeAccountId: 'acc-max', projectId: null,
    });
    await flush();
  };

  beforeEach(async () => {
    jest.resetModules();
    listeners = {};
    calls = [];
    responses = {};
    window.electron_api = makeApiMock(listeners, calls, responses);
    document.body.innerHTML = '';
    wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(wrapper, { id: 'p1', name: 'Test', path: '/tmp/test' });
    view.sendMessage('contexte Salim');
    await flush();
    sessionId = view.getSessionId();
    expect(sessionId).toBeTruthy();
    expect(lastStart().prompt).toBe('contexte Salim');
  });

  afterEach(() => {
    try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  });

  it('resumes and asks for the cut-off turn back, without resending it', async () => {
    giveSessionId();

    await hitLimit();

    const restart = lastStart();
    expect(restart.accountId).toBe('acc-team');
    expect(restart.resumeSessionId).toBe('real-uuid-1');
    // Not the message itself: the resumed transcript already holds it, and
    // sending it again would double it. A request to carry on instead — without
    // one the tab comes back up idle under a "Resuming…" that resumes nothing,
    // which is what left the user typing "continue" by hand.
    expect(restart.prompt).toBe('Continue from where you left off.');
    expect(restart.userMessageUuid).toBeNull();
  });

  it('moves an idle tab from the account menu without asking anything of it', async () => {
    giveSessionId();
    // No limit, so no turn was cut short — the tab is simply being re-homed.
    await view.switchAccount('acc-team');
    await flush();

    const restart = lastStart();
    expect(restart.accountId).toBe('acc-team');
    expect(restart.resumeSessionId).toBe('real-uuid-1');
    expect(restart.prompt).toBe('');
  });

  it('stops asking for the turn back once one has run', async () => {
    giveSessionId();
    await hitLimit();
    // The restart's own turn gets going: nothing is hanging any more.
    listeners.onMessage({
      sessionId: view.getSessionId(),
      message: { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-opus-5' } } },
    });
    await flush();

    await view.switchAccount('acc-perso');
    await flush();

    expect(lastStart().accountId).toBe('acc-perso');
    expect(lastStart().prompt).toBe('');
  });

  it('resends a message that never got its turn, alongside the resume', async () => {
    giveSessionId();
    responses['chat.prepareSwitchAccount'] = {
      success: true,
      context: {
        cwd: '/tmp/test', projectId: 'p1', accountId: 'acc-max',
        pendingUserMessages: [{
          text: 'et maintenant les tests', images: [], mentions: [], userMessageUuid: 'uuid-9',
        }],
      },
    };

    await hitLimit();

    const restart = lastStart();
    expect(restart.resumeSessionId).toBe('real-uuid-1');
    expect(restart.prompt).toBe('et maintenant les tests');
    // Same uuid so the bubble already on screen is the one that gets recorded.
    expect(restart.userMessageUuid).toBe('uuid-9');
  });

  it('resends the opening turn when no session was ever written', async () => {
    // A limit refused before the SDK's init message: nothing on disk to resume,
    // so without this the prompt dies with the account that refused it.
    await hitLimit();

    const restart = lastStart();
    expect(restart.accountId).toBe('acc-team');
    expect(restart.resumeSessionId).toBeNull();
    expect(restart.prompt).toBe('contexte Salim');
  });

  it('prefers the unanswered message over the opening turn', async () => {
    // Both could apply. The queued one is the one the CLI never got to.
    responses['chat.prepareSwitchAccount'] = {
      success: true,
      context: {
        cwd: '/tmp/test', projectId: 'p1', accountId: 'acc-max',
        pendingUserMessages: [{
          text: 'en fait, annule', images: [], mentions: [], userMessageUuid: 'uuid-10',
        }],
      },
    };

    await hitLimit();

    expect(lastStart().prompt).toBe('en fait, annule');
  });

  it('sends the messages queued behind the first one too', async () => {
    giveSessionId();
    responses['chat.prepareSwitchAccount'] = {
      success: true,
      context: {
        cwd: '/tmp/test', projectId: 'p1', accountId: 'acc-max',
        pendingUserMessages: [
          { text: 'first', images: [], mentions: [], userMessageUuid: 'uuid-1a' },
          { text: 'second', images: [], mentions: [], userMessageUuid: 'uuid-1b' },
        ],
      },
    };

    await hitLimit();

    // A restart carries one prompt; the rest go back on the new session rather
    // than being dropped for being second.
    expect(lastStart().prompt).toBe('first');
    const sends = calls.filter(c => c.namespace === 'chat' && c.method === 'send');
    expect(sends.map(c => c.args[0].text)).toEqual(['second']);
  });
  /*
   * On a summary. The new account has none of the conversation in its prompt
   * cache: resuming there re-reads the whole history uncached, which on a
   * large conversation costs as much as dozens of turns at once.
   */

  it('moves a large idle conversation on a summary its own session writes first', async () => {
    giveSessionId();
    await fillContext(600000);
    const oldSession = view.getSessionId();
    const startsBefore = callsOf('start').length;

    await view.switchAccount('acc-team', { carry: 'summary' });
    await flush();

    // Nothing restarted yet: the old account writes it, from its own cache
    expect(callsOf('prepareSwitchAccount')).toHaveLength(0);
    expect(callsOf('start')).toHaveLength(startsBefore);
    const request = callsOf('send').map(c => c.args[0]).find(a => parseHandoffRequest(a.text));
    expect(request.sessionId).toBe(oldSession);
    expect(parseHandoffRequest(request.text).reason).toBe('account');
    expect(request.text).toContain('Interrupted actions to relaunch');

    listeners.onMessage({ sessionId: oldSession, message: { type: 'result', subtype: 'success', result: '## Done\nX\n\n## Interrupted actions to relaunch\nNone' } });
    await flush();
    expect(callsOf('close').map(c => c.args[0].sessionId)).toContain(oldSession);
    expect(view.getSessionId()).toBeNull();
    expect(notices()).toContain('Account switched. The conversation continues from the summary at your next message.');

    view.sendMessage('carry on');
    await flush();
    const start = lastStart();
    // On the account it moved to, even with the project bound to none
    expect(start.accountId).toBe('acc-team');
    expect(start.resumeSessionId).toBeFalsy();
    const seed = parseHandoffSeed(start.prompt);
    expect(seed).toMatchObject({ text: 'carry on', reason: 'account', previousSessionId: 'real-uuid-1' });
  });

  it('after a limit, has the new account write the summary and picks the cut-off turn up from it', async () => {
    giveSessionId();
    await fillContext(600000);
    answerOffer('summary');
    responses['chat.handoffSummary'] = { success: true, summary: '## Interrupted actions to relaunch\nnpm test' };

    await hitLimit();

    const [summaryCall] = callsOf('handoffSummary');
    expect(summaryCall.args[0]).toMatchObject({ accountId: 'acc-team', resumeSessionId: 'real-uuid-1', cwd: '/tmp/test' });
    expect(parseHandoffRequest(summaryCall.args[0].prompt).reason).toBe('account');
    expect(summaryCall.args[0].prompt).toContain('cut off by a usage limit');
    const start = lastStart();
    expect(start.accountId).toBe('acc-team');
    // A new session, not the old one resumed: that resume is the cost avoided
    expect(start.resumeSessionId).toBeNull();
    const seed = parseHandoffSeed(start.prompt);
    expect(seed.text).toBe('Continue from where you left off.');
    expect(seed.summary).toBe('## Interrupted actions to relaunch\nnpm test');
    // Written elsewhere, the summary is on screen nowhere else
    expect(wrapper.querySelector('.chat-handoff-divider .chat-handoff-summary')).not.toBeNull();
  });

  // A limit can cut the app's idle compaction off mid-way, which leaves its
  // /compact among the messages main hands back. Replayed, it opened the new
  // session as a /compact on an empty conversation ("Not enough messages to
  // compact") with the whole summary swallowed as the command's arguments.
  it('does not replay an idle compaction the switch caught in flight', async () => {
    const { IDLE_COMPACT_COMMAND } = require('../../src/renderer/ui/components/chat/idleCompact');
    giveSessionId();
    await fillContext(600000);
    answerOffer('summary');
    responses['chat.handoffSummary'] = { success: true, summary: '## Interrupted actions to relaunch\nnpm test' };
    responses['chat.prepareSwitchAccount'] = {
      success: true,
      context: {
        cwd: '/tmp/test', projectId: 'p1', accountId: 'acc-max',
        pendingUserMessages: [{ text: IDLE_COMPACT_COMMAND, images: [], mentions: [], userMessageUuid: 'uuid-compact' }],
      },
    };

    await hitLimit();

    const start = lastStart();
    expect(start.resumeSessionId).toBeNull();
    expect(start.prompt.startsWith('/compact')).toBe(false);
    expect(parseHandoffSeed(start.prompt)).toMatchObject({
      text: 'Continue from where you left off.',
      summary: '## Interrupted actions to relaunch\nnpm test',
    });
    expect(callsOf('send').map(c => c.args[0].text)).not.toContain(IDLE_COMPACT_COMMAND);
  });

  it('moves with the full history when no summary comes back', async () => {
    giveSessionId();
    await fillContext(600000);
    answerOffer('summary');
    responses['chat.handoffSummary'] = { success: false, error: 'No handoff summary' };

    await hitLimit();

    expect(callsOf('handoffSummary')).toHaveLength(1);
    const restart = lastStart();
    expect(restart.accountId).toBe('acc-team');
    expect(restart.resumeSessionId).toBe('real-uuid-1');
    expect(restart.prompt).toBe('Continue from where you left off.');
    expect(notices()).toContain('The summary could not be written: the conversation moves with its full history.');
  });

  it('has the new account write it when the old one refuses the summary turn', async () => {
    giveSessionId();
    await fillContext(600000);
    const oldSession = view.getSessionId();
    responses['chat.handoffSummary'] = { success: true, summary: 'S' };

    await view.switchAccount('acc-team', { carry: 'summary' });
    await flush();
    listeners.onMessage({ sessionId: oldSession, message: { type: 'result', subtype: 'error_during_execution', is_error: true } });
    await flush();

    expect(callsOf('prepareSwitchAccount')).toHaveLength(1);
    expect(callsOf('handoffSummary')).toHaveLength(1);
    // The summary request is no turn to pick back up: the next message opens it
    const startsBefore = callsOf('start').length;
    view.sendMessage('go on');
    await flush();
    expect(callsOf('start')).toHaveLength(startsBefore + 1);
    expect(lastStart().accountId).toBe('acc-team');
    expect(parseHandoffSeed(lastStart().prompt)).toMatchObject({ text: 'go on', summary: 'S', reason: 'account' });
  });

  it('moves a small conversation with its history, summary asked for or not', async () => {
    giveSessionId();
    await view.switchAccount('acc-team', { carry: 'summary' });
    await flush();

    expect(callsOf('handoffSummary')).toHaveLength(0);
    expect(callsOf('send').filter(c => parseHandoffRequest(c.args[0].text))).toHaveLength(0);
    expect(lastStart().resumeSessionId).toBe('real-uuid-1');
  });
});
