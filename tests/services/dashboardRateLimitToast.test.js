/**
 * The GitHub rate-limit listener used to call the Toast module as
 * `showToast(text, 'error', 10000)`. That module takes a single options object,
 * so the string was destructured into nothing: the user got an empty info toast
 * (icon, close button, progress bar, no text) every time the quota ran out.
 */

const DashboardService = require('../../src/renderer/services/DashboardService');

function lastToast() {
  const toasts = document.querySelectorAll('#toast-container .toast');
  return toasts[toasts.length - 1];
}

describe('GitHub rate-limit toast', () => {
  let emit;

  beforeAll(() => {
    window.electron_api.github = {
      ...window.electron_api.github,
      onRateLimitUpdate: jest.fn((cb) => { emit = cb; return () => {}; }),
    };
    DashboardService.setupRateLimitListener();
  });

  beforeEach(() => {
    document.body.innerHTML = '';
  });

  test('an exhausted quota shows an error toast that says so', () => {
    emit({ remaining: 0, limit: 5000, reset: Math.floor(Date.now() / 1000) + 600 });

    const toast = lastToast();
    expect(toast).toBeTruthy();
    expect(toast.classList.contains('toast-error')).toBe(true);
    expect(toast.querySelector('.toast-message').textContent.trim()).not.toBe('');
  });

  test('a nearly exhausted quota shows a warning toast with the remaining calls', () => {
    emit({ remaining: 3, limit: 5000, reset: Math.floor(Date.now() / 1000) + 600 });

    const toast = lastToast();
    expect(toast).toBeTruthy();
    expect(toast.classList.contains('toast-warning')).toBe(true);
    expect(toast.querySelector('.toast-message').textContent).toContain('3');
  });
});
