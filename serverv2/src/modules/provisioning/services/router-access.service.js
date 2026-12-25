// The only routers ever contacted: assigned, provisioned by this app, or
// connected through. Never a scan of unrelated routers.
export async function linkedRouterIds({ accountRepository, routerProvisioningRepository, hotspotSessionRepository }, account) {
	const assigned = account.routerId ?? (await accountRepository.findStoredRouterId(account.id));
	const provisioned = await routerProvisioningRepository.findByAccount(account.id);
	const connected = await hotspotSessionRepository.findRouterIdsByAccount(account.id);
	return [...new Set([assigned, ...provisioned.map((p) => p.routerId), ...connected].filter(Boolean).map(String))];
}

// Disables an account's router user everywhere it is linked and confirms it.
// Used for termination and deletion, under the account lock. Never removes users.
export class RouterAccessService {
	constructor({ accountRepository, subscriptionRepository, routerRepository, routerProvisioningRepository, hotspotSessionRepository, mikrotikManager }) {
		this.accountRepository = accountRepository;
		this.subscriptionRepository = subscriptionRepository;
		this.routerRepository = routerRepository;
		this.routerProvisioningRepository = routerProvisioningRepository;
		this.hotspotSessionRepository = hotspotSessionRepository;
		this.mikrotikManager = mikrotikManager;
	}

	async disable(account, { assertHeld }) {
		if (!account.wsnId) return { confirmed: false, reason: "The account has no WSN ID", routers: [] };

		const ids = await linkedRouterIds(this, account);

		const service = this.mikrotikManager.getService(account);
		const routers = await Promise.all(ids.map((routerId) => this._disableOn(routerId, account.wsnId, service, assertHeld)));

		const failed = routers.filter((r) => r.outcome === "failed");
		if (failed.length) {
			return { confirmed: false, reason: `Not confirmed on: ${failed.map((r) => r.name ?? r.routerId).join(", ")}`, routers };
		}
		if (routers.some((r) => r.outcome === "disabled")) return { confirmed: true, reason: null, routers };

		// Nothing found. Safe only if this account never had access to remove.
		const subscriptions = await this.subscriptionRepository.findByAccountId(account.id);
		return subscriptions.some((s) => s.startsAt)
			? { confirmed: false, reason: "Its router user could not be located on any linked router", routers }
			: { confirmed: true, reason: null, routers };
	}

	async _disableOn(routerId, username, service, assertHeld) {
		const entry = { routerId, name: null };
		try {
			const router = await this.routerRepository.findById(routerId);
			if (!router) throw new Error("Router record not found");
			entry.name = router.name ?? router.code ?? null;

			if (!(await service.getUser(router, username))) return { ...entry, outcome: "not_found" };

			await assertHeld();
			await service.suspendUser(router, username);
			let session = null;
			for (let attempt = 0; attempt < 3; attempt++) {
				await service.disconnectUser(router, username);
				session = await service.getActiveSession(router, username);
				if (!session) break;
			}
			if (session) throw new Error("A session is still active");
			if (!["true", "yes"].includes(String((await service.getUser(router, username))?.disabled))) {
				throw new Error("The router did not confirm the user is disabled");
			}
			return { ...entry, outcome: "disabled" };
		} catch (error) {
			return { ...entry, outcome: "failed", error: error.message || "Unknown router error" };
		}
	}
}
