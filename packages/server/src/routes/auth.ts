/**
 * Authentication routes.
 *
 * These routes are mounted BEFORE the auth middleware in api.ts,
 * so they are accessible without authentication.
 *
 * - POST /api/auth/login  - Authenticate with OS credentials
 * - POST /api/auth/logout - Clear auth cookie
 * - GET  /api/auth/me     - Get current user (no 401, returns null if unauthenticated)
 */

import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { LoginRequestSchema, MePreferencesSchema } from '@agent-console/shared';
import { vValidator } from '../middleware/validation.js';
import type { AppBindings } from '../app-context.js';
import { isMultiUserAuthMode } from '../services/privilege-elevation.js';
import { serverConfig, resolveAuthCookieSecure } from '../lib/server-config.js';
import { AUTH_COOKIE_NAME } from '../lib/auth-constants.js';

/** Cookie max-age in seconds (7 days, matches JWT expiry) */
const AUTH_COOKIE_MAX_AGE = 7 * 24 * 60 * 60;

// ========== Login Rate Limiter ==========

/** @internal Exported for testing */
class LoginRateLimiter {
  private attempts = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private maxAttempts: number = 5,
    private windowMs: number = 60_000, // 1 minute
  ) {}

  isBlocked(username: string): boolean {
    const now = Date.now();
    const entry = this.attempts.get(username);
    if (!entry) return false;
    if (now >= entry.resetAt) {
      this.attempts.delete(username);
      return false;
    }
    return entry.count >= this.maxAttempts;
  }

  recordAttempt(username: string): void {
    const now = Date.now();
    const entry = this.attempts.get(username);
    if (!entry || now >= entry.resetAt) {
      this.attempts.set(username, { count: 1, resetAt: now + this.windowMs });
    } else {
      entry.count++;
    }
  }

  recordSuccess(username: string): void {
    this.attempts.delete(username);
  }

  /** Clear all tracked attempts. Used for test isolation. */
  clear(): void {
    this.attempts.clear();
  }
}

const loginRateLimiter = new LoginRateLimiter();

// ========== Routes ==========

const auth = new Hono<AppBindings>()
  .post('/login', vValidator(LoginRequestSchema), async (c) => {
    const { userMode } = c.get('appContext');
    const { username, password } = c.req.valid('json');

    // Check rate limiting before attempting login
    if (loginRateLimiter.isBlocked(username)) {
      return c.json({ error: 'Too many login attempts. Try again later.' }, 429);
    }

    const result = await userMode.login(username, password);
    if (!result) {
      loginRateLimiter.recordAttempt(username);
      return c.json({ error: 'Invalid credentials' }, 401);
    }

    // Clear rate limit state on successful login
    loginRateLimiter.recordSuccess(username);

    // Not awaited: the check of the user's and the managed settings never
    // fails or delays a login.
    if (isMultiUserAuthMode()) {
      const { sandboxSettingsCheck } = c.get('appContext');
      const { id, username: osUsername } = result.user;
      sandboxSettingsCheck?.checkInBackground('other', {
        subject: { username: osUsername, sessionId: null, sessionOwnerUserId: null, actingUserId: id },
      });
    }

    // Set httpOnly cookie with the token
    setCookie(c, AUTH_COOKIE_NAME, result.token, {
      httpOnly: true,
      secure: resolveAuthCookieSecure(serverConfig),
      sameSite: 'Lax',
      path: '/',
      maxAge: AUTH_COOKIE_MAX_AGE,
    });

    return c.json({ user: result.user });
  })
  .post('/logout', (c) => {
    deleteCookie(c, AUTH_COOKIE_NAME, { path: '/' });
    return c.json({ success: true });
  })
  .get('/me', async (c) => {
    const { userMode, userRepository } = c.get('appContext');

    // No 401 on failure - returns null if unauthenticated.
    // In single-user mode, always returns the server process user.
    const authUser = userMode.authenticate(() => getCookie(c, AUTH_COOKIE_NAME));
    if (!authUser) {
      return c.json({ user: null });
    }

    // The per-user claude.ai connectors toggle (and future preferences):
    // a missing row (pre-migration user, or a user never PATCHed) resolves
    // to each field's own default rather than an error.
    const preferences = (await userRepository.getPreferences(authUser.id)) ?? {
      disableClaudeAiConnectors: false,
    };

    return c.json({ user: authUser, preferences });
  })
  .patch('/me/preferences', vValidator(MePreferencesSchema), async (c) => {
    const { userMode, userRepository } = c.get('appContext');

    const authUser = userMode.authenticate(() => getCookie(c, AUTH_COOKIE_NAME));
    if (!authUser) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    // The target user is ALWAYS the authenticated caller's own id -- never
    // taken from the request body (`MePreferencesSchema` accepts no id/
    // userId field at all).
    const body = c.req.valid('json');
    const updated = await userRepository.setPreferences(authUser.id, body);
    if (!updated) {
      // No row was updated -- `authUser.id` does not match any user row.
      // Never call getPreferences afterwards: on the success path it must
      // return the row, so a null there would be the same 404, not a body
      // echo (no `?? body` fallback).
      return c.json({ error: 'No user row for the authenticated user' }, 404);
    }
    const preferences = await userRepository.getPreferences(authUser.id);
    if (!preferences) {
      return c.json({ error: 'No user row for the authenticated user' }, 404);
    }

    return c.json({ user: authUser, preferences });
  });

export { auth, LoginRateLimiter, loginRateLimiter };
