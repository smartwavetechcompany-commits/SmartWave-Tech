export type Permission = 
  // --- DASHBOARD ---
  | 'view_dashboard'
  | 'export_dashboard'

  // --- MORNING FIVE & EXECUTIVE KPIs ---
  | 'view_morning_five'
  | 'view_financial_kpis'
  | 'manage_expense_data'
  | 'manage_review_integrations'

  // --- OPERATIONS HUB ---
  | 'view_operations'

  // --- RESERVATIONS ---
  | 'view_reservations'
  | 'create_reservations'
  | 'edit_reservations'
  | 'cancel_reservations'
  | 'delete_reservations'
  | 'block_restaurant_posting'

  // --- GUEST MANAGEMENT ---
  | 'view_guests'
  | 'add_guests'
  | 'edit_guests'
  | 'delete_guests'
  | 'export_guests'
  | 'deposit_guest_account'
  | 'view_loyalty'
  | 'manage_loyalty'

  // --- ROOM MANAGEMENT & STATUS ---
  | 'view_rooms'
  | 'view_room_status'
  | 'create_rooms'
  | 'edit_rooms'
  | 'delete_rooms'
  | 'block_rooms'
  | 'unblock_rooms'
  | 'change_room_status'

  // --- HOUSEKEEPING ---
  | 'view_housekeeping'
  | 'assign_housekeeping_tasks'
  | 'edit_housekeeping_tasks'
  | 'close_housekeeping_tasks'

  // --- F&B & BREAKFAST LIST ---
  | 'view_fb_orders'
  | 'create_fb_orders'
  | 'edit_fb_orders'
  | 'cancel_fb_orders'
  | 'delete_fb_orders'
  | 'view_breakfast_list'
  | 'serve_breakfast'
  | 'manage_breakfast_list'
  | 'export_breakfast_list'

  // --- TASKS & WORKFLOWS ---
  | 'view_tasks'
  | 'create_tasks'
  | 'edit_tasks'
  | 'delete_tasks'
  | 'manage_tasks'

  // --- ACCOUNTING & LEDGER ---
  | 'view_ledger'
  | 'post_charges'
  | 'receive_payments'
  | 'process_refunds'
  | 'reverse_transactions'
  | 'export_financial_data'
  | 'view_total_revenue_collected'

  // --- REPORTS & DSS ---
  | 'view_reports'
  | 'export_reports'
  | 'print_reports'
  | 'view_dss_report'
  | 'export_dss_report'

  // --- PROMOTIONS & DISCOUNTS ---
  | 'view_promotions'
  | 'manage_promotions'

  // --- SETTINGS ---
  | 'view_settings'
  | 'edit_settings'

  // --- EMAIL TEMPLATES & BRANDING ---
  | 'view_email_templates'
  | 'manage_email_templates'

  // --- USER MANAGEMENT ---
  | 'view_users'
  | 'create_users'
  | 'edit_users'
  | 'delete_users'
  | 'reset_passwords'
  | 'assign_roles'
  | 'suspend_users'
  | 'reactivate_users'

  // --- ROOM INVENTORY ---
  | 'view_inventory'
  | 'edit_inventory'
  | 'block_rooms_inventory'
  | 'release_rooms_inventory'

  // --- RATE MANAGEMENT ---
  | 'view_rates'
  | 'create_rates'
  | 'edit_rates'
  | 'delete_rates'

  // --- CHECK-IN / CHECK-OUT ---
  | 'check_in_guests'
  | 'check_out_guests'
  | 'override_checkout'
  | 'extend_stay'

  // --- CITY LEDGER & DEBT MANAGEMENT ---
  | 'view_city_ledger'
  | 'create_ledger_entries'
  | 'approve_ledger_transactions'
  | 'reverse_ledger_transactions'
  | 'view_debt_ledger'
  | 'transfer_debt'
  | 'adjust_debt'
  | 'write_off_debt'

  // --- HOUSE ACCOUNTS ---
  | 'view_house_accounts'
  | 'create_house_accounts'
  | 'edit_house_accounts'
  | 'close_house_accounts'

  // --- AUDITS ---
  | 'run_night_audit'
  | 'approve_night_audit'
  | 'reopen_audit'

  // --- PAYMENTS ---
  | 'receive_payment'
  | 'reverse_payment'
  | 'approve_refund'
  | 'void_transaction'

  // --- ADMINISTRATION ---
  | 'manage_hotels'
  | 'manage_branches'
  | 'manage_users_admin'
  | 'manage_roles_admin'
  | 'manage_permissions_admin'

  // --- LEGACY BACKWARDS-COMPATIBLE IDENTIFIERS ---
  | 'manage_staff' 
  | 'manage_rooms' 
  | 'manage_inventory'
  | 'create_room_blocks'
  | 'remove_room_blocks'
  | 'edit_guest_profiles'
  | 'process_payments' 
  | 'view_financial_records'
  | 'nightly_audit'
  | 'bypass_inventory_limits'
  | 'edit_hotel_settings'
  | 'access_super_admin'
  | 'view_activity_logs'
  | 'manage_roles'
  | 'access_front_desk'
  | 'manage_kitchen'
  | 'manage_maintenance'
  | 'manage_corporate'
  | 'delete_reservation'
  | 'edit_reservation';

export interface PermissionGroup {
  id: string;
  label: string;
  description: string;
  permissions: { id: Permission; label: string; description?: string }[];
}

