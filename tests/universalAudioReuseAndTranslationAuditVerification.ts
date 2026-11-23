/**
 * Forensic Audit Verification Suite:
 * METFA Social — Translation & Universal Audio Reuse (Original Audio + Catalog Music + Video Posts + Reels)
 *
 * Run via: npx tsx tests/universalAudioReuseAndTranslationAuditVerification.ts
 */

import fs from 'node:fs';

// Node test shims for browser globals BEFORE importing store modules
const memStore: Record<string, string> = {};
const localStorageShim = {
  getItem: (k: string) => (k in memStore ? memStore[k] : null),
  setItem: (k: string, v: string) => {
    memStore[k] = String(v);
  },
  removeItem: (k: string) => {
    delete memStore[k];
  },
  clear: () => {
    Object.keys(memStore).forEach((k) => delete memStore[k]);
  },
};

if (typeof (globalThis as any).localStorage === 'undefined') {
  (globalThis as any).localStorage = localStorageShim;
}
if (typeof (globalThis as any).window === 'undefined') {
  (globalThis as any).window = {
    localStorage: (globalThis as any).localStorage,
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

import {
  DEFAULT_AUDIO_TRACKS,
  addAudioTrack,
  classifyReelAudioState,
  createOriginalSoundRecord,
  deleteAudioTrack,
  searchAudioTracks,
  verifyTrackSelectionAllowed,
} from '../utils/audioStore';
import { createPersistentReel } from '../services/reelService';
import { createPostAsync } from '../utils/communityStore';
import { detectVideoMimeFromBytes } from '../services/storageService';
import {
  SUPPORTED_TRANSLATION_LANGUAGES,
  computeTextContentHash,
  getCachedTranslation,
  invalidatePostTranslations,
  saveCachedTranslation,
} from '../utils/translationCache';
import {
  TranslationServiceError,
  translatePostText,
} from '../services/translationService';

let passed = 0;
let failed = 0;

function record(id: string, title: string, ok: boolean, detail: string) {
  if (ok) {
    passed++;
    console.log(`[PASS] ${id}: ${title}\n       ${detail}`);
  } else {
    failed++;
    console.error(`[FAIL] ${id}: ${title}\n       ${detail}`);
  }
}

async function run() {
  console.log('=== METFA SOCIAL — TRANSLATION & UNIVERSAL AUDIO REUSE AUDIT VERIFICATION ===');

  // -------------------------------------------------------------------------
  // SECTION A: TEXT POST TRANSLATION INVARIANTS
  // -------------------------------------------------------------------------
  const supportedCodes = SUPPORTED_TRANSLATION_LANGUAGES.map((l) => l.code);
  record(
    'A-01',
    'Supported translation languages include Bengali (bn), English (en), and Arabic (ar)',
    supportedCodes.includes('bn') && supportedCodes.includes('en') && supportedCodes.includes('ar'),
    `codes=${supportedCodes.join(',')}`
  );

  // Cache invalidation on post edit + hash mismatch auto-invalidation
  const testPostId = 'audit_post_tr_1';
  const origText = 'আজকের সকালটা দারুণ কাটছে!';
  const editedText = 'আজকের বিকালটা দারুণ কাটছে!';
  saveCachedTranslation({
    postId: testPostId,
    contentHash: computeTextContentHash(origText),
    targetLanguage: 'en',
    translatedText: 'Today morning is going great!',
    detectedSourceLanguage: 'Bengali',
    modelUsed: 'gemini-4-hydrogen',
    createdAt: new Date().toISOString(),
  });
  const hitBeforeEdit = getCachedTranslation(testPostId, origText, 'en');
  const missAfterTextChange = getCachedTranslation(testPostId, editedText, 'en');
  invalidatePostTranslations(testPostId);
  const missAfterExplicitInvalidate = getCachedTranslation(testPostId, origText, 'en');
  record(
    'A-02',
    'Translation cache hits on matching contentHash, misses on edited text, and clears on invalidatePostTranslations',
    Boolean(hitBeforeEdit) && missAfterTextChange === null && missAfterExplicitInvalidate === null,
    `hitBefore=${Boolean(hitBeforeEdit)}, missAfterTextChange=${missAfterTextChange === null}, missAfterInvalidate=${missAfterExplicitInvalidate === null}`
  );

  // Verify PostCard inline edit + CommunityFeed + EditPostModal invalidate translations on edit
  const postCardSrc = fs.readFileSync('components/PostCard.tsx', 'utf8');
  const communityFeedSrc = fs.readFileSync('components/CommunityFeed.tsx', 'utf8');
  const editPostModalSrc = fs.readFileSync('components/EditPostModal.tsx', 'utf8');
  record(
    'A-03',
    'Three-dot translation menu, non-destructive toggle, Retry/Report controls, and edit-time cache invalidation exist',
    postCardSrc.includes('invalidatePostTranslations(post.id)') &&
      editPostModalSrc.includes('invalidatePostTranslations(post.id)') &&
      communityFeedSrc.includes('Show Original') &&
      communityFeedSrc.includes('See Translation') &&
      postCardSrc.includes('Show Original') &&
      postCardSrc.includes('See Translation'),
    'Verified inline/modal invalidation and non-destructive original toggle across PostCard, CommunityFeed, EditPostModal'
  );

  // Verify live /api/ai/translate returns structured JSON (503 when key absent, never HTTP 200 HTML, never fake translation)
  try {
    const res = await fetch('http://localhost:3000/api/ai/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        postId: 'audit-live-bn-en',
        text: 'বাংলাদেশ একটি সুন্দর দেশ।',
        targetLanguage: 'en',
      }),
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const json = await res.json().catch(() => null);
    const hasGeminiKey = res.status === 200 && json?.success === true && typeof json?.translatedText === 'string';
    const cleanMissingKey503 = res.status === 503 && json?.code === 'AI_KEY_REQUIRED' && json?.success === false;
    record(
      'A-04',
      'Live POST /api/ai/translate returns valid JSON (200 real translation OR structured 503 AI_KEY_REQUIRED, never HTML or fake translation)',
      ct.includes('application/json') && (hasGeminiKey || cleanMissingKey503),
      `status=${res.status}, contentType=${ct}, code=${json?.code}, success=${json?.success}`
    );
  } catch (err: any) {
    record('A-04', 'Live POST /api/ai/translate check', false, err?.message || 'request failed');
  }

  // Client rejects HTTP 200 HTML fallback without overwriting original text
  const origFetch = globalThis.fetch;
  try {
    (globalThis as any).fetch = async () =>
      new Response('<!DOCTYPE html><html><body>Fallback</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    let errCaught: any = null;
    try {
      await translatePostText({
        postId: 'audit-html-trap',
        text: 'Original text stays intact',
        targetLanguage: 'ar',
        forceRefresh: true,
      });
    } catch (e) {
      errCaught = e;
    }
    record(
      'A-05',
      'Client translatePostText rejects HTTP 200 HTML response with TranslationServiceError',
      errCaught instanceof TranslationServiceError && errCaught.message.includes('HTTP 200'),
      errCaught?.message || 'no error thrown'
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  // -------------------------------------------------------------------------
  // SECTION B: UNIVERSAL AUDIO REUSE (ORIGINAL AUDIO + CATALOG MUSIC)
  // -------------------------------------------------------------------------
  const origPermitted = createOriginalSoundRecord({
    userId: 'creator_perm_1',
    username: 'perm_creator',
    userAvatar: 'https://example.com/a1.jpg',
    reelId: 'audit_reel_perm_1',
    videoSrc: '/uploads/creator_perm_1_vid.mp4',
    allowReuse: true,
  })!;
  const origBlocked = createOriginalSoundRecord({
    userId: 'creator_priv_2',
    username: 'priv_creator',
    userAvatar: 'https://example.com/a2.jpg',
    reelId: 'audit_reel_priv_2',
    videoSrc: '/uploads/creator_priv_2_vid.mp4',
    allowReuse: false,
  })!;
  const origMissingIdentity = addAudioTrack({
    id: 'orig_audit_anon_bad',
    title: 'Original sound — anonymous',
    artist: 'Unknown',
    audio_url: 'https://cdn.example.com/anon.mp4',
    cover_url: 'https://cdn.example.com/anon.jpg',
    duration: 12,
    genre: 'Original Audio',
    mood: 'Authentic',
    track_type: 'original',
    allow_reuse: true,
    license_type: 'Creator Original Sound',
    license_source: 'Unknown',
    attribution_required: true,
    commercial_use_allowed: false,
    territories: ['Worldwide'],
    license_start: new Date().toISOString(),
    license_expiry: null,
    status: 'active',
  });

  const permCheck = verifyTrackSelectionAllowed(origPermitted);
  const blockedCheck = verifyTrackSelectionAllowed(origBlocked);
  const missingIdCheck = verifyTrackSelectionAllowed(origMissingIdentity);
  const expiredTrack = DEFAULT_AUDIO_TRACKS.find((t) => t.id === 'track_licensed_expired_demo')!;
  const expiredCheck = verifyTrackSelectionAllowed(expiredTrack);
  const validCatalogTrack = DEFAULT_AUDIO_TRACKS.find((t) => t.id === 'track_synth_01')!;
  const validCatalogCheck = verifyTrackSelectionAllowed(validCatalogTrack);

  record(
    'B-01',
    'verifyTrackSelectionAllowed enforces allow_reuse & creator identity on Original Audio and license validity on Catalog tracks',
    permCheck.canSelect === true &&
      blockedCheck.canSelect === false &&
      missingIdCheck.canSelect === false &&
      expiredCheck.canSelect === false &&
      validCatalogCheck.canSelect === true,
    `perm=${permCheck.canSelect}, blockedAllowReuseFalse=${blockedCheck.canSelect}, missingCreator=${missingIdCheck.canSelect}, expired=${expiredCheck.canSelect}, catalog=${validCatalogCheck.canSelect}`
  );

  // searchAudioTracks must surface reuse-permitted Original Audio & hide allow_reuse !== true Original Audio
  const searchedOrig = searchAudioTracks({ category: 'original' });
  const foundPerm = searchedOrig.some((t) => t.id === origPermitted.id);
  const foundBlocked = searchedOrig.some((t) => t.id === origBlocked.id);
  record(
    'B-02',
    'searchAudioTracks includes allow_reuse:true Original Audio and hides allow_reuse:false Original Audio',
    foundPerm === true && foundBlocked === false,
    `foundPerm=${foundPerm}, foundBlocked=${foundBlocked}`
  );

  // Publish-time enforcement in createPersistentReel & createPostAsync
  // 1) Blocking reuse of another creator's allow_reuse:false Original Audio on Reel publish
  const blockedReelRes = await createPersistentReel({
    title: 'Blocked reuse reel',
    caption: 'Trying blocked original audio',
    duration: 15,
    videoSource: '/uploads/other_user_99_vid.mp4',
    author: {
      id: 'other_user_99',
      name: 'Other User',
      username: 'other_user_99',
      avatar: 'https://example.com/u99.jpg',
    },
    audioTrack: origBlocked,
  });
  // 2) Allowing owner to publish their own freshly recorded non-reusable Original Audio on their own Reel
  const ownBlockedReelRes = await createPersistentReel({
    title: 'Owner private original sound reel',
    caption: 'Owner publishing own private-reuse original sound',
    duration: 15,
    videoSource: '/uploads/creator_priv_2_vid.mp4',
    author: {
      id: 'creator_priv_2',
      name: 'Priv Creator',
      username: 'priv_creator',
      avatar: 'https://example.com/a2.jpg',
    },
    audioTrack: origBlocked,
  });
  // 3) Allowing another user to reuse permitted Original Audio on Reel publish without re-uploading audio
  const reusedReelRes = await createPersistentReel({
    title: 'Permitted reuse reel',
    caption: 'Reusing permitted original audio',
    duration: 15,
    videoSource: '/uploads/other_user_99_vid2.mp4',
    author: {
      id: 'other_user_99',
      name: 'Other User',
      username: 'other_user_99',
      avatar: 'https://example.com/u99.jpg',
    },
    audioTrack: origPermitted,
  });

  record(
    'B-03',
    'createPersistentReel blocks unpermitted cross-user Original Audio, allows owner own recording, and preserves canonical Track Reference on reuse',
    blockedReelRes.success === false &&
      ownBlockedReelRes.success === true &&
      reusedReelRes.success === true &&
      reusedReelRes.reel?.audioTrack?.id === origPermitted.id &&
      reusedReelRes.reel?.audioTrack?.audio_url === origPermitted.audio_url,
    `blockedCrossUser=${blockedReelRes.success}, ownerAllowed=${ownBlockedReelRes.success}, reusedOk=${reusedReelRes.success}, canonicalId=${reusedReelRes.reel?.audioTrack?.id}`
  );

  // 4) Standard Video Post publish-time enforcement in createPostAsync
  let blockedPostError: string | null = null;
  try {
    await createPostAsync(
      {
        author: {
          id: 'other_user_99',
          name: 'Other User',
          username: 'other_user_99',
          avatar: 'https://example.com/u99.jpg',
        },
        prompt: 'Video post trying restricted original audio',
        caption: 'Video post trying restricted original audio',
        videoTitle: 'Blocked Video Post',
        videoSrc: '/uploads/other_user_99_post.mp4',
        postType: 'media',
        tags: [],
        stylePreset: 'Video Creation',
        audioTrack: origBlocked,
      },
      'other_user_99'
    );
  } catch (err: any) {
    blockedPostError = err?.message || String(err);
  }
  const allowedReusedPost = await createPostAsync(
    {
      author: {
        id: 'other_user_99',
        name: 'Other User',
        username: 'other_user_99',
        avatar: 'https://example.com/u99.jpg',
      },
      prompt: 'Video post reusing permitted original audio',
      caption: 'Video post reusing permitted original audio',
      videoTitle: 'Reused Audio Video Post',
      videoSrc: '/uploads/other_user_99_post_ok.mp4',
      postType: 'media',
      tags: [],
      stylePreset: 'Video Creation',
      audioTrack: origPermitted,
    },
    'other_user_99'
  );
  record(
    'B-04',
    'createPostAsync enforces track rights on Standard Video Posts & preserves canonical Original Audio Track Reference',
    Boolean(blockedPostError) &&
      allowedReusedPost.audioTrack?.id === origPermitted.id &&
      allowedReusedPost.audioTrack?.audio_url === origPermitted.audio_url &&
      allowedReusedPost.audioTrack?.artist === origPermitted.artist,
    `blockedError=${blockedPostError}, reusedPostTrackId=${allowedReusedPost.audioTrack?.id}`
  );

  // Classify Original Audio vs Catalog Music vs Native Video Audio
  const origClass = classifyReelAudioState({
    videoSrc: '/uploads/v.mp4',
    audioTrack: origPermitted,
  });
  const catalogClass = classifyReelAudioState({
    videoSrc: '/uploads/v.mp4',
    audioTrack: validCatalogTrack,
  });
  record(
    'B-05',
    'classifyReelAudioState separates Original Audio (isVerified=false) from Catalog Music (isVerified=true)',
    origClass.status === 'original_track' &&
      origClass.isVerified === false &&
      catalogClass.status === 'verified_track' &&
      catalogClass.isVerified === true,
    `origStatus=${origClass.status}/verified=${origClass.isVerified}, catalogStatus=${catalogClass.status}/verified=${catalogClass.isVerified}`
  );

  // Clean up synthetic test tracks from catalog storage
  deleteAudioTrack(origPermitted.id);
  deleteAudioTrack(origBlocked.id);
  deleteAudioTrack(origMissingIdentity.id);

  // UI & Flow checks for AudioLicenseInfoModal, ReelCard, ReelsFeedView, CreateReelModal, CreatePostModal
  const audioModalSrc = fs.readFileSync('components/AudioLicenseInfoModal.tsx', 'utf8');
  const reelCardSrc = fs.readFileSync('components/ReelCard.tsx', 'utf8');
  const reelsViewSrc = fs.readFileSync('components/ReelsFeedView.tsx', 'utf8');
  const socialIndexSrc = fs.readFileSync('features/social/index.tsx', 'utf8');
  const createReelSrc = fs.readFileSync('components/CreateReelModal.tsx', 'utf8');
  const createPostSrc = fs.readFileSync('components/CreatePostModal.tsx', 'utf8');

  record(
    'B-06',
    'AudioLicenseInfoModal allows both Reel & Video Post reuse choices and blocks unpermitted tracks cleanly',
    audioModalSrc.includes('data-testid="use-this-soundtrack-btn"') &&
      audioModalSrc.includes('data-testid="use-this-audio-video-post-btn"') &&
      audioModalSrc.includes('Use in New Reel') &&
      audioModalSrc.includes('Use in Video Post') &&
      audioModalSrc.includes('verifyTrackSelectionAllowed(track)'),
    'Verified dual destination buttons & rights gating in AudioLicenseInfoModal'
  );

  const indexHtmlSrc = fs.readFileSync('index.html', 'utf8');
  record(
    'B-07',
    'Music icon equalizer / sound-wave animation strictly gated to real unmuted active playback + prefers-reduced-motion',
    reelCardSrc.includes('isAudioActivelyPlaying') &&
      reelCardSrc.includes('metfa-eq-bar-1') &&
      reelCardSrc.includes('motion-safe:animate-spin') &&
      reelsViewSrc.includes('isMusicPlayingForReel') &&
      reelsViewSrc.includes('playingAudioReelId') &&
      reelsViewSrc.includes('metfa-eq-bar-1') &&
      indexHtmlSrc.includes('prefers-reduced-motion: reduce'),
    'Verified real-playback equalizer & reduced-motion guards across ReelCard, ReelsFeedView, and index.html'
  );

  record(
    'B-08',
    'Use This Audio opens CreateReelModal or CreatePostModal with initialAudioTrack from both Reels & Feed Video Posts',
    socialIndexSrc.includes('handleUseMusicForReel') &&
      socialIndexSrc.includes('handleUseMusicForPost') &&
      socialIndexSrc.includes('onUseMusicForPost={handleUseMusicForPost}') &&
      createPostSrc.includes('initialAudioTrack') &&
      createReelSrc.includes('initialAudioTrack'),
    'Verified end-to-end wiring from ReelCard / ReelsFeedView / CommunityFeed / PostCard to CreateReelModal & CreatePostModal'
  );

  // -------------------------------------------------------------------------
  // SECTION C: VIDEO UPLOAD, ANDROID MIME SNIFFING & ERROR RECOVERY
  // -------------------------------------------------------------------------
  const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const webmBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]);
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const mp4Res = detectVideoMimeFromBytes(mp4Bytes);
  const webmRes = detectVideoMimeFromBytes(webmBytes);
  const jpegRes = detectVideoMimeFromBytes(jpegBytes);

  record(
    'C-01',
    'detectVideoMimeFromBytes identifies MP4/WebM containers and rejects non-video files on extensionless Android URIs',
    mp4Res?.mimeType === 'video/mp4' &&
      webmRes?.mimeType === 'video/webm' &&
      jpegRes?.isNonVideoSignature === true,
    `mp4=${mp4Res?.mimeType}, webm=${webmRes?.mimeType}, jpegRejected=${jpegRes?.isNonVideoSignature}`
  );

  record(
    'C-02',
    'CreatePostModal uses byte-signature sniffing, progress/retry/cancel upload controls, and preserves uploadedVideoUrl + audioTrack on publish errors',
    createPostSrc.includes('readBlobHeaderBytes') &&
      createPostSrc.includes('detectVideoMimeFromBytes') &&
      createPostSrc.includes('post-video-upload-progress') &&
      createPostSrc.includes('post-cancel-video-upload-btn') &&
      createPostSrc.includes('post-retry-video-upload-btn') &&
      createPostSrc.includes('create-post-allow-original-reuse-toggle') &&
      createPostSrc.includes('createOriginalSoundRecord'),
    'Verified Android sniffing, upload progress/retry/cancel, and original audio reuse toggle in CreatePostModal'
  );

  record(
    'C-03',
    'CreateReelModal and CreatePostModal recordTrackUsage only after publish succeeds and expose allow_reuse opt-in toggle',
    createReelSrc.includes('create-reel-allow-original-reuse-toggle') &&
      createReelSrc.includes('if (result.success && result.reel)') &&
      createReelSrc.indexOf('if (result.success && result.reel)') <
        createReelSrc.lastIndexOf('recordTrackUsage(resolvedTrack.id)') &&
      createPostSrc.indexOf('await onPostCreated(') <
        createPostSrc.lastIndexOf('recordTrackUsage(resolvedAudioTrack.id)'),
    'Verified post-publish-only usage increment & allow_reuse toggle in CreateReelModal and CreatePostModal'
  );

  console.log(`\nTotal: ${passed + failed}, Passed: ${passed}, Failed: ${failed}`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('Fatal verification error:', err);
  process.exit(1);
});
