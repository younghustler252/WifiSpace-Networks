import { NotFoundError, ConflictError } from "../../../../shared/errors/domain.errors.js";
import { ACCOUNT_ERROR_CODES } from "../../domain/account.enum.js";

const LOCK_ERRORS = ["LOCK_BUSY", "LOCK_LOST", "LOCK_UNAVAILABLE"];

// Changes an account's status under the same lock as router changes, so it
// cannot land in the middle of an enable or a disconnection.
export async function changeStatusUnderLock({ accountProvisioningLock, accountRepository, accountId, change }) {
	let result;
	try {
		await accountProvisioningLock.withLock(accountId, async ({ assertHeld }) => {
			const account = await accountRepository.findById(accountId);
			if (!account) throw new NotFoundError("Account not found", ACCOUNT_ERROR_CODES.ACCOUNT_NOT_FOUND);

			const previousStatus = account.status;
			change(account);
			await assertHeld();
			const updated = await accountRepository.update(account.id, { status: account.status });
			result = { account, previousStatus, updated };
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
