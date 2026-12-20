export class GetAllPayments {
	constructor({ paymentRepository }) {
		this.paymentRepository = paymentRepository;
	}

	async execute({ status, gateway, userId, accountId, subscriptionId, startDate, endDate, reconciliation, page = 1, limit = 20 } = {}) {
		return this.paymentRepository.paginate({
			filter: { status, gateway, userId, accountId, subscriptionId, startDate, endDate, duplicateReconciliationStatus: reconciliation },
			page,
			limit,
		});
	}
}
