import { Crown, Gem, Star } from "lucide-react";

/**
 * The account's plan, drawn the same way everywhere it appears.
 *
 * These three glyphs and their tones live in one module on purpose: the sidebar card, the
 * billing hero, the models catalogue and the admin editors all have to agree, and a second
 * copy of the mapping is how you end up with a crown in one place and a gem in another.
 *
 *   STANDARD     a gem    — the entry tier
 *   SUBSCRIPTION a crown  — the tier above it
 *   SUPERUSER    a star   — the operator's own standing
 *
 * The star is a plain five-point star, not a sparkle: a sparkle reads as "AI feature"
 * everywhere else in this console, and the operator's tier is a rank, not a capability.
 *
 * Unknown plans resolve to STANDARD rather than rendering nothing, so a plan added later never
 * leaves a hole where a glyph should be.
 */
export const PLAN_ICON = { STANDARD: Gem, SUBSCRIPTION: Crown, SUPERUSER: Star } as const;

export type PlanKey = keyof typeof PLAN_ICON;

export function planLook(plan: string): {
  key: PlanKey;
  Icon: (typeof PLAN_ICON)[PlanKey];
  paid: boolean;
  privileged: boolean;
} {
  const key = (plan in PLAN_ICON ? plan : "STANDARD") as PlanKey;
  return { key, Icon: PLAN_ICON[key], paid: key === "SUBSCRIPTION", privileged: key === "SUPERUSER" };
}

/**
 * The glyph on its own, tinted by plan. Size is a prop because the same mark is 14px in the
 * sidebar and 22px in the billing hero — scaling one shared class would make one of them wrong.
 */
export function PlanMark({ plan, size = 14, className = "" }: { plan: string; size?: number; className?: string }) {
  const { Icon, key } = planLook(plan);
  const tone = key === "SUPERUSER" ? "plan-mark-priv" : key === "SUBSCRIPTION" ? "plan-mark-paid" : "plan-mark-neutral";
  return (
    <span className={`plan-mark ${tone} ${className}`.trim()} title={plan}>
      <Icon size={size} strokeWidth={2.2} aria-hidden="true" />
    </span>
  );
}
