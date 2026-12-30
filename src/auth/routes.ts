import type { FastifyInstance } from 'fastify';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import type { Locale } from '../platform/db/schema.ts';
import { type AcceptInviteInput, acceptInvite } from './commands/accept-invite.ts';
import {
  type ConfirmPasswordResetInput,
  confirmPasswordReset,
} from './commands/confirm-password-reset.ts';
import { type LoginInput, login } from './commands/login.ts';
import { logout } from './commands/logout.ts';
import { requestPasswordReset } from './commands/request-password-reset.ts';
import { resendVerification } from './commands/resend-verification.ts';
import { type SignupInput, signup } from './commands/signup.ts';
import { updateMe } from './commands/update-me.ts';
import { type VerifyEmailInput, verifyEmail } from './commands/verify-email.ts';
import { getMe } from './me.ts';
import { SESSION_COOKIE, sessionCookieOptions } from './session-cookie.ts';
import { actorOf } from './session-hook.ts';

/**
 * The auth operations. Fastify has already checked each body against the contract when a handler
 * runs, so the casts name a shape that is guaranteed rather than hoped for.
 */
export function registerAuthRoutes(app: FastifyInstance, deps: Deps) {
  registerOperation(app, 'signup', async (request, reply) => {
    await signup(deps, request.body as SignupInput);
    return reply.code(202).send();
  });

  registerOperation(app, 'resendVerification', async (request, reply) => {
    await resendVerification(deps, request.body as { email: string });
    return reply.code(202).send();
  });

  registerOperation(app, 'requestPasswordReset', async (request, reply) => {
    await requestPasswordReset(deps, request.body as { email: string });
    return reply.code(202).send();
  });

  registerOperation(app, 'confirmPasswordReset', async (request, reply) => {
    await confirmPasswordReset(deps, request.body as ConfirmPasswordResetInput);
    return reply.code(204).send();
  });

  registerOperation(app, 'verifyEmail', async (request, reply) => {
    await verifyEmail(deps, request.body as VerifyEmailInput);
    return reply.code(204).send();
  });

  registerOperation(app, 'acceptInvite', async (request, reply) => {
    await acceptInvite(deps, request.body as AcceptInviteInput);
    return reply.code(204).send();
  });

  registerOperation(app, 'login', async (request, reply) => {
    const { sessionId, tenantId, userId, at } = await login(deps, {
      ...(request.body as LoginInput),
      ip: request.ip,
    });
    const me = await getMe(deps.db, at, { tenantId, userId });
    if (!me) throw new Error('A user who just logged in has no Me'); // defect, not a refusal
    return reply.setCookie(SESSION_COOKIE, sessionId, sessionCookieOptions).send(me);
  });

  registerOperation(app, 'getMe', async (request) => {
    const actor = actorOf(request);
    const me = await getMe(deps.db, deps.now(), actor);
    if (!me) throw new Refusal('unauthenticated', 'unauthenticated');
    return me;
  });

  registerOperation(app, 'updateMe', async (request) => {
    const actor = actorOf(request);
    await updateMe(
      deps,
      actor,
      request.body as { name: string; locale: Locale; timezone?: string },
    );
    const me = await getMe(deps.db, deps.now(), actor);
    if (!me) throw new Refusal('unauthenticated', 'unauthenticated');
    return me;
  });

  registerOperation(app, 'logout', async (request, reply) => {
    const sessionId = request.cookies[SESSION_COOKIE];
    if (!sessionId) throw new Error('The session hook let a logout through with no cookie');
    await logout(deps, { sessionId });
    return reply.clearCookie(SESSION_COOKIE, sessionCookieOptions).code(204).send();
  });
}
