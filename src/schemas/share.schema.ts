import { Type, type Static } from '@sinclair/typebox';

export const ShareParamsSchema = Type.Object({
  // Any shape gets in: a malformed address is a link that does not exist, not a bad request.
  shareId: Type.String({ maxLength: 200 }),
});

export const ShareResponseSchema = Type.Object({ shareId: Type.String() });

export const CloseShareResponseSchema = Type.Object({
  purged: Type.Boolean({
    description: 'false: a copy of the page may still show for a few minutes',
  }),
});

export const ShareRefusalSchema = Type.Object({
  message: Type.String(),
  code: Type.Optional(Type.String()),
});

/** Everything a visitor may see. What is not here does not leave the API. */
export const PublicSummarySchema = Type.Object({
  title: Type.String(),
  youtubeId: Type.String(),
  duration: Type.Optional(Type.Number()),
  language: Type.Union([Type.Literal('pt-BR'), Type.Literal('en')]),
  channel: Type.Object({
    name: Type.String(),
    url: Type.Optional(Type.String()),
  }),
  summary: Type.Object({
    thesis: Type.String(),
    text: Type.String(),
    topics: Type.Array(Type.String()),
  }),
  sections: Type.Array(
    Type.Object({
      title: Type.String(),
      startSeconds: Type.Optional(Type.Number()),
      items: Type.Array(
        Type.Object({
          label: Type.String(),
          text: Type.String(),
          startSeconds: Type.Optional(Type.Number()),
          evidence: Type.Optional(
            Type.String({ description: 'A short quote, at most 20 words' })
          ),
        })
      ),
    })
  ),
});
export type PublicSummary = Static<typeof PublicSummarySchema>;

export const ShareReportBodySchema = Type.Object(
  {
    reason: Type.Union([
      Type.Literal('rights'),
      Type.Literal('harmful'),
      Type.Literal('other'),
    ]),
    message: Type.String({ minLength: 1, maxLength: 1000, pattern: '\\S' }),
    contact: Type.Optional(Type.String({ maxLength: 200 })),
  },
  { additionalProperties: false }
);
export type ShareReport = Static<typeof ShareReportBodySchema>;
