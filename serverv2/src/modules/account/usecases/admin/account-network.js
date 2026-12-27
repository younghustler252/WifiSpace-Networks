import crypto from "crypto";
import { NotFoundError, ConflictError, ValidationError } from "../../../../shared/errors/domain.errors.js";
import { ACCOUNT_ERROR_CODES, ACCOUNT_STATUSES } from "../../domain/account.enum.js";

const LOCK_ERRORS = ["LOCK_BUSY", "LOCK_LOST", "LOCK_UNAVAILABLE"];

// Changes an account's status under the same lock as router changes, so it
// cannot land in the middle of an enable or a disconnection.
export async function changeStatusUnderLock({ accountProvisioningLock, accountRepository, accountId, change, guard, whileLocked }) {
	let result;
	try {
		await accountProvisioningLock.withLock(accountId, async (lock) => {
			const account = await accountRepository.findById(accountId);
			if (!account) throw new NotFoundError("Account not found", ACCOUNT_ERROR_CODES.ACCOUNT_NOT_FOUND);

			const previousStatus = account.status;
			// May refuse the action before anything changes.
			if (guard) await guard(account);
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
	// requestId names the whole disconnection and survives retries of it;
	// attemptId changes each run so an older run cannot overwrite a newer one.
	const previous = account.routerAccess?.operation === operation ? account.routerAccess : null;
	const identity = {
		operation, requestId: previous?.requestId ?? crypto.randomUUID(),
		attemptId: crypto.randomUUID(), attempt: (previous?.attempt ?? 0) + 1
	};
	const record = ({ status, reason, routers }, options) =>
		accountRepository.recordRouterAccess(account.id, { ...identity, status, reason, routers, checkedAt: new Date() }, options);

	// Saved first, so an interrupted check does not look like a success. Earlier
	// per-router results are kept until this run replaces them.
	await record({ status: "pending", reason: null, routers: account.routerAccess?.routers ?? [] });
	let result;
	try {
		result = await routerAccessService.disable(account, lock);
	} catch (error) {
		result = { ...UNCHECKED, reason: error.message || UNCHECKED.reason, routers: account.routerAccess?.routers ?? [] };
	}
	await record(result, { ifAttemptId: identity.attemptId });
	return { ...result, ...identity };
};

// Subscriptions on this account that grant access right now.
export const liveSubscriptionIds = async (subscriptionRepository, accountId) =>
	(await subscriptionRepository.findByAccountId(accountId)).filter((s) => s.grantsAccess()).map((s) => s.id);

// Closing an account must not silently end a subscription that is being used.
export const refuseIfSubscriptionLive = (subscriptionRepository, confirmed) => async (account) => {
	if (confirmed || account.status === ACCOUNT_STATUSES.TERMINATED) return;
	if ((await liveSubscriptionIds(subscriptionRepository, account.id)).length) {
		throw new ConflictError("This account has an active subscription. Cancel it first, or confirm that closing the account should end it.", "ACCOUNT_HAS_ACTIVE_SUBSCRIPTION");
	}
};
