/**
 * What a `/compact` turn prints, read back as hook reports.
 *
 * The CLI answers /compact with "Compacted", then one line per hook it ran
 * around the compaction:
 *
 *   PreCompact [<command>] completed successfully: <output>
 *   PreCompact [<command>] failed: <stderr>
 *
 * <command> is the hook's whole command line from settings.json. For some
 * tools that is a page of inline shell, so the notice used to print a wall of
 * text after every compaction. The chat now shows one summary line and folds
 * the reports under it.
 *
 * Anything that does not read as exactly that shape returns null, and the
 * caller shows the text as it came: a CLI that changes its wording costs the
 * condensed view, never the information.
 */

const PREFIX = /^Compacted\b[ \t]*/;
// A report begins its own line with an event name and an opening bracket
const REPORT_START = /\n(?=[A-Z][A-Za-z]+ \[)/;
// The command can hold brackets of its own (`[ -z "$X" ]`), so it ends at the
// first `] completed successfully` / `] failed`, not at the first `]`
const REPORT = /^([A-Z][A-Za-z]+) \[([\s\S]*?)\] (completed successfully|failed)(?::[ \t]?([\s\S]*))?$/;

/**
 * @param {string} text  The result text of a slash command turn
 * @returns {{hooks: Array<{event: string, command: string, ok: boolean, output: string}>}|null}
 *   null when the text is not a /compact report with at least one hook in it
 */
function parseCompactReport(text) {
  if (typeof text !== 'string') return null;
  const prefix = PREFIX.exec(text);
  if (!prefix) return null;
  const rest = text.slice(prefix[0].length).trim();
  if (!rest) return null;

  const hooks = [];
  for (const part of rest.split(REPORT_START)) {
    const m = REPORT.exec(part.trim());
    if (!m) return null;
    hooks.push({
      event: m[1],
      command: m[2],
      ok: m[3] === 'completed successfully',
      output: (m[4] || '').trim(),
    });
  }
  return { hooks };
}

/**
 * The notice for a parsed report: a summary line, the hooks folded under it.
 *
 * @param {{hooks: Array}} report  From parseCompactReport
 * @param {{t: Function, escapeHtml: Function, icon: string}} deps
 * @returns {HTMLElement}
 */
function buildCompactReport(report, { t, escapeHtml, icon }) {
  const total = report.hooks.length;
  const failed = report.hooks.filter(h => !h.ok).length;
  const summary = failed
    ? t('chat.compactHooksFailed', { failed, total })
    : t('chat.compactHooksOk', { total });

  const items = report.hooks.map(h => `
    <li class="chat-compact-hook${h.ok ? '' : ' failed'}">
      <div class="chat-compact-hook-head">
        <span class="chat-compact-hook-event">${escapeHtml(h.event)}</span>
        <span class="chat-compact-hook-status">${escapeHtml(t(h.ok ? 'chat.compactHookOk' : 'chat.compactHookFailed'))}</span>
        <code class="chat-compact-hook-command">${escapeHtml(h.command)}</code>
      </div>
      ${h.output ? `<pre class="chat-compact-hook-output">${escapeHtml(h.output)}</pre>` : ''}
    </li>`).join('');

  const el = document.createElement('div');
  el.className = 'chat-system-notice chat-compact-hooks' + (failed ? ' has-failure' : '');
  el.innerHTML = `<span class="chat-system-notice-icon">${icon}</span>`
    + `<details class="chat-compact-hooks-details">`
    + `<summary class="chat-system-notice-text">${escapeHtml(summary)}</summary>`
    + `<ul class="chat-compact-hooks-list">${items}</ul>`
    + `</details>`;
  // The tooltip is set as a property, never through markup: a command is free
  // text and must not depend on how the caller's escapeHtml treats quotes
  el.querySelectorAll('.chat-compact-hook-command').forEach((node, i) => {
    node.title = report.hooks[i].command;
  });
  return el;
}

module.exports = { parseCompactReport, buildCompactReport };
