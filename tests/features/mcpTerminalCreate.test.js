/**
 * `terminal_create` (MCP) names a tab, gives it its first message and links
 * its ticket in the same call.
 *
 * An agent opening a session used to get a tab named after the project and
 * empty, then had to tab_send its first message and leave the ticket for the
 * user to link. The tool now forwards `name`, `prompt` and `ticket` on the
 * tabs/triggers pipeline; renderer.js passes them to
 * TerminalManager.createTerminal, and the ticket key is resolved to a link by
 * features/mcpTabTicket.js. Called from a session in a topic, the new tab
 * joins that topic (`topic` says otherwise; terminal/topics.js topicForSpawn,
 * tested in tabTopics.test.js). Covered here minus the processes: the tool
 * against a real data dir, the lookup against a fake tracker bridge.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ticketForNewTab } = require('../../src/renderer/features/mcpTabTicket');

const project = { id: 'p1', name: 'demo-app', path: '/code/demo-app' };

describe('the MCP tool (resources/mcp-servers/tools/terminal.js)', () => {
  let dataDir;
  let terminal;
  const triggerDir = () => path.join(dataDir, 'tabs', 'triggers');

  /** Plays main and the renderer: takes the trigger the tool wrote and answers it. */
  async function answerNextTrigger(payload) {
    for (let i = 0; i < 100; i++) {
      const [file] = fs.existsSync(triggerDir()) ? fs.readdirSync(triggerDir()) : [];
      if (file) {
        const trigger = JSON.parse(fs.readFileSync(path.join(triggerDir(), file), 'utf8'));
        fs.unlinkSync(path.join(triggerDir(), file));
        const respDir = path.join(dataDir, 'tabs', 'responses');
        fs.mkdirSync(respDir, { recursive: true });
        fs.writeFileSync(path.join(respDir, `${trigger.requestId}.json`), JSON.stringify(payload));
        return trigger;
      }
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error('the tool never wrote a trigger');
  }

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-mcp-create-'));
    fs.writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify({ projects: [project], folders: [], rootOrder: ['p1'] }));
    process.env.CT_DATA_DIR = dataDir;
    jest.resetModules();
    terminal = require('../../resources/mcp-servers/tools/terminal.js');
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  test('it offers name, prompt and ticket', () => {
    const props = terminal.tools.find(t => t.name === 'terminal_create').inputSchema.properties;
    expect(Object.keys(props)).toEqual(expect.arrayContaining(['name', 'prompt', 'ticket']));
  });

  test('it forwards them to the app, and answers with the ticket it linked', async () => {
    const call = terminal.handle('terminal_create', { project: 'demo-app', mode: 'chat', name: '  Release notes  ', prompt: 'Draft the notes', ticket: ' DEMO-101 ' });
    const trigger = await answerNextTrigger({ ok: true, tabId: 'tab-9', mode: 'chat', projectId: 'p1', ticket: 'DEMO-101' });
    expect(trigger).toMatchObject({ action: 'create', projectId: 'p1', mode: 'chat', name: 'Release notes', prompt: 'Draft the notes', ticket: 'DEMO-101' });
    const res = await call;
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0].text)).toMatchObject({ tabId: 'tab-9', ticket: 'DEMO-101' });
  });

  test('a key that names its repository reaches the app whole', async () => {
    const key = `${'o'.repeat(39)}/${'r'.repeat(100)}#1234`;
    const call = terminal.handle('terminal_create', { project: 'demo-app', mode: 'chat', ticket: key });
    expect(await answerNextTrigger({ ok: true, tabId: 'tab-9', mode: 'chat', projectId: 'p1', ticket: key })).toMatchObject({ ticket: key });
    await call;
  });

  test('a ticket the app could not link is said in the answer, the tab open all the same', async () => {
    const call = terminal.handle('terminal_create', { project: 'demo-app', mode: 'chat', ticket: 'DEMO-999' });
    await answerNextTrigger({ ok: true, tabId: 'tab-9', mode: 'chat', projectId: 'p1', ticketNote: 'Ticket DEMO-999 was not found in any connected tracker. The tab was opened without it.' });
    const answer = JSON.parse((await call).content[0].text);
    expect(answer.tabId).toBe('tab-9');
    expect(answer).not.toHaveProperty('ticket');
    expect(answer.ticketNote).toMatch(/DEMO-999 was not found/);
  });

  test('without them, the trigger is what it was', async () => {
    const call = terminal.handle('terminal_create', { project: 'demo-app', mode: 'chat', name: '  ', prompt: '' });
    const trigger = await answerNextTrigger({ ok: true, tabId: 'tab-9', mode: 'chat', projectId: 'p1' });
    for (const key of ['name', 'prompt', 'ticket']) expect(trigger).not.toHaveProperty(key);
    expect(JSON.parse((await call).content[0].text)).not.toHaveProperty('ticket');
  });

  test('it offers a topic, and forwards one given', async () => {
    const props = terminal.tools.find(t => t.name === 'terminal_create').inputSchema.properties;
    expect(props.topic.description).toMatch(/"inherit"/);
    const call = terminal.handle('terminal_create', { project: 'demo-app', mode: 'chat', topic: '  Release  ' });
    expect(await answerNextTrigger({ ok: true, tabId: 'tab-9', mode: 'chat', projectId: 'p1', topic: 'Release' })).toMatchObject({ topic: 'Release' });
    expect(JSON.parse((await call).content[0].text)).toMatchObject({ tabId: 'tab-9', topic: 'Release' });
  });

  test('it answers with the topic the tab joined, or none and why', async () => {
    const call = terminal.handle('terminal_create', { project: 'demo-app', mode: 'chat', callerTabId: 'tab-lead' });
    const trigger = await answerNextTrigger({ ok: true, tabId: 'tab-9', mode: 'chat', projectId: 'p1', topic: null, topicNote: 'Not in a topic: the calling session could not be told apart (only a chat session passes its topic on).' });
    // The caller goes with it, so the app can file the tab in its topic.
    expect(trigger).toMatchObject({ callerTabId: 'tab-lead' });
    expect(trigger).not.toHaveProperty('topic');
    const answer = JSON.parse((await call).content[0].text);
    expect(answer.topic).toBeNull();
    expect(answer.topicNote).toMatch(/could not be told apart/);
  });

  test('it says so when the caller pilots the session it opened, and says nothing otherwise', async () => {
    const note = 'You pilot this session: its pilot_report calls come to you, and you are told when its work lands.';
    const led = terminal.handle('terminal_create', { project: 'demo-app', mode: 'chat', callerTabId: 'tab-lead' });
    await answerNextTrigger({ ok: true, tabId: 'tab-9', mode: 'chat', projectId: 'p1', topic: 'Checkout', pilotNote: note });
    expect(JSON.parse((await led).content[0].text)).toMatchObject({ topic: 'Checkout', pilotNote: note });
    const plain = terminal.handle('terminal_create', { project: 'demo-app', mode: 'chat', callerTabId: 'tab-lead' });
    await answerNextTrigger({ ok: true, tabId: 'tab-10', mode: 'chat', projectId: 'p1', topic: 'Checkout' });
    expect(JSON.parse((await plain).content[0].text)).not.toHaveProperty('pilotNote');
  });

  test('a terminal tab takes a name, but a first message or a ticket is refused before anything opens', async () => {
    const named = terminal.handle('terminal_create', { project: 'demo-app', name: 'Server' });
    expect(await answerNextTrigger({ ok: true, tabId: 'tab-9', mode: 'terminal', projectId: 'p1' })).toMatchObject({ mode: 'terminal', name: 'Server' });
    await named;

    for (const extra of [{ prompt: 'npm test' }, { ticket: 'DEMO-101' }]) {
      const res = await terminal.handle('terminal_create', { project: 'demo-app', mode: 'terminal', ...extra });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/only apply to a chat tab/);
    }
    expect(fs.readdirSync(triggerDir())).toHaveLength(0);
  });
});

