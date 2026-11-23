/**
 * Automatic Video Preparation & Optimization Service
 *
 * Implements "Upload First, Optimize Automatically":
 * - Silently validates & inspects video properties without prompting users for technical choices
 * - Automatically selects compression only when beneficial (skips already-optimized videos)
 * - Performs safe, non-blocking, A/V-synchronized device-side compression when supported
 * - Preserves the original File untouched and supports future-compatible 'auto' | 'original' modes
 * - Falls back cleanly when hardware/browser encoding is unavailable or unconfigured
 */

import {
  PreparedVideoFileResult,
  validateAndPrepareVideoFile,
} from './storageService';
import {
  StorageProviderId,
  formatProviderLimitMessage,
  resolveActiveStorageProvider,
} from './storageProviders';
import {
  VideoFormatAnalysis,
  getSupportedVideoMimeType,
  inspectVideoFileFormat,
  isMediaRecorderSupported,
  loadVideoMetadata,
} from '../features/ai-editor/utils/videoProcessor';
import { getPreferredTranslationLanguage } from '../utils/translationCache';

export const MAX_SELECTABLE_VIDEO_BYTES = 250 * 1024 * 1024; // 250 MB raw selection before optimization
export const AUTO_SKIP_COMPRESSION_BYTES = 14 * 1024 * 1024; // Avoid wasteful compression on <= 14 MB videos

export type VideoQualityMode = 'auto' | 'original';

export type CompressionAction =
  | 'already_optimized'
  | 'compress_device'
  | 'compress_remote'
  | 'fallback_original';

export interface VideoInspectionMetadata {
  sizeBytes: number;
  width: number;
  height: number;
  durationSeconds: number;
  estimatedBitrateBps: number;
  container: VideoFormatAnalysis['container'];
  detectedCodec: VideoFormatAnalysis['detectedCodec'];
  hasAudioTrack: boolean | null;
  canPlayLikely: boolean;
  isUnsupportedCodec: boolean;
  hasDomInspection: boolean;
  domInspectionFailed?: boolean;
  inspectionError?: string;
}

export interface CompressionCapability {
  supported: boolean;
  hasMediaRecorder: boolean;
  hasCanvasCapture: boolean;
  hasAudioContext: boolean;
  outputMimeType: string | null;
  isLowMemoryDevice: boolean;
  maxSafeDurationSeconds: number;
  reason?: string;
}

export interface CompressionPlan {
  action: CompressionAction;
  targetWidth: number;
  targetHeight: number;
  targetVideoBitrateBps: number;
  targetAudioBitrateBps: number;
  outputMimeType: string;
  maxAllowedEdge: number;
  reason: string;
}

export interface VideoPreparationProgress {
  stage: 'inspecting' | 'optimizing' | 'ready';
  percent: number;
  label: string;
}

export interface PrepareVideoOptions {
  qualityMode?: VideoQualityMode;
  maxSelectableBytes?: number;
  providerMaxBytes?: number;
  providerId?: StorageProviderId;
  signal?: AbortSignal;
  onProgress?: (info: VideoPreparationProgress) => void;
  serverTranscodeHandler?: (
    file: File,
    plan: CompressionPlan,
    signal?: AbortSignal
  ) => Promise<File | null>;
}

export interface PreparedUploadVideoResult {
  uploadFile: File;
  originalFile: File;
  preparedOriginal: PreparedVideoFileResult;
  mimeType: string;
  fileName: string;
  sizeBeforeBytes: number;
  sizeAfterBytes: number;
  wasCompressed: boolean;
  strategy: CompressionAction;
  qualityMode: VideoQualityMode;
  inspection: VideoInspectionMetadata;
  fallbackReason?: string;
  actualOutputBitrateBps?: number;
  targetVideoBitrateBps?: number;
}

function getPreparationText(key: 'inspecting' | 'optimizing' | 'ready', pct?: number): string {
  const isBn = getPreferredTranslationLanguage() === 'bn';
  if (key === 'inspecting') {
    return isBn ? 'ভিডিও যাচাই করা হচ্ছে...' : 'Checking video...';
  }
  if (key === 'optimizing') {
    return isBn
      ? `সুন্দর আপলোডের জন্য ভিডিও প্রস্তুত করা হচ্ছে... ${pct ?? 0}%`
      : `Optimizing video for smooth upload... ${pct ?? 0}%`;
  }
  return isBn ? 'ভিডিও আপলোডের জন্য প্রস্তুত' : 'Video prepared for upload';
}

function makeAbortError(message = 'Video preparation was cancelled.'): DOMException {
  return new DOMException(message, 'AbortError');
}

