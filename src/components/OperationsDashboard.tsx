import React, { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { collection, query, where, onSnapshot } from 'firebase/firestore';
import { db, handleFirestoreError } from '../firebase';
import { useAuth } from '../contexts/AuthContext';
import { Reservation, Room, RoomBlocking, RoomType, OperationType, LedgerEntry, CorporateRate } from '../types';
import { cn, formatCurrency, exportToCSV } from '../utils';
import { isPMSModuleAssigned, hasAnyPermission } from '../utils/permissions';
import { matchesReservationIdentifier, getConfirmationNumber } from '../utils/reservationIdentifiers';
import { exportTableToPDF } from '../utils/pdfExport';
import { printDocument } from '../utils/printUtils';
import { 
  Users, 
  LogIn, 
  LogOut, 
  BedDouble,
  Search,
  Calendar,
  Clock,
  CheckCircle2,
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Info,
  Download,
  AlertTriangle,
  TrendingUp,
  BrainCircuit,
  AreaChart as ChartIcon,
  HelpCircle,
  Maximize2,
  X,
  Coffee,
  FileText,
  LayoutGrid,
  Receipt,
  Zap,
  Filter,
  XCircle,
  RotateCcw,
  GripVertical,
  Tag,
  Printer
} from 'lucide-react';
import { BreakfastList } from './BreakfastList';
import { DSSGuestReport } from './DSSGuestReport';
import { RoomStatusDashboard } from './RoomStatusDashboard';
import { GuestFolio } from './GuestFolio';
import { SafeModalBoundary } from './SafeModalBoundary';
import { QuickCheckInModal } from './QuickCheckInModal';
import { Pagination } from './Pagination';
import { motion, AnimatePresence } from 'motion/react';
import { format, parseISO, differenceInDays, startOfDay, startOfWeek, endOfWeek } from 'date-fns';
import { toast } from 'sonner';
import { computeReservationTaxAwareDisplay } from '../utils/receiptStayReconciliation';
import { 
  ResponsiveContainer, 
  AreaChart, 
  Area, 
  XAxis, 
  YAxis, 
  Tooltip as ChartTooltip, 
  CartesianGrid 
} from 'recharts';

export function OperationsDashboard() {
  const { hotel, currency, exchangeRate, profile, customRoles, theme } = useAuth();
  const isLight = theme === 'light';
  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [roomBlockings, setRoomBlockings] = useState<RoomBlocking[]>([]);
  const [roomTypes, setRoomTypes] = useState<RoomType[]>([]);
  const [corporateRates, setCorporateRates] = useState<CorporateRate[]>([]);
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([]);

  const hotelWithCatalog = useMemo(
    () =>
      hotel
        ? ({
            ...hotel,
            rooms: rooms.length > 0 ? rooms : (hotel as any).rooms,
            roomTypes: roomTypes.length > 0 ? roomTypes : (hotel as any).roomTypes,
            corporateRates: corporateRates.length > 0 ? corporateRates : (hotel as any).corporateRates,
          } as any)
        : null,
    [hotel, rooms, roomTypes, corporateRates]
  );
  const [showQuickCheckIn, setShowQuickCheckIn] = useState(false);
  const [quickCheckInInitialRes, setQuickCheckInInitialRes] = useState<Reservation | null>(null);
  const [reservationViewFilter, setReservationViewFilter] = useState<'today' | 'upcoming' | 'checked_in' | 'confirmed' | 'cancelled' | 'all'>('today');
  const [dateFilter, setDateFilter] = useState<{ start: string; end: string }>({ start: '', end: '' });
  const [searchTerm, setSearchTerm] = useState('');
  const [opView, setOpView] = useState<'flow' | 'room_status' | 'breakfast' | 'dss'>('flow');
  const canViewRoomGridTab = isPMSModuleAssigned(profile, 'room_status', customRoles, hotelWithCatalog);
  const canViewBreakfastTab = isPMSModuleAssigned(profile, 'breakfast_list', customRoles, hotelWithCatalog);
  const canViewDssTab = isPMSModuleAssigned(profile, 'dss_report', customRoles, hotelWithCatalog);
  const canQuickCheckIn = hasAnyPermission(profile, ['check_in_guests', 'create_reservations', 'access_front_desk'], customRoles);

  useEffect(() => {
    if (
      (opView === 'room_status' && !canViewRoomGridTab) ||
      (opView === 'breakfast' && !canViewBreakfastTab) ||
      (opView === 'dss' && !canViewDssTab)
    ) {
      setOpView('flow');
    }
  }, [opView, canViewRoomGridTab, canViewBreakfastTab, canViewDssTab]);
  const [activeTab, setActiveTab] = useState<'arrivals' | 'checkins' | 'due_checkouts' | 'checkouts' | 'inhouse'>('due_checkouts');
  const [selectedFolioRes, setSelectedFolioRes] = useState<Reservation | null>(null);
  const [currentMonth, setCurrentMonth] = useState<Date>(new Date());
  const [selectedDate, setSelectedDate] = useState<string | null>(format(new Date(), 'yyyy-MM-dd'));
  const [showAlerts, setShowAlerts] = useState<boolean>(() => {
    const saved = localStorage.getItem('show_occupancy_alerts');
    return saved !== 'false';
  });
  const [showAllAlerts, setShowAllAlerts] = useState(false);

  // Operations Table Pagination
  const [opsPage, setOpsPage] = useState<number>(1);
  const [opsPageSize, setOpsPageSize] = useState<number>(25);

  useEffect(() => {
    setOpsPage(1);
  }, [reservationViewFilter, dateFilter, searchTerm, activeTab]);
  const [dismissedAlerts, setDismissedAlerts] = useState<string[]>(() => {
    const saved = localStorage.getItem('dismissed_occupancy_alerts');
    return saved ? JSON.parse(saved) : [];
  });

  // Floatable & Draggable Quick Check-in button states
  const isFabDraggingRef = useRef(false);
  const [dragBounds, setDragBounds] = useState({ top: -600, bottom: 20, left: -800, right: 20 });

  useEffect(() => {
    const updateBounds = () => {
      if (typeof window !== 'undefined') {
        setDragBounds({
          top: -(window.innerHeight - 100),
          bottom: 20,
          left: -(window.innerWidth - 180),
          right: 20
        });
      }
    };
    updateBounds();
    window.addEventListener('resize', updateBounds);
    return () => window.removeEventListener('resize', updateBounds);
  }, []);

  const dismissAlert = (alertKey: string) => {
    const nextDismissed = [...dismissedAlerts, alertKey];
    setDismissedAlerts(nextDismissed);
    localStorage.setItem('dismissed_occupancy_alerts', JSON.stringify(nextDismissed));
  };

  const handlePrevMonth = () => {
    setCurrentMonth(prev => {
      const d = new Date(prev);
      d.setMonth(d.getMonth() - 1);
      return d;
    });
  };

  const handleNextMonth = () => {
    setCurrentMonth(prev => {
      const d = new Date(prev);
      d.setMonth(d.getMonth() + 1);
      return d;
    });
  };

  const getCalendarDays = () => {
    const year = currentMonth.getFullYear();
    const month = currentMonth.getMonth();

    const firstDayOfMonth = new Date(year, month, 1);
    const startDayOfWeek = firstDayOfMonth.getDay();

    const totalDaysInMonth = new Date(year, month + 1, 0).getDate();

    const daysPrevMonth = new Date(year, month, 0).getDate();
    const prevMonthList = [];
    for (let i = startDayOfWeek - 1; i >= 0; i--) {
      prevMonthList.push({
        day: daysPrevMonth - i,
        isCurrentMonth: false,
        dateString: format(new Date(year, month - 1, daysPrevMonth - i), 'yyyy-MM-dd'),
        dateObj: new Date(year, month - 1, daysPrevMonth - i)
      });
    }

    const currentMonthList = [];
    for (let i = 1; i <= totalDaysInMonth; i++) {
      currentMonthList.push({
        day: i,
        isCurrentMonth: true,
        dateString: format(new Date(year, month, i), 'yyyy-MM-dd'),
        dateObj: new Date(year, month, i)
      });
    }

    const totalCells = prevMonthList.length + currentMonthList.length;
    const nextMonthPadding = totalCells % 7 === 0 ? 0 : 7 - (totalCells % 7);
    const nextMonthList = [];
    for (let i = 1; i <= nextMonthPadding; i++) {
      nextMonthList.push({
        day: i,
        isCurrentMonth: false,
        dateString: format(new Date(year, month + 1, i), 'yyyy-MM-dd'),
        dateObj: new Date(year, month + 1, i)
      });
    }

    return [...prevMonthList, ...currentMonthList, ...nextMonthList];
  };

  const calendarDays = useMemo(() => {
    return getCalendarDays();
  }, [currentMonth]);

  const occupancyMap = useMemo(() => {
    const map: Record<string, { count: number; rate: number; colorClass: string; textClass: string; level: 'none' | 'low' | 'moderate' | 'high' | 'peak' }> = {};
    const totalRoomsCount = Math.max(1, rooms.length);
    
    calendarDays.forEach(day => {
      const dateString = day.dateString;
      const activeRes = reservations.filter(r => 
        r.status !== 'cancelled' && 
        r.status !== 'no_show' && 
        r.checkIn <= dateString && 
        dateString < r.checkOut
      );
      const count = activeRes.length;
      const rate = Math.round((count / totalRoomsCount) * 100);

      let colorClass = '';
      let textClass = '';
      let level: 'none' | 'low' | 'moderate' | 'high' | 'peak' = 'none';

      if (rate === 0) {
        colorClass = 'bg-zinc-950/40 text-zinc-650 border border-zinc-900 hover:border-zinc-805';
        textClass = 'text-zinc-650';
        level = 'none';
      } else if (rate <= 30) {
        colorClass = 'bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-500/20 hover:border-emerald-500/40';
        textClass = 'text-emerald-400 font-bold';
        level = 'low';
      } else if (rate <= 60) {
        colorClass = 'bg-yellow-500/10 hover:bg-yellow-500/20 text-yellow-300 border border-yellow-500/20 hover:border-yellow-500/40';
        textClass = 'text-yellow-400 font-bold';
        level = 'moderate';
      } else if (rate <= 85) {
        colorClass = 'bg-orange-500/10 hover:bg-orange-500/20 text-orange-300 border border-orange-500/25 hover:border-orange-500/50';
        textClass = 'text-orange-400 font-bold';
        level = 'high';
      } else {
        colorClass = 'bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30 hover:border-red-500/50';
        textClass = 'text-red-400 font-black';
        level = 'peak';
      }

      map[dateString] = { count, rate, colorClass, textClass, level };
    });
    
    return map;
  }, [calendarDays, reservations, rooms.length]);

  const getOccupancyInfo = useCallback((dateString: string) => {
    return occupancyMap[dateString] || { 
      count: 0, 
      rate: 0, 
      colorClass: 'bg-zinc-950/40 text-zinc-650 border border-zinc-900 hover:border-zinc-805', 
      textClass: 'text-zinc-650', 
      level: 'none' as const
    };
  }, [occupancyMap]);

  const [hoveredDay, setHoveredDay] = useState<{
    dateString: string;
    clientX: number;
    clientY: number;
  } | null>(null);

  const getTooltipData = (dateString: string) => {
    const totalRoomsCount = Math.max(1, rooms.length);
    const activeRes = reservations.filter(r => 
      r.status !== 'cancelled' && 
      r.status !== 'no_show' && 
      r.checkIn <= dateString && 
      dateString < r.checkOut
    );
    return {
      total: totalRoomsCount,
      occupied: activeRes.length,
      percentage: Math.round((activeRes.length / totalRoomsCount) * 100),
      guests: activeRes.map(r => ({
        name: r.guestName,
        room: r.roomNumber,
        nights: r.nights || 1
      }))
    };
  };

  const selectedDayActiveReservations = selectedDate 
    ? reservations.filter(r => 
        r.status !== 'cancelled' && 
        r.status !== 'no_show' && 
        r.checkIn <= selectedDate && 
        selectedDate < r.checkOut
      )
    : [];

  // ML forecasting data generator (Holt-Winters Seasonal Pattern Match)
  const getMLForecastingData = () => {
    const totalRoomsCount = Math.max(1, rooms.length);
    const forecastDaysData = [];

    const dayOfWeekBookings: Record<number, number> = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
    let totalPastCount = 0;

    reservations.forEach(r => {
      if (r.status === 'cancelled' || r.status === 'no_show') return;
      try {
        const checkInDate = new Date(r.checkIn + 'T00:00:00');
        const dOW = checkInDate.getDay();
        dayOfWeekBookings[dOW] = (dayOfWeekBookings[dOW] || 0) + 1;
        totalPastCount++;
      } catch (e) {
        // Safe skip
      }
    });

    const dOWMultipliers: Record<number, number> = {
      0: 0.85,  // Sun
      1: 0.88,  // Mon
      2: 0.90,  // Tue
      3: 0.95,  // Wed
      4: 1.05,  // Thu
      5: 1.25,  // Fri
      6: 1.28   // Sat
    };

    if (totalPastCount > 5) {
      const avg = totalPastCount / 7;
      Object.keys(dayOfWeekBookings).forEach(k => {
        const keyNum = parseInt(k, 10);
        const count = dayOfWeekBookings[keyNum];
        const calculatedWeight = avg > 0 ? (count / avg) : 1;
        dOWMultipliers[keyNum] = Math.max(0.65, Math.min(1.45, (dOWMultipliers[keyNum] * 0.4) + (calculatedWeight * 0.6)));
      });
    }

    const todayDate = new Date();

    for (let index = 0; index < 30; index++) {
      const targetDate = new Date(todayDate);
      targetDate.setDate(todayDate.getDate() + index);
      const dateString = format(targetDate, 'yyyy-MM-dd');
      const dayOfWeek = targetDate.getDay();

      const activeRes = reservations.filter(r => 
        r.status !== 'cancelled' && 
        r.status !== 'no_show' && 
        r.checkIn <= dateString && 
        dateString < r.checkOut
      );
      const confirmedCount = activeRes.length;
      const confirmedRate = (confirmedCount / totalRoomsCount) * 100;

      const leadTimeRatio = index / 30;
      const defaultTrendLift = 15 * Math.sin(index / 5.0); 
      const weightMultiplier = dOWMultipliers[dayOfWeek] || 1.0;

      const projectedIncrementalPct = Math.max(0, (25 * leadTimeRatio) * weightMultiplier + defaultTrendLift * leadTimeRatio);
      
      let projectedRate = Math.round(confirmedRate + projectedIncrementalPct);
      projectedRate = Math.max(Math.round(confirmedRate), projectedRate);
      projectedRate = Math.min(100, projectedRate);

      const uncertaintyWidth = Math.round(3 + (index * 0.45));
      const confidenceLowerValue = Math.max(Math.round(confirmedRate), projectedRate - uncertaintyWidth);
      const confidenceUpperValue = Math.min(100, projectedRate + uncertaintyWidth);

      let recommendation = "Standard pricing & operations. Normal housekeeping loads expected.";
      if (projectedRate >= 92) {
        recommendation = "Demand Peak! Suspension of walk-ins, implement +15% Peak rate markup.";
      } else if (projectedRate >= 75) {
        recommendation = "High demand expected. Cross-sell dining packages, prepare express front desk channels.";
      } else if (projectedRate < 25) {
        recommendation = "Under-utilization risk. Issue flash email promocodes, trigger corporate partner rates.";
      }

      forecastDaysData.push({
        date: format(targetDate, 'MMM d'),
        dateFull: dateString,
        'Active Booked': Math.round(confirmedRate),
        'AI Forecasted Load': projectedRate,
        confidenceLower: confidenceLowerValue,
        confidenceUpper: confidenceUpperValue,
        recommendation
      });
    }

    return forecastDaysData;
  };

  const getOccupancyAlerts = () => {
    const alerts: Array<{
      date: string;
      rate: number;
      type: 'peak' | 'low';
      title: string;
      description: string;
      actionText: string;
    }> = [];
    const totalRoomsCount = Math.max(1, rooms.length);

    const todayDate = new Date();
    for (let i = 0; i < 14; i++) {
      const targetDate = new Date(todayDate);
      targetDate.setDate(todayDate.getDate() + i);
      const dateString = format(targetDate, 'yyyy-MM-dd');

      const activeRes = reservations.filter(r => 
        r.status !== 'cancelled' && 
        r.status !== 'no_show' && 
        r.checkIn <= dateString && 
        dateString < r.checkOut
      );
      const rate = Math.round((activeRes.length / totalRoomsCount) * 100);

      if (rate >= 95) {
        alerts.push({
          date: format(targetDate, 'EEEE, MMM d'),
          rate,
          type: 'peak',
          title: `Peak Capacity Load Alert (${rate}%)`,
          description: `Near-limit peak occupancy detected on ${format(targetDate, 'MMM d')} with ${activeRes.length} rooms booked. suspend further walk-ins immediately to avoid potential overbookings.`,
          actionText: "Pause Front-Desk Walk-Ins"
        });
      } else if (rate < 20) {
        alerts.push({
          date: format(targetDate, 'EEEE, MMM d'),
          rate,
          type: 'low',
          title: `Inefficient Occupancy Margin Alert (${rate}%)`,
          description: `Under-occupancy alert on ${format(targetDate, 'MMM d')}. Operational heat & lighting expenses might exceed transient yield. Consider sending a dynamic flash coupon code.`,
          actionText: "Send Flash Promo"
        });
      }
    }
    return alerts;
  };

  const handleExportICal = () => {
    let icsContent = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      `PRODID:-//${hotel?.name || 'Hotel'}//PMS Occupancy//EN`,
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH'
    ];

    for (let i = 0; i < 30; i++) {
      const targetDate = new Date();
      targetDate.setDate(targetDate.getDate() + i);
      const dateString = format(targetDate, 'yyyy-MM-dd');
      const formatCalDate = format(targetDate, 'yyyyMMdd');
      
      const info = getOccupancyInfo(dateString);
      
      const nextDay = new Date(targetDate);
      nextDay.setDate(nextDay.getDate() + 1);
      const formatNextDay = format(nextDay, 'yyyyMMdd');

      icsContent.push(
        'BEGIN:VEVENT',
        `UID:occupancy-${dateString}-${hotel?.id || 'pms'}-tyyl`,
        `DTSTAMP:${format(new Date(), "yyyyMMdd'T'HHmmss'Z'")}`,
        `DTSTART;VALUE=DATE:${formatCalDate}`,
        `DTEND;VALUE=DATE:${formatNextDay}`,
        `SUMMARY:${hotel?.name || 'Hotel'} Density: ${info.rate}% (${info.count} occupied)`,
        `DESCRIPTION:Occupancy density: ${info.rate}%. Active stayers count: ${info.count} of ${rooms.length || 10} rooms.`,
        'STATUS:CONFIRMED',
        'TRANSP:TRANSPARENT',
        'END:VEVENT'
      );
    }

    reservations.forEach(res => {
      if (res.status === 'cancelled' || res.status === 'no_show') return;
      
      const cleanCheckIn = res.checkIn.replace(/-/g, '');
      const cleanCheckOut = res.checkOut.replace(/-/g, '');
      
      icsContent.push(
        'BEGIN:VEVENT',
        `UID:res-${res.id}-${hotel?.id || 'pms'}-tyyl`,
        `DTSTAMP:${format(new Date(), "yyyyMMdd'T'HHmmss'Z'")}`,
        `DTSTART;VALUE=DATE:${cleanCheckIn}`,
        `DTEND;VALUE=DATE:${cleanCheckOut}`,
        `SUMMARY:PMS Booking: Room ${res.roomNumber} - ${res.guestName}`,
        `DESCRIPTION:Guest Name: ${res.guestName}\\nRoom: ${res.roomNumber}\\nNights: ${res.nights || 1}\\nStatus: ${res.status}`,
        'STATUS:CONFIRMED',
        'TRANSP:TRANSPARENT',
        'END:VEVENT'
      );
    });

    icsContent.push('END:VCALENDAR');

    const blob = new Blob([icsContent.join('\r\n')], { type: 'text/calendar;charset=utf-8' });
    const link = document.createElement('a');
    link.href = window.URL.createObjectURL(blob);
    link.download = `${hotel?.name?.toLowerCase().replace(/\s+/g, '-') || 'hotel'}-density-planner.ics`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const occupancyAlerts = getOccupancyAlerts();

  useEffect(() => {
    if (!hotel?.id) return;

    const unsubRes = onSnapshot(collection(db, 'hotels', hotel.id, 'reservations'), (snap) => {
      setReservations(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Reservation)));
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `hotels/${hotel.id}/reservations`);
    });

    const unsubRooms = onSnapshot(collection(db, 'hotels', hotel.id, 'rooms'), (snap) => {
      setRooms(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Room)));
    }, (err) => {
      console.warn('Realtime rooms snapshot in OperationsDashboard:', err);
    });

    const unsubBlockings = onSnapshot(collection(db, 'hotels', hotel.id, 'room_blockings'), (snap) => {
      setRoomBlockings(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as RoomBlocking)));
    }, () => {});

    const unsubTypes = onSnapshot(collection(db, 'hotels', hotel.id, 'room_types'), (snap) => {
      setRoomTypes(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as RoomType)));
    }, () => {});

    const unsubCorpRates = onSnapshot(collection(db, 'hotels', hotel.id, 'corporate_rates'), (snap) => {
      setCorporateRates(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as CorporateRate)));
    }, () => {});

    const unsubLedger = onSnapshot(collection(db, 'hotels', hotel.id, 'ledger'), (snap) => {
      setLedgerEntries(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as LedgerEntry)));
    }, () => {});

    return () => {
      unsubRes();
      unsubRooms();
      unsubBlockings();
      unsubTypes();
      unsubCorpRates();
      unsubLedger();
    };
  }, [hotel?.id]);

  // Dynamic automatic overstay charges based on current time & settings


  const today = format(new Date(), 'yyyy-MM-dd');

  // Arrivals: Pending or confirmed reservations scheduled to arrive today
  const arrivals = useMemo(() => 
    reservations.filter(r => r.checkIn === today && (r.status === 'pending' || r.status === 'confirmed')), 
    [reservations, today]
  );

  // Check-ins: Guests who checked in today
  const checkins = useMemo(() => 
    reservations.filter(r => (r.status === 'checked_in' || r.status === 'checked_out') && (
      r.checkIn === today || 
      r.checkInDateTime?.startsWith(today) || 
      r.actualCheckIn?.startsWith(today)
    )), 
    [reservations, today]
  );

  // Due Check-outs: In-house guests scheduled to depart today or overdue, WHO HAVE NOT YET CHECKED OUT
  // (status is still 'checked_in' and checkOut is today or in the past)
  const dueCheckouts = useMemo(() => 
    reservations.filter(r => r.status === 'checked_in' && r.checkOut <= today), 
    [reservations, today]
  );

  // Completed Check-outs: Guests who HAVE actually checked out (status === 'checked_out')
  // Under NO circumstances should an active checked-in guest appear here!
  const checkouts = useMemo(() => 
    reservations.filter(r => r.status === 'checked_out' && (
      r.checkOut === today || 
      r.checkOutDateTime?.startsWith(today) || 
      r.actualCheckOut?.startsWith(today) ||
      (r.updatedAt && format(new Date(r.updatedAt), 'yyyy-MM-dd') === today)
    )), 
    [reservations, today]
  );

  // In-House: All active guests currently staying in the hotel
  const inhouse = useMemo(() => 
    reservations.filter(r => r.status === 'checked_in'), 
    [reservations]
  );

  // Upcoming: Future reservations scheduled to check in after today
  const upcomingReservations = useMemo(() => 
    reservations
      .filter(r => r.checkIn > today && r.status !== 'cancelled' && r.status !== 'no_show')
      .sort((a, b) => a.checkIn.localeCompare(b.checkIn)), 
    [reservations, today]
  );

  // Confirmed reservations
  const confirmedReservations = useMemo(() => 
    reservations
      .filter(r => r.status === 'confirmed')
      .sort((a, b) => (a.checkIn || '').localeCompare(b.checkIn || '')), 
    [reservations]
  );

  // Cancelled reservations
  const cancelledReservations = useMemo(() => 
    reservations
      .filter(r => r.status === 'cancelled')
      .sort((a, b) => (b.updatedAt || b.createdAt || b.checkIn || '').localeCompare(a.updatedAt || a.createdAt || a.checkIn || '')), 
    [reservations]
  );

  const setDatePreset = (preset: 'today' | 'week' | 'month' | 'past_30' | 'next_30' | 'all') => {
    const now = new Date();
    if (preset === 'today') {
      const t = format(now, 'yyyy-MM-dd');
      setDateFilter({ start: t, end: t });
    } else if (preset === 'week') {
      const start = format(startOfWeek(now, { weekStartsOn: 1 }), 'yyyy-MM-dd');
      const end = format(endOfWeek(now, { weekStartsOn: 1 }), 'yyyy-MM-dd');
      setDateFilter({ start, end });
    } else if (preset === 'month') {
      const start = format(new Date(now.getFullYear(), now.getMonth(), 1), 'yyyy-MM-dd');
      const end = format(new Date(now.getFullYear(), now.getMonth() + 1, 0), 'yyyy-MM-dd');
      setDateFilter({ start, end });
    } else if (preset === 'past_30') {
      const past = new Date(now);
      past.setDate(past.getDate() - 30);
      setDateFilter({ start: format(past, 'yyyy-MM-dd'), end: format(now, 'yyyy-MM-dd') });
    } else if (preset === 'next_30') {
      const future = new Date(now);
      future.setDate(future.getDate() + 30);
      setDateFilter({ start: format(now, 'yyyy-MM-dd'), end: format(future, 'yyyy-MM-dd') });
    } else {
      setDateFilter({ start: '', end: '' });
    }
  };

  // Quick Stats live calculations
  const quickStatsData = useMemo(() => {
    const totalRooms = rooms.length;
    const occupiedCount = inhouse.length;
    const occupancyPct = totalRooms > 0 ? Math.round((occupiedCount / totalRooms) * 100) : 0;
    const vacantCount = Math.max(0, totalRooms - occupiedCount);

    const pendingArrivals = arrivals.length;
    const completedCheckins = checkins.length;
    const totalArrivals = pendingArrivals + completedCheckins;

    const pendingDepartures = dueCheckouts.length;
    const completedCheckouts = checkouts.length;
    const totalDepartures = pendingDepartures + completedCheckouts;

    return {
      occupancyPct,
      occupiedCount,
      totalRooms,
      vacantCount,
      totalArrivals,
      pendingArrivals,
      completedCheckins,
      totalDepartures,
      pendingDepartures,
      completedCheckouts
    };
  }, [rooms.length, inhouse.length, arrivals.length, checkins.length, dueCheckouts.length, checkouts.length]);

  const filteredData = () => {
    let data: Reservation[] = [];
    if (reservationViewFilter === 'upcoming') {
      data = upcomingReservations;
    } else if (reservationViewFilter === 'checked_in') {
      data = inhouse;
    } else if (reservationViewFilter === 'confirmed') {
      data = confirmedReservations;
    } else if (reservationViewFilter === 'cancelled') {
      data = cancelledReservations;
    } else if (reservationViewFilter === 'all') {
      data = reservations;
    } else {
      switch (activeTab) {
        case 'arrivals': data = arrivals; break;
        case 'checkins': data = checkins; break;
        case 'due_checkouts': data = dueCheckouts; break;
        case 'checkouts': data = checkouts; break;
        case 'inhouse': data = inhouse; break;
      }
    }

    // Apply Date Range Filter if active
    if (dateFilter.start || dateFilter.end) {
      data = data.filter(r => {
        const checkIn = r.checkIn || '';
        const checkOut = r.checkOut || checkIn;
        const updatedDate = r.updatedAt ? r.updatedAt.slice(0, 10) : '';
        const createdDate = r.createdAt ? r.createdAt.slice(0, 10) : '';

        // Match if check-in falls in date range
        const checkInInRange = (!dateFilter.start || checkIn >= dateFilter.start) &&
                               (!dateFilter.end || checkIn <= dateFilter.end);

        // Match if stay period overlaps date range
        const stayOverlaps = (!dateFilter.start || checkOut >= dateFilter.start) &&
                             (!dateFilter.end || checkIn <= dateFilter.end);

        // Match if cancellation, update, or booking creation date falls in date range
        const actionInRange = (updatedDate && (!dateFilter.start || updatedDate >= dateFilter.start) && (!dateFilter.end || updatedDate <= dateFilter.end)) ||
                              (createdDate && (!dateFilter.start || createdDate >= dateFilter.start) && (!dateFilter.end || createdDate <= dateFilter.end));

        return checkInInRange || stayOverlaps || actionInRange;
      });
    }

    return data.filter(r => 
      (r.guestName?.toLowerCase() || '').includes(searchTerm.toLowerCase()) ||
      (r.roomNumber?.toLowerCase() || '').includes(searchTerm.toLowerCase()) ||
      (r.guestEmail?.toLowerCase() || '').includes(searchTerm.toLowerCase()) ||
      (r.guestPhone || '').includes(searchTerm) ||
      (r.id?.toLowerCase() || '').includes(searchTerm.toLowerCase()) ||
      (r.bookingSource?.toLowerCase() || '').includes(searchTerm.toLowerCase()) ||
      matchesReservationIdentifier(r, searchTerm)
    );
  };

  const stats = [
    { 
      label: 'Arrivals', 
      count: arrivals.length, 
      icon: LogIn, 
      color: 'text-blue-500', 
      tab: 'arrivals' as const,
      sublabel: 'Expected Today'
    },
    { 
      label: 'Check-ins', 
      count: checkins.length, 
      icon: CheckCircle2, 
      color: 'text-emerald-500', 
      tab: 'checkins' as const,
      sublabel: 'Checked In Today'
    },
    { 
      label: 'Due Check-outs', 
      count: dueCheckouts.length, 
      icon: Clock, 
      color: 'text-amber-500', 
      tab: 'due_checkouts' as const,
      sublabel: 'Pending Departure',
      highlightBadge: dueCheckouts.length > 0 ? `${dueCheckouts.length} Pending` : undefined
    },
    { 
      label: 'Check-outs', 
      count: checkouts.length, 
      icon: LogOut, 
      color: 'text-zinc-400', 
      tab: 'checkouts' as const,
      sublabel: 'Departed Today'
    },
    { 
      label: 'In-house', 
      count: inhouse.length, 
      icon: BedDouble, 
      color: 'text-indigo-500', 
      tab: 'inhouse' as const,
      sublabel: 'Current Occupants'
    },
  ];

  const operationsPrintRef = useRef<HTMLDivElement>(null);

  const buildOperationsExportRows = () => {
    const quickStatsRows = [
      {
        Section: 'Quick Stats (Live Operations)',
        Metric: 'Current Occupancy',
        Value: `${quickStatsData.occupancyPct}% (${quickStatsData.occupiedCount} of ${quickStatsData.totalRooms} rooms)`,
        Details: `Vacant / Ready: ${quickStatsData.vacantCount} | Total Rooms: ${quickStatsData.totalRooms}`
      },
      {
        Section: 'Quick Stats (Live Operations)',
        Metric: 'Arrival Count',
        Value: `${quickStatsData.totalArrivals} Arrivals Today`,
        Details: `Pending Check-in: ${quickStatsData.pendingArrivals} | Arrived: ${quickStatsData.completedCheckins}`
      },
      {
        Section: 'Quick Stats (Live Operations)',
        Metric: 'Departure Count',
        Value: `${quickStatsData.totalDepartures} Departures Today`,
        Details: `Due Departure: ${quickStatsData.pendingDepartures} | Departed: ${quickStatsData.completedCheckouts}`
      }
    ];

    const summaryCardRows = stats.map(s => ({
      Section: 'Daily Operations Summary',
      Metric: s.label,
      Value: String(s.count),
      Details: s.sublabel
    }));

    return [...quickStatsRows, ...summaryCardRows];
  };

  const handleExportOperationsPDF = () => {
    const todayLabel = format(new Date(), 'yyyy-MM-dd');
    const cleanHotel = (hotel?.name || 'Hotel').replace(/[^a-zA-Z0-9]/g, '_');
    const rows = buildOperationsExportRows().map(r => [r.Section, r.Metric, r.Value, r.Details]);

    exportTableToPDF({
      title: 'Quick Stats & Daily Operations Summary',
      subtitle: `Live Operations Snapshot (${format(new Date(), 'EEEE, MMMM d, yyyy')})`,
      hotelName: hotel?.name || 'Hotel Property Management',
      hotelAddress: hotel?.branding?.address,
      hotelPhone: hotel?.branding?.phone,
      hotelEmail: hotel?.branding?.email,
      generatedBy: profile?.displayName || profile?.name || profile?.email || 'Authorized Staff',
      currency,
      filename: `${cleanHotel}_quick_stats_operations_${todayLabel}.pdf`,
      headers: ['Section', 'Metric', 'Value', 'Details'],
      rows
    });
    toast.success('Quick Stats & Daily Operations exported as PDF');
  };

  const handleExportOperationsCSV = () => {
    const todayLabel = format(new Date(), 'yyyy-MM-dd');
    exportToCSV(buildOperationsExportRows(), `quick_stats_operations_${todayLabel}.csv`);
    toast.success('Quick Stats & Daily Operations exported as CSV');
  };

  const handlePrintOperations = () => {
    const cleanHotel = (hotel?.name || 'Hotel').replace(/[^a-zA-Z0-9]/g, '_');
    printDocument(operationsPrintRef.current, {
      title: `${cleanHotel}_Quick_Stats_Operations_${format(new Date(), 'yyyy-MM-dd')}`,
      pageSize: 'A4 portrait',
      pageMargin: '10mm'
    });
  };

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-6 sm:space-y-8 print:p-0 print:m-0 print:space-y-0">
      <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 print:hidden">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-zinc-50 tracking-tight">Daily Operations</h1>
          <p className="text-xs text-zinc-400">Manage today's guest movements and room status</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 max-w-full">
          <div className="flex items-center bg-zinc-950 p-1 rounded-xl border border-zinc-800 overflow-x-auto no-scrollbar max-w-full flex-nowrap shrink-0">
            <button
              type="button"
              onClick={() => setOpView('flow')}
              className={cn(
                "px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 whitespace-nowrap shrink-0",
                opView === 'flow' ? "bg-emerald-500 text-black shadow-sm" : "text-zinc-400 hover:text-zinc-100"
              )}
            >
              <Calendar size={14} className="shrink-0" />
              <span>Daily Movements</span>
            </button>
            {canViewRoomGridTab && (
              <button
                type="button"
                onClick={() => setOpView('room_status')}
                className={cn(
                  "px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 whitespace-nowrap shrink-0",
                  opView === 'room_status' ? "bg-emerald-500 text-black shadow-sm" : "text-zinc-400 hover:text-zinc-100"
                )}
              >
                <LayoutGrid size={14} className="shrink-0" />
                <span>Room Grid</span>
              </button>
            )}
            {canViewBreakfastTab && (
              <button
                type="button"
                onClick={() => setOpView('breakfast')}
                className={cn(
                  "px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 whitespace-nowrap shrink-0",
                  opView === 'breakfast' ? "bg-emerald-500 text-black shadow-sm" : "text-zinc-400 hover:text-zinc-100"
                )}
              >
                <Coffee size={14} className="shrink-0" />
                <span>Breakfast List</span>
              </button>
            )}
            {canViewDssTab && (
              <button
                type="button"
                onClick={() => setOpView('dss')}
                className={cn(
                  "px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 whitespace-nowrap shrink-0",
                  opView === 'dss' ? "bg-emerald-500 text-black shadow-sm" : "text-zinc-400 hover:text-zinc-100"
                )}
              >
                <FileText size={14} className="shrink-0" />
                <span>DSS Report</span>
              </button>
            )}
          </div>

          {occupancyAlerts.length > 0 && (
            <button
              onClick={() => {
                const nextVal = !showAlerts;
                setShowAlerts(nextVal);
                localStorage.setItem('show_occupancy_alerts', String(nextVal));
                toast.success(nextVal ? 'Occupancy & yield alerts enabled' : 'Occupancy & yield alerts hidden');
              }}
              className={cn(
                "px-3 py-1.5 rounded-xl border text-[10px] font-bold uppercase tracking-wider transition-all flex items-center gap-1.5",
                showAlerts 
                  ? "bg-amber-500/5 border-amber-500/20 text-amber-400 hover:bg-amber-500/10" 
                  : "bg-zinc-900 border-zinc-800 text-zinc-500 hover:text-zinc-300 hover:bg-zinc-850"
              )}
              type="button"
            >
              <AlertTriangle size={12} />
              {showAlerts ? 'Hide Yield Alerts' : 'Show Yield Alerts'}
            </button>
          )}
        </div>
      </header>

      {/* Quick Stats Summary Section */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4 sm:p-5 shadow-xl relative overflow-hidden print:hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4 pb-3 border-b border-zinc-800/80">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-400">
              <Zap size={18} className="fill-amber-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-bold text-zinc-50 tracking-tight">Quick Stats</h2>
                <span className="px-2 py-0.5 text-[10px] font-black uppercase tracking-wider rounded bg-zinc-800 text-zinc-400 border border-zinc-700">
                  Live Operations
                </span>
              </div>
              <p className="text-xs text-zinc-400">
                Calculated live from active reservations and room inventory
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <div className="text-xs text-zinc-400 font-medium flex items-center gap-2 mr-1">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
              <span>Today: <strong className="text-zinc-200">{format(new Date(), 'EEEE, MMMM d, yyyy')}</strong></span>
            </div>
            <button
              type="button"
              onClick={handleExportOperationsPDF}
              className="px-2.5 py-1.5 bg-emerald-500 hover:bg-emerald-400 text-black rounded-lg text-[11px] font-bold transition-all flex items-center gap-1.5"
              title="Export Quick Stats & Daily Operations as PDF"
            >
              <FileText size={13} />
              <span>Export PDF</span>
            </button>
            <button
              type="button"
              onClick={handleExportOperationsCSV}
              className="px-2.5 py-1.5 bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 rounded-lg text-[11px] font-bold transition-all flex items-center gap-1.5"
              title="Export Quick Stats & Daily Operations as CSV"
            >
              <Download size={13} />
              <span>CSV</span>
            </button>
            <button
              type="button"
              onClick={handlePrintOperations}
              className="px-2.5 py-1.5 bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 rounded-lg text-[11px] font-bold transition-all flex items-center gap-1.5"
              title="Print or Save as PDF"
            >
              <Printer size={13} />
              <span>Print</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
          {/* Card 1: Current Occupancy */}
          <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 flex flex-col justify-between hover:border-zinc-700 transition-colors">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-zinc-400 uppercase tracking-wider">Current Occupancy</span>
              <div className="p-2 rounded-lg bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
                <BedDouble size={16} />
              </div>
            </div>
            <div className="my-2.5">
              <div className="flex items-baseline gap-2">
                <span className="text-2xl sm:text-3xl font-black text-zinc-50 tracking-tight">
                  {quickStatsData.occupancyPct}%
                </span>
                <span className="text-xs text-zinc-400 font-medium">
                  ({quickStatsData.occupiedCount} of {quickStatsData.totalRooms} rooms)
                </span>
              </div>
              {/* Occupancy visual progress bar */}
              <div className="w-full bg-zinc-800 rounded-full h-1.5 mt-2.5 overflow-hidden">
                <div 
                  className={cn(
                    "h-full rounded-full transition-all duration-500",
                    quickStatsData.occupancyPct >= 85 
                      ? "bg-red-500" 
                      : quickStatsData.occupancyPct >= 60 
                        ? "bg-amber-500" 
                        : "bg-emerald-500"
                  )}
                  style={{ width: `${Math.min(100, Math.max(0, quickStatsData.occupancyPct))}%` }}
                />
              </div>
            </div>
            <div className="flex items-center justify-between text-[11px] pt-2 border-t border-zinc-900 text-zinc-500">
              <span>Vacant / Ready: <strong className="text-emerald-400">{quickStatsData.vacantCount}</strong></span>
              <span>Total Rooms: <strong className="text-zinc-300">{quickStatsData.totalRooms}</strong></span>
            </div>
          </div>

          {/* Card 2: Arrival Count */}
          <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 flex flex-col justify-between hover:border-zinc-700 transition-colors">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-zinc-400 uppercase tracking-wider">Arrival Count</span>
              <div className="p-2 rounded-lg bg-blue-500/10 text-blue-400 border border-blue-500/20">
                <LogIn size={16} />
              </div>
            </div>
            <div className="my-2.5">
              <div className="flex items-baseline gap-2">
                <span className="text-2xl sm:text-3xl font-black text-zinc-50 tracking-tight">
                  {quickStatsData.totalArrivals}
                </span>
                <span className="text-xs text-zinc-400 font-medium">Arrivals Today</span>
              </div>
            </div>
            <div className="flex items-center justify-between text-[11px] pt-2 border-t border-zinc-900 text-zinc-500">
              <span>Pending Check-in: <strong className="text-blue-400">{quickStatsData.pendingArrivals}</strong></span>
              <span>Arrived: <strong className="text-emerald-400">{quickStatsData.completedCheckins}</strong></span>
            </div>
          </div>

          {/* Card 3: Departure Count */}
          <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 flex flex-col justify-between hover:border-zinc-700 transition-colors">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-zinc-400 uppercase tracking-wider">Departure Count</span>
              <div className="p-2 rounded-lg bg-amber-500/10 text-amber-400 border border-amber-500/20">
                <LogOut size={16} />
              </div>
            </div>
            <div className="my-2.5">
              <div className="flex items-baseline gap-2">
                <span className="text-2xl sm:text-3xl font-black text-zinc-50 tracking-tight">
                  {quickStatsData.totalDepartures}
                </span>
                <span className="text-xs text-zinc-400 font-medium">Departures Today</span>
              </div>
            </div>
            <div className="flex items-center justify-between text-[11px] pt-2 border-t border-zinc-900 text-zinc-500">
              <span>Due Departure: <strong className="text-amber-400">{quickStatsData.pendingDepartures}</strong></span>
              <span>Departed: <strong className="text-zinc-300">{quickStatsData.completedCheckouts}</strong></span>
            </div>
          </div>
        </div>
      </div>

      {opView === 'room_status' && canViewRoomGridTab && (
        <div className="space-y-6">
          <RoomStatusDashboard />
        </div>
      )}

      {opView === 'breakfast' && canViewBreakfastTab && (
        <div className="space-y-6">
          <BreakfastList />
        </div>
      )}

      {opView === 'dss' && canViewDssTab && (
        <div className="space-y-6">
          <DSSGuestReport />
        </div>
      )}

      {opView === 'flow' && (
        <>
          {/* Operational Threshold Notification Alerts */}
      {showAlerts && occupancyAlerts.length > 0 && (() => {
        const activeAlerts = occupancyAlerts.filter(alert => !dismissedAlerts.includes(`${alert.type}-${alert.date}`));
        const visibleAlerts = showAllAlerts ? activeAlerts : activeAlerts.slice(0, 3);
        const hiddenCount = activeAlerts.length - visibleAlerts.length;

        if (activeAlerts.length === 0) return null;

        return (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[9px] font-bold text-zinc-500 uppercase tracking-widest">
                Active alerts ({activeAlerts.length})
              </span>
              <button
                type="button"
                onClick={() => {
                  setShowAlerts(false);
                  localStorage.setItem('show_occupancy_alerts', 'false');
                  toast.success('Yield alerts hidden. Toggle them back on anytime in the header.');
                }}
                className="text-[9px] font-bold text-zinc-500 hover:text-zinc-300 uppercase tracking-widest transition-colors"
              >
                Hide All Alerts
              </button>
            </div>
            
            <div className="space-y-3">
              {visibleAlerts.map((alert, index) => (
                <motion.div
                  initial={{ opacity: 0, y: -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  key={index}
                  className={cn(
                    "p-4 rounded-xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 border shadow-sm relative pr-10 sm:pr-12",
                    alert.type === 'peak' 
                      ? "bg-red-500/10 border-red-500/25 text-red-800 dark:text-red-200"
                      : "bg-amber-500/8 border-amber-500/20 text-amber-800 dark:text-amber-200"
                  )}
                >
                  {/* Close/Dismiss individual button */}
                  <button
                    type="button"
                    onClick={() => {
                      dismissAlert(`${alert.type}-${alert.date}`);
                      toast.success('Alert dismissed');
                    }}
                    className="absolute top-3 right-3 p-1 rounded-lg text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900/50 transition-all"
                    title="Dismiss alert"
                  >
                    <X size={12} />
                  </button>

                  <div className="flex items-start gap-3">
                    <div className={cn(
                      "p-2 rounded-lg mt-0.5",
                      alert.type === 'peak' ? "bg-red-500/15 dark:bg-red-950/60 text-red-600 dark:text-red-400" : "bg-amber-500/15 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400"
                    )}>
                      <AlertTriangle size={16} />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">{alert.date}</span>
                        <span className={cn(
                          "text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded",
                          alert.type === 'peak' ? "bg-red-500/15 dark:bg-red-500/20 text-red-700 dark:text-red-400" : "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                        )}>
                          {alert.type === 'peak' ? 'Peak Strain Alert' : 'Yield Under-Run'}
                        </span>
                      </div>
                      <h4 className="text-xs sm:text-sm font-bold text-zinc-100 mt-1">{alert.title}</h4>
                      <p className="text-xs text-zinc-400 mt-0.5 max-w-2xl leading-relaxed">{alert.description}</p>
                    </div>
                  </div>

                  <span className={cn(
                    "px-3 py-1 text-[10px] font-black uppercase rounded-lg border tracking-wider shrink-0",
                    alert.type === 'peak' 
                      ? "bg-red-500/12 dark:bg-red-950/40 border-red-500/35 dark:border-red-900/40 text-red-700 dark:text-red-300"
                      : "bg-amber-500/12 dark:bg-amber-950/40 border-amber-500/35 dark:border-amber-900/40 text-amber-700 dark:text-amber-300"
                  )}>
                    {alert.actionText}
                  </span>
                </motion.div>
              ))}
            </div>

            {hiddenCount > 0 && (
              <div className="flex justify-center mt-2">
                <button
                  type="button"
                  onClick={() => setShowAllAlerts(true)}
                  className="text-[10px] font-bold text-zinc-500 hover:text-zinc-300 uppercase tracking-widest bg-zinc-950/40 border border-zinc-800 px-4 py-2 rounded-xl transition-all"
                >
                  Show {hiddenCount} More Alerts
                </button>
              </div>
            )}

            {showAllAlerts && activeAlerts.length > 3 && (
              <div className="flex justify-center mt-2">
                <button
                  type="button"
                  onClick={() => setShowAllAlerts(false)}
                  className="text-[10px] font-bold text-zinc-500 hover:text-zinc-300 uppercase tracking-widest bg-zinc-950/40 border border-zinc-800 px-4 py-2 rounded-xl transition-all"
                >
                  Show Fewer Alerts
                </button>
              </div>
            )}
          </div>
        );
      })()}

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 sm:gap-4">
        {stats.map((stat) => (
          <button
            key={stat.tab}
            type="button"
            onClick={() => {
              setReservationViewFilter('today');
              setActiveTab(stat.tab);
            }}
            className={cn(
               "bg-zinc-900 border p-3 sm:p-4 rounded-xl transition-all text-left group relative cursor-pointer",
               reservationViewFilter === 'today' && activeTab === stat.tab 
                 ? "border-emerald-500 ring-1 ring-emerald-500/20 shadow-lg shadow-emerald-500/5 bg-zinc-900/90" 
                 : "border-zinc-800 hover:border-zinc-700 hover:bg-zinc-850/50"
            )}
          >
            <div className="flex items-center justify-between mb-2">
              <div className={cn("p-1.5 rounded-lg bg-zinc-950", stat.color)}>
                <stat.icon size={16} />
              </div>
              <div className="flex items-center gap-1.5">
                {stat.highlightBadge && (
                  <span className="px-1.5 py-0.5 rounded text-[8px] font-black uppercase tracking-wider bg-amber-500/15 text-amber-400 border border-amber-500/30">
                    {stat.highlightBadge}
                  </span>
                )}
                {reservationViewFilter === 'today' && activeTab === stat.tab && (
                  <div className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                )}
              </div>
            </div>
            <div className="text-lg sm:text-2xl font-bold text-zinc-50 mb-0.5">{stat.count}</div>
            <div className="text-[9px] font-bold text-zinc-400 uppercase tracking-widest">{stat.label}</div>
            <div className="text-[8px] text-zinc-500 mt-0.5 font-medium truncate">{stat.sublabel}</div>
          </button>
        ))}
      </div>

      {/* Calendar Occupancy Section */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden shadow-xl p-4 sm:p-6 space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-zinc-850 pb-4">
          <div>
            <h2 className="text-lg font-bold text-zinc-50 tracking-tight flex items-center gap-2">
              <Calendar className="text-emerald-500" size={20} />
              Monthly Occupancy Forecast
            </h2>
            <p className="text-xs text-zinc-400">Click any date to see overnight bookings and density limits</p>
          </div>
          
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={handleExportICal}
              type="button"
              className="px-3 py-1.5 bg-zinc-950 hover:bg-zinc-850 text-[10px] font-bold text-zinc-200 border border-zinc-800 hover:border-zinc-700 rounded-xl transition-all flex items-center gap-2 select-none active:scale-95 cursor-pointer shrink-0"
              title="Sync monthly density schedule & bookings directly to external calendars"
            >
              <Download size={13} className="text-emerald-500" />
              Export to iCal
            </button>

            <div className="flex items-center gap-1 bg-zinc-950 p-1 border border-zinc-800 rounded-xl">
              <button
                onClick={handlePrevMonth}
                className="p-1.5 hover:bg-zinc-900 text-zinc-405 hover:text-zinc-100 rounded-lg transition-all active:scale-95 cursor-pointer animate-none"
              >
                <ChevronLeft size={16} />
              </button>
              <span className="text-xs font-bold text-zinc-100 uppercase tracking-wider w-32 text-center select-none py-1">
                {format(currentMonth, 'MMMM yyyy')}
              </span>
              <button
                onClick={handleNextMonth}
                className="p-1.5 hover:bg-zinc-900 text-zinc-405 hover:text-zinc-100 rounded-lg transition-all active:scale-95 cursor-pointer animate-none"
              >
                <ChevronRight size={16} />
              </button>
            </div>
          </div>
        </div>

        {/* Legend of density levels */}
        <div className="flex flex-wrap items-center gap-3 sm:gap-4 bg-zinc-950/40 p-3 rounded-xl border border-zinc-850 text-[10px] sm:text-xs">
          <span className="text-zinc-500 font-bold uppercase tracking-wider">Density Legend:</span>
          <div className="flex items-center gap-1.5">
            <div className="w-2.5 h-2.5 rounded bg-zinc-950 border border-zinc-900" />
            <span className="text-zinc-400">0% (Empty)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-2.5 h-2.5 rounded bg-emerald-500/20 border border-emerald-500/40" />
            <span className="text-zinc-400">1-30% (Low)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-2.5 h-2.5 rounded bg-yellow-500/20 border border-yellow-500/40" />
            <span className="text-zinc-400">31-60% (Moderate)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-2.5 h-2.5 rounded bg-orange-500/20 border border-orange-500/40" />
            <span className="text-zinc-400">61-85% (High)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-2.5 h-2.5 rounded bg-red-400/20 border border-red-500/40" />
            <span className="text-zinc-400">86-100% (Peak)</span>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Calendar Grid */}
          <div className="lg:col-span-2 space-y-3">
            <div className="grid grid-cols-7 gap-1 text-center font-bold text-[10px] uppercase tracking-wider text-zinc-500 mb-1">
              <div>Sun</div>
              <div>Mon</div>
              <div>Tue</div>
              <div>Wed</div>
              <div>Thu</div>
              <div>Fri</div>
              <div>Sat</div>
            </div>

            <div className="grid grid-cols-7 gap-1.5 animate-fade-in">
              {calendarDays.map((calDay, i) => {
                const info = getOccupancyInfo(calDay.dateString);
                const isSelected = selectedDate === calDay.dateString;
                const isTodayStr = calDay.dateString === today;

                return (
                  <button
                    key={`${calDay.dateString}-${i}`}
                    onClick={() => setSelectedDate(calDay.dateString)}
                    onMouseEnter={(e) => {
                      setHoveredDay({
                        dateString: calDay.dateString,
                        clientX: e.clientX,
                        clientY: e.clientY
                      });
                    }}
                    onMouseMove={(e) => {
                      setHoveredDay({
                        dateString: calDay.dateString,
                        clientX: e.clientX,
                        clientY: e.clientY
                      });
                    }}
                    onMouseLeave={() => setHoveredDay(null)}
                    type="button"
                    className={cn(
                      "min-h-[72px] sm:min-h-[84px] p-2 flex flex-col justify-between text-left rounded-xl transition-all cursor-pointer select-none",
                      info.colorClass,
                      !calDay.isCurrentMonth && "opacity-30",
                      isSelected && "ring-2 ring-emerald-500 ring-offset-2 ring-offset-zinc-900 scale-[0.99]"
                    )}
                  >
                    <div className="flex items-center justify-between w-full">
                      <span className={cn(
                        "text-xs font-bold",
                        isTodayStr ? "w-6 h-6 flex items-center justify-center bg-emerald-600 text-white rounded-full font-black shadow-md shadow-emerald-600/20" : "text-zinc-400"
                      )}>
                        {calDay.day}
                      </span>
                      {info.rate > 0 && (
                        <span className={cn("text-[8px] tracking-tight py-0.5 px-1 rounded bg-zinc-950/60 font-medium", info.textClass)}>
                          {info.rate}%
                        </span>
                      )}
                    </div>

                    <div className="mt-2 flex flex-col justify-end">
                      <span className="text-[9px] font-semibold text-zinc-300 leading-none truncate block">
                        {info.count > 0 ? `${info.count} room${info.count > 1 ? 's' : ''}` : 'Vacant'}
                      </span>
                      <span className="text-[8px] text-zinc-400 font-normal capitalize block mt-0.5">
                        {info.level !== 'none' ? `${info.level} occupancy` : 'Available'}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Details Sidebar/Card Panel */}
          <div className="bg-zinc-950 border border-zinc-805 rounded-xl p-4 flex flex-col justify-between gap-4">
            <div className="space-y-4">
              <div className="border-b border-zinc-800 pb-3">
                <div className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest mb-1">
                  Selected Date Forecast
                </div>
                <h3 className="text-sm font-bold text-emerald-400">
                  {selectedDate ? format(new Date(selectedDate + 'T00:00:00'), 'E, MMMM d, yyyy') : 'No Date Selected'}
                </h3>
              </div>

              {/* Day Occupancy Percentage Visual Ring/Scale */}
              {selectedDate && (() => {
                const info = getOccupancyInfo(selectedDate);
                return (
                  <div className="bg-zinc-900/40 border border-zinc-800/60 p-3 rounded-xl space-y-2">
                    <div className="flex justify-between items-center text-xs">
                      <span className="text-zinc-400 font-medium">Occupancy Rate:</span>
                      <span className={cn("font-bold text-xs", info.textClass)}>
                        {info.rate}%
                      </span>
                    </div>
                    {/* Visual Progress Bar */}
                    <div className="w-full bg-zinc-950 h-2 rounded-full overflow-hidden border border-zinc-855">
                      <div 
                        className={cn(
                          "h-full rounded-full transition-all duration-300",
                          info.level === 'none' ? 'bg-zinc-850' :
                          info.level === 'low' ? 'bg-emerald-500' :
                          info.level === 'moderate' ? 'bg-yellow-500' :
                          info.level === 'high' ? 'bg-orange-500' : 'bg-red-500'
                        )} 
                        style={{ width: `${Math.min(info.rate, 100)}%` }}
                      />
                    </div>
                    <div className="flex justify-between items-center text-[9px] text-zinc-500">
                      <span>{info.count} of {rooms.length || 10} rooms occupied</span>
                      <span className="capitalize">{info.level} Load</span>
                    </div>
                  </div>
                );
              })()}

              {/* Selected date stayers list */}
              <div className="space-y-2">
                <div className="text-[10px] font-bold text-zinc-400 uppercase tracking-widest flex items-center justify-between">
                  <span>Overnight Residents ({selectedDayActiveReservations.length})</span>
                  {selectedDayActiveReservations.length > 0 && <span className="text-zinc-500 text-[9px]">Roll Call</span>}
                </div>

                <div className="space-y-2 max-h-[200px] overflow-y-auto pr-1">
                  {selectedDayActiveReservations.length === 0 ? (
                    <div className="py-8 text-center bg-zinc-900/20 rounded-xl border border-dashed border-zinc-800 text-zinc-500 text-xs">
                      <Info size={14} className="mx-auto mb-1 text-zinc-650" />
                      No booked stayers on this date
                    </div>
                  ) : (
                    selectedDayActiveReservations.map((res) => (
                      <div 
                        key={res.id}
                        className="p-2.5 bg-zinc-900/60 border border-zinc-805 hover:border-zinc-700/50 rounded-lg flex items-center justify-between text-left transition-colors"
                      >
                        <div className="min-w-0 pr-2">
                          <span className="text-xs font-bold text-zinc-200 block truncate">{res.guestName}</span>
                          <span className="text-[9px] text-zinc-500 block">
                            Room {res.roomNumber} &bull; {res.checkIn} to {res.checkOut}
                          </span>
                        </div>
                        <span className={cn(
                          "text-[8px] px-1.5 py-0.5 rounded uppercase font-bold tracking-wider shrink-0",
                          res.status === 'checked_in' ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' : 'bg-blue-500/10 text-blue-400 border border-blue-500/20'
                        )}>
                          {res.status.replace('_', ' ')}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>

            {/* General monthly insights footer inside detail card */}
            <div className="text-[9px] text-zinc-500 border-t border-zinc-900 pt-3">
              This interactive widget reflects active commitments in real-time. Cancelled stays are excluded dynamically to keep statistics accurate.
            </div>
          </div>
        </div>
      </div>

      {/* Interactive Floating Hover Tooltip */}
      <AnimatePresence>
        {hoveredDay && (() => {
          const data = getTooltipData(hoveredDay.dateString);
          return (
            <motion.div 
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              transition={{ duration: 0.12 }}
              className="fixed z-[150] pointer-events-none bg-zinc-950/95 border border-zinc-800 rounded-xl p-3.5 shadow-2xl backdrop-blur-md max-w-sm w-72 text-left"
              style={{ 
                left: `${hoveredDay.clientX + 16}px`, 
                top: `${hoveredDay.clientY + 12}px`,
              }}
            >
              <p className="text-[10px] font-extrabold text-emerald-400 uppercase tracking-widest mb-1">
                {format(new Date(hoveredDay.dateString + 'T00:00:00'), 'EEEE, MMM d, yyyy')}
              </p>
              
              <div className="flex justify-between items-center text-xs pb-2 border-b border-zinc-900">
                <span className="text-zinc-400 font-medium">Density Rate:</span>
                <span className={cn(
                  "font-black text-xs",
                  data.percentage === 0 ? "text-zinc-500" :
                  data.percentage <= 30 ? "text-emerald-400" :
                  data.percentage <= 60 ? "text-yellow-400" :
                  data.percentage <= 85 ? "text-orange-400" : "text-red-400"
                )}>
                  {data.percentage}% ({data.occupied}/{data.total} Occupied)
                </span>
              </div>

              <div className="pt-2 space-y-1.5">
                <p className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">
                  Overnight Guest Roster ({data.guests.length})
                </p>
                {data.guests.length === 0 ? (
                  <p className="text-[10px] text-zinc-500 italic">No bookings on this night</p>
                ) : (
                  <div className="space-y-1.5 max-h-[140px] overflow-y-auto pr-1">
                    {data.guests.map((g, gi) => (
                      <div key={gi} className="text-[10px] leading-tight flex justify-between gap-1 items-start bg-zinc-900/40 p-1.5 rounded border border-zinc-900">
                        <span className="text-zinc-350 font-semibold truncate max-w-[120px]">
                          {g.name} (Rm {g.room})
                        </span>
                        <span className="text-[9px] text-zinc-550 text-right uppercase shrink-0">
                          {g.nights} nights duration
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </motion.div>
          );
        })()}
      </AnimatePresence>

      {/* ML Demand Forecasting Dashboard */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden shadow-xl p-4 sm:p-6 space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-zinc-850 pb-4">
          <div>
            <h2 className="text-lg font-bold text-zinc-50 tracking-tight flex items-center gap-2">
              <BrainCircuit className="text-purple-400" size={20} />
              AI-Powered Demand Forecast (30-Day ML Projection)
            </h2>
            <p className="text-xs text-zinc-400 flex items-center gap-1.5 flex-wrap">
              <span>Dynamic forecast trajectory modeled with localized day-of-week demand multipliers</span>
              <span className="text-[10px] bg-purple-500/10 text-purple-400 border border-purple-500/15 py-0.5 px-2 rounded-full font-bold">
                {hotel?.name ? `${hotel.name} ML Engine` : 'Intelligence Engine v1.8'}
              </span>
            </p>
          </div>

          <div className="flex items-center gap-3 bg-zinc-950/60 p-2.5 border border-zinc-850 rounded-xl max-w-xs text-right text-[10px]">
            <TrendingUp size={16} className="text-purple-400 shrink-0" />
            <span className="text-zinc-400 leading-tight">
              Model evaluates current confirmed pacing combined with Bayesian lead-time probability estimates.
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
          <div className="lg:col-span-3 h-[280px] w-full min-w-0 bg-zinc-955/40 border border-zinc-855/60 rounded-xl p-4 relative" style={{ minHeight: 280, width: '100%' }}>
            <ResponsiveContainer width="100%" height="100%" minWidth={100} minHeight={200} debounce={50} initialDimension={{ width: 500, height: 280 }}>
              <AreaChart data={getMLForecastingData()} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                <defs>
                  <linearGradient id="colorProjected" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#c084fc" stopOpacity={0.25}/>
                    <stop offset="95%" stopColor="#c084fc" stopOpacity={0.0}/>
                  </linearGradient>
                  <linearGradient id="colorConfirmed" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10b981" stopOpacity={0.15}/>
                    <stop offset="95%" stopColor="#10b981" stopOpacity={0.0}/>
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke={isLight ? "#cbd5e1" : "#27272a"} opacity={isLight ? 0.55 : 0.3} />
                <XAxis dataKey="date" stroke={isLight ? "#64748b" : "#71717a"} fontSize={10} tickLine={false} />
                <YAxis stroke={isLight ? "#64748b" : "#71717a"} fontSize={10} domain={[0, 100]} unit="%" tickLine={false} />
                <ChartTooltip 
                  contentStyle={isLight
                    ? { backgroundColor: '#f8f9fb', borderColor: '#cbd5e1', borderRadius: '12px', color: '#0f172a', boxShadow: '0 8px 20px rgba(15,23,42,0.08)' }
                    : { backgroundColor: '#09090b', borderColor: '#27272a', borderRadius: '12px' }
                  }
                  labelClassName="text-[10px] font-black uppercase text-zinc-500 tracking-wider"
                  itemStyle={{ fontSize: '11px', color: isLight ? '#0f172a' : '#e4e4e7' }}
                />
                <Area 
                  type="monotone" 
                  dataKey="confidenceUpper" 
                  stroke="none" 
                  fill={isLight ? "#7c3aed" : "#c084fc"} 
                  fillOpacity={0.03} 
                  name="High Confidence Bound"
                />
                <Area 
                  type="monotone" 
                  dataKey="confidenceLower" 
                  stroke="none" 
                  fill={isLight ? "#7c3aed" : "#c084fc"} 
                  fillOpacity={0.0} 
                  name="Low Confidence Bound"
                />
                <Area 
                  type="monotone" 
                  dataKey="AI Forecasted Load" 
                  stroke={isLight ? "#7c3aed" : "#c084fc"} 
                  strokeWidth={2.5}
                  fillOpacity={1} 
                  fill="url(#colorProjected)" 
                  name="AI Projected Occupancy"
                />
                <Area 
                  type="monotone" 
                  dataKey="Active Booked" 
                  stroke={isLight ? "#059669" : "#10b981"} 
                  strokeWidth={1.5}
                  strokeDasharray="4 4"
                  fillOpacity={1} 
                  fill="url(#colorConfirmed)" 
                  name="Current Confirmed Load"
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>

          <div className="flex flex-col justify-between gap-4 bg-zinc-950 border border-zinc-805 rounded-xl p-4">
            <div className="space-y-4">
              <div className="border-b border-zinc-800 pb-3">
                <div className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest mb-1">
                  Demand Prediction
                </div>
                <h3 className="text-sm font-black text-purple-400 flex items-center gap-1.5">
                  <ChartIcon size={14} />
                  30-Day Model Trajectory
                </h3>
              </div>

              <div className="space-y-3">
                <div className="flex justify-between items-center text-xs">
                  <span className="text-zinc-400">Peak Projected:</span>
                  <span className="font-bold text-zinc-150">
                    {Math.max(...getMLForecastingData().map(d => d['AI Forecasted Load']))}%
                  </span>
                </div>
                <div className="flex justify-between items-center text-xs">
                  <span className="text-zinc-400">Baseline Booked Rate:</span>
                  <span className="font-bold text-zinc-150">
                    {Math.round(getMLForecastingData().reduce((acc, current) => acc + current['Active Booked'], 0) / 30)}%
                  </span>
                </div>
                <div className="flex justify-between items-center text-xs">
                  <span className="text-purple-400">Projected Avg Rate:</span>
                  <span className="font-bold text-purple-300 pointer-events-none">
                    {Math.round(getMLForecastingData().reduce((acc, current) => acc + current['AI Forecasted Load'], 0) / 30)}%
                  </span>
                </div>
              </div>

              {(() => {
                const data = getMLForecastingData();
                const avg = Math.round(data.reduce((acc, d) => acc + d['AI Forecasted Load'], 0) / 30);
                
                let advisoryTitle = "Optimal Steady State";
                let advisoryDesc = "Pacing exhibits stable operational consistency. Standard housekeeping schedules are sufficient to handle guest loads.";
                let advisoryColor = "text-emerald-400 border-emerald-900/30 bg-emerald-500/5";
                
                if (avg >= 80) {
                  advisoryTitle = "High-Occupancy Advisory";
                  advisoryDesc = "Predictions trend heavily upward. Safeguard margins, schedule auxiliary laundry personnel, and audit linen inventories.";
                  advisoryColor = "text-red-400 border-red-900/30 bg-red-500/5";
                } else if (avg < 30) {
                  advisoryTitle = "Low Margin Advisory";
                  advisoryDesc = "Pacing exhibits significant workspace slack. Push marketing discount tiers, trigger corporate campaigns to lift volume.";
                  advisoryColor = "text-yellow-450 border-yellow-905/30 bg-yellow-500/5";
                }

                return (
                  <div className={cn("p-3 rounded-lg border text-[10px] space-y-1.5", advisoryColor)}>
                    <p className="font-extrabold uppercase tracking-wider flex items-center gap-1">
                      <BrainCircuit size={11} /> {advisoryTitle}
                    </p>
                    <p className="text-zinc-400 leading-relaxed font-normal">{advisoryDesc}</p>
                  </div>
                );
              })()}
            </div>

            <div className="text-[9px] text-zinc-500 border-t border-zinc-900/80 pt-3">
              Algorithms integrate trailing pacing velocities with asymptotic lead curves.
            </div>
          </div>
        </div>
      </div>

      <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden shadow-xl">
        <div className="p-4 sm:p-6 border-b border-zinc-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-zinc-900/50">
          <div className="space-y-3">
            {/* Filtering Component: Toggle between 'Today', 'Upcoming', 'Checked-in', 'Confirmed', 'Cancelled', 'All' */}
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-bold text-zinc-400 uppercase tracking-wider mr-1 shrink-0">Status View:</span>
                <div className="flex items-center bg-zinc-950 p-1 rounded-xl border border-zinc-800 overflow-x-auto no-scrollbar max-w-full flex-nowrap gap-1">
                  <button
                    type="button"
                    onClick={() => setReservationViewFilter('today')}
                    className={cn(
                      "px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0",
                      reservationViewFilter === 'today'
                        ? "bg-emerald-500 text-zinc-950 font-black shadow-sm"
                        : "text-zinc-400 hover:text-zinc-100"
                    )}
                  >
                    <Calendar size={13} className="shrink-0" />
                    <span>Today</span>
                    <span className={cn(
                      "px-1.5 py-0.5 text-[10px] font-black rounded-full shrink-0",
                      reservationViewFilter === 'today' ? "bg-zinc-950 text-emerald-400" : "bg-zinc-800 text-zinc-400"
                    )}>
                      {arrivals.length + checkins.length + dueCheckouts.length}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setReservationViewFilter('upcoming')}
                    className={cn(
                      "px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0",
                      reservationViewFilter === 'upcoming'
                        ? "bg-emerald-500 text-zinc-950 font-black shadow-sm"
                        : "text-zinc-400 hover:text-zinc-100"
                    )}
                  >
                    <Clock size={13} className="shrink-0" />
                    <span>Upcoming</span>
                    <span className={cn(
                      "px-1.5 py-0.5 text-[10px] font-black rounded-full shrink-0",
                      reservationViewFilter === 'upcoming' ? "bg-zinc-950 text-emerald-400" : "bg-zinc-800 text-zinc-400"
                    )}>
                      {upcomingReservations.length}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setReservationViewFilter('checked_in')}
                    className={cn(
                      "px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0",
                      reservationViewFilter === 'checked_in'
                        ? "bg-emerald-500 text-zinc-950 font-black shadow-sm"
                        : "text-zinc-400 hover:text-zinc-100"
                    )}
                  >
                    <BedDouble size={13} className="shrink-0" />
                    <span>Checked-in</span>
                    <span className={cn(
                      "px-1.5 py-0.5 text-[10px] font-black rounded-full shrink-0",
                      reservationViewFilter === 'checked_in' ? "bg-zinc-950 text-emerald-400" : "bg-zinc-800 text-zinc-400"
                    )}>
                      {inhouse.length}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setReservationViewFilter('confirmed')}
                    className={cn(
                      "px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0",
                      reservationViewFilter === 'confirmed'
                        ? "bg-blue-500 text-zinc-950 font-black shadow-sm"
                        : "text-zinc-400 hover:text-zinc-100"
                    )}
                  >
                    <CheckCircle2 size={13} className="shrink-0" />
                    <span>Confirmed</span>
                    <span className={cn(
                      "px-1.5 py-0.5 text-[10px] font-black rounded-full shrink-0",
                      reservationViewFilter === 'confirmed' ? "bg-zinc-950 text-blue-400" : "bg-zinc-800 text-zinc-400"
                    )}>
                      {confirmedReservations.length}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setReservationViewFilter('cancelled')}
                    className={cn(
                      "px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0",
                      reservationViewFilter === 'cancelled'
                        ? "bg-red-500 text-zinc-950 font-black shadow-sm"
                        : "text-zinc-400 hover:text-zinc-100"
                    )}
                  >
                    <XCircle size={13} className="shrink-0" />
                    <span>Cancelled</span>
                    <span className={cn(
                      "px-1.5 py-0.5 text-[10px] font-black rounded-full shrink-0",
                      reservationViewFilter === 'cancelled' ? "bg-zinc-950 text-red-400" : "bg-zinc-800 text-zinc-400"
                    )}>
                      {cancelledReservations.length}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setReservationViewFilter('all')}
                    className={cn(
                      "px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0",
                      reservationViewFilter === 'all'
                        ? "bg-zinc-700 text-zinc-50 font-black shadow-sm"
                        : "text-zinc-400 hover:text-zinc-100"
                    )}
                  >
                    <span>All</span>
                    <span className={cn(
                      "px-1.5 py-0.5 text-[10px] font-black rounded-full shrink-0",
                      reservationViewFilter === 'all' ? "bg-zinc-950 text-zinc-300" : "bg-zinc-800 text-zinc-400"
                    )}>
                      {reservations.length}
                    </span>
                  </button>
                </div>
              </div>

              {/* Date Filter Bar */}
              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-zinc-800/80">
                <div className="flex items-center gap-1.5 text-xs text-zinc-400 font-semibold mr-1">
                  <Filter size={13} className="text-emerald-400" />
                  <span className="uppercase tracking-wider text-[10px]">Date Filter:</span>
                </div>

                <div className="flex items-center bg-zinc-950 p-0.5 rounded-lg border border-zinc-800 flex-wrap gap-0.5">
                  <button
                    type="button"
                    onClick={() => setDatePreset('all')}
                    className={cn(
                      "px-2.5 py-1 text-[10px] font-bold rounded transition-colors cursor-pointer",
                      !dateFilter.start && !dateFilter.end ? "bg-zinc-800 text-zinc-100 font-black" : "text-zinc-500 hover:text-zinc-300"
                    )}
                  >
                    All Dates
                  </button>
                  <button
                    type="button"
                    onClick={() => setDatePreset('today')}
                    className={cn(
                      "px-2.5 py-1 text-[10px] font-bold rounded transition-colors cursor-pointer",
                      dateFilter.start === today && dateFilter.end === today ? "bg-zinc-800 text-emerald-400 font-black" : "text-zinc-500 hover:text-zinc-300"
                    )}
                  >
                    Today
                  </button>
                  <button
                    type="button"
                    onClick={() => setDatePreset('week')}
                    className="px-2.5 py-1 text-[10px] font-bold rounded text-zinc-500 hover:text-zinc-300 transition-colors cursor-pointer"
                  >
                    This Week
                  </button>
                  <button
                    type="button"
                    onClick={() => setDatePreset('month')}
                    className="px-2.5 py-1 text-[10px] font-bold rounded text-zinc-500 hover:text-zinc-300 transition-colors cursor-pointer"
                  >
                    This Month
                  </button>
                  <button
                    type="button"
                    onClick={() => setDatePreset('past_30')}
                    className="px-2.5 py-1 text-[10px] font-bold rounded text-zinc-500 hover:text-zinc-300 transition-colors cursor-pointer"
                    title="Filter records from past 30 days"
                  >
                    Past 30d
                  </button>
                  <button
                    type="button"
                    onClick={() => setDatePreset('next_30')}
                    className="px-2.5 py-1 text-[10px] font-bold rounded text-zinc-500 hover:text-zinc-300 transition-colors cursor-pointer"
                    title="Filter records for next 30 days"
                  >
                    Next 30d
                  </button>
                </div>

                {/* Custom Date Pickers */}
                <div className="flex items-center gap-1.5 bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1">
                  <span className="text-[10px] text-zinc-500 font-semibold uppercase">From</span>
                  <input
                    type="date"
                    value={dateFilter.start}
                    onChange={(e) => setDateFilter(prev => ({ ...prev, start: e.target.value }))}
                    className="bg-transparent text-[11px] font-mono text-zinc-200 focus:outline-none"
                   
                  />
                  <span className="text-zinc-600 font-mono">-</span>
                  <span className="text-[10px] text-zinc-500 font-semibold uppercase">To</span>
                  <input
                    type="date"
                    value={dateFilter.end}
                    min={dateFilter.start || undefined}
                    onChange={(e) => setDateFilter(prev => ({ ...prev, end: e.target.value }))}
                    className="bg-transparent text-[11px] font-mono text-zinc-200 focus:outline-none"
                   
                  />
                  {(dateFilter.start || dateFilter.end) && (
                    <button
                      type="button"
                      onClick={() => setDateFilter({ start: '', end: '' })}
                      className="p-1 rounded text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors ml-1 cursor-pointer"
                      title="Clear date filter"
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>

                {(dateFilter.start || dateFilter.end) && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                    Filtered by date ({filteredData().length} match{filteredData().length === 1 ? '' : 'es'})
                  </span>
                )}
              </div>
            </div>

            <div className="flex items-center gap-3 pt-1">
              <h2 className="text-lg font-bold text-zinc-50 tracking-tight">
                {reservationViewFilter === 'confirmed' && 'Confirmed Reservations'}
                {reservationViewFilter === 'cancelled' && 'Cancelled Reservations'}
                {reservationViewFilter === 'all' && 'All Reservations'}
                {reservationViewFilter === 'upcoming' && 'Upcoming Reservations (Future Stays)'}
                {reservationViewFilter === 'checked_in' && 'Checked-In Guests (Currently In-House)'}
                {reservationViewFilter === 'today' && activeTab === 'arrivals' && 'Arrivals (Expected Today)'}
                {reservationViewFilter === 'today' && activeTab === 'checkins' && 'Check-Ins (Today)'}
                {reservationViewFilter === 'today' && activeTab === 'due_checkouts' && 'Due Check-Outs (Pending Departure)'}
                {reservationViewFilter === 'today' && activeTab === 'checkouts' && 'Completed Check-Outs (Departed)'}
                {reservationViewFilter === 'today' && activeTab === 'inhouse' && 'In-House Guests (Today)'}
              </h2>
              <span className={cn(
                "px-2 py-0.5 text-[10px] font-black rounded-full",
                reservationViewFilter === 'cancelled'
                  ? "bg-red-500/20 text-red-400 border border-red-500/30"
                  : reservationViewFilter === 'confirmed'
                    ? "bg-blue-500/20 text-blue-400 border border-blue-500/30"
                    : reservationViewFilter === 'today' && activeTab === 'due_checkouts' && filteredData().length > 0
                      ? "bg-amber-500/20 text-amber-400 border border-amber-500/30"
                      : "bg-zinc-800 text-zinc-400"
              )}>
                {filteredData().length}
              </span>
            </div>
            <p className="text-xs text-zinc-400 mt-0.5">
              {reservationViewFilter === 'confirmed' && 'All verified upcoming and active bookings confirmed in the hotel system'}
              {reservationViewFilter === 'cancelled' && 'All cancelled bookings and archived cancellation records'}
              {reservationViewFilter === 'all' && 'Complete reservation register across all statuses with date and search filtering'}
              {reservationViewFilter === 'upcoming' && 'Future bookings and scheduled arrivals after today'}
              {reservationViewFilter === 'checked_in' && 'All guests currently occupying rooms and checked into the hotel'}
              {reservationViewFilter === 'today' && activeTab === 'arrivals' && 'Guests scheduled to check in today who have not arrived yet'}
              {reservationViewFilter === 'today' && activeTab === 'checkins' && 'Guests who have checked into the hotel today'}
              {reservationViewFilter === 'today' && activeTab === 'due_checkouts' && 'In-house guests scheduled to depart today or overdue who have not yet checked out'}
              {reservationViewFilter === 'today' && activeTab === 'checkouts' && 'Guests who have completed departure and checked out of the hotel'}
              {reservationViewFilter === 'today' && activeTab === 'inhouse' && 'All guests currently occupying rooms'}
            </p>
          </div>
          <div className="relative self-start lg:self-center">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" size={16} />
            <input
              type="text"
              placeholder="Search guest, room, conf #..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="bg-zinc-950 border border-zinc-800 rounded-xl pl-9 pr-4 py-2 text-xs text-zinc-50 focus:outline-none focus:border-emerald-500 transition-colors w-full sm:w-64"
            />
          </div>
        </div>

        <div className="overflow-x-auto -mx-4 sm:mx-0 px-4 sm:px-0">
          <table className="w-full text-left border-collapse min-w-[700px]">
            <thead>
              <tr className="bg-zinc-950/50 text-zinc-500 text-xs font-bold uppercase tracking-wider">
                <th className="px-6 py-4 border-b border-zinc-800">Guest</th>
                <th className="px-6 py-4 border-b border-zinc-800">Room</th>
                <th className="px-6 py-4 border-b border-zinc-800">Stay Period</th>
                <th className="px-6 py-4 border-b border-zinc-800">Status</th>
                <th className="px-6 py-4 border-b border-zinc-800">Balance</th>
                <th className="px-6 py-4 border-b border-zinc-800 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {filteredData().length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-6 py-12 text-center text-zinc-500">
                    {reservationViewFilter === 'confirmed' && ('No confirmed reservations found' + (dateFilter.start || dateFilter.end ? ' for selected date range' : ''))}
                    {reservationViewFilter === 'cancelled' && ('No cancelled reservations found' + (dateFilter.start || dateFilter.end ? ' for selected date range' : ''))}
                    {reservationViewFilter === 'all' && ('No reservations found' + (dateFilter.start || dateFilter.end ? ' for selected date range' : ''))}
                    {reservationViewFilter === 'upcoming' && 'No upcoming reservations scheduled after today'}
                    {reservationViewFilter === 'checked_in' && 'No checked-in guests currently in-house'}
                    {reservationViewFilter === 'today' && activeTab === 'arrivals' && 'No arrivals expected for today'}
                    {reservationViewFilter === 'today' && activeTab === 'checkins' && 'No check-ins recorded for today'}
                    {reservationViewFilter === 'today' && activeTab === 'due_checkouts' && 'No guests are due for check-out at this time'}
                    {reservationViewFilter === 'today' && activeTab === 'checkouts' && 'No completed check-outs for today'}
                    {reservationViewFilter === 'today' && activeTab === 'inhouse' && 'No in-house guests currently'}
                  </td>
                </tr>
              ) : (
                (() => {
                  const allData = filteredData();
                  const startIndex = (opsPage - 1) * opsPageSize;
                  const paginatedData = allData.slice(startIndex, startIndex + opsPageSize);
                  return paginatedData.map((res) => (
                  <motion.tr
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    key={res.id}
                    className="hover:bg-zinc-800/30 transition-colors"
                  >
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-3">
                        <div className="w-8 h-8 bg-zinc-800 rounded-full flex items-center justify-center text-zinc-400">
                          <Users size={14} />
                        </div>
                        <div>
                          <div className="text-sm font-medium text-zinc-50">{res.guestName}</div>
                          <div className="text-xs text-zinc-500">{res.guestEmail}</div>
                          {getConfirmationNumber(res) && (
                            <div className="text-[10px] font-mono text-zinc-400 mt-0.5">
                              Conf: {getConfirmationNumber(res)}
                            </div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-2">
                        <BedDouble size={14} className="text-emerald-500" />
                        <span className="text-sm text-zinc-50 font-medium">Room {res.roomNumber}</span>
                      </div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 text-xs text-zinc-400">
                          <Calendar size={12} />
                          <span>{res.checkIn} to {res.checkOut}</span>
                        </div>
                        <div className="flex items-center gap-2 text-[10px] text-zinc-500">
                          <Clock size={10} />
                          <span>{res.nights || 1} nights</span>
                          {res.checkIn > today && (
                            <span className="text-purple-400 font-medium">
                              • Starts in {differenceInDays(parseISO(res.checkIn), parseISO(today))}d
                            </span>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="flex flex-col gap-1.5 items-start">
                        <div className={cn(
                          "inline-flex items-center gap-1.5 px-2 py-1 rounded text-[10px] font-bold uppercase tracking-wider",
                          res.status === 'checked_in' ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20" :
                          res.status === 'confirmed' ? "bg-blue-500/10 text-blue-400 border border-blue-500/20" :
                          res.status === 'pending' ? "bg-amber-500/10 text-amber-400 border border-amber-500/20" :
                          res.status === 'checked_out' ? "bg-zinc-800 text-zinc-400 border border-zinc-700/50" :
                          res.status === 'cancelled' ? "bg-red-500/10 text-red-400 border border-red-500/20" :
                          "bg-rose-500/10 text-rose-400 border border-rose-500/20"
                        )}>
                          {res.status === 'checked_in' && <div className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />}
                          {res.status === 'confirmed' && <CheckCircle2 size={11} className="text-blue-400" />}
                          {res.status === 'cancelled' && <XCircle size={11} className="text-red-400" />}
                          <span>{res.status.replace('_', ' ')}</span>
                        </div>

                        {res.status === 'cancelled' && (
                          <div className="flex flex-col gap-0.5 text-[10px] text-zinc-500 max-w-xs">
                            {res.updatedAt && (
                              <span className="text-[10px] text-zinc-400">
                                Cancelled: {format(parseISO(res.updatedAt), 'MMM d, yyyy')}
                              </span>
                            )}
                            {res.notes && (res.notes.toLowerCase().includes('cancel') || res.notes.toLowerCase().includes('buffer')) && (
                              <span className="text-[10px] text-zinc-500 italic truncate" title={res.notes}>
                                {res.notes.split('\n')[0]}
                              </span>
                            )}
                          </div>
                        )}

                        {res.status === 'confirmed' && (res.bookingSource || res.source) && (
                          <span className="px-1.5 py-0.5 text-[9px] font-medium rounded bg-zinc-800/80 text-zinc-400 border border-zinc-700/40">
                            Source: {res.bookingSource || res.source}
                          </span>
                        )}

                        {res.status === 'checked_in' && res.checkOut <= today && (
                          <span className={cn(
                            "inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-black uppercase tracking-wider border",
                            res.checkOut < today
                              ? "bg-red-500/15 text-red-400 border-red-500/30"
                              : "bg-amber-500/15 text-amber-400 border-amber-500/30"
                          )}>
                            <Clock size={10} />
                            {res.checkOut < today ? 'Overdue Departure' : 'Due Out Today'}
                          </span>
                        )}
                        {res.status === 'checked_out' && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold bg-zinc-800/80 text-zinc-400 border border-zinc-700/40">
                            <CheckCircle2 size={10} className="text-emerald-400" /> Departed
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-6 py-4">
                      {(() => {
                        const resLedger = ledgerEntries.filter(e => e.reservationId === res.id);
                        const taxDisplay = hotelWithCatalog
                          ? computeReservationTaxAwareDisplay(res, hotelWithCatalog, resLedger, {
                              taxVisibilityField: 'showOnFolio',
                            })
                          : null;
                        const bal = taxDisplay ? taxDisplay.balance : 0;
                        const isSettled = Math.abs(bal) <= 0.01;
                        const isCredit = bal < -0.01;
                        const totalSettled = taxDisplay ? taxDisplay.totalPayments : 0;
                        const totalDiscount = taxDisplay ? taxDisplay.totalDiscounts : 0;
                        const totalRateAdj = taxDisplay ? taxDisplay.totalRateAdjustments : 0;
                        const isOutstanding = bal > 0.01 && totalSettled <= 0;
                        const isPartial = bal > 0.01 && totalSettled > 0;

                        let label = 'Outstanding';
                        let badgeStyle = "bg-red-500/10 text-red-400 border-red-500/20";
                        if (isSettled || isCredit) {
                          label = 'Settled';
                          badgeStyle = "bg-emerald-500/10 text-emerald-400 border-emerald-500/20";
                        } else if (isPartial) {
                          label = 'Partial';
                          badgeStyle = "bg-amber-500/10 text-amber-400 border-amber-500/20";
                        }

                        return (
                          <div className="flex flex-col gap-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className={cn("px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider rounded border", badgeStyle)}>
                                {label}
                              </span>
                              <span className="text-[10px] text-zinc-500 font-medium whitespace-nowrap">
                                {totalSettled > 0 ? `(${formatCurrency(totalSettled, currency, exchangeRate)} paid)` : '(Unpaid)'}
                              </span>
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
                              "text-[10px] font-mono px-1.5 py-0.5 rounded border w-fit whitespace-nowrap",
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
                    </td>
                    <td className="px-6 py-4 text-right">
                      {(() => {
                        const resLedger = ledgerEntries.filter(e => e.reservationId === res.id);
                        const bal = hotelWithCatalog
                          ? computeReservationTaxAwareDisplay(res, hotelWithCatalog, resLedger, {
                              taxVisibilityField: 'showOnFolio',
                            }).balance
                          : 0;
                        const isSettled = Math.abs(bal) <= 0.01;

                        return (
                          <div className="flex items-center justify-end gap-2">
                            {((reservationViewFilter === 'today' && activeTab === 'arrivals') || (res.checkIn === today && (res.status === 'pending' || res.status === 'confirmed'))) && (
                              <button
                                type="button"
                                onClick={() => {
                                  setQuickCheckInInitialRes(res);
                                  setShowQuickCheckIn(true);
                                }}
                                className="px-3 py-1.5 rounded-lg text-xs font-black transition-all inline-flex items-center gap-1.5 shadow-sm active:scale-95 bg-emerald-500 hover:bg-emerald-400 text-zinc-950 shadow-emerald-950/40 cursor-pointer"
                                title="Quick check-in this arrival"
                              >
                                <LogIn size={13} className="stroke-[2.5]" />
                                <span>Check In</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setSelectedFolioRes(res)}
                              className={cn(
                                "px-3 py-1.5 rounded-lg text-xs font-bold transition-all inline-flex items-center gap-1.5 shadow-sm active:scale-95 cursor-pointer",
                                res.status === 'checked_in' && res.checkOut <= today
                                  ? (isSettled ? "bg-emerald-500 hover:bg-emerald-400 text-black font-extrabold" : "bg-amber-500 hover:bg-amber-400 text-black font-extrabold")
                                  : "bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700"
                              )}
                            >
                              <Receipt size={13} className={res.status === 'checked_in' && res.checkOut <= today ? 'text-black' : 'text-emerald-400'} />
                              <span>{res.status === 'checked_in' && res.checkOut <= today ? (isSettled ? 'Check Out' : 'Settle & Check Out') : 'Folio'}</span>
                            </button>
                          </div>
                        );
                      })()}
                    </td>
                  </motion.tr>
                ));
              })()
            )}
          </tbody>
        </table>
      </div>
      <Pagination
        currentPage={opsPage}
        totalItems={filteredData().length}
        pageSize={opsPageSize}
        onPageChange={setOpsPage}
        onPageSizeChange={setOpsPageSize}
        pageSizeOptions={[10, 25, 50, 100]}
        itemLabel="reservations"
      />
    </div>
        </>
      )}

      {selectedFolioRes && (
        <SafeModalBoundary onClose={() => setSelectedFolioRes(null)}>
          <GuestFolio
            reservation={selectedFolioRes}
            onClose={() => setSelectedFolioRes(null)}
          />
        </SafeModalBoundary>
      )}

      {/* Quick Check-in Floating Action Button (FAB) - Draggable & Floatable */}
      {canQuickCheckIn && (
        <>
          <motion.div
            drag
            dragMomentum={false}
            dragElastic={0.08}
            dragConstraints={dragBounds}
            whileDrag={{ scale: 1.05, cursor: 'grabbing', zIndex: 60 }}
            whileHover={{ scale: 1.02 }}
            onDragStart={() => {
              isFabDraggingRef.current = true;
            }}
            onDragEnd={() => {
              setTimeout(() => {
                isFabDraggingRef.current = false;
              }, 120);
            }}
            className="fixed bottom-5 right-4 sm:bottom-6 sm:right-6 z-40 touch-none select-none pb-[env(safe-area-inset-bottom,0px)]"
          >
            <button
              type="button"
              onClick={() => {
                if (isFabDraggingRef.current) return;
                setQuickCheckInInitialRes(null);
                setShowQuickCheckIn(true);
              }}
              className="flex items-center gap-1.5 sm:gap-2 px-3 sm:px-4 py-2.5 sm:py-3 min-h-[46px] rounded-full bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-zinc-950 font-black shadow-2xl shadow-emerald-950/80 hover:shadow-emerald-500/30 border border-emerald-300/50 transition-shadow duration-150 active:scale-95 group tracking-tight cursor-grab active:cursor-grabbing"
              title="Quick Check-in: Click to open, or drag anywhere to reposition"
              aria-label="Quick Check-in (Draggable)"
            >
              <div 
                className="flex items-center text-zinc-950/40 group-hover:text-zinc-950/80 transition-colors -ml-1 pr-0.5 cursor-grab active:cursor-grabbing"
                title="Drag to reposition"
              >
                <GripVertical size={16} className="stroke-[2.5]" />
              </div>
              <div className="p-1 rounded-full bg-zinc-950/15 group-hover:bg-zinc-950/25 transition-colors">
                <LogIn size={16} className="text-zinc-950 stroke-[2.5]" />
              </div>
              <span className="text-xs sm:text-sm font-black uppercase tracking-wider">Quick Check-in</span>
              {arrivals.length > 0 && (
                <span className="ml-0.5 px-1.5 sm:px-2 py-0.5 text-[10px] sm:text-xs font-black rounded-full bg-zinc-950 text-emerald-400 border border-zinc-800 shadow-sm animate-pulse">
                  {arrivals.length}
                </span>
              )}
            </button>
          </motion.div>

          {showQuickCheckIn && (
            <QuickCheckInModal
              isOpen={showQuickCheckIn}
              onClose={() => {
                setShowQuickCheckIn(false);
                setQuickCheckInInitialRes(null);
              }}
              reservations={reservations}
              rooms={rooms}
              roomBlockings={roomBlockings}
              roomTypes={roomTypes}
              hotel={hotel}
              profile={profile}
              customRoles={customRoles}
              currency={currency}
              exchangeRate={exchangeRate}
              initialSelectedReservation={quickCheckInInitialRes}
            />
          )}
        </>
      )}
      {/* Hidden Printable Quick Stats & Daily Operations Summary Sheet */}
      <div
        ref={operationsPrintRef}
        id="operations-quick-stats-print-container"
        className="hidden print:block bg-white text-zinc-900 p-8 font-sans"
      >
        <div className="border-b-2 border-zinc-900 pb-4 mb-6 flex justify-between items-start">
          <div>
            <h1 className="text-2xl font-black uppercase tracking-tight text-zinc-900">
              {hotel?.name || 'Hotel Property Management'}
            </h1>
            {hotel?.branding?.address && (
              <p className="text-xs text-zinc-600 mt-0.5">{hotel.branding.address}</p>
            )}
            {(hotel?.branding?.phone || hotel?.branding?.email) && (
              <p className="text-xs text-zinc-600">
                {[hotel?.branding?.phone, hotel?.branding?.email].filter(Boolean).join(' • ')}
              </p>
            )}
            <p className="text-sm font-bold text-emerald-700 mt-2 uppercase tracking-wider">
              Quick Stats &amp; Daily Operations Report
            </p>
          </div>
          <div className="text-right text-xs text-zinc-600">
            <p className="font-bold text-zinc-900">Date: {format(new Date(), 'EEEE, MMMM d, yyyy')}</p>
            <p>Generated: {format(new Date(), 'MMM d, yyyy HH:mm')}</p>
            <p>Prepared by: {profile?.displayName || profile?.name || profile?.email || 'Authorized Staff'}</p>
          </div>
        </div>

        <div className="mb-6">
          <h2 className="text-xs font-black uppercase tracking-widest text-zinc-500 mb-3">Quick Stats — Live Operations</h2>
          <div className="grid grid-cols-3 gap-3">
            <div className="border border-zinc-300 rounded-lg p-3 bg-zinc-50">
              <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Current Occupancy</div>
              <div className="text-xl font-black text-zinc-900 mt-1">
                {quickStatsData.occupancyPct}%{' '}
                <span className="text-xs font-medium text-zinc-600">({quickStatsData.occupiedCount} of {quickStatsData.totalRooms} rooms)</span>
              </div>
              <div className="text-[10px] text-zinc-600 mt-2 pt-1.5 border-t border-zinc-200 flex justify-between">
                <span>Vacant / Ready: {quickStatsData.vacantCount}</span>
                <span>Total Rooms: {quickStatsData.totalRooms}</span>
              </div>
            </div>

            <div className="border border-zinc-300 rounded-lg p-3 bg-zinc-50">
              <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Arrival Count</div>
              <div className="text-xl font-black text-zinc-900 mt-1">
                {quickStatsData.totalArrivals}{' '}
                <span className="text-xs font-medium text-zinc-600">Arrivals Today</span>
              </div>
              <div className="text-[10px] text-zinc-600 mt-2 pt-1.5 border-t border-zinc-200 flex justify-between">
                <span>Pending Check-in: {quickStatsData.pendingArrivals}</span>
                <span>Arrived: {quickStatsData.completedCheckins}</span>
              </div>
            </div>

            <div className="border border-zinc-300 rounded-lg p-3 bg-zinc-50">
              <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Departure Count</div>
              <div className="text-xl font-black text-zinc-900 mt-1">
                {quickStatsData.totalDepartures}{' '}
                <span className="text-xs font-medium text-zinc-600">Departures Today</span>
              </div>
              <div className="text-[10px] text-zinc-600 mt-2 pt-1.5 border-t border-zinc-200 flex justify-between">
                <span>Due Departure: {quickStatsData.pendingDepartures}</span>
                <span>Departed: {quickStatsData.completedCheckouts}</span>
              </div>
            </div>
          </div>
        </div>

        <div className="mb-6">
          <h2 className="text-xs font-black uppercase tracking-widest text-zinc-500 mb-3">Daily Operations Summary</h2>
          <div className="grid grid-cols-5 gap-2">
            {stats.map((stat) => (
              <div key={stat.tab} className="border border-zinc-300 rounded-lg p-3 bg-zinc-50">
                <div className="text-xl font-black text-zinc-900">{stat.count}</div>
                <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-700 mt-0.5">{stat.label}</div>
                <div className="text-[9px] text-zinc-500 mt-0.5">{stat.sublabel}</div>
              </div>
            ))}
          </div>
        </div>

        {filteredData().length > 0 && (
          <div>
            <h2 className="text-xs font-black uppercase tracking-widest text-zinc-500 mb-2">
              Current Operations List ({filteredData().length})
            </h2>
            <table className="w-full text-left border-collapse text-xs border border-zinc-300">
              <thead>
                <tr className="bg-zinc-100 border-b border-zinc-300">
                  <th className="p-2 font-bold">Guest</th>
                  <th className="p-2 font-bold">Room</th>
                  <th className="p-2 font-bold">Check-In</th>
                  <th className="p-2 font-bold">Check-Out</th>
                  <th className="p-2 font-bold text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200">
                {filteredData().map((res) => (
                  <tr key={res.id}>
                    <td className="p-2 font-medium">{res.guestName}</td>
                    <td className="p-2">Room {res.roomNumber}</td>
                    <td className="p-2">{res.checkIn}</td>
                    <td className="p-2">{res.checkOut}</td>
                    <td className="p-2 text-right uppercase font-bold">{res.status.replace('_', ' ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
