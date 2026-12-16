import assert from 'node:assert/strict';
import { computeMorningFiveSnapshot, computeReviewSummary } from '../modules/morningFive/morningFiveEngine.ts';
import { redactSnapshotFinancials } from '../modules/morningFive/morningFiveServerService.ts';
import { computeOccupancyAnalytics } from '../utils/occupancyAnalytics.ts';
import { BASE_ROLE_PERMISSIONS, canAccessMorningFive, hasPermission } from '../utils/permissions.ts';
import { callerCan } from '../utils/serverSecurity.ts';
import type {
  CompetitorBenchmark,
  Hotel,
  LedgerEntry,
  MorningFiveExpenseEntry,
  OooHistoryEntry,
  Reservation,
  ReviewPlatformMetric,
  Room,
  RoomBlocking,
  UserProfile,
} from '../types.ts';

interface GuardResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: GuardResult[] = [];

function check(name: string, fn: () => void) {
  try {
    fn();
    results.push({ name, passed: true });
    console.log(`PASS: ${name}`);
  } catch (err: any) {
    const msg = err?.message || String(err);
    results.push({ name, passed: false, error: msg });
    console.error(`FAIL: ${name}\n  -> ${msg}`);
  }
}

function make34Rooms(): Room[] {
  return Array.from({ length: 34 }, (_, idx) => ({
    id: `room_${idx + 1}`,
    roomNumber: String(101 + idx),
    type: idx < 20 ? 'Standard' : 'Deluxe',
    floor: idx < 20 ? '1' : '2',
    capacity: 2,
    price: 50000,
    status: 'clean',
  }));
}

const baseHotel = {
  id: 'hotel_tides',
  name: "Tide' Hotels & Resorts",
  plan: 'enterprise',
  subscriptionStatus: 'active',
  subscriptionExpiry: '2099-12-31T00:00:00Z',
  trackingCode: 'TIDE-TEST',
  createdAt: '2026-01-01T00:00:00Z',
  roomLimit: 100,
  staffLimit: 50,
  modulesEnabled: ['dashboard', 'reports'],
  taxes: [
    {
      id: 'vat_7_5',
      name: 'VAT',
      percentage: 7.5,
      isInclusive: false,
      showOnReceipt: true,
      showOnFolio: true,
      status: 'active',
      category: 'all',
    },
    {
      id: 'lct_5',
      name: 'Tourism Tax',
      percentage: 5,
      isInclusive: false,
      showOnReceipt: true,
      showOnFolio: true,
      status: 'active',
      category: 'room',
    },
  ],
} as Hotel;

// Reference business day: '2026-12-14' (when now = '2026-12-15T09:00:00Z' in Africa/Lagos, yesterday = '2026-12-14')
const NOW = new Date('2026-12-15T09:00:00Z');
const YEST = '2026-12-14';

