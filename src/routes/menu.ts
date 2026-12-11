import { Hono, type HonoRequest } from 'hono';
import type { UiResponse } from '@devvit/web/shared';
import { reddit, redis, settings } from '@devvit/web/server';
import type { Comment, Post } from '@devvit/web/server';
import type { FormField } from '@devvit/shared-types/shared/form.js';
import type { T1, T3 } from '@devvit/shared-types/tid.js';
import { DEFAULT_CONFIG } from '../core/config';
import { ConfigRepository } from '../core/configRepository';
import {
  DashboardRepository,
  createExpiringTimes,
  type DashboardView,
} from '../core/dashboard';
import { DevvitRedisStore } from '../core/devvitRedisStore';
import {
  ACTION_LABELS,
  type StrikeAction,
  type StrikeLedgerConfig,
  type TargetKind,
} from '../core/domain';
import {
  createFormNonceRecordTimes,
  enforcementRuleOptionLabel,
  getEnabledRules,
  type TargetAuthorSnapshot,
} from '../core/enforcement';
import { getUserKey } from '../core/identity';
import {
  LedgerRepository,
  type FormNonceRecord,
} from '../core/ledgerRepository';
import { logError, logInfo, logWarn } from '../core/logging';
import { getModeratorAccess, type ModeratorAccess } from './permissions';
import { readJsonObject } from './requestBody';
import { getCurrentSubredditName } from './subredditContext';

export const menu = new Hono();

const getRepository = () => new LedgerRepository(new DevvitRedisStore(redis));
const getDashboardRepository = () =>
  new DashboardRepository(new DevvitRedisStore(redis));
const getConfigRepository = () =>
  new ConfigRepository(new DevvitRedisStore(redis), settings);

type DashboardPost = Pick<Post, 'id' | 'permalink' | 'subredditName' | 'url'>;
const DASHBOARD_TITLE = 'StrikeLedger dashboard';
const DASHBOARD_RECOVERY_LIMIT = 50;

type DashboardPostResolution =
  | { post: DashboardPost }
  | { response: UiResponse };

const isMissingDashboardPostError = (
  error: unknown,
  postId: string
): boolean => error instanceof Error && error.message === `no post ${postId}`;

const dashboardNavigateTarget = (
  post: DashboardPost
): NonNullable<UiResponse['navigateTo']> => ({
  url: post.url,
  permalink: post.permalink,
});

const getStoredDashboardPost = async (
  subredditName: string
): Promise<DashboardPost | null | undefined> => {
  const dashboardRepository = getDashboardRepository();
  const record = await dashboardRepository.getDashboardPost(subredditName);
  if (!record) {
    return null;
  }

  try {
    const post = await reddit.getPostById(record.postId as T3);
    if (post.subredditName.toLowerCase() !== subredditName.toLowerCase()) {
      await dashboardRepository.clearDashboardPost(record.postId);
      return null;
    }

    return post;
  } catch (error) {
    if (isMissingDashboardPostError(error, record.postId)) {
      logWarn('dashboard.post_missing', {
        subredditName,
        postId: record.postId,
      });
      await dashboardRepository.clearDashboardPost(record.postId);
      return null;
    }

    logError(
      'dashboard.post_unreadable',
      {
        subredditName,
        postId: record.postId,
      },
      error
    );
    return undefined;
  }
};

const recoverDashboardPost = async (
  subredditName: string,
  attempt: { token: string; startedAtMs: number }
): Promise<Post | null> => {
  const appUser = await reddit.getAppUser();
  if (!appUser) {
    throw new Error('StrikeLedger app account is unavailable.');
  }
  const posts = await reddit
    .getPostsByUser({
      username: appUser.username,
      sort: 'new',
      limit: DASHBOARD_RECOVERY_LIMIT,
    })
    .all();
  // Allow for Reddit's timestamp precision and differences between server clocks.
  const earliestMs = attempt.startedAtMs - 60_000;
  for (const post of posts) {
    if (
      post.createdAt.getTime() >= earliestMs &&
      post.authorId === appUser.id &&
      post.subredditName.toLowerCase() === subredditName.toLowerCase() &&
      post.title === DASHBOARD_TITLE &&
      (await post.getPostData())?.dashboardCreationToken === attempt.token
    ) {
      return post;
    }
  }
  if (
    posts.length >= DASHBOARD_RECOVERY_LIMIT &&
    posts.every((post) => post.createdAt.getTime() >= earliestMs)
  ) {
    throw new Error(
      'The Reddit post listing does not cover the dashboard creation attempt.'
    );
  }
  return null;
};

