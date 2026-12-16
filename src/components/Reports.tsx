import React, { useEffect, useState, useMemo, useCallback } from 'react';
import { collection, onSnapshot, query, where, orderBy } from 'firebase/firestore';
import { db } from '../firebase';
import { database } from '../utils/database';
import { useAuth } from '../contexts/AuthContext';
import { UserProfile, Hotel, Room, RoomType, CorporateRate, FinanceRecord, CorporateAccount, Reservation, LedgerEntry, Guest, RoomBlocking, OooHistoryEntry } from '../types';
import { 
  BarChart3, 
  PieChart, 
  TrendingUp, 
  Users, 
  Bed,
  Download,
  Calendar,
  Building2,
  FileSpreadsheet,
  FileText,
  Filter,
  LayoutDashboard,
  CreditCard,
  Wallet,
  Receipt,
  Trash2,
  Coffee,
  Printer
} from 'lucide-react';
import { BreakfastList } from './BreakfastList';
import { DSSGuestReport } from './DSSGuestReport';
import { cn, formatCurrency, safeStringify, sanitizeExportValue } from '../utils';
import { round2, toKobo, isSettledKobo } from '../modules/shared/folioSummary';
import { printDocument } from '../utils/printUtils';
import { isModuleEnabled } from '../utils/plans';
import { hasPermission, hasFinancialVisibility, isPMSModuleAssigned } from '../utils/permissions';
import {
  calculateGuestFinancialPosition,
  reconcileFinanceRecords,
  reconcileLedgerEntries,
  isActualPaymentLedgerEntry
} from '../services/financialService';
import { ConfirmModal } from './ConfirmModal';
import { deleteDoc, doc, addDoc } from 'firebase/firestore';
import { handleFirestoreError } from '../firebase';
import { OperationType } from '../types';
import { 
  BarChart, 
  Bar, 
  XAxis, 
  YAxis, 
  CartesianGrid, 
  Tooltip, 
  ResponsiveContainer,
  LineChart,
  Line,
  AreaChart,
  Area,
  Cell,
  Pie
} from 'recharts';
import { format, subDays, startOfDay, endOfDay, isWithinInterval, addDays } from 'date-fns';
import jsPDF from 'jspdf';
import 'jspdf-autotable';
import * as XLSX from 'xlsx';
import { toast } from 'sonner';
import { exportTableToPDF } from '../utils/pdfExport';
import { calculateBilling, getReservationLiveBalance } from '../utils/billingEngine';
import {
  computeReservationTaxAwareDisplay,
  computeMonthlySalesReportRows,
  resolveFnbDebitTaxSplit,
} from '../utils/receiptStayReconciliation';
import { isRateAdjustmentEntry, isValidPostedLedgerEntry } from '../modules/shared/folioSummary';
import { calculateStayDuration, formatStayDuration, StayDurationDisplay, safeFormatDate } from '../utils/dateUtils';
import { calculateGuestAccount, calculateReservationAccount } from '../utils/financialUtils';
import { PostStaySurveys } from './PostStaySurveys';
import { Sparkles } from 'lucide-react';
import { Pagination } from './Pagination';
import { computeMorningFiveSnapshot } from '../modules/morningFive/morningFiveEngine';
import { computeOccupancyAnalytics } from '../utils/occupancyAnalytics';

