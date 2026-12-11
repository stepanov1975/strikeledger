import { describe, expect, it, vi } from 'vitest';
import { ConfigRepository } from './configRepository';
import { EMPTY_SIDE_EFFECTS, SCHEMA_VERSION, type LedgerEntry } from './domain';
import { normalizeLedgerCleanupOptions, runLedgerCleanup } from './ledgerCleanup';
import { LedgerRepository } from './ledgerRepository';
import { FakeRedisStore } from './redisStore';
import { MS_PER_DAY } from './scoring';

describe('ledger cleanup options', () => {
  it('uses a larger bounded automatic cleanup batch', () => {
    expect(normalizeLedgerCleanupOptions()).toEqual({
      retentionDays: 365,
      maxEntries: 2000,
      maxRuntimeMs: 10_000,
    });
  });

  it('caps requested cleanup batches', () => {
    expect(
      normalizeLedgerCleanupOptions({
        retentionDays: 90,
        maxEntries: 999_999,
        maxRuntimeMs: 999_999,
      })
    ).toEqual({
      retentionDays: 90,
      maxEntries: 5000,
      maxRuntimeMs: 30_000,
    });
  });
});

it('keeps a strike that becomes active when decay settings change during cleanup', async () => {
  const store = new FakeRedisStore();
  const ledgerRepository = new LedgerRepository(store);
  let decayIntervalDays = 30;
  const configRepository = new ConfigRepository(store, {
    getAll: async <T extends object>() => ({ decayIntervalDays }) as T,
  });
  const nowMs = Date.UTC(2026, 10, 21);
  const entry: LedgerEntry = {
    schemaVersion: SCHEMA_VERSION,
    entryId: 'entry-1',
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
    originalPoints: 12,
    moderatorUsername: 'mod-a',
    createdAtMs: nowMs - 365 * MS_PER_DAY,
    status: 'succeeded',
    duplicateKey: 'duplicate',
    moderatorRetryKey: 'retry',
    idempotencyInputs: {},
    formNonce: 'nonce-1',
    sideEffects: { ...EMPTY_SIDE_EFFECTS },
  };
  await store.set(`ledger_entry:${entry.entryId}`, JSON.stringify(entry));
  await store.zAdd('ledger:testsub:entries', {
    member: entry.entryId,
    score: entry.createdAtMs,
  });
  const range = store.zRange.bind(store);
  vi.spyOn(store, 'zRange').mockImplementation(async (...args) => {
    const result = await range(...args);
    if (args[0] === 'ledger:testsub:entries') {
      decayIntervalDays = 36;
    }
    return result;
  });

  await expect(
    runLedgerCleanup({ subredditName: 'testsub', configRepository, ledgerRepository, nowMs })
  ).resolves.toMatchObject({ scanned: 1, deleted: 0 });
  await expect(ledgerRepository.getLedgerEntry(entry.entryId)).resolves.toEqual(entry);
});
