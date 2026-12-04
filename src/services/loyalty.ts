import type { Business } from '@prisma/client';
import { prisma } from '../db';
import { ApiError } from '../errors';
import { redemptionInclude, transactionInclude } from '../lib/includes';
import { uniqueMemberCode } from '../lib/codes';

interface EarnArgs {
  business: Business;
  membershipId: string;
  points?: number;
  amount?: number;
  note?: string;
  performedById: string;
}

export async function earnPoints({ business, membershipId, points, amount, note, performedById }: EarnArgs) {
  const earned = points ?? Math.max(1, Math.round((amount ?? 0) * Number(business.pointsPerCurrency)));
  if (!Number.isFinite(earned) || earned <= 0) {
    throw new ApiError(400, 'INVALID_POINTS', 'Points must be greater than zero');
  }

  return prisma.$transaction(async (tx) => {
    const membership = await tx.membership.findFirst({
      where: { id: membershipId, businessId: business.id },
      select: { id: true },
    });
    if (!membership) {
      throw new ApiError(404, 'MEMBER_NOT_FOUND', 'Member not found at this business');
    }

    const updated = await tx.membership.update({
      where: { id: membership.id },
      data: {
        points: { increment: earned },
        lifetimePoints: { increment: earned },
        lastActivityAt: new Date(),
      },
    });

    return tx.transaction.create({
      data: {
        membershipId: membership.id,
        businessId: business.id,
        type: 'EARN',
        points: earned,
        balanceAfter: updated.points,
        note,
        performedById,
      },
      include: transactionInclude,
    });
  });
}

interface AdjustArgs {
  business: Business;
  membershipId: string;
  points: number;
  note: string;
  performedById: string;
}

export async function adjustPoints({ business, membershipId, points, note, performedById }: AdjustArgs) {
  if (!Number.isInteger(points) || points === 0) {
    throw new ApiError(400, 'INVALID_POINTS', 'Adjustment must be a non-zero whole number');
  }

  return prisma.$transaction(async (tx) => {
    const membership = await tx.membership.findFirst({
      where: { id: membershipId, businessId: business.id },
      select: { id: true },
    });
    if (!membership) {
      throw new ApiError(404, 'MEMBER_NOT_FOUND', 'Member not found at this business');
    }

    if (points < 0) {
      const result = await tx.membership.updateMany({
        where: { id: membership.id, points: { gte: Math.abs(points) } },
        data: { points: { increment: points }, lastActivityAt: new Date() },
      });
      if (result.count === 0) {
        throw new ApiError(409, 'INSUFFICIENT_POINTS', 'This member does not have enough points');
      }
    } else {
      await tx.membership.update({
        where: { id: membership.id },
        data: {
          points: { increment: points },
          lifetimePoints: { increment: points },
          lastActivityAt: new Date(),
        },
      });
    }

    const updated = await tx.membership.findUniqueOrThrow({ where: { id: membership.id } });

    return tx.transaction.create({
      data: {
        membershipId: membership.id,
        businessId: business.id,
        type: 'ADJUST',
        points,
        balanceAfter: updated.points,
        note,
        performedById,
      },
      include: transactionInclude,
    });
  });
}

interface RedeemArgs {
  business: Business;
  membershipId: string;
  rewardId: string;
  performedById: string;
  autoFulfill: boolean;
}

export async function redeemReward({ business, membershipId, rewardId, performedById, autoFulfill }: RedeemArgs) {
  return prisma.$transaction(async (tx) => {
    const membership = await tx.membership.findFirst({
      where: { id: membershipId, businessId: business.id },
      select: { id: true, points: true },
    });
    if (!membership) {
      throw new ApiError(404, 'MEMBER_NOT_FOUND', 'Member not found at this business');
    }

    const reward = await tx.reward.findFirst({
      where: { id: rewardId, businessId: business.id, active: true },
    });
    if (!reward) {
      throw new ApiError(404, 'REWARD_NOT_FOUND', 'Reward not found');
    }

    if (reward.stock !== null && reward.stock <= 0) {
      throw new ApiError(409, 'OUT_OF_STOCK', 'This reward is out of stock');
    }

    if (membership.points < reward.pointsCost) {
      throw new ApiError(409, 'INSUFFICIENT_POINTS', 'This member does not have enough points');
    }

    const debited = await tx.membership.updateMany({
      where: { id: membership.id, points: { gte: reward.pointsCost } },
      data: { points: { decrement: reward.pointsCost }, lastActivityAt: new Date() },
    });
    if (debited.count === 0) {
      throw new ApiError(409, 'INSUFFICIENT_POINTS', 'This member does not have enough points');
    }

    if (reward.stock !== null) {
      const stock = await tx.reward.updateMany({
        where: { id: reward.id, stock: { gt: 0 } },
        data: { stock: { decrement: 1 } },
      });
      if (stock.count === 0) {
        throw new ApiError(409, 'OUT_OF_STOCK', 'This reward is out of stock');
      }
    }

    const updated = await tx.membership.findUniqueOrThrow({ where: { id: membership.id } });

    const transaction = await tx.transaction.create({
      data: {
        membershipId: membership.id,
        businessId: business.id,
        rewardId: reward.id,
        type: 'REDEEM',
        points: -reward.pointsCost,
        balanceAfter: updated.points,
        note: `Redeemed ${reward.title}`,
        performedById,
      },
      include: transactionInclude,
    });

    const redemption = await tx.redemption.create({
      data: {
        membershipId: membership.id,
        businessId: business.id,
        rewardId: reward.id,
        pointsSpent: reward.pointsCost,
        status: autoFulfill ? 'FULFILLED' : 'PENDING',
        fulfilledAt: autoFulfill ? new Date() : null,
      },
      include: redemptionInclude,
    });

    return { transaction, redemption };
  });
}

