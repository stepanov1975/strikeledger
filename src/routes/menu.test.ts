import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../core/config';

class MenuRedisMock {
  readonly values = new Map<string, string>();
  readonly sortedSets = new Map<string, Map<string, number>>();

  async get(key: string): Promise<string | undefined> {
    return this.values.get(key);
  }

  async set(key: string, value: string): Promise<string> {
    this.values.set(key, value);
    return 'OK';
  }

  async del(...keys: string[]): Promise<void> {
    keys.forEach((key) => this.values.delete(key));
  }

  async zAdd(
    key: string,
    member: { member: string; score: number }
  ): Promise<number> {
    const values = this.sortedSets.get(key) ?? new Map<string, number>();
    values.set(member.member, member.score);
    this.sortedSets.set(key, values);
    return 1;
  }

  async zScore(key: string, member: string): Promise<number | undefined> {
    return this.sortedSets.get(key)?.get(member);
  }

  async runTransaction<T>(
    _watchedKeys: readonly string[],
    operation: () => Promise<T>
  ): Promise<T> {
    return operation();
  }
}

class MenuStoreMock {
  constructor(private readonly redis: MenuRedisMock) {}

  get(key: string) {
    return this.redis.get(key).then((value) => value ?? null);
  }

  set(key: string, value: string) {
    return this.redis.set(key, value).then(() => undefined);
  }

  del(...keys: string[]) {
    return this.redis.del(...keys);
  }

  zAdd(key: string, member: { member: string; score: number }) {
    return this.redis.zAdd(key, member).then(() => undefined);
  }

  zScore(key: string, member: string) {
    return this.redis.zScore(key, member).then((value) => value ?? null);
  }

  runTransaction<T>(
    watchedKeys: readonly string[],
    operation: () => Promise<T>
  ) {
    return this.redis.runTransaction(watchedKeys, operation);
  }
}

const targetPost = (overrides: Record<string, unknown> = {}) => ({
  id: 't3_target',
  subredditName: 'testsub',
  authorId: 't2_target',
  authorName: 'target-user',
  permalink: '/r/testsub/comments/target',
  url: 'https://reddit.com/r/testsub/comments/target',
  ...overrides,
});

const dashboardPost = (overrides: Record<string, unknown> = {}) => ({
  id: 't3_dashboard',
  authorId: 't2_app',
  title: 'StrikeLedger dashboard',
  createdAt: new Date(),
  getPostData: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
  subredditName: 'testsub',
  permalink: '/r/testsub/comments/dashboard',
  url: 'https://reddit.com/r/testsub/comments/dashboard',
  ...overrides,
});

const loadMenu = async (
  permissions: string[] | null,
  options: {
    target?: Record<string, unknown>;
    dashboard?: Record<string, unknown>;
    dashboardReadError?: Error;
    subredditName?: string;
  } = {}
) => {
  vi.resetModules();
  const redis = new MenuRedisMock();
  const user =
    permissions === null
      ? null
      : {
          username: 'mod-a',
          getModPermissionsForSubreddit: vi.fn(async () => permissions),
        };
  const target = targetPost(options.target);
  const dashboard = dashboardPost(options.dashboard);
  const reddit = {
    getCurrentUser: vi.fn(async () => user),
    getModerators: vi.fn(() => ({ all: vi.fn(async () => []) })),
    getCurrentSubreddit: vi.fn(async () => ({ name: 'testsub' })),
    getPostById: vi.fn(async (postId: string) => {
      if (postId === 't3_dashboard') {
        if (options.dashboardReadError) {
          throw options.dashboardReadError;
        }
        return dashboard;
      }
      return target;
    }),
    getCommentById: vi.fn(async () => target),
    submitCustomPost: vi.fn(async (_options?: { postData?: Record<string, unknown> }) => dashboard),
    getAppUser: vi.fn(async () => ({ id: 't2_app', username: 'strikeledger' })),
    getPostsByUser: vi.fn(() => ({ all: vi.fn(async () => [dashboard]) })),
  };
  const settings = { getAll: vi.fn(async () => ({})) };

  vi.doMock('@devvit/web/server', () => ({
    context: { subredditName: options.subredditName },
    reddit,
    redis,
    settings,
  }));
  vi.doMock('../core/devvitRedisStore', () => ({
    DevvitRedisStore: MenuStoreMock,
  }));

  const { menu } = await import('./menu');
  return { menu, reddit, redis, settings };
};

