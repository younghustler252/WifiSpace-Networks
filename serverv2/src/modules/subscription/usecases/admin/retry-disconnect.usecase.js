import crypto from "crypto";
import { NotFoundError, ValidationError, ConflictError } from "../../../../shared/errors/domain.errors.js";
import { SUBSCRIPTION_ERROR_CODES as CODES, SUBSCRIPTION_STATUSES, DISCONNECTION_STATUSES as STATUS } from "../../domain/subscription.enum.js";

const RETRYABLE = [STATUS.PENDING, STATUS.FAILED, STATUS.MANUAL_REVIEW, STATUS.RESTORE_FAILED];

export class RetryDisconnect {
	constructor({ subscriptionRepository, networkService, auditService }) {
		this.subscriptionRepository = subscriptionRepository;
		this.networkService = networkService;
		this.auditService = auditService;
	}

	async execute({ actorId, subscriptionId, ip = null }) {
		const subscription = await this.subscriptionRepository.findById(subscriptionId);
		if (!subscription) throw new NotFoundError("Subscription not found", CODES.SUBSCRIPTION_NOT_FOUND);

		const current = subscription.disconnection ?? null;
		// Records canceled before this status existed have none, and may be checked.
		if (current ? !RETRYABLE.includes(current.status) : subscription.status !== SUBSCRIPTION_STATUSES.CANCELED) {
			throw new ValidationError("There is no disconnection to retry", CODES.DISCONNECTION_NOT_RETRYABLE);
		}

		const requestId = crypto.randomUUID();
		const updated = await this.subscriptionRepository.restartDisconnection(subscription.id, current?.requestId ?? null, {
			status: STATUS.PENDING, reason: null, requestId,
			// Kept so a retry still knows which users it has to restore.
			routers: current?.routers ?? [], holdsWhileExpiresAt: current?.holdsWhileExpiresAt ?? null,
			originRequestId: current?.originRequestId ?? current?.requestId ?? requestId, requestedAt: new Date(), completedAt: null
		});
		if (!updated) throw new ConflictError("This disconnection was just updated. Reload and try again.", CODES.SUBSCRIPTION_CHANGED);

		await this.auditService?.log({
			actorId, action: "SUBSCRIPTION_DISCONNECT_RETRY_REQUESTED", entity: "Subscription", entityId: subscription.id,
			oldValue: { disconnection: current?.status ?? null, requestId: current?.requestId ?? null },
			newValue: { requestId, originRequestId: updated.disconnection.originRequestId }, ip
		});

		const queued = await this.networkService.cancelDisconnect(updated, { requestId });
		if (queued.success) return updated;

		return (await this.subscriptionRepository.recordDisconnection(updated.id, requestId, {
			status: STATUS.FAILED, reason: `Could not queue the disconnection: ${queued.error}`, completedAt: new Date()
		})) ?? updated;
	}
}
