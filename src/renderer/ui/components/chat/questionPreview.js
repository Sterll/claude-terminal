/**
 * The preview an AskUserQuestion option carries.
 *
 * The CLI lets the model attach `preview` content to an option (a draft
 * message, a mockup, a snippet) and shows it beside the options. The card
 * used to read a `markdown` field the SDK never sends, so every preview was
 * dropped and the user was asked "send this as is?" about a text they had
 * never seen.
 *
 * Each preview is rendered once, into a pane of its own, and the selection
 * only decides which pane shows, so the pane stays in step with whatever
 * selects an option, a click or code that pre-selects one.
 */

/**
 * One pane per option that has a preview, only the first one shown.
 * @param {Array<{ preview?: string }>} options
 * @param {(markdown: string) => string} renderMarkdown sanitising renderer
 * @returns {string} '' when no option has a preview
 */
function previewPanes(options, renderMarkdown) {
  let first = true;
  return (options || []).map((option, i) => {
    if (typeof option?.preview !== 'string' || !option.preview.trim()) return '';
    const hidden = first ? '' : ' hidden';
    first = false;
    return `<div class="chat-question-preview" data-option="${i}"${hidden}>${renderMarkdown(option.preview)}</div>`;
  }).join('');
}

/**
 * Show the selected option's pane, or the first pane while none is
 * selected. A selected option without a preview shows none.
 * @param {Element} group a `.chat-question-group`
 */
function showSelectedPreview(group) {
  const panes = [...(group?.querySelectorAll('.chat-question-preview') || [])];
  if (!panes.length) return;
  const selected = [...group.querySelectorAll('.chat-question-option')].findIndex((o) => o.classList.contains('selected'));
  const shown = selected >= 0 ? String(selected) : panes[0].dataset.option;
  for (const pane of panes) pane.hidden = pane.dataset.option !== shown;
}

module.exports = { previewPanes, showSelectedPreview };
