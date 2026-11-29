const { maybeAskForCompanion, isCompanionShown, showCompanionPrompt } = require('../../src/renderer/ui/companion/prompt');

function settings(initial) {
  const store = { ...initial };
  return {
    store,
    getSetting: (k) => store[k],
    setSetting: jest.fn((k, v) => { store[k] = v; }),
  };
}

const noDelay = () => Promise.resolve();

describe('companion first-launch question', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  test('isCompanionShown needs both the answer and the latch', () => {
    expect(isCompanionShown({ companionEnabled: true, companionPromptDone: false })).toBe(false);
    expect(isCompanionShown({ companionEnabled: true, companionPromptDone: true })).toBe(true);
    expect(isCompanionShown({ companionPromptDone: true })).toBe(true);
    expect(isCompanionShown({ companionEnabled: false, companionPromptDone: true })).toBe(false);
  });

  test('yes turns it on and latches', async () => {
    const s = settings({ companionEnabled: true, companionPromptDone: false });
    const show = jest.fn().mockResolvedValue(true);
    await expect(maybeAskForCompanion({ ...s, show, isBusy: () => false, delay: noDelay })).resolves.toBe(true);
    expect(s.store).toMatchObject({ companionEnabled: true, companionPromptDone: true });
  });

  test('no turns it off and latches', async () => {
    const s = settings({ companionEnabled: true, companionPromptDone: false });
    const show = jest.fn().mockResolvedValue(false);
    await maybeAskForCompanion({ ...s, show, isBusy: () => false, delay: noDelay });
    expect(s.store).toMatchObject({ companionEnabled: false, companionPromptDone: true });
  });

  test('asked only once', async () => {
    const s = settings({ companionEnabled: true, companionPromptDone: true });
    const show = jest.fn();
    await expect(maybeAskForCompanion({ ...s, show, isBusy: () => false })).resolves.toBeNull();
    expect(show).not.toHaveBeenCalled();
  });

  test('a profile that had already hidden it is not asked', async () => {
    const s = settings({ companionEnabled: false, companionPromptDone: false });
    const show = jest.fn();
    await maybeAskForCompanion({ ...s, show, isBusy: () => false });
    expect(show).not.toHaveBeenCalled();
    expect(s.store).toMatchObject({ companionEnabled: false, companionPromptDone: true });
  });

  test('waits for other modals, and gives up this launch without latching', async () => {
    const s = settings({ companionEnabled: true, companionPromptDone: false });
    const show = jest.fn().mockResolvedValue(true);
    let busy = 3;
    await maybeAskForCompanion({ ...s, show, isBusy: () => busy-- > 0, delay: noDelay });
    expect(show).toHaveBeenCalledTimes(1);

    const s2 = settings({ companionEnabled: true, companionPromptDone: false });
    const show2 = jest.fn();
    await expect(maybeAskForCompanion({ ...s2, show: show2, isBusy: () => true, delay: noDelay, attempts: 3 })).resolves.toBeNull();
    expect(show2).not.toHaveBeenCalled();
    expect(s2.store.companionPromptDone).toBe(false);
  });

  test('the modal answers yes, no, and closing as no', async () => {
    const answer = async (selector) => {
      const p = showCompanionPrompt();
      const all = document.querySelectorAll('#companion-prompt-modal');
      const modal = all[all.length - 1]; // the previous one may still be fading out
      expect(modal.querySelector('.ctc-prompt-sprite svg')).not.toBeNull();
      modal.querySelector(selector).click();
      return p;
    };
    await expect(answer('[data-action="confirm"]')).resolves.toBe(true);
    await expect(answer('[data-action="cancel"]')).resolves.toBe(false);
    await expect(answer('.modal-close')).resolves.toBe(false);
  });
});
