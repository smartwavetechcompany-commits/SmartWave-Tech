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
