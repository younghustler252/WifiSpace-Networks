import { z } from "zod";
import { PAYMENT_GATEWAY_LIST } from "../domain/payment.enum.js";

export const initiatePaymentSchema = z.object({
	accountId: z.string().min(1),
	planId: z.string().min(1),
	cycles: z.number().int().min(1).optional(),
	gateway: z.enum(PAYMENT_GATEWAY_LIST).optional(),
	callbackUrl: z.string().url().optional()
});

export const savedCardPaymentSchema = z.object({
	accountId: z.string().min(1),
	planId: z.string().min(1),
	cycles: z.number().int().min(1).optional(),
	cardId: z.string().min(1).optional()
});

export const recordPaymentSchema = z.object({
	accountId: z.string().min(1),
	planId: z.string().min(1),
	cycles: z.number().int().min(1).optional(),
	paymentChannel: z.string().optional(),
	startDate: z.coerce.date().optional(),
	note: z.string().optional()
});

export const updatePaymentStatusSchema = z.object({
	status: z.enum(["successful", "failed", "expired"]),
	reason: z.string().optional()
});

export const markPaymentDuplicateSchema = z.object({
	originalReference: z.string().trim().min(1, "The original payment reference is required").max(200),
	reason: z.string().trim().min(1, "A reason is required").max(500),
	confirmAccidentalDuplicate: z.literal(true, { message: "You must confirm this is an accidental duplicate record, not a genuine second charge" }),
	acknowledgeBusinessEffects: z.boolean().optional()
}).strict();

export const verifyPaymentSchema = z.object({ reference: z.string().min(1) });