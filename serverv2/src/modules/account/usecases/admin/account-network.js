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
export const UNCHECKED = { confirmed: false, status: "failed", reason: "The routers could not be checked", routers: [] };

// The router step for suspend, pause, terminate and delete, run under the
// account lock. The account is suspended or closed, so no subscription entitles
// it. The result is saved on the account; running the action again retries.
export const enforceRouterAccess = ({ routerAccessService, accountRepository }, operation) => async (account, lock) => {
	const record = ({ status, reason, routers }) =>
		accountRepository.recordRouterAccess(account.id, { status, reason, routers, operation, checkedAt: new Date() });

	// Saved first, so an interrupted check does not look like a success.
	await record({ status: "pending", reason: null, routers: [] });
	let result;
	try {
		result = await routerAccessService.disable(account, lock);
	} catch (error) {
		result = { ...UNCHECKED, reason: error.message || UNCHECKED.reason };
	}
	await record(result);
	return result;
};
