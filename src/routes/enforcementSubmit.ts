import type { UiResponse } from '@devvit/web/shared';
import type { Comment, Post } from '@devvit/web/server';
import type { T1, T3 } from '@devvit/shared-types/tid.js';
import type { ConfigRepository } from '../core/configRepository';
import {
  ACTION_LABELS,
  type LedgerEntry,
  type PublicCommentOptionStatus,
  type SideEffects,
  type TargetKind,
} from '../core/domain';
import {
  buildLedgerEntry,
  enforcementRuleOptionLabel,
  findEnabledRule,
  normalizeSelectValue,
  type TargetSnapshot,
} from '../core/enforcement';
import { getTargetAuthorUserKey, normalizeUsername } from '../core/identity';
import type {
  LedgerRepository,
  FormNonceRecord,
} from '../core/ledgerRepository';
import { logError, logInfo, logWarn, type LogDetails } from '../core/logging';
import {
  executeSideEffects,
  persistFinalSideEffects,
  type ExecuteSideEffectsInput,
  type SideEffectRedditClient,
} from '../core/sideEffects';
import {
  PUBLIC_PLACEHOLDERS,
  validateTemplatePlaceholders,
} from '../core/templates';
import { canEnforceWithPermissions } from './permissions';

export type EnforcementFormValues = {
  formNonce?: string | string[];
  ruleId?: string | string[];
  moderatorNote?: string;
  publicCommentOverride?: string;
};

type TargetState = {
  target: Post | Comment;
  parentPost?: Post;
};

const TARGET_MISMATCH_TOAST =
  'Selected content no longer matches this StrikeLedger form. Reopen the action.';

type CurrentModeratorUser = {
  username: string;
  getModPermissionsForSubreddit(subredditName: string): Promise<string[]>;
};

export type EnforcementSubmitRedditClient = SideEffectRedditClient & {
  getPostById(id: T3): Promise<Post>;
  getCommentById(id: T1): Promise<Comment>;
  getCurrentUser(): Promise<CurrentModeratorUser | null | undefined>;
};

export type EnforcementSubmitDependencies = {
  repository: Pick<
    LedgerRepository,
    | 'getFormNonce'
    | 'resolveExistingLedgerSubmission'
    | 'createLedgerEntry'
    | 'updateLedgerEntrySideEffects'
  >;
  configRepository: Pick<ConfigRepository, 'getConfig'>;
  reddit: EnforcementSubmitRedditClient;
  getCurrentSubredditName: () => Promise<string>;
  nowMs?: () => number;
  createEntryId?: () => string;
  executeSideEffects?: (input: ExecuteSideEffectsInput) => Promise<LedgerEntry>;
};

const trimOptional = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
};

const fetchTargetState = async (
  reddit: EnforcementSubmitRedditClient,
  nonce: FormNonceRecord
): Promise<TargetState> => {
  if (nonce.targetKind === 'post') {
    return { target: await reddit.getPostById(nonce.targetId as T3) };
  }

  const comment = await reddit.getCommentById(nonce.targetId as T1);
  const parentPost = await reddit.getPostById(comment.postId);
  return { target: comment, parentPost };
};

const getCurrentModeratorUsername = async (
  reddit: EnforcementSubmitRedditClient,
  subredditName: string
): Promise<string | null> => {
  const user = await reddit.getCurrentUser();
  if (!user) {
    return null;
  }

  const permissions = await user.getModPermissionsForSubreddit(subredditName);

  return canEnforceWithPermissions(permissions) ? user.username : null;
};

const validateTargetPreconditions = (
  nonce: FormNonceRecord,
  state: TargetState
): string | null => {
  if (state.target.locked) {
    return 'Locked content cannot be warned.';
  }

  if (state.parentPost?.locked) {
    return 'Comments on locked posts cannot be warned.';
  }

  if (state.parentPost?.removedByCategory === 'deleted') {
    return 'Comments on deleted posts cannot be warned.';
  }

  if (nonce.action === 'warn_remove' && state.target.removed) {
    return 'Already removed content cannot be warned and removed.';
  }

  if (nonce.action === 'warn_nsfw') {
    if (nonce.targetKind !== 'post') {
      return 'Warn and mark NSFW can only apply to posts.';
    }

    if ((state.target as Post).nsfw) {
      return 'Already NSFW posts cannot be warned and marked NSFW.';
    }
  }

  return null;
};

