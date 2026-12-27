// repositories/subscription.repository.mongo.js
import { BaseRepository } from "../../../infrastructure/repositories/base.repository.js";
import SubscriptionModel from "../database/subscription.model.js";
import { SubscriptionMapper } from "../mappers/subscription.mapper.js";
import { SUBSCRIPTION_STATUSES, SUBSCRIPTION_ERROR_CODES, DISCONNECTION_STATUSES } from "../domain/subscription.enum.js";
import { ConflictError } from "../../../shared/errors/domain.errors.js";

const { PENDING, FAILED, MANUAL_REVIEW, RESTORE_FAILED } = DISCONNECTION_STATUSES;
const UNFINISHED_FINAL = [FAILED, MANUAL_REVIEW, RESTORE_FAILED];
const UNFINISHED = [PENDING, ...UNFINISHED_FINAL];

// Carried into a newer request: anything changed, or not yet settled.
export const unresolvedRouters = (routers = []) => routers.filter((r) => r.touched || !["disabled", "not_found", "restored"].includes(r.outcome));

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
		// The single sync badge follows the combined result, in the same guarded write.
		if (status === DISCONNECTION_STATUSES.SUCCEEDED) Object.assign(set, { mikrotikStatus: "synced", mikrotikError: null });
		if (UNFINISHED_FINAL.includes(status)) Object.assign(set, { mikrotikStatus: "failed", mikrotikError: reason });
		if (routers) set["disconnection.routers"] = routers;
		const doc = await this.model.findOneAndUpdate(
			{ _id: id, "disconnection.requestId": requestId }, { $set: set }, { new: true, runValidators: true }
		).lean();
		if (doc && status === DISCONNECTION_STATUSES.NOT_REQUIRED) {
			await this.model.updateOne({ _id: id, "disconnection.requestId": requestId, mikrotikStatus: "pending" }, { $set: { mikrotikStatus: "synced" } });
		}
		return this.mapOne(doc);
	}

	// Records a new disconnection request, replacing any earlier one so its job
	// becomes stale. Routers an unfinished request had changed are carried over.
	async requestDisconnection(id, request) {
		for (let attempt = 0; attempt < 3; attempt++) {
			const current = await this.model.findById(id).lean();
			if (!current) return null;
			const previous = current.disconnection ?? null;
			const routers = previous && UNFINISHED.includes(previous.status) ? unresolvedRouters(previous.routers) : [];
			const doc = await this.model.findOneAndUpdate(
				{ _id: id, "disconnection.requestId": previous?.requestId ?? null },
				{ $set: { disconnection: { ...request, originRequestId: request.requestId, routers }, mikrotikStatus: "pending", mikrotikError: null } },
				{ new: true, runValidators: true }
			).lean();
			if (doc) return this.mapOne(doc);
		}
		throw new Error("The disconnection record kept changing");
	}

	async restartDisconnection(id, previousRequestId, disconnection) {
		const doc = await this.model.findOneAndUpdate(
			{ _id: id, "disconnection.requestId": previousRequestId },
			{ $set: { disconnection, mikrotikStatus: "pending", mikrotikError: null } },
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