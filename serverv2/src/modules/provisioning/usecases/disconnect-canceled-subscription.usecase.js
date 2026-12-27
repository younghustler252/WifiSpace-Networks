import { DISCONNECTION_STATUSES as STATUS } from "../../subscription/domain/subscription.enum.js";
import { linkedRouterIds, sharedIdentityEntitlement } from "../services/router-access.service.js";
import { ACCOUNT_STATUSES } from "../../account/domain/account.enum.js";

const SESSION_REMOVAL_ATTEMPTS = 3;

const isDisabled = (user) => ["true", "yes"].includes(String(user?.disabled));

// Disables the router user for any subscription disconnection (cancel, suspend,
// pause, expiry). The router user is never
// deleted, and the only identity trusted is an exact wsnId match.
export class DisconnectCanceledSubscription {
	constructor({ subscriptionRepository, accountRepository, routerRepository, routerProvisioningRepository, mikrotikManager, accountProvisioningLock, hotspotSessionRepository, auditService }) {
		this.subscriptionRepository = subscriptionRepository;
		this.accountRepository = accountRepository;
		this.routerRepository = routerRepository;
		this.routerProvisioningRepository = routerProvisioningRepository;
		this.mikrotikManager = mikrotikManager;
		this.accountProvisioningLock = accountProvisioningLock;
		this.auditService = auditService;
		this.hotspotSessionRepository = hotspotSessionRepository;
	}

	async execute({ subscriptionId, requestId, isFinalAttempt = false }) {
		const subscription = await this.subscriptionRepository.findById(subscriptionId);
		if (!subscription) return { skipped: "subscription_not_found" };
		if (!this._isCurrentRequest(subscription, requestId)) return { skipped: "superseded_request" };

		try {
			return await this.accountProvisioningLock.withLock(subscription.accountId, (lock) =>
				this._disconnect(subscriptionId, requestId, isFinalAttempt, lock)
			);
		} catch (error) {
			if (!error.recorded) {
				await this._record(subscription, requestId, {
					status: isFinalAttempt ? STATUS.FAILED : STATUS.PENDING, reason: error.message
				});
			}
			throw error;
		}
	}

	_isCurrentRequest(subscription, requestId) {
		return subscription.disconnection?.requestId === requestId
			&& [STATUS.PENDING, STATUS.FAILED, STATUS.RESTORE_FAILED].includes(subscription.disconnection.status);
	}

	async _entitledSubscription(subscription) {
		const all = await this.subscriptionRepository.findByAccountId(subscription.accountId);
				// A data-cap suspension overrides its own subscription until it is renewed.
		const held = subscription.disconnection?.holdsWhileExpiresAt;
		const overridden = (other) => other.id === subscription.id && held && new Date(other.expiresAt).getTime() === new Date(held).getTime();
		return all.find((other) => other.grantsAccess() && !overridden(other)) ?? null;
	}

