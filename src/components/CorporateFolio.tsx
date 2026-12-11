import React, { useEffect, useState } from 'react';
import { collection, query, where, onSnapshot, orderBy, doc, getDocs } from 'firebase/firestore';
import { db, handleFirestoreError } from '../firebase';
import { database } from '../utils/database';
import { useAuth } from '../contexts/AuthContext';
import { CorporateAccount, LedgerEntry, OperationType, Reservation, CityLedgerInvoice } from '../types';
import { ReceiptGenerator } from './ReceiptGenerator';
import { printDocument } from '../utils/printUtils';
import {
  CorporateFolioInvoicesPanel,
  CorporateFolioStatementPanel,
  CorporateFolioAuditTrailPanel,
  CityLedgerAgeingAndReconciliationPanel,
} from './CityLedgerPanels';
import { subscribeCityLedgerInvoices } from '../services/cityLedgerService';
import {
  CITY_LEDGER_ACCOUNT_STATUS_LABELS,
  CITY_LEDGER_ACCOUNT_TYPE_LABELS,
  getEffectiveAccountStatus,
  getEffectiveAccountType,
  resolveAccountSettlementDays,
} from '../services/cityLedgerCore';
import { 
  Receipt, 
  Building2, 
  Calendar, 
  DollarSign,
  Clock,
  XCircle,
  Printer,
  Download,
  FileText,
  Plus,
  ArrowRightLeft,
  Banknote,
  PlusCircle,
  Trash2
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { cn, formatCurrency, escapeCsvCell, downloadCsvContent } from '../utils';
import { format } from 'date-fns';
import { safeFormatDate, parseTimestampToDate } from '../utils/dateUtils';
import { increment, updateDoc, addDoc } from 'firebase/firestore';
import { toast } from 'sonner';
import { transferCorporateBalance, reconcileCorporateAccountBalance, settleLedger, postToLedger } from '../services/ledgerService';
import { notifyPlatformEvent } from '../services/transactionalEmailClient';
import { getReservationLiveBalance } from '../utils/billingEngine';
import { computeReservationTaxAwareDisplay } from '../utils/receiptStayReconciliation';
import { calculateCorporateUnpostedStayCharge } from '../utils/financialUtils';
import { Pagination } from './Pagination';

interface CorporateFolioProps {
  account: CorporateAccount;
  onClose: () => void;
  initialTab?: 'overview' | 'invoices' | 'statement' | 'ageing' | 'audit';
}

export function CorporateFolio({ account, onClose, initialTab = 'overview' }: CorporateFolioProps) {
  const { hotel, currency, exchangeRate, profile, customRoles } = useAuth();
  const [currentAccount, setCurrentAccount] = useState<CorporateAccount>(account);
  const [activeWorkspaceTab, setActiveWorkspaceTab] = useState<'overview' | 'invoices' | 'statement' | 'ageing' | 'audit'>(initialTab);
  const [cityLedgerInvoices, setCityLedgerInvoices] = useState<CityLedgerInvoice[]>([]);

  useEffect(() => {
    setCurrentAccount(account);
  }, [account]);

  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([]);
  const [individualReservations, setIndividualReservations] = useState<Reservation[]>([]);
  const [loading, setLoading] = useState(true);
  const [showReceipt, setShowReceipt] = useState(false);
  const [showSettlePayment, setShowSettlePayment] = useState(false);
  const [showPostCharge, setShowPostPostCharge] = useState(false);
  const [showTransferBalance, setShowTransferBalance] = useState(false);
  const [corporateAccounts, setCorporateAccounts] = useState<CorporateAccount[]>([]);
  const [transferData, setTransferData] = useState({ targetId: '', amount: 0, notes: '' });
  const [settleData, setSettleData] = useState({ 
    splits: [{ amount: 0, method: 'cash' }] as { amount: number; method: 'cash' | 'card' | 'transfer' }[], 
    notes: '' 
  });
  const [chargeData, setChargeData] = useState({ amount: 0, category: 'other', description: '' });
  const [isSaving, setIsSaving] = useState(false);
  const [resPage, setResPage] = useState(1);
  const [resPageSize, setResPageSize] = useState(5);
  const [ledgerPage, setLedgerPage] = useState(1);
  const [ledgerPageSize, setLedgerPageSize] = useState(10);

  useEffect(() => {
    if (!hotel?.id || !account.id) return;

    // Auto-reconcile balance from ledger to ensure accurate real-time debits, credits & deposits
    reconcileCorporateAccountBalance(hotel.id, account.id).catch(err => {
      console.warn('[CorporateFolio] Balance reconciliation notice:', err);
    });

    // Listen to account document for real-time updates
    const unsubAccount = onSnapshot(doc(db, 'hotels', hotel.id, 'corporate_accounts', account.id), (snap) => {
      if (snap.exists()) {
        setCurrentAccount({ id: snap.id, ...snap.data() } as CorporateAccount);
      }
    }, (err) => {
      console.warn("Corporate account snapshot error:", err);
    });

    // Listen to ledger entries for this corporate account
    const q = query(
      collection(db, 'hotels', hotel.id, 'ledger'),
      where('corporateId', '==', account.id)
    );

    const unsubLedger = onSnapshot(q, (snap) => {
      const entries = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as LedgerEntry));
      
      // Client-side sorting to avoid composite index
      const sortedEntries = [...entries].sort((a, b) => {
        const timeA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
        const timeB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
        return timeB - timeA; // desc
      });

      setLedgerEntries(sortedEntries);
      setLoading(false);
    }, (err) => {
      setLoading(false);
      console.warn("Corporate ledger snapshot warning:", err);
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/ledger`);
    });

    // Listen to individual reservations linked to this corporate account
    const qRes = query(
      collection(db, 'hotels', hotel.id, 'reservations'),
      where('corporateId', '==', account.id)
    );

    const unsubRes = onSnapshot(qRes, (snap) => {
      const allRes = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation));
      // Client-side filtering to avoid composite index
      setIndividualReservations(allRes.filter(r => r.status === 'checked_in'));
    }, (err) => {
      console.warn("Corporate reservations snapshot error:", err);
    });

    const unsubInvoices = subscribeCityLedgerInvoices(hotel.id, allInvoices => {
      setCityLedgerInvoices(allInvoices.filter(inv => inv.corporateId === account.id));
    });

    return () => {
      try { unsubAccount(); } catch (_) {}
      try { unsubLedger(); } catch (_) {}
      try { unsubRes(); } catch (_) {}
      try { unsubInvoices(); } catch (_) {}
    };
  }, [hotel?.id, account.id]);

  const resSyncKey = individualReservations
    .map(r => `${r.id}:${r.nights || 0}:${r.checkOut || ''}:${r.overstayNights || 0}:${r.status}`)
    .join('|');

  // Auto-reconcile corporate account whenever linked checked-in reservations update (e.g. stay extensions)
  useEffect(() => {
    if (!hotel?.id || !account?.id || !resSyncKey) return;
    reconcileCorporateAccountBalance(hotel.id, account.id).catch(err => {
      console.warn('[CorporateFolio] Stay update reconciliation notice:', err);
    });
  }, [hotel?.id, account?.id, resSyncKey]);

  useEffect(() => {
    if (!hotel?.id) return;
    const q = query(collection(db, 'hotels', hotel.id, 'corporate_accounts'));
    const unsub = onSnapshot(q, (snap) => {
      setCorporateAccounts(snap.docs
        .map(doc => ({ id: doc.id, ...doc.data() } as CorporateAccount))
        .filter(acc => acc.id !== account.id)
      );
    }, (err) => {
      console.warn("Corporate accounts list snapshot error:", err);
    });
    return () => {
      try { unsub(); } catch (_) {}
    };
  }, [hotel?.id, account.id]);

  const handleSettlePayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || !currentAccount?.id) return;

    try {
      setIsSaving(true);
      const totalAmount = settleData.splits.reduce((acc, s) => acc + s.amount, 0);

      if (totalAmount <= 0) {
        toast.error('Payment amount must be greater than zero');
        return;
      }

      // Query reservations linked to this corporate account to allocate payment to active debtors
      const qRes = query(
        collection(db, 'hotels', hotel.id, 'reservations'),
        where('corporateId', '==', currentAccount.id)
      );
      const resSnap = await getDocs(qRes);
      const owedByResId = new Map<string, number>();
      const debtorList = resSnap.docs
        .map(d => ({ id: d.id, ...d.data() } as Reservation))
        .filter(r => {
          const resLedger = ledgerEntries.filter(entry => entry.reservationId === r.id);
          const owed = hotel
            ? computeReservationTaxAwareDisplay(r, hotel, resLedger, { taxVisibilityField: 'showOnFolio' }).balance
            : getReservationLiveBalance(r, null, resLedger);
          owedByResId.set(r.id, Math.max(0, owed));
          return owed > 0.001;
        })
        .sort((a, b) => new Date(a.checkIn || 0).getTime() - new Date(b.checkIn || 0).getTime());

      const userCtx = {
        uid: profile.uid,
        email: profile.email || '',
        role: profile.role,
        displayName: profile.name || profile.displayName || profile.email
      };

      for (const split of settleData.splits) {
        if (split.amount <= 0) continue;
        let remainingSplit = split.amount;

        // Allocate across debtor reservations in FIFO order so folios, receipts, and kitchen orders are immediately updated
        for (const debtor of debtorList) {
          if (remainingSplit <= 0.001) break;
          const currentOwed = owedByResId.get(debtor.id) || 0;
          if (currentOwed <= 0.001) continue;

          const alloc = Math.min(remainingSplit, currentOwed);
          remainingSplit -= alloc;

          await settleLedger(
            hotel.id,
            debtor.guestId,
            debtor.id,
            alloc,
            split.method,
            profile.uid,
            currentAccount.id,
            undefined,
            undefined,
            userCtx,
            'Front Desk'
          );

          owedByResId.set(debtor.id, Math.max(0, currentOwed - alloc));
          if (debtor.ledgerBalance !== undefined) {
            debtor.ledgerBalance = Math.max(0, currentOwed - alloc);
          }
          if (debtor.paidAmount !== undefined) {
            debtor.paidAmount = (debtor.paidAmount || 0) + alloc;
          }
        }

        // If any remaining amount exceeds debtor reservations, post as general corporate credit
        if (remainingSplit > 0.001) {
          await postToLedger(
            hotel.id,
            '',
            'CORPORATE_SETTLEMENT',
            {
              amount: remainingSplit,
              type: 'credit',
              category: 'payment',
              description: settleData.notes || `Corporate Settlement: ${currentAccount.name} (${split.method})`,
              referenceId: currentAccount.id
            } as any,
            profile.uid,
            currentAccount.id,
            split.method,
            userCtx
          );
        }
      }

      await reconcileCorporateAccountBalance(hotel.id, currentAccount.id);

      toast.success('Payment settled successfully');
      try {
        const methods = Array.from(new Set(settleData.splits.filter(s => s.amount > 0).map(s => s.method))).join(', ');
        void notifyPlatformEvent({
          hotelId: hotel.id,
          eventType: 'corporate.payment_settled',
          corporateId: currentAccount.id,
          idempotencyKey: `corp-folio-settle:${hotel.id}:${currentAccount.id}:${Date.now()}`,
          metadata: {
            corporateName: currentAccount.name,
            amount: totalAmount,
            paymentMethod: methods || 'mixed',
            reference: settleData.notes || undefined,
          },
        });
      } catch {
        // Non-blocking email dispatch
      }
      setShowSettlePayment(false);
      setSettleData({ splits: [{ amount: 0, method: 'cash' }], notes: '' });
    } catch (err) {
      console.error("Settlement error:", err);
      toast.error('Failed to settle payment');
    } finally {
      setIsSaving(false);
    }
  };

  const handlePostCharge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || !currentAccount) return;

    try {
      setIsSaving(true);
      const timestamp = new Date().toISOString();

      // 1. Update account balance
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'corporate_accounts', currentAccount.id), {
        currentBalance: increment(chargeData.amount),
        totalDebits: increment(chargeData.amount)
      }, {
        hotelId: hotel.id,
        module: 'Corporate',
        action: 'BALANCE_CHARGE',
        details: `Posted charge of ${chargeData.amount} to ${currentAccount.name}`
      });

      // 2. Add to Ledger
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'ledger'), {
        hotelId: hotel.id,
        corporateId: currentAccount.id,
        reservationId: 'CORPORATE_CHARGE',
        timestamp,
        amount: chargeData.amount,
        type: 'debit',
        category: chargeData.category,
        description: chargeData.description,
        postedBy: profile.uid
      }, {
        hotelId: hotel.id,
        module: 'Ledger',
        action: 'CHARGE_POST',
        details: `Posted ${chargeData.category} charge: ${chargeData.description}`
      });

      toast.success('Charge posted successfully');
      setShowPostPostCharge(false);
      setChargeData({ amount: 0, category: 'other', description: '' });
    } catch (err) {
      console.error("Charge error:", err);
      toast.error('Failed to post charge');
    } finally {
      setIsSaving(false);
    }
  };

  const handleTransferBalance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || !currentAccount || !transferData.targetId) return;

    try {
      setIsSaving(true);
      await transferCorporateBalance(
        hotel.id,
        currentAccount.id,
        transferData.targetId,
        transferData.amount,
        profile.uid,
        transferData.notes
      );

      toast.success('Balance transferred successfully');
      setShowTransferBalance(false);
      setTransferData({ targetId: '', amount: 0, notes: '' });
    } catch (err: any) {
      console.error("Transfer error:", err);
      toast.error('Failed to transfer balance');
    } finally {
      setIsSaving(false);
    }
  };

  const postedDebits = ledgerEntries.filter(e => e.type === 'debit').reduce((acc, e) => acc + e.amount, 0);
  const unpostedCheckedInDebits = individualReservations.reduce(
    (sum, res) =>
      sum +
      calculateCorporateUnpostedStayCharge(
        res,
        hotel || null,
        ledgerEntries.filter(e => e.reservationId === res.id)
      ),
    0
  );
  const totalDebits = Number((postedDebits + unpostedCheckedInDebits).toFixed(2));
  const totalCredits = Number(ledgerEntries.filter(e => e.type === 'credit').reduce((acc, e) => acc + e.amount, 0).toFixed(2));
  const balance = Number((totalDebits - totalCredits).toFixed(2));

  return (
    <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4 print:p-0 print:bg-transparent print:backdrop-blur-none print:static">
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 20 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-5xl overflow-hidden flex flex-col max-h-[90vh] print:max-h-none print:overflow-visible print:border-none print:bg-transparent print:w-full"
      >
        {/* Header */}
        <div className="p-6 border-b border-zinc-800 flex items-center justify-between bg-zinc-900/50">
          <div className="flex items-center gap-4">
            <div className="w-12 h-12 bg-blue-500/10 rounded-2xl flex items-center justify-center text-blue-500">
              <Building2 size={24} />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-xl font-bold text-zinc-50">City Ledger Folio</h2>
                <span className={cn(
                  'px-2 py-0.5 rounded text-[10px] font-bold uppercase border',
                  getEffectiveAccountStatus(currentAccount) === 'active'
                    ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                    : getEffectiveAccountStatus(currentAccount) === 'pending'
                    ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                    : 'bg-red-500/10 text-red-400 border-red-500/20'
                )}>
                  {CITY_LEDGER_ACCOUNT_STATUS_LABELS[getEffectiveAccountStatus(currentAccount)]}
                </span>
              </div>
              <p className="text-xs text-zinc-400 mt-0.5">
                {currentAccount.name} • {CITY_LEDGER_ACCOUNT_TYPE_LABELS[getEffectiveAccountType(currentAccount)]}
                {currentAccount.accountReference ? ` • ${currentAccount.accountReference}` : ''}
                {` • ${currentAccount.paymentTerms || `Net ${resolveAccountSettlementDays(currentAccount)}`}`}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <button 
              onClick={() => setShowReceipt(true)}
              className="p-2 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-xl transition-all"
              title="Print Receipt"
            >
              <Receipt size={20} />
            </button>
            <button 
              onClick={() => setShowReceipt(true)}
              className="p-2 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-xl transition-all"
              title="Print Corporate Statement & Folio"
            >
              <Printer size={20} />
            </button>
            <button 
              onClick={onClose}
              className="p-2 text-zinc-500 hover:text-zinc-50 transition-colors"
            >
              <XCircle size={24} />
            </button>
          </div>
        </div>

        {/* City Ledger Workspace Tabs */}
        <div className="px-6 pt-3 pb-0 border-b border-zinc-800 bg-zinc-950/60 flex items-center gap-1 overflow-x-auto shrink-0">
          {([
            { id: 'overview', label: 'Overview & Ledger' },
            { id: 'invoices', label: `Invoices & Payments (${cityLedgerInvoices.length})` },
            { id: 'statement', label: 'Account Statement' },
            { id: 'ageing', label: 'Debt Ageing' },
            { id: 'audit', label: 'Audit Trail' },
          ] as const).map(tab => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveWorkspaceTab(tab.id)}
              className={cn(
                'px-4 py-2.5 text-xs font-bold border-b-2 whitespace-nowrap transition-all',
                activeWorkspaceTab === tab.id
                  ? 'border-emerald-500 text-emerald-400'
                  : 'border-transparent text-zinc-400 hover:text-zinc-200'
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {showReceipt && hotel && (
          <div className="fixed inset-0 bg-black/90 backdrop-blur-md z-[70] flex items-start justify-center p-4 overflow-y-auto print:p-0 print:bg-transparent print:backdrop-blur-none print:static">
            <div className="relative w-full max-w-5xl my-8 print:my-0 print:w-full print:static">
              <div className="absolute -top-12 right-0 flex items-center gap-3 print:hidden">
                <button 
                  onClick={() => {
                    printDocument(document.getElementById('active-hotel-receipt') || document.querySelector('.receipt-container'), {
                      title: `${hotel.name || 'Hotel'} - Corporate Statement - ${currentAccount.name}`,
                      pageSize: 'A4 portrait',
                      pageMargin: '8mm'
                    });
                  }}
                  className="px-3.5 py-1.5 bg-emerald-500 text-black rounded-xl text-xs font-bold hover:bg-emerald-400 transition-all flex items-center gap-1.5 shadow-md active:scale-95"
                >
                  <Printer size={14} />
                  <span>Print Statement</span>
                </button>
                <button 
                  onClick={() => setShowReceipt(false)}
                  className="p-1.5 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-full transition-all"
                  title="Close"
                >
                  <XCircle size={28} />
                </button>
              </div>
              <ReceiptGenerator 
                hotel={hotel} 
                account={currentAccount} 
                type="corporate" 
                ledgerEntries={ledgerEntries}
                corporateReservations={individualReservations}
              />
            </div>
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-6 space-y-8">
          {activeWorkspaceTab === 'invoices' && hotel && (
            <CorporateFolioInvoicesPanel
              hotel={hotel}
              account={currentAccount}
              invoices={cityLedgerInvoices}
              profile={profile}
              customRoles={customRoles || []}
              currency={currency}
              exchangeRate={exchangeRate}
            />
          )}

          {activeWorkspaceTab === 'statement' && hotel && (
            <CorporateFolioStatementPanel
              hotel={hotel}
              account={currentAccount}
              ledgerEntries={ledgerEntries}
              invoices={cityLedgerInvoices}
              profile={profile}
              currency={currency}
              exchangeRate={exchangeRate}
            />
          )}

          {activeWorkspaceTab === 'ageing' && (
            <CityLedgerAgeingAndReconciliationPanel
              hotel={hotel}
              profile={profile}
              corporateAccounts={[currentAccount]}
              invoices={cityLedgerInvoices}
              ledgerEntries={ledgerEntries}
              reservations={individualReservations}
              outstandingGuestBalancesTotal={0}
              currency={currency}
              exchangeRate={exchangeRate}
              lockedAccountId={currentAccount.id}
            />
          )}

          {activeWorkspaceTab === 'audit' && hotel?.id && (
            <CorporateFolioAuditTrailPanel
              hotelId={hotel.id}
              accountId={currentAccount.id}
            />
          )}

          {activeWorkspaceTab === 'overview' && (
          <>
          {/* Quick Actions Bar */}
          <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
            <button
              onClick={() => {
                setSettleData(prev => ({ ...prev, amount: balance > 0 ? balance : 0 }));
                setShowSettlePayment(true);
              }}
              className="flex items-center justify-center gap-3 p-4 bg-emerald-500/10 border border-emerald-500/20 rounded-2xl text-emerald-500 hover:bg-emerald-500 hover:text-black transition-all group active:scale-95"
            >
              <div className="w-10 h-10 bg-emerald-500/20 rounded-xl flex items-center justify-center group-hover:bg-black/20">
                <DollarSign size={20} />
              </div>
              <div className="text-left">
                <p className="text-xs font-bold uppercase tracking-wider">Settle</p>
                <p className="text-sm font-bold">Payment</p>
              </div>
            </button>

            <button
              onClick={() => {
                setTransferData(prev => ({ ...prev, amount: balance > 0 ? balance : 0 }));
                setShowTransferBalance(true);
              }}
              className="flex items-center justify-center gap-3 p-4 bg-blue-500/10 border border-blue-500/20 rounded-2xl text-blue-500 hover:bg-blue-500 hover:text-white transition-all group active:scale-95"
            >
              <div className="w-10 h-10 bg-blue-500/20 rounded-xl flex items-center justify-center group-hover:bg-black/20">
                <ArrowRightLeft size={20} />
              </div>
              <div className="text-left">
                <p className="text-xs font-bold uppercase tracking-wider">Transfer</p>
                <p className="text-sm font-bold">Balance</p>
              </div>
            </button>

            <button
              onClick={() => setShowPostPostCharge(true)}
              className="flex items-center justify-center gap-3 p-4 bg-amber-500/10 border border-amber-500/20 rounded-2xl text-amber-500 hover:bg-amber-500 hover:text-black transition-all group active:scale-95"
            >
              <div className="w-10 h-10 bg-amber-500/20 rounded-xl flex items-center justify-center group-hover:bg-black/20">
                <Plus size={20} />
              </div>
              <div className="text-left">
                <p className="text-xs font-bold uppercase tracking-wider">Post</p>
                <p className="text-sm font-bold">Charge</p>
              </div>
            </button>

            <button
              onClick={() => setShowReceipt(true)}
              className="flex items-center justify-center gap-3 p-4 bg-zinc-800 border border-zinc-700 rounded-2xl text-zinc-300 hover:bg-zinc-700 hover:text-zinc-50 transition-all group active:scale-95"
            >
              <div className="w-10 h-10 bg-zinc-900 rounded-xl flex items-center justify-center group-hover:bg-black/20">
                <Printer size={20} />
              </div>
              <div className="text-left">
                <p className="text-xs font-bold uppercase tracking-wider">Print</p>
                <p className="text-sm font-bold">Receipt</p>
              </div>
            </button>
          </div>

          {/* Account Info */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="bg-zinc-950 p-6 rounded-2xl border border-zinc-800">
              <div className="flex items-center gap-3 mb-4">
                <Building2 size={18} className="text-blue-500" />
                <h3 className="text-sm font-bold text-zinc-50 uppercase tracking-wider">Account Details</h3>
              </div>
              <div className="space-y-2">
                <p className="text-lg font-bold text-zinc-50">{currentAccount.name}</p>
                <p className="text-sm text-zinc-400">{currentAccount.contactPerson}</p>
                <p className="text-sm text-zinc-400">{currentAccount.email}</p>
                <p className="text-sm text-zinc-400">{currentAccount.phone}</p>
              </div>
            </div>

            <div className="bg-zinc-950 p-6 rounded-2xl border border-zinc-800">
              <div className="flex items-center gap-3 mb-4">
                <FileText size={18} className="text-emerald-500" />
                <h3 className="text-sm font-bold text-zinc-50 uppercase tracking-wider">Billing Info</h3>
              </div>
              <div className="space-y-3">
                <div className="flex justify-between text-sm">
                  <span className="text-zinc-500">Tax ID</span>
                  <span className="text-zinc-50 font-medium">{currentAccount.taxId}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-zinc-500">Cycle</span>
                  <span className="text-zinc-50 font-medium capitalize">{currentAccount.billingCycle}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-zinc-500">Credit Limit</span>
                  <span className="text-zinc-50 font-bold">{formatCurrency(currentAccount.creditLimit, currency, exchangeRate)}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-zinc-500">Available Credit</span>
                  <span className="text-emerald-400 font-bold">{formatCurrency(Math.max(0, (currentAccount.creditLimit || 0) - Math.max(totalDebits, balance)), currency, exchangeRate)}</span>
                </div>
              </div>
            </div>

            <div className="bg-zinc-950 p-6 rounded-2xl border border-zinc-800">
              <div className="flex items-center gap-3 mb-4">
                <DollarSign size={18} className="text-amber-500" />
                <h3 className="text-sm font-bold text-zinc-50 uppercase tracking-wider">Financial Summary</h3>
              </div>
              <div className="space-y-3">
                <div className="flex justify-between text-sm">
                  <span className="text-zinc-500">Total Charges</span>
                  <span className="text-zinc-50 font-bold">{formatCurrency(totalDebits, currency, exchangeRate)}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-zinc-500">Total Payments</span>
                  <span className="text-emerald-500 font-bold">{formatCurrency(totalCredits, currency, exchangeRate)}</span>
                </div>
                <div className="pt-3 border-t border-zinc-800 flex justify-between items-center">
                  <span className="text-sm font-bold text-zinc-50 uppercase">Outstanding</span>
                  <span className={cn(
                    "text-xl font-bold",
                    balance > 0 ? "text-red-500" : "text-emerald-500"
                  )}>
                    {formatCurrency(balance, currency, exchangeRate)}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Individual Guest Balances */}
          {individualReservations.length > 0 && (
            <div className="bg-zinc-950 rounded-2xl border border-zinc-800 overflow-hidden">
              <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
                <h3 className="text-sm font-bold text-zinc-50 uppercase tracking-wider">Individual Guest Balances</h3>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr className="text-[10px] text-zinc-500 uppercase font-bold tracking-wider border-b border-zinc-800 bg-zinc-900/30">
                      <th className="px-6 py-3">Guest Name</th>
                      <th className="px-6 py-3">Room</th>
                      <th className="px-6 py-3">Check In</th>
                      <th className="px-6 py-3">Check Out</th>
                      <th className="px-6 py-3 text-right">Ledger Balance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800">
                    {individualReservations.slice((resPage - 1) * resPageSize, resPage * resPageSize).map((res) => {
                      const resLedger = ledgerEntries.filter(e => e.reservationId === res.id);
                      const liveBalance = hotel
                        ? computeReservationTaxAwareDisplay(res, hotel, resLedger, {
                            taxVisibilityField: 'showOnFolio',
                          }).balance
                        : getReservationLiveBalance(res, null, resLedger);
                      return (
                        <tr key={res.id} className="hover:bg-zinc-900/50 transition-colors">
                          <td className="px-6 py-4">
                            <div className="text-sm text-zinc-50 font-medium">{res.guestName}</div>
                          </td>
                          <td className="px-6 py-4 text-sm text-zinc-400">
                            Room {res.roomNumber}
                          </td>
                          <td className="px-6 py-4 text-xs text-zinc-400">
                            {safeFormatDate(res.checkIn, 'MMM d, yyyy')}
                          </td>
                          <td className="px-6 py-4 text-xs text-zinc-400">
                            {safeFormatDate(res.checkOut, 'MMM d, yyyy')}
                          </td>
                          <td className={cn(
                            "px-6 py-4 text-right text-sm font-bold",
                            liveBalance > 0.01 ? "text-red-500" : "text-emerald-500"
                          )}>
                            {liveBalance > 0.01
                              ? `${formatCurrency(liveBalance, currency, exchangeRate)} (Debt)`
                              : liveBalance < -0.01
                                ? `${formatCurrency(Math.abs(liveBalance), currency, exchangeRate)} (Credit)`
                                : `${formatCurrency(0, currency, exchangeRate)} (Settled)`}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="p-4 border-t border-zinc-800">
                <Pagination
                  currentPage={resPage}
                  totalItems={individualReservations.length}
                  pageSize={resPageSize}
                  onPageChange={setResPage}
                  onPageSizeChange={(size) => { setResPageSize(size); setResPage(1); }}
                  pageSizeOptions={[5, 10, 25]}
                  itemLabel="guests"
                  compact
                />
              </div>
            </div>
          )}

          {/* Ledger Entries Table */}
          <div className="bg-zinc-950 rounded-2xl border border-zinc-800 overflow-hidden">
            <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
              <h3 className="text-sm font-bold text-zinc-50 uppercase tracking-wider">Transaction History</h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr className="text-[10px] text-zinc-500 uppercase font-bold tracking-wider border-b border-zinc-800 bg-zinc-900/30">
                    <th className="px-6 py-3">Date & Time</th>
                    <th className="px-6 py-3">Description</th>
                    <th className="px-6 py-3">Category</th>
                    <th className="px-6 py-3 text-right">Debit</th>
                    <th className="px-6 py-3 text-right">Credit</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800">
                  {loading ? (
                    <tr>
                      <td colSpan={5} className="px-6 py-12 text-center text-zinc-500">
                        <Clock size={24} className="mx-auto mb-2 animate-spin opacity-20" />
                        Loading transactions...
                      </td>
                    </tr>
                  ) : ledgerEntries.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-6 py-12 text-center text-zinc-500">
                        No transactions recorded for this account.
                      </td>
                    </tr>
                  ) : (
                    ledgerEntries.slice((ledgerPage - 1) * ledgerPageSize, ledgerPage * ledgerPageSize).map((entry) => (
                      <tr 
                        key={entry.id} 
                        className={cn(
                          "hover:bg-zinc-900/50 transition-colors",
                          entry.category === 'refund' ? "bg-amber-500/5 border-l-2 border-l-amber-500/50" : ""
                        )}
                      >
                        <td className="px-6 py-4 text-xs text-zinc-400">
                          {safeFormatDate(entry.timestamp, 'MMM d, HH:mm')}
                        </td>
                        <td className="px-6 py-4">
                          <div className="flex items-center gap-2">
                            <div className="text-sm text-zinc-50 font-medium">
                              {typeof entry.description === 'string' 
                                ? entry.description 
                                : (entry.description && typeof entry.description === 'object' ? ((entry.description as any).name || (entry.description as any).text || JSON.stringify(entry.description)) : '')}
                            </div>
                            {String(entry.category).toLowerCase() === 'refund' && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-500/20 text-amber-500 border border-amber-500/30">
                                ↩ Refund Issued
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-zinc-500">Ref: {String(entry.id || '').slice(-8).toUpperCase()}</div>
                        </td>
                        <td className="px-6 py-4">
                          <span className="text-[10px] font-bold uppercase px-2 py-0.5 bg-zinc-800 text-zinc-400 rounded">
                            {typeof entry.category === 'string' ? entry.category : (entry.category && typeof entry.category === 'object' ? String((entry.category as any).name || 'general') : 'general')}
                          </span>
                        </td>
                        <td className="px-6 py-4 text-right text-sm font-bold text-red-500">
                          {entry.type === 'debit' ? formatCurrency(entry.amount, currency, exchangeRate) : '-'}
                        </td>
                        <td className="px-6 py-4 text-right text-sm font-bold text-emerald-500">
                          {entry.type === 'credit' ? formatCurrency(entry.amount, currency, exchangeRate) : '-'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
                <tfoot className="bg-zinc-900/30 border-t border-zinc-800">
                  <tr>
                    <td colSpan={3} className="px-6 py-4 text-right text-[10px] font-bold text-zinc-500 uppercase">Totals</td>
                    <td className="px-6 py-4 text-right text-sm font-bold text-red-500">
                      {formatCurrency(totalDebits, currency, exchangeRate)}
                    </td>
                    <td className="px-6 py-4 text-right text-sm font-bold text-emerald-500">
                      {formatCurrency(totalCredits, currency, exchangeRate)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
            <div className="p-4 border-t border-zinc-800">
              <Pagination
                currentPage={ledgerPage}
                totalItems={ledgerEntries.length}
                pageSize={ledgerPageSize}
                onPageChange={setLedgerPage}
                onPageSizeChange={(size) => { setLedgerPageSize(size); setLedgerPage(1); }}
                itemLabel="transactions"
                compact
              />
            </div>
          </div>
          </>
          )}
        </div>

        {/* Footer Actions */}
        <div className="p-6 bg-zinc-950 border-t border-zinc-800 flex gap-4">
          <button
            onClick={() => {
              const headers = ['Date', 'Description', 'Category', 'Debit', 'Credit'];
              const csvContent = [
                headers.join(','),
                ...ledgerEntries.map(e => [
                  escapeCsvCell(safeFormatDate(e.timestamp, 'yyyy-MM-dd HH:mm')),
                  escapeCsvCell(e.description),
                  escapeCsvCell(e.category),
                  escapeCsvCell(e.type === 'debit' ? e.amount : 0),
                  escapeCsvCell(e.type === 'credit' ? e.amount : 0)
                ].join(','))
              ].join('\r\n');
              downloadCsvContent(csvContent, `corporate_folio_${currentAccount.name.replace(/\s+/g, '_')}.csv`);
            }}
            className="flex items-center gap-2 px-6 py-3 bg-zinc-800 text-zinc-50 rounded-xl font-bold hover:bg-zinc-700 transition-all active:scale-95"
          >
            <Download size={18} />
            Export CSV
          </button>
          <button
            onClick={onClose}
            className="flex-1 py-3 bg-emerald-500 text-black rounded-xl font-bold hover:bg-emerald-400 transition-all active:scale-95"
          >
            Close Folio
          </button>
        </div>

        {/* Transfer Balance Modal */}
        {showTransferBalance && (
          <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-[80] flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              className="bg-zinc-900 border border-zinc-800 p-8 rounded-2xl w-full max-w-md"
            >
              <div className="flex items-center justify-between mb-6">
                <h3 className="text-xl font-bold text-zinc-50">Transfer Balance</h3>
                <button onClick={() => setShowTransferBalance(false)} className="text-zinc-500 hover:text-zinc-50">
                  <XCircle size={24} />
                </button>
              </div>

              <form onSubmit={handleTransferBalance} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Target Corporate Account</label>
                  <select 
                    required
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={transferData.targetId}
                    onChange={(e) => setTransferData({ ...transferData, targetId: e.target.value })}
                  >
                    <option value="">Select Account</option>
                    {corporateAccounts.map(acc => (
                      <option key={acc.id} value={acc.id}>{acc.name} (Bal: {formatCurrency(acc.currentBalance || 0, currency, exchangeRate)})</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Amount to Transfer</label>
                  <input 
                    required
                    type="number" 
                    step="0.01"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={transferData.amount || ''}
                    onChange={(e) => setTransferData({ ...transferData, amount: Number(e.target.value) })}
                  />
                  <p className="text-[10px] text-zinc-500 mt-1">Current Balance: {formatCurrency(balance, currency, exchangeRate)}</p>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Notes</label>
                  <textarea 
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none resize-none h-20"
                    placeholder="Reason for transfer..."
                    value={transferData.notes}
                    onChange={(e) => setTransferData({ ...transferData, notes: e.target.value })}
                  />
                </div>

                <div className="pt-4 flex gap-3">
                  <button 
                    type="button"
                    onClick={() => setShowTransferBalance(false)}
                    className="flex-1 py-3 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-all"
                  >
                    Cancel
                  </button>
                  <button 
                    type="submit"
                    disabled={isSaving || !transferData.targetId || transferData.amount <= 0}
                    className="flex-1 py-3 bg-blue-500 text-white rounded-xl font-bold hover:bg-blue-400 transition-all active:scale-95 disabled:opacity-50"
                  >
                    {isSaving ? 'Processing...' : 'Transfer Now'}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}

        {/* Settle Payment Modal */}
        <AnimatePresence>
          {showSettlePayment && (
            <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-[80] flex items-center justify-center p-4">
              <motion.div
                initial={{ opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.95 }}
                className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-md overflow-hidden"
              >
                <div className="p-6 border-b border-zinc-800">
                  <h2 className="text-xl font-bold text-zinc-50">Settle Corporate Payment</h2>
                  <p className="text-sm text-zinc-500">Post a credit to settle the outstanding balance</p>
                </div>
                <form onSubmit={handleSettlePayment}>
                  <div className="p-6 space-y-6">
                    <div className="flex items-center gap-4 bg-zinc-950 p-4 rounded-xl border border-zinc-800">
                      <div className="w-10 h-10 rounded-full bg-emerald-500/10 flex items-center justify-center text-emerald-500">
                        <Banknote size={20} />
                      </div>
                      <div>
                        <p className="text-xs font-bold text-zinc-500 uppercase">Current Balance</p>
                        <p className="text-lg font-bold text-red-500">{formatCurrency(balance, currency, exchangeRate)}</p>
                      </div>
                    </div>

                    <div className="space-y-4">
                      <div className="flex items-center justify-between">
                        <label className="text-xs font-bold text-zinc-500 uppercase tracking-widest">Payment Splits</label>
                        <button
                          type="button"
                          onClick={() => setSettleData({
                            ...settleData,
                            splits: [...settleData.splits, { amount: 0, method: 'cash' }]
                          })}
                          className="flex items-center gap-1 text-[10px] font-bold text-emerald-500 hover:text-emerald-400 uppercase"
                        >
                          <PlusCircle size={12} /> Add Split
                        </button>
                      </div>

                      <div className="space-y-3 max-h-[300px] overflow-y-auto pr-2 custom-scrollbar">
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
                                className="absolute top-2 right-2 p-1.5 text-zinc-600 hover:text-red-500 transition-colors opacity-0 group-hover:opacity-100"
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
                                    newSplits[index].amount = currency === 'USD' ? val * exchangeRate : val;
                                    setSettleData({ ...settleData, splits: newSplits });
                                  }}
                                  className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-1.5 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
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
                                  className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-1.5 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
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
                        <span className="text-zinc-500 font-bold uppercase">Total Settlement</span>
                        <span className="text-zinc-50 font-black">
                          {formatCurrency(settleData.splits.reduce((acc, s) => acc + s.amount, 0), currency, exchangeRate)}
                        </span>
                      </div>
                    </div>

                    <div className="space-y-2">
                      <label className="text-xs font-bold text-zinc-500 uppercase">Notes</label>
                      <textarea
                        value={settleData.notes}
                        onChange={(e) => setSettleData({ ...settleData, notes: e.target.value })}
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50 h-20 resize-none"
                        placeholder="e.g. Monthly settlement, Check #1234..."
                      />
                    </div>
                  </div>
                  <div className="p-6 bg-zinc-950 border-t border-zinc-800 flex gap-3">
                    <button
                      type="button"
                      onClick={() => setShowSettlePayment(false)}
                      className="flex-1 px-4 py-2 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-colors"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={settleData.splits.reduce((acc, s) => acc + s.amount, 0) <= 0 || isSaving}
                      className="flex-1 px-4 py-2 bg-emerald-500 text-black rounded-xl font-bold hover:bg-emerald-400 transition-all active:scale-95 disabled:opacity-50"
                    >
                      {isSaving ? 'Processing...' : 'Settle Payment'}
                    </button>
                  </div>
                </form>
              </motion.div>
            </div>
          )}

          {showPostCharge && (
            <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-[80] flex items-center justify-center p-4">
              <motion.div
                initial={{ opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.95 }}
                className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-md overflow-hidden"
              >
                <div className="p-6 border-b border-zinc-800">
                  <h2 className="text-xl font-bold text-zinc-50">Post Corporate Charge</h2>
                  <p className="text-sm text-zinc-500">Add a debit entry to the corporate account</p>
                </div>
                <form onSubmit={handlePostCharge}>
                  <div className="p-6 space-y-4">
                    <div className="grid grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <label className="text-xs font-bold text-zinc-500 uppercase">Category</label>
                        <select
                          value={chargeData.category}
                          onChange={(e) => setChargeData({ ...chargeData, category: e.target.value })}
                          className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                        >
                          <option value="room">Room</option>
                          <option value="f&b">F&B</option>
                          <option value="laundry">Laundry</option>
                          <option value="other">Other</option>
                        </select>
                      </div>
                      <div className="space-y-2">
                        <label className="text-xs font-bold text-zinc-500 uppercase">Amount ({currency})</label>
                        <input
                          required
                          type="number"
                          min="0.01"
                          step="0.01"
                          value={chargeData.amount}
                          onChange={(e) => setChargeData({ ...chargeData, amount: Number(e.target.value) })}
                          className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                        />
                      </div>
                    </div>
                    <div className="space-y-2">
                      <label className="text-xs font-bold text-zinc-500 uppercase">Description</label>
                      <textarea
                        required
                        value={chargeData.description}
                        onChange={(e) => setChargeData({ ...chargeData, description: e.target.value })}
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50 h-20 resize-none"
                        placeholder="e.g. Conference room rental, Extra service fee..."
                      />
                    </div>
                  </div>
                  <div className="p-6 bg-zinc-950 border-t border-zinc-800 flex gap-3">
                    <button
                      type="button"
                      onClick={() => setShowPostPostCharge(false)}
                      className="flex-1 px-4 py-2 bg-zinc-800 text-zinc-400 rounded-xl font-bold hover:bg-zinc-700 transition-colors"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={isSaving}
                      className="flex-1 px-4 py-2 bg-amber-500 text-black rounded-xl font-bold hover:bg-amber-400 transition-all active:scale-95 disabled:opacity-50"
                    >
                      {isSaving ? 'Posting...' : 'Post Charge'}
                    </button>
                  </div>
                </form>
              </motion.div>
            </div>
          )}
        </AnimatePresence>
      </motion.div>
    </div>
  );
}
