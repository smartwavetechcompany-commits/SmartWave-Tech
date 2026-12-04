import React, { useMemo } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { useSettings } from '../hooks/useSettings';
import { Permission, hasPermission, isDepartmentModuleAllowed, isPMSModuleAssigned } from '../utils/permissions';
import { ShieldCheck } from 'lucide-react';

interface PermissionGuardProps {
  permission?: Permission | Permission[];
  moduleId?: string;
  children: React.ReactNode;
  fallback?: React.ReactNode;
  showError?: boolean;
}

/**
 * PRODUCTION-GRADE PERMISSION GUARD
 * Protects components or entire modules based on database-driven capabilities.
 * Distinguishes Module Visibility from granular Action Permissions and Department Silos.
 */
export const PermissionGuard: React.FC<PermissionGuardProps> = ({ 
  permission, 
  moduleId,
  children, 
  fallback = null,
  showError = false
}) => {
  const { profile, customRoles, hotel } = useAuth();
  const { settings: liveSettings } = useSettings(hotel?.id);
  const effectiveHotel = useMemo(
    () => (hotel ? { ...hotel, settings: liveSettings || hotel.settings } : null),
    [hotel, liveSettings]
  );
  
  let hasAccess = false;
  let isDeptSiloBlocked = false;

  // 1. Both module and specific permission specified: BOTH must be granted
  if (moduleId && permission) {
    const deptAllowed = isDepartmentModuleAllowed(profile, moduleId, effectiveHotel);
    isDeptSiloBlocked = !deptAllowed;
    const isModuleAllowed = isPMSModuleAssigned(profile, moduleId, customRoles, effectiveHotel);
    const isActionAllowed = Array.isArray(permission)
      ? permission.some(p => hasPermission(profile, p, customRoles))
      : hasPermission(profile, permission, customRoles);
    hasAccess = isModuleAllowed && isActionAllowed;
  } else if (permission) {
    // 2. Action permission check only
    hasAccess = Array.isArray(permission)
      ? permission.some(p => hasPermission(profile, p, customRoles))
      : hasPermission(profile, permission, customRoles);
  } else if (moduleId) {
    // 3. Module-level visibility gate only
    isDeptSiloBlocked = !isDepartmentModuleAllowed(profile, moduleId, effectiveHotel);
    hasAccess = isPMSModuleAssigned(profile, moduleId, customRoles, effectiveHotel);
  } else {
    hasAccess = true;
  }

  if (!hasAccess) {
    if (showError) {
      return (
        <div className="p-12 text-center flex flex-col items-center justify-center space-y-4">
          <div className="w-16 h-16 rounded-full bg-red-500/10 flex items-center justify-center text-red-500">
            <ShieldCheck size={32} />
          </div>
          <div className="space-y-1">
            <h2 className="text-xl font-bold text-zinc-50">
              {isDeptSiloBlocked ? 'Department Access Restricted' : 'Access Restricted'}
            </h2>
            <p className="text-sm text-zinc-400">
              {isDeptSiloBlocked
                ? `Department Silos are enabled in Admin Controls. Your department (${profile?.department || 'Assigned Department'}) cannot access the "${moduleId}" module.`
                : `You do not have permission to access this module ${permission ? `(${Array.isArray(permission) ? permission.join(', ') : permission})` : ''}.`}
            </p>
          </div>
        </div>
      );
    }
    return <>{fallback}</>;
  }

  return <>{children}</>;
};

/**
 * Centralized hook to check a user's assigned modules based on database-driven roles, permissions, and live Admin Controls.
 */
export const useModuleAccess = () => {
  const { profile, customRoles, hotel } = useAuth();
  const { settings: liveSettings } = useSettings(hotel?.id);
  const effectiveHotel = useMemo(
    () => (hotel ? { ...hotel, settings: liveSettings || hotel.settings } : null),
    [hotel, liveSettings]
  );

  const canAccessModule = (capability: Permission | null): boolean => {
    if (!capability) return true;
    return hasPermission(profile, capability, customRoles);
  };

  const canAccessPMSModule = (moduleId: string): boolean => {
    return isPMSModuleAssigned(profile, moduleId, customRoles, effectiveHotel);
  };

  return {
    canAccessModule,
    canAccessPMSModule,
    hasPermission: (perm: Permission) => hasPermission(profile, perm, customRoles),
    profile,
    customRoles
  };
};

