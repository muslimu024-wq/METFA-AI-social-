import {
  isSupabaseConfigured,
} from './supabaseClient';
import {
  getRegisteredExternalProvider,
  serverLocalStorageProvider,
  supabaseStorageProvider,
  SUPABASE_TUS_THRESHOLD_BYTES,
  ProviderUploadContext,
} from './storageProviders';
import { createTransportAbortError } from './uploadTransport';

export const MAX_VIDEO_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB max video selection
export const MAX_SERVER_UPLOAD_BYTES = 35 * 1024 * 1024; // 35 MB matches /api/storage/upload server limit
export const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000; // 2-minute network/stall guard

const SUPPORTED_VIDEO_EXTENSIONS = new Set([
  'mp4',
  'm4v',
  'webm',
  'mov',
  '3gp',
  '3g2',
  'ogg',
  'ogv',
]);

const EXTENSION_TO_MIME: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/mp4',
  '3gp': 'video/3gpp',
  '3g2': 'video/3gpp2',
  webm: 'video/webm',
  ogg: 'video/ogg',
  ogv: 'video/ogg',
};

const MIME_TO_EXTENSION: Record<string, string> = {
  'video/mp4': 'mp4',
  'application/mp4': 'mp4',
  'video/x-m4v': 'mp4',
  'video/quicktime': 'mp4',
  'video/3gpp': '3gp',
  'video/3gpp2': '3g2',
  'video/webm': 'webm',
  'video/ogg': 'ogv',
};

export interface UploadResult {
  url: string;
  storageType: 'supabase' | 'server' | 'indexeddb';
  fileName: string;
  sizeBytes?: number;
  mimeType?: string;
}

export interface UploadProgressInfo {
  stage: 'preparing' | 'uploading' | 'processing' | 'done';
  percent: number;
  loadedBytes: number;
  totalBytes: number;
}

export interface PreparedVideoFileResult {
  file: File;
  mimeType: string;
  extension: string;
  sizeBytes: number;
  originalName: string;
}

export interface ValidateVideoOptions {
  maxBytes?: number;
  checkServerFallbackLimit?: boolean;
}

/**
 * Inspects initial file bytes to identify MP4/MOV/3GP (ISO BMFF ftyp), WebM (EBML), or OGG containers,
 * and rejects obvious non-video files (images, PDFs, ZIPs) even when Android gallery URIs omit MIME types.
 */
export function detectVideoMimeFromBytes(
  bytes: Uint8Array
): {
  mimeType: string;
  extension: string;
  isNonVideoSignature?: boolean;
  isUnsupportedContainer?: boolean;
} | null {
  if (!bytes || bytes.length < 4) return null;

  // Reject clear non-video headers immediately
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', extension: 'jpg', isNonVideoSignature: true };
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { mimeType: 'image/png', extension: 'png', isNonVideoSignature: true };
  }
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    return { mimeType: 'application/pdf', extension: 'pdf', isNonVideoSignature: true };
  }
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return { mimeType: 'application/zip', extension: 'zip', isNonVideoSignature: true };
  }

  // RIFF AVI container (explicitly unsupported by server & web Reel playback)
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x41 &&
    bytes[9] === 0x56 &&
    bytes[10] === 0x49
  ) {
    return { mimeType: 'video/x-msvideo', extension: 'avi', isUnsupportedContainer: true };
  }

  // WebM / Matroska EBML header: 1A 45 DF A3 — distinguish 'matroska' vs 'webm' DocType
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    const asciiScan = Array.from(bytes.slice(0, Math.min(bytes.length, 64)))
      .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b).toLowerCase() : ' '))
      .join('');
    if (asciiScan.includes('matroska') && !asciiScan.includes('webm')) {
      return { mimeType: 'video/x-matroska', extension: 'mkv', isUnsupportedContainer: true };
    }
    return { mimeType: 'video/webm', extension: 'webm' };
  }

  // Ogg header: OggS
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return { mimeType: 'video/ogg', extension: 'ogv' };
  }

  // ISO BMFF (MP4 / MOV / M4V / 3GP): contains 'ftyp' in first 64 bytes
  const scanLen = Math.min(bytes.length, 64);
  for (let i = 0; i <= scanLen - 4; i++) {
    if (
      bytes[i] === 0x66 && // f
      bytes[i + 1] === 0x74 && // t
      bytes[i + 2] === 0x79 && // y
      bytes[i + 3] === 0x70 // p
    ) {
      return { mimeType: 'video/mp4', extension: 'mp4' };
    }
  }

  return null;
}

