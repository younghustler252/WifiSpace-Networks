import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../../../shared/errors/domain.errors.js";
import { PERMISSION } from "../../../../shared/constants/permissions.js";
import { userHasPermission } from "../../../../shared/utils/permissions.js";
import { DUPLICATE_ELIGIBLE_STATUSES, DUPLICATE_RECONCILIATION_STATUSES, PAYMENT_ERROR_CODES, PAYMENT_STATUSES } from "../../domain/payment.enum.js";

const MAX_REASON_LENGTH = 500;

export class MarkPaymentDuplicate {
	constructor({ paymentRepository, auditService, duplicateAssessmentService }) {
		this.paymentRepository = paymentRepository;
		this.duplicateAssessmentService = duplicateAssessmentService ?? null;
		this.auditService = auditService;
	}

	async execute({ actor, paymentId, originalReference, reason, confirmAccidentalDuplicate, acknowledgeBusinessEffects = false, ip = null, userAgent = null }) {
		if (!actor?.id || !userHasPermission(actor, PERMISSION.PAYMENT.MARK_DUPLICATE)) {
			throw new ForbiddenError("You do not have permission to mark payments as duplicates");
		}
		if (!this.auditService) throw new AppError("Audit service is unavailable", 500, PAYMENT_ERROR_CODES.DUPLICATE_AUDIT_FAILED);

		const cleanReference = typeof originalReference === "string" ? originalReference.trim() : "";
		const cleanReason = typeof reason === "string" ? reason.trim() : "";

		if (!cleanReference) throw new ValidationError("The original payment reference is required");
		if (!cleanReason) throw new ValidationError("A reason is required");
		if (cleanReason.length > MAX_REASON_LENGTH) throw new ValidationError(`The reason must be ${MAX_REASON_LENGTH} characters or fewer`);
		if (confirmAccidentalDuplicate !== true) {
			throw new ValidationError("You must confirm that this is an accidental duplicate record and not a genuine second charge");
		}

		if (typeof paymentId !== "string" || !/^[a-f\d]{24}$/i.test(paymentId)) {
			throw new NotFoundError("Payment not found", PAYMENT_ERROR_CODES.PAYMENT_NOT_FOUND);
		}

		const candidate = await this.paymentRepository.findById(paymentId);
		if (!candidate) throw new NotFoundError("Payment not found", PAYMENT_ERROR_CODES.PAYMENT_NOT_FOUND);

		if (candidate.isDuplicate() || candidate.duplicateOfPaymentId) {
			throw new ConflictError("This payment is already marked as a duplicate", PAYMENT_ERROR_CODES.DUPLICATE_ALREADY_CLASSIFIED);
		}

		if (candidate.businessProcessed && candidate.status !== PAYMENT_STATUSES.SUCCESSFUL) {
			throw new ConflictError(
				"This payment has already been business-processed. Marking it as a duplicate would leave its subscription or provisioning in place, so a separate reconciliation workflow is required.",
				PAYMENT_ERROR_CODES.DUPLICATE_ALREADY_PROCESSED
			);
		}

		if (!DUPLICATE_ELIGIBLE_STATUSES.includes(candidate.status)) {
			throw new ConflictError(
				`A payment with status "${candidate.status}" cannot be marked as a duplicate. Only ${DUPLICATE_ELIGIBLE_STATUSES.join(", ")} records are eligible.`,
				PAYMENT_ERROR_CODES.DUPLICATE_STATUS_NOT_ELIGIBLE
			);
		}

		if (candidate.gatewayReference && candidate.gatewayReference === cleanReference) {
			throw new ValidationError("A payment cannot be a duplicate of itself", PAYMENT_ERROR_CODES.DUPLICATE_SELF_REFERENCE);
		}

		const original = await this.paymentRepository.findByGatewayReference(cleanReference);
		if (!original) throw new NotFoundError("The original payment reference does not match any payment", PAYMENT_ERROR_CODES.DUPLICATE_ORIGINAL_NOT_FOUND);
		if (original.id === candidate.id) {
			throw new ValidationError("A payment cannot be a duplicate of itself", PAYMENT_ERROR_CODES.DUPLICATE_SELF_REFERENCE);
		}

		if (original.isDuplicate() || original.duplicateOfPaymentId) {
			throw new ConflictError("The original payment is itself a duplicate record. Use the canonical payment instead.", PAYMENT_ERROR_CODES.DUPLICATE_INVALID_ORIGINAL);
		}
		if (!original.isSuccessful()) {
			throw new ConflictError(
				`The original payment must be a successful payment, but its status is "${original.status}"`,
				PAYMENT_ERROR_CODES.DUPLICATE_INVALID_ORIGINAL
			);
		}
		if (await this.paymentRepository.hasDuplicatesOf(candidate.id)) {
			throw new ConflictError("Other payments are already linked to this record as their original, so it cannot be marked as a duplicate", PAYMENT_ERROR_CODES.DUPLICATE_CONFLICT);
		}

		const mismatched = this._mismatches(candidate, original);
		if (mismatched.length) {
			throw new ValidationError(
				"The two records do not match, so this cannot be confirmed as an accidental duplicate. Investigate before classifying it.",
				PAYMENT_ERROR_CODES.DUPLICATE_RELATIONSHIP_MISMATCH,
				{ mismatched }
			);
		}

		if (!this.duplicateAssessmentService) throw new AppError("Duplicate assessment service is unavailable", 500, PAYMENT_ERROR_CODES.DUPLICATE_CONFLICT);
		const assessment = await this.duplicateAssessmentService.assess(candidate, original);

		if (assessment.requiresAcknowledgement && acknowledgeBusinessEffects !== true) {
			throw new ValidationError(
				"This payment has already been business-processed. You must acknowledge that marking it as a duplicate does not correct any extra subscription period, provisioning action or wallet debit.",
				PAYMENT_ERROR_CODES.DUPLICATE_ACKNOWLEDGEMENT_REQUIRED
			);
		}

		const markedAt = new Date();
		const previousStatus = candidate.status;
		const reconciliationStatus = assessment.reconciliationRequired ? DUPLICATE_RECONCILIATION_STATUSES.REQUIRED : DUPLICATE_RECONCILIATION_STATUSES.NOT_REQUIRED;

		const marked = await this.paymentRepository.markAsDuplicate({
			id: candidate.id, originalId: original.id, expectedStatus: previousStatus, expectedBusinessProcessed: candidate.businessProcessed === true, reconciliationStatus, businessSnapshot: assessment.snapshot, reason: cleanReason, actorId: actor.id, markedAt
		});

		if (!marked) {
			const current = await this.paymentRepository.findById(candidate.id);
			if (current?.isDuplicate()) throw new ConflictError("This payment is already marked as a duplicate", PAYMENT_ERROR_CODES.DUPLICATE_ALREADY_CLASSIFIED);
			throw new ConflictError("This payment changed while the request was being processed. Review it and try again.", PAYMENT_ERROR_CODES.DUPLICATE_CONFLICT);
		}

		try {
			const latestOriginal = await this.paymentRepository.findById(original.id);
			const originalStillValid = latestOriginal && latestOriginal.isSuccessful() && !latestOriginal.duplicateOfPaymentId;
			const candidateStillLeaf = !(await this.paymentRepository.hasDuplicatesOf(candidate.id));

			if (!originalStillValid || !candidateStillLeaf) {
				throw new ConflictError("A conflicting duplicate relationship was created at the same time. Nothing was changed.", PAYMENT_ERROR_CODES.DUPLICATE_CONFLICT);
			}

			const logged = await this.auditService.log({
				actorId: actor.id,
				action: "payment.mark_duplicate",
				entity: "Payment",
				entityId: candidate.id,
				oldValue: { status: previousStatus },
				newValue: { status: PAYMENT_STATUSES.DUPLICATE, duplicateOfPaymentId: original.id, duplicateReconciliationStatus: reconciliationStatus },
				metadata: {
					duplicatePaymentId: candidate.id,
					duplicateReference: candidate.gatewayReference,
					originalPaymentId: original.id,
					originalReference: original.gatewayReference,
					previousStatus,
					newStatus: PAYMENT_STATUSES.DUPLICATE,
					reason: cleanReason,
					confirmedAccidentalDuplicate: true,
					acknowledgedBusinessEffects: assessment.requiresAcknowledgement ? true : false,
					reconciliationRequired: assessment.reconciliationRequired,
					reconciliationStatus,
					businessSnapshot: assessment.snapshot,
					dateComparison: assessment.dates,
					warnings: assessment.warnings.map((warning) => warning.code),
					classifiedAt: markedAt.toISOString()
				},
				ip,
				userAgent
			});

			if (!logged) throw new AppError("The audit record could not be written, so nothing was changed.", 500, PAYMENT_ERROR_CODES.DUPLICATE_AUDIT_FAILED);
		} catch (error) {
			await this.paymentRepository.revertDuplicateClassification({ id: candidate.id, actorId: actor.id, previousStatus })
				.catch((revertError) => console.error(`[MarkPaymentDuplicate] Failed to revert ${candidate.id}:`, revertError.message));
			throw error;
		}

		const payment = await this.paymentRepository.findById(candidate.id);
		return { payment, original };
	}

	_mismatches(candidate, original) {
		const checks = {
			userId: [candidate.userId, original.userId],
			accountId: [candidate.accountId, original.accountId],
			planId: [candidate.planId, original.planId],
			cycles: [candidate.cycles, original.cycles],
			currency: [candidate.currency, original.currency],
			gateway: [candidate.gateway, original.gateway],
			amount: [candidate.amount?.total, original.amount?.total]
		};

		return Object.entries(checks)
			.filter(([, [a, b]]) => String(a) !== String(b))
			.map(([field]) => field);
	}
}
