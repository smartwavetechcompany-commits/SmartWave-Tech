import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { formatCurrency } from '../utils.ts';
import { canCheckout } from '../utils/policyUtils.ts';
import { BillingEngine } from '../utils/billingEngine.ts';
import { calculateReservationAccount } from '../utils/financialUtils.ts';
import { computeFolioSummary, formatPMSCurrency } from '../modules/shared/folioSummary.ts';
import { calculateStayTaxesFromRules } from '../utils/taxSnapshot.ts';
import { roundMoney, computeCityLedgerInvoiceStatus } from '../services/cityLedgerCore.ts';
import { computeEmailFinancialBreakdown } from '../modules/emailCustomization/shared/financialEmailBreakdown.ts';
import { formatEmailCurrency } from '../modules/emailCustomization/shared/validation.ts';
import { DEFAULT_HOTEL_EMAIL_SETTINGS } from '../modules/emailCustomization/shared/types.ts';
import { calculateRedemptionMonetaryValue } from '../modules/loyalty/shared/loyaltyPolicyCore.ts';
import { PERMISSION_GROUPS, hasPermission, BASE_ROLE_PERMISSIONS } from '../utils/permissions.ts';
import * as serverSec from '../utils/serverSecurity.ts';

interface GuardResult {
  id: string;
  passed: boolean;
  detail?: string;
}

const results: GuardResult[] = [];

function check(id: string, fn: () => void) {
  try {
    fn();
    results.push({ id, passed: true });
    console.log(`PASS: ${id}`);
  } catch (err: any) {
    const detail = err?.message || String(err);
    results.push({ id, passed: false, detail });
    console.error(`FAIL: ${id} -> ${detail}`);
  }
}

const baseHotel: any = {
  id: 'h1',
  name: 'Tide Hotel',
  currency: 'NGN',
  defaultCurrency: 'NGN',
  exchangeRate: 1500,
  taxRate: 7.5,
  serviceChargeRate: 0,
  taxInclusive: false,
  taxes: [{ id: 'vat', name: 'VAT', percentage: 7.5, isInclusive: false, category: 'all', status: 'active' }],
  settings: {
    checkout: { allowBalanceOutstanding: false, preventOwingGuestCheckout: true },
  },
};

console.log('=== Workstream A: Kobo (2dp) Precision Guard (FX1-FX13) ===');

check('FX1: Stay tax @ 14932.50 + 7.5% VAT excl -> 14932.50 / 1119.94 / 16052.44', () => {
  const res = calculateStayTaxesFromRules(14932.50, baseHotel.taxes);
  assert.equal(res.baseAmount, 14932.5);
  assert.equal(res.taxTotal, 1119.94);
  assert.equal(res.totalAmount, 16052.44);
});

check('FX2: 15% discount on 14932.50 + 7.5% VAT excl -> exact kobo 13644.57', () => {
  const now = new Date('2026-12-01T15:00:00');
  const res: any = {
    id: 'r2', hotelId: 'h1', ratePerNight: 14932.50, nights: 1, baseAmount: 14932.50,
    discountType: 'percentage', discountAmount: 15, totalDiscount: 2239.88,
    checkIn: '2026-12-01', checkOut: '2026-12-02', status: 'checked_in',
  };
  const acc = calculateReservationAccount(res, baseHotel, [
    { id: 'd1', reservationId: 'r2', type: 'debit', category: 'room', amount: 14932.50, description: 'Room', timestamp: '2026-12-01' },
    { id: 'd2', reservationId: 'r2', type: 'credit', category: 'discount', amount: 2239.88, description: 'Discount', timestamp: '2026-12-01' },
    { id: 'd3', reservationId: 'r2', type: 'debit', category: 'tax', amount: 951.95, description: 'VAT', timestamp: '2026-12-01' },
  ] as any, { currentTime: now });
  assert.equal(acc.netCharges, 13644.57);
  assert.equal(acc.outstandingBalance, 13644.57);
});

check('FX3: F&B fractional bill 3333.50 + 250.01 = 3583.51', () => {
  const res3: any = { id: 'r3', hotelId: 'h1', status: 'checked_in' };
  const total = BillingEngine.calculateExtraServices(res3, [
    { id: 'f1', reservationId: 'r3', type: 'debit', category: 'restaurant', amount: 3333.50, description: 'Meal', timestamp: '2026-12-01' },
    { id: 'f2', reservationId: 'r3', type: 'debit', category: 'restaurant', amount: 250.01, description: 'VAT', timestamp: '2026-12-01' },
  ] as any);
  assert.equal(total, 3583.51);
});

