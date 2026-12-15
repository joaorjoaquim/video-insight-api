import { Type, type TSchema } from '@sinclair/typebox';

export const DeleteAccountBodySchema = Type.Object(
  {
    confirm: Type.String({
      maxLength: 320,
      description: "The account's own e-mail, typed by the person",
    }),
  },
  { additionalProperties: false }
);

export const AccountRefusalSchema = Type.Object({
  message: Type.String(),
  code: Type.Optional(Type.String()),
});

const nullable = <T extends TSchema>(schema: T) =>
  Type.Union([schema, Type.Null()]);
const text = Type.String();
const date = Type.String({ format: 'date-time' });

export const ExportQuerySchema = Type.Object({
  after: Type.Integer({ minimum: 0, default: 0, description: '`next` of the page before' }),
});

/** A copy of everything, for the person to take. What is not named here does not leave. */
export const AccountExportSchema = Type.Object({
  format: Type.Literal(1),
  exportedAt: date,
  account: Type.Optional(
    Type.Object({
      email: text,
      name: text,
      avatarUrl: nullable(text),
      provider: nullable(text),
      providerId: nullable(text),
      githubUsername: nullable(text),
      githubId: nullable(text),
      credits: Type.Number(),
      referralCode: nullable(text),
      referredByCode: nullable(text),
      createdAt: date,
    })
  ),
  movements: Type.Optional(
    Type.Array(
      Type.Object({
        amount: Type.Number(),
        type: text,
        status: text,
        description: nullable(text),
        createdAt: date,
      })
    )
  ),
  promoCodes: Type.Optional(
    Type.Array(Type.Object({ code: text, redeemedAt: date }))
  ),
  videos: Type.Array(
    Type.Object({
      url: text,
      title: nullable(text),
      duration: nullable(Type.Number()),
      status: text,
      language: nullable(text),
      createdAt: date,
      summary: Type.Any(),
      insights: Type.Any(),
      mindMap: Type.Any(),
      transcript: nullable(
        Type.Array(Type.Object({ time: text, text }))
      ),
      transcription: nullable(text),
      links: Type.Array(
        Type.Object({ url: text, createdAt: text, revokedAt: nullable(text) })
      ),
    })
  ),
  next: nullable(Type.Integer()),
});
