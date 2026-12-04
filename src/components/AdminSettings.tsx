import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { database } from '../utils/database';
import { HotelSettings, BookingSource, LoyaltyMembershipLevel } from '../types';
import { DEFAULT_SETTINGS, DEFAULT_BOOKING_SOURCES, DEFAULT_LOYALTY_LEVELS } from '../constants';
import { 
  ShieldCheck, 
  CreditCard, 
  Calendar, 
  Warehouse, 
  DollarSign, 
  UserCog, 
  Briefcase, 
  Activity, 
  Bell, 
  ShieldAlert, 
  FileText,
  Save,
  CheckCircle2,
  XCircle,
  Info,
  Clock,
  History,
  Lock,
  Smartphone,
  Eye,
  Trash2,
  Plus,
  ArrowUp,
  ArrowDown,
  Edit2,
  Check,
  X,
  TrendingUp,
  Star,
  Globe,
  Tag,
  Award
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { cn, safeStringify } from '../utils';
import { toast } from 'sonner';

import { useSettings } from '../hooks/useSettings';
import { settingsManager, mergeHotelSettings } from '../services/settingsManager';
import { hasPermission } from '../utils/permissions';

const DEFAULT_SETTINGS_LOCAL = DEFAULT_SETTINGS;

interface SettingsPatch {
  group: keyof HotelSettings;
  key: string;
  value: any;
}

function expandCoupledPatches(patches: SettingsPatch[]): SettingsPatch[] {
  const expanded: SettingsPatch[] = [];
  const seen = new Set<string>();

  const pushPatch = (patch: SettingsPatch) => {
    const id = `${String(patch.group)}.${patch.key}`;
    // Overwrite earlier entry for same key so explicit ordering wins
    const existingIdx = expanded.findIndex(p => `${String(p.group)}.${p.key}` === id);
    if (existingIdx >= 0) {
      expanded[existingIdx] = patch;
    } else {
      expanded.push(patch);
    }
    seen.add(id);
  };

  for (const patch of patches) {
    pushPatch(patch);
    if (patch.group === 'checkout') {
      if (patch.key === 'allowBalanceOutstanding' && patch.value === true) {
        pushPatch({ group: 'checkout', key: 'preventOwingGuestCheckout', value: false });
        pushPatch({ group: 'checkout', key: 'requireFullPaymentBeforeCheckout', value: false });
      } else if (patch.key === 'preventOwingGuestCheckout' && patch.value === true) {
        pushPatch({ group: 'checkout', key: 'allowBalanceOutstanding', value: false });
      } else if (patch.key === 'requireFullPaymentBeforeCheckout' && patch.value === true) {
        pushPatch({ group: 'checkout', key: 'allowBalanceOutstanding', value: false });
        pushPatch({ group: 'checkout', key: 'preventOwingGuestCheckout', value: true });
      }
    }
    if (patch.key === 'lockInvoicesAfterCheckout') {
      pushPatch({ group: 'checkout', key: 'lockInvoicesAfterCheckout', value: patch.value });
      pushPatch({ group: 'financial', key: 'lockInvoicesAfterCheckout', value: patch.value });
    }
  }

  return expanded;
}

export function AdminSettings() {
  const { hotel, profile, customRoles = [] } = useAuth();
  const [activeTab, setActiveTab ] = useState<keyof HotelSettings>('checkout');
  const { settings, setSettings } = useSettings();
  const [localSettings, setLocalSettings] = useState<HotelSettings>(() => mergeHotelSettings(settings));
  const [isSaving, setIsSaving] = useState(false);
  const [hasChanges, setHasChanges] = useState(false);

  const settingsRef = useRef<HotelSettings>(mergeHotelSettings(settings));
  const dirtyKeysRef = useRef<Set<string>>(new Set());
  const saveQueueRef = useRef<Promise<any>>(Promise.resolve());
  const pendingWritesRef = useRef(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const isAdmin = profile?.role === 'hotelAdmin' || profile?.role === 'superAdmin';
  const canEdit = hasPermission(profile, 'edit_settings', customRoles) || 
                  hasPermission(profile, 'edit_hotel_settings', customRoles) || 
                  isAdmin;

  const [newSourceName, setNewSourceName] = useState('');
  const [editingSourceId, setEditingSourceId] = useState<string | null>(null);
  const [editingSourceName, setEditingSourceName] = useState('');

  // Loyalty membership levels editor state
  const [newLevelName, setNewLevelName] = useState('');
  const [newLevelMinPoints, setNewLevelMinPoints] = useState('1000');
  const [newLevelColor, setNewLevelColor] = useState('#f59e0b');
  const [newLevelBenefits, setNewLevelBenefits] = useState('');
  const [editingLevelId, setEditingLevelId] = useState<string | null>(null);
  const [editingLevelDraft, setEditingLevelDraft] = useState<{
    name: string;
    minPoints: string;
    color: string;
    benefits: string;
  }>({ name: '', minPoints: '0', color: '#f59e0b', benefits: '' });

  // Sync with remote settings from real-time hook while preserving only active unblurred input keys
  useEffect(() => {
    const incoming = mergeHotelSettings(settings);
    const currentLocal = settingsRef.current;
    if (dirtyKeysRef.current.size > 0) {
      dirtyKeysRef.current.forEach((fullKey) => {
        const dotIdx = fullKey.indexOf('.');
        if (dotIdx <= 0) return;
        const groupKey = fullKey.slice(0, dotIdx) as keyof HotelSettings;
        const fieldKey = fullKey.slice(dotIdx + 1);
        if (groupKey && fieldKey && (currentLocal as any)[groupKey]) {
          if (!(incoming as any)[groupKey]) (incoming as any)[groupKey] = {};
          (incoming as any)[groupKey][fieldKey] = (currentLocal[groupKey] as any)[fieldKey];
        }
      });
    }
    settingsRef.current = incoming;
    setLocalSettings(incoming);
    setHasChanges(dirtyKeysRef.current.size > 0);
  }, [settings]);

  const enqueueSettingsPatch = (
    rawPatches: SettingsPatch[],
    options?: { toastMessage?: string; details?: string }
  ): Promise<boolean> => {
    if (!hotel?.id) return Promise.resolve(false);
    if (!canEdit) {
      toast.error('Permission denied: Modifying hotel settings requires edit_settings permission.');
      return Promise.resolve(false);
    }
    const touchesAutoNight = rawPatches.some(
      (p) => p.group === 'reservations' && p.key === 'autoNightDeduction'
    );
    if (touchesAutoNight && !isAdmin) {
      toast.error('Permission denied: Only an Admin can change Auto Night Deduction.');
      return Promise.resolve(false);
    }

    const patches = expandCoupledPatches(rawPatches).filter(
      (p) => !(p.group === 'reservations' && p.key === 'autoNightDeduction' && !isAdmin)
    );
    if (patches.length === 0) return Promise.resolve(false);

    const run = saveQueueRef.current.then(async () => {
      const prevSnapshot = mergeHotelSettings(settingsRef.current);
      const nextSettings = mergeHotelSettings(prevSnapshot);

      const updateData: Record<string, any> = {};
      for (const patch of patches) {
        if (!(nextSettings as any)[patch.group]) {
          (nextSettings as any)[patch.group] = {};
        }
        (nextSettings as any)[patch.group][patch.key] = patch.value;
        updateData[`settings.${String(patch.group)}.${patch.key}`] = patch.value;
      }

      // Optimistic local & central manager sync
      settingsRef.current = nextSettings;
      if (isMountedRef.current) {
        setLocalSettings(nextSettings);
      }
      setSettings(nextSettings);
      if (patches.some((p) => p.group === 'reservations' && p.key === 'bookingSources')) {
        settingsManager.setBookingSources(nextSettings.reservations.bookingSources || DEFAULT_BOOKING_SOURCES);
      }

      pendingWritesRef.current += 1;
      if (isMountedRef.current) {
        setIsSaving(true);
      }

      try {
        const primaryPatch = patches[0];
        const writeRes = await database.safeUpdate(doc(db, 'hotels', hotel.id), updateData, {
          hotelId: hotel.id,
          module: 'Admin Settings',
          action: 'UPDATE_ADMIN_SETTINGS',
          details:
            options?.details ||
            `Updated hotel operational controls (${patches.map((p) => `${String(p.group)}.${p.key}`).join(', ')})`,
          metadata: {
            group: primaryPatch?.group,
            key: primaryPatch?.key,
            value: primaryPatch?.value,
            patches: patches.map((p) => ({ group: p.group, key: p.key, value: p.value })),
          },
        });

        if ((writeRes as any)?.success === false) {
          settingsRef.current = prevSnapshot;
          if (isMountedRef.current) {
            setLocalSettings(prevSnapshot);
          }
          setSettings(prevSnapshot);
          toast.error(
            (writeRes as any)?.quotaExhausted
              ? 'Database write quota exceeded; setting change reverted.'
              : 'Failed to save settings.'
          );
          return false;
        }

        for (const patch of patches) {
          dirtyKeysRef.current.delete(`${String(patch.group)}.${patch.key}`);
        }
        if (isMountedRef.current) {
          setHasChanges(dirtyKeysRef.current.size > 0);
        }
        toast.success(options?.toastMessage || 'Settings updated in real-time');
        return true;
      } catch (err: any) {
        console.error('Save admin settings error:', err);
        settingsRef.current = prevSnapshot;
        if (isMountedRef.current) {
          setLocalSettings(prevSnapshot);
        }
        setSettings(prevSnapshot);
        toast.error('Failed to update settings');
        return false;
      } finally {
        pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
        if (isMountedRef.current && pendingWritesRef.current === 0) {
          setIsSaving(false);
        }
      }
    });

    saveQueueRef.current = run.catch(() => false);
    return run;
  };

  const flushDirtySettings = async () => {
    if (!hotel?.id) return;
    if (!canEdit) {
      toast.error('Permission denied: Modifying hotel settings requires edit_settings permission.');
      return;
    }
    const dirtyEntries = Array.from(dirtyKeysRef.current);
    const patches: SettingsPatch[] = [];
    for (const fullKey of dirtyEntries) {
      const dotIdx = fullKey.indexOf('.');
      if (dotIdx <= 0) continue;
      const group = fullKey.slice(0, dotIdx) as keyof HotelSettings;
      const key = fullKey.slice(dotIdx + 1);
      const val = (settingsRef.current?.[group] as any)?.[key];
      if (val !== undefined) {
        patches.push({ group, key, value: val });
      }
    }
    if (patches.length === 0) {
      toast.success('All settings already synced');
      setHasChanges(false);
      return;
    }
    await enqueueSettingsPatch(patches);
  };

  const handleToggle = (group: keyof HotelSettings, key: string) => {
    if (group === 'reservations' && key === 'autoNightDeduction' && !isAdmin) {
      toast.error('Permission denied: Only an Admin can change Auto Night Deduction.');
      return;
    }
    if (!canEdit) {
      toast.error('Permission denied: Modifying operational controls requires edit_settings permission.');
      return;
    }
    const currentGroup = {
      ...((DEFAULT_SETTINGS_LOCAL[group] as any) || {}),
      ...((settingsRef.current[group] as any) || {}),
    };
    const nextVal = !currentGroup[key];
    void enqueueSettingsPatch([{ group, key, value: nextVal }]);
  };

  const currentSources: BookingSource[] = (
    localSettings.reservations?.bookingSources && localSettings.reservations.bookingSources.length > 0
      ? localSettings.reservations.bookingSources
      : DEFAULT_BOOKING_SOURCES
  );

  const saveBookingSources = async (sources: BookingSource[]): Promise<boolean> => {
    if (!canEdit) {
      toast.error('Permission denied: Modifying booking sources requires edit_settings permission.');
      return false;
    }
    return enqueueSettingsPatch([{ group: 'reservations', key: 'bookingSources', value: sources }]);
  };

  const handleAddBookingSource = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) {
      toast.error('Permission denied: Adding booking sources requires edit_settings permission.');
      return;
    }
    const trimmed = newSourceName.trim();
    if (!trimmed) return;
    const exists = currentSources.some(s => s.name.toLowerCase() === trimmed.toLowerCase());
    if (exists) {
      toast.error(`A booking source named "${trimmed}" already exists.`);
      return;
    }
    const newSource: BookingSource = {
      id: `source-${Date.now()}`,
      name: trimmed,
      isActive: true,
      isDefault: false,
      order: currentSources.length,
      createdAt: new Date().toISOString()
    };
    const updated = [...currentSources, newSource];
    const ok = await saveBookingSources(updated);
    if (ok) {
      setNewSourceName('');
      toast.success(`Booking source "${trimmed}" added.`);
    }
  };

  const handleToggleSourceActive = async (id: string) => {
    if (!canEdit) return;
    const updated = currentSources.map(s => {
      if (s.id === id) {
        return { ...s, isActive: !s.isActive };
      }
      return s;
    });
    await saveBookingSources(updated);
  };

  const handleSetDefaultSource = async (id: string) => {
    if (!canEdit) return;
    const updated = currentSources.map(s => ({
      ...s,
      isDefault: s.id === id,
      isActive: s.id === id ? true : s.isActive
    }));
    await enqueueSettingsPatch(
      [
        { group: 'reservations', key: 'bookingSources', value: updated },
        { group: 'reservations', key: 'defaultBookingSourceId', value: id },
      ],
      { toastMessage: 'Default booking source updated' }
    );
  };

  const handleReorderSource = async (index: number, direction: 'up' | 'down') => {
    if (!canEdit) return;
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= currentSources.length) return;
    const copy = [...currentSources];
    const temp = copy[index];
    copy[index] = copy[targetIndex];
    copy[targetIndex] = temp;
    const updated = copy.map((s, idx) => ({ ...s, order: idx }));
    await saveBookingSources(updated);
  };

  const handleSaveRenameSource = async (id: string) => {
    if (!canEdit) return;
    const trimmed = editingSourceName.trim();
    if (!trimmed) {
      setEditingSourceId(null);
      return;
    }
    const updated = currentSources.map(s => s.id === id ? { ...s, name: trimmed, updatedAt: new Date().toISOString() } : s);
    await saveBookingSources(updated);
    setEditingSourceId(null);
    setEditingSourceName('');
    toast.success('Booking source renamed');
  };

  const handleDeleteBookingSource = async (id: string, name: string) => {
    if (!canEdit) return;
    if (currentSources.length <= 1) {
      toast.error('At least one booking source must remain.');
      return;
    }
    const target = currentSources.find(s => s.id === id);
    if (target?.isDefault) {
      toast.error('Cannot delete the default booking source. Set another source as default first.');
      return;
    }
    const updated = currentSources.filter(s => s.id !== id).map((s, idx) => ({ ...s, order: idx }));
    await saveBookingSources(updated);
    toast.success(`Booking source "${name}" deleted.`);
  };

  const handleInputChange = (group: keyof HotelSettings, key: string, value: any) => {
    if (!canEdit) return;
    const next = mergeHotelSettings(settingsRef.current);
    if (!(next as any)[group]) (next as any)[group] = {};
    (next as any)[group][key] = value;
    settingsRef.current = next;
    dirtyKeysRef.current.add(`${String(group)}.${key}`);
    setLocalSettings(next);
    setHasChanges(true); // Inputs wait for manual save, blur, or Enter
  };

  const currentLoyaltyLevels: LoyaltyMembershipLevel[] = (
    localSettings.loyalty?.membershipLevels && localSettings.loyalty.membershipLevels.length > 0
      ? localSettings.loyalty.membershipLevels
      : DEFAULT_LOYALTY_LEVELS
  );

  const saveLoyaltyLevels = async (levels: LoyaltyMembershipLevel[]): Promise<boolean> => {
    if (!canEdit) {
      toast.error('Permission denied: Modifying loyalty policy requires edit_settings permission.');
      return false;
    }
    const sorted = [...levels].sort((a, b) => (a.minPoints || 0) - (b.minPoints || 0));
    return enqueueSettingsPatch([{ group: 'loyalty', key: 'membershipLevels', value: sorted }]);
  };

  const handleAddLoyaltyLevel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    const trimmedName = newLevelName.trim();
    const minPts = Math.max(0, Math.floor(Number(newLevelMinPoints) || 0));
    if (!trimmedName) {
      toast.error('Please enter a membership level name.');
      return;
    }
    if (currentLoyaltyLevels.some((l) => l.name.toLowerCase() === trimmedName.toLowerCase())) {
      toast.error(`A membership level named "${trimmedName}" already exists.`);
      return;
    }
    const benefits = newLevelBenefits
      .split(',')
      .map((b) => b.trim())
      .filter(Boolean);
    const nextLevel: LoyaltyMembershipLevel = {
      id: `tier-${Date.now()}`,
      name: trimmedName,
      minPoints: minPts,
      color: newLevelColor || '#f59e0b',
      benefits,
    };
    const ok = await saveLoyaltyLevels([...currentLoyaltyLevels, nextLevel]);
    if (ok) {
      setNewLevelName('');
      setNewLevelMinPoints('1000');
      setNewLevelBenefits('');
      toast.success(`Membership level "${trimmedName}" added.`);
    }
  };

  const handleSaveEditedLoyaltyLevel = async (levelId: string) => {
    if (!canEdit) return;
    const trimmedName = editingLevelDraft.name.trim();
    if (!trimmedName) {
      toast.error('Level name cannot be empty.');
      return;
    }
    const minPts = Math.max(0, Math.floor(Number(editingLevelDraft.minPoints) || 0));
    const benefits = editingLevelDraft.benefits
      .split(',')
      .map((b) => b.trim())
      .filter(Boolean);
    const updated = currentLoyaltyLevels.map((lvl) =>
      lvl.id === levelId
        ? { ...lvl, name: trimmedName, minPoints: minPts, color: editingLevelDraft.color || lvl.color, benefits }
        : lvl
    );
    const ok = await saveLoyaltyLevels(updated);
    if (ok) {
      setEditingLevelId(null);
      toast.success(`Membership level "${trimmedName}" updated.`);
    }
  };

  const handleDeleteLoyaltyLevel = async (levelId: string, name: string) => {
    if (!canEdit) return;
    if (currentLoyaltyLevels.length <= 1) {
      toast.error('At least one membership level must remain configured.');
      return;
    }
    const updated = currentLoyaltyLevels.filter((l) => l.id !== levelId);
    const ok = await saveLoyaltyLevels(updated);
    if (ok) {
      toast.success(`Membership level "${name}" removed.`);
    }
  };

  const handleInputBlur = (group: keyof HotelSettings, key: string) => {
    if (!canEdit) return;
    if (
      group === 'loyalty' &&
      (key === 'minimumRedemptionPoints' || key === 'maximumRedemptionPointsPerBooking')
    ) {
      const currentLoyalty = { ...(DEFAULT_SETTINGS_LOCAL.loyalty!), ...(settingsRef.current.loyalty || {}) };
      const rawMin = Math.floor(Number(currentLoyalty.minimumRedemptionPoints) || 0);
      const clampedMin = Math.min(5000, Math.max(100, rawMin || 100));
      const rawMax = Math.floor(Number(currentLoyalty.maximumRedemptionPointsPerBooking) || 0);
      const clampedMax = Math.max(clampedMin, Math.min(5000, rawMax > 0 ? rawMax : 5000));
      if (rawMin !== clampedMin || rawMax !== clampedMax) {
        void enqueueSettingsPatch([
          { group: 'loyalty', key: 'minimumRedemptionPoints', value: clampedMin },
          { group: 'loyalty', key: 'maximumRedemptionPointsPerBooking', value: clampedMax },
        ]);
        toast.info(
          `Redemption limits enforced within policy bounds: Min ${clampedMin.toLocaleString()} pts, Max ${clampedMax.toLocaleString()} pts per booking.`
        );
        return;
      }
    }
    const fullKey = `${String(group)}.${key}`;
    if (dirtyKeysRef.current.has(fullKey)) {
      const val = (settingsRef.current?.[group] as any)?.[key];
      void enqueueSettingsPatch([{ group, key, value: val }]);
    }
  };

  const tabs: { id: keyof HotelSettings; label: string; icon: any; color: string }[] = [
    { id: 'checkout', label: 'Checkout', icon: CreditCard, color: 'text-emerald-500' },
    { id: 'reservations', label: 'Reservations', icon: Calendar, color: 'text-blue-500' },
    { id: 'roomBlocking', label: 'Room Blocking', icon: Warehouse, color: 'text-amber-500' },
    { id: 'checkIn', label: 'Check-In', icon: CheckCircle2, color: 'text-teal-500' },
    { id: 'financial', label: 'Financial', icon: DollarSign, color: 'text-emerald-600' },
    { id: 'payments', icon: CreditCard, label: 'Payments', color: 'text-purple-500' },
    { id: 'guests', label: 'Guest Management', icon: UserCog, color: 'text-orange-500' },
    { id: 'loyalty', label: 'Loyalty & Rewards', icon: Award, color: 'text-amber-400' },
    { id: 'housekeeping', label: 'Housekeeping', icon: Warehouse, color: 'text-zinc-400' },
    { id: 'staff', label: 'Staff Perms', icon: Briefcase, color: 'text-indigo-500' },
    { id: 'auditLogs', label: 'Audit & Activity', icon: Activity, color: 'text-red-500' },
    { id: 'reporting', label: 'Reporting', icon: FileText, color: 'text-sky-500' },
    { id: 'notifications', label: 'Notifications', icon: Bell, color: 'text-yellow-500' },
    { id: 'security', label: 'Security', icon: ShieldCheck, color: 'text-rose-500' },
  ];

  const renderToggle = (
    group: keyof HotelSettings,
    key: string,
    label: string,
    description?: string,
    options?: { adminOnly?: boolean }
  ) => {
    const isEnabled = (localSettings?.[group] as any)?.[key] ?? (DEFAULT_SETTINGS_LOCAL?.[group] as any)?.[key] ?? false;
    const isToggleEditable = options?.adminOnly ? isAdmin : canEdit;
    return (
      <div className="flex items-start justify-between p-4 bg-zinc-950 border border-zinc-800 rounded-xl hover:bg-zinc-900/50 transition-colors">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <p className="text-sm font-semibold text-zinc-50">{label}</p>
            {options?.adminOnly && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/20 text-[10px] font-bold uppercase tracking-wider text-amber-400">
                <Lock size={10} /> Admin Only
              </span>
            )}
          </div>
          {description && <p className="text-xs text-zinc-500 max-w-md">{description}</p>}
        </div>
        <button
          onClick={() => handleToggle(group, key)}
          disabled={!isToggleEditable}
          title={options?.adminOnly && !isAdmin ? 'Only an Admin can change this setting' : undefined}
          className={cn(
            "relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none",
            isEnabled ? "bg-emerald-500" : "bg-zinc-800",
            !isToggleEditable && "opacity-40 cursor-not-allowed"
          )}
        >
          <span
            className={cn(
              "inline-block h-4 w-4 transform rounded-full bg-white transition-transform",
              isEnabled ? "translate-x-6" : "translate-x-1"
            )}
          />
        </button>
      </div>
    );
  };

  const renderInput = (
    group: keyof HotelSettings, 
    key: string, 
    label: string, 
    typeOrDesc: string = 'number', 
    description?: string
  ) => {
    let actualType = 'number';
    let actualDesc = description;

    if (typeOrDesc === 'number' || typeOrDesc === 'text') {
      actualType = typeOrDesc;
    } else if (!description) {
      actualDesc = typeOrDesc;
      actualType = 'number';
    }

    const rawVal = (localSettings?.[group] as any)?.[key] ?? (DEFAULT_SETTINGS_LOCAL?.[group] as any)?.[key];
    return (
      <div className="flex items-center justify-between p-4 bg-zinc-950 border border-zinc-800 rounded-xl">
        <div className="space-y-1">
          <p className="text-sm font-semibold text-zinc-50">{label}</p>
          {actualDesc && <p className="text-xs text-zinc-500 max-w-md">{actualDesc}</p>}
        </div>
        <input
          type={actualType}
          disabled={!canEdit}
          value={rawVal !== undefined && rawVal !== null ? rawVal : ''}
          onChange={(e) => handleInputChange(group, key, actualType === 'number' ? (parseFloat(e.target.value) || 0) : e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              (e.currentTarget as HTMLInputElement).blur();
            }
          }}
          onBlur={() => handleInputBlur(group, key)}
          className={cn(
            "bg-zinc-900 border border-zinc-700 rounded px-2 py-1 text-sm text-zinc-50 outline-none focus:border-emerald-500 w-24 text-right",
            !canEdit && "opacity-40 cursor-not-allowed"
          )}
        />
      </div>
    );
  };

  return (
    <div className="p-8 max-w-5xl mx-auto space-y-8">
      <header className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-3xl font-bold text-zinc-50 tracking-tight flex items-center gap-3">
              <ShieldCheck className="text-emerald-500" />
              Admin Controls
            </h1>
            {!canEdit && (
              <span className="px-2.5 py-1 bg-amber-500/10 border border-amber-500/20 text-amber-400 text-[11px] font-bold rounded-lg flex items-center gap-1.5 uppercase tracking-wider">
                <Lock size={12} /> Read-Only
              </span>
            )}
          </div>
          <p className="text-zinc-400">Configure operational rules and system-wide policies</p>
        </div>
        <button
          onClick={() => void flushDirtySettings()}
          disabled={isSaving || !canEdit}
          className="bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 px-6 py-2 rounded-lg font-black flex items-center gap-2 hover:bg-emerald-500/20 transition-all active:scale-95 disabled:opacity-40 disabled:scale-100 disabled:cursor-not-allowed"
        >
          <div className={cn("w-2 h-2 rounded-full", isSaving ? "bg-amber-500 animate-pulse" : hasChanges ? "bg-amber-400" : canEdit ? "bg-emerald-500" : "bg-zinc-500")} />
          {isSaving ? 'Syncing...' : hasChanges ? 'Save Pending Edits' : canEdit ? 'Settings Auto-Saved' : 'Read-Only'}
        </button>
      </header>

      <div className="grid grid-cols-1 md:grid-cols-4 gap-8">
        {/* Navigation */}
        <aside className="space-y-1">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={cn(
                "w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm font-medium transition-all group",
                activeTab === tab.id 
                  ? "bg-emerald-600/10 text-emerald-500 border border-emerald-500/20" 
                  : "text-zinc-500 hover:bg-zinc-900 hover:text-zinc-50 border border-transparent"
              )}
            >
              <tab.icon size={18} className={cn("transition-colors", activeTab === tab.id ? tab.color : "group-hover:text-zinc-400")} />
              {tab.label}
            </button>
          ))}
        </aside>

        {/* Content Area */}
        <main className="md:col-span-3 space-y-4">
          <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6 min-h-[500px]">
            {activeTab === 'checkout' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-emerald-500/10 rounded-lg">
                    <CreditCard className="text-emerald-500" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Checkout Rules</h3>
                    <p className="text-sm text-zinc-500">Control payment obligations and restrictions for exiting guests</p>
                  </div>
                </header>
                {renderToggle('checkout', 'allowBalanceOutstanding', 'Allow Checkout with Outstanding Balance', 'Permit guests to check out even if they still have unpaid charges.')}
                {renderToggle('checkout', 'preventOwingGuestCheckout', 'Strict Zero-Balance Checkout', 'Enforce settling all debts before the checkout process can complete.')}
                {renderToggle('checkout', 'requireApprovalForDebtCheckout', 'Require Approval for Debt Checkout', 'Manager code or approval required to proceed with outstanding balances.')}
                {renderToggle('checkout', 'autoMarkUnpaidAsDebt', 'Auto-mark Unpaid as Bad Debt', 'Automatically classify residual balances as uncollectible after checkout.')}
                {renderToggle('checkout', 'allowPartialPaymentCheckout', 'Allow Partial Payment Checkout', 'Enable guests to pay some but not all of the bill during checkout.')}
                {renderToggle('checkout', 'requireFullPaymentBeforeCheckout', 'Hard Pay-First Rule', 'Disable the checkout button until the ledger balance is zero.')}
                {renderToggle('checkout', 'allowPostpaidCheckout', 'Enable Postpaid Checkout', 'Special flag for contract guests or corporate accounts.')}
                {renderToggle('checkout', 'enableUnpaidWarningPopup', 'Unpaid Balance Alerts', 'Show a warning notification if checkout is attempted with a pending balance.')}
                {renderToggle('checkout', 'autoGenerateOutstandingInvoice', 'Auto-generate Outstanding Invoice', 'Automatically create and email an invoice for remaining debt.')}
                {renderInput('checkout', 'gracePeriod', 'Late Checkout Grace Period (Minutes)', 'number', 'The cushion period in minutes after standard checkout time before late fees apply (e.g. 15-30 minutes).')}
                {renderToggle('checkout', 'lockInvoicesAfterCheckout', 'Lock Invoices After Checkout', 'Invoices are locked for checked-out reservations. Manager override required to modify or void charges on departed folios.')}
              </div>
            )}

            {activeTab === 'reservations' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-blue-500/10 rounded-lg">
                    <Calendar className="text-blue-500" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Booking Logic</h3>
                    <p className="text-sm text-zinc-500">Configure how reservations are edited, cancelled, and managed</p>
                  </div>
                </header>
                {renderToggle('reservations', 'allowEditing', 'Enable Reservation Editing', 'Allow staff to modify stay dates, room types, or guest info.')}
                {renderToggle('reservations', 'allowCancellation', 'Allow Cancellations', 'Staff can void pending or confirmed bookings.')}
                {renderToggle('reservations', 'allowConfirmation', 'Enable Confirmation Flow', 'Require manual confirmation for incoming pending reservations.')}
                {renderToggle('reservations', 'allowNoShow', 'No-Show Attribution', 'Allow marking reservations as missed/no-show.')}
                {renderToggle('reservations', 'preventOverbooking', 'Strict Inventory Lock', 'Prevent booking a room if it would exceed total capacity for that category.')}
                {renderToggle('reservations', 'allowDoubleBookingOverride', 'Double Booking Pass-through', 'Allow admins to intentionally overlap bookings on the same room.')}
                {renderToggle('reservations', 'requireApprovalForEdits', 'Edits Require Approval', 'Manager must approve changes to existing confirmed reservations.')}
                {renderToggle('reservations', 'autoReleaseNoShow', 'Auto-release No-shows', 'Automatically free up blocked inventory for missed arrivals.')}
                {renderInput('reservations', 'autoCancelUnpaidTimeMinutes', 'Unpaid Auto-cancel Buffer (Mins)', 'Time after which an unpaid reservation is automatically cancelled.')}
                {renderToggle('reservations', 'allowWalkIn', 'Allow Walk-in Bookings', 'Enable instant same-day bookings via the front desk.')}
                {renderToggle(
                  'reservations',
                  'autoNightDeduction',
                  'Auto Night Deduction',
                  'Automatically charge room rate every night at midnight. Controlled exclusively by Admin.',
                  { adminOnly: true }
                )}

                {/* No-Show & Cancellation Financial Policy Controls (Single Source of Truth) */}
                <div className="pt-6 border-t border-zinc-800 space-y-4">
                  <header className="flex items-center gap-2">
                    <div className="p-2 bg-amber-500/10 rounded-lg text-amber-400">
                      <ShieldAlert size={18} />
                    </div>
                    <div>
                      <h4 className="text-base font-bold text-zinc-100">No-Show &amp; Cancellation Financial Policy</h4>
                      <p className="text-xs text-zinc-500">
                        Control whether No-Show or Cancelled reservations can incur explicit penalties. Changes apply forward-only and never retroactively modify historical reservations or posted ledger entries.
                      </p>
                    </div>
                  </header>

                  {/* No-Show Penalty Policy */}
                  <div className="p-4 bg-zinc-950/70 border border-zinc-800 rounded-xl space-y-3">
                    {renderToggle(
                      'reservations',
                      'enableNoShowPenalty',
                      'Enable No-Show Penalty',
                      'When disabled, No-Show reservations carry zero automatic financial liability. When enabled, only explicitly posted penalties count as guest debt.'
                    )}

                    <div className={cn(
                      "grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1 transition-opacity",
                      !(localSettings.reservations?.enableNoShowPenalty ?? false) && "opacity-50"
                    )}>
                      <div className="p-3.5 bg-zinc-950 border border-zinc-800 rounded-xl space-y-1.5">
                        <label className="text-xs font-semibold text-zinc-300 block">No-Show Penalty Type</label>
                        <select
                          disabled={!canEdit || !(localSettings.reservations?.enableNoShowPenalty ?? false)}
                          value={localSettings.reservations?.noShowPenaltyType || 'fixed'}
                          onChange={(e) => {
                            const nextType = e.target.value as 'fixed' | 'percentage';
                            const nextAmount =
                              nextType === 'percentage'
                                ? Math.min(100, Math.max(0, Number(settingsRef.current.reservations?.noShowPenaltyAmount ?? 0)))
                                : Math.max(0, Number(settingsRef.current.reservations?.noShowPenaltyAmount ?? 0));
                            void enqueueSettingsPatch([
                              { group: 'reservations', key: 'noShowPenaltyType', value: nextType },
                              { group: 'reservations', key: 'noShowPenaltyAmount', value: nextAmount },
                            ]);
                          }}
                          className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          <option value="fixed">Fixed Amount</option>
                          <option value="percentage">Percentage of Booking (%)</option>
                        </select>
                      </div>

                      <div className="p-3.5 bg-zinc-950 border border-zinc-800 rounded-xl space-y-1.5">
                        <label className="text-xs font-semibold text-zinc-300 block">
                          {(localSettings.reservations?.noShowPenaltyType || 'fixed') === 'percentage'
                            ? 'No-Show Penalty Percentage (%)'
                            : 'No-Show Penalty Amount'}
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={(localSettings.reservations?.noShowPenaltyType || 'fixed') === 'percentage' ? 100 : undefined}
                          step="any"
                          disabled={!canEdit || !(localSettings.reservations?.enableNoShowPenalty ?? false)}
                          value={localSettings.reservations?.noShowPenaltyAmount ?? 0}
                          onChange={(e) => {
                            const parsed = Math.max(0, Number(e.target.value) || 0);
                            const clamped = (localSettings.reservations?.noShowPenaltyType || 'fixed') === 'percentage'
                              ? Math.min(100, parsed)
                              : parsed;
                            handleInputChange('reservations', 'noShowPenaltyAmount', clamped);
                          }}
                          onBlur={() => handleInputBlur('reservations', 'noShowPenaltyAmount')}
                          className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Cancellation Fee Policy */}
                  <div className="p-4 bg-zinc-950/70 border border-zinc-800 rounded-xl space-y-3">
                    {renderToggle(
                      'reservations',
                      'enableCancellationFee',
                      'Enable Cancellation Fee',
                      'When disabled, Cancelled reservations carry zero automatic financial liability. When enabled, only explicitly posted cancellation fees count as guest debt.'
                    )}

                    <div className={cn(
                      "grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1 transition-opacity",
                      !(localSettings.reservations?.enableCancellationFee ?? false) && "opacity-50"
                    )}>
                      <div className="p-3.5 bg-zinc-950 border border-zinc-800 rounded-xl space-y-1.5">
                        <label className="text-xs font-semibold text-zinc-300 block">Cancellation Fee Type</label>
                        <select
                          disabled={!canEdit || !(localSettings.reservations?.enableCancellationFee ?? false)}
                          value={localSettings.reservations?.cancellationFeeType || 'fixed'}
                          onChange={(e) => {
                            const nextType = e.target.value as 'fixed' | 'percentage';
                            const nextAmount =
                              nextType === 'percentage'
                                ? Math.min(100, Math.max(0, Number(settingsRef.current.reservations?.cancellationFeeAmount ?? 0)))
                                : Math.max(0, Number(settingsRef.current.reservations?.cancellationFeeAmount ?? 0));
                            void enqueueSettingsPatch([
                              { group: 'reservations', key: 'cancellationFeeType', value: nextType },
                              { group: 'reservations', key: 'cancellationFeeAmount', value: nextAmount },
                            ]);
                          }}
                          className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          <option value="fixed">Fixed Amount</option>
                          <option value="percentage">Percentage of Booking (%)</option>
                        </select>
                      </div>

                      <div className="p-3.5 bg-zinc-950 border border-zinc-800 rounded-xl space-y-1.5">
                        <label className="text-xs font-semibold text-zinc-300 block">
                          {(localSettings.reservations?.cancellationFeeType || 'fixed') === 'percentage'
                            ? 'Cancellation Fee Percentage (%)'
                            : 'Cancellation Fee Amount'}
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={(localSettings.reservations?.cancellationFeeType || 'fixed') === 'percentage' ? 100 : undefined}
                          step="any"
                          disabled={!canEdit || !(localSettings.reservations?.enableCancellationFee ?? false)}
                          value={localSettings.reservations?.cancellationFeeAmount ?? 0}
                          onChange={(e) => {
                            const parsed = Math.max(0, Number(e.target.value) || 0);
                            const clamped = (localSettings.reservations?.cancellationFeeType || 'fixed') === 'percentage'
                              ? Math.min(100, parsed)
                              : parsed;
                            handleInputChange('reservations', 'cancellationFeeAmount', clamped);
                          }}
                          onBlur={() => handleInputBlur('reservations', 'cancellationFeeAmount')}
                          className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed"
                        />
                      </div>
                    </div>
                  </div>
                </div>

                {/* Dedicated Booking Sources Configuration */}
                <div className="pt-6 border-t border-zinc-800 space-y-4">
                  <header className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <div className="p-2 bg-blue-500/10 rounded-lg text-blue-400">
                        <Globe size={18} />
                      </div>
                      <div>
                        <h4 className="text-base font-bold text-zinc-100">Reservations → Booking Sources</h4>
                        <p className="text-xs text-zinc-500">
                          Configure dynamic acquisition channels for Front Desk and Check-in (Add, Edit, Disable, Reorder, Set Default)
                        </p>
                      </div>
                    </div>
                  </header>

                  {/* Add New Booking Source Form */}
                  <form onSubmit={handleAddBookingSource} className="flex gap-2">
                    <input
                      type="text"
                      placeholder="Add custom booking source (e.g. Corporate Partner, Booking.com, Airbnb)..."
                      value={newSourceName}
                      onChange={(e) => setNewSourceName(e.target.value)}
                      className="flex-1 bg-zinc-950 border border-zinc-800 rounded-xl px-4 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-blue-500 transition-colors"
                    />
                    <button
                      type="submit"
                      disabled={!newSourceName.trim() || isSaving}
                      className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-bold text-xs px-4 py-2 rounded-xl flex items-center gap-1.5 transition-all cursor-pointer"
                    >
                      <Plus size={16} />
                      Add Source
                    </button>
                  </form>

                  {/* Booking Sources List */}
                  <div className="space-y-2">
                    {currentSources.map((source, index) => {
                      const isDefault = !!source.isDefault || (!currentSources.some(s => s.isDefault) && index === 0);
                      const isEditing = editingSourceId === source.id;

                      return (
                        <div
                          key={source.id}
                          className={cn(
                            "flex items-center justify-between p-3.5 rounded-xl border transition-all",
                            source.isActive !== false
                              ? "bg-zinc-950 border-zinc-800 hover:border-zinc-700"
                              : "bg-zinc-950/40 border-zinc-900 opacity-60"
                          )}
                        >
                          <div className="flex items-center gap-3 flex-1 min-w-0 pr-4">
                            {/* Reorder Buttons */}
                            <div className="flex flex-col gap-0.5 shrink-0">
                              <button
                                type="button"
                                disabled={index === 0 || isSaving}
                                onClick={() => handleReorderSource(index, 'up')}
                                className="text-zinc-500 hover:text-zinc-200 disabled:opacity-20 p-0.5"
                                title="Move Up"
                              >
                                <ArrowUp size={12} />
                              </button>
                              <button
                                type="button"
                                disabled={index === currentSources.length - 1 || isSaving}
                                onClick={() => handleReorderSource(index, 'down')}
                                className="text-zinc-500 hover:text-zinc-200 disabled:opacity-20 p-0.5"
                                title="Move Down"
                              >
                                <ArrowDown size={12} />
                              </button>
                            </div>

                            {/* Source Name / Inline Edit */}
                            {isEditing ? (
                              <div className="flex items-center gap-2 flex-1 max-w-sm">
                                <input
                                  type="text"
                                  autoFocus
                                  value={editingSourceName}
                                  onChange={(e) => setEditingSourceName(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      handleSaveRenameSource(source.id);
                                    } else if (e.key === 'Escape') {
                                      setEditingSourceId(null);
                                    }
                                  }}
                                  className="w-full bg-zinc-900 border border-blue-500 rounded px-2.5 py-1 text-sm text-zinc-100 outline-none"
                                />
                                <button
                                  type="button"
                                  onClick={() => handleSaveRenameSource(source.id)}
                                  className="p-1.5 bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 rounded"
                                  title="Save Name"
                                >
                                  <Check size={14} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingSourceId(null)}
                                  className="p-1.5 bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded"
                                  title="Cancel"
                                >
                                  <X size={14} />
                                </button>
                              </div>
                            ) : (
                              <div className="flex items-center gap-2.5 truncate">
                                <span className={cn(
                                  "font-medium text-sm truncate",
                                  source.isActive !== false ? "text-zinc-200" : "text-zinc-500 line-through"
                                )}>
                                  {source.name}
                                </span>
                                {isDefault && (
                                  <span className="shrink-0 text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/20 flex items-center gap-1">
                                    <Star size={10} className="fill-amber-400 text-amber-400" /> Default
                                  </span>
                                )}
                                {!source.isActive && (
                                  <span className="shrink-0 text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-400 border border-zinc-700">
                                    Disabled
                                  </span>
                                )}
                              </div>
                            )}
                          </div>

                          {/* Action Controls */}
                          <div className="flex items-center gap-2 shrink-0">
                            {!isEditing && (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingSourceId(source.id);
                                  setEditingSourceName(source.name);
                                }}
                                className="p-1.5 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/80 rounded-lg transition-colors"
                                title="Rename Source"
                              >
                                <Edit2 size={14} />
                              </button>
                            )}

                            {!isDefault && (
                              <button
                                type="button"
                                onClick={() => handleSetDefaultSource(source.id)}
                                className="text-xs px-2.5 py-1 text-zinc-400 hover:text-amber-400 hover:bg-amber-500/10 rounded-lg transition-colors border border-transparent hover:border-amber-500/20"
                                title="Set as default selection for Front Desk"
                              >
                                Set Default
                              </button>
                            )}

                            {/* Active/Inactive Toggle */}
                            <button
                              type="button"
                              onClick={() => handleToggleSourceActive(source.id)}
                              className={cn(
                                "relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none",
                                source.isActive !== false ? "bg-emerald-500" : "bg-zinc-800"
                              )}
                              title={source.isActive !== false ? "Click to disable source" : "Click to reactivate source"}
                            >
                              <span
                                className={cn(
                                  "inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform",
                                  source.isActive !== false ? "translate-x-4" : "translate-x-0.5"
                                )}
                              />
                            </button>

                            {/* Delete Source */}
                            {!isDefault && currentSources.length > 1 && (
                              <button
                                type="button"
                                onClick={() => handleDeleteBookingSource(source.id, source.name)}
                                className="p-1.5 text-zinc-500 hover:text-red-400 hover:bg-red-500/10 rounded-lg transition-colors"
                                title="Delete booking source"
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'roomBlocking' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-amber-500/10 rounded-lg">
                    <Warehouse className="text-amber-500" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Room Blocking Settings</h3>
                    <p className="text-sm text-zinc-500">Manage maintenance, cleaning, and unavailability logic</p>
                  </div>
                </header>
                {renderToggle('roomBlocking', 'allowBlocking', 'Global Room Blocking', 'Enable the utility to take rooms out of service.')}
                {renderToggle('roomBlocking', 'allowUnblocking', 'Enable Unblocking', 'Allow staff to return rooms to active inventory.')}
                {renderToggle('roomBlocking', 'allowRecurringBlocks', 'Enable Recurring Blocks', 'Support daily or weekly maintenance schedules for specific rooms.')}
                {renderToggle('roomBlocking', 'allowMaintenanceBlocks', 'Allow Maintenance Categorization', 'Explicitly mark blocked rooms for repair/maintenance.')}
                {renderToggle('roomBlocking', 'allowHousekeepingBlocks', 'Allow Cleaning Blocks', 'Temporary blocks for deep cleaning tasks.')}
                {renderToggle('roomBlocking', 'allowPartialDayBlocks', 'Partial-day Blocking', 'Support blocking rooms for specific hours only.')}
                {renderToggle('roomBlocking', 'requireReasonForBlock', 'Mandatory Block Reason', 'Require staff to select a category or provide a note before blocking.')}
                {renderToggle('roomBlocking', 'preventBookingBlocked', 'Hard-lock Blocked Rooms', 'Remove blocked rooms entirely from the availability search results.')}
                {renderToggle('roomBlocking', 'autoExpireTempBlocks', 'Auto-expire Temporary Blocks', 'Blocks with end dates automatically lift at the set time.')}
                {renderInput('roomBlocking', 'maxBlockDuration', 'Maximum Block Duration (Days)', 'number', 'Maximum number of consecutive days a room can be placed in maintenance or out-of-order block (default: 30 days).')}
              </div>
            )}

            {activeTab === 'checkIn' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-teal-500/10 rounded-lg">
                    <CheckCircle2 className="text-teal-500" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Check-In Protocols</h3>
                    <p className="text-sm text-zinc-500">Rules for welcoming and registering guests</p>
                  </div>
                </header>
                {renderToggle('checkIn', 'allowEarlyCheckIn', 'Permit Early Check-In', 'Allow staff to check in guests before the default check-in time.')}
                {renderToggle('checkIn', 'requireRoomInspection', 'Room Clean Lock', 'Only allow check-in to rooms marked as "Clean".')}
                {renderToggle('checkIn', 'preventCheckInDirty', 'Strict Hygiene Check', 'Block check-in attempts to "Dirty" rooms.')}
                {renderToggle('checkIn', 'preventCheckInMaintenance', 'Block Maintenance Check-In', 'Prevent check-in attempts to "Maintenance" or out-of-service rooms.')}
                {renderToggle('checkIn', 'allowManualRoomOverride', 'Manual Room Assignment', 'Allow changing the assigned room during the check-in process.')}
                {renderToggle('checkIn', 'requirePaymentBeforeCheckIn', 'Pre-payment Requirement', 'Enforce a minimum or full payment before the guest record is activated.')}
                {renderToggle('checkIn', 'allowCheckInPendingBalance', 'Allow Pending Balance Check-In', 'Permit guests to check in with zero upfront payment.')}
              </div>
            )}

            {activeTab === 'financial' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-emerald-600/10 rounded-lg">
                    <DollarSign className="text-emerald-600" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Accounting Polices</h3>
                    <p className="text-sm text-zinc-500">Govern refunds, discounts, and ledger health</p>
                  </div>
                </header>
                {renderToggle('financial', 'allowRefunds', 'Enable Refund Processing', 'Allow the reversal of payments back to guests.')}
                {renderToggle('financial', 'requireApprovalForRefunds', 'Refunds Require Approval', 'Manager/Admin override required for all refund transactions.')}
                {renderToggle('financial', 'allowDiscounts', 'Enable Discount Engine', 'Support manual price adjustments on folios.')}
                <div className="p-4 bg-emerald-500/10 dark:bg-emerald-950/20 border border-emerald-500/25 dark:border-emerald-500/20 rounded-xl flex items-center justify-between">
                  <div className="space-y-0.5">
                    <p className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                      <Tag size={15} className="text-emerald-400" />
                      Promotions & Discount Codes Management
                    </p>
                    <p className="text-xs text-zinc-400">
                      Configure marketing discount codes, seasonal promotions, minimum-stay rules, and audit usage.
                    </p>
                  </div>
                  <Link
                    to="/promotions"
                    className="px-3.5 py-1.5 bg-emerald-500 hover:bg-emerald-600 text-black text-xs font-bold rounded-lg transition-all shadow-sm shrink-0"
                  >
                    Open Promotions
                  </Link>
                </div>
                {renderToggle('financial', 'requireApprovalForLargeDiscounts', 'Cap Discount Visibility', 'Require approval for discounts exceeding a set threshold.')}
                {renderInput('financial', 'largeDiscountThreshold', 'Large Discount Limit (%)', 'Percentage above which approval is mandated.')}
                {renderToggle('financial', 'allowManualLedgerAdjustments', 'Allow Ledger Write-Ins', 'Permit direct manual debits/credits to the guest ledger.')}
                {renderToggle('financial', 'allowExpenseManagement', 'Staff Expense Access', 'Allow roles with finance access to create petty cash or expense entries.')}
                {renderToggle('financial', 'allowFinancialReportViewing', 'Finance Report Access', 'Toggle visibility of the "Finance" module for relevant staff.')}
                {renderToggle('financial', 'allowExportingReports', 'Enable CSV/PDF Exports', 'Allow downloading financial data for external processing.')}
                {renderToggle('financial', 'allowInvoiceEditingAfterPayment', 'Allow Invoice Editing After Payment', 'Allow staff to modify invoices that have been fully paid. When disabled, modifying settled invoices requires manager override.')}
                {renderToggle('financial', 'lockInvoicesAfterCheckout', 'Lock Invoices After Checkout', 'Invoices are locked for checked-out reservations. Manager override required to modify or void items on departed folios.')}
              </div>
            )}

            {activeTab === 'payments' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-purple-500/10 rounded-lg">
                    <CreditCard className="text-purple-500" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Transaction Protocols</h3>
                    <p className="text-sm text-zinc-500">Manage how money moves in the system</p>
                  </div>
                </header>
                {renderToggle('payments', 'allowSplitPayments', 'Split Payment Support', 'Allow multiple payments of different amounts toward one folio.')}
                {renderToggle('payments', 'allowMultipleMethods', 'Mix & Match Methods', 'Permit combinations (e.g., Cash + Transfer) in a single session.')}
                {renderToggle('payments', 'allowOfflinePayments', 'Manual Offline Payments', 'Allow recording payments without real-time processor verification.')}
                {renderToggle('payments', 'requireTransactionReference', 'ID Requirement', 'Mandate a reference number for all card and transfer transactions.')}
                {renderToggle('payments', 'requirePaymentProofUpload', 'Evidence Uploads', 'Ask staff to upload receipts or screenshots for transfers.')}
                {renderToggle('payments', 'allowPaymentReversal', 'Payment Reversal Utility', 'Support undoing the last payment entry if errors occur.')}
                {renderToggle('payments', 'trackPaymentStaff', 'Payment Ownership Tracking', 'Always log the staff member who processed the payment.')}
                {renderToggle('payments', 'autoSendReceipts', 'Auto-E-Receipts', 'Automatically email PDF receipts to guests upon payment confirmation.')}
              </div>
            )}

            {activeTab === 'guests' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-orange-500/10 rounded-lg">
                    <UserCog className="text-orange-500" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">CRM & Profiles</h3>
                    <p className="text-sm text-zinc-500">Policy for guest data and communication</p>
                  </div>
                </header>
                {renderToggle('guests', 'allowProfileEditing', 'Enable Profile Updates', 'Allow staff to change guest phone, email, or preference tags.')}
                {renderToggle('guests', 'allowDeletion', 'Enable Guest Deletion', 'Allow removing guest records from the CRM (Danger Zone).')}
                {renderToggle('guests', 'allowBlacklisting', 'Blacklist Management', 'Enable flag for "Do Not Rent" (DNR) guests.')}
                {renderToggle('guests', 'allowLoyaltyEditing', 'Loyalty adjustments', 'Allow staff to manually edit stay counts or loyalty data.')}
                {renderToggle('guests', 'allowEmailCommunication', 'CRM Email Utility', 'Support sending manual messages via the guest card.')}
                {renderToggle('guests', 'allowHistoryViewing', 'Universal History Access', 'Allow visibility of past reservations across all staff roles.')}
                {renderToggle('guests', 'requireIdVerification', 'ID Attachment Lock', 'Block check-in if no ID document is linked to the profile.')}
                {renderToggle('guests', 'requirePhoneVerification', 'Valid Phone Requirement', 'Enforce phone number format validation.')}
              </div>
            )}

            {activeTab === 'housekeeping' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-zinc-500/10 rounded-lg">
                    <Warehouse className="text-zinc-400" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Cleaning Workflow</h3>
                    <p className="text-sm text-zinc-500">Synchronize floor status with reception</p>
                  </div>
                </header>
                {renderToggle('housekeeping', 'allowStatusUpdates', 'Mobile Status Updates', 'Allow staff to update room hygiene status from housekeeping module.')}
                {renderToggle('housekeeping', 'allowDirtyToCleanChanges', 'Enable Dirty-to-Clean Flow', 'Allow immediate flipping of room status after cleaning.')}
                {renderToggle('housekeeping', 'requireConfirmationForAvailability', 'Housekeeping Hand-off', 'Rooms stay "Inspected" and unavailable until reception accepts them.')}
                {renderToggle('housekeeping', 'preventOccupiedOverride', 'Occupied Room Shield', 'Prevent status changes on rooms marked as "Occupied" by Front Desk.')}
                {renderToggle('housekeeping', 'autoSyncStatusAfterCheckout', 'Sync on Checkout', 'Automatically flip rooms to "Dirty" exactly when checkout occurs.')}
              </div>
            )}

            {activeTab === 'staff' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-indigo-500/10 rounded-lg">
                    <Briefcase className="text-indigo-500" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Role & Hierarchy</h3>
                    <p className="text-sm text-zinc-500">Advanced staff access management</p>
                  </div>
                </header>
                {renderToggle('staff', 'allowActivityTracking', 'Full Activity Logging', 'Log every page visit and data read in the staff audit trail.')}
                {renderToggle('staff', 'allowSessionMonitoring', 'Monitor Active Sessions', 'Allow admins to see who is currently logged in and from where.')}
                {renderToggle('staff', 'restrictByDepartment', 'Department Silos', 'Restrict staff visibility to only their assigned modules (e.g. F&B only sees F&B).')}
                {renderToggle('staff', 'enableRoleInheritance', 'Grant Inherited Permissions', 'Enable custom roles to inherit base capabilities from standard roles.')}
              </div>
            )}

            {activeTab === 'auditLogs' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-red-500/10 rounded-lg">
                    <Activity className="text-red-500" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Trail & Compliance</h3>
                    <p className="text-sm text-zinc-500">Log retention and tracking rules</p>
                  </div>
                </header>
                {renderToggle('auditLogs', 'enableFullLogging', 'Global Audit Trail', 'Enable comprehensive system logging for all write operations.')}
                {renderToggle('auditLogs', 'trackReservations', 'Capture Booking Changes', 'Log every date, rate, or status change on reservations.')}
                {renderToggle('auditLogs', 'trackPayments', 'Audit Ledger Activity', 'Detailed logging for payment processing and reversals.')}
                {renderToggle('auditLogs', 'trackRoomChanges', 'Monitor Room Operations', 'Trail for status flips, blockers, and maintenance flags.')}
                {renderToggle('auditLogs', 'trackAuthEvents', 'Auth Monitoring', 'Log every login, logout, and password change attempt.')}
                {renderToggle('auditLogs', 'trackDeletions', 'Deletion Surveillance', 'Zero-tolerance logging for all deleted records.')}
                {renderToggle('auditLogs', 'restrictLogVisibility', 'Admin-only Logs', 'Only "hotelAdmin" and specified roles can view audit trails.')}
              </div>
            )}

            {activeTab === 'reporting' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-sky-500/10 rounded-lg">
                    <FileText className="text-sky-500" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Data & Analytics</h3>
                    <p className="text-sm text-zinc-500">Configure report visibility and exports</p>
                  </div>
                </header>
                {renderToggle('reporting', 'allowExports', 'Universal Data Export', 'Allow CSV/PDF downloads across all reporting categories.')}
                {renderToggle('reporting', 'allowScheduledReports', 'Automated Email Reports', 'Enable system to send daily/weekly digests to admins.')}
                {renderToggle('reporting', 'allowFiltering', 'Advanced Query Filters', 'Enable deep filtering on date, staff, and category in reports.')}
                {renderToggle('reporting', 'allowRevenueAnalytics', 'Revenue Visualization', 'Enable RevPAR, ADR, and Occupancy trend charts.')}
                {renderToggle('reporting', 'allowOccupancyAnalytics', 'Occupancy Heatmaps', 'Show room-level utilization analytics.')}
                {renderToggle('reporting', 'restrictSensitiveReports', 'Financial Sensitivity', 'Block revenue reports from being visible to non-management staff.')}
              </div>
            )}

            {activeTab === 'notifications' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-yellow-500/10 rounded-lg">
                    <Bell className="text-yellow-500" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">System Alerts</h3>
                    <p className="text-sm text-zinc-500">Manage real-time push and email notifications</p>
                  </div>
                </header>
                {renderToggle('notifications', 'sendReservationAlerts', 'New Booking Alerts', 'Notify staff/admin when a new reservation is created.')}
                {renderToggle('notifications', 'sendPaymentAlerts', 'Payment Confirmation Alerts', 'Instant push notification for confirmed payments.')}
                {renderToggle('notifications', 'sendNoShowAlerts', 'No-Show Notifications', 'Alert when arrivals are overdue.')}
                {renderToggle('notifications', 'sendMaintenanceAlerts', 'Technical Issue Alerts', 'Notify maintenance when a new issue is reported.')}
                {renderToggle('notifications', 'sendOverduePaymentAlerts', 'Collection Alerts', 'Daily alert for folios with aging debt.')}
                {renderToggle('notifications', 'sendRoomStatusAlerts', 'Cleaning Status Updates', 'Notify Front Desk when housekeeping completes a room.')}
                {renderToggle('notifications', 'enableEmail', 'Email Bridge', 'Forward critical alerts to admin email address.')}
                {renderToggle('notifications', 'enableSms', 'SMS Integration', 'Enable Short Message Service for emergency alerts (Requires config).')}
                {((localSettings?.notifications as any)?.enableSms ?? false) && (
                  <div className="flex items-start gap-2.5 p-3.5 bg-amber-500/5 border border-amber-500/20 rounded-xl text-xs text-amber-300/90">
                    <Info size={15} className="shrink-0 mt-0.5 text-amber-400" />
                    <span>No external SMS gateway configured yet — alerts continue via Email &amp; In-App Push.</span>
                  </div>
                )}
                <div className="h-px bg-zinc-800 my-4" />
                {renderToggle('notifications', 'enableLowBalanceAlerts', 'Enable Low Balance Alerts', 'Trigger real-time credit warnings whenever a corporate account available credit dips.')}
                {renderToggle('notifications', 'lowBalanceAlertMinorDips', 'Alert on Every Minor Dip', 'If enabled, triggers alerts on every minor debt increase. If disabled, alerts only trigger when available credit breaches the major threshold limit.')}
                
                {((localSettings?.notifications as any)?.enableLowBalanceAlerts ?? true) && (
                  <div className="p-4 bg-zinc-950 border border-zinc-800 rounded-xl space-y-3">
                    <div>
                      <p className="text-sm font-semibold text-zinc-50">Notify Specific Finance Roles</p>
                      <p className="text-xs text-zinc-500">Only users with the selected roles will receive low balance toast alerts.</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {[
                        { id: 'hotelAdmin', label: 'Admin (Full Access)' },
                        { id: 'manager', label: 'Manager' },
                        { id: 'accountant', label: 'Accountant' },
                        { id: 'frontDesk', label: 'Front Desk' },
                        { id: 'housekeeper', label: 'Housekeeper' },
                        { id: 'maintenance', label: 'Maintenance' },
                      ].map((role) => {
                        const activeRoles = (localSettings?.notifications as any)?.lowBalanceAlertRoles ?? ['hotelAdmin', 'manager', 'accountant'];
                        const isChecked = activeRoles.includes(role.id);
                        return (
                          <button
                            key={role.id}
                            type="button"
                            onClick={() => {
                              const currentRoles = (settingsRef.current?.notifications as any)?.lowBalanceAlertRoles ?? ['hotelAdmin', 'manager', 'accountant'];
                              const currentlyChecked = currentRoles.includes(role.id);
                              const updatedRoles = currentlyChecked
                                ? currentRoles.filter((r: string) => r !== role.id)
                                : [...currentRoles, role.id];
                              void enqueueSettingsPatch([
                                { group: 'notifications', key: 'lowBalanceAlertRoles', value: updatedRoles },
                              ]);
                            }}
                            className={cn(
                              "px-3 py-1.5 rounded-lg text-xs font-bold uppercase transition-all border",
                              isChecked
                                ? "bg-emerald-500/10 text-emerald-500 border-emerald-500/30 font-black"
                                : "bg-zinc-900 text-zinc-500 border-zinc-800 hover:text-zinc-300"
                            )}
                          >
                            {role.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="h-px bg-zinc-800 my-4" />
                <div className="flex items-center gap-2 mb-2">
                  <TrendingUp className="text-amber-500" size={18} />
                  <h4 className="text-sm font-bold text-zinc-100">Daily Revenue Target & Deficit Alerts</h4>
                </div>
                {renderToggle('notifications', 'enableDailyRevenueAlert', 'Daily Revenue Deficit Alerts', 'Trigger proactive alerts on the Dashboard when today\'s collected revenue falls below your minimum target threshold.')}
                {renderInput('notifications', 'dailyRevenueThreshold', `Daily Revenue Target Threshold (${hotel?.defaultCurrency || 'NGN'})`, 'Minimum expected revenue per day. When daily collections are below this amount, a proactive alert and shortfall indicator will be highlighted on the Dashboard.')}
              </div>
            )}

            {activeTab === 'loyalty' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-amber-500/10 rounded-lg">
                    <Award className="text-amber-400" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Guest Loyalty &amp; Rewards Policy</h3>
                    <p className="text-sm text-zinc-500">
                      Configure independent guest loyalty rules, point values, expiry, email alerts, and membership tiers
                    </p>
                  </div>
                </header>

                {renderToggle(
                  'loyalty',
                  'enabled',
                  'Enable Guest Loyalty Programme',
                  'Master switch for the hotel loyalty programme. Disabled by default; disabling preserves all historical records read-only.'
                )}
                {renderToggle(
                  'loyalty',
                  'allowManualAllocation',
                  'Allow Manual Points Allocation',
                  'Permit authorized administrators to manually award, deduct, or post corrective adjustments for existing guests.'
                )}
                {renderToggle(
                  'loyalty',
                  'enableAutoEarning',
                  'Enable Automatic Points Earning',
                  'Allow completed (checked-out) and fully settled stays to earn points automatically. No-Show, Cancelled, and unpaid stays are always excluded.'
                )}
                {renderToggle(
                  'loyalty',
                  'enableRedemption',
                  'Enable Points Redemption',
                  'Allow authorized administrators to redeem available guest loyalty points within configured min/max limits.'
                )}
                {renderToggle(
                  'loyalty',
                  'notifyGuestsByEmail',
                  'Send Branded Guest Loyalty Emails',
                  'Automatically notify guests via the existing hotel email service when points are awarded, deducted, redeemed, upgraded, or approaching expiry.'
                )}

                <div className="h-px bg-zinc-800 my-4" />
                <h4 className="text-sm font-bold text-zinc-100">Earning &amp; Redemption Rates</h4>

                {renderInput(
                  'loyalty',
                  'earningRatePoints',
                  'Points Earned per Spend Unit',
                  'Number of loyalty points awarded for each spend unit defined below (e.g. 1 point per 1,000).'
                )}
                {renderInput(
                  'loyalty',
                  'earningRateAmount',
                  `Qualifying Spend Unit (${hotel?.defaultCurrency || 'NGN'})`,
                  'Settled stay spend amount required to earn the configured points above.'
                )}
                {renderInput(
                  'loyalty',
                  'redemptionPointValue',
                  `Monetary Value per Point (${hotel?.defaultCurrency || 'NGN'})`,
                  'Currency value represented by 1 redeemed loyalty point.'
                )}
                {renderInput(
                  'loyalty',
                  'minimumRedemptionPoints',
                  'Minimum Points Required for Redemption',
                  'Guests must redeem at least this many points per transaction (enforced minimum: 100 points).'
                )}
                {renderInput(
                  'loyalty',
                  'maximumRedemptionPointsPerBooking',
                  'Maximum Redeemable Points per Booking',
                  'Cumulative upper limit per booking across redemptions (enforced maximum: 5,000 points per booking).'
                )}

                <div className="h-px bg-zinc-800 my-4" />
                <h4 className="text-sm font-bold text-zinc-100">Points Expiry Rules</h4>

                {renderToggle(
                  'loyalty',
                  'pointsExpiryEnabled',
                  'Enable Points Expiry',
                  'Assign an automatic expiry date to newly awarded loyalty points.'
                )}
                {renderInput(
                  'loyalty',
                  'pointsExpiryDays',
                  'Default Points Validity (Days)',
                  'Number of days before newly awarded points expire (when expiry is enabled).'
                )}
                {renderInput(
                  'loyalty',
                  'expiryReminderDays',
                  'Expiry Reminder Window (Days)',
                  'Flag points approaching expiry within this many days so reminder emails can be sent.'
                )}

                <div className="h-px bg-zinc-800 my-4" />
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-bold text-zinc-100">Membership Levels (Dynamic Tiers)</h4>
                      <p className="text-xs text-zinc-500">
                        Guests are dynamically assigned to the highest level whose lifetime points threshold they meet.
                      </p>
                    </div>
                    {canEdit && (
                      <button
                        type="button"
                        onClick={() => saveLoyaltyLevels([...DEFAULT_LOYALTY_LEVELS])}
                        className="text-[11px] font-bold text-zinc-400 hover:text-zinc-200 px-2.5 py-1 rounded-lg bg-zinc-950 border border-zinc-800"
                      >
                        Reset Defaults
                      </button>
                    )}
                  </div>

                  <div className="space-y-2">
                    {[...currentLoyaltyLevels]
                      .sort((a, b) => (a.minPoints || 0) - (b.minPoints || 0))
                      .map((level) => {
                        const isEditing = editingLevelId === level.id;
                        return (
                          <div
                            key={level.id}
                            className="p-3.5 bg-zinc-950 border border-zinc-800 rounded-xl space-y-2.5"
                          >
                            {isEditing ? (
                              <div className="space-y-2.5">
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                  <input
                                    type="text"
                                    value={editingLevelDraft.name}
                                    onChange={(e) =>
                                      setEditingLevelDraft((d) => ({ ...d, name: e.target.value }))
                                    }
                                    placeholder="Level Name"
                                    className="bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-1.5 text-xs text-zinc-100"
                                  />
                                  <input
                                    type="number"
                                    min={0}
                                    value={editingLevelDraft.minPoints}
                                    onChange={(e) =>
                                      setEditingLevelDraft((d) => ({ ...d, minPoints: e.target.value }))
                                    }
                                    placeholder="Min Points"
                                    className="bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-1.5 text-xs font-mono text-zinc-100"
                                  />
                                  <div className="flex items-center gap-2">
                                    <input
                                      type="color"
                                      value={editingLevelDraft.color}
                                      onChange={(e) =>
                                        setEditingLevelDraft((d) => ({ ...d, color: e.target.value }))
                                      }
                                      className="h-8 w-10 rounded bg-zinc-900 border border-zinc-700 cursor-pointer"
                                    />
                                    <span className="text-[10px] text-zinc-400 font-mono">
                                      {editingLevelDraft.color}
                                    </span>
                                  </div>
                                </div>
                                <input
                                  type="text"
                                  value={editingLevelDraft.benefits}
                                  onChange={(e) =>
                                    setEditingLevelDraft((d) => ({ ...d, benefits: e.target.value }))
                                  }
                                  placeholder="Benefits (comma separated, e.g. Late checkout, Welcome drink)"
                                  className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-1.5 text-xs text-zinc-100"
                                />
                                <div className="flex justify-end gap-2">
                                  <button
                                    type="button"
                                    onClick={() => setEditingLevelId(null)}
                                    className="px-3 py-1 rounded-lg bg-zinc-800 text-zinc-300 text-xs font-bold"
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleSaveEditedLoyaltyLevel(level.id)}
                                    className="px-3 py-1 rounded-lg bg-emerald-500 text-black text-xs font-bold flex items-center gap-1"
                                  >
                                    <Check size={12} /> Save Level
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex items-start justify-between gap-3">
                                <div className="space-y-1">
                                  <div className="flex items-center gap-2">
                                    <span
                                      className="w-2.5 h-2.5 rounded-full inline-block"
                                      style={{ backgroundColor: level.color || '#f59e0b' }}
                                    />
                                    <span className="text-sm font-bold text-zinc-100">{level.name}</span>
                                    <span className="text-[11px] font-mono text-amber-400 bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 rounded">
                                      {Number(level.minPoints || 0).toLocaleString()}+ pts
                                    </span>
                                  </div>
                                  {level.benefits && level.benefits.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                                      {level.benefits.map((b, i) => (
                                        <span
                                          key={i}
                                          className="text-[10px] text-zinc-400 bg-zinc-900 border border-zinc-800 px-2 py-0.5 rounded"
                                        >
                                          {b}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                                {canEdit && (
                                  <div className="flex items-center gap-1.5 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingLevelId(level.id);
                                        setEditingLevelDraft({
                                          name: level.name,
                                          minPoints: String(level.minPoints || 0),
                                          color: level.color || '#f59e0b',
                                          benefits: (level.benefits || []).join(', '),
                                        });
                                      }}
                                      className="p-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-100"
                                      title="Edit membership level"
                                    >
                                      <Edit2 size={13} />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleDeleteLoyaltyLevel(level.id, level.name)}
                                      className="p-1.5 rounded-lg bg-zinc-900 hover:bg-rose-500/15 text-zinc-400 hover:text-rose-400"
                                      title="Delete membership level"
                                    >
                                      <Trash2 size={13} />
                                    </button>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                  </div>

                  {canEdit && (
                    <form
                      onSubmit={handleAddLoyaltyLevel}
                      className="p-4 bg-zinc-950/70 border border-dashed border-zinc-800 rounded-xl space-y-3"
                    >
                      <div className="text-xs font-bold text-zinc-300 flex items-center gap-1.5">
                        <Plus size={14} className="text-amber-400" /> Add Custom Membership Level
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        <input
                          type="text"
                          value={newLevelName}
                          onChange={(e) => setNewLevelName(e.target.value)}
                          placeholder="Tier name (e.g. Diamond)"
                          className="bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500"
                        />
                        <input
                          type="number"
                          min={0}
                          value={newLevelMinPoints}
                          onChange={(e) => setNewLevelMinPoints(e.target.value)}
                          placeholder="Min lifetime points"
                          className="bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs font-mono text-zinc-100"
                        />
                        <div className="flex items-center gap-2">
                          <input
                            type="color"
                            value={newLevelColor}
                            onChange={(e) => setNewLevelColor(e.target.value)}
                            className="h-9 w-11 rounded bg-zinc-900 border border-zinc-700 cursor-pointer"
                          />
                          <input
                            type="text"
                            value={newLevelBenefits}
                            onChange={(e) => setNewLevelBenefits(e.target.value)}
                            placeholder="Benefits (comma separated)"
                            className="flex-1 bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500"
                          />
                        </div>
                      </div>
                      <div className="flex justify-end">
                        <button
                          type="submit"
                          className="px-4 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold flex items-center gap-1.5"
                        >
                          <Plus size={13} /> Add Level
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'security' && (
              <div className="space-y-4">
                <header className="mb-6 flex items-center gap-3">
                  <div className="p-2 bg-rose-500/10 rounded-lg">
                    <ShieldCheck className="text-rose-500" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-zinc-50">Hardened Security</h3>
                    <p className="text-sm text-zinc-500">Global account and session protection</p>
                  </div>
                </header>
                {renderToggle('security', 'require2FAForAdmins', 'Enforce MFA for Admins', 'Require multi-factor authentication for all "hotelAdmin" logins.')}
                {renderInput('security', 'forcePasswordResetDays', 'Password Expiry (Days)', 'Forced rotation interval. Set to 0 to disable.')}
                {renderInput('security', 'sessionTimeoutMinutes', 'Auto-Logout Buffer (Mins)', 'Idle time after which the active session is terminated.')}
                {renderToggle('security', 'enableIpTracking', 'IP & Device Logging', 'Log and display login location data in activity logs.')}
                {renderToggle('security', 'restrictMultipleLogins', 'Block Simultaneous Logins', 'Force logout of previous session when a new one starts.')}
                {renderInput('security', 'lockAccountAfterFailedAttempts', 'Max Lockout Threshold', 'Failed logins before account is suspended.')}
                {renderToggle('security', 'requireApprovalForSensitiveActions', 'Consent for High-Risk Actions', 'Require a second admin to confirm deletions or large reversals.')}
              </div>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