// FX-A: 34 rooms, 2 OOO, 1 complimentary, 20 paid rooms sold at 45,000.00 net
check('FX-A: 34-room night calculation (OOO subtraction, comp exclusion, ADR × Occ = RevPAR)', () => {
  const rooms = make34Rooms();
  const blockings: RoomBlocking[] = [
    {
      id: 'blk_1',
      roomId: 'room_33',
      reason: 'temporary',
      startDate: YEST,
      endDate: YEST,
      blockedBy: 'admin',
      timestamp: '2026-12-13T10:00:00Z',
    },
    {
      id: 'blk_2',
      roomId: 'room_34',
      reason: 'maintenance',
      startDate: YEST,
      endDate: YEST,
      blockedBy: 'admin',
      timestamp: '2026-12-13T10:00:00Z',
    },
  ];

  const reservations: Reservation[] = [];
  const ledger: LedgerEntry[] = [];

  for (let i = 0; i < 20; i++) {
    const resId = `res_paid_${i + 1}`;
    reservations.push({
      id: resId,
      hotelId: 'hotel_tides',
      guestId: `guest_${i + 1}`,
      guestName: `Guest ${i + 1}`,
      roomId: `room_${i + 1}`,
      roomNumber: String(101 + i),
      checkIn: YEST,
      checkOut: '2026-12-15',
      nights: 1,
      nightlyRate: 45000,
      totalAmount: 45000,
      paidAmount: 45000,
      autoNightDeduction: true,
      status: 'checked_in',
      paymentStatus: 'paid',
      bookingSource: i < 12 ? 'Booking.com' : 'Direct / Walk-In',
      createdAt: '2026-12-14T14:00:00Z',
    });
    ledger.push({
      id: `led_room_${i + 1}`,
      hotelId: 'hotel_tides',
      reservationId: resId,
      guestId: `guest_${i + 1}`,
      amount: 45000,
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      description: 'Room Charge Night of Dec 14, 2026',
      referenceId: `${resId}_NIGHT_1`,
      timestamp: '2026-12-14T22:00:00Z',
      postedBy: 'night_audit',
    });
  }

  // Add 1 complimentary reservation
  reservations.push({
    id: 'res_comp_1',
    hotelId: 'hotel_tides',
    guestId: 'guest_comp',
    guestName: 'VIP Complimentary',
    roomId: 'room_21',
    roomNumber: '121',
    checkIn: YEST,
    checkOut: '2026-12-15',
    nights: 1,
    nightlyRate: 0,
    totalAmount: 0,
    paidAmount: 0,
    autoNightDeduction: true,
    status: 'checked_in',
    paymentStatus: 'paid',
    isComplimentary: true,
    createdAt: '2026-12-14T14:00:00Z',
  } as unknown as Reservation);

  const snap = computeMorningFiveSnapshot({
    hotel: baseHotel,
    rooms,
    reservations,
    ledgerEntries: ledger,
    roomBlockings: blockings,
    preset: 'yesterday',
    now: NOW,
  });

  // 34 total - 2 OOO = 32 available; 20 paid sold; Occ = 20 / 32 = 62.5%
  assert.equal(snap.current.roomsAvailable, 32);
  assert.equal(snap.current.oooRoomNights, 2);
  assert.equal(snap.current.roomsSold, 20);
  assert.equal(snap.current.compRooms, 1);
  assert.equal(snap.current.occupancyPct, 62.5);
  assert.equal(snap.current.netRoomRevenue, 900000);
  assert.equal(snap.current.adr, 45000);
  assert.equal(snap.current.revpar, 28125);
  assert.equal(snap.dataQuality.reconciledToKobo, true);
  assert.equal(snap.dataQuality.reconciliationDiff, 0);

  // Verify K2 OOO-aware computeOccupancyAnalytics parity on yesterday
  const occAnalytics = computeOccupancyAnalytics(
    rooms,
    reservations,
    { mode: 'day', day: YEST, month: 11, year: 2026, startDate: YEST, endDate: YEST },
    { roomBlockings: blockings, hotel: baseHotel }
  );
  assert.equal(occAnalytics.availableRoomNights, 32);
  assert.equal(occAnalytics.occupiedRoomNights, 20);
  assert.equal(occAnalytics.exactOccupancyRate, 62.5);
});

// FX-B: Exclusive vs Inclusive tax isolation via historical reservation taxSnapshot
check('FX-B: Exclusive vs Inclusive tax reservation snapshot isolation', () => {
  const rooms = make34Rooms().slice(0, 2);
  // Hotel live VAT bumped to 20% today, should NOT alter old reservations' tax snapshots
  const updatedHotel: Hotel = {
    ...baseHotel,
    taxes: [
      { id: 'vat_new', name: 'VAT', percentage: 20, isInclusive: false, showOnReceipt: true, showOnFolio: true, status: 'active', category: 'all' },
    ],
  };

  // Res 1: Exclusive VAT 7.5% snapshot, separate tax debit in ledger, room debit is net 40,000
  const resExcl: Reservation = {
    id: 'res_excl',
    hotelId: 'hotel_tides',
    guestId: 'g1',
    guestName: 'Exclusive Guest',
    roomId: 'room_1',
    roomNumber: '101',
    checkIn: YEST,
    checkOut: '2026-12-15',
    nights: 1,
    nightlyRate: 40000,
    totalAmount: 43000,
    paidAmount: 43000,
    autoNightDeduction: true,
    status: 'checked_out',
    paymentStatus: 'paid',
    taxSnapshot: {
      capturedAt: '2026-12-14T10:00:00Z',
      source: 'hotel_config',
      taxes: [{ id: 'vat', name: 'VAT', percentage: 7.5, isInclusive: false, status: 'active', category: 'all' }],
    },
    createdAt: '2026-12-14T10:00:00Z',
  };

  // Res 2: Inclusive VAT 10% embedded inside unsplit room debit of 55,000 => net = 50,000.00
  const resIncl: Reservation = {
    id: 'res_incl',
    hotelId: 'hotel_tides',
    guestId: 'g2',
    guestName: 'Inclusive Guest',
    roomId: 'room_2',
    roomNumber: '102',
    checkIn: YEST,
    checkOut: '2026-12-15',
    nights: 1,
    nightlyRate: 55000,
    totalAmount: 55000,
    paidAmount: 55000,
    autoNightDeduction: true,
    status: 'checked_out',
    paymentStatus: 'paid',
    taxSnapshot: {
      capturedAt: '2026-12-14T10:00:00Z',
      source: 'hotel_config',
      taxes: [{ id: 'vat_incl', name: 'VAT', percentage: 10, isInclusive: true, status: 'active', category: 'room' }],
    },
    createdAt: '2026-12-14T10:00:00Z',
  };

  const ledger: LedgerEntry[] = [
    {
      id: 'l_e_room',
      hotelId: 'hotel_tides',
      reservationId: 'res_excl',
      guestId: 'g1',
      amount: 40000,
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      description: 'Night of Dec 14, 2026',
      timestamp: '2026-12-14T15:00:00Z',
      postedBy: 'staff',
    },
    {
      id: 'l_e_tax',
      hotelId: 'hotel_tides',
      reservationId: 'res_excl',
      guestId: 'g1',
      amount: 3000,
      type: 'debit',
      category: 'tax',
      description: 'VAT (7.5%)',
      timestamp: '2026-12-14T15:00:00Z',
      postedBy: 'staff',
    },
    {
      id: 'l_i_room',
      hotelId: 'hotel_tides',
      reservationId: 'res_incl',
      guestId: 'g2',
      amount: 55000,
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      description: 'Night of Dec 14, 2026',
      timestamp: '2026-12-14T15:00:00Z',
      postedBy: 'staff',
    },
  ];

  const snap = computeMorningFiveSnapshot({
    hotel: updatedHotel,
    rooms,
    reservations: [resExcl, resIncl],
    ledgerEntries: ledger,
    preset: 'yesterday',
    now: NOW,
  });

  // 40,000 + 50,000 = 90,000.00 (even though hotel live VAT is 20%!)
  assert.equal(snap.current.roomsSold, 2);
  assert.equal(snap.current.netRoomRevenue, 90000);
  assert.equal(snap.current.adr, 45000);
});

