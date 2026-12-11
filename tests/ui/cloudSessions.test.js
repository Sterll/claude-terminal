/**
 * claude.ai/code sessions in the resume dialog and in Connectivity
 * (components/terminal/cloudSessions.js).
 *
 * What matters here: a session is only offered where it can be continued
 * (a checkout of its repository), a card is visibly a cloud one, anything the
 * API sends is escaped, and a list that cannot be read is a message with a
 * retry, never an exception in the dialog.
 */

const {
  sessionsForProject,
  groupByRepo,
  cloudCardHtml,
  loadCloudSessions,
  mountProjectCloudSessions,
  mountAllCloudSessions,
} = require('../../src/renderer/ui/components/terminal/cloudSessions');

function session(overrides = {}) {
  return {
    id: 'session_01AAA',
    title: 'Fix the flaky upload test',
    activity: 'idle',
    repo: 'acme/widgets',
    repoUrl: 'https://github.com/Acme/Widgets',
    branch: 'claude/fix-upload-test',
    lastActivityAt: '2026-12-02T10:00:00Z',
    url: 'https://claude.ai/code/session_01AAA',
    ...overrides,
  };
}

const listing = {
  ok: true,
  sessions: [
    session(),
    session({ id: 'session_02BBB', title: 'Draft the release notes', repo: 'acme/docs', repoUrl: 'https://github.com/Acme/Docs', lastActivityAt: '2026-12-03T10:00:00Z' }),
    session({ id: 'session_03CCC', title: 'Brainstorm', repo: null, repoUrl: null }),
  ],
  repos: { '/work/widgets': ['acme/widgets'], '/work/notes': [] },
};

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('sessionsForProject', () => {
  it('keeps the sessions of the repository the project is a checkout of', () => {
    const { mine, otherCount, hasRepo } = sessionsForProject(listing, '/work/widgets');
    expect(mine.map(s => s.id)).toEqual(['session_01AAA']);
    expect(otherCount).toBe(2);
    expect(hasRepo).toBe(true);
  });

  it('says when the project is no checkout at all', () => {
    expect(sessionsForProject(listing, '/work/notes')).toMatchObject({ mine: [], hasRepo: false });
    expect(sessionsForProject({ ok: false, reason: 'network', repos: {} }, '/work/widgets')).toMatchObject({ mine: [], otherCount: 0 });
  });
});

describe('groupByRepo', () => {
  it('groups by repository, newest first, with the session-less group last and the projects that can take each', () => {
    const projects = [{ id: 'p1', name: 'widgets', path: '/work/widgets' }, { id: 'p2', name: 'notes', path: '/work/notes' }];
    const groups = groupByRepo(listing, projects);
    expect(groups.map(g => g.slug)).toEqual(['acme/docs', 'acme/widgets', null]);
    expect(groups[1].projects.map(p => p.id)).toEqual(['p1']);
    expect(groups[0].projects).toEqual([]);
  });
});

describe('cloudCardHtml', () => {
  it('is a cloud card, with a claude.ai link and the activity', () => {
    document.body.innerHTML = cloudCardHtml(session({ activity: 'running' }), { subtitle: 'acme/widgets' });
    const card = document.querySelector('.session-card');
    expect(card.classList.contains('session-card--cloud')).toBe(true);
    expect(card.dataset.cloudSid).toBe('session_01AAA');
    expect(card.querySelector('.session-card-icon--cloud')).not.toBeNull();
    expect(card.querySelector('.session-card-open-web').dataset.openUrl).toBe('https://claude.ai/code/session_01AAA');
    expect(card.querySelector('.session-cloud-activity--running')).not.toBeNull();
  });

  it('escapes what comes from the API', () => {
    document.body.innerHTML = cloudCardHtml(session({ title: '<img src=x onerror=alert(1)>', branch: '"><b>x</b>' }));
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('b')).toBeNull();
    expect(document.querySelector('.session-card-title').textContent).toContain('<img');
  });

  it('an inert card offers only the link', () => {
    document.body.innerHTML = cloudCardHtml(session(), { inert: true });
    const card = document.querySelector('.session-card');
    expect(card.classList.contains('session-card--inert')).toBe(true);
    expect(card.getAttribute('role')).toBeNull();
    expect(card.querySelector('.session-card-arrow--cloud')).toBeNull();
  });
});