/* -------------------------------------------------------------------------- */
/*  Visit / stamp rewards                                                     */
/* -------------------------------------------------------------------------- */

export function startOfVisitDay(now: Date): Date {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return new Date(`${day}T00:00:00+03:00`);
}

function assertVisitQr(expected: string | null | undefined, scanned: string) {
  if (!expected || expected !== scanned) {
    throw new ApiError(410, 'VISIT_QR_EXPIRED', "This QR is no longer valid. Scan the provider's current QR code.");
  }
}

export async function recordVisit({ business, userId, qrToken }: { business: Business; userId: string; qrToken: string }) {
  assertVisitQr(business.visitQrToken, qrToken);
  if (!business.active) {
    throw new ApiError(403, 'BUSINESS_SUSPENDED', 'This business is not accepting visits right now');
  }
  if (business.visitTarget <= 0 || !business.visitReward?.trim()) {
    throw new ApiError(400, 'NO_VISIT_PROGRAM', 'This business has not configured a visit prize yet');
  }

  const now = new Date();
  const dayStart = startOfVisitDay(now);
  const memberCode = await uniqueMemberCode();

  return prisma.$transaction(async (tx) => {
    const membership = await tx.membership.upsert({
      where: { userId_businessId: { userId, businessId: business.id } },
      create: { userId, businessId: business.id, memberCode },
      update: {},
    });

    const counted = await tx.membership.updateMany({
      where: {
        id: membership.id,
        business: { visitQrToken: qrToken },
        OR: [{ lastVisitAt: null }, { lastVisitAt: { lt: dayStart } }],
      },
      data: {
        visits: { increment: 1 },
        lastVisitAt: now,
        lastActivityAt: now,
      },
    });
    if (counted.count === 0) {
      const currentBusiness = await tx.business.findUnique({
        where: { id: business.id },
        select: { visitQrToken: true },
      });
      assertVisitQr(currentBusiness?.visitQrToken, qrToken);
      throw new ApiError(409, 'ALREADY_VISITED_TODAY', 'You already recorded a visit here today. Come back tomorrow.');
    }

    let updated = await tx.membership.findUniqueOrThrow({
      where: { id: membership.id },
      include: { business: true, user: true },
    });
    let claim = null;
    if (Math.floor(updated.visits / business.visitTarget) > updated.visitsRedeemed) {
      updated = await tx.membership.update({
        where: { id: membership.id },
        data: { visitsRedeemed: { increment: 1 } },
        include: { business: true, user: true },
      });
      claim = await tx.stampClaim.create({
        data: { businessId: business.id, membershipId: membership.id, status: 'PENDING' },
        include: { business: true, membership: { include: { user: true } } },
      });
    }

    return { membership: updated, claim };
  });
}

interface StampArgs {
  business: Business;
  membershipId: string;
}

export async function claimStampReward({ business, membershipId }: StampArgs) {
  if (business.visitTarget <= 0) {
    throw new ApiError(400, 'NO_VISIT_PROGRAM', 'This business does not have a visit reward yet');
  }

  return prisma.$transaction(async (tx) => {
    const membership = await tx.membership.findFirst({
      where: { id: membershipId, businessId: business.id },
      select: { id: true, visits: true, visitsRedeemed: true },
    });
    if (!membership) {
      throw new ApiError(404, 'MEMBER_NOT_FOUND', 'Member not found at this business');
    }

    // Guard the claim so two rapid taps cannot spend the same stamps twice.
    const result = await tx.membership.updateMany({
      where: {
        id: membership.id,
        visits: { gte: (membership.visitsRedeemed + 1) * business.visitTarget },
        visitsRedeemed: membership.visitsRedeemed,
      },
      data: { visitsRedeemed: { increment: 1 }, lastActivityAt: new Date() },
    });
    if (result.count === 0) {
      throw new ApiError(
        409,
        'NO_STAMP_REWARD',
        'Visit a few more times to unlock a free reward',
      );
    }

    return tx.stampClaim.create({
      data: {
        businessId: business.id,
        membershipId: membership.id,
        status: 'PENDING',
      },
      include: { business: true, membership: { include: { user: true } } },
    });
  });
}

