import React, { useEffect, useState, useMemo, useCallback } from 'react';
import { collection, query, orderBy, addDoc, where, onSnapshot, doc, updateDoc, getDoc, deleteDoc, increment } from 'firebase/firestore';
import { db, handleFirestoreError } from '../firebase';
import { database } from '../utils/database';
import { useAuth } from '../contexts/AuthContext';
import { FinanceRecord, OperationType, Guest, Reservation, Room, Supplier, Account, PurchaseOrder, Commission, InventoryItem, CorporateAccount, LedgerEntry, CityLedgerInvoice } from '../types';
import { settleLedger, refundGuest, validateRefundRequest } from '../services/ledgerService';
import { reconcileFinanceRecords, reconcileLedgerEntries, isActualPaymentLedgerEntry, calculateGuestFinancialPosition } from '../services/financialService';
import { computeReservationTaxAwareDisplay } from '../utils/receiptStayReconciliation';
import { canProcessRefund } from '../utils/policyUtils';
import { showPolicyBlockedToast } from '../utils/policyToast';
import { syncDailyCharges } from '../services/financeService';
import { subscribeCityLedgerInvoices } from '../services/cityLedgerService';
import { useRequestManager } from '../contexts/RequestManagerContext';
import { GuestFolio } from './GuestFolio';
import { CorporateFolio } from './CorporateFolio';
import { CityLedgerAgeingAndReconciliationPanel } from './CityLedgerPanels';
import { SafeModalBoundary } from './SafeModalBoundary';
import { OutstandingGuestLedger } from './OutstandingGuestLedger';
import { RevenueHeatmap } from './RevenueHeatmap';
import { 
  DollarSign, 
  TrendingUp, 
  TrendingDown, 
  Plus,
  Search,
  Calendar,
  Flame,
  Filter,
  Download,
  Wallet,
  ArrowUpRight,
  ArrowDownRight,
  PieChart,
  BarChart3,
  ChevronRight,
  CreditCard,
  Banknote,
  Send,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Building2,
  FileText,
  Users,
  History,
  LayoutDashboard,
  Receipt,
  ArrowLeftRight,
  Percent,
  Trash2,
  PlusCircle,
  XCircle,
  Lock
} from 'lucide-react';
import { cn, formatCurrency, exportToCSV, safeStringify } from '../utils';
import { exportTableToPDF } from '../utils/pdfExport';
import { fuzzySearch } from '../utils/searchUtils';
import { format, isToday, isValid, startOfMonth, endOfMonth, isWithinInterval, subMonths, startOfDay, addDays, endOfDay, differenceInDays, isAfter, parseISO, eachDayOfInterval } from 'date-fns';
import { motion, AnimatePresence } from 'motion/react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell } from 'recharts';
import { toast } from 'sonner';
import { calculateBilling, getReservationLiveBalance, calculateGuestAccount } from '../utils/billingEngine';
import { calculateBookedRoomTotal } from '../utils/rateSnapshot';
import { calculateStayDuration, formatStayDuration, StayDurationDisplay, safeFormatDate } from '../utils/dateUtils';
import { Pagination } from './Pagination';
import { DateFilterControl, DateFilterValue, getDefaultDateFilter, matchesDateFilter } from './DateFilterControl';
import { hasPermission } from '../utils/permissions';

