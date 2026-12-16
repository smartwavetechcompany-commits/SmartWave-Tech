import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Award,
  BarChart2,
  CheckCircle2,
  Download,
  Eye,
  EyeOff,
  FileText,
  Info,
  KeyRound,
  Lock,
  Mail,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Star,
  Trash2,
  TrendingDown,
  TrendingUp,
  Upload,
  X,
} from 'lucide-react';
import { Area, AreaChart, ResponsiveContainer, Tooltip as RechartsTooltip, YAxis } from 'recharts';
import { toast } from 'sonner';
import { collection, getDocs } from 'firebase/firestore';
import { auth, db } from '../firebase';
import type {
  CompetitorBenchmark,
  Hotel,
  LedgerEntry,
  MorningFiveExpenseEntry,
  OooHistoryEntry,
  Reservation,
  ReviewIntegrationConfig,
  ReviewPlatformId,
  ReviewPlatformMetric,
  Room,
  RoomBlocking,
  UsaliExpenseGroup,
} from '../types';
import { cn, exportToCSV, formatCurrency } from '../utils';
import { canAccessMorningFive, hasPermission } from '../utils/permissions';
import { exportTableToPDF } from '../utils/pdfExport';
import { computeMorningFiveSnapshot } from '../modules/morningFive/morningFiveEngine';
import type {
  MorningFivePeriodPreset,
  MorningFiveSnapshot,
  MorningFiveSparklinePoint,
} from '../modules/morningFive/morningFiveTypes';

interface MorningFivePanelProps {
  hotel: Hotel | null;
  rooms: Room[];
  reservations: Reservation[];
  ledgerEntries: LedgerEntry[];
  blockings: RoomBlocking[];
  currency: 'NGN' | 'USD' | string;
  exchangeRate: number;
  profile: any;
  customRoles: any[];
  isLight?: boolean;
}

const PRESET_OPTIONS: Array<{ id: MorningFivePeriodPreset; label: string }> = [
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'today', label: 'Today (Live)' },
  { id: 'last7', label: 'Last 7 Days' },
  { id: 'mtd', label: 'MTD' },
  { id: 'custom', label: 'Custom' },
];

const USALI_CATEGORIES: Record<UsaliExpenseGroup, string[]> = {
  departmental: [
    'Rooms Payroll & Benefits',
    'Housekeeping & Laundry',
    'Guest Supplies & Amenities',
    'F&B Cost of Goods',
    'F&B Kitchen & Service Payroll',
    'Guest Transport & Other Dept Costs',
  ],
  undistributed: [
    'Admin & General',
    'Sales & Marketing',
    'Utilities (Power, Diesel, Water)',
    'Property Maintenance & Repairs',
    'IT, Telecom & Software',
    'Security & Insurance',
  ],
};

function formatDeltaBadge(
  val: number | null,
  suffix: string,
  isCurrency = false,
  currency: 'NGN' | 'USD' = 'NGN',
  exchangeRate = 1
) {
  if (val === null || val === undefined || Number.isNaN(val)) {
    return <span className="text-zinc-500 font-mono text-[11px]">—</span>;
  }
  const positive = val > 0;
  const zero = Math.abs(val) < 0.005;
  const Icon = positive ? TrendingUp : TrendingDown;
  const colorClass = zero ? 'text-zinc-400' : positive ? 'text-emerald-400' : 'text-rose-400';
  const sign = val > 0 ? '+' : '';
  const formatted = isCurrency
    ? `${sign}${formatCurrency(val, currency, exchangeRate)}`
    : `${sign}${val.toFixed(1)}${suffix}`;

  return (
    <span className={cn('inline-flex items-center gap-1 font-mono tabular-nums text-[11px]', colorClass)}>
      {!zero && <Icon size={11} />}
      <span>{formatted}</span>
    </span>
  );
}