describe('the ticket a new tab is linked to (features/mcpTabTicket.js)', () => {
  const issue = { ref: 'linear:DEMO-101', key: 'DEMO-101', title: 'Release notes' };
  const trackers = (found = { 'conn-b': issue }, connections = [{ id: 'conn-a' }, { id: 'conn-b' }]) => ({
    connections: jest.fn(async () => ({ ok: true, connections })),
    // As every adapter does: a key in any case, answered with its real spelling.
    getIssue: jest.fn(async (connectionId, key) => (found[connectionId]?.key.toLowerCase() === key.toLowerCase()
      ? { ok: true, issue: found[connectionId] }
      : { ok: false, error: 'not found' })),
  });

  test('each connected tracker is asked in turn; the one that knows the key gives the link', async () => {
    const issueTrackers = trackers();
    const res = await ticketForNewTab(issueTrackers, ' demo-101 ');
    expect(issueTrackers.getIssue.mock.calls).toEqual([['conn-a', 'demo-101'], ['conn-b', 'demo-101']]);
    // The shape the Tickets panel passes as initialTickets.
    expect(res).toEqual({ link: { ref: 'linear:DEMO-101', connectionId: 'conn-b', title: 'Release notes' }, key: 'DEMO-101', note: null });
  });

  test('a key is not upper-cased on its way: not every tracker writes its own that way', async () => {
    const found = { 'conn-b': { ref: 'github:acme/App#7', key: 'acme/App#7', title: 'Crash' } };
    expect(await ticketForNewTab(trackers(found), 'acme/app#7'))
      .toEqual({ link: { ref: 'github:acme/App#7', connectionId: 'conn-b', title: 'Crash' }, key: 'acme/App#7', note: null });
  });

  test('a tracker that throws does not stop the others', async () => {
    const issueTrackers = trackers();
    issueTrackers.getIssue.mockImplementationOnce(async () => { throw new Error('offline'); });
    expect((await ticketForNewTab(issueTrackers, 'DEMO-101')).link).toMatchObject({ connectionId: 'conn-b' });
  });

  test('a key no tracker knows, or no tracker at all: no link, and a note that says which', async () => {
    const missing = await ticketForNewTab(trackers({}), 'DEMO-999');
    expect(missing).toMatchObject({ link: null, key: 'DEMO-999' });
    expect(missing.note).toMatch(/DEMO-999 was not found in any connected tracker/);

    const none = await ticketForNewTab(trackers({}, []), 'DEMO-101');
    expect(none.link).toBeNull();
    expect(none.note).toMatch(/No ticket tracker is connected in Claude Terminal \(Settings > Tickets\)/);
  });

  test('a connection whose tracker is gone counts as none, and is not asked', async () => {
    const issueTrackers = trackers({ 'conn-a': issue }, [{ id: 'conn-a', available: false }]);
    const res = await ticketForNewTab(issueTrackers, 'DEMO-101');
    expect(res.link).toBeNull();
    expect(res.note).toMatch(/No ticket tracker is connected/);
    expect(issueTrackers.getIssue).not.toHaveBeenCalled();
  });

  test('a list that cannot be read is not reported as no tracker connected', async () => {
    const thrown = await ticketForNewTab({ connections: async () => { throw new Error('store'); } }, 'DEMO-101');
    expect(thrown.note).toMatch(/connections could not be read/);
    const refused = await ticketForNewTab({ connections: async () => ({ ok: false, error: 'store' }) }, 'DEMO-101');
    expect(refused.note).toMatch(/connections could not be read/);
  });

  test('a tracker that never answers does not hold the tab back past the timeout', async () => {
    jest.useFakeTimers();
    try {
      const issueTrackers = trackers();
      issueTrackers.getIssue.mockImplementation(() => new Promise(() => {}));
      const pending = ticketForNewTab(issueTrackers, 'DEMO-101', { timeoutMs: 5000 });
      await jest.advanceTimersByTimeAsync(5000);
      const res = await pending;
      expect(res).toMatchObject({ link: null, key: 'DEMO-101' });
      expect(res.note).toMatch(/did not answer within 5 s\. The tab was opened without it\./);
    } finally {
      jest.useRealTimers();
    }
  });

  test('no key, nothing asked', async () => {
    const issueTrackers = trackers();
    expect(await ticketForNewTab(issueTrackers, '  ')).toEqual({ link: null, key: null, note: null });
    expect(issueTrackers.connections).not.toHaveBeenCalled();
  });
});