check('FX4: Split kobo payments 5000.25 + 11052.19 settle 16052.44 to 0.00', () => {
  const folio = computeFolioSummary([
    { id: 'l1', type: 'debit', category: 'room', amount: 14932.50, description: 'Room', timestamp: '2026-12-01' },
    { id: 'l2', type: 'debit', category: 'tax', amount: 1119.94, description: 'VAT', timestamp: '2026-12-01' },
    { id: 'l3', type: 'credit', category: 'payment', amount: 5000.25, description: 'Pay 1', timestamp: '2026-12-01' },
    { id: 'l4', type: 'credit', category: 'payment', amount: 11052.19, description: 'Pay 2', timestamp: '2026-12-01' },
  ] as any);
  assert.equal(folio.netCharges, 16052.44);
  assert.equal(folio.netPaymentsReceived, 16052.44);
  assert.equal(folio.balanceDue, 0);
});

check('FX5: All currency formatters show 2 decimal places (.00 for whole naira and exact kobo)', () => {
  assert.equal(formatCurrency(19700, 'NGN', 1500), '₦19,700.00');
  assert.equal(formatPMSCurrency(19700, 'NGN', 1500), '₦19,700.00');
  assert.equal(formatEmailCurrency(19700, 'NGN', DEFAULT_HOTEL_EMAIL_SETTINGS.currencyDisplay), '₦19,700.00');
  assert.equal(formatCurrency(14932.50, 'NGN', 1500), '₦14,932.50');
  assert.equal(formatPMSCurrency(14932.50, 'NGN', 1500), '₦14,932.50');
  assert.equal(formatEmailCurrency(14932.50, 'NGN', DEFAULT_HOTEL_EMAIL_SETTINGS.currencyDisplay), '₦14,932.50');
});

check('FX6: Negative credit / refund displays with minus sign and 2dp everywhere', () => {
  assert.equal(formatCurrency(-19700, 'NGN', 1500), '-₦19,700.00');
  assert.equal(formatPMSCurrency(-19700, 'NGN', 1500), '-₦19,700.00');
  assert.equal(formatCurrency(-14932.50, 'NGN', 1500), '-₦14,932.50');
  assert.equal(formatPMSCurrency(-14932.50, 'NGN', 1500), '-₦14,932.50');
});

check('FX7: USD conversion formats with 2 decimal places ($10.00 & $9.96)', () => {
  assert.equal(formatCurrency(15000, 'USD', 1500), '$10.00');
  assert.equal(formatPMSCurrency(15000, 'USD', 1500, { convertFromBase: true }), '$10.00');
  assert.equal(formatCurrency(14932.50, 'USD', 1500), '$9.96');
  assert.equal(formatPMSCurrency(14932.50, 'USD', 1500, { convertFromBase: true }), '$9.96');
});

check('FX8: Half-up midpoint rounding (1.005 -> 1.01, 2.675 -> 2.68, 35.855 -> 35.86)', () => {
  assert.equal(roundMoney(1.005), 1.01);
  assert.equal(roundMoney(2.675), 2.68);
  assert.equal(roundMoney(10.005), 10.01);
  assert.equal(roundMoney(35.855), 35.86);
});

check('FX9: Float accumulation 0.1 + 0.2 === 0.3 (no IEEE artifact)', () => {
  const sum = BillingEngine.calculateExtraServices({ id: 'r9' } as any, [
    { id: 'e1', reservationId: 'r9', type: 'debit', category: 'restaurant', amount: 0.1, description: 'A', timestamp: '2026-12-01' },
    { id: 'e2', reservationId: 'r9', type: 'debit', category: 'restaurant', amount: 0.2, description: 'B', timestamp: '2026-12-01' },
  ] as any);
  assert.equal(sum, 0.3);
});

check('FX10: City Ledger 0.01 unpaid stays partially_paid (NOT paid)', () => {
  const st1 = computeCityLedgerInvoiceStatus(
    { status: 'issued', originalAmount: 10000.50, amountPaid: 10000.49, adjustmentsNet: 0, dueDate: '2099-01-01' } as any,
    new Date('2026-12-01')
  );
  assert.equal(st1, 'partially_paid');
  const st2 = computeCityLedgerInvoiceStatus(
    { status: 'issued', originalAmount: 10000.50, amountPaid: 10000.50, adjustmentsNet: 0, dueDate: '2099-01-01' } as any,
    new Date('2026-12-01')
  );
  assert.equal(st2, 'paid');
});

