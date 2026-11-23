/**
 * Provider-Independent Upload Transport Layer
 *
 * Separates raw binary transfer mechanics from storage providers and video preparation:
 * - Single-request XHR upload (small files / local server fallback)
 * - Native TUS v1.0.0 resumable chunked upload (6 MB chunks, persistent fingerprint sessions,
 *   HEAD offset recovery, expired 404/410/412 session reset, transient chunk retries, and DELETE cleanup)
 */

export interface TransportProgressInfo {
  stage: 'preparing' | 'uploading' | 'processing' | 'done';
  percent: number;
  loadedBytes: number;
  totalBytes: number;
}

export interface XhrUploadParams {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: Blob | string;
  signal: AbortSignal;
  totalBytes: number;
  onProgress?: (info: TransportProgressInfo) => void;
  progressBasePercent?: number;
  progressMaxPercent?: number;
}

export interface TusSessionRecord {
  uploadUrl: string;
  offset: number;
  totalBytes: number;
  createdAt: string;
}

export interface TusUploadParams {
  endpoint: string;
  blob: Blob;
  fileName: string;
  mimeType: string;
  objectPath: string;
  bucketName: string;
  fingerprintKey: string;
  getAuthHeaders: (forceRefresh?: boolean) => Promise<Record<string, string>>;
  signal: AbortSignal;
  chunkSizeBytes?: number;
  stallTimeoutMs?: number;
  maxChunkRetries?: number;
  onProgress?: (info: TransportProgressInfo) => void;
  progressBasePercent?: number;
  progressMaxPercent?: number;
  upsert?: boolean;
}

const TUS_SESSIONS_STORAGE_KEY = 'metfa_tus_upload_sessions_v1';
const DEFAULT_TUS_CHUNK_BYTES = 6 * 1024 * 1024; // 6 MB Supabase-recommended chunk size
const DEFAULT_TUS_STALL_TIMEOUT_MS = 60_000;
const TUS_SESSION_MAX_AGE_MS = 20 * 60 * 60 * 1000; // 20h (<24h server expiration)

export function createTransportAbortError(
  message = 'The upload operation was aborted.'
): DOMException {
  return new DOMException(message, 'AbortError');
}

function readTusSessionsMap(): Record<string, TusSessionRecord> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(TUS_SESSIONS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeTusSessionsMap(map: Record<string, TusSessionRecord>): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const entries = Object.entries(map).slice(-25);
    window.localStorage.setItem(TUS_SESSIONS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // ignore storage quota errors
  }
}

export function computeTusFileFingerprint(params: {
  userId?: string;
  bucketName: string;
  fileName: string;
  sizeBytes: number;
  mimeType: string;
  lastModified?: number;
}): string {
  const raw = [
    params.userId || 'anon',
    params.bucketName,
    params.fileName,
    String(params.sizeBytes),
    params.mimeType,
    String(params.lastModified || 0),
  ].join('|');
  let hash = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `tus_${params.sizeBytes}_${(hash >>> 0).toString(16)}`;
}

export function getStoredTusSession(fingerprintKey: string): TusSessionRecord | null {
  const map = readTusSessionsMap();
  const entry = map[fingerprintKey];
  if (!entry || !entry.uploadUrl) return null;
  const age = Date.now() - Date.parse(entry.createdAt || '');
  if (!Number.isFinite(age) || age > TUS_SESSION_MAX_AGE_MS) {
    clearTusSession(fingerprintKey);
    return null;
  }
  return entry;
}

export function saveTusSession(fingerprintKey: string, record: TusSessionRecord): void {
  const map = readTusSessionsMap();
  map[fingerprintKey] = record;
  writeTusSessionsMap(map);
}

export function clearTusSession(fingerprintKey: string): void {
  const map = readTusSessionsMap();
  if (fingerprintKey in map) {
    delete map[fingerprintKey];
    writeTusSessionsMap(map);
  }
}

