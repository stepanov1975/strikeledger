import { Hono } from 'hono';
import { reddit, redis, settings } from '@devvit/web/server';
import { getUnnumberedRuleLabel } from '../core/config';
import { ConfigRepository } from '../core/configRepository';
import { DashboardRepository, type ViewContextRecord } from '../core/dashboard';
import { DevvitRedisStore } from '../core/devvitRedisStore';
import {
  ACTION_LABELS,
  type LedgerEntry,
  type StrikeLedgerConfig,
} from '../core/domain';
import { encodeHistoryCursor, parseHistoryCursor } from '../core/historyCursor';
import { getUserKey } from '../core/identity';
import { runLedgerCleanup } from '../core/ledgerCleanup';
import {
  canFinishReversalDelivery,
  getDisplayedSideEffects,
  isEnforcementInProgress,
  LedgerRepository,
} from '../core/ledgerRepository';
import { logInfo, logWarn, type LogDetails } from '../core/logging';
import { isRedisTransactionConflictError } from '../core/redisStore';
import { runReversal } from '../core/reversal';
import { calculateActivePoints } from '../core/scoring';
import { getModeratorAccess, type ModeratorAccess } from './permissions';
import { readJsonObject } from './requestBody';
import { getCurrentSubredditName } from './subredditContext';

export const api = new Hono();

const HISTORY_PAGE_SIZE = 25;
const INLINE_PROFILE_SUMMARY_ENTRY_LIMIT = 25;
const SELF_HISTORY_LIMIT = 25;

const getRepositories = () => {
  const store = new DevvitRedisStore(redis);
  return {
    store,
    configRepository: new ConfigRepository(store, settings),
    dashboardRepository: new DashboardRepository(store),
    ledgerRepository: new LedgerRepository(store),
  };
};

type ApiAccess = {
  subredditName: string;
  access: ModeratorAccess;
};

type UserViewContext = {
  subredditName: string;
  userKey?: string;
  targetId?: string;
  targetKind?: ViewContextRecord['targetKind'];
  authorName?: string;
};

type AuthorizedUserViewContextResult =
  | { status: 'ok'; context: UserViewContext | null }
  | { status: 'denied' };

type RedditRuleImport = {
  id: string;
  label: string;
  redditShortName: string;
  description: string;
  kind: string;
  violationReason: string;
  priority: number;
  enabled: true;
};

const getApiAccess = async (route: string): Promise<ApiAccess | null> => {
  const subredditName = await getCurrentSubredditName();
  const access = await getModeratorAccess(subredditName);

  if (!access?.canRead) {
    logWarn('api.access.denied', {
      route,
      subredditName,
      moderatorUsername: access?.username,
    });
    return null;
  }

  return { subredditName, access };
};

const parseHistoryOffset = (value: string | undefined): number | null => {
  if (value === undefined) {
    return 0;
  }

  const offset = Number(value);
  return Number.isSafeInteger(offset) &&
    offset >= 0 &&
    offset <= Number.MAX_SAFE_INTEGER - HISTORY_PAGE_SIZE - 1
    ? offset
    : null;
};

const trimString = (value: unknown): string | null =>
  typeof value === 'string' ? value.trim() : null;

const parseUserKeyInput = (rawUserKey: string | null): string | null =>
  rawUserKey?.startsWith('id:')
    ? getUserKey({ userId: rawUserKey.slice(3) })
    : null;

