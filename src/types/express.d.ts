import type { Business, User } from '@prisma/client';

declare global {
  namespace Express {
    interface Request {
      user?: User;
      business?: Business;
    }
  }
}

export {};