const requestMenu = (path: string, body: Record<string, unknown> = {}) =>
  new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ targetId: 't3_target', location: 'post', ...body }),
  });

const saveDashboardRecord = async (redis: MenuRedisMock) => {
  await redis.set(
    'dashboard_post_id',
    JSON.stringify({
      postId: 't3_dashboard',
      subredditName: 'testsub',
      createdAtMs: 1,
      updatedAtMs: 1,
    })
  );
};

describe('menu helpers', () => {
  it('shows action-specific points in enforcement rule options', async () => {
    vi.resetModules();
    vi.doMock('@devvit/web/server', () => ({
      reddit: {},
      redis: {},
      settings: { getAll: vi.fn(async () => ({})) },
    }));
    const { buildEnforcementFields } = await import('./menu');

    const fields = buildEnforcementFields('nonce-1', 'warn_remove', {
      ...DEFAULT_CONFIG,
      rules: [
        { id: 'rule-general', label: 'Community rule violation', enabled: true },
        {
          id: 'rule-severe',
          label: 'Severe violation',
          enabled: true,
          pointOverrides: { warn_remove: 7 },
        },
      ],
    });

    expect(fields[0]).toMatchObject({
      name: 'ruleId',
      options: [
        { label: 'Community rule violation (+3)', value: 'rule-general' },
        { label: 'Severe violation (+7)', value: 'rule-severe' },
      ],
    });

    const nonceField = fields.find(
      (field) => 'name' in field && field.name === 'formNonce'
    );
    expect(nonceField).toMatchObject({
      name: 'formNonce',
      label: 'Form token',
      type: 'select',
      required: true,
      options: [{ label: 'Current moderation action', value: 'nonce-1' }],
      defaultValue: ['nonce-1'],
    });
  });
});

