import { Hono } from 'hono';
import type { UiResponse } from '@devvit/web/shared';
import { reddit, redis, settings } from '@devvit/web/server';
import { ConfigRepository } from '../core/configRepository';
import { DevvitRedisStore } from '../core/devvitRedisStore';
import { LedgerRepository } from '../core/ledgerRepository';
import { handleEnforcementSubmit } from './enforcementSubmit';
import { readJsonObject } from './requestBody';
import { getCurrentSubredditName } from './subredditContext';

export {
  failedSideEffectLabels,
  formatCreatedToast,
} from './enforcementSubmit';

export const forms = new Hono();

const getRepository = () => new LedgerRepository(new DevvitRedisStore(redis));
const getConfigRepository = () =>
  new ConfigRepository(new DevvitRedisStore(redis), settings);

forms.post('/enforcement-submit', async (c) => {
  const values = (await readJsonObject(c.req)) ?? {};
  return c.json<UiResponse>(
    await handleEnforcementSubmit(values, {
      repository: getRepository(),
      configRepository: getConfigRepository(),
      reddit,
      getCurrentSubredditName,
    }),
    200
  );
});
