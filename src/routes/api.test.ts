import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../core/config';
import {
  EMPTY_SIDE_EFFECTS,
  SCHEMA_VERSION,
  type LedgerEntry,
  type StrikeLedgerConfig,
} from '../core/domain';

type RedisZMember = {
  member: string;
  score: number;
};

type PostScoreMock = {
  subredditName: string;
  createdAt: Date;
  score: number;
};

type RedisSetMockOptions = {
  expiration?: Date;
  expiresAtMs?: number;
};

class ApiRedisMock {
  readonly values = new Map<string, string>();
  readonly expiresAtMs = new Map<string, number>();
  readonly sortedSets = new Map<string, Map<string, number>>();
  readonly setCalls: Array<{ key: string; value: string }> = [];
  readonly zRangeCalls: Array<{
    key: string;
    start: number;
    stop: number;
    options: { reverse?: boolean };
  }> = [];

  async get(key: string): Promise<string | undefined> {
    const expiresAtMs = this.expiresAtMs.get(key);
    if (expiresAtMs !== undefined && expiresAtMs <= Date.now()) {
      this.values.delete(key);
      this.expiresAtMs.delete(key);
      return undefined;
    }

    return this.values.get(key);
  }

  async mGet(keys: string[]): Promise<(string | null)[]> {
    return Promise.all(keys.map(async (key) => (await this.get(key)) ?? null));
  }

  async set(
    key: string,
    value: string,
    options: RedisSetMockOptions = {}
  ): Promise<string> {
    this.setCalls.push({ key, value });
    this.values.set(key, value);
    const expiresAtMs =
      options.expiresAtMs ?? options.expiration?.getTime() ?? null;
    if (expiresAtMs === null) {
      this.expiresAtMs.delete(key);
    } else {
      this.expiresAtMs.set(key, expiresAtMs);
    }
    return 'OK';
  }

  async del(...keys: string[]): Promise<void> {
    for (const key of keys) {
      this.values.delete(key);
      this.expiresAtMs.delete(key);
      this.sortedSets.delete(key);
    }
  }

  async incrBy(key: string, value: number): Promise<number> {
    const current = Number(this.values.get(key) ?? '0');
    const next = Number.isFinite(current) ? current + value : value;
    this.values.set(key, String(next));
    return next;
  }

  async zAdd(key: string, member: RedisZMember): Promise<number> {
    const set = this.sortedSets.get(key) ?? new Map<string, number>();
    set.set(member.member, member.score);
    this.sortedSets.set(key, set);
    return 1;
  }

  async zRem(key: string, members: string[]): Promise<void> {
    const set = this.sortedSets.get(key);
    if (!set) {
      return;
    }

    for (const member of members) {
      set.delete(member);
    }
  }

  async zRange(
    key: string,
    start: number,
    stop: number,
    options: { reverse?: boolean } = {}
  ): Promise<RedisZMember[]> {
    this.zRangeCalls.push({ key, start, stop, options });
    const set = this.sortedSets.get(key);
    if (!set) {
      return [];
    }

    const members = Array.from(set.entries())
      .sort(([leftMember, leftScore], [rightMember, rightScore]) => {
        if (leftScore !== rightScore) {
          return leftScore - rightScore;
        }

        return leftMember.localeCompare(rightMember);
      })
      .map(([member, score]) => ({ member, score }));

    if (options.reverse) {
      members.reverse();
    }

    const normalizedStop = stop < 0 ? members.length + stop : stop;
    if (normalizedStop < start) {
      return [];
    }

    return members.slice(start, normalizedStop + 1);
  }

  async watch() {
    let commandCount = 0;
    return {
      multi: vi.fn(async () => undefined),
      set: vi.fn(
        async (key: string, value: string, options?: RedisSetMockOptions) => {
          commandCount += 1;
          return this.set(key, value, options);
        }
      ),
      del: vi.fn(async (...keys: string[]) => {
        commandCount += 1;
        return this.del(...keys);
      }),
      incrBy: vi.fn(async (key: string, value: number) => {
        commandCount += 1;
        return this.incrBy(key, value);
      }),
      zAdd: vi.fn(async (key: string, member: RedisZMember) => {
        commandCount += 1;
        return this.zAdd(key, member);
      }),
      zRem: vi.fn(async (key: string, members: string[]) => {
        commandCount += 1;
        return this.zRem(key, members);
      }),
      exec: vi.fn(async () => Array.from({ length: commandCount }, () => 'OK')),
      discard: vi.fn(async () => undefined),
      unwatch: vi.fn(async () => undefined),
    };
  }
}

const buildEntry = (overrides: Partial<LedgerEntry> = {}): LedgerEntry => ({
  schemaVersion: SCHEMA_VERSION,
  entryId: 'entry-1',
  subredditName: 'testsub',
  userId: 't2_user',
  username: 'target-user',
  userKey: 'id:t2_user',
  targetId: 't3_target',
  targetKind: 'post',
  targetPermalink: '/r/testsub/comments/target',
  action: 'warn_remove',
  ruleId: 'rule-general',
  ruleLabel: 'Community rule violation',
  publicCommentOverrideUsed: false,
  originalPoints: 3,
  moderatorUsername: 'mod-a',
  createdAtMs: Date.now(),
  status: 'succeeded',
  duplicateKey: 'duplicate',
  moderatorRetryKey: 'retry',
  idempotencyInputs: {},
  formNonce: 'nonce-1',
  sideEffects: { ...EMPTY_SIDE_EFFECTS, publicComment: 'succeeded' },
  ...overrides,
});

const loadApi = async (
  permissions: string[] | null,
  options: {
    requestContext?: { subredditName?: string };
    listedModerator?: boolean;
    redditRules?: Array<{
      shortName: string;
      description: string;
      kind: string;
      violationReason: string;
      priority: number;
    }>;
    nativeSettings?: Record<string, unknown>;
    postsByUser?: PostScoreMock[];
    targetPost?: Record<string, unknown>;
    targetComment?: Record<string, unknown>;
  } = {}
) => {
  vi.resetModules();
  const redis = new ApiRedisMock();
  const user =
    permissions === null
      ? null
      : {
          id: 't2_mod_a',
          username: 'mod-a',
          getModPermissionsForSubreddit: vi.fn(async () => permissions),
        };
  const reddit = {
    getCurrentSubreddit: vi.fn(async () => ({ name: 'testsub' })),
    getCurrentUser: vi.fn(async () => user),
    getUserByUsername: vi.fn(async (username: string) => ({
      id: `t2_${username.toLowerCase().replace(/[^a-z0-9_]/g, '')}`,
      username,
    })),
    getUserById: vi.fn(
      async (
        userId: string
      ): Promise<{ id: string; username: string } | undefined> => ({
        id: userId,
        username: userId.replace(/^t2_/, ''),
      })
    ),
    getModerators: vi.fn(() => ({
      all: vi.fn(async () =>
        options.listedModerator && user ? [{ username: user.username }] : []
      ),
    })),
    getRules: vi.fn(async () => options.redditRules ?? []),
    getPostsByUser: vi.fn(() => buildAsyncListing(options.postsByUser ?? [])),
    getPostById: vi.fn(
      async () =>
        options.targetPost ?? {
          id: 't3_target',
          subredditName: 'testsub',
          authorId: 't2_user',
          authorName: 'target-user',
          permalink: '/r/testsub/comments/target',
          locked: false,
          removed: false,
          nsfw: false,
          addComment: vi.fn(async () => ({
            id: 't1_warning',
            distinguish: vi.fn(async () => undefined),
            lock: vi.fn(async () => undefined),
          })),
          remove: vi.fn(async () => undefined),
          markAsNsfw: vi.fn(async () => undefined),
        }
    ),
    getCommentById: vi.fn(
      async () =>
        options.targetComment ?? {
          id: 't1_target',
          postId: 't3_target',
          subredditName: 'testsub',
          authorId: 't2_user',
          authorName: 'target-user',
          permalink: '/r/testsub/comments/target/_/comment',
          locked: false,
          removed: false,
          reply: vi.fn(async () => ({
            id: 't1_warning',
            distinguish: vi.fn(async () => undefined),
            lock: vi.fn(async () => undefined),
          })),
          remove: vi.fn(async () => undefined),
        }
    ),
    addModNote: vi.fn(async () => ({ id: 'mod-note-1' })),
    modMail: {
      createConversation: vi.fn(async () => ({
        conversation: { id: 'conversation-1' },
      })),
    },
  };
  const settings = {
    getAll: vi.fn(async () => options.nativeSettings ?? {}),
  };

  const context = options.requestContext ?? { subredditName: 'testsub' };
  vi.doMock('@devvit/web/server', () => ({ context, reddit, redis, settings }));
  const { api } = await import('./api');
  return { api, reddit, redis, settings };
};

