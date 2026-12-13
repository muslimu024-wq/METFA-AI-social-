import { UserProfile, PostingIdentity, ProfilePrivacy, PostAudience } from '../types/community';
import { safeSetItem, safeGetItem, safeRemoveItem } from '../utils/storageUtils';
import {
  normalizeProfilePrivacy,
  normalizeDefaultPostAudience,
} from '../utils/privacyPolicy';
import {
  supabase,
  isSupabaseConfigured,
  SupabaseProfileRow,
  mapSupabaseRowToUserProfile
} from './supabaseClient';
import type { Session, User } from '@supabase/supabase-js';

export interface AuthUser {
  id: string; // Supabase user UUID (or guest id)
  metfaId: string; // Unified Metfa ID (e.g. MID-7482-ABCD)
  name: string;
  username: string; // @username
  authType: 'gmail' | 'phone' | 'email' | 'guest';
  phoneOrEmail: string;
  avatar: string;
  sessionToken: string;
  tokenExpiry: number;
  createdAt: string;
  isVerified?: boolean;
}

const SSO_SESSION_KEY = 'metfa_sso_session_v1';
const AUTH_USER_KEY = 'metfa_auth_user_v2';
const USER_PROFILE_KEY = 'metfa_user_profile_v2';
const ACTIVE_IDENTITY_KEY = 'metfa_active_identity_v1';

export const GUEST_AVATAR =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2394a3b8' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2'/%3E%3Ccircle cx='12' cy='7' r='4'/%3E%3C/svg%3E";

/**
 * Curated list of clean, neutral default avatars
 */
export const DEFAULT_AVATARS: string[] = [
  GUEST_AVATAR,
];

/**
 * Returns the application's clean neutral default avatar UI
 * without invoking fake people photos or external cartoon bot APIs.
 */
export const getDefaultAvatar = (_seed?: string): string => {
  return GUEST_AVATAR;
};

/**
 * Sanitizes avatar URL to ensure user-uploaded images/photos are preserved,
 * while eliminating legacy dummy fake person photos and cartoon bot endpoints.
 */
export const sanitizeAvatarUrl = (avatar?: string | null, seed?: string): string => {
  if (!avatar || typeof avatar !== 'string') return getDefaultAvatar(seed);
  const trimmed = avatar.trim();
  if (
    !trimmed ||
    trimmed.includes('dicebear.com') ||
    trimmed.includes('api.dicebear') ||
    trimmed.toLowerCase().includes('bottts') ||
    trimmed === 'undefined' ||
    trimmed === 'null' ||
    trimmed.includes('images.unsplash.com') // purge legacy fake person demo photos
  ) {
    return getDefaultAvatar(seed);
  }
  return trimmed;
};

/**
 * Generates an automatic unique username (e.g. creator_1234)
 */
export const generateUniqueUsername = (input: string): string => {
  const clean = input
    .toLowerCase()
    .replace(/@.*$/, '')
    .replace(/[^a-z0-9]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  const prefix = clean.length > 2 ? clean.slice(0, 12) : 'creator';
  const randomSuffix = Math.floor(1000 + Math.random() * 9000);
  return `${prefix}_${randomSuffix}`;
};

/**
 * Generates a Unified Metfa ID (e.g. MID-8842-K92A)
 */
export const generateUnifiedMetfaId = (seed?: string): string => {
  const timestampSuffix = seed ? seed.slice(0, 4).toUpperCase() : Date.now().toString(36).slice(-4).toUpperCase();
  const randomHex = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `MID-${timestampSuffix}-${randomHex}`;
};

// Default clean unauthenticated visitor state (no fake user identity)
export const GUEST_USER: AuthUser = {
  id: '',
  metfaId: '',
  name: 'Visitor',
  username: '',
  authType: 'guest',
  phoneOrEmail: '',
  avatar: GUEST_AVATAR,
  sessionToken: '',
  tokenExpiry: 0,
  createdAt: '',
  isVerified: false,
};

export const GUEST_PROFILE: UserProfile = {
  id: '',
  name: 'Visitor',
  username: '',
  avatar: GUEST_AVATAR,
  bio: '',
  location: '',
  website: '',
  isVerified: false,
  joinDate: '',
  profilePrivacy: 'public',
  defaultPostAudience: 'public',
  stats: {
    postsCount: 0,
    followersCount: 0,
    followingCount: 0,
    totalLikes: 0,
    reelsCount: 0,
  },
};

/**
 * Reset authentication and profile cache keys safely
 */
export const clearStaleAuthCache = (): void => {
  safeRemoveItem(SSO_SESSION_KEY);
  safeRemoveItem(AUTH_USER_KEY);
  safeRemoveItem(USER_PROFILE_KEY);
  safeRemoveItem(ACTIVE_IDENTITY_KEY);
};

/**
 * Complete user-scoped cache purge on logout and account switches.
 * Eliminates cross-account Follow, Privacy, Owned-Post, Saved, Feed, Reel, and Attribution leakage.
 */
export const clearAllUserScopedCaches = (): void => {
  clearStaleAuthCache();
  const keysToClear = [
    'metfa_followed_users',
    'metfa_follow_requests_v1',
    'metfa_my_owned_post_ids',
    'metfa_community_posts_v2',
    'metfa_reels_v1',
    'metfa_saved_posts_ids_v2',
    'metfa_saved_reels_ids_v2',
    'metfa_notifications_v2',
    'metfa_social_pages_v1',
    'metfa_social_groups_v1',
  ];
  for (const key of keysToClear) {
    safeRemoveItem(key);
  }

  if (typeof window !== 'undefined') {
    try {
      const dynamicKeys: string[] = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k && (k.startsWith('metfa_my_owned_post_ids:') || k.startsWith('metfa_follow_requests_'))) {
          dynamicKeys.push(k);
        }
      }
      dynamicKeys.forEach((k) => window.localStorage.removeItem(k));
    } catch {}

    try {
      window.sessionStorage.removeItem('metfa_follow_attribution_history_v1');
    } catch {}

    try {
      if (window.indexedDB) {
        const req = window.indexedDB.open('metfa_community_posts_db', 1);
        req.onsuccess = () => {
          try {
            const db = req.result;
            if (db.objectStoreNames.contains('posts')) {
              const tx = db.transaction('posts', 'readwrite');
              tx.objectStore('posts').clear();
            }
          } catch {}
        };
      }
    } catch {}

    window.dispatchEvent(
      new CustomEvent('metfa_following_updated', { detail: { followedUsers: [], isFollowing: false } })
    );
    window.dispatchEvent(new CustomEvent('metfa_follow_requests_updated', { detail: { pendingTargetIds: [] } }));
    window.dispatchEvent(new CustomEvent('metfa_posts_updated', { detail: [] }));
    window.dispatchEvent(new CustomEvent('metfa_reels_updated', { detail: [] }));
    window.dispatchEvent(new CustomEvent('metfa_saved_items_updated', { detail: { type: 'posts', ids: [] } }));
    window.dispatchEvent(new CustomEvent('metfa_saved_items_updated', { detail: { type: 'reels', ids: [] } }));
    window.dispatchEvent(new CustomEvent('metfa_notifications_updated', { detail: [] }));
  }
};

