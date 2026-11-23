/**
 * Storage Provider Abstraction & Registry
 *
 * Separates storage provider integration from video preparation, upload transport,
 * video metadata, and UI playback/publishing components.
 */

import {
  supabase,
  isSupabaseConfigured,
  validateSupabaseConfig,
  getClientAuthToken,
} from './supabaseClient';
import {
  TransportProgressInfo,
  computeTusFileFingerprint,
  createTransportAbortError,
  sendXhrUpload,
  uploadViaTus,
} from './uploadTransport';
import { getPreferredTranslationLanguage } from '../utils/translationCache';

export const SERVER_LOCAL_MAX_BYTES = 35 * 1024 * 1024; // 35 MB matches /api/storage/upload
export const SUPABASE_FREE_MAX_BYTES = 50 * 1024 * 1024; // 50 MB Supabase Free global per-file cap
export const SUPABASE_TUS_THRESHOLD_BYTES = 6 * 1024 * 1024; // Use resumable TUS above 6 MB

export type StorageProviderId = 'supabase' | 'server_local' | 'external_video';

export interface ProviderUploadContext {
  blob: Blob;
  sanitizedFileName: string;
  uniquePath: string;
  mimeType: string;
  determinedType: 'image' | 'video';
  userId?: string;
  visibility?: string | null;
  lastModified?: number;
  signal: AbortSignal;
  isDataUrl?: boolean;
  originalDataUrl?: string;
  readBlobAsDataUrl?: (
    blob: Blob,
    signal: AbortSignal,
    onProgress?: (loaded: number, total: number) => void
  ) => Promise<string>;
  onProgress?: (info: TransportProgressInfo) => void;
  bucketName?: string;
  isPrivateBucket?: boolean;
  upsert?: boolean;
}

export interface ProviderUploadResult {
  url: string;
  storageType: 'supabase' | 'server' | 'indexeddb';
  providerId: StorageProviderId;
  fileName: string;
  sizeBytes?: number;
  mimeType?: string;
}

export interface MediaStorageProvider {
  id: StorageProviderId;
  label: string;
  maxFileBytes: number;
  supportsResumable: boolean;
  isAvailable: () => boolean;
  upload: (ctx: ProviderUploadContext) => Promise<ProviderUploadResult>;
}

/**
 * Resolves the configured Supabase Storage per-file limit honestly.
 * Defaults strictly to Supabase Free's 50 MB limit unless VITE_SUPABASE_MAX_UPLOAD_MB is explicitly set.
 */
export function getConfiguredSupabaseMaxBytes(): number {
  try {
    const metaEnv = typeof import.meta !== 'undefined' ? (import.meta as any).env || {} : {};
    const procEnv = typeof process !== 'undefined' ? process.env || {} : {};
    const rawMb = Number(
      metaEnv.VITE_SUPABASE_MAX_UPLOAD_MB ||
        procEnv.VITE_SUPABASE_MAX_UPLOAD_MB ||
        0
    );
    if (Number.isFinite(rawMb) && rawMb >= 50) {
      return Math.round(rawMb * 1024 * 1024);
    }
  } catch {}
  return SUPABASE_FREE_MAX_BYTES;
}

let customExternalProvider: MediaStorageProvider | null = null;

/**
 * Future integration hook for dedicated video storage/transcoding providers (e.g., Cloudflare Stream, Mux, GCS).
 * Allows swapping providers without modifying Feed, Reels, or Post components.
 */
export function registerMediaStorageProvider(provider: MediaStorageProvider | null): void {
  customExternalProvider = provider;
}

export function getRegisteredExternalProvider(): MediaStorageProvider | null {
  return customExternalProvider;
}

