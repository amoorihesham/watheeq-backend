import type { FastifyInstance } from 'fastify';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { resendVerification } from './commands/resend-verification.ts';
import { type SignupInput, signup } from './commands/signup.ts';
import { verifyEmail } from './commands/verify-email.ts';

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

  registerOperation(app, 'verifyEmail', async (request, reply) => {
    await verifyEmail(deps, request.body as { token: string });
    return reply.code(204).send();
  });
}
