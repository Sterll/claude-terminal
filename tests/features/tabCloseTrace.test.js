/**
 * A closed tab remembers who closed it.
 *
 * Every way a tab goes away (its ×, the tab menu, an agent's tab_close, the
 * legacy terminal_close, its process exiting, its project going) ends in
 * TerminalManager.closeTerminal(), and used to leave nothing behind: tab_status,
 * tab_send and tab_wait only had `Tab not found` to say. Each caller now names
 * its reason, and the trace reaches the MCP tools through tabs.json.
 *
 * The part most worth pinning is that a programmatic close is never labelled
 * 'user': an agent reading "closed by the user" will stop and leave the work
 * alone, which is the wrong reaction to its own tab_close or to a process exit.
 *
 * The MCP handlers in renderer.js and the snapshot writer are inline in a file
 * that cannot be require()d in jsdom, so they are pulled out of the source text
 * and run against the real TerminalManager, as McpTabNavigate.test.js does.
 */

const fs = require('fs');
const path = require('path');

// xterm stand-in: enough surface for createTerminal() to mount a tab.
jest.mock('@xterm/xterm', () => ({
  Terminal: class FakeTerminal {
    constructor(options) {
      this.options = { ...options };
      this.cols = 80;
      this.rows = 24;
      this.buffer = { active: { length: 0 } };
      this.parser = { registerOscHandler: () => ({ dispose() {} }) };
      // Any public method is a no-op; private fields stay unset, as TerminalManager
      // only adds them (the selection tracker) once the user selects text.
      return new Proxy(this, {
        get(target, key) {
          if (key in target || typeof key !== 'string' || key === 'then' || key.startsWith('_')) return target[key];
          return () => ({ dispose() {} });
        },
      });
    }
    open(el) { el.appendChild(el.ownerDocument.createElement('textarea')); }
    loadAddon() {}
    focus() {}
    blur() {}
    dispose() {}
  },
}));
jest.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));
jest.mock('@xterm/addon-webgl', () => ({ WebglAddon: class { onContextLoss() {} dispose() {} } }));
jest.mock('../../src/renderer/services/xtermLoader', () => ({
  loadXterm: async () => ({
    Terminal: require('@xterm/xterm').Terminal,
    FitAddon: require('@xterm/addon-fit').FitAddon,
  }),
  attachWebglAddon: () => {},
  clearGlyphAtlas: () => {},
}));
jest.mock('../../src/renderer/ui/components/ChatView', () => ({
  createChatView: (wrapper) => {
    wrapper.appendChild(wrapper.ownerDocument.createElement('div'));
    return { focus() {}, sendMessage() {}, destroy() {} };
  },
}));
// The tab menu is drawn by ContextMenu; here only its items matter.
let mockMenuItems = null;
jest.mock('../../src/renderer/ui/components/ContextMenu', () => ({
  showContextMenu: ({ items }) => { mockMenuItems = items; },
  hideContextMenu: () => {},
}));

const RENDERER = path.join(__dirname, '..', '..', 'renderer.js');
const RENDERER_SOURCE = fs.readFileSync(RENDERER, 'utf8');

/** The body of the first `{ ... }` block after `anchor` in renderer.js. */
function extractBody(anchor) {
  const start = RENDERER_SOURCE.indexOf(anchor);
  if (start === -1) throw new Error(`${anchor} not found in renderer.js`);
  const bodyStart = RENDERER_SOURCE.indexOf('{', start + anchor.length);
  let depth = 0;
  for (let i = bodyStart; i < RENDERER_SOURCE.length; i++) {
    if (RENDERER_SOURCE[i] === '{') depth++;
    else if (RENDERER_SOURCE[i] === '}' && --depth === 0) return RENDERER_SOURCE.slice(bodyStart + 1, i);
  }
  throw new Error(`Unbalanced braces after ${anchor}`);
}

let TerminalManager, t;
let terminalsState, getTerminal, getTerminalByTabId, getClosedTab, getClosedTabs, clearClosedTabs, deriveTabStatus;
let projectsState, settingsState;

beforeAll(() => {
  global.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  window.electron_api = {
    ...window.electron_api,
    terminal: {
      create: jest.fn(async () => ({ success: true, id: 42 })),
      input: jest.fn(), resize: jest.fn(), kill: jest.fn(),
      onData: jest.fn(() => () => {}), onExit: jest.fn(() => () => {}),
    },
  };
  ({ TerminalManager } = require('../../src/renderer/ui/components/TerminalManager'));
  ({ t } = require('../../src/renderer/i18n'));
  ({
    terminalsState, getTerminal, getTerminalByTabId, getClosedTab, getClosedTabs, clearClosedTabs, deriveTabStatus,
  } = require('../../src/renderer/state/terminals.state'));
  ({ projectsState } = require('../../src/renderer/state/projects.state'));
  ({ settingsState } = require('../../src/renderer/state/settings.state'));
});

const p1 = { id: 'p1', name: 'Shown', path: '/p1', type: 'general' };
let tm;

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); };

/** Open a tab the way the app does, and return its internal id and tabId. */
async function openTab(mode) {
  const before = new Set(terminalsState.get().terminals.keys());
  await tm.createTerminal(p1, { mode, runClaude: true });
  const id = [...terminalsState.get().terminals.keys()].find(k => !before.has(k));
  return { id, tabId: getTerminal(id).tabId };
}