export function Finance() {
  const { hotel, profile, currency, exchangeRate, customRoles, theme } = useAuth();
  const isLight = theme === 'light';
  const { executeRequest, isPending } = useRequestManager();
  const [records, setRecords] = useState<FinanceRecord[]>([]);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showAddSupplierModal, setShowAddSupplierModal] = useState(false);
  const [showPaySupplierModal, setShowPaySupplierModal] = useState<Supplier | null>(null);
  const [showAddAccountModal, setShowAddAccountModal] = useState(false);
  const [showAddPOModal, setShowAddPOModal] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterType, setFilterType] = useState<'all' | 'income' | 'expense' | 'refunds'>('all');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [methodFilter, setMethodFilter] = useState('all');
  const [transactionDateFilter, setTransactionDateFilter] = useState<DateFilterValue>(() => getDefaultDateFilter());
  const [transactionPage, setTransactionPage] = useState(1);
  const [transactionPageSize, setTransactionPageSize] = useState(15);

  // City Ledger / Guest Accounts state
  const [ledgerSearchQuery, setLedgerSearchQuery] = useState('');
  const [ledgerDateFilter, setLedgerDateFilter] = useState<DateFilterValue>(() => ({ ...getDefaultDateFilter(), mode: 'all' }));
  const [ledgerBalanceType, setLedgerBalanceType] = useState<'all' | 'debt' | 'credit'>('all');
  const [ledgerPage, setLedgerPage] = useState(1);
  const [ledgerPageSize, setLedgerPageSize] = useState(10);
  const [corpAccountsPage, setCorpAccountsPage] = useState(1);
  const [corpAccountsPageSize, setCorpAccountsPageSize] = useState(10);
  const [agingPage, setAgingPage] = useState(1);
  const [agingPageSize, setAgingPageSize] = useState(10);
  const [debtorsPage, setDebtorsPage] = useState(1);
  const [debtorsPageSize, setDebtorsPageSize] = useState(10);
  const [suppliersPage, setSuppliersPage] = useState(1);
  const [suppliersPageSize, setSuppliersPageSize] = useState(10);
  const [expensesPage, setExpensesPage] = useState(1);
  const [expensesPageSize, setExpensesPageSize] = useState(15);
  const [accountsPage, setAccountsPage] = useState(1);
  const [accountsPageSize, setAccountsPageSize] = useState(15);
  const [posPage, setPosPage] = useState(1);
  const [posPageSize, setPosPageSize] = useState(10);
  const [commissionsPage, setCommissionsPage] = useState(1);
  const [commissionsPageSize, setCommissionsPageSize] = useState(10);
  const [paymentsPage, setPaymentsPage] = useState(1);
  const [paymentsPageSize, setPaymentsPageSize] = useState(15);
  const [newRecord, setNewRecord] = useState({
    description: '',
    amount: 0,
    type: 'income' as 'income' | 'expense',
    category: 'Room Revenue',
    paymentMethod: 'cash' as 'cash' | 'card' | 'transfer'
  });

  const [payData, setPayData] = useState({ amount: 0, method: 'cash' as const, notes: '' });

  const [newSupplier, setNewSupplier] = useState({
    name: '',
    email: '',
    phone: '',
    address: '',
    category: 'Supplies',
    balance: 0
  });

  const [newAccount, setNewAccount] = useState({
    code: '',
    name: '',
    type: 'asset' as Account['type'],
    description: '',
    balance: 0
  });

  const [newPO, setNewPO] = useState({
    supplierId: '',
    items: [] as PurchaseOrder['items'],
    totalAmount: 0,
    status: 'pending' as const,
    paymentStatus: 'unpaid' as const,
    dueDate: format(addDays(new Date(), 7), 'yyyy-MM-dd')
  });

  const [reportFilter, setReportFilter] = useState({
    startDate: format(startOfMonth(new Date()), 'yyyy-MM-dd'),
    endDate: format(new Date(), 'yyyy-MM-dd'),
    category: 'all'
  });

  const [hasPermissionError, setHasPermissionError] = useState(false);
  const [activeTab, setActiveTab] = useState<'overview' | 'revenue_heatmap' | 'transactions' | 'ledger' | 'city_ledger' | 'debtors' | 'ar_debt_ledger' | 'suppliers' | 'accounts' | 'expenses' | 'pos' | 'commissions' | 'payments' | 'reports' | 'diagnostics'>('overview');
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [purchaseOrders, setPurchaseOrders] = useState<PurchaseOrder[]>([]);
  const [commissions, setCommissions] = useState<Commission[]>([]);
  const [inventoryItems, setInventoryItems] = useState<InventoryItem[]>([]);
  const [guests, setGuests] = useState<Guest[]>([]);
  const [corporateAccounts, setCorporateAccounts] = useState<CorporateAccount[]>([]);
  const [cityLedgerInvoices, setCityLedgerInvoices] = useState<CityLedgerInvoice[]>([]);
  const [selectedCityLedgerFolioAccount, setSelectedCityLedgerFolioAccount] = useState<CorporateAccount | null>(null);
  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [catalogRoomTypes, setCatalogRoomTypes] = useState<any[]>([]);
  const [catalogCorporateRates, setCatalogCorporateRates] = useState<any[]>([]);
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([]);
  const [ledgerLoaded, setLedgerLoaded] = useState(false);
  const [resLoaded, setResLoaded] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const validLedgerEntries = useMemo(() => {
    return reconcileLedgerEntries(ledgerEntries, reservations, resLoaded);
  }, [ledgerEntries, reservations, resLoaded]);

  const validRecords = useMemo(() => {
    return reconcileFinanceRecords(records, ledgerEntries, reservations, {
      ledgerLoaded,
      reservationsLoaded: resLoaded
    });
  }, [records, ledgerEntries, reservations, ledgerLoaded, resLoaded]);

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

  const computeGuestTaxAwareBalance = useCallback(
    (guest: Guest, guestResList: Reservation[], scopedLedger: LedgerEntry[]): number => {
      if (!hotelWithCatalog || guestResList.length === 0) {
        return calculateGuestFinancialPosition(guest, [], hotelWithCatalog, scopedLedger).outstandingBalance;
      }
      const resIds = new Set(guestResList.map((r) => r.id));
      let totalBal = 0;
      for (const r of guestResList) {
        const rLedger = scopedLedger.filter((e) => e.reservationId === r.id);
        const disp = computeReservationTaxAwareDisplay(r, hotelWithCatalog, rLedger, {
          taxVisibilityField: 'showOnFolio',
        });
        totalBal += disp.balance;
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
        totalBal += calculateGuestFinancialPosition(
          guest,
          [],
          hotelWithCatalog,
          unlinkedGuestEntries
        ).outstandingBalance;
      }
      return Number(totalBal.toFixed(2));
    },
    [hotelWithCatalog]
  );

  const guestLiveBalances = useMemo(() => {
    const balanceMap: Record<string, number> = {};
    if (!guests.length) return balanceMap;

    guests.forEach(guest => {
      const guestAllRes = reservations.filter(r =>
        r.guestId === guest.id ||
        (Boolean(guest.email) && Boolean(r.guestEmail) && r.guestEmail?.toLowerCase().trim() === guest.email?.toLowerCase().trim())
      );

      balanceMap[guest.id] = computeGuestTaxAwareBalance(guest, guestAllRes, validLedgerEntries);
    });

    return balanceMap;
  }, [guests, reservations, validLedgerEntries, computeGuestTaxAwareBalance]);

  const getGuestLiveBalance = useCallback((guest: Guest) => {
    if (guestLiveBalances[guest.id] !== undefined) {
      return guestLiveBalances[guest.id];
    }
    const guestRes = reservations.filter(r =>
      r.guestId === guest.id || (Boolean(guest.email) && Boolean(r.guestEmail) && r.guestEmail?.toLowerCase().trim() === guest.email?.toLowerCase().trim())
    );
    return computeGuestTaxAwareBalance(guest, guestRes, validLedgerEntries);
  }, [guestLiveBalances, reservations, validLedgerEntries, computeGuestTaxAwareBalance]);

  // Non-corporate guest balance helper used strictly when summing guests + corporateAccounts together
  // so corporate-linked stays are not double-counted in City Ledger aggregate totals
  const getGuestNonCorporateLiveBalance = useCallback((guest: Guest) => {
    const guestRes = reservations.filter(r =>
      r.guestId === guest.id || (Boolean(guest.email) && Boolean(r.guestEmail) && r.guestEmail?.toLowerCase().trim() === guest.email?.toLowerCase().trim())
    );
    const individualRes = guestRes.filter(r => !r.corporateId);
    if (individualRes.length > 0) {
      return computeGuestTaxAwareBalance(guest, individualRes, validLedgerEntries);
    }
    if (guestRes.length > 0) return 0;
    return calculateGuestFinancialPosition(guest, [], hotelWithCatalog, validLedgerEntries).outstandingBalance;
  }, [reservations, hotelWithCatalog, validLedgerEntries, computeGuestTaxAwareBalance]);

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

  const categories = {
    income: ['Room Revenue', 'Restaurant', 'Laundry', 'Events', 'Other'],
    expense: ['Salaries', 'Maintenance', 'Utilities', 'Supplies', 'Marketing', 'Taxes', 'Other']
  };

  const [paymentsSearch, setPaymentsSearch] = useState('');
  const [paymentsMethodFilter, setPaymentsMethodFilter] = useState<string>('all');

  useEffect(() => {
    setDebtorsPage(1);
  }, [searchQuery]);

  useEffect(() => {
    setPaymentsPage(1);
  }, [paymentsSearch, paymentsMethodFilter]);

  const allIncomeCategories = useMemo(() => {
    const dynamic = new Set<string>(categories.income);
    validRecords.filter(r => r.type === 'income').forEach(r => {
      if (r.category && r.category.trim()) dynamic.add(r.category.trim());
    });
    return Array.from(dynamic);
  }, [validRecords, categories.income]);

  const unifiedPayments = useMemo(() => {
    const list: Array<{
      id: string;
      timestamp: string;
      payer: string;
      roomNumber: string;
      amount: number;
      method: string;
      source: string;
      description: string;
      recordedBy: string;
    }> = [];

    const seenIds = new Set<string>();
    const seenInvoiceOrRefIds = new Set<string>();
    const ledgerPaymentsList = validLedgerEntries.filter(
      e => isActualPaymentLedgerEntry(e) && (e as any).paymentMethod !== 'deposit' && (e as any).fromGuestDeposit !== true
    );

    // 1. From live ledger credits (actual payments collected, excluding AR city ledger transfers)
    ledgerPaymentsList
      .forEach(e => {
        if (e.id) seenIds.add(e.id);
        if (e.referenceId) seenInvoiceOrRefIds.add(e.referenceId);
        const res = reservations.find(r => r.id === e.reservationId);
        const payer = res?.guestName || (e as any).guestName || (e as any).companyName ||
          (e.description?.startsWith('Corporate Settlement:') ? e.description.split(':')[1]?.split('(')[0]?.trim() : '') ||
          'Guest / Entity';
        const method = e.paymentMethod || e.description?.match(/via\s+(\w+)/i)?.[1] || e.description?.match(/\((\w+)\)/)?.[1] || 'Cash';
        const source = e.settlementSource || (e.description?.includes('[F&B Outlet]') || e.description?.includes('F & B') ? 'F&B Outlet' : res ? 'Front Desk Folio' : 'Corporate Accounts');
        list.push({
          id: e.id,
          timestamp: e.timestamp || '',
          payer,
          roomNumber: res?.roomNumber || 'N/A',
          amount: e.amount,
          method: method.toLowerCase(),
          source,
          description: e.description || 'Payment Transaction',
          recordedBy: (e as any).staffName || (e as any).postedBy || 'System'
        });
      });

    // 2. From finance records (standalone income not already covered by ledger entries)
    validRecords
      .filter(r => r.type === 'income')
      .forEach(r => {
        if (r.id && seenIds.has(r.id)) return;
        if (r.referenceId && (seenIds.has(r.referenceId) || seenInvoiceOrRefIds.has(r.referenceId))) return;
        const recInvoiceId = (r as any).invoiceId;
        if (recInvoiceId && seenInvoiceOrRefIds.has(recInvoiceId)) return;
        const rTs = new Date(r.timestamp || (r as any).createdAt || 0).getTime();
        const matchesCorporateOrTimedLedger = ledgerPaymentsList.some(e => {
          const eTs = new Date(e.timestamp || (e as any).createdAt || 0).getTime();
          if (r.referenceId && e.referenceId && e.referenceId.startsWith(`${r.referenceId}_`)) {
            if (Math.abs((Number(e.amount) || 0) - (Number(r.amount) || 0)) < 0.01) return true;
            if (rTs && eTs && Math.abs(rTs - eTs) <= 120000) return true;
          }
          if (Math.abs((Number(e.amount) || 0) - (Number(r.amount) || 0)) >= 0.01) return false;
          if (e.corporateId && r.referenceId === e.corporateId) return true;
          return Boolean(rTs && eTs && Math.abs(rTs - eTs) <= 120000);
        });
        if (matchesCorporateOrTimedLedger) return;

        const res = reservations.find(resItem => resItem.id === (r as any).reservationId || resItem.id === r.referenceId);
        const payer = (r as any).guestName || res?.guestName || (r as any).customerName || (r as any).payer || 'Guest / Customer';
        list.push({
          id: r.id,
          timestamp: r.timestamp || '',
          payer,
          roomNumber: res?.roomNumber || (r as any).roomNumber || 'N/A',
          amount: r.amount,
          method: (r.paymentMethod || 'cash').toLowerCase(),
          source: r.category || 'Finance Income',
          description: r.description || 'Income Receipt',
          recordedBy: (r as any).recordedBy || (r as any).staffName || 'Staff'
        });
      });

    return list.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  }, [validLedgerEntries, validRecords, reservations]);

  const [showSettleModal, setShowSettleModal] = useState<Guest | CorporateAccount | null>(null);
  const [settleType, setSettleType] = useState<'payment' | 'refund'>('payment');
  const [settleData, setSettleData] = useState({ 
    splits: [{ amount: 0, method: 'cash' as const }] as { amount: number; method: 'cash' | 'card' | 'transfer' }[], 
    notes: '' 
  });
  const [refundMeta, setRefundMeta] = useState({
    refundDateTime: format(new Date(), "yyyy-MM-dd'T'HH:mm"),
    referenceCode: '',
    confirmStep: false,
    idempotencyKey: ''
  });

  useEffect(() => {
    if (showSettleModal) {
      const balance = 'contactPerson' in showSettleModal
        ? (showSettleModal.currentBalance || 0)
        : getGuestLiveBalance(showSettleModal as Guest);
      setSettleType(balance > 0 ? 'payment' : 'refund');
      setRefundMeta({
        refundDateTime: format(new Date(), "yyyy-MM-dd'T'HH:mm"),
        referenceCode: '',
        confirmStep: false,
        idempotencyKey: `fin_refund_${showSettleModal.id}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      });
    }
  }, [showSettleModal, getGuestLiveBalance]);
  const [showFolio, setShowFolio] = useState(false);
  const [selectedReservation, setSelectedReservation] = useState<Reservation | null>(null);

  // Invoice Diagnostics states
  const [selectedDiagResId, setSelectedDiagResId] = useState<string>('');
  const [diagLedgerEntries, setDiagLedgerEntries] = useState<any[]>([]);
  const [diagLoading, setDiagLoading] = useState<boolean>(false);

  useEffect(() => {
    if (!hotel?.id || !profile || hasPermissionError) return;
    
    // Fetch Suppliers
    const unsubSuppliers = onSnapshot(collection(db, 'hotels', hotel.id, 'suppliers'), (snap) => {
      setSuppliers(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Supplier)));
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/suppliers`);
    });

    // Fetch Accounts
    const unsubAccounts = onSnapshot(collection(db, 'hotels', hotel.id, 'accounts'), (snap) => {
      setAccounts(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Account)));
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/accounts`);
    });

    // Fetch Purchase Orders
    const unsubPOs = onSnapshot(collection(db, 'hotels', hotel.id, 'purchaseOrders'), (snap) => {
      setPurchaseOrders(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as PurchaseOrder)));
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/purchaseOrders`);
    });

    // Fetch Commissions
    const unsubCommissions = onSnapshot(collection(db, 'hotels', hotel.id, 'commissions'), (snap) => {
      setCommissions(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Commission)));
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/commissions`);
    });

    // Fetch Inventory for POs
    const unsubInv = onSnapshot(collection(db, 'hotels', hotel.id, 'inventory'), (snap) => {
      setInventoryItems(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as InventoryItem)));
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/inventory`);
    });

    return () => {
      unsubSuppliers();
      unsubAccounts();
      unsubPOs();
      unsubCommissions();
      unsubInv();
    };
  }, [hotel?.id, profile?.uid, hasPermissionError]);

  const navItems = [
    { id: 'overview', label: 'Overview', icon: PieChart },
    { id: 'revenue_heatmap', label: 'Revenue Heatmap', icon: Flame },
    { id: 'transactions', label: 'Transactions', icon: RefreshCw },
    { id: 'ledger', label: 'Guest Accounts', icon: Users },
    { id: 'city_ledger', label: 'City Ledger', icon: Building2 },
    { id: 'debtors', label: 'Debtors List', icon: AlertCircle },
    { id: 'ar_debt_ledger', label: 'Guest AR Debt Ledger', icon: Receipt },
    { id: 'suppliers', label: 'Supplier Accounts', icon: Building2 },
    { id: 'accounts', label: 'Chart of Accounts', icon: Wallet },
    { id: 'expenses', label: 'Expense Records', icon: TrendingDown },
    { id: 'pos', label: 'Purchase Orders', icon: FileText },
    { id: 'commissions', label: 'Commissions', icon: DollarSign },
    { id: 'payments', label: 'Payments', icon: CreditCard },
    { id: 'reports', label: 'Finance Reports', icon: BarChart3 },
    { id: 'diagnostics', label: 'Invoice Diagnostics', icon: FileText },
  ];

  useEffect(() => {
    setHasPermissionError(false);
  }, [profile?.uid, hotel?.id]);

  useEffect(() => {
    if (!hotel?.id || !profile || hasPermissionError) return;
    
    const q = collection(db, 'hotels', hotel.id, 'finance');
    const unsub = onSnapshot(q, (snap) => {
      const items = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as FinanceRecord));
      items.sort((a, b) => {
        const tA = new Date(a.timestamp || (a as any).createdAt || 0).getTime();
        const tB = new Date(b.timestamp || (b as any).createdAt || 0).getTime();
        return tB - tA;
      });
      setRecords(items);
    }, (error: any) => {
      handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/finance`);
      if (error.code === 'permission-denied') {
        setHasPermissionError(true);
      }
    });

    return () => unsub();
  }, [hotel?.id, profile?.uid, hasPermissionError]);

  // Real-time live ledger entries listener
  useEffect(() => {
    if (!hotel?.id || !profile || hasPermissionError) return;
    setLedgerLoaded(false);
    const qLedger = collection(db, 'hotels', hotel.id, 'ledger');
    const unsubLedger = onSnapshot(qLedger, (snap) => {
      const items = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as LedgerEntry));
      items.sort((a, b) => {
        const tA = new Date(a.timestamp || (a as any).createdAt || 0).getTime();
        const tB = new Date(b.timestamp || (b as any).createdAt || 0).getTime();
        return tB - tA;
      });
      setLedgerEntries(items);
      setLedgerLoaded(true);
    }, () => {
      setLedgerLoaded(true);
    });

    return () => unsubLedger();
  }, [hotel?.id, profile?.uid, hasPermissionError]);

  // Sync ledger entries in real-time for the selected diagnostics reservation
  useEffect(() => {
    if (!hotel?.id || !selectedDiagResId) {
      setDiagLedgerEntries([]);
      return;
    }

    setDiagLoading(true);
    const q = query(
      collection(db, 'hotels', hotel.id, 'ledger'),
      where('reservationId', '==', selectedDiagResId)
    );

    const unsub = onSnapshot(q, (snap) => {
      const entries = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      // Client-side sort descending of timestamps
      const sorted = [...entries].sort((a: any, b: any) => {
        const timeA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
        const timeB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
        return timeB - timeA;
      });
      setDiagLedgerEntries(sorted);
      setDiagLoading(false);
    }, (err) => {
      console.error("Invoice Diagnostics ledger error:", err);
      setDiagLoading(false);
    });

    return () => unsub();
  }, [hotel?.id, selectedDiagResId]);

  useEffect(() => {
    if (!hotel?.id || !profile || hasPermissionError) return;
    setResLoaded(false);
    
    const q = collection(db, 'hotels', hotel.id, 'guests');
    const unsub = onSnapshot(q, (snap) => {
      setGuests(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Guest)));
    }, (error: any) => {
      handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/guests`);
    });

    // Fetch reservations and rooms for syncing
    const unsubRes = onSnapshot(collection(db, 'hotels', hotel.id, 'reservations'), (snap) => {
      setReservations(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation)));
      setResLoaded(true);
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/reservations`);
      setResLoaded(true);
    });

    const unsubRooms = onSnapshot(collection(db, 'hotels', hotel.id, 'rooms'), (snap) => {
      setRooms(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Room)));
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/rooms`);
    });

    const unsubRoomTypes = onSnapshot(collection(db, 'hotels', hotel.id, 'room_types'), (snap) => {
      setCatalogRoomTypes(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
    }, () => {});

    const unsubCorpRates = onSnapshot(collection(db, 'hotels', hotel.id, 'corporate_rates'), (snap) => {
      setCatalogCorporateRates(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })).filter((r: any) => !r.status || r.status === 'active'));
    }, () => {});

    const unsubCorp = onSnapshot(collection(db, 'hotels', hotel.id, 'corporate_accounts'), (snap) => {
      setCorporateAccounts(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as CorporateAccount)));
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/corporate_accounts`);
    });

    const unsubCityLedgerInvoices = subscribeCityLedgerInvoices(hotel.id, setCityLedgerInvoices);

    return () => {
      unsub();
      unsubRes();
      unsubRooms();
      unsubRoomTypes();
      unsubCorpRates();
      unsubCorp();
      unsubCityLedgerInvoices();
    };
  }, [hotel?.id, profile?.uid, hasPermissionError]);

  const handleDeleteTransaction = async (id: string, description: string, amount: number) => {
    if (!hotel?.id || !profile || profile.role !== 'hotelAdmin' && profile.role !== 'superAdmin') return;
    
    if (!window.confirm(`Are you sure you want to delete this transaction: "${description}"? This action cannot be undone.`)) {
      return;
    }

    try {
      await database.safeDelete(doc(db, 'hotels', hotel.id, 'finance', id), {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'FINANCE_RECORD_DELETED',
        details: `Deleted transaction: ${description} (${formatCurrency(amount, currency, exchangeRate)})`
      });
      
      toast.success('Transaction deleted successfully');
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `hotels/${hotel.id}/finance/${id}`);
      toast.error('Failed to delete transaction');
    }
  };

  const handleSyncCharges = async () => {
    if (!hotel?.id || !profile) return;
    setIsSyncing(true);
    try {
      const result = await syncDailyCharges(hotel.id, profile.uid, profile.email, reservations, rooms, guests);
      if (result.chargedCount > 0) {
        toast.success(`Successfully synced ${result.chargedCount} charges totaling ${formatCurrency(result.totalAmount, currency, exchangeRate)}`);
      } else {
        toast.info('All guest accounts are up to date.');
      }
    } catch (err: any) {
      console.error("Sync charges error:", err.message || safeStringify(err));
      toast.error('Failed to sync charges');
    } finally {
      setIsSyncing(false);
    }
  };

  const handleSettleBalance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || !showSettleModal || isSaving) return;

    try {
      const entity = showSettleModal;
      const totalAmount = settleData.splits.reduce((acc, s) => acc + s.amount, 0);

      if (totalAmount <= 0) {
        toast.error('Settlement amount must be greater than zero');
        return;
      }
      
      const isCorporate = 'contactPerson' in entity;
      const currentBalance = isCorporate ? ((entity as CorporateAccount).currentBalance || 0) : getGuestLiveBalance(entity as Guest);
      const entityId = entity.id;

      // Find the most recent reservation for this entity to post the ledger entry
      // For individual guests, prefer non-corporate reservations first so settlements apply to personal debt
      const entityReservations = reservations
        .filter(r => isCorporate ? r.corporateId === entityId : (r.guestId === entityId && !r.corporateId))
        .sort((a, b) => new Date(b.checkIn).getTime() - new Date(a.checkIn).getTime());
      const lastRes = entityReservations[0] || (!isCorporate
        ? reservations
            .filter(r => r.guestId === entityId)
            .sort((a, b) => new Date(b.checkIn).getTime() - new Date(a.checkIn).getTime())[0]
        : undefined);

      if (!lastRes) {
        toast.error('No reservation found for this account to post the settlement.');
        return;
      }

      if (settleType === 'refund') {
        const policy = canProcessRefund(hotel, profile, totalAmount, customRoles);
        if (!policy.allowed) {
          showPolicyBlockedToast(policy, 'Refund denied by policy');
          return;
        }

        const availableCredit = currentBalance < -0.01 ? Number(Math.abs(currentBalance).toFixed(2)) : 0;
        const primaryMethod = settleData.splits.find(s => s.amount > 0)?.method || 'cash';
        const validation = validateRefundRequest({
          amount: totalAmount,
          availableCredit,
          method: primaryMethod,
          reason: settleData.notes,
          refundDateTime: refundMeta.refundDateTime
        });
        if (!validation.isValid) {
          toast.error(validation.error || 'Invalid refund details');
          return;
        }

        const hasNonCashSplit = settleData.splits.some(s => s.amount > 0 && s.method !== 'cash');
        if (hasNonCashSplit && hotel.settings?.payments?.requireTransactionReference && !refundMeta.referenceCode.trim()) {
          toast.error('A transaction reference / ID is required by hotel policy for non-cash refunds.');
          return;
        }

        // Require explicit confirmation step before saving the refund
        if (!refundMeta.confirmStep) {
          setRefundMeta(prev => ({ ...prev, confirmStep: true }));
          return;
        }
      }

      setIsSaving(true);
      const parsedRefundDate = new Date(refundMeta.refundDateTime);
      const refundIsoTimestamp = !isNaN(parsedRefundDate.getTime()) ? parsedRefundDate.toISOString() : new Date().toISOString();
      const userCtx = {
        uid: profile.uid,
        email: profile.email,
        role: profile.role || 'staff',
        displayName: profile.displayName || (profile as any)?.name || 'Staff'
      };

      // Process each split
      await executeRequest(
        settleType === 'refund' ? `finance-refund-${entityId}-${refundMeta.idempotencyKey}` : `finance-settle-${entityId}`,
        async () => {
          let remainingAvailableCredit = currentBalance < -0.01 ? Number(Math.abs(currentBalance).toFixed(2)) : 0;
          let splitIndex = 0;

          for (const split of settleData.splits) {
            if (split.amount > 0) {
              if (settleType === 'payment') {
                // Settle outstanding debt: Post a payment (credit)
                await settleLedger(hotel.id, isCorporate ? 'corporate' : entityId, lastRes.id, split.amount, split.method, profile.uid, isCorporate ? entityId : undefined);
              } else {
                // Post a confirmed refund (debit category: 'refund') preserving original payment records
                await refundGuest(
                  hotel.id,
                  isCorporate ? 'corporate' : entityId,
                  lastRes.id,
                  split.amount,
                  settleData.notes.trim(),
                  profile.uid,
                  isCorporate ? entityId : undefined,
                  userCtx,
                  {
                    paymentMethod: split.method,
                    refundDateTime: refundIsoTimestamp,
                    referenceCode: refundMeta.referenceCode.trim() || undefined,
                    idempotencyKey: `${refundMeta.idempotencyKey}_s${splitIndex}`,
                    availableCredit: remainingAvailableCredit,
                    settlementSource: 'Front Desk'
                  }
                );
                remainingAvailableCredit = Math.max(0, Number((remainingAvailableCredit - split.amount).toFixed(2)));
                splitIndex += 1;
              }
            }
          }

          toast.success(settleType === 'refund' ? 'Refund confirmed and receipt record saved' : 'Balance settled successfully');
          setShowSettleModal(null);
          setSettleData({ splits: [{ amount: 0, method: 'cash' }], notes: '' });
          setRefundMeta(prev => ({ ...prev, confirmStep: false, referenceCode: '' }));
        },
        { loadingMessage: settleType === 'refund' ? 'Recording confirmed refund...' : 'Settling financial balance in ledger...', showOverlay: true }
      );
    } catch (err: any) {
      console.error("Settle balance error:", err.message || safeStringify(err));
      toast.error(err?.message || 'Failed to settle balance');
    } finally {
      setIsSaving(false);
    }
  };

  const handleAddSupplier = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || isSaving) return;
    setIsSaving(true);
    console.log('Starting handleAddSupplier with data:', newSupplier);
    try {
      const supplierRef = await database.safeAdd(collection(db, 'hotels', hotel.id, 'suppliers'), {
        ...newSupplier,
        createdAt: new Date().toISOString()
      }, {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'ADD_SUPPLIER',
        details: `Added supplier: ${newSupplier.name}`
      });
      console.log('Supplier added with ID:', supplierRef.id);
      toast.success('Supplier added successfully');
      setShowAddSupplierModal(false);
      setNewSupplier({ name: '', email: '', phone: '', address: '', category: 'Supplies', balance: 0 });
    } catch (err: any) {
      console.error('Error in handleAddSupplier:', err.message || safeStringify(err));
      handleFirestoreError(err, OperationType.CREATE, `hotels/${hotel.id}/suppliers`);
    } finally {
      setIsSaving(false);
    }
  };

  const handlePaySupplier = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || !showPaySupplierModal) return;

    if (!hasPermission(profile, 'process_payments', customRoles) && !['hotelAdmin', 'superAdmin'].includes(profile?.role || '')) {
      toast.error('Permission denied: You do not have permission to process payments.');
      return;
    }
    setIsSaving(true);
    try {
      const supplier = showPaySupplierModal;
      const amount = payData.amount;

      // Update supplier balance
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'suppliers', supplier.id), {
        balance: (supplier.balance || 0) - amount
      }, {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'SUPPLIER_PAYMENT',
        details: `Payment of ${formatCurrency(amount, currency, exchangeRate)} to ${supplier.name}`
      });

      // Record as expense
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'finance'), {
        type: 'expense',
        amount: amount,
        category: 'Supplies',
        description: `Supplier Payment: ${supplier.name} (${payData.notes || 'No notes'})`,
        timestamp: new Date().toISOString(),
        paymentMethod: payData.method
      }, {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'RECORD_EXPENSE',
        details: `Recorded supplier payment expense for ${supplier.name}`
      });

      toast.success('Payment recorded successfully');
      setShowPaySupplierModal(null);
      setPayData({ amount: 0, method: 'cash', notes: '' });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `hotels/${hotel.id}/suppliers/${showPaySupplierModal.id}`);
    } finally {
      setIsSaving(false);
    }
  };

  const handleCreateAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || isSaving) return;
    setIsSaving(true);
    console.log('Starting handleCreateAccount with data:', newAccount);
    try {
      const accountRef = await database.safeAdd(collection(db, 'hotels', hotel.id, 'accounts'), {
        ...newAccount,
        balance: Number(newAccount.balance)
      }, {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'CREATE_ACCOUNT',
        details: `Created chart of account: ${newAccount.name} (${newAccount.code})`
      });
      console.log('Account created with ID:', accountRef.id);
      toast.success('Account created successfully');
      setShowAddAccountModal(false);
      setNewAccount({ code: '', name: '', type: 'asset', description: '', balance: 0 });
    } catch (err: any) {
      console.error('Error in handleCreateAccount:', err.message || safeStringify(err));
      handleFirestoreError(err, OperationType.CREATE, `hotels/${hotel.id}/accounts`);
    } finally {
      setIsSaving(false);
    }
  };

  const handleCreatePO = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || isSaving) return;
    if (newPO.items.length === 0) {
      toast.error('Please add at least one item to the PO');
      return;
    }
    setIsSaving(true);
    console.log('Starting handleCreatePO with data:', newPO);
    try {
      const poRef = await database.safeAdd(collection(db, 'hotels', hotel.id, 'purchaseOrders'), {
        ...newPO,
        timestamp: new Date().toISOString()
      }, {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'CREATE_PO',
        details: `Created purchase order for supplier ${newPO.supplierId}`
      });

      // Update supplier balance (liability)
      const supplierRef = doc(db, 'hotels', hotel.id, 'suppliers', newPO.supplierId);
      await database.safeUpdate(supplierRef, {
        balance: increment(newPO.totalAmount)
      }, {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'UPDATE_SUPPLIER_BALANCE',
        details: `Increased liability by ${formatCurrency(newPO.totalAmount, currency, exchangeRate)} for PO`
      });

      console.log('Purchase Order created with ID:', poRef.id);
      toast.success('Purchase Order created successfully');
      setShowAddPOModal(false);
      setNewPO({ supplierId: '', items: [], totalAmount: 0, status: 'pending', paymentStatus: 'unpaid', dueDate: format(addDays(new Date(), 7), 'yyyy-MM-dd') });
    } catch (err: any) {
      console.error('Error in handleCreatePO:', err.message || safeStringify(err));
      handleFirestoreError(err, OperationType.CREATE, `hotels/${hotel.id}/purchaseOrders`);
    } finally {
      setIsSaving(false);
    }
  };

  const handleReceivePO = async (po: PurchaseOrder) => {
    if (!hotel?.id || !profile) return;
    if (po.status === 'received') return;

    setIsSaving(true);
    try {
      // Update PO status
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'purchaseOrders', po.id), {
        status: 'received'
      }, {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'RECEIVE_PO',
        details: `Marked PO #${(po.id || '').slice(0, 8)} as received and updated inventory`
      });

      // Update inventory for each item
      for (const item of po.items) {
        const itemRef = doc(db, 'hotels', hotel.id, 'inventory', item.itemId);
        const itemDoc = await getDoc(itemRef);
        if (itemDoc.exists()) {
          const currentQty = itemDoc.data().quantity || 0;
          await database.safeUpdate(itemRef, {
            quantity: currentQty + item.quantity,
            lastUpdated: new Date().toISOString()
          }, {
            hotelId: hotel.id,
            module: 'Inventory',
            action: 'UPDATE_STOCK_FROM_PO',
            details: `Updated stock for item ${item.itemId} from PO`
          });
        }
      }

      toast.success('Purchase Order received and inventory updated');
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `hotels/${hotel.id}/purchaseOrders/${po.id}`);
    } finally {
      setIsSaving(false);
    }
  };

  const handlePayPO = async (po: PurchaseOrder) => {
    if (!hotel?.id || !profile) return;
    if (po.paymentStatus === 'paid') return;

    setIsSaving(true);
    try {
      // Update PO payment status
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'purchaseOrders', po.id), {
        paymentStatus: 'paid'
      }, {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'PAY_PO',
        details: `Marked PO #${(po.id || '').slice(0, 8)} as paid`
      });

      // Update supplier balance
      const supplierRef = doc(db, 'hotels', hotel.id, 'suppliers', po.supplierId);
      await database.safeUpdate(supplierRef, {
        balance: increment(-po.totalAmount)
      }, {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'UPDATE_SUPPLIER_BALANCE',
        details: `Reduced liability by ${formatCurrency(po.totalAmount, currency, exchangeRate)} for PO payment`
      });

      // Record as expense in finance
      const supplier = suppliers.find(s => s.id === po.supplierId);
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'finance'), {
        type: 'expense',
        amount: po.totalAmount,
        category: 'Supplies',
        description: `PO Payment: #${(po.id || '').slice(0, 8)} to ${supplier?.name || 'Supplier'}`,
        timestamp: new Date().toISOString(),
        paymentMethod: 'transfer', // Default for POs
        referenceId: po.id,
        postedBy: profile.uid
      }, {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'FINANCE_PO_PAID',
        details: `Recorded payment for PO #${(po.id || '').slice(0, 8)} to ${supplier?.name || 'Supplier'}`
      });

      toast.success('Purchase Order marked as paid and finance record created');
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `hotels/${hotel.id}/purchaseOrders/${po.id}`);
    } finally {
      setIsSaving(false);
    }
  };

  const handleDownloadReport = (reportTitle: string, formatType: 'csv' | 'pdf' = 'csv') => {
    if (hotel?.settings?.financial?.allowExportingReports === false && !['hotelAdmin', 'superAdmin'].includes(profile?.role || '')) {
      toast.error('Exporting financial reports is disabled by hotel configuration.');
      return;
    }
    let data: any[] = [];
    let headers: string[] = [];
    let pdfRows: (string | number)[][] = [];
    let filenameBase = `${reportTitle.toLowerCase().replace(/\s+/g, '_')}_${reportFilter.startDate}_to_${reportFilter.endDate}`;

    const start = startOfDay(new Date(reportFilter.startDate));
    const end = endOfDay(new Date(reportFilter.endDate));

    const filterByDate = (items: any[]) => items.filter(item => {
      const date = new Date(item.timestamp || item.createdAt || item.date);
      return date >= start && date <= end;
    });

    switch (reportTitle) {
      case 'Expense Type Report': {
        const expenseRecords = filterByDate(validRecords.filter(r => r.type === 'expense'));
        const byCategory = categories.expense.map(cat => ({
          Category: cat,
          Total: expenseRecords.filter(r => r.category === cat).reduce((acc, r) => acc + r.amount, 0)
        }));
        data = byCategory;
        headers = ['Expense Category', 'Total Amount'];
        pdfRows = byCategory.map(c => [c.Category, formatCurrency(c.Total, currency, exchangeRate)]);
        break;
      }
      case 'Net Income Report': {
        const periodRecords = filterByDate(validRecords);
        const pIncome = periodRecords.filter(r => r.type === 'income').reduce((acc, r) => acc + r.amount, 0);
        const pExpense = periodRecords.filter(r => r.type === 'expense').reduce((acc, r) => acc + r.amount, 0);
        data = [
          { Item: 'Total Income', Amount: pIncome },
          { Item: 'Total Expense', Amount: pExpense },
          { Item: 'Net Income', Amount: pIncome - pExpense }
        ];
        headers = ['Financial Item', 'Total Amount'];
        pdfRows = [
          ['Total Operating Income', formatCurrency(pIncome, currency, exchangeRate)],
          ['Total Operating Expense', formatCurrency(pExpense, currency, exchangeRate)],
          ['Net Operating Income (P&L)', formatCurrency(pIncome - pExpense, currency, exchangeRate)]
        ];
        break;
      }
      case 'Transaction Report': {
        data = filterByDate(validRecords)
          .filter(r => reportFilter.category === 'all' || r.category === reportFilter.category)
          .map(r => ({
            Date: safeFormatDate(r.timestamp, 'yyyy-MM-dd HH:mm'),
            Description: r.description,
            Category: r.category,
            Type: r.type,
            Amount: r.amount,
            Method: r.paymentMethod
          }));
        headers = ['Date', 'Description', 'Category', 'Type', 'Amount', 'Payment Method'];
        pdfRows = data.map(r => [
          r.Date,
          r.Description,
          r.Category,
          (r.Type || '').toUpperCase(),
          formatCurrency(r.Amount, currency, exchangeRate),
          (r.Method || '').toUpperCase()
        ]);
        break;
      }
      case 'Balance Sheet': {
        data = accounts.map(a => ({
          Code: a.code,
          Account: a.name,
          Type: a.type,
          Balance: a.balance
        }));
        headers = ['Account Code', 'Account Name', 'Account Type', 'Current Balance'];
        pdfRows = accounts.map(a => [
          a.code,
          a.name,
          (a.type || '').toUpperCase(),
          formatCurrency(a.balance || 0, currency, exchangeRate)
        ]);
        break;
      }
      case 'Inventory Value': {
        data = inventoryItems.map(i => ({
          Item: i.name,
          Category: i.category,
          Quantity: i.quantity,
          Unit: i.unit,
          UnitPrice: i.price || 0,
          EstimatedValue: i.quantity * (i.price || 0)
        }));
        headers = ['Item Name', 'Category', 'Quantity', 'Unit', 'Unit Price', 'Estimated Value'];
        pdfRows = inventoryItems.map(i => [
          i.name,
          i.category,
          i.quantity,
          i.unit,
          formatCurrency(i.price || 0, currency, exchangeRate),
          formatCurrency(i.quantity * (i.price || 0), currency, exchangeRate)
        ]);
        break;
      }
      case 'Store Balance': {
        const periodStoreRecords = filterByDate(validRecords);
        const methods = ['cash', 'card', 'transfer'];
        data = methods.map(method => ({
          'Store Point': method.toUpperCase(),
          Income: periodStoreRecords.filter(r => r.type === 'income' && r.paymentMethod === method).reduce((acc, r) => acc + r.amount, 0),
          Expense: periodStoreRecords.filter(r => r.type === 'expense' && r.paymentMethod === method).reduce((acc, r) => acc + r.amount, 0),
          Balance: periodStoreRecords.filter(r => r.type === 'income' && r.paymentMethod === method).reduce((acc, r) => acc + r.amount, 0) - 
                   periodStoreRecords.filter(r => r.type === 'expense' && r.paymentMethod === method).reduce((acc, r) => acc + r.amount, 0)
        }));
        headers = ['Store Point / Terminal', 'Income', 'Expense', 'Balance'];
        pdfRows = data.map(d => [
          d['Store Point'],
          formatCurrency(d.Income, currency, exchangeRate),
          formatCurrency(d.Expense, currency, exchangeRate),
          formatCurrency(d.Balance, currency, exchangeRate)
        ]);
        break;
      }
      default:
        toast.info('This report is currently being generated. Please check back soon.');
        return;
    }

    if (data.length === 0) {
      toast.info('No data available for this report in the selected period');
      return;
    }

    if (formatType === 'pdf') {
      const hotelName = hotel?.name || 'Hotel Property';
      const cleanHotel = hotelName.replace(/[^a-zA-Z0-9]/g, '_');
      exportTableToPDF({
        title: reportTitle,
        subtitle: `Financial Management Record (${reportFilter.startDate} to ${reportFilter.endDate})`,
        hotelName,
        hotelAddress: hotel?.branding?.address,
        hotelPhone: hotel?.branding?.phone,
        hotelEmail: hotel?.branding?.email,
        dateRange: { start: reportFilter.startDate, end: reportFilter.endDate },
        generatedBy: profile?.displayName || profile?.name || profile?.email || 'Finance Administrator',
        currency,
        filename: `${cleanHotel}_${filenameBase}.pdf`,
        headers,
        rows: pdfRows
      });
      toast.success(`${reportTitle} PDF exported successfully`);
    } else {
      exportToCSV(data, `${filenameBase}.csv`);
      toast.success(`${reportTitle} CSV downloaded successfully`);
    }
  };

  const handleAddRecord = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id) return;

    if (!hasPermission(profile, 'post_charges', customRoles) && !hasPermission(profile, 'process_payments', customRoles) && !['hotelAdmin', 'superAdmin'].includes(profile?.role || '')) {
      toast.error('Permission denied: You do not have permission to post charges or add finance records.');
      return;
    }

    if (newRecord.type === 'expense' && hotel.settings?.financial?.allowExpenseManagement === false) {
      toast.error("Expense management is disabled by hotel configuration.");
      return;
    }

    try {
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'finance'), {
        ...newRecord,
        timestamp: new Date().toISOString()
      }, {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'FINANCE_RECORD_CREATED',
        details: `Created ${newRecord.type} record: ${newRecord.description} (${formatCurrency(newRecord.amount, currency, exchangeRate)})`
      });

      setShowAddModal(false);
      setNewRecord({ description: '', amount: 0, type: 'income', category: 'Room Revenue', paymentMethod: 'cash' });
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/finance`);
    }
  };

  const isRefundFinanceRecord = (r: FinanceRecord) =>
    r.refundStatus === 'Refunded' ||
    (r.type === 'expense' && (Boolean(r.refundReason) || (r.description || '').toLowerCase().startsWith('refund')));

  const filteredRecords = useMemo(() => {
    return validRecords.filter(r => {
      const q = searchQuery.trim().toLowerCase();
      const matchesSearch = !q || 
        fuzzySearch(r.description || '', q) || 
        fuzzySearch(r.category || '', q) ||
        fuzzySearch(r.paymentMethod || '', q) ||
        fuzzySearch(r.referenceCode || '', q) ||
        fuzzySearch(r.refundReason || '', q) ||
        String(r.amount).includes(q) ||
        (r.id && r.id.toLowerCase().includes(q));
      const matchesType =
        filterType === 'all' ||
        (filterType === 'refunds' ? isRefundFinanceRecord(r) : r.type === filterType);
      const matchesCategory = categoryFilter === 'all' || r.category === categoryFilter;
      const matchesMethod = methodFilter === 'all' || r.paymentMethod === methodFilter;
      const matchesTime = matchesDateFilter(r.timestamp, transactionDateFilter);

      return matchesSearch && matchesType && matchesCategory && matchesMethod && matchesTime;
    });
  }, [validRecords, searchQuery, filterType, categoryFilter, methodFilter, transactionDateFilter]);

  const paginatedRecords = useMemo(() => {
    const start = (transactionPage - 1) * transactionPageSize;
    return filteredRecords.slice(start, start + transactionPageSize);
  }, [filteredRecords, transactionPage, transactionPageSize]);

  const totalIncome = filteredRecords.filter(r => r.type === 'income').reduce((acc, r) => acc + r.amount, 0);
  const totalExpense = filteredRecords.filter(r => r.type === 'expense').reduce((acc, r) => acc + r.amount, 0);
  const balance = totalIncome - totalExpense;

  const stats = [
    { label: 'Net Balance', value: formatCurrency(balance, currency, exchangeRate), icon: Wallet, color: 'text-zinc-50', bg: 'bg-zinc-900' },
    { label: 'Total Income', value: formatCurrency(totalIncome, currency, exchangeRate), icon: TrendingUp, color: 'text-emerald-500', bg: 'bg-emerald-500/5' },
    { label: 'Total Expenses', value: formatCurrency(totalExpense, currency, exchangeRate), icon: TrendingDown, color: 'text-red-500', bg: 'bg-red-500/5' },
    { label: "Transactions", value: filteredRecords.length, icon: BarChart3, color: 'text-amber-500', bg: 'bg-amber-500/5' },
  ];

  const chartData = [
    { name: 'Income', value: totalIncome, color: '#10b981' },
    { name: 'Expense', value: totalExpense, color: '#ef4444' }
  ];

  const filteredLedger = useMemo(() => {
    return guests.filter(g => {
      const bal = getGuestLiveBalance(g);
      const hasBalance = Math.abs(bal) > 0.01;
      if (!hasBalance) return false;

      if (ledgerBalanceType === 'debt' && bal <= 0.01) return false;
      if (ledgerBalanceType === 'credit' && bal >= -0.01) return false;

      const q = ledgerSearchQuery.trim().toLowerCase();
      const matchesSearch = !q || 
        fuzzySearch(g.name || '', q) || 
        fuzzySearch(g.email || '', q) || 
        fuzzySearch(g.phone || '', q);

      if (!matchesSearch) return false;

      const dateField = (g as any).createdAt || (g as any).created_at || (g as any).lastStay || (g as any).updatedAt;
      if (ledgerDateFilter.mode !== 'all' && dateField) {
        if (!matchesDateFilter(dateField, ledgerDateFilter)) return false;
      }

      return true;
    });
  }, [guests, getGuestLiveBalance, ledgerBalanceType, ledgerSearchQuery, ledgerDateFilter]);

  const paginatedLedger = useMemo(() => {
    const start = (ledgerPage - 1) * ledgerPageSize;
    return filteredLedger.slice(start, start + ledgerPageSize);
  }, [filteredLedger, ledgerPage, ledgerPageSize]);

  const handleExport = () => {
    if (!hasPermission(profile, 'export_financial_data', customRoles) && !['hotelAdmin', 'superAdmin'].includes(profile?.role || '')) {
      toast.error('Permission denied: You do not have permission to export financial data.');
      return;
    }
    if (hotel?.settings?.financial?.allowExportingReports === false && !['hotelAdmin', 'superAdmin'].includes(profile?.role || '')) {
      toast.error('Exporting financial reports is disabled by hotel configuration.');
      return;
    }

    if (activeTab === 'revenue_heatmap') {
      const monthStart = startOfMonth(new Date());
      const monthEnd = endOfMonth(new Date());
      const daysInMonth = eachDayOfInterval({ start: monthStart, end: monthEnd });

      const todayExclusiveStr = format(addDays(new Date(), 1), 'yyyy-MM-dd');
      const heatmapData = daysInMonth.map(d => {
        const dateStr = format(d, 'yyyy-MM-dd');
        const directIncome = validRecords
          .filter(r => r.type === 'income' && 
            (r.category === 'Room Revenue' || r.category?.toLowerCase() === 'room' || r.description?.toLowerCase().includes('room')) &&
            format(new Date(r.timestamp), 'yyyy-MM-dd') === dateStr
          )
          .reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

        const activeBookings = reservations.filter(res => {
          if (['cancelled', 'no_show'].includes(res.status)) return false;
          if (!res.checkIn || !res.checkOut) return false;
          const cinStr = format(new Date(res.checkIn), 'yyyy-MM-dd');
          let coutStr = format(new Date(res.checkOut), 'yyyy-MM-dd');
          if (res.overstayNights && res.overstayNights > 0) {
            const extendedStr = format(addDays(new Date(res.checkOut), res.overstayNights), 'yyyy-MM-dd');
            if (extendedStr > coutStr) coutStr = extendedStr;
          }
          if (res.status === 'checked_in' && todayExclusiveStr > coutStr) {
            coutStr = todayExclusiveStr;
          }
          return cinStr <= dateStr && dateStr < coutStr;
        });

        const bookingDailyRev = activeBookings.reduce((sum, res) => {
          const billing = calculateBilling(res, hotel, validLedgerEntries);
          const nights = Math.max(1, billing.nightsCount || differenceInDays(new Date(res.checkOut), new Date(res.checkIn)) || 1);
          const dailyRate = billing.nightlyRate > 0 ? billing.nightlyRate : ((res.totalAmount || 0) / nights);
          return sum + dailyRate;
        }, 0);

        const rev = Math.max(directIncome, bookingDailyRev);

        return {
          Date: dateStr,
          'Day of Week': format(d, 'EEEE'),
          'Room Revenue': rev,
          'Formatted Revenue': formatCurrency(rev, currency, exchangeRate),
          'Active Bookings': activeBookings.length,
          Currency: currency
        };
      });

      exportToCSV(heatmapData, `daily_revenue_heatmap_${format(new Date(), 'yyyy_MM')}.csv`);
      toast.success('Revenue Heatmap CSV exported successfully');
      return;
    }

    const dataToExport = activeTab === 'transactions' ? filteredRecords : filteredLedger;
    const filename = activeTab === 'transactions' ? `transactions_${format(new Date(), 'yyyy-MM-dd')}.csv` : `ledger_${format(new Date(), 'yyyy-MM-dd')}.csv`;
    
    const formattedData = dataToExport.map(item => {
      if (activeTab === 'transactions') {
        const record = item as FinanceRecord;
        return {
          Date: safeFormatDate(record.timestamp, 'yyyy-MM-dd HH:mm'),
          Description: record.description,
          Type: record.type,
          Category: record.category,
          Amount: record.amount,
          PaymentMethod: record.paymentMethod
        };
      } else {
        const guest = item as Guest;
        const liveBal = getGuestLiveBalance(guest);
        return {
          Name: guest.name,
          Email: guest.email,
          Phone: guest.phone,
          Balance: liveBal,
          Status: liveBal > 0.01 ? 'Debt' : liveBal < -0.01 ? 'Credit' : 'Balanced'
        };
      }
    });

    exportToCSV(formattedData, filename);
    toast.success('CSV exported successfully');
  };

  const handleExportPDF = () => {
    if (!hasPermission(profile, 'export_financial_data', customRoles) && !['hotelAdmin', 'superAdmin'].includes(profile?.role || '')) {
      toast.error('Permission denied: You do not have permission to export financial data.');
      return;
    }
    if (hotel?.settings?.financial?.allowExportingReports === false && !['hotelAdmin', 'superAdmin'].includes(profile?.role || '')) {
      toast.error('Exporting financial reports is disabled by hotel configuration.');
      return;
    }

    const hotelName = hotel?.name || 'Hotel Property';
    const cleanHotel = hotelName.replace(/[^a-zA-Z0-9]/g, '_');
    const dateStamp = format(new Date(), 'yyyy-MM-dd');

    let title = 'Financial Report';
    let filename = `finance_${activeTab}_${dateStamp}.pdf`;
    let headers: string[] = [];
    let rows: (string | number)[][] = [];

    if (activeTab === 'transactions') {
      title = 'Transactions & Cash Movements';
      filename = `transactions_${dateStamp}.pdf`;
      headers = ['Date', 'Description', 'Type', 'Category', 'Amount', 'Payment Method'];
      rows = filteredRecords.map(r => [
        safeFormatDate(r.timestamp, 'yyyy-MM-dd HH:mm'),
        r.description || 'N/A',
        (r.type || '').toUpperCase(),
        r.category || 'General',
        formatCurrency(r.amount, currency, exchangeRate),
        (r.paymentMethod || 'cash').toUpperCase()
      ]);
    } else if (activeTab === 'ledger') {
      title = 'Guest Ledger & Accounts';
      filename = `guest_ledger_${dateStamp}.pdf`;
      headers = ['Guest Name', 'Email', 'Phone', 'Balance', 'Status'];
      rows = filteredLedger.map(g => {
        const liveBal = getGuestLiveBalance(g);
        return [
          g.name,
          g.email || 'N/A',
          g.phone || 'N/A',
          formatCurrency(liveBal, currency, exchangeRate),
          liveBal > 0.01 ? 'DEBT' : liveBal < -0.01 ? 'CREDIT' : 'BALANCED'
        ];
      });
    } else if (activeTab === 'city_ledger') {
      title = 'Corporate Accounts & City Ledger';
      filename = `city_ledger_${dateStamp}.pdf`;
      headers = ['Company / Account', 'Contact Person', 'Email', 'Phone', 'Credit Limit', 'Current Balance', 'Status'];
      rows = corporateAccounts.map(c => [
        c.name,
        c.contactPerson || 'N/A',
        c.email || 'N/A',
        c.phone || 'N/A',
        formatCurrency(c.creditLimit || 0, currency, exchangeRate),
        formatCurrency(c.currentBalance || 0, currency, exchangeRate),
        (c.currentBalance || 0) > (c.creditLimit || 0) ? 'OVER LIMIT' : 'ACTIVE'
      ]);
    } else if (activeTab === 'debtors') {
      title = 'Outstanding Guest Debtors Archive';
      filename = `guest_debtors_${dateStamp}.pdf`;
      headers = ['Guest Name', 'Room', 'Check-In', 'Check-Out', 'Total Billed', 'Total Paid', 'Outstanding Debt', 'Status'];
      const debtorsList = reservations.filter(r => {
        const opStatus = r.operationalStatus || r.status;
        const bal = getReservationDisplaySummary(r).balance;
        const finStatus = r.financialStatus || (bal <= 0.01 ? 'SETTLED' : opStatus === 'checked_out' ? 'DEBTOR' : 'OUTSTANDING');
        return opStatus === 'checked_out' && finStatus !== 'SETTLED' && bal > 0.01;
      });
      rows = debtorsList.map(d => {
        const disp = getReservationDisplaySummary(d);
        return [
          d.guestName,
          d.roomNumber,
          d.checkIn,
          d.checkOut,
          formatCurrency(disp.totalCharges, currency, exchangeRate),
          formatCurrency(disp.totalPayments, currency, exchangeRate),
          formatCurrency(disp.balance, currency, exchangeRate),
          'OVERDUE DEBT'
        ];
      });
    } else if (activeTab === 'suppliers') {
      title = 'Suppliers & Accounts Payable';
      filename = `suppliers_${dateStamp}.pdf`;
      headers = ['Supplier Name', 'Category', 'Contact / Phone', 'Email', 'Payable Balance'];
      rows = suppliers.map(s => [
        s.name,
        s.category || 'Supplies',
        s.phone || 'N/A',
        s.email || 'N/A',
        formatCurrency(s.balance || 0, currency, exchangeRate)
      ]);
    } else if (activeTab === 'accounts') {
      title = 'Chart of Accounts';
      filename = `chart_of_accounts_${dateStamp}.pdf`;
      headers = ['Code', 'Account Name', 'Type', 'Current Balance'];
      rows = accounts.map(a => [
        a.code,
        a.name,
        (a.type || '').toUpperCase(),
        formatCurrency(a.balance || 0, currency, exchangeRate)
      ]);
    } else if (activeTab === 'pos') {
      title = 'Point of Sale (POS) Terminals & Revenue';
      filename = `pos_terminals_${dateStamp}.pdf`;
      headers = ['Terminal / Outlet', 'Category', 'Total Revenue'];
      rows = [
        ['Main Restaurant', 'Food & Beverage', formatCurrency(validRecords.filter(r => r.category === 'Restaurant').reduce((s, r) => s + r.amount, 0), currency, exchangeRate)],
        ['Lounge & Bar', 'Beverage', formatCurrency(validRecords.filter(r => r.category === 'Bar').reduce((s, r) => s + r.amount, 0), currency, exchangeRate)],
        ['Laundry Point', 'Services', formatCurrency(validRecords.filter(r => r.category === 'Laundry').reduce((s, r) => s + r.amount, 0), currency, exchangeRate)]
      ];
    } else if (activeTab === 'commissions') {
      title = 'Travel Agents & Broker Commissions';
      filename = `commissions_${dateStamp}.pdf`;
      headers = ['Agent / Broker Name', 'Reservation ID', 'Percentage', 'Commission Amount', 'Status'];
      rows = commissions.map(c => [
        c.agentName,
        c.reservationId || 'N/A',
        `${c.percentage || 0}%`,
        formatCurrency(c.amount || 0, currency, exchangeRate),
        (c.status || 'pending').toUpperCase()
      ]);
    } else {
      title = 'Executive Financial Summary & Performance';
      filename = `financial_executive_summary_${dateStamp}.pdf`;
      const totIncome = validRecords.filter(r => r.type === 'income').reduce((acc, r) => acc + r.amount, 0);
      const totExpense = validRecords.filter(r => r.type === 'expense').reduce((acc, r) => acc + r.amount, 0);
      const totReceivables = guests.reduce((acc, g) => acc + Math.max(0, getGuestNonCorporateLiveBalance(g)), 0) +
        corporateAccounts.reduce((acc, c) => acc + Math.max(0, c.currentBalance || 0), 0);
      const totPayables = suppliers.reduce((acc, s) => acc + Math.max(0, s.balance || 0), 0);

      headers = ['Financial Metric / KPI', 'Value', 'Classification'];
      rows = [
        ['Total Operating Income', formatCurrency(totIncome, currency, exchangeRate), 'Revenue'],
        ['Total Operating Expense', formatCurrency(totExpense, currency, exchangeRate), 'Cost & Overhead'],
        ['Net Operating Cash Flow / Profit', formatCurrency(totIncome - totExpense, currency, exchangeRate), totIncome >= totExpense ? 'Positive' : 'Deficit'],
        ['Accounts Receivable (Guest & City Ledger)', formatCurrency(totReceivables, currency, exchangeRate), 'Outstanding Inflow'],
        ['Accounts Payable (Suppliers & Vendors)', formatCurrency(totPayables, currency, exchangeRate), 'Short-term Outflow']
      ];
    }

    if (rows.length === 0) {
      toast.info('No financial records found in this view to export.');
      return;
    }

    exportTableToPDF({
      title,
      subtitle: `Official Financial Management & Audit Record`,
      hotelName,
      hotelAddress: hotel?.branding?.address,
      hotelPhone: hotel?.branding?.phone,
      hotelEmail: hotel?.branding?.email,
      generatedBy: profile?.displayName || profile?.name || profile?.email || 'Finance Administrator',
      currency,
      filename: `${cleanHotel}_${filename}`,
      headers,
      rows
    });

    toast.success('Financial PDF exported successfully');
  };

  if (
    hotel?.settings?.financial?.allowFinancialReportViewing === false &&
    profile?.role !== 'hotelAdmin' &&
    profile?.role !== 'superAdmin'
  ) {
    return (
      <div className="p-6 lg:p-8">
        <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-12 text-center">
          <Lock size={48} className="mx-auto text-zinc-700 mb-4" />
          <h3 className="text-lg font-bold text-zinc-50 mb-2">Finance Access Restricted</h3>
          <p className="text-zinc-400 text-sm">Financial reports and module access are currently restricted by Admin Controls.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 lg:p-6 space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-zinc-50 tracking-tight">Finance</h1>
          <p className="text-xs text-zinc-400">Track and manage hotel revenue and expenses</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button 
            onClick={handleSyncCharges}
            disabled={isSyncing}
            className="flex items-center gap-2 px-3 py-1.5 bg-zinc-900 border border-zinc-800 text-zinc-400 rounded-lg hover:text-zinc-50 transition-colors text-[10px] font-black uppercase tracking-widest disabled:opacity-50"
          >
            <RefreshCw size={14} className={cn(isSyncing && "animate-spin")} />
            Sync
          </button>
          {(hasPermission(profile, 'export_financial_data', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
            <div className="flex items-center gap-1.5">
              <button 
                onClick={handleExport}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-900 border border-zinc-800 text-zinc-300 rounded-lg hover:text-zinc-50 hover:bg-zinc-800 transition-colors text-[10px] font-black uppercase tracking-widest"
                title="Export current tab as CSV spreadsheet"
              >
                <Download size={13} />
                CSV
              </button>
              <button 
                onClick={handleExportPDF}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-900 border border-zinc-800 text-zinc-50 rounded-lg hover:bg-zinc-800 transition-colors text-[10px] font-black uppercase tracking-widest"
                title="Export current tab as professional PDF document"
              >
                <FileText size={13} className="text-red-400" />
                Export PDF
              </button>
            </div>
          )}
          {(hasPermission(profile, 'post_charges', customRoles) || hasPermission(profile, 'process_payments', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
            <button
              onClick={() => setShowAddModal(true)}
              className="flex items-center gap-2 px-3 py-1.5 bg-emerald-500 text-black rounded-lg transition-all text-[10px] font-black uppercase tracking-widest active:scale-95"
            >
              <Plus size={14} />
              Add Record
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-col lg:flex-row gap-6">
        {/* Sidebar Navigation */}
        <div className="w-full lg:w-48 flex-shrink-0 flex lg:flex-col overflow-x-auto lg:overflow-visible gap-1 pb-1.5 lg:pb-1 custom-scrollbar bg-zinc-900/30 p-1 rounded-xl border border-zinc-800/50">
          {navItems.map((item) => (
            <button
              key={item.id}
              onClick={() => setActiveTab(item.id as any)}
              className={cn(
                "flex items-center gap-2 px-3 py-2 rounded-lg text-[10px] font-black uppercase tracking-widest transition-all whitespace-nowrap lg:whitespace-normal",
                activeTab === item.id 
                  ? "bg-zinc-800 text-zinc-50 shadow-sm" 
                  : "text-zinc-500 hover:text-zinc-300"
              )}
            >
              <item.icon size={12} className={cn(activeTab === item.id ? "text-emerald-500" : "text-zinc-600")} />
              {item.label}
            </button>
          ))}
        </div>

        {/* Main Content Area */}
        <div className="flex-1 min-w-0">
          {activeTab === 'overview' && (
            <div className="space-y-6">
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                {stats.map((stat) => (
                  <div key={stat.label} className={cn("border border-zinc-800 p-4 rounded-xl", stat.bg)}>
                    <div className="flex items-center justify-between mb-2">
                      <stat.icon className={stat.color} size={16} />
                    </div>
                    <div className="text-xl font-bold text-zinc-50 mb-0.5">{stat.value}</div>
                    <div className="text-[9px] font-bold text-zinc-500 uppercase tracking-widest">{stat.label}</div>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
                <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6">
                  <h3 className="font-bold text-zinc-50 mb-6 flex items-center gap-2">
                    <PieChart size={18} className="text-emerald-500" />
                    Income vs Expense
                  </h3>
                  <div className="h-[250px] w-full min-w-0 relative" style={{ minHeight: 250, width: '100%' }}>
                    <ResponsiveContainer width="100%" height="100%" minWidth={100} minHeight={200} debounce={50} initialDimension={{ width: 500, height: 250 }}>
                      <BarChart data={chartData}>
                        <CartesianGrid strokeDasharray="3 3" stroke={isLight ? "#dce2eb" : "#27272a"} vertical={false} />
                        <XAxis dataKey="name" stroke={isLight ? "#64748b" : "#71717a"} fontSize={10} axisLine={false} tickLine={false} />
                        <YAxis hide />
                        <Tooltip 
                          cursor={{ fill: 'transparent' }}
                          contentStyle={isLight
                            ? { backgroundColor: '#f8f9fb', border: '1px solid #cbd5e1', borderRadius: '8px', color: '#0f172a', boxShadow: '0 8px 20px rgba(15,23,42,0.08)' }
                            : { backgroundColor: '#18181b', border: '1px solid #27272a', borderRadius: '8px' }
                          }
                        />
                        <Bar dataKey="value" radius={[4, 4, 0, 0]}>
                          {chartData.map((entry, index) => (
                            <Cell key={`cell-${index}`} fill={entry.color} />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6">
                  <h3 className="font-bold text-zinc-50 mb-6 flex items-center gap-2">
                    <BarChart3 size={18} className="text-amber-500" />
                    Revenue by Category
                  </h3>
                  <div className="space-y-4">
                    {allIncomeCategories.map(cat => {
                      const amount = filteredRecords
                        .filter(r => r.type === 'income' && r.category === cat)
                        .reduce((acc, r) => acc + r.amount, 0);
                      const percentage = totalIncome > 0 ? (amount / totalIncome) * 100 : 0;
                      if (amount === 0) return null;
                      return (
                        <div key={cat} className="space-y-1">
                          <div className="flex justify-between text-xs">
                            <span className="text-zinc-400">{cat}</span>
                            <span className="text-zinc-50 font-bold">{formatCurrency(amount, currency, exchangeRate)}</span>
                          </div>
                          <div className="h-1.5 bg-zinc-800 rounded-full overflow-hidden">
                            <motion.div 
                              initial={{ width: 0 }}
                              animate={{ width: `${percentage}%` }}
                              className="h-full bg-amber-500"
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* D3.js Daily Room Revenue Heatmap */}
              <RevenueHeatmap 
                records={validRecords}
                reservations={reservations}
                hotel={hotel}
                currency={currency}
                exchangeRate={exchangeRate}
                ledgerEntries={validLedgerEntries}
              />
            </div>
          )}

          {activeTab === 'revenue_heatmap' && (
            <div className="space-y-6">
              <RevenueHeatmap 
                records={validRecords}
                reservations={reservations}
                hotel={hotel}
                currency={currency}
                exchangeRate={exchangeRate}
                ledgerEntries={validLedgerEntries}
              />
            </div>
          )}

          {activeTab === 'transactions' && (
            <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
              <div className="p-6 border-b border-zinc-800 flex flex-col gap-4">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                  <div className="flex items-center gap-4">
                    <h3 className="font-bold text-zinc-50">Transaction History</h3>
                    <div className="flex items-center gap-1 bg-zinc-950 p-1 rounded-lg border border-zinc-800">
                      {(['all', 'income', 'expense', 'refunds'] as const).map((type) => (
                        <button
                          key={type}
                          onClick={() => {
                            setFilterType(type);
                            setTransactionPage(1);
                          }}
                          className={cn(
                            "px-3 py-1 rounded-md text-xs font-medium capitalize transition-all",
                            filterType === type
                              ? (type === 'refunds' ? "bg-rose-500/20 text-rose-300 font-bold border border-rose-500/30" : "bg-zinc-800 text-zinc-50 font-bold")
                              : "text-zinc-500 hover:text-zinc-300"
                          )}
                        >
                          {type}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="relative w-full md:w-72">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" size={16} />
                    <input
                      type="text"
                      placeholder="Search transactions, ref, amount..."
                      value={searchQuery}
                      onChange={(e) => {
                        setSearchQuery(e.target.value);
                        setTransactionPage(1);
                      }}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl pl-10 pr-8 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => {
                          setSearchQuery('');
                          setTransactionPage(1);
                        }}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300 text-xs"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-zinc-800/60">
                  <div className="flex flex-wrap items-center gap-3">
                    <DateFilterControl
                      value={transactionDateFilter}
                      onChange={(val) => {
                        setTransactionDateFilter(val);
                        setTransactionPage(1);
                      }}
                    />

                    <div className="flex items-center gap-2 bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-1.5">
                      <Filter size={14} className="text-zinc-500" />
                      <select
                        value={categoryFilter}
                        onChange={(e) => {
                          setCategoryFilter(e.target.value);
                          setTransactionPage(1);
                        }}
                        className="bg-transparent text-xs text-zinc-300 focus:outline-none cursor-pointer"
                      >
                        <option value="all" className="bg-zinc-900 text-zinc-200">All Categories</option>
                        {Array.from(new Set([...allIncomeCategories, ...categories.expense])).map(cat => (
                          <option key={cat} value={cat} className="bg-zinc-900 text-zinc-200">{cat}</option>
                        ))}
                      </select>
                    </div>

                    <div className="flex items-center gap-2 bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-1.5">
                      <CreditCard size={14} className="text-zinc-500" />
                      <select
                        value={methodFilter}
                        onChange={(e) => {
                          setMethodFilter(e.target.value);
                          setTransactionPage(1);
                        }}
                        className="bg-transparent text-xs text-zinc-300 focus:outline-none cursor-pointer"
                      >
                        <option value="all" className="bg-zinc-900 text-zinc-200">All Methods</option>
                        <option value="cash" className="bg-zinc-900 text-zinc-200">Cash</option>
                        <option value="card" className="bg-zinc-900 text-zinc-200">Card</option>
                        <option value="transfer" className="bg-zinc-900 text-zinc-200">Bank Transfer</option>
                      </select>
                    </div>
                  </div>

                  {(searchQuery || filterType !== 'all' || categoryFilter !== 'all' || methodFilter !== 'all' || transactionDateFilter.mode !== 'all') && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchQuery('');
                        setFilterType('all');
                        setCategoryFilter('all');
                        setMethodFilter('all');
                        setTransactionDateFilter(getDefaultDateFilter());
                        setTransactionPage(1);
                      }}
                      className="text-xs text-zinc-400 hover:text-emerald-400 font-medium transition-colors"
                    >
                      Reset Filters
                    </button>
                  )}
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr className="bg-zinc-950 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">
                      <th className="px-6 py-4">Date</th>
                      <th className="px-6 py-4">Description</th>
                      <th className="px-6 py-4">Category</th>
                      <th className="px-6 py-4">Method</th>
                      <th className="px-6 py-4 text-right">Amount</th>
                      {(profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                        <th className="px-6 py-4 text-right">Actions</th>
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800">
                    {filteredRecords.length === 0 ? (
                      <tr>
                        <td colSpan={(profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') ? 6 : 5} className="px-6 py-12 text-center text-zinc-500 italic">
                          No transactions found matching the selected filters.
                        </td>
                      </tr>
                    ) : (
                      paginatedRecords.map((record) => {
                        const isRefund = isRefundFinanceRecord(record);
                        return (
                        <tr key={record.id} className="hover:bg-zinc-800/50 transition-colors">
                          <td className="px-6 py-4">
                            <div className="text-sm text-zinc-50">{new Date(record.refundDateTime || record.timestamp).toLocaleDateString()}</div>
                            <div className="text-[10px] text-zinc-500">{new Date(record.refundDateTime || record.timestamp).toLocaleTimeString()}</div>
                          </td>
                          <td className="px-6 py-4 text-sm text-zinc-50">
                            <div>{record.description}</div>
                            {isRefund && (
                              <div className="flex flex-wrap items-center gap-1.5 mt-1">
                                <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/30 text-[9px] font-black uppercase">
                                  {record.refundStatus || 'Refunded'}
                                </span>
                                {record.referenceCode && (
                                  <span className="text-[10px] font-mono text-zinc-400">Ref: {record.referenceCode}</span>
                                )}
                                {(record.processedBy?.name || record.postedByName) && (
                                  <span className="text-[10px] text-zinc-500">By {record.processedBy?.name || record.postedByName}</span>
                                )}
                              </div>
                            )}
                          </td>
                          <td className="px-6 py-4">
                            <span className={cn(
                              "px-2 py-1 rounded text-[10px] font-medium",
                              isRefund ? "bg-rose-500/15 text-rose-300 border border-rose-500/30 font-bold" : "bg-zinc-800 text-zinc-400"
                            )}>
                              {isRefund ? 'Refunded' : record.category}
                            </span>
                          </td>
                          <td className="px-6 py-4 text-xs text-zinc-500 capitalize">{record.refundMethod || record.paymentMethod}</td>
                          <td className={cn("px-6 py-4 text-right font-bold text-sm", record.type === 'income' ? "text-emerald-500" : "text-red-500")}>
                            {record.type === 'income' ? '+' : '-'}{formatCurrency(record.amount, currency, exchangeRate)}
                          </td>
                          {(profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                            <td className="px-6 py-4 text-right">
                              <button
                                onClick={() => handleDeleteTransaction(record.id, record.description, record.amount)}
                                className="p-2 hover:bg-red-500/10 text-zinc-500 hover:text-red-500 rounded-lg transition-colors"
                                title="Delete Transaction"
                              >
                                <Trash2 size={16} />
                              </button>
                            </td>
                          )}
                        </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {/* Transactions Pagination */}
              <Pagination
                currentPage={transactionPage}
                totalItems={filteredRecords.length}
                pageSize={transactionPageSize}
                onPageChange={setTransactionPage}
                onPageSizeChange={setTransactionPageSize}
                pageSizeOptions={[10, 15, 25, 50, 100]}
                itemLabel="transactions"
              />
            </div>
          )}

          {activeTab === 'ledger' && (
            <div className="space-y-6">
              <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                <div className="p-6 border-b border-zinc-800 flex flex-col gap-4">
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                    <div>
                      <h3 className="font-bold text-zinc-50">Guest Accounts (City Ledger)</h3>
                      <p className="text-xs text-zinc-500">Manage outstanding balances and credits for individual guests</p>
                    </div>
                    <div className="relative w-full md:w-72">
                      <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" size={16} />
                      <input
                        type="text"
                        placeholder="Search guest by name, phone, email..."
                        value={ledgerSearchQuery}
                        onChange={(e) => {
                          setLedgerSearchQuery(e.target.value);
                          setLedgerPage(1);
                        }}
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-xl pl-10 pr-8 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      />
                      {ledgerSearchQuery && (
                        <button
                          type="button"
                          onClick={() => {
                            setLedgerSearchQuery('');
                            setLedgerPage(1);
                          }}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300 text-xs"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-zinc-800/60">
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="flex items-center gap-1 bg-zinc-950 p-1 rounded-xl border border-zinc-800 text-xs">
                        <button
                          type="button"
                          onClick={() => {
                            setLedgerBalanceType('all');
                            setLedgerPage(1);
                          }}
                          className={cn(
                            "px-2.5 py-1 rounded-lg font-medium transition-all",
                            ledgerBalanceType === 'all' ? "bg-zinc-800 text-zinc-100 font-bold" : "text-zinc-500 hover:text-zinc-300"
                          )}
                        >
                          All Balances
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setLedgerBalanceType('debt');
                            setLedgerPage(1);
                          }}
                          className={cn(
                            "px-2.5 py-1 rounded-lg font-medium transition-all",
                            ledgerBalanceType === 'debt' ? "bg-red-500/20 text-red-400 border border-red-500/30 font-bold" : "text-zinc-500 hover:text-zinc-300"
                          )}
                        >
                          Debtors Only
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setLedgerBalanceType('credit');
                            setLedgerPage(1);
                          }}
                          className={cn(
                            "px-2.5 py-1 rounded-lg font-medium transition-all",
                            ledgerBalanceType === 'credit' ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 font-bold" : "text-zinc-500 hover:text-zinc-300"
                          )}
                        >
                          Credits Only
                        </button>
                      </div>

                      <DateFilterControl
                        value={ledgerDateFilter}
                        onChange={(val) => {
                          setLedgerDateFilter(val);
                          setLedgerPage(1);
                        }}
                      />
                    </div>

                    {(ledgerSearchQuery || ledgerBalanceType !== 'all' || ledgerDateFilter.mode !== 'all') && (
                      <button
                        type="button"
                        onClick={() => {
                          setLedgerSearchQuery('');
                          setLedgerBalanceType('all');
                          setLedgerDateFilter({ ...getDefaultDateFilter(), mode: 'all' });
                          setLedgerPage(1);
                        }}
                        className="text-xs text-zinc-400 hover:text-emerald-400 font-medium transition-colors"
                      >
                        Reset Filters
                      </button>
                    )}
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead>
                      <tr className="bg-zinc-950 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">
                        <th className="px-6 py-4">Guest</th>
                        <th className="px-6 py-4">Contact</th>
                        <th className="px-6 py-4 text-right">Balance</th>
                        <th className="px-6 py-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800">
                      {filteredLedger.length === 0 ? (
                        <tr><td colSpan={4} className="px-6 py-12 text-center text-zinc-500 italic">No guests with outstanding balances found</td></tr>
                      ) : (
                        paginatedLedger.map((guest) => (
                          <tr key={guest.id} className="hover:bg-zinc-800/50 transition-colors">
                            <td className="px-6 py-4 text-sm text-zinc-50 font-medium">{guest.name}</td>
                            <td className="px-6 py-4">
                              <div className="text-xs text-zinc-400">{guest.email}</div>
                              <div className="text-[10px] text-zinc-500">{guest.phone}</div>
                            </td>
                             <td className={cn("px-6 py-4 text-right font-bold text-sm", getGuestLiveBalance(guest) > 0.01 ? "text-red-500" : "text-emerald-500")}>
                              {formatCurrency(getGuestLiveBalance(guest), currency, exchangeRate)}
                            </td>
                            <td className="px-6 py-4 text-right space-x-3">
                              <button
                                onClick={() => {
                                  setShowSettleModal(guest);
                                  setSettleData({ ...settleData, splits: [{ amount: Math.abs(getGuestLiveBalance(guest)), method: 'cash' }] });
                                }}
                                className={cn(
                                  "text-xs font-bold",
                                  getGuestLiveBalance(guest) < -0.01 
                                    ? "text-rose-400 hover:text-rose-300" 
                                    : "text-emerald-500 hover:text-emerald-400"
                                )}
                              >
                                {getGuestLiveBalance(guest) < -0.01 ? 'Refunded' : 'Settle'}
                              </button>
                              <button
                                onClick={() => {
                                  // Find the active or most recent non-cancelled reservation for this guest to open folio
                                  const activeRes =
                                    reservations.find(r => r.guestId === guest.id && (r.status === 'checked_in' || r.status === 'pending')) ||
                                    reservations
                                      .filter(r => r.guestId === guest.id && r.status !== 'cancelled')
                                      .sort((a, b) => new Date(b.checkOut || b.checkIn || 0).getTime() - new Date(a.checkOut || a.checkIn || 0).getTime())[0];
                                  if (activeRes) {
                                    setSelectedReservation(activeRes);
                                    setShowFolio(true);
                                  } else {
                                    toast.error('No reservation found for this guest');
                                  }
                                }}
                                className="text-xs font-bold text-zinc-400 hover:text-zinc-200"
                              >
                                Folio
                              </button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {/* City Ledger Pagination */}
                <Pagination
                  currentPage={ledgerPage}
                  totalItems={filteredLedger.length}
                  pageSize={ledgerPageSize}
                  onPageChange={setLedgerPage}
                  onPageSizeChange={setLedgerPageSize}
                  pageSizeOptions={[10, 20, 50]}
                  itemLabel="guest accounts"
                />
              </div>

              <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                <div className="p-6 border-b border-zinc-800">
                  <h3 className="font-bold text-zinc-50">Corporate Accounts</h3>
                  <p className="text-xs text-zinc-500">Manage outstanding balances and credits for corporate partners</p>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead>
                      <tr className="bg-zinc-950 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">
                        <th className="px-6 py-4">Company</th>
                        <th className="px-6 py-4">Contact</th>
                        <th className="px-6 py-4 text-right">Balance</th>
                        <th className="px-6 py-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800">
                      {(() => {
                        const corpWithBal = corporateAccounts.filter(c => Math.abs(c.currentBalance || 0) > 0.01);
                        const pagedCorps = corpWithBal.slice((corpAccountsPage - 1) * corpAccountsPageSize, corpAccountsPage * corpAccountsPageSize);
                        if (corpWithBal.length === 0) {
                          return <tr><td colSpan={4} className="px-6 py-12 text-center text-zinc-500 italic">No corporate accounts with outstanding balances</td></tr>;
                        }
                        return pagedCorps.map((corp) => (
                          <tr key={corp.id} className="hover:bg-zinc-800/50 transition-colors">
                            <td className="px-6 py-4 text-sm text-zinc-50 font-medium">{corp.name}</td>
                            <td className="px-6 py-4">
                              <div className="text-xs text-zinc-400">{corp.contactPerson}</div>
                              <div className="text-[10px] text-zinc-500">{corp.email}</div>
                            </td>
                            <td className={cn("px-6 py-4 text-right font-bold text-sm", (corp.currentBalance || 0) > 0.01 ? "text-red-500" : (corp.currentBalance || 0) < -0.01 ? "text-emerald-500" : "text-zinc-400")}>
                              {formatCurrency(corp.currentBalance || 0, currency, exchangeRate)}
                            </td>
                            <td className="px-6 py-4 text-right">
                              <button 
                                onClick={() => {
                                  setShowSettleModal(corp);
                                  setSettleData({ 
                                    ...settleData, 
                                    splits: [{ amount: Math.abs(corp.currentBalance || 0), method: 'cash' }] 
                                  });
                                }}
                                className="text-xs font-bold text-emerald-500 hover:text-emerald-400"
                              >
                                Settle
                              </button>
                            </td>
                          </tr>
                        ));
                      })()}
                    </tbody>
                  </table>
                </div>
                <Pagination
                  currentPage={corpAccountsPage}
                  totalItems={corporateAccounts.filter(c => Math.abs(c.currentBalance || 0) > 0.01).length}
                  pageSize={corpAccountsPageSize}
                  onPageChange={setCorpAccountsPage}
                  onPageSizeChange={setCorpAccountsPageSize}
                  pageSizeOptions={[10, 25, 50]}
                  itemLabel="corporate accounts"
                />
              </div>
            </div>
          )}

          {activeTab === 'city_ledger' && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                <div className="bg-zinc-900 border border-zinc-800 p-6 rounded-3xl">
                  <div className="flex items-center gap-4 mb-4">
                    <div className="p-3 rounded-2xl bg-red-500/10 text-red-500">
                      <TrendingDown size={24} />
                    </div>
                    <div>
                      <p className="text-xs font-bold text-zinc-500 uppercase">Total Receivables</p>
                      <h3 className="text-2xl font-bold text-zinc-50">
                        {formatCurrency(
                          guests.reduce((acc, g) => acc + (getGuestNonCorporateLiveBalance(g) > 0 ? getGuestNonCorporateLiveBalance(g) : 0), 0) +
                          corporateAccounts.reduce((acc, c) => acc + (c.currentBalance > 0 ? c.currentBalance : 0), 0),
                          currency, exchangeRate
                        )}
                      </h3>
                    </div>
                  </div>
                </div>
                <div className="bg-zinc-900 border border-zinc-800 p-6 rounded-3xl">
                  <div className="flex items-center gap-4 mb-4">
                    <div className="p-3 rounded-2xl bg-amber-500/10 text-amber-500">
                      <AlertCircle size={24} />
                    </div>
                    <div>
                      <p className="text-xs font-bold text-zinc-500 uppercase">Overdue (&gt;30 Days)</p>
                      <h3 className="text-2xl font-bold text-zinc-50">
                        {formatCurrency(
                          reservations
                            .filter(r => !r.corporateId && r.status === 'checked_out' && getReservationDisplaySummary(r).balance > 0.01 && r.checkOut && differenceInDays(new Date(), new Date(r.checkOut)) > 30)
                            .reduce((acc, r) => acc + getReservationDisplaySummary(r).balance, 0) +
                          corporateAccounts
                            .filter(c => (c.currentBalance || 0) > 0 && c.createdAt && differenceInDays(new Date(), new Date(c.createdAt)) > 30)
                            .reduce((acc, c) => acc + (c.currentBalance || 0), 0),
                          currency, exchangeRate
                        )}
                      </h3>
                    </div>
                  </div>
                </div>
                <div className="bg-zinc-900 border border-zinc-800 p-6 rounded-3xl">
                  <div className="flex items-center gap-4 mb-4">
                    <div className="p-3 rounded-2xl bg-emerald-500/10 text-emerald-500">
                      <CheckCircle2 size={24} />
                    </div>
                    <div>
                      <p className="text-xs font-bold text-zinc-500 uppercase">Credit Available</p>
                      <h3 className="text-2xl font-bold text-zinc-50">
                        {formatCurrency(
                          guests.reduce((acc, g) => acc + (getGuestNonCorporateLiveBalance(g) < 0 ? Math.abs(getGuestNonCorporateLiveBalance(g)) : 0), 0) +
                          corporateAccounts.reduce((acc, c) => {
                            const creditLimit = Number(c.creditLimit) || 0;
                            const used = Math.max(Number(c.totalDebits) || 0, Number(c.currentBalance) || 0);
                            return acc + Math.max(0, creditLimit - used);
                          }, 0),
                          currency, exchangeRate
                        )}
                      </h3>
                    </div>
                  </div>
                </div>
              </div>

              {/* Consolidated City Ledger Reconciliation & 0-30 / 31-60 / 61-90 / >90 Debt Ageing Report */}
              <CityLedgerAgeingAndReconciliationPanel
                hotel={hotel}
                profile={profile}
                corporateAccounts={corporateAccounts}
                invoices={cityLedgerInvoices}
                ledgerEntries={validLedgerEntries}
                reservations={reservations}
                outstandingGuestBalancesTotal={guests.reduce(
                  (acc, g) => acc + (getGuestNonCorporateLiveBalance(g) > 0 ? getGuestNonCorporateLiveBalance(g) : 0),
                  0
                )}
                currency={currency}
                exchangeRate={exchangeRate}
                onOpenAccountFolio={(acc) => setSelectedCityLedgerFolioAccount(acc)}
              />

              <div className="bg-zinc-900 border border-zinc-800 rounded-3xl overflow-hidden">
                <div className="p-6 border-b border-zinc-800 flex items-center justify-between">
                  <h3 className="font-bold text-zinc-50">Aging Report (Accounts Receivable)</h3>
                  <div className="flex items-center gap-2">
                    <button 
                      onClick={() => {
                        if (hotel?.settings?.financial?.allowExportingReports === false && !['hotelAdmin', 'superAdmin'].includes(profile?.role || '')) {
                          toast.error('Exporting financial reports is disabled by hotel configuration.');
                          return;
                        }
                        exportToCSV(
                          [...guests, ...corporateAccounts]
                            .filter(a => ('currentBalance' in a ? a.currentBalance : getGuestLiveBalance(a as Guest)) > 0)
                            .map(a => ({
                              Name: a.name,
                              Type: 'currentBalance' in a ? 'Corporate' : 'Individual',
                              Balance: 'currentBalance' in a ? a.currentBalance : getGuestLiveBalance(a as Guest),
                              CreditLimit: a.creditLimit || 0,
                              Terms: 'paymentTerms' in a ? a.paymentTerms : 'N/A'
                            })),
                          'aging_report'
                        );
                        toast.success('Aging report CSV exported');
                      }}
                      className="flex items-center gap-2 px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-xl text-xs font-bold transition-all"
                      title="Export Aging Report as CSV"
                    >
                      <Download size={13} /> CSV
                    </button>
                    <button 
                      onClick={() => {
                        if (hotel?.settings?.financial?.allowExportingReports === false && !['hotelAdmin', 'superAdmin'].includes(profile?.role || '')) {
                          toast.error('Exporting financial reports is disabled by hotel configuration.');
                          return;
                        }
                        const agingList = [...guests, ...corporateAccounts]
                          .filter(a => ('currentBalance' in a ? a.currentBalance : getGuestLiveBalance(a as Guest)) > 0);
                        
                        if (agingList.length === 0) {
                          toast.info('No outstanding accounts receivable found.');
                          return;
                        }

                        const hotelName = hotel?.name || 'Hotel Property';
                        const cleanHotel = hotelName.replace(/[^a-zA-Z0-9]/g, '_');
                        exportTableToPDF({
                          title: 'Aging Report (Accounts Receivable)',
                          subtitle: 'Outstanding Customer & Corporate Account Balances',
                          hotelName,
                          hotelAddress: hotel?.branding?.address,
                          hotelPhone: hotel?.branding?.phone,
                          hotelEmail: hotel?.branding?.email,
                          generatedBy: profile?.displayName || profile?.name || profile?.email || 'Finance Administrator',
                          currency,
                          filename: `${cleanHotel}_aging_report_${format(new Date(), 'yyyy-MM-dd')}.pdf`,
                          headers: ['Debtor Name', 'Account Type', 'Outstanding Balance', 'Credit Limit', 'Payment Terms'],
                          rows: agingList.map(a => [
                            a.name,
                            'currentBalance' in a ? 'Corporate' : 'Individual',
                            formatCurrency('currentBalance' in a ? a.currentBalance : getGuestLiveBalance(a as Guest), currency, exchangeRate),
                            formatCurrency(a.creditLimit || 0, currency, exchangeRate),
                            'paymentTerms' in a ? a.paymentTerms : 'Immediate'
                          ])
                        });
                        toast.success('Aging report PDF exported successfully');
                      }}
                      className="flex items-center gap-2 px-3 py-1.5 bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 hover:bg-emerald-500/20 rounded-xl text-xs font-bold transition-all"
                      title="Export Aging Report as professional PDF"
                    >
                      <FileText size={13} /> PDF
                    </button>
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead>
                      <tr className="bg-zinc-950/50 border-b border-zinc-800">
                        <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Entity</th>
                        <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Type</th>
                        <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider text-right">Balance</th>
                        <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider text-right">Credit Limit</th>
                        <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Terms</th>
                        <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800">
                      {(() => {
                        const agingAccounts = [...guests, ...corporateAccounts]
                          .filter(a => Math.abs('currentBalance' in a ? a.currentBalance : getGuestLiveBalance(a as Guest)) > 0.01)
                          .sort((a, b) => {
                            const balA = 'currentBalance' in a ? (a.currentBalance || 0) : getGuestLiveBalance(a as Guest);
                            const balB = 'currentBalance' in b ? (b.currentBalance || 0) : getGuestLiveBalance(b as Guest);
                            return balB - balA;
                          });
                        const pagedAging = agingAccounts.slice((agingPage - 1) * agingPageSize, agingPage * agingPageSize);
                        if (agingAccounts.length === 0) {
                          return <tr><td colSpan={6} className="px-6 py-12 text-center text-zinc-500 italic">No accounts receivable balances found</td></tr>;
                        }
                        return pagedAging.map((account) => {
                          const balance = 'currentBalance' in account ? account.currentBalance : getGuestLiveBalance(account as Guest);
                          return (
                            <tr key={account.id} className="hover:bg-zinc-800/50 transition-colors">
                              <td className="px-6 py-4">
                                <div className="text-sm font-bold text-zinc-50">{account.name}</div>
                                <div className="text-[10px] text-zinc-500">{account.email}</div>
                              </td>
                              <td className="px-6 py-4">
                                <span className={cn(
                                  "px-2 py-1 rounded text-[10px] font-bold uppercase",
                                  'currentBalance' in account ? "bg-purple-500/10 text-purple-500" : "bg-blue-500/10 text-blue-500"
                                )}>
                                  {'currentBalance' in account ? 'Corporate' : 'Individual'}
                                </span>
                              </td>
                              <td className={cn(
                                "px-6 py-4 text-right font-bold",
                                balance > 0.01 ? "text-red-500" : balance < -0.01 ? "text-emerald-500" : "text-zinc-400"
                              )}>
                                {formatCurrency(balance, currency, exchangeRate)}
                              </td>
                              <td className="px-6 py-4 text-right text-sm text-zinc-400">
                                {formatCurrency(account.creditLimit || 0, currency, exchangeRate)}
                              </td>
                              <td className="px-6 py-4 text-xs text-zinc-500">
                                {'paymentTerms' in account ? account.paymentTerms || 'N/A' : 'N/A'}
                              </td>
                              <td className="px-6 py-4 text-right">
                                <button 
                                  onClick={() => setShowSettleModal(account)}
                                  className="px-3 py-1.5 bg-emerald-500/10 text-emerald-500 hover:bg-emerald-500 hover:text-zinc-50 rounded-lg text-[10px] font-bold transition-all"
                                >
                                  Settle
                                </button>
                              </td>
                            </tr>
                          );
                        });
                      })()}
                    </tbody>
                  </table>
                </div>
                <Pagination
                  currentPage={agingPage}
                  totalItems={[...guests, ...corporateAccounts].filter(a => Math.abs('currentBalance' in a ? a.currentBalance : getGuestLiveBalance(a as Guest)) > 0.01).length}
                  pageSize={agingPageSize}
                  onPageChange={setAgingPage}
                  onPageSizeChange={setAgingPageSize}
                  pageSizeOptions={[10, 25, 50]}
                  itemLabel="accounts"
                />
              </div>

              {selectedCityLedgerFolioAccount && (
                <SafeModalBoundary onClose={() => setSelectedCityLedgerFolioAccount(null)}>
                  <CorporateFolio
                    account={selectedCityLedgerFolioAccount}
                    onClose={() => setSelectedCityLedgerFolioAccount(null)}
                    initialTab="invoices"
                  />
                </SafeModalBoundary>
              )}
            </div>
          )}

          {activeTab === 'debtors' && (
            <div className="space-y-6">
              {(() => {
                const debtors = reservations.filter(r => {
                  const opStatus = r.operationalStatus || r.status;
                  const bal = getReservationDisplaySummary(r).balance;
                  const finStatus = r.financialStatus || (bal <= 0.01 ? 'SETTLED' : opStatus === 'checked_out' ? 'DEBTOR' : 'OUTSTANDING');
                  return opStatus === 'checked_out' && finStatus !== 'SETTLED' && bal > 0.01;
                }).filter(r => {
                  if (!searchQuery) return true;
                  return (
                    fuzzySearch(r.guestName || '', searchQuery) ||
                    fuzzySearch(r.roomNumber || '', searchQuery) ||
                    fuzzySearch(r.guestEmail || '', searchQuery) ||
                    fuzzySearch(r.id || '', searchQuery)
                  );
                });

                const totalDebt = debtors.reduce((sum, r) => sum + getReservationDisplaySummary(r).balance, 0);

                return (
                  <div className="space-y-6">
                    {/* Header Summary Cards */}
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      <div className="p-5 bg-red-500/10 border border-red-500/20 rounded-2xl">
                        <div className="flex items-center justify-between mb-2">
                          <AlertCircle size={20} className="text-red-400" />
                          <span className="text-[10px] font-black uppercase text-red-500 bg-red-500/20 px-2 py-0.5 rounded">Debtor Folios</span>
                        </div>
                        <div className="text-3xl font-black text-red-400 font-mono">
                          {formatCurrency(totalDebt, currency, exchangeRate)}
                        </div>
                        <div className="text-xs text-red-300/70 mt-1 font-bold">Total Checked-Out Outstanding Debt</div>
                      </div>

                      <div className="p-5 bg-zinc-900 border border-zinc-800 rounded-2xl">
                        <div className="flex items-center justify-between mb-2">
                          <Users size={20} className="text-amber-500" />
                          <span className="text-[10px] font-black uppercase text-amber-500 bg-amber-500/10 px-2 py-0.5 rounded">Count</span>
                        </div>
                        <div className="text-3xl font-black text-zinc-50 font-mono">
                          {debtors.length}
                        </div>
                        <div className="text-xs text-zinc-400 mt-1 font-bold">Checked-Out Guests with Debt</div>
                      </div>

                      <div className="p-5 bg-zinc-900 border border-zinc-800 rounded-2xl flex flex-col justify-between">
                        <div className="text-xs font-bold text-zinc-400 uppercase tracking-wider mb-2">Payment Collection Workflow</div>
                        <p className="text-xs text-zinc-500 leading-relaxed">
                          Checking out a guest preserves full payment access until the balance reaches ₦0. Click &quot;Receive Payment&quot; on any debtor to collect funds directly from their folio.
                        </p>
                      </div>
                    </div>

                    {/* Table View */}
                    <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden shadow-sm">
                      <div className="p-6 border-b border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                        <div>
                          <h3 className="font-bold text-zinc-50 text-lg flex items-center gap-2">
                            <AlertCircle size={18} className="text-red-500" />
                            Debtors List (Checked-Out Guest Balances)
                          </h3>
                          <p className="text-xs text-zinc-400">All checked-out guest folios with active financial debt requiring settlement</p>
                        </div>
                        <div className="flex items-center gap-3">
                          <div className="relative">
                            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" />
                            <input
                              type="text"
                              value={searchQuery}
                              onChange={(e) => setSearchQuery(e.target.value)}
                              placeholder="Search debtor or room..."
                              className="pl-9 pr-4 py-1.5 bg-zinc-950 border border-zinc-800 rounded-xl text-xs text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-emerald-500"
                            />
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              onClick={() => {
                                exportToCSV(
                                  debtors.map(d => {
                                    const disp = getReservationDisplaySummary(d);
                                    return {
                                      Guest: d.guestName,
                                      Room: d.roomNumber,
                                      'Check In': d.checkIn,
                                      'Check Out': d.checkOut,
                                      Duration: formatStayDuration(d.checkIn, d.checkOut, d.overstayNights || 0),
                                      OperationalStatus: 'CHECKED_OUT',
                                      FinancialStatus: 'DEBTOR',
                                      TotalAmount: disp.totalCharges,
                                      PaidAmount: disp.totalPayments,
                                      OutstandingBalance: disp.balance
                                    };
                                  }),
                                  `debtors_report_${format(new Date(), 'yyyy-MM-dd')}`
                                );
                                toast.success('Debtors report CSV exported');
                              }}
                              className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-xl text-xs font-bold transition-all"
                              title="Export debtors as CSV"
                            >
                              <Download size={13} /> CSV
                            </button>
                            <button
                              onClick={() => {
                                if (debtors.length === 0) {
                                  toast.info('No debtors records to export.');
                                  return;
                                }
                                const hotelName = hotel?.name || 'Hotel Property';
                                const cleanHotel = hotelName.replace(/[^a-zA-Z0-9]/g, '_');
                                exportTableToPDF({
                                  title: 'Outstanding Guest Debtors Archive',
                                  subtitle: 'Checked-Out Folios with Active Debts Requiring Settlement',
                                  hotelName,
                                  hotelAddress: hotel?.branding?.address,
                                  hotelPhone: hotel?.branding?.phone,
                                  hotelEmail: hotel?.branding?.email,
                                  generatedBy: profile?.displayName || profile?.name || profile?.email || 'Finance Administrator',
                                  currency,
                                  filename: `${cleanHotel}_debtors_report_${format(new Date(), 'yyyy-MM-dd')}.pdf`,
                                  headers: ['Guest Name', 'Room', 'Check In', 'Check Out', 'Total Billed', 'Total Paid', 'Outstanding Debt', 'Status'],
                                  rows: debtors.map(d => {
                                    const disp = getReservationDisplaySummary(d);
                                    return [
                                      d.guestName,
                                      d.roomNumber,
                                      d.checkIn,
                                      d.checkOut,
                                      formatCurrency(disp.totalCharges, currency, exchangeRate),
                                      formatCurrency(disp.totalPayments, currency, exchangeRate),
                                      formatCurrency(disp.balance, currency, exchangeRate),
                                      'DEBTOR'
                                    ];
                                  })
                                });
                                toast.success('Debtors report PDF exported successfully');
                              }}
                              className="flex items-center gap-1.5 px-3 py-1.5 bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 hover:bg-emerald-500/20 rounded-xl text-xs font-bold transition-all"
                              title="Export debtors as professional PDF"
                            >
                              <FileText size={13} /> PDF
                            </button>
                          </div>
                        </div>
                      </div>

                      <div className="overflow-x-auto">
                        <table className="w-full text-left">
                          <thead>
                            <tr className="bg-zinc-950/50 border-b border-zinc-800">
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Guest & Contact</th>
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Room</th>
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Stay Duration</th>
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Status</th>
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider text-right">Charges / Paid</th>
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider text-right">Outstanding Debt</th>
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider text-right">Actions</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-zinc-800">
                            {debtors.length === 0 ? (
                              <tr>
                                <td colSpan={7} className="px-6 py-12 text-center text-zinc-500 italic">
                                  No checked-out guests with outstanding balances found.
                                </td>
                              </tr>
                            ) : (
                              debtors.slice((debtorsPage - 1) * debtorsPageSize, debtorsPage * debtorsPageSize).map((res) => {
                                const disp = getReservationDisplaySummary(res);
                                const totalChargesDisplay = disp.totalCharges;
                                const totalPaidDisplay = disp.totalPayments;
                                const bal = disp.balance;
                                const opStatus = res.operationalStatus || res.status;
                                return (
                                  <tr key={res.id} className="hover:bg-zinc-800/40 transition-colors">
                                    <td className="px-6 py-4">
                                      <div className="text-sm font-bold text-zinc-50">{res.guestName}</div>
                                      <div className="text-[10px] text-zinc-400">{res.guestEmail || res.guestPhone || 'No contact info'}</div>
                                    </td>
                                    <td className="px-6 py-4">
                                      <span className="px-2.5 py-1 bg-zinc-950 border border-zinc-800 rounded-lg text-xs font-mono font-bold text-zinc-200">
                                        Room {res.roomNumber}
                                      </span>
                                    </td>
                                    <td className="px-6 py-4">
                                      <div className="text-xs font-medium text-zinc-300">
                                        {safeFormatDate(res.checkIn, 'MMM d, yyyy')} - {safeFormatDate(res.checkOut, 'MMM d, yyyy')}
                                      </div>
                                      <StayDurationDisplay checkIn={res.checkIn} checkOut={res.checkOut} overstayNights={res.overstayNights} status={res.status} className="text-[10px] font-black text-amber-500 mt-0.5" />
                                    </td>
                                    <td className="px-6 py-4">
                                      <div className="flex flex-col gap-1 items-start">
                                        <span className="px-2 py-0.5 rounded text-[9px] font-black uppercase bg-zinc-800 text-zinc-300 border border-zinc-700">
                                          {opStatus.replace('_', ' ')}
                                        </span>
                                        <span className="px-2 py-0.5 rounded text-[9px] font-black uppercase bg-red-500/20 text-red-400 border border-red-500/30">
                                          DEBTOR
                                        </span>
                                      </div>
                                    </td>
                                    <td className="px-6 py-4 text-right">
                                      <div className="text-xs text-zinc-300 font-mono">
                                        {formatCurrency(totalChargesDisplay, currency, exchangeRate)}
                                      </div>
                                      <div className="text-[10px] text-emerald-400 font-mono">
                                        Paid: {formatCurrency(totalPaidDisplay, currency, exchangeRate)}
                                      </div>
                                    </td>
                                    <td className="px-6 py-4 text-right">
                                      <span className="text-base font-black text-red-400 font-mono">
                                        {formatCurrency(bal, currency, exchangeRate)}
                                      </span>
                                    </td>
                                    <td className="px-6 py-4 text-right">
                                      <div className="flex items-center justify-end gap-2">
                                        <button
                                          onClick={() => {
                                            setSelectedReservation(res);
                                            setShowFolio(true);
                                          }}
                                          className="px-3 py-1.5 bg-emerald-500 text-black font-black text-[10px] uppercase tracking-wider rounded-lg hover:bg-emerald-400 transition-all flex items-center gap-1 active:scale-95 shadow-md shadow-emerald-500/10"
                                        >
                                          <DollarSign size={12} />
                                          Receive Payment
                                        </button>
                                        <button
                                          onClick={() => {
                                            setSelectedReservation(res);
                                            setShowFolio(true);
                                          }}
                                          className="px-2.5 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-bold text-[10px] uppercase tracking-wider rounded-lg transition-all"
                                        >
                                          View Folio
                                        </button>
                                      </div>
                                    </td>
                                  </tr>
                                );
                              })
                            )}
                          </tbody>
                        </table>
                      </div>
                      <Pagination
                        currentPage={debtorsPage}
                        totalItems={debtors.length}
                        pageSize={debtorsPageSize}
                        onPageChange={setDebtorsPage}
                        onPageSizeChange={setDebtorsPageSize}
                        pageSizeOptions={[10, 25, 50]}
                        itemLabel="debtors"
                      />
                    </div>
                  </div>
                );
              })()}
            </div>
          )}

          {activeTab === 'ar_debt_ledger' && (
            <div className="bg-zinc-950 rounded-2xl">
              <OutstandingGuestLedger
                hotel={hotel}
                profile={profile}
                currency={currency}
                exchangeRate={exchangeRate}
              />
            </div>
          )}

          {activeTab === 'suppliers' && (
            <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
              <div className="p-6 border-b border-zinc-800 flex justify-between items-center">
                <div>
                  <h3 className="font-bold text-zinc-50">Supplier Accounts</h3>
                  <p className="text-xs text-zinc-500">Manage vendor balances and payments</p>
                </div>
                <button 
                  onClick={() => setShowAddSupplierModal(true)}
                  className="bg-emerald-500 text-zinc-50 px-4 py-2 rounded-xl text-sm font-bold transition-all active:scale-95"
                >
                  Add Supplier
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr className="bg-zinc-950 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">
                      <th className="px-6 py-4">Supplier</th>
                      <th className="px-6 py-4">Category</th>
                      <th className="px-6 py-4 text-right">Balance</th>
                      <th className="px-6 py-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800">
                    {suppliers.length === 0 ? (
                      <tr><td colSpan={4} className="px-6 py-12 text-center text-zinc-500 italic">No suppliers found</td></tr>
                    ) : (
                      suppliers.slice((suppliersPage - 1) * suppliersPageSize, suppliersPage * suppliersPageSize).map((s) => (
                        <tr key={s.id} className="hover:bg-zinc-800/50 transition-colors">
                          <td className="px-6 py-4 text-sm text-zinc-50 font-medium">{s.name}</td>
                          <td className="px-6 py-4 text-xs text-zinc-400">{s.category}</td>
                          <td className="px-6 py-4 text-right font-bold text-red-500">{formatCurrency(s.balance, currency, exchangeRate)}</td>
                          <td className="px-6 py-4 text-right">
                            <button 
                              onClick={() => {
                                setShowPaySupplierModal(s);
                                setPayData({ ...payData, amount: s.balance });
                              }}
                              className="text-xs font-bold text-emerald-500 hover:text-emerald-400 transition-colors"
                            >
                              Pay
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              <Pagination
                currentPage={suppliersPage}
                totalItems={suppliers.length}
                pageSize={suppliersPageSize}
                onPageChange={setSuppliersPage}
                onPageSizeChange={setSuppliersPageSize}
                pageSizeOptions={[10, 25, 50]}
                itemLabel="suppliers"
              />
            </div>
          )}

          {activeTab === 'expenses' && (() => {
            const expenseRecords = validRecords.filter(r => r.type === 'expense');
            const totalExpensesAmt = expenseRecords.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
            const expenseCategories = Array.from(new Set([...categories.expense, ...expenseRecords.map(r => r.category).filter(Boolean)]));

            return (
              <div className="space-y-6">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div className="p-5 bg-red-500/10 border border-red-500/20 rounded-2xl">
                    <div className="flex items-center justify-between mb-2">
                      <TrendingDown size={20} className="text-red-400" />
                      <span className="text-[10px] font-black uppercase text-red-500 bg-red-500/20 px-2 py-0.5 rounded">Total Expenses</span>
                    </div>
                    <div className="text-3xl font-black text-red-400 font-mono">
                      {formatCurrency(totalExpensesAmt, currency, exchangeRate)}
                    </div>
                    <div className="text-xs text-red-300/70 mt-1 font-bold">{expenseRecords.length} Recorded Outflows</div>
                  </div>
                  <div className="md:col-span-2 bg-zinc-900 border border-zinc-800 rounded-2xl p-5">
                    <h4 className="text-xs font-bold text-zinc-400 uppercase tracking-wider mb-3">Expense Breakdown by Category</h4>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      {expenseCategories.map(cat => {
                        const catTotal = expenseRecords.filter(r => r.category === cat).reduce((s, r) => s + (Number(r.amount) || 0), 0);
                        return (
                          <div key={cat} className="bg-zinc-950 border border-zinc-800 rounded-xl p-3">
                            <div className="text-[10px] font-bold text-zinc-500 uppercase truncate">{cat}</div>
                            <div className="text-sm font-bold text-zinc-100 mt-1 font-mono">{formatCurrency(catTotal, currency, exchangeRate)}</div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                  <div className="p-6 border-b border-zinc-800 flex items-center justify-between">
                    <div>
                      <h3 className="font-bold text-zinc-50">Expense Records</h3>
                      <p className="text-xs text-zinc-500">All verified hotel expenses and supplier payouts</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setNewRecord({ type: 'expense', category: categories.expense[0], amount: 0, description: '', paymentMethod: 'cash' });
                        setShowAddModal(true);
                      }}
                      className="bg-red-500 hover:bg-red-600 text-zinc-50 px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5"
                    >
                      <Plus size={14} /> Record Expense
                    </button>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left">
                      <thead>
                        <tr className="bg-zinc-950 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">
                          <th className="px-6 py-4">Date</th>
                          <th className="px-6 py-4">Description</th>
                          <th className="px-6 py-4">Category</th>
                          <th className="px-6 py-4">Method</th>
                          <th className="px-6 py-4 text-right">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-800">
                        {expenseRecords.length === 0 ? (
                          <tr>
                            <td colSpan={5} className="px-6 py-12 text-center text-zinc-500 italic">No expense records recorded yet.</td>
                          </tr>
                        ) : (
                          expenseRecords.slice((expensesPage - 1) * expensesPageSize, expensesPage * expensesPageSize).map(record => (
                            <tr key={record.id} className="hover:bg-zinc-800/50 transition-colors">
                              <td className="px-6 py-4 text-xs text-zinc-300">{safeFormatDate(record.timestamp, 'yyyy-MM-dd HH:mm')}</td>
                              <td className="px-6 py-4 text-sm text-zinc-50">{record.description}</td>
                              <td className="px-6 py-4"><span className="px-2 py-1 bg-zinc-800 rounded text-[10px] font-medium text-zinc-400">{record.category}</span></td>
                              <td className="px-6 py-4 text-xs text-zinc-500 capitalize">{record.paymentMethod}</td>
                              <td className="px-6 py-4 text-right font-bold text-sm text-red-500">-{formatCurrency(record.amount, currency, exchangeRate)}</td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                  <Pagination
                    currentPage={expensesPage}
                    totalItems={expenseRecords.length}
                    pageSize={expensesPageSize}
                    onPageChange={setExpensesPage}
                    onPageSizeChange={setExpensesPageSize}
                    pageSizeOptions={[15, 25, 50]}
                    itemLabel="expenses"
                  />
                </div>
              </div>
            );
          })()}

          {activeTab === 'accounts' && (
            <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
              <div className="p-6 border-b border-zinc-800 flex justify-between items-center">
                <div>
                  <h3 className="font-bold text-zinc-50">Chart of Accounts</h3>
                  <p className="text-xs text-zinc-500">Financial structure and balances</p>
                </div>
                <button 
                  onClick={() => setShowAddAccountModal(true)}
                  className="bg-emerald-500 text-zinc-50 px-4 py-2 rounded-xl text-sm font-bold transition-all active:scale-95"
                >
                  New Account
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr className="bg-zinc-950 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">
                      <th className="px-6 py-4">Code</th>
                      <th className="px-6 py-4">Account Name</th>
                      <th className="px-6 py-4">Type</th>
                      <th className="px-6 py-4 text-right">Balance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800">
                    {accounts.length === 0 ? (
                      <tr><td colSpan={4} className="px-6 py-12 text-center text-zinc-500 italic">No accounts defined</td></tr>
                    ) : (
                      accounts.slice((accountsPage - 1) * accountsPageSize, accountsPage * accountsPageSize).map((a) => (
                        <tr key={a.id} className="hover:bg-zinc-800/50 transition-colors">
                          <td className="px-6 py-4 text-xs text-zinc-500 font-mono">{a.code}</td>
                          <td className="px-6 py-4 text-sm text-zinc-50 font-medium">{a.name}</td>
                          <td className="px-6 py-4 text-xs text-zinc-400 capitalize">{a.type}</td>
                          <td className="px-6 py-4 text-right font-bold text-zinc-50">{formatCurrency(a.balance, currency, exchangeRate)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              <Pagination
                currentPage={accountsPage}
                totalItems={accounts.length}
                pageSize={accountsPageSize}
                onPageChange={setAccountsPage}
                onPageSizeChange={setAccountsPageSize}
                pageSizeOptions={[15, 25, 50]}
                itemLabel="accounts"
              />
            </div>
          )}

          {activeTab === 'pos' && (
            <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
              <div className="p-6 border-b border-zinc-800 flex justify-between items-center">
                <div>
                  <h3 className="font-bold text-zinc-50">Purchase Orders</h3>
                  <p className="text-xs text-zinc-500">Manage inventory procurement</p>
                </div>
                <button 
                  onClick={() => setShowAddPOModal(true)}
                  className="bg-emerald-500 text-zinc-50 px-4 py-2 rounded-xl text-sm font-bold transition-all active:scale-95"
                >
                  Create PO
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr className="bg-zinc-950 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">
                      <th className="px-6 py-4">PO #</th>
                      <th className="px-6 py-4">Supplier</th>
                      <th className="px-6 py-4">Status</th>
                      <th className="px-6 py-4 text-right">Total</th>
                      <th className="px-6 py-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800">
                    {purchaseOrders.length === 0 ? (
                      <tr><td colSpan={5} className="px-6 py-12 text-center text-zinc-500 italic">No purchase orders found</td></tr>
                    ) : (
                      purchaseOrders.slice((posPage - 1) * posPageSize, posPage * posPageSize).map((po) => (
                        <tr key={po.id} className="hover:bg-zinc-800/50 transition-colors">
                          <td className="px-6 py-4 text-xs text-zinc-50 font-mono">{(po.id || '').slice(0, 8)}</td>
                          <td className="px-6 py-4 text-sm text-zinc-400">{suppliers.find(s => s.id === po.supplierId)?.name || 'Unknown'}</td>
                          <td className="px-6 py-4">
                            <div className="flex flex-col gap-1">
                              <span className={cn(
                                "px-2 py-1 rounded text-[10px] font-bold uppercase w-fit",
                                po.status === 'received' ? "bg-emerald-500/10 text-emerald-500" : "bg-amber-500/10 text-amber-500"
                              )}>{po.status}</span>
                              <span className={cn(
                                "px-2 py-1 rounded text-[10px] font-bold uppercase w-fit",
                                po.paymentStatus === 'paid' ? "bg-blue-500/10 text-blue-500" : "bg-red-500/10 text-red-500"
                              )}>{po.paymentStatus}</span>
                            </div>
                          </td>
                          <td className="px-6 py-4 text-right font-bold text-zinc-50">{formatCurrency(po.totalAmount, currency, exchangeRate)}</td>
                          <td className="px-6 py-4 text-right">
                            <div className="flex justify-end gap-2">
                              {po.status !== 'received' && (
                                <button 
                                  onClick={() => handleReceivePO(po)}
                                  disabled={isSaving}
                                  className="text-xs font-bold text-emerald-500 hover:text-emerald-400 transition-colors disabled:opacity-50"
                                >
                                  Receive
                                </button>
                              )}
                              {po.paymentStatus !== 'paid' && (
                                <button 
                                  onClick={() => handlePayPO(po)}
                                  disabled={isSaving}
                                  className="text-xs font-bold text-blue-500 hover:text-blue-400 transition-colors disabled:opacity-50"
                                >
                                  Pay
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              <Pagination
                currentPage={posPage}
                totalItems={purchaseOrders.length}
                pageSize={posPageSize}
                onPageChange={setPosPage}
                onPageSizeChange={setPosPageSize}
                pageSizeOptions={[10, 25, 50]}
                itemLabel="purchase orders"
              />
            </div>
          )}

          {activeTab === 'commissions' && (
            <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
              <div className="p-6 border-b border-zinc-800">
                <h3 className="font-bold text-zinc-50">Agent Commissions</h3>
                <p className="text-xs text-zinc-500">Track and pay commissions to booking agents</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr className="bg-zinc-950 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">
                      <th className="px-6 py-4">Agent</th>
                      <th className="px-6 py-4">Reservation</th>
                      <th className="px-6 py-4 text-right">Amount</th>
                      <th className="px-6 py-4 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800">
                    {commissions.length === 0 ? (
                      <tr><td colSpan={4} className="px-6 py-12 text-center text-zinc-500 italic">No commissions found</td></tr>
                    ) : (
                      commissions.slice((commissionsPage - 1) * commissionsPageSize, commissionsPage * commissionsPageSize).map((c) => (
                        <tr key={c.id} className="hover:bg-zinc-800/50 transition-colors">
                          <td className="px-6 py-4 text-sm text-zinc-50 font-medium">{c.agentName}</td>
                          <td className="px-6 py-4 text-xs text-zinc-400">{c.reservationId}</td>
                          <td className="px-6 py-4 text-right font-bold text-zinc-50">{formatCurrency(c.amount, currency, exchangeRate)}</td>
                          <td className="px-6 py-4 text-right">
                            <span className={cn(
                              "px-2 py-1 rounded text-[10px] font-bold uppercase",
                              c.status === 'paid' ? "bg-emerald-500/10 text-emerald-500" : "bg-amber-500/10 text-amber-500"
                            )}>{c.status}</span>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              <Pagination
                currentPage={commissionsPage}
                totalItems={commissions.length}
                pageSize={commissionsPageSize}
                onPageChange={setCommissionsPage}
                onPageSizeChange={setCommissionsPageSize}
                pageSizeOptions={[10, 25, 50]}
                itemLabel="commissions"
              />
            </div>
          )}

          {activeTab === 'payments' && (
            <div className="space-y-6">
              {(() => {
                const filteredPayments = unifiedPayments.filter(p => {
                  if (paymentsMethodFilter !== 'all' && p.method !== paymentsMethodFilter) return false;
                  if (!paymentsSearch) return true;
                  const q = paymentsSearch.toLowerCase();
                  return (
                    p.payer.toLowerCase().includes(q) ||
                    p.roomNumber.toLowerCase().includes(q) ||
                    p.description.toLowerCase().includes(q) ||
                    p.id.toLowerCase().includes(q) ||
                    p.source.toLowerCase().includes(q)
                  );
                });

                const totalPaid = filteredPayments.reduce((s, p) => s + p.amount, 0);
                const cashPaid = filteredPayments.filter(p => p.method === 'cash').reduce((s, p) => s + p.amount, 0);
                const cardPaid = filteredPayments.filter(p => p.method === 'card' || p.method === 'pos').reduce((s, p) => s + p.amount, 0);
                const transferPaid = filteredPayments.filter(p => p.method === 'transfer' || p.method === 'bank transfer').reduce((s, p) => s + p.amount, 0);

                return (
                  <div className="space-y-6">
                    {/* Header Cards */}
                    <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                      <div className="p-5 bg-emerald-500/10 border border-emerald-500/20 rounded-2xl">
                        <div className="flex items-center justify-between mb-2">
                          <CreditCard size={20} className="text-emerald-400" />
                          <span className="text-[10px] font-black uppercase text-emerald-500 bg-emerald-500/20 px-2 py-0.5 rounded">Total Inflow</span>
                        </div>
                        <div className="text-2xl font-black text-emerald-400 font-mono">
                          {formatCurrency(totalPaid, currency, exchangeRate)}
                        </div>
                        <div className="text-xs text-emerald-300/70 mt-1 font-bold">Total Verified Collections</div>
                      </div>

                      <div className="p-5 bg-zinc-900 border border-zinc-800 rounded-2xl">
                        <div className="flex items-center justify-between mb-2">
                          <Wallet size={20} className="text-amber-400" />
                          <span className="text-[10px] font-black uppercase text-amber-500 bg-amber-500/10 px-2 py-0.5 rounded">Cash</span>
                        </div>
                        <div className="text-2xl font-black text-zinc-50 font-mono">
                          {formatCurrency(cashPaid, currency, exchangeRate)}
                        </div>
                        <div className="text-xs text-zinc-400 mt-1 font-bold">Cash Receipts</div>
                      </div>

                      <div className="p-5 bg-zinc-900 border border-zinc-800 rounded-2xl">
                        <div className="flex items-center justify-between mb-2">
                          <CreditCard size={20} className="text-sky-400" />
                          <span className="text-[10px] font-black uppercase text-sky-500 bg-sky-500/10 px-2 py-0.5 rounded">Card / POS</span>
                        </div>
                        <div className="text-2xl font-black text-zinc-50 font-mono">
                          {formatCurrency(cardPaid, currency, exchangeRate)}
                        </div>
                        <div className="text-xs text-zinc-400 mt-1 font-bold">Electronic Terminal</div>
                      </div>

                      <div className="p-5 bg-zinc-900 border border-zinc-800 rounded-2xl">
                        <div className="flex items-center justify-between mb-2">
                          <Building2 size={20} className="text-indigo-400" />
                          <span className="text-[10px] font-black uppercase text-indigo-500 bg-indigo-500/10 px-2 py-0.5 rounded">Transfer</span>
                        </div>
                        <div className="text-2xl font-black text-zinc-50 font-mono">
                          {formatCurrency(transferPaid, currency, exchangeRate)}
                        </div>
                        <div className="text-xs text-zinc-400 mt-1 font-bold">Direct Bank Transfers</div>
                      </div>
                    </div>

                    {/* Table Container */}
                    <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                      <div className="p-6 border-b border-zinc-800 flex flex-col md:flex-row md:items-center justify-between gap-4">
                        <div>
                          <h3 className="font-bold text-zinc-50">Payments & Collections Ledger</h3>
                          <p className="text-xs text-zinc-500">Live record of all verified payment inflows across hotel operations</p>
                        </div>
                        <div className="flex flex-wrap items-center gap-3">
                          <div className="relative">
                            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" />
                            <input
                              type="text"
                              value={paymentsSearch}
                              onChange={(e) => setPaymentsSearch(e.target.value)}
                              placeholder="Search payer, room, ref..."
                              className="pl-9 pr-4 py-1.5 bg-zinc-950 border border-zinc-800 rounded-xl text-xs text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-emerald-500"
                            />
                          </div>

                          <select
                            value={paymentsMethodFilter}
                            onChange={(e) => setPaymentsMethodFilter(e.target.value)}
                            className="bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-emerald-500"
                          >
                            <option value="all">All Methods</option>
                            <option value="cash">Cash</option>
                            <option value="card">Card / POS</option>
                            <option value="transfer">Bank Transfer</option>
                          </select>

                          <button
                            onClick={() => {
                              exportToCSV(
                                filteredPayments.map(p => ({
                                  Date: safeFormatDate(p.timestamp, 'yyyy-MM-dd HH:mm'),
                                  Payer: p.payer,
                                  Room: p.roomNumber,
                                  Amount: p.amount,
                                  Method: p.method.toUpperCase(),
                                  Source: p.source,
                                  Description: p.description,
                                  RecordedBy: p.recordedBy
                                })),
                                `payments_report_${format(new Date(), 'yyyy-MM-dd')}`
                              );
                              toast.success('Payments CSV exported successfully');
                            }}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-xl text-xs font-bold transition-all"
                            title="Export payments as CSV"
                          >
                            <Download size={13} /> CSV
                          </button>
                        </div>
                      </div>

                      <div className="overflow-x-auto">
                        <table className="w-full text-left">
                          <thead>
                            <tr className="bg-zinc-950/50 border-b border-zinc-800">
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Date & Time</th>
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Payer / Guest</th>
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Room</th>
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Method</th>
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Source / Channel</th>
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Recorded By</th>
                              <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider text-right">Amount</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-zinc-800">
                            {filteredPayments.length === 0 ? (
                              <tr>
                                <td colSpan={7} className="px-6 py-12 text-center text-zinc-500 italic">
                                  No payment transactions recorded matching your search.
                                </td>
                              </tr>
                            ) : (
                              filteredPayments.slice((paymentsPage - 1) * paymentsPageSize, paymentsPage * paymentsPageSize).map((p) => (
                                <tr key={p.id} className="hover:bg-zinc-800/40 transition-colors">
                                  <td className="px-6 py-4 text-xs text-zinc-400 font-mono">
                                    {safeFormatDate(p.timestamp, 'MMM d, yyyy HH:mm')}
                                  </td>
                                  <td className="px-6 py-4">
                                    <div className="text-sm font-bold text-zinc-50">{p.payer}</div>
                                    <div className="text-[10px] text-zinc-500 truncate max-w-xs">{p.description}</div>
                                  </td>
                                  <td className="px-6 py-4">
                                    <span className="px-2 py-0.5 bg-zinc-950 border border-zinc-800 rounded text-xs font-mono font-bold text-zinc-300">
                                      {p.roomNumber}
                                    </span>
                                  </td>
                                  <td className="px-6 py-4">
                                    <span className={cn(
                                      "px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-wider",
                                      p.method === 'cash' ? "bg-amber-500/10 text-amber-400 border border-amber-500/20" :
                                      p.method === 'transfer' ? "bg-indigo-500/10 text-indigo-400 border border-indigo-500/20" :
                                      "bg-sky-500/10 text-sky-400 border border-sky-500/20"
                                    )}>
                                      {p.method}
                                    </span>
                                  </td>
                                  <td className="px-6 py-4 text-xs text-zinc-400 font-medium">
                                    {p.source}
                                  </td>
                                  <td className="px-6 py-4 text-xs text-zinc-400">
                                    {p.recordedBy}
                                  </td>
                                  <td className="px-6 py-4 text-right">
                                    <span className="text-sm font-bold font-mono text-emerald-400">
                                      +{formatCurrency(p.amount, currency, exchangeRate)}
                                    </span>
                                  </td>
                                </tr>
                              ))
                            )}
                          </tbody>
                        </table>
                      </div>
                      <Pagination
                        currentPage={paymentsPage}
                        totalItems={filteredPayments.length}
                        pageSize={paymentsPageSize}
                        onPageChange={setPaymentsPage}
                        onPageSizeChange={setPaymentsPageSize}
                        pageSizeOptions={[15, 25, 50]}
                        itemLabel="payments"
                      />
                    </div>

                    {/* Confirmed Refunds & Payouts Record Table */}
                    {(() => {
                      const ledgerRefunds = validLedgerEntries
                        .filter(e =>
                          e.type === 'debit' &&
                          String(e.category).toLowerCase() === 'refund' &&
                          !String(e.description || '').toLowerCase().includes('linked room')
                        )
                        .map(e => {
                          const res = reservations.find(r => r.id === e.reservationId);
                          const guestObj = guests.find(g => g.id === e.guestId);
                          const method = (e.paymentMethod || e.description?.match(/Refund\s*\(([^)]+)\)/i)?.[1] || 'cash').toLowerCase();
                          return {
                            id: e.id,
                            timestamp: (e as any).refundDateTime || e.timestamp || '',
                            guestName: res?.guestName || guestObj?.name || 'Guest',
                            roomNumber: res?.roomNumber || 'N/A',
                            method,
                            referenceCode: e.referenceCode || '',
                            reason: (e as any).refundReason || e.description || 'Refund',
                            status: (e as any).refundStatus || 'Refunded',
                            processedBy: (e as any).postedByName || (e as any).processedBy?.name || 'Staff',
                            amount: e.amount
                          };
                        });

                      const seenLedgerIds = new Set(ledgerRefunds.map(r => r.id));
                      const standaloneFinanceRefunds = validRecords
                        .filter(r => isRefundFinanceRecord(r) && (!r.referenceId || !seenLedgerIds.has(r.referenceId)))
                        .map(r => {
                          const res = reservations.find(resItem => resItem.id === r.reservationId || resItem.id === r.referenceId);
                          const guestObj = guests.find(g => g.id === r.guestId);
                          return {
                            id: r.id,
                            timestamp: r.refundDateTime || r.timestamp || '',
                            guestName: res?.guestName || guestObj?.name || 'Guest',
                            roomNumber: res?.roomNumber || 'N/A',
                            method: (r.refundMethod || r.paymentMethod || 'cash').toLowerCase(),
                            referenceCode: r.referenceCode || '',
                            reason: r.refundReason || r.description || 'Refund',
                            status: r.refundStatus || 'Refunded',
                            processedBy: r.processedBy?.name || r.postedByName || 'Staff',
                            amount: r.amount
                          };
                        });

                      const allRefunds = [...ledgerRefunds, ...standaloneFinanceRefunds]
                        .filter(rf => {
                          const q = paymentsSearch.trim().toLowerCase();
                          const matchSearch = !q ||
                            rf.guestName.toLowerCase().includes(q) ||
                            rf.roomNumber.toLowerCase().includes(q) ||
                            rf.reason.toLowerCase().includes(q) ||
                            rf.referenceCode.toLowerCase().includes(q);
                          const matchMethod = paymentsMethodFilter === 'all' || rf.method === paymentsMethodFilter;
                          return matchSearch && matchMethod;
                        })
                        .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

                      const totalRefundedVal = allRefunds.reduce((acc, rf) => acc + rf.amount, 0);

                      return (
                        <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                          <div className="p-6 border-b border-zinc-800 flex flex-wrap items-center justify-between gap-4">
                            <div>
                              <h3 className="font-bold text-zinc-50 flex items-center gap-2">
                                <span>Confirmed Refunds</span>
                                <span className="px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-300 border border-rose-500/30 text-[10px] font-black uppercase">
                                  {allRefunds.length} {allRefunds.length === 1 ? 'Record' : 'Records'}
                                </span>
                              </h3>
                              <p className="text-xs text-zinc-500">Verified guest refunds linked to original folio overpayments</p>
                            </div>
                            <div className="text-right">
                              <span className="text-[10px] font-bold uppercase text-zinc-500 block">Total Refunded</span>
                              <span className="text-base font-black font-mono text-rose-400">
                                {formatCurrency(totalRefundedVal, currency, exchangeRate)}
                              </span>
                            </div>
                          </div>
                          <div className="overflow-x-auto">
                            <table className="w-full text-left">
                              <thead>
                                <tr className="bg-zinc-950/50 border-b border-zinc-800">
                                  <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Refund Date & Time</th>
                                  <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Guest / Reason</th>
                                  <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Room</th>
                                  <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Method</th>
                                  <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Status</th>
                                  <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Processed By</th>
                                  <th className="px-6 py-4 text-[10px] font-bold text-zinc-500 uppercase tracking-wider text-right">Refund Amount</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-zinc-800">
                                {allRefunds.length === 0 ? (
                                  <tr>
                                    <td colSpan={7} className="px-6 py-10 text-center text-zinc-500 italic text-xs">
                                      No refund transactions recorded.
                                    </td>
                                  </tr>
                                ) : (
                                  allRefunds.map((rf) => (
                                    <tr key={rf.id} className="hover:bg-zinc-800/40 transition-colors">
                                      <td className="px-6 py-4 text-xs text-zinc-400 font-mono">
                                        {safeFormatDate(rf.timestamp, 'MMM d, yyyy HH:mm')}
                                      </td>
                                      <td className="px-6 py-4">
                                        <div className="text-sm font-bold text-zinc-50">{rf.guestName}</div>
                                        <div className="text-[10px] text-zinc-400 truncate max-w-xs">
                                          {rf.reason}{rf.referenceCode ? ` • Ref: ${rf.referenceCode}` : ''}
                                        </div>
                                      </td>
                                      <td className="px-6 py-4">
                                        <span className="px-2 py-0.5 bg-zinc-950 border border-zinc-800 rounded text-xs font-mono font-bold text-zinc-300">
                                          {rf.roomNumber}
                                        </span>
                                      </td>
                                      <td className="px-6 py-4">
                                        <span className="px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-wider bg-zinc-800 text-zinc-200 border border-zinc-700">
                                          {rf.method}
                                        </span>
                                      </td>
                                      <td className="px-6 py-4">
                                        <span className="px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-rose-500/20 text-rose-300 border border-rose-500/30">
                                          {rf.status}
                                        </span>
                                      </td>
                                      <td className="px-6 py-4 text-xs text-zinc-400">{rf.processedBy}</td>
                                      <td className="px-6 py-4 text-right font-bold font-mono text-sm text-rose-400">
                                        -{formatCurrency(rf.amount, currency, exchangeRate)}
                                      </td>
                                    </tr>
                                  ))
                                )}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                );
              })()}
            </div>
          )}

          {activeTab === 'reports' && (
            <div className="space-y-6">
              <div className="bg-zinc-900 border border-zinc-800 p-6 rounded-2xl flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div>
                  <h3 className="font-bold text-zinc-50">Report Parameters</h3>
                  <p className="text-xs text-zinc-500">Select date range and filters for your reports</p>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex flex-col gap-1">
                    <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Category</label>
                    <select
                      value={reportFilter.category}
                      onChange={(e) => setReportFilter({ ...reportFilter, category: e.target.value })}
                      className="bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    >
                      <option value="all">All Categories</option>
                      {Array.from(new Set([...allIncomeCategories, ...categories.expense])).map(cat => (
                        <option key={cat} value={cat}>{cat}</option>
                      ))}
                    </select>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Start Date</label>
                    <input
                      type="date"
                      value={reportFilter.startDate}
                      onChange={(e) => setReportFilter({ ...reportFilter, startDate: e.target.value })}
                      className="bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">End Date</label>
                    <input
                      type="date"
                      value={reportFilter.endDate}
                      onChange={(e) => setReportFilter({ ...reportFilter, endDate: e.target.value })}
                      className="bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    />
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                {[
                  { title: 'Expense Type Report', icon: TrendingDown, desc: 'Breakdown of expenses by category' },
                  { title: 'Net Income Report', icon: BarChart3, desc: 'Profit and loss statement' },
                  { title: 'Transaction Report', icon: History, desc: 'Detailed list of all financial movements' },
                  { title: 'Balance Sheet', icon: Wallet, desc: 'Assets, liabilities, and equity' },
                  { title: 'Inventory Value', icon: LayoutDashboard, desc: 'Current value of stock on hand' },
                  { title: 'Store Balance', icon: Receipt, desc: 'Financial status of different store points' },
                ].map((report) => (
                  <div 
                    key={report.title} 
                    className="bg-zinc-900 border border-zinc-800 p-6 rounded-2xl flex flex-col justify-between hover:border-zinc-700 transition-all group"
                  >
                    <div>
                      <div className="p-3 rounded-xl bg-zinc-950 w-fit mb-4 group-hover:bg-emerald-500/10 transition-colors">
                        <report.icon className="text-zinc-400 group-hover:text-emerald-500" size={24} />
                      </div>
                      <h4 className="font-bold text-zinc-50 mb-1">{report.title}</h4>
                      <p className="text-xs text-zinc-500 mb-4">{report.desc}</p>
                    </div>
                    <div className="flex items-center gap-2 pt-3 border-t border-zinc-800/80">
                      <button
                        type="button"
                        onClick={() => handleDownloadReport(report.title, 'csv')}
                        className="flex-1 flex items-center justify-center gap-1.5 py-2 px-3 bg-zinc-950 border border-zinc-800 text-zinc-300 rounded-xl hover:text-zinc-50 hover:bg-zinc-800 text-xs font-bold transition-colors"
                        title="Export report as CSV spreadsheet"
                      >
                        <Download size={13} />
                        CSV
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDownloadReport(report.title, 'pdf')}
                        className="flex-1 flex items-center justify-center gap-1.5 py-2 px-3 bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 rounded-xl hover:bg-emerald-500/20 text-xs font-bold transition-colors"
                        title="Export report as professional PDF"
                      >
                        <FileText size={13} />
                        PDF
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {activeTab === 'diagnostics' && (
            <div className="space-y-6">
              <div className="bg-zinc-900 border border-zinc-800 p-6 rounded-2xl">
                <div>
                  <h3 className="text-lg font-black text-zinc-50 flex items-center gap-2">
                    <FileText className="text-emerald-500" size={20} />
                    Invoice Calculation Step-by-Step Diagnostic View
                  </h3>
                  <p className="text-xs text-zinc-500 mt-1">
                    Select a reservation to trace its billing build-up, tax classifications, service fee logs, discount adjustments, and detect discrepancies causing payment disparities.
                  </p>
                </div>

                <div className="mt-6 grid grid-cols-1 md:grid-cols-4 gap-4">
                  <div className="md:col-span-2 space-y-2">
                    <label className="text-xs font-black text-zinc-400 uppercase tracking-widest">Select Folio Reservation</label>
                    <select
                      value={selectedDiagResId}
                      onChange={(e) => setSelectedDiagResId(e.target.value)}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-3 text-sm text-zinc-300 focus:outline-none focus:border-emerald-500/50"
                    >
                      <option value="">-- Choose Guest Stay / Corporate Booking --</option>
                      {reservations.map(res => (
                        <option key={res.id} value={res.id}>
                          [{res.roomNumber ? `Room ${res.roomNumber}` : 'No Room'}] {res.guestName} ({res.checkIn} to {res.checkOut} - {res.status})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="md:col-span-2 space-y-2">
                    <span className="text-xs font-black text-zinc-400 uppercase tracking-widest block">Quick Disparity Filters</span>
                    <div className="flex flex-wrap gap-2 pt-1">
                      {reservations.filter(r => Math.abs(getReservationDisplaySummary(r).balance) > 0.01 || (r.status === 'checked_in')).slice(0, 3).map(res => (
                        <button
                          key={res.id}
                          onClick={() => setSelectedDiagResId(res.id || '')}
                          className={cn(
                            "px-3 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all",
                            selectedDiagResId === res.id 
                              ? "bg-amber-500 text-black shadow-lg" 
                              : "bg-zinc-950 text-zinc-400 border border-zinc-800 hover:text-zinc-200"
                          )}
                        >
                          {res.guestName} ({formatCurrency(getReservationDisplaySummary(res).totalCharges, currency, exchangeRate)})
                        </button>
                      ))}
                      {reservations.length === 0 && <span className="text-xs text-zinc-500 italic">No reservation records loaded</span>}
                    </div>
                  </div>
                </div>
              </div>

              {selectedDiagResId ? (
                (() => {
                  const resInstance = reservations.find(r => r.id === selectedDiagResId);
                  if (!resInstance) {
                    return (
                      <div className="p-8 bg-zinc-900 border border-zinc-800 rounded-2xl text-center text-zinc-500 italic">
                        Selected reservation record not found.
                      </div>
                    );
                  }

                  const validDiagEntries = reconcileLedgerEntries(diagLedgerEntries, reservations, resLoaded);
                  const activeHotel = hotelWithCatalog || hotel;
                  const diagDisplay = activeHotel
                    ? computeReservationTaxAwareDisplay(resInstance, activeHotel, validDiagEntries, {
                        taxVisibilityField: 'showOnFolio',
                      })
                    : null;
                  const billingState = calculateBilling(resInstance, activeHotel, validDiagEntries);
                  const expectedNightsCount = billingState.nightsCount;
                  const originalNightsCount = billingState.originalNights;
                  const nightlyRateCalculated = billingState.nightlyRate;
                  const totalNightsExpected = expectedNightsCount;
                  const grossStayAmount = calculateBookedRoomTotal(resInstance, originalNightsCount, activeHotel, validDiagEntries) + (billingState.overstayCharge || 0);
                  
                  // 2. QUERY DETAILED ACCRUED ANCILLARY FEES
                  const serviceDebits = validDiagEntries.filter(e => e.type === 'debit' && e.category !== 'room' && e.category !== 'tax' && e.category !== 'refund');
                  const ancillarySubtotal = serviceDebits.reduce((acc, e) => acc + (e.amount || 0), 0);

                  // 3. TAX ANALYSIS (read-only from authoritative receipt/folio resolver)
                  const taxDetailsList = diagDisplay
                    ? diagDisplay.taxBreakdown
                    : (resInstance.taxDetails || []).map(t => ({
                        name: t.name,
                        rate: t.percentage,
                        amount: t.amount,
                        isInclusive: Boolean(t.isInclusive),
                      }));
                  const totalTaxesApplied = diagDisplay
                    ? diagDisplay.taxTotal
                    : Number((
                        taxDetailsList.reduce((acc, t) => acc + (t.amount || 0), 0) +
                        validDiagEntries.filter(e => e.type === 'debit' && e.category === 'tax').reduce((acc, e) => acc + e.amount, 0) -
                        validDiagEntries.filter(e => e.type === 'credit' && e.category === 'tax').reduce((acc, e) => acc + e.amount, 0)
                      ).toFixed(2));

                  // 4. DISCOUNTS AND ADJUSTED CREDITS
                  const discountCredits = validDiagEntries.filter(e => e.type === 'credit' && e.category === 'discount');
                  const totalAdjustmentsDiscount = diagDisplay ? diagDisplay.totalDiscounts : discountCredits.reduce((acc, e) => acc + e.amount, 0);

                  // 5. SETTLEMENT ANALYSIS
                  const paymentCredits = validDiagEntries.filter(e => e.type === 'credit' && e.category !== 'discount');
                  const totalPaymentsAccrued = diagDisplay ? diagDisplay.netPaid : billingState.totalPayments;

                  // Real Ledger totals
                  const ledgerDebitsSum = validDiagEntries.filter(e => e.type === 'debit').reduce((acc, e) => acc + e.amount, 0);
                  const postedRoomChargesSum = validDiagEntries
                    .filter(e => {
                      const cat = e.category?.toLowerCase();
                      if (cat === 'room') return true;
                      if (cat === 'tax' && e.type === 'debit') {
                        const desc = e.description?.toLowerCase() || '';
                        return desc.includes('inclusive') && (desc.includes('room') || desc.includes('stay'));
                      }
                      return false;
                    })
                    .reduce((acc, e) => acc + (e.amount || 0), 0);

                  const unpostedStayAccrual = diagDisplay ? diagDisplay.summary.unpostedRoomBase : billingState.projectedRoomCharge;
                  
                  const calculatedNetBill = diagDisplay ? diagDisplay.netStayCharges : billingState.totalCharges;
                  const outstandingDisparityBalance = diagDisplay ? diagDisplay.balance : billingState.outstandingBalance;

                  // TRACING COMMENTARIES
                  const diagnosticsComments: string[] = [];
                  if (unpostedStayAccrual > 0) {
                    diagnosticsComments.push(
                      `Stay Nightly Charges Not Posted: Since the room charges of ${formatCurrency(resInstance.totalAmount, currency, exchangeRate)} are not fully checked-out or audited into the ledger entries, the system treats them as projected stay charges. Run audit status in her folio to reconcile.`
                    );
                  }
                  if (ancillarySubtotal > 0) {
                    diagnosticsComments.push(
                      `On-Property Incidentals Posted: Additional purchases (dining, mini-bar, laundry) totaling ${formatCurrency(ancillarySubtotal, currency, exchangeRate)} were posted directly to the guest's folio ledger, increasing user indebtedness.`
                    );
                  }
                  if (totalPaymentsAccrued < calculatedNetBill - 0.05) {
                    diagnosticsComments.push(
                      `Underpayment Detected: The net billing of ${formatCurrency(calculatedNetBill, currency, exchangeRate)} is higher than actual payments received (${formatCurrency(totalPaymentsAccrued, currency, exchangeRate)}). Guest owes an outstanding balance of ${formatCurrency(outstandingDisparityBalance, currency, exchangeRate)}.`
                    );
                  } else if (totalPaymentsAccrued > calculatedNetBill + 0.05) {
                    diagnosticsComments.push(
                      `Overpayment Recorded: Payments submitted of ${formatCurrency(totalPaymentsAccrued, currency, exchangeRate)} skew higher than calculated charges (${formatCurrency(calculatedNetBill, currency, exchangeRate)}). An overpayment credit of ${formatCurrency(totalPaymentsAccrued - calculatedNetBill, currency, exchangeRate)} sits on the folio.`
                    );
                  } else {
                    diagnosticsComments.push(
                      `Perfect Reconciliation achieved: All ledger debit statements and projected payments balance accurately without anomalies.`
                    );
                  }

                  return (
                    <AnimatePresence mode="popLayout">
                      <motion.div 
                        initial={{ opacity: 0, y: 15 }}
                        animate={{ opacity: 1, y: 0 }}
                        className="grid grid-cols-1 lg:grid-cols-3 gap-6 animate-fade-in"
                      >
                        {/* DIAGNOSTIC COMMENTS CARD */}
                        <div className="lg:col-span-3 bg-amber-500/5 border border-amber-500/25 p-5 rounded-2xl space-y-3">
                          <h4 className="text-xs font-black text-amber-500 uppercase tracking-widest flex items-center gap-2">
                            <AlertCircle size={16} />
                            Step-By-Step Reconciliation Diagnostics & Trace Comments
                          </h4>
                          <div className="space-y-2">
                            {diagnosticsComments.map((comment, i) => (
                              <p key={i} className="text-sm text-zinc-300 pl-4 border-l-2 border-amber-500/50 leading-relaxed font-medium">
                                {comment}
                              </p>
                            ))}
                          </div>
                        </div>

                        {/* STEP 1: BASE RATE */}
                        <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6 space-y-4">
                          <div className="flex justify-between items-center pb-3 border-b border-zinc-800/50">
                            <span className="text-xs font-black text-zinc-400 uppercase tracking-wider">Step 1: Base Stay Rate Building</span>
                            <span className="font-mono text-[10px] text-zinc-500">Scheduled: {totalNightsExpected} nights</span>
                          </div>

                          <div className="space-y-3 text-xs">
                            <div className="flex justify-between">
                              <span className="text-zinc-500">Stay Gross Sum</span>
                              <span className="text-zinc-200 font-mono font-medium">{formatCurrency(grossStayAmount, currency, exchangeRate)}</span>
                            </div>
                            <div className="flex justify-between pl-3 border-l border-zinc-805">
                              <span className="text-zinc-550 italic">Rate Per Night</span>
                              <span className="text-zinc-300 font-mono">{formatCurrency(nightlyRateCalculated, currency, exchangeRate)} x {totalNightsExpected}</span>
                            </div>

                            <div className="pt-2 border-t border-zinc-800/50 space-y-2">
                              <span className="text-[10px] text-zinc-500 uppercase font-bold tracking-widest block">Accrual Progress Check</span>
                              <div className="flex justify-between pl-3 border-l border-emerald-500/30">
                                <span className="text-zinc-400">Total room gross posted</span>
                                <span className="text-zinc-50 font-bold font-mono">
                                  {formatCurrency(diagLedgerEntries.filter(e => e.category === 'room' && e.type === 'debit').reduce((acc, e) => acc + e.amount, 0), currency, exchangeRate)}
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* STEP 2: TAXES & REGULATORY FEES */}
                        <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6 space-y-4">
                          <div className="flex justify-between items-center pb-3 border-b border-zinc-800/50">
                            <span className="text-xs font-black text-zinc-400 uppercase tracking-wider">Step 2: Taxes & Regulatory Fees</span>
                            <span className="font-mono text-[10px] bg-zinc-950 px-2 py-0.5 rounded text-zinc-500">{taxDetailsList.length} Rules Applied</span>
                          </div>

                          <div className="space-y-3 text-xs">
                            {taxDetailsList.map((tax, index) => (
                              <div key={index} className="space-y-1">
                                <div className="flex justify-between">
                                  <span className="text-zinc-300">{tax.name} ({tax.rate}%)</span>
                                  <span className="text-zinc-100 font-semibold font-mono">{formatCurrency(tax.amount, currency, exchangeRate)}</span>
                                </div>
                                <span className="text-[9px] text-zinc-500 block pl-1">
                                  Type: {tax.isInclusive ? 'Inclusive (Already added in base stays)' : 'Exclusive (Added to billable subtotal)'}
                                </span>
                              </div>
                            ))}

                            {validDiagEntries.filter(e => e.category === 'tax').map((e, index) => (
                              <div key={index} className="flex justify-between border-t border-dashed border-zinc-800 pt-1 font-mono text-[11px] text-zinc-400">
                                <span>Posted Tax Entry ({e.description})</span>
                                <span>{formatCurrency(e.amount, currency, exchangeRate)}</span>
                              </div>
                            ))}

                            <div className="pt-2 border-t border-zinc-800/50 flex justify-between font-black text-zinc-50">
                              <span>Total Taxes Accrued</span>
                              <span className="font-mono text-amber-500">{formatCurrency(totalTaxesApplied, currency, exchangeRate)}</span>
                            </div>
                          </div>
                        </div>

                        {/* STEP 3 & 4: INCIDENTALS & ADJUSTMENTS */}
                        <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6 space-y-4">
                          <div className="flex justify-between items-center pb-3 border-b border-zinc-800/50">
                            <span className="text-xs font-black text-zinc-400 uppercase tracking-wider">Step 3: Ancillary Charges & Services</span>
                            <span className="font-mono text-[10px] text-zinc-500">Incidentals</span>
                          </div>

                          <div className="space-y-3 text-xs">
                            {serviceDebits.length === 0 ? (
                              <p className="text-[10px] text-zinc-500 italic">No ancillary room services posted to folio ledger.</p>
                            ) : (
                              <div className="space-y-1.5 max-h-[140px] overflow-y-auto pr-1">
                                {serviceDebits.map(e => (
                                  <div key={e.id} className="flex justify-between font-mono text-zinc-400">
                                    <span className="truncate max-w-[170px]">{e.description}</span>
                                    <span>{formatCurrency(e.amount, currency, exchangeRate)}</span>
                                  </div>
                                ))}
                              </div>
                            )}

                            <div className="pt-2 border-t border-zinc-800/50 flex justify-between font-black text-zinc-400">
                              <span>Ancillary subtotal</span>
                              <span className="font-mono text-zinc-50">{formatCurrency(ancillarySubtotal, currency, exchangeRate)}</span>
                            </div>

                            <div className="pt-2 border-t border-zinc-800 space-y-1">
                              <span className="text-[10px] uppercase font-bold text-zinc-500 block mb-1">Step 4: Discount Deductions</span>
                              {discountCredits.length === 0 ? (
                                <p className="text-[10px] text-zinc-500 italic">No credit adjustments or discount lines detected</p>
                              ) : (
                                discountCredits.map(e => (
                                  <div key={e.id} className="flex justify-between font-mono text-[11px] text-emerald-500 pl-2">
                                    <span>{e.description}</span>
                                    <span>-{formatCurrency(e.amount, currency, exchangeRate)}</span>
                                  </div>
                                ))
                              )}
                            </div>
                          </div>
                        </div>

                        {/* STEP 5: GRAND TOTAL RECONCILIATION */}
                        <div className="lg:col-span-3 bg-zinc-950 border border-zinc-800 rounded-3xl p-6 space-y-6">
                          <h4 className="text-sm font-black text-zinc-200 uppercase tracking-wider">
                            Step 5: Ledger Balance Sheets & Reconciliation
                          </h4>

                          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                            <div className="bg-zinc-900 border border-zinc-805 p-4 rounded-xl">
                              <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider block mb-1">Estimated Stay Quote</span>
                              <span className="text-xl font-bold text-zinc-200 font-mono">
                                {formatCurrency(resInstance.totalAmount, currency, exchangeRate)}
                              </span>
                            </div>

                            <div className="bg-zinc-900 border border-zinc-805 p-4 rounded-xl">
                              <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider block mb-1">Total Actual Bill (Net)</span>
                              <span className="text-xl font-bold text-zinc-50 font-mono">
                                {formatCurrency(calculatedNetBill, currency, exchangeRate)}
                              </span>
                            </div>

                            <div className="bg-zinc-900 border border-zinc-805 p-4 rounded-xl">
                              <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider block mb-1">Actual Payments Added</span>
                              <span className="text-xl font-bold text-emerald-500 font-mono">
                                {formatCurrency(totalPaymentsAccrued, currency, exchangeRate)}
                              </span>
                            </div>

                            <div className={cn(
                              "border p-4 rounded-xl",
                              outstandingDisparityBalance > 0.01 
                                ? "bg-red-500/5 border-red-500/30 text-red-500" 
                                : outstandingDisparityBalance < -0.01 
                                  ? "bg-blue-500/5 border-blue-500/30 text-blue-500" 
                                  : "bg-emerald-500/5 border-emerald-500/30 text-emerald-400"
                            )}>
                              <span className="text-[10px] font-bold uppercase tracking-wider block mb-1">Balance Outstanding</span>
                              <span className="text-xl font-black font-mono">
                                {formatCurrency(Math.abs(outstandingDisparityBalance), currency, exchangeRate)}
                              </span>
                            </div>
                          </div>

                          <div className="pt-2 flex flex-col md:flex-row md:items-center justify-between gap-4 border-t border-zinc-800">
                            <div>
                              <p className="text-xs text-zinc-400">
                                This automated diagnostic is calculated directly against the ledger collection documents for reservation reference:
                              </p>
                              <span className="text-[10px] font-mono text-zinc-500 font-semibold">{resInstance.id}</span>
                            </div>

                            <button
                              type="button"
                              onClick={() => {
                                setSelectedReservation(resInstance);
                                setShowFolio(true);
                              }}
                              className="px-4 py-2 bg-emerald-500 text-black hover:bg-emerald-400 active:scale-95 transition-all rounded-xl font-bold text-xs uppercase"
                            >
                              Open Reconciled Folio Screen
                            </button>
                          </div>
                        </div>
                      </motion.div>
                    </AnimatePresence>
                  );
                })()
              ) : (
                <div className="p-12 bg-zinc-900/50 border border-zinc-800 rounded-3xl text-center space-y-3">
                  <div className="w-12 h-12 bg-zinc-950 rounded-full border border-zinc-800 flex items-center justify-center mx-auto text-zinc-500">
                    <FileText size={20} />
                  </div>
                  <div>
                    <h4 className="text-sm font-bold text-zinc-350">No Reservation Selected for Audit</h4>
                    <p className="text-xs text-zinc-500 mt-1 max-w-md mx-auto">
                      Choose an active guest stay above to perform complete step-by-step audit calculations. The advisor will trace stay parameters, taxes inclusive breakdown, ancillary service additions, and payments immediately.
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {showAddModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-md max-h-[90vh] overflow-hidden flex flex-col shadow-2xl my-auto"
          >
            <div className="p-4 sm:p-6 border-b border-zinc-800 flex items-center justify-between shrink-0 bg-zinc-900">
              <h2 className="text-xl font-bold text-zinc-50">Add Financial Record</h2>
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="p-1.5 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
              >
                <XCircle size={22} />
              </button>
            </div>
            <form onSubmit={handleAddRecord} className="flex flex-col flex-1 min-h-0 overflow-hidden">
              <div className="p-4 sm:p-6 space-y-4 flex-1 overflow-y-auto overscroll-contain">
                <div className="flex p-1 bg-zinc-950 rounded-xl border border-zinc-800">
                  <button
                    type="button"
                    onClick={() => setNewRecord({ ...newRecord, type: 'income', category: categories.income[0] })}
                    className={cn(
                      "flex-1 py-2 rounded-lg text-sm font-bold transition-all",
                      newRecord.type === 'income' ? "bg-emerald-500 text-zinc-50" : "text-zinc-500"
                    )}
                  >
                    Income
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewRecord({ ...newRecord, type: 'expense', category: categories.expense[0] })}
                    className={cn(
                      "flex-1 py-2 rounded-lg text-sm font-bold transition-all",
                      newRecord.type === 'expense' ? "bg-red-500 text-zinc-50" : "text-zinc-500"
                    )}
                  >
                    Expense
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Amount ({currency})</label>
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500">{currency === 'NGN' ? '₦' : '$'}</span>
                      <input
                        required
                        type="number"
                        step="0.01"
                        min="0"
                        value={currency === 'USD' ? (newRecord.amount / exchangeRate) || '' : newRecord.amount || ''}
                        onChange={(e) => {
                          const val = parseFloat(e.target.value);
                          setNewRecord({ ...newRecord, amount: currency === 'USD' ? val * exchangeRate : val });
                        }}
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-xl pl-8 pr-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                        placeholder="0.00"
                      />
                    </div>
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Category</label>
                    <select
                      value={newRecord.category}
                      onChange={(e) => setNewRecord({ ...newRecord, category: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    >
                      {categories[newRecord.type].map(cat => (
                        <option key={cat} value={cat}>{cat}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Payment Method</label>
                  <select
                    value={newRecord.paymentMethod}
                    onChange={(e) => setNewRecord({ ...newRecord, paymentMethod: e.target.value as any })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  >
                    <option value="cash">Cash</option>
                    <option value="card">Card</option>
                    <option value="transfer">Bank Transfer</option>
                  </select>
                </div>

                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Description</label>
                  <input
                    required
                    type="text"
                    value={newRecord.description}
                    onChange={(e) => setNewRecord({ ...newRecord, description: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    placeholder="e.g. Room 102 stay payment"
                  />
                </div>
              </div>
              <div className="p-4 sm:p-6 bg-zinc-950 border-t border-zinc-800 flex gap-3 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="flex-1 px-4 py-2 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!newRecord.amount || !newRecord.description}
                  className="flex-1 px-4 py-2 bg-emerald-500 text-zinc-50 rounded-xl font-bold hover:bg-emerald-600 transition-all active:scale-95 disabled:opacity-50"
                >
                  Save Record
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}
      {showSettleModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-md max-h-[90vh] overflow-hidden flex flex-col shadow-2xl my-auto"
          >
            {(() => {
              const balance = 'contactPerson' in showSettleModal
                ? (showSettleModal.currentBalance || 0)
                : getGuestLiveBalance(showSettleModal as Guest);
              const maxRefundCredit = balance < -0.01 ? Number(Math.abs(balance).toFixed(2)) : 0;
              const totalSplitsAmount = settleData.splits.reduce((acc, s) => acc + s.amount, 0);
              return (
                <>
                  <div className="p-4 sm:p-6 border-b border-zinc-800 flex items-center justify-between shrink-0 bg-zinc-900">
                    <div>
                      <h2 className="text-xl font-bold text-zinc-50">
                        {settleType === 'payment'
                          ? 'Settle Outstanding Debt'
                          : refundMeta.confirmStep
                            ? 'Confirm Refund & Receipt Record'
                            : 'Record Refund / Overpayment'}
                      </h2>
                      <p className="text-sm text-zinc-500 mt-1">
                        {'contactPerson' in showSettleModal ? 'Corporate' : 'Guest'}: {showSettleModal.name}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowSettleModal(null)}
                      className="p-1.5 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
                    >
                      <XCircle size={22} />
                    </button>
                  </div>
                  <form onSubmit={handleSettleBalance} className="flex flex-col flex-1 min-h-0 overflow-hidden">
                    <div className="p-4 sm:p-6 space-y-4 flex-1 overflow-y-auto overscroll-contain">
                      {settleType === 'refund' && refundMeta.confirmStep ? (
                        <div className="space-y-4">
                          <div className="p-4 bg-rose-500/10 border border-rose-500/30 rounded-2xl space-y-2.5 text-xs">
                            <div className="flex items-center justify-between">
                              <span className="text-zinc-400">Refund Amount</span>
                              <span className="text-lg font-black text-rose-400 font-mono">
                                {formatCurrency(totalSplitsAmount, currency, exchangeRate)}
                              </span>
                            </div>
                            <div className="flex items-center justify-between">
                              <span className="text-zinc-400">Method(s)</span>
                              <span className="font-bold text-zinc-100 uppercase">
                                {settleData.splits.filter(s => s.amount > 0).map(s => s.method).join(', ')}
                              </span>
                            </div>
                            <div className="flex items-center justify-between">
                              <span className="text-zinc-400">Refund Date & Time</span>
                              <span className="font-mono text-zinc-200">{safeFormatDate(refundMeta.refundDateTime, 'MMM d, yyyy HH:mm')}</span>
                            </div>
                            {refundMeta.referenceCode.trim() && (
                              <div className="flex items-center justify-between">
                                <span className="text-zinc-400">Reference / Transaction ID</span>
                                <span className="font-mono text-zinc-200">{refundMeta.referenceCode.trim()}</span>
                              </div>
                            )}
                            <div className="pt-2 border-t border-rose-500/20">
                              <span className="text-zinc-400 block mb-0.5">Reason for Refund</span>
                              <span className="text-zinc-100 font-medium">{settleData.notes.trim()}</span>
                            </div>
                          </div>

                          <div className="p-4 bg-zinc-950 border border-zinc-800 rounded-2xl space-y-2 text-xs">
                            <div className="flex items-center justify-between">
                              <span className="text-zinc-500">Available Credit Before Refund</span>
                              <span className="font-mono font-bold text-emerald-400">{formatCurrency(maxRefundCredit, currency, exchangeRate)}</span>
                            </div>
                            <div className="flex items-center justify-between">
                              <span className="text-zinc-500">Remaining Credit After Refund</span>
                              <span className="font-mono font-bold text-zinc-100">
                                {formatCurrency(Math.max(0, maxRefundCredit - totalSplitsAmount), currency, exchangeRate)}
                              </span>
                            </div>
                          </div>

                          <p className="text-[11px] text-zinc-400 leading-relaxed">
                            Original payment entries remain untouched. Confirming records a separate <strong className="text-rose-300">Refunded</strong> entry on the guest folio, official receipt, finance records, and audit log.
                          </p>
                        </div>
                      ) : (
                        <>
                      {/* Balance Banner */}
                      <div className={cn(
                        "p-4 rounded-2xl border flex items-center gap-4",
                        balance > 0 ? "bg-red-500/5 border-red-500/20" : "bg-emerald-500/5 border-emerald-500/20"
                      )}>
                        <div className={cn(
                          "w-10 h-10 rounded-full flex items-center justify-center",
                          balance > 0 ? "bg-red-500/20 text-red-500" : "bg-emerald-500/20 text-emerald-500"
                        )}>
                          <AlertCircle size={20} />
                        </div>
                        <div>
                          <p className="text-xs font-bold text-zinc-500 uppercase">
                            {balance < -0.01 ? 'Available Refundable Credit' : 'Current Balance'}
                          </p>
                          <p className={cn(
                            "text-lg font-bold",
                            balance > 0 ? "text-red-500" : "text-emerald-500"
                          )}>
                            {formatCurrency(Math.abs(balance), currency, exchangeRate)}
                          </p>
                        </div>
                      </div>

                      {/* Dynamic Action Selector Segment */}
                      <div className="space-y-1.5">
                        <label className="text-[10px] font-bold text-zinc-505 uppercase tracking-widest">Transaction Action</label>
                        <div className="grid grid-cols-2 gap-2 bg-zinc-950 p-1 rounded-2xl border border-zinc-800">
                          <button
                            type="button"
                            onClick={() => {
                              setSettleType('payment');
                              setRefundMeta(prev => ({ ...prev, confirmStep: false }));
                            }}
                            className={cn(
                              "py-2 px-3 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5",
                              settleType === 'payment'
                                ? "bg-emerald-500/10 border border-emerald-500/25 text-emerald-400 font-extrabold"
                                : "text-zinc-500 hover:text-zinc-300 border border-transparent"
                            )}
                          >
                            <span className={cn("w-1.5 h-1.5 rounded-full", settleType === 'payment' ? "bg-emerald-400" : "bg-zinc-700")} />
                            Post Payment
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setSettleType('refund');
                              setRefundMeta(prev => ({ ...prev, confirmStep: false }));
                            }}
                            className={cn(
                              "py-2 px-3 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5",
                              settleType === 'refund'
                                ? "bg-red-500/10 border border-red-500/25 text-red-400 font-extrabold"
                                : "text-zinc-500 hover:text-zinc-300 border border-transparent"
                            )}
                          >
                            <span className={cn("w-1.5 h-1.5 rounded-full", settleType === 'refund' ? "bg-red-400" : "bg-zinc-700")} />
                            Post Refund
                          </button>
                        </div>
                      </div>

                      <div className="space-y-4">
                        <div className="flex items-center justify-between">
                          <label className="text-xs font-bold text-zinc-500 uppercase tracking-widest">
                            {settleType === 'payment' ? 'Payment Splits' : 'Refund Splits'}
                          </label>
                          <button
                            type="button"
                            onClick={() => setSettleData({
                              ...settleData,
                              splits: [...settleData.splits, { amount: 0, method: 'cash' }]
                            })}
                            className={cn(
                              "flex items-center gap-1 text-[10px] font-bold uppercase transition-colors",
                              settleType === 'payment' ? "text-emerald-500 hover:text-emerald-400" : "text-red-500 hover:text-red-400"
                            )}
                          >
                            <PlusCircle size={12} /> Add Split
                          </button>
                        </div>

                        <div className="space-y-3 max-h-[220px] overflow-y-auto pr-2 custom-scrollbar">
                          {settleData.splits.map((split, index) => (
                            <div key={index} className="p-4 bg-zinc-950/50 border border-zinc-800 rounded-2xl space-y-3 relative group">
                              {settleData.splits.length > 1 && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const newSplits = [...settleData.splits];
                                    newSplits.splice(index, 1);
                                    setSettleData({ ...settleData, splits: newSplits });
                                  }}
                                  className="absolute top-2 right-2 p-1.5 text-zinc-650 hover:text-red-500 transition-colors opacity-0 group-hover:opacity-100"
                                >
                                  <Trash2 size={14} />
                                </button>
                              )}
                              <div className="grid grid-cols-2 gap-3">
                                <div className="space-y-1">
                                  <label className="text-[10px] font-bold text-zinc-500 uppercase">Amount ({currency})</label>
                                  <input
                                    required
                                    type="number"
                                    value={currency === 'USD' ? (split.amount / exchangeRate) || '' : split.amount || ''}
                                    onChange={(e) => {
                                      const val = parseFloat(e.target.value);
                                      const newSplits = [...settleData.splits];
                                      newSplits[index].amount = Number.isFinite(val) ? (currency === 'USD' ? val * exchangeRate : val) : 0;
                                      setSettleData({ ...settleData, splits: newSplits });
                                    }}
                                    className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-1.5 text-sm text-zinc-50 focus:outline-none focus:border-zinc-700"
                                    step="0.01"
                                  />
                                </div>
                                <div className="space-y-1">
                                  <label className="text-[10px] font-bold text-zinc-500 uppercase">Method</label>
                                  <select
                                    value={split.method}
                                    onChange={(e) => {
                                      const newSplits = [...settleData.splits];
                                      newSplits[index].method = e.target.value as any;
                                      setSettleData({ ...settleData, splits: newSplits });
                                    }}
                                    className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-1.5 text-sm text-zinc-50 focus:outline-none"
                                  >
                                    <option value="cash">Cash</option>
                                    <option value="card">Card</option>
                                    <option value="transfer">Bank Transfer</option>
                                  </select>
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>

                        <div className="p-3 bg-zinc-900/50 rounded-xl border border-dashed border-zinc-800 flex justify-between items-center text-xs">
                          <span className="text-zinc-500 font-bold uppercase">
                            {settleType === 'payment' ? 'Total Settlement' : 'Total Refund'}
                          </span>
                          <span className="text-zinc-50 font-black">
                            {formatCurrency(totalSplitsAmount, currency, exchangeRate)}
                          </span>
                        </div>
                        {settleType === 'refund' && totalSplitsAmount > maxRefundCredit + 0.01 && (
                          <p className="text-[11px] text-rose-400 font-medium">
                            Refund amount exceeds available refundable credit ({formatCurrency(maxRefundCredit, currency, exchangeRate)}).
                          </p>
                        )}
                      </div>

                      {settleType === 'refund' && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div className="space-y-1.5">
                            <label className="text-[10px] font-bold text-zinc-400 uppercase">Refund Date & Time *</label>
                            <input
                              required
                              type="datetime-local"
                              value={refundMeta.refundDateTime}
                              onChange={(e) => setRefundMeta(prev => ({ ...prev, refundDateTime: e.target.value }))}
                              className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-2 text-xs text-zinc-50 focus:outline-none"
                            />
                          </div>
                          <div className="space-y-1.5">
                            <label className="text-[10px] font-bold text-zinc-400 uppercase">Reference / Transaction ID</label>
                            <input
                              type="text"
                              value={refundMeta.referenceCode}
                              onChange={(e) => setRefundMeta(prev => ({ ...prev, referenceCode: e.target.value }))}
                              placeholder="e.g. TXN-12345"
                              className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-2 text-xs text-zinc-50 focus:outline-none"
                            />
                          </div>
                        </div>
                      )}

                      <div className="space-y-2">
                        <label className="text-xs font-bold text-zinc-500 uppercase">
                          {settleType === 'refund' ? 'Reason for Refund *' : 'Notes'}
                        </label>
                        <textarea
                          required={settleType === 'refund'}
                          value={settleData.notes}
                          onChange={(e) => setSettleData({ ...settleData, notes: e.target.value })}
                          className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none min-h-[80px]"
                          placeholder={settleType === 'payment' ? "e.g. Guest paid cash at front desk" : "e.g. Refund of deposit / overpayment"}
                        />
                      </div>
                        </>
                      )}
                    </div>
                    <div className="p-4 sm:p-6 bg-zinc-950 border-t border-zinc-800 flex gap-3 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          if (settleType === 'refund' && refundMeta.confirmStep) {
                            setRefundMeta(prev => ({ ...prev, confirmStep: false }));
                          } else {
                            setShowSettleModal(null);
                          }
                        }}
                        className="flex-1 px-4 py-2 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-colors"
                      >
                        {settleType === 'refund' && refundMeta.confirmStep ? 'Back & Edit' : 'Cancel'}
                      </button>
                      <button
                        type="submit"
                        disabled={
                          totalSplitsAmount <= 0 ||
                          isSaving ||
                          (settleType === 'refund' && (totalSplitsAmount > maxRefundCredit + 0.01 || !settleData.notes.trim()))
                        }
                        className={cn(
                          "flex-1 px-4 py-2 text-zinc-50 rounded-xl font-bold transition-all active:scale-95 disabled:opacity-50",
                          settleType === 'payment' ? "bg-emerald-500 hover:bg-emerald-600" : "bg-rose-500 hover:bg-rose-600"
                        )}
                      >
                        {isSaving
                          ? 'Processing...'
                          : settleType === 'payment'
                            ? 'Post Payment'
                            : refundMeta.confirmStep
                              ? 'Confirm & Save Refund'
                              : 'Review & Confirm Refund'}
                      </button>
                    </div>
                  </form>
                </>
              );
            })()}
          </motion.div>
        </div>
      )}

      {showPaySupplierModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-md max-h-[90vh] overflow-hidden flex flex-col shadow-2xl my-auto"
          >
            <div className="p-4 sm:p-6 border-b border-zinc-800 flex items-center justify-between shrink-0 bg-zinc-900">
              <div>
                <h2 className="text-xl font-bold text-zinc-50">Pay Supplier</h2>
                <p className="text-sm text-zinc-500 mt-1">Supplier: {showPaySupplierModal.name}</p>
              </div>
              <button
                type="button"
                onClick={() => setShowPaySupplierModal(null)}
                className="p-1.5 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
              >
                <XCircle size={22} />
              </button>
            </div>
            <form onSubmit={handlePaySupplier} className="flex flex-col flex-1 min-h-0 overflow-hidden">
              <div className="p-4 sm:p-6 space-y-4 flex-1 overflow-y-auto overscroll-contain">
                <div className="p-4 rounded-2xl bg-red-500/5 border border-red-500/20 flex items-center gap-4">
                  <div className="w-10 h-10 rounded-full bg-red-500/20 text-red-500 flex items-center justify-center">
                    <AlertCircle size={20} />
                  </div>
                  <div>
                    <p className="text-xs font-bold text-zinc-500 uppercase">Outstanding Balance</p>
                    <p className="text-lg font-bold text-red-500">
                      {formatCurrency(showPaySupplierModal.balance, currency, exchangeRate)}
                    </p>
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Payment Amount ({currency})</label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500">{currency === 'NGN' ? '₦' : '$'}</span>
                    <input
                      required
                      type="number"
                      step="0.01"
                      min="0"
                      value={currency === 'USD' ? (payData.amount / exchangeRate) || '' : payData.amount || ''}
                      onChange={(e) => {
                        const val = parseFloat(e.target.value);
                        setPayData({ ...payData, amount: currency === 'USD' ? val * exchangeRate : val });
                      }}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl pl-8 pr-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      placeholder="0.00"
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Payment Method</label>
                  <select
                    value={payData.method}
                    onChange={(e) => setPayData({ ...payData, method: e.target.value as any })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  >
                    <option value="cash">Cash</option>
                    <option value="card">Card</option>
                    <option value="transfer">Bank Transfer</option>
                  </select>
                </div>

                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Notes</label>
                  <textarea
                    value={payData.notes}
                    onChange={(e) => setPayData({ ...payData, notes: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50 min-h-[80px]"
                    placeholder="e.g. Payment for invoice #123"
                  />
                </div>
              </div>
              <div className="p-4 sm:p-6 bg-zinc-950 border-t border-zinc-800 flex gap-3 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowPaySupplierModal(null)}
                  className="flex-1 px-4 py-2 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!payData.amount || isSaving}
                  className="flex-1 px-4 py-2 bg-emerald-500 text-zinc-50 rounded-xl font-bold hover:bg-emerald-600 transition-all active:scale-95 disabled:opacity-50"
                >
                  {isSaving ? 'Processing...' : 'Post Payment'}
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}

      {showAddSupplierModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-md max-h-[90vh] overflow-hidden flex flex-col shadow-2xl my-auto"
          >
            <div className="p-4 sm:p-6 border-b border-zinc-800 flex items-center justify-between shrink-0 bg-zinc-900">
              <h2 className="text-xl font-bold text-zinc-50">Add New Supplier</h2>
              <button
                type="button"
                onClick={() => setShowAddSupplierModal(false)}
                className="p-1.5 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
              >
                <XCircle size={22} />
              </button>
            </div>
            <form onSubmit={handleAddSupplier} className="flex flex-col flex-1 min-h-0 overflow-hidden">
              <div className="p-4 sm:p-6 space-y-4 flex-1 overflow-y-auto overscroll-contain">
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Supplier Name</label>
                  <input
                    required
                    type="text"
                    value={newSupplier.name}
                    onChange={(e) => setNewSupplier({ ...newSupplier, name: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    placeholder="e.g. Fresh Foods Ltd"
                  />
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Category</label>
                    <input
                      required
                      type="text"
                      value={newSupplier.category}
                      onChange={(e) => setNewSupplier({ ...newSupplier, category: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      placeholder="e.g. Food"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Phone</label>
                    <input
                      type="text"
                      value={newSupplier.phone}
                      onChange={(e) => setNewSupplier({ ...newSupplier, phone: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Email</label>
                  <input
                    type="email"
                    value={newSupplier.email}
                    onChange={(e) => setNewSupplier({ ...newSupplier, email: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  />
                </div>
              </div>
              <div className="p-4 sm:p-6 bg-zinc-950 border-t border-zinc-800 flex gap-3 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowAddSupplierModal(false)}
                  className="flex-1 px-4 py-2 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="flex-1 px-4 py-2 bg-emerald-500 text-zinc-50 rounded-xl font-bold hover:bg-emerald-600 transition-all active:scale-95 disabled:opacity-50"
                >
                  {isSaving ? 'Saving...' : 'Add Supplier'}
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}

      {showAddAccountModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-md max-h-[90vh] overflow-hidden flex flex-col shadow-2xl my-auto"
          >
            <div className="p-4 sm:p-6 border-b border-zinc-800 flex items-center justify-between shrink-0 bg-zinc-900">
              <h2 className="text-xl font-bold text-zinc-50">Create New Account</h2>
              <button
                type="button"
                onClick={() => setShowAddAccountModal(false)}
                className="p-1.5 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
              >
                <XCircle size={22} />
              </button>
            </div>
            <form onSubmit={handleCreateAccount} className="flex flex-col flex-1 min-h-0 overflow-hidden">
              <div className="p-4 sm:p-6 space-y-4 flex-1 overflow-y-auto overscroll-contain">
                <div className="grid grid-cols-3 gap-4">
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Code</label>
                    <input
                      required
                      type="text"
                      value={newAccount.code}
                      onChange={(e) => setNewAccount({ ...newAccount, code: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50 font-mono"
                      placeholder="1001"
                    />
                  </div>
                  <div className="col-span-2 space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Account Name</label>
                    <input
                      required
                      type="text"
                      value={newAccount.name}
                      onChange={(e) => setNewAccount({ ...newAccount, name: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      placeholder="e.g. Cash at Hand"
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Account Type</label>
                  <select
                    value={newAccount.type}
                    onChange={(e) => setNewAccount({ ...newAccount, type: e.target.value as any })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  >
                    <option value="asset">Asset</option>
                    <option value="liability">Liability</option>
                    <option value="equity">Equity</option>
                    <option value="revenue">Revenue</option>
                    <option value="expense">Expense</option>
                  </select>
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Initial Balance</label>
                  <input
                    type="number"
                    step="0.01"
                    value={newAccount.balance}
                    onChange={(e) => setNewAccount({ ...newAccount, balance: parseFloat(e.target.value) })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  />
                </div>
              </div>
              <div className="p-4 sm:p-6 bg-zinc-950 border-t border-zinc-800 flex gap-3 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowAddAccountModal(false)}
                  className="flex-1 px-4 py-2 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="flex-1 px-4 py-2 bg-emerald-500 text-zinc-50 rounded-xl font-bold hover:bg-emerald-600 transition-all active:scale-95 disabled:opacity-50"
                >
                  {isSaving ? 'Creating...' : 'Create Account'}
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}

      {showAddPOModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-2xl max-h-[90vh] overflow-hidden flex flex-col shadow-2xl my-auto"
          >
            <div className="p-4 sm:p-6 border-b border-zinc-800 flex items-center justify-between shrink-0 bg-zinc-900">
              <h2 className="text-xl font-bold text-zinc-50">Create Purchase Order</h2>
              <button
                type="button"
                onClick={() => setShowAddPOModal(false)}
                className="p-1.5 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
              >
                <XCircle size={22} />
              </button>
            </div>
            <form onSubmit={handleCreatePO} className="flex flex-col flex-1 min-h-0 overflow-hidden">
              <div className="p-4 sm:p-6 space-y-6 flex-1 overflow-y-auto overscroll-contain">
                <div className="grid grid-cols-2 gap-6">
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Supplier</label>
                    <select
                      required
                      value={newPO.supplierId}
                      onChange={(e) => setNewPO({ ...newPO, supplierId: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    >
                      <option value="">Select Supplier</option>
                      {suppliers.map(s => (
                        <option key={s.id} value={s.id}>{s.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Due Date</label>
                    <div className="relative">
                      <input
                        required
                        type="date"
                        value={newPO.dueDate}
                        onChange={(e) => setNewPO({ ...newPO, dueDate: e.target.value })}
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50 appearance-none"
                       
                      />
                      <Calendar className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500 pointer-events-none" size={18} />
                    </div>
                  </div>
                </div>

                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Items</label>
                    <button
                      type="button"
                      onClick={() => {
                        setNewPO({
                          ...newPO,
                          items: [...newPO.items, { itemId: '', quantity: 1, unitPrice: 0, receivedQuantity: 0, total: 0 }]
                        });
                      }}
                      className="text-xs font-bold text-emerald-500 flex items-center gap-1"
                    >
                      <Plus size={14} /> Add Item
                    </button>
                  </div>
                  
                  <div className="space-y-3">
                    {newPO.items.map((item, index) => (
                      <div key={index} className="grid grid-cols-12 gap-3 items-end bg-zinc-950/50 p-3 rounded-xl border border-zinc-800">
                        <div className="col-span-5 space-y-1">
                          <label className="text-[10px] font-bold text-zinc-600 uppercase">Inventory Item</label>
                          <select
                            required
                            value={item.itemId}
                            onChange={(e) => {
                              const items = [...newPO.items];
                              items[index].itemId = e.target.value;
                              setNewPO({ ...newPO, items });
                            }}
                            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-1.5 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                          >
                            <option value="">Select Item</option>
                            {inventoryItems.map(i => (
                              <option key={i.id} value={i.id}>{i.name} ({i.unit})</option>
                            ))}
                          </select>
                        </div>
                        <div className="col-span-2 space-y-1">
                          <label className="text-[10px] font-bold text-zinc-600 uppercase">Qty</label>
                          <input
                            required
                            type="number"
                            min="1"
                            value={item.quantity}
                            onChange={(e) => {
                              const items = [...newPO.items];
                              items[index].quantity = parseFloat(e.target.value);
                              items[index].total = items[index].quantity * items[index].unitPrice;
                              const totalAmount = items.reduce((acc, curr) => acc + curr.total, 0);
                              setNewPO({ ...newPO, items, totalAmount });
                            }}
                            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-1.5 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                          />
                        </div>
                        <div className="col-span-2 space-y-1">
                          <label className="text-[10px] font-bold text-zinc-600 uppercase">Price</label>
                          <input
                            required
                            type="number"
                            min="0"
                            step="0.01"
                            value={item.unitPrice}
                            onChange={(e) => {
                              const items = [...newPO.items];
                              items[index].unitPrice = parseFloat(e.target.value);
                              items[index].total = items[index].quantity * items[index].unitPrice;
                              const totalAmount = items.reduce((acc, curr) => acc + curr.total, 0);
                              setNewPO({ ...newPO, items, totalAmount });
                            }}
                            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-1.5 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                          />
                        </div>
                        <div className="col-span-2 text-right pb-2">
                          <div className="text-[10px] font-bold text-zinc-600 uppercase mb-1">Total</div>
                          <div className="text-sm font-bold text-zinc-50">{formatCurrency(item.total, currency, exchangeRate)}</div>
                        </div>
                        <div className="col-span-1 pb-1">
                          <button
                            type="button"
                            onClick={() => {
                              const items = newPO.items.filter((_, i) => i !== index);
                              const totalAmount = items.reduce((acc, curr) => acc + curr.total, 0);
                              setNewPO({ ...newPO, items, totalAmount });
                            }}
                            className="p-2 text-zinc-500 hover:text-red-500 transition-colors"
                          >
                            <TrendingDown size={16} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
              <div className="p-4 sm:p-6 bg-zinc-950 border-t border-zinc-800 flex items-center justify-between shrink-0">
                <div>
                  <p className="text-xs text-zinc-500 uppercase font-bold">Total Amount</p>
                  <p className="text-2xl font-bold text-emerald-500">{formatCurrency(newPO.totalAmount, currency, exchangeRate)}</p>
                </div>
                <div className="flex gap-3">
                  <button
                    type="button"
                    onClick={() => setShowAddPOModal(false)}
                    className="px-6 py-2 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSaving || !newPO.supplierId || newPO.items.length === 0}
                    className="px-6 py-2 bg-emerald-500 text-zinc-50 rounded-xl font-bold hover:bg-emerald-600 transition-all active:scale-95 disabled:opacity-50"
                  >
                    {isSaving ? 'Creating...' : 'Create PO'}
                  </button>
                </div>
              </div>
            </form>
          </motion.div>
        </div>
      )}
      {showFolio && selectedReservation && (
        <SafeModalBoundary onClose={() => {
          setShowFolio(false);
          setSelectedReservation(null);
        }}>
          <GuestFolio 
            reservation={selectedReservation} 
            onClose={() => {
              setShowFolio(false);
              setSelectedReservation(null);
            }} 
          />
        </SafeModalBoundary>
      )}
    </div>
  );
}