	async _disconnect(subscriptionId, requestId, isFinalAttempt, lock) {
		// Read again: things may have changed while waiting for the lock.
		const subscription = await this.subscriptionRepository.findById(subscriptionId);
		if (!subscription || !this._isCurrentRequest(subscription, requestId)) return { skipped: "superseded_request" };

		const previous = subscription.disconnection.routers ?? [];
		const touched = new Set(previous.filter((r) => r.touched).map((r) => r.routerId));
		const account = await this.accountRepository.findById(subscription.accountId);
		const context = { subscription, requestId, isFinalAttempt, account, lock };

		if (await this._mayEnable(subscription)) {
			// An earlier attempt may already have disabled this customer.
			if (touched.size) return this._restore(context, previous);
			return this._record(subscription, requestId, { status: STATUS.NOT_REQUIRED, reason: "A subscription currently entitles this account" });
		}

		if (!account?.wsnId) {
			return this._record(subscription, requestId, { status: STATUS.MANUAL_REVIEW, reason: "The account or its WSN ID is missing" });
		}

		// Unresolved routers from earlier attempts stay in scope even if unlinked since.
		const earlier = previous.filter((r) => r.outcome !== "not_found").map((r) => r.routerId);
		const routerIds = [...new Set([...(await linkedRouterIds(this, account)), ...touched, ...earlier])];
		if (!routerIds.length) {
			return this._record(subscription, requestId, { status: STATUS.MANUAL_REVIEW, reason: "No router is linked to this account, so its identity cannot be established" });
		}

		const service = this.mikrotikManager.getService(account);
		const found = await Promise.all(routerIds.map((routerId) => this._inspect(routerId, account, service, touched, previous.find((r) => r.routerId === routerId))));

		// Saved before any change, so a crash or retry knows what to restore.
		const intent = await this.subscriptionRepository.recordDisconnection(subscription.id, requestId, {
			status: STATUS.PENDING, reason: null, routers: found.map(({ entry }) => entry), completedAt: null
		});
		if (!intent) return { skipped: "superseded_request" };

		const routers = await Promise.all(found.map(({ entry, router }) =>
			entry.outcome === "disabling" ? this._disable(entry, router, account, service, subscription, lock) : entry
		));

		// A new purchase may have landed while the routers were being changed.
		if (await this._mayEnable(subscription)) return this._restore(context, routers);
		// A router was left enabled, but the account or subscription has since ended.
		if (routers.some((r) => r.outcome === "left_enabled")) return this._disableAgain(context, service, routers);

		const failed = routers.filter((r) => r.outcome === "failed");
		if (failed.length) {
			const reason = `${failed.length} of ${routers.length} router(s) could not be confirmed`;
			return this._retryLater(context, isFinalAttempt ? STATUS.FAILED : STATUS.PENDING, reason, routers);
		}

		if (routers.some((r) => r.outcome === "router_missing")) {
			return this._record(subscription, requestId, { status: STATUS.MANUAL_REVIEW, reason: "A linked router no longer exists, so it cannot be checked", routers });
		}

		if (routers.some((r) => r.outcome === "disabled")) {
			return this._record(subscription, requestId, { status: STATUS.SUCCEEDED, reason: null, routers });
		}

		return this._record(subscription, requestId, { status: STATUS.MANUAL_REVIEW, reason: `No linked router has a user named ${account.wsnId}`, routers });
	}

	async _inspect(routerId, account, service, touched, prior) {
		const entry = { routerId, name: prior?.name ?? null, touched: touched.has(routerId), confirmedAt: prior?.confirmedAt ?? null };
		try {
			const router = await this.routerRepository.findById(routerId);
			if (!router) return { entry: { ...entry, outcome: "router_missing" } };
			entry.name = router.name ?? router.code ?? null;

			const user = await service.getUser(router, account.wsnId);
			if (!user) return { entry: { ...entry, outcome: "not_found", touched: false } };
			// Already confirmed off: no write needed.
			if (isDisabled(user) && !(await service.getActiveSession(router, account.wsnId))) {
				return { entry: { ...entry, outcome: "disabled", confirmedAt: entry.confirmedAt ?? new Date() } };
			}
			return { entry: { ...entry, outcome: "disabling", touched: entry.touched || !isDisabled(user) }, router };
		} catch (error) {
			return { entry: { ...entry, outcome: "failed", error: error.message || "Unknown router error" } };
		}
	}

	async _disable(entry, router, account, service, subscription, lock) {
		try {
			await lock.assertHeld();
			if (await this._mayEnable(subscription)) return { ...entry, outcome: "left_enabled" };

			await service.suspendUser(router, account.wsnId);

			let session = null;
			for (let attempt = 0; attempt < SESSION_REMOVAL_ATTEMPTS; attempt++) {
				await lock.assertHeld();
				await service.disconnectUser(router, account.wsnId);
				session = await service.getActiveSession(router, account.wsnId);
				if (!session) break;
			}

			if (session) throw new Error("A session is still active");
			if (!isDisabled(await service.getUser(router, account.wsnId))) throw new Error("The router did not confirm the user is disabled");

			return { ...entry, outcome: "disabled", confirmedAt: new Date() };
		} catch (error) {
			return { ...entry, outcome: "failed", error: error.message || "Unknown router error" };
		}
	}

