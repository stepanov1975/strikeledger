import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  EMPTY_SIDE_EFFECTS,
  SCHEMA_VERSION,
  type LedgerEntry,
} from '../core/domain';

type RedisZMember = {
  member: string;
  score: number;
};

class SchedulerRedisMock {
  readonly values = new Map<string, string>();
  readonly sortedSets = new Map<string, Map<string, number>>();

  async get(key: string): Promise<string | undefined> {
    return this.values.get(key);
  }

  async mGet(keys: string[]): Promise<(string | null)[]> {
    return Promise.all(keys.map(async (key) => (await this.get(key)) ?? null));
  }

  async set(
    key: string,
    value: string,
    _options: { expiration?: Date } = {}
  ): Promise<string> {
    this.values.set(key, value);
    return 'OK';
  }

  async del(...keys: string[]): Promise<void> {
    for (const key of keys) {
      this.values.delete(key);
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

  async zScore(key: string, member: string): Promise<number | undefined> {
    return this.sortedSets.get(key)?.get(member);
  }

  async zRem(key: string, members: string[]): Promise<number> {
    const set = this.sortedSets.get(key);
    if (!set) {
      return 0;
    }

    let removed = 0;
    for (const member of members) {
      if (set.delete(member)) {
        removed += 1;
      }
    }

    return removed;
  }

  async zRange(
    key: string,
    start: number,
    stop: number,
    options: { reverse?: boolean; by?: 'rank' | 'score' } = {}
  ): Promise<RedisZMember[]> {
    const set = this.sortedSets.get(key);
    if (!set) {
      return [];
    }

    const sortedMembers = Array.from(set.entries())
      .sort(([leftMember, leftScore], [rightMember, rightScore]) => {
        if (leftScore !== rightScore) {
          return leftScore - rightScore;
        }

        return leftMember.localeCompare(rightMember);
      })
      .map(([member, score]) => ({ member, score }));
    const members =
      options.by === 'score'
        ? sortedMembers.filter(({ score }) => score >= start && score <= stop)
        : sortedMembers;

    if (options.reverse) {
      members.reverse();
    }

    if (options.by === 'score') {
      return members;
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
      set: vi.fn(async (key: string, value: string) => {
        commandCount += 1;
        return this.set(key, value);
      }),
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

const buildEntry = (
  createdAtMs: number,
  overrides: Partial<LedgerEntry> = {}
): LedgerEntry => ({
  schemaVersion: SCHEMA_VERSION,
  entryId: 'old-inactive',
  subredditName: 'testsub',
  userId: 't2_user',
  username: 'target-user',
  userKey: 'id:t2_user',
  targetId: 't3_target',
  targetKind: 'post',
  targetPermalink: '/r/testsub/comments/target',
  action: 'warn',
  ruleId: 'rule-general',
  ruleLabel: 'Community rule violation',
  publicCommentOverrideUsed: false,
  originalPoints: 1,
  moderatorUsername: 'mod-a',
  createdAtMs,
  status: 'succeeded',
  duplicateKey: 'duplicate',
  moderatorRetryKey: 'retry',
  idempotencyInputs: {},
  formNonce: 'nonce-1',
  sideEffects: { ...EMPTY_SIDE_EFFECTS },
  ...overrides,
});

const loadScheduler = async (subredditName?: string) => {
  vi.resetModules();
  const redis = new SchedulerRedisMock();
  const reddit = {
    getCurrentSubreddit: vi.fn(async () => ({ name: 'testsub' })),
    getUserById: vi.fn(
      async (): Promise<{ id: string } | undefined> => ({ id: 't2_user' })
    ),
    modMail: { getConversation: vi.fn() },
  };
  const settings = { getAll: vi.fn(async () => ({})) };

  vi.doMock('@devvit/web/server', () => ({
    context: { subredditName },
    reddit,
    redis,
    settings,
  }));
  const { schedulerRoutes } = await import('./scheduler');
  return { reddit, redis, schedulerRoutes, settings };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('scheduler routes', () => {
  it('checks decay again when the Redis adapter retries a cleanup transaction', async () => {
    const nowMs = Date.UTC(2026, 10, 21);
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const { redis, schedulerRoutes, settings } = await loadScheduler('testsub');
    const entry = buildEntry(nowMs - 365 * 24 * 60 * 60 * 1000, { originalPoints: 12 });
    const entryKey = `ledger_entry:${entry.entryId}`;
    await redis.set(entryKey, JSON.stringify(entry));
    await redis.zAdd('ledger:testsub:entries', {
      member: entry.entryId,
      score: entry.createdAtMs,
    });
    const watch = redis.watch.bind(redis);
    const conflict = await watch();
    conflict.del.mockResolvedValue(undefined);
    conflict.set.mockResolvedValue('OK');
    conflict.zRem.mockResolvedValue(0);
    conflict.exec.mockImplementationOnce(async () => {
      settings.getAll.mockResolvedValue({ decayIntervalDays: 36 });
      await redis.set(entryKey, JSON.stringify({ ...entry, status: 'partial' }));
      return [];
    });
    vi.spyOn(redis, 'watch').mockResolvedValueOnce(conflict);

    const response = await schedulerRoutes.request('/ledger-cleanup', {
      method: 'POST',
      body: JSON.stringify({ name: 'ledgerCleanup' }),
    });

    expect(response.status).toBe(200);
    expect(conflict.exec).toHaveBeenCalledOnce();
    await expect(redis.get(entryKey)).resolves.toContain('"status":"partial"');
  });

  it.each([undefined, 'testsub'])('runs scheduled cleanup with request subreddit %s', async (subredditName) => {
    const nowMs = Date.UTC(2026, 0, 1);
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const oldMs = nowMs - 400 * 24 * 60 * 60 * 1000;
    const { reddit, redis, schedulerRoutes } = await loadScheduler(subredditName);
    const entry = buildEntry(oldMs);

    await redis.set(`ledger_entry:${entry.entryId}`, JSON.stringify(entry));
    await redis.zAdd('user:id:t2_user:ledger', {
      member: entry.entryId,
      score: entry.createdAtMs,
    });
    await redis.zAdd('target:t3_target:entries', {
      member: entry.entryId,
      score: entry.createdAtMs,
    });
    await redis.zAdd('post:t3_target:entries', {
      member: entry.entryId,
      score: entry.createdAtMs,
    });
    await redis.zAdd('ledger:testsub:entries', {
      member: entry.entryId,
      score: entry.createdAtMs,
    });

    const response = await schedulerRoutes.request('/ledger-cleanup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'ledgerCleanup',
        data: { retentionDays: 999999, maxEntries: 1 },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({});
    expect(reddit.getCurrentSubreddit).toHaveBeenCalledTimes(subredditName ? 0 : 1);
    expect(redis.values.has('ledger_entry:old-inactive')).toBe(true);
  });

  it('rejects scheduler requests for the wrong task name', async () => {
    const { reddit, redis, schedulerRoutes } = await loadScheduler();
    await redis.set('ledger_entry:old-inactive', JSON.stringify(buildEntry(0)));

    const response = await schedulerRoutes.request('/ledger-cleanup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'otherTask' }),
    });

    expect(response.status).toBe(400);
    expect(reddit.getCurrentSubreddit).not.toHaveBeenCalled();
    expect(redis.values.has('ledger_entry:old-inactive')).toBe(true);
  });

  it.each([
    { title: 'keeps a missing profile with no warning notice', participant: undefined, deleted: false },
    { title: 'keeps a suspended account', participant: { id: 't2_user', isDeleted: false }, deleted: false },
    { title: 'ignores a deleted participant from a different account', participant: { id: 't2_other', isDeleted: true }, deleted: false },
    { title: 'checks the notice after a 404 profile lookup', participant: { id: 't2_user', isDeleted: true }, deleted: true, missingProfileError: true },
    { title: 'resumes a confirmed purge after the notice entry is removed', participant: { id: Number.parseInt('user', 36), isDeleted: true }, deleted: true, batched: true },
  ])('$title', async ({ participant, deleted, batched, missingProfileError }) => {
    const nowMs = Date.UTC(2026, 0, 1);
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const oldMs = nowMs - 2 * 24 * 60 * 60 * 1000;
    const { reddit, redis, schedulerRoutes } = await loadScheduler();
    const entry = buildEntry(oldMs);
    if (participant) {
      entry.userNoticeId = 'notice';
      reddit.modMail.getConversation.mockResolvedValueOnce({ conversation: { participant } });
    }
    if (missingProfileError) {
      reddit.getUserById.mockRejectedValueOnce(new Error('404 Not Found'));
    } else {
      reddit.getUserById.mockResolvedValueOnce(undefined);
    }

    await redis.set(`ledger_entry:${entry.entryId}`, JSON.stringify(entry));
    await redis.zAdd('user:id:t2_user:ledger', {
      member: entry.entryId,
      score: entry.createdAtMs,
    });
    await redis.zAdd('target:t3_target:entries', {
      member: entry.entryId,
      score: entry.createdAtMs,
    });
    await redis.zAdd('post:t3_target:entries', {
      member: entry.entryId,
      score: entry.createdAtMs,
    });
    await redis.zAdd('ledger:testsub:entries', {
      member: entry.entryId,
      score: entry.createdAtMs,
    });
    await redis.zAdd('users:tracked', {
      member: 't2_user',
      score: entry.createdAtMs,
    });
    if (batched) {
      const laterEntry = {
        ...buildEntry(oldMs + 1),
        entryId: 'later-entry',
        targetId: 't3_later',
      };
      await redis.set('ledger_entry:later-entry', JSON.stringify(laterEntry));
      await redis.zAdd('user:id:t2_user:ledger', {
        member: laterEntry.entryId,
        score: laterEntry.createdAtMs,
      });
    }

    const request = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'accountDeletionCheck',
        data: {
          checkIntervalHours: 24,
          maxUsers: 5,
          maxEntriesPerUser: batched ? 1 : 10,
          maxEntriesPerRun: 10,
        },
      }),
    };
    const response = await schedulerRoutes.request('/account-deletion-check', request);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({});
    expect(reddit.getUserById).toHaveBeenCalledWith('t2_user');
    if (participant) {
      expect(reddit.modMail.getConversation).toHaveBeenCalledWith({
        conversationId: 'notice',
        markRead: false,
      });
    } else {
      expect(reddit.modMail.getConversation).not.toHaveBeenCalled();
    }
    expect(redis.values.has('ledger_entry:old-inactive')).toBe(!deleted);
    expect(await redis.zRange('post:t3_target:entries', 0, -1)).toHaveLength(deleted ? 0 : 1);
    if (batched) {
      expect(redis.values.has('account_deletion_confirmed:t2_user')).toBe(true);
      expect(redis.values.has('ledger_entry:later-entry')).toBe(true);
      const continuation = await schedulerRoutes.request('/account-deletion-check', request);
      expect(continuation.status).toBe(200);
      expect(redis.values.has('ledger_entry:later-entry')).toBe(false);
      expect(reddit.getUserById).toHaveBeenCalledTimes(1);
      expect(reddit.modMail.getConversation).toHaveBeenCalledTimes(1);
    }
    expect(await redis.zRange('users:tracked', 0, -1)).toHaveLength(deleted ? 0 : 1);
    expect(redis.values.has('account_deletion_confirmed:t2_user')).toBe(false);
  });

  it('runs scheduled deleted-target scrub continuations', async () => {
    const nowMs = Date.UTC(2026, 0, 1);
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const oldMs = nowMs - 60_000;
    const deletedAtMs = nowMs - 30_000;
    const { redis, schedulerRoutes } = await loadScheduler();
    const firstEntry = buildEntry(oldMs, {
      entryId: 'entry-1',
      targetId: 't3_post',
      targetKind: 'post',
      targetPostId: 't3_post',
      targetPermalink: '',
      targetDeletedAtMs: deletedAtMs,
    });
    const secondEntry = buildEntry(oldMs + 1, {
      entryId: 'entry-2',
      targetId: 't1_comment',
      targetKind: 'comment',
      targetPostId: 't3_post',
      targetPermalink: '/r/testsub/comments/target/_/comment',
    });

    await redis.set('ledger_entry:entry-1', JSON.stringify(firstEntry));
    await redis.set('ledger_entry:entry-2', JSON.stringify(secondEntry));
    await redis.zAdd('post:t3_post:entries', {
      member: 'entry-2',
      score: secondEntry.createdAtMs,
    });
    await redis.set(
      'target_delete_scrub:post:t3_post',
      JSON.stringify({
        targetId: 't3_post',
        targetKind: 'post',
        subredditName: 'testsub',
        deletedAtMs,
        cursor: 0,
        updatedAtMs: oldMs,
      })
    );
    await redis.zAdd('target_delete_scrub:pending', {
      member: 'target_delete_scrub:post:t3_post',
      score: oldMs,
    });

    const response = await schedulerRoutes.request('/target-delete-scrub', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'targetDeleteScrub',
        data: {
          maxTargets: 1,
          maxEntriesPerTarget: 1,
          maxRuntimeMs: 1000,
        },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({});
    expect(
      JSON.parse(redis.values.get('ledger_entry:entry-2') ?? '{}')
    ).toMatchObject({
      targetPermalink: '',
      targetDeletedAtMs: deletedAtMs,
    });
    expect(redis.values.has('target_delete_scrub:post:t3_post')).toBe(false);
    expect(await redis.zRange('target_delete_scrub:pending', 0, -1)).toEqual(
      []
    );
  });

  it('looks past newer entries and tries both notices when confirming deletion', async () => {
    const nowMs = Date.UTC(2026, 0, 1);
    const hourMs = 60 * 60 * 1000;
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const { reddit, redis, schedulerRoutes } = await loadScheduler();
    reddit.getUserById.mockResolvedValue(undefined);
    reddit.modMail.getConversation
      .mockRejectedValueOnce(new Error('Notice unavailable'))
      .mockResolvedValueOnce({
        conversation: { participant: { id: 't2_user', isDeleted: true } },
      });

    const oldMs = nowMs - 48 * hourMs;
    for (let index = 0; index <= 25; index += 1) {
      const entry = buildEntry(oldMs + index, {
        entryId: `entry-${index}`,
        ...(index === 0
          ? { userNoticeId: 'unavailable', reversalUserNoticeId: 'confirming' }
          : {}),
      });
      await redis.set(`ledger_entry:${entry.entryId}`, JSON.stringify(entry));
      await redis.zAdd('user:id:t2_user:ledger', {
        member: entry.entryId,
        score: entry.createdAtMs,
      });
    }
    await redis.zAdd('users:tracked', { member: 't2_user', score: oldMs });

    const request = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'accountDeletionCheck' }),
    };
    const runCheck = () => schedulerRoutes.request('/account-deletion-check', request);
    expect((await runCheck()).status).toBe(200);
    expect(reddit.modMail.getConversation).not.toHaveBeenCalled();
    expect(redis.values.has('ledger_entry:entry-0')).toBe(true);
    for (let run = 1; run <= 6 && redis.values.has('ledger_entry:entry-0'); run += 1) {
      vi.setSystemTime(nowMs + run * hourMs);
      expect((await runCheck()).status).toBe(200);
    }

    expect(reddit.modMail.getConversation.mock.calls).toEqual([
      [{ conversationId: 'unavailable', markRead: false }],
      [{ conversationId: 'confirming', markRead: false }],
    ]);
    expect(redis.values.has('ledger_entry:entry-0')).toBe(false);
    expect(redis.values.has('account_deletion_notice_offset:t2_user')).toBe(false);
    expect(await redis.zRange('users:tracked', 0, -1)).toEqual([]);
  });

  it('finds a readable deletion notice after an unreadable ledger row', async () => {
    const nowMs = Date.UTC(2026, 0, 1);
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const { reddit, redis, schedulerRoutes } = await loadScheduler();
    reddit.getUserById.mockResolvedValue(undefined);
    reddit.modMail.getConversation.mockResolvedValueOnce({
      conversation: { participant: { id: 't2_user', isDeleted: true } },
    });
    const oldMs = nowMs - 2 * 24 * 60 * 60 * 1_000;
    const notice = buildEntry(oldMs, {
      entryId: 'readable-notice',
      reversalUserNoticeId: 'confirming',
    });
    const unrelated = buildEntry(oldMs + 1, {
      entryId: 'unrelated-notice',
      userKey: 'id:t2_other',
      userNoticeId: 'unrelated',
    });
    for (const [entryId, raw, score] of [
      [notice.entryId, JSON.stringify({ ...notice, userNoticeId: 42 }), oldMs],
      [unrelated.entryId, JSON.stringify(unrelated), oldMs + 1],
      ['unreadable', '{bad', oldMs + 2],
    ] as const) {
      await redis.set(`ledger_entry:${entryId}`, raw);
      await redis.zAdd('user:id:t2_user:ledger', { member: entryId, score });
    }
    await redis.zAdd('users:tracked', { member: 't2_user', score: oldMs });

    const response = await schedulerRoutes.request('/account-deletion-check', {
      method: 'POST',
      body: JSON.stringify({ name: 'accountDeletionCheck' }),
    });

    expect(response.status).toBe(200);
    expect(reddit.modMail.getConversation).toHaveBeenCalledExactlyOnceWith({
      conversationId: 'confirming',
      markRead: false,
    });
    expect(redis.values.has('ledger_entry:readable-notice')).toBe(false);
    expect(redis.values.get('ledger_entry:unreadable')).toBe('{bad');
    expect(redis.values.has('ledger_entry:unrelated-notice')).toBe(true);
    expect(redis.values.has('account_deletion_confirmed:t2_user')).toBe(true);
  });

  it('resumes Modmail confirmation after reaching the deadline inside a page', async () => {
    const nowMs = Date.UTC(2026, 0, 1);
    const hourMs = 60 * 60 * 1000;
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const { reddit, redis, schedulerRoutes } = await loadScheduler();
    const entry = buildEntry(nowMs - 48 * hourMs, {
      userNoticeId: 'slow',
      reversalUserNoticeId: 'confirming',
    });
    await redis.set(`ledger_entry:${entry.entryId}`, JSON.stringify(entry));
    await redis.zAdd('user:id:t2_user:ledger', { member: entry.entryId, score: entry.createdAtMs });
    await redis.zAdd('users:tracked', { member: entry.userId, score: entry.createdAtMs });
    reddit.getUserById.mockResolvedValue(undefined);
    reddit.modMail.getConversation
      .mockImplementationOnce(async () => {
        vi.setSystemTime(nowMs + 1_000);
        return { conversation: { participant: { id: entry.userId, isDeleted: false } } };
      })
      .mockResolvedValueOnce({
        conversation: { participant: { id: entry.userId, isDeleted: true } },
      });
    const runCheck = () => schedulerRoutes.request('/account-deletion-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'accountDeletionCheck', data: { maxRuntimeMs: 1_000 } }),
    });

    expect((await runCheck()).status).toBe(200);
    expect(reddit.modMail.getConversation).toHaveBeenCalledTimes(1);
    expect(redis.values.has(`ledger_entry:${entry.entryId}`)).toBe(true);

    vi.setSystemTime(nowMs + hourMs);
    expect((await runCheck()).status).toBe(200);
    expect(reddit.modMail.getConversation).toHaveBeenNthCalledWith(2, {
      conversationId: 'confirming',
      markRead: false,
    });
    expect(redis.values.has(`ledger_entry:${entry.entryId}`)).toBe(false);
  });

  it('does not save a deletion marker after retention untracks the account', async () => {
    const nowMs = Date.UTC(2026, 0, 1);
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const { reddit, redis, schedulerRoutes } = await loadScheduler();
    const entry = buildEntry(nowMs - 400 * 24 * 60 * 60 * 1000, {
      userNoticeId: 'confirming',
    });
    const indexedEntry = { member: entry.entryId, score: entry.createdAtMs };
    await redis.set(`ledger_entry:${entry.entryId}`, JSON.stringify(entry));
    await redis.zAdd('user:id:t2_user:ledger', indexedEntry);
    await redis.zAdd('ledger:testsub:entries', indexedEntry);
    await redis.zAdd('users:tracked', {
      member: entry.userId,
      score: entry.createdAtMs,
    });
    reddit.getUserById.mockResolvedValue(undefined);
    const requestTask = (endpoint: string, name: string, data = {}) =>
      schedulerRoutes.request(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, data }),
      });
    const runRetention = vi.fn(() =>
      requestTask('/ledger-cleanup', 'ledgerCleanup')
    );
    reddit.modMail.getConversation.mockImplementationOnce(async () => {
      await runRetention();
      vi.setSystemTime(nowMs + 1_000);
      return {
        conversation: { participant: { id: entry.userId, isDeleted: true } },
      };
    });