export const PERMISSION_GROUPS: PermissionGroup[] = [
  {
    id: 'dashboard',
    label: 'Dashboard & Analytics',
    description: 'System-wide dashboards, metrics, and data export',
    permissions: [
      { id: 'view_dashboard', label: 'View Dashboard', description: 'Access main hotel KPI dashboard' },
      { id: 'export_dashboard', label: 'Export Dashboard Data', description: 'Download CSV and statistics' },
    ]
  },
  {
    id: 'morning_five',
    label: 'Morning Five Daily KPIs',
    description: 'Executive daily Occupancy, ADR, RevPAR, MTD GOP %, OTA Review Score & benchmarks',
    permissions: [
      { id: 'view_morning_five', label: 'View Morning Five Panel', description: 'View daily Occupancy %, Review Score, and Morning Five KPI cards' },
      { id: 'view_financial_kpis', label: 'View Financial KPIs (ADR, RevPAR, GOP %)', description: 'View revenue, ADR, RevPAR, GOP %, and channel ADR breakdowns' },
      { id: 'manage_expense_data', label: 'Manage Expense & Benchmark Data', description: 'Enter or import operating expenses (GOP) and competitor benchmarks' },
      { id: 'manage_review_integrations', label: 'Manage Review Integrations', description: 'Configure external OTA/Google place IDs and manual review ratings' },
    ]
  },
  {
    id: 'operations',
    label: 'Operations Hub',
    description: 'Unified property check-in/out, arrivals/departures, and floor operations view',
    permissions: [
      { id: 'view_operations', label: 'View Operations Hub', description: 'Access unified daily hotel operations center' },
    ]
  },
  {
    id: 'reservations',
    label: 'Reservations & Front Desk',
    description: 'Booking operations, reservation edits, check-in, and check-out',
    permissions: [
      { id: 'view_reservations', label: 'View Reservations', description: 'View bookings list and calendar' },
      { id: 'create_reservations', label: 'Create Reservations', description: 'Book new guest stays' },
      { id: 'edit_reservations', label: 'Edit Reservations', description: 'Modify dates, rates, and room assignments' },
      { id: 'cancel_reservations', label: 'Cancel Reservations', description: 'Cancel active bookings' },
      { id: 'delete_reservations', label: 'Delete Reservations', description: 'Permanently remove booking records' },
      { id: 'check_in_guests', label: 'Check-In Guests', description: 'Mark arrivals and issue room keys' },
      { id: 'check_out_guests', label: 'Check-Out Guests', description: 'Process guest departures and balance settlement' },
      { id: 'override_checkout', label: 'Override Checkout', description: 'Bypass unpaid balance restrictions' },
      { id: 'extend_stay', label: 'Extend Stay', description: 'Add nights to existing in-house stays' },
      { id: 'block_restaurant_posting', label: 'Block/Unblock Restaurant Posting for Rooms', description: 'Authorize staff to block or unblock restaurant charges on specific guest rooms' },
    ]
  },
  {
    id: 'guests',
    label: 'Guest Management',
    description: 'Guest profiles, identification, and loyalty records',
    permissions: [
      { id: 'view_guests', label: 'View Guests', description: 'Browse guest CRM directory' },
      { id: 'add_guests', label: 'Add Guests', description: 'Create new guest profiles' },
      { id: 'edit_guests', label: 'Edit Guests', description: 'Update contact details, ID, preferences' },
      { id: 'delete_guests', label: 'Delete Guests', description: 'Remove guest CRM records' },
      { id: 'export_guests', label: 'Export Guest Data', description: 'Export customer list' },
      { id: 'deposit_guest_account', label: 'Deposit Money to Guest Account', description: 'Authorize staff to deposit money into an individual guest account wallet' },
      { id: 'view_loyalty', label: 'View Guest Loyalty & Rewards', description: 'View guest loyalty balances, membership tiers, and loyalty transaction history' },
      { id: 'manage_loyalty', label: 'Manage Guest Loyalty Points & Programme', description: 'Award, deduct, redeem loyalty points, and manage loyalty programme operations' },
    ]
  },
  {
    id: 'rooms',
    label: 'Room Management & Blocking',
    description: 'Room inventory, maintenance blocking, and status control',
    permissions: [
      { id: 'view_rooms', label: 'View Rooms', description: 'View room grid and status' },
      { id: 'view_room_status', label: 'View Live Room Status Matrix', description: 'Access real-time room cleanliness and occupancy status board' },
      { id: 'change_room_status', label: 'Change Room Status', description: 'Change physical room status (Clean, Dirty, Maintenance, Out of Service)' },
      { id: 'create_rooms', label: 'Create Rooms', description: 'Add new rooms to property' },
      { id: 'edit_rooms', label: 'Edit Rooms', description: 'Change room numbers, types, or base rates' },
      { id: 'delete_rooms', label: 'Delete Rooms', description: 'Remove rooms from inventory' },
      { id: 'block_rooms', label: 'Block Rooms', description: 'Put rooms out-of-order or maintenance block' },
      { id: 'unblock_rooms', label: 'Unblock Rooms', description: 'Release room blocks back to inventory' },
    ]
  },
  {
    id: 'housekeeping',
    label: 'Housekeeping Operations',
    description: 'Room cleaning assignments, inspection, and status transitions',
    permissions: [
      { id: 'view_housekeeping', label: 'View Housekeeping', description: 'View cleaning schedule and room statuses' },
      { id: 'change_room_status', label: 'Change Room Cleanliness Status', description: 'Transition room between Clean, Dirty, and Cleaning' },
      { id: 'assign_housekeeping_tasks', label: 'Assign Tasks', description: 'Assign rooms to cleaners' },
      { id: 'edit_housekeeping_tasks', label: 'Edit Tasks', description: 'Update room clean/dirty states' },
      { id: 'close_housekeeping_tasks', label: 'Close Tasks', description: 'Mark cleaning tasks inspected and completed' },
    ]
  },
  {
    id: 'f_and_b',
    label: 'Food & Beverage / POS',
    description: 'Restaurant orders, kitchen queue, and room service billing',
    permissions: [
      { id: 'view_fb_orders', label: 'View F&B Orders', description: 'Browse restaurant orders and tickets' },
      { id: 'create_fb_orders', label: 'Create F&B Orders', description: 'Post food and beverage sales' },
      { id: 'edit_fb_orders', label: 'Edit F&B Orders', description: 'Modify line items and quantities' },
      { id: 'cancel_fb_orders', label: 'Cancel F&B Orders', description: 'Void or cancel kitchen orders' },
      { id: 'delete_fb_orders', label: 'Delete F&B Orders', description: 'Remove F&B order history' },
    ]
  },
  {
    id: 'breakfast_list',
    label: 'Breakfast List & Meal Roster',
    description: 'Daily guest breakfast entitlements, service tracking, and roster export',
    permissions: [
      { id: 'view_breakfast_list', label: 'View Breakfast List', description: 'View daily guest breakfast eligibility roster' },
      { id: 'serve_breakfast', label: 'Serve / Mark Breakfast', description: 'Mark guest breakfast entitlements as served' },
      { id: 'manage_breakfast_list', label: 'Manage Breakfast Plans & Overrides', description: 'Configure breakfast entitlements and meal plan notes' },
      { id: 'export_breakfast_list', label: 'Export / Print Breakfast List', description: 'Download CSV or print daily breakfast roster' },
    ]
  },
  {
    id: 'tasks',
    label: 'Tasks & Operational Assignments',
    description: 'Cross-department property tasks, follow-ups, and shift checklists',
    permissions: [
      { id: 'view_tasks', label: 'View Tasks Board', description: 'Browse hotel tasks and operational follow-ups' },
      { id: 'create_tasks', label: 'Create Tasks', description: 'Add and assign new operational tasks' },
      { id: 'edit_tasks', label: 'Edit / Update Tasks', description: 'Update task statuses, due dates, and notes' },
      { id: 'delete_tasks', label: 'Delete Tasks', description: 'Remove tasks from the property board' },
      { id: 'manage_tasks', label: 'Manage All Property Tasks', description: 'Full administrative control over all department task queues' },
    ]
  },
  {
    id: 'accounting',
    label: 'Accounting, Ledger & City Ledger',
    description: 'Financial ledger, postings, payments, city ledger accounts, and refunds',
    permissions: [
      { id: 'view_ledger', label: 'View Ledger', description: 'Inspect guest and corporate folios' },
      { id: 'post_charges', label: 'Post Charges', description: 'Add room, service, or incidental debits' },
      { id: 'receive_payments', label: 'Receive Payments', description: 'Record cash, card, and bank receipts' },
      { id: 'process_refunds', label: 'Process Refunds', description: 'Issue refunds to customers' },
      { id: 'reverse_transactions', label: 'Reverse Transactions', description: 'Reverse accidental or disputed entries' },
      { id: 'export_financial_data', label: 'Export Financial Data', description: 'Download transaction audits' },
      { id: 'view_total_revenue_collected', label: 'View Total Revenue Collected', description: 'Authorize staff (e.g., Finance) to view the hotel Total Collected revenue amount' },
      { id: 'view_city_ledger', label: 'View City Ledger', description: 'Corporate accounts and receivables' },
      { id: 'view_debt_ledger', label: 'View Outstanding Debt Ledger', description: 'Access guest receivables and aging reports' },
      { id: 'transfer_debt', label: 'Transfer Debt', description: 'Transfer debt to Corporate, City Ledger, or House accounts' },
      { id: 'adjust_debt', label: 'Adjust Debt', description: 'Make approved balance adjustments and credit notes' },
      { id: 'write_off_debt', label: 'Write-Off Debt', description: 'Authorize debt write-offs with mandatory reason' },
      { id: 'create_ledger_entries', label: 'Create Ledger Entries', description: 'Post manual ledger journals' },
      { id: 'approve_ledger_transactions', label: 'Approve Transactions', description: 'Authorize high-value adjustments' },
      { id: 'reverse_ledger_transactions', label: 'Reverse Ledger Transactions', description: 'Rollback erroneous postings' },
      { id: 'view_house_accounts', label: 'View House Accounts', description: 'Internal hotel operational accounts' },
      { id: 'create_house_accounts', label: 'Create House Accounts', description: 'Open new internal billing accounts' },
      { id: 'edit_house_accounts', label: 'Edit House Accounts', description: 'Modify house account limits' },
      { id: 'close_house_accounts', label: 'Close House Accounts', description: 'Archive house account balances' },
    ]
  },
  {
    id: 'payments',
    label: 'Payment Transactions & Voids',
    description: 'Cashier transactions, receipts, and void authorizations',
    permissions: [
      { id: 'receive_payment', label: 'Receive Payment', description: 'Take payments at front desk' },
      { id: 'reverse_payment', label: 'Reverse Payment', description: 'Reverse settled receipt' },
      { id: 'approve_refund', label: 'Approve Refund', description: 'Authorize refund requests' },
      { id: 'void_transaction', label: 'Void Transaction', description: 'Void receipt or POS ticket' },
    ]
  },
  {
    id: 'audits',
    label: 'Nightly Audit Operations',
    description: 'EOD financial closing, room rate posting, and date roll',
    permissions: [
      { id: 'run_night_audit', label: 'Run Night Audit', description: 'Execute daily audit roll and auto-deductions' },
      { id: 'approve_night_audit', label: 'Approve Night Audit', description: 'Confirm and finalize audit ledger balance' },
      { id: 'reopen_audit', label: 'Reopen Audit', description: 'Re-run past business date closure' },
    ]
  },
  {
    id: 'rates_inventory',
    label: 'Rates & Store Inventory',
    description: 'Room pricing tiers, seasonal tariffs, and stock inventory',
    permissions: [
      { id: 'view_rates', label: 'View Rates', description: 'Inspect room rate tiers' },
      { id: 'create_rates', label: 'Create Rates', description: 'Configure new rate plans and discounts' },
      { id: 'edit_rates', label: 'Edit Rates', description: 'Update pricing configurations' },
      { id: 'delete_rates', label: 'Delete Rates', description: 'Remove inactive rate tiers' },
      { id: 'view_inventory', label: 'View Inventory', description: 'Check hotel store stock levels' },
      { id: 'edit_inventory', label: 'Edit Inventory', description: 'Update stock levels, POs, and transfers' },
    ]
  },
  {
    id: 'maintenance',
    label: 'Maintenance & Facility Management',
    description: 'Work orders, equipment repairs, room maintenance blocks, and inspections',
    permissions: [
      { id: 'manage_maintenance', label: 'Access Maintenance', description: 'Access work orders and equipment tracking' },
      { id: 'block_rooms', label: 'Place Room Maintenance Block', description: 'Take rooms out-of-order for repairs' },
      { id: 'unblock_rooms', label: 'Clear Maintenance Block', description: 'Release rooms back into sellable inventory' },
    ]
  },
  {
    id: 'corporate',
    label: 'Corporate Accounts & Direct Billing',
    description: 'Corporate client contracts, company ledgers, credit limits, and invoicing',
    permissions: [
      { id: 'manage_corporate', label: 'Manage Corporate Accounts', description: 'Create and manage corporate customer accounts' },
      { id: 'view_city_ledger', label: 'View Corporate Receivables', description: 'Inspect corporate billing and city ledger' },
    ]
  },
  {
    id: 'reports',
    label: 'Reports & Business Intelligence',
    description: 'Managerial, occupancy, financial, tax, and DSS compliance reports',
    permissions: [
      { id: 'view_reports', label: 'View Reports', description: 'Access PMS reports repository' },
      { id: 'export_reports', label: 'Export Reports', description: 'Download report files in CSV / Excel' },
      { id: 'print_reports', label: 'Print Reports', description: 'Print shift and operational reports' },
      { id: 'view_dss_report', label: 'View DSS Guest Report', description: 'Access Nigerian Immigration / DSS daily guest security report' },
      { id: 'export_dss_report', label: 'Export / Print DSS Report', description: 'Export or print official DSS guest submission records' },
    ]
  },
  {
    id: 'promotions',
    label: 'Discounts & Promotional Campaigns',
    description: 'Promo codes, seasonal discounts, and promotional campaign management',
    permissions: [
      { id: 'view_promotions', label: 'View Promotions & Discounts', description: 'Browse active discount codes and promotional campaigns' },
      { id: 'manage_promotions', label: 'Manage Promotions & Discounts', description: 'Create, edit, activate, and deactivate discount campaigns' },
    ]
  },
  {
    id: 'users',
    label: 'User Management & Security Control',
    description: 'Create staff, assign roles, reset passwords, lock/unlock accounts',
    permissions: [
      { id: 'view_users', label: 'View Users', description: 'Browse staff roster' },
      { id: 'create_users', label: 'Create Users', description: 'Add new staff members' },
      { id: 'edit_users', label: 'Edit Users', description: 'Update staff contact and department' },
      { id: 'delete_users', label: 'Delete Users', description: 'Remove staff accounts' },
      { id: 'reset_passwords', label: 'Reset Passwords', description: 'Issue temporary passwords for staff' },
      { id: 'assign_roles', label: 'Assign Roles', description: 'Modify user access roles and permissions' },
      { id: 'suspend_users', label: 'Suspend Users', description: 'Lock user accounts immediately' },
      { id: 'reactivate_users', label: 'Reactivate Users', description: 'Unlock suspended staff accounts' },
    ]
  },
  {
    id: 'administration',
    label: 'Hotel Administration & Role Builder',
    description: 'Configure hotel settings, manage branches, and build custom roles',
    permissions: [
      { id: 'view_settings', label: 'View Settings', description: 'Inspect hotel operational settings' },
      { id: 'edit_settings', label: 'Edit Settings', description: 'Modify checkout, tax, and hotel policies' },
      { id: 'manage_hotels', label: 'Manage Hotel Organization', description: 'Update property branding and setup' },
      { id: 'manage_roles_admin', label: 'Build & Manage Custom Roles', description: 'Create, clone, and edit roles' },
      { id: 'manage_permissions_admin', label: 'Manage Permissions', description: 'Granular permissions configuration' },
    ]
  },
  {
    id: 'email_templates',
    label: 'Email Templates & Branding',
    description: 'Guest transactional email templates, sender branding, event toggles, and image library',
    permissions: [
      { id: 'view_email_templates', label: 'View Email Templates', description: 'Inspect hotel email templates, preview layouts, and view email settings' },
      { id: 'manage_email_templates', label: 'Manage Email Templates & Settings', description: 'Edit, publish, toggle templates, update sender settings, and manage email images' },
    ]
  }
];

