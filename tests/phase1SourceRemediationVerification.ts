/**
 * METFA SOCIAL — Phase 1 Source Code Safety Remediation Verification Suite
 *
 * Tests Phase 1 source-code changes locally via mocked Supabase clients,
 * fetch shims, localStorage shims, and static source/contract assertions.
 *
 * NOTE:
 *  - Live Supabase PostgreSQL mutations/triggers/RLS, live SMS OTP, and live
 *    Google OAuth are NOT executed in this local suite and must be reported
 *    separately as NOT EXECUTED.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function installBrowserShim() {
  const store = new Map<string, string>();
  const storageShim = {
    get length() {
      return store.size;
    },
    key(index: number): string | null {
      return Array.from(store.keys())[index] ?? null;
    },
    getItem(key: string): string | null {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      store.set(key, String(value));
    },
    removeItem(key: string): void {
      store.delete(key);
    },
    clear(): void {
      store.clear();
    },
  };

  (globalThis as any).CustomEvent = class CustomEventShim {
    type: string;
    detail: any;
    constructor(type: string, init?: { detail?: any }) {
      this.type = type;
      this.detail = init?.detail;
    }
  };

  (globalThis as any).localStorage = storageShim;
  (globalThis as any).sessionStorage = storageShim;
  (globalThis as any).window = {
    location: { origin: 'https://metfa.example.test', href: 'https://metfa.example.test/' },
    localStorage: storageShim,
    sessionStorage: storageShim,
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
    __ENV__: {
      VITE_SUPABASE_URL: 'https://test-project.supabase.co',
      VITE_SUPABASE_ANON_KEY: 'test-anon-key-placeholder-1234567890',
    },
  };
  return store;
}

const storageStore = installBrowserShim();

async function runTests() {
  const { getActiveSupabaseClient } = await import('../services/supabaseClient');
  const {
    fetchAuthorProfileFromServer,
    fetchSupabaseProfileWithStatus,
    upsertSupabaseProfileDetailed,
    mapSupabaseUserToAuthUser,
    signInExistingUser,
  } = await import('../services/authService');

  const rootDir = process.cwd();
  const readSource = (relPath: string) => fs.readFileSync(path.join(rootDir, relPath), 'utf8');

  let passed = 0;
  const check = async (label: string, fn: () => Promise<void> | void) => {
    storageStore.clear();
    await fn();
    passed += 1;
    console.log(`PASS: ${label}`);
  };

  // A1. Distinguish real public.profiles rows from synthetic auth.users metadata responses
  await check('A1. Synthetic /api/authors/:id response never counts as an existing public.profiles row', async () => {
    const client = getActiveSupabaseClient() as any;
    client.from = () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: null,
            error: { message: 'RLS temporary lookup failure' },
          }),
        }),
      }),
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        success: true,
        existsInProfiles: false,
        isSyntheticFallback: true,
        lookupStatus: 'synthetic',
        profile: {
          id: 'auth-only-user',
          name: 'Auth Meta Only',
          username: 'auth_meta_only',
          isVerified: false,
          existsInProfiles: false,
          isSyntheticFallback: true,
          lookupStatus: 'synthetic',
        },
      }),
    })) as any;

    try {
      const serverRes = await fetchAuthorProfileFromServer('auth-only-user');
      assert.equal(serverRes?.existsInProfiles, false);
      assert.equal(serverRes?.isSyntheticFallback, true);
      assert.equal(serverRes?.lookupStatus, 'synthetic');
      assert.equal(serverRes?.isVerified, false);

      const statusRes = await fetchSupabaseProfileWithStatus('auth-only-user');
      assert.equal(statusRes.existsInProfiles, false);
      assert.equal(statusRes.isSyntheticFallback, true);
      assert.equal(statusRes.lookupStatus, 'synthetic');
      assert.equal(statusRes.profile, null);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // A2. Concurrent lookup deduplication
  await check('A2. Concurrent fetchSupabaseProfileWithStatus calls for same userId deduplicate DB queries', async () => {
    const client = getActiveSupabaseClient() as any;
    let queryCount = 0;
    client.from = () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            queryCount += 1;
            await new Promise((r) => setTimeout(r, 20));
            return {
              data: {
                id: 'dedup-user-1',
                display_name: 'Dedup User',
                username: 'dedup_user',
                is_verified: true,
              },
              error: null,
            };
          },
        }),
      }),
    });
    client.auth = {
      getUser: async () => ({ data: { user: { id: 'dedup-user-1', user_metadata: {} } }, error: null }),
    };

    const [r1, r2, r3] = await Promise.all([
      fetchSupabaseProfileWithStatus('dedup-user-1'),
      fetchSupabaseProfileWithStatus('dedup-user-1'),
      fetchSupabaseProfileWithStatus('dedup-user-1'),
    ]);

    assert.equal(queryCount, 1);
    assert.equal(r1.existsInProfiles, true);
    assert.equal(r2.lookupStatus, 'found');
    assert.equal(r3.profile?.isVerified, true);
  });

  // A3. server.ts /api/authors/:id semantics
  await check('A3. server.ts /api/authors/:id separates real rows, synthetic fallbacks, errors, and avoids email local-part leak', () => {
    const serverSrc = readSource('server.ts');
    assert.match(serverSrc, /existsInProfiles,\s*isSyntheticFallback,\s*lookupStatus/);
    assert.match(serverSrc, /if\s*\(\s*profilesQueryError\s*\)\s*\{[\s\S]*?res\.status\(503\)/);
    assert.doesNotMatch(serverSrc, /authUserData\?\.email\?\.split\("@"\)\[0\]/);
  });

  // B1. upsertSupabaseProfileDetailed fails closed when pre-check SELECT errors
  await check('B1. upsertSupabaseProfileDetailed fails closed on pre-check SELECT error without writing or overwriting is_verified', async () => {
    const client = getActiveSupabaseClient() as any;
    let upsertCalled = false;
    client.from = () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: null,
            error: { message: 'connection timeout' },
          }),
        }),
      }),
      upsert: () => {
        upsertCalled = true;
        return { select: () => ({ single: async () => ({ data: null, error: null }) }) };
      },
    });

    const res = await upsertSupabaseProfileDetailed('verified-existing-1', {
      name: 'Attempt Update',
      username: 'attempt_update',
    });

    assert.equal(upsertCalled, false);
    assert.equal(res.persisted, false);
    assert.equal(res.profile, null);
    assert.match(res.error || '', /connection timeout/);
  });

  // B2. upsertSupabaseProfileDetailed rejects newly inserted row if DB returns is_verified = true
  await check('B2. upsertSupabaseProfileDetailed rejects newly created row if DB unexpectedly returns is_verified=true', async () => {
    const client = getActiveSupabaseClient() as any;
    client.from = () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: null, error: null }),
        }),
      }),
      upsert: (row: any) => ({
        select: () => ({
          single: async () => ({
            data: { ...row, is_verified: true },
            error: null,
          }),
        }),
      }),
    });

    const res = await upsertSupabaseProfileDetailed('unsafe-db-default-user', {
      name: 'New User',
      username: 'new_user',
    });

    assert.equal(res.persisted, false);
    assert.equal(res.profile, null);
    assert.match(res.error || '', /marked verified unexpectedly/i);
  });

  // B3. mapSupabaseUserToAuthUser skips profile write when lookup errored, and signInExistingUser preserves active session without faking localStorage persistence
  await check('B3. mapSupabaseUserToAuthUser & signInExistingUser preserve auth session on DB error without faking localStorage DB cache', async () => {
    const client = getActiveSupabaseClient() as any;
    let upsertInvoked = false;
    client.from = () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: null, error: { message: 'profiles table unavailable' } }),
        }),
      }),
      upsert: () => {
        upsertInvoked = true;
        return { select: () => ({ single: async () => ({ data: null, error: null }) }) };
      },
    });
    client.auth = {
      signInWithPassword: async () => ({
        data: {
          user: { id: 'signed-in-no-profile-1', email: 'user@example.com', user_metadata: { full_name: 'Real User' } },
          session: { access_token: 'tok-123', expires_at: 9999999999 },
        },
        error: null,
      }),
      getSession: async () => ({
        data: { session: { access_token: 'tok-123', expires_at: 9999999999 } },
        error: null,
      }),
      getUser: async () => ({
        data: {
          user: { id: 'signed-in-no-profile-1', email: 'user@example.com', user_metadata: { full_name: 'Real User' } },
        },
        error: null,
      }),
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false, status: 503, json: async () => ({ success: false }) })) as any;

    try {
      const signInRes = await signInExistingUser({
        authMethod: 'gmail',
        identifier: 'user@example.com',
        password: 'ValidPassword123!',
      });

      assert.equal(upsertInvoked, false);
      assert.equal(signInRes.error, undefined);
      assert.equal(signInRes.user.id, 'signed-in-no-profile-1');
      assert.equal(signInRes.user.authType, 'email');
      assert.equal(signInRes.profilePersisted, false);
      assert.ok(signInRes.profilePersistenceError);
      assert.equal(storageStore.get('metfa_user_profile_v2'), undefined);

      // Direct mapSupabaseUserToAuthUser check on lookup error
      const mapped = await mapSupabaseUserToAuthUser(
        { id: 'signed-in-no-profile-2', email: 'u2@example.com', user_metadata: {} } as any,
        null,
        {
          profile: null,
          existsInProfiles: false,
          isSyntheticFallback: false,
          lookupStatus: 'error',
          error: 'Simulated DB lookup failure',
        }
      );
      assert.equal(mapped.profilePersisted, false);
      assert.match(mapped.profilePersistenceError || '', /Simulated DB lookup failure/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // B4. AuthContext.tsx fail-closed & single-pass resolution contract
  await check('B4. AuthContext.tsx uses single deduplicated resolution, keeps session active, and fails closed in updateProfile without throwing', () => {
    const authCtxSrc = readSource('context/AuthContext.tsx');
    assert.match(authCtxSrc, /inFlightSessionResolutionRef/);
    assert.match(authCtxSrc, /upsertSupabaseProfileDetailed\(realUserId,\s*sanitizedUpdates\)/);
    assert.doesNotMatch(authCtxSrc, /fetchSupabaseProfile\(realUserId\)/);
    assert.match(authCtxSrc, /if\s*\(profilePersisted\)\s*\{[\s\S]*?persistSSOSession\(authUser,\s*mappedProfile\)/);
    assert.match(authCtxSrc, /if\s*\(!upsertRes\.persisted\s*\|\|\s*!upsertRes\.profile\)\s*\{[\s\S]*?title:\s*'Profile Update Failed'[\s\S]*?return;/);
  });

  // C. Creator Profile API & V2CreatorModule fail-closed checks
  await check('C. Creator Profile API & V2CreatorModule enforce DB persistence and ignore client tier/multiplier escalation', () => {
    const serverSrc = readSource('server.ts');
    const creatorModuleSrc = readSource('components/v2/modules/V2CreatorModule.tsx');

    // server.ts checks
    assert.match(serverSrc, /app\.post\("\/api\/v2\/creator\/profiles",requireAuth/);
    assert.match(serverSrc, /insertedRow\.is_verified!==false/);
    assert.doesNotMatch(serverSrc, /tier:\s*tier\s*\|\|\s*"VERIFIED"/);
    assert.doesNotMatch(serverSrc, /inMem\?\.tier/);
    assert.match(serverSrc, /tier:savedProfileRow\.is_verified===true\?"VERIFIED"/);

    // V2CreatorModule.tsx checks
    assert.doesNotMatch(creatorModuleSrc, /tier:\s*reviewInitialTier/);
    assert.doesNotMatch(creatorModuleSrc, /qualityMultiplier:\s*reviewMultiplier/);
    assert.match(creatorModuleSrc, /if\s*\(!res\.ok\s*\|\|\s*!data\?\.success\s*\|\|\s*!data\?\.persisted\s*\|\|\s*!data\?\.profile\)/);
  });

  // D & E. False admin approval removal & strict === true verification checks
  await check('D/E. V2VerifiedModule removes client ADMIN fallback, server returns 501 for VERIFICATION, and services use strict === true', () => {
    const verifiedModuleSrc = readSource('components/v2/modules/V2VerifiedModule.tsx');
    const serverSrc = readSource('server.ts');
    const messagingSrc = readSource('services/messagingService.ts');
    const followSrc = readSource('services/followService.ts');

    assert.doesNotMatch(verifiedModuleSrc, /actor_role:\s*'ADMIN'/);
    assert.doesNotMatch(verifiedModuleSrc, /v2AdminEngine\.decideApproval/);
    assert.match(verifiedModuleSrc, /DB Persistence Pending/);

    assert.match(serverSrc, /targetItem\?\.category==="VERIFICATION"\|\|itemId\.startsWith\("appr_verif_"\)/);
    assert.match(serverSrc, /res\.status\(501\)\.json\(\{success:false,persisted:false,category:"VERIFICATION"/);

    assert.doesNotMatch(messagingSrc, /Boolean\([^\n]*is_verified\)/);
    assert.doesNotMatch(followSrc, /(?:Boolean\(|!!)[^\n]*is_verified/);
    assert.match(messagingSrc, /isVerified:\s*row\.sender\.is_verified === true/);
    assert.match(followSrc, /isVerified:\s*p\?\.is_verified === true/);
  });

  // F. Follow functionality preserved
  await check('F. Follow tables, follow counts, and follow workflows remain intact in followService.ts', () => {
    const followSrc = readSource('services/followService.ts');
    assert.match(followSrc, /from\('user_follows'\)/);
    assert.match(followSrc, /reconcileProfileFollowCounts/);
    assert.match(followSrc, /request_or_follow_user/);
    assert.match(followSrc, /respond_to_follow_request/);
  });

  console.log(`\nALL ${passed} PHASE 1 SOURCE REMEDIATION CHECKS PASSED.`);
  console.log('NOTE: Live Supabase DB execution, SMS OTP delivery, and Google OAuth were NOT EXECUTED in this local test run.');
}

runTests().catch((err) => {
  console.error('Phase 1 source remediation tests failed:', err);
  process.exit(1);
});
