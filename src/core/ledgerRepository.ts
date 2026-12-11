import { DEFAULT_CONFIG, MAX_POINT_VALUE } from './config';
import { configKey } from './configRepository';
import type {
  LedgerEntry,
  SideEffects,
  StrikeLedgerConfig,
  TargetKind,
} from './domain';
import {
  EMPTY_SIDE_EFFECTS,
  SCHEMA_VERSION as CURRENT_SCHEMA_VERSION,
  STRIKE_ACTIONS,
} from './domain';
import {
  compareIndexedEntries,
  findHistoryCursorOffset,
  type HistoryCursor,
} from './historyCursor';
import {
  RETRY_WINDOW_MS,
  getDuplicateClaimKey,
  getRetryClaimKey,
} from './idempotency';
import { logError } from './logging';
import {
  isRedisTransactionConflictError,
  RedisTransactionConflictError,
  type RedisStore,
} from './redisStore';
import {
  MS_PER_DAY,
  calculateActivePoints,
  getDecayIntervalMs,
  recalculateActiveTotal as calculateActiveTotalFromEntries,
} from './scoring';
import {
  accountDeletionNoticeOffsetKey,
  confirmedAccountDeletionKey,
  formNonceKey,
  trackedUsersKey,
  userFormNonceIndexKey,
  userViewContextIndexKey,
  viewContextKey,
} from './userIdentityIndexes';

export type FormNonceRecord = {
  nonce: string;
  targetId: string;
  targetKind: TargetKind;
  subredditName: string;
  userKey?: string;
  authorId: string;
  authorName?: string;
  action: LedgerEntry['action'];
  ruleOptions?: { value: string; label: string }[];
  moderatorUsername: string;
  createdAtMs: number;
  expiresAtMs: number;
  consumedAtMs?: number;
  entryId?: string;
};

export type CreateLedgerEntryRequest = {
  entry: LedgerEntry;
  formNonce: string;
  submittedAtMs: number;
  nowMs: number;
  config: StrikeLedgerConfig;
};

type LedgerSubmissionContext = {
  formNonce: string;
  targetId: string;
  targetKind: TargetKind;
  subredditName: string;
  action: LedgerEntry['action'];
  ruleId: string;
  moderatorUsername: string;
  submittedAtMs: number;
  nowMs: number;
};

export type ExistingLedgerSubmissionRequest = LedgerSubmissionContext & {
  getConfig: () => Promise<StrikeLedgerConfig>;
};

export type CreateLedgerEntryResult =
  | {
      status: 'created' | 'idempotent';
      entry: LedgerEntry;
      activeTotal: number | null;
    }
  | { status: 'write_unconfirmed' }
  | {
      status: 'duplicate';
      existingEntry: LedgerEntry;
    }
  | {
      status: 'blocked';
      reason:
        | 'nonce_missing'
        | 'nonce_expired'
        | 'nonce_context_mismatch'
        | 'nonce_consumed_without_entry'
        | 'target_deleted'
        | 'config_revision_changed'
        | 'transaction_conflict';
    };

export type ExistingLedgerSubmissionResult =
  | {
      status: 'none';
    }
  | {
      status: 'idempotent';
      entry: LedgerEntry;
      activeTotal: number | null;
    }
  | Extract<CreateLedgerEntryResult, { status: 'duplicate' }>
  | Extract<CreateLedgerEntryResult, { status: 'blocked' }>;

type ResolvedLedgerSubmission =
  | { status: 'ready'; nonce: FormNonceRecord }
  | {
      status: 'idempotent';
      entry: LedgerEntry;
    }
  | Extract<CreateLedgerEntryResult, { status: 'duplicate' | 'blocked' }>;

type CreateLedgerEntryTransactionResult =
  | {
      status: 'created';
      entry: LedgerEntry;
    }
  | Exclude<ResolvedLedgerSubmission, { status: 'ready' }>;

export type ReverseLedgerEntryRequest = {
  entryId: string;
  reversedAtMs: number;
  reversedBy: string;
  reversalReason: string;
  reversalNote?: string;
  addNativeModNote?: boolean;
  userKeys?: string[];
  cacheUserKey?: string;
  config: StrikeLedgerConfig;
  nowMs: number;
};

export type ReverseLedgerEntryResult =
  | {
      status: 'reversed' | 'already_reversed';
      entry: LedgerEntry;
      activeTotal: number | null;
    }
  | { status: 'not_found' }
  | { status: 'enforcement_in_progress' };

export type CleanupLedgerRequest = {
  subredditName: string;
  getConfig: () => StrikeLedgerConfig | Promise<StrikeLedgerConfig>;
  nowMs: number;
  retentionDays: number;
  maxEntries: number;
  maxRuntimeMs?: number;
  getNowMs?: () => number;
};

export type CleanupLedgerResult = {
  scanned: number;
  deleted: number;
  stoppedEarly?: true;
};

export type DeleteUserLedgerResult = {
  scanned: number;
  deleted: number;
  remaining: number;
};

export type CleanupTrackedUserTransientIdentityResult = {
  scanned: number;
  remaining: number;
};

export type MarkTargetDeletedRequest = {
  targetId: string;
  targetKind: TargetKind;
  subredditName?: string;
  deletedAtMs: number;
  maxEntries?: number;
  maxRuntimeMs?: number;
  getNowMs?: () => number;
};

export type MarkTargetDeletedResult = {
  scanned: number;
  updated: number;
  remaining: number;
  stoppedEarly?: true;
};

export type ContinueTargetDeletedScrubRequest = {
  nowMs: number;
  maxTargets: number;
  maxEntriesPerTarget: number;
  maxRuntimeMs?: number;
  getNowMs?: () => number;
};

export type ContinueTargetDeletedScrubResult = {
  targets: number;
  scanned: number;
  updated: number;
  remainingTargets: number;
  stoppedEarly?: true;
};

type TargetDeleteScrubRecord = {
  targetId: string;
  targetKind: TargetKind;
  subredditName?: string;
  deletedAtMs: number;
  cursor: number;
  sourceIndex?: number;
  updatedAtMs: number;
};

type MarkTargetDeletedEntryResult =
  | 'missing'
  | 'unreadable'
  | 'unrelated'
  | 'unchanged'
  | 'updated';

type ReverseLedgerEntryTransactionResult =
  | {
      status: 'reversed';
      entry: LedgerEntry;
    }
  | {
      status: 'already_reversed';
      entry: LedgerEntry;
    }
  | { status: 'not_found' }
  | { status: 'enforcement_in_progress' };

type CachedActiveTotal = {
  total: number;
  decayAmount: number;
  decayIntervalDays: number;
  expiresAtMs: number;
};

type LedgerPage = {
  entries: LedgerEntry[];
  nextOffset: number | null;
  incomplete?: true;
};

type LedgerPageOptions = {
  pageSize: number;
  includeNextOffset: boolean;
};

const parseJson = <T>(raw: string | null): T | null =>
  raw === null ? null : (JSON.parse(raw) as T);

type StoredLedgerEntry =
  | { status: 'missing' }
  | { status: 'unreadable' }
  | { status: 'unsupported'; version: number }
  | { status: 'valid'; entry: LedgerEntry };

type LedgerEntrySlot = LedgerEntry | null | 'unreadable';

const isReadableEntry = (slot: LedgerEntrySlot): slot is LedgerEntry =>
  slot !== null && slot !== 'unreadable';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sideEffectStatuses = [
  'pending',
  'skipped',
  'succeeded',
  'failed',
  'unconfirmed',
];
const sideEffectFields = Object.keys(EMPTY_SIDE_EFFECTS);
const ledgerStatuses = ['pending', 'succeeded', 'partial', 'reversed'];
const ledgerTextFields = [
  'subredditName',
  'userId',
  'username',
  'userKey',
  'targetId',
  'targetPermalink',
  'ruleId',
  'ruleLabel',
  'moderatorUsername',
  'duplicateKey',
  'moderatorRetryKey',
  'formNonce',
];

const decodeLedgerEntry = (
  raw: string | null,
  entryId: string
): StoredLedgerEntry => {
  if (raw === null) {
    return { status: 'missing' };
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { status: 'unreadable' };
  }
  if (!isRecord(value)) {
    return { status: 'unreadable' };
  }
  if (
    typeof value.schemaVersion === 'number' &&
    value.schemaVersion !== CURRENT_SCHEMA_VERSION
  ) {
    return { status: 'unsupported', version: value.schemaVersion };
  }

  const { sideEffects } = value;
  if (
    value.schemaVersion !== CURRENT_SCHEMA_VERSION ||
    value.entryId !== entryId ||
    !ledgerTextFields.every((field) => typeof value[field] === 'string') ||
    (value.targetKind !== 'post' && value.targetKind !== 'comment') ||
    (value.targetPostId !== undefined && typeof value.targetPostId !== 'string') ||
    !STRIKE_ACTIONS.some((action) => action === value.action) ||
    !ledgerStatuses.some((status) => status === value.status) ||
    typeof value.publicCommentOverrideUsed !== 'boolean' ||
    !Number.isFinite(value.createdAtMs) ||
    !Number.isSafeInteger(value.originalPoints) ||
    (value.reversedAtMs !== undefined && !Number.isFinite(value.reversedAtMs)) ||
    !isRecord(value.idempotencyInputs) ||
    !isRecord(sideEffects) ||
    !sideEffectFields.every((field) =>
      sideEffectStatuses.some((status) => status === sideEffects[field])
    )
  ) {
    return { status: 'unreadable' };
  }

  return { status: 'valid', entry: value as LedgerEntry };
};

const parseLedgerEntry = (
  raw: string | null,
  entryId: string
): LedgerEntry | null => {
  const result = decodeLedgerEntry(raw, entryId);
  switch (result.status) {
    case 'missing':
      return null;
    case 'valid':
      return result.entry;
    case 'unsupported':
      throw new Error(`Unsupported StrikeLedger schema version ${result.version}.`);
    case 'unreadable':
      throw new Error('Stored StrikeLedger entry is invalid.');
  }
};

const ledgerEntryKey = (entryId: string): string => `ledger_entry:${entryId}`;
const userLedgerKey = (userKey: string): string => `user:${userKey}:ledger`;
const targetEntriesKey = (targetId: string): string =>
  `target:${targetId}:entries`;
const scrubbedTargetEntriesKey = (targetId: string): string =>
  `target:${targetId}:scrubbed_entries`;
const postEntriesKey = (postId: string): string => `post:${postId}:entries`;
const activeTotalKey = (userKey: string): string =>
  `user:${userKey}:active_total`;
const userLedgerVersionKey = (userKey: string): string =>
  `user:${userKey}:ledger_version`;
