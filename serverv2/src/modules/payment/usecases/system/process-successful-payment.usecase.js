import { SUBSCRIPTION_STATUSES } from "../../../subscription/domain/subscription.enum.js";
import { PAYMENT_ACTIONS, PAYMENT_ERROR_CODES } from "../../domain/payment.enum.js";
import { ConflictError } from "../../../../shared/errors/domain.errors.js";
import { Subscription } from "../../../subscription/domain/subscription.entity.js";
import { SERVICE_TYPES } from "../../../../shared/constants/service-type.enum.js";
import { NOTIFICATION_TYPES } from "../../../notifications/domain/notification.enum.js";

const CHANNEL_MAP = { card: "card", bank: "bank_transfer", bank_transfer: "bank_transfer", eft: "bank_transfer", ussd: "ussd", qr: "qr", mobile_money: "mobile_money" };

export class ProcessSuccessfulPayment {
	constructor({ paymentRepository, subscriptionRepository, planRepository, accountRepository, networkService, confirmHotspot, auditService, createNotification, savedCardRepository, accountSubscriptionLock }) {
		this.accountSubscriptionLock = accountSubscriptionLock;
		this.leaseMs = 120000;
		this.savedCardRepository = savedCardRepository;
		this.paymentRepository = paymentRepository;
		this.subscriptionRepository = subscriptionRepository;
		this.planRepository = planRepository;
		this.accountRepository = accountRepository;
		this.networkService = networkService;
		this.confirmHotspot = confirmHotspot;
		this.auditService = auditService;
		this.createNotification = createNotification;
	}

	async execute({ payment, gatewayData = {} }) {
		if (payment.isDuplicate?.()) {
			throw new ConflictError("This payment is marked as a duplicate and cannot be processed", PAYMENT_ERROR_CODES.PAYMENT_MARKED_DUPLICATE);
		}

		if (payment.businessProcessed) return { alreadyProcessed: true, payment };

		const claimed = await this.paymentRepository.claimForProcessing(payment.id);
		if (!claimed) {
			const current = (await this.paymentRepository.findById(payment.id)) ?? payment;
			if (current.isDuplicate?.()) {
				throw new ConflictError("This payment is marked as a duplicate and cannot be processed", PAYMENT_ERROR_CODES.PAYMENT_MARKED_DUPLICATE);
			}
			if (current.businessProcessed) return { alreadyProcessed: true, payment: current };
			// Someone else holds it. Nothing has been confirmed yet.
			return { alreadyProcessed: false, inFlight: true, payment: current, subscription: null };
		}

		const token = claimed.lockToken;
		delete claimed.lockToken;
		const lease = this._holdLease(payment.id, token);
		try {
			return await this._apply(claimed, gatewayData, lease);
		} catch (error) {
			await this.paymentRepository.releaseProcessingLock(payment.id, token);
			throw error;
		} finally {
			lease.stop();
		}
	}

	_holdLease(paymentId, token) {
		const renew = () => this.paymentRepository.renewProcessingLock(paymentId, token);
		const timer = setInterval(() => {
			renew().catch((error) => console.error("[ProcessSuccessfulPayment] Lease renewal failed:", error.message));
		}, Math.max(10, Math.floor(this.leaseMs / 3)));

		return {
			token,
			stop: () => clearInterval(timer),
			// Asks the database, so a lease taken over by someone else is caught.
			assertOwned: async () => {
				if (!(await renew())) throw new ConflictError("Lost the payment processing lock", "PAYMENT_IN_PROGRESS");
			}
		};
	}

	async _apply(payment, gatewayData, lease) {
		// Applying an already successful payment must not move its reporting date.
		const processedAt = payment.isSuccessful() ? payment.processedAt : null;
		payment.markSuccessful();
		if (processedAt) payment.processedAt = processedAt;
		const { authorization, customerEmail, ...rest } = gatewayData;
		payment.metadata = { ...payment.metadata, ...rest };

		if (authorization?.reusable && customerEmail) {
			await this.savedCardRepository?.upsertFromAuthorization(payment.userId, authorization, customerEmail)
				.catch((error) => console.error("[ProcessSuccessfulPayment] Saving card failed:", error.message));
		}
		payment.paymentChannel = CHANNEL_MAP[gatewayData.channel] ?? payment.paymentChannel;

		const plan = await this.planRepository.findByIdOrNull(payment.planId);
		const subscription = await this.accountSubscriptionLock.run(payment.accountId, (accountLock) =>
			this._saveSubscription(payment, plan, lease, accountLock)
		);

		// From here on the customer has the time, so callers must not refund it.
		try {
			payment.attachSubscription(subscription.id);
			payment.markBusinessProcessed();
			if (!(await this.paymentRepository.completeProcessing(payment.id, lease.token, payment))) {
				throw new ConflictError("Lost the payment processing lock", "PAYMENT_IN_PROGRESS");
			}
			return await this._finish(subscription, payment, plan);
		} catch (error) {
			error.subscriptionApplied = true;
			throw error;
		}
	}

