import React, { useEffect, useState } from 'react';
import { collection, query, where, doc, onSnapshot, getDocs, getDoc, updateDoc } from 'firebase/firestore';
import { auth, db, handleFirestoreError } from '../firebase';
import { database } from '../utils/database';
import { ConfirmModal } from './ConfirmModal';
import { useAuth } from '../contexts/AuthContext';
import { UserProfile, StaffRole, OperationType, CustomRole, UserRole, Hotel } from '../types';
import { hasPermission, hasAnyPermission, isDepartmentModuleAllowed, BASE_ROLE_PERMISSIONS, PERMISSION_GROUPS } from '../utils/permissions';
import {
  normalizePermissionList,
  resolveMemberEffectivePermissions,
  resolveCustomRoleSelectionOnEdit
} from '../utils/rbacNavigation';
import { RoleBuilderModal } from './RoleBuilderModal';
import { ModuleAssignmentMatrix, PMS_MODULES, getAssignedModulesFromPermissions } from './ModuleAssignmentMatrix';
import { SessionControlCenter } from './SessionControlCenter';
import { AccountCreationSummaryModal, UserSummaryData } from './AccountCreationSummaryModal';
import { AdminResetPasswordModal } from './AdminResetPasswordModal';
import { generateAccountActivationToken, resendAccountActivationEmail } from '../utils/passwordResetService';
import { provisionStaffAccount, resendStaffActivation } from '../services/staffProvisionService';
import { notifyPlatformEvent } from '../services/transactionalEmailClient';
import { 
  UserPlus, 
  Search, 
  Shield, 
  Trash2, 
  Mail,
  User as UserIcon,
  CheckCircle2,
  XCircle,
  Lock,
  RefreshCw,
  Download,
  Users,
  KeyRound,
  ShieldAlert,
  ShieldCheck,
  Laptop,
  Plus,
  Edit2,
  ChevronLeft,
  ChevronRight,
  UserCheck,
  UserX,
  Phone,
  Building,
  Hash,
  Clock,
  MailCheck,
  Send,
  Loader2
} from 'lucide-react';
import { cn, exportToCSV, safeStringify } from '../utils';
import { toast } from 'sonner';
import { Pagination } from './Pagination';

const BASE_ROLES: { id: StaffRole; label: string }[] = [
  { id: 'frontDesk', label: 'Front Desk' },
  { id: 'housekeeper', label: 'Housekeeper' },
  { id: 'maintenance', label: 'Maintenance' },
  { id: 'accountant', label: 'Accountant' },
  { id: 'manager', label: 'Manager' },
  { id: 'admin', label: 'Hotel Administrator' },
];

const AVAILABLE_PERMISSIONS = PERMISSION_GROUPS.flatMap(g => g.permissions);

const DEPARTMENTS = [
  'Front Office',
  'Housekeeping',
  'Food & Beverage',
  'Maintenance / Engineering',
  'Finance & Accounting',
  'Sales & Marketing',
  'Human Resources',
  'Management',
  'Security'
];

export function isSuperAdminRegisteredHotelAdmin(
  member: Pick<UserProfile, 'uid' | 'role' | 'activationEmailSentBy' | 'activationToken' | 'activationLink'>,
  hotel?: Pick<Hotel, 'adminUIDs'> | null
): boolean {
  if (!member || member.role !== 'hotelAdmin') return false;
  if (Array.isArray(hotel?.adminUIDs) && hotel.adminUIDs.length > 0) {
    return hotel.adminUIDs[0] === member.uid;
  }
  return !member.activationEmailSentBy && !member.activationToken && !member.activationLink;
}

