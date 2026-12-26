import { ConflictError } from "../../../../shared/errors/domain.errors.js";
import { changeStatusUnderLock, enforceRouterAccess, liveSubscriptionIds, UNCHECKED } from "./account-network.js";

export class SuspendAccount {
	constructor({ accountRepository, subscriptionRepository, routerAccessService, auditService, accountProvisioningLock }) {
		this.accountRepository = accountRepository;
		this.subscriptionRepository = subscriptionRepository;
		this.routerAccessService = routerAccessService;
		this.auditService = auditService;
		this.accountProvisioningLock = accountProvisioningLock;
	}

	// Safe to run again: it rechecks the routers.
	async execute({ actorId, accountId, reason = null, ip = null }) {
		const { account, previousStatus, updated, network = UNCHECKED } = await changeStatusUnderLock({
			accountProvisioningLock: this.accountProvisioningLock, accountRepository: this.accountRepository,
			accountId, change: (current) => current.suspend(),
			whileLocked: enforceRouterAccess(this, "suspend")
		});

		// A deliberate block overrides this account's own subscriptions; record which.
		const blockedSubscriptionIds = await liveSubscriptionIds(this.subscriptionRepository, account.id);

		await this.auditService?.log({
			actorId, action: "ACCOUNT_SUSPENDED", entity: "Account", entityId: account.id,
			oldValue: { status: previousStatus }, newValue: { status: account.status, reason, blockedSubscriptionIds, network }, ip
		});

		if (!network.confirmed) {
			throw new ConflictError(`Account suspended, but router access is not confirmed removed. ${network.reason}. Run Suspend again, or disable the user on the router.`);
		}
		return this.accountRepository.findById(updated.id);
	}
}