// FX-C & FX-D: Room transfer upgrade (+5,000) and downgrade (-4,000) + discount
check('FX-C & FX-D: Room transfer upgrade/downgrade and kobo-exact discount reconciliation', () => {
  const rooms = make34Rooms().slice(0, 2);
  const reservations: Reservation[] = [
    {
      id: 'res_up',
      hotelId: 'hotel_tides',
      guestId: 'g_up',
      guestName: 'Upgrade Guest',
      roomId: 'room_1',
      roomNumber: '101',
      checkIn: YEST,
      checkOut: '2026-12-15',
      nights: 1,
      nightlyRate: 40000,
      totalAmount: 45000,
      paidAmount: 45000,
      autoNightDeduction: true,
      status: 'checked_in',
      paymentStatus: 'paid',
      createdAt: '2026-12-14T12:00:00Z',
    },
    {
      id: 'res_down',
      hotelId: 'hotel_tides',
      guestId: 'g_down',
      guestName: 'Downgrade Guest',
      roomId: 'room_2',
      roomNumber: '102',
      checkIn: YEST,
      checkOut: '2026-12-15',
      nights: 1,
      nightlyRate: 50000,
      totalAmount: 43500,
      paidAmount: 43500,
      autoNightDeduction: true,
      status: 'checked_in',
      paymentStatus: 'paid',
      createdAt: '2026-12-14T12:00:00Z',
    },
  ];

  const ledger: LedgerEntry[] = [
    {
      id: 'u1',
      hotelId: 'hotel_tides',
      reservationId: 'res_up',
      guestId: 'g_up',
      amount: 40000,
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      description: 'Night of Dec 14, 2026',
      timestamp: '2026-12-14T14:00:00Z',
      postedBy: 'fd',
    },
    {
      id: 'u2',
      hotelId: 'hotel_tides',
      reservationId: 'res_up',
      guestId: 'g_up',
      amount: 5000,
      type: 'debit',
      category: 'room',
      chargeType: 'rate_adjustment',
      description: 'Room Upgrade Adjustment (+₦5,000.00)',
      nightDate: YEST,
      timestamp: '2026-12-14T16:00:00Z',
      postedBy: 'fd',
    } as any,
    {
      id: 'd1',
      hotelId: 'hotel_tides',
      reservationId: 'res_down',
      guestId: 'g_down',
      amount: 50000,
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      description: 'Night of Dec 14, 2026',
      timestamp: '2026-12-14T14:00:00Z',
      postedBy: 'fd',
    },
    {
      id: 'd2',
      hotelId: 'hotel_tides',
      reservationId: 'res_down',
      guestId: 'g_down',
      amount: 4000,
      type: 'credit',
      category: 'room',
      chargeType: 'rate_adjustment',
      description: 'Room Downgrade Credit (-₦4,000.00)',
      nightDate: YEST,
      timestamp: '2026-12-14T16:00:00Z',
      postedBy: 'fd',
    } as any,
    {
      id: 'd3',
      hotelId: 'hotel_tides',
      reservationId: 'res_down',
      guestId: 'g_down',
      amount: 2500.25,
      type: 'credit',
      category: 'discount',
      description: 'Corporate Courtesy Discount',
      timestamp: '2026-12-14T18:00:00Z',
      postedBy: 'fd',
    },
  ];

  const snap = computeMorningFiveSnapshot({
    hotel: baseHotel,
    rooms,
    reservations,
    ledgerEntries: ledger,
    preset: 'yesterday',
    now: NOW,
  });

  // Upgrade = 45,000.00; Downgrade = 50,000 - 4,000 - 2,500.25 = 43,499.75; Total = 88,499.75
  assert.equal(snap.current.netRoomRevenue, 88499.75);
  assert.equal(snap.current.adr, 44249.88);
  assert.equal(snap.dataQuality.reconciledToKobo, true);
});