const ledgerEntriesKey = (subredditName: string): string =>
  `ledger:${subredditName.trim().toLowerCase()}:entries`;
const cleanupCursorKey = (subredditName: string): string =>
  `ledger:${subredditName.trim().toLowerCase()}:cleanup_cursor`;
const targetDeleteScrubPendingKey = (): string => 'target_delete_scrub:pending';
const targetDeleteScrubRecordKey = (
  targetKind: TargetKind,
  targetId: string
): string => `target_delete_scrub:${targetKind}:${targetId}`;
const targetDeletedKey = (targetId: string): string =>
  `target:${targetId}:deleted`;
const targetHistoryVersionKey = (targetId: string): string =>
  `target:${targetId}:history_version`;
const LEDGER_READ_BATCH_SIZE = 100;
const ACTIVE_TOTAL_RECALC_ATTEMPTS = 3;
const HISTORY_READ_ATTEMPTS = 3;
const TARGET_HISTORY_VERSION_TTL_MS = 5 * 60 * 1000;
const ACTIVE_TOTAL_CACHE_TTL_MS = 366 * MS_PER_DAY;
const TARGET_DELETE_SCRUB_PAGE_SIZE = 200;
// Keep the marker beyond the lifetime of any in-flight enforcement request.
const TARGET_DELETE_MARKER_TTL_MS = 60 * 60 * 1000;
const ACCOUNT_DELETION_PURGE_PREFIX = 'purge:';
// Devvit Web requests run for at most 30 seconds. Allow for clock skew.
const ENFORCEMENT_STALE_AFTER_MS = 60_000;

export const isEnforcementInProgress = (
  entry: Pick<LedgerEntry, 'status' | 'createdAtMs'>,
  nowMs: number
): boolean =>
  entry.status === 'pending' &&
  nowMs < entry.createdAtMs + ENFORCEMENT_STALE_AFTER_MS;

export const canFinishReversalDelivery = (entry: LedgerEntry): boolean =>
  entry.status === 'reversed' &&
  entry.reversalSideEffectsStartedAtMs === null &&
  (entry.sideEffects.reversalModNote === 'pending' ||
    entry.sideEffects.reversalUserNotice === 'pending');

export const getDisplayedSideEffects = (
  entry: LedgerEntry,
  nowMs: number
): SideEffects => {
  const startedAtMs =
    entry.reversalSideEffectsStartedAtMs ?? entry.reversedAtMs;
  if (
    entry.status !== 'reversed' ||
    entry.reversalSideEffectsStartedAtMs === null ||
    (startedAtMs !== undefined &&
      nowMs < startedAtMs + ENFORCEMENT_STALE_AFTER_MS)
  ) {
    return entry.sideEffects;
  }
  const { reversalModNote, reversalUserNotice } = entry.sideEffects;
  return {
    ...entry.sideEffects,
    reversalModNote:
      reversalModNote === 'pending' ? 'unconfirmed' : reversalModNote,
    reversalUserNotice:
      reversalUserNotice === 'pending' ? 'unconfirmed' : reversalUserNotice,
  };
};

const uniqueUserKeys = (userKeys: string[]): string[] =>
  Array.from(new Set(userKeys.map((userKey) => userKey.trim()).filter(Boolean)));

const getLedgerEntryUserKeys = (entry: LedgerEntry): string[] => {
  return uniqueUserKeys([entry.userKey]);
};

const getLedgerEntryPostIds = (entry: LedgerEntry): string[] =>
  uniqueUserKeys([
    ...(entry.targetPostId ? [entry.targetPostId] : []),
    ...(entry.targetKind === 'post' ? [entry.targetId] : []),
  ]);

const getLedgerEntrySecondaryIndexKeys = (entry: LedgerEntry): string[] => [
  targetEntriesKey(entry.targetId),
  ...getLedgerEntryPostIds(entry).map(postEntriesKey),
  ledgerEntriesKey(entry.subredditName),
];

const getEntryDeletionKeys = (entry: LedgerEntry): string[] =>
  uniqueUserKeys([entry.targetId, ...getLedgerEntryPostIds(entry)]).map(
    targetDeletedKey
  );

const ledgerVersionsEqual = (
  left: Map<string, string | null>,
  right: Map<string, string | null>
): boolean => {
  if (left.size !== right.size) {
    return false;
  }

  for (const [key, version] of left) {
    if (right.get(key) !== version) {
      return false;
    }
  }

  return true;
};

const isEntryForSubreddit = (
  entry: LedgerEntry,
  subredditName: string
): boolean =>
  entry.subredditName.toLowerCase() === subredditName.trim().toLowerCase();

const isEntryRelatedToDeletedTarget = (
  entry: LedgerEntry,
  request: MarkTargetDeletedRequest
): boolean => {
  if (
    request.subredditName !== undefined &&
    !isEntryForSubreddit(entry, request.subredditName)
  ) {
    return false;
  }

  if (request.targetKind === 'comment') {
    return entry.targetKind === 'comment' && entry.targetId === request.targetId;
  }

  return (
    (entry.targetKind === 'post' && entry.targetId === request.targetId) ||
    entry.targetPostId === request.targetId
  );
};

const userKeyFromUserId = (userId: string): string => `id:${userId.trim()}`;

const getFormNonceUserKey = (record: FormNonceRecord): string =>
  record.userKey?.trim() || userKeyFromUserId(record.authorId);

const getSubmissionKeys = (request: LedgerSubmissionContext) => ({
  nonceKey: formNonceKey(request.formNonce),
  duplicateClaimKey: getDuplicateClaimKey(request),
  retryClaimKey: getRetryClaimKey(request),
  previousRetryClaimKey: getRetryClaimKey({
    ...request,
    submittedAtMs: request.submittedAtMs - RETRY_WINDOW_MS,
  }),
});

type SubmissionKeys = ReturnType<typeof getSubmissionKeys>;

const getLedgerEntryRetryClaimKey = (entry: LedgerEntry): string => {
  const submittedAtMs =
    typeof entry.idempotencyInputs.submittedAtMs === 'number'
      ? entry.idempotencyInputs.submittedAtMs
      : entry.createdAtMs;

  return getRetryClaimKey({
    targetId: entry.targetId,
    action: entry.action,
    ruleId: entry.ruleId,
    moderatorUsername: entry.moderatorUsername,
    submittedAtMs,
  });
};

const compareEntriesNewestFirst = (
  left: LedgerEntry,
  right: LedgerEntry
): number => {
  if (left.createdAtMs !== right.createdAtMs) {
    return right.createdAtMs - left.createdAtMs;
  }

  return right.entryId.localeCompare(left.entryId);
};

const getCleanupRetentionTimestampMs = (entry: LedgerEntry): number =>
  entry.status === 'reversed' && entry.reversedAtMs !== undefined
    ? entry.reversedAtMs
    : entry.createdAtMs;

const isTerminalReversalSideEffect = (
  status: SideEffects['reversalModNote']
): boolean => status === 'succeeded' || status === 'skipped';

const mergeReversalSideEffect = (
  current: SideEffects['reversalModNote'],
  checkpoint: SideEffects['reversalModNote']
): SideEffects['reversalModNote'] =>
  isTerminalReversalSideEffect(current) ? current : checkpoint;

const mergeCheckpointSideEffects = (
  current: LedgerEntry,
  checkpoint: LedgerEntry
): SideEffects => {
  if (checkpoint.status === 'reversed') {
    return {
      ...current.sideEffects,
      reversalModNote:
        current.status === 'reversed'
          ? mergeReversalSideEffect(
              current.sideEffects.reversalModNote,
              checkpoint.sideEffects.reversalModNote
            )
          : checkpoint.sideEffects.reversalModNote,
      reversalUserNotice:
        current.status === 'reversed'
          ? mergeReversalSideEffect(
              current.sideEffects.reversalUserNotice,
              checkpoint.sideEffects.reversalUserNotice
            )
          : checkpoint.sideEffects.reversalUserNotice,
    };
  }

  if (current.status === 'reversed') {
    return {
      ...checkpoint.sideEffects,
      reversalModNote: current.sideEffects.reversalModNote,
      reversalUserNotice: current.sideEffects.reversalUserNotice,
    };
  }

  return checkpoint.sideEffects;
};

const getActiveEntryCutoffMs = (
  config: StrikeLedgerConfig,
  nowMs: number
): number | null => {
  if (config.decayAmount <= 0) {
    return null;
  }

  const maxActiveIntervals = Math.ceil(MAX_POINT_VALUE / config.decayAmount);
  return nowMs - maxActiveIntervals * getDecayIntervalMs(config);
};

const parseCleanupCursor = (raw: string | null): number => {
  const cursor = Number(raw);
  return Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
};

export class LedgerRepository {
  constructor(private readonly store: RedisStore) {}

  async saveFormNonce(record: FormNonceRecord): Promise<void> {
    const recordKey = formNonceKey(record.nonce);
    const indexKey = userFormNonceIndexKey(getFormNonceUserKey(record));
    await this.store.runTransaction(
      [recordKey, indexKey, trackedUsersKey()],
      async () => {
        await this.store.set(recordKey, JSON.stringify(record), {
          expiresAtMs: record.expiresAtMs,
        });
        await this.store.zAdd(indexKey, {
          member: record.nonce,
          score: record.expiresAtMs,
        });
        await this.addTrackedUserIfMissing(record.authorId, record.createdAtMs);
      }
    );
  }

  async getFormNonce(nonce: string): Promise<FormNonceRecord | null> {
    return parseJson<FormNonceRecord>(
      await this.store.get(formNonceKey(nonce))
    );
  }

  async getLedgerEntry(entryId: string): Promise<LedgerEntry | null> {
    return parseLedgerEntry(await this.store.get(ledgerEntryKey(entryId)), entryId);
  }

  async updateLedgerEntrySideEffects(
    checkpoint: LedgerEntry
  ): Promise<LedgerEntry | null> {
    return this.store.runTransaction(
      [ledgerEntryKey(checkpoint.entryId)],
      async (): Promise<LedgerEntry | null> => {
        const current = await this.getLedgerEntry(checkpoint.entryId);
        if (!current) {
          return null;
        }

        const sideEffects = mergeCheckpointSideEffects(current, checkpoint);
        const updated: LedgerEntry = {
          ...current,
          status:
            current.status === 'reversed' ? current.status : checkpoint.status,
          sideEffects,
          ...(checkpoint.publicCommentId !== undefined
            ? { publicCommentId: checkpoint.publicCommentId }
            : {}),
          ...(checkpoint.publicCorrectionCommentId !== undefined
            ? {
                publicCorrectionCommentId: checkpoint.publicCorrectionCommentId,
              }
            : {}),
          ...(checkpoint.modNoteId !== undefined
            ? { modNoteId: checkpoint.modNoteId }
            : {}),
          ...(checkpoint.userNoticeId !== undefined
            ? { userNoticeId: checkpoint.userNoticeId }
            : {}),
          ...(checkpoint.reversalModNoteId !== undefined
            ? { reversalModNoteId: checkpoint.reversalModNoteId }
            : {}),
          ...(checkpoint.reversalUserNoticeId !== undefined
            ? { reversalUserNoticeId: checkpoint.reversalUserNoticeId }
            : {}),
        };

        await this.store.set(
          ledgerEntryKey(updated.entryId),
          JSON.stringify(updated)
        );
        return updated;
      }
    );
  }

