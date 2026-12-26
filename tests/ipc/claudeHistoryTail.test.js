// Reading a transcript from the end.
//
// `loadSessionHistory` only ever replays the last few hundred messages, but it
// used to stream and JSON.parse the whole file to find them — 28 MB on this
// repository's own session. The tail is now read backwards, block by block,
// which puts the cost in proportion to the window instead of the file.
//
// Everything here is about that read producing exactly what the forward one
// did. The reference is the loader's own sequential path (`limit: 0`, still the
// implementation the tail read replaced), windowed the way the forward reader
// windowed it — so a divergence fails here rather than in a resumed session.

const realOs = require('os');
const fs = require('fs');
const path = require('path');

const TMP_HOME = fs.mkdtempSync(path.join(realOs.tmpdir(), 'ct-history-tail-'));

jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), removeHandler: jest.fn() }
}));

jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: () => global.__CT_TMP_HOME__
}));

global.__CT_TMP_HOME__ = TMP_HOME;

const { loadSessionHistory, loadToolResultOutput, loadHistoryImage, loadSubagentHistory, parseSessionReplay } = require('../../src/main/ipc/claude.ipc');

const PROJECT_PATH = '/tmp/tail-project';
const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function sessionsDir() {
  return path.join(TMP_HOME, '.claude', 'projects', PROJECT_PATH.replace(/[^a-zA-Z0-9]/g, '-'));
}

/** Write raw transcript lines as this project's session file. */
function writeLines(lines, { eol = '\n', trailing = true } = {}) {
  const dir = sessionsDir();
  fs.mkdirSync(dir, { recursive: true });
  const body = lines.join(eol) + (trailing ? eol : '');
  fs.writeFileSync(path.join(dir, `${SESSION_ID}.jsonl`), body, 'utf8');
  return Buffer.byteLength(body, 'utf8');
}

const userLine = (i, text) => JSON.stringify({
  type: 'user', uuid: `u-${i}`, sessionId: SESSION_ID,
  message: { role: 'user', content: text ?? `prompt ${i}` }
});

const assistantLine = (i, extra = {}) => JSON.stringify({
  type: 'assistant', uuid: `a-${i}`, sessionId: SESSION_ID,
  message: {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: `thinking ${i}` },
      { type: 'tool_use', id: `t-${i}`, name: 'Bash', input: { command: `echo ${i}` } },
      { type: 'text', text: `answer ${i}` }
    ],
    ...extra
  }
});