function evenDimension(n: number): number {
  const rounded = Math.max(2, Math.round(n));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

function computeAspectScaledDimensions(
  origW: number,
  origH: number,
  maxAllowedEdge: number
): { width: number; height: number } {
  const safeW = origW > 0 ? origW : 1280;
  const safeH = origH > 0 ? origH : 720;
  const maxOrigEdge = Math.max(safeW, safeH);
  const scale = maxOrigEdge > maxAllowedEdge ? maxAllowedEdge / maxOrigEdge : 1;
  return {
    width: evenDimension(safeW * scale),
    height: evenDimension(safeH * scale),
  };
}

export function detectCompressionCapability(
  inspection?: Pick<VideoInspectionMetadata, 'isUnsupportedCodec' | 'canPlayLikely' | 'hasAudioTrack'>
): CompressionCapability {
  const hasWindow = typeof window !== 'undefined' && typeof document !== 'undefined';
  if (!hasWindow) {
    return {
      supported: false,
      hasMediaRecorder: false,
      hasCanvasCapture: false,
      hasAudioContext: false,
      outputMimeType: null,
      isLowMemoryDevice: false,
      maxSafeDurationSeconds: 150,
      reason: 'Browser DOM/MediaRecorder environment is unavailable.',
    };
  }

  const hasMediaRecorder = isMediaRecorderSupported();
  let hasCanvasCapture = false;
  try {
    const testCanvas = document.createElement('canvas');
    hasCanvasCapture = typeof (testCanvas as any).captureStream === 'function';
  } catch {
    hasCanvasCapture = false;
  }

  const AudioContextClass = (window as any).AudioContext || (window as any).webkitAudioContext;
  const hasAudioContext = Boolean(AudioContextClass);
  const deviceMemory = Number((navigator as any)?.deviceMemory || 0);
  const isLowMemoryDevice = deviceMemory > 0 && deviceMemory <= 2;
  const maxSafeDurationSeconds = isLowMemoryDevice ? 75 : 150;

  if (inspection?.isUnsupportedCodec) {
    return {
      supported: false,
      hasMediaRecorder,
      hasCanvasCapture,
      hasAudioContext,
      outputMimeType: null,
      isLowMemoryDevice,
      maxSafeDurationSeconds,
      reason: 'Source video codec cannot be decoded safely in this browser.',
    };
  }

  if (!hasMediaRecorder || !hasCanvasCapture) {
    return {
      supported: false,
      hasMediaRecorder,
      hasCanvasCapture,
      hasAudioContext,
      outputMimeType: null,
      isLowMemoryDevice,
      maxSafeDurationSeconds,
      reason: 'Device browser lacks MediaRecorder or Canvas stream capture support.',
    };
  }

  const wantsAudio = inspection?.hasAudioTrack === false ? false : hasAudioContext;
  const outputMimeType = getSupportedVideoMimeType(wantsAudio);
  return {
    supported: true,
    hasMediaRecorder,
    hasCanvasCapture,
    hasAudioContext,
    outputMimeType,
    isLowMemoryDevice,
    maxSafeDurationSeconds,
  };
}

export async function inspectVideoProperties(
  file: File,
  fallbackMime = 'video/mp4'
): Promise<VideoInspectionMetadata> {
  const format = await inspectVideoFileFormat(file).catch(
    (): VideoFormatAnalysis => ({
      container: fallbackMime.includes('webm') ? 'webm' : 'mp4',
      detectedCodec: 'unknown',
      hasAudioTrack: null,
      mimeType: fallbackMime,
      recommendedBlobType: fallbackMime,
      canPlayLikely: true,
      isUnsupportedCodec: false,
      codecLabel: 'MP4',
    })
  );

  let width = 0;
  let height = 0;
  let durationSeconds = 0;
  let hasDomInspection = false;
  let domInspectionFailed = false;
  let inspectionError: string | undefined;

  if (typeof document !== 'undefined' && typeof URL !== 'undefined') {
    let tempUrl: string | null = null;
    try {
      const meta = await loadVideoMetadata(file);
      tempUrl = meta.videoUrl;
      width = meta.width || 0;
      height = meta.height || 0;
      durationSeconds = meta.duration || 0;
      if (width > 0 && height > 0 && durationSeconds > 0) {
        hasDomInspection = true;
      } else {
        domInspectionFailed = true;
        inspectionError =
          width <= 0 || height <= 0
            ? 'Video stream dimensions could not be decoded in-browser.'
            : 'Video duration could not be inspected in-browser.';
      }
    } catch (err: any) {
      domInspectionFailed = true;
      inspectionError = err?.message || 'Could not inspect video metadata in browser.';
    } finally {
      if (tempUrl && tempUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(tempUrl);
        } catch {}
      }
    }
  }

  const estimatedBitrateBps =
    durationSeconds > 0 ? Math.round((file.size * 8) / durationSeconds) : 0;

  return {
    sizeBytes: file.size,
    width,
    height,
    durationSeconds,
    estimatedBitrateBps,
    container: format.container,
    detectedCodec: format.detectedCodec,
    hasAudioTrack: format.hasAudioTrack,
    canPlayLikely: format.canPlayLikely,
    isUnsupportedCodec: format.isUnsupportedCodec,
    hasDomInspection,
    domInspectionFailed,
    inspectionError,
  };
}

/**
 * Computes an automatic, quality-preserving compression plan without prompting users.
 */
