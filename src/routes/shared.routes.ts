import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import {
  getSharedHandler,
  reportShareHandler,
} from '../controllers/share.controller';
import {
  PublicSummarySchema,
  ShareParamsSchema,
  ShareRefusalSchema,
  ShareReportBodySchema,
} from '../schemas/share.schema';

/** What anybody can read and send without an account. */
export async function sharedRoutes(fastify: FastifyInstance) {
  // The page that shows this is the only copy. Two would have to be cleared when a link closes.
  fastify.addHook('onRequest', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Robots-Tag', 'noindex');
  });

  fastify.get(
    '/:shareId',
    {
      // Whoever asks is the site's server: every page comes from the same few addresses.
      config: { rateLimit: { max: 600, timeWindow: '1 minute' } },
      schema: {
        params: ShareParamsSchema,
        response: {
          200: PublicSummarySchema,
          404: ShareRefusalSchema,
          410: ShareRefusalSchema,
        },
      },
    },
    getSharedHandler
  );

  fastify.post(
    '/:shareId/report',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 hour' } },
      schema: {
        params: ShareParamsSchema,
        body: ShareReportBodySchema,
        response: {
          202: Type.Object({ ok: Type.Boolean() }),
          404: ShareRefusalSchema,
          429: ShareRefusalSchema,
        },
      },
    },
    reportShareHandler
  );
}
