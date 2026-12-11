import type { TargetKind } from './domain';
import type { RedisStore } from './redisStore';
import {
  trackedUsersKey,
  userViewContextIndexKey,
  viewContextKey,
} from './userIdentityIndexes';

export const DASHBOARD_CONTEXT_TTL_MS = 15 * 60 * 1000;

export type DashboardView = 'history' | 'profile' | 'settings';

export type DashboardPostRecord = {
  postId: string;
  subredditName: string;
  createdAtMs: number;
  updatedAtMs: number;
};

export type ViewContextRecord = {
  token: string;
  targetId: string;
  targetKind: TargetKind;
  subredditName: string;
  userKey?: string;
  createdAtMs: number;
  expiresAtMs: number;
  authorId?: string;
  authorName?: string;
};

export type DashboardBootstrapRecord = {
  view: DashboardView;
  subredditName: string;
  moderatorUsername: string;
  createdAtMs: number;
  expiresAtMs: number;
  contextToken?: string;
};

const dashboardPostKey = 'dashboard_post_id';
const dashboardPostCreationKey = 'dashboard_post_creation';
const DASHBOARD_POST_CREATION_WAIT_MS = 60_000;

type DashboardPostCreation = { token: string; startedAtMs: number };

type DashboardPostCreationDecision =
  | { status: 'busy' }
  | { status: 'claimed' | 'recover'; attempt: DashboardPostCreation };
const dashboardBootstrapKey = (
  subredditName: string,
  moderatorUsername: string
): string =>
  `dashboard_bootstrap:${subredditName.toLowerCase()}:${moderatorUsername.toLowerCase()}`;

const parseJson = <T>(raw: string | null): T | null =>
  raw === null ? null : (JSON.parse(raw) as T);

const readDashboardPostCreation = (
  raw: string | null
): DashboardPostCreation | null => {
  const attempt = raw?.startsWith('{')
    ? parseJson<DashboardPostCreation>(raw)
    : null;
  return attempt &&
    typeof attempt.token === 'string' &&
    attempt.token &&
    Number.isSafeInteger(attempt.startedAtMs)
    ? attempt
    : null;
};

const isExpired = (record: { expiresAtMs?: number }): boolean =>
  record.expiresAtMs !== undefined && record.expiresAtMs <= Date.now();

export const createExpiringTimes = (
  nowMs: number
): Pick<ViewContextRecord, 'createdAtMs' | 'expiresAtMs'> => ({
  createdAtMs: nowMs,
  expiresAtMs: nowMs + DASHBOARD_CONTEXT_TTL_MS,
});

const getViewContextUserKey = (record: ViewContextRecord): string | null => {
  if (record.userKey?.trim()) {
    return record.userKey.trim();
  }

  return record.authorId?.trim() ? `id:${record.authorId.trim()}` : null;
};

const getViewContextAuthorId = (record: ViewContextRecord): string | null =>
  record.authorId?.trim() || null;

export class DashboardRepository {
  constructor(private readonly store: RedisStore) {}

  async saveDashboardPost(record: DashboardPostRecord): Promise<void> {
    await this.store.set(dashboardPostKey, JSON.stringify(record));
  }

  async getDashboardPost(
    subredditName: string
  ): Promise<DashboardPostRecord | null> {
    const record = parseJson<DashboardPostRecord>(
      await this.store.get(dashboardPostKey)
    );

    if (!record) {
      return null;
    }

    return record.subredditName.toLowerCase() === subredditName.toLowerCase()
      ? record
      : null;
  }

  async clearDashboardPost(postId: string): Promise<void> {
    await this.store.runTransaction([dashboardPostKey], async () => {
      const record = parseJson<DashboardPostRecord>(
        await this.store.get(dashboardPostKey)
      );
      if (record?.postId === postId) {
        await this.store.del(dashboardPostKey);
      }
    });
  }

