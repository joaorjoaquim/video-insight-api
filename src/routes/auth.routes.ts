import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import {
  loginController,
  signupController,
  oauthRedirectController,
  oauthCallbackController,
  oauthFailed,
} from '../controllers/auth.controller';
import { refreshController, logoutController } from '../controllers/refresh.controller';
import { hasOAuthTransaction } from '../lib/oauth-transaction';
import {
  LoginBodySchema,
  SignupBodySchema,
  AuthResponseSchema,
  RefreshResponseSchema,
  ErrorResponseSchema,
  OAuthProviderSchema,
} from '../schemas/auth.schema';
import { Type } from '@sinclair/typebox';

// For the two routes a person opens in the browser: a refusal of the schema, the rate limit or the provider ends on our
// page. The address is left out of the log, because it carries the provider's code.
function failOnOurPage(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply
) {
  if (error.code !== 'RATE_LIMITED') {
    request.log.error({ reason: error.message }, 'oauth_error');
  }
  return oauthFailed(reply);
}

const noStore = async (_request: FastifyRequest, reply: FastifyReply) => {
  reply.header('Cache-Control', 'no-store');
};

export async function authRoutes(fastify: FastifyInstance) {
  const limitRefresh = fastify.limit('refresh_ip');
  const limitCallback = fastify.limit('oauth_callback_ip');

  // Signup route
  fastify.post(
    '/signup',
    {
      preHandler: fastify.limit('signup_ip'),
      schema: {
        body: SignupBodySchema,
        response: {
          201: AuthResponseSchema,
          409: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    signupController
  );

  // Login route
  fastify.post(
    '/login',
    {
      preHandler: fastify.limit('login_ip', 'login_ip_hour', 'login_email'),
      schema: {
        body: LoginBodySchema,
        response: {
          200: AuthResponseSchema,
          401: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    loginController
  );

  // OAuth redirect route
  fastify.get(
    '/oauth/:provider',
    {
      schema: { params: Type.Object({ provider: OAuthProviderSchema }) },
      onRequest: noStore,
      errorHandler: failOnOurPage,
    },
    oauthRedirectController
  );

  // OAuth callback route
  fastify.get(
    '/callback/:provider',
    {
      schema: {
        params: Type.Object({ provider: OAuthProviderSchema }),
        querystring: Type.Object({
          code: Type.Optional(Type.String()),
          state: Type.Optional(Type.String()),
          error: Type.Optional(Type.String()),
        }),
      },
      onRequest: noStore,
      // Without the cookie of a sign-in in progress the handler calls no provider and writes nothing, and any page
      // can make a browser ask for this address: counted, it would refuse the visitor's own sign-in.
      preHandler: async (request, reply) => {
        if (hasOAuthTransaction(request)) await limitCallback(request, reply);
      },
      errorHandler: failOnOurPage,
    },
    oauthCallbackController
  );

  // Refresh access token using HttpOnly refresh_token cookie
  fastify.post(
    '/refresh',
    {
      // Without the cookie the handler answers 401 with no query, and every visitor of the landing gets there.
      preHandler: async (request, reply) => {
        if (request.cookies?.refresh_token) await limitRefresh(request, reply);
      },
      schema: {
        response: {
          200: RefreshResponseSchema,
          401: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    refreshController
  );

  // Revoke refresh token and clear cookie
  fastify.post(
    '/logout',
    {
      schema: {
        response: {
          204: Type.Null(),
        },
      },
    },
    logoutController
  );
}
