/**
 * The first field of a modal gets focus once the modal shows.
 *
 * The overlay is display:none until showModal() adds `.active` on the next
 * frame, and a browser does not focus a hidden element: the synchronous
 * focus() was lost, so every dialog opened with nothing focused and typing
 * went nowhere (seen in the app on the new topic and rename topic dialogs).
 * jsdom ignores display, so the lost call is stood in for by moving focus
 * away before the frame.
 */

const { createModal, showModal } = require('../../src/renderer/ui/components/Modal');

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function open() {
  const modal = createModal({ id: 'focus-modal', title: 'Focus', content: '<input class="name"><button class="other">Other</button>' });
  showModal(modal);
  return modal;
}

afterEach(() => {
  document.body.innerHTML = '';
});

test('the first field has focus once the overlay shows', async () => {
  const modal = open();
  document.activeElement.blur(); // what a real browser did with the hidden field
  await nextFrame();
  expect(modal.classList.contains('active')).toBe(true);
  expect(document.activeElement).toBe(modal.querySelector('.name'));
});

test('a focus the caller put in the modal meanwhile is kept', async () => {
  const modal = open();
  modal.querySelector('.other').focus();
  await nextFrame();
  expect(document.activeElement).toBe(modal.querySelector('.other'));
});
