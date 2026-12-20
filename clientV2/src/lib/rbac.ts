import type { Role } from "@/types/roles";

export type Permission =
    | "admin:access"
    | "dashboard:revenue"
    | "users:change-role"
    | "users:impersonate"
    | "routers:manage"
    | "routers:reboot"
    | "payments:reverse"
    | "payments:mark-duplicate"
    | "accounts:force-wsn-id"
    | "network:manage"
    | "accounts:sync-ipoe";

const PERMISSIONS: Record<Permission, Role[]> = {
    "admin:access": ["staff", "superadmin"],
    "dashboard:revenue": ["superadmin"],
    "users:change-role": ["superadmin"],
    "users:impersonate": ["superadmin"],
    "routers:manage": ["superadmin"],
    "routers:reboot": ["superadmin"],
    "payments:reverse": ["superadmin"],
    "payments:mark-duplicate": ["superadmin"],
    "accounts:force-wsn-id": ["superadmin"],
    "network:manage": ["superadmin"],
    "accounts:sync-ipoe": ["superadmin"],
};

const SERVER_GRANTED: Permission[] = ["payments:mark-duplicate"];

export function can(role: Role | undefined, permission: Permission, granted?: string[]) {
    if (SERVER_GRANTED.includes(permission) && Array.isArray(granted)) {
        if (role !== "staff" && role !== "superadmin") return false;
        return granted.includes(permission) || (role === "superadmin" && granted.includes("*"));
    }
    return !!role && PERMISSIONS[permission].includes(role);
}