const resultLine = (i, output) => JSON.stringify({
  type: 'user', uuid: `r-${i}`, sessionId: SESSION_ID,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t-${i}`, content: output ?? `out ${i}` }] }
});

/** A conversation of `turns` exchanges; `fat` turns carry an oversized result. */
function conversation(turns, fatEvery = 0, fatBytes = 0) {
  const lines = [];
  for (let i = 0; i < turns; i++) {
    lines.push(userLine(i));
    lines.push(assistantLine(i, i === turns - 1 ? { usage: { input_tokens: 5, cache_read_input_tokens: 1234 } } : {}));
    const fat = fatEvery && i % fatEvery === 0;
    lines.push(resultLine(i, fat ? `out ${i} ` + 'x'.repeat(fatBytes) : undefined));
  }
  return lines;
}

/**
 * What the forward reader would have returned for this window: the whole
 * conversation, cut to the last `limit` messages and realigned onto a user turn.
 */
async function forwardWindow(limit) {
  const all = (await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 0 })).messages;
  if (all.length <= limit) return all;
  let start = all.length - limit;
  for (let i = start; i < all.length; i++) {
    if (all[i].role === 'user') { start = i; break; }
  }
  return all.slice(start);
}

afterAll(() => {
  // Windows releases the transcript's handle asynchronously — see the note in
  // claude.ipc.test.js. Retries, not force, are what make this reliable.
  fs.rmSync(TMP_HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('reading the tail backwards', () => {
  test.each([5, 17, 50, 400])('returns exactly what a forward read would, at limit %i', async (limit) => {
    writeLines(conversation(120));
    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit });
    expect(tail.messages).toEqual(await forwardWindow(limit));
  });

  test('survives lines larger than one read block', async () => {
    // 400 KB of output in a single line, against a 256 KB block: the line is
    // rebuilt from three reads before it can be parsed at all.
    const size = writeLines(conversation(40, 4, 400 * 1024));
    expect(size).toBeGreaterThan(3 * 1024 * 1024);

    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 30 });
    expect(tail.messages).toEqual(await forwardWindow(30));
    expect(tail.messages.length).toBe(30);
  });

  test.each([0, 1, 2, 3, 5, 7, 11])(
    'decodes multi-byte characters split across a block boundary (+%i bytes)',
    async (pad) => {
      // A 4-byte character sits every few bytes through a line well over one
      // block long. Blocks are counted back from the end of the file, so the
      // padding goes *after* the filler — padding before it would move the file
      // and the boundary by the same amount and never change the alignment.
      // Decoding per block instead of per line mangles the character the
      // boundary lands in.
      const filler = '🙂é漢'.repeat(30000); // ~300 KB, well past REVERSE_BLOCK_BYTES
      writeLines([
        userLine(0, filler),
        assistantLine(1),
        resultLine(1, 'z'.repeat(pad))
      ]);

      const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 10 });
      expect(tail.messages[0].text).toBe(filler);
      expect(tail.messages).toEqual(await forwardWindow(10));
    }
  );

  test('reads a transcript written with CRLF breaks', async () => {
    writeLines(conversation(6), { eol: '\r\n' });
    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 10 });
    expect(tail.messages.map(m => m.text || m.toolName)).toContain('prompt 5');
    expect(tail.messages).toEqual(await forwardWindow(10));
  });

  test('an empty file returns an empty conversation', async () => {
    writeLines([], { trailing: false });
    expect(await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 10 }))
      .toEqual({ messages: [], total: 0, truncated: false, contextTokens: 0, contextAt: 0 });
  });

  test('a single line with no trailing newline is still a message', async () => {
    writeLines([userLine(0, 'only prompt')], { trailing: false });
    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 10 });
    expect(tail.messages).toEqual([{ role: 'user', text: 'only prompt', uuid: 'u-0' }]);
    expect(tail.total).toBe(1);
    expect(tail.truncated).toBe(false);
  });

  test('a file of nothing but blank lines is empty, not malformed', async () => {
    writeLines(['', '', '']);
    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 10 });
    expect(tail.messages).toEqual([]);
    expect(tail.truncated).toBe(false);
  });
});

describe('what the tail read reports about the rest of the file', () => {
  test('counts the conversation exactly when it fits in the window', async () => {
    writeLines(conversation(3));
    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 400 });
    expect(tail.total).toBe(15);
    expect(tail.truncated).toBe(false);
  });

  test('reports the count as unknown rather than guessing when it stopped early', async () => {
    writeLines(conversation(200));
    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 50 });
    expect(tail.total).toBeNull();
    expect(tail.truncated).toBe(true);
  });

  test('lines that carry no message are not hidden history', async () => {
    // Exactly `limit` messages, behind a pile of CLI plumbing. The walk has to
    // go past all of it to find out that nothing is actually hidden, otherwise
    // the chat offers to load earlier messages that do not exist.
    const meta = Array.from({ length: 20 }, (_, i) => JSON.stringify({
      type: 'user', uuid: `m-${i}`, isMeta: true, sessionId: SESSION_ID,
      message: { role: 'user', content: 'caveat' }
    }));
    writeLines([...meta, userLine(0), userLine(1), userLine(2)]);

    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 3 });
    expect(tail.truncated).toBe(false);
    expect(tail.total).toBe(3);
    expect(tail.messages).toHaveLength(3);
  });

  test('limit 0 still returns the whole conversation, counted', async () => {
    writeLines(conversation(200));
    const full = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 0 });
    expect(full.messages).toHaveLength(1000);
    expect(full.total).toBe(1000);
    expect(full.truncated).toBe(false);
  });

  test('`until` keeps the forward read, fork point and count included', async () => {
    // The tail read cannot serve a fork: its stop condition is an uuid in the
    // middle of the file, and everything before it is what the fork keeps.
    writeLines(conversation(200));
    const forked = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 50, until: 'a-100' });

    // 100 full turns of five messages, then the forked turn: its prompt and the
    // three blocks of the reply the fork stops on.
    expect(forked.total).toBe(504);
    expect(forked.messages[forked.messages.length - 1]).toMatchObject({ type: 'text', text: 'answer 100' });
    expect(forked.messages.some(m => m.text === 'prompt 101')).toBe(false);
  });
});

describe('context occupancy', () => {
  test('is the same figure the forward read reported', async () => {
    writeLines(conversation(120));
    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 20 });
    const full = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 0 });
    expect(tail.contextTokens).toBe(full.contextTokens);
    expect(tail.contextTokens).toBe(1239);
  });

  test('is found even when it sits well before the replayed window', async () => {
    // The session ended on a long run of subagent frames, which measure their
    // own window and never this one. The walk keeps going back for the figure.
    const lines = [
      assistantLine(0, { usage: { input_tokens: 2, cache_read_input_tokens: 232050, cache_creation_input_tokens: 1675 } })
    ];
    for (let i = 1; i < 300; i++) {
      lines.push(JSON.stringify({
        type: 'assistant', uuid: `s-${i}`, isSidechain: true, sessionId: SESSION_ID,
        message: { role: 'assistant', content: [{ type: 'text', text: `sub ${i}` }], usage: { input_tokens: 7 } }
      }));
    }
    writeLines(lines);

    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 10 });
    expect(tail.contextTokens).toBe(233727);
    expect(tail.truncated).toBe(true);
  });

  test('is zero, not stale, when the transcript never measured it', async () => {
    writeLines([userLine(0), userLine(1)]);
    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 1 });
    expect(tail.contextTokens).toBe(0);
    expect(tail.contextAt).toBe(0);
  });

  // The chat's idle compaction counts the prompt cache's hour from the
  // conversation's last API call, which is when its last measure was written.
  test('says when it was measured, the same way both reads do', async () => {
    const lines = conversation(30).map(line => {
      const obj = JSON.parse(line);
      obj.timestamp = '2026-12-10T08:00:00.000Z';
      return JSON.stringify(obj);
    });
    const last = JSON.parse(lines[lines.length - 2]);
    last.timestamp = '2026-12-10T09:15:30.000Z';
    lines[lines.length - 2] = JSON.stringify(last);
    // A subagent frame written later measures its own window, not this one
    lines.push(JSON.stringify({
      type: 'assistant', uuid: 's-1', isSidechain: true, sessionId: SESSION_ID, timestamp: '2026-12-10T10:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'sub' }], usage: { input_tokens: 7 } }
    }));
    writeLines(lines);

    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 10 });
    const full = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 0 });
    expect(tail.contextAt).toBe(Date.parse('2026-12-10T09:15:30.000Z'));
    expect(full.contextAt).toBe(tail.contextAt);
  });

  test('reports what a compaction left, with the time it ran', async () => {
    writeLines([
      ...conversation(3),
      JSON.stringify({
        type: 'system', subtype: 'compact_boundary', timestamp: '2026-12-10T11:00:00.000Z',
        compactMetadata: { trigger: 'manual', preTokens: 196597, postTokens: 9197 }
      }),
    ]);
    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 50 });
    expect(tail.contextTokens).toBe(9197);
    expect(tail.contextAt).toBe(Date.parse('2026-12-10T11:00:00.000Z'));
    // The replayed notice carries both sizes
    expect(tail.messages.at(-1)).toEqual({ role: 'notice', icon: 'compact', preTokens: 196597, postTokens: 9197 });
  });
});

describe('tool results too large to replay', () => {
  const big = 'y'.repeat(60000);

  test('a clipped result says so, and how much was left behind', async () => {
    writeLines([userLine(0), assistantLine(0), resultLine(0, big)]);
    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 10 });
    const result = tail.messages.find(m => m.role === 'tool_result');

    expect(result.output).toHaveLength(2000);
    expect(result.outputTruncated).toBe(true);
    expect(result.outputLength).toBe(big.length);
  });

  test('a result that fits carries no truncation marker', async () => {
    writeLines([userLine(0), assistantLine(0), resultLine(0, 'short')]);
    const tail = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 10 });
    const result = tail.messages.find(m => m.role === 'tool_result');

    expect(result.output).toBe('short');
    expect(result).not.toHaveProperty('outputTruncated');
  });

  test('the full output comes back on request', async () => {
    writeLines([userLine(0), assistantLine(0), resultLine(0, big)]);
    const res = await loadToolResultOutput(PROJECT_PATH, SESSION_ID, 't-0');

    expect(res.success).toBe(true);
    expect(res.output).toBe(big);
    expect(res.length).toBe(big.length);
    expect(res.truncated).toBe(false);
  });

  test('a result buried under megabytes of later turns is still found', async () => {
    const buried = JSON.stringify({
      type: 'user', uuid: 'r-buried', sessionId: SESSION_ID,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't-buried', content: big }] }
    });
    writeLines([userLine(0), assistantLine(0), buried, ...conversation(40, 4, 400 * 1024)]);

    const res = await loadToolResultOutput(PROJECT_PATH, SESSION_ID, 't-buried');
    expect(res.success).toBe(true);
    expect(res.output).toBe(big);
  });

  test('an output made of content blocks is joined the way replay joins it', async () => {
    writeLines([userLine(0), assistantLine(0), JSON.stringify({
      type: 'user', uuid: 'r-0', sessionId: SESSION_ID,
      message: {
        role: 'user',
        content: [{
          type: 'tool_result', tool_use_id: 't-0',
          content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }]
        }]
      }
    })]);

    const res = await loadToolResultOutput(PROJECT_PATH, SESSION_ID, 't-0');
    expect(res.output).toBe('first\nsecond');
  });

  test('an unknown id and an unknown session both fail rather than throw', async () => {
    writeLines([userLine(0), assistantLine(0), resultLine(0)]);

    expect(await loadToolResultOutput(PROJECT_PATH, SESSION_ID, 't-999'))
      .toMatchObject({ success: false });
    expect(await loadToolResultOutput(PROJECT_PATH, 'no-such-session', 't-0'))
      .toMatchObject({ success: false });
    expect(await loadToolResultOutput(PROJECT_PATH, SESSION_ID, ''))
      .toMatchObject({ success: false });
  });
});

describe('a prompt sent with mentions', () => {
  // ChatService._buildContent puts each resolved mention in a text block of
  // its own, `[Context: <label>]` then the whole file, ahead of what the user
  // typed. The joined text is what the chat replays; the typed text is what
  // an agent reading the tab was told live (tab_read_output).
  const mentionLine = (blocks) => JSON.stringify({
    type: 'user', uuid: 'u-m', sessionId: SESSION_ID,
    message: { role: 'user', content: blocks }
  });

  test('carries what was typed beside the joined text, both reads alike', async () => {
    const file = 'line\n'.repeat(5000);
    writeLines([mentionLine([
      { type: 'text', text: `[Context: @file src/big.js]\n${file}` },
      { type: 'text', text: '[Context: @git]\nM src/big.js' },
      { type: 'text', text: 'Why is this slow?' },
    ])]);

    for (const limit of [50, 0]) {
      const { messages } = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit });
      expect(messages).toHaveLength(1);
      expect(messages[0].typedText).toBe('Why is this slow?');
      expect(messages[0].text).toContain('[Context: @file src/big.js]');
    }
  });

  test('a mention with nothing typed is an empty typed text; a prompt without mentions has none', async () => {
    writeLines([
      mentionLine([{ type: 'text', text: '[Context: @todos]\nTODO: x' }]),
      mentionLine([{ type: 'text', text: 'plain prompt' }]),
      userLine(1, 'string prompt'),
    ]);
    const { messages } = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 50 });
    expect(messages.map((m) => m.typedText)).toEqual(['', undefined, undefined]);
  });
});

describe('the images of a conversation', () => {
  const image = (data, media_type) => ({ type: 'image', source: { type: 'base64', media_type, data } });
  const line = (uuid, content) => JSON.stringify({ type: 'user', uuid, sessionId: SESSION_ID, message: { role: 'user', content } });

  beforeEach(() => writeLines([
    line('u-img', [image('AAAA', 'image/jpeg'), { type: 'text', text: 'look' }]),
    line('u-read', [{ type: 'tool_result', tool_use_id: 't-read', content: [image('BBBB', 'image/png'), image('CCCC', 'image/webp')] }]),
    userLine(1, 'it says t-read and u-img'),
  ]));

  test('a tool result says how many it holds, not what they are', async () => {
    const { messages } = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 50 });
    expect(messages.find((m) => m.toolUseId === 't-read')).toMatchObject({ imageCount: 2 });
    expect(JSON.stringify(messages)).not.toContain('CCCC');
  });

  test('each is read by its place', async () => {
    const read = (which) => loadHistoryImage(PROJECT_PATH, SESSION_ID, which);
    expect(await read({ toolUseId: 't-read', index: 1 })).toEqual({ base64: 'CCCC', mediaType: 'image/webp' });
    expect(await read({ uuid: 'u-img' })).toEqual({ base64: 'AAAA', mediaType: 'image/jpeg' });
    expect(await read({ toolUseId: 't-read', index: 2 })).toBeNull();
    expect(await read({ uuid: 'nobody' })).toBeNull();
    expect(await read({})).toBeNull();
  });
});

describe('what a subagent did', () => {
  const agentLine = (type, content) => JSON.stringify({ type, isSidechain: true, sessionId: SESSION_ID, message: { role: type, content } });
  const agentsDir = () => path.join(sessionsDir(), SESSION_ID, 'subagents');

  beforeEach(() => {
    writeLines([userLine(1), assistantLine(1)]);
    fs.mkdirSync(agentsDir(), { recursive: true });
    fs.writeFileSync(path.join(agentsDir(), 'agent-x.meta.json'), '{"toolUseId":"call-x"}');
    fs.writeFileSync(path.join(agentsDir(), 'agent-half.meta.json'), '{"toolUse');
    fs.writeFileSync(path.join(agentsDir(), 'agent-a1.meta.json'), '{"agentType":"Explore","toolUseId":"call-1"}');
    fs.writeFileSync(path.join(agentsDir(), 'agent-a1.jsonl'), [
      agentLine('user', 'the brief'),
      agentLine('assistant', [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'Looking.' }]),
      agentLine('assistant', [{ type: 'tool_use', id: 'in-1', name: 'Read', input: { file_path: 'a.png' } }]),
      agentLine('user', [{ type: 'tool_result', tool_use_id: 'in-1', content: [
        { type: 'text', text: 'here' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ] }]),
      'not json',
      agentLine('assistant', [{ type: 'tool_use', id: 'in-2', name: 'Write', input: { content: 'z'.repeat(50000) } }]),
    ].join('\n'));
  });
  afterAll(() => fs.rmSync(path.join(sessionsDir(), SESSION_ID), { recursive: true, force: true }));

  test('is read from its own transcript, in order, long inputs cut', async () => {
    const { success, steps } = await loadSubagentHistory(PROJECT_PATH, SESSION_ID, 'call-1');
    expect(success).toBe(true);
    expect(steps.slice(0, 2)).toEqual([
      { type: 'text', text: 'Looking.' },
      { type: 'tool', toolUseId: 'in-1', toolName: 'Read', toolInput: { file_path: 'a.png' }, done: true },
    ]);
    expect(steps[2]).toMatchObject({ toolUseId: 'in-2', done: false });
    expect(steps[2].toolInput.content.length).toBeLessThan(21000);
  });

  test('so are the output and the images of its calls', async () => {
    expect(await loadToolResultOutput(PROJECT_PATH, SESSION_ID, 'in-1', 'call-1')).toMatchObject({ success: true, output: 'here\n' });
    expect(await loadHistoryImage(PROJECT_PATH, SESSION_ID, { toolUseId: 'in-1', agentCallId: 'call-1' })).toEqual({ base64: 'AAAA', mediaType: 'image/png' });
    // The session's own transcript does not hold them.
    expect(await loadToolResultOutput(PROJECT_PATH, SESSION_ID, 'in-1')).toMatchObject({ success: false });
  });

  test('an agent nobody knows, or whose transcript is gone, is said', async () => {
    expect(await loadSubagentHistory(PROJECT_PATH, SESSION_ID, 'call-9')).toMatchObject({ success: false });
    expect(await loadSubagentHistory(PROJECT_PATH, SESSION_ID, 'call-x')).toMatchObject({ success: false });
    expect(await loadSubagentHistory(PROJECT_PATH, SESSION_ID, undefined)).toMatchObject({ success: false });
  });
});

test('a replayed call says which it is and how many images it returned', async () => {
  writeLines([
    JSON.stringify({ type: 'assistant', sessionId: SESSION_ID, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't-see', name: 'mcp__rbx__see', input: {} }] } }),
    JSON.stringify({ type: 'user', sessionId: SESSION_ID, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't-see', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] } }),
  ]);
  const { steps } = await parseSessionReplay(PROJECT_PATH, SESSION_ID);
  expect(steps).toEqual([expect.objectContaining({ toolUseId: 't-see', imageCount: 1 })]);
  expect(JSON.stringify(steps)).not.toContain('AAAA');
});
