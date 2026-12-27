import { successResponse, paginatedResponse } from "../../../shared/utils/api-response.js";
import { userHasPermission } from "../../../shared/utils/permissions.js";
import { PERMISSION } from "../../../shared/constants/permissions.js";
import { ForbiddenError } from "../../../shared/errors/domain.errors.js";

export class AdminController {
	constructor({
		getAccountById, getAllAccounts, createAccount, approveAccount, rejectAccount,
		suspendAccount, pauseAccount, resumeAccount, terminateAccount, transferAccount, syncIpoeToRouter, adoptIpoeAccount, deleteAccount,
		changeWsnId, getRouterCredentials, setRouterPassword, changeAccessMethod, updateAccount, reconcileIpoeAccounts
	}) {
		this.updateAccountUseCase = updateAccount;
		this.reconcileIpoeAccountsUseCase = reconcileIpoeAccounts;
		this.changeAccessMethodUseCase = changeAccessMethod;
		this.changeWsnIdUseCase = changeWsnId;
		this.getRouterCredentialsUseCase = getRouterCredentials;
		this.setRouterPasswordUseCase = setRouterPassword;
		this.getAccountByIdUseCase = getAccountById;
		this.getAllAccountsUseCase = getAllAccounts;
		this.createAccountUseCase = createAccount;
		this.approveAccountUseCase = approveAccount;
		this.rejectAccountUseCase = rejectAccount;
		this.suspendAccountUseCase = suspendAccount;
		this.pauseAccountUseCase = pauseAccount;
		this.resumeAccountUseCase = resumeAccount;
		this.terminateAccountUseCase = terminateAccount;
		this.transferAccountUseCase = transferAccount;
		this.syncIpoeToRouterUseCase = syncIpoeToRouter;
		this.adoptIpoeAccountUseCase = adoptIpoeAccount;
		this.deleteAccountUseCase = deleteAccount;
	}

	getAccountById = async (req, res) => {
		const { account, router, subscription } = await this.getAccountByIdUseCase.execute({ accountId: req.params.id });

		return successResponse({
			res,
			data: {
				account: account.toJSON(),
				router: router?.toJSON() ?? null,
				subscription: subscription?.toJSON() ?? null,
			},
			message: "Account fetched successfully",
		});
	};


	getAllAccounts = async (req, res) => {
		const { data, meta } = await this.getAllAccountsUseCase.execute({ ...req.query });
		return paginatedResponse({ res, data: data.map((a) => a.toJSON()), meta, message: "Accounts fetched successfully" });
	};

	createAccount = async (req, res) => {
		const { account, routerCredentials } = await this.createAccountUseCase.execute({ actorId: req.user.id, ...req.body, ip: req.ip });
		return successResponse({ res, data: { ...account.toJSON(), routerCredentials }, message: "Account created successfully", statusCode: 201 });
	};

	changeWsnId = async (req, res) => {
		const force = req.body.force === true && req.user.role === "superadmin";
		if (req.body.force === true && !force) {
			return res.status(403).json({ success: false, code: "FORBIDDEN", message: "Only a superadmin can force a WSN ID change" });
		}

		const { account, warning } = await this.changeWsnIdUseCase.execute({ actorId: req.user.id, accountId: req.params.id, wsnId: req.body.wsnId, force, ip: req.ip });
		return successResponse({ res, data: { account: account.toJSON(), warning }, message: "WSN ID updated successfully" });
	};

	getRouterCredentials = async (req, res) => {
		const credentials = await this.getRouterCredentialsUseCase.execute({ actorId: req.user.id, accountId: req.params.id, ip: req.ip });
		return successResponse({ res, data: credentials, message: "Router credentials fetched successfully" });
	};

	setRouterPassword = async (req, res) => {
		const result = await this.setRouterPasswordUseCase.execute({ actorId: req.user.id, accountId: req.params.id, password: req.body.password, ip: req.ip });
		return successResponse({ res, data: result, message: result.generated ? "Router password generated" : "Router password updated" });
	};

	updateAccount = async (req, res) => {
		const result = await this.updateAccountUseCase.execute({ actorId: req.user.id, accountId: req.params.id, ...req.body, ip: req.ip });
		return successResponse({
			res,
			data: { account: result.account.toJSON(), provisioning: result.provisioning },
			message: result.provisioning.status === "pending" ? "Account updated. The router change is running." : "Account updated"
		});
	};

