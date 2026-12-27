import crypto from "crypto";
import { BaseRepository } from "../../../infrastructure/repositories/base.repository.js";
import PaymentModel from "../database/payment.model.js";
import { PaymentMapper } from "../mappers/payment.mapper.js";
import { PAYMENT_STATUSES, PAYMENT_ERROR_CODES, DUPLICATE_RECONCILIATION_STATUSES, DUPLICATE_RECONCILIATION_STATUS_LIST } from "../domain/payment.enum.js";
import { ConflictError } from "../../../shared/errors/domain.errors.js";


const ACCOUNT_POPULATE = { path: "accountId", select: "wsnId" };
const PLAN_POPULATE = { path: "planId", select: "name price speedRate" };
const USER_POPULATE = { path: "userId", select: "firstName lastName email phone" };

export const PROCESSING_LEASE_MS = 120000;

// Matches records with no lock, or one whose lease has run out.
const noLiveLock = (leaseMs = PROCESSING_LEASE_MS) => ({ $nor: [{ processingLockedAt: { $gte: new Date(Date.now() - leaseMs) } }] });

export class PaymentRepositoryMongo extends BaseRepository {
	constructor() {
		super(PaymentModel, PaymentMapper);
	}

	buildQuery(filters = {}) {
		const query = {};
		if (filters.accountId) query.accountId = filters.accountId;
		if (filters.accountIds) query.accountId = { $in: filters.accountIds };
		if (filters.subscriptionId) query.subscriptionId = filters.subscriptionId;
		if (filters.userId) query.userId = filters.userId;
		if (filters.status) query.status = filters.status;
		if (filters.gateway) query.gateway = filters.gateway;
		if (filters.paymentChannel) query.paymentChannel = filters.paymentChannel;
		if (filters.actionType) query.actionType = filters.actionType;
		if (filters.businessProcessed !== undefined) query.businessProcessed = filters.businessProcessed;
		if (typeof filters.duplicateReconciliationStatus === "string" && DUPLICATE_RECONCILIATION_STATUS_LIST.includes(filters.duplicateReconciliationStatus)) {
			query.duplicateReconciliationStatus = filters.duplicateReconciliationStatus;
		}
		if (filters.startDate || filters.endDate) {
			query.createdAt = {};
			if (filters.startDate) query.createdAt.$gte = filters.startDate;
			if (filters.endDate) query.createdAt.$lte = filters.endDate;
		}
		return query;
	}

	async findById(id) {
		return super.findById(id, { populates: [ACCOUNT_POPULATE, PLAN_POPULATE, USER_POPULATE] });
	}

	async findByGatewayReference(gatewayReference) {
		return this.findOne({ filter: { gatewayReference } });
	}

	async findByIdempotencyKey(idempotencyKey) {
		return this.findOne({ filter: { idempotencyKey } });
	}

	async findByUser(userId, { includeDuplicates = false } = {}) {
		const filter = includeDuplicates ? { userId } : { userId, status: { $ne: PAYMENT_STATUSES.DUPLICATE } };
		const docs = await this.model.find(filter).sort({ paymentDate: -1 }).populate(ACCOUNT_POPULATE).populate(PLAN_POPULATE).populate(USER_POPULATE).lean();
		return this.mapArray(docs);
	}

	async findByAccount(accountId, { includeDuplicates = false } = {}) {
		const filter = includeDuplicates ? { accountId } : { accountId, status: { $ne: PAYMENT_STATUSES.DUPLICATE } };
		const docs = await this.model.find(filter).sort({ paymentDate: -1 }).populate(ACCOUNT_POPULATE).populate(PLAN_POPULATE).populate(USER_POPULATE).lean();
		return this.mapArray(docs);
	}

	async paginate(opts = {}) {
		const { filter = {}, ...rest } = opts;
		return super.paginate({ ...rest, filter: this.buildQuery(filter), sort: rest.sort || { paymentDate: -1 }, populates: [ACCOUNT_POPULATE, PLAN_POPULATE, USER_POPULATE] });
	}

	async update(id, entityOrData) {
		const persistence = PaymentMapper.toPersistence(entityOrData);
		const filter = { _id: id, status: { $ne: PAYMENT_STATUSES.DUPLICATE } };
		// A stale copy must not fail or expire a payment that succeeded or is being applied.
		const failing = [PAYMENT_STATUSES.FAILED, PAYMENT_STATUSES.EXPIRED].includes(persistence.status);
		if (failing) filter.$nor = [...noLiveLock().$nor, { status: PAYMENT_STATUSES.SUCCESSFUL }];
		const updated = await this.model.findOneAndUpdate(filter, persistence, { runValidators: true, new: true });

		if (!updated && (await this.model.exists({ _id: id, status: PAYMENT_STATUSES.DUPLICATE }))) {
			throw new ConflictError("This payment has been marked as a duplicate and can no longer be changed", PAYMENT_ERROR_CODES.PAYMENT_MARKED_DUPLICATE);
		}

		if (!updated && failing && (await this.model.exists({ _id: id }))) {
			throw new ConflictError("This payment is being processed or has already succeeded", "PAYMENT_IN_PROGRESS");
		}

		return this.findById(id);
	}

	async claimForProcessing(id, leaseMs = PROCESSING_LEASE_MS) {
		const token = crypto.randomUUID();
		const doc = await this.model.findOneAndUpdate(
			{ _id: id, businessProcessed: false, status: { $ne: PAYMENT_STATUSES.DUPLICATE }, ...noLiveLock(leaseMs) },
			{ $set: { processingLockedAt: new Date(), processingLockToken: token } },
			{ returnDocument: "after" }
		);
		const payment = this.mapOne(doc);
		if (payment) payment.lockToken = token;
		return payment;
	}

