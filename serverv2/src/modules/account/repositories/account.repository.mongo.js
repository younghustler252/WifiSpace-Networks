import crypto from "crypto";
import { BaseRepository } from "../../../infrastructure/repositories/base.repository.js";
import AccountModel from "../database/account.model.js";
import { PppoeAccountModel } from "../database/pppoe-account.model.js";
import { HotspotAccountModel } from "../database/hotspot-account.model.js";
import CounterModel from "../database/counter.model.js";

import { AccountMapper } from "../mappers/account.mapper.js";
import { SERVICE_TYPES } from "../domain/account.enum.js";

const USER_POPULATE = { path: "userId", select: "firstName lastName email avatar phone address" };
const NOT_DELETED = { deletedAt: null };

const MODEL_BY_TYPE = {
	[SERVICE_TYPES.PPPOE]: PppoeAccountModel,
	[SERVICE_TYPES.HOTSPOT]: HotspotAccountModel
};

export class AccountRepositoryMongo extends BaseRepository {
	constructor({ credentialCipherService }) {
		super(AccountModel, AccountMapper);
		this.credentialCipherService = credentialCipherService;
	}

	_modelFor(serviceType) {
		const model = MODEL_BY_TYPE[serviceType];
		if (!model) throw new Error(`Unknown service type: ${serviceType}`);
		return model;
	}

	async create(accountEntity) {
		if (!accountEntity.wsnId) {
			const prefix = accountEntity.serviceType === SERVICE_TYPES.HOTSPOT ? "HS" : "WSN";
			accountEntity.wsnId = await this.generateAvailableWsnId(prefix);
		}

		const persistence = AccountMapper.toPersistence(accountEntity);

		if (persistence.routerPassword) {
			persistence.routerPasswordEncrypted = this.credentialCipherService.encrypt(persistence.routerPassword);
			delete persistence.routerPassword;
		}

		const Model = this._modelFor(accountEntity.serviceType);
		const created = await Model.create(persistence);

		return this.findById(created._id);
	}

	async findById(id, { includeDeleted = false } = {}) {
		const doc = await this.model
			.findOne({ _id: id, ...(includeDeleted ? {} : NOT_DELETED) })
			.populate(USER_POPULATE)
			.lean();

		return this.mapOne(doc);
	}

	async paginate(opts = {}) {
		const { filter = {}, includeDeleted = false, ...rest } = opts;
		return super.paginate({
			...rest,
			filter: { ...filter, ...(includeDeleted ? {} : NOT_DELETED) },
			populates: [USER_POPULATE]
		});
	}

	async findOne(filters, { includeDeleted = false } = {}) {
		return super.findOne({
			filter: { ...filters, ...(includeDeleted ? {} : NOT_DELETED) },
			populates: [USER_POPULATE]
		});
	}

	async findByWsnId(wsnId) {
		return super.findOne({ filter: { wsnId, ...NOT_DELETED }, populates: [USER_POPULATE] });
	}

	async findByUserId(userId) {
		const docs = await this.model.find({ userId, ...NOT_DELETED }).populate(USER_POPULATE).lean();
		return this.mapArray(docs);
	}

	async findByMac(macAddress) {
		const normalized = macAddress.toUpperCase().trim();
		const doc = await this.model
			.findOne({ "devices.macAddress": normalized, serviceType: SERVICE_TYPES.HOTSPOT, ...NOT_DELETED })
			.populate(USER_POPULATE)
			.lean();
		return this.mapOne(doc);
	}

	async update(id, entityOrData) {
		const existing = await this.model
			.findById(id)
			.select("serviceType")
			.lean();

		if (!existing) return null;

		const source = entityOrData.serviceType
			? entityOrData
			: {
					...entityOrData,
					serviceType: existing.serviceType
				};

		const persistence = AccountMapper.toPersistence(source);

		if (persistence.routerPassword) {
			persistence.routerPasswordEncrypted =
				this.credentialCipherService.encrypt(persistence.routerPassword);

			delete persistence.routerPassword;
		}

		const Model = this._modelFor(existing.serviceType);

		await Model.findByIdAndUpdate(
			id,
			persistence,
			{
				returnDocument: "after"
			}
		);

		return this.findById(id, { includeDeleted: true });
	}

	async findRouterCredentials(id) {
		const base = await this.model.findById(id).select("serviceType").lean();
		if (!base) return null;

		const doc = await this._modelFor(base.serviceType).findById(id).select("+routerPasswordEncrypted").lean();
		if (!doc?.routerPasswordEncrypted) return null;

		return {
			id: doc._id.toString(),
			routerId: doc.routerId?.toString() ?? null,
			routerProfile: doc.routerProfile ?? null,
			routerPassword: this.credentialCipherService.decrypt(doc.routerPasswordEncrypted)
		};
	}

