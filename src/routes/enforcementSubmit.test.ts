import { describe, expect, it, vi } from 'vitest';
import type { Comment, Post } from '@devvit/web/server';
import { DEFAULT_CONFIG } from '../core/config';
import { ConfigRepository } from '../core/configRepository';
import { enforcementRuleOptionLabel } from '../core/enforcement';
import {
  LedgerRepository,
  type FormNonceRecord,
} from '../core/ledgerRepository';
import { FakeRedisStore } from '../core/redisStore';
import {
  handleEnforcementSubmit,
  type EnforcementSubmitRedditClient,
} from './enforcementSubmit';

const nowMs = Date.UTC(2026, 0, 1);

type MockPublicComment = {
  id: string;
  distinguish: ReturnType<typeof vi.fn>;
  lock: ReturnType<typeof vi.fn>;
};

const buildPublicComment = (): MockPublicComment => ({
  id: 't1_warning',
  distinguish: vi.fn(async () => undefined),
  lock: vi.fn(async () => undefined),
});

const buildPost = (
  publicComment: MockPublicComment,
  overrides: Partial<{
    id: string;
    subredditName: string;
    authorId: string | undefined;
    authorName: string | undefined;
    locked: boolean;
    removed: boolean;
    nsfw: boolean;
  }> = {}
) =>
  ({
    id: overrides.id ?? 't3_target',
    subredditName: overrides.subredditName ?? 'testsub',
    authorId: 'authorId' in overrides ? overrides.authorId : 't2_user',
    authorName:
      'authorName' in overrides ? overrides.authorName : 'target-user',
    permalink: '/r/testsub/comments/target',
    locked: overrides.locked ?? false,
    removed: overrides.removed ?? false,
    nsfw: overrides.nsfw ?? false,
    addComment: vi.fn(async () => publicComment),
    remove: vi.fn(async () => undefined),
    markAsNsfw: vi.fn(async () => undefined),
  }) as unknown as Post;

const buildComment = (
  publicComment: MockPublicComment,
  overrides: Partial<{
    id: string;
    subredditName: string;
    locked: boolean;
    removed: boolean;
    authorId: string | undefined;
    authorName: string | undefined;
  }> = {}
) =>
  ({
    id: overrides.id ?? 't1_target',
    postId: 't3_parent',
    subredditName: overrides.subredditName ?? 'testsub',
    authorId: 'authorId' in overrides ? overrides.authorId : 't2_user',
    authorName:
      'authorName' in overrides ? overrides.authorName : 'target-user',
    permalink: '/r/testsub/comments/parent/_/target',
    locked: overrides.locked ?? false,
    removed: overrides.removed ?? false,
    reply: vi.fn(async () => publicComment),
    remove: vi.fn(async () => undefined),
  }) as unknown as Comment;

const buildNonce = (
  overrides: Partial<FormNonceRecord> = {}
): FormNonceRecord => ({
  nonce: overrides.nonce ?? 'nonce-1',
  targetId: overrides.targetId ?? 't3_target',
  targetKind: overrides.targetKind ?? 'post',
  subredditName: overrides.subredditName ?? 'testsub',
  userKey: overrides.userKey ?? 'id:t2_user',
  authorId: overrides.authorId ?? 't2_user',
  authorName: overrides.authorName ?? 'target-user',
  action: overrides.action ?? 'warn_remove',
  ruleOptions: DEFAULT_CONFIG.rules.map((rule) => ({
    value: rule.id,
    label: enforcementRuleOptionLabel(DEFAULT_CONFIG, rule, overrides.action ?? 'warn_remove'),
  })),
  moderatorUsername: overrides.moderatorUsername ?? 'mod-a',
  createdAtMs: overrides.createdAtMs ?? nowMs,
  expiresAtMs: overrides.expiresAtMs ?? nowMs + 10 * 60 * 1000,
  ...(overrides.consumedAtMs !== undefined
    ? { consumedAtMs: overrides.consumedAtMs }
    : {}),
  ...(overrides.entryId !== undefined ? { entryId: overrides.entryId } : {}),
});

