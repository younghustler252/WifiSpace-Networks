// validators/subscription.validators.js
import { z } from "zod";

export const subscribeSchema = z.object({
	accountId: z.string().min(1),
	planId: z.string().min(1),
	cycles: z.number().int().min(1).optional()
});

export const adminCreateSubscriptionSchema = subscribeSchema.extend({
	activateImmediately: z.boolean().optional(),
	startDate: z.coerce.date().optional()
});
export const setAutoRenewSchema = z.object({
	enabled: z.boolean(),
	method: z.enum(["wallet", "card", "wallet_then_card"]).optional(),
	cardId: z.string().min(1).optional()
});
export const changePlanSchema = z.object({ newPlanId: z.string().min(1) });
export const customerChangePlanSchema = z.object({
	accountId: z.string().min(1),
	newPlanId: z.string().min(1),
	payWith: z.enum(["gateway", "wallet"]).optional(),
	callbackUrl: z.string().url().optional()
});
export const suspendSubscriptionSchema = z.object({ reason: z.string().optional() });
export const cancelSubscriptionSchema = z.object({
	reason: z.string({ error: "A cancellation reason is required" }).trim().min(3, "Give a reason of at least 3 characters").max(500),
	confirmMistake: z.boolean().optional()
});
export const forceExpireSubscriptionSchema = z.object({ reason: z.string().optional() });
export const extendSubscriptionSchema = z.object({
	days: z.number().int().refine((d) => d !== 0, "Days must be non-zero"),
	reason: z.string().optional()
});

export const resyncSubscriptionSchema = z.object({ routerId: z.string().optional() });