	// Re-enables what this cancellation disabled, and only reports it once the
	// router confirms. A queued activation job is not proof of access.
	async _restore({ subscription, requestId, isFinalAttempt, account, lock }, routers) {
		const service = this.mikrotikManager.getService(account);
		const results = await Promise.all(routers.map(async (entry) => {
			if (!entry.touched) return entry;
			const { routerId, name } = entry;
			try {
				const router = await this.routerRepository.findById(routerId);
				if (!router) throw new Error("Router record not found");

				const user = await service.getUser(router, account.wsnId);
				if (!user) throw new Error("The router user can no longer be found");
				if (isDisabled(user)) {
					await lock.assertHeld();
					// Checked immediately before each enable: never without a live entitlement.
					if (!(await this._mayEnable(subscription))) return { routerId, name, outcome: "disabled", touched: true };
					await service.resumeUser(router, account.wsnId);
					if (isDisabled(await service.getUser(router, account.wsnId))) throw new Error("The router did not confirm the user is enabled");
				}
				return { routerId, name, outcome: "restored", touched: false };
			} catch (error) {
				return { routerId, name, outcome: "restore_failed", error: error.message || "Unknown router error", touched: true };
			}
		}));

		// Force expire, suspension or time can end it while the routers were being
		// changed, so look again and take back anything that was enabled.
		if (!(await this._mayEnable(subscription))) {
			return this._disableAgain({ subscription, requestId, isFinalAttempt, account, lock }, service, results);
		}

		const failed = results.filter((r) => r.outcome === "restore_failed");
		if (failed.length) {
			const reason = `A newer subscription is active, but access could not be restored on ${failed.length} router(s)`;
			return this._retryLater({ subscription, requestId }, isFinalAttempt ? STATUS.RESTORE_FAILED : STATUS.PENDING, reason, results);
		}

		return this._record(subscription, requestId, { status: STATUS.NOT_REQUIRED, reason: "A newer subscription is active; access was confirmed", routers: results });
	}

	// Whether some other subscription entitles this account to be online now.
	async _mayEnable(subscription) {
		const account = await this.accountRepository.findById(subscription.accountId);
		if (account?.wsnId && (await sharedIdentityEntitlement(this, account))) return true;
		if (account?.status !== ACCOUNT_STATUSES.ACTIVE) return false;
		return Boolean(await this._entitledSubscription(subscription));
	}

	async _disableAgain({ subscription, requestId, isFinalAttempt, account, lock }, service, results) {
		const routers = await Promise.all(results.map(async (entry) => {
			if (entry.outcome === "not_found" || entry.outcome === "router_missing") return entry;
			const { routerId, name } = entry;
			const router = await this.routerRepository.findById(routerId);
			if (!router) return { routerId, name, outcome: "failed", error: "Router record not found", touched: true };
			// _disable leaves the user alone only if a subscription is live again.
			return this._disable({ routerId, name, touched: entry.touched || entry.outcome === "restored" }, router, account, service, subscription, lock);
		}));

		if (routers.some((r) => r.outcome === "failed" || r.outcome === "left_enabled")) {
			return this._retryLater({ subscription, requestId }, isFinalAttempt ? STATUS.FAILED : STATUS.PENDING, "Access could not be confirmed as disabled", routers);
		}

		const confirmed = routers.some((r) => r.outcome === "disabled") && !routers.some((r) => r.outcome === "router_missing");
		return this._record(subscription, requestId, {
			status: confirmed ? STATUS.SUCCEEDED : STATUS.MANUAL_REVIEW,
			reason: confirmed
				? "The account is not active or has no current subscription, so access is disabled"
				: "Access could not be confirmed on every linked router",
			routers
		});
	}

	// Saves the visible state, then throws so the queue retries.
	async _retryLater({ subscription, requestId }, status, reason, routers) {
		await this._record(subscription, requestId, { status, reason, routers });
		throw Object.assign(new Error(reason), { recorded: true });
	}

	async _record(subscription, requestId, { status, reason = null, routers }) {
		const final = status !== STATUS.PENDING;
		const saved = await this.subscriptionRepository.recordDisconnection(subscription.id, requestId, {
			status, reason, routers, completedAt: final ? new Date() : null
		});

		if (saved && final) {
			await this.auditService?.log({
				actorId: null, actorType: "system", action: `SUBSCRIPTION_DISCONNECT_${status.toUpperCase()}`,
				entity: "Subscription", entityId: subscription.id,
				newValue: { status, reason, routers: routers ?? [], requestId, originRequestId: subscription.disconnection?.originRequestId ?? requestId }
			});
		}

		return { status, reason };
	}
}
