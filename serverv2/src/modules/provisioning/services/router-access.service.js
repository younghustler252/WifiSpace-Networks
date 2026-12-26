// The only routers ever contacted: assigned, provisioned by this app, or
// connected through. Never a scan of unrelated routers.
export async function linkedRouterIds({ accountRepository, routerProvisioningRepository, hotspotSessionRepository }, account) {
	const assigned = account.routerId ?? (await accountRepository.findStoredRouterId(account.id));
	const provisioned = await routerProvisioningRepository.findRouterIdsByAccount(account.id);
	const connected = await hotspotSessionRepository.findRouterIdsByAccount(account.id);
	return [...new Set([assigned, ...provisioned, ...connected].filter(Boolean).map(String))];
}

// Whether a DIFFERENT active account using the same router username has a
// subscription granting access now. wsnId is unique in the schema, so this is a
// guard against bad data, not a normal case.
export async function sharedIdentityEntitlement({ accountRepository, subscriptionRepository }, account) {
	for (const otherId of await accountRepository.findOtherActiveIdsByWsnId(account.wsnId, account.id)) {
		if ((await subscriptionRepository.findByAccountId(otherId)).some((s) => s.grantsAccess())) return true;
	}
	return false;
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
		if (!account.wsnId) return { confirmed: false, status: "manual_review", reason: "The account has no WSN ID", routers: [] };

		// Routers from earlier attempts stay in scope, so a failure cannot drop out
		// of a retry because its link (a session, say) has since expired.
		const previous = new Map((account.routerAccess?.routers ?? []).filter((r) => r.outcome !== "not_found").map((r) => [r.routerId, r]));
		const ids = [...new Set([...(await linkedRouterIds(this, account)), ...previous.keys()])];

		const service = this.mikrotikManager.getService(account);
		const routers = await Promise.all(ids.map((routerId) => this._disableOn(routerId, account, service, assertHeld, previous.get(routerId))));

		const failed = routers.filter((r) => r.outcome === "failed");
		if (failed.length) {
			return { confirmed: false, status: "failed", reason: `Not confirmed on: ${failed.map((r) => r.name ?? r.routerId).join(", ")}`, routers };
		}
		const review = (reason) => ({ confirmed: false, status: "manual_review", reason, routers });
		if (routers.some((r) => r.outcome === "left_enabled")) return review("Another account using this router username has an active subscription, so it was left enabled");
		if (routers.some((r) => r.outcome === "router_missing")) return review("A linked router record no longer exists, so it cannot be checked");
		if (routers.some((r) => r.outcome === "disabled")) return { confirmed: true, status: "disabled", reason: null, routers };

		// Nothing found. That only counts as safe if routers were actually asked
		// and this account never had access.
		const subscriptions = await this.subscriptionRepository.findByAccountId(account.id);
		const neverActivated = !subscriptions.some((s) => s.startsAt);
		if (routers.length && neverActivated) return { confirmed: true, status: "not_required", reason: null, routers, neverActivated };
		return { ...review(routers.length ? "Its router user could not be located on any linked router" : "No router is linked to this account, so access cannot be established"), neverActivated };
	}

	// Reads first: a router already confirmed off is not written to again.
	async _disableOn(routerId, account, service, assertHeld, prior) {
		const username = account.wsnId;
		const entry = { routerId, name: prior?.name ?? null, confirmedAt: prior?.confirmedAt ?? null };
		try {
			const router = await this.routerRepository.findById(routerId);
			if (!router) return { ...entry, outcome: "router_missing" };
			entry.name = router.name ?? router.code ?? null;

			const user = await service.getUser(router, username);
			if (!user) return { ...entry, outcome: "not_found" };
			const isOff = (u) => ["true", "yes"].includes(String(u?.disabled));
			if (isOff(user) && !(await service.getActiveSession(router, username))) {
				return { ...entry, outcome: "disabled", confirmedAt: entry.confirmedAt ?? new Date() };
			}

			await assertHeld();
			// Checked immediately before disabling.
			if (await sharedIdentityEntitlement(this, account)) return { ...entry, outcome: "left_enabled" };

			await service.suspendUser(router, username);
			let session = null;
			for (let attempt = 0; attempt < 3; attempt++) {
				await assertHeld();
				await service.disconnectUser(router, username);
				session = await service.getActiveSession(router, username);
				if (!session) break;
			}
			if (session) throw new Error("A session is still active");
			if (!isOff(await service.getUser(router, username))) {
				throw new Error("The router did not confirm the user is disabled");
			}
			return { ...entry, outcome: "disabled", confirmedAt: new Date() };
		} catch (error) {
			return { ...entry, outcome: "failed", error: error.message || "Unknown router error" };
		}
	}
}
