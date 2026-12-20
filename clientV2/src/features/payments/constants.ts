export const PAYMENT_STATUS_OPTIONS = [
	{ value: "initiated", label: "Initiated" },
	{ value: "pending", label: "Pending" },
	{ value: "successful", label: "Successful" },
	{ value: "failed", label: "Failed" },
	{ value: "expired", label: "Expired" },
	{ value: "refunded", label: "Refunded" },
	{ value: "duplicate", label: "Duplicate" },
] as const;

export const PAYMENT_CHANNEL_OPTIONS = [
	{ value: "cash", label: "Cash" },
	{ value: "bank_transfer", label: "Bank transfer" },
	{ value: "pos", label: "POS" },
	{ value: "mobile_money", label: "Mobile money" },
	{ value: "wallet", label: "Wallet" },
] as const;

export const SETTABLE_STATUS_OPTIONS = [
	{ value: "successful", label: "Successful (money received)" },
	{ value: "failed", label: "Failed" },
	{ value: "expired", label: "Expired" },
] as const;

export const RECONCILIATION_FILTER_OPTIONS = [{ value: "required", label: "Reconciliation required" }] as const;

export const LINK_CONFIDENCE_LABELS: Record<string, string> = {
	confirmed: "Linked to the subscription it last changed",
	superseded: "Subscription changed since: manual review needed",
	unverified: "Link could not be verified: manual review needed",
	not_applicable: "Never processed",
};

export const PAYMENT_ERROR_CODES = {
	PAYMENT_NOT_FOUND: "PAYMENT_NOT_FOUND",
	GATEWAY_INIT_FAILED: "GATEWAY_INIT_FAILED",
	GATEWAY_VERIFY_FAILED: "GATEWAY_VERIFY_FAILED",
	INVALID_WEBHOOK_SIGNATURE: "INVALID_WEBHOOK_SIGNATURE",
	UNSUPPORTED_GATEWAY: "UNSUPPORTED_GATEWAY",
	NO_SAVED_CARD: "NO_SAVED_CARD",
	CARD_EXPIRED: "CARD_EXPIRED",
	CARD_CHARGE_FAILED: "CARD_CHARGE_FAILED",
	CARD_CHARGE_PENDING: "CARD_CHARGE_PENDING",
	CARD_AMOUNT_MISMATCH: "CARD_AMOUNT_MISMATCH",
	PAYMENT_MARKED_DUPLICATE: "PAYMENT_MARKED_DUPLICATE",
} as const;

export const DUPLICATE_ERROR_MESSAGES: Record<string, string> = {
	DUPLICATE_ORIGINAL_NOT_FOUND: "No payment matches that original reference. Check it and try again.",
	DUPLICATE_SELF_REFERENCE: "That is this payment's own reference. Enter the reference of the original payment.",
	DUPLICATE_ALREADY_CLASSIFIED: "This payment has already been marked as a duplicate.",
	DUPLICATE_STATUS_NOT_ELIGIBLE: "This payment can't be marked as a duplicate in its current status.",
	DUPLICATE_ALREADY_PROCESSED: "This payment was already processed and is not a successful payment, so it can't be marked as a duplicate here.",
	DUPLICATE_ACKNOWLEDGEMENT_REQUIRED: "Confirm that you understand this payment was already processed and that marking it as a duplicate does not correct the subscription or wallet.",
	DUPLICATE_INVALID_ORIGINAL: "The original must be a successful payment that isn't itself a duplicate.",
	DUPLICATE_RELATIONSHIP_MISMATCH: "These two payments don't match (customer, account, plan, cycles, amount or gateway), so this can't be confirmed as an accidental duplicate.",
	DUPLICATE_CONFLICT: "A related payment changed while this was being saved. Nothing was changed. Review it and try again.",
	DUPLICATE_AUDIT_FAILED: "The action couldn't be recorded, so nothing was changed. Try again.",
	PAYMENT_MARKED_DUPLICATE: "This payment is marked as a duplicate and can no longer be changed.",
};

export const CUSTOMER_STATUS_LABELS: Record<string, { label: string; tone: "success" | "warning" | "danger" | "neutral" | "info" }> = {
	successful: { label: "Successful", tone: "success" },
	pending: { label: "Pending", tone: "warning" },
	initiated: { label: "Pending", tone: "warning" },
	failed: { label: "Failed", tone: "danger" },
	expired: { label: "Expired", tone: "neutral" },
	refunded: { label: "Refunded", tone: "info" },
};

export const PAYMENT_ERROR_MESSAGES: Record<string, string> = {
	[PAYMENT_ERROR_CODES.PAYMENT_NOT_FOUND]: "We couldn't find that payment.",
	[PAYMENT_ERROR_CODES.GATEWAY_INIT_FAILED]: "We couldn't start the payment. Please try again in a moment.",
	[PAYMENT_ERROR_CODES.GATEWAY_VERIFY_FAILED]: "We couldn't confirm the payment yet. Try again shortly.",
	[PAYMENT_ERROR_CODES.UNSUPPORTED_GATEWAY]: "That payment method isn't available right now.",
	[PAYMENT_ERROR_CODES.NO_SAVED_CARD]: "You don't have a saved card yet. Pay once by card and we'll offer to keep it.",
	[PAYMENT_ERROR_CODES.CARD_EXPIRED]: "That card has expired. Choose another card or pay by card checkout.",
	[PAYMENT_ERROR_CODES.CARD_CHARGE_PENDING]: "Your bank is still confirming the payment. Don't pay again. Your plan is applied automatically once it's confirmed.",
	[PAYMENT_ERROR_CODES.CARD_AMOUNT_MISMATCH]: "We couldn't match the amount charged. Contact support before paying again.",
	...DUPLICATE_ERROR_MESSAGES,
	DOWNGRADE_NOT_ALLOWED: "You can only move to a higher plan mid-cycle. Pick your current plan to renew, or a higher one.",
};