import { StatusBadge } from "@/components/shared/status-badge";
import type { AdminPayment } from "../types/payments.types";

export function ReconciliationBadge({ payment }: { payment: AdminPayment }) {
	if (payment.status !== "duplicate" || payment.duplicateReconciliationStatus !== "required") return null;

	return <StatusBadge status="reconciliation-required" label="Reconciliation required" tone="warning" className="ml-1.5" />;
}