export function Reports() {
  const { hotel, profile, currency, exchangeRate, customRoles, theme } = useAuth();
  const isLight = theme === 'light';
  const canViewFinances = hasFinancialVisibility(profile, customRoles);
  const [dateRange, setDateRange] = useState({
    start: format(subDays(new Date(), 7), 'yyyy-MM-dd'),
    end: format(new Date(), 'yyyy-MM-dd')
  });
  
  const [stats, setStats] = useState<{
    occupancy: number | null;
    revPar: number | null;
    adr: number | null;
    totalGuests: number;
    corporateRevenue: number;
    individualRevenue: number;
    totalRevenue: number;
  }>({
    occupancy: 0,
    revPar: 0,
    adr: 0,
    totalGuests: 0,
    corporateRevenue: 0,
    individualRevenue: 0,
    totalRevenue: 0
  });

  const [revenueData, setRevenueData] = useState<{ name: string; revenue: number }[]>([]);
  const [occupancyData, setOccupancyData] = useState<{ name: string; rate: number }[]>([]);
  const [corporateData, setCorporateData] = useState<{ name: string; value: number }[]>([]);
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([]);
  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [catalogRoomTypes, setCatalogRoomTypes] = useState<RoomType[]>([]);
  const [catalogCorporateRates, setCatalogCorporateRates] = useState<CorporateRate[]>([]);
  const [guests, setGuests] = useState<Guest[]>([]);
  const [corporateAccounts, setCorporateAccounts] = useState<CorporateAccount[]>([]);
  const [financeRecords, setFinanceRecords] = useState<FinanceRecord[]>([]);
  const [inventory, setInventory] = useState<any[]>([]);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [staff, setStaff] = useState<any[]>([]);
  const [roomBlockings, setRoomBlockings] = useState<RoomBlocking[]>([]);
  const [oooHistory, setOooHistory] = useState<OooHistoryEntry[]>([]);
  const [rawLedgerEntries, setRawLedgerEntries] = useState<LedgerEntry[]>([]);
  const [resLoaded, setResLoaded] = useState(false);
  const [ledgerLoaded, setLedgerLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [recordToDelete, setRecordToDelete] = useState<{ id: string; collection: string; label: string } | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [reportPage, setReportPage] = useState(1);
  const [reportPageSize, setReportPageSize] = useState(15);

  const validLedgerEntries = useMemo(() => {
    return reconcileLedgerEntries(rawLedgerEntries, reservations, resLoaded);
  }, [rawLedgerEntries, reservations, resLoaded]);

  const validFinanceRecords = useMemo(() => {
    return reconcileFinanceRecords(financeRecords, rawLedgerEntries, reservations, {
      ledgerLoaded,
      reservationsLoaded: resLoaded
    });
  }, [financeRecords, rawLedgerEntries, reservations, ledgerLoaded, resLoaded]);

  const hotelWithCatalog = useMemo(
    () =>
      hotel
        ? ({
            ...hotel,
            rooms: rooms.length > 0 ? rooms : (hotel as any).rooms,
            roomTypes: catalogRoomTypes.length > 0 ? catalogRoomTypes : (hotel as any).roomTypes,
            corporateRates: catalogCorporateRates.length > 0 ? catalogCorporateRates : (hotel as any).corporateRates,
          } as any)
        : null,
    [hotel, rooms, catalogRoomTypes, catalogCorporateRates]
  );

  const getReservationDisplaySummary = useCallback(
    (res: Reservation) => {
      if (!hotelWithCatalog) {
        const billing = calculateBilling(res, hotel, validLedgerEntries);
        return {
          totalCharges: billing.totalCharges,
          totalPayments: billing.totalPayments,
          balance: getReservationLiveBalance(res, hotel, validLedgerEntries),
        };
      }
      const resLedger = validLedgerEntries.filter((e) => e.reservationId === res.id);
      const disp = computeReservationTaxAwareDisplay(res, hotelWithCatalog, resLedger, {
        taxVisibilityField: 'showOnFolio',
      });
      return {
        totalCharges: disp.netStayCharges,
        totalPayments: disp.netPaid,
        balance: disp.balance,
      };
    },
    [hotelWithCatalog, hotel, validLedgerEntries]
  );

  const computeGuestTaxAwareStats = useCallback(
    (
      guest: Guest,
      guestResList: Reservation[],
      scopedLedger: LedgerEntry[]
    ): { balance: number; totalCharges: number } => {
      if (!hotelWithCatalog || guestResList.length === 0) {
        const pos = calculateGuestFinancialPosition(guest, [], hotelWithCatalog, scopedLedger);
        return { balance: pos.outstandingBalance, totalCharges: pos.totalCharges };
      }
      const resIds = new Set(guestResList.map((r) => r.id));
      let totalBal = 0;
      let totalCharges = 0;
      for (const r of guestResList) {
        const rLedger = scopedLedger.filter((e) => e.reservationId === r.id);
        const disp = computeReservationTaxAwareDisplay(r, hotelWithCatalog, rLedger, {
          taxVisibilityField: 'showOnFolio',
        });
        totalBal += disp.balance;
        totalCharges += disp.netStayCharges;
      }
      const gEmail = guest.email?.toLowerCase().trim();
      const gPhone = guest.phone?.trim();
      const unlinkedGuestEntries = scopedLedger.filter((e) => {
        if (e.reservationId || (e.reservationId && resIds.has(e.reservationId))) return false;
        const isGuestMatch =
          e.guestId === guest.id ||
          (gEmail && (e as any).guestEmail?.toLowerCase().trim() === gEmail) ||
          (gPhone && (e as any).guestPhone?.trim() === gPhone);
        return isGuestMatch && !e.voided && String(e.status || '').toLowerCase() !== 'voided';
      });
      if (unlinkedGuestEntries.length > 0) {
        const unlinkedPos = calculateGuestFinancialPosition(
          guest,
          [],
          hotelWithCatalog,
          unlinkedGuestEntries
        );
        totalBal += unlinkedPos.outstandingBalance;
        totalCharges += unlinkedPos.totalCharges;
      }
      return {
        balance: Number(totalBal.toFixed(2)),
        totalCharges: Number(totalCharges.toFixed(2)),
      };
    },
    [hotelWithCatalog]
  );

  const computeGuestTaxAwareBalance = useCallback(
    (guest: Guest, guestResList: Reservation[], scopedLedger: LedgerEntry[]): number =>
      computeGuestTaxAwareStats(guest, guestResList, scopedLedger).balance,
    [computeGuestTaxAwareStats]
  );

  // 1. Real-time Firestore subscriptions for Reports
  useEffect(() => {
    if (!hotel?.id) return;
    setLoading(true);

    const unsubs: (() => void)[] = [];

    // Rooms (live room inventory & status)
    const unsubRooms = onSnapshot(collection(db, 'hotels', hotel.id, 'rooms'), (snap) => {
      setRooms(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Room)));
      setLoading(false);
    }, (err) => {
      console.warn("Reports rooms listener notice:", err);
      setLoading(false);
    });
    unsubs.push(unsubRooms);

    const unsubRoomTypes = onSnapshot(collection(db, 'hotels', hotel.id, 'room_types'), (snap) => {
      setCatalogRoomTypes(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as RoomType)));
    }, (err) => {
      console.warn("Reports room_types listener notice:", err);
    });
    unsubs.push(unsubRoomTypes);

    const unsubCorpRates = onSnapshot(collection(db, 'hotels', hotel.id, 'corporate_rates'), (snap) => {
      setCatalogCorporateRates(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as CorporateRate)));
    }, (err) => {
      console.warn("Reports corporate_rates listener notice:", err);
    });
    unsubs.push(unsubCorpRates);

    // Reservations (live stay details, occupancy, checkins/checkouts)
    const unsubRes = onSnapshot(collection(db, 'hotels', hotel.id, 'reservations'), (snap) => {
      setReservations(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation)));
      setResLoaded(true);
    }, (err) => {
      console.warn("Reports reservations listener notice:", err);
      setResLoaded(true);
    });
    unsubs.push(unsubRes);

    // Guests (profiles, contact info)
    const unsubGuests = onSnapshot(collection(db, 'hotels', hotel.id, 'guests'), (snap) => {
      setGuests(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Guest)));
    }, (err) => {
      console.warn("Reports guests listener notice:", err);
    });
    unsubs.push(unsubGuests);

    // Inventory
    const unsubInv = onSnapshot(collection(db, 'hotels', hotel.id, 'inventory'), (snap) => {
      setInventory(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
    }, (err) => {
      console.warn("Reports inventory listener notice:", err);
    });
    unsubs.push(unsubInv);

    // Staff
    const unsubStaff = onSnapshot(query(collection(db, 'users'), where('hotelId', '==', hotel.id)), (snap) => {
      setStaff(snap.docs.map(doc => ({ id: doc.id, uid: doc.id, ...doc.data() })));
    }, (err) => {
      console.warn("Reports staff listener notice:", err);
    });
    unsubs.push(unsubStaff);

    // Room blockings & durable OOO history for period-accurate available room-nights
    const unsubBlockings = onSnapshot(collection(db, 'hotels', hotel.id, 'room_blockings'), (snap) => {
      setRoomBlockings(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as RoomBlocking)));
    }, () => {});
    unsubs.push(unsubBlockings);

    const unsubOoo = onSnapshot(collection(db, 'hotels', hotel.id, 'oooHistory'), (snap) => {
      setOooHistory(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as OooHistoryEntry)));
    }, () => {});
    unsubs.push(unsubOoo);

    // Financial collections (restricted to authorized users)
    if (canViewFinances) {
      const unsubLedger = onSnapshot(collection(db, 'hotels', hotel.id, 'ledger'), (snap) => {
        setRawLedgerEntries(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as LedgerEntry)));
        setLedgerLoaded(true);
      }, (err) => {
        console.warn("Reports ledger listener notice:", err);
        setLedgerLoaded(true);
      });
      unsubs.push(unsubLedger);

      const unsubCorp = onSnapshot(collection(db, 'hotels', hotel.id, 'corporate_accounts'), (snap) => {
        setCorporateAccounts(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as CorporateAccount)));
      }, (err) => {
        console.warn("Reports corporate accounts listener notice:", err);
      });
      unsubs.push(unsubCorp);

      const unsubFinance = onSnapshot(collection(db, 'hotels', hotel.id, 'finance'), (snap) => {
        setFinanceRecords(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as FinanceRecord)));
      }, (err) => {
        console.warn("Reports finance listener notice:", err);
      });
      unsubs.push(unsubFinance);

      const unsubAccounts = onSnapshot(collection(db, 'hotels', hotel.id, 'accounts'), (snap) => {
        setAccounts(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
      }, (err) => {
        console.warn("Reports accounts listener notice:", err);
      });
      unsubs.push(unsubAccounts);

      const unsubSuppliers = onSnapshot(collection(db, 'hotels', hotel.id, 'suppliers'), (snap) => {
        setSuppliers(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
      }, (err) => {
        console.warn("Reports suppliers listener notice:", err);
      });
      unsubs.push(unsubSuppliers);
    } else {
      setRawLedgerEntries([]);
      setLedgerLoaded(true);
      setCorporateAccounts([]);
      setFinanceRecords([]);
      setAccounts([]);
      setSuppliers([]);
    }

    return () => {
      unsubs.forEach(unsub => unsub());
    };
  }, [hotel?.id, canViewFinances]);

  // 2. Live Metric and Chart Calculations triggered whenever live data or date range changes
  useEffect(() => {
    const startDate = startOfDay(new Date(dateRange.start));
    const endDate = endOfDay(new Date(dateRange.end));
    const activeHotel = hotelWithCatalog || hotel;

    // Filter live reconciled ledger entries by current date interval
    const filteredEntries = validLedgerEntries.filter(entry => {
      if (!entry.timestamp || !isValidPostedLedgerEntry(entry)) return false;
      const entryDate = new Date(entry.timestamp);
      return isWithinInterval(entryDate, { start: startDate, end: endDate });
    });

    setLedgerEntries(filteredEntries);

    const isChargeDebit = (e: LedgerEntry) => {
      const cat = (e.category || '').toLowerCase().trim();
      return e.type === 'debit' && cat !== 'refund' && cat !== 'city_ledger' && cat !== 'transfer';
    };

    // Revenue calculations (gross charges excluding refund debits)
    const totalRevenue = filteredEntries
      .filter(isChargeDebit)
      .reduce((acc, curr) => acc + curr.amount, 0);

    const corpRev = filteredEntries
      .filter(e => isChargeDebit(e) && e.corporateId)
      .reduce((acc, curr) => acc + curr.amount, 0);
    
    const indivRev = totalRevenue - corpRev;

    // Group revenue by category for chart
    const categoryRevenue: { [key: string]: number } = {};
    filteredEntries.forEach(entry => {
      if (isChargeDebit(entry)) {
        const cat = entry.category || 'Other';
        categoryRevenue[cat] = (categoryRevenue[cat] || 0) + entry.amount;
      }
    });

    const revenueByCategory = Object.entries(categoryRevenue).map(([name, value]) => ({ name, value }));
    setCorporateData(revenueByCategory.length > 0 ? revenueByCategory : [{ name: 'No Data', value: 0 }]);

    // Group revenue by day for chart
    const dailyRevenue: { [key: string]: number } = {};
    filteredEntries.forEach(entry => {
      if (isChargeDebit(entry)) {
        const day = safeFormatDate(entry.timestamp, 'MMM d');
        dailyRevenue[day] = (dailyRevenue[day] || 0) + entry.amount;
      }
    });

    const chartData = Object.entries(dailyRevenue).map(([name, revenue]) => ({ name, revenue }));
    setRevenueData(chartData.length > 0 ? chartData : [{ name: 'No Data', revenue: 0 }]);

    // Period-accurate Occupancy %, ADR & RevPAR using shared read-only Morning Five analytics engine
    // (night-of-stay accrual, OOO subtraction, complimentary exclusion, net of reservation tax snapshots)
    const occAnalytics = computeOccupancyAnalytics(
      rooms,
      reservations,
      {
        mode: 'range',
        day: dateRange.start,
        month: 0,
        year: new Date().getFullYear(),
        startDate: dateRange.start,
        endDate: dateRange.end,
      },
      {
        roomBlockings,
        oooHistory,
        hotel: activeHotel,
      }
    );

    const m5Period = activeHotel
      ? computeMorningFiveSnapshot({
          hotel: activeHotel,
          rooms,
          reservations,
          ledgerEntries: validLedgerEntries,
          roomBlockings,
          oooHistory,
          preset: 'custom',
          startDate: dateRange.start,
          endDate: dateRange.end,
        })
      : null;

    const periodOccupancy = m5Period ? m5Period.current.occupancyPct : occAnalytics.exactOccupancyRate;
    const periodAdr = m5Period ? m5Period.current.adr : null;
    const periodRevPar = m5Period ? m5Period.current.revpar : null;

    setStats({
      occupancy: periodOccupancy,
      revPar: periodRevPar,
      adr: periodAdr,
      totalGuests: new Set(filteredEntries.map(e => e.reservationId).filter(Boolean)).size,
      corporateRevenue: corpRev,
      individualRevenue: indivRev,
      totalRevenue
    });

    setOccupancyData(
      occAnalytics.dailyPoints.map((pt) => ({
        name: pt.label,
        rate: pt.occupancyRate,
      }))
    );
  }, [validLedgerEntries, rooms, reservations, roomBlockings, oooHistory, hotelWithCatalog, hotel, dateRange]);

  const getReportHeaders = (type: string): string[] => {
    const headers = (() => {
      switch (type) {
        case 'occupancy': return ['Date', 'Total Rooms', 'Occupied', 'Occupancy %'];
        case 'occupancy_ratio': return ['Room Type', 'Total Rooms', 'Occupied Rooms', 'Occupancy %', 'Room Revenue', 'ADR', 'RevPAR'];
        case 'inhouse': return ['Room', 'Guest Name', 'Phone', 'Email', 'Arrival', 'Departure', 'Stay Duration', 'Payment Status', 'Balance'];
        case 'reservations': return ['Res #', 'Guest Name', 'Phone', 'Room', 'Arrival', 'Departure', 'Stay Duration', 'Status', 'Total Charges', 'Total Paid', 'Balance'];
        case 'daily_sales': return ['Date', 'Expected Room Rev', 'Expected F & B', 'Expected Other', 'Taxes', 'Total Expected', 'Actual Paid Collected', 'Outstanding Balance'];
        case 'monthly_sales': return ['Month', 'Expected Room Rev', 'Expected F & B', 'Expected Other', 'Taxes', 'Total Expected', 'Actual Paid Collected', 'Outstanding Balance'];
        case 'payments': return ['Date', 'Guest', 'Room', 'Method', 'Settlement Source', 'Reference', 'Amount', 'Recorded By', 'User Role', 'Transaction ID'];
        case 'staff_payments': return ['Staff Name', 'User Role', 'Date', 'Guest', 'Room', 'Amount', 'Method', 'Settlement Source', 'Transaction ID'];
        case 'balance': return ['Guest Name', 'Room', 'Status', 'Phone', 'Total Charges', 'Total Paid', 'Balance'];
        case 'rooms': return ['Room #', 'Type', 'Status', 'Expected Revenue', 'Paid Revenue', 'Outstanding Balance', 'Occupancy Count'];
        case 'guests': return ['Guest Name', 'Email', 'Phone', 'Total Visits', 'Completed Stays', 'Active Stays', 'Cancelled Stays', 'No-Show Stays', 'Total Spent (Paid)', 'Revenue Generated', 'Outstanding Debt'];
        case 'services': return ['Date', 'Service', 'Guest', 'Room', 'Amount'];
        case 'laundry': return ['Date', 'Guest', 'Room', 'Description', 'Amount'];
        case 'staff_sales': return ['Staff Name', 'Module', 'Settlement Source', 'Total Sales', 'Count'];
        case 'taxation': return ['Date', 'Tax Type', 'Description', 'Amount', 'Reservation #', 'Guest Name', 'Recorded By'];
        case 'source': return ['Booking Source', 'Total Bookings', 'Total Nights', 'Total Revenue', 'Avg Booking Value'];
        case 'countries': return ['Country / Nationality', 'Total Guests', 'Completed Stays', 'Active Stays', 'Total Spent'];
        case 'profit_loss': return ['Description', 'Income', 'Expense', 'Net'];
        case 'expenses_detail': return ['Date', 'Category', 'Description', 'Amount', 'Method'];
        case 'supplier_balances': return ['Supplier', 'Category', 'Phone', 'Balance'];
        case 'trial_balance': return ['Code', 'Account Name', 'Type', 'Balance'];
        case 'balance_sheet': return ['Code', 'Account', 'Type', 'Balance'];
        case 'inventory_value': return ['Item', 'Category', 'Quantity', 'Unit', 'Price', 'Total Value'];
        case 'net_income': return ['Period', 'Total Income', 'Total Expense', 'Net Income'];
        case 'overview': return ['Performance Metric', 'Current Value', 'Metric Description'];
        default: return ['Date', 'Description', 'Category', 'Amount'];
      }
    })();

    // Add Actions header for deletable reports
    const deletableReports = ['reservations', 'payments', 'services', 'laundry', 'inhouse', 'balance'];
    if (deletableReports.includes(type) && (profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin')) {
      return [...headers, 'Actions'];
    }
    return headers;
  };

  const getReportData = (type: string): any[] => {
    const startDate = startOfDay(new Date(dateRange.start));
    const endDate = endOfDay(new Date(dateRange.end));

    switch (type) {
      case 'occupancy': {
        const occAnalytics = computeOccupancyAnalytics(
          rooms,
          reservations,
          {
            mode: 'range',
            day: dateRange.start,
            month: 0,
            year: new Date().getFullYear(),
            startDate: dateRange.start,
            endDate: dateRange.end,
          },
          {
            roomBlockings,
            oooHistory,
            hotel: hotelWithCatalog || hotel,
          }
        );
        return occAnalytics.dailyPoints.map((pt) => ({
          Date: pt.dateKey,
          'Total Rooms': pt.totalRooms,
          Occupied: pt.occupiedRooms,
          'Occupancy %': pt.totalRooms > 0 ? `${pt.occupancyRate.toFixed(1)}%` : '-',
        }));
      }
      case 'inhouse': {
        return reservations
          .filter(res => res.status === 'checked_in')
          .map(res => {
            const guest = guests.find(g => g.id === res.guestId);
            const bal = getReservationDisplaySummary(res).balance;
            return {
              Room: res.roomNumber,
              'Guest Name': res.guestName,
              Phone: res.guestPhone || guest?.phone || 'N/A',
              Email: res.guestEmail || guest?.email || 'N/A',
              Arrival: res.checkIn,
              Departure: res.checkOut,
              'Stay Duration': formatStayDuration(res.checkIn, res.checkOut, res.overstayNights || 0),
              'Payment Status': res.paymentStatus ? res.paymentStatus.toUpperCase() : (toKobo(bal) <= 0 ? 'PAID' : 'UNPAID'),
              Balance: bal,
              _id: res.id,
              _collection: 'reservations',
              _label: `In-House Reservation: ${res.guestName}`
            };
          });
      }
      case 'reservations': {
        return reservations
          .filter(res => {
            const checkInDate = new Date(res.checkIn);
            const createdDate = res.createdAt ? new Date(res.createdAt) : null;
            return isWithinInterval(checkInDate, { start: startDate, end: endDate }) ||
              (createdDate && isWithinInterval(createdDate, { start: startDate, end: endDate }));
          })
          .map(res => {
            const guest = guests.find(g => g.id === res.guestId);
            const disp = getReservationDisplaySummary(res);
            return {
              'Res #': (res.id || '').slice(-6).toUpperCase(),
              'Guest Name': res.guestName,
              Phone: res.guestPhone || guest?.phone || 'N/A',
              Room: res.roomNumber,
              Arrival: res.checkIn,
              Departure: res.checkOut,
              'Stay Duration': formatStayDuration(res.checkIn, res.checkOut, res.overstayNights || 0),
              Status: res.status.replace('_', ' ').toUpperCase(),
              'Total Charges': disp.totalCharges,
              'Total Paid': disp.totalPayments,
              Balance: disp.balance,
              _id: res.id,
              _collection: 'reservations',
              _label: `Reservation ${(res.id || '').slice(-6).toUpperCase()}`
            };
          });
      }
      case 'daily_sales': {
        const data: any[] = [];
        const activeHotel = hotelWithCatalog || hotel;
        const isFnbCat = (cat: string) =>
          ['restaurant', 'f & b', 'f&b', 'food', 'drink', 'bar', 'beverage'].includes(cat);
        let curr = new Date(startDate);
        while (curr <= endDate) {
          const dayStr = format(curr, 'yyyy-MM-dd');
          const dayEntries = ledgerEntries.filter(
            e => isValidPostedLedgerEntry(e) && safeFormatDate(e.timestamp, 'yyyy-MM-dd') === dayStr
          );

          const roomDebits = dayEntries
            .filter(e => !isRateAdjustmentEntry(e) && (e.category || '').toLowerCase().trim() === 'room' && e.type === 'debit')
            .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);
          const roomRateAdj = dayEntries
            .filter(e => isRateAdjustmentEntry(e))
            .reduce((acc, e) => acc + (e.type === 'debit' ? Number(e.amount) || 0 : -(Number(e.amount) || 0)), 0);
          const roomRev = round2(roomDebits + roomRateAdj);

          let fbRev = 0;
          let embeddedFnbTax = 0;
          for (const e of dayEntries) {
            const cat = (e.category || '').toLowerCase().trim();
            if (e.type !== 'debit' || isRateAdjustmentEntry(e) || !isFnbCat(cat)) continue;
            const split = activeHotel
              ? resolveFnbDebitTaxSplit(e, activeHotel, validLedgerEntries)
              : { preTaxAmount: Number(e.amount) || 0, embeddedExclusiveTax: 0 };
            fbRev += split.preTaxAmount;
            embeddedFnbTax += split.embeddedExclusiveTax;
          }
          fbRev = round2(fbRev);

          const postedTaxRev =
            dayEntries.filter(e => (e.category || '').toLowerCase().trim() === 'tax' && e.type === 'debit').reduce((acc, e) => acc + (Number(e.amount) || 0), 0) -
            dayEntries.filter(e => (e.category || '').toLowerCase().trim() === 'tax' && e.type === 'credit').reduce((acc, e) => acc + (Number(e.amount) || 0), 0);
          const taxRev = round2(postedTaxRev + embeddedFnbTax);

          const otherRev = round2(
            dayEntries
              .filter(e => {
                if (isRateAdjustmentEntry(e) || e.type !== 'debit') return false;
                const cat = (e.category || '').toLowerCase().trim();
                return cat !== 'room' && !isFnbCat(cat) && !['tax', 'payment', 'refund', 'transfer', 'city_ledger'].includes(cat);
              })
              .reduce((acc, e) => acc + (Number(e.amount) || 0), 0)
          );

          const paidCredits = dayEntries.filter(e => isActualPaymentLedgerEntry(e)).reduce((acc, e) => acc + (Number(e.amount) || 0), 0);
          const refundDebits = dayEntries.filter(e => ['refund', 'payment'].includes((e.category || '').toLowerCase().trim()) && e.type === 'debit').reduce((acc, e) => acc + (Number(e.amount) || 0), 0);
          const paidCollected = Math.max(0, round2(paidCredits - refundDebits));

          const totalExpected = round2(roomRev + fbRev + otherRev + taxRev);

          data.push({
            Date: dayStr,
            'Expected Room Rev': roomRev,
            'Expected F & B': fbRev,
            'Expected Other': otherRev,
            Taxes: taxRev,
            'Total Expected': totalExpected,
            'Actual Paid Collected': paidCollected,
            'Outstanding Balance': Math.max(0, round2(totalExpected - paidCollected))
          });
          curr = addDays(curr, 1);
        }
        return data;
      }
      case 'monthly_sales': {
        return computeMonthlySalesReportRows({
          reservations,
          hotel: hotelWithCatalog || hotel,
          ledgerEntries: validLedgerEntries,
        });
      }
      case 'payments': {
        return ledgerEntries
          .filter(e => isActualPaymentLedgerEntry(e))
          .map(e => {
            const res = reservations.find(r => r.id === e.reservationId);
            const staffMember = staff.find(s => s.id === e.postedBy || s.uid === e.postedBy);
            const source = e.settlementSource || (e.description?.includes('[F&B Outlet]') || e.description?.includes('F & B') ? 'F&B Outlet' : 'Front Desk');
            const payerName = res?.guestName || (e as any).guestName || (e as any).companyName || (e.description?.startsWith('Corporate Settlement:') ? e.description.split(':')[1]?.split('(')[0]?.trim() : 'Guest / Entity');
            return {
              Date: safeFormatDate(e.timestamp, 'yyyy-MM-dd HH:mm'),
              Guest: payerName,
              Room: res?.roomNumber || 'N/A',
              Method: e.description.split('via ')[1] || e.paymentMethod?.toUpperCase() || 'Cash',
              'Settlement Source': source,
              Reference: (res?.id || e.id || '').slice(-6).toUpperCase(),
              Amount: e.amount,
              'Recorded By': staffMember?.name || staffMember?.displayName || e.postedBy || 'System',
              'User Role': staffMember?.role || 'Staff',
              'Transaction ID': e.id,
              _id: e.id,
              _collection: 'ledger',
              _label: `Payment: ${e.description}`
            };
          });
      }
      case 'staff_payments': {
        return ledgerEntries
          .filter(e => isActualPaymentLedgerEntry(e))
          .map(e => {
            const res = reservations.find(r => r.id === e.reservationId);
            const staffMember = staff.find(s => s.id === e.postedBy || s.uid === e.postedBy);
            const source = e.settlementSource || (e.description?.includes('[F&B Outlet]') || e.description?.includes('F & B') ? 'F&B Outlet' : 'Front Desk');
            const payerName = res?.guestName || (e as any).guestName || (e as any).companyName || (e.description?.startsWith('Corporate Settlement:') ? e.description.split(':')[1]?.split('(')[0]?.trim() : 'Guest / Entity');
            return {
              'Staff Name': staffMember?.name || staffMember?.displayName || e.postedBy || 'System',
              'User Role': staffMember?.role || 'Staff',
              Date: safeFormatDate(e.timestamp, 'yyyy-MM-dd HH:mm'),
              Guest: payerName,
              Room: res?.roomNumber || 'N/A',
              Amount: e.amount,
              Method: e.description.split('via ')[1] || e.paymentMethod?.toUpperCase() || 'Cash',
              'Settlement Source': source,
              'Transaction ID': e.id,
            };
          });
      }
      case 'balance': {
        return reservations
          .filter(res => {
            const bal = getReservationDisplaySummary(res).balance;
            return res.status === 'checked_in' || (res.status === 'checked_out' && !isSettledKobo(bal));
          })
          .map(res => {
            const guest = guests.find(g => g.id === res.guestId);
            const disp = getReservationDisplaySummary(res);
            return {
              'Guest Name': res.guestName,
              Room: res.roomNumber,
              Status: res.status === 'checked_in' ? 'In-House' : 'Departed / Debtor',
              Phone: res.guestPhone || guest?.phone || 'N/A',
              'Total Charges': disp.totalCharges,
              'Total Paid': disp.totalPayments,
              Balance: disp.balance,
              _id: res.id,
              _collection: 'reservations',
              _label: `Balance Record: ${res.guestName}`
            };
          });
      }
      case 'rooms': {
        return rooms.map(room => {
          const roomRes = reservations.filter(r => r.roomId === room.id);
          const roomResIds = new Set(roomRes.map(r => r.id));
          const roomEntries = ledgerEntries.filter(e => e.reservationId && roomResIds.has(e.reservationId));
          const periodRoomRes = roomRes.filter(r => {
            if (r.status === 'cancelled' || r.status === 'no_show') {
              return roomEntries.some(e => e.reservationId === r.id);
            }
            const checkInDate = r.checkIn ? startOfDay(new Date(r.checkIn)) : null;
            let checkOutDate = r.checkOut ? endOfDay(new Date(r.checkOut)) : null;
            if (checkOutDate && !isNaN(checkOutDate.getTime()) && r.overstayNights && r.overstayNights > 0) {
              const ext = endOfDay(addDays(new Date(r.checkOut), r.overstayNights));
              if (ext > checkOutDate) checkOutDate = ext;
            }
            if (checkOutDate && !isNaN(checkOutDate.getTime()) && r.status === 'checked_in') {
              const today = endOfDay(new Date());
              if (today > checkOutDate) checkOutDate = today;
            }
            const createdDate = r.createdAt ? new Date(r.createdAt) : null;
            const overlapsRange = Boolean(
              checkInDate && checkOutDate &&
              !isNaN(checkInDate.getTime()) && !isNaN(checkOutDate.getTime()) &&
              checkInDate <= endDate && checkOutDate >= startDate
            );
            const createdInRange = Boolean(
              createdDate && !isNaN(createdDate.getTime()) &&
              isWithinInterval(createdDate, { start: startDate, end: endDate })
            );
            const hasEntriesInRange = roomEntries.some(e => e.reservationId === r.id);
            return overlapsRange || createdInRange || hasEntriesInRange;
          });

          const summaries = periodRoomRes.map(r => getReservationDisplaySummary(r));
          const expectedRevenue = Number(summaries.reduce((acc, s) => acc + s.totalCharges, 0).toFixed(2));
          const paidRevenue = Number(summaries.reduce((acc, s) => acc + s.totalPayments, 0).toFixed(2));
          const outstanding = Number(summaries.reduce((acc, s) => acc + Math.max(0, s.balance), 0).toFixed(2));
          
          return {
            'Room #': room.roomNumber,
            Type: room.type,
            Status: room.status.toUpperCase(),
            'Expected Revenue': expectedRevenue,
            'Paid Revenue': paidRevenue,
            'Outstanding Balance': outstanding,
            'Occupancy Count': roomRes.filter(r => r.status !== 'cancelled' && r.status !== 'no_show').length
          };
        });
      }
      case 'guests': {
        return guests.map(guest => {
          const guestRes = reservations.filter(r => r.guestId === guest.id || (guest.email && r.guestEmail && r.guestEmail.toLowerCase().trim() === guest.email.toLowerCase().trim()));
          const completedStays = guestRes.filter(r => r.status === 'checked_out').length;
          const activeStays = guestRes.filter(r => r.status === 'checked_in').length;
          const cancelledStays = guestRes.filter(r => r.status === 'cancelled').length;
          const noshowStays = guestRes.filter(r => r.status === 'no_show').length;
          const totalVisits = completedStays + activeStays;
          
          const pos = calculateGuestFinancialPosition(guest, guestRes, hotelWithCatalog || hotel, validLedgerEntries);
          const totalSpent = Math.max(0, pos.totalPayments - pos.totalRefunds);
          const taxAwareStats = computeGuestTaxAwareStats(guest, guestRes, validLedgerEntries);
          const revenueGenerated = guestRes.length > 0 ? taxAwareStats.totalCharges : pos.totalCharges;
          const taxAwareBal = taxAwareStats.balance;
          const outstandingDebt = guestRes.length > 0 ? Math.max(0, taxAwareBal) : Math.max(0, guest.ledgerBalance || 0);

          return {
            'Guest Name': guest.name,
            Email: guest.email,
            Phone: guest.phone,
            'Total Visits': totalVisits,
            'Completed Stays': completedStays,
            'Active Stays': activeStays,
            'Cancelled Stays': cancelledStays,
            'No-Show Stays': noshowStays,
            'Total Spent (Paid)': totalSpent,
            'Revenue Generated': revenueGenerated,
            'Outstanding Debt': outstandingDebt
          };
        });
      }
      case 'services': {
        return ledgerEntries
          .filter(e => ['restaurant', 'laundry', 'F & B', 'service'].includes(e.category) && e.type === 'debit')
          .map(e => ({
            Date: safeFormatDate(e.timestamp, 'yyyy-MM-dd HH:mm'),
            Service: e.category.toUpperCase(),
            Guest: reservations.find(r => r.id === e.reservationId)?.guestName || 'Unknown',
            Room: reservations.find(r => r.id === e.reservationId)?.roomNumber || 'N/A',
            Amount: e.amount,
            _id: e.id,
            _collection: 'ledger',
            _label: `${e.category.toUpperCase()} Service: ${e.amount}`
          }));
      }
      case 'laundry': {
        return ledgerEntries
          .filter(e => e.category === 'laundry' && e.type === 'debit')
          .map(e => ({
            Date: safeFormatDate(e.timestamp, 'yyyy-MM-dd HH:mm'),
            Guest: reservations.find(r => r.id === e.reservationId)?.guestName || 'Unknown',
            Room: reservations.find(r => r.id === e.reservationId)?.roomNumber || 'N/A',
            Description: e.description,
            Amount: e.amount,
            _id: e.id,
            _collection: 'ledger',
            _label: `Laundry: ${e.description}`
          }));
      }
      case 'staff_sales': {
        const staffSales: Record<string, { name: string; module: string; settlementSource: string; total: number; count: number }> = {};
        ledgerEntries.filter(e => e.type === 'debit').forEach(e => {
          const staffMember = staff.find(s => s.id === e.postedBy || s.uid === e.postedBy);
          const staffName = staffMember?.name || staffMember?.displayName || e.postedBy || 'System';
          const source = e.settlementSource || (e.category === 'F & B' || e.description?.includes('F & B') ? 'F&B Outlet' : 'Front Desk');
          const key = `${e.postedBy}_${e.category}_${source}`;
          if (!staffSales[key]) {
            staffSales[key] = { name: staffName, module: e.category, settlementSource: source, total: 0, count: 0 };
          }
          staffSales[key].total += e.amount;
          staffSales[key].count += 1;
        });
        return Object.values(staffSales).map(s => ({
          'Staff Name': s.name,
          Module: s.module.toUpperCase(),
          'Settlement Source': s.settlementSource,
          'Total Sales': s.total,
          Count: s.count
        }));
      }
      case 'profit_loss': {
        const periodFinance = validFinanceRecords.filter(r => {
          if (!r.timestamp) return false;
          return isWithinInterval(new Date(r.timestamp), { start: startDate, end: endDate });
        });
        const income = periodFinance.filter(r => r.type === 'income').reduce((acc, r) => acc + r.amount, 0);
        const expense = periodFinance.filter(r => r.type === 'expense').reduce((acc, r) => acc + r.amount, 0);
        return [
          { Description: 'Total Operating Income', Income: income, Expense: 0, Net: income },
          { Description: 'Total Operating Expense', Income: 0, Expense: expense, Net: -expense },
          { Description: 'Net Profit/Loss', Income: income, Expense: expense, Net: income - expense }
        ];
      }
      case 'expenses_detail': {
        return validFinanceRecords
          .filter(r => {
            if (r.type !== 'expense' || !r.timestamp) return false;
            return isWithinInterval(new Date(r.timestamp), { start: startDate, end: endDate });
          })
          .map(r => ({
            Date: safeFormatDate(r.timestamp, 'yyyy-MM-dd'),
            Category: r.category,
            Description: r.description,
            Amount: r.amount,
            Method: r.paymentMethod
          }));
      }
      case 'supplier_balances': {
        return suppliers.map((s: any) => ({
          Supplier: s.name,
          Category: s.category,
          Phone: s.phone,
          Balance: s.balance
        }));
      }
      case 'trial_balance': {
        return accounts.map((a: any) => ({
          Code: a.code,
          'Account Name': a.name,
          Type: a.type,
          Balance: a.balance
        }));
      }
      case 'balance_sheet': {
        return accounts.map((a: any) => ({
          Code: a.code,
          Account: a.name,
          Type: a.type,
          Balance: a.balance
        }));
      }
      case 'inventory_value': {
        return inventory.map((item: any) => ({
          Item: item.name,
          Category: item.category,
          Quantity: item.quantity,
          Unit: item.unit,
          Price: item.price || 0,
          'Total Value': (item.quantity || 0) * (item.price || 0)
        }));
      }
      case 'net_income': {
        const periodFinance = validFinanceRecords.filter(r => {
          if (!r.timestamp) return false;
          return isWithinInterval(new Date(r.timestamp), { start: startDate, end: endDate });
        });
        const income = periodFinance.filter(r => r.type === 'income').reduce((acc, r) => acc + r.amount, 0);
        const expense = periodFinance.filter(r => r.type === 'expense').reduce((acc, r) => acc + r.amount, 0);
        return [{
          Period: `${dateRange.start} to ${dateRange.end}`,
          'Total Income': income,
          'Total Expense': expense,
          'Net Income': income - expense
        }];
      }
      case 'taxation': {
        return ledgerEntries
          .filter(e => (e.category || '').toLowerCase() === 'tax' && (e.type === 'debit' || e.type === 'credit'))
          .map(e => {
            const res = reservations.find(r => r.id === e.reservationId);
            const staffMember = staff.find(s => s.id === e.postedBy || s.uid === e.postedBy);
            return {
              Date: safeFormatDate(e.timestamp, 'yyyy-MM-dd HH:mm'),
              'Tax Type': e.description.includes('(') ? e.description.split('(')[0].trim() : 'Tax/VAT',
              Description: e.description,
              Amount: e.type === 'credit' ? -e.amount : e.amount,
              'Reservation #': (res?.id || e.reservationId || '').slice(-6).toUpperCase(),
              'Guest Name': res?.guestName || 'N/A',
              'Recorded By': staffMember?.name || staffMember?.displayName || e.postedBy || 'System'
            };
          });
      }
      case 'occupancy_ratio': {
        const distinctRoomTypes = Array.from(new Set(rooms.map(r => r.type).filter(Boolean)));
        const activeHotel = hotelWithCatalog || hotel;
        return distinctRoomTypes.map(typeName => {
          const typeRooms = rooms.filter(r => r.type === typeName);
          const typeRoomIds = new Set(typeRooms.map(r => r.id));
          if (activeHotel) {
            const typeRes = reservations.filter(r => r.roomId && typeRoomIds.has(r.roomId));
            const typeResIds = new Set(typeRes.map(r => r.id));
            const typeLedger = validLedgerEntries.filter(e => e.reservationId && typeResIds.has(e.reservationId));
            const typeSnap = computeMorningFiveSnapshot({
              hotel: activeHotel,
              rooms: typeRooms,
              reservations: typeRes,
              ledgerEntries: typeLedger,
              roomBlockings,
              oooHistory,
              preset: 'custom',
              startDate: dateRange.start,
              endDate: dateRange.end,
            });
            const c = typeSnap.current;
            return {
              'Room Type': typeName,
              'Total Rooms': c.roomsAvailable,
              'Occupied Rooms': c.roomsSold,
              'Occupancy %': c.occupancyPct !== null ? `${c.occupancyPct.toFixed(1)}%` : '-',
              'Room Revenue': round2(c.netRoomRevenue),
              ADR: c.adr !== null ? round2(c.adr) : 0,
              RevPAR: c.revpar !== null ? round2(c.revpar) : 0,
            };
          }
          return {
            'Room Type': typeName,
            'Total Rooms': typeRooms.length,
            'Occupied Rooms': 0,
            'Occupancy %': '-',
            'Room Revenue': 0,
            ADR: 0,
            RevPAR: 0,
          };
        });
      }
      case 'source': {
        const sourceMap: Record<string, { count: number; nights: number; revenue: number }> = {};
        reservations
          .filter(r => {
            if (r.status === 'cancelled' || r.status === 'no_show') return false;
            const checkInDate = new Date(r.checkIn);
            const createdDate = r.createdAt ? new Date(r.createdAt) : null;
            return isWithinInterval(checkInDate, { start: startDate, end: endDate }) ||
              (createdDate && isWithinInterval(createdDate, { start: startDate, end: endDate }));
          })
          .forEach(r => {
            const src = r.bookingSource || r.source || (r.corporateId ? 'Corporate Account' : 'Front Desk / Walk-In');
            if (!sourceMap[src]) sourceMap[src] = { count: 0, nights: 0, revenue: 0 };
            const dur = calculateStayDuration(r.checkIn, r.checkOut, r.overstayNights, r.status, { res: r, hotel: hotelWithCatalog || hotel });
            const disp = getReservationDisplaySummary(r);
            sourceMap[src].count += 1;
            sourceMap[src].nights += dur.chargeableNights;
            sourceMap[src].revenue += disp.totalCharges;
          });
        return Object.entries(sourceMap).map(([src, d]) => ({
          'Booking Source': src,
          'Total Bookings': d.count,
          'Total Nights': d.nights,
          'Total Revenue': round2(d.revenue),
          'Avg Booking Value': d.count > 0 ? round2(d.revenue / d.count) : 0
        }));
      }
      case 'countries': {
        const countryMap: Record<string, { count: number; completed: number; active: number; spent: number }> = {};
        guests.forEach(g => {
          const c = g.nationality || (g as any).country || 'Domestic / Local';
          if (!countryMap[c]) countryMap[c] = { count: 0, completed: 0, active: 0, spent: 0 };
          countryMap[c].count += 1;
          const pos = calculateGuestFinancialPosition(g, reservations, hotelWithCatalog || hotel, validLedgerEntries);
          countryMap[c].spent += Math.max(0, pos.totalPayments - pos.totalRefunds);
        });
        reservations.forEach(r => {
          const g = guests.find(guest => guest.id === r.guestId);
          const c = g?.nationality || (g as any)?.country || 'Domestic / Local';
          if (countryMap[c]) {
            if (r.status === 'checked_out') countryMap[c].completed += 1;
            if (r.status === 'checked_in') countryMap[c].active += 1;
          }
        });
        return Object.entries(countryMap).map(([c, d]) => ({
          'Country / Nationality': c,
          'Total Guests': d.count,
          'Completed Stays': d.completed,
          'Active Stays': d.active,
          'Total Spent': d.spent
        }));
      }
      case 'overview': {
        return [
          { 'Performance Metric': 'Occupancy Rate', 'Current Value': stats.occupancy !== null ? `${stats.occupancy.toFixed(1)}%` : '-', 'Metric Description': 'Paid room-nights sold vs available room-nights (net of OOO & comps)' },
          { 'Performance Metric': 'RevPAR', 'Current Value': stats.revPar !== null ? formatForExport(stats.revPar) : '-', 'Metric Description': 'Net Room Revenue Per Available Room' },
          { 'Performance Metric': 'ADR', 'Current Value': stats.adr !== null ? formatForExport(stats.adr) : '-', 'Metric Description': 'Average Daily Rate (Net Room Revenue / Paid Rooms Sold)' },
          { 'Performance Metric': 'Total Guests', 'Current Value': `${stats.totalGuests}`, 'Metric Description': 'Total unique guests with recorded reservations' },
          { 'Performance Metric': 'Total Operating Revenue', 'Current Value': formatForExport(stats.totalRevenue), 'Metric Description': 'Combined gross billing and posted charges' },
          { 'Performance Metric': 'Corporate Revenue', 'Current Value': formatForExport(stats.corporateRevenue), 'Metric Description': 'Revenue billed under corporate accounts' },
          { 'Performance Metric': 'Individual Revenue', 'Current Value': formatForExport(stats.individualRevenue), 'Metric Description': 'Revenue billed under individual guests' }
        ];
      }
      default: return [];
    }
  };

  const exportPDF = () => {
    if ((hotel?.settings?.reporting?.allowExports === false) || (!hasPermission(profile, 'export_reports', customRoles) && profile?.role !== 'hotelAdmin' && profile?.role !== 'superAdmin')) {
      toast.error(hotel?.settings?.reporting?.allowExports === false ? 'Report exporting is disabled by hotel policy.' : 'Permission denied: You do not have permission to export reports.');
      return;
    }

    const reportLabel = reportTypes.find(r => r.id === activeReport)?.label || 'Report';
    const hotelName = hotel?.name || 'Hotel Property';
    const cleanHotel = hotelName.replace(/[^a-zA-Z0-9]/g, '_');
    
    // Add table (exclude 'Actions' column which contains action buttons)
    const headers = getReportHeaders(activeReport).filter(h => h !== 'Actions');
    const data = getReportData(activeReport);
    
    if (data.length === 0) {
      toast.info('No data records available to export for this period.');
      return;
    }

    const tableData = data.map(row => headers.map(header => {
      const val = row[header];
      if (typeof val === 'number' && !['Quantity', 'Nights', 'Count', 'Rooms', 'Occupied', 'Stays', 'Pax', 'Visits', 'Bookings', 'Guests'].some(k => header.includes(k))) {
        return formatForExport(val);
      }
      return val !== null && val !== undefined ? String(val) : '';
    }));

    exportTableToPDF({
      title: `${reportLabel}`,
      subtitle: `Official Hotel Performance & Operational Record`,
      hotelName,
      hotelAddress: hotel?.branding?.address,
      hotelPhone: hotel?.branding?.phone,
      hotelEmail: hotel?.branding?.email,
      dateRange: { start: dateRange.start, end: dateRange.end },
      generatedBy: profile?.displayName || profile?.name || profile?.email || 'Authorized Administrator',
      currency: currency,
      filename: `${cleanHotel}_${activeReport}_report_${dateRange.start}_to_${dateRange.end}.pdf`,
      headers,
      rows: tableData
    });

    toast.success("PDF exported successfully");
  };

  const handleDeleteRecord = async () => {
    if (!hotel?.id || !recordToDelete || !profile) return;
    
    setIsDeleting(true);
    try {
      const { id, collection: colName, label } = recordToDelete;
      await database.safeDelete(doc(db, 'hotels', hotel.id, colName, id), {
        hotelId: hotel.id,
        module: 'Reports',
        action: 'REPORT_RECORD_DELETE',
        details: `Deleted ${label} from ${activeReport} report`
      });
      
      // Log action is handled by safeDelete if auditLog provided, 
      // but the code originally had a separate activityLogs entry too.
      // I'll keep the specific activityLogs entry for consistency with current patterns 
      // if it adds more context. Actually, safe* methods handle activityLogs.

      toast.success('Record deleted successfully');
      
      // Refresh data locally by removing from state
      if (colName === 'reservations') {
        setReservations(prev => prev.filter(r => r.id !== id));
      } else if (colName === 'ledger') {
        setRawLedgerEntries(prev => prev.filter(e => e.id !== id));
        setLedgerEntries(prev => prev.filter(e => e.id !== id));
      } else if (colName === 'finance') {
        setFinanceRecords(prev => prev.filter(f => f.id !== id));
      }
      
    } catch (err: any) {
      handleFirestoreError(err, OperationType.DELETE, `hotels/${hotel.id}/${recordToDelete.collection}/${recordToDelete.id}`);
      toast.error('Failed to delete record');
    } finally {
      setIsDeleting(false);
      setRecordToDelete(null);
    }
  };

  const formatForExport = (amount: number) => {
    const val = round2(Number(amount) || 0);
    return `${currency} ${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  const exportExcel = () => {
    if ((hotel?.settings?.reporting?.allowExports === false) || (!hasPermission(profile, 'export_reports', customRoles) && profile?.role !== 'hotelAdmin' && profile?.role !== 'superAdmin')) {
      toast.error(hotel?.settings?.reporting?.allowExports === false ? 'Report exporting is disabled by hotel policy.' : 'Permission denied: You do not have permission to export reports.');
      return;
    }

    const headers = getReportHeaders(activeReport).filter(h => h !== 'Actions');
    const data = getReportData(activeReport);
    const reportLabel = reportTypes.find(r => r.id === activeReport)?.label || 'Report';
    
    if (data.length === 0) {
      toast.info('No data records available to export for this period.');
      return;
    }

    const worksheet = XLSX.utils.json_to_sheet(data.map(row => {
      const formattedRow: any = {};
      headers.forEach(header => {
        formattedRow[header] = row[header] !== undefined ? sanitizeExportValue(row[header]) : '';
      });
      return formattedRow;
    }));

    const cleanHotel = (hotel?.name || 'Hotel').replace(/[^a-zA-Z0-9]/g, '_');
    const safeSheetName = (reportLabel || 'Report').replace(/[:\\/?*\[\]]/g, ' ').trim().slice(0, 31) || 'Report';
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, safeSheetName);
    XLSX.writeFile(workbook, `${cleanHotel}_${activeReport}_report_${dateRange.start}_to_${dateRange.end}.xlsx`);
    toast.success("Excel exported successfully");
  };

  const COLORS = ['#10b981', '#3b82f6', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#06b6d4'];

  const [activeReport, setActiveReport] = useState('overview');

  useEffect(() => {
    setReportPage(1);
  }, [activeReport, dateRange.start, dateRange.end]);
  
  const reportTypes = [
    { id: 'overview', label: 'Overview', icon: PieChart },
    { id: 'breakfast_list', label: 'Automated Breakfast List', icon: Coffee },
    { id: 'dss_guest_report', label: 'DSS / Guest Register', icon: FileText },
    { id: 'post_stay_surveys', label: 'Guest Feedback & Surveys', icon: Sparkles },
    { id: 'occupancy', label: 'Daily Occupancy', icon: Bed },
    { id: 'inhouse', label: 'In House Guests', icon: Users },
    { id: 'occupancy_ratio', label: 'Occupancy Ratio', icon: BarChart3 },
    { id: 'reservations', label: 'Reservation Report', icon: Calendar },
    { id: 'source', label: 'Source Report', icon: Building2 },
    { id: 'rooms', label: 'Room Report', icon: Bed },
    { id: 'services', label: 'Service Report', icon: LayoutDashboard },
    { id: 'guests', label: 'Guest Report', icon: Users },
    { id: 'countries', label: 'Country Report', icon: Building2 },
    { id: 'daily_sales', label: 'Daily Sale Report', icon: TrendingUp },
    { id: 'monthly_sales', label: 'Monthly Sale Report', icon: TrendingUp },
    { id: 'payments', label: 'Payment Report', icon: CreditCard },
    { id: 'balance', label: 'Balance', icon: Wallet },
    { id: 'laundry', label: 'Daily Laundry Report', icon: Receipt },
    { id: 'staff_sales', label: 'Staff Sale Report', icon: Users },
    { id: 'staff_payments', label: 'Staff Payment Report', icon: CreditCard },
    { id: 'taxation', label: 'Taxation Report', icon: Receipt },
    { id: 'profit_loss', label: 'Profit & Loss', icon: TrendingUp, enterprise: true },
    { id: 'expenses_detail', label: 'Expense Detail', icon: TrendingUp, enterprise: true },
    { id: 'supplier_balances', label: 'Supplier Balances', icon: Building2, enterprise: true },
    { id: 'trial_balance', label: 'Trial Balance', icon: BarChart3, enterprise: true },
    { id: 'balance_sheet', label: 'Balance Sheet', icon: Wallet, enterprise: true },
    { id: 'inventory_value', label: 'Inventory Value Report', icon: LayoutDashboard, enterprise: true, module: 'inventory' },
    { id: 'net_income', label: 'Net Income Report', icon: BarChart3, enterprise: true },
  ];
  const visibleReportTypes = reportTypes.filter(r => {
    if (profile?.role === 'superAdmin') return true;
    if (r.enterprise && hotel?.plan !== 'enterprise') return false;
    if (r.module && !isModuleEnabled(hotel, r.module)) return false;
    
    // Role-based restrictions: Only users with Finance or Hotel Admin permissions can access financial reports
    const financialReportIds = [
      'daily_sales', 
      'monthly_sales', 
      'payments', 
      'staff_sales', 
      'staff_payments', 
      'taxation', 
      'profit_loss', 
      'expenses_detail', 
      'supplier_balances', 
      'trial_balance', 
      'balance_sheet', 
      'net_income'
    ];
    if (!canViewFinances && financialReportIds.includes(r.id)) {
      return false;
    }

    // Check for restrictive settings
    const settings = hotel?.settings?.reporting;
    if (settings?.restrictSensitiveReports && !['hotelAdmin', 'superAdmin'].includes(profile?.role || '') && profile?.staffRole !== 'manager') {
      if (['profit_loss', 'revenue_analysis', 'financial_ledger', 'expenses_detail', 'trial_balance', 'balance_sheet', 'net_income'].includes(r.id)) return false;
    }

    if (r.id === 'breakfast_list' && !isPMSModuleAssigned(profile, 'breakfast_list', customRoles, hotel)) return false;
    if (r.id === 'dss_guest_report' && !isPMSModuleAssigned(profile, 'dss_report', customRoles, hotel)) return false;

    if (settings?.allowRevenueAnalytics === false && ['revenue_analysis', 'profit_loss', 'daily_sales', 'monthly_sales', 'net_income'].includes(r.id)) return false;
    if (settings?.allowOccupancyAnalytics === false && ['occupancy_rate', 'occupancy', 'occupancy_ratio'].includes(r.id)) return false;

    return true;
  });

  return (
    <div id="reports-analytics-print-container" className="p-8 space-y-8 print:p-2 print:space-y-4 print:bg-white print:text-black">
      {/* Print-Only Official Report Header */}
      <div className="hidden print:block text-black p-4 mb-4 border-b-2 border-black bg-white">
        <div className="flex justify-between items-start">
          <div>
            <h1 className="text-2xl font-black uppercase text-black">{hotel?.name || 'Hotel Property'}</h1>
            {hotel?.branding?.address && <p className="text-xs text-zinc-700">{hotel.branding.address}</p>}
            {hotel?.branding?.phone && <p className="text-xs text-zinc-700">Phone: {hotel.branding.phone}</p>}
            <h2 className="text-base font-bold uppercase mt-2 text-zinc-900">
              {reportTypes.find(r => r.id === activeReport)?.label || 'Performance Report'}
            </h2>
          </div>
          <div className="text-right text-xs">
            <p className="font-bold">OFFICIAL REPORT</p>
            <p className="text-zinc-600">Period: {dateRange.start} – {dateRange.end}</p>
            <p className="text-zinc-600">Printed: {format(new Date(), 'yyyy-MM-dd HH:mm')}</p>
            <p className="text-zinc-600">Staff: {profile?.displayName || profile?.username || 'Authorized Staff'}</p>
          </div>
        </div>
      </div>

      <header className="flex flex-col lg:flex-row lg:items-center justify-between gap-6 print:hidden">
        <div>
          <h1 className="text-3xl font-bold text-zinc-50 tracking-tight">Reports & Analytics</h1>
          <p className="text-zinc-400">Monitor hotel performance and trends</p>
        </div>
        
        <div className="flex flex-wrap items-center gap-4">
          {(hotel?.settings?.reporting?.allowFiltering ?? true) ? (
            <div className="flex items-center gap-2 bg-zinc-900 border border-zinc-800 p-2 rounded-xl relative">
              <Calendar size={18} className="text-emerald-500 ml-2 pointer-events-none" />
              <input 
                type="date" 
                value={dateRange.start}
                onChange={(e) => setDateRange({ ...dateRange, start: e.target.value })}
                className="bg-transparent text-zinc-50 text-sm outline-none border-none p-1 appearance-none"
               
              />
              <span className="text-zinc-600">to</span>
              <input 
                type="date" 
                value={dateRange.end}
                onChange={(e) => setDateRange({ ...dateRange, end: e.target.value })}
                className="bg-transparent text-zinc-50 text-sm outline-none border-none p-1 appearance-none"
               
              />
            </div>
          ) : (
            <div className="flex items-center gap-2 bg-zinc-900/60 border border-zinc-800 px-3 py-2 rounded-xl text-xs text-zinc-400">
              <Calendar size={16} className="text-emerald-500" />
              <span>{dateRange.start} to {dateRange.end}</span>
            </div>
          )}

          <div className="flex gap-2">
            {(hasPermission(profile, 'print_reports', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
              <button 
                onClick={() => {
                  const reportTitle = reportTypes.find(r => r.id === activeReport)?.label || 'Report';
                  const targetElement = (activeReport === 'breakfast_list' && document.getElementById('breakfast-manifest-print-container'))
                    || (activeReport === 'dss_guest_report' && document.getElementById('dss-guest-report-print-container'))
                    || document.getElementById('reports-analytics-print-container');

                  const isLandscape = activeReport === 'dss_guest_report' || activeReport === 'financial_ledger';

                  printDocument(targetElement, {
                    title: `${hotel?.name || 'Hotel'}_${reportTitle}_${dateRange.start}_to_${dateRange.end}`,
                    pageSize: isLandscape ? 'A4 landscape' : 'A4 portrait',
                    pageMargin: '8mm',
                    landscape: isLandscape
                  });
                }}
                className="bg-zinc-900 border border-zinc-800 text-zinc-50 px-4 py-2 rounded-xl font-bold flex items-center gap-2 hover:bg-zinc-800 transition-all active:scale-95"
                title="Print Report"
              >
                <Printer size={18} className="text-zinc-300" />
                Print
              </button>
            )}
            {(hotel?.settings?.reporting?.allowExports ?? true) && (hasPermission(profile, 'export_reports', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
              <>
                <button 
                  onClick={exportPDF}
                  className="bg-zinc-900 border border-zinc-800 text-zinc-50 px-4 py-2 rounded-xl font-bold flex items-center gap-2 hover:bg-zinc-800 transition-all active:scale-95"
                >
                  <FileText size={18} className="text-red-500" />
                  PDF
                </button>
                <button 
                  onClick={exportExcel}
                  className="bg-zinc-900 border border-zinc-800 text-zinc-50 px-4 py-2 rounded-xl font-bold flex items-center gap-2 hover:bg-zinc-800 transition-all active:scale-95"
                >
                  <FileSpreadsheet size={18} className="text-emerald-500" />
                  Excel
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      <div className="flex flex-col lg:flex-row gap-8 print:block">
        {/* Sidebar Navigation */}
        <div className="w-full lg:w-64 flex-shrink-0 space-y-1 max-h-[calc(100vh-200px)] overflow-y-auto pr-2 custom-scrollbar print:hidden">
          {visibleReportTypes.map((item) => (
            <button
              key={item.id}
              onClick={() => setActiveReport(item.id)}
              className={cn(
                "w-full flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-bold transition-all",
                activeReport === item.id 
                  ? "bg-emerald-500 text-zinc-50 shadow-lg shadow-emerald-500/20" 
                  : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
              )}
            >
              <item.icon size={18} />
              {item.label}
            </button>
          ))}
        </div>

        {/* Main Content Area */}
        <div className="flex-1 min-w-0">
          {activeReport === 'overview' && (
            <div className="space-y-8">
      <div className={cn("grid gap-3", canViewFinances ? "grid-cols-2 lg:grid-cols-4" : "grid-cols-2")}>
        <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl">
          <div className="flex items-center justify-between mb-2">
            <div className="p-1.5 rounded-lg bg-blue-500/10 text-blue-500">
              <Bed size={16} />
            </div>
          </div>
          <div className="text-xl font-bold text-zinc-50 mb-0.5 font-mono tabular-nums">
            {stats.occupancy !== null ? `${stats.occupancy.toFixed(1)}%` : '-'}
          </div>
          <div className="text-[9px] font-bold text-zinc-500 uppercase tracking-widest">Occupancy Rate</div>
        </div>
        {canViewFinances && (
          <>
            <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl">
              <div className="flex items-center justify-between mb-2">
                <div className="p-1.5 rounded-lg bg-emerald-500/10 text-emerald-500">
                  <TrendingUp size={16} />
                </div>
              </div>
              <div className="text-xl font-bold text-zinc-50 mb-0.5 font-mono tabular-nums">
                {stats.revPar !== null ? formatCurrency(stats.revPar, currency, exchangeRate) : '-'}
              </div>
              <div className="text-[9px] font-bold text-zinc-500 uppercase tracking-widest">RevPAR</div>
            </div>
            <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl">
              <div className="flex items-center justify-between mb-2">
                <div className="p-1.5 rounded-lg bg-purple-500/10 text-purple-500">
                  <TrendingUp size={16} />
                </div>
              </div>
              <div className="text-xl font-bold text-zinc-50 mb-0.5 font-mono tabular-nums">
                {stats.adr !== null ? formatCurrency(stats.adr, currency, exchangeRate) : '-'}
              </div>
              <div className="text-[9px] font-bold text-zinc-500 uppercase tracking-widest">ADR</div>
            </div>
          </>
        )}
        <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl">
          <div className="flex items-center justify-between mb-2">
            <div className="p-1.5 rounded-lg bg-amber-500/10 text-amber-500">
              <Users size={16} />
            </div>
          </div>
          <div className="text-xl font-bold text-zinc-50 mb-0.5">{stats.totalGuests}</div>
          <div className="text-[9px] font-bold text-zinc-500 uppercase tracking-widest">Total Guests</div>
        </div>
      </div>

      {canViewFinances && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
          <div className="bg-zinc-900 border border-zinc-800 p-6 rounded-2xl">
            <h3 className="font-bold text-zinc-50 mb-6">Revenue Trend</h3>
            <div className="h-[300px] w-full min-w-0 relative" style={{ minHeight: 300, width: '100%' }}>
              <ResponsiveContainer width="100%" height="100%" minWidth={100} minHeight={250} debounce={50} initialDimension={{ width: 500, height: 300 }}>
                <AreaChart data={revenueData}>
                  <defs>
                    <linearGradient id="colorRev" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#10b981" stopOpacity={0.3}/>
                      <stop offset="95%" stopColor="#10b981" stopOpacity={0}/>
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke={isLight ? "#dce2eb" : "#27272a"} vertical={false} />
                  <XAxis dataKey="name" stroke={isLight ? "#64748b" : "#71717a"} fontSize={12} tickLine={false} axisLine={false} />
                  <YAxis stroke={isLight ? "#64748b" : "#71717a"} fontSize={12} tickLine={false} axisLine={false} tickFormatter={(value) => currency === 'USD' ? `$${round2(value/exchangeRate).toFixed(2)}` : `₦${round2(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`} />
                  <Tooltip 
                    contentStyle={isLight
                      ? { backgroundColor: '#f8f9fb', border: '1px solid #cbd5e1', borderRadius: '8px', color: '#0f172a', boxShadow: '0 8px 20px rgba(15,23,42,0.08)' }
                      : { backgroundColor: '#18181b', border: '1px solid #27272a', borderRadius: '8px' }
                    }
                    itemStyle={{ color: isLight ? '#047857' : '#10b981' }}
                    formatter={(value: number) => formatCurrency(value, currency, exchangeRate)}
                  />
                  <Area type="monotone" dataKey="revenue" stroke={isLight ? "#059669" : "#10b981"} fillOpacity={1} fill="url(#colorRev)" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="bg-zinc-900 border border-zinc-800 p-6 rounded-2xl">
            <h3 className="font-bold text-zinc-50 mb-6">Revenue Mix</h3>
            <div className="h-[300px] w-full min-w-0 relative" style={{ minHeight: 300, width: '100%' }}>
              <ResponsiveContainer width="100%" height="100%" minWidth={100} minHeight={250} debounce={50} initialDimension={{ width: 500, height: 300 }}>
                <PieChart>
                  <Pie
                    data={corporateData}
                    cx="50%"
                    cy="50%"
                    innerRadius={60}
                    outerRadius={80}
                    paddingAngle={5}
                    dataKey="value"
                  >
                    {corporateData.map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip 
                    contentStyle={isLight
                      ? { backgroundColor: '#f8f9fb', border: '1px solid #cbd5e1', borderRadius: '8px', color: '#0f172a', boxShadow: '0 8px 20px rgba(15,23,42,0.08)' }
                      : { backgroundColor: '#18181b', border: '1px solid #27272a', borderRadius: '8px' }
                    }
                    formatter={(value: number) => formatCurrency(value, currency, exchangeRate)}
                  />
                </PieChart>
              </ResponsiveContainer>
            </div>
            <div className="flex justify-center gap-6 mt-4">
              {corporateData.map((entry, index) => (
                <div key={entry.name} className="flex items-center gap-2">
                  <div className="w-3 h-3 rounded-full" style={{ backgroundColor: COLORS[index] }} />
                  <span className="text-xs text-zinc-400">{entry.name}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
            </div>
          )}

          {activeReport === 'post_stay_surveys' && hotel && (
            <PostStaySurveys hotelId={hotel.id} currency={currency} exchangeRate={exchangeRate} />
          )}

          {activeReport === 'breakfast_list' && isPMSModuleAssigned(profile, 'breakfast_list', customRoles, hotel) && (
            <div className="space-y-4">
              <BreakfastList />
            </div>
          )}

          {activeReport === 'dss_guest_report' && isPMSModuleAssigned(profile, 'dss_report', customRoles, hotel) && (
            <div className="space-y-4">
              <DSSGuestReport />
            </div>
          )}

          {activeReport !== 'overview' && activeReport !== 'post_stay_surveys' && activeReport !== 'breakfast_list' && activeReport !== 'dss_guest_report' && (
            <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
        <div className="p-4 border-b border-zinc-800 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h3 className="font-bold text-zinc-50 text-sm">{reportTypes.find(r => r.id === activeReport)?.label}</h3>
            <p className="text-[10px] text-zinc-500 font-medium">Detailed report: {dateRange.start} – {dateRange.end}</p>
          </div>
          {(hotel?.settings?.reporting?.allowExports ?? true) && (hasPermission(profile, 'export_reports', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
            <div className="flex gap-2">
              <button 
                onClick={exportExcel}
                className="flex items-center gap-2 px-3 py-1.5 bg-zinc-950 border border-zinc-800 text-zinc-400 rounded-lg hover:text-zinc-50 transition-colors text-[10px] font-black uppercase tracking-widest"
              >
                <FileSpreadsheet size={12} />
                Excel
              </button>
              <button 
                onClick={exportPDF}
                className="flex items-center gap-2 px-3 py-1.5 bg-emerald-500 text-black rounded-lg transition-all text-[10px] font-black uppercase tracking-widest active:scale-95"
              >
                <FileText size={12} />
                PDF
              </button>
            </div>
          )}
        </div>
              
              {(() => {
                const reportRows = getReportData(activeReport);
                const pagedRows = reportRows.slice((reportPage - 1) * reportPageSize, reportPage * reportPageSize);
                const headers = getReportHeaders(activeReport);
                return (
                  <>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left">
                        <thead className="bg-zinc-950 border-b border-zinc-800">
                          <tr className="text-[10px] text-zinc-500 uppercase font-bold tracking-wider">
                            {headers.map(header => (
                              <th key={header} className="px-6 py-4">{header}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-800">
                          {reportRows.length === 0 ? (
                            <tr>
                              <td colSpan={headers.length} className="px-6 py-12 text-center text-zinc-500 italic">
                                No data found for this period
                              </td>
                            </tr>
                          ) : (
                            pagedRows.map((row, i) => (
                              <tr key={i} className="hover:bg-zinc-800/50 transition-colors">
                                {Object.entries(row).filter(([key]) => !key.startsWith('_')).map(([key, val]: [string, any], j) => (
                                  <td key={j} className="px-6 py-4 text-sm text-zinc-400">
                                    {typeof val === 'number' && !['Quantity', 'Nights', 'Count', 'Rooms', 'Occupied', 'Stays', 'Pax', 'Visits', 'Bookings', 'Guests'].some(k => key.includes(k))
                                      ? formatCurrency(val, currency, exchangeRate)
                                      : val}
                                  </td>
                                ))}
                                {row._id && row._collection && (
                                  <td className="px-6 py-4 text-right">
                                    <button
                                      onClick={() => setRecordToDelete({ id: row._id, collection: row._collection, label: row._label || 'Record' })}
                                      className="p-2 text-zinc-500 hover:text-red-500 hover:bg-red-500/10 rounded-lg transition-all"
                                      title="Delete Record"
                                    >
                                      <Trash2 size={16} />
                                    </button>
                                  </td>
                                )}
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                    <Pagination
                      currentPage={reportPage}
                      totalItems={reportRows.length}
                      pageSize={reportPageSize}
                      onPageChange={setReportPage}
                      onPageSizeChange={setReportPageSize}
                      pageSizeOptions={[10, 15, 25, 50]}
                      itemLabel="records"
                    />
                  </>
                );
              })()}
            </div>
          )}
        </div>
      </div>

      <ConfirmModal
        isOpen={!!recordToDelete}
        title="Delete Record"
        message={`Are you sure you want to delete "${recordToDelete?.label}"? This action cannot be undone and will affect hotel balances and statistics.`}
        onConfirm={handleDeleteRecord}
        onCancel={() => setRecordToDelete(null)}
        type="danger"
        confirmText="Delete Permanently"
        isLoading={isDeleting}
      />
    </div>
  );
}
