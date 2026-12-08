import type { FastifyInstance } from 'fastify';
import { readinessSnapshot } from '../risk/readiness';
import { getHealth } from './health.service';

export async function healthRoutes(app: FastifyInstance) {
  app.get('/health', async (_req, reply) => {
    const result = await getHealth(false);
    return reply.status(result.status === 'ok' ? 200 : 503).send(result);
  });

  // RK-03: readiness (may this instance accept new exposure?) is separate from liveness (/health). 200 only in the READY state.
  app.get('/ready', async (_req, reply) => {
    const snapshot = readinessSnapshot();
    return reply.status(snapshot.state === 'READY' ? 200 : 503).send({ ready: snapshot.state === 'READY', ...snapshot });
  });
}