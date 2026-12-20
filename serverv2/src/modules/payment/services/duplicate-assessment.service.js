import { DUPLICATE_DATE_WARNING_HOURS, DUPLICATE_LINK_CONFIDENCE, PAYMENT_CHANNELS } from "../domain/payment.enum.js";

const HOUR_MS = 3600000;
const idOf = (value) => (value == null ? null : String(value?._id ?? value?.id ?? value));
const iso = (value) => (value ? new Date(value).toISOString() : null);

export class DuplicateAssessmentService {
	constructor({ subscriptionRepository } = {}) {
		this.subscriptionRepository = subscriptionRepository ?? null;
	}

	async classifyLink(candidate) {
		if (!candidate.businessProcessed) {
			return { linkConfidence: DUPLICATE_LINK_CONFIDENCE.NOT_APPLICABLE, subscription: null };
		}

		const subscriptionId = idOf(candidate.subscriptionId);
		if (!subscriptionId || !this.subscriptionRepository) {
			return { linkConfidence: DUPLICATE_LINK_CONFIDENCE.UNVERIFIED, subscription: null };
		}

		let subscription = null;
		try {
			subscription = await this.subscriptionRepository.findById(subscriptionId);
		} catch {
			subscription = null;
		}

		if (!subscription || idOf(subscription.accountId) !== idOf(candidate.accountId)) {
			return { linkConfidence: DUPLICATE_LINK_CONFIDENCE.UNVERIFIED, subscription: subscription ?? null };
		}

		const latest = idOf(subscription.lastPaymentId) === idOf(candidate.id);
		return { linkConfidence: latest ? DUPLICATE_LINK_CONFIDENCE.CONFIRMED : DUPLICATE_LINK_CONFIDENCE.SUPERSEDED, subscription };
	}

	compareDates(candidate, original) {
		if (!original) return null;
		const gap = (a, b) => (a && b ? Math.abs(new Date(a).getTime() - new Date(b).getTime()) : null);
		const paymentGapMs = gap(candidate.paymentDate, original.paymentDate);
		const recordedGapMs = gap(candidate.createdAt, original.createdAt);
		const widest = Math.max(paymentGapMs ?? 0, recordedGapMs ?? 0);
		return {
			candidatePaymentDate: iso(candidate.paymentDate),
			originalPaymentDate: iso(original.paymentDate),
			candidateRecordedAt: iso(candidate.createdAt),
			originalRecordedAt: iso(original.createdAt),
			paymentDateGapHours: paymentGapMs == null ? null : Math.round((paymentGapMs / HOUR_MS) * 10) / 10,
			recordedGapHours: recordedGapMs == null ? null : Math.round((recordedGapMs / HOUR_MS) * 10) / 10,
			exceedsWarningThreshold: widest > DUPLICATE_DATE_WARNING_HOURS * HOUR_MS,
			warningThresholdHours: DUPLICATE_DATE_WARNING_HOURS,
			candidateRecordedBeforeOriginal: Boolean(candidate.createdAt && original.createdAt && new Date(candidate.createdAt) < new Date(original.createdAt))
		};
	}

	async assess(candidate, original = null) {
		const { linkConfidence, subscription } = await this.classifyLink(candidate);
		const processed = candidate.businessProcessed === true;
		const walletPaid = candidate.paymentChannel === PAYMENT_CHANNELS.WALLET || candidate.gateway === PAYMENT_CHANNELS.WALLET;
		const dates = this.compareDates(candidate, original);

		const snapshot = {
			capturedAt: new Date().toISOString(),
			businessProcessed: processed,
			paymentChannel: candidate.paymentChannel ?? null,
			gateway: candidate.gateway ?? null,
			actionType: candidate.actionType ?? null,
			walletPaid,
			subscriptionId: idOf(candidate.subscriptionId),
			linkConfidence,
			manualReviewRequired: processed && linkConfidence !== DUPLICATE_LINK_CONFIDENCE.CONFIRMED,
			subscriptionStatus: subscription?.status ?? null,
			subscriptionExpiresAt: iso(subscription?.expiresAt),
			subscriptionLastPaymentId: idOf(subscription?.lastPaymentId)
		};

		const warnings = [];
		if (processed) {
			warnings.push({ code: "ALREADY_PROCESSED", message: "This payment has already been business-processed. It may have caused an additional subscription period or provisioning action. Marking it as a duplicate does not correct the subscription." });
			if (walletPaid) warnings.push({ code: "WALLET_DEBITED", message: "This payment was paid from a wallet, so the customer's wallet may have been debited. Marking it as a duplicate does not credit the wallet." });
			if (linkConfidence === DUPLICATE_LINK_CONFIDENCE.SUPERSEDED) warnings.push({ code: "LINK_SUPERSEDED", message: "The subscription has changed since this payment was applied, so its effect cannot be isolated. Manual review is required." });
			if (linkConfidence === DUPLICATE_LINK_CONFIDENCE.UNVERIFIED) warnings.push({ code: "LINK_UNVERIFIED", message: "This payment cannot be confidently linked to the subscription it affected. Manual review is required." });
		}
		if (dates?.exceedsWarningThreshold) warnings.push({ code: "DATE_GAP", message: `The two payments are more than ${DUPLICATE_DATE_WARNING_HOURS} hours apart. Check both dates before confirming.` });
		if (dates?.candidateRecordedBeforeOriginal) warnings.push({ code: "RECORDED_BEFORE_ORIGINAL", message: "This record was created before the payment you chose as the original. Make sure the later record is the accidental one." });

		return { snapshot, dates, warnings, requiresAcknowledgement: processed, reconciliationRequired: processed };
	}
}
