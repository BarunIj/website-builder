import { z } from "zod";

export const F26_FEATURE_ID = "R36-F26";
export const F26_CONTRACT = "contracts.download.rpc.v1";
export const F26_CLOUD_EVENT_TYPE =
  "com.atelier.r36.r25_branded_email_edge_inbound_reply_pipe.v1";

export const BrandedEmailCreateSchema = z.object({
  domain: z
    .string()
    .min(3)
    .max(253)
    .regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i),
  dkimSelector: z
    .string()
    .min(1)
    .max(63)
    .regex(/^[a-z0-9_-]+$/i)
    .default("atelier2026"),
  fromAddress: z.string().email(),
  replyToDomain: z.string().min(3).max(253),
  mtaStsMode: z.enum(["enforce", "testing", "none"]).default("enforce"),
  mtaStsMaxAgeSeconds: z
    .number()
    .int()
    .min(86400)
    .max(31557600)
    .default(604800),
});

export const BrandedEmailPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["active", "paused", "archived"]).optional(),
  mtaStsMode: z.enum(["enforce", "testing", "none"]).optional(),
  dkimSelector: z
    .string()
    .min(1)
    .max(63)
    .regex(/^[a-z0-9_-]+$/i)
    .optional(),
});

export const EnqueueOutboundEmailSchema = z.object({
  configId: z.string().min(1),
  toAddress: z.string().email(),
  subject: z.string().min(1).max(255),
  textBody: z.string().min(1).max(65536),
  threadId: z.string().min(1).max(128).optional(),
});

export const InboundReplyWebhookSchema = z.object({
  messageId: z.string().min(1).max(255),
  fromAddress: z.string().email(),
  toAddress: z.string().email(),
  inReplyToThreadId: z.string().min(1).max(128),
  subject: z.string().min(1).max(255),
  textBody: z.string().min(1).max(65536),
  timestampSec: z.number().int().positive(),
  signatureHex: z.string().min(16),
});

export type BrandedEmailCreateInput = z.infer<typeof BrandedEmailCreateSchema>;
export type BrandedEmailPatchInput = z.infer<typeof BrandedEmailPatchSchema>;
export type EnqueueOutboundEmailInput = z.infer<
  typeof EnqueueOutboundEmailSchema
>;
export type InboundReplyWebhookInput = z.infer<
  typeof InboundReplyWebhookSchema
>;
