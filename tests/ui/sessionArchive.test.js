/**
 * Archived sessions in the session lists (the Sessions panel and the sessions
 * modal share all of this): hidden by default, shown on a toggle in a group
 * of their own after the others, an archive or unarchive button per card, and
 * a failure said in words rather than swallowed.
 */

const {
  isShowingArchived,
  setShowingArchived,
  countArchived,
  visibleSessions,
  archiveButtonHtml,
  archiveToggleHtml,
  archiveErrorMessage,
  setSessionArchived,
} = require('../../src/renderer/ui/components/terminal/sessionArchive');
const { groupSessionsByTime, buildSessionCardHtml, SESSION_SVG_DEFS } = require('../../src/renderer/ui/components/terminal/sessionCards');

const now = new Date().toISOString();
const SESSIONS = [
  { sessionId: 'live-1', modified: now },
  { sessionId: 'live-2', modified: now, pinned: true },
  { sessionId: 'arch-1', modified: now, archived: true },
  { sessionId: 'arch-2', modified: now, archived: true, pinned: true },
];

function dom(html) {
  const el = document.createElement('div');
  el.innerHTML = html;
  return el;
}

afterEach(() => setShowingArchived(false));

describe('the filter', () => {
  test('archived sessions are hidden until the toggle shows them', () => {
    expect(isShowingArchived()).toBe(false);
    expect(visibleSessions(SESSIONS).map(s => s.sessionId)).toEqual(['live-1', 'live-2']);
    setShowingArchived(true);
    expect(visibleSessions(SESSIONS).map(s => s.sessionId)).toEqual(['live-1', 'live-2', 'arch-1', 'arch-2']);
    expect(countArchived(SESSIONS)).toBe(2);
    expect(visibleSessions(null)).toEqual([]);
  });

  test('shown, they form one group, last, whatever their date or pin', () => {
    const groups = groupSessionsByTime(SESSIONS);
    expect(groups.map(g => g.key)).toEqual(['pinned', 'today', 'archived']);
    expect(groups[2].sessions.map(s => s.sessionId)).toEqual(['arch-1', 'arch-2']);
    expect(groups[2].label).toBe('Archived');
    // Hidden, the group is simply not there
    expect(groupSessionsByTime(visibleSessions(SESSIONS)).map(g => g.key)).toEqual(['pinned', 'today']);
  });
});

describe('the markup', () => {
  test('a card offers archive, or unarchive once archived, with its glyph in the sprite', () => {
    const live = dom(buildSessionCardHtml({ ...SESSIONS[0], displayTitle: 'Live', messageCount: 2 }, 0));
    const btn = live.querySelector('.session-card-archive');
    expect(btn.dataset.archiveSid).toBe('live-1');
    expect(btn.dataset.archived).toBe('0');
    expect(btn.getAttribute('aria-label')).toBe('Archive');
    expect(btn.querySelector('use').getAttribute('href')).toBe('#s-archive');
    expect(live.querySelector('.session-card').classList.contains('session-card--archived')).toBe(false);

    const archived = dom(buildSessionCardHtml({ ...SESSIONS[2], displayTitle: 'Old', messageCount: 2 }, 0));
    const unarchive = archived.querySelector('.session-card-archive');
    expect(unarchive.dataset.archived).toBe('1');
    expect(unarchive.getAttribute('aria-label')).toBe('Unarchive');
    expect(unarchive.querySelector('use').getAttribute('href')).toBe('#s-unarchive');
    expect(archived.querySelector('.session-card').classList.contains('session-card--archived')).toBe(true);

    const sprite = dom(SESSION_SVG_DEFS);
    expect(sprite.querySelector('#s-archive')).not.toBeNull();
    expect(sprite.querySelector('#s-unarchive')).not.toBeNull();
  });

  test('the modal card uses its own sprite prefix', () => {
    const btn = dom(archiveButtonHtml({ sessionId: 'x', archived: false }, 'sm')).querySelector('button');
    expect(btn.querySelector('use').getAttribute('href')).toBe('#sm-archive');
  });

  test('the toggle says how many are archived, and is absent while there are none', () => {
    expect(archiveToggleHtml(0)).toBe('');
    const off = dom(archiveToggleHtml(3)).querySelector('.sessions-archived-toggle');
    expect(off.textContent).toBe('Archived (3)');
    expect(off.getAttribute('aria-pressed')).toBe('false');
    // Shown, it stays to turn them off again, even once none is left
    const on = dom(archiveToggleHtml(0, true)).querySelector('.sessions-archived-toggle');
    expect(on.textContent).toBe('Hide archived');
    expect(on.classList.contains('active')).toBe(true);
    expect(on.getAttribute('aria-pressed')).toBe('true');
  });

  test('a session id cannot break out of its attribute', () => {
    const html = archiveButtonHtml({ sessionId: '"><img src=x onerror=1>', archived: false }, 's');
    expect(dom(html).querySelector('img')).toBeNull();
  });
});

describe('archiving from a list', () => {
  test('calls the bridge with the state wanted and says it worked', async () => {
    const api = { claude: { setSessionArchived: jest.fn().mockResolvedValue({ success: true, archived: true }) } };
    const showToast = jest.fn();
    expect(await setSessionArchived({ api, projectPath: '/p', sessionId: 's1', archived: true, showToast })).toBe(true);
    expect(api.claude.setSessionArchived).toHaveBeenCalledWith({ projectPath: '/p', sessionId: 's1', archived: true });
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Session archived' });
  });

  test('a failure is said in words: gone, host away, or the error itself', async () => {
    expect(archiveErrorMessage({ success: false, code: 'SESSION_NOT_FOUND' })).toBe('This session no longer exists.');
    expect(archiveErrorMessage({ success: false, disconnected: true, host: 'yanis@build' })).toBe('Not connected to yanis@build: the session lives there.');
    expect(archiveErrorMessage({ success: false, error: 'disk full' })).toBe('disk full');
    expect(archiveErrorMessage(null)).toBe('The session could not be archived');

    const api = { claude: { setSessionArchived: jest.fn().mockResolvedValue({ success: false, code: 'SESSION_NOT_FOUND' }) } };
    const showToast = jest.fn();
    expect(await setSessionArchived({ api, projectPath: '/p', sessionId: 's1', archived: false, showToast })).toBe(false);
    expect(showToast).toHaveBeenCalledWith({ type: 'error', title: 'Unarchive', message: 'This session no longer exists.' });
  });

  test('a bridge that throws is a failure, not an unhandled rejection', async () => {
    const api = { claude: { setSessionArchived: jest.fn().mockRejectedValue(new Error('ipc gone')) } };
    const showToast = jest.fn();
    expect(await setSessionArchived({ api, projectPath: '/p', sessionId: 's1', archived: true, showToast })).toBe(false);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'ipc gone' }));
  });
});
