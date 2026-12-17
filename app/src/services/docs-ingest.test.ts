import type { DispatchConfig, DocsRelease, PublishedEvent } from './docs-ingest';
import {
  dispatchAnnouncement,
  isSafeConfigPath,
  parseAnnouncement,
  PUBLISHED_DETAIL_TYPE,
  PUBLISHED_SOURCE,
} from './docs-ingest';

const FRONTEND = '062700129539';
const COMMIT = 'a'.repeat(40);

const CONFIG: DispatchConfig = {
  stage: 'dev',
  publisherAccount: FRONTEND,
  sites: {
    platform: 'umccr/docs-platform',
    'management-knowledgebase': 'umccr/management-knowledgebase',
    orcasonar: 'umccr/orcasonar',
  },
};

const DETAIL = {
  version: 1,
  stage: 'dev',
  slug: 'platform',
  repository: 'umccr/docs-platform',
  commit: COMMIT,
  release: 12,
  toolkitRef: 'v1.0.0',
  configPath: 'docs-site.yml',
};

const announcement = (
  detail: Record<string, unknown> = {},
  envelope: Partial<PublishedEvent> = {}
): PublishedEvent => ({
  id: 'event-1',
  source: PUBLISHED_SOURCE,
  'detail-type': PUBLISHED_DETAIL_TYPE,
  account: FRONTEND,
  detail: { ...DETAIL, ...detail },
  ...envelope,
});

/** A guard that remembers the newest release of each site, as the conditional write does. */
const memoryGuard = (newest: Record<string, number> = {}) => ({
  newest,
  async accept(release: DocsRelease) {
    const current = this.newest[release.slug];
    if (current !== undefined && current > release.release) return false;
    this.newest[release.slug] = release.release;
    return true;
  },
});

const recorder = (failure?: Error) => ({
  starts: [] as { release: DocsRelease; token: string }[],
  async start(release: DocsRelease, token: string) {
    if (failure) throw failure;
    this.starts.push({ release, token });
    return `build-${this.starts.length}`;
  },
});

const run = async (
  event: PublishedEvent,
  options: { guard?: ReturnType<typeof memoryGuard>; failure?: Error } = {}
) => {
  const guard = options.guard ?? memoryGuard();
  const fetch = recorder(options.failure);
  const lines: Record<string, unknown>[] = [];
  const outcome = await dispatchAnnouncement(event, CONFIG, {
    guard,
    fetch,
    log: (entry) => lines.push(entry),
  });
  return { outcome, starts: fetch.starts, lines, guard };
};

describe('parseAnnouncement', () => {
  test('reads the release, without the stage', () => {
    expect(parseAnnouncement(announcement(), CONFIG)).toEqual({
      ok: true,
      release: {
        slug: 'platform',
        repository: 'umccr/docs-platform',
        commit: COMMIT,
        release: 12,
        toolkitRef: 'v1.0.0',
        configPath: 'docs-site.yml',
      },
    });
  });

  test('ignores fields it does not know, so the frontend can add some', () => {
    const parsed = parseAnnouncement(
      announcement({ siteUrl: 'https://docs.ccgcm.dev/platform/' }),
      CONFIG
    );
    expect(parsed.ok && Object.keys(parsed.release)).not.toContain('siteUrl');
  });

  test.each([
    ['another source', {}, { source: 'aws.s3' }, 'not a docs release announcement'],
    ['another type', {}, { 'detail-type': 'Object Created' }, 'not a docs release announcement'],
    ['another account', {}, { account: '111111111111' }, 'not the docs account'],
    ['another stage', { stage: 'prod' }, {}, 'for stage prod, not dev'],
    ['a version other than 1', { version: 2 }, {}, 'invalid version'],
    ['an upper-case slug', { slug: 'Platform' }, {}, 'invalid slug'],
    ['a slug with a slash', { slug: 'platform/x' }, {}, 'invalid slug'],
    ['an empty slug', { slug: '' }, {}, 'invalid slug'],
    [
      'a repository that is not owner/name',
      { repository: 'docs-platform' },
      {},
      'invalid repository',
    ],
    ['a short commit', { commit: 'a1b2c3d' }, {}, 'invalid commit'],
    ['an upper-case commit', { commit: 'A'.repeat(40) }, {}, 'invalid commit'],
    ['a release of 0', { release: 0 }, {}, 'invalid release'],
    ['a fractional release', { release: 1.5 }, {}, 'invalid release'],
    ['a release as a string', { release: '12' }, {}, 'invalid release'],
    ['an unsafe release', { release: 2 ** 53 }, {}, 'invalid release'],
    ['toolkit latest', { toolkitRef: 'latest' }, {}, 'invalid toolkitRef'],
    ['toolkit main', { toolkitRef: 'main' }, {}, 'invalid toolkitRef'],
    ['a short toolkit commit', { toolkitRef: 'a1b2c3d' }, {}, 'invalid toolkitRef'],
    ['an absolute config path', { configPath: '/etc/docs-site.yml' }, {}, 'invalid configPath'],
    [
      'a config path leaving the repository',
      { configPath: '../docs-site.yml' },
      {},
      'invalid configPath',
    ],
    ['a config path that is not YAML', { configPath: 'docs-site.json' }, {}, 'invalid configPath'],
    ['a missing field', { commit: undefined }, {}, 'invalid commit'],
  ])('refuses %s', (_label, detail, envelope, reason) => {
    const parsed = parseAnnouncement(announcement(detail, envelope), CONFIG);
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.reason).toContain(reason);
  });

  test('refuses a detail that is not an object', () => {
    expect(parseAnnouncement({ ...announcement(), detail: 'platform' }, CONFIG)).toEqual({
      ok: false,
      reason: 'invalid (detail)',
    });
  });

  test.each(['v1.0.0', 'v1.1.0-rc.1', 'f'.repeat(40)])('accepts toolkit %p', (toolkitRef) => {
    expect(parseAnnouncement(announcement({ toolkitRef }), CONFIG).ok).toBe(true);
  });
});

