import { waitUntil } from '@vercel/functions';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { deleteAccount, exportAccount } from '../services/account.service';
import { clearRefreshCookie } from '../services/auth.service';
import { purge } from '../services/share.service';

export async function deleteAccountHandler(
  request: FastifyRequest<{ Body: { confirm: string } }>,
  reply: FastifyReply
) {
  const { userId } = request.user as { userId: number };
  const deletion = await deleteAccount(
    userId,
    request.body.confirm,
    request.cookies.refresh_token
  );

  if (deletion.result === 'mismatch') {
    return reply.status(400).send({
      message: 'That is not the e-mail of this account',
      code: 'CONFIRMATION_MISMATCH',
    });
  }
  if (deletion.result === 'not_here') {
    return reply
      .status(403)
      .send({ message: 'Sign in again to do this', code: 'SIGN_IN_AGAIN' });
  }
  if (deletion.result === 'deleted') {
    waitUntil(Promise.allSettled(deletion.shareIds.map(purge)));
  }
  clearRefreshCookie(reply);
  return reply.status(204).send();
}

export async function exportAccountHandler(
  request: FastifyRequest<{ Querystring: { after: number } }>,
  reply: FastifyReply
) {
  const { userId } = request.user as { userId: number };
  const page = await exportAccount(userId, request.query.after);
  if (!page) return reply.status(404).send({ message: 'User not found' });
  return reply.header('Cache-Control', 'no-store').send(page);
}
