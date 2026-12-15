import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { config } from './config';
import type { Db } from './lib/db';
import { csrfGuard, requireAuth, securityHeaders, sessionMiddleware } from './lib/security';
import { errorHandler, HttpError } from './lib/http';
import { authRoutes, meRoutes } from './routes/auth';
import { clientRoutes } from './routes/client';
import { adminRoutes } from './routes/admin';
import { projectRoutes } from './routes/projects';
import { membershipAdminRoutes, membershipRoutes, opsRoutes } from './routes/membership';
import { acceptWebhook } from './lib/webhooks';

export function createApp(db: Db) {
  const app = express();
  app.disable('x-powered-by');
  // Number of reverse-proxy hops whose X-Forwarded-* headers we believe (TRUST_PROXY_HOPS, default 1 = one platform load balancer).
  // Used for the client IP (rate limits, audit). Origin/CSRF checks never read forwarded headers in production.
  app.set('trust proxy', config.trustProxyHops);
  app.use(securityHeaders);

  // Payment webhook: raw body is required to verify the provider signature, so it is mounted before express.json().
  app.post('/api/payments/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res, next) => {
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const out = await acceptWebhook(db, raw, req.headers);
      res.status(out.status).json(out.body);
    } catch (e) { next(e); }
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(csrfGuard);
  app.use(sessionMiddleware(db));

  // Health = the process is up AND the database answers. A generic 503 (no detail) lets a host's health check restart/redirect safely.
  app.get('/api/health', async (_req, res) => {
    try { await db.one('select 1 as ok'); res.json({ ok: true, db: db.kind }); } catch { res.status(503).json({ ok: false }); }
  });
  app.use('/api/auth', authRoutes(db));
  app.use('/api/me', meRoutes(db));
  app.use('/api/admin/memberships', membershipAdminRoutes(db));
  app.use('/api/admin', adminRoutes(db));
  app.use('/api/projects', projectRoutes(db));
  app.use('/api/ops', opsRoutes(db));
  app.use('/api', membershipRoutes(db));
  app.use('/api', clientRoutes(db));
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));

  const dist = path.resolve('dist');
  if (fs.existsSync(dist)) {
    app.use(express.static(dist, { maxAge: '1h', index: false }));
    app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  }
  app.use(errorHandler);
  void requireAuth; void config;
  return app;
}
