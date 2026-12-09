/**
 * The tab tools answer for a closed tab from its trace in tabs.json.
 *
 * Before the trace, tab_status, tab_send and tab_wait on a tab that had been
 * closed all said `Tab not found`, which an agent cannot tell from a typo. The
 * renderer now lists recently closed tabs (`closed`) beside the open ones, and
 * the tools say who closed the tab and when, in a sentence the model can act on.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const SRC = path.join(__dirname, '..', '..');

let dataDir;
let tabs;

const textOf = (r) => r.content[0].text;
const triggerDir = () => path.join(dataDir, 'tabs', 'triggers');
const triggers = () => (fs.existsSync(triggerDir()) ? fs.readdirSync(triggerDir()) : []);

/** A local wall-clock time as an ISO string, so the expected "at" is TZ-proof. */
const localIso = (h, m, s) => new Date(2026, 11, 8, h, m, s).toISOString();

const OPEN = { tabId: 't-open', mode: 'chat', status: 'running', details: {} };
const BY_AGENT = { tabId: 't-123', closedAt: localIso(12, 14, 3), closedBy: 'mcp' };
const BY_USER = { tabId: 't-456', closedAt: localIso(9, 5, 0), closedBy: 'user' };

function writeSnapshot(snapshot) {
  fs.writeFileSync(path.join(dataDir, 'tabs.json'), JSON.stringify({ updatedAt: Date.now(), ...snapshot }), 'utf8');
}

