import crypto from "crypto";
// modules/provisioning/services/network.service.js
import { provisioningQueue } from "../../../infrastructure/jobs/queues/provisioning.queue.js";
import { SERVICE_TYPES } from "../../../shared/constants/service-type.enum.js";

const JOB_OPTIONS = { attempts: 6, backoff: { type: "exponential", delay: 10000 }, removeOnComplete: 100, removeOnFail: 200 };

export class NetworkService {
	constructor({ subscriptionRepository, accountRepository, routerProvisioningRepository }) {
		this.subscriptionRepository = subscriptionRepository;
		this.accountRepository = accountRepository;
		this.routerProvisioningRepository = routerProvisioningRepository;
	}

	activate(subscription, metadata = {}) { return this._route("activate", subscription, metadata); }
	// Suspension, pause and expiry. Nothing is reported as disconnected here: the
	// stored record stays pending until the job has confirmed every router.
	async suspend(subscription, metadata = {}) {
		// Asked for while the subscription still grants access: a data-cap block.
		const dataCap = !metadata.accountStatusChange && !metadata.dueToExpiry && subscription.grantsAccess();
		const requestId = crypto.randomUUID();
		try {
			const recorded = await this.subscriptionRepository.requestDisconnection(subscription.id, {
				status: "pending", reason: null, requestId, requestedAt: new Date(), completedAt: null,
				holdsWhileExpiresAt: dataCap ? subscription.expiresAt : null
			});
			if (!recorded) return { success: false, queued: false, error: "Subscription not found" };

			const queued = await this.cancelDisconnect(subscription, { requestId });
			if (queued.success) return { success: true, queued: true, requestId };

			await this.subscriptionRepository.recordDisconnection(subscription.id, requestId, {
				status: "failed", reason: `Could not queue the disconnection: ${queued.error}`, completedAt: new Date()
			});
			return { success: false, queued: false, error: queued.error };
		} catch (error) {
			return { success: false, queued: false, error: error.message || "Could not request disconnection" };
		}
	}
	resume(subscription, metadata = {}) { return this._route("resume", subscription, metadata); }
	disconnect(subscription, metadata = {}) { return this._route("disconnect", subscription, metadata); }
	disconnectDevice(subscription, metadata = {}) { return this._route("disconnectDevice", subscription, metadata); }
	remove(subscription, metadata = {}) { return this._route("remove", subscription, metadata); }
	syncPassword(subscription, metadata = {}) { return this._route("syncPassword", subscription, metadata); }
	switchAccessMethod(subscription, metadata = {}) { return this._route("switchAccessMethod", subscription, metadata); }
	moveRouter(subscription, metadata = {}) { return this._route("moveRouter", subscription, metadata); }
	// One job per cancellation. The job itself decides which routers to check.
	async cancelDisconnect(subscription, { requestId }) {
		try {
			await provisioningQueue.add("cancelDisconnect", { action: "cancelDisconnect", subscriptionId: subscription.id, requestId }, JOB_OPTIONS);
			return { success: true };
		} catch (error) {
			return { success: false, error: error.message || "Could not queue disconnection" };
		}
	}

	retryProvision(subscription, metadata = {}) { return this.activate(subscription, metadata); }

	async _route(action, subscription, metadata) {
		if (metadata.routerId) return this._enqueue(action, subscription, metadata);

		const account = await this.accountRepository.findById(subscription.accountId);
		if (account?.serviceType !== SERVICE_TYPES.HOTSPOT) return this._enqueue(action, subscription, metadata);

		const known = await this.routerProvisioningRepository.findByAccount(account.id);
		if (!known.length) {
			const status = ["activate", "resume"].includes(action) ? "awaiting_device" : "skipped";
			return { success: true, queued: false, provisioning: { status } };
		}

		const results = await Promise.all(known.map((entry) => this._enqueue(action, subscription, { ...metadata, routerId: entry.routerId })));
		return results.find((result) => !result.success) ?? { success: true, queued: true, provisioning: { status: "pending" } };
	}

	async _enqueue(action, subscription, metadata) {
		try {
			if (["activate", "resume"].includes(action) || (["switchAccessMethod", "moveRouter"].includes(action) && metadata.provisionNew)) {
				await this.subscriptionRepository.update(subscription.id, { mikrotikStatus: "pending", mikrotikError: null });
			}
			const job = await provisioningQueue.add(action, { action, subscriptionId: subscription.id, metadata }, JOB_OPTIONS);
			return { success: true, queued: true, provisioning: { status: "pending", jobId: job.id } };
		} catch (error) {
			const message = error.message || "Could not queue provisioning";
			if (["activate", "resume"].includes(action)) {
				await this.subscriptionRepository.update(subscription.id, { mikrotikStatus: "failed", mikrotikError: message }).catch(() => {});
			}
			return { success: false, queued: false, error: message, provisioning: { status: "failed", error: message } };
		}
	}
}