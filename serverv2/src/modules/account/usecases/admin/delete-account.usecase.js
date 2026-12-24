import { ConflictError } from "../../../../shared/errors/domain.errors.js";
import { changeStatusUnderLock, UNCHECKED } from "./account-network.js";

export class DeleteAccount {
	constructor({ accountRepository, routerAccessService, auditService, accountProvisioningLock }) {
		this.accountRepository = accountRepository;
		this.routerAccessService = routerAccessService;
		this.auditService = auditService;
		this.accountProvisioningLock = accountProvisioningLock;
	}

	// manualRouterCheck: the superadmin has checked the router by hand.
	async execute({ actorId, accountId, manualRouterCheck = false, ip = null }) {
		const { account, previousStatus, network = UNCHECKED } = await changeStatusUnderLock({
			accountProvisioningLock: this.accountProvisioningLock, accountRepository: this.accountRepository,
			accountId, change: (current) => current.terminate(),
			// Disabled first: once soft-deleted the worker can no longer load it.
			whileLocked: async (current, lock) => {
				const result = await this.routerAccessService.disable(current, lock);
				if (result.confirmed || manualRouterCheck) {
					await lock.assertHeld();
					await this.accountRepository.update(current.id, { status: current.status, deletedAt: new Date() });
					result.deleted = true;
				}
				return result;
			}
		});

		await this.auditService?.log({
			actorId, action: network.deleted ? "ACCOUNT_DELETED" : "ACCOUNT_DELETE_BLOCKED", entity: "Account", entityId: account.id,
			oldValue: { status: previousStatus }, newValue: { status: account.status, manualRouterCheck, network }, ip
		});

		if (!network.deleted) {
			throw new ConflictError(`Account terminated but not deleted: router access is not confirmed removed. ${network.reason}.`);
		}
		return { message: "Account deleted successfully" };
	}
}
