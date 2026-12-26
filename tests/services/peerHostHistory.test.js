// A conversation read from elsewhere: the sessions it went on from, and its images.
const { createPeerHost } = require('../../src/main/services/PeerHost');

const seed = (previous, text = '') => `${text}\n\n<context-handoff previous-session="${previous}" tokens="9">\nnote\n\nsummary\n</context-handoff>`.trim();
const TAB = { tabId: 't1', projectPath: 'C:/site', cliSessionId: 's3', column: 'resting' };

describe('the history of a conversation', () => {
  let sessions, host, images, listener, emitted, outputs;
  beforeEach(() => {
    sessions = {
      s1: [{ role: 'user', text: 'first', uuid: 'u1' }, { role: 'assistant', type: 'text', text: 'one', uuid: 'a1' }],
      s2: [{ role: 'user', text: seed('s1', 'second'), uuid: 'u2' }, { role: 'assistant', type: 'text', text: 'two', uuid: 'a2' }],
      s3: [{ role: 'user', text: seed('s2', 'third'), uuid: 'u3', images: [{ base64: 'AAAA', mediaType: 'image/png' }] }],
    };
    images = {}; outputs = {}; emitted = [];
    host = createPeerHost({
      chat: { sessions: new Map([['live', { tabId: 't1', sdkSessionId: 's3' }]]), pendingPermissions: new Map(), addEventListener: fn => { listener = fn; return () => {}; } },
      readHistory: async (_path, id, { limit }) => { const all = sessions[id] || []; return { messages: all.slice(-limit), total: all.length, truncated: all.length > limit }; },
      readToolOutput: async (_path, id, tool, agent) => (agent ? { success: true, output: `${agent}/${tool}` } : outputs[id]?.[tool] ? { success: true, output: outputs[id][tool] } : { success: false }),
      readImage: async (_path, id, which) => images[`${id}/${which.toolUseId || which.uuid}/${which.index}`] || null,
      readSubagent: async (_path, id, call) => (id === 's1' && call === 'agent1' ? { success: true, steps: [{ type: 'text', text: 'found' }] } : { success: false }),
      shrinkImage: image => ({ ...image, base64: `small:${image.base64}` }),
      projects: async () => [], command: async () => ({}), emit: (guest, ev, data) => emitted.push([guest, ev, data]), guests: () => [], isAllowed: () => true,
    });
    host.start(); host.setTabs([TAB]);
  });
  const open = (guest = 'phone:a', limit = 50) => host.request(guest, 'open', { tabId: 't1', limit });

  test('goes on into the sessions before, in order, up to what was asked', async () => {
    const { history } = await open();
    expect(history.messages.map(message => message.uuid)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3']);
    expect(history).toMatchObject({ truncated: false, total: 5 });
    const short = (await open('phone:a', 3)).history;
    expect(short.messages.map(message => message.uuid)).toEqual(['u2', 'a2', 'u3']);
    expect(short).toMatchObject({ truncated: true, total: null });
  });

  test('ends where a session was deleted, or names itself', async () => {
    delete sessions.s1;
    expect((await open()).history).toMatchObject({ messages: [{ uuid: 'u2' }, { uuid: 'a2' }, { uuid: 'u3' }], truncated: false });
    sessions.s2[0].text = seed('s3');
    expect((await open()).history.messages).toHaveLength(3);
  });

  test('the whole output of a call is found in the session it was made in', async () => {
    outputs.s1 = { tool1: 'all of it' };
    await open();
    expect(await host.request('phone:a', 'tool-output', { tabId: 't1', toolUseId: 'tool1' })).toMatchObject({ output: 'all of it' });
  });

  test('what a subagent did is found in the session that started it, and so are its outputs', async () => {
    await open();
    expect(await host.request('pc:b', 'subagent', { tabId: 't1', agentCallId: 'agent1' })).toMatchObject({ success: true, steps: [{ text: 'found' }] });
    expect(await host.request('pc:b', 'subagent', { tabId: 't1', agentCallId: 'other' })).toMatchObject({ success: false });
    await expect(host.request('pc:b', 'subagent', { tabId: 't1' })).rejects.toMatchObject({ code: 'invalid' });
    expect(await host.request('pc:b', 'tool-output', { tabId: 't1', toolUseId: 'in1', agentCallId: 'agent1' })).toMatchObject({ output: 'agent1/in1' });
  });

  test('a phone is told of the images, a computer has them', async () => {
    expect((await open()).history.messages.at(-1).images).toEqual([{}]);
    expect((await open('pc:b')).history.messages.at(-1).images[0].base64).toBe('AAAA');
  });

  test('an image is asked for by itself, small unless whole, wherever it is', async () => {
    images['s1/tool1/1'] = { base64: 'BBBB', mediaType: 'image/png' };
    await open();
    const ask = more => host.request('phone:a', 'image', { tabId: 't1', toolUseId: 'tool1', index: 1, ...more });
    expect(await ask()).toEqual({ base64: 'small:BBBB', mediaType: 'image/png' });
    expect(await ask({ whole: true })).toEqual({ base64: 'BBBB', mediaType: 'image/png' });
    await expect(ask({ toolUseId: '../x' })).rejects.toMatchObject({ code: 'invalid' });
  });

  test('an image just read is waited for, and one that never comes is said', async () => {
    jest.useFakeTimers();
    try {
      const asked = host.request('phone:a', 'image', { tabId: 't1', uuid: 'u3' });
      images['s3/u3/0'] = { base64: 'CCCC', mediaType: 'image/png' };
      await jest.advanceTimersByTimeAsync(2000);
      expect((await asked).base64).toBe('small:CCCC');
      const never = expect(host.request('phone:a', 'image', { tabId: 't1', uuid: 'nope' })).rejects.toMatchObject({ code: 'no-image' });
      await jest.advanceTimersByTimeAsync(4000); await never;
    } finally { jest.useRealTimers(); }
  });

  test('an image read as it goes does not travel to a phone', async () => {
    await open(); await open('pc:b');
    const message = { type: 'user', uuid: 'r1', tool_use_result: { file: { base64: 'HEAVY' } }, message: { content: [{ type: 'tool_result', tool_use_id: 'tool9', content: [{ type: 'image', source: { type: 'base64', data: 'HEAVY', media_type: 'image/png' } }] }] } };
    listener('chat-message', { sessionId: 'live', message });
    const to = guest => JSON.stringify(emitted.find(([name, ev]) => name === guest && ev === 'chat'));
    expect(to('phone:a')).toContain('"type":"image"'); expect(to('phone:a')).not.toContain('HEAVY');
    expect(to('pc:b')).toContain('HEAVY');
    expect(JSON.stringify((await open()).events)).not.toContain('HEAVY');
    expect(message.tool_use_result.file.base64).toBe('HEAVY'); // the desktop's own, untouched
  });
});