/**
 * Retrieve current active cached SSO user.
 * Note: When Supabase is configured, LocalStorage is NEVER the source of truth for authentication.
 * The authoritative identity is determined exclusively by the active Supabase session.
 */
export const getActiveSSOUser = (): AuthUser => {
  if (isSupabaseConfigured()) {
    return GUEST_USER;
  }
  try {
    const raw = safeGetItem(AUTH_USER_KEY);
    if (raw) {
      const data = JSON.parse(raw);
      if (data && data.id && data.username && data.authType !== 'guest') {
        if (!data.metfaId) data.metfaId = generateUnifiedMetfaId();
        data.avatar = sanitizeAvatarUrl(data.avatar, data.username || data.name);
        data.isVerified = data.isVerified === true;
        return data;
      }
    }
  } catch (err) {
    console.error('Error loading active SSO user:', err);
  }
  return GUEST_USER;
};

/**
 * Persists user session across storage keys and dispatches update events
 * maintaining strict bidirectional consistency for identity, avatar, and profile fields.
 */
export const persistSSOSession = (user: AuthUser, profileOverride?: UserProfile): void => {
  // Determine normalized avatar, giving precedence to explicit user upload or profile override
  const resolvedAvatar = sanitizeAvatarUrl(
    profileOverride?.avatar || user.avatar,
    user.username || user.name
  );

  const resolvedName = (profileOverride?.name || user.name || 'Metfa Creator').trim();
  const resolvedUsername = (profileOverride?.username || user.username || 'creator').trim().replace(/^@/, '');
  const resolvedIsVerified = (profileOverride?.isVerified ?? user.isVerified) === true;

  const normalizedUser: AuthUser = {
    ...user,
    name: resolvedName,
    username: resolvedUsername,
    avatar: resolvedAvatar,
    isVerified: resolvedIsVerified,
  };

  safeSetItem(AUTH_USER_KEY, JSON.stringify(normalizedUser));
  if (normalizedUser.sessionToken) {
    safeSetItem(SSO_SESSION_KEY, normalizedUser.sessionToken);
  }

  // Synchronize UserProfile
  let updatedProfile: UserProfile;
  if (profileOverride) {
    // When profileOverride is provided: USE profileOverride as the profile source.
    updatedProfile = {
      ...profileOverride,
      id: normalizedUser.id,
      name: resolvedName,
      username: resolvedUsername,
      avatar: resolvedAvatar,
      isVerified: resolvedIsVerified,
    };
  } else {
    // When no profileOverride is provided:
    // Only reuse cached profile if cachedProfile.id === normalizedUser.id
    let cachedProfile: UserProfile | null = null;
    try {
      const rawProfile = safeGetItem(USER_PROFILE_KEY);
      if (rawProfile) {
        const parsed = JSON.parse(rawProfile);
        if (parsed && parsed.id === normalizedUser.id) {
          console.log(`[METFA AUTH] Cached profile ID: ${parsed.id}`);
          cachedProfile = parsed;
        } else if (parsed) {
          console.log(`[METFA AUTH] Cache rejected because IDs differ: cached=${parsed.id}, current=${normalizedUser.id}`);
          safeRemoveItem(USER_PROFILE_KEY);
        }
      }
    } catch {}

    if (cachedProfile) {
      updatedProfile = {
        ...cachedProfile,
        id: normalizedUser.id,
        name: resolvedName,
        username: resolvedUsername,
        avatar: resolvedAvatar,
        isVerified: resolvedIsVerified,
      };
    } else {
      console.log(`[METFA AUTH] Creating new profile: ${normalizedUser.id}`);
      updatedProfile = {
        id: normalizedUser.id,
        name: resolvedName,
        username: resolvedUsername,
        avatar: resolvedAvatar,
        isVerified: resolvedIsVerified,
        bio: '',
        location: '',
        website: '',
        joinDate: `Joined ${new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}`,
        profilePrivacy: 'public',
        defaultPostAudience: 'public',
        stats: {
          postsCount: 0,
          followersCount: 0,
          followingCount: 0,
          totalLikes: 0,
          reelsCount: 0,
        },
      };
    }
  }

  safeSetItem(USER_PROFILE_KEY, JSON.stringify(updatedProfile));
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('metfa_profile_updated', { detail: updatedProfile }));
  }

  // Synchronize ActiveIdentity
  const activeIdentity: PostingIdentity = {
    type: 'personal',
    id: normalizedUser.id,
    name: resolvedName,
    username: resolvedUsername,
    avatar: resolvedAvatar,
    badge: resolvedIsVerified ? 'Verified Creator' : (normalizedUser.authType === 'guest' ? 'Guest' : 'Creator'),
  };
  safeSetItem(ACTIVE_IDENTITY_KEY, JSON.stringify(activeIdentity));

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('metfa_identity_changed', { detail: activeIdentity }));
    window.dispatchEvent(new CustomEvent('metfa_auth_changed', { detail: normalizedUser }));
  }
};

export type ProfileLookupStatus = 'found' | 'not_found' | 'synthetic' | 'error';

export type ProfileWithLookupMeta = UserProfile & {
  metfaId?: string;
  existsInProfiles?: boolean;
  isSyntheticFallback?: boolean;
  lookupStatus?: ProfileLookupStatus;
};

export interface ProfileLookupResult {
  profile: (UserProfile & { metfaId?: string }) | null;
  existsInProfiles: boolean;
  isSyntheticFallback: boolean;
  lookupStatus: ProfileLookupStatus;
  error?: string;
}

export interface ProfileUpsertResult {
  profile: (UserProfile & { metfaId?: string }) | null;
  persisted: boolean;
  error?: string;
}

