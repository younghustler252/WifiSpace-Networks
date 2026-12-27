import { changeStatusUnderLock } from "./account-network.js";

export class ResumeAccount {
	constructor({ accountRepository, subscriptionRepository, networkService, auditService, accountProvisioningLock }) {
		this.accountRepository = accountRepository;
		this.subscriptionRepository = subscriptionRepository;
		this.networkService = networkService;
		this.auditService = auditService;
		this.accountProvisioningLock = accountProvisioningLock;
	}

	async execute({ actorId, accountId, ip = null }) {
		const { account, previousStatus, updated } = await changeStatusUnderLock({
			accountProvisioningLock: this.accountProvisioningLock, accountRepository: this.accountRepository,
			accountId, change: (current) => current.activate()
		});

		// The earlier disconnection result no longer describes this account.
		await this.accountRepository.recordRouterAccess(account.id, null);

		// Only a subscription that entitles the customer now is reactivated. The
		// job checks again under the lock before enabling anything.
		const [current] = (await this.subscriptionRepository.findByAccountId(account.id))
			.filter((s) => s.grantsAccess())
			.sort((a, b) => new Date(b.expiresAt) - new Date(a.expiresAt));
		const network = current ? await this.networkService.activate(current, {}) : { success: true, queued: false };
		if (!network.success) console.error(`[ResumeAccount] ${account.id}: ${network.error}`);

		await this.auditService?.log({
			actorId, action: "ACCOUNT_RESUMED", entity: "Account", entityId: account.id,
			oldValue: { status: previousStatus }, newValue: { status: account.status, networkQueued: Boolean(network.queued) }, ip
		});

		return updated;
	}
}