export function selectCompressionPlan(params: {
  sizeBytes: number;
  inspection: VideoInspectionMetadata;
  capability: CompressionCapability;
  targetMaxBytes: number;
  qualityMode?: VideoQualityMode;
  hasServerTranscodeRoute?: boolean;
}): CompressionPlan {
  const qualityMode = params.qualityMode || 'auto';
  const maxAllowedEdge = params.capability.isLowMemoryDevice ? 960 : 1280;
  const origW = params.inspection.width > 0 ? params.inspection.width : 1280;
  const origH = params.inspection.height > 0 ? params.inspection.height : 720;
  const maxOrigEdge = Math.max(origW, origH);
  const safeOutputMime =
    params.capability.outputMimeType ||
    (params.inspection.hasAudioTrack === false ? 'video/webm;codecs=vp9' : 'video/webm');

  if (qualityMode === 'original') {
    return {
      action: 'fallback_original',
      targetWidth: evenDimension(origW),
      targetHeight: evenDimension(origH),
      targetVideoBitrateBps: params.inspection.estimatedBitrateBps || 2_500_000,
      targetAudioBitrateBps: 128_000,
      outputMimeType: safeOutputMime,
      maxAllowedEdge,
      reason: 'Original quality upload mode requested.',
    };
  }

  const hasValidDomMetrics =
    params.inspection.hasDomInspection &&
    !params.inspection.domInspectionFailed &&
    params.inspection.width > 0 &&
    params.inspection.height > 0 &&
    params.inspection.durationSeconds > 0 &&
    params.inspection.estimatedBitrateBps > 0;

  // When metadata loading failed in-browser, NEVER assume 0 bitrate / default dims mean "already optimized".
  if (params.inspection.domInspectionFailed) {
    if (params.sizeBytes > AUTO_SKIP_COMPRESSION_BYTES && params.capability.supported) {
      const scaled = computeAspectScaledDimensions(origW, origH, maxAllowedEdge);
      return {
        action: 'compress_device',
        targetWidth: scaled.width,
        targetHeight: scaled.height,
        targetVideoBitrateBps: params.capability.isLowMemoryDevice ? 1_400_000 : 2_000_000,
        targetAudioBitrateBps: params.inspection.hasAudioTrack === false ? 0 : 96_000,
        outputMimeType: safeOutputMime,
        maxAllowedEdge,
        reason:
          'Metadata inspection was incomplete; attempting live browser decode & optimization with safe fallback.',
      };
    }

    if (params.hasServerTranscodeRoute && params.sizeBytes > AUTO_SKIP_COMPRESSION_BYTES) {
      return {
        action: 'compress_remote',
        targetWidth: evenDimension(origW),
        targetHeight: evenDimension(origH),
        targetVideoBitrateBps: 2_000_000,
        targetAudioBitrateBps: params.inspection.hasAudioTrack === false ? 0 : 96_000,
        outputMimeType: safeOutputMime,
        maxAllowedEdge,
        reason:
          params.inspection.inspectionError ||
          'Browser metadata inspection failed; delegating to server transcode route.',
      };
    }

    return {
      action: 'fallback_original',
      targetWidth: evenDimension(origW),
      targetHeight: evenDimension(origH),
      targetVideoBitrateBps: 2_000_000,
      targetAudioBitrateBps: params.inspection.hasAudioTrack === false ? 0 : 96_000,
      outputMimeType: safeOutputMime,
      maxAllowedEdge,
      reason:
        params.inspection.inspectionError ||
        'Video metadata could not be inspected in-browser; keeping original file safely.',
    };
  }

  const withinProviderSafeMargin = params.sizeBytes <= params.targetMaxBytes * 0.72;
  const reasonableDimensions = maxOrigEdge <= 1280;
  const reasonableBitrate =
    params.inspection.estimatedBitrateBps > 0 &&
    params.inspection.estimatedBitrateBps <= 2_800_000;

  // Never waste battery/time compressing already optimized, genuinely verified compatible videos
  if (
    (params.sizeBytes <= AUTO_SKIP_COMPRESSION_BYTES &&
      (!params.inspection.hasDomInspection || params.inspection.canPlayLikely)) ||
    (hasValidDomMetrics &&
      withinProviderSafeMargin &&
      reasonableDimensions &&
      reasonableBitrate &&
      params.inspection.canPlayLikely)
  ) {
    return {
      action: 'already_optimized',
      targetWidth: evenDimension(origW),
      targetHeight: evenDimension(origH),
      targetVideoBitrateBps: params.inspection.estimatedBitrateBps || 2_000_000,
      targetAudioBitrateBps: params.inspection.hasAudioTrack === false ? 0 : 128_000,
      outputMimeType: safeOutputMime,
      maxAllowedEdge,
      reason: 'Source video is already well-optimized and compatible.',
    };
  }

  // Decide target resolution preserving orientation & aspect ratio
  const scaled = computeAspectScaledDimensions(origW, origH, maxAllowedEdge);
  const targetWidth = scaled.width;
  const targetHeight = scaled.height;

  // Adaptive bitrate: aim comfortably below active provider cap while preserving visual & audio quality
  const audioBitrateBps = params.inspection.hasAudioTrack === false ? 0 : 96_000;
  const duration = params.inspection.durationSeconds;
  let targetVideoBitrateBps = params.capability.isLowMemoryDevice ? 1_400_000 : 2_000_000;
  if (duration > 0) {
    const safeTargetTotalBytes = params.targetMaxBytes * 0.8;
    const budgetTotalBps = Math.floor((safeTargetTotalBytes * 8) / duration);
    const budgetVideoBps = Math.max(700_000, budgetTotalBps - audioBitrateBps);
    targetVideoBitrateBps = Math.min(targetVideoBitrateBps, budgetVideoBps);
  }

  if (
    !params.capability.supported ||
    (duration > 0 && duration > params.capability.maxSafeDurationSeconds)
  ) {
    if (params.hasServerTranscodeRoute) {
      return {
        action: 'compress_remote',
        targetWidth,
        targetHeight,
        targetVideoBitrateBps,
        targetAudioBitrateBps: audioBitrateBps,
        outputMimeType: safeOutputMime,
        maxAllowedEdge,
        reason: params.capability.reason || 'Delegating optimization to server transcode route.',
      };
    }

    return {
      action: 'fallback_original',
      targetWidth: evenDimension(origW),
      targetHeight: evenDimension(origH),
      targetVideoBitrateBps: params.inspection.estimatedBitrateBps || 2_000_000,
      targetAudioBitrateBps: audioBitrateBps,
      outputMimeType: safeOutputMime,
      maxAllowedEdge,
      reason:
        params.capability.reason ||
        (duration > params.capability.maxSafeDurationSeconds
          ? 'Video duration exceeds safe in-browser mobile compression window; keeping original file.'
          : 'Device-side video compression unavailable; keeping original file.'),
    };
  }

  return {
    action: 'compress_device',
    targetWidth,
    targetHeight,
    targetVideoBitrateBps,
    targetAudioBitrateBps: audioBitrateBps,
    outputMimeType: safeOutputMime,
    maxAllowedEdge,
    reason: 'Automatic device-side optimization selected to preserve quality while reducing size.',
  };
}

