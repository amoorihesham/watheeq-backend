import type { FastifyInstance } from 'fastify';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { hostNameOf } from '../platform/http/hosts.ts';

/** `GET` and `HEAD` read; every other method changes something (ADR 0017). */
const READS = new Set(['GET', 'HEAD']);

/**
 * The read-only gate of a suspended or ended tenant (ADR 0017, FR-O5.1, FR-O6.2): one Fastify
 * `preValidation` hook, registered after the session hook, so its 409 comes after 401 and before
 * the body is validated and before any command's 403, 404, or 422.
 * It refuses an operation that is not a read and not marked `x-when-read-only: allowed` in the
 * contract, so a new operation is refused until the contract says otherwise.
 * An operation with no session (sign-up, accepting an invite) knows no tenant here; its command
 * judges the tenant it finds from the email or the token.
 */
export function registerReadOnlyGate(app: FastifyInstance, deps: Deps) {
  const operatorHost = deps.config.OPERATOR_API_HOST;
  app.addHook('preValidation', async (request) => {
    if (request.routeOptions.url === undefined) return;
    if (hostNameOf(request.headers.host) === operatorHost) return;
    if (READS.has(request.method)) return;
    const { config } = request.routeOptions;
    if (config.public || config.allowedWhenReadOnly) return;

    if (request.tenantAccess === 'suspended') throw new Refusal('conflict', 'tenant_suspended');
    if (request.tenantAccess === 'read_only') throw new Refusal('conflict', 'tenant_ended');
  });
}
