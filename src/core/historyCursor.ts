import type { LedgerEntry } from './domain';
import type { RedisStore, ZMember } from './redisStore';

export type HistoryCursor = Pick<LedgerEntry, 'createdAtMs' | 'entryId'>;

export const encodeHistoryCursor = ({
  createdAtMs,
  entryId,
}: HistoryCursor): string => `${createdAtMs}:${entryId}`;

export const parseHistoryCursor = (value: string): HistoryCursor | null => {
  const match = /^(\d{1,16}):([a-zA-Z0-9_-]{1,128})$/.exec(value);
  if (!match) {
    return null;
  }
  const [, timestamp, entryId] = match;
  const createdAtMs = Number(timestamp);
  return entryId && Number.isSafeInteger(createdAtMs)
    ? { createdAtMs, entryId }
    : null;
};

export const compareIndexedEntries = (left: ZMember, right: ZMember): number =>
  right.score - left.score ||
  (left.member === right.member ? 0 : left.member > right.member ? -1 : 1);

export const findHistoryCursorOffset = async (
  store: Pick<RedisStore, 'zRangeWithScores'>,
  indexKey: string,
  cursor: HistoryCursor
): Promise<number> => {
  const anchor = { score: cursor.createdAtMs, member: cursor.entryId };
  const precedesContinuation = async (rank: number): Promise<boolean> => {
    const [member] = await store.zRangeWithScores(indexKey, rank, rank, {
      reverse: true,
    });
    return member !== undefined && compareIndexedEntries(member, anchor) <= 0;
  };

  // Search for the insertion rank even if the anchor was deleted.
  let low = 0;
  let high = 1;
  while (await precedesContinuation(high - 1)) {
    low = high;
    high *= 2;
  }
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (await precedesContinuation(middle)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
};
