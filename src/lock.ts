// Locking a mailbox. Stalwart v1.x has no "disabled" flag on accounts; access is controlled by permissions.
// An account's `permissions` is {"@type":"Inherit"} (from its roles) or {"@type":"Merge"|"Replace",
// enabledPermissions, disabledPermissions}, where disabled permissions win over everything inherited.
// Locking adds `authenticate`, `authenticateWithAlias` and the protocol-specific sign-in permissions (IMAP, POP3,
// ManageSieve) to disabledPermissions: no login with password, app password or API key. Optionally `emailReceive`
// too, so incoming mail is rejected.
import type { JmapObject } from "./jmap.js";

const LOGIN = ["authenticate", "authenticateWithAlias", "imapAuthenticate", "pop3Authenticate", "sieveAuthenticate"];
const RECEIVE = ["emailReceive"];

type Permissions = { "@type": string; enabledPermissions?: Record<string, boolean>; disabledPermissions?: Record<string, boolean> };

export interface LockState {
  loginBlocked: boolean;
  incomingBlocked: boolean;
}

function permissionsOf(account: JmapObject): Permissions {
  return (account.permissions as Permissions | undefined) ?? { "@type": "Inherit" };
}

export function lockState(account: JmapObject): LockState {
  const disabled = permissionsOf(account).disabledPermissions ?? {};
  return { loginBlocked: !!disabled.authenticate, incomingBlocked: !!disabled.emailReceive };
}

/** The account's new `permissions` value for the wanted lock state; other permission settings are kept. */
export function lockedPermissions(account: JmapObject, want: LockState): Permissions {
  const current = permissionsOf(account);
  const enabled = { ...(current.enabledPermissions ?? {}) };
  const disabled = { ...(current.disabledPermissions ?? {}) };
  for (const [perms, on] of [[LOGIN, want.loginBlocked], [RECEIVE, want.incomingBlocked]] as const) {
    for (const p of perms) {
      if (on) disabled[p] = true;
      else delete disabled[p];
    }
  }
  const type = current["@type"] === "Inherit" ? "Merge" : current["@type"];
  // A Merge list without entries is the same as inheriting; go back to the plain default.
  if (type === "Merge" && !Object.keys(enabled).length && !Object.keys(disabled).length) return { "@type": "Inherit" };
  return { "@type": type, enabledPermissions: enabled, disabledPermissions: disabled };
}

export function describeLock(s: LockState): string {
  if (!s.loginBlocked && !s.incomingBlocked) return "active";
  if (s.loginBlocked && s.incomingBlocked) return "locked (no login, incoming mail rejected)";
  return s.loginBlocked ? "locked (no login, mail still arrives)" : "incoming mail rejected (login possible)";
}