interface FulfillStampArgs {
  business: Business;
  claimId: string;
}

export async function fulfillStampClaim({ business, claimId }: FulfillStampArgs) {
  const claim = await prisma.stampClaim.findFirst({
    where: { id: claimId, businessId: business.id },
  });
  if (!claim) {
    throw new ApiError(404, 'STAMP_CLAIM_NOT_FOUND', 'Stamp reward not found');
  }
  if (claim.status !== 'PENDING') {
    throw new ApiError(409, 'ALREADY_HANDLED', 'This stamp reward is already handled');
  }

  return prisma.stampClaim.update({
    where: { id: claim.id },
    data: { status: 'FULFILLED', fulfilledAt: new Date() },
    include: { business: true, membership: { include: { user: true } } },
  });
}

/* -------------------------------------------------------------------------- */
/*  Prize wheel                                                               */
/* -------------------------------------------------------------------------- */

interface SpinArgs {
  business: Business;
  membershipId: string;
  performedById: string;
}

export async function spinWheel({ business, membershipId, performedById }: SpinArgs) {
  if (!business.wheelEnabled) {
    throw new ApiError(400, 'WHEEL_DISABLED', 'This business does not have a prize wheel');
  }

  return prisma.$transaction(async (tx) => {
    const membership = await tx.membership.findFirst({
      where: { id: membershipId, businessId: business.id },
      select: { id: true, points: true },
    });
    if (!membership) {
      throw new ApiError(404, 'MEMBER_NOT_FOUND', 'Member not found at this business');
    }

    const prizes = await tx.wheelPrize.findMany({
      where: { businessId: business.id, active: true },
      include: { reward: true },
    });
    if (prizes.length === 0) {
      throw new ApiError(400, 'NO_WHEEL_PRIZES', 'The wheel has no prizes yet');
    }

    const cost = Math.max(0, business.wheelCost);
    if (cost > membership.points) {
      throw new ApiError(409, 'INSUFFICIENT_POINTS', 'This member does not have enough points to spin');
    }

    const totalWeight = prizes.reduce((sum, prize) => sum + Math.max(1, prize.weight), 0);
    let roll = Math.random() * totalWeight;
    let prize = prizes[prizes.length - 1];
    for (const candidate of prizes) {
      roll -= Math.max(1, candidate.weight);
      if (roll < 0) {
        prize = candidate;
        break;
      }
    }

    let redemption = null;

    if (cost > 0) {
      const debited = await tx.membership.updateMany({
        where: { id: membership.id, points: { gte: cost } },
        data: { points: { decrement: cost }, lastActivityAt: new Date() },
      });
      if (debited.count === 0) {
        throw new ApiError(409, 'INSUFFICIENT_POINTS', 'This member does not have enough points to spin');
      }
    }

    if (prize.points > 0) {
      await tx.membership.update({
        where: { id: membership.id },
        data: { points: { increment: prize.points }, lastActivityAt: new Date() },
      });
    }

    if (prize.rewardId && prize.reward && prize.reward.businessId === business.id) {
      redemption = await tx.redemption.create({
        data: {
          membershipId: membership.id,
          businessId: business.id,
          rewardId: prize.reward.id,
          pointsSpent: 0,
          status: 'FULFILLED',
          fulfilledAt: new Date(),
        },
        include: redemptionInclude,
      });
    }

    const updated = await tx.membership.findUniqueOrThrow({ where: { id: membership.id } });

    const transaction = await tx.transaction.create({
      data: {
        membershipId: membership.id,
        businessId: business.id,
        rewardId: prize.rewardId ?? null,
        type: 'WHEEL',
        points: prize.points - cost,
        balanceAfter: updated.points,
        note: `Wheel: ${prize.label}`,
        performedById,
      },
      include: transactionInclude,
    });

    const spin = await tx.wheelSpin.create({
      data: {
        businessId: business.id,
        membershipId: membership.id,
        prizeId: prize.id,
        label: prize.label,
        points: prize.points,
        rewardId: prize.rewardId ?? null,
      },
    });

    const refreshed = await tx.membership.findUniqueOrThrow({
      where: { id: membership.id },
      include: { business: true, user: true },
    });

    return { spin, prize, transaction, redemption, membership: refreshed };
  });
}