const UNSUPPORTED_VIDEO_EXTENSIONS = new Set(['mkv', 'avi', 'wmv', 'flv', 'ts', 'mts', 'vob']);

export async function readBlobHeaderBytes(blob: Blob, maxBytes = 64): Promise<Uint8Array> {
  const slice = blob.slice(0, Math.min(blob.size, maxBytes));
  const readPromise = (async () => {
    if (typeof (slice as any).arrayBuffer === 'function') {
      const buf = await (slice as any).arrayBuffer();
      return new Uint8Array(buf);
    }
    return new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(new Uint8Array((reader.result as ArrayBuffer) || new ArrayBuffer(0)));
      };
      reader.onerror = () => reject(reader.error || new Error('Unable to read selected video file bytes.'));
      reader.readAsArrayBuffer(slice);
    });
  })();

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Timed out reading the selected gallery file. Please retry or save the video locally first.'));
    }, 8000);
  });

  try {
    return await Promise.race([readPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizeBaseFileName(rawName: string | undefined, targetExt: string): string {
  const fallbackBase = `reel_video_${Date.now()}`;
  const cleaned = (rawName || '')
    .trim()
    .split(/[\\/]/)
    .pop()
    ?.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!cleaned) {
    return `${fallbackBase}.${targetExt}`;
  }
  const dotIdx = cleaned.lastIndexOf('.');
  if (dotIdx > 0) {
    const base = cleaned.slice(0, dotIdx) || fallbackBase;
    const ext = cleaned.slice(dotIdx + 1).toLowerCase();
    if (SUPPORTED_VIDEO_EXTENSIONS.has(ext)) {
      return `${base}.${ext}`;
    }
    return `${base}.${targetExt}`;
  }
  return `${cleaned}.${targetExt}`;
}

/**
 * Validates and normalizes any gallery-selected video File or Blob (including Android content://
 * URIs that omit MIME types or file extensions). Throws an explicit actionable error on empty,
 * unreadable, oversized, or unsupported files.
 */
export async function validateAndPrepareVideoFile(
  source: File | Blob,
  options: ValidateVideoOptions = {}
): Promise<PreparedVideoFileResult> {
  if (!source) {
    throw new Error('No video file was received from the device picker.');
  }

  const sizeBytes = typeof source.size === 'number' ? source.size : 0;
  if (sizeBytes <= 0) {
    throw new Error('Selected video file is empty (0 bytes). Please choose another video.');
  }

  const maxAllowed = options.maxBytes ?? MAX_VIDEO_UPLOAD_BYTES;
  if (sizeBytes > maxAllowed) {
    const mb = (sizeBytes / (1024 * 1024)).toFixed(1);
    const maxMb = Math.round(maxAllowed / (1024 * 1024));
    throw new Error(`Selected video is too large (${mb} MB). Maximum allowed size is ${maxMb} MB.`);
  }

  const checkServerCap =
    options.checkServerFallbackLimit !== undefined
      ? options.checkServerFallbackLimit
      : !isSupabaseConfigured();

  if (checkServerCap && sizeBytes > MAX_SERVER_UPLOAD_BYTES) {
    const mb = (sizeBytes / (1024 * 1024)).toFixed(1);
    const maxMb = Math.round(MAX_SERVER_UPLOAD_BYTES / (1024 * 1024));
    throw new Error(
      `Selected video is ${mb} MB, which exceeds the ${maxMb} MB server upload limit. Please select a shorter or compressed video clip.`
    );
  }

  let headerBytes: Uint8Array;
  try {
    headerBytes = await readBlobHeaderBytes(source, 64);
  } catch (readErr: any) {
    throw new Error(
      readErr?.message ||
        'Could not read the selected video from your device gallery. Please try selecting the file again.'
    );
  }

  if (!headerBytes || headerBytes.length === 0) {
    throw new Error(
      'Unable to read video bytes from your gallery selection. Please grant storage access or pick a local video.'
    );
  }

  const originalName = source instanceof File ? source.name : '';
  const rawType = (source.type || '').split(';')[0].trim().toLowerCase();
  const extFromName = originalName.includes('.')
    ? originalName.split('.').pop()?.trim().toLowerCase() || ''
    : '';

  const detected = detectVideoMimeFromBytes(headerBytes);
  if (detected?.isNonVideoSignature) {
    throw new Error(
      `Selected file appears to be "${detected.mimeType}", not a supported MP4/WebM/MOV video.`
    );
  }
  if (detected?.isUnsupportedContainer) {
    throw new Error(
      `Unsupported video container (.${detected.extension} / ${detected.mimeType}). Please select an MP4, WebM, or MOV video.`
    );
  }
  if (extFromName && UNSUPPORTED_VIDEO_EXTENSIONS.has(extFromName)) {
    throw new Error(
      `Unsupported ".${extFromName}" video format. Please choose an MP4, WebM, or MOV video file.`
    );
  }

  let resolvedMime = '';
  let resolvedExt = '';

  if (detected) {
    resolvedMime = detected.mimeType;
    resolvedExt = detected.extension;
  } else if (rawType && MIME_TO_EXTENSION[rawType]) {
    resolvedMime = rawType === 'video/quicktime' || rawType === 'video/x-m4v' ? 'video/mp4' : rawType;
    resolvedExt = MIME_TO_EXTENSION[rawType];
  } else if (extFromName && SUPPORTED_VIDEO_EXTENSIONS.has(extFromName)) {
    resolvedMime = EXTENSION_TO_MIME[extFromName] || 'video/mp4';
    resolvedExt = MIME_TO_EXTENSION[resolvedMime] || 'mp4';
  } else {
    throw new Error(
      'Unsupported video format. Please choose an MP4, WebM, or MOV video file from your gallery.'
    );
  }

  const normalizedName = normalizeBaseFileName(originalName, resolvedExt);

  let normalizedFile: File;
  if (
    source instanceof File &&
    source.type.toLowerCase() === resolvedMime &&
    source.name === normalizedName
  ) {
    normalizedFile = source;
  } else if (typeof File !== 'undefined') {
    normalizedFile = new File([source], normalizedName, {
      type: resolvedMime,
      lastModified: source instanceof File && source.lastModified ? source.lastModified : Date.now(),
    });
  } else {
    normalizedFile = Object.assign(source, {
      name: normalizedName,
      lastModified: Date.now(),
    }) as File;
  }

  return {
    file: normalizedFile,
    mimeType: resolvedMime,
    extension: resolvedExt,
    sizeBytes,
    originalName: originalName || normalizedName,
  };
}

/**
 * Converts a Base64 Data URL to a Blob
 */
export function dataUrlToBlob(dataUrl: string): { blob: Blob; mimeType: string } {
  const parts = dataUrl.split(',');
  const mimeMatch = parts[0].match(/:(.*?);/);
  const mimeType = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
  const bstr = atob(parts[1]);
  let n = bstr.length;
  const u8arr = new Uint8Array(n);
  while (n--) {
    u8arr[n] = bstr.charCodeAt(n);
  }
  return { blob: new Blob([u8arr], { type: mimeType }), mimeType };
}

export interface UploadMediaOptions {
  userId?: string;
  type?: 'image' | 'video';
  fileName?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  visibility?: string | null;
  onProgress?: (info: UploadProgressInfo) => void;
}

function createAbortError(message = 'The upload operation was aborted.'): DOMException {
  return createTransportAbortError(message);
}

function readBlobAsDataUrl(
  blob: Blob,
  signal: AbortSignal,
  onProgress?: (loaded: number, total: number) => void
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      return reject(createAbortError());
    }
    const reader = new FileReader();
    const abortHandler = () => {
      try {
        reader.abort();
      } catch {}
      reject(createAbortError());
    };
    signal.addEventListener('abort', abortHandler, { once: true });
    reader.onprogress = (ev) => {
      if (ev.lengthComputable && onProgress) {
        onProgress(ev.loaded, ev.total);
      }
    };
    reader.onload = () => {
      signal.removeEventListener('abort', abortHandler);
      resolve(reader.result as string);
    };
    reader.onerror = () => {
      signal.removeEventListener('abort', abortHandler);
      reject(reader.error || new Error('Failed to read media file for upload.'));
    };
    reader.onabort = () => {
      signal.removeEventListener('abort', abortHandler);
      reject(createAbortError());
    };
    reader.readAsDataURL(blob);
  });
}

