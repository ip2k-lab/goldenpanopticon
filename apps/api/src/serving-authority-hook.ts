import { pipeline, Readable, Transform } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError } from './catalog.js';
import type { ServingAuthority } from './serving-authority.js';
import { authorityRefusal, opsLog } from './telemetry-log.js';

/** Gate every API response and stop active streams at an authority deadline. */
export function installServingAuthority(app: FastifyInstance, authority: ServingAuthority) {
  const requests = new WeakMap<FastifyRequest, string>();
  const refused = new WeakSet<FastifyRequest>();
  const isApi = (request: FastifyRequest) =>
    request.url.startsWith('/api/') || Boolean(request.routeOptions.url?.startsWith('/api/'));
  // Let Fastify reject malformed input before accessing the database.
  app.addHook('preHandler', async (request, reply) => {
    if (!isApi(request)) return;
    try {
      const expected = await authority.current();
      requests.set(request, expected);
      const release = authority.registerStream(expected, () => reply.raw.destroy());
      reply.raw.once('finish', release);
      reply.raw.once('close', release);
    }
    catch (error) {
      refused.add(request);
      opsLog('serving.authority.refused', { stage: 'pre_handler', reason: authorityRefusal(error) });
      throw new HttpError(503, 'Serving policy unavailable');
    }
  });
  app.addHook('onSend', async (request, reply, payload) => {
    if (!isApi(request) || refused.has(request)) return payload;
    const expected = requests.get(request);
    if (!expected && reply.statusCode >= 400) return payload;
    try {
      if (!expected || await authority.current() !== expected) throw new Error('Authority changed');
      authority.assertCurrent(expected);
      if (payload instanceof Readable) {
        const checked = new Transform({
          readableHighWaterMark: 0,
          transform(chunk, _encoding, done) {
            try { authority.assertCurrent(expected); done(null, chunk); }
            catch (error) { done(error as Error); }
          },
        });
        const release = authority.registerStream(expected, () => {
          payload.destroy();
          checked.destroy();
          reply.raw.destroy();
        });
        checked.once('close', release);
        reply.raw.once('close', release);
        checked.on('error', () => reply.raw.destroy());
        pipeline(payload, checked, () => {});
        return checked;
      }
      return payload;
    } catch (error) {
      refused.add(request);
      opsLog('serving.authority.refused', { stage: 'on_send', reason: authorityRefusal(error) });
      throw new HttpError(503, 'Serving policy unavailable');
    }
  });
}
