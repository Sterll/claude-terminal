/**
 * Moving a project's running conversations to another account from the
 * account menu, and what they take along.
 *
 * Every conversation of the project moves at once, and each one re-reads its
 * whole history on the new account, which has none of it in its prompt cache.
 * Several large tabs moved together is how a switch used to take a big piece
 * of the 5-hour budget in one go. So when a conversation is large enough, the
 * confirmation says what the full history costs and offers a summary instead.
 */

jest.mock('../../src/renderer/state/projects.state', () => ({
  setProjectAccount: jest.fn(),
  getProjectAccount: jest.fn(() => null),
  getProject: jest.fn(() => ({ id: 'p1', name: 'Demo', path: '/tmp/demo' })),
}));
jest.mock('../../src/renderer/state/accounts.state', () => ({
  getAccounts: jest.fn(() => []),
  getDefaultAccount: jest.fn(() => null),
  getAccountForProject: jest.fn(() => null),
  projectFollowsDefault: jest.fn(() => true),
}));
jest.mock('../../src/renderer/ui/components/RemoteHostBadge', () => ({
  refuseForRemote: jest.fn(() => false),
}));

let mockTerminals = [];
jest.mock('../../src/renderer/state', () => ({
  getProjectIndex: jest.fn(() => 0),
  getTerminalsForProject: jest.fn(() => mockTerminals),
}));

const { setProjectAccount } = require('../../src/renderer/state/projects.state');
const settings = require('../../src/renderer/state/settings.state');
const { applyProjectAccount } = require('../../src/renderer/ui/components/AccountMenu');

const flush = () => new Promise(r => setTimeout(r, 0));

function chatTab({ tokens, canSummarize = true }) {
  return {
    mode: 'chat',
    chatView: {
      getSessionId: () => 'chat-1',
      getContextTokens: () => tokens,
      canCarryOnSummary: () => canSummarize,
      switchAccount: jest.fn(async () => true),
    },
  };
}

const dialog = () => document.getElementById('account-move-modal');
const confirmButton = () => document.querySelector('#account-move-modal [data-action="confirm"]');

beforeEach(() => {
  document.body.innerHTML = '';
  setProjectAccount.mockClear();
  settings.setSetting('accountSwitchCarry', 'summary');
});

test('large conversations are offered a summary, and move on it', async () => {
  const big = chatTab({ tokens: 400000 });
  const other = chatTab({ tokens: 250000 });
  mockTerminals = [big, other];

  const pending = applyProjectAccount('p1', 'acc-team');
  await flush();

  // What the two of them would re-read on the new account
  expect(dialog().querySelector('.account-carry').textContent).toContain('650k');
  confirmButton().click();
  await expect(pending).resolves.toBe(true);

  expect(setProjectAccount).toHaveBeenCalledWith('p1', 'acc-team');
  expect(big.chatView.switchAccount).toHaveBeenCalledWith('acc-team', { carry: 'summary' });
  expect(other.chatView.switchAccount).toHaveBeenCalledWith('acc-team', { carry: 'summary' });
});

test('the full history can still be picked, and is remembered', async () => {
  const big = chatTab({ tokens: 400000 });
  mockTerminals = [big];

  const pending = applyProjectAccount('p1', 'acc-team');
  await flush();
  dialog().querySelector('input[name="account-carry"][value="full"]').click();
  confirmButton().click();
  await expect(pending).resolves.toBe(true);

  expect(big.chatView.switchAccount).toHaveBeenCalledWith('acc-team', { carry: 'full' });
  expect(settings.getSetting('accountSwitchCarry')).toBe('full');
});

test('small conversations get the plain confirmation, and move with their history', async () => {
  const small = chatTab({ tokens: 12000 });
  mockTerminals = [small];

  const pending = applyProjectAccount('p1', 'acc-team');
  await flush();

  expect(dialog()).toBeNull();
  document.querySelector('.confirm-overlay .confirm-btn-ok').click();
  await expect(pending).resolves.toBe(true);
  expect(small.chatView.switchAccount).toHaveBeenCalledWith('acc-team', { carry: 'full' });
});

test('cancelling moves nothing', async () => {
  const big = chatTab({ tokens: 400000 });
  mockTerminals = [big];

  const pending = applyProjectAccount('p1', 'acc-team');
  await flush();
  document.querySelector('#account-move-modal [data-action="cancel"]').click();

  await expect(pending).resolves.toBe(false);
  expect(setProjectAccount).not.toHaveBeenCalled();
  expect(big.chatView.switchAccount).not.toHaveBeenCalled();
});

test('the dialog names the account the tab moves to and says what the button does', async () => {
  const { getAccounts } = require('../../src/renderer/state/accounts.state');
  getAccounts.mockReturnValueOnce([{ id: 'acc-team', name: 'Team' }]);
  mockTerminals = [chatTab({ tokens: 400000 })];

  const pending = applyProjectAccount('p1', 'acc-team');
  await flush();

  expect(dialog().querySelector('.modal-header h3').textContent).toBe('Switch to Team');
  expect(confirmButton().textContent.trim()).toBe('Switch account');
  // One conversation is one conversation, not "1 conversation(s)".
  expect(dialog().querySelector('.account-switch-scope').textContent)
    .toBe('The running conversation will restart on the new account and pick up where it stopped.');
  // The cost sits in its own chip rather than mid-sentence.
  expect(dialog().querySelector('.account-carry-cost').textContent).toBe('400k uncached');

  dialog().querySelector('[data-action="cancel"]').click();
  await expect(pending).resolves.toBe(false);
});