const trimUsernamePrefix = (username: string): string =>
  username.trim().replace(/^u\//i, '');

const buildImportedRuleLabel = (shortName: string, index: number): string => {
  const name = getUnnumberedRuleLabel(shortName);
  const ruleNumber = index + 1;

  return name ? `Rule ${ruleNumber} - ${name}` : `Rule ${ruleNumber}`;
};

const serializeRedditRuleImport = (
  rule: {
    shortName: string;
    description: string;
    kind: string;
    violationReason: string;
    priority: number;
  },
  index: number
): RedditRuleImport => ({
  id: `rule-${index + 1}`,
  label: buildImportedRuleLabel(rule.shortName, index),
  redditShortName: rule.shortName,
  description: rule.description,
  kind: rule.kind,
  violationReason: rule.violationReason,
  priority: rule.priority,
  enabled: true,
});

const getUserLookupContext = async (
  subredditName: string,
  rawUserKey: string | null,
  username: string | null,
  ledgerRepository: Pick<LedgerRepository, 'getHistoryPage'>
): Promise<UserViewContext | null> => {
  const userKey = parseUserKeyInput(rawUserKey);
  if (userKey) {
    const userId = userKey.slice(3) as `t2_${string}`;
    const { entries } = await ledgerRepository.getHistoryPage(
      { userKey },
      0,
      1,
      subredditName
    );
    const [entry] = entries;
    if (entry?.userId === userId && entry.userKey === userKey) {
      return { subredditName, userKey, authorName: entry.username };
    }

    const user = await reddit.getUserById(userId);
    return user?.id === userId
      ? { subredditName, userKey, authorName: user.username }
      : null;
  }

  const authorName = username ? trimUsernamePrefix(username) : null;
  if (!authorName) {
    return null;
  }

  const user = await reddit.getUserByUsername(authorName);
  const resolvedUserKey = user?.id ? getUserKey({ userId: user.id }) : null;
  if (!resolvedUserKey) {
    return null;
  }

  return {
    subredditName,
    userKey: resolvedUserKey,
    authorName: user?.username ?? authorName,
  };
};

const getContextUserKeys = (context: UserViewContext): string[] => {
  if (!context.userKey) {
    return [];
  }

  return [context.userKey];
};

const getAuthorizedViewContext = async (
  token: string | undefined,
  subredditName: string,
  dashboardRepository: DashboardRepository
): Promise<ViewContextRecord | null> => {
  if (!token) {
    return null;
  }

  const record = await dashboardRepository.getViewContext(token);
  if (!record) {
    return null;
  }

  return record.subredditName.toLowerCase() === subredditName.toLowerCase()
    ? record
    : null;
};

const getAuthorizedUserViewContext = async (
  token: string | undefined,
  subredditName: string,
  dashboardRepository: DashboardRepository,
  ledgerRepository: LedgerRepository,
  access: ModeratorAccess,
  rawUserKey: string | null = null,
  username: string | null = null
): Promise<AuthorizedUserViewContextResult> => {
  const tokenContext = await getAuthorizedViewContext(
    token,
    subredditName,
    dashboardRepository
  );
  if (tokenContext) {
    return { status: 'ok', context: tokenContext };
  }

  if ((rawUserKey || username) && !access.canManage) {
    return { status: 'denied' };
  }

  const lookupContext = await getUserLookupContext(
    subredditName,
    rawUserKey,
    username,
    ledgerRepository
  );
  if (!lookupContext) {
    return { status: 'ok', context: null };
  }

  return { status: 'ok', context: lookupContext };
};

const serializeEntry = (
  entry: LedgerEntry,
  nowMs: number,
  config: StrikeLedgerConfig
): Record<string, unknown> => ({
  entryId: entry.entryId,
  username: entry.username,
  targetId: entry.targetId,
  targetKind: entry.targetKind,
  targetPermalink: entry.targetPermalink,
  targetDeletedAtMs: entry.targetDeletedAtMs,
  action: entry.action,
  actionLabel: ACTION_LABELS[entry.action],
  ruleId: entry.ruleId,
  ruleLabel: entry.ruleLabel,
  originalPoints: entry.originalPoints,
  activePoints: calculateActivePoints(entry, config, nowMs),
  moderatorUsername: entry.moderatorUsername,
  moderatorNote: entry.moderatorNote,
  createdAtMs: entry.createdAtMs,
  status: entry.status,
  enforcementInProgress: isEnforcementInProgress(entry, nowMs),
  canFinishReversalDelivery: canFinishReversalDelivery(entry),
  sideEffects: getDisplayedSideEffects(entry, nowMs),
  publicCommentId: entry.publicCommentId,
  modNoteId: entry.modNoteId,
  userNoticeId: entry.userNoticeId,
  reversedAtMs: entry.reversedAtMs,
  reversedBy: entry.reversedBy,
  reversalSideEffectsStartedBy: entry.reversalSideEffectsStartedBy,
  reversalReason: entry.reversalReason,
  reversalNote: entry.reversalNote,
});

const serializeSelfSummaryEntry = (
  entry: LedgerEntry,
  nowMs: number,
  config: StrikeLedgerConfig
): Record<string, unknown> => ({
  createdAtMs: entry.createdAtMs,
  ruleLabel: entry.ruleLabel,
  activePoints: calculateActivePoints(entry, config, nowMs),
});

const buildReversalLogDetails = (
  entry: LedgerEntry,
  activeTotal: number,
  moderatorUsername: string
): LogDetails => ({
  entryId: entry.entryId,
  subredditName: entry.subredditName,
  moderatorUsername,
  reversedBy: entry.reversedBy,
  reversalSideEffectsStartedBy: entry.reversalSideEffectsStartedBy,
  username: entry.username,
  userKey: entry.userKey,
  targetId: entry.targetId,
  targetKind: entry.targetKind,
  action: entry.action,
  ruleId: entry.ruleId,
  status: entry.status,
  activeTotal,
  reversalModNote: entry.sideEffects.reversalModNote,
  reversalUserNotice: entry.sideEffects.reversalUserNotice,
});

const buildProfileSummary = (
  entries: LedgerEntry[],
  activeTotal: number,
  config: StrikeLedgerConfig,
  nowMs: number,
  hasMoreEntries: boolean,
  summaryEntryLimit: number
) => {
  const activeOriginalPoints = entries
    .filter((entry) => entry.status !== 'reversed')
    .reduce((total, entry) => total + entry.originalPoints, 0);
  const activePointsInSummary = entries.reduce(
    (total, entry) => total + calculateActivePoints(entry, config, nowMs),
    0
  );
  const originalPoints = entries.reduce(
    (total, entry) => total + entry.originalPoints,
    0
  );
  const reversedEntries = entries.filter(
    (entry) => entry.status === 'reversed'
  ).length;
  const removalsByRule = entries
    .filter((entry) => entry.sideEffects.remove === 'succeeded')
    .reduce<Record<string, number>>(
      (counts, entry) => {
        counts[entry.ruleLabel] = (counts[entry.ruleLabel] ?? 0) + 1;
        return counts;
      },
      Object.create(null) as Record<string, number>
    );

  return {
    activeTotal,
    originalPoints,
    decayedPoints: Math.max(0, activeOriginalPoints - activePointsInSummary),
    reversedEntries,
    removalsByRule,
    hasMoreEntries,
    summaryEntryLimit,
  };
};

api.get('/bootstrap', async (c) => {
  const subredditName = await getCurrentSubredditName();
  const access = await getModeratorAccess(subredditName);
  if (!access?.canRead) {
    logInfo('api.bootstrap.limited', {
      subredditName,
      username: access?.username,
    });
    return c.json({
      view: 'limited',
      subredditName,
      currentUsername: access?.username ?? null,
      hasPendingBootstrap: false,
    });
  }

  const { dashboardRepository } = getRepositories();
  const previewToken = c.req.query('contextToken') || undefined;
  if (
    previewToken &&
    !(await getAuthorizedViewContext(previewToken, subredditName, dashboardRepository))
  ) {
    return c.json({ error: 'invalid_context' }, 404);
  }
  const bootstrap = await dashboardRepository.consumeDashboardBootstrap(
    subredditName,
    access.username,
    previewToken
  );
  const contextToken = previewToken ?? bootstrap?.contextToken;
  const view = previewToken ? 'history' : bootstrap?.view ?? 'settings';
  logInfo('api.bootstrap.ok', {
    view,
    subredditName,
    moderatorUsername: access.username,
    hasContextToken: contextToken !== undefined,
  });

  return c.json({
    view,
    subredditName,
    currentUsername: access.username,
    moderatorUsername: access.username,
    hasPendingBootstrap: Boolean(previewToken) || bootstrap !== null,
    ...(contextToken ? { contextToken } : {}),
  });
});

api.get('/inline-profile-preview', async (c) => {
  const subredditName = await getCurrentSubredditName();
  const access = await getModeratorAccess(subredditName);
  const unavailable = {
    status: 'unavailable',
    subredditName,
    currentUsername: access?.username ?? null,
    ...(access?.canRead ? { moderatorUsername: access.username } : {}),
  };

  if (!access?.canRead) {
    return c.json(unavailable);
  }

  const { configRepository, dashboardRepository, ledgerRepository } =
    getRepositories();
  const bootstrap = await dashboardRepository.getDashboardBootstrap(
    subredditName,
    access.username
  );
  if (bootstrap?.view === 'history' && bootstrap.contextToken) {
    return c.json({
      status: 'history',
      contextToken: bootstrap.contextToken,
      subredditName,
      currentUsername: access.username,
      moderatorUsername: access.username,
    });
  }

  if (bootstrap?.view !== 'profile' || !bootstrap.contextToken) {
    return c.json(unavailable);
  }

  const context = await getAuthorizedViewContext(
    bootstrap.contextToken,
    subredditName,
    dashboardRepository
  );
  if (!context?.userKey) {
    return c.json(unavailable);
  }

  const profileContext = { ...context, userKey: context.userKey };
  const config = await configRepository.getConfig();
  const nowMs = Date.now();
  const activeTotal = await ledgerRepository.getCachedActiveTotal(
    profileContext.userKey,
    config,
    nowMs
  );
  if (activeTotal === null) {
    return c.json(unavailable);
  }

  const { entries, hasMoreEntries, incomplete } =
    await ledgerRepository.getUserLedgerPreview(
      profileContext.userKey,
      subredditName,
      INLINE_PROFILE_SUMMARY_ENTRY_LIMIT
    );
  if (incomplete) {
    return c.json(unavailable);
  }
  const summary = buildProfileSummary(
    entries,
    activeTotal,
    config,
    nowMs,
    hasMoreEntries,
    INLINE_PROFILE_SUMMARY_ENTRY_LIMIT
  );
  logInfo('api.inline_profile_preview.ok', {
    subredditName,
    moderatorUsername: access.username,
    userKey: profileContext.userKey,
    targetId: profileContext.targetId,
    targetKind: profileContext.targetKind,
    activeTotal: summary.activeTotal,
  });

  return c.json({
    status: 'available',
    contextToken: bootstrap.contextToken,
    context: profileContext,
    summary,
  });
});

api.get('/self-summary', async (c) => {
  const subredditName = await getCurrentSubredditName();
  const user = await reddit.getCurrentUser();
  if (!user) {
    return c.json({ error: 'login_required' }, 401);
  }

  const userKey = getUserKey({
    userId: user.id,
  });
  if (!userKey) {
    return c.json({ error: 'unsupported_user' }, 400);
  }

  const { configRepository, ledgerRepository } = getRepositories();
  const config = await configRepository.getConfig();
  const nowMs = Date.now();
  const { activeTotal, entries, incomplete } =
    await ledgerRepository.getUserLedgerView(
      userKey,
      subredditName,
      config,
      nowMs,
      { pageSize: SELF_HISTORY_LIMIT, includeNextOffset: false }
    );

  logInfo('api.self_summary.ok', {
    subredditName,
    username: user.username,
    entryCount: entries.length,
    activeTotal,
  });

  return c.json({
    subredditName,
    username: user.username,
    activeTotal,
    ...(incomplete ? { incomplete } : {}),
    entries: entries.map((entry) =>
      serializeSelfSummaryEntry(entry, nowMs, config)
    ),
  });
});

api.get('/history', async (c) => {
  const apiAccess = await getApiAccess('history');
  if (!apiAccess) {
    return c.json({ error: 'moderator_required' }, 403);
  }

  const { configRepository, dashboardRepository, ledgerRepository } =
    getRepositories();
  const contextResult = await getAuthorizedUserViewContext(
    c.req.query('contextToken'),
    apiAccess.subredditName,
    dashboardRepository,
    ledgerRepository,
    apiAccess.access,
    trimString(c.req.query('userKey')),
    trimString(c.req.query('username'))
  );
  if (contextResult.status === 'denied') {
    logWarn('api.history.user_lookup.denied', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
    });
    return c.json({ error: 'all_permission_required' }, 403);
  }

  const context = contextResult.context;
  if (!context) {
    logWarn('api.history.invalid_context', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
      hasContextToken: c.req.query('contextToken') !== undefined,
      hasUserLookup:
        c.req.query('userKey') !== undefined ||
        c.req.query('username') !== undefined,
    });
    return c.json({ error: 'invalid_context' }, 404);
  }

  const offset = parseHistoryOffset(c.req.query('offset'));
  if (offset === null) {
    logWarn('api.history.invalid_offset', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
      offset: c.req.query('offset'),
    });
    return c.json({ error: 'invalid_offset' }, 400);
  }
  const cursorInput = c.req.query('cursor');
  const cursor = cursorInput === undefined ? null : parseHistoryCursor(cursorInput);
  if (cursorInput !== undefined && (!cursor || offset !== 0)) {
    return c.json({ error: 'invalid_cursor' }, 400);
  }

  const config = await configRepository.getConfig();
  const nowMs = Date.now();
  const scope = context.userKey
    ? { userKey: context.userKey }
    : context.targetId
      ? { targetId: context.targetId }
      : null;
  let page: Awaited<ReturnType<LedgerRepository['getHistoryPage']>>;
  let activeTotal: number | null = null;
  if (context.userKey && offset === 0 && !cursor) {
    const view = await ledgerRepository.getUserLedgerView(
      context.userKey,
      apiAccess.subredditName,
      config,
      nowMs,
      { pageSize: HISTORY_PAGE_SIZE, includeNextOffset: true }
    );
    page = view;
    activeTotal = view.activeTotal;
  } else {
    try {
      page = scope
        ? await ledgerRepository.getHistoryPage(
            scope,
            cursor ?? offset,
            HISTORY_PAGE_SIZE,
            apiAccess.subredditName
          )
        : { entries: [], nextOffset: null };
    } catch (error) {
      if (!isRedisTransactionConflictError(error)) {
        throw error;
      }
      logWarn('api.history.index_changed', {
        subredditName: apiAccess.subredditName,
        targetId: context.targetId,
        offset,
      });
      return c.json({ error: 'history_busy' }, 503);
    }
    if (context.userKey) {
      const cached = await ledgerRepository.getCachedActiveTotal(
        context.userKey,
        config,
        nowMs
      );
      activeTotal =
        cached ??
        (await ledgerRepository.recalculateActiveTotalForKeys(
          [context.userKey],
          context.userKey,
          config,
          nowMs,
          apiAccess.subredditName
        ));
    }
  }
  const { entries, nextOffset, incomplete } = page;
  const lastEntry = entries.at(-1);
  logInfo('api.history.ok', {
    subredditName: apiAccess.subredditName,
    moderatorUsername: apiAccess.access.username,
    userKey: context.userKey,
    targetId: context.targetId,
    targetKind: context.targetKind,
    offset,
    entryCount: entries.length,
    activeTotal,
  });

  return c.json({
    context,
    activeTotal,
    ...(incomplete ? { incomplete } : {}),
    canReverse: apiAccess.access.canEnforce,
    canAddReversalModNote:
      config.nativeModNotesEnabled && config.reversalNativeModNotesEnabled,
    entries: entries.map((entry) => serializeEntry(entry, nowMs, config)),
    nextOffset,
    ...(nextOffset !== null && lastEntry
      ? { nextCursor: encodeHistoryCursor(lastEntry) }
      : {}),
  });
});

