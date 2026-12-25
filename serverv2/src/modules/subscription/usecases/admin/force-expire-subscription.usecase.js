// usecases/admin/force-expire-subscription.usecase.js
import { NotFoundError, ValidationError, ConflictError } from "../../../../shared/errors/domain.errors.js";
import { SUBSCRIPTION_ERROR_CODES, SUBSCRIPTION_STATUSES } from "../../domain/subscription.enum.js";

export class ForceExpireSubscription {
	constructor({ subscriptionRepository, networkService, auditService }) {
		this.subscriptionRepository = subscriptionRepository;
		this.networkService = networkService;
		this.auditService = auditService;
	}

	async execute({ actorId, subscriptionId, reason = null, ip = null }) {
		const subscription = await this.subscriptionRepository.findById(subscriptionId);
		if (!subscription) throw new NotFoundError("Subscription not found", SUBSCRIPTION_ERROR_CODES.SUBSCRIPTION_NOT_FOUND);

		if (subscription.status === SUBSCRIPTION_STATUSES.EXPIRED) {
			throw new ValidationError("Subscription is already expired");
		}

		subscription.expire();
		const updated = await this.subscriptionRepository.update(subscription.id, subscription);

		const network = await this.networkService.suspend(subscription, { dueToExpiry: true });

		if (this.auditService) {
			await this.auditService.log({
				actorId, action: "SUBSCRIPTION_FORCE_EXPIRED", entity: "Subscription", entityId: subscription.id, newValue: { reason }, ip
			});
		}

		if (!network.success) {
			throw new ConflictError("Subscription expired, but its disconnection could not be queued. Retry the disconnection.", "DISCONNECTION_NOT_QUEUED");
		}
		return updated;
	}
}