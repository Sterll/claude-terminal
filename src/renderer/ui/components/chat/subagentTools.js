/**
 * The calls inside a subagent card: one row each, whose result opens under it.
 *
 * A row holds the call's input and nothing else. Its output is read back from
 * the subagent's own transcript when the row is opened, since a subagent makes
 * hundreds of calls and nobody opens most of them.
 *
 * A card whose calls were not seen live (a conversation opened again, a
 * background agent past its turn) is filled from that same transcript when it
 * is opened. Such a card is read again each time: the agent may still be at it.
 */

const { escapeHtml } = require('../../../utils/dom');
const { t } = require('../../../i18n');
const { extractResultText } = require('./resultParsing');
const { imagesOfResult } = require('./toolImages');
const { setToolStatus } = require('./toolStatus');
const { toolOutcome } = require('../../../../shared/tool-outcome');

/** Calls drawn elsewhere than in a card. */
const HIDDEN_TOOLS = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);
/** Calls whose input says it all. */
const INPUT_ONLY = new Set(['Write', 'Edit']);
const DETAIL_LENGTH = 60;

/**
 * @param {object} deps
 * @param {(name: string) => string} deps.icon HTML
 * @param {(name: string) => string} deps.label HTML
 * @param {(name: string, input: object) => string} deps.detail text
 * @param {(name: string, input: object, output: string, result: { images?: string[], done?: boolean, outcome?: string }) => Promise<string>} deps.format HTML
 * @param {(which: { toolUseId: string, agentCallId: string }) => Promise<{ success: boolean, output?: string }>} deps.loadOutput
 * @param {(agentCallId: string) => Promise<{ success: boolean, steps?: Array<object> }>} deps.loadHistory
 */
function createSubagentTools({ icon, label, detail, format, loadOutput, loadHistory }) {
  const inputs = new WeakMap();

  const shown = name => !HIDDEN_TOOLS.has(name);

  /** A row for a call, its input still to come when it is streamed. */
  function createRow({ name, toolUseId, input }) {
    const row = document.createElement('div');
    row.className = 'sa-tool';
    row.dataset.toolName = name;
    row.title = name;
    if (toolUseId) row.dataset.toolUseId = toolUseId;
    row.innerHTML = `
      <div class="sa-tool-icon">${icon(name)}</div>
      <span class="sa-tool-name">${label(name)}</span>
      <span class="sa-tool-detail"></span>
      <div class="sa-tool-status"><div class="chat-tool-spinner"></div></div>
    `;
    if (input) setInput(row, input);
    return row;
  }

  function setInput(row, input) {
    inputs.set(row, input);
    const text = detail(row.dataset.toolName, input) || '';
    if (text) row.querySelector('.sa-tool-detail').textContent = text.length > DETAIL_LENGTH ? `...${text.slice(3 - DETAIL_LENGTH)}` : text;
    if (!row.dataset.toolUseId) return;
    row.classList.add('expandable');
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-expanded', 'false');
  }

  function markDone(row, outcome = 'done') {
    row.dataset.outcome = outcome;
    setToolStatus(row.querySelector('.sa-tool-status'), outcome);
  }

  const panelOf = row => (row.nextElementSibling?.classList.contains('sa-tool-result') ? row.nextElementSibling : null);

  function close(row) {
    panelOf(row)?.remove();
    row.classList.remove('open');
    row.setAttribute('aria-expanded', 'false');
  }

  const notice = text => `<div class="chat-tool-output-notice error">${escapeHtml(text)}</div>`;
  const loading = () => `<div class="chat-tool-output-loading"><span class="chat-tool-spinner"></span><span>${escapeHtml(t('chat.toolOutputLoading'))}</span></div>`;

  /** @param {{ output: string, images: string[] }} [result] when it is at hand */
  async function open(row, result) {
    close(row);
    const card = row.closest('.chat-subagent-card');
    const name = row.dataset.toolName;
    const input = inputs.get(row) || {};
    const panel = document.createElement('div');
    panel.className = 'sa-tool-result';
    panel.dataset.toolUseId = row.dataset.toolUseId;
    if (card?.dataset.agentCallId) panel.dataset.agentCallId = card.dataset.agentCallId;
    row.after(panel);
    row.classList.add('open');
    row.setAttribute('aria-expanded', 'true');

    let output = result?.output || '';
    let done = !!result;
    let failed = '';
    // A write that did not go through has its reason to show.
    if (!result && (!INPUT_ONLY.has(name) || (row.dataset.outcome || 'done') !== 'done')) {
      panel.innerHTML = loading();
      const res = await loadOutput({ toolUseId: row.dataset.toolUseId, agentCallId: panel.dataset.agentCallId }).catch(() => null);
      done = !!res?.success;
      output = res?.output || '';
      // A call still running has no result yet, and that is no failure.
      if (!done && card?.classList.contains('done')) failed = notice(t('chat.subagentOutputMissing'));
    }
    const html = failed + await format(name, input, output, { images: result?.images, done, outcome: row.dataset.outcome });
    // Closed, or its result came, while this was read.
    if (panel.isConnected) panel.innerHTML = html;
  }

  /** A call's result, as the subagent got it. */
  function settle(row, block) {
    const outcome = toolOutcome(block.is_error, extractResultText(block));
    markDone(row, outcome);
    if (panelOf(row) && (outcome !== 'done' || !INPUT_ONLY.has(row.dataset.toolName))) {
      open(row, { output: extractResultText(block), images: imagesOfResult(block.content) });
    }
  }

  /** Fills a card from the subagent's transcript, unless its calls were all drawn as they came. */
  async function fill(card) {
    const body = card.querySelector('.chat-subagent-body');
    const { agentCallId, fromTranscript, missedFrames } = card.dataset;
    if (!body || !agentCallId || (body.childElementCount && !fromTranscript && !missedFrames)) return;
    if (!body.childElementCount) body.innerHTML = loading();
    const res = await loadHistory(agentCallId).catch(() => null);
    if (!card.isConnected) return;
    if (!res?.success || !res.steps?.length) {
      // Whatever was drawn live is better than nothing.
      if (!body.querySelector('.sa-tool, .sa-text')) body.innerHTML = notice(t('chat.subagentHistoryMissing'));
      card.dataset.fromTranscript = '1';
      return;
    }
    card.dataset.fromTranscript = '1';
    delete card.dataset.missedFrames;
    const drawn = document.createDocumentFragment();
    for (const step of res.steps) {
      if (step.type === 'text') {
        const text = document.createElement('div');
        text.className = 'sa-text';
        text.textContent = step.text;
        drawn.appendChild(text);
      } else if (shown(step.toolName)) {
        const row = createRow({ name: step.toolName, toolUseId: step.toolUseId, input: step.toolInput });
        if (step.done || card.classList.contains('done')) markDone(row, step.outcome);
        drawn.appendChild(row);
      }
    }
    body.replaceChildren(drawn);
  }

  /** @returns {boolean} whether the event opened or closed a row */
  function handleToggle(target) {
    const row = target.closest?.('.sa-tool.expandable');
    if (!row) return false;
    if (panelOf(row)) close(row);
    else open(row);
    return true;
  }

  return { shown, createRow, setInput, markDone, settle, fill, handleToggle };
}

module.exports = { createSubagentTools };