function MiniSparkline({
  points,
  dataKey,
  stroke,
}: {
  points: MorningFiveSparklinePoint[];
  dataKey: 'occupancyPct' | 'adr' | 'revpar';
  stroke: string;
}) {
  const chartData = useMemo(
    () =>
      points.map((p) => ({
        date: p.date,
        value: typeof p[dataKey] === 'number' ? p[dataKey] : 0,
      })),
    [points, dataKey]
  );

  if (chartData.length < 2) return null;

  return (
    <div
      data-sparkline="true"
      className="m5-sparkline-wrap h-9 w-full mt-2 overflow-hidden relative"
      style={{ height: 36, minHeight: 36, width: '100%' }}
    >
      <ResponsiveContainer
        width="100%"
        height={36}
        minWidth={60}
        minHeight={34}
        debounce={50}
        initialDimension={{ width: 180, height: 36 }}
      >
        <AreaChart data={chartData} margin={{ top: 4, right: 2, bottom: 2, left: 2 }}>
          <defs>
            <linearGradient id={`m5_grad_${dataKey}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor={stroke} stopOpacity={0.28} />
              <stop offset="95%" stopColor={stroke} stopOpacity={0.0} />
            </linearGradient>
          </defs>
          <YAxis hide domain={[0, (dataMax: number) => (dataMax > 0 ? dataMax * 1.1 : 1)]} />
          <RechartsTooltip
            cursor={{ stroke: '#3f3f46', strokeWidth: 1 }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const row = payload[0]?.payload;
              return (
                <div className="bg-zinc-950 border border-zinc-700 px-2 py-1 rounded text-[10px] font-mono text-zinc-100 shadow-lg">
                  {row.date}: {Number(row.value || 0).toFixed(dataKey === 'occupancyPct' ? 1 : 2)}
                </div>
              );
            }}
          />
          <Area
            type="monotone"
            dataKey="value"
            stroke={stroke}
            strokeWidth={1.5}
            fill={`url(#m5_grad_${dataKey})`}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

function KpiInfoButton({ title, description }: { title: string; description: string }) {
  return (
    <span className="group relative inline-flex items-center">
      <button
        type="button"
        title={`${title}: ${description}`}
        aria-label={`${title} formula info`}
        className="text-zinc-500 hover:text-zinc-300 transition-colors p-0.5 rounded"
      >
        <Info size={13} />
      </button>
      <span className="pointer-events-none opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity duration-150 absolute z-30 bottom-full right-0 mb-2 w-64 p-2.5 rounded-lg bg-zinc-950 border border-zinc-700 text-[11px] leading-relaxed text-zinc-200 shadow-xl normal-case font-normal tracking-normal">
        <span className="block font-semibold text-zinc-50 mb-0.5">{title}</span>
        {description}
      </span>
    </span>
  );
}

export const MorningFivePanel: React.FC<MorningFivePanelProps> = ({
  hotel,
  rooms,
  reservations,
  ledgerEntries,
  blockings,
  currency,
  exchangeRate,
  profile,
  customRoles,
}) => {
  const displayCurrency: 'NGN' | 'USD' = currency === 'USD' ? 'USD' : 'NGN';
  const canViewMorningFive = canAccessMorningFive(profile, customRoles, hotel);
  const canViewFinancials = canViewMorningFive && hasPermission(profile, 'view_financial_kpis', customRoles);
  const canManageExpenses = canViewMorningFive && hasPermission(profile, 'manage_expense_data', customRoles);
  const canManageReviews = canViewMorningFive && hasPermission(profile, 'manage_review_integrations', customRoles);

  const [preset, setPreset] = useState<MorningFivePeriodPreset>('yesterday');
  const [customStart, setCustomStart] = useState<string>(() => {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    return d.toISOString().slice(0, 10);
  });
  const [customEnd, setCustomEnd] = useState<string>(() => {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
  });

  const [serverSnapshot, setServerSnapshot] = useState<MorningFiveSnapshot | null>(null);
  const [expenseEntries, setExpenseEntries] = useState<MorningFiveExpenseEntry[]>([]);
  const [reviewMetrics, setReviewMetrics] = useState<ReviewPlatformMetric[]>([]);
  const [reviewIntegrations, setReviewIntegrations] = useState<ReviewIntegrationConfig[]>([]);
  const [competitorBenchmarks, setCompetitorBenchmarks] = useState<CompetitorBenchmark[]>([]);
  const [oooHistory, setOooHistory] = useState<OooHistoryEntry[]>([]);

  const [loadingApi, setLoadingApi] = useState(false);
  const [recomputing, setRecomputing] = useState(false);
  const [dataSourceMode, setDataSourceMode] = useState<'server' | 'fallback' | 'cached'>('server');
  const [showChannelSection, setShowChannelSection] = useState(true);
  const [showUnpostedDetails, setShowUnpostedDetails] = useState(false);

  const [activeModal, setActiveModal] = useState<
    null | 'expenses' | 'reviews' | 'benchmarks' | 'email'
  >(null);

  // Expense form state
  const [expDate, setExpDate] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [expGroup, setExpGroup] = useState<UsaliExpenseGroup>('departmental');
  const [expCategory, setExpCategory] = useState<string>(USALI_CATEGORIES.departmental[0]);
  const [expAmount, setExpAmount] = useState<string>('');
  const [expDesc, setExpDesc] = useState<string>('');
  const [expExcluded, setExpExcluded] = useState<boolean>(false);
  const [expCsvText, setExpCsvText] = useState<string>('');
  const [savingExp, setSavingExp] = useState(false);

  // Review form state
  const [revTab, setRevTab] = useState<'manual' | 'api'>('manual');
  const [revPlatform, setRevPlatform] = useState<ReviewPlatformId>('google');
  const [revScale, setRevScale] = useState<5 | 10>(5);
  const [revRating, setRevRating] = useState<string>('');
  const [revCount, setRevCount] = useState<string>('');
  const [revPrevRating, setRevPrevRating] = useState<string>('');
  const [intPlaceId, setIntPlaceId] = useState<string>('');
  const [intApiKey, setIntApiKey] = useState<string>('');
  const [showIntApiKey, setShowIntApiKey] = useState<boolean>(false);
  const [editingApiKey, setEditingApiKey] = useState<boolean>(false);
  const [confirmRemoveCredentials, setConfirmRemoveCredentials] = useState<boolean>(false);
  const [testingRevApi, setTestingRevApi] = useState<boolean>(false);
  const [removingRevCreds, setRemovingRevCreds] = useState<boolean>(false);
  const [revApiFeedback, setRevApiFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [savingRev, setSavingRev] = useState(false);

  // Benchmark form state
  const [benchPeriodDate, setBenchPeriodDate] = useState<string>(() => {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
  });
  const [benchSetName, setBenchSetName] = useState<string>('Local Luxury / Boutique Comp Set');
  const [benchOcc, setBenchOcc] = useState<string>('');
  const [benchAdr, setBenchAdr] = useState<string>('');
  const [benchRevpar, setBenchRevpar] = useState<string>('');
  const [savingBench, setSavingBench] = useState(false);

  // Email config form state
  const [emailEnabled, setEmailEnabled] = useState(false);
  const [emailRecipientsText, setEmailRecipientsText] = useState('');
  const [emailHour, setEmailHour] = useState(7);
  const [testEmailAddress, setTestEmailAddress] = useState<string>(() => profile?.email || '');
  const [emailFeedback, setEmailFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [savingEmail, setSavingEmail] = useState(false);

  const getToken = useCallback(async () => {
    const user = auth.currentUser;
    if (!user) return null;
    return user.getIdToken();
  }, []);

  const cacheStorageKey = useMemo(() => {
    if (!hotel?.id) return '';
    return `m5_snapshot_cache_${hotel.id}_${preset}_${canViewFinancials ? 'fin' : 'occ'}`;
  }, [hotel?.id, preset, canViewFinancials]);

  const loadFallbackCollections = useCallback(async () => {
    if (!hotel?.id || !canViewMorningFive) return;
    try {
      const [oooSnap, revSnap, intSnap, benchSnap, expSnap] = await Promise.all([
        getDocs(collection(db, 'hotels', hotel.id, 'oooHistory')).catch(() => null),
        getDocs(collection(db, 'hotels', hotel.id, 'reviewMetrics')).catch(() => null),
        getDocs(collection(db, 'hotels', hotel.id, 'reviewIntegrations')).catch(() => null),
        getDocs(collection(db, 'hotels', hotel.id, 'competitorBenchmarks')).catch(() => null),
        canViewFinancials || canManageExpenses
          ? getDocs(collection(db, 'hotels', hotel.id, 'expenseEntries')).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (oooSnap) setOooHistory(oooSnap.docs.map((d) => ({ id: d.id, ...d.data() } as OooHistoryEntry)));
      if (revSnap) setReviewMetrics(revSnap.docs.map((d) => ({ id: d.id, ...d.data() } as ReviewPlatformMetric)));
      if (intSnap) {
        setReviewIntegrations(
          intSnap.docs.map((d) => {
            const raw = d.data() || {};
            return {
              id: d.id,
              hotelId: String(raw.hotelId || hotel.id),
              platform: raw.platform || d.id,
              platformLabel: raw.platformLabel || d.id,
              enabled: Boolean(raw.enabled),
              externalPropertyId: raw.externalPropertyId || undefined,
              hasApiKey: Boolean(raw.hasApiKey && raw.maskedApiKey),
              maskedApiKey: raw.hasApiKey && raw.maskedApiKey ? String(raw.maskedApiKey) : undefined,
              syncStatus: raw.syncStatus || 'not_configured',
              lastSyncError: raw.lastSyncError || undefined,
              lastSyncedAt: raw.lastSyncedAt || undefined,
              lastTestedAt: raw.lastTestedAt || undefined,
              updatedAt: raw.updatedAt || '',
              updatedBy: raw.updatedBy || undefined,
            } as ReviewIntegrationConfig;
          })
        );
      }
      if (benchSnap) setCompetitorBenchmarks(benchSnap.docs.map((d) => ({ id: d.id, ...d.data() } as CompetitorBenchmark)));
      if (expSnap) setExpenseEntries(expSnap.docs.map((d) => ({ id: d.id, ...d.data() } as MorningFiveExpenseEntry)));
    } catch {
      // Silent safe fallback
    }
  }, [hotel?.id, canViewMorningFive, canViewFinancials, canManageExpenses]);

  const fetchMorningFiveFromServer = useCallback(async () => {
    if (!hotel?.id || !canViewMorningFive) return;
    setLoadingApi(true);
    try {
      const token = await getToken();
      if (!token) throw new Error('Missing auth token');

      const qs = new URLSearchParams({ preset });
      if (preset === 'custom') {
        qs.set('startDate', customStart);
        qs.set('endDate', customEnd);
      }

      const resp = await fetch(`/api/morning-five/${encodeURIComponent(hotel.id)}?${qs.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      if (!json?.ok || !json?.snapshot) throw new Error('Invalid snapshot payload');

      setServerSnapshot(json.snapshot);
      if (Array.isArray(json.expenseEntries)) setExpenseEntries(json.expenseEntries);
      if (Array.isArray(json.reviewMetrics)) setReviewMetrics(json.reviewMetrics);
      if (Array.isArray(json.reviewIntegrations)) setReviewIntegrations(json.reviewIntegrations);
      if (Array.isArray(json.competitorBenchmarks)) setCompetitorBenchmarks(json.competitorBenchmarks);
      if (json.emailConfig) {
        setEmailEnabled(Boolean(json.emailConfig.enabled));
        setEmailRecipientsText(
          Array.isArray(json.emailConfig.recipients) ? json.emailConfig.recipients.join(', ') : ''
        );
        setEmailHour(Number(json.emailConfig.sendHourLocal ?? 7));
      }

      setDataSourceMode('server');
      if (cacheStorageKey) {
        try {
          localStorage.setItem(cacheStorageKey, JSON.stringify(json.snapshot));
        } catch {}
      }
    } catch {
      await loadFallbackCollections();
      if (cacheStorageKey && rooms.length === 0) {
        try {
          const cached = localStorage.getItem(cacheStorageKey);
          if (cached) {
            setServerSnapshot(JSON.parse(cached));
            setDataSourceMode('cached');
            return;
          }
        } catch {}
      }
      setDataSourceMode('fallback');
    } finally {
      setLoadingApi(false);
    }
  }, [
    hotel?.id,
    canViewMorningFive,
    preset,
    customStart,
    customEnd,
    getToken,
    cacheStorageKey,
    loadFallbackCollections,
    rooms.length,
  ]);

  useEffect(() => {
    fetchMorningFiveFromServer();
  }, [fetchMorningFiveFromServer]);

  const localComputedSnapshot = useMemo(() => {
    if (!hotel || !canViewMorningFive) return null;
    try {
      return computeMorningFiveSnapshot({
        hotel,
        rooms,
        reservations,
        ledgerEntries,
        roomBlockings: blockings,
        oooHistory,
        expenseEntries: canViewFinancials ? expenseEntries : [],
        reviewMetrics,
        reviewIntegrations,
        competitorBenchmarks,
        preset,
        startDate: preset === 'custom' ? customStart : undefined,
        endDate: preset === 'custom' ? customEnd : undefined,
      });
    } catch {
      return null;
    }
  }, [
    hotel,
    canViewMorningFive,
    canViewFinancials,
    rooms,
    reservations,
    ledgerEntries,
    blockings,
    oooHistory,
    expenseEntries,
    reviewMetrics,
    reviewIntegrations,
    competitorBenchmarks,
    preset,
    customStart,
    customEnd,
  ]);

  const activeSnapshot =
    dataSourceMode === 'server' && serverSnapshot ? serverSnapshot : localComputedSnapshot || serverSnapshot;

  const currentReviewIntegration = useMemo(
    () => reviewIntegrations.find((c) => c.platform === revPlatform) || null,
    [reviewIntegrations, revPlatform]
  );

  useEffect(() => {
    const existing = reviewMetrics.find((m) => m.platform === revPlatform);
    const cfg = reviewIntegrations.find((c) => c.platform === revPlatform);
    if (existing) {
      setRevScale(existing.scaleMax === 10 ? 10 : 5);
      setRevRating(String(existing.ratingRaw));
      setRevCount(String(existing.reviewCount));
      setRevPrevRating(
        existing.previousRatingRaw !== undefined ? String(existing.previousRatingRaw) : ''
      );
    } else {
      setRevScale(revPlatform === 'booking_com' ? 10 : 5);
      setRevRating('');
      setRevCount('');
      setRevPrevRating('');
    }
    setIntPlaceId(cfg?.externalPropertyId || '');
    setIntApiKey('');
    setShowIntApiKey(false);
    setEditingApiKey(!cfg?.hasApiKey);
    setConfirmRemoveCredentials(false);
    setRevApiFeedback(null);
  }, [revPlatform, hotel?.id, reviewMetrics, reviewIntegrations]);

  if (!canViewMorningFive || !hotel) {
    return null;
  }

  const handleManualRecompute = async () => {
    if (!canViewFinancials) {
      toast.error('Recomputing closed snapshots requires View Financial KPIs permission.');
      return;
    }
    setRecomputing(true);
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required.');
      const resp = await fetch(`/api/morning-five/${encodeURIComponent(hotel.id)}/recompute`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          preset,
          startDate: preset === 'custom' ? customStart : undefined,
          endDate: preset === 'custom' ? customEnd : undefined,
        }),
      });
      const json = await resp.json();
      if (!resp.ok || !json?.ok) throw new Error(json?.error || 'Recompute failed.');
      setServerSnapshot(json.snapshot);
      setDataSourceMode('server');
      toast.success(`Morning Five snapshot recomputed for ${json.snapshot?.window?.label || 'period'}.`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to recompute snapshot.');
    } finally {
      setRecomputing(false);
    }
  };

  const handleSaveExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageExpenses) return;
    setSavingExp(true);
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required.');
      const resp = await fetch(`/api/morning-five/${encodeURIComponent(hotel.id)}/expenses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          date: expDate,
          usaliGroup: expGroup,
          category: expCategory,
          amount: Number(expAmount),
          description: expDesc,
          excludedFromGop: expExcluded,
        }),
      });
      const json = await resp.json();
      if (!resp.ok || !json?.ok) throw new Error(json?.error || 'Failed to save expense.');
      toast.success('Operating expense saved.');
      setExpAmount('');
      setExpDesc('');
      await fetchMorningFiveFromServer();
    } catch (err: any) {
      toast.error(err?.message || 'Could not save expense.');
    } finally {
      setSavingExp(false);
    }
  };

  const handleDeleteExpense = async (entryId: string) => {
    if (!canManageExpenses) return;
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required.');
      const resp = await fetch(
        `/api/morning-five/${encodeURIComponent(hotel.id)}/expenses/${encodeURIComponent(entryId)}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }
      );
      const json = await resp.json();
      if (!resp.ok || !json?.ok) throw new Error(json?.error || 'Delete failed.');
      toast.success('Expense entry deleted.');
      await fetchMorningFiveFromServer();
    } catch (err: any) {
      toast.error(err?.message || 'Failed to delete expense.');
    }
  };

  const handleImportExpensesCsv = async () => {
    if (!canManageExpenses) return;
    const lines = expCsvText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      toast.error('Paste CSV rows formatted as: YYYY-MM-DD,departmental|undistributed,Category,Amount,Description');
      return;
    }
    const rows = lines
      .filter((line) => !line.toLowerCase().startsWith('date,'))
      .map((line) => {
        const parts = line.split(',').map((s) => s.trim());
        return {
          date: parts[0],
          usaliGroup: parts[1] === 'departmental' ? 'departmental' : 'undistributed',
          category: parts[2] || 'General Operating Expense',
          amount: Number(parts[3]),
          description: parts[4] || '',
          excludedFromGop: parts[5]?.toLowerCase() === 'true',
        };
      });

    setSavingExp(true);
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required.');
      const resp = await fetch(`/api/morning-five/${encodeURIComponent(hotel.id)}/expenses/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ rows }),
      });
      const json = await resp.json();
      if (!resp.ok || !json?.ok) throw new Error(json?.errors?.[0] || json?.error || 'Import failed.');
      toast.success(`Imported ${json.importedCount} expense entries.`);
      setExpCsvText('');
      await fetchMorningFiveFromServer();
    } catch (err: any) {
      toast.error(err?.message || 'Failed to import CSV rows.');
    } finally {
      setSavingExp(false);
    }
  };

  const handleSaveManualReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageReviews) return;
    setSavingRev(true);
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required.');
      const resp = await fetch(`/api/morning-five/${encodeURIComponent(hotel.id)}/reviews/manual`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          platform: revPlatform,
          scaleMax: revScale,
          ratingRaw: Number(revRating),
          reviewCount: Number(revCount),
          previousRatingRaw: revPrevRating.trim() ? Number(revPrevRating) : undefined,
        }),
      });
      const json = await resp.json();
      if (!resp.ok || !json?.ok) throw new Error(json?.error || 'Failed to save review score.');
      toast.success('Review score updated.');
      await fetchMorningFiveFromServer();
    } catch (err: any) {
      toast.error(err?.message || 'Failed to save review score.');
    } finally {
      setSavingRev(false);
    }
  };

  const handleSaveAndSyncReviewApi = async (triggerSync: boolean) => {
    if (!canManageReviews || !hotel?.id) return;
    const trimmedPlaceId = intPlaceId.trim();
    const trimmedKey = intApiKey.trim();

    if (revPlatform === 'google') {
      if (!trimmedPlaceId) {
        const msg = 'Please enter a Google Place ID.';
        setRevApiFeedback({ type: 'error', message: msg });
        toast.error(msg);
        return;
      }
      if (triggerSync && !trimmedKey && !currentReviewIntegration?.hasApiKey) {
        const msg = 'Please enter this hotel’s Google Places API Key and Place ID to sync.';
        setRevApiFeedback({ type: 'error', message: msg });
        toast.error(msg);
        return;
      }
    }

    setSavingRev(true);
    setRevApiFeedback(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required.');

      if (triggerSync) {
        const syncResp = await fetch(`/api/morning-five/${encodeURIComponent(hotel.id)}/reviews/sync`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            hotelId: hotel.id,
            platform: revPlatform,
            externalPropertyId: trimmedPlaceId,
            ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          }),
        });
        const syncJson = await syncResp.json();
        if (!syncResp.ok || !syncJson?.ok) {
          throw new Error(syncJson?.error || 'Official API sync failed.');
        }
        const msg = `Synced ${syncJson.metric?.platformLabel || revPlatform}: ${Number(
          syncJson.metric?.ratingRaw ?? 0
        ).toFixed(2)} / 5 (${syncJson.metric?.reviewCount ?? 0} reviews).`;
        setRevApiFeedback({ type: 'success', message: msg });
        setIntApiKey('');
        setShowIntApiKey(false);
        setEditingApiKey(false);
        toast.success(msg);
      } else {
        const saveResp = await fetch(
          `/api/morning-five/${encodeURIComponent(hotel.id)}/reviews/integration`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              hotelId: hotel.id,
              platform: revPlatform,
              enabled: Boolean(trimmedPlaceId),
              externalPropertyId: trimmedPlaceId,
              ...(trimmedKey ? { apiKey: trimmedKey } : {}),
            }),
          }
        );
        const saveJson = await saveResp.json();
        if (!saveResp.ok || !saveJson?.ok) throw new Error(saveJson?.error || 'Failed to save connector.');
        const msg = trimmedKey
          ? 'Google Place ID and encrypted API key saved for this hotel.'
          : 'Platform identifier saved.';
        setRevApiFeedback({ type: 'success', message: msg });
        setIntApiKey('');
        setShowIntApiKey(false);
        if (saveJson?.config?.hasApiKey) setEditingApiKey(false);
        toast.success(msg);
      }
      await fetchMorningFiveFromServer();
    } catch (err: any) {
      const msg = err?.message || 'Connector operation failed.';
      setRevApiFeedback({ type: 'error', message: msg });
      toast.error(msg);
    } finally {
      setSavingRev(false);
    }
  };

  const handleTestReviewApiConnection = async () => {
    if (!canManageReviews || !hotel?.id) return;
    const trimmedPlaceId = intPlaceId.trim();
    const trimmedKey = intApiKey.trim();

    if (!trimmedPlaceId) {
      const msg = 'Enter a Google Place ID before testing the connection.';
      setRevApiFeedback({ type: 'error', message: msg });
      toast.error(msg);
      return;
    }
    if (!trimmedKey && !currentReviewIntegration?.hasApiKey) {
      const msg = 'Enter this hotel’s Google Places API Key before testing the connection.';
      setRevApiFeedback({ type: 'error', message: msg });
      toast.error(msg);
      return;
    }

    setTestingRevApi(true);
    setRevApiFeedback(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required.');
      const resp = await fetch(`/api/morning-five/${encodeURIComponent(hotel.id)}/reviews/test`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          hotelId: hotel.id,
          platform: revPlatform,
          externalPropertyId: trimmedPlaceId,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        }),
      });
      const json = await resp.json();
      if (!resp.ok || !json?.ok) {
        throw new Error(json?.error || 'Google Places API connection test failed.');
      }
      const msg = `Connection verified (${json.details?.placeId || trimmedPlaceId}): ${Number(
        json.details?.rating ?? 0
      ).toFixed(2)} / 5 across ${json.details?.reviewCount ?? 0} reviews.`;
      setRevApiFeedback({ type: 'success', message: msg });
      toast.success('Google Places API (New) connection verified.');
      await fetchMorningFiveFromServer();
    } catch (err: any) {
      const msg = err?.message || 'Connection test failed.';
      setRevApiFeedback({ type: 'error', message: msg });
      toast.error(msg);
    } finally {
      setTestingRevApi(false);
    }
  };

  const handleRemoveReviewCredentials = async () => {
    if (!canManageReviews || !hotel?.id) return;
    setRemovingRevCreds(true);
    setRevApiFeedback(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required.');
      const resp = await fetch(
        `/api/morning-five/${encodeURIComponent(hotel.id)}/reviews/credentials/${encodeURIComponent(revPlatform)}`,
        {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${token}`,
          },
        }
      );
      const json = await resp.json();
      if (!resp.ok || !json?.ok) {
        throw new Error(json?.error || 'Failed to remove stored API credentials.');
      }
      setIntApiKey('');
      setShowIntApiKey(false);
      setEditingApiKey(true);
      setConfirmRemoveCredentials(false);
      const msg = 'Stored Google Places API credentials removed for this hotel.';
      setRevApiFeedback({ type: 'success', message: msg });
      toast.success(msg);
      await fetchMorningFiveFromServer();
    } catch (err: any) {
      const msg = err?.message || 'Failed to remove API credentials.';
      setRevApiFeedback({ type: 'error', message: msg });
      toast.error(msg);
    } finally {
      setRemovingRevCreds(false);
    }
  };

  const handleSaveBenchmark = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageExpenses && !canViewFinancials) return;
    setSavingBench(true);
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required.');
      const resp = await fetch(`/api/morning-five/${encodeURIComponent(hotel.id)}/benchmarks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          periodDate: benchPeriodDate,
          compSetName: benchSetName,
          compOccupancyPct: benchOcc.trim() ? Number(benchOcc) : null,
          compAdr: benchAdr.trim() ? Number(benchAdr) : null,
          compRevpar: benchRevpar.trim() ? Number(benchRevpar) : null,
        }),
      });
      const json = await resp.json();
      if (!resp.ok || !json?.ok) throw new Error(json?.error || 'Failed to save benchmark.');
      toast.success('Competitor benchmark saved.');
      setActiveModal(null);
      await fetchMorningFiveFromServer();
    } catch (err: any) {
      toast.error(err?.message || 'Could not save benchmark.');
    } finally {
      setSavingBench(false);
    }
  };

  const handleSaveEmailConfig = async (sendTestOnly = false) => {
    if (!canViewFinancials || !hotel?.id) return;
    setEmailFeedback(null);
    if (sendTestOnly && !testEmailAddress.trim()) {
      const msg = 'Enter a recipient email address to send a test digest.';
      setEmailFeedback({ type: 'error', message: msg });
      toast.error(msg);
      return;
    }

    setSavingEmail(true);
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required.');
      if (sendTestOnly) {
        const resp = await fetch(`/api/morning-five/${encodeURIComponent(hotel.id)}/email/send-test`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            hotelId: hotel.id,
            recipientEmail: testEmailAddress.trim(),
            preset,
          }),
        });
        const json = await resp.json();
        if (!resp.ok || !json?.ok) throw new Error(json?.error || 'Test email failed.');
        const msg = `Test Morning Five digest sent to ${testEmailAddress.trim()}.`;
        setEmailFeedback({ type: 'success', message: msg });
        toast.success(msg);
      } else {
        const recipients = emailRecipientsText
          .split(/[\s,;]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const resp = await fetch(`/api/morning-five/${encodeURIComponent(hotel.id)}/email/config`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            hotelId: hotel.id,
            enabled: emailEnabled,
            recipients,
            sendHourLocal: emailHour,
          }),
        });
        const json = await resp.json();
        if (!resp.ok || !json?.ok) throw new Error(json?.error || 'Could not save digest settings.');
        const msg = 'Morning Five daily digest configuration saved.';
        setEmailFeedback({ type: 'success', message: msg });
        toast.success(msg);
      }
    } catch (err: any) {
      const msg = err?.message || 'Email operation failed.';
      setEmailFeedback({ type: 'error', message: msg });
      toast.error(msg);
    } finally {
      setSavingEmail(false);
    }
  };

  const handleExportMorningFiveCSV = () => {
    if (!activeSnapshot) return;
    const c = activeSnapshot.current;
    const rows: Array<{ Metric: string; Value: string; Context: string }> = [
      {
        Metric: '01 Occupancy %',
        Value: c.occupancyPct !== null ? `${c.occupancyPct.toFixed(1)}%` : '-',
        Context: `${c.roomsSold} sold / ${c.roomsAvailable} avail (${c.oooRoomNights} OOO, ${c.compRooms} comp)`,
      },
    ];
    if (canViewFinancials) {
      rows.push(
        {
          Metric: '02 ADR',
          Value: c.adr !== null ? c.adr.toFixed(2) : '-',
          Context: `Net Room Revenue ${Number(c.netRoomRevenue || 0).toFixed(2)}`,
        },
        {
          Metric: '03 RevPAR',
          Value: c.revpar !== null ? c.revpar.toFixed(2) : '-',
          Context: `ADR x Occupancy (${c.roomsAvailable} available room-nights)`,
        },
        {
          Metric: '04 GOP % (MTD)',
          Value:
            activeSnapshot.gopMtd.hasExpenseData && activeSnapshot.gopMtd.gopPct !== null
              ? `${activeSnapshot.gopMtd.gopPct.toFixed(1)}%`
              : 'Needs expense data',
          Context: `MTD Rev ${Number(activeSnapshot.gopMtd.mtdTotalNetRevenue || 0).toFixed(2)} vs OpEx ${Number(activeSnapshot.gopMtd.totalOperatingExpenses || 0).toFixed(2)}`,
        }
      );
    }
    rows.push({
      Metric: '05 Review Score',
      Value:
        activeSnapshot.reviews.hasReviewData && activeSnapshot.reviews.weightedScoreOutOf5 !== null
          ? `${activeSnapshot.reviews.weightedScoreOutOf5.toFixed(2)}/5 (${activeSnapshot.reviews.weightedScoreOutOf10?.toFixed(2)}/10)`
          : '-',
      Context: `${activeSnapshot.reviews.totalReviews} aggregate reviews`,
    });

    exportToCSV(rows, `morning_five_${activeSnapshot.window.endDate}.csv`);
    toast.success('Morning Five exported as CSV.');
  };

  const handleExportMorningFivePDF = () => {
    if (!activeSnapshot) return;
    const c = activeSnapshot.current;
    const rows: (string | number)[][] = [
      [
        '01 Occupancy %',
        c.occupancyPct !== null ? `${c.occupancyPct.toFixed(1)}%` : '-',
        `${c.roomsSold} sold / ${c.roomsAvailable} available`,
      ],
    ];
    if (canViewFinancials) {
      rows.push(
        [
          '02 ADR',
          c.adr !== null ? formatCurrency(c.adr, displayCurrency, exchangeRate).replace(/₦/g, 'NGN ') : '-',
          `Net Room Rev: ${formatCurrency(c.netRoomRevenue || 0, displayCurrency, exchangeRate).replace(/₦/g, 'NGN ')}`,
        ],
        [
          '03 RevPAR',
          c.revpar !== null ? formatCurrency(c.revpar, displayCurrency, exchangeRate).replace(/₦/g, 'NGN ') : '-',
          'Room Revenue / Available Rooms',
        ],
        [
          '04 GOP % (MTD)',
          activeSnapshot.gopMtd.hasExpenseData && activeSnapshot.gopMtd.gopPct !== null
            ? `${activeSnapshot.gopMtd.gopPct.toFixed(1)}%`
            : 'Needs expense data',
          `${activeSnapshot.gopMtd.month} MTD`,
        ]
      );
    }
    rows.push([
      '05 Review Score',
      activeSnapshot.reviews.weightedScoreOutOf5 !== null
        ? `${activeSnapshot.reviews.weightedScoreOutOf5.toFixed(2)} / 5`
        : '-',
      `${activeSnapshot.reviews.totalReviews} reviews across ${activeSnapshot.reviews.platforms.length} sources`,
    ]);

    exportTableToPDF({
      title: 'The Morning Five — Daily Executive KPIs',
      subtitle: `${activeSnapshot.window.label} · ${activeSnapshot.window.timezone}`,
      hotelName: hotel.name || 'Hotel Property',
      hotelAddress: hotel.branding?.address,
      hotelPhone: hotel.branding?.phone,
      hotelEmail: hotel.branding?.email,
      generatedBy: profile?.displayName || profile?.name || profile?.email || 'Authorized Staff',
      currency: displayCurrency,
      filename: `morning_five_${activeSnapshot.window.endDate}.pdf`,
      headers: ['KPI', 'Value', 'Breakdown'],
      rows,
    });
    toast.success('Morning Five exported as PDF.');
  };

  if (!activeSnapshot) {
    return (
      <section className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6 animate-pulse">
        <div className="h-5 w-48 bg-zinc-800 rounded mb-4" />
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
          {Array.from({ length: 5 }).map((_, idx) => (
            <div key={idx} className="h-36 bg-zinc-950/60 border border-zinc-800 rounded-xl" />
          ))}
        </div>
      </section>
    );
  }

  const cur = activeSnapshot.current;
  const gop = activeSnapshot.gopMtd;
  const rev = activeSnapshot.reviews;
  const bench = activeSnapshot.benchmarks;

  return (
    <section
      aria-label="The Morning Five Daily KPI Panel"
      className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4 sm:p-6 space-y-5 print:hidden"
    >
      {/* Header & Controls */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4 border-b border-zinc-800/80 pb-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base sm:text-lg font-bold text-zinc-50 tracking-tight">
              The Morning Five
            </h2>
            <span className="text-xs text-zinc-500">·</span>
            <span className="text-xs font-medium text-emerald-400">
              {activeSnapshot.window.label}
            </span>
          </div>
          <p className="text-[11px] text-zinc-400 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono tabular-nums">
            <span>TZ: {activeSnapshot.window.timezone}</span>
            <span>·</span>
            <span>
              As of{' '}
              {new Date(activeSnapshot.asOfTimestamp).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </span>
            <span>·</span>
            <span>
              {dataSourceMode === 'server'
                ? 'Authoritative snapshot'
                : dataSourceMode === 'cached'
                  ? 'Offline cached snapshot'
                  : 'Live fallback'}
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center bg-zinc-950 border border-zinc-800 rounded-xl p-1 gap-0.5">
            {PRESET_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setPreset(opt.id)}
                className={cn(
                  'px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors cursor-pointer',
                  preset === opt.id
                    ? 'bg-emerald-500/20 text-emerald-400'
                    : 'text-zinc-400 hover:text-zinc-100'
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {preset === 'custom' && (
            <div className="inline-flex items-center gap-1.5 bg-zinc-950 border border-zinc-800 rounded-xl px-2.5 py-1 text-xs">
              <input
                type="date"
                value={customStart}
                onChange={(e) => setCustomStart(e.target.value)}
                className="bg-transparent text-zinc-200 font-mono text-[11px] focus:outline-none"
              />
              <span className="text-zinc-600">to</span>
              <input
                type="date"
                value={customEnd}
                onChange={(e) => setCustomEnd(e.target.value)}
                className="bg-transparent text-zinc-200 font-mono text-[11px] focus:outline-none"
              />
            </div>
          )}

          {canViewFinancials && (
            <button
              type="button"
              onClick={handleManualRecompute}
              disabled={recomputing || loadingApi}
              title="Recompute immutable historical snapshot with audit timestamp"
              className="px-2.5 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw
                size={13}
                className={recomputing || loadingApi ? 'animate-spin text-emerald-400' : ''}
              />
              <span>Recompute</span>
            </button>
          )}
          {canManageExpenses && (
            <button
              type="button"
              onClick={() => setActiveModal('expenses')}
              className="px-2.5 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Plus size={13} className="text-emerald-400" />
              <span>Expenses</span>
            </button>
          )}
          {canManageReviews && (
            <button
              type="button"
              onClick={() => setActiveModal('reviews')}
              className="px-2.5 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Star size={13} className="text-amber-400" />
              <span>Reviews</span>
            </button>
          )}
          {(canManageExpenses || canViewFinancials) && (
            <button
              type="button"
              onClick={() => setActiveModal('benchmarks')}
              className="px-2.5 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <SlidersHorizontal size={13} className="text-cyan-400" />
              <span>Comp Set</span>
            </button>
          )}
          {canViewFinancials && (
            <button
              type="button"
              onClick={() => setActiveModal('email')}
              title="Configure Morning Five Executive Brief Email"
              className="px-2.5 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Mail size={13} className="text-blue-400" />
              <span>Brief</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleExportMorningFiveCSV}
            title="Export Morning Five CSV"
            className="p-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 transition-colors cursor-pointer"
          >
            <Download size={14} />
          </button>
          <button
            type="button"
            onClick={handleExportMorningFivePDF}
            title="Export Morning Five PDF"
            className="p-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 transition-colors cursor-pointer"
          >
            <FileText size={14} />
          </button>
        </div>
      </div>

      {/* Data Quality Warning Banner (FX-H) */}
      {(activeSnapshot.dataQuality.unpostedRoomNightsCount > 0 ||
        (canViewFinancials && !activeSnapshot.dataQuality.reconciledToKobo)) && (
        <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-start gap-2.5 text-xs text-amber-200">
            <AlertTriangle size={16} className="text-amber-400 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-amber-300">Data Quality Audit: </span>
              {activeSnapshot.dataQuality.unpostedRoomNightsCount > 0 && (
                <span>
                  {activeSnapshot.dataQuality.unpostedRoomNightsCount} stayed room-night(s) have no posted
                  room charge and are excluded from Rooms Sold / Revenue.{' '}
                </span>
              )}
              {canViewFinancials && !activeSnapshot.dataQuality.reconciledToKobo && (
                <span>
                  Folio vs accrual variance:{' '}
                  {formatCurrency(
                    activeSnapshot.dataQuality.reconciliationDiff,
                    displayCurrency,
                    exchangeRate
                  )}
                  .
                </span>
              )}
            </div>
          </div>
          {activeSnapshot.dataQuality.issues.length > 0 && (
            <button
              type="button"
              onClick={() => setShowUnpostedDetails((prev) => !prev)}
              className="text-[11px] font-semibold text-amber-300 hover:underline self-end sm:self-center shrink-0 cursor-pointer"
            >
              {showUnpostedDetails ? 'Hide details' : `Inspect (${activeSnapshot.dataQuality.issues.length})`}
            </button>
          )}
        </div>
      )}

      {showUnpostedDetails && activeSnapshot.dataQuality.issues.length > 0 && (
        <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-3 text-xs text-zinc-300 max-h-40 overflow-y-auto space-y-1 font-mono">
          {activeSnapshot.dataQuality.issues.slice(0, 30).map((iss, idx) => (
            <div
              key={`${iss.date}_${idx}`}
              className="flex items-center justify-between gap-2 py-0.5 border-b border-zinc-900 last:border-0"
            >
              <span>{iss.message}</span>
              <span className="text-zinc-500">{iss.date}</span>
            </div>
          ))}
        </div>
      )}

      {/* THE FIVE KPI CARDS */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        {/* 01 Occupancy % */}
        <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                01 · Occupancy
              </span>
              <KpiInfoButton
                title="Occupancy % (D2)"
                description="Paid rooms sold divided by rooms available (total sellable rooms minus out-of-order / blocked rooms for each night). Complimentary / house-use rooms are excluded from sold count."
              />
            </div>
            <div className="text-2xl sm:text-3xl font-bold text-zinc-50 font-mono tabular-nums tracking-tight">
              {cur.occupancyPct !== null ? `${cur.occupancyPct.toFixed(1)}%` : '-'}
            </div>
            <div className="text-[11px] text-zinc-400 mt-1 font-mono tabular-nums">
              {cur.roomsSold} sold / {cur.roomsAvailable} avail
              {cur.oooRoomNights > 0 ? ` · ${cur.oooRoomNights} OOO` : ''}
              {cur.compRooms > 0 ? ` · ${cur.compRooms} comp` : ''}
            </div>
          </div>

          <div className="mt-3 pt-2.5 border-t border-zinc-800/80 space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-zinc-500">vs Prev</span>
              {formatDeltaBadge(activeSnapshot.vsPrevious.occupancyPctDelta, ' pp')}
            </div>
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-zinc-500">vs YoY</span>
              {formatDeltaBadge(activeSnapshot.vsYoy.occupancyPctDelta, ' pp')}
            </div>
            <MiniSparkline points={activeSnapshot.sparkline30d} dataKey="occupancyPct" stroke="#38bdf8" />
          </div>
        </div>

        {/* 02 ADR */}
        <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                02 · ADR
              </span>
              <KpiInfoButton
                title="Average Daily Rate (D4)"
                description="Net room revenue (exclusive of VAT/LCT using each booking's tax snapshot, after room discounts & rate transfers, excluding F&B/extras) divided by paid rooms sold."
              />
            </div>
            {canViewFinancials ? (
              <>
                <div className="text-2xl sm:text-3xl font-bold text-zinc-50 font-mono tabular-nums tracking-tight truncate">
                  {cur.adr !== null ? formatCurrency(cur.adr, displayCurrency, exchangeRate) : '-'}
                </div>
                <div className="text-[11px] text-zinc-400 mt-1 font-mono tabular-nums truncate">
                  Net Room Rev: {formatCurrency(cur.netRoomRevenue || 0, displayCurrency, exchangeRate)}
                </div>
              </>
            ) : (
              <div className="py-4 flex items-center gap-2 text-xs text-zinc-500">
                <Lock size={14} />
                <span>Restricted (Financial KPIs)</span>
              </div>
            )}
          </div>

          <div className="mt-3 pt-2.5 border-t border-zinc-800/80 space-y-1">
            {canViewFinancials ? (
              <>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-zinc-500">vs Prev</span>
                  {formatDeltaBadge(activeSnapshot.vsPrevious.adrDeltaPct, '%')}
                </div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-zinc-500">vs YoY</span>
                  {formatDeltaBadge(activeSnapshot.vsYoy.adrDeltaPct, '%')}
                </div>
                <MiniSparkline points={activeSnapshot.sparkline30d} dataKey="adr" stroke="#10b981" />
              </>
            ) : (
              <div className="text-[11px] text-zinc-600">Requires view_financial_kpis</div>
            )}
          </div>
        </div>

        {/* 03 RevPAR */}
        <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                03 · RevPAR
              </span>
              <KpiInfoButton
                title="Revenue Per Available Room"
                description="Net room revenue divided by rooms available. Always reconciles to ADR × Occupancy %."
              />
            </div>
            {canViewFinancials ? (
              <>
                <div className="text-2xl sm:text-3xl font-bold text-emerald-400 font-mono tabular-nums tracking-tight truncate">
                  {cur.revpar !== null ? formatCurrency(cur.revpar, displayCurrency, exchangeRate) : '-'}
                </div>
                <div className="text-[11px] text-zinc-400 mt-1 font-mono tabular-nums">
                  {cur.adr !== null && cur.occupancyPct !== null
                    ? `ADR × ${cur.occupancyPct.toFixed(1)}% occ`
                    : cur.roomsAvailable > 0
                      ? '0 paid room sales'
                      : 'No available rooms'}
                </div>
              </>
            ) : (
              <div className="py-4 flex items-center gap-2 text-xs text-zinc-500">
                <Lock size={14} />
                <span>Restricted (Financial KPIs)</span>
              </div>
            )}
          </div>

          <div className="mt-3 pt-2.5 border-t border-zinc-800/80 space-y-1">
            {canViewFinancials ? (
              <>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-zinc-500">vs Prev</span>
                  {formatDeltaBadge(activeSnapshot.vsPrevious.revparDeltaPct, '%')}
                </div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-zinc-500">vs YoY</span>
                  {formatDeltaBadge(activeSnapshot.vsYoy.revparDeltaPct, '%')}
                </div>
                <MiniSparkline points={activeSnapshot.sparkline30d} dataKey="revpar" stroke="#34d399" />
              </>
            ) : (
              <div className="text-[11px] text-zinc-600">Requires view_financial_kpis</div>
            )}
          </div>
        </div>

        {/* 04 GOP % (MTD) */}
        <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                04 · GOP % (MTD)
              </span>
              <KpiInfoButton
                title="Gross Operating Profit % (D6)"
                description="(Total Net Revenue − Departmental Costs − Undistributed Operating Expenses) / Total Net Revenue, tracked month-to-date. Items flagged below-GOP (owner draw, debt service, capex) are excluded."
              />
            </div>
            {!canViewFinancials ? (
              <div className="py-4 flex items-center gap-2 text-xs text-zinc-500">
                <Lock size={14} />
                <span>Restricted (Financial KPIs)</span>
              </div>
            ) : !gop.hasExpenseData ? (
              <div className="py-1">
                <div className="text-base font-bold text-amber-300">Needs expense data</div>
                <p className="text-[11px] text-zinc-400 mt-1 font-mono tabular-nums">
                  MTD Net Rev: {formatCurrency(gop.mtdTotalNetRevenue || 0, displayCurrency, exchangeRate)}
                </p>
                {canManageExpenses && (
                  <button
                    type="button"
                    onClick={() => setActiveModal('expenses')}
                    className="mt-2 px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 text-[11px] font-semibold cursor-pointer"
                  >
                    + Add MTD Expenses
                  </button>
                )}
              </div>
            ) : (
              <>
                <div
                  className={cn(
                    'text-2xl sm:text-3xl font-bold font-mono tabular-nums tracking-tight',
                    (gop.gopPct ?? 0) >= 0 ? 'text-zinc-50' : 'text-rose-400'
                  )}
                >
                  {gop.gopPct !== null ? `${gop.gopPct.toFixed(1)}%` : '-'}
                </div>
                <div className="text-[11px] text-zinc-400 mt-1 font-mono tabular-nums truncate">
                  GOP: {gop.gopAmount !== null ? formatCurrency(gop.gopAmount, displayCurrency, exchangeRate) : '-'}
                </div>
              </>
            )}
          </div>

          <div className="mt-3 pt-2.5 border-t border-zinc-800/80 space-y-1">
            {canViewFinancials && gop.hasExpenseData ? (
              <>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-zinc-500">OpEx MTD</span>
                  <span className="font-mono tabular-nums text-zinc-300">
                    {formatCurrency(gop.totalOperatingExpenses || 0, displayCurrency, exchangeRate)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-zinc-500">vs Prev Mo</span>
                  {formatDeltaBadge(activeSnapshot.vsPrevious.gopPctDelta, ' pp')}
                </div>
              </>
            ) : (
              <div className="text-[11px] text-zinc-500 font-mono">{gop.month} MTD</div>
            )}
          </div>
        </div>

        {/* 05 Review Score */}
        <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                05 · Review Score
              </span>
              <KpiInfoButton
                title="Weighted Guest Review Score (D7)"
                description="Review-count weighted average across Google (/5), TripAdvisor (/5), Booking.com (/10), and Expedia (/10). Aggregates only — zero guest PII or web scraping."
              />
            </div>

            {rev.hasReviewData && rev.weightedScoreOutOf5 !== null ? (
              <>
                <div className="flex items-baseline gap-2">
                  <span className="text-2xl sm:text-3xl font-bold text-amber-400 font-mono tabular-nums">
                    {rev.weightedScoreOutOf5.toFixed(2)}
                  </span>
                  <span className="text-xs text-zinc-400 font-mono">
                    / 5.0 · {rev.weightedScoreOutOf10?.toFixed(2)} / 10
                  </span>
                </div>
                <div className="text-[11px] text-zinc-400 mt-1 font-mono tabular-nums">
                  {rev.totalReviews.toLocaleString()} aggregate reviews
                </div>
              </>
            ) : (
              <div className="py-1">
                <div className="text-base font-bold text-zinc-400">-</div>
                <div className="text-[11px] text-zinc-500 mt-0.5">No OTA / Google scores yet</div>
                {canManageReviews && (
                  <button
                    type="button"
                    onClick={() => setActiveModal('reviews')}
                    className="mt-2 px-2.5 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 text-[11px] font-semibold cursor-pointer"
                  >
                    + Add / Sync Reviews
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="mt-3 pt-2.5 border-t border-zinc-800/80 space-y-1">
            {rev.platforms.slice(0, 3).map((p) => (
              <div key={p.platform} className="flex items-center justify-between text-[11px]">
                <span className="text-zinc-400 truncate">{p.platformLabel}</span>
                <span className="font-mono tabular-nums text-zinc-200">
                  {p.ratingRaw.toFixed(1)}/{p.scaleMax} ({p.reviewCount})
                </span>
              </div>
            ))}
            {rev.deltaOutOf5 !== null && (
              <div className="flex items-center justify-between text-[11px] pt-0.5">
                <span className="text-zinc-500">Score Trend</span>
                {formatDeltaBadge(rev.deltaOutOf5, ' pts')}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Benchmarks (MPI / ARI / RGI) + Channel ADR Breakdown */}
      {(bench.hasBenchmark || (canViewFinancials && activeSnapshot.channelAdr.length > 0)) && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 pt-1">
          {bench.hasBenchmark && (
            <div
              className={cn(
                'bg-zinc-950/60 border border-zinc-800 rounded-xl p-4',
                canViewFinancials && activeSnapshot.channelAdr.length > 0
                  ? 'lg:col-span-5'
                  : 'lg:col-span-12'
              )}
            >
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <Award size={15} className="text-cyan-400" />
                  <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-200">
                    Competitive Indices · {bench.compSetName || 'Comp Set'}
                  </h3>
                </div>
                <span className="text-[11px] font-mono text-zinc-500">
                  {bench.periodDate} · 100 = Fair Share
                </span>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div className="p-2.5 rounded-lg bg-zinc-900 border border-zinc-800/80">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-400">MPI (Occ)</div>
                  <div
                    className={cn(
                      'text-lg font-bold font-mono tabular-nums mt-0.5',
                      (bench.mpi ?? 0) >= 100 ? 'text-emerald-400' : 'text-amber-300'
                    )}
                  >
                    {bench.mpi !== null ? bench.mpi.toFixed(1) : '-'}
                  </div>
                  <div className="text-[10px] text-zinc-500 font-mono">
                    Comp: {bench.compOccupancyPct !== null ? `${bench.compOccupancyPct.toFixed(1)}%` : '-'}
                  </div>
                </div>

                <div className="p-2.5 rounded-lg bg-zinc-900 border border-zinc-800/80">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-400">ARI (ADR)</div>
                  <div
                    className={cn(
                      'text-lg font-bold font-mono tabular-nums mt-0.5',
                      (bench.ari ?? 0) >= 100 ? 'text-emerald-400' : 'text-amber-300'
                    )}
                  >
                    {canViewFinancials && bench.ari !== null
                      ? bench.ari.toFixed(1)
                      : canViewFinancials
                        ? '-'
                        : 'Restricted'}
                  </div>
                  <div className="text-[10px] text-zinc-500 font-mono truncate">
                    {canViewFinancials && bench.compAdr !== null
                      ? `Comp: ${formatCurrency(bench.compAdr, displayCurrency, exchangeRate)}`
                      : '—'}
                  </div>
                </div>

                <div className="p-2.5 rounded-lg bg-zinc-900 border border-zinc-800/80">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-400">RGI (RevPAR)</div>
                  <div
                    className={cn(
                      'text-lg font-bold font-mono tabular-nums mt-0.5',
                      (bench.rgi ?? 0) >= 100 ? 'text-emerald-400' : 'text-amber-300'
                    )}
                  >
                    {canViewFinancials && bench.rgi !== null
                      ? bench.rgi.toFixed(1)
                      : canViewFinancials
                        ? '-'
                        : 'Restricted'}
                  </div>
                  <div className="text-[10px] text-zinc-500 font-mono truncate">
                    {canViewFinancials && bench.compRevpar !== null
                      ? `Comp: ${formatCurrency(bench.compRevpar, displayCurrency, exchangeRate)}`
                      : '—'}
                  </div>
                </div>
              </div>
            </div>
          )}

          {canViewFinancials && activeSnapshot.channelAdr.length > 0 && (
            <div
              className={cn(
                'bg-zinc-950/60 border border-zinc-800 rounded-xl p-4',
                bench.hasBenchmark ? 'lg:col-span-7' : 'lg:col-span-12'
              )}
            >
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <BarChart2 size={15} className="text-emerald-400" />
                  <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-200">
                    ADR by Booking Channel
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setShowChannelSection((s) => !s)}
                  className="text-[11px] text-zinc-400 hover:text-zinc-200 cursor-pointer"
                >
                  {showChannelSection ? 'Collapse' : 'Expand'}
                </button>
              </div>
              {showChannelSection && (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-zinc-800 text-[10px] uppercase tracking-wider text-zinc-500">
                        <th className="py-1.5 pr-3">Channel</th>
                        <th className="py-1.5 px-2 text-right">Rooms Sold</th>
                        <th className="py-1.5 px-2 text-right">Net Room Rev</th>
                        <th className="py-1.5 px-2 text-right">ADR</th>
                        <th className="py-1.5 pl-2 text-right">Share</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/60 font-mono tabular-nums">
                      {activeSnapshot.channelAdr.map((ch) => (
                        <tr key={ch.channel} className="hover:bg-zinc-900/60">
                          <td className="py-1.5 pr-3 font-sans font-medium text-zinc-200">{ch.channel}</td>
                          <td className="py-1.5 px-2 text-right text-zinc-300">{ch.roomsSold}</td>
                          <td className="py-1.5 px-2 text-right text-zinc-200">
                            {formatCurrency(ch.netRoomRevenue, displayCurrency, exchangeRate)}
                          </td>
                          <td className="py-1.5 px-2 text-right text-emerald-400 font-semibold">
                            {ch.adr !== null ? formatCurrency(ch.adr, displayCurrency, exchangeRate) : '-'}
                          </td>
                          <td className="py-1.5 pl-2 text-right text-zinc-400">{ch.sharePct.toFixed(1)}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* MODAL 1: OPERATING EXPENSES (MTD GOP %) */}
      {activeModal === 'expenses' && canManageExpenses && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6 space-y-5">
            <div className="flex items-center justify-between border-b border-zinc-800 pb-3">
              <div>
                <h3 className="text-base font-bold text-zinc-50">Operating Expenses (USALI MTD GOP %)</h3>
                <p className="text-xs text-zinc-400">
                  Add departmental or undistributed expenses. Items below GOP can be marked excluded.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setActiveModal(null)}
                className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveExpense} className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-semibold text-zinc-400 mb-1">Expense Date</label>
                <input
                  type="date"
                  required
                  value={expDate}
                  onChange={(e) => setExpDate(e.target.value)}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100 font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-zinc-400 mb-1">USALI Group</label>
                <select
                  value={expGroup}
                  onChange={(e) => {
                    const g = e.target.value as UsaliExpenseGroup;
                    setExpGroup(g);
                    setExpCategory(USALI_CATEGORIES[g][0]);
                  }}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100"
                >
                  <option value="departmental">Departmental Cost</option>
                  <option value="undistributed">Undistributed Operating Expense</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-zinc-400 mb-1">Category</label>
                <select
                  value={expCategory}
                  onChange={(e) => setExpCategory(e.target.value)}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100"
                >
                  {USALI_CATEGORIES[expGroup].map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-zinc-400 mb-1">
                  Amount ({displayCurrency})
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  value={expAmount}
                  onChange={(e) => setExpAmount(e.target.value)}
                  placeholder="0.00"
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100 font-mono"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-[11px] font-semibold text-zinc-400 mb-1">
                  Description (Optional)
                </label>
                <input
                  type="text"
                  value={expDesc}
                  onChange={(e) => setExpDesc(e.target.value)}
                  placeholder="e.g., Generator diesel delivery"
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100"
                />
              </div>
              <div className="sm:col-span-2 flex items-center justify-between gap-3">
                <label className="inline-flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={expExcluded}
                    onChange={(e) => setExpExcluded(e.target.checked)}
                    className="rounded border-zinc-700 bg-zinc-950 text-emerald-500"
                  />
                  <span>Exclude from GOP (below-GOP capex / debt / owner draw)</span>
                </label>
                <button
                  type="submit"
                  disabled={savingExp}
                  className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold disabled:opacity-50 cursor-pointer"
                >
                  {savingExp ? 'Saving...' : 'Add Expense'}
                </button>
              </div>
            </form>

            <div className="border-t border-zinc-800 pt-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-300 flex items-center gap-1.5">
                  <Upload size={13} className="text-emerald-400" />
                  <span>Batch CSV Import</span>
                </span>
                <span className="text-[10px] font-mono text-zinc-500">
                  date,departmental|undistributed,category,amount,description
                </span>
              </div>
              <textarea
                rows={3}
                value={expCsvText}
                onChange={(e) => setExpCsvText(e.target.value)}
                placeholder="2026-12-10,undistributed,Utilities (Power),45000.00,Diesel refill"
                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-200 font-mono"
              />
              <button
                type="button"
                onClick={handleImportExpensesCsv}
                disabled={savingExp}
                className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-xs font-semibold cursor-pointer"
              >
                Import CSV Rows
              </button>
            </div>

            <div className="border-t border-zinc-800 pt-4 space-y-2">
              <div className="text-xs font-semibold text-zinc-300">
                Recorded Expenses ({expenseEntries.length})
              </div>
              {expenseEntries.length === 0 ? (
                <div className="text-xs text-zinc-500 italic py-2">No expense entries recorded yet.</div>
              ) : (
                <div className="divide-y divide-zinc-800 max-h-52 overflow-y-auto">
                  {expenseEntries.map((item) => (
                    <div key={item.id} className="py-2 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <div className="font-medium text-zinc-200 truncate">
                          {item.category}
                          {item.excludedFromGop && (
                            <span className="ml-2 text-[10px] text-amber-400">[Excluded from GOP]</span>
                          )}
                        </div>
                        <div className="text-[11px] text-zinc-500 font-mono">
                          {item.date} · {item.usaliGroup}
                          {item.description ? ` · ${item.description}` : ''}
                        </div>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <span className="font-mono tabular-nums font-semibold text-zinc-100">
                          {formatCurrency(item.amount, displayCurrency, exchangeRate)}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleDeleteExpense(item.id)}
                          className="text-zinc-500 hover:text-rose-400 p-1 cursor-pointer"
                          title="Delete expense"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* MODAL 2: REVIEWS & OFFICIAL CONNECTORS (K4) */}
      {activeModal === 'reviews' && canManageReviews && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-lg p-6 space-y-5">
            <div className="flex items-center justify-between border-b border-zinc-800 pb-3">
              <div>
                <h3 className="text-base font-bold text-zinc-50">Guest Review Score Sources</h3>
                <p className="text-xs text-zinc-400">
                  Stores aggregate rating & count only. Zero guest PII, zero web scraping.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setActiveModal(null)}
                className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex items-center gap-2 border-b border-zinc-800 pb-2 text-xs">
              <button
                type="button"
                onClick={() => setRevTab('manual')}
                className={cn(
                  'px-3 py-1.5 rounded-lg font-semibold cursor-pointer',
                  revTab === 'manual' ? 'bg-emerald-500/20 text-emerald-400' : 'text-zinc-400 hover:text-zinc-200'
                )}
              >
                Manual Aggregate Entry
              </button>
              <button
                type="button"
                onClick={() => setRevTab('api')}
                className={cn(
                  'px-3 py-1.5 rounded-lg font-semibold cursor-pointer',
                  revTab === 'api' ? 'bg-emerald-500/20 text-emerald-400' : 'text-zinc-400 hover:text-zinc-200'
                )}
              >
                Official API Sync
              </button>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-zinc-400 mb-1">Platform</label>
              <select
                value={revPlatform}
                onChange={(e) => setRevPlatform(e.target.value as ReviewPlatformId)}
                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100"
              >
                <option value="google">Google (Places / Business Profile)</option>
                <option value="booking_com">Booking.com</option>
                <option value="expedia">Expedia</option>
                <option value="tripadvisor">TripAdvisor</option>
              </select>
            </div>

            {revTab === 'manual' ? (
              <form onSubmit={handleSaveManualReview} className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-zinc-400 mb-1">Rating Scale</label>
                  <select
                    value={revScale}
                    onChange={(e) => setRevScale(Number(e.target.value) === 10 ? 10 : 5)}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100"
                  >
                    <option value={5}>Out of 5</option>
                    <option value={10}>Out of 10</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-zinc-400 mb-1">Current Rating</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    max={revScale}
                    required
                    value={revRating}
                    onChange={(e) => setRevRating(e.target.value)}
                    placeholder={revScale === 10 ? '8.8' : '4.6'}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-zinc-400 mb-1">Total Reviews</label>
                  <input
                    type="number"
                    min="0"
                    required
                    value={revCount}
                    onChange={(e) => setRevCount(e.target.value)}
                    placeholder="120"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-zinc-400 mb-1">
                    Prior Rating (Optional)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    max={revScale}
                    value={revPrevRating}
                    onChange={(e) => setRevPrevRating(e.target.value)}
                    placeholder={revScale === 10 ? '8.6' : '4.5'}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100 font-mono"
                  />
                </div>
                <div className="col-span-2 flex justify-end pt-2">
                  <button
                    type="submit"
                    disabled={savingRev}
                    className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold disabled:opacity-50 cursor-pointer"
                  >
                    {savingRev ? 'Saving...' : 'Save Aggregate Score'}
                  </button>
                </div>
              </form>
            ) : (
              <div className="space-y-3.5">
                <div className="flex items-center justify-between px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800/90 text-[11px]">
                  <span className="text-zinc-400">Property Scope</span>
                  <span className="font-semibold text-zinc-100 truncate max-w-[260px]">
                    {hotel.name}
                  </span>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-zinc-400 mb-1">
                    {revPlatform === 'google'
                      ? 'Google Place ID (e.g. ChIJ...)'
                      : revPlatform === 'tripadvisor'
                        ? 'TripAdvisor Location ID (Numeric)'
                        : 'Partner Property ID'}
                  </label>
                  <input
                    type="text"
                    value={intPlaceId}
                    onChange={(e) => {
                      setIntPlaceId(e.target.value);
                      if (revApiFeedback) setRevApiFeedback(null);
                    }}
                    placeholder={revPlatform === 'google' ? 'ChIJN1t_tDeuEmsRUsoyG83frY4' : '123456'}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100 font-mono"
                  />
                </div>

                {revPlatform === 'google' ? (
                  <div className="space-y-2.5">
                    {currentReviewIntegration?.hasApiKey && currentReviewIntegration?.maskedApiKey && (
                      <div className="p-3 rounded-xl bg-emerald-950/20 border border-emerald-500/25 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <ShieldCheck size={14} className="text-emerald-400 shrink-0" />
                            <span className="text-[11px] text-zinc-300 font-medium">Saved API Key:</span>
                            <code className="text-[11px] font-mono text-emerald-300 bg-zinc-950 px-2 py-0.5 rounded border border-zinc-800 truncate">
                              {currentReviewIntegration.maskedApiKey}
                            </code>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingApiKey((prev) => !prev);
                                setIntApiKey('');
                                setShowIntApiKey(false);
                              }}
                              className="px-2 py-1 rounded text-[11px] font-semibold bg-zinc-800 hover:bg-zinc-700 text-zinc-200 cursor-pointer"
                            >
                              {editingApiKey ? 'Cancel Replace' : 'Replace Key'}
                            </button>
                            {!confirmRemoveCredentials ? (
                              <button
                                type="button"
                                onClick={() => setConfirmRemoveCredentials(true)}
                                className="px-2 py-1 rounded text-[11px] font-semibold bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 cursor-pointer"
                              >
                                Remove
                              </button>
                            ) : (
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={removingRevCreds}
                                  onClick={handleRemoveReviewCredentials}
                                  className="px-2 py-1 rounded text-[11px] font-bold bg-rose-600 hover:bg-rose-500 text-white disabled:opacity-50 cursor-pointer"
                                >
                                  {removingRevCreds ? 'Removing...' : 'Confirm Remove'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmRemoveCredentials(false)}
                                  className="px-2 py-1 rounded text-[11px] bg-zinc-800 text-zinc-300 cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                        <p className="text-[10px] text-zinc-400">
                          Encrypted at rest for {hotel.name}. Plaintext keys are never sent back to the browser.
                        </p>
                      </div>
                    )}

                    {(editingApiKey || !currentReviewIntegration?.hasApiKey) && (
                      <div>
                        <label className="flex items-center gap-1.5 text-[11px] font-semibold text-zinc-400 mb-1">
                          <KeyRound size={12} className="text-emerald-400" />
                          <span>
                            {currentReviewIntegration?.hasApiKey
                              ? 'New Google Places API Key (Replaces Existing Key)'
                              : 'Google Places API Key'}
                          </span>
                        </label>
                        <div className="relative">
                          <input
                            type={showIntApiKey ? 'text' : 'password'}
                            value={intApiKey}
                            autoComplete="new-password"
                            spellCheck={false}
                            onChange={(e) => {
                              setIntApiKey(e.target.value);
                              if (revApiFeedback) setRevApiFeedback(null);
                            }}
                            placeholder={
                              currentReviewIntegration?.hasApiKey
                                ? 'Enter new Google Places API Key...'
                                : 'AIzaSy... (Google Places API New key)'
                            }
                            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg pl-3 pr-9 py-2 text-xs text-zinc-100 font-mono"
                          />
                          <button
                            type="button"
                            onClick={() => setShowIntApiKey((prev) => !prev)}
                            aria-label={showIntApiKey ? 'Hide API key' : 'Show API key'}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-200 p-0.5 cursor-pointer"
                          >
                            {showIntApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                          </button>
                        </div>
                      </div>
                    )}

                    <p className="text-[11px] text-zinc-500">
                      Each hotel supplies its own Google Places API (New) key and Place ID. Keys are
                      encrypted at rest on the server, isolated per hotel, and only aggregate rating and
                      review count are retrieved.
                    </p>
                  </div>
                ) : (
                  <p className="text-[11px] text-zinc-500">
                    Partner credentials for this platform are read from server secrets or entered via Manual
                    Aggregate Entry above.
                  </p>
                )}

                {revApiFeedback && (
                  <div
                    className={cn(
                      'px-3 py-2 rounded-lg text-[11px] border flex items-start gap-2',
                      revApiFeedback.type === 'success'
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                        : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                    )}
                  >
                    {revApiFeedback.type === 'success' ? (
                      <CheckCircle2 size={14} className="shrink-0 mt-0.5" />
                    ) : (
                      <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                    )}
                    <span>{revApiFeedback.message}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    disabled={savingRev || testingRevApi || removingRevCreds}
                    onClick={() => handleSaveAndSyncReviewApi(false)}
                    className="px-3 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-xs font-semibold disabled:opacity-50 cursor-pointer"
                  >
                    Save ID Only
                  </button>
                  {revPlatform === 'google' && (
                    <button
                      type="button"
                      disabled={savingRev || testingRevApi || removingRevCreds}
                      onClick={handleTestReviewApiConnection}
                      className="px-3 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-100 text-xs font-semibold disabled:opacity-50 cursor-pointer"
                    >
                      {testingRevApi ? 'Testing...' : 'Test Connection'}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={savingRev || testingRevApi || removingRevCreds}
                    onClick={() => handleSaveAndSyncReviewApi(true)}
                    className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold disabled:opacity-50 cursor-pointer"
                  >
                    {savingRev ? 'Syncing...' : 'Save & Sync Official API'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* MODAL 3: COMPETITOR BENCHMARK */}
      {activeModal === 'benchmarks' && (canManageExpenses || canViewFinancials) && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-zinc-800 pb-3">
              <div>
                <h3 className="text-base font-bold text-zinc-50">Competitor Set Benchmark</h3>
                <p className="text-xs text-zinc-400">
                  Computes MPI (Occupancy), ARI (ADR), and RGI (RevPAR) vs your comp set.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setActiveModal(null)}
                className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleSaveBenchmark} className="space-y-3">
              <div>
                <label className="block text-[11px] font-semibold text-zinc-400 mb-1">
                  Period (YYYY-MM-DD or YYYY-MM)
                </label>
                <input
                  type="text"
                  required
                  value={benchPeriodDate}
                  onChange={(e) => setBenchPeriodDate(e.target.value)}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100 font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-zinc-400 mb-1">Comp Set Name</label>
                <input
                  type="text"
                  value={benchSetName}
                  onChange={(e) => setBenchSetName(e.target.value)}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100"
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block text-[11px] font-semibold text-zinc-400 mb-1">Comp Occ %</label>
                  <input
                    type="number"
                    step="0.1"
                    min="0"
                    max="100"
                    value={benchOcc}
                    onChange={(e) => setBenchOcc(e.target.value)}
                    placeholder="72.5"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-2 text-xs text-zinc-100 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-zinc-400 mb-1">Comp ADR</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={benchAdr}
                    onChange={(e) => setBenchAdr(e.target.value)}
                    placeholder="45000.00"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-2 text-xs text-zinc-100 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-zinc-400 mb-1">Comp RevPAR</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={benchRevpar}
                    onChange={(e) => setBenchRevpar(e.target.value)}
                    placeholder="32625.00"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-2 text-xs text-zinc-100 font-mono"
                  />
                </div>
              </div>
              <div className="flex justify-end pt-2">
                <button
                  type="submit"
                  disabled={savingBench}
                  className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold cursor-pointer"
                >
                  {savingBench ? 'Saving...' : 'Save Benchmark'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 4: EXECUTIVE BRIEF EMAIL (K5) */}
      {activeModal === 'email' && canViewFinancials && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-zinc-800 pb-3">
              <div>
                <h3 className="text-base font-bold text-zinc-50">Morning Five Executive Email</h3>
                <p className="text-xs text-zinc-400">
                  Optional summary digest to executives only. Contains zero guest personal data.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setActiveModal(null)}
                className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
            <div className="space-y-3">
              <label className="inline-flex items-center gap-2 text-xs text-zinc-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={emailEnabled}
                  onChange={(e) => setEmailEnabled(e.target.checked)}
                  className="rounded border-zinc-700 bg-zinc-950 text-emerald-500"
                />
                <span>Enable daily scheduled Morning Five digest</span>
              </label>
              <div>
                <label className="block text-[11px] font-semibold text-zinc-400 mb-1">
                  Executive Recipients (comma-separated emails)
                </label>
                <textarea
                  rows={2}
                  value={emailRecipientsText}
                  onChange={(e) => setEmailRecipientsText(e.target.value)}
                  placeholder="gm@hotel.com, owner@hotel.com"
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-zinc-400 mb-1">
                  Send Hour (0-23 Local)
                </label>
                <input
                  type="number"
                  min={0}
                  max={23}
                  value={emailHour}
                  onChange={(e) => setEmailHour(Number(e.target.value))}
                  className="w-24 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100 font-mono"
                />
              </div>
              {emailFeedback && (
                <div
                  className={cn(
                    'px-3 py-2 rounded-lg text-[11px] border flex items-start gap-2',
                    emailFeedback.type === 'success'
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                      : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                  )}
                >
                  {emailFeedback.type === 'success' ? (
                    <CheckCircle2 size={14} className="shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                  )}
                  <span>{emailFeedback.message}</span>
                </div>
              )}

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={savingEmail}
                  onClick={() => handleSaveEmailConfig(false)}
                  className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold disabled:opacity-50 cursor-pointer"
                >
                  {savingEmail ? 'Saving...' : 'Save Digest Settings'}
                </button>
              </div>

              <div className="border-t border-zinc-800 pt-3 space-y-2">
                <label className="block text-[11px] font-semibold text-zinc-400">
                  Send Test Digest Now
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="email"
                    value={testEmailAddress}
                    onChange={(e) => {
                      setTestEmailAddress(e.target.value);
                      if (emailFeedback) setEmailFeedback(null);
                    }}
                    placeholder="executive@hotel.com"
                    className="flex-1 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-100"
                  />
                  <button
                    type="button"
                    disabled={savingEmail}
                    onClick={() => handleSaveEmailConfig(true)}
                    className="px-3 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                  >
                    <CheckCircle2 size={13} className="text-emerald-400" />
                    <span>{savingEmail ? 'Sending...' : 'Send Test'}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
