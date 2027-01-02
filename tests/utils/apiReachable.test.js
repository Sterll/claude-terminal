const { apiReachable } = require('../../src/main/utils/apiReachable');

describe('apiReachable', () => {
  it('takes any answer as a yes, without a login', async () => {
    const fetch = jest.fn(async () => ({ status: 404 }));
    expect(await apiReachable({ fetch, env: {} })).toBe(true);
    expect(fetch).toHaveBeenCalledWith('https://api.anthropic.com', expect.objectContaining({ method: 'HEAD', credentials: 'omit' }));
  });

  it('asks the gateway the sessions use, by its origin only', async () => {
    const fetch = jest.fn(async () => ({ status: 401 }));
    await apiReachable({ fetch, env: { ANTHROPIC_BASE_URL: 'https://gw.example.com/claude?x=1' } });
    expect(fetch.mock.calls[0][0]).toBe('https://gw.example.com');
  });

  it('is a no when nothing answers, or when there is no address to ask', async () => {
    expect(await apiReachable({ fetch: async () => { throw new Error('ENOTFOUND'); }, env: {} })).toBe(false);
    const fetch = jest.fn();
    expect(await apiReachable({ fetch, env: { ANTHROPIC_BASE_URL: 'not a url' } })).toBe(false);
    expect(await apiReachable({ fetch, env: { ANTHROPIC_BASE_URL: 'file:///etc' } })).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});