export const ALL_PERMISSIONS: Permission[] = PERMISSION_GROUPS.flatMap(g => g.permissions.map(p => p.id));

// System Role Templates with granular defaults
export const SYSTEM_ROLE_TEMPLATES: Record<string, { name: string; description: string; permissions: Permission[] }> = {
  frontDeskAgent: {
    name: 'Front Desk Agent',
    description: 'Check-in, check-out, bookings, and guest folio billing',
    permissions: [
      'view_dashboard', 'view_operations', 'view_reservations', 'create_reservations', 'edit_reservations',
      'check_in_guests', 'check_out_guests', 'extend_stay', 'view_guests', 'add_guests',
      'edit_guests', 'view_rooms', 'view_room_status', 'view_housekeeping', 'view_fb_orders', 'create_fb_orders',
      'view_breakfast_list', 'serve_breakfast', 'view_tasks', 'create_tasks', 'edit_tasks', 'view_dss_report',
      'view_ledger', 'post_charges', 'receive_payments', 'receive_payment',
      // Legacy aliases
      'access_front_desk', 'edit_guest_profiles', 'process_payments'
    ]
  },
  frontDeskSupervisor: {
    name: 'Front Desk Supervisor',
    description: 'Front desk operations plus voids, room blocks, cancellations, and night audit',
    permissions: [
      'view_dashboard', 'export_dashboard', 'view_operations', 'view_reservations', 'create_reservations',
      'edit_reservations', 'cancel_reservations', 'check_in_guests', 'check_out_guests',
      'override_checkout', 'extend_stay', 'view_guests', 'add_guests', 'edit_guests',
      'view_rooms', 'view_room_status', 'change_room_status', 'block_rooms', 'unblock_rooms', 'view_housekeeping', 'view_fb_orders',
      'create_fb_orders', 'view_breakfast_list', 'serve_breakfast', 'manage_breakfast_list', 'export_breakfast_list',
      'view_tasks', 'create_tasks', 'edit_tasks', 'manage_tasks',
      'view_ledger', 'post_charges', 'receive_payments', 'receive_payment',
      'void_transaction', 'run_night_audit', 'view_reports', 'export_reports', 'print_reports', 'view_dss_report', 'export_dss_report',
      'view_promotions',
      // Legacy aliases
      'access_front_desk', 'manage_rooms', 'create_room_blocks', 'remove_room_blocks',
      'edit_guest_profiles', 'process_payments', 'nightly_audit', 'view_reports'
    ]
  },
  accountant: {
    name: 'Accountant',
    description: 'Finance, ledger auditing, tax management, invoicing, and refunds',
    permissions: [
      'view_dashboard', 'export_dashboard', 'view_reservations', 'view_guests',
      'view_ledger', 'post_charges', 'receive_payments', 'process_refunds',
      'reverse_transactions', 'export_financial_data', 'view_city_ledger',
      'view_debt_ledger', 'transfer_debt', 'adjust_debt', 'write_off_debt',
      'create_ledger_entries', 'approve_ledger_transactions', 'reverse_ledger_transactions',
      'view_house_accounts', 'create_house_accounts', 'edit_house_accounts',
      'receive_payment', 'reverse_payment', 'approve_refund', 'void_transaction',
      'view_reports', 'export_reports', 'print_reports', 'view_dss_report', 'export_dss_report',
      'view_promotions',
      // Legacy aliases
      'view_financial_records', 'process_payments', 'process_refunds', 'view_reports', 'export_reports'
    ]
  },
  nightAuditor: {
    name: 'Night Auditor',
    description: 'End-of-day financial reconciliation, room charge posting, and date rollover',
    permissions: [
      'view_dashboard', 'export_dashboard', 'view_operations', 'view_reservations', 'view_rooms', 'view_room_status',
      'view_breakfast_list', 'view_tasks', 'view_dss_report', 'export_dss_report',
      'view_ledger', 'post_charges', 'receive_payments', 'run_night_audit',
      'approve_night_audit', 'reopen_audit', 'view_reports', 'export_reports', 'print_reports',
      // Legacy aliases
      'nightly_audit', 'view_financial_records', 'access_front_desk', 'view_reports'
    ]
  },
  housekeepingManager: {
    name: 'Housekeeping Manager',
    description: 'Room cleanliness, cleaning task assignments, inspection, and linen inventory',
    permissions: [
      'view_dashboard', 'view_rooms', 'view_room_status', 'change_room_status', 'block_rooms', 'unblock_rooms',
      'view_housekeeping', 'assign_housekeeping_tasks', 'edit_housekeeping_tasks',
      'close_housekeeping_tasks', 'view_tasks', 'create_tasks', 'edit_tasks', 'manage_tasks',
      'view_inventory', 'edit_inventory',
      // Legacy aliases
      'manage_rooms', 'manage_inventory'
    ]
  },
  revenueManager: {
    name: 'Revenue Manager',
    description: 'Room pricing, rate tiers, corporate rates, room block management, and yield reports',
    permissions: [
      'view_dashboard', 'export_dashboard', 'view_reservations', 'view_rooms',
      'block_rooms', 'unblock_rooms', 'view_rates', 'create_rates', 'edit_rates', 'delete_rates',
      'view_promotions', 'manage_promotions',
      'view_reports', 'export_reports', 'print_reports', 'view_dss_report', 'export_dss_report',
      // Legacy aliases
      'manage_rooms', 'view_reports', 'export_reports', 'manage_corporate'
    ]
  },
  hotelManager: {
    name: 'Hotel Manager',
    description: 'Comprehensive property supervision across operations, staff, and finance',
    permissions: [
      ...ALL_PERMISSIONS.filter(p => !['access_super_admin', 'view_total_revenue_collected', 'view_email_templates', 'manage_email_templates', 'view_loyalty', 'manage_loyalty', 'view_morning_five', 'view_financial_kpis', 'manage_expense_data', 'manage_review_integrations'].includes(p))
    ]
  },
  generalManager: {
    name: 'General Manager',
    description: 'Full operational, administrative, and strategic authority over the hotel property',
    permissions: [
      ...ALL_PERMISSIONS.filter(p => !['access_super_admin', 'view_total_revenue_collected', 'view_email_templates', 'manage_email_templates', 'view_loyalty', 'manage_loyalty', 'view_morning_five', 'view_financial_kpis', 'manage_expense_data', 'manage_review_integrations'].includes(p))
    ]
  },
  hotelOwner: {
    name: 'Hotel Owner',
    description: 'Executive ownership role with complete configuration and financial authority',
    permissions: [
      ...ALL_PERMISSIONS.filter(p => !['access_super_admin', 'view_total_revenue_collected', 'view_email_templates', 'manage_email_templates', 'view_loyalty', 'manage_loyalty', 'view_morning_five', 'view_financial_kpis', 'manage_expense_data', 'manage_review_integrations'].includes(p))
    ]
  }
};

