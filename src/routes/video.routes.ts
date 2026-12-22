import { FastifyInstance } from 'fastify';
import {
  createVideoHandler,
  getVideoHandler,
  getUserVideosHandler,
  checkVideoStatusHandler,
  processVideoHandler,
  getFailedVideosHandler,
  getVideoTraceHandler,
} from '../controllers/video.controller';
import {
  closeShareHandler,
  openShareHandler,
} from '../controllers/share.controller';
import {
  CloseShareResponseSchema,
  ShareRefusalSchema,
  ShareResponseSchema,
} from '../schemas/share.schema';
import {
  CreateVideoBodySchema,
  GetVideoParamsSchema,
  ProcessVideoParamsSchema,
  VideoResponseSchema,
  VideoListResponseSchema,
  VideoDetailResponseSchema,
  VideoStatusResponseSchema,
  ErrorResponseSchema,
} from '../schemas/video.schema';
import { Type } from '@sinclair/typebox';

export async function videoRoutes(fastify: FastifyInstance) {
  // Apply authentication to all video routes
  fastify.addHook('preHandler', fastify.authenticate);

  fastify.post(
    '/',
    {
      preHandler: fastify.limit('video_user'),
      schema: {
        body: CreateVideoBodySchema,
        response: {
          201: VideoResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          422: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    createVideoHandler
  );

  fastify.get(
    '/',
    {
      schema: {
        querystring: Type.Object({
          status: Type.Optional(
            Type.String({ description: 'Filter by video status' })
          ),
          limit: Type.Optional(
            Type.Number({ description: 'Number of videos to return' })
          ),
          offset: Type.Optional(
            Type.Number({ description: 'Number of videos to skip' })
          ),
        }),
        response: {
          200: Type.Object({
            videos: VideoListResponseSchema,
            pagination: Type.Object({
              total: Type.Number(),
              limit: Type.Number(),
              offset: Type.Number(),
            }),
          }),
          401: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    getUserVideosHandler
  );

  fastify.get(
    '/failed',
    {
      schema: {
        querystring: Type.Object({
          limit: Type.Optional(
            Type.Number({ description: 'Number of failed videos to return' })
          ),
          offset: Type.Optional(
            Type.Number({ description: 'Number of failed videos to skip' })
          ),
        }),
        response: {
          200: Type.Object({
            videos: VideoListResponseSchema,
            pagination: Type.Object({
              total: Type.Number(),
              limit: Type.Number(),
              offset: Type.Number(),
            }),
            errorSummary: Type.Object({
              downloadFailures: Type.Number(),
              transcriptionFailures: Type.Number(),
              aiProcessingFailures: Type.Number(),
              creditFailures: Type.Number(),
              unknownFailures: Type.Number(),
            }),
          }),
          401: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    getFailedVideosHandler
  );

  fastify.get(
    '/:id/trace',
    {
      schema: {
        params: GetVideoParamsSchema,
        response: {
          200: Type.Object({
            correlationId: Type.Union([Type.String(), Type.Null()]),
            events: Type.Array(Type.Any()),
          }),
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    getVideoTraceHandler
  );

  fastify.get(
    '/:id',
    {
      schema: {
        params: GetVideoParamsSchema,
        response: {
          200: VideoDetailResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    getVideoHandler
  );

  fastify.post(
    '/:id/process',
    {
      schema: {
        params: ProcessVideoParamsSchema,
        response: {
          202: Type.Object({
            message: Type.String(),
            videoId: Type.Number(),
          }),
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    processVideoHandler
  );

  fastify.get(
    '/:id/status',
    {
      schema: {
        params: GetVideoParamsSchema,
        response: {
          200: VideoStatusResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    checkVideoStatusHandler
  );

  fastify.post(
    '/:id/share',
    {
      preHandler: fastify.limit('share_user'),
      schema: {
        params: GetVideoParamsSchema,
        response: {
          200: ShareResponseSchema,
          201: ShareResponseSchema,
          '4xx': ShareRefusalSchema,
          503: ShareRefusalSchema,
        },
      },
    },
    openShareHandler
  );

  fastify.delete(
    '/:id/share',
    {
      preHandler: fastify.limit('share_user'),
      schema: {
        params: GetVideoParamsSchema,
        response: {
          200: CloseShareResponseSchema,
          '4xx': ShareRefusalSchema,
        },
      },
    },
    closeShareHandler
  );
}