	async renewProcessingLock(id, token) {
		const result = await this.model.updateOne(
			{ _id: id, processingLockToken: token, businessProcessed: false },
			{ $set: { processingLockedAt: new Date() } }
		);
		return result.matchedCount === 1;
	}

	async releaseProcessingLock(id, token) {
		if (!token) return;
		await this.model.updateOne(
			{ _id: id, status: { $ne: PAYMENT_STATUSES.DUPLICATE }, processingLockToken: token },
			{ $set: { processingLockedAt: null, processingLockToken: null } }
		);
	}

	// Saves the processed payment only for the current lock owner.
	async completeProcessing(id, token, payment) {
		const updated = await this.model.findOneAndUpdate(
			{ _id: id, status: { $ne: PAYMENT_STATUSES.DUPLICATE }, processingLockToken: token, businessProcessed: false },
			{ ...PaymentMapper.toPersistence(payment), processingLockedAt: null, processingLockToken: null },
			{ runValidators: true, new: true }
		);
		return updated ? this.findById(id) : null;
	}

	async delete(id) {
		if (!id || !this.isValidId(id)) return null;
		const doc = await this.model.findOneAndDelete({ _id: id, status: { $ne: PAYMENT_STATUSES.DUPLICATE } });
		return this.mapOne(doc);
	}

	async findStalePayments(cutoffDate) {
		const docs = await this.model.find({
			status: { $in: [PAYMENT_STATUSES.INITIATED, PAYMENT_STATUSES.PENDING] },
			gateway: { $nin: ["wallet", "cash"] },
			createdAt: { $lte: cutoffDate }
		}).lean();
		return this.mapArray(docs);
	}

	async findExpiredPendingPayments(cutoffDate) {
		const docs = await this.model.find({ status: PAYMENT_STATUSES.PENDING, createdAt: { $lte: cutoffDate } }).lean();
		return this.mapArray(docs);
	}

	async expirePayments(ids) {
		return this.model.updateMany({ _id: { $in: ids }, status: { $in: [PAYMENT_STATUSES.INITIATED, PAYMENT_STATUSES.PENDING] }, ...noLiveLock() }, { $set: { status: PAYMENT_STATUSES.EXPIRED, failedAt: new Date(), failureReason: "Payment session expired" } });
	}

	async deleteExpiredPayments(cutoffDate) {
		// fixed: original queried `expiredAt`, a field that doesn't exist anywhere in the schema —
		// expirePayments() above sets `failedAt`, so purge on that instead
		return this.model.deleteMany({ status: PAYMENT_STATUSES.EXPIRED, failedAt: { $lte: cutoffDate } });
	}

	async markAsDuplicate({ id, originalId, expectedStatus, expectedBusinessProcessed = false, reconciliationStatus = DUPLICATE_RECONCILIATION_STATUSES.NOT_REQUIRED, businessSnapshot = null, reason, actorId, markedAt = new Date() }) {
		const doc = await this.model.findOneAndUpdate(
			{
				_id: id,
				status: expectedStatus,
				...noLiveLock(),
				businessProcessed: expectedBusinessProcessed === true,
				$or: [{ duplicateOfPaymentId: null }, { duplicateOfPaymentId: { $exists: false } }]
			},
			{
				$set: {
					status: PAYMENT_STATUSES.DUPLICATE,
					duplicateOfPaymentId: originalId,
					duplicateReason: reason,
					duplicatePreviousStatus: expectedStatus,
					duplicateMarkedBy: actorId,
					duplicateMarkedAt: markedAt,
					duplicateReconciliationStatus: reconciliationStatus,
					duplicateBusinessSnapshot: businessSnapshot
				}
			},
			{ returnDocument: "after" }
		);
		return this.mapOne(doc);
	}

	async revertDuplicateClassification({ id, actorId, previousStatus }) {
		const doc = await this.model.findOneAndUpdate(
			{ _id: id, status: PAYMENT_STATUSES.DUPLICATE, duplicateMarkedBy: actorId },
			{
				$set: { status: previousStatus, duplicateOfPaymentId: null, duplicateReason: null, duplicatePreviousStatus: null, duplicateMarkedBy: null, duplicateMarkedAt: null, duplicateReconciliationStatus: null, duplicateBusinessSnapshot: null }
			},
			{ returnDocument: "after" }
		);
		return this.mapOne(doc);
	}

	async hasDuplicatesOf(originalId) {
		return Boolean(await this.model.exists({ duplicateOfPaymentId: originalId }));
	}

	async countAllPayments() { return this.count(); }
	async countSuccessfulPayments() { return this.count({ status: PAYMENT_STATUSES.SUCCESSFUL }); }

	// add to payment.repository.mongo.js
	async getRevenueStats() {
		const startOfMonth = new Date();
		startOfMonth.setDate(1);
		startOfMonth.setHours(0, 0, 0, 0);

		const [result] = await this.model.aggregate([
			{ $match: { status: "successful" } },
			{
				$group: {
					_id: null,
					totalRevenue: { $sum: "$amount.total" },
					revenueThisMonth: { $sum: { $cond: [{ $gte: ["$processedAt", startOfMonth] }, "$amount.total", 0] } }
				}
			}
		]);

		return result || { totalRevenue: 0, revenueThisMonth: 0 };
	}
}
