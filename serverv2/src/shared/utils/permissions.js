import { PERMISSION } from "../constants/permissions.js";
import { USER_ROLE } from "../../modules/user/domain/user.enum.js";

const SUPERADMIN_ONLY = new Set([PERMISSION.PAYMENT.MARK_DUPLICATE, PERMISSION.SUBSCRIPTION.CANCEL]);

export const userHasPermission = (user, permission) => {
	const granted = user?.permissions;
	if (!Array.isArray(granted)) return false;
	if (user.role !== USER_ROLE.STAFF && user.role !== USER_ROLE.SUPERADMIN) return false;
	if (SUPERADMIN_ONLY.has(permission) && user.role !== USER_ROLE.SUPERADMIN) return false;
	if (granted.includes(permission)) return true;
	return user.role === USER_ROLE.SUPERADMIN && granted.includes(PERMISSION.USER.FULL_ACCESS);
};