api.get('/settings', async (c) => {
  const apiAccess = await getApiAccess('settings');
  if (!apiAccess) {
    return c.json({ error: 'moderator_required' }, 403);
  }

  const { configRepository } = getRepositories();
  const config = await configRepository.getConfig();
  logInfo('api.settings.read.ok', {
    subredditName: apiAccess.subredditName,
    moderatorUsername: apiAccess.access.username,
    canManage: apiAccess.access.canManage,
    revision: config.revision,
  });

  return c.json({
    subredditName: apiAccess.subredditName,
    canManage: apiAccess.access.canManage,
    config,
  });
});

api.get('/settings/audit', async (c) => {
  const apiAccess = await getApiAccess('settings.audit');
  if (!apiAccess) {
    return c.json({ error: 'moderator_required' }, 403);
  }

  const { configRepository } = getRepositories();
  const records = await configRepository.getSettingsAudit();
  logInfo('api.settings.audit.ok', {
    subredditName: apiAccess.subredditName,
    moderatorUsername: apiAccess.access.username,
    canManage: apiAccess.access.canManage,
    recordCount: records.length,
  });

  return c.json({ records });
});

api.get('/settings/reddit-rules', async (c) => {
  const apiAccess = await getApiAccess('settings.reddit_rules');
  if (!apiAccess) {
    return c.json({ error: 'moderator_required' }, 403);
  }

  if (!apiAccess.access.canManage) {
    logWarn('api.settings.reddit_rules.denied', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
    });
    return c.json({ error: 'all_permission_required' }, 403);
  }

  const rules = await reddit.getRules(apiAccess.subredditName);
  const importedRules = [...rules]
    .sort((left, right) => {
      if (left.priority !== right.priority) {
        return left.priority - right.priority;
      }

      return left.shortName.localeCompare(right.shortName);
    })
    .map(serializeRedditRuleImport);

  logInfo('api.settings.reddit_rules.ok', {
    subredditName: apiAccess.subredditName,
    moderatorUsername: apiAccess.access.username,
    ruleCount: importedRules.length,
  });

  return c.json({
    subredditName: apiAccess.subredditName,
    rules: importedRules,
  });
});

