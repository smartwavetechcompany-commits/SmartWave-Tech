import { hasPermission } from './permissions.ts';

export interface AuthLoadingGateState {
  authResolved: boolean;
  hasUser: boolean;
  profileResolved: boolean;
  profile: { role?: string; hotelId?: string } | null;
  hotelResolved: boolean;
  customRolesResolved: boolean;
}

/**
 * Pure loading-gate helper shared with AuthContext so auth initialization
 * never resolves tenant RBAC before customRoles have hydrated.
 */
export function computeAuthLoadingState(state: AuthLoadingGateState): boolean {
  if (!state.authResolved) return true;
  if (!state.hasUser) return false;
  if (!state.profileResolved) return true;
  if (!state.profile) return false;
  if (
    state.profile.role === 'superAdmin' &&
    (!state.profile.hotelId || state.profile.hotelId === 'system')
  ) {
    return false;
  }
  if (state.profile.hotelId && state.profile.hotelId !== 'system') {
    if (!state.hotelResolved || !state.customRolesResolved) return true;
  }
  return false;
}

export const LANDING_MODULE_ROUTES: Record<string, string> = {
  operations: '/operations',
  reservations: '/front-desk',
  frontDesk: '/front-desk',
  rooms: '/rooms',
  room_status: '/room-status',
  housekeeping: '/housekeeping',
  kitchen: '/f-and-b',
  breakfast_list: '/breakfast-list',
  inventory: '/inventory',
  maintenance: '/maintenance',
  tasks: '/tasks',
  guests: '/guests',
  corporate: '/corporate',
  finance: '/finance',
  debt_ledger: '/debt-ledger',
  reports: '/reports',
  dss_report: '/dss-report',
  promotions: '/promotions',
  staff: '/staff',
  activity_logs: '/activity-logs',
  settings: '/settings',
  email_templates: '/email-templates',
};

export const LANDING_MODULE_CHECK_ORDER: string[] = [
  'reservations',
  'operations',
  'frontDesk',
  'rooms',
  'room_status',
  'housekeeping',
  'kitchen',
  'breakfast_list',
  'inventory',
  'maintenance',
  'tasks',
  'guests',
  'corporate',
  'finance',
  'debt_ledger',
  'reports',
  'dss_report',
  'promotions',
  'staff',
  'activity_logs',
  'settings',
  'email_templates',
];

/**
 * Resolves the first permitted PMS module route for staff landing on `/`,
 * or `null` if no route-backed modules are assigned.
 */
export function resolveFirstAssignedModuleRoute(
  canAccessPMSModule: (moduleId: string) => boolean
): string | null {
  for (const mod of LANDING_MODULE_CHECK_ORDER) {
    if (canAccessPMSModule(mod) && LANDING_MODULE_ROUTES[mod]) {
      return LANDING_MODULE_ROUTES[mod];
    }
  }
  return null;
}

/**
 * Resolves the safe account/settings destination for the TopBar profile button
 * and Alt+S shortcut: `/settings` only if permitted (`view_settings`), otherwise
 * the strictly self-service `/profile` route (never widens `view_settings`).
 */
export function getProfileOrSettingsRoute(
  profile: any,
  customRoles: any[] = []
): '/settings' | '/profile' {
  return hasPermission(profile, 'view_settings', customRoles) ? '/settings' : '/profile';
}

/**
 * Normalizes a permission string to canonical snake_case lowercase form so
 * UI matrices and Firestore customRoleHasPermission rules match legacy uppercase roles.
 */
export function normalizePermissionToken(perm: unknown): string {
  return String(perm ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

/**
 * Normalizes and deduplicates a list of permission identifiers while preserving order.
 */
export function normalizePermissionList(perms: unknown): string[] {
  if (!Array.isArray(perms)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of perms) {
    if (typeof item !== 'string') continue;
    const norm = normalizePermissionToken(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/**
 * Compares two permission lists case/order-insensitively.
 */
export function arePermissionListsEquivalent(a: unknown, b: unknown): boolean {
  const normA = normalizePermissionList(a);
  const normB = normalizePermissionList(b);
  if (normA.length !== normB.length) return false;
  const setB = new Set(normB);
  return normA.every((p) => setB.has(p));
}

/**
 * Resolves the effective permissions currently governing a staff member:
 * when `customRoleId` points to an active custom role in `customRoles`, that role
 * is authoritative (matching `hasPermission`).
 */
export function resolveMemberEffectivePermissions(
  member: any,
  customRoles: any[] = [],
  baseRolePermissions?: Record<string, string[]>,
  modules?: { id: string; primaryPermissions: string[]; granularPermissions: { id: string }[] }[]
): string[] {
  if (!member) return [];

  if (member.customRoleId && Array.isArray(customRoles) && customRoles.length > 0) {
    const matched = customRoles.find((r) => r.id === member.customRoleId);
    if (matched) {
      if (matched.status === 'disabled' || matched.status === 'archived') {
        return [];
      }
      return normalizePermissionList(matched.permissions || []);
    }
  }

  if (Array.isArray(member.permissions)) {
    return normalizePermissionList(member.permissions);
  }

  if (Array.isArray(member.assignedModules) && member.assignedModules.length > 0 && Array.isArray(modules)) {
    const expanded = modules
      .filter((m) => member.assignedModules.includes(m.id))
      .flatMap((m) => [...m.primaryPermissions, ...m.granularPermissions.map((gp) => gp.id)]);
    return normalizePermissionList(expanded);
  }

  if (baseRolePermissions) {
    const baseKey = member.staffRole || member.role;
    return normalizePermissionList(baseRolePermissions[baseKey] || []);
  }

  return [];
}

/**
 * Resolves whether modifying module/permission checkboxes while a Custom Role template is active
 * should keep the linked customRoleId (live sync) or detach to direct per-user permissions so
 * newly added modules (e.g. F&B on top of a role without F&B) are not shadowed by customRoleId.
 */
export function resolveCustomRoleSelectionOnEdit(params: {
  currentCustomRoleId?: string | null;
  customRoles: any[];
  nextPermissions: unknown[];
  saveAsRole?: boolean;
}): { customRoleId: string; detachedFromRoleName: string | null } {
  const { currentCustomRoleId, customRoles, nextPermissions, saveAsRole } = params;
  const trimmedRoleId = String(currentCustomRoleId || '').trim();
  if (!trimmedRoleId) {
    return { customRoleId: '', detachedFromRoleName: null };
  }
  if (saveAsRole) {
    return { customRoleId: trimmedRoleId, detachedFromRoleName: null };
  }
  const matchedRole = Array.isArray(customRoles)
    ? customRoles.find((r) => r.id === trimmedRoleId)
    : undefined;
  if (!matchedRole) {
    return { customRoleId: '', detachedFromRoleName: 'Custom Role' };
  }
  if (arePermissionListsEquivalent(matchedRole.permissions || [], nextPermissions)) {
    return { customRoleId: trimmedRoleId, detachedFromRoleName: null };
  }
  return {
    customRoleId: '',
    detachedFromRoleName: matchedRole.name || 'Custom Role',
  };
}