// FX-E: Overstay past scheduled checkout posted onto overstay night
check('FX-E: Extended stay / overstay night attributed to overstay business date', () => {
  const rooms = make34Rooms().slice(0, 1);
  const res: Reservation = {
    id: 'res_overstay',
    hotelId: 'hotel_tides',
    guestId: 'g_ov',
    guestName: 'Overstay Guest',
    roomId: 'room_1',
    roomNumber: '101',
    checkIn: '2026-12-13',
    checkOut: '2026-12-14', // scheduled checkout Dec 14, stayed overstay night of Dec 14
    nights: 1,
    overstayNights: 1,
    nightlyRate: 30000,
    totalAmount: 60000,
    paidAmount: 60000,
    autoNightDeduction: true,
    status: 'checked_in',
    paymentStatus: 'paid',
    createdAt: '2026-12-13T14:00:00Z',
  };

  const ledger: LedgerEntry[] = [
    {
      id: 'ov_n1',
      hotelId: 'hotel_tides',
      reservationId: 'res_overstay',
      guestId: 'g_ov',
      amount: 30000,
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      description: 'Night of Dec 13, 2026',
      referenceId: 'res_overstay_NIGHT_1',
      timestamp: '2026-12-13T22:00:00Z',
      postedBy: 'night_audit',
    },
    {
      id: 'ov_n2',
      hotelId: 'hotel_tides',
      reservationId: 'res_overstay',
      guestId: 'g_ov',
      amount: 35000,
      type: 'debit',
      category: 'room',
      chargeType: 'overstay',
      description: 'Overstay Night Charge',
      referenceId: 'res_overstay_OVERSTAY_1',
      timestamp: '2026-12-14T22:00:00Z', // 23:00 Africa/Lagos on Dec 14
      postedBy: 'night_audit',
    },
  ];

  const snapYest = computeMorningFiveSnapshot({
    hotel: baseHotel,
    rooms,
    reservations: [res],
    ledgerEntries: ledger,
    preset: 'yesterday',
    now: NOW,
  });

  assert.equal(snapYest.current.roomsSold, 1);
  assert.equal(snapYest.current.netRoomRevenue, 35000);
  assert.equal(snapYest.current.adr, 35000);

  // Also verify early-morning night-audit cutoff (03:00 WAT): a 01:30 WAT posting on Dec 15 belongs to Dec 14
  const cutoffHotel = {
    ...baseHotel,
    settings: { ...(baseHotel.settings || {}), nightAuditCutoffTime: '03:00' },
  } as Hotel;
  const earlyAuditLedger: LedgerEntry[] = [
    ledger[0],
    {
      ...ledger[1],
      timestamp: '2026-12-15T00:30:00Z', // 01:30 Africa/Lagos on Dec 15 -> prior business day Dec 14
    },
  ];
  const snapCutoff = computeMorningFiveSnapshot({
    hotel: cutoffHotel,
    rooms,
    reservations: [res],
    ledgerEntries: earlyAuditLedger,
    preset: 'yesterday',
    now: NOW,
  });
  assert.equal(snapCutoff.current.roomsSold, 1);
  assert.equal(snapCutoff.current.netRoomRevenue, 35000);
});