function encodeTusMetadata(fields: Record<string, string>): string {
  const encodeBase64 = (val: string): string => {
    if (typeof btoa === 'function') {
      const bytes = new TextEncoder().encode(val);
      let bin = '';
      bytes.forEach((b) => {
        bin += String.fromCharCode(b);
      });
      return btoa(bin);
    }
    return Buffer.from(val, 'utf8').toString('base64');
  };
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k} ${encodeBase64(v)}`)
    .join(',');
}

export function sendXhrUpload(
  params: XhrUploadParams
): Promise<{ status: number; responseText: string; headers?: Record<string, string> }> {
  return new Promise((resolve, reject) => {
    if (params.signal.aborted) {
      return reject(createTransportAbortError());
    }
    const xhr = new XMLHttpRequest();
    const basePct = params.progressBasePercent ?? 0;
    const maxPct = params.progressMaxPercent ?? 95;
    let settled = false;

    const cleanup = () => {
      params.signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        xhr.abort();
      } catch {}
      reject(createTransportAbortError());
    };

    params.signal.addEventListener('abort', onAbort, { once: true });

    xhr.open(params.method || 'POST', params.url, true);
    Object.entries(params.headers).forEach(([key, value]) => {
      if (value !== undefined && value !== null) {
        xhr.setRequestHeader(key, value);
      }
    });

    if (xhr.upload) {
      xhr.upload.onprogress = (ev) => {
        if (!params.onProgress) return;
        const total = ev.lengthComputable && ev.total > 0 ? ev.total : params.totalBytes;
        const ratio = total > 0 ? Math.min(1, Math.max(0, ev.loaded / total)) : 0;
        const percent = Math.min(
          maxPct,
          Math.max(basePct, Math.round(basePct + ratio * (maxPct - basePct)))
        );
        params.onProgress({
          stage: 'uploading',
          percent,
          loadedBytes: ev.loaded,
          totalBytes: total,
        });
      };

      xhr.upload.onloadend = () => {
        params.onProgress?.({
          stage: 'processing',
          percent: Math.max(maxPct, 96),
          loadedBytes: params.totalBytes,
          totalBytes: params.totalBytes,
        });
      };
    }

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const rawHeaders = typeof xhr.getAllResponseHeaders === 'function' ? xhr.getAllResponseHeaders() : '';
      const parsedHeaders: Record<string, string> = {};
      rawHeaders.split(/\r?\n/).forEach((line) => {
        const idx = line.indexOf(':');
        if (idx > 0) {
          parsedHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
      });
      resolve({ status: xhr.status, responseText: xhr.responseText || '', headers: parsedHeaders });
    };

    xhr.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error('Network error occurred while uploading video. Please check your connection and retry.')
      );
    };

    xhr.onabort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createTransportAbortError());
    };

    xhr.send(params.body);
  });
}

function sendChunkXhr(params: {
  url: string;
  headers: Record<string, string>;
  chunk: Blob;
  signal: AbortSignal;
  stallTimeoutMs: number;
  onChunkProgress: (loadedBytes: number) => void;
}): Promise<{ status: number; uploadOffset: number | null; responseText: string }> {
  return new Promise((resolve, reject) => {
    if (params.signal.aborted) {
      return reject(createTransportAbortError());
    }
    const xhr = new XMLHttpRequest();
    let settled = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;

    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (params.stallTimeoutMs > 0) {
        stallTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          try {
            xhr.abort();
          } catch {}
          reject(new Error('Upload chunk stalled due to slow or interrupted connection.'));
        }, params.stallTimeoutMs);
      }
    };

    const cleanup = () => {
      if (stallTimer) clearTimeout(stallTimer);
      params.signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        xhr.abort();
      } catch {}
      reject(createTransportAbortError());
    };

    params.signal.addEventListener('abort', onAbort, { once: true });
    resetStallTimer();

    xhr.open('PATCH', params.url, true);
    Object.entries(params.headers).forEach(([k, v]) => {
      if (v !== undefined && v !== null) xhr.setRequestHeader(k, v);
    });

    if (xhr.upload) {
      xhr.upload.onprogress = (ev) => {
        resetStallTimer();
        if (ev.loaded > 0) {
          params.onChunkProgress(Math.min(params.chunk.size, ev.loaded));
        }
      };
    }

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const rawOffset =
        typeof xhr.getResponseHeader === 'function' ? xhr.getResponseHeader('Upload-Offset') : null;
      const parsedOffset = rawOffset !== null && rawOffset !== '' ? Number(rawOffset) : null;
      resolve({
        status: xhr.status,
        uploadOffset: parsedOffset !== null && Number.isFinite(parsedOffset) ? parsedOffset : null,
        responseText: xhr.responseText || '',
      });
    };

    xhr.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Network connection interrupted during chunk upload.'));
    };

    xhr.onabort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createTransportAbortError());
    };

    xhr.send(params.chunk);
  });
}

function waitMs(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(createTransportAbortError());
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createTransportAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function resolveTusLocationUrl(endpoint: string, locationHeader: string): string {
  if (/^https?:\/\//i.test(locationHeader)) return locationHeader;
  const parsed = new URL(endpoint);
  return new URL(locationHeader, parsed.origin).toString();
}

/**
 * Native TUS v1.0.0 resumable upload transport (6 MB chunks).
 * Handles:
 * - Persistent session fingerprinting for resuming interrupted uploads
 * - HEAD offset check & automatic reset on expired/missing server sessions (404/410/412)
 * - Auth token refresh on 401
 * - Transient chunk retry with exponential backoff
 * - Cancellation via AbortSignal with best-effort remote DELETE cleanup
 */
export async function uploadViaTus(
  params: TusUploadParams
): Promise<{ uploadUrl: string; totalBytes: number }> {
  if (params.signal.aborted) throw createTransportAbortError();

  const totalBytes = params.blob.size;
  const chunkSize = params.chunkSizeBytes ?? DEFAULT_TUS_CHUNK_BYTES;
  const stallTimeoutMs = params.stallTimeoutMs ?? DEFAULT_TUS_STALL_TIMEOUT_MS;
  const maxChunkRetries = params.maxChunkRetries ?? 3;
  const basePct = params.progressBasePercent ?? 5;
  const maxPct = params.progressMaxPercent ?? 95;

  const reportProgress = (uploadedBytes: number) => {
    if (!params.onProgress) return;
    const ratio = totalBytes > 0 ? Math.min(1, Math.max(0, uploadedBytes / totalBytes)) : 1;
    const percent = Math.min(
      maxPct,
      Math.max(basePct, Math.round(basePct + ratio * (maxPct - basePct)))
    );
    params.onProgress({
      stage: uploadedBytes >= totalBytes ? 'processing' : 'uploading',
      percent: uploadedBytes >= totalBytes ? Math.max(maxPct, 96) : percent,
      loadedBytes: Math.min(totalBytes, uploadedBytes),
      totalBytes,
    });
  };

  let uploadUrl: string | null = null;
  let offset = 0;

  // 1. Attempt to resume existing session via HEAD offset query
  const stored = getStoredTusSession(params.fingerprintKey);
  if (stored && stored.totalBytes === totalBytes) {
    try {
      const authHeaders = await params.getAuthHeaders(false);
      const headRes = await fetch(stored.uploadUrl, {
        method: 'HEAD',
        headers: {
          ...authHeaders,
          'Tus-Resumable': '1.0.0',
        },
        signal: params.signal,
      });
      if (headRes.ok) {
        const remoteOffset = Number(headRes.headers.get('Upload-Offset') || '0');
        if (Number.isFinite(remoteOffset) && remoteOffset >= 0 && remoteOffset <= totalBytes) {
          uploadUrl = stored.uploadUrl;
          offset = remoteOffset;
          reportProgress(offset);
        } else {
          clearTusSession(params.fingerprintKey);
        }
      } else if (headRes.status === 404 || headRes.status === 410 || headRes.status === 412) {
        // Expired or missing upload session on server — start cleanly from 0
        clearTusSession(params.fingerprintKey);
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || params.signal.aborted) {
        throw createTransportAbortError();
      }
      // Network issue probing old session; try creating/resuming fresh session below
    }
  }

  // 2. Create new TUS session if not resumed
  const createSession = async (forceTokenRefresh = false): Promise<string> => {
    const authHeaders = await params.getAuthHeaders(forceTokenRefresh);
    const createHeaders: Record<string, string> = {
      ...authHeaders,
      'Tus-Resumable': '1.0.0',
      'Upload-Length': String(totalBytes),
      'Upload-Metadata': encodeTusMetadata({
        bucketName: params.bucketName,
        objectName: params.objectPath,
        contentType: params.mimeType,
        cacheControl: '3600',
      }),
    };
    if (params.upsert !== false) {
      createHeaders['x-upsert'] = 'true';
    }
    const createRes = await fetch(params.endpoint, {
      method: 'POST',
      headers: createHeaders,
      signal: params.signal,
    });

    if (createRes.status === 401 && !forceTokenRefresh) {
      return createSession(true);
    }

    if (!createRes.ok) {
      const errText = await createRes.text().catch(() => '');
      let parsedMsg = errText;
      try {
        const j = JSON.parse(errText || '{}');
        parsedMsg = j?.message || j?.error || errText;
      } catch {}
      throw new Error(
        parsedMsg || `Cloud resumable upload initialization failed (HTTP ${createRes.status}).`
      );
    }

    const location = createRes.headers.get('Location');
    if (!location) {
      throw new Error('Resumable upload server did not return a session Location header.');
    }
    const resolved = resolveTusLocationUrl(params.endpoint, location);
    saveTusSession(params.fingerprintKey, {
      uploadUrl: resolved,
      offset: 0,
      totalBytes,
      createdAt: new Date().toISOString(),
    });
    return resolved;
  };

  if (!uploadUrl) {
    uploadUrl = await createSession(false);
    offset = 0;
  }

  // Cleanup remote session on explicit abort
  const cleanupOnAbort = () => {
    if (!uploadUrl) return;
    const urlToDelete = uploadUrl;
    clearTusSession(params.fingerprintKey);
    params
      .getAuthHeaders(false)
      .then((h) =>
        fetch(urlToDelete, {
          method: 'DELETE',
          headers: { ...h, 'Tus-Resumable': '1.0.0' },
        }).catch(() => {})
      )
      .catch(() => {});
  };
  params.signal.addEventListener('abort', cleanupOnAbort, { once: true });

  try {
    let sessionRestarts = 0;
    while (offset < totalBytes) {
      if (params.signal.aborted) throw createTransportAbortError();

      const end = Math.min(totalBytes, offset + chunkSize);
      const chunk = params.blob.slice(offset, end);

      let chunkUploaded = false;
      let lastChunkErr: any = null;

      for (let attempt = 0; attempt <= maxChunkRetries; attempt++) {
        if (params.signal.aborted) throw createTransportAbortError();
        try {
          const authHeaders = await params.getAuthHeaders(attempt > 0);
          const patchRes = await sendChunkXhr({
            url: uploadUrl,
            headers: {
              ...authHeaders,
              'Tus-Resumable': '1.0.0',
              'Upload-Offset': String(offset),
              'Content-Type': 'application/offset+octet-stream',
            },
            chunk,
            signal: params.signal,
            stallTimeoutMs,
            onChunkProgress: (loadedInChunk) => {
              reportProgress(offset + loadedInChunk);
            },
          });

          if (patchRes.status >= 200 && patchRes.status < 300) {
            offset = patchRes.uploadOffset ?? end;
            saveTusSession(params.fingerprintKey, {
              uploadUrl,
              offset,
              totalBytes,
              createdAt: new Date().toISOString(),
            });
            reportProgress(offset);
            chunkUploaded = true;
            break;
          }

          if (
            (patchRes.status === 404 || patchRes.status === 410 || patchRes.status === 412 || patchRes.status === 409) &&
            sessionRestarts < 1
          ) {
            // Upload session expired or offset desynchronized — restart fresh session cleanly
            sessionRestarts += 1;
            clearTusSession(params.fingerprintKey);
            uploadUrl = await createSession(true);
            offset = 0;
            chunkUploaded = true; // break inner retry loop so outer while starts chunk at new offset
            break;
          }

          if (patchRes.status === 401 && attempt < maxChunkRetries) {
            await waitMs(350 * (attempt + 1), params.signal);
            continue;
          }

          if (patchRes.status === 413) {
            clearTusSession(params.fingerprintKey);
            throw new Error(
              'Video exceeds the storage bucket per-file size limit (HTTP 413).'
            );
          }

          const transient = patchRes.status === 0 || patchRes.status === 408 || patchRes.status === 429 || patchRes.status >= 500;
          if (transient && attempt < maxChunkRetries) {
            await waitMs(600 * Math.pow(2, attempt), params.signal);
            continue;
          }

          let parsedMsg = '';
          try {
            const j = JSON.parse(patchRes.responseText || '{}');
            parsedMsg = j?.message || j?.error || '';
          } catch {}
          throw new Error(parsedMsg || `Upload chunk rejected (HTTP ${patchRes.status}).`);
        } catch (chunkErr: any) {
          if (chunkErr?.name === 'AbortError' || params.signal.aborted) {
            throw createTransportAbortError();
          }
          lastChunkErr = chunkErr;
          if (attempt < maxChunkRetries && !String(chunkErr?.message || '').includes('HTTP 413')) {
            await waitMs(600 * Math.pow(2, attempt), params.signal);
            continue;
          }
          throw chunkErr;
        }
      }

      if (!chunkUploaded) {
        throw lastChunkErr || new Error('Resumable upload failed after retrying.');
      }
    }

    clearTusSession(params.fingerprintKey);
    return { uploadUrl, totalBytes };
  } finally {
    params.signal.removeEventListener('abort', cleanupOnAbort);
  }
}