  async getUserLedger(userKey: string): Promise<LedgerEntry[]> {
    return this.getUserLedgerPage(userKey, 0, -1);
  }

  async getUserLedgerForKeys(
    userKeys: string[],
    subredditName?: string
  ): Promise<LedgerEntry[]> {
    return this.getUserLedgerPageForKeys(userKeys, 0, -1, subredditName);
  }

  async getUserLedgerPage(
    userKey: string,
    offset: number,
    limit: number
  ): Promise<LedgerEntry[]> {
    const page = await this.getUserLedgerPageSlots(userKey, offset, limit);
    return page.filter(isReadableEntry);
  }

  async getUserLedgerPreview(
    userKey: string,
    subredditName: string,
    limit: number
  ): Promise<{
    entries: LedgerEntry[];
    hasMoreEntries: boolean;
    incomplete?: true;
  }> {
    const slots = await this.getUserLedgerPageSlots(userKey, 0, limit + 1);
    return {
      entries: slots
        .filter(isReadableEntry)
        .filter((entry) => isEntryForSubreddit(entry, subredditName))
        .slice(0, limit),
      hasMoreEntries: slots.length > limit,
      ...(slots.includes('unreadable') ? { incomplete: true } : {}),
    };
  }

  private async getUserLedgerPageSlots(
    userKey: string,
    offset: number,
    limit: number
  ): Promise<LedgerEntrySlot[]> {
    if (limit === 0) {
      return [];
    }

    const stop = limit < 0 ? -1 : offset + limit - 1;
    const entryIds = await this.store.zRange(
      userLedgerKey(userKey),
      offset,
      stop,
      {
        reverse: true,
      }
    );
    // History offsets and page lengths count index members, including missing entries.
    return this.getLedgerEntrySlots(entryIds);
  }

  async getAccountDeletionNoticePage(
    userId: string,
    limit: number
  ): Promise<{
    noticeIds: string[];
    cursor: string | null;
    offset: number;
    nextOffset: number;
  }> {
    const cursor = await this.store.get(accountDeletionNoticeOffsetKey(userId));
    // Older cursors contain only the entry offset.
    const [entryOffset, lastCheckedNotice] = cursor?.split(':', 2) ?? [];
    const offset = parseCleanupCursor(entryOffset ?? null);
    const userKey = userKeyFromUserId(userId);
    const entryIds = await this.store.zRange(
      userLedgerKey(userKey),
      offset,
      offset + limit,
      { reverse: true }
    );
    const entries = await this.getLedgerEntrySlots(entryIds.slice(0, limit));
    const noticeIds = new Set<string>();
    for (const entry of entries) {
      if (
        !isReadableEntry(entry) ||
        entry.userId !== userId ||
        entry.userKey !== userKey
      ) {
        continue;
      }
      for (const noticeId of [entry.userNoticeId, entry.reversalUserNoticeId]) {
        if (typeof noticeId === 'string' && noticeId.trim()) {
          noticeIds.add(noticeId);
        }
      }
    }
    const notices = [...noticeIds];
    const start = lastCheckedNotice ? notices.indexOf(lastCheckedNotice) + 1 : 0;
    return {
      noticeIds: notices.slice(start),
      cursor,
      offset,
      nextOffset: entryIds.length > limit ? offset + limit : 0,
    };
  }

  async isAccountDeletionConfirmed(userId: string): Promise<boolean> {
    return Boolean(await this.store.get(confirmedAccountDeletionKey(userId)));
  }

  async confirmTrackedAccountDeletion(userId: string): Promise<boolean> {
    const trackedKey = trackedUsersKey();
    const confirmationKey = confirmedAccountDeletionKey(userId);
    return this.store.runTransaction([trackedKey, confirmationKey], async () => {
      if ((await this.store.zScore(trackedKey, userId)) === null) {
        return false;
      }
      if (!(await this.store.get(confirmationKey))) {
        await this.store.set(confirmationKey, '1');
      }
      return true;
    });
  }

  async updateAccountDeletionNoticeCursor(
    userId: string,
    currentCursor: string | null,
    nextCursor: string | null
  ): Promise<void> {
    const offsetKey = accountDeletionNoticeOffsetKey(userId);
    const trackedKey = trackedUsersKey();
    await this.store.runTransaction([trackedKey, offsetKey], async () => {
      if ((await this.store.get(offsetKey)) !== currentCursor) {
        return;
      }
      if (nextCursor === null) {
        await this.store.del(offsetKey);
      } else if ((await this.store.zScore(trackedKey, userId)) !== null) {
        await this.store.set(offsetKey, nextCursor);
      }
    });
  }

  private async getLedgerEntriesById(
    entryIds: string[]
  ): Promise<LedgerEntry[]> {
    const entries = await this.getLedgerEntrySlots(entryIds);
    return entries.filter(isReadableEntry);
  }

  private async getLedgerEntrySlots(
    entryIds: string[]
  ): Promise<LedgerEntrySlot[]> {
    const entries: LedgerEntrySlot[] = [];
    for (
      let offset = 0;
      offset < entryIds.length;
      offset += LEDGER_READ_BATCH_SIZE
    ) {
      const batch = entryIds.slice(offset, offset + LEDGER_READ_BATCH_SIZE);
      const results = await this.store.mGet(batch.map(ledgerEntryKey));
      for (const [index, entryId] of batch.entries()) {
        // Devvit MGET also reports empty strings as null.
        const raw = results[index];
        const stored =
          raw == null
            ? await this.readStoredLedgerEntry(entryId)
            : decodeLedgerEntry(raw, entryId);
        if (stored.status === 'valid') {
          entries.push(stored.entry);
        } else if (stored.status === 'missing') {
          entries.push(null);
        } else {
          logError('ledger.read.entry_unreadable', { entryId });
          entries.push('unreadable');
        }
      }
    }
    return entries;
  }

  async getHistoryPage(
    scope: { userKey: string } | { targetId: string },
    continuation: number | HistoryCursor,
    pageSize: number,
    subredditName: string
  ): Promise<LedgerPage> {
    const readPage = (offset: number) =>
      this.readHistoryPage(offset, pageSize, subredditName, (rank, size) =>
        'userKey' in scope
          ? this.getUserLedgerPageSlots(scope.userKey, rank, size)
          : this.getTargetLedgerPageSlots(scope.targetId, rank, size)
      );
    if ('userKey' in scope && typeof continuation === 'number') {
      return readPage(continuation);
    }

    const versionKey =
      'userKey' in scope
        ? userLedgerVersionKey(scope.userKey)
        : targetHistoryVersionKey(scope.targetId);
    const indexKeys =
      'userKey' in scope
        ? [userLedgerKey(scope.userKey)]
        : [
            targetEntriesKey(scope.targetId),
            scrubbedTargetEntriesKey(scope.targetId),
          ];
    // Retry if writes changed the index while locating or reading the page.
    for (let attempt = 0; attempt < HISTORY_READ_ATTEMPTS; attempt += 1) {
      const version = await this.store.get(versionKey);
      let offset: number;
      if (typeof continuation === 'number') {
        offset = continuation;
      } else {
        const offsets = await Promise.all(
          indexKeys.map((key) => findHistoryCursorOffset(this.store, key, continuation))
        );
        offset = offsets.reduce((total, rank) => total + rank, 0);
      }
      const page = await readPage(offset);
      if ((await this.store.get(versionKey)) === version) {
        return page;
      }
    }

    throw new RedisTransactionConflictError();
  }

  private async readHistoryPage(
    offset: number,
    pageSize: number,
    subredditName: string,
    getPageSlots: (rank: number, size: number) => Promise<LedgerEntrySlot[]>
  ): Promise<LedgerPage> {
    const entries: LedgerEntry[] = [];
    let incomplete = false;
    // Advance by raw index rank so filtered rows cannot end pagination early.
    for (let rank = offset; ; rank += pageSize + 1) {
      const page = await getPageSlots(rank, pageSize + 1);
      for (const [index, entry] of page.entries()) {
        if (entry === 'unreadable') {
          incomplete = true;
        } else if (entry && isEntryForSubreddit(entry, subredditName)) {
          if (entries.length === pageSize) {
            return {
              entries,
              nextOffset: rank + index,
              ...(incomplete ? { incomplete: true } : {}),
            };
          }
          entries.push(entry);
        }
      }
      if (page.length <= pageSize) {
        return {
          entries,
          nextOffset: null,
          ...(incomplete ? { incomplete: true } : {}),
        };
      }
    }
  }

  private async getTargetLedgerPageSlots(
    targetId: string,
    offset: number,
    limit: number
  ): Promise<LedgerEntrySlot[]> {
    const leftKey = targetEntriesKey(targetId);
    const rightKey = scrubbedTargetEntriesKey(targetId);
    const read = (key: string, start: number, stop: number) =>
      this.store.zRangeWithScores(key, start, stop, { reverse: true });
    // Split the requested rank between the two sorted indexes by comparing
    // the neighbors of each candidate partition. Deletion moves rows between them.
    let low = 0;
    let high = offset;
    let leftStart = 0;
    let rightStart = 0;
    let previousMember: string | undefined;
    while (offset > 0) {
      if (low > high) {
        return [];
      }
      const leftCount = low + Math.floor((high - low) / 2);
      const rightCount = offset - leftCount;
      const [left, right] = await Promise.all([
        read(leftKey, Math.max(0, leftCount - 1), leftCount),
        read(rightKey, Math.max(0, rightCount - 1), rightCount),
      ]);
      const leftPrevious = leftCount ? left[0] : undefined;
      const rightPrevious = rightCount ? right[0] : undefined;
      const leftNext = left[leftCount ? 1 : 0];
      const rightNext = right[rightCount ? 1 : 0];
      if (
        (leftCount && !leftPrevious) ||
        (leftPrevious &&
          rightNext &&
          compareIndexedEntries(leftPrevious, rightNext) > 0)
      ) {
        high = leftCount - 1;
      } else if (
        (rightCount && !rightPrevious) ||
        (rightPrevious &&
          leftNext &&
          compareIndexedEntries(rightPrevious, leftNext) > 0)
      ) {
        low = leftCount + 1;
      } else {
        leftStart = leftCount;
        rightStart = rightCount;
        previousMember =
          leftPrevious &&
          (!rightPrevious ||
            compareIndexedEntries(leftPrevious, rightPrevious) > 0)
            ? leftPrevious.member
            : rightPrevious?.member;
        break;
      }
    }

    const [left, right] = await Promise.all([
      read(leftKey, leftStart, leftStart + limit - 1),
      read(rightKey, rightStart, rightStart + limit - 1),
    ]);
    const entryIds = [...left, ...right]
      .sort(compareIndexedEntries)
      .slice(0, limit)
      .map(({ member }) => member);
    const entries = await this.getLedgerEntrySlots(entryIds);
    // Both indexes use the entry creation time, so duplicate members are adjacent.
    return entries.map((entry, index) =>
      entryIds[index] === (index === 0 ? previousMember : entryIds[index - 1])
        ? null
        : entry
    );
  }

