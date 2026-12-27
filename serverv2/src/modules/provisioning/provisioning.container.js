import { asClass } from "awilix";

import { NetworkExecutor } from "./services/network-executor.service.js";
import { NetworkService } from "./services/network.service.js";
import { RouterProvisioningRepositoryMongo } from "./repositories/router-provisioning.repository.mongo.js";
import { ProvisionSubscription } from "./usecases/provision-subscription.usecase.js";

import { MikrotikClient } from "../../infrastructure/networking/mikrotik/mikrotik.client.js";
import { AccountProvisioningLock } from "./services/account-lock.service.js";
import { DisconnectCanceledSubscription } from "./usecases/disconnect-canceled-subscription.usecase.js";
import { RouterAccessService } from "./services/router-access.service.js";
import { MikrotikManager } from "./mikrotik.manager.js";

import { HotspotService } from "./services/hotspot.service.js";
import { PppoeService } from "./services/pppoe.service.js";
import { IpoeService } from "./services/ipoe.service.js";
import { RouterService } from "./services/router.service.js";

export function registerProvisioning(container) {
	container.register({
		accountProvisioningLock: asClass(AccountProvisioningLock).singleton(),
		disconnectCanceledSubscription: asClass(DisconnectCanceledSubscription).scoped(),
		routerAccessService: asClass(RouterAccessService).scoped(),
		networkExecutor: asClass(NetworkExecutor).scoped(),
		networkService: asClass(NetworkService).scoped(),
		routerProvisioningRepository: asClass(RouterProvisioningRepositoryMongo).singleton(),
		provisionSubscription: asClass(ProvisionSubscription).scoped(),

		mikrotikClient: asClass(MikrotikClient).singleton(),
		hotspotService: asClass(HotspotService).singleton(),
		pppoeService: asClass(PppoeService).singleton(),
		ipoeService: asClass(IpoeService).singleton(),
		routerService: asClass(RouterService).singleton(),
		mikrotikManager: asClass(MikrotikManager).singleton()
	});
}
