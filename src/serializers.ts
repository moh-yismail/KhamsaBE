const iso = (value: Date | string | null | undefined): string | null =>
  value ? new Date(value).toISOString() : null;

export function serializeUser(user: any) {
  return {
    id: user.id,
    phone: user.phone,
    name: user.name ?? null,
    email: user.email ?? null,
    avatarUrl: user.avatarUrl ?? null,
    roles: user.roles ?? ['CLIENT'],
    createdAt: iso(user.createdAt),
  };
}

export function serializeMember(user: any) {
  return {
    id: user.id,
    name: user.name ?? null,
    phone: user.phone,
    avatarUrl: user.avatarUrl ?? null,
  };
}

export function serializeBusiness(business: any) {
  return {
    id: business.id,
    name: business.name,
    slug: business.slug,
    category: business.category,
    description: business.description ?? null,
    logoUrl: business.logoUrl ?? null,
    bannerUrl: business.bannerUrl ?? null,
    address: business.address ?? null,
    phone: business.phone ?? null,
    currency: business.currency ?? 'SAR',
    pointsPerCurrency: Number(business.pointsPerCurrency ?? 1),
    visitTarget: business.visitTarget ?? 0,
    visitReward: business.visitReward ?? null,
    wheelEnabled: business.wheelEnabled ?? false,
    wheelCost: business.wheelCost ?? 0,
    active: business.active ?? true,
    memberCount: business._count?.memberships ?? undefined,
    rewardCount: business._count?.rewards ?? undefined,
    createdAt: iso(business.createdAt),
  };
}

export function serializeReward(reward: any) {
  return {
    id: reward.id,
    businessId: reward.businessId,
    title: reward.title,
    description: reward.description ?? null,
    pointsCost: reward.pointsCost,
    stock: reward.stock ?? null,
    active: reward.active,
    redemptionCount: reward._count?.redemptions ?? undefined,
    createdAt: iso(reward.createdAt),
  };
}

export function rewardExtras(points: number, rewards: any[]) {
  const usable = rewards.filter((reward) => reward.active && (reward.stock === null || reward.stock > 0));
  const affordable = usable.filter((reward) => reward.pointsCost <= points);
  const nextReward =
    usable
      .filter((reward) => reward.pointsCost > points)
      .sort((a, b) => a.pointsCost - b.pointsCost)[0] ?? null;

  return {
    rewardsAvailable: affordable.length,
    nextReward: nextReward ? serializeReward(nextReward) : null,
  };
}

export function serializeMembership(membership: any, extras?: { rewardsAvailable?: number; nextReward?: any }) {
  const visitTarget = membership.business?.visitTarget ?? 0;
  const visits = membership.visits ?? 0;
  const visitsRedeemed = membership.visitsRedeemed ?? 0;
  const stampsAvailable =
    visitTarget > 0 ? Math.max(0, Math.floor(visits / visitTarget) - visitsRedeemed) : 0;

  return {
    id: membership.id,
    memberCode: membership.memberCode,
    points: membership.points,
    lifetimePoints: membership.lifetimePoints,
    visits,
    visitsRedeemed,
    stampTarget: visitTarget,
    stampProgress: visitTarget > 0 ? visits % visitTarget : 0,
    stampsAvailable,
    joinedAt: iso(membership.joinedAt),
    lastActivityAt: iso(membership.lastActivityAt),
    business: membership.business ? serializeBusiness(membership.business) : null,
    member: membership.user ? serializeMember(membership.user) : null,
    rewardsAvailable: extras?.rewardsAvailable ?? 0,
    nextReward: extras?.nextReward ?? null,
  };
}

export function serializeWheelPrize(prize: any) {
  return {
    id: prize.id,
    businessId: prize.businessId,
    label: prize.label,
    points: prize.points ?? 0,
    rewardId: prize.rewardId ?? null,
    reward: prize.reward ? serializeReward(prize.reward) : null,
    weight: prize.weight ?? 1,
    active: prize.active ?? true,
    createdAt: iso(prize.createdAt),
  };
}

export function serializeWheelSpin(spin: any) {
  return {
    id: spin.id,
    businessId: spin.businessId,
    membershipId: spin.membershipId,
    prizeId: spin.prizeId,
    label: spin.label,
    points: spin.points ?? 0,
    rewardId: spin.rewardId ?? null,
    createdAt: iso(spin.createdAt),
  };
}

export function serializeStampClaim(claim: any) {
  return {
    id: claim.id,
    businessId: claim.businessId,
    membershipId: claim.membershipId,
    status: claim.status,
    createdAt: iso(claim.createdAt),
    fulfilledAt: iso(claim.fulfilledAt),
    business: claim.business ? serializeBusiness(claim.business) : null,
    member: claim.membership?.user ? serializeMember(claim.membership.user) : null,
  };
}

export function serializeTransaction(transaction: any) {
  return {
    id: transaction.id,
    type: transaction.type,
    points: transaction.points,
    balanceAfter: transaction.balanceAfter,
    note: transaction.note ?? null,
    createdAt: iso(transaction.createdAt),
    business: transaction.business ? serializeBusiness(transaction.business) : null,
    reward: transaction.reward ? serializeReward(transaction.reward) : null,
    member: transaction.membership?.user ? serializeMember(transaction.membership.user) : null,
    membershipId: transaction.membershipId,
  };
}

export function serializeRedemption(redemption: any) {
  return {
    id: redemption.id,
    status: redemption.status,
    pointsSpent: redemption.pointsSpent,
    createdAt: iso(redemption.createdAt),
    fulfilledAt: iso(redemption.fulfilledAt),
    membershipId: redemption.membershipId,
    reward: redemption.reward ? serializeReward(redemption.reward) : null,
    business: redemption.business ? serializeBusiness(redemption.business) : null,
    member: redemption.membership?.user ? serializeMember(redemption.membership.user) : null,
  };
}