const seedViewContext = async (
  redis: ApiRedisMock,
  overrides: Record<string, unknown> = {}
) => {
  const createdAtMs =
    typeof overrides.createdAtMs === 'number'
      ? overrides.createdAtMs
      : Date.now();
  const expiresAtMs =
    typeof overrides.expiresAtMs === 'number'
      ? overrides.expiresAtMs
      : createdAtMs + 15 * 60 * 1000;
  const record = {
    token: 'token-1',
    targetId: 't3_target',
    targetKind: 'post',
    subredditName: 'testsub',
    userKey: 'id:t2_user',
    authorId: 't2_user',
    authorName: 'target-user',
    createdAtMs,
    expiresAtMs,
    ...overrides,
  };

  await redis.set(
    `view_context:${String(overrides.token ?? 'token-1')}`,
    JSON.stringify(record),
    { expiresAtMs }
  );
};

const seedLedger = async (redis: ApiRedisMock, entry = buildEntry()) => {
  await redis.set(`ledger_entry:${entry.entryId}`, JSON.stringify(entry));
  await redis.zAdd(`user:${entry.userKey}:ledger`, {
    member: entry.entryId,
    score: entry.createdAtMs,
  });
  await redis.zAdd(`target:${entry.targetId}:entries`, {
    member: entry.entryId,
    score: entry.createdAtMs,
  });
  await redis.zAdd(`ledger:${entry.subredditName.toLowerCase()}:entries`, {
    member: entry.entryId,
    score: entry.createdAtMs,
  });
};

const seedActiveTotal = async (redis: ApiRedisMock, total: number) => {
  await redis.set(
    'user:id:t2_user:active_total',
    JSON.stringify({
      total,
      decayAmount: DEFAULT_CONFIG.decayAmount,
      decayIntervalDays: DEFAULT_CONFIG.decayIntervalDays,
      expiresAtMs: Date.now() + 60_000,
    })
  );
};

const buildAsyncListing = <T>(items: T[]) => ({
  all: vi.fn(async () => items),
  get: vi.fn(async (count: number) => items.slice(0, count)),
  async *[Symbol.asyncIterator]() {
    for (const item of items) {
      yield item;
    }
  },
});