/** Plays the renderer: answers the first trigger the tool drops. */
async function answerNextTrigger(payload) {
  for (let i = 0; i < 100; i++) {
    const [file] = triggers();
    if (file) {
      const trigger = JSON.parse(fs.readFileSync(path.join(triggerDir(), file), 'utf8'));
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-tabs-closed-'));
  process.env.CT_DATA_DIR = dataDir;
  jest.resetModules();
  tabs = require('../../resources/mcp-servers/tools/tabs.js');
  writeSnapshot({ tabs: [OPEN], closed: [BY_AGENT, BY_USER] });
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('tab_status', () => {
  it('says who closed the tab and when, as a status rather than an error', async () => {
    const res = await tabs.handle('tab_status', { tabId: 't-123' });

    expect(res.isError).toBeUndefined();
    const [sentence, json] = textOf(res).split('\n\n');
    expect(sentence).toBe('Tab t-123 was closed by an agent (tab_close) at 12:14:03.');
    expect(JSON.parse(json)).toEqual({ tabId: 't-123', status: 'closed', closedBy: 'mcp', closedAt: BY_AGENT.closedAt });
  });

  it('answers for a closed tab at once, without the wait a tab just opened gets', async () => {
    const started = Date.now();
    await tabs.handle('tab_status', { tabId: 't-123' });
    await tabs.handle('tab_send', { tabId: 't-123', content: 'hi' });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('still says Tab not found for a tab it knows nothing about', async () => {
    // After the moment it gives a tab tabs.json does not list yet.
    const res = await tabs.handle('tab_status', { tabId: 't-typo' });

    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe('Tab not found: t-typo');
  }, 15000);

  it('reads a snapshot written before closed tabs were listed', async () => {
    writeSnapshot({ tabs: [OPEN] });

    const res = await tabs.handle('tab_status', { tabId: 't-123' });

    expect(textOf(res)).toBe('Tab not found: t-123');
  });

  it('shows a reason it has no phrase for as the code itself', async () => {
    writeSnapshot({ tabs: [], closed: [{ tabId: 't-9', closedAt: localIso(8, 0, 0), closedBy: 'auto-close-finished' }] });

    const res = await tabs.handle('tab_status', { tabId: 't-9' });

    expect(textOf(res)).toMatch(/^Tab t-9 was closed \(auto-close-finished\) at 08:00:00\.\n/);
  });

  it('does not pretend to know the reason when none was recorded', async () => {
    writeSnapshot({ tabs: [], closed: [{ tabId: 't-9', closedAt: localIso(8, 0, 0), closedBy: 'unknown' }] });

    const res = await tabs.handle('tab_status', { tabId: 't-9' });

    expect(textOf(res)).toMatch(/^Tab t-9 was closed \(reason not recorded\) at 08:00:00\./);
  });
});

describe('tab_send', () => {
  it('refuses with the reason, without dropping a trigger', async () => {
    const res = await tabs.handle('tab_send', { tabId: 't-456', content: 'hello' });

    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe('Tab t-456 was closed by the user at 09:05:00. Nothing was sent. Use tab_list to see the open tabs.');
    expect(triggers()).toEqual([]);
  });
});

describe('tab_wait', () => {
  it('ends at once on a tab already closed, with who closed it', async () => {
    const res = await tabs.handle('tab_wait', { tabId: 't-123' });

    expect(res.isError).toBeUndefined();
    const [sentence, json] = textOf(res).split('\n\n');
    expect(sentence).toBe('Tab t-123 was closed by an agent (tab_close) at 12:14:03.');
    expect(JSON.parse(json)).toEqual({
      ok: true, tabId: 't-123', status: 'closed', timedOut: false, closedBy: 'mcp', closedAt: BY_AGENT.closedAt,
    });
    expect(triggers()).toEqual([]);
  });

  it('says who closed a tab that went away during the wait', async () => {
    const pending = tabs.handle('tab_wait', { tabId: 't-open', timeoutMs: 500 });
    await answerNextTrigger({ ok: true, tabId: 't-open', status: 'closed', timedOut: false, closedBy: 'exit', closedAt: localIso(12, 30, 0) });

    const res = await pending;

    expect(textOf(res)).toMatch(/^Tab t-open was closed when its session ended on its own \(the process exited\) at 12:30:00\.\n\n\{/);
  });

  it('leaves an ordinary result as plain JSON', async () => {
    const pending = tabs.handle('tab_wait', { tabId: 't-open', timeoutMs: 500 });
    await answerNextTrigger({ ok: true, tabId: 't-open', status: 'idle', timedOut: false });

    expect(JSON.parse(textOf(await pending))).toEqual({ ok: true, tabId: 't-open', status: 'idle', timedOut: false });
  });
});

describe('tab_wait_any', () => {
  it('ends at once when every watched tab is already closed', async () => {
    const res = await tabs.handle('tab_wait_any', { tabIds: ['t-456', 't-123'] });

    expect(textOf(res).split('\n\n')[0]).toBe('Tab t-456 was closed by the user at 09:05:00.');
    expect(triggers()).toEqual([]);
  });

  it('leaves the decision to the renderer while a watched tab is open', async () => {
    const pending = tabs.handle('tab_wait_any', { tabIds: ['t-open', 't-123'], timeoutMs: 500 });
    const trigger = await answerNextTrigger({
      ok: true, tabId: 't-123', status: 'closed', timedOut: false, closedBy: 'mcp', closedAt: BY_AGENT.closedAt,
    });

    expect(trigger.tabIds).toEqual(['t-open', 't-123']);
    expect(textOf(await pending).split('\n\n')[0]).toBe('Tab t-123 was closed by an agent (tab_close) at 12:14:03.');
  });
});

describe('reasons', () => {
  // Every reason this repository passes when it closes a tab, read off the
  // source, so a new one cannot ship without its phrase.
  const codes = () => {
    const files = [path.join(SRC, 'renderer.js')];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) files.push(full);
      }
    };
    walk(path.join(SRC, 'src', 'renderer'));
    const found = new Set();
    for (const file of files) {
      for (const m of fs.readFileSync(file, 'utf8').matchAll(/closedBy: '([a-z-]+)'/g)) found.add(m[1]);
    }
    return [...found];
  };

  it('finds the reasons the app passes', () => {
    expect(codes()).toEqual(expect.arrayContaining(['user', 'mcp', 'mcp-terminal', 'exit', 'project-removed']));
  });

  it('has a phrase for each of them', async () => {
    const list = codes().map((closedBy, i) => ({ tabId: `t-${i}`, closedAt: localIso(10, 0, 0), closedBy }));
    writeSnapshot({ tabs: [], closed: list });

    for (const trace of list) {
      const sentence = textOf(await tabs.handle('tab_status', { tabId: trace.tabId })).split('\n\n')[0];
      expect(sentence).not.toContain(`(${trace.closedBy})`);
    }
  });
});
