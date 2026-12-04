import os from 'node:os';
import { app } from './app';
import { env } from './env';
import { prisma } from './db';

function networkAddress(): string | null {
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

const server = app.listen(env.port, '0.0.0.0', () => {
  const network = networkAddress();
  console.log(`\n  Khamsa API is running\n`);
  console.log(`  Local:   http://localhost:${env.port}`);
  if (network) console.log(`  Network: http://${network}:${env.port}`);
  console.log(`\n  Environment: ${env.nodeEnv} · OTP dev mode: ${env.otpDevMode ? 'on' : 'off'}\n`);
});

async function shutdown(signal: string) {
  console.log(`\n[khamsa] ${signal} received, shutting down…`);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  console.error('[khamsa] unhandled rejection', reason);
});