	async _finish(subscription, payment, plan) {
		const account = await this.accountRepository.findById(payment.accountId);
		const provisioning = await this._provision(subscription, account, payment);

		await this.auditService?.log({
			actorId: null, actorType: "system", action: "PAYMENT_PROCESSED", entity: "Payment", entityId: payment.id,
			newValue: { subscriptionId: subscription.id, provisioning: provisioning.status }
		});

		this.createNotification?.execute({
			actorId: null, type: NOTIFICATION_TYPES.PAYMENT_RECEIVED, title: payment.metadata?.autoRenew ? "Your plan was renewed" : "Payment received",
			message: payment.metadata?.autoRenew
				? `Your ${plan.name} plan was renewed automatically for ${payment.currency} ${payment.totalAmount}. It now runs until ${new Date(subscription.expiresAt).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" })}.`
				: `Your payment of ${payment.currency} ${payment.totalAmount} was successful.`,
			userIds: [payment.userId], accountId: payment.accountId, entityType: "Payment", entityId: payment.id
		}).catch((error) => console.error("[ProcessSuccessfulPayment] Notification failed:", error.message));

		return { alreadyProcessed: false, payment, subscription, provisioning };
	}
	// Retries if the record changed underneath (cancel, force expire, expiry job).
	// The payment ID is written with the validity, so it is never counted twice.
	async _saveSubscription(payment, plan, lease, accountLock) {
		for (let attempt = 0; attempt < 3; attempt++) {
			const applied = await this.subscriptionRepository.findByAppliedPayment(payment.id);
			if (applied) return applied;

			await lease?.assertOwned();
			await accountLock?.assertHeld();
			const subscription = await this.subscriptionRepository.findCurrentByAccountId(payment.accountId);

			if (!subscription) {
				const fresh = new Subscription({
					accountId: payment.accountId, userId: payment.userId, planId: payment.planId,
					status: SUBSCRIPTION_STATUSES.PENDING, cycles: payment.cycles, totalAmount: payment.totalAmount,
					planSnapshot: plan.toSnapshot()
				});
				this._applyToSubscription(fresh, payment, plan);
				return this.subscriptionRepository.createWithPayment(fresh, payment.id);
			}

			const previous = { status: subscription.status, expiresAt: subscription.expiresAt, graceEndsAt: subscription.graceEndsAt };
			this._applyToSubscription(subscription, payment, plan);
			const saved = await this.subscriptionRepository.updateIfUnchanged(subscription.id, previous, subscription, { appliedPaymentId: payment.id });
			if (saved) return saved;
		}
		throw new ConflictError("The subscription kept changing while this payment was applied", "SUBSCRIPTION_CHANGED");
	}

	_applyToSubscription(subscription, payment, plan) {
		const paymentInfo = { paymentId: payment.id, paymentAmount: payment.totalAmount, paymentDate: payment.processedAt };

		if (payment.actionType === PAYMENT_ACTIONS.UPGRADE) {
			subscription.upgradeNow(plan.id, plan.toSnapshot(), { cycles: payment.cycles, ...paymentInfo });
		} else if (payment.actionType === PAYMENT_ACTIONS.RENEWAL && subscription.status !== SUBSCRIPTION_STATUSES.PENDING) {
			const bonusDays = plan.getBonusDaysForCycle(subscription.cycles + payment.cycles);
			subscription.renew({ cycles: payment.cycles, bonusDays, ...paymentInfo });
		} else {
			subscription.activate({ ...paymentInfo, startedAt: payment.metadata?.startDate ?? null });
		}
	}

	async _provision(subscription, account, payment) {
		const device = payment.metadata?.provisioning ?? {};

		if (account?.serviceType === SERVICE_TYPES.HOTSPOT && device.routerId && device.macAddress && this.confirmHotspot) {
			const result = await this.confirmHotspot.execute({ subscription, metadata: device });
			return result?.provisionResult?.provisioning ?? { status: "failed", error: "Could not queue provisioning" };
		}

		return (await this.networkService.activate(subscription, {})).provisioning;
	}
}