export function StaffManagement({ hotelId: propHotelId }: { hotelId?: string }) {
  const { hotel: authHotel, profile, customRoles } = useAuth();
  const hotelId = propHotelId || authHotel?.id;

  const [targetHotel, setTargetHotel] = useState<Hotel | null>(authHotel || null);
  const [activeTab, setActiveTab] = useState<'members' | 'roles' | 'sessions'>('members');
  const [staff, setStaff] = useState<UserProfile[]>([]);
  const [isAddingStaff, setIsAddingStaff] = useState(false);
  const [editingRole, setEditingRole] = useState<CustomRole | null>(null);
  const [isCreatingRole, setIsCreatingRole] = useState(false);
  const [editingPermissions, setEditingPermissions] = useState<UserProfile | null>(null);
  const [editingPermsList, setEditingPermsList] = useState<string[]>([]);
  const [editingSelectedRoleId, setEditingSelectedRoleId] = useState<string>('');
  const [editingStaffRole, setEditingStaffRole] = useState<StaffRole>('frontDesk');
  const [editingDepartment, setEditingDepartment] = useState<string>('Front Office');
  const [editingDetachedRoleName, setEditingDetachedRoleName] = useState<string | null>(null);
  const [addStaffDetachedRoleName, setAddStaffDetachedRoleName] = useState<string | null>(null);
  const [isSavingOverrides, setIsSavingOverrides] = useState(false);
  const [resettingUser, setResettingUser] = useState<UserProfile | null>(null);
  const [summaryData, setSummaryData] = useState<UserSummaryData | null>(null);

  // Pagination & Filtering state
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'pending_activation' | 'password_reset_pending' | 'suspended' | 'disabled'>('all');
  const [departmentFilter, setDepartmentFilter] = useState<string>('all');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 10;
  const [rolesPage, setRolesPage] = useState(1);
  const [rolesPageSize, setRolesPageSize] = useState(9);

  // New staff form state with preset modules enabled by default
  const [newStaff, setNewStaff] = useState({
    fullName: '',
    email: '',
    phone: '',
    department: 'Front Office',
    employeeId: '',
    roleType: 'base' as 'base' | 'custom',
    baseRole: 'frontDesk' as StaffRole,
    customRoleId: '',
    overrides: (BASE_ROLE_PERMISSIONS['frontDesk'] || []) as string[],
    saveAsRole: false,
    customRoleName: '',
    customRoleDescription: '',
  });

  const [isCreatingStaff, setIsCreatingStaff] = useState(false);
  const [actionLoadingMemberId, setActionLoadingMemberId] = useState<string | null>(null);
  const [hasPermissionError, setHasPermissionError] = useState(false);
  const [showConfirmRemove, setShowConfirmRemove] = useState<{ uid: string; email: string } | null>(null);
  const [showConfirmSuspend, setShowConfirmSuspend] = useState<{ member: UserProfile; willSuspend: boolean } | null>(null);

  // Reset permission error if hotel or user profile switches
  useEffect(() => {
    setHasPermissionError(false);
  }, [hotelId, profile?.uid]);

  // Keep targetHotel synced whether accessed directly or from SuperAdmin modal
  useEffect(() => {
    if (!hotelId) {
      setTargetHotel(null);
      return;
    }
    if (authHotel && authHotel.id === hotelId) {
      setTargetHotel(authHotel);
      return;
    }
    let isMounted = true;
    getDoc(doc(db, 'hotels', hotelId))
      .then((snap) => {
        if (isMounted && snap.exists()) {
          setTargetHotel({ id: snap.id, ...snap.data() } as Hotel);
        }
      })
      .catch(() => {});
    return () => {
      isMounted = false;
    };
  }, [hotelId, authHotel]);

  // Role & granular permission checks for staff security controls
  const canResetPasswords = profile && (
    profile.role === 'hotelAdmin' || 
    profile.role === 'superAdmin' || 
    hasPermission(profile, 'reset_passwords', customRoles) || 
    hasPermission(profile, 'manage_staff', customRoles)
  );
  const canAccessStaffScreen = profile && (
    profile.role === 'hotelAdmin' ||
    profile.role === 'superAdmin' ||
    hasAnyPermission(
      profile,
      [
        'manage_staff',
        'view_users',
        'create_users',
        'edit_users',
        'delete_users',
        'suspend_users',
        'reactivate_users',
        'reset_passwords',
        'assign_roles',
        'manage_roles',
        'manage_roles_admin',
        'manage_users_admin',
      ],
      customRoles
    )
  );
  const canCreateUsers = profile && (
    profile.role === 'hotelAdmin' ||
    profile.role === 'superAdmin' ||
    hasAnyPermission(profile, ['create_users', 'manage_staff', 'manage_users_admin'], customRoles)
  );
  const canAssignOrEditUsers = profile && (
    profile.role === 'hotelAdmin' ||
    profile.role === 'superAdmin' ||
    hasAnyPermission(profile, ['assign_roles', 'edit_users', 'manage_staff', 'manage_roles', 'manage_users_admin'], customRoles)
  );
  const canSuspendUsers = profile && (
    profile.role === 'hotelAdmin' ||
    profile.role === 'superAdmin' ||
    hasAnyPermission(profile, ['suspend_users', 'reactivate_users', 'manage_staff', 'manage_users_admin'], customRoles)
  );
  const canDeleteUsers = profile && (
    profile.role === 'hotelAdmin' ||
    profile.role === 'superAdmin' ||
    hasAnyPermission(profile, ['delete_users', 'manage_staff', 'manage_users_admin'], customRoles)
  );
  const canManageRoles = profile && (
    profile.role === 'hotelAdmin' ||
    profile.role === 'superAdmin' ||
    hasAnyPermission(profile, ['manage_roles', 'manage_roles_admin'], customRoles)
  );

  // Real-time Staff Listener
  useEffect(() => {
    if (!hotelId || !profile || hasPermissionError) return;

    const q = query(collection(db, 'users'), where('hotelId', '==', hotelId));
    const unsub = onSnapshot(q, (snap) => {
      setStaff(snap.docs.map(doc => ({ uid: doc.id, ...doc.data() } as UserProfile)));
    }, (err: any) => {
      handleFirestoreError(err, OperationType.LIST, 'users');
      if (err.code === 'permission-denied') {
        setHasPermissionError(true);
      }
    });

    return () => unsub();
  }, [hotelId, profile?.uid, hasPermissionError]);

  // Auto-sync pending staff members if their activation token has already been used or completed
  useEffect(() => {
    if (!hotelId || !profile || staff.length === 0) return;
    const pendingMembers = staff.filter(s => s.status === 'pending_activation' && s.email);
    if (pendingMembers.length === 0) return;

    let isMounted = true;
    const syncPendingStaff = async () => {
      for (const member of pendingMembers) {
        if (!member.email) continue;
        try {
          const qTok = query(collection(db, 'activationTokens'), where('targetEmail', '==', member.email.trim().toLowerCase()));
          const snapTok = await getDocs(qTok);
          const hasUsed = snapTok.docs.some(d => d.data().isUsed === true || d.data().status === 'used');
          if (hasUsed && isMounted) {
            console.log(`[STAFF SYNC] Auto-activating verified member: ${member.email}`);
            await database.safeUpdate(doc(db, 'users', member.uid), {
              status: 'active',
              isVerified: true,
              emailVerified: true,
              temporaryPassword: null,
              initialPassword: null,
              initialTempPass: null,
              forcePasswordChange: false,
              passwordChangedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }, {
              hotelId: member.hotelId || hotelId || 'system',
              module: 'Staff Security',
              action: 'AUTO_ACTIVATE_VERIFIED_STAFF',
              details: `Auto-activated verified staff member ${member.email}`
            });
          }
        } catch (err) {
          console.warn("[STAFF SYNC] Token check notice:", err);
        }
      }
    };

    syncPendingStaff();
    return () => { isMounted = false; };
  }, [staff, hotelId, profile]);

  // Auto-revert 'password_reset_pending' staff back to 'active' once their password reset link expires
  useEffect(() => {
    if (!hotelId || !profile || staff.length === 0) return;
    const resetPendingMembers = staff.filter(s => s.status === 'password_reset_pending' && s.email);
    if (resetPendingMembers.length === 0) return;

    let isMounted = true;
    let nextExpiryTimer: ReturnType<typeof setTimeout> | null = null;

    const reconcileExpiredPasswordResets = async () => {
      let nearestFutureExpiryMs: number | null = null;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      for (const member of resetPendingMembers) {
        if (!isMounted || !member.email) break;
        const normalizedEmail = member.email.trim().toLowerCase();
        try {
          const qTok = query(
            collection(db, 'hotels', hotelId, 'passwordResetTokens'),
            where('targetEmail', '==', normalizedEmail)
          );
          const snapTok = await getDocs(qTok);
          const resetTokens = snapTok.docs
            .map(d => ({ id: d.id, ...(d.data() as any) }))
            .filter(t => t.type !== 'activation');

          let hasActiveUnexpired = false;
          const expiredActiveIds: string[] = [];

          for (const tok of resetTokens) {
            if (tok.isUsed || tok.status === 'used' || tok.status === 'revoked' || tok.status === 'expired') {
              continue;
            }
            const expMs = tok.expiresAt ? new Date(tok.expiresAt).getTime() : NaN;
            if (!isNaN(expMs) && expMs > nowMs) {
              hasActiveUnexpired = true;
              if (nearestFutureExpiryMs === null || expMs < nearestFutureExpiryMs) {
                nearestFutureExpiryMs = expMs;
              }
            } else {
              expiredActiveIds.push(tok.id);
            }
          }

          // Mark expired active tokens cleanly
          for (const expId of expiredActiveIds) {
            updateDoc(doc(db, 'hotels', hotelId, 'passwordResetTokens', expId), {
              status: 'expired',
              updatedAt: nowIso
            }).catch(() => {});
            updateDoc(doc(db, 'passwordResetTokens', expId), {
              status: 'expired',
              updatedAt: nowIso
            }).catch(() => {});
          }

          // Also check user doc's own passwordResetExpiresAt when no active token was found
          if (!hasActiveUnexpired && member.passwordResetExpiresAt) {
            const docExpMs = new Date(member.passwordResetExpiresAt).getTime();
            if (!isNaN(docExpMs) && docExpMs > nowMs && resetTokens.length === 0) {
              hasActiveUnexpired = true;
              if (nearestFutureExpiryMs === null || docExpMs < nearestFutureExpiryMs) {
                nearestFutureExpiryMs = docExpMs;
              }
            }
          }

          if (!hasActiveUnexpired && isMounted) {
            console.log(`[STAFF SYNC] Password reset link expired for ${member.email}; reverting status to active.`);
            await database.safeUpdate(doc(db, 'users', member.uid), {
              status: 'active',
              passwordResetTokenId: null,
              passwordResetExpiresAt: null,
              updatedAt: nowIso
            }, {
              hotelId: member.hotelId || hotelId || 'system',
              module: 'Staff Security',
              action: 'PASSWORD_RESET_EXPIRED_RESTORED_ACTIVE',
              details: `Password reset link expired for ${member.email}; account status automatically restored to active.`
            });
          }
        } catch (err) {
          console.warn("[STAFF SYNC] Password reset expiry check notice:", err);
        }
      }

      // Schedule automatic re-check right when the next active reset link expires
      if (isMounted && nearestFutureExpiryMs !== null) {
        const delayMs = Math.max(1000, Math.min(nearestFutureExpiryMs - Date.now() + 1000, 2147483000));
        nextExpiryTimer = setTimeout(() => {
          if (isMounted) reconcileExpiredPasswordResets();
        }, delayMs);
      }
    };

    reconcileExpiredPasswordResets();
    return () => {
      isMounted = false;
      if (nextExpiryTimer) clearTimeout(nextExpiryTimer);
    };
  }, [staff, hotelId, profile]);

  // Add staff submission
  const handleAddStaff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotelId) return;

    if (!canCreateUsers) {
      toast.error("You do not have permission to add staff members.");
      return;
    }

    if (!newStaff.email || !newStaff.email.includes('@')) {
      toast.error('Please enter a valid email address.');
      return;
    }

    const existing = staff.some(s => s.email?.toLowerCase() === newStaff.email.trim().toLowerCase());
    if (existing) {
      toast.error(`A staff member with email ${newStaff.email} already exists.`);
      return;
    }

    const permissionsToAssign = normalizePermissionList(
      newStaff.overrides.length > 0
        ? newStaff.overrides
        : (BASE_ROLE_PERMISSIONS[newStaff.baseRole] || [])
    );

    if (permissionsToAssign.length === 0) {
      toast.error('Please assign at least one module or capability to this staff member.');
      return;
    }

    const wantsInlineCustomRole = Boolean(newStaff.saveAsRole);
    if (wantsInlineCustomRole && !newStaff.customRoleName.trim()) {
      toast.error('Please enter a Custom Role Name before saving this template.');
      return;
    }

    let effectiveRoleType: 'base' | 'custom' = newStaff.roleType;
    let assignedRoleId = newStaff.customRoleId || undefined;
    let roleLabel = 'Custom Role';

    // If manager chose to save this module configuration as a reusable Custom Role template,
    // create it regardless of whether they started from a Base or Custom preset.
    if (wantsInlineCustomRole && newStaff.customRoleName.trim()) {
      try {
        const newRoleId = `role_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const trimmedRoleName = newStaff.customRoleName.trim();
        await database.safeSet(doc(db, 'hotels', hotelId, 'customRoles', newRoleId), {
          id: newRoleId,
          hotelId,
          name: trimmedRoleName,
          description: newStaff.customRoleDescription.trim() || '',
          permissions: permissionsToAssign,
          isSystem: false,
          status: 'active',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          createdBy: profile?.email || 'admin'
        }, {
          hotelId,
          module: 'RBAC',
          action: 'CREATE_CUSTOM_ROLE',
          details: `Created reusable custom role '${trimmedRoleName}' with ${permissionsToAssign.length} permissions`
        });
        assignedRoleId = newRoleId;
        effectiveRoleType = 'custom';
        roleLabel = trimmedRoleName;
        toast.success(`Saved new custom role template '${trimmedRoleName}'`);
      } catch (err: any) {
        console.error('Failed to create custom role template:', err);
        toast.error('Failed to save custom role template: ' + (err?.message || 'Unknown error'));
        return;
      }
    } else if (effectiveRoleType === 'custom' && assignedRoleId) {
      const matched = customRoles.find(r => r.id === assignedRoleId);
      if (matched) roleLabel = matched.name;
    } else if (effectiveRoleType === 'base') {
      roleLabel = BASE_ROLES.find(r => r.id === newStaff.baseRole)?.label || newStaff.baseRole;
    }

    const assignedUserRole: UserRole = effectiveRoleType === 'base' && newStaff.baseRole === 'admin' ? 'hotelAdmin' : 'staff';
    const assignedModules = getAssignedModulesFromPermissions(permissionsToAssign);

    try {
      setIsCreatingStaff(true);
      toast.loading('Provisioning user in Firebase Authentication & database...');

      const result = await provisionStaffAccount({
        hotelId,
        hotelName: authHotel?.name || 'Hotel Property',
        newStaff: {
          ...newStaff,
          roleType: effectiveRoleType,
          customRoleId: effectiveRoleType === 'custom' ? (assignedRoleId || '') : ''
        },
        permissionsToAssign,
        assignedModules,
        assignedRoleId: effectiveRoleType === 'custom' ? assignedRoleId : undefined,
        roleLabel,
        assignedUserRole,
        profile,
        baseUrl: window.location.origin
      });

      toast.dismiss();

      const firebaseUid = result.firebaseUid;
      const staffProfile = result.staffProfile;

      // Close create form and show the activation summary modal
      setIsAddingStaff(false);
      setAddStaffDetachedRoleName(null);
      setSummaryData({
        uid: firebaseUid,
        firebase_uid: firebaseUid,
        fullName: staffProfile.displayName || newStaff.fullName.trim(),
        username: staffProfile.email,
        email: staffProfile.email,
        phoneNumber: staffProfile.phoneNumber,
        department: staffProfile.department,
        hotelName: authHotel?.name || 'Hotel Property',
        hotelId,
        roleName: roleLabel,
        roleId: staffProfile.customRoleId || staffProfile.staffRole || staffProfile.role,
        employeeId: staffProfile.employeeId,
        activationLink: result.activationLink,
        activationExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        emailDispatched: result.emailSent,
        status: 'pending_activation',
        createdAt: staffProfile.createdAt || new Date().toISOString(),
        createdBy: profile?.email || 'Administrator'
      });

      // Reset form
      setNewStaff({
        fullName: '',
        email: '',
        phone: '',
        department: 'Front Office',
        employeeId: '',
        roleType: 'base',
        baseRole: 'frontDesk',
        customRoleId: '',
        overrides: (BASE_ROLE_PERMISSIONS['frontDesk'] || []) as string[],
        saveAsRole: false,
        customRoleName: '',
        customRoleDescription: '',
      });

      if (result.emailSent) {
        toast.success(`Staff user created in Firebase Auth! Activation email sent to ${staffProfile.email}`);
      } else {
        toast.info(`Staff user created in Firebase Auth. One-time activation link generated.`);
      }
    } catch (err: any) {
      toast.dismiss();
      toast.error('Failed to create staff member: ' + (err.message || 'Unknown error'));
    } finally {
      setIsCreatingStaff(false);
    }
  };

  // Resend activation email helper
  const handleResendActivation = async (member: UserProfile) => {
    if (!hotelId || !member.email || !profile) return;
    try {
      setActionLoadingMemberId(member.uid);
      toast.loading(`Regenerating Firebase activation link for ${member.email}...`);

      const result = await resendStaffActivation({
        hotelId,
        hotelName: authHotel?.name || 'Hotel Property',
        member,
        profile,
        baseUrl: window.location.origin
      });

      toast.dismiss();

      if (result.emailSent) {
        toast.success(`Activation email sent successfully to ${member.email}`);
      } else {
        toast.info(`New activation link generated for ${member.email}`);
      }

      // Display updated summary modal with fresh activation link
      setSummaryData({
        uid: member.uid,
        firebase_uid: member.firebase_uid || member.uid,
        fullName: member.displayName || member.email,
        username: member.email,
        email: member.email,
        phoneNumber: member.phoneNumber,
        department: member.department,
        hotelName: authHotel?.name || 'Hotel Property',
        hotelId,
        roleName: member.roles?.[0] || member.role,
        roleId: member.customRoleId || member.staffRole || member.role,
        employeeId: member.employeeId,
        activationLink: result.activationLink,
        activationExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        emailDispatched: result.emailSent,
        status: 'pending_activation',
        createdAt: member.createdAt || new Date().toISOString(),
        createdBy: profile?.email || 'Administrator'
      });
    } catch (err: any) {
      toast.dismiss();
      toast.error(err.message || 'Failed to resend activation email');
    } finally {
      setActionLoadingMemberId(null);
    }
  };

  // Instantly mark a staff member as Active & Verified
  const handleDirectActivate = async (member: UserProfile) => {
    if (!hotelId || !profile) return;
    try {
      setActionLoadingMemberId(member.uid);
      toast.loading(`Activating account for ${member.displayName || member.email}...`);
      await database.safeUpdate(doc(db, 'users', member.uid), {
        status: 'active',
        isVerified: true,
        emailVerified: true,
        temporaryPassword: null,
        initialPassword: null,
        initialTempPass: null,
        forcePasswordChange: false,
        passwordChangedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }, {
        hotelId: member.hotelId || hotelId || 'system',
        module: 'Staff Security',
        action: 'DIRECT_ACTIVATE_STAFF',
        details: `Administrator manually activated staff account ${member.email}`
      });
      toast.dismiss();
      toast.success(`${member.displayName || member.email} is now Active & Verified!`);
      try {
        void notifyPlatformEvent({
          hotelId: member.hotelId || hotelId,
          eventType: 'staff.account_status_changed',
          staffUid: member.uid,
          entityId: member.uid,
          idempotencyKey: `staff-status:${member.uid}:active:${Date.now()}`,
          metadata: {
            status: 'active',
          },
        });
      } catch {
        // Non-blocking email dispatch
      }
    } catch (err: any) {
      toast.dismiss();
      toast.error(`Could not activate staff account: ${err.message}`);
    } finally {
      setActionLoadingMemberId(null);
    }
  };

  // Suspend / Reactivate staff member with instant real-time sync and session termination
  const handleToggleSuspend = async (member: UserProfile, willSuspend: boolean) => {
    if (!hotelId) return;
    if (!canSuspendUsers) {
      toast.error("You do not have permission to suspend or reactivate staff accounts.");
      return;
    }

    try {
      setActionLoadingMemberId(member.uid);
      toast.loading(willSuspend ? `Suspending ${member.email} and terminating sessions...` : `Reactivating ${member.email}...`);
      const userRef = doc(db, 'users', member.uid);

      // If reactivating: restore 'active' if they had previously set a password, else keep 'pending_activation'
      const targetStatus = willSuspend 
        ? 'suspended' 
        : (member.status === 'pending_activation' || (!member.passwordChangedAt && member.temporaryPassword)
            ? 'pending_activation' 
            : 'active');

      await database.safeUpdate(userRef, {
        status: targetStatus,
        isLocked: willSuspend,
        forceLogout: willSuspend, // Triggers instant logout across all devices!
        lockedReason: willSuspend ? `Suspended by ${profile?.email || 'Administrator'}` : null,
        updatedAt: new Date().toISOString()
      }, {
        hotelId,
        module: 'Account Status',
        action: willSuspend ? 'USER_ACCOUNT_SUSPENDED' : 'USER_ACCOUNT_REACTIVATED',
        details: `${willSuspend ? 'Suspended' : 'Reactivated'} account for ${member.email}`
      });

      // Revoke all active sessions immediately when suspending
      if (willSuspend && member.email) {
        try {
          const sessionsQuery = query(
            collection(db, 'hotels', hotelId, 'sessions'),
            where('userEmail', '==', member.email.toLowerCase())
          );
          const sessionsSnap = await getDocs(sessionsQuery);
          for (const sDoc of sessionsSnap.docs) {
            await database.safeDelete(doc(db, 'hotels', hotelId, 'sessions', sDoc.id), {
              hotelId,
              module: 'Session Control',
              action: 'SESSION_TERMINATED_ON_SUSPENSION',
              details: `Terminated session ${sDoc.id} due to staff suspension`
            }).catch(() => {});
          }
        } catch (sErr) {
          console.warn("Session cleanup warning on suspension:", sErr);
        }
      }

      toast.dismiss();
      toast.success(`Account for ${member.email} ${willSuspend ? 'suspended & all active sessions terminated' : 'successfully reactivated'}`);
      try {
        void notifyPlatformEvent({
          hotelId: member.hotelId || hotelId,
          eventType: 'staff.account_status_changed',
          staffUid: member.uid,
          entityId: member.uid,
          idempotencyKey: `staff-status:${member.uid}:${targetStatus}:${Date.now()}`,
          metadata: {
            status: targetStatus,
          },
        });
      } catch {
        // Non-blocking email dispatch
      }
      setShowConfirmSuspend(null);
    } catch (err: any) {
      toast.dismiss();
      toast.error('Failed to update account status: ' + err.message);
    } finally {
      setActionLoadingMemberId(null);
    }
  };

  // Permanently remove staff user and purge all associated records (no orphaned data)
  const removeStaff = async (staffUid: string, staffEmail: string) => {
    if (!hotelId) return;
    if (!canDeleteUsers) {
      toast.error("You do not have permission to remove staff members.");
      return;
    }
    try {
      setActionLoadingMemberId(staffUid);
      toast.loading(`Permanently removing ${staffEmail} and deleting from Firebase Auth...`);

      // If user is deleting their own account on this device, delete from client auth
      if (auth.currentUser && auth.currentUser.uid === staffUid) {
        try {
          await auth.currentUser.delete();
          console.log("[AUTH CLIENT] Deleted current user from Firebase Auth directly.");
        } catch (selfDelErr) {
          console.warn("[AUTH CLIENT] Direct self-deletion notice:", selfDelErr);
        }
      }

      // 1. Call server API to delete Auth user and purge records
      let apiSuccess = false;
      let authUserDeleted = false;
      try {
        const callerToken = await auth.currentUser?.getIdToken().catch(() => null);
        const resp = await fetch('/api/auth/delete-staff-user', {
          method: 'POST',
          headers: { 
            'Content-Type': 'application/json',
            ...(callerToken ? { 'Authorization': `Bearer ${callerToken}` } : {})
          },
          body: JSON.stringify({
            hotelId,
            staffUid,
            staffEmail,
            adminUid: profile?.uid,
            adminEmail: profile?.email,
            userToken: auth.currentUser?.uid === staffUid ? callerToken : undefined
          })
        });
        if (resp.ok) {
          apiSuccess = true;
          const resData = await resp.json().catch(() => ({}));
          authUserDeleted = !!resData.authUserDeleted;
        }
      } catch (apiErr) {
        console.warn("Server delete API notice:", apiErr);
      }

      // 2. Client-side database safeDelete cleanup as verification
      try {
        await database.safeDelete(doc(db, 'users', staffUid), {
          hotelId,
          module: 'Staff Security',
          action: 'STAFF_DELETED',
          details: `Permanently removed staff member ${staffEmail}`
        });
      } catch (delErr) {
        if (!apiSuccess) throw delErr;
      }

      toast.dismiss();
      if (authUserDeleted) {
        toast.success(`User ${staffEmail} successfully deleted from the app and Firebase Authentication.`);
      } else {
        toast.success(`Staff member ${staffEmail} and all associated records permanently purged.`);
      }
      setShowConfirmRemove(null);
    } catch (err: any) {
      toast.dismiss();
      toast.error('Failed to remove staff member: ' + err.message);
    } finally {
      setActionLoadingMemberId(null);
    }
  };

  // Delete custom role
  const deleteCustomRole = async (roleId: string, roleName: string) => {
    if (!hotelId) return;
    if (!canManageRoles) {
      toast.error("You do not have permission to delete custom roles.");
      return;
    }
    try {
      await database.safeDelete(doc(db, 'hotels', hotelId, 'customRoles', roleId), {
        hotelId,
        module: 'RBAC',
        action: 'DELETE_CUSTOM_ROLE',
        details: `Deleted custom role '${roleName}'`
      });
      toast.success(`Role '${roleName}' deleted`);
    } catch (err: any) {
      toast.error('Failed to delete role: ' + err.message);
    }
  };

  // Filtered and paginated staff
  const filteredStaff = staff.filter(member => {
    const search = searchTerm.toLowerCase();
    const matchesSearch = 
      (member.displayName?.toLowerCase() || '').includes(search) || 
      (member.email?.toLowerCase() || '').includes(search) ||
      (member.employeeId?.toLowerCase() || '').includes(search);
    
    const matchesStatus = statusFilter === 'all' || member.status === statusFilter;
    const matchesDept = departmentFilter === 'all' || member.department === departmentFilter;
    const matchesRole = roleFilter === 'all' || 
      member.role === roleFilter || 
      member.staffRole === roleFilter || 
      member.customRoleId === roleFilter;

    return matchesSearch && matchesStatus && matchesDept && matchesRole;
  });

  const totalPages = Math.max(1, Math.ceil(filteredStaff.length / pageSize));
  const paginatedStaff = filteredStaff.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  const handleExport = () => {
    const dataToExport = filteredStaff.map(s => ({
      Name: s.displayName || 'N/A',
      Email: s.email,
      Department: s.department || 'N/A',
      Role: s.staffRole || s.role,
      Status: s.status || 'active',
      ForcePasswordChange: s.forcePasswordChange ? 'Yes' : 'No',
      CreatedAt: s.createdAt ? new Date(s.createdAt).toLocaleDateString() : 'N/A'
    }));
    exportToCSV(dataToExport, `staff_roster_${new Date().toISOString().split('T')[0]}.csv`);
    toast.success('Staff list exported successfully');
  };

  if (!canAccessStaffScreen) {
    return (
      <div className="p-8 flex flex-col items-center justify-center h-[60vh] text-center">
        <Lock size={48} className="text-zinc-700 mb-4" />
        <h2 className="text-xl font-bold text-zinc-50 mb-2">Access Restricted</h2>
        <p className="text-zinc-400">You do not have permission to manage staff and security settings.</p>
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-8 space-y-6 max-w-7xl mx-auto">
      
      {/* Confirmation Modals */}
      <ConfirmModal
        isOpen={!!showConfirmRemove}
        title="Remove Staff Member"
        message={`Are you sure you want to permanently remove ${showConfirmRemove?.email}? This action cannot be undone.`}
        onConfirm={() => showConfirmRemove && removeStaff(showConfirmRemove.uid, showConfirmRemove.email)}
        onCancel={() => setShowConfirmRemove(null)}
        type="danger"
        confirmText="Remove Staff"
      />

      <ConfirmModal
        isOpen={!!showConfirmSuspend}
        title={showConfirmSuspend?.willSuspend ? "Suspend Staff Account" : "Reactivate Staff Account"}
        message={showConfirmSuspend?.willSuspend 
          ? `Are you sure you want to suspend ${showConfirmSuspend.member.email}? Their active sessions will be terminated immediately and they will be locked out of the PMS.`
          : `Reactivate access for ${showConfirmSuspend?.member.email}?`}
        onConfirm={() => showConfirmSuspend && handleToggleSuspend(showConfirmSuspend.member, showConfirmSuspend.willSuspend)}
        onCancel={() => setShowConfirmSuspend(null)}
        type={showConfirmSuspend?.willSuspend ? "danger" : "warning"}
        confirmText={showConfirmSuspend?.willSuspend ? "Suspend & Terminate Sessions" : "Reactivate Account"}
      />

      {/* One-Time Account Creation Summary Modal */}
      {summaryData && (
        <AccountCreationSummaryModal
          data={summaryData}
          onClose={() => setSummaryData(null)}
        />
      )}

      {/* Admin Password Reset Modal */}
      {resettingUser && (
        <AdminResetPasswordModal
          user={resettingUser}
          onClose={() => setResettingUser(null)}
        />
      )}

      {/* Role Builder Modal */}
      {(isCreatingRole || editingRole) && (
        <RoleBuilderModal
          role={editingRole}
          onClose={() => {
            setIsCreatingRole(false);
            setEditingRole(null);
          }}
        />
      )}

      {/* Header */}
      <header className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-zinc-50 tracking-tight flex items-center gap-3">
            <Users className="text-emerald-400" />
            Staff & Security Control
          </h1>
          <p className="text-xs sm:text-sm text-zinc-400 mt-1">
            Enterprise user management, granular RBAC permissions, password policies, and live session control.
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          <button 
            onClick={handleExport}
            className="flex items-center gap-2 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 px-3.5 py-2 rounded-xl text-xs font-semibold border border-zinc-800 transition-colors"
          >
            <Download size={15} />
            Export CSV
          </button>
          {canCreateUsers && (
            <button 
              onClick={() => setIsAddingStaff(true)}
              className="bg-emerald-500 hover:bg-emerald-400 text-zinc-950 px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 transition-all shadow-lg shadow-emerald-500/20 active:scale-95"
            >
              <UserPlus size={16} />
              Add Staff Member
            </button>
          )}
        </div>
      </header>

      {/* Navigation Tabs */}
      <div className="flex border-b border-zinc-800 gap-2">
        <button
          onClick={() => setActiveTab('members')}
          className={cn(
            "flex items-center gap-2 px-4 py-2.5 text-xs font-bold border-b-2 transition-colors",
            activeTab === 'members'
              ? "border-emerald-500 text-emerald-400"
              : "border-transparent text-zinc-400 hover:text-zinc-200"
          )}
        >
          <Users size={16} />
          Staff Directory ({staff.length})
        </button>

        <button
          onClick={() => setActiveTab('roles')}
          className={cn(
            "flex items-center gap-2 px-4 py-2.5 text-xs font-bold border-b-2 transition-colors",
            activeTab === 'roles'
              ? "border-emerald-500 text-emerald-400"
              : "border-transparent text-zinc-400 hover:text-zinc-200"
          )}
        >
          <Shield size={16} />
          Custom Roles & Permissions ({customRoles.length})
        </button>

        {(authHotel?.settings?.staff?.allowSessionMonitoring ?? false) && (
          <button
            onClick={() => setActiveTab('sessions')}
            className={cn(
              "flex items-center gap-2 px-4 py-2.5 text-xs font-bold border-b-2 transition-colors",
              activeTab === 'sessions'
                ? "border-emerald-500 text-emerald-400"
                : "border-transparent text-zinc-400 hover:text-zinc-200"
            )}
          >
            <Laptop size={16} />
            Session Control Center
          </button>
        )}
      </div>

      {/* Tab 1: Staff Directory */}
      {activeTab === 'members' && (
        <div className="space-y-4">
          {/* Filters Bar */}
          <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[200px] max-w-sm">
              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                placeholder="Search staff by name, email, or ID..."
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  setCurrentPage(1);
                }}
                className="w-full pl-9 pr-4 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-xs text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              {/* Status Filter */}
              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value as any);
                  setCurrentPage(1);
                }}
                className="bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-2 text-zinc-300 focus:outline-none focus:border-emerald-500"
              >
                <option value="all">All Statuses</option>
                <option value="active">Active Only</option>
                <option value="pending_activation">Pending Activation Only</option>
                <option value="password_reset_pending">Password Reset Pending Only</option>
                <option value="suspended">Suspended Only</option>
                <option value="disabled">Disabled Only</option>
              </select>

              {/* Department Filter */}
              <select
                value={departmentFilter}
                onChange={(e) => {
                  setDepartmentFilter(e.target.value);
                  setCurrentPage(1);
                }}
                className="bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-2 text-zinc-300 focus:outline-none focus:border-emerald-500"
              >
                <option value="all">All Departments</option>
                {DEPARTMENTS.map(d => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>

              {/* Role / Custom Role Filter */}
              <select
                value={roleFilter}
                onChange={(e) => {
                  setRoleFilter(e.target.value);
                  setCurrentPage(1);
                }}
                className="bg-zinc-950 border border-zinc-800 rounded-xl px-3 py-2 text-zinc-300 focus:outline-none focus:border-emerald-500"
              >
                <option value="all">All Roles</option>
                <optgroup label="Standard Roles">
                  {BASE_ROLES.map(r => (
                    <option key={r.id} value={r.id}>{r.label}</option>
                  ))}
                </optgroup>
                {customRoles.length > 0 && (
                  <optgroup label="Custom Roles">
                    {customRoles.map(cr => (
                      <option key={cr.id} value={cr.id}>{cr.name}</option>
                    ))}
                  </optgroup>
                )}
              </select>
            </div>
          </div>

          {/* Staff Table */}
          <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden shadow-xl">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-zinc-950/70 border-b border-zinc-800 text-zinc-400 uppercase tracking-wider text-[10px]">
                  <tr>
                    <th className="py-3.5 px-4">Staff Member</th>
                    <th className="py-3.5 px-4">Department</th>
                    <th className="py-3.5 px-4">Role</th>
                    <th className="py-3.5 px-4">Account Security</th>
                    <th className="py-3.5 px-4">Status</th>
                    <th className="py-3.5 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60">
                  {paginatedStaff.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-zinc-500">
                        No staff members found matching the filters.
                      </td>
                    </tr>
                  ) : (
                    paginatedStaff.map((member) => {
                      const isSuspended = member.status === 'suspended';
                      const isPrimaryHotelAdmin = isSuperAdminRegisteredHotelAdmin(member, targetHotel);
                      const matchedCustomRole = member.customRoleId
                        ? customRoles.find(r => r.id === member.customRoleId)
                        : undefined;
                      const isMissingCustomRole = Boolean(member.customRoleId && !matchedCustomRole && customRoles.length > 0);
                      const roleName = member.customRoleId 
                        ? (matchedCustomRole?.name || (isMissingCustomRole ? 'Custom Role (Deleted)' : 'Custom Role'))
                        : (BASE_ROLES.find(r => r.id === (member.staffRole || member.role))?.label || member.role);
                      const memberEffectivePerms = resolveMemberEffectivePermissions(
                        member,
                        customRoles,
                        BASE_ROLE_PERMISSIONS as Record<string, string[]>,
                        PMS_MODULES as any
                      );
                      const liveAssignedModulesCount = getAssignedModulesFromPermissions(memberEffectivePerms).length;

                      return (
                        <tr key={member.uid} className="hover:bg-zinc-800/40 transition-colors">
                          <td className="py-3.5 px-4">
                            <div className="flex items-center gap-3">
                              <div className={`w-9 h-9 rounded-xl flex items-center justify-center font-bold text-xs ${
                                member.status === 'pending_activation' 
                                  ? 'bg-amber-500/10 text-amber-400'
                                  : isSuspended 
                                    ? 'bg-red-500/10 text-red-400' 
                                    : 'bg-zinc-800 text-zinc-200'
                              }`}>
                                {member.displayName?.charAt(0).toUpperCase() || 'S'}
                              </div>
                              <div>
                                <span className="font-semibold text-zinc-200 block">
                                  {member.displayName || 'Unnamed Staff'}
                                </span>
                                <span className="text-[11px] text-zinc-500 font-mono block">
                                  {member.email}
                                </span>
                                {member.employeeId && (
                                  <span className="text-[10px] text-zinc-600 block">
                                    ID: {member.employeeId}
                                  </span>
                                )}
                              </div>
                            </div>
                          </td>

                          <td className="py-3.5 px-4 text-zinc-300">
                            {member.department || 'General'}
                          </td>

                          <td className="py-3.5 px-4">
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-zinc-800 text-zinc-200 border border-zinc-700/50">
                              <Shield size={12} className="text-emerald-400" />
                              {roleName}
                            </span>
                          </td>

                          <td className="py-3.5 px-4">
                            {member.status === 'pending_activation' ? (
                              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-400">
                                <Clock size={12} />
                                Awaiting Activation
                              </span>
                            ) : member.forcePasswordChange ? (
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-400">
                                <KeyRound size={12} />
                                Change on Login
                              </span>
                            ) : (
                              <span className="text-[11px] text-zinc-400">Active & Verified</span>
                            )}
                          </td>

                          <td className="py-3.5 px-4">
                            {member.status === 'pending_activation' ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/10 text-amber-400 border border-amber-500/20">
                                <Clock size={11} />
                                Pending Activation
                              </span>
                            ) : member.status === 'password_reset_pending' ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
                                <KeyRound size={11} />
                                Password Reset Pending
                              </span>
                            ) : member.status === 'suspended' ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-red-500/10 text-red-400 border border-red-500/20">
                                <UserX size={11} />
                                Suspended
                              </span>
                            ) : member.status === 'disabled' ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-zinc-800 text-zinc-400 border border-zinc-700">
                                <XCircle size={11} />
                                Disabled
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                                <CheckCircle2 size={11} />
                                Active
                              </span>
                            )}
                          </td>

                          <td className="py-3.5 px-4 text-right">
                            <div className="flex items-center justify-end gap-2">
                              {/* Manage Modules Button */}
                              {canAssignOrEditUsers && (
                                <button
                                  type="button"
                                  disabled={isPrimaryHotelAdmin}
                                  onClick={() => {
                                    if (isPrimaryHotelAdmin) return;
                                    const initialPerms = resolveMemberEffectivePermissions(
                                      member,
                                      customRoles,
                                      BASE_ROLE_PERMISSIONS as Record<string, string[]>,
                                      PMS_MODULES as any
                                    );
                                    setEditingPermissions(member);
                                    setEditingPermsList(initialPerms);
                                    setEditingSelectedRoleId(member.customRoleId || '');
                                    setEditingStaffRole((member.staffRole || member.role || 'frontDesk') as StaffRole);
                                    setEditingDepartment(member.department || 'Front Office');
                                    setEditingDetachedRoleName(null);
                                  }}
                                  className={cn(
                                    "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-all shadow-sm",
                                    isPrimaryHotelAdmin
                                      ? "bg-zinc-900/60 text-zinc-500 border-zinc-800 cursor-not-allowed opacity-50"
                                      : "bg-zinc-800 hover:bg-emerald-500/20 text-zinc-200 hover:text-emerald-300 border-zinc-700/60"
                                  )}
                                  title={
                                    isPrimaryHotelAdmin
                                      ? "Manage Modules is disabled for the Hotel Admin registered on SuperAdmin"
                                      : "Manage assigned modules and granular permissions for this staff member"
                                  }
                                >
                                  <Shield size={13} className={isPrimaryHotelAdmin ? "text-zinc-500" : "text-emerald-400"} />
                                  <span>Manage Modules</span>
                                  <span className={cn(
                                    "px-1.5 py-0.2 rounded-full text-[10px] border font-mono",
                                    isPrimaryHotelAdmin
                                      ? "bg-zinc-800/60 text-zinc-500 border-zinc-700/40"
                                      : "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                                  )}>
                                    {liveAssignedModulesCount}
                                  </span>
                                </button>
                              )}

                              {actionLoadingMemberId === member.uid && (
                                <Loader2 size={15} className="animate-spin text-emerald-400" />
                              )}

                              {/* Instantly Mark Active & Verified */}
                              {member.status === 'pending_activation' && canResetPasswords && (
                                <button
                                  disabled={actionLoadingMemberId === member.uid}
                                  onClick={() => handleDirectActivate(member)}
                                  className="p-1.5 rounded-lg text-emerald-400 hover:text-emerald-300 hover:bg-emerald-500/10 transition-colors disabled:opacity-40"
                                  title="Instantly Mark Active & Verified"
                                >
                                  <CheckCircle2 size={16} />
                                </button>
                              )}

                              {/* Resend Activation Email (One-time 24h link) */}
                              {member.status === 'pending_activation' && canResetPasswords && (
                                <button
                                  disabled={actionLoadingMemberId === member.uid}
                                  onClick={() => handleResendActivation(member)}
                                  className="p-1.5 rounded-lg text-amber-400 hover:text-amber-300 hover:bg-amber-500/10 transition-colors disabled:opacity-40"
                                  title="Resend Account Activation Email"
                                >
                                  <MailCheck size={16} />
                                </button>
                              )}

                              {/* Visible Admin Password Reset action on every user account */}
                              {canResetPasswords && (
                                <button
                                  disabled={actionLoadingMemberId === member.uid}
                                  onClick={() => setResettingUser(member)}
                                  className="p-1.5 rounded-lg text-zinc-400 hover:text-emerald-400 hover:bg-emerald-500/10 transition-colors disabled:opacity-40"
                                  title="Reset Staff Password (Dispatches Secure Reset Email)"
                                >
                                  <KeyRound size={16} />
                                </button>
                              )}

                              {/* Suspend / Reactivate */}
                              {canSuspendUsers && member.uid !== profile?.uid && member.role !== 'hotelAdmin' && (
                                <button
                                  disabled={actionLoadingMemberId === member.uid}
                                  onClick={() => setShowConfirmSuspend({ member, willSuspend: !isSuspended })}
                                  className={`p-1.5 rounded-lg transition-colors disabled:opacity-40 ${
                                    isSuspended 
                                      ? 'text-emerald-400 hover:bg-emerald-500/10' 
                                      : 'text-zinc-400 hover:text-red-400 hover:bg-red-500/10'
                                  }`}
                                  title={isSuspended ? "Reactivate Account" : "Suspend Account & Terminate Sessions"}
                                >
                                  {isSuspended ? <UserCheck size={16} /> : <UserX size={16} />}
                                </button>
                              )}

                              {/* Remove */}
                              {canDeleteUsers && member.uid !== profile?.uid && member.role !== 'hotelAdmin' && (
                                <button
                                  disabled={actionLoadingMemberId === member.uid}
                                  onClick={() => setShowConfirmRemove({ uid: member.uid, email: member.email })}
                                  className="p-1.5 rounded-lg text-zinc-400 hover:text-red-400 hover:bg-zinc-800 transition-colors disabled:opacity-40"
                                  title="Remove Staff"
                                >
                                  <Trash2 size={16} />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {/* Pagination Controls */}
            <div className="p-4 bg-zinc-950/60 border-t border-zinc-800 flex items-center justify-between text-xs text-zinc-400">
              <span>
                Showing {(currentPage - 1) * pageSize + 1} to {Math.min(currentPage * pageSize, filteredStaff.length)} of {filteredStaff.length} members
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                  disabled={currentPage === 1}
                  className="p-1.5 rounded-lg border border-zinc-800 hover:bg-zinc-800 disabled:opacity-40 disabled:cursor-not-allowed text-zinc-300"
                >
                  <ChevronLeft size={16} />
                </button>
                <span className="px-2 text-zinc-300 font-medium">
                  Page {currentPage} of {totalPages}
                </span>
                <button
                  onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
                  disabled={currentPage === totalPages}
                  className="p-1.5 rounded-lg border border-zinc-800 hover:bg-zinc-800 disabled:opacity-40 disabled:cursor-not-allowed text-zinc-300"
                >
                  <ChevronRight size={16} />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Tab 2: Custom Roles & RBAC Matrix */}
      {activeTab === 'roles' && (
        <div className="space-y-6">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-bold text-zinc-100">Granular Role-Based Access Control</h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Define reusable property roles with granular permissions that update live across all staff sessions.
              </p>
            </div>
            {canManageRoles && (
              <button
                onClick={() => setIsCreatingRole(true)}
                className="bg-emerald-500 hover:bg-emerald-400 text-zinc-950 px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all shadow-lg shadow-emerald-500/20"
              >
                <Plus size={16} />
                Create Custom Role
              </button>
            )}
          </div>

          {customRoles.length === 0 ? (
            <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-8 text-center max-w-lg mx-auto space-y-4">
              <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 text-emerald-400 flex items-center justify-center mx-auto border border-emerald-500/20">
                <Shield size={24} />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-bold text-zinc-100">No Custom Roles Configured Yet</h3>
                <p className="text-xs text-zinc-400 leading-relaxed">
                  Custom roles allow you to bundle specific PMS modules (Front Desk, Rooms, Housekeeping, F&B, Finance, Night Audit) into reusable role templates for your staff.
                </p>
              </div>
              {canManageRoles && (
                <button
                  onClick={() => setIsCreatingRole(true)}
                  className="bg-emerald-500 hover:bg-emerald-400 text-zinc-950 px-4 py-2 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition-all shadow-lg shadow-emerald-500/20"
                >
                  <Plus size={15} />
                  Create First Custom Role
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {customRoles.slice((rolesPage - 1) * rolesPageSize, rolesPage * rolesPageSize).map((role) => (
              <div 
                key={role.id}
                className="bg-zinc-900 border border-zinc-800 rounded-2xl p-5 space-y-4 hover:border-zinc-700 transition-colors"
              >
                <div className="flex items-start justify-between">
                  <div>
                    <h3 className="font-bold text-zinc-100 text-sm flex items-center gap-2">
                      <Shield size={16} className="text-emerald-400" />
                      {role.name}
                    </h3>
                    <p className="text-xs text-zinc-400 mt-1">
                      {role.description || 'No description provided.'}
                    </p>
                  </div>
                </div>

                <div className="p-3 bg-zinc-950/60 rounded-xl border border-zinc-800/80 text-xs space-y-1.5">
                  <div className="flex justify-between text-zinc-400">
                    <span>Base Template:</span>
                    <span className="font-medium text-zinc-200">{role.inheritsFrom || 'Custom'}</span>
                  </div>
                  <div className="flex justify-between text-zinc-400">
                    <span>Capabilities:</span>
                    <span className="font-semibold text-emerald-400">{role.permissions?.length || 0} permissions</span>
                  </div>
                </div>

                <div className="flex flex-wrap gap-1 max-h-20 overflow-y-auto">
                  {(role.permissions || []).slice(0, 5).map(p => (
                    <span key={p} className="px-2 py-0.5 bg-zinc-950 text-zinc-400 rounded text-[10px] uppercase font-mono">
                      {p}
                    </span>
                  ))}
                  {(role.permissions || []).length > 5 && (
                    <span className="px-2 py-0.5 bg-zinc-950 text-zinc-500 rounded text-[10px]">
                      +{(role.permissions || []).length - 5} more
                    </span>
                  )}
                </div>

                {canManageRoles && (
                  <div className="pt-2 border-t border-zinc-800 flex items-center justify-end gap-2">
                    <button
                      onClick={() => setEditingRole(role)}
                      className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium flex items-center gap-1 transition-colors"
                    >
                      <Edit2 size={13} />
                      Edit Role
                    </button>
                    <button
                      onClick={() => deleteCustomRole(role.id, role.name)}
                      className="p-1.5 rounded-lg text-zinc-400 hover:text-red-400 hover:bg-red-500/10 transition-colors"
                      title="Delete Role"
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
          <Pagination
            currentPage={rolesPage}
            totalItems={customRoles.length}
            pageSize={rolesPageSize}
            onPageChange={setRolesPage}
            onPageSizeChange={setRolesPageSize}
            pageSizeOptions={[6, 9, 18, 36]}
            itemLabel="roles"
            className="rounded-2xl border border-zinc-800"
          />
          </div>
          )}
        </div>
      )}

      {/* Tab 3: Active Sessions */}
      {(authHotel?.settings?.staff?.allowSessionMonitoring ?? false) && activeTab === 'sessions' && (
        <SessionControlCenter />
      )}

      {/* Add Staff Modal */}
      {isAddingStaff && (
        <div className="fixed inset-0 bg-zinc-950/85 backdrop-blur-sm flex items-center justify-center p-4 z-50 overflow-y-auto">
          <div className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-xl my-6 shadow-2xl overflow-hidden animate-in zoom-in-95">
            <div className="p-6 bg-gradient-to-r from-emerald-950/30 via-zinc-900 to-zinc-900 border-b border-zinc-800 flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold text-zinc-50">Provision Staff Member</h3>
                <p className="text-xs text-zinc-400 mt-0.5">Configure profile, assign roles, and enforce security policies</p>
              </div>
              <button 
                onClick={() => setIsAddingStaff(false)}
                className="p-1 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800"
              >
                <XCircle size={18} />
              </button>
            </div>

            <form onSubmit={handleAddStaff} className="p-6 space-y-4 max-h-[75vh] overflow-y-auto">
              
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-semibold text-zinc-300 mb-1">Full Name *</label>
                  <input 
                    required
                    type="text" 
                    placeholder="Jane Doe"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-3.5 py-2 text-xs text-zinc-100 focus:border-emerald-500 outline-none"
                    value={newStaff.fullName}
                    onChange={(e) => setNewStaff({ ...newStaff, fullName: e.target.value })}
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-300 mb-1">Email / Username *</label>
                  <input 
                    required
                    type="email" 
                    placeholder="staff@hotel.com"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-3.5 py-2 text-xs text-zinc-100 focus:border-emerald-500 outline-none"
                    value={newStaff.email}
                    onChange={(e) => setNewStaff({ ...newStaff, email: e.target.value })}
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-300 mb-1">Phone Number</label>
                  <input 
                    type="tel" 
                    placeholder="+1 234 567 8900"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-3.5 py-2 text-xs text-zinc-100 focus:border-emerald-500 outline-none"
                    value={newStaff.phone}
                    onChange={(e) => setNewStaff({ ...newStaff, phone: e.target.value })}
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-300 mb-1">Employee ID</label>
                  <input 
                    type="text" 
                    placeholder="EMP-104"
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-3.5 py-2 text-xs text-zinc-100 focus:border-emerald-500 outline-none"
                    value={newStaff.employeeId}
                    onChange={(e) => setNewStaff({ ...newStaff, employeeId: e.target.value })}
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-zinc-300 mb-1">Department</label>
                  <select
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-xl px-3.5 py-2 text-xs text-zinc-100 focus:border-emerald-500 outline-none"
                    value={newStaff.department}
                    onChange={(e) => setNewStaff({ ...newStaff, department: e.target.value })}
                  >
                    {DEPARTMENTS.map(d => (
                      <option key={d} value={d}>{d}</option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Role Selection & Module Assignment */}
              <div className="p-4 bg-zinc-950/70 rounded-xl border border-zinc-800 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-zinc-800/80 pb-3">
                  <div>
                    <label className="block text-xs font-bold uppercase tracking-wider text-zinc-200 flex items-center gap-1.5">
                      <Shield size={14} className="text-emerald-400" />
                      Assign Role & Operational Modules *
                    </label>
                    <p className="text-[11px] text-zinc-400 mt-0.5">
                      Select a role preset and toggle the exact PMS modules this staff member can access.
                    </p>
                  </div>
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                    <CheckCircle2 size={12} />
                    <span>{newStaff.overrides.length} Capabilities Assigned</span>
                  </div>
                </div>

                {/* Preset Role Selector */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-zinc-300">Role Preset:</span>
                    <div className="flex items-center gap-2 text-[11px]">
                      <button
                        type="button"
                        onClick={() => {
                          const allIds = AVAILABLE_PERMISSIONS.map(p => p.id);
                          setAddStaffDetachedRoleName(null);
                          setNewStaff({ ...newStaff, overrides: normalizePermissionList(allIds), roleType: 'base', customRoleId: '' });
                        }}
                        className="text-emerald-400 hover:text-emerald-300 hover:underline"
                      >
                        Select All Modules
                      </button>
                      <span className="text-zinc-600">|</span>
                      <button
                        type="button"
                        onClick={() => {
                          const perms = newStaff.roleType === 'custom' && newStaff.customRoleId
                            ? (customRoles.find(r => r.id === newStaff.customRoleId)?.permissions || [])
                            : (BASE_ROLE_PERMISSIONS[newStaff.baseRole] || []);
                          setAddStaffDetachedRoleName(null);
                          setNewStaff({ ...newStaff, overrides: normalizePermissionList(perms) });
                        }}
                        className="text-zinc-400 hover:text-zinc-200 hover:underline"
                      >
                        Reset Defaults
                      </button>
                      <span className="text-zinc-600">|</span>
                      <button
                        type="button"
                        onClick={() => {
                          setAddStaffDetachedRoleName(null);
                          setNewStaff({ ...newStaff, overrides: [], customRoleId: '', roleType: 'base' });
                        }}
                        className="text-red-400 hover:text-red-300 hover:underline"
                      >
                        Clear All
                      </button>
                    </div>
                  </div>

                  <select
                    className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-3.5 py-2.5 text-xs text-zinc-100 focus:border-emerald-500 outline-none"
                    value={newStaff.roleType === 'custom' && newStaff.customRoleId ? `custom_${newStaff.customRoleId}` : newStaff.baseRole}
                    onChange={(e) => {
                      const val = e.target.value;
                      setAddStaffDetachedRoleName(null);
                      if (val.startsWith('custom_')) {
                        const customId = val.replace('custom_', '');
                        const r = customRoles.find(cr => cr.id === customId);
                        setNewStaff({
                          ...newStaff,
                          roleType: 'custom',
                          customRoleId: customId,
                          overrides: normalizePermissionList(r?.permissions || [])
                        });
                      } else {
                        const role = val as StaffRole;
                        const perms = BASE_ROLE_PERMISSIONS[role] || [];
                        setNewStaff({
                          ...newStaff,
                          roleType: 'base',
                          baseRole: role,
                          customRoleId: '',
                          overrides: normalizePermissionList(perms)
                        });
                      }
                    }}
                  >
                    <optgroup label="Standard System Roles">
                      {BASE_ROLES.map(role => (
                        <option key={role.id} value={role.id}>{role.label}</option>
                      ))}
                    </optgroup>
                    {customRoles.length > 0 && (
                      <optgroup label="Property Custom Roles">
                        {customRoles.map(cr => (
                          <option key={cr.id} value={`custom_${cr.id}`}>{cr.name} ({cr.permissions?.length || 0} perms)</option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>

                {/* Department Silo mismatch warning (never alters Silo rules, warns admin clearly) */}
                {(() => {
                  const candidateRole: UserRole =
                    newStaff.roleType === 'base' && newStaff.baseRole === 'admin' ? 'hotelAdmin' : 'staff';
                  const assignedModIds = getAssignedModulesFromPermissions(newStaff.overrides);
                  const syntheticProfile = {
                    role: candidateRole,
                    staffRole: newStaff.baseRole,
                    customRoleId: newStaff.roleType === 'custom' ? newStaff.customRoleId : undefined,
                    department: newStaff.department,
                    status: 'active',
                  };
                  const blocked = assignedModIds.filter(
                    (modId) => !isDepartmentModuleAllowed(syntheticProfile, modId, targetHotel)
                  );
                  if (blocked.length === 0) return null;
                  const blockedLabels = blocked
                    .map((modId) => PMS_MODULES.find((m) => m.id === modId)?.name || modId)
                    .join(', ');
                  const suggestFB = blocked.includes('kitchen');
                  return (
                    <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200 space-y-2">
                      <p className="font-semibold text-amber-300">
                        Department Silos Active: "{newStaff.department}" blocks {blockedLabels}
                      </p>
                      <p className="text-[11px] text-amber-200/80">
                        With Department Silos enabled in Admin Controls, modules outside this staff member's selected department will be hidden until their department matches.
                      </p>
                      {suggestFB && (
                        <button
                          type="button"
                          onClick={() => setNewStaff((prev) => ({ ...prev, department: 'Food & Beverage' }))}
                          className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 text-[11px] font-semibold transition-colors"
                        >
                          Switch Department to Food &amp; Beverage
                        </button>
                      )}
                    </div>
                  );
                })()}

                {addStaffDetachedRoleName && (
                  <div className="p-3 rounded-xl bg-sky-500/10 border border-sky-500/30 text-[11px] text-sky-200">
                    Modules were customized beyond the <strong className="text-sky-100">{addStaffDetachedRoleName}</strong> template, switching this account to Direct Custom Module Assignment so your extra modules apply immediately (or check &ldquo;Save as a Reusable Custom Role&rdquo; below to create a new role).
                  </div>
                )}

                {/* Module Assignment Matrix (Interactive & Always Visible) */}
                <div className="pt-2 border-t border-zinc-800/80">
                  <div className="mb-2">
                    <span className="text-xs font-semibold text-zinc-300 block">Assigned Modules & Granular Capabilities:</span>
                    <span className="text-[11px] text-zinc-500">Toggle any module on or off for this staff member before creating their account.</span>
                  </div>
                  <div className="max-h-64 overflow-y-auto pr-1 border border-zinc-800/80 rounded-xl p-2 bg-zinc-950/40">
                    <ModuleAssignmentMatrix
                      selectedPermissions={newStaff.overrides}
                      onChange={(perms) => {
                        const normalizedPerms = normalizePermissionList(perms);
                        setNewStaff((prev) => {
                          const { customRoleId: nextRoleId, detachedFromRoleName } = resolveCustomRoleSelectionOnEdit({
                            currentCustomRoleId: prev.roleType === 'custom' ? prev.customRoleId : '',
                            customRoles,
                            nextPermissions: normalizedPerms,
                            saveAsRole: prev.saveAsRole,
                          });
                          if (detachedFromRoleName) {
                            setAddStaffDetachedRoleName(detachedFromRoleName);
                          } else if (nextRoleId) {
                            setAddStaffDetachedRoleName(null);
                          }
                          return {
                            ...prev,
                            customRoleId: nextRoleId,
                            roleType: nextRoleId ? 'custom' : (prev.saveAsRole ? prev.roleType : 'base'),
                            overrides: normalizedPerms,
                          };
                        });
                      }}
                      customRoles={customRoles}
                      selectedRoleId={newStaff.customRoleId}
                      onSelectRoleId={(roleId) => {
                        const matchedRole = customRoles.find(cr => cr.id === roleId);
                        setAddStaffDetachedRoleName(null);
                        setNewStaff((prev) => ({
                          ...prev,
                          roleType: roleId ? 'custom' : 'base',
                          customRoleId: roleId,
                          overrides: matchedRole ? normalizePermissionList(matchedRole.permissions || []) : prev.overrides,
                        }));
                      }}
                      allowSaveAsRole={true}
                      saveAsRole={newStaff.saveAsRole}
                      onSaveAsRoleChange={(val) => setNewStaff({ ...newStaff, saveAsRole: val })}
                      roleName={newStaff.customRoleName}
                      onRoleNameChange={(val) => setNewStaff({ ...newStaff, customRoleName: val })}
                      roleDescription={newStaff.customRoleDescription}
                      onRoleDescriptionChange={(val) => setNewStaff({ ...newStaff, customRoleDescription: val })}
                    />
                  </div>
                </div>
              </div>

              {/* Account Activation & Security Policy */}
              <div className="p-4 bg-emerald-500/5 rounded-xl border border-emerald-500/20 space-y-3">
                <div className="flex items-center gap-2 text-emerald-400 font-bold text-xs">
                  <ShieldCheck size={16} />
                  <span>Secure Account Activation Policy</span>
                </div>
                <div className="text-xs text-zinc-300 space-y-2 leading-relaxed">
                  <p>
                    Compliant with hotel security and PCI-DSS standards:
                  </p>
                  <ul className="list-disc list-inside space-y-1.5 text-zinc-400 text-[11px]">
                    <li>Staff members <strong className="text-zinc-200">do not receive a default password</strong>.</li>
                    <li>The system will immediately dispatch a secure <strong className="text-zinc-200">one-time activation link</strong> to the staff's registered email.</li>
                    <li>The link expires after <strong className="text-zinc-200">24 hours</strong> and becomes invalid immediately after use.</li>
                    <li>The account will remain in <strong className="text-amber-400">Pending Activation</strong> status until the staff member creates their own password.</li>
                  </ul>
                </div>
              </div>

              <div className="flex gap-3 pt-2">
                <button 
                  type="button"
                  onClick={() => setIsAddingStaff(false)}
                  className="flex-1 px-4 py-2.5 rounded-xl border border-zinc-800 text-xs font-semibold text-zinc-400 hover:text-zinc-50 transition-all"
                >
                  Cancel
                </button>
                <button 
                  type="submit"
                  disabled={isCreatingStaff}
                  className="flex-1 bg-emerald-500 text-zinc-950 text-xs font-bold py-2.5 rounded-xl hover:bg-emerald-400 transition-all shadow-lg shadow-emerald-500/20 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                >
                  {isCreatingStaff ? (
                    <>
                      <Loader2 size={14} className="animate-spin" />
                      <span>Creating Account...</span>
                    </>
                  ) : (
                    <span>Create Staff Account</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Permissions Overrides Modal */}
      {editingPermissions && (
        <div className="fixed inset-0 bg-zinc-950/85 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-zinc-900 border border-zinc-800 p-6 rounded-2xl w-full max-w-2xl max-h-[90vh] flex flex-col space-y-4">
            <div className="flex items-start justify-between border-b border-zinc-800 pb-3">
              <div>
                <h3 className="text-base font-bold text-zinc-50 flex items-center gap-2">
                  <Shield className="text-emerald-400" size={18} />
                  <span>Module Access & Permissions</span>
                </h3>
                <p className="text-zinc-400 text-xs mt-0.5">
                  Configure modules and granular capabilities for <strong className="text-zinc-200">{editingPermissions.displayName || editingPermissions.email}</strong>
                </p>
              </div>
              <button
                onClick={() => setEditingPermissions(null)}
                className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors"
              >
                <XCircle size={18} />
              </button>
            </div>
            
            {/* Role & Department Quick Selector */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 bg-zinc-950/60 rounded-xl border border-zinc-800">
              <div>
                <label className="block text-[11px] font-semibold text-zinc-400 mb-1">Department</label>
                <select
                  value={editingDepartment}
                  onChange={(e) => setEditingDepartment(e.target.value)}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-emerald-500"
                >
                  {editingDepartment && !DEPARTMENTS.includes(editingDepartment) && (
                    <option value={editingDepartment}>{editingDepartment}</option>
                  )}
                  {DEPARTMENTS.map(d => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-zinc-400 mb-1">Role Template Preset</label>
                <select
                  value={editingSelectedRoleId ? `custom_${editingSelectedRoleId}` : editingStaffRole}
                  onChange={(e) => {
                    const val = e.target.value;
                    setEditingDetachedRoleName(null);
                    if (val.startsWith('custom_')) {
                      const cId = val.replace('custom_', '');
                      setEditingSelectedRoleId(cId);
                      const cr = customRoles.find(r => r.id === cId);
                      if (cr) setEditingPermsList(normalizePermissionList(cr.permissions || []));
                    } else {
                      const bRole = val as StaffRole;
                      setEditingSelectedRoleId('');
                      setEditingStaffRole(bRole);
                      setEditingPermsList(normalizePermissionList(BASE_ROLE_PERMISSIONS[bRole] || []));
                    }
                  }}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-emerald-500"
                >
                  <optgroup label="Standard System Roles">
                    {BASE_ROLES.map(role => (
                      <option key={role.id} value={role.id}>{role.label}</option>
                    ))}
                  </optgroup>
                  {customRoles.length > 0 && (
                    <optgroup label="Property Custom Roles">
                      {customRoles.map(cr => (
                        <option key={cr.id} value={`custom_${cr.id}`}>{cr.name} ({cr.permissions?.length || 0} perms)</option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>
            </div>

            {(() => {
              const assignedModIds = getAssignedModulesFromPermissions(editingPermsList);
              const syntheticProfile = {
                role: editingPermissions.role,
                staffRole: editingStaffRole,
                customRoleId: editingSelectedRoleId || undefined,
                department: editingDepartment,
                status: editingPermissions.status || 'active',
              };
              const blocked = assignedModIds.filter(
                (modId) => !isDepartmentModuleAllowed(syntheticProfile, modId, targetHotel)
              );
              if (blocked.length === 0) return null;
              const blockedLabels = blocked
                .map((modId) => PMS_MODULES.find((m) => m.id === modId)?.name || modId)
                .join(', ');
              const suggestFB = blocked.includes('kitchen');
              return (
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200 space-y-2">
                  <p className="font-semibold text-amber-300">
                    Department Silos Active: &ldquo;{editingDepartment}&rdquo; hides {blockedLabels}
                  </p>
                  <p className="text-[11px] text-amber-200/80">
                    Because Department Silos are enabled in Admin Controls, assigned modules outside this staff member&apos;s department will remain restricted until their department matches.
                  </p>
                  {suggestFB && (
                    <button
                      type="button"
                      onClick={() => setEditingDepartment('Food & Beverage')}
                      className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 text-[11px] font-semibold transition-colors"
                    >
                      Switch Department to Food &amp; Beverage
                    </button>
                  )}
                </div>
              );
            })()}

            {editingDetachedRoleName && (
              <div className="p-3 rounded-xl bg-sky-500/10 border border-sky-500/30 text-[11px] text-sky-200">
                Permissions were customized beyond <strong className="text-sky-100">{editingDetachedRoleName}</strong>, switching this staff member to Direct Custom Permissions so added modules (such as F&amp;B) take effect immediately. To update all staff using {editingDetachedRoleName}, edit it under Custom Roles &amp; Permissions.
              </div>
            )}

            <div className="flex-1 overflow-y-auto pr-1">
              <ModuleAssignmentMatrix
                selectedPermissions={editingPermsList}
                onChange={(perms) => {
                  const normalizedPerms = normalizePermissionList(perms);
                  setEditingPermsList(normalizedPerms);
                  const { customRoleId: nextRoleId, detachedFromRoleName } = resolveCustomRoleSelectionOnEdit({
                    currentCustomRoleId: editingSelectedRoleId,
                    customRoles,
                    nextPermissions: normalizedPerms,
                    saveAsRole: false,
                  });
                  if (nextRoleId !== editingSelectedRoleId) {
                    setEditingSelectedRoleId(nextRoleId);
                  }
                  if (detachedFromRoleName) {
                    setEditingDetachedRoleName(detachedFromRoleName);
                  } else if (nextRoleId) {
                    setEditingDetachedRoleName(null);
                  }
                }}
                customRoles={customRoles}
                selectedRoleId={editingSelectedRoleId}
                onSelectRoleId={(roleId) => {
                  setEditingSelectedRoleId(roleId);
                  setEditingDetachedRoleName(null);
                  const r = customRoles.find(cr => cr.id === roleId);
                  if (r) {
                    setEditingPermsList(normalizePermissionList(r.permissions || []));
                  }
                }}
                allowSaveAsRole={false}
              />
            </div>

            <div className="pt-3 border-t border-zinc-800 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setEditingPermissions(null)}
                className="px-4 py-2 rounded-xl border border-zinc-800 text-xs font-semibold text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors"
              >
                Cancel
              </button>
              <button 
                type="button"
                disabled={isSavingOverrides}
                onClick={async () => {
                  if (!hotelId || !editingPermissions) return;
                  setIsSavingOverrides(true);
                  try {
                    const normalizedPerms = normalizePermissionList(editingPermsList);
                    const assignedModules = getAssignedModulesFromPermissions(normalizedPerms);

                    const updates: any = {
                      permissions: normalizedPerms,
                      assignedModules,
                      customRoleId: editingSelectedRoleId || null,
                      staffRole: editingStaffRole,
                      department: editingDepartment,
                      updatedAt: new Date().toISOString()
                    };

                    // 1. Direct client Firestore update for instant real-time synchronization across active sessions
                    await database.safeSet(doc(db, 'users', editingPermissions.uid), updates, {
                      hotelId,
                      module: 'Staff Security',
                      action: 'OVERRIDE_PERMISSIONS',
                      details: `Updated assigned modules (${assignedModules.join(', ') || 'none'}), role (${editingSelectedRoleId || editingStaffRole}), and permissions (${normalizedPerms.length} capabilities) for ${editingPermissions.email}`
                    });

                    // Sync to firebase_uid document if different
                    if (editingPermissions.firebase_uid && editingPermissions.firebase_uid !== editingPermissions.uid) {
                      database.safeSet(doc(db, 'users', editingPermissions.firebase_uid), updates, {
                        hotelId,
                        module: 'Staff Security',
                        action: 'OVERRIDE_PERMISSIONS_SYNC',
                        details: `Synced permissions to firebase_uid for ${editingPermissions.email}`
                      }).catch(() => {});
                    }

                    // 2. Non-blocking server API call for backend auditing and verification
                    const callerToken = await auth.currentUser?.getIdToken().catch(() => null);
                    fetch('/api/auth/update-user-permissions', {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'application/json',
                        ...(callerToken ? { 'Authorization': `Bearer ${callerToken}` } : {})
                      },
                      body: JSON.stringify({
                        uid: editingPermissions.uid,
                        firebase_uid: editingPermissions.firebase_uid,
                        email: editingPermissions.email,
                        hotelId,
                        permissions: normalizedPerms,
                        assignedModules,
                        customRoleId: editingSelectedRoleId || null,
                        staffRole: editingStaffRole,
                        department: editingDepartment,
                        adminEmail: profile?.email || 'Administrator',
                        adminUid: profile?.uid || 'admin'
                      })
                    }).catch(apiErr => console.warn("Background permission update notice:", apiErr));

                    toast.success('Module access, role, and permissions successfully updated');
                    setEditingPermissions(null);
                    setEditingDetachedRoleName(null);
                  } catch (err: any) {
                    toast.error('Failed to update: ' + err.message);
                  } finally {
                    setIsSavingOverrides(false);
                  }
                }}
                className="bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-bold px-5 py-2 rounded-xl text-xs transition-colors disabled:opacity-50"
              >
                {isSavingOverrides ? 'Saving...' : 'Save Permissions'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Admin Password Reset Modal (Email Token & Live Sync) */}
      {resettingUser && (
        <AdminResetPasswordModal
          user={resettingUser}
          onClose={() => setResettingUser(null)}
          onSuccess={() => setResettingUser(null)}
        />
      )}

      {/* Account Creation / Activation Summary Modal */}
      {summaryData && (
        <AccountCreationSummaryModal
          data={summaryData}
          onClose={() => setSummaryData(null)}
          onResendActivation={async () => {
            if (!summaryData.email || !hotelId || !profile) return;
            const targetMember = staff.find(s => s.uid === summaryData.uid) || {
              uid: summaryData.uid,
              email: summaryData.email,
              displayName: summaryData.fullName,
              role: 'staff',
              hotelId
            } as UserProfile;
            try {
              toast.loading(`Resending activation email to ${summaryData.email}...`);
              const res = await resendAccountActivationEmail(
                hotelId,
                summaryData.hotelName,
                targetMember,
                profile,
                1440
              );
              toast.dismiss();
              if (res.emailSent) {
                toast.success(`Activation email resent to ${summaryData.email}`);
              } else {
                toast.success(`Activation link regenerated for ${summaryData.email}`);
              }
            } catch (err: any) {
              toast.dismiss();
              toast.error(err.message || 'Failed to resend activation email');
            }
          }}
        />
      )}

    </div>
  );
}