export const BASE_ROLE_PERMISSIONS: Record<string, Permission[]> = {
  superAdmin: ALL_PERMISSIONS,
  hotelAdmin: ALL_PERMISSIONS.filter(p => !['access_super_admin', 'view_total_revenue_collected'].includes(p)),
  admin: ALL_PERMISSIONS.filter(p => !['access_super_admin', 'view_total_revenue_collected', 'view_morning_five', 'view_financial_kpis', 'manage_expense_data', 'manage_review_integrations'].includes(p)),
  manager: SYSTEM_ROLE_TEMPLATES.hotelManager.permissions.filter(p => ![
    'manage_staff', 'manage_roles', 'manage_roles_admin', 'manage_permissions_admin',
    'create_users', 'edit_users', 'delete_users', 'assign_roles',
    'suspend_users', 'reactivate_users', 'reset_passwords', 'manage_users_admin',
    'view_morning_five', 'view_financial_kpis', 'manage_expense_data', 'manage_review_integrations'
  ].includes(p)),
  frontDesk: SYSTEM_ROLE_TEMPLATES.frontDeskAgent.permissions,
  receptionist: SYSTEM_ROLE_TEMPLATES.frontDeskAgent.permissions,
  accountant: SYSTEM_ROLE_TEMPLATES.accountant.permissions,
  housekeeper: SYSTEM_ROLE_TEMPLATES.housekeepingManager.permissions,
  maintenance: ['view_rooms', 'view_room_status', 'block_rooms', 'unblock_rooms', 'view_inventory', 'manage_maintenance', 'manage_rooms', 'view_tasks', 'create_tasks', 'edit_tasks'],
  kitchen: [
    ...SYSTEM_ROLE_TEMPLATES.frontDeskAgent.permissions.filter(p => p.includes('fb') || p === 'manage_kitchen'),
    'view_breakfast_list', 'serve_breakfast', 'manage_breakfast_list', 'export_breakfast_list', 'view_tasks'
  ],
  corporate: ['view_reservations', 'view_ledger', 'manage_corporate'],
  staff: ['view_dashboard', 'view_reservations', 'view_rooms']
};

/**
 * Maps permissions to exact naming synonyms ONLY.
 * NEVER expands an action permission to an unrelated action or view permission.
 * No automatic permission expansion. No privilege escalation.
 */
const SYNONYM_MAP: Record<string, Permission[]> = {
  change_room_status: ['change_room_status'],
  edit_reservations: ['edit_reservations', 'edit_reservation'],
  edit_reservation: ['edit_reservations', 'edit_reservation'],
  delete_reservations: ['delete_reservations', 'delete_reservation'],
  delete_reservation: ['delete_reservations', 'delete_reservation'],
  cancel_reservations: ['cancel_reservations'],
  extend_stay: ['extend_stay'],
  add_guests: ['add_guests'],
  edit_guests: ['edit_guests', 'edit_guest_profiles'],
  edit_guest_profiles: ['edit_guest_profiles', 'edit_guests'],
  delete_guests: ['delete_guests'],
  export_guests: ['export_guests'],
  receive_payments: ['receive_payments', 'receive_payment'],
  receive_payment: ['receive_payment', 'receive_payments'],
  process_payments: ['process_payments'],
  reverse_transactions: ['reverse_transactions', 'void_transaction'],
  void_transaction: ['void_transaction', 'reverse_transactions'],
  manage_roles: ['manage_roles', 'manage_roles_admin', 'manage_permissions_admin'],
  manage_roles_admin: ['manage_roles_admin', 'manage_roles', 'manage_permissions_admin'],
  manage_permissions_admin: ['manage_permissions_admin', 'manage_roles', 'manage_roles_admin'],
  assign_roles: ['assign_roles'],
  manage_staff: ['manage_staff', 'manage_users_admin'],
  manage_users_admin: ['manage_users_admin', 'manage_staff'],
  edit_settings: ['edit_settings', 'edit_hotel_settings'],
  edit_hotel_settings: ['edit_hotel_settings', 'edit_settings']
};

/**
 * Granular mapping from permission ID to Firestore structured object keys:
 * e.g., { reservations: { view: true, create: false, checkIn: false } }
 */
