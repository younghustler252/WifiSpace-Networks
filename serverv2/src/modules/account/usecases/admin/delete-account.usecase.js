import { ConflictError } from "../../../../shared/errors/domain.errors.js";
import { changeStatusUnderLock, enforceRouterAccess, refuseIfSubscriptionLive, liveSubscriptionIds, UNCHECKED } from "./account-network.js";

export class DeleteAccount {
	constructor({ accountRepository, subscriptionRepository, routerAccessService, auditService, accountProvisioningLock }) {
		this.accountRepository = accountRepository;
		this.subscriptionRepository = subscriptionRepository;
		this.routerAccessService = routerAccessService;
		this.auditService = auditService;
		this.accountProvisioningLock = accountProvisioningLock;
	}

	// manualRouterCheck: the superadmin has checked the router by hand.
	async execute({ actorId, accountId, manualRouterCheck = false, confirmEndActiveSubscription = false, ip = null }) {
		const { account, previousStatus, network = UNCHECKED } = await changeStatusUnderLock({
			accountProvisioningLock: this.accountProvisioningLock, accountRepository: this.accountRepository,
			accountId, change: (current) => current.terminate(),
			guard: refuseIfSubscriptionLive(this.subscriptionRepository, confirmEndActiveSubscription),
			// Disabled first: once soft-deleted the worker can no longer load it.
			whileLocked: async (current, lock) => {
				const result = await enforceRouterAccess(this, "delete")(current, lock);
				// An account that never had access, with no router to ask, may still be deleted.
				const nothingToRemove = result.neverActivated && !result.routers.length;
				if (result.confirmed || nothingToRemove || manualRouterCheck) {
					await lock.assertHeld();
					await this.accountRepository.update(current.id, { status: current.status, deletedAt: new Date() });
					result.deleted = true;
				}
				return result;
			}
		});

		const endedSubscriptionIds = await liveSubscriptionIds(this.subscriptionRepository, account.id);

		await this.auditService?.log({
			actorId, action: network.deleted ? "ACCOUNT_DELETED" : "ACCOUNT_DELETE_BLOCKED", entity: "Account", entityId: account.id,
			oldValue: { status: previousStatus }, newValue: { status: account.status, manualRouterCheck, confirmEndActiveSubscription, endedSubscriptionIds, network }, ip
		});

		if (!network.deleted) {
			throw new ConflictError(`Account terminated but not deleted: router access is not confirmed removed. ${network.reason}.`);
		}
		return { message: "Account deleted successfully" };
	}
}
