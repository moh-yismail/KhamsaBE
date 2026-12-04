import { Prisma } from '@prisma/client';

export const membershipInclude = {
  business: true,
  user: true,
} satisfies Prisma.MembershipInclude;

export const transactionInclude = {
  business: true,
  reward: true,
  membership: { include: { user: true } },
} satisfies Prisma.TransactionInclude;

export const redemptionInclude = {
  business: true,
  reward: true,
  membership: { include: { user: true } },
} satisfies Prisma.RedemptionInclude;

export const businessCountInclude = {
  _count: { select: { memberships: true, rewards: true } },
} satisfies Prisma.BusinessInclude;
