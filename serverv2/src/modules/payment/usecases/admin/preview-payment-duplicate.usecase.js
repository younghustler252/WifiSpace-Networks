import { ForbiddenError, NotFoundError } from "../../../../shared/errors/domain.errors.js";
import { PERMISSION } from "../../../../shared/constants/permissions.js";
import { userHasPermission } from "../../../../shared/utils/permissions.js";
import { DUPLICATE_ELIGIBLE_STATUSES, PAYMENT_ERROR_CODES } from "../../domain/payment.enum.js";

export class PreviewPaymentDuplicate {
	constructor({ paymentRepository, duplicateAssessmentService }) {
		this.paymentRepository = paymentRepository;
		this.duplicateAssessmentService = duplicateAssessmentService;
	}

	async execute({ actor, paymentId, originalReference = null }) {
		if (!actor?.id || !userHasPermission(actor, PERMISSION.PAYMENT.MARK_DUPLICATE)) {
			throw new ForbiddenError("You do not have permission to mark payments as duplicates");
		}
		if (typeof paymentId !== "string" || !/^[a-f\d]{24}$/i.test(paymentId)) {
			throw new NotFoundError("Payment not found", PAYMENT_ERROR_CODES.PAYMENT_NOT_FOUND);
		}

		const candidate = await this.paymentRepository.findById(paymentId);
		if (!candidate) throw new NotFoundError("Payment not found", PAYMENT_ERROR_CODES.PAYMENT_NOT_FOUND);

		const reference = typeof originalReference === "string" ? originalReference.trim() : "";
		const original = reference ? await this.paymentRepository.findByGatewayReference(reference) : null;
		const usable = original && original.id !== candidate.id ? original : null;

		const assessment = await this.duplicateAssessmentService.assess(candidate, usable);
		const eligible = !candidate.isDuplicate() && !candidate.duplicateOfPaymentId && DUPLICATE_ELIGIBLE_STATUSES.includes(candidate.status)
			&& (!candidate.businessProcessed || candidate.status === "successful");

		return {
			eligible,
			status: candidate.status,
			businessProcessed: candidate.businessProcessed === true,
			requiresAcknowledgement: assessment.requiresAcknowledgement,
			reconciliationRequired: assessment.reconciliationRequired,
			snapshot: assessment.snapshot,
			dates: assessment.dates,
			warnings: assessment.warnings,
			original: usable ? { id: usable.id, gatewayReference: usable.gatewayReference, status: usable.status } : null
		};
	}
}
