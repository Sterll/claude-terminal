/** Changed lines, coloured, scrolling sideways on their own. */
import { h } from '../dom.js';
import { t } from '../i18n.js';

export function diffView(rows, { max = 2000 } = {}) {
  const shown = rows.slice(0, max), numbered = shown.some(row => row.line !== null);
  return h('div.diff', { tabIndex: 0 }, h('div.diff-lines', null, shown.map(row => (row.type === 'hunk'
    ? h('div.dl.hunk', null, row.text || '…')
    : h(`div.dl.${row.type}`, null, numbered && h('span.no', null, row.line ?? ''), h('span.sign', { 'aria-hidden': 'true' }, { add: '+', del: '-', same: ' ' }[row.type]), h('span.text', null, row.text || ' '))))),
  rows.length > max ? h('p.diff-more', null, t('git.more', { count: rows.length - max })) : null);
}
