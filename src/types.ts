export type UserRole = 'superAdmin' | 'hotelAdmin' | 'staff';
export type StaffRole = 'receptionist' | 'housekeeper' | 'manager' | 'accountant' | 'frontDesk' | 'kitchen' | 'maintenance' | 'admin' | 'corporate';
export type SubscriptionStatus = 'active' | 'expired' | 'suspended';
export type PlanType = 'standard' | 'premium' | 'enterprise';

export interface Tax {
  id: string;
  name: string;
  percentage: number;
  isInclusive: boolean;
  showOnReceipt: boolean;
  showOnFolio: boolean;
  status: 'active' | 'inactive';
  category: 'all' | 'room' | 'restaurant' | 'service';
  taxType?: 'vat' | 'sales_tax' | 'consumption_tax' | 'city_tax' | 'other';
  jurisdiction?: string;
  calculationOrder?: number;
  isServiceChargeTaxable?: boolean;
  discountReducesTaxableBase?: boolean;
  effectiveDate?: string;
  reportingCategory?: string;
}

export interface HotelOutlet {
  id: string;
  name: string;
  type: 'restaurant' | 'bar' | 'lounge' | 'room_service' | 'cafe' | 'other';
  isActive: boolean;
  serviceChargePercentage?: number;
  allowRoomCharge?: boolean;
}

export interface ServiceChargeConfig {
  enabled: boolean;
  percentage: number;
  isInclusive: boolean;
  isTaxable: boolean;
  applicability: 'all' | 'restaurant' | 'room_service' | 'bar';
  applicableOutlets?: string[];
  effectiveDate?: string;
}

export interface CustomRole {
  id: string;
  name: string;
  description?: string;
  permissions: string[];
  inheritsFrom?: StaffRole;
  hotelId: string;
  isSystem?: boolean;
  status?: 'active' | 'disabled' | 'archived';
  createdAt?: string;
  updatedAt?: string;
  createdBy?: string;
}

export interface ActiveSession {
  id: string;
  userId: string;
  userEmail: string;
  userName?: string;
  userRole?: string;
  hotelId: string;
  device: string;
  browser: string;
  os: string;
  ip?: string;
  loginAt: string;
  lastActivityAt: string;
  status: 'active' | 'revoked';
  browserInstanceId?: string;
}

export interface UserProfile {
  uid: string;
  firebase_uid?: string; // Explicitly links Staff Profile to Firebase Authentication UID
  email: string;
  username?: string;
  role: UserRole;
  hotelId: string;
  createdAt: string;
  status: 'pending_activation' | 'active' | 'password_reset_pending' | 'disabled' | 'suspended' | 'inactive';
  displayName?: string;
  name?: string;
  permissions?: string[]; // Granular permissions
  assignedModules?: string[]; // PMS module IDs explicitly assigned to the user
  staffRole?: StaffRole;
  customRoleId?: string; // Link to CustomRole
  roles?: (StaffRole | string)[]; // Multi-role support
  subscriptionExpiry?: string;
  hasCompletedOnboarding?: boolean;
  department?: string; // Added for department-based tracking and navigation
  employeeId?: string;
  phoneNumber?: string;
  initialPassword?: string | null;
  temporaryPassword?: string | null;
  initialTempPass?: string | null;
  systemAuthSecret?: string | null;
  forcePasswordChange?: boolean;
  passwordChangedAt?: string;
  passwordChangedBy?: string;
  passwordChangeDeviceInfo?: {
    userAgent?: string;
    platform?: string;
    screen?: string;
    browser?: string;
  };
  forceLogout?: boolean;
  isLocked?: boolean;
  lockedReason?: string;
  lastLoginAt?: string;
  lastLoginIp?: string;
  lastLoginDevice?: string;
  lastActivityAt?: string;
  updatedAt?: string;
  isVerified?: boolean;
  emailVerified?: boolean;
  activationToken?: string;
  activationLink?: string;
  lastPasswordResetRequestedAt?: string;
  lastPasswordResetRequestedBy?: string;
  passwordResetTokenId?: string | null;
  passwordResetExpiresAt?: string | null;
  activationTokenId?: string;
  activationLinkExpiresAt?: string;
  activationEmailSentAt?: string;
  activationEmailSentBy?: string;
}

export interface PasswordResetToken {
  id: string;
  token: string;
  type?: 'activation' | 'password_reset';
  targetUid: string;
  targetEmail: string;
  targetName?: string;
  hotelId: string;
  hotelName?: string;
  tempPass?: string | null;
  createdByUid: string;
  createdByEmail: string;
  createdByName?: string;
  createdAt: string;
  expiresAt: string;
  durationMinutes: number;
  isUsed: boolean;
  usedAt?: string | null;
  status: 'active' | 'used' | 'expired' | 'revoked';
  note?: string;
  revokedAt?: string | null;
  revokedBy?: string | null;
  resetUrl?: string;
}

export interface HotelBankAccount {
  id: string;
  bankName: string;
  accountNumber: string;
  accountName?: string;
  sortCode?: string;
  isEnabled: boolean;
}

export interface HotelCustomInfoField {
  id: string;
  label: string;
  value: string;
  isEnabled: boolean;
}

export interface HotelBranding {
  logoUrl?: string;
  primaryColor?: string;
  secondaryColor?: string;
  address?: string;
  phone?: string;
  email?: string;
  website?: string;
  footerNotes?: string;
  organizationName?: string;
  accountNumber?: string;
  bankName?: string;
  bankAccounts?: HotelBankAccount[];
  tin?: string; // Tax Identification Number
  cac?: string; // CAC / RC Registration Number
  customInfo?: HotelCustomInfoField[];
  greeting?: string;
  showLogoOnReceipt?: boolean;
  showAddressOnReceipt?: boolean;
  showPhoneOnReceipt?: boolean;
  showEmailOnReceipt?: boolean;
  showWebsiteOnReceipt?: boolean;
  showTinOnReceipt?: boolean;
  showCacOnReceipt?: boolean;
  showBankDetailsOnReceipt?: boolean;
  showGreetingOnReceipt?: boolean;
  showFooterNotesOnReceipt?: boolean;
  customReceiptTitle?: string;
  statusColors?: {
    clean?: string;
    dirty?: string;
    occupied?: string;
    maintenance?: string;
    vacant?: string;
    out_of_service?: string;
  };
}

export interface HotelEmailConfig {
  supportEmail?: string;
  replyToEmail?: string;
  senderDisplayName?: string;
  adminRecipients?: string[];
  departmentRecipients?: {
    frontDesk?: string[];
    finance?: string[];
    restaurant?: string[];
    housekeeping?: string[];
    maintenance?: string[];
    corporate?: string[];
    hr?: string[];
    admin?: string[];
  };
  trackingCodeAlertRecipients?: string[];
  enabledEvents?: Record<string, boolean>;
}

export interface ReservationEmailsSentMap {
  confirmation?: string;
  checkedIn?: string;
  checkedOut?: string;
  cancelled?: string;
  noShow?: string;
}

