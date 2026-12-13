/**
 * METFA SOCIAL — Authentication Security Fix Verification Suite
 *
 * Verifies:
 * 1. Static source check: zero MetfaPass_* or defaultPassword references remain.
 * 2. Correct email + password sign-in succeeds with a single provider call.
 * 3. Incorrect password sign-in fails closed with zero secondary fallback attempts.
 * 4. Missing, empty, or short passwords are rejected before calling Supabase Auth.
 * 5. Phone authentication uses SMS OTP (signInWithOtp / verifyOtp) with zero derived passwords,
 *    and legacy helpers fail closed without explicit credentials/OTP.
 * 6. Password reset uses resetPasswordForEmail, and updateAccountPassword requires an active recovery session.
 * 7. Profile and session verification mapping (isVerified) defaults to false unless explicitly true in DB.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function installNodeBrowserShim() {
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
}

installNodeBrowserShim();

import { getActiveSupabaseClient, mapSupabaseRowToUserProfile } from '../services/supabaseClient';
import {
  saveProfileAndEnterMetfa,
  signInExistingUser,
  requestPhoneOtp,
  verifyPhoneOtp,
  sendPasswordResetEmail,
  updateAccountPassword,
  ssoLoginWithPhone,
  ssoLoginWithGmail,
  persistSSOSession,
  mapSupabaseUserToAuthUser,
  upsertSupabaseProfile,
  fetchAuthorProfileFromServer,
} from '../services/authService';
import { loginWithPhone, loginWithGmail } from '../utils/socialStore';

async function runTests() {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  const client = getActiveSupabaseClient() as any;

  // Mock database row state
  let mockProfileRow: any = null;
  const createQueryChain = () => {
    const chain: any = {
      select: () => chain,
      insert: (row: any) => {
        mockProfileRow = { ...row };
        return chain;
      },
      update: (row: any) => {
        mockProfileRow = { ...(mockProfileRow || {}), ...row };
        return chain;
      },
      upsert: (row: any) => {
        mockProfileRow = { ...row };
        return chain;
      },
      eq: () => chain,
      maybeSingle: async () => ({ data: mockProfileRow, error: null }),
      single: async () => ({ data: mockProfileRow, error: null }),
    };
    return chain;
  };
  client.from = () => createQueryChain();

  // 1. Static check for predictable password patterns
  await check('Zero MetfaPass_ or defaultPassword patterns in client source', () => {
    const filesToScan = [
      'services/authService.ts',
      'services/supabaseClient.ts',
      'context/AuthContext.tsx',
      'components/AuthModal.tsx',
      'utils/socialStore.ts',
      'App.tsx',
    ];
    for (const rel of filesToScan) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      assert.equal(/MetfaPass_|defaultPassword/i.test(content), false, `Forbidden pattern found in ${rel}`);
    }
  });

  // 2. Correct password sign-in succeeds with a single call
  await check('Correct email/password sign-in succeeds with one provider call', async () => {
    const calls: Array<{ email?: string; password?: string }> = [];
    const sbUser = {
      id: 'user-uuid-1',
      email: 'alice@example.com',
      created_at: '2026-01-01T00:00:00Z',
      app_metadata: { provider: 'email' },
      user_metadata: { full_name: 'Alice', username: 'alice_dev' },
    };
    mockProfileRow = {
      id: 'user-uuid-1',
      display_name: 'Alice',
      username: 'alice_dev',
      is_verified: false,
    };

    client.auth = {
      signInWithPassword: async (creds: any) => {
        calls.push(creds);
        if (creds.email === 'alice@example.com' && creds.password === 'CorrectPass!23') {
          return { data: { user: sbUser, session: { access_token: 'tok-1', user: sbUser } }, error: null };
        }
        return { data: { user: null, session: null }, error: { message: 'Invalid login credentials' } };
      },
      getSession: async () => ({ data: { session: { access_token: 'tok-1', user: sbUser } }, error: null }),
      getUser: async () => ({ data: { user: sbUser }, error: null }),
    };

    const res = await signInExistingUser({
      authMethod: 'gmail',
      identifier: 'alice@example.com',
      password: 'CorrectPass!23',
    });

    assert.equal(res.error, undefined);
    assert.equal(res.user.id, 'user-uuid-1');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].password, 'CorrectPass!23');
  });

  // 3. Incorrect password fails closed with ZERO fallback retries
  await check('Incorrect password fails closed with zero fallback password attempts', async () => {
    const calls: Array<{ email?: string; password?: string }> = [];
    client.auth = {
      signInWithPassword: async (creds: any) => {
        calls.push(creds);
        return { data: { user: null, session: null }, error: { message: 'Invalid login credentials' } };
      },
      getSession: async () => ({ data: { session: null }, error: null }),
      getUser: async () => ({ data: { user: null }, error: null }),
    };

    const res = await signInExistingUser({
      authMethod: 'gmail',
      identifier: 'alice@example.com',
      password: 'WrongPassword!',
    });

    assert.ok(res.error && res.error.includes('Invalid email or password'));
    assert.equal(res.user.authType, 'guest');
    assert.equal(calls.length, 1, 'Must never issue a second fallback signInWithPassword call');
  });

  // 4. Missing/empty/short passwords rejected before provider call
  await check('Empty and short passwords are rejected before calling Supabase Auth', async () => {
    let providerCalled = false;
    client.auth = {
      signInWithPassword: async () => {
        providerCalled = true;
        return { data: { user: null, session: null }, error: null };
      },
      signUp: async () => {
        providerCalled = true;
        return { data: { user: null, session: null }, error: null };
      },
    };

    const emptySignIn = await signInExistingUser({
      authMethod: 'gmail',
      identifier: 'alice@example.com',
      password: '   ',
    });
    assert.ok(emptySignIn.error);
    assert.equal(providerCalled, false);

    const emptySignUp = await saveProfileAndEnterMetfa({
      authMethod: 'gmail',
      identifier: 'new@example.com',
      fullName: 'New User',
      avatar: '',
      password: '',
    });
    assert.ok(emptySignUp.error);
    assert.equal(providerCalled, false);

    const shortSignUp = await saveProfileAndEnterMetfa({
      authMethod: 'gmail',
      identifier: 'new@example.com',
      fullName: 'New User',
      avatar: '',
      password: '123',
    });
    assert.ok(shortSignUp.error && shortSignUp.error.includes('at least 6'));
    assert.equal(providerCalled, false);

    const legacyEmail = await ssoLoginWithGmail('new@example.com', 'New User');
    assert.ok(legacyEmail.error);
    assert.equal(providerCalled, false);

    await assert.rejects(() => loginWithGmail('new@example.com', 'New User'));
  });

  // 5. Phone auth rejects password flows and uses OTP cleanly
  await check('Phone auth rejects derived passwords and executes SMS OTP flow', async () => {
    let otpSignInPayload: any = null;
    let otpVerifyPayload: any = null;
    const sbPhoneUser = {
      id: 'phone-user-1',
      phone: '+15551234567',
      created_at: '2026-01-01T00:00:00Z',
      app_metadata: { provider: 'phone' },
      user_metadata: { full_name: 'Phone Creator', username: 'phone_creator' },
    };
    mockProfileRow = null;

    client.auth = {
      signInWithOtp: async (payload: any) => {
        otpSignInPayload = payload;
        return { data: {}, error: null };
      },
      verifyOtp: async (payload: any) => {
        otpVerifyPayload = payload;
        return { data: { user: sbPhoneUser, session: { access_token: 'tok-phone', user: sbPhoneUser } }, error: null };
      },
      getSession: async () => ({ data: { session: { access_token: 'tok-phone', user: sbPhoneUser } }, error: null }),
      getUser: async () => ({ data: { user: sbPhoneUser }, error: null }),
    };

    const legacyPhone = await ssoLoginWithPhone('+15551234567', 'Phone Creator');
    assert.ok(legacyPhone.error);
    await assert.rejects(() => loginWithPhone('+15551234567', 'Phone Creator'));

    const directPhoneSignIn = await signInExistingUser({
      authMethod: 'phone',
      identifier: '+15551234567',
      password: 'anything',
    });
    assert.ok(directPhoneSignIn.error);

    const otpReq = await requestPhoneOtp({
      phone: '+1 555 123 4567',
      isSignUp: true,
      fullName: 'Phone Creator',
    });
    assert.equal(otpReq.success, true);
    assert.equal(otpSignInPayload.phone, '+15551234567');
    assert.equal(otpSignInPayload.password, undefined);

    const otpVerify = await verifyPhoneOtp({
      phone: '+1 555 123 4567',
      token: '123456',
      fullName: 'Phone Creator',
    });
    assert.equal(otpVerify.error, undefined);
    assert.equal(otpVerify.user.id, 'phone-user-1');
    assert.equal(otpVerifyPayload.type, 'sms');
    assert.equal(otpVerifyPayload.token, '123456');
  });

  // 6. Password reset and recovery session enforcement
  await check('Password reset invokes resetPasswordForEmail and recovery requires active session', async () => {
    let resetArgs: any = null;
    let updatedPasswordValue: string | null = null;
    let activeSession: any = null;

    client.auth = {
      resetPasswordForEmail: async (email: string, opts: any) => {
        resetArgs = { email, opts };
        return { data: {}, error: null };
      },
      getSession: async () => ({ data: { session: activeSession }, error: null }),
      updateUser: async ({ password }: any) => {
        updatedPasswordValue = password;
        return { data: { user: activeSession?.user || null }, error: null };
      },
    };

    const resetRes = await sendPasswordResetEmail('RecoverMe@Example.com');
    assert.equal(resetRes.success, true);
    assert.equal(resetArgs.email, 'recoverme@example.com');

    // No session -> rejected
    const noSessionUpdate = await updateAccountPassword('NewStrongPass!9');
    assert.equal(noSessionUpdate.success, false);
    assert.equal(updatedPasswordValue, null);

    // Active recovery session -> succeeds
    activeSession = { user: { id: 'recover-uuid-1' }, access_token: 'recovery-tok' };
    const activeUpdate = await updateAccountPassword('NewStrongPass!9');
    assert.equal(activeUpdate.success, true);
    assert.equal(updatedPasswordValue, 'NewStrongPass!9');
  });

  // 7. isVerified never defaults to true
  await check('isVerified remains false by default and only reflects trusted true values', async () => {
    const mappedNull = mapSupabaseRowToUserProfile({ id: 'u1', username: 'u1', is_verified: null });
    assert.equal(mappedNull.isVerified, false);

    const mappedTrue = mapSupabaseRowToUserProfile({ id: 'u2', username: 'u2', is_verified: true });
    assert.equal(mappedTrue.isVerified, true);

    mockProfileRow = null;
    let insertedRow: any = null;
    client.from = () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mockProfileRow, error: null }) }) }),
      upsert: (row: any) => {
        insertedRow = row;
        mockProfileRow = row;
        return { select: () => ({ single: async () => ({ data: row, error: null }) }) };
      },
    });
    client.auth = {
      getUser: async () => ({ data: { user: { id: 'u3' } }, error: null }),
    };

    const created = await upsertSupabaseProfile('u3', { name: 'U3', username: 'u3' });
    assert.equal(insertedRow.is_verified, false);
    assert.equal(created?.isVerified, false);

    const { authUser, userProfile } = await mapSupabaseUserToAuthUser(
      { id: 'u3', email: 'u3@example.com', created_at: '2026-01-01T00:00:00Z', user_metadata: {} } as any,
      null
    );
    assert.equal(authUser.isVerified, false);
    assert.equal(userProfile.isVerified, false);

    persistSSOSession(authUser, userProfile);
    const cachedAuth = JSON.parse((globalThis as any).localStorage.getItem('metfa_auth_user_v2'));
    assert.equal(cachedAuth.isVerified, false);

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        success: true,
        profile: { id: 'u4', name: 'U4', username: 'u4' },
      }),
    })) as any;
    try {
      const serverProfile = await fetchAuthorProfileFromServer('u4');
      assert.equal(serverProfile?.isVerified, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  console.log(`\nALL ${passed} AUTH SECURITY VERIFICATION CHECKS PASSED.`);
}

runTests().catch((err) => {
  console.error('Auth security verification failed:', err);
  process.exit(1);
});
