import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from './config';
import { configKey } from './configRepository';
import {
  ACTION_LABELS,
  EMPTY_SIDE_EFFECTS,
  SCHEMA_VERSION,
  type LedgerEntry,
} from './domain';
import {
  createDuplicateKey,
  createModeratorRetryKey,
  getDuplicateClaimKey,
  getRetryClaimKey,
} from './idempotency';
import { DashboardRepository, type ViewContextRecord } from './dashboard';
import { LedgerRepository, type FormNonceRecord } from './ledgerRepository';
import {
  FakeRedisStore,
  RedisTransactionConflictError,
  type ZRangeOptions,
} from './redisStore';
import { MS_PER_DAY } from './scoring';

const nowMs = Date.UTC(2026, 0, 1);

const createRepo = () => {
  const store = new FakeRedisStore();
  store.nowMs = nowMs;
  return { store, repo: new LedgerRepository(store) };
};

class ConflictRedisStore extends FakeRedisStore {
  override async runTransaction<T>(
    _watchedKeys: readonly string[],
    _operation: () => Promise<T>
  ): Promise<T> {
    throw new RedisTransactionConflictError();
  }
}

class RecordingRedisStore extends FakeRedisStore {
  readonly zRangeCalls: Array<{
    key: string;
    start: number;
    stop: number;
    options?: ZRangeOptions;
  }> = [];

  override async zRange(
    key: string,
    start: number,
    stop: number,
    options?: ZRangeOptions
  ): Promise<string[]> {
    this.zRangeCalls.push({
      key,
      start,
      stop,
      ...(options !== undefined ? { options } : {}),
    });
    return super.zRange(key, start, stop, options);
  }
}

class MutatingLedgerRedisStore extends FakeRedisStore {
  mutation: (() => Promise<void>) | null = null;
  private mutated = false;

  override async zRange(
    key: string,
    start: number,
    stop: number,
    options?: ZRangeOptions
  ): Promise<string[]> {
    const result = await super.zRange(key, start, stop, options);
    if (!this.mutated && key === 'user:id:t2_user:ledger' && this.mutation) {
      this.mutated = true;
      await this.mutation();
    }

    return result;
  }
}

const buildEntry = (overrides: Partial<LedgerEntry> = {}): LedgerEntry => {
  const submittedAtMs = overrides.createdAtMs ?? nowMs;
  const targetId = overrides.targetId ?? 't3_target';
  const action = overrides.action ?? 'warn';
  const ruleId = overrides.ruleId ?? 'rule-general';
  const moderatorUsername = overrides.moderatorUsername ?? 'mod-a';

  return {
    schemaVersion: SCHEMA_VERSION,
    entryId: overrides.entryId ?? 'entry-1',
    subredditName: overrides.subredditName ?? 'testsub',
    userId: overrides.userId ?? 't2_user',
    username: overrides.username ?? 'target-user',
    userKey: overrides.userKey ?? 'id:t2_user',
    targetId,
    targetKind: overrides.targetKind ?? 'post',
    targetPermalink: overrides.targetPermalink ?? '/r/testsub/comments/target',
    action,
    ruleId,
    ruleLabel: overrides.ruleLabel ?? 'Community rule violation',
    publicCommentOverrideUsed: overrides.publicCommentOverrideUsed ?? false,
    originalPoints: overrides.originalPoints ?? 1,
    moderatorUsername,
    createdAtMs: submittedAtMs,
    status: overrides.status ?? 'pending',
    duplicateKey:
      overrides.duplicateKey ??
      createDuplicateKey({ targetId, action, ruleId }),
    moderatorRetryKey:
      overrides.moderatorRetryKey ??
      createModeratorRetryKey({
        targetId,
        action,
        ruleId,
        moderatorUsername,
        submittedAtMs,
      }),
    idempotencyInputs: overrides.idempotencyInputs ?? {
      targetId,
      action,
      ruleId,
      moderatorUsername,
      submittedAtMs,
    },
    formNonce: overrides.formNonce ?? 'nonce-1',
    sideEffects: overrides.sideEffects ?? { ...EMPTY_SIDE_EFFECTS },
    ...(overrides.targetPostId !== undefined
      ? { targetPostId: overrides.targetPostId }
      : {}),
    ...(overrides.targetDeletedAtMs !== undefined
      ? { targetDeletedAtMs: overrides.targetDeletedAtMs }
      : {}),
    ...(overrides.publicCommentId !== undefined
      ? { publicCommentId: overrides.publicCommentId }
      : {}),
    ...(overrides.publicCorrectionCommentId !== undefined
      ? { publicCorrectionCommentId: overrides.publicCorrectionCommentId }
      : {}),
    ...(overrides.modNoteId !== undefined
      ? { modNoteId: overrides.modNoteId }
      : {}),
    ...(overrides.userNoticeId !== undefined
      ? { userNoticeId: overrides.userNoticeId }
      : {}),
    ...(overrides.reversalModNoteId !== undefined
      ? { reversalModNoteId: overrides.reversalModNoteId }
      : {}),
    ...(overrides.reversalUserNoticeId !== undefined
      ? { reversalUserNoticeId: overrides.reversalUserNoticeId }
      : {}),
    ...(overrides.reversedAtMs !== undefined
      ? { reversedAtMs: overrides.reversedAtMs }
      : {}),
    ...(overrides.reversedBy !== undefined
      ? { reversedBy: overrides.reversedBy }
      : {}),
    ...(overrides.reversalReason !== undefined
      ? { reversalReason: overrides.reversalReason }
      : {}),
    ...(overrides.reversalNote !== undefined
      ? { reversalNote: overrides.reversalNote }
      : {}),
  };
};

const buildNonce = (
  overrides: Partial<FormNonceRecord> = {}
): FormNonceRecord => ({
  nonce: overrides.nonce ?? 'nonce-1',
  targetId: overrides.targetId ?? 't3_target',
  targetKind: overrides.targetKind ?? 'post',
  subredditName: overrides.subredditName ?? 'testsub',
  ...(overrides.userKey !== undefined ? { userKey: overrides.userKey } : {}),
  authorId: overrides.authorId ?? 't2_user',
  authorName: overrides.authorName ?? 'target-user',
  action: overrides.action ?? 'warn',
  moderatorUsername: overrides.moderatorUsername ?? 'mod-a',
  createdAtMs: overrides.createdAtMs ?? nowMs,
  expiresAtMs: overrides.expiresAtMs ?? nowMs + 10 * 60 * 1000,
  ...(overrides.consumedAtMs !== undefined
    ? { consumedAtMs: overrides.consumedAtMs }
    : {}),
  ...(overrides.entryId !== undefined ? { entryId: overrides.entryId } : {}),
});

const buildViewContext = (
  overrides: Partial<ViewContextRecord> = {}
): ViewContextRecord => ({
  token: overrides.token ?? 'context-1',
  targetId: overrides.targetId ?? 't3_target',
  targetKind: overrides.targetKind ?? 'post',
  subredditName: overrides.subredditName ?? 'testsub',
  userKey: overrides.userKey ?? 'id:t2_user',
  createdAtMs: overrides.createdAtMs ?? nowMs,
  expiresAtMs: overrides.expiresAtMs ?? nowMs + 15 * 60 * 1000,
  authorId: overrides.authorId ?? 't2_user',
  authorName: overrides.authorName ?? 'target-user',
});

const seedEntry = async (
  store: FakeRedisStore,
  entry: LedgerEntry
): Promise<void> => {
  await store.set(`ledger_entry:${entry.entryId}`, JSON.stringify(entry));
  await store.zAdd(`user:${entry.userKey}:ledger`, {
    member: entry.entryId,
    score: entry.createdAtMs,
  });
  await store.zAdd(`target:${entry.targetId}:entries`, {
    member: entry.entryId,
    score: entry.createdAtMs,
  });
  const postIds = [
    ...(entry.targetPostId ? [entry.targetPostId] : []),
    ...(entry.targetKind === 'post' ? [entry.targetId] : []),
  ];
  for (const postId of Array.from(new Set(postIds))) {
    await store.zAdd(`post:${postId}:entries`, {
      member: entry.entryId,
      score: entry.createdAtMs,
    });
  }
  await store.zAdd(`ledger:${entry.subredditName.toLowerCase()}:entries`, {
    member: entry.entryId,
    score: entry.createdAtMs,
  });
};

