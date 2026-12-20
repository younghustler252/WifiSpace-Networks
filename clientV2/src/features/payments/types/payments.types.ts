import { NetworkRouter } from "@/features/routers/types/routers.types";

export type PaymentStatus = "initiated" | "pending" | "successful" | "failed" | "expired" | "refunded" | "duplicate" | (string & {});

export interface InitPaymentBody {
	accountId: string;
	planId: string;
	cycles?: number;
	callbackUrl: string;
}

export interface InitPaymentResult {
	authorizationUrl: string;
}

export interface VerifyPaymentResult {
	status: PaymentStatus;
}

export interface Payment {
	id: string;
	amount: { total: number; base: number; discount: number };
	status: PaymentStatus;
	gateway: string;
	gatewayReference: string;
	processedAt: string | null;
	createdAt?: string;
}

export interface AdminPayment extends Omit<Payment, "amount"> {
	amount: Payment["amount"] | number;
	userId?: string;
	accountId?: string;
	subscriptionId?: string | null;
	planId?: string;
	actionType?: string;
	cycles?: number;
	currency?: string;
	paymentChannel?: string | null;
	businessProcessed?: boolean;
	failedAt?: string | null;
	failureReason?: string | null;
	duplicateOfPaymentId?: string | null;
	duplicateReason?: string | null;
	duplicatePreviousStatus?: string | null;
	duplicateMarkedBy?: string | null;
	duplicateMarkedAt?: string | null;
	paymentDate?: string | null;
	metadata?: Record<string, unknown> | null;
	user?: PaymentPerson | null;
	account?: {
		id?: string;
		wsnId?: string;
		serviceType?: string;
	} | null;
	plan?: {
		id?: string;
		name?: string;
	} | null;
}

export interface AdminPaymentListParams {
	status?: string;
	search?: string;
	page?: number;
	limit?: number;
	userId?: string;
	accountId?: string;
	subscriptionId?: string;
}

export interface SavedCard {
	id: string;
	last4: string;
	brand: string;
	bank: string | null;
	cardType: string | null;
	expMonth: string;
	expYear: string;
	isDefault: boolean;
	expired: boolean;
	lastUsedAt: string | null;
	createdAt: string;
}

export interface PaySavedCardBody {
	accountId: string;
	planId: string;
	cycles?: number;
	cardId?: string;
}

export interface PaySavedCardResult {
	payment: { id: string; status: string; gatewayReference: string };
	card: { id: string; last4: string; brand: string };
	provisioning: unknown;
}

export interface RecordPaymentBody {
	accountId: string;
	planId: string;
	cycles?: number;
	paymentChannel?: string;
	note?: string;
	startDate?: string;
}

export type SettablePaymentStatus = "successful" | "failed" | "expired";

export interface UpdatePaymentStatusBody {
	status: SettablePaymentStatus;
	reason?: string;
}

export interface MarkDuplicateBody {
	originalReference: string;
	reason: string;
	confirmAccidentalDuplicate: true;
}

export interface MarkDuplicateResult {
	payment: AdminPayment;
	original: { id: string; gatewayReference: string; status: string };
}

export interface PaymentPerson {
	firstName?: string;
	lastName?: string;
	email?: string;
	phone?: string | null;
}

export interface AdminPaymentDetail {
	payment: AdminPayment;
	router: NetworkRouter | null;
}
