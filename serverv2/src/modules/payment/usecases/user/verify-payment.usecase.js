import { NotFoundError, ValidationError } from "../../../../shared/errors/domain.errors.js";
import { PAYMENT_ERROR_CODES } from "../../domain/payment.enum.js";

export class VerifyPayment {
	constructor({ paymentRepository, paymentGatewayRegistry, processSuccessfulPayment }) {
		this.paymentRepository = paymentRepository;
		this.paymentGatewayRegistry = paymentGatewayRegistry;
		this.processSuccessfulPayment = processSuccessfulPayment;
	}

	async execute({ userId, reference }) {
		const payment = await this.paymentRepository.findByGatewayReference(reference);
		if (!payment) throw new NotFoundError("Payment not found", PAYMENT_ERROR_CODES.PAYMENT_NOT_FOUND);
		if (payment.isDuplicate()) throw new NotFoundError("Payment not found", PAYMENT_ERROR_CODES.PAYMENT_NOT_FOUND);
		if (payment.userId !== userId) throw new ValidationError("You do not have access to this payment");

		if (payment.isSuccessful()) {
			if (payment.businessProcessed) return { status: payment.status, payment, alreadyProcessed: true };
			// The money is confirmed, but the plan has not been applied yet.
			return this._apply(payment, {});
		}

		const provider = this.paymentGatewayRegistry.get(payment.gateway);
		const result = await provider.verifyTransaction(reference);

		if (result.status === "successful") {
			return this._apply(payment, { channel: result.raw?.channel, authorization: result.raw?.authorization, customerEmail: result.raw?.customer?.email });
		}

		if (result.status === "failed") {
			payment.markFailed("Gateway verification returned failed status");
			const updated = await this.paymentRepository.update(payment.id, payment);
			return { status: "failed", payment: updated };
		}

		return { status: "pending", payment };
	}

	// Success is reported only once the payment has been applied.
	async _apply(payment, gatewayData) {
		const processed = await this.processSuccessfulPayment.execute({ payment, gatewayData });
		if (processed.inFlight) return { status: "pending", payment: processed.payment };
		return { status: "successful", payment: processed.payment, subscription: processed.subscription };
	}
}