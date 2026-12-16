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
} from '../../types.ts';

export type MorningFivePeriodPreset = 'yesterday' | 'today' | 'last7' | 'mtd' | 'custom';

export interface MorningFiveDateWindow {
  preset: MorningFivePeriodPreset;
  startDate: string; // YYYY-MM-DD inclusive
  endDate: string; // YYYY-MM-DD inclusive
  daysCount: number;
  isLivePartial: boolean; // true if window includes current open business day
  businessDateToday: string; // YYYY-MM-DD in Africa/Lagos with night-audit cutoff
  timezone: string; // 'Africa/Lagos'
  cutoffTime: string; // e.g. '00:00' or hotel cutoff
  label: string;
}

export interface MorningFiveCoreMetrics {
  roomsTotal: number; // total sellable rooms per night
  roomsTotalNights: number;
  oooRoomNights: number;
  roomsAvailable: number; // sellable - OOO across period
  roomsSold: number; // paid room-nights sold (excludes comp, house-use, cancelled, no-show, unposted stay nights)
  compRooms: number; // complimentary / house-use room-nights tracked separately
  occupancyPct: number | null; // 1dp or null ("-") if roomsAvailable === 0
  netRoomRevenue: number | null; // 2dp naira exclusive of VAT/LCT, net of room discounts & transfers
  netFnbRevenue: number | null; // 2dp
  netOtherRevenue: number | null; // 2dp
  netTotalRevenue: number | null; // 2dp
  adr: number | null; // 2dp or null ("-") if roomsSold === 0
  revpar: number | null; // 2dp or null ("-") if roomsAvailable === 0
}

export interface MorningFivePeriodComparison {
  previousStartDate: string;
  previousEndDate: string;
  occupancyPctDelta: number | null; // percentage points (pp)
  adrDeltaPct: number | null; // % change
  revparDeltaPct: number | null; // % change
  gopPctDelta: number | null; // percentage points (pp)
}

export interface MorningFiveGopMtdSummary {
  month: string; // YYYY-MM
  hasExpenseData: boolean;
  expenseEntriesCount: number;
  mtdTotalNetRevenue: number | null; // 2dp
  departmentalExpenses: number | null; // 2dp
  undistributedExpenses: number | null; // 2dp
  totalOperatingExpenses: number | null; // 2dp
  excludedBelowGopExpenses: number | null; // 2dp
  gopAmount: number | null; // 2dp
  gopPct: number | null; // 1dp or null if !hasExpenseData or revenue <= 0
}

export interface MorningFiveReviewSummary {
  hasReviewData: boolean;
  weightedScoreOutOf5: number | null; // 2dp weighted by reviewCount
  weightedScoreOutOf10: number | null; // 2dp
  deltaOutOf5: number | null; // weighted delta vs prior ratings when available
  totalReviews: number;
  platforms: Array<{
    platform: ReviewPlatformId;
    platformLabel: string;
    ratingRaw: number;
    scaleMax: 5 | 10;
    normalizedOutOf5: number;
    reviewCount: number;
    sourceType: 'api' | 'manual';
    lastSyncedAt: string;
  }>;
  integrationsConfiguredCount: number;
}

export interface MorningFiveChannelAdrRow {
  channel: string;
  roomsSold: number;
  netRoomRevenue: number; // 2dp
  adr: number | null; // 2dp
  sharePct: number; // 1dp of roomsSold
}

export interface MorningFiveBenchmarkSummary {
  hasBenchmark: boolean;
  periodDate: string | null;
  compSetName: string | null;
  compOccupancyPct: number | null;
  compAdr: number | null;
  compRevpar: number | null;
  mpi: number | null; // (Hotel Occ / Comp Occ) * 100
  ari: number | null; // (Hotel ADR / Comp ADR) * 100
  rgi: number | null; // (Hotel RevPAR / Comp RevPAR) * 100
}

export interface MorningFiveDataQualityIssue {
  code: 'unposted_night' | 'reconciliation_diff' | 'missing_tax_snapshot';
  date: string;
  reservationId?: string;
  guestName?: string;
  roomNumber?: string;
  message: string;
  amountDiff?: number;
}

export interface MorningFiveDataQuality {
  unpostedRoomNightsCount: number;
  ledgerRoomNetRevenue: number;
  accruedNightRoomNetRevenue: number;
  reconciliationDiff: number; // 2dp
  reconciledToKobo: boolean;
  issues: MorningFiveDataQualityIssue[];
}

export interface MorningFiveSparklinePoint {
  date: string;
  occupancyPct: number | null;
  adr: number | null;
  revpar: number | null;
  roomsSold: number;
  roomsAvailable: number;
}

export interface MorningFiveSnapshot {
  id: string;
  hotelId: string;
  window: MorningFiveDateWindow;
  current: MorningFiveCoreMetrics;
  vsPrevious: MorningFivePeriodComparison;
  vsYoy: MorningFivePeriodComparison;
  gopMtd: MorningFiveGopMtdSummary;
  reviews: MorningFiveReviewSummary;
  channelAdr: MorningFiveChannelAdrRow[];
  benchmarks: MorningFiveBenchmarkSummary;
  dataQuality: MorningFiveDataQuality;
  sparkline30d: MorningFiveSparklinePoint[];
  asOfTimestamp: string;
  computedAt: string;
  computedBy?: string;
  isImmutableClosedDay?: boolean;
  financialsRedacted?: boolean;
}

export interface ComputeMorningFiveInput {
  hotel: Hotel;
  rooms: Room[];
  reservations: Reservation[];
  ledgerEntries: LedgerEntry[];
  roomBlockings?: RoomBlocking[];
  oooHistory?: OooHistoryEntry[];
  expenseEntries?: MorningFiveExpenseEntry[];
  reviewMetrics?: ReviewPlatformMetric[];
  reviewIntegrations?: ReviewIntegrationConfig[];
  competitorBenchmarks?: CompetitorBenchmark[];
  preset?: MorningFivePeriodPreset;
  startDate?: string;
  endDate?: string;
  now?: Date;
  actor?: string;
}

export interface MorningFiveEmailDigestConfig {
  id: string;
  hotelId: string;
  enabled: boolean;
  recipients: string[];
  sendHourLocal: number; // 0..23 in Africa/Lagos
  lastSentBusinessDate?: string;
  lastSentAt?: string;
  updatedAt: string;
  updatedBy?: string;
}
