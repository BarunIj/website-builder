import { z } from "zod";

export const HexColorSchema = z
  .string()
  .regex(
    /^#[0-9a-fA-F]{6}$/,
    "Brand color must be a 6-digit hex code (#RRGGBB)",
  );

export const AssetKindSchema = z.enum([
  "svg_icon",
  "brand_illustration",
  "og_banner",
  "logo_mark",
]);

export const AssetProviderSchema = z.enum([
  "r17_comfyui",
  "local_svg_lucide_fallback",
]);

export const CreateBrandAssetSlotSchema = z.object({
  name: z.string().trim().min(1).max(120),
  brandName: z.string().trim().min(1).max(80).default("Acme Studio"),
  paletteHex: z
    .array(HexColorSchema)
    .min(1)
    .max(8)
    .default(["#2563eb", "#0f172a", "#f8fafc"]),
  preferredProvider: AssetProviderSchema.default("r17_comfyui"),
  r17Online: z.boolean().default(true),
  bundleTarget: z.enum(["local_assets", "r2_cdn"]).default("local_assets"),
  forbidExternalUnsplash: z.boolean().default(true),
});

export type CreateBrandAssetSlotInput = z.input<
  typeof CreateBrandAssetSlotSchema
>;

export interface BrandAssetSlotPayload {
  name: string;
  brandName: string;
  paletteHex: string[];
  preferredProvider: z.infer<typeof AssetProviderSchema>;
  r17Online: boolean;
  bundleTarget: "local_assets" | "r2_cdn";
  forbidExternalUnsplash: boolean;
}

export const UpdateBrandAssetSlotSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().trim().min(1).max(120).optional(),
  brandName: z.string().trim().min(1).max(80).optional(),
  paletteHex: z.array(HexColorSchema).min(1).max(8).optional(),
  preferredProvider: AssetProviderSchema.optional(),
  r17Online: z.boolean().optional(),
  bundleTarget: z.enum(["local_assets", "r2_cdn"]).optional(),
  forbidExternalUnsplash: z.boolean().optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
});

export type UpdateBrandAssetSlotInput = z.input<
  typeof UpdateBrandAssetSlotSchema
>;

export const GenerateBrandAssetSchema = z.object({
  slotKey: z.string().trim().min(1).max(80).default("hero-icon"),
  prompt: z.string().trim().min(1).max(500),
  assetKind: AssetKindSchema.default("svg_icon"),
  altText: z.string().trim().min(1).max(200).optional(),
  width: z.number().int().min(16).max(2048).default(128),
  height: z.number().int().min(16).max(2048).default(128),
  candidateUrls: z.array(z.string().min(1)).default([]),
  simulateR17Failure: z.boolean().default(false),
});

export type GenerateBrandAssetInput = z.input<typeof GenerateBrandAssetSchema>;
