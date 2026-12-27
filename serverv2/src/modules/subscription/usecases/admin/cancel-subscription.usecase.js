import crypto from "crypto";
import { unresolvedRouters } from "../../repositories/subscription.repository.mongo.js";
import { ACCOUNT_STATUSES } from "../../../account/domain/account.enum.js";
import { NotFoundError, ValidationError, ConflictError } from "../../../../shared/errors/domain.errors.js";
import { SUBSCRIPTION_ERROR_CODES as CODES, SUBSCRIPTION_STATUSES, DISCONNECTION_STATUSES } from "../../domain/subscription.enum.js";

export class CancelSubscription {
	constructor({ subscriptionRepository, accountRepository, networkService, auditService, accountProvisioningLock }) {
		this.accountRepository = accountRepository;
		this.accountProvisioningLock = accountProvisioningLock;
		this.lockWaitMs = 10000;
		this.subscriptionRepository = subscriptionRepository;
		this.networkService = networkService;
		this.auditService = auditService;
	}

	async execute({ actorId, subscriptionId, reason, confirmMistake = false, ip = null }) {
		const cleanReason = String(reason ?? "").trim();
		if (!cleanReason) throw new ValidationError("A cancellation reason is required", CODES.CANCELLATION_REASON_REQUIRED);

		const found = await this.subscriptionRepository.findById(subscriptionId);
		if (!found) throw new NotFoundError("Subscription not found", CODES.SUBSCRIPTION_NOT_FOUND);

		// The status changes under the same lock as router changes, so it cannot
		// land in the middle of an activation or a restoration.
		let result;
		try {
			await this.accountProvisioningLock.withLock(found.accountId, async (lock) => {
				result = await this._transition({ actorId, subscriptionId, cleanReason, confirmMistake, ip, lock });
			}, { waitMs: this.lockWaitMs });
		} catch (error) {
			// If the record was already written, carry on and queue the disconnection.
			if (!result) {
				if (["LOCK_BUSY", "LOCK_LOST", "LOCK_UNAVAILABLE"].includes(error.code)) {
					throw new ConflictError("The subscription was not canceled: network access for this account is being updated. Try again shortly.", CODES.SUBSCRIPTION_CHANGED);
				}
				throw error;
			}
		}

		return this._queueDisconnection(result);
	}

	async _transition({ actorId, subscriptionId, cleanReason, confirmMistake, ip, lock }) {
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

		// An earlier disconnection that never finished still has to be completed.
		const earlier = subscription.disconnection;
		const unfinished = ["pending", "failed", "manual_review", "restore_failed"].includes(earlier?.status);
		const skipReason = unfinished ? null : await this._reasonToLeaveRouterAlone(subscription);
		const now = new Date();
		const disconnection = {
			status: skipReason ? DISCONNECTION_STATUSES.NOT_REQUIRED : DISCONNECTION_STATUSES.PENDING,
			reason: skipReason, requestId: crypto.randomUUID(), originRequestId: null, routers: unfinished ? unresolvedRouters(earlier.routers) : [],
			requestedAt: now, completedAt: skipReason ? now : null
		};

		disconnection.originRequestId = disconnection.requestId;
		subscription.cancel(cleanReason, { actorId, previousStatus: previous.status });
		subscription.nextRenewalDate = null;

		await lock.assertHeld();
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

		return { updated, disconnection };
	}

	async _queueDisconnection({ updated, disconnection }) {
		if (disconnection.status !== DISCONNECTION_STATUSES.PENDING) return updated;

		const queued = await this.networkService.cancelDisconnect(updated, { requestId: disconnection.requestId });
		if (queued.success) return updated;

		return (await this.subscriptionRepository.recordDisconnection(updated.id, disconnection.requestId, {
			status: DISCONNECTION_STATUSES.FAILED, reason: `Could not queue the disconnection: ${queued.error}`, completedAt: new Date()
		})) ?? updated;
	}

	async _reasonToLeaveRouterAlone(subscription) {
		if (subscription.status === SUBSCRIPTION_STATUSES.EXPIRED) return "The subscription had already expired";
		if (subscription.status === SUBSCRIPTION_STATUSES.PENDING) return "The subscription was never activated";

		// Access is kept only for an active account with another live subscription.
		const account = await this.accountRepository.findById(subscription.accountId);
		if (account?.status !== ACCOUNT_STATUSES.ACTIVE) return null;

		const all = await this.subscriptionRepository.findByAccountId(subscription.accountId);
		return all.some((other) => other.id !== subscription.id && other.grantsAccess())
			? "Another subscription on this account is active"
			: null;
	}
}
