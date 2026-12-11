import React, { useEffect, useMemo, useRef, useState } from 'react';
import { collection, query, doc, onSnapshot, writeBatch, increment, getDoc, getDocs, setDoc, arrayUnion, where } from 'firebase/firestore';
import { db, handleFirestoreError } from '../firebase';
import { database } from '../utils/database';
import { ConfirmModal } from './ConfirmModal';
import { GuestFolio } from './GuestFolio';
import { SafeModalBoundary } from './SafeModalBoundary';
import { recordOutstandingDebt, checkReturningGuestDebt, syncOutstandingDebtWithReservation } from '../services/debtService';
import { notifyReservationEmailEvent, notifyPlatformEvent } from '../services/transactionalEmailClient';
import { ReturningGuestDebtModal } from './ReturningGuestDebtModal';
import { useAuth } from '../contexts/AuthContext';
import { Room, OperationType, RoomType, Reservation, UserProfile, RoomBlocking, RateConfiguration, InventoryConsumptionRule, InventoryItem, LedgerEntry } from '../types';
import { 
  Plus, 
  Search, 
  Filter, 
  LayoutGrid, 
  List,
  Bed,
  CheckCircle2,
  AlertCircle,
  Wrench,
  XCircle,
  Settings2,
  Trash2,
  Edit2,
  Download,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Info,
  LogOut,
  LogIn,
  Lock,
  FileText,
  Tag,
  DollarSign,
  X,
  Receipt,
  AlertTriangle,
  MoreVertical,
  TrendingUp,
  Package,
  UtensilsCrossed
} from 'lucide-react';
import { cn, formatCurrency, exportToCSV } from '../utils';
import { canBlockRoom, canUnblockRoom, canCheckout, isCheckoutBlockedOnlyByPendingReconciliation } from '../utils/policyUtils';
import { showPolicyBlockedToast } from '../utils/policyToast';
import { ensureBaseRateSnapshot, getNightlyRateForStayIndex } from '../utils/rateSnapshot';
import { resolveEffectiveReservationTaxes } from '../utils/taxSnapshot';
import { calculateBilling, parseLocalDateTime, getReservationLiveBalance, BillingService } from '../utils/billingEngine';
import { computeReservationTaxAwareDisplay, getUnpostedDueStayCharges } from '../utils/receiptStayReconciliation';
import { calculateStayDuration, safeFormatDate, parseTimestampToDate } from '../utils/dateUtils';
import { postToLedger, transferToCityLedger, processAutomatedBillingForReservation, reconcileAndRepairReservationFinancials, reconcileCorporateAccountBalance, applyPolicyPenaltyForReservation } from '../services/ledgerService';
import { motion, AnimatePresence } from 'motion/react';
import { toast } from 'sonner';
import { addDays, subDays, startOfDay, endOfDay, isWithinInterval, parseISO, eachDayOfInterval, isSameDay, format, isAfter, isBefore, differenceInDays } from 'date-fns';
import { roomService } from '../services/roomService';
import { getRoomDisplayStatus, getRoomDetailedReservationInfo, RoomReservationInfo } from '../utils/roomUtils';
import { hasPermission } from '../utils/permissions';
import { canManageRoomRestaurantPosting, isRoomRestaurantPostingBlocked } from '../utils/restaurantPostingGuard';
import { RestaurantPostingControlModal } from './RestaurantPostingControlModal';
import { useNavigate } from 'react-router-dom';
import { AvailableRoomsModal } from './AvailableRoomsModal';
import { Pagination } from './Pagination';
import { tryAutoAwardLoyaltyOnStayCompletion } from '../services/loyaltyService';
import { useSettings } from '../hooks/useSettings';

