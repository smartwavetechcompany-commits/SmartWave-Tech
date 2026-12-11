import React, { useEffect, useState } from 'react';
import { collection, query, where, addDoc, doc, updateDoc, orderBy, getDoc, getDocs, onSnapshot, deleteDoc } from 'firebase/firestore';
import { db, handleFirestoreError } from '../firebase';
import { database } from '../utils/database';
import { useAuth } from '../contexts/AuthContext';
import { KitchenOrder, OperationType, Reservation, Guest, InventoryItem, BarTable, InventoryCategory, Room } from '../types';
import { postToLedger, voidLedgerEntry, recalculateReservationAccountFromLedger } from '../services/ledgerService';
import {
  chargeGuestDepositForOrder,
  creditGuestDepositFromReversal,
  getAvailableGuestDeposit,
  validateDepositApplication,
} from '../services/guestDepositService';
import {
  findTargetRoomForOrder,
  isRoomRestaurantPostingBlocked,
  RESTAURANT_POSTING_BLOCKED_MESSAGE,
} from '../utils/restaurantPostingGuard';
import { createNotification } from './Notifications';
import { notifyPlatformEvent } from '../services/transactionalEmailClient';
import { printDocument, generatePdfExport } from '../utils/printUtils';
import { getTransferInfoForReservation } from '../utils/fnbRoomTransferPresentation';
import { RoomTransferActivityLogItem } from '../utils/receiptRoomTransferPresentation';
import { resolveOrderFinancialPresentation } from '../utils/fnbOrderFinancialPresentation';
import { round2 } from '../modules/shared/folioSummary';
import { 
  ChefHat, 
  Clock, 
  CheckCircle2, 
  AlertCircle,
  UtensilsCrossed,
  Plus,
  History,
  Search,
  Filter,
  ChevronRight,
  Utensils,
  Coffee,
  Pizza,
  MoreHorizontal,
  Bell,
  RefreshCw,
  Download,
  Printer,
  XCircle,
  ShoppingCart,
  PlusCircle,
  Calendar,
  Trash2,
  Minus,
  Edit2,
  DollarSign,
  X,
  AlertTriangle,
  ClipboardList,
  Lock,
  CreditCard,
  Building2,
  FileText,
  BedDouble,
  Wallet,
  ArrowLeftRight
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { cn, formatCurrency, exportToCSV, safeStringify } from '../utils';
import { toast } from 'sonner';
import { format, startOfMonth, startOfDay, endOfDay } from 'date-fns';
import { hasPermission } from '../utils/permissions';
import { Pagination } from './Pagination';
import { DateFilterControl, DateFilterValue, getDefaultDateFilter, matchesDateFilter } from './DateFilterControl';

export function FandB() {
  const { hotel, profile, currency, exchangeRate, customRoles } = useAuth();
  const [orders, setOrders] = useState<KitchenOrder[]>([]);
  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [allReservationsForTransfer, setAllReservationsForTransfer] = useState<Reservation[]>([]);
  const [roomTransferLogs, setRoomTransferLogs] = useState<RoomTransferActivityLogItem[]>([]);
  const [roomTransferLedgerEntries, setRoomTransferLedgerEntries] = useState<any[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [guests, setGuests] = useState<Guest[]>([]);
  const [inventory, setInventory] = useState<InventoryItem[]>([]);
  const [categories, setCategories] = useState<InventoryCategory[]>([]);
  const [tables, setTables] = useState<BarTable[]>([]);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showTableModal, setShowTableModal] = useState(false);
  const [editingTable, setEditingTable] = useState<BarTable | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [printingOrder, setPrintingOrder] = useState<KitchenOrder | null>(null);
  const [receiptViewMode, setReceiptViewMode] = useState<'receipt' | 'docket' | 'room_voucher'>('receipt');
  const [filter, setFilter] = useState<'all' | 'pending' | 'preparing' | 'ready' | 'delivered' | 'paid' | 'posted_to_room' | 'cancelled'>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | 'food' | 'drink' | 'other'>('all');
  const [outletFilter, setOutletFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [now, setNow] = useState(new Date());

  const defaultOutlets = [
    { id: 'restaurant', name: 'Main Restaurant', type: 'restaurant', isActive: true, allowRoomCharge: true },
    { id: 'bar', name: 'Pool & Lounge Bar', type: 'bar', isActive: true, allowRoomCharge: true },
    { id: 'room_service', name: 'Room Service', type: 'room_service', isActive: true, allowRoomCharge: true }
  ];
  const configuredOutlets = (hotel?.outlets && hotel.outlets.length > 0) ? hotel.outlets : defaultOutlets;
  
  const [cart, setCart] = useState<{ id: string; name: string; price: number; quantity: number }[]>([]);
  const [reportFilter, setReportFilter] = useState({
    type: 'all' as string,
    outlet: 'all' as string,
    startDate: format(startOfMonth(new Date()), 'yyyy-MM-dd'),
    endDate: format(new Date(), 'yyyy-MM-dd')
  });

  const [activeTab, setActiveTab] = useState<'orders' | 'tables' | 'reconciliation'>('orders');
  const [reconciliationSubTab, setReconciliationSubTab] = useState<'outlets' | 'payments' | 'cashiers' | 'room_charges' | 'daily'>('outlets');

  // Role & Scope: Managers/Admins/Finance/Report viewers see all hotel F&B orders; outlet staff see only their own daily transactions
  const isFandBManager = Boolean(
    profile?.role === 'hotelAdmin' ||
    profile?.role === 'superAdmin' ||
    profile?.staffRole === 'manager' ||
    profile?.staffRole === 'admin' ||
    profile?.staffRole === 'accountant' ||
    (Array.isArray(profile?.roles) && (profile.roles.includes('manager') || profile.roles.includes('admin') || profile.roles.includes('accountant'))) ||
    hasPermission(profile, 'view_financial_records', customRoles) ||
    hasPermission(profile, 'view_reports', customRoles) ||
    hasPermission(profile, 'export_financial_data', customRoles)
  );

  // Additional UI pagination & user-outlet breakdown filters
  const [tablesPage, setTablesPage] = useState<number>(1);
  const [tablesPageSize, setTablesPageSize] = useState<number>(12);
  const [userOutletFilter, setUserOutletFilter] = useState<string>('all');
  const [userOutletSearch, setUserOutletSearch] = useState<string>('');
  const [userOutletTodayOnly, setUserOutletTodayOnly] = useState<boolean>(false);
  const [userOutletPage, setUserOutletPage] = useState<number>(1);
  const [userOutletPageSize, setUserOutletPageSize] = useState<number>(10);
  const [cashiersPage, setCashiersPage] = useState<number>(1);
  const [cashiersPageSize, setCashiersPageSize] = useState<number>(10);
  const [roomChargesPage, setRoomChargesPage] = useState<number>(1);
  const [roomChargesPageSize, setRoomChargesPageSize] = useState<number>(10);
  const [dailyReconPage, setDailyReconPage] = useState<number>(1);
  const [dailyReconPageSize, setDailyReconPageSize] = useState<number>(10);
  const [myTxPage, setMyTxPage] = useState<number>(1);
  const [myTxPageSize, setMyTxPageSize] = useState<number>(10);
  const [myTxSearch, setMyTxSearch] = useState<string>('');
  const [myTxOutletFilter, setMyTxOutletFilter] = useState<string>('all');
  const [myDateFilter, setMyDateFilter] = useState<DateFilterValue>(() => ({
    ...getDefaultDateFilter(),
    mode: 'day',
  }));

  const [newOrder, setNewOrder] = useState({
    roomNumber: '',
    tableId: '',
    tableNumber: '',
    guestId: '',
    reservationId: '',
    outletId: configuredOutlets[0]?.id || 'restaurant',
    outletName: configuredOutlets[0]?.name || 'Main Restaurant',
    orderType: 'dine_in' as 'dine_in' | 'room_service' | 'takeaway' | 'bar',
    items: '',
    notes: '',
    category: 'all' as string,
    price: 0,
    payments: [{ amount: 0, method: 'cash', settlementSource: 'F&B Outlet' }] as { amount: number; method: 'cash' | 'card' | 'transfer' | 'room' | 'deposit'; settlementSource?: 'Front Desk' | 'F&B Outlet'; date?: string; reference?: string }[],
    discount: 0,
    discountType: 'fixed' as 'fixed' | 'percentage',
    discountReason: '',
    discountCode: ''
  });

  // Room verification state
  const [showRoomVerifyModal, setShowRoomVerifyModal] = useState(false);

  // Void order state
  const [voidOrderModal, setVoidOrderModal] = useState<KitchenOrder | null>(null);
  const [voidReason, setVoidReason] = useState<string>('');
  const [isVoiding, setIsVoiding] = useState<boolean>(false);

  // Direct Settlement in F&B State
  const [settleOrderModal, setSettleOrderModal] = useState<KitchenOrder | null>(null);
  const [settleAmount, setSettleAmount] = useState<number>(0);
  const [settleMethod, setSettleMethod] = useState<'cash' | 'card' | 'transfer' | 'room' | 'deposit'>('cash');
  const [settleSource, setSettleSource] = useState<'F&B Outlet' | 'Front Desk'>('F&B Outlet');
  const [settleNotes, setSettleNotes] = useState<string>('');
  const [isSettling, setIsSettling] = useState(false);

  // Add Items Before Delivery State
  const [addItemsOrderModal, setAddItemsOrderModal] = useState<KitchenOrder | null>(null);
  const [additionalCart, setAdditionalCart] = useState<{ id: string; name: string; price: number; quantity: number }[]>([]);
  const [addCategoryFilter, setAddCategoryFilter] = useState<string>('all');
  const [addSearchQuery, setAddSearchQuery] = useState<string>('');
  const [customAddItem, setCustomAddItem] = useState({ name: '', price: 0 });
  const [isAddingItems, setIsAddingItems] = useState(false);

  const [hasPermissionError, setHasPermissionError] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    setHasPermissionError(false);
  }, [profile?.uid, hotel?.id]);

  useEffect(() => {
    if (!hotel?.id || !profile || hasPermissionError) return;
    
    const unsubOrders = onSnapshot(
      query(collection(db, 'hotels', hotel.id, 'kitchen_orders'), orderBy('timestamp', 'desc')),
      (snap) => {
        setOrders(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as KitchenOrder)));
      },
      (error: any) => {
        handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/kitchen_orders`);
        if (error.code === 'permission-denied') setHasPermissionError(true);
      }
    );

    const unsubReservations = onSnapshot(
      query(collection(db, 'hotels', hotel.id, 'reservations'), where('status', '==', 'checked_in')),
      (snap) => {
        setReservations(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation)));
      },
      (error: any) => {
        handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/reservations`);
      }
    );

    const unsubGuests = onSnapshot(
      collection(db, 'hotels', hotel.id, 'guests'),
      (snap) => {
        setGuests(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Guest)));
      },
      (error: any) => {
        handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/guests`);
      }
    );

    const unsubInventory = onSnapshot(
      collection(db, 'hotels', hotel.id, 'inventory'),
      (snap) => {
        setInventory(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as InventoryItem)));
      },
      (error: any) => {
        handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/inventory`);
      }
    );

    const unsubCategories = onSnapshot(
      collection(db, 'hotels', hotel.id, 'inventory_categories'),
      (snap) => {
        setCategories(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as InventoryCategory)));
      },
      (error: any) => {
        handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/inventory_categories`);
      }
    );

    const unsubTables = onSnapshot(
      query(collection(db, 'hotels', hotel.id, 'tables'), orderBy('tableNumber', 'asc')),
      (snap) => {
        setTables(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as BarTable)));
      },
      (error: any) => {
        handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/tables`);
      }
    );

    const unsubRooms = onSnapshot(
      collection(db, 'hotels', hotel.id, 'rooms'),
      (snap) => {
        setRooms(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Room)));
      },
      (error: any) => {
        handleFirestoreError(error, OperationType.LIST, `hotels/${hotel.id}/rooms`);
      }
    );

    // Read-only listeners solely for informational "Guest Transferred" presentation badges
    const unsubAllReservationsForTransfer = onSnapshot(
      collection(db, 'hotels', hotel.id, 'reservations'),
      (snap) => {
        setAllReservationsForTransfer(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation)));
      },
      () => {}
    );

    const unsubRoomTransferLogs = onSnapshot(
      query(collection(db, 'hotels', hotel.id, 'activityLogs'), where('action', 'in', ['ROOM_CHANGED', 'ROOM_TRANSFER'])),
      (snap) => {
        setRoomTransferLogs(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as RoomTransferActivityLogItem)));
      },
      () => {}
    );

    const unsubRoomTransferLedger = onSnapshot(
      query(collection(db, 'hotels', hotel.id, 'ledger'), where('category', 'in', ['room', 'rate_adjustment', 'adjustment'])),
      (snap) => {
        setRoomTransferLedgerEntries(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
      },
      () => {}
    );

    return () => {
      unsubOrders();
      unsubReservations();
      unsubGuests();
      unsubInventory();
      unsubCategories();
      unsubTables();
      unsubRooms();
      unsubAllReservationsForTransfer();
      unsubRoomTransferLogs();
      unsubRoomTransferLedger();
    };
  }, [hotel?.id, profile?.uid, hasPermissionError]);

  const resolveTransferInfo = React.useCallback(
    (params: { reservationId?: string | null; orderRoomNumber?: string | null; orderTimestamp?: any }) =>
      getTransferInfoForReservation(params, {
        reservations: allReservationsForTransfer.length > 0 ? allReservationsForTransfer : reservations,
        activityLogs: roomTransferLogs,
        ledgerEntries: roomTransferLedgerEntries,
      }),
    [allReservationsForTransfer, reservations, roomTransferLogs, roomTransferLedgerEntries]
  );

  const [customItem, setCustomItem] = useState({ name: '', price: 0 });

  const fbCategories = categories.filter(c => c.isFB);
  const fbCategoryNames = fbCategories.map(c => c.name);

  const filteredInventory = inventory.filter(item => {
    const isFBItem = fbCategoryNames.includes(item.category);
    const matchesCategory = newOrder.category === 'all' ? true : item.category === newOrder.category;
    return isFBItem && matchesCategory;
  });

  const addToCart = (item: InventoryItem | { name: string; price: number; id?: string }) => {
    setCart(prev => {
      const id = item.id || `custom-${Date.now()}`;
      const existing = prev.find(i => i.id === id || (i.name === item.name && i.id.startsWith('custom-')));
      if (existing) {
        return prev.map(i => (i.id === id || (i.name === item.name && i.id.startsWith('custom-'))) ? { ...i, quantity: i.quantity + 1 } : i);
      }
      return [...prev, { id: id, name: item.name, price: item.price, quantity: 1 }];
    });
  };

  const addCustomToCart = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customItem.name || customItem.price <= 0) return;
    addToCart({ name: customItem.name, price: customItem.price });
    setCustomItem({ name: '', price: 0 });
    toast.success('Custom item added to cart');
  };

  const removeFromCart = (id: string) => {
    setCart(prev => prev.filter(i => i.id !== id));
  };

  const updateCartQuantity = (id: string, delta: number) => {
    setCart(prev => prev.map(i => {
      if (i.id === id) {
        const newQty = Math.max(1, i.quantity + delta);
        return { ...i, quantity: newQty };
      }
      return i;
    }));
  };

  useEffect(() => {
    const total = cart.reduce((sum, item) => sum + (item.price * item.quantity), 0);
    const itemsString = cart.map(i => `${i.quantity}x ${i.name}`).join(', ');
    setNewOrder(prev => ({ ...prev, price: total, items: itemsString }));
  }, [cart]);

  const handleAddOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || isSaving) return;

    if (!hasPermission(profile, 'create_fb_orders', customRoles) && profile?.role !== 'hotelAdmin' && profile?.role !== 'superAdmin') {
      toast.error('Permission denied: You do not have permission to create orders.');
      return;
    }

    // Check if room number is specified
    const isRoomOrder = Boolean(newOrder.roomNumber && newOrder.roomNumber !== 'Walk-in');
    const res = isRoomOrder 
      ? (reservations.find(r => String(r.roomNumber).trim().toLowerCase() === String(newOrder.roomNumber).trim().toLowerCase() && r.status === 'checked_in') 
         || (newOrder.reservationId ? reservations.find(r => r.id === newOrder.reservationId) : undefined)) 
      : undefined;

    const hasRoomPayment = newOrder.payments.some(p => p.method === 'room');
    if (isRoomOrder && hasRoomPayment && !res) {
      toast.error(`No active checked-in guest found in Room ${newOrder.roomNumber} to charge.`);
      return;
    }

    const targetRoom = isRoomOrder
      ? findTargetRoomForOrder(rooms, {
          roomId: res?.roomId,
          roomNumber: newOrder.roomNumber,
          reservation: res,
        })
      : undefined;
    const isTargetRoomRestaurantBlocked = isRoomOrder && isRoomRestaurantPostingBlocked(targetRoom);

    if (isRoomOrder && hasRoomPayment && isTargetRoomRestaurantBlocked) {
      toast.error(RESTAURANT_POSTING_BLOCKED_MESSAGE);
      return;
    }

    // Validate Guest Account Deposit payment splits before creating order
    const resolvedOrderGuestId = res?.guestId || newOrder.guestId || '';
    const resolvedOrderGuest = resolvedOrderGuestId ? guests.find(g => g.id === resolvedOrderGuestId) : undefined;
    const totalOrderDepositPay = newOrder.payments
      .filter(p => p.method === 'deposit' && (Number(p.amount) || 0) > 0)
      .reduce((acc, p) => acc + (Number(p.amount) || 0), 0);
    if (totalOrderDepositPay > 0) {
      if (!resolvedOrderGuest) {
        toast.error('Please select a guest profile with an Account Deposit wallet to pay via Guest Deposit.');
        return;
      }
      const depValidation = validateDepositApplication(getAvailableGuestDeposit(resolvedOrderGuest), totalOrderDepositPay);
      if (!depValidation.isValid) {
        toast.error(depValidation.error || 'Insufficient Guest Account Deposit balance.');
        return;
      }
    }

    setIsSaving(true);
    try {
      const billNumber = `FB-${format(new Date(), 'yyyyMMdd')}-${Math.floor(1000 + Math.random() * 9000)}`;

      // 1. Calculate discount
      let discountAmount = 0;
      if (newOrder.discount > 0) {
        if (newOrder.discountType === 'percentage') {
          discountAmount = (newOrder.price * newOrder.discount) / 100;
        } else {
          discountAmount = newOrder.discount;
        }
      }
      const subtotalAfterDiscount = Math.max(0, newOrder.price - discountAmount);

      // 2. Calculate service charge independently of taxes (Module 10)
      const serviceConfig = hotel?.serviceCharge;
      const isServiceChargeApplicable = Boolean(
        serviceConfig?.enabled && (
          serviceConfig.applicability === 'all' ||
          serviceConfig.applicability === newOrder.outletId ||
          (newOrder.outletId === 'restaurant' && serviceConfig.applicability === 'restaurant') ||
          (newOrder.orderType === 'room_service' && serviceConfig.applicability === 'room_service') ||
          (newOrder.outletId === 'bar' && serviceConfig.applicability === 'bar')
        )
      );
      let serviceChargeAmount = 0;
      if (isServiceChargeApplicable && serviceConfig && serviceConfig.percentage > 0) {
        if (serviceConfig.isInclusive) {
          serviceChargeAmount = subtotalAfterDiscount - (subtotalAfterDiscount / (1 + serviceConfig.percentage / 100));
        } else {
          serviceChargeAmount = subtotalAfterDiscount * (serviceConfig.percentage / 100);
        }
      }

      // 3. Calculate taxes (Module 8 & 9)
      const activeTaxes = (hotel?.taxes || []).filter(t => {
        const status = (t.status || '').toLowerCase().trim();
        const category = (t.category || '').toLowerCase().trim();
        return status === 'active' && (category === 'restaurant' || category === 'f & b' || category === 'all');
      });
      const taxableBase = subtotalAfterDiscount + (serviceConfig?.isTaxable && !serviceConfig?.isInclusive ? serviceChargeAmount : 0);
      const exclusiveTaxes = activeTaxes.filter(t => !t.isInclusive);
      const totalExclusiveTax = exclusiveTaxes.reduce((acc, t) => acc + (taxableBase * (t.percentage / 100)), 0);
      const taxDetails = activeTaxes.map(t => ({
        name: t.name,
        percentage: t.percentage,
        amount: t.isInclusive ? (taxableBase - (taxableBase / (1 + (t.percentage / 100)))) : (taxableBase * (t.percentage / 100)),
        isInclusive: t.isInclusive
      }));

      const finalPrice = subtotalAfterDiscount + totalExclusiveTax + (serviceConfig?.isInclusive ? 0 : serviceChargeAmount);

      // 4. Payment breakdown (Module 2, 3, 6)
      let directPaid = newOrder.payments
        .filter(p => p.method !== 'room')
        .reduce((sum, p) => sum + (p.amount || 0), 0);

      // Check if user typed an amount under 'room' that was less than finalPrice while directPaid is 0
      // (e.g. user entered 1,000 thinking of what guest paid without toggling dropdown to 'cash')
      const roomPaymentEntry = newOrder.payments.find(p => p.method === 'room');
      const roomEnteredAmount = roomPaymentEntry ? Number(roomPaymentEntry.amount || 0) : 0;
      if (isRoomOrder && res && directPaid === 0 && roomEnteredAmount > 0 && roomEnteredAmount < finalPrice - 0.01) {
        directPaid = roomEnteredAmount;
      }

      let roomCharged = 0;
      if (isRoomOrder && res) {
        roomCharged = Math.max(0, Number((finalPrice - directPaid).toFixed(2)));
      }

      // Verify room charge rules (Module 3)
      if (roomCharged > 0) {
        if (!isRoomOrder || !res) {
          toast.error(`Cannot charge to room: Room ${newOrder.roomNumber || 'Walk-in'} does not have an active checked-in guest.`);
          setIsSaving(false);
          return;
        }
        if (res.status !== 'checked_in') {
          toast.error(`Cannot charge to room: Guest in Room ${res.roomNumber} is not currently checked in (${res.status}).`);
          setIsSaving(false);
          return;
        }
        const selectedOutlet = configuredOutlets.find(o => o.id === newOrder.outletId);
        if (selectedOutlet && selectedOutlet.allowRoomCharge === false) {
          toast.error(`Room charging is disabled for ${selectedOutlet.name}.`);
          setIsSaving(false);
          return;
        }
        if (isTargetRoomRestaurantBlocked) {
          toast.error(RESTAURANT_POSTING_BLOCKED_MESSAGE);
          setIsSaving(false);
          return;
        }
      }

      // Determine financial and order status
      let financialStatus: KitchenOrder['financialStatus'] = 'unpaid';
      if (roomCharged >= finalPrice - 0.01) {
        financialStatus = 'posted_to_room';
      } else if (directPaid >= finalPrice - 0.01) {
        financialStatus = 'paid';
      } else if (directPaid > 0 && roomCharged > 0) {
        financialStatus = 'partially_settled';
      } else if (directPaid > 0) {
        financialStatus = 'partially_settled';
      }

      const nonRoomPayments = newOrder.payments.filter(p => p.method !== 'room' && (p.amount || 0) > 0);
      const resolvedPayments: any[] = [];
      if (nonRoomPayments.length > 0) {
        resolvedPayments.push(...nonRoomPayments.map(p => ({
          ...p,
          settlementSource: p.settlementSource || 'F&B Outlet',
          date: p.date || new Date().toISOString()
        })));
      } else if (directPaid > 0) {
        resolvedPayments.push({
          amount: directPaid,
          method: 'cash',
          settlementSource: 'F&B Outlet',
          reference: 'F&B Outlet Payment (Cash)',
          date: new Date().toISOString()
        });
      }

      if (roomCharged > 0) {
        resolvedPayments.push({
          amount: roomCharged,
          method: 'room',
          date: new Date().toISOString(),
          settlementSource: 'F&B Outlet',
          reference: directPaid > 0 ? 'Balance Charged to Room Folio' : 'Charged to Room Folio'
        });
      }

      const orderData: any = {
        ...newOrder,
        billNumber,
        itemsList: cart,
        guestName: res?.guestName || guests.find(g => g.id === newOrder.guestId)?.name || 'Walk-in',
        hotelId: hotel.id,
        status: financialStatus === 'paid' ? 'paid' : (roomCharged > 0 ? 'delivered' : 'pending'),
        financialStatus,
        timestamp: new Date().toISOString(),
        discount: discountAmount,
        serviceChargeAmount,
        serviceChargePercentage: isServiceChargeApplicable ? serviceConfig?.percentage : 0,
        isServiceChargeInclusive: serviceConfig?.isInclusive || false,
        taxAmount: totalExclusiveTax,
        taxDetails: taxDetails,
        totalAmount: finalPrice,
        paidAmount: directPaid,
        roomChargedAmount: roomCharged,
        directPaidAmount: directPaid,
        cashierUid: profile.uid,
        cashierName: profile.displayName || (profile as any)?.name || 'Cashier',
        reservationId: res?.id || undefined,
        payments: resolvedPayments
      };

      const orderRef = await database.safeAdd(collection(db, 'hotels', hotel.id, 'kitchen_orders'), orderData, {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'ADD_ORDER',
        details: `F & B Order ${billNumber} for ${orderData.guestName} (Room ${newOrder.roomNumber}): ${formatCurrency(finalPrice, currency, exchangeRate)}`
      });

      // Update table status if assigned
      if (newOrder.tableId) {
        const table = tables.find(t => t.id === newOrder.tableId);
        if (table) {
          database.safeUpdate(doc(db, 'hotels', hotel.id, 'tables', table.id), {
            status: 'occupied',
            currentOrderId: orderRef.id,
            currentGuestName: orderData.guestName,
            currentGuestId: newOrder.guestId || res?.guestId || '',
            totalSpend: (table.totalSpend || 0) + finalPrice,
            lastUpdated: new Date().toISOString()
          }, {
            hotelId: hotel.id,
            module: 'F & B',
            action: 'UPDATE_TABLE_STATUS',
            details: `Table ${table.tableNumber} status set to occupied`
          }).catch(() => {});
        }
      }

      // Create background notification for F & B staff
      createNotification(hotel.id, {
        title: 'New F & B Order',
        message: `New order ${billNumber} for Room ${newOrder.roomNumber || 'Walk-in'}: ${newOrder.items}`,
        type: 'info',
        userId: 'all'
      }).catch(() => {});

      const effectiveGuestId = newOrder.guestId || res?.guestId || res?.id || 'unknown';

      // POST TO GUEST FOLIO FOR ROOM GUESTS (Module 3 & Module 6)
      // Posts the full order charge debit and records any immediate outlet payment as a credit so it reflects on the folio and receipt!
      if (isRoomOrder && res && !isTargetRoomRestaurantBlocked) {
        const ledgerDescription = `${newOrder.outletName || 'Restaurant'} — F&B Charge (Bill #${billNumber}): ${newOrder.items}`;

        const primaryTaxRate = activeTaxes.reduce((sum, t) => sum + (Number(t.percentage) || 0), 0);
        const primaryTaxMode = activeTaxes.length === 0 ? 'none' : activeTaxes.every(t => t.isInclusive) ? 'inclusive' : 'exclusive';
        const postedEntry = await postToLedger(hotel.id, effectiveGuestId, res.id, {
          amount: finalPrice, // Full order charge debit
          type: 'debit',
          category: 'F & B',
          description: ledgerDescription,
          referenceId: orderRef.id,
          idempotencyKey: `FB_ROOM_${orderRef.id}`,
          postedBy: profile.uid,
          skipAutomaticTax: true, // Prevents taxes from being calculated a second time
          outletName: newOrder.outletName,
          billNumber,
          preTaxAmount: newOrder.price,
          discountAmount,
          serviceChargeAmount,
          taxAmount: totalExclusiveTax,
          taxBreakdown: taxDetails,
          totalOrderAmount: finalPrice,
          net_amount: Number((newOrder.price || 0).toFixed(2)),
          tax_amount: Number((totalExclusiveTax || 0).toFixed(2)),
          gross_amount: Number((finalPrice || 0).toFixed(2)),
          tax_mode: primaryTaxMode,
          tax_rate: primaryTaxRate,
          roomChargedAmount: roomCharged,
          directPaidAmount: directPaid,
          settlementSource: 'F&B Outlet'
        }, profile.uid, res.corporateId || undefined, 'cash', {
          uid: profile?.uid,
          email: profile?.email,
          role: profile?.role || 'staff',
          displayName: profile?.displayName || (profile as any)?.name || 'Staff'
        });

        // If customer paid part or all directly at the outlet (e.g. 1k cash or Guest Account Deposit), post the credit to the folio!
        if (directPaid > 0) {
          if (nonRoomPayments.length > 0) {
            for (let pIdx = 0; pIdx < nonRoomPayments.length; pIdx++) {
              const directPay = nonRoomPayments[pIdx];
              const payAmt = Number(directPay.amount) || 0;
              if (payAmt <= 0) continue;
              const isGuestDep = directPay.method === 'deposit';
              await postToLedger(hotel.id, effectiveGuestId, res.id, {
                amount: payAmt,
                type: 'credit',
                category: 'payment',
                description: isGuestDep
                  ? `F & B Payment from Guest Account Deposit [F&B Outlet]: Bill #${billNumber}`
                  : `F & B Direct Payment [F&B Outlet] (${String(directPay.method).toUpperCase()}): Bill #${billNumber}`,
                referenceId: `${orderRef.id}_DIRECT_PAY_${pIdx}`,
                idempotencyKey: `FB_PAY_${orderRef.id}_${pIdx}`,
                postedBy: profile.uid,
                paymentMethod: directPay.method as any,
                fromGuestDeposit: isGuestDep,
                settlementSource: 'F&B Outlet',
                skipFinanceMirror: true
              }, profile.uid, res.corporateId || undefined, directPay.method as any, {
                uid: profile?.uid,
                email: profile?.email,
                role: profile?.role || 'staff',
                displayName: profile?.displayName || (profile as any)?.name || 'Staff'
              });
            }
          } else {
            await postToLedger(hotel.id, effectiveGuestId, res.id, {
              amount: directPaid,
              type: 'credit',
              category: 'payment',
              description: `F & B Direct Payment [F&B Outlet] (CASH): Bill #${billNumber}`,
              referenceId: `${orderRef.id}_DIRECT_PAY`,
              idempotencyKey: `FB_PAY_${orderRef.id}`,
              postedBy: profile.uid,
              paymentMethod: 'cash',
              settlementSource: 'F&B Outlet',
              skipFinanceMirror: true
            }, profile.uid, res.corporateId || undefined, 'cash', {
              uid: profile?.uid,
              email: profile?.email,
              role: profile?.role || 'staff',
              displayName: profile?.displayName || (profile as any)?.name || 'Staff'
            });
          }
        }

        if (postedEntry?.id) {
          await database.safeUpdate(doc(db, 'hotels', hotel.id, 'kitchen_orders', orderRef.id), {
            ledgerEntryId: postedEntry.id,
            roomChargedAmount: roomCharged,
            financialStatus: roomCharged >= finalPrice - 0.01 ? 'posted_to_room' : (directPaid >= finalPrice - 0.01 ? 'paid' : 'partially_settled')
          }, {
            hotelId: hotel.id,
            module: 'F & B',
            action: 'UPDATE_ORDER_LEDGER_REF',
            details: `Linked ledger entry ${postedEntry.id} to order ${billNumber}`
          }).catch(() => {});
        }

        // Re-synchronize authoritative reservation account balance
        await recalculateReservationAccountFromLedger(hotel.id, res.id).catch(() => {});
      }

      // Deduct from Guest Account Deposit wallet if paid via 'deposit'
      for (const pay of resolvedPayments) {
        if (pay.amount > 0 && pay.method === 'deposit' && resolvedOrderGuest) {
          await chargeGuestDepositForOrder(
            hotel.id,
            resolvedOrderGuest.id,
            orderRef.id,
            pay.amount,
            {
              uid: profile.uid,
              email: profile.email,
              displayName: profile.displayName || (profile as any)?.name || 'Staff',
              role: profile.role || 'staff'
            },
            {
              roomNumber: newOrder.roomNumber || 'Walk-in',
              billNumber,
              description: `${newOrder.outletName || 'F&B Outlet'} Bill #${billNumber} (${newOrder.roomNumber || 'Walk-in'}): ${newOrder.items}`
            }
          );
        }
      }

      // Record direct payments in Finance as income (Module 2 & Module 6)
      // DO NOT record finance income for 'room' (AR) or 'deposit' (already recorded at deposit time)!
      for (const pay of resolvedPayments) {
        if (pay.amount > 0 && pay.method !== 'room' && pay.method !== 'deposit') {
          const source = pay.settlementSource || 'F&B Outlet';
          await database.safeAdd(collection(db, 'hotels', hotel.id, 'finance'), {
            type: 'income',
            amount: pay.amount,
            category: 'F & B Revenue',
            description: `${newOrder.outletName || 'F&B Outlet'} Bill #${billNumber} [${source}] (${pay.method.toUpperCase()}) - ${newOrder.roomNumber || 'Walk-in'}`,
            timestamp: new Date().toISOString(),
            paymentMethod: pay.method,
            settlementSource: source,
            referenceId: orderRef.id,
            reservationId: res?.id || null,
            guestId: effectiveGuestId !== 'unknown' ? effectiveGuestId : null,
            postedBy: profile.uid,
            processedBy: {
              uid: profile.uid,
              name: profile.displayName || (profile as any)?.name || 'Staff',
              role: profile.role || 'staff'
            }
          }, {
            hotelId: hotel.id,
            module: 'Finance',
            action: 'F&B_INCOME_RECORD',
            details: `Recorded direct F&B payment of ${pay.amount} [${source}]`
          }).catch(() => {});
        }
      }

      // Additive: Notify guest for direct restaurant payments (cash/card/transfer) not already
      // covered by postToLedger (room-linked) or chargeGuestDepositForOrder (deposit wallet)
      const directPaymentCoveredByRoomLedger = Boolean(isRoomOrder && res && !isTargetRoomRestaurantBlocked);
      if (!directPaymentCoveredByRoomLedger && (res?.id || (effectiveGuestId && effectiveGuestId !== 'unknown'))) {
        try {
          const directNonDepositPayments = resolvedPayments.filter(
            (p) => p.amount > 0 && p.method !== 'room' && p.method !== 'deposit'
          );
          if (directNonDepositPayments.length > 0) {
            const totalDirectCashCardTransfer = directNonDepositPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
            const methodsSummary = Array.from(new Set(directNonDepositPayments.map((p) => String(p.method).toUpperCase()))).join(' / ');
            void notifyPlatformEvent({
              hotelId: hotel.id,
              eventType: 'payment.received',
              entityId: `fb_direct_${orderRef.id}`,
              reservationId: res?.id || undefined,
              guestId: effectiveGuestId !== 'unknown' ? effectiveGuestId : undefined,
              metadata: {
                amount: totalDirectCashCardTransfer,
                paymentMethod: methodsSummary,
                outletName: newOrder.outletName || 'Restaurant',
                billNumber,
                items: newOrder.items,
                roomNumber: newOrder.roomNumber && newOrder.roomNumber !== 'Walk-in' ? newOrder.roomNumber : undefined,
                reference: billNumber,
              },
            });
          }
        } catch {
          // Non-blocking
        }
      }

      // Log activity in background
      database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile?.uid,
        userEmail: profile?.email,
        userRole: profile?.role,
        action: 'F&B_ORDER_CREATED',
        resource: `Room ${newOrder.roomNumber}: ${newOrder.items}`,
        hotelId: hotel.id,
        module: 'F & B'
      }, {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'F&B order creation activity'
      }).catch(() => {});

      toast.success('F & B order created');
      setShowAddModal(false);
      setCart([]);
      setNewOrder({ 
        roomNumber: '', 
        tableId: '', 
        tableNumber: '', 
        guestId: '', 
        reservationId: '', 
        outletId: configuredOutlets[0]?.id || 'restaurant',
        outletName: configuredOutlets[0]?.name || 'Main Restaurant',
        orderType: 'dine_in',
        items: '', 
        notes: '', 
        category: 'all', 
        price: 0, 
        payments: [{ amount: 0, method: 'cash', settlementSource: 'F&B Outlet' }],
        discount: 0,
        discountType: 'fixed',
        discountReason: '',
        discountCode: ''
      });
    } catch (err: any) {
      console.error('Error in handleAddOrder:', err.message || safeStringify(err));
      toast.error(err.message || 'Failed to create order');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteOrder = async (orderId: string, roomNumber: string) => {
    if (!hotel?.id || !profile) return;

    if (!hasPermission(profile, 'delete_fb_orders', customRoles) && profile?.role !== 'hotelAdmin' && profile?.role !== 'superAdmin') {
      toast.error('Permission denied: You do not have permission to delete orders.');
      return;
    }

    if (!window.confirm(`Are you sure you want to delete order for Room ${roomNumber}? This action cannot be undone.`)) {
      return;
    }

    try {
      // If this order had a room charge, reverse/void the ledger debit to maintain folio balance accuracy
      try {
        const orderSnap = await getDoc(doc(db, 'hotels', hotel.id, 'kitchen_orders', orderId));
        if (orderSnap.exists()) {
          const oData = orderSnap.data() as any;
          if (oData.ledgerEntryId || (oData.roomChargedAmount && oData.roomChargedAmount > 0)) {
            let ledgerEntry: any = null;
            if (oData.ledgerEntryId) {
              const lSnap = await getDoc(doc(db, 'hotels', hotel.id, 'ledger', oData.ledgerEntryId));
              if (lSnap.exists()) {
                ledgerEntry = { id: lSnap.id, firestoreId: lSnap.id, ...lSnap.data() };
              }
            }
            if (!ledgerEntry && orderId) {
              const q = query(
                collection(db, 'hotels', hotel.id, 'ledger'),
                where('referenceId', '==', orderId)
              );
              const qSnap = await getDocs(q);
              const found = qSnap.docs.find(d => {
                const data = d.data() as any;
                return data.type === 'debit' && (data.category === 'F & B' || data.category === 'restaurant');
              });
              if (found) {
                ledgerEntry = { id: found.id, firestoreId: found.id, ...found.data() };
              }
            }
            if (ledgerEntry) {
              await voidLedgerEntry(hotel.id, ledgerEntry, profile.uid, {
                uid: profile.uid,
                email: profile.email,
                role: profile.role || 'staff',
                displayName: profile.displayName || (profile as any)?.name || 'Staff'
              });
            }
          }
        }
      } catch (voidErr) {
        console.warn('Could not void linked ledger entry on order deletion:', voidErr);
      }

      await database.safeDelete(doc(db, 'hotels', hotel.id, 'kitchen_orders', orderId), {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'F&B_ORDER_DELETED',
        details: `Deleted order for room ${roomNumber}`
      });
      
      // Log action
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile.uid,
        userEmail: profile.email,
        userRole: profile.role,
        action: 'F&B_ORDER_DELETED',
        resource: `Order ${orderId} (Room ${roomNumber})`,
        hotelId: hotel.id,
        module: 'F & B'
      }, {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'F&B order deletion activity'
      });
      
      toast.success('Order deleted successfully');
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `hotels/${hotel.id}/kitchen_orders/${orderId}`);
      toast.error('Failed to delete order');
    }
  };

  const handleVoidOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || !voidOrderModal || isVoiding) return;

    if (!hasPermission(profile, 'edit_fb_orders', customRoles) && profile?.role !== 'hotelAdmin' && profile?.role !== 'superAdmin') {
      toast.error('Permission denied: You do not have permission to void orders.');
      return;
    }

    if (!voidReason.trim()) {
      toast.error('Please enter a reason for voiding this order.');
      return;
    }

    setIsVoiding(true);
    try {
      const order = voidOrderModal;
      if (order.status === 'cancelled' || order.financialStatus === 'refunded') {
        toast.info('This order has already been cancelled and reversed.');
        setVoidOrderModal(null);
        return;
      }

      // 1. If charged to room, reverse the ledger debit using voidLedgerEntry
      let wasReversedViaRoomLedger = false;
      if ((order.roomChargedAmount && order.roomChargedAmount > 0) || order.ledgerEntryId) {
        let ledgerEntry: any = null;
        if (order.ledgerEntryId) {
          const lSnap = await getDoc(doc(db, 'hotels', hotel.id, 'ledger', order.ledgerEntryId));
          if (lSnap.exists()) {
            ledgerEntry = { id: lSnap.id, firestoreId: lSnap.id, ...lSnap.data() };
          }
        }
        if (!ledgerEntry && order?.id) {
          const q = query(
            collection(db, 'hotels', hotel.id, 'ledger'),
            where('referenceId', '==', order.id)
          );
          const qSnap = await getDocs(q);
          const found = qSnap.docs.find(d => {
            const data = d.data() as any;
            return data.type === 'debit' && (data.category === 'F & B' || data.category === 'restaurant');
          });
          if (found) {
            ledgerEntry = { id: found.id, firestoreId: found.id, ...found.data() };
          }
        }

        if (ledgerEntry) {
          await voidLedgerEntry(hotel.id, ledgerEntry, profile.uid, {
            uid: profile.uid,
            email: profile.email,
            role: profile.role || 'staff',
            displayName: profile.displayName || (profile as any)?.name || 'Staff'
          });
          wasReversedViaRoomLedger = true;
        }
      }

      // 2. Move money actually paid at outlet for this order into the guest account wallet (after balance reversal).
      // Falls back to finance expense ONLY for anonymous walk-in orders with no valid guest profile.
      const orderBreakdown = getOrderPaymentBreakdown(order);
      const alreadyRefundedAmt = Math.max(0, Number((order as any).refundAmount || 0));
      const directPaid = Math.max(0, Number((orderBreakdown.directPaid - alreadyRefundedAmt).toFixed(2)));

      const matchingRes =
        (order.reservationId ? reservations.find(r => r.id === order.reservationId) : undefined) ||
        (order.roomNumber && order.roomNumber !== 'Walk-in'
          ? (reservations.find(r => String(r.roomNumber).trim().toLowerCase() === String(order.roomNumber).trim().toLowerCase() && r.status === 'checked_in') ||
             reservations.find(r => String(r.roomNumber).trim().toLowerCase() === String(order.roomNumber).trim().toLowerCase()))
          : undefined);
      const resolvedGuestId =
        (order.guestId && order.guestId !== 'unknown' ? order.guestId : undefined) ||
        (matchingRes?.guestId && matchingRes.guestId !== 'unknown' ? matchingRes.guestId : undefined);

      const outletPayments = (Array.isArray(order.payments) ? order.payments : []).filter(
        p => p.method !== 'room' && !isFrontDeskPayment(p) && (p.amount || 0) > 0
      );
      const dominantOutletPayment =
        outletPayments.length > 0
          ? [...outletPayments].sort((a, b) => (b.amount || 0) - (a.amount || 0))[0]
          : null;
      const refundPaymentMethod =
        dominantOutletPayment?.method ||
        (order.paymentMethod && order.paymentMethod !== 'room' ? order.paymentMethod : 'cash');

      let movedToGuestWallet = false;
      if (directPaid > 0 && resolvedGuestId) {
        const walletRes = await creditGuestDepositFromReversal({
          hotelId: hotel.id,
          guestId: resolvedGuestId,
          amount: directPaid,
          paymentMethod: refundPaymentMethod,
          description: `Refund to Guest Account - Cancelled Order #${order.billNumber || order.id.slice(-6)} (${order.outletName || 'F&B'}) - ${voidReason.trim()}`,
          userContext: {
            uid: profile.uid,
            email: profile.email,
            role: profile.role || 'staff',
            displayName: profile.displayName || (profile as any)?.name || 'Staff',
          },
          sourceRefundRef: `refund_order_${order.id}`,
          reservationId: matchingRes?.id || order.reservationId,
          roomNumber: order.roomNumber,
          kitchenOrderId: order.id,
          billNumber: order.billNumber,
          referenceCode: order.billNumber || order.id.slice(-6),
          module: 'F & B',
        });
        movedToGuestWallet = Boolean(walletRes.credited || walletRes.alreadyCredited);
      }

      if (directPaid > 0 && !movedToGuestWallet) {
        await database.safeAdd(collection(db, 'hotels', hotel.id, 'finance'), {
          type: 'expense',
          amount: directPaid,
          category: 'F & B Refund',
          description: `Refund: Voided Order #${order.billNumber || order.id.slice(-6)} (${order.outletName || 'F&B'}) - Reason: ${voidReason.trim()}`,
          timestamp: new Date().toISOString(),
          paymentMethod: refundPaymentMethod || 'cash',
          settlementSource: 'F&B Outlet',
          referenceId: order.id,
          postedBy: profile.uid,
          processedBy: {
            uid: profile.uid,
            name: profile.displayName || (profile as any)?.name || 'Staff',
            role: profile.role || 'staff'
          }
        }, {
          hotelId: hotel.id,
          module: 'Finance',
          action: 'F&B_REFUND_RECORD',
          details: `Recorded refund expense of ${directPaid} for voided order ${order.id}`
        });
      }

      // 3. Mark kitchen order as cancelled/refunded
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'kitchen_orders', order.id), {
        status: 'cancelled',
        financialStatus: 'refunded',
        voidReason: voidReason.trim(),
        voidedBy: profile.uid,
        voidedByName: profile.displayName || (profile as any)?.name || 'Staff',
        voidedAt: new Date().toISOString(),
        refundAmount: Math.max(alreadyRefundedAmt, orderBreakdown.directPaid)
      }, {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'VOID_ORDER',
        details: `Voided order ${order.billNumber || order.id}: ${voidReason.trim()}`
      });

      // 4. Free table if assigned
      if (order.tableId) {
        await database.safeUpdate(doc(db, 'hotels', hotel.id, 'tables', order.tableId), {
          status: 'available',
          currentOrderId: null,
          currentGuestName: null,
          lastUpdated: new Date().toISOString()
        }, {
          hotelId: hotel.id,
          module: 'F & B',
          action: 'RELEASE_TABLE',
          details: `Freed table ${order.tableId} after order void`
        }).catch(() => {});
      }

      // 5. Activity log
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile.uid,
        userEmail: profile.email,
        userRole: profile.role,
        action: 'F&B_ORDER_VOIDED',
        resource: `Order ${order.billNumber || order.id}: ${voidReason.trim()}`,
        hotelId: hotel.id,
        module: 'F & B'
      }, {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Voided F&B order'
      });

      toast.success(`Order ${order.billNumber || '#' + order.id.slice(-6)} voided and financials reversed`);
      try {
        void notifyPlatformEvent({
          hotelId: hotel.id,
          eventType: 'fnb.order_voided',
          entityId: order.id,
          reservationId: order.reservationId || undefined,
          guestId: order.guestId && order.guestId !== 'unknown' ? order.guestId : undefined,
          metadata: {
            billNumber: order.billNumber || order.id.slice(-6),
            roomNumber: order.roomNumber || undefined,
            amount: order.totalAmount || order.price || 0,
            reason: voidReason.trim(),
            notifyGuest: !wasReversedViaRoomLedger,
          },
        });
      } catch {
        // Non-blocking email dispatch
      }
      setVoidOrderModal(null);
      setVoidReason('');
    } catch (err: any) {
      console.error('Error voiding order:', err);
      toast.error(err.message || 'Failed to void order');
    } finally {
      setIsVoiding(false);
    }
  };

  const updateOrderStatus = async (orderId: string, status: KitchenOrder['status']) => {
    if (!hotel?.id || !profile) return;

    if (!hasPermission(profile, 'edit_fb_orders', customRoles) && !hasPermission(profile, 'manage_kitchen', customRoles) && profile?.role !== 'hotelAdmin' && profile?.role !== 'superAdmin') {
      toast.error('Permission denied: You do not have permission to update orders.');
      return;
    }
    
    const updates: any = { status };
    if (status === 'preparing') updates.preparedAt = new Date().toISOString();
    if (status === 'ready') updates.readyAt = new Date().toISOString();
    if (status === 'delivered') updates.deliveredAt = new Date().toISOString();

    try {
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'kitchen_orders', orderId), updates, {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'F&B_ORDER_STATUS_UPDATE',
        details: `Set status to ${status} for order ${orderId}`
      });
      
      // Log action
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile?.uid,
        userEmail: profile?.email,
        userRole: profile?.role,
        action: 'F&B_ORDER_STATUS_UPDATE',
        resource: `Order ${orderId}: ${status}`,
        hotelId: hotel.id,
        module: 'F & B'
      }, {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'F&B status update activity'
      });
      toast.success(`Order status updated to ${status}`);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `hotels/${hotel.id}/kitchen_orders/${orderId}`);
      toast.error('Failed to update order status');
    }
  };

  // Direct Settlement in F&B Handlers
  const openSettleModal = (order: KitchenOrder, currentBalance: number) => {
    const orderTotal = order.totalAmount || order.price || 0;
    let paymentsList: { amount: number; method: string }[] = [];
    if (Array.isArray(order.payments) && order.payments.length > 0) {
      paymentsList = order.payments;
    } else if (order.paidAmount !== undefined && order.paidAmount > 0) {
      paymentsList = [{ amount: order.paidAmount, method: order.paymentMethod || 'cash' }];
    }
    const directPaid = paymentsList
      .filter(p => p.method !== 'room')
      .reduce((sum, p) => sum + (p.amount || 0), 0);

    const remaining = Math.max(0, currentBalance > 0 ? currentBalance : (orderTotal - directPaid));
    setSettleOrderModal(order);
    setSettleAmount(remaining);
    setSettleMethod('cash');
    setSettleSource('F&B Outlet');
    setSettleNotes('');
  };

  const handleSettleOrderPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || !settleOrderModal || isSettling) return;

    if (settleAmount <= 0) {
      toast.error('Please enter a valid payment amount greater than 0.');
      return;
    }

    const orderTotal = settleOrderModal.totalAmount || settleOrderModal.price || 0;

    // Calculate existing direct paid
    let currentPayments: { amount: number; method: string; date?: string; reference?: string }[] = [];
    if (Array.isArray(settleOrderModal.payments) && settleOrderModal.payments.length > 0) {
      currentPayments = settleOrderModal.payments.filter(p => (p.amount || 0) > 0 && p.method !== 'room');
    } else if (settleOrderModal.paidAmount !== undefined && settleOrderModal.paidAmount > 0 && settleOrderModal.paymentMethod !== 'room') {
      currentPayments = [{
        amount: settleOrderModal.paidAmount,
        method: settleOrderModal.paymentMethod || 'cash',
        date: settleOrderModal.timestamp
      }];
    }

    const prevDirectPaid = currentPayments.reduce((sum, p) => sum + (p.amount || 0), 0);
    const newDirectPaid = prevDirectPaid + settleAmount;

    const isRoomOrder = settleOrderModal.roomNumber && settleOrderModal.roomNumber !== 'Walk-in';
    const res = isRoomOrder 
      ? (reservations.find(r => String(r.roomNumber).trim().toLowerCase() === String(settleOrderModal.roomNumber).trim().toLowerCase() && r.status === 'checked_in') || 
         (settleOrderModal.reservationId ? reservations.find(r => r.id === settleOrderModal.reservationId) : undefined) ||
         reservations.find(r => r.guestId === settleOrderModal.guestId && r.status === 'checked_in') ||
         reservations.find(r => String(r.roomNumber).trim().toLowerCase() === String(settleOrderModal.roomNumber).trim().toLowerCase()))
      : undefined;
    const guestId = res?.guestId || settleOrderModal.guestId || 'unknown';

    // Direct Charge to Room flow from Settle Modal
    if (settleMethod === 'room') {
      if (!isRoomOrder || !res) {
        toast.error(`Cannot charge to room: Room ${settleOrderModal.roomNumber || 'Walk-in'} does not have an active checked-in guest.`);
        return;
      }
      if (res.status !== 'checked_in') {
        toast.error(`Cannot charge to room: Guest in Room ${res.roomNumber} is not currently checked in (${res.status}).`);
        return;
      }
      const targetRoom = findTargetRoomForOrder(rooms, {
        roomId: res.roomId,
        roomNumber: settleOrderModal.roomNumber,
        reservation: res,
      });
      if (isRoomRestaurantPostingBlocked(targetRoom)) {
        toast.error(RESTAURANT_POSTING_BLOCKED_MESSAGE);
        return;
      }
      setIsSettling(true);
      try {
        const billNo = settleOrderModal.billNumber || `FB-${settleOrderModal.id.slice(-6)}`;
        const settleTaxAmt = Number((settleOrderModal.taxAmount || 0).toFixed(2));
        const settlePreTax = Number((settleOrderModal.price || settleAmount).toFixed(2));
        const settleTaxDetails = Array.isArray((settleOrderModal as any).taxDetails) ? (settleOrderModal as any).taxDetails : undefined;
        const postedEntry = await postToLedger(hotel.id, guestId || res.guestId || 'unknown', res.id, {
          amount: settleAmount,
          type: 'debit',
          category: 'F & B',
          description: `${settleOrderModal.outletName || 'Restaurant'} — F&B Charge (Bill #${billNo}): ${settleOrderModal.items}${settleNotes ? ` - ${settleNotes}` : ''}`,
          referenceId: settleOrderModal.id,
          idempotencyKey: `FB_ROOM_${settleOrderModal.id}_${Date.now()}`,
          postedBy: profile.uid,
          skipAutomaticTax: true,
          outletName: settleOrderModal.outletName,
          billNumber: billNo,
          preTaxAmount: settlePreTax,
          taxAmount: settleTaxAmt,
          ...(settleTaxDetails ? { taxBreakdown: settleTaxDetails } : {}),
          totalOrderAmount: orderTotal,
          net_amount: settlePreTax,
          tax_amount: settleTaxAmt,
          gross_amount: Number(orderTotal.toFixed(2)),
          roomChargedAmount: (settleOrderModal.roomChargedAmount || 0) + settleAmount,
          directPaidAmount: prevDirectPaid,
          settlementSource: 'F&B Outlet'
        }, profile.uid, res.corporateId || undefined, 'cash', {
          uid: profile?.uid,
          email: profile?.email,
          role: profile?.role || 'staff',
          displayName: profile?.displayName || (profile as any)?.name || 'Staff'
        });

        const updatedPayments = [
          ...currentPayments,
          {
            amount: settleAmount,
            method: 'room',
            date: new Date().toISOString(),
            reference: settleNotes || 'Charged to Room Folio',
            settlementSource: 'F&B Outlet',
            processedBy: {
              uid: profile.uid,
              name: profile.displayName || (profile as any)?.name || 'Staff',
              role: profile.role || 'staff'
            }
          }
        ];

        await database.safeUpdate(doc(db, 'hotels', hotel.id, 'kitchen_orders', settleOrderModal.id), {
          payments: updatedPayments,
          roomChargedAmount: (settleOrderModal.roomChargedAmount || 0) + settleAmount,
          financialStatus: 'posted_to_room',
          ledgerEntryId: postedEntry?.id || settleOrderModal.ledgerEntryId,
          lastPaymentAt: new Date().toISOString()
        }, {
          hotelId: hotel.id,
          module: 'F & B',
          action: 'CHARGE_ORDER_TO_ROOM',
          details: `Transferred ${formatCurrency(settleAmount, currency, exchangeRate)} to Room ${res.roomNumber} folio`
        });

        await recalculateReservationAccountFromLedger(hotel.id, res.id).catch(() => {});

        toast.success(`Successfully charged ${formatCurrency(settleAmount, currency, exchangeRate)} to Room ${res.roomNumber} folio`);
        try {
          void notifyPlatformEvent({
            hotelId: hotel.id,
            eventType: 'fnb.order_posted',
            entityId: settleOrderModal.id,
            reservationId: res.id,
            guestId: guestId && guestId !== 'unknown' ? guestId : undefined,
            metadata: {
              billNumber: billNo,
              roomNumber: res.roomNumber || settleOrderModal.roomNumber || undefined,
              amount: settleAmount,
              outletName: settleOrderModal.outletName || 'Restaurant',
              items: settleOrderModal.items || undefined,
              description: `${settleOrderModal.outletName || 'Restaurant'} — F&B Charge (Bill #${billNo}): ${settleOrderModal.items || 'Restaurant Order'}`,
            },
          });
        } catch {
          // Non-blocking email dispatch
        }
        setSettleOrderModal(null);
      } catch (err: any) {
        console.error('Error charging F&B order to room:', err);
        toast.error(err.message || 'Failed to charge order to room');
      } finally {
        setIsSettling(false);
      }
      return;
    }

    const settleGuestObj = guestId && guestId !== 'unknown' ? guests.find(g => g.id === guestId) : undefined;
    if (settleMethod === 'deposit') {
      if (!settleGuestObj) {
        toast.error('No linked guest profile found to pay from Guest Account Deposit.');
        return;
      }
      const depValidation = validateDepositApplication(getAvailableGuestDeposit(settleGuestObj), settleAmount);
      if (!depValidation.isValid) {
        toast.error(depValidation.error || 'Insufficient Guest Account Deposit balance.');
        return;
      }
    }

    setIsSettling(true);
    try {
      if (settleMethod === 'deposit' && settleGuestObj) {
        await chargeGuestDepositForOrder(
          hotel.id,
          settleGuestObj.id,
          settleOrderModal.id,
          settleAmount,
          {
            uid: profile.uid,
            email: profile.email,
            displayName: profile.displayName || (profile as any)?.name || 'Staff',
            role: profile.role || 'staff'
          },
          {
            roomNumber: settleOrderModal.roomNumber || 'Walk-in',
            billNumber: settleOrderModal.billNumber || settleOrderModal.id.slice(-6),
            description: `${settleOrderModal.outletName || settleSource} Order Settlement (${settleOrderModal.roomNumber || 'Walk-in'}): ${settleOrderModal.items}`
          }
        );
      }

      const newPaymentRecord = {
        amount: settleAmount,
        method: settleMethod,
        date: new Date().toISOString(),
        reference: settleNotes || (settleMethod === 'deposit'
          ? `Paid from Guest Account Deposit [${settleSource}]`
          : `F&B Direct Settlement [${settleSource}] (${settleMethod.toUpperCase()})`),
        settlementSource: settleSource,
        processedBy: {
          uid: profile.uid,
          name: profile.displayName || (profile as any)?.name || 'Staff',
          role: profile.role || 'staff'
        }
      };

      const updatedPayments = [...currentPayments, newPaymentRecord];
      const remainingRoomCharge = Math.max(0, Number((orderTotal - newDirectPaid).toFixed(2)));
      
      // If room order and remaining uncollected balance exists, reflect remaining room charge
      if (isRoomOrder && remainingRoomCharge > 0) {
        updatedPayments.push({
          amount: remainingRoomCharge,
          method: 'room',
          date: new Date().toISOString(),
          reference: 'Charged to Room Folio'
        });
      }

      const newFinancialStatus = newDirectPaid >= orderTotal - 0.01 
        ? 'paid' 
        : (remainingRoomCharge > 0 ? (newDirectPaid > 0 ? 'partially_settled' : 'posted_to_room') : 'paid');

      // 1. Update Kitchen Order in Firestore
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'kitchen_orders', settleOrderModal.id), {
        payments: updatedPayments,
        paidAmount: newDirectPaid,
        directPaidAmount: newDirectPaid,
        roomChargedAmount: remainingRoomCharge,
        financialStatus: newFinancialStatus,
        settlementSource: settleSource,
        lastPaymentAt: new Date().toISOString()
      }, {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'SETTLE_ORDER_PAYMENT',
        details: `Settled ${formatCurrency(settleAmount, currency, exchangeRate)} [${settleSource}] via ${settleMethod} for Order ${settleOrderModal.id}`
      });

      // 2. Post to Hotel Finance Collection as Income (skip when paid from Guest Account Deposit since cash was recorded at deposit time)
      if (settleMethod !== 'deposit') {
        await database.safeAdd(collection(db, 'hotels', hotel.id, 'finance'), {
          type: 'income',
          amount: settleAmount,
          category: 'F & B Revenue',
          description: `F & B Direct Payment [${settleSource}] (${settleMethod.toUpperCase()}) - Room ${settleOrderModal.roomNumber || 'Walk-in'} (Order ${settleOrderModal.id.slice(-6)})${settleNotes ? `: ${settleNotes}` : ''}`,
          timestamp: new Date().toISOString(),
          paymentMethod: settleMethod,
          settlementSource: settleSource,
          referenceId: settleOrderModal.id,
          reservationId: res?.id || null,
          guestId: guestId !== 'unknown' ? guestId : null,
          postedBy: profile.uid,
          processedBy: {
            uid: profile.uid,
            name: profile.displayName || (profile as any)?.name || 'Staff',
            role: profile.role || 'staff'
          }
        }, {
          hotelId: hotel.id,
          module: 'Finance',
          action: 'F&B_INCOME_RECORD',
          details: `Recorded F&B direct payment of ${settleAmount} [${settleSource}]`
        });
      }

      // 3. If linked to an in-house room reservation and this order was previously charged to the room,
      // credit the guest ledger so room folio stays synchronized without creating unearned credits
      const wasChargedToRoom = Boolean(
        (settleOrderModal.roomChargedAmount && settleOrderModal.roomChargedAmount > 0) ||
        settleOrderModal.financialStatus === 'posted_to_room' ||
        settleOrderModal.ledgerEntryId ||
        (isRoomOrder && res)
      );
      if (wasChargedToRoom && isRoomOrder && res && guestId) {
        await postToLedger(hotel.id, guestId, res.id, {
          amount: settleAmount,
          type: 'credit',
          category: 'payment',
          description: settleMethod === 'deposit'
            ? `F & B Payment from Guest Account Deposit [${settleSource}]: ${settleOrderModal.items}${settleNotes ? ` - ${settleNotes}` : ''}`
            : `F & B Direct Payment [${settleSource}] (${settleMethod.toUpperCase()}): ${settleOrderModal.items}${settleNotes ? ` - ${settleNotes}` : ''}`,
          referenceId: `${settleOrderModal.id}_PAY_${Date.now()}`,
          postedBy: profile.uid,
          paymentMethod: settleMethod as any,
          fromGuestDeposit: settleMethod === 'deposit',
          settlementSource: settleSource,
          skipFinanceMirror: true
        }, profile.uid, res.corporateId || undefined, settleMethod as any, {
          uid: profile?.uid,
          email: profile?.email,
          role: profile?.role || 'staff',
          displayName: profile?.displayName || (profile as any)?.name || 'Staff'
        });

        // Re-synchronize authoritative reservation account balance
        await recalculateReservationAccountFromLedger(hotel.id, res.id).catch(() => {});
      } else if (settleMethod !== 'deposit' && (res?.id || (guestId && guestId !== 'unknown'))) {
        // Additive: Notify guest for direct outlet settlement not posted via room ledger or deposit wallet
        try {
          void notifyPlatformEvent({
            hotelId: hotel.id,
            eventType: 'payment.received',
            entityId: `fb_settle_${settleOrderModal.id}_${Math.round(newDirectPaid * 100)}`,
            reservationId: res?.id || undefined,
            guestId: guestId !== 'unknown' ? guestId : undefined,
            metadata: {
              amount: settleAmount,
              paymentMethod: String(settleMethod).toUpperCase(),
              outletName: settleOrderModal.outletName || settleSource || 'Restaurant',
              billNumber: settleOrderModal.billNumber || settleOrderModal.id.slice(-6),
              items: settleOrderModal.items,
              roomNumber: settleOrderModal.roomNumber && settleOrderModal.roomNumber !== 'Walk-in' ? settleOrderModal.roomNumber : undefined,
              reference: settleOrderModal.billNumber || settleOrderModal.id.slice(-6),
            },
          });
        } catch {
          // Non-blocking
        }
      }

      // 4. Log Activity
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile.uid,
        userEmail: profile.email,
        userRole: profile.role,
        action: 'F&B_ORDER_PAYMENT_RECORDED',
        resource: `Order ${settleOrderModal.id} (Room ${settleOrderModal.roomNumber}): ${formatCurrency(settleAmount, currency, exchangeRate)} via ${settleMethod}`,
        hotelId: hotel.id,
        module: 'F & B'
      }, {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Recorded F&B order direct settlement'
      });

      toast.success(`Payment of ${formatCurrency(settleAmount, currency, exchangeRate)} recorded successfully.`);
      setSettleOrderModal(null);
    } catch (err: any) {
      console.error('Error settling F&B order payment:', err);
      toast.error(err.message || 'Failed to record payment');
    } finally {
      setIsSettling(false);
    }
  };

  // Add Items Before Delivery Handlers
  const openAddItemsModal = (order: KitchenOrder) => {
    if (order.status === 'delivered') {
      toast.error('This order has already been delivered. No more items can be added after delivery.');
      return;
    }
    setAddItemsOrderModal(order);
    setAdditionalCart([]);
    setAddCategoryFilter('all');
    setAddSearchQuery('');
    setCustomAddItem({ name: '', price: 0 });
  };

  const addToAdditionalCart = (item: InventoryItem | { name: string; price: number; id?: string }) => {
    setAdditionalCart(prev => {
      const id = item.id || `custom-${Date.now()}`;
      const existing = prev.find(i => i.id === id || (i.name.toLowerCase() === item.name.toLowerCase() && i.id.startsWith('custom-')));
      if (existing) {
        return prev.map(i => (i.id === id || (i.name.toLowerCase() === item.name.toLowerCase() && i.id.startsWith('custom-'))) ? { ...i, quantity: i.quantity + 1 } : i);
      }
      return [...prev, { id: id, name: item.name, price: item.price, quantity: 1 }];
    });
  };

  const updateAdditionalCartQuantity = (id: string, delta: number) => {
    setAdditionalCart(prev => prev.map(i => {
      if (i.id === id) {
        const newQty = i.quantity + delta;
        return newQty > 0 ? { ...i, quantity: newQty } : null;
      }
      return i;
    }).filter(Boolean) as { id: string; name: string; price: number; quantity: number }[]);
  };

  const removeAdditionalCartItem = (id: string) => {
    setAdditionalCart(prev => prev.filter(i => i.id !== id));
  };

  const addCustomToAdditionalCart = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customAddItem.name.trim() || customAddItem.price <= 0) return;
    addToAdditionalCart({ name: customAddItem.name.trim(), price: customAddItem.price });
    setCustomAddItem({ name: '', price: 0 });
    toast.success('Custom item added');
  };

  const handleAddItemsToExistingOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile || !addItemsOrderModal || isAddingItems) return;

    // Strict constraint: After clicking delivered no more items can be added
    if (addItemsOrderModal.status === 'delivered') {
      toast.error('This order has already been marked as DELIVERED. No more items can be added.');
      setAddItemsOrderModal(null);
      return;
    }

    if (additionalCart.length === 0) {
      toast.error('Please select at least one item to add.');
      return;
    }

    const isRoomOrderPreCheck = Boolean(
      addItemsOrderModal.roomNumber && addItemsOrderModal.roomNumber !== 'Walk-in'
    );
    const resPreCheck = isRoomOrderPreCheck
      ? (reservations.find(r => r.roomNumber === addItemsOrderModal.roomNumber && r.status === 'checked_in') ||
         (addItemsOrderModal.reservationId ? reservations.find(r => r.id === addItemsOrderModal.reservationId) : undefined) ||
         reservations.find(r => r.id === addItemsOrderModal.guestId))
      : undefined;
    const isPostedToRoomOrder = Boolean(
      addItemsOrderModal.paymentMethod === 'room' ||
      addItemsOrderModal.financialStatus === 'posted_to_room' ||
      (addItemsOrderModal.roomChargedAmount || 0) > 0 ||
      (Array.isArray(addItemsOrderModal.payments) && addItemsOrderModal.payments.some(p => p.method === 'room'))
    );
    if (isRoomOrderPreCheck && resPreCheck && isPostedToRoomOrder) {
      const targetRoom = findTargetRoomForOrder(rooms, {
        roomId: resPreCheck.roomId,
        roomNumber: addItemsOrderModal.roomNumber,
        reservation: resPreCheck,
      });
      if (isRoomRestaurantPostingBlocked(targetRoom)) {
        toast.error(RESTAURANT_POSTING_BLOCKED_MESSAGE);
        return;
      }
    }

    setIsAddingItems(true);
    try {
      const additionalSubtotal = additionalCart.reduce((sum, item) => sum + (item.price * item.quantity), 0);
      const newSubtotal = (addItemsOrderModal.price || 0) + additionalSubtotal;

      // Calculate Taxes on new subtotal — preserve order's existing tax configuration if already recorded
      const existingOrderTaxDetails = Array.isArray((addItemsOrderModal as any).taxDetails)
        ? (addItemsOrderModal as any).taxDetails
        : [];
      const liveFnbTaxes = (hotel?.taxes || []).filter(t => {
        const status = (t.status || '').toLowerCase().trim();
        const category = (t.category || '').toLowerCase().trim();
        return status === 'active' && (category === 'restaurant' || category === 'f & b' || category === 'all');
      });
      const activeTaxes = existingOrderTaxDetails.length > 0
        ? existingOrderTaxDetails.map((td: any, idx: number) => ({
            id: td?.id || `order_tax_${idx}`,
            name: String(td?.name || 'Tax'),
            percentage: Number(td?.percentage) || 0,
            isInclusive: Boolean(td?.isInclusive),
            category: 'restaurant' as const,
            status: 'active' as const,
          }))
        : liveFnbTaxes;
      const exclusiveTaxes = activeTaxes.filter((t: any) => !t.isInclusive);
      const totalExclusiveTax = exclusiveTaxes.reduce((acc: number, t: any) => acc + (newSubtotal * (t.percentage / 100)), 0);
      const taxDetails = activeTaxes.map((t: any) => ({
        name: t.name,
        percentage: t.percentage,
        amount: t.isInclusive ? (newSubtotal - (newSubtotal / (1 + (t.percentage / 100)))) : (newSubtotal * (t.percentage / 100)),
        isInclusive: t.isInclusive
      }));

      // Respect existing discount if any
      let discountAmount = 0;
      const existingDiscount = (addItemsOrderModal as any).discount || 0;
      const existingDiscountType = (addItemsOrderModal as any).discountType || 'fixed';
      if (existingDiscount > 0) {
        if (existingDiscountType === 'percentage') {
          discountAmount = ((newSubtotal + totalExclusiveTax) * existingDiscount) / 100;
        } else {
          discountAmount = existingDiscount;
        }
      }

      const existingServiceCharge = Number((addItemsOrderModal as any).serviceChargeAmount || 0);
      const newFinalPrice = newSubtotal + totalExclusiveTax + existingServiceCharge - discountAmount;
      const previousTotal = addItemsOrderModal.totalAmount || addItemsOrderModal.price || 0;
      const incrementalCharge = newFinalPrice - previousTotal;

      // Merge itemsList
      const existingList: { id: string; name: string; price: number; quantity: number }[] = 
        Array.isArray(addItemsOrderModal.itemsList) && addItemsOrderModal.itemsList.length > 0
          ? [...addItemsOrderModal.itemsList]
          : [];

      const mergedList = [...existingList];
      for (const newItem of additionalCart) {
        const idx = mergedList.findIndex(i => i.id === newItem.id || i.name.toLowerCase() === newItem.name.toLowerCase());
        if (idx >= 0) {
          mergedList[idx] = {
            ...mergedList[idx],
            quantity: mergedList[idx].quantity + newItem.quantity
          };
        } else {
          mergedList.push({ ...newItem });
        }
      }

      const newItemsString = mergedList.map(i => `${i.quantity}x ${i.name}`).join(', ');
      const addedItemsString = additionalCart.map(i => `${i.quantity}x ${i.name}`).join(', ');

      // 1. Update Kitchen Order in Firestore
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'kitchen_orders', addItemsOrderModal.id), {
        itemsList: mergedList,
        items: newItemsString,
        price: newSubtotal,
        taxAmount: totalExclusiveTax,
        taxDetails: taxDetails,
        totalAmount: newFinalPrice,
        lastItemsAddedAt: new Date().toISOString()
      }, {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'ADD_ITEMS_TO_ORDER',
        details: `Added [${addedItemsString}] to Order ${addItemsOrderModal.id}`
      });

      // 2. If room order and reservation exists, post incremental debit to ledger
      const isRoomOrder = addItemsOrderModal.roomNumber && addItemsOrderModal.roomNumber !== 'Walk-in';
      const res = isRoomOrder 
        ? (reservations.find(r => r.roomNumber === addItemsOrderModal.roomNumber && r.status === 'checked_in') ||
           (addItemsOrderModal.reservationId ? reservations.find(r => r.id === addItemsOrderModal.reservationId) : undefined) ||
           reservations.find(r => r.id === addItemsOrderModal.guestId))
        : undefined;
      const guestId = addItemsOrderModal.guestId || res?.guestId;

      if (isRoomOrder && res && guestId && incrementalCharge > 0) {
        const billNo = addItemsOrderModal.billNumber || `FB-${addItemsOrderModal.id.slice(-6)}`;
        const prevTaxAmt = Number(addItemsOrderModal.taxAmount ?? Math.max(0, previousTotal - (addItemsOrderModal.price || 0))) || 0;
        const incrementalExclusiveTax = Math.max(0, Number((totalExclusiveTax - prevTaxAmt).toFixed(2)));
        const incrementalPreTax = Math.max(0, Number((incrementalCharge - incrementalExclusiveTax).toFixed(2)));
        const incrementalTaxBreakdown = activeTaxes.map(t => {
          const prevEntry = Array.isArray((addItemsOrderModal as any).taxDetails)
            ? (addItemsOrderModal as any).taxDetails.find((pt: any) => pt?.name === t.name)
            : undefined;
          const fullAmt = t.isInclusive
            ? (newSubtotal - (newSubtotal / (1 + (t.percentage / 100))))
            : (newSubtotal * (t.percentage / 100));
          const prevAmt = Number(prevEntry?.amount || 0);
          return {
            name: t.name,
            percentage: t.percentage,
            amount: Math.max(0, Number((fullAmt - prevAmt).toFixed(2))),
            isInclusive: t.isInclusive,
          };
        });
        const incTaxRate = activeTaxes.reduce((sum, t) => sum + (Number(t.percentage) || 0), 0);
        const incTaxMode = activeTaxes.length === 0 ? 'none' : activeTaxes.every(t => t.isInclusive) ? 'inclusive' : 'exclusive';
        const roundedIncCharge = Number(incrementalCharge.toFixed(2));

        await postToLedger(hotel.id, guestId, res.id, {
          amount: roundedIncCharge,
          type: 'debit',
          category: 'F & B',
          description: `F & B Order Additional Items (Room ${addItemsOrderModal.roomNumber}): ${addedItemsString}`,
          referenceId: `${addItemsOrderModal.id}_ADD_${Date.now()}`,
          idempotencyKey: `FB_ADD_${addItemsOrderModal.id}_${mergedList.length}_${Date.now()}`,
          postedBy: profile.uid,
          skipAutomaticTax: true,
          outletName: addItemsOrderModal.outletName,
          billNumber: billNo,
          preTaxAmount: incrementalPreTax,
          taxAmount: incrementalExclusiveTax,
          taxBreakdown: incrementalTaxBreakdown,
          totalOrderAmount: roundedIncCharge,
          net_amount: incrementalPreTax,
          tax_amount: incrementalExclusiveTax,
          gross_amount: roundedIncCharge,
          tax_mode: incTaxMode,
          tax_rate: incTaxRate,
          settlementSource: 'F&B Outlet'
        }, profile.uid, res.corporateId || undefined, 'cash', {
          uid: profile?.uid,
          email: profile?.email,
          role: profile?.role || 'staff',
          displayName: profile?.displayName || (profile as any)?.name || 'Staff'
        });
      }

      // 3. Log Activity
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile.uid,
        userEmail: profile.email,
        userRole: profile.role,
        action: 'F&B_ORDER_ITEMS_ADDED',
        resource: `Order ${addItemsOrderModal.id} (Room ${addItemsOrderModal.roomNumber}): Added ${addedItemsString} (+${formatCurrency(incrementalCharge, currency, exchangeRate)})`,
        hotelId: hotel.id,
        module: 'F & B'
      }, {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Added items to active F&B order'
      });

      toast.success(`Successfully added items to order #${addItemsOrderModal.id.slice(-6)}`);
      setAddItemsOrderModal(null);
      setAdditionalCart([]);
    } catch (err: any) {
      console.error('Error adding items to order:', err);
      toast.error(err.message || 'Failed to add items to order');
    } finally {
      setIsAddingItems(false);
    }
  };

  const todayStr = format(now, 'yyyy-MM-dd');

  const isMyDateToday = myDateFilter.mode === 'day' && myDateFilter.day === todayStr;

  const myDateRangeLabel = React.useMemo(() => {
    switch (myDateFilter.mode) {
      case 'day':
        return myDateFilter.day || todayStr;
      case 'month':
        return format(new Date(myDateFilter.year, myDateFilter.month, 1), 'MMM yyyy');
      case 'year':
        return String(myDateFilter.year);
      case 'range':
        return `${myDateFilter.startDate || '-'} to ${myDateFilter.endDate || '-'}`;
      case 'all':
      default:
        return 'All Time';
    }
  }, [myDateFilter, todayStr]);

  const isFrontDeskPayment = React.useCallback((p: any): boolean => {
    if (!p) return false;
    return (
      p.settlementSource === 'Front Desk' ||
      (typeof p.reference === 'string' && (p.reference.includes('Front Desk') || p.reference.includes('Corporate')))
    );
  }, []);

  const getOrderPaymentBreakdown = React.useCallback((o: KitchenOrder) => {
    const resList = allReservationsForTransfer.length > 0 ? allReservationsForTransfer : reservations;
    const resolved = resolveOrderFinancialPresentation(o, resList);
    return {
      orderTotal: resolved.orderTotal,
      cash: resolved.cash,
      card: resolved.card,
      transfer: resolved.transfer,
      deposit: resolved.deposit,
      otherOutlet: resolved.otherOutlet,
      directPaid: resolved.directPaid,
      roomCharged: resolved.roomCharged,
      frontDeskSettled: resolved.frontDeskSettled,
      roomPendingOnFolio: resolved.roomPendingOnFolio,
      totalPaidOrSettled: resolved.totalPaidOrSettled,
      isCompletelySettled: resolved.isCompletelySettled,
    };
  }, [allReservationsForTransfer, reservations]);

  const isOrderHandledByUser = React.useCallback((o: KitchenOrder) => {
    if (!profile?.uid) return false;
    if (o.cashierUid && o.cashierUid === profile.uid) return true;
    // Attribute direct F&B outlet payments handled by the user, NEVER Front Desk room folio settlements
    if (
      Array.isArray(o.payments) &&
      o.payments.some(p => p.processedBy?.uid === profile.uid && !isFrontDeskPayment(p) && p.method !== 'room')
    ) {
      return true;
    }
    if (!o.cashierUid && o.cashierName) {
      const candidates = [profile.displayName, (profile as any)?.name, profile.email]
        .filter(Boolean)
        .map(s => String(s).trim().toLowerCase());
      return candidates.includes(o.cashierName.trim().toLowerCase());
    }
    return false;
  }, [profile, isFrontDeskPayment]);

  // Scoped orders: Managers see all orders for the selected date filter; non-manager outlet staff see ONLY their own transactions for the selected date range
  const scopedOrders = React.useMemo(() => {
    if (isFandBManager) {
      return orders.filter(o => matchesDateFilter(o.timestamp, myDateFilter));
    }
    return orders.filter(o => isOrderHandledByUser(o) && matchesDateFilter(o.timestamp, myDateFilter));
  }, [orders, isFandBManager, isOrderHandledByUser, myDateFilter]);

  const summarizeOrdersList = React.useCallback((sourceOrders: KitchenOrder[], activeOutletId: string = 'all') => {
    const validForDate = sourceOrders.filter(o => o.status !== 'cancelled');
    const byOutlet: Record<string, { outletId: string; outletName: string; count: number; total: number; direct: number; room: number }> = {};

    for (const o of validForDate) {
      const { orderTotal, directPaid, roomCharged } = getOrderPaymentBreakdown(o);
      const oId = o.outletId || 'restaurant';
      const oName = o.outletName || configuredOutlets.find(x => x.id === oId)?.name || 'Main Restaurant';
      if (!byOutlet[oId]) {
        byOutlet[oId] = { outletId: oId, outletName: oName, count: 0, total: 0, direct: 0, room: 0 };
      }
      byOutlet[oId].count += 1;
      byOutlet[oId].total += orderTotal;
      byOutlet[oId].direct += directPaid;
      byOutlet[oId].room += roomCharged;
    }

    const matchingOrders = activeOutletId === 'all'
      ? validForDate
      : validForDate.filter(o => (o.outletId || 'restaurant') === activeOutletId);

    let totalGenerated = 0;
    let totalDirectPaid = 0;
    let totalCash = 0;
    let totalCard = 0;
    let totalTransfer = 0;
    let totalDeposit = 0;
    let totalRoomCharged = 0;

    for (const o of matchingOrders) {
      const { orderTotal, cash, card, transfer, deposit, directPaid, roomCharged } = getOrderPaymentBreakdown(o);
      totalGenerated += orderTotal;
      totalDirectPaid += directPaid;
      totalCash += cash;
      totalCard += card;
      totalTransfer += transfer;
      totalDeposit += deposit;
      totalRoomCharged += roomCharged;
    }

    return {
      orders: matchingOrders,
      allPeriodOrders: validForDate,
      count: matchingOrders.length,
      totalGenerated,
      totalDirectPaid,
      totalCash,
      totalCard,
      totalTransfer,
      totalDeposit,
      totalRoomCharged,
      byOutlet: Object.values(byOutlet).sort((a, b) => b.total - a.total)
    };
  }, [getOrderPaymentBreakdown, configuredOutlets]);

  // Logged-in user's personal sales summary across outlets for the selected date range
  const myDailyStats = React.useMemo(() => {
    const myTodayOrders = orders.filter(o =>
      o.status !== 'cancelled' &&
      isOrderHandledByUser(o) &&
      matchesDateFilter(o.timestamp, myDateFilter)
    );
    return summarizeOrdersList(myTodayOrders, 'all');
  }, [orders, isOrderHandledByUser, myDateFilter, summarizeOrdersList]);

  // Personal sales filtered by selected outlet in My Sales & Transactions / Orders tab
  const myOutletBannerStats = React.useMemo(() => {
    return summarizeOrdersList(myDailyStats.allPeriodOrders, outletFilter);
  }, [myDailyStats.allPeriodOrders, outletFilter, summarizeOrdersList]);

  // All-outlet sales summary for Managers/Admins matching the selected date filter & outlet filter
  const allOutletStats = React.useMemo(() => {
    const matchingOrders = orders.filter(o =>
      o.status !== 'cancelled' &&
      matchesDateFilter(o.timestamp, myDateFilter)
    );
    return summarizeOrdersList(matchingOrders, outletFilter);
  }, [orders, myDateFilter, outletFilter, summarizeOrdersList]);

  const bannerStats = isFandBManager ? allOutletStats : myOutletBannerStats;

  const scopedOutletOrders = React.useMemo(() => {
    return outletFilter === 'all'
      ? scopedOrders
      : scopedOrders.filter(o => (o.outletId || 'restaurant') === outletFilter);
  }, [scopedOrders, outletFilter]);

  const filteredOrders = scopedOutletOrders.filter(o => {
    const matchesFilter = filter === 'all' || o.status === filter;
    const matchesCategory = categoryFilter === 'all' || o.category === categoryFilter;
    const q = searchQuery.toLowerCase();
    const matchesSearch = !q ||
      (o.roomNumber || '').toLowerCase().includes(q) ||
      (o.items?.toLowerCase() || '').includes(q) ||
      (o.guestName?.toLowerCase() || '').includes(q) ||
      (o.billNumber?.toLowerCase() || '').includes(q) ||
      (o.cashierName?.toLowerCase() || '').includes(q) ||
      (o.outletName?.toLowerCase() || '').includes(q);
    return matchesFilter && matchesCategory && matchesSearch;
  });

  // F&B Orders Pagination
  const [ordersPage, setOrdersPage] = useState<number>(1);
  const [ordersPageSize, setOrdersPageSize] = useState<number>(12);

  useEffect(() => {
    setOrdersPage(1);
  }, [filter, categoryFilter, outletFilter, searchQuery, isFandBManager, myDateFilter]);

  useEffect(() => {
    setUserOutletPage(1);
    setCashiersPage(1);
    setRoomChargesPage(1);
    setDailyReconPage(1);
  }, [reportFilter.startDate, reportFilter.endDate, reportFilter.outlet, reportFilter.type, reconciliationSubTab, userOutletFilter, userOutletSearch, userOutletTodayOnly]);

  useEffect(() => {
    setMyTxPage(1);
  }, [myTxSearch, myTxOutletFilter, myDateFilter]);

  const paginatedOrders = React.useMemo(() => {
    const startIndex = (ordersPage - 1) * ordersPageSize;
    return filteredOrders.slice(startIndex, startIndex + ordersPageSize);
  }, [filteredOrders, ordersPage, ordersPageSize]);

  const paginatedTables = React.useMemo(() => {
    const startIndex = (tablesPage - 1) * tablesPageSize;
    return tables.slice(startIndex, startIndex + tablesPageSize);
  }, [tables, tablesPage, tablesPageSize]);

  const activeOrdersCount = scopedOutletOrders.filter(o => o.status !== 'delivered' && o.status !== 'cancelled').length;

  const stats = [
    { label: isFandBManager ? 'Active Orders' : 'My Active Orders', count: activeOrdersCount, icon: Utensils, color: 'text-blue-500' },
    { label: isFandBManager ? 'Preparing' : 'My Preparing', count: scopedOutletOrders.filter(o => o.status === 'preparing').length, icon: ChefHat, color: 'text-amber-500' },
    { label: isFandBManager ? 'Ready for Pickup' : 'My Ready', count: scopedOutletOrders.filter(o => o.status === 'ready').length, icon: Bell, color: 'text-emerald-500' },
  ];

  const getWaitTime = (timestamp: string) => {
    const diff = Math.floor((now.getTime() - new Date(timestamp).getTime()) / 60000);
    if (diff < 1) return 'Just now';
    if (diff < 60) return `${diff}m ago`;
    return `${Math.floor(diff / 60)}h ${diff % 60}m ago`;
  };

  const handleAddTable = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !profile) return;

    const tableData = {
      tableNumber: editingTable?.tableNumber || '',
      capacity: editingTable?.capacity || 4,
      status: editingTable?.status || 'available',
      totalSpend: editingTable?.totalSpend || 0,
      lastUpdated: new Date().toISOString()
    };

    try {
      if (editingTable?.id) {
        await database.safeUpdate(doc(db, 'hotels', hotel.id, 'tables', editingTable.id), tableData, {
          hotelId: hotel.id,
          module: 'F & B',
          action: 'TABLE_UPDATE',
          details: `Updated table ${tableData.tableNumber}`
        });
        toast.success('Table updated');
      } else {
        await database.safeAdd(collection(db, 'hotels', hotel.id, 'tables'), tableData, {
          hotelId: hotel.id,
          module: 'F & B',
          action: 'TABLE_CREATE',
          details: `Created table ${tableData.tableNumber}`
        });
        toast.success('Table added');
      }
      setShowTableModal(false);
      setEditingTable(null);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/tables`);
      toast.error('Failed to save table');
    }
  };

  const handleDeleteTable = async (tableId: string) => {
    if (!hotel?.id || !profile || !window.confirm('Are you sure you want to delete this table?')) return;

    try {
      await database.safeDelete(doc(db, 'hotels', hotel.id, 'tables', tableId), {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'TABLE_DELETE',
        details: `Deleted table ${tableId}`
      });
      toast.success('Table deleted');
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `hotels/${hotel.id}/tables/${tableId}`);
      toast.error('Failed to delete table');
    }
  };

  const handleClearTable = async (tableId: string) => {
    if (!hotel?.id || !profile || !window.confirm('Are you sure you want to clear this table? This will mark it as available.')) return;

    try {
      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'tables', tableId), {
        status: 'available',
        currentOrderId: '',
        currentGuestName: '',
        currentGuestId: '',
        currentReservationId: ''
      }, {
        hotelId: hotel.id,
        module: 'F & B',
        action: 'TABLE_CLEAR',
        details: `Cleared and reset table ${tableId}`
      });
      toast.success('Table cleared');
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `hotels/${hotel.id}/tables/${tableId}`);
      toast.error('Failed to clear table');
    }
  };

  const handleExport = () => {
    if (!hasPermission(profile, 'export_reports', customRoles) && profile?.role !== 'hotelAdmin' && profile?.role !== 'superAdmin') {
      toast.error('Permission denied: You do not have permission to export reports.');
      return;
    }
    const start = startOfDay(new Date(reportFilter.startDate));
    const end = endOfDay(new Date(reportFilter.endDate));

    const dataToExport = orders
      .filter(order => {
        const orderDate = new Date(order.timestamp);
        const matchesDate = orderDate >= start && orderDate <= end;
        const matchesType = reportFilter.type === 'all' || order.category === reportFilter.type;
        const activeOut = reportFilter.outlet !== 'all' ? reportFilter.outlet : userOutletFilter;
        const matchesOutlet = activeOut === 'all' || (order.outletId || 'restaurant') === activeOut;
        return matchesDate && matchesType && matchesOutlet;
      })
      .map(order => {
        const { orderTotal, directPaid, roomCharged, frontDeskSettled } = getOrderPaymentBreakdown(order);
        const totalSettled = Math.min(orderTotal, directPaid + frontDeskSettled);
        const sources = Array.from(new Set((order.payments || []).map(p => p.settlementSource).filter(Boolean)));
        const settlementSourceStr = sources.length > 0 ? sources.join(', ') : (order.settlementSource || 'F&B Outlet');

        return {
          Timestamp: new Date(order.timestamp).toLocaleString(),
          Room: order.roomNumber,
          Items: order.items,
          Category: order.category,
          Status: order.status,
          Price: order.price,
          'Total Amount': orderTotal,
          'Direct Paid (Outlet)': directPaid,
          'Charged to Room': roomCharged,
          'Settled via Front Desk': frontDeskSettled,
          'Amount Paid': totalSettled,
          Payment: order.paymentMethod,
          'Settlement Source': settlementSourceStr,
          Notes: order.notes || ''
        };
      });

    if (dataToExport.length === 0) {
      toast.info('No data found for the selected filters');
      return;
    }

    exportToCSV(dataToExport, `fandb_report_${reportFilter.startDate}_to_${reportFilter.endDate}.csv`);
    toast.success('F & B report exported successfully');
  };

  return (
    <div className="p-8 space-y-8">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-8">
        <div>
          <h1 className="text-3xl font-bold text-zinc-50 mb-2 tracking-tight">F & B Management</h1>
          <p className="text-zinc-400">Manage room service orders and F & B workflow</p>
        </div>
        <div className="flex items-center gap-3">
          {isFandBManager && (
            <div className="hidden md:flex items-center gap-2 bg-zinc-900 border border-zinc-800 p-1 rounded-xl">
              <select
                value={reportFilter.type}
                onChange={(e) => setReportFilter({ ...reportFilter, type: e.target.value as any })}
                className="bg-transparent text-xs text-zinc-400 font-bold px-2 py-1 focus:outline-none"
              >
                <option value="all">All Types</option>
                <option value="food">Food Only</option>
                <option value="drink">Drink Only</option>
                <option value="other">Other Only</option>
              </select>
              <div className="w-px h-4 bg-zinc-800" />
              <div className="relative flex items-center gap-1">
                <Calendar size={12} className="text-emerald-500 ml-1" />
                <input
                  type="date"
                  value={reportFilter.startDate}
                  onChange={(e) => setReportFilter({ ...reportFilter, startDate: e.target.value })}
                  className="bg-transparent text-xs text-zinc-400 font-bold px-1 py-1 focus:outline-none appearance-none"
                 
                />
              </div>
              <span className="text-zinc-600 text-xs">-</span>
              <div className="relative flex items-center gap-1">
                <Calendar size={12} className="text-emerald-500 ml-1" />
                <input
                  type="date"
                  value={reportFilter.endDate}
                  onChange={(e) => setReportFilter({ ...reportFilter, endDate: e.target.value })}
                  className="bg-transparent text-xs text-zinc-400 font-bold px-1 py-1 focus:outline-none appearance-none"
                 
                />
              </div>
            </div>
          )}
          {isFandBManager && (hasPermission(profile, 'export_reports', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
            <button 
              onClick={handleExport}
              className="flex items-center gap-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-50 px-4 py-2 rounded-xl font-medium transition-all active:scale-95"
            >
              <Download size={18} />
              <span className="hidden sm:inline">Export Report</span>
              <span className="sm:hidden">Export</span>
            </button>
          )}
          {(hasPermission(profile, 'create_fb_orders', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
            <button
              onClick={() => setShowAddModal(true)}
              className="flex items-center gap-2 bg-emerald-500 hover:bg-emerald-600 text-zinc-50 px-4 py-2 rounded-xl font-medium transition-all active:scale-95"
            >
              <Plus size={18} />
              New Order
            </button>
          )}
        </div>
      </div>
      
      {/* Mobile Report Filters */}
      {isFandBManager && (
        <div className="md:hidden flex flex-col gap-2 bg-zinc-900 border border-zinc-800 p-4 rounded-2xl mb-4">
          <p className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Report Filters</p>
          <div className="grid grid-cols-1 gap-3">
            <select
              value={reportFilter.type}
              onChange={(e) => setReportFilter({ ...reportFilter, type: e.target.value as any })}
              className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-xs text-zinc-50"
            >
              <option value="all">All Types</option>
              <option value="food">Food Only</option>
              <option value="drink">Drink Only</option>
              <option value="other">Other Only</option>
            </select>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="date"
                value={reportFilter.startDate}
                onChange={(e) => setReportFilter({ ...reportFilter, startDate: e.target.value })}
                className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-xs text-zinc-50"
              />
              <input
                type="date"
                value={reportFilter.endDate}
                onChange={(e) => setReportFilter({ ...reportFilter, endDate: e.target.value })}
                className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-xs text-zinc-50"
              />
            </div>
          </div>
        </div>
      )}

      <div className="flex items-center gap-4 border-b border-zinc-800 mb-6">
        <button
          onClick={() => setActiveTab('orders')}
          className={cn(
            "pb-4 px-2 text-sm font-bold transition-all relative",
            activeTab === 'orders' ? "text-emerald-500" : "text-zinc-500 hover:text-zinc-300"
          )}
        >
          {isFandBManager ? 'Orders' : 'My Daily Orders'}
          {activeTab === 'orders' && <motion.div layoutId="activeTab" className="absolute bottom-0 left-0 right-0 h-0.5 bg-emerald-500" />}
        </button>
        <button
          onClick={() => setActiveTab('tables')}
          className={cn(
            "pb-4 px-2 text-sm font-bold transition-all relative",
            activeTab === 'tables' ? "text-emerald-500" : "text-zinc-500 hover:text-zinc-300"
          )}
        >
          Tables
          {activeTab === 'tables' && <motion.div layoutId="activeTab" className="absolute bottom-0 left-0 right-0 h-0.5 bg-emerald-500" />}
        </button>
        <button
          onClick={() => setActiveTab('reconciliation')}
          className={cn(
            "pb-4 px-2 text-sm font-bold transition-all relative",
            activeTab === 'reconciliation' ? "text-emerald-500" : "text-zinc-500 hover:text-zinc-300"
          )}
        >
          {isFandBManager ? 'Financial Reconciliation & Audit' : 'My Daily Sales & Transactions'}
          {activeTab === 'reconciliation' && <motion.div layoutId="activeTab" className="absolute bottom-0 left-0 right-0 h-0.5 bg-emerald-500" />}
        </button>
      </div>

      {activeTab === 'orders' ? (
        <>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-6">
            {stats.map((stat) => (
              <div key={stat.label} className="bg-zinc-900 border border-zinc-800 p-6 rounded-2xl">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-zinc-400 text-sm font-medium">{stat.label}</span>
                  <stat.icon className={stat.color} size={20} />
                </div>
                <div className="text-2xl font-bold text-zinc-50">{stat.count}</div>
              </div>
            ))}
          </div>

          {/* Sales & Outlet Earnings Banner (Full F&B Summary for Managers; Personal Scope for Staff) */}
          <div className="bg-zinc-900/80 border border-zinc-800 rounded-2xl p-5 mb-6 space-y-4">
            <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-bold uppercase tracking-wider text-emerald-400">
                    {isFandBManager
                      ? (isMyDateToday ? `F&B Daily Sales (${myDateRangeLabel})` : `F&B Sales Summary (${myDateRangeLabel})`)
                      : (isMyDateToday ? `My Daily Sales (${myDateRangeLabel})` : `My Sales (${myDateRangeLabel})`)}
                  </span>
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-300 font-medium">
                    {profile?.displayName || (profile as any)?.name || profile?.email || 'Staff'}
                  </span>
                  {isFandBManager ? (
                    <>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-semibold">
                        {outletFilter === 'all'
                          ? 'All Outlets'
                          : configuredOutlets.find(o => o.id === outletFilter)?.name || outletFilter}
                      </span>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-300 border border-zinc-700 font-medium">
                        My Orders: {myDailyStats.count} ({formatCurrency(myDailyStats.totalGenerated, currency, exchangeRate)})
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-400 border border-blue-500/20 font-semibold">
                        Personal Scope
                      </span>
                      {outletFilter !== 'all' && (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-semibold">
                          {configuredOutlets.find(o => o.id === outletFilter)?.name || outletFilter}
                        </span>
                      )}
                    </>
                  )}
                </div>
                <p className="text-xs text-zinc-500 mt-0.5">
                  {isFandBManager
                    ? `All orders and total revenue generated for ${isMyDateToday ? 'today' : myDateRangeLabel} (${outletFilter === 'all' ? 'all F&B outlets' : configuredOutlets.find(o => o.id === outletFilter)?.name || outletFilter})`
                    : `Your orders and total revenue generated for ${isMyDateToday ? 'today' : myDateRangeLabel} (${outletFilter === 'all' ? 'across F&B outlets' : configuredOutlets.find(o => o.id === outletFilter)?.name || outletFilter})`}
                </p>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="bg-zinc-950 border border-zinc-800/80 rounded-xl px-3.5 py-2">
                  <div className="text-[10px] uppercase font-bold text-zinc-500">
                    {isMyDateToday ? 'Orders Today' : 'Orders'}
                  </div>
                  <div className="text-base font-black text-zinc-100">{bannerStats.count}</div>
                </div>
                <div className="bg-zinc-950 border border-zinc-800/80 rounded-xl px-3.5 py-2">
                  <div className="text-[10px] uppercase font-bold text-zinc-500">
                    {isMyDateToday ? 'Total Made Today' : 'Total Made'}
                  </div>
                  <div className="text-base font-black text-emerald-400">
                    {formatCurrency(bannerStats.totalGenerated, currency, exchangeRate)}
                  </div>
                </div>
                <div className="bg-zinc-950 border border-zinc-800/80 rounded-xl px-3.5 py-2">
                  <div className="text-[10px] uppercase font-bold text-zinc-500">Direct Collected</div>
                  <div className="text-base font-black text-zinc-100">
                    {formatCurrency(bannerStats.totalDirectPaid, currency, exchangeRate)}
                  </div>
                </div>
                <div className="bg-zinc-950 border border-zinc-800/80 rounded-xl px-3.5 py-2">
                  <div className="text-[10px] uppercase font-bold text-zinc-500">Charged to Room</div>
                  <div className="text-base font-black text-amber-400">
                    {formatCurrency(bannerStats.totalRoomCharged, currency, exchangeRate)}
                  </div>
                </div>
              </div>
            </div>

            <div className="pt-3 border-t border-zinc-800/80 flex flex-wrap items-center justify-between gap-3">
              <DateFilterControl
                value={myDateFilter}
                onChange={setMyDateFilter}
                compact
              />
              {bannerStats.byOutlet.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 mr-1">
                    {isFandBManager
                      ? (isMyDateToday ? 'Outlets Today:' : 'Outlets:')
                      : (isMyDateToday ? 'My Outlets Today:' : 'My Outlets:')}
                  </span>
                  {bannerStats.byOutlet.map(ob => {
                    const isSelectedOutlet = outletFilter === ob.outletId;
                    return (
                      <button
                        type="button"
                        key={ob.outletId}
                        onClick={() => setOutletFilter(prev => prev === ob.outletId ? 'all' : ob.outletId)}
                        className={cn(
                          "inline-flex items-center gap-2 px-2.5 py-1 rounded-lg border text-xs transition-colors",
                          isSelectedOutlet
                            ? "bg-emerald-500/15 border-emerald-500/50 text-emerald-300"
                            : "bg-zinc-950 border-zinc-800 hover:border-zinc-700 text-zinc-200"
                        )}
                        title={isSelectedOutlet ? 'Click to show all outlets' : `Filter by ${ob.outletName}`}
                      >
                        <span className="font-bold">{ob.outletName}</span>
                        <span className="text-zinc-500">({ob.count})</span>
                        <span className="font-mono font-bold text-emerald-400">{formatCurrency(ob.total, currency, exchangeRate)}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-col md:flex-row items-center gap-4 mb-6">
            <div className="relative flex-1 w-full">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" size={18} />
              <input
                type="text"
                placeholder="Search by room, guest, bill #, staff, outlet or items..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full bg-zinc-900 border border-zinc-800 rounded-xl pl-10 pr-4 py-2 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
              />
            </div>
            <select
              value={outletFilter}
              onChange={(e) => setOutletFilter(e.target.value)}
              className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2 text-xs font-bold text-zinc-200 focus:outline-none focus:border-emerald-500/50 w-full md:w-auto"
            >
              <option value="all">All Outlets</option>
              {configuredOutlets.map(outlet => (
                <option key={outlet.id} value={outlet.id}>{outlet.name}</option>
              ))}
            </select>
            <div className="flex flex-wrap items-center gap-2 bg-zinc-900 border border-zinc-800 p-1 rounded-xl w-full md:w-auto">
              {(['all', 'pending', 'preparing', 'ready', 'delivered'] as const).map((f) => (
                <button
                  key={f}
                  onClick={() => setFilter(f)}
                  className={cn(
                    "px-3 py-1.5 rounded-lg text-xs font-medium capitalize transition-all whitespace-nowrap",
                    filter === f ? "bg-zinc-800 text-zinc-50" : "text-zinc-500 hover:text-zinc-300"
                  )}
                >
                  {f}
                </button>
              ))}
              <div className="w-px h-4 bg-zinc-800 mx-1" />
              {(['all', 'food', 'drink', 'other'] as const).map((c) => (
                <button
                  key={c}
                  onClick={() => setCategoryFilter(c)}
                  className={cn(
                    "px-3 py-1.5 rounded-lg text-xs font-medium capitalize transition-all whitespace-nowrap",
                    categoryFilter === c ? "bg-emerald-500/10 text-emerald-500" : "text-zinc-500 hover:text-zinc-300"
                  )}
                >
                  {c}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            <AnimatePresence mode="popLayout">
              {filteredOrders.length === 0 ? (
                <div className="col-span-full py-12 text-center text-zinc-500 bg-zinc-900/50 border border-dashed border-zinc-800 rounded-2xl">
                  <UtensilsCrossed size={48} className="mx-auto text-zinc-700 mb-4" />
                  <p>No orders found</p>
                </div>
              ) : (
                paginatedOrders.map((order) => {
                  const resList = allReservationsForTransfer.length > 0 ? allReservationsForTransfer : reservations;
                  const resolved = resolveOrderFinancialPresentation(order, resList);
                  const orderTotal = resolved.orderTotal;
                  const outletDirectPaid = resolved.directPaid;
                  const frontDeskSettled = resolved.frontDeskSettled;
                  const roomCharged = resolved.roomCharged;
                  const roomPendingOnFolio = resolved.roomPendingOnFolio;
                  const totalPaidByGuest = resolved.totalPaidOrSettled;
                  const isCompletelySettled = resolved.isCompletelySettled;
                  const weOweGuest = resolved.weOweGuest;
                  const unsettledBalance = isCompletelySettled ? 0 : resolved.balanceDue;
                  const balanceOwing = resolved.balanceOwingUnposted;
                  const orderTransferInfo = resolveTransferInfo({
                    reservationId: order.reservationId,
                    orderRoomNumber: order.roomNumber,
                    orderTimestamp: order.timestamp,
                  });

                  return (
                    <motion.div
                      key={order.id}
                      layout
                      initial={{ opacity: 0, scale: 0.9 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.9 }}
                      className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden flex flex-col"
                    >
                    <div className="p-5 flex-1">
                      <div className="flex items-center justify-between mb-4">
                        <div className="flex items-center gap-2">
                          <div className="w-10 h-10 bg-zinc-800 rounded-xl flex items-center justify-center text-zinc-50 font-bold">
                            {order.roomNumber === 'Walk-in' ? 'W' : order.roomNumber}
                          </div>
                          <div>
                            <div className="text-xs text-zinc-500 font-medium uppercase tracking-wider flex items-center gap-1.5 flex-wrap">
                              <span>{order.roomNumber === 'Walk-in' ? (order.tableNumber ? `Table ${order.tableNumber}` : 'Walk-in') : `Room ${order.roomNumber}`}</span>
                              {order.billNumber && (
                                <span className="px-1.5 py-0.5 rounded bg-zinc-800 text-[9px] font-mono font-bold text-zinc-300">
                                  {order.billNumber}
                                </span>
                              )}
                            </div>
                            {orderTransferInfo && (
                              <div
                                className="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[9px] font-bold"
                                title={orderTransferInfo.detailText}
                              >
                                <ArrowLeftRight size={10} className="shrink-0" />
                                <span>{orderTransferInfo.badgeText}</span>
                              </div>
                            )}
                            {orderTransferInfo?.isOrderOnFormerRoom && (
                              <div className="text-[9px] text-amber-300/80 font-medium mt-0.5">
                                Guest now in Room {orderTransferInfo.currentRoomNumber}
                              </div>
                            )}
                            <div className="text-[10px] text-zinc-300 font-bold flex items-center gap-1">
                              <span>{order.guestName}</span>
                              {order.outletName && (
                                <span className="text-[9px] font-semibold text-emerald-400/80 bg-emerald-500/10 px-1 rounded">
                                  {order.outletName}
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-zinc-500 flex items-center gap-1.5 flex-wrap">
                              <span className="flex items-center gap-1">
                                <Clock size={10} />
                                {getWaitTime(order.timestamp)}
                              </span>
                              {order.cashierName && (
                                <span className="text-[9px] text-zinc-400 bg-zinc-800/80 px-1.5 py-0.5 rounded">
                                  By {order.cashierName}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          {order.status !== 'cancelled' && (hasPermission(profile, 'edit_fb_orders', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                            <button
                              onClick={() => {
                                setVoidOrderModal(order);
                                setVoidReason('');
                              }}
                              className="p-1.5 hover:bg-red-500/10 text-zinc-500 hover:text-red-400 rounded-lg transition-colors text-[10px] font-bold uppercase flex items-center gap-1"
                              title="Void Order & Reconcile"
                            >
                              <AlertTriangle size={13} />
                              <span>Void</span>
                            </button>
                          )}
                          {(hasPermission(profile, 'delete_fb_orders', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                            <button
                              onClick={() => handleDeleteOrder(order.id, order.roomNumber)}
                              className="p-1.5 hover:bg-red-500/10 text-zinc-600 hover:text-red-500 rounded-lg transition-colors"
                              title="Delete Order"
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                          <div className={cn(
                            "px-2 py-1 rounded text-[10px] font-bold uppercase tracking-wider flex items-center gap-1",
                            order.status === 'pending' ? "bg-blue-500/10 text-blue-500" :
                            order.status === 'preparing' ? "bg-amber-500/10 text-amber-500" :
                            order.status === 'ready' ? "bg-emerald-500/10 text-emerald-500" :
                            order.status === 'cancelled' ? "bg-red-500/10 text-red-400" :
                            "bg-zinc-800 text-zinc-500"
                          )}>
                            {order.status === 'preparing' && <RefreshCw size={10} className="animate-spin" />}
                            {order.status}
                          </div>
                        </div>
                      </div>

                      <div className="space-y-3">
                        <div className="flex items-center gap-2 mb-1">
                          {order.category === 'food' ? <Pizza size={14} className="text-amber-500" /> :
                           order.category === 'drink' ? <Coffee size={14} className="text-blue-500" /> :
                           <MoreHorizontal size={14} className="text-zinc-500" />}
                          <span className="text-[10px] text-zinc-500 font-bold uppercase tracking-wider">{order.category}</span>
                        </div>
                        <div>
                          <p className="text-sm text-zinc-50 leading-relaxed font-medium">{order.items}</p>
                        </div>
                        <div className="space-y-1 pt-2 border-t border-zinc-800/50">
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] text-zinc-500 uppercase font-bold tracking-wider">Subtotal</span>
                            <span className="text-xs font-bold text-zinc-300">{formatCurrency(order.price, currency, exchangeRate)}</span>
                          </div>
                          
                          {order.taxDetails?.map((tax, idx) => (
                            <div key={idx} className="flex items-center justify-between">
                              <span className={cn(
                                "text-[9px] font-bold uppercase",
                                tax.isInclusive ? "text-blue-400 opacity-60" : "text-emerald-400 opacity-60"
                              )}>
                                {tax.name} ({tax.percentage}%) {tax.isInclusive ? '[Incl.]' : '[Excl.]'}
                              </span>
                              <span className="text-[9px] font-bold text-zinc-500">
                                {tax.isInclusive ? '' : '+'}{formatCurrency(tax.amount, currency, exchangeRate)}
                              </span>
                            </div>
                          ))}

                              <div className="space-y-1.5 pt-2 mt-2 border-t border-zinc-800/30">
                                <div className="flex items-center justify-between">
                                  <span className="text-[10px] text-zinc-400 font-bold uppercase tracking-wider">Grand Total</span>
                                  <span className="text-sm font-black text-emerald-400">{formatCurrency(orderTotal, currency, exchangeRate)}</span>
                                </div>

                                {(outletDirectPaid > 0 || !resolved.hasRoomLinkage) && (
                                  <div className="text-zinc-400">
                                    <div className="flex items-center justify-between">
                                      <span className="text-[10px] font-semibold uppercase tracking-wider">Paid at Outlet</span>
                                      <span className={cn("font-bold text-xs", outletDirectPaid > 0 ? "text-emerald-400" : "text-zinc-500")}>
                                        {formatCurrency(outletDirectPaid, currency, exchangeRate)}
                                      </span>
                                    </div>
                                    {resolved.outletPayments.length > 0 && (
                                      <div className="flex flex-wrap gap-1 mt-1 justify-end">
                                        {resolved.outletPayments.map((p, idx) => (
                                          <span key={idx} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-zinc-800 text-[9px] text-zinc-300 border border-zinc-750">
                                            <span className="capitalize">{p.method}</span>
                                            <span className="text-[8px] font-bold px-1 rounded bg-zinc-700 text-emerald-400">
                                              {p.settlementSource || 'F&B Outlet'}
                                            </span>
                                          </span>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                )}

                                {roomCharged > 0 && (
                                  <div className="text-zinc-400">
                                    <div className="flex items-center justify-between">
                                      <span className="text-[10px] font-semibold uppercase tracking-wider">Charged to Room</span>
                                      <span className="font-bold text-xs text-blue-400">
                                        {formatCurrency(roomCharged, currency, exchangeRate)}
                                      </span>
                                    </div>
                                    <div className="flex flex-wrap gap-1 mt-1 justify-end">
                                      {frontDeskSettled > 0 && (
                                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-500/10 text-[9px] text-blue-300 border border-blue-500/20">
                                          Settled at Front Desk: {formatCurrency(frontDeskSettled, currency, exchangeRate)}
                                        </span>
                                      )}
                                      {roomPendingOnFolio > 0.01 && (
                                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/10 text-[9px] text-amber-300 border border-amber-500/20">
                                          Pending on Folio: {formatCurrency(roomPendingOnFolio, currency, exchangeRate)}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                )}

                                {totalPaidByGuest > 0 && (roomCharged > 0 || !isCompletelySettled) && (
                                  <div className="flex items-center justify-between text-zinc-300 pt-1 border-t border-zinc-800/40">
                                    <span className="text-[10px] font-bold uppercase tracking-wider">Total Paid / Settled</span>
                                    <span className="font-black text-xs text-emerald-400">
                                      {formatCurrency(totalPaidByGuest, currency, exchangeRate)}
                                    </span>
                                  </div>
                                )}

                                {isCompletelySettled ? (
                                  <div className="flex items-center justify-between p-1.5 mt-1 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-[10px] font-bold uppercase tracking-wider">
                                    <span className="flex items-center gap-1">
                                      <CheckCircle2 size={12} /> Completely Settled
                                    </span>
                                    <span>
                                      {frontDeskSettled > 0 && outletDirectPaid > 0
                                        ? 'Outlet & Front Desk'
                                        : frontDeskSettled > 0
                                        ? 'Settled via Front Desk'
                                        : 'Fully Paid'}
                                    </span>
                                  </div>
                                ) : balanceOwing > 0.01 ? (
                                  <div className="flex items-center justify-between p-2 mt-1 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 font-bold">
                                    <span className="text-[10px] uppercase tracking-wider flex items-center gap-1">
                                      <AlertCircle size={12} /> Owing / Balance Due
                                    </span>
                                    <div className="flex items-center gap-2">
                                      <span className="text-xs">{formatCurrency(unsettledBalance, currency, exchangeRate)}</span>
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          openSettleModal(order, unsettledBalance);
                                        }}
                                        className="px-2 py-0.5 bg-emerald-500 hover:bg-emerald-400 text-black text-[10px] font-black uppercase rounded-lg shadow transition-all active:scale-95 flex items-center gap-1"
                                        title="Settle directly in F&B"
                                      >
                                        <DollarSign size={11} /> Settle
                                      </button>
                                    </div>
                                  </div>
                                ) : roomPendingOnFolio > 0.01 ? (
                                  <div className="flex items-center justify-between p-2 mt-1 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-400 font-bold">
                                    <div className="flex flex-col">
                                      <span className="text-[10px] uppercase tracking-wider flex items-center gap-1 font-bold text-amber-400">
                                        <Clock size={12} /> Pending Settlement
                                      </span>
                                      <span className="text-[9px] text-zinc-400 font-normal">
                                        {formatCurrency(unsettledBalance, currency, exchangeRate)} charged to room folio
                                      </span>
                                    </div>
                                    <div className="flex items-center gap-2">
                                      <span className="text-xs font-black text-amber-300">{formatCurrency(unsettledBalance, currency, exchangeRate)}</span>
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          openSettleModal(order, unsettledBalance);
                                        }}
                                        className="px-2.5 py-1 bg-emerald-500 hover:bg-emerald-400 text-black text-[10px] font-black uppercase rounded-lg shadow transition-all active:scale-95 flex items-center gap-1"
                                        title="Settle remaining balance in F&B"
                                      >
                                        <DollarSign size={11} /> Settle
                                      </button>
                                    </div>
                                  </div>
                                ) : weOweGuest > 0.01 ? (
                                  <div className="flex items-center justify-between p-2 mt-1 rounded-xl bg-cyan-500/10 border border-cyan-500/20 text-cyan-400 font-bold">
                                    <span className="text-[10px] uppercase tracking-wider flex items-center gap-1">
                                      <CheckCircle2 size={12} /> We Owe Guest (Change)
                                    </span>
                                    <span className="text-xs">{formatCurrency(weOweGuest, currency, exchangeRate)}</span>
                                  </div>
                                ) : (
                                  <div className="flex items-center justify-between p-1.5 mt-1 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-[10px] font-bold uppercase tracking-wider">
                                    <span className="flex items-center gap-1">
                                      <CheckCircle2 size={12} /> Completely Settled
                                    </span>
                                    <span>{frontDeskSettled > 0 ? 'Settled via Front Desk' : 'Fully Paid'}</span>
                                  </div>
                                )}
                              </div>
                        </div>
                        {order.notes && (
                          <div className="bg-zinc-950 p-3 rounded-xl border border-zinc-800">
                            <div className="text-[10px] text-zinc-500 font-bold uppercase tracking-wider mb-1">Notes</div>
                            <p className="text-xs text-zinc-400 italic">{order.notes}</p>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="p-3 bg-zinc-950 border-t border-zinc-800 grid grid-cols-1 gap-2">
                      {order.status !== 'delivered' ? (
                        <>
                          {(hasPermission(profile, 'edit_fb_orders', customRoles) || hasPermission(profile, 'manage_kitchen', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                            <>
                              {order.status === 'pending' && (
                                <button
                                  onClick={() => updateOrderStatus(order.id, 'preparing')}
                                  className="flex items-center justify-center gap-2 bg-amber-500/10 hover:bg-amber-500/20 text-amber-500 py-2 rounded-xl text-xs font-bold transition-colors"
                                >
                                  <ChefHat size={14} />
                                  Start Preparing
                                </button>
                              )}
                              {order.status === 'preparing' && (
                                <button
                                  onClick={() => updateOrderStatus(order.id, 'ready')}
                                  className="flex items-center justify-center gap-2 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-500 py-2 rounded-xl text-xs font-bold transition-colors"
                                >
                                  <Bell size={14} />
                                  Mark as Ready
                                </button>
                              )}
                              {order.status === 'ready' && (
                                <button
                                  onClick={() => updateOrderStatus(order.id, 'delivered')}
                                  className="flex items-center justify-center gap-2 bg-emerald-500 hover:bg-emerald-600 text-zinc-50 py-2 rounded-xl text-xs font-bold transition-all active:scale-95"
                                >
                                  <CheckCircle2 size={14} />
                                  Confirm Delivery
                                </button>
                              )}
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => openAddItemsModal(order)}
                            className="flex items-center justify-center gap-2 bg-blue-500/10 hover:bg-blue-500/20 text-blue-400 border border-blue-500/20 py-2 rounded-xl text-xs font-bold transition-all active:scale-95"
                          >
                            <PlusCircle size={14} />
                            Add More Items
                          </button>
                        </>
                      ) : (
                        <div className="flex items-center justify-center gap-2 py-2 px-3 rounded-xl bg-zinc-900 border border-zinc-800/80 text-zinc-400 text-xs font-medium">
                          <Lock size={13} className="text-zinc-500" />
                          <span>Delivered • Receipt Finalized</span>
                        </div>
                      )}

                      {/* Direct settlement button: until it is completely settled, the settlement button should not go out */}
                      {unsettledBalance > 0.01 && (
                        <button
                          type="button"
                          onClick={() => openSettleModal(order, unsettledBalance)}
                          className="flex items-center justify-center gap-2 bg-emerald-500 hover:bg-emerald-400 text-black py-2.5 rounded-xl text-xs font-black transition-all shadow-lg active:scale-95"
                        >
                          <DollarSign size={14} />
                          Settle Payment ({formatCurrency(unsettledBalance, currency, exchangeRate)})
                        </button>
                      )}

                      <button
                        onClick={() => setPrintingOrder(order)}
                        className="flex items-center justify-center gap-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-400 hover:text-zinc-50 py-2 rounded-xl text-xs font-bold transition-all active:scale-95"
                      >
                        <Printer size={14} />
                        Print Docket
                      </button>
                    </div>
                  </motion.div>
                );
              })
              )}
            </AnimatePresence>
          </div>
          <Pagination
            currentPage={ordersPage}
            totalItems={filteredOrders.length}
            pageSize={ordersPageSize}
            onPageChange={setOrdersPage}
            onPageSizeChange={setOrdersPageSize}
            pageSizeOptions={[6, 12, 24, 48]}
            itemLabel="orders"
          />
        </>
      ) : activeTab === 'tables' ? (
        <div className="space-y-6">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-xl font-bold text-zinc-50">Bar Tables</h2>
              <p className="text-sm text-zinc-400">Manage and track table occupancy and spending</p>
            </div>
            <button
              onClick={() => {
                setEditingTable(null);
                setShowTableModal(true);
              }}
              className="flex items-center gap-2 bg-emerald-500 hover:bg-emerald-600 text-zinc-50 px-4 py-2 rounded-xl font-medium transition-all active:scale-95"
            >
              <Plus size={18} />
              Add Table
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
            {paginatedTables.map((table) => (
              <div
                key={table.id}
                className={cn(
                  "bg-zinc-900 border border-zinc-800 rounded-2xl p-6 transition-all hover:border-zinc-700",
                  table.status === 'occupied' ? "ring-1 ring-amber-500/20" : ""
                )}
              >
                <div className="flex items-center justify-between mb-4">
                  <div className="w-12 h-12 bg-zinc-800 rounded-2xl flex items-center justify-center text-xl font-black text-zinc-50">
                    {table.tableNumber}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => {
                        setEditingTable(table);
                        setShowTableModal(true);
                      }}
                      className="p-2 hover:bg-zinc-800 text-zinc-500 hover:text-zinc-300 rounded-lg transition-colors"
                    >
                      <Edit2 size={16} />
                    </button>
                    <button
                      onClick={() => handleDeleteTable(table.id)}
                      className="p-2 hover:bg-red-500/10 text-zinc-500 hover:text-red-500 rounded-lg transition-colors"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                </div>

                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-zinc-500 uppercase tracking-wider">Status</span>
                    <span className={cn(
                      "px-2 py-1 rounded text-[10px] font-bold uppercase tracking-wider",
                      table.status === 'available' ? "bg-emerald-500/10 text-emerald-500" :
                      table.status === 'occupied' ? "bg-amber-500/10 text-amber-500" :
                      "bg-zinc-800 text-zinc-500"
                    )}>
                      {table.status}
                    </span>
                  </div>

                  {table.status === 'occupied' && (
                    <>
                      <div className="bg-zinc-950 p-3 rounded-xl border border-zinc-800">
                        <div className="text-[10px] text-zinc-500 font-bold uppercase tracking-wider mb-1">Current Guest</div>
                        <div className="text-sm font-bold text-zinc-50">{table.currentGuestName || 'Unknown'}</div>
                      </div>
                      <button
                        onClick={() => handleClearTable(table.id)}
                        className="w-full py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-400 hover:text-zinc-50 rounded-xl text-[10px] font-bold uppercase tracking-wider transition-all"
                      >
                        Clear Table
                      </button>
                    </>
                  )}

                  <div className="flex items-center justify-between pt-4 border-t border-zinc-800">
                    <div className="text-xs font-bold text-zinc-500 uppercase tracking-wider">Total Spend</div>
                    <div className="text-sm font-black text-emerald-500">
                      {(table.totalSpend || 0).toLocaleString()}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
          <Pagination
            currentPage={tablesPage}
            totalItems={tables.length}
            pageSize={tablesPageSize}
            onPageChange={setTablesPage}
            onPageSizeChange={setTablesPageSize}
            pageSizeOptions={[8, 12, 24, 48]}
            itemLabel="tables"
          />
        </div>
      ) : !isFandBManager ? (
        /* Scoped Personal Daily Sales & Transactions View for Outlet Staff */
        (() => {
          const myScopedStats = summarizeOrdersList(myDailyStats.allPeriodOrders, myTxOutletFilter);
          const myFilteredTx = myScopedStats.orders.filter(o => {
            const q = myTxSearch.toLowerCase();
            return (
              !q ||
              (o.billNumber || '').toLowerCase().includes(q) ||
              (o.guestName || '').toLowerCase().includes(q) ||
              (o.roomNumber || '').toLowerCase().includes(q) ||
              (o.items || '').toLowerCase().includes(q)
            );
          });
          const pagedMyTx = myFilteredTx.slice((myTxPage - 1) * myTxPageSize, myTxPage * myTxPageSize);
          const selectedOutletLabel =
            myTxOutletFilter === 'all'
              ? 'All My Outlets'
              : configuredOutlets.find(out => out.id === myTxOutletFilter)?.name || myTxOutletFilter;

          return (
            <div className="space-y-6">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div>
                  <h2 className="text-xl font-bold text-zinc-50 flex items-center gap-2">
                    <DollarSign className="text-emerald-400" size={22} />
                    My Sales & Transactions ({myDateRangeLabel})
                  </h2>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    Showing only your personal transactions and outlet earnings for {isMyDateToday ? 'today' : myDateRangeLabel} · {selectedOutletLabel}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={myTxOutletFilter}
                    onChange={(e) => setMyTxOutletFilter(e.target.value)}
                    className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs font-bold text-zinc-200 focus:outline-none focus:border-emerald-500/50"
                  >
                    <option value="all">All Outlets</option>
                    {configuredOutlets.map(out => (
                      <option key={out.id} value={out.id}>{out.name}</option>
                    ))}
                  </select>
                  <DateFilterControl value={myDateFilter} onChange={setMyDateFilter} compact />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-zinc-900 border border-zinc-800 p-5 rounded-2xl">
                  <div className="flex items-center justify-between text-xs text-zinc-400 mb-1">
                    <span>{isMyDateToday ? 'My Total Revenue Today' : 'My Total Revenue'}</span>
                    <UtensilsCrossed size={16} className="text-emerald-400" />
                  </div>
                  <div className="text-2xl font-black text-zinc-50">{formatCurrency(myScopedStats.totalGenerated, currency, exchangeRate)}</div>
                  <div className="text-[10px] text-zinc-500 mt-1">{myScopedStats.count} orders handled</div>
                </div>

                <div className="bg-zinc-900 border border-zinc-800 p-5 rounded-2xl">
                  <div className="flex items-center justify-between text-xs text-zinc-400 mb-1">
                    <span>My Direct Collections</span>
                    <DollarSign size={16} className="text-emerald-400" />
                  </div>
                  <div className="text-2xl font-black text-emerald-400">{formatCurrency(myScopedStats.totalDirectPaid, currency, exchangeRate)}</div>
                  <div className="text-[10px] text-zinc-500 mt-1">
                    Cash: {formatCurrency(myScopedStats.totalCash, currency, exchangeRate)} · Card: {formatCurrency(myScopedStats.totalCard, currency, exchangeRate)} · Transfer: {formatCurrency(myScopedStats.totalTransfer, currency, exchangeRate)}{myScopedStats.totalDeposit > 0 ? ` · Deposit: ${formatCurrency(myScopedStats.totalDeposit, currency, exchangeRate)}` : ''}
                  </div>
                </div>

                <div className="bg-zinc-900 border border-zinc-800 p-5 rounded-2xl">
                  <div className="flex items-center justify-between text-xs text-zinc-400 mb-1">
                    <span>Charged to Room Folios</span>
                    <Building2 size={16} className="text-amber-400" />
                  </div>
                  <div className="text-2xl font-black text-amber-400">{formatCurrency(myScopedStats.totalRoomCharged, currency, exchangeRate)}</div>
                  <div className="text-[10px] text-zinc-500 mt-1">Room charges posted by you</div>
                </div>

                <div className="bg-zinc-900 border border-zinc-800 p-5 rounded-2xl">
                  <div className="flex items-center justify-between text-xs text-zinc-400 mb-1">
                    <span>Active Outlets Used</span>
                    <Utensils size={16} className="text-blue-400" />
                  </div>
                  <div className="text-2xl font-black text-zinc-100">{myDailyStats.byOutlet.length}</div>
                  <div className="text-[10px] text-zinc-500 mt-1">Click an outlet row below to filter</div>
                </div>
              </div>

              {/* My Revenue by Outlet */}
              <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
                  <h3 className="text-sm font-bold text-zinc-200">My Earnings by Outlet ({myDateRangeLabel})</h3>
                  <span className="text-xs text-zinc-500">{myDailyStats.byOutlet.length} outlets</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-zinc-950 text-zinc-400 uppercase font-bold text-[10px] border-b border-zinc-800">
                      <tr>
                        <th className="p-4">Outlet</th>
                        <th className="p-4 text-center">Orders</th>
                        <th className="p-4 text-right">Direct POS Collected</th>
                        <th className="p-4 text-right">Charged to Room</th>
                        <th className="p-4 text-right">Total Made</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800 text-zinc-300">
                      {myDailyStats.byOutlet.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="p-8 text-center text-zinc-500">No sales recorded for you in this period.</td>
                        </tr>
                      ) : myDailyStats.byOutlet.map(ob => {
                        const isSelected = myTxOutletFilter === ob.outletId;
                        return (
                          <tr
                            key={ob.outletId}
                            onClick={() => setMyTxOutletFilter(prev => prev === ob.outletId ? 'all' : ob.outletId)}
                            className={cn(
                              "cursor-pointer transition-colors",
                              isSelected ? "bg-emerald-500/10" : "hover:bg-zinc-800/40"
                            )}
                          >
                            <td className="p-4 font-bold text-zinc-100 flex items-center gap-2">
                              <span>{ob.outletName}</span>
                              {isSelected && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400 font-bold">
                                  Filtered
                                </span>
                              )}
                            </td>
                            <td className="p-4 text-center font-bold">{ob.count}</td>
                            <td className="p-4 text-right font-bold text-emerald-400">{formatCurrency(ob.direct, currency, exchangeRate)}</td>
                            <td className="p-4 text-right font-bold text-amber-400">{formatCurrency(ob.room, currency, exchangeRate)}</td>
                            <td className="p-4 text-right font-black text-zinc-100">{formatCurrency(ob.total, currency, exchangeRate)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* My Transactions Table (Paginated) */}
              <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                <div className="p-4 border-b border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-bold text-zinc-200">My Transactions ({myDateRangeLabel})</h3>
                    <p className="text-[11px] text-zinc-500">Only your transactions processed in this period · {selectedOutletLabel}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      placeholder="Search bill, guest, items..."
                      value={myTxSearch}
                      onChange={(e) => setMyTxSearch(e.target.value)}
                      className="bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-emerald-500/50"
                    />
                    <select
                      value={myTxOutletFilter}
                      onChange={(e) => setMyTxOutletFilter(e.target.value)}
                      className="bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-emerald-500/50"
                    >
                      <option value="all">All Outlets</option>
                      {configuredOutlets.map(out => (
                        <option key={out.id} value={out.id}>{out.name}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-zinc-950 text-zinc-400 uppercase font-bold text-[10px] border-b border-zinc-800">
                      <tr>
                        <th className="p-4">Time</th>
                        <th className="p-4">Bill #</th>
                        <th className="p-4">Outlet</th>
                        <th className="p-4">Guest / Room</th>
                        <th className="p-4">Items</th>
                        <th className="p-4 text-right">Direct Paid</th>
                        <th className="p-4 text-right">Room Charge</th>
                        <th className="p-4 text-right">Total</th>
                        <th className="p-4 text-center">Docket</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800 text-zinc-300">
                      {pagedMyTx.length === 0 ? (
                        <tr>
                          <td colSpan={9} className="p-8 text-center text-zinc-500">No transactions found for this period.</td>
                        </tr>
                      ) : pagedMyTx.map(order => {
                        const { orderTotal, directPaid, roomCharged } = getOrderPaymentBreakdown(order);
                        const txTransferInfo = resolveTransferInfo({
                          reservationId: order.reservationId,
                          orderRoomNumber: order.roomNumber,
                          orderTimestamp: order.timestamp,
                        });
                        return (
                          <tr key={order.id} className="hover:bg-zinc-800/40 transition-colors">
                            <td className="p-4 text-zinc-400 whitespace-nowrap">{format(new Date(order.timestamp), 'HH:mm')}</td>
                            <td className="p-4 font-mono font-bold text-zinc-200">{order.billNumber || '#' + order.id.slice(-6)}</td>
                            <td className="p-4 text-emerald-400 font-semibold">{order.outletName || 'Main Restaurant'}</td>
                            <td className="p-4">
                              <div className="font-bold text-zinc-100">{order.guestName || 'Walk-in'}</div>
                              <div className="text-[10px] text-zinc-500">{order.roomNumber === 'Walk-in' ? 'Walk-in' : `Room ${order.roomNumber}`}</div>
                              {txTransferInfo && (
                                <div
                                  className="mt-0.5 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[9px] font-bold"
                                  title={txTransferInfo.detailText}
                                >
                                  <ArrowLeftRight size={9} />
                                  <span>{txTransferInfo.badgeText}</span>
                                </div>
                              )}
                            </td>
                            <td className="p-4 text-zinc-400 max-w-xs truncate">{order.items}</td>
                            <td className="p-4 text-right font-bold text-emerald-400">{formatCurrency(directPaid, currency, exchangeRate)}</td>
                            <td className="p-4 text-right font-bold text-amber-400">{formatCurrency(roomCharged, currency, exchangeRate)}</td>
                            <td className="p-4 text-right font-black text-zinc-100">{formatCurrency(orderTotal, currency, exchangeRate)}</td>
                            <td className="p-4 text-center">
                              <button
                                onClick={() => setPrintingOrder(order)}
                                className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[11px] font-bold"
                              >
                                Print
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <Pagination
                  currentPage={myTxPage}
                  totalItems={myFilteredTx.length}
                  pageSize={myTxPageSize}
                  onPageChange={setMyTxPage}
                  onPageSizeChange={setMyTxPageSize}
                  pageSizeOptions={[10, 25, 50]}
                  itemLabel="transactions"
                />
              </div>
            </div>
          );
        })()
      ) : (
        /* Financial Reconciliation & Audit View (Admin/Manager/Finance Scope) */
        <div className="space-y-6">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <h2 className="text-xl font-bold text-zinc-50 flex items-center gap-2">
                <Building2 className="text-emerald-400" size={22} />
                Financial Reconciliation & Audit
              </h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Multi-outlet revenue tracking, per-user outlet generation, direct POS collections, room charge folios, and cashier balancing
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={userOutletFilter}
                onChange={(e) => {
                  setUserOutletFilter(e.target.value);
                  setReportFilter(prev => ({ ...prev, outlet: e.target.value }));
                }}
                className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs font-bold text-zinc-200 focus:outline-none focus:border-emerald-500/50"
              >
                <option value="all">All Outlets</option>
                {configuredOutlets.map(outlet => (
                  <option key={outlet.id} value={outlet.id}>{outlet.name}</option>
                ))}
              </select>
              <input
                type="date"
                value={reportFilter.startDate}
                onChange={(e) => setReportFilter(prev => ({ ...prev, startDate: e.target.value }))}
                className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-emerald-500/50"
              />
              <span className="text-xs text-zinc-500">to</span>
              <input
                type="date"
                value={reportFilter.endDate}
                onChange={(e) => setReportFilter(prev => ({ ...prev, endDate: e.target.value }))}
                className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-emerald-500/50"
              />
            </div>
          </div>

          {/* Sub-tab Navigation */}
          <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 pb-3">
            {[
              { id: 'outlets', label: 'Sales by Outlet & User', icon: Utensils },
              { id: 'payments', label: 'Payment Methods', icon: CreditCard },
              { id: 'cashiers', label: 'Cashier Accountability', icon: DollarSign },
              { id: 'room_charges', label: 'Room Charge Audit Log', icon: FileText },
              { id: 'daily', label: 'Daily Reconciliation & Export', icon: Calendar }
            ].map(tab => (
              <button
                key={tab.id}
                onClick={() => setReconciliationSubTab(tab.id as any)}
                className={cn(
                  "flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold transition-all",
                  reconciliationSubTab === tab.id
                    ? "bg-emerald-500 text-black shadow-md shadow-emerald-500/20"
                    : "bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 border border-zinc-800"
                )}
              >
                <tab.icon size={14} />
                {tab.label}
              </button>
            ))}
          </div>

          {/* KPI Metrics Cards */}
          {(() => {
            const useTodayWindow = reconciliationSubTab === 'outlets' && userOutletTodayOnly;
            const start = useTodayWindow ? startOfDay(now) : new Date(reportFilter.startDate + 'T00:00:00');
            const end = useTodayWindow ? endOfDay(now) : new Date(reportFilter.endDate + 'T23:59:59');
            const rangeOrders = orders.filter(o => {
              const d = new Date(o.timestamp);
              const matchesDate = d >= start && d <= end;
              const matchesOutlet = userOutletFilter === 'all' || (o.outletId || 'restaurant') === userOutletFilter;
              const matchesType = reportFilter.type === 'all' || o.category === reportFilter.type;
              return matchesDate && matchesOutlet && matchesType;
            });
            const validOrders = rangeOrders.filter(o => o.status !== 'cancelled');

            const totalSales = validOrders.reduce((acc, o) => acc + (o.totalAmount || o.price || 0), 0);
            const totalDirectPaid = validOrders.reduce((acc, o) => acc + getOrderPaymentBreakdown(o).directPaid, 0);
            const totalRoomCharged = validOrders.reduce((acc, o) => acc + getOrderPaymentBreakdown(o).roomCharged, 0);
            const totalRoomSettledFD = validOrders.reduce((acc, o) => {
              const bd = getOrderPaymentBreakdown(o);
              return acc + Math.min(bd.roomCharged, bd.frontDeskSettled);
            }, 0);
            const totalRoomPending = validOrders.reduce((acc, o) => acc + getOrderPaymentBreakdown(o).roomPendingOnFolio, 0);
            const totalVoided = rangeOrders.filter(o => o.status === 'cancelled').reduce((acc, o) => acc + (o.totalAmount || o.price || 0), 0);

            return (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-zinc-900 border border-zinc-800 p-5 rounded-2xl">
                  <div className="flex items-center justify-between text-xs text-zinc-400 mb-1">
                    <span>Total F&B Revenue</span>
                    <UtensilsCrossed size={16} className="text-emerald-400" />
                  </div>
                  <div className="text-2xl font-black text-zinc-50">{formatCurrency(totalSales, currency, exchangeRate)}</div>
                  <div className="text-[10px] text-zinc-500 mt-1">{validOrders.length} confirmed orders</div>
                </div>

                <div className="bg-zinc-900 border border-zinc-800 p-5 rounded-2xl">
                  <div className="flex items-center justify-between text-xs text-zinc-400 mb-1">
                    <span>Direct Outlet Collections</span>
                    <DollarSign size={16} className="text-emerald-400" />
                  </div>
                  <div className="text-2xl font-black text-emerald-400">{formatCurrency(totalDirectPaid, currency, exchangeRate)}</div>
                  <div className="text-[10px] text-zinc-500 mt-1">Cash, Card, Transfer &amp; Deposit at POS</div>
                </div>

                <div className="bg-zinc-900 border border-zinc-800 p-5 rounded-2xl">
                  <div className="flex items-center justify-between text-xs text-zinc-400 mb-1">
                    <span>Transferred to Room Folios</span>
                    <Building2 size={16} className="text-amber-400" />
                  </div>
                  <div className="text-2xl font-black text-amber-400">{formatCurrency(totalRoomCharged, currency, exchangeRate)}</div>
                  <div className="text-[10px] text-zinc-500 mt-1">
                    {formatCurrency(totalRoomPending, currency, exchangeRate)} pending · {formatCurrency(totalRoomSettledFD, currency, exchangeRate)} settled via Front Desk
                  </div>
                </div>

                <div className="bg-zinc-900 border border-zinc-800 p-5 rounded-2xl">
                  <div className="flex items-center justify-between text-xs text-zinc-400 mb-1">
                    <span>Voided & Reversals</span>
                    <AlertTriangle size={16} className="text-red-400" />
                  </div>
                  <div className="text-2xl font-black text-red-400">{formatCurrency(totalVoided, currency, exchangeRate)}</div>
                  <div className="text-[10px] text-zinc-500 mt-1">{rangeOrders.filter(o => o.status === 'cancelled').length} cancelled orders</div>
                </div>
              </div>
            );
          })()}

          {/* Sub-tab 1: Outlets + User × Outlet Revenue Breakdown */}
          {reconciliationSubTab === 'outlets' && (() => {
            const start = userOutletTodayOnly ? startOfDay(now) : new Date(reportFilter.startDate + 'T00:00:00');
            const end = userOutletTodayOnly ? endOfDay(now) : new Date(reportFilter.endDate + 'T23:59:59');
            const validOrders = orders.filter(o => {
              const d = new Date(o.timestamp);
              const matchesType = reportFilter.type === 'all' || o.category === reportFilter.type;
              return d >= start && d <= end && o.status !== 'cancelled' && matchesType;
            });

            // Build User × Outlet map
            const userOutletMap: Record<string, {
              key: string;
              userUid: string;
              userName: string;
              outletId: string;
              outletName: string;
              count: number;
              cash: number;
              card: number;
              transfer: number;
              deposit: number;
              direct: number;
              room: number;
              total: number;
            }> = {};

            for (const order of validOrders) {
              const uUid = order.cashierUid || order.cashierName || 'staff';
              const uName = order.cashierName || 'Staff';
              const oId = order.outletId || 'restaurant';
              const oName = order.outletName || configuredOutlets.find(x => x.id === oId)?.name || 'Main Restaurant';
              const key = `${uUid}::${oId}`;

              if (!userOutletMap[key]) {
                userOutletMap[key] = {
                  key,
                  userUid: uUid,
                  userName: uName,
                  outletId: oId,
                  outletName: oName,
                  count: 0,
                  cash: 0,
                  card: 0,
                  transfer: 0,
                  deposit: 0,
                  direct: 0,
                  room: 0,
                  total: 0
                };
              }

              const { orderTotal, cash, card, transfer, deposit, directPaid, roomCharged } = getOrderPaymentBreakdown(order);

              userOutletMap[key].count += 1;
              userOutletMap[key].cash += cash;
              userOutletMap[key].card += card;
              userOutletMap[key].transfer += transfer;
              userOutletMap[key].deposit += deposit;
              userOutletMap[key].direct += directPaid;
              userOutletMap[key].room += roomCharged;
              userOutletMap[key].total += orderTotal;
            }

            const userOutletRows = Object.values(userOutletMap)
              .filter(r => {
                const matchesOut = userOutletFilter === 'all' || r.outletId === userOutletFilter;
                const q = userOutletSearch.toLowerCase();
                const matchesSearch = !q || r.userName.toLowerCase().includes(q) || r.outletName.toLowerCase().includes(q);
                return matchesOut && matchesSearch;
              })
              .sort((a, b) => b.total - a.total);

            const userOutletTotals = userOutletRows.reduce(
              (acc, r) => ({
                count: acc.count + r.count,
                direct: acc.direct + r.direct,
                room: acc.room + r.room,
                total: acc.total + r.total
              }),
              { count: 0, direct: 0, room: 0, total: 0 }
            );

            const visibleOutlets = userOutletFilter === 'all'
              ? configuredOutlets
              : configuredOutlets.filter(outlet => outlet.id === userOutletFilter);

            const pagedUserOutletRows = userOutletRows.slice((userOutletPage - 1) * userOutletPageSize, userOutletPage * userOutletPageSize);

            return (
              <div className="space-y-6">
                <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                  <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
                    <h3 className="text-sm font-bold text-zinc-200">Revenue Breakdown by Outlet</h3>
                    <span className="text-xs text-zinc-500">{visibleOutlets.length} outlet{visibleOutlets.length === 1 ? '' : 's'}</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-zinc-950 text-zinc-400 uppercase font-bold text-[10px] border-b border-zinc-800">
                        <tr>
                          <th className="p-4">Outlet Name</th>
                          <th className="p-4">Type</th>
                          <th className="p-4 text-center">Orders</th>
                          <th className="p-4 text-right">Gross Sales</th>
                          <th className="p-4 text-right">Direct Paid (POS)</th>
                          <th className="p-4 text-right">Charged to Room</th>
                          <th className="p-4 text-center">Room Charge Policy</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-800 text-zinc-300">
                        {visibleOutlets.map(outlet => {
                          const outletOrders = validOrders.filter(o => o.outletId === outlet.id || (outlet.id === 'restaurant' && !o.outletId));
                          const grossSales = outletOrders.reduce((sum, o) => sum + (o.totalAmount || o.price || 0), 0);
                          const directPaid = outletOrders.reduce((sum, o) => sum + getOrderPaymentBreakdown(o).directPaid, 0);
                          const roomCharged = outletOrders.reduce((sum, o) => sum + getOrderPaymentBreakdown(o).roomCharged, 0);

                          return (
                            <tr key={outlet.id} className="hover:bg-zinc-800/40 transition-colors">
                              <td className="p-4 font-bold text-zinc-100 flex items-center gap-2">
                                <Utensils size={14} className="text-emerald-400" />
                                {outlet.name}
                              </td>
                              <td className="p-4 uppercase text-[10px] font-semibold text-zinc-400">{outlet.type}</td>
                              <td className="p-4 text-center font-bold">{outletOrders.length}</td>
                              <td className="p-4 text-right font-black text-zinc-100">{formatCurrency(grossSales, currency, exchangeRate)}</td>
                              <td className="p-4 text-right font-bold text-emerald-400">{formatCurrency(directPaid, currency, exchangeRate)}</td>
                              <td className="p-4 text-right font-bold text-amber-400">{formatCurrency(roomCharged, currency, exchangeRate)}</td>
                              <td className="p-4 text-center">
                                <span className={cn(
                                  "px-2 py-0.5 rounded text-[10px] font-bold uppercase",
                                  outlet.allowRoomCharge !== false
                                    ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20"
                                    : "bg-zinc-800 text-zinc-400"
                                )}>
                                  {outlet.allowRoomCharge !== false ? 'Enabled' : 'Direct Only'}
                                </span>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* User × Outlet Revenue Breakdown */}
                <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                  <div className="p-4 border-b border-zinc-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-bold text-zinc-200">Revenue Generated by Each User & Outlet</h3>
                      <p className="text-[11px] text-zinc-500">
                        {userOutletTotals.count} orders · Direct: {formatCurrency(userOutletTotals.direct, currency, exchangeRate)} · Room: {formatCurrency(userOutletTotals.room, currency, exchangeRate)} · Total: {formatCurrency(userOutletTotals.total, currency, exchangeRate)}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setUserOutletTodayOnly(v => !v)}
                        className={cn(
                          "px-3 py-1.5 rounded-xl text-xs font-bold border transition-all",
                          userOutletTodayOnly
                            ? "bg-emerald-500 text-black border-emerald-400"
                            : "bg-zinc-950 text-zinc-300 border-zinc-800 hover:bg-zinc-800"
                        )}
                      >
                        {userOutletTodayOnly ? 'Showing Today Only' : 'Today Only'}
                      </button>
                      <input
                        type="text"
                        placeholder="Search user or outlet..."
                        value={userOutletSearch}
                        onChange={(e) => setUserOutletSearch(e.target.value)}
                        className="bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-emerald-500/50"
                      />
                      <select
                        value={userOutletFilter}
                        onChange={(e) => {
                          setUserOutletFilter(e.target.value);
                          setReportFilter(prev => ({ ...prev, outlet: e.target.value }));
                        }}
                        className="bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-emerald-500/50"
                      >
                        <option value="all">All Outlets</option>
                        {configuredOutlets.map(outlet => (
                          <option key={outlet.id} value={outlet.id}>{outlet.name}</option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => {
                          if (userOutletRows.length === 0) return toast.info('No user outlet records to export');
                          exportToCSV(userOutletRows.map(r => ({
                            User: r.userName,
                            Outlet: r.outletName,
                            Orders: r.count,
                            Cash: r.cash,
                            Card: r.card,
                            Transfer: r.transfer,
                            Deposit: r.deposit,
                            'Direct POS Total': r.direct,
                            'Room Charges': r.room,
                            'Total Generated': r.total
                          })), `FB_User_Outlet_Revenue_${userOutletTodayOnly ? todayStr : `${reportFilter.startDate}_to_${reportFilter.endDate}`}`);
                        }}
                        className="flex items-center gap-1 px-3 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-bold border border-zinc-700"
                      >
                        <Download size={13} />
                        CSV
                      </button>
                    </div>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-zinc-950 text-zinc-400 uppercase font-bold text-[10px] border-b border-zinc-800">
                        <tr>
                          <th className="p-4">Staff / User</th>
                          <th className="p-4">Outlet</th>
                          <th className="p-4 text-center">Orders</th>
                          <th className="p-4 text-right">Cash</th>
                          <th className="p-4 text-right">Card</th>
                          <th className="p-4 text-right">Transfer</th>
                          <th className="p-4 text-right">Deposit</th>
                          <th className="p-4 text-right">Direct POS</th>
                          <th className="p-4 text-right">Room Charge</th>
                          <th className="p-4 text-right">Total Generated</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-800 text-zinc-300">
                        {pagedUserOutletRows.length === 0 ? (
                          <tr>
                            <td colSpan={10} className="p-8 text-center text-zinc-500">No user outlet sales found for this period.</td>
                          </tr>
                        ) : pagedUserOutletRows.map(row => (
                          <tr key={row.key} className="hover:bg-zinc-800/40 transition-colors">
                            <td className="p-4 font-bold text-zinc-100">{row.userName}</td>
                            <td className="p-4">
                              <span className="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 text-[11px] font-semibold">
                                {row.outletName}
                              </span>
                            </td>
                            <td className="p-4 text-center font-bold">{row.count}</td>
                            <td className="p-4 text-right text-zinc-300">{formatCurrency(row.cash, currency, exchangeRate)}</td>
                            <td className="p-4 text-right text-zinc-300">{formatCurrency(row.card, currency, exchangeRate)}</td>
                            <td className="p-4 text-right text-zinc-300">{formatCurrency(row.transfer, currency, exchangeRate)}</td>
                            <td className="p-4 text-right text-zinc-300">{formatCurrency(row.deposit, currency, exchangeRate)}</td>
                            <td className="p-4 text-right font-bold text-emerald-400">{formatCurrency(row.direct, currency, exchangeRate)}</td>
                            <td className="p-4 text-right font-bold text-amber-400">{formatCurrency(row.room, currency, exchangeRate)}</td>
                            <td className="p-4 text-right font-black text-zinc-100">{formatCurrency(row.total, currency, exchangeRate)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <Pagination
                    currentPage={userOutletPage}
                    totalItems={userOutletRows.length}
                    pageSize={userOutletPageSize}
                    onPageChange={setUserOutletPage}
                    onPageSizeChange={setUserOutletPageSize}
                    pageSizeOptions={[10, 25, 50]}
                    itemLabel="user-outlet rows"
                  />
                </div>
              </div>
            );
          })()}

          {/* Sub-tab 2: Payment Methods */}
          {reconciliationSubTab === 'payments' && (() => {
            const start = new Date(reportFilter.startDate + 'T00:00:00');
            const end = new Date(reportFilter.endDate + 'T23:59:59');
            const validOrders = orders.filter(o => {
              const d = new Date(o.timestamp);
              const matchesOutlet = userOutletFilter === 'all' || (o.outletId || 'restaurant') === userOutletFilter;
              const matchesType = reportFilter.type === 'all' || o.category === reportFilter.type;
              return d >= start && d <= end && o.status !== 'cancelled' && matchesOutlet && matchesType;
            });

            const methodTotals: Record<string, { count: number; amount: number }> = {
              cash: { count: 0, amount: 0 },
              card: { count: 0, amount: 0 },
              transfer: { count: 0, amount: 0 },
              deposit: { count: 0, amount: 0 },
              room: { count: 0, amount: 0 }
            };

            for (const order of validOrders) {
              const { cash, card, transfer, deposit, otherOutlet, roomCharged } = getOrderPaymentBreakdown(order);
              if (cash > 0) {
                methodTotals.cash.count += 1;
                methodTotals.cash.amount += cash;
              }
              if (card > 0) {
                methodTotals.card.count += 1;
                methodTotals.card.amount += card;
              }
              if (transfer > 0) {
                methodTotals.transfer.count += 1;
                methodTotals.transfer.amount += transfer;
              }
              if (deposit + otherOutlet > 0) {
                methodTotals.deposit.count += 1;
                methodTotals.deposit.amount += deposit + otherOutlet;
              }
              if (roomCharged > 0) {
                methodTotals.room.count += 1;
                methodTotals.room.amount += roomCharged;
              }
            }

            const grandTotal = Object.values(methodTotals).reduce((sum, item) => sum + item.amount, 0);

            return (
              <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                <div className="p-4 border-b border-zinc-800">
                  <h3 className="text-sm font-bold text-zinc-200">Collections by Tender / Payment Method</h3>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-zinc-950 text-zinc-400 uppercase font-bold text-[10px] border-b border-zinc-800">
                      <tr>
                        <th className="p-4">Payment Method</th>
                        <th className="p-4">Settlement Destination</th>
                        <th className="p-4 text-center">Transactions</th>
                        <th className="p-4 text-right">Total Collected</th>
                        <th className="p-4 text-right">Share of Revenue</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800 text-zinc-300">
                      {[
                        { key: 'cash', label: 'Cash', dest: 'F&B Outlet Cash Drawer' },
                        { key: 'card', label: 'Card / POS Terminal', dest: 'F&B Merchant Account' },
                        { key: 'transfer', label: 'Bank Transfer', dest: 'Hotel Corporate Bank Account' },
                        { key: 'deposit', label: 'Guest Account Deposit (Outlet)', dest: 'Guest Deposit Wallet' },
                        { key: 'room', label: 'Charge to Room Folio', dest: 'Transferred to Front Desk Ledger' }
                      ].map(row => {
                        const data = methodTotals[row.key] || { count: 0, amount: 0 };
                        const pct = grandTotal > 0 ? (data.amount / grandTotal) * 100 : 0;

                        return (
                          <tr key={row.key} className="hover:bg-zinc-800/40 transition-colors">
                            <td className="p-4 font-bold text-zinc-100 flex items-center gap-2">
                              {row.key === 'cash' && <DollarSign size={14} className="text-emerald-400" />}
                              {row.key === 'card' && <CreditCard size={14} className="text-blue-400" />}
                              {row.key === 'transfer' && <RefreshCw size={14} className="text-purple-400" />}
                              {row.key === 'deposit' && <Wallet size={14} className="text-cyan-400" />}
                              {row.key === 'room' && <Building2 size={14} className="text-amber-400" />}
                              {row.label}
                            </td>
                            <td className="p-4 text-zinc-400 text-[11px]">{row.dest}</td>
                            <td className="p-4 text-center font-bold">{data.count}</td>
                            <td className="p-4 text-right font-black text-zinc-100">{formatCurrency(data.amount, currency, exchangeRate)}</td>
                            <td className="p-4 text-right font-mono text-zinc-400">{pct.toFixed(1)}%</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })()}

          {/* Sub-tab 3: Cashiers (Paginated + Outlet breakdown) */}
          {reconciliationSubTab === 'cashiers' && (() => {
            const start = new Date(reportFilter.startDate + 'T00:00:00');
            const end = new Date(reportFilter.endDate + 'T23:59:59');
            const validOrders = orders.filter(o => {
              const d = new Date(o.timestamp);
              const matchesOutlet = userOutletFilter === 'all' || (o.outletId || 'restaurant') === userOutletFilter;
              const matchesType = reportFilter.type === 'all' || o.category === reportFilter.type;
              return d >= start && d <= end && o.status !== 'cancelled' && matchesOutlet && matchesType;
            });

            const cashierMap: Record<string, { name: string; outlets: Set<string>; count: number; direct: number; room: number; total: number }> = {};
            for (const order of validOrders) {
              const cashierKey = order.cashierUid || order.cashierName || 'Staff';
              const cashierName = order.cashierName || 'Staff';
              if (!cashierMap[cashierKey]) {
                cashierMap[cashierKey] = { name: cashierName, outlets: new Set(), count: 0, direct: 0, room: 0, total: 0 };
              }
              const { orderTotal, directPaid, roomCharged } = getOrderPaymentBreakdown(order);

              cashierMap[cashierKey].outlets.add(order.outletName || 'Main Restaurant');
              cashierMap[cashierKey].count += 1;
              cashierMap[cashierKey].direct += directPaid;
              cashierMap[cashierKey].room += roomCharged;
              cashierMap[cashierKey].total += orderTotal;
            }

            const cashierEntries = Object.entries(cashierMap).sort(([, a], [, b]) => b.total - a.total);
            const pagedCashiers = cashierEntries.slice((cashiersPage - 1) * cashiersPageSize, cashiersPage * cashiersPageSize);

            return (
              <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
                  <h3 className="text-sm font-bold text-zinc-200">Cashier Performance & Shift Balancing</h3>
                  <span className="text-xs text-zinc-500">{cashierEntries.length} cashiers</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-zinc-950 text-zinc-400 uppercase font-bold text-[10px] border-b border-zinc-800">
                      <tr>
                        <th className="p-4">Cashier Name</th>
                        <th className="p-4">Outlets</th>
                        <th className="p-4 text-center">Orders Handled</th>
                        <th className="p-4 text-right">Direct POS Collected</th>
                        <th className="p-4 text-right">Room Charges Posted</th>
                        <th className="p-4 text-right">Total Shift Volume</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800 text-zinc-300">
                      {pagedCashiers.map(([key, data]) => (
                        <tr key={key} className="hover:bg-zinc-800/40 transition-colors">
                          <td className="p-4 font-bold text-zinc-100">{data.name}</td>
                          <td className="p-4">
                            <div className="flex flex-wrap gap-1">
                              {Array.from(data.outlets).map(out => (
                                <span key={out} className="px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 text-[10px] font-medium">
                                  {out}
                                </span>
                              ))}
                            </div>
                          </td>
                          <td className="p-4 text-center font-bold">{data.count}</td>
                          <td className="p-4 text-right font-black text-emerald-400">{formatCurrency(data.direct, currency, exchangeRate)}</td>
                          <td className="p-4 text-right font-bold text-amber-400">{formatCurrency(data.room, currency, exchangeRate)}</td>
                          <td className="p-4 text-right font-black text-zinc-100">{formatCurrency(data.total, currency, exchangeRate)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <Pagination
                  currentPage={cashiersPage}
                  totalItems={cashierEntries.length}
                  pageSize={cashiersPageSize}
                  onPageChange={setCashiersPage}
                  onPageSizeChange={setCashiersPageSize}
                  pageSizeOptions={[10, 25, 50]}
                  itemLabel="cashiers"
                />
              </div>
            );
          })()}

          {/* Sub-tab 4: Room Charges Audit Log (Paginated) */}
          {reconciliationSubTab === 'room_charges' && (() => {
            const start = new Date(reportFilter.startDate + 'T00:00:00');
            const end = new Date(reportFilter.endDate + 'T23:59:59');
            const roomOrders = orders.filter(o => {
              const d = new Date(o.timestamp);
              const { roomCharged } = getOrderPaymentBreakdown(o);
              const isRoom = roomCharged > 0 || (o.payments || []).some(p => p.method === 'room' || isFrontDeskPayment(p));
              const matchesOutlet = userOutletFilter === 'all' || (o.outletId || 'restaurant') === userOutletFilter;
              const matchesType = reportFilter.type === 'all' || o.category === reportFilter.type;
              return d >= start && d <= end && isRoom && matchesOutlet && matchesType;
            });
            const pagedRoomOrders = roomOrders.slice((roomChargesPage - 1) * roomChargesPageSize, roomChargesPage * roomChargesPageSize);

            return (
              <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
                  <h3 className="text-sm font-bold text-zinc-200">Room Charge Transfer Audit Trail</h3>
                  <span className="text-xs text-zinc-500">{roomOrders.length} transfers found</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-zinc-950 text-zinc-400 uppercase font-bold text-[10px] border-b border-zinc-800">
                      <tr>
                        <th className="p-4">Date & Time</th>
                        <th className="p-4">Bill #</th>
                        <th className="p-4">Room & Guest</th>
                        <th className="p-4">Outlet</th>
                        <th className="p-4">Items Summary</th>
                        <th className="p-4 text-right">Debit to Folio</th>
                        <th className="p-4">Folio Ledger Ref</th>
                        <th className="p-4 text-center">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800 text-zinc-300">
                      {pagedRoomOrders.map(order => {
                        const bd = getOrderPaymentBreakdown(order);
                        const auditTransferInfo = resolveTransferInfo({
                          reservationId: order.reservationId,
                          orderRoomNumber: order.roomNumber,
                          orderTimestamp: order.timestamp,
                        });
                        return (
                        <tr key={order.id} className="hover:bg-zinc-800/40 transition-colors">
                          <td className="p-4 text-zinc-400">{new Date(order.timestamp).toLocaleString()}</td>
                          <td className="p-4 font-mono font-bold text-zinc-200">{order.billNumber || '#' + order.id.slice(-6)}</td>
                          <td className="p-4">
                            <div className="font-bold text-zinc-100">Room {order.roomNumber}</div>
                            <div className="text-[10px] text-zinc-400">{order.guestName}</div>
                            {auditTransferInfo && (
                              <div
                                className="mt-0.5 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[9px] font-bold"
                                title={auditTransferInfo.detailText}
                              >
                                <ArrowLeftRight size={9} />
                                <span>{auditTransferInfo.badgeText}</span>
                              </div>
                            )}
                          </td>
                          <td className="p-4 text-zinc-300 font-medium">{order.outletName || 'Restaurant'}</td>
                          <td className="p-4 text-zinc-400 max-w-xs truncate">{order.items}</td>
                          <td className="p-4 text-right font-black text-amber-400">
                            {formatCurrency(bd.roomCharged || order.totalAmount || order.price, currency, exchangeRate)}
                          </td>
                          <td className="p-4 font-mono text-[10px] text-zinc-400">
                            {order.ledgerEntryId ? `LED-${order.ledgerEntryId.slice(-6).toUpperCase()}` : `REF-${order.id.slice(-6).toUpperCase()}`}
                          </td>
                          <td className="p-4 text-center">
                            <span className={cn(
                              "px-2 py-0.5 rounded text-[10px] font-bold uppercase",
                              order.status === 'cancelled' ? "bg-red-500/10 text-red-400" :
                              bd.isCompletelySettled ? "bg-emerald-500/10 text-emerald-400" :
                              bd.frontDeskSettled > 0 ? "bg-blue-500/10 text-blue-400" :
                              "bg-amber-500/10 text-amber-400"
                            )}>
                              {order.status === 'cancelled'
                                ? 'Voided'
                                : bd.isCompletelySettled
                                ? 'Paid / Settled'
                                : bd.frontDeskSettled > 0
                                ? 'Partially Settled'
                                : order.financialStatus || order.status}
                            </span>
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <Pagination
                  currentPage={roomChargesPage}
                  totalItems={roomOrders.length}
                  pageSize={roomChargesPageSize}
                  onPageChange={setRoomChargesPage}
                  onPageSizeChange={setRoomChargesPageSize}
                  pageSizeOptions={[10, 25, 50]}
                  itemLabel="room charge logs"
                />
              </div>
            );
          })()}

          {/* Sub-tab 5: Daily Summary & Export (Paginated) */}
          {reconciliationSubTab === 'daily' && (() => {
            const start = new Date(reportFilter.startDate + 'T00:00:00');
            const end = new Date(reportFilter.endDate + 'T23:59:59');
            const rangeOrders = orders.filter(o => {
              const d = new Date(o.timestamp);
              const matchesOutlet = userOutletFilter === 'all' || (o.outletId || 'restaurant') === userOutletFilter;
              const matchesType = reportFilter.type === 'all' || o.category === reportFilter.type;
              return d >= start && d <= end && matchesOutlet && matchesType;
            });

            const dailyMap: Record<string, { count: number; gross: number; taxes: number; direct: number; room: number; voided: number }> = {};
            for (const order of rangeOrders) {
              const day = order.timestamp ? format(new Date(order.timestamp), 'yyyy-MM-dd') : 'Unknown';
              if (!dailyMap[day]) {
                dailyMap[day] = { count: 0, gross: 0, taxes: 0, direct: 0, room: 0, voided: 0 };
              }
              const total = order.totalAmount || order.price || 0;
              const tax = order.taxAmount || 0;

              if (order.status === 'cancelled') {
                dailyMap[day].voided += total;
              } else {
                const { directPaid, roomCharged } = getOrderPaymentBreakdown(order);
                dailyMap[day].count += 1;
                dailyMap[day].gross += total;
                dailyMap[day].taxes += tax;
                dailyMap[day].direct += directPaid;
                dailyMap[day].room += roomCharged;
              }
            }

            const dailyEntries = Object.entries(dailyMap).sort(([a], [b]) => b.localeCompare(a));
            const pagedDailyEntries = dailyEntries.slice((dailyReconPage - 1) * dailyReconPageSize, dailyReconPage * dailyReconPageSize);

            const exportDailyReconciliationCSV = () => {
              const rows = dailyEntries.map(([day, d]) => ({
                Date: day,
                'Order Count': d.count,
                'Gross Revenue': d.gross,
                'Taxes Collected': d.taxes,
                'Direct POS Collections': d.direct,
                'Room Folio Charges': d.room,
                'Voided / Cancelled': d.voided
              }));
              exportToCSV(rows, `FB_Daily_Reconciliation_${reportFilter.startDate}_${reportFilter.endDate}`);
            };

            return (
              <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-bold text-zinc-200">Daily Reconciliation Report</h3>
                    <p className="text-xs text-zinc-500">Summary totals for daily accounting audits</p>
                  </div>
                  <button
                    onClick={exportDailyReconciliationCSV}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-xs font-bold transition-all active:scale-95 border border-zinc-700"
                  >
                    <Download size={14} />
                    Export CSV
                  </button>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-zinc-950 text-zinc-400 uppercase font-bold text-[10px] border-b border-zinc-800">
                      <tr>
                        <th className="p-4">Date</th>
                        <th className="p-4 text-center">Orders</th>
                        <th className="p-4 text-right">Gross Revenue</th>
                        <th className="p-4 text-right">Taxes</th>
                        <th className="p-4 text-right">Direct POS Collections</th>
                        <th className="p-4 text-right">Room Charges</th>
                        <th className="p-4 text-right">Voided</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800 text-zinc-300">
                      {pagedDailyEntries.map(([day, d]) => (
                        <tr key={day} className="hover:bg-zinc-800/40 transition-colors">
                          <td className="p-4 font-bold text-zinc-100">{day}</td>
                          <td className="p-4 text-center font-bold">{d.count}</td>
                          <td className="p-4 text-right font-black text-zinc-100">{formatCurrency(d.gross, currency, exchangeRate)}</td>
                          <td className="p-4 text-right text-zinc-400">{formatCurrency(d.taxes, currency, exchangeRate)}</td>
                          <td className="p-4 text-right font-bold text-emerald-400">{formatCurrency(d.direct, currency, exchangeRate)}</td>
                          <td className="p-4 text-right font-bold text-amber-400">{formatCurrency(d.room, currency, exchangeRate)}</td>
                          <td className="p-4 text-right font-bold text-red-400">{formatCurrency(d.voided, currency, exchangeRate)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <Pagination
                  currentPage={dailyReconPage}
                  totalItems={dailyEntries.length}
                  pageSize={dailyReconPageSize}
                  onPageChange={setDailyReconPage}
                  onPageSizeChange={setDailyReconPageSize}
                  pageSizeOptions={[10, 25, 50]}
                  itemLabel="days"
                />
              </div>
            );
          })()}
        </div>
      )}

      {/* Print Documents Modal */}
      {printingOrder && (() => {
        const printingTransferInfo = resolveTransferInfo({
          reservationId: printingOrder.reservationId,
          orderRoomNumber: printingOrder.roomNumber,
          orderTimestamp: printingOrder.timestamp,
        });
        const docketDocNumber = printingOrder.billNumber || '#' + printingOrder.id.slice(-6).toUpperCase();
        const docketExportName = `FB-${receiptViewMode.toUpperCase()}-${(printingOrder.billNumber || printingOrder.id.slice(-6)).replace(/[^a-zA-Z0-9_-]/g, '')}`;

        return (
        <div className="fixed inset-0 bg-black/90 backdrop-blur-md z-[70] flex items-center justify-center p-4 overflow-y-auto">
          <div className="relative w-full max-w-md my-8">
            <button 
              onClick={() => setPrintingOrder(null)}
              className="absolute -top-12 right-0 p-2 bg-zinc-900/90 hover:bg-zinc-800 text-zinc-50 border border-zinc-700 rounded-full transition-all shadow-lg print:hidden"
            >
              <XCircle size={32} />
            </button>

            {/* Document Mode Selector */}
            <div className="flex items-center gap-1.5 p-1.5 bg-zinc-900 border border-zinc-800 rounded-2xl mb-4 print:hidden">
              <button
                type="button"
                onClick={() => setReceiptViewMode('receipt')}
                className={cn(
                  "flex-1 py-2 text-xs font-bold rounded-xl transition-all",
                  receiptViewMode === 'receipt'
                    ? "bg-emerald-500 text-black shadow"
                    : "text-zinc-400 hover:text-zinc-200"
                )}
              >
                Direct Receipt
              </button>
              <button
                type="button"
                onClick={() => setReceiptViewMode('room_voucher')}
                className={cn(
                  "flex-1 py-2 text-xs font-bold rounded-xl transition-all",
                  receiptViewMode === 'room_voucher'
                    ? "bg-amber-400 text-black shadow"
                    : "text-zinc-400 hover:text-zinc-200"
                )}
              >
                Room Voucher
              </button>
              <button
                type="button"
                onClick={() => setReceiptViewMode('docket')}
                className={cn(
                  "flex-1 py-2 text-xs font-bold rounded-xl transition-all",
                  receiptViewMode === 'docket'
                    ? "bg-blue-500 text-white shadow"
                    : "text-zinc-400 hover:text-zinc-200"
                )}
              >
                Kitchen Ticket (KOT)
              </button>
            </div>
            
            {/* Printable Document Container — 80mm Thermal Roll */}
            <div 
              id="fandb-printable-document"
              className="fandb-docket docket-container w-[80mm] max-w-[80mm] mx-auto bg-white text-black p-[4mm] font-mono text-[11px] leading-snug shadow-2xl print:shadow-none print:p-0 rounded-xl print:rounded-none box-border break-words"
            >
              {receiptViewMode === 'room_voucher' ? (
                /* Room Charge Voucher (80mm Monochrome) */
                <div className="text-black">
                  <div className="text-center border-b-2 border-black pb-2.5 mb-2.5">
                    <h2 className="text-sm font-black uppercase tracking-tight">ROOM CHARGE VOUCHER</h2>
                    <p className="text-[11px] font-bold mt-0.5">{hotel?.name}</p>
                    {((hotel as any)?.address || hotel?.branding?.address) && (
                      <p className="text-[10px]">{(hotel as any)?.address || hotel?.branding?.address}</p>
                    )}
                    <p className="text-[10px] mt-0.5">{new Date(printingOrder.timestamp).toLocaleString()}</p>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5 text-[11px] border-b border-black pb-2 mb-2.5">
                    <div>
                      <p className="text-[9px] uppercase font-bold">Guest Name</p>
                      <p className="font-black text-xs break-words">{printingOrder.guestName || 'In-House Guest'}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-[9px] uppercase font-bold">Room Number</p>
                      <p className="font-black text-sm">Room {printingOrder.roomNumber}</p>
                    </div>
                    <div>
                      <p className="text-[9px] uppercase font-bold">Bill Number</p>
                      <p className="font-bold text-[10px]">{docketDocNumber}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-[9px] uppercase font-bold">Outlet</p>
                      <p className="font-bold text-[10px] break-words">{printingOrder.outletName || 'Restaurant & Bar'}</p>
                    </div>
                  </div>

                  {printingTransferInfo && (
                    <div className="border border-black bg-white p-1.5 mb-2.5 text-[10px] leading-tight">
                      <p className="font-black uppercase">{printingTransferInfo.docketLine}</p>
                      {printingTransferInfo.docketSubLine && (
                        <p className="mt-0.5">{printingTransferInfo.docketSubLine}</p>
                      )}
                    </div>
                  )}

                  <div className="mb-3">
                    <p className="text-[10px] font-bold uppercase border-b border-black pb-1 mb-1.5">Itemized Charges</p>
                    {printingOrder.itemsList && printingOrder.itemsList.length > 0 ? (
                      <div className="space-y-1">
                        {printingOrder.itemsList.map((item, idx) => (
                          <div key={idx} className="flex justify-between gap-2 text-[11px] font-semibold">
                            <span className="break-words">{item.quantity}x {item.name}</span>
                            <span className="shrink-0">{formatCurrency(item.price * item.quantity, currency, exchangeRate)}</span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-[11px] leading-relaxed">{printingOrder.items}</p>
                    )}

                    <div className="border-t border-black pt-1.5 mt-2 space-y-1 text-[11px]">
                      <div className="flex justify-between">
                        <span>Subtotal:</span>
                        <span>{formatCurrency(printingOrder.price, currency, exchangeRate)}</span>
                      </div>
                      {printingOrder.discount && printingOrder.discount > 0 ? (
                        <div className="flex justify-between text-[10px]">
                          <span>Discount:</span>
                          <span>-{formatCurrency(printingOrder.discount, currency, exchangeRate)}</span>
                        </div>
                      ) : null}
                      {printingOrder.serviceChargeAmount && printingOrder.serviceChargeAmount > 0 ? (
                        <div className="flex justify-between text-[10px]">
                          <span>Service Charge ({printingOrder.serviceChargePercentage || 10}%):</span>
                          <span>+{formatCurrency(printingOrder.serviceChargeAmount, currency, exchangeRate)}</span>
                        </div>
                      ) : null}
                      {printingOrder.taxDetails?.map((tax, idx) => (
                        <div key={idx} className="flex justify-between text-[10px]">
                          <span>{tax.name} ({tax.percentage}%)</span>
                          <span>{tax.isInclusive ? '' : '+'}{formatCurrency(tax.amount, currency, exchangeRate)}</span>
                        </div>
                      ))}
                      {(() => {
                        const resList = allReservationsForTransfer.length > 0 ? allReservationsForTransfer : reservations;
                        const rv = resolveOrderFinancialPresentation(printingOrder, resList);
                        return (
                          <>
                            <div className="flex justify-between font-black text-xs pt-1 border-t border-black">
                              <span>Total Bill:</span>
                              <span>{formatCurrency(rv.orderTotal, currency, exchangeRate)}</span>
                            </div>
                            {rv.directPaid > 0 && (
                              <div className="flex justify-between font-bold text-[11px]">
                                <span>Paid at Outlet (Direct):</span>
                                <span>-{formatCurrency(rv.directPaid, currency, exchangeRate)}</span>
                              </div>
                            )}
                            <div className="flex justify-between font-black text-xs pt-1 border-t-2 border-black">
                              <span>CHARGED TO FOLIO:</span>
                              <span>{formatCurrency(rv.roomCharged || rv.orderTotal, currency, exchangeRate)}</span>
                            </div>
                            {rv.frontDeskSettled > 0 && (
                              <>
                                <div className="flex justify-between font-bold text-[10px] pt-0.5">
                                  <span>Settled via Front Desk:</span>
                                  <span>-{formatCurrency(rv.frontDeskSettled, currency, exchangeRate)}</span>
                                </div>
                                <div className="flex justify-between font-black text-[11px] border-t border-black pt-0.5">
                                  <span>Folio Balance Due:</span>
                                  <span>{formatCurrency(rv.roomPendingOnFolio, currency, exchangeRate)}</span>
                                </div>
                              </>
                            )}
                          </>
                        );
                      })()}
                    </div>
                  </div>

                  {/* Legal Notice */}
                  <div className="bg-white p-2 border border-black text-[9px] leading-snug mb-4">
                    <p className="font-bold text-center uppercase tracking-wide">Important Notice</p>
                    <p className="mt-0.5 text-justify">
                      This transaction has been charged to the guest&apos;s hotel account and is not a payment receipt. Final settlement will occur at checkout.
                    </p>
                  </div>

                  {/* Signatures */}
                  <div className="grid grid-cols-2 gap-4 pt-3 border-t border-dashed border-black text-center text-[10px]">
                    <div>
                      <div className="h-8 border-b border-black"></div>
                      <p className="font-bold mt-1 text-[9px] uppercase">Guest Signature</p>
                    </div>
                    <div>
                      <div className="h-8 border-b border-black"></div>
                      <p className="font-bold mt-1 text-[9px] uppercase">Staff ({printingOrder.cashierName || 'Cashier'})</p>
                    </div>
                  </div>
                </div>
              ) : receiptViewMode === 'receipt' ? (
                /* Direct F&B Receipt (80mm Monochrome) */
                <div className="text-black">
                  <div className="text-center border-b-2 border-black pb-2.5 mb-2.5">
                    <h2 className="text-sm font-black uppercase tracking-tight">F &amp; B RECEIPT</h2>
                    <p className="text-[11px] font-bold mt-0.5">{hotel?.name}</p>
                    {((hotel as any)?.address || hotel?.branding?.address) && (
                      <p className="text-[10px]">{(hotel as any)?.address || hotel?.branding?.address}</p>
                    )}
                    <p className="text-[10px] mt-0.5">{new Date(printingOrder.timestamp).toLocaleString()}</p>
                  </div>

                  <div className="flex justify-between gap-2 text-[11px] border-b border-black pb-2 mb-2.5">
                    <div>
                      <p className="text-[9px] font-bold uppercase">Customer</p>
                      <p className="font-black break-words">{printingOrder.guestName || (printingOrder.roomNumber === 'Walk-in' ? 'Walk-in Guest' : `Room ${printingOrder.roomNumber}`)}</p>
                      {printingOrder.roomNumber && printingOrder.roomNumber !== 'Walk-in' && (
                        <p className="text-[10px] font-bold">Room {printingOrder.roomNumber}</p>
                      )}
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-[9px] font-bold uppercase">Bill #</p>
                      <p className="font-bold text-[10px]">{docketDocNumber}</p>
                    </div>
                  </div>

                  {printingTransferInfo && (
                    <div className="border border-black bg-white p-1.5 mb-2.5 text-[10px] leading-tight">
                      <p className="font-black uppercase">{printingTransferInfo.docketLine}</p>
                      {printingTransferInfo.docketSubLine && (
                        <p className="mt-0.5">{printingTransferInfo.docketSubLine}</p>
                      )}
                    </div>
                  )}

                  <div className="mb-3">
                    <p className="text-[10px] font-bold uppercase border-b border-black pb-1 mb-1.5">Order Items</p>
                    {printingOrder.itemsList ? (
                      <div className="space-y-1">
                        {printingOrder.itemsList.map((item, idx) => (
                          <div key={idx} className="flex justify-between gap-2 text-[11px] font-bold">
                            <span className="break-words">{item.quantity}x {item.name}</span>
                            <span className="shrink-0">{formatCurrency(item.price * item.quantity, currency, exchangeRate)}</span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-[11px] leading-relaxed">{printingOrder.items}</p>
                    )}

                    <div className="border-t border-black pt-1.5 mt-2 space-y-1 text-[11px]">
                      <div className="flex justify-between">
                        <span>Subtotal:</span>
                        <span>{formatCurrency(printingOrder.price, currency, exchangeRate)}</span>
                      </div>
                      {printingOrder.discount && printingOrder.discount > 0 ? (
                        <div className="flex justify-between text-[10px]">
                          <span>Discount:</span>
                          <span>-{formatCurrency(printingOrder.discount, currency, exchangeRate)}</span>
                        </div>
                      ) : null}
                      {printingOrder.serviceChargeAmount && printingOrder.serviceChargeAmount > 0 ? (
                        <div className="flex justify-between text-[10px]">
                          <span>Service Charge ({printingOrder.serviceChargePercentage || 10}%):</span>
                          <span>+{formatCurrency(printingOrder.serviceChargeAmount, currency, exchangeRate)}</span>
                        </div>
                      ) : null}
                      {printingOrder.taxDetails?.map((tax, idx) => (
                        <div key={idx} className="flex justify-between text-[10px]">
                          <span>{tax.name} ({tax.percentage}%)</span>
                          <span>{tax.isInclusive ? '' : '+'}{formatCurrency(tax.amount, currency, exchangeRate)}</span>
                        </div>
                      ))}
                      <div className="flex justify-between font-black text-xs pt-1 border-t border-black">
                        <span>GRAND TOTAL:</span>
                        <span>{formatCurrency(printingOrder.totalAmount || printingOrder.price, currency, exchangeRate)}</span>
                      </div>

                      {/* Payment Methods Breakdown */}
                      {(() => {
                        const resList = allReservationsForTransfer.length > 0 ? allReservationsForTransfer : reservations;
                        const pr = resolveOrderFinancialPresentation(printingOrder, resList);

                        return (
                          <div className="pt-1.5 border-t border-black space-y-1 text-black">
                            {pr.outletPayments.map((pay, idx) => (
                              <div key={idx} className="flex justify-between font-bold text-[10px]">
                                <span className="uppercase">PAID ({pay.method} - OUTLET):</span>
                                <span>{formatCurrency(pay.amount, currency, exchangeRate)}</span>
                              </div>
                            ))}
                            {pr.frontDeskPayments.map((pay, idx) => (
                              <div key={`fd-${idx}`} className="flex justify-between font-bold text-[10px]">
                                <span className="uppercase">SETTLED (FRONT DESK - {pay.method}):</span>
                                <span>{formatCurrency(pay.amount, currency, exchangeRate)}</span>
                              </div>
                            ))}
                            {pr.folioAdjustmentSettled > 0.01 && (
                              <div className="flex justify-between font-bold text-[10px]">
                                <span className="uppercase">SETTLED (FRONT DESK FOLIO):</span>
                                <span>{formatCurrency(pr.folioAdjustmentSettled, currency, exchangeRate)}</span>
                              </div>
                            )}
                            {pr.roomPendingOnFolio > 0.01 && (
                              <div className="flex justify-between font-bold text-[10px]">
                                <span className="uppercase">CHARGED TO ROOM FOLIO (DUE):</span>
                                <span>{formatCurrency(pr.roomPendingOnFolio, currency, exchangeRate)}</span>
                              </div>
                            )}
                            {pr.balanceOwingUnposted > 0.01 && (
                              <div className="flex justify-between font-bold text-[10px]">
                                <span className="uppercase">UNPAID BALANCE DUE:</span>
                                <span>{formatCurrency(pr.balanceOwingUnposted, currency, exchangeRate)}</span>
                              </div>
                            )}
                            <div className="pt-1 mt-1 border-t border-black space-y-0.5">
                              <div className="flex justify-between font-black text-[11px]">
                                <span className="uppercase">TOTAL PAID / SETTLED:</span>
                                <span>{formatCurrency(pr.totalPaidOrSettled, currency, exchangeRate)}</span>
                              </div>
                              <div className="flex justify-between font-black text-[11px]">
                                <span className="uppercase">BALANCE DUE:</span>
                                <span>{formatCurrency(pr.balanceDue, currency, exchangeRate)}</span>
                              </div>
                            </div>
                            <div className="pt-1.5 text-center font-black text-[10px] uppercase tracking-wider">
                              {pr.isCompletelySettled
                                ? (pr.frontDeskSettled > 0 && pr.directPaid > 0
                                    ? '[SETTLED IN FULL • OUTLET & FRONT DESK]'
                                    : pr.frontDeskSettled > 0
                                    ? '[SETTLED VIA FRONT DESK FOLIO]'
                                    : '[PAID IN FULL]')
                                : (pr.roomPendingOnFolio > 0.01 && pr.directPaid > 0
                                    ? '[PARTIAL OUTLET - BALANCE ON FOLIO]'
                                    : pr.roomPendingOnFolio > 0.01
                                    ? '[CHARGED TO ROOM FOLIO]'
                                    : '[PAYMENT PENDING / BALANCE DUE]')}
                            </div>
                          </div>
                        );
                      })()}
                    </div>
                  </div>

                  <div className="text-center border-t-2 border-dashed border-black pt-2">
                    <p className="text-[10px] font-bold uppercase tracking-wider">Thank You For Your Patronage!</p>
                    <p className="text-[9px] mt-0.5">Cashier: {printingOrder.cashierName || 'Staff'}</p>
                  </div>
                </div>
              ) : (
                /* Kitchen Docket (KOT) — 80mm Monochrome */
                <div className="text-black">
                  <div className="text-center border-b-2 border-black pb-2 mb-2">
                    <h2 className="text-sm font-black uppercase tracking-tight">KITCHEN TICKET (KOT)</h2>
                    <p className="text-[11px] font-bold">{hotel?.name}</p>
                    <p className="text-[10px]">{new Date(printingOrder.timestamp).toLocaleTimeString()} • {new Date(printingOrder.timestamp).toLocaleDateString()}</p>
                  </div>

                  <div className="flex justify-between gap-2 border-b-2 border-black pb-2 mb-2.5">
                    <div>
                      <p className="text-[9px] font-bold uppercase">Destination</p>
                      <p className="text-sm font-black">{printingOrder.roomNumber === 'Walk-in' ? (printingOrder.tableNumber ? `Table ${printingOrder.tableNumber}` : 'Walk-in') : `Room ${printingOrder.roomNumber}`}</p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-[9px] font-bold uppercase">Ticket ID</p>
                      <p className="text-xs font-bold font-mono">#{(printingOrder.id || '').slice(-6).toUpperCase()}</p>
                    </div>
                  </div>

                  {printingTransferInfo && (
                    <div className="border-2 border-black bg-white p-1.5 mb-2.5 text-[10px] leading-tight">
                      <p className="font-black uppercase">{printingTransferInfo.docketLine}</p>
                      {printingTransferInfo.docketSubLine && (
                        <p className="mt-0.5 font-bold">{printingTransferInfo.docketSubLine}</p>
                      )}
                    </div>
                  )}

                  <div className="mb-3">
                    <p className="text-[10px] font-bold uppercase border-b border-black pb-1 mb-1.5">Preparation List</p>
                    {printingOrder.itemsList ? (
                      <div className="space-y-1.5">
                        {printingOrder.itemsList.map((item, idx) => (
                          <div key={idx} className="flex justify-between text-xs font-black">
                            <span className="break-words">{item.quantity}x {item.name}</span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs font-bold leading-relaxed">{printingOrder.items}</p>
                    )}
                  </div>

                  {printingOrder.notes && (
                    <div className="mb-3 bg-white pl-2 py-1 border-l-2 border-black">
                      <p className="text-[9px] font-bold uppercase">Special Instructions:</p>
                      <p className="text-[11px] italic font-bold mt-0.5">{printingOrder.notes}</p>
                    </div>
                  )}

                  <div className="text-center border-t-2 border-dashed border-black pt-2">
                    <p className="text-[10px] font-bold uppercase">Kitchen Copy • Chef Check</p>
                  </div>
                </div>
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5 print:hidden">
              <button 
                type="button"
                onClick={() => {
                  printDocument(document.getElementById('fandb-printable-document'), {
                    title: docketExportName,
                    pageSize: '80mm auto',
                    pageMargin: '0'
                  });
                }}
                className="bg-black text-zinc-50 border border-zinc-700 px-5 py-2.5 rounded-xl text-xs font-bold hover:bg-zinc-800 transition-all active:scale-95 flex items-center gap-2"
              >
                <Printer size={16} />
                Print 80mm Docket
              </button>
              <button 
                type="button"
                onClick={() => {
                  generatePdfExport(document.getElementById('fandb-printable-document'), {
                    title: docketExportName,
                    filename: `${docketExportName}.pdf`,
                    pageSize: '80mm',
                    margin: 3
                  });
                }}
                className="bg-zinc-900 text-zinc-100 border border-zinc-700 px-5 py-2.5 rounded-xl text-xs font-bold hover:bg-zinc-800 transition-all active:scale-95 flex items-center gap-2"
              >
                <Download size={16} />
                Download 80mm PDF
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* Add Order Modal (POS) */}
      {showAddModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-5xl max-h-[90vh] h-[85vh] flex flex-col overflow-hidden my-auto shadow-2xl"
          >
            <div className="p-6 border-b border-zinc-800 flex items-center justify-between">
              <div>
                <h2 className="text-xl font-bold text-zinc-50">F & B POS</h2>
                <p className="text-xs text-zinc-500">Create new room service or walk-in order</p>
              </div>
              <button 
                onClick={() => setShowAddModal(false)}
                className="p-2 hover:bg-zinc-800 rounded-full text-zinc-500 transition-colors"
              >
                <XCircle size={24} />
              </button>
            </div>

            <div className="flex-1 flex overflow-hidden">
              {/* Left Column: Menu */}
              <div className="flex-1 border-r border-zinc-800 flex flex-col overflow-hidden">
                <div className="p-4 border-b border-zinc-800 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setNewOrder(prev => ({ ...prev, category: 'all' }))}
                    className={cn(
                      "px-4 py-2 rounded-xl text-xs font-bold uppercase tracking-wider transition-all",
                      newOrder.category === 'all' 
                        ? "bg-emerald-500 text-black" 
                        : "bg-zinc-800 text-zinc-400 hover:bg-zinc-700"
                    )}
                  >
                    All
                  </button>
                  {fbCategories.map(cat => (
                    <button
                      key={cat.id}
                      type="button"
                      onClick={() => setNewOrder(prev => ({ ...prev, category: cat.name }))}
                      className={cn(
                        "px-4 py-2 rounded-xl text-xs font-bold uppercase tracking-wider transition-all",
                        newOrder.category === cat.name 
                          ? "bg-emerald-500 text-black" 
                          : "bg-zinc-800 text-zinc-400 hover:bg-zinc-700"
                      )}
                    >
                      {cat.name}
                    </button>
                  ))}
                </div>
                <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-6">
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                    {filteredInventory.map(item => (
                        <button
                          key={item.id}
                          onClick={() => addToCart(item)}
                          className="bg-zinc-950 border border-zinc-800 p-4 rounded-2xl text-left hover:border-emerald-500/50 transition-all group active:scale-95"
                        >
                          <div className="flex items-center justify-between mb-2">
                            {item.category.toLowerCase().includes('food') || item.category.toLowerCase().includes('meal') ? <Pizza size={16} className="text-amber-500" /> : 
                             item.category.toLowerCase().includes('drink') || item.category.toLowerCase().includes('bev') ? <Coffee size={16} className="text-blue-500" /> :
                             <Utensils size={16} className="text-zinc-500" />}
                            <Plus size={14} className="text-zinc-500 group-hover:text-emerald-500" />
                          </div>
                          <div className="text-sm font-bold text-zinc-50 mb-1 line-clamp-1">{item.name}</div>
                          <div className="text-xs font-bold text-emerald-500">{item.price.toLocaleString()}</div>
                        </button>
                      ))}
                  </div>

                  {/* Custom Item Form */}
                  <div className="bg-zinc-950 border border-zinc-800 p-6 rounded-2xl mt-auto">
                    <h3 className="text-sm font-bold text-zinc-50 mb-4 flex items-center gap-2">
                      <Plus size={16} className="text-emerald-500" />
                      Add Custom Item
                    </h3>
                    <form onSubmit={addCustomToCart} className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div className="sm:col-span-1">
                        <input
                          type="text"
                          placeholder="Item Name"
                          value={customItem.name}
                          onChange={(e) => setCustomItem({ ...customItem, name: e.target.value })}
                          className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                        />
                      </div>
                      <div className="sm:col-span-1">
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          placeholder="Price"
                          value={customItem.price || ''}
                          onChange={(e) => setCustomItem({ ...customItem, price: Number(e.target.value) })}
                          className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={!customItem.name || customItem.price <= 0}
                        className="bg-emerald-500 text-black rounded-xl text-xs font-bold hover:bg-emerald-600 transition-all active:scale-95 disabled:opacity-50"
                      >
                        Add to Cart
                      </button>
                    </form>
                  </div>
                </div>
              </div>

              {/* Right Column: Cart & Details */}
              <div className="w-80 bg-zinc-950 flex flex-col overflow-hidden">
                <div className="p-4 border-b border-zinc-800">
                  <div className="flex items-center gap-2 text-zinc-400 mb-4">
                    <ShoppingCart size={18} />
                    <span className="text-sm font-bold uppercase tracking-wider">Current Order</span>
                  </div>
                  
                  <div className="space-y-3 max-h-[30vh] overflow-y-auto pr-2">
                    {cart.length === 0 ? (
                      <div className="text-center py-8 text-zinc-600">
                        <Utensils size={32} className="mx-auto mb-2 opacity-20" />
                        <p className="text-xs">Cart is empty</p>
                      </div>
                    ) : (
                      cart.map(item => (
                        <div key={item.id} className="flex items-center justify-between gap-3 bg-zinc-900/50 p-2 rounded-xl border border-zinc-800/50">
                          <div className="flex-1 min-w-0">
                            <div className="text-xs font-bold text-zinc-50 truncate">{item.name}</div>
                            <div className="text-[10px] text-emerald-500 font-bold">{formatCurrency(item.price, currency, exchangeRate)}</div>
                          </div>
                          <div className="flex items-center gap-2">
                            <button 
                              onClick={() => updateCartQuantity(item.id, -1)}
                              className="w-6 h-6 bg-zinc-800 rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-50"
                            >
                              <Minus size={12} />
                            </button>
                            <span className="text-xs font-bold text-zinc-50 w-4 text-center">{item.quantity}</span>
                            <button 
                              onClick={() => updateCartQuantity(item.id, 1)}
                              className="w-6 h-6 bg-zinc-800 rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-50"
                            >
                              <Plus size={12} />
                            </button>
                            <button 
                              onClick={() => removeFromCart(item.id)}
                              className="text-zinc-600 hover:text-red-500 ml-1"
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto p-4 space-y-4">
                  {/* Outlet & Order Type */}
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <label className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Outlet</label>
                      <select
                        value={newOrder.outletId}
                        onChange={(e) => {
                          const outlet = configuredOutlets.find(o => o.id === e.target.value);
                          setNewOrder({
                            ...newOrder,
                            outletId: e.target.value,
                            outletName: outlet?.name || 'Main Restaurant'
                          });
                        }}
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      >
                        {configuredOutlets.map(outlet => (
                          <option key={outlet.id} value={outlet.id}>
                            {outlet.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Order Type</label>
                      <select
                        value={newOrder.orderType}
                        onChange={(e) => setNewOrder({ ...newOrder, orderType: e.target.value as any })}
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      >
                        <option value="dine_in">Dine-in</option>
                        <option value="room_service">Room Service</option>
                        <option value="takeaway">Takeaway</option>
                        <option value="bar">Bar / Lounge</option>
                      </select>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Table (Optional)</label>
                    <select
                      value={newOrder.tableId}
                      onChange={(e) => {
                        const table = tables.find(t => t.id === e.target.value);
                        setNewOrder({ ...newOrder, tableId: e.target.value, tableNumber: table?.tableNumber || '' });
                      }}
                      className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    >
                      <option value="">No Table</option>
                      {tables.map(table => (
                        <option key={table.id} value={table.id}>
                          Table {table.tableNumber} ({table.status})
                        </option>
                      ))}
                    </select>
                  </div>

                    <div className="space-y-2">
                    <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Room & Guest</label>
                    <select
                      required
                      value={newOrder.roomNumber}
                      onChange={(e) => {
                        const roomNum = e.target.value;
                        const matchedRes = reservations.find(r => String(r.roomNumber).trim() === String(roomNum).trim() && r.status === 'checked_in') || reservations.find(r => String(r.roomNumber).trim() === String(roomNum).trim());
                        const targetRoom = roomNum && roomNum !== 'Walk-in'
                          ? findTargetRoomForOrder(rooms, { roomId: matchedRes?.roomId, roomNumber: roomNum, reservation: matchedRes })
                          : undefined;
                        const isBlocked = isRoomRestaurantPostingBlocked(targetRoom);
                        setNewOrder({ 
                          ...newOrder, 
                          roomNumber: roomNum, 
                          guestId: matchedRes?.guestId || matchedRes?.id || '',
                          reservationId: matchedRes?.id || '',
                          payments: (roomNum && roomNum !== 'Walk-in' && matchedRes && !isBlocked)
                            ? [{ amount: 0, method: 'room', settlementSource: 'F&B Outlet' }]
                            : [{ amount: 0, method: 'cash', settlementSource: 'F&B Outlet' }]
                        });
                      }}
                      className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    >
                      <option value="">Select Room</option>
                      <option value="Walk-in">Walk-in Guest</option>
                      {reservations.map(res => {
                        const resRoom = findTargetRoomForOrder(rooms, { roomId: res.roomId, roomNumber: res.roomNumber, reservation: res });
                        const isResBlocked = isRoomRestaurantPostingBlocked(resRoom);
                        const resTransferInfo = resolveTransferInfo({
                          reservationId: res.id,
                          orderRoomNumber: res.roomNumber,
                        });
                        return (
                          <option key={res.id} value={res.roomNumber}>
                            Room {res.roomNumber} ({res.guestName}){resTransferInfo ? ` [Transferred from Rm ${resTransferInfo.originalRoomNumber}]` : ''}{isResBlocked ? ' [RESTAURANT BLOCKED]' : ''}
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  {/* Walk-in Guest Account Selector (allows returning guests without active room to use Account Deposit) */}
                  {newOrder.roomNumber === 'Walk-in' && (
                    <div className="space-y-1.5">
                      <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Walk-in Guest Profile (Optional / For Deposit Wallet)</label>
                      <select
                        value={newOrder.guestId}
                        onChange={(e) => setNewOrder({ ...newOrder, guestId: e.target.value })}
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      >
                        <option value="">Anonymous Walk-in</option>
                        {[...guests]
                          .sort((a, b) => (b.depositBalance || 0) - (a.depositBalance || 0))
                          .map(g => {
                            const dep = getAvailableGuestDeposit(g);
                            return (
                              <option key={g.id} value={g.id}>
                                {g.name}{g.phone ? ` (${g.phone})` : ''}{dep > 0.01 ? ` — Deposit: ${formatCurrency(dep, currency, exchangeRate)}` : ''}
                              </option>
                            );
                          })}
                      </select>
                    </div>
                  )}

                  {/* Room & Guest Verification Card */}
                  {newOrder.roomNumber && newOrder.roomNumber !== 'Walk-in' && (() => {
                    const verifiedRes = reservations.find(r => r.roomNumber === newOrder.roomNumber && r.status === 'checked_in');
                    const selectedOutlet = configuredOutlets.find(o => o.id === newOrder.outletId);
                    const allowRoomCharge = selectedOutlet?.allowRoomCharge !== false;
                    const verifiedRoom = findTargetRoomForOrder(rooms, { roomId: verifiedRes?.roomId, roomNumber: newOrder.roomNumber, reservation: verifiedRes });
                    const isRestBlocked = isRoomRestaurantPostingBlocked(verifiedRoom);
                    const verifiedTransferInfo = verifiedRes
                      ? resolveTransferInfo({ reservationId: verifiedRes.id, orderRoomNumber: verifiedRes.roomNumber })
                      : null;

                    if (verifiedRes) {
                      return (
                        <div className={cn(
                          "p-3 border rounded-xl space-y-1.5 text-xs",
                          isRestBlocked ? "bg-red-500/10 border-red-500/30" : "bg-zinc-900/90 border-zinc-800"
                        )}>
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] font-bold uppercase text-zinc-400">Verified In-House Guest</span>
                            <span className="px-1.5 py-0.5 rounded text-[9px] font-black bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                              Checked In
                            </span>
                          </div>
                          <div className="font-bold text-zinc-100">{verifiedRes.guestName}</div>
                          <div className="text-[10px] text-zinc-400 flex items-center justify-between pt-1 border-t border-zinc-800/60">
                            <span>Room {verifiedRes.roomNumber}</span>
                            {isRestBlocked ? (
                              <span className="text-red-400 font-bold flex items-center gap-1">
                                <Lock size={11} /> Restaurant Posting Blocked
                              </span>
                            ) : allowRoomCharge ? (
                              <span className="text-emerald-400 font-semibold flex items-center gap-1">
                                <CheckCircle2 size={11} /> Room Charge Allowed
                              </span>
                            ) : (
                              <span className="text-amber-400 font-semibold flex items-center gap-1">
                                <AlertTriangle size={11} /> Outlet Disabled
                              </span>
                            )}
                          </div>
                          {verifiedTransferInfo && (
                            <div className="mt-1.5 p-2 bg-amber-500/10 border border-amber-500/25 rounded-lg text-[10px] text-amber-300 space-y-0.5">
                              <div className="font-bold flex items-center gap-1 text-amber-200">
                                <ArrowLeftRight size={11} className="shrink-0" />
                                <span>{verifiedTransferInfo.badgeText}</span>
                              </div>
                              <p className="text-amber-300/90">{verifiedTransferInfo.detailText}</p>
                              <p className="text-[9px] text-amber-400/80">Info only — charges post to active reservation folio.</p>
                            </div>
                          )}
                          {isRestBlocked && (
                            <div className="pt-1.5 text-[11px] text-red-300 font-semibold flex items-start gap-1.5">
                              <AlertCircle size={13} className="shrink-0 mt-0.5 text-red-400" />
                              <span>{RESTAURANT_POSTING_BLOCKED_MESSAGE}</span>
                            </div>
                          )}
                        </div>
                      );
                    }

                    return (
                      <div className="p-2.5 bg-amber-500/10 border border-amber-500/20 rounded-xl text-amber-400 text-[10px] font-medium flex items-center gap-1.5">
                        <AlertCircle size={14} className="shrink-0" />
                        <span>Room {newOrder.roomNumber} is not currently checked in. Orders cannot be charged to room.</span>
                      </div>
                    );
                  })()}

                  {newOrder.roomNumber && (() => {
                    const activeRoomForPayment = newOrder.roomNumber !== 'Walk-in'
                      ? findTargetRoomForOrder(rooms, { roomNumber: newOrder.roomNumber })
                      : undefined;
                    const isCurrentRoomBlocked = isRoomRestaurantPostingBlocked(activeRoomForPayment);
                    const matchedRoomRes = newOrder.roomNumber !== 'Walk-in'
                      ? (reservations.find(r => String(r.roomNumber).trim() === String(newOrder.roomNumber).trim() && r.status === 'checked_in') || reservations.find(r => String(r.roomNumber).trim() === String(newOrder.roomNumber).trim()))
                      : undefined;
                    const orderGuest = guests.find(g => g.id === (matchedRoomRes?.guestId || newOrder.guestId));
                    const availOrderDeposit = getAvailableGuestDeposit(orderGuest);
                    return (
                    <div className="p-4 bg-zinc-950 rounded-2xl border border-zinc-800 space-y-4">
                      <div className="flex items-center justify-between flex-wrap gap-2">
                        <div className="flex items-center gap-2 text-emerald-500 font-bold text-xs uppercase tracking-wider">
                          <DollarSign size={14} />
                          Payments
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                          {availOrderDeposit > 0.01 && (
                            <button
                              type="button"
                              onClick={() => setNewOrder({
                                ...newOrder,
                                payments: [{ amount: Number(Math.min(availOrderDeposit, newOrder.price || availOrderDeposit).toFixed(2)), method: 'deposit', settlementSource: 'F&B Outlet' }]
                              })}
                              className="px-2 py-0.5 rounded border text-[10px] font-bold uppercase transition-colors bg-emerald-500/15 text-emerald-300 border-emerald-500/35 hover:bg-emerald-500/25 flex items-center gap-1"
                              title="Pay from Guest Account Deposit"
                            >
                              <Wallet size={10} />
                              Use Deposit ({formatCurrency(availOrderDeposit, currency, exchangeRate)})
                            </button>
                          )}
                          {newOrder.roomNumber !== 'Walk-in' && (
                            <button
                              type="button"
                              onClick={() => {
                                if (isCurrentRoomBlocked) {
                                  toast.error(RESTAURANT_POSTING_BLOCKED_MESSAGE);
                                  return;
                                }
                                setNewOrder({
                                  ...newOrder,
                                  payments: [{ amount: 0, method: 'room', settlementSource: 'F&B Outlet' }]
                                });
                              }}
                              className={cn(
                                "px-2 py-0.5 rounded border text-[10px] font-bold uppercase transition-colors",
                                isCurrentRoomBlocked
                                  ? "bg-red-500/10 text-red-400 border-red-500/30 cursor-not-allowed opacity-75"
                                  : "bg-emerald-500/10 text-emerald-400 border-emerald-500/30 hover:bg-emerald-500/20"
                              )}
                              title={isCurrentRoomBlocked ? RESTAURANT_POSTING_BLOCKED_MESSAGE : "Set full order payment to Charge to Room"}
                            >
                              Charge to Room
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setNewOrder({
                              ...newOrder,
                              payments: [...newOrder.payments, { amount: 0, method: 'cash' }]
                            })}
                            className="flex items-center gap-1 text-[10px] font-bold text-emerald-500 hover:text-emerald-400 uppercase"
                          >
                            <Plus size={12} /> Add Split
                          </button>
                        </div>
                      </div>

                      <div className="space-y-3">
                        {newOrder.payments.map((pay, index) => (
                          <div key={index} className="grid grid-cols-2 gap-3 p-3 bg-zinc-900 border border-zinc-800 rounded-xl relative group">
                            {newOrder.payments.length > 1 && (
                              <button
                                type="button"
                                onClick={() => {
                                  const updated = [...newOrder.payments];
                                  updated.splice(index, 1);
                                  setNewOrder({ ...newOrder, payments: updated });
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
                                value={pay.amount || ''}
                                onChange={(e) => {
                                  const val = Number(e.target.value);
                                  const updated = [...newOrder.payments];
                                  updated[index].amount = val;
                                  setNewOrder({ ...newOrder, payments: updated });
                                }}
                                placeholder="0.00"
                              />
                            </div>
                            <div>
                              <label className="block text-[9px] font-semibold text-zinc-500 uppercase mb-1">Method</label>
                              <select 
                                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1 text-xs text-zinc-50 focus:border-emerald-500 outline-none"
                                value={pay.method}
                                onChange={(e) => {
                                  if (e.target.value === 'room' && isCurrentRoomBlocked) {
                                    toast.error(RESTAURANT_POSTING_BLOCKED_MESSAGE);
                                    return;
                                  }
                                  const updated = [...newOrder.payments];
                                  updated[index].method = e.target.value as any;
                                  setNewOrder({ ...newOrder, payments: updated });
                                }}
                              >
                                <option value="cash">Cash</option>
                                <option value="card">Card</option>
                                <option value="transfer">Transfer</option>
                                <option value="deposit" disabled={availOrderDeposit <= 0.01}>
                                  Guest Deposit ({formatCurrency(availOrderDeposit, currency, exchangeRate)})
                                </option>
                                {!isCurrentRoomBlocked && <option value="room">Charge to Room</option>}
                              </select>
                            </div>
                          </div>
                        ))}
                      </div>

                      {(() => {
                        const activeTaxes = (hotel?.taxes || []).filter(t => {
                          const status = (t.status || '').toLowerCase().trim();
                          const category = (t.category || '').toLowerCase().trim();
                          return status === 'active' && (category === 'restaurant' || category === 'f & b' || category === 'all');
                        });
                        const exclusiveTaxes = activeTaxes.filter(t => !t.isInclusive);
                        const totalExclusiveTax = exclusiveTaxes.reduce((acc, t) => acc + (newOrder.price * (t.percentage / 100)), 0);
                        
                        let discountAmount = 0;
                        if (newOrder.discount > 0) {
                          if (newOrder.discountType === 'percentage') {
                            discountAmount = ((newOrder.price + totalExclusiveTax) * newOrder.discount) / 100;
                          } else {
                            discountAmount = newOrder.discount;
                          }
                        }
                        const grandTotal = newOrder.price + totalExclusiveTax - discountAmount;
                        const isRoomEligible = Boolean(
                          newOrder.roomNumber && 
                          newOrder.roomNumber !== 'Walk-in' && 
                          reservations.find(r => String(r.roomNumber).trim() === String(newOrder.roomNumber).trim() && r.status === 'checked_in')
                        );
                        const directCollected = newOrder.payments.filter(p => p.method !== 'room').reduce((acc, p) => acc + (p.amount || 0), 0);
                        const totalCollected = newOrder.payments.reduce((acc, p) => acc + (p.amount || 0), 0);
                        const posOwing = Math.max(0, grandTotal - directCollected);
                        const posChange = Math.max(0, directCollected - grandTotal);

                        return (
                          <div className="space-y-1.5 pt-2 border-t border-zinc-900">
                            <div className="flex justify-between items-center">
                              <span className="text-[10px] text-zinc-500 uppercase font-bold">
                                {isRoomEligible ? 'Paid at Outlet (POS)' : 'Total Collected'}
                              </span>
                              <span className={cn(
                                "text-xs font-bold",
                                directCollected >= grandTotal ? "text-emerald-500" : (directCollected > 0 ? "text-blue-400" : "text-zinc-400")
                              )}>
                                {formatCurrency(directCollected, currency, exchangeRate)} / {formatCurrency(grandTotal, currency, exchangeRate)}
                              </span>
                            </div>

                            {posOwing > 0 ? (
                              isRoomEligible ? (
                                <div className="flex justify-between items-center p-2 rounded-lg bg-blue-500/10 border border-blue-500/20 text-blue-400 font-bold text-xs">
                                  <span className="text-[10px] uppercase tracking-wider flex items-center gap-1">
                                    <BedDouble size={12} /> Balance Charged to Room
                                  </span>
                                  <span>{formatCurrency(posOwing, currency, exchangeRate)}</span>
                                </div>
                              ) : (
                                <div className="flex justify-between items-center p-2 rounded-lg bg-red-500/10 border border-red-500/20 text-red-400 font-bold text-xs">
                                  <span className="text-[10px] uppercase tracking-wider flex items-center gap-1">
                                    <AlertCircle size={12} /> Owing / Balance Due
                                  </span>
                                  <span>{formatCurrency(posOwing, currency, exchangeRate)}</span>
                                </div>
                              )
                            ) : posChange > 0 ? (
                              <div className="flex justify-between items-center p-2 rounded-lg bg-cyan-500/10 border border-cyan-500/20 text-cyan-400 font-bold text-xs">
                                <span className="text-[10px] uppercase tracking-wider flex items-center gap-1">
                                  <CheckCircle2 size={12} /> Change Due (We Owe)
                                </span>
                                <span>{formatCurrency(posChange, currency, exchangeRate)}</span>
                              </div>
                            ) : (
                              <div className="flex justify-between items-center p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 font-bold text-xs">
                                <span className="text-[10px] uppercase tracking-wider flex items-center gap-1">
                                  <CheckCircle2 size={12} /> Fully Paid at Outlet
                                </span>
                                <span>{formatCurrency(grandTotal, currency, exchangeRate)}</span>
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                    );
                  })()}

                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Discount</label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={newOrder.discount || ''}
                        onChange={(e) => setNewOrder({ ...newOrder, discount: Number(e.target.value) })}
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                        placeholder="0"
                      />
                    </div>
                    <div className="space-y-2">
                      <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Type</label>
                      <select
                        value={newOrder.discountType}
                        onChange={(e) => setNewOrder({ ...newOrder, discountType: e.target.value as any })}
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                      >
                        <option value="fixed">Fixed</option>
                        <option value="percentage">%</option>
                      </select>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Special Notes</label>
                    <textarea
                      value={newOrder.notes}
                      onChange={(e) => setNewOrder({ ...newOrder, notes: e.target.value })}
                      className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500/50 h-20 resize-none"
                      placeholder="e.g. No onions, extra ice..."
                    />
                  </div>
                </div>

                <div className="p-4 bg-zinc-900 border-t border-zinc-800 space-y-2">
                  <div className="flex justify-between text-xs text-zinc-500 uppercase font-bold mb-2">
                    <span>Order Summary</span>
                  </div>
                  <div className="flex justify-between text-xs">
                    <span className="text-zinc-500">Subtotal</span>
                    <span className="text-zinc-50">{formatCurrency(newOrder.price, currency, exchangeRate)}</span>
                  </div>
                  {(() => {
                    const activeTaxes = (hotel?.taxes || []).filter(t => {
                      const status = (t.status || '').toLowerCase().trim();
                      const category = (t.category || '').toLowerCase().trim();
                      return status === 'active' && (category === 'restaurant' || category === 'f & b' || category === 'all');
                    });
                    
                    const inclusiveTaxes = activeTaxes.filter(t => t.isInclusive);
                    const exclusiveTaxes = activeTaxes.filter(t => !t.isInclusive);
                    
                    const baseAmount = newOrder.price;
                    const totalExclusiveTax = exclusiveTaxes.reduce((acc, t) => acc + (baseAmount * (t.percentage / 100)), 0);

                    return (
                      <>
                        {inclusiveTaxes.map(tax => (
                          <div key={tax.id} className="flex justify-between text-[10px] text-blue-400/80">
                            <span>{tax.name} ({tax.percentage}%) [Incl.]</span>
                            <span>{formatCurrency(baseAmount - (baseAmount / (1 + (tax.percentage / 100))), currency, exchangeRate)}</span>
                          </div>
                        ))}
                        {exclusiveTaxes.map(tax => (
                          <div key={tax.id} className="flex justify-between text-[10px] text-emerald-400/80">
                            <span>{tax.name} ({tax.percentage}%) [Excl.]</span>
                            <span>+{formatCurrency(baseAmount * (tax.percentage / 100), currency, exchangeRate)}</span>
                          </div>
                        ))}
                        <div className="flex justify-between items-center pt-2 border-t border-zinc-800 mt-2">
                          <span className="text-sm font-bold text-zinc-50">Grand Total</span>
                          <span className="text-xl font-black text-emerald-500">{formatCurrency(baseAmount + totalExclusiveTax, currency, exchangeRate)}</span>
                        </div>
                      </>
                    );
                  })()}
                  <button
                    onClick={handleAddOrder}
                    disabled={!newOrder.roomNumber || cart.length === 0 || isSaving}
                    className="w-full py-3 bg-emerald-500 text-black rounded-xl font-bold hover:bg-emerald-600 transition-all active:scale-95 disabled:opacity-50 flex items-center justify-center gap-2 mt-2"
                  >
                    {isSaving ? (
                      <RefreshCw size={18} className="animate-spin" />
                    ) : (
                      <>
                        <CheckCircle2 size={18} />
                        Complete Order
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>
          </motion.div>
        </div>
      )}
      {/* Table Management Modal */}
      {showTableModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-[60] flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-md max-h-[90vh] overflow-y-auto my-auto shadow-2xl"
          >
            <div className="p-6 border-b border-zinc-800 flex items-center justify-between">
              <h2 className="text-xl font-bold text-zinc-50">{editingTable ? 'Edit Table' : 'Add New Table'}</h2>
              <button onClick={() => setShowTableModal(false)} className="text-zinc-500 hover:text-zinc-300">
                <XCircle size={24} />
              </button>
            </div>
            <form onSubmit={handleAddTable} className="p-6 space-y-4">
              <div>
                <label className="block text-[10px] font-bold text-zinc-500 uppercase tracking-wider mb-2">Table Number</label>
                <input
                  type="text"
                  required
                  value={editingTable?.tableNumber || ''}
                  onChange={(e) => setEditingTable(prev => ({ ...prev!, tableNumber: e.target.value }))}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-3 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                  placeholder="e.g. 1, 2, B1, etc."
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold text-zinc-500 uppercase tracking-wider mb-2">Capacity</label>
                <input
                  type="number"
                  required
                  min="1"
                  value={editingTable?.capacity || 4}
                  onChange={(e) => setEditingTable(prev => ({ ...prev!, capacity: parseInt(e.target.value) }))}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-3 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold text-zinc-500 uppercase tracking-wider mb-2">Status</label>
                <select
                  value={editingTable?.status || 'available'}
                  onChange={(e) => setEditingTable(prev => ({ ...prev!, status: e.target.value as any }))}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-3 text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                >
                  <option value="available">Available</option>
                  <option value="occupied">Occupied</option>
                  <option value="reserved">Reserved</option>
                </select>
              </div>
              <button
                type="submit"
                className="w-full bg-emerald-500 hover:bg-emerald-600 text-black font-bold py-4 rounded-xl transition-all active:scale-95 mt-4"
              >
                {editingTable ? 'Update Table' : 'Add Table'}
              </button>
            </form>
          </motion.div>
        </div>
      )}

      {/* Settle Order Payment Modal */}
      {settleOrderModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-[70] flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden my-auto shadow-2xl"
          >
            <div className="p-6 border-b border-zinc-800 flex items-center justify-between shrink-0">
              <div>
                <h2 className="text-xl font-bold text-zinc-50 flex items-center gap-2">
                  <DollarSign size={20} className="text-emerald-400" />
                  Settle Order Payment
                </h2>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Order #{settleOrderModal.id.slice(-6)} • Room {settleOrderModal.roomNumber || 'Walk-in'} ({settleOrderModal.guestName || 'Guest'})
                </p>
              </div>
              <button 
                onClick={() => setSettleOrderModal(null)} 
                className="p-1.5 hover:bg-zinc-800 rounded-full text-zinc-400 hover:text-zinc-200 transition-colors"
              >
                <XCircle size={22} />
              </button>
            </div>

            {(() => {
              const orderTotal = settleOrderModal.totalAmount || settleOrderModal.price || 0;
              const settleTransferInfo = resolveTransferInfo({
                reservationId: settleOrderModal.reservationId,
                orderRoomNumber: settleOrderModal.roomNumber,
                orderTimestamp: settleOrderModal.timestamp,
              });
              let paymentsList: { amount: number; method: string }[] = [];
              if (Array.isArray(settleOrderModal.payments) && settleOrderModal.payments.length > 0) {
                paymentsList = settleOrderModal.payments.filter(p => (p.amount || 0) > 0 && p.method !== 'room');
              } else if (settleOrderModal.paidAmount !== undefined && settleOrderModal.paidAmount > 0 && settleOrderModal.paymentMethod !== 'room') {
                paymentsList = [{ amount: settleOrderModal.paidAmount, method: settleOrderModal.paymentMethod || 'cash' }];
              }
              const currentDirectPaid = paymentsList.reduce((sum, p) => sum + p.amount, 0);
              const remainingDue = Math.max(0, orderTotal - currentDirectPaid);

              return (
                <form onSubmit={handleSettleOrderPayment} className="flex flex-col flex-1 min-h-0 overflow-hidden">
                  <div className="p-6 space-y-5 overflow-y-auto custom-scrollbar flex-1 min-h-0">
                  {settleTransferInfo && (
                    <div className="p-3 bg-amber-500/10 border border-amber-500/25 rounded-2xl text-xs text-amber-200 space-y-0.5">
                      <div className="font-bold flex items-center gap-1.5">
                        <ArrowLeftRight size={13} className="text-amber-400 shrink-0" />
                        <span>{settleTransferInfo.badgeText}</span>
                      </div>
                      <p className="text-[11px] text-amber-300/90">{settleTransferInfo.detailText}</p>
                    </div>
                  )}
                  {/* Order Financial Summary */}
                  <div className="bg-zinc-950 border border-zinc-800/80 rounded-2xl p-4 space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-zinc-400">Order Grand Total</span>
                      <span className="font-bold text-zinc-200">{formatCurrency(orderTotal, currency, exchangeRate)}</span>
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-zinc-400">Directly Paid to F&B</span>
                      <span className="font-bold text-emerald-400">{formatCurrency(currentDirectPaid, currency, exchangeRate)}</span>
                    </div>
                    <div className="flex items-center justify-between text-xs pt-2 border-t border-zinc-800 font-bold">
                      <span className="text-red-400">Outstanding Balance Due</span>
                      <span className="text-sm font-black text-red-400">{formatCurrency(remainingDue, currency, exchangeRate)}</span>
                    </div>
                  </div>

                  {/* Payment Amount Input */}
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <label className="text-[11px] font-bold text-zinc-400 uppercase tracking-wider">
                        Payment Amount ({currency})
                      </label>
                      <button
                        type="button"
                        onClick={() => setSettleAmount(remainingDue)}
                        className="text-[11px] font-bold text-emerald-400 hover:text-emerald-300 transition-colors"
                      >
                        Pay Full Balance
                      </button>
                    </div>
                    <div className="relative">
                      <input
                        type="number"
                        step="0.01"
                        min="0.01"
                        max={remainingDue > 0 ? remainingDue : orderTotal}
                        required
                        value={settleAmount || ''}
                        onChange={(e) => setSettleAmount(Math.max(0, parseFloat(e.target.value) || 0))}
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-3 text-lg font-black text-emerald-400 focus:outline-none focus:border-emerald-500/50"
                        placeholder="0.00"
                      />
                    </div>
                    <div className="flex items-center gap-2 mt-2">
                      <button
                        type="button"
                        onClick={() => setSettleAmount(round2(remainingDue))}
                        className="px-3 py-1 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-lg text-xs font-semibold transition-colors"
                      >
                        Full ({formatCurrency(remainingDue, currency, exchangeRate)})
                      </button>
                      {remainingDue > 0.01 && (
                        <button
                          type="button"
                          onClick={() => setSettleAmount(round2(remainingDue / 2))}
                          className="px-3 py-1 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-lg text-xs font-semibold transition-colors"
                        >
                          Half ({formatCurrency(round2(remainingDue / 2), currency, exchangeRate)})
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Payment Method Selector */}
                  <div>
                    <label className="block text-[11px] font-bold text-zinc-400 uppercase tracking-wider mb-2">
                      Payment Method
                    </label>
                    {(() => {
                      const settleTargetRoom = settleOrderModal.roomNumber && settleOrderModal.roomNumber !== 'Walk-in'
                        ? findTargetRoomForOrder(rooms, { roomNumber: settleOrderModal.roomNumber })
                        : undefined;
                      const isSettleRoomBlocked = isRoomRestaurantPostingBlocked(settleTargetRoom);
                      const settleRes = settleOrderModal.roomNumber && settleOrderModal.roomNumber !== 'Walk-in'
                        ? (reservations.find(r => String(r.roomNumber).trim().toLowerCase() === String(settleOrderModal.roomNumber).trim().toLowerCase() && r.status === 'checked_in') ||
                           (settleOrderModal.reservationId ? reservations.find(r => r.id === settleOrderModal.reservationId) : undefined))
                        : undefined;
                      const settleGuest = guests.find(g => g.id === (settleRes?.guestId || settleOrderModal.guestId));
                      const settleAvailDeposit = getAvailableGuestDeposit(settleGuest);
                      const settleMethodOptions: Array<'room' | 'cash' | 'card' | 'transfer' | 'deposit'> =
                        settleOrderModal.roomNumber && settleOrderModal.roomNumber !== 'Walk-in'
                          ? ['room', 'cash', 'card', 'transfer', ...(settleAvailDeposit > 0.01 ? (['deposit'] as const) : [])]
                          : ['cash', 'card', 'transfer', ...(settleAvailDeposit > 0.01 ? (['deposit'] as const) : [])];
                      return (
                        <>
                          {settleAvailDeposit > 0.01 && (
                            <div className="mb-2.5 p-2.5 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-xs text-emerald-300 font-semibold flex items-center justify-between gap-2">
                              <span className="flex items-center gap-1.5">
                                <Wallet size={14} className="text-emerald-400 shrink-0" />
                                <span>Guest Deposit Wallet Available</span>
                              </span>
                              <span className="font-mono font-bold text-emerald-200">
                                {formatCurrency(settleAvailDeposit, currency, exchangeRate)}
                              </span>
                            </div>
                          )}
                          {isSettleRoomBlocked && (
                            <div className="mb-2.5 p-2.5 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-300 font-semibold flex items-center gap-2">
                              <Lock size={14} className="text-red-400 shrink-0" />
                              <span>{RESTAURANT_POSTING_BLOCKED_MESSAGE}</span>
                            </div>
                          )}
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                            {settleMethodOptions.map((method) => (
                              <button
                                key={method}
                                type="button"
                                onClick={() => {
                                  if (method === 'room' && isSettleRoomBlocked) {
                                    toast.error(RESTAURANT_POSTING_BLOCKED_MESSAGE);
                                    return;
                                  }
                                  setSettleMethod(method);
                                }}
                                className={cn(
                                  "py-2.5 px-3 rounded-xl border text-xs font-bold uppercase tracking-wider transition-all flex items-center justify-center gap-1.5",
                                  method === 'room' && isSettleRoomBlocked
                                    ? "bg-red-500/10 border-red-500/30 text-red-400/70 cursor-not-allowed"
                                    : settleMethod === method
                                      ? "bg-emerald-500/10 border-emerald-500 text-emerald-400 ring-1 ring-emerald-500/30"
                                      : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                                )}
                              >
                                {method === 'room' && (isSettleRoomBlocked ? <Lock size={14} /> : <BedDouble size={14} />)}
                                {method === 'cash' && <DollarSign size={14} />}
                                {method === 'card' && <CreditCard size={14} />}
                                {method === 'transfer' && <RefreshCw size={14} />}
                                {method === 'deposit' && <Wallet size={14} />}
                                {method === 'room' ? 'Charge Room' : method === 'deposit' ? 'Guest Deposit' : method}
                              </button>
                            ))}
                          </div>
                        </>
                      );
                    })()}
                  </div>

                  {/* Settlement Source Selector */}
                  <div>
                    <label className="block text-[11px] font-bold text-zinc-400 uppercase tracking-wider mb-2">
                      Settlement Source
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      {(['F&B Outlet', 'Front Desk'] as const).map((source) => (
                        <button
                          key={source}
                          type="button"
                          onClick={() => setSettleSource(source)}
                          className={cn(
                            "py-2.5 px-3 rounded-xl border text-xs font-bold tracking-wider transition-all flex items-center justify-center gap-2",
                            settleSource === source
                              ? "bg-emerald-500/10 border-emerald-500 text-emerald-400 ring-1 ring-emerald-500/30"
                              : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                          )}
                        >
                          {source === 'F&B Outlet' ? <Utensils size={14} /> : <Building2 size={14} />}
                          <span>{source}</span>
                        </button>
                      ))}
                    </div>
                    <p className="text-[10px] text-zinc-500 mt-1">
                      Explicitly tags whether revenue is received at the F&B Outlet POS or Front Desk counter for staff earnings attribution.
                    </p>
                  </div>

                  {/* Notes / Reference */}
                  <div>
                    <label className="block text-[11px] font-bold text-zinc-400 uppercase tracking-wider mb-2">
                      Notes / Reference (Optional)
                    </label>
                    <input
                      type="text"
                      value={settleNotes}
                      onChange={(e) => setSettleNotes(e.target.value)}
                      placeholder="e.g. Paid at restaurant counter, POS slip #9872"
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2.5 text-xs text-zinc-200 focus:outline-none focus:border-emerald-500/50"
                    />
                  </div>

                  </div>

                  {/* Action Buttons */}
                  <div className="px-6 py-4 border-t border-zinc-800 bg-zinc-900 shrink-0 flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setSettleOrderModal(null)}
                      className="flex-1 py-3 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-xl text-xs font-bold transition-all"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={isSettling || settleAmount <= 0}
                      className="flex-1 py-3 bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-black rounded-xl text-xs font-black transition-all shadow-lg active:scale-95 flex items-center justify-center gap-1.5"
                    >
                      {isSettling ? (
                        <>
                          <RefreshCw size={14} className="animate-spin" />
                          Processing...
                        </>
                      ) : (
                        <>
                          <CheckCircle2 size={15} />
                          Confirm Payment ({formatCurrency(settleAmount, currency, exchangeRate)})
                        </>
                      )}
                    </button>
                  </div>
                </form>
              );
            })()}
          </motion.div>
        </div>
      )}

      {/* Add Items to Order Modal (Available Before Delivery Only) */}
      {addItemsOrderModal && addItemsOrderModal.status !== 'delivered' && (
        <div className="fixed inset-0 bg-black/85 backdrop-blur-sm z-[70] flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-5xl max-h-[90vh] h-[85vh] flex flex-col overflow-hidden my-auto shadow-2xl"
          >
            {/* Modal Header */}
            <div className="p-5 border-b border-zinc-800 flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold text-zinc-50 flex items-center gap-2">
                  <PlusCircle size={20} className="text-blue-400" />
                  Add Items to Order #{addItemsOrderModal.id.slice(-6)}
                </h2>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Room {addItemsOrderModal.roomNumber || 'Walk-in'} • Status:{' '}
                  <span className="font-bold uppercase text-amber-400">{addItemsOrderModal.status}</span> • Current Total:{' '}
                  <span className="font-bold text-zinc-200">
                    {formatCurrency(addItemsOrderModal.totalAmount || addItemsOrderModal.price || 0, currency, exchangeRate)}
                  </span>
                </p>
                {(() => {
                  const addItemsTransferInfo = resolveTransferInfo({
                    reservationId: addItemsOrderModal.reservationId,
                    orderRoomNumber: addItemsOrderModal.roomNumber,
                    orderTimestamp: addItemsOrderModal.timestamp,
                  });
                  if (!addItemsTransferInfo) return null;
                  return (
                    <div className="mt-1.5 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-500/10 border border-amber-500/25 text-amber-300 text-[11px] font-semibold">
                      <ArrowLeftRight size={12} className="shrink-0" />
                      <span>{addItemsTransferInfo.badgeText}</span>
                      {addItemsTransferInfo.isOrderOnFormerRoom && (
                        <span className="text-amber-200 font-bold">• Guest now in Room {addItemsTransferInfo.currentRoomNumber}</span>
                      )}
                    </div>
                  );
                })()}
              </div>
              <button 
                onClick={() => setAddItemsOrderModal(null)} 
                className="p-1.5 hover:bg-zinc-800 rounded-full text-zinc-400 hover:text-zinc-200 transition-colors"
              >
                <XCircle size={22} />
              </button>
            </div>

            {/* Modal Body */}
            <div className="flex-1 flex overflow-hidden">
              {/* Left Column: Menu Items Selection */}
              <div className="flex-1 border-r border-zinc-800 flex flex-col overflow-hidden">
                {/* Search & Category Filter */}
                <div className="p-4 border-b border-zinc-800 space-y-3">
                  <div className="relative">
                    <Search size={14} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-zinc-500" />
                    <input
                      type="text"
                      placeholder="Search F&B items..."
                      value={addSearchQuery}
                      onChange={(e) => setAddSearchQuery(e.target.value)}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl pl-9 pr-4 py-2 text-xs text-zinc-200 focus:outline-none focus:border-blue-500/50"
                    />
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => setAddCategoryFilter('all')}
                      className={cn(
                        "px-3 py-1.5 rounded-lg text-xs font-bold uppercase tracking-wider transition-all",
                        addCategoryFilter === 'all'
                          ? "bg-blue-500 text-white"
                          : "bg-zinc-800 text-zinc-400 hover:bg-zinc-700"
                      )}
                    >
                      All
                    </button>
                    {fbCategories.map(cat => (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => setAddCategoryFilter(cat.name)}
                        className={cn(
                          "px-3 py-1.5 rounded-lg text-xs font-bold uppercase tracking-wider transition-all",
                          addCategoryFilter === cat.name
                            ? "bg-blue-500 text-white"
                            : "bg-zinc-800 text-zinc-400 hover:bg-zinc-700"
                        )}
                      >
                        {cat.name}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Items Grid & Custom Item Form */}
                <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-5">
                  {(() => {
                    const filteredAddInventory = inventory.filter(item => {
                      const isFBItem = fbCategoryNames.includes(item.category);
                      const matchesCategory = addCategoryFilter === 'all' ? true : item.category === addCategoryFilter;
                      const matchesSearch = !addSearchQuery.trim() || item.name.toLowerCase().includes(addSearchQuery.toLowerCase());
                      return isFBItem && matchesCategory && matchesSearch;
                    });

                    if (filteredAddInventory.length === 0) {
                      return (
                        <div className="text-center py-10 text-zinc-600">
                          <Utensils size={32} className="mx-auto mb-2 opacity-30" />
                          <p className="text-xs">No matching menu items found.</p>
                        </div>
                      );
                    }

                    return (
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                        {filteredAddInventory.map(item => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => addToAdditionalCart(item)}
                            className="bg-zinc-950 border border-zinc-800/80 hover:border-blue-500/40 p-3 rounded-xl text-left transition-all hover:scale-[1.02] active:scale-95 group flex flex-col justify-between"
                          >
                            <div className="text-xs font-bold text-zinc-200 group-hover:text-blue-400 line-clamp-1 mb-1">
                              {item.name}
                            </div>
                            <div className="text-[11px] font-black text-emerald-400">
                              {formatCurrency(item.price, currency, exchangeRate)}
                            </div>
                          </button>
                        ))}
                      </div>
                    );
                  })()}

                  {/* Add Custom Item */}
                  <div className="bg-zinc-950 border border-zinc-800/80 p-4 rounded-xl mt-auto">
                    <h3 className="text-xs font-bold text-zinc-300 mb-2.5 flex items-center gap-1.5">
                      <Plus size={14} className="text-blue-400" />
                      Add Custom Item
                    </h3>
                    <form onSubmit={addCustomToAdditionalCart} className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <input
                        type="text"
                        placeholder="Item Name"
                        value={customAddItem.name}
                        onChange={(e) => setCustomAddItem({ ...customAddItem, name: e.target.value })}
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-blue-500/50"
                      />
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        placeholder="Price"
                        value={customAddItem.price || ''}
                        onChange={(e) => setCustomAddItem({ ...customAddItem, price: Number(e.target.value) })}
                        className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-blue-500/50"
                      />
                      <button
                        type="submit"
                        disabled={!customAddItem.name.trim() || customAddItem.price <= 0}
                        className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg text-xs font-bold transition-all py-1.5"
                      >
                        Add to Cart
                      </button>
                    </form>
                  </div>
                </div>
              </div>

              {/* Right Column: Existing Order Summary + Additional Items to Add */}
              <div className="w-84 bg-zinc-950 flex flex-col overflow-hidden">
                <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
                  <span className="text-xs font-bold text-zinc-400 uppercase tracking-wider flex items-center gap-1.5">
                    <ShoppingCart size={15} className="text-blue-400" />
                    Additional Items Cart
                  </span>
                  <span className="text-xs font-bold text-blue-400">
                    {additionalCart.reduce((sum, i) => sum + i.quantity, 0)} items
                  </span>
                </div>

                <div className="flex-1 overflow-y-auto p-4 space-y-4">
                  {/* Existing Items in Order */}
                  <div className="bg-zinc-900/60 border border-zinc-800/60 rounded-xl p-3">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1.5">
                      Already in Order #{addItemsOrderModal.id.slice(-6)}
                    </div>
                    <p className="text-xs text-zinc-300 font-medium leading-relaxed">
                      {addItemsOrderModal.items}
                    </p>
                  </div>

                  {/* Additional Items List */}
                  <div>
                    <div className="text-[10px] font-bold uppercase tracking-wider text-blue-400 mb-2">
                      New Items to Append
                    </div>
                    {additionalCart.length === 0 ? (
                      <div className="text-center py-8 text-zinc-600 border border-dashed border-zinc-800 rounded-xl">
                        <PlusCircle size={24} className="mx-auto mb-1.5 opacity-30 text-blue-400" />
                        <p className="text-xs">Click items on the left to add them to this receipt</p>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {additionalCart.map(item => (
                          <div 
                            key={item.id} 
                            className="flex items-center justify-between gap-2 bg-zinc-900 p-2.5 rounded-xl border border-zinc-800"
                          >
                            <div className="flex-1 min-w-0">
                              <div className="text-xs font-bold text-zinc-200 truncate">{item.name}</div>
                              <div className="text-[10px] text-emerald-400 font-bold">
                                {formatCurrency(item.price * item.quantity, currency, exchangeRate)}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => updateAdditionalCartQuantity(item.id, -1)}
                                className="w-6 h-6 bg-zinc-800 hover:bg-zinc-700 rounded-lg flex items-center justify-center text-zinc-300"
                              >
                                <Minus size={12} />
                              </button>
                              <span className="text-xs font-bold text-zinc-100 w-5 text-center">{item.quantity}</span>
                              <button
                                type="button"
                                onClick={() => updateAdditionalCartQuantity(item.id, 1)}
                                className="w-6 h-6 bg-zinc-800 hover:bg-zinc-700 rounded-lg flex items-center justify-center text-zinc-300"
                              >
                                <Plus size={12} />
                              </button>
                              <button
                                type="button"
                                onClick={() => removeAdditionalCartItem(item.id)}
                                className="w-6 h-6 bg-red-500/10 hover:bg-red-500/20 text-red-400 rounded-lg flex items-center justify-center ml-1"
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {/* Totals & Submit */}
                <div className="p-4 border-t border-zinc-800 bg-zinc-900/90 space-y-3">
                  {(() => {
                    const additionalSubtotal = additionalCart.reduce((sum, item) => sum + (item.price * item.quantity), 0);
                    const currentTotal = addItemsOrderModal.totalAmount || addItemsOrderModal.price || 0;
                    
                    // Taxes for added items
                    const activeTaxes = (hotel?.taxes || []).filter(t => {
                      const status = (t.status || '').toLowerCase().trim();
                      const category = (t.category || '').toLowerCase().trim();
                      return status === 'active' && (category === 'restaurant' || category === 'f & b' || category === 'all');
                    });
                    const exclusiveTaxes = activeTaxes.filter(t => !t.isInclusive);
                    const additionalTax = exclusiveTaxes.reduce((acc, t) => acc + (additionalSubtotal * (t.percentage / 100)), 0);
                    const additionalGrandTotal = additionalSubtotal + additionalTax;
                    const revisedGrandTotal = currentTotal + additionalGrandTotal;

                    return (
                      <>
                        <div className="space-y-1 text-xs">
                          <div className="flex items-center justify-between text-zinc-400">
                            <span>Added Items Subtotal</span>
                            <span className="font-bold text-zinc-200">{formatCurrency(additionalSubtotal, currency, exchangeRate)}</span>
                          </div>
                          {additionalTax > 0 && (
                            <div className="flex items-center justify-between text-zinc-400">
                              <span>Estimated Taxes</span>
                              <span className="font-bold text-zinc-200">+{formatCurrency(additionalTax, currency, exchangeRate)}</span>
                            </div>
                          )}
                          <div className="flex items-center justify-between text-zinc-400 pt-1 border-t border-zinc-800">
                            <span>Additional Charge</span>
                            <span className="font-bold text-blue-400">+{formatCurrency(additionalGrandTotal, currency, exchangeRate)}</span>
                          </div>
                          <div className="flex items-center justify-between text-sm font-black pt-1 border-t border-zinc-800 text-emerald-400">
                            <span>New Total Receipt</span>
                            <span>{formatCurrency(revisedGrandTotal, currency, exchangeRate)}</span>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => setAddItemsOrderModal(null)}
                            className="flex-1 py-2.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-xl text-xs font-bold transition-all"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={isAddingItems || additionalCart.length === 0}
                            onClick={handleAddItemsToExistingOrder}
                            className="flex-2 py-2.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-xl text-xs font-bold transition-all shadow-md active:scale-95 flex items-center justify-center gap-1.5"
                          >
                            {isAddingItems ? (
                              <>
                                <RefreshCw size={14} className="animate-spin" />
                                Updating...
                              </>
                            ) : (
                              <>
                                <CheckCircle2 size={15} />
                                Update Receipt (+{formatCurrency(additionalGrandTotal, currency, exchangeRate)})
                              </>
                            )}
                          </button>
                        </div>
                      </>
                    );
                  })()}
                </div>
              </div>
            </div>
          </motion.div>
        </div>
      )}

      {/* Void Order Modal */}
      {voidOrderModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-[75] flex items-center justify-center p-4 overflow-y-auto">
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-md overflow-hidden shadow-2xl"
          >
            <div className="p-6 border-b border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-xl bg-red-500/10 border border-red-500/20 flex items-center justify-center text-red-400">
                  <AlertTriangle size={20} />
                </div>
                <div>
                  <h3 className="text-base font-bold text-zinc-100">Void Order</h3>
                  <p className="text-xs text-zinc-400 font-mono">
                    {voidOrderModal.billNumber || '#' + voidOrderModal.id.slice(-6)}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setVoidOrderModal(null)}
                className="p-1.5 hover:bg-zinc-800 rounded-lg text-zinc-400 hover:text-zinc-200"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleVoidOrder} className="p-6 space-y-4">
              <div className="bg-zinc-950 border border-zinc-800/80 rounded-xl p-3.5 space-y-2 text-xs">
                <div className="flex justify-between text-zinc-400">
                  <span>Guest / Room:</span>
                  <span className="font-bold text-zinc-200">
                    {voidOrderModal.guestName} ({voidOrderModal.roomNumber === 'Walk-in' ? 'Walk-in' : `Room ${voidOrderModal.roomNumber}`})
                  </span>
                </div>
                {(() => {
                  const voidTransferInfo = resolveTransferInfo({
                    reservationId: voidOrderModal.reservationId,
                    orderRoomNumber: voidOrderModal.roomNumber,
                    orderTimestamp: voidOrderModal.timestamp,
                  });
                  if (!voidTransferInfo) return null;
                  return (
                    <div className="p-2 rounded-lg bg-amber-500/10 border border-amber-500/25 text-amber-300 text-[11px] flex items-center gap-1.5 font-semibold">
                      <ArrowLeftRight size={12} className="shrink-0" />
                      <span>{voidTransferInfo.badgeText}</span>
                    </div>
                  );
                })()}
                <div className="flex justify-between text-zinc-400">
                  <span>Order Total:</span>
                  <span className="font-bold text-zinc-200">
                    {formatCurrency(voidOrderModal.totalAmount || voidOrderModal.price, currency, exchangeRate)}
                  </span>
                </div>
                {voidOrderModal.roomChargedAmount && voidOrderModal.roomChargedAmount > 0 ? (
                  <div className="flex justify-between text-amber-400 font-semibold pt-1 border-t border-zinc-800">
                    <span>Charged to Room:</span>
                    <span>{formatCurrency(voidOrderModal.roomChargedAmount, currency, exchangeRate)}</span>
                  </div>
                ) : null}
                {voidOrderModal.directPaidAmount && voidOrderModal.directPaidAmount > 0 ? (
                  <div className="flex justify-between text-emerald-400 font-semibold pt-1 border-t border-zinc-800">
                    <span>Paid at Outlet:</span>
                    <span>{formatCurrency(voidOrderModal.directPaidAmount, currency, exchangeRate)}</span>
                  </div>
                ) : null}
              </div>

              <div className="p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-red-300 text-xs space-y-1">
                <p className="font-bold flex items-center gap-1.5">
                  <AlertCircle size={14} /> Financial Audit Reversal
                </p>
                <p className="text-[11px] leading-relaxed text-red-400/90">
                  Voiding this order will reverse room ledger debits, cancel associated taxes, and move any paid outlet collections into the guest account wallet (or record a walk-in refund if unlinked). This action cannot be undone.
                </p>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-zinc-300 uppercase tracking-wider">
                  Reason for Void <span className="text-red-400">*</span>
                </label>
                <textarea
                  required
                  rows={2}
                  value={voidReason}
                  onChange={(e) => setVoidReason(e.target.value)}
                  placeholder="e.g. Guest cancelled order, incorrect items prepared, duplicate entry..."
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-xl p-3 text-xs text-zinc-200 focus:outline-none focus:border-red-500/50 resize-none"
                />
              </div>

              <div className="flex items-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setVoidOrderModal(null)}
                  className="flex-1 py-2.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-xl text-xs font-bold transition-colors"
                >
                  Keep Order
                </button>
                <button
                  type="submit"
                  disabled={isVoiding || !voidReason.trim()}
                  className="flex-1 py-2.5 bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 shadow-lg active:scale-95"
                >
                  {isVoiding ? (
                    <>
                      <RefreshCw size={14} className="animate-spin" />
                      Reversing...
                    </>
                  ) : (
                    <>
                      <AlertTriangle size={14} />
                      Confirm Void
                    </>
                  )}
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </div>
  );
}