export interface BookingSource {
  id: string;
  name: string;
  isActive: boolean;
  isDefault?: boolean;
  order?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface HotelSettings {
  checkout: {
    allowBalanceOutstanding: boolean;
    preventOwingGuestCheckout: boolean;
    requireApprovalForDebtCheckout: boolean;
    autoMarkUnpaidAsDebt: boolean;
    allowPartialPaymentCheckout: boolean;
    requireFullPaymentBeforeCheckout: boolean;
    allowPostpaidCheckout: boolean;
    enableUnpaidWarningPopup: boolean;
    autoGenerateOutstandingInvoice: boolean;
    gracePeriod?: number;
    lockInvoicesAfterCheckout?: boolean;
  };
  reservations: {
    allowEditing: boolean;
    allowCancellation: boolean;
    allowConfirmation: boolean;
    allowNoShow: boolean;
    preventOverbooking: boolean;
    allowDoubleBookingOverride: boolean;
    requireApprovalForEdits: boolean;
    autoReleaseNoShow: boolean;
    autoCancelUnpaidTimeMinutes: number;
    allowWalkIn: boolean;
    autoNightDeduction?: boolean;
    enableNoShowPenalty?: boolean;
    noShowPenaltyType?: 'fixed' | 'percentage';
    noShowPenaltyAmount?: number;
    enableCancellationFee?: boolean;
    cancellationFeeType?: 'fixed' | 'percentage';
    cancellationFeeAmount?: number;
    bookingSources?: BookingSource[];
    defaultBookingSourceId?: string;
  };
  roomBlocking: {
    allowBlocking: boolean;
    allowRoomsBlocking?: boolean; // Alias for consistency in code
    allowUnblocking: boolean;
    allowRecurringBlocks: boolean;
    allowMaintenanceBlocks: boolean;
    allowHousekeepingBlocks: boolean;
    allowPartialDayBlocks: boolean;
    requireReasonForBlock: boolean;
    preventBookingBlocked: boolean;
    autoExpireTempBlocks: boolean;
    maxBlockDuration?: number;
  };
  financial: {
    allowRefunds: boolean;
    requireApprovalForRefunds: boolean;
    allowDiscounts: boolean;
    requireApprovalForLargeDiscounts: boolean;
    largeDiscountThreshold: number;
    allowManualLedgerAdjustments: boolean;
    allowExpenseManagement: boolean;
    allowFinancialReportViewing: boolean;
    allowExportingReports: boolean;
    allowInvoiceEditingAfterPayment: boolean;
    lockInvoicesAfterCheckout: boolean;
  };
  payments: {
    allowSplitPayments: boolean;
    allowMultipleMethods: boolean;
    allowOfflinePayments: boolean;
    requireTransactionReference: boolean;
    requirePaymentProofUpload: boolean;
    allowPaymentReversal: boolean;
    trackPaymentStaff: boolean;
    autoSendReceipts: boolean;
  };
  guests: {
    allowProfileEditing: boolean;
    allowDeletion: boolean;
    allowBlacklisting: boolean;
    allowLoyaltyEditing: boolean;
    allowEmailCommunication: boolean;
    allowHistoryViewing: boolean;
    requireIdVerification: boolean;
    requirePhoneVerification: boolean;
  };
  checkIn: {
    allowEarlyCheckIn: boolean;
    requireRoomInspection: boolean;
    preventCheckInDirty: boolean;
    preventCheckInMaintenance: boolean;
    allowManualRoomOverride: boolean;
    requirePaymentBeforeCheckIn: boolean;
    allowCheckInPendingBalance: boolean;
  };
  housekeeping: {
    allowStatusUpdates: boolean;
    allowDirtyToCleanChanges: boolean;
    requireConfirmationForAvailability: boolean;
    preventOccupiedOverride: boolean;
    autoSyncStatusAfterCheckout: boolean;
  };
  staff: {
    allowActivityTracking: boolean;
    allowSessionMonitoring: boolean;
    restrictByDepartment: boolean;
    enableRoleInheritance: boolean;
  };
  auditLogs: {
    enableFullLogging: boolean;
    trackReservations: boolean;
    trackPayments: boolean;
    trackRoomChanges: boolean;
    trackAuthEvents: boolean;
    trackDeletions: boolean;
    restrictLogVisibility: boolean;
  };
  reporting: {
    allowExports: boolean;
    allowScheduledReports: boolean;
    allowFiltering: boolean;
    allowRevenueAnalytics: boolean;
    allowOccupancyAnalytics: boolean;
    restrictSensitiveReports: boolean;
  };
  notifications: {
    sendReservationAlerts: boolean;
    sendPaymentAlerts: boolean;
    sendNoShowAlerts: boolean;
    sendMaintenanceAlerts: boolean;
    sendOverduePaymentAlerts: boolean;
    sendRoomStatusAlerts: boolean;
    enableEmail: boolean;
    enableSms: boolean;
    enableLowBalanceAlerts: boolean;
    lowBalanceAlertRoles: string[];
    lowBalanceAlertMinorDips: boolean;
    enableDailyRevenueAlert?: boolean;
    dailyRevenueThreshold?: number;
  };
  security: {
    require2FAForAdmins: boolean;
    forcePasswordResetDays: number;
    sessionTimeoutMinutes: number;
    enableIpTracking: boolean;
    restrictMultipleLogins: boolean;
    lockAccountAfterFailedAttempts: number;
    requireApprovalForSensitiveActions: boolean;
  };
  loyalty?: LoyaltySettings;
}

export interface LoyaltyMembershipLevel {
  id: string;
  name: string;
  minPoints: number;
  benefits: string[];
  color?: string;
  order?: number;
}

export interface LoyaltySettings {
  enabled: boolean;
  allowManualAllocation: boolean;
  enableAutoEarning: boolean;
  enableRedemption: boolean;
  earningRateAmount: number;
  earningRatePoints: number;
  redemptionPointValue: number;
  minimumRedemptionPoints: number;
  maximumRedemptionPointsPerBooking: number;
  pointsExpiryEnabled: boolean;
  pointsExpiryDays: number;
  expiryReminderDays: number;
  notifyGuestsByEmail: boolean;
  membershipLevels: LoyaltyMembershipLevel[];
}

export interface Hotel {
  id: string;
  name: string;
  address?: string;
  plan: PlanType;
  subscriptionStatus: SubscriptionStatus;
  subscriptionExpiry: string; // ISO string
  trackingCode: string;
  createdAt: string;
  roomLimit: number;
  staffLimit: number;
  modulesEnabled: string[];
  branding?: HotelBranding;
  taxes?: Tax[];
  outlets?: HotelOutlet[];
  serviceCharge?: ServiceChargeConfig;
  defaultCurrency?: 'NGN' | 'USD';
  exchangeRate?: number;
  limits?: {
    rooms: number;
    staff: number;
  };
  adminUIDs?: string[];
  website?: string;
  defaultCheckInTime?: string;
  defaultCheckOutTime?: string;
  overstayChargeTime?: string; // Time after which an extra night is charged
  autoChargeOverstays?: boolean;
  overstayPolicy?: 'grace' | 'partial' | 'full' | 'full_night' | string;
  overstayGraceHours?: number;
  overstayPartialHours?: number;
  overstayPartialPercentage?: number;
  overstayFullHours?: number;
  lastAuditDate?: string; // Tracks the last time the global nightly audit was run
  settings?: HotelSettings;
  emailConfig?: HotelEmailConfig;
  planHistory?: {
    plan: PlanType;
    previousPlan?: PlanType;
    changedAt: string;
    amount?: number;
    reason?: string;
  }[];
}

export interface TrackingCode {
  id?: string;
  code: string;
  plan: PlanType;
  expiryDate: string; // ISO string
  status: 'active' | 'used' | 'expired';
  maxHotels: number;
  issuedBy: string;
  createdAt: string;
  price?: number;
  usedByHotel?: string;
  hotelId?: string; // For backward compatibility or tracking usage
  targetEmail?: string; // New field: The only email allowed to use this code
}

export interface GlobalAuditLog {
  id: string;
  timestamp: string;
  actor: string;
  userRole?: UserRole;
  action: string;
  target: string;
}

export interface SystemSettings {
  bankName: string;
  accountNumber: string;
  accountName: string;
  paymentInstructions: string;
  supportEmail: string;
  supportPhone?: string;
  exchangeRate: number;
}

export interface TrackingCodeRequest {
  id: string;
  hotelName: string;
  email: string;
  phone?: string;
  plan: PlanType;
  status: 'pending' | 'approved' | 'rejected';
  timestamp: string;
  paymentReceiptUrl?: string;
  message?: string;
  type?: 'new' | 'extension';
  generatedCode?: string;
}

export interface AuditLog {
  id: string;
  action: string;
  userId: string;
  userEmail: string;
  userName?: string;
  userRole?: string;
  actor?: string;
  hotelId: string;
  timestamp: string;
  details: string;
  module?: string;
  oldValue?: any;
  newValue?: any;
  before?: any;
  after?: any;
  metadata?: any;
  targetId?: string;
  reservationId?: string;
  guestId?: string;
  roomNumber?: string;
  guestName?: string;
  status?: 'success' | 'failure';
}

export interface RoomType {
  id: string;
  name: string;
  description?: string;
  basePrice: number;
  capacity: number;
  capacityAdults: number;
  capacityChildren: number;
  amenities: string[];
  images?: string[];
}

export interface Room {
  id: string;
  roomNumber: string;
  name?: string; // e.g. "Deluxe-201"
  type: string;
  roomTypeId?: string; // Link to RoomType
  price: number;
  status: 'clean' | 'dirty' | 'occupied' | 'maintenance' | 'vacant' | 'out_of_service' | 'inspected' | 'out_of_order' | 'reserved' | 'cleaning';
  floor: string;
  building?: string;
  wing?: string;
  capacity: number;
  amenities?: string[];
  description?: string;
  images?: string[];
  notes?: string;
  lastCleanedAt?: string;
  lastFlaggedAt?: string;
  assignedTo?: string; // Staff UID
  housekeepingStatus?: 'dirty' | 'cleaning' | 'awaiting_inspection' | 'inspected' | 'ready' | 'failed' | 'do_not_disturb';
  cleaningPriority?: 'low' | 'normal' | 'high' | 'urgent';
  lastInspectedAt?: string;
  lastInspectorId?: string;
  lastInspectionResult?: 'passed' | 'failed';
  cleaningStartedAt?: string;
  conditionHistory?: {
    date: string;
    issue: string;
    status: string;
    reportedBy: string;
  }[];
  restaurantPostingBlocked?: boolean;
  restaurantPostingRestriction?: RoomRestaurantPostingRestriction;
  restaurantPostingHistory?: RoomRestaurantPostingHistoryEntry[];
}

export interface RoomRestaurantPostingRestriction {
  isBlocked: boolean;
  reason: string;
  updatedByUid: string;
  updatedByName: string;
  updatedByEmail?: string;
  updatedAt: string;
  action: 'blocked' | 'unblocked';
}

export interface RoomRestaurantPostingHistoryEntry {
  action: 'blocked' | 'unblocked';
  reason: string;
  staffUid: string;
  staffName: string;
  staffEmail?: string;
  timestamp: string;
}

export interface GracePeriodRequest {
  id: string;
  requestedMinutes: number;
  requestedAt: string;
  requestedBy: string;
  requestedByUid: string;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  prospectiveCheckoutTime?: string;
  adminNote?: string;
  reviewedBy?: string;
  reviewedByUid?: string;
  reviewedAt?: string;
}

export interface TaxSnapshotRule {
  id: string;
  name: string;
  percentage: number;
  isInclusive: boolean;
  category: Tax['category'];
  taxType?: Tax['taxType'];
  showOnReceipt?: boolean;
  showOnFolio?: boolean;
  discountReducesTaxableBase?: boolean;
  status: 'active' | 'inactive';
}

export interface ReservationTaxSnapshot {
  capturedAt: string;
  source: 'hotel_config' | 'legacy_inferred' | 'legacy_unknown';
  taxes: TaxSnapshotRule[];
}

export interface Reservation {
  id: string;
  hotelId?: string;
  guestName: string;
  guestEmail?: string;
  guestPhone?: string;
  guestId?: string; // Link to Guest profile
  corporateId?: string; // Link to CorporateAccount
  roomId: string;
  roomNumber: string;
  checkIn: string;
  checkInTime?: string; // e.g. "14:00"
  checkOut: string;
  checkOutTime?: string; // e.g. "12:00"
  nights?: number;
  status: 'pending' | 'confirmed' | 'checked_in' | 'checked_out' | 'cancelled' | 'no_show';
  operationalStatus?: 'pending' | 'confirmed' | 'checked_in' | 'checked_out' | 'cancelled' | 'no_show';
  financialStatus?: 'unpaid' | 'partial' | 'paid' | 'OUTSTANDING' | 'PARTIALLY_PAID' | 'SETTLED' | 'DEBTOR';
  totalAmount: number;
  paidAmount: number;
  paymentStatus: 'unpaid' | 'partial' | 'paid';
  notes?: string;
  corporateReference?: string;
  discountAmount?: number;
  discountType?: 'fixed' | 'percentage';
  discountReason?: string;
  discountCode?: string; // Associated promotional / discount campaign code
  promotionId?: string; // ID of the applied Promotion document
  nightlyRate?: number; // Added for nightly audit synchronization
  originalNightlyRate?: number; // Preserved confirmed nightly rate from original booking
  rateSnapshot?: ReservationRateSnapshot; // Per-night & extension rate snapshot history
  totalDiscount?: number; // Added to track total discounts separately from payments
  taxAmount?: number;
  taxDetails?: { id?: string; name: string; percentage: number; amount: number; isInclusive: boolean; category?: Tax['category'] }[];
  taxSnapshot?: ReservationTaxSnapshot; // Immutable tax configuration in force when reservation was created
  ledgerBalance?: number; // Added to track current balance on the reservation level
  overstayNights?: number; // Stored overstay nights
  charges?: any[]; // Stored charges / incidentals
  payments?: any[]; // Stored payments list
  idNumber?: string;
  idType?: string;
  advanceDeposit?: number;
  autoNightDeduction: boolean; // Mandatory toggle for automatic nightly charges
  customGracePeriodMinutes?: number; // Ad-hoc extension in minutes for this specific guest
  approvedLateCheckoutTime?: string; // e.g. "14:00" or ISO timestamp
  effectiveCheckoutTime?: string; // ISO timestamp or time string representing effective checkout threshold
  gracePeriodApprovedBy?: {
    uid: string;
    name: string;
    timestamp: string;
    reason?: string;
  };
  gracePeriodExtensionHistory?: {
    minutes: number;
    approvedBy: string;
    timestamp: string;
    reason?: string;
    previousCheckoutTime?: string;
    newEffectiveCheckoutTime: string;
  }[];
  gracePeriodRequest?: GracePeriodRequest;
  gracePeriodRequestsHistory?: GracePeriodRequest[];
  lastDeductionDate?: string; // Tracks when the last nightly charge was applied
  checkInDateTime?: string; // Complete ISO timestamp for actual check-in
  actualCheckIn?: string; // Complete ISO timestamp for operational check-in
  checkOutDateTime?: string; // Complete ISO timestamp for scheduled/actual checkout
  actualCheckOut?: string; // Complete ISO timestamp for operational checkout
  checkedInBy?: string; // Staff member email/name who checked in
  checkedOutBy?: string; // Staff member email/name who checked out
  bookingSource?: string; // Source channel: Direct, OTA, Walk-In, Corporate, etc.
  source?: string; // Alternative alias for booking source
  nextChargeDateTime?: string; // Complete ISO timestamp of next expected charge boundary
  lastChargeDateTime?: string; // Complete ISO timestamp of the last generated charge
  bookedBy?: string; // Added for tracking who made the reservation
  bookedByName?: string; // Staff member display name who booked
  checkedInByName?: string; // Staff member display name who checked in
  checkedOutByName?: string; // Staff member display name who checked out
  processedBy?: {
    uid: string;
    name: string;
    role: string;
  };
  createdAt: string;
  updatedAt?: string;
  numberOfGuests?: number;
  mealPlan?: string;
  breakfastEntitlement?: string;
  breakfastCount?: number;
  isPrincipalRoom?: boolean;
  principalReservationId?: string;
  principalRoomNumber?: string;
  linkedReservationIds?: string[];
  linkedRoomNumbers?: string[];
  groupBillingPreference?: 'consolidated' | 'separate';
  emailsSent?: ReservationEmailsSentMap;
}

export type RateSourceType =
  | 'room_rate'
  | 'rate_configuration'
  | 'seasonal_rate'
  | 'weekend_rate'
  | 'weekday_rate'
  | 'corporate_contract'
  | 'custom_override'
  | 'extension_rate'
  | 'legacy_inferred'
  | string;

export interface ReservationNightlyRateRecord {
  nightIndex: number; // 1-indexed stay night (1..bookedNights)
  date: string; // YYYY-MM-DD for this night
  rate: number;
  source: RateSourceType;
  segment: 'original' | 'extension';
  effectiveDate: string; // Effective date / timestamp when rate took effect
  extensionId?: string;
  note?: string;
}

export interface ReservationExtensionRateRecord {
  id: string;
  confirmedAt: string;
  effectiveDate: string; // YYYY-MM-DD start of extension nights
  previousCheckOut: string;
  newCheckOut: string;
  addedNights: number;
  startNightIndex: number;
  endNightIndex: number;
  nightlyRate: number;
  rateSource: RateSourceType;
  confirmedBy?: string;
}

export interface ReservationRateSnapshot {
  originalNightlyRate: number;
  originalRateSource: RateSourceType;
  originalEffectiveDate: string;
  nightlyRates: ReservationNightlyRateRecord[];
  extensions?: ReservationExtensionRateRecord[];
  lastUpdatedAt?: string;
}

export interface RoomBlocking {
  id: string;
  roomId: string;
  startDate: string;
  endDate: string;
  startTime?: string; // e.g. "14:00"
  endTime?: string; // e.g. "18:00"
  frequency?: 'once' | 'daily' | 'weekly' | 'monthly';
  daysOfWeek?: number[]; // 0-6
  reason: 'maintenance' | 'vip' | 'event' | 'temporary' | 'permanent' | 'housekeeping' | 'seasonal';
  notes?: string;
  blockedBy: string;
  timestamp: string;
}

export interface RateConfiguration {
  id: string;
  roomTypeId: string;
  baseRate: number;
  seasonalRates?: {
    name: string;
    startDate: string;
    endDate: string;
    rate: number;
  }[];
  weekendRate?: number;
  weekdayRate?: number;
  hourlyRate?: number;
  dynamicPricingRules?: {
    occupancyThreshold: number;
    adjustmentType: 'percentage' | 'fixed';
    adjustmentValue: number;
  }[];
}

export interface InventoryConsumptionRule {
  id: string;
  roomTypeId?: string; // Apply to specific room type or all
  itemId: string;
  quantity: number;
  trigger: 'check_in' | 'check_out' | 'daily_cleaning' | 'deep_cleaning';
}

export interface KitchenOrder {
  id: string;
  hotelId?: string;
  roomNumber: string;
  tableId?: string;
  tableNumber?: string;
  guestId?: string;
  guestName?: string;
  outletId?: string;
  outletName?: string;
  orderType?: 'dine_in' | 'room_service' | 'takeaway' | 'bar';
  billNumber?: string;
  items: string;
  itemsList?: { id: string; name: string; price: number; quantity: number }[];
  status: 'pending' | 'preparing' | 'ready' | 'delivered' | 'finalized' | 'posted_to_room' | 'paid' | 'partially_paid' | 'cancelled' | 'refunded';
  financialStatus?: 'unpaid' | 'paid' | 'posted_to_room' | 'partially_settled' | 'refunded' | 'voided';
  timestamp: string;
  category: 'food' | 'drink' | 'other' | string;
  notes?: string;
  price: number; // Subtotal before taxes and discounts
  discount?: number;
  discountType?: 'fixed' | 'percentage';
  discountReason?: string;
  discountApprovedBy?: string;
  serviceChargeAmount?: number;
  serviceChargePercentage?: number;
  isServiceChargeInclusive?: boolean;
  paidAmount?: number; // Direct cash/card/transfer collected
  roomChargedAmount?: number; // Amount posted to guest folio
  directPaidAmount?: number;
  ledgerEntryId?: string; // PMS ledger reference
  reservationId?: string;
  payments?: { 
    amount: number; 
    method: string; 
    date?: string; 
    reference?: string; 
    settlementSource?: 'Front Desk' | 'F&B Outlet';
    processedBy?: { uid: string; name: string; role: string };
  }[];
  paymentMethod: 'cash' | 'card' | 'transfer' | 'room' | string;
  settlementSource?: 'Front Desk' | 'F&B Outlet';
  cashierUid?: string;
  cashierName?: string;
  preparedAt?: string;
  readyAt?: string;
  deliveredAt?: string;
  taxAmount?: number;
  taxDetails?: { name: string; percentage: number; amount: number; isInclusive: boolean }[];
  totalAmount?: number;
  voidReason?: string;
  voidedBy?: string;
  voidedAt?: string;
  refundAmount?: number;
  refundReason?: string;
  refundedBy?: string;
  refundedAt?: string;
}

export interface BarTable {
  id: string;
  tableNumber: string;
  status: 'available' | 'occupied' | 'reserved';
  currentOrderId?: string;
  currentGuestName?: string;
  currentGuestId?: string;
  currentReservationId?: string;
  capacity?: number;
  totalSpend?: number;
  lastUpdated?: string;
}

export interface FinanceRecord {
  id: string;
  type: 'income' | 'expense';
  amount: number;
  category: string;
  description: string;
  timestamp: string;
  paymentMethod: 'cash' | 'card' | 'transfer';
  accountId?: string;
  supplierId?: string;
  guestId?: string;
  referenceId?: string;
  processedBy?: {
    uid: string;
    name: string;
    role: string;
  };
  settlementSource?: 'Front Desk' | 'F&B Outlet';
  status?: 'pending' | 'completed' | 'cancelled';
  reservationId?: string | null;
  corporateId?: string | null;
  refundStatus?: 'Refunded' | 'Pending' | 'Cancelled';
  refundMethod?: 'cash' | 'card' | 'transfer';
  refundReason?: string;
  refundDateTime?: string;
  referenceCode?: string;
  postedByName?: string;
  processedAt?: string;
}

export interface Supplier {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  address?: string;
  category: string;
  balance: number;
  createdAt: string;
}

export interface Account {
  id: string;
  code: string;
  name: string;
  type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  balance: number;
  description?: string;
  parentAccountId?: string;
}

export interface Commission {
  id: string;
  agentName: string;
  reservationId: string;
  amount: number;
  percentage: number;
  status: 'pending' | 'paid';
  timestamp: string;
}

export interface StockAdjustment {
  id: string;
  inventoryItemId: string;
  previousQuantity: number;
  newQuantity: number;
  difference: number;
  reason: string;
  timestamp: string;
  userId: string;
}

export interface InventoryItem {
  id: string;
  sku: string;
  name: string;
  description?: string;
  category: string;
  subcategory?: string;
  unit: string;
  barcode?: string;
  type: 'consumable' | 'non-consumable' | 'perishable';
  tags?: string[];
  department?: string;
  
