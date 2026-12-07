export interface Template {
  id: string;
  title: string;
  description: string;
  imageUrl?: string;
  githubUrl?: string;
  localPath?: VendoredTemplatePath;
  isOfficial: boolean;
  isExperimental?: boolean;
  requiresNeon?: boolean;
}

// API Template interface from the external API
export interface ApiTemplate {
  githubOrg: string;
  githubRepo: string;
  title: string;
  description: string;
  imageUrl: string;
}

export const DEFAULT_TEMPLATE_ID = "react";
export const VENDORED_TEMPLATE_PATHS = [
  "vendor/nextjs-template",
  "vendor/react-vite-nitro",
  "vendor/portal-mini-store-template",
] as const;
type VendoredTemplatePath = (typeof VENDORED_TEMPLATE_PATHS)[number];

export const DEFAULT_TEMPLATE = {
  id: DEFAULT_TEMPLATE_ID,
  title: "React.js Template",
  description: "Uses React.js, Vite, Shadcn, Tailwind and TypeScript.",
  isOfficial: true,
};

const PORTAL_MINI_STORE_ID = "portal-mini-store";
export const NEON_TEMPLATE_IDS = new Set<string>([PORTAL_MINI_STORE_ID]);

export const localTemplatesData: Template[] = [
  DEFAULT_TEMPLATE,
  {
    id: "next",
    title: "Next.js Template",
    description: "Uses Next.js, React.js, Shadcn, Tailwind and TypeScript.",
    localPath: VENDORED_TEMPLATE_PATHS[0],
    isOfficial: true,
  },
  {
    id: "react-vite-nitro",
    title: "Fullstack Vite+Nitro Template",
    description:
      "Full-stack React + Vite + Nitro backend with Shadcn, Tailwind, TypeScript.",
    localPath: VENDORED_TEMPLATE_PATHS[1],
    isOfficial: true,
    isExperimental: true,
  },
  {
    id: PORTAL_MINI_STORE_ID,
    title: "Portal: Mini Store Template",
    description: "Uses Neon DB, Payload CMS, Next.js",
    localPath: VENDORED_TEMPLATE_PATHS[2],
    isOfficial: true,
    isExperimental: true,
    requiresNeon: true,
  },
];