export function formatProviderLimitMessage(params: {
  sizeBytes: number;
  maxBytes: number;
  providerId: StorageProviderId;
  compressionAttempted?: boolean;
}): string {
  const actualMb = (params.sizeBytes / (1024 * 1024)).toFixed(1);
  const limitMb = Math.round(params.maxBytes / (1024 * 1024));
  const isBn = getPreferredTranslationLanguage() === 'bn';

  if (params.providerId === 'supabase' && limitMb <= 50) {
    return isBn
      ? `ভিডিওটির আকার (${actualMb} MB) বর্তমান ক্লাউড স্টোরেজ সীমা (${limitMb} MB — Supabase Free) অতিক্রম করেছে। ছোট বা হালকা ভিডিও নির্বাচন করুন।`
      : `This video (${actualMb} MB) still exceeds the current ${limitMb} MB cloud storage limit (Supabase Free plan maximum). Please select a shorter clip.`;
  }

  return isBn
    ? `ভিডিওটির আকার (${actualMb} MB) বর্তমান আপলোড সীমা (${limitMb} MB) অতিক্রম করেছে। ছোট বা কম দৈর্ঘ্যের ভিডিও বেছে নিন।`
    : `This video (${actualMb} MB) exceeds the current ${limitMb} MB upload limit. Please select a shorter clip.`;
}