// FX-F: Zero rooms sold & zero rooms available (34 OOO) -> null ("-") never NaN/Infinity
check('FX-F: Zero rooms sold and zero rooms available returns null instead of NaN/Infinity', () => {
  const rooms = make34Rooms();
  const blockings: RoomBlocking[] = rooms.map((r, i) => ({
    id: `blk_all_${i}`,
    roomId: r.id,
    reason: 'maintenance' as const,
    startDate: YEST,
    endDate: YEST,
    blockedBy: 'admin',
    timestamp: '2026-12-13T09:00:00Z',
  }));

  const snap = computeMorningFiveSnapshot({
    hotel: baseHotel,
    rooms,
    reservations: [],
    ledgerEntries: [],
    roomBlockings: blockings,
    preset: 'yesterday',
    now: NOW,
  });

  assert.equal(snap.current.roomsAvailable, 0);
  assert.equal(snap.current.roomsSold, 0);
  assert.equal(snap.current.occupancyPct, null);
  assert.equal(snap.current.adr, null);
  assert.equal(snap.current.revpar, null);
});

// FX-G: Cancelled, no-show, F&B, extras, deposits, payments excluded from Room Revenue
check('FX-G: Cancelled/no-show & F&B/deposits excluded from Room Revenue, F&B counted in Total Net Revenue', () => {
  const rooms = make34Rooms().slice(0, 3);
  const reservations: Reservation[] = [
    {
      id: 'res_paid',
      hotelId: 'hotel_tides',
      guestId: 'g1',
      guestName: 'Active Guest',
      roomId: 'room_1',
      roomNumber: '101',
      checkIn: YEST,
      checkOut: '2026-12-15',
      nights: 1,
      nightlyRate: 40000,
      totalAmount: 40000,
      paidAmount: 100000,
      autoNightDeduction: true,
      status: 'checked_in',
      paymentStatus: 'paid',
      createdAt: '2026-12-14T12:00:00Z',
    },
    {
      id: 'res_cancel',
      hotelId: 'hotel_tides',
      guestId: 'g2',
      guestName: 'Cancelled Guest',
      roomId: 'room_2',
      roomNumber: '102',
      checkIn: YEST,
      checkOut: '2026-12-15',
      nights: 1,
      nightlyRate: 40000,
      totalAmount: 0,
      paidAmount: 0,
      autoNightDeduction: true,
      status: 'cancelled',
      paymentStatus: 'unpaid',
      createdAt: '2026-12-14T10:00:00Z',
    },
  ];

  const ledger: LedgerEntry[] = [
    {
      id: 'l_room',
      hotelId: 'hotel_tides',
      reservationId: 'res_paid',
      guestId: 'g1',
      amount: 40000,
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      description: 'Night of Dec 14, 2026',
      timestamp: '2026-12-14T15:00:00Z',
      postedBy: 'fd',
    },
    {
      id: 'l_fnb',
      hotelId: 'hotel_tides',
      reservationId: 'res_paid',
      guestId: 'g1',
      amount: 15000,
      type: 'debit',
      category: 'F & B',
      description: 'Dinner Service',
      timestamp: '2026-12-14T20:00:00Z',
      postedBy: 'pos',
    },
    {
      id: 'l_pay',
      hotelId: 'hotel_tides',
      reservationId: 'res_paid',
      guestId: 'g1',
      amount: 100000,
      type: 'credit',
      category: 'payment',
      description: 'Card Settlement',
      timestamp: '2026-12-14T16:00:00Z',
      postedBy: 'fd',
    },
    {
      id: 'l_cancel_void',
      hotelId: 'hotel_tides',
      reservationId: 'res_cancel',
      guestId: 'g2',
      amount: 40000,
      type: 'debit',
      category: 'room',
      voided: true,
      description: 'Voided Cancelled Charge',
      timestamp: '2026-12-14T10:00:00Z',
      postedBy: 'fd',
    } as any,
  ];

  const snap = computeMorningFiveSnapshot({
    hotel: baseHotel,
    rooms,
    reservations,
    ledgerEntries: ledger,
    preset: 'yesterday',
    now: NOW,
  });

  assert.equal(snap.current.roomsSold, 1);
  assert.equal(snap.current.netRoomRevenue, 40000);
  assert.equal(snap.current.netFnbRevenue, 15000);
  assert.equal(snap.current.netTotalRevenue, 55000);
});

