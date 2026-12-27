import { AsyncLocalStorage } from "async_hooks";

// Carries the current account lock's checks down to the router client, so they
// run right before each command is sent. Reads are always allowed.
export const lockContext = new AsyncLocalStorage();

const ENABLING_COMMANDS = ["/ip/hotspot/user/add", "/ppp/secret/add", "/ip/hotspot/active/login"];

// Returns the check to run before sending a command, or null if none applies.
export function routerGuard(command, params = []) {
	const store = lockContext.getStore();
	if (!store || String(command).endsWith("/print")) return null;

	const enables = ENABLING_COMMANDS.includes(command) || params.includes("=disabled=no");
	return async () => {
		await store.assertHeld?.();
		if (enables) await store.assertMayEnable?.();
	};
}
