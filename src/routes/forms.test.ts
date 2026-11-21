import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_SIDE_EFFECTS,
  SCHEMA_VERSION,
  type LedgerEntry,
} from '../core/domain';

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
  createdAtMs: Date.UTC(2026, 0, 1),
  status: 'succeeded',
  duplicateKey: 'duplicate',
  moderatorRetryKey: 'retry',
  idempotencyInputs: {},
  formNonce: 'nonce-1',
  sideEffects: { ...EMPTY_SIDE_EFFECTS },
  ...overrides,
});

describe('forms helpers', () => {
  it('identifies failed side effects in partial success toasts', async () => {
    vi.resetModules();
    vi.doMock('@devvit/web/server', () => ({
      reddit: {},
      redis: {},
      settings: { getAll: vi.fn(async () => ({})) },
    }));
    const { formatCreatedToast } = await import('./forms');

    const toast = formatCreatedToast(
      buildEntry({
        status: 'partial',
        sideEffects: {
          ...EMPTY_SIDE_EFFECTS,
          publicComment: 'failed',
          remove: 'failed',
          publicCommentOptions: {
            sticky: 'failed',
            lock: 'succeeded',
          },
        },
      }),
      4
    );

    expect(toast).toContain('public comment');
    expect(toast).toContain('remove target');
    expect(toast).toContain('sticky warning comment');
    expect(toast).not.toContain('one or more Reddit side effects');
  });
});

describe('enforcement form route', () => {
  it.each(['null', '[]', '"fields"', '{'])(
    'handles invalid form payload %s without reading configuration',
    async (body) => {
      vi.resetModules();
      const getAll = vi.fn(async () => ({}));
      vi.doMock('@devvit/web/server', () => ({
        reddit: {},
        redis: {},
        settings: { getAll },
      }));
      const { forms } = await import('./forms');

      const response = await forms.request('/enforcement-submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        showToast: 'StrikeLedger form is missing required fields.',
      });
      expect(getAll).not.toHaveBeenCalled();
    }
  );
});
