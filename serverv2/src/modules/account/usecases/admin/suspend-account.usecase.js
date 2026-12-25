import { ConflictError } from "../../../../shared/errors/domain.errors.js";
import { changeStatusUnderLock, disconnectAccount } from "./account-network.js";

export class SuspendAccount {
	constructor({ accountRepository, subscriptionRepository, networkService, auditService, accountProvisioningLock }) {
		this.accountRepository = accountRepository;
		this.subscriptionRepository = subscriptionRepository;
		this.networkService = networkService;
		this.auditService = auditService;
		this.accountProvisioningLock = accountProvisioningLock;
	}

	async execute({ actorId, accountId, reason = null, ip = null }) {
		const { account, previousStatus, updated } = await changeStatusUnderLock({
			accountProvisioningLock: this.accountProvisioningLock, accountRepository: this.accountRepository,
			accountId, change: (current) => current.suspend()
		});

		const network = await disconnectAccount(this, account.id);

		await this.auditService?.log({
			actorId, action: "ACCOUNT_SUSPENDED", entity: "Account", entityId: account.id,
			oldValue: { status: previousStatus }, newValue: { status: account.status, reason, networkQueued: Boolean(network.queued) }, ip
		});

		if (!network.success) {
			throw new ConflictError("Account suspended, but the disconnection could not be queued. Try again.", "DISCONNECTION_NOT_QUEUED");
		}
		return updated;
	}
}
