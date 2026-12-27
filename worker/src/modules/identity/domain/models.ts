export type AccountRole = "owner" | "admin" | "member";

export interface PublicAccount {
  userId: string;
  username: string;
  displayName: string;
}

export interface Account extends PublicAccount {
  role: AccountRole;
  createdAt: number;
  profilePublic?: boolean;
}

export interface ProfileLookupView {
  username: string;
  profilePublic: boolean;
  closed: boolean;
  isSelf: boolean;
  canMessage: boolean;
  userId?: string;
  displayName?: string;
}

export interface AccountCredentials extends Account {
  passwordHash: string;
}

export interface Session {
  sessionId: string;
  userId: string;
  deviceName: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
}

export interface AuthenticatedSession {
  account: Account;
  session: Session;
}

export interface Invite {
  inviteId: string;
  roleGrant: AccountRole;
  createdByUserId: string | null;
  createdAt: number;
  expiresAt: number | null;
  usedAt: number | null;
  usedByUserId: string | null;
}