	reconcileIpoeAccounts = async (req, res) => {
		const result = await this.reconcileIpoeAccountsUseCase.execute({ ...req.body });
		return successResponse({ res, data: result, message: result.summary.mode === "applied" ? "IPoE accounts synced from the routers" : "Preview ready. Nothing was changed." });
	};

	reconcileOneIpoeAccount = async (req, res) => {
		const result = await this.reconcileIpoeAccountsUseCase.execute({ ...req.body, accountId: req.params.id });
		return successResponse({ res, data: result, message: result.summary.mode === "applied" ? "Account synced from the router" : "Preview ready. Nothing was changed." });
	};

	changeAccessMethod = async (req, res) => {
		const result = await this.changeAccessMethodUseCase.execute({ actorId: req.user.id, accountId: req.params.id, ...req.body, ip: req.ip });
		return successResponse({
			res,
			data: { account: result.account.toJSON(), routerCredentials: result.routerCredentials, provisioning: result.provisioning },
			message: "Access method changed"
		});
	};

	approveAccount = async (req, res) => {
		const account = await this.approveAccountUseCase.execute({ actorId: req.user.id, accountId: req.params.id, ...req.body, ip: req.ip });
		return successResponse({ res, data: account.toJSON(), message: "Account approved successfully" });
	};

	rejectAccount = async (req, res) => {
		const account = await this.rejectAccountUseCase.execute({ actorId: req.user.id, accountId: req.params.id, ...req.body, ip: req.ip });
		return successResponse({ res, data: account.toJSON(), message: "Account rejected successfully" });
	};

	suspendAccount = async (req, res) => {
		const account = await this.suspendAccountUseCase.execute({ actorId: req.user.id, accountId: req.params.id, ...req.body, ip: req.ip });
		return successResponse({ res, data: account.toJSON(), message: "Account suspended successfully" });
	};

	pauseAccount = async (req, res) => {
		const account = await this.pauseAccountUseCase.execute({ actorId: req.user.id, accountId: req.params.id, ...req.body, ip: req.ip });
		return successResponse({ res, data: account.toJSON(), message: "Account paused successfully" });
	};

	resumeAccount = async (req, res) => {
		const account = await this.resumeAccountUseCase.execute({ actorId: req.user.id, accountId: req.params.id, ip: req.ip });
		return successResponse({ res, data: account.toJSON(), message: "Account resumed successfully" });
	};

	terminateAccount = async (req, res) => {
		// Ending a live subscription this way needs the same right as canceling it.
		if (req.body?.confirmEndActiveSubscription && !userHasPermission(req.user, PERMISSION.SUBSCRIPTION.CANCEL)) {
			throw new ForbiddenError("Only a user who can cancel subscriptions may end an active one by terminating the account");
		}
		const account = await this.terminateAccountUseCase.execute({ actorId: req.user.id, accountId: req.params.id, ...req.body, ip: req.ip });
		return successResponse({ res, data: account.toJSON(), message: "Account terminated successfully" });
	};

	transferAccount = async (req, res) => {
		const account = await this.transferAccountUseCase.execute({ actorId: req.user.id, accountId: req.params.id, ...req.body, ip: req.ip });
		return successResponse({ res, data: account.toJSON(), message: "Account transferred successfully" });
	};

	adoptIpoeAccount = async (req, res) => {
		const result = await this.adoptIpoeAccountUseCase.execute({ actorId: req.user.id, ...req.body, ip: req.ip });
		return successResponse({ res, data: { user: result.user.toJSON(), account: result.account.toJSON(), subscription: result.subscription.toJSON() }, message: "IPoE account adopted successfully", statusCode: 201 });
	};

	syncIpoeToRouter = async (req, res) => {
		const result = await this.syncIpoeToRouterUseCase.execute({ actorId: req.user.id, accountId: req.params.id, ip: req.ip });
		return successResponse({ res, data: result, message: result.success ? "Synced to router successfully" : "Sync attempted, see result for details" });
	};

	deleteAccount = async (req, res) => {
		const result = await this.deleteAccountUseCase.execute({
			actorId: req.user.id, accountId: req.params.id, manualRouterCheck: req.body?.manualRouterCheck === true,
			confirmEndActiveSubscription: req.body?.confirmEndActiveSubscription === true, ip: req.ip
		});
		return successResponse({ res, message: result.message });
	};
}