const createHarness = (
  options: {
    post?: Post;
    comment?: Comment;
    parentPost?: Post;
    moderatorUsername?: string;
    permissions?: string[];
  } = {}
) => {
  const store = new FakeRedisStore();
  store.nowMs = nowMs;
  const repository = new LedgerRepository(store);
  const publicComment = buildPublicComment();
  const post = options.post ?? buildPost(publicComment);
  const comment = options.comment ?? buildComment(publicComment);
  const parentPost =
    options.parentPost ??
    buildPost(publicComment, {
      id: 't3_parent',
    });
  const currentUser = {
    username: options.moderatorUsername ?? 'mod-a',
    getModPermissionsForSubreddit: vi.fn(
      async () => options.permissions ?? ['posts']
    ),
  };
  const reddit = {
    getPostById: vi.fn(async (id: string) =>
      id === 't3_parent' ? parentPost : post
    ),
    getCommentById: vi.fn(async () => comment),
    getCurrentUser: vi.fn(async () => currentUser),
    addModNote: vi.fn(async () => ({ id: 'mod-note-1' })),
    modMail: {
      createConversation: vi.fn(async () => ({
        conversation: { id: 'modmail-1' },
      })),
    },
  } as unknown as EnforcementSubmitRedditClient;

  return {
    store,
    repository,
    publicComment,
    post,
    comment,
    parentPost,
    reddit,
    dependencies: {
      repository,
      configRepository: { getConfig: vi.fn(async () => DEFAULT_CONFIG) },
      reddit,
      getCurrentSubredditName: vi.fn(async () => 'testsub'),
      nowMs: () => nowMs,
      createEntryId: () => 'entry-1',
    },
  };
};

