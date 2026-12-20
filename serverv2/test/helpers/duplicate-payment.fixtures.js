import { Payment } from "../../src/modules/payment/domain/payment.entity.js";
import { PAYMENT_STATUSES } from "../../src/modules/payment/domain/payment.enum.js";
import { DuplicateAssessmentService } from "../../src/modules/payment/services/duplicate-assessment.service.js";

export const ids = {
	user: "64a000000000000000000001",
	otherUser: "64a000000000000000000002",
	account: "64a000000000000000000011",
	otherAccount: "64a000000000000000000012",
	plan: "64a000000000000000000021",
	original: "64a000000000000000000101",
	candidate: "64a000000000000000000102",
	other: "64a000000000000000000103",
	superadmin: "64a0000000000000000000a1",
	staff: "64a0000000000000000000a2"
};

export const makePayment = (overrides = {}) => new Payment({
	id: ids.candidate,
	userId: ids.user,
	accountId: ids.account,
	planId: ids.plan,
	actionType: "renewal",
	amount: { total: 15000, base: 15000, discount: 0 },
	cycles: 1,
	currency: "NGN",
	paymentChannel: "card",
	gateway: "paystack",
	gatewayReference: "REF-DUP",
	status: PAYMENT_STATUSES.PENDING,
	businessProcessed: false,
	metadata: {},
	...overrides
});

export const makeOriginal = (overrides = {}) => makePayment({
	id: ids.original,
	gatewayReference: "REF-ORIG",
	status: PAYMENT_STATUSES.SUCCESSFUL,
	businessProcessed: true,
	...overrides
});

export class FakePaymentRepository {
	constructor(payments = []) {
		this.store = new Map(payments.map((p) => [p.id, p]));
		this.calls = [];
		this.beforeMark = null;
		this.afterMark = null;
	}

	_clone(payment) {
		return payment ? new Payment({ ...payment, amount: { ...payment.amount }, metadata: { ...payment.metadata } }) : null;
	}

	async findById(id) {
		this.calls.push("findById");
		await Promise.resolve();
		return this._clone(this.store.get(id));
	}

	async findByGatewayReference(reference) {
		this.calls.push("findByGatewayReference");
		await Promise.resolve();
		return this._clone([...this.store.values()].find((p) => p.gatewayReference === reference));
	}

	async hasDuplicatesOf(id) {
		this.calls.push("hasDuplicatesOf");
		await Promise.resolve();
		return [...this.store.values()].some((p) => p.duplicateOfPaymentId === id);
	}

	async markAsDuplicate({ id, originalId, expectedStatus, expectedBusinessProcessed = false, reconciliationStatus = "not_required", businessSnapshot = null, reason, actorId, markedAt }) {
		this.calls.push("markAsDuplicate");
		if (this.beforeMark) await this.beforeMark();
		const current = this.store.get(id);
		if (!current || current.status !== expectedStatus || Boolean(current.businessProcessed) !== (expectedBusinessProcessed === true) || current.duplicateOfPaymentId) return null;
		Object.assign(current, {
			status: PAYMENT_STATUSES.DUPLICATE, duplicateOfPaymentId: originalId, duplicateReason: reason,
			duplicatePreviousStatus: expectedStatus, duplicateMarkedBy: actorId, duplicateMarkedAt: markedAt,
			duplicateReconciliationStatus: reconciliationStatus, duplicateBusinessSnapshot: businessSnapshot
		});
		if (this.afterMark) await this.afterMark();
		return this._clone(current);
	}

	async revertDuplicateClassification({ id, actorId, previousStatus }) {
		this.calls.push("revertDuplicateClassification");
		const current = this.store.get(id);
		if (!current || current.status !== PAYMENT_STATUSES.DUPLICATE || current.duplicateMarkedBy !== actorId) return null;
		Object.assign(current, {
			status: previousStatus, duplicateOfPaymentId: null, duplicateReason: null,
			duplicatePreviousStatus: null, duplicateMarkedBy: null, duplicateMarkedAt: null,
			duplicateReconciliationStatus: null, duplicateBusinessSnapshot: null
		});
		return this._clone(current);
	}
}

export class FakeAuditService {
	constructor({ fail = false } = {}) {
		this.entries = [];
		this.fail = fail;
	}

	async log(entry) {
		if (this.fail) return null;
		this.entries.push(entry);
		return { id: `audit-${this.entries.length}`, ...entry };
	}
}

export const superadmin = { id: ids.superadmin, role: "superadmin", permissions: ["*", "payments:mark-duplicate"] };
export const staff = { id: ids.staff, role: "staff", permissions: ["payment:view"] };

export class FakeSubscriptionRepository {
	constructor(subscriptions = []) {
		this.store = new Map(subscriptions.map((s) => [s.id, s]));
	}

	async findById(id) {
		return this.store.get(String(id)) ?? null;
	}
}

export const ids2 = { subscription: "64a000000000000000000301" };

export const makeSubscription = (overrides = {}) => ({
	id: ids2.subscription,
	accountId: ids.account,
	status: "active",
	expiresAt: new Date("2027-02-01T00:00:00Z"),
	lastPaymentId: ids.candidate,
	...overrides
});

export const makeAssessment = (subscriptions = []) => new DuplicateAssessmentService({ subscriptionRepository: new FakeSubscriptionRepository(subscriptions) });