const hasExpectedTargetKind = (
  targetId: string,
  targetKind: TargetKind
): boolean =>
  targetKind === 'post' ? targetId.startsWith('t3_') : targetId.startsWith('t1_');

const getComparableUsername = (
  username: string | undefined
): string | null => {
  if (username === undefined) {
    return null;
  }

  const normalized = normalizeUsername(username);
  return normalized && normalized !== '[deleted]' && normalized !== '[unknown]'
    ? normalized
    : null;
};

const getNonceComparableUsername = (nonce: FormNonceRecord): string | null =>
  getComparableUsername(nonce.authorName);

const targetAuthorMatchesNonce = (
  nonce: FormNonceRecord,
  target: Post | Comment
): boolean => {
  const currentAuthorId = target.authorId?.trim();
  const nonceAuthorId = nonce.authorId.trim();
  if (!currentAuthorId || currentAuthorId !== nonceAuthorId) {
    return false;
  }

  const currentUsername = getComparableUsername(target.authorName);
  const nonceUsername = getNonceComparableUsername(nonce);
  if (currentUsername && nonceUsername && currentUsername !== nonceUsername) {
    return false;
  }

  return true;
};

const validateRefetchedTarget = (
  nonce: FormNonceRecord,
  state: TargetState
): string | null => {
  if (state.target.id !== nonce.targetId) {
    return 'target_id_mismatch';
  }

  if (!hasExpectedTargetKind(state.target.id, nonce.targetKind)) {
    return 'target_kind_mismatch';
  }

  if (
    state.target.subredditName.trim().toLowerCase() !==
    nonce.subredditName.trim().toLowerCase()
  ) {
    return 'subreddit_mismatch';
  }

  if (!targetAuthorMatchesNonce(nonce, state.target)) {
    return 'author_mismatch';
  }

  return null;
};

const buildTargetSnapshot = (
  nonce: FormNonceRecord,
  state: TargetState
): TargetSnapshot | null => {
  const userKey = getTargetAuthorUserKey(nonce);
  if (!userKey) {
    return null;
  }
  const target = state.target;

  return {
    targetId: nonce.targetId,
    targetKind: nonce.targetKind as TargetKind,
    ...(nonce.targetKind === 'post'
      ? { targetPostId: nonce.targetId }
      : state.parentPost?.id
        ? { targetPostId: state.parentPost.id }
        : {}),
    targetPermalink: target.permalink,
    subredditName: nonce.subredditName,
    author: {
      userKey,
      authorId: nonce.authorId,
      ...(nonce.authorName !== undefined
        ? { authorName: nonce.authorName }
        : {}),
    },
  };
};

const SIDE_EFFECT_LABELS: Record<
  Exclude<keyof SideEffects, 'publicCommentOptions'>,
  string
> = {
  publicComment: 'public comment',
  remove: 'remove target',
  markNsfw: 'mark NSFW',
  modNote: 'native mod note',
  userNotice: 'private user notice',
  reversalModNote: 'reversal native mod note',
  reversalUserNotice: 'reversal private user notice',
};

const PUBLIC_COMMENT_OPTION_LABELS: Record<
  keyof PublicCommentOptionStatus,
  string
> = {
  distinguish: 'distinguish warning comment',
  sticky: 'sticky warning comment',
  lock: 'lock warning comment',
};

export const failedSideEffectLabels = (sideEffects: SideEffects): string[] => {
  const labels: string[] = [];
  for (const [name, label] of Object.entries(SIDE_EFFECT_LABELS)) {
    if (sideEffects[name as keyof typeof SIDE_EFFECT_LABELS] === 'failed') {
      labels.push(label);
    }
  }

  for (const [name, status] of Object.entries(
    sideEffects.publicCommentOptions ?? {}
  )) {
    if (status === 'failed') {
      labels.push(
        PUBLIC_COMMENT_OPTION_LABELS[
          name as keyof PublicCommentOptionStatus
        ]
      );
    }
  }

  return labels;
};