interface DeviceCompressionResult {
  file: File;
  targetWidth: number;
  targetHeight: number;
  targetVideoBitrateBps: number;
  actualOutputBitrateBps: number;
  recordedWallSeconds: number;
  sourceDurationSeconds: number;
  hasAudioStream: boolean;
}

function createMediaRecorderWithBitrate(params: {
  stream: MediaStream;
  preferredMimeType: string;
  hasAudio: boolean;
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
}): MediaRecorder {
  const candidates = Array.from(
    new Set(
      [
        params.preferredMimeType,
        getSupportedVideoMimeType(params.hasAudio),
        ...(params.hasAudio
          ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
          : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']),
      ].filter(Boolean)
    )
  ).filter((mime) => {
    try {
      return typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime);
    } catch {
      return false;
    }
  });

  const baseOptions: MediaRecorderOptions = {
    videoBitsPerSecond: params.videoBitsPerSecond,
    ...(params.hasAudio && params.audioBitsPerSecond > 0
      ? { audioBitsPerSecond: params.audioBitsPerSecond }
      : {}),
  };

  for (const mime of candidates) {
    try {
      return new MediaRecorder(params.stream, {
        ...baseOptions,
        mimeType: mime,
      });
    } catch {
      // Try next supported MIME while retaining videoBitsPerSecond
    }
  }

  for (const mime of candidates) {
    try {
      return new MediaRecorder(params.stream, {
        mimeType: mime,
        videoBitsPerSecond: params.videoBitsPerSecond,
      });
    } catch {
      // Retry without audioBitsPerSecond while keeping videoBitsPerSecond
    }
  }

  // Fallback without explicit mimeType while STILL preserving videoBitsPerSecond
  try {
    return new MediaRecorder(params.stream, baseOptions);
  } catch {
    try {
      return new MediaRecorder(params.stream, {
        videoBitsPerSecond: params.videoBitsPerSecond,
      });
    } catch {
      return new MediaRecorder(params.stream);
    }
  }
}

/**
 * Silent, non-blocking, A/V-synchronized device-side compression using off-screen <video>,
 * Canvas stream capture, optional Web Audio MediaElementAudioSourceNode (only when audio exists),
 * real-time timeline stretch protection, and full stream/decoder cleanup.
 */
