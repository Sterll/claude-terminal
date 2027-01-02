/**
 * The @tickets mention with no ticket tracker connected.
 *
 * It stays in the @ menu, but its empty list used to read "No results", which
 * says "no open ticket" rather than "nothing is connected". The source now
 * says why it is empty and where to connect one, and remembers that answer
 * for a few seconds so redrawing the dropdown does not ask the main process
 * again on every keystroke.
 */

'use strict';

const issueSource = require('../../src/renderer/services/mention-sources/issue.source');
const { t } = require('../../src/renderer/i18n');

let now;
let previousApi;

function bridge(connections) {
  return {
    connections: jest.fn(async () => connections),
    listIssues: jest.fn(async () => ({ ok: true, issues: [] })),
  };
}

beforeEach(() => {
  issueSource._reset();
  now = 1_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  previousApi = window.electron_api;
});

afterEach(() => {
  window.electron_api = previousApi;
  jest.restoreAllMocks();
});

describe('@tickets with no tracker connected', () => {
  test('the empty list says no tracker is connected and where to connect one', async () => {
    window.electron_api = { ...previousApi, issueTrackers: bridge({ ok: true, connections: [] }) };
    expect(await issueSource.getData()).toEqual([]);
    const text = issueSource.emptyText();
    expect(text).toBe(t('chat.mentionTicketsNoTracker'));
    expect(text).not.toBe('chat.mentionTicketsNoTracker');
    expect(text).not.toBe(t('chat.mentionNoResults'));
  });

  test('a connection whose adapter this build lacks counts as none', async () => {
    const api = bridge({ ok: true, connections: [{ id: 'c1', available: false }] });
    window.electron_api = { ...previousApi, issueTrackers: api };
    await issueSource.getData();
    expect(issueSource.emptyText()).toBe(t('chat.mentionTicketsNoTracker'));
    expect(api.listIssues).not.toHaveBeenCalled();
  });

  test('the answer is kept a few seconds, then asked again so a new connection shows', async () => {
    const api = bridge({ ok: true, connections: [] });
    window.electron_api = { ...previousApi, issueTrackers: api };
    await issueSource.getData();
    await issueSource.getData();
    now += 1_000;
    await issueSource.getData();
    expect(api.connections).toHaveBeenCalledTimes(1);

    now += 5_000;
    api.connections.mockResolvedValueOnce({ ok: true, connections: [{ id: 'c1', available: true, providerName: 'Linear' }] });
    api.listIssues.mockResolvedValueOnce({ ok: true, issues: [{ ref: 'linear:ENG-142', key: 'ENG-142', title: 'Crash', state: { name: 'Todo' } }] });
    const items = await issueSource.getData();
    expect(api.connections).toHaveBeenCalledTimes(2);
    expect(items.map((i) => i.issue.key)).toEqual(['ENG-142']);
    expect(issueSource.emptyText()).toBeNull();
  });

  test('a list that could not be read does not claim none is connected, and is asked again', async () => {
    const api = bridge({ ok: false, error: 'busy' });
    window.electron_api = { ...previousApi, issueTrackers: api };
    await issueSource.getData();
    expect(issueSource.emptyText()).toBeNull();
    await issueSource.getData();
    expect(api.connections).toHaveBeenCalledTimes(2);
  });
});

describe('@tickets with a tracker connected', () => {
  test('a key that names its repository makes a chip, and is asked for whole when it is sent', async () => {
    const issue = { ref: 'github:acme/api.server#12', key: 'acme/api.server#12', title: 'Rate limit', state: { name: 'Open' } };
    const api = { ...bridge({ ok: true, connections: [{ id: 'c2', available: true }] }), getIssue: jest.fn(async () => ({ ok: true, issue })) };
    api.listIssues.mockResolvedValueOnce({ ok: true, issues: [issue] });
    window.electron_api = { ...previousApi, issueTrackers: api };
    const [item] = await issueSource.getData();
    const chip = issueSource.getChipData(item);
    expect(chip.label).toBe('@acme/api.server#12');
    const linkTicket = jest.fn();
    const text = await issueSource.resolve(chip.data, { linkTicket });
    expect(api.getIssue).toHaveBeenCalledWith('c2', 'acme/api.server#12');
    expect(linkTicket).toHaveBeenCalledWith({ ref: issue.ref, connectionId: 'c2', title: 'Rate limit' }, 'mention');
    expect(text).toContain('<ticket key="acme/api.server#12">');
    expect(text).toContain('# acme/api.server#12: Rate limit');
  });

  test('an empty list keeps the generic text', async () => {
    window.electron_api = { ...previousApi, issueTrackers: bridge({ ok: true, connections: [{ id: 'c1', available: true }] }) };
    expect(await issueSource.getData()).toEqual([]);
    expect(issueSource.emptyText()).toBeNull();
  });
});