export const formatCreatedToast = (
  entry: LedgerEntry,
  activeTotal: number | null,
  wasIdempotent = false
): string => {
  const prefix = wasIdempotent ? 'Strike already recorded' : 'Strike recorded';
  const total =
    activeTotal === null
      ? 'Active total is unavailable.'
      : `Active total: ${activeTotal}.`;
  if (activeTotal === null && !wasIdempotent) {
    return `${prefix}. ${total} StrikeLedger stopped before Reddit actions.`;
  }
  if (entry.status === 'pending') {
    return `${prefix}. ${total} Reddit actions are pending or unconfirmed. Check History.`;
  }
  if (entry.status === 'partial') {
    const failedLabels = failedSideEffectLabels(entry.sideEffects);
    const detail =
      failedLabels.length > 0
        ? failedLabels.join(', ')
        : 'unknown Reddit side effect';
    return `${prefix}, but failed Reddit side effects: ${detail}. ${total}`;
  }

  return `${prefix}: ${ACTION_LABELS[entry.action]} for ${entry.ruleLabel}. ${total}`;
};

const buildEntryLogDetails = (
  entry: LedgerEntry,
  activeTotal: number | null
): LogDetails => ({
  entryId: entry.entryId,
  subredditName: entry.subredditName,
  moderatorUsername: entry.moderatorUsername,
  username: entry.username,
  userKey: entry.userKey,
  targetId: entry.targetId,
  targetKind: entry.targetKind,
  action: entry.action,
  ruleId: entry.ruleId,
  status: entry.status,
  activeTotal,
  publicComment: entry.sideEffects.publicComment,
  remove: entry.sideEffects.remove,
  markNsfw: entry.sideEffects.markNsfw,
  modNote: entry.sideEffects.modNote,
  userNotice: entry.sideEffects.userNotice,
});

