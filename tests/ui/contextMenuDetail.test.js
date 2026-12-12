/**
 * A context menu row with a second, muted line under its label
 * (ContextMenu `detail`): the "your turn" list says there why a session
 * waits and where it is (terminal/yourTurn.js).
 */

const { ContextMenu } = require('../../src/renderer/ui/components/ContextMenu');

describe('ContextMenu detail line', () => {
  let cm;

  beforeEach(() => {
    jest.useFakeTimers();
    document.body.innerHTML = '';
    cm = new ContextMenu();
  });

  afterEach(() => {
    cm.hideContextMenu();
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  test('a row with a detail shows it under the label, escaped', () => {
    cm.showContextMenu({ x: 10, y: 10, target: 't', items: [{ label: 'deploy', detail: 'Question · <b>ENG-101</b>', onClick() {} }] });
    const row = document.querySelector('.context-menu-item');
    expect(row.querySelector('.context-menu-text .context-menu-label').textContent).toBe('deploy');
    const detail = row.querySelector('.context-menu-text .context-menu-detail');
    expect(detail.textContent).toBe('Question · <b>ENG-101</b>');
    expect(detail.querySelector('b')).toBeNull();
  });

  test('a row without one keeps its single label', () => {
    cm.showContextMenu({ x: 10, y: 10, target: 't', items: [{ label: 'Rename', onClick() {} }] });
    const row = document.querySelector('.context-menu-item');
    expect(row.querySelector('.context-menu-text')).toBeNull();
    expect(row.querySelector('.context-menu-label').textContent).toBe('Rename');
  });
});