const inFlightProfileLookups = new Map<string, Promise<ProfileLookupResult>>();
const inFlightProfileUpserts = new Map<string, Promise<ProfileUpsertResult>>();

export async function fetchAuthorProfileFromServer(userId: string): Promise<ProfileWithLookupMeta | null> {
  if (!userId) return null;
  try {
    const res = await fetch(`/api/authors/${encodeURIComponent(userId)}`);
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.profile) {
        const p = json.profile;
        const resolvedAvatar = sanitizeAvatarUrl(p.avatar, p.username || p.name);
        const explicitExists =
          typeof json.existsInProfiles === 'boolean'
            ? json.existsInProfiles === true && json.isSyntheticFallback !== true
            : p.existsInProfiles === true && p.isSyntheticFallback !== true;
        const explicitSynthetic =
          json.isSyntheticFallback === true ||
          p.isSyntheticFallback === true ||
          !explicitExists;
        const lookupStatus: ProfileLookupStatus =
          json.lookupStatus ||
          p.lookupStatus ||
          (explicitExists ? 'found' : 'synthetic');

        return {
          id: p.id,
          metfaId: p.metfaId || generateUnifiedMetfaId(p.id),
          name: p.name || 'Metfa Creator',
          username: p.username || 'creator',
          avatar: resolvedAvatar,
          bio: p.bio || '',
          location: p.location || '',
          website: p.website || '',
          isVerified: p.isVerified === true,
          joinDate: 'Joined Recently',
          profilePrivacy: normalizeProfilePrivacy(p.profilePrivacy),
          defaultPostAudience: normalizeDefaultPostAudience(p.defaultPostAudience),
          existsInProfiles: explicitExists,
          isSyntheticFallback: explicitSynthetic,
          lookupStatus,
          stats: {
            postsCount: Number(p.stats?.postsCount ?? 0),
            followersCount: Number(p.stats?.followersCount ?? 0),
            followingCount: Number(p.stats?.followingCount ?? 0),
            totalLikes: Number(p.stats?.totalLikes ?? 0),
            reelsCount: Number(p.stats?.reelsCount ?? 0),
          },
        };
      }
    }
  } catch (err) {
    console.warn('[METFA AUTH] Error fetching author profile from server:', err);
  }
  return null;
}

/**
 * Authoritative profile existence & record lookup against public.profiles.
 * Never mistakes a synthetic /api/authors/:id auth-metadata fallback for an existing public.profiles row.
 */
export async function fetchSupabaseProfileWithStatus(userId: string): Promise<ProfileLookupResult> {
  if (!isSupabaseConfigured() || !userId) {
    return {
      profile: null,
      existsInProfiles: false,
      isSyntheticFallback: false,
      lookupStatus: 'not_found',
    };
  }

  const existingInFlight = inFlightProfileLookups.get(userId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const lookupPromise = (async (): Promise<ProfileLookupResult> => {
    console.log(`[METFA AUTH] Loading profile for: ${userId}`);
    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .maybeSingle();

      if (!error && data) {
        let authMeta: Record<string, any> | null = null;
        try {
          const { data: authData } = await supabase.auth.getUser();
          if (authData?.user?.id === userId) {
            authMeta = authData.user.user_metadata || null;
          }
        } catch {}

        console.log(`[METFA AUTH] Profile ID: ${data.id}`);
        return {
          profile: mapSupabaseRowToUserProfile(data as SupabaseProfileRow, authMeta),
          existsInProfiles: true,
          isSyntheticFallback: false,
          lookupStatus: 'found',
        };
      }

      if (!error && !data) {
        return {
          profile: null,
          existsInProfiles: false,
          isSyntheticFallback: false,
          lookupStatus: 'not_found',
        };
      }

      console.warn('[METFA AUTH] Failed to fetch profile from DB, checking server authority:', error?.message);
      const serverProfile = await fetchAuthorProfileFromServer(userId);
      if (serverProfile && serverProfile.existsInProfiles === true && !serverProfile.isSyntheticFallback) {
        return {
          profile: serverProfile,
          existsInProfiles: true,
          isSyntheticFallback: false,
          lookupStatus: 'found',
        };
      }
      if (serverProfile && serverProfile.isSyntheticFallback) {
        return {
          profile: null,
          existsInProfiles: false,
          isSyntheticFallback: true,
          lookupStatus: 'synthetic',
          error: error?.message,
        };
      }
      return {
        profile: null,
        existsInProfiles: false,
        isSyntheticFallback: false,
        lookupStatus: 'error',
        error: error?.message || 'Failed to query public.profiles.',
      };
    } catch (err: any) {
      console.warn('[METFA AUTH] Error reading profile:', err);
      const serverProfile = await fetchAuthorProfileFromServer(userId);
      if (serverProfile && serverProfile.existsInProfiles === true && !serverProfile.isSyntheticFallback) {
        return {
          profile: serverProfile,
          existsInProfiles: true,
          isSyntheticFallback: false,
          lookupStatus: 'found',
        };
      }
      if (serverProfile && serverProfile.isSyntheticFallback) {
        return {
          profile: null,
          existsInProfiles: false,
          isSyntheticFallback: true,
          lookupStatus: 'synthetic',
          error: err?.message,
        };
      }
      return {
        profile: null,
        existsInProfiles: false,
        isSyntheticFallback: false,
        lookupStatus: 'error',
        error: err?.message || 'Unexpected error querying public.profiles.',
      };
    }
  })().finally(() => {
    inFlightProfileLookups.delete(userId);
  });

  inFlightProfileLookups.set(userId, lookupPromise);
  return lookupPromise;
}

/**
 * Fetch profile for display consumers (falls back to public author display metadata when row is missing/RLS-restricted,
 * while tagging existsInProfiles/isSyntheticFallback so callers can distinguish real DB rows).
 */
export async function fetchSupabaseProfile(userId: string): Promise<ProfileWithLookupMeta | null> {
  if (!isSupabaseConfigured() || !userId) return null;
  const result = await fetchSupabaseProfileWithStatus(userId);
  if (result.existsInProfiles && result.profile) {
    return {
      ...result.profile,
      existsInProfiles: true,
      isSyntheticFallback: false,
      lookupStatus: 'found',
    };
  }
  return await fetchAuthorProfileFromServer(userId);
}

