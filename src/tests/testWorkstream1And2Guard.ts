import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hasPermission, isPMSModuleAssigned } from '../utils/permissions.ts';

interface GuardResult {
  id: string;
  workstream: 'W1' | 'W2';
  passed: boolean;
  detail?: string;
}

const results: GuardResult[] = [];

async function check(id: string, fn: () => void | Promise<void>) {
  const workstream: 'W1' | 'W2' = id.startsWith('W1') ? 'W1' : 'W2';
  try {
    await fn();
    results.push({ id, workstream, passed: true });
    console.log(`PASS [${workstream}]: ${id}`);
  } catch (err: any) {
    const detail = err?.message || String(err);
    results.push({ id, workstream, passed: false, detail });
    console.error(`FAIL [${workstream}]: ${id} -> ${detail}`);
  }
}

function readSrc(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

const testHotel: any = {
  id: 'hotel_tide',
  name: "Tide' Hotels and Resorts",
  plan: 'enterprise',
};

const restaurantCustomRoleUpper: any = {
  id: 'role_restaurant_1',
  hotelId: 'hotel_tide',
  name: 'Restaurant',
  status: 'active',
  permissions: [
    'MANAGE_KITCHEN',
    ' VIEW_FB_ORDERS ',
    'CREATE_FB_ORDERS',
    'EDIT_FB_ORDERS',
    'VIEW_BREAKFAST_LIST',
    'ACCESS_FB',
    'VIEW_KITCHEN_DISPLAY',
    'VIEW_INVENTORY',
  ],
};

const restaurantStaffProfile: any = {
  uid: 'staff_rest_1',
  hotelId: 'hotel_tide',
  email: 'restaurant.staff@tidehotels.de',
  role: 'staff',
  staffRole: 'frontDesk', // Default base value left on doc; customRoleId must take priority
  customRoleId: 'role_restaurant_1',
  status: 'active',
  permissions: [], // Empty or stale snapshot while customRoleId is set
};

async function run() {
  console.log('=== Workstream 1: Custom Roles & Fail-Closed RBAC Guard ===');

  await check('W1-1: Uppercase/trimmed custom role permissions match manage_kitchen, view_fb_orders, view_breakfast_list', () => {
    const roles = [restaurantCustomRoleUpper];
    assert.equal(hasPermission(restaurantStaffProfile, 'manage_kitchen', roles), true);
    assert.equal(hasPermission(restaurantStaffProfile, 'view_fb_orders', roles), true);
    assert.equal(hasPermission(restaurantStaffProfile, 'view_breakfast_list', roles), true);
    assert.equal(isPMSModuleAssigned(restaurantStaffProfile, 'kitchen', roles, testHotel), true);
    assert.equal(isPMSModuleAssigned(restaurantStaffProfile, 'breakfast_list', roles, testHotel), true);
  });

  await check('W1-2: Custom role Restaurant strictly fails closed on view_settings, frontDesk, finance, and Settings selfServiceOnly hides admin tabs', () => {
    const roles = [restaurantCustomRoleUpper];
    assert.equal(hasPermission(restaurantStaffProfile, 'view_settings', roles), false);
    assert.equal(hasPermission(restaurantStaffProfile, 'edit_hotel_settings', roles), false);
    assert.equal(hasPermission(restaurantStaffProfile, 'access_front_desk', roles), false);
    assert.equal(hasPermission(restaurantStaffProfile, 'view_financial_records', roles), false);
    assert.equal(isPMSModuleAssigned(restaurantStaffProfile, 'settings', roles, testHotel), false);

    const settingsSrc = readSrc('src/components/Settings.tsx');
    assert.ok(
      settingsSrc.includes('selfServiceOnly'),
      'Settings.tsx must support selfServiceOnly mode for /profile route'
    );
  });

  await check('W1-3: Profile navigation routes non-settings staff to /profile while /settings remains guarded by view_settings', async () => {
    const rbacNav: any = await import('../utils/rbacNavigation.ts');
    assert.equal(typeof rbacNav.getProfileOrSettingsRoute, 'function');
    assert.equal(rbacNav.getProfileOrSettingsRoute(restaurantStaffProfile, [restaurantCustomRoleUpper]), '/profile');
    assert.equal(
      rbacNav.getProfileOrSettingsRoute({ role: 'hotelAdmin', hotelId: 'hotel_tide', status: 'active' }, []),
      '/settings'
    );

    const topBarSrc = readSrc('src/components/TopBar.tsx');
    assert.ok(
      topBarSrc.includes('getProfileOrSettingsRoute'),
      'TopBar.tsx must use getProfileOrSettingsRoute instead of unconditional navigate("/settings")'
    );

    const cmdSrc = readSrc('src/components/CommandPalette.tsx');
    assert.ok(
      cmdSrc.includes('getProfileOrSettingsRoute'),
      'CommandPalette.tsx Alt+S shortcut must respect view_settings via getProfileOrSettingsRoute'
    );

    const appSrc = readSrc('src/App.tsx');
    assert.ok(appSrc.includes('path="/profile"'), 'App.tsx must register /profile route');
    assert.ok(
      /path="\/settings"[\s\S]{0,160}permission="view_settings"/.test(appSrc),
      'App.tsx /settings route must keep permission="view_settings"'
    );
  });

  await check('W1-4: AuthContext loading gate waits for customRolesResolved when hotelId is active', async () => {
    const rbacNav: any = await import('../utils/rbacNavigation.ts');
    assert.equal(typeof rbacNav.computeAuthLoadingState, 'function');
    assert.equal(
      rbacNav.computeAuthLoadingState({
        authResolved: true,
        hasUser: true,
        profileResolved: true,
        profile: restaurantStaffProfile,
        hotelResolved: true,
        customRolesResolved: false,
      }),
      true,
      'Must remain loading while customRolesResolved is false for tenant user'
    );
    assert.equal(
      rbacNav.computeAuthLoadingState({
        authResolved: true,
        hasUser: true,
        profileResolved: true,
        profile: restaurantStaffProfile,
        hotelResolved: true,
        customRolesResolved: true,
      }),
      false,
      'Must finish loading once customRolesResolved is true'
    );

    const authSrc = readSrc('src/contexts/AuthContext.tsx');
    assert.ok(authSrc.includes('customRolesResolved'), 'AuthContext.tsx must track customRolesResolved');
  });

  await check('W1-5: DashboardRoute landing resolver maps breakfast_list, tasks, operations, room_status, dss_report, debt_ledger, promotions, activity_logs', async () => {
    const rbacNav: any = await import('../utils/rbacNavigation.ts');
    assert.equal(typeof rbacNav.resolveFirstAssignedModuleRoute, 'function');

    const breakfastOnlyRole = { id: 'r_bk', status: 'active', permissions: ['view_breakfast_list'] };
    const breakfastProfile = { uid: 'u_bk', hotelId: 'hotel_tide', role: 'staff', customRoleId: 'r_bk', status: 'active' };
    assert.equal(
      rbacNav.resolveFirstAssignedModuleRoute((mod: string) => isPMSModuleAssigned(breakfastProfile, mod, [breakfastOnlyRole], testHotel)),
      '/breakfast-list'
    );

    const tasksOnlyRole = { id: 'r_tk', status: 'active', permissions: ['view_tasks'] };
    const tasksProfile = { uid: 'u_tk', hotelId: 'hotel_tide', role: 'staff', customRoleId: 'r_tk', status: 'active' };
    assert.equal(
      rbacNav.resolveFirstAssignedModuleRoute((mod: string) => isPMSModuleAssigned(tasksProfile, mod, [tasksOnlyRole], testHotel)),
      '/tasks'
    );

    const appSrc = readSrc('src/App.tsx');
    assert.ok(appSrc.includes('resolveFirstAssignedModuleRoute'), 'App.tsx DashboardRoute must use resolveFirstAssignedModuleRoute');
  });

  await check('W1-6: StaffManagement Add-Staff sets roleType="custom" on custom role selection & server update-user-permissions syncs customRoleId', () => {
    const staffSrc = readSrc('src/components/StaffManagement.tsx');
    assert.ok(
      /selectedRoleId=\{newStaff\.customRoleId\}[\s\S]{0,450}roleType:\s*roleId\s*\?\s*'custom'\s*:\s*'base'/.test(staffSrc),
      'StaffManagement.tsx Add-Staff onSelectRoleId must set roleType and overrides'
    );

    const serverSrc = readSrc('server.ts');
    const updateIdx = serverSrc.indexOf('/api/auth/update-user-permissions');
    assert.ok(updateIdx !== -1, 'server.ts must have /api/auth/update-user-permissions');
    const handlerSlice = serverSrc.slice(updateIdx, updateIdx + 4000);
    assert.ok(
      handlerSlice.includes('customRoleId'),
      'server.ts /api/auth/update-user-permissions must read and persist customRoleId'
    );
  });

  console.log('\n=== Workstream 2: Confirmation Number Search & Checked-In Guest Lookup Guard ===');

  const checkedInRes: any = {
    id: '370tjaio9999wuhnxcja',
    hotelId: 'hotel_tide',
    guestName: 'Goodness Nkechi',
    guestEmail: 'okoronkwofrancis01@gmail.com',
    guestPhone: '+2348012345678',
    roomNumber: '206',
    status: 'checked_in',
    checkIn: '2026-12-09',
    checkOut: '2026-12-10',
  };

  await check('W2-1: Checked-in reservation matches confirmation number across exact, mixed-case, #/CONF prefixes, and 0/O ambiguity', async () => {
    const idMod: any = await import('../utils/reservationIdentifiers.ts');
    assert.equal(idMod.getConfirmationNumber(checkedInRes), '370TJAIO');
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, '370TJAIO'), true);
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, '370TJAIo'), true);
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, '#370TJAIO'), true);
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, 'CONF-370TJAIO'), true);
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, '370TJAI0'), true);
  });

  await check('W2-2: Checked-in reservation matches Official Receipt # (#WUHNXCJA), Res # (HNXCJA), Folio # (FOL-HNXCJA) & explicit stored codes', async () => {
    const idMod: any = await import('../utils/reservationIdentifiers.ts');
    assert.equal(idMod.getReceiptNumber(checkedInRes), '#WUHNXCJA');
    assert.equal(idMod.getShortReservationCode(checkedInRes), 'HNXCJA');
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, '#WUHNXCJA'), true);
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, 'WUHNXCJA'), true);
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, 'Res #HNXCJA'), true);
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, 'HNXCJA'), true);
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, 'FOL-HNXCJA'), true);
  });

  await check('W2-3: Full ID matches and non-contiguous character strings do NOT cause false-positive fuzzy matches', async () => {
    const idMod: any = await import('../utils/reservationIdentifiers.ts');
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, '370tjaio9999wuhnxcja'), true);
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, '30A'), false);
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, 'ZZZ999'), false);
    assert.equal(idMod.matchesReservationIdentifier(checkedInRes, ''), false);
  });

  await check('W2-4: GlobalSearchModal removes limit(80) reservations cap and uses matchesReservationIdentifier + displays confirmation number', () => {
    const gsmSrc = readSrc('src/components/GlobalSearchModal.tsx');
    assert.ok(
      !/collection\(db,\s*'hotels',\s*hotelId,\s*'reservations'\),\s*limit\(80\)/.test(gsmSrc),
      'GlobalSearchModal.tsx must not silently truncate reservations with limit(80)'
    );
    assert.ok(gsmSrc.includes('matchesReservationIdentifier'), 'GlobalSearchModal.tsx must use matchesReservationIdentifier');
    assert.ok(gsmSrc.includes('getConfirmationNumber'), 'GlobalSearchModal.tsx must display confirmation number');
  });

  await check('W2-5: FrontDesk, OperationsDashboard, QuickCheckInModal, GuestManagement, OutstandingGuestLedger, and GuestFolio integrate identifier search/display', () => {
    const fdSrc = readSrc('src/components/FrontDesk.tsx');
    const opsSrc = readSrc('src/components/OperationsDashboard.tsx');
    const qciSrc = readSrc('src/components/QuickCheckInModal.tsx');
    const gmSrc = readSrc('src/components/GuestManagement.tsx');
    const oglSrc = readSrc('src/components/OutstandingGuestLedger.tsx');
    const gfSrc = readSrc('src/components/GuestFolio.tsx');

    assert.ok(fdSrc.includes('matchesReservationIdentifier'), 'FrontDesk.tsx must use matchesReservationIdentifier');
    assert.ok(opsSrc.includes('matchesReservationIdentifier'), 'OperationsDashboard.tsx must use matchesReservationIdentifier');
    assert.ok(qciSrc.includes('matchesReservationIdentifier'), 'QuickCheckInModal.tsx must use matchesReservationIdentifier');
    assert.ok(
      qciSrc.includes('Already Checked In') || qciSrc.includes('already checked in'),
      'QuickCheckInModal.tsx must surface checked-in guest match notice'
    );
    assert.ok(gmSrc.includes('matchesReservationIdentifier'), 'GuestManagement.tsx must use matchesReservationIdentifier');
    assert.ok(oglSrc.includes('matchesReservationIdentifier'), 'OutstandingGuestLedger.tsx must use matchesReservationIdentifier');
    assert.ok(gfSrc.includes('getConfirmationNumber'), 'GuestFolio.tsx must display confirmation number badge');
  });

  const failed = results.filter(r => !r.passed);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed (${failed.length} failed)`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

run();
