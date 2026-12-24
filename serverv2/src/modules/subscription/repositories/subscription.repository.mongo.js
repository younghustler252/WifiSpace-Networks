// repositories/subscription.repository.mongo.js
import { BaseRepository } from "../../../infrastructure/repositories/base.repository.js";
import SubscriptionModel from "../database/subscription.model.js";
import { SubscriptionMapper } from "../mappers/subscription.mapper.js";
import { SUBSCRIPTION_STATUSES, SUBSCRIPTION_ERROR_CODES } from "../domain/subscription.enum.js";
import { ConflictError } from "../../../shared/errors/domain.errors.js";

export class SubscriptionRepositoryMongo extends BaseRepository {
	constructor() {
		super(SubscriptionModel, SubscriptionMapper);
	}

	async findCurrentByAccountId(accountId) {
		const doc = await this.model
			.findOne({ accountId, status: { $in: [SUBSCRIPTION_STATUSES.PENDING, SUBSCRIPTION_STATUSES.ACTIVE] } })
			.sort({ createdAt: -1 })
			.lean();
		return this.mapOne(doc);
	}

	async findByAccountId(accountId) {
		const docs = await this.model.find({ accountId }).sort({ createdAt: -1 }).lean();
		return this.mapArray(docs);
	}

	async findByUserId(userId) {
		const docs = await this.model.find({ userId }).sort({ createdAt: -1 }).lean();
		return this.mapArray(docs);
	}

	async findDueForExpiry(now = new Date()) {
		const docs = await this.model.find({
			status: SUBSCRIPTION_STATUSES.ACTIVE,
			$or: [{ graceEndsAt: { $lte: now } }, { graceEndsAt: null, expiresAt: { $lte: now } }]
		}).lean();
		return this.mapArray(docs);
	}

	async findDueForAutoRenewal({ now = new Date(), leadMs = 0, userId = null } = {}) {
		const filter = {
			autoRenewEnabled: true, status: SUBSCRIPTION_STATUSES.ACTIVE, expiresAt: { $lte: new Date(now.getTime() + leadMs) }
		};
		if (userId) filter.userId = userId;
		const docs = await this.model.find(filter).lean();
		return this.mapArray(docs);
	}

	async claimAutoRenewAttempt(id, { now = new Date(), throttleMs }) {
		const doc = await this.model.findOneAndUpdate(
			{
				_id: id, autoRenewEnabled: true, status: SUBSCRIPTION_STATUSES.ACTIVE,
				$or: [{ lastAutoRenewAttemptAt: null }, { lastAutoRenewAttemptAt: { $lte: new Date(now.getTime() - throttleMs) } }]
			},
			{ $set: { lastAutoRenewAttemptAt: now }, $inc: { autoRenewAttempts: 1 } },
			{ new: true }
		).lean();
		return this.mapOne(doc);
	}

	// Canceled is final: a writer holding an older copy cannot reopen the record.
	async update(id, entityOrData) {
		const persistence = SubscriptionMapper.toPersistence(entityOrData);
		const reopens = persistence.status && persistence.status !== SUBSCRIPTION_STATUSES.CANCELED;
		const filter = reopens ? { _id: id, status: { $ne: SUBSCRIPTION_STATUSES.CANCELED } } : { _id: id };
		const updated = await this.model.findOneAndUpdate(filter, persistence, { new: true });

		if (!updated && reopens && (await this.model.exists({ _id: id, status: SUBSCRIPTION_STATUSES.CANCELED }))) {
			throw new ConflictError("This subscription has been canceled", SUBSCRIPTION_ERROR_CODES.SUBSCRIPTION_CANCELED);
		}
		return this.findById(id);
	}

	// Writes only if nobody has changed the status or dates since they were
	// read. Returns null otherwise.
	async updateIfUnchanged(id, previous, entity, { appliedPaymentId = null } = {}) {
		const filter = { _id: id, status: previous.status, expiresAt: previous.expiresAt ?? null, graceEndsAt: previous.graceEndsAt ?? null };
		const changes = SubscriptionMapper.toPersistence(entity);
		if (appliedPaymentId) {
			filter.appliedPaymentIds = { $ne: appliedPaymentId };
			changes.$addToSet = { appliedPaymentIds: appliedPaymentId };
		}
		const doc = await this.model.findOneAndUpdate(
			filter,
			changes,
			{ new: true, runValidators: true }
		).lean();
		return this.mapOne(doc);
	}

	async createWithPayment(entity, paymentId) {
		const doc = await this.model.create({ ...SubscriptionMapper.toPersistence(entity), appliedPaymentIds: [paymentId] });
		return this.findById(doc._id.toString());
	}

	// lastPaymentId covers payments applied before the list existed.
	async findByAppliedPayment(paymentId) {
		const doc = await this.model.findOne({ $or: [{ appliedPaymentIds: paymentId }, { lastPaymentId: paymentId }] }).lean();
		return this.mapOne(doc);
	}

	async cancelIfUnchanged(subscription, previous, disconnection) {
		const doc = await this.model.findOneAndUpdate(
			{ _id: subscription.id, status: previous.status, expiresAt: previous.expiresAt },
			{ ...SubscriptionMapper.toPersistence(subscription), disconnection },
			{ new: true, runValidators: true }
		).lean();
		return this.mapOne(doc);
	}

	// Ignored unless requestId is still the latest, so an old job cannot
	// overwrite the result of a newer retry.
	async recordDisconnection(id, requestId, { status, reason, routers, completedAt }) {
		const set = { "disconnection.status": status, "disconnection.reason": reason, "disconnection.completedAt": completedAt };
		if (routers) set["disconnection.routers"] = routers;
		const doc = await this.model.findOneAndUpdate(
			{ _id: id, "disconnection.requestId": requestId }, { $set: set }, { new: true, runValidators: true }
		).lean();
		return this.mapOne(doc);
	}

	async restartDisconnection(id, previousRequestId, disconnection) {
		const doc = await this.model.findOneAndUpdate(
			{ _id: id, status: SUBSCRIPTION_STATUSES.CANCELED, "disconnection.requestId": previousRequestId },
			{ $set: { disconnection } },
			{ new: true, runValidators: true }
		).lean();
		return this.mapOne(doc);
	}

	// add to subscription.repository.mongo.js
	async findAllActive() {
		const docs = await this.model.find({ status: "active" }).lean();
		return this.mapArray(docs);
	}
}