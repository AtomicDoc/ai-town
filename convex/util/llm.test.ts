import { hashString, ollamaUrls, pickUrl } from './llm';

describe('pickUrl (dual-GPU routing)', () => {
  const urls = ['http://gpu0:11434', 'http://gpu1:11435'];

  test('a single instance is always used', () => {
    expect(pickUrl(['http://only'], 'p:1')).toBe('http://only');
    expect(pickUrl(['http://only'])).toBe('http://only');
  });

  test('the same player always goes to the same instance', () => {
    for (const id of ['p:1', 'p:42', 'p:1337']) {
      const first = pickUrl(urls, id);
      for (let i = 0; i < 5; i++) expect(pickUrl(urls, id)).toBe(first);
    }
  });

  test('players are spread across instances', () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 50; i++) {
      const url = pickUrl(urls, `p:${i * 3 + 7}`);
      counts.set(url, (counts.get(url) ?? 0) + 1);
    }
    expect(counts.size).toBe(2);
    for (const n of counts.values()) expect(n).toBeGreaterThanOrEqual(15);
  });

  test('the five hand-written characters (p:0, p:2, ... p:8) are not all on one GPU', () => {
    const picks = ['p:0', 'p:2', 'p:4', 'p:6', 'p:8'].map((id) => pickUrl(urls, id));
    expect(new Set(picks).size).toBe(2);
  });

  test('20 NPCs as AI Town numbers them (even player ids) split roughly evenly', () => {
    const onFirst = [...Array(20)].filter((_, i) => pickUrl(urls, `p:${2 * i}`) === urls[0]).length;
    expect(onFirst).toBeGreaterThanOrEqual(7);
    expect(onFirst).toBeLessThanOrEqual(13);
  });

  test('calls without a player alternate', () => {
    const a = pickUrl(urls);
    const b = pickUrl(urls);
    expect(new Set([a, b]).size).toBe(2);
  });

  test('hashString is stable', () => {
    expect(hashString('p:1')).toBe(hashString('p:1'));
    expect(hashString('p:1')).not.toBe(hashString('p:2'));
  });
});

describe('ollamaUrls', () => {
  const saved = { hosts: process.env.OLLAMA_HOSTS, host: process.env.OLLAMA_HOST };
  afterEach(() => {
    if (saved.hosts === undefined) delete process.env.OLLAMA_HOSTS;
    else process.env.OLLAMA_HOSTS = saved.hosts;
    if (saved.host === undefined) delete process.env.OLLAMA_HOST;
    else process.env.OLLAMA_HOST = saved.host;
  });

  test('reads a comma-separated OLLAMA_HOSTS, trimming spaces and trailing slashes', () => {
    process.env.OLLAMA_HOSTS = 'http://a:11434/, http://b:11435 ,';
    expect(ollamaUrls()).toEqual(['http://a:11434', 'http://b:11435']);
  });

  test('falls back to OLLAMA_HOST', () => {
    delete process.env.OLLAMA_HOSTS;
    process.env.OLLAMA_HOST = 'http://host.docker.internal:11434';
    expect(ollamaUrls()).toEqual(['http://host.docker.internal:11434']);
  });
});