const PERMISSION_FIELD_PATH_MAP: Record<string, { modules: string[]; actions: string[] }> = {
  // Reservations
  view_reservations: { modules: ['reservations', 'frontDesk'], actions: ['view', 'viewReservations', 'read'] },
  access_front_desk: { modules: ['reservations', 'frontDesk'], actions: ['access', 'view', 'accessFrontDesk', 'frontDesk'] },
  create_reservations: { modules: ['reservations', 'frontDesk'], actions: ['create', 'createReservations', 'add'] },
  edit_reservations: { modules: ['reservations', 'frontDesk'], actions: ['edit', 'editReservations', 'update'] },
  edit_reservation: { modules: ['reservations', 'frontDesk'], actions: ['edit', 'editReservations', 'update'] },
  cancel_reservations: { modules: ['reservations', 'frontDesk'], actions: ['cancel', 'cancelReservations'] },
  delete_reservations: { modules: ['reservations', 'frontDesk'], actions: ['delete', 'deleteReservations'] },
  delete_reservation: { modules: ['reservations', 'frontDesk'], actions: ['delete', 'deleteReservations'] },
  check_in_guests: { modules: ['reservations', 'frontDesk'], actions: ['checkIn', 'check_in', 'checkInGuests'] },
  check_out_guests: { modules: ['reservations', 'frontDesk'], actions: ['checkOut', 'check_out', 'checkOutGuests'] },
  extend_stay: { modules: ['reservations', 'frontDesk'], actions: ['extend', 'extendStay'] },
  override_checkout: { modules: ['reservations', 'frontDesk'], actions: ['overrideCheckout', 'override_checkout'] },
  block_restaurant_posting: { modules: ['reservations', 'frontDesk', 'rooms'], actions: ['blockRestaurantPosting', 'block_restaurant_posting'] },

  // Rooms
  view_rooms: { modules: ['rooms'], actions: ['view', 'viewRooms', 'read'] },
  view_room_status: { modules: ['rooms', 'room_status'], actions: ['viewRoomStatus', 'view_room_status', 'view', 'read'] },
  change_room_status: { modules: ['rooms', 'room_status', 'housekeeping'], actions: ['changeStatus', 'change_room_status', 'updateStatus', 'status'] },
  manage_rooms: { modules: ['rooms', 'room_status'], actions: ['manage', 'manageRooms', 'edit'] },
  create_rooms: { modules: ['rooms'], actions: ['create', 'createRooms'] },
  edit_rooms: { modules: ['rooms'], actions: ['edit', 'editRooms'] },
  delete_rooms: { modules: ['rooms'], actions: ['delete', 'deleteRooms'] },
  block_rooms: { modules: ['rooms'], actions: ['block', 'blockRooms'] },
  unblock_rooms: { modules: ['rooms'], actions: ['unblock', 'unblockRooms'] },

  // Guests
  view_guests: { modules: ['guests'], actions: ['view', 'viewGuests', 'read'] },
  add_guests: { modules: ['guests'], actions: ['create', 'add', 'addGuests'] },
  edit_guests: { modules: ['guests'], actions: ['edit', 'editGuests'] },
  edit_guest_profiles: { modules: ['guests'], actions: ['editProfiles', 'editGuestProfiles', 'edit'] },
  delete_guests: { modules: ['guests'], actions: ['delete', 'deleteGuests'] },
  export_guests: { modules: ['guests'], actions: ['export', 'exportGuests'] },
  deposit_guest_account: { modules: ['guests', 'finance', 'reservations', 'frontDesk'], actions: ['depositGuestAccount', 'deposit_guest_account'] },
  view_loyalty: { modules: ['guests', 'loyalty'], actions: ['viewLoyalty', 'view_loyalty', 'read'] },
  manage_loyalty: { modules: ['guests', 'loyalty'], actions: ['manageLoyalty', 'manage_loyalty', 'adjustPoints'] },

  // Housekeeping
  view_housekeeping: { modules: ['housekeeping'], actions: ['view', 'viewHousekeeping', 'read'] },
  assign_housekeeping_tasks: { modules: ['housekeeping'], actions: ['assign', 'assignTasks'] },
  edit_housekeeping_tasks: { modules: ['housekeeping'], actions: ['edit', 'editTasks'] },
  close_housekeeping_tasks: { modules: ['housekeeping'], actions: ['close', 'closeTasks'] },

  // Kitchen / F&B & Breakfast List
  view_fb_orders: { modules: ['kitchen', 'fandb'], actions: ['view', 'viewOrders', 'read'] },
  create_fb_orders: { modules: ['kitchen', 'fandb'], actions: ['create', 'createOrders'] },
  edit_fb_orders: { modules: ['kitchen', 'fandb'], actions: ['edit', 'editOrders'] },
  cancel_fb_orders: { modules: ['kitchen', 'fandb'], actions: ['cancel', 'cancelOrders'] },
  delete_fb_orders: { modules: ['kitchen', 'fandb'], actions: ['delete', 'deleteOrders'] },
  manage_kitchen: { modules: ['kitchen', 'fandb'], actions: ['manage', 'manageKitchen'] },
  view_breakfast_list: { modules: ['breakfast_list', 'breakfastList'], actions: ['view', 'viewBreakfastList', 'read'] },
  serve_breakfast: { modules: ['breakfast_list', 'breakfastList'], actions: ['serve', 'serveBreakfast'] },
  manage_breakfast_list: { modules: ['breakfast_list', 'breakfastList'], actions: ['manage', 'manageBreakfastList', 'edit'] },
  export_breakfast_list: { modules: ['breakfast_list', 'breakfastList'], actions: ['export', 'print', 'exportBreakfastList'] },

  // Tasks
  view_tasks: { modules: ['tasks'], actions: ['view', 'viewTasks', 'read'] },
  create_tasks: { modules: ['tasks'], actions: ['create', 'add', 'createTasks'] },
  edit_tasks: { modules: ['tasks'], actions: ['edit', 'update', 'editTasks'] },
  delete_tasks: { modules: ['tasks'], actions: ['delete', 'deleteTasks'] },
  manage_tasks: { modules: ['tasks'], actions: ['manage', 'manageTasks'] },

  // Inventory & Rates
  view_inventory: { modules: ['inventory'], actions: ['view', 'viewInventory', 'read'] },
  manage_inventory: { modules: ['inventory'], actions: ['manage', 'manageInventory'] },
  edit_inventory: { modules: ['inventory'], actions: ['edit', 'editInventory'] },
  view_rates: { modules: ['rates'], actions: ['view', 'viewRates', 'read'] },
  create_rates: { modules: ['rates'], actions: ['create', 'createRates'] },
  edit_rates: { modules: ['rates'], actions: ['edit', 'editRates'] },
  delete_rates: { modules: ['rates'], actions: ['delete', 'deleteRates'] },

  // Maintenance
  manage_maintenance: { modules: ['maintenance'], actions: ['manage', 'view'] },

  // Corporate
  manage_corporate: { modules: ['corporate'], actions: ['manage'] },

  // Finance, Debt Ledger & House Accounts
  view_financial_records: { modules: ['finance'], actions: ['view', 'viewRecords', 'read'] },
  view_ledger: { modules: ['finance'], actions: ['viewLedger', 'ledger'] },
  create_ledger_entries: { modules: ['finance'], actions: ['createLedgerEntries', 'create_ledger_entries'] },
  approve_ledger_transactions: { modules: ['finance'], actions: ['approveLedgerTransactions', 'approve_ledger_transactions'] },
  reverse_ledger_transactions: { modules: ['finance'], actions: ['reverseLedgerTransactions', 'reverse_ledger_transactions'] },
  process_payments: { modules: ['finance'], actions: ['payments', 'processPayments'] },
  receive_payment: { modules: ['finance'], actions: ['payments', 'receivePayment', 'receivePayments'] },
  receive_payments: { modules: ['finance'], actions: ['payments', 'receivePayment', 'receivePayments'] },
  reverse_payment: { modules: ['finance'], actions: ['reversePayment', 'reverse_payment'] },
  post_charges: { modules: ['finance'], actions: ['postCharges', 'charges'] },
  process_refunds: { modules: ['finance'], actions: ['refunds', 'processRefunds'] },
  approve_refund: { modules: ['finance'], actions: ['approveRefund', 'approve_refund'] },
  reverse_transactions: { modules: ['finance'], actions: ['reverseTransactions', 'reverse_transactions'] },
  void_transaction: { modules: ['finance'], actions: ['void', 'voidTransaction'] },
  export_financial_data: { modules: ['finance'], actions: ['export', 'exportFinancial'] },
  view_total_revenue_collected: { modules: ['finance', 'dashboard'], actions: ['viewTotalRevenueCollected', 'view_total_revenue_collected'] },
  view_debt_ledger: { modules: ['finance', 'debt_ledger'], actions: ['viewDebtLedger', 'debtLedger', 'view'] },
  transfer_debt: { modules: ['finance', 'debt_ledger'], actions: ['transferDebt', 'transfer_debt', 'transfer'] },
  adjust_debt: { modules: ['finance', 'debt_ledger'], actions: ['adjustDebt', 'adjust_debt', 'adjust'] },
  write_off_debt: { modules: ['finance', 'debt_ledger'], actions: ['writeOffDebt', 'write_off_debt', 'writeOff'] },
  view_city_ledger: { modules: ['finance', 'corporate'], actions: ['viewCityLedger', 'cityLedger'] },
  view_house_accounts: { modules: ['finance', 'house_accounts'], actions: ['viewHouseAccounts', 'view_house_accounts', 'view'] },
  create_house_accounts: { modules: ['finance', 'house_accounts'], actions: ['createHouseAccounts', 'create_house_accounts', 'create'] },
  edit_house_accounts: { modules: ['finance', 'house_accounts'], actions: ['editHouseAccounts', 'edit_house_accounts', 'edit'] },
  close_house_accounts: { modules: ['finance', 'house_accounts'], actions: ['closeHouseAccounts', 'close_house_accounts', 'close'] },

  // Audits
  nightly_audit: { modules: ['audits'], actions: ['view', 'run', 'audit'] },
  run_night_audit: { modules: ['audits'], actions: ['run', 'runNightAudit'] },
  approve_night_audit: { modules: ['audits'], actions: ['approve', 'approveNightAudit'] },
  reopen_audit: { modules: ['audits'], actions: ['reopen', 'reopenAudit'] },

  // Reports & DSS
  view_reports: { modules: ['reports'], actions: ['view', 'viewReports', 'read'] },
  export_reports: { modules: ['reports'], actions: ['export', 'exportReports'] },
  print_reports: { modules: ['reports'], actions: ['print', 'printReports'] },
  view_dss_report: { modules: ['dss_report', 'reports'], actions: ['viewDssReport', 'view_dss_report', 'view', 'read'] },
  export_dss_report: { modules: ['dss_report', 'reports'], actions: ['exportDssReport', 'export_dss_report', 'export', 'print'] },

  // Promotions
  view_promotions: { modules: ['promotions'], actions: ['view', 'viewPromotions', 'read'] },
  manage_promotions: { modules: ['promotions'], actions: ['manage', 'managePromotions', 'edit', 'create'] },

  // Staff & Activity Logs
  manage_staff: { modules: ['staff'], actions: ['manage', 'manageStaff'] },
  manage_users_admin: { modules: ['staff'], actions: ['manageUsersAdmin', 'manage'] },
  view_users: { modules: ['staff'], actions: ['view', 'viewUsers', 'read'] },
  create_users: { modules: ['staff'], actions: ['create', 'createUsers'] },
  edit_users: { modules: ['staff'], actions: ['edit', 'editUsers'] },
  delete_users: { modules: ['staff'], actions: ['delete', 'deleteUsers'] },
  assign_roles: { modules: ['staff'], actions: ['assignRoles', 'roles'] },
  suspend_users: { modules: ['staff'], actions: ['suspend', 'suspendUsers'] },
  reactivate_users: { modules: ['staff'], actions: ['reactivate', 'reactivateUsers'] },
  reset_passwords: { modules: ['staff'], actions: ['resetPasswords'] },
  view_activity_logs: { modules: ['staff', 'activity_logs'], actions: ['viewActivityLogs', 'logs', 'view'] },

  // Settings
  view_settings: { modules: ['settings'], actions: ['view', 'viewSettings', 'read'] },
  edit_settings: { modules: ['settings'], actions: ['edit', 'editSettings'] },
  edit_hotel_settings: { modules: ['settings'], actions: ['editHotelSettings', 'edit'] },
  manage_hotels: { modules: ['settings'], actions: ['manageHotels', 'manage_hotels'] },
  manage_roles: { modules: ['settings'], actions: ['manageRoles', 'roles'] },
  manage_roles_admin: { modules: ['settings'], actions: ['manageRolesAdmin', 'manage_roles_admin', 'roles'] },
  manage_permissions_admin: { modules: ['settings'], actions: ['managePermissionsAdmin', 'manage_permissions_admin'] },

  // Email Templates & Branding
  view_email_templates: { modules: ['email_templates', 'emailTemplates'], actions: ['view', 'read', 'viewEmailTemplates'] },
  manage_email_templates: { modules: ['email_templates', 'emailTemplates'], actions: ['manage', 'edit', 'publish', 'manageEmailTemplates'] },

  // Dashboard & Operations
  view_dashboard: { modules: ['dashboard'], actions: ['view', 'viewDashboard', 'read'] },
  export_dashboard: { modules: ['dashboard'], actions: ['export', 'exportDashboard'] },
  view_morning_five: { modules: ['morning_five', 'dashboard'], actions: ['viewMorningFive', 'view_morning_five', 'view'] },
  view_financial_kpis: { modules: ['morning_five', 'dashboard', 'finance'], actions: ['viewFinancialKpis', 'view_financial_kpis'] },
  manage_expense_data: { modules: ['morning_five', 'finance'], actions: ['manageExpenseData', 'manage_expense_data'] },
  manage_review_integrations: { modules: ['morning_five', 'settings'], actions: ['manageReviewIntegrations', 'manage_review_integrations'] },
  view_operations: { modules: ['operations'], actions: ['view', 'viewOperations', 'read'] }
};