const createDashboardPost = async (
  subredditName: string,
  nowMs: number
): Promise<DashboardPost | null> => {
  const dashboardRepository = getDashboardRepository();
  let decision = await dashboardRepository.claimDashboardPostCreation(
    subredditName,
    nowMs
  );
  if (decision.status === 'recover') {
    const { attempt } = decision;
    const existing = await recoverDashboardPost(subredditName, attempt);
    if (existing) {
      await dashboardRepository.completeDashboardPostCreation(
        {
          postId: existing.id,
          subredditName,
          createdAtMs: existing.createdAt.getTime(),
          updatedAtMs: nowMs,
        },
        attempt.token
      );
      logInfo('dashboard.post_recovered', { subredditName, postId: existing.id });
      return existing;
    }
    decision = await dashboardRepository.claimDashboardPostCreation(
      subredditName,
      nowMs,
      attempt.token
    );
  }
  if (decision.status !== 'claimed') {
    return null;
  }

  const post = await reddit.submitCustomPost({
    subredditName,
    title: DASHBOARD_TITLE,
    entry: 'dashboard',
    postData: { dashboardCreationToken: decision.attempt.token },
    textFallback: {
      text: 'StrikeLedger moderation dashboard.',
    },
  });

  await dashboardRepository.completeDashboardPostCreation(
    {
      postId: post.id,
      subredditName,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    },
    decision.attempt.token
  );
  logInfo('dashboard.post_created', {
    subredditName,
    postId: post.id,
  });

  return post;
};

const resolveDashboardPost = async (
  subredditName: string,
  access: ModeratorAccess,
  allowCreate: boolean,
  nowMs: number
): Promise<DashboardPostResolution> => {
  const storedPost = await getStoredDashboardPost(subredditName);
  if (storedPost) {
    return { post: storedPost };
  }

  if (storedPost === undefined) {
    return {
      response: {
        showToast:
          'StrikeLedger dashboard is temporarily unavailable. Please try again.',
      },
    };
  }

  if (allowCreate && access.canManage) {
    try {
      const post = (await createDashboardPost(subredditName, nowMs)) ??
        (await getStoredDashboardPost(subredditName));
      if (post) {
        return { post };
      }
      return {
        response: {
          showToast:
            'StrikeLedger dashboard setup is in progress. Please try again shortly.',
        },
      };
    } catch (error) {
      logError('dashboard.post_create_failed', { subredditName }, error);
      return {
        response: {
          showToast:
            'StrikeLedger could not confirm dashboard setup. Open Admin again shortly to check.',
        },
      };
    }
  }

  logWarn('dashboard.post_missing', {
    subredditName,
    moderatorUsername: access.username,
    allowCreate,
    canManage: access.canManage,
  });

  return {
    response: {
      showToast:
        'StrikeLedger dashboard has not been created. A moderator with all permission must open Admin first.',
    },
  };
};

const saveBootstrapAndNavigate = async (
  post: DashboardPost,
  subredditName: string,
  access: ModeratorAccess,
  view: DashboardView,
  nowMs: number,
  contextToken?: string
): Promise<UiResponse> => {
  const times = createExpiringTimes(nowMs);

  await getDashboardRepository().saveDashboardBootstrap({
    view,
    subredditName,
    moderatorUsername: access.username,
    ...(contextToken !== undefined ? { contextToken } : {}),
    ...times,
  });
  logInfo('dashboard.navigate', {
    view,
    subredditName,
    moderatorUsername: access.username,
    hasContextToken: contextToken !== undefined,
  });

  return { navigateTo: dashboardNavigateTarget(post) };
};

const buildRuleOptions = (config: StrikeLedgerConfig, action: StrikeAction) =>
  getEnabledRules(config).map((rule) => ({
    label: enforcementRuleOptionLabel(config, rule, action),
    value: rule.id,
  }));