describe('isSafeConfigPath', () => {
  test.each(['docs-site.yml', 'docs/site/docs-site.yaml', 'a.b/docs_site-1.yml'])(
    'accepts %p',
    (path) => {
      expect(isSafeConfigPath(path)).toBe(true);
    }
  );

  test.each([
    '',
    '/docs-site.yml',
    '../docs-site.yml',
    'docs/../docs-site.yml',
    './docs-site.yml',
    'docs//docs-site.yml',
    'docs-site.yml/',
    'docs site.yml',
    'docs\\site.yml',
    'docs-site.yml.txt',
    `${'a/'.repeat(130)}docs-site.yml`,
  ])('refuses %p', (path) => {
    expect(isSafeConfigPath(path)).toBe(false);
  });
});

describe('dispatchAnnouncement', () => {
  test('starts the fetch build on a listed site’s release, once per announcement', async () => {
    const { outcome, starts, lines } = await run(announcement());
    expect(outcome).toBe('accepted');
    expect(starts).toEqual([
      {
        release: expect.objectContaining({ slug: 'platform', commit: COMMIT, release: 12 }),
        token: 'event-1',
      },
    ]);
    expect(lines).toEqual([
      {
        outcome: 'accepted',
        eventId: 'event-1',
        slug: 'platform',
        repository: 'umccr/docs-platform',
        release: 12,
        commit: COMMIT,
        buildId: 'build-1',
      },
    ]);
  });

  test('ignores a site OrcaSonar does not list', async () => {
    const { outcome, starts, lines, guard } = await run(
      announcement({ slug: 'guardians', repository: 'umccr/guardians-doc' })
    );
    expect(outcome).toBe('ignored-not-indexed');
    expect(starts).toEqual([]);
    expect(guard.newest).toEqual({});
    expect(lines[0]).toMatchObject({ outcome: 'ignored-not-indexed', slug: 'guardians' });
  });

  test('does not take a slug for a site because an object has a property of that name', async () => {
    const { outcome } = await run(announcement({ slug: 'constructor' }));
    expect(outcome).toBe('ignored-not-indexed');
  });

  test('refuses a listed site from another repository, without touching its newest release', async () => {
    const { outcome, starts, lines, guard } = await run(
      announcement({ repository: 'umccr/someone-else' })
    );
    expect(outcome).toBe('rejected-invalid');
    expect(starts).toEqual([]);
    expect(guard.newest).toEqual({});
    expect(lines[0]).toMatchObject({
      outcome: 'rejected-invalid',
      reason: "platform is umccr/docs-platform in OrcaSonar's list of sites",
    });
  });

  test('logs why an announcement is refused, and starts nothing', async () => {
    const { outcome, starts, lines } = await run(announcement({ commit: 'nope' }));
    expect(outcome).toBe('rejected-invalid');
    expect(starts).toEqual([]);
    expect(lines).toEqual([
      { outcome: 'rejected-invalid', eventId: 'event-1', reason: 'invalid commit' },
    ]);
  });

  test('ignores a release older than the newest accepted, and starts the same release again', async () => {
    const guard = memoryGuard({ platform: 13 });
    const older = await run(announcement({ release: 12 }), { guard });
    expect(older.outcome).toBe('ignored-older-release');
    expect(older.starts).toEqual([]);
    const same = await run(announcement({ release: 13 }), { guard });
    expect(same.outcome).toBe('accepted');
    const newer = await run(announcement({ release: 14 }), { guard });
    expect(newer.outcome).toBe('accepted');
    expect(guard.newest).toEqual({ platform: 14 });
  });

  test('logs a start that fails and throws, so the invocation is retried', async () => {
    const failure = new Error('OAuthProviderException');
    await expect(run(announcement(), { failure })).rejects.toThrow('OAuthProviderException');
    const lines: Record<string, unknown>[] = [];
    await dispatchAnnouncement(announcement(), CONFIG, {
      guard: memoryGuard(),
      fetch: recorder(failure),
      log: (entry) => lines.push(entry),
    }).catch(() => undefined);
    expect(lines).toEqual([
      expect.objectContaining({
        outcome: 'start-failed',
        slug: 'platform',
        error: 'OAuthProviderException',
      }),
    ]);
  });

  test('logs a release check that fails as start-failed and throws, so the invocation is retried', async () => {
    const lines: Record<string, unknown>[] = [];
    const starts: unknown[] = [];
    const outcome = dispatchAnnouncement(announcement(), CONFIG, {
      guard: { accept: () => Promise.reject(new Error('AccessDeniedException')) },
      fetch: { start: (release) => (starts.push(release), Promise.resolve('build-1')) },
      log: (entry) => lines.push(entry),
    });
    await expect(outcome).rejects.toThrow('AccessDeniedException');
    expect(starts).toEqual([]);
    expect(lines).toEqual([
      expect.objectContaining({
        outcome: 'start-failed',
        slug: 'platform',
        error: 'AccessDeniedException',
      }),
    ]);
  });

  test('builds a token from the release when the event has no ID', async () => {
    const { starts } = await run(announcement({}, { id: undefined }));
    expect(starts[0]!.token).toBe(`platform-12-${COMMIT}`);
  });
});