  async claimDashboardPostCreation(
    subredditName: string,
    nowMs = Date.now(),
    checkedAttempt?: string
  ): Promise<DashboardPostCreationDecision> {
    return this.store.runTransaction(
      [dashboardPostKey, dashboardPostCreationKey],
      async () => {
        if (await this.getDashboardPost(subredditName)) {
          return { status: 'busy' };
        }
        const raw = await this.store.get(dashboardPostCreationKey);
        const previous = readDashboardPostCreation(raw);
        // Older versions stored a short-lived string claim.
        if (
          raw &&
          (!previous || nowMs < previous.startedAtMs + DASHBOARD_POST_CREATION_WAIT_MS)
        ) {
          return { status: 'busy' };
        }
        if (previous && previous.token !== checkedAttempt) {
          return { status: 'recover', attempt: previous };
        }
        const attempt = { token: crypto.randomUUID(), startedAtMs: nowMs };
        await this.store.set(dashboardPostCreationKey, JSON.stringify(attempt));
        return { status: 'claimed', attempt };
      }
    );
  }

  async completeDashboardPostCreation(
    record: DashboardPostRecord,
    claim: string
  ): Promise<void> {
    const finalize = () =>
      this.store.runTransaction(
        [dashboardPostKey, dashboardPostCreationKey],
        async () => {
          const attempt = readDashboardPostCreation(
            await this.store.get(dashboardPostCreationKey)
          );
          if (attempt?.token !== claim) {
            const existing = await this.getDashboardPost(record.subredditName);
            return existing?.postId === record.postId;
          }
          await this.saveDashboardPost(record);
          await this.store.del(dashboardPostCreationKey);
          return true;
        }
      );
    const saved = await finalize().catch(() => finalize());
    if (!saved) {
      throw new Error('StrikeLedger dashboard creation claim is unavailable.');
    }
  }

  async saveViewContext(record: ViewContextRecord): Promise<void> {
    const recordKey = viewContextKey(record.token);
    const userKey = getViewContextUserKey(record);
    const authorId = getViewContextAuthorId(record);
    const indexKey = userKey ? userViewContextIndexKey(userKey) : null;
    const watchedKeys = [
      recordKey,
      ...(indexKey ? [indexKey] : []),
      ...(authorId ? [trackedUsersKey()] : []),
    ];
    await this.store.runTransaction(watchedKeys, async () => {
      await this.store.set(recordKey, JSON.stringify(record), {
        expiresAtMs: record.expiresAtMs,
      });
      if (indexKey) {
        await this.store.zAdd(indexKey, {
          member: record.token,
          score: record.expiresAtMs,
        });
      }

      if (
        authorId &&
        (await this.store.zScore(trackedUsersKey(), authorId)) === null
      ) {
        await this.store.zAdd(trackedUsersKey(), {
          member: authorId,
          score: record.createdAtMs,
        });
      }
    });
  }

  async getViewContext(token: string): Promise<ViewContextRecord | null> {
    const key = viewContextKey(token);
    const record = parseJson<ViewContextRecord>(await this.store.get(key));
    if (!record) {
      return null;
    }

    if (isExpired(record)) {
      await this.store.del(key);
      return null;
    }

    return record;
  }

  async saveDashboardBootstrap(
    record: DashboardBootstrapRecord
  ): Promise<void> {
    await this.store.set(
      dashboardBootstrapKey(record.subredditName, record.moderatorUsername),
      JSON.stringify(record),
      { expiresAtMs: record.expiresAtMs }
    );
  }

  async getDashboardBootstrap(
    subredditName: string,
    moderatorUsername: string
  ): Promise<DashboardBootstrapRecord | null> {
    const key = dashboardBootstrapKey(subredditName, moderatorUsername);
    const record = parseJson<DashboardBootstrapRecord>(await this.store.get(key));
    return record && !isExpired(record) ? record : null;
  }

  async consumeDashboardBootstrap(
    subredditName: string,
    moderatorUsername: string,
    expectedToken?: string
  ): Promise<DashboardBootstrapRecord | null> {
    const key = dashboardBootstrapKey(subredditName, moderatorUsername);
    return this.store.runTransaction([key], async () => {
      const record = parseJson<DashboardBootstrapRecord>(
        await this.store.get(key)
      );
      if (expectedToken && record?.contextToken !== expectedToken) {
        return null;
      }
      if (record) {
        await this.store.del(key);
      }
      return record && !isExpired(record) ? record : null;
    });
  }
}