async function compressVideoOnDevice(params: {
  sourceFile: File;
  plan: CompressionPlan;
  durationSeconds: number;
  hasAudioTrack: boolean | null;
  signal?: AbortSignal;
  onProgress?: (percent: number) => void;
}): Promise<DeviceCompressionResult> {
  if (params.signal?.aborted) throw makeAbortError();

  return new Promise<DeviceCompressionResult>((resolve, reject) => {
    const video = document.createElement('video');
    video.style.position = 'fixed';
    video.style.top = '0';
    video.style.left = '0';
    video.style.width = '2px';
    video.style.height = '2px';
    video.style.opacity = '0.001';
    video.style.pointerEvents = 'none';
    video.style.zIndex = '-1';
    if (document.body) {
      document.body.appendChild(video);
    }

    const blobUrl = URL.createObjectURL(params.sourceFile);
    let canvas: HTMLCanvasElement | null = null;
    let captureStream: MediaStream | null = null;
    let destStream: MediaStream | null = null;
    let combinedStream: MediaStream | null = null;
    let srcNode: MediaElementAudioSourceNode | null = null;
    let destNode: MediaStreamAudioDestinationNode | null = null;
    let audioCtx: AudioContext | null = null;
    let recorder: MediaRecorder | null = null;
    let frameReqId: number | null = null;
    let vfcId: number | null = null;
    let loadTimeoutId: ReturnType<typeof setTimeout> | null = null;
    let loadFallbackId: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    let finalized = false;

    const stopMediaStreamTracks = (stream: MediaStream | null) => {
      if (!stream) return;
      try {
        stream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {}
        });
      } catch {}
    };

    const cleanup = () => {
      if (loadTimeoutId !== null) {
        clearTimeout(loadTimeoutId);
        loadTimeoutId = null;
      }
      if (loadFallbackId !== null) {
        clearTimeout(loadFallbackId);
        loadFallbackId = null;
      }
      if (frameReqId !== null) {
        cancelAnimationFrame(frameReqId);
        frameReqId = null;
      }
      if (vfcId !== null && typeof (video as any).cancelVideoFrameCallback === 'function') {
        try {
          (video as any).cancelVideoFrameCallback(vfcId);
        } catch {}
        vfcId = null;
      }

      if (recorder) {
        try {
          recorder.ondataavailable = null;
          recorder.onerror = null;
          recorder.onstop = null;
          if (recorder.state !== 'inactive') {
            recorder.stop();
          }
        } catch {}
        recorder = null;
      }

      stopMediaStreamTracks(combinedStream);
      stopMediaStreamTracks(captureStream);
      stopMediaStreamTracks(destStream);
      combinedStream = null;
      captureStream = null;
      destStream = null;

      try {
        srcNode?.disconnect();
      } catch {}
      try {
        destNode?.disconnect();
      } catch {}
      srcNode = null;
      destNode = null;

      if (audioCtx && audioCtx.state !== 'closed') {
        try {
          audioCtx.close().catch(() => {});
        } catch {}
      }
      audioCtx = null;

      try {
        video.onloadedmetadata = null;
        video.oncanplay = null;
        video.oncanplaythrough = null;
        video.onplaying = null;
        video.onerror = null;
        video.onended = null;
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {}
      if (video.parentNode) {
        try {
          video.parentNode.removeChild(video);
        } catch {}
      }

      if (canvas) {
        try {
          canvas.width = 0;
          canvas.height = 0;
        } catch {}
        canvas = null;
      }

      try {
        URL.revokeObjectURL(blobUrl);
      } catch {}
      params.signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: any) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      fail(makeAbortError());
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    video.preload = 'auto';
    video.playsInline = true;
    (video as any).webkitPlaysInline = true;
    video.muted = true;

    const clearLoadTimers = () => {
      if (loadTimeoutId !== null) {
        clearTimeout(loadTimeoutId);
        loadTimeoutId = null;
      }
      if (loadFallbackId !== null) {
        clearTimeout(loadFallbackId);
        loadFallbackId = null;
      }
    };

    const loadReady = new Promise<void>((res, rej) => {
      loadTimeoutId = setTimeout(() => {
        clearLoadTimers();
        rej(new Error('Timed out loading video for automatic optimization.'));
      }, 20_000);
      const done = () => {
        clearLoadTimers();
        video.onloadedmetadata = null;
        video.oncanplay = null;
        video.oncanplaythrough = null;
        video.onerror = null;
        res();
      };
      const scheduleFallback = () => {
        if (loadFallbackId !== null) return;
        loadFallbackId = setTimeout(() => {
          if (video.videoWidth > 0 && video.videoHeight > 0) done();
        }, 600);
      };
      video.oncanplaythrough = () => {
        if (video.videoWidth > 0 && video.videoHeight > 0) done();
      };
      video.oncanplay = () => {
        if (video.videoWidth > 0 && video.videoHeight > 0) scheduleFallback();
      };
      video.onloadedmetadata = () => {
        if (video.readyState >= 3 && video.videoWidth > 0 && video.videoHeight > 0) scheduleFallback();
      };
      video.onerror = () => {
        clearLoadTimers();
        const errCode = video.error?.code;
        if (errCode === 3) {
          rej(new Error('Could not decode video stream (codec unsupported by browser).'));
        } else {
          rej(new Error('Could not decode video for optimization.'));
        }
      };
      video.src = blobUrl;
      try {
        video.load();
      } catch {}
    });

    loadReady
      .then(async () => {
        if (params.signal?.aborted) return fail(makeAbortError());

        if (video.videoWidth <= 0 || video.videoHeight <= 0) {
          return fail(new Error('Video frame dimensions could not be decoded in this browser.'));
        }

        // Compute target dims from ACTUAL decoded <video> resolution (locks exact aspect ratio)
        const scaled = computeAspectScaledDimensions(
          video.videoWidth,
          video.videoHeight,
          params.plan.maxAllowedEdge
        );
        const targetWidth = scaled.width;
        const targetHeight = scaled.height;

        const duration =
          isFinite(video.duration) && video.duration > 0
            ? video.duration
            : params.durationSeconds > 0
            ? params.durationSeconds
            : 0;

        canvas = document.createElement('canvas');
        canvas.width = targetWidth;
        canvas.height = targetHeight;
        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) return fail(new Error('Canvas 2D context unavailable.'));

        // Draw initial frame before MediaRecorder starts
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

        // Determine if source actually carries audio before attaching WebAudio
        const elementAudioTracks = (video as any).audioTracks;
        const elementSaysNoAudio =
          elementAudioTracks !== undefined && Number(elementAudioTracks.length) === 0;
        const mozSaysNoAudio = (video as any).mozHasAudio === false;
        const hasGenuineAudio =
          params.hasAudioTrack === true ||
          (params.hasAudioTrack === null && !elementSaysNoAudio && !mozSaysNoAudio);

        let audioTrack: MediaStreamTrack | null = null;
        if (hasGenuineAudio) {
          try {
            const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
            if (AudioCtx) {
              audioCtx = new AudioCtx();
              if (audioCtx.state === 'suspended') {
                await audioCtx.resume().catch(() => {});
              }
              srcNode = audioCtx.createMediaElementSource(video);
              destNode = audioCtx.createMediaStreamDestination();
              destStream = destNode.stream;
              srcNode.connect(destNode);
              const tracks = destStream.getAudioTracks();
              if (tracks.length > 0) {
                audioTrack = tracks[0];
              }
            }
          } catch {
            // If WebAudio routing fails for an audio-bearing clip, do not strip audio silently if binary confirmed audio
            if (params.hasAudioTrack === true) {
              return fail(new Error('Audio capture unavailable for optimization; preserving original audio.'));
            }
          }
        }

        captureStream = canvas.captureStream(30);
        combinedStream = new MediaStream();
        captureStream.getVideoTracks().forEach((t) => combinedStream!.addTrack(t));
        if (audioTrack) {
          combinedStream.addTrack(audioTrack);
        }

        const effectiveVideoBitrateBps = params.plan.targetVideoBitrateBps;
        const effectiveAudioBitrateBps = audioTrack ? params.plan.targetAudioBitrateBps || 96_000 : 0;

        try {
          recorder = createMediaRecorderWithBitrate({
            stream: combinedStream,
            preferredMimeType: params.plan.outputMimeType,
            hasAudio: Boolean(audioTrack),
            videoBitsPerSecond: effectiveVideoBitrateBps,
            audioBitsPerSecond: effectiveAudioBitrateBps,
          });
        } catch (recErr: any) {
          return fail(new Error(recErr?.message || 'Unable to initialize browser video encoder.'));
        }

        const chunks: Blob[] = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        recorder.onerror = (ev: any) => {
          fail(new Error(ev?.error?.message || 'Device video compression failed.'));
        };

        let recordingStartedPerf = 0;
        let recordedWallSeconds = 0;
        let startMediaTime = 0;
        let lastProgressWallSec = 0;
        let lastProgressMediaSec = 0;
        let recorderStarted = false;

        const finishOutput = () => {
          if (settled) return;
          settled = true;
          const outMime =
            recorder?.mimeType ||
            getSupportedVideoMimeType(Boolean(audioTrack)) ||
            'video/webm';
          const outExt = outMime.includes('mp4') ? 'mp4' : 'webm';
          const baseName = params.sourceFile.name.replace(/\.[^/.]+$/, '') || 'video';
          const outFile = new File(chunks, `${baseName}_optimized.${outExt}`, {
            type: outMime.split(';')[0] || 'video/webm',
            lastModified: Date.now(),
          });
          chunks.length = 0;
          const wallSec =
            recordedWallSeconds > 0
              ? recordedWallSeconds
              : recordingStartedPerf > 0
              ? (performance.now() - recordingStartedPerf) / 1000
              : duration;
          const actualBitrateBps =
            wallSec > 0 ? Math.round((outFile.size * 8) / wallSec) : 0;

          cleanup();
          resolve({
            file: outFile,
            targetWidth,
            targetHeight,
            targetVideoBitrateBps: effectiveVideoBitrateBps,
            actualOutputBitrateBps: actualBitrateBps,
            recordedWallSeconds: wallSec,
            sourceDurationSeconds:
              isFinite(video.duration) && video.duration > 0 ? video.duration : params.durationSeconds,
            hasAudioStream: Boolean(audioTrack),
          });
        };

        recorder.onstop = finishOutput;

        const stopRecording = () => {
          if (finalized) return;
          finalized = true;
          if (recordingStartedPerf > 0) {
            recordedWallSeconds = (performance.now() - recordingStartedPerf) / 1000;
          }
          params.onProgress?.(99);
          try {
            video.pause();
          } catch {}
          try {
            if (recorder && recorder.state !== 'inactive') {
              try {
                if (recorder.state === 'recording' && typeof recorder.requestData === 'function') {
                  recorder.requestData();
                }
              } catch {}
              recorder.stop();
            } else {
              finishOutput();
            }
          } catch {
            finishOutput();
          }
        };

        video.onended = stopRecording;

        // Unmute ONLY for WebAudio MediaElementAudioSourceNode capture (never leaks to speakers).
        // When source has audio, NEVER silently fall back to video.muted = true!
        video.muted = !audioTrack;
        video.volume = 1.0;

        const maxWallMs = duration > 0 ? Math.max(25_000, duration * 1500 + 8_000) : 120_000;
        const startedAt = Date.now();
        let lastFrameDrawAt = 0;

        const drawCurrentFrame = () => {
          if (settled || finalized || !canvas || !ctx) return;
          if (params.signal?.aborted) return fail(makeAbortError());

          if (recorderStarted && recordingStartedPerf > 0) {
            const wallElapsedSec = (performance.now() - recordingStartedPerf) / 1000;
            const mediaElapsedSec = Math.max(0, video.currentTime - startMediaTime);

            if (mediaElapsedSec > lastProgressMediaSec + 0.05) {
              lastProgressMediaSec = mediaElapsedSec;
              lastProgressWallSec = wallElapsedSec;
            }

            // Real-Time Timeline Stretch Guard: abort & retain original if sustained decoding lags real time
            if (
              (wallElapsedSec >= 2.0 && mediaElapsedSec <= 0.05) ||
              (wallElapsedSec >= 2.0 && wallElapsedSec > mediaElapsedSec * 1.3 + 0.55) ||
              (!video.paused &&
                !video.ended &&
                wallElapsedSec - lastProgressWallSec >= 1.5 &&
                mediaElapsedSec - lastProgressMediaSec < 0.05)
            ) {
              return fail(
                new Error(
                  'Device video decoding ran slower than real time, which would stretch playback timeline; keeping original video.'
                )
              );
            }

            if (typeof (video as any).getVideoPlaybackQuality === 'function') {
              try {
                const quality = (video as any).getVideoPlaybackQuality();
                if (
                  quality &&
                  quality.totalVideoFrames >= 60 &&
                  quality.droppedVideoFrames / quality.totalVideoFrames > 0.85
                ) {
                  return fail(
                    new Error(
                      'Too many frames were dropped during optimization, which would degrade playback; keeping original video.'
                    )
                  );
                }
              } catch {}
            }
          }

          if (video.ended || (duration > 0 && video.currentTime >= duration - 0.015) || Date.now() - startedAt > maxWallMs) {
            stopRecording();
            return;
          }

          const nowPerf = performance.now();
          const usesVfc = typeof (video as any).requestVideoFrameCallback === 'function';
          if (usesVfc || (nowPerf - lastFrameDrawAt >= 28 && (!video.paused || nowPerf - lastFrameDrawAt >= 60))) {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            lastFrameDrawAt = nowPerf;
            if (duration > 0) {
              const pct = Math.min(98, Math.max(1, Math.round((video.currentTime / duration) * 100)));
              params.onProgress?.(pct);
            }
          }

          if (usesVfc) {
            vfcId = (video as any).requestVideoFrameCallback(drawCurrentFrame);
          } else {
            frameReqId = requestAnimationFrame(drawCurrentFrame);
          }
        };

        // Start MediaRecorder ONLY once playback actually begins advancing frames so no dead lead-in stretches timeline
        const beginSyncedRecording = () => {
          if (settled || finalized || recorderStarted) return;
          if (params.signal?.aborted) return fail(makeAbortError());
          recorderStarted = true;
          startMediaTime = Math.max(0, video.currentTime || 0);
          ctx.drawImage(video, 0, 0, canvas!.width, canvas!.height);
          try {
            recorder!.start(250);
            recordingStartedPerf = performance.now();
            lastFrameDrawAt = recordingStartedPerf;
          } catch (startErr: any) {
            return fail(new Error(startErr?.message || 'Unable to start video encoder.'));
          }
          if (typeof (video as any).requestVideoFrameCallback === 'function') {
            vfcId = (video as any).requestVideoFrameCallback(drawCurrentFrame);
          } else {
            frameReqId = requestAnimationFrame(drawCurrentFrame);
          }
        };

        video.onplaying = beginSyncedRecording;

        const startPlaybackPromise = video.play();
        if (startPlaybackPromise) {
          startPlaybackPromise
            .then(() => {
              if (!video.paused && !recorderStarted) {
                beginSyncedRecording();
              }
            })
            .catch((playErr: any) => {
              if (audioTrack) {
                // Autoplay blocked unmuted playback: muting would silently erase real audio!
                fail(
                  new Error(
                    playErr?.message ||
                      'Browser blocked unmuted playback required to preserve video audio; keeping original.'
                  )
                );
                return;
              }
              video.muted = true;
              video
                .play()
                .then(() => {
                  if (!video.paused && !recorderStarted) {
                    beginSyncedRecording();
                  }
                })
                .catch((playErr2: any) => {
                  fail(new Error(playErr2?.message || 'Unable to play source video for optimization.'));
                });
            });
        } else if (!video.paused) {
          beginSyncedRecording();
        }
      })
      .catch(fail);
  });
}

