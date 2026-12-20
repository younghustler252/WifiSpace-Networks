import { CUSTOMER_STATUS_LABELS } from "../constants";
import type { Payment } from "../types/payments.types";

export function customerPaymentStatus(status: string) {
	return CUSTOMER_STATUS_LABELS[status] ?? { label: "Processing", tone: "neutral" as const };
}

export function visibleToCustomer(payment: Payment) {
	return payment.status !== "duplicate";
}