describe('api routes', () => {
  it('rejects non-moderators', async () => {
    const { api, reddit } = await loadApi(null);

    const response = await api.request('/settings');

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'moderator_required',
    });
    expect(reddit.getCurrentSubreddit).not.toHaveBeenCalled();
  });

  it('uses the subreddit name in request metadata without fetching the subreddit', async () => {
    const { api, reddit } = await loadApi(['posts'], {
      requestContext: { subredditName: 'metadata_sub' },
    });

    const response = await api.request('/settings');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      subredditName: 'metadata_sub',
    });
    expect(reddit.getCurrentSubreddit).not.toHaveBeenCalled();
    expect(reddit.getCurrentUser).toHaveBeenCalledOnce();
    const actor = await reddit.getCurrentUser.mock.results[0]?.value;
    expect(actor?.getModPermissionsForSubreddit).toHaveBeenCalledWith(
      'metadata_sub'
    );
  });

  it('fetches the subreddit when the request metadata has no name', async () => {
    const { api, reddit } = await loadApi(['posts'], { requestContext: {} });

    const response = await api.request('/settings');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      subredditName: 'testsub',
    });
    expect(reddit.getCurrentSubreddit).toHaveBeenCalledOnce();
  });

  it.each([
    ['/settings', 'all_permission_required'],
    ['/recalculate-user-total', 'all_permission_required'],
    ['/reverse', 'posts_permission_required'],
  ])(
    'rejects invalid JSON objects for %s after checking permissions',
    async (route, permissionError) => {
      const { api, redis, reddit, settings } = await loadApi(['all']);
      const watch = vi.spyOn(redis, 'watch');
      const post = (body: string): RequestInit => ({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });

      for (const body of ['null', '{', '[]', '42', '"text"', 'true']) {
        const response = await api.request(route, post(body));
        expect(response.status, body).toBe(400);
        await expect(response.json()).resolves.toEqual({ error: 'invalid_json' });
      }
      expect(watch).not.toHaveBeenCalled();
      expect(redis.setCalls).toEqual([]);
      expect(settings.getAll).not.toHaveBeenCalled();
      expect(reddit.addModNote).not.toHaveBeenCalled();
      expect(reddit.modMail.createConversation).not.toHaveBeenCalled();

      const { api: readOnlyApi } = await loadApi(['wiki']);
      const denied = await readOnlyApi.request(route, post('null'));
      expect(denied.status).toBe(403);
      await expect(denied.json()).resolves.toEqual({ error: permissionError });
    }
  );

  it('reads settings for moderators', async () => {
    const { api } = await loadApi(['posts']);

    const response = await api.request('/settings');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      subredditName: 'testsub',
      canManage: false,
      config: {
        revision: 1,
      },
    });
  });

  it('marks bootstrap responses without pending menu launches', async () => {
    const { api } = await loadApi(['posts']);

    const response = await api.request('/bootstrap');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      view: 'settings',
      hasPendingBootstrap: false,
    });
  });

  it('returns limited bootstrap information for logged-in non-moderators', async () => {
    const { api } = await loadApi([]);

    const response = await api.request('/bootstrap');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      view: 'limited',
      subredditName: 'testsub',
      currentUsername: 'mod-a',
      hasPendingBootstrap: false,
    });
  });

  it('marks bootstrap responses that consume pending menu launches', async () => {
    const { api, redis } = await loadApi(['posts']);
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'profile',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'view-token',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 15 * 60 * 1000,
      })
    );

    const response = await api.request('/bootstrap');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      view: 'profile',
      contextToken: 'view-token',
      hasPendingBootstrap: true,
    });
    expect(redis.values.has('dashboard_bootstrap:testsub:mod-a')).toBe(false);
  });

  it('opens the previewed author without consuming a newer launch in another tab', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis, { token: 'alice' });
    await seedViewContext(redis, { token: 'bob', userKey: 'id:t2_bob' });
    await seedViewContext(redis, { token: 'foreign', subredditName: 'elsewhere' });
    const key = 'dashboard_bootstrap:testsub:mod-a';
    await redis.set(key, JSON.stringify({
      view: 'profile',
      contextToken: 'bob',
      subredditName: 'testsub',
      moderatorUsername: 'mod-a',
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 900_000,
    }));

    expect((await api.request('/bootstrap?contextToken=expired')).status).toBe(404);
    expect((await api.request('/bootstrap?contextToken=foreign')).status).toBe(404);
    const first = await api.request('/bootstrap?contextToken=alice');
    expect(await first.json()).toMatchObject({ view: 'history', contextToken: 'alice' });
    expect(redis.values.has(key)).toBe(true);
    const second = await api.request('/bootstrap?contextToken=bob');
    expect(await second.json()).toMatchObject({ contextToken: 'bob' });
    expect(redis.values.has(key)).toBe(false);
  });

  it('ignores expired pending dashboard bootstrap records', async () => {
    const { api, redis } = await loadApi(['posts']);
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'profile',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'view-token',
        createdAtMs: Date.now() - 16 * 60 * 1000,
        expiresAtMs: Date.now() - 1,
      })
    );

    const response = await api.request('/bootstrap');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      view: 'settings',
      hasPendingBootstrap: false,
    });
    expect(redis.values.has('dashboard_bootstrap:testsub:mod-a')).toBe(false);
  });

  it('returns inline profile preview without consuming pending profile launches', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis, { token: 'view-token' });
    await seedLedger(redis);
    await seedActiveTotal(redis, 3);
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'profile',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'view-token',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 15 * 60 * 1000,
      })
    );

    const response = await api.request('/inline-profile-preview');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: 'available',
      contextToken: 'view-token',
      context: {
        userKey: 'id:t2_user',
        authorName: 'target-user',
      },
      summary: {
        activeTotal: 3,
        originalPoints: 3,
        reversedEntries: 0,
      },
    });
    expect(body).not.toHaveProperty('recentEntries');
    expect(redis.values.has('dashboard_bootstrap:testsub:mod-a')).toBe(true);

    const bootstrapResponse = await api.request('/bootstrap');
    await expect(bootstrapResponse.json()).resolves.toMatchObject({
      view: 'profile',
      contextToken: 'view-token',
      hasPendingBootstrap: true,
    });
    expect(redis.values.has('dashboard_bootstrap:testsub:mod-a')).toBe(false);
  });

  it('counts successful removals only in the inline profile', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis);
    await seedActiveTotal(redis, 6);
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'profile',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'token-1',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
      })
    );

    const ruleLabel = 'Community rule';
    for (const remove of ['succeeded', 'failed', 'pending'] as const) {
      await seedLedger(
        redis,
        buildEntry({
          entryId: remove,
          action: 'warn_remove',
          ruleLabel,
          sideEffects: { ...EMPTY_SIDE_EFFECTS, remove },
        })
      );
    }

    const response = await api.request('/inline-profile-preview');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'available',
      summary: { removalsByRule: { [ruleLabel]: 1 } },
    });
  });

  it('uses cached active total for inline profile preview without recalculating totals', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis, { token: 'view-token' });
    await seedLedger(redis);
    await seedActiveTotal(redis, 9);
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'profile',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'view-token',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 15 * 60 * 1000,
      })
    );

    const response = await api.request('/inline-profile-preview');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: 'available',
      summary: {
        activeTotal: 9,
      },
    });
    expect(
      redis.setCalls.filter(
        (call) => call.key === 'user:id:t2_user:active_total'
      )
    ).toHaveLength(1);
    expect(
      redis.zRangeCalls
        .filter((call) => call.key === 'user:id:t2_user:ledger')
        .every((call) => call.stop <= 25)
    ).toBe(true);
    expect(redis.values.has('dashboard_bootstrap:testsub:mod-a')).toBe(true);
  });

  it('marks inline Profile as bounded when a recent index entry is missing', async () => {
    const { api, redis } = await loadApi(['posts']);
    const baseMs = Date.now() - 60_000;
    await seedViewContext(redis, { token: 'view-token' });
    for (let index = 0; index < 27; index += 1) {
      await seedLedger(
        redis,
        buildEntry({
          entryId: `entry-${index}`,
          createdAtMs: baseMs + index,
          originalPoints: 1,
        })
      );
    }
    await redis.zAdd('user:id:t2_user:ledger', {
      member: 'absent-entry',
      score: baseMs + 27,
    });
    await seedActiveTotal(redis, 27);
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'profile',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'view-token',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 15 * 60 * 1000,
      })
    );

    const response = await api.request('/inline-profile-preview');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'available',
      summary: { originalPoints: 25, hasMoreEntries: true },
    });
    expect(
      redis.zRangeCalls.filter((call) => call.key === 'user:id:t2_user:ledger')
    ).toEqual([expect.objectContaining({ start: 0, stop: 25 })]);
  });

  it('keeps inline profile preview to one raw ledger page when other subreddits dominate', async () => {
    const { api, redis } = await loadApi(['posts']);
    const baseMs = Date.now();
    await seedViewContext(redis, { token: 'view-token' });
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'current-subreddit-entry',
        createdAtMs: baseMs,
      })
    );
    for (let index = 0; index < 40; index += 1) {
      await seedLedger(
        redis,
        buildEntry({
          entryId: `other-subreddit-entry-${index}`,
          subredditName: 'othersub',
          targetId: `t3_other_${index}`,
          targetPermalink: `/r/othersub/comments/other_${index}`,
          originalPoints: 99,
          createdAtMs: baseMs + index + 1,
        })
      );
    }
    await seedActiveTotal(redis, 3);
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'profile',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'view-token',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 15 * 60 * 1000,
      })
    );

    const response = await api.request('/inline-profile-preview');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: 'available',
      summary: {
        activeTotal: 3,
        originalPoints: 0,
        hasMoreEntries: true,
      },
    });
    expect(
      redis.zRangeCalls.filter((call) => call.key === 'user:id:t2_user:ledger')
    ).toEqual([
      expect.objectContaining({
        start: 0,
        stop: 25,
      }),
    ]);
  });

  it('returns inline history launch state without consuming pending history launches', async () => {
    const { api, redis } = await loadApi(['posts']);
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'history',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'view-token',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 15 * 60 * 1000,
      })
    );

    const response = await api.request('/inline-profile-preview');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'history',
      contextToken: 'view-token',
    });
    expect(redis.values.has('dashboard_bootstrap:testsub:mod-a')).toBe(true);
  });

  it('does not expose inline profile preview data to non-moderators', async () => {
    const { api, redis } = await loadApi([]);
    await seedViewContext(redis, { token: 'view-token' });
    await seedLedger(redis);
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'profile',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'view-token',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 15 * 60 * 1000,
      })
    );

    const response = await api.request('/inline-profile-preview');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: 'unavailable',
      subredditName: 'testsub',
      currentUsername: 'mod-a',
    });
    expect(body).not.toHaveProperty('moderatorUsername');
    expect(body).not.toHaveProperty('contextToken');
    expect(body).not.toHaveProperty('context');
    expect(body).not.toHaveProperty('summary');
    expect(body).not.toHaveProperty('recentEntries');
  });

  it('falls back when inline profile preview cache is unavailable', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis, { token: 'view-token' });
    await seedLedger(redis);
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'profile',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'view-token',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 15 * 60 * 1000,
      })
    );

    const response = await api.request('/inline-profile-preview');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: 'unavailable',
      subredditName: 'testsub',
      currentUsername: 'mod-a',
      moderatorUsername: 'mod-a',
    });
    expect(body).not.toHaveProperty('contextToken');
    expect(body).not.toHaveProperty('context');
    expect(body).not.toHaveProperty('summary');
    expect(
      redis.zRangeCalls.filter((call) => call.key === 'user:id:t2_user:ledger')
    ).toHaveLength(0);
    expect(redis.values.has('dashboard_bootstrap:testsub:mod-a')).toBe(true);
  });

  it('falls back when inline profile preview context is expired', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis, {
      token: 'view-token',
      createdAtMs: Date.now() - 16 * 60 * 1000,
      expiresAtMs: Date.now() - 1,
    });
    await seedLedger(redis);
    await seedActiveTotal(redis, 3);
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'profile',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'view-token',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 15 * 60 * 1000,
      })
    );

    const response = await api.request('/inline-profile-preview');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: 'unavailable',
      subredditName: 'testsub',
      currentUsername: 'mod-a',
      moderatorUsername: 'mod-a',
    });
    expect(body).not.toHaveProperty('contextToken');
    expect(body).not.toHaveProperty('context');
    expect(body).not.toHaveProperty('summary');
    expect(redis.values.has('dashboard_bootstrap:testsub:mod-a')).toBe(true);
  });

  it('keeps inline profile preview scoped to the ID-key context', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis, { token: 'view-token' });
    await seedLedger(
      redis,
      buildEntry({
        userKey: 'name:target-user',
        username: 'TargetUser',
      })
    );
    await seedActiveTotal(redis, 3);
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'profile',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'view-token',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 15 * 60 * 1000,
      })
    );

    const response = await api.request('/inline-profile-preview');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: 'available',
      summary: {
        activeTotal: 3,
        originalPoints: 0,
      },
    });
  });

  it('keeps listed moderators with no explicit permissions on moderator bootstrap', async () => {
    const { api, redis } = await loadApi([], { listedModerator: true });
    await redis.set(
      'dashboard_bootstrap:testsub:mod-a',
      JSON.stringify({
        view: 'profile',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        contextToken: 'view-token',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 15 * 60 * 1000,
      })
    );

    const response = await api.request('/bootstrap');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      view: 'profile',
      moderatorUsername: 'mod-a',
      currentUsername: 'mod-a',
      contextToken: 'view-token',
      hasPendingBootstrap: true,
    });
    expect(redis.values.has('dashboard_bootstrap:testsub:mod-a')).toBe(false);
  });

  it('reads scalar runtime config from native install settings', async () => {
    const { api, settings } = await loadApi(['posts'], {
      nativeSettings: {
        warnPoints: 2,
        decayIntervalDays: 14,
        userNoticesEnabled: false,
      },
    });

    const response = await api.request('/settings');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(settings.getAll).toHaveBeenCalled();
    expect(body.config).toMatchObject({
      actionPoints: expect.objectContaining({ warn: 2 }),
      decayIntervalDays: 14,
      userNoticesEnabled: false,
    });
  });

  it('allows read APIs for listed moderators with no explicit permissions', async () => {
    const { api } = await loadApi([], { listedModerator: true });

    const response = await api.request('/settings');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      canManage: false,
    });
  });

  it('imports current subreddit rules as a flat ordered preview', async () => {
    const { api, reddit } = await loadApi(['all'], {
      redditRules: [
        {
          shortName: 'Rule 2: Spam',
          description: 'No spam.',
          kind: 'all',
          violationReason: 'Spam',
          priority: 2,
        },
        {
          shortName: 'Rule 1: Personal attacks',
          description: 'No attacks.',
          kind: 'comment',
          violationReason: 'Personal attacks',
          priority: 1,
        },
      ],
    });

    const response = await api.request('/settings/reddit-rules');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(reddit.getRules).toHaveBeenCalledWith('testsub');
    expect(body).toEqual({
      subredditName: 'testsub',
      rules: [
        {
          id: 'rule-1',
          label: 'Rule 1 - Personal attacks',
          redditShortName: 'Rule 1: Personal attacks',
          description: 'No attacks.',
          kind: 'comment',
          violationReason: 'Personal attacks',
          priority: 1,
          enabled: true,
        },
        {
          id: 'rule-2',
          label: 'Rule 2 - Spam',
          redditShortName: 'Rule 2: Spam',
          description: 'No spam.',
          kind: 'all',
          violationReason: 'Spam',
          priority: 2,
          enabled: true,
        },
      ],
    });
  });

  it('requires all permission to import subreddit rules', async () => {
    const { api } = await loadApi(['posts']);

    const response = await api.request('/settings/reddit-rules');

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'all_permission_required',
    });
  });

  it('preserves digits that belong to Reddit rule names', async () => {
    const names = ['18+ only', '21+ only', '2.1 Standards', '12. Be kind'];
    const { api } = await loadApi(['all'], {
      redditRules: names.map((shortName, priority) => ({
        shortName,
        description: '',
        kind: 'all',
        violationReason: shortName,
        priority,
      })),
    });

    const response = await api.request('/settings/reddit-rules');
    const body = await response.json();
    expect(body.rules.map(({ label }: { label: string }) => label)).toEqual([
      'Rule 1 - 18+ only',
      'Rule 2 - 21+ only',
      'Rule 3 - 2.1 Standards',
      'Rule 4 - Be kind',
    ]);
  });

  it('reads compact self summary for logged-in non-moderators', async () => {
    const { api, redis } = await loadApi([]);
    const readEntries = vi.spyOn(redis, 'mGet');
    const createdAtMs = Date.now();
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'self-entry',
        moderatorNote: 'Moderator eyes only',
        userKey: 'id:t2_mod_a',
        username: 'mod-a',
        ruleLabel: 'Rule 1 - Spam',
        originalPoints: 3,
        createdAtMs,
      })
    );
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'other-subreddit-entry',
        subredditName: 'othersub',
        userKey: 'id:t2_mod_a',
        username: 'mod-a',
        originalPoints: 99,
        createdAtMs: createdAtMs + 1,
      })
    );
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'other-user-entry',
        userKey: 'id:t2_other',
        username: 'other-user',
        originalPoints: 99,
        createdAtMs: createdAtMs + 2,
      })
    );

    const response = await api.request('/self-summary');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      subredditName: 'testsub',
      username: 'mod-a',
      activeTotal: 3,
      entries: [
        {
          createdAtMs,
          ruleLabel: 'Rule 1 - Spam',
          activePoints: 3,
        },
      ],
    });
    expect(readEntries).toHaveBeenCalledExactlyOnceWith([
      'ledger_entry:other-subreddit-entry',
      'ledger_entry:self-entry',
    ]);
    expect(
      redis.zRangeCalls.filter(
        ({ key, options }) => key === 'user:id:t2_mod_a:ledger' && options.reverse
      )
    ).toHaveLength(1);
  });

  it.each([false, true])(
    'leaves no active-total cache for a visitor without a ledger (existing cache: %s)',
    async (existingCache) => {
      const { api, redis } = await loadApi([]);
      const cacheKey = 'user:id:t2_mod_a:active_total';
      if (existingCache) {
        await redis.set(cacheKey, '{"total":0}');
      }
      const response = await api.request('/self-summary');

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ activeTotal: 0, entries: [] });
      expect(redis.values.has(cacheKey)).toBe(false);
    }
  );

  it('reads current-subreddit self history past newer entries from another subreddit', async () => {
    const { api, redis } = await loadApi([]);
    const createdAtMs = Date.now();
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'self-entry',
        userKey: 'id:t2_mod_a',
        username: 'mod-a',
        ruleLabel: 'Rule 1 - Spam',
        originalPoints: 3,
        createdAtMs,
      })
    );
    for (let index = 0; index < 25; index += 1) {
      await seedLedger(
        redis,
        buildEntry({
          entryId: `other-subreddit-entry-${index}`,
          subredditName: 'othersub',
          userKey: 'id:t2_mod_a',
          username: 'mod-a',
          targetId: `t3_other_${index}`,
          originalPoints: 99,
          createdAtMs: createdAtMs + index + 1,
        })
      );
    }

    const response = await api.request('/self-summary');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.activeTotal).toBe(3);
    expect(body.entries).toEqual([
      {
        createdAtMs,
        ruleLabel: 'Rule 1 - Spam',
        activePoints: 3,
      },
    ]);
  });

  it('reads history from a server-side view context token', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis);
    await seedLedger(redis, buildEntry({ moderatorNote: 'Exception through Friday' }));

    const response = await api.request('/history?contextToken=token-1');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      activeTotal: 3,
      canReverse: true,
      entries: [
        {
          entryId: 'entry-1',
          moderatorNote: 'Exception through Friday',
          activePoints: 3,
        },
      ],
    });
    expect(
      JSON.parse(redis.values.get('user:id:t2_user:active_total') ?? 'null')
    ).toMatchObject({ total: 3 });
  });

  it('does not advertise reversal to read-only moderators', async () => {
    const { api, redis } = await loadApi(['wiki']);
    await seedViewContext(redis);

    const response = await api.request('/history?contextToken=token-1');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.canReverse).toBe(false);
  });

  it('rejects unsafe history offsets', async () => {
    const { api, redis, settings } = await loadApi(['posts']);
    await seedViewContext(redis);
    const readRedis = vi.spyOn(redis, 'get');

    const response = await api.request(
      '/history?contextToken=token-1&offset=9007199254740992'
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'invalid_offset',
    });
    expect(settings.getAll).not.toHaveBeenCalled();
    expect(readRedis).not.toHaveBeenCalledWith('config');
  });

  it('does not read username-key legacy ledger entries for ID-key history contexts', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis);
    await seedLedger(
      redis,
      buildEntry({
        userKey: 'name:target-user',
        username: 'TargetUser',
      })
    );

    const response = await api.request('/history?contextToken=token-1');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      activeTotal: 0,
      entries: [],
    });
    expect(redis.values.has('user:id:t2_user:active_total')).toBe(false);
  });

  it('filters history entries and totals to the current subreddit', async () => {
    const { api, redis } = await loadApi(['posts']);
    const readEntries = vi.spyOn(redis, 'mGet');
    await seedViewContext(redis);
    await seedActiveTotal(redis, 99);
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'entry-current',
        originalPoints: 3,
      })
    );
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'entry-other',
        subredditName: 'othersub',
        targetId: 't3_other',
        targetPermalink: '/r/othersub/comments/other',
        originalPoints: 99,
      })
    );

    const response = await api.request('/history?contextToken=token-1');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.activeTotal).toBe(3);
    expect(body.entries).toEqual([
      expect.objectContaining({ entryId: 'entry-current' }),
    ]);
    expect(
      JSON.parse(redis.values.get('user:id:t2_user:active_total') ?? 'null')
    ).toMatchObject({ total: 3 });
    expect(readEntries).toHaveBeenCalledTimes(1);
    expect(readEntries.mock.calls[0]?.[0]).toHaveLength(2);
    expect(
      redis.zRangeCalls.filter(
        ({ key, options }) => key === 'user:id:t2_user:ledger' && options.reverse
      )
    ).toHaveLength(1);
  });

  it('returns first-page History rows and total from the same ledger retry', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis);
    const createdAtMs = Date.now() - 10;
    await seedLedger(
      redis,
      buildEntry({ entryId: 'first', originalPoints: 1, createdAtMs })
    );
    const readEntries = redis.mGet.bind(redis);
    const read = vi.spyOn(redis, 'mGet').mockImplementationOnce(async (keys) => {
      const values = await readEntries(keys);
      await seedLedger(
        redis,
        buildEntry({
          entryId: 'next',
          originalPoints: 2,
          createdAtMs: createdAtMs + 1,
        })
      );
      await redis.set('user:id:t2_user:ledger_version', 'updated');
      return values;
    });

    const response = await api.request('/history?contextToken=token-1');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      activeTotal: 3,
      entries: [{ entryId: 'next' }, { entryId: 'first' }],
      nextOffset: null,
    });
    expect(read.mock.calls).toEqual([
      [['ledger_entry:first']],
      [['ledger_entry:next', 'ledger_entry:first']],
    ]);
  });

  it('shows readable History entries and marks the total unavailable when an entry cannot be read', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis);
    const createdAtMs = Date.now();
    await seedLedger(redis, buildEntry({ entryId: 'readable', createdAtMs }));
    await seedLedger(redis, buildEntry({ entryId: 'unreadable', createdAtMs: createdAtMs + 1 }));
    await redis.set('ledger_entry:unreadable', '{invalid');
    await seedActiveTotal(redis, 9);

    const response = await api.request('/history?contextToken=token-1');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      incomplete: true,
      activeTotal: null,
      entries: [{ entryId: 'readable' }],
    });
    expect(redis.values.get('user:id:t2_user:active_total')).toBeUndefined();
  });

  it.each(['author', 'target'])('continues %s History after the anchor is removed and a new strike arrives', async (scope) => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis, scope === 'target' ? { userKey: undefined } : {});
    const createdAtMs = Date.now();
    for (let index = 1; index <= 27; index += 1) {
      await seedLedger(redis, buildEntry({
        entryId: `entry-${String(index).padStart(2, '0')}`,
        createdAtMs,
      }));
    }
    const first = await api.request('/history?contextToken=token-1');
    const firstPage = await first.json() as { nextCursor?: string };
    expect(firstPage.nextCursor).toBeTypeOf('string');

    await redis.del('ledger_entry:entry-03');
    await redis.zRem('user:id:t2_user:ledger', ['entry-03']);
    await redis.zRem('target:t3_target:entries', ['entry-03']);
    await seedLedger(redis, buildEntry({ entryId: 'entry-new', createdAtMs: createdAtMs + 1 }));

    const params = new URLSearchParams({ contextToken: 'token-1', cursor: firstPage.nextCursor! });
    const second = await api.request(`/history?${params}`);
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toMatchObject({
      entries: [{ entryId: 'entry-02' }, { entryId: 'entry-01' }],
      nextOffset: null,
    });
  });

  it('reads history by username for moderator dashboard lookup', async () => {
    const { api, reddit, redis } = await loadApi(['all']);
    const entry = buildEntry({
      userId: 't2_someuser',
      userKey: 'id:t2_someuser',
      username: 'SomeUser',
    });
    await seedLedger(redis, entry);

    const response = await api.request('/history?username=u%2FSomeUser');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      context: {
        userKey: 'id:t2_someuser',
        authorName: 'SomeUser',
      },
      activeTotal: 3,
      entries: [{ entryId: 'entry-1' }],
    });
    expect(reddit.getUserByUsername).toHaveBeenCalledWith('SomeUser');
  });

  it('reads target-only history from a server-side view context token', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis, {
      userKey: undefined,
      authorId: undefined,
      authorName: undefined,
    });
    await seedLedger(redis);

    const response = await api.request('/history?contextToken=token-1');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      context: {
        targetId: 't3_target',
        targetKind: 'post',
      },
      activeTotal: null,
      entries: [{ entryId: 'entry-1', activePoints: 3 }],
    });
  });

  it.each(['author', 'target'])(
    'paginates %s History past 525 entries',
    async (scope) => {
      const { api, redis } = await loadApi(['posts']);
      await seedViewContext(
        redis,
        scope === 'author'
          ? {}
          : { userKey: undefined, authorId: undefined, authorName: undefined }
      );
      const baseMs = Date.now() - 60_000;
      for (let index = 0; index < 526; index += 1) {
        await seedLedger(
          redis,
          buildEntry({
            entryId: 'entry-' + index,
            createdAtMs: baseMs + index,
            originalPoints: index === 0 ? 1 : 0,
          })
        );
      }

      const response = await api.request(
        '/history?contextToken=token-1&offset=500'
      );
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.entries).toHaveLength(25);
      expect(body.nextOffset).toBe(525);
      if (scope === 'author') {
        expect(redis.zRangeCalls).toContainEqual(
          expect.objectContaining({
            key: 'user:id:t2_user:ledger',
            start: 500,
            stop: 525,
          })
        );
      }

      const lastPage = await api.request(
        '/history?contextToken=token-1&offset=525'
      );
      expect(lastPage.status).toBe(200);
      await expect(lastPage.json()).resolves.toMatchObject({
        activeTotal: scope === 'author' ? 1 : null,
        entries: [{ entryId: 'entry-0', activePoints: 1 }],
        nextOffset: null,
      });
    }
  );

  it('keeps target History pagination when index rows have missing or foreign entries', async () => {
    const { api, redis } = await loadApi(['posts']);
    await seedViewContext(redis, {
      userKey: undefined,
      authorId: undefined,
      authorName: undefined,
    });
    const baseMs = Date.now() - 60_000;
    for (let index = 0; index < 28; index += 1) {
      await seedLedger(
        redis,
        buildEntry({ entryId: `entry-${index}`, createdAtMs: baseMs + index })
      );
    }
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'foreign-entry',
        createdAtMs: baseMs + 28,
        subredditName: 'othersub',
      })
    );
    await redis.zAdd('target:t3_target:scrubbed_entries', {
      member: 'missing-entry',
      score: baseMs + 29,
    });

    const firstPage = await api.request('/history?contextToken=token-1');
    expect(firstPage.status).toBe(200);
    const { entries, nextOffset }: {
      entries: Array<Pick<LedgerEntry, 'entryId'>>;
      nextOffset: number | null;
    } = await firstPage.json();
    expect(entries.map(({ entryId }) => entryId)).toEqual(
      Array.from({ length: 25 }, (_, index) => `entry-${27 - index}`)
    );
    expect(nextOffset).toBe(27);

    const lastPage = await api.request(
      `/history?contextToken=token-1&offset=${nextOffset}`
    );
    expect(lastPage.status).toBe(200);
    await expect(lastPage.json()).resolves.toMatchObject({
      entries: [
        { entryId: 'entry-2' },
        { entryId: 'entry-1' },
        { entryId: 'entry-0' },
      ],
      nextOffset: null,
    });
  });

  it('rejects raw history lookups for read-only moderators', async () => {
    const { api, redis, settings } = await loadApi(['posts']);
    await seedLedger(
      redis,
      buildEntry({
        userId: 't2_someuser',
        userKey: 'id:t2_someuser',
        username: 'SomeUser',
      })
    );
    const readRedis = vi.spyOn(redis, 'get');

    const response = await api.request('/history?username=u%2FSomeUser');

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'all_permission_required',
    });
    expect(settings.getAll).not.toHaveBeenCalled();
    expect(readRedis).not.toHaveBeenCalledWith('config');
  });

  it('does not expose the retired full profile API', async () => {
    const { api, reddit, redis } = await loadApi(['all']);
    await seedViewContext(redis);
    await seedLedger(redis);

    const contextResponse = await api.request('/profile?contextToken=token-1');
    const lookupResponse = await api.request('/profile?userKey=id:t2_deleted');

    expect(contextResponse.status).toBe(404);
    expect(lookupResponse.status).toBe(404);
    expect(reddit.getUserById).not.toHaveBeenCalled();
  });

  it('exposes compact settings audit records to settings managers', async () => {
    const { api } = await loadApi(['all']);

    const settingsResponse = await api.request('/settings');
    const settingsBody = await settingsResponse.json();
    const nextConfig = {
      ...settingsBody.config,
      rules: settingsBody.config.rules.map((rule: Record<string, unknown>) =>
        rule.id === 'rule-general'
          ? { ...rule, label: 'Rule 1 - General violation' }
          : rule
      ),
    };
    const saveResponse = await api.request('/settings', {
      method: 'POST',
      body: JSON.stringify({
        revision: settingsBody.config.revision,
        config: nextConfig,
      }),
      headers: { 'Content-Type': 'application/json' },
    });
    expect(saveResponse.status).toBe(200);

    const response = await api.request('/settings/audit');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.records).toEqual([
      expect.objectContaining({
        moderatorUsername: 'mod-a',
        changedFields: ['rules'],
      }),
    ]);
    expect(body.records[0]).not.toHaveProperty('beforeConfig');
  });

  it('allows ordinary moderators to read compact settings audit records', async () => {
    const { api, redis } = await loadApi(['posts']);
    const timestampMs = Date.UTC(2026, 0, 1);
    const auditKey = `settings_audit:${timestampMs}:mod-a`;
    const snapshotKey = `settings_audit_snapshot:${timestampMs}:mod-a`;
    await redis.set(
      auditKey,
      JSON.stringify({
        moderatorUsername: 'mod-a',
        timestampMs,
        changedFields: ['rules'],
        beforeHash: 'before',
        afterHash: 'after',
      })
    );
    await redis.set(
      snapshotKey,
      JSON.stringify({
        auditKey,
        beforeConfig: '{}',
        afterConfig: '{}',
      })
    );
    await redis.zAdd('settings_audit_snapshots', {
      member: snapshotKey,
      score: timestampMs,
    });

    const response = await api.request('/settings/audit');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.records).toEqual([
      expect.objectContaining({
        moderatorUsername: 'mod-a',
        changedFields: ['rules'],
      }),
    ]);
  });

  it('rejects settings saves when the config revision differs from the request revision', async () => {
    const { api } = await loadApi(['all']);

    const settingsResponse = await api.request('/settings');
    const settingsBody = await settingsResponse.json();
    const staleConfig = settingsBody.config as StrikeLedgerConfig;
    const currentRevision = staleConfig.revision;
    const updatedConfig: StrikeLedgerConfig = {
      ...staleConfig,
      rules: staleConfig.rules.map((rule) =>
        rule.id === 'rule-general'
          ? { ...rule, label: 'Rule 1 Playtest' }
          : rule
      ),
    };
    const saveResponse = await api.request('/settings', {
      method: 'POST',
      body: JSON.stringify({
        revision: currentRevision,
        config: updatedConfig,
      }),
      headers: { 'Content-Type': 'application/json' },
    });
    expect(saveResponse.status).toBe(200);

    const staleSaveResponse = await api.request('/settings', {
      method: 'POST',
      body: JSON.stringify({
        revision: currentRevision + 1,
        config: staleConfig,
      }),
      headers: { 'Content-Type': 'application/json' },
    });
    const staleSaveBody = await staleSaveResponse.json();

    expect(staleSaveResponse.status).toBe(400);
    expect(staleSaveBody).toEqual({
      status: 'invalid',
      issues: [
        {
          path: 'revision',
          message: 'Config revision must match request revision.',
        },
      ],
    });

    const latestResponse = await api.request('/settings');
    const latestBody = await latestResponse.json();
    expect(latestBody.config).toMatchObject({
      revision: currentRevision + 1,
      rules: [expect.objectContaining({ label: 'Rule 1 Playtest' })],
    });
  });

  it('uses server cleanup defaults instead of request tuning', async () => {
    const { api, redis } = await loadApi(['all']);
    const nowMs = Date.now();
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'old-inactive',
        targetId: 't3_old',
        createdAtMs: nowMs - 400 * 24 * 60 * 60 * 1000,
      })
    );
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'recent-active',
        targetId: 't3_recent',
        createdAtMs: nowMs - 10 * 24 * 60 * 60 * 1000,
      })
    );

    const response = await api.request('/cleanup-ledger', {
      method: 'POST',
      body: JSON.stringify({
        retentionDays: 1,
        maxEntries: 1,
        maxRuntimeMs: 1,
      }),
      headers: { 'Content-Type': 'application/json' },
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      retentionDays: 365,
      maxEntries: 2000,
      maxRuntimeMs: 10_000,
    });
    expect(body.deleted).toBe(1);
    expect(redis.values.has('ledger_entry:old-inactive')).toBe(false);
    expect(redis.values.has('ledger_entry:recent-active')).toBe(true);
    expect(
      Array.from(redis.sortedSets.get('user:id:t2_user:ledger')?.keys() ?? [])
    ).toEqual(['recent-active']);
    expect(
      Array.from(redis.sortedSets.get('ledger:testsub:entries')?.keys() ?? [])
    ).toEqual(['recent-active']);
  });

  it('normalizes username input when recalculating a user total', async () => {
    const { api, reddit, redis } = await loadApi(['all']);
    const entry = buildEntry({
      userId: 't2_someuser',
      userKey: 'id:t2_someuser',
      username: 'SomeUser',
    });
    await seedLedger(redis, entry);

    const response = await api.request('/recalculate-user-total', {
      method: 'POST',
      body: JSON.stringify({ username: 'u/SomeUser' }),
      headers: { 'Content-Type': 'application/json' },
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      userKey: 'id:t2_someuser',
      activeTotal: 3,
    });
    expect(reddit.getUserByUsername).toHaveBeenCalledWith('SomeUser');
  });

  it('allows direct user-key recalculation for users that still resolve', async () => {
    const { api, reddit, redis } = await loadApi(['all']);
    const entry = buildEntry({
      userId: 't2_someuser',
      userKey: 'id:t2_someuser',
      username: 'SomeUser',
    });
    await seedLedger(redis, entry);

    const response = await api.request('/recalculate-user-total', {
      method: 'POST',
      body: JSON.stringify({ userKey: 'id:t2_someuser' }),
      headers: { 'Content-Type': 'application/json' },
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      userKey: 'id:t2_someuser',
      activeTotal: 3,
    });
    expect(reddit.getUserById).not.toHaveBeenCalled();
  });

  it('filters manual recalculation totals to the current subreddit', async () => {
    const { api, redis } = await loadApi(['all']);
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'entry-current',
        userId: 't2_someuser',
        userKey: 'id:t2_someuser',
        username: 'SomeUser',
        originalPoints: 3,
      })
    );
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'entry-other',
        subredditName: 'othersub',
        targetId: 't3_other',
        targetPermalink: '/r/othersub/comments/other',
        userId: 't2_someuser',
        userKey: 'id:t2_someuser',
        username: 'SomeUser',
        originalPoints: 99,
      })
    );

    const response = await api.request('/recalculate-user-total', {
      method: 'POST',
      body: JSON.stringify({ username: 'u/SomeUser' }),
      headers: { 'Content-Type': 'application/json' },
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      userKey: 'id:t2_someuser',
      activeTotal: 3,
    });
    expect(
      JSON.parse(redis.values.get('user:id:t2_someuser:active_total') ?? 'null')
    ).toMatchObject({ total: 3 });
  });

  it('rejects direct user-key recalculation unless the key is a Reddit user ID', async () => {
    const { api, redis } = await loadApi(['all']);

    const response = await api.request('/recalculate-user-total', {
      method: 'POST',
      body: JSON.stringify({ userKey: 'id:t3_post' }),
      headers: { 'Content-Type': 'application/json' },
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'missing_user' });
    expect(redis.values.has('user:id:t3_post:active_total')).toBe(false);
  });

  it('looks up and recalculates a retained ledger by ID when the Reddit profile is unavailable', async () => {
    const { api, reddit, redis } = await loadApi(['all']);
    reddit.getUserById.mockResolvedValue(undefined);
    await seedLedger(redis, buildEntry({
      entryId: 'current',
      userId: 't2_retained',
      userKey: 'id:t2_retained',
      username: 'RetainedUser',
    }));
    await seedLedger(redis, buildEntry({
      entryId: 'other-subreddit',
      userId: 't2_retained',
      userKey: 'id:t2_retained',
      subredditName: 'othersub',
      username: 'OtherName',
      createdAtMs: Date.now() + 1,
    }));

    const response = await api.request('/history?userKey=id:t2_retained');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      context: { userKey: 'id:t2_retained', authorName: 'RetainedUser' },
      activeTotal: 3,
      entries: [{ entryId: 'current' }],
    });

    const recalculated = await api.request('/recalculate-user-total', {
      method: 'POST',
      body: JSON.stringify({ userKey: 'id:t2_retained' }),
      headers: { 'Content-Type': 'application/json' },
    });
    expect(recalculated.status).toBe(200);
    await expect(recalculated.json()).resolves.toEqual({
      userKey: 'id:t2_retained',
      activeTotal: 3,
    });
  });

  it('does not recreate cached totals for deleted direct user IDs', async () => {
    const { api, reddit, redis } = await loadApi(['all']);
    reddit.getUserById.mockResolvedValueOnce(undefined);

    const response = await api.request('/recalculate-user-total', {
      method: 'POST',
      body: JSON.stringify({ userKey: 'id:t2_deleted' }),
      headers: { 'Content-Type': 'application/json' },
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'missing_user' });
    expect(reddit.getUserById).toHaveBeenCalledWith('t2_deleted');
    expect(redis.values.has('user:id:t2_deleted:active_total')).toBe(false);
  });

  it('rejects deleted direct user IDs for history lookups without recreating caches', async () => {
    const { api, reddit, redis, settings } = await loadApi(['all']);
    reddit.getUserById.mockResolvedValueOnce(undefined);
    const readRedis = vi.spyOn(redis, 'get');

    const response = await api.request('/history?userKey=id:t2_deleted');

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: 'invalid_context',
    });
    expect(reddit.getUserById).toHaveBeenCalledWith('t2_deleted');
    expect(redis.values.has('user:id:t2_deleted:active_total')).toBe(false);
    expect(settings.getAll).not.toHaveBeenCalled();
    expect(readRedis).not.toHaveBeenCalledWith('config');
  });

  it('does not expose a client-initiated side-effect retry API', async () => {
    const addComment = vi.fn(async () => ({
      id: 't1_warning_2',
      distinguish: vi.fn(async () => undefined),
      lock: vi.fn(async () => undefined),
    }));
    const remove = vi.fn(async () => undefined);
    const targetPost = {
      id: 't3_target',
      subredditName: 'testsub',
      authorId: 't2_user',
      authorName: 'target-user',
      permalink: '/r/testsub/comments/target',
      locked: false,
      removed: false,
      nsfw: false,
      addComment,
      remove,
      markAsNsfw: vi.fn(async () => undefined),
    };
    const { api, redis } = await loadApi(['posts'], { targetPost });
    await seedLedger(
      redis,
      buildEntry({
        status: 'partial',
        publicCommentId: 't1_warning',
        sideEffects: {
          ...EMPTY_SIDE_EFFECTS,
          publicComment: 'succeeded',
          remove: 'failed',
          modNote: 'skipped',
          userNotice: 'skipped',
        },
      })
    );

    const response = await api.request('/retry-side-effects', {
      method: 'POST',
      body: JSON.stringify({ entryId: 'entry-1' }),
      headers: { 'Content-Type': 'application/json' },
    });
    expect(response.status).toBe(404);
    expect(addComment).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('shows a pending enforcement in History and rejects reversal during it', async () => {
    const { api, reddit, redis } = await loadApi(['posts']);
    await seedViewContext(redis);
    await seedLedger(redis, buildEntry({ status: 'pending' }));

    const history = await api.request('/history?contextToken=token-1');
    await expect(history.json()).resolves.toMatchObject({
      entries: [{ entryId: 'entry-1', enforcementInProgress: true }],
    });

    const response = await api.request('/reverse', {
      method: 'POST',
      body: JSON.stringify({
        entryId: 'entry-1',
        reversalReason: 'Issued in error',
      }),
      headers: { 'Content-Type': 'application/json' },
    });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'enforcement_in_progress',
    });
    expect(reddit.addModNote).not.toHaveBeenCalled();
    expect(reddit.modMail.createConversation).not.toHaveBeenCalled();
  });

  it('requires posts or all permission for reversal', async () => {
    const { api, redis } = await loadApi(['wiki']);
    await seedLedger(redis);

    const response = await api.request('/reverse', {
      method: 'POST',
      body: JSON.stringify({
        entryId: 'entry-1',
        reversalReason: 'issued in error',
      }),
      headers: { 'Content-Type': 'application/json' },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'posts_permission_required',
    });
  });

  it.each([
    {
      condition: 'the entry is missing',
      subredditName: null,
      reversalReason: 'issued in error',
      status: 404,
      error: 'not_found',
    },
    {
      condition: 'the entry belongs to another subreddit',
      subredditName: 'othersub',
      reversalReason: 'issued in error',
      status: 404,
      error: 'not_found',
    },
    {
      condition: 'a first reversal has no reason',
      subredditName: 'testsub',
      reversalReason: undefined,
      status: 400,
      error: 'missing_required_fields',
    },
  ])(
    'rejects the reversal before reading config when $condition',
    async ({ subredditName, reversalReason, status, error }) => {
      const { api, redis, settings } = await loadApi(['posts']);
      if (subredditName) {
        await seedLedger(redis, buildEntry({ subredditName }));
      }
      const read = vi.spyOn(redis, 'get');
      settings.getAll.mockRejectedValue(new Error('Settings unavailable.'));

      const response = await api.request('/reverse', {
        method: 'POST',
        body: JSON.stringify({ entryId: 'entry-1', reversalReason }),
      });

      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ error });
      expect(read).not.toHaveBeenCalledWith('config');
      expect(settings.getAll).not.toHaveBeenCalled();
    }
  );

  it('uses the stored reversal scope and honors per-request native mod-note opt-out', async () => {
    const { api, reddit, redis } = await loadApi(['posts']);
    await seedViewContext(redis, {
      userKey: 'id:t2_unrelated',
      authorId: 't2_unrelated',
    });
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'entry-id',
        userKey: 'id:t2_user',
        username: 'target-user',
        targetId: 't3_current',
        originalPoints: 2,
      })
    );
    await seedLedger(
      redis,
      buildEntry({
        entryId: 'entry-legacy',
        userKey: 'id:t2_user',
        username: 'target-user',
        targetId: 't3_legacy',
        originalPoints: 3,
      })
    );

    const read = vi.spyOn(redis, 'get');
    const response = await api.request('/reverse', {
      method: 'POST',
      body: JSON.stringify({
        entryId: 'entry-legacy',
        reversalReason: 'issued in error',
        contextToken: 'token-1',
        addNativeModNote: false,
      }),
      headers: { 'Content-Type': 'application/json' },
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: 'reversed',
      activeTotal: 2,
    });
    expect(
      JSON.parse(redis.values.get('user:id:t2_user:active_total') ?? 'null')
    ).toMatchObject({ total: 2 });
    expect(read).not.toHaveBeenCalledWith('view_context:token-1');
    expect(reddit.addModNote).not.toHaveBeenCalled();
    expect(body.sideEffects.reversalModNote).toBe('skipped');
  });

  it('finishes unstarted reversal delivery once with the original moderator choices', async () => {
    const { api, redis, reddit } = await loadApi(['all']);
    await seedLedger(
      redis,
      buildEntry({
        status: 'reversed',
        reversedAtMs: Date.now() - 120_000,
        reversedBy: 'original-mod',
        reversalReason: 'original reason',
        reversalSideEffectsStartedAtMs: null,
        sideEffects: { ...EMPTY_SIDE_EFFECTS, reversalUserNotice: 'pending' },
      })
    );
    await seedViewContext(redis, {});
    const history = await api.request('/history?contextToken=token-1');
    await expect(history.json()).resolves.toMatchObject({
      entries: [{ canFinishReversalDelivery: true }],
    });

    const finish = () =>
      api.request('/reverse', {
        method: 'POST',
        body: JSON.stringify({ entryId: 'entry-1', addNativeModNote: true }),
      });
    await expect((await finish()).json()).resolves.toMatchObject({
      entry: {
        reversalReason: 'original reason',
        reversedBy: 'original-mod',
        reversalSideEffectsStartedBy: 'mod-a',
        canFinishReversalDelivery: false,
        sideEffects: {
          reversalModNote: 'skipped',
          reversalUserNotice: 'succeeded',
        },
      },
    });
    await expect((await finish()).json()).resolves.toMatchObject({
      status: 'already_reversed',
      entry: { sideEffects: { reversalUserNotice: 'succeeded' } },
    });
    expect(reddit.addModNote).not.toHaveBeenCalled();
    expect(reddit.modMail.createConversation).toHaveBeenCalledTimes(1);
  });

  it('reports an uncertain reversal save without attempting Reddit delivery', async () => {
    const { api, redis, reddit } = await loadApi(['posts']);
    await seedLedger(redis);
    vi.spyOn(redis, 'watch').mockRejectedValueOnce(new Error('Redis unavailable.'));
    const response = await api.request('/reverse', {
      method: 'POST',
      body: JSON.stringify({ entryId: 'entry-1', reversalReason: 'Issued in error' }),
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'reversal_write_unconfirmed' });
    expect(reddit.modMail.createConversation).not.toHaveBeenCalled();
  });

  it.each([undefined, Date.now() - 120_000])(
    'reports uncertain outcomes for abandoned reversal effects with start time %s',
    async (startedAtMs) => {
      const { api, redis, reddit } = await loadApi(['all']);
      await seedLedger(
        redis,
        buildEntry({
          status: 'reversed',
          reversedAtMs: Date.now() - 120_000,
          ...(startedAtMs === undefined
            ? {}
            : { reversalSideEffectsStartedAtMs: startedAtMs }),
          sideEffects: {
            ...EMPTY_SIDE_EFFECTS,
            reversalModNote: 'succeeded',
            reversalUserNotice: 'pending',
          },
        })
      );
      const response = await api.request('/reverse', {
        method: 'POST',
        body: JSON.stringify({ entryId: 'entry-1', reversalReason: 'retry' }),
      });
      await expect(response.json()).resolves.toMatchObject({
        status: 'already_reversed',
        entry: {
          sideEffects: {
            reversalModNote: 'succeeded',
            reversalUserNotice: 'unconfirmed',
          },
        },
      });
      expect(reddit.modMail.createConversation).not.toHaveBeenCalled();
    }
  );

  it('reports a saved reversal if only the final side-effect write fails', async () => {
    const { api, redis, reddit } = await loadApi(['posts']);
    await seedLedger(redis);
    const set = redis.set.bind(redis);
    let noticeWrites = 0;
    vi.spyOn(redis, 'set').mockImplementation(async (key, value, options) => {
      if (
        key === 'ledger_entry:entry-1' &&
        (JSON.parse(value) as LedgerEntry).reversalUserNoticeId
      ) {
        noticeWrites += 1;
        if (noticeWrites === 2) {
          throw new Error('Final ledger status is unavailable.');
        }
      }
      return set(key, value, options);
    });
    const request = {
      method: 'POST',
      body: JSON.stringify({
        entryId: 'entry-1',
        reversalReason: 'issued in error',
      }),
      headers: { 'Content-Type': 'application/json' },
    };

    const response = await api.request('/reverse', request);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: 'reversed',
      activeTotal: 0,
      deliveryStatusUnconfirmed: true,
    });

    const retry = await api.request('/reverse', request);
    await expect(retry.json()).resolves.toMatchObject({
      status: 'already_reversed',
      activeTotal: 0,
      entry: {
        reversalReason: 'issued in error',
        sideEffects: { reversalUserNotice: 'succeeded' },
      },
    });
    expect(reddit.addModNote).toHaveBeenCalledTimes(1);
    expect(reddit.modMail.createConversation).toHaveBeenCalledTimes(1);
  });

  it('preserves a committed reversal and leaves delivery available when scoring fails', async () => {
    const { api, redis, reddit } = await loadApi(['posts']);
    await seedLedger(redis);
    vi.spyOn(redis, 'mGet').mockRejectedValueOnce(
      new Error('Active total is unavailable.')
    );

    const response = await api.request('/reverse', {
      method: 'POST',
      body: JSON.stringify({
        entryId: 'entry-1',
        reversalReason: 'issued in error',
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: 'reversed',
      activeTotal: null,
      deliveryStatusUnconfirmed: true,
    });
    expect(
      JSON.parse(redis.values.get('ledger_entry:entry-1') ?? '{}')
    ).toMatchObject({
      status: 'reversed',
      reversalReason: 'issued in error',
      reversalSideEffectsStartedAtMs: null,
    });
    expect(reddit.addModNote).not.toHaveBeenCalled();
    expect(reddit.modMail.createConversation).not.toHaveBeenCalled();

    const finish = await api.request('/reverse', {
      method: 'POST',
      body: JSON.stringify({ entryId: 'entry-1' }),
    });
    expect(finish.status).toBe(200);
    await expect(finish.json()).resolves.toMatchObject({
      status: 'reversed',
      activeTotal: 0,
      entry: { reversalReason: 'issued in error' },
    });
    expect(reddit.addModNote).toHaveBeenCalledTimes(1);
    expect(reddit.modMail.createConversation).toHaveBeenCalledTimes(1);
  });

  it('reports a saved reversal if the delivery claim fails', async () => {
    const { api, redis, reddit } = await loadApi(['posts']);
    await seedLedger(redis);
    const watch = vi.spyOn(redis, 'watch');
    const set = redis.set.bind(redis);
    vi.spyOn(redis, 'set').mockImplementation(async (key, value, options) => {
      const result = await set(key, value, options);
      if (key === 'user:id:t2_user:active_total') {
        watch.mockRejectedValueOnce(new Error('Delivery claim unavailable.'));
      }
      return result;
    });

    const response = await api.request('/reverse', {
      method: 'POST',
      body: JSON.stringify({
        entryId: 'entry-1',
        reversalReason: 'issued in error',
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: 'reversed',
      activeTotal: 0,
      deliveryStatusUnconfirmed: true,
    });
    expect(
      JSON.parse(redis.values.get('ledger_entry:entry-1') ?? '{}')
    ).toMatchObject({
      status: 'reversed',
      reversalReason: 'issued in error',
      reversalSideEffectsStartedAtMs: null,
    });
    expect(reddit.addModNote).not.toHaveBeenCalled();
    expect(reddit.modMail.createConversation).not.toHaveBeenCalled();
  });

  it('omits the reversed row if cleanup wins before the delivery claim', async () => {
    const { api, redis, reddit } = await loadApi(['posts']);
    await seedLedger(redis);
    const set = redis.set.bind(redis);
    vi.spyOn(redis, 'set').mockImplementation(async (key, value, options) => {
      const result = await set(key, value, options);
      if (key === 'user:id:t2_user:active_total') {
        await redis.del('ledger_entry:entry-1');
      }
      return result;
    });

    const response = await api.request('/reverse', {
      method: 'POST',
      body: JSON.stringify({
        entryId: 'entry-1',
        reversalReason: 'issued in error',
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: 'reversed',
      activeTotal: 0,
      deliveryStatusUnconfirmed: true,
    });
    expect(redis.values.has('ledger_entry:entry-1')).toBe(false);
    expect(reddit.addModNote).not.toHaveBeenCalled();
    expect(reddit.modMail.createConversation).not.toHaveBeenCalled();
  });

  it('omits the reversed row if cleanup wins before the final status write', async () => {
    const { api, redis, reddit } = await loadApi(['posts']);
    await seedLedger(redis);
    const set = redis.set.bind(redis);
    vi.spyOn(redis, 'set').mockImplementation(async (key, value, options) => {
      const result = await set(key, value, options);
      if (
        key === 'ledger_entry:entry-1' &&
        (JSON.parse(value) as LedgerEntry).reversalUserNoticeId
      ) {
        await redis.del(key);
      }
      return result;
    });

    const response = await api.request('/reverse', {
      method: 'POST',
      body: JSON.stringify({
        entryId: 'entry-1',
        reversalReason: 'issued in error',
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: 'reversed',
      activeTotal: 0,
      deliveryStatusUnconfirmed: true,
    });
    expect(redis.values.has('ledger_entry:entry-1')).toBe(false);
    expect(reddit.modMail.createConversation).toHaveBeenCalledTimes(1);
  });

  it('checkpoints reversal effects and returns the merged ledger entry', async () => {
    const { api, redis, reddit } = await loadApi(['posts']);
    await seedLedger(redis);
    const targetDeletedAtMs = Date.now();
    reddit.modMail.createConversation.mockImplementationOnce(async () => {
      const key = 'ledger_entry:entry-1';
      const current = JSON.parse(redis.values.get(key) ?? '{}') as LedgerEntry;
      await redis.set(
        key,
        JSON.stringify({ ...current, targetPermalink: '', targetDeletedAtMs })
      );
      return { conversation: { id: 'conversation-1' } };
    });

    const response = await api.request('/reverse', {
      method: 'POST',
      body: JSON.stringify({
        entryId: 'entry-1',
        reversalReason: 'issued in error',
      }),
      headers: { 'Content-Type': 'application/json' },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      entry: { targetPermalink: '', targetDeletedAtMs },
    });
    const ledgerWrites = redis.setCalls
      .filter((call) => call.key === 'ledger_entry:entry-1')
      .map((call) => JSON.parse(call.value) as LedgerEntry);

    expect(ledgerWrites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reversalModNoteId: 'mod-note-1',
          sideEffects: expect.objectContaining({
            reversalModNote: 'succeeded',
          }),
        }),
        expect.objectContaining({
          reversalUserNoticeId: 'conversation-1',
          sideEffects: expect.objectContaining({
            reversalUserNotice: 'succeeded',
          }),
        }),
      ])
    );
    expect(ledgerWrites.at(-1)).toMatchObject({
      status: 'reversed',
      reversalModNoteId: 'mod-note-1',
      reversalUserNoticeId: 'conversation-1',
    });
  });
});
