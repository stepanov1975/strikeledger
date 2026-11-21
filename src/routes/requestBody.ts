import type { HonoRequest } from 'hono';

export const readJsonObject = async (
  request: HonoRequest
): Promise<Record<string, unknown> | null> => {
  const body = await request.json<unknown>().catch(() => null);
  return body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
};