  async getUserLedgerPageForKeys(
    userKeys: string[],
    offset: number,
    limit: number,
    subredditName?: string
  ): Promise<LedgerEntry[]> {
    if (limit === 0) {
      return [];
    }

    const uniqueKeys = uniqueUserKeys(userKeys);
    const entriesById = new Map<string, LedgerEntry>();
    if (limit >= 0) {
      if (subredditName === undefined) {
        const perKeyLimit = Math.max(0, offset) + limit;
        for (const userKey of uniqueKeys) {
          for (const entry of await this.getUserLedgerPage(
            userKey,
            0,
            perKeyLimit
          )) {
            entriesById.set(entry.entryId, entry);
          }
        }

        const entries = Array.from(entriesById.values()).sort(
          compareEntriesNewestFirst
        );
        return entries.slice(offset, offset + limit);
      }

      const scopedSubredditName = subredditName;
      const perKeyScopedLimit = Math.max(0, offset) + limit;
      const pageSize = Math.max(
        25,
        Math.min(LEDGER_READ_BATCH_SIZE, perKeyScopedLimit)
      );
      for (const userKey of uniqueKeys) {
        let readOffset = 0;
        let scopedEntryCount = 0;
        while (scopedEntryCount < perKeyScopedLimit) {
          const entryIds = await this.store.zRange(
            userLedgerKey(userKey),
            readOffset,
            readOffset + pageSize - 1,
            { reverse: true }
          );
          for (const entry of await this.getLedgerEntriesById(entryIds)) {
            if (isEntryForSubreddit(entry, scopedSubredditName)) {
              scopedEntryCount += 1;
              entriesById.set(entry.entryId, entry);
            }
          }

          if (entryIds.length < pageSize) {
            break;
          }

          readOffset += pageSize;
        }
      }

      const entries = Array.from(entriesById.values()).sort(
        compareEntriesNewestFirst
      );
      return entries.slice(offset, offset + limit);
    }

    for (const userKey of uniqueKeys) {
      for (const entry of await this.getUserLedger(userKey)) {
        entriesById.set(entry.entryId, entry);
      }
    }

    const entries = Array.from(entriesById.values()).sort(
      compareEntriesNewestFirst
    );
    const scopedEntries =
      subredditName === undefined
        ? entries
        : entries.filter((entry) => isEntryForSubreddit(entry, subredditName));
    return limit < 0
      ? scopedEntries.slice(offset)
      : scopedEntries.slice(offset, offset + limit);
  }

  async getCachedActiveTotal(
    userKey: string,
    config: StrikeLedgerConfig,
    nowMs: number
  ): Promise<number | null> {
    const raw = await this.store.get(activeTotalKey(userKey));
    // Previous releases stored a bare number without a decay boundary.
    if (!raw?.startsWith('{')) {
      return null;
    }

    let cache: CachedActiveTotal | null;
    try {
      cache = parseJson<CachedActiveTotal>(raw);
    } catch {
      return null;
    }
    if (
      !cache ||
      !Number.isSafeInteger(cache.total) ||
      cache.total < 0 ||
      !Number.isFinite(cache.expiresAtMs) ||
      cache.expiresAtMs <= nowMs ||
      cache.decayAmount !== config.decayAmount ||
      cache.decayIntervalDays !== config.decayIntervalDays
    ) {
      return null;
    }
    return cache.total;
  }

  async resolveExistingLedgerSubmission(
    request: ExistingLedgerSubmissionRequest
  ): Promise<ExistingLedgerSubmissionResult> {
    const keys = getSubmissionKeys(request);
    let result: ResolvedLedgerSubmission;
    try {
      result = await this.store.runTransaction(Object.values(keys), () =>
        this.resolveSubmission(request, keys)
      );
    } catch (error) {
      if (isRedisTransactionConflictError(error)) {
        return { status: 'blocked', reason: 'transaction_conflict' };
      }

      throw error;
    }

    if (result.status === 'idempotent') {
      return {
        ...result,
        activeTotal: await this.getPostCommitActiveTotal(
          result.entry,
          request.getConfig,
          request.nowMs
        ),
      };
    }

    return result.status === 'ready' ? { status: 'none' } : result;
  }

  async createLedgerEntry(
    request: CreateLedgerEntryRequest
  ): Promise<CreateLedgerEntryResult> {
    const { entry, config, ...requestFields } = request;
    const submission = {
      ...requestFields,
      targetId: entry.targetId,
      targetKind: entry.targetKind,
      subredditName: entry.subredditName,
      action: entry.action,
      ruleId: entry.ruleId,
      moderatorUsername: entry.moderatorUsername,
    };
    const keys = getSubmissionKeys(submission);
    const guardKeys = [configKey, ...getEntryDeletionKeys(entry)];

    let result: CreateLedgerEntryTransactionResult;
    try {
      result = await this.store.runTransaction(
        [...Object.values(keys), ledgerEntryKey(entry.entryId), ...guardKeys],
        async (): Promise<CreateLedgerEntryTransactionResult> => {
          const decision = await this.resolveSubmission(submission, keys, entry);
          if (decision.status !== 'ready') {
            return decision;
          }

          const [rawConfig, ...deletionMarkers] = await this.store.mGet(guardKeys);
          if (deletionMarkers.some((marker) => marker !== null)) {
            return { status: 'blocked', reason: 'target_deleted' };
          }
          const storedRevision =
            rawConfig === null
              ? DEFAULT_CONFIG.revision
              : parseJson<Pick<StrikeLedgerConfig, 'revision'>>(rawConfig ?? null)
                  ?.revision;
          if (storedRevision !== config.revision) {
            return { status: 'blocked', reason: 'config_revision_changed' };
          }

          await this.writePendingEntry(request, decision.nonce, keys);

          return { status: 'created', entry };
        }
      );
    } catch (error) {
      if (isRedisTransactionConflictError(error)) {
        return { status: 'blocked', reason: 'transaction_conflict' };
      }

      logError(
        'ledger.create.write_unconfirmed',
        { entryId: entry.entryId, subredditName: entry.subredditName },
        error
      );
      return { status: 'write_unconfirmed' };
    }

    if (result.status === 'created' || result.status === 'idempotent') {
      return {
        ...result,
        activeTotal: await this.getPostCommitActiveTotal(
          result.entry,
          () => config,
          request.nowMs
        ),
      };
    }

    return result;
  }

  async reverseLedgerEntry(
    request: ReverseLedgerEntryRequest
  ): Promise<ReverseLedgerEntryResult> {
    const currentEntry = await this.getLedgerEntry(request.entryId);
    const result = await this.store.runTransaction(
      this.getReverseWatchedKeys(request.entryId, currentEntry),
      async (): Promise<ReverseLedgerEntryTransactionResult> => {
        const entry = await this.getLedgerEntry(request.entryId);
        if (!entry) {
          return { status: 'not_found' };
        }

        if (entry.status === 'reversed') {
          return {
            status: 'already_reversed',
            entry,
          };
        }

        if (isEnforcementInProgress(entry, request.nowMs)) {
          return { status: 'enforcement_in_progress' };
        }

        const duplicateClaimKey = getDuplicateClaimKey({
          targetId: entry.targetId,
          action: entry.action,
          ruleId: entry.ruleId,
        });
        const claimedEntryId = await this.store.get(duplicateClaimKey);
        const reversedEntry: LedgerEntry = {
          ...entry,
          status: 'reversed',
          reversalSideEffectsStartedAtMs: null,
          sideEffects: {
            ...entry.sideEffects,
            reversalModNote:
              request.config.nativeModNotesEnabled &&
              request.config.reversalNativeModNotesEnabled &&
              request.addNativeModNote !== false
                ? 'pending'
                : 'skipped',
            reversalUserNotice: request.config.userNoticesEnabled
              ? 'pending'
              : 'skipped',
          },
          reversedAtMs: request.reversedAtMs,
          reversedBy: request.reversedBy,
          reversalReason: request.reversalReason,
          ...(request.reversalNote !== undefined
            ? { reversalNote: request.reversalNote }
            : {}),
        };

        await this.store.set(
          ledgerEntryKey(reversedEntry.entryId),
          JSON.stringify(reversedEntry)
        );
        await this.bumpUserLedgerVersions([
          ...getLedgerEntryUserKeys(reversedEntry),
          ...(request.userKeys ?? []),
        ]);
        if (claimedEntryId === reversedEntry.entryId) {
          await this.store.del(duplicateClaimKey);
        }

        return { status: 'reversed', entry: reversedEntry };
      }
    );

    if (result.status === 'reversed' || result.status === 'already_reversed') {
      const userKeys = uniqueUserKeys([
        ...getLedgerEntryUserKeys(result.entry),
        ...(request.userKeys ?? []),
      ]);
      return {
        ...result,
        activeTotal: await this.getPostCommitActiveTotal(
          result.entry,
          () => request.config,
          request.nowMs,
          userKeys,
          request.cacheUserKey
        ),
      };
    }

    return result;
  }

  private async getPostCommitActiveTotal(
    entry: LedgerEntry,
    getConfig: () => StrikeLedgerConfig | Promise<StrikeLedgerConfig>,
    nowMs: number,
    userKeys = getLedgerEntryUserKeys(entry),
    cacheUserKey = entry.userKey
  ): Promise<number | null> {
    try {
      const config = await getConfig();
      return await this.recalculateActiveTotalForKeys(
        userKeys,
        cacheUserKey,
        config,
        nowMs,
        entry.subredditName
      );
    } catch (error) {
      logError(
        'ledger.active_total_post_commit_read_failed',
        { entryId: entry.entryId, subredditName: entry.subredditName },
        error
      );
      return null;
    }
  }

