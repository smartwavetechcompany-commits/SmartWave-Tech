import React, { useEffect, useState, useRef } from 'react';
import { collection, getDocs, addDoc, query, orderBy, doc, updateDoc, deleteDoc, onSnapshot, where, increment } from 'firebase/firestore';
import { db, handleFirestoreError } from '../firebase';
import { database } from '../utils/database';
import { useAuth } from '../contexts/AuthContext';
import { CorporateAccount, CorporateRate, Room, OperationType, RoomType, Reservation, CityLedgerAccountType, CityLedgerAccountStatus } from '../types';
import { printDocument } from '../utils/printUtils';
import { notifyPlatformEvent } from '../services/transactionalEmailClient';
import { round2 } from '../modules/shared/folioSummary';
import { 
  Building2, 
  Plus, 
  Search, 
  Edit2, 
  Trash2, 
  CreditCard, 
  Users,
  FileText,
  TrendingUp,
  Briefcase,
  Tag,
  Calendar,
  DollarSign,
  X,
  Lock,
  Download,
  Clock,
  ArrowRight,
  RefreshCw,
  Printer,
  XCircle,
  CheckCircle2,
  PauseCircle,
  ShieldCheck,
  Ban
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { cn, formatCurrency, exportToCSV } from '../utils';
import { fuzzySearch } from '../utils/searchUtils';
import { format } from 'date-fns';
import { safeFormatDate } from '../utils/dateUtils';
import { toast } from 'sonner';
import { useNavigate } from 'react-router-dom';
import { postToLedger, processAutomatedBillingForReservation, reconcileCorporateAccountBalance } from '../services/ledgerService';
import {
  approveCityLedgerAccount,
  createCityLedgerAccount,
  updateCityLedgerAccount,
  updateCityLedgerAccountStatus,
} from '../services/cityLedgerService';
import {
  CITY_LEDGER_ACCOUNT_STATUS_LABELS,
  CITY_LEDGER_ACCOUNT_TYPE_LABELS,
  CITY_LEDGER_PAYMENT_TERM_OPTIONS,
  canPerformCityLedgerAction,
  getEffectiveAccountStatus,
  getEffectiveAccountType,
  resolveAccountSettlementDays,
} from '../services/cityLedgerCore';
import { parseLocalDateTime } from '../utils/billingEngine';
import { useSettings } from '../hooks/useSettings';

import { CorporateFolio } from './CorporateFolio';
import { ConfirmModal } from './ConfirmModal';
import { Pagination } from './Pagination';

export function CorporateManagement() {
  const { hotel, profile, currency, exchangeRate, customRoles, hasPermission: authHasPermission } = useAuth();
  const { settings } = useSettings();
  const navigate = useNavigate();
  const [accounts, setAccounts] = useState<CorporateAccount[]>([]);
  const [alertThreshold, setAlertThreshold] = useState<number>(() => {
    const saved = localStorage.getItem('corporate_debt_alert_threshold');
    return saved ? Number(saved) : 1000;
  });

  const prevBalancesRef = useRef<Record<string, number>>({});

  useEffect(() => {
    localStorage.setItem('corporate_debt_alert_threshold', String(alertThreshold));
  }, [alertThreshold]);

  useEffect(() => {
    const enableLowBalanceAlerts = settings?.notifications?.enableLowBalanceAlerts ?? true;
    const lowBalanceAlertRoles = settings?.notifications?.lowBalanceAlertRoles ?? ['hotelAdmin', 'manager', 'accountant'];
    const lowBalanceAlertMinorDips = settings?.notifications?.lowBalanceAlertMinorDips ?? false;
    const userRole = profile?.role || 'staff';

    // Only proceed if low balance alerts are globally enabled and the current user's role is in the allowed roles
    if (!enableLowBalanceAlerts || !lowBalanceAlertRoles.includes(userRole)) {
      // Just keep track of balances without alerting
      accounts.forEach(acc => {
        prevBalancesRef.current[acc.id] = acc.currentBalance || 0;
      });
      return;
    }

    accounts.forEach(acc => {
      const prevBal = prevBalancesRef.current[acc.id];
      const currentBal = acc.currentBalance || 0;
      
      if (prevBal !== undefined && currentBal > prevBal) {
        // Balance has increased, meaning outstanding debt went up and available credit dipped
        const prevAvailableCredit = acc.creditLimit - prevBal;
        const currentAvailableCredit = acc.creditLimit - currentBal;
        
        // Minor dip is any available credit decrease, major threshold breach is when available credit drops below alertThreshold
        const isMajorBreach = currentAvailableCredit < alertThreshold && prevAvailableCredit >= alertThreshold;
        const isMinorDip = lowBalanceAlertMinorDips;

        if (isMajorBreach) {
          toast.warning(`⚠️ CRITICAL CREDIT BREACH: ${acc.name}'s available credit has breached the major threshold of ${formatCurrency(alertThreshold, currency, exchangeRate)}! Current Available Credit: ${formatCurrency(currentAvailableCredit, currency, exchangeRate)}`, {
            duration: 10000,
          });
        } else if (isMinorDip) {
          toast.warning(`⚠️ CREDIT alert (Minor Dip): ${acc.name}'s available credit dipped to ${formatCurrency(currentAvailableCredit, currency, exchangeRate)} (decreased by ${formatCurrency(currentBal - prevBal, currency, exchangeRate)}).`, {
            duration: 6000,
          });
        }
      }
      prevBalancesRef.current[acc.id] = currentBal;
    });
  }, [accounts, alertThreshold, currency, exchangeRate, settings, profile?.role]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [roomTypes, setRoomTypes] = useState<RoomType[]>([]);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showRatesModal, setShowRatesModal] = useState<CorporateAccount | null>(null);
  const [showFolioModal, setShowFolioModal] = useState<CorporateAccount | null>(null);
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([]);
  const [showBulkSettleModal, setShowBulkSettleModal] = useState(false);
  const [bulkSettleAccounts, setBulkSettleAccounts] = useState<{
    accountId: string;
    accountName: string;
    currentBalance: number;
    paymentAmount: number;
  }[]>([]);
  const [bulkPaymentMethod, setBulkPaymentMethod] = useState<'cash' | 'card' | 'transfer' | 'cheque' | 'other'>('transfer');
  const [bulkDescription, setBulkDescription] = useState('Bulk debt settlement');
  const [bulkSettleReceipt, setBulkSettleReceipt] = useState<{
    invoiceNumber: string;
    date: string;
    paymentMethod: string;
    description: string;
    processedBy: string;
    settlements: {
      accountName: string;
      originalBalance: number;
      settledAmount: number;
      remainingBalance: number;
    }[];
    totalSettled: number;
  } | null>(null);
  const [rates, setRates] = useState<CorporateRate[]>([]);
  const [editingAccount, setEditingAccount] = useState<CorporateAccount | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [accountTypeFilter, setAccountTypeFilter] = useState<CityLedgerAccountType | 'all'>('all');
  const [accountStatusFilter, setAccountStatusFilter] = useState<CityLedgerAccountStatus | 'all'>('all');
  const [statusActionModal, setStatusActionModal] = useState<{
    account: CorporateAccount;
    targetStatus: 'active' | 'suspended' | 'closed' | 'rejected';
  } | null>(null);
  const [statusActionReason, setStatusActionReason] = useState('');
  const [statusActionSaving, setStatusActionSaving] = useState(false);
  const [sortBy, setSortBy] = useState<'name' | 'contactPerson' | 'creditLimit' | 'currentBalance'>('name');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');
  const [accountsPage, setAccountsPage] = useState<number>(1);
  const [accountsPageSize, setAccountsPageSize] = useState<number>(10);
  const [ratesPage, setRatesPage] = useState<number>(1);
  const [ratesPageSize, setRatesPageSize] = useState<number>(6);

  useEffect(() => {
    setAccountsPage(1);
  }, [searchQuery, sortBy, sortOrder, accountTypeFilter, accountStatusFilter]);

  useEffect(() => {
    setRatesPage(1);
  }, [showRatesModal?.id]);
  const [editingRate, setEditingRate] = useState<CorporateRate | null>(null);
  const [newAccount, setNewAccount] = useState({
    name: '',
    accountType: 'corporate' as CityLedgerAccountType,
    accountReference: '',
    email: '',
    phone: '',
    address: '',
    billingAddress: '',
    contactPerson: '',
    taxId: '',
    creditLimit: 0,
    currentBalance: 0,
    billingCycle: 'monthly' as CorporateAccount['billingCycle'],
    paymentTerms: 'Net 30',
    settlementDays: 30,
    notes: '',
  });

  const [newRate, setNewRate] = useState({
    roomType: '',
    rate: 0,
    currency: 'NGN' as 'NGN' | 'USD',
    startDate: format(new Date(), 'yyyy-MM-dd'),
    endDate: format(new Date(Date.now() + 31536000000), 'yyyy-MM-dd'), // 1 year
    discountType: 'fixed' as 'percentage' | 'fixed',
    discountValue: 0,
    conditions: ''
  });

  const [confirmDeleteRate, setConfirmDeleteRate] = useState<string | null>(null);
  const [confirmDeleteAccount, setConfirmDeleteAccount] = useState<string | null>(null);
  const [hasPermissionError, setHasPermissionError] = useState(false);

  const hasPermission = () => {
    if (!profile) return false;
    if (profile.role === 'hotelAdmin' || profile.role === 'superAdmin') return true;
    return authHasPermission('manage_corporate');
  };

  const reconciledAccountsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    
    const q = query(collection(db, 'hotels', hotel.id, 'corporate_accounts'), orderBy('name', 'asc'));
    const unsub = onSnapshot(q, (snap) => {
      const accs = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as CorporateAccount));
      setAccounts(accs);

      // Auto-reconcile corporate account balances from actual ledger transactions
      accs.forEach(acc => {
        if (!reconciledAccountsRef.current.has(acc.id)) {
          reconciledAccountsRef.current.add(acc.id);
          reconcileCorporateAccountBalance(hotel.id, acc.id).catch(err => {
            console.warn('[Corporate Reconciliation] Sync notice for', acc.name, err);
          });
        }
      });
    }, (error: any) => {
      handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/corporate_accounts`);
      if (error.code === 'permission-denied') setHasPermissionError(true);
    });

    return () => {
      try {
        unsub();
      } catch (_) {}
    };
  }, [hotel?.id, profile?.uid]);

  useEffect(() => {
    if (!hotel?.id) return;
    
    const unsub = onSnapshot(collection(db, 'hotels', hotel.id, 'rooms'), (snap) => {
      setRooms(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Room)));
    }, (error: any) => {
      handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/rooms`);
    });

    return () => {
      try {
        unsub();
      } catch (_) {}
    };
  }, [hotel?.id]);

  useEffect(() => {
    if (!hotel?.id) return;
    
    const unsub = onSnapshot(collection(db, 'hotels', hotel.id, 'room_types'), (snap) => {
      setRoomTypes(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as RoomType)));
    }, (error: any) => {
      handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/room_types`);
    });

    return () => {
      try {
        unsub();
      } catch (_) {}
    };
  }, [hotel?.id]);

  useEffect(() => {
    if (!hotel?.id || !showRatesModal) {
      setRates([]);
      return;
    }
    
    const q = query(
      collection(db, 'hotels', hotel.id, 'corporate_accounts', showRatesModal.id, 'rates'),
      orderBy('createdAt', 'desc')
    );
    const unsub = onSnapshot(q, (snap) => {
      setRates(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as CorporateRate)));
    }, (error: any) => {
      handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/corporate_accounts/${showRatesModal.id}/rates`);
    });

    return () => unsub();
  }, [hotel?.id, showRatesModal]);

  const availableRoomTypes = roomTypes.length > 0 
    ? roomTypes.map(t => t.name)
    : Array.from(new Set(rooms.map(r => r.type)));

  const [loading, setLoading] = useState(false);
  const [showAdjustmentModal, setShowAdjustmentModal] = useState<CorporateAccount | null>(null);
  const [adjustmentData, setAdjustmentData] = useState({
    amount: 0,
    type: 'debit' as 'debit' | 'credit',
    description: '',
    paymentMethod: 'cash' as 'cash' | 'card' | 'transfer'
  });

  const postDailyCharges = async () => {
    if (!hotel?.id || !profile) return;
    
    try {
      setLoading(true);
      const todayFormatted = format(new Date(), 'MMM dd, yyyy');
      
      // 1. Fetch all checked-in reservations
      const resQ = query(
        collection(db, 'hotels', hotel.id, 'reservations'),
        where('status', '==', 'checked_in')
      );
      const resSnap = await getDocs(resQ);
      const activeReservations = resSnap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation));
      
      if (activeReservations.length === 0) {
        toast.info('No checked-in reservations found to charge.');
        setLoading(false);
        return;
      }

      let chargedCount = 0;
      const now = new Date();
      
      const touchedCorporateIds = new Set<string>();
      for (const res of activeReservations) {
        const billingRes = await processAutomatedBillingForReservation(hotel, res, profile.uid, now);
        chargedCount += billingRes.chargedCount;
        if (res.corporateId) {
          touchedCorporateIds.add(res.corporateId);
        }
      }

      await Promise.all(
        Array.from(touchedCorporateIds).map(corpId =>
          reconcileCorporateAccountBalance(hotel.id, corpId).catch(() => {})
        )
      );

      if (chargedCount > 0) {
        toast.success(`Successfully posted daily charges for ${chargedCount} reservations.`);
      } else {
        toast.info('Daily charges for all active reservations have already been posted today.');
      }
      
      // Log the action for UI visibility
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile.uid,
        userEmail: profile.email,
        userRole: profile.role,
        action: 'DAILY_CHARGES_POSTED',
        resource: `Posted daily charges for ${chargedCount} rooms`,
        hotelId: hotel.id,
        module: 'Corporate'
      }, {
        hotelId: hotel.id,
        module: 'Corporate',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Daily charges posting activity'
      });
    } catch (err) {
      console.error("Daily charge error:", err);
      toast.error('Failed to post daily charges');
    } finally {
      setLoading(false);
    }
  };

  const handleManualAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || !showAdjustmentModal) return;

    try {
      const account = showAdjustmentModal;
      const timestamp = new Date().toISOString();
      
      // 1. Update account balance
      const balanceAdjustment = adjustmentData.type === 'debit' ? adjustmentData.amount : -adjustmentData.amount;
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'corporate_accounts', account.id), {
        currentBalance: increment(balanceAdjustment)
      }, {
        hotelId: hotel.id,
        module: 'Corporate',
        action: 'CORPORATE_BALANCE_UPDATE',
        details: `Adjusted balance for ${account.name} by ${balanceAdjustment}`
      });

      // 2. Add to Ledger
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'ledger'), {
        hotelId: hotel.id,
        corporateId: account.id,
        reservationId: 'MANUAL_ADJUSTMENT',
        timestamp,
        amount: adjustmentData.amount,
        type: adjustmentData.type,
        category: 'adjustment',
        description: adjustmentData.description || `Manual ${adjustmentData.type} adjustment`,
        paymentMethod: adjustmentData.paymentMethod,
        postedBy: profile.uid
      }, {
        hotelId: hotel.id,
        module: 'Corporate',
        action: 'LEDGER_ENTRY_CREATE',
        details: 'Manual balance adjustment ledger entry'
      });

      // 3. If it's a payment (credit), log to finance
      if (adjustmentData.type === 'credit') {
        await database.safeAdd(collection(db, 'hotels', hotel.id, 'finance'), {
          type: 'income',
          amount: adjustmentData.amount,
          category: 'Corporate Payment',
          description: `Corporate Payment: ${account.name} - ${adjustmentData.description}`,
          timestamp,
          paymentMethod: adjustmentData.paymentMethod,
          referenceId: account.id
        }, {
          hotelId: hotel.id,
          module: 'Corporate',
          action: 'FINANCE_ENTRY_CREATE',
          details: 'Corporate payment finance entry'
        });
      }

      // 4. Log the action for UI visibility
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp,
        userId: profile.uid,
        userEmail: profile.email,
        userRole: profile.role,
        action: 'CORPORATE_BALANCE_ADJUSTED',
        resource: `${account.name} adjusted by ${adjustmentData.type === 'debit' ? '+' : '-'}${formatCurrency(adjustmentData.amount, currency, exchangeRate)}`,
        hotelId: hotel.id,
        module: 'Corporate'
      }, {
        hotelId: hotel.id,
        module: 'Corporate',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Corporate balance adjustment activity'
      });

      toast.success('Balance adjusted successfully');
      if (adjustmentData.type === 'credit' && adjustmentData.amount > 0) {
        try {
          void notifyPlatformEvent({
            hotelId: hotel.id,
            eventType: 'corporate.payment_settled',
            corporateId: account.id,
            entityId: account.id,
            idempotencyKey: `corp-manual-credit:${hotel.id}:${account.id}:${Date.now()}`,
            metadata: {
              corporateName: account.name,
              amount: adjustmentData.amount,
              paymentMethod: adjustmentData.paymentMethod,
              reference: adjustmentData.description || undefined,
            },
          });
        } catch {
          // Non-blocking email dispatch
        }
      }
      setShowAdjustmentModal(null);
      setAdjustmentData({ amount: 0, type: 'debit', description: '', paymentMethod: 'cash' });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `hotels/${hotel.id}/corporate_accounts/${showAdjustmentModal.id}`);
      toast.error('Failed to adjust balance');
    }
  };

  const handleBulkSettle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || bulkSettleAccounts.length === 0) return;

    try {
      setLoading(true);
      const timestamp = new Date().toISOString();
      const invoiceNumber = `INV-CORP-SETTLE-${new Date().getFullYear()}-${Math.floor(Math.random() * 90000 + 10000)}`;
      const settlementsSummary: {
        accountName: string;
        originalBalance: number;
        settledAmount: number;
        remainingBalance: number;
      }[] = [];
      let totalSettled = 0;

      for (const item of bulkSettleAccounts) {
        if (item.paymentAmount <= 0) continue;

        const originalBalance = item.currentBalance;
        const settledAmount = item.paymentAmount;
        const remainingBalance = originalBalance - settledAmount;
        totalSettled += settledAmount;

        settlementsSummary.push({
          accountName: item.accountName,
          originalBalance,
          settledAmount,
          remainingBalance,
        });

        // 1. Update Corporate Account Balance & totalCredits
        const accountRef = doc(db, 'hotels', hotel.id, 'corporate_accounts', item.accountId);
        await database.safeUpdate(accountRef, {
          currentBalance: increment(-settledAmount),
          totalCredits: increment(settledAmount)
        }, {
          hotelId: hotel.id,
          module: 'Corporate',
          action: 'CORPORATE_BALANCE_UPDATE',
          details: `Bulk settlement of ${settledAmount} for ${item.accountName}`
        });

        // 2. Add to Ledger
        await database.safeAdd(collection(db, 'hotels', hotel.id, 'ledger'), {
          hotelId: hotel.id,
          corporateId: item.accountId,
          reservationId: 'BULK_SETTLEMENT',
          timestamp,
          amount: settledAmount,
          type: 'credit',
          category: 'payment',
          description: bulkDescription || 'Bulk debt settlement',
          paymentMethod: bulkPaymentMethod,
          postedBy: profile.uid,
          referenceId: invoiceNumber
        }, {
          hotelId: hotel.id,
          module: 'Corporate',
          action: 'LEDGER_ENTRY_CREATE',
          details: `Ledger entry for bulk settlement of ${item.accountName}`
        });

        // 3. Log to finance (income)
        await database.safeAdd(collection(db, 'hotels', hotel.id, 'finance'), {
          type: 'income',
          amount: settledAmount,
          category: 'Corporate Payment',
          description: `Bulk Settlement Payment: ${item.accountName} - ${bulkDescription}`,
          timestamp,
          paymentMethod: bulkPaymentMethod,
          referenceId: item.accountId,
          invoiceId: invoiceNumber
        }, {
          hotelId: hotel.id,
          module: 'Corporate',
          action: 'FINANCE_ENTRY_CREATE',
          details: `Corporate payment finance entry from bulk settlement of ${item.accountName}`
        });
      }

      if (settlementsSummary.length === 0) {
        toast.error('No payments were processed. Settle amount must be greater than zero.');
        setLoading(false);
        return;
      }

      // Log general action to activityLogs
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp,
        userId: profile.uid,
        userEmail: profile.email,
        userRole: profile.role,
        action: 'CORPORATE_BULK_SETTLEMENT',
        resource: `Bulk settled debt for ${settlementsSummary.length} accounts. Total: ${formatCurrency(totalSettled, currency, exchangeRate)}`,
        hotelId: hotel.id,
        module: 'Corporate'
      }, {
        hotelId: hotel.id,
        module: 'Corporate',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Corporate bulk settlement activity'
      });

      // Update local receipt state
      setBulkSettleReceipt({
        invoiceNumber,
        date: format(new Date(), 'MMM dd, yyyy HH:mm'),
        paymentMethod: bulkPaymentMethod,
        description: bulkDescription,
        processedBy: profile.email || profile.uid,
        settlements: settlementsSummary,
        totalSettled,
      });

      // Clear selection
      setSelectedAccountIds([]);
      toast.success(`Successfully settled debt across ${settlementsSummary.length} accounts!`);
      try {
        for (const item of bulkSettleAccounts) {
          if ((item.paymentAmount || 0) <= 0) continue;
          void notifyPlatformEvent({
            hotelId: hotel.id,
            eventType: 'corporate.payment_settled',
            corporateId: item.accountId,
            entityId: invoiceNumber,
            idempotencyKey: `corp-bulk-settle:${hotel.id}:${item.accountId}:${invoiceNumber}`,
            metadata: {
              corporateName: item.accountName,
              amount: item.paymentAmount,
              paymentMethod: bulkPaymentMethod,
              reference: invoiceNumber,
            },
          });
        }
      } catch {
        // Non-blocking email dispatch
      }
    } catch (err) {
      console.error("Bulk settlement error:", err);
      toast.error('Failed to process bulk settlement');
    } finally {
      setLoading(false);
    }
  };

  const canApproveAccounts = canPerformCityLedgerAction(profile, 'approve_account', customRoles);
  const canSuspendOrCloseAccounts = canPerformCityLedgerAction(profile, 'suspend_or_close_account', customRoles);

  const handleConfirmStatusAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || !statusActionModal) return;
    try {
      setStatusActionSaving(true);
      if (
        statusActionModal.targetStatus === 'active' &&
        getEffectiveAccountStatus(statusActionModal.account) === 'pending'
      ) {
        await approveCityLedgerAccount(
          hotel.id,
          statusActionModal.account.id,
          profile,
          customRoles,
          statusActionReason
        );
        toast.success(`Approved and activated "${statusActionModal.account.name}"`);
      } else {
        await updateCityLedgerAccountStatus(
          hotel.id,
          statusActionModal.account.id,
          statusActionModal.targetStatus,
          statusActionReason,
          profile,
          customRoles
        );
        toast.success(
          `Updated "${statusActionModal.account.name}" status to ${statusActionModal.targetStatus.toUpperCase()}`
        );
      }
      setStatusActionModal(null);
      setStatusActionReason('');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to update account status');
    } finally {
      setStatusActionSaving(false);
    }
  };

  const handleSaveAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile) return;

    try {
      if (editingAccount) {
        await updateCityLedgerAccount(
          hotel.id,
          editingAccount.id,
          {
            name: newAccount.name,
            accountType: newAccount.accountType,
            accountReference: newAccount.accountReference || undefined,
            contactPerson: newAccount.contactPerson,
            email: newAccount.email,
            phone: newAccount.phone,
            address: newAccount.address,
            billingAddress: newAccount.billingAddress || newAccount.address,
            taxId: newAccount.taxId,
            creditLimit: Number(newAccount.creditLimit) || 0,
            billingCycle: newAccount.billingCycle,
            paymentTerms: newAccount.paymentTerms,
            settlementDays: Number(newAccount.settlementDays) || 0,
            notes: newAccount.notes,
          },
          profile,
          customRoles
        );
      } else {
        const createdAccount = await createCityLedgerAccount(
          hotel.id,
          {
            name: newAccount.name,
            accountType: newAccount.accountType,
            accountReference: newAccount.accountReference || undefined,
            contactPerson: newAccount.contactPerson,
            email: newAccount.email,
            phone: newAccount.phone,
            address: newAccount.address,
            billingAddress: newAccount.billingAddress || newAccount.address,
            taxId: newAccount.taxId,
            creditLimit: Number(newAccount.creditLimit) || 0,
            billingCycle: newAccount.billingCycle,
            paymentTerms: newAccount.paymentTerms,
            settlementDays: Number(newAccount.settlementDays) || 0,
            notes: newAccount.notes,
          },
          profile,
          customRoles
        );

        if (createdAccount?.id) {
          try {
            void notifyPlatformEvent({
              hotelId: hotel.id,
              eventType: 'corporate.account_created',
              corporateId: createdAccount.id,
              entityId: createdAccount.id,
              idempotencyKey: `corp-created:${hotel.id}:${createdAccount.id}`,
              metadata: {
                corporateName: newAccount.name,
              },
            });
          } catch {
            // Non-blocking email dispatch
          }
        }
      }

      setShowAddModal(false);
      setEditingAccount(null);
      setNewAccount({
        name: '',
        accountType: 'corporate',
        accountReference: '',
        email: '',
        phone: '',
        address: '',
        billingAddress: '',
        contactPerson: '',
        taxId: '',
        creditLimit: 0,
        currentBalance: 0,
        billingCycle: 'monthly',
        paymentTerms: 'Net 30',
        settlementDays: 30,
        notes: '',
      });
      toast.success(
        editingAccount
          ? 'City Ledger account updated successfully'
          : 'City Ledger account created in Pending Approval status. Approve & activate to allow credit transfers.'
      );
    } catch (err: any) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/corporate_accounts`);
      toast.error(err?.message || 'Failed to save account');
    }
  };

  const handleSaveRate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !showRatesModal || !profile) return;

    try {
      const selectedType = roomTypes.find(t => t.name === newRate.roomType);
      const rateData = {
        ...newRate,
        roomTypeId: selectedType?.id,
        corporateId: showRatesModal.id,
        status: 'active',
        updatedAt: new Date().toISOString()
      };

      if (editingRate) {
        await database.safeUpdate(doc(db, 'hotels', hotel.id, 'corporate_accounts', showRatesModal.id, 'rates', editingRate.id), rateData, {
          hotelId: hotel.id,
          module: 'Corporate',
          action: 'CORPORATE_RATE_UPDATE',
          details: `Updated negotiated rate for ${showRatesModal.name} - ${newRate.roomType}`
        });
      } else {
        await database.safeAdd(collection(db, 'hotels', hotel.id, 'corporate_accounts', showRatesModal.id, 'rates'), {
          ...rateData,
          createdAt: new Date().toISOString()
        }, {
          hotelId: hotel.id,
          module: 'Corporate',
          action: 'CORPORATE_RATE_CREATE',
          details: `Created negotiatied rate for ${showRatesModal.name} - ${newRate.roomType}`
        });
      }

      // Log the action for UI visibility
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile.uid,
        userEmail: profile.email,
        userRole: profile.role,
        action: editingRate ? 'CORPORATE_RATE_UPDATED' : 'CORPORATE_RATE_CREATED',
        resource: `Rate for ${showRatesModal.name} - ${newRate.roomType}`,
        hotelId: hotel.id,
        module: 'Corporate'
      }, {
        hotelId: hotel.id,
        module: 'Corporate',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Negotiated rate management activity'
      });

      setNewRate({
        roomType: '',
        rate: 0,
        currency: 'NGN',
        startDate: format(new Date(), 'yyyy-MM-dd'),
        endDate: format(new Date(Date.now() + 31536000000), 'yyyy-MM-dd'),
        discountType: 'fixed',
        discountValue: 0,
        conditions: ''
      });
      setEditingRate(null);
      toast.success(editingRate ? 'Negotiated rate updated successfully' : 'Negotiated rate added successfully');
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/corporate_accounts/${showRatesModal.id}/rates`);
      toast.error('Failed to save rate');
    }
  };

  const deleteAccount = async (accountId: string) => {
    if (!hotel?.id || !profile) return;
    
    try {
      await database.safeDelete(doc(db, 'hotels', hotel.id, 'corporate_accounts', accountId), {
        hotelId: hotel.id,
        module: 'Corporate',
        action: 'CORPORATE_ACCOUNT_DELETE',
        details: `Deleted corporate account ${accountId}`
      });
      
      // Log the action for UI visibility
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile.uid,
        userEmail: profile.email,
        userRole: profile.role,
        action: 'CORPORATE_ACCOUNT_DELETED',
        resource: `Account ID: ${accountId}`,
        hotelId: hotel.id,
        module: 'Corporate'
      }, {
        hotelId: hotel.id,
        module: 'Corporate',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Corporate account deletion activity'
      });
      
      toast.success('Corporate account deleted');
      setConfirmDeleteAccount(null);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `hotels/${hotel.id}/corporate_accounts/${accountId}`);
      toast.error('Failed to delete corporate account');
    }
  };

  const deleteRate = async (rateId: string) => {
    if (!hotel?.id || !showRatesModal) return;
    
    try {
      await database.safeDelete(doc(db, 'hotels', hotel.id, 'corporate_accounts', showRatesModal.id, 'rates', rateId), {
        hotelId: hotel.id,
        module: 'Corporate',
        action: 'CORPORATE_RATE_DELETE',
        details: `Deleted rate ${rateId} for account ${showRatesModal.name}`
      });
      toast.success('Rate deleted successfully');
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `hotels/${hotel.id}/corporate_accounts/${showRatesModal.id}/rates/${rateId}`);
      toast.error('Failed to delete rate');
    }
  };

  const filteredAccounts = accounts
    .filter(a => {
      const matchesSearch =
        fuzzySearch(a.name || '', searchQuery) ||
        fuzzySearch(a.contactPerson || '', searchQuery) ||
        fuzzySearch(a.accountReference || '', searchQuery);
      if (!matchesSearch) return false;
      if (accountTypeFilter !== 'all' && getEffectiveAccountType(a) !== accountTypeFilter) return false;
      if (accountStatusFilter !== 'all' && getEffectiveAccountStatus(a) !== accountStatusFilter) return false;
      return true;
    })
    .sort((a, b) => {
      const factor = sortOrder === 'asc' ? 1 : -1;
      if (sortBy === 'name') return factor * (a.name || '').localeCompare(b.name || '');
      if (sortBy === 'contactPerson') return factor * (a.contactPerson || '').localeCompare(b.contactPerson || '');
      if (sortBy === 'creditLimit') return factor * ((a.creditLimit || 0) - (b.creditLimit || 0));
      if (sortBy === 'currentBalance') return factor * ((a.currentBalance || 0) - (b.currentBalance || 0));
      return 0;
    });

  const paginatedAccounts = React.useMemo(() => {
    const startIndex = (accountsPage - 1) * accountsPageSize;
    return filteredAccounts.slice(startIndex, startIndex + accountsPageSize);
  }, [filteredAccounts, accountsPage, accountsPageSize]);

  const handleExport = () => {
    const dataToExport = filteredAccounts.map(acc => ({
      Reference: acc.accountReference || acc.id.slice(-8).toUpperCase(),
      Name: acc.name,
      Category: CITY_LEDGER_ACCOUNT_TYPE_LABELS[getEffectiveAccountType(acc)],
      Status: CITY_LEDGER_ACCOUNT_STATUS_LABELS[getEffectiveAccountStatus(acc)],
      Email: acc.email,
      Phone: acc.phone,
      Contact: acc.contactPerson,
      TaxID: acc.taxId,
      CreditLimit: acc.creditLimit,
      Balance: acc.currentBalance,
      PaymentTerms: acc.paymentTerms || `Net ${resolveAccountSettlementDays(acc)}`,
      BillingCycle: acc.billingCycle,
    }));
    exportToCSV(dataToExport, `city_ledger_accounts_${format(new Date(), 'yyyy-MM-dd')}.csv`);
    toast.success('City Ledger accounts exported successfully');
  };

  if (!hotel?.id) {
    return (
      <div className="flex flex-col items-center justify-center h-[60vh] text-center space-y-6">
        <div className="w-20 h-20 bg-emerald-500/10 rounded-3xl flex items-center justify-center text-emerald-500">
          <Building2 size={40} />
        </div>
        <div className="space-y-2">
          <h2 className="text-2xl font-bold text-zinc-50">No Hotel Selected</h2>
          <p className="text-zinc-400 max-w-md mx-auto">
            As a Super Admin, you must select a specific hotel to manage its corporate accounts.
            Go to the Super Admin dashboard to select a hotel.
          </p>
        </div>
        <button 
          onClick={() => navigate('/super-admin')}
          className="px-8 py-3 bg-emerald-500 text-black font-bold rounded-xl hover:bg-emerald-400 transition-all active:scale-95 flex items-center gap-2 mx-auto"
        >
          <ArrowRight size={18} />
          Go to Super Admin
        </button>
      </div>
    );
  }

  return (
    <div className="p-8 space-y-8">
      <header className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-zinc-50 tracking-tight">Corporate Accounts</h1>
          <p className="text-zinc-400">Manage corporate partnerships and billing</p>
        </div>
        <div className="flex items-center gap-3">
          <button 
            onClick={handleExport}
            className="flex items-center gap-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-50 px-4 py-2 rounded-xl font-medium transition-all active:scale-95"
          >
            <Download size={18} />
            Export CSV
          </button>
          {hasPermission() && (
            <>
              <button 
                onClick={postDailyCharges}
                disabled={loading}
                className="flex items-center gap-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-50 px-4 py-2 rounded-xl font-medium transition-all active:scale-95 disabled:opacity-50"
              >
                {loading ? <RefreshCw size={18} className="animate-spin" /> : <Clock size={18} />}
                {loading ? 'Posting...' : 'Post Daily Charges'}
              </button>
              {selectedAccountIds.length > 0 && (
                <button
                  onClick={() => {
                    const initialSettleData = selectedAccountIds.map(id => {
                      const acc = accounts.find(a => a.id === id);
                      return {
                        accountId: id,
                        accountName: acc?.name || '',
                        currentBalance: acc?.currentBalance || 0,
                        paymentAmount: acc?.currentBalance || 0,
                      };
                    });
                    setBulkSettleAccounts(initialSettleData);
                    setBulkPaymentMethod('transfer');
                    setBulkDescription('Bulk debt settlement');
                    setBulkSettleReceipt(null);
                    setShowBulkSettleModal(true);
                  }}
                  className="flex items-center gap-2 bg-gradient-to-r from-emerald-500 to-teal-500 text-black px-4 py-2 rounded-xl font-bold transition-all active:scale-95 shadow-lg shadow-emerald-500/10"
                >
                  <CreditCard size={18} />
                  Bulk Settle Debt ({selectedAccountIds.length})
                </button>
              )}
              <button 
                onClick={() => {
                  setEditingAccount(null);
                  setNewAccount({
                    name: '',
                    accountType: 'corporate',
                    accountReference: '',
                    email: '',
                    phone: '',
                    address: '',
                    billingAddress: '',
                    contactPerson: '',
                    taxId: '',
                    creditLimit: 0,
                    currentBalance: 0,
                    billingCycle: 'monthly',
                    paymentTerms: 'Net 30',
                    settlementDays: 30,
                    notes: '',
                  });
                  setShowAddModal(true);
                }}
                className="bg-emerald-500 text-black px-4 py-2 rounded-xl font-bold flex items-center justify-center gap-2 hover:bg-emerald-400 transition-all active:scale-95"
              >
                <Plus size={18} />
                Add Account
              </button>
            </>
          )}
        </div>
      </header>

      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-7 gap-3">
        <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl">
          <div className="text-zinc-500 text-[10px] font-bold uppercase tracking-widest mb-1">Accounts</div>
          <div className="text-xl font-bold text-zinc-50">{accounts.length}</div>
        </div>
        <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl">
          <div className="text-zinc-500 text-[10px] font-bold uppercase tracking-widest mb-1">Credit Limit</div>
          <div className="text-xl font-bold text-blue-500">{formatCurrency(accounts.reduce((acc, a) => acc + a.creditLimit, 0), currency, exchangeRate)}</div>
        </div>
        <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl">
          <div className="text-zinc-500 text-[10px] font-bold uppercase tracking-widest mb-1">Outstanding Debt</div>
          <div className="text-xl font-bold text-rose-500">
            {formatCurrency(accounts.reduce((acc, a) => acc + Math.max(0, a.currentBalance || 0), 0), currency, exchangeRate)}
          </div>
        </div>
        <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl">
          <div className="text-zinc-500 text-[10px] font-bold uppercase tracking-widest mb-1">Available Credit</div>
          <div className="text-xl font-bold text-emerald-400">
            {formatCurrency(accounts.reduce((acc, a) => acc + Math.max(0, (a.creditLimit || 0) - Math.max(a.totalDebits || 0, a.currentBalance || 0)), 0), currency, exchangeRate)}
          </div>
        </div>
        <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl">
          <div className="text-zinc-500 text-[10px] font-bold uppercase tracking-widest mb-1">Accrued Debits</div>
          <div className="text-xl font-bold text-amber-500">{formatCurrency(accounts.reduce((acc, a) => acc + (a.totalDebits || 0), 0), currency, exchangeRate)}</div>
        </div>
        <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl">
          <div className="text-zinc-500 text-[10px] font-bold uppercase tracking-widest mb-1">Receipts</div>
          <div className="text-xl font-bold text-emerald-500">{formatCurrency(accounts.reduce((acc, a) => acc + (a.totalCredits || 0), 0), currency, exchangeRate)}</div>
        </div>
        <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-xl">
          <div className="text-zinc-500 text-[10px] font-bold uppercase tracking-widest mb-1">Net Balance</div>
          <div className="text-xl font-bold text-red-500">{formatCurrency(accounts.reduce((acc, a) => acc + (a.currentBalance || 0), 0), currency, exchangeRate)}</div>
        </div>
      </div>

      {/* Alert Section */}
      {accounts.some(a => (a.currentBalance || 0) > 0) && (
        <div className="mb-6 bg-red-500/10 border border-red-500/20 rounded-2xl p-4 flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-red-500/20 text-red-400 rounded-xl">
              <Clock size={20} className="animate-pulse" />
            </div>
            <div>
              <h4 className="text-sm font-bold text-zinc-50">Pending Collection Alerts ({accounts.filter(a => (a.currentBalance || 0) > 0).length})</h4>
              <p className="text-xs text-zinc-400 mt-0.5">
                Some accounts have pending transfer debt or outstanding balances. Please follow up for timely collections.
                {accounts.some(a => (a.currentBalance || 0) > (a.creditLimit || 0)) && (
                  <span className="text-amber-400 ml-1 font-semibold">⚠️ Warning: One or more accounts exceed their credit limit!</span>
                )}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {accounts.filter(a => (a.currentBalance || 0) > 0).slice(0, 3).map(a => (
              <span key={a.id} className="text-[10px] bg-red-500/12 dark:bg-red-950/40 text-red-700 dark:text-red-400 border border-red-500/30 dark:border-red-900/30 px-2 py-1 rounded-lg font-bold">
                {a.name}: {formatCurrency(a.currentBalance, currency, exchangeRate)}
              </span>
            ))}
            {accounts.filter(a => (a.currentBalance || 0) > 0).length > 3 && (
              <span className="text-[10px] bg-zinc-800 text-zinc-400 px-2 py-1 rounded-lg font-bold">
                +{accounts.filter(a => (a.currentBalance || 0) > 0).length - 3} more
              </span>
            )}
          </div>
        </div>
      )}

      <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
        <div className="p-4 border-b border-zinc-800 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="relative w-full max-w-sm">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" size={14} />
            <input 
              type="text" 
              placeholder="Search companies or contacts..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-zinc-950 border border-zinc-800 rounded-lg pl-9 pr-4 py-1.5 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500 transition-all"
            />
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <select
              value={accountTypeFilter}
              onChange={(e) => setAccountTypeFilter(e.target.value as any)}
              className="bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-[10px] font-bold text-zinc-300 focus:outline-none focus:border-emerald-500 cursor-pointer"
            >
              <option value="all">All Categories</option>
              {(Object.keys(CITY_LEDGER_ACCOUNT_TYPE_LABELS) as CityLedgerAccountType[]).map(t => (
                <option key={t} value={t}>{CITY_LEDGER_ACCOUNT_TYPE_LABELS[t]}</option>
              ))}
            </select>
            <select
              value={accountStatusFilter}
              onChange={(e) => setAccountStatusFilter(e.target.value as any)}
              className="bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-[10px] font-bold text-zinc-300 focus:outline-none focus:border-emerald-500 cursor-pointer"
            >
              <option value="all">All Statuses</option>
              {(Object.keys(CITY_LEDGER_ACCOUNT_STATUS_LABELS) as CityLedgerAccountStatus[]).map(st => (
                <option key={st} value={st}>{CITY_LEDGER_ACCOUNT_STATUS_LABELS[st]}</option>
              ))}
            </select>
            <div className="flex items-center gap-1.5 bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1">
              <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest leading-none">Min Credit Limit Alert ({currency})</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={alertThreshold}
                onChange={(e) => setAlertThreshold(Math.max(0, Number(e.target.value)))}
                className="bg-transparent text-[10px] font-bold text-zinc-300 focus:outline-none w-16 text-center border-b border-zinc-800 focus:border-emerald-500"
              />
            </div>
            <div className="flex items-center gap-1.5 bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1">
              <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest leading-none">Sort</span>
              <select 
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as any)}
                className="bg-transparent text-[10px] font-bold text-zinc-400 focus:outline-none cursor-pointer"
              >
                <option value="name">Company</option>
                <option value="contactPerson">Contact</option>
                <option value="creditLimit">Limit</option>
                <option value="currentBalance">Balance</option>
              </select>
              <button 
                onClick={() => setSortOrder(prev => prev === 'asc' ? 'desc' : 'asc')}
                className="p-1 text-zinc-500 hover:text-emerald-500 transition-all"
              >
                <TrendingUp size={12} className={cn(sortOrder === 'desc' && "rotate-180")} />
              </button>
            </div>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead>
              <tr className="text-[10px] text-zinc-500 uppercase font-bold tracking-wider border-b border-zinc-800">
                <th className="px-6 py-4 w-12 text-center">
                  <input
                    type="checkbox"
                    checked={
                      filteredAccounts.filter(a => (a.currentBalance || 0) > 0).length > 0 &&
                      filteredAccounts.filter(a => (a.currentBalance || 0) > 0).every(a => selectedAccountIds.includes(a.id))
                    }
                    onChange={(e) => {
                      const eligibleAccounts = filteredAccounts.filter(a => (a.currentBalance || 0) > 0);
                      if (e.target.checked) {
                        setSelectedAccountIds(eligibleAccounts.map(a => a.id));
                      } else {
                        setSelectedAccountIds([]);
                      }
                    }}
                    className="rounded border-zinc-800 bg-zinc-950 text-emerald-500 focus:ring-emerald-500/30 w-4 h-4 cursor-pointer"
                  />
                </th>
                <th className="px-6 py-4">Company</th>
                <th className="px-6 py-4">Contact</th>
                <th className="px-6 py-4">Credit Info</th>
                <th className="px-6 py-4">Billing</th>
                <th className="px-6 py-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {paginatedAccounts.map(account => (
                <tr key={account.id} className="hover:bg-zinc-800/50 transition-colors">
                  <td className="px-6 py-4 w-12 text-center">
                    {(account.currentBalance || 0) > 0 ? (
                      <input
                        type="checkbox"
                        checked={selectedAccountIds.includes(account.id)}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setSelectedAccountIds(prev => [...prev, account.id]);
                          } else {
                            setSelectedAccountIds(prev => prev.filter(id => id !== account.id));
                          }
                        }}
                        className="rounded border-zinc-800 bg-zinc-950 text-emerald-500 focus:ring-emerald-500/30 w-4 h-4 cursor-pointer"
                      />
                    ) : (
                      <div className="w-4 h-4 mx-auto" />
                    )}
                  </td>
                  <td className="px-6 py-4">
                    {(() => {
                      const effType = getEffectiveAccountType(account);
                      const effStatus = getEffectiveAccountStatus(account);
                      const statusStyle =
                        effStatus === 'active'
                          ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                          : effStatus === 'pending'
                          ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                          : effStatus === 'suspended'
                          ? 'bg-red-500/10 text-red-400 border-red-500/20'
                          : 'bg-zinc-800 text-zinc-400 border-zinc-700';
                      return (
                        <div className="flex items-center gap-3">
                          <div className="w-10 h-10 bg-zinc-800 rounded-xl flex items-center justify-center text-zinc-400 shrink-0">
                            <Building2 size={20} />
                          </div>
                          <div>
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-bold text-zinc-50">{account.name}</span>
                              <span className={cn('px-1.5 py-0.5 rounded text-[9px] font-bold uppercase border', statusStyle)}>
                                {CITY_LEDGER_ACCOUNT_STATUS_LABELS[effStatus]}
                              </span>
                            </div>
                            <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                              <span className="text-[10px] font-semibold text-blue-400">
                                {CITY_LEDGER_ACCOUNT_TYPE_LABELS[effType]}
                              </span>
                              {account.accountReference && (
                                <span className="text-[10px] font-mono text-zinc-500">{account.accountReference}</span>
                              )}
                              {account.taxId && <span className="text-[10px] text-zinc-500">Tax: {account.taxId}</span>}
                            </div>
                          </div>
                        </div>
                      );
                    })()}
                  </td>
                  <td className="px-6 py-4">
                    <div className="text-sm text-zinc-50">{account.contactPerson}</div>
                    <div className="text-xs text-zinc-500">{account.email}</div>
                  </td>
                  <td className="px-6 py-4">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={cn(
                        "text-sm font-bold",
                        (account.currentBalance || 0) > 0 ? "text-red-500" : (account.currentBalance || 0) < 0 ? "text-emerald-500" : "text-zinc-50"
                      )}>
                        Balance: {formatCurrency(account.currentBalance || 0, currency, exchangeRate)}
                      </span>
                      {(account.currentBalance || 0) > 0 && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-red-500/10 text-red-400 border border-red-500/20">
                          <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
                          Pending Collection
                        </span>
                      )}
                      {(account.currentBalance || 0) > (account.creditLimit || 0) && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-amber-500/10 text-amber-400 border border-amber-500/20">
                          Overdrawn
                        </span>
                      )}
                      {(account.currentBalance || 0) < 0 && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                          Credit Balance
                        </span>
                      )}
                    </div>
                    <div className="text-[10px] text-zinc-500 uppercase tracking-wider mt-1">
                      Charges: {formatCurrency(account.totalDebits || 0, currency, exchangeRate)} | 
                      Payments: {formatCurrency(account.totalCredits || 0, currency, exchangeRate)}
                    </div>
                    <div className="text-[10px] text-zinc-500 uppercase tracking-wider">
                      Limit: {formatCurrency(account.creditLimit, currency, exchangeRate)} | Available: {formatCurrency(Math.max(0, (account.creditLimit || 0) - Math.max(account.totalDebits || 0, account.currentBalance || 0)), currency, exchangeRate)}
                    </div>
                  </td>
                  <td className="px-6 py-4">
                    <div className="space-y-1">
                      <span className="px-2 py-0.5 bg-zinc-800 text-zinc-300 rounded text-[10px] font-bold uppercase tracking-wider inline-block">
                        {account.paymentTerms || `Net ${resolveAccountSettlementDays(account)}`}
                      </span>
                      <div className="text-[10px] text-zinc-500 capitalize">
                        Cycle: {account.billingCycle}
                      </div>
                    </div>
                  </td>
                  <td className="px-6 py-4 text-right">
                    <div className="flex justify-end gap-1.5 flex-wrap">
                      {(() => {
                        const effStatus = getEffectiveAccountStatus(account);
                        return (
                          <>
                            {effStatus === 'pending' && canApproveAccounts && (
                              <button
                                onClick={() => {
                                  setStatusActionReason('Verified credit documentation and approved for City Ledger');
                                  setStatusActionModal({ account, targetStatus: 'active' });
                                }}
                                className="px-2.5 py-1.5 bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 hover:bg-emerald-500 hover:text-black rounded-lg text-[10px] font-bold transition-all flex items-center gap-1"
                                title="Approve & Activate Account"
                              >
                                <ShieldCheck size={13} /> Approve
                              </button>
                            )}
                            {effStatus === 'active' && canSuspendOrCloseAccounts && (
                              <button
                                onClick={() => {
                                  setStatusActionReason('');
                                  setStatusActionModal({ account, targetStatus: 'suspended' });
                                }}
                                className="p-2 text-amber-400 hover:bg-amber-500/10 rounded-lg transition-all"
                                title="Suspend Credit Account"
                              >
                                <PauseCircle size={17} />
                              </button>
                            )}
                            {effStatus === 'suspended' && canApproveAccounts && (
                              <button
                                onClick={() => {
                                  setStatusActionReason('Account reviewed and reactivated');
                                  setStatusActionModal({ account, targetStatus: 'active' });
                                }}
                                className="p-2 text-emerald-400 hover:bg-emerald-500/10 rounded-lg transition-all"
                                title="Reactivate Credit Account"
                              >
                                <CheckCircle2 size={17} />
                              </button>
                            )}
                            {effStatus !== 'closed' && canSuspendOrCloseAccounts && (
                              <button
                                onClick={() => {
                                  setStatusActionReason('');
                                  setStatusActionModal({ account, targetStatus: 'closed' });
                                }}
                                className="p-2 text-zinc-500 hover:text-red-400 hover:bg-red-500/10 rounded-lg transition-all"
                                title="Close Account (Requires Zero Balance)"
                              >
                                <Ban size={16} />
                              </button>
                            )}
                          </>
                        );
                      })()}
                      <button 
                        onClick={() => {
                          setAdjustmentData({ amount: 0, type: 'credit', description: '', paymentMethod: 'cash' });
                          setShowAdjustmentModal(account);
                        }}
                        className="p-2 text-emerald-500 hover:bg-emerald-500/10 rounded-lg transition-all"
                        title="Manual Adjustment / Payment"
                      >
                        <DollarSign size={18} />
                      </button>
                      <button 
                        onClick={() => navigate(`/front-desk?action=book&corporateId=${account.id}`)}
                        className="p-2 text-amber-500 hover:bg-amber-500/10 rounded-lg transition-all"
                        title="Book Room"
                      >
                        <Calendar size={18} />
                      </button>
                      <button 
                        onClick={() => setShowFolioModal(account)}
                        className="p-2 text-blue-500 hover:bg-blue-500/10 rounded-lg transition-all"
                        title="Open City Ledger Folio, Invoices & Statement"
                      >
                        <FileText size={18} />
                      </button>
                      <button 
                        onClick={() => setShowRatesModal(account)}
                        className="p-2 text-emerald-500 hover:bg-emerald-500/10 rounded-lg transition-all"
                        title="Manage Rates"
                      >
                        <Tag size={18} />
                      </button>
                      {hasPermission() && (
                        <>
                          <button 
                            onClick={() => {
                              setEditingAccount(account);
                              setNewAccount({
                                name: account.name,
                                accountType: getEffectiveAccountType(account),
                                accountReference: account.accountReference || '',
                                email: account.email,
                                phone: account.phone,
                                address: account.address,
                                billingAddress: account.billingAddress || account.address || '',
                                contactPerson: account.contactPerson,
                                taxId: account.taxId,
                                creditLimit: account.creditLimit,
                                currentBalance: account.currentBalance,
                                billingCycle: account.billingCycle,
                                paymentTerms: account.paymentTerms || `Net ${resolveAccountSettlementDays(account)}`,
                                settlementDays: resolveAccountSettlementDays(account),
                                notes: account.notes || '',
                              });
                              setShowAddModal(true);
                            }}
                            className="p-2 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-lg transition-all"
                          >
                            <Edit2 size={18} />
                          </button>
                          <button 
                            onClick={() => setConfirmDeleteAccount(account.id)}
                            className="p-2 text-zinc-500 hover:text-red-500 hover:bg-red-500/10 rounded-lg transition-all"
                            title="Delete Account"
                          >
                            <Trash2 size={18} />
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Pagination
          currentPage={accountsPage}
          totalItems={filteredAccounts.length}
          pageSize={accountsPageSize}
          onPageChange={setAccountsPage}
          onPageSizeChange={setAccountsPageSize}
          pageSizeOptions={[10, 25, 50]}
          itemLabel="corporate accounts"
        />
      </div>

      {/* Adjustment Modal */}
      {showAdjustmentModal && (
        <div 
          className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 overflow-y-auto p-2 sm:p-4 overscroll-contain"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowAdjustmentModal(null);
          }}
        >
          <div className="min-h-full flex items-center justify-center py-2 sm:py-6">
            <motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              className="bg-zinc-900 border border-zinc-800 rounded-2xl sm:rounded-3xl w-full max-w-md max-h-[85vh] sm:max-h-[90vh] overflow-hidden flex flex-col shadow-2xl min-h-0 relative my-auto"
            >
              <div className="p-6 border-b border-zinc-800 shrink-0 bg-zinc-900 sticky top-0 z-10">
                <h2 className="text-xl font-bold text-zinc-50">Manual Adjustment</h2>
                <p className="text-sm text-zinc-500">{showAdjustmentModal.name}</p>
              </div>
              <form onSubmit={handleManualAdjustment} className="flex flex-col flex-1 min-h-0 overflow-hidden">
                <div className="p-6 space-y-4 flex-1 overflow-y-auto min-h-0 overscroll-contain">
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Adjustment Type</label>
                    <select
                      value={adjustmentData.type}
                      onChange={(e) => setAdjustmentData({ ...adjustmentData, type: e.target.value as any })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    >
                      <option value="credit">Payment / Credit (-)</option>
                      <option value="debit">Charge / Debit (+)</option>
                    </select>
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Amount ({currency})</label>
                    <input
                      required
                      type="number"
                      min="0.01"
                      step="0.01"
                      value={adjustmentData.amount}
                      onChange={(e) => setAdjustmentData({ ...adjustmentData, amount: Number(e.target.value) })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    />
                  </div>
                </div>
                {adjustmentData.type === 'credit' && (
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-zinc-500 uppercase">Payment Method</label>
                    <select
                      value={adjustmentData.paymentMethod}
                      onChange={(e) => setAdjustmentData({ ...adjustmentData, paymentMethod: e.target.value as any })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    >
                      <option value="cash">Cash</option>
                      <option value="card">Card</option>
                      <option value="transfer">Bank Transfer</option>
                    </select>
                  </div>
                )}
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Description / Reason</label>
                  <textarea
                    required
                    value={adjustmentData.description}
                    onChange={(e) => setAdjustmentData({ ...adjustmentData, description: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50 h-20 resize-none"
                    placeholder="e.g. Monthly settlement, Service charge adjustment..."
                  />
                </div>
              </div>
              <div className="p-6 bg-zinc-950 border-t border-zinc-800 flex gap-3 shrink-0 sticky bottom-0 z-10">
                <button
                  type="button"
                  onClick={() => setShowAdjustmentModal(null)}
                  className="flex-1 px-4 py-2 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="flex-1 px-4 py-2 bg-emerald-500 text-white rounded-xl font-bold hover:bg-emerald-600 transition-all active:scale-95"
                >
                  Apply Adjustment
                </button>
              </div>
            </form>
          </motion.div>
          </div>
        </div>
      )}

      {/* Bulk Settle Debt Modal */}
      {showBulkSettleModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4 print:p-0 print:bg-transparent print:backdrop-blur-none print:static">
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-4xl overflow-hidden shadow-2xl print:max-h-none print:overflow-visible print:w-full print:border-none print:bg-transparent print:rounded-none"
          >
            {bulkSettleReceipt ? (
              /* Receipt View (Invoice) */
              <div>
                <style>{`
                  @media print {
                    body * {
                      visibility: hidden;
                    }
                    #bulk-settle-invoice, #bulk-settle-invoice * {
                      visibility: visible;
                    }
                    #bulk-settle-invoice {
                      position: absolute;
                      left: 0;
                      top: 0;
                      width: 100%;
                      background: white !important;
                      color: black !important;
                      padding: 24px !important;
                    }
                    .no-print {
                      display: none !important;
                    }
                  }
                `}</style>
                <div className="p-6 border-b border-zinc-800 flex items-center justify-between bg-zinc-950 no-print">
                  <div>
                    <h2 className="text-xl font-bold text-zinc-50">Settlement Successful</h2>
                    <p className="text-sm text-zinc-500">Unified corporate debt clearance processed and invoice generated.</p>
                  </div>
                  <button 
                    onClick={() => {
                      setShowBulkSettleModal(false);
                      setBulkSettleReceipt(null);
                    }}
                    className="text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 p-1 rounded-full transition-all"
                  >
                    <XCircle size={24} />
                  </button>
                </div>

                <div className="p-8 max-h-[70vh] overflow-y-auto bg-zinc-900">
                  {/* Printable Invoice Container */}
                  <div id="bulk-settle-invoice" className="bg-white text-zinc-900 p-8 rounded-2xl border border-zinc-200 shadow-sm font-sans">
                    <div className="flex flex-col sm:flex-row justify-between items-start gap-6 pb-6 border-b border-zinc-200">
                      <div>
                        <div className="flex items-center gap-2 mb-2">
                          <Building2 size={28} className="text-emerald-600" />
                          <span className="text-xl font-extrabold uppercase tracking-wider text-zinc-950">
                            {hotel.name}
                          </span>
                        </div>
                        <div className="text-xs text-zinc-500 space-y-0.5">
                          {hotel.branding?.address && <p>{hotel.branding.address}</p>}
                          {hotel.branding?.phone && <p>Tel: {hotel.branding.phone}</p>}
                          {hotel.branding?.email && <p>Email: {hotel.branding.email}</p>}
                          {hotel.branding?.website && <p>Web: {hotel.branding.website}</p>}
                        </div>
                      </div>
                      <div className="text-left sm:text-right">
                        <span className="inline-flex px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-200 mb-3 uppercase tracking-wider">
                          PAID & CLEARED
                        </span>
                        <h1 className="text-lg font-bold text-zinc-950 uppercase tracking-tight">Unified Settle Receipt</h1>
                        <p className="text-sm font-semibold text-zinc-600 mt-1">Invoice: {bulkSettleReceipt.invoiceNumber}</p>
                        <p className="text-xs text-zinc-500 mt-0.5">Date: {bulkSettleReceipt.date}</p>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6 py-6 border-b border-zinc-200 text-xs">
                      <div>
                        <h3 className="text-[10px] font-bold text-zinc-400 uppercase tracking-widest mb-2">Settlement Summary</h3>
                        <p className="font-semibold text-zinc-800">Prepared For: Multiple Selected Corporate Accounts</p>
                        <p className="text-zinc-600 mt-1">Processed By: {bulkSettleReceipt.processedBy}</p>
                      </div>
                      <div>
                        <h3 className="text-[10px] font-bold text-zinc-400 uppercase tracking-widest mb-2">Payment Metadata</h3>
                        <p className="font-semibold text-zinc-800">Method: <span className="uppercase">{bulkSettleReceipt.paymentMethod}</span></p>
                        <p className="text-zinc-600 mt-1">Ref / Description: {bulkSettleReceipt.description}</p>
                      </div>
                    </div>

                    <div className="py-6">
                      <h3 className="text-xs font-bold text-zinc-950 uppercase tracking-wider mb-3">Settlement Ledger Details</h3>
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="border-b border-zinc-300 text-zinc-500 font-bold uppercase tracking-wider">
                            <th className="py-2.5">Corporate Account</th>
                            <th className="py-2.5 text-right">Original Debt</th>
                            <th className="py-2.5 text-right">Amount Settled</th>
                            <th className="py-2.5 text-right">Remaining Balance</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-200 text-zinc-800">
                          {bulkSettleReceipt.settlements.map((item, index) => (
                            <tr key={index}>
                              <td className="py-3 font-semibold text-zinc-900">{item.accountName}</td>
                              <td className="py-3 text-right text-zinc-600">{formatCurrency(item.originalBalance, currency, exchangeRate)}</td>
                              <td className="py-3 text-right text-emerald-600 font-bold">-{formatCurrency(item.settledAmount, currency, exchangeRate)}</td>
                              <td className="py-3 text-right text-zinc-900 font-semibold">{formatCurrency(item.remainingBalance, currency, exchangeRate)}</td>
                            </tr>
                          ))}
                        </tbody>
                        <tfoot>
                          <tr className="border-t-2 border-zinc-300 font-extrabold text-sm text-zinc-950">
                            <td colSpan={2} className="py-4 text-left uppercase tracking-wider">Total Settled</td>
                            <td colSpan={2} className="py-4 text-right text-emerald-600">
                              {formatCurrency(bulkSettleReceipt.totalSettled, currency, exchangeRate)}
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>

                    <div className="pt-6 border-t border-zinc-200 text-[10px] text-zinc-400 text-center uppercase tracking-widest">
                      Thank you for your business. Certified Unified corporate ledger update complete.
                    </div>
                  </div>
                </div>

                <div className="p-6 bg-zinc-950 border-t border-zinc-800 flex gap-3 justify-end no-print">
                  <button
                    onClick={() => {
                      setShowBulkSettleModal(false);
                      setBulkSettleReceipt(null);
                    }}
                    className="px-6 py-2.5 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-colors"
                  >
                    Close
                  </button>
                  <button
                    onClick={() => {
                      printDocument(document.getElementById('bulk-settle-invoice'), {
                        title: `Corporate-Settlement-Invoice-${bulkSettleReceipt.invoiceNumber}`,
                        pageSize: 'A4 portrait',
                        pageMargin: '8mm'
                      });
                    }}
                    className="px-6 py-2.5 bg-emerald-500 text-black rounded-xl font-bold hover:bg-emerald-400 transition-all active:scale-95 flex items-center gap-2"
                  >
                    <Printer size={18} />
                    Print Invoice
                  </button>
                </div>
              </div>
            ) : (
              /* Configuration View */
              <form onSubmit={handleBulkSettle}>
                <div className="p-6 border-b border-zinc-800 flex items-center justify-between bg-zinc-950">
                  <div>
                    <h2 className="text-xl font-bold text-zinc-50">Bulk Settle Debt</h2>
                    <p className="text-xs text-zinc-500 mt-0.5">Settle outstanding balances for {bulkSettleAccounts.length} selected accounts simultaneously.</p>
                  </div>
                  <button 
                    type="button"
                    onClick={() => setShowBulkSettleModal(false)}
                    className="text-zinc-500 hover:text-zinc-50"
                  >
                    <XCircle size={22} />
                  </button>
                </div>

                <div className="p-6 space-y-6 max-h-[60vh] overflow-y-auto bg-zinc-900/40">
                  {/* List of Accounts with Inputs */}
                  <div className="space-y-3">
                    <h3 className="text-xs font-bold text-zinc-400 uppercase tracking-widest">Selected Corporate Accounts</h3>
                    <div className="border border-zinc-800 rounded-2xl overflow-hidden divide-y divide-zinc-800">
                      {bulkSettleAccounts.map((account, index) => (
                        <div key={account.accountId} className="p-4 bg-zinc-950/60 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                          <div className="space-y-1">
                            <div className="text-sm font-bold text-zinc-50">{account.accountName}</div>
                            <div className="text-xs text-red-400 font-semibold">
                              Outstanding Debt: {formatCurrency(account.currentBalance, currency, exchangeRate)}
                            </div>
                          </div>
                          <div className="flex items-center gap-3">
                            <div className="relative">
                              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500 text-xs font-bold">{currency}</span>
                              <input
                                type="number"
                                required
                                min="0"
                                step="0.01"
                                max={account.currentBalance}
                                value={account.paymentAmount}
                                onChange={(e) => {
                                  const val = Math.min(account.currentBalance, Math.max(0, Number(e.target.value)));
                                  setBulkSettleAccounts(prev => prev.map((a, idx) => idx === index ? { ...a, paymentAmount: val } : a));
                                }}
                                className="bg-zinc-900 border border-zinc-800 rounded-xl pl-10 pr-4 py-2 text-sm text-zinc-50 w-40 font-mono text-right focus:outline-none focus:border-emerald-500"
                              />
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                setBulkSettleAccounts(prev => prev.map((a, idx) => idx === index ? { ...a, paymentAmount: a.currentBalance } : a));
                              }}
                              className="text-[10px] uppercase font-bold text-emerald-500 hover:text-emerald-400 px-2 py-1 bg-emerald-500/10 rounded-lg border border-emerald-500/20"
                            >
                              Settle Full
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                const remaining = bulkSettleAccounts.filter((_, idx) => idx !== index);
                                setBulkSettleAccounts(remaining);
                                setSelectedAccountIds(remaining.map(a => a.accountId));
                                if (remaining.length === 0) {
                                  setShowBulkSettleModal(false);
                                }
                              }}
                              className="text-zinc-500 hover:text-red-500 p-1"
                              title="Remove"
                            >
                              <XCircle size={18} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Payment Details Section */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    <div className="space-y-2">
                      <label className="text-xs font-bold text-zinc-400 uppercase tracking-wider">Payment Method</label>
                      <select
                        value={bulkPaymentMethod}
                        onChange={(e) => setBulkPaymentMethod(e.target.value as any)}
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2.5 text-zinc-50 focus:outline-none focus:border-emerald-500/50 text-sm"
                      >
                        <option value="transfer">Bank Transfer</option>
                        <option value="card">Card</option>
                        <option value="cash">Cash</option>
                        <option value="cheque">Cheque</option>
                        <option value="other">Other / Corporate Offset</option>
                      </select>
                    </div>

                    <div className="space-y-2">
                      <label className="text-xs font-bold text-zinc-400 uppercase tracking-wider">Reference / Settle Description</label>
                      <input
                        type="text"
                        required
                        value={bulkDescription}
                        onChange={(e) => setBulkDescription(e.target.value)}
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2.5 text-zinc-50 focus:outline-none focus:border-emerald-500/50 text-sm"
                        placeholder="e.g. Unified Invoice Clearing Q2"
                      />
                    </div>
                  </div>

                  {/* Pricing Overview Summary Card */}
                  <div className="p-4 bg-zinc-950 border border-zinc-800 rounded-2xl flex flex-col sm:flex-row items-center justify-between gap-4">
                    <div className="text-center sm:text-left space-y-1">
                      <div className="text-xs text-zinc-500 font-bold uppercase tracking-widest">Total Outstanding selected</div>
                      <div className="text-lg font-bold text-zinc-400">
                        {formatCurrency(bulkSettleAccounts.reduce((acc, a) => acc + a.currentBalance, 0), currency, exchangeRate)}
                      </div>
                    </div>
                    <div className="h-px sm:h-8 w-full sm:w-px bg-zinc-800" />
                    <div className="text-center sm:text-right space-y-1">
                      <div className="text-xs text-emerald-400 font-bold uppercase tracking-widest">Total Settle Amount</div>
                      <div className="text-2xl font-black text-emerald-400">
                        {formatCurrency(bulkSettleAccounts.reduce((acc, a) => acc + a.paymentAmount, 0), currency, exchangeRate)}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="p-6 bg-zinc-950 border-t border-zinc-800 flex gap-3">
                  <button
                    type="button"
                    onClick={() => setShowBulkSettleModal(false)}
                    className="flex-1 px-4 py-2.5 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-colors text-sm"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={loading || bulkSettleAccounts.reduce((acc, a) => acc + a.paymentAmount, 0) <= 0}
                    className="flex-1 px-4 py-2.5 bg-emerald-500 disabled:opacity-50 text-black rounded-xl font-bold hover:bg-emerald-400 transition-all active:scale-95 flex items-center justify-center gap-2 text-sm"
                  >
                    {loading ? <RefreshCw size={18} className="animate-spin" /> : <CreditCard size={18} />}
                    Confirm Settlement ({formatCurrency(bulkSettleAccounts.reduce((acc, a) => acc + a.paymentAmount, 0), currency, exchangeRate)})
                  </button>
                </div>
              </form>
            )}
          </motion.div>
        </div>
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
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              className="bg-zinc-900 border border-zinc-800 rounded-2xl sm:rounded-3xl w-full max-w-2xl max-h-[85vh] sm:max-h-[90vh] overflow-hidden flex flex-col shadow-2xl min-h-0 relative my-auto"
            >
              <div className="p-6 border-b border-zinc-800 flex items-center justify-between shrink-0 bg-zinc-900 sticky top-0 z-10">
                <div>
                  <h2 className="text-xl font-bold text-zinc-50">{editingAccount ? 'Edit City Ledger Account' : 'Add City Ledger Account'}</h2>
                  {!editingAccount && (
                    <p className="text-xs text-amber-400 mt-0.5">New accounts start in Pending Approval status until explicitly approved by authorized management.</p>
                  )}
                </div>
                <button onClick={() => setShowAddModal(false)} className="text-zinc-500 hover:text-zinc-50">
                  <X size={20} />
                </button>
              </div>
              <form onSubmit={handleSaveAccount} className="flex flex-col flex-1 min-h-0 overflow-hidden">
                <div className="p-6 grid grid-cols-1 md:grid-cols-2 gap-5 flex-1 overflow-y-auto min-h-0 overscroll-contain">
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Account Category</label>
                  <select
                    value={newAccount.accountType}
                    onChange={(e) => setNewAccount({ ...newAccount, accountType: e.target.value as CityLedgerAccountType })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  >
                    {(Object.keys(CITY_LEDGER_ACCOUNT_TYPE_LABELS) as CityLedgerAccountType[]).map(t => (
                      <option key={t} value={t}>{CITY_LEDGER_ACCOUNT_TYPE_LABELS[t]}</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Account Reference Code (Optional)</label>
                  <input
                    type="text"
                    value={newAccount.accountReference}
                    onChange={(e) => setNewAccount({ ...newAccount, accountReference: e.target.value })}
                    placeholder="Auto-generated if left blank"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50 font-mono text-sm"
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Account / Organisation Name</label>
                  <input
                    required
                    type="text"
                    value={newAccount.name}
                    onChange={(e) => setNewAccount({ ...newAccount, name: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Contact Person</label>
                  <input
                    required
                    type="text"
                    value={newAccount.contactPerson}
                    onChange={(e) => setNewAccount({ ...newAccount, contactPerson: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Email</label>
                  <input
                    required
                    type="email"
                    value={newAccount.email}
                    onChange={(e) => setNewAccount({ ...newAccount, email: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Phone</label>
                  <input
                    required
                    type="tel"
                    value={newAccount.phone}
                    onChange={(e) => setNewAccount({ ...newAccount, phone: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Tax ID / Registration</label>
                  <input
                    type="text"
                    value={newAccount.taxId}
                    onChange={(e) => setNewAccount({ ...newAccount, taxId: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Credit Limit ({currency})</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={newAccount.creditLimit}
                    onChange={(e) => setNewAccount({ ...newAccount, creditLimit: Number(e.target.value) })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Payment Terms / Settlement Window</label>
                  <select
                    value={newAccount.paymentTerms}
                    onChange={(e) => {
                      const opt = CITY_LEDGER_PAYMENT_TERM_OPTIONS.find(o => o.terms === e.target.value);
                      setNewAccount({
                        ...newAccount,
                        paymentTerms: e.target.value,
                        settlementDays: opt ? opt.days : newAccount.settlementDays,
                      });
                    }}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  >
                    {CITY_LEDGER_PAYMENT_TERM_OPTIONS.map(opt => (
                      <option key={opt.terms} value={opt.terms}>{opt.label}</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Billing Cycle</label>
                  <select
                    value={newAccount.billingCycle}
                    onChange={(e) => setNewAccount({ ...newAccount, billingCycle: e.target.value as any })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  >
                    <option value="daily">Daily</option>
                    <option value="weekly">Weekly</option>
                    <option value="monthly">Monthly</option>
                    <option value="quarterly">Quarterly</option>
                    <option value="yearly">Yearly</option>
                  </select>
                </div>
                <div className="space-y-2 md:col-span-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Billing / Office Address</label>
                  <textarea
                    value={newAccount.address}
                    onChange={(e) => setNewAccount({ ...newAccount, address: e.target.value, billingAddress: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50 h-20 resize-none"
                  />
                </div>
                <div className="space-y-2 md:col-span-2">
                  <label className="text-xs font-bold text-zinc-500 uppercase">Credit Notes / Billing Instructions</label>
                  <input
                    type="text"
                    value={newAccount.notes}
                    onChange={(e) => setNewAccount({ ...newAccount, notes: e.target.value })}
                    placeholder="e.g. Requires LPO reference on invoices, monthly consolidated billing"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  />
                </div>
              </div>
              <div className="p-6 bg-zinc-950 border-t border-zinc-800 flex gap-3 shrink-0 sticky bottom-0 z-10">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="flex-1 px-4 py-2 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="flex-1 px-4 py-2 bg-emerald-500 text-white rounded-xl font-bold hover:bg-emerald-600 transition-all active:scale-95"
                >
                  Save Account
                </button>
              </div>
            </form>
          </motion.div>
          </div>
        </div>
      )}

      {/* Account Lifecycle Status Modal (Approve / Suspend / Reactivate / Close) */}
      {statusActionModal && (
        <div
          className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setStatusActionModal(null);
          }}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-md overflow-hidden shadow-2xl"
          >
            <div className="p-6 border-b border-zinc-800">
              <h3 className="text-lg font-bold text-zinc-50">
                {statusActionModal.targetStatus === 'active'
                  ? getEffectiveAccountStatus(statusActionModal.account) === 'pending'
                    ? 'Approve & Activate City Ledger Account'
                    : 'Reactivate City Ledger Account'
                  : statusActionModal.targetStatus === 'suspended'
                  ? 'Suspend City Ledger Account'
                  : 'Close City Ledger Account'}
              </h3>
              <p className="text-xs text-zinc-400 mt-1">
                {statusActionModal.account.name} ({statusActionModal.account.accountReference || statusActionModal.account.id.slice(-6).toUpperCase()})
              </p>
            </div>
            <form onSubmit={handleConfirmStatusAction} className="p-6 space-y-4">
              {statusActionModal.targetStatus === 'closed' && (statusActionModal.account.currentBalance || 0) > 0.01 && (
                <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-400">
                  This account still has an outstanding balance of{' '}
                  <strong>{formatCurrency(statusActionModal.account.currentBalance, currency, exchangeRate)}</strong>. Settle or suspend it before closing.
                </div>
              )}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-zinc-400 uppercase">Audit Reason / Justification</label>
                <textarea
                  required={statusActionModal.targetStatus !== 'active'}
                  value={statusActionReason}
                  onChange={(e) => setStatusActionReason(e.target.value)}
                  rows={3}
                  placeholder="Enter reason recorded in immutable City Ledger audit trail..."
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2.5 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500 resize-none"
                />
              </div>
              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setStatusActionModal(null)}
                  className="flex-1 py-2.5 bg-zinc-800 text-zinc-300 rounded-xl font-bold text-sm hover:bg-zinc-700"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={statusActionSaving}
                  className={cn(
                    'flex-1 py-2.5 rounded-xl font-bold text-sm transition-all disabled:opacity-50',
                    statusActionModal.targetStatus === 'active'
                      ? 'bg-emerald-500 text-black hover:bg-emerald-400'
                      : statusActionModal.targetStatus === 'suspended'
                      ? 'bg-amber-500 text-black hover:bg-amber-400'
                      : 'bg-red-500 text-white hover:bg-red-400'
                  )}
                >
                  {statusActionSaving ? 'Processing...' : 'Confirm Action'}
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}

      {/* Rates Modal */}
      {showRatesModal && (
        <div 
          className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 overflow-y-auto p-2 sm:p-4 overscroll-contain"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowRatesModal(null);
          }}
        >
          <div className="min-h-full flex items-center justify-center py-2 sm:py-6">
            <motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              className="bg-zinc-900 border border-zinc-800 rounded-2xl sm:rounded-3xl w-full max-w-4xl max-h-[85vh] sm:max-h-[90vh] overflow-hidden flex flex-col shadow-2xl min-h-0 relative my-auto"
            >
              <div className="p-6 border-b border-zinc-800 flex items-center justify-between shrink-0 bg-zinc-900 sticky top-0 z-10">
                <div>
                  <h2 className="text-xl font-bold text-zinc-50">Negotiated Rates</h2>
                  <p className="text-sm text-zinc-500">{showRatesModal.name}</p>
                </div>
                <button onClick={() => setShowRatesModal(null)} className="text-zinc-500 hover:text-zinc-50">
                  <X size={24} />
                </button>
              </div>
              
              <div className="grid grid-cols-1 lg:grid-cols-3 flex-1 overflow-y-auto min-h-0 overscroll-contain">
              {/* Add Rate Form */}
              {hasPermission() ? (
                <div className="p-6 border-r border-zinc-800 bg-zinc-950/50">
                  <h3 className="text-sm font-bold text-zinc-50 mb-4 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Plus size={16} className="text-emerald-500" />
                      {editingRate ? 'Edit Rate' : 'Add New Rate'}
                    </div>
                    {editingRate && (
                      <button 
                        type="button"
                        onClick={() => {
                          setEditingRate(null);
                          setNewRate({
                            roomType: '',
                            rate: 0,
                            currency: 'NGN',
                            startDate: format(new Date(), 'yyyy-MM-dd'),
                            endDate: format(new Date(Date.now() + 31536000000), 'yyyy-MM-dd'),
                            discountType: 'fixed',
                            discountValue: 0,
                            conditions: ''
                          });
                        }}
                        className="text-[10px] text-zinc-500 hover:text-zinc-50"
                      >
                        Cancel
                      </button>
                    )}
                  </h3>
                  <form onSubmit={handleSaveRate} className="space-y-4">
                    <div className="space-y-1">
                      <label className="text-[10px] font-bold text-zinc-500 uppercase">Room Type</label>
                      <select
                        required
                        value={newRate.roomType}
                        onChange={(e) => {
                          const typeName = e.target.value;
                          const selectedType = roomTypes.find(t => t.name === typeName);
                          setNewRate({ 
                            ...newRate, 
                            roomType: typeName,
                            rate: selectedType ? selectedType.basePrice : newRate.rate
                          });
                        }}
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      >
                        <option value="">Select Type</option>
                        {availableRoomTypes.map(type => (
                          <option key={type} value={type}>{type}</option>
                        ))}
                      </select>
                      {newRate.roomType && (
                        <div className="text-[10px] text-zinc-500 mt-1">
                          Base Price: {formatCurrency(roomTypes.find(t => t.name === newRate.roomType)?.basePrice || 0, currency, exchangeRate)}
                        </div>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <label className="text-[10px] font-bold text-zinc-500 uppercase">Discount Type</label>
                        <select
                          value={newRate.discountType}
                          onChange={(e) => setNewRate({ ...newRate, discountType: e.target.value as any })}
                          className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                        >
                          <option value="fixed">Fixed Amount</option>
                          <option value="percentage">Percentage (%)</option>
                        </select>
                      </div>
                      <div className="space-y-1">
                        <label className="text-[10px] font-bold text-zinc-500 uppercase">Discount Value</label>
                        <div className="flex gap-2">
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={newRate.discountValue}
                            onChange={(e) => setNewRate({ ...newRate, discountValue: Number(e.target.value) })}
                            className="flex-1 bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                            placeholder="0"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              const selectedType = roomTypes.find(t => t.name === newRate.roomType);
                              if (!selectedType) {
                                toast.error('Please select a room type first');
                                return;
                              }
                              let calculatedRate = selectedType.basePrice;
                              if (newRate.discountType === 'percentage') {
                                calculatedRate = selectedType.basePrice * (1 - newRate.discountValue / 100);
                              } else {
                                calculatedRate = Math.max(0, selectedType.basePrice - newRate.discountValue);
                              }
                              setNewRate({ ...newRate, rate: round2(calculatedRate) });
                              toast.success('Discount applied to base price');
                            }}
                            className="px-3 bg-emerald-500/10 text-emerald-500 hover:bg-emerald-500 hover:text-black rounded-lg text-[10px] font-bold transition-all border border-emerald-500/20"
                            title="Apply Discount to Base Price"
                          >
                            Apply
                          </button>
                        </div>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <label className="text-[10px] font-bold text-zinc-500 uppercase">Negotiated Rate</label>
                        <input
                          required
                          type="number"
                          min="0"
                          step="0.01"
                          value={newRate.rate}
                          onChange={(e) => setNewRate({ ...newRate, rate: Number(e.target.value) })}
                          className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[10px] font-bold text-zinc-500 uppercase">Currency</label>
                        <select
                          value={newRate.currency}
                          onChange={(e) => setNewRate({ ...newRate, currency: e.target.value as any })}
                          className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                        >
                          <option value="NGN">₦ (NGN)</option>
                          <option value="USD">$ (USD)</option>
                        </select>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <label className="text-[10px] font-bold text-zinc-500 uppercase">Start Date</label>
                        <div className="relative">
                          <input
                            required
                            type="date"
                            value={newRate.startDate}
                            onChange={(e) => setNewRate({ ...newRate, startDate: e.target.value })}
                            className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50 appearance-none"
                           
                          />
                          <Calendar className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500 pointer-events-none" size={16} />
                        </div>
                      </div>
                      <div className="space-y-1">
                        <label className="text-[10px] font-bold text-zinc-500 uppercase">End Date</label>
                        <div className="relative">
                          <input
                            required
                            type="date"
                            value={newRate.endDate}
                            onChange={(e) => setNewRate({ ...newRate, endDate: e.target.value })}
                            className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50 appearance-none"
                           
                          />
                          <Calendar className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500 pointer-events-none" size={16} />
                        </div>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <label className="text-[10px] font-bold text-zinc-500 uppercase">Conditions (Optional)</label>
                      <textarea
                        value={newRate.conditions}
                        onChange={(e) => setNewRate({ ...newRate, conditions: e.target.value })}
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50 h-16 resize-none"
                      />
                    </div>
                    <button
                      type="submit"
                      className="w-full py-2 bg-emerald-500 text-black font-bold rounded-lg hover:bg-emerald-400 transition-all active:scale-95 text-sm"
                    >
                      {editingRate ? 'Update Rate' : 'Add Rate'}
                    </button>
                  </form>
                </div>
              ) : (
                <div className="p-6 border-r border-zinc-800 bg-zinc-950/50 flex flex-col items-center justify-center text-center">
                  <Lock size={32} className="text-zinc-700 mb-2" />
                  <p className="text-xs text-zinc-500">You don't have permission to manage rates.</p>
                </div>
              )}

              {/* Rates List */}
              <div className="lg:col-span-2 p-6 max-h-[60vh] overflow-y-auto">
                <div className="space-y-4">
                  {rates.length === 0 ? (
                    <div className="text-center py-12 text-zinc-500">
                      <Tag size={48} className="mx-auto mb-4 opacity-20" />
                      <p>No negotiated rates found for this account.</p>
                    </div>
                  ) : (
                    rates.slice((ratesPage - 1) * ratesPageSize, ratesPage * ratesPageSize).map(rate => {
                      const isActive = new Date() >= new Date(rate.startDate) && new Date() <= new Date(rate.endDate);
                      return (
                        <div key={rate.id} className="bg-zinc-950 border border-zinc-800 p-4 rounded-2xl flex items-center justify-between group">
                          <div className="flex items-center gap-4">
                            <div className={cn(
                              "w-10 h-10 rounded-xl flex items-center justify-center",
                              isActive ? "bg-emerald-500/10 text-emerald-500" : "bg-zinc-800 text-zinc-500"
                            )}>
                              <DollarSign size={20} />
                            </div>
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="text-sm font-bold text-zinc-50">{rate.roomType}</span>
                                <span className={cn(
                                  "px-1.5 py-0.5 rounded text-[8px] font-bold uppercase",
                                  isActive ? "bg-emerald-500/20 text-emerald-500" : "bg-zinc-800 text-zinc-500"
                                )}>
                                  {isActive ? 'Active' : 'Inactive'}
                                </span>
                              </div>
                              <div className="text-lg font-bold text-zinc-50">
                                {rate.currency === 'NGN' ? '₦' : '$'}{rate.rate.toLocaleString()}
                                {rate.discountValue > 0 && (
                                  <span className="text-[10px] text-emerald-500 ml-2">
                                    (-{rate.discountType === 'percentage' ? `${rate.discountValue}%` : formatCurrency(rate.discountValue, rate.currency, exchangeRate)})
                                  </span>
                                )}
                                {rate.currency !== currency && (
                                  <span className="text-[10px] text-zinc-500 ml-2">
                                    ≈ {formatCurrency(rate.currency === 'NGN' ? rate.rate / exchangeRate : rate.rate * exchangeRate, currency, exchangeRate)}
                                  </span>
                                )}
                              </div>
                              <div className="text-[10px] text-zinc-500 flex items-center gap-1">
                                <Calendar size={10} />
                                {safeFormatDate(rate.startDate, 'MMM d, yyyy')} - {safeFormatDate(rate.endDate, 'MMM d, yyyy')}
                              </div>
                              {rate.conditions && (
                                <div className="mt-2 p-2 bg-zinc-900/50 rounded-lg border border-zinc-800/50">
                                  <div className="text-[9px] font-bold text-zinc-500 uppercase mb-1 flex items-center gap-1">
                                    <FileText size={10} />
                                    Conditions
                                  </div>
                                  <p className="text-[10px] text-zinc-400 leading-relaxed italic">
                                    "{rate.conditions}"
                                  </p>
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                            {hasPermission() && (
                              <>
                                <button 
                                  onClick={() => {
                                    setEditingRate(rate);
                                    setNewRate({
                                      roomType: rate.roomType,
                                      rate: rate.rate,
                                      currency: rate.currency,
                                      startDate: rate.startDate,
                                      endDate: rate.endDate,
                                      discountType: rate.discountType || 'fixed',
                                      discountValue: rate.discountValue || 0,
                                      conditions: rate.conditions || ''
                                    });
                                  }}
                                  className="p-2 text-zinc-400 hover:text-emerald-500 hover:bg-emerald-500/10 rounded-lg transition-all"
                                >
                                  <Edit2 size={16} />
                                </button>
                                <button 
                                  onClick={() => setConfirmDeleteRate(rate.id)}
                                  className="p-2 text-zinc-500 hover:text-red-500 hover:bg-red-500/10 rounded-lg transition-all"
                                >
                                  <Trash2 size={16} />
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
                {rates.length > ratesPageSize && (
                  <Pagination
                    compact
                    currentPage={ratesPage}
                    totalItems={rates.length}
                    pageSize={ratesPageSize}
                    onPageChange={setRatesPage}
                    onPageSizeChange={setRatesPageSize}
                    pageSizeOptions={[6, 12, 24]}
                    itemLabel="rates"
                    className="mt-4 rounded-xl border border-zinc-800"
                  />
                )}
              </div>
            </div>
          </motion.div>
          </div>
        </div>
      )}

      {/* Corporate Folio Modal */}
      {showFolioModal && (
        <CorporateFolio 
          account={showFolioModal} 
          onClose={() => setShowFolioModal(null)} 
        />
      )}

      <ConfirmModal
        isOpen={!!confirmDeleteRate}
        title="Delete Negotiated Rate"
        message="Are you sure you want to delete this negotiated rate?"
        onConfirm={() => confirmDeleteRate && deleteRate(confirmDeleteRate)}
        onCancel={() => setConfirmDeleteRate(null)}
        confirmText="Delete"
        type="danger"
      />

      <ConfirmModal
        isOpen={!!confirmDeleteAccount}
        title="Delete Corporate Account"
        message="Are you sure you want to delete this corporate account? This action cannot be undone."
        onConfirm={() => confirmDeleteAccount && deleteAccount(confirmDeleteAccount)}
        onCancel={() => setConfirmDeleteAccount(null)}
        confirmText="Delete"
        type="danger"
      />
    </div>
  );
}
