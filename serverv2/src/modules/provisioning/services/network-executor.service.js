// modules/provisioning/services/network-executor.service.js
export class NetworkExecutor {
	constructor({ mikrotikManager, subscriptionRepository }) {
		this.mikrotikManager = mikrotikManager;
		this.subscriptionRepository = subscriptionRepository;
	}

	activate(subscription, metadata = {}) {
		return this._execute(subscription, () => this.mikrotikManager.provision(subscription, metadata));
	}

	suspend(subscription, metadata = {}) {
		return this._execute(subscription, () => this.mikrotikManager.suspend(subscription, metadata));
	}

	resume(subscription, metadata = {}) {
		return this._execute(subscription, () => this.mikrotikManager.resume(subscription, metadata));
	}

	disconnect(subscription, metadata = {}) {
		return this._execute(subscription, () => this.mikrotikManager.disconnect(subscription, metadata));
	}

	// NetworkExecutor
	async disconnectDevice(subscription, metadata = {}) {
		try {
			const result = await this.mikrotikManager.disconnectDevice(subscription, metadata);
			return { success: true, result };
		} catch (error) {
			return { success: false, error: error.message || "Unknown provisioning error" };
		}
	}

	moveRouter(subscription, metadata = {}) {
		if (metadata.provisionNew) {
			return this._execute(subscription, () => this.mikrotikManager.moveRouter(subscription, metadata));
		}

		return this._attempt(() => this.mikrotikManager.moveRouter(subscription, metadata));
	}

	switchAccessMethod(subscription, metadata = {}) {
		if (metadata.provisionNew) {
			return this._execute(subscription, () => this.mikrotikManager.switchAccessMethod(subscription, metadata));
		}

		return this._attempt(() => this.mikrotikManager.switchAccessMethod(subscription, metadata));
	}

	async _attempt(action) {
		try {
			const result = await action();
			return { success: true, result };
		} catch (error) {
			return { success: false, error: error.message || "Unknown provisioning error" };
		}
	}

	async syncPassword(subscription, metadata = {}) {
		try {
			const result = await this.mikrotikManager.syncPassword(subscription, metadata);
			return { success: true, result };
		} catch (error) {
			return { success: false, error: error.message || "Unknown provisioning error" };
		}
	}

	async remove(subscription, metadata = {}) {
		try {
			const result = await this.mikrotikManager.remove(subscription, metadata);
			return { success: true, result };
		} catch (error) {
			return { success: false, error: error.message || "Unknown provisioning error" };
		}
	}

	async _execute(subscription, action) {
		try {
			const result = await action();
			// Nothing was enabled, so the router state must not be recorded as synced.
			if (["not_entitled", "superseded"].includes(result?.skipped)) return { success: true, result };
			subscription.markMikrotikSynced();
			await this._persistSyncState(subscription);
			return { success: true, result };
		} catch (error) {
			const message = error.message || "Unknown provisioning error";
			subscription.markMikrotikFailed(message);
			await this._persistSyncState(subscription);
			return { success: false, error: message };
		}
	}

	_persistSyncState(subscription) {
		return this.subscriptionRepository.update(subscription.id, {
			mikrotikStatus: subscription.mikrotikStatus,
			mikrotikError: subscription.mikrotikError,
			mikrotikLastSyncAt: subscription.mikrotikLastSyncAt
		});
	}
}