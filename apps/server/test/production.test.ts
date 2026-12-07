import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { ADMIN, BASE_CONFIG, type Harness, harness } from './helpers.ts';

// better-auth reads NODE_ENV once, when it is first imported; the container sets production.
vi.hoisted(() => vi.stubEnv('NODE_ENV', 'production'));
afterAll(() => {
  vi.unstubAllEnvs();
});

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

describe('NODE_ENV=production', () => {
  it('does not lock everyone out of sign-in after a few failed attempts by someone', async () => {
    // heartline limits sign-in per client IP. better-auth's own limiter, on in production, put every client
    // without a single X-Forwarded-For address into one bucket of 3 attempts per 10 s. In-process requests
    // have no address at all, so heartline's limit is raised here.
    h = await harness(`${BASE_CONFIG}rateLimit: { auth: { max: 100, window: 1m } }\n`);
    for (let i = 0; i < 3; i++)
      expect(
        (
          await h.request('/api/auth/sign-in/email', {
            method: 'POST',
            json: { email: ADMIN.email, password: 'wrong-password-123' },
          })
        ).status,
      ).toBe(401);
    // Another visitor, the admin, signs in at once.
    expect(await h.login()).toContain('session_token');
  });
});
