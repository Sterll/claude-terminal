/**
 * The Notify node's webhook channels.
 *
 * A task's notification carries Claude's final reply, which can run far past
 * the 2000 characters Discord accepts in a message's content. Discord answers
 * that with a 400, and fetch resolves on a 400, so the notification used to be
 * lost without a line anywhere.
 */

const notify = require('../../src/main/workflow-nodes/notify.node');

const WEBHOOK = 'https://discord.com/api/webhooks/1/abc';

let fetchMock;
let warnSpy;

beforeEach(() => {
  fetchMock = jest.fn(async () => ({ ok: true, status: 204, text: async () => '' }));
  global.fetch = fetchMock;
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  delete global.fetch;
  warnSpy.mockRestore();
});

const send = message => notify.run({ title: 'T', message, channels: `discord=${WEBHOOK}` }, new Map(), null, {});
const sentContent = () => JSON.parse(fetchMock.mock.calls[0][1].body).content;

describe('notify node, discord channel', () => {
  test('sends a short message as it is', async () => {
    await send('All good.');
    expect(sentContent()).toBe('All good.');
  });

  test('cuts a reply Discord would refuse, keeping its start', async () => {
    const reply = 'a'.repeat(5000);
    await send(reply);
    const content = sentContent();
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content.endsWith('…')).toBe(true);
    expect(reply.startsWith(content.slice(0, -1))).toBe(true);
  });

  test('never splits a character in two when it cuts', async () => {
    await send('😀'.repeat(3000));
    const content = sentContent();
    expect(Array.from(content.slice(0, -1)).every(c => c === '😀')).toBe(true);
  });

  test('says when the webhook refuses the message', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400, text: async () => '{"content":["Must be 2000 or fewer in length."]}' });
    await send('x');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('HTTP 400'));
  });
});
