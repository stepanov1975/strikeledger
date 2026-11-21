import { context, reddit } from '@devvit/web/server';

export const getCurrentSubredditName = async (): Promise<string> =>
  context.subredditName || (await reddit.getCurrentSubreddit()).name;
