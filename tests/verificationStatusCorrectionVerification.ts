/**
 * METFA SOCIAL — Verification Status Correction Test Suite
 *
 * Covers (via mocked Supabase/fetch/DOM shims and static SQL/source assertions —
 * live Supabase PostgreSQL execution is reported separately as NOT EXECUTED when
 * no live DB credentials exist):
 *  1. New-account defaults (SQL schema/migration/trigger + client upsert & user mapping)
 *  2. Existing verified accounts preserved (SQL migration safety + upsert omission + mappers)
 *  3. Missing profile row / missing verification field (server response, post/reel/comment mappers)
 *  4. NULL / undefined / non-boolean values (all client/server normalizers)
 *  5. Profile updates cannot self-promote isVerified (upsertSupabaseProfile, AuthContext, SQL trigger)
 *  6. Feed & Reels author mapping accuracy (postService, reelService, engagementService, social/index)
 *  7. Page verification preserved & CreatePageModal untouched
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
}

installBrowserShim();

async function runTests() {
  const { getActiveSupabaseClient, mapSupabaseRowToUserProfile } = await import(
    '../services/supabaseClient'
  );
  const {
    upsertSupabaseProfile,
    mapSupabaseUserToAuthUser,
    fetchAuthorProfileFromServer,
    persistSSOSession,
    getActiveSSOUser,
  } = await import('../services/authService');
  const { mapSupabaseRowToCommunityPost, fetchAuthorProfileById } = await import(
    '../services/postService'
  );
  const { mapSupabaseRowToReel, convertCommunityPostToReel, fetchPersistentReels } = await import(
    '../services/reelService'
  );
  const { mapRowToPostComment } = await import('../services/engagementService');
  const { createSocialPage, getPages } = await import('../utils/socialStore');

  let passed = 0;
  const check = async (label: string, fn: () => Promise<void> | void) => {
    await fn();
    passed += 1;
    console.log(`PASS: ${label}`);
  };

  const rootDir = process.cwd();
  const readSource = (relPath: string) => fs.readFileSync(path.join(rootDir, relPath), 'utf8');

  // 1. New-account defaults (SQL + client)
  await check('1. New-account defaults: schema.sql, migration, and client upsert default to false', async () => {
    const schemaSql = readSource('supabase/schema.sql');
    const migrationSql = readSource('supabase/migrations/20261130_profile_verification_defaults.sql');

    assert.match(schemaSql, /is_verified BOOLEAN DEFAULT false/);
    assert.doesNotMatch(schemaSql, /is_verified BOOLEAN DEFAULT true/);
    assert.match(schemaSql, /CREATE OR REPLACE FUNCTION public\.handle_new_user\(\)[\s\S]*is_verified[\s\S]*VALUES\([\s\S]*false|VALUES\s*\([\s\S]*?false\s*\)/);
    assert.match(migrationSql, /ALTER TABLE public\.profiles\s+ALTER COLUMN is_verified SET DEFAULT false;/);

    const client = getActiveSupabaseClient() as any;
    let capturedUpsertPayload: any = null;
    client.from = () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
      upsert: (row: any) => {
        capturedUpsertPayload = row;
        return { select: () => ({ single: async () => ({ data: { ...row }, error: null }) }) };
      },
    });
    client.auth = {
      getUser: async () => ({ data: { user: { id: 'new-user-1' } }, error: null }),
    };

    // Even if caller passes isVerified: true for a brand-new profile row, client must force false
    const created = await upsertSupabaseProfile('new-user-1', {
      name: 'New User',
      username: 'new_user',
      isVerified: true,
    });
    assert.equal(capturedUpsertPayload.is_verified, false);
    assert.equal(created?.isVerified, false);

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false, status: 404, json: async () => ({ success: false }) })) as any;
    try {
      const { authUser, userProfile } = await mapSupabaseUserToAuthUser(
        {
          id: 'new-user-1',
          email: 'new@example.com',
          created_at: '2026-11-30T00:00:00Z',
          user_metadata: {},
        } as any,
        null
      );
      assert.equal(authUser.isVerified, false);
      assert.equal(userProfile.isVerified, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // 2. Existing verified accounts preserved
  await check('2. Existing verified accounts preserved in migration, upsert, and mappers', async () => {
    const migrationSql = readSource('supabase/migrations/20261130_profile_verification_defaults.sql');
    assert.doesNotMatch(migrationSql, /UPDATE\s+public\.profiles\s+SET\s+is_verified/i);
    assert.match(migrationSql, /ON CONFLICT\s*\(id\)\s*DO UPDATE/);

    // Verify existing verified row is preserved across mappers
    const verifiedProfile = mapSupabaseRowToUserProfile({
      id: 'verified-1',
      username: 'verified_creator',
      display_name: 'Verified Creator',
      is_verified: true,
    });
    assert.equal(verifiedProfile.isVerified, true);

    const verifiedPost = mapSupabaseRowToCommunityPost({
      id: 'post-ver-1',
      author_id: 'verified-1',
      prompt: 'Verified post',
      post_type: 'text',
      likes_count: 0,
      remix_count: 0,
      comments_count: 0,
      shares_count: 0,
      tags: [],
      feed_type: 'for_you',
      created_at: '2026-11-30T00:00:00Z',
      author: {
        id: 'verified-1',
        display_name: 'Verified Creator',
        username: 'verified_creator',
        is_verified: true,
      },
    } as any);
    assert.equal(verifiedPost.author.isVerified, true);

    const verifiedReel = mapSupabaseRowToReel({
      id: 'reel-ver-1',
      author_id: 'verified-1',
      video_src: 'https://cdn.example.com/verified.mp4',
      author: {
        id: 'verified-1',
        display_name: 'Verified Creator',
        username: 'verified_creator',
        is_verified: true,
      },
    });
    assert.equal(verifiedReel.author.isVerified, true);

    const verifiedComment = mapRowToPostComment({
      id: 'cmt-ver-1',
      user_id: 'verified-1',
      content: 'Hello',
      profiles: {
        display_name: 'Verified Creator',
        username: 'verified_creator',
        is_verified: true,
      },
    });
    assert.equal(verifiedComment.author.isVerified, true);

    // Updating bio/name on existing verified user MUST omit is_verified from upsert payload
    const client = getActiveSupabaseClient() as any;
    let updatePayload: any = null;
    const existingDbRow = {
      id: 'verified-1',
      display_name: 'Verified Creator',
      username: 'verified_creator',
      is_verified: true,
    };
    client.from = () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'verified-1' }, error: null }) }) }),
      upsert: (row: any) => {
        updatePayload = row;
        return {
          select: () => ({
            single: async () => ({
              data: { ...existingDbRow, ...row },
              error: null,
            }),
          }),
        };
      },
    });

    const updated = await upsertSupabaseProfile('verified-1', {
      name: 'Verified Creator Updated',
      bio: 'Updated bio',
    });
    assert.equal('is_verified' in updatePayload, false);
    assert.equal(updated?.isVerified, true);
  });

  // 3. Missing profiles / missing verification field
  await check('3. Missing profiles or missing verification field never resolve as verified', async () => {
    const serverSrc = readSource('server.ts');
    assert.match(serverSrc, /isVerified:\s*profileRow\?\.is_verified === true/);
    assert.doesNotMatch(serverSrc, /profileRow\?\.is_verified\s*\?\?\s*true/);

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        success: true,
        profile: {
          id: 'missing-field-user',
          name: 'Fallback Author',
          username: 'fallback_author',
          // isVerified intentionally omitted
        },
      }),
    })) as any;

    try {
      const serverProfile = await fetchAuthorProfileFromServer('missing-field-user');
      assert.equal(serverProfile?.isVerified, false);

      const postAuthor = await fetchAuthorProfileById('missing-field-user-2');
      assert.equal(postAuthor?.is_verified, false);
    } finally {
      globalThis.fetch = origFetch;
    }

    const postMissingAuthor = mapSupabaseRowToCommunityPost({
      id: 'post-missing-author',
      author_id: 'unknown-author-999',
      prompt: 'No joined author',
      post_type: 'text',
      likes_count: 0,
      remix_count: 0,
      comments_count: 0,
      shares_count: 0,
      tags: [],
      feed_type: 'for_you',
      created_at: '2026-11-30T00:00:00Z',
    } as any);
    assert.equal(postMissingAuthor.author.isVerified, false);

    const reelMissingAuthor = mapSupabaseRowToReel({
      id: 'reel-missing-author',
      author_id: 'unknown-author-999',
      video_src: 'https://cdn.example.com/missing.mp4',
    });
    assert.equal(reelMissingAuthor.author.isVerified, false);

    const commentMissingAuthor = mapRowToPostComment({
      id: 'cmt-missing-author',
      user_id: 'unknown-author-999',
      content: 'Missing profile join',
    });
    assert.equal(commentMissingAuthor.author.isVerified, false);
  });

  // 4. NULL, undefined, and non-boolean values
  await check('4. NULL, undefined, and string values evaluate strictly to false', async () => {
    assert.equal(
      mapSupabaseRowToUserProfile({ id: 'u-null', username: 'unull', is_verified: null }).isVerified,
      false
    );
    assert.equal(
      mapSupabaseRowToUserProfile({ id: 'u-undef', username: 'uundef' }).isVerified,
      false
    );
    assert.equal(
      mapSupabaseRowToUserProfile({ id: 'u-str', username: 'ustr', is_verified: 'true' as any }).isVerified,
      false
    );

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        success: true,
        profile: { id: 'u-null-srv', name: 'Null Srv', username: 'nullsrv', isVerified: null },
      }),
    })) as any;

    try {
      const p1 = await fetchAuthorProfileFromServer('u-null-srv');
      assert.equal(p1?.isVerified, false);
      const p2 = await fetchAuthorProfileById('u-null-srv-cache-miss');
      assert.equal(p2?.is_verified, false);
    } finally {
      globalThis.fetch = origFetch;
    }

    const postNull = mapSupabaseRowToCommunityPost({
      id: 'p-null',
      author_id: 'a-null',
      prompt: 'Null author verification',
      post_type: 'text',
      likes_count: 0,
      remix_count: 0,
      comments_count: 0,
      shares_count: 0,
      tags: [],
      feed_type: 'for_you',
      created_at: '2026-11-30T00:00:00Z',
      author: { id: 'a-null', display_name: 'A', username: 'a', is_verified: null as any },
    } as any);
    assert.equal(postNull.author.isVerified, false);

    const reelNull = mapSupabaseRowToReel({
      id: 'r-null',
      author_id: 'a-null',
      video_src: 'https://cdn.example.com/rnull.mp4',
      author: { id: 'a-null', display_name: 'A', username: 'a', is_verified: null },
    });
    assert.equal(reelNull.author.isVerified, false);

    const convertedNull = convertCommunityPostToReel({
      id: 'conv-null',
      author: { id: 'a-null', name: 'A', username: 'a', avatar: '', isVerified: undefined as any },
      prompt: 'Video',
      videoSrc: 'https://cdn.example.com/conv.mp4',
      postType: 'video',
      likesCount: 0,
      remixCount: 0,
      commentsCount: 0,
      sharesCount: 0,
      tags: [],
      feedType: 'for_you',
      createdAt: 'Just now',
    });
    assert.ok(convertedNull);
    assert.equal(convertedNull.author.isVerified, false);

    const commentNull = mapRowToPostComment({
      id: 'c-null',
      user_id: 'a-null',
      content: 'hi',
      profiles: { display_name: 'A', username: 'a', is_verified: null },
    });
    assert.equal(commentNull.author.isVerified, false);

    // persistSSOSession + getActiveSSOUser (tested in local mode by clearing __ENV__ temporarily)
    const savedEnv = (globalThis as any).window.__ENV__;
    (globalThis as any).window.__ENV__ = {};
    try {
      persistSSOSession({
        id: 'local-1',
        metfaId: 'MID-LOC-1',
        name: 'Local One',
        username: 'local_one',
        authType: 'email',
        phoneOrEmail: 'l@example.com',
        avatar: '',
        sessionToken: 'tok',
        tokenExpiry: Date.now() + 60000,
        createdAt: '2026-11-30',
        isVerified: 'true' as any,
      });
      const activeLocal = getActiveSSOUser();
      assert.equal(activeLocal.isVerified, false);
    } finally {
      (globalThis as any).window.__ENV__ = savedEnv;
    }
  });

  // 5. Profile updates cannot self-promote isVerified
  await check('5. Profile updates reject client self-promotion in upsertSupabaseProfile, AuthContext, and DB trigger', async () => {
    const client = getActiveSupabaseClient() as any;
    let sentRow: any = null;
    const unverifiedRow = {
      id: 'unverified-1',
      display_name: 'Normal User',
      username: 'normal_user',
      is_verified: false,
    };
    client.from = () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'unverified-1' }, error: null }) }) }),
      upsert: (row: any) => {
        sentRow = row;
        return {
          select: () => ({
            single: async () => ({
              data: { ...unverifiedRow, ...row },
              error: null,
            }),
          }),
        };
      },
    });

    const res = await upsertSupabaseProfile('unverified-1', {
      name: 'Self Promote Attempt',
      isVerified: true,
    });
    assert.equal('is_verified' in sentRow, false);
    assert.equal(res?.isVerified, false);

    const authContextSrc = readSource('context/AuthContext.tsx');
    assert.match(authContextSrc, /const\s*\{\s*isVerified:\s*_ignoredIsVerified,\s*\.\.\.safeUpdates\s*\}\s*=\s*updates;/);
    assert.match(authContextSrc, /isVerified:\s*current\.isVerified === true/);

    const schemaSql = readSource('supabase/schema.sql');
    assert.match(schemaSql, /CREATE OR REPLACE FUNCTION public\.protect_profile_is_verified\(\)/);
    assert.match(schemaSql, /CREATE TRIGGER on_profiles_protect_is_verified/);
    assert.match(schemaSql, /IF NEW\.is_verified IS TRUE AND OLD\.is_verified IS NOT TRUE THEN\s+RAISE EXCEPTION/);
  });

  // 6. Feed / Reels / Social mapping accuracy
  await check('6. Feed/Reels/Social author mapping has zero ?? true or || true fallbacks', async () => {
    const filesToCheck = [
      'server.ts',
      'services/postService.ts',
      'services/reelService.ts',
      'services/engagementService.ts',
      'services/authService.ts',
      'context/AuthContext.tsx',
      'features/social/index.tsx',
    ];
    for (const rel of filesToCheck) {
      const src = readSource(rel);
      assert.doesNotMatch(src, /(is_verified|isVerified).*(\?\?|\|\|)\s*true/, `Unexpected true fallback in ${rel}`);
    }

    // Exercise fetchPersistentReels server-fallback path with missing/null/true author verification
    const client = getActiveSupabaseClient() as any;
    client.from = () => ({
      select: () => ({
        not: () => ({
          neq: () => ({
            order: () => ({
              range: async () => ({ data: [], error: null }),
            }),
          }),
        }),
      }),
    });
    client.auth = {
      getSession: async () => ({ data: { session: null }, error: null }),
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        posts: [
          {
            id: 'srv-reel-missing',
            author_id: 'a1',
            prompt: 'Missing verification',
            videoSrc: 'https://cdn.example.com/a1.mp4',
            author: { id: 'a1', name: 'A1', username: 'a1' },
          },
          {
            id: 'srv-reel-null',
            author_id: 'a2',
            prompt: 'Null verification',
            videoSrc: 'https://cdn.example.com/a2.mp4',
            author: { id: 'a2', name: 'A2', username: 'a2', is_verified: null },
          },
          {
            id: 'srv-reel-true',
            author_id: 'a3',
            prompt: 'True verification',
            videoSrc: 'https://cdn.example.com/a3.mp4',
            author: { id: 'a3', name: 'A3', username: 'a3', isVerified: true },
          },
        ],
      }),
    })) as any;

    try {
      const { reels } = await fetchPersistentReels();
      const rMissing = reels.find((r) => r.id === 'srv-reel-missing');
      const rNull = reels.find((r) => r.id === 'srv-reel-null');
      const rTrue = reels.find((r) => r.id === 'srv-reel-true');
      assert.equal(rMissing?.author.isVerified, false);
      assert.equal(rNull?.author.isVerified, false);
      assert.equal(rTrue?.author.isVerified, true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // 7. Page verification preserved & CreatePageModal untouched
  await check('7. Page verification (CreatePageModal / socialStore) remains distinct and intact', () => {
    const createPageSrc = readSource('components/CreatePageModal.tsx');
    assert.match(createPageSrc, /isVerified:\s*true/);

    const createdPage = createSocialPage({
      ownerId: 'owner-1',
      name: 'Verified Page Studio',
      username: 'verified_page_studio',
      handle: '@verified_page_studio',
      category: 'Art',
      description: 'Test page verification independence',
      avatar: '',
      coverImage: '',
      isVerified: true,
      tags: ['Art'],
    });
    assert.equal(createdPage.isVerified, true);
    const pages = getPages();
    const found = pages.find((p) => p.id === createdPage.id);
    assert.equal(found?.isVerified, true);
  });

  console.log(`\nALL ${passed} VERIFICATION STATUS CORRECTION CHECKS PASSED.`);
}

runTests().catch((err) => {
  console.error('Verification status correction tests failed:', err);
  process.exit(1);
});