api.post('/settings', async (c) => {
  const apiAccess = await getApiAccess('settings.save');
  if (!apiAccess) {
    return c.json({ error: 'moderator_required' }, 403);
  }

  if (!apiAccess.access.canManage) {
    logWarn('api.settings.save.denied', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
    });
    return c.json({ error: 'all_permission_required' }, 403);
  }

  const payload = await readJsonObject(c.req);
  if (!payload) {
    logWarn('api.settings.save.invalid_json', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
    });
    return c.json({ error: 'invalid_json' }, 400);
  }

  const expectedRevision = Number(payload.revision);
  const nextConfig = payload.config;
  if (
    !Number.isInteger(expectedRevision) ||
    !nextConfig ||
    typeof nextConfig !== 'object' ||
    Array.isArray(nextConfig)
  ) {
    logWarn('api.settings.save.invalid_payload', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
      hasConfig: nextConfig !== undefined,
    });
    return c.json({ error: 'invalid_settings_payload' }, 400);
  }

  const configRevision = (nextConfig as { revision?: unknown }).revision;
  if (
    typeof configRevision !== 'number' ||
    !Number.isInteger(configRevision) ||
    configRevision !== expectedRevision
  ) {
    logWarn('api.settings.save.revision_mismatch', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
      expectedRevision,
      hasConfigRevision: configRevision !== undefined,
    });
    return c.json(
      {
        status: 'invalid',
        issues: [
          {
            path: 'revision',
            message: 'Config revision must match request revision.',
          },
        ],
      },
      400
    );
  }

  const { configRepository } = getRepositories();
  const result = await configRepository.saveConfig({
    expectedRevision,
    nextConfig: nextConfig as StrikeLedgerConfig,
    moderatorUsername: apiAccess.access.username,
    timestampMs: Date.now(),
  });

  if (result.status === 'conflict') {
    logWarn('api.settings.save.conflict', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
      expectedRevision,
      currentRevision: result.currentRevision,
    });
    return c.json(result, 409);
  }

  if (result.status === 'invalid') {
    logWarn('api.settings.save.invalid_config', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
      expectedRevision,
      issueCount: result.issues.length,
    });
    return c.json(result, 400);
  }
  logInfo('api.settings.save.ok', {
    subredditName: apiAccess.subredditName,
    moderatorUsername: apiAccess.access.username,
    revision: result.config.revision,
  });

  return c.json(result);
});