/**
 * Checks if a permissions collection (array or Firestore nested object) grants a specific permission.
 */
function evaluateExplicitPermissions(
  permissions: any, 
  permission: Permission,
  synonyms: Permission[]
): boolean {
  if (!permissions) return false;

  // Case 1: permissions is an array of strings e.g. ['view_reservations', 'check_in_guests']
  if (Array.isArray(permissions)) {
    const normalizedSet = new Set(
      permissions
        .filter((p) => typeof p === 'string')
        .map((p) => p.trim().toLowerCase())
    );
    if (normalizedSet.has('all')) return true;
    return synonyms.some((s) => normalizedSet.has(String(s).trim().toLowerCase()));
  }

  // Case 2: permissions is a structured object e.g. { reservations: { view: true, create: false } }
  if (typeof permissions === 'object') {
    // Check flat keys first (exact, then case-insensitive trimmed fallback for strict boolean true)
    for (const s of synonyms) {
      if (permissions[s] === true) return true;
    }
    const normalizedTrueKeys = new Set(
      Object.entries(permissions)
        .filter(([, val]) => val === true)
        .map(([key]) => key.trim().toLowerCase())
    );
    for (const s of synonyms) {
      if (normalizedTrueKeys.has(String(s).trim().toLowerCase())) return true;
    }

    // Check mapped nested module/action paths
    const mapping = PERMISSION_FIELD_PATH_MAP[permission];
    if (mapping) {
      for (const mod of mapping.modules) {
        const modObj = permissions[mod];
        if (typeof modObj === 'object' && modObj !== null) {
          for (const act of mapping.actions) {
            if (modObj[act] === true) return true;
          }
        }
      }
    }
  }

  return false;
}

/**
 * Checks if a user profile has a specific action permission.
 * Fully granular RBAC:
 * - Module visibility does NOT automatically grant action permissions.
 * - Every action checks its own permission.
 * - No implicit permission inheritance or escalation.
 */
export const hasPermission = (
  profile: any, 
  permission: Permission,
  customRoles: any[] = []
): boolean => {
  if (!profile) return false;
  
  // Super Admins have unrestricted access to all PMS modules
  const role = profile.role;
  if (role === 'superAdmin') return true;

  // If user account is suspended or inactive, deny all access
  if (profile.status === 'suspended' || profile.status === 'inactive') {
    return false;
  }

  // Hotel Admins automatically have full administrative access within their property except superAdmin portal
  // and Morning Five when the hotelAdmin profile was created as a staff account with explicit/custom permissions.
  if (role === 'hotelAdmin' || role === 'hotel_admin') {
    if (
      permission === 'view_morning_five' ||
      permission === 'view_financial_kpis' ||
      permission === 'manage_expense_data' ||
      permission === 'manage_review_integrations'
    ) {
      const isCreatedSecondaryAdmin =
        Boolean(profile.activationEmailSentBy) ||
        Boolean(profile.activationToken) ||
        Boolean(profile.activationLink) ||
        Boolean(profile.customRoleId) ||
        Array.isArray(profile.permissions);
      if (!isCreatedSecondaryAdmin) {
        return true;
      }
      // Fall through to explicit customRoleId / profile.permissions evaluation below
    } else {
      return permission !== 'access_super_admin';
    }
  }

  const synonyms = SYNONYM_MAP[permission] || [permission];

  // 1. Custom Role assigned to this user:
  // If the user has a custom role assigned, the active definition in customRoles takes priority
  // so updates to the role in Role Builder take effect immediately across all sessions!
  if (profile.customRoleId) {
    if (customRoles.length > 0) {
      const customRole = customRoles.find(r => r.id === profile.customRoleId);
      if (customRole) {
        if (customRole.status === 'disabled' || customRole.status === 'archived') {
          return false;
        }
        const rolePerms = customRole.permissions || [];
        return evaluateExplicitPermissions(rolePerms, permission, synonyms);
      }
    }
    // If customRoles is still loading or not in cache, fallback to snapshot in profile.permissions
    if (profile.permissions !== undefined && profile.permissions !== null) {
      return evaluateExplicitPermissions(profile.permissions, permission, synonyms);
    }
    return false;
  }

  // 2. Check explicit permissions on user document if configured (without custom role)
  // When an admin assigns explicit permissions (array or structured object), that explicit set is authoritative.
  if (profile.permissions !== undefined && profile.permissions !== null) {
    return evaluateExplicitPermissions(profile.permissions, permission, synonyms);
  }

  // 3. Fallback for unconfigured/legacy users ONLY:
  // If the user has neither profile.permissions nor customRoleId, evaluate the default role template
  if (profile.staffRole) {
    const staffPerms = BASE_ROLE_PERMISSIONS[profile.staffRole] || 
      SYSTEM_ROLE_TEMPLATES[profile.staffRole]?.permissions || [];
    if (evaluateExplicitPermissions(staffPerms, permission, synonyms)) {
      return true;
    }
  }

  // 4. Roles array fallback (multi-role support)
  if (Array.isArray(profile.roles) && profile.roles.length > 0) {
    for (const r of profile.roles) {
      const rPerms = BASE_ROLE_PERMISSIONS[r] || [];
      if (evaluateExplicitPermissions(rPerms, permission, synonyms)) {
        return true;
      }
    }
  }

  // 5. Base role fallback
  const basePerms = BASE_ROLE_PERMISSIONS[role] || [];
  if (evaluateExplicitPermissions(basePerms, permission, synonyms)) {
    return true;
  }

  return false;
};

