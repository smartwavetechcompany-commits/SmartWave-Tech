import React, { useEffect, useState, useRef, useMemo } from 'react';
import { collection, onSnapshot, query, orderBy, doc, getDocs, getDoc, where, writeBatch, increment, arrayUnion, addDoc, setDoc } from 'firebase/firestore';
import { db, handleFirestoreError } from '../firebase';
import { useAuth } from '../contexts/AuthContext';
import { Reservation, Room, Guest, CorporateAccount, CorporateRate, OperationType, RoomType, RoomBlocking, LedgerEntry, Promotion, LoyaltyAccount } from '../types';
import { postToLedger, settleLedger, transferToCityLedger, processAutomatedBillingForReservation, deleteReservationWithFinancialReversal, reconcileAndRepairReservationFinancials, reconcileCorporateAccountBalance, applyPolicyPenaltyForReservation } from '../services/ledgerService';
import { principalRoomService } from '../services/principalRoomService';
import { recordOutstandingDebt, checkReturningGuestDebt, syncOutstandingDebtWithReservation } from '../services/debtService';
import { ReturningGuestDebtModal } from './ReturningGuestDebtModal';
import { ConfirmModal } from './ConfirmModal';
import { ReceiptGenerator } from './ReceiptGenerator';
import { GuestFolio } from './GuestFolio';
import { DigitalKeyModal } from './DigitalKeyModal';
import { ExtendGracePeriodModal } from './ExtendGracePeriodModal';
import { RestaurantPostingControlModal } from './RestaurantPostingControlModal';
import { GuestDepositModal } from './GuestDepositModal';
import {
  applyGuestDepositToReservation,
  getAvailableGuestDeposit,
  validateDepositApplication,
} from '../services/guestDepositService';
import { printDocument } from '../utils/printUtils';
import { notifyReservationEmailEvent, notifyPlatformEvent } from '../services/transactionalEmailClient';
import { tryAutoAwardLoyaltyOnStayCompletion } from '../services/loyaltyService';
import { findReturningGuestMatch, buildMissingGuestFieldUpdates } from '../utils/guestMatchingUtils';
import { buildReservationTaxSnapshot, calculateStayTaxesFromRules, resolveEffectiveReservationTaxes } from '../utils/taxSnapshot';
import { matchesReservationIdentifier, getConfirmationNumber } from '../utils/reservationIdentifiers';
import { QrCode, Key as SmartKeyIcon } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { 
  Info,
  FileText,
  Zap,
  Plus, 
  Search, 
  Calendar,
  User,
  CreditCard,
  UtensilsCrossed,
  CheckCircle2,
  XCircle,
  Clock,
  LogOut,
  Lock,
  RefreshCw,
  Receipt,
  Building2,
  Tag,
  AlertCircle,
  AlertTriangle,
  Trash2,
  UserX,
  Download,
  Edit2,
  DollarSign,
  Loader2,
  PlusCircle,
  Banknote,
  X,
  Filter,
  TrendingUp,
  ArrowDownRight,
  ArrowRight,
  Users,
  Sparkles,
  History,
  UserCheck,
  ChevronDown,
  Check,
  Wallet,
  Award
} from 'lucide-react';
import { cn, formatCurrency, exportToCSV, safeStringify } from '../utils';
import { database } from '../utils/database';
import { fuzzySearch } from '../utils/searchUtils';
import { roomService } from '../services/roomService';
import { validatePromotion, recordPromotionRedemption, subscribePromotions } from '../services/promotionService';
import { hasPermission } from '../utils/permissions';
import { canCheckout, canCheckIn, canEditReservation, canCancelReservation, canMarkNoShow, canApplyDiscount, isCheckoutBlockedOnlyByPendingReconciliation, resolvePaymentStaffMetadata, canPerformSensitiveAction } from '../utils/policyUtils';
import { showPolicyBlockedToast } from '../utils/policyToast';
import { createNotification } from './Notifications';
import { canManageRoomRestaurantPosting, isRoomRestaurantPostingBlocked } from '../utils/restaurantPostingGuard';
import { logActivity } from '../utils/activityLogger';
import { getRoomDisplayStatus, isRoomAvailable, checkStayExtensionConflict } from '../utils/roomUtils';
import { format, addDays, differenceInDays, parseISO, isBefore, isAfter, startOfDay, startOfWeek, endOfWeek, startOfMonth, endOfMonth, isSameDay } from 'date-fns';
import { toast } from 'sonner';
import { useSearchParams } from 'react-router-dom';
import { calculateBilling, getReservationLiveBalance, parseLocalDateTime, BillingService } from '../utils/billingEngine';
import { computeReservationTaxAwareDisplay, getUnpostedDueStayCharges } from '../utils/receiptStayReconciliation';
import { calculateStayDuration, formatStayDuration, StayDurationDisplay, getGracePeriodInfo, safeFormatDate, parseTimestampToDate } from '../utils/dateUtils';
import { calculateGuestAccount, calculateReservationAccount, cleanLedgerDescription } from '../utils/financialUtils';
import {
  resolveApplicableRoomRate,
  buildInitialRateSnapshot,
  ensureBaseRateSnapshot,
  appendExtensionToRateSnapshot,
  getNightlyRateForStayIndex,
  calculateBookedRoomTotal
} from '../utils/rateSnapshot';
import { useRequestManager } from '../contexts/RequestManagerContext';
import { useBookingSources, useSettings } from '../hooks/useSettings';
import { AvailableRoomsModal } from './AvailableRoomsModal';
import { Pagination } from './Pagination';
import { SafeModalBoundary } from './SafeModalBoundary';

export function FrontDesk() {
  const { hotel, profile, currency, exchangeRate, customRoles } = useAuth();
  const { settings: liveSettings } = useSettings();
  const { executeRequest, isPending } = useRequestManager();
  const { activeBookingSources, defaultBookingSource } = useBookingSources();
  const [searchParams, setSearchParams] = useSearchParams();
  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [roomTypes, setRoomTypes] = useState<RoomType[]>([]);
  const [guests, setGuests] = useState<Guest[]>([]);
  const [loyaltyAccountsMap, setLoyaltyAccountsMap] = useState<Record<string, LoyaltyAccount>>({});
  const [depositModalGuest, setDepositModalGuest] = useState<Guest | null>(null);
  const [corporateAccounts, setCorporateAccounts] = useState<CorporateAccount[]>([]);
  const [activeCorporateRates, setActiveCorporateRates] = useState<CorporateRate[]>([]);
  const [roomBlockings, setRoomBlockings] = useState<RoomBlocking[]>([]);
  const [isBooking, setIsBooking] = useState(false);
  const [isRoomDropdownOpen, setIsRoomDropdownOpen] = useState(false);
  const [openAdditionalRoomDropdownIndex, setOpenAdditionalRoomDropdownIndex] = useState<number | null>(null);
  const roomDropdownRef = useRef<HTMLDivElement>(null);
  const roomDropdownMenuRef = useRef<HTMLDivElement>(null);
  const additionalRoomDropdownRefs = useRef<Record<number, HTMLDivElement | null>>({});

  useEffect(() => {
    if (!isBooking) {
      setIsRoomDropdownOpen(false);
      setOpenAdditionalRoomDropdownIndex(null);
      return;
    }
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (roomDropdownRef.current && !roomDropdownRef.current.contains(target)) {
        setIsRoomDropdownOpen(false);
      }
      if (openAdditionalRoomDropdownIndex !== null) {
        const activeRef = additionalRoomDropdownRefs.current[openAdditionalRoomDropdownIndex];
        if (!activeRef || !activeRef.contains(target)) {
          setOpenAdditionalRoomDropdownIndex(null);
        }
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsRoomDropdownOpen(false);
        setOpenAdditionalRoomDropdownIndex(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isBooking, openAdditionalRoomDropdownIndex]);

  useEffect(() => {
    if (isRoomDropdownOpen && roomDropdownMenuRef.current) {
      roomDropdownMenuRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [isRoomDropdownOpen]);

  const [checkoutPreviewRes, setCheckoutPreviewRes] = useState<Reservation | null>(null);
  const [returningGuestDebtModalData, setReturningGuestDebtModalData] = useState<{
    debts: any[];
    totalDebt: number;
    reservation: Reservation;
  } | null>(null);
  const [isAuditing, setIsAuditing] = useState(false);
  const auditRunningRef = useRef(false);
  const auditAttemptedDateRef = useRef<string | null>(null);
  const overstayRunningRef = useRef(false);
  const [showNightAuditModal, setShowNightAuditModal] = useState(false);
  const [selectedResForGraceModal, setSelectedResForGraceModal] = useState<Reservation | null>(null);

  // Automatic Nightly Audit Check
  useEffect(() => {
    if (!hotel?.id || !profile || loading) return;
    
    const checkAndRunAudit = async () => {
      const today = format(new Date(), 'yyyy-MM-dd');
      if (hotel.lastAuditDate !== today && auditAttemptedDateRef.current !== today && !auditRunningRef.current) {
        // Only run if user has explicit night audit permission
        const canRunAudit = profile.role === 'hotelAdmin' || 
                            profile.role === 'superAdmin' ||
                            hasPermission(profile, 'run_night_audit', customRoles) ||
                            hasPermission(profile, 'nightly_audit', customRoles);
        
        if (canRunAudit) {
          auditAttemptedDateRef.current = today;
          console.log("Running automatic nightly audit for", today);
          await runNightlyAudit();
        }
      }
    };

    checkAndRunAudit();
  }, [hotel?.id, hotel?.lastAuditDate, profile?.uid]);

  const hotelWithCatalog = useMemo(
    () => (hotel ? ({ ...hotel, settings: liveSettings || hotel.settings, rooms, roomTypes, corporateRates: activeCorporateRates } as any) : null),
    [hotel, liveSettings, rooms, roomTypes, activeCorporateRates]
  );

  const [showReceipt, setShowReceipt] = useState<{ res: Reservation; type: 'restaurant' | 'comprehensive' } | null>(null);
  const [showTransferModal, setShowTransferModal] = useState<Reservation | null>(null);
  const [showChargeModal, setShowChargeModal] = useState<Reservation | null>(null);
  const [showFolioModal, setShowFolioModal] = useState<Reservation | null>(null);
  const [showDigitalKeyModal, setShowDigitalKeyModal] = useState<Reservation | null>(null);
  const [restaurantPostingRoomModal, setRestaurantPostingRoomModal] = useState<{ room: Room; guestName?: string } | null>(null);
  const [showConfirmAction, setShowConfirmAction] = useState<{ res: Reservation; action: 'no_show' | 'cancelled' | 'delete' } | null>(null);
  const [showPostponeModal, setShowPostponeModal] = useState<Reservation | null>(null);
  const [postponeCorporateRates, setPostponeCorporateRates] = useState<CorporateRate[]>([]);
  const [showDiscountModal, setShowDiscountModal] = useState<Reservation | null>(null);
  const [discountData, setDiscountData] = useState({ 
    amount: 0, 
    type: 'fixed' as 'fixed' | 'percentage',
    reason: '' 
  });
  const [availablePromotions, setAvailablePromotions] = useState<Promotion[]>([]);
  const [modalPromoCode, setModalPromoCode] = useState('');
  const [modalAppliedPromo, setModalAppliedPromo] = useState<Promotion | null>(null);
  const [modalPromoLimit, setModalPromoLimit] = useState<number | null>(null);
  const [isValidatingModalPromo, setIsValidatingModalPromo] = useState(false);
  const [modalPromoFeedback, setModalPromoFeedback] = useState<{
    status: 'idle' | 'valid' | 'invalid';
    message?: string;
  }>({ status: 'idle' });
  const [newCheckOutDate, setNewCheckOutDate] = useState('');
  const [chargeDetails, setChargeDetails] = useState({
    amount: 0,
    category: 'restaurant' as const,
    description: '',
    discount: 0,
    discountType: 'fixed' as 'fixed' | 'percentage'
  });
  const [showAvailableRooms, setShowAvailableRooms] = useState(false);

  const handleSelectAvailableRoom = (room: Room, checkInDate: string, checkOutDate: string) => {
    setShowAvailableRooms(false);
    const diff = new Date(checkOutDate).getTime() - new Date(checkInDate).getTime();
    const hours = diff / (1000 * 60 * 60);
    const nightsCount = Math.max(1, Math.ceil(hours / 24));
    const baseAmount = (room.price || 0) * nightsCount;

    setNewBooking({
      guestName: '',
      guestEmail: '',
      guestPhone: '',
      idType: '',
      idNumber: '',
      address: '',
      roomId: room.id,
      checkIn: checkInDate,
      checkInTime: hotel?.defaultCheckInTime || '14:00',
      checkOut: checkOutDate,
      checkOutTime: hotel?.defaultCheckOutTime || '12:00',
      guestType: 'individual',
      corporateId: '',
      guestId: '',
      totalAmount: baseAmount,
      paidAmount: 0,
      paymentStatus: 'unpaid' as const,
      notes: '',
      corporateReference: '',
      discountAmount: 0,
      discountType: 'fixed',
      discountReason: '',
      discountCode: '',
      promotionId: '',
      taxAmount: 0,
      taxDetails: [],
      initialPayment: 0,
      paymentMethod: 'cash',
      payments: [{ amount: 0, method: 'cash' }],
      autoNightDeduction: (hotelWithCatalog?.settings || hotel?.settings)?.reservations?.autoNightDeduction ?? true,
      numberOfGuests: Math.min(Math.max(1, room.capacity || 1), 2),
      mealPlan: 'Bed & Breakfast',
      breakfastEntitlement: 'Standard Breakfast Included',
      isPrincipalRoom: false,
      bookingSource: defaultBookingSource?.name || 'Walk-in',
      additionalStays: [] as any[]
    });
    setPromoCodeInput('');
    setPromoValidationResult({ status: 'idle' });
    setIsBooking(true);
  };
  const [newBooking, setNewBooking] = useState({
    guestType: 'individual' as 'individual' | 'corporate',
    guestId: '',
    corporateId: '',
    guestName: '',
    guestEmail: '',
    guestPhone: '',
    idType: '',
    idNumber: '',
    address: '',
    roomId: '',
    checkIn: format(new Date(), 'yyyy-MM-dd'),
    checkInTime: hotel?.defaultCheckInTime || '14:00',
    checkOut: format(new Date(Date.now() + 86400000), 'yyyy-MM-dd'),
    checkOutTime: hotel?.defaultCheckOutTime || '12:00',
    totalAmount: 0,
    paidAmount: 0,
    paymentStatus: 'unpaid' as const,
    notes: '',
    corporateReference: '',
    discountAmount: 0,
    discountType: 'fixed' as 'fixed' | 'percentage',
    discountReason: '',
    discountCode: '',
    promotionId: '',
    taxAmount: 0,
    taxDetails: [] as { name: string; percentage: number; amount: number; isInclusive: boolean }[],
    initialPayment: 0,
    paymentMethod: 'cash' as 'cash' | 'card' | 'transfer',
    payments: [{ amount: 0, method: 'cash' as 'cash' | 'card' | 'transfer' | 'deposit' }],
    autoNightDeduction: liveSettings?.reservations?.autoNightDeduction ?? hotel?.settings?.reservations?.autoNightDeduction ?? true, // Controlled via Admin Controls
    numberOfGuests: 1,
    mealPlan: 'Bed & Breakfast',
    breakfastEntitlement: 'Standard Breakfast Included',
    isPrincipalRoom: false,
    bookingSource: '',
    additionalStays: [] as any[]
  });

  const [promoCodeInput, setPromoCodeInput] = useState('');
  const [promoValidationResult, setPromoValidationResult] = useState<{
    status: 'idle' | 'valid' | 'invalid';
    message?: string;
    originalCharge?: number;
    discountAmount?: number;
    revisedCharge?: number;
  }>({ status: 'idle' });
  const [isValidatingPromo, setIsValidatingPromo] = useState(false);

  const [loading, setLoading] = useState(false);
  const [isFetching, setIsFetching] = useState(true);
  const [hasPermissionError, setHasPermissionError] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<Reservation['status'] | 'all'>('all');
  const [paymentStatusFilter, setPaymentStatusFilter] = useState<string>('all');
  const [roomTypeFilter, setRoomTypeFilter] = useState<string>('all');
  const [dateRange, setDateRange] = useState({ start: '', end: '' });
  const [staffFilter, setStaffFilter] = useState('all');
  const [staffMembers, setStaffMembers] = useState<any[]>([]);
  const [activeTab, setActiveTab] = useState<'all' | 'arrivals' | 'departures' | 'checked_in' | 'overstay' | 'no_show' | 'checkin_history' | 'checkout_history'>('all');
  const autoNoShowProcessedRef = useRef<Set<string>>(new Set());
  const [checkInHistory, setCheckInHistory] = useState<any[]>([]);
  const [checkOutHistory, setCheckOutHistory] = useState<any[]>([]);
  const [historyPeriod, setHistoryPeriod] = useState<'all' | 'daily' | 'weekly' | 'monthly' | 'custom'>('all');
  const [sortBy, setSortBy] = useState<'checkIn' | 'guestName' | 'roomNumber' | 'status'>('checkIn');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');
  const [selectedReservations, setSelectedReservations] = useState<string[]>([]);
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([]);
  const [showAuditModal, setShowAuditModal] = useState<Reservation | null>(null);

  const getStaffDisplay = React.useCallback((staffIdOrEmail?: string, staffName?: string) => {
    if (staffName && staffName.trim()) return staffName.trim();
    if (!staffIdOrEmail) return 'Front Desk';
    const staff = staffMembers.find(s => s.id === staffIdOrEmail || s.uid === staffIdOrEmail || s.email === staffIdOrEmail);
    if (staff) return staff.displayName || staff.name || staff.email;
    if (staffIdOrEmail.includes('@')) return staffIdOrEmail;
    if (staffIdOrEmail === 'System' || staffIdOrEmail === 'system') return 'System';
    if (staffIdOrEmail.length > 8) return `Staff (${staffIdOrEmail.slice(-6).toUpperCase()})`;
    return staffIdOrEmail;
  }, [staffMembers]);
  const [editingReservation, setEditingReservation] = useState<Reservation | null>(null);
  const [editForm, setEditForm] = useState({
    checkIn: '',
    checkOut: '',
    totalAmount: 0,
    notes: '',
    bookingSource: ''
  });
  const [isNegotiatedRate, setIsNegotiatedRate] = useState(false);
  const [selectedRateType, setSelectedRateType] = useState<'auto' | 'base' | 'weekend' | 'weekday' | 'custom'>('auto');
  const [customRateAmount, setCustomRateAmount] = useState<number>(0);
  const [rateConfigs, setRateConfigs] = useState<any[]>([]);

  // Dynamic automatic overstay charges based on current time & settings
  useEffect(() => {
    if (!hotel?.id || !profile || isFetching || reservations.length === 0) return;
    
    const timer = setTimeout(() => {
      checkAndChargeActiveOverstays();
    }, 1500);

    return () => clearTimeout(timer);
  }, [hotel?.id, profile?.uid, reservations.length, isFetching]);

  // Keep modals in sync with real-time reservation updates
  useEffect(() => {
    if (showFolioModal) {
      const updated = reservations.find(r => r.id === showFolioModal.id);
      // Compare by relevant fields instead of JSON.stringify to avoid circular structure errors
      if (updated && (updated.updatedAt !== showFolioModal.updatedAt || updated.status !== showFolioModal.status || updated.ledgerBalance !== showFolioModal.ledgerBalance)) {
        setShowFolioModal(updated);
      }
    }
    if (showChargeModal) {
      const updated = reservations.find(r => r.id === showChargeModal.id);
      if (updated && (updated.updatedAt !== showChargeModal.updatedAt || updated.status !== showChargeModal.status)) {
        setShowChargeModal(updated);
      }
    }
    if (showTransferModal) {
      const updated = reservations.find(r => r.id === showTransferModal.id);
      if (updated && (updated.updatedAt !== showTransferModal.updatedAt || updated.status !== showTransferModal.status)) {
        setShowTransferModal(updated);
      }
    }
    if (showPostponeModal) {
      const updated = reservations.find(r => r.id === showPostponeModal.id);
      if (updated && (updated.updatedAt !== showPostponeModal.updatedAt || updated.status !== showPostponeModal.status)) {
        setShowPostponeModal(updated);
      }
    }
    if (showDiscountModal) {
      const updated = reservations.find(r => r.id === showDiscountModal.id);
      if (updated && (updated.updatedAt !== showDiscountModal.updatedAt || updated.status !== showDiscountModal.status)) {
        setShowDiscountModal(updated);
      }
    }
    if (showDigitalKeyModal) {
      const updated = reservations.find(r => r.id === showDigitalKeyModal.id);
      if (updated && (updated.updatedAt !== showDigitalKeyModal.updatedAt || updated.status !== showDigitalKeyModal.status)) {
        setShowDigitalKeyModal(updated);
      }
    }
  }, [reservations, showFolioModal, showChargeModal, showTransferModal, showPostponeModal, showDiscountModal, showDigitalKeyModal]);

  useEffect(() => {
    const action = searchParams.get('action');
    const corporateId = searchParams.get('corporateId');
    const roomId = searchParams.get('roomId');
    const checkInParam = searchParams.get('checkIn');
    const checkOutParam = searchParams.get('checkOut');
    const reservationIdParam = searchParams.get('reservationId');

    if (reservationIdParam) {
      setActiveTab('all');
      setStatusFilter('all');
      setSearchTerm(reservationIdParam);
      setSearchParams({});
      return;
    }

    if (action === 'book') {
      const selectedRoom = rooms.find(r => r.id === roomId);
      const cIn = checkInParam || format(new Date(), 'yyyy-MM-dd');
      const cOut = checkOutParam || format(addDays(new Date(), 1), 'yyyy-MM-dd');
      
      const diff = new Date(cOut).getTime() - new Date(cIn).getTime();
      const hours = diff / (1000 * 60 * 60);
      const nightsCount = Math.max(1, Math.ceil(hours / 24));
      const baseAmount = selectedRoom ? (selectedRoom.price || 0) * nightsCount : 0;

      setNewBooking(prev => ({
        ...prev,
        ...(corporateId ? { guestType: 'corporate', corporateId } : {}),
        ...(roomId ? { roomId } : {}),
        checkIn: cIn,
        checkOut: cOut,
        totalAmount: baseAmount || prev.totalAmount
      }));
      setIsBooking(true);
      // Clear params after handling
      setSearchParams({});
    }
  }, [searchParams, setSearchParams, rooms]);

  const filteredReservations = React.useMemo(() => {
    let baseList: any[] = [];
    if (activeTab === 'checkin_history') {
      const checkinRes = reservations.filter(r => r.status === 'checked_in' || r.status === 'checked_out');
      const checkinMap = new Map<string, any>();
      checkinRes.forEach(r => checkinMap.set(r.id, r));
      checkInHistory.forEach(h => {
        const id = h.reservationId || h.id;
        const existing = checkinMap.get(id);
        if (existing) {
          checkinMap.set(id, {
            ...h,
            ...existing,
            id: existing.id,
            totalAmount: (existing.totalAmount && existing.totalAmount > 0) ? existing.totalAmount : (h.totalAmount || 0),
            paidAmount: (existing.paidAmount !== undefined && existing.paidAmount !== null) ? existing.paidAmount : (h.paidAmount || 0),
            ledgerBalance: existing.ledgerBalance ?? h.ledgerBalance,
            roomNumber: existing.roomNumber || h.roomNumber,
            roomId: existing.roomId || h.roomId,
            checkIn: existing.checkIn || h.checkIn,
            checkInTime: existing.checkInTime || h.checkInTime,
            checkInDateTime: existing.checkInDateTime || h.checkInDateTime || existing.actualCheckIn || h.actualCheckIn,
            actualCheckIn: existing.actualCheckIn || h.actualCheckIn,
            checkedInBy: existing.checkedInBy || h.checkedInBy,
            checkedInByName: (existing as any).checkedInByName || (h as any).checkedInByName,
            bookedBy: existing.bookedBy || h.bookedBy,
            bookedByName: (existing as any).bookedByName || (h as any).bookedByName,
            checkedOutBy: existing.checkedOutBy || h.checkedOutBy,
            checkedOutByName: (existing as any).checkedOutByName || (h as any).checkedOutByName,
            guestPhone: existing.guestPhone || h.guestPhone,
            guestEmail: existing.guestEmail || h.guestEmail,
            guestName: existing.guestName || h.guestName,
          });
        } else {
          checkinMap.set(id, h);
        }
      });
      baseList = Array.from(checkinMap.values());
    } else if (activeTab === 'checkout_history') {
      const checkoutRes = reservations.filter(r => r.status === 'checked_out');
      const checkoutMap = new Map<string, any>();
      checkoutRes.forEach(r => checkoutMap.set(r.id, r));
      checkOutHistory.forEach(h => {
        const id = h.reservationId || h.id;
        const existing = checkoutMap.get(id);
        if (existing) {
          checkoutMap.set(id, {
            ...h,
            ...existing,
            id: existing.id,
            totalAmount: (existing.totalAmount && existing.totalAmount > 0) ? existing.totalAmount : (h.totalAmount || 0),
            paidAmount: (existing.paidAmount !== undefined && existing.paidAmount !== null) ? existing.paidAmount : (h.paidAmount || 0),
            ledgerBalance: existing.ledgerBalance ?? h.ledgerBalance,
            roomNumber: existing.roomNumber || h.roomNumber,
            roomId: existing.roomId || h.roomId,
            checkIn: existing.checkIn || h.checkIn,
            checkOut: h.checkOut || existing.checkOut,
            checkOutTime: h.checkOutTime || existing.checkOutTime,
            checkOutDateTime: h.checkOutDateTime || existing.checkOutDateTime || existing.actualCheckOut || h.actualCheckOut,
            actualCheckOut: h.actualCheckOut || existing.actualCheckOut,
            checkedOutBy: existing.checkedOutBy || h.checkedOutBy,
            checkedOutByName: (existing as any).checkedOutByName || (h as any).checkedOutByName,
            checkedInBy: existing.checkedInBy || h.checkedInBy,
            checkedInByName: (existing as any).checkedInByName || (h as any).checkedInByName,
            bookedBy: existing.bookedBy || h.bookedBy,
            bookedByName: (existing as any).bookedByName || (h as any).bookedByName,
            guestPhone: existing.guestPhone || h.guestPhone,
            guestEmail: existing.guestEmail || h.guestEmail,
            guestName: existing.guestName || h.guestName,
          });
        } else {
          checkoutMap.set(id, h);
        }
      });
      baseList = Array.from(checkoutMap.values());
    } else {
      baseList = reservations;
    }

    return baseList.filter(res => {
      const matchesSearch = !searchTerm ||
        fuzzySearch(res.guestName || '', searchTerm) ||
        fuzzySearch(res.roomNumber || '', searchTerm) ||
        matchesReservationIdentifier(res, searchTerm) ||
        fuzzySearch(res.guestPhone || '', searchTerm) ||
        fuzzySearch(res.guestEmail || '', searchTerm) ||
        fuzzySearch(res.corporateReference || '', searchTerm);
      
      if (!matchesSearch) return false;

      // History Tab Date Filter Requirements
      if (activeTab === 'checkin_history' || activeTab === 'checkout_history') {
        const compareDateStr = activeTab === 'checkin_history' ? res.checkIn : (res.checkOut || res.actualCheckOut?.slice(0, 10));
        if (compareDateStr) {
          const itemDate = new Date(compareDateStr);
          const today = new Date();
          const todayStr = format(today, 'yyyy-MM-dd');

          if (historyPeriod === 'daily') {
            if (compareDateStr !== todayStr) return false;
          } else if (historyPeriod === 'weekly') {
            const startOfThisWeek = startOfWeek(today, { weekStartsOn: 1 });
            const endOfThisWeek = endOfWeek(today, { weekStartsOn: 1 });
            if (itemDate < startOfThisWeek || itemDate > endOfThisWeek) return false;
          } else if (historyPeriod === 'monthly') {
            const startOfThisMonth = startOfMonth(today);
            const endOfThisMonth = endOfMonth(today);
            if (itemDate < startOfThisMonth || itemDate > endOfThisMonth) return false;
          }
        }

        // Custom range filters if present
        if (dateRange.start) {
          if (compareDateStr && new Date(compareDateStr) < new Date(dateRange.start)) return false;
        }
        if (dateRange.end) {
          if (compareDateStr && new Date(compareDateStr) > new Date(dateRange.end)) return false;
        }

        // Apply payment status filter to history items as well
        if (paymentStatusFilter !== 'all') {
          const resLedger = ledgerEntries.filter(e => e.reservationId === res.id);
          const taxDisplay = computeReservationTaxAwareDisplay(res, hotelWithCatalog, resLedger, {
            taxVisibilityField: 'showOnFolio',
          });
          const bal = taxDisplay.balance;
          const isPaid = Math.abs(bal) <= 0.01;
          const isPartial = bal > 0.01 && taxDisplay.totalPayments > 0;
          const isUnpaid = bal > 0.01 && taxDisplay.totalPayments <= 0;
          if (paymentStatusFilter === 'paid' && !isPaid) return false;
          if (paymentStatusFilter === 'unpaid' && !isUnpaid) return false;
          if (paymentStatusFilter === 'partial' && !isPartial) return false;
        }

        // Apply room type filter to history items
        if (roomTypeFilter !== 'all') {
          const room = rooms.find(r => r.id === res.roomId || r.roomNumber === res.roomNumber);
          if (room && room.type !== roomTypeFilter) return false;
        }

        // Apply staff filter to history items
        if (staffFilter !== 'all') {
          const targetStaff = staffMembers.find(s => s.id === staffFilter || s.uid === staffFilter || s.email === staffFilter);
          const staffEmail = targetStaff?.email?.toLowerCase();
          const staffUid = targetStaff?.uid || targetStaff?.id;
          const matchesStaff = 
            res.bookedBy === staffFilter || res.bookedBy === staffUid || (staffEmail && res.bookedBy?.toLowerCase() === staffEmail) ||
            res.checkedInBy === staffFilter || res.checkedInBy === staffUid || (staffEmail && res.checkedInBy?.toLowerCase() === staffEmail) ||
            res.checkedOutBy === staffFilter || res.checkedOutBy === staffUid || (staffEmail && res.checkedOutBy?.toLowerCase() === staffEmail);
          if (!matchesStaff) return false;
        }

        return true;
      }

      // Normal Active Tab Filter logic
      const matchesStatus = statusFilter === 'all' || res.status === statusFilter;
      if (!matchesStatus) return false;

      if (paymentStatusFilter !== 'all') {
        const resLedger = ledgerEntries.filter(e => e.reservationId === res.id);
        const taxDisplay = computeReservationTaxAwareDisplay(res, hotelWithCatalog, resLedger, {
          taxVisibilityField: 'showOnFolio',
        });
        const bal = taxDisplay.balance;
        const isPaid = Math.abs(bal) <= 0.01;
        const isPartial = bal > 0.01 && taxDisplay.totalPayments > 0;
        const isUnpaid = bal > 0.01 && taxDisplay.totalPayments <= 0;
        if (paymentStatusFilter === 'paid' && !isPaid) return false;
        if (paymentStatusFilter === 'unpaid' && !isUnpaid) return false;
        if (paymentStatusFilter === 'partial' && !isPartial) return false;
      }

      const matchesRoomType = roomTypeFilter === 'all' || rooms.find(r => r.id === res.roomId)?.type === roomTypeFilter;
      if (!matchesRoomType) return false;

      const targetStaff = staffMembers.find(s => s.id === staffFilter || s.uid === staffFilter || s.email === staffFilter);
      const staffEmail = targetStaff?.email?.toLowerCase();
      const staffUid = targetStaff?.uid || targetStaff?.id;
      const matchesStaff = staffFilter === 'all' || 
        res.bookedBy === staffFilter || res.bookedBy === staffUid || (staffEmail && res.bookedBy?.toLowerCase() === staffEmail) ||
        res.checkedInBy === staffFilter || res.checkedInBy === staffUid || (staffEmail && res.checkedInBy?.toLowerCase() === staffEmail) ||
        res.checkedOutBy === staffFilter || res.checkedOutBy === staffUid || (staffEmail && res.checkedOutBy?.toLowerCase() === staffEmail);
      if (!matchesStaff) return false;

      if (dateRange.start) {
        if (new Date(res.checkIn) < new Date(dateRange.start)) return false;
      }
      if (dateRange.end) {
        if (new Date(res.checkIn) > new Date(dateRange.end)) return false;
      }

      const today = new Date().toISOString().split('T')[0];
      if (activeTab === 'arrivals') {
        return res.checkIn === today && res.status === 'pending';
      }
      if (activeTab === 'departures') {
        return res.checkOut <= today && res.status === 'checked_in';
      }
      if (activeTab === 'checked_in') {
        return res.status === 'checked_in';
      }
      if (activeTab === 'overstay') {
        const overstayTime = hotel?.overstayChargeTime || hotel?.defaultCheckOutTime || '12:00';
        const checkOutDateTime = parseLocalDateTime(res.checkOut, overstayTime);
        const now = new Date();
        return res.status === 'checked_in' && (res.checkOut < today || (res.checkOut === today && now > checkOutDateTime));
      }

      if (activeTab === 'no_show') {
        return res.status === 'no_show';
      }

      // Automatically hide settled or overpaid/credit (balance <= 0) checkout reservations
      // and no-show reservations from 'All' tab ONLY when statusFilter is 'all'.
      // No-show guests remain accessible via the dedicated No-Show tab or Status filter.
      if (activeTab === 'all' && statusFilter === 'all') {
        if (res.status === 'no_show') {
          return false;
        }
        if (res.status === 'checked_out') {
          const resLedger = ledgerEntries.filter(e => e.reservationId === res.id);
          const liveBal = computeReservationTaxAwareDisplay(res, hotelWithCatalog, resLedger, {
            taxVisibilityField: 'showOnFolio',
          }).balance;
          if (liveBal <= 0.01) return false;
        }
      }

      return true;
    }).sort((a, b) => {
      let result = 0;
      if (sortBy === 'guestName') result = (a.guestName || '').localeCompare(b.guestName || '');
      else if (sortBy === 'roomNumber') result = (a.roomNumber || '').localeCompare(b.roomNumber || '');
      else if (sortBy === 'status') result = (a.status || '').localeCompare(b.status || '');
      else {
        const dateA = activeTab === 'checkout_history' ? (a.actualCheckOut || a.checkOut) : a.checkIn;
        const dateB = activeTab === 'checkout_history' ? (b.actualCheckOut || b.checkOut) : b.checkIn;
        result = new Date(dateA || '').getTime() - new Date(dateB || '').getTime();
      }
      return sortOrder === 'desc' ? -result : result;
    });
  }, [
    activeTab,
    reservations,
    checkInHistory,
    checkOutHistory,
    searchTerm,
    historyPeriod,
    dateRange,
    statusFilter,
    paymentStatusFilter,
    rooms,
    roomTypeFilter,
    staffFilter,
    staffMembers,
    ledgerEntries,
    hotel,
    sortBy,
    sortOrder
  ]);

  // Front Desk Reservations Pagination
  const [reservationsPage, setReservationsPage] = useState<number>(1);
  const [reservationsPageSize, setReservationsPageSize] = useState<number>(25);

  useEffect(() => {
    setReservationsPage(1);
  }, [
    activeTab,
    searchTerm,
    historyPeriod,
    dateRange,
    statusFilter,
    paymentStatusFilter,
    roomTypeFilter,
    staffFilter,
    sortBy,
    sortOrder
  ]);

  const paginatedReservations = React.useMemo(() => {
    const startIndex = (reservationsPage - 1) * reservationsPageSize;
    return filteredReservations.slice(startIndex, startIndex + reservationsPageSize);
  }, [filteredReservations, reservationsPage, reservationsPageSize]);

  const roomStats = {
    total: rooms.length,
    available: rooms.filter(r => r.status === 'clean').length,
    occupied: rooms.filter(r => r.status === 'occupied').length,
    dirty: rooms.filter(r => r.status === 'dirty').length,
    status: rooms.filter(r => r.status === 'maintenance').length,
    maintenance: rooms.filter(r => r.status === 'maintenance').length,
  };

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    setIsFetching(true);
    const resRef = collection(db, 'hotels', hotel.id, 'reservations');
    const roomsRef = collection(db, 'hotels', hotel.id, 'rooms');
    const typesRef = collection(db, 'hotels', hotel.id, 'room_types');
    const guestsRef = collection(db, 'hotels', hotel.id, 'guests');
    const corpRef = collection(db, 'hotels', hotel.id, 'corporate_accounts');

    const unsubRes = onSnapshot(resRef, (snap) => {
      const allRes = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation));
      // Client-side sorting
      const sortedRes = allRes.sort((a, b) => new Date(b.checkIn).getTime() - new Date(a.checkIn).getTime());
      setReservations(sortedRes);
      setIsFetching(false);
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/reservations`);
      setIsFetching(false);
    });

    const unsubRooms = onSnapshot(roomsRef, (snap) => {
      setRooms(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Room)));
    }, (err) => console.warn("Rooms listener error:", err));

    const unsubTypes = onSnapshot(typesRef, (snap) => {
      setRoomTypes(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as RoomType)));
    }, (err) => console.warn("Room types listener error:", err));

    const unsubGuests = onSnapshot(guestsRef, (snap) => {
      setGuests(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Guest)));
    }, (err) => console.warn("Guests listener error:", err));

    const unsubCorp = onSnapshot(corpRef, (snap) => {
      setCorporateAccounts(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as CorporateAccount)));
    }, (err) => console.warn("Corp accounts listener error:", err));

    const unsubStaff = onSnapshot(collection(db, 'hotels', hotel.id, 'staff'), (snap) => {
      setStaffMembers(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
    }, (err) => console.warn("Staff listener error:", err));

    const unsubBlockings = onSnapshot(collection(db, 'hotels', hotel.id, 'room_blockings'), (snap) => {
      setRoomBlockings(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as RoomBlocking)));
    }, (err) => console.warn("Room blockings listener error:", err));

    const unsubCheckInHist = onSnapshot(collection(db, 'hotels', hotel.id, 'checkin_history'), (snap) => {
      setCheckInHistory(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
    }, (err) => console.warn("CheckIn history listener error:", err));

    const unsubCheckOutHist = onSnapshot(collection(db, 'hotels', hotel.id, 'checkout_history'), (snap) => {
      setCheckOutHistory(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
    }, (err) => console.warn("CheckOut history listener error:", err));

    const unsubRateConfigs = onSnapshot(collection(db, 'hotels', hotel.id, 'rate_configurations'), (snap) => {
      setRateConfigs(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
    }, (err) => console.warn("Rate configs listener error:", err));

    const unsubLedger = onSnapshot(collection(db, 'hotels', hotel.id, 'ledger'), (snap) => {
      setLedgerEntries(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as LedgerEntry)));
      setIsFetching(false);
    }, (err) => {
      console.warn("Ledger listener error:", err);
      setIsFetching(false);
    });

    const unsubPromo = subscribePromotions(hotel.id, (promos) => {
      setAvailablePromotions(promos.filter(p => p.status === 'active'));
    });

    // Additive read-only listener for loyalty accounts to support returning guest recognition & tie-breaking
    const unsubLoyaltyAccounts = onSnapshot(
      collection(db, 'hotels', hotel.id, 'loyaltyAccounts'),
      (snap) => {
        const nextMap: Record<string, LoyaltyAccount> = {};
        snap.docs.forEach((d) => {
          const acc = { id: d.id, ...d.data() } as LoyaltyAccount;
          nextMap[acc.guestId || d.id] = acc;
        });
        setLoyaltyAccountsMap(nextMap);
      },
      () => {
        // Silent fallback if operator role does not have loyalty read permission
      }
    );

    return () => {
      try { unsubRes(); } catch (_) {}
      try { unsubRooms(); } catch (_) {}
      try { unsubTypes(); } catch (_) {}
      try { unsubGuests(); } catch (_) {}
      try { unsubCorp(); } catch (_) {}
      try { unsubStaff(); } catch (_) {}
      try { unsubBlockings(); } catch (_) {}
      try { unsubCheckInHist(); } catch (_) {}
      try { unsubCheckOutHist(); } catch (_) {}
      try { unsubRateConfigs(); } catch (_) {}
      try { unsubLedger(); } catch (_) {}
      try { unsubPromo(); } catch (_) {}
      try { unsubLoyaltyAccounts(); } catch (_) {}
    };
  }, [hotel?.id, profile?.uid]);

  // Evaluate Live Automated Policies (auto-release no-shows, auto-cancel unpaid buffer)
  useEffect(() => {
    if (!hotel || !hotel.id || reservations.length === 0) return;
    const rules = (hotelWithCatalog?.settings || hotel.settings)?.reservations || ({} as any);
    const autoReleaseNoShowEnabled = rules.autoReleaseNoShow !== false;
    const now = new Date();
    const todayStr = format(now, 'yyyy-MM-dd');
    const batchUpdates: Promise<any>[] = [];

    reservations.forEach((res) => {
      if (autoNoShowProcessedRef.current.has(res.id)) return;

      // 1. Auto Cancel Unpaid Buffer
      if (
        (res.status === 'pending' || res.status === 'confirmed') &&
        res.paymentStatus === 'unpaid' &&
        rules.autoCancelUnpaidTimeMinutes &&
        rules.autoCancelUnpaidTimeMinutes > 0
      ) {
        const createdDate = new Date(res.createdAt);
        const minutesDiff = (now.getTime() - createdDate.getTime()) / (1000 * 60);
        if (minutesDiff > rules.autoCancelUnpaidTimeMinutes) {
          autoNoShowProcessedRef.current.add(res.id);
          const p = database.safeUpdate(doc(db, 'hotels', hotel.id, 'reservations', res.id), {
            status: 'cancelled',
            notes: (res.notes || '') + `\n[System Policy] Automatically cancelled due to unpaid buffer timeout of ${rules.autoCancelUnpaidTimeMinutes} mins.`,
            updatedAt: now.toISOString()
          }, {
            hotelId: hotel.id,
            module: 'Reservation Automation',
            action: 'AUTO_CANCEL_UNPAID',
            details: `Auto-cancelled unpaid reservation ${res.id} after buffer expiry`
          }).then(async () => {
            await applyPolicyPenaltyForReservation(
              hotelWithCatalog || hotel,
              res,
              'cancellation_fee',
              profile?.uid || 'system',
              profile ? { uid: profile.uid, email: profile.email, role: profile.role, displayName: profile.displayName } : undefined
            );
          });
          batchUpdates.push(p);
          return;
        }
      }

      // 2. Auto Release No-Shows (guests who did not show up on scheduled arrival date)
      if (
        (res.status === 'pending' || res.status === 'confirmed') &&
        autoReleaseNoShowEnabled
      ) {
        const resCheckInStr = (res.checkIn || '').split('T')[0];
        if (resCheckInStr && resCheckInStr < todayStr) {
          autoNoShowProcessedRef.current.add(res.id);
          const p = database.safeUpdate(doc(db, 'hotels', hotel.id, 'reservations', res.id), {
            status: 'no_show',
            notes: (res.notes || '') + '\n[System Policy] Automatically marked as No-Show due to failure to check-in on scheduled arrival date.',
            updatedAt: now.toISOString()
          }, {
            hotelId: hotel.id,
            module: 'Reservation Automation',
            action: 'AUTO_NO_SHOW',
            details: `Auto-marked reservation ${res.id} as No-Show`
          }).then(async () => {
            // Release held room space if no other checked-in stay occupies the room
            if (res.roomId) {
              const targetRoom = rooms.find(r => r.id === res.roomId);
              const hasActiveCheckIn = reservations.some(
                other => other.id !== res.id && other.roomId === res.roomId && other.status === 'checked_in'
              );
              if (targetRoom && !hasActiveCheckIn && (targetRoom.status === 'occupied' || targetRoom.status === 'reserved')) {
                await database.safeUpdate(doc(db, 'hotels', hotel.id, 'rooms', res.roomId), {
                  status: 'clean',
                  updatedAt: now.toISOString()
                }, {
                  hotelId: hotel.id,
                  module: 'Reservation Automation',
                  action: 'RELEASE_NO_SHOW_ROOM',
                  details: `Released Room ${targetRoom.roomNumber} after No-Show for ${res.guestName}`
                });
              }
            }
            // Enforce Admin Control No-Show Penalty policy if enabled (safe no-op if disabled)
            await applyPolicyPenaltyForReservation(
              hotelWithCatalog || hotel,
              res,
              'no_show_penalty',
              profile?.uid || 'system',
              profile ? { uid: profile.uid, email: profile.email, role: profile.role, displayName: profile.displayName } : undefined
            );
          });
          batchUpdates.push(p);
        }
      }
    });

    if (batchUpdates.length > 0) {
      Promise.all(batchUpdates)
        .then(() => {
          toast.success(`[System Policy] Moved ${batchUpdates.length} missed arrival(s) to No-Show and freed calendar space.`);
        })
        .catch(err => {
          console.error("Failed automated policies execution:", err);
        });
    }
  }, [hotel?.id, reservations, rooms, liveSettings?.reservations, hotel?.settings?.reservations]);

  // Fetch rates when corporate account is selected
  useEffect(() => {
    if (!hotel?.id || !newBooking.corporateId) {
      setActiveCorporateRates([]);
      return;
    }

    const ratesRef = collection(db, 'hotels', hotel.id, 'corporate_accounts', newBooking.corporateId, 'rates');
    const q = query(ratesRef, where('status', '==', 'active'));

    const unsubRates = onSnapshot(q, (snap) => {
      setActiveCorporateRates(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as CorporateRate)));
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/corporate_accounts/${newBooking.corporateId}/rates`);
    });

    return () => {
      try { unsubRates(); } catch (_) {}
    };
  }, [hotel?.id, newBooking.corporateId]);

  useEffect(() => {
    if (!hotel?.id || !showPostponeModal?.corporateId) {
      setPostponeCorporateRates([]);
      return;
    }

    const ratesRef = collection(db, 'hotels', hotel.id, 'corporate_accounts', showPostponeModal.corporateId, 'rates');
    const q = query(ratesRef, where('status', '==', 'active'));
    const unsub = onSnapshot(q, (snap) => {
      setPostponeCorporateRates(snap.docs.map(d => ({ id: d.id, ...d.data() } as CorporateRate)));
    }, () => {
      setPostponeCorporateRates([]);
    });

    return () => {
      try { unsub(); } catch (_) {}
    };
  }, [hotel?.id, showPostponeModal?.corporateId]);

  // Recalculate price when room, dates or corporate account changes
  useEffect(() => {
    const calculatePrices = async () => {
      const selectedRoom = rooms.find(r => r.id === newBooking.roomId);
      if (!selectedRoom || !hotel?.id) return;

      const selectedRoomType = roomTypes.find(t => t.id === selectedRoom.roomTypeId || t.name === selectedRoom.type);
      const primaryRateInfo = resolveApplicableRoomRate({
        room: selectedRoom,
        roomType: selectedRoomType,
        rateConfigs,
        corporateRates: activeCorporateRates,
        corporateId: newBooking.guestType === 'corporate' ? newBooking.corporateId : undefined,
        targetDate: newBooking.checkIn,
        rateOption: selectedRateType as any,
        customRate: customRateAmount
      });

      const pricePerNight = primaryRateInfo.rate;
      const negotiated = primaryRateInfo.rateSource === 'corporate_contract';

      const checkInDateTime = parseLocalDateTime(newBooking.checkIn, newBooking.checkInTime || '14:00');
      const checkOutDateTime = parseLocalDateTime(newBooking.checkOut, newBooking.checkOutTime || '12:00');
      const hours = (checkOutDateTime.getTime() - checkInDateTime.getTime()) / (1000 * 60 * 60);
      const nights = Math.max(1, Math.ceil(hours / 24));
      
      setIsNegotiatedRate(negotiated);
      
      const primaryTotal = pricePerNight * nights;

      const activeTaxes = (hotel?.taxes || []).filter(t => {
        const status = (t.status || '').toLowerCase().trim();
        const category = (t.category || '').toLowerCase().trim();
        return status === 'active' && category !== 'restaurant';
      });
      
      const primaryBaseAmount = primaryTotal;
      
      let primaryTaxTotal = 0;
      let primaryExclusiveTaxTotal = 0;
      const primaryTaxDetails = activeTaxes.map(tax => {
        const amount = tax.isInclusive 
          ? primaryBaseAmount - (primaryBaseAmount / (1 + (tax.percentage / 100)))
          : primaryBaseAmount * (tax.percentage / 100);
        
        primaryTaxTotal += amount;
        if (!tax.isInclusive) {
          primaryExclusiveTaxTotal += amount;
        }
        return { name: tax.name, percentage: tax.percentage, amount, isInclusive: tax.isInclusive };
      });

      // Recalculate additional stays prices
      let additionalStaysChanged = false;
      let totalAdditionalTax = 0;
      let totalAdditionalExclusiveTax = 0;
      
      const updatedAdditionalStays = await Promise.all(newBooking.additionalStays.map(async (stay) => {
        const room = rooms.find(r => r.id === stay.roomId);
        if (!room) return stay;

        const stayRoomType = roomTypes.find(t => t.id === room.roomTypeId || t.name === room.type);
        const stayRateInfo = resolveApplicableRoomRate({
          room,
          roomType: stayRoomType,
          rateConfigs,
          corporateRates: activeCorporateRates,
          corporateId: newBooking.guestType === 'corporate' ? newBooking.corporateId : undefined,
          targetDate: stay.checkIn,
          rateOption: 'auto'
        });
        const stayPrice = stayRateInfo.rate;
        
        const sCheckInDateTime = parseLocalDateTime(stay.checkIn, newBooking.checkInTime || '14:00');
        const sCheckOutDateTime = parseLocalDateTime(stay.checkOut, newBooking.checkOutTime || '12:00');
        const sHours = (sCheckOutDateTime.getTime() - sCheckInDateTime.getTime()) / (1000 * 60 * 60);
        const sNights = Math.max(1, Math.ceil(sHours / 24));
        const stayTotal = stayPrice * sNights;

        // Calculate taxes for this additional stay
        const stayBaseAmount = stayTotal;
        let stayTaxTotal = 0;
        let stayExclusiveTaxTotal = 0;
        const stayTaxDetails = activeTaxes.map(tax => {
          const amount = tax.isInclusive 
            ? stayBaseAmount - (stayBaseAmount / (1 + (tax.percentage / 100)))
            : stayBaseAmount * (tax.percentage / 100);
          
          stayTaxTotal += amount;
          if (!tax.isInclusive) {
            stayExclusiveTaxTotal += amount;
          }
          return { name: tax.name, percentage: tax.percentage, amount, isInclusive: tax.isInclusive };
        });
        totalAdditionalTax += stayTaxTotal;
        totalAdditionalExclusiveTax += stayExclusiveTaxTotal;
        
        // Avoid comparison issues
        const taxDetailsMatch = stay.taxDetails && stayTaxDetails.length === stay.taxDetails.length && 
          stayTaxDetails.every((t, i) => Math.abs(t.amount - stay.taxDetails[i].amount) < 0.01);

        if (Math.abs(stayTotal + stayExclusiveTaxTotal - (stay.totalAmount || 0)) > 0.01 || !taxDetailsMatch) {
          additionalStaysChanged = true;
          return { ...stay, totalAmount: stayTotal + stayExclusiveTaxTotal, taxAmount: stayTaxTotal, taxDetails: stayTaxDetails, exclusiveTaxAmount: stayExclusiveTaxTotal };
        }
        return stay;
      }));

      const additionalRoomTotal = updatedAdditionalStays.reduce((acc, stay) => acc + (stay.totalAmount || 0), 0);
      const totalAmount = primaryTotal + primaryExclusiveTaxTotal + additionalRoomTotal;
      const totalTax = primaryTaxTotal + totalAdditionalTax;

      if (Math.abs(newBooking.totalAmount - totalAmount) > 0.01 || additionalStaysChanged || Math.abs(newBooking.taxAmount - totalTax) > 0.01) {
        setNewBooking(prev => ({
          ...prev,
          totalAmount,
          taxAmount: totalTax,
          taxDetails: primaryTaxDetails,
          additionalStays: updatedAdditionalStays
        }));
      }
    };

    calculatePrices();
  }, [newBooking.roomId, newBooking.checkIn, newBooking.checkOut, newBooking.corporateId, newBooking.guestType, activeCorporateRates, rooms, roomTypes, newBooking.additionalStays, hotel, currency, exchangeRate, selectedRateType, customRateAmount, rateConfigs]);

  useEffect(() => {
    setHasPermissionError(false);
  }, [profile?.uid, hotel?.id]);

  const handleApplyPromoCode = async () => {
    if (!hotel?.id) return;
    if (!promoCodeInput.trim()) {
      toast.error('Please enter a promotional code.');
      return;
    }
    const selectedRoom = rooms.find(r => r.id === newBooking.roomId);
    if (!selectedRoom) {
      toast.error('Please select a room before applying a promotional code.');
      return;
    }
    setIsValidatingPromo(true);

    try {
      const checkInDateTime = parseLocalDateTime(newBooking.checkIn, newBooking.checkInTime || '14:00');
      const checkOutDateTime = parseLocalDateTime(newBooking.checkOut, newBooking.checkOutTime || '12:00');
      const hours = (checkOutDateTime.getTime() - checkInDateTime.getTime()) / (1000 * 60 * 60);
      const nights = Math.max(1, Math.ceil(hours / 24));
      const roomRate = selectedRoom.price || 0;
      const baseRoomAmount = roomRate * nights;
      const subtotal = newBooking.totalAmount > 0 ? newBooking.totalAmount : baseRoomAmount;
      const selectedCorp = newBooking.guestType === 'corporate' && newBooking.corporateId
        ? corporateAccounts.find(c => c.id === newBooking.corporateId)
        : undefined;

      const res = await validatePromotion(hotel.id, promoCodeInput, {
        roomTypeId: selectedRoom.roomTypeId || selectedRoom.type,
        roomId: newBooking.roomId,
        checkIn: newBooking.checkIn,
        checkOut: newBooking.checkOut,
        bookingSource: newBooking.bookingSource || defaultBookingSource?.name || 'Walk-in',
        subtotal,
        roomCharges: baseRoomAmount,
        currency,
        exchangeRate,
        guestType: newBooking.guestType,
        corporateId: newBooking.corporateId,
        corporateName: selectedCorp?.name,
        corporateStatus: selectedCorp?.status,
        isNegotiatedRate
      }, availablePromotions);

      if (res.isValid && res.promotion) {
        setPromoValidationResult({
          status: 'valid',
          message: `Campaign "${res.promotion.name}" applied successfully.`,
          originalCharge: res.originalCharge,
          discountAmount: res.discountAmount,
          revisedCharge: res.revisedCharge
        });
        setNewBooking(prev => ({
          ...prev,
          discountCode: res.promotion!.code,
          promotionId: res.promotion!.id,
          discountAmount: res.discountAmount,
          discountType: 'fixed',
          discountReason: `Promo Code [${res.promotion!.code}]: ${res.promotion!.name}`
        }));
        toast.success(`Promo code "${res.promotion.code}" applied! -${formatCurrency(res.discountAmount, currency, exchangeRate)}`);
      } else {
        setPromoValidationResult({
          status: 'invalid',
          message: res.errorReason || 'Invalid promotional code.'
        });
        toast.error(res.errorReason || 'Invalid promotional code.');
      }
    } catch (err: any) {
      console.error('Validation error:', err);
      setPromoValidationResult({
        status: 'invalid',
        message: err.message || 'Failed to validate code.'
      });
      toast.error(err.message || 'Failed to validate code.');
    } finally {
      setIsValidatingPromo(false);
    }
  };

  const handleRemovePromoCode = () => {
    setPromoCodeInput('');
    setPromoValidationResult({ status: 'idle' });
    setNewBooking(prev => ({
      ...prev,
      discountCode: '',
      promotionId: '',
      discountAmount: 0,
      discountReason: ''
    }));
    toast.info('Promotional code removed.');
  };

  const handleBooking = async () => {
    if (!hotel?.id || !profile || loading) return;

    if (!hasPermission(profile, 'create_reservations', customRoles)) {
      toast.error('Permission denied: You do not have permission to create reservations.');
      return;
    }
    
    const allStays = [
      {
        guestName: newBooking.guestName,
        guestEmail: newBooking.guestEmail,
        guestPhone: newBooking.guestPhone,
        roomId: newBooking.roomId,
        checkIn: newBooking.checkIn,
        checkOut: newBooking.checkOut,
        totalAmount: 0, // Will be recalculated
        guestId: newBooking.guestId,
        idType: newBooking.idType,
        idNumber: newBooking.idNumber,
        address: newBooking.address
      },
      ...newBooking.additionalStays
    ];

    if (allStays.some(s => !s.guestName || !s.roomId)) {
      toast.error("Please fill in all guest names and select rooms.");
      return;
    }

    // Check blacklist (DNR)
    const activeSettings = hotelWithCatalog?.settings || hotel.settings;
    if (activeSettings?.guests?.allowBlacklisting) {
      for (const stay of allStays) {
        if (stay.guestId) {
          const guestObj = guests.find(g => g.id === stay.guestId);
          if (guestObj && (guestObj.tags || []).includes('DNR')) {
            toast.error(`Booking denied: Guest "${stay.guestName}" is blacklisted (DNR).`);
            return;
          }
        }
      }
    }

    // Check for blocked rooms and occupancy
    const preventOverbooking = activeSettings?.reservations?.preventOverbooking ?? true;
    const allowDoubleBookingOverride = activeSettings?.reservations?.allowDoubleBookingOverride ?? false;
    const canOverrideDoubleBooking = allowDoubleBookingOverride && (
      profile.role === 'hotelAdmin' ||
      profile.role === 'superAdmin' ||
      hasPermission(profile, 'bypass_inventory_limits', customRoles)
    );
    
    for (const stay of allStays) {
      if (preventOverbooking && !canOverrideDoubleBooking && !isRoomAvailable(stay.roomId, stay.checkIn, stay.checkOut, reservations, roomBlockings, hotelWithCatalog || hotel)) {
        const room = rooms.find(r => r.id === stay.roomId);
        const activeRes = reservations.find(r => r.roomId === stay.roomId && r.status === 'checked_in');
        if (activeRes) {
          toast.error(`Room ${room?.roomNumber || stay.roomId} is currently occupied by in-house guest "${activeRes.guestName}". Another guest cannot check in until they check out.`);
        } else {
          toast.error(`Room ${room?.roomNumber || stay.roomId} is not available for the selected dates.`);
        }
        return;
      }

      // Hard check: if this stay overlaps with today and the room currently has an active in-house guest
      const activeRes = reservations.find(r => r.roomId === stay.roomId && r.status === 'checked_in');
      if (activeRes) {
        const todayStr = format(new Date(), 'yyyy-MM-dd');
        // Only block if new booking starts today or dates encompass today while someone is actively occupying it
        if (stay.checkIn <= todayStr && stay.checkOut > todayStr) {
          const room = rooms.find(r => r.id === stay.roomId);
          toast.error(`Check-in Blocked: Room ${room?.roomNumber || stay.roomId} is currently occupied by "${activeRes.guestName}". The current guest must check out first before new check-in.`);
          return;
        }
      }
    }

    // Validate Guest Account Deposit payment splits if any
    const totalDepositPay = (newBooking.payments || [])
      .filter((p: any) => p.method === 'deposit' && (Number(p.amount) || 0) > 0)
      .reduce((acc: number, p: any) => acc + (Number(p.amount) || 0), 0);
    if (totalDepositPay > 0) {
      if (!newBooking.guestId) {
        toast.error('Please select the returning guest profile to pay from Guest Account Deposit.');
        return;
      }
      const selectedBookingGuest = guests.find(g => g.id === newBooking.guestId);
      const depValidation = validateDepositApplication(getAvailableGuestDeposit(selectedBookingGuest), totalDepositPay);
      if (!depValidation.isValid) {
        toast.error(depValidation.error || 'Insufficient Guest Account Deposit balance.');
        return;
      }
    }

    setLoading(true);
    try {
      const batch = writeBatch(db);
      const batchCreatedGuests: Guest[] = [];
      const updatedExistingGuestIds = new Set<string>();
      const autoLinkedReturningGuests: Array<{ name: string; reasons: string[]; availablePoints: number }> = [];
      const createdStays: { 
        resId: string; 
        guestId: string; 
        totalAmount: number; 
        roomNumber: string; 
        corporateId?: string;
        discountAmount?: number;
        discountType?: 'fixed' | 'percentage';
        discountReason?: string;
        nights: number;
        checkIn: string;
        checkOut: string;
      }[] = [];
      
      for (const stay of allStays) {
        const selectedRoom = rooms.find(r => r.id === stay.roomId);
        if (!selectedRoom) continue;

        // Calculate individual stay price using uniform applicable rate resolver
        const stayRoomType = roomTypes.find(t => t.id === selectedRoom.roomTypeId || t.name === selectedRoom.type);
        const autoRateInfo = resolveApplicableRoomRate({
          room: selectedRoom,
          roomType: stayRoomType,
          rateConfigs,
          corporateRates: activeCorporateRates,
          corporateId: newBooking.guestType === 'corporate' ? newBooking.corporateId : undefined,
          targetDate: stay.checkIn,
          rateOption: 'auto'
        });
        const originalRate = autoRateInfo.rate;

        const isPrimaryStay = createdStays.length === 0;
        const resolvedRateInfo = isPrimaryStay
          ? resolveApplicableRoomRate({
              room: selectedRoom,
              roomType: stayRoomType,
              rateConfigs,
              corporateRates: activeCorporateRates,
              corporateId: newBooking.guestType === 'corporate' ? newBooking.corporateId : undefined,
              targetDate: stay.checkIn,
              rateOption: selectedRateType as any,
              customRate: customRateAmount
            })
          : autoRateInfo;

        const pricePerNight = resolvedRateInfo.rate;
        const isOverridden = isPrimaryStay && selectedRateType !== 'auto' && pricePerNight !== originalRate;

        if (isOverridden) {
          // Log manual rate override to activityLogs immediately
          await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
            timestamp: new Date().toISOString(),
            userId: profile.uid,
            userEmail: profile.email,
            userName: profile.displayName || profile.email,
            userRole: profile.role,
            action: 'MANUAL_RATE_OVERRIDE',
            module: 'Front Desk',
            resource: `Manual rate override for Room ${selectedRoom.roomNumber}`,
            details: `Staff member ${profile.email} manually overrode room rate for Room ${selectedRoom.roomNumber} from default of ${originalRate} to ${pricePerNight} (Authorized by: ${profile.email}).`,
            hotelId: hotel.id,
            oldValue: originalRate,
            newValue: pricePerNight,
            metadata: {
              roomNumber: selectedRoom.roomNumber,
              roomId: selectedRoom.id,
              authorizedBy: profile.email,
              guestName: stay.guestName,
              originalRate,
              newRate: pricePerNight
            }
          }, {
            hotelId: hotel.id,
            module: 'Front Desk',
            action: 'ACTIVITY_LOG_CREATE',
            details: `Log manual rate override from ${originalRate} to ${pricePerNight} during booking/check-in`
          });
        }

        const checkInDateTime = parseLocalDateTime(stay.checkIn, newBooking.checkInTime || '14:00');
        const checkOutDateTime = parseLocalDateTime(stay.checkOut, newBooking.checkOutTime || '12:00');
        const hours = (checkOutDateTime.getTime() - checkInDateTime.getTime()) / (1000 * 60 * 60);
        const nights = Math.max(1, Math.ceil(hours / 24));
        const baseAmount = pricePerNight * nights;

        // Calculate taxes for this specific stay using shared snapshot-aware formula
        const stayTaxSnapshot = buildReservationTaxSnapshot(hotel?.taxes || []);
        const stayTaxCalc = calculateStayTaxesFromRules(baseAmount, hotel?.taxes || []);
        const stayTaxTotal = stayTaxCalc.taxTotal;
        const stayTaxDetails = stayTaxCalc.taxDetails;
        const totalAmount = stayTaxCalc.totalAmount;

        let guestId = stay.guestId;
        if (!guestId) {
          // Automatically detect returning guest from existing profiles (or earlier stay in this batch)
          // so duplicate guest profiles are avoided and unredeemed loyalty points keep accumulating on one account.
          const returningMatch = findReturningGuestMatch(
            {
              name: stay.guestName,
              email: stay.guestEmail,
              phone: stay.guestPhone,
              idNumber: stay.idNumber,
              idType: stay.idType,
              address: stay.address,
            },
            [...guests, ...batchCreatedGuests],
            loyaltyAccountsMap
          );

          if (returningMatch) {
            guestId = returningMatch.guest.id;
            const isFromExistingPersisted = guests.some((g) => g.id === guestId);
            if (isFromExistingPersisted && !updatedExistingGuestIds.has(guestId)) {
              const missingUpdates = buildMissingGuestFieldUpdates(returningMatch.guest, {
                email: stay.guestEmail,
                phone: stay.guestPhone,
                idType: stay.idType,
                idNumber: stay.idNumber,
                address: stay.address,
              });
              if (Object.keys(missingUpdates).length > 0) {
                batch.update(doc(db, 'hotels', hotel.id, 'guests', guestId), {
                  ...missingUpdates,
                  updatedAt: new Date().toISOString(),
                });
              }
              updatedExistingGuestIds.add(guestId);
              autoLinkedReturningGuests.push({
                name: returningMatch.guest.name || stay.guestName,
                reasons: returningMatch.matchReasons,
                availablePoints: returningMatch.loyaltyAccount?.availablePoints || 0,
              });
            }
          } else {
            const guestRef = doc(collection(db, 'hotels', hotel.id, 'guests'));
            const newGuestPayload = {
              name: stay.guestName,
              email: stay.guestEmail,
              phone: stay.guestPhone,
              idType: stay.idType,
              idNumber: stay.idNumber,
              address: stay.address,
              corporateId: newBooking.corporateId,
              ledgerBalance: 0,
              totalStays: 0,
              totalNights: 0,
              totalSpent: 0,
              preferredBookingSource: newBooking.bookingSource || defaultBookingSource?.name || 'Walk-in',
              createdAt: new Date().toISOString()
            };
            batch.set(guestRef, newGuestPayload);
            guestId = guestRef.id;
            batchCreatedGuests.push({ id: guestId, ...newGuestPayload } as Guest);
          }
        }

        const initialRateSnapshot = buildInitialRateSnapshot({
          checkIn: stay.checkIn,
          nights,
          nightlyRate: pricePerNight,
          rateSource: resolvedRateInfo.rateSource,
          effectiveDate: resolvedRateInfo.effectiveDate
        });

        const resRef = doc(collection(db, 'hotels', hotel.id, 'reservations'));
        const resolvedSource = newBooking.bookingSource || defaultBookingSource?.name || 'Walk-in';
        const resData: any = {
          guestName: stay.guestName,
          guestEmail: stay.guestEmail,
          guestPhone: stay.guestPhone,
          idType: stay.idType,
          idNumber: stay.idNumber,
          address: stay.address,
          guestId,
          corporateId: newBooking.corporateId,
          roomId: stay.roomId,
          roomNumber: selectedRoom.roomNumber,
          checkIn: stay.checkIn,
          checkInTime: newBooking.checkInTime || '14:00',
          checkOut: stay.checkOut,
          checkOutTime: newBooking.checkOutTime || '12:00',
          nights,
          status: 'pending',
          totalAmount,
          taxAmount: stayTaxTotal,
          taxDetails: stayTaxDetails,
          taxSnapshot: stayTaxSnapshot,
          paidAmount: 0, // Initialize to 0, settleLedger will update this
          totalDiscount: 0,
          paymentStatus: 'unpaid',
          notes: newBooking.notes,
          corporateReference: newBooking.corporateReference,
          ledgerBalance: totalAmount,
          nightlyRate: pricePerNight,
          originalNightlyRate: pricePerNight,
          rateSnapshot: initialRateSnapshot,
          autoNightDeduction: (hotelWithCatalog?.settings || hotel?.settings)?.reservations?.autoNightDeduction ?? true,
          numberOfGuests: stay.numberOfGuests || newBooking.numberOfGuests || 1,
          mealPlan: stay.mealPlan || newBooking.mealPlan || 'Bed & Breakfast',
          breakfastEntitlement: stay.breakfastEntitlement || newBooking.breakfastEntitlement || 'Standard Breakfast Included',
          isPrincipalRoom: newBooking.isPrincipalRoom || false,
          bookingSource: resolvedSource,
          source: resolvedSource,
          bookedBy: profile.uid,
          bookedByName: profile.displayName || profile.name || profile.email || 'Front Desk Staff',
          createdAt: new Date().toISOString(),
        };

        // Apply discount to the first reservation in the batch
        if (createdStays.length === 0 && newBooking.discountAmount > 0) {
          resData.discountAmount = newBooking.discountAmount;
          resData.discountType = newBooking.discountType;
          resData.discountReason = newBooking.discountReason;
          if (newBooking.discountCode) {
            resData.discountCode = newBooking.discountCode;
            resData.promotionId = newBooking.promotionId;
          }
          resData.totalDiscount = 0; // Initialize to 0; postToLedger will update it via increment
        }

        // Note: We don't set paidAmount here anymore because settleLedger 
        // (called after batch.commit) will handle the increment correctly.
        // This prevents doubling the paidAmount.

        batch.set(resRef, resData);
        createdStays.push({ 
          resId: resRef.id, 
          guestId, 
          totalAmount, 
          roomNumber: selectedRoom.roomNumber,
          corporateId: newBooking.corporateId,
          discountAmount: createdStays.length === 0 ? newBooking.discountAmount : 0,
          discountType: createdStays.length === 0 ? newBooking.discountType : undefined,
          discountReason: createdStays.length === 0 ? newBooking.discountReason : undefined,
          nights,
          checkIn: stay.checkIn,
          checkOut: stay.checkOut
        });
      }

      await database.commitBatch(hotel.id, batch, {
        module: 'Front Desk',
        action: 'CREATE_BOOKING',
        details: `Created batch of ${allStays.length} bookings for ${newBooking.guestName}`,
        userContext: { uid: profile.uid, email: profile.email, role: profile.role }
      });

      if (autoLinkedReturningGuests.length > 0) {
        const primaryLinked = autoLinkedReturningGuests[0];
        const ptsSummary =
          primaryLinked.availablePoints > 0
            ? ` (${primaryLinked.availablePoints.toLocaleString()} unredeemed loyalty pts preserved & accumulating)`
            : ' (existing stay & loyalty history preserved)';
        toast.info(
          `Returning guest "${primaryLinked.name}" detected via ${primaryLinked.reasons.join(', ')} and linked to existing account${ptsSummary}.`
        );
      }

      // logActivity for each created stay
      for (const stay of createdStays) {
        await logActivity(
          hotel.id,
          profile,
          'RESERVATION_CREATED',
          'Front Desk',
          `Reservation created for ${newBooking.guestName} in Room ${stay.roomNumber} (${stay.nights || 1} nights, ${stay.checkIn} to ${stay.checkOut})`,
          stay.resId,
          null,
          {
            reservationId: stay.resId,
            guestId: stay.guestId,
            roomNumber: stay.roomNumber,
            guestName: newBooking.guestName,
            nights: stay.nights,
            checkIn: stay.checkIn,
            checkOut: stay.checkOut,
            totalAmount: stay.totalAmount
          },
          {
            reservationId: stay.resId,
            guestId: stay.guestId,
            roomNumber: stay.roomNumber,
            guestName: newBooking.guestName
          }
        );
      }
      
      // Post discounts and initial payments to ledger if any
      const stayTargets: Array<{ stay: (typeof createdStays)[number]; remainingOwed: number }> = [];
      for (const stay of createdStays) {
        let finalDiscount = 0;
        if (stay.discountAmount && stay.discountAmount > 0) {
          finalDiscount = stay.discountAmount;
          if (stay.discountType === 'percentage') {
            finalDiscount = (stay.totalAmount * stay.discountAmount) / 100;
          }

          await postToLedger(hotel.id, stay.guestId, stay.resId, {
            amount: finalDiscount,
            type: 'credit',
            category: 'discount',
            description: `Booking Discount (${stay.discountType === 'percentage' ? stay.discountAmount + '%' : formatCurrency(stay.discountAmount, currency, exchangeRate)}): ${stay.discountReason || 'New Booking Discount'}`,
            referenceId: stay.resId,
            postedBy: profile.uid,
            postedByName: profile.displayName || (profile as any).name || profile.email
          }, profile.uid, stay.corporateId, 'cash', {
            uid: profile.uid,
            email: profile.email,
            role: profile.role || 'staff',
            displayName: profile.displayName || (profile as any).name || profile.email || 'Staff'
          });
        }

        stayTargets.push({
          stay,
          remainingOwed: Math.max(0, Number(((stay.totalAmount || 0) - finalDiscount).toFixed(2)))
        });
      }

      const totalPayment = newBooking.payments.reduce((acc: number, p: any) => acc + (p.amount || 0), 0);
      const activeHotelPolicy = hotelWithCatalog || hotel;
      const paymentStaff = resolvePaymentStaffMetadata(activeHotelPolicy, profile);
      const bookingStaffCtx = paymentStaff.userContext || {
        uid: 'system',
        email: '',
        displayName: 'Station Staff',
        role: 'staff',
      };
      if (totalPayment > 0 && stayTargets.length > 0) {
        if (stayTargets.length === 1) {
          const singleStay = stayTargets[0].stay;
          for (const pay of newBooking.payments) {
            if (pay.amount > 0) {
              if ((pay as any).method === 'deposit') {
                await applyGuestDepositToReservation(
                  hotel.id,
                  singleStay.guestId,
                  singleStay.resId,
                  pay.amount,
                  bookingStaffCtx,
                  {
                    description: `Paid from Guest Account Deposit at Booking (Room ${singleStay.roomNumber})`,
                    settlementSource: 'Front Desk'
                  }
                );
              } else {
                await settleLedger(hotel.id, singleStay.guestId, singleStay.resId, pay.amount, pay.method as any, paymentStaff.postedBy, singleStay.corporateId, undefined, undefined, paymentStaff.userContext);
              }
            }
          }
        } else {
          const masterStay = stayTargets[0].stay;
          for (const pay of newBooking.payments) {
            let remainingPay = Number((Number(pay.amount) || 0).toFixed(2));
            if (remainingPay <= 0) continue;

            for (const target of stayTargets) {
              if (remainingPay <= 0.01) break;
              if (target.remainingOwed <= 0.01) continue;

              const allocAmt = Number(Math.min(remainingPay, target.remainingOwed).toFixed(2));
              if (allocAmt <= 0.01) continue;

              const isLinkedChild = target.stay.resId !== masterStay.resId;
              if ((pay as any).method === 'deposit') {
                await applyGuestDepositToReservation(
                  hotel.id,
                  target.stay.guestId,
                  target.stay.resId,
                  allocAmt,
                  bookingStaffCtx,
                  {
                    description: isLinkedChild
                      ? `Paid from Guest Account Deposit (Allocated from Master Room ${masterStay.roomNumber})`
                      : `Paid from Guest Account Deposit (Master Room ${masterStay.roomNumber})`,
                    settlementSource: 'Front Desk',
                    masterReservationId: masterStay.resId,
                    sourceRoomNumber: target.stay.roomNumber,
                    sourceReservationId: target.stay.resId
                  }
                );
              } else {
                await settleLedger(
                  hotel.id,
                  target.stay.guestId,
                  target.stay.resId,
                  allocAmt,
                  pay.method as any,
                  profile.uid,
                  target.stay.corporateId,
                  undefined,
                  undefined,
                  undefined,
                  'Front Desk',
                  isLinkedChild
                    ? {
                        description: `Payment via ${String(pay.method).toUpperCase()} (Allocated from Master Room ${masterStay.roomNumber})`,
                        masterReservationId: masterStay.resId,
                        sourceRoomNumber: target.stay.roomNumber,
                        sourceReservationId: target.stay.resId
                      }
                    : {
                        masterReservationId: masterStay.resId,
                        sourceRoomNumber: masterStay.roomNumber,
                        sourceReservationId: masterStay.resId
                      }
                );
              }

              target.remainingOwed = Number((target.remainingOwed - allocAmt).toFixed(2));
              remainingPay = Number((remainingPay - allocAmt).toFixed(2));
            }

            if (remainingPay > 0.01) {
              if ((pay as any).method === 'deposit') {
                await applyGuestDepositToReservation(
                  hotel.id,
                  masterStay.guestId,
                  masterStay.resId,
                  remainingPay,
                  bookingStaffCtx,
                  {
                    description: `Group Overpayment / Deposit Applied (Master Room ${masterStay.roomNumber})`,
                    settlementSource: 'Front Desk',
                    masterReservationId: masterStay.resId,
                    sourceRoomNumber: masterStay.roomNumber,
                    sourceReservationId: masterStay.resId
                  }
                );
              } else {
                await settleLedger(
                  hotel.id,
                  masterStay.guestId,
                  masterStay.resId,
                  remainingPay,
                  pay.method as any,
                  profile.uid,
                  masterStay.corporateId,
                  undefined,
                  undefined,
                  undefined,
                  'Front Desk',
                  {
                    description: `Group Overpayment / Credit via ${String(pay.method).toUpperCase()} (Master Room ${masterStay.roomNumber})`,
                    masterReservationId: masterStay.resId,
                    sourceRoomNumber: masterStay.roomNumber,
                    sourceReservationId: masterStay.resId
                  }
                );
              }
            }
          }
        }
      }

      // Record promotional code redemption if promo was applied
      if (newBooking.promotionId && newBooking.discountCode && createdStays.length > 0) {
        const firstStay = createdStays[0];
        const selectedCorp = newBooking.guestType === 'corporate' && newBooking.corporateId
          ? corporateAccounts.find(c => c.id === newBooking.corporateId)
          : undefined;

        await recordPromotionRedemption(
          hotel.id,
          newBooking.promotionId,
          {
            reservationId: firstStay.resId,
            guestName: newBooking.guestName,
            roomNumber: firstStay.roomNumber,
            bookingSource: newBooking.bookingSource || defaultBookingSource?.name || 'Walk-in',
            corporateId: newBooking.guestType === 'corporate' ? newBooking.corporateId : undefined,
            corporateName: newBooking.guestType === 'corporate' ? (selectedCorp?.name || 'Corporate Account') : undefined,
            discountAmount: newBooking.discountAmount,
            originalAmount: firstStay.totalAmount,
            finalAmount: Math.max(0, firstStay.totalAmount - newBooking.discountAmount),
            timestamp: new Date().toISOString(),
            appliedBy: profile.uid,
            appliedByName: profile.displayName || profile.name || profile.email
          },
          profile
        );
      }

      // Admin Controls -> Notifications -> New Booking Alerts
      if (createdStays.length > 0 && activeHotelPolicy?.settings?.notifications?.sendReservationAlerts !== false) {
        const roomsLabel = createdStays.map(s => `Room ${s.roomNumber}`).join(', ');
        void createNotification(hotel.id, {
          title: 'New Booking Alert',
          message: `Reservation created for ${newBooking.guestName} (${roomsLabel}, ${newBooking.checkIn} to ${newBooking.checkOut}).`,
          type: 'info',
          userId: 'all',
          route: '/front-desk',
        });
      }

      // Additive: Trigger transactional booking confirmation email for every created stay
      // (server authoritatively resolves email from either the returning guest profile or reservation record)
      if (createdStays.length > 0) {
        try {
          for (const stay of createdStays) {
            if (newBooking.guestEmail?.trim() || stay.guestId) {
              void notifyReservationEmailEvent(hotel.id, stay.resId, 'confirmation');
            }
          }
        } catch (emailErr) {
          console.warn('[FrontDesk] Booking confirmation email trigger skipped:', emailErr);
        }
      }

      setIsBooking(false);
      setSelectedRateType('auto');
      setCustomRateAmount(0);
      setNewBooking({
        guestType: 'individual',
        guestId: '',
        corporateId: '',
        guestName: '',
        guestEmail: '',
        guestPhone: '',
        idType: '',
        idNumber: '',
        address: '',
        roomId: '',
        checkIn: format(new Date(), 'yyyy-MM-dd'),
        checkInTime: '14:00',
        checkOut: format(new Date(Date.now() + 86400000), 'yyyy-MM-dd'),
        checkOutTime: '12:00',
        totalAmount: 0,
        paidAmount: 0,
        paymentStatus: 'unpaid',
        notes: '',
        corporateReference: '',
        discountAmount: 0,
        discountType: 'fixed',
        discountReason: '',
        discountCode: '',
        promotionId: '',
        taxAmount: 0,
        taxDetails: [],
        initialPayment: 0,
        paymentMethod: 'cash',
        payments: [{ amount: 0, method: 'cash' }],
        autoNightDeduction: (hotelWithCatalog?.settings || hotel?.settings)?.reservations?.autoNightDeduction ?? true,
        numberOfGuests: 1,
        mealPlan: 'Bed & Breakfast',
        breakfastEntitlement: 'Standard Breakfast Included',
        isPrincipalRoom: false,
        bookingSource: defaultBookingSource?.name || 'Walk-in',
        additionalStays: [] as any[]
      });
    } catch (err: any) {
      console.error("Booking error:", err.message || safeStringify(err));
      toast.error('Failed to create bookings');
    } finally {
      setLoading(false);
    }
  };

  const deleteReservation = async (res: Reservation) => {
    if (!hotel?.id || !profile || !res?.id) return;
    
    const isAdminUser = profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin' || hasPermission(profile, 'delete_reservation', customRoles) || hasPermission(profile, 'delete_reservations', customRoles);
    if (!isAdminUser) {
      toast.error('Only administrators can delete reservations');
      return;
    }

    const highRiskCheck = canPerformSensitiveAction(hotelWithCatalog || hotel, profile, customRoles, 'permanently deleting a reservation');
    if (!highRiskCheck.allowed) {
      showPolicyBlockedToast(highRiskCheck, 'High-risk action requires administrator authorization');
      return;
    }

    try {
      setLoading(true);
      
      const { deletedEntriesCount } = await deleteReservationWithFinancialReversal(
        hotel.id,
        res,
        { uid: profile.uid, email: profile.email || '', role: profile.role },
        ledgerEntries
      );

      await logActivity(
        hotel.id,
        profile,
        'DELETE_RESERVATION',
        'Front Desk',
        `Deleted reservation for ${res.guestName} (Room ${res.roomNumber || 'N/A'}) with financial reversal (${deletedEntriesCount} ledger entries purged)`,
        res.id,
        res,
        null
      );

      // Reset modal and selection states
      if (showFolioModal?.id === res.id) setShowFolioModal(null);
      if (editingReservation?.id === res.id) setEditingReservation(null);
      setSelectedReservations(prev => prev.filter(id => id !== res.id));

      toast.success('Reservation and associated financial transactions deleted successfully');
    } catch (err: any) {
      console.error("Delete reservation error:", err.message || safeStringify(err));
      toast.error('Failed to delete reservation: ' + (err.message || 'Unknown error'));
    } finally {
      setLoading(false);
    }
  };

  const handleEditReservation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !editingReservation || !profile) return;

    const policy = canEditReservation(hotel, profile, editingReservation, customRoles);
    if (!policy.allowed) {
      showPolicyBlockedToast(policy, 'Editing denied by hotel policy');
      return;
    }

    if (!hasPermission(profile, 'edit_reservation', customRoles) && !hasPermission(profile, 'edit_reservations', customRoles)) {
      toast.error('You do not have permission to edit reservations');
      return;
    }

    // Check if new dates conflict with another reservation or active stay in this room
    const activeEditSettings = hotelWithCatalog?.settings || hotel.settings;
    const preventOverbooking = activeEditSettings?.reservations?.preventOverbooking ?? true;
    const allowDoubleBookingOverride = activeEditSettings?.reservations?.allowDoubleBookingOverride ?? false;
    const canOverrideDoubleBooking = allowDoubleBookingOverride && (
      profile.role === 'hotelAdmin' ||
      profile.role === 'superAdmin' ||
      hasPermission(profile, 'bypass_inventory_limits', customRoles)
    );
    if (!isRoomAvailable(editingReservation.roomId, editForm.checkIn, editForm.checkOut, reservations, roomBlockings, hotelWithCatalog || hotel, editingReservation.id)) {
      const room = rooms.find(r => r.id === editingReservation.roomId);
      const activeRes = reservations.find(r => r.roomId === editingReservation.roomId && r.status === 'checked_in' && r.id !== editingReservation.id);
      if (activeRes) {
        toast.error(`Room ${room?.roomNumber || editingReservation.roomNumber} is occupied by "${activeRes.guestName}". Cannot change dates to overlap with active stay.`);
        return;
      } else if (preventOverbooking && !canOverrideDoubleBooking) {
        toast.error(`The selected dates conflict with another reservation or maintenance block for Room ${room?.roomNumber || editingReservation.roomNumber}.`);
        return;
      }
    }

    try {
      setLoading(true);
      const resRef = doc(db, 'hotels', hotel.id, 'reservations', editingReservation.id);
      
      const newValues: any = {
        checkIn: editForm.checkIn,
        checkOut: editForm.checkOut,
        totalAmount: editForm.totalAmount,
        notes: editForm.notes
      };
      if (editForm.bookingSource) {
        newValues.bookingSource = editForm.bookingSource;
        newValues.source = editForm.bookingSource;
      }

      await database.safeUpdate(resRef, newValues, {
        hotelId: hotel.id,
        module: 'Front Desk',
        action: 'EDIT_RESERVATION',
        details: `Reservation ${editingReservation.id} updated (Dates: ${editForm.checkIn} to ${editForm.checkOut}, Total: ${editForm.totalAmount})`
      });

      await logActivity(
        hotel.id,
        profile,
        'EDIT_RESERVATION',
        'Front Desk',
        `Reservation ${editingReservation.id} updated`,
        editingReservation.id,
        editingReservation,
        { ...editingReservation, ...newValues }
      );

      toast.success('Reservation updated successfully');

      // Additive: Trigger booking_modified email when stay dates or total amount changed
      if (
        editForm.checkIn !== editingReservation.checkIn ||
        editForm.checkOut !== editingReservation.checkOut ||
        Number(editForm.totalAmount) !== Number(editingReservation.totalAmount)
      ) {
        try {
          const modSuffix = `${editForm.checkIn}_${editForm.checkOut}_${Math.round(Number(editForm.totalAmount || 0))}`.replace(/[^a-zA-Z0-9_-]/g, '');
          void notifyReservationEmailEvent(hotel.id, editingReservation.id, 'booking_modified', {
            idempotencySuffix: modSuffix,
          });
        } catch {
          // Non-blocking
        }
      }

      setEditingReservation(null);
    } catch (err: any) {
      console.error("Edit reservation error:", err.message || safeStringify(err));
      toast.error('Failed to update reservation');
    } finally {
      setLoading(false);
    }
  };

  const handleBulkCheckIn = async () => {
    if (!hotel?.id || !profile || selectedReservations.length === 0) return;

    const eligibleReservations = reservations.filter(
      r => selectedReservations.includes(r.id) && (r.status === 'pending' || r.status === 'confirmed')
    );
    if (eligibleReservations.length === 0) return;
    
    const confirm = window.confirm(`Are you sure you want to check in ${eligibleReservations.length} guest${eligibleReservations.length > 1 ? 's' : ''}?`);
    if (!confirm) return;

    try {
      setLoading(true);
      let checkedInCount = 0;
      let skippedCount = 0;
      
      for (const res of eligibleReservations) {
        const room = rooms.find(r => r.id === res.roomId);
        const guest = guests.find(g => g.id === res.guestId);
        const policy = canCheckIn(hotelWithCatalog || hotel, profile, res, room, guest, reservations, customRoles);
        
        if (!policy.allowed) {
          skippedCount++;
          continue;
        }

        await updateReservationStatus(res, 'checked_in');
        checkedInCount++;
      }

      if (checkedInCount > 0) {
        if (skippedCount > 0) {
          toast.success(`Successfully checked in ${checkedInCount} guests (skipped ${skippedCount} due to policies).`);
        } else {
          toast.success(`Successfully checked in ${checkedInCount} guests.`);
        }
        setSelectedReservations([]);
      } else if (skippedCount > 0) {
        toast.error(`Check-in failed for all selected guests due to hotel policies.`);
      }
    } catch (err: any) {
      console.error("Bulk check-in error:", err.message || safeStringify(err));
      toast.error('Failed to perform bulk check-in');
    } finally {
      setLoading(false);
    }
  };

  const handleBulkCheckOut = async () => {
    if (!hotel?.id || !profile || selectedReservations.length === 0) return;

    const eligibleReservations = reservations.filter(
      r => selectedReservations.includes(r.id) && r.status === 'checked_in'
    );
    if (eligibleReservations.length === 0) return;

    if (eligibleReservations.length === 1) {
      const targetRes = eligibleReservations[0];
      const targetLedger = ledgerEntries.filter(e => e.reservationId === targetRes.id);
      const policy = canCheckout(
        hotelWithCatalog,
        profile,
        targetRes,
        targetLedger,
        customRoles
      );
      const pendingReconcileOnly = !policy.allowed && isCheckoutBlockedOnlyByPendingReconciliation(
        policy,
        hotelWithCatalog,
        profile,
        targetRes,
        targetLedger,
        customRoles
      );
      if (!policy.allowed && !pendingReconcileOnly) {
        showPolicyBlockedToast(policy, 'Check-out denied by hotel policy');
        return;
      }
      setCheckoutPreviewRes(targetRes);
      return;
    }

    const confirm = window.confirm(`Are you sure you want to check out ${eligibleReservations.length} guests?`);
    if (!confirm) return;

    try {
      setLoading(true);
      let checkedOutCount = 0;
      let skippedCount = 0;

      for (const res of eligibleReservations) {
        const resLedger = ledgerEntries.filter(e => e.reservationId === res.id);
        const policy = canCheckout(
          hotelWithCatalog,
          profile,
          res,
          resLedger,
          customRoles
        );
        const pendingReconcileOnly = !policy.allowed && isCheckoutBlockedOnlyByPendingReconciliation(
          policy,
          hotelWithCatalog,
          profile,
          res,
          resLedger,
          customRoles
        );
        if (!policy.allowed && !pendingReconcileOnly) {
          skippedCount++;
          continue;
        }

        await updateReservationStatus(res, 'checked_out');
        checkedOutCount++;
      }

      if (checkedOutCount > 0) {
        if (skippedCount > 0) {
          toast.success(`Processed check-out for ${checkedOutCount} guests (skipped ${skippedCount} due to policies).`);
        }
        setSelectedReservations([]);
      } else if (skippedCount > 0) {
        toast.error('Check-out failed for all selected guests due to hotel policies.');
      }
    } catch (err: any) {
      console.error("Bulk check-out error:", err.message || safeStringify(err));
      toast.error('Failed to perform bulk check-out');
    } finally {
      setLoading(false);
    }
  };
  const handleConfirmAction = async () => {
    if (!showConfirmAction || !hotel?.id) return;
    const { res, action } = showConfirmAction;
    
    try {
      setLoading(true);
      if (action === 'delete') {
        await deleteReservation(res);
      } else {
        await updateReservationStatus(res, action);
      }
    } catch (err: any) {
      console.error("Confirm action error:", err.message || safeStringify(err));
    } finally {
      setShowConfirmAction(null);
      setLoading(false);
    }
  };

  const handlePostponeStay = async () => {
    if (!showPostponeModal || !hotel?.id || !newCheckOutDate || !profile) return;
    if (!hasPermission(profile, 'edit_reservation', customRoles) && !hasPermission(profile, 'edit_reservations', customRoles) && !hasPermission(profile, 'extend_stay', customRoles)) {
      toast.error('You do not have permission to extend stays or edit reservations');
      return;
    }
    
    try {
      setLoading(true);
      const res = showPostponeModal;
      
      const oldCheckOut = new Date(res.checkOut);
      const newCheckOut = new Date(newCheckOutDate);
      const extraNights = Math.ceil((newCheckOut.getTime() - oldCheckOut.getTime()) / (1000 * 60 * 60 * 24));
      
      if (extraNights <= 0) {
        toast.error('New check-out date must be after current check-out date');
        return;
      }

      const room = rooms.find(r => r.id === res.roomId);

      // Check conflict with future reservations or maintenance blocks during the extension period
      const extensionConflict = checkStayExtensionConflict(
        res.roomId,
        res.checkOut,
        newCheckOutDate,
        reservations,
        roomBlockings,
        res.id
      );
      if (extensionConflict.hasConflict) {
        toast.error(extensionConflict.reason || `Cannot extend stay. Room ${room?.roomNumber || res.roomNumber} has a conflict during the extension dates.`);
        return;
      }

      // Resolve the currently applicable room rate at extension confirmation time
      const roomType = roomTypes.find(t => t.id === room?.roomTypeId || t.name === room?.type);
      const corpRatesForExt = res.corporateId ? postponeCorporateRates : activeCorporateRates;
      const extRateInfo = resolveApplicableRoomRate({
        room: room || {
          id: res.roomId,
          roomNumber: res.roomNumber,
          type: '',
          price: 0,
          status: 'occupied',
          floor: '',
          capacity: 2
        },
        roomType,
        rateConfigs,
        corporateRates: corpRatesForExt,
        corporateId: res.corporateId,
        targetDate: res.checkOut,
        rateOption: 'auto'
      });

      const resLedger = ledgerEntries.filter(e => e.reservationId === res.id);
      const extensionNightlyRate = extRateInfo.rate > 0
        ? extRateInfo.rate
        : getNightlyRateForStayIndex(res, 1, hotel, resLedger).rate;
      const baseExtraAmount = Number((extraNights * extensionNightlyRate).toFixed(2));

      // Lock extension nights onto rateSnapshot while keeping original nights and original rate untouched
      const updatedRateSnapshot = appendExtensionToRateSnapshot({
        res,
        previousCheckOut: res.checkOut,
        newCheckOut: newCheckOutDate,
        extraNights,
        extensionRate: extensionNightlyRate,
        extensionRateSource: extRateInfo.rate > 0 ? extRateInfo.rateSource : 'extension_rate',
        confirmedBy: profile?.email || profile?.uid,
        hotel,
        ledgerEntries: resLedger
      });

      const prevNightsCount = Math.max(
        1,
        calculateStayDuration(res.checkIn, res.checkOut).bookedNights || res.nights || 1
      );
      const newBookedNights = prevNightsCount + extraNights;
      const preservedOriginalRate = res.originalNightlyRate ?? res.nightlyRate ?? updatedRateSnapshot.originalNightlyRate;

      // Calculate exclusive taxes for the extension using the reservation's snapshotted tax rules
      const effectiveResTaxes = resolveEffectiveReservationTaxes(res, hotel, resLedger).taxes;
      const activeTaxes = effectiveResTaxes.filter(t => {
        const status = (t.status || '').toLowerCase().trim();
        const category = (t.category || '').toLowerCase().trim();
        return status === 'active' && category !== 'restaurant';
      });

      let extraExclusiveTaxTotal = 0;
      activeTaxes.forEach(tax => {
        if (!tax.isInclusive) {
          extraExclusiveTaxTotal += baseExtraAmount * (tax.percentage / 100);
        }
      });

      const newTotalAmount = Number((res.totalAmount + baseExtraAmount + extraExclusiveTaxTotal).toFixed(2));

      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'reservations', res.id), { 
        checkOut: newCheckOutDate,
        nights: newBookedNights,
        totalAmount: newTotalAmount,
        originalNightlyRate: preservedOriginalRate,
        nightlyRate: res.nightlyRate ?? preservedOriginalRate,
        rateSnapshot: updatedRateSnapshot
      }, {
        hotelId: hotel.id,
        module: 'Front Desk',
        action: 'RESERVATION_POSTPONED',
        details: `Stay extension for Res #${(res.id || '').slice(-6)} until ${newCheckOutDate} at ${extensionNightlyRate}/night`
      });

      // Post extension night charges cleanly using indexed night records so future auto-billing never double-charges
      if (res.status === 'checked_in') {
        const updatedResForBilling: Reservation = {
          ...res,
          checkOut: newCheckOutDate,
          nights: newBookedNights,
          totalAmount: newTotalAmount,
          originalNightlyRate: preservedOriginalRate,
          nightlyRate: res.nightlyRate ?? preservedOriginalRate,
          rateSnapshot: updatedRateSnapshot
        };

        if (res.autoNightDeduction !== false) {
          await processAutomatedBillingForReservation(hotel, updatedResForBilling, profile?.uid || 'system', new Date());
        } else {
          const checkOutTime = res.checkOutTime || hotel?.defaultCheckOutTime || '12:00';
          const { checkInDateTime } = BillingService.calculateStayWindow(updatedResForBilling, hotel);
          for (let offset = 0; offset < extraNights; offset++) {
            const nightIndex = prevNightsCount + 1 + offset;
            const nightStart = parseLocalDateTime(format(addDays(checkInDateTime, nightIndex - 1), 'yyyy-MM-dd'), checkOutTime);
            const nightEnd = parseLocalDateTime(format(addDays(checkInDateTime, nightIndex), 'yyyy-MM-dd'), checkOutTime);
            const nightRefId = `${res.id}_NIGHT_${nightIndex}`;
            const alreadyPosted = resLedger.some(e => e.type === 'debit' && e.referenceId === nightRefId);
            if (!alreadyPosted && extensionNightlyRate > 0) {
              await postToLedger(hotel.id, res.guestId || 'unknown', res.id, {
                amount: extensionNightlyRate,
                type: 'debit',
                category: 'room',
                description: `Nightly Room Charge [Extension]: ${res.roomNumber} (Night of ${format(nightStart, 'MMM dd, yyyy')}) (Night ${nightIndex} of ${newBookedNights})`,
                referenceId: nightRefId,
                postedBy: profile?.uid || 'system',
                postedByName: profile?.displayName || (profile as any)?.name || profile?.email,
                chargePeriodStart: nightStart.toISOString(),
                chargePeriodEnd: nightEnd.toISOString(),
                chargeType: 'room_rate',
                rateSegment: 'extension',
                rateSource: extRateInfo.rateSource,
                appliedNightlyRate: extensionNightlyRate,
                effectiveDate: res.checkOut
              } as any, profile?.uid || 'system', res.corporateId, 'cash', profile ? {
                uid: profile.uid,
                email: profile.email,
                role: profile.role || 'staff',
                displayName: profile.displayName || (profile as any).name || profile.email || 'Staff'
              } : undefined);
            }
          }
        }

        if (res.corporateId) {
          await reconcileCorporateAccountBalance(hotel.id, res.corporateId).catch(e =>
            console.warn('[FrontDesk] Post-extension corporate reconciliation notice:', e)
          );
        }
      }

      await logActivity(
        hotel.id,
        profile,
        'STAY_EXTENDED',
        'Front Desk',
        `Stay extended for ${res.guestName} by ${extraNights} night(s) to ${newCheckOutDate} at ${formatCurrency(extensionNightlyRate, currency, exchangeRate)}/night${baseExtraAmount > 0 ? ` (Additional room charge: ${formatCurrency(baseExtraAmount, currency, exchangeRate)})` : ''}`,
        res.id,
        { checkOut: res.checkOut, totalAmount: res.totalAmount },
        { checkOut: newCheckOutDate, totalAmount: newTotalAmount, extraNights, extensionNightlyRate, baseExtraAmount },
        { reservationId: res.id, guestId: res.guestId, roomNumber: res.roomNumber, guestName: res.guestName }
      );

      toast.success('Stay postponed successfully');

      // Additive: Notify guest that their stay has been extended / postponed using freshly committed PMS records
      void (async () => {
        try {
          const fallbackUpdatedRes: Reservation = {
            ...res,
            checkOut: newCheckOutDate,
            nights: newBookedNights,
            totalAmount: newTotalAmount,
            originalNightlyRate: preservedOriginalRate,
            nightlyRate: res.nightlyRate ?? preservedOriginalRate,
            rateSnapshot: updatedRateSnapshot,
          };
          const [freshResSnap, freshLedgerSnap] = await Promise.all([
            getDoc(doc(db, 'hotels', hotel.id, 'reservations', res.id)).catch(() => null),
            getDocs(
              query(
                collection(db, 'hotels', hotel.id, 'ledger'),
                where('reservationId', '==', res.id)
              )
            ).catch(() => null),
          ]);
          const freshRes: Reservation =
            freshResSnap && freshResSnap.exists()
              ? ({ id: freshResSnap.id, ...(freshResSnap.data() as any) } as Reservation)
              : fallbackUpdatedRes;
          const freshLedger: LedgerEntry[] = freshLedgerSnap
            ? freshLedgerSnap.docs.map(d => ({ id: d.id, ...(d.data() as any) } as LedgerEntry))
            : resLedger;
          const authoritativeAccount = calculateReservationAccount(freshRes, hotelWithCatalog, freshLedger);
          const authoritativeTotal = Number(
            Math.max(authoritativeAccount.totalCharges, newTotalAmount).toFixed(2)
          );
          const authoritativePaid = Number(
            Math.max(0, authoritativeAccount.totalPayments - authoritativeAccount.totalRefunds).toFixed(2)
          );
          const authoritativeBalance = Number(
            Math.max(
              0,
              authoritativeTotal -
                authoritativeAccount.totalDiscounts -
                Math.max(
                  0,
                  authoritativeAccount.totalCredits -
                    authoritativeAccount.totalDiscounts -
                    authoritativeAccount.totalRefunds
                )
            ).toFixed(2)
          );

          await notifyPlatformEvent({
            hotelId: hotel.id,
            eventType: 'reservation.stay_extended',
            reservationId: res.id,
            guestId: res.guestId || undefined,
            idempotencyKey: `stay_ext_${res.id}_${newCheckOutDate}_${Math.round(authoritativeTotal * 100)}`,
            metadata: {
              previousCheckOut: res.checkOut,
              newCheckOut: newCheckOutDate,
              extraNights,
              totalNights: newBookedNights,
              extensionNightlyRate,
              additionalCharge: Number((baseExtraAmount + extraExclusiveTaxTotal).toFixed(2)),
              newTotalAmount: authoritativeTotal,
              amountPaid: authoritativePaid,
              outstandingBalance: authoritativeBalance,
              roomNumber: res.roomNumber || undefined,
            },
          });
        } catch {
          // Non-blocking
        }
      })();

      setShowPostponeModal(null);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/reservations`);
      toast.error('Failed to postpone stay');
    } finally {
      setLoading(false);
    }
  };

  const openDiscountModal = (res: Reservation) => {
    setShowDiscountModal(res);
    setModalPromoCode(res.discountCode || '');
    setModalAppliedPromo(null);
    setModalPromoLimit(null);
    setModalPromoFeedback({ status: 'idle' });
    setDiscountData({
      amount: 0,
      type: 'fixed',
      reason: ''
    });
  };

  const handleValidateModalPromo = async (codeToValidate?: string) => {
    const rawCode = codeToValidate !== undefined ? codeToValidate : modalPromoCode;
    if (!hotel?.id || !showDiscountModal) return;
    if (!rawCode.trim()) {
      setModalPromoFeedback({ status: 'invalid', message: 'Please enter or select a promotional code.' });
      return;
    }

    setIsValidatingModalPromo(true);
    setModalPromoFeedback({ status: 'idle' });

    try {
      const res = showDiscountModal;
      const room = rooms.find(r => r.id === res.roomId);
      const stayDuration = calculateStayDuration(res.checkIn, res.checkOut);
      const nights = Math.max(1, res.nights || stayDuration.totalNights || stayDuration.bookedNights || 1);
      const roomCharges = room ? (room.price || 0) * nights : res.totalAmount;
      const subtotal = res.totalAmount > 0 ? res.totalAmount : roomCharges;
      const isCorporate = Boolean(res.corporateId);
      const guestType: 'individual' | 'corporate' = isCorporate ? 'corporate' : 'individual';
      const selectedCorp = isCorporate && res.corporateId
        ? corporateAccounts.find(c => c.id === res.corporateId)
        : undefined;

      const result = await validatePromotion(hotel.id, rawCode, {
        roomTypeId: room?.roomTypeId || room?.type,
        roomId: res.roomId,
        checkIn: res.checkIn,
        checkOut: res.checkOut,
        bookingSource: res.bookingSource || (res as any).source || defaultBookingSource?.name || 'Walk-in',
        subtotal,
        roomCharges,
        currency,
        exchangeRate,
        guestType,
        corporateId: res.corporateId,
        corporateName: selectedCorp?.name,
        corporateStatus: selectedCorp?.status,
        isNegotiatedRate: isCorporate
      }, availablePromotions);

      if (result.isValid && result.promotion) {
        setModalAppliedPromo(result.promotion);
        setModalPromoLimit(result.discountAmount);
        setModalPromoCode(result.promotion.code);
        setModalPromoFeedback({
          status: 'valid',
          message: `Campaign "${result.promotion.name}" (${result.promotion.code}) verified! Maximum discount limit: ${formatCurrency(result.discountAmount, currency, exchangeRate)}.`
        });

        // Set discount type and amount strictly to the promo discount limit
        setDiscountData({
          type: result.promotion.discountType === 'percentage' ? 'percentage' : 'fixed',
          amount: result.promotion.discountType === 'percentage' ? result.promotion.value : result.discountAmount,
          reason: `Promo Code [${result.promotion.code}]: ${result.promotion.name}`
        });

        toast.success(`Promo code "${result.promotion.code}" applied! -${formatCurrency(result.discountAmount, currency, exchangeRate)}`);
      } else {
        setModalAppliedPromo(null);
        setModalPromoLimit(null);
        setModalPromoFeedback({
          status: 'invalid',
          message: result.errorReason || 'Promotional code is not valid for this stay.'
        });
        toast.error(result.errorReason || 'Promotional code is not valid.');
      }
    } catch (err: any) {
      console.error('Modal promo validation error:', err);
      setModalAppliedPromo(null);
      setModalPromoLimit(null);
      setModalPromoFeedback({
        status: 'invalid',
        message: err.message || 'Failed to validate promotional code.'
      });
      toast.error(err.message || 'Failed to validate promotional code.');
    } finally {
      setIsValidatingModalPromo(false);
    }
  };

  const handleClearModalPromo = () => {
    setModalPromoCode('');
    setModalAppliedPromo(null);
    setModalPromoLimit(null);
    setModalPromoFeedback({ status: 'idle' });
    setDiscountData({ amount: 0, type: 'fixed', reason: '' });
  };

  const handleApplyDiscount = async () => {
    if (!showDiscountModal || !hotel?.id || !discountData.amount || !profile) return;
    
    let finalAmount = discountData.amount;
    if (discountData.type === 'percentage') {
      finalAmount = (showDiscountModal.totalAmount * discountData.amount) / 100;
    }

    // Enforce promotional price limit if promo code is applied
    if (modalAppliedPromo && modalPromoLimit !== null) {
      if (finalAmount > modalPromoLimit + 0.01) {
        toast.error(`Discount cannot exceed the promotional limit of ${formatCurrency(modalPromoLimit, currency, exchangeRate)}`);
        return;
      }
      finalAmount = Math.min(finalAmount, modalPromoLimit);
    }

    const policy = canApplyDiscount(hotel, profile, finalAmount, showDiscountModal.totalAmount, customRoles);
    if (!policy.allowed) {
      showPolicyBlockedToast(policy, 'Discount denied by hotel policy');
      return;
    }

    if (!hasPermission(profile, 'edit_reservation', customRoles) && !hasPermission(profile, 'edit_reservations', customRoles)) {
      toast.error('You do not have permission to apply discounts');
      return;
    }
    
    try {
      setLoading(true);
      const res = showDiscountModal;
      
      const discountDesc = modalAppliedPromo 
        ? `Promo Discount [${modalAppliedPromo.code}] (${modalAppliedPromo.name}): ${discountData.reason || modalAppliedPromo.name}`
        : `Discount (${discountData.type === 'percentage' ? discountData.amount + '%' : formatCurrency(discountData.amount, currency, exchangeRate)}): ${discountData.reason || 'Management Discount'}`;
      
      await postToLedger(hotel.id, res.guestId || 'unknown', res.id, {
        amount: finalAmount,
        type: 'credit',
        category: 'discount',
        description: discountDesc,
        referenceId: res.id,
        postedBy: profile.uid,
        postedByName: profile.displayName || (profile as any).name || profile.email
      }, profile.uid, res.corporateId, 'cash', {
        uid: profile.uid,
        email: profile.email,
        role: profile.role || 'staff',
        displayName: profile.displayName || (profile as any).name || profile.email || 'Staff'
      });

      // Record promotion redemption & update reservation if promo code was used
      if (modalAppliedPromo) {
        const isCorporate = Boolean(res.corporateId);
        const selectedCorp = isCorporate && res.corporateId
          ? corporateAccounts.find(c => c.id === res.corporateId)
          : undefined;

        await recordPromotionRedemption(
          hotel.id,
          modalAppliedPromo.id,
          {
            reservationId: res.id,
            guestName: res.guestName,
            roomNumber: res.roomNumber || '',
            bookingSource: res.bookingSource || (res as any).source || defaultBookingSource?.name || 'Walk-in',
            corporateId: isCorporate ? res.corporateId : undefined,
            corporateName: isCorporate ? (selectedCorp?.name || 'Corporate Account') : undefined,
            discountAmount: finalAmount,
            originalAmount: res.totalAmount,
            finalAmount: Math.max(0, res.totalAmount - finalAmount),
            timestamp: new Date().toISOString(),
            appliedBy: profile.uid,
            appliedByName: profile.displayName || profile.name || profile.email
          },
          profile
        );

        const resRef = doc(db, 'hotels', hotel.id, 'reservations', res.id);
        await database.safeUpdate(resRef, {
          discountCode: modalAppliedPromo.code,
          promotionId: modalAppliedPromo.id,
          discountAmount: finalAmount,
          totalDiscount: (res.totalDiscount || 0) + finalAmount,
          discountReason: discountData.reason || `Promo Code [${modalAppliedPromo.code}]`
        }, {
          hotelId: hotel.id,
          module: 'Front Desk',
          action: 'APPLY_PROMO_DISCOUNT',
          details: `Applied promo code "${modalAppliedPromo.code}" discount of ${formatCurrency(finalAmount, currency, exchangeRate)} to reservation ${res.id}`
        });
      }

      await logActivity(
        hotel.id,
        profile,
        'DISCOUNT_APPLIED',
        'Front Desk',
        `Discount applied to reservation ${res.id}${modalAppliedPromo ? ` with promo code ${modalAppliedPromo.code}` : ''}`,
        res.id,
        null,
        { 
          amount: finalAmount, 
          reason: discountData.reason,
          promoCode: modalAppliedPromo?.code,
          promoId: modalAppliedPromo?.id 
        }
      );

      toast.success(modalAppliedPromo ? `Promotional code "${modalAppliedPromo.code}" discount applied!` : 'Discount applied successfully');
      setShowDiscountModal(null);
      handleClearModalPromo();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/ledger`);
      toast.error('Failed to apply discount');
    } finally {
      setLoading(false);
    }
  };

  const runNightlyAudit = async () => {
    if (!hotel?.id || !profile || isAuditing || auditRunningRef.current) return;
    
    try {
      auditRunningRef.current = true;
      setIsAuditing(true);
      let auditCount = 0;
      let totalCharged = 0;

      // 1. Get all checked-in reservations - prefer active in-memory reservations
      const checkedInReservations = reservations.length > 0
        ? reservations.filter(r => r.status === 'checked_in')
        : (await getDocs(query(
            collection(db, 'hotels', hotel.id, 'reservations'),
            where('status', '==', 'checked_in')
          ))).docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation));
      
      for (const res of checkedInReservations) {
        if (!res?.id || !res.guestId || res.autoNightDeduction === false) continue;

        try {
          const result = await processAutomatedBillingForReservation(hotelWithCatalog || hotel, res, profile.uid, new Date());
          if (result.chargedCount > 0) {
            auditCount += result.chargedCount;
            totalCharged += result.totalAmount;
          }
        } catch (resAuditErr) {
          console.warn(`[NightlyAudit] Skipped reservation ${res.id} due to isolated issue:`, resAuditErr);
        }
      }

      if (auditCount > 0) {
        toast.success(`Nightly audit completed. Posted ${auditCount} charges totaling ${formatCurrency(totalCharged, currency, exchangeRate)}.`);
      } else {
        toast.info("Nightly audit completed. No new charges to post.");
      }
      
      // Update hotel last audit date to prevent infinite audit loops on re-render
      await database.safeUpdate(doc(db, 'hotels', hotel.id), {
        lastAuditDate: format(new Date(), 'yyyy-MM-dd')
      }, {
        hotelId: hotel.id,
        module: 'Finance',
        action: 'NIGHTLY_AUDIT_COMPLETED',
        details: 'Nightly audit completed and charges posted'
      });

      // Log audit action
      await logActivity(
        hotel.id,
        profile,
        'NIGHTLY_AUDIT_RUN',
        'Finance',
        `Nightly audit processed ${checkedInReservations.length} stays`,
        undefined,
        null,
        { auditCount, totalCharged }
      );

    } catch (err: any) {
      console.error("Audit error:", err.message || safeStringify(err));
      toast.error(`Failed to run nightly audit: ${err.message || "Unknown error"}`);
    } finally {
      auditRunningRef.current = false;
      setIsAuditing(false);
      setShowNightAuditModal(false);
    }
  };

  const checkAndChargeActiveOverstays = async () => {
    if (!hotel?.id || !profile || auditRunningRef.current || isAuditing || overstayRunningRef.current) return;
    
    // Only run if user has permission to write front desk / ledger entries
    const canChange = profile.role === 'hotelAdmin' || 
                      (profile.role === 'staff' && (profile.permissions || []).includes('frontDesk'));
    if (!canChange) return;

    try {
      overstayRunningRef.current = true;
      const activeCheckedInRes = reservations.filter(res => {
        return Boolean(res?.id && res.status === 'checked_in' && res.autoNightDeduction !== false && res.guestId);
      });

      if (activeCheckedInRes.length === 0) return;

      let chargedCount = 0;
      let totalAmountCharged = 0;

      for (const res of activeCheckedInRes) {
        try {
          const result = await processAutomatedBillingForReservation(hotelWithCatalog || hotel, res, profile.uid, new Date());
          if (result.chargedCount > 0) {
            chargedCount += result.chargedCount;
            totalAmountCharged += result.totalAmount;
          }
        } catch (resOverstayErr) {
          console.warn(`[OverstayCharge] Skipped reservation ${res.id}:`, resOverstayErr);
        }
      }

      if (chargedCount > 0) {
        toast.info(`Auto-charged ${chargedCount} night(s) totaling ${formatCurrency(totalAmountCharged, currency, exchangeRate)} dynamically based on elapsed stay metrics.`);
      }
    } catch (err) {
      console.error("Error auto-charging active stays:", err);
    } finally {
      overstayRunningRef.current = false;
    }
  };

  const updateReservationStatus = async (
    res: Reservation, 
    status: Reservation['status'], 
    skipDebtCheck: boolean = false
  ) => {
    if (!hotel?.id || !profile) return;
    
    // Check if returning guest has debt from previous stay before checking in
    if (status === 'checked_in' && !skipDebtCheck) {
      try {
        const debtCheck = await checkReturningGuestDebt(
          hotel.id,
          res.guestId,
          res.guestEmail,
          res.guestPhone,
          res.guestName
        );
        if (debtCheck.hasDebt) {
          setReturningGuestDebtModalData({
            debts: debtCheck.debts,
            totalDebt: debtCheck.totalDebt,
            reservation: res
          });
          return;
        }
      } catch (err) {
        console.error("Failed to check returning guest debt:", err);
      }
    }

    // Policy checks
    if (status === 'checked_in') {
      // Check if room currently has another active checked-in guest
      const activeStay = reservations.find(r => 
        r.roomId === res.roomId && 
        r.status === 'checked_in' && 
        r.id !== res.id
      );
      if (activeStay) {
        toast.error(`Check-in Blocked: Room ${res.roomNumber} is currently occupied by in-house guest "${activeStay.guestName}". They must check out first before a new guest can check in.`);
        return;
      }

      const room = rooms.find(r => r.id === res.roomId);
      const guest = guests.find(g => g.id === res.guestId);
      const policy = canCheckIn(hotelWithCatalog || hotel, profile, res, room, guest, reservations, customRoles);
      if (!policy.allowed) {
        showPolicyBlockedToast(policy, 'Check-in denied by hotel policy');
        return;
      }
    }

    let pendingCheckoutReconcile = false;
    if (status === 'checked_out') {
      const resLedger = ledgerEntries.filter(e => e.reservationId === res.id);
      const policy = canCheckout(
        hotelWithCatalog,
        profile,
        res,
        resLedger,
        customRoles
      );
      pendingCheckoutReconcile = !policy.allowed && isCheckoutBlockedOnlyByPendingReconciliation(
        policy,
        hotelWithCatalog,
        profile,
        res,
        resLedger,
        customRoles
      );
      if (!policy.allowed && !pendingCheckoutReconcile) {
        showPolicyBlockedToast(policy, 'Check-out denied by hotel policy');
        return;
      }
    }

    if (status === 'cancelled') {
      const policy = canCancelReservation(hotel, profile, res, customRoles);
      if (!policy.allowed) {
        showPolicyBlockedToast(policy, 'Action denied by hotel policy');
        return;
      }
    }

    if (status === 'no_show') {
      const policy = canMarkNoShow(hotel, profile, res, customRoles);
      if (!policy.allowed) {
        showPolicyBlockedToast(policy, 'Action denied by hotel policy');
        return;
      }
    }

    // Permission checks (Rule 2)
    if (status === 'confirmed' && !hasPermission(profile, 'edit_reservations', customRoles) && profile.role !== 'hotelAdmin' && profile.role !== 'superAdmin') {
      toast.error('Permission denied: You do not have permission to edit or confirm reservations.');
      return;
    }
    if (status === 'checked_in' && !hasPermission(profile, 'check_in_guests', customRoles) && profile.role !== 'hotelAdmin' && profile.role !== 'superAdmin') {
      toast.error('Permission denied: You do not have permission to check in guests.');
      return;
    }
    if (status === 'checked_out' && !hasPermission(profile, 'check_out_guests', customRoles) && profile.role !== 'hotelAdmin' && profile.role !== 'superAdmin') {
      toast.error('Permission denied: You do not have permission to check out guests.');
      return;
    }
    if ((status === 'cancelled' || status === 'no_show') && !hasPermission(profile, 'cancel_reservations', customRoles) && profile.role !== 'hotelAdmin' && profile.role !== 'superAdmin') {
      toast.error('Permission denied: You do not have permission to cancel reservations.');
      return;
    }

    try {
      setLoading(true);
      const resRef = doc(db, 'hotels', hotel.id, 'reservations', res.id);
      
      // 1. Update reservation status immediately if not checking out
      if (status !== 'checked_out') {
        const updateData: any = { status };
        const now = new Date();
        const staffName = profile.displayName || profile.name || profile.email || 'Front Desk Staff';
        let frozenSnapshotForCheckIn: any = null;
        if (status === 'checked_in') {
          updateData.checkInDateTime = now.toISOString();
          updateData.actualCheckIn = now.toISOString();
          updateData.checkInTime = format(now, 'HH:mm');
          updateData.checkedInBy = profile.email || 'System';
          updateData.checkedInByName = staffName;
          if (!res.rateSnapshot) {
            const resLedger = ledgerEntries.filter(e => e.reservationId === res.id);
            frozenSnapshotForCheckIn = ensureBaseRateSnapshot(res, hotel, resLedger);
            updateData.rateSnapshot = frozenSnapshotForCheckIn;
            updateData.originalNightlyRate = res.originalNightlyRate ?? frozenSnapshotForCheckIn.originalNightlyRate;
            updateData.nightlyRate = res.nightlyRate ?? frozenSnapshotForCheckIn.originalNightlyRate;
          }
        }

        await database.safeUpdate(resRef, updateData, {
          hotelId: hotel.id,
          module: 'Front Desk',
          action: 'UPDATE_RESERVATION_STATUS',
          details: `Reservation ${res.id} status changed to ${status}`
        });

        const actionTag = status === 'checked_in' ? 'CHECK_IN' : status === 'cancelled' ? 'RESERVATION_CANCELLED' : status === 'no_show' ? 'NO_SHOW_RECORDED' : 'STATUS_CHANGED';
        const actionDesc = status === 'checked_in'
          ? `Guest ${res.guestName} checked in to Room ${res.roomNumber} (Scheduled stay: ${res.checkIn} to ${res.checkOut})`
          : status === 'cancelled'
          ? `Reservation cancelled for ${res.guestName} (Room ${res.roomNumber})`
          : status === 'no_show'
          ? `Guest marked as No-Show: ${res.guestName} (Room ${res.roomNumber})`
          : `Reservation status changed from ${res.status} to ${status}`;

        await logActivity(
          hotel.id,
          profile,
          actionTag,
          'Front Desk',
          actionDesc,
          res.id,
          { status: res.status },
          { status, roomNumber: res.roomNumber, checkIn: res.checkIn, checkOut: res.checkOut },
          { reservationId: res.id, guestId: res.guestId, roomNumber: res.roomNumber, guestName: res.guestName }
        );
      }
      
      // 2. Handle specific status transitions
      if (status === 'checked_in') {
        // Write to Check-In History
        try {
          const now = new Date();
          const checkInHistoryRef = doc(db, 'hotels', hotel.id, 'checkin_history', res.id);
          const staffName = profile.displayName || profile.name || profile.email || 'Front Desk Staff';
          const freshResSnap = await getDoc(resRef);
          const freshData = freshResSnap.data() || res;
          const freshLedger = ledgerEntries.filter(e => e.reservationId === res.id);
          const currentBal = getReservationLiveBalance({ ...res, ...freshData }, hotelWithCatalog, freshLedger);
          await setDoc(checkInHistoryRef, {
            ...res,
            ...freshData,
            id: res.id,
            reservationId: res.id,
            guestId: res.guestId || 'unknown_guest',
            guestName: res.guestName,
            guestEmail: res.guestEmail || '',
            guestPhone: res.guestPhone || '',
            roomNumber: res.roomNumber,
            roomId: res.roomId,
            checkIn: res.checkIn || format(now, 'yyyy-MM-dd'),
            checkInTime: format(now, 'HH:mm'),
            checkInDateTime: now.toISOString(),
            actualCheckIn: now.toISOString(),
            checkOut: res.checkOut,
            checkInTimestamp: now.toISOString(),
            bookedBy: freshData.bookedBy || res.bookedBy || '',
            bookedByName: freshData.bookedByName || (res as any).bookedByName || '',
            checkedInBy: profile.email || profile.uid || 'System',
            checkedInByName: staffName,
            status: 'checked_in',
            ledgerBalance: currentBal,
            totalAmount: freshData.totalAmount || res.totalAmount || 0,
            paidAmount: freshData.paidAmount || res.paidAmount || 0,
            paymentStatus: currentBal <= 0.01 ? 'paid' : (freshData.paidAmount || res.paidAmount || 0) > 0 ? 'partial' : 'unpaid'
          }, { merge: true });
        } catch (err) {
          console.error("Failed to write to checkin_history:", err);
        }

        // Mark room as occupied
        const roomRef = doc(db, 'hotels', hotel.id, 'rooms', res.roomId);
        await database.safeUpdate(roomRef, { status: 'occupied' }, {
          hotelId: hotel.id,
          module: 'Rooms',
          action: 'ROOM_CHECKIN',
          details: `Room ${res.roomNumber} occupied during check-in`
        });
        
        if (res.guestId) {
          // Increment guest totalStays
          const guestRef = doc(db, 'hotels', hotel.id, 'guests', res.guestId);
          await database.safeUpdate(guestRef, {
            totalStays: increment(1)
          }, {
            hotelId: hotel.id,
            module: 'Guests',
            action: 'STAY_COUNT_INCREMENT',
            details: `Incremented stay count for guest ${res.guestId} upon check-in`
          });
          
          // Trigger inventory consumption based on rules
          const selectedRoom = rooms.find(r => r.id === res.roomId);
          const roomType = roomTypes.find(t => t.id === selectedRoom?.roomTypeId || t.name === selectedRoom?.type);
          await roomService.triggerInventoryConsumption(hotel.id, roomType?.id || '', 'check_in', profile.uid);

          // Post ONLY the first night's charge at check-in, if not already posted
          const effectiveResForNight1: Reservation = res.rateSnapshot
            ? res
            : { ...res, rateSnapshot: ensureBaseRateSnapshot(res, hotel) };
          const night1Info = getNightlyRateForStayIndex(effectiveResForNight1, 1, hotel);
          const rate = night1Info.rate;
          const { checkInDateTime } = BillingService.calculateStayWindow(res, hotel);
          const checkOutTime = res.checkOutTime || hotel?.defaultCheckOutTime || '12:00';
          const Start = checkInDateTime;
          const End = parseLocalDateTime(format(addDays(checkInDateTime, 1), 'yyyy-MM-dd'), checkOutTime);
          const startStr = Start.toISOString();
          const endStr = End.toISOString();

          // Query to see if any room charge already exists for this reservation to avoid duplicates
          let alreadyHasRoomCharge = false;
          if (res?.id) {
            const ledgerQ = query(
              collection(db, 'hotels', hotel.id, 'ledger'),
              where('reservationId', '==', res.id),
              where('category', '==', 'room'),
              where('type', '==', 'debit')
            );
            const ledgerSnap = await getDocs(ledgerQ);
            alreadyHasRoomCharge = !ledgerSnap.empty;
          }

          if (!alreadyHasRoomCharge) {
            await postToLedger(hotel.id, res.guestId, res.id, {
              amount: rate,
              type: 'debit',
              category: 'room',
              description: `Room Charge: Room ${res.roomNumber} (Night of ${format(Start, 'MMM dd, yyyy')})`,
              referenceId: `${res.id}_NIGHT_1`,
              postedBy: profile.uid,
              postedByName: profile.displayName || (profile as any).name || profile.email,
              chargePeriodStart: startStr,
              chargePeriodEnd: endStr,
              chargeType: 'room_rate',
              rateSegment: night1Info.segment,
              rateSource: night1Info.rateSource,
              appliedNightlyRate: rate,
              effectiveDate: night1Info.effectiveDate
            } as any, profile.uid, res.corporateId, 'cash', {
              uid: profile.uid,
              email: profile.email,
              role: profile.role || 'staff',
              displayName: profile.displayName || (profile as any).name || profile.email || 'Staff'
            });
          } else {
            console.log(`[CheckIn] Skipped room charge for reservation ${res.id} because one already exists.`);
          }

          // Taxes are automatically posted by postToLedger if it's a room charge

          // Fetch fresh data to avoid stale state issues with auto-deduction
          const [guestSnap, freshResSnap] = await Promise.all([
            getDoc(doc(db, 'hotels', hotel.id, 'guests', res.guestId)),
            getDoc(resRef)
          ]);
          
          if (guestSnap.exists() && freshResSnap.exists()) {
            // Guest & reservation checkin status updated
          }

          if (res.corporateId) {
            await reconcileCorporateAccountBalance(hotel.id, res.corporateId).catch(e =>
              console.warn('[FrontDesk] Post-checkin corporate reconciliation notice:', e)
            );
          }
        }

        // Additive: Trigger transactional check-in email strictly on real transition to checked_in
        if (res.status !== 'checked_in') {
          try {
            void notifyReservationEmailEvent(hotel.id, res.id, 'checked_in');
          } catch (emailErr) {
            console.warn('[FrontDesk] Check-in email trigger skipped:', emailErr);
          }
        }
      } else if (status === 'checked_out') {
        // 1. Authoritative financial reconciliation & stay billing before checkout
        const now = new Date();
        await reconcileAndRepairReservationFinancials(hotel.id, res.id);
        const postReconcileResSnap = await getDoc(resRef);
        const resForBilling = postReconcileResSnap.exists()
          ? ({ ...postReconcileResSnap.data(), id: postReconcileResSnap.id } as Reservation)
          : res;
        await processAutomatedBillingForReservation(hotelWithCatalog || hotel, resForBilling, profile.uid, now);

        // 2. Read true authoritative reconciled balance & ledger directly from database
        const [freshResSnap, freshLedgerSnap] = await Promise.all([
          getDoc(resRef),
          getDocs(query(collection(db, 'hotels', hotel.id, 'ledger'), where('reservationId', '==', res.id))),
        ]);
        const freshResData = { ...(freshResSnap.data() || resForBilling), id: freshResSnap.id } as Reservation;
        const freshLedger = freshLedgerSnap.docs.map(d => ({ id: d.id, ...d.data() } as LedgerEntry));

        // Guard: Never allow checkout to silently discard accrued room or overstay charges that failed to post
        const unpostedCheck = getUnpostedDueStayCharges({
          reservation: freshResData,
          hotel: hotelWithCatalog || hotel,
          ledgerEntries: freshLedger,
          now,
          isPreCheckout: true,
        });
        if (unpostedCheck.hasUnpostedCharges) {
          toast.error(
            `Checkout blocked: ${formatCurrency(unpostedCheck.totalUnpostedAmount, currency, exchangeRate)} in accrued room/overstay charges have not posted to the ledger yet. Please reconcile or post due charges first.`
          );
          setLoading(false);
          return;
        }
        
        // Calculate current ledger balance
        const outstandingBalance = freshResData.ledgerBalance || 0;
        const totalDebits = freshResData.totalAmount || 0;

        // Determine check-out permission based on dynamic hotel settings
        let blockCheckout = false;
        let blockMessage = '';

        if (!res.corporateId || pendingCheckoutReconcile) {
          const policyResult = canCheckout(
            hotelWithCatalog,
            profile,
            { ...freshResData, ledgerBalance: outstandingBalance },
            freshLedger,
            customRoles
          );
          if (!policyResult.allowed) {
            blockCheckout = true;
            blockMessage = policyResult.message || `Full payment is required before checkout. Outstanding balance is ${formatCurrency(outstandingBalance, currency, exchangeRate)}.`;
          }
        }

        if (blockCheckout) {
          toast.error(blockMessage);
          setLoading(false);
          return;
        }

        // Warning Popup Check
        if (!blockCheckout && outstandingBalance > 0.01) {
          if ((hotelWithCatalog?.settings || hotel.settings)?.checkout?.enableUnpaidWarningPopup) {
            const confirmOut = window.confirm(`WARNING: Guest has an outstanding balance of ${formatCurrency(outstandingBalance, currency, exchangeRate)}. Are you sure you want to proceed with checking them out?`);
            if (!confirmOut) {
              setLoading(false);
              return;
            }
          }
        }

        // 3. Update reservation status to checked_out - preserving exact debt (RULE 7)
        const checkoutDateStr = format(now, 'yyyy-MM-dd');
        const checkoutTimeStr = format(now, 'HH:mm');
        const isEarlyCheckout = Boolean(res.checkOut && checkoutDateStr < res.checkOut);
        const earlyCheckoutNights = isEarlyCheckout
          ? Math.max(1, differenceInDays(startOfDay(now), startOfDay(parseTimestampToDate(res.checkIn))))
          : undefined;
        const checkoutStaffName = profile.displayName || profile.name || profile.email || 'Front Desk Staff';
        await database.safeUpdate(resRef, { 
          status: 'checked_out',
          checkOut: checkoutDateStr,
          checkOutTime: checkoutTimeStr,
          checkOutDateTime: now.toISOString(),
          actualCheckOut: now.toISOString(),
          ...(isEarlyCheckout && earlyCheckoutNights !== undefined
            ? { nights: earlyCheckoutNights, overstayNights: 0 }
            : {
                nights: freshResData.nights || res.nights,
                overstayNights: freshResData.overstayNights ?? res.overstayNights ?? 0,
              }),
          checkedOutBy: profile.email || 'System',
          checkedOutByName: checkoutStaffName,
          paymentStatus: freshResData.paymentStatus || (outstandingBalance <= 0.01 ? 'paid' : (freshResData.paidAmount || 0) > 0 ? 'partial' : 'unpaid'),
          financialStatus: outstandingBalance > 0.01 ? ((freshResData.paidAmount || 0) > 0 ? 'PARTIALLY_PAID' : 'OUTSTANDING') : 'SETTLED',
          ledgerBalance: outstandingBalance
        }, {
          hotelId: hotel.id,
          module: 'Front Desk',
          action: 'FINALIZE_CHECKOUT',
          details: `Finalized operational checkout for reservation ${res.id}. Outstanding balance: ${outstandingBalance}`
        });

        await logActivity(
          hotel.id,
          profile,
          'CHECK_OUT',
          'Front Desk',
          `Guest ${res.guestName} checked out of Room ${res.roomNumber}.${outstandingBalance > 0.01 ? ` Outstanding debt preserved: ${formatCurrency(outstandingBalance, currency, exchangeRate)}.` : ' Account balance zero/settled.'}`,
          res.id,
          { status: res.status, ledgerBalance: res.ledgerBalance },
          { status: 'checked_out', ledgerBalance: outstandingBalance, checkOutTime: format(now, 'HH:mm') },
          { reservationId: res.id, guestId: res.guestId, roomNumber: res.roomNumber, guestName: res.guestName }
        );

        // 4. Mark room as dirty or clean based on sync settings
        const syncStatus = (hotelWithCatalog?.settings || hotel.settings)?.housekeeping?.autoSyncStatusAfterCheckout ?? true;
        const roomRef = doc(db, 'hotels', hotel.id, 'rooms', res.roomId);
        await database.safeUpdate(roomRef, { 
          status: syncStatus ? 'dirty' : 'clean',
          housekeepingStatus: syncStatus ? 'dirty' : 'clean',
          currentGuestId: null,
          currentReservationId: null
        }, {
          hotelId: hotel.id,
          module: 'Housekeeping',
          action: 'ROOM_VACATED',
          details: `Room ${res.roomNumber} vacated and marked ${syncStatus ? 'dirty' : 'clean'}`
        });

        // 5. Update Guest Profile Statistics
        if (res.guestId) {
          const guestRef = doc(db, 'hotels', hotel.id, 'guests', res.guestId);
          const duration = calculateStayDuration(
            res.checkIn,
            checkoutDateStr,
            isEarlyCheckout ? 0 : (freshResData.overstayNights ?? res.overstayNights ?? 0),
            'checked_out',
            {
              res: isEarlyCheckout && earlyCheckoutNights !== undefined
                ? { ...freshResData, checkOut: checkoutDateStr, nights: earlyCheckoutNights, overstayNights: 0 }
                : freshResData,
              hotel
            }
          );
          const nights = duration.actualStayedNights;
          await database.safeUpdate(guestRef, {
            totalNights: increment(nights),
            stayHistory: arrayUnion({
              reservationId: res.id,
              roomNumber: res.roomNumber,
              checkIn: res.checkIn,
              checkOut: format(now, 'yyyy-MM-dd'),
              totalAmount: totalDebits,
              outstandingBalance: outstandingBalance
            })
          }, {
            hotelId: hotel.id,
            module: 'Guests',
            action: 'UPDATE_GUEST_STATS',
            details: `Updated stats for guest ${res.guestId} after stay`
          });
        }

        // 6. CRITICAL FINANCIAL LOGIC: DECOUPLE CHECKOUT FROM BALANCE SETTLEMENT
        // Checking out a guest is an operational action (releasing room inventory).
        // Paying a balance is a financial action.
        // A guest checkout must NEVER automatically settle, clear, write off, or reduce any outstanding balance.
        if (outstandingBalance > 0.01) {
          await recordOutstandingDebt(
            hotel.id,
            {
              ...res,
              totalAmount: totalDebits,
              paidAmount: res.paidAmount || 0,
              checkOut: format(now, 'yyyy-MM-dd'),
              ledgerBalance: outstandingBalance
            },
            outstandingBalance,
            profile,
            'Preserved at operational checkout',
            {
              classification: (hotelWithCatalog?.settings || hotel.settings)?.checkout?.autoMarkUnpaidAsDebt
                ? 'bad_debt'
                : 'receivable'
            }
          );

          toast.success(`Guest checked out successfully. Active outstanding balance of ${formatCurrency(outstandingBalance, currency, exchangeRate)} preserved in Outstanding Guest Ledger.`);
        } else {
          await syncOutstandingDebtWithReservation(hotel.id, res.id, {
            statusHint: 'paid',
            reason: 'Checked out with settled balance',
            userContext: {
              uid: profile?.uid,
              displayName: profile?.displayName || (profile as any)?.name || profile?.email,
              role: profile?.role
            }
          }).catch(() => {});
          toast.success('Guest checked out successfully.');

          // Additive non-blocking loyalty accumulation for settled completed stay
          if (res.guestId) {
            const matchedGuestObj = guests.find((g) => g.id === res.guestId);
            void tryAutoAwardLoyaltyOnStayCompletion(
              hotel,
              matchedGuestObj || res.guestId,
              {
                ...res,
                status: 'checked_out',
                checkOut: checkoutDateStr,
                totalAmount: totalDebits,
                ledgerBalance: outstandingBalance,
              },
              profile,
              customRoles
            ).then((awardRes) => {
              if (awardRes.awarded && awardRes.pointsAwarded) {
                toast.success(
                  `Loyalty points accumulated for ${res.guestName}: +${awardRes.pointsAwarded.toLocaleString()} pts (Balance: ${(awardRes.updatedBalance || 0).toLocaleString()} pts).`
                );
              }
            });
          }
        }

        if (res.corporateId) {
          await reconcileCorporateAccountBalance(hotel.id, res.corporateId).catch(e =>
            console.warn('[FrontDesk] Post-checkout corporate reconciliation notice:', e)
          );
        }

        if (outstandingBalance > 0.01 && (hotelWithCatalog?.settings || hotel.settings)?.checkout?.autoGenerateOutstandingInvoice) {
          toast.success(`Outstanding invoice generated and sent to guest email (${res.guestEmail || 'on file'}).`);
        }

        // 7. Schedule Post-Stay Automated Survey (24 hours after checkout)
        try {
          const checkOutStr = format(now, 'yyyy-MM-dd');
          const sendTime = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
          await addDoc(collection(db, 'hotels', hotel.id, 'surveys'), {
            reservationId: res.id,
            guestId: res.guestId || 'unknown_guest',
            guestName: res.guestName,
            guestEmail: res.guestEmail || `${res.guestName.toLowerCase().replace(/\s+/g, '')}@pms-demo.com`,
            roomNumber: res.roomNumber,
            checkoutDate: checkOutStr,
            status: 'scheduled',
            scheduledSendTime: sendTime
          });
          toast.info(`Automated post-stay survey scheduled for dispatch to ${res.guestName} in 24 hours.`);
        } catch (surveyErr) {
          console.error("Failed to automatically schedule post-stay survey:", surveyErr);
        }

        // Write to Check-Out History
        try {
          // Compute outstanding balance using fresh billing data
          const freshResSnapForHist = await getDoc(resRef);
          const freshData = freshResSnapForHist.data() || res;
          
          const checkoutHistoryRef = doc(db, 'hotels', hotel.id, 'checkout_history', res.id);
          await setDoc(checkoutHistoryRef, {
            ...res,
            ...freshData,
            id: res.id,
            reservationId: res.id,
            guestId: res.guestId || 'unknown_guest',
            guestName: res.guestName,
            guestEmail: res.guestEmail || '',
            guestPhone: res.guestPhone || '',
            roomNumber: res.roomNumber,
            roomId: res.roomId,
            nights: (isEarlyCheckout && earlyCheckoutNights !== undefined) ? earlyCheckoutNights : (freshData.nights || res.nights || 1),
            overstayNights: isEarlyCheckout ? 0 : (freshData.overstayNights ?? res.overstayNights ?? 0),
            nightlyRate: res.nightlyRate || 0,
            checkIn: res.checkIn,
            checkOut: checkoutDateStr,
            checkOutTime: checkoutTimeStr,
            checkOutDateTime: now.toISOString(),
            actualCheckOut: now.toISOString(),
            checkOutTimestamp: now.toISOString(),
            bookedBy: freshData.bookedBy || res.bookedBy || '',
            bookedByName: freshData.bookedByName || (res as any).bookedByName || '',
            checkedInBy: freshData.checkedInBy || res.checkedInBy || '',
            checkedInByName: freshData.checkedInByName || (res as any).checkedInByName || '',
            checkedOutBy: profile.email || 'System',
            checkedOutByName: checkoutStaffName,
            status: 'checked_out',
            ledgerBalance: outstandingBalance !== undefined ? outstandingBalance : (freshData.ledgerBalance || 0),
            totalAmount: totalDebits,
            paidAmount: freshData.paidAmount || 0,
            paymentStatus: (freshData.paidAmount || 0) >= totalDebits ? 'paid' : (freshData.paidAmount || 0) > 0 ? 'partial' : 'unpaid'
          }, { merge: true });
        } catch (err) {
          console.error("Failed to write to checkout_history:", err);
        }

        // Additive: Trigger transactional check-out email (and outstanding invoice if configured) on transition to checked_out
        if (res.status !== 'checked_out') {
          try {
            void notifyReservationEmailEvent(hotel.id, res.id, 'checked_out');
            if (outstandingBalance > 0.01 && (hotelWithCatalog?.settings || hotel.settings)?.checkout?.autoGenerateOutstandingInvoice) {
              void notifyPlatformEvent({
                hotelId: hotel.id,
                eventType: 'invoice.issued',
                entityId: `checkout_inv_${res.id}`,
                reservationId: res.id,
                guestId: res.guestId,
                corporateId: res.corporateId,
                metadata: {
                  amount: totalDebits,
                  outstandingBalance,
                  roomNumber: res.roomNumber,
                },
              });
            }
          } catch (emailErr) {
            console.warn('[FrontDesk] Check-out email trigger skipped:', emailErr);
          }
        }
      } else if (status === 'cancelled' || status === 'no_show') {
        // Mark room as clean/vacant
        const roomRef = doc(db, 'hotels', hotel.id, 'rooms', res.roomId);
        await database.safeUpdate(roomRef, { status: 'clean' }, {
          hotelId: hotel.id,
          module: 'Rooms',
          action: 'ROOM_RELEASE',
          details: `Room ${res.roomNumber} released due to cancellation`
        });

        // Enforce Admin Control Policy penalty & trigger transactional email only on real transition
        if (status === 'cancelled' && res.status !== 'cancelled') {
          try {
            const penaltyResult = await applyPolicyPenaltyForReservation(
              hotel,
              res,
              'cancellation_fee',
              profile?.uid || 'system',
              profile ? { uid: profile.uid, email: profile.email, role: profile.role, displayName: profile.displayName } : undefined
            );
            if (penaltyResult.posted) {
              toast.info(`Cancellation fee of ${formatCurrency(penaltyResult.amount, currency, exchangeRate)} posted per hotel policy.`);
            }
          } catch (penaltyErr) {
            console.warn('[FrontDesk] Cancellation fee policy execution skipped:', penaltyErr);
          }
          try {
            void notifyReservationEmailEvent(hotel.id, res.id, 'cancelled');
          } catch (emailErr) {
            console.warn('[FrontDesk] Booking cancellation email trigger skipped:', emailErr);
          }
        } else if (status === 'no_show' && res.status !== 'no_show') {
          try {
            const penaltyResult = await applyPolicyPenaltyForReservation(
              hotel,
              res,
              'no_show_penalty',
              profile?.uid || 'system',
              profile ? { uid: profile.uid, email: profile.email, role: profile.role, displayName: profile.displayName } : undefined
            );
            if (penaltyResult.posted) {
              toast.info(`No-Show penalty of ${formatCurrency(penaltyResult.amount, currency, exchangeRate)} posted per hotel policy.`);
            }
          } catch (penaltyErr) {
            console.warn('[FrontDesk] No-Show penalty policy execution skipped:', penaltyErr);
          }
          try {
            void notifyReservationEmailEvent(hotel.id, res.id, 'no_show');
          } catch (emailErr) {
            console.warn('[FrontDesk] No-show alert trigger skipped:', emailErr);
          }
        }
      }

      // 3. Log action is handled by safeUpdate calls above
      toast.success(`Reservation status updated to ${status.replace('_', ' ')}`);
    } catch (err: any) {
      console.error("Update status error:", err.message || safeStringify(err));
      toast.error('Failed to update status');
    } finally {
      setLoading(false);
    }
  };

  const updatePayment = async (res: Reservation, amount: number) => {
    if (!hotel?.id || !profile) return;
    if (!hasPermission(profile, 'process_payments', customRoles) && !hasPermission(profile, 'receive_payments', customRoles)) {
      toast.error('You do not have permission to process payments');
      return;
    }
    
    try {
      setLoading(true);
      const linkedIdSet = new Set(res.linkedReservationIds || []);
      const linkedForMaster = reservations.filter(
        r =>
          r.id !== res.id &&
          r.status !== 'cancelled' &&
          r.status !== 'no_show' &&
          (linkedIdSet.has(r.id) || r.principalReservationId === res.id)
      );
      const isMasterWithLinks = Boolean(
        (res.isPrincipalRoom || linkedForMaster.length > 0) &&
        (linkedForMaster.length > 0 || (res.linkedReservationIds?.length || 0) > 0)
      );

      if (isMasterWithLinks) {
        await principalRoomService.postGroupPayment(
          hotel.id,
          res,
          [{ amount, method: 'cash' }],
          {
            uid: profile.uid,
            name: profile.displayName || (profile as any).name || profile.email || 'Staff',
            role: profile.role
          },
          {
            isConsolidated: true,
            linkedReservations: linkedForMaster.length > 0 ? linkedForMaster : undefined,
            ledgerEntries,
            hotel
          }
        );
      } else if (res.guestId) {
        // Use settleLedger to record payment and update guest balance
        // settleLedger also updates reservation.paidAmount and paymentStatus automatically
        const paymentStaff = resolvePaymentStaffMetadata(hotelWithCatalog || hotel, profile);
        await settleLedger(
          hotel.id, 
          res.guestId, 
          res.id, 
          amount, 
          'cash', 
          paymentStaff.postedBy,
          res.corporateId,
          undefined,
          undefined,
          paymentStaff.userContext
        );

        try {
          const freshResSnapForPay = await getDoc(doc(db, 'hotels', hotel.id, 'reservations', res.id));
          if (freshResSnapForPay.exists()) {
            const freshData = freshResSnapForPay.data() as Reservation;
            if (freshData.status === 'checked_out') {
              const checkoutHistoryRef = doc(db, 'hotels', hotel.id, 'checkout_history', res.id);
              await setDoc(checkoutHistoryRef, {
                id: res.id,
                reservationId: res.id,
                guestId: res.guestId || 'unknown_guest',
                guestName: res.guestName,
                guestEmail: res.guestEmail || '',
                guestPhone: res.guestPhone || '',
                roomNumber: res.roomNumber,
                roomId: res.roomId,
                checkIn: res.checkIn,
                checkOut: freshData.checkOut || res.checkOut,
                checkOutTime: freshData.checkOutTime || '11:00',
                checkOutTimestamp: new Date().toISOString(),
                bookedBy: res.bookedBy || '',
                checkedOutBy: profile.email || 'System',
                status: 'checked_out',
                ledgerBalance: freshData.ledgerBalance || 0,
                totalAmount: freshData.totalAmount || res.totalAmount,
                paidAmount: freshData.paidAmount || 0,
                paymentStatus: freshData.paymentStatus || 'paid'
              }, { merge: true });

              // Additive non-blocking loyalty accumulation when a checked-out stay becomes settled
              if ((freshData.ledgerBalance ?? 0) <= 0.01 && res.guestId) {
                const matchedGuestObj = guests.find((g) => g.id === res.guestId);
                void tryAutoAwardLoyaltyOnStayCompletion(
                  hotel,
                  matchedGuestObj || res.guestId,
                  { ...res, ...freshData, id: res.id, status: 'checked_out' },
                  profile,
                  customRoles
                ).then((awardRes) => {
                  if (awardRes.awarded && awardRes.pointsAwarded) {
                    toast.success(
                      `Loyalty points accumulated for ${res.guestName}: +${awardRes.pointsAwarded.toLocaleString()} pts (Balance: ${(awardRes.updatedBalance || 0).toLocaleString()} pts).`
                    );
                  }
                });
              }
            }
          }
        } catch (syncErr) {
          console.error("Failed to sync checkout history after payment:", syncErr);
        }
      }

      // Log action handled by settleLedger internals
      toast.success('Payment recorded successfully');
    } catch (err: any) {
      console.error("Payment update error:", err.message || safeStringify(err));
      toast.error('Failed to record payment');
    } finally {
      setLoading(false);
    }
  };

  const transferRoom = async (res: Reservation, newRoomId: string) => {
    if (!hotel?.id || !profile) return;
    const newRoom = rooms.find(r => r.id === newRoomId);
    if (!newRoom) return;

    try {
      setLoading(true);
      
      // Calculate price difference if any
      const oldRoom = rooms.find(r => r.id === res.roomId);
      const oldRoomTypeId = oldRoom?.roomTypeId || roomTypes.find(t => t.name === oldRoom?.type)?.id;
      const newRoomTypeId = newRoom.roomTypeId || roomTypes.find(t => t.name === newRoom.type)?.id;
      
      const oldRoomType = roomTypes.find(t => t.id === oldRoomTypeId);
      const newRoomType = roomTypes.find(t => t.id === newRoomTypeId);
      
      let priceDifference = 0;
      if ((oldRoomType && newRoomType && oldRoomType.id !== newRoomType.id) || (!oldRoomType && !newRoomType && oldRoom && oldRoom.price !== newRoom.price)) {
        // Calculate remaining nights using calendar day difference clamped to booked stay duration
        const totalBookedNights = Math.max(
          1,
          calculateStayDuration(res.checkIn, res.checkOut).bookedNights || res.nights || 1
        );
        const checkOutDay = startOfDay(parseTimestampToDate(res.checkOut));
        const todayDay = startOfDay(new Date());
        const rawRemaining = differenceInDays(checkOutDay, todayDay);
        const remainingNights = Math.min(totalBookedNights, Math.max(1, rawRemaining));
        
        // Use negotiated rate if applicable, otherwise base price (fallback to room price if roomType missing)
        let newPrice = newRoomType?.basePrice ?? newRoom.price ?? 0;
        if (res.corporateId && newRoomType) {
          const rate = activeCorporateRates.find(r => r.roomTypeId === newRoomType.id || r.roomType === newRoomType.name);
          if (rate) newPrice = rate.rate;
        }
        
        let oldPrice = oldRoomType?.basePrice ?? oldRoom?.price ?? 0;
        if (res.corporateId && oldRoomType) {
          const rate = activeCorporateRates.find(r => r.roomTypeId === oldRoomType.id || r.roomType === oldRoomType.name);
          if (rate) oldPrice = rate.rate;
        }

        priceDifference = Math.round((newPrice - oldPrice) * remainingNights * 100) / 100;
      }

      const effectiveTransferTaxes = resolveEffectiveReservationTaxes(res, hotel, resLedger).taxes;
      const activeRoomTaxes = effectiveTransferTaxes.filter(t => {
        const status = (t.status || '').toLowerCase().trim();
        const category = (t.category || '').toLowerCase().trim();
        return (
          status === 'active' &&
          (Number(t.percentage) || 0) > 0 &&
          category !== 'restaurant' &&
          category !== 'f & b' &&
          category !== 'food'
        );
      });
      const exclusiveRoomTaxes = activeRoomTaxes.filter(t => !t.isInclusive);
      const inclusiveRoomTaxes = activeRoomTaxes.filter(t => t.isInclusive);
      const exclusiveRoomTaxPct = exclusiveRoomTaxes.reduce((sum, t) => sum + (Number(t.percentage) || 0), 0);
      const inclusiveRoomTaxPct = inclusiveRoomTaxes.reduce((sum, t) => sum + (Number(t.percentage) || 0), 0);
      const exclusiveTaxDelta =
        priceDifference !== 0 && exclusiveRoomTaxPct > 0
          ? Math.round(Math.round(priceDifference * 100) * (exclusiveRoomTaxPct / 100)) / 100
          : 0;

      // 1. Mark old room as dirty
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'rooms', res.roomId), { 
        status: 'dirty',
        updatedAt: new Date().toISOString()
      }, {
        hotelId: hotel.id,
        module: 'Rooms',
        action: 'UPDATE_ROOM_STATUS',
        details: `Marked room ${res.roomNumber} as dirty after transfer`
      });
      
      // 2. Mark new room as occupied
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'rooms', newRoomId), { 
        status: 'occupied',
        updatedAt: new Date().toISOString()
      }, {
        hotelId: hotel.id,
        module: 'Rooms',
        action: 'UPDATE_ROOM_STATUS',
        details: `Marked room ${newRoom.roomNumber} as occupied after transfer`
      });

      // 3. Update reservation
      const newTotalAmount = Math.round(((res.totalAmount || 0) + priceDifference + exclusiveTaxDelta) * 100) / 100;
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'reservations', res.id), {
        roomId: newRoomId,
        roomNumber: newRoom.roomNumber,
        totalAmount: newTotalAmount,
        updatedAt: new Date().toISOString()
      }, {
        hotelId: hotel.id,
        module: 'Front Desk',
        action: 'ROOM_TRANSFER',
        details: `Transferred reservation ${res.id} to room ${newRoom.roomNumber}`
      });

      // 4. Post transfer note to ledger (preserve gross rate adjustment on inclusive hotels; adjust exclusive taxes symmetrically)
      const staffMeta = {
        uid: profile?.uid,
        email: profile?.email,
        role: profile?.role || 'staff',
        displayName: profile?.displayName || (profile as any)?.name || 'Staff'
      };
      const isInclusiveOnlyRoomTax = exclusiveRoomTaxes.length === 0 && inclusiveRoomTaxes.length > 0;
      const transferDesc = `Room Transfer: From ${res.roomNumber} to ${newRoom.roomNumber}${priceDifference !== 0 ? ` (Price Adj: ${formatCurrency(priceDifference, currency, exchangeRate)})` : ''}`;
      const absDiff = Math.round(Math.abs(priceDifference) * 100) / 100;
      const incNetAmt = inclusiveRoomTaxPct > 0
        ? Math.round((absDiff / (1 + inclusiveRoomTaxPct / 100)) * 100) / 100
        : absDiff;
      const incTaxAmt = Math.round((absDiff - incNetAmt) * 100) / 100;

      await postToLedger(hotel.id, res.guestId || 'unknown', res.id, {
        amount: absDiff,
        type: priceDifference >= 0 ? 'debit' : 'credit',
        category: 'room',
        description: transferDesc,
        referenceId: res.id,
        postedBy: profile.uid,
        ...(isInclusiveOnlyRoomTax || priceDifference < 0
          ? {
              skipAutomaticTax: true,
              ...(isInclusiveOnlyRoomTax
                ? {
                    net_amount: incNetAmt,
                    tax_amount: incTaxAmt,
                    gross_amount: absDiff,
                    tax_mode: 'inclusive' as const,
                    tax_rate: inclusiveRoomTaxPct,
                  }
                : exclusiveRoomTaxPct > 0
                  ? {
                      net_amount: absDiff,
                      tax_amount: Math.abs(exclusiveTaxDelta),
                      gross_amount: Math.round((absDiff + Math.abs(exclusiveTaxDelta)) * 100) / 100,
                      tax_mode: 'exclusive' as const,
                      tax_rate: exclusiveRoomTaxPct,
                    }
                  : {}),
            }
          : {}),
      }, profile.uid, res.corporateId, 'cash', staffMeta);

      // For downgrades under active exclusive room taxes, post matching tax credit adjustments
      if (priceDifference < 0 && exclusiveRoomTaxes.length > 0) {
        for (const taxRule of exclusiveRoomTaxes) {
          const pct = Number(taxRule.percentage) || 0;
          const taxCreditAmt = Math.round(Math.round(absDiff * 100) * (pct / 100)) / 100;
          if (taxCreditAmt > 0) {
            await postToLedger(hotel.id, res.guestId || 'unknown', res.id, {
              amount: taxCreditAmt,
              type: 'credit',
              category: 'tax',
              description: `${taxRule.name} (${pct}%) Credit Adjustment for ${transferDesc}`,
              referenceId: res.id,
              postedBy: profile.uid,
              skipAutomaticTax: true,
              net_amount: absDiff,
              tax_amount: taxCreditAmt,
              gross_amount: Math.round((absDiff + taxCreditAmt) * 100) / 100,
              tax_mode: 'exclusive',
              tax_rate: pct,
            }, profile.uid, res.corporateId, 'cash', staffMeta);
          }
        }
      }

      await logActivity(
        hotel.id,
        profile,
        'ROOM_CHANGED',
        'Front Desk',
        `Guest ${res.guestName} moved from Room ${res.roomNumber} (${oldRoomType?.name || 'Standard'}) to Room ${newRoom.roomNumber} (${newRoomType?.name || 'Standard'})${priceDifference !== 0 ? ` (Rate adjustment: ${formatCurrency(priceDifference, currency, exchangeRate)})` : ''}`,
        res.id,
        { roomId: res.roomId, roomNumber: res.roomNumber },
        { roomId: newRoomId, roomNumber: newRoom.roomNumber, priceDifference },
        { reservationId: res.id, guestId: res.guestId, roomNumber: newRoom.roomNumber, guestName: res.guestName }
      );

      // 5. Log action is handled by safeUpdate/postToLedger internals
      toast.success(`Transferred to Room ${newRoom.roomNumber}`);

      // Additive: Notify guest of room transfer confirmation
      try {
        void notifyPlatformEvent({
          hotelId: hotel.id,
          eventType: 'reservation.room_transferred',
          reservationId: res.id,
          guestId: res.guestId || undefined,
          idempotencyKey: `room_xfer_${res.id}_${res.roomNumber || 'old'}_${newRoom.roomNumber}_${Math.round(Number(newTotalAmount || 0) * 100)}`,
          metadata: {
            previousRoomNumber: res.roomNumber,
            previousRoomType: oldRoomType?.name || undefined,
            roomNumber: newRoom.roomNumber,
            newRoomType: newRoomType?.name || undefined,
            priceDifference,
            newTotalAmount,
          },
        });
      } catch {
        // Non-blocking
      }

      setShowTransferModal(null);
    } catch (err: any) {
      handleFirestoreError(err, OperationType.UPDATE, `hotels/${hotel.id}/reservations/${res.id}`);
      toast.error('Failed to transfer room');
    } finally {
      setLoading(false);
    }
  };

  const postCharge = async () => {
    if (!hotel?.id || !profile || !showChargeModal) return;
    const res = showChargeModal;

    try {
      setLoading(true);
      
      // Calculate final amount after discount
      let discountAmount = 0;
      if (chargeDetails.discount > 0) {
        if (chargeDetails.discountType === 'percentage') {
          discountAmount = (chargeDetails.amount * chargeDetails.discount) / 100;
        } else {
          discountAmount = chargeDetails.discount;
        }
      }
      
      const finalAmount = chargeDetails.amount - discountAmount;

      // 1. Post the main charge
      await postToLedger(hotel.id, res.guestId || 'unknown', res.id, {
        amount: finalAmount,
        type: 'debit',
        category: chargeDetails.category,
        description: `${chargeDetails.description}${discountAmount > 0 ? ` (Discounted from ${formatCurrency(chargeDetails.amount, currency, exchangeRate)})` : ''}`,
        referenceId: res.id,
        postedBy: profile.uid,
        postedByName: profile.displayName || (profile as any).name || profile.email
      }, profile.uid, res.corporateId, 'cash', {
        uid: profile.uid,
        email: profile.email,
        role: profile.role || 'staff',
        displayName: profile.displayName || (profile as any).name || profile.email || 'Staff'
      });

      // 2. Log action is handled by postToLedger internals
      setShowChargeModal(null);
      setChargeDetails({ 
        amount: 0, 
        category: 'restaurant', 
        description: '',
        discount: 0,
        discountType: 'fixed'
      });
      toast.success('Charge posted successfully');
    } catch (err: any) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/ledger`);
      toast.error(err?.message || 'Failed to post charge');
    } finally {
      setLoading(false);
    }
  };

  const handleExport = (type: 'rooms' | 'arrivals' | 'checkins' | 'checkouts' | 'inhouse' | 'all_time_booked_guests') => {
    if (!hasPermission(profile, 'export_reports', customRoles) && profile?.role !== 'hotelAdmin' && profile?.role !== 'superAdmin') {
      toast.error('Permission denied: You do not have permission to export reports.');
      return;
    }
    const todayStr = format(new Date(), 'yyyy-MM-dd');
    let dataToExport: any[] = [];
    let filename = '';

    switch (type) {
      case 'rooms':
        dataToExport = rooms.map(r => ({
          Room: r.roomNumber,
          Type: r.type,
          Status: r.status,
          Floor: r.floor,
          Amenities: (r.amenities || []).join(', ')
        }));
        filename = `room_status_${todayStr}.csv`;
        break;
      case 'arrivals':
        dataToExport = reservations
          .filter(r => r.status === 'pending' && r.checkIn === todayStr)
          .map(r => ({
            Guest: r.guestName,
            Room: r.roomNumber,
            CheckIn: r.checkIn,
            CheckOut: r.checkOut,
            Amount: r.totalAmount,
            Status: r.status
          }));
        filename = `arrivals_${todayStr}.csv`;
        break;
      case 'checkins':
        dataToExport = reservations
          .filter(r => r.status === 'checked_in' && r.checkIn === todayStr)
          .map(r => ({
            Guest: r.guestName,
            Room: r.roomNumber,
            CheckIn: r.checkIn,
            CheckOut: r.checkOut,
            Amount: r.totalAmount,
            Status: r.status
          }));
        filename = `checkins_${todayStr}.csv`;
        break;
      case 'checkouts':
        dataToExport = reservations
          .filter(r => r.status === 'checked_out' && r.checkOut === todayStr)
          .map(r => ({
            Guest: r.guestName,
            Room: r.roomNumber,
            CheckIn: r.checkIn,
            CheckOut: r.checkOut,
            Amount: r.totalAmount,
            Status: r.status
          }));
        filename = `checkouts_${todayStr}.csv`;
        break;
      case 'inhouse':
        dataToExport = reservations
          .filter(r => r.status === 'checked_in')
          .map(r => ({
            Guest: r.guestName,
            Room: r.roomNumber,
            CheckIn: r.checkIn,
            CheckOut: r.checkOut,
            Amount: r.totalAmount,
            Status: r.status
          }));
        filename = `inhouse_${todayStr}.csv`;
        break;
      case 'all_time_booked_guests': {
        const guestById = new Map(guests.map(g => [g.id, g]));
        const guestByEmail = new Map(
          guests
            .filter(g => g.email && g.email.trim())
            .map(g => [g.email.trim().toLowerCase(), g])
        );
        const aggregated = new Map<string, {
          name: string;
          email: string;
          phone: string;
          totalBookings: number;
          completedStays: number;
          cancelled: number;
          noShows: number;
          firstCheckIn: string;
          lastCheckIn: string;
          rooms: Set<string>;
          sources: Set<string>;
          totalBookedAmount: number;
          totalPaidAmount: number;
        }>();

        reservations.forEach((res) => {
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

          const existing = aggregated.get(key) || {
            name,
            email,
            phone,
            totalBookings: 0,
            completedStays: 0,
            cancelled: 0,
            noShows: 0,
            firstCheckIn: '',
            lastCheckIn: '',
            rooms: new Set<string>(),
            sources: new Set<string>(),
            totalBookedAmount: 0,
            totalPaidAmount: 0,
          };

          existing.totalBookings += 1;
          if (res.status === 'checked_out') existing.completedStays += 1;
          if (res.status === 'cancelled') existing.cancelled += 1;
          if (res.status === 'no_show') existing.noShows += 1;
          if (res.roomNumber) existing.rooms.add(String(res.roomNumber));
          if (res.bookingSource) existing.sources.add(String(res.bookingSource));
          existing.totalBookedAmount += Number(res.totalAmount || 0);
          existing.totalPaidAmount += Number(res.paidAmount || 0);

          const checkInStr = (res.checkIn || '').split('T')[0];
          if (checkInStr) {
            if (!existing.firstCheckIn || checkInStr < existing.firstCheckIn) {
              existing.firstCheckIn = checkInStr;
            }
            if (!existing.lastCheckIn || checkInStr > existing.lastCheckIn) {
              existing.lastCheckIn = checkInStr;
            }
          }
          aggregated.set(key, existing);
        });

        dataToExport = Array.from(aggregated.values())
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(item => ({
            'Guest Name': item.name,
            Email: item.email || '-',
            Phone: item.phone || '-',
            'Total Bookings (All-Time)': item.totalBookings,
            'Completed Stays': item.completedStays,
            Cancelled: item.cancelled,
            'No-Shows': item.noShows,
            'First Check-In': item.firstCheckIn || '-',
            'Last Check-In': item.lastCheckIn || '-',
            'Rooms Booked': Array.from(item.rooms).join(', ') || '-',
            'Booking Sources': Array.from(item.sources).join(', ') || '-',
            'Total Booked Amount': item.totalBookedAmount,
            'Total Paid': item.totalPaidAmount,
          }));
        filename = `all_time_booked_guests_${todayStr}.csv`;
        break;
      }
    }

    if (dataToExport.length === 0) {
      toast.error('No data to export for this category');
      return;
    }

    exportToCSV(dataToExport, filename);
    toast.success(
      type === 'all_time_booked_guests'
        ? `Exported ${dataToExport.length} all-time booked guests`
        : `${type.charAt(0).toUpperCase() + type.slice(1)} exported successfully`
    );
  };

  const getCheckoutPreviewData = (res: Reservation) => {
    const resLedger = ledgerEntries.filter(e => e.reservationId === res.id);
    const billing = calculateBilling(res, hotelWithCatalog, resLedger);
    const taxDisplay = computeReservationTaxAwareDisplay(res, hotelWithCatalog, resLedger, {
      taxVisibilityField: 'showOnFolio',
    });
    const { checkOutDateTime, originalNights } = BillingService.calculateStayWindow(res, hotelWithCatalog);
    const nightlyRate = res.nightlyRate || (originalNights > 0 ? (res.totalAmount / originalNights) : 0) || 0;
    
    const policy = hotel?.overstayPolicy || 'grace';
    const gracePeriodMinutes = (hotelWithCatalog?.settings || hotel?.settings)?.checkout?.gracePeriod ?? 0;
    
    const currentTime = new Date();
    const minutesPast = Math.max(0, (currentTime.getTime() - checkOutDateTime.getTime()) / (1000 * 60));
    const hoursPast = minutesPast / 60;
    
    const isLateCheckout = minutesPast > gracePeriodMinutes;
    const overstayCharge = billing.overstayCharge || 0;
    
    return {
      billing,
      taxDisplay,
      checkOutDateTime,
      originalNights,
      nightlyRate,
      policy,
      gracePeriodMinutes,
      currentTime,
      minutesPast,
      hoursPast,
      isLateCheckout,
      overstayCharge,
    };
  };

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-6 sm:space-y-8">
      <header className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-zinc-50 tracking-tight">Front Desk</h1>
          <p className="text-xs sm:text-sm text-zinc-500">Manage bookings and guest check-ins</p>
        </div>
        <div className="flex items-center gap-3">
          {((hotelWithCatalog?.settings || hotel?.settings)?.reporting?.allowExports ?? true) && (hasPermission(profile, 'export_reports', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
            <div className="relative group">
              <button className="flex items-center gap-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-50 px-4 py-2 rounded-xl font-medium transition-all active:scale-95">
                <Download size={18} />
                Export
              </button>
              <div className="absolute right-0 mt-2 w-48 bg-zinc-900 border border-zinc-800 rounded-xl shadow-xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all z-50 overflow-hidden">
                <button onClick={() => handleExport('rooms')} className="w-full text-left px-4 py-2 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-50 transition-colors">Room Status</button>
                <button onClick={() => handleExport('arrivals')} className="w-full text-left px-4 py-2 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-50 transition-colors">Today's Arrivals</button>
                <button onClick={() => handleExport('checkins')} className="w-full text-left px-4 py-2 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-50 transition-colors">Today's Check-ins</button>
                <button onClick={() => handleExport('checkouts')} className="w-full text-left px-4 py-2 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-50 transition-colors">Today's Check-outs</button>
                <button onClick={() => handleExport('inhouse')} className="w-full text-left px-4 py-2 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-50 transition-colors">In-House Guests</button>
                <div className="border-t border-zinc-800 my-1" />
                <button onClick={() => handleExport('all_time_booked_guests')} className="w-full text-left px-4 py-2 text-sm text-emerald-400 hover:bg-zinc-800 hover:text-emerald-300 font-medium transition-colors">All-Time Booked Guests</button>
              </div>
            </div>
          )}
          {(hasPermission(profile, 'run_night_audit', customRoles) || hasPermission(profile, 'nightly_audit', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
            <button 
              onClick={() => setShowNightAuditModal(true)}
              disabled={isAuditing}
              className="p-2 text-zinc-500 hover:text-zinc-50 hover:bg-zinc-800 rounded-lg transition-all disabled:opacity-50"
              title="Run Nightly Audit"
            >
              <RefreshCw size={18} className={cn(isAuditing && "animate-spin")} />
            </button>
          )}
          {((hotelWithCatalog?.settings || hotel?.settings)?.reservations?.allowWalkIn ?? true) && hasPermission(profile, 'create_reservations', customRoles) && (
            <>
              <button 
                onClick={() => setShowAvailableRooms(true)}
                className="bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 px-3.5 py-2 rounded-lg font-bold flex items-center justify-center gap-2 transition-all active:scale-95 shadow-sm cursor-pointer"
                title="Check Live & Future Room Availability"
              >
                <CheckCircle2 size={18} />
                <span>Available Rooms</span>
              </button>
              <button 
                onClick={() => {
                  setNewBooking({
                    guestName: '',
                    guestEmail: '',
                    guestPhone: '',
                    idType: '',
                    idNumber: '',
                    address: '',
                    roomId: '',
                    checkIn: format(new Date(), 'yyyy-MM-dd'),
                    checkInTime: hotel?.defaultCheckInTime || '14:00',
                    checkOut: format(addDays(new Date(), 1), 'yyyy-MM-dd'),
                    checkOutTime: hotel?.defaultCheckOutTime || '12:00',
                    guestType: 'corporate',
                    corporateId: '',
                    guestId: '',
                    totalAmount: 0,
                    paidAmount: 0,
                    paymentStatus: 'unpaid' as const,
                    notes: '',
                    corporateReference: '',
                    discountAmount: 0,
                    discountType: 'fixed',
                    discountReason: '',
                    discountCode: '',
                    promotionId: '',
                    taxAmount: 0,
                    taxDetails: [],
                    initialPayment: 0,
                    paymentMethod: 'cash',
                    payments: [{ amount: 0, method: 'cash' }],
                    autoNightDeduction: (hotelWithCatalog?.settings || hotel?.settings)?.reservations?.autoNightDeduction ?? true,
                    numberOfGuests: 1,
                    mealPlan: 'Bed & Breakfast',
                    breakfastEntitlement: 'Standard Breakfast Included',
                    isPrincipalRoom: false,
                    bookingSource: activeBookingSources.some(s => s.name.toLowerCase() === 'corporate') ? 'Corporate' : (defaultBookingSource?.name || 'Walk-in'),
                    additionalStays: [] as any[],
                  });
                  setIsBooking(true);
                }}
                className="hidden sm:flex bg-zinc-900 border border-zinc-800 text-zinc-50 px-4 py-2 rounded-lg font-bold items-center justify-center gap-2 hover:bg-zinc-800 transition-all active:scale-95"
              >
                <Building2 size={18} className="text-emerald-500" />
                Corporate Booking
              </button>
              <button 
                onClick={() => {
                  setNewBooking({
                    guestName: '',
                    guestEmail: '',
                    guestPhone: '',
                    idType: '',
                    idNumber: '',
                    address: '',
                    roomId: '',
                    checkIn: format(new Date(), 'yyyy-MM-dd'),
                    checkInTime: hotel?.defaultCheckInTime || '14:00',
                    checkOut: format(addDays(new Date(), 1), 'yyyy-MM-dd'),
                    checkOutTime: hotel?.defaultCheckOutTime || '12:00',
                    guestType: 'individual',
                    corporateId: '',
                    guestId: '',
                    totalAmount: 0,
                    paidAmount: 0,
                    paymentStatus: 'unpaid' as const,
                    notes: '',
                    corporateReference: '',
                    discountAmount: 0,
                    discountType: 'fixed',
                    discountReason: '',
                    discountCode: '',
                    promotionId: '',
                    taxAmount: 0,
                    taxDetails: [],
                    initialPayment: 0,
                    paymentMethod: 'cash',
                    payments: [{ amount: 0, method: 'cash' }],
                    autoNightDeduction: (hotelWithCatalog?.settings || hotel?.settings)?.reservations?.autoNightDeduction ?? true,
                    numberOfGuests: 1,
                    mealPlan: 'Bed & Breakfast',
                    breakfastEntitlement: 'Standard Breakfast Included',
                    isPrincipalRoom: false,
                    bookingSource: defaultBookingSource?.name || 'Walk-in',
                    additionalStays: [] as any[]
                  });
                  setIsBooking(true);
                }}
                className="w-full sm:w-auto bg-emerald-500 text-black px-4 py-2 rounded-lg font-bold flex items-center justify-center gap-2 hover:bg-emerald-400 transition-all active:scale-95"
              >
                <Plus size={18} />
                New Booking
              </button>
            </>
          )}
        </div>
      </header>

      {/* Room Status Legend */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        <div className="bg-zinc-900 border border-zinc-800 p-3 sm:p-4 rounded-xl">
          <div className="text-[9px] font-bold text-zinc-500 uppercase tracking-wider mb-1">Total Rooms</div>
          <div className="text-lg sm:text-xl font-bold text-zinc-50">{roomStats.total}</div>
        </div>
        <div 
          onClick={() => setShowAvailableRooms(true)}
          className="bg-zinc-900 hover:bg-zinc-800/80 border border-zinc-800 hover:border-emerald-500/40 p-3 sm:p-4 rounded-xl cursor-pointer transition-all active:scale-[0.98] group"
          title="Click to view all available rooms"
        >
          <div className="text-[9px] font-bold text-emerald-500 uppercase tracking-wider mb-1 flex items-center justify-between">
            <span>Available</span>
            <span className="text-[8px] font-bold text-zinc-500 group-hover:text-emerald-400">View All →</span>
          </div>
          <div className="text-lg sm:text-xl font-bold text-zinc-50">{roomStats.available}</div>
        </div>
        <div className="bg-zinc-900 border border-zinc-800 p-3 sm:p-4 rounded-xl">
          <div className="text-[9px] font-bold text-blue-500 uppercase tracking-wider mb-1">Occupied</div>
          <div className="text-lg sm:text-xl font-bold text-zinc-50">{roomStats.occupied}</div>
        </div>
        <div className="bg-zinc-900 border border-zinc-800 p-3 sm:p-4 rounded-xl">
          <div className="text-[9px] font-bold text-amber-500 uppercase tracking-wider mb-1">Dirty</div>
          <div className="text-lg sm:text-xl font-bold text-zinc-50">{roomStats.dirty}</div>
        </div>
        <div className="bg-zinc-900 border border-zinc-800 p-3 sm:p-4 rounded-xl">
          <div className="text-[9px] font-bold text-red-500 uppercase tracking-wider mb-1">Maintenance</div>
          <div className="text-lg sm:text-xl font-bold text-zinc-50">{roomStats.maintenance}</div>
        </div>
      </div>

      {/* Alerts Section */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {reservations.filter(r => {
          if (r.status !== 'checked_in') return false;
          const today = format(new Date(), 'yyyy-MM-dd');
          return r.checkOut < today;
        }).length > 0 && (
          <div className="bg-red-500/10 border border-red-500/20 p-4 rounded-xl flex items-center gap-4">
            <div className="w-10 h-10 bg-red-500/20 rounded-full flex items-center justify-center text-red-500">
              <AlertCircle size={20} />
            </div>
            <div>
              <div className="text-xs font-bold text-red-500 uppercase tracking-wider">Overstay Alert</div>
              <div className="text-lg font-bold text-zinc-50">
                {reservations.filter(r => r.status === 'checked_in' && r.checkOut < format(new Date(), 'yyyy-MM-dd')).length} Guests
              </div>
            </div>
          </div>
        )}

        {reservations.filter(r => {
          if (r.status !== 'checked_in') return false;
          const bal = computeReservationTaxAwareDisplay(
            r,
            hotelWithCatalog,
            ledgerEntries.filter(e => e.reservationId === r.id),
            { taxVisibilityField: 'showOnFolio' }
          ).balance;
          return bal > 0.01;
        }).length > 0 && (
          <div className="bg-amber-500/10 border border-amber-500/20 p-4 rounded-xl flex items-center gap-4">
            <div className="w-10 h-10 bg-amber-500/20 rounded-full flex items-center justify-center text-amber-500">
              <DollarSign size={20} />
            </div>
            <div>
              <div className="text-xs font-bold text-amber-500 uppercase tracking-wider">Outstanding Payments</div>
              <div className="text-lg font-bold text-zinc-50">
                {reservations.filter(r => {
                  if (r.status !== 'checked_in') return false;
                  const bal = computeReservationTaxAwareDisplay(
                    r,
                    hotelWithCatalog,
                    ledgerEntries.filter(e => e.reservationId === r.id),
                    { taxVisibilityField: 'showOnFolio' }
                  ).balance;
                  return bal > 0.01;
                }).length} Guests Owing
              </div>
            </div>
          </div>
        )}

        {reservations.filter(r => {
          if (r.status !== 'checked_in' || !r.guestId) return false;
          const guest = guests.find(g => g.id === r.guestId);
          const rate = r.nightlyRate || (r.totalAmount / (r.nights || 1)) || 0;
          // Low balance = credit is less than one night's rate
          return guest && guest.ledgerBalance < 0 && Math.abs(guest.ledgerBalance) <= rate;
        }).length > 0 && (
          <div className="bg-blue-500/10 border border-blue-500/20 p-4 rounded-xl flex items-center gap-4">
            <div className="w-10 h-10 bg-blue-500/20 rounded-full flex items-center justify-center text-blue-500">
              <Clock size={20} />
            </div>
            <div>
              <div className="text-xs font-bold text-blue-500 uppercase tracking-wider">Low Balance Warning</div>
              <div className="text-lg font-bold text-zinc-50">
                {reservations.filter(r => {
                  if (r.status !== 'checked_in' || !r.guestId) return false;
                  const guest = guests.find(g => g.id === r.guestId);
                  const rate = r.nightlyRate || (r.totalAmount / (r.nights || 1)) || 0;
                  return guest && guest.ledgerBalance < 0 && Math.abs(guest.ledgerBalance) <= rate;
                }).length} Guests
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Night Audit Modal */}
      {showNightAuditModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 z-50 overflow-y-auto">
          <motion.div 
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-zinc-900 border border-zinc-800 p-6 sm:p-8 rounded-2xl w-full max-w-md text-center max-h-[90vh] overflow-y-auto my-auto shadow-2xl"
          >
            <div className="w-16 h-16 bg-emerald-500/10 rounded-full flex items-center justify-center mx-auto mb-6">
              <RefreshCw size={32} className={cn("text-emerald-500", isAuditing && "animate-spin")} />
            </div>
            <h3 className="text-xl font-bold text-zinc-50 mb-2">Run Nightly Audit</h3>
            <p className="text-zinc-400 text-sm mb-8">
              This will post nightly room charges for all {reservations.filter(r => r.status === 'checked_in').length} checked-in guests for the current date.
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setShowNightAuditModal(false)}
                disabled={isAuditing}
                className="flex-1 py-3 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-all disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={runNightlyAudit}
                disabled={isAuditing}
                className="flex-1 py-3 bg-emerald-500 text-black rounded-xl font-bold hover:bg-emerald-400 transition-all active:scale-95 disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {isAuditing ? (
                  <>
                    <RefreshCw size={18} className="animate-spin" />
                    Processing...
                  </>
                ) : (
                  'Run Audit'
                )}
              </button>
            </div>
          </motion.div>
        </div>
      )}

      {isBooking && (
        <div 
          className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 overflow-y-auto p-2 sm:p-4 overscroll-contain"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsBooking(false);
          }}
        >
          <div className="min-h-full flex items-center justify-center py-2 sm:py-6">
            <div className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-2xl flex flex-col max-h-[85vh] sm:max-h-[90vh] shadow-2xl overflow-hidden min-h-0 relative my-auto">
              <div className="p-6 border-b border-zinc-800 shrink-0 bg-zinc-900 sticky top-0 z-10 flex items-center justify-between">
                <h3 className="text-xl font-bold text-zinc-50">New Reservation</h3>
                <button onClick={() => setIsBooking(false)} className="text-zinc-500 hover:text-zinc-50">
                  <XCircle size={22} />
                </button>
              </div>
            <div className="flex-1 overflow-y-auto p-6 space-y-6 custom-scrollbar">
              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Booking Type</label>
                    <div className="flex bg-zinc-950 border border-zinc-800 rounded-lg p-1">
                      <button 
                        type="button"
                        onClick={() => setNewBooking({ ...newBooking, guestType: 'individual', corporateId: '' })}
                        className={cn(
                          "flex-1 flex items-center justify-center gap-2 py-1.5 rounded-md text-xs font-bold transition-all",
                          newBooking.guestType === 'individual' ? "bg-emerald-500 text-black" : "text-zinc-500 hover:text-zinc-300"
                        )}
                      >
                        <User size={14} /> Individual
                      </button>
                      <button 
                        type="button"
                        onClick={() => setNewBooking({ ...newBooking, guestType: 'corporate' })}
                        className={cn(
                          "flex-1 flex items-center justify-center gap-2 py-1.5 rounded-md text-xs font-bold transition-all",
                          newBooking.guestType === 'corporate' ? "bg-emerald-500 text-black" : "text-zinc-500 hover:text-zinc-300"
                        )}
                      >
                        <Building2 size={14} /> Corporate
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Booking Source</label>
                    <select
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none text-xs sm:text-sm h-10"
                      value={newBooking.bookingSource || defaultBookingSource?.name || 'Walk-in'}
                      onChange={(e) => setNewBooking({ ...newBooking, bookingSource: e.target.value })}
                    >
                      {activeBookingSources.map(src => (
                        <option key={src.id} value={src.name}>
                          {src.name}{src.isDefault ? ' (Default)' : ''}
                        </option>
                      ))}
                      {newBooking.bookingSource && !activeBookingSources.some(s => s.name === newBooking.bookingSource) && (
                        <option value={newBooking.bookingSource}>
                          {newBooking.bookingSource} (Inactive)
                        </option>
                      )}
                    </select>
                  </div>
                </div>

                {newBooking.guestType === 'corporate' && (
                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">
                      Corporate Account (Required)
                    </label>
                    {corporateAccounts.length > 0 ? (
                      <select 
                        className={cn(
                          "w-full bg-zinc-950 border rounded-lg px-4 py-2 text-zinc-50 outline-none transition-all",
                          !newBooking.corporateId ? "border-amber-500/50" : "border-zinc-800 focus:border-emerald-500"
                        )}
                        value={newBooking.corporateId}
                        onChange={(e) => setNewBooking({ ...newBooking, corporateId: e.target.value })}
                      >
                        <option value="">Select Account</option>
                        {corporateAccounts.map(acc => (
                          <option key={acc.id} value={acc.id}>{acc.name}</option>
                        ))}
                      </select>
                    ) : (
                      <div className="text-[10px] text-amber-500 bg-amber-500/10 p-2 rounded border border-amber-500/20 flex items-center gap-2">
                        <AlertCircle size={12} />
                        No corporate accounts found
                      </div>
                    )}
                  </div>
                )}
              </div>

              {newBooking.guestType === 'corporate' && (
                <motion.div 
                  initial={{ opacity: 0, y: -10 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="p-4 bg-emerald-500/5 border border-emerald-500/20 rounded-xl space-y-4"
                >
                  <div className="flex items-center gap-2 text-emerald-500 font-bold text-xs uppercase tracking-wider">
                    <Building2 size={14} />
                    Corporate Details
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Corporate Reference / PO Number</label>
                    <input 
                      type="text" 
                      placeholder="e.g. PO-12345 or Project Name"
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                      value={newBooking.corporateReference}
                      onChange={(e) => setNewBooking({ ...newBooking, corporateReference: e.target.value })}
                    />
                  </div>
                </motion.div>
              )}

              <div>
                <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Select Existing Guest</label>
                <select 
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                  value={newBooking.guestId}
                  onChange={(e) => {
                    const guest = guests.find(g => g.id === e.target.value);
                    if (guest) {
                      setNewBooking({
                        ...newBooking,
                        guestId: guest.id,
                        guestName: guest.name || '',
                        guestEmail: guest.email || '',
                        guestPhone: guest.phone || '',
                        idType: guest.idType || '',
                        idNumber: guest.idNumber || '',
                        address: guest.address || '',
                        corporateId: guest.corporateId || newBooking.corporateId,
                        guestType: guest.corporateId ? 'corporate' : newBooking.guestType
                      });
                    } else {
                      setNewBooking({ ...newBooking, guestId: '', guestName: '', guestEmail: '', guestPhone: '', idType: '', idNumber: '', address: '' });
                    }
                  }}
                >
                  <option value="">New Guest</option>
                  {guests.map(g => {
                    const guestRes = reservations.filter(r => r.guestId === g.id || (g.email && r.guestEmail === g.email));
                    const completedCount = guestRes.filter(r => r.status === 'checked_out').length;
                    const activeCount = guestRes.filter(r => r.status === 'checked_in').length;
                    const staysCount = completedCount + activeCount;
                    return (
                      <option key={g.id} value={g.id}>
                        {g.name} ({g.phone || 'No phone'}) — {staysCount} {staysCount === 1 ? 'visit' : 'visits'} — Bal: {formatCurrency(g.ledgerBalance || 0, currency, exchangeRate)}
                      </option>
                    );
                  })}
                </select>
                {newBooking.guestId && (() => {
                  const selectedG = guests.find(g => g.id === newBooking.guestId);
                  const guestBal = selectedG?.ledgerBalance || 0;
                  const depositAvail = getAvailableGuestDeposit(selectedG);
                  const netDueEstimate = Math.max(
                    0,
                    (newBooking.totalAmount || 0) -
                      (newBooking.discountType === 'percentage'
                        ? ((newBooking.totalAmount || 0) * (newBooking.discountAmount || 0)) / 100
                        : (newBooking.discountAmount || 0))
                  );
                  return (
                    <div className="space-y-2 mt-2">
                      {guestBal !== 0 && (() => {
                        const isDebit = guestBal > 0.01;
                        return (
                          <div className={cn(
                            "p-2 rounded border flex items-center gap-2 text-[10px]",
                            isDebit ? "bg-red-500/10 border-red-500/20 text-red-500" : "bg-emerald-500/10 border-emerald-500/20 text-emerald-500"
                          )}>
                            <AlertCircle size={12} />
                            Guest has an {isDebit ? 'outstanding balance' : 'overpayment credit'} of {formatCurrency(Math.abs(guestBal), currency, exchangeRate)}
                          </div>
                        );
                      })()}
                      {depositAvail > 0.01 && selectedG && (
                        <div className="p-2.5 rounded-lg bg-emerald-500/15 border border-emerald-500/35 flex flex-wrap items-center justify-between gap-2 text-[11px] text-emerald-300">
                          <div className="flex items-center gap-1.5 font-bold">
                            <Wallet size={13} className="text-emerald-400 shrink-0" />
                            <span>Account Deposit Available: {formatCurrency(depositAvail, currency, exchangeRate)}</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            {netDueEstimate > 0.01 && (
                              <button
                                type="button"
                                onClick={() => {
                                  const applyAmt = Number(Math.min(depositAvail, netDueEstimate).toFixed(2));
                                  setNewBooking({
                                    ...newBooking,
                                    payments: [{ amount: applyAmt, method: 'deposit' }]
                                  });
                                  toast.success(`Applied ${formatCurrency(applyAmt, currency, exchangeRate)} from Guest Account Deposit`);
                                }}
                                className="px-2 py-1 rounded bg-emerald-500 hover:bg-emerald-400 text-black font-black text-[10px] uppercase tracking-wide"
                              >
                                Use Deposit
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setDepositModalGuest(selectedG)}
                              className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-emerald-300 border border-emerald-500/30 font-bold text-[10px] uppercase tracking-wide"
                            >
                              Wallet
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Guest Name</label>
                  <input 
                    required
                    type="text" 
                    placeholder="e.g. John Doe"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={newBooking.guestName}
                    onChange={(e) => setNewBooking({ ...newBooking, guestName: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Phone Number</label>
                  <input 
                    type="tel" 
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={newBooking.guestPhone}
                    onChange={(e) => setNewBooking({ ...newBooking, guestPhone: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Email Address</label>
                  <input 
                    type="email" 
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={newBooking.guestEmail}
                    onChange={(e) => setNewBooking({ ...newBooking, guestEmail: e.target.value })}
                  />
                </div>
              </div>

              {/* Returning Guest Auto-Detection Banner */}
              {(() => {
                if (newBooking.guestId) return null;

                const returningMatch = findReturningGuestMatch(
                  {
                    name: newBooking.guestName,
                    email: newBooking.guestEmail,
                    phone: newBooking.guestPhone,
                    idNumber: newBooking.idNumber,
                  },
                  guests,
                  loyaltyAccountsMap
                );

                if (!returningMatch) return null;

                const match = returningMatch.guest;
                const guestRes = reservations.filter(r => r.guestId === match.id || (match.email && r.guestEmail && r.guestEmail.trim().toLowerCase() === match.email.trim().toLowerCase()));
                const completedCount = guestRes.filter(r => r.status === 'checked_out').length;
                const activeCount = guestRes.filter(r => r.status === 'checked_in').length;
                const staysCount = Math.max(completedCount + activeCount, match.totalStays || 0);
                const loyaltyAcc = returningMatch.loyaltyAccount || loyaltyAccountsMap[match.id];

                return (
                  <motion.div 
                    initial={{ opacity: 0, y: -10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="p-3.5 bg-amber-500/10 border border-amber-500/25 text-amber-800 dark:text-amber-200 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                  >
                    <div className="flex items-start gap-2.5">
                      <div className="p-1.5 bg-amber-500/20 rounded-lg text-amber-400 mt-0.5 sm:mt-0">
                        <Users size={16} />
                      </div>
                      <div>
                        <p className="font-semibold text-amber-300">
                          Returning Guest Detected ({staysCount} previous {staysCount === 1 ? 'visit' : 'visits'})
                        </p>
                        <p className="text-zinc-400 mt-0.5">
                          Matched existing profile <span className="text-zinc-50 font-medium">{match.name}</span> ({match.email || match.phone || match.idNumber || 'No contact'}) via <span className="text-amber-300 font-medium">{returningMatch.matchReasons.join(' + ')}</span>. Will auto-link on save.
                        </p>
                        {loyaltyAcc && (loyaltyAcc.availablePoints > 0 || loyaltyAcc.lifetimePointsEarned > 0) && (
                          <p className="text-amber-300 font-bold mt-1 flex items-center gap-1.5 flex-wrap">
                            <Award size={12} className="shrink-0" />
                            <span>
                              Loyalty Balance: {loyaltyAcc.availablePoints.toLocaleString()} pts ({loyaltyAcc.membershipLevelName || 'Member'}) — unredeemed points will keep accumulating on this account
                            </span>
                          </p>
                        )}
                        {getAvailableGuestDeposit(match) > 0.01 && (
                          <p className="text-emerald-400 font-bold mt-1 flex items-center gap-1">
                            <Wallet size={11} />
                            <span>Available Account Deposit: {formatCurrency(getAvailableGuestDeposit(match), currency, exchangeRate)}</span>
                          </p>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setNewBooking({
                          ...newBooking,
                          guestId: match.id,
                          guestName: match.name,
                          guestEmail: match.email || newBooking.guestEmail || '',
                          guestPhone: match.phone || newBooking.guestPhone || '',
                          idType: match.idType || newBooking.idType || '',
                          idNumber: match.idNumber || newBooking.idNumber || '',
                          address: match.address || newBooking.address || '',
                          corporateId: match.corporateId || newBooking.corporateId,
                          guestType: match.corporateId ? 'corporate' : newBooking.guestType
                        });
                        toast.success(`Linked to returning guest: ${match.name}`);
                      }}
                      className="shrink-0 bg-amber-500 hover:bg-amber-600 active:scale-95 text-black px-3.5 py-1.5 rounded-lg font-bold text-[10px] uppercase tracking-wide transition-all self-end sm:self-center cursor-pointer"
                    >
                      Use Profile
                    </button>
                  </motion.div>
                );
              })()}

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">ID Type</label>
                  <select 
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={newBooking.idType}
                    onChange={(e) => setNewBooking({ ...newBooking, idType: e.target.value })}
                  >
                    <option value="">Select ID Type</option>
                    <option value="National ID">National ID</option>
                    <option value="Passport">Passport</option>
                    <option value="Drivers License">Drivers License</option>
                    <option value="Voters Card">Voters Card</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">ID Number</label>
                  <input 
                    type="text" 
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={newBooking.idNumber}
                    onChange={(e) => setNewBooking({ ...newBooking, idNumber: e.target.value })}
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Address</label>
                <textarea 
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none resize-none h-16"
                  value={newBooking.address}
                  onChange={(e) => setNewBooking({ ...newBooking, address: e.target.value })}
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Room</label>
                  {(() => {
                    const preventOverbooking = (hotelWithCatalog?.settings || hotel?.settings)?.reservations?.preventOverbooking ?? true;
                    const allowDoubleBookingOverride = (hotelWithCatalog?.settings || hotel?.settings)?.reservations?.allowDoubleBookingOverride ?? false;
                    const canOverrideDoubleBooking = allowDoubleBookingOverride && (
                      profile?.role === 'hotelAdmin' ||
                      profile?.role === 'superAdmin' ||
                      hasPermission(profile, 'bypass_inventory_limits', customRoles)
                    );
                    const availableRoomsList = (!preventOverbooking || canOverrideDoubleBooking)
                      ? rooms
                      : rooms.filter(r =>
                          isRoomAvailable(r.id, newBooking.checkIn, newBooking.checkOut, reservations, roomBlockings, hotelWithCatalog || hotel) || r.id === newBooking.roomId
                        );
                    const getRoomPricingLabel = (room: Room) => {
                      let displayPrice = room.price;
                      let isNegotiated = false;

                      if (newBooking.corporateId) {
                        const activeRate = activeCorporateRates.find(r =>
                          (r.roomTypeId === room.roomTypeId || r.roomType === room.type) &&
                          new Date(newBooking.checkIn) >= new Date(r.startDate) &&
                          new Date(newBooking.checkIn) <= new Date(r.endDate)
                        );
                        if (activeRate) {
                          displayPrice = activeRate.rate;
                          isNegotiated = true;
                        }
                      }

                      return `Room ${room.roomNumber} (${room.type} - ${formatCurrency(displayPrice, currency, exchangeRate)}${isNegotiated ? ' [Negotiated]' : ''})`;
                    };
                    const selectedRoomObj = rooms.find(r => r.id === newBooking.roomId);

                    return (
                      <div className="relative" ref={roomDropdownRef}>
                        <button
                          type="button"
                          onClick={() => setIsRoomDropdownOpen(prev => !prev)}
                          aria-expanded={isRoomDropdownOpen}
                          aria-haspopup="listbox"
                          className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none flex items-center justify-between gap-2 text-left cursor-pointer"
                        >
                          <span className="truncate">
                            {selectedRoomObj ? getRoomPricingLabel(selectedRoomObj) : 'Select a room'}
                          </span>
                          <ChevronDown
                            size={16}
                            className={cn(
                              "shrink-0 text-zinc-400 transition-transform duration-150",
                              isRoomDropdownOpen && "rotate-180 text-emerald-400"
                            )}
                          />
                        </button>
                        {isRoomDropdownOpen && (
                          <div
                            ref={roomDropdownMenuRef}
                            role="listbox"
                            className="absolute left-0 right-0 top-full mt-1 z-50 bg-zinc-950 border border-zinc-800 rounded-lg shadow-2xl max-h-60 overflow-y-auto py-1"
                          >
                            <button
                              type="button"
                              role="option"
                              aria-selected={!newBooking.roomId}
                              onClick={() => {
                                setNewBooking({ ...newBooking, roomId: '' });
                                setIsRoomDropdownOpen(false);
                              }}
                              className={cn(
                                "w-full px-4 py-2 text-left text-sm flex items-center justify-between gap-2 transition-colors cursor-pointer",
                                !newBooking.roomId
                                  ? "bg-emerald-500/15 text-emerald-400 font-medium"
                                  : "text-zinc-300 hover:bg-zinc-900"
                              )}
                            >
                              <span className="truncate">Select a room</span>
                              {!newBooking.roomId && <Check size={14} className="shrink-0" />}
                            </button>
                            {availableRoomsList.map(room => {
                              const isSelected = newBooking.roomId === room.id;
                              return (
                                <button
                                  key={room.id}
                                  type="button"
                                  role="option"
                                  aria-selected={isSelected}
                                  onClick={() => {
                                    setNewBooking({ ...newBooking, roomId: room.id });
                                    setIsRoomDropdownOpen(false);
                                  }}
                                  className={cn(
                                    "w-full px-4 py-2 text-left text-sm flex items-center justify-between gap-2 transition-colors cursor-pointer",
                                    isSelected
                                      ? "bg-emerald-500/15 text-emerald-400 font-medium"
                                      : "text-zinc-100 hover:bg-zinc-900"
                                  )}
                                >
                                  <span className="truncate">{getRoomPricingLabel(room)}</span>
                                  {isSelected && <Check size={14} className="shrink-0" />}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
                <div className="flex flex-col justify-end">
                  {newBooking.roomId && (() => {
                    const room = rooms.find(r => r.id === newBooking.roomId);
                    if (!room) return null;
                    
                    let displayPrice = room.price;
                    if (newBooking.corporateId) {
                      const activeRate = activeCorporateRates.find(r => 
                        (r.roomTypeId === room.roomTypeId || r.roomType === room.type) &&
                        new Date(newBooking.checkIn) >= new Date(r.startDate) &&
                        new Date(newBooking.checkIn) <= new Date(r.endDate)
                      );
                      if (activeRate) displayPrice = activeRate.rate;
                    }

                    const activeTaxes = (hotel?.taxes || []).filter(t => {
                      const status = (t.status || '').toLowerCase().trim();
                      const category = (t.category || '').toLowerCase().trim();
                      return status === 'active' && category !== 'restaurant';
                    });
                    const inclusiveTaxes = activeTaxes.filter(t => t.isInclusive);
                    const exclusiveTaxes = activeTaxes.filter(t => !t.isInclusive);
                    
                    const totalInclusivePercentage = inclusiveTaxes.reduce((acc, t) => acc + t.percentage, 0);
                    const baseAmount = displayPrice;
                    const totalInclusiveTax = inclusiveTaxes.reduce((acc, t) => acc + (baseAmount - (baseAmount / (1 + (t.percentage / 100)))), 0);
                    const totalExclusiveTax = exclusiveTaxes.reduce((acc, t) => acc + (baseAmount * (t.percentage / 100)), 0);

                    return (
                      <div className="p-3 bg-zinc-950 border border-zinc-800 rounded-xl space-y-2">
                        {/* Room Specific Info */}
                        {(room.notes || (room.amenities && room.amenities.length > 0)) && (
                          <div className="pb-2 border-b border-zinc-800 space-y-2">
                            {room.notes && (
                              <div className="space-y-1">
                                <div className="flex items-center gap-1 text-[8px] font-bold text-amber-500 uppercase tracking-widest">
                                  <FileText size={10} /> Room Notes
                                </div>
                                <p className="text-[10px] text-zinc-400 italic font-medium leading-tight">
                                  {room.notes}
                                </p>
                              </div>
                            )}
                            {room.amenities && room.amenities.length > 0 && (
                              <div className="space-y-1">
                                <div className="flex items-center gap-1 text-[8px] font-bold text-zinc-500 uppercase tracking-widest">
                                  <Zap size={10} /> Amenities
                                </div>
                                <div className="flex flex-wrap gap-1">
                                  {room.amenities.map(a => (
                                    <span key={a} className="text-[8px] px-1 bg-zinc-900 border border-zinc-800 rounded text-zinc-500">{a}</span>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        )}

                        <div className="flex justify-between text-[10px] font-bold pt-1">
                          <span className="text-zinc-500 uppercase">Base Rate</span>
                          <span className="text-zinc-50">{formatCurrency(baseAmount, currency, exchangeRate)}</span>
                        </div>
                        {inclusiveTaxes.map(tax => (
                          <div key={tax.id} className="flex justify-between text-[10px] font-bold">
                            <span className="text-blue-400/80 uppercase">{tax.name} ({tax.percentage}%) [Incl.]</span>
                            <span className="text-blue-500">{formatCurrency(baseAmount - (baseAmount / (1 + (tax.percentage / 100))), currency, exchangeRate)}</span>
                          </div>
                        ))}
                        {exclusiveTaxes.map(tax => (
                          <div key={tax.id} className="flex justify-between text-[10px] font-bold">
                            <span className="text-emerald-400/80 uppercase">{tax.name} ({tax.percentage}%)</span>
                            <span className="text-emerald-500">+{formatCurrency(baseAmount * (tax.percentage / 100), currency, exchangeRate)}</span>
                          </div>
                        ))}
                        <div className="pt-1 border-t border-zinc-800 flex justify-between text-xs font-bold">
                          <span className="text-zinc-500 uppercase">Total/Night</span>
                          <span className="text-zinc-50">{formatCurrency(baseAmount + totalExclusiveTax, currency, exchangeRate)}</span>
                        </div>
                      </div>
                    );
                  })()}
                </div>

                {newBooking.roomId && (() => {
                  const room = rooms.find(r => r.id === newBooking.roomId);
                  if (!room) return null;
                  const config = rateConfigs.find(rc => rc.roomTypeId === room.roomTypeId);
                  
                  const basePriceVal = config?.baseRate || room.price;
                  const weekendPriceVal = config?.weekendRate || 0;
                  const weekdayPriceVal = config?.weekdayRate || 0;

                  return (
                    <div className="col-span-2 space-y-2 mt-2">
                      <label className="block text-xs font-semibold text-zinc-500 uppercase">
                        Select Rate Option
                      </label>
                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedRateType('auto');
                          }}
                          className={cn(
                            "p-2.5 rounded-xl border text-left transition-all flex flex-col justify-between h-18",
                            selectedRateType === 'auto'
                              ? "bg-emerald-500/10 border-emerald-500 text-emerald-400"
                              : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700"
                          )}
                        >
                          <span className="text-[9px] font-bold uppercase tracking-wider text-zinc-500">Auto (Dynamic)</span>
                          <span className="text-xs font-semibold text-zinc-200 mt-1">System Managed</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedRateType('base');
                          }}
                          className={cn(
                            "p-2.5 rounded-xl border text-left transition-all flex flex-col justify-between h-18",
                            selectedRateType === 'base'
                              ? "bg-emerald-500/10 border-emerald-500 text-emerald-400"
                              : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700"
                          )}
                        >
                          <span className="text-[9px] font-bold uppercase tracking-wider text-zinc-500">Base Rate</span>
                          <span className="text-sm font-bold text-zinc-50 mt-1">{formatCurrency(basePriceVal, currency, exchangeRate)}</span>
                        </button>
                        {weekendPriceVal > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedRateType('weekend');
                            }}
                            className={cn(
                              "p-2.5 rounded-xl border text-left transition-all flex flex-col justify-between h-18",
                              selectedRateType === 'weekend'
                                ? "bg-emerald-500/10 border-emerald-500 text-emerald-400"
                                : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700"
                            )}
                          >
                            <span className="text-[9px] font-bold uppercase tracking-wider text-zinc-500">Weekend Rate</span>
                            <span className="text-sm font-bold text-zinc-50 mt-1">{formatCurrency(weekendPriceVal, currency, exchangeRate)}</span>
                          </button>
                        )}
                        {weekdayPriceVal > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedRateType('weekday');
                            }}
                            className={cn(
                              "p-2.5 rounded-xl border text-left transition-all flex flex-col justify-between h-18",
                              selectedRateType === 'weekday'
                                ? "bg-emerald-500/10 border-emerald-500 text-emerald-400"
                                : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700"
                            )}
                          >
                            <span className="text-[9px] font-bold uppercase tracking-wider text-zinc-500">Weekday Rate</span>
                            <span className="text-sm font-bold text-zinc-50 mt-1">{formatCurrency(weekdayPriceVal, currency, exchangeRate)}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedRateType('custom');
                            if (customRateAmount === 0) setCustomRateAmount(basePriceVal);
                          }}
                          className={cn(
                            "p-2.5 rounded-xl border text-left transition-all flex flex-col justify-between h-18",
                            selectedRateType === 'custom'
                              ? "bg-emerald-500/10 border-emerald-500 text-emerald-400"
                              : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700"
                          )}
                        >
                          <span className="text-[9px] font-bold uppercase tracking-wider text-zinc-500">Custom Rate</span>
                          <span className="text-xs font-semibold text-zinc-200 mt-1">Manual Override</span>
                        </button>
                      </div>

                      {selectedRateType === 'custom' && (
                        <div className="mt-2 flex items-center gap-2 max-w-xs animate-in fade-in slide-in-from-top-1 duration-200">
                          <span className="text-xs font-semibold text-zinc-500 uppercase">Rate:</span>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-1.5 text-xs text-zinc-50 focus:border-emerald-500 outline-none"
                            value={customRateAmount}
                            onChange={(e) => setCustomRateAmount(Number(e.target.value))}
                          />
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-4 bg-zinc-900/50 border border-zinc-800 rounded-xl">
                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase mb-1">Guests (Pax)</label>
                  <input
                    type="number"
                    min="1"
                    max="20"
                    value={newBooking.numberOfGuests || 1}
                    onChange={(e) => setNewBooking({ ...newBooking, numberOfGuests: Math.max(1, parseInt(e.target.value) || 1) })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-50 text-xs focus:border-emerald-500 outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase mb-1">Meal Plan</label>
                  <select
                    value={newBooking.mealPlan}
                    onChange={(e) => {
                      const mp = e.target.value;
                      let ent = 'Standard Breakfast Included';
                      if (mp === 'Room Only') ent = 'Room Only (No Breakfast)';
                      else if (mp === 'Full English Buffet') ent = 'Full English Buffet';
                      else if (mp === 'Continental') ent = 'Continental Buffet';
                      setNewBooking({ ...newBooking, mealPlan: mp, breakfastEntitlement: ent });
                    }}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-50 text-xs focus:border-emerald-500 outline-none"
                  >
                    <option value="Bed & Breakfast">Bed & Breakfast</option>
                    <option value="Full English Buffet">Full English Buffet</option>
                    <option value="Continental">Continental Buffet</option>
                    <option value="Half Board">Half Board (Breakfast + Dinner)</option>
                    <option value="Full Board">Full Board (All Meals)</option>
                    <option value="Room Only">Room Only (None)</option>
                  </select>
                </div>
                <div className="flex flex-col justify-between">
                  <label className="block text-xs font-semibold text-zinc-400 uppercase mb-1">Master Room?</label>
                  <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      checked={newBooking.isPrincipalRoom}
                      onChange={(e) => setNewBooking({ ...newBooking, isPrincipalRoom: e.target.checked })}
                      className="rounded bg-zinc-950 border-zinc-800 text-amber-500 focus:ring-0 w-4 h-4 cursor-pointer"
                    />
                    <span>Set as Principal Room</span>
                  </label>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Check In</label>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <div className="relative flex-1 min-w-0">
                      <input 
                        type="date" 
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-lg pl-4 pr-10 py-2 text-zinc-50 focus:border-emerald-500 outline-none appearance-none"
                       
                        value={newBooking.checkIn}
                        min={profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin' ? undefined : format(new Date(), 'yyyy-MM-dd')}
                        onChange={(e) => setNewBooking({ ...newBooking, checkIn: e.target.value })}
                      />
                      <Calendar className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500 pointer-events-none" size={18} />
                    </div>
                    <input 
                      type="time"
                      className="w-full sm:w-24 bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                     
                      value={newBooking.checkInTime}
                      onChange={(e) => setNewBooking({ ...newBooking, checkInTime: e.target.value })}
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Check Out</label>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <div className="relative flex-1 min-w-0">
                      <input 
                        type="date" 
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-lg pl-4 pr-10 py-2 text-zinc-50 focus:border-emerald-500 outline-none appearance-none"
                       
                        value={newBooking.checkOut}
                        min={newBooking.checkIn}
                        onChange={(e) => setNewBooking({ ...newBooking, checkOut: e.target.value })}
                      />
                      <Calendar className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500 pointer-events-none" size={18} />
                    </div>
                    <input 
                      type="time"
                      className="w-full sm:w-24 bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                     
                      value={newBooking.checkOutTime}
                      onChange={(e) => setNewBooking({ ...newBooking, checkOutTime: e.target.value })}
                    />
                  </div>
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Notes</label>
                <textarea 
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none resize-none h-20"
                  value={newBooking.notes}
                  onChange={(e) => setNewBooking({ ...newBooking, notes: e.target.value })}
                />
              </div>

              <div className="p-4 bg-zinc-950 rounded-xl border border-zinc-800 space-y-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-emerald-500 font-bold text-xs uppercase tracking-wider">
                    <Tag size={14} />
                    Promotions & Discounts
                  </div>
                  {newBooking.discountCode && (
                    <span className="px-2 py-0.5 bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 rounded-md font-mono text-[10px] font-bold">
                      PROMO: {newBooking.discountCode}
                    </span>
                  )}
                </div>

                {/* Promotional Code Input */}
                <div className="space-y-2">
                  <label className="block text-[10px] font-semibold text-zinc-400 uppercase">
                    Promotional / Discount Code
                  </label>
                  <div className="flex gap-2">
                    <input 
                      type="text" 
                      placeholder="e.g. SUMMER25, SPECIAL10"
                      className="flex-1 bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-1.5 text-xs text-zinc-50 font-mono uppercase focus:border-emerald-500 outline-none"
                      value={promoCodeInput}
                      onChange={(e) => setPromoCodeInput(e.target.value.toUpperCase().replace(/[^A-Z0-9_\-]/g, ''))}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleApplyPromoCode();
                        }
                      }}
                      disabled={Boolean(newBooking.discountCode) || isValidatingPromo}
                    />
                    {newBooking.discountCode ? (
                      <button
                        type="button"
                        onClick={handleRemovePromoCode}
                        className="px-3 py-1.5 bg-red-500/12 dark:bg-red-950/60 hover:bg-red-500/20 dark:hover:bg-red-900/60 text-red-700 dark:text-red-300 border border-red-500/35 dark:border-red-800/60 rounded-lg text-xs font-semibold transition-colors"
                      >
                        Remove
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={handleApplyPromoCode}
                        disabled={isValidatingPromo || !promoCodeInput.trim()}
                        className="px-4 py-1.5 bg-emerald-500 hover:bg-emerald-600 disabled:opacity-40 text-black rounded-lg text-xs font-bold transition-all"
                      >
                        {isValidatingPromo ? 'Checking...' : 'Apply Code'}
                      </button>
                    )}
                  </div>

                  {/* Validation Feedback Banner */}
                  {promoValidationResult.status === 'valid' && (
                    <div className="p-3 bg-emerald-500/10 dark:bg-emerald-950/30 border border-emerald-500/30 dark:border-emerald-800/40 rounded-lg space-y-1 text-xs">
                      <div className="flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400 font-semibold">
                        <CheckCircle2 size={13} />
                        {promoValidationResult.message}
                      </div>
                      <div className="flex items-center justify-between text-[11px] pt-1 text-zinc-300 border-t border-emerald-500/20 dark:border-emerald-900/30">
                        <span>Original Charge: <strong className="font-mono text-zinc-200">{formatCurrency(promoValidationResult.originalCharge || 0, currency, exchangeRate)}</strong></span>
                        <span className="text-emerald-700 dark:text-emerald-400 font-bold">Discount: -{formatCurrency(promoValidationResult.discountAmount || 0, currency, exchangeRate)}</span>
                        <span>Revised Charge: <strong className="font-mono text-zinc-50">{formatCurrency(promoValidationResult.revisedCharge || 0, currency, exchangeRate)}</strong></span>
                      </div>
                    </div>
                  )}

                  {promoValidationResult.status === 'invalid' && (
                    <div className="p-2.5 bg-red-500/10 dark:bg-red-950/40 border border-red-500/35 dark:border-red-900/40 rounded-lg flex items-start gap-2 text-xs text-red-700 dark:text-red-300">
                      <AlertCircle size={14} className="shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
                      <span>{promoValidationResult.message}</span>
                    </div>
                  )}
                </div>

                {/* Optional Ad-hoc / Manual Discount (when no promo code applied) */}
                {!newBooking.discountCode && (
                  <div className="pt-2 border-t border-zinc-800/60 space-y-3">
                    <div className="text-[10px] font-semibold text-zinc-500 uppercase tracking-wider">
                      Or Apply Custom / Manager Discount
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[10px] font-semibold text-zinc-400 uppercase mb-1">Amount / Value</label>
                        <input 
                          type="number" 
                          min="0"
                          step="0.01"
                          placeholder="0.00"
                          className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-1.5 text-xs text-zinc-50 font-mono focus:border-emerald-500 outline-none"
                          value={newBooking.discountType === 'fixed' && currency === 'USD' ? (newBooking.discountAmount / exchangeRate) || '' : newBooking.discountAmount || ''}
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            setNewBooking({ 
                              ...newBooking, 
                              discountAmount: newBooking.discountType === 'fixed' && currency === 'USD' ? val * exchangeRate : val 
                            });
                          }}
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-semibold text-zinc-400 uppercase mb-1">Discount Type</label>
                        <select 
                          className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-1.5 text-xs text-zinc-50 focus:border-emerald-500 outline-none"
                          value={newBooking.discountType}
                          onChange={(e) => setNewBooking({ ...newBooking, discountType: e.target.value as 'fixed' | 'percentage' })}
                        >
                          <option value="fixed">Fixed ({currency})</option>
                          <option value="percentage">Percentage (%)</option>
                        </select>
                      </div>
                    </div>
                    <div>
                      <label className="block text-[10px] font-semibold text-zinc-400 uppercase mb-1">Reason / Authorization Notes</label>
                      <input 
                        type="text" 
                        placeholder="e.g. VIP Courtesy, Manager Discretion"
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-1.5 text-xs text-zinc-50 focus:border-emerald-500 outline-none"
                        value={newBooking.discountReason}
                        onChange={(e) => setNewBooking({ ...newBooking, discountReason: e.target.value })}
                      />
                    </div>
                  </div>
                )}
              </div>

              <div className="p-4 bg-zinc-950 rounded-xl border border-zinc-800 space-y-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-blue-500 font-bold text-xs uppercase tracking-wider">
                    <DollarSign size={14} />
                    Initial Payment (Optional)
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setNewBooking({
                        ...newBooking,
                        payments: [...newBooking.payments, { amount: 0, method: 'cash' }]
                      });
                    }}
                    className="flex items-center gap-1 text-[10px] font-bold text-emerald-500 hover:text-emerald-400 uppercase"
                  >
                    <Plus size={12} /> Add Split
                  </button>
                </div>

                <div className="space-y-3">
                  {(() => {
                    const selectedG = newBooking.guestId ? guests.find(g => g.id === newBooking.guestId) : undefined;
                    const availDep = getAvailableGuestDeposit(selectedG);
                    return newBooking.payments.map((pay: any, index: number) => (
                      <div key={index} className="grid grid-cols-2 gap-3 p-3 bg-zinc-900 border border-zinc-800 rounded-xl relative group">
                        {newBooking.payments.length > 1 && (
                          <button
                            type="button"
                            onClick={() => {
                              const updated = [...newBooking.payments];
                              updated.splice(index, 1);
                              setNewBooking({ ...newBooking, payments: updated });
                            }}
                            className="absolute -top-1 -right-1 w-5 h-5 bg-zinc-800 text-zinc-500 hover:text-red-500 rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-all border border-zinc-700"
                          >
                            <X size={10} />
                          </button>
                        )}
                        <div>
                          <label className="block text-[9px] font-semibold text-zinc-500 uppercase mb-1">Amount</label>
                          <input 
                            type="number" 
                            min="0"
                            step="0.01"
                            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1 text-xs text-zinc-50 focus:border-emerald-500 outline-none"
                            value={currency === 'USD' ? (pay.amount / exchangeRate) || '' : pay.amount || ''}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              const updated = [...newBooking.payments];
                              updated[index].amount = currency === 'USD' ? val * exchangeRate : val;
                              setNewBooking({ ...newBooking, payments: updated });
                            }}
                          />
                        </div>
                        <div>
                          <label className="block text-[9px] font-semibold text-zinc-500 uppercase mb-1">Method</label>
                          <select 
                            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1 text-xs text-zinc-50 focus:border-emerald-500 outline-none"
                            value={pay.method}
                            onChange={(e) => {
                              const updated = [...newBooking.payments];
                              updated[index].method = e.target.value as any;
                              setNewBooking({ ...newBooking, payments: updated });
                            }}
                          >
                            <option value="cash">Cash</option>
                            <option value="card">Card</option>
                            <option value="transfer">Transfer</option>
                            <option value="deposit" disabled={availDep <= 0.01}>
                              Guest Deposit ({formatCurrency(availDep, currency, exchangeRate)})
                            </option>
                          </select>
                        </div>
                      </div>
                    ));
                  })()}
                </div>
              </div>

              <div className="p-4 bg-zinc-950 rounded-xl border border-zinc-800 space-y-2">
                <div className="flex justify-between text-xs text-zinc-500 uppercase font-bold">
                  <span>Summary</span>
                  <span>Amount</span>
                </div>
                {newBooking.guestType === 'corporate' && newBooking.additionalStays.length > 0 && (
                  <div className="text-[10px] text-zinc-500 border-b border-zinc-800 pb-2 mb-2">
                    {newBooking.additionalStays.length + 1} Guests Total
                  </div>
                )}
                {isNegotiatedRate && (
                  <div className="flex justify-between text-[10px] text-emerald-500 font-bold uppercase">
                    <span>Rate Type</span>
                    <span className="flex items-center gap-1"><Tag size={10} /> Negotiated</span>
                  </div>
                )}
                {(() => {
                  const allTaxDetails: { [name: string]: { amount: number; percentage: number; isInclusive: boolean } } = {};
                  let totalInclusiveAmount = 0;
                  
                  // Primary stay taxes
                  (newBooking.taxDetails || []).forEach(tax => {
                    if (!allTaxDetails[tax.name]) {
                      allTaxDetails[tax.name] = { amount: 0, percentage: tax.percentage, isInclusive: tax.isInclusive };
                    }
                    allTaxDetails[tax.name].amount += tax.amount;
                  });

                  // Additional stays taxes
                  (newBooking.additionalStays || []).forEach(stay => {
                    (stay.taxDetails || []).forEach((tax: any) => {
                      if (!allTaxDetails[tax.name]) {
                        allTaxDetails[tax.name] = { amount: 0, percentage: tax.percentage, isInclusive: tax.isInclusive };
                      }
                      allTaxDetails[tax.name].amount += tax.amount;
                    });
                  });

                  const checkInDateTime = parseLocalDateTime(newBooking.checkIn, newBooking.checkInTime || '14:00');
                  const checkOutDateTime = parseLocalDateTime(newBooking.checkOut, newBooking.checkOutTime || '12:00');
                  const hours = (checkOutDateTime.getTime() - checkInDateTime.getTime()) / (1000 * 60 * 60);
                  const nightsCount = Math.max(1, Math.ceil(hours / 24));
                  const totalExclTaxAmount = Object.values(allTaxDetails)
                    .filter(d => !d.isInclusive)
                    .reduce((acc, d) => acc + (d.amount || 0), 0);
                  const fallbackPrimaryBase = newBooking.roomId ? (rooms.find(r => r.id === newBooking.roomId)?.price || 0) * nightsCount : 0;
                  const subtotalBase = newBooking.totalAmount > 0
                    ? Math.max(0, Number((newBooking.totalAmount - totalExclTaxAmount).toFixed(2)))
                    : fallbackPrimaryBase;

                  return (
                    <>
                      <div className="flex justify-between text-[10px] text-zinc-400">
                        <span>Base Rate (Subtotal)</span>
                        <span>{formatCurrency(subtotalBase, currency, exchangeRate)}</span>
                      </div>
                      {Object.entries(allTaxDetails).map(([name, details], idx) => (
                        <div key={idx} className="flex justify-between text-[10px] text-zinc-500">
                          <span className={details.isInclusive ? 'text-blue-400/80' : 'text-emerald-400/80'}>
                            {name} ({details.percentage}%) {details.isInclusive ? '(Incl.)' : ''}
                          </span>
                          <span className={details.isInclusive ? '' : 'text-emerald-500'}>
                            {details.isInclusive ? '' : '+'}{formatCurrency(details.amount, currency, exchangeRate)}
                          </span>
                        </div>
                      ))}
                    </>
                  );
                })()}
                {newBooking.discountAmount > 0 && (
                  <div className="flex justify-between text-[10px] text-red-500">
                    <span>Discount ({newBooking.discountType === 'percentage' ? newBooking.discountAmount + '%' : 'Fixed'})</span>
                    <span>-{formatCurrency(newBooking.discountType === 'percentage' ? (newBooking.totalAmount * newBooking.discountAmount) / 100 : newBooking.discountAmount, currency, exchangeRate)}</span>
                  </div>
                )}
                <div className="flex justify-between text-sm text-zinc-50 border-t border-zinc-800 pt-2 mt-2">
                  <span>Grand Total</span>
                  <span className="font-bold text-emerald-500">
                    {formatCurrency(
                      newBooking.totalAmount - (newBooking.discountType === 'percentage' ? (newBooking.totalAmount * newBooking.discountAmount) / 100 : newBooking.discountAmount), 
                      currency, 
                      exchangeRate
                    )}
                  </span>
                </div>
                {(() => {
                  const totalPaid = newBooking.payments?.reduce((acc: number, p: any) => acc + (p.amount || 0), 0) || 0;
                  return totalPaid > 0 ? (
                    <div className="flex justify-between text-[10px] text-blue-400">
                      <span>Initial Payment</span>
                      <span>-{formatCurrency(totalPaid, currency, exchangeRate)}</span>
                    </div>
                  ) : null;
                })()}
                <div className="flex justify-between text-xs font-bold text-red-500 pt-1">
                  <span className="text-red-500 font-bold">Balance Due</span>
                  <span className="text-red-500 font-bold">
                    {formatCurrency(
                      Math.max(0, (newBooking.totalAmount - (newBooking.discountType === 'percentage' ? (newBooking.totalAmount * newBooking.discountAmount) / 100 : newBooking.discountAmount)) - (newBooking.payments?.reduce((acc: number, p: any) => acc + (p.amount || 0), 0) || 0)),
                      currency,
                      exchangeRate
                    )}
                  </span>
                </div>
              </div>

              {newBooking.guestType === 'corporate' && (
                <div className="space-y-4 pt-4 border-t border-zinc-800">
                  <div className="flex items-center justify-between">
                    <h4 className="text-sm font-bold text-zinc-50">Additional Guests</h4>
                    <button 
                      onClick={() => {
                        const id = Math.random().toString(36).substr(2, 9);
                        setNewBooking({
                          ...newBooking,
                          additionalStays: [
                            ...newBooking.additionalStays,
                            {
                              id,
                              guestName: '',
                              guestEmail: '',
                              guestPhone: '',
                              idType: '',
                              idNumber: '',
                              address: '',
                              roomId: '',
                              checkIn: newBooking.checkIn,
                              checkOut: newBooking.checkOut,
                              totalAmount: 0
                            }
                          ]
                        });
                      }}
                      className="text-[10px] font-bold text-emerald-500 uppercase tracking-wider flex items-center gap-1 hover:text-emerald-400"
                    >
                      <Plus size={12} /> Add Guest
                    </button>
                  </div>

                  {newBooking.additionalStays.map((stay, index) => (
                    <div key={stay.id} className="p-6 bg-zinc-950 border border-zinc-800 rounded-2xl space-y-6 relative">
                      <button 
                        onClick={() => {
                          setNewBooking({
                            ...newBooking,
                            additionalStays: newBooking.additionalStays.filter(s => s.id !== stay.id)
                          });
                        }}
                        className="absolute top-4 right-4 text-zinc-500 hover:text-red-500 transition-colors"
                      >
                        <Trash2 size={18} />
                      </button>
                      
                      <div className="grid grid-cols-2 gap-4">
                        <div>
                          <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Guest Name</label>
                          <input 
                            type="text" 
                            placeholder="e.g. Jane Doe"
                            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                            value={stay.guestName}
                            onChange={(e) => {
                              const updated = [...newBooking.additionalStays];
                              updated[index].guestName = e.target.value;
                              setNewBooking({ ...newBooking, additionalStays: updated });
                            }}
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Phone Number</label>
                          <input 
                            type="tel" 
                            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                            value={stay.guestPhone}
                            onChange={(e) => {
                              const updated = [...newBooking.additionalStays];
                              updated[index].guestPhone = e.target.value;
                              setNewBooking({ ...newBooking, additionalStays: updated });
                            }}
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Email Address</label>
                          <input 
                            type="email" 
                            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                            value={stay.guestEmail}
                            onChange={(e) => {
                              const updated = [...newBooking.additionalStays];
                              updated[index].guestEmail = e.target.value;
                              setNewBooking({ ...newBooking, additionalStays: updated });
                            }}
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-4">
                        <div>
                          <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">ID Type</label>
                          <select 
                            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                            value={stay.idType}
                            onChange={(e) => {
                              const updated = [...newBooking.additionalStays];
                              updated[index].idType = e.target.value;
                              setNewBooking({ ...newBooking, additionalStays: updated });
                            }}
                          >
                            <option value="">Select ID Type</option>
                            <option value="National ID">National ID</option>
                            <option value="Passport">Passport</option>
                            <option value="Drivers License">Drivers License</option>
                            <option value="Voters Card">Voters Card</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">ID Number</label>
                          <input 
                            type="text" 
                            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                            value={stay.idNumber}
                            onChange={(e) => {
                              const updated = [...newBooking.additionalStays];
                              updated[index].idNumber = e.target.value;
                              setNewBooking({ ...newBooking, additionalStays: updated });
                            }}
                          />
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Address</label>
                        <textarea 
                          className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none resize-none h-16"
                          value={stay.address}
                          onChange={(e) => {
                            const updated = [...newBooking.additionalStays];
                            updated[index].address = e.target.value;
                            setNewBooking({ ...newBooking, additionalStays: updated });
                          }}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Room</label>
                        {(() => {
                          const preventOverbooking = (hotelWithCatalog?.settings || hotel?.settings)?.reservations?.preventOverbooking ?? true;
                          const allowDoubleBookingOverride = (hotelWithCatalog?.settings || hotel?.settings)?.reservations?.allowDoubleBookingOverride ?? false;
                          const canOverrideDoubleBooking = allowDoubleBookingOverride && (
                            profile?.role === 'hotelAdmin' ||
                            profile?.role === 'superAdmin' ||
                            hasPermission(profile, 'bypass_inventory_limits', customRoles)
                          );
                          const availableStayRooms = (!preventOverbooking || canOverrideDoubleBooking)
                            ? rooms
                            : rooms.filter(r =>
                                isRoomAvailable(r.id, stay.checkIn, stay.checkOut, reservations, roomBlockings, hotelWithCatalog || hotel) || r.id === stay.roomId
                              );
                          const getStayRoomPricingLabel = (room: Room) => {
                            let displayPrice = room.price;
                            let isNegotiated = false;

                            if (newBooking.guestType === 'corporate' && newBooking.corporateId) {
                              const rate = activeCorporateRates.find(r =>
                                (r.roomTypeId === room.roomTypeId || r.roomType === room.type) &&
                                new Date(stay.checkIn) >= new Date(r.startDate) &&
                                new Date(stay.checkIn) <= new Date(r.endDate)
                              );
                              if (rate) {
                                displayPrice = rate.rate;
                                isNegotiated = true;
                              }
                            }

                            return `Room ${room.roomNumber} (${room.type} - ${formatCurrency(displayPrice, currency, exchangeRate)}${isNegotiated ? ' [Negotiated]' : ''})`;
                          };
                          const selectedStayRoom = rooms.find(r => r.id === stay.roomId);
                          const isStayDropdownOpen = openAdditionalRoomDropdownIndex === index;

                          return (
                            <div
                              className="relative"
                              ref={(el) => {
                                additionalRoomDropdownRefs.current[index] = el;
                              }}
                            >
                              <button
                                type="button"
                                onClick={() => setOpenAdditionalRoomDropdownIndex(isStayDropdownOpen ? null : index)}
                                aria-expanded={isStayDropdownOpen}
                                aria-haspopup="listbox"
                                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none flex items-center justify-between gap-2 text-left cursor-pointer"
                              >
                                <span className="truncate">
                                  {selectedStayRoom ? getStayRoomPricingLabel(selectedStayRoom) : 'Select Room'}
                                </span>
                                <ChevronDown
                                  size={16}
                                  className={cn(
                                    "shrink-0 text-zinc-400 transition-transform duration-150",
                                    isStayDropdownOpen && "rotate-180 text-emerald-400"
                                  )}
                                />
                              </button>
                              {isStayDropdownOpen && (
                                <div
                                  role="listbox"
                                  className="absolute left-0 right-0 top-full mt-1 z-50 bg-zinc-950 border border-zinc-800 rounded-lg shadow-2xl max-h-60 overflow-y-auto py-1"
                                >
                                  <button
                                    type="button"
                                    role="option"
                                    aria-selected={!stay.roomId}
                                    onClick={() => {
                                      const updated = [...newBooking.additionalStays];
                                      updated[index].roomId = '';
                                      setNewBooking({ ...newBooking, additionalStays: updated });
                                      setOpenAdditionalRoomDropdownIndex(null);
                                    }}
                                    className={cn(
                                      "w-full px-4 py-2 text-left text-sm flex items-center justify-between gap-2 transition-colors cursor-pointer",
                                      !stay.roomId
                                        ? "bg-emerald-500/15 text-emerald-400 font-medium"
                                        : "text-zinc-300 hover:bg-zinc-900"
                                    )}
                                  >
                                    <span className="truncate">Select Room</span>
                                    {!stay.roomId && <Check size={14} className="shrink-0" />}
                                  </button>
                                  {availableStayRooms.map(room => {
                                    const isSelected = stay.roomId === room.id;
                                    return (
                                      <button
                                        key={room.id}
                                        type="button"
                                        role="option"
                                        aria-selected={isSelected}
                                        onClick={() => {
                                          const updated = [...newBooking.additionalStays];
                                          updated[index].roomId = room.id;
                                          setNewBooking({ ...newBooking, additionalStays: updated });
                                          setOpenAdditionalRoomDropdownIndex(null);
                                        }}
                                        className={cn(
                                          "w-full px-4 py-2 text-left text-sm flex items-center justify-between gap-2 transition-colors cursor-pointer",
                                          isSelected
                                            ? "bg-emerald-500/15 text-emerald-400 font-medium"
                                            : "text-zinc-100 hover:bg-zinc-900"
                                        )}
                                      >
                                        <span className="truncate">{getStayRoomPricingLabel(room)}</span>
                                        {isSelected && <Check size={14} className="shrink-0" />}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </div>
                      <div className="grid grid-cols-2 gap-4">
                        <div>
                          <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Check In</label>
                          <div className="relative">
                            <input 
                              type="date" 
                              className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none appearance-none"
                             
                              value={stay.checkIn}
                              onChange={(e) => {
                                const updated = [...newBooking.additionalStays];
                                updated[index].checkIn = e.target.value;
                                setNewBooking({ ...newBooking, additionalStays: updated });
                              }}
                            />
                            <Calendar className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500 pointer-events-none" size={18} />
                          </div>
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Check Out</label>
                          <div className="relative">
                            <input 
                              type="date" 
                              className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none appearance-none"
                             
                              value={stay.checkOut}
                              onChange={(e) => {
                                const updated = [...newBooking.additionalStays];
                                updated[index].checkOut = e.target.value;
                                setNewBooking({ ...newBooking, additionalStays: updated });
                              }}
                            />
                            <Calendar className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500 pointer-events-none" size={18} />
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="p-6 bg-zinc-950 border-t border-zinc-800 flex gap-4 shrink-0 sticky bottom-0 z-10">
              <button 
                onClick={() => setIsBooking(false)}
                className="flex-1 px-4 py-2 rounded-lg border border-zinc-800 text-zinc-400 hover:text-zinc-50 transition-all active:scale-95 font-bold"
              >
                Cancel
              </button>
              <button 
                onClick={handleBooking}
                disabled={loading}
                className="flex-1 bg-emerald-500 text-black font-bold py-2 rounded-lg hover:bg-emerald-400 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {loading ? 'Processing...' : 'Confirm Booking'}
              </button>
            </div>
          </div>
          </div>
        </div>
      )}

      {/* Room Inventory Summary */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-6">
        {roomTypes.map(type => {
          const totalRooms = rooms.filter(r => r.type === type.name).length;
          const availableRooms = rooms.filter(r => r.type === type.name && isRoomAvailable(r.id, format(new Date(), 'yyyy-MM-dd'), format(addDays(new Date(), 1), 'yyyy-MM-dd'), reservations, roomBlockings, hotelWithCatalog || hotel)).length;
          return (
            <div key={type.id} className="bg-zinc-900 border border-zinc-800 p-3 rounded-xl">
              <div className="text-[9px] font-bold text-zinc-500 uppercase tracking-widest mb-1">{type.name}</div>
              <div className="flex items-end justify-between">
                <div className="text-lg font-bold text-zinc-50">{availableRooms} <span className="text-[10px] text-zinc-600 font-medium">Available</span></div>
                <div className="text-[9px] font-bold text-zinc-500 uppercase tracking-tighter self-center bg-zinc-950 px-1.5 py-0.5 rounded">Total {totalRooms}</div>
              </div>
              <div className="mt-2 h-1 w-full bg-zinc-800 rounded-full overflow-hidden">
                <div 
                  className={cn(
                    "h-full rounded-full transition-all duration-500",
                    availableRooms === 0 ? "bg-red-500" : availableRooms < totalRooms * 0.3 ? "bg-amber-500" : "bg-emerald-500"
                  )}
                  style={{ width: `${totalRooms ? (availableRooms / totalRooms) * 100 : 0}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>

      {/* Room Status Legend */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3 bg-zinc-900 border border-zinc-800 rounded-xl mb-6">
        <div className="flex items-center gap-2">
          <div className="w-2.5 h-2.5 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.2)]" />
          <span className="text-[8px] font-bold text-zinc-400 uppercase tracking-widest">Clean</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="w-2.5 h-2.5 rounded-full bg-blue-500 shadow-[0_0_8px_rgba(59,130,246,0.2)]" />
          <span className="text-[8px] font-bold text-zinc-400 uppercase tracking-widest">Occupied</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="w-2.5 h-2.5 rounded-full bg-amber-500 shadow-[0_0_8px_rgba(245,158,11,0.2)]" />
          <span className="text-[8px] font-bold text-zinc-400 uppercase tracking-widest">Repair</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="w-2.5 h-2.5 rounded-full bg-red-500 shadow-[0_0_8px_rgba(239,68,68,0.2)]" />
          <span className="text-[8px] font-bold text-zinc-400 uppercase tracking-widest">Dirty</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="w-2.5 h-2.5 rounded-full bg-zinc-500" />
          <span className="text-[8px] font-bold text-zinc-400 uppercase tracking-widest">Unready</span>
        </div>
      </div>

      <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
        <div className="p-4 border-b border-zinc-800 space-y-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-4 max-w-full">
              <h3 className="font-bold text-zinc-50 text-sm shrink-0">{selectedReservations.length > 0 ? `Selected: ${selectedReservations.length}` : 'Reservations'}</h3>
              <div className="flex items-center bg-zinc-950 p-1 rounded-lg border border-zinc-800 overflow-x-auto no-scrollbar max-w-full flex-nowrap gap-1">
                {(['all', 'arrivals', 'departures', 'checked_in', 'overstay', 'no_show', 'checkin_history', 'checkout_history'] as const).map((tab) => {
                  const noShowCount = tab === 'no_show' ? reservations.filter(r => r.status === 'no_show').length : 0;
                  return (
                    <button
                      key={tab}
                      onClick={() => {
                        setActiveTab(tab);
                        setSelectedReservations([]);
                      }}
                      className={cn(
                        "px-3 py-1 text-[9px] font-black uppercase tracking-widest rounded-md transition-all whitespace-nowrap shrink-0 cursor-pointer",
                        activeTab === tab 
                          ? "bg-emerald-500 text-black shadow-lg" 
                          : "text-zinc-500 hover:text-zinc-300"
                      )}
                    >
                      {tab === 'checked_in'
                        ? 'In-House'
                        : tab === 'departures'
                        ? 'Due Check-Out'
                        : tab === 'no_show'
                        ? `No-Show${noShowCount > 0 ? ` (${noShowCount})` : ''}`
                        : tab === 'checkin_history'
                        ? 'Check-In History'
                        : tab === 'checkout_history'
                        ? 'Check-Out History'
                        : tab}
                    </button>
                  );
                })}
              </div>
            </div>
            
            <div className="flex items-center gap-2">
               {selectedReservations.length > 0 && (() => {
                const selectedResObjects = reservations.filter(r => selectedReservations.includes(r.id));
                const checkInEligible = selectedResObjects.filter(r => r.status === 'pending' || r.status === 'confirmed');
                const checkOutEligible = selectedResObjects.filter(r => r.status === 'checked_in');
                const canCheckInPerm = hasPermission(profile, 'check_in_guests', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin';
                const canCheckOutPerm = hasPermission(profile, 'check_out_guests', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin';

                return (
                  <>
                    {checkInEligible.length > 0 && canCheckInPerm && (
                      <button
                        onClick={handleBulkCheckIn}
                        disabled={loading}
                        className="bg-emerald-500 text-black px-3 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-widest hover:bg-emerald-400 transition-all flex items-center gap-2"
                      >
                        {loading ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />}
                        Check In ({checkInEligible.length})
                      </button>
                    )}
                    {checkOutEligible.length > 0 && canCheckOutPerm && (() => {
                      const singleTarget = checkOutEligible.length === 1 ? checkOutEligible[0] : null;
                      const singleLedger = singleTarget ? ledgerEntries.filter(e => e.reservationId === singleTarget.id) : [];
                      const singlePolicy = singleTarget
                        ? canCheckout(
                            hotelWithCatalog,
                            profile,
                            singleTarget,
                            singleLedger,
                            customRoles
                          )
                        : null;
                      const singlePendingReconcile = Boolean(
                        singleTarget &&
                        singlePolicy &&
                        !singlePolicy.allowed &&
                        isCheckoutBlockedOnlyByPendingReconciliation(
                          singlePolicy,
                          hotelWithCatalog,
                          profile,
                          singleTarget,
                          singleLedger,
                          customRoles
                        )
                      );
                      const isSingleBlocked = singlePolicy ? (!singlePolicy.allowed && !singlePendingReconcile) : false;
                      return (
                        <button
                          onClick={handleBulkCheckOut}
                          disabled={loading || isSingleBlocked}
                          title={isSingleBlocked ? (singlePolicy?.message || 'Checkout Blocked') : `Check Out (${checkOutEligible.length})`}
                          className={cn(
                            "px-3 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-widest transition-all flex items-center gap-2",
                            isSingleBlocked
                              ? "bg-zinc-800 text-red-400/60 border border-red-500/20 cursor-not-allowed"
                              : "bg-blue-500 text-white hover:bg-blue-400"
                          )}
                        >
                          {loading ? <Loader2 size={12} className="animate-spin" /> : isSingleBlocked ? <Lock size={12} /> : <LogOut size={12} />}
                          Check Out ({checkOutEligible.length})
                        </button>
                      );
                    })()}
                  </>
                );
              })()}
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500" size={14} />
                <input 
                  type="text" 
                  placeholder="Search guest, room, conf #..."
                  className="bg-zinc-950 border border-zinc-800 rounded-lg pl-8 pr-4 py-1.5 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500 min-w-[200px]"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(activeTab === 'checkin_history' || activeTab === 'checkout_history') ? (
              <select
                value={historyPeriod}
                onChange={(e) => setHistoryPeriod(e.target.value as any)}
                className="bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1.5 text-[10px] font-bold text-zinc-400 focus:outline-none focus:border-emerald-500"
              >
                <option value="all">Period: All</option>
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
              </select>
            ) : (
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as any)}
                className="bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1.5 text-[10px] font-bold text-zinc-400 focus:outline-none focus:border-emerald-500"
              >
                <option value="all">Status: All</option>
                <option value="pending">Pending</option>
                <option value="confirmed">Confirmed</option>
                <option value="checked_in">In-House</option>
                <option value="checked_out">Departed</option>
                <option value="cancelled">Cancelled</option>
                <option value="no_show">No Show</option>
              </select>
            )}

            <select
              value={paymentStatusFilter}
              onChange={(e) => setPaymentStatusFilter(e.target.value)}
              className="bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1.5 text-[10px] font-bold text-zinc-400 focus:outline-none focus:border-emerald-500"
            >
              <option value="all">Payment: All</option>
              <option value="unpaid">Unpaid</option>
              <option value="partial">Partial</option>
              <option value="paid">Settled</option>
            </select>

            <select
              value={roomTypeFilter}
              onChange={(e) => setRoomTypeFilter(e.target.value)}
              className="bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1.5 text-[10px] font-bold text-zinc-400 focus:outline-none focus:border-emerald-500"
            >
              <option value="all">Type: All</option>
              {roomTypes.map(t => (
                <option key={t.id} value={t.name}>{t.name}</option>
              ))}
            </select>

            <select
              value={staffFilter}
              onChange={(e) => setStaffFilter(e.target.value)}
              className="bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1.5 text-[10px] font-bold text-zinc-400 focus:outline-none focus:border-emerald-500 max-w-[160px] truncate"
              title="Filter records by Staff Member"
            >
              <option value="all">Staff: All Staff</option>
              {staffMembers.map(s => (
                <option key={s.id || s.uid} value={s.id || s.uid || s.email}>
                  Staff: {s.displayName || s.name || s.email}
                </option>
              ))}
            </select>

            <div className="flex items-center gap-1.5 bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1.5">
              <Calendar size={12} className="text-emerald-500" />
              <input 
                type="date"
                className="bg-transparent text-[10px] font-bold text-zinc-400 focus:outline-none appearance-none w-24"
               
                value={dateRange.start}
                onChange={(e) => setDateRange({ ...dateRange, start: e.target.value })}
              />
              <span className="text-zinc-700">-</span>
              <input 
                type="date"
                className="bg-transparent text-[10px] font-bold text-zinc-400 focus:outline-none appearance-none w-24"
               
                value={dateRange.end}
                onChange={(e) => setDateRange({ ...dateRange, end: e.target.value })}
              />
            </div>

            <div className="ml-auto flex items-center gap-2">
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as any)}
                className="bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1.5 text-[10px] font-bold text-zinc-400 focus:outline-none"
              >
                <option value="checkIn">Sort: Date</option>
                <option value="guestName">Sort: Name</option>
                <option value="roomNumber">Sort: Room</option>
                <option value="status">Sort: Status</option>
              </select>
              <button
                onClick={() => setSortOrder(prev => prev === 'asc' ? 'desc' : 'asc')}
                className="p-1.5 bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-500 hover:text-emerald-500 transition-colors"
              >
                {sortOrder === 'asc' ? <TrendingUp size={14} /> : <ArrowDownRight size={14} />}
              </button>
            </div>
          </div>
        </div>

        {/* Pending Grace Period Requests Alert Banner */}
        {(() => {
          const pendingGraceReservations = reservations.filter(r => r.status === 'checked_in' && r.gracePeriodRequest?.status === 'pending');
          if (pendingGraceReservations.length === 0) return null;

          return (
            <div className="mx-6 mt-4 p-3.5 bg-amber-500/10 border border-amber-500/30 rounded-xl flex items-center justify-between flex-wrap gap-2 text-xs">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-amber-500/20 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
                  <Clock className="w-4 h-4 animate-spin" />
                </div>
                <div>
                  <div className="font-bold text-amber-300 flex items-center gap-2">
                    <span>{pendingGraceReservations.length} Pending Grace Period Request{pendingGraceReservations.length > 1 ? 's' : ''}</span>
                    <span className="px-1.5 py-0.2 rounded text-[9px] font-black uppercase bg-amber-400 text-zinc-950">
                      Needs Hotel Admin Action
                    </span>
                  </div>
                  <p className="text-[11px] text-zinc-400">
                    Staff requested extra checkout grace time for: {pendingGraceReservations.map(r => `Room ${r.roomNumber} (${r.guestName})`).join(', ')}.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedResForGraceModal(pendingGraceReservations[0])}
                className="px-3 py-1.5 bg-amber-400 hover:bg-amber-300 text-black font-bold text-xs rounded-lg transition-all flex items-center gap-1.5 active:scale-95 shadow-xs shadow-amber-500/20"
              >
                <span>Review Request</span>
                <ArrowRight size={13} />
              </button>
            </div>
          );
        })()}

        <div className="overflow-x-auto -mx-4 sm:mx-0 px-4 sm:px-0">
          <table className="w-full text-left min-w-[700px]">
            <thead>
              <tr className="text-[10px] text-zinc-500 uppercase font-bold tracking-wider border-b border-zinc-800">
                <th className="px-6 py-4 w-10">
                  <input 
                    type="checkbox"
                    className="rounded border-zinc-800 bg-zinc-950 text-emerald-500 focus:ring-emerald-500"
                    checked={selectedReservations.length === filteredReservations.length && filteredReservations.length > 0}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setSelectedReservations(filteredReservations.map(r => r.id));
                      } else {
                        setSelectedReservations([]);
                      }
                    }}
                  />
                </th>
                <th className="px-6 py-4">Guest</th>
                <th className="px-6 py-4">Room</th>
                <th className="px-6 py-4">Dates</th>
                <th className="px-6 py-4">Amount</th>
                <th className="px-6 py-4">Status</th>
                <th className="px-6 py-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {isFetching ? (
                Array.from({ length: 5 }).map((_, i) => (
                  <tr key={i} className="animate-pulse">
                    <td className="px-6 py-4"><div className="w-4 h-4 bg-zinc-800 rounded" /></td>
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-3">
                        <div className="w-8 h-8 bg-zinc-800 rounded-full" />
                        <div className="space-y-2">
                          <div className="w-24 h-3 bg-zinc-800 rounded" />
                          <div className="w-16 h-2 bg-zinc-800 rounded opacity-50" />
                        </div>
                      </div>
                    </td>
                    <td className="px-6 py-4"><div className="w-20 h-3 bg-zinc-800 rounded" /></td>
                    <td className="px-6 py-4"><div className="w-24 h-3 bg-zinc-800 rounded" /></td>
                    <td className="px-6 py-4"><div className="w-24 h-4 bg-zinc-800 rounded" /></td>
                    <td className="px-6 py-4"><div className="w-16 h-4 bg-zinc-800 rounded" /></td>
                    <td className="px-6 py-4"><div className="w-20 h-8 bg-zinc-800 rounded ml-auto" /></td>
                  </tr>
                ))
              ) : filteredReservations.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-6 py-12 text-center text-zinc-500">
                    No reservations found matching your criteria.
                  </td>
                </tr>
              ) : (
                paginatedReservations.map(res => {
                  const resLedger = ledgerEntries.filter(e => e.reservationId === res.id);
                  const billing = calculateBilling(res, hotelWithCatalog, resLedger);
                  const taxDisplay = computeReservationTaxAwareDisplay(res, hotelWithCatalog, resLedger, {
                    taxVisibilityField: 'showOnFolio',
                  });
                  const bal = taxDisplay.balance;
                  return (
                    <tr key={res.id} className={cn(
                  "hover:bg-zinc-800/50 transition-colors",
                  selectedReservations.includes(res.id) && "bg-emerald-500/5"
                )}>
                  <td className="px-6 py-4">
                    <input 
                      type="checkbox"
                      className="rounded border-zinc-800 bg-zinc-950 text-emerald-500 focus:ring-emerald-500"
                      checked={selectedReservations.includes(res.id)}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setSelectedReservations([...selectedReservations, res.id]);
                        } else {
                          setSelectedReservations(selectedReservations.filter(id => id !== res.id));
                        }
                      }}
                    />
                  </td>
                  <td className="px-6 py-4">
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 bg-zinc-800 rounded-full flex items-center justify-center text-zinc-500">
                        {res.corporateId ? <Building2 size={14} /> : <User size={14} />}
                      </div>
                      <div>
                        <div className="text-sm font-medium text-zinc-50 flex items-center gap-1.5 flex-wrap">
                          {res.guestName}
                          {getConfirmationNumber(res) && (
                            <span
                              className="inline-flex items-center px-1.5 py-0.5 bg-zinc-800/80 border border-zinc-700/70 text-zinc-300 rounded font-mono text-[9px] font-bold tracking-wider"
                              title={`Confirmation Number: ${getConfirmationNumber(res)}`}
                            >
                              Conf: {getConfirmationNumber(res)}
                            </span>
                          )}
                          {(() => {
                            const guestStaysList = reservations.filter(r => r.guestId === res.guestId || (res.guestEmail && r.guestEmail === res.guestEmail));
                            const completedCount = guestStaysList.filter(r => r.status === 'checked_out').length;
                            const activeCount = guestStaysList.filter(r => r.status === 'checked_in').length;
                            const staysCount = completedCount + activeCount;
                            if (staysCount > 1) {
                              return (
                                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 rounded-md text-[9px] font-bold tracking-wide" title={`${staysCount} total registered stays`}>
                                  <Sparkles size={9} />
                                  Returning ({staysCount})
                                </span>
                              );
                            }
                            return null;
                          })()}
                        </div>
                        {(() => {
                          const linkedGuest = guests.find(g => g.id === res.guestId);
                          const gPhone = res.guestPhone || linkedGuest?.phone;
                          const gEmail = res.guestEmail || linkedGuest?.email;
                          if (!gPhone && !gEmail) return null;
                          return (
                            <div className="text-[10px] text-zinc-400 font-normal flex items-center gap-1.5 flex-wrap mt-0.5">
                              {gPhone && <span>{gPhone}</span>}
                              {gPhone && gEmail && <span className="text-zinc-600">•</span>}
                              {gEmail && <span className="text-zinc-500">{gEmail}</span>}
                            </div>
                          );
                        })()}
                        {(() => {
                          const linkedGuest = guests.find(g => g.id === res.guestId);
                          const corpId = res.corporateId || linkedGuest?.corporateId;
                          const isCorp = Boolean(corpId || res.corporateReference || linkedGuest?.tags?.includes('Corporate'));
                          if (!isCorp) return null;
                          const corpName = corporateAccounts.find(a => a.id === corpId)?.name || res.corporateReference || 'Corporate Guest';
                          return (
                            <div className="text-[10px] text-blue-400 font-bold flex flex-col gap-0.5 mt-0.5">
                              <div className="flex items-center gap-1">
                                <Building2 size={10} />
                                {corpName}
                              </div>
                              {res.corporateReference && (
                                <div className="text-zinc-400 font-normal">Ref: {res.corporateReference}</div>
                              )}
                            </div>
                          );
                        })()}
                        {(() => {
                          const linkedGuest = guests.find(g => g.id === res.guestId);
                          const depositBal = getAvailableGuestDeposit(linkedGuest);
                          if (!linkedGuest || depositBal <= 0.01) return null;
                          return (
                            <button
                              type="button"
                              onClick={() => setDepositModalGuest(linkedGuest)}
                              className="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-300 text-[9px] font-bold transition-colors"
                              title="Open Guest Account Deposit Wallet"
                            >
                              <Wallet size={9} className="text-emerald-400" />
                              <span>Deposit: {formatCurrency(depositBal, currency, exchangeRate)}</span>
                            </button>
                          );
                        })()}
                      </div>
                    </div>
                  </td>
                  <td className="px-6 py-4">
                    <div className="font-bold text-zinc-50 flex items-center gap-2 group/roomrelative text-sm flex-wrap">
                      <span>Room {res.roomNumber}</span>
                      {res.isPrincipalRoom && (
                        <span className="px-1.5 py-0.5 rounded text-[8px] font-black uppercase tracking-wider bg-amber-500/20 text-amber-300 border border-amber-500/30">
                          Master ({res.linkedRoomNumbers?.length || 0})
                        </span>
                      )}
                      {res.principalReservationId && (
                        <span className="px-1.5 py-0.5 rounded text-[8px] font-bold uppercase tracking-wider bg-blue-500/20 text-blue-300 border border-blue-500/30">
                          Linked #{res.principalRoomNumber || 'M'}
                        </span>
                      )}
                      {(() => {
                        const room = rooms.find(r => r.id === res.roomId);
                        if (!room) return null;
                        if (!room.notes && (!room.amenities || room.amenities.length === 0)) return null;
                        return (
                          <div className="group relative">
                            <Info size={12} className="text-zinc-500 cursor-help" />
                            <div className="absolute left-0 bottom-full mb-2 w-48 p-3 bg-zinc-900 border border-zinc-800 rounded-xl shadow-2xl opacity-0 scale-95 group-hover/roomrelative:opacity-100 group-hover/roomrelative:scale-100 pointer-events-none transition-all z-50 origin-bottom-left">
                              {room.notes && (
                                <div className="mb-2">
                                  <div className="text-[8px] font-bold text-amber-500 uppercase mb-0.5">Room Notes</div>
                                  <p className="text-[10px] text-zinc-400 italic leading-tight">{room.notes}</p>
                                </div>
                              )}
                              {room.amenities && room.amenities.length > 0 && (
                                <div>
                                  <div className="text-[8px] font-bold text-zinc-500 uppercase mb-0.5">Amenities</div>
                                  <div className="flex flex-wrap gap-1">
                                    {(room.amenities || []).slice(0, 5).map(a => (
                                      <span key={a} className="text-[8px] px-1 bg-zinc-900 text-zinc-500 rounded border border-zinc-700">{a}</span>
                                    ))}
                                    {room.amenities.length > 5 && <span className="text-[8px] text-zinc-600">+{room.amenities.length - 5} more</span>}
                                  </div>
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })()}
                      {(() => {
                        const room = rooms.find(r => r.id === res.roomId || r.roomNumber === res.roomNumber);
                        if (!isRoomRestaurantPostingBlocked(room)) return null;
                        const info = room?.restaurantPostingRestriction;
                        return (
                          <span
                            title={
                              info
                                ? `Restaurant Posting Blocked by ${info.updatedByName} (${safeFormatDate(info.updatedAt, 'MMM dd, HH:mm')}): ${info.reason}`
                                : 'Restaurant posting is blocked for this room'
                            }
                            className="px-1.5 py-0.5 rounded text-[8px] font-black uppercase tracking-wider bg-red-500/15 text-red-400 border border-red-500/30 flex items-center gap-1"
                          >
                            <UtensilsCrossed size={9} />
                            Rest. Blocked
                          </span>
                        );
                      })()}
                    </div>
                  </td>
          <td className="px-6 py-4 text-xs text-zinc-400">
            <div className="flex items-center gap-1.5 mb-1">
              <Calendar size={12} className="text-emerald-500" /> 
              <span className="font-bold text-zinc-200">
                In: {res.checkIn} {res.checkInTime ? `@ ${res.checkInTime}` : ''}
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-zinc-400">
              <Calendar size={12} className={res.status === 'checked_out' ? "text-blue-400" : "text-zinc-600"} /> 
              <span className={res.status === 'checked_out' ? "text-zinc-300 font-medium" : "text-zinc-400"}>
                {res.status === 'checked_out' ? 'Out:' : 'Due:'} {res.checkOut} {res.checkOutTime ? `@ ${res.checkOutTime}` : ''}
              </span>
            </div>
            
            <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
              <div className="flex items-center gap-1">
                <Clock size={10} className="text-zinc-600" />
                <StayDurationDisplay 
                  checkIn={res.checkIn} 
                  checkOut={res.checkOut} 
                  overstayNights={res.overstayNights}
                  status={res.status}
                  hotel={hotel}
                  res={res}
                  className="text-[10px] font-black uppercase text-zinc-500 bg-zinc-950 px-1 inline-block rounded border border-zinc-800/50 italic tracking-tighter"
                />
              </div>
              {res.status === 'checked_in' && res.gracePeriodRequest?.status === 'pending' && (
                <button
                  type="button"
                  onClick={() => setSelectedResForGraceModal(res)}
                  title={`Grace extension requested (+${res.gracePeriodRequest.requestedMinutes}m) by ${res.gracePeriodRequest.requestedBy}. Click to review.`}
                  className="px-2 py-0.5 rounded text-[9px] font-black uppercase tracking-wider bg-amber-500/20 text-amber-300 border border-amber-500/40 flex items-center gap-1 hover:bg-amber-500/30 transition-all cursor-pointer animate-pulse"
                >
                  <Clock size={10} className="text-amber-400" />
                  Req: +{res.gracePeriodRequest.requestedMinutes}m
                </button>
              )}
              {res.status === 'checked_in' && (() => {
                const graceInfo = getGracePeriodInfo(res, hotel);
                if (graceInfo.isWithinGracePeriod) {
                  return (
                    <span 
                      title={`Within Grace Period until ${graceInfo.effectiveCheckoutTimeStr} (${graceInfo.minutesRemainingInGrace}m left)`}
                      className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-500/10 text-amber-400 border border-amber-500/30 flex items-center gap-1"
                    >
                      <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse"></span>
                      Grace ({graceInfo.minutesRemainingInGrace}m)
                    </span>
                  );
                } else if (graceInfo.isOverstay) {
                  return (
                    <span 
                      title="Grace period expired. Overstay fees active."
                      className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-red-500/10 text-red-400 border border-red-500/30"
                    >
                      Overstay
                    </span>
                  );
                }
                return null;
              })()}
            </div>

            {/* Audit & Staff Attribution Badges */}
            <div className="mt-2 pt-1.5 border-t border-zinc-800/80 flex flex-col gap-1 text-[10px]">
              {res.checkedInBy && (
                <div className="flex items-center gap-1 text-emerald-400/90 font-medium">
                  <UserCheck size={11} className="text-emerald-500 shrink-0" />
                  <span className="text-zinc-500 text-[9px] uppercase font-bold">Checked In:</span>
                  <span className="text-zinc-300 truncate max-w-[130px]" title={getStaffDisplay(res.checkedInBy, (res as any).checkedInByName)}>
                    {getStaffDisplay(res.checkedInBy, (res as any).checkedInByName)}
                  </span>
                  {(res.checkInTime || res.actualCheckIn) && (
                    <span className="text-zinc-500 text-[9px] font-mono">
                      ({res.checkInTime || safeFormatDate(res.actualCheckIn, 'HH:mm')})
                    </span>
                  )}
                </div>
              )}
              {res.checkedOutBy && (
                <div className="flex items-center gap-1 text-blue-400/90 font-medium">
                  <LogOut size={11} className="text-blue-500 shrink-0" />
                  <span className="text-zinc-500 text-[9px] uppercase font-bold">Checked Out:</span>
                  <span className="text-zinc-300 truncate max-w-[130px]" title={getStaffDisplay(res.checkedOutBy, (res as any).checkedOutByName)}>
                    {getStaffDisplay(res.checkedOutBy, (res as any).checkedOutByName)}
                  </span>
                  {(res.checkOutTime || res.actualCheckOut) && (
                    <span className="text-zinc-500 text-[9px] font-mono">
                      ({res.checkOutTime || safeFormatDate(res.actualCheckOut, 'HH:mm')})
                    </span>
                  )}
                </div>
              )}
              {res.bookedBy && (
                <div className="flex items-center gap-1 text-zinc-400 font-medium">
                  <span className="text-zinc-500 text-[9px] uppercase font-bold">Booked by:</span>
                  <span className="text-zinc-400 truncate max-w-[130px]" title={getStaffDisplay(res.bookedBy, (res as any).bookedByName)}>
                    {getStaffDisplay(res.bookedBy, (res as any).bookedByName)}
                  </span>
                  {res.createdAt && <span className="text-zinc-600 text-[9px]">({safeFormatDate(res.createdAt, 'MMM dd')})</span>}
                </div>
              )}
              {resLedger.length > 0 && (
                <div className="flex items-center gap-1 text-zinc-500 text-[9px]">
                  <Receipt size={10} className="text-purple-400 shrink-0" />
                  <span>{resLedger.length} bill {resLedger.length === 1 ? 'activity' : 'activities'} recorded</span>
                </div>
              )}
            </div>
          </td>
                  <td className="px-6 py-4 text-sm">
                    <div className="flex flex-col">
                      <span className="font-bold text-zinc-50">
                        {formatCurrency(taxDisplay.grossChargesBeforeAdjustments, currency, exchangeRate)}
                      </span>
                      <div className="text-[9px] text-zinc-500 font-bold uppercase tracking-tighter mt-1 space-y-0.5 leading-tight">
                        {(() => {
                          const bookedBaseTotal = calculateBookedRoomTotal(res, billing.originalNights, hotelWithCatalog, resLedger);
                          const effectiveBaseNightly = billing.originalNights > 0 ? bookedBaseTotal / billing.originalNights : billing.nightlyRate;
                          const hasRateDiff = Math.abs(effectiveBaseNightly - billing.nightlyRate) > 0.01;
                          return (
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span>Rate: {formatCurrency(billing.nightlyRate, currency, exchangeRate)} / night</span>
                              <span className="text-zinc-600">•</span>
                              <span>
                                Base ({billing.originalNights} {billing.originalNights === 1 ? 'night' : 'nights'}
                                {hasRateDiff ? ` @ ${formatCurrency(effectiveBaseNightly, currency, exchangeRate)}` : ''}): {formatCurrency(bookedBaseTotal, currency, exchangeRate)}
                              </span>
                            </div>
                          );
                        })()}
                        {taxDisplay.taxTotal > 0.01 && (
                          <div className={cn(
                            "flex items-center gap-1.5 flex-wrap font-semibold",
                            taxDisplay.exclusiveTaxTotal > 0.01 ? "text-emerald-400/90" : "text-blue-400/80"
                          )}>
                            {taxDisplay.exclusiveTaxTotal > 0.01 && (
                              <span>+ Excl. Tax: {formatCurrency(taxDisplay.exclusiveTaxTotal, currency, exchangeRate)}</span>
                            )}
                            {taxDisplay.inclusiveTaxTotal > 0.01 && (
                              <span>
                                {taxDisplay.exclusiveTaxTotal > 0.01 ? '• ' : ''}
                                Incl. Tax: {formatCurrency(taxDisplay.inclusiveTaxTotal, currency, exchangeRate)}
                              </span>
                            )}
                          </div>
                        )}
                        {billing.extraNights > 0 && (
                          <div className="text-red-400 font-semibold flex items-center gap-1 flex-wrap">
                            <span>Overstay (+{billing.extraNights} {billing.extraNights === 1 ? 'night' : 'nights'}):</span>
                            <span>{formatCurrency(billing.overstayCharge, currency, exchangeRate)}</span>
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-col gap-1.5 mt-2.5">
                      {(() => {
                        const totalPaid = taxDisplay.totalPayments;
                        const totalDiscount = taxDisplay.totalDiscounts || 0;
                        const totalRateAdj = taxDisplay.totalRateAdjustments || 0;
                        const isSettled = Math.abs(bal) <= 0.01;
                        const isCredit = bal < -0.01;
                        const isPartial = bal > 0.01 && totalPaid > 0;
                        const isOutstanding = bal > 0.01 && totalPaid <= 0;

                        let label = 'Outstanding';
                        let badgeStyle = "bg-red-500/10 text-red-400 border-red-500/20";
                        if (isSettled) {
                          label = 'Settled';
                          badgeStyle = "bg-emerald-500/10 text-emerald-400 border-emerald-500/20";
                        } else if (isCredit) {
                          label = 'Credit';
                          badgeStyle = "bg-blue-500/10 text-blue-400 border-blue-500/20";
                        } else if (isPartial) {
                          label = 'Partial';
                          badgeStyle = "bg-amber-500/10 text-amber-400 border-amber-500/20";
                        }

                        return (
                          <div className="flex flex-col gap-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className={cn("px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider rounded border", badgeStyle)}>
                                {label}
                              </span>
                              {totalPaid > 0 ? (
                                <span className="text-[10px] text-zinc-500 font-medium">
                                  ({formatCurrency(totalPaid, currency, exchangeRate)} paid)
                                </span>
                              ) : (
                                <span className="text-[10px] text-zinc-500 font-medium">
                                  (Unpaid)
                                </span>
                              )}
                            </div>
                            {totalRateAdj !== 0 && (
                              <div className={cn(
                                "text-[9px] font-medium flex items-center gap-1",
                                totalRateAdj < 0 ? "text-sky-400" : "text-amber-400"
                              )}>
                                <span>
                                  {totalRateAdj < 0 ? 'Rate Adj:' : 'Rate Adj (Upgrade):'}{' '}
                                  {totalRateAdj > 0 ? '+' : ''}
                                  {formatCurrency(totalRateAdj, currency, exchangeRate)}
                                  {taxDisplay.netStayCharges !== undefined && (
                                    <span className="text-zinc-400"> • Net: {formatCurrency(taxDisplay.netStayCharges, currency, exchangeRate)}</span>
                                  )}
                                </span>
                              </div>
                            )}
                            {totalDiscount > 0 && (
                              <div className="text-[9px] text-emerald-400 font-medium flex items-center gap-1">
                                <Tag size={10} className="text-emerald-400 shrink-0" />
                                <span>Discount: -{formatCurrency(totalDiscount, currency, exchangeRate)}</span>
                              </div>
                            )}
                            <div className={cn(
                              "text-[10px] font-mono px-1.5 py-0.5 rounded border w-fit font-bold",
                              isCredit 
                                ? "text-emerald-400 bg-emerald-500/5 border-emerald-500/10" 
                                : isSettled 
                                  ? "text-zinc-500 bg-zinc-500/5 border-zinc-500/10" 
                                  : "text-red-400 bg-red-500/5 border-red-500/10"
                            )}>
                              {isCredit 
                                ? `Credit: ${formatCurrency(Math.abs(bal), currency, exchangeRate)}` 
                                : isSettled 
                                  ? `Owed: ${formatCurrency(0, currency, exchangeRate)}`
                                  : `Owed: ${formatCurrency(bal, currency, exchangeRate)}`
                              }
                            </div>
                          </div>
                        );
                      })()}
                    </div>
                  </td>
                  <td className="px-6 py-4">
                    <div className="flex flex-col gap-1">
                      <span className={cn(
                        "px-2 py-1 rounded text-[10px] font-bold uppercase tracking-wider w-fit",
                        res.status === 'checked_in' ? "bg-emerald-500/10 text-emerald-500" :
                        res.status === 'pending' ? "bg-blue-500/10 text-blue-500" :
                        res.status === 'no_show' ? "bg-amber-500/10 text-amber-500" :
                        res.status === 'checked_out' ? "bg-zinc-800 text-zinc-400" : "bg-red-500/10 text-red-500"
                      )}>
                        {res.status.replace('_', ' ')}
                      </span>
                      {res.status === 'checked_in' && (
                        billing.isOverstaying ? (
                          <span className="px-2 py-0.5 bg-red-500/10 text-red-500 text-[8px] font-bold uppercase rounded w-fit animate-pulse">
                            Overstay
                          </span>
                        ) : new Date().toISOString().split('T')[0] === res.checkOut ? (
                          <span className="px-2 py-0.5 bg-amber-500/10 text-amber-500 text-[8px] font-bold uppercase rounded w-fit">
                            Due Out Today
                          </span>
                        ) : null
                      )}
                    </div>
                  </td>
                  <td className="px-6 py-4 text-right">
                    <div className="flex justify-end gap-2">
                      {(activeTab === 'checkin_history' || activeTab === 'checkout_history') ? (
                        <>
                          <button 
                            type="button"
                            onClick={() => setShowAuditModal(res)}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-800 text-amber-300 hover:bg-zinc-700 hover:text-amber-200 border border-amber-500/20 rounded-lg transition-all active:scale-95 font-bold text-[10px] uppercase tracking-wider"
                            title="View Staff Audit Trail & Recorded Activities"
                          >
                            <History size={14} className="text-amber-400" />
                            Audit Trail
                          </button>
                          <button 
                            onClick={() => setShowFolioModal(res)}
                            className="flex items-center gap-2 px-3 py-1.5 bg-zinc-800 text-zinc-300 hover:bg-zinc-700 rounded-lg transition-all active:scale-95 font-bold text-[10px] uppercase tracking-wider"
                            title="View Guest Folio"
                          >
                            <Receipt size={14} />
                            View Folio
                          </button>
                          <button 
                            onClick={() => setShowReceipt({ res, type: 'comprehensive' })}
                            className="flex items-center gap-2 px-3 py-1.5 bg-zinc-800 text-zinc-300 hover:bg-zinc-700 rounded-lg transition-all active:scale-95 font-bold text-[10px] uppercase tracking-wider"
                            title="Print Comprehensive Receipt"
                          >
                            <FileText size={14} />
                            Receipt
                          </button>
                          {res.status === 'checked_out' && (taxDisplay.balance > 0.01 || (res.ledgerBalance || 0) > 0.01) && (hasPermission(profile, 'process_payments', customRoles) || hasPermission(profile, 'receive_payments', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                            <button 
                              type="button"
                              onClick={() => {
                                const targetBal = Math.max(0, Number(taxDisplay.balance.toFixed(2)));
                                const amount = prompt(`Enter payment amount to settle outstanding balance (max ${targetBal}):`, String(targetBal));
                                if (amount && !isNaN(Number(amount)) && Number(amount) > 0) {
                                  updatePayment(res, Number(amount));
                                }
                              }}
                              className="flex items-center gap-2 px-3 py-1.5 bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/20 border border-emerald-500/20 rounded-lg transition-all active:scale-95 font-bold text-[10px] uppercase tracking-wider"
                              title="Settle Outstanding Balance"
                            >
                              <DollarSign size={14} />
                              Settle Balance
                            </button>
                          )}
                        </>
                      ) : (
                        <>
                          {res.status === 'checked_in' && (
                            <>
                              {(hasPermission(profile, 'edit_reservations', customRoles) || hasPermission(profile, 'manage_rooms', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                                <button 
                                  type="button"
                                  onClick={() => setShowTransferModal(res)}
                                  className="p-2 text-zinc-400 hover:bg-zinc-800 rounded-lg transition-all active:scale-90"
                                  title="Transfer Room"
                                >
                                  <RefreshCw size={18} />
                                </button>
                              )}
                              {(hasPermission(profile, 'extend_stay', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                                <button 
                                  type="button"
                                  onClick={() => {
                                    setNewCheckOutDate(res.checkOut);
                                    setShowPostponeModal(res);
                                  }}
                                  className="p-2 text-blue-400 hover:bg-blue-500/10 rounded-lg transition-all active:scale-90"
                                  title="Postpone Stay / Extend"
                                >
                                  <Calendar size={18} />
                                </button>
                              )}
                              {(hasPermission(profile, 'edit_reservations', customRoles) || hasPermission(profile, 'post_charges', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                                <button 
                                  type="button"
                                  onClick={() => openDiscountModal(res)}
                                  className="p-2 text-amber-500 hover:bg-amber-500/10 rounded-lg transition-all active:scale-90"
                                  title="Apply Discount"
                                >
                                  <Tag size={18} />
                                </button>
                              )}
                              {(hasPermission(profile, 'post_charges', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                                <button 
                                  type="button"
                                  onClick={() => setShowChargeModal(res)}
                                  className="p-2 text-emerald-500 hover:bg-emerald-500/10 rounded-lg transition-all active:scale-90"
                                  title="Post Charge to Room"
                                >
                                  <Plus size={18} />
                                </button>
                              )}
                              <button 
                                type="button"
                                onClick={() => setShowFolioModal(res)}
                                className="p-2 text-zinc-500 hover:bg-zinc-800 rounded-lg transition-all active:scale-90"
                                title="Guest Folio"
                              >
                                <FileText size={18} />
                              </button>
                              <button 
                                type="button"
                                onClick={() => setShowAuditModal(res)}
                                className="p-2 text-amber-400/80 hover:bg-amber-500/10 rounded-lg transition-all active:scale-90"
                                title="Operational Audit Trail & Activity Log"
                              >
                                <History size={18} />
                              </button>
                              <button 
                                type="button"
                                onClick={() => setShowDigitalKeyModal(res)}
                                className="p-2 text-purple-400 hover:bg-purple-500/10 rounded-lg transition-all active:scale-90"
                                title="Room Digital SmartKey"
                              >
                                <QrCode size={18} />
                              </button>
                              {canManageRoomRestaurantPosting(profile, customRoles) && (() => {
                                const targetRoom = rooms.find(r => r.id === res.roomId || r.roomNumber === res.roomNumber);
                                if (!targetRoom) return null;
                                const isRestBlocked = isRoomRestaurantPostingBlocked(targetRoom);
                                return (
                                  <button
                                    type="button"
                                    onClick={() => setRestaurantPostingRoomModal({ room: targetRoom, guestName: res.guestName })}
                                    className={cn(
                                      "p-2 rounded-lg transition-all active:scale-90",
                                      isRestBlocked
                                        ? "bg-red-500/15 text-red-400 hover:bg-red-500/25 border border-red-500/30"
                                        : "text-zinc-400 hover:text-amber-400 hover:bg-amber-500/10"
                                    )}
                                    title={isRestBlocked ? `Unblock Restaurant Posting (Blocked for Room ${targetRoom.roomNumber})` : `Block Restaurant Posting for Room ${targetRoom.roomNumber}`}
                                  >
                                    <UtensilsCrossed size={18} />
                                  </button>
                                );
                              })()}
                              {(hasPermission(profile, 'check_out_guests', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (() => {
                                const policy = canCheckout(hotelWithCatalog, profile, res, resLedger, customRoles);
                                const pendingReconcileOnly = !policy.allowed && isCheckoutBlockedOnlyByPendingReconciliation(
                                  policy,
                                  hotelWithCatalog,
                                  profile,
                                  res,
                                  resLedger,
                                  customRoles
                                );
                                const isBlocked = !policy.allowed && !pendingReconcileOnly;
                                return (
                                  <button 
                                    type="button"
                                    onClick={() => !isBlocked && setCheckoutPreviewRes(res)}
                                    className={cn(
                                      "p-2 rounded-lg transition-all active:scale-90 disabled:cursor-not-allowed",
                                      isBlocked 
                                        ? "text-red-400/50 hover:bg-red-500/5 opacity-50" 
                                        : "text-blue-500 hover:bg-blue-500/10"
                                    )}
                                    title={isBlocked ? (policy.message || "Checkout Blocked") : pendingReconcileOnly ? "Check Out (Reconciles folio balance & verifies Audit Gate)" : "Check Out (Preview Fees)"}
                                    disabled={loading || isBlocked}
                                  >
                                    {isBlocked ? <Lock size={18} /> : <LogOut size={18} />}
                                  </button>
                                );
                              })()}
                            </>
                          )}

                          {res.status === 'checked_out' && (
                            <>
                              <button 
                                type="button"
                                onClick={() => setShowFolioModal(res)}
                                className="p-2 text-zinc-400 hover:bg-zinc-800 rounded-lg transition-all active:scale-90"
                                title="Guest Folio"
                              >
                                <FileText size={18} />
                              </button>
                              <button 
                                type="button"
                                onClick={() => setShowAuditModal(res)}
                                className="p-2 text-amber-400/80 hover:bg-amber-500/10 rounded-lg transition-all active:scale-90"
                                title="Operational Audit Trail & Activity Log"
                              >
                                <History size={18} />
                              </button>
                              {(taxDisplay.balance > 0.01 || (res.ledgerBalance || 0) > 0.01) && (hasPermission(profile, 'process_payments', customRoles) || hasPermission(profile, 'receive_payments', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                                <button 
                                  type="button"
                                  onClick={() => {
                                    const targetBal = Math.max(0, Number(taxDisplay.balance.toFixed(2)));
                                    const amount = prompt(`Enter payment amount to settle outstanding balance (max ${targetBal}):`, String(targetBal));
                                    if (amount && !isNaN(Number(amount)) && Number(amount) > 0) {
                                      updatePayment(res, Number(amount));
                                    }
                                  }}
                                  className="p-2 text-emerald-500 hover:bg-emerald-500/10 rounded-lg transition-all active:scale-90"
                                  title="Settle Outstanding Balance"
                                >
                                  <DollarSign size={18} />
                                </button>
                              )}
                            </>
                          )}
                          
                          {res.status === 'pending' && (
                            <>
                              <button 
                                type="button"
                                onClick={() => setShowAuditModal(res)}
                                className="p-2 text-amber-400/80 hover:bg-amber-500/10 rounded-lg transition-all active:scale-90"
                                title="Operational Audit Trail & Activity Log"
                              >
                                <History size={18} />
                              </button>
                              {((hotelWithCatalog?.settings || hotel.settings)?.reservations?.allowConfirmation ?? true) && (hasPermission(profile, 'edit_reservations', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                                <button 
                                  onClick={() => updateReservationStatus(res, 'confirmed')}
                                  className="p-2 text-blue-500 hover:bg-blue-500/10 rounded-lg transition-all active:scale-90"
                                  title="Confirm Reservation"
                                >
                                  <CheckCircle2 size={18} />
                                </button>
                              )}
                              {(hasPermission(profile, 'receive_payments', customRoles) || hasPermission(profile, 'process_payments', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                                <button 
                                  onClick={() => {
                                    const amount = prompt("Enter payment amount:");
                                    if (amount && !isNaN(Number(amount))) {
                                      updatePayment(res, Number(amount));
                                    }
                                  }}
                                  className="p-2 text-amber-500 hover:bg-amber-500/10 rounded-lg transition-all active:scale-90"
                                  title="Take Prepayment / Deposit"
                                >
                                  <DollarSign size={18} />
                                </button>
                              )}
                              {(hasPermission(profile, 'check_in_guests', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                                <button 
                                  onClick={() => updateReservationStatus(res, 'checked_in')}
                                  className="p-2 text-emerald-500 hover:bg-emerald-500/10 rounded-lg transition-all active:scale-90 disabled:opacity-30 disabled:cursor-not-allowed"
                                  title={(() => {
                                    const activeStay = reservations.find(r => r.roomId === res.roomId && r.status === 'checked_in' && r.id !== res.id);
                                    if (activeStay) return `Room ${res.roomNumber} is currently occupied by "${activeStay.guestName}". They must check out first.`;
                                    const room = rooms.find(r => r.id === res.roomId);
                                    const guest = guests.find(g => g.id === res.guestId);
                                    const policy = canCheckIn(hotelWithCatalog || hotel, profile, res, room, guest, reservations, customRoles);
                                    return policy.allowed ? "Check In" : policy.message;
                                  })()}
                                  disabled={loading || (() => {
                                    const activeStay = reservations.find(r => r.roomId === res.roomId && r.status === 'checked_in' && r.id !== res.id);
                                    if (activeStay) return true;
                                    return !canCheckIn(hotelWithCatalog || hotel, profile, res, rooms.find(r => r.id === res.roomId), guests.find(g => g.id === res.guestId), reservations, customRoles).allowed;
                                  })()}
                                >
                                  <CheckCircle2 size={18} />
                                </button>
                              )}
                              {(hasPermission(profile, 'cancel_reservations', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                                <button 
                                  onClick={() => setShowConfirmAction({ res, action: 'no_show' })}
                                  className="p-2 text-amber-500 hover:bg-amber-500/10 rounded-lg transition-all active:scale-90 disabled:opacity-30 disabled:cursor-not-allowed"
                                  title={(() => {
                                    const policy = canMarkNoShow(hotel, profile, res, customRoles);
                                    return policy.allowed ? "Mark No-Show" : policy.message;
                                  })()}
                                  disabled={loading || !canMarkNoShow(hotel, profile, res, customRoles).allowed}
                                >
                                  <UserX size={18} />
                                </button>
                              )}
                              {(hasPermission(profile, 'cancel_reservations', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                                <button 
                                  onClick={() => setShowConfirmAction({ res, action: 'cancelled' })}
                                  className="p-2 text-red-500 hover:bg-red-500/10 rounded-lg transition-all active:scale-90 disabled:opacity-30 disabled:cursor-not-allowed"
                                  title={(() => {
                                    const policy = canCancelReservation(hotel, profile, res, customRoles);
                                    return policy.allowed ? "Cancel" : policy.message;
                                  })()}
                                  disabled={loading || !canCancelReservation(hotel, profile, res, customRoles).allowed}
                                >
                                  <XCircle size={18} />
                                </button>
                              )}
                            </>
                          )}

                          {(profile && (hasPermission(profile, 'edit_reservations', customRoles) || profile.role === 'hotelAdmin' || profile.role === 'superAdmin')) && (
                            <button 
                              onClick={() => {
                                const policy = canEditReservation(hotel, profile, res, customRoles);
                                if (!policy.allowed) {
                                  showPolicyBlockedToast(policy, 'Editing disabled');
                                  return;
                                }
                                setEditingReservation(res);
                                setEditForm({
                                  checkIn: res.checkIn,
                                  checkOut: res.checkOut,
                                  totalAmount: res.totalAmount,
                                  notes: res.notes || '',
                                  bookingSource: res.bookingSource || res.source || defaultBookingSource?.name || 'Walk-in'
                                });
                              }}
                              className={cn(
                                "p-2 rounded-lg transition-all active:scale-90",
                                !canEditReservation(hotel, profile, res, customRoles).allowed
                                  ? "text-zinc-600 cursor-not-allowed"
                                  : "text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800"
                              )}
                              title={(() => {
                                const policy = canEditReservation(hotel, profile, res, customRoles);
                                return policy.allowed ? "Edit Reservation" : policy.message;
                              })()}
                            >
                              <Edit2 size={18} />
                            </button>
                          )}

                          <button 
                            onClick={() => setShowFolioModal(res)}
                            className="flex items-center gap-2 px-3 py-1.5 bg-emerald-500/10 text-emerald-500 hover:bg-emerald-500/20 rounded-lg transition-all active:scale-95 font-bold text-[10px] uppercase tracking-wider"
                            title="View Guest Folio"
                          >
                            <Receipt size={14} />
                            View Folio
                          </button>

                          {res.status === 'checked_in' && (hasPermission(profile, 'extend_stay', customRoles) || hasPermission(profile, 'edit_reservations', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                            <button 
                              type="button"
                              onClick={() => setSelectedResForGraceModal(res)}
                              className={cn(
                                "flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg transition-all active:scale-95 font-bold text-[10px] uppercase tracking-wider border",
                                res.gracePeriodRequest?.status === 'pending'
                                  ? "bg-amber-500/20 text-amber-300 border-amber-500/60 shadow-xs shadow-amber-500/20 animate-pulse"
                                  : "bg-amber-500/10 text-amber-300 hover:bg-amber-500/20 border-amber-500/30"
                              )}
                              title={res.gracePeriodRequest?.status === 'pending' ? `Pending grace request: +${res.gracePeriodRequest.requestedMinutes}m. Click to review.` : "Extend checkout grace period without penalty"}
                            >
                              <Clock size={13} className="text-amber-400" />
                              <span>Grace</span>
                              {res.gracePeriodRequest?.status === 'pending' && (
                                <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-ping"></span>
                              )}
                            </button>
                          )}

                          <button 
                            onClick={() => setShowDigitalKeyModal(res)}
                            style={{ cursor: 'pointer' }}
                            className="flex items-center gap-2 px-3 py-1.5 bg-purple-500/10 text-purple-400 hover:bg-purple-500/20 border border-purple-500/20 rounded-lg transition-all active:scale-95 font-bold text-[10px] uppercase tracking-wider"
                            title="Generate and view Room Digital SmartKey QR Code"
                          >
                            <QrCode size={14} />
                            SmartKey
                          </button>

                          {(profile && (hasPermission(profile, 'delete_reservations', customRoles) || profile.role === 'hotelAdmin' || profile.role === 'superAdmin')) && (
                            <button 
                              onClick={() => setShowConfirmAction({ res, action: 'delete' })}
                              className="p-2 text-zinc-500 hover:text-red-500 hover:bg-red-500/10 rounded-lg transition-all active:scale-90 disabled:opacity-50"
                              title="Delete Reservation"
                              disabled={loading}
                            >
                              <Trash2 size={18} />
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            }))}
            </tbody>
          </table>
        </div>
        <Pagination
          currentPage={reservationsPage}
          totalItems={filteredReservations.length}
          pageSize={reservationsPageSize}
          onPageChange={setReservationsPage}
          onPageSizeChange={setReservationsPageSize}
          pageSizeOptions={[10, 25, 50, 100]}
          itemLabel="reservations"
        />
      </div>

      {/* Edit Reservation Modal */}
      {editingReservation && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 z-50 overflow-y-auto">
          <motion.div 
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-zinc-900 border border-zinc-800 p-6 sm:p-8 rounded-2xl w-full max-w-md max-h-[90vh] overflow-y-auto my-auto shadow-2xl"
          >
            <h3 className="text-xl font-bold text-zinc-50 mb-6">Edit Reservation</h3>
            <form onSubmit={handleEditReservation} className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Check In</label>
                  <div className="relative">
                    <input 
                      type="date" 
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none appearance-none"
                     
                      value={editForm.checkIn}
                      min={profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin' ? undefined : format(new Date(), 'yyyy-MM-dd')}
                      onChange={(e) => setEditForm({ ...editForm, checkIn: e.target.value })}
                    />
                    <Calendar className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500 pointer-events-none" size={18} />
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Check Out</label>
                  <div className="relative">
                    <input 
                      type="date" 
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none appearance-none"
                     
                      value={editForm.checkOut}
                      onChange={(e) => setEditForm({ ...editForm, checkOut: e.target.value })}
                    />
                    <Calendar className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500 pointer-events-none" size={18} />
                  </div>
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Total Amount (Discounted/Adjusted)</label>
                <input 
                  type="number" 
                  min="0"
                  step="0.01"
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                  value={editForm.totalAmount}
                  onChange={(e) => setEditForm({ ...editForm, totalAmount: Number(e.target.value) })}
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Booking Source</label>
                <select
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none text-sm"
                  value={editForm.bookingSource || 'Walk-in'}
                  onChange={(e) => setEditForm({ ...editForm, bookingSource: e.target.value })}
                >
                  {activeBookingSources.map(src => (
                    <option key={src.id} value={src.name}>
                      {src.name}{src.isDefault ? ' (Default)' : ''}
                    </option>
                  ))}
                  {editForm.bookingSource && !activeBookingSources.some(s => s.name === editForm.bookingSource) && (
                    <option value={editForm.bookingSource}>
                      {editForm.bookingSource} (Inactive)
                    </option>
                  )}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Notes</label>
                <textarea 
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none resize-none h-20"
                  value={editForm.notes}
                  onChange={(e) => setEditForm({ ...editForm, notes: e.target.value })}
                />
              </div>
              <div className="flex gap-3 pt-4">
                <button
                  type="button"
                  onClick={() => setEditingReservation(null)}
                  className="flex-1 py-2 bg-zinc-800 text-zinc-400 rounded-lg font-bold hover:bg-zinc-700 transition-all"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2 bg-emerald-500 text-black rounded-lg font-bold hover:bg-emerald-400 transition-all active:scale-95"
                >
                  Save Changes
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}

      {showTransferModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 z-50 overflow-y-auto">
          <div className="bg-zinc-900 border border-zinc-800 p-6 sm:p-8 rounded-2xl w-full max-w-md max-h-[90vh] overflow-y-auto my-auto shadow-2xl">
            <h3 className="text-xl font-bold text-zinc-50 mb-6">Transfer Room</h3>
            <p className="text-zinc-400 text-sm mb-4">
              Transferring <strong>{showTransferModal.guestName}</strong> from Room <strong>{showTransferModal.roomNumber}</strong>
            </p>
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Select New Room</label>
                <select 
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                  onChange={(e) => {
                    if (e.target.value) {
                      transferRoom(showTransferModal, e.target.value);
                    }
                  }}
                >
                  <option value="">Select clean / ready room</option>
                  {rooms.filter(r => {
                    if (r.id === showTransferModal.roomId) return false;
                    const policy = canCheckIn(hotelWithCatalog || hotel, profile, showTransferModal, r, null, reservations, customRoles);
                    return policy.allowed && r.status !== 'occupied';
                  }).map(room => (
                    <option key={room.id} value={room.id}>
                      Room {room.roomNumber} ({room.type})
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="flex gap-4 mt-8">
              <button 
                onClick={() => setShowTransferModal(null)}
                className="flex-1 px-4 py-2 rounded-lg border border-zinc-800 text-zinc-400 hover:text-zinc-50 transition-all"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {showChargeModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 z-50 overflow-y-auto">
          <div className="bg-zinc-900 border border-zinc-800 p-6 sm:p-8 rounded-2xl w-full max-w-md max-h-[90vh] overflow-y-auto my-auto shadow-2xl">
            <h3 className="text-xl font-bold text-zinc-50 mb-6">Post Charge to Room</h3>
            <p className="text-zinc-400 text-sm mb-4">
              Posting charge for <strong>{showChargeModal.guestName}</strong> (Room {showChargeModal.roomNumber})
            </p>
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Category</label>
                <select 
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                  value={chargeDetails.category}
                  onChange={(e) => setChargeDetails({ ...chargeDetails, category: e.target.value as any })}
                >
                  <option value="restaurant">Restaurant / Bar</option>
                  <option value="service">Laundry / Service</option>
                  <option value="other">Other</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Amount ({currency})</label>
                <input 
                  type="number" 
                  min="0"
                  step="0.01"
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                  value={currency === 'USD' ? (chargeDetails.amount / exchangeRate) || '' : chargeDetails.amount || ''}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    setChargeDetails({ ...chargeDetails, amount: currency === 'USD' ? val * exchangeRate : val });
                  }}
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Description</label>
                <input 
                  type="text" 
                  placeholder="e.g. Dinner, Laundry, etc."
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                  value={chargeDetails.description}
                  onChange={(e) => setChargeDetails({ ...chargeDetails, description: e.target.value })}
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Discount</label>
                  <input 
                    type="number" 
                    min="0"
                    step="0.01"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={chargeDetails.discount || ''}
                    onChange={(e) => setChargeDetails({ ...chargeDetails, discount: Number(e.target.value) })}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Type</label>
                  <select 
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={chargeDetails.discountType}
                    onChange={(e) => setChargeDetails({ ...chargeDetails, discountType: e.target.value as any })}
                  >
                    <option value="fixed">Fixed ({currency})</option>
                    <option value="percentage">% Percentage</option>
                  </select>
                </div>
              </div>
            </div>
            <div className="flex gap-4 mt-8">
              <button 
                onClick={() => setShowChargeModal(null)}
                className="flex-1 px-4 py-2 rounded-lg border border-zinc-800 text-zinc-400 hover:text-zinc-50 transition-all"
              >
                Cancel
              </button>
              <button 
                onClick={postCharge}
                disabled={!chargeDetails.amount || !chargeDetails.description}
                className="flex-1 bg-emerald-500 text-black font-bold py-2 rounded-lg hover:bg-emerald-400 transition-all active:scale-95 disabled:opacity-50"
              >
                Post Charge
              </button>
            </div>
          </div>
        </div>
      )}

      {showReceipt && hotel && (
        <div className="fixed inset-0 bg-black/90 backdrop-blur-sm z-[60] flex items-start justify-center p-4 overflow-y-auto print:p-0 print:bg-transparent print:backdrop-blur-none print:static">
          <div className={cn(
            "relative w-full my-8 print:my-0 print:w-full print:static",
            showReceipt.type === 'restaurant' ? "max-w-[80mm]" : "max-w-[210mm]"
          )}>
            <div className="absolute -top-12 right-0 flex gap-4 print:hidden">
              <button 
                onClick={() => {
                  const isDocket = showReceipt.type === 'restaurant';
                  printDocument(document.getElementById('active-hotel-receipt') || document.querySelector('.receipt-container, .docket-container'), {
                    title: `${hotel.name || 'Hotel'} - ${isDocket ? 'Docket' : 'Official Receipt'} - ${showReceipt.res.guestName}`,
                    pageSize: isDocket ? '80mm auto' : 'A4 portrait',
                    pageMargin: isDocket ? '0' : '8mm'
                  });
                }}
                className="text-zinc-50 hover:text-emerald-400 font-bold flex items-center gap-2"
              >
                <Receipt size={20} />
                Print
              </button>
              <button 
                onClick={() => setShowReceipt(null)}
                className="text-zinc-50 hover:text-zinc-400 font-bold flex items-center gap-2"
              >
                <XCircle size={20} />
                Close
              </button>
            </div>
            <div className="bg-white rounded-2xl overflow-hidden print:rounded-none print:shadow-none print:border-0 print:overflow-visible print:w-full">
              <ReceiptGenerator 
                hotel={hotelWithCatalog || hotel} 
                reservation={reservations.find(r => r.id === showReceipt.res.id) || showReceipt.res} 
                type={showReceipt.type} 
                ledgerEntries={[]} // Ledger entries are now fetched from collection, this path is legacy
              />
            </div>
          </div>
        </div>
      )}

      {showFolioModal && (
        <SafeModalBoundary onClose={() => setShowFolioModal(null)}>
          <GuestFolio 
            reservation={showFolioModal} 
            onClose={() => setShowFolioModal(null)}
            onPostCharge={() => {
              setShowFolioModal(null);
              setShowChargeModal(showFolioModal);
            }}
          />
        </SafeModalBoundary>
      )}

      {showPostponeModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 z-50 overflow-y-auto">
          <motion.div 
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-zinc-900 border border-zinc-800 p-6 sm:p-8 rounded-2xl w-full max-w-md max-h-[90vh] overflow-y-auto my-auto shadow-2xl"
          >
            <h3 className="text-xl font-bold text-zinc-50 mb-2">Postpone Stay</h3>
            <p className="text-zinc-400 text-sm mb-6">Extend the stay for {showPostponeModal.guestName} in Room {showPostponeModal.roomNumber}.</p>
            
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Current Check-out</label>
                <div className="bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-400">
                  {showPostponeModal.checkOut}
                </div>
              </div>
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">New Check-out Date</label>
                <div className="relative">
                  <input 
                    type="date"
                    min={addDays(new Date(showPostponeModal.checkOut), 1).toISOString().split('T')[0]}
                    value={newCheckOutDate}
                    onChange={(e) => setNewCheckOutDate(e.target.value)}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none appearance-none"
                   
                  />
                  <Calendar className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500 pointer-events-none" size={18} />
                </div>
              </div>
              
              {newCheckOutDate && (() => {
                const conflictCheck = checkStayExtensionConflict(
                  showPostponeModal.roomId,
                  showPostponeModal.checkOut,
                  newCheckOutDate,
                  reservations,
                  roomBlockings,
                  showPostponeModal.id
                );

                if (conflictCheck.hasConflict) {
                  return (
                    <div className="p-4 bg-red-500/10 border border-red-500/30 rounded-xl space-y-1">
                      <div className="flex items-center gap-2 text-xs font-bold text-red-400 uppercase tracking-wide">
                        <AlertTriangle size={14} />
                        <span>Extension Blocked</span>
                      </div>
                      <p className="text-xs text-red-700 dark:text-red-200">
                        {conflictCheck.reason || 'This extension overlaps with an existing reservation.'}
                      </p>
                    </div>
                  );
                }

                const extraNightsPreview = Math.max(0, Math.ceil((new Date(newCheckOutDate).getTime() - new Date(showPostponeModal.checkOut).getTime()) / (1000 * 60 * 60 * 24)));
                const targetRoom = rooms.find(r => r.id === showPostponeModal.roomId);
                const targetRoomType = roomTypes.find(t => t.id === targetRoom?.roomTypeId || t.name === targetRoom?.type);
                const previewRateInfo = resolveApplicableRoomRate({
                  room: targetRoom,
                  roomType: targetRoomType,
                  rateConfigs,
                  corporateRates: showPostponeModal.corporateId ? postponeCorporateRates : activeCorporateRates,
                  corporateId: showPostponeModal.corporateId,
                  targetDate: showPostponeModal.checkOut,
                  rateOption: 'auto'
                });
                const previewExtRate = previewRateInfo.rate > 0
                  ? previewRateInfo.rate
                  : getNightlyRateForStayIndex(showPostponeModal, 1, hotel).rate;

                return (
                  <div className="p-4 bg-blue-500/5 border border-blue-500/20 rounded-xl space-y-1">
                    <div className="flex justify-between text-xs font-bold text-blue-500 uppercase">
                      <span>Extra Nights</span>
                      <span>{extraNightsPreview}</span>
                    </div>
                    <div className="flex justify-between text-xs text-zinc-400">
                      <span>Applicable Extension Rate</span>
                      <span>{formatCurrency(previewExtRate, currency, exchangeRate)} / night</span>
                    </div>
                    <div className="flex justify-between text-sm font-bold text-zinc-50">
                      <span>Estimated Extra Charge</span>
                      <span>{formatCurrency(extraNightsPreview * previewExtRate, currency, exchangeRate)}</span>
                    </div>
                  </div>
                );
              })()}
            </div>

            <div className="flex gap-3 mt-8">
              <button
                onClick={() => setShowPostponeModal(null)}
                className="flex-1 py-3 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-all"
              >
                Cancel
              </button>
              <button
                onClick={handlePostponeStay}
                disabled={loading || !newCheckOutDate}
                className="flex-1 py-3 bg-emerald-500 text-black rounded-xl font-bold hover:bg-emerald-400 transition-all active:scale-95 disabled:opacity-50"
              >
                {loading ? 'Processing...' : 'Confirm Extension'}
              </button>
            </div>
          </motion.div>
        </div>
      )}

      {showDiscountModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <motion.div 
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-zinc-900 border border-zinc-800 p-6 sm:p-8 rounded-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto shadow-2xl"
          >
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xl font-bold text-zinc-50 flex items-center gap-2">
                <Tag size={20} className="text-emerald-500" />
                Apply Discount
              </h3>
              <button 
                type="button"
                onClick={() => { setShowDiscountModal(null); handleClearModalPromo(); }}
                className="text-zinc-500 hover:text-zinc-300 p-1 rounded-lg transition-colors"
              >
                <X size={18} />
              </button>
            </div>
            <p className="text-zinc-400 text-sm mb-5">
              Apply a promotional code or custom concession to <span className="text-zinc-200 font-semibold">{showDiscountModal.guestName}</span> (Room {showDiscountModal.roomNumber || 'Assigned'}). Posted as a folio credit.
            </p>

            {/* Quick Pick: Active Hotel Promotions */}
            {availablePromotions.length > 0 && !modalAppliedPromo && (
              <div className="mb-4 p-3 bg-zinc-950/80 border border-zinc-800/90 rounded-xl">
                <label className="block text-[11px] font-bold text-zinc-400 uppercase tracking-wider mb-2 flex items-center gap-1.5">
                  <Sparkles size={13} className="text-amber-400" />
                  Available Promotions ({availablePromotions.length})
                </label>
                <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-1">
                  {availablePromotions.map((promo) => (
                    <button
                      key={promo.id}
                      type="button"
                      onClick={() => {
                        setModalPromoCode(promo.code);
                        handleValidateModalPromo(promo.code);
                      }}
                      className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-zinc-800 hover:bg-emerald-500/20 hover:border-emerald-500/50 border border-zinc-700 text-zinc-200 hover:text-emerald-300 transition-all text-left flex items-center gap-1.5 active:scale-95"
                    >
                      <Tag size={11} className="text-emerald-400" />
                      <span className="font-mono font-bold text-emerald-400">{promo.code}</span>
                      <span className="text-zinc-400 text-[10px]">
                        ({promo.discountType === 'percentage' ? `${promo.value}%` : formatCurrency(promo.value, currency, exchangeRate)})
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Promo Code Input & Validation */}
            <div className="mb-4">
              <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                Promotional Code (Optional)
              </label>
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <input
                    type="text"
                    value={modalPromoCode}
                    onChange={(e) => {
                      setModalPromoCode(e.target.value.toUpperCase().replace(/\s+/g, ''));
                      if (modalPromoFeedback.status !== 'idle') {
                        setModalPromoFeedback({ status: 'idle' });
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleValidateModalPromo();
                      }
                    }}
                    placeholder="e.g. GUEST"
                    disabled={isValidatingModalPromo || !!modalAppliedPromo}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 font-mono text-zinc-50 focus:border-emerald-500 outline-none uppercase placeholder:font-sans placeholder:normal-case disabled:opacity-60"
                  />
                  {modalAppliedPromo && (
                    <CheckCircle2 size={16} className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500" />
                  )}
                </div>
                {modalAppliedPromo ? (
                  <button
                    type="button"
                    onClick={handleClearModalPromo}
                    className="px-3 py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-xl text-xs font-bold transition-all"
                  >
                    Remove
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleValidateModalPromo()}
                    disabled={isValidatingModalPromo || !modalPromoCode.trim()}
                    className="px-4 py-2 bg-emerald-500 hover:bg-emerald-400 text-black rounded-xl text-xs font-bold transition-all disabled:opacity-50 flex items-center gap-1.5"
                  >
                    {isValidatingModalPromo ? <Loader2 size={14} className="animate-spin" /> : 'Apply'}
                  </button>
                )}
              </div>

              {/* Promo Applied Summary Card */}
              {modalAppliedPromo && (
                <div className="mt-2.5 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs">
                  <div className="flex items-center justify-between font-bold text-emerald-400 mb-1">
                    <span className="flex items-center gap-1.5">
                      <Sparkles size={14} />
                      Code "{modalAppliedPromo.code}" Applied: {modalAppliedPromo.name}
                    </span>
                    <span className="text-[10px] uppercase px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold">
                      Active
                    </span>
                  </div>
                  <p className="text-zinc-300 text-[11px]">
                    Discount Price Limit: <span className="font-bold text-emerald-300">{formatCurrency(modalPromoLimit || 0, currency, exchangeRate)}</span> {modalAppliedPromo.discountType === 'percentage' ? `(${modalAppliedPromo.value}%)` : '(Fixed Amount)'}
                  </p>
                  {modalAppliedPromo.appliesTo === 'room_only' && (
                    <p className="text-[10px] text-zinc-400 mt-0.5">Applies to room charges only.</p>
                  )}
                </div>
              )}

              {/* Validation Failure Card */}
              {modalPromoFeedback.status === 'invalid' && (
                <div className="mt-2 p-2.5 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-400 flex items-start gap-2">
                  <AlertCircle size={15} className="shrink-0 mt-0.5" />
                  <span>{modalPromoFeedback.message}</span>
                </div>
              )}
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase mb-2">Discount Type</label>
                <div className="flex gap-2 p-1 bg-zinc-950 border border-zinc-800 rounded-xl">
                  <button
                    type="button"
                    disabled={!!modalAppliedPromo}
                    onClick={() => setDiscountData({ ...discountData, type: 'fixed' })}
                    className={cn(
                      "flex-1 py-1.5 rounded-lg text-xs font-bold transition-all",
                      discountData.type === 'fixed' ? "bg-zinc-800 text-zinc-50" : "text-zinc-500 hover:text-zinc-400",
                      modalAppliedPromo && "opacity-75 cursor-not-allowed"
                    )}
                  >
                    Fixed Amount
                  </button>
                  <button
                    type="button"
                    disabled={!!modalAppliedPromo}
                    onClick={() => setDiscountData({ ...discountData, type: 'percentage' })}
                    className={cn(
                      "flex-1 py-1.5 rounded-lg text-xs font-bold transition-all",
                      discountData.type === 'percentage' ? "bg-zinc-800 text-zinc-50" : "text-zinc-500 hover:text-zinc-400",
                      modalAppliedPromo && "opacity-75 cursor-not-allowed"
                    )}
                  >
                    Percentage (%)
                  </button>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-bold text-zinc-500 uppercase">
                    {discountData.type === 'fixed' ? `Discount Amount (${currency})` : 'Discount Percentage (%)'}
                  </label>
                  {modalAppliedPromo && modalPromoLimit !== null && (
                    <span className="text-[10px] text-emerald-400 font-bold">
                      Price Limit: {formatCurrency(modalPromoLimit, currency, exchangeRate)}
                    </span>
                  )}
                </div>
                <input 
                  type="number"
                  min="0"
                  step="0.01"
                  value={discountData.type === 'fixed' && currency === 'USD' ? (discountData.amount / exchangeRate) || '' : discountData.amount || ''}
                  onChange={(e) => {
                    const rawVal = parseFloat(e.target.value) || 0;
                    let val = discountData.type === 'fixed' && currency === 'USD' ? rawVal * exchangeRate : rawVal;
                    
                    // Enforce price limit if promo is applied
                    if (modalAppliedPromo && modalPromoLimit !== null && discountData.type === 'fixed') {
                      if (val > modalPromoLimit) {
                        toast.error(`Discount cannot exceed the promotional limit of ${formatCurrency(modalPromoLimit, currency, exchangeRate)}`);
                        val = modalPromoLimit;
                      }
                    }
                    
                    setDiscountData({ 
                      ...discountData, 
                      amount: val 
                    });
                  }}
                  readOnly={!!modalAppliedPromo && discountData.type === 'fixed'}
                  className={cn(
                    "w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none",
                    modalAppliedPromo && discountData.type === 'fixed' && "bg-zinc-900/80 border-emerald-500/40 text-emerald-300 font-bold"
                  )}
                  placeholder="0.00"
                />
                {modalAppliedPromo && (
                  <p className="text-[10px] text-zinc-400 mt-1">
                    🔒 Price locked to promotion limit of {formatCurrency(modalPromoLimit || 0, currency, exchangeRate)}.
                  </p>
                )}
                {discountData.type === 'percentage' && discountData.amount > 0 && (
                  <p className="text-[10px] text-emerald-500 mt-1 font-bold">
                    Calculated Discount: {formatCurrency((showDiscountModal.totalAmount * discountData.amount) / 100, currency, exchangeRate)}
                  </p>
                )}
              </div>
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Reason / Notes</label>
                <textarea 
                  value={discountData.reason}
                  onChange={(e) => setDiscountData({ ...discountData, reason: e.target.value })}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none h-20 resize-none text-sm"
                  placeholder="e.g. Promo Code [GUEST], Compensation for noise..."
                />
              </div>
            </div>

            <div className="flex gap-3 mt-6">
              <button
                type="button"
                onClick={() => { setShowDiscountModal(null); handleClearModalPromo(); }}
                className="flex-1 py-3 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-all"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleApplyDiscount}
                disabled={loading || !discountData.amount || !discountData.reason}
                className="flex-1 py-3 bg-emerald-500 text-black rounded-xl font-bold hover:bg-emerald-400 transition-all active:scale-95 disabled:opacity-50"
              >
                {loading ? 'Applying...' : 'Apply Discount'}
              </button>
            </div>
          </motion.div>
        </div>
      )}

      <ConfirmModal
        isOpen={!!showConfirmAction}
        title={showConfirmAction?.action === 'delete' ? 'Delete Reservation' : showConfirmAction?.action === 'no_show' ? 'Mark No-Show' : 'Cancel Reservation'}
        message={showConfirmAction?.action === 'delete'
          ? `Are you sure you want to permanently delete the reservation for ${showConfirmAction?.res.guestName}? This action cannot be undone.${(hotelWithCatalog?.settings || hotel?.settings)?.security?.requireApprovalForSensitiveActions ? ' [Admin High-Risk Security Consent Active]' : ''}`
          : showConfirmAction?.action === 'no_show' 
            ? `Are you sure you want to mark ${showConfirmAction?.res.guestName} as No-Show?`
            : `Are you sure you want to cancel the reservation for ${showConfirmAction?.res.guestName}?`
        }
        onConfirm={handleConfirmAction}
        onCancel={() => setShowConfirmAction(null)}
        type={showConfirmAction?.action === 'delete' ? 'danger' : showConfirmAction?.action === 'no_show' ? 'warning' : 'danger'}
        confirmText={showConfirmAction?.action === 'delete' ? 'Delete' : showConfirmAction?.action === 'no_show' ? 'Confirm No-Show' : 'Cancel Reservation'}
        isLoading={loading}
      />

      {showDigitalKeyModal && (
        <DigitalKeyModal
          reservation={showDigitalKeyModal}
          hotel={hotel}
          onClose={() => setShowDigitalKeyModal(null)}
        />
      )}

      {checkoutPreviewRes && (() => {
        const preview = getCheckoutPreviewData(checkoutPreviewRes);
        const bal = preview.taxDisplay.balance;
        
        return (
          <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 z-[60]">
            <div className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-lg flex flex-col shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-200">
              <header className="p-6 border-b border-zinc-800 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="p-2 bg-blue-500/10 rounded-lg text-blue-500">
                    <Receipt size={20} />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Preview Checkout Fees</h3>
                    <p className="text-xs text-zinc-400">Review final folio charges prior to settlement</p>
                  </div>
                </div>
                <button 
                  onClick={() => setCheckoutPreviewRes(null)}
                  className="p-1.5 hover:bg-zinc-800 rounded-lg text-zinc-500 hover:text-zinc-300 transition-colors"
                >
                  <X size={18} />
                </button>
              </header>
              
              <main className="p-6 space-y-6 overflow-y-auto max-h-[70vh]">
                {/* Guest Info */}
                <div className="bg-zinc-950 p-4 border border-zinc-800 rounded-xl flex justify-between items-center">
                  <div>
                    <p className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">Guest & Room</p>
                    <p className="text-sm font-bold text-zinc-50 mt-1">{checkoutPreviewRes.guestName}</p>
                    <p className="text-xs text-zinc-400 mt-0.5">Room {checkoutPreviewRes.roomNumber} ({checkoutPreviewRes.roomId})</p>
                  </div>
                  <div className="text-right flex flex-col items-end">
                    <p className="text-xs font-semibold text-zinc-500 uppercase tracking-wider mb-1">Stay Duration</p>
                    <StayDurationDisplay 
                      checkIn={checkoutPreviewRes.checkIn} 
                      checkOut={checkoutPreviewRes.checkOut} 
                      overstayNights={checkoutPreviewRes.overstayNights}
                      status={checkoutPreviewRes.status}
                      hotel={hotel}
                      res={checkoutPreviewRes}
                      mode="full"
                    />
                  </div>
                </div>

                {/* Rates breakdown */}
                <div className="space-y-3">
                  <h4 className="text-xs font-black uppercase tracking-widest text-zinc-500">Stay Cost Breakdown</h4>
                  
                  {/* Standard Rates */}
                  {(() => {
                    const previewBookedTotal = calculateBookedRoomTotal(checkoutPreviewRes, preview.originalNights, hotelWithCatalog, ledgerEntries);
                    const previewBaseNightly = preview.originalNights > 0 ? previewBookedTotal / preview.originalNights : preview.nightlyRate;
                    return (
                      <div className="flex items-center justify-between p-3 bg-zinc-950 border border-zinc-800 rounded-lg">
                        <div className="space-y-0.5">
                          <p className="text-xs font-bold text-zinc-50">Standard Room Rate</p>
                          <p className="text-[10px] text-zinc-500">
                            {preview.originalNights} night{preview.originalNights > 1 ? 's' : ''} at {formatCurrency(previewBaseNightly, currency, exchangeRate)}/night
                            {checkoutPreviewRes.rateSnapshot?.extensions?.length ? ' (incl. extension snapshot)' : ''}
                          </p>
                        </div>
                        <p className="text-sm font-bold text-zinc-50">{formatCurrency(previewBookedTotal, currency, exchangeRate)}</p>
                      </div>
                    );
                  })()}

                  {/* F&B Room Charges */}
                  {(() => {
                    const fbDebits = ledgerEntries.filter(e => 
                      e.reservationId === checkoutPreviewRes.id && 
                      e.type === 'debit' && 
                      (e.category === 'F & B' || e.category === 'restaurant')
                    );
                    const fbTotal = fbDebits.reduce((acc, e) => acc + (e.amount || 0), 0);
                    if (fbDebits.length === 0) return null;

                    return (
                      <div className="flex items-center justify-between p-3 bg-zinc-950 border border-zinc-800 rounded-lg">
                        <div className="space-y-0.5">
                          <p className="text-xs font-bold text-zinc-50 flex items-center gap-1.5">
                            <UtensilsCrossed size={13} className="text-amber-400" />
                            F&B Room Charges ({fbDebits.length} order{fbDebits.length > 1 ? 's' : ''})
                          </p>
                          <p className="text-[10px] text-zinc-500">Transferred from restaurant/bar to room account</p>
                        </div>
                        <p className="text-sm font-bold text-amber-400">{formatCurrency(fbTotal, currency, exchangeRate)}</p>
                      </div>
                    );
                  })()}

                  {/* Late checkout details */}
                  <div className="p-3 bg-zinc-950 border border-zinc-800 rounded-lg space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="space-y-0.5">
                        <p className="text-xs font-bold text-zinc-50 flex items-center gap-1.5">
                          Late Checkout Charges
                          {preview.isLateCheckout && (
                            <span className="px-1.5 py-0.5 bg-red-500/10 text-red-400 text-[8px] font-black uppercase tracking-widest rounded border border-red-500/20 animate-pulse">
                              LATE
                            </span>
                          )}
                        </p>
                        <p className="text-[10px] text-zinc-500">
                          {preview.hoursPast > 0 
                            ? `${preview.minutesPast.toFixed(0)} mins (${preview.hoursPast.toFixed(1)} hrs) past check-out time`
                            : 'On-time checkout'
                          }
                        </p>
                      </div>
                      <p className={cn("text-sm font-bold", preview.isLateCheckout ? "text-red-400" : "text-zinc-500")}>
                        {formatCurrency(preview.overstayCharge, currency, exchangeRate)}
                      </p>
                    </div>

                    <div className="border-t border-zinc-800/80 pt-2.5 flex items-center justify-between text-[10px] text-zinc-500">
                      <span>Grace Period: {preview.gracePeriodMinutes} mins</span>
                      <span className="capitalize">Policy: {preview.policy}</span>
                    </div>

                    {!preview.isLateCheckout && preview.hoursPast > 0 && (
                      <p className="text-[10px] text-emerald-400 font-semibold bg-emerald-500/5 border border-emerald-500/10 p-2 rounded">
                        Guest checked out within the configured {preview.gracePeriodMinutes}-minute grace period. No late fees are applied!
                      </p>
                    )}
                  </div>
                </div>

                {/* Final settlement */}
                <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-4 space-y-3">
                  <div className="flex items-center justify-between text-xs text-zinc-400">
                    <span>Subtotal charges:</span>
                    <span>{formatCurrency(preview.taxDisplay.subtotal, currency, exchangeRate)}</span>
                  </div>
                  {preview.taxDisplay.taxBreakdown.filter(t => t.showOnFolio !== false).map((tax, idx) => (
                    <div key={`${tax.id || tax.name}-${idx}`} className="flex items-center justify-between text-xs text-zinc-400">
                      <span>{tax.name} ({tax.percentage}%) {tax.isInclusive ? '[Incl.]' : '[Excl.]'}:</span>
                      <span>{tax.isInclusive ? '' : '+'}{formatCurrency(tax.amount, currency, exchangeRate)}</span>
                    </div>
                  ))}
                  {preview.taxDisplay.totalRateAdjustments !== 0 && (
                    <div className="flex items-center justify-between text-xs text-sky-400">
                      <span>Rate Adjustments:</span>
                      <span>{preview.taxDisplay.totalRateAdjustments > 0 ? '+' : ''}{formatCurrency(preview.taxDisplay.totalRateAdjustments, currency, exchangeRate)}</span>
                    </div>
                  )}
                  <div className="flex items-center justify-between text-xs font-semibold text-zinc-200 pt-1 border-t border-zinc-800/60">
                    <span>Total Stay Charges:</span>
                    <span>{formatCurrency(preview.taxDisplay.netStayCharges, currency, exchangeRate)}</span>
                  </div>
                  <div className="flex items-center justify-between text-xs text-zinc-400">
                    <span>Total payments / credits received:</span>
                    <span className="text-emerald-400">{formatCurrency(preview.taxDisplay.netPaid, currency, exchangeRate)}</span>
                  </div>
                  <div className="border-t border-zinc-800 pt-2.5 flex items-center justify-between">
                    <span className="text-sm font-extrabold text-zinc-100">Outstanding Balance:</span>
                    <span className={cn("text-lg font-black", bal > 0.01 ? "text-red-400" : "text-emerald-400")}>
                      {formatCurrency(bal, currency, exchangeRate)}
                    </span>
                  </div>
                </div>

                {bal > 0.01 && !checkoutPreviewRes.corporateId && (
                  <div className="bg-amber-500/5 border border-amber-500/20 rounded-xl p-3 flex gap-3 text-amber-500">
                    <AlertTriangle className="shrink-0 mt-0.5" size={16} />
                    <div className="space-y-1">
                      <p className="text-xs font-bold">Unpaid Folio Balance</p>
                      <p className="text-[10px] text-zinc-400 leading-normal">
                        This guest has an outstanding balance of {formatCurrency(bal, currency, exchangeRate)}. Full payment or authorization is required depending on hotel policy before checkout is finalized.
                      </p>
                    </div>
                  </div>
                )}
              </main>

              <footer className="p-6 bg-zinc-950 border-t border-zinc-800 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setCheckoutPreviewRes(null)}
                  className="px-4 py-2 bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-400 hover:text-zinc-200 rounded-xl text-xs font-bold transition-all animate-in fade-in"
                >
                  Cancel
                </button>
                {(() => {
                  const previewLedger = ledgerEntries.filter(e => e.reservationId === checkoutPreviewRes.id);
                  const policy = canCheckout(
                    hotelWithCatalog,
                    profile,
                    checkoutPreviewRes,
                    previewLedger,
                    customRoles
                  );
                  const pendingReconcileOnly = !policy.allowed && isCheckoutBlockedOnlyByPendingReconciliation(
                    policy,
                    hotelWithCatalog,
                    profile,
                    checkoutPreviewRes,
                    previewLedger,
                    customRoles
                  );
                  const isBlocked = !policy.allowed && !pendingReconcileOnly;
                  
                  return (
                    <div className="flex flex-col items-end gap-1.5">
                      {isBlocked && (
                        <p className="text-[10px] text-red-400 font-bold text-right max-w-[250px] animate-pulse">
                          {policy.message || 'Check-out restricted by hotel policy.'}
                        </p>
                      )}
                      {!isBlocked && pendingReconcileOnly && (
                        <p className="text-[10px] text-amber-400 font-semibold text-right max-w-[280px]">
                          Pending folio sync: stored balance will be reconciled and verified by the Audit Gate on checkout.
                        </p>
                      )}
                      <button
                        type="button"
                        disabled={isBlocked}
                        onClick={async () => {
                          const resToCheckout = checkoutPreviewRes;
                          setCheckoutPreviewRes(null);
                          setSelectedReservations(prev => prev.filter(id => id !== resToCheckout.id));
                          await updateReservationStatus(resToCheckout, 'checked_out');
                        }}
                        className="px-5 py-2 bg-blue-500 hover:bg-blue-600 disabled:bg-zinc-800 disabled:text-zinc-600 disabled:cursor-not-allowed disabled:scale-100 text-zinc-50 rounded-xl text-xs font-black flex items-center gap-2 transition-all hover:scale-[1.02] active:scale-95"
                        title={isBlocked ? (policy.message || 'Check-out restricted') : 'Finalize check-out'}
                      >
                        <LogOut size={14} />
                        Confirm & Check Out
                      </button>
                    </div>
                  );
                })()}
              </footer>
            </div>
          </div>
        );
      })()}
      {returningGuestDebtModalData && (
        <ReturningGuestDebtModal
          isOpen={true}
          onClose={() => setReturningGuestDebtModalData(null)}
          debts={returningGuestDebtModalData.debts}
          totalDebt={returningGuestDebtModalData.totalDebt}
          newReservation={returningGuestDebtModalData.reservation}
          hotel={hotel}
          profile={profile}
          currency={currency}
          exchangeRate={exchangeRate}
          onProceedCheckIn={() => {
            const targetRes = returningGuestDebtModalData.reservation;
            setReturningGuestDebtModalData(null);
            updateReservationStatus(targetRes, 'checked_in', true);
          }}
        />
      )}
      {selectedResForGraceModal && hotel && (
        <ExtendGracePeriodModal
          isOpen={!!selectedResForGraceModal}
          onClose={() => setSelectedResForGraceModal(null)}
          reservation={selectedResForGraceModal}
          hotel={hotel}
          currentUser={profile}
          onSuccess={() => {
            toast.success('Grace period extended successfully.');
          }}
        />
      )}

      {/* Comprehensive Reservation Audit & Staff Activity Modal */}
      {showAuditModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-3xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-200">
            {/* Header */}
            <div className="p-6 border-b border-zinc-800 flex items-center justify-between bg-zinc-950/60">
              <div className="flex items-center gap-3">
                <div className="p-2.5 bg-amber-500/10 text-amber-400 rounded-xl border border-amber-500/20">
                  <History size={20} />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-zinc-50 flex items-center gap-2">
                    Operational Audit & Activity Trail
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-mono uppercase bg-zinc-800 text-zinc-300 border border-zinc-700">
                      Room {showAuditModal.roomNumber}
                    </span>
                  </h3>
                  <p className="text-xs text-zinc-400">
                    Guest: <span className="text-zinc-200 font-semibold">{showAuditModal.guestName}</span> • Res #{showAuditModal.id.slice(-6).toUpperCase()}
                  </p>
                </div>
              </div>
              <button 
                onClick={() => setShowAuditModal(null)}
                className="p-2 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 rounded-lg transition-colors"
              >
                <X size={18} />
              </button>
            </div>

            {/* Content Body */}
            <div className="p-6 overflow-y-auto space-y-6">
              {/* Lifecycle Milestones */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {/* 1. Reservation Booking */}
                <div className="bg-zinc-950 p-4 rounded-xl border border-zinc-800/80 flex flex-col justify-between">
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-[10px] uppercase font-bold text-zinc-500 tracking-wider">1. Reservation</span>
                      <Calendar size={14} className="text-amber-500" />
                    </div>
                    <div className="text-sm font-bold text-zinc-200">
                      {getStaffDisplay(showAuditModal.bookedBy, (showAuditModal as any).bookedByName)}
                    </div>
                    <div className="text-[11px] text-zinc-400 mt-0.5">
                      Created: {showAuditModal.createdAt ? safeFormatDate(showAuditModal.createdAt, 'MMM dd, yyyy HH:mm') : 'Direct Booking'}
                    </div>
                  </div>
                  <div className="mt-3 pt-2 border-t border-zinc-900 text-[10px] text-zinc-500">
                    Source: {showAuditModal.bookingSource || showAuditModal.source || 'Front Desk / Walk-In'}
                  </div>
                </div>

                {/* 2. Check-In Milestone */}
                <div className="bg-zinc-950 p-4 rounded-xl border border-zinc-800/80 flex flex-col justify-between">
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-[10px] uppercase font-bold text-zinc-500 tracking-wider">2. Check-In</span>
                      <UserCheck size={14} className="text-emerald-500" />
                    </div>
                    <div className="text-sm font-bold text-zinc-200">
                      {showAuditModal.checkedInBy 
                        ? getStaffDisplay(showAuditModal.checkedInBy, (showAuditModal as any).checkedInByName)
                        : (showAuditModal.status === 'checked_in' || showAuditModal.status === 'checked_out' ? 'Front Desk Staff' : 'Pending Check-In')}
                    </div>
                    <div className="text-[11px] text-zinc-400 mt-0.5">
                      {showAuditModal.checkInDateTime || showAuditModal.actualCheckIn 
                        ? safeFormatDate(showAuditModal.checkInDateTime || showAuditModal.actualCheckIn, 'MMM dd, yyyy HH:mm')
                        : `Scheduled: ${showAuditModal.checkIn} ${showAuditModal.checkInTime || ''}`}
                    </div>
                  </div>
                  <div className="mt-3 pt-2 border-t border-zinc-900 text-[10px] text-zinc-500">
                    Status: <span className="capitalize text-emerald-400">{showAuditModal.status.replace('_', ' ')}</span>
                  </div>
                </div>

                {/* 3. Check-Out Milestone */}
                <div className="bg-zinc-950 p-4 rounded-xl border border-zinc-800/80 flex flex-col justify-between">
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-[10px] uppercase font-bold text-zinc-500 tracking-wider">3. Check-Out</span>
                      <LogOut size={14} className="text-blue-500" />
                    </div>
                    <div className="text-sm font-bold text-zinc-200">
                      {showAuditModal.checkedOutBy 
                        ? getStaffDisplay(showAuditModal.checkedOutBy, (showAuditModal as any).checkedOutByName)
                        : (showAuditModal.status === 'checked_out' ? 'Front Desk Staff' : 'Still In-House / Due')}
                    </div>
                    <div className="text-[11px] text-zinc-400 mt-0.5">
                      {showAuditModal.checkOutDateTime || showAuditModal.actualCheckOut 
                        ? safeFormatDate(showAuditModal.checkOutDateTime || showAuditModal.actualCheckOut, 'MMM dd, yyyy HH:mm')
                        : `Scheduled: ${showAuditModal.checkOut} ${showAuditModal.checkOutTime || ''}`}
                    </div>
                  </div>
                  <div className="mt-3 pt-2 border-t border-zinc-900 text-[10px] text-zinc-500">
                    {showAuditModal.status === 'checked_out' ? 'Completed Checkout' : 'Expected Departure'}
                  </div>
                </div>
              </div>

              {/* Financial & Balances Summary */}
              {(() => {
                const resLedger = ledgerEntries.filter(e => e.reservationId === showAuditModal.id);
                const taxDisplay = computeReservationTaxAwareDisplay(showAuditModal, hotelWithCatalog, resLedger, {
                  taxVisibilityField: 'showOnFolio',
                });
                const bal = taxDisplay.balance;
                return (
                  <div className="bg-zinc-950 p-4 rounded-xl border border-zinc-800">
                    <div className="text-xs uppercase font-bold text-zinc-500 tracking-wider mb-3">
                      Authoritative Financial Audit Summary
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                      <div>
                        <span className="text-[10px] text-zinc-500 block">Total Charges</span>
                        <span className="text-base font-bold text-zinc-100">{formatCurrency(taxDisplay.netStayCharges, currency, exchangeRate)}</span>
                      </div>
                      <div>
                        <span className="text-[10px] text-zinc-500 block">Total Paid</span>
                        <span className="text-base font-bold text-emerald-400">{formatCurrency(taxDisplay.totalPayments, currency, exchangeRate)}</span>
                      </div>
                      <div>
                        <span className="text-[10px] text-zinc-500 block">Outstanding Owed</span>
                        <span className={cn("text-base font-bold", bal > 0.01 ? "text-red-400" : "text-emerald-400")}>
                          {formatCurrency(Math.max(0, bal), currency, exchangeRate)}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] text-zinc-500 block">Account State</span>
                        <span className={cn(
                          "inline-block px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider mt-1 border",
                          bal > 0.01 ? "bg-red-500/10 text-red-400 border-red-500/20" : "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                        )}>
                          {bal > 0.01 ? (taxDisplay.totalPayments > 0 ? 'Partially Paid' : 'Outstanding Debt') : 'Settled / Zero Balance'}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* Complete Chronological Transactions & Bills Activity */}
              <div>
                <div className="flex items-center justify-between mb-3">
                  <h4 className="text-xs font-bold text-zinc-400 uppercase tracking-wider flex items-center gap-2">
                    <Receipt size={14} className="text-purple-400" />
                    All Posted Bills, Charges & Payments Activity
                  </h4>
                  <span className="text-[11px] text-zinc-500">
                    {ledgerEntries.filter(e => e.reservationId === showAuditModal.id).length} recorded ledger entries
                  </span>
                </div>

                {ledgerEntries.filter(e => e.reservationId === showAuditModal.id).length === 0 ? (
                  <div className="bg-zinc-950 p-6 rounded-xl border border-zinc-800 text-center">
                    <Receipt size={24} className="mx-auto text-zinc-600 mb-2" />
                    <p className="text-xs text-zinc-400 font-medium">No ledger transactions posted yet.</p>
                    <p className="text-[11px] text-zinc-600 mt-0.5">Base room rate charge is accrued as per stay duration ({showAuditModal.nights || 1} nights @ {formatCurrency(showAuditModal.nightlyRate || 0, currency, exchangeRate)}/night).</p>
                  </div>
                ) : (
                  <div className="border border-zinc-800 rounded-xl overflow-hidden bg-zinc-950">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-zinc-900 text-zinc-400 uppercase text-[9px] font-bold border-b border-zinc-800">
                        <tr>
                          <th className="px-4 py-2.5">Date & Time</th>
                          <th className="px-4 py-2.5">Category</th>
                          <th className="px-4 py-2.5">Description</th>
                          <th className="px-4 py-2.5">Posted By (Audit)</th>
                          <th className="px-4 py-2.5 text-right">Debit</th>
                          <th className="px-4 py-2.5 text-right">Credit</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-900">
                        {ledgerEntries
                          .filter(e => e.reservationId === showAuditModal.id)
                          .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime())
                          .map((entry) => {
                            const staffDisplay = (entry as any).postedByName || getStaffDisplay(entry.postedBy);
                            return (
                              <tr key={entry.id} className="hover:bg-zinc-900/50 transition-colors">
                                <td className="px-4 py-2.5 text-zinc-400 font-mono text-[11px]">
                                  {entry.timestamp ? safeFormatDate(entry.timestamp, 'MMM dd, HH:mm') : '-'}
                                </td>
                                <td className="px-4 py-2.5">
                                  <span className="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider bg-zinc-900 text-zinc-400 border border-zinc-800">
                                    {entry.category}
                                  </span>
                                </td>
                                <td className="px-4 py-2.5 text-zinc-200">
                                  {cleanLedgerDescription(entry.description)}
                                  {entry.referenceCode && (
                                    <span className="block text-[9px] text-zinc-500 font-mono">Ref: {entry.referenceCode}</span>
                                  )}
                                </td>
                                <td className="px-4 py-2.5">
                                  <div className="flex items-center gap-1.5 text-zinc-300 font-medium">
                                    <User size={11} className="text-zinc-500" />
                                    <span>{staffDisplay}</span>
                                  </div>
                                </td>
                                <td className="px-4 py-2.5 text-right font-bold text-red-400">
                                  {entry.type === 'debit' ? formatCurrency(entry.amount, currency, exchangeRate) : '-'}
                                </td>
                                <td className="px-4 py-2.5 text-right font-bold text-emerald-400">
                                  {entry.type === 'credit' ? formatCurrency(entry.amount, currency, exchangeRate) : '-'}
                                </td>
                              </tr>
                            );
                          })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>

            {/* Footer */}
            <div className="p-4 border-t border-zinc-800 bg-zinc-950/60 flex items-center justify-between">
              <button 
                onClick={() => {
                  const targetRes = showAuditModal;
                  setShowAuditModal(null);
                  setShowFolioModal(targetRes);
                }}
                className="px-4 py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-bold rounded-xl transition-all flex items-center gap-2"
              >
                <Receipt size={14} />
                Open Full Guest Folio
              </button>
              <button 
                onClick={() => setShowAuditModal(null)}
                className="px-5 py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs font-bold rounded-xl transition-all"
              >
                Close Audit View
              </button>
            </div>
          </div>
        </div>
      )}

      {showAvailableRooms && (
        <AvailableRoomsModal
          isOpen={showAvailableRooms}
          onClose={() => setShowAvailableRooms(false)}
          rooms={rooms}
          reservations={reservations}
          roomBlockings={roomBlockings}
          roomTypes={roomTypes}
          hotel={hotel}
          currency={currency}
          exchangeRate={exchangeRate}
          initialCheckIn={format(new Date(), 'yyyy-MM-dd')}
          initialCheckOut={format(addDays(new Date(), 1), 'yyyy-MM-dd')}
          onSelectRoom={handleSelectAvailableRoom}
        />
      )}

      {restaurantPostingRoomModal && hotel?.id && (
        <RestaurantPostingControlModal
          isOpen={true}
          onClose={() => setRestaurantPostingRoomModal(null)}
          room={rooms.find(r => r.id === restaurantPostingRoomModal.room.id) || restaurantPostingRoomModal.room}
          hotelId={hotel.id}
          profile={profile}
          customRoles={customRoles}
          guestName={restaurantPostingRoomModal.guestName}
        />
      )}

      {depositModalGuest && (
        <GuestDepositModal
          guest={guests.find(g => g.id === depositModalGuest.id) || depositModalGuest}
          onClose={() => setDepositModalGuest(null)}
        />
      )}
    </div>
  );
}