export const buildEnforcementFields = (
  formNonce: string,
  action: StrikeAction,
  config: StrikeLedgerConfig
): FormField[] => [
  {
    name: 'ruleId',
    label: 'Rule',
    type: 'select',
    options: buildRuleOptions(config, action),
    required: true,
    defaultValue: [
      getEnabledRules(config)[0]?.id ??
        DEFAULT_CONFIG.rules[0]?.id ??
        'rule-general',
    ],
  },
  {
    name: 'moderatorNote',
    label: 'Moderator note',
    type: 'paragraph',
    required: false,
    helpText: 'Internal note stored with this ledger entry.',
  },
  {
    name: 'publicCommentOverride',
    label: 'Public comment override',
    type: 'paragraph',
    required: false,
    helpText: 'Leave blank to use the configured public template.',
  },
  {
    name: 'confirmation',
    label: 'Confirmation',
    type: 'string',
    defaultValue: `Action: ${ACTION_LABELS[action]}. Point value is shown in the selected rule.`,
    disabled: true,
  },
  {
    name: 'formNonce',
    label: 'Form token',
    type: 'select',
    required: true,
    options: [{ label: 'Current moderation action', value: formNonce }],
    defaultValue: [formNonce],
  },
];

const buildEnforcementForm = (
  formNonce: string,
  action: StrikeAction,
  config: StrikeLedgerConfig
) => ({
  title: `StrikeLedger: ${ACTION_LABELS[action]}`,
  acceptLabel: ACTION_LABELS[action],
  cancelLabel: 'Cancel',
  fields: buildEnforcementFields(formNonce, action, config),
});

const snapshotAuthor = (
  authorId: string | undefined,
  authorName: string | undefined
): TargetAuthorSnapshot | null => {
  const userKey = getUserKey({
    ...(authorId !== undefined ? { userId: authorId } : {}),
  });
  if (!userKey) {
    return null;
  }

  return {
    userKey,
    authorId: authorId?.trim() ?? '',
    ...(authorName !== undefined ? { authorName } : {}),
  };
};

const buildNonceRecord = (
  target: Post | Comment,
  author: TargetAuthorSnapshot,
  targetKind: TargetKind,
  action: StrikeAction,
  moderatorUsername: string,
  nowMs: number,
  config: StrikeLedgerConfig
): FormNonceRecord => {
  const nonce = crypto.randomUUID();
  const times = createFormNonceRecordTimes(nowMs);

  return {
    nonce,
    targetId: target.id,
    targetKind,
    subredditName: target.subredditName,
    userKey: author.userKey,
    authorId: author.authorId,
    ...(author.authorName !== undefined
      ? { authorName: author.authorName }
      : {}),
    action,
    ruleOptions: buildRuleOptions(config, action),
    moderatorUsername,
    ...times,
  };
};

const unavailableTarget: UiResponse = {
  showToast: 'StrikeLedger could not load the selected content.',
};

const readTargetRequest = async (request: HonoRequest) => {
  const body = await readJsonObject(request);
  const targetId = body?.targetId;
  if (typeof targetId !== 'string' || targetId.length === 0) {
    return null;
  }
  const targetKind: TargetKind = body?.location === 'comment' ? 'comment' : 'post';
  return { targetId, targetKind };
};

const loadMenuTarget = async (
  targetId: string,
  targetKind: TargetKind
): Promise<Post | Comment | null> => {
  try {
    const target = targetKind === 'post'
      ? await reddit.getPostById(targetId as T3)
      : await reddit.getCommentById(targetId as T1);
    const subredditName = await getCurrentSubredditName();
    if (
      target.id !== targetId ||
      target.subredditName.toLowerCase() !== subredditName.toLowerCase()
    ) {
      logWarn('menu.target_mismatch', {
        targetId,
        targetKind,
        subredditName,
        returnedTargetId: target.id,
        returnedSubredditName: target.subredditName,
      });
      return null;
    }

    return target;
  } catch (error) {
    logError('menu.target_unavailable', { targetId, targetKind }, error);
    return null;
  }
};

const openEnforcementForm = async (
  targetId: string,
  action: StrikeAction,
  targetKind: TargetKind
): Promise<UiResponse> => {
  const nowMs = Date.now();
  const target = await loadMenuTarget(targetId, targetKind);
  if (!target) {
    return unavailableTarget;
  }
  const access = await getModeratorAccess(target.subredditName);

  if (!access?.canEnforce) {
    logWarn('menu.enforcement.denied', {
      action,
      targetKind,
      targetId: target.id,
      subredditName: target.subredditName,
      moderatorUsername: access?.username,
    });
    return {
      showToast: 'StrikeLedger requires posts or all moderator permission.',
    };
  }

  const author = snapshotAuthor(target.authorId, target.authorName);
  if (!author) {
    logWarn('menu.enforcement.no_author', {
      action,
      targetKind,
      targetId: target.id,
      subredditName: target.subredditName,
      moderatorUsername: access.username,
    });
    return { showToast: 'StrikeLedger cannot warn content without an author.' };
  }

  const config = await getConfigRepository().getConfig();
  const nonceRecord = buildNonceRecord(
    target,
    author,
    targetKind,
    action,
    access.username,
    nowMs,
    config
  );
  await getRepository().saveFormNonce(nonceRecord);
  logInfo('menu.enforcement.form_opened', {
    action,
    targetKind,
    targetId: target.id,
    subredditName: target.subredditName,
    moderatorUsername: access.username,
  });

  return {
    showForm: {
      name: 'strikeledgerEnforcement',
      form: buildEnforcementForm(nonceRecord.nonce, action, config),
    },
  };
};

