import { FastifyInstance } from 'fastify';
import {
  loginController,
  signupController,
  oauthRedirectController,
  oauthCallbackController,
  linkGithubController,
} from '../controllers/auth.controller';
import { refreshController, logoutController } from '../controllers/refresh.controller';
import {
  LoginBodySchema,
  SignupBodySchema,
  AuthResponseSchema,
  RefreshResponseSchema,
  ErrorResponseSchema,
  OAuthProviderSchema,
} from '../schemas/auth.schema';
import { Type } from '@sinclair/typebox';

export async function authRoutes(fastify: FastifyInstance) {
  // Signup route
  fastify.post(
    '/signup',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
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
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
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
      schema: {
        params: Type.Object({
          provider: OAuthProviderSchema,
        }),
        response: {
          302: Type.Null(), // Redirect response
          400: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    oauthRedirectController
  );

  // OAuth callback route
  fastify.get(
    '/callback/:provider',
    {
      schema: {
        params: Type.Object({
          provider: OAuthProviderSchema,
        }),
        querystring: Type.Object({
          code: Type.String({
            description: 'Authorization code from OAuth provider',
          }),
          state: Type.Optional(Type.String()),
        }),
        response: {
          200: AuthResponseSchema,
          400: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    oauthCallbackController
  );

  // GitHub account link route (JWT protected)
  fastify.get(
    '/link/github',
    {
      preHandler: [fastify.authenticate],
    },
    linkGithubController
  );

  // Refresh access token using HttpOnly refresh_token cookie
  fastify.post(
    '/refresh',
    {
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