function isMissingPrivacyColumnError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    msg.includes('profile_privacy') ||
    msg.includes('default_post_audience')
  );
}

/**
 * Upsert profile into Supabase Database with fail-closed pre-existence checks and structured persistence status.
 */
export async function upsertSupabaseProfileDetailed(
  userId: string,
  profile: Partial<UserProfile> & { email?: string; phone?: string; metfaId?: string }
): Promise<ProfileUpsertResult> {
  if (!isSupabaseConfigured() || !userId) {
    return {
      profile: null,
      persisted: false,
      error: 'Supabase database is not configured.',
    };
  }

  const priorPending = inFlightProfileUpserts.get(userId);
  const executeUpsert = async (): Promise<ProfileUpsertResult> => {
    if (priorPending) {
      await priorPending.catch(() => null);
    }

    const resolvedPrivacy: ProfilePrivacy = normalizeProfilePrivacy(profile.profilePrivacy);
    const resolvedAudience: PostAudience = normalizeDefaultPostAudience(profile.defaultPostAudience);

    const syncAuthMetadata = async () => {
      try {
        const { data: authData } = await supabase.auth.getUser();
        if (authData?.user?.id === userId) {
          await supabase.auth.updateUser({
            data: {
              profile_privacy: resolvedPrivacy,
              default_post_audience: resolvedAudience,
            },
          });
        }
      } catch {}
    };

    try {
      // Fail closed if pre-existence SELECT fails; never guess !hasExistingProfile and risk overwriting is_verified.
      const { data: existingProfile, error: existingErr } = await supabase
        .from('profiles')
        .select('id')
        .eq('id', userId)
        .maybeSingle();

      if (existingErr) {
        const msg = existingErr.message || 'Failed to verify existing profile state before write.';
        console.warn('[METFA AUTH] Aborting profile upsert due to pre-check error:', msg);
        return { profile: null, persisted: false, error: msg };
      }

      const hasExistingProfile = Boolean(existingProfile?.id);

      const baseRow: Record<string, any> = {
        id: userId,
        display_name: profile.name || 'Creator',
        username: profile.username || 'creator',
        avatar_url: sanitizeAvatarUrl(profile.avatar, profile.username || profile.name),
        bio: profile.bio || '',
        location: profile.location || '',
        website: profile.website || '',
        email: profile.email,
        phone: profile.phone,
        metfa_id: profile.metfaId || generateUnifiedMetfaId(userId),
        profile_privacy: resolvedPrivacy,
        default_post_audience: resolvedAudience,
        stats: profile.stats || {
          postsCount: 0,
          followersCount: 0,
          followingCount: 0,
          totalLikes: 0,
          reelsCount: 0,
        },
        updated_at: new Date().toISOString(),
      };

      // Only set is_verified = false when inserting a brand-new profile row;
      // never let client profile upserts self-promote or overwrite existing verified status.
      if (!hasExistingProfile) {
        baseRow.is_verified = false;
      }

      let { data, error } = await supabase
        .from('profiles')
        .upsert(baseRow, { onConflict: 'id' })
        .select()
        .single();

      if (error && isMissingPrivacyColumnError(error)) {
        const fallbackRow = { ...baseRow };
        delete fallbackRow.profile_privacy;
        delete fallbackRow.default_post_audience;
        const retry = await supabase
          .from('profiles')
          .upsert(fallbackRow, { onConflict: 'id' })
          .select()
          .single();
        data = retry.data;
        error = retry.error;
      }

      if (error || !data) {
        const msg = error?.message || 'Database rejected profile save.';
        console.warn('[METFA AUTH] Error upserting profile:', msg);
        return { profile: null, persisted: false, error: msg };
      }

      if (!hasExistingProfile && (data as SupabaseProfileRow).is_verified === true) {
        console.error('[METFA AUTH] Safety violation: new profile row returned is_verified=true from database.');
        return {
          profile: null,
          persisted: false,
          error: 'Profile verification check failed: newly created profile was marked verified unexpectedly.',
        };
      }

      if (profile.profilePrivacy !== undefined || profile.defaultPostAudience !== undefined) {
        await syncAuthMetadata();
      }

      console.log(`[METFA AUTH] Profile ID: ${userId}`);
      return {
        profile: mapSupabaseRowToUserProfile(data as SupabaseProfileRow, {
          profile_privacy: resolvedPrivacy,
          default_post_audience: resolvedAudience,
        }),
        persisted: true,
      };
    } catch (err: any) {
      const msg = err?.message || 'Unexpected error during profile save.';
      console.warn('[METFA AUTH] Error during profile upsert:', msg);
      return { profile: null, persisted: false, error: msg };
    }
  };

  const upsertPromise = executeUpsert().finally(() => {
    if (inFlightProfileUpserts.get(userId) === upsertPromise) {
      inFlightProfileUpserts.delete(userId);
    }
  });
  inFlightProfileUpserts.set(userId, upsertPromise);
  return upsertPromise;
}

/**
 * Upsert profile into Supabase Database (returns mapped profile on confirmed DB persistence, or null on failure).
 */
export async function upsertSupabaseProfile(
  userId: string,
  profile: Partial<UserProfile> & { email?: string; phone?: string; metfaId?: string }
): Promise<(UserProfile & { metfaId?: string }) | null> {
  const res = await upsertSupabaseProfileDetailed(userId, profile);
  return res.persisted ? res.profile : null;
}

/**
 * Map Supabase User & Session to local AuthUser
 */