/**
 * Uploads a file (image or video) persistently to Supabase Storage or server disk fallback.
 * Guarantees that the media has a permanent URL that survives page refresh, reports genuine
 * upload progress, enforces stall timeouts, and respects AbortSignal cancellation.
 */
export async function uploadMediaItem(
  source: File | Blob | string,
  options: UploadMediaOptions = {}
): Promise<UploadResult> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }

  const isDataUrl = typeof source === 'string' && source.startsWith('data:');
  let blob: Blob;
  let mimeType: string;
  let rawFileName = options.fileName || '';
  const lastModified = source instanceof File ? source.lastModified : undefined;

  const requestController = new AbortController();
  let timedOut = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

  const forwardExternalAbort = () => requestController.abort();
  options.signal?.addEventListener('abort', forwardExternalAbort, { once: true });

  const armWholeUploadTimeout = (ms: number) => {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (ms > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        requestController.abort();
      }, ms);
    }
  };

  const throwIfCancelledOrTimedOut = () => {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    if (timedOut || requestController.signal.aborted) {
      throw new Error('Upload timed out because the connection stalled. Please retry.');
    }
  };

  try {
    // Provisional timeout for reading blob URLs before we inspect size
    armWholeUploadTimeout(options.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS);

    if (typeof source === 'string') {
      if (source.startsWith('data:')) {
        const extracted = dataUrlToBlob(source);
        blob = extracted.blob;
        mimeType = extracted.mimeType;
        if (!rawFileName) {
          const ext = mimeType.split('/')[1] || (options.type === 'video' ? 'mp4' : 'jpg');
          rawFileName = `upload_${Date.now()}.${ext}`;
        }
      } else if (source.startsWith('blob:')) {
        try {
          const res = await fetch(source, { signal: requestController.signal });
          blob = await res.blob();
          mimeType = blob.type || (options.type === 'video' ? 'video/mp4' : 'image/jpeg');
          if (!rawFileName) {
            const ext =
              (mimeType.split('/')[1] || '').split(';')[0] ||
              (options.type === 'video' ? 'mp4' : 'jpg');
            rawFileName = `upload_${Date.now()}.${ext}`;
          }
        } catch (blobErr: any) {
          throwIfCancelledOrTimedOut();
          if (blobErr?.name === 'AbortError') {
            throw blobErr;
          }
          console.warn('[StorageService] Error fetching blob URL:', blobErr);
          throw new Error(
            'Failed to read media source for upload. The temporary media may have expired or been revoked.'
          );
        }
      } else {
        // Already an HTTP URL or permanent server path
        options.onProgress?.({
          stage: 'done',
          percent: 100,
          loadedBytes: 0,
          totalBytes: 0,
        });
        return {
          url: source,
          storageType: 'server',
          fileName: rawFileName || 'existing_media',
          sizeBytes: 0,
          mimeType: options.type === 'video' ? 'video/mp4' : 'image/jpeg',
        };
      }
    } else if (source instanceof File) {
      blob = source;
      mimeType = source.type || '';
      rawFileName = options.fileName || source.name;
    } else {
      blob = source;
      mimeType = blob.type || '';
      if (!rawFileName) {
        rawFileName = `upload_${Date.now()}.${options.type === 'video' ? 'mp4' : 'jpg'}`;
      }
    }

    if (!blob || blob.size <= 0) {
      throw new Error('Selected media file is empty (0 bytes). Please choose a valid file.');
    }

    // Resumable TUS handles its own per-chunk stall timeout; avoid interrupting healthy multi-chunk transfers
    const externalProvider = getRegisteredExternalProvider();
    const usesChunkedTus =
      options.timeoutMs === undefined &&
      ((externalProvider && externalProvider.isAvailable() && externalProvider.supportsResumable) ||
        (supabaseStorageProvider.isAvailable() && blob.size > SUPABASE_TUS_THRESHOLD_BYTES));
    if (usesChunkedTus && timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }

    // Normalize missing or Android gallery MIME types for videos before upload
    if (options.type === 'video' || mimeType.startsWith('video/') || mimeType === '') {
      if (
        !mimeType ||
        mimeType === 'application/octet-stream' ||
        mimeType === 'video/quicktime' ||
        mimeType === 'video/x-m4v'
      ) {
        try {
          const headerBytes = await readBlobHeaderBytes(blob, 64);
          const detected = detectVideoMimeFromBytes(headerBytes);
          if (detected && !detected.isNonVideoSignature) {
            mimeType = detected.mimeType;
          }
        } catch {}
      }
      if (!mimeType) {
        mimeType = options.type === 'video' ? 'video/mp4' : 'image/jpeg';
      }
    }

    const determinedType: 'image' | 'video' =
      options.type || (mimeType.startsWith('video') ? 'video' : 'image');

    const baseName = (rawFileName || `upload_${Date.now()}`).replace(/[^a-zA-Z0-9._-]/g, '_');
    const inferredExt =
      MIME_TO_EXTENSION[mimeType.toLowerCase()] ||
      (determinedType === 'video' ? 'mp4' : 'jpg');
    const sanitizedFileName = baseName.includes('.') ? baseName : `${baseName}.${inferredExt}`;
    const uniquePath = `${options.userId || 'community'}/${Date.now()}_${sanitizedFileName}`;

    throwIfCancelledOrTimedOut();

    const providerCtx: ProviderUploadContext = {
      blob,
      sanitizedFileName,
      uniquePath,
      mimeType,
      determinedType,
      userId: options.userId,
      visibility: options.visibility,
      lastModified,
      signal: requestController.signal,
      isDataUrl,
      originalDataUrl: isDataUrl ? (source as string) : undefined,
      readBlobAsDataUrl,
      onProgress: options.onProgress,
    };

    // 1. Custom external video/media provider hook (if registered)
    if (externalProvider && externalProvider.isAvailable()) {
      const extResult = await externalProvider.upload(providerCtx);
      throwIfCancelledOrTimedOut();
      return {
        url: extResult.url,
        storageType: extResult.storageType,
        fileName: extResult.fileName,
        sizeBytes: extResult.sizeBytes,
        mimeType: extResult.mimeType,
      };
    }

    // 2. Supabase Storage provider (automatic TUS resumable chunking > 6 MB + XHR single upload <= 6 MB)
    let supabaseFailureReason: string | null = null;
    if (supabaseStorageProvider.isAvailable()) {
      try {
        const sbResult = await supabaseStorageProvider.upload(providerCtx);
        throwIfCancelledOrTimedOut();
        return {
          url: sbResult.url,
          storageType: 'supabase',
          fileName: sbResult.fileName,
          sizeBytes: sbResult.sizeBytes,
          mimeType: sbResult.mimeType,
        };
      } catch (sbErr: any) {
        throwIfCancelledOrTimedOut();
        if (sbErr?.name === 'AbortError') {
          throw sbErr;
        }
        supabaseFailureReason = sbErr?.message || 'Cloud storage upload exception';
        console.warn('[StorageService] Supabase upload error:', supabaseFailureReason);
      }
    }

    throwIfCancelledOrTimedOut();

    // 3. Server Storage fallback via /api/storage/upload (up to 35 MB)
    if (blob.size > MAX_SERVER_UPLOAD_BYTES) {
      const mb = (blob.size / (1024 * 1024)).toFixed(1);
      throw new Error(
        supabaseFailureReason
          ? `${supabaseFailureReason} (Also exceeds the 35 MB server fallback limit at ${mb} MB.)`
          : `Video size (${mb} MB) exceeds the 35 MB server upload limit. Please select a smaller clip.`
      );
    }

    try {
      const srvResult = await serverLocalStorageProvider.upload(providerCtx);
      throwIfCancelledOrTimedOut();
      return {
        url: srvResult.url,
        storageType: 'server',
        fileName: srvResult.fileName,
        sizeBytes: srvResult.sizeBytes,
        mimeType: srvResult.mimeType,
      };
    } catch (srvErr: any) {
      throwIfCancelledOrTimedOut();
      if (srvErr?.name === 'AbortError') {
        throw srvErr;
      }
      if (supabaseFailureReason && !String(srvErr?.message || '').includes(supabaseFailureReason)) {
        throw new Error(`${srvErr?.message || 'Upload failed'} (Cloud: ${supabaseFailureReason})`);
      }
      throw srvErr;
    }
  } catch (err: any) {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    if (timedOut) {
      throw new Error('Upload timed out because the connection stalled. Please retry.');
    }
    if (err?.name === 'AbortError') {
      throw err;
    }
    throw err instanceof Error
      ? err
      : new Error('Upload failed: Unable to persist media to cloud or server storage.');
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
    }
    options.signal?.removeEventListener('abort', forwardExternalAbort);
  }
}