describe('loadCloudSessions', () => {
  it('never rejects', async () => {
    await expect(loadCloudSessions({ claude: { cloudSessions: () => Promise.reject(new Error('ipc')) } })).resolves.toMatchObject({ ok: false, reason: 'unavailable' });
    await expect(loadCloudSessions({})).resolves.toMatchObject({ ok: false, repos: {} });
  });
});

describe('mountProjectCloudSessions', () => {
  it('lists the project\'s sessions and teleports the one clicked', async () => {
    const container = document.createElement('div');
    document.body.replaceChildren(container);
    const onTeleport = jest.fn();
    const onDrawn = jest.fn();

    await mountProjectCloudSessions(container, {
      api: {},
      project: { path: '/work/widgets' },
      listing: Promise.resolve(listing),
      reload: jest.fn(),
      onTeleport,
      onShowAll: jest.fn(),
      onDrawn,
    });

    const cards = container.querySelectorAll('.session-card--cloud');
    expect(cards).toHaveLength(1);
    expect(onDrawn).toHaveBeenCalledWith(listing, [expect.objectContaining({ id: 'session_01AAA' })]);
    expect(container.querySelector('[data-cloud-show-all]')).not.toBeNull();

    cards[0].querySelector('.session-card-title').click();
    expect(onTeleport).toHaveBeenCalledWith(expect.objectContaining({ id: 'session_01AAA' }));
  });

  it('opens the claude.ai link without teleporting', async () => {
    const container = document.createElement('div');
    document.body.replaceChildren(container);
    const onTeleport = jest.fn();
    const openExternal = jest.fn();

    await mountProjectCloudSessions(container, {
      api: { dialog: { openExternal } },
      project: { path: '/work/widgets' },
      listing: Promise.resolve(listing),
      reload: jest.fn(),
      onTeleport,
    });

    container.querySelector('.session-card-open-web').click();
    expect(openExternal).toHaveBeenCalledWith('https://claude.ai/code/session_01AAA');
    expect(onTeleport).not.toHaveBeenCalled();
  });

  it('shows why the list is missing, and retries with a forced read', async () => {
    const container = document.createElement('div');
    document.body.replaceChildren(container);
    const reload = jest.fn(async () => listing);

    await mountProjectCloudSessions(container, {
      api: {},
      project: { path: '/work/widgets' },
      listing: Promise.resolve({ ok: false, reason: 'signed_out', repos: {} }),
      reload,
      onTeleport: jest.fn(),
    });

    expect(container.querySelector('.cloud-sessions-state')).not.toBeNull();
    container.querySelector('[data-cloud-retry]').click();
    await flush();
    expect(reload).toHaveBeenCalled();
    expect(container.querySelectorAll('.session-card--cloud')).toHaveLength(1);
  });
});

describe('mountAllCloudSessions', () => {
  it('continues a session in its checkout, and offers a clone where there is none', async () => {
    const container = document.createElement('div');
    document.body.replaceChildren(container);
    const widgets = { id: 'p1', name: 'widgets', path: '/work/widgets' };
    const cloudSessions = jest.fn(async () => listing);
    const onTeleport = jest.fn();
    const onClone = jest.fn();

    const view = mountAllCloudSessions(container, {
      api: { claude: { cloudSessions } },
      getProjects: () => [widgets],
      onTeleport,
      onClone,
    });
    await view.refresh();

    expect(cloudSessions).toHaveBeenCalledWith({ accountId: null, projectPaths: ['/work/widgets'], force: false });
    expect(container.querySelectorAll('.cloud-group')).toHaveLength(3);

    container.querySelector('[data-cloud-sid="session_01AAA"] .session-card-title').click();
    expect(onTeleport).toHaveBeenCalledWith(widgets, expect.objectContaining({ id: 'session_01AAA' }));

    container.querySelector('[data-cloud-sid="session_02BBB"] .session-card-title').click();
    expect(onClone).toHaveBeenCalledWith(expect.objectContaining({ slug: 'acme/docs' }), expect.objectContaining({ id: 'session_02BBB' }));

    // No repository: nothing to continue it in, so a click does nothing.
    onTeleport.mockClear();
    onClone.mockClear();
    container.querySelector('[data-cloud-sid="session_03CCC"] .session-card-title').click();
    expect(onTeleport).not.toHaveBeenCalled();
    expect(onClone).not.toHaveBeenCalled();
  });
});