export async function mapSupabaseUserToAuthUser(
  sbUser: User,
  session?: Session | null,
  preloadedLookup?: ProfileLookupResult
): Promise<{
  authUser: AuthUser;
  userProfile: UserProfile;
  profilePersisted: boolean;
  profilePersistenceError?: string;
}> {
  console.log(`[METFA AUTH] Supabase user ID: ${sbUser.id}`);
  // 1. Authoritatively check whether a real public.profiles row exists
  const lookup = preloadedLookup || (await fetchSupabaseProfileWithStatus(sbUser.id));
  let dbProfile = lookup.existsInProfiles ? lookup.profile : null;
  let profilePersisted = lookup.existsInProfiles && Boolean(dbProfile);
  let profilePersistenceError: string | undefined =
    lookup.lookupStatus === 'error'
      ? lookup.error || 'Unable to verify existing profile in database.'
      : undefined;

  if (dbProfile) {
    console.log(`[METFA AUTH] Profile ID: ${dbProfile.id}`);
  }

  const rawMetadata = sbUser.user_metadata || {};
  const email = sbUser.email || (rawMetadata.email as string) || '';
  const phone = sbUser.phone || (rawMetadata.phone as string) || '';
  const name =
    dbProfile?.name ||
    rawMetadata.full_name ||
    rawMetadata.name ||
    (email ? email.split('@')[0] : 'Metfa Creator');

  const username =
    dbProfile?.username ||
    rawMetadata.user_name ||
    rawMetadata.username ||
    generateUniqueUsername(name || email || 'creator');

  const avatar = sanitizeAvatarUrl(
    dbProfile?.avatar || rawMetadata.avatar_url || rawMetadata.picture,
    username || name
  );

  // Use existing dbProfile metfa_id when present; otherwise generate once and persist
  let metfaId: string = dbProfile?.metfaId || (dbProfile as any)?.metfa_id || '';
  let shouldSaveMetfaId = false;

  if (!metfaId) {
    metfaId = generateUnifiedMetfaId(sbUser.id);
    shouldSaveMetfaId = true;
  }

  // Only create a new profile row when lookup did NOT error and confirmed no public.profiles row exists
  if (!dbProfile && lookup.lookupStatus !== 'error' && isSupabaseConfigured()) {
    console.log(`[METFA AUTH] Creating new profile: ${sbUser.id}`);
    const createRes = await upsertSupabaseProfileDetailed(sbUser.id, {
      name,
      username,
      avatar,
      email,
      phone,
      metfaId,
      isVerified: false,
      stats: {
        postsCount: 0,
        followersCount: 0,
        followingCount: 0,
        totalLikes: 0,
        reelsCount: 0,
      },
    });
    if (createRes.persisted && createRes.profile) {
      dbProfile = createRes.profile;
      profilePersisted = true;
      profilePersistenceError = undefined;
    } else {
      profilePersisted = false;
      profilePersistenceError = createRes.error || 'Failed to persist new profile in database.';
    }
  } else if (dbProfile && shouldSaveMetfaId && isSupabaseConfigured()) {
    console.log(`[METFA AUTH] Saving generated Metfa ID to profile: ${metfaId}`);
    const metfaSaveRes = await upsertSupabaseProfileDetailed(sbUser.id, {
      ...dbProfile,
      metfaId,
    });
    if (metfaSaveRes.persisted && metfaSaveRes.profile) {
      dbProfile = metfaSaveRes.profile;
    } else if (!metfaSaveRes.persisted) {
      profilePersisted = false;
      profilePersistenceError = metfaSaveRes.error || 'Failed to persist Metfa ID to profile.';
    }
  }

  const resolvedIsVerified = dbProfile?.isVerified === true;

  const authUser: AuthUser = {
    id: sbUser.id,
    metfaId,
    name,
    username,
    authType: sbUser.app_metadata?.provider === 'google' ? 'gmail' : (phone ? 'phone' : 'email'),
    phoneOrEmail: email || phone,
    avatar,
    sessionToken: session?.access_token || '',
    tokenExpiry: session?.expires_at ? session.expires_at * 1000 : Date.now() + 30 * 24 * 60 * 60 * 1000,
    createdAt: sbUser.created_at ? sbUser.created_at.split('T')[0] : new Date().toISOString().split('T')[0],
    isVerified: resolvedIsVerified,
  };

  const finalProfile: UserProfile = dbProfile || {
    id: sbUser.id,
    name,
    username,
    avatar,
    bio: '',
    location: '',
    website: '',
    isVerified: resolvedIsVerified,
    joinDate: `Joined ${new Date(sbUser.created_at || Date.now()).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}`,
    profilePrivacy: normalizeProfilePrivacy(rawMetadata.profile_privacy),
    defaultPostAudience: normalizeDefaultPostAudience(rawMetadata.default_post_audience),
    stats: {
      postsCount: 0,
      followersCount: 0,
      followingCount: 0,
      totalLikes: 0,
      reelsCount: 0,
    },
  };

  return { authUser, userProfile: finalProfile, profilePersisted, profilePersistenceError };
}

/**
 * 1. REAL GOOGLE OAUTH WITH SUPABASE & SEAMLESS 1-TAP GOOGLE FALLBACK
 */
export async function signInWithGoogleOAuth(params?: {
  email?: string;
  fullName?: string;
  avatar?: string;
}): Promise<{ url?: string; error?: string; user?: AuthUser; profile?: UserProfile }> {
  if (isSupabaseConfigured()) {
    console.log('[METFA AUTH] Supabase configured: true');
    console.log('[METFA AUTH] Initiating real Google OAuth via Supabase...');
    try {
      const redirectUrl = typeof window !== 'undefined' ? window.location.origin : undefined;
      const { data, error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: redirectUrl,
          queryParams: {
            access_type: 'offline',
            prompt: 'consent',
          },
        },
      });

      if (error) {
        console.warn('[METFA AUTH] Google OAuth error:', error.message);
        const lower = error.message.toLowerCase();
        if (
          lower.includes('unsupported provider') ||
          lower.includes('provider is disabled') ||
          lower.includes('provider not found') ||
          lower.includes('not enabled')
        ) {
          return {
            error:
              'Google Sign-In is not enabled in your Supabase project. Please enable Google under Authentication → Providers in your Supabase dashboard, or sign in using Email.',
          };
        }
        return { error: error.message };
      }
      if (data?.url) {
        if (typeof window !== 'undefined') {
          window.location.href = data.url;
        }
        return { url: data.url };
      }
      return {};
    } catch (err: any) {
      console.error('[METFA AUTH] Google OAuth exception:', err);
      return { error: err?.message || 'Google OAuth failed to initialize.' };
    }
  }

  return {
    error:
      'Supabase authentication is not configured. Please provide VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in project settings.',
  };
}

function normalizePhoneNumber(rawPhone: string): string {
  return String(rawPhone || '').replace(/[^\d+]/g, '');
}

function formatPhoneProviderError(message: string): string {
  const lower = String(message || '').toLowerCase();
  if (
    lower.includes('provider is disabled') ||
    lower.includes('unsupported phone provider') ||
    lower.includes('unsupported provider') ||
    lower.includes('sms') && lower.includes('not configured')
  ) {
    return 'Phone OTP authentication requires an SMS provider configured in Supabase (Authentication -> Providers -> Phone). Please sign in using Email or Google.';
  }
  if (lower.includes('signups not allowed for otp') || lower.includes('user not found')) {
    return 'No account found for this phone number. Please switch to Sign Up.';
  }
  return message;
}

