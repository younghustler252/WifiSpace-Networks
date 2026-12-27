import { NotFoundError, ValidationError, ConflictError } from "../../../../shared/errors/domain.errors.js";
import { SUBSCRIPTION_ERROR_CODES as CODES, SUBSCRIPTION_STATUSES } from "../../domain/subscription.enum.js";
import { ACCOUNT_STATUSES } from "../../../account/domain/account.enum.js";

const CHANGED = "This subscription changed while you were extending it. Reload and try again.";
const OTHER_CURRENT = "This account already has another active or pending subscription. Cancel it before reactivating this one.";

export class ExtendSubscription {
	constructor({ subscriptionRepository, accountRepository, networkService, auditService, accountSubscriptionLock }) {
		this.subscriptionRepository = subscriptionRepository;
		this.accountRepository = accountRepository;
		this.networkService = networkService;
		this.auditService = auditService;
		this.accountSubscriptionLock = accountSubscriptionLock;
	}

	async execute({ actorId, subscriptionId, days, reason = null, ip = null }) {
		if (!days || days === 0) throw new ValidationError("Extension days must be non-zero", CODES.INVALID_EXTENSION_DAYS);

		const found = await this.subscriptionRepository.findById(subscriptionId);
		if (!found) throw new NotFoundError("Subscription not found", CODES.SUBSCRIPTION_NOT_FOUND);

		const { updated, previous, reactivated } = await this.accountSubscriptionLock.run(found.accountId, (lock) =>
			this._apply(subscriptionId, days, reason, lock)
		);

		const provisioning = reactivated ? await this._reconnect(updated) : null;

		await this.auditService?.log({
			actorId, action: "SUBSCRIPTION_EXTENDED", entity: "Subscription", entityId: updated.id,
			oldValue: previous,
			newValue: { status: updated.status, expiresAt: updated.expiresAt, graceEndsAt: updated.graceEndsAt, days, reason },
			ip
		});

		return { subscription: updated, provisioning };
	}

	async _apply(subscriptionId, days, reason, lock) {
		const subscription = await this.subscriptionRepository.findById(subscriptionId);
		if (!subscription) throw new NotFoundError("Subscription not found", CODES.SUBSCRIPTION_NOT_FOUND);

		const previous = { status: subscription.status, expiresAt: subscription.expiresAt, graceEndsAt: subscription.graceEndsAt };
		const reactivated = subscription.extend(days, reason);

		if (reactivated) {
			const other = await this.subscriptionRepository.findCurrentByAccountId(subscription.accountId);
			if (other && other.id !== subscription.id) throw new ConflictError(OTHER_CURRENT, CODES.ACCOUNT_ALREADY_HAS_ACTIVE_SUBSCRIPTION);
			subscription.mikrotikStatus = "pending";
		}

		await lock.assertHeld();
		let updated;
		try {
			updated = await this.subscriptionRepository.updateIfUnchanged(subscription.id, previous, subscription);
		} catch (error) {
			// The one-active-per-account index.
			if (error.code === 11000) throw new ConflictError(OTHER_CURRENT, CODES.ACCOUNT_ALREADY_HAS_ACTIVE_SUBSCRIPTION);
			throw error;
		}
		if (!updated) throw new ConflictError(CHANGED, CODES.SUBSCRIPTION_CHANGED);

		return { updated, previous, reactivated: reactivated && updated.status === SUBSCRIPTION_STATUSES.ACTIVE };
	}

	async _reconnect(subscription) {
		const account = await this.accountRepository.findById(subscription.accountId);
		if (account?.status !== ACCOUNT_STATUSES.ACTIVE) return { status: "skipped" };

		const result = await this.networkService.activate(subscription, {});
		if (!result.success) await this.subscriptionRepository.update(subscription.id, { mikrotikStatus: "failed" });
		return result.provisioning ?? { status: result.success ? "pending" : "failed" };
	}
}
