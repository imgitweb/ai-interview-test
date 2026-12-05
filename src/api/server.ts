process.env.APP_NAME ??= 'api';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { pinoHttp } from 'pino-http';
import mongoose from 'mongoose';
import { env } from '../core/config.js';
import { connectDb } from '../core/db.js';
import { logger } from '../core/logger.js';
import { Interview, Job } from '../core/models.js';
import { errorHandler } from './middleware/errors.js';
import { requireAdminKey, requireInternal, requireStudent } from './middleware/auth.js';
import { authRouter } from './routes/auth.js';
import { meRouter } from './routes/me.js';
import { interviewsRouter } from './routes/interviews.js';
import { internalRouter } from './routes/internal.js';
import { webhooksRouter } from './routes/webhooks.js';
import { adminRouter } from './routes/admin.js';

const app = express();
app.set('trust proxy', 1); // behind Nginx
app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: false })); // mobile app only; no browser origins
app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/healthz' } }));

// Raw-body route first.
app.use('/webhooks', webhooksRouter);

if (env.AUTH_MODE === 'none' || env.NODE_ENV !== 'production') {
  const publicDir = path.resolve(process.cwd(), 'public');
  app.get('/test', (_req, res) => {
    res.removeHeader('Content-Security-Policy');
    res.sendFile(path.join(publicDir, 'test.html'));
  });
  app.get('/test.js', (_req, res) => {
    res.sendFile(path.join(publicDir, 'test.js'));
  });
}

app.use(express.json({ limit: '256kb' }));

app.get('/healthz', async (_req, res) => {
  const db = mongoose.connection.readyState === 1;
  const oldestQueued = await Job.findOne({ status: 'queued', runAt: { $lte: new Date() } }).sort({ runAt: 1 }).select('runAt').lean().catch(() => null);
  const queueLagSec = oldestQueued ? Math.round((Date.now() - oldestQueued.runAt.getTime()) / 1000) : 0;
  const live = await Interview.findOne({ status: 'live' }).sort({ lastHeartbeatAt: -1 }).select('lastHeartbeatAt').lean().catch(() => null);
  const ok = db && queueLagSec < 300;
  res.status(ok ? 200 : 503).json({ db, queueLagSec, agentLastSeen: live?.lastHeartbeatAt ?? null });
});

app.use('/internal', requireInternal, internalRouter);

const apiLimiter = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false });
if (env.AUTH_MODE === 'jwt') app.use('/api/auth', authRouter); // no login routes in testing mode
app.use('/api/me', requireStudent, apiLimiter, meRouter);
app.use('/api/interviews', requireStudent, apiLimiter, interviewsRouter);
app.use('/admin', requireAdminKey, adminRouter);

app.use((_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } }));
app.use(errorHandler);

await connectDb();
const server = app.listen(env.PORT, '127.0.0.1', () => logger.info({ port: env.PORT, authMode: env.AUTH_MODE }, 'api listening'));

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    logger.info('shutting down');
    server.close(() => mongoose.disconnect().then(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
