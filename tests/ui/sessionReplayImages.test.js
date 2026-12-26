/**
 * Session Replay shows the images a call returned, read from the transcript,
 * alone or among the calls of a group.
 */

const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setTimeout(r, 0)); };
const see = (id, more = {}) => ({ type: 'tool', toolUseId: id, toolName: 'mcp__rbx__see', toolInput: {}, toolOutput: 'Captured.\n\n[Image: source: C:\\x\\' + id + '.jpg]', imageCount: 1, ...more });

describe('images in Session Replay', () => {
  let container, panel, asked;

  async function load(steps) {
    jest.resetModules();
    asked = [];
    window.electron_api = {
      claude: {
        sessions: () => Promise.resolve([{ sessionId: 's1', firstPrompt: 'hi', modified: new Date().toISOString() }]),
        sessionReplay: () => Promise.resolve({ success: true, steps: steps.map((step, index) => ({ index, ...step })), summary: { totalSteps: steps.length, toolBreakdown: {} } }),
      },
      chat: { loadToolImage: (which) => { asked.push(which); return Promise.resolve({ success: true, image: { base64: 'QUJD', mediaType: 'image/png' } }); } },
    };
    document.body.innerHTML = '<div id="c"></div>';
    container = document.getElementById('c');
    panel = require('../../src/renderer/ui/panels/SessionReplayPanel');
    panel.init(container, { projectsState: { get: () => ({ projects: [{ id: 'p', path: 'C:\\proj' }], selectedProjectFilter: 0 }), subscribe: () => () => {} } });
    await flush();
    panel.setProject();
    await flush();
    container.querySelectorAll('.sr-cs-trigger').forEach(trigger => trigger.click());
    [...document.querySelectorAll('.sr-cs-option')].find(option => option.textContent.startsWith('hi')).click();
    container.querySelector('#sr-load-btn').click();
    await flush();
  }

  afterEach(() => panel?.cleanup());

  it('draws them in place of the line naming their file, and opens them', async () => {
    await load([see('a')]);
    const step = container.querySelector('.sr-step');
    step.click();
    expect(step.querySelector('.sr-code:last-of-type').textContent).not.toContain('[Image');
    const img = step.querySelector('.chat-inline-img');
    expect(img.getAttribute('src')).toBe('data:,');
    img.dispatchEvent(new Event('error'));
    await flush();
    expect(asked).toEqual([{ projectPath: 'C:\\proj', sessionId: 's1', toolUseId: 'a', agentCallId: undefined, index: 0 }]);
    expect(img.src).toBe('data:image/png;base64,QUJD');
    img.click();
    await flush();
    expect(document.querySelector('.chat-lightbox-img').src).toBe(img.src);
    expect(step.getAttribute('aria-expanded')).toBe('true');
    await new Promise(r => requestAnimationFrame(r));
  });

  it('marks the calls that failed, alone and in a group', async () => {
    await load([see('a'), see('b', { outcome: 'failed' }), see('d'), { type: 'prompt', text: 'ok' }, see('c', { outcome: 'refused' })]);
    const steps = [...container.querySelectorAll('.sr-step')];
    expect(steps[0].querySelector('.chat-tool-group-failed').textContent).toContain('1');
    expect(steps[0].querySelectorAll('.tool-outcome.failed')).toHaveLength(1);
    expect(steps.at(-1).querySelector('.tool-outcome.refused')).not.toBeNull();
  });

  it('opens each call of a group without folding it', async () => {
    await load([see('a'), see('b'), see('c')]);
    const group = container.querySelector('.sr-step--grouped');
    group.click();
    const item = group.querySelectorAll('.sr-group-accordion-item')[1];
    item.click();
    expect(group.getAttribute('aria-expanded')).toBe('true');
    expect(item.getAttribute('aria-expanded')).toBe('true');
    const body = item.nextElementSibling;
    expect(body.style.display).toBe('');
    expect(body.querySelector('.sr-step-images').dataset.toolUseId).toBe('b');
    body.click();
    expect(group.getAttribute('aria-expanded')).toBe('true');
    item.click();
    expect(body.style.display).toBe('none');
  });

  it('links the paths of a text and leaves a call without images as it was', async () => {
    await load([{ type: 'tool', toolUseId: 'x', toolName: 'mcp__a__b', toolInput: {}, toolOutput: 'wrote out/a.png' }, { type: 'prompt', text: 'ok' }, { type: 'tool', toolUseId: 'y', toolName: 'mcp__a__b', toolInput: {}, toolOutput: '' }]);
    expect(container.querySelector('.chat-image-link').dataset.imagePath).toBe('C:\\proj/out/a.png');
    expect(container.querySelector('img.chat-inline-img')).toBeNull();
    expect(container.textContent).toContain('(empty)');
  });
});