  async claimReversalDelivery(
    entryId: string,
    moderatorUsername: string
  ): Promise<LedgerEntry | null> {
    const key = ledgerEntryKey(entryId);
    return this.store.runTransaction([key], async () => {
      const entry = await this.getLedgerEntry(entryId);
      if (!entry || !canFinishReversalDelivery(entry)) {
        return null;
      }
      const claimed = {
        ...entry,
        reversalSideEffectsStartedAtMs: Date.now(),
        reversalSideEffectsStartedBy: moderatorUsername,
      };
      await this.store.set(key, JSON.stringify(claimed));
      return claimed;
    });
  }

  private async readStoredLedgerEntry(
    entryId: string
  ): Promise<StoredLedgerEntry> {
    try {
      return decodeLedgerEntry(
        await this.store.get(ledgerEntryKey(entryId)),
        entryId
      );
    } catch {
      // A failed read cannot establish that the record is missing.
      return { status: 'unreadable' };
    }
  }

  async cleanupLedger(
    request: CleanupLedgerRequest
  ): Promise<CleanupLedgerResult> {
    const maxEntries = Math.max(0, request.maxEntries);
    if (maxEntries === 0) {
      return { scanned: 0, deleted: 0 };
    }
    const getNowMs = request.getNowMs ?? Date.now;
    const maxRuntimeMs =
      request.maxRuntimeMs !== undefined
        ? Math.max(0, request.maxRuntimeMs)
        : undefined;
    const startedAtMs = getNowMs();

    const cutoffMs =
      request.nowMs - request.retentionDays * 24 * 60 * 60 * 1000;
    const configAtStart = await request.getConfig();
    const isPastRetention = (entry: LedgerEntry): boolean =>
      isEntryForSubreddit(entry, request.subredditName) &&
      getCleanupRetentionTimestampMs(entry) <= cutoffMs;
    const isIndependentOfDecay = (entry: LedgerEntry): boolean =>
      entry.status === 'reversed' ||
      entry.reversedAtMs !== undefined ||
      entry.originalPoints === 0;
    const canDelete = async (entry: LedgerEntry): Promise<boolean> =>
      isPastRetention(entry) &&
      (isIndependentOfDecay(entry) ||
        calculateActivePoints(
          entry,
          await request.getConfig(),
          request.nowMs
        ) <= 0);
    const ledgerIndexKey = ledgerEntriesKey(request.subredditName);
    const cursorKey = cleanupCursorKey(request.subredditName);
    let cursor = parseCleanupCursor(await this.store.get(cursorKey));
    let entryIds = await this.store.zRange(
      ledgerIndexKey,
      cursor,
      cursor + maxEntries - 1
    );
    if (entryIds.length === 0 && cursor > 0) {
      cursor = 0;
      entryIds = await this.store.zRange(ledgerIndexKey, 0, maxEntries - 1);
    }

    let scanned = 0;
    let deleted = 0;
    let removedFromPage = 0;
    let stoppedEarly = false;
    let batch: (string | null)[] = [];

    for (const [index, entryId] of entryIds.entries()) {
      if (
        maxRuntimeMs !== undefined &&
        getNowMs() - startedAtMs >= maxRuntimeMs
      ) {
        stoppedEarly = true;
        break;
      }

      const batchOffset = index % LEDGER_READ_BATCH_SIZE;
      if (batchOffset === 0) {
        batch = await this.store.mGet(
          entryIds.slice(index, index + LEDGER_READ_BATCH_SIZE).map(ledgerEntryKey)
        );
      }

      scanned += 1;
      // The Devvit SDK also reports blank strings as null in MGET.
      const raw = batch[batchOffset];
      const stored =
        raw == null
          ? await this.readStoredLedgerEntry(entryId)
          : decodeLedgerEntry(raw, entryId);
      if (stored.status === 'missing') {
        await this.store.zRem(ledgerIndexKey, [entryId]);
        removedFromPage += 1;
        continue;
      }

      if (stored.status !== 'valid') {
        logError('ledger.cleanup.entry_unreadable', {
          entryId,
          subredditName: request.subredditName,
        });
        continue;
      }

      const { entry } = stored;
      if (!isEntryForSubreddit(entry, request.subredditName)) {
        continue;
      }

      if (
        !isPastRetention(entry) ||
        calculateActivePoints(entry, configAtStart, request.nowMs) > 0
      ) {
        await this.restoreScrubbedCommentHistory(entry);
        continue;
      }

      if (await this.deleteLedgerEntry(entry, canDelete)) {
        deleted += 1;
        removedFromPage += 1;
      }
    }

    const nextCursor = stoppedEarly
      ? Math.max(0, cursor + scanned - removedFromPage)
      : entryIds.length < maxEntries
        ? 0
        : Math.max(0, cursor + scanned - removedFromPage);
    await this.store.set(cursorKey, String(nextCursor));

    return { scanned, deleted, ...(stoppedEarly ? { stoppedEarly } : {}) };
  }

  async getTrackedUserIdsForAccountCheck(
    nowMs: number,
    maxUsers: number,
    minCheckIntervalMs: number
  ): Promise<string[]> {
    const max = Math.max(0, maxUsers);
    if (max === 0) {
      return [];
    }

    const dueAtMs = nowMs - Math.max(0, minCheckIntervalMs);
    const userIds = await this.store.zRange(trackedUsersKey(), 0, dueAtMs, {
      by: 'score',
      limit: { offset: 0, count: max },
    });
    return userIds;
  }

  async markTrackedUserChecked(
    userId: string,
    checkedAtMs: number
  ): Promise<void> {
    await this.updateTrackedUserCheckScore(userId, checkedAtMs);
  }

  async markTrackedUserRetrySoon(
    userId: string,
    nowMs: number,
    minCheckIntervalMs: number
  ): Promise<void> {
    await this.updateTrackedUserCheckScore(
      userId,
      nowMs - Math.max(0, minCheckIntervalMs) + 1
    );
  }

  private async updateTrackedUserCheckScore(
    userId: string,
    score: number
  ): Promise<void> {
    const key = trackedUsersKey();
    await this.store.runTransaction([key], async () => {
      const currentScore = await this.store.zScore(key, userId);
      if (currentScore !== null && currentScore < score) {
        await this.store.zAdd(key, { member: userId, score });
      }
    });
  }

  async deleteUserLedgerByUserId(
    userId: string,
    maxEntries: number,
    isTimeUp: () => boolean = () => false
  ): Promise<DeleteUserLedgerResult> {
    const trimmedUserId = userId.trim();
    const userKey = userKeyFromUserId(trimmedUserId);
    const max = Math.max(0, maxEntries);
    if (!trimmedUserId || max === 0) {
      const remaining = await this.finalizeDeletedUserIfComplete(
        trimmedUserId,
        userKey
      );
      return { scanned: 0, deleted: 0, remaining };
    }

    const transientScanned = await this.deleteTransientUserIdentity(
      userKey,
      max,
      isTimeUp
    );
    const entryBudget = Math.max(0, max - transientScanned);
    const indexKey = userLedgerKey(userKey);
    const confirmationKey = confirmedAccountDeletionKey(trimmedUserId);
    const confirmation =
      entryBudget > 0 && !isTimeUp()
        ? await this.store.get(confirmationKey)
        : null;
    // Older confirmation markers are '1'. Notice lookup has its own cursor.
    const offset = confirmation?.startsWith(ACCOUNT_DELETION_PURGE_PREFIX)
      ? parseCleanupCursor(confirmation.slice(ACCOUNT_DELETION_PURGE_PREFIX.length))
      : 0;
    const entryIds =
      entryBudget > 0 && !isTimeUp()
        ? await this.store.zRange(indexKey, offset, offset + entryBudget - 1)
        : null;
    let scanned = transientScanned;
    let deleted = 0;
    let removedFromPage = 0;
    const belongsToUser = (entry: LedgerEntry): boolean =>
      entry.userId === trimmedUserId && entry.userKey === userKey;
    for (const entryId of entryIds ?? []) {
      if (isTimeUp()) {
        break;
      }
      scanned += 1;
      const stored = await this.readStoredLedgerEntry(entryId);
      if (stored.status === 'missing') {
        await this.store.zRem(indexKey, [entryId]);
        removedFromPage += 1;
        continue;
      }
      if (stored.status !== 'valid' || !belongsToUser(stored.entry)) {
        logError('ledger.account_deletion.entry_unverified', { entryId });
        continue;
      }

      if (await this.deleteLedgerEntry(stored.entry, belongsToUser)) {
        deleted += 1;
        removedFromPage += 1;
      }
    }

    if (confirmation && entryIds !== null) {
      const scannedEntries = scanned - transientScanned;
      const nextOffset =
        scannedEntries === entryIds.length && entryIds.length < entryBudget
          ? 0
          : offset + scannedEntries - removedFromPage;
      if (nextOffset !== offset) {
        await this.store.runTransaction([confirmationKey], async () => {
          if ((await this.store.get(confirmationKey)) === confirmation) {
            await this.store.set(
              confirmationKey,
              `${ACCOUNT_DELETION_PURGE_PREFIX}${nextOffset}`
            );
          }
        });
      }
    }

    return {
      scanned,
      deleted,
      remaining: isTimeUp()
        ? 1
        : await this.finalizeDeletedUserIfComplete(trimmedUserId, userKey),
    };
  }

  async cleanupTrackedUserTransientIdentity(
    userId: string,
    nowMs: number,
    maxItems: number,
    isTimeUp: () => boolean = () => false
  ): Promise<CleanupTrackedUserTransientIdentityResult> {
    const trimmedUserId = userId.trim();
    const userKey = userKeyFromUserId(trimmedUserId);
    const scanned = await this.deleteExpiredTransientUserIdentity(
      userKey,
      nowMs,
      Math.max(0, maxItems),
      isTimeUp
    );
    return {
      scanned,
      remaining: isTimeUp()
        ? 1
        : await this.finalizeDeletedUserIfComplete(trimmedUserId, userKey),
    };
  }

