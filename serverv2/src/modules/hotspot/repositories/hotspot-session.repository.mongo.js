import { BaseRepository } from "../../../infrastructure/repositories/base.repository.js";
import { HotspotSessionModel } from "../database/hotspot-session.model.js";
import { HotspotSessionMapper } from "../mappers/hotspot-session.mapper.js";


const ROUTER_POPULATE = { path: "routerId", select: "name code location" };

export class HotspotSessionRepositoryMongo extends BaseRepository {
	constructor() {
		super(HotspotSessionModel, HotspotSessionMapper);
	}

	async findById(id) {
		return super.findById(id, { populates: [ROUTER_POPULATE] });
	}

	async findByMac(macAddress) {
		return this.findOne({ filter: { macAddress: macAddress.toUpperCase().trim() } });
	}
	async revokeByMac(macAddress) {
		await this.model.updateOne({ macAddress: macAddress.toUpperCase().trim() }, { $set: { status: "revoked", trustedDevice: false } });
	}

	async update(id, entityOrData) {
		const persistence = HotspotSessionMapper.toPersistence(entityOrData);
		await this.model.findByIdAndUpdate(id, persistence, { new: true });
		return this.findById(id);
	}

	async upsertByMac(macAddress, entity) {
		const persistence = HotspotSessionMapper.toPersistence(entity);
		const doc = await this.model.findOneAndUpdate(
			{ macAddress: macAddress.toUpperCase().trim() },
			{ $set: persistence },
			{ upsert: true, new: true, setDefaultsOnInsert: true }
		);
		return this.mapOne(doc);
	}

	async findRouterIdsByAccount(accountId) {
		return (await this.model.distinct("routerId", { accountId })).map(String);
	}

	async findByAccountAndRouter(accountId, routerId) {
		return this.findOne({ filter: { accountId, routerId } });
	}

	async paginate(opts = {}) {
		return super.paginate({ ...opts, populates: [ROUTER_POPULATE] });
	}
}
