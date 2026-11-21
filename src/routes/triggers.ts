import { Hono, type HonoRequest } from 'hono';
import { redis } from '@devvit/web/server';
import type { TriggerResponse } from '@devvit/web/shared';
import { DevvitRedisStore } from '../core/devvitRedisStore';
import type { TargetKind } from '../core/domain';
import { LedgerRepository } from '../core/ledgerRepository';
import { logInfo } from '../core/logging';
import { readJsonObject } from './requestBody';

export const triggers = new Hono();

const placeholderTriggerRoutes = [
  ['onPostSubmit', '/on-post-submit'],
  ['onPostCreate', '/on-post-create'],
  ['onPostUpdate', '/on-post-update'],
  ['onPostFlairUpdate', '/on-post-flair-update'],
  ['onPostNsfwUpdate', '/on-post-nsfw-update'],
  ['onPostSpoilerUpdate', '/on-post-spoiler-update'],
  ['onModAction', '/on-mod-action'],
] as const;

const successResponse: TriggerResponse = { status: 'success' };
const DELETE_SCRUB_RUNTIME_MS = 10_000;

const parseDeletedAtMs = (deletedAt: unknown): number => {
  if (typeof deletedAt !== 'string') {
    return Date.now();
  }

  const timestamp = Date.parse(deletedAt);
  return Number.isFinite(timestamp) ? timestamp : Date.now();
};

const getLedgerRepository = (): LedgerRepository =>
  new LedgerRepository(new DevvitRedisStore(redis));

const readEventSubreddit = (subreddit: unknown): string | undefined => {
  if (!subreddit || typeof subreddit !== 'object') {
    return undefined;
  }

  const name = (subreddit as { name?: unknown }).name;
  return typeof name === 'string' && name.length > 0 ? name : undefined;
};

triggers.post('/on-app-install', async (c) => {
  const input = await readJsonObject(c.req);
  logInfo('trigger.app_install', {
    subredditName: readEventSubreddit(input?.subreddit),
  });

  return c.json<TriggerResponse>(successResponse, 200);
});

const scrubDeletedTarget = async (
  request: HonoRequest,
  targetKind: TargetKind
): Promise<void> => {
  const input = await readJsonObject(request);
  const targetId = targetKind === 'post' ? input?.postId : input?.commentId;
  if (!input || typeof targetId !== 'string' || !targetId.trim()) {
    return;
  }

  const subredditName = readEventSubreddit(input.subreddit);
  if (input.subreddit != null && subredditName === undefined) {
    return;
  }

  const result = await getLedgerRepository().markTargetDeleted({
    targetId,
    targetKind,
    ...(subredditName ? { subredditName } : {}),
    deletedAtMs: parseDeletedAtMs(input.deletedAt),
    maxRuntimeMs: DELETE_SCRUB_RUNTIME_MS,
  });
  logInfo(`trigger.${targetKind}_delete.scrubbed`, {
    subredditName,
    targetId,
    scanned: result.scanned,
    updated: result.updated,
    remaining: result.remaining,
    stoppedEarly: Boolean(result.stoppedEarly),
  });
};

triggers.post('/on-post-delete', async (c) => {
  await scrubDeletedTarget(c.req, 'post');
  return c.json<TriggerResponse>(successResponse, 200);
});

triggers.post('/on-comment-delete', async (c) => {
  await scrubDeletedTarget(c.req, 'comment');
  return c.json<TriggerResponse>(successResponse, 200);
});

for (const [, route] of placeholderTriggerRoutes) {
  triggers.post(route, (c) => {
    return c.json<TriggerResponse>(successResponse, 200);
  });
}
