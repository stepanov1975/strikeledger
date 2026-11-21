import type { LedgerRepository } from './ledgerRepository';
import { logWarn } from './logging';

export const DEFAULT_ACCOUNT_DELETION_CHECK_INTERVAL_HOURS = 24;
export const DEFAULT_ACCOUNT_DELETION_MAX_USERS = 50;
export const DEFAULT_ACCOUNT_DELETION_MAX_ENTRIES_PER_USER = 200;
export const DEFAULT_ACCOUNT_DELETION_MAX_ENTRIES_PER_RUN = 1_000;
export const DEFAULT_ACCOUNT_DELETION_MAX_RUNTIME_MS = 10_000;

const MAX_ACCOUNT_DELETION_CHECK_INTERVAL_HOURS = 24 * 30;
const MAX_ACCOUNT_DELETION_MAX_USERS = 200;
const MAX_ACCOUNT_DELETION_MAX_ENTRIES_PER_USER = 1_000;
const MAX_ACCOUNT_DELETION_MAX_ENTRIES_PER_RUN = 2_000;
const MAX_ACCOUNT_DELETION_MAX_RUNTIME_MS = 30_000;
const ACCOUNT_DELETION_NOTICE_PAGE_SIZE = 5;

export type AccountDeletionOptions = {
  checkIntervalHours: number;
  maxUsers: number;
  maxEntriesPerUser: number;
  maxEntriesPerRun: number;
  maxRuntimeMs: number;
};

export type AccountDeletionRunResult = AccountDeletionOptions & {
  checked: number;
  existingUsers: number;
  unconfirmedUsers: number;
  deletedUsers: number;
  deletedEntries: number;
  failedChecks: number;
  remainingEntries: number;
  stoppedEarly?: true;
};

export type AccountState =
  | 'existing'
  | 'unconfirmed'
  | 'unconfirmed_more'
  | 'deleted';

export type RunAccountDeletionCheckRequest = {
  ledgerRepository: LedgerRepository;
  getAccountState: (
    userId: string,
    isTimeUp: () => boolean
  ) => Promise<AccountState>;
  nowMs: number;
  payload?: Partial<AccountDeletionOptions>;
  getNowMs?: () => number;
};

type AccountDeletionLookup = {
  hasProfile(userId: string): Promise<boolean>;
  getNoticeParticipant(
    noticeId: string
  ): Promise<{ userId: string | null; isDeleted: boolean } | null>;
};

export const createAccountDeletionStateResolver = (
  ledgerRepository: LedgerRepository,
  lookup: AccountDeletionLookup
): RunAccountDeletionCheckRequest['getAccountState'] => async (userId, isTimeUp) => {
  if (await ledgerRepository.isAccountDeletionConfirmed(userId)) {
    return 'deleted';
  }
  if (isTimeUp()) {
    return 'unconfirmed_more';
  }
  if (await lookup.hasProfile(userId)) {
    return 'existing';
  }
  if (isTimeUp()) {
    return 'unconfirmed_more';
  }

  const page = await ledgerRepository.getAccountDeletionNoticePage(
    userId,
    ACCOUNT_DELETION_NOTICE_PAGE_SIZE
  );
  let nextCursor = page.nextOffset > 0 ? String(page.nextOffset) : null;
  let lastCheckedNotice: string | undefined;
  for (const noticeId of page.noticeIds) {
    if (isTimeUp()) {
      nextCursor = lastCheckedNotice
        ? `${page.offset}:${lastCheckedNotice}`
        : page.cursor;
      break;
    }
    const participant = await lookup
      .getNoticeParticipant(noticeId)
      .catch(() => {
        logWarn('scheduler.account_deletion_notice_unavailable');
        return null;
      });
    lastCheckedNotice = noticeId;
    if (participant?.isDeleted && participant.userId === userId) {
      const confirmed =
        await ledgerRepository.confirmTrackedAccountDeletion(userId);
      return confirmed ? 'deleted' : 'unconfirmed';
    }
  }
  if (nextCursor !== page.cursor) {
    await ledgerRepository.updateAccountDeletionNoticeCursor(
      userId,
      page.cursor,
      nextCursor
    );
  }
  return nextCursor !== null ? 'unconfirmed_more' : 'unconfirmed';
};

const boundedInteger = (
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, Math.floor(value)));
};