  async markTargetDeleted(
    request: MarkTargetDeletedRequest
  ): Promise<MarkTargetDeletedResult> {
    const targetKey = targetEntriesKey(request.targetId);
    const sourceKeys =
      request.targetKind === 'post'
        ? [postEntriesKey(request.targetId), targetKey]
        : [targetKey];
    const recordKey = targetDeleteScrubRecordKey(
      request.targetKind,
      request.targetId
    );
    const maxEntries = Math.max(
      1,
      request.maxEntries ?? TARGET_DELETE_SCRUB_PAGE_SIZE
    );
    const maxRuntimeMs =
      request.maxRuntimeMs === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(0, request.maxRuntimeMs);
    const getNowMs = request.getNowMs ?? Date.now;
    const startedAtMs = getNowMs();
    const runtimeExceeded = (): boolean =>
      getNowMs() - startedAtMs >= maxRuntimeMs;
    let scanned = 0;
    let updated = 0;
    let stoppedEarly = false;

    const record = await this.saveTargetDeleteScrubContinuation(recordKey, {
      targetId: request.targetId,
      targetKind: request.targetKind,
      ...(request.subredditName !== undefined
        ? { subredditName: request.subredditName }
        : {}),
      deletedAtMs: request.deletedAtMs,
      cursor: 0,
      updatedAtMs: startedAtMs,
    });
    const firstSourceIndex = record.sourceIndex ?? 0;
    let sourceIndex = firstSourceIndex;
    let cursor = record.cursor;
    let budget = maxEntries;
    for (const sourceKey of sourceKeys.slice(firstSourceIndex)) {
      if (budget <= 0) {
        break;
      }
      if (sourceIndex !== firstSourceIndex && runtimeExceeded()) {
        stoppedEarly = true;
        break;
      }
      const pageLimit = budget;
      const pageEntryIds = await this.store.zRange(
        sourceKey,
        cursor,
        cursor + pageLimit - 1
      );
      for (const entryId of pageEntryIds) {
        if (runtimeExceeded()) {
          stoppedEarly = true;
          break;
        }
        budget -= 1;
        const result = await this.markTargetDeletedEntry(
          entryId,
          record,
          sourceKeys
        );
        if (result !== 'missing' && result !== 'unrelated') {
          scanned += 1;
        }
        if (result === 'updated') {
          updated += 1;
        }
        // Processed memberships are removed, so only preserved rows advance rank.
        if (result === 'unreadable') {
          cursor += 1;
        }
      }
      if (stoppedEarly) {
        break;
      }
      if (pageEntryIds.length < pageLimit) {
        sourceIndex += 1;
        cursor = 0;
      }
    }
    if (sourceIndex === sourceKeys.length) {
      sourceIndex = 0;
    }

    const remaining = await this.checkpointTargetDeleteScrub(
      recordKey,
      sourceKeys,
      record,
      { sourceIndex, cursor },
      stoppedEarly
    );

    return {
      scanned,
      updated,
      remaining,
      ...(stoppedEarly ? { stoppedEarly } : {}),
    };
  }

  async continueTargetDeletedScrub(
    request: ContinueTargetDeletedScrubRequest
  ): Promise<ContinueTargetDeletedScrubResult> {
    const maxTargets = Math.max(0, request.maxTargets);
    const maxEntriesPerTarget = Math.max(1, request.maxEntriesPerTarget);
    const maxRuntimeMs =
      request.maxRuntimeMs === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(0, request.maxRuntimeMs);
    const getNowMs = request.getNowMs ?? Date.now;
    const startedAtMs = getNowMs();
    let targets = 0;
    let scanned = 0;
    let updated = 0;
    let stoppedEarly = false;
    const getRemainingRuntimeMs = (): number =>
      maxRuntimeMs === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : Math.max(0, maxRuntimeMs - (getNowMs() - startedAtMs));

    const recordKeys =
      maxTargets > 0
        ? await this.store.zRange(
            targetDeleteScrubPendingKey(),
            0,
            maxTargets - 1
          )
        : [];

    for (const recordKey of recordKeys) {
      const remainingRuntimeMs = getRemainingRuntimeMs();
      if (remainingRuntimeMs <= 0) {
        stoppedEarly = true;
        break;
      }

      const record = parseJson<TargetDeleteScrubRecord>(
        await this.store.get(recordKey)
      );
      if (!record) {
        await this.store.runTransaction([recordKey], async () => {
          if ((await this.store.get(recordKey)) === null) {
            await this.store.zRem(targetDeleteScrubPendingKey(), [recordKey]);
          }
        });
        continue;
      }

      const result = await this.markTargetDeleted({
        targetId: record.targetId,
        targetKind: record.targetKind,
        ...(record.subredditName !== undefined
          ? { subredditName: record.subredditName }
          : {}),
        deletedAtMs: record.deletedAtMs,
        maxEntries: maxEntriesPerTarget,
        maxRuntimeMs: remainingRuntimeMs,
        getNowMs,
      });
      targets += 1;
      scanned += result.scanned;
      updated += result.updated;
      if (result.stoppedEarly) {
        stoppedEarly = true;
        break;
      }
    }

    const remainingTargets = (
      await this.store.zRange(targetDeleteScrubPendingKey(), 0, 0)
    ).length;
    return {
      targets,
      scanned,
      updated,
      remainingTargets,
      ...(stoppedEarly ? { stoppedEarly } : {}),
    };
  }

  async recalculateActiveTotalForKeys(
    userKeys: string[],
    cacheUserKey: string,
    config: StrikeLedgerConfig,
    nowMs: number,
    subredditName?: string
  ): Promise<number | null> {
    const { activeTotal } = await this.recalculateLedgerView(
      userKeys,
      cacheUserKey,
      config,
      nowMs,
      subredditName
    );
    return activeTotal;
  }

  async getUserLedgerView(
    userKey: string,
    subredditName: string,
    config: StrikeLedgerConfig,
    nowMs: number,
    page: LedgerPageOptions
  ): Promise<LedgerPage & { activeTotal: number | null }> {
    return this.recalculateLedgerView(
      [userKey],
      userKey,
      config,
      nowMs,
      subredditName,
      page
    );
  }

  private async recalculateLedgerView(
    userKeys: string[],
    cacheUserKey: string,
    config: StrikeLedgerConfig,
    nowMs: number,
    subredditName?: string,
    pageOptions?: LedgerPageOptions
  ): Promise<LedgerPage & { activeTotal: number | null }> {
    const sourceUserKeys = uniqueUserKeys([...userKeys, cacheUserKey]);
    for (let attempt = 0; attempt < ACTIVE_TOTAL_RECALC_ATTEMPTS; attempt += 1) {
      const beforeVersions = await this.getUserLedgerVersions(sourceUserKeys);
      const { activeEntries, activeTotalIncomplete, ...page } =
        await this.readLedgerView(
          sourceUserKeys,
          config,
          nowMs,
          subredditName,
          pageOptions
        );
      const afterVersions = await this.getUserLedgerVersions(sourceUserKeys);
      if (!ledgerVersionsEqual(beforeVersions, afterVersions)) {
        continue;
      }

      const activeTotal = activeTotalIncomplete
        ? null
        : calculateActiveTotalFromEntries(activeEntries, config, nowMs);
      let cache: CachedActiveTotal | null = null;
      if (activeTotal !== null) {
        const intervalMs = getDecayIntervalMs(config);
        let expiresAtMs = nowMs + ACTIVE_TOTAL_CACHE_TTL_MS;
        for (const entry of activeEntries) {
          if (calculateActivePoints(entry, config, nowMs) > 0) {
            const ageMs = Math.max(0, nowMs - entry.createdAtMs);
            const nextStep = Math.floor(ageMs / intervalMs) + 1;
            expiresAtMs = Math.min(
              expiresAtMs,
              entry.createdAtMs + nextStep * intervalMs
            );
          }
        }
        cache = {
          total: activeTotal,
          decayAmount: config.decayAmount,
          decayIntervalDays: config.decayIntervalDays,
          expiresAtMs,
        };
      }
      try {
        if (
          await this.cacheActiveTotalIfLedgerStable(
            cacheUserKey,
            cache,
            sourceUserKeys,
            afterVersions
          )
        ) {
          return { ...page, activeTotal };
        }
      } catch (error) {
        logError(
          'ledger.active_total_cache_failed',
          { userKey: cacheUserKey, activeTotal },
          error
        );
        if (!isRedisTransactionConflictError(error)) {
          return { ...page, activeTotal };
        }
      }
    }

    const { activeEntries, activeTotalIncomplete, ...page } =
      await this.readLedgerView(
        sourceUserKeys,
        config,
        nowMs,
        subredditName,
        pageOptions
      );
    const activeTotal = activeTotalIncomplete
      ? null
      : calculateActiveTotalFromEntries(activeEntries, config, nowMs);
    logError('ledger.active_total_cache_stale', {
      userKey: cacheUserKey,
      activeTotal,
    });
    return { ...page, activeTotal };
  }

  private async readLedgerView(
    userKeys: string[],
    config: StrikeLedgerConfig,
    nowMs: number,
    subredditName?: string,
    pageOptions?: LedgerPageOptions
  ): Promise<LedgerPage & {
    activeEntries: LedgerEntry[];
    activeTotalIncomplete: boolean;
  }> {
    const cutoffMs = getActiveEntryCutoffMs(config, nowMs);
    const pageSize = pageOptions?.pageSize ?? 0;
    const requestedRows =
      pageSize + Number(pageOptions?.includeNextOffset === true);
    const entries: LedgerEntry[] = [];
    const activeEntriesById = new Map<string, LedgerEntry>();
    let remainingRows = requestedRows;
    let nextOffset: number | null = null;
    let incomplete = false;
    let activeTotalIncomplete = false;
    for (const userKey of userKeys) {
      let needsActiveEntries = true;
      for (let rank = 0; needsActiveEntries || remainingRows > 0; ) {
        // Scoring can stop at the decay cutoff while older rows still belong in History.
        const batchSize = needsActiveEntries
          ? LEDGER_READ_BATCH_SIZE
          : Math.min(LEDGER_READ_BATCH_SIZE, requestedRows);
        const page = await this.getUserLedgerPageSlots(userKey, rank, batchSize);
        for (const [index, entry] of page.entries()) {
          if (entry === 'unreadable') {
            incomplete = true;
            activeTotalIncomplete ||= needsActiveEntries;
            continue;
          }
          if (
            !entry ||
            (subredditName !== undefined &&
              !isEntryForSubreddit(entry, subredditName))
          ) {
            continue;
          }
          if (
            needsActiveEntries &&
            (cutoffMs === null || entry.createdAtMs > cutoffMs)
          ) {
            activeEntriesById.set(entry.entryId, entry);
          }
          if (remainingRows > 0) {
            if (entries.length < pageSize) {
              entries.push(entry);
            } else {
              nextOffset = rank + index;
            }
            remainingRows -= 1;
          }
        }

        if (page.length < batchSize) {
          break;
        }

        const oldestEntry = page.at(-1);
        if (
          cutoffMs !== null &&
          oldestEntry !== undefined &&
          isReadableEntry(oldestEntry) &&
          oldestEntry.createdAtMs <= cutoffMs
        ) {
          needsActiveEntries = false;
        }
        rank += page.length;
      }
    }

    if (pageOptions && !pageOptions.includeNextOffset) {
      entries.sort(compareEntriesNewestFirst);
    }
    return {
      entries,
      nextOffset,
      ...(incomplete ? { incomplete: true } : {}),
      activeEntries: [...activeEntriesById.values()],
      activeTotalIncomplete,
    };
  }