api.post('/recalculate-user-total', async (c) => {
  const apiAccess = await getApiAccess('recalculate-user-total');
  if (!apiAccess) {
    return c.json({ error: 'moderator_required' }, 403);
  }

  if (!apiAccess.access.canManage) {
    logWarn('api.recalculate.denied', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
    });
    return c.json({ error: 'all_permission_required' }, 403);
  }

  const payload = await readJsonObject(c.req);
  if (!payload) {
    logWarn('api.recalculate.invalid_json', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
    });
    return c.json({ error: 'invalid_json' }, 400);
  }

  const { configRepository, dashboardRepository, ledgerRepository } =
    getRepositories();
  const context = await getAuthorizedViewContext(
    trimString(payload.contextToken) ?? undefined,
    apiAccess.subredditName,
    dashboardRepository
  );
  const rawUserKey = trimString(payload.userKey);
  const username = trimString(payload.username);
  const lookupContext =
    context ??
    (await getUserLookupContext(
      apiAccess.subredditName,
      rawUserKey,
      username,
      ledgerRepository
    ));
  const userKey = lookupContext?.userKey;
  const userKeys = lookupContext ? getContextUserKeys(lookupContext) : [];

  if (!userKey) {
    logWarn('api.recalculate.missing_user', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
      hasContext: context !== null,
      hasRawUserKey: Boolean(rawUserKey),
      hasUsername: Boolean(username),
    });
    return c.json({ error: 'missing_user' }, 400);
  }

  const activeTotal = await ledgerRepository.recalculateActiveTotalForKeys(
    userKeys,
    userKey,
    await configRepository.getConfig(),
    Date.now(),
    apiAccess.subredditName
  );
  logInfo('api.recalculate.ok', {
    subredditName: apiAccess.subredditName,
    moderatorUsername: apiAccess.access.username,
    userKey,
    activeTotal,
  });

  return c.json({ userKey, activeTotal });
});