  // Stock Levels
  quantity: number;
  minThreshold: number;
  maxThreshold?: number;
  safetyStock?: number;
  reservedStock?: number;
  
  // Costing
  price: number; // Unit cost
  landedCost?: number;
  valuationMethod: 'FIFO' | 'LIFO' | 'WAC';
  
  lastUpdated: string;
  status: 'active' | 'discontinued' | 'out_of_stock';
}

export interface InventoryCategory {
  id: string;
  name: string;
  parentId?: string;
  description?: string;
  isFB?: boolean;
}

export interface InventoryLocation {
  id: string;
  name: string;
  description?: string;
  type: 'warehouse' | 'store' | 'minibar' | 'kitchen' | 'other';
}

export interface StockBatch {
  id: string;
  itemId: string;
  batchNumber: string;
  quantity: number;
  locationId: string;
  manufacturingDate?: string;
  expiryDate?: string;
  receivedDate: string;
  unitCost: number;
}

export interface InventoryVendor {
  id: string;
  name: string;
  contactPerson?: string;
  email?: string;
  phone?: string;
  address?: string;
  category?: string;
  rating?: number;
  pricingAgreements?: string;
  status: 'active' | 'inactive';
  createdAt: string;
}

export interface PurchaseRequisition {
  id: string;
  department: string;
  requestedBy: string;
  items: {
    itemId: string;
    quantity: number;
    estimatedCost: number;
  }[];
  totalEstimatedCost: number;
  status: 'pending' | 'approved' | 'rejected' | 'converted_to_po';
  approvedBy?: string;
  timestamp: string;
  notes?: string;
}

export interface PurchaseOrder {
  id: string;
  poNumber: string;
  supplierId: string;
  requisitionId?: string;
  items: {
    itemId: string;
    quantity: number;
    unitPrice: number;
    receivedQuantity: number;
    total: number;
  }[];
  totalAmount: number;
  status: 'pending' | 'approved' | 'received' | 'partial' | 'cancelled';
  paymentStatus: 'unpaid' | 'partial' | 'paid';
  timestamp: string;
  dueDate?: string;
  approvedBy?: string;
}

export interface GoodsReceiptNote {
  id: string;
  poId: string;
  receivedBy: string;
  items: {
    itemId: string;
    quantityReceived: number;
    batchNumber?: string;
    expiryDate?: string;
    qualityStatus: 'passed' | 'failed';
  }[];
  timestamp: string;
  notes?: string;
}

export interface InventoryTransaction {
  id: string;
  type: 'stock_in' | 'stock_out' | 'transfer' | 'adjustment' | 'consumption' | 'return';
  itemId: string;
  batchId?: string;
  quantity: number;
  fromLocationId?: string;
  toLocationId?: string;
  department?: string;
  reason?: string;
  userId: string;
  timestamp: string;
  referenceId?: string; // PO ID, GRN ID, Order ID, etc.
}

export interface InventoryAudit {
  id: string;
  timestamp: string;
  userId: string;
  locationId: string;
  items: {
    itemId: string;
    systemQty: number;
    physicalQty: number;
    variance: number;
    reason?: string;
  }[];
  status: 'draft' | 'completed';
}

export interface MaintenanceRequest {
  id: string;
  roomNumber: string;
  issue: string;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  reportedBy: string;
  assignedTo?: string;
  timestamp: string;
  completedAt?: string;
  dueDate?: string;
  reminderAt?: string;
  tags?: string[];
  notes?: string;
}

export interface Task {
  id: string;
  title: string;
  description?: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  category: 'frontDesk' | 'housekeeping' | 'finance' | 'general' | 'f&b' | 'other';
  assignedTo?: string;
  dueDate?: string;
  reminderAt?: string;
  timestamp: string;
  completedAt?: string;
  createdBy: string;
  hotelId: string;
}

export interface Guest {
  id: string;
  name: string;
  email: string;
  phone: string;
  idType?: string;
  idNumber?: string;
  nationality?: string;
  country?: string;
  address?: string;
  notes?: string;
  tags?: string[]; // VIP, Corporate, Frequent, etc.
  preferences?: string[];
  corporateId?: string; // Link to CorporateAccount
  ledgerBalance: number;
  creditLimit?: number;
  paymentTerms?: string;
  totalStays: number;
  totalNights: number;
  totalSpent: number;
  lastStay?: string;
  stayHistory?: string[]; // Reservation IDs
  bookingSource?: string;
  preferredBookingSource?: string;
  createdAt?: string;
  feedbackNotes?: GuestFeedbackNote[];
  depositBalance?: number;
  totalDeposited?: number;
  totalDepositUsed?: number;
  totalDepositRefunded?: number;
  lastDepositAt?: string;
}

export interface GuestDepositTransaction {
  id: string;
  hotelId: string;
  guestId: string;
  guestName: string;
  type: 'deposit' | 'charge_deduction' | 'refund' | 'adjustment' | 'refund_credit';
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  paymentMethod?: 'cash' | 'card' | 'transfer' | 'deposit';
  originalPaymentMethod?: string;
  reservationId?: string;
  roomNumber?: string;
  kitchenOrderId?: string;
  billNumber?: string;
  referenceCode?: string;
  sourceRefundRef?: string;
  description: string;
  timestamp: string;
  postedBy: string;
  postedByName: string;
}

export interface GuestFeedbackNote {
  id: string;
  note: string;
  category?: 'feedback' | 'preference' | 'complaint' | 'praise' | 'general';
  rating?: number;
  authorName?: string;
  authorRole?: string;
  timestamp: string;
}

export interface LedgerEntry {
  id: string;
  guestId: string;
  corporateId?: string; // Link to CorporateAccount
  hotelId: string;
  type: 'debit' | 'credit';
  amount: number;
  description: string;
  timestamp: string;
  reservationId?: string; // Link to Reservation
  referenceId?: string; // e.g. Reservation ID, Kitchen Order ID
  category: 'room' | 'restaurant' | 'service' | 'payment' | 'transfer' | 'corporate' | 'refund' | 'discount' | 'F & B' | 'city_ledger' | 'laundry' | 'tax' | 'penalty' | 'no_show_penalty' | 'cancellation_fee' | 'other';
  postedBy: string;
  paymentMethod?: 'cash' | 'card' | 'transfer' | 'deposit';
  fromGuestDeposit?: boolean;
  quantity?: number;
  price?: number;
  idempotencyKey?: string;
  referenceCode?: string;
  proofUrl?: string;
  chargePeriodStart?: string; // Metadata for duplicate charge prevention
  chargePeriodEnd?: string; // Metadata for duplicate charge prevention
  chargeType?: 'room_rate' | 'overstay' | 'no_show_penalty' | 'cancellation_fee' | string; // Metadata for duplicate charge prevention
  sourceRoomNumber?: string; // Room that originated this charge (e.g. Room 213, Room 214)
  sourceReservationId?: string;
  isLinkedRoomCharge?: boolean;
  masterReservationId?: string;
  postedByName?: string;
  settlementSource?: 'Front Desk' | 'F&B Outlet';
  // F&B Specific Integration Metadata
  outletName?: string;
  billNumber?: string;
  preTaxAmount?: number;
  discountAmount?: number;
  serviceChargeAmount?: number;
  taxAmount?: number;
  taxBreakdown?: { name: string; percentage: number; amount: number; isInclusive: boolean }[];
  totalOrderAmount?: number;
  roomChargedAmount?: number;
  directPaidAmount?: number;
  skipAutomaticTax?: boolean;
  skipFinanceMirror?: boolean;
  rateSegment?: 'original' | 'extension' | 'overstay' | 'legacy';
  rateSource?: string;
  appliedNightlyRate?: number;
  effectiveDate?: string;
  overstayPolicyApplied?: string;
  refundStatus?: 'Refunded' | 'Pending' | 'Cancelled';
  refundReason?: string;
  refundDateTime?: string;
  processedAt?: string;
  processedBy?: {
    uid: string;
    name: string;
    role: string;
  };
  // City Ledger invoice traceability metadata (optional, backward-compatible)
  invoiceId?: string;
  invoiceNumber?: string;
  cityLedgerTransferId?: string;
}

export type CityLedgerAccountType =
  | 'corporate'
  | 'travel_agency'
  | 'event_client'
  | 'government'
  | 'group_booking'
  | 'approved_guest';

export type CityLedgerAccountStatus = 'pending' | 'active' | 'suspended' | 'closed';

export type CityLedgerApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface CorporateAccount {
  id: string;
  hotelId?: string;
  name: string;
  accountType?: CityLedgerAccountType;
  accountReference?: string;
  email: string;
  phone: string;
  address: string;
  billingAddress?: string;
  contactPerson: string;
  taxId: string;
  creditLimit: number;
  currentBalance: number;
  totalDebits?: number;
  totalCredits?: number;
  billingCycle: 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly';
  paymentTerms?: string;
  settlementDays?: number;
  status: CityLedgerAccountStatus;
  approvalStatus?: CityLedgerApprovalStatus;
  createdAt: string;
  createdBy?: string;
  createdByName?: string;
  approvedBy?: string;
  approvedByName?: string;
  approvedAt?: string;
  statusUpdatedAt?: string;
  statusUpdatedBy?: string;
  statusUpdatedByName?: string;
  statusReason?: string;
  lastReconciledAt?: string;
  notes?: string;
}

export type CityLedgerInvoiceStatus =
  | 'draft'
  | 'issued'
  | 'partially_paid'
  | 'paid'
  | 'overdue'
  | 'cancelled';

export interface CityLedgerInvoicePayment {
  id: string;
  amount: number;
  paymentDate: string;
  paymentMethod: 'cash' | 'card' | 'transfer' | 'cheque' | 'other';
  reference?: string;
  notes?: string;
  recordedBy: string;
  recordedByName: string;
  recordedAt: string;
  ledgerEntryId?: string;
  idempotencyKey: string;
}

export interface CityLedgerInvoiceAdjustment {
  id: string;
  type: 'credit_note' | 'debit_adjustment' | 'reversal';
  amount: number;
  reason: string;
  approvedBy: string;
  recordedBy: string;
  recordedByName: string;
  recordedAt: string;
  ledgerEntryId?: string;
  previousOutstanding: number;
  newOutstanding: number;
  idempotencyKey: string;
}

export interface CityLedgerInvoice {
  id: string;
  hotelId: string;
  invoiceNumber: string;
  corporateId: string;
  accountName: string;
  accountType?: CityLedgerAccountType;
  accountReference?: string;
  sourceType: 'folio_transfer' | 'corporate_stay' | 'event_billing' | 'group_booking' | 'direct_invoice';
  /**
   * When true, underlying revenue was already recognized on the original guest folio / stay ledger.
   * Issuing this invoice or collecting payments against it MUST NOT create duplicate revenue.
   */
  revenueAlreadyRecognized: boolean;
  reservationId?: string;
  guestId?: string;
  guestName?: string;
  roomNumber?: string;
  folioNumber?: string;
  eventReference?: string;
  sourceTransferLedgerId?: string;
  sourceTransferKey?: string;
  issueDate: string; // YYYY-MM-DD or ISO
  dueDate: string; // YYYY-MM-DD
  description: string;
  lineItems?: Array<{
    description: string;
    category?: string;
    date?: string;
    amount: number;
  }>;
  originalAmount: number;
  amountPaid: number;
  adjustmentsNet?: number; // positive increases owed, negative reduces owed (e.g. credit note)
  outstandingAmount: number;
  status: CityLedgerInvoiceStatus;
  payments: CityLedgerInvoicePayment[];
  adjustments?: CityLedgerInvoiceAdjustment[];
  createdAt: string;
  createdBy: string;
  createdByName: string;
  issuedAt?: string;
  issuedBy?: string;
  issuedByName?: string;
  lastPaymentAt?: string;
  cancelledAt?: string;
  cancelledBy?: string;
  cancelledByName?: string;
  cancellationReason?: string;
  notes?: string;
  updatedAt?: string;
}

export interface CityLedgerStatementLine {
  id: string;
  date: string;
  dueDate?: string;
  reference: string;
  type: 'invoice' | 'transfer' | 'payment' | 'adjustment' | 'charge';
  description: string;
  debit: number;
  credit: number;
  runningBalance: number;
  recordedBy?: string;
}

export interface CityLedgerStatement {
  accountId: string;
  accountName: string;
  accountType: CityLedgerAccountType;
  accountReference?: string;
  periodStart: string;
  periodEnd: string;
  generatedAt: string;
  openingBalance: number;
  invoicesRaised: number;
  paymentsReceived: number;
  adjustmentsNet: number;
  closingBalance: number;
  lines: CityLedgerStatementLine[];
}

export interface CityLedgerAgeingBucketTotals {
  bucket0To30: number;
  bucket31To60: number;
  bucket61To90: number;
  bucketOver90: number;
  totalOutstanding: number;
  overdueTotal: number;
  overdueInvoiceCount: number;
  openInvoiceCount: number;
}

export interface CityLedgerAgeingInvoiceItem {
  invoiceId: string;
  invoiceNumber: string;
  corporateId: string;
  accountName: string;
  accountType: CityLedgerAccountType;
  accountStatus: CityLedgerAccountStatus;
  issueDate: string;
  dueDate: string;
  daysPastDue: number;
  bucket: '0-30' | '31-60' | '61-90' | '90+';
  originalAmount: number;
  amountPaid: number;
  outstandingAmount: number;
  status: CityLedgerInvoiceStatus;
  reservationId?: string;
  folioNumber?: string;
  guestName?: string;
  isUninvoicedLedgerFallback?: boolean;
}

export interface CityLedgerAccountAgeingRow extends CityLedgerAgeingBucketTotals {
  accountId: string;
  accountName: string;
  accountType: CityLedgerAccountType;
  accountStatus: CityLedgerAccountStatus;
  accountReference?: string;
  creditLimit: number;
  paymentTerms?: string;
  invoices: CityLedgerAgeingInvoiceItem[];
}

export interface CityLedgerReconciliationSummary {
  revenueEarned: number;
  directGuestCashBankCollected: number;
  outstandingGuestBalances: number;
  transferredToCityLedger: number;
  corporateReceivablesGross: number;
  cityLedgerCollections: number;
  remainingCityLedgerReceivables: number;
  openInvoicesOutstandingTotal: number;
  accountBalancesTotal: number;
  isRevenueFreeOfTransferDuplication: boolean;
  reconciliationVariance: number;
}

export interface CorporateRate {
  id: string;
  corporateId: string;
  roomType: string;
  roomTypeId?: string; // Link to RoomType
  rate: number;
  currency: 'NGN' | 'USD';
  startDate: string;
  endDate: string;
  discountType?: 'percentage' | 'fixed';
  discountValue?: number;
  conditions?: string;
  status: 'active' | 'inactive';
  createdAt: string;
}

export interface DailyOperationsStats {
  arrivals: number;
  checkIns: number;
  checkOuts: number;
  inHouse: number;
  occupancyRate: number;
}

export interface ActivityLog {
  id: string;
  timestamp: string;
  userId: string;
  userEmail: string;
  userRole?: UserRole;
  action: string;
  resource: string;
  hotelId: string;
  module?: string;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string;
    email?: string;
    emailVerified?: boolean;
    isAnonymous?: boolean;
    tenantId?: string | null;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  };
}