// FX-H: Checked-in guest on stay night with NO posted room charge flagged in dataQuality
check('FX-H: Unposted stay night is flagged in dataQuality.issues and not counted in revenue/sold', () => {
  const rooms = make34Rooms().slice(0, 2);
  const resMissing: Reservation = {
    id: 'res_unposted',
    hotelId: 'hotel_tides',
    guestId: 'g_unp',
    guestName: 'Unposted Night Guest',
    roomId: 'room_1',
    roomNumber: '101',
    checkIn: YEST,
    checkOut: '2026-12-15',
    nights: 1,
    nightlyRate: 45000,
    totalAmount: 45000,
    paidAmount: 0,
    autoNightDeduction: true,
    status: 'checked_in',
    paymentStatus: 'unpaid',
    createdAt: '2026-12-14T14:00:00Z',
  };

  const snap = computeMorningFiveSnapshot({
    hotel: baseHotel,
    rooms,
    reservations: [resMissing],
    ledgerEntries: [],
    preset: 'yesterday',
    now: NOW,
  });

  assert.equal(snap.current.roomsSold, 0);
  assert.equal(snap.current.netRoomRevenue, 0);
  assert.equal(snap.dataQuality.unpostedRoomNightsCount, 1);
  assert.equal(snap.dataQuality.issues[0].code, 'unposted_night');
});

// FX-I: MTD GOP % with departmental + undistributed expenses + excluded below-GOP items vs Needs expense data
check('FX-I: MTD GOP % excludes below-GOP expenses and handles empty expense state cleanly', () => {
  const rooms = make34Rooms().slice(0, 2);
  const res: Reservation = {
    id: 'res_mtd',
    hotelId: 'hotel_tides',
    guestId: 'g_m',
    guestName: 'MTD Guest',
    roomId: 'room_1',
    roomNumber: '101',
    checkIn: '2026-12-10',
    checkOut: '2026-12-15',
    nights: 5,
    nightlyRate: 50000,
    totalAmount: 250000,
    paidAmount: 250000,
    autoNightDeduction: true,
    status: 'checked_in',
    paymentStatus: 'paid',
    createdAt: '2026-12-10T14:00:00Z',
  };
  const ledger: LedgerEntry[] = [10, 11, 12, 13, 14].map((d, i) => ({
    id: `m_${i}`,
    hotelId: 'hotel_tides',
    reservationId: 'res_mtd',
    guestId: 'g_m',
    amount: 50000,
    type: 'debit',
    category: 'room',
    chargeType: 'room_rate',
    description: `Night of Dec ${d}, 2026`,
    timestamp: `2026-12-${d}T22:00:00Z`,
    postedBy: 'night_audit',
  }));

  // 1. Empty expenses => hasExpenseData: false, gopPct: null
  const snapNoExp = computeMorningFiveSnapshot({
    hotel: baseHotel,
    rooms,
    reservations: [res],
    ledgerEntries: ledger,
    expenseEntries: [],
    preset: 'yesterday',
    now: NOW,
  });
  assert.equal(snapNoExp.gopMtd.hasExpenseData, false);
  assert.equal(snapNoExp.gopMtd.gopPct, null);
  assert.equal(snapNoExp.gopMtd.mtdTotalNetRevenue, 250000);

  // 2. With departmental (60,000) + undistributed (40,000) + below-GOP capex excluded (90,000)
  // Total Rev = 250,000; OpEx = 100,000; GOP = 150,000; GOP % = 60.0%
  const expenses: MorningFiveExpenseEntry[] = [
    {
      id: 'exp1',
      hotelId: 'hotel_tides',
      date: '2026-12-11',
      month: '2026-12',
      usaliGroup: 'departmental',
      category: 'Housekeeping & Laundry',
      description: 'Housekeeping supplies',
      amount: 60000,
      source: 'manual',
      createdBy: 'acct',
      createdAt: '2026-12-11T10:00:00Z',
      updatedAt: '2026-12-11T10:00:00Z',
    },
    {
      id: 'exp2',
      hotelId: 'hotel_tides',
      date: '2026-12-12',
      month: '2026-12',
      usaliGroup: 'undistributed',
      category: 'Utilities',
      description: 'Power and diesel',
      amount: 40000,
      source: 'manual',
      createdBy: 'acct',
      createdAt: '2026-12-12T10:00:00Z',
      updatedAt: '2026-12-12T10:00:00Z',
    },
    {
      id: 'exp3',
      hotelId: 'hotel_tides',
      date: '2026-12-12',
      month: '2026-12',
      usaliGroup: 'undistributed',
      category: 'Loan Interest / Capex',
      description: 'Capex exclusion test',
      amount: 90000,
      excludedFromGop: true,
      source: 'manual',
      createdBy: 'acct',
      createdAt: '2026-12-12T10:00:00Z',
      updatedAt: '2026-12-12T10:00:00Z',
    },
  ];

  const snapWithExp = computeMorningFiveSnapshot({
    hotel: baseHotel,
    rooms,
    reservations: [res],
    ledgerEntries: ledger,
    expenseEntries: expenses,
    preset: 'yesterday',
    now: NOW,
  });

  assert.equal(snapWithExp.gopMtd.hasExpenseData, true);
  assert.equal(snapWithExp.gopMtd.totalOperatingExpenses, 100000);
  assert.equal(snapWithExp.gopMtd.excludedBelowGopExpenses, 90000);
  assert.equal(snapWithExp.gopMtd.gopAmount, 150000);
  assert.equal(snapWithExp.gopMtd.gopPct, 60);
});

