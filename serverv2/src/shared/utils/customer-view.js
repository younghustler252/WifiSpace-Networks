// Router disconnection records hold router names and raw router errors. They are
// for staff only, so customer-facing responses drop them.
export function customerView(entity) {
	if (!entity) return entity;
	const { disconnection, routerAccess, ...visible } = entity.toJSON?.() ?? entity;
	return visible;
}
