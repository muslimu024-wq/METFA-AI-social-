import React, { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from 'react';
import {
  AuthUser,
  getActiveSSOUser,
  persistSSOSession,
  saveProfileAndEnterMetfa,
  signInExistingUser,
  signInWithGoogleOAuth,
  supabaseSignOut,
  fetchSupabaseProfile,
  upsertSupabaseProfile,
  mapSupabaseUserToAuthUser,
  GUEST_USER,
  GUEST_PROFILE,
  GUEST_AVATAR,
  clearStaleAuthCache,
  clearAllUserScopedCaches,
  getDefaultAvatar,
  sanitizeAvatarUrl,
  resendConfirmationEmail,
  requestPhoneOtp as requestPhoneOtpService,
  verifyPhoneOtp as verifyPhoneOtpService,
  sendPasswordResetEmail,
  updateAccountPassword,
} from '../services/authService';
import type { Session } from '@supabase/supabase-js';
import { supabase, isSupabaseConfigured } from '../services/supabaseClient';
import { UserProfile, PostingIdentity } from '../types/community';
import { getUserProfile, saveUserProfile as doSaveUserProfile } from '../utils/communityStore';
import { getActiveIdentity, setActiveIdentity as doSetActiveIdentity } from '../utils/socialStore';

export interface AuthNotification {
  type: 'error' | 'success' | 'info';
  title: string;
  message: string;
  action?: 'signin';
}

interface AuthContextType {
  user: AuthUser;
  userProfile: UserProfile;
  activeIdentity: PostingIdentity;
  isAuthenticated: boolean;
  isSupabaseConnected: boolean;
  isPasswordRecovery: boolean;
  dismissPasswordRecovery: () => void;
  sessionToken: string | null;
  metfaId: string;
  authNotification: AuthNotification | null;
  clearAuthNotification: () => void;
  resendConfirmation: (email: string) => Promise<{ success: boolean; error?: string }>;
  sendPasswordReset: (email: string) => Promise<{ success: boolean; error?: string }>;
  completePasswordRecovery: (newPassword: string) => Promise<{ success: boolean; error?: string }>;
  requestPhoneOtp: (params: {
    phone: string;
    isSignUp?: boolean;
    fullName?: string;
    username?: string;
    avatar?: string;
  }) => Promise<{ success: boolean; error?: string }>;
  verifyPhoneOtp: (params: {
    phone: string;
    token: string;
    fullName?: string;
    username?: string;
    avatar?: string;
  }) => Promise<{ user: AuthUser; profile: UserProfile; error?: string }>;
  loginPhone: (phoneNumber: string, name: string, customUsername?: string, customAvatar?: string) => Promise<{ user: AuthUser; profile: UserProfile; error?: string }>;
  loginGmail: (email: string, name: string, customAvatar?: string, customUsername?: string, password?: string) => Promise<{ user: AuthUser; profile: UserProfile; error?: string }>;
  saveProfileAndEnter: (params: {
    authMethod: 'gmail' | 'phone';
    identifier: string;
    fullName: string;
    username?: string;
    avatar: string;
    password?: string;
  }) => Promise<{
    user: AuthUser;
    profile: UserProfile;
    error?: string;
    isPendingConfirmation?: boolean;
    email?: string;
    message?: string;
  }>;
  signInUser: (params: {
    authMethod: 'gmail' | 'phone';
    identifier: string;
    password?: string;
  }) => Promise<{ user: AuthUser; profile: UserProfile; error?: string }>;
  signInWithGoogle: (params?: { email?: string; fullName?: string; avatar?: string }) => Promise<{ url?: string; error?: string; user?: AuthUser; profile?: UserProfile }>;
  logout: () => Promise<void>;
  updateProfile: (profile: Partial<UserProfile>) => Promise<void>;
  switchIdentity: (identity: PostingIdentity) => void;
  refreshAuth: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [isSupabaseConnected, setIsSupabaseConnected] = useState<boolean>(() => isSupabaseConfigured());

  // Check if runtime configuration is delivered via /api/config on initial mount
  useEffect(() => {
    if (!isSupabaseConnected && typeof window !== 'undefined') {
      fetch('/api/config')
        .then((res) => (res.ok ? res.json() : null))
        .then((cfg) => {
          if (cfg && cfg.supabaseUrl && cfg.supabaseAnonKey) {
            (window as any).__ENV__ = Object.assign((window as any).__ENV__ || {}, {
              VITE_SUPABASE_URL: cfg.supabaseUrl,
              VITE_SUPABASE_ANON_KEY: cfg.supabaseAnonKey,
            });
            if (isSupabaseConfigured()) {
              setIsSupabaseConnected(true);
            }
          }
        })
        .catch(() => {});
    }
  }, [isSupabaseConnected]);

  // App Startup — Single Source of Truth:
  // When Supabase is configured, do NOT initialize the active authenticated user from localStorage as authority!
  // Start strictly in guest state until supabase.auth.getSession() resolves the authoritative session.
  const [user, setUser] = useState<AuthUser>(() => {
    if (isSupabaseConfigured()) {
      return GUEST_USER;
    }
    return getActiveSSOUser();
  });

  const [userProfile, setUserProfile] = useState<UserProfile>(() => {
    if (isSupabaseConfigured()) {
      return GUEST_PROFILE;
    }
    return getUserProfile();
  });

  const [activeIdentity, setActiveIdentityState] = useState<PostingIdentity>(() => {
    if (isSupabaseConfigured()) {
      return {
        type: 'personal',
        id: GUEST_USER.id,
        name: GUEST_USER.name,
        username: GUEST_USER.username,
        avatar: GUEST_USER.avatar,
        badge: 'Guest',
      };
    }
    return getActiveIdentity();
  });

  const [authNotification, setAuthNotification] = useState<AuthNotification | null>(null);
  const [isPasswordRecovery, setIsPasswordRecovery] = useState<boolean>(false);
  const lastResolvedUserIdRef = useRef<string | null>(null);

  const clearAuthNotification = useCallback(() => {
    setAuthNotification(null);
  }, []);

  const dismissPasswordRecovery = useCallback(() => {
    setIsPasswordRecovery(false);
  }, []);

  const resendConfirmation = useCallback(async (email: string) => {
    return resendConfirmationEmail(email);
  }, []);

  const sendPasswordReset = useCallback(async (email: string) => {
    return sendPasswordResetEmail(email);
  }, []);

  const completePasswordRecovery = useCallback(async (newPassword: string) => {
    const res = await updateAccountPassword(newPassword);
    if (res.success) {
      setIsPasswordRecovery(false);
      setAuthNotification({
        type: 'success',
        title: 'Password Updated',
        message: 'Your account password has been updated securely.',
      });
    }
    return res;
  }, []);

  const refreshAuth = useCallback(() => {
    if (isSupabaseConnected) {
      // Re-verify from Supabase session
      supabase.auth.getSession().then(({ data: { session } }) => {
        if (session?.user) {
          mapSupabaseUserToAuthUser(session.user, session).then(({ authUser, userProfile: syncedProfile }) => {
            setUser(authUser);
            setUserProfile(syncedProfile);
            const iden: PostingIdentity = {
              type: 'personal',
              id: authUser.id,
              name: syncedProfile.name || authUser.name,
              username: syncedProfile.username || authUser.username,
              avatar: syncedProfile.avatar || authUser.avatar,
              badge: syncedProfile.isVerified ? 'Verified Creator' : 'Creator',
            };
            setActiveIdentityState(iden);
          });
        } else {
          setUser(GUEST_USER);
          setUserProfile(GUEST_PROFILE);
          const guestIden: PostingIdentity = {
            type: 'personal',
            id: GUEST_USER.id,
            name: GUEST_USER.name,
            username: GUEST_USER.username,
            avatar: GUEST_USER.avatar,
            badge: 'Guest',
          };
          setActiveIdentityState(guestIden);
        }
      });
      return;
    }

    const currentAuth = getActiveSSOUser();
    const currentProf = getUserProfile();
    const currentId = getActiveIdentity();
    setUser(currentAuth);
    setUserProfile(currentProf);
    setActiveIdentityState(currentId);
  }, [isSupabaseConnected]);

  // Helper to resolve Supabase session and enforce Supabase-first single source of truth
  const resolveSupabaseSession = useCallback(async (session: Session | null) => {
    console.log(`[METFA AUTH] Supabase session: ${session ? 'Active' : 'None'}`);

    if (session?.user) {
      const supabaseUser = session.user;
      const realUserId = supabaseUser.id;
      console.log(`[METFA AUTH] Supabase user ID: ${realUserId}`);

      // Detect account switch (either in-memory ref or persisted cache) and purge stale user caches
      let cachedUserId: string | null = null;
      try {
        const cachedAuthRaw = localStorage.getItem('metfa_auth_user_v2');
        if (cachedAuthRaw) {
          cachedUserId = JSON.parse(cachedAuthRaw)?.id || null;
        }
      } catch {}

      if (
        (lastResolvedUserIdRef.current && lastResolvedUserIdRef.current !== realUserId) ||
        (cachedUserId && cachedUserId !== realUserId)
      ) {
        console.log(`[METFA AUTH] Account switch detected (${lastResolvedUserIdRef.current || cachedUserId} -> ${realUserId}); purging user-scoped caches.`);
        clearAllUserScopedCaches();
      }
      lastResolvedUserIdRef.current = realUserId;

      // Profile cache verification: cachedProfile.id === currentSupabaseUser.id
      let resolvedProfile: UserProfile | null = null;
      try {
        const cachedRaw = localStorage.getItem('metfa_user_profile_v2');
        if (cachedRaw) {
          const parsed = JSON.parse(cachedRaw);
          if (parsed && parsed.id === realUserId) {
            console.log(`[METFA AUTH] Cached profile ID: ${parsed.id}`);
            resolvedProfile = parsed;
          } else if (parsed) {
            console.log(`[METFA AUTH] Cache rejected because IDs differ: cached=${parsed?.id}, current=${realUserId}`);
            localStorage.removeItem('metfa_user_profile_v2');
          }
        }
      } catch {}

      // Fetch profile from Supabase Database
      console.log(`[METFA AUTH] Loading profile for: ${realUserId}`);
      const dbProfile = await fetchSupabaseProfile(realUserId);
      if (dbProfile) {
        console.log(`[METFA AUTH] Profile ID: ${dbProfile.id}`);
        resolvedProfile = dbProfile;
      }

      // Map Supabase User & create profile if needed
      const { authUser, userProfile: mappedProfile } = await mapSupabaseUserToAuthUser(supabaseUser, session);
      const finalProfile = resolvedProfile || mappedProfile;

      console.log(`[METFA AUTH] Authenticated user: ${authUser.id}`);

      setUser(authUser);
      setUserProfile(finalProfile);
      const activeId: PostingIdentity = {
        type: 'personal',
        id: authUser.id,
        name: finalProfile.name || authUser.name,
        username: finalProfile.username || authUser.username,
        avatar: finalProfile.avatar || authUser.avatar,
        badge: finalProfile.isVerified ? 'Verified Creator' : 'Creator',
      };
      setActiveIdentityState(activeId);
      doSetActiveIdentity(activeId);

      // Only after successful Supabase resolution, update LocalStorage cache
      persistSSOSession(authUser, finalProfile);
    } else {
      // If there is NO Supabase session: clear ALL user-scoped caches and set clean guest state
      console.log('[METFA AUTH] Guest mode: no Supabase session');
      lastResolvedUserIdRef.current = null;
      clearAllUserScopedCaches();
      setUser(GUEST_USER);
      setUserProfile(GUEST_PROFILE);
      const guestIdentity: PostingIdentity = {
        type: 'personal',
        id: GUEST_USER.id,
        name: GUEST_USER.name,
        username: GUEST_USER.username,
        avatar: GUEST_USER.avatar,
        badge: 'Guest',
      };
      setActiveIdentityState(guestIdentity);
      doSetActiveIdentity(guestIdentity);
    }
  }, []);

  // 1. Initialize Supabase Session on App Startup & Listen to Auth State Changes
  useEffect(() => {
    console.log(`[METFA AUTH] Supabase configured: ${isSupabaseConnected}`);

    if (!isSupabaseConnected) {
      console.log('[METFA AUTH] Guest mode: Supabase not configured');
      return;
    }

    let isMounted = true;

    // Check for callback or error parameters in URL (search params or hash)
    if (typeof window !== 'undefined') {
      try {
        const url = new URL(window.location.href);
        const searchParams = url.searchParams;
        const rawHash = window.location.hash || '';
        const hashParams = new URLSearchParams(
          rawHash.startsWith('#') ? rawHash.slice(1) : rawHash
        );

        const error = searchParams.get('error') || hashParams.get('error');
        const errorCode = searchParams.get('error_code') || hashParams.get('error_code');
        const errorDesc = searchParams.get('error_description') || hashParams.get('error_description');

        const code = searchParams.get('code');
        const tokenHash = searchParams.get('token_hash');
        const otpType = searchParams.get('type') || hashParams.get('type') || 'email';
        const isRecoveryUrl = otpType === 'recovery';

        // 1. Handle error in URL (access_denied, otp_expired, etc.)
        if (error || errorCode) {
          console.warn(`[METFA AUTH] URL auth error detected: error=${error}, code=${errorCode}, desc=${errorDesc}`);
          let title = 'Confirmation Link Invalid or Expired';
          let message = 'The email confirmation link is invalid, expired, or has already been used. Please sign in or request a new confirmation link.';

          if (errorCode === 'otp_expired' || (errorDesc && errorDesc.toLowerCase().includes('expired'))) {
            title = 'Verification Link Expired';
            message = 'This verification or password reset link has expired or has already been used. Please request a new link.';
          } else if (error === 'access_denied') {
            title = 'Access Denied';
            message = 'The authentication request was denied. Please sign in or request a new link.';
          }

          setAuthNotification({
            type: 'error',
            title,
            message,
            action: 'signin',
          });

          // Clean error parameters from URL without page reload
          searchParams.delete('error');
          searchParams.delete('error_code');
          searchParams.delete('error_description');
          if (url.hash && (url.hash.includes('error=') || url.hash.includes('error_code='))) {
            url.hash = '';
          }
          window.history.replaceState(window.history.state, '', url.toString());

          // Still check for any existing session
          supabase.auth.getSession().then(({ data: { session }, error: sessError }) => {
            if (!isMounted) return;
            if (sessError) console.warn('[METFA AUTH] Get session error:', sessError.message);
            resolveSupabaseSession(session);
          });
        }
        // 2. Handle PKCE code parameter
        else if (code) {
          console.log('[METFA AUTH] Authorization code detected in URL, exchanging for session...');
          // Clean the code parameter from the browser URL immediately to prevent re-processing
          searchParams.delete('code');
          if (isRecoveryUrl) {
            searchParams.delete('type');
          }
          window.history.replaceState(window.history.state, '', url.toString());

          supabase.auth.exchangeCodeForSession(code).then(async ({ data, error: exchangeError }) => {
            if (!isMounted) return;
            if (exchangeError) {
              console.warn('[METFA AUTH] exchangeCodeForSession failed:', exchangeError.message);
              const lowerErr = exchangeError.message.toLowerCase();
              if (lowerErr.includes('code verifier') || lowerErr.includes('validation_failed')) {
                setAuthNotification({
                  type: 'info',
                  title: 'Verification Link Opened in Different Context',
                  message: 'Your verification link was opened in a different browser or app than where it was requested. Please sign in or request a new link from this browser.',
                  action: 'signin',
                });
              } else {
                setAuthNotification({
                  type: 'error',
                  title: 'Verification Failed',
                  message: 'Unable to verify authentication code. The link may have expired or already been used.',
                  action: 'signin',
                });
              }
              resolveSupabaseSession(null);
            } else if (data?.session) {
              console.log('[METFA AUTH] Session successfully established via code exchange!');
              if (isRecoveryUrl) {
                setIsPasswordRecovery(true);
                setAuthNotification({
                  type: 'info',
                  title: 'Reset Your Password',
                  message: 'Please set a new password to complete account recovery.',
                });
              } else {
                setAuthNotification({
                  type: 'success',
                  title: 'Email Confirmed',
                  message: 'Your email address has been verified successfully. Welcome to METFA Social!',
                });
              }
              await resolveSupabaseSession(data.session);
            } else {
              resolveSupabaseSession(null);
            }
          });
        }
        // 3. Handle token_hash / verifyOtp flow (if present in callback)
        else if (tokenHash) {
          console.log('[METFA AUTH] token_hash detected in URL, verifying OTP...');
          searchParams.delete('token_hash');
          searchParams.delete('type');
          window.history.replaceState(window.history.state, '', url.toString());

          supabase.auth.verifyOtp({
            token_hash: tokenHash,
            type: otpType as any,
          }).then(async ({ data, error: otpError }) => {
            if (!isMounted) return;
            if (otpError) {
              console.warn('[METFA AUTH] verifyOtp failed:', otpError.message);
              setAuthNotification({
                type: 'error',
                title: 'Verification Failed',
                message: otpError.message || 'The verification link is invalid or expired. Please sign in or request a new link.',
                action: 'signin',
              });
              resolveSupabaseSession(null);
            } else if (data?.session) {
              console.log('[METFA AUTH] Session successfully established via verifyOtp!');
              if (isRecoveryUrl) {
                setIsPasswordRecovery(true);
                setAuthNotification({
                  type: 'info',
                  title: 'Reset Your Password',
                  message: 'Please set a new password to complete account recovery.',
                });
              } else {
                setAuthNotification({
                  type: 'success',
                  title: 'Email Confirmed',
                  message: 'Your email address has been verified successfully. Welcome to METFA Social!',
                });
              }
              await resolveSupabaseSession(data.session);
            } else {
              resolveSupabaseSession(null);
            }
          });
        }
        // 4. Normal startup: get existing session (also detect hash recovery redirect)
        else {
          if (isRecoveryUrl) {
            setIsPasswordRecovery(true);
          }
          supabase.auth.getSession().then(({ data: { session }, error: sessErr }) => {
            if (!isMounted) return;
            if (sessErr) {
              console.warn('[METFA AUTH] Get session error:', sessErr.message);
            }
            resolveSupabaseSession(session);
          });
        }
      } catch (e) {
        console.error('[METFA AUTH] Exception processing URL callback:', e);
        supabase.auth.getSession().then(({ data: { session } }) => {
          if (isMounted) resolveSupabaseSession(session);
        });
      }
    } else {
      supabase.auth.getSession().then(({ data: { session } }) => {
        if (isMounted) resolveSupabaseSession(session);
      });
    }

    // Subscribe to auth state changes
    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (!isMounted) return;
      console.log(`[Supabase Auth Event]: ${event}`);

      if (event === 'PASSWORD_RECOVERY') {
        setIsPasswordRecovery(true);
        await resolveSupabaseSession(session);
      } else if (event === 'SIGNED_IN' || event === 'INITIAL_SESSION' || event === 'USER_UPDATED' || event === 'TOKEN_REFRESHED') {
        await resolveSupabaseSession(session);
      } else if (event === 'SIGNED_OUT' || !session) {
        console.log('[METFA AUTH] Guest mode: signed out');
        setIsPasswordRecovery(false);
        lastResolvedUserIdRef.current = null;
        clearAllUserScopedCaches();
        if (isMounted) {
          setUser(GUEST_USER);
          setUserProfile(GUEST_PROFILE);
          const guestIdentity: PostingIdentity = {
            type: 'personal',
            id: GUEST_USER.id,
            name: GUEST_USER.name,
            username: GUEST_USER.username,
            avatar: GUEST_USER.avatar,
            badge: 'Guest',
          };
          setActiveIdentityState(guestIdentity);
          doSetActiveIdentity(guestIdentity);
        }
      }
    });

    return () => {
      isMounted = false;
      subscription?.unsubscribe();
    };
  }, [isSupabaseConnected, resolveSupabaseSession]);

  // 2. Window Custom Event Listeners for UI state sync
  useEffect(() => {
    const handleAuthChanged = (e: any) => {
      if (e.detail) {
        setUser(e.detail);
      }
    };

    const handleProfileUpdated = (e: any) => {
      if (e.detail) {
        setUserProfile(e.detail);
      }
    };

    const handleIdentityChanged = (e: any) => {
      if (e.detail) {
        setActiveIdentityState(e.detail);
      }
    };

    window.addEventListener('metfa_auth_changed', handleAuthChanged);
    window.addEventListener('metfa_profile_updated', handleProfileUpdated);
    window.addEventListener('metfa_identity_changed', handleIdentityChanged);

    return () => {
      window.removeEventListener('metfa_auth_changed', handleAuthChanged);
      window.removeEventListener('metfa_profile_updated', handleProfileUpdated);
      window.removeEventListener('metfa_identity_changed', handleIdentityChanged);
    };
  }, []);

  // Real Save Profile & Enter Metfa Handler
  const saveProfileAndEnter = useCallback(
    async (params: {
      authMethod: 'gmail' | 'phone';
      identifier: string;
      fullName: string;
      username?: string;
      avatar: string;
      password?: string;
    }) => {
      const result = await saveProfileAndEnterMetfa(params);
      if (!result.error && result.user && result.user.authType !== 'guest' && result.user.id) {
        if (isSupabaseConfigured()) {
          setIsSupabaseConnected(true);
        }
        setUser(result.user);
        setUserProfile(result.profile);
        const activeId: PostingIdentity = {
          type: 'personal',
          id: result.user.id,
          name: result.user.name,
          username: result.user.username,
          avatar: result.user.avatar,
          badge: result.user.isVerified ? 'Verified Creator' : 'Creator',
        };
        doSetActiveIdentity(activeId);
        setActiveIdentityState(activeId);
      }
      return result;
    },
    []
  );

  const requestPhoneOtp = useCallback(
    async (params: {
      phone: string;
      isSignUp?: boolean;
      fullName?: string;
      username?: string;
      avatar?: string;
    }) => {
      return requestPhoneOtpService(params);
    },
    []
  );

  const verifyPhoneOtp = useCallback(
    async (params: {
      phone: string;
      token: string;
      fullName?: string;
      username?: string;
      avatar?: string;
    }) => {
      const result = await verifyPhoneOtpService(params);
      if (!result.error && result.user && result.user.authType !== 'guest' && result.user.id) {
        if (isSupabaseConfigured()) {
          setIsSupabaseConnected(true);
        }
        setUser(result.user);
        setUserProfile(result.profile);
        const activeId: PostingIdentity = {
          type: 'personal',
          id: result.user.id,
          name: result.user.name,
          username: result.user.username,
          avatar: result.user.avatar,
          badge: result.user.isVerified ? 'Verified Creator' : 'Creator',
        };
        doSetActiveIdentity(activeId);
        setActiveIdentityState(activeId);
      }
      return result;
    },
    []
  );

  const loginPhone = useCallback(
    async (_phoneNumber: string, _name: string, _customUsername?: string, _customAvatar?: string) => {
      return {
        user: GUEST_USER,
        profile: GUEST_PROFILE,
        error: 'Phone authentication requires SMS OTP verification.',
      };
    },
    []
  );

  const loginGmail = useCallback(
    async (email: string, name: string, customAvatar?: string, customUsername?: string, password?: string) => {
      if (!password || !password.trim()) {
        return {
          user: GUEST_USER,
          profile: GUEST_PROFILE,
          error: 'Email authentication requires a user-defined password.',
        };
      }
      return saveProfileAndEnter({
        authMethod: 'gmail',
        identifier: email,
        fullName: name,
        username: customUsername,
        avatar: sanitizeAvatarUrl(customAvatar, customUsername || name),
        password,
      });
    },
    [saveProfileAndEnter]
  );

  const signInUser = useCallback(
    async (params: {
      authMethod: 'gmail' | 'phone';
      identifier: string;
      password?: string;
    }) => {
      const result = await signInExistingUser(params);
      if (result.user && result.profile && result.user.authType !== 'guest') {
        if (isSupabaseConfigured()) {
          setIsSupabaseConnected(true);
        }
        setUser(result.user);
        setUserProfile(result.profile);
        const activeId: PostingIdentity = {
          type: 'personal',
          id: result.user.id,
          name: result.user.name,
          username: result.user.username,
          avatar: result.user.avatar,
          badge: result.user.isVerified ? 'Verified Creator' : 'Creator',
        };
        doSetActiveIdentity(activeId);
        setActiveIdentityState(activeId);
      }
      return result;
    },
    []
  );

  const signInWithGoogle = useCallback(async (params?: { email?: string; fullName?: string; avatar?: string }) => {
    const res = await signInWithGoogleOAuth(params);
    if (res.user && res.profile && res.user.authType !== 'guest') {
      if (isSupabaseConfigured()) {
        setIsSupabaseConnected(true);
      }
      setUser(res.user);
      setUserProfile(res.profile);
      const activeId: PostingIdentity = {
        type: 'personal',
        id: res.user.id,
        name: res.user.name,
        username: res.user.username,
        avatar: res.user.avatar,
        badge: res.user.isVerified ? 'Verified Creator' : 'Creator',
      };
      doSetActiveIdentity(activeId);
      setActiveIdentityState(activeId);
    }
    return res;
  }, []);

  const logout = useCallback(async () => {
    console.log('[METFA AUTH] Logging out...');
    lastResolvedUserIdRef.current = null;
    const guestUser = await supabaseSignOut();
    clearAllUserScopedCaches();
    setUser(guestUser);
    setUserProfile(GUEST_PROFILE);
    const guestIdentity: PostingIdentity = {
      type: 'personal',
      id: guestUser.id,
      name: guestUser.name,
      username: guestUser.username,
      avatar: guestUser.avatar,
      badge: 'Guest',
    };
    setActiveIdentityState(guestIdentity);
    doSetActiveIdentity(guestIdentity);
  }, []);

  const updateProfile = useCallback(async (updates: Partial<UserProfile>) => {
    const { isVerified: _ignoredIsVerified, ...safeUpdates } = updates;

    if (isSupabaseConfigured()) {
      // Obtain the authoritative Supabase session user directly from auth.getUser()
      const {
        data: { user: currentSupabaseUser },
      } = await supabase.auth.getUser();

      if (!currentSupabaseUser || !currentSupabaseUser.id) {
        console.warn('[METFA AUTH] Cannot update profile: no authenticated Supabase user');
        return;
      }

      const realUserId = currentSupabaseUser.id;
      console.log(`[METFA AUTH] Updating profile for user: ${realUserId}`);

      const { isVerified: _existingVerified, ...safeUserProfile } = userProfile;
      const sanitizedUpdates: Partial<UserProfile> = {
        ...safeUserProfile,
        ...safeUpdates,
        id: realUserId,
      };

      // 1. Sync to Supabase public.profiles FIRST (note: never alters existing posts' visibility)
      const dbProfile = await upsertSupabaseProfile(realUserId, sanitizedUpdates);

      const finalProfile: UserProfile = dbProfile
        ? {
            ...dbProfile,
            isVerified: dbProfile.isVerified === true,
            profilePrivacy: safeUpdates.profilePrivacy ?? dbProfile.profilePrivacy ?? userProfile.profilePrivacy ?? 'public',
            defaultPostAudience:
              safeUpdates.defaultPostAudience ??
              dbProfile.defaultPostAudience ??
              userProfile.defaultPostAudience ??
              'public',
          }
        : {
            ...userProfile,
            ...sanitizedUpdates,
            id: realUserId,
            isVerified: userProfile.isVerified === true,
          };

      // 2. UI and local cache synchronization AFTER database synchronization
      doSaveUserProfile(finalProfile);
      setUserProfile(finalProfile);

      const updatedAuth: AuthUser = {
        ...user,
        id: realUserId,
        name: finalProfile.name || user.name,
        username: finalProfile.username || user.username,
        avatar: finalProfile.avatar || user.avatar,
        isVerified: finalProfile.isVerified === true,
      };
      persistSSOSession(updatedAuth, finalProfile);
      setUser(updatedAuth);

      const activeId: PostingIdentity = {
        type: 'personal',
        id: realUserId,
        name: finalProfile.name,
        username: finalProfile.username,
        avatar: finalProfile.avatar,
        badge: finalProfile.isVerified ? 'Verified Creator' : 'Creator',
      };
      doSetActiveIdentity(activeId);
      setActiveIdentityState(activeId);
      return;
    }

    // Local dev mode fallback when Supabase is not configured
    const current = getUserProfile();
    const updated: UserProfile = {
      ...current,
      ...safeUpdates,
      id: user.id || current.id,
      isVerified: current.isVerified === true,
    };
    doSaveUserProfile(updated);
    setUserProfile(updated);

    const currentAuth = getActiveSSOUser();
    const updatedAuth: AuthUser = {
      ...currentAuth,
      name: updated.name || currentAuth.name,
      username: updated.username || currentAuth.username,
      avatar: updated.avatar || currentAuth.avatar,
      isVerified: updated.isVerified === true,
    };
    persistSSOSession(updatedAuth, updated);
    setUser(updatedAuth);

    const activeId: PostingIdentity = {
      type: 'personal',
      id: updated.id,
      name: updated.name,
      username: updated.username,
      avatar: updated.avatar,
      badge: updated.isVerified ? 'Verified Creator' : 'Creator',
    };
    doSetActiveIdentity(activeId);
    setActiveIdentityState(activeId);
  }, [user, userProfile]);

  const switchIdentity = useCallback((identity: PostingIdentity) => {
    doSetActiveIdentity(identity);
    setActiveIdentityState(identity);
  }, []);

  const isAuthenticated =
    user.authType !== 'guest' &&
    Boolean(user.id);

  return (
    <AuthContext.Provider
      value={{
        user,
        userProfile,
        activeIdentity,
        isAuthenticated,
        isSupabaseConnected,
        isPasswordRecovery,
        dismissPasswordRecovery,
        sessionToken: user.sessionToken || null,
        metfaId: user.metfaId || '',
        authNotification,
        clearAuthNotification,
        resendConfirmation,
        sendPasswordReset,
        completePasswordRecovery,
        requestPhoneOtp,
        verifyPhoneOtp,
        loginPhone,
        loginGmail,
        saveProfileAndEnter,
        signInUser,
        signInWithGoogle,
        logout,
        updateProfile,
        switchIdentity,
        refreshAuth,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export default AuthContext;