/**
 * Granular mapping of PMS modules to their member action permissions
 * Used to determine Module Visibility:
 * If a user has ANY permission in a module, that module is visible to them.
 */
export const MODULE_ACTION_PERMISSIONS: Record<string, Permission[]> = {
  dashboard: ['view_dashboard', 'export_dashboard'],
  morning_five: ['view_morning_five', 'view_financial_kpis', 'manage_expense_data', 'manage_review_integrations'],
  operations: ['view_operations'],
  reservations: [
    'view_reservations', 
    'access_front_desk', 
    'create_reservations', 
    'edit_reservations', 
    'check_in_guests', 
    'check_out_guests', 
    'extend_stay', 
    'cancel_reservations', 
    'delete_reservations',
    'override_checkout',
    'block_restaurant_posting'
  ],
  frontDesk: [
    'view_reservations', 
    'access_front_desk', 
    'create_reservations', 
    'edit_reservations', 
    'check_in_guests', 
    'check_out_guests', 
    'extend_stay', 
    'cancel_reservations',
    'block_restaurant_posting'
  ],
  guests: [
    'view_guests', 
    'edit_guest_profiles', 
    'add_guests', 
    'edit_guests', 
    'delete_guests', 
    'export_guests',
    'deposit_guest_account'
  ],
  loyalty: [
    'view_loyalty',
    'manage_loyalty'
  ],
  rooms: [
    'view_rooms', 
    'manage_rooms', 
    'create_rooms', 
    'edit_rooms', 
    'block_rooms', 
    'unblock_rooms', 
    'delete_rooms',
    'change_room_status'
  ],
  room_status: [
    'view_room_status',
    'change_room_status',
    'manage_rooms'
  ],
  housekeeping: [
    'view_housekeeping', 
    'change_room_status',
    'assign_housekeeping_tasks', 
    'edit_housekeeping_tasks', 
    'close_housekeeping_tasks'
  ],
  kitchen: [
    'view_fb_orders', 
    'create_fb_orders', 
    'edit_fb_orders', 
    'cancel_fb_orders', 
    'delete_fb_orders', 
    'manage_kitchen'
  ],
  breakfast_list: [
    'view_breakfast_list',
    'serve_breakfast',
    'manage_breakfast_list',
    'export_breakfast_list'
  ],
  tasks: [
    'view_tasks',
    'create_tasks',
    'edit_tasks',
    'delete_tasks',
    'manage_tasks'
  ],
  inventory: [
    'view_inventory', 
    'manage_inventory', 
    'edit_inventory'
  ],
  rates: [
    'view_rates',
    'create_rates',
    'edit_rates',
    'delete_rates'
  ],
  maintenance: [
    'manage_maintenance',
    'block_rooms',
    'unblock_rooms'
  ],
  corporate: [
    'manage_corporate', 
    'view_city_ledger'
  ],
  finance: [
    'view_financial_records', 
    'view_ledger', 
    'create_ledger_entries',
    'approve_ledger_transactions',
    'reverse_ledger_transactions',
    'process_payments', 
    'receive_payments', 
    'receive_payment',
    'reverse_payment',
    'post_charges', 
    'process_refunds', 
    'approve_refund',
    'reverse_transactions',
    'void_transaction', 
    'export_financial_data',
    'view_total_revenue_collected',
    'view_city_ledger'
  ],
  debt_ledger: [
    'view_debt_ledger',
    'transfer_debt',
    'adjust_debt',
    'write_off_debt'
  ],
  house_accounts: [
    'view_house_accounts',
    'create_house_accounts',
    'edit_house_accounts',
    'close_house_accounts'
  ],
  audits: [
    'nightly_audit', 
    'run_night_audit', 
    'approve_night_audit', 
    'reopen_audit'
  ],
  reports: [
    'view_reports', 
    'export_reports', 
    'print_reports'
  ],
  dss_report: [
    'view_dss_report',
    'export_dss_report'
  ],
  promotions: [
    'view_promotions',
    'manage_promotions'
  ],
  staff: [
    'manage_staff', 
    'view_users', 
    'create_users', 
    'edit_users', 
    'delete_users', 
    'assign_roles', 
    'suspend_users', 
    'reactivate_users',
    'reset_passwords'
  ],
  activity_logs: [
    'view_activity_logs'
  ],
  settings: [
    'view_settings', 
    'edit_settings', 
    'edit_hotel_settings', 
    'manage_hotels',
    'manage_roles',
    'manage_roles_admin',
    'manage_permissions_admin'
  ],
  email_templates: [
    'view_email_templates',
    'manage_email_templates'
  ]
};

export const MODULE_PERMISSION_MAP: Record<string, Permission[]> = MODULE_ACTION_PERMISSIONS;

const DEPARTMENT_ALLOWED_MODULES: Record<string, string[]> = {
  'front office': ['dashboard', 'operations', 'reservations', 'frontDesk', 'rooms', 'room_status', 'guests', 'loyalty', 'breakfast_list', 'tasks', 'dss_report', 'corporate'],
  'front desk': ['dashboard', 'operations', 'reservations', 'frontDesk', 'rooms', 'room_status', 'guests', 'loyalty', 'breakfast_list', 'tasks', 'dss_report', 'corporate'],
  'reception': ['dashboard', 'operations', 'reservations', 'frontDesk', 'rooms', 'room_status', 'guests', 'loyalty', 'breakfast_list', 'tasks', 'dss_report', 'corporate'],
  'housekeeping': ['housekeeping', 'room_status', 'tasks'],
  'food & beverage': ['kitchen', 'breakfast_list', 'inventory', 'tasks'],
  'f&b': ['kitchen', 'breakfast_list', 'inventory', 'tasks'],
  'f & b': ['kitchen', 'breakfast_list', 'inventory', 'tasks'],
  'kitchen': ['kitchen', 'breakfast_list', 'inventory', 'tasks'],
  'restaurant': ['kitchen', 'breakfast_list', 'inventory', 'tasks'],
  'maintenance / engineering': ['maintenance', 'room_status', 'tasks'],
  'maintenance': ['maintenance', 'room_status', 'tasks'],
  'engineering': ['maintenance', 'room_status', 'tasks'],
  'finance & accounting': ['dashboard', 'morning_five', 'finance', 'debt_ledger', 'house_accounts', 'reports', 'dss_report', 'audits', 'corporate', 'rates', 'activity_logs'],
  'finance': ['dashboard', 'morning_five', 'finance', 'debt_ledger', 'house_accounts', 'reports', 'dss_report', 'audits', 'corporate', 'rates', 'activity_logs'],
  'accounting': ['dashboard', 'morning_five', 'finance', 'debt_ledger', 'house_accounts', 'reports', 'dss_report', 'audits', 'corporate', 'rates', 'activity_logs'],
  'sales & marketing': ['dashboard', 'reservations', 'guests', 'loyalty', 'promotions', 'rates', 'corporate', 'reports', 'dss_report'],
  'sales': ['dashboard', 'reservations', 'guests', 'loyalty', 'promotions', 'rates', 'corporate', 'reports', 'dss_report'],
  'human resources': ['dashboard', 'staff', 'activity_logs', 'tasks'],
  'hr': ['dashboard', 'staff', 'activity_logs', 'tasks'],
  'security': ['dashboard', 'operations', 'rooms', 'room_status', 'guests', 'reports', 'dss_report', 'activity_logs'],
};

