import { NotFoundError, ConflictError, ValidationError } from "../../../../shared/errors/domain.errors.js";
import { ACCOUNT_ERROR_CODES, ACCOUNT_STATUSES } from "../../domain/account.enum.js";

const LOCK_ERRORS = ["LOCK_BUSY", "LOCK_LOST", "LOCK_UNAVAILABLE"];

// Changes an account's status under the same lock as router changes, so it
// cannot land in the middle of an enable or a disconnection.
export async function changeStatusUnderLock({ accountProvisioningLock, accountRepository, accountId, change, whileLocked }) {
	let result;
	try {
		await accountProvisioningLock.withLock(accountId, async (lock) => {
			const account = await accountRepository.findById(accountId);
			if (!account) throw new NotFoundError("Account not found", ACCOUNT_ERROR_CODES.ACCOUNT_NOT_FOUND);

			const previousStatus = account.status;
			change(account);
			// Termination is final: no later suspend, pause or resume can undo it.
			if (previousStatus === ACCOUNT_STATUSES.TERMINATED && account.status !== previousStatus) {
				throw new ValidationError("This account has been terminated");
			}
			await lock.assertHeld();
			const updated = await accountRepository.update(account.id, { status: account.status });
			result = { account, previousStatus, updated };
			if (whileLocked) result.network = await whileLocked(account, lock);
		}, { waitMs: 10000 });
	} catch (error) {
		// Once the status is saved, carry on with the network step.
		if (!result) {
			if (LOCK_ERRORS.includes(error.code)) {
				throw new ConflictError("Network access for this account is being updated. Try again shortly.");
			}
			throw error;
		}
	}
	return result;
}

// Reported when the router step itself did not finish.
export const UNCHECKED = { confirmed: false, reason: "The routers could not be checked", routers: [] };

// Queues removal of router access for a suspended or paused account.
export async function disconnectAccount({ subscriptionRepository, networkService }, accountId) {
	const all = await subscriptionRepository.findByAccountId(accountId);
	// Any activated record can carry the job; prefer the one giving access now.
	const carrier = all.find((s) => s.grantsAccess())
		?? all.filter((s) => s.status !== "pending").sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
	if (!carrier) return { success: true, queued: false };

	const result = await networkService.suspend(carrier, { accountStatusChange: true });
	if (!result.success) console.error(`[disconnectAccount] ${accountId}: ${result.error}`);
	return result;
}