describe('menu routes', () => {
  it.each(['/warn-post', '/warn-nsfw-post', '/history', '/profile'])(
    'rejects a malformed target request on %s before contacting Reddit',
    async (path) => {
      const { menu, reddit, redis, settings } = await loadMenu(['all']);

      const response = await menu.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'null',
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        showToast: 'StrikeLedger could not load the selected content.',
      });
      expect(reddit.getPostById).not.toHaveBeenCalled();
      expect(reddit.getCommentById).not.toHaveBeenCalled();
      expect(settings.getAll).not.toHaveBeenCalled();
      expect(redis.values.size).toBe(0);
    }
  );

  it('opens Settings using the request subreddit without another Reddit lookup', async () => {
    const { menu, reddit, redis } = await loadMenu(['posts'], {
      subredditName: 'testsub',
    });
    await saveDashboardRecord(redis);

    const response = await menu.request(requestMenu('/settings'));

    await expect(response.json()).resolves.toHaveProperty('navigateTo');
    expect(reddit.getCurrentSubreddit).not.toHaveBeenCalled();
  });

  it.each([
    ['/warn-post', 'post', 'getPostById'],
    ['/warn-comment', 'comment', 'getCommentById'],
    ['/history', 'post', 'getPostById'],
    ['/profile', 'comment', 'getCommentById'],
  ] as const)('reports a stale target on %s', async (route, location, lookup) => {
    const { menu, reddit, redis, settings } = await loadMenu(['all']);
    reddit[lookup].mockRejectedValueOnce(new Error('Target disappeared'));

    const response = await menu.request(requestMenu(route, {
      targetId: location === 'post' ? 't3_target' : 't1_target',
      location,
    }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      showToast: 'StrikeLedger could not load the selected content.',
    });
    expect(settings.getAll).not.toHaveBeenCalled();
    expect(reddit.submitCustomPost).not.toHaveBeenCalled();
    expect(redis.values.size).toBe(0);
  });

  it.each([
    ['/warn-post', 'post', 't3_target', { subredditName: 'othersub' }],
    ['/history', 'post', 't3_target', { subredditName: 'othersub' }],
    ['/warn-comment', 'comment', 't1_target', { id: 't1_other' }],
    ['/profile', 'comment', 't1_target', { id: 't1_other' }],
  ] as const)(
    'rejects a target outside the requested identity or subreddit on %s',
    async (path, location, targetId, target) => {
      const { menu, reddit, redis, settings } = await loadMenu(['all'], {
        target,
        subredditName: 'testsub',
      });

      const response = await menu.request(
        requestMenu(path, { targetId, location })
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        showToast: 'StrikeLedger could not load the selected content.',
      });
      expect(reddit.getCurrentUser).not.toHaveBeenCalled();
      expect(reddit.getModerators).not.toHaveBeenCalled();
      expect(reddit.getCurrentSubreddit).not.toHaveBeenCalled();
      expect(reddit.submitCustomPost).not.toHaveBeenCalled();
      expect(settings.getAll).not.toHaveBeenCalled();
      expect(redis.values.size).toBe(0);
      expect(redis.sortedSets.size).toBe(0);
    }
  );

  it('denies Warn without creating a form or nonce when enforcement permission is missing', async () => {
    const { menu, redis, settings } = await loadMenu(['wiki']);

    const response = await menu.request(requestMenu('/warn-post'));
    const body = await response.json();

    expect(body).toEqual({
      showToast: 'StrikeLedger requires posts or all moderator permission.',
    });
    expect(body).not.toHaveProperty('showForm');
    expect(settings.getAll).not.toHaveBeenCalled();
    expect(
      Array.from(redis.values.keys()).filter((key) => key.startsWith('form_nonce:'))
    ).toHaveLength(0);
  });

  it('denies History to non-moderators', async () => {
    const { menu, redis } = await loadMenu([]);

    const response = await menu.request(requestMenu('/history'));

    await expect(response.json()).resolves.toEqual({
      showToast: 'StrikeLedger requires moderator permission.',
    });
    expect(redis.values.size).toBe(0);
  });

  it('persists an enforcement nonce before showing the form', async () => {
    const { menu, reddit, redis } = await loadMenu(['posts'], {
      subredditName: 'TESTSUB',
    });

    const response = await menu.request(requestMenu('/warn-post'));
    const body = await response.json();
    const nonce = body.showForm.form.fields.find(
      (field: { name: string }) => field.name === 'formNonce'
    ).defaultValue[0];

    const record = JSON.parse(redis.values.get(`form_nonce:${nonce}`)!);
    expect(record).toMatchObject({
      targetId: 't3_target',
      ruleOptions: body.showForm.form.fields.find(
        (field: { name: string }) => field.name === 'ruleId'
      ).options,
    });
    expect(reddit.getCurrentSubreddit).not.toHaveBeenCalled();
  });

  it('creates and stores the dashboard when a manager opens History without one', async () => {
    const { menu, reddit, redis } = await loadMenu(['all']);

    const response = await menu.request(requestMenu('/history'));

    await expect(response.json()).resolves.toMatchObject({
      navigateTo: { url: 'https://reddit.com/r/testsub/comments/dashboard' },
    });
    expect(reddit.submitCustomPost).toHaveBeenCalledWith(
      expect.objectContaining({ entry: 'dashboard', subredditName: 'testsub' })
    );
    expect(redis.values.get('dashboard_post_id')).toContain('t3_dashboard');
  });

  it('rejects an authorless Profile before creating the dashboard', async () => {
    const { menu, reddit, redis } = await loadMenu(['all'], {
      target: { authorId: undefined, authorName: undefined },
    });

    const response = await menu.request(requestMenu('/profile'));

    await expect(response.json()).resolves.toEqual({
      showToast: 'StrikeLedger cannot open a profile without an author.',
    });
    expect(reddit.submitCustomPost).not.toHaveBeenCalled();
    expect(redis.values.size).toBe(0);
  });

  it('saves target-only History context when the target has no author', async () => {
    const { menu, redis } = await loadMenu(['posts'], {
      target: { authorId: undefined, authorName: undefined },
    });
    await saveDashboardRecord(redis);

    const response = await menu.request(requestMenu('/history'));

    await expect(response.json()).resolves.toMatchObject({ navigateTo: {} });
    const record = JSON.parse(
      Array.from(redis.values.entries()).find(([key]) =>
        key.startsWith('view_context:')
      )?.[1] ?? ''
    );
    expect(record).toMatchObject({ targetId: 't3_target' });
    expect(record).not.toHaveProperty('userKey');
  });

  it('serializes dashboard creation through Reddit and reuses the saved post', async () => {
    const { menu, reddit } = await loadMenu(['all']);
    let finishPost!: (post: ReturnType<typeof dashboardPost>) => void;
    let startPost!: () => void;
    const started = new Promise<void>((resolve) => {
      startPost = resolve;
    });
    const submitted = new Promise<ReturnType<typeof dashboardPost>>(
      (resolve) => {
        finishPost = resolve;
      }
    );
    reddit.submitCustomPost.mockImplementationOnce(() => {
      startPost();
      return submitted;
    });

    const first = menu.request(requestMenu('/settings'));
    await started;
    const concurrent = await menu.request(requestMenu('/settings'));
    finishPost(dashboardPost());

    await expect((await first).json()).resolves.toHaveProperty('navigateTo');
    await expect(concurrent.json()).resolves.toHaveProperty('showToast');
    const retry = await menu.request(requestMenu('/settings'));
    await expect(retry.json()).resolves.toHaveProperty('navigateTo');
    expect(reddit.submitCustomPost).toHaveBeenCalledTimes(1);
  });

  it('recovers a published dashboard after its Redis finalization fails', async () => {
    vi.useFakeTimers();
    try {
      const { menu, reddit, redis } = await loadMenu(['all']);
      const published = dashboardPost();
      reddit.submitCustomPost.mockImplementationOnce(async (options) => {
        published.getPostData.mockResolvedValue(options?.postData ?? {});
        return published;
      });
      reddit.getPostsByUser.mockReturnValue({
        all: vi.fn(async () => [published]),
      });
      const set = redis.set.bind(redis);
      const write = vi.spyOn(redis, 'set').mockImplementation(async (key, value) => {
        if (key === 'dashboard_post_id') {
          throw new Error('Redis finalization unavailable.');
        }
        return set(key, value);
      });

      const first = await menu.request(requestMenu('/settings'));
      await expect(first.json()).resolves.toMatchObject({
        showToast: expect.stringContaining('could not confirm dashboard setup'),
      });
      write.mockRestore();
      vi.setSystemTime(Date.now() + 61_000);
      reddit.getPostsByUser.mockReturnValueOnce({
        all: vi.fn(async () => { throw new Error('Reddit listing unavailable.'); }),
      });
      const uncertain = await menu.request(requestMenu('/settings'));
      await expect(uncertain.json()).resolves.toMatchObject({
        showToast: expect.stringContaining('could not confirm dashboard setup'),
      });
      expect(reddit.submitCustomPost).toHaveBeenCalledTimes(1);

      const retry = await menu.request(requestMenu('/settings'));
      await expect(retry.json()).resolves.toHaveProperty('navigateTo');
      expect(reddit.submitCustomPost).toHaveBeenCalledTimes(1);
      expect(redis.values.get('dashboard_post_id')).toContain(published.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    'finishes the same dashboard when the first save rejects, committed: %s',
    async (committed) => {
      const { menu, redis, reddit } = await loadMenu(['all']);
      const runTransaction = redis.runTransaction.bind(redis);
      const transaction = vi.spyOn(redis, 'runTransaction');
      const write = vi.spyOn(redis, 'set');
      reddit.submitCustomPost.mockImplementationOnce(async () => {
        transaction.mockImplementationOnce(async (keys, operation) => {
          if (committed) {
            await runTransaction(keys, operation);
          }
          throw new Error('Redis completion acknowledgement unavailable.');
        });
        return dashboardPost();
      });

      const response = await menu.request(requestMenu('/settings'));
      await expect(response.json()).resolves.toMatchObject({
        navigateTo: { url: 'https://reddit.com/r/testsub/comments/dashboard' },
      });
      expect(redis.values.get('dashboard_post_id')).toContain('t3_dashboard');
      expect(redis.values.has('dashboard_post_creation')).toBe(false);
      expect(
        transaction.mock.calls.filter(([keys]) =>
          keys.includes('dashboard_post_creation')
        )
      ).toHaveLength(3);
      expect(
        write.mock.calls.filter(([key]) => key === 'dashboard_post_id')
      ).toHaveLength(1);

      const reopen = await menu.request(requestMenu('/settings'));
      await expect(reopen.json()).resolves.toHaveProperty('navigateTo');
      expect(reddit.submitCustomPost).toHaveBeenCalledTimes(1);
    }
  );

  it('navigates to the stored dashboard with saved History bootstrap state', async () => {
    const { menu, redis } = await loadMenu(['posts']);
    await saveDashboardRecord(redis);

    const response = await menu.request(requestMenu('/history'));
    const body = await response.json();

    expect(body).toEqual({
      navigateTo: {
        url: 'https://reddit.com/r/testsub/comments/dashboard',
        permalink: '/r/testsub/comments/dashboard',
      },
    });
    expect(redis.values.get('dashboard_bootstrap:testsub:mod-a')).toContain(
      '"view":"history"'
    );
  });

  it('keeps the stored dashboard and asks the moderator to retry after a transient read failure', async () => {
    const { menu, reddit, redis } = await loadMenu(['all'], {
      dashboardReadError: new Error('temporary Reddit failure'),
    });
    await saveDashboardRecord(redis);

    const response = await menu.request(requestMenu('/history'));

    await expect(response.json()).resolves.toEqual({
      showToast: 'StrikeLedger dashboard is temporarily unavailable. Please try again.',
    });
    expect(reddit.submitCustomPost).not.toHaveBeenCalled();
    expect(redis.values.get('dashboard_post_id')).toContain('t3_dashboard');
  });

  it('recreates a stored dashboard that Reddit reports as missing', async () => {
    const { menu, reddit, redis } = await loadMenu(['all'], {
      dashboard: { id: 't3_replacement' },
      dashboardReadError: new Error('no post t3_dashboard'),
    });
    await saveDashboardRecord(redis);

    const response = await menu.request(requestMenu('/history'));

    await expect(response.json()).resolves.toMatchObject({
      navigateTo: { url: 'https://reddit.com/r/testsub/comments/dashboard' },
    });
    expect(reddit.submitCustomPost).toHaveBeenCalledWith(
      expect.objectContaining({ entry: 'dashboard', subredditName: 'testsub' })
    );
    expect(redis.values.get('dashboard_post_id')).toContain('t3_replacement');
  });

  it('clears a stored dashboard only when the read post belongs to another subreddit', async () => {
    const { menu, redis } = await loadMenu(['posts'], {
      dashboard: { subredditName: 'othersub' },
    });
    await saveDashboardRecord(redis);

    const response = await menu.request(requestMenu('/history'));

    await expect(response.json()).resolves.toEqual({
      showToast:
        'StrikeLedger dashboard has not been created. A moderator with all permission must open Admin first.',
    });
    expect(redis.values.has('dashboard_post_id')).toBe(false);
  });
});
