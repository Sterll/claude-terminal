/** @jest-environment node */
jest.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
jest.mock('keytar', () => ({}));
const { parseGitHubRemote, configure, ssoRequirement, labelsOf, getApiOrigin } = require('../../src/main/services/GitHubAuthService');
afterEach(() => configure({ githubHostname: 'github.com' }));
test('GitHub token eligibility requires the exact configured host', () => {
  for (const value of ['https://evil-github.com/a/b', 'https://evil.test/github.com/a/b', 'https://github.com@evil.test/a/b', 'git@evil-github.com:a/b', 'https://github.com:8443/a/b']) expect(parseGitHubRemote(value)).toBeNull();
  expect(parseGitHubRemote('https://github.com/owner/repo.with.dots.git')).toEqual({ owner: 'owner', repo: 'repo.with.dots' });
  expect(parseGitHubRemote('git@github.com:owner/repo.git')).toEqual({ owner: 'owner', repo: 'repo' });
  configure({ githubHostname: 'git.example.test:8443' });
  expect(parseGitHubRemote('https://git.example.test:8443/owner/repo.git')).toEqual({ owner: 'owner', repo: 'repo' });
  expect(parseGitHubRemote('https://github.com/owner/repo.git')).toBeNull();
});

test('the API origin is the configured host with its port, and https whatever the setting says', () => {
  expect(getApiOrigin()).toBe('https://api.github.com');
  try {
    configure({ githubApiUrl: 'https://git.example.test:8443/api/v3' });
    expect(getApiOrigin()).toBe('https://git.example.test:8443');
    configure({ githubApiUrl: 'http://git.example.test/api/v3' });
    expect(getApiOrigin()).toBe('https://git.example.test');
  } finally {
    configure({ githubApiUrl: 'https://api.github.com' });
  }
  expect(getApiOrigin()).toBe('https://api.github.com');
});

test('the SSO page is only taken from a "required" header on the configured GitHub host', () => {
  expect(ssoRequirement('required; url=https://github.com/orgs/acme/sso?authorization_request=a1'))
    .toEqual({ url: 'https://github.com/orgs/acme/sso?authorization_request=a1', org: 'acme' });
  for (const value of [null, '', 'partial-results; organizations=1,2', 'required; url=http://github.com/orgs/acme/sso', 'required; url=https://evil.test/orgs/acme/sso', 'required; url=not a url']) {
    expect(ssoRequirement(value)).toBeNull();
  }
  configure({ githubHostname: 'git.example.test:8443' });
  expect(ssoRequirement('required; url=https://git.example.test:8443/orgs/acme/sso')).toEqual({ url: 'https://git.example.test:8443/orgs/acme/sso', org: 'acme' });
  expect(ssoRequirement('required; url=https://github.com/orgs/acme/sso')).toBeNull();
});

test('a label keeps its colour only as GitHub stores it: six hex digits, nothing that could leave a style attribute', () => {
  expect(labelsOf({ labels: [
    { name: 'bug', color: 'D73A4A' },
    { name: 'needs review', color: 'fbca04"; background: url(https://evil.test)' },
    { name: 'no colour' },
    { name: '' },
    null,
  ] })).toEqual([
    { name: 'bug', color: 'd73a4a' },
    { name: 'needs review', color: null },
    { name: 'no colour', color: null },
  ]);
  expect(labelsOf({})).toEqual([]);
});