/**
 * Full automatic preparation pipeline:
 * 1) Validate & normalize Android/browser video file (up to MAX_SELECTABLE_VIDEO_BYTES)
 * 2) Silently inspect video dimensions/duration/codec/bitrate/audio presence
 * 3) Automatically compress on-device when beneficial (or use remote route / safe fallback)
 * 4) Verify output quality, duration, bitrate, and enforce active provider ceiling
 */
export async function prepareVideoForUpload(
  rawFile: File | Blob,
  options: PrepareVideoOptions = {}
): Promise<PreparedUploadVideoResult> {
  if (options.signal?.aborted) throw makeAbortError();

  const qualityMode: VideoQualityMode = options.qualityMode || 'auto';
  const activeProvider = resolveActiveStorageProvider();
  const providerMaxBytes = options.providerMaxBytes ?? activeProvider.maxFileBytes;
  const providerId = options.providerId ?? activeProvider.id;

  options.onProgress?.({
    stage: 'inspecting',
    percent: 5,
    label: getPreparationText('inspecting'),
  });

  // Validate container & MIME first (allowing up to MAX_SELECTABLE_VIDEO_BYTES before optimization)
  const preparedOriginal = await validateAndPrepareVideoFile(rawFile, {
    maxBytes: options.maxSelectableBytes ?? MAX_SELECTABLE_VIDEO_BYTES,
    checkServerFallbackLimit: false,
  });

  if (options.signal?.aborted) throw makeAbortError();

  const sourceFile = preparedOriginal.file;
  const inspection = await inspectVideoProperties(sourceFile, preparedOriginal.mimeType);
  if (options.signal?.aborted) throw makeAbortError();

  const capability = detectCompressionCapability(inspection);
  const plan = selectCompressionPlan({
    sizeBytes: sourceFile.size,
    inspection,
    capability,
    targetMaxBytes: providerMaxBytes,
    qualityMode,
    hasServerTranscodeRoute: Boolean(options.serverTranscodeHandler),
  });

  let finalFile = sourceFile;
  let finalInspection: VideoInspectionMetadata = inspection;
  let wasCompressed = false;
  let finalStrategy: CompressionAction = plan.action;
  let fallbackReason: string | undefined =
    plan.action === 'fallback_original' ? plan.reason : undefined;
  let actualOutputBitrateBps: number | undefined;
  let targetVideoBitrateBps: number | undefined;

  if (plan.action === 'compress_device') {
    try {
      options.onProgress?.({
        stage: 'optimizing',
        percent: 8,
        label: getPreparationText('optimizing', 8),
      });

      const compressedRes = await compressVideoOnDevice({
        sourceFile,
        plan,
        durationSeconds: inspection.durationSeconds,
        hasAudioTrack: inspection.hasAudioTrack,
        signal: options.signal,
        onProgress: (pct) => {
          options.onProgress?.({
            stage: 'optimizing',
            percent: pct,
            label: getPreparationText('optimizing', pct),
          });
        },
      });

      const compressed = compressedRes.file;
      targetVideoBitrateBps = compressedRes.targetVideoBitrateBps;

      // Inspect real compressed output (including WebM Infinity duration recovery via seek)
      const outputInspection = await inspectVideoProperties(
        compressed,
        compressed.type || 'video/webm'
      );

      const expectedDuration =
        compressedRes.sourceDurationSeconds > 0
          ? compressedRes.sourceDurationSeconds
          : inspection.durationSeconds;
      const verifiedDuration =
        outputInspection.durationSeconds > 0
          ? outputInspection.durationSeconds
          : compressedRes.recordedWallSeconds;

      const computedOutputBitrateBps =
        verifiedDuration > 0
          ? Math.round((compressed.size * 8) / verifiedDuration)
          : compressedRes.actualOutputBitrateBps;
      actualOutputBitrateBps = computedOutputBitrateBps;

      const maxAllowedDuration =
        expectedDuration > 0 ? Math.max(expectedDuration + 0.4, expectedDuration * 1.12) : Infinity;
      const minAllowedDuration =
        expectedDuration > 0 ? Math.max(0.2, expectedDuration * 0.88 - 0.3) : 0;
      const timelineValid =
        expectedDuration <= 0 ||
        (verifiedDuration >= minAllowedDuration && verifiedDuration <= maxAllowedDuration);

      const dimensionsValid =
        outputInspection.hasDomInspection
          ? outputInspection.width > 0 && outputInspection.height > 0
          : compressedRes.targetWidth > 0 && compressedRes.targetHeight > 0;

      const qualityFloorValid =
        !(
          sourceFile.size > 1024 * 1024 &&
          verifiedDuration >= 2 &&
          computedOutputBitrateBps > 0 &&
          computedOutputBitrateBps < 120_000
        );

      const reducesOrFitsProvider =
        compressed.size > 0 &&
        compressed.size < sourceFile.size &&
        (compressed.size <= providerMaxBytes || compressed.size < sourceFile.size * 0.98);

      if (timelineValid && dimensionsValid && qualityFloorValid && reducesOrFitsProvider) {
        finalFile = compressed;
        finalInspection = {
          ...outputInspection,
          durationSeconds: verifiedDuration > 0 ? verifiedDuration : outputInspection.durationSeconds,
          estimatedBitrateBps: computedOutputBitrateBps || outputInspection.estimatedBitrateBps,
          hasAudioTrack: compressedRes.hasAudioStream,
        };
        wasCompressed = true;
      } else if (!timelineValid) {
        finalStrategy = 'fallback_original';
        fallbackReason =
          'Compressed video timeline drifted from source duration; retained original file.';
      } else if (!dimensionsValid || !qualityFloorValid) {
        finalStrategy = 'fallback_original';
        fallbackReason =
          'Browser encoder produced unacceptable output quality; retained original file.';
      } else {
        finalStrategy = 'fallback_original';
        fallbackReason = 'Source file did not shrink enough to benefit; kept original quality.';
      }
    } catch (compErr: any) {
      if (compErr?.name === 'AbortError' || options.signal?.aborted) {
        throw makeAbortError();
      }
      // Graceful fallback: never discard user's selected video when encoder fails
      finalStrategy = 'fallback_original';
      fallbackReason = compErr?.message || 'Device optimization skipped; using original video.';
    }
  } else if (plan.action === 'compress_remote' && options.serverTranscodeHandler) {
    try {
      options.onProgress?.({
        stage: 'optimizing',
        percent: 25,
        label: getPreparationText('optimizing', 25),
      });
      const remoteResult = await options.serverTranscodeHandler(sourceFile, plan, options.signal);
      if (
        remoteResult &&
        remoteResult.size > 0 &&
        remoteResult.size < sourceFile.size &&
        (remoteResult.size <= providerMaxBytes || remoteResult.size < sourceFile.size * 0.98)
      ) {
        finalFile = remoteResult;
        wasCompressed = true;
      } else {
        finalStrategy = 'fallback_original';
        fallbackReason = 'Server optimization unavailable; keeping original video.';
      }
    } catch (remoteErr: any) {
      if (remoteErr?.name === 'AbortError' || options.signal?.aborted) {
        throw makeAbortError();
      }
      finalStrategy = 'fallback_original';
      fallbackReason = remoteErr?.message || 'Server optimization failed; using original video.';
    }
  }

  if (options.signal?.aborted) throw makeAbortError();

  // Final honest check against active provider ceiling (never claim upload succeeds if over limit)
  if (finalFile.size > providerMaxBytes) {
    throw new Error(
      formatProviderLimitMessage({
        sizeBytes: finalFile.size,
        maxBytes: providerMaxBytes,
        providerId,
        compressionAttempted: plan.action === 'compress_device' || plan.action === 'compress_remote',
      })
    );
  }

  options.onProgress?.({
    stage: 'ready',
    percent: 100,
    label: getPreparationText('ready'),
  });

  return {
    uploadFile: finalFile,
    originalFile: sourceFile,
    preparedOriginal,
    mimeType: finalFile.type || preparedOriginal.mimeType,
    fileName: finalFile.name || preparedOriginal.file.name,
    sizeBeforeBytes: sourceFile.size,
    sizeAfterBytes: finalFile.size,
    wasCompressed,
    strategy: finalStrategy,
    qualityMode,
    inspection: finalInspection,
    fallbackReason,
    actualOutputBitrateBps,
    targetVideoBitrateBps,
  };
}
