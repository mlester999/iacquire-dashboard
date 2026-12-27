import { z } from "zod";

/** Influencer research stays unavailable until there is a source adapter to run it. */
export const INFLUENCER_RESEARCH_AVAILABLE = false;
export const INFLUENCER_PLATFORM_ADAPTERS: readonly string[] = [];

export const TARGETING_TAG_LENGTH = 120;
export const TARGETING_TAG_LIMITS = {
  industries: 15,
  countries: 15,
  regions: 20,
  servicesNeeded: 15,
  keywords: 20,
  buyingSignals: 15,
  excluded: 30,
} as const;
export type TargetingTag = keyof typeof TARGETING_TAG_LIMITS;
export const TARGETING_CHANGED = "The saved targeting rules changed while you were editing. Your draft is still here.";
const list = (key: TargetingTag) => z.array(z.string().trim().min(1).max(TARGETING_TAG_LENGTH)).max(TARGETING_TAG_LIMITS[key]).default([]);

/** Lead targeting rules captured in the Leads workspace. Company-provided data only. */
export const targetingSchema = z.object({
  industries: list("industries"),
  countries: list("countries"),
  regions: list("regions"),
  businessSize: z.enum(["any", "solo", "2-10", "11-50", "51-200", "200+"]).default("any"),
  servicesNeeded: list("servicesNeeded"),
  keywords: list("keywords"),
  customerType: z.enum(["b2b", "b2c", "both"]).default("b2b"),
  buyingSignals: list("buyingSignals"),
  excluded: list("excluded"),
  minimumCriteria: z.string().trim().max(1000).default(""),
  influencer: z
    .object({
      enabled: z.boolean().default(false),
      platform: z.enum(["instagram", "tiktok", "youtube", "linkedin", "x", "other"]).default("instagram"),
      niche: z.string().trim().max(120).default(""),
      region: z.string().trim().max(120).default(""),
      minFollowers: z.coerce.number().int().min(0).max(100_000_000).default(0),
      engagementCriteria: z.string().trim().max(300).default(""),
      objective: z.string().trim().max(300).default(""),
    })
    .default({ enabled: false, platform: "instagram", niche: "", region: "", minFollowers: 0, engagementCriteria: "", objective: "" }),
});
export type Targeting = z.infer<typeof targetingSchema>;

/** True only when saved targeting adds a real constraint beyond the form's defaults. */
export function hasExplicitTargeting(value: unknown): boolean {
  const parsed = targetingSchema.safeParse(value ?? {});
  if (!parsed.success) return false;
  const t = parsed.data;
  return Boolean(
    t.industries.length || t.countries.length || t.regions.length || t.servicesNeeded.length || t.keywords.length ||
    t.buyingSignals.length || t.excluded.length || t.minimumCriteria || t.businessSize !== "any" ||
    t.customerType !== "b2b" || t.influencer.enabled,
  );
}
