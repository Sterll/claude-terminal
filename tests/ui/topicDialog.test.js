/**
 * The new topic dialog: a name and a colour, like Chrome's group editor.
 *
 * It replaced a bare showPrompt() that asked for the name only, so the colour
 * was always the one picked for the user. The colour offered is still that
 * one (the caller passes pickColor's answer); the dialog only lets it change.
 */

const { showNewTopicDialog } = require('../../src/renderer/ui/components/terminal/topicDialog');
const { COLORS } = require('../../src/renderer/ui/components/terminal/topics');

const dialog = () => document.querySelector('#topic-new-modal');
const nameInput = () => dialog().querySelector('#topic-new-name');
const createBtn = () => dialog().querySelector('[data-action="confirm"]');
const swatch = (c) => dialog().querySelector(`.topic-dialog-swatch[data-color="${c}"]`);
const selected = () => [...dialog().querySelectorAll('.topic-dialog-swatch.selected')].map(b => b.dataset.color);
const type = (value) => {
  nameInput().value = value;
  nameInput().dispatchEvent(new Event('input'));
};

afterEach(() => {
  document.body.innerHTML = '';
});

test('it offers the name and the colour it is given, with the whole palette', () => {
  showNewTopicDialog({ name: 'Checkout plan', color: 'green' });
  expect(nameInput().value).toBe('Checkout plan');
  expect([...dialog().querySelectorAll('.topic-dialog-swatch')].map(b => b.dataset.color)).toEqual(COLORS);
  expect(selected()).toEqual(['green']);
  expect(swatch('green').getAttribute('aria-pressed')).toBe('true');
  // Each swatch is named, for the tooltip and for assistive tech.
  expect(swatch('purple').getAttribute('aria-label')).toBe('Violet');
});

test('a colour outside the palette falls back to its first one', () => {
  showNewTopicDialog({ name: 'x', color: 'teal' });
  expect(selected()).toEqual([COLORS[0]]);
});

test('creating answers the name typed and the colour picked', async () => {
  const answer = showNewTopicDialog({ name: 'Checkout plan', color: 'green' });
  type('Checkout');
  swatch('orange').click();
  expect(selected()).toEqual(['orange']);
  expect(swatch('green').getAttribute('aria-pressed')).toBe('false');
  createBtn().click();
  await expect(answer).resolves.toEqual({ name: 'Checkout', color: 'orange', pilot: false });
});

test('Enter in the name creates it', async () => {
  const answer = showNewTopicDialog({ name: 'Billing', color: 'red' });
  nameInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await expect(answer).resolves.toEqual({ name: 'Billing', color: 'red', pilot: false });
});

test('a topic needs a name: Create waits for one', async () => {
  const answer = showNewTopicDialog({ name: '', color: 'blue' });
  expect(createBtn().disabled).toBe(true);
  nameInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  type('   ');
  expect(createBtn().disabled).toBe(true);
  type('Auth');
  expect(createBtn().disabled).toBe(false);
  createBtn().click();
  await expect(answer).resolves.toEqual({ name: 'Auth', color: 'blue', pilot: false });
});

test('cancelling, closing or Escape answers null', async () => {
  let answer = showNewTopicDialog({ name: 'x', color: 'blue' });
  dialog().querySelector('[data-action="cancel"]').click();
  await expect(answer).resolves.toBeNull();

  document.body.innerHTML = '';
  answer = showNewTopicDialog({ name: 'x', color: 'blue' });
  dialog().querySelector('.modal-close').click();
  await expect(answer).resolves.toBeNull();

  document.body.innerHTML = '';
  answer = showNewTopicDialog({ name: 'x', color: 'blue' });
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await expect(answer).resolves.toBeNull();
});

describe('the pilot, opt-in', () => {
  const pilotBox = () => dialog().querySelector('#topic-new-pilot');

  test('offered unticked to a tab that can pilot, with what a pilot does said under it', async () => {
    const answer = showNewTopicDialog({ name: 'Checkout', color: 'blue', canPilot: true });
    expect(pilotBox().type).toBe('checkbox');
    expect(pilotBox().checked).toBe(false);
    expect(dialog().querySelector('.topic-dialog-pilot label').textContent.trim()).toBe('This topic has a pilot');
    const hint = dialog().querySelector('#topic-new-pilot-hint');
    expect(pilotBox().getAttribute('aria-describedby')).toBe('topic-new-pilot-hint');
    expect(hint.textContent).toContain('plans the topic and receives what its other sessions report');
    // Left as offered, the topic only groups tabs.
    createBtn().click();
    await expect(answer).resolves.toEqual({ name: 'Checkout', color: 'blue', pilot: false });
  });

  test('ticked, the answer asks for a pilot', async () => {
    const answer = showNewTopicDialog({ name: 'Checkout', color: 'blue', canPilot: true });
    pilotBox().click();
    nameInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await expect(answer).resolves.toEqual({ name: 'Checkout', color: 'blue', pilot: true });
  });

  test('not offered to a tab that cannot pilot, nor by default; nothing says the tab becomes one', () => {
    showNewTopicDialog({ name: 'x', color: 'blue' });
    expect(dialog().querySelector('.topic-dialog-pilot')).toBeNull();
    expect(pilotBox()).toBeNull();
    expect(dialog().textContent).not.toContain('pilot');
  });
});
