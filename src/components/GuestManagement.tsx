import React, { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { collection, getDocs, query, orderBy, addDoc, updateDoc, doc, deleteDoc, where, onSnapshot } from 'firebase/firestore';
import { db, handleFirestoreError } from '../firebase';
import { database } from '../utils/database';
import { useAuth } from '../contexts/AuthContext';
import { Guest, OperationType, Reservation, CorporateAccount, CorporateRate, LedgerEntry, GuestFeedbackNote, LoyaltyAccount, LoyaltyTransaction, Room, RoomType } from '../types';
import { calculateBilling, getReservationLiveBalance } from '../utils/billingEngine';
import { calculateStayDuration, formatStayDuration, StayDurationDisplay, safeFormatDate, parseTimestampToDate } from '../utils/dateUtils';
import { calculateGuestAccount, calculateReservationAccount } from '../utils/financialUtils';
import { calculateGuestFinancialPosition } from '../services/financialService';
import { computeReservationTaxAwareDisplay } from '../utils/receiptStayReconciliation';
import { matchesReservationIdentifier } from '../utils/reservationIdentifiers';
import { notifyPlatformEvent } from '../services/transactionalEmailClient';
import { 
  Users, 
  Plus, 
  Search, 
  Filter, 
  Mail, 
  Phone, 
  MapPin, 
  CreditCard, 
  History, 
  Star, 
  MoreVertical, 
  Edit2, 
  Trash2,
  ChevronRight,
  UserCheck,
  Calendar,
  Download,
  Clock,
  DollarSign,
  XCircle,
  Receipt,
  Building2,
  TrendingUp,
  ArrowDownRight,
  AlertTriangle,
  CheckCircle2,
  MessageSquare,
  Send,
  ThumbsUp,
  Sparkles,
  Wallet,
  Award
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { cn, formatCurrency } from '../utils';
import { canManageGuest } from '../utils/policyUtils';
import { showPolicyBlockedToast } from '../utils/policyToast';
import { hasPermission } from '../utils/permissions';
import Fuse from 'fuse.js';
import { format, startOfMonth, isWithinInterval, startOfDay, endOfDay, differenceInDays, parseISO, isValid } from 'date-fns';
import * as XLSX from 'xlsx';

const safeDateFormat = (val: any, formatStr: string, fallback: string = 'N/A'): string => {
  return safeFormatDate(val, formatStr, fallback);
};
import { ReceiptGenerator } from './ReceiptGenerator';
import { GuestFolio } from './GuestFolio';
import { SafeModalBoundary } from './SafeModalBoundary';
import { toast } from 'sonner';
import { ConfirmModal } from './ConfirmModal';
import { DigitalKeyModal } from './DigitalKeyModal';
import { GuestDepositModal } from './GuestDepositModal';
import { QrCode, Key as LucideKey } from 'lucide-react';
import { transferToCityLedger } from '../services/ledgerService';
import { Pagination } from './Pagination';
import { DateFilterControl, DateFilterValue, getDefaultDateFilter, matchesDateFilter } from './DateFilterControl';
import { useBookingSources } from '../hooks/useSettings';
import { canManageLoyalty, canViewLoyalty, getLoyaltyPolicy } from '../services/loyaltyService';
import { findReturningGuestMatch, buildMissingGuestFieldUpdates } from '../utils/guestMatchingUtils';
import { ManageLoyaltyPointsModal } from './ManageLoyaltyPointsModal';
import { GuestLoyaltyPanel } from './GuestLoyaltyPanel';
import { LoyaltyHistoryView } from './LoyaltyHistoryView';

export function GuestManagement() {
  const { hotel, profile, currency, exchangeRate, customRoles } = useAuth();
  const queryClient = useQueryClient();
  const { activeBookingSources } = useBookingSources();

  // Real-time synchronization for guests
  const [guests, setGuests] = useState<Guest[]>([]);
  const [isGuestsLoading, setIsGuestsLoading] = useState(true);
  const [allReservations, setAllReservations] = useState<Reservation[]>([]);
  const [allLedgerEntries, setAllLedgerEntries] = useState<LedgerEntry[]>([]);
  const [allOutstandingDebts, setAllOutstandingDebts] = useState<any[]>([]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    const q = query(collection(db, 'hotels', hotel.id, 'guests'), orderBy('name', 'asc'));
    const unsub = onSnapshot(q, (snap) => {
      setGuests(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Guest)));
      setIsGuestsLoading(false);
    }, (err) => {
      console.warn("Guest real-time listener notice:", err);
      setIsGuestsLoading(false);
    });
    return () => unsub();
  }, [hotel?.id, profile?.uid]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    const q = query(collection(db, 'hotels', hotel.id, 'reservations'));
    const unsub = onSnapshot(q, (snap) => {
      setAllReservations(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation)));
    }, (err) => {
      console.warn("Reservations listener notice in GuestManagement:", err);
    });
    return () => unsub();
  }, [hotel?.id, profile?.uid]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    const q = query(collection(db, 'hotels', hotel.id, 'ledger'));
    const unsub = onSnapshot(q, (snap) => {
      setAllLedgerEntries(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as LedgerEntry)));
    }, (err) => {
      console.warn("Ledger listener notice in GuestManagement:", err);
    });
    return () => unsub();
  }, [hotel?.id, profile?.uid]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    const q = query(collection(db, 'hotels', hotel.id, 'outstanding_debt_ledger'));
    const unsub = onSnapshot(q, (snap) => {
      setAllOutstandingDebts(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
    }, (err) => {
      console.warn("Debt listener notice in GuestManagement:", err);
    });
    return () => unsub();
  }, [hotel?.id, profile?.uid]);

  // Additive Loyalty & Rewards real-time state (tenant-scoped, permission-gated)
  const [loyaltyAccounts, setLoyaltyAccounts] = useState<LoyaltyAccount[]>([]);
  const [loyaltyTransactions, setLoyaltyTransactions] = useState<LoyaltyTransaction[]>([]);
  const [manageLoyaltyModal, setManageLoyaltyModal] = useState<{
    isOpen: boolean;
    guest: Guest | null;
    action: 'manual_award' | 'manual_deduct' | 'reversal';
  }>({ isOpen: false, guest: null, action: 'manual_award' });

  const userCanViewLoyalty = useMemo(
    () => canViewLoyalty(profile, customRoles),
    [profile, customRoles]
  );
  const userCanManageLoyalty = useMemo(
    () => canManageLoyalty(profile, customRoles),
    [profile, customRoles]
  );
  const loyaltyPolicy = useMemo(() => getLoyaltyPolicy(hotel), [hotel]);

  const loyaltyAccountsMap = useMemo(() => {
    const map: Record<string, LoyaltyAccount> = {};
    loyaltyAccounts.forEach((acc) => {
      map[acc.guestId || acc.id] = acc;
    });
    return map;
  }, [loyaltyAccounts]);

  useEffect(() => {
    if (!hotel?.id || !profile || !userCanViewLoyalty) {
      setLoyaltyAccounts([]);
      return;
    }
    const q = query(collection(db, 'hotels', hotel.id, 'loyaltyAccounts'));
    const unsub = onSnapshot(
      q,
      (snap) => {
        setLoyaltyAccounts(snap.docs.map((d) => ({ id: d.id, ...d.data() } as LoyaltyAccount)));
      },
      (err) => {
        console.warn('Loyalty accounts listener notice:', err);
      }
    );
    return () => unsub();
  }, [hotel?.id, profile?.uid, userCanViewLoyalty]);

  useEffect(() => {
    if (!hotel?.id || !profile || !userCanViewLoyalty) {
      setLoyaltyTransactions([]);
      return;
    }
    const q = query(collection(db, 'hotels', hotel.id, 'loyaltyTransactions'));
    const unsub = onSnapshot(
      q,
      (snap) => {
        setLoyaltyTransactions(
          snap.docs
            .map((d) => ({ id: d.id, ...d.data() } as LoyaltyTransaction))
            .sort(
              (a, b) =>
                new Date(b.timestamp || b.createdAt).getTime() -
                new Date(a.timestamp || a.createdAt).getTime()
            )
        );
      },
      (err) => {
        console.warn('Loyalty transactions listener notice:', err);
      }
    );
    return () => unsub();
  }, [hotel?.id, profile?.uid, userCanViewLoyalty]);

  const [showAddModal, setShowAddModal] = useState(false);
  const [editingGuest, setEditingGuest] = useState<Guest | null>(null);
  const [viewingHistory, setViewingHistory] = useState<Guest | null>(null);
  const [guestHistory, setGuestHistory] = useState<Reservation[]>([]);
  const [guestLedger, setGuestLedger] = useState<LedgerEntry[]>([]);
  const [historyTab, setHistoryTab] = useState<'reservations' | 'ledger' | 'loyalty'>('reservations');
  const [showReceipt, setShowReceipt] = useState<{ res: Reservation; type: 'restaurant' | 'comprehensive' } | null>(null);
  const [showFolio, setShowFolio] = useState<Reservation | null>(null);
  const [showDigitalKey, setShowDigitalKey] = useState<Reservation | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [guestTypeFilter, setGuestTypeFilter] = useState<'all' | 'individual' | 'corporate'>('all');
  const [balanceFilter, setBalanceFilter] = useState<'all' | 'yes' | 'no'>('all');
  const [vipFilter, setVipFilter] = useState<'all' | 'vip' | 'regular'>('all');
  const [sortBy, setSortBy] = useState<'name' | 'ledgerBalance' | 'totalSpent' | 'totalStays'>('name');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');
  const [isLoading, setIsLoading] = useState(true);
  const [guestDateFilter, setGuestDateFilter] = useState<DateFilterValue>(() => ({ ...getDefaultDateFilter(), mode: 'all' }));
  const [guestPage, setGuestPage] = useState(1);
  const [guestPageSize, setGuestPageSize] = useState(24);

  // History modal filters & pagination
  const [resSearchQuery, setResSearchQuery] = useState('');
  const [resDateFilter, setResDateFilter] = useState<DateFilterValue>(() => ({ ...getDefaultDateFilter(), mode: 'all' }));
  const [resPage, setResPage] = useState(1);
  const [resPageSize, setResPageSize] = useState(5);

  const [histLedgerSearchQuery, setHistLedgerSearchQuery] = useState('');
  const [histLedgerTypeFilter, setHistLedgerTypeFilter] = useState<'all' | 'credit' | 'debit'>('all');
  const [histLedgerDateFilter, setHistLedgerDateFilter] = useState<DateFilterValue>(() => ({ ...getDefaultDateFilter(), mode: 'all' }));
  const [histLedgerPage, setHistLedgerPage] = useState(1);
  const [histLedgerPageSize, setHistLedgerPageSize] = useState(6);

  const [isSavingGuest, setIsSavingGuest] = useState(false);
  const [reportFilter, setReportFilter] = useState({
    startDate: format(startOfMonth(new Date()), 'yyyy-MM-dd'),
    endDate: format(new Date(), 'yyyy-MM-dd'),
    type: 'all' as 'all' | 'individual' | 'corporate'
  });
  const [corporateAccounts, setCorporateAccounts] = useState<CorporateAccount[]>([]);
  const [newGuest, setNewGuest] = useState({
    name: '',
    email: '',
    phone: '',
    idType: 'Passport',
    idNumber: '',
    address: '',
    notes: '',
    tags: [] as string[],
    preferences: [] as string[],
    ledgerBalance: 0,
    corporateId: '',
    totalStays: 0,
    totalSpent: 0,
    bookingSource: 'Walk-in'
  });

  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [hasPermissionError, setHasPermissionError] = useState(false);
  const [tagInput, setTagInput] = useState('');
  const [prefInput, setPrefInput] = useState('');
  const [showTagSuggestions, setShowTagSuggestions] = useState(false);

  // Guest History & Loyalty tab state
  const [mainTab, setMainTab] = useState<'profiles' | 'history' | 'loyalty'>('profiles');
  const [historyLookupQuery, setHistoryLookupQuery] = useState('');
  const [selectedHistoryGuestId, setSelectedHistoryGuestId] = useState<string | null>(null);
  const [feedbackNoteText, setFeedbackNoteText] = useState('');
  const [feedbackCategory, setFeedbackCategory] = useState<'feedback' | 'preference' | 'complaint' | 'praise' | 'general'>('feedback');
  const [feedbackRating, setFeedbackRating] = useState<number>(5);
  const [isSavingFeedback, setIsSavingFeedback] = useState(false);
  const [depositModalGuest, setDepositModalGuest] = useState<Guest | null>(null);

  const allExistingTags = useMemo(() => {
    const tags = new Set<string>();
    guests.forEach(g => (g.tags || []).forEach(t => tags.add(t)));
    return Array.from(tags);
  }, [guests]);

  const tagSuggestions = useMemo(() => {
    if (!tagInput.trim()) return [];
    return allExistingTags.filter(t => 
      t.toLowerCase().includes(tagInput.toLowerCase()) && 
      !newGuest.tags.includes(t)
    );
  }, [tagInput, allExistingTags, newGuest.tags]);

  const [catalogRooms, setCatalogRooms] = useState<Room[]>([]);
  const [catalogRoomTypes, setCatalogRoomTypes] = useState<RoomType[]>([]);
  const [catalogCorporateRates, setCatalogCorporateRates] = useState<CorporateRate[]>([]);

  const hotelWithCatalog = useMemo(
    () =>
      hotel
        ? ({
            ...hotel,
            rooms: catalogRooms,
            roomTypes: catalogRoomTypes,
            corporateRates: catalogCorporateRates,
          } as any)
        : null,
    [hotel, catalogRooms, catalogRoomTypes, catalogCorporateRates]
  );

  const computeGuestTaxAwareStats = useCallback(
    (
      guest: Guest,
      guestResList: Reservation[],
      scopedLedger: LedgerEntry[]
    ): { balance: number; totalCharges: number } => {
      if (!hotelWithCatalog || guestResList.length === 0) {
        const pos = calculateGuestFinancialPosition(guest, [], hotelWithCatalog, scopedLedger);
        return {
          balance: pos.outstandingBalance,
          totalCharges: pos.totalCharges,
        };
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

  // Precompute authoritative live balance for every guest directly matching Guest Folio/Receipt
  const guestLiveBalances = useMemo(() => {
    const balanceMap: Record<string, number> = {};
    if (!guests.length) return balanceMap;

    guests.forEach(guest => {
      const guestResList = allReservations.filter(r =>
        r.guestId === guest.id ||
        (Boolean(guest.email) && Boolean(r.guestEmail) && r.guestEmail?.toLowerCase().trim() === guest.email?.toLowerCase().trim())
      );

      balanceMap[guest.id] = computeGuestTaxAwareBalance(guest, guestResList, allLedgerEntries);
    });

    return balanceMap;
  }, [guests, allReservations, hotelWithCatalog, allLedgerEntries, computeGuestTaxAwareBalance]);

  const getGuestLiveBalance = useCallback((guest: Guest) => {
    if (guestLiveBalances[guest.id] !== undefined) {
      return guestLiveBalances[guest.id];
    }
    const guestResList = allReservations.filter(r =>
      r.guestId === guest.id ||
      (Boolean(guest.email) && Boolean(r.guestEmail) && r.guestEmail?.toLowerCase().trim() === guest.email?.toLowerCase().trim())
    );
    return computeGuestTaxAwareBalance(guest, guestResList, allLedgerEntries);
  }, [guestLiveBalances, allReservations, allLedgerEntries, computeGuestTaxAwareBalance]);

  // Precompute stats map for each guest to avoid complex O(M * N) calculations during rendering and sorting
  const guestStatsMap = useMemo(() => {
    const statsMap: Record<string, { 
      visitsCount: number; 
      calculatedDays: number; 
      bookingNights: number;
      overstayNights: number;
      actualStayedNights: number;
      chargeableNights: number;
      totalSpentVal: number; 
      totalRevenueVal: number; 
      totalDiscountsVal?: number;
      outstandingDebtVal: number; 
    }> = {};
    if (!guests.length) return statsMap;

    // Group reservations by guestId and email for fast access
    const resByGuestId: Record<string, Reservation[]> = {};
    const resByEmail: Record<string, Reservation[]> = {};

    allReservations.forEach(r => {
      if (r.guestId) {
        if (!resByGuestId[r.guestId]) resByGuestId[r.guestId] = [];
        resByGuestId[r.guestId].push(r);
      }
      if (r.guestEmail) {
        const emailKey = r.guestEmail.toLowerCase().trim();
        if (!resByEmail[emailKey]) resByEmail[emailKey] = [];
        resByEmail[emailKey].push(r);
      }
    });

    guests.forEach(g => {
      const matchingResSet = new Set<Reservation>();

      const resByIdList = resByGuestId[g.id] || [];
      resByIdList.forEach(r => matchingResSet.add(r));

      if (g.email) {
        const emailKey = g.email.toLowerCase().trim();
        const resByEmailList = resByEmail[emailKey] || [];
        resByEmailList.forEach(r => matchingResSet.add(r));
      }

      const guestRes = Array.from(matchingResSet);

      const completedCount = guestRes.filter(r => r.status === 'checked_out').length;
      const activeCount = guestRes.filter(r => r.status === 'checked_in').length;
      const visitsCount = completedCount + activeCount;

      const position = calculateGuestFinancialPosition(g, guestRes, hotelWithCatalog, allLedgerEntries);
      const calculatedNights = position.totalNights;
      const bookingNights = position.bookingNights !== undefined ? position.bookingNights : calculatedNights;
      const overstayNights = position.overstayNights || 0;
      const actualStayedNights = position.actualStayedNights !== undefined ? position.actualStayedNights : calculatedNights;
      const chargeableNights = position.chargeableNights !== undefined ? position.chargeableNights : calculatedNights;

      const taxAwareStats = computeGuestTaxAwareStats(g, guestRes, allLedgerEntries);
      // Total Spent = Sum of successful payments only (never room charges)
      const totalSpentVal = Math.max(0, position.totalPayments - position.totalRefunds);
      // Revenue Generated = Tax-aware stay charges matching Folio / Receipt / Booking Row
      const totalRevenueVal = guestRes.length > 0 ? taxAwareStats.totalCharges : position.totalCharges;
      const totalDiscountsVal = position.totalDiscounts || 0;
      const taxAwareBal = guestLiveBalances[g.id] !== undefined
        ? guestLiveBalances[g.id]
        : taxAwareStats.balance;
      const outstandingDebtVal = guestRes.length > 0 ? Math.max(0, taxAwareBal) : Math.max(0, g.ledgerBalance || 0);

      statsMap[g.id] = {
        visitsCount,
        calculatedDays: calculatedNights,
        bookingNights,
        overstayNights,
        actualStayedNights,
        chargeableNights,
        totalSpentVal,
        totalRevenueVal,
        totalDiscountsVal,
        outstandingDebtVal
      };
    });

    return statsMap;
  }, [guests, allReservations, hotelWithCatalog, allLedgerEntries, allOutstandingDebts, guestLiveBalances, computeGuestTaxAwareStats]);

  // Reset pagination on filter changes
  useEffect(() => {
    setGuestPage(1);
  }, [searchQuery, guestTypeFilter, balanceFilter, vipFilter, sortBy, sortOrder, guestDateFilter]);

  // Reset history modal pagination and filters when viewing a different guest
  useEffect(() => {
    if (viewingHistory) {
      setResPage(1);
      setResSearchQuery('');
      setResDateFilter({ ...getDefaultDateFilter(), mode: 'all' });
      setHistLedgerPage(1);
      setHistLedgerSearchQuery('');
      setHistLedgerTypeFilter('all');
      setHistLedgerDateFilter({ ...getDefaultDateFilter(), mode: 'all' });
    }
  }, [viewingHistory]);

  const selectedHistoryGuest = useMemo(() => {
    if (!selectedHistoryGuestId) return null;
    return guests.find(g => g.id === selectedHistoryGuestId) || null;
  }, [guests, selectedHistoryGuestId]);

  const historySearchResults = useMemo(() => {
    const q = historyLookupQuery.trim().toLowerCase();
    if (!q) return [];
    return guests.filter(g => 
      (g.email && g.email.toLowerCase().includes(q)) ||
      (g.phone && g.phone.toLowerCase().includes(q)) ||
      (g.name && g.name.toLowerCase().includes(q))
    ).slice(0, 8);
  }, [guests, historyLookupQuery]);

  const selectedGuestReservations = useMemo(() => {
    if (!selectedHistoryGuest) return [];
    const gEmail = selectedHistoryGuest.email?.toLowerCase().trim();
    const gPhone = selectedHistoryGuest.phone?.trim();
    const gId = selectedHistoryGuest.id;

    return allReservations.filter(res => {
      if (res.guestId && res.guestId === gId) return true;
      if (gEmail && res.guestEmail && res.guestEmail.toLowerCase().trim() === gEmail) return true;
      if (gPhone && res.guestPhone && res.guestPhone.trim() === gPhone) return true;
      return false;
    }).sort((a, b) => {
      const tA = parseTimestampToDate(a.checkIn || a.createdAt).getTime();
      const tB = parseTimestampToDate(b.checkIn || b.createdAt).getTime();
      return tB - tA; // newest first
    });
  }, [selectedHistoryGuest, allReservations]);

  const handleAddFeedbackNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || !selectedHistoryGuest) return;
    if (!feedbackNoteText.trim()) {
      toast.error('Please enter a feedback note');
      return;
    }

    setIsSavingFeedback(true);
    try {
      const newNote: GuestFeedbackNote = {
        id: `fn_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        note: feedbackNoteText.trim(),
        category: feedbackCategory,
        rating: feedbackRating,
        authorName: profile.displayName || profile.name || profile.email || 'Staff',
        authorRole: profile.role || 'Staff',
        timestamp: new Date().toISOString(),
      };

      const existingNotes = selectedHistoryGuest.feedbackNotes || [];
      const updatedNotes = [newNote, ...existingNotes];

      await updateDoc(doc(db, 'hotels', hotel.id, 'guests', selectedHistoryGuest.id), {
        feedbackNotes: updatedNotes
      });

      queryClient.setQueryData<Guest[]>(['guests', hotel.id], (old) => {
        if (!old) return old;
        return old.map(g => g.id === selectedHistoryGuest.id ? { ...g, feedbackNotes: updatedNotes } : g);
      });

      setFeedbackNoteText('');
      setFeedbackRating(5);
      setFeedbackCategory('feedback');
      toast.success('Guest feedback note saved successfully');
    } catch (err: any) {
      console.error('Failed to save feedback note:', err);
      toast.error('Failed to save feedback note');
    } finally {
      setIsSavingFeedback(false);
    }
  };

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    
    setIsLoading(true);
    const q = query(collection(db, 'hotels', hotel.id, 'guests'), orderBy('name', 'asc'));
    const unsub = onSnapshot(q, (snap) => {
      const updatedGuests = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Guest));
      queryClient.setQueryData(['guests', hotel.id], updatedGuests);
      setIsLoading(false);
    }, (error: any) => {
      handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/guests`);
      if (error.code === 'permission-denied') setHasPermissionError(true);
      setIsLoading(false);
    });

    return () => unsub();
  }, [hotel?.id, profile?.uid, queryClient]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    
    const qReservations = query(collection(db, 'hotels', hotel.id, 'reservations'));
    const unsubReservations = onSnapshot(qReservations, (snap) => {
      const updatedReservations = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation));
      queryClient.setQueryData(['reservations', hotel.id], updatedReservations);
    }, (error: any) => {
      console.error("Failed to fetch all reservations in GuestManagement:", error);
    });

    return () => unsubReservations();
  }, [hotel?.id, profile?.uid, queryClient]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    
    const qLedger = query(collection(db, 'hotels', hotel.id, 'ledger'));
    const unsubLedger = onSnapshot(qLedger, (snap) => {
      const updatedEntries = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as LedgerEntry));
      queryClient.setQueryData(['guest_ledger_entries', hotel.id], updatedEntries);
    }, (error: any) => {
      console.error("Failed to fetch all ledger entries in GuestManagement:", error);
      handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/ledger`);
      if (error.code === 'permission-denied') setHasPermissionError(true);
    });

    return () => unsubLedger();
  }, [hotel?.id, profile?.uid, queryClient]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    
    const qDebts = query(collection(db, 'hotels', hotel.id, 'outstanding_debt_ledger'));
    const unsubDebts = onSnapshot(qDebts, (snap) => {
      const updatedDebts = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      queryClient.setQueryData(['guest_outstanding_debts', hotel.id], updatedDebts);
    }, (error: any) => {
      console.warn("Notice: debt ledger listener encountered:", error);
    });

    return () => unsubDebts();
  }, [hotel?.id, profile?.uid, queryClient]);

  useEffect(() => {
    if (!viewingHistory || !hotel?.id) return;
    
    // Fetch reservations only when a guestEmail value is present to avoid undefined Firestore filter crashes
    let unsubRes = () => {};
    if (viewingHistory.email) {
      const qRes = query(
        collection(db, 'hotels', hotel.id, 'reservations'),
        where('guestEmail', '==', viewingHistory.email)
      );
      unsubRes = onSnapshot(qRes, (snap) => {
        setGuestHistory(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation)));
      });
    } else {
      setGuestHistory([]);
    }

    // Fetch full ledger history for guest when guestId is present
    let unsubLedger = () => {};
    if (viewingHistory.id) {
      const qLedger = query(
        collection(db, 'hotels', hotel.id, 'ledger'),
        where('guestId', '==', viewingHistory.id)
      );
      unsubLedger = onSnapshot(qLedger, (snap) => {
        const entries = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as LedgerEntry));
        
        // Client-side sorting to avoid composite index
        const sortedEntries = [...entries].sort((a, b) => {
          const timeA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
          const timeB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
          return timeB - timeA; // desc
        });

        setGuestLedger(sortedEntries);
      });
    } else {
      setGuestLedger([]);
    }
    
    return () => {
      unsubRes();
      unsubLedger();
    };
  }, [viewingHistory, hotel?.id]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    
    const corpRef = collection(db, 'hotels', hotel.id, 'corporate_accounts');
    const unsub = onSnapshot(corpRef, (snap) => {
      setCorporateAccounts(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as CorporateAccount)));
    });

    const unsubRooms = onSnapshot(collection(db, 'hotels', hotel.id, 'rooms'), (snap) => {
      setCatalogRooms(snap.docs.map(d => ({ id: d.id, ...d.data() } as Room)));
    }, () => {});

    const unsubRoomTypes = onSnapshot(collection(db, 'hotels', hotel.id, 'room_types'), (snap) => {
      setCatalogRoomTypes(snap.docs.map(d => ({ id: d.id, ...d.data() } as RoomType)));
    }, () => {});

    const unsubCorpRates = onSnapshot(collection(db, 'hotels', hotel.id, 'corporate_rates'), (snap) => {
      setCatalogCorporateRates(snap.docs.map(d => ({ id: d.id, ...d.data() } as CorporateRate)));
    }, () => {});

    return () => {
      unsub();
      unsubRooms();
      unsubRoomTypes();
      unsubCorpRates();
    };
  }, [hotel?.id, profile?.uid]);

  const handleSaveGuest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile) return;

    if (editingGuest) {
      const policy = canManageGuest(hotel, profile, 'edit', customRoles);
      if (!policy.allowed) {
        showPolicyBlockedToast(policy, 'Editing denied by hotel policy');
        return;
      }
    } else {
      const policy = canManageGuest(hotel, profile, 'create', customRoles);
      if (!policy.allowed) {
        showPolicyBlockedToast(policy, 'Access denied: You do not have permission to add guests.');
        return;
      }
    }

    if (hotel?.settings?.guests?.requirePhoneVerification) {
      const phoneRegex = /^\+?[0-9\s\-()]{7,20}$/;
      if (!phoneRegex.test(newGuest.phone)) {
        toast.error('Invalid phone format. Please enter a valid phone number (e.g., +1 234 567 8900).');
        return;
      }
    }

    setIsSavingGuest(true);
    try {
      if (editingGuest) {
        // Exclude read-only financial fields from update to prevent clearing them unless loyalty editing is enabled
        const { ledgerBalance, totalStays, totalSpent, stayHistory, createdAt, ...updateData } = newGuest as any;
        if (hotel?.settings?.guests?.allowLoyaltyEditing) {
          (updateData as any).totalStays = newGuest.totalStays || 0;
          (updateData as any).totalSpent = newGuest.totalSpent || 0;
        }
        await database.safeUpdate(doc(db, 'hotels', hotel.id, 'guests', editingGuest.id), updateData, {
          hotelId: hotel.id,
          module: 'Guests',
          action: 'GUEST_UPDATED',
          details: `Updated guest: ${newGuest.name}`
        });

        const wasBlacklisted = (editingGuest.tags || []).some((t) =>
          String(t).toLowerCase().includes('blacklist')
        );
        const isNowBlacklisted = (newGuest.tags || []).some((t) =>
          String(t).toLowerCase().includes('blacklist')
        );
        if (isNowBlacklisted && !wasBlacklisted) {
          try {
            void notifyPlatformEvent({
              hotelId: hotel.id,
              eventType: 'guest.blacklisted',
              guestId: editingGuest.id,
              entityId: editingGuest.id,
              idempotencyKey: `guest-blacklist:${hotel.id}:${editingGuest.id}:${Date.now()}`,
              metadata: {
                reason: newGuest.notes || 'Guest flagged as blacklisted',
              },
            });
          } catch {
            // Non-blocking email dispatch
          }
        }

        // CHECK IF CORPORATE ACCOUNT HAS CHANGED OR ASSIGNED
        const oldCorpId = editingGuest.corporateId || '';
        const newCorpId = newGuest.corporateId || '';
        if (newCorpId && oldCorpId !== newCorpId) {
          // Find all matching active, confirmed or checked-in reservations of this guest
          const matchingRes = allReservations.filter(r => 
            (r.guestId === editingGuest.id || 
            (editingGuest.email && r.guestEmail && r.guestEmail.toLowerCase().trim() === editingGuest.email.toLowerCase().trim())) &&
            r.status !== 'cancelled' && r.status !== 'no_show'
          );

          for (const res of matchingRes) {
            const resBalance = getReservationLiveBalance(res, hotel, allLedgerEntries);
            if (resBalance > 0.01) {
              // Transfer the existing balance to corporate account
              await transferToCityLedger(hotel.id, editingGuest.id, res.id, resBalance, profile.uid, newCorpId);
            } else {
              // Just link the reservation to the corporate account so future bills are corporate
              await database.safeUpdate(doc(db, 'hotels', hotel.id, 'reservations', res.id), {
                corporateId: newCorpId
              }, {
                hotelId: hotel.id,
                module: 'Reservations',
                action: 'RESERVATION_CORP_LINK',
                details: `Linked reservation to corporate account on guest corporate assignment`
              });
            }
          }
        }
      } else {
        // Detect if this guest already exists (email, phone, ID number, or full name without conflict)
        // so returning guests are linked to their existing account instead of splitting loyalty points.
        const returningMatch = findReturningGuestMatch(
          {
            name: newGuest.name,
            email: newGuest.email,
            phone: newGuest.phone,
            idNumber: newGuest.idNumber,
            idType: newGuest.idType,
            address: newGuest.address,
          },
          guests,
          loyaltyAccountsMap
        );

        if (returningMatch && returningMatch.confidence === 'high') {
          const existing = returningMatch.guest;
          const missingUpdates = buildMissingGuestFieldUpdates(existing, {
            email: newGuest.email,
            phone: newGuest.phone,
            idType: newGuest.idType,
            idNumber: newGuest.idNumber,
            address: newGuest.address,
          });
          if (Object.keys(missingUpdates).length > 0) {
            await database.safeUpdate(doc(db, 'hotels', hotel.id, 'guests', existing.id), {
              ...missingUpdates,
              updatedAt: new Date().toISOString(),
            }, {
              hotelId: hotel.id,
              module: 'Guests',
              action: 'GUEST_UPDATED',
              details: `Linked returning guest ${existing.name} (matched via ${returningMatch.matchReasons.join(', ')}) and filled missing contact details`
            });
          }
          const existingPts = returningMatch.loyaltyAccount?.availablePoints || 0;
          const ptsNote =
            existingPts > 0
              ? ` (${existingPts.toLocaleString()} unredeemed loyalty pts preserved)`
              : '';
          toast.info(
            `Existing profile found for "${existing.name}" via ${returningMatch.matchReasons.join(', ')}. Linked to existing guest account instead of creating a duplicate${ptsNote}.`
          );
        } else {
          const createdGuestRef = await database.safeAdd(collection(db, 'hotels', hotel.id, 'guests'), {
            ...newGuest,
            totalStays: hotel?.settings?.guests?.allowLoyaltyEditing ? (newGuest.totalStays || 0) : 0,
            totalNights: 0,
            totalSpent: hotel?.settings?.guests?.allowLoyaltyEditing ? (newGuest.totalSpent || 0) : 0,
            ledgerBalance: 0,
            stayHistory: [],
            createdAt: new Date().toISOString()
          }, {
            hotelId: hotel.id,
            module: 'Guests',
            action: 'GUEST_CREATED',
            details: `Created new guest: ${newGuest.name}`
          });

          const createdGuestId = (createdGuestRef as any)?.id;
          if (createdGuestId && newGuest.email) {
            try {
              void notifyPlatformEvent({
                hotelId: hotel.id,
                eventType: 'guest.profile_created',
                guestId: createdGuestId,
                entityId: createdGuestId,
                idempotencyKey: `guest-created:${hotel.id}:${createdGuestId}`,
              });
            } catch {
              // Non-blocking email dispatch
            }
          }
        }
      }

      // Log action for UI visibility
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile.uid,
        userEmail: profile.email,
        userRole: profile.role,
        action: editingGuest ? 'GUEST_UPDATED' : 'GUEST_CREATED',
        resource: `${newGuest.name} (${newGuest.email})`,
        hotelId: hotel.id,
        module: 'Guests'
      }, {
        hotelId: hotel.id,
        module: 'Guests',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Guest profiles activity'
      });

      setShowAddModal(false);
      setEditingGuest(null);
      setNewGuest({ 
        name: '', 
        email: '', 
        phone: '', 
        idType: 'Passport', 
        idNumber: '', 
        address: '', 
        notes: '',
        tags: [],
        preferences: [],
        ledgerBalance: 0,
        corporateId: '',
        totalStays: 0,
        totalSpent: 0,
        bookingSource: 'Walk-in'
      });
      toast.success(editingGuest ? 'Guest profile updated' : 'Guest profile created');
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/guests`);
      toast.error('Failed to save guest profile');
    } finally {
      setIsSavingGuest(false);
    }
  };

  const deleteGuest = async (guestId: string) => {
    if (!hotel?.id || !profile) return;
    
    if (!hasPermission(profile, 'delete_guests', customRoles) && profile.role !== 'hotelAdmin' && profile.role !== 'superAdmin') {
      toast.error('You do not have permission to delete guest profiles');
      return;
    }

    const policy = canManageGuest(hotel, profile, 'delete', customRoles);
    if (!policy.allowed) {
      showPolicyBlockedToast(policy, 'Deletion denied by hotel policy');
      return;
    }
    
    try {
      const guest = guests.find(g => g.id === guestId);
      await database.safeDelete(doc(db, 'hotels', hotel.id, 'guests', guestId), {
        hotelId: hotel.id,
        module: 'Guests',
        action: 'GUEST_DELETED',
        details: `Deleted guest: ${guest?.name || guestId}`
      });
      
      // Log action
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile.uid,
        userEmail: profile.email,
        action: 'GUEST_DELETED',
        resource: `Guest: ${guest?.name || guestId}`,
        hotelId: hotel.id,
        module: 'Guests'
      }, {
        hotelId: hotel.id,
        module: 'Guests',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Guest deletion activity'
      });
      
      toast.success('Guest profile deleted');
      setConfirmDelete(null);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `hotels/${hotel.id}/guests/${guestId}`);
      toast.error('Failed to delete guest profile');
    }
  };

  const exportGuests = () => {
    if (!hasPermission(profile, 'export_guests', customRoles) && profile.role !== 'hotelAdmin' && profile.role !== 'superAdmin') {
      toast.error('You do not have permission to export guest profiles');
      return;
    }
    const data = guests
      .filter(guest => {
        const matchesType = reportFilter.type === 'all' || 
          (reportFilter.type === 'corporate' ? !!guest.corporateId : !guest.corporateId);
        
        const guestDate = guest.createdAt ? parseTimestampToDate(guest.createdAt) : null;
        const isGuestDateValid = guestDate && !isNaN(guestDate.getTime()) && guestDate.getTime() > 0;
        const startD = parseTimestampToDate(reportFilter.startDate);
        const endD = parseTimestampToDate(reportFilter.endDate);
        const isRangeValid = !isNaN(startD.getTime()) && startD.getTime() > 0 && !isNaN(endD.getTime()) && endD.getTime() > 0;

        const matchesDate = !isGuestDateValid || !isRangeValid || isWithinInterval(guestDate, {
          start: startOfDay(startD),
          end: endOfDay(endD)
        });

        return matchesType && matchesDate;
      })
      .map(g => {
        const stats = guestStatsMap[g.id] || { visitsCount: g.totalStays || 0, calculatedDays: 0, bookingNights: 0, overstayNights: 0, actualStayedNights: 0, chargeableNights: 0, totalSpentVal: 0, totalRevenueVal: 0, outstandingDebtVal: 0 };

        return {
          Name: g.name,
          Email: g.email || '-',
          Phone: g.phone || '-',
          'Guest Type': g.corporateId ? 'Corporate' : 'Individual',
          'ID Type': g.idType || 'N/A',
          'ID Number': g.idNumber || '-',
          Address: g.address || '-',
          'Total Stays': stats.visitsCount,
          'Total Nights': stats.actualStayedNights || stats.calculatedDays,
          'Booking Nights': stats.bookingNights || stats.calculatedDays,
          'Overstay Nights': stats.overstayNights || 0,
          'Actual Stayed Nights': stats.actualStayedNights || stats.calculatedDays,
          'Chargeable Nights': stats.chargeableNights || stats.calculatedDays,
          'Total Spent (Paid)': stats.totalSpentVal,
          'Revenue Generated': stats.totalRevenueVal,
          'Outstanding Debt': stats.outstandingDebtVal,
          'Tags': (g.tags || []).join(', '),
          'Preferences': (g.preferences || []).join(', '),
          'Created At': safeDateFormat(g.createdAt, 'yyyy-MM-dd')
        };
      });

    if (data.length === 0) {
      toast.info("No guests found for the selected report filters");
      return;
    }

    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Guests");
    XLSX.writeFile(wb, `guests_report_${reportFilter.startDate}_to_${reportFilter.endDate}.xlsx`);
    toast.success("Guest report exported to Excel");
  };

  // Export ALL guests that have ever booked on the PMS from time immemorial (no date filter)
  const exportAllTimeBookedGuests = () => {
    if (!hasPermission(profile, 'export_guests', customRoles) && profile.role !== 'hotelAdmin' && profile.role !== 'superAdmin') {
      toast.error('You do not have permission to export guest records');
      return;
    }

    const guestById = new Map<string, Guest>();
    const guestByEmail = new Map<string, Guest>();
    guests.forEach((g) => {
      guestById.set(g.id, g);
      if (g.email && g.email.trim()) {
        guestByEmail.set(g.email.trim().toLowerCase(), g);
      }
    });

    const bookedGuestsMap = new Map<string, {
      guest?: Guest;
      name: string;
      email: string;
      phone: string;
      totalBookings: number;
      completedStays: number;
      activeOrUpcoming: number;
      cancelled: number;
      noShows: number;
      firstCheckIn: string;
      lastCheckIn: string;
      lastCheckOut: string;
      rooms: Set<string>;
      sources: Set<string>;
      totalBookedAmount: number;
      totalPaidFromRes: number;
    }>();

    allReservations.forEach((res) => {
      const matchedGuest =
        (res.guestId ? guestById.get(res.guestId) : undefined) ||
        (res.guestEmail ? guestByEmail.get(res.guestEmail.trim().toLowerCase()) : undefined);

      const email = (matchedGuest?.email || res.guestEmail || '').trim();
      const phone = (matchedGuest?.phone || res.guestPhone || '').trim();
      const name = (matchedGuest?.name || res.guestName || 'Unknown Guest').trim();
      const key = matchedGuest?.id
        ? `gid:${matchedGuest.id}`
        : email
          ? `email:${email.toLowerCase()}`
          : `name:${name.toLowerCase()}|${phone.replace(/\s+/g, '')}`;

      const entry = bookedGuestsMap.get(key) || {
        guest: matchedGuest,
        name,
        email,
        phone,
        totalBookings: 0,
        completedStays: 0,
        activeOrUpcoming: 0,
        cancelled: 0,
        noShows: 0,
        firstCheckIn: '',
        lastCheckIn: '',
        lastCheckOut: '',
        rooms: new Set<string>(),
        sources: new Set<string>(),
        totalBookedAmount: 0,
        totalPaidFromRes: 0,
      };

      entry.totalBookings += 1;
      if (res.status === 'checked_out') entry.completedStays += 1;
      else if (res.status === 'cancelled') entry.cancelled += 1;
      else if (res.status === 'no_show') entry.noShows += 1;
      else entry.activeOrUpcoming += 1;

      if (res.roomNumber) entry.rooms.add(String(res.roomNumber));
      if (res.bookingSource) entry.sources.add(String(res.bookingSource));
      if (res.status !== 'cancelled' && res.status !== 'no_show') {
        entry.totalBookedAmount += Number(res.totalAmount || 0);
      }
      entry.totalPaidFromRes += Number(res.paidAmount || 0);

      const checkInStr = (res.checkIn || '').split('T')[0];
      const checkOutStr = (res.checkOut || '').split('T')[0];
      if (checkInStr) {
        if (!entry.firstCheckIn || checkInStr < entry.firstCheckIn) {
          entry.firstCheckIn = checkInStr;
        }
        if (!entry.lastCheckIn || checkInStr > entry.lastCheckIn) {
          entry.lastCheckIn = checkInStr;
        }
      }
      if (checkOutStr) {
        if (!entry.lastCheckOut || checkOutStr > entry.lastCheckOut) {
          entry.lastCheckOut = checkOutStr;
        }
      }

      bookedGuestsMap.set(key, entry);
    });

    if (bookedGuestsMap.size === 0) {
      toast.info("No historical guest bookings found on the PMS yet.");
      return;
    }

    const summaryRows = Array.from(bookedGuestsMap.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => {
        const g = entry.guest;
        const stats = g ? guestStatsMap[g.id] : undefined;
        return {
          'Guest Name': entry.name,
          Email: entry.email || '-',
          Phone: entry.phone || '-',
          'Guest Type': g?.corporateId ? 'Corporate' : 'Individual',
          'ID Type': g?.idType || 'N/A',
          'ID Number': g?.idNumber || '-',
          Address: g?.address || '-',
          'Total Bookings (All-Time)': entry.totalBookings,
          'Completed Stays': entry.completedStays,
          'Active / Upcoming': entry.activeOrUpcoming,
          Cancelled: entry.cancelled,
          'No-Shows': entry.noShows,
          'First Booking Check-In': entry.firstCheckIn || '-',
          'Last Booking Check-In': entry.lastCheckIn || '-',
          'Last Check-Out': entry.lastCheckOut || '-',
          'Rooms Booked': Array.from(entry.rooms).join(', ') || '-',
          'Booking Sources': Array.from(entry.sources).join(', ') || '-',
          'Total Paid': stats ? stats.totalSpentVal : entry.totalPaidFromRes,
          'Revenue Generated': stats ? stats.totalRevenueVal : entry.totalBookedAmount,
          'Outstanding Debt': stats ? stats.outstandingDebtVal : 0,
          Tags: (g?.tags || []).join(', '),
          'Profile Created At': g?.createdAt ? safeDateFormat(g.createdAt, 'yyyy-MM-dd') : '-',
        };
      });

    const historyRows = [...allReservations]
      .sort((a, b) => (a.checkIn || '').localeCompare(b.checkIn || ''))
      .map((res) => {
        const matchedGuest =
          (res.guestId ? guestById.get(res.guestId) : undefined) ||
          (res.guestEmail ? guestByEmail.get(res.guestEmail.trim().toLowerCase()) : undefined);
        return {
          'Reservation ID': res.id,
          'Guest Name': matchedGuest?.name || res.guestName || '-',
          Email: matchedGuest?.email || res.guestEmail || '-',
          Phone: matchedGuest?.phone || res.guestPhone || '-',
          Room: res.roomNumber || '-',
          'Check-In': (res.checkIn || '').split('T')[0] || '-',
          'Check-Out': (res.checkOut || '').split('T')[0] || '-',
          Status: res.status || '-',
          'Payment Status': res.paymentStatus || '-',
          'Total Amount': Number(res.totalAmount || 0),
          'Paid Amount': Number(res.paidAmount || 0),
          'Booking Source': res.bookingSource || '-',
          'Created At': safeDateFormat(res.createdAt, 'yyyy-MM-dd'),
        };
      });

    const wb = XLSX.utils.book_new();
    const summaryWs = XLSX.utils.json_to_sheet(summaryRows);
    const historyWs = XLSX.utils.json_to_sheet(historyRows);
    XLSX.utils.book_append_sheet(wb, summaryWs, "All-Time Booked Guests");
    XLSX.utils.book_append_sheet(wb, historyWs, "All-Time Booking History");
    const todayStr = format(new Date(), 'yyyy-MM-dd');
    XLSX.writeFile(wb, `all_time_booked_guests_${todayStr}.xlsx`);
    toast.success(`Exported ${summaryRows.length} all-time booked guests (${historyRows.length} bookings)`);
  };

  const fuse = useMemo(() => new Fuse(guests, {
    keys: ['name', 'email', 'phone'],
    threshold: 0.3,
  }), [guests]);

  const filteredGuests = useMemo(() => {
    let result = guests;

    if (searchQuery.trim() !== '') {
      const fuseMatched = fuse.search(searchQuery).map(r => r.item);
      const matchedIds = new Set(fuseMatched.map(g => g.id));
      const matchedRes = allReservations.filter(res => matchesReservationIdentifier(res, searchQuery));
      if (matchedRes.length > 0) {
        const resGuestIds = new Set(matchedRes.map(r => r.guestId).filter(Boolean));
        const resEmails = new Set(matchedRes.map(r => (r.guestEmail || '').toLowerCase().trim()).filter(Boolean));
        const resPhones = new Set(matchedRes.map(r => (r.guestPhone || '').trim()).filter(Boolean));
        const extraFromRes = guests.filter(g => {
          if (matchedIds.has(g.id)) return false;
          if (resGuestIds.has(g.id)) return true;
          if (g.email && resEmails.has(g.email.toLowerCase().trim())) return true;
          if (g.phone && resPhones.has(g.phone.trim())) return true;
          return false;
        });
        result = [...fuseMatched, ...extraFromRes];
      } else {
        result = fuseMatched;
      }
    }

    return result.filter(guest => {
      // Guest Type filter
      const matchesType = guestTypeFilter === 'all' || 
        (guestTypeFilter === 'corporate' ? !!guest.corporateId : !guest.corporateId);
        
      // Balance filter
      const matchesBalance = balanceFilter === 'all' || 
        (balanceFilter === 'yes' ? getGuestLiveBalance(guest) > 0.01 : getGuestLiveBalance(guest) <= 0.01);

      // VIP filter
      const matchesVip = vipFilter === 'all' || 
        (vipFilter === 'vip' ? (guest.tags || []).includes('VIP') : !(guest.tags || []).includes('VIP'));

      // Date filter (matches day, month, year, custom range, or all time)
      const matchesDate = matchesDateFilter(guest.createdAt || guest.lastStay || (guest as any).updatedAt, guestDateFilter);

      return matchesType && matchesBalance && matchesVip && matchesDate;
    }).sort((a, b) => {
      let result = 0;
      if (sortBy === 'name') result = a.name.localeCompare(b.name);
      else if (sortBy === 'ledgerBalance') result = getGuestLiveBalance(a) - getGuestLiveBalance(b);
      else if (sortBy === 'totalSpent') {
        const spentA = guestStatsMap[a.id]?.totalSpentVal ?? 0;
        const spentB = guestStatsMap[b.id]?.totalSpentVal ?? 0;
        result = spentA - spentB;
      }
      else if (sortBy === 'totalStays') {
        const staysA = guestStatsMap[a.id]?.visitsCount ?? 0;
        const staysB = guestStatsMap[b.id]?.visitsCount ?? 0;
        result = staysA - staysB;
      }
      return sortOrder === 'desc' ? -result : result;
    });
  }, [guests, allReservations, searchQuery, fuse, guestTypeFilter, balanceFilter, vipFilter, guestDateFilter, sortBy, sortOrder, guestStatsMap, guestLiveBalances]);

  const paginatedGuests = useMemo(() => {
    const startIndex = (guestPage - 1) * guestPageSize;
    return filteredGuests.slice(startIndex, startIndex + guestPageSize);
  }, [filteredGuests, guestPage, guestPageSize]);

  // Modal filtered reservations
  const filteredGuestHistory = useMemo(() => {
    return guestHistory.filter(res => {
      const q = resSearchQuery.toLowerCase().trim();
      const matchesSearch = !q || 
        (res.roomNumber && String(res.roomNumber).toLowerCase().includes(q)) ||
        (res.status && res.status.toLowerCase().includes(q)) ||
        (res.paymentStatus && res.paymentStatus.toLowerCase().includes(q)) ||
        matchesReservationIdentifier(res, resSearchQuery);
      const matchesDate = matchesDateFilter(res.checkIn || res.createdAt, resDateFilter);
      return matchesSearch && matchesDate;
    }).sort((a, b) => {
      const tA = parseTimestampToDate(a.checkIn).getTime();
      const tB = parseTimestampToDate(b.checkIn).getTime();
      return tB - tA;
    });
  }, [guestHistory, resSearchQuery, resDateFilter]);

  const paginatedGuestHistory = useMemo(() => {
    const startIndex = (resPage - 1) * resPageSize;
    return filteredGuestHistory.slice(startIndex, startIndex + resPageSize);
  }, [filteredGuestHistory, resPage, resPageSize]);

  // Modal filtered ledger
  const filteredGuestLedger = useMemo(() => {
    return guestLedger.filter(entry => {
      const q = histLedgerSearchQuery.toLowerCase().trim();
      const matchesSearch = !q ||
        (entry.description && entry.description.toLowerCase().includes(q)) ||
        (entry.category && entry.category.toLowerCase().includes(q));
      const matchesType = histLedgerTypeFilter === 'all' || entry.type === histLedgerTypeFilter;
      const matchesDate = matchesDateFilter(entry.timestamp, histLedgerDateFilter);
      return matchesSearch && matchesType && matchesDate;
    });
  }, [guestLedger, histLedgerSearchQuery, histLedgerTypeFilter, histLedgerDateFilter]);

  const paginatedGuestLedger = useMemo(() => {
    const startIndex = (histLedgerPage - 1) * histLedgerPageSize;
    return filteredGuestLedger.slice(startIndex, startIndex + histLedgerPageSize);
  }, [filteredGuestLedger, histLedgerPage, histLedgerPageSize]);

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-4 sm:space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 mb-2 sm:mb-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-zinc-50 tracking-tight">Guest Management</h1>
          <p className="text-xs text-zinc-400">Manage guest profiles, history, and loyalty</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="hidden xl:flex items-center gap-2 bg-zinc-900 border border-zinc-800 p-1 rounded-xl">
            <div className="relative flex items-center gap-1">
              <Calendar size={12} className="text-emerald-500 ml-1" />
              <input
                type="date"
                value={reportFilter.startDate}
                onChange={(e) => setReportFilter({ ...reportFilter, startDate: e.target.value })}
                className="bg-transparent text-[10px] text-zinc-400 font-bold px-1 py-1 focus:outline-none appearance-none"
               
              />
            </div>
            <span className="text-zinc-600 text-[10px]">to</span>
            <div className="relative flex items-center gap-1">
              <Calendar size={12} className="text-emerald-500 ml-1" />
              <input
                type="date"
                value={reportFilter.endDate}
                onChange={(e) => setReportFilter({ ...reportFilter, endDate: e.target.value })}
                className="bg-transparent text-[10px] text-zinc-400 font-bold px-1 py-1 focus:outline-none appearance-none"
               
              />
            </div>
            <div className="w-px h-4 bg-zinc-800 mx-1" />
            <select
              value={reportFilter.type}
              onChange={(e) => setReportFilter({ ...reportFilter, type: e.target.value as any })}
              className="bg-transparent text-[10px] text-zinc-400 font-bold px-2 py-1 focus:outline-none"
            >
              <option value="all">All Types</option>
              <option value="individual">Individual</option>
              <option value="corporate">Corporate</option>
            </select>
          </div>
          {(hotel?.settings?.reporting?.allowExports ?? true) && (hasPermission(profile, 'export_guests', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
            <>
              <button
                onClick={exportGuests}
                title="Export guests matching the selected date & type filter"
                className="flex-1 sm:flex-none flex items-center justify-center gap-2 bg-zinc-800 text-zinc-100 px-3 py-2 rounded-xl text-xs font-bold hover:bg-zinc-700 transition-all active:scale-95 border border-zinc-700"
              >
                <Download size={14} />
                <span className="hidden sm:inline">Export</span>
                <span className="sm:hidden">Export</span>
              </button>
              <button
                onClick={exportAllTimeBookedGuests}
                title="Export every guest who has ever booked on the PMS (all-time, no date limit)"
                className="flex-1 sm:flex-none flex items-center justify-center gap-2 bg-emerald-500/10 text-emerald-400 px-3 py-2 rounded-xl text-xs font-bold hover:bg-emerald-500/20 transition-all active:scale-95 border border-emerald-500/30 whitespace-nowrap"
              >
                <Download size={14} />
                <span>Export All-Time Guests</span>
              </button>
            </>
          )}
          {userCanManageLoyalty && loyaltyPolicy.enabled && loyaltyPolicy.allowManualAllocation && (
            <button
              type="button"
              onClick={() =>
                setManageLoyaltyModal({
                  isOpen: true,
                  guest: null,
                  action: 'manual_award',
                })
              }
              className="flex-1 sm:flex-none flex items-center justify-center gap-2 bg-amber-500/15 text-amber-300 px-3 py-2 rounded-xl text-xs font-bold hover:bg-amber-500/25 transition-all active:scale-95 border border-amber-500/30 whitespace-nowrap"
            >
              <Award size={14} />
              <span>Manage Loyalty Points</span>
            </button>
          )}
          {(hasPermission(profile, 'add_guests', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
            <button
              onClick={() => {
                setEditingGuest(null);
                setNewGuest({ 
                  name: '', 
                  email: '', 
                  phone: '', 
                  idType: 'Passport', 
                  idNumber: '', 
                  address: '', 
                  notes: '',
                  tags: [],
                  preferences: [],
                  ledgerBalance: 0,
                  corporateId: '',
                  totalStays: 0,
                  totalSpent: 0,
                  bookingSource: 'Walk-in'
                });
                setShowAddModal(true);
              }}
              className="flex-1 sm:flex-none flex items-center justify-center gap-2 bg-emerald-500 hover:bg-emerald-600 text-black px-3 py-2 rounded-xl text-xs font-bold transition-all active:scale-95"
            >
              <Plus size={14} />
              Add Guest
            </button>
          )}
      </div>
    </div>

    {/* Top Tab Navigation: Guest Profiles vs Guest History */}
    <div className="flex items-center gap-2 border-b border-zinc-800 pb-3 mb-4">
      <button
        type="button"
        onClick={() => setMainTab('profiles')}
        className={cn(
          "flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition-all",
          mainTab === 'profiles'
            ? "bg-zinc-800 text-zinc-50 border border-zinc-700 shadow-sm"
            : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900"
        )}
      >
        <Users size={14} />
        <span>Guest Profiles</span>
        <span className="ml-1 text-[10px] bg-zinc-900 text-zinc-400 px-1.5 py-0.5 rounded-full border border-zinc-800">
          {guests.length}
        </span>
      </button>
      <button
        type="button"
        onClick={() => setMainTab('history')}
        className={cn(
          "flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition-all",
          mainTab === 'history'
            ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 shadow-sm"
            : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900"
        )}
      >
        <History size={14} />
        <span>Guest History</span>
        {selectedHistoryGuest && (
          <span className="ml-1 text-[10px] bg-emerald-500/20 text-emerald-300 px-2 py-0.5 rounded-full border border-emerald-500/30">
            {selectedHistoryGuest.name.split(' ')[0]}
          </span>
        )}
      </button>
      {userCanViewLoyalty && (
        <button
          type="button"
          onClick={() => setMainTab('loyalty')}
          className={cn(
            "flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition-all",
            mainTab === 'loyalty'
              ? "bg-amber-500/10 text-amber-400 border border-amber-500/30 shadow-sm"
              : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900"
          )}
        >
          <Award size={14} />
          <span>Loyalty &amp; Rewards</span>
          <span className="ml-1 text-[10px] bg-zinc-900 text-amber-400 px-1.5 py-0.5 rounded-full border border-zinc-800">
            {loyaltyAccounts.length}
          </span>
        </button>
      )}
    </div>

    {mainTab === 'profiles' && (
      <>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 mb-4 sm:mb-6">
          <div className="bg-zinc-900 border border-zinc-800 p-3 sm:p-4 rounded-xl group hover:border-emerald-500/30 transition-all shadow-md">
          <div className="flex items-center justify-between mb-2">
            <div className="p-1 sm:p-1.5 bg-zinc-800 rounded-lg text-zinc-400 group-hover:text-zinc-50 transition-colors">
              <Users size={14} />
            </div>
            <div className="text-[7px] font-bold text-zinc-500 uppercase tracking-widest">Database</div>
          </div>
          <div className="text-zinc-400 text-[8px] font-bold uppercase tracking-widest mb-0.5">Total Guests</div>
          <div className="text-lg sm:text-xl font-bold text-zinc-50 font-mono tracking-tight">{guests.length}</div>
        </div>

        <div className="bg-zinc-900 border border-zinc-800 p-3 sm:p-4 rounded-xl group hover:border-emerald-500/30 transition-all shadow-md">
          <div className="flex items-center justify-between mb-2">
            <div className="p-1 sm:p-1.5 bg-emerald-500/10 rounded-lg text-emerald-500">
              <Star size={14} />
            </div>
            <div className="text-emerald-500 text-[7px] font-black uppercase tracking-tight">
              {Math.round((guests.filter(g => (guestStatsMap[g.id]?.visitsCount ?? g.totalStays ?? 0) > 1).length / (guests.length || 1)) * 100)}% Retention
            </div>
          </div>
          <div className="text-zinc-400 text-[8px] font-bold uppercase tracking-widest mb-0.5">Repeat Guests</div>
          <div className="text-lg sm:text-xl font-bold text-emerald-500 font-mono tracking-tight">{guests.filter(g => (guestStatsMap[g.id]?.visitsCount ?? g.totalStays ?? 0) > 1).length}</div>
        </div>

        <div className="bg-zinc-900 border border-zinc-800 p-3 sm:p-4 rounded-xl group hover:border-blue-500/30 transition-all shadow-md">
          <div className="flex items-center justify-between mb-2">
            <div className="p-1 sm:p-1.5 bg-blue-500/10 rounded-lg text-blue-500">
              <DollarSign size={14} />
            </div>
            <div className="text-[7px] font-bold text-zinc-500 uppercase tracking-widest">
              Collected
            </div>
          </div>
          <div className="text-zinc-400 text-[8px] font-bold uppercase tracking-widest mb-0.5">Lifetime Revenue Collected</div>
          <div className="text-lg sm:text-xl font-bold text-blue-500 font-mono tracking-tight truncate">
            {formatCurrency(guests.reduce((acc, g) => {
              const stats = guestStatsMap[g.id];
              return acc + (stats?.totalSpentVal ?? 0);
            }, 0), currency, exchangeRate)}
          </div>
          <div className="text-[7px] text-zinc-500 font-medium truncate mt-0.5" title="Total Revenue Generated (All Charges)">
            Generated: {formatCurrency(guests.reduce((acc, g) => {
              const stats = guestStatsMap[g.id];
              return acc + (stats?.totalRevenueVal ?? 0);
            }, 0), currency, exchangeRate)}
          </div>
        </div>

        {(() => {
          const totalNetOutstanding = guests.reduce((acc, g) => acc + getGuestLiveBalance(g), 0);
          const isNegative = totalNetOutstanding < -0.01;
          const isZero = Math.abs(totalNetOutstanding) <= 0.01;
          
          return (
            <div className={cn(
              "bg-zinc-900 border p-3 sm:p-4 rounded-xl group transition-all shadow-md",
              isNegative 
                ? "border-zinc-800 hover:border-emerald-500/30" 
                : isZero 
                  ? "border-zinc-800 hover:border-zinc-500/30" 
                  : "border-zinc-800 hover:border-red-500/30"
            )}>
              <div className="flex items-center justify-between mb-2">
                <div className={cn(
                  "p-1 sm:p-1.5 rounded-lg",
                  isNegative 
                    ? "bg-emerald-500/10 text-emerald-500" 
                    : isZero 
                      ? "bg-zinc-500/10 text-zinc-500" 
                      : "bg-red-500/10 text-red-500"
                )}>
                  <CreditCard size={14} />
                </div>
                {guests.filter(g => getGuestLiveBalance(g) > 0.01).length > 0 && (
                  <div className="p-0.5 bg-red-500 text-white rounded text-[7px] font-black px-1.5 uppercase shadow-sm">
                    {guests.filter(g => getGuestLiveBalance(g) > 0.01).length} Owed
                  </div>
                )}
              </div>
              <div className="text-zinc-400 text-[8px] font-bold uppercase tracking-widest mb-0.5">
                {isNegative ? "Net Prepayments / Credits" : "Net Outstanding"}
              </div>
              <div className={cn(
                "text-lg sm:text-xl font-bold font-mono tracking-tight truncate",
                isNegative 
                  ? "text-emerald-500" 
                  : isZero 
                    ? "text-zinc-500" 
                    : "text-red-500"
              )}>
                {formatCurrency(Math.abs(totalNetOutstanding), currency, exchangeRate)}
              </div>
            </div>
          );
        })()}
      </div>

      <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4 sm:p-5 flex flex-col gap-4 mb-4 sm:mb-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" size={15} />
            <input
              type="text"
              placeholder="Search guest by name, email, phone, or conf #..."
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setGuestPage(1);
              }}
              className="w-full bg-zinc-950 border border-zinc-800 rounded-xl pl-10 pr-8 py-2 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setGuestPage(1);
                }}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300 text-xs"
              >
                ✕
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={guestTypeFilter}
              onChange={(e) => {
                setGuestTypeFilter(e.target.value as any);
                setGuestPage(1);
              }}
              className="bg-zinc-950 border border-zinc-800 rounded-xl px-2.5 py-1.5 text-xs text-zinc-300 focus:outline-none cursor-pointer"
            >
              <option value="all" className="bg-zinc-900">All Types</option>
              <option value="individual" className="bg-zinc-900">Individual</option>
              <option value="corporate" className="bg-zinc-900">Corporate</option>
            </select>
            <select
              value={balanceFilter}
              onChange={(e) => {
                setBalanceFilter(e.target.value as any);
                setGuestPage(1);
              }}
              className="bg-zinc-950 border border-zinc-800 rounded-xl px-2.5 py-1.5 text-xs text-zinc-300 focus:outline-none cursor-pointer"
            >
              <option value="all" className="bg-zinc-900">All Balances</option>
              <option value="yes" className="bg-zinc-900">Has Balance</option>
              <option value="no" className="bg-zinc-900">No Balance</option>
            </select>
            <select
              value={vipFilter}
              onChange={(e) => {
                setVipFilter(e.target.value as any);
                setGuestPage(1);
              }}
              className="bg-zinc-950 border border-zinc-800 rounded-xl px-2.5 py-1.5 text-xs text-zinc-300 focus:outline-none cursor-pointer"
            >
              <option value="all" className="bg-zinc-900">All VIP Status</option>
              <option value="vip" className="bg-zinc-900">VIP Only</option>
              <option value="regular" className="bg-zinc-900">Regular Only</option>
            </select>

            <div className="flex items-center gap-1.5 bg-zinc-950 border border-zinc-800 rounded-xl px-2.5 py-1.5">
              <span className="text-[9px] font-bold text-zinc-500 uppercase pr-1.5 border-r border-zinc-800">Sort</span>
              <select
                value={sortBy}
                onChange={(e) => {
                  setSortBy(e.target.value as any);
                  setGuestPage(1);
                }}
                className="bg-transparent text-xs text-zinc-300 focus:outline-none cursor-pointer"
              >
                <option value="name" className="bg-zinc-900">Name</option>
                <option value="ledgerBalance" className="bg-zinc-900">Balance</option>
                <option value="totalSpent" className="bg-zinc-900">Total Spent</option>
                <option value="totalStays" className="bg-zinc-900">Total Stays</option>
              </select>
              <button
                onClick={() => setSortOrder(prev => prev === 'asc' ? 'desc' : 'asc')}
                className="text-zinc-400 hover:text-emerald-400 transition-colors ml-1"
                title={sortOrder === 'asc' ? "Ascending order" : "Descending order"}
              >
                {sortOrder === 'asc' ? <TrendingUp size={13} /> : <ArrowDownRight size={13} />}
              </button>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-zinc-800/70">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Filter Date:</span>
            <DateFilterControl
              value={guestDateFilter}
              onChange={(val) => {
                setGuestDateFilter(val);
                setGuestPage(1);
              }}
            />
          </div>

          {(searchQuery || guestTypeFilter !== 'all' || balanceFilter !== 'all' || vipFilter !== 'all' || guestDateFilter.mode !== 'all' || sortBy !== 'name' || sortOrder !== 'asc') && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setGuestTypeFilter('all');
                setBalanceFilter('all');
                setVipFilter('all');
                setSortBy('name');
                setSortOrder('asc');
                setGuestDateFilter({ ...getDefaultDateFilter(), mode: 'all' });
                setGuestPage(1);
              }}
              className="text-xs text-zinc-400 hover:text-emerald-400 font-medium transition-colors"
            >
              Reset Filters
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-4">
        <AnimatePresence mode="popLayout">
          {isLoading ? (
            Array.from({ length: 9 }).map((_, i) => (
              <div key={i} className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6 h-64 animate-pulse space-y-4">
                <div className="flex justify-between items-start">
                  <div className="flex gap-3">
                    <div className="w-12 h-12 bg-zinc-800 rounded-full" />
                    <div className="space-y-2">
                      <div className="w-24 h-4 bg-zinc-800 rounded" />
                      <div className="w-16 h-2 bg-zinc-800 rounded opacity-50" />
                    </div>
                  </div>
                  <div className="w-12 h-6 bg-zinc-800 rounded-lg" />
                </div>
                <div className="space-y-3 mt-8">
                  <div className="w-full h-4 bg-zinc-800 rounded" />
                  <div className="w-3/4 h-4 bg-zinc-800 rounded" />
                  <div className="w-1/2 h-4 bg-zinc-800 rounded" />
                </div>
              </div>
            ))
          ) : filteredGuests.length === 0 ? (
            <div className="col-span-full py-12 text-center text-zinc-500 bg-zinc-900/50 border border-dashed border-zinc-800 rounded-2xl">
              <Users size={48} className="mx-auto text-zinc-700 mb-4" />
              <p>No guest profiles found matching your criteria</p>
            </div>
          ) : (
            paginatedGuests.map((guest) => {
              const stats = guestStatsMap[guest.id] || { 
                visitsCount: (guest as any).totalStays || 0, 
                calculatedDays: (guest as any).totalNights || 0, 
                bookingNights: (guest as any).totalNights || 0, 
                overstayNights: 0, 
                actualStayedNights: (guest as any).totalNights || 0, 
                chargeableNights: (guest as any).totalNights || 0, 
                totalSpentVal: 0, 
                totalRevenueVal: 0, 
                totalDiscountsVal: 0,
                outstandingDebtVal: 0 
              };
              const visitsCount = stats.visitsCount;
              const calculatedDays = stats.calculatedDays;
              const totalSpentVal = stats.totalSpentVal;

              return (
                <motion.div
                  key={guest.id}
                  layout
                  initial={{ opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.9 }}
                  className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden flex flex-col group"
                >
                  <div className="p-4 flex-1">
                    <div className="flex items-center justify-between mb-3">
                      <div className="flex items-center gap-2.5">
                        <div className="w-9 h-9 bg-zinc-800 rounded-full flex items-center justify-center text-emerald-500 font-bold text-base border border-zinc-700">
                          {guest.name.charAt(0)}
                        </div>
                        <div>
                          <h3 className="text-zinc-50 text-sm font-bold leading-tight truncate max-w-[120px]">{guest.name}</h3>
                          <div className="flex items-center gap-1">
                            {(guest.tags || []).map(tag => (
                              <span key={tag} className={cn(
                                "px-1 py-0.5 rounded-[4px] text-[7px] font-black uppercase tracking-tighter",
                                tag === 'VIP' ? "bg-amber-500/10 text-amber-500 border border-amber-500/20" : "bg-zinc-800 text-zinc-500"
                              )}>
                                {tag}
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>
                      <div className="flex gap-0.5">
                        {(hotel?.settings?.guests?.allowEmailCommunication ?? true) ? (
                          <a 
                            href={`mailto:${guest.email}?subject=Hotel Communication for ${guest.name}`}
                            className="p-1.5 text-zinc-500 hover:text-blue-500 rounded-lg transition-all"
                            title="Email Guest"
                          >
                            <Mail size={14} />
                          </a>
                        ) : (
                          <button 
                            type="button"
                            onClick={() => toast.error('CRM email communication is disabled by hotel administrator')}
                            className="p-1.5 text-zinc-700 cursor-not-allowed rounded-lg transition-all"
                            title="Email communication disabled"
                          >
                            <Mail size={14} className="opacity-30" />
                          </button>
                        )}
                        <button 
                          type="button"
                          onClick={() => setDepositModalGuest(guest)}
                          className="p-1.5 text-zinc-500 hover:text-emerald-400 rounded-lg transition-all"
                          title="Guest Account Deposit / Wallet"
                        >
                          <Wallet size={14} />
                        </button>
                        <button 
                          type="button"
                          onClick={() => {
                            if (hotel?.settings?.guests?.allowHistoryViewing === false && profile?.role !== 'hotelAdmin' && profile?.role !== 'superAdmin') {
                              toast.error('Past stay history access is restricted to administrators.');
                              return;
                            }
                            setSelectedHistoryGuestId(guest.id);
                            setMainTab('history');
                          }}
                          className="p-1.5 text-zinc-500 hover:text-emerald-500 rounded-lg transition-all"
                          title="View Guest History"
                        >
                          <History size={14} />
                        </button>
                        {(hasPermission(profile, 'edit_guests', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                          <button 
                            type="button"
                            onClick={() => {
                              setEditingGuest(guest);
                              setNewGuest({
                                name: guest.name,
                                email: guest.email,
                                phone: guest.phone,
                                idType: guest.idType || 'Passport',
                                idNumber: guest.idNumber || '',
                                address: guest.address || '',
                                notes: guest.notes || '',
                                tags: guest.tags || [],
                                preferences: guest.preferences || [],
                                ledgerBalance: guest.ledgerBalance || 0,
                                corporateId: guest.corporateId || '',
                                totalStays: guest.totalStays || 0,
                                totalSpent: guest.totalSpent || 0,
                                bookingSource: guest.bookingSource || (guest as any).preferredBookingSource || 'Walk-in'
                              });
                              setShowAddModal(true);
                            }}
                            className="p-1.5 text-zinc-500 hover:text-zinc-50 rounded-lg transition-all"
                            title="Edit Guest Profile"
                          >
                            <Edit2 size={14} />
                          </button>
                        )}
                        {(hasPermission(profile, 'delete_guests', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                          <button 
                            type="button"
                            onClick={() => setConfirmDelete(guest.id)}
                            className="p-1.5 text-zinc-500 hover:text-red-500 rounded-lg transition-all"
                            title="Delete Guest Profile"
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="space-y-1.5 mb-4">
                      <div className="flex items-center gap-2 text-[11px] text-zinc-400">
                        <Mail size={12} className="text-zinc-600" />
                        <span className="truncate">{guest.email}</span>
                      </div>
                      <div className="flex items-center gap-2 text-[11px] text-zinc-400">
                        <Phone size={12} className="text-zinc-600" />
                        {guest.phone}
                      </div>
                      {guest.corporateId && (
                        <div className="flex items-center gap-2 text-[10px] text-emerald-500 font-bold uppercase tracking-wider">
                          <Building2 size={12} />
                          <span className="truncate max-w-[150px]">
                            {corporateAccounts.find(c => c.id === guest.corporateId)?.name || 'Corporate'}
                          </span>
                        </div>
                      )}
                    </div>

                    {/* Prominent Debt / Credit Banner */}
                    {getGuestLiveBalance(guest) > 0.01 && (
                      <div className="mb-3 px-2.5 py-1.5 rounded-lg bg-red-500/10 dark:bg-red-950/60 border border-red-500/35 dark:border-red-500/40 flex items-center justify-between text-xs font-bold text-red-700 dark:text-red-400 shadow-sm">
                        <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider font-extrabold text-red-700 dark:text-red-400">
                          <AlertTriangle size={12} className="shrink-0 text-red-700 dark:text-red-400" />
                          <span>Outstanding Debt</span>
                        </div>
                        <span className="text-xs font-extrabold text-red-700 dark:text-red-300">
                          {formatCurrency(getGuestLiveBalance(guest), currency, exchangeRate)}
                        </span>
                      </div>
                    )}
                    {getGuestLiveBalance(guest) < -0.01 && (
                      <div className="mb-3 px-2.5 py-1.5 rounded-lg bg-emerald-500/10 dark:bg-emerald-950/40 border border-emerald-500/30 flex items-center justify-between text-xs font-bold text-emerald-700 dark:text-emerald-400 shadow-sm">
                        <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider font-extrabold text-emerald-700 dark:text-emerald-400">
                          <CheckCircle2 size={12} className="shrink-0 text-emerald-700 dark:text-emerald-400" />
                          <span>Credit Balance</span>
                        </div>
                        <span className="text-xs font-extrabold text-emerald-700 dark:text-emerald-300">
                          {formatCurrency(Math.abs(getGuestLiveBalance(guest)), currency, exchangeRate)}
                        </span>
                      </div>
                    )}
                    {(guest.depositBalance || 0) > 0.01 && (
                      <button
                        type="button"
                        onClick={() => setDepositModalGuest(guest)}
                        className="w-full mb-3 px-2.5 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 flex items-center justify-between text-xs font-bold text-emerald-300 transition-colors"
                      >
                        <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider font-extrabold">
                          <Wallet size={12} className="shrink-0 text-emerald-400" />
                          <span>Account Deposit</span>
                        </div>
                        <span className="text-xs font-extrabold text-emerald-200 font-mono">
                          {formatCurrency(guest.depositBalance || 0, currency, exchangeRate)}
                        </span>
                      </button>
                    )}

                    {/* Additive Loyalty & Rewards Summary Badge on Guest Profile Card */}
                    {userCanViewLoyalty && hotel && (
                      (() => {
                        const acc = loyaltyAccountsMap[guest.id];
                        return (
                          <button
                            type="button"
                            onClick={() => {
                              setViewingHistory(guest);
                              setHistoryTab('loyalty');
                            }}
                            className="w-full mb-3 px-2.5 py-1.5 rounded-lg bg-amber-500/10 hover:bg-amber-500/15 border border-amber-500/25 flex items-center justify-between text-xs font-bold text-amber-300 transition-colors"
                            title="View Loyalty & Rewards"
                          >
                            <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider font-extrabold">
                              <Award size={12} className="shrink-0 text-amber-400" />
                              <span>{acc?.membershipLevelName || 'Loyalty'}</span>
                            </div>
                            <span className="text-xs font-extrabold text-amber-200 font-mono">
                              {(acc?.availablePoints ?? 0).toLocaleString()} pts
                            </span>
                          </button>
                        );
                      })()
                    )}

                    <div className="grid grid-cols-2 gap-2">
                      <div className="bg-zinc-950 p-2 rounded-lg border border-zinc-800/50 flex flex-col justify-center">
                        <div className="text-[7px] text-zinc-500 font-bold uppercase tracking-widest mb-0.5">Visits</div>
                        <div className="text-sm font-bold text-zinc-100">{visitsCount}</div>
                      </div>
                      <div className="bg-zinc-950 p-2 rounded-lg border border-zinc-800/50 flex flex-col justify-center">
                        <div className="text-[7px] text-zinc-500 font-bold uppercase tracking-widest mb-0.5">Stay Nights</div>
                        <div className="text-sm font-bold text-amber-500 flex items-baseline gap-1">
                          <span>{guestStatsMap[guest.id] ? stats.actualStayedNights : ((guest as any).totalNights || 0)}</span>
                          <span className="text-[9px] font-normal text-zinc-500">nights</span>
                        </div>
                        {stats.overstayNights > 0 ? (
                          <div 
                            className="text-[7px] text-zinc-400 font-medium truncate mt-0.5" 
                            title={`Actual Stayed: ${stats.actualStayedNights} | Booked: ${stats.bookingNights} | Overstay: +${stats.overstayNights} | Chargeable: ${stats.chargeableNights}`}
                          >
                            <span className="text-zinc-300">Booked: {stats.bookingNights}</span>
                            <span className="text-zinc-600 mx-0.5">•</span>
                            <span className="text-red-400 font-semibold">+{stats.overstayNights} O/S</span>
                            <span className="text-zinc-600 mx-0.5">•</span>
                            <span className="text-amber-400 font-semibold">{stats.chargeableNights} Chg</span>
                          </div>
                        ) : (
                          <div className="text-[7px] text-zinc-500 font-medium truncate mt-0.5" title="Total Chargeable Nights">
                            {guestStatsMap[guest.id] ? (stats.chargeableNights || stats.actualStayedNights) : ((guest as any).totalNights || 0)} chargeable
                          </div>
                        )}
                      </div>
                      <div className="bg-zinc-950 p-2 rounded-lg border border-zinc-800/50 flex flex-col justify-center">
                        <div className="text-[7px] text-zinc-500 font-bold uppercase tracking-widest mb-0.5">Total Spent</div>
                        <div className="text-sm font-bold text-blue-500 shrink-0">{formatCurrency(totalSpentVal, currency, exchangeRate)}</div>
                        {stats.totalRevenueVal !== undefined && (
                          <div className="text-[7px] text-zinc-500 font-medium truncate mt-0.5" title={`Total Charges: ${formatCurrency(stats.totalRevenueVal, currency, exchangeRate)}${stats.totalDiscountsVal ? ` | Discount: -${formatCurrency(stats.totalDiscountsVal, currency, exchangeRate)}` : ''}`}>
                            Rev: {formatCurrency(stats.totalRevenueVal, currency, exchangeRate)}
                            {stats.totalDiscountsVal ? (
                              <span className="text-emerald-400 font-semibold"> • Disc: -{formatCurrency(stats.totalDiscountsVal, currency, exchangeRate)}</span>
                            ) : null}
                          </div>
                        )}
                      </div>
                      <div className={cn(
                        "p-2 rounded-lg border flex flex-col justify-center transition-all",
                        getGuestLiveBalance(guest) > 0.01 
                          ? "bg-red-500/10 dark:bg-red-950/30 border-red-500/35 dark:border-red-500/40" 
                          : getGuestLiveBalance(guest) < -0.01 
                            ? "bg-emerald-500/10 dark:bg-emerald-950/30 border-emerald-500/30" 
                            : "bg-zinc-950 border-zinc-800/50"
                      )}>
                        <div className="text-[7px] text-zinc-500 font-bold uppercase tracking-widest mb-0.5">
                          {getGuestLiveBalance(guest) > 0.01 
                            ? "Outstanding Debt" 
                            : getGuestLiveBalance(guest) < -0.01 
                              ? "Credit Balance" 
                              : "Outstanding Balance"}
                        </div>
                        <div className={cn(
                          "text-sm font-extrabold",
                          getGuestLiveBalance(guest) > 0.01 
                            ? "text-red-400" 
                            : getGuestLiveBalance(guest) < -0.01 
                              ? "text-emerald-400" 
                              : "text-zinc-500"
                        )}>
                          {formatCurrency(Math.abs(getGuestLiveBalance(guest)), currency, exchangeRate)}
                        </div>
                      </div>
                    </div>

                    {guest.preferences && guest.preferences.length > 0 && (
                      <div className="mt-3 pt-2 border-t border-zinc-800/50">
                        <div className="flex flex-wrap gap-1">
                          {guest.preferences.slice(0, 3).map(pref => (
                            <span key={pref} className="px-1.5 py-0.5 bg-blue-500/5 text-blue-400 rounded text-[8px] border border-blue-500/10">
                              {pref}
                            </span>
                          ))}
                          {guest.preferences.length > 3 && (
                            <span className="text-[8px] text-zinc-600 font-bold ml-1">+{guest.preferences.length - 3}</span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="px-4 py-2 bg-zinc-950 border-t border-zinc-800 flex items-center justify-between">
                    <div className="text-[8px] text-zinc-600 font-bold uppercase tracking-widest">
                      Last: {guest.lastStay ? safeDateFormat(guest.lastStay, 'MMM d, yy') : 'Never'}
                    </div>
                    <ChevronRight size={12} className="text-zinc-800" />
                  </div>
                </motion.div>
              );
            })
          )}
        </AnimatePresence>
      </div>

      {/* Guest Cards Pagination */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden mt-4">
        <Pagination
          currentPage={guestPage}
          totalItems={filteredGuests.length}
          pageSize={guestPageSize}
          onPageChange={setGuestPage}
          onPageSizeChange={setGuestPageSize}
          pageSizeOptions={[12, 24, 48, 96]}
          itemLabel="guests"
        />
      </div>
      </>
    )}

    {/* Guest History Dedicated Tab */}
    {mainTab === 'history' && (
      <div className="space-y-6">
        {/* Guest Lookup Bar */}
        <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4 sm:p-6 shadow-md">
          <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-4">
            <div className="relative flex-1">
              <label className="text-[10px] font-bold text-zinc-400 uppercase tracking-widest block mb-1.5">
                Guest Lookup (Search by Email or Phone Number)
              </label>
              <div className="relative">
                <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 text-zinc-500" size={16} />
                <input
                  type="text"
                  placeholder="Enter guest email (e.g. guest@example.com) or phone number (e.g. +234...)..."
                  value={historyLookupQuery}
                  onChange={(e) => setHistoryLookupQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && historySearchResults.length > 0) {
                      setSelectedHistoryGuestId(historySearchResults[0].id);
                      setHistoryLookupQuery('');
                    }
                  }}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-xl pl-10 pr-24 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500/50 shadow-inner"
                />
                {historyLookupQuery && (
                  <button
                    type="button"
                    onClick={() => setHistoryLookupQuery('')}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-200 text-xs px-2 py-1 rounded bg-zinc-800"
                  >
                    Clear
                  </button>
                )}
              </div>

              {/* Auto-suggest dropdown when typing query */}
              {historyLookupQuery.trim() && historySearchResults.length > 0 && (
                <div className="absolute z-30 left-0 right-0 mt-2 bg-zinc-950 border border-zinc-800 rounded-xl shadow-2xl overflow-hidden max-h-72 overflow-y-auto">
                  <div className="p-2.5 text-[10px] uppercase tracking-wider font-bold text-zinc-500 border-b border-zinc-800/80 bg-zinc-900/60 flex items-center justify-between">
                    <span>Matching Guests ({historySearchResults.length})</span>
                    <span className="text-[9px] text-zinc-400">Click to view complete history</span>
                  </div>
                  {historySearchResults.map(g => (
                    <button
                      key={g.id}
                      type="button"
                      onClick={() => {
                        setSelectedHistoryGuestId(g.id);
                        setHistoryLookupQuery('');
                      }}
                      className="w-full px-4 py-3 flex items-center justify-between text-left hover:bg-zinc-900 transition-colors border-b border-zinc-900/60 last:border-b-0"
                    >
                      <div className="flex items-center gap-3">
                        <div className="w-8 h-8 rounded-full bg-zinc-800 flex items-center justify-center text-emerald-400 font-bold text-xs border border-zinc-700">
                          {g.name.charAt(0)}
                        </div>
                        <div>
                          <div className="text-sm font-bold text-zinc-100 flex items-center gap-2">
                            <span>{g.name}</span>
                            {g.tags?.includes('VIP') && (
                              <span className="px-1.5 py-0.5 rounded text-[8px] bg-amber-500/10 text-amber-400 border border-amber-500/20 font-bold">
                                VIP
                              </span>
                            )}
                            {g.corporateId && (
                              <span className="px-1.5 py-0.5 rounded text-[8px] bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-bold">
                                Corporate
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-400 mt-0.5">
                            <span className="flex items-center gap-1">
                              <Mail size={11} className="text-zinc-500" />
                              {g.email || 'No email'}
                            </span>
                            <span className="flex items-center gap-1">
                              <Phone size={11} className="text-zinc-500" />
                              {g.phone || 'No phone'}
                            </span>
                          </div>
                        </div>
                      </div>
                      <span className="text-xs font-semibold text-emerald-400 bg-emerald-500/10 px-3 py-1.5 rounded-lg border border-emerald-500/20">
                        Select →
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Active Guest Info or Quick Pick List */}
            {selectedHistoryGuest ? (
              <div className="flex flex-col sm:flex-row items-start sm:items-center gap-2 pt-2 md:pt-5">
                <span className="text-xs text-zinc-400">
                  Active Guest: <strong className="text-emerald-400">{selectedHistoryGuest.name}</strong>
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedHistoryGuestId(null)}
                  className="text-xs bg-zinc-800 hover:bg-zinc-700 text-zinc-200 px-3 py-1.5 rounded-xl border border-zinc-700 transition-colors"
                >
                  Select Another Guest
                </button>
              </div>
            ) : (
              <div className="pt-2 md:pt-5">
                <span className="text-[10px] uppercase tracking-wider text-zinc-500 font-bold block mb-1">
                  Quick Pick From Recent
                </span>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {guests.slice(0, 4).map(g => (
                    <button
                      key={g.id}
                      type="button"
                      onClick={() => setSelectedHistoryGuestId(g.id)}
                      className="text-xs bg-zinc-950 hover:bg-zinc-800 text-zinc-300 px-2.5 py-1 rounded-lg border border-zinc-800 transition-colors"
                    >
                      {g.name.split(' ')[0]}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {selectedHistoryGuest ? (
          <>
            {/* Guest Profile Header Card */}
            <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-5 sm:p-6 shadow-md">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="flex items-start sm:items-center gap-4">
                  <div className="w-14 h-14 bg-zinc-800 rounded-2xl flex items-center justify-center text-emerald-400 font-extrabold text-2xl border border-zinc-700 shadow-inner">
                    {selectedHistoryGuest.name.charAt(0)}
                  </div>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-lg sm:text-xl font-bold text-zinc-50">{selectedHistoryGuest.name}</h2>
                      {(selectedHistoryGuest.tags || []).map(tag => (
                        <span
                          key={tag}
                          className={cn(
                            "px-2 py-0.5 rounded-md text-[9px] font-black uppercase tracking-wider",
                            tag === 'VIP' ? "bg-amber-500/10 text-amber-400 border border-amber-500/30" : "bg-zinc-800 text-zinc-400"
                          )}
                        >
                          {tag}
                        </span>
                      ))}
                      {selectedHistoryGuest.corporateId && (
                        <span className="px-2 py-0.5 rounded-md text-[9px] font-black uppercase tracking-wider bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 flex items-center gap-1">
                          <Building2 size={10} />
                          {corporateAccounts.find(c => c.id === selectedHistoryGuest.corporateId)?.name || 'Corporate Account'}
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-y-1 gap-x-4 text-xs text-zinc-400 mt-2">
                      <span className="flex items-center gap-1.5">
                        <Mail size={13} className="text-zinc-500 shrink-0" />
                        <span className="truncate">{selectedHistoryGuest.email || 'No email registered'}</span>
                      </span>
                      <span className="flex items-center gap-1.5">
                        <Phone size={13} className="text-zinc-500 shrink-0" />
                        <span>{selectedHistoryGuest.phone || 'No phone registered'}</span>
                      </span>
                      {selectedHistoryGuest.address && (
                        <span className="flex items-center gap-1.5">
                          <MapPin size={13} className="text-zinc-500 shrink-0" />
                          <span className="truncate">{selectedHistoryGuest.address}</span>
                        </span>
                      )}
                      {selectedHistoryGuest.idNumber && (
                        <span className="flex items-center gap-1.5">
                          <CreditCard size={13} className="text-zinc-500 shrink-0" />
                          <span>{selectedHistoryGuest.idType || 'ID'}: {selectedHistoryGuest.idNumber}</span>
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Edit profile & Account Deposit wallet shortcuts */}
                <div className="flex items-center gap-2 self-start lg:self-center flex-wrap">
                  <button
                    type="button"
                    onClick={() => setDepositModalGuest(selectedHistoryGuest)}
                    className="px-3 py-1.5 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 rounded-xl text-xs font-bold flex items-center gap-1.5 border border-emerald-500/35 transition-colors"
                  >
                    <Wallet size={12} />
                    <span>
                      Account Deposit{(selectedHistoryGuest.depositBalance || 0) > 0.01
                        ? ` (${formatCurrency(selectedHistoryGuest.depositBalance || 0, currency, exchangeRate)})`
                        : ' / Wallet'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingGuest(selectedHistoryGuest);
                      setNewGuest({
                        name: selectedHistoryGuest.name,
                        email: selectedHistoryGuest.email,
                        phone: selectedHistoryGuest.phone,
                        idType: selectedHistoryGuest.idType || 'Passport',
                        idNumber: selectedHistoryGuest.idNumber || '',
                        address: selectedHistoryGuest.address || '',
                        notes: selectedHistoryGuest.notes || '',
                        tags: selectedHistoryGuest.tags || [],
                        preferences: selectedHistoryGuest.preferences || [],
                        ledgerBalance: selectedHistoryGuest.ledgerBalance || 0,
                        corporateId: selectedHistoryGuest.corporateId || '',
                        totalStays: selectedHistoryGuest.totalStays || 0,
                        totalSpent: selectedHistoryGuest.totalSpent || 0,
                        bookingSource: selectedHistoryGuest.bookingSource || (selectedHistoryGuest as any).preferredBookingSource || 'Walk-in'
                      });
                      setShowAddModal(true);
                    }}
                    className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-xl text-xs font-semibold flex items-center gap-1.5 border border-zinc-700 transition-colors"
                  >
                    <Edit2 size={12} />
                    <span>Edit Profile</span>
                  </button>
                </div>
              </div>

              {/* Preferences chips if any */}
              {selectedHistoryGuest.preferences && selectedHistoryGuest.preferences.length > 0 && (
                <div className="mt-4 pt-3 border-t border-zinc-800/80 flex items-center gap-2 flex-wrap">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Preferences:</span>
                  {selectedHistoryGuest.preferences.map(pref => (
                    <span key={pref} className="px-2 py-0.5 bg-blue-500/10 text-blue-400 rounded-md text-xs font-medium border border-blue-500/20">
                      {pref}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Financial & Stay KPI Metric Cards */}
            {(() => {
              const stats = guestStatsMap[selectedHistoryGuest.id] || {
                visitsCount: 0,
                calculatedDays: 0,
                bookingNights: 0,
                overstayNights: 0,
                actualStayedNights: 0,
                chargeableNights: 0,
                totalSpentVal: 0,
                totalRevenueVal: 0,
                totalDiscountsVal: 0,
                outstandingDebtVal: 0
              };
              const liveBalance = getGuestLiveBalance(selectedHistoryGuest);
              const isDebt = liveBalance > 0.01;
              const isCredit = liveBalance < -0.01;

              return (
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
                  <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl shadow-md">
                    <div className="flex items-center justify-between mb-2">
                      <div className="p-1.5 bg-blue-500/10 rounded-lg text-blue-400">
                        <DollarSign size={16} />
                      </div>
                      <div className="text-[8px] font-bold text-zinc-500 uppercase tracking-widest">Payments</div>
                    </div>
                    <div className="text-zinc-400 text-[9px] font-bold uppercase tracking-widest mb-0.5">Total Spend Collected</div>
                    <div className="text-lg sm:text-xl font-bold text-blue-400 font-mono tracking-tight">
                      {formatCurrency(stats.totalSpentVal, currency, exchangeRate)}
                    </div>
                    <div className="text-[9px] text-zinc-500 mt-1">Net payments received across all stays</div>
                  </div>

                  <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl shadow-md">
                    <div className="flex items-center justify-between mb-2">
                      <div className="p-1.5 bg-emerald-500/10 rounded-lg text-emerald-400">
                        <TrendingUp size={16} />
                      </div>
                      <div className="text-[8px] font-bold text-zinc-500 uppercase tracking-widest">Charges</div>
                    </div>
                    <div className="text-zinc-400 text-[9px] font-bold uppercase tracking-widest mb-0.5">Total Revenue Generated</div>
                    <div className="text-lg sm:text-xl font-bold text-emerald-400 font-mono tracking-tight">
                      {formatCurrency(stats.totalRevenueVal, currency, exchangeRate)}
                    </div>
                    <div className="text-[9px] text-zinc-500 mt-1">Room, F&B, services & taxes</div>
                  </div>

                  <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl shadow-md">
                    <div className="flex items-center justify-between mb-2">
                      <div className="p-1.5 bg-amber-500/10 rounded-lg text-amber-400">
                        <Clock size={16} />
                      </div>
                      <div className="text-[8px] font-bold text-zinc-500 uppercase tracking-widest">Stay Activity</div>
                    </div>
                    <div className="text-zinc-400 text-[9px] font-bold uppercase tracking-widest mb-0.5">Total Stays & Nights</div>
                    <div className="text-lg sm:text-xl font-bold text-zinc-50 font-mono tracking-tight">
                      {stats.visitsCount} <span className="text-xs text-zinc-400 font-sans font-medium">stays</span> ({stats.bookingNights} <span className="text-xs text-zinc-400 font-sans font-medium">nights</span>)
                    </div>
                    <div className="text-[9px] text-zinc-500 mt-1">
                      {stats.overstayNights > 0 ? `Includes +${stats.overstayNights} overstay nights` : 'Standard booked duration'}
                    </div>
                  </div>

                  <div className={cn(
                    "p-4 rounded-xl border shadow-md",
                    isDebt ? "bg-red-500/10 dark:bg-red-950/20 border-red-500/40" : isCredit ? "bg-emerald-500/10 dark:bg-emerald-950/20 border-emerald-500/40" : "bg-zinc-900 border-zinc-800"
                  )}>
                    <div className="flex items-center justify-between mb-2">
                      <div className={cn(
                        "p-1.5 rounded-lg",
                        isDebt ? "bg-red-500/10 text-red-400" : isCredit ? "bg-emerald-500/10 text-emerald-400" : "bg-zinc-800 text-zinc-400"
                      )}>
                        <CreditCard size={16} />
                      </div>
                      <div className={cn(
                        "text-[8px] font-bold uppercase tracking-widest",
                        isDebt ? "text-red-400" : isCredit ? "text-emerald-400" : "text-zinc-500"
                      )}>
                        {isDebt ? "Action Required" : isCredit ? "Prepaid" : "Settled"}
                      </div>
                    </div>
                    <div className="text-zinc-400 text-[9px] font-bold uppercase tracking-widest mb-0.5">
                      {isDebt ? "Outstanding Debt Due" : isCredit ? "Credit / Prepayment" : "Account Balance"}
                    </div>
                    <div className={cn(
                      "text-lg sm:text-xl font-bold font-mono tracking-tight",
                      isDebt ? "text-red-400" : isCredit ? "text-emerald-400" : "text-zinc-400"
                    )}>
                      {formatCurrency(Math.abs(liveBalance), currency, exchangeRate)}
                    </div>
                    <div className="text-[9px] text-zinc-500 mt-1">
                      {isDebt ? "Unsettled charges on guest folio" : isCredit ? "Available credit towards future stays" : "Fully balanced account"}
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* Additive Guest Loyalty & Rewards Panel */}
            {hotel && userCanViewLoyalty && (
              <GuestLoyaltyPanel
                hotel={hotel}
                profile={profile}
                customRoles={customRoles}
                guest={selectedHistoryGuest}
                account={loyaltyAccountsMap[selectedHistoryGuest.id] || null}
                guestTransactions={loyaltyTransactions.filter(
                  (tx) => tx.guestId === selectedHistoryGuest.id
                )}
                guestReservations={selectedGuestReservations}
                allLedgerEntries={allLedgerEntries}
                currency={currency}
                exchangeRate={exchangeRate}
                onOpenManageModal={(g, action = 'manual_award') =>
                  setManageLoyaltyModal({ isOpen: true, guest: g, action })
                }
              />
            )}

            {/* Previous Bookings & Feedback Notes Sections */}
            <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
              {/* Previous Bookings Table (2 Columns) */}
              <div className="xl:col-span-2 bg-zinc-900 border border-zinc-800 rounded-2xl p-5 sm:p-6 shadow-md flex flex-col">
                <div className="flex items-center justify-between mb-4 pb-3 border-b border-zinc-800">
                  <div>
                    <h3 className="text-base font-bold text-zinc-100 flex items-center gap-2">
                      <Calendar size={16} className="text-emerald-400" />
                      Previous Bookings
                    </h3>
                    <p className="text-xs text-zinc-400">All historical and active reservations for this guest</p>
                  </div>
                  <span className="text-xs font-bold text-zinc-400 bg-zinc-800 px-2.5 py-1 rounded-lg border border-zinc-700">
                    {selectedGuestReservations.length} total
                  </span>
                </div>

                {selectedGuestReservations.length === 0 ? (
                  <div className="py-12 text-center text-zinc-500 bg-zinc-950/40 rounded-xl border border-dashed border-zinc-800/80 my-auto">
                    <Calendar size={36} className="mx-auto text-zinc-600 mb-2" />
                    <p className="text-sm">No reservations found linked to this guest's email or phone number</p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-zinc-800 text-[10px] font-bold text-zinc-400 uppercase tracking-wider">
                          <th className="pb-3 pr-4">Room & Type</th>
                          <th className="pb-3 px-3">Stay Dates</th>
                          <th className="pb-3 px-3">Nights</th>
                          <th className="pb-3 px-3">Status</th>
                          <th className="pb-3 px-3">Payment</th>
                          <th className="pb-3 px-3 text-right">Total</th>
                          <th className="pb-3 pl-3 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-800/60">
                        {selectedGuestReservations.map((res) => {
                          const nights = calculateStayDuration(res.checkIn, res.checkOut).chargeableNights || res.nights || 1;
                          const isPaid = res.paymentStatus === 'paid';
                          const isPartial = res.paymentStatus === 'partial';

                          return (
                            <tr key={res.id} className="hover:bg-zinc-800/40 transition-colors">
                              <td className="py-3 pr-4">
                                <div className="font-bold text-zinc-100">Room {res.roomNumber || 'N/A'}</div>
                                <div className="text-[10px] text-zinc-400">{(res as any).roomType || 'Standard'}</div>
                              </td>
                              <td className="py-3 px-3">
                                <div className="text-zinc-200 font-medium">
                                  {safeDateFormat(res.checkIn, 'MMM d, yyyy')}
                                </div>
                                <div className="text-[10px] text-zinc-500">
                                  to {safeDateFormat(res.checkOut, 'MMM d, yyyy')}
                                </div>
                              </td>
                              <td className="py-3 px-3">
                                <span className="font-semibold text-zinc-300">{nights}</span>
                                <span className="text-[10px] text-zinc-500 ml-1">n</span>
                              </td>
                              <td className="py-3 px-3">
                                <span className={cn(
                                  "px-2 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider",
                                  res.status === 'checked_in' ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20" :
                                  res.status === 'checked_out' ? "bg-zinc-800 text-zinc-400" :
                                  res.status === 'cancelled' ? "bg-red-500/10 text-red-400 border border-red-500/20" :
                                  res.status === 'no_show' ? "bg-amber-500/10 text-amber-400 border border-amber-500/20" :
                                  "bg-blue-500/10 text-blue-400 border border-blue-500/20"
                                  )}>
                                  {res.status ? res.status.replace('_', ' ') : 'confirmed'}
                                </span>
                              </td>
                              <td className="py-3 px-3">
                                <span className={cn(
                                  "px-2 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider",
                                  isPaid ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20" :
                                  isPartial ? "bg-amber-500/10 text-amber-400 border border-amber-500/20" :
                                  "bg-zinc-800 text-zinc-400"
                                )}>
                                  {res.paymentStatus || 'unpaid'}
                                </span>
                              </td>
                              <td className="py-3 px-3 text-right font-mono font-bold text-zinc-200">
                                {formatCurrency(res.totalAmount || 0, currency, exchangeRate)}
                              </td>
                              <td className="py-3 pl-3 text-right">
                                <div className="flex items-center justify-end gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => setShowFolio(res)}
                                    className="px-2.5 py-1 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded-lg text-[10px] font-bold border border-zinc-700 transition-colors"
                                    title="View Full Folio"
                                  >
                                    Folio
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setShowReceipt({ res, type: 'comprehensive' })}
                                    className="p-1 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-lg border border-zinc-700 transition-colors"
                                    title="Print Receipt"
                                  >
                                    <Receipt size={13} />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Feedback Notes & Operational Remarks (1 Column) */}
              <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-5 sm:p-6 shadow-md flex flex-col space-y-4">
                <div className="pb-3 border-b border-zinc-800">
                  <h3 className="text-base font-bold text-zinc-100 flex items-center gap-2">
                    <MessageSquare size={16} className="text-blue-400" />
                    Feedback Notes & Remarks
                  </h3>
                  <p className="text-xs text-zinc-400">Record guest feedback, preferences, or operational incidents</p>
                </div>

                {/* Add Feedback Note Form */}
                <form onSubmit={handleAddFeedbackNote} className="bg-zinc-950/70 border border-zinc-800/80 rounded-xl p-3.5 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">Add New Note</span>
                    {/* Star Rating Selector */}
                    <div className="flex items-center gap-1">
                      {[1, 2, 3, 4, 5].map((star) => (
                        <button
                          key={star}
                          type="button"
                          onClick={() => setFeedbackRating(star)}
                          className="p-0.5 hover:scale-110 transition-transform"
                        >
                          <Star
                            size={14}
                            className={cn(
                              star <= feedbackRating ? "text-amber-400 fill-amber-400" : "text-zinc-600"
                            )}
                          />
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {(['feedback', 'preference', 'praise', 'complaint', 'general'] as const).map(cat => (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => setFeedbackCategory(cat)}
                        className={cn(
                          "px-2 py-0.5 rounded text-[10px] font-bold capitalize transition-colors border",
                          feedbackCategory === cat
                            ? cat === 'complaint'
                              ? "bg-red-500/20 text-red-300 border-red-500/40"
                              : cat === 'praise'
                              ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                              : cat === 'preference'
                              ? "bg-purple-500/20 text-purple-300 border-purple-500/40"
                              : "bg-blue-500/20 text-blue-300 border-blue-500/40"
                            : "bg-zinc-900 text-zinc-400 border-zinc-800 hover:bg-zinc-800"
                        )}
                      >
                        {cat}
                      </button>
                    ))}
                  </div>

                  <textarea
                    rows={3}
                    value={feedbackNoteText}
                    onChange={(e) => setFeedbackNoteText(e.target.value)}
                    placeholder="Write guest remarks (e.g. requested quiet room, complimented breakfast, reported AC issue...)"
                    className="w-full bg-zinc-900 border border-zinc-800 rounded-lg p-2.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500/50 resize-none"
                  />

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={isSavingFeedback || !feedbackNoteText.trim()}
                      className="px-3 py-1.5 bg-emerald-500 hover:bg-emerald-600 disabled:opacity-40 text-black text-xs font-bold rounded-lg flex items-center gap-1.5 transition-all shadow-sm"
                    >
                      {isSavingFeedback ? (
                        <>
                          <span className="w-3 h-3 border-2 border-black border-t-transparent rounded-full animate-spin" />
                          <span>Saving...</span>
                        </>
                      ) : (
                        <>
                          <Send size={12} />
                          <span>Save Note</span>
                        </>
                      )}
                    </button>
                  </div>
                </form>

                {/* Feedback Notes List */}
                <div className="space-y-2.5 max-h-96 overflow-y-auto pr-1">
                  {(!selectedHistoryGuest.feedbackNotes || selectedHistoryGuest.feedbackNotes.length === 0) ? (
                    <div className="py-8 text-center text-zinc-500 bg-zinc-950/40 rounded-xl border border-dashed border-zinc-800/80">
                      <MessageSquare size={28} className="mx-auto text-zinc-600 mb-1.5" />
                      <p className="text-xs">No feedback notes logged yet for this guest</p>
                    </div>
                  ) : (
                    selectedHistoryGuest.feedbackNotes.map((note) => (
                      <div key={note.id} className="bg-zinc-950/60 border border-zinc-800 rounded-xl p-3 space-y-1.5">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2">
                            <span className={cn(
                              "px-1.5 py-0.5 rounded text-[8px] font-bold uppercase tracking-wider border",
                              note.category === 'complaint' ? "bg-red-500/10 text-red-400 border-red-500/20" :
                              note.category === 'praise' ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20" :
                              note.category === 'preference' ? "bg-purple-500/10 text-purple-400 border-purple-500/20" :
                              "bg-blue-500/10 text-blue-400 border-blue-500/20"
                            )}>
                              {note.category || 'Feedback'}
                            </span>
                            {note.rating && (
                              <div className="flex items-center gap-0.5">
                                {Array.from({ length: note.rating }).map((_, i) => (
                                  <Star key={i} size={10} className="text-amber-400 fill-amber-400" />
                                ))}
                              </div>
                            )}
                          </div>
                          <span className="text-[10px] text-zinc-500">
                            {safeDateFormat(note.timestamp, 'MMM d, yyyy h:mm a')}
                          </span>
                        </div>
                        <p className="text-xs text-zinc-200 leading-relaxed">{note.note}</p>
                        <div className="text-[9px] text-zinc-500 pt-0.5 border-t border-zinc-900 flex items-center justify-between">
                          <span>By: <strong className="text-zinc-400">{note.authorName}</strong></span>
                          {note.authorRole && <span className="capitalize">{note.authorRole}</span>}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </>
        ) : (
          /* Empty selection state */
          <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-12 text-center shadow-md">
            <div className="w-16 h-16 rounded-full bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400 mx-auto mb-4">
              <Search size={28} />
            </div>
            <h3 className="text-lg font-bold text-zinc-100 mb-1">Select a Guest to View History</h3>
            <p className="text-xs text-zinc-400 max-w-md mx-auto mb-6">
              Type an email or phone number in the search bar above to look up their previous bookings, total spend, and feedback notes.
            </p>
            <div className="flex flex-wrap justify-center gap-2 max-w-lg mx-auto">
              {guests.slice(0, 6).map(g => (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => setSelectedHistoryGuestId(g.id)}
                  className="flex items-center gap-2 bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 px-3 py-2 rounded-xl text-xs text-zinc-300 transition-colors"
                >
                  <div className="w-5 h-5 rounded-full bg-zinc-800 text-emerald-400 font-bold text-[10px] flex items-center justify-center">
                    {g.name.charAt(0)}
                  </div>
                  <span>{g.name}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    )}

    {mainTab === 'loyalty' && hotel && userCanViewLoyalty && (
      <LoyaltyHistoryView
        hotel={hotel}
        profile={profile}
        customRoles={customRoles}
        guests={guests}
        loyaltyAccounts={loyaltyAccounts}
        loyaltyTransactions={loyaltyTransactions}
        allReservations={allReservations}
        allLedgerEntries={allLedgerEntries}
        currency={currency}
        exchangeRate={exchangeRate}
        onOpenManageModal={(g = null, action = 'manual_award') =>
          setManageLoyaltyModal({ isOpen: true, guest: g, action })
        }
        onSelectGuest={(g) => {
          setSelectedHistoryGuestId(g.id);
          setMainTab('history');
        }}
      />
    )}

      {/* History Modal */}
      {viewingHistory && (
        <div 
          className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 overflow-y-auto p-2 sm:p-4 overscroll-contain"
          onClick={(e) => {
            if (e.target === e.currentTarget) setViewingHistory(null);
          }}
        >
          <div className="min-h-full flex items-center justify-center py-2 sm:py-6">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 15 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              className="bg-zinc-900 border border-zinc-800 rounded-2xl sm:rounded-3xl w-full max-w-2xl overflow-hidden flex flex-col max-h-[85vh] sm:max-h-[90vh] shadow-2xl min-h-0 relative my-auto"
            >
              <div className="p-4 sm:p-6 border-b border-zinc-800 flex items-center justify-between shrink-0 bg-zinc-900 sticky top-0 z-10">
              <div>
                <h2 className="text-xl font-bold text-zinc-50">Stay History</h2>
                <div className="flex items-center gap-2">
                  <p className="text-sm text-zinc-500">{viewingHistory.name}</p>
                  <a 
                    href={`mailto:${viewingHistory.email}?subject=Message for ${viewingHistory.name}`}
                    className="p-1 px-2 bg-blue-500/10 text-blue-500 rounded-lg text-[10px] font-bold hover:bg-blue-500/20 flex items-center gap-1 transition-all"
                  >
                    <Mail size={10} />
                    Email Guest
                  </a>
                </div>
              </div>
              <button 
                onClick={() => setViewingHistory(null)}
                className="p-2 text-zinc-500 hover:text-zinc-50 transition-colors"
              >
                <XCircle size={24} />
              </button>
            </div>
            
            <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
              {(() => {
                const guestRes = allReservations.filter(r => r.guestId === viewingHistory.id || (viewingHistory.email && r.guestEmail === viewingHistory.email));
                const completedCount = guestRes.filter(r => r.status === 'checked_out').length;
                const activeCount = guestRes.filter(r => r.status === 'checked_in').length;
                const cancelledCount = guestRes.filter(r => r.status === 'cancelled').length;
                const noshowCount = guestRes.filter(r => r.status === 'no_show').length;
                const visitsCount = completedCount + activeCount;
                
                const activeHistoryLedger = guestLedger.length > 0 ? guestLedger : allLedgerEntries;
                const pos = calculateGuestFinancialPosition(viewingHistory, guestRes, hotelWithCatalog, activeHistoryLedger);
                const totalSpentVal = Math.max(0, pos.totalPayments - pos.totalRefunds);
                const totalRevenueVal = guestRes.length > 0
                  ? computeGuestTaxAwareStats(viewingHistory, guestRes, activeHistoryLedger).totalCharges
                  : pos.totalCharges;

                return (
                  <>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
                      <div className="bg-zinc-950 p-3 rounded-xl border border-zinc-800">
                        <div className="text-[8px] font-bold text-zinc-500 uppercase mb-0.5">Total Visits</div>
                        <div className="text-lg font-bold text-zinc-50 leading-tight">
                          {visitsCount}
                        </div>
                      </div>
                      <div className="bg-zinc-950 p-3 rounded-xl border border-zinc-800">
                        <div className="text-[8px] font-bold text-zinc-500 uppercase mb-0.5">Total Spent (Paid)</div>
                        <div className="text-lg font-bold text-blue-500 leading-tight">
                          {formatCurrency(totalSpentVal, currency, exchangeRate)}
                        </div>
                      </div>
                      <div className="bg-zinc-950 p-3 rounded-xl border border-zinc-800">
                        <div className="text-[8px] font-bold text-zinc-500 uppercase mb-0.5">Revenue Generated</div>
                        <div className="text-lg font-bold text-emerald-500 leading-tight">
                          {formatCurrency(totalRevenueVal, currency, exchangeRate)}
                        </div>
                      </div>
                      <div className="bg-zinc-950 p-3 rounded-xl border border-zinc-800">
                        <div className="text-[8px] font-bold text-zinc-500 uppercase mb-0.5">
                          {getGuestLiveBalance(viewingHistory) > 0.01 
                            ? "Outstanding Debt" 
                            : getGuestLiveBalance(viewingHistory) < -0.01 
                              ? "Credit Balance" 
                              : "Account Balance"}
                        </div>
                        <div className={cn(
                          "text-lg font-bold leading-tight",
                          getGuestLiveBalance(viewingHistory) > 0.01 
                            ? "text-red-500" 
                            : getGuestLiveBalance(viewingHistory) < -0.01 
                              ? "text-emerald-500" 
                              : "text-zinc-500"
                        )}>
                          {formatCurrency(Math.abs(getGuestLiveBalance(viewingHistory)), currency, exchangeRate)}
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-5 gap-2 px-1 text-center">
                      <div className="bg-zinc-950/60 p-2 rounded-xl border border-zinc-800">
                        <div className="text-[7px] font-black text-zinc-500 uppercase tracking-widest mb-0.5">Visits</div>
                        <div className="text-xs font-bold text-zinc-100">{visitsCount}</div>
                      </div>
                      <div className="bg-zinc-950/60 p-2 rounded-xl border border-zinc-800">
                        <div className="text-[7px] font-black text-emerald-500 uppercase tracking-widest mb-0.5">Completed</div>
                        <div className="text-xs font-bold text-emerald-500">{completedCount}</div>
                      </div>
                      <div className="bg-zinc-950/60 p-2 rounded-xl border border-zinc-800">
                        <div className="text-[7px] font-black text-blue-400 uppercase tracking-widest mb-0.5">Active</div>
                        <div className="text-xs font-bold text-blue-400">{activeCount}</div>
                      </div>
                      <div className="bg-zinc-950/60 p-2 rounded-xl border border-zinc-800">
                        <div className="text-[7px] font-black text-rose-500 uppercase tracking-widest mb-0.5">Cancelled</div>
                        <div className="text-xs font-bold text-rose-500">{cancelledCount}</div>
                      </div>
                      <div className="bg-zinc-950/60 p-2 rounded-xl border border-zinc-800">
                        <div className="text-[7px] font-black text-amber-500 uppercase tracking-widest mb-0.5">No-Show</div>
                        <div className="text-xs font-bold text-amber-500">{noshowCount}</div>
                      </div>
                    </div>

                    <div className="grid grid-cols-4 gap-2 px-1 text-center bg-zinc-950/60 p-2.5 rounded-xl border border-zinc-800">
                      <div>
                        <div className="text-[7px] font-bold text-zinc-500 uppercase tracking-widest mb-0.5">Actual Stayed</div>
                        <div className="text-xs font-bold text-zinc-100">{pos.actualStayedNights} nights</div>
                      </div>
                      <div>
                        <div className="text-[7px] font-bold text-blue-400 uppercase tracking-widest mb-0.5">Booking Nights</div>
                        <div className="text-xs font-bold text-blue-400">{pos.bookingNights} nights</div>
                      </div>
                      <div>
                        <div className="text-[7px] font-bold text-red-400 uppercase tracking-widest mb-0.5">Overstay Nights</div>
                        <div className="text-xs font-bold text-red-400">{pos.overstayNights > 0 ? `+${pos.overstayNights}` : '0'} nights</div>
                      </div>
                      <div>
                        <div className="text-[7px] font-bold text-amber-400 uppercase tracking-widest mb-0.5">Chargeable Nights</div>
                        <div className="text-xs font-bold text-amber-400">{pos.chargeableNights} nights</div>
                      </div>
                    </div>
                  </>
                );
              })()}

              {/* Tabs */}
              <div className="flex gap-2 p-1 bg-zinc-950 rounded-lg border border-zinc-800 mb-4">
                <button
                  onClick={() => setHistoryTab('reservations')}
                  className={cn(
                    "flex-1 py-1.5 rounded-md text-[10px] font-bold transition-all",
                    historyTab === 'reservations' ? "bg-zinc-800 text-zinc-50" : "text-zinc-500 hover:text-zinc-400"
                  )}
                >
                  Reservations
                </button>
                <button
                  onClick={() => setHistoryTab('ledger')}
                  className={cn(
                    "flex-1 py-1.5 rounded-md text-[10px] font-bold transition-all",
                    historyTab === 'ledger' ? "bg-zinc-800 text-zinc-50" : "text-zinc-500 hover:text-zinc-400"
                  )}
                >
                  Account Ledger
                </button>
                {userCanViewLoyalty && hotel && (
                  <button
                    onClick={() => setHistoryTab('loyalty')}
                    className={cn(
                      "flex-1 py-1.5 rounded-md text-[10px] font-bold transition-all flex items-center justify-center gap-1.5",
                      historyTab === 'loyalty'
                        ? "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                        : "text-zinc-500 hover:text-amber-300"
                    )}
                  >
                    <Award size={12} />
                    <span>Loyalty &amp; Rewards</span>
                  </button>
                )}
              </div>

              {historyTab === 'loyalty' && userCanViewLoyalty && hotel ? (
                <GuestLoyaltyPanel
                  hotel={hotel}
                  profile={profile}
                  customRoles={customRoles}
                  guest={viewingHistory}
                  account={loyaltyAccountsMap[viewingHistory.id] || null}
                  guestTransactions={loyaltyTransactions.filter(
                    (tx) => tx.guestId === viewingHistory.id
                  )}
                  guestReservations={allReservations.filter(
                    (r) =>
                      r.guestId === viewingHistory.id ||
                      (viewingHistory.email && r.guestEmail === viewingHistory.email)
                  )}
                  allLedgerEntries={allLedgerEntries}
                  currency={currency}
                  exchangeRate={exchangeRate}
                  onOpenManageModal={(g, action = 'manual_award') =>
                    setManageLoyaltyModal({ isOpen: true, guest: g, action })
                  }
                />
              ) : historyTab === 'reservations' ? (
                <div className="space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-zinc-800/70">
                    <div className="flex items-center gap-2">
                      <h3 className="text-[10px] font-bold text-zinc-400 uppercase tracking-widest">Reservations</h3>
                      <span className="text-[10px] px-1.5 py-0.5 bg-zinc-800 text-zinc-400 rounded-full font-bold">
                        {filteredGuestHistory.length}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="relative">
                        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500" size={12} />
                        <input
                          type="text"
                          placeholder="Room or status..."
                          value={resSearchQuery}
                          onChange={(e) => {
                            setResSearchQuery(e.target.value);
                            setResPage(1);
                          }}
                          className="bg-zinc-950 border border-zinc-800 rounded-lg pl-7 pr-3 py-1 text-[11px] text-zinc-200 focus:outline-none focus:border-emerald-500/50 w-32 sm:w-36"
                        />
                      </div>

                      <DateFilterControl
                        compact
                        value={resDateFilter}
                        onChange={(val) => {
                          setResDateFilter(val);
                          setResPage(1);
                        }}
                      />
                    </div>
                  </div>

                  {filteredGuestHistory.length === 0 ? (
                    <div className="text-center py-10 text-zinc-500 bg-zinc-950 rounded-xl border border-dashed border-zinc-800">
                      <Clock size={24} className="mx-auto mb-2 opacity-20" />
                      <p className="text-xs">No reservations found matching filters</p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {paginatedGuestHistory.map(res => (
                        <div key={res.id} className="bg-zinc-950 p-3 rounded-xl border border-zinc-800 flex items-center justify-between group hover:border-zinc-700 transition-all">
                          <div className="flex items-center gap-3">
                            <div className="w-8 h-8 bg-zinc-900 rounded-lg flex items-center justify-center text-emerald-500 border border-zinc-800">
                              <Calendar size={16} />
                            </div>
                            <div>
                              <div className="text-xs font-bold text-zinc-50 leading-tight">Room {res.roomNumber}</div>
                              <div className="text-[10px] text-zinc-500 flex items-center gap-1.5">
                                {safeDateFormat(res.checkIn, 'MMM d, yy')} - {safeDateFormat(res.checkOut, 'MMM d, yy')}
                                <StayDurationDisplay 
                                  checkIn={res.checkIn} 
                                  checkOut={res.checkOut} 
                                  overstayNights={res.overstayNights}
                                  status={res.status}
                                  hotel={hotel}
                                  res={res}
                                  className="text-[9px] font-black text-emerald-500 bg-emerald-500/10 px-1 rounded inline-block"
                                />
                              </div>
                              <div className="flex items-center gap-2 mt-0.5">
                                <div className={cn(
                                  "text-[8px] font-black uppercase px-1 py-0.2 rounded-[3px]",
                                  res.paymentStatus === 'paid' ? "bg-emerald-500/10 text-emerald-500" :
                                  res.paymentStatus === 'partial' ? "bg-amber-500/10 text-amber-500" :
                                  "bg-red-500/10 text-red-500"
                                )}>
                                  {res.paymentStatus}
                                </div>
                                <button 
                                  onClick={() => setShowFolio(res)}
                                  className="text-[8px] font-black text-emerald-500 hover:text-emerald-400 flex items-center gap-0.5 uppercase tracking-tighter"
                                >
                                  <Receipt size={8} />
                                  Folio
                                </button>
                                <button 
                                  onClick={() => setShowDigitalKey(res)}
                                  className="text-[8px] font-black text-purple-400 hover:text-purple-350 flex items-center gap-0.5 uppercase tracking-tighter ml-1.5"
                                  title="Generate time-sensitive encrypted SmartKey for guest room lock access"
                                >
                                  <QrCode size={8} className="text-purple-400" />
                                  SmartKey
                                </button>
                              </div>
                            </div>
                          </div>
                          <div className="text-right">
                            <div className="text-xs font-bold text-zinc-50">
                              {formatCurrency(
                                hotelWithCatalog
                                  ? computeReservationTaxAwareDisplay(
                                      res,
                                      hotelWithCatalog,
                                      (guestLedger.length > 0 ? guestLedger : allLedgerEntries).filter(e => e.reservationId === res.id),
                                      { taxVisibilityField: 'showOnFolio' }
                                    ).netStayCharges
                                  : res.totalAmount,
                                currency,
                                exchangeRate
                              )}
                            </div>
                            <div className={cn(
                              "text-[8px] font-black uppercase px-1.5 py-0.5 rounded-[4px] inline-block mt-1",
                              res.status === 'checked_out' ? "bg-emerald-500/10 text-emerald-500" : 
                              res.status === 'checked_in' ? "bg-blue-500/10 text-blue-500" :
                              res.status === 'cancelled' ? "bg-red-500/10 text-red-500" :
                              "bg-zinc-800 text-zinc-500"
                            )}>
                              {res.status.replace('_', ' ')}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {filteredGuestHistory.length > 0 && (
                    <Pagination
                      compact
                      currentPage={resPage}
                      totalItems={filteredGuestHistory.length}
                      pageSize={resPageSize}
                      onPageChange={setResPage}
                      onPageSizeChange={setResPageSize}
                      pageSizeOptions={[5, 10, 20]}
                      itemLabel="reservations"
                    />
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-zinc-800/70">
                    <div className="flex items-center gap-2">
                      <h3 className="text-[10px] font-bold text-zinc-400 uppercase tracking-widest">Transactions</h3>
                      <span className="text-[10px] px-1.5 py-0.5 bg-zinc-800 text-zinc-400 rounded-full font-bold">
                        {filteredGuestLedger.length}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="relative">
                        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500" size={12} />
                        <input
                          type="text"
                          placeholder="Search description..."
                          value={histLedgerSearchQuery}
                          onChange={(e) => {
                            setHistLedgerSearchQuery(e.target.value);
                            setHistLedgerPage(1);
                          }}
                          className="bg-zinc-950 border border-zinc-800 rounded-lg pl-7 pr-3 py-1 text-[11px] text-zinc-200 focus:outline-none focus:border-emerald-500/50 w-32 sm:w-36"
                        />
                      </div>

                      <div className="flex items-center gap-1 bg-zinc-950 p-0.5 rounded-lg border border-zinc-800 text-[10px]">
                        {(['all', 'credit', 'debit'] as const).map(type => (
                          <button
                            key={type}
                            type="button"
                            onClick={() => {
                              setHistLedgerTypeFilter(type);
                              setHistLedgerPage(1);
                            }}
                            className={cn(
                              "px-2 py-0.5 rounded capitalize font-medium transition-all",
                              histLedgerTypeFilter === type ? "bg-zinc-800 text-zinc-100 font-bold" : "text-zinc-500 hover:text-zinc-300"
                            )}
                          >
                            {type}
                          </button>
                        ))}
                      </div>

                      <DateFilterControl
                        compact
                        value={histLedgerDateFilter}
                        onChange={(val) => {
                          setHistLedgerDateFilter(val);
                          setHistLedgerPage(1);
                        }}
                      />
                    </div>
                  </div>

                  {filteredGuestLedger.length === 0 ? (
                    <div className="text-center py-10 text-zinc-500 bg-zinc-950 rounded-xl border border-dashed border-zinc-800">
                      <CreditCard size={24} className="mx-auto mb-2 opacity-20" />
                      <p className="text-xs">No transactions found matching filters</p>
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {paginatedGuestLedger.map(entry => (
                        <div key={entry.id} className="bg-zinc-950 p-2.5 rounded-lg border border-zinc-800 flex items-center justify-between">
                          <div>
                            <div className="text-xs font-bold text-zinc-50 leading-tight">{entry.description}</div>
                            <div className="text-[9px] text-zinc-500 flex items-center gap-2">
                              {safeDateFormat(entry.timestamp, 'MMM d, yy HH:mm')}
                              <span className="px-1 py-0.2 bg-zinc-900 rounded text-[7px] font-bold uppercase tracking-wider">
                                {entry.category}
                              </span>
                            </div>
                          </div>
                          <div className={cn(
                            "text-xs font-bold",
                            entry.type === 'credit' ? "text-emerald-500" : "text-red-500"
                          )}>
                            {entry.type === 'credit' ? '+' : '-'}{formatCurrency(entry.amount, currency, exchangeRate)}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {filteredGuestLedger.length > 0 && (
                    <Pagination
                      compact
                      currentPage={histLedgerPage}
                      totalItems={filteredGuestLedger.length}
                      pageSize={histLedgerPageSize}
                      onPageChange={setHistLedgerPage}
                      onPageSizeChange={setHistLedgerPageSize}
                      pageSizeOptions={[6, 12, 24]}
                      itemLabel="transactions"
                    />
                  )}
                </div>
              )}
            </div>
            
            <div className="p-4 sm:p-6 bg-zinc-950 border-t border-zinc-800 shrink-0 sticky bottom-0 z-10">
              <button
                onClick={() => setViewingHistory(null)}
                className="w-full py-3 bg-zinc-800 text-zinc-50 rounded-xl font-bold hover:bg-zinc-700 transition-all text-sm"
              >
                Close History
              </button>
            </div>
          </motion.div>
          </div>
        </div>
      )}

      {/* Receipt Modal */}
      {showReceipt && hotel && (
        <div className="fixed inset-0 bg-black/90 backdrop-blur-sm z-[60] flex items-start justify-center p-4 overflow-y-auto print:p-0 print:bg-transparent print:backdrop-blur-none print:static">
          <div className={cn(
            "relative w-full my-8 print:my-0 print:w-full print:static",
            showReceipt.type === 'restaurant' ? "max-w-[80mm]" : "max-w-[210mm]"
          )}>
            <button 
              onClick={() => setShowReceipt(null)}
              className="absolute -top-12 right-0 text-zinc-50 hover:text-emerald-500 transition-colors flex items-center gap-2 font-bold uppercase text-xs print:hidden"
            >
              <XCircle size={20} />
              Close
            </button>
            <div className="bg-white rounded-2xl overflow-hidden print:rounded-none print:shadow-none print:border-0 print:overflow-visible print:w-full">
              <ReceiptGenerator 
                hotel={hotelWithCatalog || hotel} 
                reservation={allReservations.find(r => r.id === showReceipt.res.id) || showReceipt.res} 
                type={showReceipt.type}
                ledgerEntries={[]} // Ledger entries should be fetched from collection, this is legacy path
              />
            </div>
          </div>
        </div>
      )}

      {showFolio && (
        <SafeModalBoundary onClose={() => setShowFolio(null)}>
          <GuestFolio 
            reservation={showFolio} 
            onClose={() => setShowFolio(null)} 
          />
        </SafeModalBoundary>
      )}

      {showDigitalKey && (
        <DigitalKeyModal
          reservation={showDigitalKey}
          hotel={hotel}
          onClose={() => setShowDigitalKey(null)}
        />
      )}

      {/* Add/Edit Modal */}
      {showAddModal && (
        <div 
          className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 overflow-y-auto p-2 sm:p-4 overscroll-contain"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowAddModal(false);
          }}
        >
          <div className="min-h-full flex items-center justify-center py-2 sm:py-6">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 15 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              className="bg-zinc-900 border border-zinc-800 rounded-2xl sm:rounded-3xl w-full max-w-lg max-h-[85vh] sm:max-h-[90vh] overflow-hidden flex flex-col shadow-2xl min-h-0 relative my-auto"
            >
              <div className="p-4 sm:p-6 border-b border-zinc-800 flex items-center justify-between shrink-0 bg-zinc-900 sticky top-0 z-10">
              <div>
                <h2 className="text-xl font-bold text-zinc-50">{editingGuest ? 'Edit Guest Profile' : 'Add New Guest'}</h2>
                <p className="text-xs text-zinc-400 mt-0.5">{editingGuest ? 'Update guest contact details and preferences' : 'Register a new guest in the PMS directory'}</p>
              </div>
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="p-1.5 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
                title="Close"
              >
                <XCircle size={22} />
              </button>
            </div>
            <form onSubmit={handleSaveGuest} className="flex flex-col flex-1 min-h-0 overflow-hidden">
              <div className="p-4 sm:p-6 space-y-4 flex-1 overflow-y-auto overscroll-contain">
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Full Name</label>
                  <input
                    required
                    type="text"
                    value={newGuest.name}
                    onChange={(e) => setNewGuest({ ...newGuest, name: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    placeholder="John Doe"
                  />
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Email Address</label>
                    <input
                      required
                      type="email"
                      value={newGuest.email}
                      onChange={(e) => setNewGuest({ ...newGuest, email: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      placeholder="john@example.com"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Phone Number</label>
                    <input
                      required
                      type="tel"
                      value={newGuest.phone}
                      onChange={(e) => setNewGuest({ ...newGuest, phone: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      placeholder="+1 234 567 890"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">ID Type</label>
                    <select
                      value={newGuest.idType}
                      onChange={(e) => setNewGuest({ ...newGuest, idType: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    >
                      <option value="Passport">Passport</option>
                      <option value="National ID">National ID</option>
                      <option value="Driver License">Driver License</option>
                    </select>
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">ID Number</label>
                    <input
                      type="text"
                      value={newGuest.idNumber}
                      onChange={(e) => setNewGuest({ ...newGuest, idNumber: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      placeholder="ID Number"
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Address</label>
                  <input
                    type="text"
                    value={newGuest.address}
                    onChange={(e) => setNewGuest({ ...newGuest, address: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    placeholder="Home or Business address"
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Corporate Account (Optional)</label>
                  <select
                    value={newGuest.corporateId}
                    onChange={(e) => setNewGuest({ ...newGuest, corporateId: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  >
                    <option value="">None / Individual</option>
                    {corporateAccounts.map(acc => (
                      <option key={acc.id} value={acc.id}>{acc.name}</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Acquisition / Booking Source</label>
                  <select
                    value={newGuest.bookingSource || 'Walk-in'}
                    onChange={(e) => setNewGuest({ ...newGuest, bookingSource: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  >
                    {activeBookingSources.map(src => (
                      <option key={src.id} value={src.name}>
                        {src.name}{src.isDefault ? ' (Default)' : ''}
                      </option>
                    ))}
                    {newGuest.bookingSource && !activeBookingSources.some(s => s.name === newGuest.bookingSource) && (
                      <option value={newGuest.bookingSource}>
                        {newGuest.bookingSource} (Inactive)
                      </option>
                    )}
                  </select>
                </div>
                {hotel?.settings?.guests?.allowLoyaltyEditing && (
                  <div className="grid grid-cols-2 gap-4 bg-zinc-950/40 p-3 rounded-xl border border-zinc-800/80">
                    <div className="space-y-2">
                      <label className="text-xs font-bold text-zinc-500 uppercase">Loyalty Stays Count</label>
                      <input
                        type="number"
                        min="0"
                        value={newGuest.totalStays || 0}
                        onChange={(e) => setNewGuest({ ...newGuest, totalStays: parseInt(e.target.value) || 0 })}
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50 text-xs font-mono"
                      />
                    </div>
                    <div className="space-y-2">
                      <label className="text-xs font-bold text-zinc-500 uppercase">Loyalty Spent Amount ({currency})</label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={newGuest.totalSpent || 0}
                        onChange={(e) => setNewGuest({ ...newGuest, totalSpent: parseFloat(e.target.value) || 0 })}
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50 text-xs font-mono"
                      />
                    </div>
                  </div>
                )}
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Tags</label>
                  <div className="flex flex-wrap gap-2 mb-2">
                    {newGuest.tags.map((tag, index) => (
                      <span key={index} className="px-2 py-1 bg-emerald-500/10 text-emerald-500 rounded-lg text-xs font-bold flex items-center gap-1">
                        {tag}
                        <button 
                          type="button"
                          onClick={() => setNewGuest({ ...newGuest, tags: newGuest.tags.filter((_, i) => i !== index) })}
                          className="hover:text-emerald-400"
                        >
                          <XCircle size={12} />
                        </button>
                      </span>
                    ))}
                  </div>
                  <div className="relative">
                    <input
                      type="text"
                      value={tagInput}
                      onChange={(e) => {
                        setTagInput(e.target.value);
                        setShowTagSuggestions(true);
                      }}
                      onFocus={() => setShowTagSuggestions(true)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          const val = tagInput.trim();
                          if (val && !newGuest.tags.includes(val)) {
                            setNewGuest({ ...newGuest, tags: [...newGuest.tags, val] });
                            setTagInput('');
                            setShowTagSuggestions(false);
                          }
                        }
                      }}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      placeholder="Type tag and press Enter (e.g. VIP)"
                    />
                    {showTagSuggestions && tagSuggestions.length > 0 && (
                      <div className="absolute z-10 w-full mt-1 bg-zinc-900 border border-zinc-800 rounded-xl shadow-xl max-h-40 overflow-y-auto">
                        {tagSuggestions.map(suggestion => (
                          <button
                            key={suggestion}
                            type="button"
                            onClick={() => {
                              setNewGuest({ ...newGuest, tags: [...newGuest.tags, suggestion] });
                              setTagInput('');
                              setShowTagSuggestions(false);
                            }}
                            className="w-full px-4 py-2 text-left text-xs text-zinc-300 hover:bg-zinc-800 hover:text-zinc-50 transition-colors"
                          >
                            {suggestion}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Preferences</label>
                  <div className="flex flex-wrap gap-1 mb-2">
                    {['Pillow Preference', 'Room Temperature', 'Newspaper Preference', 'Extra Pillows', 'Non-Smoking', 'Late Checkout'].map(p => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => {
                          if (!newGuest.preferences.includes(p)) {
                            setNewGuest({ ...newGuest, preferences: [...newGuest.preferences, p] });
                          }
                        }}
                        className="px-2 py-1 bg-zinc-800 text-zinc-400 rounded-lg text-[10px] font-bold hover:bg-zinc-700 hover:text-zinc-50 transition-all"
                      >
                        + {p}
                      </button>
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-2 mb-2">
                    {newGuest.preferences.map((pref, index) => (
                      <span key={index} className="px-2 py-1 bg-blue-500/10 text-blue-500 rounded-lg text-xs font-bold flex items-center gap-1">
                        {pref}
                        <button 
                          type="button"
                          onClick={() => setNewGuest({ ...newGuest, preferences: newGuest.preferences.filter((_, i) => i !== index) })}
                          className="hover:text-blue-400"
                        >
                          <XCircle size={12} />
                        </button>
                      </span>
                    ))}
                  </div>
                  <input
                    type="text"
                    value={prefInput}
                    onChange={(e) => setPrefInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const val = prefInput.trim();
                        if (val && !newGuest.preferences.includes(val)) {
                          setNewGuest({ ...newGuest, preferences: [...newGuest.preferences, val] });
                          setPrefInput('');
                        }
                      }
                    }}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    placeholder="Type custom preference (e.g. Firm Pillow) and press Enter"
                  />
                </div>
              </div>
              <div className="p-4 sm:p-6 bg-zinc-950 border-t border-zinc-800 flex gap-3 shrink-0 sticky bottom-0 z-10">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="flex-1 px-4 py-2.5 bg-zinc-800 text-zinc-300 rounded-xl font-bold hover:bg-zinc-700 transition-colors text-sm"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingGuest}
                  className="flex-1 px-4 py-2.5 bg-emerald-500 text-zinc-50 rounded-xl font-bold hover:bg-emerald-600 transition-all active:scale-95 disabled:opacity-50 disabled:scale-100 flex items-center justify-center gap-2 text-sm shadow-lg shadow-emerald-500/20"
                >
                  {isSavingGuest ? (
                    <>
                      <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      Saving...
                    </>
                  ) : (
                    editingGuest ? 'Update Guest' : 'Add Guest'
                  )}
                </button>
              </div>
            </form>
          </motion.div>
          </div>
        </div>
      )}

      <ConfirmModal
        isOpen={!!confirmDelete}
        title="Delete Guest Profile"
        message="Are you sure you want to delete this guest profile? This action cannot be undone."
        onConfirm={() => confirmDelete && deleteGuest(confirmDelete)}
        onCancel={() => setConfirmDelete(null)}
        confirmText="Delete"
        type="danger"
      />

      {depositModalGuest && (
        <SafeModalBoundary onClose={() => setDepositModalGuest(null)}>
          <GuestDepositModal
            guest={guests.find(g => g.id === depositModalGuest.id) || depositModalGuest}
            onClose={() => setDepositModalGuest(null)}
          />
        </SafeModalBoundary>
      )}

      {hotel && profile && manageLoyaltyModal.isOpen && userCanManageLoyalty && (
        <SafeModalBoundary
          onClose={() =>
            setManageLoyaltyModal({ isOpen: false, guest: null, action: 'manual_award' })
          }
        >
          <ManageLoyaltyPointsModal
            isOpen={manageLoyaltyModal.isOpen}
            onClose={() =>
              setManageLoyaltyModal({ isOpen: false, guest: null, action: 'manual_award' })
            }
            hotel={hotel}
            profile={profile}
            customRoles={customRoles}
            guests={guests}
            loyaltyAccountsMap={loyaltyAccountsMap}
            initialGuest={manageLoyaltyModal.guest}
            initialAction={manageLoyaltyModal.action}
            currency={currency}
            exchangeRate={exchangeRate}
          />
        </SafeModalBoundary>
      )}
    </div>
  );
}
