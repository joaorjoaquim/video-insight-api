import { FastifyInstance } from 'fastify';
import { getProfileHandler } from '../controllers/user.controller';
import { getReferralInfoHandler } from '../controllers/referral.controller';
import {
  UserResponseSchema,
  ErrorResponseSchema,
} from '../schemas/user.schema';
import { Type } from '@sinclair/typebox';
import {
  deleteAccountHandler,
  exportAccountHandler,
} from '../controllers/account.controller';
import {
  AccountExportSchema,
  AccountRefusalSchema,
  DeleteAccountBodySchema,
  ExportQuerySchema,
} from '../schemas/account.schema';

export async function userRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/referral',
    {
      schema: {
        response: {
          200: Type.Object({
            referralCode: Type.String(),
            referralUrl: Type.String(),
            referralsCount: Type.Number(),
            creditsEarned: Type.Number(),
          }),
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
      preHandler: [fastify.authenticate],
    },
    getReferralInfoHandler
  );

  // Rota para buscar perfil do usuário autenticado
  fastify.get(
    '/profile',
    {
      schema: {
        response: {
          200: UserResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
      preHandler: [fastify.authenticate],
    },
    getProfileHandler
  );

  fastify.get<{ Querystring: { after: number } }>(
    '/me/export',
    {
      schema: {
        querystring: ExportQuerySchema,
        response: { 200: AccountExportSchema, '4xx': AccountRefusalSchema },
      },
      preHandler: [fastify.authenticate, fastify.limit('export_user')],
    },
    exportAccountHandler
  );

  fastify.delete<{ Body: { confirm: string } }>(
    '/me',
    {
      schema: {
        body: DeleteAccountBodySchema,
        response: { 204: Type.Null(), '4xx': AccountRefusalSchema },
      },
      preHandler: [fastify.authenticate, fastify.limit('delete_user')],
    },
    deleteAccountHandler
  );
}
