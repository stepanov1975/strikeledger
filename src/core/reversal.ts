import type { ConfigRepository } from './configRepository';
import type { LedgerEntry, StrikeLedgerConfig } from './domain';
import {
  canFinishReversalDelivery,
  type LedgerRepository,
} from './ledgerRepository';
import { logError, logWarn } from './logging';
import {
  executeReversalSideEffects,
  persistFinalSideEffects,
  type SideEffectRedditClient,
} from './sideEffects';

type ReversalRequest = {
  entryId: string;
  subredditName: string;
  moderatorUsername: string;
  reversalReason: string | null;
  reversalNote: string | null;
  addNativeModNote: boolean;
  nowMs: number;
};

type ReversalDependencies = {
  configRepository: Pick<ConfigRepository, 'getConfig'>;
  ledgerRepository: LedgerRepository;
  reddit: SideEffectRedditClient;
};

type ReversalResult =
  | { status: 'not_found' }
  | { status: 'missing_reason' }
  | { status: 'enforcement_in_progress' }
  | { status: 'write_unconfirmed' }
  | {
      status: 'reversed' | 'already_reversed';
      activeTotal: number;
      entry: LedgerEntry;
      config: StrikeLedgerConfig;
    }
  | {
      status: 'reversed' | 'already_reversed';
      activeTotal: number | null;
      deliveryStatusUnconfirmed: true;
    };

export const runReversal = async (
  request: ReversalRequest,
  { configRepository, ledgerRepository, reddit }: ReversalDependencies
): Promise<ReversalResult> => {
  const { entryId, nowMs, reversalNote, reversalReason } = request;
  const existingEntry = await ledgerRepository.getLedgerEntry(entryId);
  if (
    !existingEntry ||
    existingEntry.subredditName.toLowerCase() !==
      request.subredditName.toLowerCase()
  ) {
    return { status: 'not_found' };
  }
  if (!reversalReason && existingEntry.status !== 'reversed') {
    return { status: 'missing_reason' };
  }

  const config = await configRepository.getConfig();
  const result = await ledgerRepository
    .reverseLedgerEntry({
      entryId,
      reversedAtMs: nowMs,
      reversedBy: request.moderatorUsername,
      reversalReason: reversalReason ?? '',
      addNativeModNote: request.addNativeModNote,
      ...(reversalNote ? { reversalNote } : {}),
      config,
      nowMs,
    })
    .catch((error: unknown) => {
      logError(
        'reversal.write_unconfirmed',
        {
          entryId,
          subredditName: request.subredditName,
          moderatorUsername: request.moderatorUsername,
        },
        error
      );
      return { status: 'write_unconfirmed' as const };
    });
  if (
    result.status === 'not_found' ||
    result.status === 'enforcement_in_progress' ||
    result.status === 'write_unconfirmed'
  ) {
    return result;
  }

  const { status, activeTotal } = result;
  const unconfirmed = {
    status,
    activeTotal,
    deliveryStatusUnconfirmed: true as const,
  };
  if (activeTotal === null) {
    return unconfirmed;
  }

  const outcome = { status, activeTotal };
  const deliveryLogDetails = { entryId, subredditName: request.subredditName };
  let claimed: LedgerEntry | null;
  try {
    claimed = canFinishReversalDelivery(result.entry)
      ? await ledgerRepository.claimReversalDelivery(
          entryId,
          request.moderatorUsername
        )
      : null;
    if (!claimed) {
      const current = await ledgerRepository.getLedgerEntry(entryId);
      if (!current) {
        logWarn('reversal.entry_missing_after_save', deliveryLogDetails);
        return unconfirmed;
      }
      return {
        ...outcome,
        entry: current,
        config,
      };
    }
  } catch (error) {
    logError('reversal.delivery_state_unavailable', deliveryLogDetails, error);
    return unconfirmed;
  }

  const updated = await executeReversalSideEffects({
    entry: claimed,
    activeTotal,
    reddit,
    config,
    addNativeModNote: claimed.sideEffects.reversalModNote === 'pending',
    persistEntry: async (checkpoint) => {
      await ledgerRepository.updateLedgerEntrySideEffects(checkpoint);
    },
  });
  const saved = await persistFinalSideEffects(updated, (entry) =>
    ledgerRepository.updateLedgerEntrySideEffects(entry)
  );

  return saved
    ? { ...outcome, status: 'reversed', entry: saved, config }
    : unconfirmed;
};