export function Rooms() {
  const navigate = useNavigate();
  const { hotel, profile, currency, exchangeRate, customRoles } = useAuth();
  const { settings: liveSettings } = useSettings();

  // Granular Access Control: Hotel Admin can assign 'change_room_status' permission to staff
  const canChangeRoomStatus = Boolean(
    profile && (
      profile.role === 'hotelAdmin' || 
      profile.role === 'superAdmin' || 
      profile.staffRole === 'admin' ||
      hasPermission(profile, 'change_room_status', customRoles)
    )
  );

  const [showAvailableRooms, setShowAvailableRooms] = useState(false);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [staff, setStaff] = useState<UserProfile[]>([]);

  const isRoomBlocked = (roomId: string, date?: Date) => {
    const targetDate = startOfDay(date || new Date());
    const targetDay = targetDate.getDay();
    const autoExpire = (liveSettings || hotel?.settings)?.roomBlocking?.autoExpireTempBlocks ?? true;
    const now = new Date();

    return blockings.some(b => {
      if (b.roomId !== roomId) return false;

      const start = startOfDay(parseISO(b.startDate));
      const end = endOfDay(parseISO(b.endDate));

      if (autoExpire) {
        if (b.endTime && /^\d{2}:\d{2}$/.test(b.endTime)) {
          const exactExpiry = new Date(`${b.endDate}T${b.endTime}:00`);
          if (!isNaN(exactExpiry.getTime()) && now > exactExpiry) {
            return false;
          }
        } else if (now > end) {
          return false;
        }
        const isInDateRange = targetDate >= start && targetDate <= end;
        if (!isInDateRange) return false;
      } else {
        const isInDateRange = targetDate >= start && (targetDate <= end || now > end);
        if (!isInDateRange) return false;
      }

      // 2. Check frequency/recurring
      if (b.frequency === 'weekly' && b.daysOfWeek && b.daysOfWeek.length > 0) {
        if (!b.daysOfWeek.includes(targetDay)) return false;
      }

      if (b.frequency === 'monthly') {
        const startDayOfMonth = start.getDate();
        if (targetDate.getDate() !== startDayOfMonth) return false;
      }

      return true;
    });
  };
  const [roomTypes, setRoomTypes] = useState<RoomType[]>([]);
  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([]);
  const hotelWithCatalog = useMemo(
    () => (hotel ? ({ ...hotel, settings: liveSettings || hotel.settings, rooms, roomTypes } as any) : null),
    [hotel, liveSettings, rooms, roomTypes]
  );
  const [returningGuestDebtModalData, setReturningGuestDebtModalData] = useState<{
    debts: any[];
    totalDebt: number;
    reservation: Reservation;
  } | null>(null);
  const [isManagingTypes, setIsManagingTypes] = useState(false);
  const [editingRoomType, setEditingRoomType] = useState<RoomType | null>(null);
  const [newRoomType, setNewRoomType] = useState({
    name: '',
    description: '',
    basePrice: 0,
    capacity: 2,
    capacityAdults: 2,
    capacityChildren: 0,
    amenities: [] as string[],
  });
  const [isManagingBlockings, setIsManagingBlockings] = useState(false);
  const [isManagingRates, setIsManagingRates] = useState(false);
  const [editingRateConfig, setEditingRateConfig] = useState<any>(null);
  const [isManagingConsumptionRules, setIsManagingConsumptionRules] = useState(false);
  const [isBlockingRoom, setIsBlockingRoom] = useState(false);
  const [blockings, setBlockings] = useState<RoomBlocking[]>([]);
  const [rateConfigs, setRateConfigs] = useState<any[]>([]);
  const [consumptionRules, setConsumptionRules] = useState<InventoryConsumptionRule[]>([]);
  const [inventoryItems, setInventoryItems] = useState<InventoryItem[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [capacityFilter, setCapacityFilter] = useState<string>('all');
  const [view, setView] = useState<'grid' | 'list' | 'calendar'>('grid');
  const [sortBy, setSortBy] = useState<'roomNumber' | 'type' | 'status' | 'price' | 'floor'>('roomNumber');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');
  const [calendarStartDate, setCalendarStartDate] = useState(startOfDay(new Date()));
  const [selectedRooms, setSelectedRooms] = useState<string[]>([]);
  const [roomPage, setRoomPage] = useState<number>(1);
  const [roomPageSize, setRoomPageSize] = useState<number>(24);
  const [blockPage, setBlockPage] = useState<number>(1);
  const [blockPageSize, setBlockPageSize] = useState<number>(6);
  const [ratePage, setRatePage] = useState<number>(1);
  const [ratePageSize, setRatePageSize] = useState<number>(6);
  const [rulePage, setRulePage] = useState<number>(1);
  const [rulePageSize, setRulePageSize] = useState<number>(6);
  const [typePage, setTypePage] = useState<number>(1);
  const [typePageSize, setTypePageSize] = useState<number>(6);

  useEffect(() => {
    setRoomPage(1);
  }, [searchQuery, statusFilter, typeFilter, capacityFilter, view]);
  const [editingRoom, setEditingRoom] = useState<Room | null>(null);
  const [selectedRoomForBlocking, setSelectedRoomForBlocking] = useState<string | null>(null);
  const [restaurantPostingRoomModal, setRestaurantPostingRoomModal] = useState<Room | null>(null);
  const [isAddingRoom, setIsAddingRoom] = useState(false);
  const [newRoom, setNewRoom] = useState({
    roomNumber: '',
    name: '',
    type: '',
    price: 0,
    floor: '1',
    building: '',
    wing: '',
    capacity: 0,
    amenities: [] as string[],
    description: '',
    notes: '',
  });
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (roomTypes.length > 0 && !newRoom.type) {
      const firstType = roomTypes[0];
      setNewRoom(prev => ({
        ...prev,
        type: firstType.name,
        price: firstType.basePrice,
        capacity: firstType.capacity,
        amenities: firstType.amenities || []
      }));
    }
  }, [roomTypes, newRoom.type]);

  const amenitiesOptions = [
    'WiFi', 'AC', 'TV', 'Mini Bar', 'Safe', 'Balcony', 'Sea View', 'Bathtub'
  ];

  const toggleAmenity = (amenity: string) => {
    setNewRoom(prev => ({
      ...prev,
      amenities: prev.amenities.includes(amenity)
        ? prev.amenities.filter(a => a !== amenity)
        : [...prev.amenities, amenity]
    }));
  };

  const [selectedReservation, setSelectedReservation] = useState<Reservation | null>(null);
  const [checkoutPreviewRes, setCheckoutPreviewRes] = useState<Reservation | null>(null);
  const [showQuickActionMenu, setShowQuickActionMenu] = useState(false);
  const [showFolio, setShowFolio] = useState(false);

  const [hasPermissionError, setHasPermissionError] = useState(false);

  useEffect(() => {
    setHasPermissionError(false);
  }, [profile?.uid, hotel?.id]);

  useEffect(() => {
    if (!hotel?.id || !profile || hasPermissionError) return;
    const roomsRef = collection(db, 'hotels', hotel.id, 'rooms');
    
    const unsub = onSnapshot(roomsRef, (snap) => {
      setRooms(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Room)));
    }, (err: any) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/rooms`);
      if (err.code === 'permission-denied') {
        setHasPermissionError(true);
      }
    });

    return () => unsub();
  }, [hotel?.id, profile?.uid, hasPermissionError]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    const typesRef = collection(db, 'hotels', hotel.id, 'room_types');
    
    const unsub = onSnapshot(typesRef, (snap) => {
      setRoomTypes(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as RoomType)));
    }, (err: any) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/room_types`);
    });

    return () => unsub();
  }, [hotel?.id, profile?.uid]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    const reservationsRef = collection(db, 'hotels', hotel.id, 'reservations');
    
    const unsub = onSnapshot(reservationsRef, (snap) => {
      setReservations(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation)));
    }, (err: any) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/reservations`);
    });

    return () => unsub();
  }, [hotel?.id, profile?.uid]);

  const autoNoShowProcessedRef = useRef<Set<string>>(new Set());

  // Move missed arrivals directly to 'no_show' so they never occupy calendar space
  useEffect(() => {
    if (!hotel?.id || reservations.length === 0) return;
    const autoReleaseNoShowEnabled = (hotelWithCatalog?.settings || hotel.settings)?.reservations?.autoReleaseNoShow !== false;
    if (!autoReleaseNoShowEnabled) return;

    const now = new Date();
    const todayStr = format(now, 'yyyy-MM-dd');
    const updates: Promise<any>[] = [];

    reservations.forEach((res) => {
      if (autoNoShowProcessedRef.current.has(res.id)) return;
      if (res.status !== 'pending' && res.status !== 'confirmed') return;
      const resCheckInStr = (res.checkIn || '').split('T')[0];
      if (!resCheckInStr || resCheckInStr >= todayStr) return;

      autoNoShowProcessedRef.current.add(res.id);
      const p = database.safeUpdate(doc(db, 'hotels', hotel.id, 'reservations', res.id), {
        status: 'no_show',
        notes: (res.notes || '') + '\n[System Policy] Automatically marked as No-Show due to failure to check-in on scheduled arrival date.',
        updatedAt: now.toISOString(),
      }, {
        hotelId: hotel.id,
        module: 'Reservation Automation',
        action: 'AUTO_NO_SHOW',
        details: `Auto-marked reservation ${res.id} as No-Show from Rooms Calendar`,
      }).then(async () => {
        if (res.roomId) {
          const targetRoom = rooms.find(r => r.id === res.roomId);
          const hasActiveCheckIn = reservations.some(
            other => other.id !== res.id && other.roomId === res.roomId && other.status === 'checked_in'
          );
          if (targetRoom && !hasActiveCheckIn && (targetRoom.status === 'occupied' || targetRoom.status === 'reserved')) {
            await database.safeUpdate(doc(db, 'hotels', hotel.id, 'rooms', res.roomId), {
              status: 'clean',
              updatedAt: now.toISOString(),
            }, {
              hotelId: hotel.id,
              module: 'Reservation Automation',
              action: 'RELEASE_NO_SHOW_ROOM',
              details: `Released Room ${targetRoom.roomNumber} after No-Show for ${res.guestName}`,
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
      updates.push(p);
    });

    if (updates.length > 0) {
      Promise.all(updates).catch((err) => {
        console.error('Failed Rooms Calendar auto no-show release:', err);
      });
    }
  }, [hotel?.id, reservations, rooms, liveSettings?.reservations?.autoReleaseNoShow, hotel?.settings?.reservations?.autoReleaseNoShow]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    const ledgerRef = collection(db, 'hotels', hotel.id, 'ledger');
    const unsub = onSnapshot(ledgerRef, (snap) => {
      setLedgerEntries(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as LedgerEntry)));
    }, (err: any) => {
      console.warn("Rooms ledger listener notice:", err);
    });
    return () => unsub();
  }, [hotel?.id, profile?.uid]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    const blockingsRef = collection(db, 'hotels', hotel.id, 'room_blockings');
    const unsub = onSnapshot(blockingsRef, (snap) => {
      setBlockings(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as RoomBlocking)));
    });
    return () => unsub();
  }, [hotel?.id, profile?.uid]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    const ratesRef = collection(db, 'hotels', hotel.id, 'rate_configurations');
    const unsub = onSnapshot(ratesRef, (snap) => {
      setRateConfigs(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as RateConfiguration)));
    });
    return () => unsub();
  }, [hotel?.id, profile?.uid]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    const rulesRef = collection(db, 'hotels', hotel.id, 'inventory_consumption_rules');
    const unsub = onSnapshot(rulesRef, (snap) => {
      setConsumptionRules(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as InventoryConsumptionRule)));
    });
    return () => unsub();
  }, [hotel?.id, profile?.uid]);

  useEffect(() => {
    if (!hotel?.id || !profile) return;
    const invRef = collection(db, 'hotels', hotel.id, 'inventory');
    const unsub = onSnapshot(invRef, (snap) => {
      setInventoryItems(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as InventoryItem)));
    });
    return () => unsub();
  }, [hotel?.id, profile?.uid]);

  const addRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id) return;
    if (!hasPermission(profile, 'create_rooms', customRoles)) {
      toast.error('Access denied: You do not have permission to create rooms.');
      return;
    }
    try {
      const selectedType = roomTypes.find(t => t.name === newRoom.type);
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'rooms'), {
        ...newRoom,
        roomTypeId: selectedType?.id,
        capacity: selectedType?.capacity || newRoom.capacity,
        price: selectedType?.basePrice || newRoom.price,
        amenities: selectedType?.amenities || newRoom.amenities,
        status: 'dirty',
        createdAt: new Date().toISOString()
      }, {
        hotelId: hotel.id,
        module: 'Rooms',
        action: 'ADD_ROOM',
        details: `Added room ${newRoom.roomNumber}`
      });
      setIsAddingRoom(false);
      toast.success('Room added successfully');
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/rooms`);
    }
  };

  const addRoomType = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id) return;
    if (!hasPermission(profile, 'manage_rooms', customRoles)) {
      toast.error('Access denied: You do not have permission to manage room types.');
      return;
    }
    try {
      if (editingRoomType) {
        await database.safeSet(doc(db, 'hotels', hotel.id, 'room_types', editingRoomType.id), {
          ...newRoomType,
          updatedAt: new Date().toISOString()
        }, {
          hotelId: hotel.id,
          module: 'Rooms',
          action: 'UPDATE_ROOM_TYPE',
          details: `Updated room type ${editingRoomType.name}`
        });
        toast.success('Room type updated successfully');
      } else {
        await database.safeAdd(collection(db, 'hotels', hotel.id, 'room_types'), {
          ...newRoomType,
          createdAt: new Date().toISOString()
        }, {
          hotelId: hotel.id,
          module: 'Rooms',
          action: 'ADD_ROOM_TYPE',
          details: `Added room type ${newRoomType.name}`
        });
        toast.success('Room type added successfully');
      }
      setNewRoomType({
        name: '',
        description: '',
        basePrice: 0,
        capacity: 2,
        capacityAdults: 2,
        capacityChildren: 0,
        amenities: [],
      });
      setEditingRoomType(null);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/room_types`);
    }
  };

  const updateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotel?.id || !editingRoom) return;
    if (!hasPermission(profile, 'edit_rooms', customRoles)) {
      toast.error('Access denied: You do not have permission to edit rooms.');
      return;
    }
    try {
      await database.safeSet(doc(db, 'hotels', hotel.id, 'rooms', editingRoom.id), {
        ...editingRoom,
        updatedAt: new Date().toISOString()
      }, {
        hotelId: hotel.id,
        module: 'Rooms',
        action: 'UPDATE_ROOM',
        details: `Updated room ${editingRoom.roomNumber}`
      });
      toast.success('Room updated successfully');
      setEditingRoom(null);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/rooms/${editingRoom.id}`);
    }
  };

  const [showConfirmDelete, setShowConfirmDelete] = useState<string | null>(null);
  const [showConfirmDeleteRoom, setShowConfirmDeleteRoom] = useState<string | null>(null);

  const deleteRoomType = async (id: string) => {
    if (!hotel?.id) return;
    if (!hasPermission(profile, 'manage_rooms', customRoles) && profile?.role !== 'hotelAdmin' && profile?.role !== 'superAdmin') {
      toast.error('Only authorized administrators can delete room types');
      return;
    }
    const type = roomTypes.find(t => t.id === id);
    try {
      await database.safeDelete(doc(db, 'hotels', hotel.id, 'room_types', id), {
        hotelId: hotel.id,
        module: 'Rooms',
        action: 'DELETE_ROOM_TYPE',
        details: `Deleted room type ${type?.name || id}`
      });
      toast.success('Room type deleted successfully');
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `hotels/${hotel.id}/room_types/${id}`);
    }
  };

  const deleteRoom = async (id: string) => {
    if (!hotel?.id) return;
    if (!hasPermission(profile, 'delete_rooms', customRoles) && profile?.role !== 'hotelAdmin' && profile?.role !== 'superAdmin') {
      toast.error('Access denied: You do not have permission to delete rooms.');
      return;
    }
    const room = rooms.find(r => r.id === id);
    try {
      await database.safeDelete(doc(db, 'hotels', hotel.id, 'rooms', id), {
        hotelId: hotel.id,
        module: 'Rooms',
        action: 'DELETE_ROOM',
        details: `Deleted room ${room?.roomNumber || id}`
      });
      toast.success('Room deleted successfully');
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `hotels/${hotel.id}/rooms/${id}`);
    }
  };

  const updateStatus = async (roomId: string, status: Room['status']) => {
    if (!hotel?.id) return;
    if (!canChangeRoomStatus) {
      toast.error('Permission denied: You do not have permission to change room status (e.g. from clean to dirty). Please contact your Hotel Administrator.');
      return;
    }
    const room = rooms.find(r => r.id === roomId);
    try {
      const now = new Date().toISOString();
      const updateData: any = { 
        status, 
        updatedAt: now 
      };
      if (status === 'clean') {
        updateData.housekeepingStatus = 'ready';
        updateData.lastCleanedAt = now;
      } else if (status === 'dirty') {
        updateData.housekeepingStatus = 'dirty';
        updateData.lastFlaggedAt = now;
      } else if (status === 'cleaning') {
        updateData.housekeepingStatus = 'cleaning';
        updateData.cleaningStartedAt = now;
      } else if (status === 'inspected') {
        updateData.housekeepingStatus = 'awaiting_inspection';
      }

      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'rooms', roomId), updateData, {
        hotelId: hotel.id,
        module: 'Rooms',
        action: 'UPDATE_ROOM_STATUS',
        details: `Room ${room?.roomNumber || roomId} status changed to ${status}`
      });

      // Log the action to activityLogs for UI
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile?.uid || 'system',
        userEmail: profile?.email || 'system',
        userRole: profile?.role || 'staff',
        action: 'UPDATE_ROOM_STATUS',
        resource: `Room ${room?.roomNumber || roomId}: ${status}`,
        hotelId: hotel.id,
        module: 'Rooms'
      }, {
        hotelId: hotel.id,
        module: 'Rooms',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Room status update activity'
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/rooms/${roomId}`);
    }
  };

  const toggleRoomSelection = (roomId: string) => {
    setSelectedRooms(prev => 
      prev.includes(roomId) 
        ? prev.filter(id => id !== roomId) 
        : [...prev, roomId]
    );
  };

  const selectAllRooms = () => {
    if (selectedRooms.length === filteredRooms.length) {
      setSelectedRooms([]);
    } else {
      setSelectedRooms(filteredRooms.map(r => r.id));
    }
  };

  const bulkUpdateStatus = async (status: Room['status']) => {
    if (!hotel?.id || selectedRooms.length === 0) return;
    if (!canChangeRoomStatus) {
      toast.error('Permission denied: You do not have permission to change room status. Please contact your Hotel Administrator.');
      return;
    }
    
    const loadingToast = toast.loading(`Updating ${selectedRooms.length} rooms...`);
    
    try {
      const now = new Date().toISOString();
      const batch = writeBatch(db);
      selectedRooms.forEach(roomId => {
        const updateData: any = { 
          status,
          updatedAt: now
        };
        if (status === 'clean') {
          updateData.housekeepingStatus = 'ready';
          updateData.lastCleanedAt = now;
        } else if (status === 'dirty') {
          updateData.housekeepingStatus = 'dirty';
          updateData.lastFlaggedAt = now;
        } else if (status === 'cleaning') {
          updateData.housekeepingStatus = 'cleaning';
          updateData.cleaningStartedAt = now;
        } else if (status === 'inspected') {
          updateData.housekeepingStatus = 'awaiting_inspection';
        }
        batch.update(doc(db, 'hotels', hotel.id!, 'rooms', roomId), updateData);
      });
      
      await database.commitBatch(hotel.id, batch, {
        module: 'Rooms',
        action: 'BULK_UPDATE_ROOM_STATUS',
        details: `Set status to ${status} for ${selectedRooms.length} rooms`
      });

      // Log the action to activityLogs for UI
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile?.uid || 'system',
        userEmail: profile?.email || 'system',
        userRole: profile?.role || 'staff',
        action: 'BULK_UPDATE_ROOM_STATUS',
        resource: `${selectedRooms.length} rooms set to ${status}`,
        hotelId: hotel.id,
        module: 'Rooms'
      }, {
        hotelId: hotel.id,
        module: 'Rooms',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Bulk room status update activity'
      });

      toast.success(`Successfully updated ${selectedRooms.length} rooms`, { id: loadingToast });
      setSelectedRooms([]);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/rooms/bulk`);
      toast.error('Failed to update rooms', { id: loadingToast });
    }
  };

  const statusColors = {
    clean: 'border-emerald-500/60 dark:border-emerald-500 text-emerald-700 dark:text-emerald-500 bg-emerald-500/10 dark:bg-emerald-500/5',
    dirty: 'border-red-500/60 dark:border-red-500 text-red-700 dark:text-red-500 bg-red-500/10 dark:bg-red-500/5',
    occupied: 'border-blue-500/60 dark:border-blue-500 text-blue-700 dark:text-blue-500 bg-blue-500/10 dark:bg-blue-500/5',
    maintenance: 'border-amber-500/60 dark:border-amber-500 text-amber-700 dark:text-amber-500 bg-amber-500/10 dark:bg-amber-500/5',
    vacant: 'border-zinc-500/60 dark:border-zinc-500 text-zinc-600 dark:text-zinc-500 bg-zinc-500/10 dark:bg-zinc-500/5',
    out_of_service: 'border-zinc-700 dark:border-zinc-800 text-zinc-400 dark:text-zinc-800 bg-zinc-800/40 dark:bg-zinc-800/5',
    reserved: 'border-indigo-500/60 dark:border-indigo-500 text-indigo-700 dark:text-indigo-400 bg-indigo-500/10 dark:bg-indigo-500/10',
  };

  const filteredRooms = rooms.filter(room => {
    const query = searchQuery.toLowerCase();
    const matchesSearch = (
      (room.roomNumber?.toLowerCase() || '').includes(query) ||
      (room.type?.toLowerCase() || '').includes(query) ||
      (room.status?.toLowerCase() || '').includes(query) ||
      (room.status?.replace('_', ' ').toLowerCase() || '').includes(query) ||
      (room.notes?.toLowerCase() || '').includes(query) ||
      (room.description?.toLowerCase() || '').includes(query)
    );
    
    const matchesStatus = statusFilter === 'all' || room.status === statusFilter;
    const matchesType = typeFilter === 'all' || room.type === typeFilter;
    const matchesCapacity = capacityFilter === 'all' || (
      capacityFilter === '5' ? room.capacity >= 5 : room.capacity === Number(capacityFilter)
    );
    
    return matchesSearch && matchesStatus && matchesType && matchesCapacity;
  }).sort((a, b) => {
    const factor = sortOrder === 'asc' ? 1 : -1;
    if (sortBy === 'roomNumber') {
      // Natural sort for room numbers
      return factor * a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true, sensitivity: 'base' });
    }
    if (sortBy === 'type') return factor * (a.type || '').localeCompare(b.type || '');
    if (sortBy === 'status') return factor * (a.status || '').localeCompare(b.status || '');
    if (sortBy === 'price') return factor * (a.price - b.price);
    if (sortBy === 'floor') return factor * (a.floor || '').localeCompare(b.floor || '');
    return 0;
  });

  const handleExport = () => {
    const dataToExport = rooms
      .filter(room => {
        const matchesStatus = statusFilter === 'all' || room.status === statusFilter;
        const matchesType = typeFilter === 'all' || room.type === typeFilter;
        const matchesCapacity = capacityFilter === 'all' || room.capacity === Number(capacityFilter);
        return matchesStatus && matchesType && matchesCapacity;
      })
      .map(r => {
        const assignedStaff = staff.find(s => s.uid === r.assignedTo);
        return {
          Room: r.roomNumber,
          Type: r.type,
          Price: r.price,
          Status: r.status,
          Floor: r.floor,
          Capacity: r.capacity,
          'Assigned Staff': assignedStaff ? (assignedStaff.displayName || assignedStaff.email) : 'Unassigned',
          Amenities: (r.amenities || []).join(', ')
        };
      });

    if (dataToExport.length === 0) {
      toast.info('No rooms found for the selected report filters');
      return;
    }

    exportToCSV(dataToExport, `rooms_report_${new Date().toISOString().split('T')[0]}.csv`);
    toast.success('Rooms report exported successfully');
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
    }

    // Comprehensive Check-Out logic
    if (status === 'checked_out') {
      const preResLedger = ledgerEntries.filter(e => e.reservationId === res.id);
      const policy = canCheckout(
        hotelWithCatalog,
        profile,
        res,
        preResLedger,
        customRoles
      );
      const pendingCheckoutReconcile = !policy.allowed && isCheckoutBlockedOnlyByPendingReconciliation(
        policy,
        hotelWithCatalog,
        profile,
        res,
        preResLedger,
        customRoles
      );
      if (!policy.allowed && !pendingCheckoutReconcile) {
        showPolicyBlockedToast(policy, 'Check-out denied by hotel policy');
        return;
      }

      const toastId = toast.loading("Processing check-out, please wait...");
      try {
        const resRef = doc(db, 'hotels', hotel.id, 'reservations', res.id);
        const now = new Date();
        const resLedger = preResLedger;
        const billingState = calculateBilling(res, hotelWithCatalog, resLedger);
        const nightsStayed = billingState.nightsCount;
        // 1. Authoritative financial reconciliation & stay billing before checkout
        await reconcileAndRepairReservationFinancials(hotel.id, res.id);
        const postReconcileResSnap = await getDoc(resRef);
        const resForBilling = postReconcileResSnap.exists()
          ? ({ ...postReconcileResSnap.data(), id: postReconcileResSnap.id } as Reservation)
          : res;
        await processAutomatedBillingForReservation(hotelWithCatalog || hotel, resForBilling, profile.uid, now);

        // 2. Fetch authoritative reconciled balance & ledger from database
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
            `Checkout blocked: ${formatCurrency(unpostedCheck.totalUnpostedAmount, currency, exchangeRate)} in accrued room/overstay charges have not posted to the ledger yet. Please reconcile or post due charges first.`,
            { id: toastId }
          );
          return;
        }

        const outstandingBalance = freshResData.ledgerBalance || 0;
        const totalDebits = freshResData.totalAmount || 0;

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
          toast.error(blockMessage, { id: toastId });
          return;
        }

        if (!res.corporateId && outstandingBalance > 0.01) {
          if ((hotelWithCatalog?.settings || hotel.settings)?.checkout?.enableUnpaidWarningPopup) {
            const confirmOut = window.confirm(`WARNING: Guest has an outstanding balance of ${formatCurrency(outstandingBalance, currency, exchangeRate)}. Are you sure you want to proceed with checking them out?`);
            if (!confirmOut) {
              toast.dismiss(toastId);
              return;
            }
          }
        }

        // 3. Update reservation - preserving exact debt in ledger and reservation (RULE 7)
        const checkoutDateStr = format(now, 'yyyy-MM-dd');
        const checkoutTimeStr = format(now, 'HH:mm');
        const isEarlyCheckout = Boolean(res.checkOut && checkoutDateStr < res.checkOut);
        const earlyCheckoutNights = isEarlyCheckout
          ? Math.max(1, differenceInDays(startOfDay(now), startOfDay(parseTimestampToDate(res.checkIn))))
          : undefined;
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
          paymentStatus: freshResData.paymentStatus || (outstandingBalance <= 0.01 ? 'paid' : (freshResData.paidAmount || 0) > 0 ? 'partial' : 'unpaid'),
          financialStatus: outstandingBalance > 0.01 ? ((freshResData.paidAmount || 0) > 0 ? 'PARTIALLY_PAID' : 'OUTSTANDING') : 'SETTLED',
          ledgerBalance: outstandingBalance
        }, {
          hotelId: hotel.id,
          module: 'Rooms',
          action: 'FINALIZE_CHECKOUT',
          details: `Finalized operational checkout for reservation ${res.id}. Outstanding balance: ${outstandingBalance}`
        });

        // Mark room as dirty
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

        // Update guest statistics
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

        // Write to checkout history collection
        try {
          const checkoutHistoryRef = doc(db, 'hotels', hotel.id, 'checkout_history', res.id);
          await setDoc(checkoutHistoryRef, {
            ...res,
            ...freshResData,
            id: res.id,
            reservationId: res.id,
            guestId: res.guestId || 'unknown_guest',
            guestName: res.guestName,
            guestEmail: res.guestEmail || '',
            guestPhone: res.guestPhone || '',
            roomNumber: res.roomNumber,
            roomId: res.roomId,
            nights: (isEarlyCheckout && earlyCheckoutNights !== undefined) ? earlyCheckoutNights : (freshResData.nights || res.nights || 1),
            overstayNights: isEarlyCheckout ? 0 : (freshResData.overstayNights ?? res.overstayNights ?? 0),
            nightlyRate: res.nightlyRate || 0,
            checkIn: res.checkIn,
            checkOut: checkoutDateStr,
            checkOutTime: checkoutTimeStr,
            checkOutDateTime: now.toISOString(),
            actualCheckOut: now.toISOString(),
            checkOutTimestamp: now.toISOString(),
            bookedBy: res.bookedBy || '',
            checkedOutBy: profile.email || 'System',
            status: 'checked_out',
            ledgerBalance: outstandingBalance,
            totalAmount: totalDebits,
            paidAmount: res.paidAmount || 0,
            paymentStatus: (res.paidAmount || 0) >= totalDebits ? 'paid' : (res.paidAmount || 0) > 0 ? 'partial' : 'unpaid'
          }, { merge: true });
        } catch (err) {
          console.error("Failed to write to checkout_history:", err);
        }

        // CRITICAL FINANCIAL LOGIC: DECOUPLE CHECKOUT FROM BALANCE SETTLEMENT
        // Operational checkout releases room inventory; balances are never automatically cleared.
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

          toast.success(`Guest checked out successfully. Active outstanding balance of ${formatCurrency(outstandingBalance, currency, exchangeRate)} preserved in Outstanding Guest Ledger.`, { id: toastId });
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
          toast.success(`Guest checked out successfully`, { id: toastId });

          // Additive non-blocking loyalty accumulation for settled completed stay
          if (res.guestId) {
            void tryAutoAwardLoyaltyOnStayCompletion(
              hotel,
              res.guestId,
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
          reconcileCorporateAccountBalance(hotel.id, res.corporateId).catch(() => {});
        }

        // Additive: Trigger guest check-out summary email & auto outstanding invoice (non-blocking, matching FrontDesk.tsx)
        try {
          void notifyReservationEmailEvent(hotel.id, res.id, 'checked_out');
          if (outstandingBalance > 0.01 && (hotelWithCatalog?.settings || hotel.settings)?.checkout?.autoGenerateOutstandingInvoice) {
            toast.success(`Outstanding invoice generated and sent to guest email (${res.guestEmail || 'on file'}).`);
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
        } catch {
          // Non-blocking
        }

        // Log action
        await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
          timestamp: new Date().toISOString(),
          userId: profile.uid,
          userEmail: profile.email,
          userRole: profile.role,
          action: 'RESERVATION_STATUS_UPDATE',
          resource: `Reservation for ${res.guestName} updated to checked_out`,
          hotelId: hotel.id,
          module: 'Rooms'
        }, {
          hotelId: hotel.id,
          module: 'Rooms',
          action: 'ACTIVITY_LOG_CREATE',
          details: 'Reservation status update activity from Rooms'
        });

        setShowQuickActionMenu(false);
        setSelectedReservation(null);
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `hotels/${hotel.id}/reservations/${res.id}`);
        toast.error('Failed to complete checkout', { id: toastId });
      }
      return;
    }

    // Normal non-checkout status update
    try {
      const batch = writeBatch(db);
      const resRef = doc(db, 'hotels', hotel.id, 'reservations', res.id);
      
      const resUpdatePayload: any = { status };
      let frozenSnapshot: any = res.rateSnapshot || null;
      if (status === 'checked_in' && !res.rateSnapshot) {
        frozenSnapshot = ensureBaseRateSnapshot(res, hotel);
        resUpdatePayload.rateSnapshot = frozenSnapshot;
        resUpdatePayload.originalNightlyRate = res.originalNightlyRate ?? frozenSnapshot.originalNightlyRate;
        resUpdatePayload.nightlyRate = res.nightlyRate ?? frozenSnapshot.originalNightlyRate;
      }
      if (status === 'checked_in' && !res.taxSnapshot && Array.isArray(res.taxDetails) && res.taxDetails.length > 0) {
        resUpdatePayload.taxSnapshot = resolveEffectiveReservationTaxes(res, hotel).snapshot;
      }

      batch.update(resRef, resUpdatePayload);
      
      if (status === 'checked_in') {
        batch.update(doc(db, 'hotels', hotel.id, 'rooms', res.roomId), { status: 'occupied' });
      }

      await database.commitBatch(hotel.id, batch, {
        module: 'Rooms',
        action: 'RESERVATION_STATUS_UPDATE',
        details: `Updated reservation for ${res.guestName} to ${status}`
      });

      if (status === 'checked_in') {
        try {
          const staffName = profile.displayName || (profile as any).name || profile.email || 'Front Desk Staff';
          const effectiveRes: Reservation = {
            ...res,
            ...(frozenSnapshot ? { rateSnapshot: frozenSnapshot } : {}),
            ...(resUpdatePayload.taxSnapshot ? { taxSnapshot: resUpdatePayload.taxSnapshot } : {}),
          };
          const night1Info = getNightlyRateForStayIndex(effectiveRes, 1, hotel);
          const { checkInDateTime } = BillingService.calculateStayWindow(effectiveRes, hotel);
          const checkOutTime = effectiveRes.checkOutTime || hotel?.defaultCheckOutTime || '12:00';
          const nightStart = checkInDateTime;
          const nightEnd = parseLocalDateTime(format(addDays(checkInDateTime, 1), 'yyyy-MM-dd'), checkOutTime);
          const existingRoomSnap = await getDocs(
            query(
              collection(db, 'hotels', hotel.id, 'ledger'),
              where('reservationId', '==', res.id),
              where('category', '==', 'room'),
              where('type', '==', 'debit')
            )
          );
          if (existingRoomSnap.empty && res.guestId) {
            await postToLedger(hotel.id, res.guestId, res.id, {
              amount: night1Info.rate,
              type: 'debit',
              category: 'room',
              description: `Room Charge: Room ${res.roomNumber} (Night of ${format(nightStart, 'MMM dd, yyyy')})`,
              referenceId: `${res.id}_NIGHT_1`,
              idempotencyKey: `${res.id}_NIGHT_1`,
              postedBy: profile.uid,
              postedByName: staffName,
              chargePeriodStart: nightStart.toISOString(),
              chargePeriodEnd: nightEnd.toISOString(),
              chargeType: 'room_rate',
              rateSegment: night1Info.segment,
              rateSource: night1Info.rateSource,
              appliedNightlyRate: night1Info.rate,
              effectiveDate: night1Info.effectiveDate,
            } as any, profile.uid, res.corporateId, 'cash', {
              uid: profile.uid,
              email: profile.email,
              role: profile.role || 'staff',
              displayName: staffName,
            });
          }
        } catch (nightErr) {
          console.warn('[Rooms] Night 1 ledger posting warning:', nightErr);
        }

        if (res.corporateId) {
          reconcileCorporateAccountBalance(hotel.id, res.corporateId).catch(() => {});
        }

        if (res.status !== 'checked_in') {
          try {
            void notifyReservationEmailEvent(hotel.id, res.id, 'checked_in');
          } catch {
            // Non-blocking
          }
        }
      }

      // Log action for UI
      await database.safeAdd(collection(db, 'hotels', hotel.id, 'activityLogs'), {
        timestamp: new Date().toISOString(),
        userId: profile.uid,
        userEmail: profile.email,
        userRole: profile.role,
        action: 'RESERVATION_STATUS_UPDATE',
        resource: `Reservation for ${res.guestName} updated to ${status}`,
        hotelId: hotel.id,
        module: 'Rooms'
      }, {
        hotelId: hotel.id,
        module: 'Rooms',
        action: 'ACTIVITY_LOG_CREATE',
        details: 'Reservation status update activity from Rooms'
      });

      toast.success(`Reservation updated to ${status.replace('_', ' ')}`);
      setShowQuickActionMenu(false);
      setSelectedReservation(null);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `hotels/${hotel.id}/reservations/${res.id}`);
      toast.error('Failed to update reservation');
    }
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
    <div className="p-4 sm:p-5 space-y-3">
      {/* Top Header & Primary Action Toolbar */}
      <header className="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-1">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-zinc-50 tracking-tight">Rooms</h1>
          <p className="text-xs text-zinc-400">Manage room inventory, pricing, and live operational status</p>
        </div>
        
        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <button 
            onClick={() => setShowAvailableRooms(true)}
            className="bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 shadow-sm cursor-pointer"
            title="Check Live & Future Room Availability"
          >
            <CheckCircle2 size={15} />
            <span>Available Rooms</span>
          </button>
          {hasPermission(profile, 'create_rooms', customRoles) && (
            <button 
              onClick={() => setIsAddingRoom(true)}
              className="bg-emerald-500 text-black px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 hover:bg-emerald-400 transition-all active:scale-95 shadow-sm shadow-emerald-500/20"
            >
              <Plus size={15} />
              Add Room
            </button>
          )}
          <button 
            onClick={handleExport}
            className="bg-zinc-800 hover:bg-zinc-700 text-zinc-200 px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all active:scale-95"
            title="Export filtered rooms report"
          >
            <Download size={15} />
            <span>Export Report</span>
          </button>
          {hasPermission(profile, 'manage_rooms', customRoles) && (
            <>
              <button 
                onClick={() => setIsManagingTypes(true)}
                className="bg-zinc-800 hover:bg-zinc-700 text-zinc-200 px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all active:scale-95"
              >
                <Settings2 size={15} />
                Types
              </button>
              <button 
                onClick={() => setIsManagingBlockings(true)}
                className="bg-zinc-800 hover:bg-zinc-700 text-zinc-200 px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all active:scale-95"
              >
                <XCircle size={15} />
                Blockings
              </button>
              <button 
                onClick={() => setIsManagingRates(true)}
                className="bg-zinc-800 hover:bg-zinc-700 text-zinc-200 px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all active:scale-95"
              >
                <TrendingUp size={15} />
                Rates
              </button>
              <button 
                onClick={() => setIsManagingConsumptionRules(true)}
                className="bg-zinc-800 hover:bg-zinc-700 text-zinc-200 px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all active:scale-95"
              >
                <Package size={15} />
                Inv Sync
              </button>
            </>
          )}
        </div>
      </header>

      {/* Unified Search & Filters Toolbar */}
      <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-2 sm:p-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[280px]">
          {/* Search */}
          <div className="relative flex-1 min-w-[160px] sm:max-w-xs">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500" size={15} />
            <input 
              type="text"
              placeholder="Search number, type..."
              className="w-full bg-zinc-950 border border-zinc-800 rounded-lg pl-8 pr-3 py-1.5 text-zinc-50 focus:border-emerald-500 outline-none text-xs transition-colors"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          {/* Status Filter */}
          <select 
            className="bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-zinc-300 text-xs outline-none focus:border-emerald-500 cursor-pointer"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="all">All Statuses</option>
            <option value="clean">Clean</option>
            <option value="dirty">Dirty</option>
            <option value="occupied">Occupied</option>
            <option value="maintenance">Maintenance</option>
            <option value="vacant">Vacant</option>
            <option value="out_of_service">Out of Service</option>
          </select>

          {/* Type Filter */}
          <select 
            className="bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-zinc-300 text-xs outline-none focus:border-emerald-500 cursor-pointer"
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
          >
            <option value="all">All Types</option>
            {roomTypes.map(type => (
              <option key={type.id} value={type.name}>{type.name}</option>
            ))}
          </select>

          {/* Capacity Filter */}
          <select 
            className="bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-zinc-300 text-xs outline-none focus:border-emerald-500 cursor-pointer"
            value={capacityFilter}
            onChange={(e) => setCapacityFilter(e.target.value)}
          >
            <option value="all">All Capacities</option>
            <option value="1">1 Person</option>
            <option value="2">2 Persons</option>
            <option value="3">3 Persons</option>
            <option value="4">4 Persons</option>
            <option value="5">5+ Persons</option>
          </select>

          {/* Sort Control */}
          {view !== 'calendar' && (
            <div className="flex items-center gap-1.5 bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-400">
              <span className="text-[10px] font-bold text-zinc-500 uppercase">Sort:</span>
              <select 
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as any)}
                className="bg-transparent text-xs text-zinc-300 focus:outline-none cursor-pointer"
              >
                <option value="roomNumber">Room #</option>
                <option value="type">Type</option>
                <option value="status">Status</option>
                <option value="price">Price</option>
                <option value="floor">Floor</option>
              </select>
              <button 
                onClick={() => setSortOrder(prev => prev === 'asc' ? 'desc' : 'asc')}
                className="p-0.5 text-zinc-500 hover:text-emerald-500 transition-colors"
                title={`Sort ${sortOrder === 'asc' ? 'Descending' : 'Ascending'}`}
              >
                <TrendingUp size={13} className={cn("transition-transform", sortOrder === 'desc' && "rotate-180")} />
              </button>
            </div>
          )}
        </div>

        {/* View Switcher: Grid / List / Calendar */}
        <div className="flex bg-zinc-950 border border-zinc-800 rounded-lg p-0.5 items-center">
          <button 
            onClick={() => setView('grid')}
            className={cn("p-1.5 rounded-md transition-all", view === 'grid' ? "bg-zinc-800 text-zinc-50" : "text-zinc-500 hover:text-zinc-200")}
            title="Grid View"
          >
            <LayoutGrid size={15} />
          </button>
          <button 
            onClick={() => setView('list')}
            className={cn("p-1.5 rounded-md transition-all", view === 'list' ? "bg-zinc-800 text-zinc-50" : "text-zinc-500 hover:text-zinc-200")}
            title="List View"
          >
            <List size={15} />
          </button>
          <button 
            onClick={() => setView('calendar')}
            className={cn("p-1.5 rounded-md transition-all", view === 'calendar' ? "bg-zinc-800 text-zinc-50" : "text-zinc-500 hover:text-zinc-200")}
            title="Availability Calendar"
          >
            <Calendar size={15} />
          </button>
        </div>
      </div>

      {/* Compact Configuration Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 sm:gap-2.5">
        <div 
          onClick={() => setIsManagingBlockings(true)}
          className="bg-zinc-900/50 border border-zinc-800 hover:border-zinc-700 px-3 py-2 rounded-xl hover:bg-zinc-800/60 transition-all cursor-pointer group flex items-center justify-between"
        >
          <div className="flex items-center gap-2.5">
            <div className="p-1.5 bg-amber-500/10 rounded-lg text-amber-500 group-hover:scale-105 transition-transform">
              <XCircle size={15} />
            </div>
            <div>
              <h4 className="text-xs font-bold text-zinc-300">Active Blockings</h4>
              <p className="text-[10px] text-zinc-500">Out of service or maintenance</p>
            </div>
          </div>
          <span className="text-base font-black text-zinc-100 px-2 py-0.5 rounded-md bg-zinc-950 border border-zinc-800">{blockings.length}</span>
        </div>

        <div 
          onClick={() => setIsManagingRates(true)}
          className="bg-zinc-900/50 border border-zinc-800 hover:border-zinc-700 px-3 py-2 rounded-xl hover:bg-zinc-800/60 transition-all cursor-pointer group flex items-center justify-between"
        >
          <div className="flex items-center gap-2.5">
            <div className="p-1.5 bg-blue-500/10 rounded-lg text-blue-500 group-hover:scale-105 transition-transform">
              <TrendingUp size={15} />
            </div>
            <div>
              <h4 className="text-xs font-bold text-zinc-300">Rate Configurations</h4>
              <p className="text-[10px] text-zinc-500">Dynamic pricing rules</p>
            </div>
          </div>
          <span className="text-base font-black text-zinc-100 px-2 py-0.5 rounded-md bg-zinc-950 border border-zinc-800">{rateConfigs.length}</span>
        </div>

        <div 
          onClick={() => setIsManagingConsumptionRules(true)}
          className="bg-zinc-900/50 border border-zinc-800 hover:border-zinc-700 px-3 py-2 rounded-xl hover:bg-zinc-800/60 transition-all cursor-pointer group flex items-center justify-between"
        >
          <div className="flex items-center gap-2.5">
            <div className="p-1.5 bg-emerald-500/10 rounded-lg text-emerald-500 group-hover:scale-105 transition-transform">
              <Package size={15} />
            </div>
            <div>
              <h4 className="text-xs font-bold text-zinc-300">Inventory Sync Rules</h4>
              <p className="text-[10px] text-zinc-500">Automatic stock deduction</p>
            </div>
          </div>
          <span className="text-base font-black text-zinc-100 px-2 py-0.5 rounded-md bg-zinc-950 border border-zinc-800">{consumptionRules.length}</span>
        </div>
      </div>

      {/* Compact Room Status Legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-zinc-900/30 border border-zinc-800/50 rounded-xl text-[10px] font-bold text-zinc-400 uppercase tracking-wider">
        <div className="flex flex-wrap items-center gap-3 sm:gap-4">
          <div className="flex items-center gap-1.5">
            <div className="w-2 h-2 rounded-full bg-emerald-500" />
            <span>Clean / Vacant</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-2 h-2 rounded-full bg-blue-500" />
            <span>Occupied</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-2 h-2 rounded-full bg-amber-500" />
            <span>Maintenance</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-2 h-2 rounded-full bg-red-500" />
            <span>Dirty</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-2 h-2 rounded-full bg-zinc-500" />
            <span>Vacant (Unready)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-2 h-2 rounded-full bg-zinc-800" />
            <span>Out of Service</span>
          </div>
        </div>
        <div className="text-zinc-500 lowercase font-medium tracking-normal">
          {filteredRooms.length} {filteredRooms.length === 1 ? 'room' : 'rooms'} shown
        </div>
      </div>

      {/* Bulk Actions Bar */}
      {selectedRooms.length > 0 && (
        <motion.div 
          initial={{ y: 50, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          className="fixed bottom-4 sm:bottom-8 left-1/2 -translate-x-1/2 z-40 bg-zinc-900 border border-emerald-500/30 shadow-2xl shadow-emerald-500/10 px-3.5 sm:px-6 py-2.5 sm:py-4 rounded-2xl flex items-center gap-3 sm:gap-6 backdrop-blur-xl max-w-[calc(100vw-1.5rem)] overflow-x-auto no-scrollbar pb-[max(0.625rem,env(safe-area-inset-bottom))]"
        >
          <div className="flex items-center gap-3 pr-6 border-r border-zinc-800">
            <div className="w-8 h-8 rounded-full bg-emerald-500 text-black flex items-center justify-center font-bold text-sm">
              {selectedRooms.length}
            </div>
            <span className="text-sm font-bold text-zinc-50 whitespace-nowrap">Rooms Selected</span>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest mr-2">Set Status:</span>
            <button 
              onClick={() => bulkUpdateStatus('clean')}
              className="px-3 py-1.5 rounded-lg bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 text-xs font-bold hover:bg-emerald-500 hover:text-black transition-all"
            >
              Clean
            </button>
            <button 
              onClick={() => bulkUpdateStatus('dirty')}
              className="px-3 py-1.5 rounded-lg bg-red-500/10 text-red-500 border border-red-500/20 text-xs font-bold hover:bg-red-500 hover:text-white transition-all"
            >
              Dirty
            </button>
            <button 
              onClick={() => bulkUpdateStatus('maintenance')}
              className="px-3 py-1.5 rounded-lg bg-amber-500/10 text-amber-500 border border-amber-500/20 text-xs font-bold hover:bg-amber-500 hover:text-white transition-all"
            >
              Maintenance
            </button>
            <button 
              onClick={() => bulkUpdateStatus('out_of_service')}
              className="px-3 py-1.5 rounded-lg bg-zinc-800 text-zinc-400 border border-zinc-700 text-xs font-bold hover:bg-zinc-700 hover:text-zinc-50 transition-all"
            >
              Out of Service
            </button>
          </div>

          <button 
            onClick={() => setSelectedRooms([])}
            className="ml-4 p-2 text-zinc-500 hover:text-zinc-50 transition-colors"
          >
            <XCircle size={20} />
          </button>
        </motion.div>
      )}

      {isAddingRoom && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 z-50 overflow-y-auto">
          <div className="bg-zinc-900 border border-zinc-800 p-6 sm:p-8 rounded-2xl w-full max-w-md max-h-[90vh] overflow-y-auto my-auto shadow-2xl">
            <h3 className="text-xl font-bold text-zinc-50 mb-6">Add New Room</h3>
            <form onSubmit={addRoom} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Room Number</label>
                <input 
                  required
                  type="text" 
                  placeholder="e.g. 101, 204A"
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                  value={newRoom.roomNumber}
                  onChange={(e) => setNewRoom({ ...newRoom, roomNumber: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Type</label>
                  <select 
                    required
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={newRoom.type}
                    onChange={(e) => {
                      const type = roomTypes.find(t => t.name === e.target.value);
                      setNewRoom({ 
                        ...newRoom, 
                        type: e.target.value,
                        price: type?.basePrice || 0,
                        capacity: type?.capacity || 0,
                        amenities: type?.amenities || []
                      });
                    }}
                  >
                    <option value="" disabled>Select Type</option>
                    {roomTypes.map(type => (
                      <option key={type.id} value={type.name}>{type.name}</option>
                    ))}
                  </select>
                  {roomTypes.length === 0 && (
                    <p className="text-[10px] text-amber-500 mt-1">Please add a room type first using the "Types" button.</p>
                  )}
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Floor</label>
                  <input 
                    type="text" 
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={newRoom.floor}
                    onChange={(e) => setNewRoom({ ...newRoom, floor: e.target.value })}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Building</label>
                  <input 
                    type="text" 
                    placeholder="e.g. Main, Annex"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={newRoom.building}
                    onChange={(e) => setNewRoom({ ...newRoom, building: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Wing</label>
                  <input 
                    type="text" 
                    placeholder="e.g. East, West"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={newRoom.wing}
                    onChange={(e) => setNewRoom({ ...newRoom, wing: e.target.value })}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Capacity</label>
                  <input 
                    type="number" 
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={newRoom.capacity}
                    onChange={(e) => setNewRoom({ ...newRoom, capacity: Number(e.target.value) })}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Price per Night</label>
                  <input 
                    type="number" 
                    min="0"
                    step="0.01"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    value={newRoom.price}
                    onChange={(e) => setNewRoom({ ...newRoom, price: Number(e.target.value) })}
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Amenities</label>
                <div className="grid grid-cols-3 gap-2 mt-1">
                  {amenitiesOptions.map(amenity => (
                    <button
                      key={amenity}
                      type="button"
                      onClick={() => toggleAmenity(amenity)}
                      className={cn(
                        "px-2 py-1 rounded text-[10px] font-bold border transition-all",
                        newRoom.amenities.includes(amenity)
                          ? "bg-emerald-500/10 border-emerald-500 text-emerald-500"
                          : "bg-zinc-950 border-zinc-800 text-zinc-500"
                      )}
                    >
                      {amenity}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Description</label>
                  <textarea 
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none resize-none h-20"
                    placeholder="General description of the room..."
                    value={newRoom.description}
                    onChange={(e) => setNewRoom({ ...newRoom, description: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Room Notes (Staff Only)</label>
                  <textarea 
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none resize-none h-20"
                    placeholder="Maintenance issues, guest preferences, etc..."
                    value={newRoom.notes}
                    onChange={(e) => setNewRoom({ ...newRoom, notes: e.target.value })}
                  />
                </div>
              </div>
              <div className="flex gap-4 mt-8">
                <button 
                  type="button"
                  onClick={() => setIsAddingRoom(false)}
                  className="flex-1 px-4 py-2 rounded-lg border border-zinc-800 text-zinc-400 hover:text-zinc-50 transition-all active:scale-95"
                >
                  Cancel
                </button>
                <button 
                  type="submit"
                  disabled={roomTypes.length === 0 || !newRoom.type}
                  className="flex-1 bg-emerald-500 text-black font-bold py-2 rounded-lg hover:bg-emerald-400 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Create Room
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {isManagingBlockings && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-zinc-900 border border-zinc-800 p-8 rounded-2xl w-full max-w-4xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="flex items-center justify-between mb-6">
              <h3 className="text-xl font-bold text-zinc-50">Room Blockings</h3>
              <button onClick={() => setIsManagingBlockings(false)} className="text-zinc-500 hover:text-zinc-50">
                <XCircle size={24} />
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-8 overflow-y-auto">
              <div className="space-y-6">
                <h4 className="text-sm font-bold text-zinc-400 uppercase tracking-wider">New Blocking</h4>
                <form onSubmit={async (e) => {
                  e.preventDefault();
                  if (isBlockingRoom) return;
                  
                  const formData = new FormData(e.currentTarget);
                  const roomId = formData.get('roomId') as string;
                  const startDate = formData.get('startDate') as string;
                  const endDate = formData.get('endDate') as string;
                  const reason = formData.get('reason') as any;
                  const notes = formData.get('notes') as string;

                  if (!hotel?.id || !profile?.uid) return;
                  setIsBlockingRoom(true);
                  
                  try {
                    const data: any = {
                      roomId,
                      startDate,
                      endDate,
                      reason,
                      notes: notes || '',
                      blockedBy: profile.uid,
                      frequency: formData.get('frequency') || 'once',
                    };

                    const startTime = formData.get('startTime');
                    if (startTime) data.startTime = startTime as string;
                    
                    const endTime = formData.get('endTime');
                    if (endTime) data.endTime = endTime as string;

                    if (data.frequency === 'weekly') {
                      const days: number[] = [];
                      [0,1,2,3,4,5,6].forEach(d => {
                        if (formData.get(`day_${d}`) === 'on') days.push(d);
                      });
                      data.daysOfWeek = days;
                    }

                    const policy = canBlockRoom(hotel, profile, startDate, endDate, reason, data.frequency, !!(data.startTime || data.endTime), customRoles);
                    if (!policy.allowed) {
                      showPolicyBlockedToast(policy, 'Room blocking denied by hotel policy');
                      setIsBlockingRoom(false);
                      return;
                    }

                    await roomService.blockRoom(hotel.id, data);
                    toast.success('Room blocked successfully');
                    e.currentTarget.reset();
                  } catch (err: any) {
                    console.error("Room blocking error:", err);
                    handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/room_blockings`);
                    toast.error('Failed to block room');
                  } finally {
                    setIsBlockingRoom(false);
                  }
                }} className="space-y-4">
                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Room</label>
                    <select 
                      name="roomId" 
                      required 
                      defaultValue={selectedRoomForBlocking || ""}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none cursor-pointer"
                    >
                      <option value="" disabled>Select a room</option>
                      {rooms.map(r => <option key={r.id} value={r.id}>{r.roomNumber} - {r.type}</option>)}
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Start Date</label>
                      <div className="relative">
                        <input 
                          name="startDate" 
                          type="date" 
                          required 
                          className="w-full bg-zinc-950 border border-zinc-800 rounded-lg pl-4 pr-10 py-2 text-zinc-50 focus:border-emerald-500 outline-none" 
                         
                        />
                        <Calendar className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500 pointer-events-none" size={16} />
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">End Date</label>
                      <div className="relative">
                        <input 
                          name="endDate" 
                          type="date" 
                          required 
                          className="w-full bg-zinc-950 border border-zinc-800 rounded-lg pl-4 pr-10 py-2 text-zinc-50 focus:border-emerald-500 outline-none" 
                         
                        />
                        <Calendar className="absolute right-3 top-1/2 -translate-y-1/2 text-emerald-500 pointer-events-none" size={16} />
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Frequency</label>
                      <select name="frequency" className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none cursor-pointer">
                        <option value="once">Once</option>
                        <option value="daily">Daily</option>
                        <option value="weekly">Weekly</option>
                        <option value="monthly">Monthly</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Reason</label>
                      <select name="reason" required className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none cursor-pointer">
                        <option value="maintenance">Maintenance</option>
                        <option value="housekeeping">Housekeeping</option>
                        <option value="vip">VIP Guest</option>
                        <option value="event">Event</option>
                        <option value="seasonal">Seasonal</option>
                        <option value="temporary">Temporary</option>
                        <option value="permanent">Permanent</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Start Time (Optional)</label>
                      <input name="startTime" type="time" className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none" />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">End Time (Optional)</label>
                      <input name="endTime" type="time" className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none" />
                    </div>
                  </div>

                  <div className="p-3 bg-zinc-950 border border-zinc-800 rounded-xl space-y-2">
                    <label className="block text-[10px] font-black text-zinc-500 uppercase tracking-widest">Weekly Pattern (if weekly)</label>
                    <div className="flex flex-wrap gap-2">
                      {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((day, i) => (
                        <label key={day} className="flex items-center gap-1.5 p-1.5 rounded-lg border border-zinc-800 hover:border-emerald-500/50 cursor-pointer transition-colors group">
                          <input type="checkbox" name={`day_${i}`} className="w-3 h-3 rounded bg-zinc-800 border-zinc-700 text-emerald-500 focus:ring-emerald-500 focus:ring-offset-zinc-900" />
                          <span className="text-[10px] font-bold text-zinc-400 group-hover:text-zinc-50">{day}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Notes</label>
                    <textarea name="notes" className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none resize-none h-20" />
                  </div>
                  <button 
                    type="submit" 
                    disabled={isBlockingRoom}
                    className="w-full bg-emerald-500 text-black font-bold py-2 rounded-lg hover:bg-emerald-400 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                  >
                    {isBlockingRoom ? (
                      <>
                        <div className="w-4 h-4 border-2 border-black/20 border-t-black rounded-full animate-spin" />
                        <span>Blocking...</span>
                      </>
                    ) : (
                      'Block Room'
                    )}
                  </button>
                </form>
              </div>
              <div className="space-y-6">
                <h4 className="text-sm font-bold text-zinc-400 uppercase tracking-wider">Active Blockings</h4>
                <div className="space-y-3">
                  {blockings.slice((blockPage - 1) * blockPageSize, blockPage * blockPageSize).map(b => (
                    <div key={b.id} className="bg-zinc-950 border border-zinc-800 p-4 rounded-xl flex items-center justify-between">
                      <div>
                        <div className="font-bold text-zinc-50">Room {rooms.find(r => r.id === b.roomId)?.roomNumber}</div>
                        <div className="text-xs text-zinc-500">{safeFormatDate(b.startDate, 'MMM dd')} - {safeFormatDate(b.endDate, 'MMM dd')}</div>
                        <div className="text-[10px] text-emerald-500 font-bold uppercase mt-1">{b.reason}</div>
                      </div>
                      <button 
                        onClick={async () => {
                          if (hotel?.id) {
                            const policy = canUnblockRoom(hotel, profile, customRoles);
                            if (!policy.allowed) {
                              showPolicyBlockedToast(policy, 'Unblocking denied by hotel policy');
                              return;
                            }
                            try {
                              await roomService.unblockRoom(hotel.id, b.id, b.roomId);
                              toast.success('Room unblocked successfully');
                            } catch (err: any) {
                              console.error("Unblock error:", err);
                              handleFirestoreError(err, OperationType.DELETE, `hotels/${hotel.id}/room_blockings/${b.id}`);
                              toast.error('Failed to unblock room');
                            }
                          }
                        }}
                        className="p-2 text-zinc-500 hover:text-red-500 transition-colors"
                      >
                        <Trash2 size={18} />
                      </button>
                    </div>
                  ))}
                  {blockings.length > blockPageSize && (
                    <Pagination
                      compact
                      currentPage={blockPage}
                      totalItems={blockings.length}
                      pageSize={blockPageSize}
                      onPageChange={setBlockPage}
                      onPageSizeChange={setBlockPageSize}
                      pageSizeOptions={[6, 12, 24]}
                      itemLabel="blockings"
                      className="rounded-xl border border-zinc-800"
                    />
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {isManagingRates && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-zinc-900 border border-zinc-800 p-8 rounded-2xl w-full max-w-5xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="flex items-center justify-between mb-6">
              <div className="flex items-center gap-3">
                <div className="p-2 bg-emerald-500/10 rounded-lg">
                  <Tag className="text-emerald-500" size={24} />
                </div>
                <div>
                  <h3 className="text-xl font-bold text-zinc-50">Rate Configuration</h3>
                  <p className="text-zinc-500 text-xs mt-0.5">Define dynamic pricing rules for each room type</p>
                </div>
              </div>
              <button 
                onClick={() => {
                  setIsManagingRates(false);
                  setEditingRateConfig(null);
                }} 
                className="p-2 hover:bg-zinc-800 rounded-lg text-zinc-500 hover:text-zinc-50 transition-all"
              >
                <XCircle size={24} />
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-8 overflow-y-auto pr-2 custom-scrollbar">
              <div className="space-y-6">
                <div className="flex items-center justify-between">
                  <h4 className="text-sm font-bold text-zinc-400 uppercase tracking-wider flex items-center gap-2">
                    {editingRateConfig ? <Edit2 size={14} /> : <Plus size={14} />}
                    {editingRateConfig ? 'Edit Rate Rule' : 'New Rate Rule'}
                  </h4>
                  {editingRateConfig && (
                    <button 
                      onClick={() => setEditingRateConfig(null)}
                      className="text-[10px] font-bold text-emerald-500 hover:text-emerald-400 uppercase"
                    >
                      Cancel Edit
                    </button>
                  )}
                </div>

                <form onSubmit={async (e) => {
                  e.preventDefault();
                  const formData = new FormData(e.currentTarget);
                  const roomTypeId = formData.get('roomTypeId') as string;
                  const baseRate = Number(formData.get('baseRate'));
                  const weekendRate = Number(formData.get('weekendRate')) || 0;
                  const weekdayRate = Number(formData.get('weekdayRate')) || 0;

                  if (!hotel?.id) return;
                  try {
                    const data = {
                      roomTypeId,
                      baseRate,
                      weekendRate,
                      weekdayRate,
                      updatedAt: new Date().toISOString(),
                      // Preserve seasonal rates if editing
                      seasonalRates: editingRateConfig?.seasonalRates || []
                    };

                    if (editingRateConfig) {
                      await database.safeUpdate(doc(db, 'hotels', hotel.id, 'rate_configurations', editingRateConfig.id), data, {
                        hotelId: hotel.id,
                        module: 'Rooms',
                        action: 'UPDATE_RATE_RULE',
                        details: `Updated rate rule for room type ${roomTypes.find(t => t.id === roomTypeId)?.name || roomTypeId}`
                      });
                      toast.success('Rate rule updated');
                      setEditingRateConfig(null);
                    } else {
                      // Check if rule already exists for this room type
                      const existing = rateConfigs.find(c => c.roomTypeId === roomTypeId);
                      if (existing) {
                        toast.error('A rule already exists for this room type. Use edit instead.');
                        return;
                      }

                      await database.safeAdd(collection(db, 'hotels', hotel.id, 'rate_configurations'), {
                        ...data,
                        createdAt: new Date().toISOString()
                      }, {
                        hotelId: hotel.id,
                        module: 'Rooms',
                        action: 'ADD_RATE_RULE',
                        details: `Added rate rule for room type ${roomTypes.find(t => t.id === roomTypeId)?.name || roomTypeId}`
                      });
                      toast.success('Rate rule added');
                    }
                    e.currentTarget.reset();
                  } catch (err) {
                    toast.error('Failed to save rate rule');
                  }
                }} className="space-y-4 p-6 bg-zinc-950/50 border border-zinc-800 rounded-2xl">
                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Room Type</label>
                    <select 
                      name="roomTypeId" 
                      required 
                      defaultValue={editingRateConfig?.roomTypeId}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                    >
                      <option value="">Select Category</option>
                      {roomTypes.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                  </div>
                  
                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Default Base Rate ({currency})</label>
                    <div className="relative">
                      <DollarSign className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" size={16} />
                      <input 
                        name="baseRate" 
                        type="number" 
                        required 
                        defaultValue={editingRateConfig ? (currency === 'USD' ? editingRateConfig.baseRate / (exchangeRate || 1) : editingRateConfig.baseRate) : ''}
                        step="0.01"
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-lg pl-10 pr-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none" 
                        placeholder="0.00"
                        onChange={(e) => {
                          if (currency === 'USD') {
                            // We handle the currency conversion logic here if needed, but for simplicity we rely on form submit
                          }
                        }}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-[10px] font-semibold text-zinc-500 uppercase mb-1 flex items-center gap-1">
                        <Calendar size={12} className="text-emerald-500" /> Weekend Rate
                      </label>
                      <input 
                        name="weekendRate" 
                        type="number" 
                        defaultValue={editingRateConfig ? (currency === 'USD' ? editingRateConfig.weekendRate / (exchangeRate || 1) : editingRateConfig.weekendRate) : ''}
                        step="0.01"
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none" 
                        placeholder="Optional"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-semibold text-zinc-500 uppercase mb-1 flex items-center gap-1">
                        <Calendar size={12} className="text-blue-500" /> Weekday Rate
                      </label>
                      <input 
                        name="weekdayRate" 
                        type="number" 
                        defaultValue={editingRateConfig ? (currency === 'USD' ? editingRateConfig.weekdayRate / (exchangeRate || 1) : editingRateConfig.weekdayRate) : ''}
                        step="0.01"
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none" 
                        placeholder="Optional"
                      />
                    </div>
                  </div>

                  {editingRateConfig && (
                    <div className="pt-4 border-t border-zinc-800 space-y-4">
                      <div className="flex items-center justify-between">
                        <h5 className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest">Seasonal / Special Rates</h5>
                        <button 
                          type="button"
                          onClick={() => {
                            const startDate = prompt("Start Date (YYYY-MM-DD):");
                            const endDate = prompt("End Date (YYYY-MM-DD):");
                            const rate = prompt(`Rate Amount (${currency}):`);
                            const name = prompt("Season Name (e.g. Summer Holiday):");

                            if (startDate && endDate && rate && !isNaN(Number(rate))) {
                              const newRate = {
                                id: Math.random().toString(36).substr(2, 9),
                                startDate,
                                endDate,
                                rate: currency === 'USD' ? Number(rate) * (exchangeRate || 1) : Number(rate),
                                name: name || 'Special Event'
                              };
                              const updatedSeasonal = [...(editingRateConfig.seasonalRates || []), newRate];
                              setEditingRateConfig({ ...editingRateConfig, seasonalRates: updatedSeasonal });
                            }
                          }}
                          className="text-[10px] font-bold text-emerald-500 hover:text-emerald-400 uppercase flex items-center gap-1"
                        >
                          <Plus size={12} /> Add Season
                        </button>
                      </div>

                      <div className="space-y-2">
                        {(editingRateConfig.seasonalRates || []).length === 0 ? (
                          <div className="text-[10px] text-zinc-600 text-center py-2 italic">No seasonal rates defined</div>
                        ) : (
                          editingRateConfig.seasonalRates.map((s: any) => (
                            <div key={s.id} className="bg-zinc-900 border border-zinc-800 p-2 rounded flex items-center justify-between group">
                              <div className="flex items-center gap-3">
                                <div className="p-1 px-2 bg-emerald-500/10 text-emerald-500 rounded text-[10px] font-bold">
                                  {formatCurrency(s.rate, currency, exchangeRate)}
                                </div>
                                <div>
                                  <div className="text-[10px] font-bold text-zinc-100">{s.name}</div>
                                  <div className="text-[9px] text-zinc-500 font-medium">
                                    {safeFormatDate(s.startDate, 'MMM dd')} - {safeFormatDate(s.endDate, 'MMM dd, yyyy')}
                                  </div>
                                </div>
                              </div>
                              <button 
                                type="button"
                                onClick={() => {
                                  const updated = editingRateConfig.seasonalRates.filter((r: any) => r.id !== s.id);
                                  setEditingRateConfig({ ...editingRateConfig, seasonalRates: updated });
                                }}
                                className="p-1 text-zinc-600 hover:text-red-500 opacity-0 group-hover:opacity-100 transition-all"
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}

                  <button 
                    type="submit" 
                    className="w-full bg-emerald-500 text-black font-bold py-3 rounded-xl hover:bg-emerald-400 transition-all active:scale-95 shadow-lg shadow-emerald-500/20"
                  >
                    {editingRateConfig ? 'Update Rate Configuration' : 'Create Rate Configuration'}
                  </button>
                </form>
              </div>

              <div className="space-y-6">
                <h4 className="text-sm font-bold text-zinc-400 uppercase tracking-wider flex items-center gap-2">
                  <LayoutGrid size={14} className="text-zinc-500" />
                  Active Rate Rules
                </h4>
                <div className="space-y-4">
                  {rateConfigs.length === 0 ? (
                    <div className="text-center py-12 bg-zinc-950/30 rounded-2xl border border-zinc-800/50 border-dashed">
                      <Tag size={32} className="mx-auto text-zinc-700 mb-3" />
                      <p className="text-zinc-500 text-sm">No rate rules configured yet</p>
                    </div>
                  ) : (
                    <>
                      {rateConfigs.slice((ratePage - 1) * ratePageSize, ratePage * ratePageSize).map(c => {
                        const type = roomTypes.find(t => t.id === c.roomTypeId);
                        return (
                          <div key={c.id} className="bg-zinc-950 border border-zinc-800 p-5 rounded-2xl flex items-center justify-between group hover:border-emerald-500/30 transition-colors">
                            <div className="flex-1">
                              <div className="flex items-center gap-2 mb-2">
                                <span className="font-black text-zinc-50 uppercase tracking-tighter text-lg">{type?.name || 'Unknown Type'}</span>
                                <span className="px-1.5 py-0.5 bg-zinc-800 text-zinc-500 rounded text-[8px] font-bold uppercase">Rate Rule</span>
                              </div>
                              
                              <div className="grid grid-cols-3 gap-4">
                                <div>
                                  <div className="text-[8px] font-bold text-zinc-500 uppercase mb-0.5">Base Rate</div>
                                  <div className="text-sm font-bold text-emerald-500">{formatCurrency(c.baseRate, currency, exchangeRate)}</div>
                                </div>
                                {c.weekendRate > 0 && (
                                  <div>
                                    <div className="text-[8px] font-bold text-zinc-500 uppercase mb-0.5">Weekend</div>
                                    <div className="text-sm font-bold text-amber-500">{formatCurrency(c.weekendRate, currency, exchangeRate)}</div>
                                  </div>
                                )}
                                {c.weekdayRate > 0 && (
                                  <div>
                                    <div className="text-[8px] font-bold text-zinc-500 uppercase mb-0.5">Weekday</div>
                                    <div className="text-sm font-bold text-blue-500">{formatCurrency(c.weekdayRate, currency, exchangeRate)}</div>
                                  </div>
                                )}
                              </div>

                              {c.seasonalRates && c.seasonalRates.length > 0 && (
                                <div className="mt-3 pt-3 border-t border-zinc-800 flex flex-wrap gap-2">
                                  <span className="text-[8px] font-bold text-zinc-600 uppercase w-full mb-1">Has {c.seasonalRates.length} Seasonal Rules</span>
                                  {c.seasonalRates.slice(0, 2).map((s: any) => (
                                    <div key={s.id} className="flex items-center gap-1.5 bg-emerald-500/5 px-2 py-1 rounded text-[9px] border border-emerald-500/10">
                                      <span className="text-emerald-500 font-bold">{s.name}:</span>
                                      <span className="text-zinc-400 font-medium">{formatCurrency(s.rate, currency, exchangeRate)}</span>
                                    </div>
                                  ))}
                                  {c.seasonalRates.length > 2 && <span className="text-[9px] text-zinc-600">+{c.seasonalRates.length - 2} more</span>}
                                </div>
                              )}
                            </div>
                            <div className="flex flex-col gap-2 opacity-0 group-hover:opacity-100 transition-all pl-4">
                              <button 
                                onClick={() => setEditingRateConfig(c)}
                                className="p-2 text-zinc-400 hover:text-emerald-500 hover:bg-emerald-500/10 rounded-lg transition-all"
                                title="Edit Configuration"
                              >
                                <Edit2 size={18} />
                              </button>
                              {(profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                                <button 
                                  onClick={async () => {
                                    if (!hotel?.id || !confirm('Permanently delete this rate rule?')) return;
                                    try {
                                      await database.safeDelete(doc(db, 'hotels', hotel.id, 'rate_configurations', c.id), {
                                        hotelId: hotel.id,
                                        module: 'Rooms',
                                        action: 'DELETE_RATE_RULE',
                                        details: `Deleted rate rule for room type ${type?.name || c.roomTypeId}`
                                      });
                                      toast.success('Rate rule deleted');
                                    } catch (err) {
                                      handleFirestoreError(err, OperationType.DELETE, `hotels/${hotel.id}/rate_configurations/${c.id}`);
                                    }
                                  }}
                                  className="p-2 text-zinc-600 hover:text-red-500 hover:bg-red-500/10 rounded-lg transition-all"
                                  title="Delete Rule"
                                >
                                  <Trash2 size={18} />
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                      {rateConfigs.length > ratePageSize && (
                        <Pagination
                          compact
                          currentPage={ratePage}
                          totalItems={rateConfigs.length}
                          pageSize={ratePageSize}
                          onPageChange={setRatePage}
                          onPageSizeChange={setRatePageSize}
                          pageSizeOptions={[6, 12, 24]}
                          itemLabel="rules"
                          className="rounded-xl border border-zinc-800"
                        />
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {isManagingConsumptionRules && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-zinc-900 border border-zinc-800 p-8 rounded-2xl w-full max-w-4xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="flex items-center justify-between mb-6">
              <h3 className="text-xl font-bold text-zinc-50">Inventory Sync Rules</h3>
              <button onClick={() => setIsManagingConsumptionRules(false)} className="text-zinc-500 hover:text-zinc-50">
                <XCircle size={24} />
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-8 overflow-y-auto">
              <div className="space-y-6">
                <h4 className="text-sm font-bold text-zinc-400 uppercase tracking-wider">New Consumption Rule</h4>
                <form onSubmit={async (e) => {
                  e.preventDefault();
                  const formData = new FormData(e.currentTarget);
                  const roomTypeId = formData.get('roomTypeId') as string;
                  const itemId = formData.get('itemId') as string;
                  const quantity = Number(formData.get('quantity'));
                  const trigger = formData.get('trigger') as any;

                  if (!hotel?.id) return;
                  try {
                    await database.safeAdd(collection(db, 'hotels', hotel.id, 'inventory_consumption_rules'), {
                      roomTypeId: roomTypeId === 'all' ? null : roomTypeId,
                      itemId,
                      quantity,
                      trigger,
                      timestamp: new Date().toISOString()
                    }, {
                      hotelId: hotel.id,
                      module: 'Rooms',
                      action: 'ADD_CONSUMPTION_RULE',
                      details: `Added consumption rule for item ${inventoryItems.find(i => i.id === itemId)?.name || itemId} on ${trigger}`
                    });
                    toast.success('Consumption rule added');
                    e.currentTarget.reset();
                  } catch (err) {
                    toast.error('Failed to add rule');
                  }
                }} className="space-y-4">
                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Room Type</label>
                    <select name="roomTypeId" className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none">
                      <option value="all">All Room Types</option>
                      {roomTypes.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Inventory Item</label>
                    <select name="itemId" required className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none">
                      {inventoryItems.map(i => <option key={i.id} value={i.id}>{i.name} ({i.quantity} {i.unit})</option>)}
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Quantity</label>
                      <input name="quantity" type="number" step="0.01" required className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none" />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Trigger</label>
                      <select name="trigger" required className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none">
                        <option value="check_in">Check-in</option>
                        <option value="check_out">Check-out</option>
                        <option value="daily_cleaning">Daily Cleaning</option>
                        <option value="deep_cleaning">Deep Cleaning</option>
                      </select>
                    </div>
                  </div>
                  <button type="submit" className="w-full bg-emerald-500 text-black font-bold py-2 rounded-lg hover:bg-emerald-400 transition-all active:scale-95">
                    Add Sync Rule
                  </button>
                </form>
              </div>
              <div className="space-y-6">
                <h4 className="text-sm font-bold text-zinc-400 uppercase tracking-wider">Active Rules</h4>
                <div className="space-y-3">
                  {consumptionRules.slice((rulePage - 1) * rulePageSize, rulePage * rulePageSize).map(r => (
                    <div key={r.id} className="bg-zinc-950 border border-zinc-800 p-4 rounded-xl flex items-center justify-between">
                      <div>
                        <div className="font-bold text-zinc-50">{inventoryItems.find(i => i.id === r.itemId)?.name}</div>
                        <div className="text-xs text-zinc-500">{r.quantity} units on {r.trigger.replace('_', ' ')}</div>
                        <div className="text-[10px] text-zinc-600 mt-1">
                          Applies to: {r.roomTypeId ? roomTypes.find(t => t.id === r.roomTypeId)?.name : 'All Rooms'}
                        </div>
                      </div>
                      {(profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                        <button 
                          onClick={async () => {
                            if (!hotel?.id) return;
                            try {
                              await database.safeDelete(doc(db, 'hotels', hotel.id, 'inventory_consumption_rules', r.id), {
                                hotelId: hotel.id,
                                module: 'Rooms',
                                action: 'DELETE_CONSUMPTION_RULE',
                                details: `Deleted consumption rule for item ${inventoryItems.find(i => i.id === r.itemId)?.name || r.itemId}`
                              });
                            } catch (err) {
                              handleFirestoreError(err, OperationType.DELETE, `hotels/${hotel.id}/inventory_consumption_rules/${r.id}`);
                            }
                          }}
                          className="p-2 text-zinc-500 hover:text-red-500 transition-colors"
                        >
                          <Trash2 size={18} />
                        </button>
                      )}
                    </div>
                  ))}
                  {consumptionRules.length > rulePageSize && (
                    <Pagination
                      compact
                      currentPage={rulePage}
                      totalItems={consumptionRules.length}
                      pageSize={rulePageSize}
                      onPageChange={setRulePage}
                      onPageSizeChange={setRulePageSize}
                      pageSizeOptions={[6, 12, 24]}
                      itemLabel="rules"
                      className="rounded-xl border border-zinc-800"
                    />
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {isManagingTypes && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-zinc-900 border border-zinc-800 p-8 rounded-2xl w-full max-w-4xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="flex items-center justify-between mb-6">
              <h3 className="text-xl font-bold text-zinc-50">Manage Room Types</h3>
              <button onClick={() => setIsManagingTypes(false)} className="text-zinc-500 hover:text-zinc-50">
                <XCircle size={24} />
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-8 overflow-y-auto">
              <div className="space-y-6">
                <h4 className="text-sm font-bold text-zinc-400 uppercase tracking-wider">{editingRoomType ? 'Edit Type' : 'Add New Type'}</h4>
                <form onSubmit={addRoomType} className="space-y-4">
                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Type Name</label>
                    <input 
                      required
                      type="text" 
                      placeholder="e.g. Executive Suite"
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                      value={newRoomType.name}
                      onChange={(e) => setNewRoomType({ ...newRoomType, name: e.target.value })}
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Total Capacity</label>
                      <input 
                        type="number" 
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                        value={newRoomType.capacity}
                        onChange={(e) => setNewRoomType({ ...newRoomType, capacity: Number(e.target.value) })}
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Adults</label>
                      <input 
                        type="number" 
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                        value={newRoomType.capacityAdults}
                        onChange={(e) => setNewRoomType({ ...newRoomType, capacityAdults: Number(e.target.value) })}
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Children</label>
                      <input 
                        type="number" 
                        className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                        value={newRoomType.capacityChildren}
                        onChange={(e) => setNewRoomType({ ...newRoomType, capacityChildren: Number(e.target.value) })}
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Base Price</label>
                    <input 
                      type="number" 
                      min="0"
                      step="0.01"
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none"
                      value={newRoomType.basePrice}
                      onChange={(e) => setNewRoomType({ ...newRoomType, basePrice: Number(e.target.value) })}
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Amenities</label>
                    <div className="grid grid-cols-3 gap-2 mt-1">
                      {amenitiesOptions.map(amenity => (
                        <button
                          key={amenity}
                          type="button"
                          onClick={() => {
                            setNewRoomType(prev => ({
                              ...prev,
                              amenities: prev.amenities.includes(amenity)
                                ? prev.amenities.filter(a => a !== amenity)
                                : [...prev.amenities, amenity]
                            }));
                          }}
                          className={cn(
                            "px-2 py-1 rounded text-[10px] font-bold border transition-all",
                            newRoomType.amenities.includes(amenity)
                              ? "bg-emerald-500/10 border-emerald-500 text-emerald-500"
                              : "bg-zinc-950 border-zinc-800 text-zinc-500"
                          )}
                        >
                          {amenity}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-zinc-500 uppercase mb-1">Description</label>
                    <textarea 
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-4 py-2 text-zinc-50 focus:border-emerald-500 outline-none resize-none h-20"
                      value={newRoomType.description}
                      onChange={(e) => setNewRoomType({ ...newRoomType, description: e.target.value })}
                    />
                  </div>
                  <div className="flex gap-2">
                    {editingRoomType && (
                      <button 
                        type="button"
                        onClick={() => {
                          setEditingRoomType(null);
                          setNewRoomType({
                            name: '',
                            description: '',
                            basePrice: 0,
                            capacity: 2,
                            capacityAdults: 2,
                            capacityChildren: 0,
                            amenities: [],
                          });
                        }}
                        className="flex-1 bg-zinc-800 text-zinc-50 font-bold py-2 rounded-lg hover:bg-zinc-700 transition-all active:scale-95"
                      >
                        Cancel
                      </button>
                    )}
                    <button 
                      type="submit"
                      className="flex-1 bg-emerald-500 text-black font-bold py-2 rounded-lg hover:bg-emerald-400 transition-all active:scale-95"
                    >
                      {editingRoomType ? 'Update Type' : 'Add Type'}
                    </button>
                  </div>
                </form>
              </div>

              <div className="space-y-6">
                <h4 className="text-sm font-bold text-zinc-400 uppercase tracking-wider">Existing Types</h4>
                <div className="space-y-3">
                  {roomTypes.slice((typePage - 1) * typePageSize, typePage * typePageSize).map(type => (
                    <div key={type.id} className="bg-zinc-950 border border-zinc-800 p-4 rounded-xl flex items-center justify-between group">
                      <div>
                        <div className="font-bold text-zinc-50 flex items-center gap-2">
                          {type.name}
                          {type.description && (
                            <div className="group/info relative">
                              <Info size={12} className="text-zinc-500 cursor-help" />
                              <div className="absolute left-0 bottom-full mb-2 w-64 p-3 bg-zinc-900 border border-zinc-800 rounded-xl shadow-2xl opacity-0 group-hover/info:opacity-100 pointer-events-none transition-opacity z-50">
                                <p className="text-[10px] text-zinc-400 normal-case font-normal leading-relaxed">
                                  {type.description}
                                </p>
                              </div>
                            </div>
                          )}
                        </div>
                        <div className="text-xs text-zinc-500">{type.capacity} Pax • {formatCurrency(type.basePrice, currency, exchangeRate)}</div>
                        {type.amenities && type.amenities.length > 0 && (
                          <div className="flex flex-wrap gap-1 mt-1">
                            {type.amenities.map(a => (
                              <span key={a} className="text-[8px] px-1 bg-zinc-900 text-zinc-500 rounded border border-zinc-800">{a}</span>
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="flex gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                        <button 
                          onClick={() => {
                            setEditingRoomType(type);
                            setNewRoomType({
                              name: type.name,
                              description: type.description || '',
                              basePrice: type.basePrice,
                              capacity: type.capacity,
                              capacityAdults: type.capacityAdults || 2,
                              capacityChildren: type.capacityChildren || 0,
                              amenities: type.amenities || [],
                            });
                          }}
                          className="p-2 text-zinc-400 hover:text-emerald-500 transition-colors"
                        >
                          <Edit2 size={18} />
                        </button>
                        {(profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                          <button 
                            onClick={() => setShowConfirmDelete(type.id)}
                            className="p-2 text-zinc-400 hover:text-red-500 transition-colors"
                          >
                            <Trash2 size={18} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                  {roomTypes.length > typePageSize && (
                    <Pagination
                      compact
                      currentPage={typePage}
                      totalItems={roomTypes.length}
                      pageSize={typePageSize}
                      onPageChange={setTypePage}
                      onPageSizeChange={setTypePageSize}
                      pageSizeOptions={[6, 12, 24]}
                      itemLabel="types"
                      className="rounded-xl border border-zinc-800"
                    />
                  )}
                  {roomTypes.length === 0 && (
                    <div className="text-center py-8 text-zinc-600 border border-dashed border-zinc-800 rounded-xl">
                      No custom room types defined yet.
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        isOpen={!!showConfirmDelete}
        title="Delete Room Type"
        message="Are you sure you want to delete this room type? This action cannot be undone."
        onConfirm={() => showConfirmDelete && deleteRoomType(showConfirmDelete)}
        onCancel={() => setShowConfirmDelete(null)}
        type="danger"
        confirmText="Delete"
      />

      <ConfirmModal
        isOpen={!!showConfirmDeleteRoom}
        title="Delete Room"
        message="Are you sure you want to delete this room? This action cannot be undone."
        onConfirm={() => showConfirmDeleteRoom && deleteRoom(showConfirmDeleteRoom)}
        onCancel={() => setShowConfirmDeleteRoom(null)}
        type="danger"
        confirmText="Delete"
      />

      {view === 'grid' ? (
        <div className="space-y-4">
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-8 gap-2.5 sm:gap-4">
          {filteredRooms.length === 0 ? (
            <div className="col-span-full py-20 text-center text-zinc-500 bg-zinc-900/50 border border-dashed border-zinc-800 rounded-2xl">
              <Bed size={48} className="mx-auto text-zinc-700 mb-4" />
              <p>No rooms found matching your filters</p>
            </div>
          ) : (
            filteredRooms.slice((roomPage - 1) * roomPageSize, roomPage * roomPageSize).map((room) => {
              const resInfo = getRoomDetailedReservationInfo(room, reservations, blockings, undefined, hotel);
              const displayStatus = resInfo.displayStatus;
              return (
                <motion.div
                  layout
                  key={room.id}
                  onClick={() => toggleRoomSelection(room.id)}
                  className={cn(
                    "aspect-square min-h-[140px] rounded-xl border-2 p-3 sm:p-4 flex flex-col justify-between transition-all group relative overflow-hidden cursor-pointer",
                    displayStatus ? statusColors[displayStatus] : 'border-zinc-800 text-zinc-500 bg-zinc-800/5',
                    selectedRooms.includes(room.id) && "ring-2 ring-emerald-500 ring-offset-4 ring-offset-zinc-950 scale-[0.98]"
                  )}
                >
                  {selectedRooms.includes(room.id) && (
                    <div className="absolute top-2 right-2 bg-emerald-500 text-black rounded-full p-0.5 z-10">
                      <CheckCircle2 size={12} />
                    </div>
                  )}
                  <div className="flex justify-between items-start">
                    <div className="flex flex-col">
                      <span className="text-lg sm:text-xl font-bold font-mono tracking-tight">{room.roomNumber}</span>
                      <span className="text-[10px] font-bold uppercase tracking-wider opacity-60 truncate max-w-[80px] sm:max-w-[100px]">{room.type}</span>
                    </div>
                      <div className="opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity flex flex-col gap-1 items-end">
                        <div className="flex gap-1">
                          {hasPermission(profile, 'edit_rooms', customRoles) && (
                            <button 
                              onClick={(e) => { e.stopPropagation(); setEditingRoom(room); }} 
                              className="p-1.5 bg-zinc-900/80 dark:bg-white/10 hover:bg-zinc-800 dark:hover:bg-white/20 rounded-lg transition-colors border border-zinc-700 dark:border-white/5 text-zinc-100"
                              title="Edit Room Details"
                            >
                              <Edit2 size={12} />
                            </button>
                          )}
                          {hasPermission(profile, 'block_rooms', customRoles) && (
                            <button 
                              onClick={(e) => { 
                                e.stopPropagation(); 
                                setSelectedRoomForBlocking(room.id);
                                setIsManagingBlockings(true);
                              }} 
                              className="p-1.5 bg-zinc-900/80 dark:bg-white/10 hover:bg-zinc-800 dark:hover:bg-white/20 rounded-lg transition-colors text-amber-600 dark:text-amber-400 border border-zinc-700 dark:border-white/5"
                              title="Block Room / Maintenance"
                            >
                              <Wrench size={12} />
                            </button>
                          )}
                          {canManageRoomRestaurantPosting(profile, customRoles) && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setRestaurantPostingRoomModal(room);
                              }}
                              className={cn(
                                "p-1.5 rounded-lg transition-colors border",
                                isRoomRestaurantPostingBlocked(room)
                                  ? "bg-red-500/20 text-red-400 border-red-500/40 hover:bg-red-500/30"
                                  : "bg-zinc-900/80 dark:bg-white/10 hover:bg-zinc-800 dark:hover:bg-white/20 text-zinc-200 border-zinc-700 dark:border-white/5"
                              )}
                              title={isRoomRestaurantPostingBlocked(room) ? "Unblock Restaurant Posting" : "Block Restaurant Posting"}
                            >
                              <UtensilsCrossed size={12} />
                            </button>
                          )}
                        </div>
                        
                        {canChangeRoomStatus && (
                          <div className="flex flex-wrap gap-1 mt-1 justify-end">
                            {(['clean', 'dirty', 'maintenance'] as const).map(s => (
                              <button
                                key={s}
                                onClick={(e) => { e.stopPropagation(); updateStatus(room.id, s); }}
                                className={cn(
                                  "px-1.5 py-0.5 rounded text-[8px] font-bold uppercase tracking-tighter transition-all border",
                                  room.status === s
                                    ? "bg-zinc-900 dark:bg-white/20 border-zinc-700 dark:border-white/20 text-zinc-50 shadow-xs"
                                    : "bg-zinc-900/40 dark:bg-white/5 border-transparent opacity-60 hover:opacity-100"
                                )}
                                title={`Set room to ${s}`}
                              >
                                {s[0]}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                  </div>
                  
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <div className={cn(
                          "px-2 py-0.5 rounded text-[8px] font-bold uppercase tracking-widest border shadow-sm",
                          displayStatus === 'clean' ? "bg-emerald-500/15 dark:bg-emerald-500/20 border-emerald-500/30 text-emerald-700 dark:text-emerald-400" :
                          displayStatus === 'dirty' ? "bg-red-500/15 dark:bg-red-500/20 border-red-500/30 text-red-700 dark:text-red-400" :
                          displayStatus === 'maintenance' ? "bg-amber-500/15 dark:bg-amber-500/20 border-amber-500/30 text-amber-700 dark:text-amber-400" :
                          displayStatus === 'occupied' ? "bg-blue-500/15 dark:bg-blue-500/20 border-blue-500/30 text-blue-700 dark:text-blue-400" :
                          displayStatus === 'reserved' ? "bg-indigo-500/15 dark:bg-indigo-500/20 border-indigo-500/30 text-indigo-700 dark:text-indigo-300" :
                          "bg-zinc-800 border-zinc-700 text-zinc-300 dark:text-zinc-400"
                        )}>
                          {displayStatus.replace('_', ' ')}
                        </div>
                        {isRoomBlocked(room.id) && (
                          <div className="bg-red-500 text-white rounded px-1.5 py-0.5 text-[8px] font-black tracking-tighter flex items-center gap-1 shadow-lg animate-pulse" title="Room IS BLOCKED FOR MAINTENANCE">
                            <AlertCircle size={8} /> BLOCKED
                          </div>
                        )}
                        {isRoomRestaurantPostingBlocked(room) && (
                          <div
                            className="bg-red-500/20 text-red-300 border border-red-500/40 rounded px-1.5 py-0.5 text-[8px] font-black tracking-tighter flex items-center gap-1"
                            title={room.restaurantPostingRestriction ? `Restaurant Posting Blocked by ${room.restaurantPostingRestriction.updatedByName}: ${room.restaurantPostingRestriction.reason}` : 'Restaurant Posting Blocked'}
                          >
                            <UtensilsCrossed size={8} /> NO REST. POST
                          </div>
                        )}
                      </div>
                      <div className="text-[10px] font-bold opacity-75">{room.capacity} Pax</div>
                    </div>

                    {/* Prominently display reservation dates & next availability when room has a reservation */}
                    {resInfo.isReserved && (
                      <div className="bg-indigo-500/10 dark:bg-indigo-950/70 border border-indigo-500/30 rounded-lg p-2 text-left space-y-1">
                        <div className="flex items-center justify-between text-[10px]">
                          <span className="font-bold text-indigo-700 dark:text-indigo-400 uppercase tracking-wider flex items-center gap-1">
                            <Calendar size={10} className="text-indigo-700 dark:text-indigo-400 shrink-0" />
                            Reserved
                          </span>
                          {resInfo.guestName && (
                            <span className="text-[9px] text-zinc-200 dark:text-zinc-300 font-semibold truncate max-w-[80px]" title={resInfo.guestName}>
                              {resInfo.guestName}
                            </span>
                          )}
                        </div>
                        <div className="text-[9px] text-zinc-100 dark:text-zinc-200 font-mono">
                          {resInfo.reservationDates}
                        </div>
                        <div className="pt-1 border-t border-indigo-500/20 flex items-center justify-between text-[9px]">
                          <span className="text-zinc-400">Next Available:</span>
                          <span className="text-emerald-700 dark:text-emerald-400 font-bold font-mono">{resInfo.nextAvailableDate}</span>
                        </div>
                      </div>
                    )}

                    {/* If occupied, show next available date */}
                    {resInfo.isOccupied && (
                      <div className="bg-blue-500/10 dark:bg-blue-950/50 border border-blue-500/30 rounded-lg p-1.5 text-left space-y-0.5">
                        <div className="flex items-center justify-between text-[9px]">
                          <span className="text-zinc-400">Next Available:</span>
                          <span className="text-emerald-700 dark:text-emerald-400 font-bold font-mono">{resInfo.nextAvailableDate}</span>
                        </div>
                      </div>
                    )}

                {room.amenities && room.amenities.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1">
                    {(room.amenities || []).slice(0, 3).map(a => (
                      <span key={a} className="text-[7px] px-1 bg-zinc-900/70 dark:bg-white/5 rounded border border-zinc-700/60 dark:border-white/10 opacity-80">{a}</span>
                    ))}
                    {room.amenities.length > 3 && <span className="text-[7px] opacity-60">+{room.amenities.length - 3}</span>}
                  </div>
                )}

                {room.notes && (
                  <div className="bg-zinc-900/75 dark:bg-black/20 p-2 rounded-lg border border-zinc-700/60 dark:border-white/5">
                    <div className="flex items-center gap-1 text-[8px] font-bold uppercase tracking-wider opacity-70 mb-0.5">
                      <FileText size={8} />
                      Notes
                    </div>
                    <p className="text-[9px] leading-tight line-clamp-2 opacity-90 italic">
                      {room.notes}
                    </p>
                  </div>
                )}
              </div>
            </motion.div>
          );
        })
      )}
    </div>
          {filteredRooms.length > 0 && (
            <Pagination
              currentPage={roomPage}
              totalItems={filteredRooms.length}
              pageSize={roomPageSize}
              onPageChange={setRoomPage}
              onPageSizeChange={setRoomPageSize}
              pageSizeOptions={[16, 24, 48, 96]}
              itemLabel="rooms"
              className="rounded-2xl border border-zinc-800"
            />
          )}
        </div>
      ) : view === 'list' ? (
        <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
          <table className="w-full text-left">
            <thead>
              <tr className="text-[10px] text-zinc-500 uppercase font-bold tracking-wider border-b border-zinc-800">
                <th className="px-6 py-4">
                  <input 
                    type="checkbox" 
                    className="rounded border-zinc-800 bg-zinc-950 text-emerald-500 focus:ring-emerald-500"
                    checked={selectedRooms.length === filteredRooms.length && filteredRooms.length > 0}
                    onChange={selectAllRooms}
                  />
                </th>
                <th className="px-6 py-4">Room</th>
                <th className="px-6 py-4">Type</th>
                <th className="px-6 py-4 text-right">Price</th>
                <th className="px-6 py-4">Status</th>
                <th className="px-6 py-4">Assigned Staff</th>
                <th className="px-6 py-4">Floor</th>
                <th className="px-6 py-4">Capacity</th>
                <th className="px-6 py-4">Amenities</th>
                <th className="px-6 py-4">Notes</th>
                <th className="px-6 py-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {filteredRooms.slice((roomPage - 1) * roomPageSize, roomPage * roomPageSize).map((room) => {
                const resInfo = getRoomDetailedReservationInfo(room, reservations, blockings, undefined, hotel);
                const displayStatus = resInfo.displayStatus;
              return (
                <tr key={room.id} className="hover:bg-zinc-800/50 transition-colors group">
                  <td className="px-6 py-4">
                    <input 
                      type="checkbox" 
                      className="rounded border-zinc-800 bg-zinc-950 text-emerald-500 focus:ring-emerald-500"
                      checked={selectedRooms.includes(room.id)}
                      onChange={() => toggleRoomSelection(room.id)}
                    />
                  </td>
                  <td className="px-6 py-4 font-bold text-zinc-50">{room.roomNumber}</td>
                  <td className="px-6 py-4 text-zinc-400 text-sm">{room.type}</td>
                  <td className="px-6 py-4 text-right text-zinc-50 font-medium">{formatCurrency(room.price, currency, exchangeRate)}</td>
                  <td className="px-6 py-4">
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-2">
                        {canChangeRoomStatus ? (
                          <select 
                            value={displayStatus}
                            onChange={(e) => updateStatus(room.id, e.target.value as any)}
                            className={cn(
                              "px-2 py-1 rounded text-[10px] font-bold uppercase tracking-wider border bg-transparent focus:outline-none cursor-pointer",
                              statusColors[displayStatus] || 'border-zinc-800 text-zinc-400'
                            )}
                          >
                            <option value="clean" className="bg-zinc-900">Clean</option>
                            <option value="dirty" className="bg-zinc-900">Dirty</option>
                            <option value="occupied" className="bg-zinc-900">Occupied</option>
                            <option value="maintenance" className="bg-zinc-900">Maintenance</option>
                            <option value="out_of_service" className="bg-zinc-900">Out of Service</option>
                            <option value="reserved" className="bg-zinc-900">Reserved</option>
                          </select>
                        ) : (
                          <div 
                            className={cn(
                              "px-2.5 py-1 rounded text-[10px] font-bold uppercase tracking-wider border flex items-center gap-1.5 cursor-not-allowed opacity-90",
                              statusColors[displayStatus] || 'border-zinc-800 text-zinc-400'
                            )} 
                            title="Permission required: Hotel admin must grant 'Change Room Status' permission"
                          >
                            <Lock size={10} className="opacity-70" />
                            {displayStatus.replace('_', ' ')}
                          </div>
                        )}
                        {isRoomBlocked(room.id) && (
                          <div className="bg-red-500/10 text-red-500 border border-red-500/30 rounded px-1.5 py-0.5 text-[8px] font-bold flex items-center gap-1">
                            <XCircle size={8} /> BLOCKED
                          </div>
                        )}
                        {isRoomRestaurantPostingBlocked(room) && (
                          <div
                            className="bg-red-500/10 text-red-400 border border-red-500/30 rounded px-1.5 py-0.5 text-[8px] font-bold flex items-center gap-1"
                            title={room.restaurantPostingRestriction ? `Restaurant Posting Blocked by ${room.restaurantPostingRestriction.updatedByName}: ${room.restaurantPostingRestriction.reason}` : 'Restaurant Posting Blocked'}
                          >
                            <UtensilsCrossed size={8} /> NO REST. POST
                          </div>
                        )}
                      </div>

                      {/* Display reservation dates and next date of availability */}
                      {resInfo.isReserved && (
                        <div className="text-[10px] space-y-0.5 max-w-[210px]">
                          <div className="text-indigo-400 font-mono font-medium flex items-center gap-1">
                            <Calendar size={10} className="shrink-0" />
                            <span className="truncate">Dates: {resInfo.reservationDates}</span>
                          </div>
                          <div className="text-emerald-400 font-mono font-semibold text-[9px] flex items-center gap-1">
                            <CheckCircle2 size={10} className="shrink-0" />
                            <span>Next Available: {resInfo.nextAvailableDate}</span>
                          </div>
                        </div>
                      )}

                      {resInfo.isOccupied && (
                        <div className="text-[9px] text-zinc-400 font-mono flex items-center gap-1">
                          <span>Next Available:</span>
                          <span className="text-emerald-400 font-bold">{resInfo.nextAvailableDate}</span>
                        </div>
                      )}
                    </div>
                  </td>
                  <td className="px-6 py-4">
                    {room.assignedTo ? (
                      <div className="flex items-center gap-2">
                        <div className="w-6 h-6 bg-zinc-800 rounded-full flex items-center justify-center text-[10px] text-zinc-400 font-bold">
                          {(staff.find(s => s.uid === room.assignedTo)?.displayName || staff.find(s => s.uid === room.assignedTo)?.email || '?')[0].toUpperCase()}
                        </div>
                        <span className="text-xs text-zinc-400">
                          {staff.find(s => s.uid === room.assignedTo)?.displayName || staff.find(s => s.uid === room.assignedTo)?.email}
                        </span>
                      </div>
                    ) : (
                      <span className="text-xs text-zinc-600 italic">Unassigned</span>
                    )}
                  </td>
                  <td className="px-6 py-4 text-zinc-400 text-sm">{room.floor}</td>
                  <td className="px-6 py-4 text-zinc-400 text-sm">{room.capacity} Pax</td>
                  <td className="px-6 py-4">
                    <div className="flex flex-wrap gap-1">
                      {(room.amenities || []).map(a => (
                        <span key={a} className="text-[8px] px-1 bg-zinc-800 text-zinc-500 rounded border border-zinc-700">{a}</span>
                      ))}
                    </div>
                  </td>
                  <td className="px-6 py-4">
                    <div className="text-xs text-zinc-500 max-w-[150px] truncate" title={room.notes}>
                      {room.notes || '-'}
                    </div>
                  </td>
                  <td className="px-6 py-4 text-right">
                    <div className="flex items-center justify-end gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                      {hasPermission(profile, 'edit_rooms', customRoles) && (
                        <button onClick={() => setEditingRoom(room)} className="p-1 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded" title="Edit Room"><Edit2 size={16} /></button>
                      )}
                      {hasPermission(profile, 'block_rooms', customRoles) && (
                        <button 
                          onClick={() => {
                            setSelectedRoomForBlocking(room.id);
                            setIsManagingBlockings(true);
                          }} 
                          className="p-1 text-amber-500 hover:bg-amber-500/10 rounded" 
                          title="Block Room"
                        >
                          <XCircle size={16} />
                        </button>
                      )}
                      {canManageRoomRestaurantPosting(profile, customRoles) && (
                        <button
                          onClick={() => setRestaurantPostingRoomModal(room)}
                          className={cn(
                            "p-1 rounded",
                            isRoomRestaurantPostingBlocked(room)
                              ? "text-red-400 bg-red-500/10 hover:bg-red-500/20"
                              : "text-zinc-400 hover:text-amber-400 hover:bg-amber-500/10"
                          )}
                          title={isRoomRestaurantPostingBlocked(room) ? "Unblock Restaurant Posting" : "Block Restaurant Posting"}
                        >
                          <UtensilsCrossed size={16} />
                        </button>
                      )}
                      {(hasPermission(profile, 'delete_rooms', customRoles) || profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin') && (
                        <button onClick={() => setShowConfirmDeleteRoom(room.id)} className="p-1 text-zinc-500 hover:text-red-500 hover:bg-red-500/10 rounded" title="Delete Room"><Trash2 size={16} /></button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
            </tbody>
          </table>
          <Pagination
            currentPage={roomPage}
            totalItems={filteredRooms.length}
            pageSize={roomPageSize}
            onPageChange={setRoomPage}
            onPageSizeChange={setRoomPageSize}
            pageSizeOptions={[16, 24, 48, 96]}
            itemLabel="rooms"
          />
        </div>
      ) : (
        <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden flex flex-col">
          <div className="p-4 border-b border-zinc-800 flex items-center justify-between bg-zinc-900/50">
            <div className="flex items-center gap-4">
              <button 
                onClick={() => setCalendarStartDate(subDays(calendarStartDate, 7))}
                className="p-2 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-lg transition-all"
              >
                <ChevronLeft size={20} />
              </button>
              <h3 className="text-sm font-bold text-zinc-50 uppercase tracking-widest">
                {format(calendarStartDate, 'MMMM yyyy')}
              </h3>
              <button 
                onClick={() => setCalendarStartDate(addDays(calendarStartDate, 7))}
                className="p-2 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 rounded-lg transition-all"
              >
                <ChevronRight size={20} />
              </button>
            </div>
            <button 
              onClick={() => setCalendarStartDate(startOfDay(new Date()))}
              className="text-xs font-bold text-emerald-500 hover:text-emerald-400 transition-colors"
            >
              Today
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr>
                  <th className="sticky left-0 z-20 bg-zinc-900 border-r border-b border-zinc-800 p-4 text-left min-w-[150px]">
                    <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Room</span>
                  </th>
                  {eachDayOfInterval({
                    start: calendarStartDate,
                    end: addDays(calendarStartDate, 13)
                  }).map(day => (
                    <th key={day.toISOString()} className={cn(
                      "border-b border-r border-zinc-800 p-2 min-w-[80px] text-center",
                      isSameDay(day, new Date()) ? "bg-emerald-500/5" : "bg-zinc-900/30"
                    )}>
                      <div className="text-[10px] font-bold text-zinc-500 uppercase">{format(day, 'EEE')}</div>
                      <div className={cn(
                        "text-sm font-bold",
                        isSameDay(day, new Date()) ? "text-emerald-500" : "text-zinc-50"
                      )}>{format(day, 'dd')}</div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filteredRooms.slice((roomPage - 1) * roomPageSize, roomPage * roomPageSize).map(room => (
                  <tr key={room.id} className="group">
                    <td className="sticky left-0 z-10 bg-zinc-900 border-r border-b border-zinc-800 p-4 font-bold text-zinc-50 group-hover:bg-zinc-800 transition-colors">
                      <div className="flex flex-col">
                        <span>{room.roomNumber}</span>
                        <span className="text-[8px] text-zinc-500 font-normal uppercase tracking-tighter">{room.type}</span>
                      </div>
                    </td>
                    {eachDayOfInterval({
                      start: calendarStartDate,
                      end: addDays(calendarStartDate, 13)
                    }).map(day => {
                      const reservation = reservations.find(res => 
                        res.roomId === room.id && 
                        res.status !== 'cancelled' &&
                        res.status !== 'no_show' &&
                        isWithinInterval(day, {
                          start: startOfDay(parseISO(res.checkIn)),
                          end: subDays(startOfDay(parseISO(res.checkOut)), 1)
                        })
                      );

                      const checkoutToday = reservations.find(res =>
                        res.roomId === room.id &&
                        res.status !== 'cancelled' &&
                        res.status !== 'no_show' &&
                        isSameDay(day, parseISO(res.checkOut))
                      );

                      const checkinToday = reservations.find(res =>
                        res.roomId === room.id &&
                        res.status !== 'cancelled' &&
                        res.status !== 'no_show' &&
                        isSameDay(day, parseISO(res.checkIn))
                      );

                      const blocked = isRoomBlocked(room.id, day);

                      return (
                        <td key={day.toISOString()} className={cn(
                          "border-r border-b border-zinc-800 p-1 min-w-[80px] h-16 relative group/cell transition-colors",
                          isSameDay(day, new Date()) ? "bg-emerald-500/5" : "bg-zinc-950/20",
                          !reservation && room.status === 'dirty' && "bg-red-500/5",
                          !reservation && room.status === 'maintenance' && "bg-amber-500/5",
                          blocked && "bg-zinc-950"
                        )}>
                          {blocked ? (
                            <div className="absolute inset-1 rounded-md bg-zinc-900 border border-zinc-800 flex flex-col items-center justify-center gap-1">
                              <Wrench size={10} className="text-amber-500" />
                              <span className="text-[6px] font-black uppercase text-zinc-500">Blocked</span>
                            </div>
                          ) : reservation ? (() => {
                            const tileTaxDisplay = computeReservationTaxAwareDisplay(
                              reservation,
                              hotelWithCatalog,
                              ledgerEntries.filter(e => e.reservationId === reservation.id),
                              { taxVisibilityField: 'showOnFolio' }
                            );
                            return (
                            <button 
                              onClick={() => {
                                setSelectedReservation(reservation);
                                setShowQuickActionMenu(true);
                              }}
                              className={cn(
                                "absolute inset-1 rounded-md p-1 text-[8px] font-bold overflow-hidden shadow-lg border text-left transition-all hover:scale-[1.02] active:scale-95 z-10",
                                reservation.status === 'checked_in' ? "bg-blue-500/20 border-blue-500/30 text-blue-400" : "bg-emerald-500/20 border-emerald-500/30 text-emerald-400"
                              )}
                              title={`${reservation.guestName} (${safeFormatDate(reservation.checkIn, 'MMM dd')} - ${safeFormatDate(reservation.checkOut, 'MMM dd')}) • Stay: ${formatCurrency(tileTaxDisplay.netStayCharges, currency, exchangeRate)} • Bal: ${formatCurrency(tileTaxDisplay.balance, currency, exchangeRate)}`}
                            >
                              <div className="truncate">{reservation.guestName}</div>
                              <div className="opacity-60 flex items-center justify-between">
                                <span>{reservation.status.replace('_', ' ')}</span>
                                {reservation.status === 'checked_in' && <div className="w-1 h-1 rounded-full bg-blue-400 animate-pulse" />}
                              </div>
                            </button>
                            );
                          })() : checkoutToday ? (() => {
                            const checkoutTileTax = computeReservationTaxAwareDisplay(
                              checkoutToday,
                              hotelWithCatalog,
                              ledgerEntries.filter(e => e.reservationId === checkoutToday.id),
                              { taxVisibilityField: 'showOnFolio' }
                            );
                            return (
                            <button
                              onClick={() => {
                                setSelectedReservation(checkoutToday);
                                setShowQuickActionMenu(true);
                              }}
                              title={`Out: ${checkoutToday.guestName} • Stay: ${formatCurrency(checkoutTileTax.netStayCharges, currency, exchangeRate)} • Bal: ${formatCurrency(checkoutTileTax.balance, currency, exchangeRate)}`}
                              className="absolute inset-x-1 top-1 h-1/2 bg-zinc-800/50 border border-zinc-700 rounded-t-md p-1 text-[6px] font-bold text-zinc-500 overflow-hidden hover:bg-zinc-700 transition-colors z-10"
                            >
                              <div className="truncate">Out: {checkoutToday.guestName}</div>
                            </button>
                            );
                          })() : (
                            <div className="w-full h-full flex items-center justify-center opacity-0 group-hover/cell:opacity-100 transition-opacity">
                              <Plus size={14} className="text-zinc-700" />
                            </div>
                          )}
                          
                          {/* If someone is checking in today and it's not already occupied by a stay night */}
                          {!reservation && checkinToday && !checkoutToday && (
                            <div className="absolute inset-x-1 bottom-1 h-1/2 bg-emerald-500/5 border border-emerald-500/10 rounded-b-md p-1 flex items-end">
                              <span className="text-[6px] font-bold text-emerald-500/50 uppercase">In: {checkinToday.guestName}</span>
                            </div>
                          )}

                          {!reservation && !checkoutToday && isSameDay(day, new Date()) && (
                            <div className={cn(
                              "absolute top-1 right-1 w-1.5 h-1.5 rounded-full",
                              room.status === 'clean' ? "bg-emerald-500" :
                              room.status === 'dirty' ? "bg-red-500" :
                              room.status === 'maintenance' ? "bg-amber-500" : "bg-zinc-500"
                            )} title={`Room is ${room.status}`} />
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="p-4 bg-zinc-900/50 border-t border-zinc-800 flex items-center gap-6">
            <div className="flex items-center gap-2">
              <div className="w-3 h-3 rounded bg-emerald-500/20 border border-emerald-500/30"></div>
              <span className="text-[10px] font-bold text-zinc-500 uppercase">Confirmed</span>
            </div>
            <div className="flex items-center gap-2">
              <div className="w-3 h-3 rounded bg-blue-500/20 border border-blue-500/30"></div>
              <span className="text-[10px] font-bold text-zinc-500 uppercase">In-House</span>
            </div>
            <div className="flex items-center gap-2">
              <div className="w-3 h-3 rounded bg-zinc-950/20 border border-zinc-800"></div>
              <span className="text-[10px] font-bold text-zinc-500 uppercase">Available</span>
            </div>
          </div>
          <Pagination
            currentPage={roomPage}
            totalItems={filteredRooms.length}
            pageSize={roomPageSize}
            onPageChange={setRoomPage}
            onPageSizeChange={setRoomPageSize}
            pageSizeOptions={[16, 24, 48, 96]}
            itemLabel="rooms"
          />
        </div>
      )}

      {/* Quick Action Menu */}
      <AnimatePresence>
        {showQuickActionMenu && selectedReservation && (
          <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-sm overflow-hidden shadow-2xl"
            >
              <div className="p-6 border-b border-zinc-800 flex items-center justify-between bg-zinc-900/50">
                <div>
                  <h2 className="text-lg font-bold text-zinc-50">{selectedReservation.guestName}</h2>
                  <p className="text-xs text-zinc-500 uppercase tracking-widest font-bold">Room {selectedReservation.roomNumber}</p>
                </div>
                <button 
                  onClick={() => setShowQuickActionMenu(false)}
                  className="p-2 text-zinc-500 hover:text-zinc-50 hover:bg-zinc-800 rounded-xl transition-all"
                >
                  <X size={20} />
                </button>
              </div>

              <div className="p-6 space-y-3">
                <div className="grid grid-cols-2 gap-3 mb-2">
                  <div className="bg-zinc-950 p-3 rounded-2xl border border-zinc-800">
                    <div className="text-[10px] text-zinc-500 font-bold uppercase tracking-wider mb-1">Check-In</div>
                    <div className="text-xs font-bold text-zinc-50">{safeFormatDate(selectedReservation.checkIn, 'MMM dd, yyyy')}</div>
                  </div>
                  <div className="bg-zinc-950 p-3 rounded-2xl border border-zinc-800">
                    <div className="text-[10px] text-zinc-500 font-bold uppercase tracking-wider mb-1">Check-Out</div>
                    <div className="text-xs font-bold text-zinc-50">{safeFormatDate(selectedReservation.checkOut, 'MMM dd, yyyy')}</div>
                  </div>
                </div>

                {(() => {
                  const quickTaxDisplay = computeReservationTaxAwareDisplay(
                    selectedReservation,
                    hotelWithCatalog,
                    ledgerEntries.filter(e => e.reservationId === selectedReservation.id),
                    { taxVisibilityField: 'showOnFolio' }
                  );
                  return (
                    <div className="grid grid-cols-2 gap-3 mb-4">
                      <div className="bg-zinc-950 p-3 rounded-2xl border border-zinc-800">
                        <div className="text-[10px] text-zinc-500 font-bold uppercase tracking-wider mb-1">Stay Total</div>
                        <div className="text-xs font-bold text-zinc-50">
                          {formatCurrency(quickTaxDisplay.netStayCharges, currency, exchangeRate)}
                        </div>
                        {quickTaxDisplay.taxTotal > 0.01 && (
                          <div className="text-[9px] text-zinc-500 mt-0.5">
                            {quickTaxDisplay.exclusiveTaxTotal > 0.01
                              ? `Incl. ${formatCurrency(quickTaxDisplay.exclusiveTaxTotal, currency, exchangeRate)} Excl. Tax`
                              : `Includes ${formatCurrency(quickTaxDisplay.inclusiveTaxTotal, currency, exchangeRate)} Tax`}
                          </div>
                        )}
                      </div>
                      <div className="bg-zinc-950 p-3 rounded-2xl border border-zinc-800">
                        <div className="text-[10px] text-zinc-500 font-bold uppercase tracking-wider mb-1">
                          {quickTaxDisplay.balance < -0.01 ? 'Credit Balance' : 'Balance Due'}
                        </div>
                        <div className={cn(
                          "text-xs font-bold",
                          quickTaxDisplay.balance > 0.01 ? "text-red-400" : quickTaxDisplay.balance < -0.01 ? "text-blue-400" : "text-emerald-400"
                        )}>
                          {formatCurrency(Math.abs(quickTaxDisplay.balance), currency, exchangeRate)}
                        </div>
                      </div>
                    </div>
                  );
                })()}

                {selectedReservation.status === 'pending' && (
                  <button 
                    onClick={() => updateReservationStatus(selectedReservation, 'checked_in')}
                    className="w-full flex items-center gap-3 bg-emerald-500 hover:bg-emerald-600 text-zinc-50 p-4 rounded-2xl font-bold transition-all active:scale-95"
                  >
                    <LogIn size={20} />
                    Check-In Guest
                  </button>
                )}

                {selectedReservation.status === 'checked_in' && (() => {
                  const selectedLedger = ledgerEntries.filter(e => e.reservationId === selectedReservation.id);
                  const policy = canCheckout(
                    hotelWithCatalog,
                    profile,
                    selectedReservation,
                    selectedLedger,
                    customRoles
                  );
                  const pendingReconcileOnly = !policy.allowed && isCheckoutBlockedOnlyByPendingReconciliation(
                    policy,
                    hotelWithCatalog,
                    profile,
                    selectedReservation,
                    selectedLedger,
                    customRoles
                  );
                  const isBlocked = !policy.allowed && !pendingReconcileOnly;
                  return (
                    <button 
                      onClick={() => !isBlocked && setCheckoutPreviewRes(selectedReservation)}
                      className={cn(
                        "w-full flex items-center gap-3 p-4 rounded-2xl font-bold transition-all active:scale-95",
                        isBlocked 
                          ? "bg-zinc-800 text-zinc-500 cursor-not-allowed opacity-60" 
                          : "bg-blue-500 hover:bg-blue-600 text-zinc-50"
                      )}
                      title={isBlocked ? (policy.message || "Checkout Blocked") : pendingReconcileOnly ? "Check-Out Guest (Reconciles folio balance & verifies Audit Gate)" : "Check-Out Guest"}
                      disabled={isBlocked}
                    >
                      {isBlocked ? <Lock size={20} /> : <LogOut size={20} />}
                      {isBlocked ? "Checkout Blocked" : "Check-Out Guest"}
                    </button>
                  );
                })()}

                <div className="grid grid-cols-2 gap-3">
                  <button 
                    onClick={() => {
                      setShowFolio(true);
                      setShowQuickActionMenu(false);
                    }}
                    className="flex items-center justify-center gap-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-50 p-3 rounded-2xl text-xs font-bold transition-all active:scale-95"
                  >
                    <FileText size={16} />
                    View Folio
                  </button>
                  <button 
                    onClick={() => setShowQuickActionMenu(false)}
                    className="flex items-center justify-center gap-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-50 p-3 rounded-2xl text-xs font-bold transition-all active:scale-95"
                  >
                    <Info size={16} />
                    Details
                  </button>
                </div>

                {(selectedReservation.status === 'pending' || selectedReservation.status === 'no_show') && (
                  <button 
                    onClick={() => updateReservationStatus(selectedReservation, 'cancelled')}
                    className="w-full flex items-center justify-center gap-2 text-red-500 hover:bg-red-500/10 p-3 rounded-2xl text-xs font-bold transition-all"
                  >
                    <XCircle size={16} />
                    Cancel Reservation
                  </button>
                )}
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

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

      {/* Edit Room Modal */}
      <AnimatePresence>
        {editingRoom && (
          <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-lg overflow-hidden shadow-2xl"
            >
              <div className="p-6 border-b border-zinc-800 flex items-center justify-between bg-zinc-900/50">
                <div>
                  <h2 className="text-xl font-bold text-zinc-50">Room {editingRoom.roomNumber}</h2>
                  <p className="text-xs text-zinc-500 uppercase tracking-widest font-bold">Edit Room Details</p>
                </div>
                <button 
                  onClick={() => setEditingRoom(null)}
                  className="p-2 text-zinc-500 hover:text-zinc-50 hover:bg-zinc-800 rounded-xl transition-all"
                >
                  <X size={20} />
                </button>
              </div>

              <form onSubmit={updateRoom} className="p-6 space-y-6">
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Room Number</label>
                    <input
                      type="text"
                      required
                      value={editingRoom.roomNumber}
                      onChange={(e) => setEditingRoom({ ...editingRoom, roomNumber: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Status</label>
                    <select
                      value={editingRoom.status}
                      onChange={(e) => setEditingRoom({ ...editingRoom, status: e.target.value as any })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    >
                      <option value="clean">Clean</option>
                      <option value="dirty">Dirty</option>
                      <option value="occupied">Occupied</option>
                      <option value="maintenance">Maintenance</option>
                      <option value="vacant">Vacant</option>
                      <option value="out_of_service">Out of Service</option>
                    </select>
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Amenities</label>
                  <div className="grid grid-cols-3 gap-2 mt-1">
                    {amenitiesOptions.map(amenity => (
                      <button
                        key={amenity}
                        type="button"
                        onClick={() => {
                          const currentAmenities = editingRoom.amenities || [];
                          const newAmenities = currentAmenities.includes(amenity)
                            ? currentAmenities.filter(a => a !== amenity)
                            : [...currentAmenities, amenity];
                          setEditingRoom({ ...editingRoom, amenities: newAmenities });
                        }}
                        className={cn(
                          "px-2 py-1 rounded text-[10px] font-bold border transition-all",
                          (editingRoom.amenities || []).includes(amenity)
                            ? "bg-emerald-500/10 border-emerald-500 text-emerald-500"
                            : "bg-zinc-950 border-zinc-800 text-zinc-500"
                        )}
                      >
                        {amenity}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Room Notes (Staff Only)</label>
                  <textarea
                    value={editingRoom.notes || ''}
                    onChange={(e) => setEditingRoom({ ...editingRoom, notes: e.target.value })}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-3 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50 h-32 resize-none"
                    placeholder="Add notes about repairs, special requests, or room condition..."
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Floor</label>
                    <input
                      type="text"
                      value={editingRoom.floor}
                      onChange={(e) => setEditingRoom({ ...editingRoom, floor: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Price per Night</label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={editingRoom.price}
                      onChange={(e) => setEditingRoom({ ...editingRoom, price: Number(e.target.value) })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-sm text-zinc-50 focus:outline-none focus:border-emerald-500/50"
                    />
                  </div>
                </div>

                <div className="flex gap-3 pt-6">
                  <button
                    type="button"
                    onClick={() => setEditingRoom(null)}
                    className="flex-1 px-6 py-3 bg-zinc-800 hover:bg-zinc-700 text-zinc-50 rounded-xl font-bold transition-all active:scale-95"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      if (!hotel?.id || !editingRoom) return;
                      try {
                        setIsSaving(true);
                        await database.safeSet(doc(db, 'hotels', hotel.id, 'rooms', editingRoom.id), {
                          ...editingRoom,
                          updatedAt: new Date().toISOString()
                        }, {
                          hotelId: hotel.id,
                          module: 'Rooms',
                          action: 'UPDATE_ROOM',
                          details: `Updated room ${editingRoom.roomNumber} from modal`
                        });
                        toast.success('Room updated successfully');
                        setEditingRoom(null);
                      } catch (err) {
                        handleFirestoreError(err, OperationType.WRITE, `hotels/${hotel.id}/rooms/${editingRoom.id}`);
                        toast.error('Failed to update room');
                      } finally {
                        setIsSaving(false);
                      }
                    }}
                    className="flex-1 px-6 py-3 bg-emerald-500 hover:bg-emerald-600 text-black rounded-xl font-bold transition-all active:scale-95"
                  >
                    Save Changes
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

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
                  <div className="text-right">
                    <p className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">Scheduled Checkout</p>
                    <p className="text-sm font-bold text-zinc-200 mt-1">{checkoutPreviewRes.checkOut}</p>
                    <p className="text-xs text-zinc-500 mt-0.5">{checkoutPreviewRes.checkOutTime || hotel?.defaultCheckOutTime || '12:00'}</p>
                  </div>
                </div>

                {/* Rates breakdown */}
                <div className="space-y-3">
                  <h4 className="text-xs font-black uppercase tracking-widest text-zinc-500">Stay Cost Breakdown</h4>
                  
                  {/* Standard Rates */}
                  <div className="flex items-center justify-between p-3 bg-zinc-950 border border-zinc-800 rounded-lg">
                    <div className="space-y-0.5">
                      <p className="text-xs font-bold text-zinc-50">Standard Room Rate</p>
                      <p className="text-[10px] text-zinc-500">{preview.originalNights} night{preview.originalNights > 1 ? 's' : ''} at {formatCurrency(preview.nightlyRate, currency, exchangeRate)}/night</p>
                    </div>
                    <p className="text-sm font-bold text-zinc-50">{formatCurrency(preview.originalNights * preview.nightlyRate, currency, exchangeRate)}</p>
                  </div>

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

      {showAvailableRooms && (
        <AvailableRoomsModal
          isOpen={showAvailableRooms}
          onClose={() => setShowAvailableRooms(false)}
          rooms={rooms}
          reservations={reservations}
          roomBlockings={blockings}
          roomTypes={roomTypes}
          hotel={hotel}
          currency={currency}
          exchangeRate={exchangeRate}
          initialCheckIn={format(new Date(), 'yyyy-MM-dd')}
          initialCheckOut={format(addDays(new Date(), 1), 'yyyy-MM-dd')}
          onSelectRoom={(room, checkIn, checkOut) => {
            setShowAvailableRooms(false);
            navigate(`/front-desk?action=book&roomId=${room.id}&checkIn=${checkIn}&checkOut=${checkOut}`);
          }}
        />
      )}

      {restaurantPostingRoomModal && hotel?.id && (
        <RestaurantPostingControlModal
          isOpen={true}
          onClose={() => setRestaurantPostingRoomModal(null)}
          room={rooms.find(r => r.id === restaurantPostingRoomModal.id) || restaurantPostingRoomModal}
          hotelId={hotel.id}
          profile={profile}
          customRoles={customRoles}
        />
      )}
    </div>
  );
}