/**
 * 2a. PHONE OTP AUTHENTICATION (No derived passwords; uses Supabase SMS OTP flow)
 */
export async function requestPhoneOtp(params: {
  phone: string;
  isSignUp?: boolean;
  fullName?: string;
  username?: string;
  avatar?: string;
}): Promise<{ success: boolean; error?: string }> {
  if (!isSupabaseConfigured()) {
    return {
      success: false,
      error: 'Supabase authentication is not configured. Real authentication requires Supabase configuration.',
    };
  }

  const cleanPhone = normalizePhoneNumber(params.phone);
  if (!cleanPhone || cleanPhone.replace(/\D/g, '').length < 7) {
    return { success: false, error: 'Please enter a valid mobile phone number with country code.' };
  }

  try {
    const cleanName = params.fullName?.trim() || 'Metfa Creator';
    const cleanUsername = params.username?.trim()
      ? params.username.trim().replace(/^@/, '')
      : generateUniqueUsername(cleanName || cleanPhone);
    const cleanAvatar = sanitizeAvatarUrl(params.avatar, cleanUsername || cleanName);
    const safeMetadataAvatar =
      cleanAvatar.startsWith('data:') || cleanAvatar.length > 1024 ? '' : cleanAvatar;

    const { error } = await supabase.auth.signInWithOtp({
      phone: cleanPhone,
      options: {
        shouldCreateUser: Boolean(params.isSignUp),
        ...(params.isSignUp
          ? {
              data: {
                full_name: cleanName,
                username: cleanUsername,
                avatar_url: safeMetadataAvatar,
              },
            }
          : {}),
      },
    });

    if (error) {
      return {
        success: false,
        error: formatPhoneProviderError(error.message),
      };
    }

    return { success: true };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to send SMS verification code.',
    };
  }
}

export async function verifyPhoneOtp(params: {
  phone: string;
  token: string;
  fullName?: string;
  username?: string;
  avatar?: string;
}): Promise<{
  user: AuthUser;
  profile: UserProfile;
  error?: string;
  profilePersisted?: boolean;
  profilePersistenceError?: string;
}> {
  if (!isSupabaseConfigured()) {
    return {
      user: GUEST_USER,
      profile: GUEST_PROFILE,
      error: 'Supabase authentication is not configured. Real authentication requires Supabase configuration.',
    };
  }

  const cleanPhone = normalizePhoneNumber(params.phone);
  const cleanToken = String(params.token || '').replace(/\s+/g, '').trim();

  if (!cleanPhone || cleanPhone.replace(/\D/g, '').length < 7) {
    return {
      user: GUEST_USER,
      profile: GUEST_PROFILE,
      error: 'Please enter a valid mobile phone number.',
    };
  }
  if (!cleanToken || !/^\d{4,8}$/.test(cleanToken)) {
    return {
      user: GUEST_USER,
      profile: GUEST_PROFILE,
      error: 'Please enter the verification code sent to your phone.',
    };
  }

  try {
    const { data, error } = await supabase.auth.verifyOtp({
      phone: cleanPhone,
      token: cleanToken,
      type: 'sms',
    });

    if (error) {
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: formatPhoneProviderError(error.message),
      };
    }

    let session = data?.session || null;
    if (!session) {
      const { data: sessionData } = await supabase.auth.getSession();
      session = sessionData?.session || null;
    }

    const { data: { user: authenticatedUser } } = await supabase.auth.getUser();
    if (!authenticatedUser || !authenticatedUser.id) {
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: 'Phone verification failed to establish a valid Supabase session.',
      };
    }

    let lookup = await fetchSupabaseProfileWithStatus(authenticatedUser.id);
    if (!lookup.existsInProfiles && lookup.lookupStatus !== 'error') {
      const cleanName = params.fullName?.trim() || authenticatedUser.user_metadata?.full_name || 'Metfa Creator';
      const cleanUsername = params.username?.trim()
        ? params.username.trim().replace(/^@/, '')
        : authenticatedUser.user_metadata?.username || generateUniqueUsername(cleanName || cleanPhone);
      const cleanAvatar = sanitizeAvatarUrl(params.avatar || authenticatedUser.user_metadata?.avatar_url, cleanUsername || cleanName);

      const upsertRes = await upsertSupabaseProfileDetailed(authenticatedUser.id, {
        name: cleanName,
        username: cleanUsername,
        avatar: cleanAvatar,
        phone: params.phone,
        isVerified: false,
      });

      lookup = {
        profile: upsertRes.profile,
        existsInProfiles: upsertRes.persisted && Boolean(upsertRes.profile),
        isSyntheticFallback: false,
        lookupStatus: upsertRes.persisted ? 'found' : 'error',
        error: upsertRes.error,
      };
    }

    const { authUser, userProfile, profilePersisted, profilePersistenceError } =
      await mapSupabaseUserToAuthUser(authenticatedUser, session, lookup);

    if (profilePersisted) {
      persistSSOSession(authUser, userProfile);
    } else {
      safeRemoveItem(USER_PROFILE_KEY);
    }
    return {
      user: authUser,
      profile: userProfile,
      profilePersisted,
      profilePersistenceError,
    };
  } catch (err: any) {
    return {
      user: GUEST_USER,
      profile: GUEST_PROFILE,
      error: err?.message || 'Failed to verify phone code.',
    };
  }
}

/**
 * 2. REAL USER SIGN UP / PROFILE ONBOARDING ("Save Profile & Enter Metfa")
 * Requires an explicit user-defined password for email registration.
 */
