import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { env } from './env';
import { prisma } from './db';
import { errorHandler } from './errors';
import { authRouter } from './routes/auth';
import { adminRouter } from './routes/admin';
import { clientRouter } from './routes/client';
import { providerRouter } from './routes/provider';
import { publicRouter } from './routes/public';

export const app = express();

app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(
  cors({
    origin: env.corsOrigin === '*' ? '*' : env.corsOrigin.split(',').map((origin) => origin.trim()),
  }),
);
app.use(express.json({ limit: '1mb' }));
if (env.nodeEnv !== 'test') app.use(morgan('tiny'));

app.get('/', (_req, res) => {
  res.json({
    name: 'Khamsa API',
    version: '0.1.0',
    docs: 'See README.md',
    health: '/health',
  });
});

app.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', db: 'up', uptime: process.uptime() });
  } catch {
    res.status(503).json({ status: 'degraded', db: 'down' });
  }
});

app.use('/auth', authRouter);
app.use('/public', publicRouter);
app.use('/client', clientRouter);
app.use('/provider', providerRouter);
app.use('/admin', adminRouter);

app.use((req, res) => {
  res.status(404).json({
    error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}` },
  });
});

app.use(errorHandler);
