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
import { settlePayment, verifyPaystackSignature } from './lib/payments';

export function createApp(db: Db) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(securityHeaders);

  // Payment webhook: raw body is required to verify the provider signature, so it is mounted before express.json().
  app.post('/api/payments/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res, next) => {
    try {
      const raw = req.body as Buffer;
      if (!Buffer.isBuffer(raw) || !verifyPaystackSignature(raw, req.headers['x-paystack-signature'] as string | undefined)) return res.status(401).json({ error: 'Invalid signature' });
      const evt = JSON.parse(raw.toString('utf8'));
      if (evt.event === 'charge.success' && evt.data?.reference) {
        const out = await settlePayment(db, String(evt.data.reference), { providerEventId: `${evt.event}:${evt.data.id}`, event: evt.event, amount: Number(evt.data.amount), currency: String(evt.data.currency), raw: evt });
        return res.json({ received: true, result: out.status });
      }
      res.json({ received: true, ignored: true });
    } catch (e) { next(e); }
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(csrfGuard);
  app.use(sessionMiddleware(db));

  app.get('/api/health', (_req, res) => res.json({ ok: true, db: db.kind }));
  app.use('/api/auth', authRoutes(db));
  app.use('/api/me', meRoutes(db));
  app.use('/api/admin', adminRoutes(db));
  app.use('/api/projects', projectRoutes(db));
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