export async function saveProfileAndEnterMetfa(params: {
  authMethod: 'gmail' | 'phone';
  identifier: string; // Email or Phone number
  password?: string;
  fullName: string;
  username?: string;
  avatar: string;
}): Promise<{
  user: AuthUser;
  profile: UserProfile;
  error?: string;
  isPendingConfirmation?: boolean;
  email?: string;
  message?: string;
  profilePersisted?: boolean;
  profilePersistenceError?: string;
}> {
  const { authMethod, identifier, fullName, username, avatar } = params;
  const cleanName = fullName.trim() || 'Metfa Creator';
  const cleanUsername = username?.trim()
    ? username.trim().replace(/^@/, '')
    : generateUniqueUsername(cleanName || identifier);
  const cleanAvatar = sanitizeAvatarUrl(avatar, cleanUsername || cleanName);
  // Never store inline Base64 data URIs or oversized strings in JWT user_metadata
  const safeMetadataAvatar =
    cleanAvatar.startsWith('data:') || cleanAvatar.length > 1024 ? '' : cleanAvatar;

  if (!isSupabaseConfigured()) {
    return {
      user: GUEST_USER,
      profile: GUEST_PROFILE,
      error: 'Supabase authentication is not configured. Real authentication requires Supabase configuration.',
    };
  }

  console.log('[METFA AUTH] Supabase configured: true');
  try {
    if (authMethod === 'phone') {
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: 'Phone authentication requires SMS OTP verification. Please request and verify a one-time code.',
      };
    }

    const emailToUse = identifier.trim().toLowerCase();
    if (!emailToUse || !emailToUse.includes('@')) {
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: 'Please enter a valid email address.',
      };
    }

    const userPassword = typeof params.password === 'string' ? params.password : '';
    if (!userPassword.trim()) {
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: 'A password is required to create an email account.',
      };
    }
    if (userPassword.length < 6) {
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: 'Password must be at least 6 characters.',
      };
    }

    const redirectUrl = typeof window !== 'undefined' ? window.location.origin : undefined;

    const { data: signUpData, error: signUpError } = await supabase.auth.signUp({
      email: emailToUse,
      password: userPassword,
      options: {
        emailRedirectTo: redirectUrl,
        data: {
          full_name: cleanName,
          username: cleanUsername,
          avatar_url: safeMetadataAvatar,
        },
      },
    });

    let currentSbUser = signUpData?.user;
    let session = signUpData?.session;

    if (signUpError) {
      const lower = signUpError.message.toLowerCase();
      let formattedMsg = signUpError.message;
      if (
        lower.includes('already registered') ||
        lower.includes('already in use') ||
        lower.includes('already exists')
      ) {
        formattedMsg =
          'An account with this email already exists. Please switch to Sign In (or use "Forgot Password?" if you previously registered without a password).';
      } else if (
        lower.includes('email logins are disabled') ||
        lower.includes('signups not allowed') ||
        lower.includes('provider is disabled')
      ) {
        formattedMsg = 'Email sign-ups are currently disabled in your Supabase project settings.';
      } else if (lower.includes('password should be at least')) {
        formattedMsg = 'Password must be at least 6 characters.';
      }
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: formattedMsg,
      };
    }

    // Check if session exists in client
    if (!session) {
      const { data: sessionData } = await supabase.auth.getSession();
      session = sessionData?.session;
      if (!currentSbUser && session?.user) {
        currentSbUser = session.user;
      }
    }

    // If user was created but no session exists (email confirmation required)
    if (currentSbUser && !session) {
      console.log(`[METFA AUTH] User created (${currentSbUser.id}), pending email confirmation`);
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        isPendingConfirmation: true,
        email: emailToUse,
        message: `Account created for ${emailToUse}! Please check your email inbox to confirm registration before signing in.`,
      };
    }

    const { data: { user: authenticatedUser } } = await supabase.auth.getUser();

    if (!authenticatedUser || !authenticatedUser.id) {
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: 'Authentication failed to establish a valid Supabase session.',
      };
    }

    console.log(`[METFA AUTH] Authenticated user: ${authenticatedUser.id}`);

    // Authoritatively check public.profiles and create only if confirmed absent
    let lookup = await fetchSupabaseProfileWithStatus(authenticatedUser.id);
    if (!lookup.existsInProfiles && lookup.lookupStatus !== 'error') {
      const upsertRes = await upsertSupabaseProfileDetailed(authenticatedUser.id, {
        name: cleanName,
        username: cleanUsername,
        avatar: cleanAvatar,
        email: emailToUse,
        isVerified: false,
      });
      lookup = {
        profile: upsertRes.profile,
        existsInProfiles: upsertRes.persisted && Boolean(upsertRes.profile),
        isSyntheticFallback: false,
        lookupStatus: upsertRes.persisted ? 'found' : 'error',
        error: upsertRes.error,
      };
    }

    const { authUser, userProfile, profilePersisted, profilePersistenceError } =
      await mapSupabaseUserToAuthUser(authenticatedUser, session, lookup);

    if (profilePersisted) {
      persistSSOSession(authUser, userProfile);
    } else {
      safeRemoveItem(USER_PROFILE_KEY);
    }

    return {
      user: authUser,
      profile: userProfile,
      profilePersisted,
      profilePersistenceError,
    };
  } catch (err: any) {
    console.error('[METFA AUTH] Authentication exception:', err?.message || 'Unexpected error');
    return {
      user: GUEST_USER,
      profile: GUEST_PROFILE,
      error: err?.message || 'Authentication failed. Please check network connection.',
    };
  }
}

/**
 * 2b. REAL USER SIGN IN ("Sign In / Log In" for existing accounts)
 * Strictly verifies ONLY the user-supplied credentials with zero fallback passwords.
 */
