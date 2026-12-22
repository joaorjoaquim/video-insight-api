import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { RATE_LIMITS, type RuleName } from '../config/rate-limits';
import {
  createLimiter,
  rateLimitKey,
  waitText,
  type RateLimitStore,
} from '../lib/rate-limit';

/**
 * The limits every instance shares (src/config/rate-limits.ts). `fastify.limit(...rules)` is a route's preHandler:
 * it runs after body validation and after `authenticate`, so a rule can go by the person and a refused request never
 * reaches its handler. Only the routes that ask for it pay its one statement.
 */
async function rateLimitPlugin(
  fastify: FastifyInstance,
  { store }: { store: RateLimitStore }
) {
  const check = createLimiter(store, {
    onStoreError: (info) => fastify.log.warn(info, 'rate_limit_store_error'),
  });

  const limit =
    (...rules: RuleName[]) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.userId;
      const email = (request.body as { email?: unknown } | null)?.email;
      const subjects = {
        ip: request.ip,
        user: userId,
        email: typeof email === 'string' && email.trim() ? email : undefined,
      };

      const entries: { rule: RuleName; key: string }[] = [];
      for (const rule of rules) {
        const kind = RATE_LIMITS[rule].subject;
        // Without a session the 401 of `authenticate` already left: nothing to count.
        if (kind === 'user' && userId === undefined) return;
        if (kind === 'email' && subjects.email === undefined) continue;
        entries.push({ rule, key: rateLimitKey(rule, kind, subjects[kind]) });
      }

      const result = await check(entries);
      if (result.outcome === 'pass') return;

      if (result.outcome === 'unavailable') {
        // Sent here: the error handler turns any thrown 5xx into a bare 500.
        return reply.status(503).header('Retry-After', '30').send({
          message: 'Service temporarily unavailable',
          code: 'RATE_LIMIT_UNAVAILABLE',
        });
      }

      reply.header('Retry-After', result.retryAfterSeconds);
      if (!result.fromMemory) {
        for (const rule of result.rules) {
          fastify.log.warn(
            { rule, ...(userId !== undefined && { userId }) },
            'rate_limited'
          );
        }
      }
      throw Object.assign(
        new Error(
          'Too many requests, retry in ' + waitText(result.retryAfterSeconds)
        ),
        { statusCode: 429, code: 'RATE_LIMITED' }
      );
    };

  fastify.decorate('limit', limit);
}

export default fp(rateLimitPlugin);