    const response = await requestTask(
      '/account-deletion-check',
      'accountDeletionCheck',
      { maxRuntimeMs: 1_000 }
    );

    expect(response.status).toBe(200);
    expect(runRetention).toHaveBeenCalledOnce();
    expect(redis.values.has(`ledger_entry:${entry.entryId}`)).toBe(false);
    expect(await redis.zScore('users:tracked', entry.userId)).toBeUndefined();
    expect(redis.values.has(`account_deletion_confirmed:${entry.userId}`)).toBe(
      false
    );
  });

  it('registers scheduled tasks in Devvit config', () => {
    const config = JSON.parse(readFileSync('devvit.json', 'utf8')) as {
      scheduler?: {
        tasks?: Record<
          string,
          {
            endpoint: string;
            cron?: string;
            data?: Record<string, number>;
          }
        >;
      };
    };

    expect(config.scheduler?.tasks?.ledgerCleanup).toEqual({
      endpoint: '/internal/scheduler/ledger-cleanup',
      cron: '17 * * * *',
      data: {
        retentionDays: 365,
        maxEntries: 2000,
        maxRuntimeMs: 10000,
      },
    });
    expect(config.scheduler?.tasks?.accountDeletionCheck).toEqual({
      endpoint: '/internal/scheduler/account-deletion-check',
      cron: '37 * * * *',
      data: {
        checkIntervalHours: 24,
        maxUsers: 50,
        maxEntriesPerUser: 200,
        maxEntriesPerRun: 1000,
        maxRuntimeMs: 10000,
      },
    });
    expect(config.scheduler?.tasks?.targetDeleteScrub).toEqual({
      endpoint: '/internal/scheduler/target-delete-scrub',
      cron: '47 * * * *',
      data: {
        maxTargets: 25,
        maxEntriesPerTarget: 200,
        maxRuntimeMs: 10000,
      },
    });
  });
});
