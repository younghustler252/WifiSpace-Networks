import crypto from "crypto";
import { NotFoundError, ValidationError, ConflictError } from "../../../../shared/errors/domain.errors.js";
import { SUBSCRIPTION_ERROR_CODES as CODES, SUBSCRIPTION_STATUSES, DISCONNECTION_STATUSES } from "../../domain/subscription.enum.js";

export class CancelSubscription {
	constructor({ subscriptionRepository, networkService, auditService }) {
		this.subscriptionRepository = subscriptionRepository;
		this.networkService = networkService;
		this.auditService = auditService;
	}

	async execute({ actorId, subscriptionId, reason, confirmMistake = false, ip = null }) {
		const cleanReason = String(reason ?? "").trim();
		if (!cleanReason) throw new ValidationError("A cancellation reason is required", CODES.CANCELLATION_REASON_REQUIRED);

		const subscription = await this.subscriptionRepository.findById(subscriptionId);
		if (!subscription) throw new NotFoundError("Subscription not found", CODES.SUBSCRIPTION_NOT_FOUND);

		if (subscription.status === SUBSCRIPTION_STATUSES.CANCELED) {
			throw new ValidationError("Subscription is already canceled", CODES.SUBSCRIPTION_ALREADY_CANCELED);
		}
		if (subscription.status === SUBSCRIPTION_STATUSES.EXPIRED && !confirmMistake) {
			throw new ValidationError("Confirm that this expired subscription was created by mistake", CODES.MISTAKE_CONFIRMATION_REQUIRED);
		}

		const previous = {
			status: subscription.status, expiresAt: subscription.expiresAt ?? null,
			graceEndsAt: subscription.graceEndsAt ?? null, autoRenewEnabled: subscription.autoRenewEnabled
		};

		const skipReason = await this._reasonToLeaveRouterAlone(subscription);
		const now = new Date();
		const disconnection = {
			status: skipReason ? DISCONNECTION_STATUSES.NOT_REQUIRED : DISCONNECTION_STATUSES.PENDING,
			reason: skipReason, requestId: crypto.randomUUID(), routers: [],
			requestedAt: now, completedAt: skipReason ? now : null
		};

		subscription.cancel(cleanReason, { actorId, previousStatus: previous.status });
		subscription.nextRenewalDate = null;

		const updated = await this.subscriptionRepository.cancelIfUnchanged(subscription, previous, disconnection);
		if (!updated) {
			throw new ConflictError("This subscription changed while you were canceling it. Reload and try again.", CODES.SUBSCRIPTION_CHANGED);
		}

		await this.auditService?.log({
			actorId, action: "SUBSCRIPTION_CANCELED", entity: "Subscription", entityId: subscription.id,
			oldValue: previous,
			newValue: { status: updated.status, reason: cleanReason, confirmMistake: Boolean(confirmMistake), disconnection: disconnection.status, disconnectionReason: skipReason },
			ip
		});

		if (skipReason) return updated;

		const queued = await this.networkService.cancelDisconnect(updated, { requestId: disconnection.requestId });
		if (queued.success) return updated;

		return (await this.subscriptionRepository.recordDisconnection(updated.id, disconnection.requestId, {
			status: DISCONNECTION_STATUSES.FAILED, reason: `Could not queue the disconnection: ${queued.error}`, completedAt: new Date()
		})) ?? updated;
	}

	async _reasonToLeaveRouterAlone(subscription) {
		if (subscription.status === SUBSCRIPTION_STATUSES.EXPIRED) return "The subscription had already expired";
		if (subscription.status === SUBSCRIPTION_STATUSES.PENDING) return "The subscription was never activated";

		const all = await this.subscriptionRepository.findByAccountId(subscription.accountId);
		return all.some((other) => other.id !== subscription.id && other.grantsAccess())
			? "Another subscription on this account is active"
			: null;
	}
}