export const normalizeAccountDeletionOptions = (
  payload: Partial<AccountDeletionOptions> = {}
): AccountDeletionOptions => ({
  checkIntervalHours: boundedInteger(
    payload.checkIntervalHours,
    DEFAULT_ACCOUNT_DELETION_CHECK_INTERVAL_HOURS,
    1,
    MAX_ACCOUNT_DELETION_CHECK_INTERVAL_HOURS
  ),
  maxUsers: boundedInteger(
    payload.maxUsers,
    DEFAULT_ACCOUNT_DELETION_MAX_USERS,
    1,
    MAX_ACCOUNT_DELETION_MAX_USERS
  ),
  maxEntriesPerUser: boundedInteger(
    payload.maxEntriesPerUser,
    DEFAULT_ACCOUNT_DELETION_MAX_ENTRIES_PER_USER,
    1,
    MAX_ACCOUNT_DELETION_MAX_ENTRIES_PER_USER
  ),
  maxEntriesPerRun: boundedInteger(
    payload.maxEntriesPerRun,
    DEFAULT_ACCOUNT_DELETION_MAX_ENTRIES_PER_RUN,
    1,
    MAX_ACCOUNT_DELETION_MAX_ENTRIES_PER_RUN
  ),
  maxRuntimeMs: boundedInteger(
    payload.maxRuntimeMs,
    DEFAULT_ACCOUNT_DELETION_MAX_RUNTIME_MS,
    1,
    MAX_ACCOUNT_DELETION_MAX_RUNTIME_MS
  ),
});

export const runAccountDeletionCheck = async ({
  ledgerRepository,
  getAccountState,
  nowMs,
  payload,
  getNowMs = Date.now,
}: RunAccountDeletionCheckRequest): Promise<AccountDeletionRunResult> => {
  const options = normalizeAccountDeletionOptions(payload);
  const startedAtMs = getNowMs();
  const isTimeUp = () => getNowMs() - startedAtMs >= options.maxRuntimeMs;
  const checkIntervalMs = options.checkIntervalHours * 60 * 60 * 1000;
  const retrySoon = (userId: string) =>
    ledgerRepository.markTrackedUserRetrySoon(userId, nowMs, checkIntervalMs);
  const userIds = await ledgerRepository.getTrackedUserIdsForAccountCheck(
    nowMs,
    options.maxUsers,
    checkIntervalMs
  );

  let checked = 0;
  let existingUsers = 0;
  let unconfirmedUsers = 0;
  let deletedUsers = 0;
  let deletedEntries = 0;
  let failedChecks = 0;
  let remainingEntries = 0;
  let remainingEntryBudget = options.maxEntriesPerRun;
  let stoppedEarly = false;

  for (const userId of userIds) {
    if (remainingEntryBudget <= 0) {
      break;
    }
    if (isTimeUp()) {
      stoppedEarly = true;
      break;
    }

    checked += 1;
    let state: AccountState;
    try {
      state = await getAccountState(userId, isTimeUp);
    } catch {
      failedChecks += 1;
      await retrySoon(userId);
      if (isTimeUp()) {
        stoppedEarly = true;
        break;
      }
      continue;
    }

    if (isTimeUp()) {
      await retrySoon(userId);
      stoppedEarly = true;
      break;
    }

    if (state !== 'deleted') {
      if (state === 'existing') {
        existingUsers += 1;
      } else {
        unconfirmedUsers += 1;
      }
      const cleanupBudget = Math.min(
        options.maxEntriesPerUser,
        remainingEntryBudget
      );
      const cleanupResult =
        await ledgerRepository.cleanupTrackedUserTransientIdentity(
          userId,
          nowMs,
          cleanupBudget,
          isTimeUp
        );
      remainingEntryBudget -= cleanupResult.scanned;
      if (cleanupResult.remaining > 0) {
        if (
          state === 'unconfirmed_more' ||
          cleanupResult.scanned >= cleanupBudget ||
          isTimeUp()
        ) {
          await retrySoon(userId);
        } else {
          await ledgerRepository.markTrackedUserChecked(userId, nowMs);
        }
      }
      if (isTimeUp()) {
        stoppedEarly = true;
        break;
      }
      continue;
    }

    const deletionResult = await ledgerRepository.deleteUserLedgerByUserId(
      userId,
      Math.min(options.maxEntriesPerUser, remainingEntryBudget),
      isTimeUp
    );
    remainingEntryBudget -= deletionResult.scanned;
    deletedEntries += deletionResult.deleted;
    remainingEntries += deletionResult.remaining;
    if (deletionResult.remaining === 0) {
      deletedUsers += 1;
    }
    if (isTimeUp()) {
      if (deletionResult.remaining > 0) {
        await retrySoon(userId);
      }
      stoppedEarly = true;
      break;
    }
  }

  return {
    ...options,
    checked,
    existingUsers,
    unconfirmedUsers,
    deletedUsers,
    deletedEntries,
    failedChecks,
    remainingEntries,
    ...(stoppedEarly ? { stoppedEarly } : {}),
  };
};
