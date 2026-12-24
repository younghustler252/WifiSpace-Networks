import { DISCONNECTION_STATUSES as STATUS, SUBSCRIPTION_STATUSES } from "../../subscription/domain/subscription.enum.js";
import { SERVICE_TYPES } from "../../../shared/constants/service-type.enum.js";

const SESSION_REMOVAL_ATTEMPTS = 3;

class Superseded extends Error {}

const isDisabled = (user) => ["true", "yes"].includes(String(user?.disabled));

// Disables the router user of a canceled subscription. The router user is never
// deleted, and the only identity trusted is an exact wsnId match.
export class DisconnectCanceledSubscription {
	constructor({ subscriptionRepository, accountRepository, routerRepository, routerProvisioningRepository, mikrotikManager, accountProvisioningLock, networkService, auditService }) {
		this.subscriptionRepository = subscriptionRepository;
		this.accountRepository = accountRepository;
		this.routerRepository = routerRepository;
		this.routerProvisioningRepository = routerProvisioningRepository;
		this.mikrotikManager = mikrotikManager;
		this.accountProvisioningLock = accountProvisioningLock;
		this.networkService = networkService;
		this.auditService = auditService;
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
		return subscription.status === SUBSCRIPTION_STATUSES.CANCELED
			&& subscription.disconnection?.requestId === requestId
			&& [STATUS.PENDING, STATUS.FAILED].includes(subscription.disconnection.status);
	}

	async _entitledSubscription(subscription) {
		const all = await this.subscriptionRepository.findByAccountId(subscription.accountId);
		return all.find((other) => other.id !== subscription.id && other.grantsAccess()) ?? null;
	}

	async _disconnect(subscriptionId, requestId, isFinalAttempt, lock) {
		// Read again: things may have changed while waiting for the lock.
		const subscription = await this.subscriptionRepository.findById(subscriptionId);
		if (!subscription || !this._isCurrentRequest(subscription, requestId)) return { skipped: "superseded_request" };

		if (await this._entitledSubscription(subscription)) {
			return this._record(subscription, requestId, { status: STATUS.NOT_REQUIRED, reason: "Another subscription on this account is active" });
		}

		const account = await this.accountRepository.findById(subscription.accountId);
		if (!account?.wsnId) {
			return this._record(subscription, requestId, { status: STATUS.MANUAL_REVIEW, reason: "The account or its WSN ID is missing" });
		}

		const routerIds = await this._relevantRouterIds(account);
		if (!routerIds.length) {
			return this._record(subscription, requestId, { status: STATUS.MANUAL_REVIEW, reason: "No router is available to check" });
		}

		const service = this.mikrotikManager.getService(account);
		const routers = await Promise.all(routerIds.map((routerId) =>
			this._disconnectOn(routerId, account, service, subscription, lock)
		));

		// A new purchase may have landed while the routers were being changed.
		const newer = await this._entitledSubscription(subscription);
		if (newer) {
			await this._restore(newer, account, routers);
			return this._record(subscription, requestId, { status: STATUS.NOT_REQUIRED, reason: "A newer subscription became active; access is being restored", routers });
		}

		const failed = routers.filter((r) => r.outcome === "failed");
		if (failed.length) {
			const reason = `${failed.length} of ${routers.length} router(s) could not be confirmed`;
			await this._record(subscription, requestId, { status: isFinalAttempt ? STATUS.FAILED : STATUS.PENDING, reason, routers });
			throw Object.assign(new Error(reason), { recorded: true });
		}

		if (routers.some((r) => r.outcome === "disabled")) {
			return this._record(subscription, requestId, { status: STATUS.SUCCEEDED, reason: null, routers });
		}

		return this._record(subscription, requestId, { status: STATUS.MANUAL_REVIEW, reason: `No router has a user named ${account.wsnId}`, routers });
	}

	async _relevantRouterIds(account) {
		const enabled = await this.routerRepository.findEnabled();
		const ids = new Set(enabled.map((r) => String(r.id)));

		// Recorded or assigned routers are checked even if they have been disabled.
		if (account.serviceType === SERVICE_TYPES.HOTSPOT) {
			for (const entry of await this.routerProvisioningRepository.findByAccount(account.id)) {
				if (entry.routerId) ids.add(String(entry.routerId));
			}
		} else if (account.routerId) {
			ids.add(String(account.routerId));
		}

		return [...ids];
	}

	async _disconnectOn(routerId, account, service, subscription, lock) {
		const result = { routerId, name: null };
		try {
			const router = await this.routerRepository.findById(routerId);
			if (!router) throw new Error("Router record not found");
			result.name = router.name ?? router.code ?? null;

			if (!(await service.getUser(router, account.wsnId))) return { ...result, outcome: "not_found" };

			await lock.assertHeld();
			if (await this._entitledSubscription(subscription)) throw new Superseded("A newer subscription is active");

			await service.suspendUser(router, account.wsnId);

			let session = null;
			for (let attempt = 0; attempt < SESSION_REMOVAL_ATTEMPTS; attempt++) {
				await service.disconnectUser(router, account.wsnId);
				session = await service.getActiveSession(router, account.wsnId);
				if (!session) break;
			}

			if (session) throw new Error("A session is still active");
			if (!isDisabled(await service.getUser(router, account.wsnId))) throw new Error("The router did not confirm the user is disabled");

			return { ...result, outcome: "disabled" };
		} catch (error) {
			if (error instanceof Superseded) return { ...result, outcome: "left_enabled" };
			return { ...result, outcome: "failed", error: error.message || "Unknown router error" };
		}
	}

	async _restore(newer, account, routers) {
		const changed = routers.filter((r) => r.outcome !== "not_found" && r.outcome !== "left_enabled");
		if (!changed.length) return;

		if (account.serviceType === SERVICE_TYPES.HOTSPOT) {
			for (const { routerId } of changed) await this.networkService.activate(newer, { routerId });
		} else {
			await this.networkService.activate(newer, {});
		}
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
				newValue: { status, reason, routers: routers ?? [] }
			});
		}

		return { status, reason };
	}
}
