import type { Context } from 'hono';
import { UserError } from '../lib/errors.ts';
import type { AppEnv } from './auth.ts';

export async function form(c: Context<AppEnv>): Promise<Record<string, string>> {
  const body = await c.req.parseBody();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) if (typeof v === 'string') out[k] = v;
  return out;
}

export async function formWithFiles(c: Context<AppEnv>): Promise<Record<string, string | File>> {
  return (await c.req.parseBody()) as Record<string, string | File>;
}

export function idParam(c: Context<AppEnv>, name = 'id'): number {
  const v = Number(c.req.param(name));
  if (!Number.isSafeInteger(v) || v <= 0) throw new UserError('Not found', 404);
  return v;
}

/** Redirect back to the referring page on this site, else to the fallback. */
export function back(c: Context<AppEnv>, fallback: string): Response {
  const ref = c.req.header('referer');
  if (ref) {
    try {
      const u = new URL(ref);
      if (u.host === new URL(c.req.url).host) return c.redirect(u.pathname + u.search, 303);
    } catch { /* ignore */ }
  }
  return c.redirect(fallback, 303);
}