export type DebtStatus = 'outstanding' | 'partially_paid' | 'paid' | 'written_off' | 'transferred';

export interface OutstandingDebtAuditEntry {
  id: string;
  action: 'created' | 'payment' | 'transfer' | 'adjustment' | 'write_off';
  date: string;
  time: string;
  user: string;
  userId?: string;
  userRole?: string;
  amount: number;
  previousBalance: number;
  newBalance: number;
  details?: string;
  referenceId?: string;
}

export interface OutstandingDebt {
  id: string; // reservationId
  hotelId: string;
  guestName: string;
  guestId: string;
  guestEmail?: string;
  guestPhone?: string;
  reservationId: string;
  folioNumber: string;
  roomNumber: string;
  checkoutDate: string; // YYYY-MM-DD
  checkoutTimestamp: string;
  originalDebt: number;
  outstandingAmount: number;
  status: DebtStatus;
  classification?: 'receivable' | 'bad_debt';
  agingDays?: number;
  notes?: string;
  corporateId?: string;
  corporateName?: string;
  transferredTo?: {
    type: 'corporate' | 'city_ledger' | 'house_account' | 'travel_agent' | 'master_folio';
    targetId?: string;
    targetName: string;
    transferredAt: string;
    transferredBy: string;
  };
  writtenOffBy?: {
    userId: string;
    userName: string;
    reason: string;
    approvedBy: string;
    date: string;
  };
  auditHistory: OutstandingDebtAuditEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface HousekeepingInspectionRecord {
  id: string;
  roomId: string;
  roomNumber: string;
  inspectorId: string;
  inspectorName: string;
  housekeeperId?: string;
  housekeeperName?: string;
  timestamp: string;
  score: number;
  result: 'passed' | 'failed';
  checklist: Record<string, boolean>;
  remarks?: string;
  correctionsNeeded?: string;
}

export interface HousekeepingBriefing {
  id: string;
  date: string;
  shift: 'morning' | 'afternoon' | 'evening' | 'night';
  supervisorId: string;
  supervisorName: string;
  topic: string;
  attendance: string[];
  announcements?: string;
  safetyReminders?: string;
  timestamp: string;
}

export interface HousekeepingIncident {
  id: string;
  date: string;
  roomNumber?: string;
  staffId?: string;
  staffName?: string;
  description: string;
  actionTaken: string;
  supervisorId: string;
  supervisorName: string;
  timestamp: string;
}

export type PromotionType = 'percentage' | 'fixed' | 'seasonal' | 'special_offer' | 'minimum_stay' | 'date_specific';
export type PromotionStatus = 'active' | 'paused' | 'expired';
export type PromotionTargetGuestType = 'all' | 'individual_only' | 'corporate_only' | 'selected_corporate';

export interface PromotionRedemption {
  reservationId: string;
  guestName: string;
  roomNumber?: string;
  bookingSource?: string;
  corporateId?: string;
  corporateName?: string;
  discountAmount: number;
  originalAmount: number;
  finalAmount: number;
  timestamp: string;
  appliedBy: string;
  appliedByName?: string;
}

export interface Promotion {
  id: string;
  hotelId: string;
  code: string; // Unique uppercase promotional code (e.g., SUMMER25)
  name: string; // Campaign title
  description?: string;
  type: PromotionType;
  discountType: 'percentage' | 'fixed';
  value: number; // e.g. 15 for 15% or 5000 for fixed 5000
  currency?: 'NGN' | 'USD';
  startDate: string; // YYYY-MM-DD
  expiryDate: string; // YYYY-MM-DD
  status: PromotionStatus;
  targetGuestType?: PromotionTargetGuestType; // Target audience: all, individual_only, corporate_only, or selected_corporate
  eligibleCorporateIds?: string[]; // Allowed corporate account IDs when targetGuestType is selected_corporate
  allowStackOnNegotiatedRate?: boolean; // When true, promo discount can stack with negotiated corporate contract rates
  eligibleRoomTypes?: string[]; // Empty or ['all'] means any room type
  eligibleRooms?: string[]; // Specific room IDs (optional)
  eligibleBookingSources?: string[]; // Empty or ['all'] means any source
  minStayNights?: number; // Minimum stay duration required
  minBookingAmount?: number; // Minimum booking subtotal
  maxUses?: number; // Maximum total redemptions permitted (undefined = unlimited)
  usedCount: number; // Current total redemptions
  maxDiscountCap?: number; // Max discount ceiling for percentage promotions
  appliesTo: 'room_only' | 'all_charges';
  combinable: boolean;
  redemptions?: PromotionRedemption[];
  createdAt: string;
  createdBy: string;
  createdByName?: string;
  updatedAt?: string;
  updatedBy?: string;
  updatedByName?: string;
}

export interface HousekeepingGuestRequest {
  id: string;
  roomId: string;
  roomNumber: string;
  item: string;
  quantity?: number;
  notes?: string;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  status: 'received' | 'in_progress' | 'completed';
  assignedTo?: string;
  assignedStaffName?: string;
  requestedAt: string;
  completedAt?: string;
}

export interface HousekeepingInventoryItem {
  id: string;
  name: string;
  category?: string;
  openingStock: number;
  received: number;
  issued: number;
  used: number;
  damaged: number;
  balance: number;
  minStockLevel: number;
  unit: string;
  lastUpdated: string;
}

export interface HousekeepingStockIssue {
  id: string;
  staffName: string;
  staffId?: string;
  itemId: string;
  itemName: string;
  quantity: number;
  date: string;
  issuedBy: string;
  purpose: string;
  timestamp: string;
}

export interface HousekeepingStockReceipt {
  id: string;
  supplier: string;
  itemId: string;
  itemName: string;
  quantity: number;
  date: string;
  receivedBy: string;
  invoiceRef?: string;
  remarks?: string;
  timestamp: string;
}

export interface HousekeepingLostAndFoundItem {
  id: string;
  item: string;
  roomLocation: string;
  dateFound: string;
  timeFound: string;
  foundBy: string;
  description: string;
  guestName?: string;
  storageLocation: string;
  status: 'stored' | 'claimed' | 'returned' | 'unclaimed';
  dateReturned?: string;
  receivedBy?: string;
  timestamp: string;
}

export interface HousekeepingLinenItem {
  id: string;
  name: string;
  cleanStock: number;
  issued: number;
  used: number;
  inLaundry: number;
  damagedMissing: number;
  totalPar: number;
  lastUpdated: string;
}

export interface HousekeepingChemicalItem {
  id: string;
  name: string;
  quantity: number;
  unit: string;
  dateReceived: string;
  expiryDate: string;
  storageLocation: string;
  minimumLevel: number;
  usage: string;
  safetyNotes: string;
  timestamp: string;
}

export interface HousekeepingDailyLog {
  id: string;
  date: string;
  roomsCleaned: number;
  roomsInspected: number;
  maintenanceReported: number;
  stockUsedSummary: string;
  staffAttendanceCount: number;
  staffPresentNames: string[];
  pendingIssues: string;
  notes?: string;
  supervisorName: string;
  timestamp: string;
}

export type LoyaltyTransactionType =
  | 'account_activation'
  | 'earn_auto'
  | 'manual_award'
  | 'manual_deduct'
  | 'redemption'
  | 'expiry'
  | 'reversal'
  | 'tier_change';

export type LoyaltyCanonicalTransactionType =
  | 'EARNING'
  | 'REDEMPTION'
  | 'MANUAL_CREDIT'
  | 'MANUAL_DEBIT'
  | 'EXPIRY'
  | 'REVERSAL'
  | 'ADJUSTMENT'
  | 'ACCOUNT_ACTIVATION'
  | 'TIER_CHANGE';

export interface LoyaltyAccount {
  id: string; // matches existing guest.id (1:1 per hotel)
  hotelId: string;
  guestId: string;
  guestName: string;
  guestEmail?: string;
  guestPhone?: string;
  availablePoints: number;
  lifetimePointsEarned: number;
  totalPointsRedeemed: number;
  totalPointsManuallyAdjusted: number;
  totalPointsExpired: number;
  membershipLevelId: string;
  membershipLevelName: string;
  isActive: boolean;
  activatedAt: string;
  lastActivityAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface LoyaltyTransaction {
  id: string;
  hotelId: string;
  guestId: string;
  guestName: string;
  guestEmail?: string;
  transactionType: LoyaltyTransactionType;
  canonicalType?: LoyaltyCanonicalTransactionType;
  points: number; // absolute magnitude (>= 0)
  pointsDelta: number; // signed change (+, -, or 0 for tier_change/activation)
  previousBalance: number;
  updatedBalance: number;
  previousLifetimeBalance?: number;
  updatedLifetimeBalance?: number;
  reason: string;
  adminId: string;
  adminName?: string;
  adminEmail?: string;
  actorType?: 'staff' | 'system';
  systemProcess?: string;
  reservationId?: string;
  financialTransactionRef?: string;
  redemptionRef?: string;
  originalTransactionId?: string;
  expiredLotIds?: string[];
  monetaryValue?: number;
  previousTierName?: string;
  newTierName?: string;
  expiresAt?: string | null;
  idempotencyKey: string;
  timestamp: string;
  createdAt: string;
}

// --- MORNING FIVE ADDITIVE TYPES (K3 - Read-Only Analytics & Additive Storage) ---

export interface OooHistoryEntry {
  id?: string;
  hotelId: string;
  roomId: string;
  roomNumber?: string;
  action: 'blocked' | 'unblocked' | 'status_ooo_started' | 'status_ooo_ended';
  reason?: string;
  status?: string;
  previousStatus?: string;
  blockingId?: string;
  startDate: string; // YYYY-MM-DD
  endDate?: string;  // YYYY-MM-DD
  effectiveEndDate?: string; // YYYY-MM-DD when unblocked/cleared early
  timestamp: string;
  actorUid?: string;
  actorName?: string;
}

export type UsaliExpenseGroup = 'departmental' | 'undistributed';

export interface MorningFiveExpenseEntry {
  id: string;
  hotelId: string;
  month: string; // YYYY-MM
  date: string;  // YYYY-MM-DD
  category: string;
  usaliGroup: UsaliExpenseGroup;
  department?: string;
  amount: number; // 2dp positive naira
  description: string;
  excludedFromGop?: boolean; // true for income tax, interest, depreciation, rent/debt service
  source: 'manual' | 'csv_import';
  createdBy?: string;
  createdAt: string;
  updatedAt?: string;
}

export type ReviewPlatformId = 'google' | 'booking_com' | 'expedia' | 'tripadvisor';

export interface ReviewPlatformMetric {
  id: string; // platform id e.g. 'google'
  hotelId: string;
  platform: ReviewPlatformId;
  platformLabel: string;
  ratingRaw: number;
  scaleMax: 5 | 10;
  reviewCount: number;
  previousRatingRaw?: number;
  sourceType: 'api' | 'manual';
  lastSyncedAt: string;
  updatedBy?: string;
}

export interface ReviewIntegrationConfig {
  id: string; // platform id
  hotelId: string;
  platform: ReviewPlatformId;
  platformLabel: string;
  enabled: boolean;
  externalPropertyId?: string; // Place ID / Location ID / Hotel ID (non-secret)
  hasApiKey?: boolean; // True when a hotel-specific encrypted key is stored on the server
  maskedApiKey?: string; // Masked preview (e.g. AIza••••••••7x9Q) — never contains raw secret
  syncStatus?: 'idle' | 'ok' | 'error' | 'not_configured';
  lastSyncError?: string;
  lastSyncedAt?: string;
  lastTestedAt?: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface CompetitorBenchmark {
  id: string; // YYYY-MM-DD or YYYY-MM
  hotelId: string;
  periodDate: string; // YYYY-MM-DD or YYYY-MM
  compOccupancyPct: number;
  compAdr: number;
  compRevpar: number;
  compSetName?: string;
  updatedAt: string;
  updatedBy?: string;
}
