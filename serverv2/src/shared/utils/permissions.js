import { PERMISSION } from "../constants/permissions.js";
import { USER_ROLE } from "../../modules/user/domain/user.enum.js";

export const userHasPermission = (user, permission) => {
	const granted = user?.permissions;
	if (!Array.isArray(granted)) return false;
	if (user.role !== USER_ROLE.STAFF && user.role !== USER_ROLE.SUPERADMIN) return false;
	if (granted.includes(permission)) return true;
	return user.role === USER_ROLE.SUPERADMIN && granted.includes(PERMISSION.USER.FULL_ACCESS);
};
