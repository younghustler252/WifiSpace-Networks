import { AccountProvisioningLock } from "../../provisioning/services/account-lock.service.js";
import { ConflictError } from "../../../shared/errors/domain.errors.js";

const LOCK_ERRORS = ["LOCK_BUSY", "LOCK_LOST", "LOCK_UNAVAILABLE"];

// One lock per account for changes to subscription validity (extensions and
// payments). Separate from the provisioning lock, so router work never blocks it.
export class AccountSubscriptionLock extends AccountProvisioningLock {
	keyFor(accountId) {
		return `lock:subscription:account:${accountId}`;
	}

	// Returns what work returns. If the lock is lost after work finished, its
	// writes are already conditional, so the result still stands.
	async run(accountId, work) {
		let done = null;
		try {
			await this.withLock(accountId, async (lock) => { done = { value: await work(lock) }; }, { waitMs: 15000 });
		} catch (error) {
			if (!done) {
				if (LOCK_ERRORS.includes(error.code)) {
					throw new ConflictError("This account's subscription is being updated. Try again shortly.", "SUBSCRIPTION_CHANGED");
				}
				throw error;
			}
		}
		return done.value;
	}
}