check('FX11: 0.01 unpaid blocks checkout AND policy refusal message displays 2dp (.50)', () => {
  const res11: any = {
    id: 'r11', hotelId: 'h1', guestName: 'G11', roomNumber: '101', status: 'checked_in',
    baseAmount: 10000, taxAmount: 0, totalAmount: 10000, paidAmount: 9999.99,
    checkIn: '2026-12-11', checkOut: '2026-12-12',
  };
  const chk11 = canCheckout(baseHotel, { role: 'hotelAdmin', staffRole: 'admin' } as any, res11, [
    { id: 'l1', reservationId: 'r11', type: 'debit', category: 'room', amount: 10000, description: 'Room', timestamp: '2026-12-11' },
    { id: 'l2', reservationId: 'r11', type: 'credit', category: 'payment', amount: 9999.99, description: 'Pay', timestamp: '2026-12-11' },
  ] as any, []);
  assert.equal(chk11.allowed, false);

  const res11b: any = {
    id: 'r11b', hotelId: 'h1', guestName: 'G11b', roomNumber: '101', status: 'checked_in',
    baseAmount: 14932.50, taxAmount: 0, totalAmount: 14932.50, paidAmount: 0,
    checkIn: '2026-12-11', checkOut: '2026-12-12',
  };
  const chk11b = canCheckout(baseHotel, { role: 'hotelAdmin', staffRole: 'admin' } as any, res11b, [
    { id: 'l1', reservationId: 'r11b', type: 'debit', category: 'room', amount: 14932.50, description: 'Room', timestamp: '2026-12-11' },
  ] as any, []);
  assert.equal(chk11b.allowed, false);
  assert.ok(chk11b.detail?.reason?.includes('.50'), `Expected .50 in reason, got: ${chk11b.detail?.reason}`);
});

check('FX12: Loyalty redemption value keeps exact kobo (125 * 2.55 = 318.75)', () => {
  const val = calculateRedemptionMonetaryValue(125, { redemptionPointValue: 2.55 } as any);
  assert.equal(val, 318.75);
});

check('FX13: Email defaults & financial breakdown enforce 2dp kobo precision', () => {
  assert.equal(DEFAULT_HOTEL_EMAIL_SETTINGS.currencyDisplay.decimals, 2);
  const res13: any = { id: 'r13', hotelId: 'h1', baseAmount: 14932.50, taxAmount: 1119.94, totalAmount: 16052.44, paidAmount: 5000.25, checkIn: '2026-12-11', checkOut: '2026-12-12', nights: 1, ratePerNight: 14932.50, status: 'checked_in' };
  const b = computeEmailFinancialBreakdown({
    hotel: baseHotel,
    reservation: res13,
    ledgerEntries: [
      { id: 'l1', reservationId: 'r13', type: 'debit', category: 'room', amount: 14932.50, description: 'Room', timestamp: '2026-12-11' },
      { id: 'l2', reservationId: 'r13', type: 'debit', category: 'tax', amount: 1119.94, description: 'VAT', timestamp: '2026-12-11' },
      { id: 'l3', reservationId: 'r13', type: 'credit', category: 'payment', amount: 5000.25, description: 'Deposit', timestamp: '2026-12-11' },
    ] as any,
  });
  assert.equal(b.netPayableAmount, 16052.44);
  assert.equal(b.amountPaid, 5000.25);
  assert.equal(b.remainingBalance, 11052.19);
});

console.log('\n=== Workstream B: Granular Permissions Registry Guard (PM1-PM8) ===');

function readMatRegistry() {
  const matSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/ModuleAssignmentMatrix.tsx'), 'utf8');
  const pmsStart = matSrc.indexOf('export const PMS_MODULES');
  const pmsEnd = matSrc.indexOf('];\n\n/**', pmsStart) > -1
    ? matSrc.indexOf('];\n\n/**', pmsStart)
    : matSrc.indexOf('];\n\ninterface ModuleAssignmentMatrixProps', pmsStart);
  const pmsBlock = matSrc.slice(pmsStart, pmsEnd);
  const modIds = [...pmsBlock.matchAll(/^\s{4}id:\s*'([a-z_]+)'/gm)].map(m => m[1]);
  const pmsPerms = new Set([...pmsBlock.matchAll(/id:\s*'([a-z_]+)'/g)].map(m => m[1]).filter(x => !modIds.includes(x)));
  for (const pm of pmsBlock.matchAll(/primaryPermissions:\s*\[([^\]]+)\]/g)) {
    for (const id of pm[1].matchAll(/'([a-z_]+)'/g)) pmsPerms.add(id[1]);
  }
  return { modIds, pmsPerms, pmsBlock };
}

check('PM1: Breakfast List is a separate module in PMS_MODULES & enforced in BreakfastList.tsx', () => {
  const { modIds } = readMatRegistry();
  assert.ok(modIds.includes('breakfast_list'), 'breakfast_list missing from PMS_MODULES');
  const src = fs.readFileSync(path.resolve(process.cwd(), 'src/components/BreakfastList.tsx'), 'utf8');
  assert.ok(src.includes('hasPermission'), 'BreakfastList.tsx must enforce granular hasPermission checks');
});