export const handleEnforcementSubmit = async (
  values: EnforcementFormValues,
  dependencies: EnforcementSubmitDependencies
): Promise<UiResponse> => {
  const getNowMs = dependencies.nowMs ?? (() => Date.now());
  const createEntryId =
    dependencies.createEntryId ?? (() => crypto.randomUUID());
  const runSideEffects = dependencies.executeSideEffects ?? executeSideEffects;
  const formNonce = normalizeSelectValue(values.formNonce);
  const ruleId = normalizeSelectValue(values.ruleId);

  if (!formNonce || !ruleId) {
    logWarn('enforcement.submit.invalid', {
      hasFormNonce: formNonce !== null,
      hasRuleId: ruleId !== null,
    });
    return { showToast: 'StrikeLedger form is missing required fields.' };
  }

  const nonce = await dependencies.repository.getFormNonce(formNonce);
  if (!nonce) {
    logWarn('enforcement.submit.nonce_missing', {
      ruleId,
    });
    return { showToast: 'StrikeLedger form expired. Reopen the action.' };
  }

  const subredditName = await dependencies.getCurrentSubredditName();
  if (
    nonce.subredditName.trim().toLowerCase() !==
    subredditName.trim().toLowerCase()
  ) {
    logWarn('enforcement.submit.subreddit_mismatch', {
      subredditName,
      nonceSubredditName: nonce.subredditName,
      targetId: nonce.targetId,
      targetKind: nonce.targetKind,
    });
    return { showToast: TARGET_MISMATCH_TOAST };
  }
  const moderatorUsername = await getCurrentModeratorUsername(
    dependencies.reddit,
    subredditName
  );
  if (!moderatorUsername || moderatorUsername !== nonce.moderatorUsername) {
    logWarn('enforcement.submit.moderator_mismatch', {
      action: nonce.action,
      targetId: nonce.targetId,
      targetKind: nonce.targetKind,
      subredditName: nonce.subredditName,
      expectedModeratorUsername: nonce.moderatorUsername,
      actualModeratorUsername: moderatorUsername,
    });
    return {
      showToast:
        'StrikeLedger form can only be submitted by the moderator who opened it.',
    };
  }

  const nowMs = getNowMs();
  const existingResult =
    await dependencies.repository.resolveExistingLedgerSubmission({
      formNonce,
      targetId: nonce.targetId,
      targetKind: nonce.targetKind,
      subredditName: nonce.subredditName,
      action: nonce.action,
      ruleId,
      moderatorUsername,
      submittedAtMs: nowMs,
      nowMs,
      getConfig: () => dependencies.configRepository.getConfig(),
    });
  switch (existingResult.status) {
    case 'none':
      break;
    case 'idempotent':
      logInfo(
        'enforcement.submit.idempotent',
        buildEntryLogDetails(existingResult.entry, existingResult.activeTotal)
      );
      return {
        showToast: formatCreatedToast(
          existingResult.entry,
          existingResult.activeTotal,
          true
        ),
      };
    case 'duplicate':
      logWarn('enforcement.submit.duplicate', {
        existingEntryId: existingResult.existingEntry.entryId,
        subredditName: nonce.subredditName,
        moderatorUsername,
        targetId: nonce.targetId,
        targetKind: nonce.targetKind,
        action: nonce.action,
        ruleId,
      });
      return {
        showToast: `Duplicate blocked. Existing entry: ${existingResult.existingEntry.entryId}.`,
      };
    case 'blocked':
      logWarn('enforcement.submit.blocked', {
        subredditName: nonce.subredditName,
        moderatorUsername,
        targetId: nonce.targetId,
        targetKind: nonce.targetKind,
        action: nonce.action,
        ruleId,
        reason: existingResult.reason,
      });
      if (existingResult.reason === 'transaction_conflict') {
        return {
          showToast:
            'StrikeLedger was busy saving this action. Reopen the action and try again.',
        };
      }

      return { showToast: 'StrikeLedger form expired. Reopen the action.' };
  }

  const publicCommentOverride = trimOptional(values.publicCommentOverride);
  if (publicCommentOverride !== undefined) {
    const templateIssues = validateTemplatePlaceholders(
      'publicCommentOverride',
      publicCommentOverride,
      PUBLIC_PLACEHOLDERS
    );
    if (templateIssues.length > 0) {
      logWarn('enforcement.submit.invalid_public_override', {
        ruleId,
        action: nonce.action,
        targetId: nonce.targetId,
        targetKind: nonce.targetKind,
        subredditName: nonce.subredditName,
        moderatorUsername: nonce.moderatorUsername,
        issueCount: templateIssues.length,
      });
      return {
        showToast:
          'Public comment override contains a private or unsupported placeholder.',
      };
    }
  }

  let targetState: TargetState;
  try {
    targetState = await fetchTargetState(dependencies.reddit, nonce);
  } catch (error) {
    logError(
      'enforcement.submit.target_fetch_failed',
      {
        action: nonce.action,
        targetId: nonce.targetId,
        targetKind: nonce.targetKind,
        subredditName: nonce.subredditName,
        moderatorUsername: nonce.moderatorUsername,
      },
      error
    );
    return { showToast: 'StrikeLedger could not re-check the selected content.' };
  }

  const targetMismatch = validateRefetchedTarget(nonce, targetState);
  if (targetMismatch) {
    logWarn('enforcement.submit.target_mismatch', {
      action: nonce.action,
      targetId: nonce.targetId,
      actualTargetId: targetState.target.id,
      targetKind: nonce.targetKind,
      subredditName: nonce.subredditName,
      actualSubredditName: targetState.target.subredditName,
      moderatorUsername: nonce.moderatorUsername,
      reason: targetMismatch,
    });
    return { showToast: TARGET_MISMATCH_TOAST };
  }

  const preconditionFailure = validateTargetPreconditions(nonce, targetState);
  if (preconditionFailure) {
    logWarn('enforcement.submit.precondition_failed', {
      action: nonce.action,
      targetId: nonce.targetId,
      targetKind: nonce.targetKind,
      subredditName: nonce.subredditName,
      moderatorUsername: nonce.moderatorUsername,
      reason: preconditionFailure,
    });
    return { showToast: preconditionFailure };
  }

  const moderatorNote = trimOptional(values.moderatorNote);
  const targetSnapshot = buildTargetSnapshot(nonce, targetState);
  if (!targetSnapshot) {
    logWarn('enforcement.submit.no_author', {
      action: nonce.action,
      targetId: nonce.targetId,
      targetKind: nonce.targetKind,
      subredditName: nonce.subredditName,
      moderatorUsername,
    });
    return { showToast: 'StrikeLedger cannot warn content without an author.' };
  }

  const config = await dependencies.configRepository.getConfig();
  const rule = findEnabledRule(ruleId, config);
  if (!rule) {
    logWarn('enforcement.submit.rule_disabled', {
      ruleId,
      action: nonce.action,
      targetId: nonce.targetId,
      targetKind: nonce.targetKind,
      subredditName: nonce.subredditName,
      moderatorUsername: nonce.moderatorUsername,
    });
    return { showToast: 'Selected StrikeLedger rule is no longer enabled.' };
  }

  const displayedRule = nonce.ruleOptions?.find(({ value }) => value === ruleId);
  if (
    displayedRule?.label !== enforcementRuleOptionLabel(config, rule, nonce.action)
  ) {
    logWarn('enforcement.submit.rule_preview_changed', {
      ruleId,
      action: nonce.action,
      targetId: nonce.targetId,
      subredditName: nonce.subredditName,
      moderatorUsername,
    });
    return {
      showToast: 'StrikeLedger rule or points changed. Reopen the action to confirm.',
    };
  }

  const entry = buildLedgerEntry({
    entryId: createEntryId(),
    formNonce,
    action: nonce.action,
    rule,
    target: targetSnapshot,
    moderatorUsername,
    createdAtMs: nowMs,
    publicCommentOverrideUsed: publicCommentOverride !== undefined,
    ...(moderatorNote !== undefined ? { moderatorNote } : {}),
    config,
  });

  const result = await dependencies.repository.createLedgerEntry({
    entry,
    formNonce,
    submittedAtMs: nowMs,
    nowMs,
    config,
  });

  switch (result.status) {
    case 'write_unconfirmed':
      return {
        showToast: 'StrikeLedger could not confirm that the strike was saved. Check History before retrying.',
      };
    case 'created': {
      if (result.activeTotal === null) {
        logInfo(
          'enforcement.submit.created',
          buildEntryLogDetails(result.entry, result.activeTotal)
        );
        return { showToast: formatCreatedToast(result.entry, result.activeTotal) };
      }

      const updatedEntry = await runSideEffects({
        entry: result.entry,
        activeTotal: result.activeTotal,
        target: targetState.target,
        reddit: dependencies.reddit,
        config,
        ...(publicCommentOverride !== undefined
          ? { publicCommentOverride }
          : {}),
        persistEntry: async (checkpointEntry) => {
          await dependencies.repository.updateLedgerEntrySideEffects(
            checkpointEntry
          );
        },
      });
      const savedEntry = await persistFinalSideEffects(updatedEntry, (entry) =>
        dependencies.repository.updateLedgerEntrySideEffects(entry)
      );
      if (!savedEntry) {
        return {
          showToast: `Strike recorded. Active total: ${result.activeTotal}. Could not confirm the saved Reddit side-effect status.`,
        };
      }

      logInfo(
        'enforcement.submit.created',
        buildEntryLogDetails(savedEntry, result.activeTotal)
      );

      return {
        showToast: formatCreatedToast(savedEntry, result.activeTotal),
      };
    }
    case 'idempotent':
      logInfo(
        'enforcement.submit.idempotent',
        buildEntryLogDetails(result.entry, result.activeTotal)
      );
      return {
        showToast: formatCreatedToast(result.entry, result.activeTotal, true),
      };
    case 'duplicate':
      logWarn('enforcement.submit.duplicate', {
        entryId: entry.entryId,
        existingEntryId: result.existingEntry.entryId,
        subredditName: entry.subredditName,
        moderatorUsername: entry.moderatorUsername,
        username: entry.username,
        userKey: entry.userKey,
        targetId: entry.targetId,
        targetKind: entry.targetKind,
        action: entry.action,
        ruleId: entry.ruleId,
      });
      return {
        showToast: `Duplicate blocked. Existing entry: ${result.existingEntry.entryId}.`,
      };
    case 'blocked':
      logWarn('enforcement.submit.blocked', {
        entryId: entry.entryId,
        subredditName: entry.subredditName,
        moderatorUsername: entry.moderatorUsername,
        targetId: entry.targetId,
        targetKind: entry.targetKind,
        action: entry.action,
        ruleId: entry.ruleId,
        reason: result.reason,
      });
      if (result.reason === 'target_deleted') {
        return { showToast: 'StrikeLedger cannot warn deleted content.' };
      }

      if (result.reason === 'config_revision_changed') {
        return {
          showToast: 'StrikeLedger settings changed. Reopen the action to confirm.',
        };
      }

      if (result.reason === 'transaction_conflict') {
        return {
          showToast:
            'StrikeLedger was busy saving this action. Reopen the action and try again.',
        };
      }

      return { showToast: 'StrikeLedger form expired. Reopen the action.' };
  }
};