// FX-J: Weighted multi-platform Review Score normalization (/5 and /10) + Benchmarks + K6 Fail-Closed RBAC
check('FX-J & K6: Multi-platform review weighting, Comp Set indices, and fail-closed RBAC redaction', () => {
  const metrics: ReviewPlatformMetric[] = [
    {
      id: 'google',
      hotelId: 'hotel_tides',
      platform: 'google',
      platformLabel: 'Google',
      ratingRaw: 4.6,
      scaleMax: 5,
      reviewCount: 120,
      sourceType: 'api',
      lastSyncedAt: '2026-12-14T23:00:00Z',
    },
    {
      id: 'booking_com',
      hotelId: 'hotel_tides',
      platform: 'booking_com',
      platformLabel: 'Booking.com',
      ratingRaw: 8.8, // 4.4 / 5
      scaleMax: 10,
      reviewCount: 80,
      sourceType: 'manual',
      lastSyncedAt: '2026-12-14T22:00:00Z',
    },
  ];

  // Weighted /5 = (4.6*120 + 4.4*80) / 200 = (552 + 352) / 200 = 904 / 200 = 4.52
  const revSummary = computeReviewSummary(metrics);
  assert.equal(revSummary.weightedScoreOutOf5, 4.52);
  assert.equal(revSummary.weightedScoreOutOf10, 9.04);
  assert.equal(revSummary.totalReviews, 200);

  // Check K6 fail-closed RBAC: frontDesk & generalManager must NOT have Morning Five by default
  const gmProfile: UserProfile = {
    uid: 'gm_1',
    email: 'gm@tidehotels.com',
    name: 'General Manager',
    role: 'generalManager',
    hotelId: 'hotel_tides',
  } as any;
  assert.equal(hasPermission(gmProfile, 'view_morning_five'), false);
  assert.equal(callerCan({ email: 'gm@tidehotels.com', profile: gmProfile }, 'view_morning_five', 'hotel_tides'), false);

  // Admin has Morning Five by default (primary hotelAdmin only)
  const adminProfile: UserProfile = {
    uid: 'adm_1',
    email: 'adm@tidehotels.com',
    name: 'Hotel Admin',
    role: 'hotelAdmin',
    hotelId: 'hotel_tides',
  } as any;
  assert.equal(hasPermission(adminProfile, 'view_morning_five'), true);
  assert.equal(hasPermission(adminProfile, 'view_financial_kpis'), true);
  assert.equal(canAccessMorningFive(adminProfile, [], baseHotel), true);

  // Created secondary admin without explicit view_morning_five must fail closed
  const secondaryAdmin: UserProfile = {
    uid: 'adm_sec',
    email: 'sec@tidehotels.com',
    name: 'Secondary Admin',
    role: 'hotelAdmin',
    hotelId: 'hotel_tides',
    activationEmailSentBy: 'adm_1',
    permissions: ['view_dashboard', 'view_reservations'],
  } as any;
  assert.equal(hasPermission(secondaryAdmin, 'view_morning_five'), false);
  assert.equal(hasPermission(secondaryAdmin, 'view_financial_kpis'), false);
  assert.equal(canAccessMorningFive(secondaryAdmin, [], { ...baseHotel, adminUIDs: ['adm_1', 'adm_sec'] }), false);
  assert.equal(BASE_ROLE_PERMISSIONS.admin.includes('view_morning_five'), false);
  assert.equal(BASE_ROLE_PERMISSIONS.admin.includes('view_financial_kpis'), false);

  // Custom roles fail closed unless view_morning_five is explicitly granted & department allows it
  const m5CustomRoles = [
    { id: 'role_restaurant', status: 'active', permissions: ['view_fb_orders', 'manage_kitchen'] },
    { id: 'role_ops_kpi', status: 'active', permissions: ['view_dashboard', 'view_morning_five'] },
  ];
  const restaurantStaff: UserProfile = {
    uid: 'rest_1',
    email: 'rest@tidehotels.com',
    name: 'Restaurant Staff',
    role: 'staff',
    hotelId: 'hotel_tides',
    customRoleId: 'role_restaurant',
    department: 'Food & Beverage',
  } as any;
  assert.equal(canAccessMorningFive(restaurantStaff, m5CustomRoles, baseHotel), false);
  assert.equal(callerCan({ email: 'rest@tidehotels.com', profile: restaurantStaff, customRoles: m5CustomRoles }, 'view_morning_five', 'hotel_tides'), false);

  const allowedOpsStaff: UserProfile = {
    uid: 'ops_1',
    email: 'ops@tidehotels.com',
    name: 'Ops KPI Viewer',
    role: 'staff',
    hotelId: 'hotel_tides',
    customRoleId: 'role_ops_kpi',
    department: 'Finance & Accounting',
  } as any;
  assert.equal(canAccessMorningFive(allowedOpsStaff, m5CustomRoles, { ...baseHotel, settings: { ...baseHotel.settings, security: { restrictByDepartment: true } } }), true);
  assert.equal(hasPermission(allowedOpsStaff, 'view_financial_kpis', m5CustomRoles), false);

  const siloBlockedStaff: UserProfile = {
    ...allowedOpsStaff,
    department: 'Housekeeping',
  } as any;
  assert.equal(canAccessMorningFive(siloBlockedStaff, m5CustomRoles, { ...baseHotel, settings: { ...baseHotel.settings, security: { restrictByDepartment: true } } }), false);

  // Server financial redaction test for custom role with view_morning_five ONLY (no view_financial_kpis)
  const rooms = make34Rooms().slice(0, 2);
  const fullSnap = computeMorningFiveSnapshot({
    hotel: baseHotel,
    rooms,
    reservations: [
      {
        id: 'r1',
        hotelId: 'hotel_tides',
        guestId: 'g1',
        guestName: 'G1',
        roomId: 'room_1',
        roomNumber: '101',
        checkIn: YEST,
        checkOut: '2026-12-15',
        nights: 1,
        nightlyRate: 50000,
        totalAmount: 50000,
        paidAmount: 50000,
        autoNightDeduction: true,
        status: 'checked_in',
        paymentStatus: 'paid',
        bookingSource: 'Direct',
        createdAt: '2026-12-14T12:00:00Z',
      },
    ],
    ledgerEntries: [
      {
        id: 'l1',
        hotelId: 'hotel_tides',
        reservationId: 'r1',
        guestId: 'g1',
        amount: 50000,
        type: 'debit',
        category: 'room',
        chargeType: 'room_rate',
        description: 'Night of Dec 14, 2026',
        timestamp: '2026-12-14T22:00:00Z',
        postedBy: 'audit',
      },
    ],
    reviewMetrics: metrics,
    competitorBenchmarks: [
      {
        id: 'b1',
        hotelId: 'hotel_tides',
        periodDate: YEST,
        compSetName: 'Comp Set',
        compOccupancyPct: 50,
        compAdr: 40000,
        compRevpar: 20000,
        updatedAt: '2026-12-15T00:00:00Z',
      },
    ],
    preset: 'yesterday',
    now: NOW,
  });

  // Unredacted checks (MPI = (50/50)*100 = 100, ARI = (50000/40000)*100 = 125, RGI = (25000/20000)*100 = 125)
  assert.equal(fullSnap.benchmarks.mpi, 100);
  assert.equal(fullSnap.benchmarks.ari, 125);
  assert.equal(fullSnap.benchmarks.rgi, 125);

  // Redacted checks
  const redacted = redactSnapshotFinancials(fullSnap);
  assert.equal(redacted.current.occupancyPct, 50);
  assert.equal(redacted.reviews.weightedScoreOutOf5, 4.52);
  assert.equal(redacted.current.adr, null);
  assert.equal(redacted.current.revpar, null);
  assert.equal(redacted.current.netRoomRevenue, null);
  assert.equal(redacted.gopMtd.gopPct, null);
  assert.equal(redacted.channelAdr.length, 0);
  assert.equal(redacted.benchmarks.mpi, 100);
  assert.equal(redacted.benchmarks.ari, null);
  assert.equal(redacted.benchmarks.rgi, null);
});

const failed = results.filter((r) => !r.passed);
console.log(`\nMorning Five Guard Summary: ${results.length - failed.length} passed, ${failed.length} failed.`);
if (failed.length > 0) process.exit(1);
