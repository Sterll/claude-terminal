'use strict';

/**
 * Transcripts as Claude Code writes them, for the tests of the search across
 * conversations: one JSON.stringify per line, ids and times of their own.
 */

const fs = require('fs');
const path = require('path');
const { encodeProjectPath } = require('../../src/shared/session-dirs');

let count = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`;

const base = (type, at, extra) => ({
  parentUuid: null, isSidechain: false, userType: 'external', uuid: uuid(), timestamp: new Date(at).toISOString(), type, ...extra,
});

/** What the user typed. */
const user = (content, at = Date.now(), extra = {}) => base('user', at, { message: { role: 'user', content }, ...extra });
/** What Claude answered: a string is its prose. */
const claude = (content, at = Date.now(), extra = {}) => base('assistant', at, {
  message: { role: 'assistant', model: 'claude-test', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content }, ...extra,
});
const toolResult = (output, at = Date.now()) => base('user', at, {
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: output }] }, toolUseResult: { stdout: output },
});
/** A message sent while a turn ran, which the CLI records as an attachment. */
const queued = (prompt, at = Date.now(), attachment = {}) => base('attachment', at, { attachment: { type: 'queued_command', prompt, commandMode: 'prompt', ...attachment } });

const toText = (lines) => lines.map((line) => `${typeof line === 'string' ? line : JSON.stringify(line)}\n`).join('');

/** Where the transcript of a session started in `cwd` is. */
function fileOf(projectsRoot, cwd, sessionId) {
  return path.join(projectsRoot, encodeProjectPath(cwd), `${sessionId}.jsonl`);
}

function write(projectsRoot, cwd, sessionId, lines) {
  const file = fileOf(projectsRoot, cwd, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, toText(lines));
  return file;
}

function append(file, lines) {
  fs.appendFileSync(file, toText(lines));
}

module.exports = { user, claude, toolResult, queued, toText, fileOf, write, append };