  private async getUserLedgerVersions(
    userKeys: string[]
  ): Promise<Map<string, string | null>> {
    const versions = new Map<string, string | null>();
    for (const userKey of uniqueUserKeys(userKeys)) {
      versions.set(
        userKey,
        await this.store.get(userLedgerVersionKey(userKey))
      );
    }

    return versions;
  }

  private async bumpUserLedgerVersions(userKeys: string[]): Promise<void> {
    // Retention removes the key with the last entry. A recreated ledger needs a fresh version.
    const version = crypto.randomUUID();
    for (const userKey of uniqueUserKeys(userKeys)) {
      await this.store.set(userLedgerVersionKey(userKey), version);
      await this.store.del(activeTotalKey(userKey));
    }
  }

  private async cacheActiveTotalIfLedgerStable(
    userKey: string,
    cache: CachedActiveTotal | null,
    sourceUserKeys: string[],
    expectedVersions: Map<string, string | null>
  ): Promise<boolean> {
    const cacheKey = activeTotalKey(userKey);
    const ledgerKey = userLedgerKey(userKey);
    return this.store.runTransaction(
      [
        cacheKey,
        ledgerKey,
        ...uniqueUserKeys(sourceUserKeys).map(userLedgerVersionKey),
      ],
      async () => {
        const currentVersions =
          await this.getUserLedgerVersions(sourceUserKeys);
        if (!ledgerVersionsEqual(currentVersions, expectedVersions)) {
          return false;
        }

        if (!cache || (await this.store.zRange(ledgerKey, 0, 0)).length === 0) {
          if ((await this.store.get(cacheKey)) !== null) {
            await this.store.del(cacheKey);
          }
          return true;
        }

        await this.store.set(cacheKey, JSON.stringify(cache), {
          expiresAtMs: cache.expiresAtMs,
        });
        return true;
      }
    );
  }

  private getReverseWatchedKeys(
    entryId: string,
    currentEntry: LedgerEntry | null
  ): string[] {
    if (!currentEntry) {
      return [ledgerEntryKey(entryId)];
    }

    return [
      ledgerEntryKey(entryId),
      getDuplicateClaimKey({
        targetId: currentEntry.targetId,
        action: currentEntry.action,
        ruleId: currentEntry.ruleId,
      }),
    ];
  }

  private async resolveSubmission(
    request: LedgerSubmissionContext,
    keys: SubmissionKeys,
    newEntry?: Pick<LedgerEntry, 'userId' | 'userKey'>
  ): Promise<ResolvedLedgerSubmission> {
    const [rawNonce, duplicateEntryId, currentRetryEntryId, previousRetryEntryId] =
      await this.store.mGet([
        keys.nonceKey,
        keys.duplicateClaimKey,
        keys.retryClaimKey,
        keys.previousRetryClaimKey,
      ]);
    const record = parseJson<FormNonceRecord>(rawNonce ?? null);
    if (!record) {
      return { status: 'blocked', reason: 'nonce_missing' };
    }

    if (record.expiresAtMs <= request.nowMs) {
      return { status: 'blocked', reason: 'nonce_expired' };
    }

    if (
      record.moderatorUsername !== request.moderatorUsername ||
      record.subredditName !== request.subredditName ||
      record.targetId !== request.targetId ||
      record.targetKind !== request.targetKind ||
      record.action !== request.action
    ) {
      return { status: 'blocked', reason: 'nonce_context_mismatch' };
    }

    if (record.consumedAtMs !== undefined) {
      const entry = record.entryId
        ? await this.getLedgerEntry(record.entryId)
        : null;
      return entry
        ? { status: 'idempotent', entry }
        : { status: 'blocked', reason: 'nonce_consumed_without_entry' };
    }

    if (newEntry) {
      const expectedUserId = record.authorId.trim();
      const expectedUserKey = userKeyFromUserId(expectedUserId);
      if (
        !expectedUserId ||
        newEntry.userId !== expectedUserId ||
        newEntry.userKey !== expectedUserKey ||
        (record.userKey !== undefined &&
          record.userKey.trim() !== expectedUserKey)
      ) {
        return { status: 'blocked', reason: 'nonce_context_mismatch' };
      }
    }

    // A nonempty current claim takes precedence, even if its entry is stale.
    const retryEntryId = currentRetryEntryId || previousRetryEntryId;
    if (retryEntryId) {
      const entry = await this.getLedgerEntry(retryEntryId);
      if (entry && entry.status !== 'reversed') {
        await this.consumeNonce(record, entry.entryId, request.nowMs);
        return { status: 'idempotent', entry };
      }
    }

    const duplicateEntry = duplicateEntryId
      ? await this.getLedgerEntry(duplicateEntryId)
      : null;
    if (duplicateEntry && duplicateEntry.status !== 'reversed') {
      return { status: 'duplicate', existingEntry: duplicateEntry };
    }

    return { status: 'ready', nonce: record };
  }

  private async consumeNonce(
    nonce: FormNonceRecord,
    entryId: string,
    consumedAtMs: number
  ): Promise<void> {
    await this.store.set(
      formNonceKey(nonce.nonce),
      JSON.stringify({
        ...nonce,
        consumedAtMs,
        entryId,
      } satisfies FormNonceRecord),
      { expiresAtMs: nonce.expiresAtMs }
    );
  }

  private async addTrackedUserIfMissing(
    userId: string,
    firstSeenAtMs: number
  ): Promise<void> {
    const existingScore = await this.store.zScore(trackedUsersKey(), userId);
    if (existingScore !== null) {
      return;
    }

    await this.store.zAdd(trackedUsersKey(), {
      member: userId,
      score: firstSeenAtMs,
    });
  }

  private async deleteKeys(keys: string[]): Promise<void> {
    if (keys.length > 0) {
      await this.store.del(...keys);
    }
  }

  private async deleteTransientUserIdentity(
    userKey: string,
    maxItems: number,
    isTimeUp: () => boolean
  ): Promise<number> {
    const nonceIndexKey = userFormNonceIndexKey(userKey);
    const viewContextIndexKey = userViewContextIndexKey(userKey);
    let scanned = 0;
    let budget = Math.max(0, maxItems);
    const nonceIds =
      budget > 0 && !isTimeUp()
        ? await this.store.zRange(nonceIndexKey, 0, budget - 1)
        : [];
    await this.deleteKeys(nonceIds.map(formNonceKey));
    if (nonceIds.length > 0) {
      await this.store.zRem(nonceIndexKey, nonceIds);
    }
    scanned += nonceIds.length;
    budget -= nonceIds.length;

    const viewContextTokens =
      budget > 0 && !isTimeUp()
        ? await this.store.zRange(viewContextIndexKey, 0, budget - 1)
        : [];
    await this.deleteKeys(viewContextTokens.map(viewContextKey));
    if (viewContextTokens.length > 0) {
      await this.store.zRem(viewContextIndexKey, viewContextTokens);
    }
    scanned += viewContextTokens.length;

    return scanned;
  }

  private async deleteExpiredTransientUserIdentity(
    userKey: string,
    nowMs: number,
    maxItems: number,
    isTimeUp: () => boolean
  ): Promise<number> {
    const nonceIndexKey = userFormNonceIndexKey(userKey);
    const viewContextIndexKey = userViewContextIndexKey(userKey);
    let scanned = 0;
    let budget = Math.max(0, maxItems);
    const nonceIds =
      budget > 0 && !isTimeUp()
        ? await this.store.zRange(nonceIndexKey, 0, nowMs, {
            by: 'score',
            limit: { offset: 0, count: budget },
          })
        : [];
    await this.deleteKeys(nonceIds.map(formNonceKey));
    if (nonceIds.length > 0) {
      await this.store.zRem(nonceIndexKey, nonceIds);
    }
    scanned += nonceIds.length;
    budget -= nonceIds.length;

    const viewContextTokens =
      budget > 0 && !isTimeUp()
        ? await this.store.zRange(viewContextIndexKey, 0, nowMs, {
            by: 'score',
            limit: { offset: 0, count: budget },
          })
        : [];
    await this.deleteKeys(viewContextTokens.map(viewContextKey));
    if (viewContextTokens.length > 0) {
      await this.store.zRem(viewContextIndexKey, viewContextTokens);
    }
    scanned += viewContextTokens.length;

    return scanned;
  }

  private async getTransientIdentityRemaining(userKey: string): Promise<number> {
    const hasFormNonces =
      (await this.store.zRange(userFormNonceIndexKey(userKey), 0, 0)).length > 0;
    const hasViewContexts =
      (await this.store.zRange(userViewContextIndexKey(userKey), 0, 0)).length >
      0;
    return hasFormNonces || hasViewContexts ? 1 : 0;
  }

  private async getUserCleanupRemaining(userKey: string): Promise<number> {
    const hasLedgerEntries =
      (await this.store.zRange(userLedgerKey(userKey), 0, 0)).length > 0;
    if (hasLedgerEntries) {
      return 1;
    }

    return this.getTransientIdentityRemaining(userKey);
  }

  private async finalizeDeletedUserIfComplete(
    userId: string,
    userKey: string
  ): Promise<number> {
    return this.store.runTransaction(
      [
        userLedgerKey(userKey),
        userFormNonceIndexKey(userKey),
        userViewContextIndexKey(userKey),
        trackedUsersKey(),
        confirmedAccountDeletionKey(userId),
        accountDeletionNoticeOffsetKey(userId),
      ],
      async () => {
        const remaining = await this.getUserCleanupRemaining(userKey);
        if (remaining === 0 && userId) {
          await this.store.del(
            userLedgerKey(userKey),
            activeTotalKey(userKey),
            userLedgerVersionKey(userKey),
            confirmedAccountDeletionKey(userId),
            accountDeletionNoticeOffsetKey(userId)
          );
          await this.store.zRem(trackedUsersKey(), [userId]);
        }
        return remaining;
      }
    );
  }