export const supabaseStorageProvider: MediaStorageProvider = {
  id: 'supabase',
  label: 'Supabase Storage',
  get maxFileBytes() {
    return getConfiguredSupabaseMaxBytes();
  },
  supportsResumable: true,
  isAvailable: () => isSupabaseConfigured(),
  upload: async (ctx: ProviderUploadContext): Promise<ProviderUploadResult> => {
    const sbConfig = validateSupabaseConfig();
    if (!sbConfig) {
      throw new Error('Supabase storage is not configured.');
    }
    const bucketName = ctx.bucketName || 'posts';
    const shouldUpsert = ctx.upsert !== undefined ? ctx.upsert : !ctx.isPrivateBucket;
    const maxBytes = getConfiguredSupabaseMaxBytes();
    if (ctx.blob.size > maxBytes) {
      throw new Error(
        formatProviderLimitMessage({
          sizeBytes: ctx.blob.size,
          maxBytes,
          providerId: 'supabase',
        })
      );
    }

    const encodedPath = ctx.uniquePath.split('/').map(encodeURIComponent).join('/');
    const resolveObjectResultUrl = (): string => {
      if (ctx.isPrivateBucket) {
        // Private buckets (e.g. 'messages') store the relative storage object path for signed-URL resolution
        return ctx.uniquePath;
      }
      const { data: publicUrlData } = (supabase as any).storage
        .from(bucketName)
        .getPublicUrl(ctx.uniquePath);
      return (
        publicUrlData?.publicUrl ||
        `${sbConfig.url}/storage/v1/object/public/${bucketName}/${encodedPath}`
      );
    };

    const authToken = await getClientAuthToken().catch(() => null);
    const hasAuthenticatedJwt = Boolean(authToken && authToken !== sbConfig.key);

    // Use resumable TUS v1.0.0 for videos or large files > 6 MB when browser supports fetch/XHR
    const canRunTus =
      ctx.blob.size > SUPABASE_TUS_THRESHOLD_BYTES &&
      typeof XMLHttpRequest !== 'undefined' &&
      typeof fetch !== 'undefined' &&
      hasAuthenticatedJwt;

    if (canRunTus) {
      const fingerprintKey = computeTusFileFingerprint({
        userId: ctx.userId,
        bucketName,
        fileName: ctx.sanitizedFileName,
        sizeBytes: ctx.blob.size,
        mimeType: ctx.mimeType,
        lastModified: ctx.lastModified,
      });

      await uploadViaTus({
        endpoint: `${sbConfig.url}/storage/v1/upload/resumable`,
        blob: ctx.blob,
        fileName: ctx.sanitizedFileName,
        mimeType: ctx.mimeType,
        objectPath: ctx.uniquePath,
        bucketName,
        fingerprintKey,
        upsert: shouldUpsert,
        signal: ctx.signal,
        onProgress: ctx.onProgress,
        getAuthHeaders: async (forceRefresh = false) => {
          const refreshedToken = await getClientAuthToken(forceRefresh).catch(() => null);
          return {
            apikey: sbConfig.key,
            Authorization: `Bearer ${refreshedToken || authToken || sbConfig.key}`,
          };
        },
      });

      ctx.onProgress?.({
        stage: 'done',
        percent: 100,
        loadedBytes: ctx.blob.size,
        totalBytes: ctx.blob.size,
      });

      return {
        url: resolveObjectResultUrl(),
        storageType: 'supabase',
        providerId: 'supabase',
        fileName: ctx.sanitizedFileName,
        sizeBytes: ctx.blob.size,
        mimeType: ctx.mimeType,
      };
    }

    // Standard single-request XHR upload for files <= 6 MB or non-JWT contexts
    if (typeof XMLHttpRequest !== 'undefined') {
      const uploadEndpoint = `${sbConfig.url}/storage/v1/object/${bucketName}/${encodedPath}`;
      const xhrHeaders: Record<string, string> = {
        apikey: sbConfig.key,
        Authorization: `Bearer ${authToken || sbConfig.key}`,
        'cache-control': '3600',
        'Content-Type': ctx.mimeType,
      };
      if (shouldUpsert) {
        xhrHeaders['x-upsert'] = 'true';
      }

      const xhrRes = await sendXhrUpload({
        url: uploadEndpoint,
        method: 'POST',
        headers: xhrHeaders,
        body: ctx.blob,
        signal: ctx.signal,
        totalBytes: ctx.blob.size,
        onProgress: ctx.onProgress,
        progressBasePercent: 5,
        progressMaxPercent: 95,
      });

      if (ctx.signal.aborted) throw createTransportAbortError();

      if (xhrRes.status >= 200 && xhrRes.status < 300) {
        ctx.onProgress?.({
          stage: 'done',
          percent: 100,
          loadedBytes: ctx.blob.size,
          totalBytes: ctx.blob.size,
        });
        return {
          url: resolveObjectResultUrl(),
          storageType: 'supabase',
          providerId: 'supabase',
          fileName: ctx.sanitizedFileName,
          sizeBytes: ctx.blob.size,
          mimeType: ctx.mimeType,
        };
      }

      let parsedMsg = '';
      try {
        const errBody = JSON.parse(xhrRes.responseText || '{}');
        parsedMsg = errBody?.message || errBody?.error || '';
      } catch {}
      throw new Error(parsedMsg || `Cloud storage HTTP ${xhrRes.status}`);
    }

    // Fallback SDK upload (e.g. non-DOM environments)
    ctx.onProgress?.({
      stage: 'uploading',
      percent: 15,
      loadedBytes: 0,
      totalBytes: ctx.blob.size,
    });
    const { data, error } = await (supabase as any).storage
      .from(bucketName)
      .upload(ctx.uniquePath, ctx.blob, {
        contentType: ctx.mimeType,
        upsert: shouldUpsert,
        cacheControl: '3600',
      });

    if (error || !data?.path) {
      throw new Error(error?.message || 'Cloud storage upload rejected');
    }

    ctx.onProgress?.({
      stage: 'done',
      percent: 100,
      loadedBytes: ctx.blob.size,
      totalBytes: ctx.blob.size,
    });

    return {
      url: resolveObjectResultUrl(),
      storageType: 'supabase',
      providerId: 'supabase',
      fileName: ctx.sanitizedFileName,
      sizeBytes: ctx.blob.size,
      mimeType: ctx.mimeType,
    };
  },
};