describe('handleEnforcementSubmit', () => {
  it.each([false, true])('reports an uncertain save and avoids replay when the write response is lost (committed: %s)', async (committed) => {
    const harness = createHarness();
    await harness.repository.saveFormNonce(buildNonce());
    const transact = harness.store.runTransaction.bind(harness.store);
    vi.spyOn(harness.store, 'runTransaction').mockImplementation(async (keys, operation) => {
      if (keys.includes('ledger_entry:entry-1')) {
        if (committed) {
          await transact(keys, operation);
        }
        throw new Error('Redis write response unavailable.');
      }
      return transact(keys, operation);
    });

    const submit = () => handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );
    await expect(submit()).resolves.toMatchObject({
      showToast: expect.stringContaining('could not confirm that the strike was saved'),
    });
    if (committed) {
      await expect(submit()).resolves.toMatchObject({
        showToast: expect.stringContaining('Reddit actions are pending or unconfirmed'),
      });
    }
    expect(harness.post.addComment).not.toHaveBeenCalled();
    expect(harness.post.remove).not.toHaveBeenCalled();
  });

  it('does not resolve installation scope for incomplete or expired submissions', async () => {
    const harness = createHarness();
    await expect(
      handleEnforcementSubmit({}, harness.dependencies)
    ).resolves.toEqual({
      showToast: 'StrikeLedger form is missing required fields.',
    });
    await expect(
      handleEnforcementSubmit(
        { formNonce: 'unknown', ruleId: 'rule-general' },
        harness.dependencies
      )
    ).resolves.toEqual({
      showToast: 'StrikeLedger form expired. Reopen the action.',
    });
    expect(harness.dependencies.getCurrentSubredditName).not.toHaveBeenCalled();
  });

  it('rejects a legacy nonce from another subreddit before permission or ledger work', async () => {
    const post = buildPost(buildPublicComment(), { subredditName: 'othersub' });
    const harness = createHarness({ post });
    const nonce = buildNonce({ subredditName: 'othersub' });
    await harness.repository.saveFormNonce(nonce);
    const resolveSubmission = vi.spyOn(
      harness.repository,
      'resolveExistingLedgerSubmission'
    );

    const response = await handleEnforcementSubmit(
      { formNonce: nonce.nonce, ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(response.showToast).toContain('Reopen the action');
    expect(harness.dependencies.getCurrentSubredditName).toHaveBeenCalledOnce();
    expect(harness.reddit.getCurrentUser).not.toHaveBeenCalled();
    expect(resolveSubmission).not.toHaveBeenCalled();
    expect(harness.reddit.getPostById).not.toHaveBeenCalled();
    expect(harness.dependencies.configRepository.getConfig).not.toHaveBeenCalled();
    expect(post.addComment).not.toHaveBeenCalled();
    expect(post.remove).not.toHaveBeenCalled();
    expect(harness.store.transactionWatchKeys).toHaveLength(1);
    await expect(harness.repository.getFormNonce(nonce.nonce)).resolves.toEqual(
      nonce
    );
    await expect(harness.repository.getLedgerEntry('entry-1')).resolves.toBeNull();
  });

  it('blocks reversal while the original warning is still performing Reddit actions', async () => {
    const harness = createHarness();
    await harness.repository.saveFormNonce(buildNonce());
    const reverse = () =>
      harness.repository.reverseLedgerEntry({
        entryId: 'entry-1',
        reversedBy: 'mod-b',
        reversedAtMs: nowMs,
        reversalReason: 'Issued in error',
        config: DEFAULT_CONFIG,
        nowMs,
      });

    vi.mocked(harness.post.addComment).mockImplementationOnce(async () => {
      await expect(reverse()).resolves.toEqual({
        status: 'enforcement_in_progress',
      });
      expect(harness.post.remove).not.toHaveBeenCalled();
      return harness.publicComment as unknown as Awaited<
        ReturnType<Post['addComment']>
      >;
    });

    const response = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );
    expect(response.showToast).toContain('Strike recorded');
    expect(harness.post.remove).toHaveBeenCalledOnce();
    await expect(reverse()).resolves.toMatchObject({
      status: 'reversed',
      activeTotal: 0,
    });
  });

  it.each([
    {
      targetKind: 'post',
      targetId: 't3_target',
      deletedId: 't3_target',
      deletedKind: 'post',
    },
    {
      targetKind: 'comment',
      targetId: 't1_target',
      deletedId: 't1_target',
      deletedKind: 'comment',
    },
    {
      targetKind: 'comment',
      targetId: 't1_target',
      deletedId: 't3_parent',
      deletedKind: 'post',
    },
  ] as const)(
    'blocks a warning after a concurrent $deletedKind deletion of $deletedId',
    async ({ targetKind, targetId, deletedId, deletedKind }) => {
      const harness = createHarness();
      await harness.repository.saveFormNonce(
        buildNonce({ targetKind, targetId, action: 'warn' })
      );
      const createEntry = harness.repository.createLedgerEntry.bind(
        harness.repository
      );
      vi.spyOn(harness.repository, 'createLedgerEntry').mockImplementationOnce(
        async (request) => {
          await expect(
            harness.repository.markTargetDeleted({
              targetId: deletedId,
              targetKind: deletedKind,
              subredditName: 'testsub',
              deletedAtMs: nowMs,
              getNowMs: () => nowMs,
            })
          ).resolves.toMatchObject({ scanned: 0, remaining: 0 });
          return createEntry(request);
        }
      );

      const response = await handleEnforcementSubmit(
        { formNonce: 'nonce-1', ruleId: 'rule-general' },
        harness.dependencies
      );
      expect(response.showToast).toContain('cannot warn deleted content');
      await expect(
        harness.repository.getLedgerEntry('entry-1')
      ).resolves.toBeNull();
      expect(harness.post.addComment).not.toHaveBeenCalled();
      expect(harness.comment.reply).not.toHaveBeenCalled();
    }
  );

  it('asks the moderator to reopen when the displayed points have changed', async () => {
    const harness = createHarness();
    const nonce = buildNonce({ action: 'warn' });
    await harness.repository.saveFormNonce(nonce);
    harness.dependencies.configRepository.getConfig.mockResolvedValue({
      ...DEFAULT_CONFIG,
      actionPoints: { ...DEFAULT_CONFIG.actionPoints, warn: 7 },
    });

    const response = await handleEnforcementSubmit(
      { formNonce: nonce.nonce, ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(response.showToast).toContain('Reopen the action');
    await expect(harness.repository.getLedgerEntry('entry-1')).resolves.toBeNull();
    expect(harness.post.addComment).not.toHaveBeenCalled();
  });

  it('rechecks the displayed rule against config saved during the target refetch', async () => {
    const harness = createHarness();
    const nonce = buildNonce();
    await harness.repository.saveFormNonce(nonce);
    const getConfig = harness.dependencies.configRepository.getConfig;
    vi.mocked(harness.reddit.getPostById).mockImplementationOnce(async () => {
      getConfig.mockResolvedValue({
        ...DEFAULT_CONFIG,
        rules: DEFAULT_CONFIG.rules.map((rule) => ({
          ...rule,
          label: 'Updated rule label',
        })),
      });
      return harness.post;
    });

    const response = await handleEnforcementSubmit(
      { formNonce: nonce.nonce, ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(response.showToast).toContain('Reopen the action');
    expect(getConfig).toHaveBeenCalledTimes(1);
    expect(harness.reddit.getPostById).toHaveBeenCalledTimes(1);
    await expect(harness.repository.getLedgerEntry('entry-1')).resolves.toBeNull();
    await expect(harness.repository.getFormNonce(nonce.nonce)).resolves.toEqual(
      nonce
    );
    expect(harness.post.addComment).not.toHaveBeenCalled();
    expect(harness.post.remove).not.toHaveBeenCalled();
  });

  it('requires reopening if Admin saves settings just before ledger creation', async () => {
    const harness = createHarness();
    const configRepository = new ConfigRepository(harness.store);
    harness.dependencies.configRepository.getConfig.mockImplementation(() =>
      configRepository.getConfig()
    );
    const nonce = buildNonce();
    await harness.repository.saveFormNonce(nonce);
    const createEntry = harness.repository.createLedgerEntry.bind(
      harness.repository
    );
    vi.spyOn(harness.repository, 'createLedgerEntry').mockImplementationOnce(
      async (request) => {
        await expect(
          configRepository.saveConfig({
            expectedRevision: request.config.revision,
            nextConfig: {
              ...request.config,
              rules: request.config.rules.map((rule) => ({
                ...rule,
                label: 'Updated rule label',
              })),
            },
            moderatorUsername: 'mod-b',
            timestampMs: nowMs,
          })
        ).resolves.toMatchObject({
          status: 'saved',
          config: { revision: request.config.revision + 1 },
        });
        return createEntry(request);
      }
    );

    const response = await handleEnforcementSubmit(
      { formNonce: nonce.nonce, ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(response.showToast).toContain('Reopen the action');
    await expect(harness.repository.getLedgerEntry('entry-1')).resolves.toBeNull();
    await expect(harness.repository.getFormNonce(nonce.nonce)).resolves.toEqual(
      nonce
    );
    expect(harness.post.addComment).not.toHaveBeenCalled();
    expect(harness.post.remove).not.toHaveBeenCalled();
    expect(harness.reddit.addModNote).not.toHaveBeenCalled();
    expect(harness.reddit.modMail.createConversation).not.toHaveBeenCalled();
  });

  it('creates one ledger entry and applies side effects to the nonce target', async () => {
    const harness = createHarness();
    const updateLedgerEntrySideEffects = vi.spyOn(
      harness.repository,
      'updateLedgerEntrySideEffects'
    );
    await harness.repository.saveFormNonce(buildNonce());

    const response = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(response.showToast).toContain('Strike recorded');
    expect(updateLedgerEntrySideEffects).toHaveBeenCalledTimes(6);
    expect(updateLedgerEntrySideEffects.mock.calls[0]?.[0]).toMatchObject({
      publicCommentId: 't1_warning',
      sideEffects: { publicComment: 'succeeded' },
    });
    expect(updateLedgerEntrySideEffects.mock.calls[1]?.[0]).toMatchObject({
      sideEffects: {
        publicCommentOptions: {
          distinguish: 'succeeded',
          lock: 'succeeded',
        },
      },
    });
    expect(updateLedgerEntrySideEffects.mock.calls[2]?.[0]).toMatchObject({
      sideEffects: { remove: 'succeeded' },
    });
    expect(updateLedgerEntrySideEffects.mock.calls.at(-1)?.[0]).toMatchObject({
      status: 'succeeded',
      userNoticeId: 'modmail-1',
    });
    expect(harness.post.addComment).toHaveBeenCalledTimes(1);
    expect(harness.post.remove).toHaveBeenCalledTimes(1);
    await expect(
      harness.repository.getLedgerEntry('entry-1')
    ).resolves.toMatchObject({
      entryId: 'entry-1',
      targetId: 't3_target',
      userKey: 'id:t2_user',
      status: 'succeeded',
      publicCommentId: 't1_warning',
      modNoteId: 'mod-note-1',
      userNoticeId: 'modmail-1',
    });
  });

  it('reports a recorded strike when scoring cannot read the committed entry', async () => {
    const harness = createHarness();
    await harness.repository.saveFormNonce(buildNonce());
    const mGet = harness.store.mGet.bind(harness.store);
    vi.spyOn(harness.store, 'mGet').mockImplementation(async (keys) => {
      if (keys.includes('ledger_entry:entry-1')) {
        throw new Error('Active total is unavailable.');
      }
      return mGet(keys);
    });

    const form = { formNonce: 'nonce-1', ruleId: 'rule-general' };
    const response = await handleEnforcementSubmit(form, harness.dependencies);
    expect(response.showToast).toContain('Strike recorded');
    expect(response.showToast).toContain('Active total is unavailable');
    await expect(
      harness.repository.getLedgerEntry('entry-1')
    ).resolves.toMatchObject({
      status: 'pending',
      sideEffects: { publicComment: 'pending', remove: 'pending' },
    });
    await expect(
      harness.repository.getFormNonce('nonce-1')
    ).resolves.toMatchObject({
      consumedAtMs: nowMs,
      entryId: 'entry-1',
    });

    const retry = await handleEnforcementSubmit(form, harness.dependencies);
    expect(retry.showToast).toContain('Strike already recorded');
    expect(retry.showToast).toContain('Active total is unavailable');
    expect(harness.post.addComment).not.toHaveBeenCalled();
    expect(harness.post.remove).not.toHaveBeenCalled();
    expect(harness.reddit.addModNote).not.toHaveBeenCalled();
    expect(harness.reddit.modMail.createConversation).not.toHaveBeenCalled();
  });

  it('reports a recorded strike if only the final side-effect write fails', async () => {
    const harness = createHarness();
    await harness.repository.saveFormNonce(buildNonce());
    const persist = harness.repository.updateLedgerEntrySideEffects.bind(
      harness.repository
    );
    vi.spyOn(harness.repository, 'updateLedgerEntrySideEffects').mockImplementation(
      async (entry) => {
        if (entry.status !== 'pending') {
          throw new Error('Final ledger status is unavailable.');
        }
        return persist(entry);
      }
    );

    const form = { formNonce: 'nonce-1', ruleId: 'rule-general' };
    const response = await handleEnforcementSubmit(form, harness.dependencies);
    expect(response.showToast).toContain('Strike recorded');
    expect(response.showToast).toContain('Active total: 3.');
    expect(response.showToast).toContain('side-effect status');
    await expect(
      harness.repository.getLedgerEntry('entry-1')
    ).resolves.toMatchObject({
      status: 'pending',
      publicCommentId: 't1_warning',
      userNoticeId: 'modmail-1',
    });

    const retry = await handleEnforcementSubmit(form, harness.dependencies);
    expect(retry.showToast).toContain('Strike already recorded');
    expect(harness.post.addComment).toHaveBeenCalledTimes(1);
    expect(harness.post.remove).toHaveBeenCalledTimes(1);
  });

  it('returns an existing warn-and-remove entry when a retry sees removed content', async () => {
    const harness = createHarness();
    await harness.repository.saveFormNonce(buildNonce());

    const firstResponse = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );
    Object.assign(harness.post, { removed: true });

    const retryResponse = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(firstResponse.showToast).toContain('Strike recorded');
    expect(retryResponse.showToast).toContain('Strike already recorded');
    expect(harness.post.addComment).toHaveBeenCalledTimes(1);
    expect(harness.post.remove).toHaveBeenCalledTimes(1);
  });

  it('returns an existing warn-and-mark-NSFW entry when a retry sees NSFW content', async () => {
    const harness = createHarness();
    await harness.repository.saveFormNonce(buildNonce({ action: 'warn_nsfw' }));

    const firstResponse = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );
    Object.assign(harness.post, { nsfw: true });

    const retryResponse = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(firstResponse.showToast).toContain('Strike recorded');
    expect(retryResponse.showToast).toContain('Strike already recorded');
    expect(harness.post.addComment).toHaveBeenCalledTimes(1);
    expect(harness.post.markAsNsfw).toHaveBeenCalledTimes(1);
  });

  it('returns an existing entry even if the submitted rule is now disabled', async () => {
    const harness = createHarness();
    await harness.repository.saveFormNonce(buildNonce());
    const getConfig = vi
      .fn()
      .mockResolvedValueOnce(DEFAULT_CONFIG)
      .mockResolvedValue({
        ...DEFAULT_CONFIG,
        rules: DEFAULT_CONFIG.rules.map((rule) => ({
          ...rule,
          enabled: false,
        })),
      });
    harness.dependencies.configRepository = { getConfig };

    const firstResponse = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    const retryResponse = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(firstResponse.showToast).toContain('Strike recorded');
    expect(retryResponse.showToast).toContain('Strike already recorded');
    expect(harness.post.addComment).toHaveBeenCalledTimes(1);
    expect(harness.post.remove).toHaveBeenCalledTimes(1);
  });

  it('returns an existing replay when its active-total config is unavailable', async () => {
    const harness = createHarness();
    await harness.repository.saveFormNonce(buildNonce());
    const form = { formNonce: 'nonce-1', ruleId: 'rule-general' };
    const first = await handleEnforcementSubmit(form, harness.dependencies);
    expect(first.showToast).toContain('Strike recorded');

    const getConfig = harness.dependencies.configRepository.getConfig;
    getConfig.mockRejectedValueOnce(new Error('Config unavailable.'));
    const replay = await handleEnforcementSubmit(form, harness.dependencies);

    expect(replay.showToast).toContain('Strike already recorded');
    expect(replay.showToast).toContain('Active total is unavailable');
    expect(getConfig).toHaveBeenCalledTimes(2);
    expect(harness.reddit.getPostById).toHaveBeenCalledTimes(1);
    expect(harness.post.addComment).toHaveBeenCalledTimes(1);
    expect(harness.post.remove).toHaveBeenCalledTimes(1);
  });

  it('returns an existing entry before validating a changed public override', async () => {
    const harness = createHarness();
    await harness.repository.saveFormNonce(buildNonce());

    const firstResponse = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    const retryResponse = await handleEnforcementSubmit(
      {
        formNonce: 'nonce-1',
        ruleId: 'rule-general',
        publicCommentOverride: 'Active total: {activeTotal}',
      },
      harness.dependencies
    );

    expect(firstResponse.showToast).toContain('Strike recorded');
    expect(retryResponse.showToast).toContain('Strike already recorded');
    expect(harness.post.addComment).toHaveBeenCalledTimes(1);
    expect(harness.post.remove).toHaveBeenCalledTimes(1);
  });

  it('blocks when the refetched target author no longer has a Reddit user ID', async () => {
    const publicComment = buildPublicComment();
    const post = buildPost(publicComment, {
      authorId: undefined,
      authorName: '[deleted]',
    });
    const harness = createHarness({ post });
    await harness.repository.saveFormNonce(buildNonce());

    const response = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(response.showToast).toBe(
      'Selected content no longer matches this StrikeLedger form. Reopen the action.'
    );
    expect(post.addComment).not.toHaveBeenCalled();
    await expect(
      harness.repository.getLedgerEntry('entry-1')
    ).resolves.toBeNull();
  });

  it('blocks when the refetched target ID no longer matches the nonce', async () => {
    const publicComment = buildPublicComment();
    const post = buildPost(publicComment, { id: 't3_other' });
    const harness = createHarness({ post });
    await harness.repository.saveFormNonce(buildNonce());

    const response = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(response.showToast).toBe(
      'Selected content no longer matches this StrikeLedger form. Reopen the action.'
    );
    expect(post.addComment).not.toHaveBeenCalled();
    await expect(
      harness.repository.getLedgerEntry('entry-1')
    ).resolves.toBeNull();
  });

  it('blocks when the refetched target kind does not match the nonce', async () => {
    const publicComment = buildPublicComment();
    const comment = buildComment(publicComment, { id: 't3_target' });
    const harness = createHarness({ comment });
    await harness.repository.saveFormNonce(
      buildNonce({
        targetId: 't3_target',
        targetKind: 'comment',
      })
    );

    const response = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(response.showToast).toBe(
      'Selected content no longer matches this StrikeLedger form. Reopen the action.'
    );
    expect(comment.reply).not.toHaveBeenCalled();
    await expect(
      harness.repository.getLedgerEntry('entry-1')
    ).resolves.toBeNull();
  });

  it('blocks when the refetched target subreddit no longer matches the nonce', async () => {
    const publicComment = buildPublicComment();
    const post = buildPost(publicComment, { subredditName: 'othersub' });
    const harness = createHarness({ post });
    await harness.repository.saveFormNonce(buildNonce());

    const response = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(response.showToast).toBe(
      'Selected content no longer matches this StrikeLedger form. Reopen the action.'
    );
    expect(post.addComment).not.toHaveBeenCalled();
    await expect(
      harness.repository.getLedgerEntry('entry-1')
    ).resolves.toBeNull();
  });

  it('blocks when the refetched author identity no longer matches the nonce', async () => {
    const publicComment = buildPublicComment();
    const post = buildPost(publicComment, {
      authorId: 't2_other',
      authorName: 'other-user',
    });
    const harness = createHarness({ post });
    await harness.repository.saveFormNonce(buildNonce());

    const response = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(response.showToast).toBe(
      'Selected content no longer matches this StrikeLedger form. Reopen the action.'
    );
    expect(post.addComment).not.toHaveBeenCalled();
    await expect(
      harness.repository.getLedgerEntry('entry-1')
    ).resolves.toBeNull();
  });

  it('blocks a submission from a different moderator before ledger creation', async () => {
    const harness = createHarness({ moderatorUsername: 'mod-b' });
    await harness.repository.saveFormNonce(buildNonce());

    const response = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(response.showToast).toContain(
      'can only be submitted by the moderator who opened it'
    );
    await expect(
      harness.repository.getLedgerEntry('entry-1')
    ).resolves.toBeNull();
  });

  it('blocks a comment on a deleted parent even after the deletion marker expires', async () => {
    const parentPost = buildPost(buildPublicComment(), { id: 't3_parent' });
    Object.assign(parentPost, { removedByCategory: 'deleted' });
    const harness = createHarness({ parentPost });
    await harness.repository.saveFormNonce(
      buildNonce({ targetId: 't1_target', targetKind: 'comment' })
    );

    const response = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );
    expect(response.showToast).toBe('Comments on deleted posts cannot be warned.');
    expect(harness.comment.reply).not.toHaveBeenCalled();
    await expect(harness.repository.getLedgerEntry('entry-1')).resolves.toBeNull();
  });

  it('blocks comments on locked parent posts before ledger creation', async () => {
    const publicComment = buildPublicComment();
    const parentPost = buildPost(publicComment, {
      id: 't3_parent',
      locked: true,
    });
    const harness = createHarness({ parentPost });
    await harness.repository.saveFormNonce(
      buildNonce({
        targetId: 't1_target',
        targetKind: 'comment',
      })
    );

    const response = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      harness.dependencies
    );

    expect(response.showToast).toBe(
      'Comments on locked posts cannot be warned.'
    );
    expect(harness.comment.remove).not.toHaveBeenCalled();
    await expect(
      harness.repository.getLedgerEntry('entry-1')
    ).resolves.toBeNull();
  });

  it('rejects public overrides that expose private placeholders', async () => {
    const harness = createHarness();
    await harness.repository.saveFormNonce(buildNonce());

    const response = await handleEnforcementSubmit(
      {
        formNonce: 'nonce-1',
        ruleId: 'rule-general',
        publicCommentOverride: 'Active total: {activeTotal}',
      },
      harness.dependencies
    );

    expect(response.showToast).toBe(
      'Public comment override contains a private or unsupported placeholder.'
    );
    expect(harness.post.addComment).not.toHaveBeenCalled();
    await expect(
      harness.repository.getLedgerEntry('entry-1')
    ).resolves.toBeNull();
  });

  it('returns a moderator-facing message if the ledger transaction stays conflicted', async () => {
    const harness = createHarness();
    const repository = {
      getFormNonce: vi.fn(async () => buildNonce()),
      resolveExistingLedgerSubmission: vi.fn(async () => ({
        status: 'none' as const,
      })),
      createLedgerEntry: vi.fn(async () => ({
        status: 'blocked' as const,
        reason: 'transaction_conflict' as const,
      })),
      updateLedgerEntrySideEffects: vi.fn(async () => null),
    };

    const response = await handleEnforcementSubmit(
      { formNonce: 'nonce-1', ruleId: 'rule-general' },
      {
        ...harness.dependencies,
        repository,
      }
    );

    expect(response.showToast).toContain('busy saving this action');
    expect(harness.post.addComment).not.toHaveBeenCalled();
  });
});