  private async saveTargetDeleteScrubContinuation(
    recordKey: string,
    record: TargetDeleteScrubRecord
  ): Promise<TargetDeleteScrubRecord> {
    const pendingKey = targetDeleteScrubPendingKey();
    const deletedKey = targetDeletedKey(record.targetId);
    return this.store.runTransaction([recordKey, deletedKey], async () => {
      const existing = parseJson<TargetDeleteScrubRecord>(
        await this.store.get(recordKey)
      );
      const current = existing
        ? { ...existing, updatedAtMs: record.updatedAtMs }
        : record;
      await this.store.set(recordKey, JSON.stringify(current));
      await this.store.set(deletedKey, String(current.deletedAtMs), {
        expiresAtMs: record.updatedAtMs + TARGET_DELETE_MARKER_TTL_MS,
      });
      await this.store.zAdd(pendingKey, {
        member: recordKey,
        score: record.updatedAtMs,
      });
      return current;
    });
  }

  private async checkpointTargetDeleteScrub(
    recordKey: string,
    sourceKeys: string[],
    record: TargetDeleteScrubRecord,
    position: { sourceIndex: number; cursor: number },
    stoppedEarly: boolean
  ): Promise<number> {
    const advanced =
      position.cursor !== record.cursor ||
      position.sourceIndex !== (record.sourceIndex ?? 0);
    if (stoppedEarly && !advanced) {
      return 1;
    }

    const pendingKey = targetDeleteScrubPendingKey();
    const expected = JSON.stringify(record);
    return this.store.runTransaction(
      [...sourceKeys, recordKey],
      async () => {
        const current = await this.store.get(recordKey);
        if (current === null) {
          return 0;
        }
        if (current !== expected) {
          return 1;
        }
        let remaining = stoppedEarly;
        if (!remaining) {
          for (const key of sourceKeys) {
            if ((await this.store.zRange(key, 0, 0)).length > 0) {
              remaining = true;
              break;
            }
          }
        }
        if (!remaining) {
          await this.store.del(recordKey);
          await this.store.zRem(pendingKey, [recordKey]);
          return 0;
        }
        if (advanced) {
          await this.store.set(
            recordKey,
            JSON.stringify({ ...record, ...position })
          );
        }
        return 1;
      }
    );
  }

  private async markTargetDeletedEntry(
    entryId: string,
    request: MarkTargetDeletedRequest,
    sourceKeys: string[]
  ): Promise<MarkTargetDeletedEntryResult> {
    const scrubbedKey = scrubbedTargetEntriesKey(request.targetId);
    return this.store.runTransaction(
      [ledgerEntryKey(entryId), ...sourceKeys, scrubbedKey],
      async (): Promise<MarkTargetDeletedEntryResult> => {
        const stored = decodeLedgerEntry(
          await this.store.get(ledgerEntryKey(entryId)),
          entryId
        );
        if (stored.status === 'unreadable' || stored.status === 'unsupported') {
          logError('ledger.target_delete_scrub.entry_unreadable', {
            entryId,
            targetId: request.targetId,
          });
          return 'unreadable';
        }
        for (const key of sourceKeys) {
          await this.store.zRem(key, [entryId]);
        }

        await this.bumpTargetHistoryVersion(request.targetId);
        if (stored.status === 'missing') {
          return 'missing';
        }

        const { entry } = stored;
        if (!isEntryRelatedToDeletedTarget(entry, request)) {
          return 'unrelated';
        }

        if (entry.targetId === request.targetId) {
          await this.store.zAdd(scrubbedKey, {
            member: entryId,
            score: entry.createdAtMs,
          });
        }

        if (
          entry.targetPermalink === '' &&
          entry.targetDeletedAtMs === request.deletedAtMs
        ) {
          return 'unchanged';
        }

        await this.store.set(
          ledgerEntryKey(entry.entryId),
          JSON.stringify({
            ...entry,
            targetPermalink: '',
            targetDeletedAtMs: request.deletedAtMs,
          } satisfies LedgerEntry)
        );
        // A parent post scrub can also change a comment's stored permalink.
        if (entry.targetId !== request.targetId) {
          await this.bumpTargetHistoryVersion(entry.targetId);
        }
        return 'updated';
      }
    );
  }

  private async restoreScrubbedCommentHistory(entry: LedgerEntry): Promise<void> {
    if (entry.targetKind !== 'comment' || entry.targetDeletedAtMs === undefined) {
      return;
    }

    // Older comment scrubs removed the only target lookup row.
    const sourceKey = targetEntriesKey(entry.targetId);
    const scrubbedKey = scrubbedTargetEntriesKey(entry.targetId);
    const [sourceScore, scrubbedScore] = await Promise.all([
      this.store.zScore(sourceKey, entry.entryId),
      this.store.zScore(scrubbedKey, entry.entryId),
    ]);
    if (sourceScore !== null || scrubbedScore !== null) {
      return;
    }

    await this.store.runTransaction(
      [ledgerEntryKey(entry.entryId), sourceKey, scrubbedKey],
      async () => {
        if (
          await this.getLedgerEntry(entry.entryId) &&
          (await this.store.zScore(sourceKey, entry.entryId)) === null &&
          (await this.store.zScore(scrubbedKey, entry.entryId)) === null
        ) {
          await this.store.zAdd(scrubbedKey, {
            member: entry.entryId,
            score: entry.createdAtMs,
          });
          await this.bumpTargetHistoryVersion(entry.targetId);
        }
      }
    );
  }

  private async bumpTargetHistoryVersion(targetId: string): Promise<void> {
    // Readers only compare versions across a request, so idle targets need no key.
    await this.store.set(
      targetHistoryVersionKey(targetId),
      crypto.randomUUID(),
      { expiresAtMs: Date.now() + TARGET_HISTORY_VERSION_TTL_MS }
    );
  }

  private async writePendingEntry(
    request: CreateLedgerEntryRequest,
    nonce: FormNonceRecord,
    keys: SubmissionKeys
  ): Promise<void> {
    await this.store.set(
      ledgerEntryKey(request.entry.entryId),
      JSON.stringify(request.entry)
    );
    const userKeys = getLedgerEntryUserKeys(request.entry);
    const indexMember = {
      member: request.entry.entryId,
      score: request.entry.createdAtMs,
    };
    for (const userKey of userKeys) {
      await this.store.zAdd(userLedgerKey(userKey), indexMember);
    }
    for (const key of getLedgerEntrySecondaryIndexKeys(request.entry)) {
      await this.store.zAdd(key, indexMember);
    }
    await this.bumpTargetHistoryVersion(request.entry.targetId);
    await this.addTrackedUserIfMissing(
      request.entry.userId,
      request.entry.createdAtMs
    );
    await this.consumeNonce(nonce, request.entry.entryId, request.nowMs);
    // The entry directly references this nonce. Retry form aliases stay in the user index.
    await this.store.zRem(userFormNonceIndexKey(getFormNonceUserKey(nonce)), [
      nonce.nonce,
    ]);
    await this.store.set(keys.duplicateClaimKey, request.entry.entryId);
    await this.store.set(keys.retryClaimKey, request.entry.entryId, {
      expiresAtMs: request.nowMs + RETRY_WINDOW_MS,
    });
    await this.bumpUserLedgerVersions(userKeys);
  }

  private async deleteLedgerEntry(
    entry: LedgerEntry,
    canDelete: (current: LedgerEntry) => boolean | Promise<boolean>
  ): Promise<boolean> {
    const duplicateClaimKey = getDuplicateClaimKey({
      targetId: entry.targetId,
      action: entry.action,
      ruleId: entry.ruleId,
    });
    const retryClaimKey = getLedgerEntryRetryClaimKey(entry);
    const entryKey = ledgerEntryKey(entry.entryId);
    const userKeys = getLedgerEntryUserKeys(entry);
    const scrubbedKey = scrubbedTargetEntriesKey(entry.targetId);

    return this.store.runTransaction(
      [
        entryKey,
        formNonceKey(entry.formNonce),
        duplicateClaimKey,
        retryClaimKey,
        trackedUsersKey(),
        ...userKeys.map(userLedgerKey),
        userFormNonceIndexKey(entry.userKey),
        userViewContextIndexKey(entry.userKey),
        confirmedAccountDeletionKey(entry.userId),
        accountDeletionNoticeOffsetKey(entry.userId),
        ...getLedgerEntrySecondaryIndexKeys(entry),
        scrubbedKey,
      ],
      async () => {
        const stored = decodeLedgerEntry(
          await this.store.get(entryKey),
          entry.entryId
        );
        if (stored.status !== 'valid') {
          return false;
        }
        const currentEntry = stored.entry;

        const currentUserKeys = getLedgerEntryUserKeys(currentEntry);
        const lastUserKeys = new Set<string>();
        for (const userKey of currentUserKeys) {
          const members = await this.store.zRange(userLedgerKey(userKey), 0, 1);
          if (members.length === 1 && members[0] === currentEntry.entryId) {
            lastUserKeys.add(userKey);
          }
        }
        const claimedEntryId = await this.store.get(duplicateClaimKey);
        const removeTrackedUser =
          lastUserKeys.has(currentEntry.userKey) &&
          (await this.getTransientIdentityRemaining(currentEntry.userKey)) === 0 &&
          (await this.store.get(
            confirmedAccountDeletionKey(currentEntry.userId)
          )) === null;
        if (!(await canDelete(currentEntry))) {
          return false;
        }
        await this.store.del(entryKey, formNonceKey(currentEntry.formNonce));
        for (const userKey of currentUserKeys) {
          if (lastUserKeys.has(userKey)) {
            await this.store.del(
              userLedgerKey(userKey),
              activeTotalKey(userKey),
              userLedgerVersionKey(userKey)
            );
          } else {
            await this.store.zRem(userLedgerKey(userKey), [currentEntry.entryId]);
          }
        }
        // Redis drops each secondary index when its final member is removed.
        for (const key of getLedgerEntrySecondaryIndexKeys(currentEntry)) {
          await this.store.zRem(key, [currentEntry.entryId]);
        }
        await this.store.zRem(scrubbedKey, [currentEntry.entryId]);
        await this.bumpTargetHistoryVersion(currentEntry.targetId);

        if (claimedEntryId === currentEntry.entryId) {
          await this.store.del(duplicateClaimKey);
        }
        await this.store.del(getLedgerEntryRetryClaimKey(currentEntry));
        if (removeTrackedUser) {
          await this.store.del(
            accountDeletionNoticeOffsetKey(currentEntry.userId)
          );
          await this.store.zRem(trackedUsersKey(), [currentEntry.userId]);
        }
        await this.bumpUserLedgerVersions(
          currentUserKeys.filter((userKey) => !lastUserKeys.has(userKey))
        );
        return true;
      }
    );
  }

}
