import type { AccountRole } from "../../identity/domain/models";

export interface OwnerManagedUserRecord {
  userId: string;
  username: string;
  displayName: string;
  role: AccountRole;
  createdAt: number;
  profilePublic: boolean;
  activeSessionsCount: number;
  restorableSessionsCount: number;
  lastSessionAt: number | null;
  lastDeviceName: string | null;
}

export interface OwnerManagedUser extends OwnerManagedUserRecord {
  online: boolean;
  lastActiveAt: number | null;
  presenceHidden: boolean;
  isSelf: boolean;
  canRestoreSession: boolean;
}

export interface OwnerRestoreSessionResult {
  restored: boolean;
  restoredSessionsCount: number;
  deviceName: string | null;
  expiresAt: number | null;
}

export interface OwnerLoginLinkResult {
  loginUrl: string;
  expiresAt: number;
}

export interface OwnerCreateAccountResult {
  account: {
    userId: string;
    username: string;
    displayName: string;
    role: AccountRole;
    createdAt: number;
    profilePublic: boolean;
  };
  generatedPassword: string;
  loginUrl: string;
  expiresAt: number;
}

export interface OwnerSetProfileVisibilityResult {
  userId: string;
  username: string;
  profilePublic: boolean;
}

export type OwnerBulkActionKind = "revoke_sessions" | "login_links" | "set_profile_public";

export interface OwnerBulkLoginLinkItem {
  userId: string;
  username: string;
  displayName: string;
  loginUrl: string;
  expiresAt: number;
}

export interface OwnerBulkActionResult {
  action: OwnerBulkActionKind;
  processedCount: number;
  skippedCount: number;
  revokedSessionsCount?: number;
  profilePublic?: boolean;
  links?: OwnerBulkLoginLinkItem[];
}

export interface OwnerDeleteAccountResult {
  deletedUserId: string;
  username: string;
  reason: string;
  removedDirectChats: number;
  updatedGroups: number;
}
