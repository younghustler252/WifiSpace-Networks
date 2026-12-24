
export class ExpireSubscriptions {
	constructor({ subscriptionRepository, networkService, auditService }) {
		this.subscriptionRepository = subscriptionRepository;
		this.networkService = networkService;
		this.auditService = auditService;
	}

	async execute() {
		const dueSubscriptions = await this.subscriptionRepository.findDueForExpiry();

		let expiredCount = 0;

		for (const subscription of dueSubscriptions) {
			try {
				const previous = { status: subscription.status, expiresAt: subscription.expiresAt, graceEndsAt: subscription.graceEndsAt };
				subscription.expire();
				// Extended or renewed since it was listed: leave it alone.
				if (!(await this.subscriptionRepository.updateIfUnchanged(subscription.id, previous, subscription))) continue;

				await this.networkService.suspend(subscription, { dueToExpiry: true }).catch((err) =>
					console.error(`[ExpireSubscriptions] Network suspend failed for ${subscription.id}:`, err.message)
				);

				if (this.auditService) {
					await this.auditService.log({
						actorId: null, actorType: "system", action: "SUBSCRIPTION_EXPIRED",
						entity: "Subscription", entityId: subscription.id
					});
				}

				expiredCount++;
			} catch (err) {
				console.error(`[ExpireSubscriptions] Failed to expire subscription ${subscription.id}:`, err.message);
			}
		}

		return { checked: dueSubscriptions.length, expiredCount };
	}
}