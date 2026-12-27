import { ConflictError } from "../../../../shared/errors/domain.errors.js";
import { changeStatusUnderLock, enforceRouterAccess, refuseIfSubscriptionLive, liveSubscriptionIds, UNCHECKED } from "./account-network.js";

export class TerminateAccount {
	constructor({ accountRepository, subscriptionRepository, routerAccessService, auditService, accountProvisioningLock }) {
		this.accountRepository = accountRepository;
		this.subscriptionRepository = subscriptionRepository;
		this.routerAccessService = routerAccessService;
		this.auditService = auditService;
		this.accountProvisioningLock = accountProvisioningLock;
	}

	// Safe to run again: it rechecks the routers.
	async execute({ actorId, accountId, reason = null, confirmEndActiveSubscription = false, ip = null }) {
		const { account, previousStatus, updated, network = UNCHECKED } = await changeStatusUnderLock({
			accountProvisioningLock: this.accountProvisioningLock, accountRepository: this.accountRepository,
			accountId, change: (current) => current.terminate(),
			guard: refuseIfSubscriptionLive(this.subscriptionRepository, confirmEndActiveSubscription),
			whileLocked: enforceRouterAccess(this, "terminate")
		});

		const endedSubscriptionIds = await liveSubscriptionIds(this.subscriptionRepository, account.id);

		await this.auditService?.log({
			actorId, action: "ACCOUNT_TERMINATED", entity: "Account", entityId: account.id,
			oldValue: { status: previousStatus }, newValue: { status: account.status, reason, confirmEndActiveSubscription, endedSubscriptionIds, network }, ip
		});

		if (!network.confirmed) {
			throw new ConflictError(`Account terminated, but router access is not confirmed removed. ${network.reason}. Run Terminate again, or disable the user on the router.`);
		}
		return this.accountRepository.findById(updated.id);
	}
}