beforeEach(() => {
  mockMenuItems = null;
  clearClosedTabs();
  terminalsState.set({ ...terminalsState.get(), terminals: new Map(), activeTerminal: null });
  projectsState.set({ projects: [{ ...p1 }], folders: [], rootOrder: ['p1'], selectedProjectFilter: 0 });
  settingsState.setProp('defaultTerminalMode', 'terminal');
  // The × asks first; that dialog is tested in the characterization suite.
  settingsState.setProp('confirmCloseTab', false);
  document.body.innerHTML = `
    <div id="terminals-filter"><span id="filter-project-name"></span></div>
    <div id="terminals-tabs"></div>
    <div id="terminals-container"></div>
    <div id="empty-terminals"></div>`;
  tm = new TerminalManager();
  tm.setCallbacks({ onRenderProjects: jest.fn() });
  tm._renderSessionsPanel = () => {};
});

describe('what the user closes', () => {
  it.each(['chat', 'terminal'])("the × of a %s tab records 'user'", async (mode) => {
    const { id, tabId } = await openTab(mode);

    document.querySelector(`.terminal-tab[data-id="${id}"] .tab-close`).click();
    await flush();

    expect(getTerminal(id)).toBeUndefined();
    expect(getClosedTab(tabId)).toMatchObject({ tabId, closedBy: 'user' });
  });

  it("the tab menu's Close and Close others record 'user'", async () => {
    const a = await openTab('chat');
    const b = await openTab('chat');
    const c = await openTab('chat');

    tm._showTabContextMenu({ preventDefault() {}, stopPropagation() {} }, a.id);
    mockMenuItems.find(item => item.label === t('tabs.closeOthers')).onClick();
    tm._showTabContextMenu({ preventDefault() {}, stopPropagation() {} }, a.id);
    mockMenuItems.find(item => item.label === t('tabs.close')).onClick();

    expect(getClosedTabs().map(tr => [tr.tabId, tr.closedBy]).sort()).toEqual(
      [[a.tabId, 'user'], [b.tabId, 'user'], [c.tabId, 'user']].sort()
    );
  });
});

describe('what the user did not close', () => {
  it("an agent's tab_close records 'mcp'", async () => {
    const { tabId } = await openTab('chat');
    const responses = [];
    const onClose = new Function('data', 'TerminalManager', '_writeTabResponse', 'console',
      extractBody('api.mcpTab.onClose((data) =>'));

    onClose({ requestId: 'r1', tabId }, tm, (requestId, payload) => responses.push({ requestId, payload }), console);

    expect(responses).toEqual([{ requestId: 'r1', payload: { ok: true, tabId } }]);
    expect(getClosedTab(tabId).closedBy).toBe('mcp');
  });

  it("the legacy terminal_close records 'mcp-terminal'", async () => {
    const { id, tabId } = await openTab('terminal');
    const onClose = new Function('data', 'terminalsState', 'TerminalManager', 'console',
      extractBody('api.mcpTerminal.onClose((data) =>'));

    onClose({ terminalId: id }, terminalsState, tm, { log() {}, warn() {}, error() {} });

    expect(getClosedTab(tabId).closedBy).toBe('mcp-terminal');
  });

  it("a PTY that exits on its own records 'exit'", async () => {
    const { id, tabId } = await openTab('terminal');
    const ptyExit = window.electron_api.terminal.onExit.mock.calls.at(-1)[0];

    ptyExit({ id: 42, exitCode: 0 });

    expect(getTerminal(id)).toBeUndefined();
    expect(getClosedTab(tabId).closedBy).toBe('exit');
  });

  it("a close that names no reason is 'unknown', not 'user'", async () => {
    const { id, tabId } = await openTab('chat');

    tm.closeTerminal(id);

    expect(getClosedTab(tabId).closedBy).toBe('unknown');
  });

  it("closeTabByTabId passes its reason through", async () => {
    const { tabId } = await openTab('chat');

    expect(tm.closeTabByTabId(tabId, { closedBy: 'auto-close' })).toEqual({ ok: true, tabId });

    expect(getTerminalByTabId(tabId)).toBeNull();
    expect(getClosedTab(tabId).closedBy).toBe('auto-close');
  });
});

describe('tabs.json', () => {
  const buildSnapshot = () => new Function('terminalsState', 'deriveTabStatus', 'getClosedTabs',
    extractBody('function _buildTabsSnapshot()'))(terminalsState, deriveTabStatus, getClosedTabs);

  it('lists the closed tabs beside the open ones', async () => {
    const open = await openTab('chat');
    const gone = await openTab('chat');
    tm.closeTabByTabId(gone.tabId, { background: true, closedBy: 'mcp' });

    const snapshot = buildSnapshot();

    expect(snapshot.rich.map(tab => tab.tabId)).toEqual([open.tabId]);
    expect(snapshot.closed).toEqual([{ tabId: gone.tabId, closedAt: expect.any(String), closedBy: 'mcp' }]);
  });

  it('writes the list into the file the MCP tools read', async () => {
    const gone = await openTab('terminal');
    tm.closeTerminal(gone.id, { closedBy: 'user' });
    const writes = {};
    const fsp = { writeFile: (file, text) => { writes[path.basename(file)] = JSON.parse(text); return Promise.resolve(); } };

    new Function('_buildTabsSnapshot', 'path', 'dataDir', 'fsp', 'sync',
      extractBody('function _writeTabsSnapshot({ sync = false } = {})'))(buildSnapshot, path, '/data', fsp, false);

    expect(writes['tabs.json'].closed).toEqual([{ tabId: gone.tabId, closedAt: expect.any(String), closedBy: 'user' }]);
  });
});
