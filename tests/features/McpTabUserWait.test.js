/**
 * A chat session's own question is the user's to answer, in that tab.
 *
 * A session driving others polled them with tab_status, found each waiting on
 * an AskUserQuestion, read the question and put it to the user again in its
 * own tab, then relayed the answers. The user had already answered in the
 * sessions, so every question was answered twice. The tab tools now say, where
 * the agent finds such a question, that it is not one to ask again.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

let dataDir;
let tabs;

const textOf = (r) => r.content[0].text;
const triggerDir = () => path.join(dataDir, 'tabs', 'triggers');
const triggers = () => (fs.existsSync(triggerDir()) ? fs.readdirSync(triggerDir()) : []);

const chat = (tabId, title, pendingPermission) => ({
  tabId,
  mode: 'chat',
  title,
  status: pendingPermission ? 'awaiting_permission' : 'idle',
  details: { claudeSessionId: `s-${tabId}`, pendingPermission, held: null },
});

const ASKS = chat('t-ask', 'ENG-31 billing export', {
  requestId: 'perm-1', tool: 'AskUserQuestion', summary: '{"questions":[{"question":"Run the export on staging?"}]}',
});
const ACTS = chat('t-act', 'ENG-32 invoice webhook', {
  requestId: 'perm-2', tool: 'mcp__claude-terminal__request_user_action', summary: '{"title":"Sign in to the staging dashboard"}',
});
const PLANS = chat('t-plan', 'ENG-35 search reindex', {
  requestId: 'perm-4', tool: 'ExitPlanMode', summary: '{"plan":"Reindex in batches of 500"}',
});
const PERMISSION = chat('t-bash', 'ENG-33 cleanup', {
  requestId: 'perm-3', tool: 'Bash', summary: 'rm -rf build',
});
const IDLE = chat('t-idle', 'ENG-34 docs', null);

function writeSnapshot(snapshot) {
  fs.writeFileSync(path.join(dataDir, 'tabs.json'), JSON.stringify({ updatedAt: Date.now(), ...snapshot }), 'utf8');
}

/** Plays the renderer: answers the first trigger the tool drops. */
async function answerNextTrigger(payload) {
  for (let i = 0; i < 100; i++) {
    const [file] = triggers();
    if (file) {
      const trigger = JSON.parse(fs.readFileSync(path.join(triggerDir(), file), 'utf8'));
      // Consumed, as main does, so the next call's trigger is the next one found.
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-tabs-user-wait-'));
  process.env.CT_DATA_DIR = dataDir;
  jest.resetModules();
  tabs = require('../../resources/mcp-servers/tools/tabs.js');
  writeSnapshot({ tabs: [ASKS, ACTS, PLANS, PERMISSION, IDLE], closed: [] });
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('tab_status', () => {
  it('tells the agent a question the session asked is the user\'s to answer in that tab', async () => {
    const res = await tabs.handle('tab_status', { tabId: 't-ask' });

    expect(res.isError).toBeUndefined();
    const [sentence, json] = textOf(res).split('\n\n');
    expect(sentence).toMatch(/^Tab "ENG-31 billing export" waits on the user's answer to its own question \(AskUserQuestion\)\./);
    expect(sentence).toMatch(/do not ask them this question yourself and do not relay it, or they answer it twice/);
    // The status itself is unchanged, the question summary included.
    expect(JSON.parse(json).details.pendingPermission.tool).toBe('AskUserQuestion');
  });

  it('says the same of an action the session asked the user to do', async () => {
    const [sentence] = textOf(await tabs.handle('tab_status', { tabId: 't-act' })).split('\n\n');

    expect(sentence).toMatch(/waits on the user to do something it asked of them in that tab \(request_user_action\)/);
    expect(sentence).toMatch(/do not ask them again yourself and do not relay it/);
  });

  it('says the same of a plan the session waits on the user to approve', async () => {
    const [sentence] = textOf(await tabs.handle('tab_status', { tabId: 't-plan' })).split('\n\n');

    expect(sentence).toMatch(/^Tab "ENG-35 search reindex" waits on the user to approve its plan \(ExitPlanMode\)\./);
    expect(sentence).toMatch(/do not ask them about this plan yourself and do not relay it/);
  });

  it('advises a wait that does not match the tab it describes at once', async () => {
    // A wait checks the current status first, and the default statuses
    // include awaiting_permission: advising a plain tab_wait sent the agent
    // round in circles, one turn per round, and a tab_wait_any listing the tab
    // answered with it every time.
    const { tabWaitMatches } = require('../../src/renderer/state/terminals.state.js');
    for (const tab of [ASKS, ACTS, PLANS]) {
      const [sentence] = textOf(await tabs.handle('tab_status', { tabId: tab.tabId })).split('\n\n');
      const advised = JSON.parse(sentence.match(/tab_wait with targetStatuses (\[[^\]]*\])/)[1]);
      expect(sentence).toMatch(/In a tab_wait_any, leave this tab out of tabIds or pass the same targetStatuses/);

      const waiting = { mode: 'chat', status: 'ready', pendingPermission: tab.details.pendingPermission };
      expect(tabWaitMatches(waiting, ['idle', 'awaiting_permission', 'error']).matched).toBe(true);
      expect(tabWaitMatches(waiting, advised).matched).toBe(false);
      // Once the user answered, the advised wait ends.
      expect(tabWaitMatches({ mode: 'chat', status: 'ready' }, advised)).toEqual({ matched: true, status: 'idle', settleAt: null });
      expect(tabWaitMatches({ mode: 'chat', status: 'error' }, advised).matched).toBe(true);
    }
  });

  it('adds nothing to a tool permission prompt or a tab at rest', async () => {
    for (const tabId of ['t-bash', 't-idle']) {
      const text = textOf(await tabs.handle('tab_status', { tabId }));
      expect(() => JSON.parse(text)).not.toThrow();
    }
  });

  it('names the tab by its id when it has no title', async () => {
    writeSnapshot({ tabs: [{ ...ASKS, title: null }], closed: [] });

    const [sentence] = textOf(await tabs.handle('tab_status', { tabId: 't-ask' })).split('\n\n');

    expect(sentence).toMatch(/^Tab t-ask waits on the user's answer/);
  });
});

describe('tab_list', () => {
  it('marks the sessions that wait on the user, and only those', async () => {
    const blocks = textOf(await tabs.handle('tab_list', {})).split('\n\n').slice(1);
    const block = (id) => blocks.find(b => b.startsWith(id));

    expect(block('t-ask')).toMatch(/waits on: the user to answer its question, in that tab \(theirs to answer there: do not ask them again\)/);
    expect(block('t-act')).toMatch(/waits on: the user to do what it asked, in that tab/);
    expect(block('t-plan')).toMatch(/waits on: the user to approve its plan, in that tab/);
    expect(block('t-bash')).not.toMatch(/waits on:/);
    expect(block('t-idle')).not.toMatch(/waits on:/);
  });
});

describe('tab_wait and tab_wait_any', () => {
  it('tab_wait puts the sentence first when the tab stopped on its own question', async () => {
    const call = tabs.handle('tab_wait', { tabId: 't-ask', timeoutMs: 1000 });
    await answerNextTrigger({ ok: true, tabId: 't-ask', status: 'awaiting_permission', timedOut: false });

    const [sentence, json] = textOf(await call).split('\n\n');

    expect(sentence).toMatch(/^Tab "ENG-31 billing export" waits on the user's answer to its own question/);
    expect(JSON.parse(json)).toEqual({ ok: true, tabId: 't-ask', status: 'awaiting_permission', timedOut: false });
  });

  it('tab_wait_any does the same for the tab that matched', async () => {
    const call = tabs.handle('tab_wait_any', { tabIds: ['t-idle', 't-act'], timeoutMs: 1000 });
    await answerNextTrigger({ ok: true, tabId: 't-act', status: 'awaiting_permission', timedOut: false });

    const [sentence] = textOf(await call).split('\n\n');

    expect(sentence).toMatch(/^Tab "ENG-32 invoice webhook" waits on the user to do something it asked/);
  });

  it('waits a moment for tabs.json to show what the tab stopped on', async () => {
    // The wait answers from the app's live state; the snapshot trails it.
    writeSnapshot({ tabs: [{ ...ASKS, status: 'running', details: { ...ASKS.details, pendingPermission: null } }], closed: [] });
    const call = tabs.handle('tab_wait', { tabId: 't-ask', timeoutMs: 1000 });
    await answerNextTrigger({ ok: true, tabId: 't-ask', status: 'awaiting_permission', timedOut: false });
    // Awaited before the test ends, or it would land in the next test's directory.
    const caughtUp = new Promise((resolve) => setTimeout(() => { writeSnapshot({ tabs: [ASKS], closed: [] }); resolve(); }, 200));

    const text = textOf(await call);
    await caughtUp;

    expect(text).toMatch(/^Tab "ENG-31 billing export" waits on the user's answer/);
  });

  it('leaves any other outcome as it was', async () => {
    const call = tabs.handle('tab_wait', { tabId: 't-bash', timeoutMs: 1000 });
    await answerNextTrigger({ ok: true, tabId: 't-bash', status: 'awaiting_permission', timedOut: false });
    expect(JSON.parse(textOf(await call)).status).toBe('awaiting_permission');

    const idle = tabs.handle('tab_wait', { tabId: 't-idle', timeoutMs: 1000 });
    await answerNextTrigger({ ok: true, tabId: 't-idle', status: 'idle', timedOut: false });
    expect(JSON.parse(textOf(await idle)).status).toBe('idle');
  });
});