export const serverLocalStorageProvider: MediaStorageProvider = {
  id: 'server_local',
  label: 'Local Server Storage',
  maxFileBytes: SERVER_LOCAL_MAX_BYTES,
  supportsResumable: false,
  isAvailable: () => true,
  upload: async (ctx: ProviderUploadContext): Promise<ProviderUploadResult> => {
    if (ctx.blob.size > SERVER_LOCAL_MAX_BYTES) {
      throw new Error(
        formatProviderLimitMessage({
          sizeBytes: ctx.blob.size,
          maxBytes: SERVER_LOCAL_MAX_BYTES,
          providerId: 'server_local',
        })
      );
    }

    ctx.onProgress?.({
      stage: 'preparing',
      percent: 4,
      loadedBytes: 0,
      totalBytes: ctx.blob.size,
    });

    const base64Data = ctx.isDataUrl && ctx.originalDataUrl
      ? ctx.originalDataUrl
      : ctx.readBlobAsDataUrl
      ? await ctx.readBlobAsDataUrl(ctx.blob, ctx.signal, (loaded, total) => {
          const pct =
            total > 0 ? Math.min(18, Math.max(4, Math.round(4 + (loaded / total) * 14))) : 10;
          ctx.onProgress?.({
            stage: 'preparing',
            percent: pct,
            loadedBytes: loaded,
            totalBytes: total,
          });
        })
      : '';

    if (ctx.signal.aborted) throw createTransportAbortError();

    const token = await getClientAuthToken().catch(() => null);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const bodyPayload = JSON.stringify({
      fileBase64: base64Data,
      fileName: ctx.sanitizedFileName,
      mimeType: ctx.mimeType,
      type: ctx.determinedType,
      visibility: ctx.visibility || null,
    });

    let serverStatus = 0;
    let serverResponseJson: any = {};

    if (typeof XMLHttpRequest !== 'undefined') {
      const xhrRes = await sendXhrUpload({
        url: '/api/storage/upload',
        method: 'POST',
        headers,
        body: bodyPayload,
        signal: ctx.signal,
        totalBytes: ctx.blob.size,
        onProgress: ctx.onProgress,
        progressBasePercent: 20,
        progressMaxPercent: 95,
      });
      serverStatus = xhrRes.status;
      try {
        serverResponseJson = JSON.parse(xhrRes.responseText || '{}');
      } catch {
        serverResponseJson = {};
      }
    } else {
      ctx.onProgress?.({
        stage: 'uploading',
        percent: 30,
        loadedBytes: 0,
        totalBytes: ctx.blob.size,
      });
      const response = await fetch('/api/storage/upload', {
        method: 'POST',
        headers,
        signal: ctx.signal,
        body: bodyPayload,
      });
      serverStatus = response.status;
      serverResponseJson = await response.json().catch(() => ({}));
    }

    if (ctx.signal.aborted) throw createTransportAbortError();

    if (serverStatus >= 200 && serverStatus < 300 && serverResponseJson?.url) {
      ctx.onProgress?.({
        stage: 'done',
        percent: 100,
        loadedBytes: ctx.blob.size,
        totalBytes: ctx.blob.size,
      });
      return {
        url: serverResponseJson.url,
        storageType: 'server',
        providerId: 'server_local',
        fileName: ctx.sanitizedFileName,
        sizeBytes: ctx.blob.size,
        mimeType: serverResponseJson.mimeType || ctx.mimeType,
      };
    }

    const srvMessage = serverResponseJson?.error;
    if (serverStatus === 401 || serverStatus === 403) {
      throw new Error(
        srvMessage || 'Authentication is required to upload videos. Please sign in and retry.'
      );
    }
    if (serverStatus === 413) {
      throw new Error(
        srvMessage || 'Video file is too large for server upload (maximum 35 MB).'
      );
    }
    if (serverStatus === 415) {
      throw new Error(
        srvMessage || 'Unsupported video format. Please upload a valid MP4 or WebM video.'
      );
    }
    if (srvMessage) {
      throw new Error(`Upload failed: ${srvMessage}`);
    }

    throw new Error(
      'Upload failed: Unable to persist media to cloud or server storage. Please check your connection and authentication status.'
    );
  },
};

export function resolveActiveStorageProvider(): MediaStorageProvider {
  if (customExternalProvider && customExternalProvider.isAvailable()) {
    return customExternalProvider;
  }
  if (supabaseStorageProvider.isAvailable()) {
    return supabaseStorageProvider;
  }
  return serverLocalStorageProvider;
}

export function getActiveProviderMaxBytes(): number {
  return resolveActiveStorageProvider().maxFileBytes;
}