export async function signInExistingUser(params: {
  authMethod: 'gmail' | 'phone';
  identifier: string; // Email or Phone number
  password?: string;
}): Promise<{
  user: AuthUser;
  profile: UserProfile;
  error?: string;
  profilePersisted?: boolean;
  profilePersistenceError?: string;
}> {
  const { authMethod, identifier, password } = params;

  if (!isSupabaseConfigured()) {
    return {
      user: GUEST_USER,
      profile: GUEST_PROFILE,
      error: 'Supabase authentication is not configured.',
    };
  }

  console.log('[METFA AUTH] Supabase configured: true. Attempting sign-in for existing user...');
  try {
    if (authMethod === 'phone') {
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: 'Phone sign-in uses SMS OTP verification. Please request and enter your verification code.',
      };
    }

    const emailToUse = identifier.trim().toLowerCase();
    if (!emailToUse || !emailToUse.includes('@')) {
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: 'Please enter a valid email address.',
      };
    }

    const userPassword = typeof password === 'string' ? password : '';
    if (!userPassword.trim()) {
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: 'Please enter your account password.',
      };
    }

    const { data: signInData, error: signInError } = await supabase.auth.signInWithPassword({
      email: emailToUse,
      password: userPassword,
    });

    if (signInError) {
      const lowerEmailErr = signInError.message.toLowerCase();
      let formattedErr = signInError.message;
      if (lowerEmailErr.includes('email not confirmed')) {
        formattedErr = 'Your email address has not been confirmed yet. Please check your inbox and click the confirmation link to complete registration.';
      } else if (lowerEmailErr.includes('provider is disabled') || lowerEmailErr.includes('email logins are disabled')) {
        formattedErr = 'Email sign-in is disabled in your Supabase project settings.';
      } else if (lowerEmailErr.includes('invalid login credentials')) {
        formattedErr =
          'Invalid email or password. If you forgot your password or previously signed up without setting one, use "Forgot Password?" to set a new password.';
      }
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: formattedErr,
      };
    }

    let currentSbUser = signInData?.user || null;
    let session = signInData?.session || null;

    if (!session) {
      const { data: sessionData } = await supabase.auth.getSession();
      session = sessionData?.session || null;
      if (!currentSbUser && session?.user) {
        currentSbUser = session.user;
      }
    }

    const { data: { user: authenticatedUser } } = await supabase.auth.getUser();
    if (!authenticatedUser || !authenticatedUser.id) {
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: 'Authentication failed to establish a valid Supabase session.',
      };
    }

    console.log(`[METFA AUTH] Authenticated existing user ID: ${authenticatedUser.id}`);

    // PRESERVE EXISTING PROFILE & ACCOUNT DATA - SINGLE LOOKUP
    const lookup = await fetchSupabaseProfileWithStatus(authenticatedUser.id);
    const { authUser, userProfile, profilePersisted, profilePersistenceError } =
      await mapSupabaseUserToAuthUser(authenticatedUser, session, lookup);

    if (profilePersisted) {
      persistSSOSession(authUser, userProfile);
    } else {
      safeRemoveItem(USER_PROFILE_KEY);
    }
    return {
      user: authUser,
      profile: userProfile,
      profilePersisted,
      profilePersistenceError,
    };
  } catch (err: any) {
    console.error('[METFA AUTH] Sign-in exception:', err?.message || 'Unexpected error');
    return {
      user: GUEST_USER,
      profile: GUEST_PROFILE,
      error: err?.message || 'Sign in failed. Please check network connection.',
    };
  }
}

/**
 * 3. REAL SUPABASE SIGN OUT
 */
export async function supabaseSignOut(): Promise<AuthUser> {
  console.log('[METFA AUTH] Signing out user...');
  if (isSupabaseConfigured()) {
    try {
      await supabase.auth.signOut();
    } catch (err) {
      console.warn('[Supabase] SignOut error:', err);
    }
  }

  clearAllUserScopedCaches();
  const guestUser = GUEST_USER;
  const guestProfile = GUEST_PROFILE;

  if (typeof window !== 'undefined') {
    const guestIdentity: PostingIdentity = {
      type: 'personal',
      id: guestUser.id,
      name: guestUser.name,
      username: guestUser.username,
      avatar: guestUser.avatar,
      badge: 'Guest',
    };
    window.dispatchEvent(new CustomEvent('metfa_identity_changed', { detail: guestIdentity }));
    window.dispatchEvent(new CustomEvent('metfa_profile_updated', { detail: guestProfile }));
    window.dispatchEvent(new CustomEvent('metfa_auth_changed', { detail: guestUser }));
  }
  return guestUser;
}

// Backward-compatible helpers (fail closed without explicit credentials/OTP)
export const ssoLoginWithPhone = async (_phone: string, _name: string, _user?: string, _av?: string) => {
  return {
    user: GUEST_USER,
    profile: GUEST_PROFILE,
    error: 'Phone authentication requires SMS OTP verification. Use requestPhoneOtp and verifyPhoneOtp.',
  };
};

export const ssoLoginWithGmail = (email: string, name: string, av?: string, user?: string, password?: string) => {
  if (!password || !password.trim()) {
    return Promise.resolve({
      user: GUEST_USER,
      profile: GUEST_PROFILE,
      error: 'Email authentication requires a user-defined password.',
    });
  }
  return saveProfileAndEnterMetfa({
    authMethod: 'gmail',
    identifier: email,
    fullName: name,
    username: user,
    avatar: sanitizeAvatarUrl(av, user || name),
    password,
  });
};

export const ssoLogout = supabaseSignOut;

/**
 * Minimal resend confirmation email helper using the active runtime origin.
 */
export async function resendConfirmationEmail(email: string): Promise<{ success: boolean; error?: string }> {
  if (!isSupabaseConfigured()) {
    return { success: false, error: 'Supabase authentication is not configured.' };
  }
  try {
    const redirectUrl = typeof window !== 'undefined' ? window.location.origin : undefined;
    const { error } = await supabase.auth.resend({
      type: 'signup',
      email: email.trim().toLowerCase(),
      options: {
        emailRedirectTo: redirectUrl,
      },
    });
    if (error) {
      return { success: false, error: error.message };
    }
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to resend confirmation email.' };
  }
}

/**
 * Verified Password Reset & Recovery Flow (Supabase resetPasswordForEmail + updateUser)
 */
export async function sendPasswordResetEmail(email: string): Promise<{ success: boolean; error?: string }> {
  if (!isSupabaseConfigured()) {
    return { success: false, error: 'Supabase authentication is not configured.' };
  }
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes('@')) {
    return { success: false, error: 'Please enter a valid email address.' };
  }

  try {
    const redirectUrl = typeof window !== 'undefined' ? window.location.origin : undefined;
    const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
      redirectTo: redirectUrl,
    });
    if (error) {
      return { success: false, error: error.message };
    }
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to send password reset email.' };
  }
}

export async function updateAccountPassword(newPassword: string): Promise<{ success: boolean; error?: string }> {
  if (!isSupabaseConfigured()) {
    return { success: false, error: 'Supabase authentication is not configured.' };
  }
  if (typeof newPassword !== 'string' || !newPassword.trim()) {
    return { success: false, error: 'Please enter a new password.' };
  }
  if (newPassword.length < 6) {
    return { success: false, error: 'Password must be at least 6 characters.' };
  }

  try {
    const { data: sessionData } = await supabase.auth.getSession();
    if (!sessionData?.session?.user) {
      return {
        success: false,
        error: 'A verified recovery session is required to update your password. Please use the link from your password reset email.',
      };
    }

    const { error } = await supabase.auth.updateUser({
      password: newPassword,
    });
    if (error) {
      return { success: false, error: error.message };
    }
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to update password.' };
  }
}