/**
 * Enforces Admin Controls -> Staff & Permissions -> Department Silos (staff.restrictByDepartment).
 * When disabled or for unrestricted administrative/management roles, returns true.
 */
export const isDepartmentModuleAllowed = (
  profile: any,
  moduleId: string,
  hotelOrSettings?: any
): boolean => {
  if (!profile) return false;
  if (profile.status === 'suspended' || profile.status === 'inactive') return false;
  if (profile.role === 'guest' || profile.role === 'corporate') return false;

  const restrictByDepartment =
    hotelOrSettings?.settings?.security?.restrictByDepartment ??
    hotelOrSettings?.security?.restrictByDepartment ??
    hotelOrSettings?.settings?.staff?.restrictByDepartment ??
    hotelOrSettings?.staff?.restrictByDepartment ??
    hotelOrSettings?.restrictByDepartment ??
    false;

  if (!restrictByDepartment) {
    return true;
  }

  // Super Admins and Hotel Admins (plus unconfigured managers) retain cross-departmental oversight
  if (
    profile.role === 'superAdmin' ||
    profile.role === 'hotelAdmin' ||
    profile.role === 'hotel_admin' ||
    (profile.staffRole === 'manager' && !profile.customRoleId)
  ) {
    return true;
  }

  const normalizedDept = String(profile.department || '').trim().toLowerCase();
  if (normalizedDept === 'management' || normalizedDept === 'general' || normalizedDept === 'all') {
    return true;
  }

  // Personal account settings remain accessible if RBAC permits
  if (moduleId === 'settings') {
    return true;
  }

  // Fail closed when Department Silos are active and user's department is missing/unmapped
  const allowedModules = DEPARTMENT_ALLOWED_MODULES[normalizedDept];
  if (!allowedModules) {
    return false;
  }

  return allowedModules.includes(moduleId);
};

/**
 * Checks whether a given PMS module is visible to a user profile (Module Visibility).
 * Rule 1:
 * - If user has any permission within the module, the module is visible.
 * - When Department Silos (`staff.restrictByDepartment` / `security.restrictByDepartment`) is active, cross-department modules are hidden.
 * - However, individual actions inside the module must still pass their own action permission check.
 */
export const isPMSModuleAssigned = (
  profile: any,
  moduleId: string,
  customRoles: any[] = [],
  hotelOrSettings?: any
): boolean => {
  if (!profile) return false;
  if (profile.status === 'suspended' || profile.status === 'inactive') return false;
  if (profile.role === 'guest' || profile.role === 'corporate') return false;
  if (profile.role === 'superAdmin' || profile.role === 'hotelAdmin' || profile.role === 'hotel_admin') return true;

  if (!isDepartmentModuleAllowed(profile, moduleId, hotelOrSettings)) {
    return false;
  }

  // Granular check: User MUST have at least one valid action permission belonging to this module
  const perms = MODULE_ACTION_PERMISSIONS[moduleId];
  if (!perms || perms.length === 0) {
    return Array.isArray(profile.assignedModules) && profile.assignedModules.includes(moduleId);
  }

  // If the user has any granular action permission within this module, it is visible
  return perms.some(p => hasPermission(profile, p, customRoles));
};

/**
 * Utility to check multiple permissions
 */
export const hasAnyPermission = (
  profile: any, 
  permissions: Permission[],
  customRoles: any[] = []
): boolean => {
  return permissions.some(p => hasPermission(profile, p, customRoles));
};

export const hasAllPermissions = (
  profile: any, 
  permissions: Permission[],
  customRoles: any[] = []
): boolean => {
  return permissions.every(p => hasPermission(profile, p, customRoles));
};

/**
 * Determines whether a user profile has Financial Visibility (Finance staff or Hotel Admin).
 * - Only users with Finance or Hotel Admin permissions should see complete financial figures
 *   (total revenue, total collected, financial reports, revenue charts, detailed monetary movements).
 * - General staff without finance permissions are restricted from seeing total revenue or total amount collected.
 */
export const hasFinancialVisibility = (
  profile: any, 
  customRoles: any[] = []
): boolean => {
  if (!profile) return false;
  if (profile.status === 'suspended' || profile.status === 'inactive') return false;
  
  // Super Admin and Hotel Admin have full administrative financial visibility
  if (profile.role === 'superAdmin' || profile.role === 'hotelAdmin' || profile.role === 'hotel_admin') {
    return true;
  }
  
  // Specific financial permissions check (respects active customRoleId and explicit profile.permissions)
  const financePermissions: Permission[] = [
    'view_financial_records',
    'view_ledger',
    'export_financial_data',
    'view_debt_ledger',
    'view_city_ledger'
  ];
  
  if (hasAnyPermission(profile, financePermissions, customRoles)) {
    return true;
  }
  
  // Module-level assignment check for finance
  if (isPMSModuleAssigned(profile, 'finance', customRoles)) {
    return true;
  }

  // Legacy fallback ONLY when user has neither customRoleId nor explicit permissions
  const hasExplicitConfig =
    Boolean(profile.customRoleId) ||
    (profile.permissions !== undefined && profile.permissions !== null);
  if (!hasExplicitConfig && profile.staffRole === 'accountant') {
    return true;
  }
  
  return false;
};

/**
 * Returns true only for the primary Hotel Admin registered on SuperAdmin / hotel signup,
 * and false for any staff accounts created by Hotel Admin (including staff assigned an admin role).
 */
export const isPrimaryHotelAdminUser = (
  profile: any,
  hotel?: { adminUIDs?: string[] } | null
): boolean => {
  if (!profile || profile.role !== 'hotelAdmin') return false;
  if (Array.isArray(hotel?.adminUIDs) && hotel.adminUIDs.length > 0) {
    return hotel.adminUIDs[0] === profile.uid;
  }
  return !profile.activationEmailSentBy && !profile.activationToken && !profile.activationLink;
};

/**
 * Determines whether a user is allowed to view the hotel's Total Revenue Collected figure.
 * - Super Admin and the primary Hotel Admin always have access.
 * - Created users (including staff and secondary admins created by Hotel Admin) cannot see
 *   Total Collected unless explicitly granted the 'view_total_revenue_collected' RBAC permission
 *   (directly or via their assigned custom role).
 */
export const canViewTotalRevenueCollected = (
  profile: any,
  customRoles: any[] = [],
  hotel?: { adminUIDs?: string[] } | null
): boolean => {
  if (!profile) return false;
  if (profile.status === 'suspended' || profile.status === 'inactive') return false;
  if (profile.role === 'superAdmin') return true;
  if (isPrimaryHotelAdminUser(profile, hotel)) return true;

  if (profile.customRoleId) {
    if (customRoles.length > 0) {
      const customRole = customRoles.find(r => r.id === profile.customRoleId);
      if (customRole) {
        if (customRole.status === 'disabled' || customRole.status === 'archived') {
          return false;
        }
        return evaluateExplicitPermissions(
          customRole.permissions || [],
          'view_total_revenue_collected',
          ['view_total_revenue_collected']
        );
      }
    }
    if (profile.permissions !== undefined && profile.permissions !== null) {
      return evaluateExplicitPermissions(
        profile.permissions,
        'view_total_revenue_collected',
        ['view_total_revenue_collected']
      );
    }
    return false;
  }

  if (profile.permissions !== undefined && profile.permissions !== null) {
    return evaluateExplicitPermissions(
      profile.permissions,
      'view_total_revenue_collected',
      ['view_total_revenue_collected']
    );
  }

  return false;
};

/**
 * Fail-closed gate for The Morning Five executive KPI panel.
 * - Super Admins and the Primary Hotel Admin always have access.
 * - All other staff (including secondary created admins, managers, GMs, custom roles)
 *   must be allowed by Department Silos and explicitly hold `view_morning_five`.
 */
export const canAccessMorningFive = (
  profile: any,
  customRoles: any[] = [],
  hotel?: { adminUIDs?: string[]; settings?: any } | null
): boolean => {
  if (!profile) return false;
  if (profile.status === 'suspended' || profile.status === 'inactive') return false;
  if (profile.role === 'guest' || profile.role === 'corporate') return false;
  if (profile.role === 'superAdmin') return true;
  if (isPrimaryHotelAdminUser(profile, hotel)) return true;

  if (!isDepartmentModuleAllowed(profile, 'morning_five', hotel)) {
    return false;
  }

  return hasPermission(profile, 'view_morning_five', customRoles);
};



