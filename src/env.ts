import 'dotenv/config';

function read(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: read('DATABASE_URL', 'postgresql://khamsa:khamsa@localhost:5432/khamsa?schema=public'),
  jwtSecret: read('JWT_SECRET', 'dev-khamsa-jwt-secret-change-me'),
  qrSecret: read('QR_SECRET', 'dev-khamsa-qr-secret-change-me'),
  otpSecret: read('OTP_SECRET', 'dev-khamsa-otp-secret-change-me'),
  otpTtlMinutes: Number(process.env.OTP_TTL_MINUTES ?? 5),
  otpDevMode: (process.env.OTP_DEV_MODE ?? 'true') === 'true',
  corsOrigin: process.env.CORS_ORIGIN ?? '*',
};

if (env.nodeEnv === 'production' && env.jwtSecret.startsWith('dev-')) {
  console.warn('[khamsa] WARNING: using development secrets in production');
}
