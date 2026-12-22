import 'fastify';
import type { RuleName } from '../config/rate-limits';

declare module 'fastify' {
    interface FastifyInstance {
        authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
        limit: (...rules: RuleName[]) => (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | void>;
        jwt: {
            sign: (payload: { userId: number; email: string }) => string;
            verify: (token: string) => { userId: number; email: string };
        };
    }

    interface FastifyRequest {
        user: {
            userId: number;
            email: string;
        } | undefined;
    }
}
export { };