	async ensureRouterCredentials(id) {
		const existing = await this.findRouterCredentials(id);
		if (existing) return existing;

		const base = await this.model.findById(id).select("serviceType").lean();
		if (!base) return null;

		const model = this._modelFor(base.serviceType);
		const generated = crypto.randomBytes(9).toString("base64url");

		await model.updateOne(
			{ _id: id, routerPasswordEncrypted: null },
			{ $set: { routerPasswordEncrypted: this.credentialCipherService.encrypt(generated) } }
		);

		const stored = await this.findRouterCredentials(id);
		if (!stored) {
			throw new Error(`Router credentials could not be saved for ${base.serviceType} account ${id}. Check that the ${base.serviceType} account model declares routerPasswordEncrypted`);
		}

		return stored;
	}

	async wsnIdExists(wsnId, { excludeId = null } = {}) {
		const escaped = String(wsnId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const filter = { wsnId: new RegExp(`^${escaped}$`, "i") };
		if (excludeId) filter._id = { $ne: excludeId };

		return Boolean(await this.model.exists(filter));
	}

	async setWsnId(id, wsnId) {
		await this.model.updateOne({ _id: id }, { $set: { wsnId } });
	}

	async setRouterPassword(id, password) {
		const base = await this.model.findById(id).select("serviceType").lean();
		if (!base) return null;

		await this._modelFor(base.serviceType).updateOne(
			{ _id: id },
			{ $set: { routerPasswordEncrypted: this.credentialCipherService.encrypt(password) } }
		);

		const stored = await this.findRouterCredentials(id);
		if (stored?.routerPassword !== password) {
			throw new Error(`Router password could not be saved for ${base.serviceType} account ${id}`);
		}

		return stored;
	}

	async generateAvailableWsnId(prefix = "WSN") {
		const floor = Number(process.env.WSN_ID_START || 0);
		if (floor > 1) {
			await CounterModel.updateOne({ _id: `wsnId_${prefix}` }, { $max: { sequence_value: floor - 1 } }, { upsert: true });
		}

		for (let attempt = 0; attempt < 1000; attempt++) {
			const candidate = await this.generateWsnId(prefix);
			if (!(await this.wsnIdExists(candidate))) return candidate;
		}

		throw new Error(`Could not find a free ${prefix} ID after 1000 attempts`);
	}

	async generateWsnId(prefix = "WSN") {
		const counter = await CounterModel.findOneAndUpdate(
			{ _id: `wsnId_${prefix}` },
			{ $inc: { sequence_value: 1 } },
			{ returnDocument: "after", upsert: true }
		);
		return `${prefix}${String(counter.sequence_value).padStart(4, "0")}`;
	}

	async countAllAccounts() {
		return this.count(NOT_DELETED);
	}

	// account/repositories/account.repository.mongo.js (add)
	async findAllByServiceType(serviceType) {
		const docs = await this.model.find({ serviceType, ...NOT_DELETED }).lean();
		const accounts = [];

		for (const doc of docs) {
			try {
				accounts.push(this.mapOne(doc));
			} catch (error) {
				console.error(`[AccountRepository] Skipping unreadable account ${doc._id}:`, error.message);
			}
		}

		return accounts;
	}

	async getDashboardStats() {
		const [stats] = await this.model.aggregate([
			{ $match: NOT_DELETED },
			{
				$group: {
					_id: null,
					total: { $sum: 1 },
					pending: { $sum: { $cond: [{ $eq: ["$approvalStatus", "pending"] }, 1, 0] } },
					approved: { $sum: { $cond: [{ $eq: ["$approvalStatus", "approved"] }, 1, 0] } },
					rejected: { $sum: { $cond: [{ $eq: ["$approvalStatus", "rejected"] }, 1, 0] } },
					pppoe: { $sum: { $cond: [{ $eq: ["$serviceType", "pppoe"] }, 1, 0] } },
					hotspot: { $sum: { $cond: [{ $eq: ["$serviceType", "hotspot"] }, 1, 0] } },
					personal: { $sum: { $cond: [{ $eq: ["$accountType", "personal"] }, 1, 0] } },
					business: { $sum: { $cond: [{ $eq: ["$accountType", "business"] }, 1, 0] } }
				}
			}
		]);

		return stats || { total: 0, pending: 0, approved: 0, rejected: 0, pppoe: 0, hotspot: 0, personal: 0, business: 0 };
	}

	// The stored value, even where the account type does not map it (hotspot
	// records can carry one from older data).
	// With ifAttemptId, a result is saved only if no newer attempt has started.
	async recordRouterAccess(accountId, routerAccess, { ifAttemptId = null } = {}) {
		const filter = ifAttemptId ? { _id: accountId, "routerAccess.attemptId": ifAttemptId } : { _id: accountId };
		await this.model.updateOne(filter, { $set: { routerAccess } });
	}

	async findOtherActiveIdsByWsnId(wsnId, accountId) {
		const docs = await this.model.find({ wsnId, _id: { $ne: accountId }, status: "active" }).select("_id").lean();
		return docs.map((d) => String(d._id));
	}

	async findStoredRouterId(accountId) {
		const doc = await this.model.findById(accountId).lean();
		return doc?.routerId ? String(doc.routerId) : null;
	}
}