const buildViewContext = (
  target: Post | Comment,
  targetKind: TargetKind,
  nowMs: number,
  allowTargetOnly: boolean
) => {
  const author = snapshotAuthor(target.authorId, target.authorName);
  if (!author && !allowTargetOnly) {
    return null;
  }

  return {
    token: crypto.randomUUID(),
    targetId: target.id,
    targetKind,
    subredditName: target.subredditName,
    ...(author ?? {}),
    ...createExpiringTimes(nowMs),
  };
};

const openTargetDashboardView = async (
  targetId: string,
  targetKind: TargetKind,
  view: Extract<DashboardView, 'history' | 'profile'>
): Promise<UiResponse> => {
  const nowMs = Date.now();
  const target = await loadMenuTarget(targetId, targetKind);
  if (!target) {
    return unavailableTarget;
  }
  const access = await getModeratorAccess(target.subredditName);

  if (!access?.canRead) {
    logWarn('menu.dashboard.denied', {
      view,
      targetKind,
      targetId: target.id,
      subredditName: target.subredditName,
      moderatorUsername: access?.username,
    });
    return { showToast: 'StrikeLedger requires moderator permission.' };
  }

  const viewContext = buildViewContext(
    target,
    targetKind,
    nowMs,
    view === 'history'
  );
  if (!viewContext) {
    logWarn('menu.dashboard.no_author', {
      view,
      targetKind,
      targetId: target.id,
      subredditName: target.subredditName,
      moderatorUsername: access.username,
    });
    return { showToast: 'StrikeLedger cannot open a profile without an author.' };
  }

  const resolution = await resolveDashboardPost(
    target.subredditName,
    access,
    access.canManage,
    nowMs
  );
  if ('response' in resolution) {
    return resolution.response;
  }

  await getDashboardRepository().saveViewContext(viewContext);
  return saveBootstrapAndNavigate(
    resolution.post,
    target.subredditName,
    access,
    view,
    nowMs,
    viewContext.token
  );
};

const openSettingsDashboard = async (): Promise<UiResponse> => {
  const nowMs = Date.now();
  const subredditName = await getCurrentSubredditName();
  const access = await getModeratorAccess(subredditName);

  if (!access?.canRead) {
    logWarn('menu.settings.denied', {
      subredditName,
      moderatorUsername: access?.username,
    });
    return { showToast: 'StrikeLedger requires moderator permission.' };
  }

  const resolution = await resolveDashboardPost(
    subredditName,
    access,
    true,
    nowMs
  );
  if ('response' in resolution) {
    return resolution.response;
  }

  return saveBootstrapAndNavigate(
    resolution.post,
    subredditName,
    access,
    'settings',
    nowMs
  );
};

const enforcementMenuRoutes = [
  ['/warn-post', 'warn', 'post'],
  ['/warn-comment', 'warn', 'comment'],
  ['/warn-remove-post', 'warn_remove', 'post'],
  ['/warn-remove-comment', 'warn_remove', 'comment'],
  ['/warn-nsfw-post', 'warn_nsfw', 'post'],
] as const;

for (const [path, action, targetKind] of enforcementMenuRoutes) {
  menu.post(path, async (c) => {
    const target = await readTargetRequest(c.req);
    return c.json<UiResponse>(
      target
        ? await openEnforcementForm(target.targetId, action, targetKind)
        : unavailableTarget
    );
  });
}

const dashboardTargetRoutes = [
  ['/history', 'history'],
  ['/profile', 'profile'],
] as const;

for (const [path, view] of dashboardTargetRoutes) {
  menu.post(path, async (c) => {
    const target = await readTargetRequest(c.req);
    return c.json<UiResponse>(
      target
        ? await openTargetDashboardView(target.targetId, target.targetKind, view)
        : unavailableTarget
    );
  });
}

menu.post('/settings', async (c) =>
  c.json<UiResponse>(await openSettingsDashboard())
);