describe('LedgerRepository', () => {
  it('stores form nonce records and cleanup indexes in one transaction', async () => {
    const { repo, store } = createRepo();

    await repo.saveFormNonce(buildNonce({ nonce: 'open-nonce' }));

    expect(store.transactionWatchKeys).toContainEqual([
      'form_nonce:open-nonce',
      'user:id:t2_user:form_nonces',
      'users:tracked',
    ]);
    await expect(store.get('form_nonce:open-nonce')).resolves.not.toBeNull();
    await expect(
      store.zRange('user:id:t2_user:form_nonces', 0, -1)
    ).resolves.toEqual(['open-nonce']);
    await expect(store.zRange('users:tracked', 0, -1)).resolves.toEqual([
      't2_user',
    ]);
  });

  it('creates a pending ledger entry, consumes nonce, indexes, and caches total', async () => {
    const { repo, store } = createRepo();
    const entry = buildEntry({ userId: 't2_user' });
    await repo.saveFormNonce(buildNonce());

    const submission = {
      formNonce: entry.formNonce,
      targetId: entry.targetId,
      targetKind: entry.targetKind,
      subredditName: entry.subredditName,
      action: entry.action,
      ruleId: entry.ruleId,
      moderatorUsername: entry.moderatorUsername,
      submittedAtMs: nowMs,
      nowMs,
      getConfig: vi.fn(async () => DEFAULT_CONFIG),
    };
    const comparedKeys = [
      'form_nonce:nonce-1',
      getDuplicateClaimKey(submission),
      getRetryClaimKey(submission),
      getRetryClaimKey({
        ...submission,
        submittedAtMs: nowMs - 10 * 60 * 1000,
      }),
    ];
    const get = store.get.bind(store);
    const readSingle = vi.spyOn(store, 'get');
    const readBatch = vi
      .spyOn(store, 'mGet')
      .mockImplementation((keys) => Promise.all(keys.map(get)));

    await expect(repo.resolveExistingLedgerSubmission(submission)).resolves.toEqual({
      status: 'none',
    });
    expect(submission.getConfig).not.toHaveBeenCalled();
    const result = await repo.createLedgerEntry({
      entry,
      formNonce: entry.formNonce,
      submittedAtMs: nowMs,
      nowMs,
      config: DEFAULT_CONFIG,
    });

    expect(result).toEqual({ status: 'created', entry, activeTotal: 1 });
    expect(
      readBatch.mock.calls.filter(([keys]) => keys.includes('form_nonce:nonce-1'))
    ).toEqual([[comparedKeys], [comparedKeys]]);
    expect(readSingle.mock.calls.some(([key]) => comparedKeys.includes(key))).toBe(
      false
    );
    expect(readBatch).toHaveBeenCalledWith([configKey, 'target:t3_target:deleted']);
    expect(readSingle).not.toHaveBeenCalledWith(configKey);
    expect(readSingle).not.toHaveBeenCalledWith('target:t3_target:deleted');
    expect(store.transactionWatchKeys).toContainEqual([
      ...comparedKeys,
      'ledger_entry:entry-1',
      configKey,
      'target:t3_target:deleted',
    ]);
    await expect(repo.getLedgerEntry(entry.entryId)).resolves.toEqual(entry);
    await expect(repo.getUserLedger(entry.userKey)).resolves.toEqual([entry]);
    await expect(
      repo.getTrackedUserIdsForAccountCheck(nowMs + 1, 10, 0)
    ).resolves.toEqual(['t2_user']);
    await expect(
      repo.getCachedActiveTotal(entry.userKey, DEFAULT_CONFIG, nowMs)
    ).resolves.toBe(1);
  });

  it('deletes a deleted user ledger from every index', async () => {
    const { repo, store } = createRepo();
    const entry = buildEntry({
      userId: 't2_user',
      status: 'succeeded',
      publicCommentId: 't1_public_comment',
      modNoteId: 'mod-note-1',
      userNoticeId: 'modmail-1',
    });
    await seedEntry(store, entry);
    await store.zAdd('users:tracked', {
      member: 't2_user',
      score: entry.createdAtMs,
    });
    await store.set('user:id:t2_user:active_total', '1');
    await store.set('user:id:t2_user:ledger_version', '3');
    await store.set(
      getDuplicateClaimKey({
        targetId: entry.targetId,
        action: entry.action,
        ruleId: entry.ruleId,
      }),
      entry.entryId
    );
    await store.set(
      getRetryClaimKey({
        targetId: entry.targetId,
        action: entry.action,
        ruleId: entry.ruleId,
        moderatorUsername: entry.moderatorUsername,
        submittedAtMs: entry.createdAtMs,
      }),
      entry.entryId
    );
    await store.set('form_nonce:nonce-1', JSON.stringify(buildNonce()));

    await expect(
      store.zRange('post:t3_target:entries', 0, -1)
    ).resolves.toEqual([entry.entryId]);
    await expect(store.get('form_nonce:nonce-1')).resolves.not.toBeNull();
    await expect(repo.deleteUserLedgerByUserId('t2_user', 10)).resolves.toEqual(
      {
        scanned: 1,
        deleted: 1,
        remaining: 0,
      }
    );

    await expect(repo.getLedgerEntry(entry.entryId)).resolves.toBeNull();
    await expect(
      store.zRange('user:id:t2_user:ledger', 0, -1)
    ).resolves.toEqual([]);
    await expect(store.get('user:id:t2_user:active_total')).resolves.toBeNull();
    await expect(
      store.get('user:id:t2_user:ledger_version')
    ).resolves.toBeNull();
    await expect(
      store.zRange('target:t3_target:entries', 0, -1)
    ).resolves.toEqual([]);
    await expect(
      store.zRange('post:t3_target:entries', 0, -1)
    ).resolves.toEqual([]);
    await expect(
      store.zRange('ledger:testsub:entries', 0, -1)
    ).resolves.toEqual([]);
    await expect(store.zRange('users:tracked', 0, -1)).resolves.toEqual([]);
    await expect(
      store.get(
        getDuplicateClaimKey({
          targetId: entry.targetId,
          action: entry.action,
          ruleId: entry.ruleId,
        })
      )
    ).resolves.toBeNull();
    await expect(
      store.get(
        getRetryClaimKey({
          targetId: entry.targetId,
          action: entry.action,
          ruleId: entry.ruleId,
          moderatorUsername: entry.moderatorUsername,
          submittedAtMs: entry.createdAtMs,
        })
      )
    ).resolves.toBeNull();
    await expect(store.get('form_nonce:nonce-1')).resolves.toBeNull();
  });

  it('deletes open author snapshots for a deleted user', async () => {
    const { repo, store } = createRepo();
    const dashboard = new DashboardRepository(store);

    await repo.saveFormNonce(buildNonce({ nonce: 'open-nonce' }));
    await dashboard.saveViewContext(
      buildViewContext({ token: 'open-context' })
    );
    await store.zAdd('users:tracked', {
      member: 't2_user',
      score: nowMs,
    });

    await expect(repo.deleteUserLedgerByUserId('t2_user', 10)).resolves.toEqual(
      {
        scanned: 2,
        deleted: 0,
        remaining: 0,
      }
    );

    await expect(store.get('form_nonce:open-nonce')).resolves.toBeNull();
    await expect(store.get('view_context:open-context')).resolves.toBeNull();
    await expect(
      store.zRange('user:id:t2_user:form_nonces', 0, -1)
    ).resolves.toEqual([]);
    await expect(
      store.zRange('user:id:t2_user:view_contexts', 0, -1)
    ).resolves.toEqual([]);
    await expect(store.zRange('users:tracked', 0, -1)).resolves.toEqual([]);
  });

  it('keeps transient author snapshot deletion bounded', async () => {
    const { repo, store } = createRepo();
    const dashboard = new DashboardRepository(store);

    for (const index of [1, 2, 3]) {
      await repo.saveFormNonce(buildNonce({ nonce: `open-nonce-${index}` }));
      await dashboard.saveViewContext(
        buildViewContext({ token: `open-context-${index}` })
      );
    }
    await store.zAdd('users:tracked', {
      member: 't2_user',
      score: nowMs,
    });

    await expect(repo.deleteUserLedgerByUserId('t2_user', 2)).resolves.toEqual({
      scanned: 2,
      deleted: 0,
      remaining: 1,
    });

    await expect(store.get('form_nonce:open-nonce-1')).resolves.toBeNull();
    await expect(store.get('form_nonce:open-nonce-2')).resolves.toBeNull();
    await expect(store.get('form_nonce:open-nonce-3')).resolves.not.toBeNull();
    await expect(
      store.get('view_context:open-context-1')
    ).resolves.not.toBeNull();
    await expect(store.zRange('users:tracked', 0, -1)).resolves.toEqual([
      't2_user',
    ]);

    await expect(repo.deleteUserLedgerByUserId('t2_user', 10)).resolves.toEqual(
      {
        scanned: 4,
        deleted: 0,
        remaining: 0,
      }
    );
    await expect(store.zRange('users:tracked', 0, -1)).resolves.toEqual([]);
  });

  it('finalizes deleted-user metadata when transient cleanup exactly consumes the budget', async () => {
    const { repo, store } = createRepo();

    await repo.saveFormNonce(buildNonce({ nonce: 'open-nonce' }));
    await store.zAdd('users:tracked', {
      member: 't2_user',
      score: nowMs,
    });
    await store.set('user:id:t2_user:active_total', '1');
    await store.set('user:id:t2_user:ledger_version', '3');

    await expect(repo.deleteUserLedgerByUserId('t2_user', 1)).resolves.toEqual({
      scanned: 1,
      deleted: 0,
      remaining: 0,
    });

    await expect(store.get('form_nonce:open-nonce')).resolves.toBeNull();
    await expect(
      store.zRange('user:id:t2_user:form_nonces', 0, -1)
    ).resolves.toEqual([]);
    await expect(store.get('user:id:t2_user:active_total')).resolves.toBeNull();
    await expect(
      store.get('user:id:t2_user:ledger_version')
    ).resolves.toBeNull();
    await expect(store.zRange('users:tracked', 0, -1)).resolves.toEqual([]);
  });

  it('deletes stale deleted-user metadata when only missing ledger entries remain', async () => {
    const { repo, store } = createRepo();
    await store.zAdd('user:id:t2_user:ledger', {
      member: 'missing-entry',
      score: nowMs,
    });
    await store.zAdd('users:tracked', {
      member: 't2_user',
      score: nowMs,
    });
    await store.set('user:id:t2_user:active_total', '1');
    await store.set('user:id:t2_user:ledger_version', '3');

    await expect(repo.deleteUserLedgerByUserId('t2_user', 10)).resolves.toEqual(
      {
        scanned: 1,
        deleted: 0,
        remaining: 0,
      }
    );

    await expect(
      store.zRange('user:id:t2_user:ledger', 0, -1)
    ).resolves.toEqual([]);
    await expect(store.zRange('users:tracked', 0, -1)).resolves.toEqual([]);
    await expect(store.get('user:id:t2_user:active_total')).resolves.toBeNull();
    await expect(
      store.get('user:id:t2_user:ledger_version')
    ).resolves.toBeNull();
  });

  it('keeps deleted-user cleanup bounded for later runs', async () => {
    const { repo, store } = createRepo();
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-1',
        userId: 't2_user',
        targetId: 't3_first',
        createdAtMs: nowMs,
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-2',
        userId: 't2_user',
        targetId: 't3_second',
        createdAtMs: nowMs + 1,
      })
    );
    await store.zAdd('users:tracked', {
      member: 't2_user',
      score: nowMs,
    });

    await expect(repo.deleteUserLedgerByUserId('t2_user', 1)).resolves.toEqual({
      scanned: 1,
      deleted: 1,
      remaining: 1,
    });

    await expect(store.zRange('users:tracked', 0, -1)).resolves.toEqual([
      't2_user',
    ]);
    await expect(repo.getUserLedger('id:t2_user')).resolves.toHaveLength(1);
  });

  it.each(['retention', 'confirmed-account purge'])(
    '%s resumes past a structurally invalid version-1 row',
    async (workflow) => {
      const { repo, store } = createRepo();
      const old = nowMs - 400 * MS_PER_DAY;
      const malformed = buildEntry({ entryId: 'malformed', createdAtMs: old });
      const valid = buildEntry({ entryId: 'valid', createdAtMs: old + 1 });
      await seedEntry(store, malformed);
      await seedEntry(store, valid);
      const raw = JSON.stringify({ ...malformed, idempotencyInputs: undefined });
      await store.set('ledger_entry:malformed', raw);

      await store.set('account_deletion_confirmed:t2_user', '1');
      const clean = () =>
        workflow === 'retention'
          ? repo.cleanupLedger({
              getConfig: () => DEFAULT_CONFIG,
              maxEntries: 1,
              nowMs,
              retentionDays: 365,
              subredditName: 'testsub',
            })
          : repo.deleteUserLedgerByUserId('t2_user', 1);

      await expect(clean()).resolves.toMatchObject({ scanned: 1, deleted: 0 });
      await expect(clean()).resolves.toMatchObject({ scanned: 1, deleted: 1 });
      await expect(repo.getLedgerEntry('valid')).resolves.toBeNull();
      await expect(store.get('ledger_entry:malformed')).resolves.toBe(raw);
    }
  );

  it('resumes confirmed purges after full unreadable pages and a deadline', async () => {
    const { repo, store } = createRepo();
    const userId = 't2_user';
    const index = 'user:id:t2_user:ledger';
    const confirmationKey = 'account_deletion_confirmed:t2_user';
    const noticeKey = 'account_deletion_notice_offset:t2_user';
    const unreadable = [
      ['bad-json', '{invalid'],
      ['future-schema', JSON.stringify({ schemaVersion: SCHEMA_VERSION + 1 })],
      ['null-record', 'null'],
    ] as const;
    for (const [position, [entryId, raw]] of unreadable.entries()) {
      await store.set(`ledger_entry:${entryId}`, raw);
      await store.zAdd(index, { member: entryId, score: nowMs + position });
    }
    const foreign = buildEntry({
      entryId: 'foreign',
      userId: 't2_other',
      userKey: 'id:t2_other',
      createdAtMs: nowMs + 3,
    });
    await seedEntry(store, foreign);
    await store.zAdd(index, { member: foreign.entryId, score: foreign.createdAtMs });
    const later = buildEntry({ entryId: 'later', createdAtMs: nowMs + 4 });
    await seedEntry(store, later);
    await store.zAdd('users:tracked', { member: userId, score: nowMs });
    await store.set(confirmationKey, '1');
    await store.set(noticeKey, '5:previous-notice');

    await expect(repo.deleteUserLedgerByUserId(userId, 2)).resolves.toEqual({
      scanned: 2,
      deleted: 0,
      remaining: 1,
    });
    await expect(store.get(confirmationKey)).resolves.toBe('purge:2');
    await expect(repo.confirmTrackedAccountDeletion(userId)).resolves.toBe(true);
    await expect(store.get(confirmationKey)).resolves.toBe('purge:2');

    let deadlineReached = false;
    const read = store.get.bind(store);
    vi.spyOn(store, 'get').mockImplementation(async (key) => {
      const raw = await read(key);
      if (key === 'ledger_entry:null-record') {
        deadlineReached = true;
      }
      return raw;
    });
    await expect(
      repo.deleteUserLedgerByUserId(userId, 2, () => deadlineReached)
    ).resolves.toEqual({ scanned: 1, deleted: 0, remaining: 1 });
    await expect(store.get(confirmationKey)).resolves.toBe('purge:3');

    await expect(repo.deleteUserLedgerByUserId(userId, 2)).resolves.toEqual({
      scanned: 2,
      deleted: 1,
      remaining: 1,
    });
    await expect(repo.getLedgerEntry(later.entryId)).resolves.toBeNull();
    await expect(repo.getLedgerEntry(foreign.entryId)).resolves.toEqual(foreign);
    await expect(repo.isAccountDeletionConfirmed(userId)).resolves.toBe(true);
    await expect(store.get(noticeKey)).resolves.toBe('5:previous-notice');
    await expect(store.zRange(index, 0, -1)).resolves.toEqual([
      ...unreadable.map(([entryId]) => entryId),
      foreign.entryId,
    ]);
    for (const [entryId, raw] of unreadable) {
      await expect(store.get(`ledger_entry:${entryId}`)).resolves.toBe(raw);
    }
  });

  it('bounds tracked-user account checks at the Redis read', async () => {
    const store = new RecordingRedisStore();
    const repo = new LedgerRepository(store);
    for (let index = 0; index < 5; index += 1) {
      await store.zAdd('users:tracked', {
        member: `t2_due_${index}`,
        score: nowMs,
      });
    }

    await expect(
      repo.getTrackedUserIdsForAccountCheck(nowMs + 1, 2, 0)
    ).resolves.toEqual(['t2_due_0', 't2_due_1']);
    expect(store.zRangeCalls).toContainEqual({
      key: 'users:tracked',
      start: 0,
      stop: nowMs + 1,
      options: {
        by: 'score',
        limit: { offset: 0, count: 2 },
      },
    });
  });

  it('does not postpone account deletion checks when adding another entry', async () => {
    const { repo, store } = createRepo();
    const originalTrackedAtMs = nowMs - 2 * MS_PER_DAY;
    const entry = buildEntry({ createdAtMs: nowMs });

    await store.zAdd('users:tracked', {
      member: 't2_user',
      score: originalTrackedAtMs,
    });
    await repo.saveFormNonce(buildNonce());

    await expect(
      repo.createLedgerEntry({
        entry,
        formNonce: entry.formNonce,
        submittedAtMs: nowMs,
        nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toMatchObject({ status: 'created' });

    await expect(
      repo.getTrackedUserIdsForAccountCheck(originalTrackedAtMs + 1, 10, 0)
    ).resolves.toEqual(['t2_user']);
  });

  it('blocks creation cleanly after repeated transaction conflicts', async () => {
    const repo = new LedgerRepository(new ConflictRedisStore());
    const entry = buildEntry();

    await expect(
      repo.createLedgerEntry({
        entry,
        formNonce: entry.formNonce,
        submittedAtMs: nowMs,
        nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toEqual({
      status: 'blocked',
      reason: 'transaction_conflict',
    });
  });

  it('lets a moderator reverse a stale pending warning', async () => {
    const { repo, store } = createRepo();
    const entry = buildEntry({ createdAtMs: nowMs - 60_000 });
    await seedEntry(store, entry);

    await expect(
      repo.reverseLedgerEntry({
        entryId: entry.entryId,
        reversedAtMs: nowMs,
        reversedBy: 'mod-b',
        reversalReason: 'Enforcement stalled',
        config: DEFAULT_CONFIG,
        nowMs,
      })
    ).resolves.toMatchObject({ status: 'reversed', activeTotal: 0 });
  });

  it('expires the inline total at the next decay step and checks decay settings', async () => {
    const { repo, store } = createRepo();
    const entries = [
      buildEntry({
        entryId: 'older',
        originalPoints: 3,
        createdAtMs: nowMs - 28 * MS_PER_DAY,
      }),
      buildEntry({ entryId: 'newer', originalPoints: 1 }),
    ];
    for (const entry of entries) {
      await seedEntry(store, entry);
    }
    const userKey = entries[0]!.userKey;
    const changedConfig = { ...DEFAULT_CONFIG, decayAmount: 2 };

    await store.set('user:id:t2_user:active_total', '4');
    await expect(
      repo.getCachedActiveTotal(userKey, DEFAULT_CONFIG, nowMs)
    ).resolves.toBeNull();
    await expect(
      repo.recalculateActiveTotalForKeys(
        [userKey],
        userKey,
        DEFAULT_CONFIG,
        nowMs
      )
    ).resolves.toBe(4);
    await expect(
      repo.getCachedActiveTotal(userKey, changedConfig, nowMs)
    ).resolves.toBeNull();

    const decayAt = nowMs + 2 * MS_PER_DAY;
    await expect(
      repo.getCachedActiveTotal(userKey, DEFAULT_CONFIG, decayAt - 1)
    ).resolves.toBe(4);
    await expect(
      repo.getCachedActiveTotal(userKey, DEFAULT_CONFIG, decayAt)
    ).resolves.toBeNull();
    store.nowMs = decayAt;
    await expect(store.get('user:id:t2_user:active_total')).resolves.toBeNull();
    await expect(
      repo.recalculateActiveTotalForKeys(
        [userKey],
        userKey,
        DEFAULT_CONFIG,
        decayAt
      )
    ).resolves.toBe(3);
  });

  it('initializes reversal side effects when an active entry is first reversed', async () => {
    const { repo } = createRepo();
    const entry = buildEntry({ status: 'succeeded' });
    await repo.saveFormNonce(buildNonce());
    await repo.createLedgerEntry({
      entry,
      formNonce: entry.formNonce,
      submittedAtMs: nowMs,
      nowMs,
      config: DEFAULT_CONFIG,
    });

    const result = await repo.reverseLedgerEntry({
      entryId: entry.entryId,
      reversedAtMs: nowMs + 1000,
      reversedBy: 'mod-b',
      reversalReason: 'issued in error',
      config: DEFAULT_CONFIG,
      nowMs,
    });

    expect(result).toMatchObject({
      status: 'reversed',
      entry: {
        sideEffects: {
          reversalModNote: 'pending',
          reversalUserNotice: 'pending',
        },
      },
    });
  });

  it('scopes create and reversal active totals to the entry subreddit', async () => {
    const { repo, store } = createRepo();
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-other-sub',
        subredditName: 'othersub',
        targetId: 't3_other',
        originalPoints: 99,
      })
    );

    const entry = buildEntry({
      entryId: 'entry-current-sub',
      status: 'succeeded',
      originalPoints: 3,
    });
    await repo.saveFormNonce(buildNonce());

    await expect(
      repo.createLedgerEntry({
        entry,
        formNonce: entry.formNonce,
        submittedAtMs: nowMs,
        nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toMatchObject({ status: 'created', activeTotal: 3 });
    await expect(
      repo.getCachedActiveTotal(entry.userKey, DEFAULT_CONFIG, nowMs)
    ).resolves.toBe(3);

    await expect(
      repo.reverseLedgerEntry({
        entryId: entry.entryId,
        reversedAtMs: nowMs + 1000,
        reversedBy: 'mod-b',
        reversalReason: 'issued in error',
        config: DEFAULT_CONFIG,
        nowMs,
      })
    ).resolves.toMatchObject({ status: 'reversed', activeTotal: 0 });
    await expect(
      repo.getCachedActiveTotal(entry.userKey, DEFAULT_CONFIG, nowMs)
    ).resolves.toBe(0);
  });

  it('does not merge username-key entries into ID-key totals', async () => {
    const { repo, store } = createRepo();
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-fallback',
        targetId: 't3_legacy',
        userKey: 'name:target-user',
        username: 'Target-User',
        originalPoints: 3,
      })
    );

    const entry = buildEntry({
      entryId: 'entry-current',
      status: 'succeeded',
      targetId: 't3_current',
      formNonce: 'nonce-current',
      userId: 't2_user',
      username: 'Target-User',
      originalPoints: 2,
    });
    await repo.saveFormNonce(
      buildNonce({
        nonce: 'nonce-current',
        targetId: 't3_current',
        authorId: 't2_user',
        authorName: 'Target-User',
      })
    );

    await expect(
      repo.createLedgerEntry({
        entry,
        formNonce: entry.formNonce,
        submittedAtMs: nowMs,
        nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toMatchObject({ status: 'created', activeTotal: 2 });
    await expect(
      repo.getCachedActiveTotal('id:t2_user', DEFAULT_CONFIG, nowMs)
    ).resolves.toBe(2);

    await expect(
      repo.reverseLedgerEntry({
        entryId: entry.entryId,
        reversedAtMs: nowMs + 1000,
        reversedBy: 'mod-b',
        reversalReason: 'issued in error',
        config: DEFAULT_CONFIG,
        nowMs,
      })
    ).resolves.toMatchObject({ status: 'reversed', activeTotal: 0 });
    await expect(
      repo.getCachedActiveTotal('id:t2_user', DEFAULT_CONFIG, nowMs)
    ).resolves.toBe(0);
  });

  it('does not index ID-key entries under username-derived keys', async () => {
    const { repo, store } = createRepo();
    const entry = buildEntry({
      entryId: 'entry-current',
      targetId: 't3_current',
      formNonce: 'nonce-current',
      userId: 't2_user',
      username: 'Target-User',
      originalPoints: 2,
    });
    await repo.saveFormNonce(
      buildNonce({
        nonce: 'nonce-current',
        targetId: 't3_current',
        authorId: 't2_user',
        authorName: 'Target-User',
      })
    );

    await repo.createLedgerEntry({
      entry,
      formNonce: entry.formNonce,
      submittedAtMs: nowMs,
      nowMs,
      config: DEFAULT_CONFIG,
    });

    await expect(
      store.zRange('user:name:target-user:ledger', 0, -1)
    ).resolves.toEqual([]);
    await expect(
      repo.recalculateActiveTotalForKeys(
        ['name:target-user'],
        'name:target-user',
        DEFAULT_CONFIG,
        nowMs,
        'testsub'
      )
    ).resolves.toBe(0);
  });

  it('uses explicitly provided user keys when recalculating after reversal', async () => {
    const { repo, store } = createRepo();
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-id',
        userKey: 'id:t2_user',
        userId: 't2_user',
        username: 'TargetUser',
        targetId: 't3_current',
        originalPoints: 2,
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-other-user',
        status: 'succeeded',
        userId: 't2_other',
        userKey: 'id:t2_other',
        username: 'OtherUser',
        targetId: 't3_other',
        originalPoints: 3,
      })
    );

    const result = await repo.reverseLedgerEntry({
      entryId: 'entry-other-user',
      reversedAtMs: nowMs + 1000,
      reversedBy: 'mod-b',
      reversalReason: 'issued in error',
      config: DEFAULT_CONFIG,
      nowMs,
      userKeys: ['id:t2_user', 'id:t2_other'],
      cacheUserKey: 'id:t2_user',
    } as Parameters<LedgerRepository['reverseLedgerEntry']>[0] & {
      userKeys: string[];
      cacheUserKey: string;
    });

    expect(result).toMatchObject({ status: 'reversed', activeTotal: 2 });
    await expect(
      repo.getCachedActiveTotal('id:t2_user', DEFAULT_CONFIG, nowMs)
    ).resolves.toBe(2);
  });

  it('returns the existing entry for a consumed nonce after a config edit', async () => {
    const { repo, store } = createRepo();
    const entry = buildEntry();
    await repo.saveFormNonce(buildNonce());

    await repo.createLedgerEntry({
      entry,
      formNonce: entry.formNonce,
      submittedAtMs: nowMs,
      nowMs,
      config: DEFAULT_CONFIG,
    });
    await store.set(
      configKey,
      JSON.stringify({ ...DEFAULT_CONFIG, revision: DEFAULT_CONFIG.revision + 1 })
    );

    await expect(
      repo.createLedgerEntry({
        entry: buildEntry({ entryId: 'entry-ignored' }),
        formNonce: entry.formNonce,
        submittedAtMs: nowMs,
        nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toEqual({ status: 'idempotent', entry, activeTotal: 1 });
  });

  it('returns the existing entry for the same moderator retry window', async () => {
    const { repo } = createRepo();
    const firstEntry = buildEntry();
    await repo.saveFormNonce(buildNonce());
    await repo.createLedgerEntry({
      entry: firstEntry,
      formNonce: firstEntry.formNonce,
      submittedAtMs: nowMs,
      nowMs,
      config: DEFAULT_CONFIG,
    });

    const retryEntry = buildEntry({
      entryId: 'entry-2',
      formNonce: 'nonce-2',
    });
    await repo.saveFormNonce(buildNonce({ nonce: 'nonce-2' }));

    await expect(
      repo.createLedgerEntry({
        entry: retryEntry,
        formNonce: retryEntry.formNonce,
        submittedAtMs: nowMs + 60_000,
        nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toEqual({
      status: 'idempotent',
      entry: firstEntry,
      activeTotal: 1,
    });

    await expect(repo.getFormNonce('nonce-2')).resolves.toMatchObject({
      nonce: 'nonce-2',
      consumedAtMs: nowMs,
      entryId: firstEntry.entryId,
    });
  });

  it('purges identifying snapshots from consumed retry forms', async () => {
    const { repo } = createRepo();
    const entry = buildEntry();
    await repo.saveFormNonce(buildNonce());
    await repo.createLedgerEntry({
      entry,
      formNonce: entry.formNonce,
      nowMs,
      submittedAtMs: nowMs,
      config: DEFAULT_CONFIG,
    });
    await repo.saveFormNonce(buildNonce({ nonce: 'retry-form' }));
    await expect(
      repo.createLedgerEntry({
        entry: buildEntry({ entryId: 'retry', formNonce: 'retry-form' }),
        formNonce: 'retry-form',
        nowMs,
        submittedAtMs: nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toMatchObject({ status: 'idempotent' });

    await expect(
      repo.deleteUserLedgerByUserId(entry.userId, 10)
    ).resolves.toMatchObject({ remaining: 0 });
    await expect(repo.getFormNonce('retry-form')).resolves.toBeNull();
  });

  it('returns the existing retry entry across retry bucket boundaries', async () => {
    const { repo } = createRepo();
    const firstSubmittedAtMs = nowMs + 10 * 60 * 1000 - 1;
    const firstEntry = buildEntry({ createdAtMs: firstSubmittedAtMs });
    await repo.saveFormNonce(buildNonce({ createdAtMs: firstSubmittedAtMs }));
    await repo.createLedgerEntry({
      entry: firstEntry,
      formNonce: firstEntry.formNonce,
      submittedAtMs: firstSubmittedAtMs,
      nowMs: firstSubmittedAtMs,
      config: DEFAULT_CONFIG,
    });

    const retrySubmittedAtMs = nowMs + 10 * 60 * 1000 + 1;
    const retryEntry = buildEntry({
      entryId: 'entry-2',
      formNonce: 'nonce-2',
      createdAtMs: retrySubmittedAtMs,
    });
    await repo.saveFormNonce(
      buildNonce({
        nonce: 'nonce-2',
        createdAtMs: retrySubmittedAtMs,
        expiresAtMs: retrySubmittedAtMs + 10 * 60 * 1000,
      })
    );

    await expect(
      repo.createLedgerEntry({
        entry: retryEntry,
        formNonce: retryEntry.formNonce,
        submittedAtMs: retrySubmittedAtMs,
        nowMs: retrySubmittedAtMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toEqual({
      status: 'idempotent',
      entry: firstEntry,
      activeTotal: 1,
    });
  });

  it.each([
    ['', 'idempotent'],
    ['stale-claim', 'none'],
  ])('preserves retry precedence with current claim %j', async (currentClaim, status) => {
    const { repo, store } = createRepo();
    const previousEntry = buildEntry({
      entryId: 'previous-entry',
      createdAtMs: nowMs - 1,
    });
    const submission = {
      ...previousEntry,
      submittedAtMs: nowMs,
      nowMs,
      getConfig: vi.fn(async () => DEFAULT_CONFIG),
    };
    await seedEntry(store, previousEntry);
    await repo.saveFormNonce(buildNonce());
    await store.set(getRetryClaimKey(submission), currentClaim);
    await store.set(
      getRetryClaimKey({ ...submission, submittedAtMs: nowMs - 1 }),
      previousEntry.entryId
    );

    await expect(
      repo.resolveExistingLedgerSubmission(submission)
    ).resolves.toMatchObject({ status });
    expect(submission.getConfig).toHaveBeenCalledTimes(
      status === 'idempotent' ? 1 : 0
    );
  });

  it('rechecks duplicates if another moderator commits after preflight', async () => {
    const { repo } = createRepo();
    const duplicateAttempt = buildEntry({
      entryId: 'entry-2',
      formNonce: 'nonce-2',
      moderatorUsername: 'mod-b',
    });
    const duplicateNonce = buildNonce({
      nonce: 'nonce-2',
      moderatorUsername: 'mod-b',
    });
    await repo.saveFormNonce(duplicateNonce);
    await expect(
      repo.resolveExistingLedgerSubmission({
        ...duplicateAttempt,
        submittedAtMs: nowMs,
        nowMs,
        getConfig: async () => DEFAULT_CONFIG,
      })
    ).resolves.toEqual({ status: 'none' });

    const firstEntry = buildEntry();
    await repo.saveFormNonce(buildNonce());
    await repo.createLedgerEntry({
      entry: firstEntry,
      formNonce: firstEntry.formNonce,
      submittedAtMs: nowMs,
      nowMs,
      config: DEFAULT_CONFIG,
    });

    await expect(
      repo.createLedgerEntry({
        entry: duplicateAttempt,
        formNonce: duplicateAttempt.formNonce,
        submittedAtMs: nowMs,
        nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toEqual({
      status: 'duplicate',
      existingEntry: firstEntry,
    });
    await expect(repo.getFormNonce(duplicateNonce.nonce)).resolves.toEqual(
      duplicateNonce
    );
    await expect(
      repo.getLedgerEntry(duplicateAttempt.entryId)
    ).resolves.toBeNull();
  });

  it('reverses entries, updates totals, and clears the duplicate claim', async () => {
    const { repo, store } = createRepo();
    const firstEntry = buildEntry({ originalPoints: 3, status: 'succeeded' });
    await repo.saveFormNonce(buildNonce());
    await repo.createLedgerEntry({
      entry: firstEntry,
      formNonce: firstEntry.formNonce,
      submittedAtMs: nowMs,
      nowMs,
      config: DEFAULT_CONFIG,
    });

    const reversed = await repo.reverseLedgerEntry({
      entryId: firstEntry.entryId,
      reversedAtMs: nowMs + 1000,
      reversedBy: 'mod-b',
      reversalReason: 'issued in error',
      config: DEFAULT_CONFIG,
      nowMs,
    });

    expect(reversed.status).toBe('reversed');
    expect(store.transactionWatchKeys).toContainEqual(
      expect.arrayContaining([
        'ledger_entry:entry-1',
        getDuplicateClaimKey({
          targetId: firstEntry.targetId,
          action: firstEntry.action,
          ruleId: firstEntry.ruleId,
        }),
      ])
    );
    await expect(
      repo.getCachedActiveTotal(firstEntry.userKey, DEFAULT_CONFIG, nowMs)
    ).resolves.toBe(0);
    await expect(
      store.get(
        getDuplicateClaimKey({
          targetId: firstEntry.targetId,
          action: firstEntry.action,
          ruleId: firstEntry.ruleId,
        })
      )
    ).resolves.toBeNull();

    const secondEntry = buildEntry({
      entryId: 'entry-2',
      formNonce: 'nonce-2',
    });
    await repo.saveFormNonce(buildNonce({ nonce: 'nonce-2' }));

    await expect(
      repo.createLedgerEntry({
        entry: secondEntry,
        formNonce: secondEntry.formNonce,
        submittedAtMs: nowMs + 11 * 60 * 1000,
        nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toMatchObject({ status: 'created', activeTotal: 1 });
  });

  it('allows the same moderator to reissue immediately after reversal', async () => {
    const { repo } = createRepo();
    const firstEntry = buildEntry({ originalPoints: 3, status: 'succeeded' });
    await repo.saveFormNonce(buildNonce());
    await repo.createLedgerEntry({
      entry: firstEntry,
      formNonce: firstEntry.formNonce,
      submittedAtMs: nowMs,
      nowMs,
      config: DEFAULT_CONFIG,
    });

    await repo.reverseLedgerEntry({
      entryId: firstEntry.entryId,
      reversedAtMs: nowMs + 1000,
      reversedBy: 'mod-a',
      reversalReason: 'issued in error',
      config: DEFAULT_CONFIG,
      nowMs,
    });

    const secondEntry = buildEntry({
      entryId: 'entry-2',
      formNonce: 'nonce-2',
      createdAtMs: nowMs + 60_000,
    });
    await repo.saveFormNonce(
      buildNonce({
        nonce: 'nonce-2',
        createdAtMs: nowMs + 60_000,
      })
    );

    await expect(
      repo.createLedgerEntry({
        entry: secondEntry,
        formNonce: secondEntry.formNonce,
        submittedAtMs: nowMs + 60_000,
        nowMs: nowMs + 60_000,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toMatchObject({
      status: 'created',
      entry: expect.objectContaining({ entryId: 'entry-2' }),
      activeTotal: 1,
    });
  });

  it('blocks expired and mismatched nonces before ledger creation', async () => {
    const { repo, store } = createRepo();
    const entry = buildEntry();
    store.nowMs = nowMs - 2;
    await repo.saveFormNonce(buildNonce({ expiresAtMs: nowMs - 1 }));
    store.nowMs = nowMs - 2;

    await expect(
      repo.createLedgerEntry({
        entry,
        formNonce: entry.formNonce,
        submittedAtMs: nowMs,
        nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toEqual({ status: 'blocked', reason: 'nonce_expired' });

    store.nowMs = nowMs;
    await repo.saveFormNonce(
      buildNonce({ nonce: 'nonce-2', subredditName: 'othersub' })
    );
    const mismatchedEntry = buildEntry({
      entryId: 'entry-2',
      formNonce: 'nonce-2',
    });

    await expect(
      repo.createLedgerEntry({
        entry: mismatchedEntry,
        formNonce: mismatchedEntry.formNonce,
        submittedAtMs: nowMs,
        nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toEqual({
      status: 'blocked',
      reason: 'nonce_context_mismatch',
    });
  });

  it('blocks nonce author identity mismatches before ledger creation', async () => {
    const { repo } = createRepo();
    const entry = buildEntry();
    await repo.saveFormNonce(buildNonce({ authorId: 't2_other' }));

    await expect(
      repo.createLedgerEntry({
        entry,
        formNonce: entry.formNonce,
        submittedAtMs: nowMs,
        nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toEqual({
      status: 'blocked',
      reason: 'nonce_context_mismatch',
    });
  });

  it('limits deleted-post scrub work and records a continuation', async () => {
    const { repo, store } = createRepo();
    const deletedAtMs = nowMs + 1;
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-1',
        targetId: 't3_post',
        targetKind: 'post',
        targetPostId: 't3_post',
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-2',
        targetId: 't1_comment',
        targetKind: 'comment',
        targetPostId: 't3_post',
      })
    );

    await expect(
      repo.markTargetDeleted({
        targetId: 't3_post',
        targetKind: 'post',
        subredditName: 'testsub',
        deletedAtMs,
        maxEntries: 1,
      })
    ).resolves.toEqual({
      scanned: 1,
      updated: 1,
      remaining: 1,
    });

    await expect(repo.getLedgerEntry('entry-1')).resolves.toMatchObject({
      targetPermalink: '',
      targetDeletedAtMs: deletedAtMs,
    });
    const unsanitizedEntry = await repo.getLedgerEntry('entry-2');
    expect(unsanitizedEntry).toMatchObject({
      targetPermalink: '/r/testsub/comments/target',
    });
    expect(unsanitizedEntry).not.toHaveProperty('targetDeletedAtMs');
    await expect(
      store.get('target_delete_scrub:post:t3_post')
    ).resolves.not.toBeNull();
  });

  it('preserves paginated target History across comment scrub pages', async () => {
    const { repo, store } = createRepo();
    const targetId = 't1_deleted';
    const deletedAtMs = nowMs + 1;
    for (const entryId of ['entry-1', 'entry-2']) {
      await seedEntry(
        store,
        buildEntry({ entryId, targetId, targetKind: 'comment' })
      );
    }
    await repo.markTargetDeleted({
      targetId,
      targetKind: 'comment',
      subredditName: 'testsub',
      deletedAtMs,
      maxEntries: 1,
    });
    await expect(
      repo.getHistoryPage({ targetId }, 0, 2, 'testsub')
    ).resolves.toMatchObject({
      entries: [{ entryId: 'entry-2' }, { entryId: 'entry-1' }],
      nextOffset: null,
    });

    await expect(repo.continueTargetDeletedScrub({
      nowMs,
      maxTargets: 1,
      maxEntriesPerTarget: 1,
    })).resolves.toMatchObject({ updated: 1, remainingTargets: 0 });
    for (const [offset, entryId] of ['entry-2', 'entry-1'].entries()) {
      await expect(
        repo.getHistoryPage({ targetId }, offset, 1, 'testsub')
      ).resolves.toMatchObject({
        entries: [{ entryId, targetPermalink: '', targetDeletedAtMs: deletedAtMs }],
        nextOffset: offset === 0 ? 1 : null,
      });
    }
    await repo.cleanupLedger({
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 10,
      nowMs: nowMs + 400 * MS_PER_DAY,
      retentionDays: 365,
      subredditName: 'testsub',
    });
    await expect(store.zRange('target:t1_deleted:scrubbed_entries', 0, -1))
      .resolves.toEqual([]);
  });

  it.each(['before', 'after'])(
    'keeps first-page target History when a scrub happens %s the live read',
    async (scrubTiming) => {
      const { repo, store } = createRepo();
      const targetId = 't1_deleted';
      const liveKey = `target:${targetId}:entries`;
      const deletedAtMs = nowMs + 2;
      for (const [index, entryId] of ['older', 'recent'].entries()) {
        await seedEntry(
          store,
          buildEntry({
            entryId,
            targetId,
            targetKind: 'comment',
            createdAtMs: nowMs + index,
          })
        );
      }
      const scrub = () =>
        repo.markTargetDeleted({
          targetId,
          targetKind: 'comment',
          subredditName: 'testsub',
          deletedAtMs,
        });
      const read = store.zRangeWithScores.bind(store);
      let scrubStarted = false;
      vi.spyOn(store, 'zRangeWithScores').mockImplementation(
        async (key, start, stop, options) => {
          if (key !== liveKey || !options?.reverse || scrubStarted) {
            return read(key, start, stop, options);
          }

          scrubStarted = true;
          if (scrubTiming === 'before') {
            await scrub();
            return read(key, start, stop, options);
          }
          const entries = await read(key, start, stop, options);
          await scrub();
          return entries;
        }
      );

      const first = await repo.getHistoryPage({ targetId }, 0, 1, 'testsub');
      expect(first).toMatchObject({
        entries: [{ entryId: 'recent', targetDeletedAtMs: deletedAtMs }],
        nextOffset: 1,
      });
      await expect(
        repo.getHistoryPage({ targetId }, first.nextOffset!, 1, 'testsub')
      ).resolves.toMatchObject({
        entries: [{ entryId: 'older', targetDeletedAtMs: deletedAtMs }],
        nextOffset: null,
      });
    }
  );

  it('keeps later target History pages when an earlier row is scrubbed during the read', async () => {
    const { repo, store } = createRepo();
    const targetId = 't1_deleted';
    for (const [index, entryId] of ['oldest', 'middle', 'newest'].entries()) {
      await seedEntry(store, buildEntry({
        entryId,
        targetId,
        targetKind: 'comment',
        createdAtMs: nowMs + index,
      }));
    }
    const first = await repo.getHistoryPage({ targetId }, 0, 1, 'testsub');
    expect(first).toMatchObject({ entries: [{ entryId: 'newest' }], nextOffset: 1 });

    const read = store.zRangeWithScores.bind(store);
    let scrubbed = false;
    vi.spyOn(store, 'zRangeWithScores').mockImplementation(
      async (key, start, stop, options) => {
        if (
          key === `target:${targetId}:entries` &&
          start === 1 && stop === 2 && options?.reverse &&
          !scrubbed
        ) {
          scrubbed = true;
          await repo.markTargetDeleted({
            targetId,
            targetKind: 'comment',
            deletedAtMs: nowMs + 3,
          });
        }
        return read(key, start, stop, options);
      }
    );

    const second = await repo.getHistoryPage({ targetId }, first.nextOffset!, 1, 'testsub');
    expect(scrubbed).toBe(true);
    expect(second).toMatchObject({ entries: [{ entryId: 'middle' }], nextOffset: 2 });
    await expect(repo.getHistoryPage({ targetId }, second.nextOffset!, 1, 'testsub'))
      .resolves.toMatchObject({ entries: [{ entryId: 'oldest' }], nextOffset: null });
  });

  it('reads only the requested rows and lookahead at a deep target History offset', async () => {
    const { repo, store } = createRepo();
    const targetId = 't1_deleted';
    for (let index = 0; index < 60; index += 1) {
      const entry = buildEntry({
        entryId: `entry-${index}`,
        targetId,
        targetKind: 'comment',
        createdAtMs: nowMs + index,
      });
      await seedEntry(store, entry);
      if (index % 2 === 0) {
        await store.zRem(`target:${targetId}:entries`, [entry.entryId]);
        await store.zAdd(`target:${targetId}:scrubbed_entries`, {
          member: entry.entryId,
          score: entry.createdAtMs,
        });
      }
    }
    const read = vi.spyOn(store, 'mGet');
    await expect(
      repo.getHistoryPage({ targetId }, 50, 3, 'testsub')
    ).resolves.toMatchObject({
      entries: [
        { entryId: 'entry-9' },
        { entryId: 'entry-8' },
        { entryId: 'entry-7' },
      ],
      nextOffset: 53,
    });
    expect(read).toHaveBeenCalledExactlyOnceWith([
      'ledger_entry:entry-9',
      'ledger_entry:entry-8',
      'ledger_entry:entry-7',
      'ledger_entry:entry-6',
    ]);
    await expect(
      repo.getHistoryPage({ targetId }, 60, 3, 'testsub')
    ).resolves.toEqual({ entries: [], nextOffset: null });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('skips a duplicate target index row across raw History batches', async () => {
    const { repo, store } = createRepo();
    const targetId = 't1_deleted';
    await seedEntry(store, buildEntry({ entryId: 'older', targetId }));
    const recent = buildEntry({
      entryId: 'recent',
      targetId,
      createdAtMs: nowMs + 1,
    });
    await seedEntry(store, recent);
    for (const [member, score] of [
      [recent.entryId, recent.createdAtMs],
      ['missing', nowMs + 2],
    ] as const) {
      await store.zAdd(`target:${targetId}:scrubbed_entries`, { member, score });
    }

    await expect(
      repo.getHistoryPage({ targetId }, 0, 1, 'testsub')
    ).resolves.toMatchObject({
      entries: [{ entryId: 'recent' }],
      nextOffset: 3,
    });
    await expect(
      repo.getHistoryPage({ targetId }, 3, 1, 'testsub')
    ).resolves.toMatchObject({
      entries: [{ entryId: 'older' }],
      nextOffset: null,
    });
  });

  it('scrubs legacy post entries while preserving target History', async () => {
    const { repo, store } = createRepo();
    const targetId = 't3_legacy';
    const entry = buildEntry({ targetId });
    await seedEntry(store, entry);
    await store.zRem(`post:${targetId}:entries`, [entry.entryId]);

    await expect(repo.markTargetDeleted({
      targetId,
      targetKind: 'post',
      deletedAtMs: nowMs,
    })).resolves.toEqual({ scanned: 1, updated: 1, remaining: 0 });
    await expect(
      repo.getHistoryPage({ targetId }, 0, 25, 'testsub')
    ).resolves.toMatchObject({
      entries: [
        { entryId: entry.entryId, targetPermalink: '', targetDeletedAtMs: nowMs },
      ],
      nextOffset: null,
    });
  });

  it('recovers a deleted target after the first scrub write fails', async () => {
    const { repo, store } = createRepo();
    const entry = buildEntry();
    await seedEntry(store, entry);
    const runTransaction = store.runTransaction.bind(store);
    const transaction = vi.spyOn(store, 'runTransaction');
    transaction.mockImplementation(async (keys, operation) => {
      if (keys.includes(`ledger_entry:${entry.entryId}`)) {
        transaction.mockRestore();
        throw new Error('Redis unavailable');
      }
      return runTransaction(keys, operation);
    });

    await expect(repo.markTargetDeleted({
      targetId: entry.targetId,
      targetKind: 'post',
      deletedAtMs: nowMs,
    })).rejects.toThrow('Redis unavailable');
    await expect(repo.continueTargetDeletedScrub({
      nowMs,
      maxTargets: 1,
      maxEntriesPerTarget: 1,
    })).resolves.toMatchObject({ targets: 1, updated: 1, remainingTargets: 0 });
    await expect(repo.getLedgerEntry(entry.entryId)).resolves.toMatchObject({
      targetPermalink: '',
    });
  });

  it('continues past unreadable target rows and retries them after wrapping', async () => {
    const { repo, store } = createRepo();
    const targetId = 't3_post';
    const postIndex = 'post:t3_post:entries';
    const targetIndex = 'target:t3_post:entries';
    const recordKey = 'target_delete_scrub:post:t3_post';
    const unreadable = [
      ['bad-json', '{invalid'],
      ['future-schema', JSON.stringify({ schemaVersion: SCHEMA_VERSION + 1 })],
    ] as const;
    const repaired: LedgerEntry[] = [];
    for (const [index, [entryId, raw]] of unreadable.entries()) {
      const entry = buildEntry({
        entryId,
        targetId,
        targetPostId: targetId,
        createdAtMs: nowMs + index,
      });
      repaired.push(entry);
      await seedEntry(store, entry);
      await store.set(`ledger_entry:${entryId}`, raw);
    }
    const sibling = buildEntry({
      entryId: 'sibling',
      targetId: 't1_sibling',
      targetKind: 'comment',
      targetPostId: targetId,
      createdAtMs: nowMs + 2,
    });
    const legacy = buildEntry({
      entryId: 'legacy',
      targetId,
      createdAtMs: nowMs + 3,
    });
    await seedEntry(store, sibling);
    await seedEntry(store, legacy);
    await store.zRem(postIndex, [legacy.entryId]);
    const deletedAtMs = nowMs + 4;
    const resume = () =>
      repo.continueTargetDeletedScrub({
        nowMs,
        maxTargets: 1,
        maxEntriesPerTarget: 2,
      });

    await expect(
      repo.markTargetDeleted({
        targetId,
        targetKind: 'post',
        subredditName: 'testsub',
        deletedAtMs,
        maxEntries: 2,
      })
    ).resolves.toEqual({ scanned: 2, updated: 0, remaining: 1 });
    expect(JSON.parse((await store.get(recordKey)) ?? '{}')).toMatchObject({
      cursor: 2,
    });
    await expect(repo.getLedgerEntry(sibling.entryId)).resolves.toEqual(sibling);

    await expect(resume()).resolves.toEqual({
      targets: 1,
      scanned: 2,
      updated: 1,
      remainingTargets: 1,
    });
    await expect(repo.getLedgerEntry(sibling.entryId)).resolves.toMatchObject({
      targetPermalink: '',
      targetDeletedAtMs: deletedAtMs,
    });
    await expect(resume()).resolves.toMatchObject({
      updated: 1,
      remainingTargets: 1,
    });
    await expect(repo.getLedgerEntry(legacy.entryId)).resolves.toMatchObject({
      targetPermalink: '',
      targetDeletedAtMs: deletedAtMs,
    });
    for (const index of [postIndex, targetIndex]) {
      await expect(store.zRange(index, 0, -1)).resolves.toEqual(
        unreadable.map(([entryId]) => entryId)
      );
    }
    for (const [entryId, raw] of unreadable) {
      await expect(store.get(`ledger_entry:${entryId}`)).resolves.toBe(raw);
    }
    await expect(resume()).resolves.toMatchObject({
      updated: 0,
      remainingTargets: 1,
    });
    expect(JSON.parse((await store.get(recordKey)) ?? '{}')).toMatchObject({
      cursor: 0,
    });
    for (const entry of repaired) {
      await store.set(`ledger_entry:${entry.entryId}`, JSON.stringify(entry));
    }
    await expect(resume()).resolves.toMatchObject({
      updated: 2,
      remainingTargets: 0,
    });
    await expect(store.get(recordKey)).resolves.toBeNull();
  });

  it('restores the target History index for comments scrubbed by older versions', async () => {
    const { repo, store } = createRepo();
    const entry = buildEntry({
      targetId: 't1_deleted',
      targetKind: 'comment',
      targetPermalink: '',
      targetDeletedAtMs: nowMs,
    });
    await seedEntry(store, entry);
    await store.zRem('target:t1_deleted:entries', [entry.entryId]);

    const cleanup = {
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 10,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    };
    await repo.cleanupLedger(cleanup);

    await expect(
      repo.getHistoryPage({ targetId: entry.targetId }, 0, 25, 'testsub')
    ).resolves.toEqual({ entries: [entry], nextOffset: null });

    await seedEntry(
      store,
      buildEntry({
        ...entry,
        entryId: 'parent-scrubbed',
        targetId: 't1_parent_scrubbed',
      })
    );
    const transact = vi.spyOn(store, 'runTransaction');
    await expect(repo.cleanupLedger(cleanup)).resolves.toEqual({
      scanned: 2,
      deleted: 0,
    });
    expect(transact).not.toHaveBeenCalled();
  });

  it('continues deleted-target scrub from the saved cursor', async () => {
    const { repo, store } = createRepo();
    const deletedAtMs = nowMs + 1;
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-1',
        targetId: 't3_post',
        targetKind: 'post',
        targetPostId: 't3_post',
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-2',
        targetId: 't1_comment',
        targetKind: 'comment',
        targetPostId: 't3_post',
      })
    );
    await repo.markTargetDeleted({
      targetId: 't3_post',
      targetKind: 'post',
      subredditName: 'testsub',
      deletedAtMs,
      maxEntries: 1,
    });

    await expect(
      repo.continueTargetDeletedScrub({
        nowMs,
        maxTargets: 1,
        maxEntriesPerTarget: 1,
      })
    ).resolves.toEqual({
      targets: 1,
      scanned: 1,
      updated: 1,
      remainingTargets: 0,
    });

    await expect(repo.getLedgerEntry('entry-2')).resolves.toMatchObject({
      targetPermalink: '',
      targetDeletedAtMs: deletedAtMs,
    });
    await expect(
      store.get('target_delete_scrub:post:t3_post')
    ).resolves.toBeNull();
    await expect(
      store.zRange('target_delete_scrub:pending', 0, -1)
    ).resolves.toEqual([]);
  });

  it('continues deleted-target scrub without skipping entries when source ranks shift', async () => {
    const { repo, store } = createRepo();
    const deletedAtMs = nowMs + 1;
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-1',
        targetId: 't3_post',
        targetKind: 'post',
        targetPostId: 't3_post',
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-2',
        targetId: 't1_comment_2',
        targetKind: 'comment',
        targetPostId: 't3_post',
        createdAtMs: nowMs + 1,
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-3',
        targetId: 't1_comment_3',
        targetKind: 'comment',
        targetPostId: 't3_post',
        createdAtMs: nowMs + 2,
      })
    );
    await repo.markTargetDeleted({
      targetId: 't3_post',
      targetKind: 'post',
      subredditName: 'testsub',
      deletedAtMs,
      maxEntries: 1,
    });
    await store.zRem('post:t3_post:entries', ['entry-1']);
    await store.del('ledger_entry:entry-1');

    await expect(
      repo.continueTargetDeletedScrub({
        nowMs,
        maxTargets: 1,
        maxEntriesPerTarget: 1,
      })
    ).resolves.toEqual({
      targets: 1,
      scanned: 1,
      updated: 1,
      remainingTargets: 1,
    });

    await expect(repo.getLedgerEntry('entry-2')).resolves.toMatchObject({
      targetPermalink: '',
      targetDeletedAtMs: deletedAtMs,
    });
    const unsanitizedEntry = await repo.getLedgerEntry('entry-3');
    expect(unsanitizedEntry).toMatchObject({
      targetPermalink: '/r/testsub/comments/target',
    });
    expect(unsanitizedEntry).not.toHaveProperty('targetDeletedAtMs');
    await expect(
      store.get('target_delete_scrub:post:t3_post')
    ).resolves.not.toBeNull();
  });

  it('shares target-delete scrub runtime budget across pending targets', async () => {
    const { repo, store } = createRepo();
    const deletedAtMs = nowMs + 1;
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-1',
        targetId: 't3_first',
        targetKind: 'post',
        targetPostId: 't3_first',
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-2',
        targetId: 't3_second',
        targetKind: 'post',
        targetPostId: 't3_second',
      })
    );
    await store.set(
      'target_delete_scrub:post:t3_first',
      JSON.stringify({
        targetId: 't3_first',
        targetKind: 'post',
        subredditName: 'testsub',
        deletedAtMs,
        cursor: 0,
        updatedAtMs: nowMs,
      })
    );
    await store.zAdd('target_delete_scrub:pending', {
      member: 'target_delete_scrub:post:t3_first',
      score: nowMs,
    });
    await store.set(
      'target_delete_scrub:post:t3_second',
      JSON.stringify({
        targetId: 't3_second',
        targetKind: 'post',
        subredditName: 'testsub',
        deletedAtMs,
        cursor: 0,
        updatedAtMs: nowMs + 1,
      })
    );
    await store.zAdd('target_delete_scrub:pending', {
      member: 'target_delete_scrub:post:t3_second',
      score: nowMs + 1,
    });
    const clock = [0, 0, 0, 0, 9, 9, 10];
    const getNowMs = () => clock.shift() ?? 10;

    await expect(
      repo.continueTargetDeletedScrub({
        nowMs,
        maxTargets: 2,
        maxEntriesPerTarget: 1,
        maxRuntimeMs: 10,
        getNowMs,
      })
    ).resolves.toEqual({
      targets: 2,
      scanned: 1,
      updated: 1,
      remainingTargets: 1,
      stoppedEarly: true,
    });

    await expect(repo.getLedgerEntry('entry-1')).resolves.toMatchObject({
      targetPermalink: '',
      targetDeletedAtMs: deletedAtMs,
    });
    const unsanitizedEntry = await repo.getLedgerEntry('entry-2');
    expect(unsanitizedEntry).toMatchObject({
      targetPermalink: '/r/testsub/comments/target',
    });
    expect(unsanitizedEntry).not.toHaveProperty('targetDeletedAtMs');
    await expect(
      store.get('target_delete_scrub:post:t3_second')
    ).resolves.not.toBeNull();
  });

  it('recalculates active totals with decay from indexed entries', async () => {
    const { repo } = createRepo();
    const oldEntry = buildEntry({
      entryId: 'entry-old',
      formNonce: 'nonce-old',
      originalPoints: 3,
      createdAtMs: nowMs - 60 * MS_PER_DAY,
    });
    await repo.saveFormNonce(
      buildNonce({
        nonce: 'nonce-old',
        createdAtMs: oldEntry.createdAtMs,
        expiresAtMs: nowMs + 10 * 60 * 1000,
      })
    );
    await repo.createLedgerEntry({
      entry: oldEntry,
      formNonce: oldEntry.formNonce,
      submittedAtMs: nowMs - 60 * MS_PER_DAY,
      nowMs,
      config: DEFAULT_CONFIG,
    });

    const newEntry = buildEntry({
      entryId: 'entry-new',
      targetId: 't3_other',
      formNonce: 'nonce-new',
      originalPoints: 1,
    });
    await repo.saveFormNonce(
      buildNonce({ nonce: 'nonce-new', targetId: 't3_other' })
    );

    await expect(
      repo.createLedgerEntry({
        entry: newEntry,
        formNonce: newEntry.formNonce,
        submittedAtMs: nowMs,
        nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toMatchObject({ status: 'created', activeTotal: 2 });
  });

  it('reads a page of user ledger entries from newest to oldest', async () => {
    const { repo } = createRepo();

    for (const index of [1, 2, 3]) {
      const entry = buildEntry({
        entryId: `entry-${index}`,
        targetId: `t3_target_${index}`,
        formNonce: `nonce-${index}`,
        createdAtMs: nowMs + index,
      });
      await repo.saveFormNonce(
        buildNonce({
          nonce: entry.formNonce,
          targetId: entry.targetId,
          createdAtMs: entry.createdAtMs,
        })
      );
      await repo.createLedgerEntry({
        entry,
        formNonce: entry.formNonce,
        submittedAtMs: entry.createdAtMs,
        nowMs: entry.createdAtMs,
        config: DEFAULT_CONFIG,
      });
    }

    await expect(repo.getUserLedgerPage('id:t2_user', 1, 1)).resolves.toEqual([
      expect.objectContaining({ entryId: 'entry-2' }),
    ]);
  });

  it('keeps the lookahead rank when user History skips foreign and missing rows', async () => {
    const { repo, store } = createRepo();
    const names = ['old', 'foreign', 'missing', 'recent'];
    for (const [score, name] of names.entries()) {
      if (name === 'missing') {
        await store.zAdd('user:id:t2_user:ledger', {
          member: name,
          score: nowMs + score,
        });
        continue;
      }
      await seedEntry(
        store,
        buildEntry({
          entryId: name,
          createdAtMs: nowMs + score,
          subredditName: name === 'foreign' ? 'othersub' : 'testsub',
        })
      );
    }
    await expect(
      repo.getHistoryPage({ userKey: 'id:t2_user' }, 0, 1, 'testsub')
    ).resolves.toMatchObject({
      entries: [{ entryId: 'recent' }],
      nextOffset: 3,
    });
    await expect(
      repo.getHistoryPage({ userKey: 'id:t2_user' }, 3, 1, 'testsub')
    ).resolves.toMatchObject({
      entries: [{ entryId: 'old' }],
      nextOffset: null,
    });
  });

  it('pages user ledger entries without reading full ledgers for each identifier', async () => {
    const store = new RecordingRedisStore();
    const repo = new LedgerRepository(store);
    const baseMs = nowMs;

    for (let index = 0; index < 40; index += 1) {
      await seedEntry(
        store,
        buildEntry({
          entryId: `id-${index}`,
          userKey: 'id:t2_user',
          targetId: `t3_id_${index}`,
          createdAtMs: baseMs + index,
        })
      );
      await seedEntry(
        store,
        buildEntry({
          entryId: `other-${index}`,
          userId: 't2_other',
          userKey: 'id:t2_other',
          targetId: `t3_other_${index}`,
          createdAtMs: baseMs + 1000 + index,
        })
      );
    }

    const result = await repo.getUserLedgerPageForKeys(
      ['id:t2_user', 'id:t2_other'],
      10,
      5
    );

    expect(result).toHaveLength(5);
    expect(store.zRangeCalls.some((call) => call.stop === -1)).toBe(false);
  });

  it('preserves reversal metadata when a late side-effect checkpoint updates an entry', async () => {
    const { repo, store } = createRepo();
    const reversedEntry = buildEntry({
      status: 'reversed',
      sideEffects: {
        ...EMPTY_SIDE_EFFECTS,
        publicComment: 'failed',
        reversalModNote: 'succeeded',
        reversalUserNotice: 'succeeded',
      },
      reversalReason: 'mistake',
      reversalNote: 'Handled by another moderator.',
      reversedBy: 'mod-b',
      reversedAtMs: nowMs + 1000,
    });
    await seedEntry(store, reversedEntry);

    await repo.updateLedgerEntrySideEffects(
      buildEntry({
        status: 'succeeded',
        sideEffects: { ...EMPTY_SIDE_EFFECTS, publicComment: 'succeeded' },
        publicCommentId: 't1_comment',
      })
    );

    const stored = await repo.getLedgerEntry('entry-1');

    expect(stored?.status).toBe('reversed');
    expect(stored?.reversalReason).toBe('mistake');
    expect(stored?.reversalNote).toBe('Handled by another moderator.');
    expect(stored?.sideEffects.publicComment).toBe('succeeded');
    expect(stored?.sideEffects.reversalModNote).toBe('succeeded');
    expect(stored?.sideEffects.reversalUserNotice).toBe('succeeded');
    expect(stored?.publicCommentId).toBe('t1_comment');
  });

  it('keeps terminal reversal side effects when a stale checkpoint arrives', async () => {
    const { repo, store } = createRepo();
    await seedEntry(
      store,
      buildEntry({
        status: 'reversed',
        sideEffects: {
          ...EMPTY_SIDE_EFFECTS,
          reversalModNote: 'succeeded',
          reversalUserNotice: 'skipped',
        },
      })
    );

    await repo.updateLedgerEntrySideEffects(
      buildEntry({
        status: 'reversed',
        sideEffects: {
          ...EMPTY_SIDE_EFFECTS,
          reversalModNote: 'failed',
          reversalUserNotice: 'succeeded',
        },
      })
    );

    const stored = await repo.getLedgerEntry('entry-1');

    expect(stored?.sideEffects.reversalModNote).toBe('succeeded');
    expect(stored?.sideEffects.reversalUserNotice).toBe('skipped');
  });

  it('allows a terminal reversal checkpoint to advance unfinished side effects', async () => {
    const { repo, store } = createRepo();
    await seedEntry(
      store,
      buildEntry({
        status: 'reversed',
        sideEffects: {
          ...EMPTY_SIDE_EFFECTS,
          reversalModNote: 'failed',
          reversalUserNotice: 'pending',
        },
      })
    );

    await repo.updateLedgerEntrySideEffects(
      buildEntry({
        status: 'reversed',
        sideEffects: {
          ...EMPTY_SIDE_EFFECTS,
          reversalModNote: 'succeeded',
          reversalUserNotice: 'skipped',
        },
      })
    );

    const stored = await repo.getLedgerEntry('entry-1');

    expect(stored?.sideEffects.reversalModNote).toBe('succeeded');
    expect(stored?.sideEffects.reversalUserNotice).toBe('skipped');
  });

  it('keeps newer enforcement side effects when a stale reversal checkpoint arrives', async () => {
    const { repo, store } = createRepo();
    await seedEntry(
      store,
      buildEntry({
        status: 'partial',
        sideEffects: { ...EMPTY_SIDE_EFFECTS, publicComment: 'failed' },
      })
    );
    await repo.updateLedgerEntrySideEffects(
      buildEntry({
        status: 'succeeded',
        sideEffects: { ...EMPTY_SIDE_EFFECTS, publicComment: 'succeeded' },
        publicCommentId: 't1_comment',
      })
    );

    await repo.updateLedgerEntrySideEffects(
      buildEntry({
        status: 'reversed',
        sideEffects: {
          ...EMPTY_SIDE_EFFECTS,
          publicComment: 'failed',
          reversalModNote: 'succeeded',
        },
        reversalModNoteId: 'mod-note-1',
      })
    );

    const stored = await repo.getLedgerEntry('entry-1');

    expect(stored?.status).toBe('reversed');
    expect(stored?.sideEffects.publicComment).toBe('succeeded');
    expect(stored?.sideEffects.reversalModNote).toBe('succeeded');
    expect(stored?.publicCommentId).toBe('t1_comment');
    expect(stored?.reversalModNoteId).toBe('mod-note-1');
  });

  it('cleans up old inactive ledger entries without reading secondary indexes', async () => {
    const store = new RecordingRedisStore();
    const repo = new LedgerRepository(store);
    const old = nowMs - 400 * MS_PER_DAY;
    const recent = nowMs - 10 * MS_PER_DAY;
    const oldInactive = buildEntry({
      entryId: 'old-inactive',
      createdAtMs: old,
    });
    const oldReversed = buildEntry({
      entryId: 'old-reversed',
      status: 'reversed',
      createdAtMs: old,
    });
    const recentActive = buildEntry({
      entryId: 'recent-active',
      createdAtMs: recent,
    });
    await seedEntry(store, oldInactive);
    await seedEntry(store, oldReversed);
    await seedEntry(store, recentActive);

    const result = await repo.cleanupLedger({
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 10,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    });

    expect(result.deleted).toBe(2);
    expect(store.zRangeCalls).toEqual([
      { key: 'ledger:testsub:entries', start: 0, stop: 9 },
      { key: 'user:id:t2_user:ledger', start: 0, stop: 1 },
      { key: 'user:id:t2_user:ledger', start: 0, stop: 1 },
    ]);
    expect(await repo.getLedgerEntry('old-inactive')).toBeNull();
    expect(await repo.getLedgerEntry('old-reversed')).toBeNull();
    expect(await repo.getLedgerEntry('recent-active')).not.toBeNull();
    await expect(
      store.zRange('user:id:t2_user:ledger', 0, -1)
    ).resolves.toEqual(['recent-active']);
    await expect(
      store.zRange('target:t3_target:entries', 0, -1)
    ).resolves.toEqual(['recent-active']);
    await expect(
      store.zRange('post:t3_target:entries', 0, -1)
    ).resolves.toEqual(['recent-active']);
    await expect(
      store.zRange('ledger:testsub:entries', 0, -1)
    ).resolves.toEqual(['recent-active']);
  });

  it('keeps old entries that were reversed inside the retention window', async () => {
    const { repo, store } = createRepo();
    const old = nowMs - 400 * MS_PER_DAY;
    await seedEntry(
      store,
      buildEntry({
        entryId: 'recently-reversed',
        status: 'reversed',
        createdAtMs: old,
        reversedAtMs: nowMs - 10 * MS_PER_DAY,
        reversedBy: 'mod-b',
        reversalReason: 'issued in error',
      })
    );

    const result = await repo.cleanupLedger({
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 10,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    });

    expect(result).toEqual({ scanned: 1, deleted: 0 });
    expect(await repo.getLedgerEntry('recently-reversed')).not.toBeNull();
  });

  it('keeps an entry reversed between the retention scan and the delete transaction', async () => {
    const { repo, store } = createRepo();
    const entry = buildEntry({ createdAtMs: nowMs - 400 * MS_PER_DAY });
    await seedEntry(store, entry);
    const runTransaction = store.runTransaction.bind(store);
    vi.spyOn(store, 'runTransaction').mockImplementationOnce(async (keys, remove) => {
      const result = await repo.reverseLedgerEntry({
        entryId: entry.entryId,
        reversedAtMs: nowMs,
        reversedBy: 'mod-b',
        reversalReason: 'issued in error',
        config: DEFAULT_CONFIG,
        nowMs,
      });
      expect(result.status).toBe('reversed');
      return runTransaction(keys, remove);
    });

    await expect(repo.cleanupLedger({
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 10,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    })).resolves.toEqual({ scanned: 1, deleted: 0 });
    await expect(repo.getLedgerEntry(entry.entryId)).resolves.toMatchObject({
      status: 'reversed',
      reversedAtMs: nowMs,
    });
  });

  it('deletes per-user ledger metadata when cleanup removes the last user entry', async () => {
    const { repo, store } = createRepo();
    const old = nowMs - 400 * MS_PER_DAY;
    const oldInactive = buildEntry({
      entryId: 'old-inactive',
      createdAtMs: old,
    });
    await seedEntry(store, oldInactive);
    await store.zAdd('target:t3_target:scrubbed_entries', {
      member: oldInactive.entryId,
      score: oldInactive.createdAtMs,
    });
    await store.set('user:id:t2_user:ledger_version', '7');
    await store.set('user:id:t2_user:active_total', '1');

    await repo.cleanupLedger({
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 10,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    });

    await expect(
      store.get('user:id:t2_user:ledger_version')
    ).resolves.toBeNull();
    await expect(store.get('user:id:t2_user:active_total')).resolves.toBeNull();
    await expect(
      store.zRange('user:id:t2_user:ledger', 0, -1)
    ).resolves.toEqual([]);
    await expect(
      store.zRange('target:t3_target:entries', 0, -1)
    ).resolves.toEqual([]);
    await expect(
      store.zRange('target:t3_target:scrubbed_entries', 0, -1)
    ).resolves.toEqual([]);
    await expect(
      store.zRange('post:t3_target:entries', 0, -1)
    ).resolves.toEqual([]);
    await expect(
      store.zRange('ledger:testsub:entries', 0, -1)
    ).resolves.toEqual([]);
  });

  it('tracks users with live form or view context indexes after ledger retention', async () => {
    const { repo, store } = createRepo();
    await seedEntry(store, buildEntry({ createdAtMs: nowMs - 400 * MS_PER_DAY }));
    await repo.saveFormNonce(buildNonce());
    const dashboardRepo = new DashboardRepository(store);
    await dashboardRepo.saveViewContext(buildViewContext());

    await repo.cleanupLedger({
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 10,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    });

    await expect(store.zRange('users:tracked', 0, -1)).resolves.toEqual(['t2_user']);
    await expect(repo.cleanupTrackedUserTransientIdentity('t2_user', nowMs + 20 * 60_000, 10))
      .resolves.toEqual({ scanned: 2, remaining: 0 });
    await expect(store.zRange('users:tracked', 0, -1)).resolves.toEqual([]);
  });

  it('advances cleanup past old active entries', async () => {
    const { repo, store } = createRepo();
    const old = nowMs - 400 * MS_PER_DAY;
    await seedEntry(
      store,
      buildEntry({
        entryId: 'old-active',
        targetId: 't3_old_active',
        createdAtMs: old,
        originalPoints: 100,
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'old-inactive',
        targetId: 't3_old_inactive',
        createdAtMs: old + 1,
      })
    );

    const firstRun = await repo.cleanupLedger({
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 1,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    });
    const secondRun = await repo.cleanupLedger({
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 1,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    });

    expect(firstRun).toEqual({ scanned: 1, deleted: 0 });
    expect(secondRun).toEqual({ scanned: 1, deleted: 1 });
    expect(await repo.getLedgerEntry('old-active')).not.toBeNull();
    expect(await repo.getLedgerEntry('old-inactive')).toBeNull();
  });

  it('hydrates a retained cleanup page with bounded Redis batch reads', async () => {
    const { repo, store } = createRepo();
    for (let index = 0; index < 101; index += 1) {
      await seedEntry(
        store,
        buildEntry({
          entryId: `retained-${index}`,
          createdAtMs: nowMs - 101 + index,
        })
      );
    }

    // The fake MGET delegates to GET. Count the commands at the store interface.
    const get = store.get.bind(store);
    const singleReads = vi.spyOn(store, 'get');
    const batchReads = vi
      .spyOn(store, 'mGet')
      .mockImplementation((keys) => Promise.all(keys.map(get)));

    await expect(
      repo.cleanupLedger({
        getConfig: () => DEFAULT_CONFIG,
        maxEntries: 101,
        nowMs,
        retentionDays: 365,
        subredditName: 'testsub',
      })
    ).resolves.toEqual({ scanned: 101, deleted: 0 });

    expect(batchReads.mock.calls.map(([keys]) => keys.length)).toEqual([100, 1]);
    expect(singleReads.mock.calls).toEqual([['ledger:testsub:cleanup_cursor']]);
  });

  it('advances past unreadable rows while retaining their stored blobs', async () => {
    const { repo, store } = createRepo();
    const old = nowMs - 400 * MS_PER_DAY;
    const unreadable = [
      ['bad-json', '{bad'],
      ['new-schema', JSON.stringify({ schemaVersion: SCHEMA_VERSION + 1 })],
      ['null-record', 'null'],
      ['empty-record', ''],
    ] as const;
    for (const [index, [entryId, raw]] of unreadable.entries()) {
      await store.set(`ledger_entry:${entryId}`, raw);
      await store.zAdd('ledger:testsub:entries', {
        member: entryId,
        score: old + index + 1,
      });
    }
    await store.zAdd('ledger:testsub:entries', {
      member: 'missing-entry',
      score: old + 5,
    });
    for (const [entryId, createdAtMs] of [
      ['before', old],
      ['after', old + 6],
      ['next-page', old + 7],
    ] as const) {
      await seedEntry(store, buildEntry({ entryId, createdAtMs }));
    }
    // The Devvit SDK maps blank MGET values to null. A single GET can distinguish them.
    const mGet = store.mGet.bind(store);
    const batchReads = vi
      .spyOn(store, 'mGet')
      .mockImplementation(async (keys) =>
        (await mGet(keys)).map((value) => value || null)
      );
    const cleanup = {
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 7,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    };

    await expect(repo.cleanupLedger(cleanup)).resolves.toEqual({
      scanned: 7,
      deleted: 2,
    });
    expect(batchReads.mock.calls.map(([keys]) => keys.length)).toEqual([7]);
    await expect(store.get('ledger:testsub:cleanup_cursor')).resolves.toBe('4');
    await expect(store.zRange('ledger:testsub:entries', 0, -1)).resolves.toEqual([
      ...unreadable.map(([entryId]) => entryId),
      'next-page',
    ]);
    for (const [entryId, raw] of unreadable) {
      await expect(store.get(`ledger_entry:${entryId}`)).resolves.toBe(raw);
    }
    await expect(repo.getLedgerEntry('before')).resolves.toBeNull();
    await expect(repo.getLedgerEntry('after')).resolves.toBeNull();
    await expect(repo.cleanupLedger(cleanup)).resolves.toEqual({
      scanned: 1,
      deleted: 1,
    });
  });

  it('stops ledger cleanup when the runtime budget is exhausted', async () => {
    const { repo, store } = createRepo();
    const old = nowMs - 400 * MS_PER_DAY;
    await seedEntry(
      store,
      buildEntry({
        entryId: 'old-inactive-1',
        targetId: 't3_old_inactive_1',
        createdAtMs: old,
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'old-inactive-2',
        targetId: 't3_old_inactive_2',
        createdAtMs: old + 1,
      })
    );
    const clock = [0, 0, 1_001, 1_001];
    const getNowMs = () => clock.shift() ?? 1_001;

    const result = await repo.cleanupLedger({
      getConfig: () => DEFAULT_CONFIG,
      getNowMs,
      maxEntries: 10,
      maxRuntimeMs: 1_000,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    });

    expect(result).toEqual({ scanned: 1, deleted: 1, stoppedEarly: true });
    expect(await repo.getLedgerEntry('old-inactive-1')).toBeNull();
    expect(await repo.getLedgerEntry('old-inactive-2')).not.toBeNull();
  });

  it('advances the cleanup cursor when runtime stops after an undeleted entry', async () => {
    const { repo, store } = createRepo();
    const old = nowMs - 400 * MS_PER_DAY;
    await seedEntry(
      store,
      buildEntry({
        entryId: 'old-active',
        targetId: 't3_old_active',
        createdAtMs: old,
        originalPoints: 100,
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'old-inactive',
        targetId: 't3_old_inactive',
        createdAtMs: old + 1,
      })
    );
    const clock = [0, 0, 1_001, 1_001];
    const getNowMs = () => clock.shift() ?? 1_001;

    const cleanup = {
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 10,
      maxRuntimeMs: 1_000,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    };
    const result = await repo.cleanupLedger({ ...cleanup, getNowMs });

    expect(result).toEqual({ scanned: 1, deleted: 0, stoppedEarly: true });
    await expect(store.get('ledger:testsub:cleanup_cursor')).resolves.toBe('1');
    expect(await repo.getLedgerEntry('old-active')).not.toBeNull();
    expect(await repo.getLedgerEntry('old-inactive')).not.toBeNull();

    await expect(
      repo.cleanupLedger({ ...cleanup, getNowMs: () => 0 })
    ).resolves.toEqual({ scanned: 1, deleted: 1 });
    await expect(repo.getLedgerEntry('old-inactive')).resolves.toBeNull();
  });

  it('keeps the cleanup cursor on the same rank after deleting scanned entries', async () => {
    const { repo, store } = createRepo();
    const old = nowMs - 400 * MS_PER_DAY;
    await seedEntry(
      store,
      buildEntry({
        entryId: 'old-inactive-1',
        targetId: 't3_old_inactive_1',
        createdAtMs: old,
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'old-inactive-2',
        targetId: 't3_old_inactive_2',
        createdAtMs: old + 1,
      })
    );

    const result = await repo.cleanupLedger({
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 2,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    });

    expect(result).toEqual({ scanned: 2, deleted: 2 });
    await expect(store.get('ledger:testsub:cleanup_cursor')).resolves.toBe('0');
    expect(store.transactionWatchKeys).toContainEqual(
      expect.arrayContaining([
        'ledger_entry:old-inactive-1',
        'form_nonce:nonce-1',
        'duplicate:t3_old_inactive_1:warn:rule-general',
        'users:tracked',
        'user:id:t2_user:ledger',
        'post:t3_old_inactive_1:entries',
        'target:t3_old_inactive_1:entries',
        'ledger:testsub:entries',
      ])
    );
  });

  it('reads and recalculates across explicitly provided user keys', async () => {
    const { repo, store } = createRepo();
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-other-user',
        userId: 't2_other',
        userKey: 'id:t2_other',
        username: 'OtherUser',
        originalPoints: 3,
        createdAtMs: nowMs,
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-id',
        userKey: 'id:t2_user',
        userId: 't2_user',
        originalPoints: 1,
        createdAtMs: nowMs + 1,
      })
    );

    await expect(
      repo.getUserLedgerPageForKeys(['id:t2_user', 'id:t2_other'], 0, 2)
    ).resolves.toEqual([
      expect.objectContaining({ entryId: 'entry-id' }),
      expect.objectContaining({ entryId: 'entry-other-user' }),
    ]);
    await expect(
      repo.recalculateActiveTotalForKeys(
        ['id:t2_user', 'id:t2_other'],
        'id:t2_user',
        DEFAULT_CONFIG,
        nowMs
      )
    ).resolves.toBe(4);
    await expect(
      repo.getCachedActiveTotal('id:t2_user', DEFAULT_CONFIG, nowMs)
    ).resolves.toBe(4);
  });

  it('recalculates active totals without full ledger scans when decay bounds old entries', async () => {
    const store = new RecordingRedisStore();
    const repo = new LedgerRepository(store);
    const fastDecayConfig = {
      ...DEFAULT_CONFIG,
      decayAmount: 100,
    };
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-old',
        originalPoints: 100,
        createdAtMs: nowMs - 60 * MS_PER_DAY,
      })
    );
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-recent',
        targetId: 't3_recent',
        originalPoints: 3,
        createdAtMs: nowMs - 10 * MS_PER_DAY,
      })
    );

    await expect(
      repo.recalculateActiveTotalForKeys(
        ['id:t2_user'],
        'id:t2_user',
        fastDecayConfig,
        nowMs,
        'testsub'
      )
    ).resolves.toBe(3);
    expect(store.zRangeCalls.some((call) => call.stop === -1)).toBe(false);
  });

  it('continues recalculating past a full index page with a missing entry', async () => {
    const { repo, store } = createRepo();
    const readBatches = vi.spyOn(store, 'mGet');
    for (let index = 0; index < 101; index += 1) {
      await seedEntry(
        store,
        buildEntry({
          entryId: `entry-${index}`,
          createdAtMs: nowMs - index,
          originalPoints: 1,
        })
      );
    }
    await store.zAdd('user:id:t2_user:ledger', {
      member: 'missing-entry',
      score: nowMs + 1,
    });

    await expect(
      repo.recalculateActiveTotalForKeys(
        ['id:t2_user'],
        'id:t2_user',
        DEFAULT_CONFIG,
        nowMs,
        'testsub'
      )
    ).resolves.toBe(101);
    await expect(
      repo.getCachedActiveTotal('id:t2_user', DEFAULT_CONFIG, nowMs)
    ).resolves.toBe(101);
    expect(readBatches.mock.calls.map(([keys]) => keys.length)).toEqual([100, 2]);
  });

  it('keeps History ranks after the active-total scan reaches the decay cutoff', async () => {
    const { repo, store } = createRepo();
    const readBatches = vi.spyOn(store, 'mGet');
    const expiredAtMs = nowMs - 60 * MS_PER_DAY;
    const config = { ...DEFAULT_CONFIG, decayAmount: 100 };
    await seedEntry(
      store,
      buildEntry({ entryId: 'recent', originalPoints: 3 })
    );
    for (let index = 0; index < 100; index += 1) {
      await seedEntry(
        store,
        buildEntry({
          entryId: `foreign-${index}`,
          subredditName: 'othersub',
          createdAtMs: expiredAtMs - index,
        })
      );
    }
    await store.zAdd('user:id:t2_user:ledger', {
      member: 'missing-entry',
      score: expiredAtMs - 100,
    });
    await seedEntry(
      store,
      buildEntry({
        entryId: 'reversed',
        status: 'reversed',
        createdAtMs: expiredAtMs - 101,
      })
    );
    await seedEntry(
      store,
      buildEntry({ entryId: 'expired', createdAtMs: expiredAtMs - 102 })
    );

    await expect(
      repo.getUserLedgerView('id:t2_user', 'testsub', config, nowMs, {
        pageSize: 2,
        includeNextOffset: true,
      })
    ).resolves.toMatchObject({
      activeTotal: 3,
      entries: [{ entryId: 'recent' }, { entryId: 'reversed' }],
      nextOffset: 103,
    });
    expect(readBatches.mock.calls.map(([keys]) => keys.length)).toEqual([
      100, 3, 1,
    ]);
    await expect(
      repo.getHistoryPage({ userKey: 'id:t2_user' }, 103, 2, 'testsub')
    ).resolves.toMatchObject({
      entries: [{ entryId: 'expired' }],
      nextOffset: null,
    });
  });

  it('does not look for another compact row after scoring and the view are complete', async () => {
    const { repo, store } = createRepo();
    const readBatches = vi.spyOn(store, 'mGet');
    const expiredAtMs = nowMs - 60 * MS_PER_DAY;
    for (let index = 0; index <= 100; index += 1) {
      await seedEntry(
        store,
        buildEntry({
          entryId: `entry-${index}`,
          createdAtMs: expiredAtMs - index,
          subredditName: index === 0 || index === 100 ? 'testsub' : 'othersub',
        })
      );
    }

    await expect(
      repo.getUserLedgerView(
        'id:t2_user',
        'testsub',
        { ...DEFAULT_CONFIG, decayAmount: 100 },
        nowMs,
        { pageSize: 1, includeNextOffset: false }
      )
    ).resolves.toMatchObject({
      activeTotal: 0,
      entries: [{ entryId: 'entry-0' }],
      nextOffset: null,
    });
    expect(readBatches.mock.calls.map(([keys]) => keys.length)).toEqual([100]);
  });

  it('keeps the calculated total when writing its cache fails', async () => {
    const { repo, store } = createRepo();
    const entry = buildEntry({ originalPoints: 3 });
    await repo.saveFormNonce(buildNonce());
    const readBatches = vi.spyOn(store, 'mGet');
    const set = store.set.bind(store);
    vi.spyOn(store, 'set').mockImplementation(async (key, value, options) => {
      if (key === 'user:id:t2_user:active_total') {
        throw new Error('cache unavailable');
      }
      return set(key, value, options);
    });

    await expect(
      repo.createLedgerEntry({
        entry,
        formNonce: entry.formNonce,
        nowMs,
        submittedAtMs: nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toMatchObject({ status: 'created', activeTotal: 3 });
    expect(
      readBatches.mock.calls.filter(([keys]) =>
        keys[0]?.startsWith('ledger_entry:')
      )
    ).toHaveLength(1);
    await expect(repo.getLedgerEntry(entry.entryId)).resolves.not.toBeNull();
    await expect(
      repo.getCachedActiveTotal(entry.userKey, DEFAULT_CONFIG, nowMs)
    ).resolves.toBeNull();
  });

  it('does not reuse the ledger version after cleanup and a new warning', async () => {
    const { repo, store } = createRepo();
    const old = nowMs - 400 * MS_PER_DAY;
    store.nowMs = old;
    const entry = buildEntry({ createdAtMs: old });
    await repo.saveFormNonce(
      buildNonce({ createdAtMs: old, expiresAtMs: old + 600_000 })
    );
    await repo.createLedgerEntry({
      entry,
      formNonce: entry.formNonce,
      nowMs: old,
      submittedAtMs: old,
      config: DEFAULT_CONFIG,
    });
    const versionKey = 'user:id:t2_user:ledger_version';
    const firstVersion = await store.get(versionKey);

    store.nowMs = nowMs;
    await repo.cleanupLedger({
      getConfig: () => DEFAULT_CONFIG,
      maxEntries: 10,
      nowMs,
      retentionDays: 365,
      subredditName: 'testsub',
    });
    const next = buildEntry({ entryId: 'entry-new', targetId: 't3_new' });
    await repo.saveFormNonce(buildNonce({ targetId: next.targetId }));
    await expect(
      repo.createLedgerEntry({
        entry: next,
        formNonce: next.formNonce,
        nowMs,
        submittedAtMs: nowMs,
        config: DEFAULT_CONFIG,
      })
    ).resolves.toMatchObject({ status: 'created', activeTotal: 1 });
    expect(await store.get(versionKey)).not.toEqual(firstVersion);
  });

  it('retries active-total recalculation when the ledger changes mid-read', async () => {
    const store = new MutatingLedgerRedisStore();
    const repo = new LedgerRepository(store);
    await seedEntry(
      store,
      buildEntry({
        entryId: 'entry-first',
        targetId: 't3_first',
        originalPoints: 1,
        createdAtMs: nowMs,
      })
    );
    store.mutation = async () => {
      await seedEntry(
        store,
        buildEntry({
          entryId: 'entry-second',
          targetId: 't3_second',
          originalPoints: 2,
          createdAtMs: nowMs + 1,
        })
      );
      await store.set('user:id:t2_user:ledger_version', '1');
    };

    await expect(
      repo.recalculateActiveTotalForKeys(
        ['id:t2_user'],
        'id:t2_user',
        DEFAULT_CONFIG,
        nowMs,
        'testsub'
      )
    ).resolves.toBe(3);
    await expect(
      repo.getCachedActiveTotal('id:t2_user', DEFAULT_CONFIG, nowMs)
    ).resolves.toBe(3);
  });

  it('rejects ledger entries from future schema versions', async () => {
    const { repo, store } = createRepo();
    const entry = buildEntry();
    await store.set(
      `ledger_entry:${entry.entryId}`,
      JSON.stringify({ ...entry, schemaVersion: 2 })
    );

    await expect(repo.getLedgerEntry(entry.entryId)).rejects.toThrow(
      'Unsupported StrikeLedger schema version 2.'
    );
  });

  it('keeps action labels available for side-effect rendering callers', () => {
    expect(ACTION_LABELS.warn_remove).toBe('Warn and remove');
  });
});