api.post('/cleanup-ledger', async (c) => {
  const apiAccess = await getApiAccess('cleanup-ledger');
  if (!apiAccess) {
    return c.json({ error: 'moderator_required' }, 403);
  }

  if (!apiAccess.access.canManage) {
    logWarn('api.cleanup.denied', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
    });
    return c.json({ error: 'all_permission_required' }, 403);
  }

  const { configRepository, ledgerRepository } = getRepositories();
  const result = await runLedgerCleanup({
    subredditName: apiAccess.subredditName,
    configRepository,
    ledgerRepository,
    nowMs: Date.now(),
  });
  logInfo('api.cleanup.ok', {
    subredditName: apiAccess.subredditName,
    moderatorUsername: apiAccess.access.username,
    retentionDays: result.retentionDays,
    maxEntries: result.maxEntries,
    scanned: result.scanned,
    deleted: result.deleted,
  });

  return c.json(result);
});

api.post('/reverse', async (c) => {
  const apiAccess = await getApiAccess('reverse');
  if (!apiAccess) {
    return c.json({ error: 'moderator_required' }, 403);
  }

  if (!apiAccess.access.canEnforce) {
    logWarn('api.reverse.denied', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
    });
    return c.json({ error: 'posts_permission_required' }, 403);
  }

  const payload = await readJsonObject(c.req);
  if (!payload) {
    logWarn('api.reverse.invalid_json', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
    });
    return c.json({ error: 'invalid_json' }, 400);
  }

  const entryId = trimString(payload.entryId);
  const reversalReason = trimString(payload.reversalReason);

  if (!entryId) {
    logWarn('api.reverse.missing_fields', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
      hasEntryId: Boolean(entryId),
      hasReversalReason: Boolean(reversalReason),
    });
    return c.json({ error: 'missing_required_fields' }, 400);
  }

  const { configRepository, ledgerRepository } = getRepositories();
  const nowMs = Date.now();
  const result = await runReversal(
    {
      entryId,
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
      reversalReason,
      reversalNote: trimString(payload.reversalNote),
      addNativeModNote: payload.addNativeModNote !== false,
      nowMs,
    },
    { configRepository, ledgerRepository, reddit }
  );

  if (result.status === 'not_found') {
    logWarn('api.reverse.not_found', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
      entryId,
    });
    return c.json({ error: 'not_found' }, 404);
  }

  if (result.status === 'missing_reason') {
    return c.json({ error: 'missing_required_fields' }, 400);
  }

  if (result.status === 'write_unconfirmed') {
    return c.json({ error: 'reversal_write_unconfirmed' }, 503);
  }

  if (result.status === 'enforcement_in_progress') {
    logWarn('api.reverse.enforcement_in_progress', {
      subredditName: apiAccess.subredditName,
      moderatorUsername: apiAccess.access.username,
      entryId,
    });
    return c.json({ error: 'enforcement_in_progress' }, 409);
  }

  if ('deliveryStatusUnconfirmed' in result) {
    return c.json(result);
  }

  logInfo(
    result.status === 'reversed'
      ? 'api.reverse.ok'
      : 'api.reverse.already_reversed',
    buildReversalLogDetails(
      result.entry,
      result.activeTotal,
      apiAccess.access.username
    )
  );

  return c.json({
    status: result.status,
    activeTotal: result.activeTotal,
    entry: serializeEntry(result.entry, nowMs, result.config),
    sideEffects: getDisplayedSideEffects(result.entry, nowMs),
  });
});
