import { AsyncLocalStorage } from "async_hooks";

// Carries the current account lock's check down to the router client, so no
// write can be sent after the lock is lost. Reads are always allowed.
export const lockContext = new AsyncLocalStorage();

export const isRouterWrite = (command) => !String(command).endsWith("/print");