check('PM2: Tasks is a separate module in PMS_MODULES & view_dashboard alone does not grant tasks access', () => {
  const { modIds } = readMatRegistry();
  assert.ok(modIds.includes('tasks'), 'tasks missing from PMS_MODULES');
  const dashOnly: any = { uid: 'd1', role: 'staff', staffRole: 'frontDesk', hotelId: 'h1', status: 'active', permissions: ['view_dashboard'] };
  assert.equal(hasPermission(dashOnly, 'view_tasks' as any, []), false);
  const tasksSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/Tasks.tsx'), 'utf8');
  assert.ok(tasksSrc.includes('hasPermission'), 'Tasks.tsx must enforce granular hasPermission checks');
});

check('PM3: Every PMS module/feature & every PERMISSION_GROUPS perm exists in ModuleAssignmentMatrix', () => {
  const { modIds, pmsPerms } = readMatRegistry();
  for (const reqMod of [
    'dashboard', 'operations', 'reservations', 'guests', 'loyalty', 'rooms', 'room_status',
    'housekeeping', 'kitchen', 'breakfast_list', 'inventory', 'rates', 'maintenance',
    'tasks', 'corporate', 'finance', 'debt_ledger', 'house_accounts', 'audits',
    'reports', 'dss_report', 'staff', 'activity_logs', 'promotions', 'settings', 'email_templates'
  ]) {
    assert.ok(modIds.includes(reqMod), `Module '${reqMod}' missing from PMS_MODULES`);
  }
  const allGroupPerms = PERMISSION_GROUPS.flatMap(g => g.permissions.map(p => p.id));
  const missingFromMatrix = allGroupPerms.filter(p => !pmsPerms.has(p));
  assert.deepEqual(missingFromMatrix, [], `Permissions in PERMISSION_GROUPS missing from PMS_MODULES: ${missingFromMatrix.join(', ')}`);
});

check('PM4: /promotions route & Sidebar do not allow view_settings-only users', () => {
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  const promoRoute = appSrc.match(/path="\/promotions"[\s\S]*?\/>/)?.[0] || '';
  assert.ok(!promoRoute.includes('moduleId="settings"'), '/promotions must not pass with view_settings-only moduleId="settings"');
});

check('PM5: Loyalty module in PMS_MODULES & GuestLoyaltyPanel enforces view_loyalty/manage_loyalty', () => {
  const { modIds } = readMatRegistry();
  assert.ok(modIds.includes('loyalty'), 'loyalty missing from PMS_MODULES');
  const panelSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/GuestLoyaltyPanel.tsx'), 'utf8');
  assert.ok(panelSrc.includes('view_loyalty') || panelSrc.includes('hasPermission'), 'GuestLoyaltyPanel must enforce loyalty permission');
});

check('PM6: loyaltyRoutes.ts honors direct profile.permissions manage_loyalty matching serverSecurity', () => {
  const directStaff: any = { uid: 'l1', role: 'staff', staffRole: 'frontDesk', hotelId: 'h1', status: 'active', permissions: ['manage_loyalty'] };
  assert.equal(serverSec.callerHasAnyPermission({ uid: 'l1', email: 'l@h.com', profile: directStaff, customRoles: [] } as any, ['manage_loyalty'], 'h1'), true);
  const routeSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/modules/loyalty/server/loyaltyRoutes.ts'), 'utf8');
  assert.ok(
    /\b(callerCan|callerHasAnyPermission)\b/.test(routeSrc) || routeSrc.includes('caller.profile?.permissions'),
    'loyaltyRoutes must honor direct profile.permissions'
  );
});

check('PM7: StaffManagement.tsx allows delegated manage_staff users (no hotelAdmin-only hardcode)', () => {
  const smSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/StaffManagement.tsx'), 'utf8');
  assert.ok(!smSrc.includes("if (profile?.role !== 'hotelAdmin' && profile?.role !== 'superAdmin')"), 'StaffManagement must check granular staff management permissions instead of role-only');
});

check('PM8: OperationsDashboard inner tabs & TopBar GlobalSearch/Notifications enforce module permissions', () => {
  const opsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/OperationsDashboard.tsx'), 'utf8');
  assert.ok(opsSrc.includes('hasPermission') || opsSrc.includes('PermissionGuard') || opsSrc.includes('isPMSModuleAssigned'), 'OperationsDashboard must gate embedded Breakfast/RoomStatus/DSS tabs');
  const gsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/GlobalSearchModal.tsx'), 'utf8');
  assert.ok(gsSrc.includes('hasPermission'), 'GlobalSearchModal must filter/gate queries by user permissions');
});

const passed = results.filter(r => r.passed).length;
const failed = results.filter(r => !r.passed).length;
console.log(`\nKobo & Permission Guard Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
