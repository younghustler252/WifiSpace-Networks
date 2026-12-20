import { PERMISSION } from "../constants/permissions.js";

export const userHasPermission = (user, permission) => {
	const granted = user?.permissions;
	if (!Array.isArray(granted)) return false;
	return granted.includes(permission) || granted.includes(PERMISSION.USER.FULL_ACCESS);
};
