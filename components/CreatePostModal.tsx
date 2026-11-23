import React, { useState, useRef, useEffect } from 'react';
import {
  Plus,
  X,
  UploadCloud,
  Sparkles,
  Check,
  Layers,
  Film,
  Image as ImageIcon,
  Video,
  Type,
  Palette,
  Wand2,
  Trash2,
  HelpCircle,
  Hash,
  Smile,
  Music,
  ShieldCheck,
  Maximize2,
  Minimize2,
  AlertCircle,
  RotateCw,
  RotateCcw,
  Loader2,
  CheckCircle2,
  Globe,
  Users,
  Lock,
} from 'lucide-react';
import { CommunityPost, PostAudience, UserProfile, VideoSeriesMeta } from '../types/community';
import { AudioTrack } from '../types/audio';
import { normalizeDefaultPostAudience } from '../utils/privacyPolicy';
import { getPages, getGroups } from '../utils/socialStore';
import {
  createOriginalSoundRecord,
  recordTrackUsage,
  verifyTrackSelectionAllowed,
} from '../utils/audioStore';
import { generateAICaptionAndHashtags, refineTextWithAI } from '../services/aiAssistantService';
import { saveMediaItem, fileToBase64 } from '../utils/mediaStorage';
import { compressImageDataUrl } from '../utils/storageUtils';
import {
  detectVideoMimeFromBytes,
  readBlobHeaderBytes,
  uploadMediaItem,
  UploadProgressInfo,
} from '../services/storageService';
import {
  prepareVideoForUpload,
  VideoQualityMode,
} from '../services/videoPreparationService';
import { getPreferredTranslationLanguage } from '../utils/translationCache';
import {
  fetchCreatorVideoSeries,
  createCreatorVideoSeries,
} from '../services/seriesService';
import type { VideoSeriesDefinition } from '../utils/videoSeries';
import { GUEST_AVATAR, sanitizeAvatarUrl } from '../services/authService';
import AudioTrackPickerModal from './AudioTrackPickerModal';
import AudioLicenseInfoModal from './AudioLicenseInfoModal';

interface CreatePostModalProps {
  isOpen: boolean;
  onClose: () => void;
  userProfile: UserProfile;
  onPostCreated: (
    post: Omit<CommunityPost, 'id' | 'likesCount' | 'remixCount' | 'commentsCount' | 'sharesCount' | 'createdAt' | 'comments'>
  ) => Promise<any> | void;
  initialVideoSrc?: string;
  initialAudioTrack?: AudioTrack | null;
  onOpenAiEditor?: () => void;
  qualityMode?: VideoQualityMode;
}

export const TEXT_GRADIENTS = [
  { id: 'none', label: 'Default', bgClass: 'bg-slate-50 border border-slate-200 text-slate-900' },
  { id: 'sunset', label: 'Sunset Glow', bgClass: 'bg-gradient-to-tr from-amber-600 via-rose-600 to-purple-800 text-white shadow-lg' },
  { id: 'cyberpunk', label: 'Cyberpunk', bgClass: 'bg-gradient-to-tr from-purple-900 via-indigo-900 to-cyan-700 text-white shadow-lg' },
  { id: 'midnight', label: 'Midnight Neon', bgClass: 'bg-gradient-to-tr from-slate-900 via-purple-950 to-indigo-950 text-purple-100 border border-purple-800/60' },
  { id: 'emerald', label: 'Emerald Dream', bgClass: 'bg-gradient-to-tr from-teal-900 via-emerald-800 to-cyan-900 text-teal-100' },
  { id: 'fire', label: 'Solar Flame', bgClass: 'bg-gradient-to-tr from-red-700 via-orange-600 to-amber-500 text-white shadow-lg' },
];

export const CreatePostModal: React.FC<CreatePostModalProps> = ({
  isOpen,
  onClose,
  userProfile,
  onPostCreated,
  initialVideoSrc,
  initialAudioTrack,
  onOpenAiEditor,
  qualityMode = 'auto' as VideoQualityMode,
}) => {
  const [postMode, setPostMode] = useState<'text' | 'media'>('text');
  const [mediaType, setMediaType] = useState<'image' | 'video'>('image');
  const [caption, setCaption] = useState('');
  const [prompt, setPrompt] = useState('');
  const [selectedGradient, setSelectedGradient] = useState('none');
  const [mediaGallery, setMediaGallery] = useState<string[]>([]);
  const [videoSrc, setVideoSrc] = useState<string | undefined>(undefined);
  const [videoDuration, setVideoDuration] = useState<number>(0);
  const [videoTitle, setVideoTitle] = useState('');
  const [videoThumbnail, setVideoThumbnail] = useState<string | undefined>(undefined);
  const [selectedIdentity, setSelectedIdentity] = useState('personal');
  const [visibility, setVisibility] = useState<PostAudience>(() =>
    normalizeDefaultPostAudience(userProfile?.defaultPostAudience)
  );
  const [stylePreset, setStylePreset] = useState('Cyberpunk 2088');
  const [isFullscreen, setIsFullscreen] = useState(true);
  const [selectedAudioTrack, setSelectedAudioTrack] = useState<AudioTrack | null>(null);
  const [allowOriginalAudioReuse, setAllowOriginalAudioReuse] = useState(false);
  const [isAudioPickerOpen, setIsAudioPickerOpen] = useState(false);
  const [isLicenseModalOpen, setIsLicenseModalOpen] = useState(false);

  // Explicit Creator-Linked Series (Strictly Optional — isolated between Text Series & Video Series)
  const [isSeriesEnabled, setIsSeriesEnabled] = useState(false);
  const [creatorSeriesList, setCreatorSeriesList] = useState<VideoSeriesDefinition[]>([]);
  const [seriesMode, setSeriesMode] = useState<'existing' | 'new'>('new');
  const [selectedSeriesId, setSelectedSeriesId] = useState('');
  const [newSeriesTitle, setNewSeriesTitle] = useState('');
  const [newSeriesDescription, setNewSeriesDescription] = useState('');
  const [seriesPartNumber, setSeriesPartNumber] = useState<number>(1);
  const [seriesTotalParts, setSeriesTotalParts] = useState<string>('');
  const [seriesIsOngoing, setSeriesIsOngoing] = useState(false);

  // AI Assistant States
  const [isAIAssistantOpen, setIsAIAssistantOpen] = useState(false);
  const [isGeneratingAI, setIsGeneratingAI] = useState(false);
  const [aiTone, setAiTone] = useState<'Creative' | 'Casual' | 'Professional' | 'Hype'>('Creative');
  const [aiLanguage, setAiLanguage] = useState<'auto' | 'bengali' | 'english'>('auto');
  const [aiGeneratedTags, setAiGeneratedTags] = useState<string[]>([]);
  const [aiStatusMessage, setAiStatusMessage] = useState<string | null>(null);

  // Validation & Asynchronous Publishing State
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isPublishing, setIsPublishing] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [uploadedVideoUrl, setUploadedVideoUrl] = useState<string | null>(null);
  const [videoUploadPhase, setVideoUploadPhase] = useState<
    'idle' | 'validating' | 'uploading' | 'processing' | 'ready' | 'error'
  >('idle');
  const [videoUploadPercent, setVideoUploadPercent] = useState(0);
  const [videoUploadStageLabel, setVideoUploadStageLabel] = useState('');
  const [videoUploadError, setVideoUploadError] = useState<string | null>(null);
  const [hasVideoPreviewError, setHasVideoPreviewError] = useState(false);
  const [videoPreviewErrorDetails, setVideoPreviewErrorDetails] = useState<{
    code?: number;
    message?: string;
  } | null>(null);

  // Selected Video Original File and Metadata
  const rawVideoSourceFileRef = useRef<File | null>(null);
  const selectedVideoFileRef = useRef<File | null>(null);
  const videoUploadInFlightRef = useRef<boolean>(false);
  const activeVideoUploadIdRef = useRef<number>(0);
  const [selectedVideoMetadata, setSelectedVideoMetadata] = useState<{
    name: string;
    size: number;
    type: string;
  } | null>(null);

  // References for safe object URL cleanup and preventing duplicate submissions
  const videoBlobUrlRef = useRef<string | null>(null);
  const isSubmittingRef = useRef<boolean>(false);
  const uploadAbortControllerRef = useRef<AbortController | null>(null);

  // Clean up any in-flight upload and remaining object URL when the modal unmounts
  useEffect(() => {
    return () => {
      if (uploadAbortControllerRef.current) {
        uploadAbortControllerRef.current.abort();
        uploadAbortControllerRef.current = null;
      }
      if (videoBlobUrlRef.current && videoBlobUrlRef.current.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(videoBlobUrlRef.current);
        } catch {}
        videoBlobUrlRef.current = null;
      }
    };
  }, []);

  // Reset all fields when modal opens to ensure no lingering dummy or prior media
  React.useEffect(() => {
    if (isOpen) {
      if (initialVideoSrc) {
        setPostMode('media');
        setMediaType('video');
        setVideoSrc(initialVideoSrc);
        setUploadedVideoUrl(
          !initialVideoSrc.startsWith('blob:') && !initialVideoSrc.startsWith('data:')
            ? initialVideoSrc
            : null
        );
        setVideoUploadPhase('ready');
        setVideoUploadPercent(100);
        setVideoUploadStageLabel('Video ready');
        setVideoTitle('Edited Video');
      } else if (initialAudioTrack) {
        setPostMode('media');
        setMediaType('video');
        setVideoSrc(undefined);
        setUploadedVideoUrl(null);
        setVideoUploadPhase('idle');
        setVideoUploadPercent(0);
        setVideoUploadStageLabel('');
        setVideoTitle('');
      } else {
        setPostMode('text');
        setMediaType('image');
        setVideoSrc(undefined);
        setUploadedVideoUrl(null);
        setVideoUploadPhase('idle');
        setVideoUploadPercent(0);
        setVideoUploadStageLabel('');
        setVideoTitle('');
      }

      if (initialAudioTrack) {
        const rightsCheck = verifyTrackSelectionAllowed(initialAudioTrack);
        if (rightsCheck.canSelect) {
          setSelectedAudioTrack(initialAudioTrack);
        } else {
          setSelectedAudioTrack(null);
          setValidationError(
            rightsCheck.reason || 'This audio track cannot be reused under current licensing rules.'
          );
        }
      } else {
        setSelectedAudioTrack(null);
      }

      setAllowOriginalAudioReuse(false);
      setCaption('');
      setPrompt('');
      setSelectedGradient('none');
      setVisibility(normalizeDefaultPostAudience(userProfile?.defaultPostAudience));
      setMediaGallery([]);
      setVideoThumbnail(undefined);
      setValidationError(null);
      setVideoUploadError(null);
      setIsPublishing(false);
      setUploadProgress(null);
      setHasVideoPreviewError(false);
      setVideoPreviewErrorDetails(null);
      setVideoDuration(0);
      rawVideoSourceFileRef.current = null;
      selectedVideoFileRef.current = null;
      videoUploadInFlightRef.current = false;
      setSelectedVideoMetadata(null);
      isSubmittingRef.current = false;
      setIsSeriesEnabled(false);
      setNewSeriesTitle('');
      setNewSeriesDescription('');
      setSeriesPartNumber(1);
      setSeriesTotalParts('');
      setSeriesIsOngoing(false);
    }
  }, [isOpen, initialVideoSrc, initialAudioTrack, userProfile?.id, userProfile?.defaultPostAudience]);

  // Keep creator series dropdown isolated strictly between 'text' and 'video' modes
  useEffect(() => {
    if (!isOpen || !userProfile?.id || userProfile.id === 'guest') return;
    const desiredType = postMode === 'text' ? 'text' : 'video';
    let active = true;
    fetchCreatorVideoSeries(userProfile.id, desiredType).then((list) => {
      if (!active) return;
      setCreatorSeriesList(list);
      if (list.length > 0) {
        setSeriesMode('existing');
        setSelectedSeriesId(list[0].seriesId);
      } else {
        setSeriesMode('new');
        setSelectedSeriesId('');
      }
    });
    return () => {
      active = false;
    };
  }, [isOpen, postMode, userProfile?.id]);

  const handleClose = () => {
    if (isPublishing) {
      if (uploadAbortControllerRef.current) {
        uploadAbortControllerRef.current.abort();
        uploadAbortControllerRef.current = null;
      }
      isSubmittingRef.current = false;
      setIsPublishing(false);
      setUploadProgress(null);
    }
    if (videoBlobUrlRef.current && videoBlobUrlRef.current.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(videoBlobUrlRef.current);
      } catch {}
      videoBlobUrlRef.current = null;
    }
    setValidationError(null);
    setIsPublishing(false);
    setUploadProgress(null);
    setVideoSrc(undefined);
    setVideoDuration(0);
    setVideoTitle('');
    setVideoThumbnail(undefined);
    setMediaGallery([]);
    setCaption('');
    setPrompt('');
    setHasVideoPreviewError(false);
    setVideoPreviewErrorDetails(null);
    rawVideoSourceFileRef.current = null;
    selectedVideoFileRef.current = null;
    setSelectedVideoMetadata(null);
    setIsSeriesEnabled(false);
    setNewSeriesTitle('');
    setNewSeriesDescription('');
    setSeriesPartNumber(1);
    setSeriesTotalParts('');
    isSubmittingRef.current = false;
    onClose();
  };

  if (!isOpen) return null;

  const pages = getPages();
  const groups = getGroups();

  const runPostVideoUpload = async (fileToUpload: File) => {
    if (videoUploadInFlightRef.current) return;
    const isBn = getPreferredTranslationLanguage() === 'bn';
    const uploadToken = ++activeVideoUploadIdRef.current;
    videoUploadInFlightRef.current = true;
    const controller = new AbortController();
    uploadAbortControllerRef.current = controller;

    setValidationError(null);
    setVideoUploadError(null);
    setUploadedVideoUrl(null);
    setVideoUploadPhase('uploading');
    setVideoUploadPercent(5);
    setVideoUploadStageLabel(isBn ? 'ভিডিও আপলোড হচ্ছে...' : 'Uploading video...');

    try {
      const result = await uploadMediaItem(fileToUpload, {
        userId: userProfile?.id,
        type: 'video',
        fileName: fileToUpload.name,
        signal: controller.signal,
        visibility,
        onProgress: (info: UploadProgressInfo) => {
          if (activeVideoUploadIdRef.current !== uploadToken) return;
          if (info.stage === 'preparing') {
            setVideoUploadPhase('uploading');
            setVideoUploadPercent(info.percent);
            setVideoUploadStageLabel(
              isBn
                ? `আপলোডের জন্য প্রস্তুত হচ্ছে... ${info.percent}%`
                : `Preparing video... ${info.percent}%`
            );
          } else if (info.stage === 'uploading') {
            setVideoUploadPhase('uploading');
            setVideoUploadPercent(info.percent);
            setVideoUploadStageLabel(
              isBn
                ? `ভিডিও আপলোড হচ্ছে... ${info.percent}%`
                : `Uploading video... ${info.percent}%`
            );
          } else if (info.stage === 'processing') {
            setVideoUploadPhase('processing');
            setVideoUploadPercent(info.percent);
            setVideoUploadStageLabel(isBn ? 'ভিডিও প্রক্রিয়াকরণ হচ্ছে...' : 'Processing video...');
          } else if (info.stage === 'done') {
            setVideoUploadPhase('ready');
            setVideoUploadPercent(100);
            setVideoUploadStageLabel(isBn ? 'ভিডিও আপলোডের জন্য প্রস্তুত' : 'Video uploaded and ready');
          }
        },
      });

      if (activeVideoUploadIdRef.current !== uploadToken) return;
      if (!result?.url || result.url.startsWith('blob:') || result.url.startsWith('data:')) {
        throw new Error('Upload finished without a permanent video URL. Please retry upload.');
      }

      setUploadedVideoUrl(result.url);
      setVideoUploadPhase('ready');
      setVideoUploadPercent(100);
      setVideoUploadStageLabel(isBn ? 'ভিডিও আপলোডের জন্য প্রস্তুত' : 'Video uploaded and ready');
    } catch (err: any) {
      if (activeVideoUploadIdRef.current !== uploadToken) return;
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        setVideoUploadPhase('idle');
        setVideoUploadPercent(0);
        setVideoUploadStageLabel('');
        return;
      }
      setVideoUploadPhase('error');
      setVideoUploadError(
        err?.message ||
          (isBn
            ? 'ভিডিও আপলোড ব্যর্থ হয়েছে। সংযোগ যাচাই করে আবার চেষ্টা করুন।'
            : 'Video upload failed. Please check your connection and retry.')
      );
    } finally {
      if (activeVideoUploadIdRef.current === uploadToken) {
        videoUploadInFlightRef.current = false;
        if (uploadAbortControllerRef.current === controller) {
          uploadAbortControllerRef.current = null;
        }
      }
    }
  };

  const prepareAndUploadPostVideo = async (file: File) => {
    if (videoUploadInFlightRef.current) return;
    const isBn = getPreferredTranslationLanguage() === 'bn';
    const prepToken = ++activeVideoUploadIdRef.current;
    const prepController = new AbortController();
    uploadAbortControllerRef.current = prepController;

    rawVideoSourceFileRef.current = file;
    selectedVideoFileRef.current = null;
    setMediaType('video');
    setPostMode('media');
    setMediaGallery([]);
    setUploadedVideoUrl(null);
    setVideoUploadError(null);
    setValidationError(null);
    setVideoUploadPhase('validating');
    setVideoUploadPercent(4);
    setVideoUploadStageLabel(isBn ? 'ভিডিও যাচাই করা হচ্ছে...' : 'Checking video...');

    let preparedFile = file;
    let preparedMime = file.type || 'video/mp4';

    try {
      const prepared = await prepareVideoForUpload(file, {
        qualityMode,
        signal: prepController.signal,
        onProgress: (info) => {
          if (activeVideoUploadIdRef.current !== prepToken) return;
          setVideoUploadPhase('validating');
          setVideoUploadPercent(info.percent);
          setVideoUploadStageLabel(info.label);
        },
      });
      if (activeVideoUploadIdRef.current !== prepToken || prepController.signal.aborted) {
        return;
      }
      preparedFile = prepared.uploadFile;
      preparedMime = prepared.mimeType;
      if (prepared.inspection?.durationSeconds > 0 && Number.isFinite(prepared.inspection.durationSeconds)) {
        setVideoDuration(Math.max(1, Math.round(prepared.inspection.durationSeconds)));
      } else {
        setVideoDuration(0);
      }
    } catch (valErr: any) {
      if (activeVideoUploadIdRef.current !== prepToken) return;
      if (valErr?.name === 'AbortError' || prepController.signal.aborted) {
        setVideoUploadPhase('idle');
        setVideoUploadPercent(0);
        setVideoUploadStageLabel('');
        return;
      }
      setVideoUploadPhase('error');
      setVideoUploadPercent(0);
      setVideoUploadStageLabel('');
      const msg =
        valErr?.message ||
        (isBn ? 'নির্বাচিত ভিডিও ফরম্যাট বা আকার সমর্থিত নয়।' : 'Selected video format or size is not supported.');
      setVideoUploadError(msg);
      setValidationError(msg);
      return;
    } finally {
      if (uploadAbortControllerRef.current === prepController) {
        uploadAbortControllerRef.current = null;
      }
    }

    // Revoke prior blob URL to prevent memory leaks while ensuring preview reliability
    if (videoBlobUrlRef.current && videoBlobUrlRef.current.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(videoBlobUrlRef.current);
      } catch {}
    }
    const blobUrl = URL.createObjectURL(preparedFile);
    videoBlobUrlRef.current = blobUrl;
    selectedVideoFileRef.current = preparedFile;
    setSelectedVideoMetadata({
      name: preparedFile.name,
      size: preparedFile.size,
      type: preparedMime,
    });
    setVideoSrc(blobUrl);
    // Reset preview error states whenever a new video is selected
    setHasVideoPreviewError(false);
    setVideoPreviewErrorDetails(null);

    if (!videoTitle.trim()) {
      const cleanName = preparedFile.name.replace(/\.[^/.]+$/, '');
      setVideoTitle(cleanName);
    }

    saveMediaItem({
      userId: userProfile.id,
      type: 'video',
      dataUrl: blobUrl,
      name: preparedFile.name,
      sizeBytes: preparedFile.size,
      mimeType: preparedMime,
    }).catch(() => {});

    await runPostVideoUpload(preparedFile);
  };

  const handleRetryPostVideoUpload = () => {
    if (videoUploadInFlightRef.current) return;
    if (selectedVideoFileRef.current) {
      runPostVideoUpload(selectedVideoFileRef.current);
      return;
    }
    if (rawVideoSourceFileRef.current) {
      prepareAndUploadPostVideo(rawVideoSourceFileRef.current);
    }
  };

  const handleCancelPostVideoUpload = () => {
    activeVideoUploadIdRef.current += 1;
    videoUploadInFlightRef.current = false;
    if (uploadAbortControllerRef.current) {
      try {
        uploadAbortControllerRef.current.abort();
      } catch {}
      uploadAbortControllerRef.current = null;
    }
    handleRemoveVideo();
  };

  const handleMediaUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    // Always reset input AFTER snapshotting live FileList so re-picking the same file works cleanly
    e.target.value = '';
    if (files.length === 0) return;
    setValidationError(null);
    setVideoUploadError(null);

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const normalizedType = (file.type || '').toLowerCase();
      let isVideo =
        normalizedType.startsWith('video') ||
        /\.(mp4|webm|mov|m4v|3gp|3g2|ogv|ogg|mkv|avi|wmv|flv)$/i.test(file.name);

      // Android gallery URIs often supply file.type === '' or 'application/octet-stream' with extensionless names
      if (!isVideo && (!normalizedType || normalizedType === 'application/octet-stream') && !/\.(jpe?g|png|gif|webp|bmp|heic|heif|svg)$/i.test(file.name)) {
        try {
          const headerBytes = await readBlobHeaderBytes(file, 64);
          const sniffed = detectVideoMimeFromBytes(headerBytes);
          if (sniffed && !sniffed.isNonVideoSignature) {
            isVideo = true;
          }
        } catch {
          // fall through to standard handling
        }
      }

      if (isVideo) {
        if (uploadAbortControllerRef.current) {
          activeVideoUploadIdRef.current += 1;
          videoUploadInFlightRef.current = false;
          try {
            uploadAbortControllerRef.current.abort();
          } catch {}
          uploadAbortControllerRef.current = null;
        }

        await prepareAndUploadPostVideo(file);
        break; // Only 1 video per post
      } else {
        const rawBase64 = await fileToBase64(file);
        const base64 = await compressImageDataUrl(rawBase64, 900, 900, 0.75);

        // Save media to persistent IndexedDB
        await saveMediaItem({
          userId: userProfile.id,
          type: 'image',
          dataUrl: base64,
          name: file.name,
          sizeBytes: file.size,
          mimeType: file.type,
        });

        if (videoBlobUrlRef.current && videoBlobUrlRef.current.startsWith('blob:')) {
          try {
            URL.revokeObjectURL(videoBlobUrlRef.current);
          } catch {}
          videoBlobUrlRef.current = null;
        }
        selectedVideoFileRef.current = null;
        setSelectedVideoMetadata(null);
        setHasVideoPreviewError(false);
        setVideoPreviewErrorDetails(null);
        setMediaType('image');
        setVideoSrc(undefined);
        setVideoDuration(0);
        setVideoTitle('');
        setVideoThumbnail(undefined);
        setMediaGallery((prev) => [...prev, base64]);
        setPostMode('media');
      }
    }
  };

  const handleThumbnailUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setValidationError(null);
    const rawBase64 = await fileToBase64(file);
    const base64 = await compressImageDataUrl(rawBase64, 800, 800, 0.75);
    setVideoThumbnail(base64);
  };

  const handleRemoveMedia = (index: number) => {
    setValidationError(null);
    setMediaGallery((prev) => prev.filter((_, idx) => idx !== index));
    if (mediaGallery.length <= 1 && !videoSrc) {
      setPostMode('text');
    }
  };

  const handleRemoveVideo = () => {
    activeVideoUploadIdRef.current += 1;
    videoUploadInFlightRef.current = false;
    if (uploadAbortControllerRef.current) {
      try {
        uploadAbortControllerRef.current.abort();
      } catch {}
      uploadAbortControllerRef.current = null;
    }
    setValidationError(null);
    setVideoUploadError(null);
    setVideoUploadPhase('idle');
    setVideoUploadPercent(0);
    setVideoUploadStageLabel('');
    setUploadedVideoUrl(null);
    if (videoBlobUrlRef.current && videoBlobUrlRef.current.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(videoBlobUrlRef.current);
      } catch {}
      videoBlobUrlRef.current = null;
    }
    rawVideoSourceFileRef.current = null;
    selectedVideoFileRef.current = null;
    setSelectedVideoMetadata(null);
    setHasVideoPreviewError(false);
    setVideoPreviewErrorDetails(null);
    setVideoSrc(undefined);
    setVideoDuration(0);
    setVideoTitle('');
    setVideoThumbnail(undefined);
    if (mediaGallery.length === 0) {
      setPostMode('text');
    }
  };

  const handleClearAllMedia = () => {
    setValidationError(null);
    setMediaGallery([]);
    if (videoBlobUrlRef.current && videoBlobUrlRef.current.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(videoBlobUrlRef.current);
      } catch {}
      videoBlobUrlRef.current = null;
    }
    rawVideoSourceFileRef.current = null;
    selectedVideoFileRef.current = null;
    setSelectedVideoMetadata(null);
    setHasVideoPreviewError(false);
    setVideoPreviewErrorDetails(null);
    setVideoSrc(undefined);
    setVideoDuration(0);
    setVideoTitle('');
    setVideoThumbnail(undefined);
    setPostMode('text');
  };

  // 1. AI Magic Caption & Hashtags Generation
  const handleGenerateAICaption = async () => {
    setIsGeneratingAI(true);
    setAiStatusMessage('✨ Background AI is crafting caption & trending hashtags...');
    try {
      const firstImage = mediaGallery[0] || undefined;
      const result = await generateAICaptionAndHashtags({
        userInput: caption || prompt,
        imageBase64: firstImage,
        language: aiLanguage,
        tone: aiTone,
      });

      if (result.caption) {
        setCaption(result.caption);
      }
      if (result.hashtags && result.hashtags.length > 0) {
        setAiGeneratedTags(result.hashtags);
      }
      setAiStatusMessage(`Generated with ${result.modelUsed || 'Metfa Social'}`);
    } catch (err) {
      console.warn('AI Caption generation error:', err);
    } finally {
      setIsGeneratingAI(false);
      setTimeout(() => setAiStatusMessage(null), 4000);
    }
  };

  // 2. AI Text Refinement
  const handleRefineText = async (mode: 'fix_grammar' | 'expand' | 'tone') => {
    if (!caption.trim()) return;
    setIsGeneratingAI(true);
    setAiStatusMessage(`✨ Refining text (${mode})...`);
    try {
      const result = await refineTextWithAI({
        text: caption,
        mode,
        tone: aiTone,
      });

      if (result.refinedText) {
        setCaption(result.refinedText);
      }
      setAiStatusMessage('Text successfully refined!');
    } catch (err) {
      console.warn('AI Text Refine error:', err);
    } finally {
      setIsGeneratingAI(false);
      setTimeout(() => setAiStatusMessage(null), 3000);
    }
  };

  const handleAddHashtag = (tag: string) => {
    const cleanTag = tag.startsWith('#') ? tag : `#${tag}`;
    if (!caption.includes(cleanTag)) {
      setCaption((prev) => `${prev.trim()} ${cleanTag}`.trim());
    }
  };

  const handlePostVideoMetadata = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const video = e.currentTarget;
    let d = video.duration;
    if (!Number.isFinite(d) || isNaN(d) || d <= 0) {
      if (video.seekable && video.seekable.length > 0) {
        try {
          const sEnd = video.seekable.end(video.seekable.length - 1);
          if (Number.isFinite(sEnd) && sEnd > 0) d = sEnd;
        } catch {}
      }
    }
    if (Number.isFinite(d) && !isNaN(d) && d > 0) {
      setVideoDuration(Math.max(1, Math.round(d)));
    }
  };

  /**
   * Diagnostic video preview error handler.
   * Captures error code and message from HTMLMediaElement before UI state transition.
   */
  const handleVideoError = (e: React.SyntheticEvent<HTMLVideoElement, Event>) => {
    const mediaErr = e.currentTarget.error;
    const errCode = mediaErr?.code;
    const errMsg = mediaErr?.message || '';

    console.warn('[CreatePostModal] Video preview decode error:', {
      code: errCode,
      message: errMsg,
      src: videoSrc,
      fileName: selectedVideoMetadata?.name || selectedVideoFileRef.current?.name,
      fileSize: selectedVideoMetadata?.size || selectedVideoFileRef.current?.size,
      fileType: selectedVideoMetadata?.type || selectedVideoFileRef.current?.type,
    });

    setVideoPreviewErrorDetails({
      code: errCode,
      message: errMsg || (errCode === 4
        ? 'Media format or codec is not supported for inline preview in this browser'
        : errCode === 3
        ? 'A decoding error occurred while loading this video'
        : errCode === 2
        ? 'A network error occurred while reading the media'
        : errCode === 1
        ? 'Media loading was aborted'
        : 'Inline preview unavailable'),
    });
    setHasVideoPreviewError(true);
  };

  const handleSubmit = async () => {
    if (isPublishing || isSubmittingRef.current) return;
    setValidationError(null);

    if (
      videoUploadPhase === 'validating' ||
      videoUploadPhase === 'uploading' ||
      videoUploadPhase === 'processing'
    ) {
      setValidationError('Video upload is still in progress. Please wait for it to finish or cancel upload.');
      return;
    }

    if (videoUploadPhase === 'error' && !uploadedVideoUrl && !initialVideoSrc) {
      setValidationError(
        videoUploadError || 'Video upload did not complete. Tap Retry Upload before publishing.'
      );
      return;
    }

    // Validation 1: Video Post must have a video title
    if (videoSrc && !videoTitle.trim()) {
      setValidationError('Please enter a descriptive title for your video.');
      return;
    }

    // Validation 2: Pure text post must have text
    if (postMode === 'text' && !videoSrc && mediaGallery.length === 0 && !caption.trim()) {
      setValidationError('Please write what is on your mind before publishing.');
      return;
    }

    // Validation 3: Media post with no media attached must have at least text
    if (postMode === 'media' && !videoSrc && mediaGallery.length === 0 && !caption.trim()) {
      setValidationError('Please upload at least one photo or video, or enter post text.');
      return;
    }

    let pageId: string | undefined;
    let pageName: string | undefined;
    let groupId: string | undefined;
    let groupName: string | undefined;

    if (selectedIdentity.startsWith('page_')) {
      const page = pages.find((p) => p.id === selectedIdentity);
      if (page) {
        pageId = page.id;
        pageName = page.name;
      }
    } else if (selectedIdentity.startsWith('group_')) {
      const group = groups.find((g) => g.id === selectedIdentity);
      if (group) {
        groupId = group.id;
        groupName = group.name;
      }
    }

    const primaryImage = mediaGallery.length > 0 ? mediaGallery[0] : undefined;

    if (selectedAudioTrack) {
      const trackRights = verifyTrackSelectionAllowed(selectedAudioTrack);
      if (!trackRights.canSelect) {
        setValidationError(
          trackRights.reason || 'Selected soundtrack is not eligible for reuse under current rights rules.'
        );
        return;
      }
    }

    const effectivePrompt = videoSrc
      ? (videoTitle.trim() || caption.trim().slice(0, 80) || 'Metfa Video Post')
      : (prompt.trim() || caption.trim().slice(0, 80) || 'Metfa Social Update');

    isSubmittingRef.current = true;
    setIsPublishing(true);
    setUploadProgress(
      uploadedVideoUrl
        ? 'Attaching uploaded video & publishing post...'
        : videoSrc
        ? 'Uploading video to secure storage...'
        : 'Publishing post to feed...'
    );

    // Adaptive network timeout: 180 seconds rather than blind 28s interruption
    let isFinished = false;
    const abortController = new AbortController();
    uploadAbortControllerRef.current = abortController;
    const publishTimeout = setTimeout(() => {
      if (!isFinished) {
        abortController.abort();
      }
    }, 180000);

    try {
      let permanentVideoUrl = uploadedVideoUrl || videoSrc;

      // Ensure video is persistently uploaded BEFORE post is published
      // Never allow an ephemeral 'blob:' URL to be stored as a published post URL
      // Reuse uploadedVideoUrl when eager upload already succeeded so publish retries never force re-upload!
      if (
        !uploadedVideoUrl &&
        videoSrc &&
        (videoSrc.startsWith('blob:') || videoSrc.startsWith('data:'))
      ) {
        setUploadProgress('Uploading video to permanent storage...');
        const mediaSourceToUpload = selectedVideoFileRef.current || videoSrc;
        const uploadResult = await uploadMediaItem(mediaSourceToUpload, {
          userId: userProfile.id,
          type: 'video',
          fileName: selectedVideoMetadata?.name || `${videoTitle.trim() || 'video'}.mp4`,
          signal: abortController.signal,
          visibility,
        });

        // Guard against late upload completion if operation was aborted or cancelled
        if (abortController.signal.aborted || !isSubmittingRef.current) {
          throw new DOMException('The upload operation was aborted.', 'AbortError');
        }

        if (!uploadResult?.url || uploadResult.url.startsWith('blob:') || uploadResult.url.startsWith('data:')) {
          throw new Error('Upload failed: Could not persist video to permanent storage. Post was not published to prevent broken media.');
        }
        permanentVideoUrl = uploadResult.url;
        setUploadedVideoUrl(uploadResult.url);
      }

      // Guard: do not publish if aborted while upload was completing
      if (abortController.signal.aborted || !isSubmittingRef.current) {
        throw new DOMException('The upload operation was aborted.', 'AbortError');
      }

      setUploadProgress('Finalizing post publication...');

      // Build explicit Video Series or Text Series linkage if creator enabled it
      let resolvedSeriesMeta: VideoSeriesMeta | undefined;
      const canAttachSeries =
        isSeriesEnabled && (postMode === 'text' || Boolean(videoSrc));
      if (canAttachSeries) {
        const activeSeriesType = postMode === 'text' && !videoSrc ? 'text' : 'video';
        const parsedTotal =
          !seriesIsOngoing && seriesTotalParts.trim()
            ? Math.max(1, Math.floor(Number(seriesTotalParts)))
            : undefined;
        const normalizedPart = Math.max(1, Math.floor(Number(seriesPartNumber) || 1));

        if (seriesMode === 'existing' && selectedSeriesId) {
          const matchedSeries = creatorSeriesList.find((s) => s.seriesId === selectedSeriesId);
          if (matchedSeries) {
            resolvedSeriesMeta = {
              seriesId: matchedSeries.seriesId,
              seriesTitle: matchedSeries.title,
              seriesDescription: matchedSeries.description,
              creatorId: userProfile.id,
              partNumber: normalizedPart,
              totalParts: parsedTotal || matchedSeries.totalParts,
              visibility,
              isPublished: true,
              seriesType: activeSeriesType,
              isOngoing: seriesIsOngoing || Boolean(matchedSeries.isOngoing),
            };
          }
        } else if (newSeriesTitle.trim()) {
          const createdSeries = await createCreatorVideoSeries({
            creatorId: userProfile.id,
            title: newSeriesTitle.trim(),
            description: newSeriesDescription.trim() || undefined,
            totalParts: parsedTotal,
            visibility,
            seriesType: activeSeriesType,
            isOngoing: seriesIsOngoing,
          });
          resolvedSeriesMeta = {
            seriesId: createdSeries.seriesId,
            seriesTitle: createdSeries.title,
            seriesDescription: createdSeries.description,
            creatorId: userProfile.id,
            partNumber: normalizedPart,
            totalParts: createdSeries.totalParts || parsedTotal,
            visibility,
            isPublished: true,
            seriesType: activeSeriesType,
            isOngoing: seriesIsOngoing || Boolean(createdSeries.isOngoing),
          };
        }
      }

      // Resolve canonical AudioTrack (reused track OR original video track reference without re-upload)
      const tempPostId = `post_${Date.now()}`;
      let resolvedAudioTrack: AudioTrack | undefined = selectedAudioTrack || undefined;
      const shouldRecordUsageAfterPublish = Boolean(selectedAudioTrack);
      if (!resolvedAudioTrack && permanentVideoUrl) {
        resolvedAudioTrack =
          createOriginalSoundRecord({
            userId: userProfile.id,
            username: userProfile.username,
            userAvatar: userProfile.avatar,
            reelId: tempPostId,
            videoSrc: permanentVideoUrl,
            duration: videoDuration > 0 ? videoDuration : 0,
            title: `Original sound — @${userProfile.username.replace('@', '')}`,
            allowReuse: allowOriginalAudioReuse,
          }) || undefined;
      }

      await onPostCreated({
        author: {
          id: userProfile.id,
          name: userProfile.name,
          username: userProfile.username,
          avatar: userProfile.avatar,
          isVerified: userProfile.isVerified,
          profilePrivacy: userProfile.profilePrivacy || 'public',
        },
        authorProfilePrivacy: userProfile.profilePrivacy || 'public',
        visibility,
        pageId,
        pageName,
        groupId,
        groupName,
        prompt: effectivePrompt,
        caption: caption.trim(),
        videoTitle: videoSrc ? videoTitle.trim() : undefined,
        videoThumbnail: videoSrc ? (videoThumbnail || undefined) : undefined,
        series: resolvedSeriesMeta,
        stylePreset: postMode === 'media' ? stylePreset : undefined,
        // Crucial: When video is uploaded, NEVER attach old photos or dummy cover
        imageSrc: videoSrc ? (videoThumbnail || undefined) : primaryImage,
        imageGallery: videoSrc ? undefined : (mediaGallery.length > 0 ? mediaGallery : undefined),
        videoSrc: permanentVideoUrl || undefined,
        textBackgroundPreset: postMode === 'text' && selectedGradient !== 'none' ? selectedGradient : undefined,
        postType: postMode === 'text' ? 'text' : 'media',
        audioTrack: resolvedAudioTrack,
        tags: aiGeneratedTags.length > 0 ? aiGeneratedTags : ['MetfaAI', 'SocialFirst'],
        feedType: 'for_you',
      });

      if (shouldRecordUsageAfterPublish && resolvedAudioTrack) {
        recordTrackUsage(resolvedAudioTrack.id);
      }

      isFinished = true;
      clearTimeout(publishTimeout);
      uploadAbortControllerRef.current = null;
      isSubmittingRef.current = false;

      // Successful publish: revoke blob URL now that media is permanently stored
      if (videoBlobUrlRef.current && videoBlobUrlRef.current.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(videoBlobUrlRef.current);
        } catch {}
        videoBlobUrlRef.current = null;
      }

      // Successful publish -> reset and close cleanly
      rawVideoSourceFileRef.current = null;
      selectedVideoFileRef.current = null;
      setSelectedVideoMetadata(null);
      setUploadedVideoUrl(null);
      setVideoUploadPhase('idle');
      setVideoUploadPercent(0);
      setVideoUploadStageLabel('');
      setVideoUploadError(null);
      setHasVideoPreviewError(false);
      setVideoPreviewErrorDetails(null);
      setVideoSrc(undefined);
      setVideoDuration(0);
      setVideoTitle('');
      setVideoThumbnail(undefined);
      setMediaGallery([]);
      setCaption('');
      setPrompt('');
      setIsPublishing(false);
      setUploadProgress(null);
      onClose();
    } catch (err: any) {
      isFinished = true;
      clearTimeout(publishTimeout);
      uploadAbortControllerRef.current = null;
      isSubmittingRef.current = false;
      console.error('[CreatePostModal] Error publishing post:', err);
      setIsPublishing(false);
      setUploadProgress(null);

      // CRITICAL: On upload or publish failure, preserve caption, prompt, title, and selected video in composer
      if (err?.name === 'AbortError' || abortController.signal.aborted) {
        setValidationError('Publishing timed out after 3 minutes. Your video and caption have been preserved. Please check your connection and try again.');
      } else {
        setValidationError(err?.message || 'Failed to publish post. Your media and caption have been preserved. Please check your connection and try again.');
      }
    }
  };

  const activeGradientClass = TEXT_GRADIENTS.find((g) => g.id === selectedGradient)?.bgClass || 'bg-gray-950 text-white';

  return (
    <div
      onClick={isFullscreen ? undefined : handleClose}
      className={
        isFullscreen
          ? 'fixed inset-0 z-50 flex flex-col bg-white text-slate-900 w-full h-full overflow-hidden animate-fadeIn'
          : 'fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/80 backdrop-blur-md animate-fadeIn'
      }
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={
          isFullscreen
            ? 'flex-1 flex flex-col w-full h-full overflow-hidden bg-white text-slate-900'
            : 'bg-white border border-slate-200 rounded-3xl max-w-2xl w-full p-4 sm:p-6 shadow-2xl relative overflow-hidden max-h-[92vh] flex flex-col text-slate-900'
        }
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between px-4 sm:px-8 py-3.5 border-b border-slate-100 shrink-0 bg-white">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-purple-600 to-teal-500 flex items-center justify-center text-white shadow-md">
              <Plus className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm sm:text-base font-black text-slate-900 leading-tight">Create Post</h3>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-purple-100 text-purple-700 border border-purple-200">
                  Full-Screen Composer
                </span>
              </div>
              <p className="text-[11px] text-slate-500 font-medium">Publish to Social Feed with ample space to write & review</p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setIsFullscreen(!isFullscreen)}
              disabled={isPublishing}
              className="p-2 rounded-xl bg-slate-100 text-slate-600 hover:text-purple-700 hover:bg-purple-50 transition cursor-pointer disabled:opacity-50"
              title={isFullscreen ? 'Exit Full Screen' : 'Enter Full Screen'}
              aria-label="Toggle Fullscreen"
            >
              {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={handleClose}
              disabled={isPublishing}
              className="p-2 rounded-xl bg-slate-100 text-slate-500 hover:text-slate-900 hover:bg-slate-200 transition cursor-pointer disabled:opacity-50"
              title="Close"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Form Body */}
        <div className="flex-1 overflow-y-auto w-full max-w-4xl mx-auto px-4 sm:px-8 py-4 sm:py-6 space-y-5 scrollbar-thin">
          {/* Validation Error Banner */}
          {validationError && (
            <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-2xl flex items-center gap-3 text-rose-700 text-xs sm:text-sm font-semibold shadow-2xs">
              <AlertCircle className="w-5 h-5 shrink-0 text-rose-600" />
              <span className="flex-1">{validationError}</span>
              <button
                type="button"
                onClick={() => setValidationError(null)}
                className="text-rose-500 hover:text-rose-800 p-1 transition cursor-pointer"
                title="Dismiss"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Upload Progress Banner */}
          {isPublishing && uploadProgress && (
            <div className="p-3 bg-purple-50 border border-purple-200 rounded-2xl flex items-center gap-3 text-purple-700 text-xs sm:text-sm font-semibold shadow-2xs">
              <RotateCw className="w-4 h-4 shrink-0 text-purple-600 animate-spin" />
              <span className="flex-1">{uploadProgress}</span>
            </div>
          )}
          {/* 1. Identity Selector & Post Type Tabs */}
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 flex-1 min-w-[240px]">
              <img
                src={sanitizeAvatarUrl(userProfile?.avatar) || GUEST_AVATAR}
                alt={userProfile.name}
                className="w-9 h-9 rounded-full object-cover border border-purple-500/40 shrink-0"
              />
              <select
                value={selectedIdentity}
                onChange={(e) => setSelectedIdentity(e.target.value)}
                className="bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs sm:text-sm text-slate-900 focus:outline-none focus:border-purple-500 font-bold truncate flex-1"
              >
                <option value="personal">@{userProfile.username} (Personal)</option>
                {pages.map((p) => (
                  <option key={p.id} value={p.id}>
                    📄 Page: {p.name}
                  </option>
                ))}
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    👥 Group: {g.name}
                  </option>
                ))}
              </select>
            </div>

            {/* Post Format Toggle */}
            <div className="flex items-center bg-slate-100 p-1 rounded-xl border border-slate-200 shrink-0">
              <button
                type="button"
                onClick={() => setPostMode('text')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                  postMode === 'text' ? 'bg-purple-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Type className="w-4 h-4" />
                <span>Text Post</span>
              </button>
              <button
                type="button"
                onClick={() => setPostMode('media')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                  postMode === 'media' ? 'bg-purple-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <ImageIcon className="w-4 h-4" />
                <span>Media Post</span>
              </button>
            </div>
          </div>

          {/* 1b. Post Audience Selector */}
          <div className="bg-slate-50 border border-slate-200 rounded-2xl p-3 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-[11px] font-bold text-slate-600 uppercase tracking-wider flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-purple-600" />
                <span>Post Audience</span>
              </span>
              <div className="flex items-center gap-1.5 flex-wrap">
                {[
                  { id: 'public' as PostAudience, label: 'Public / Everyone', icon: Globe },
                  { id: 'followers' as PostAudience, label: 'Followers', icon: Users },
                  { id: 'only_me' as PostAudience, label: 'Only Me', icon: Lock },
                ].map((opt) => {
                  const IconComp = opt.icon;
                  const active = visibility === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setVisibility(opt.id)}
                      className={`px-2.5 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 border transition cursor-pointer ${
                        active
                          ? 'bg-purple-600 text-white border-purple-600 shadow-xs'
                          : 'bg-white text-slate-600 border-slate-200 hover:border-purple-300 hover:text-slate-900'
                      }`}
                    >
                      <IconComp className="w-3.5 h-3.5" />
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
            {userProfile.profilePrivacy === 'private' && visibility === 'public' && (
              <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-2.5 py-1.5 font-medium">
                Your profile is Private — only approved followers can view this post while your account remains private.
              </p>
            )}
          </div>

          {/* 2. Text / Gradient Post Composer View */}
          {postMode === 'text' ? (
            <div className="space-y-4 flex flex-col">
              <div
                className={`rounded-3xl p-5 sm:p-8 transition-all duration-300 min-h-[360px] sm:min-h-[460px] flex flex-col justify-between shadow-xs ${activeGradientClass}`}
              >
                <textarea
                  value={caption}
                  onChange={(e) => setCaption(e.target.value)}
                  placeholder={`What's happening, ${userProfile.name}? Share your thoughts, announcements, or ideas...`}
                  className={`w-full flex-1 min-h-[280px] sm:min-h-[380px] bg-transparent placeholder-slate-400 focus:outline-none resize-none font-medium text-base sm:text-lg leading-relaxed ${
                    selectedGradient !== 'none' ? 'text-white text-lg sm:text-xl font-bold text-center my-auto placeholder-white/70' : 'text-slate-900'
                  }`}
                  autoFocus
                />
                <div className="flex items-center justify-between pt-3 border-t border-black/5 shrink-0">
                  <span className={`text-xs font-mono font-medium ${selectedGradient !== 'none' ? 'text-white/80' : 'text-slate-400'}`}>
                    {caption.length} characters
                  </span>
                  <span className={`text-[11px] ${selectedGradient !== 'none' ? 'text-white/80' : 'text-slate-400'}`}>
                    Full-Screen View • Write & edit clearly
                  </span>
                </div>
              </div>

              {/* Background Color/Gradient Swatches */}
              <div className="flex items-center gap-2 overflow-x-auto py-1 shrink-0">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider shrink-0 flex items-center gap-1">
                  <Palette className="w-3.5 h-3.5 text-purple-600" />
                  Background
                </span>
                {TEXT_GRADIENTS.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => setSelectedGradient(g.id)}
                    className={`w-7 h-7 rounded-xl transition-transform shrink-0 cursor-pointer ${g.bgClass} ${
                      selectedGradient === g.id ? 'ring-2 ring-teal-400 scale-110 shadow-sm' : 'opacity-70 hover:opacity-100'
                    }`}
                    title={g.label}
                  />
                ))}
              </div>

              {/* Optional Explicit Creator-Linked Text Series / Serial Story Section */}
              <div className="bg-purple-50/50 border border-purple-200 rounded-2xl p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-purple-950 flex items-center gap-1.5">
                    <Layers className="w-4 h-4 text-purple-600" />
                    <span>Text Series / Serial Story (Optional)</span>
                  </span>
                  <button
                    type="button"
                    data-testid="toggle-text-series-btn"
                    onClick={() => setIsSeriesEnabled((prev) => !prev)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                      isSeriesEnabled
                        ? 'bg-teal-600 text-white border-teal-600'
                        : 'bg-white text-slate-600 border-slate-200 hover:border-purple-300'
                    }`}
                  >
                    {isSeriesEnabled ? 'Serial Story Active' : 'Add to Text Series'}
                  </button>
                </div>

                {isSeriesEnabled && (
                  <div className="bg-white border border-purple-200 rounded-xl p-3 space-y-2.5">
                    {creatorSeriesList.length > 0 && (
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={() => setSeriesMode('existing')}
                          className={`py-1.5 rounded-lg text-[11px] font-bold border cursor-pointer ${
                            seriesMode === 'existing'
                              ? 'bg-purple-600 text-white border-purple-600'
                              : 'bg-slate-50 text-slate-600 border-slate-200'
                          }`}
                        >
                          Existing Text Series
                        </button>
                        <button
                          type="button"
                          onClick={() => setSeriesMode('new')}
                          className={`py-1.5 rounded-lg text-[11px] font-bold border cursor-pointer ${
                            seriesMode === 'new'
                              ? 'bg-purple-600 text-white border-purple-600'
                              : 'bg-slate-50 text-slate-600 border-slate-200'
                          }`}
                        >
                          Create New Series
                        </button>
                      </div>
                    )}

                    {seriesMode === 'existing' && creatorSeriesList.length > 0 ? (
                      <select
                        data-testid="text-series-select"
                        value={selectedSeriesId}
                        onChange={(e) => setSelectedSeriesId(e.target.value)}
                        className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-900 focus:outline-none focus:border-purple-600"
                      >
                        {creatorSeriesList.map((s) => (
                          <option key={s.seriesId} value={s.seriesId}>
                            {s.title}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <div className="space-y-2">
                        <input
                          type="text"
                          data-testid="text-series-title-input"
                          value={newSeriesTitle}
                          onChange={(e) => setNewSeriesTitle(e.target.value)}
                          placeholder="Story / Series Title (e.g. Dhaka Chronicles)"
                          className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-purple-600"
                        />
                        <input
                          type="text"
                          data-testid="text-series-desc-input"
                          value={newSeriesDescription}
                          onChange={(e) => setNewSeriesDescription(e.target.value)}
                          placeholder="Short description (optional)"
                          className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-purple-600"
                        />
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="text-[10px] font-bold text-slate-500 block mb-1">
                          Part Number
                        </label>
                        <input
                          type="number"
                          min={1}
                          data-testid="text-series-part-input"
                          value={seriesPartNumber}
                          onChange={(e) => setSeriesPartNumber(Math.max(1, Number(e.target.value) || 1))}
                          className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-1.5 text-xs text-slate-900 focus:outline-none focus:border-purple-600 tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="text-[10px] font-bold text-slate-500 block mb-1">
                          Total Planned Parts (Optional)
                        </label>
                        <input
                          type="number"
                          min={1}
                          disabled={seriesIsOngoing}
                          data-testid="text-series-total-input"
                          value={seriesTotalParts}
                          onChange={(e) => setSeriesTotalParts(e.target.value)}
                          placeholder={seriesIsOngoing ? 'Ongoing' : 'Leave empty if unknown'}
                          className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-1.5 text-xs text-slate-900 focus:outline-none focus:border-purple-600 tabular-nums disabled:opacity-50"
                        />
                      </div>
                    </div>

                    <label className="flex items-center gap-2 text-[11px] font-semibold text-slate-700 cursor-pointer select-none pt-0.5">
                      <input
                        type="checkbox"
                        data-testid="text-series-ongoing-checkbox"
                        checked={seriesIsOngoing}
                        onChange={(e) => setSeriesIsOngoing(e.target.checked)}
                        className="rounded border-slate-300 text-purple-600 focus:ring-purple-500"
                      />
                      <span>Ongoing series (show "More parts coming soon")</span>
                    </label>
                  </div>
                )}
              </div>
            </div>
          ) : (
            /* 3. Media Post Composer View */
            <div className="space-y-4">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-bold text-slate-700 block">Caption & Description</label>
                  <span className="text-[11px] text-slate-400 font-mono">{caption.length} characters</span>
                </div>
                <textarea
                  value={caption}
                  onChange={(e) => setCaption(e.target.value)}
                  placeholder="Write your caption, story or description in detail..."
                  rows={6}
                  className="w-full bg-slate-50 border border-slate-200 rounded-2xl p-4 text-sm sm:text-base text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-purple-500 focus:bg-white resize-y font-medium leading-relaxed min-h-[160px]"
                />
              </div>

              {/* Video Preparation / Upload Progress & Error Banner (visible before and after preview URL creation) */}
              {mediaType === 'video' &&
                (videoUploadPhase === 'validating' ||
                  videoUploadPhase === 'uploading' ||
                  videoUploadPhase === 'processing' ||
                  videoUploadPhase === 'error' ||
                  (videoUploadPhase === 'ready' && Boolean(uploadedVideoUrl))) && (
                  <div className="space-y-2">
                    {(videoUploadPhase === 'validating' ||
                      videoUploadPhase === 'uploading' ||
                      videoUploadPhase === 'processing') && (
                      <div
                        data-testid="post-video-upload-progress"
                        className="p-3 bg-purple-100/70 border border-purple-300 rounded-xl space-y-2 text-xs text-purple-900"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <Loader2 className="w-4 h-4 text-purple-700 animate-spin shrink-0" />
                            <span className="font-semibold truncate">
                              {videoUploadStageLabel || 'Uploading video...'}
                            </span>
                          </div>
                          <button
                            type="button"
                            data-testid="post-cancel-video-upload-btn"
                            onClick={handleCancelPostVideoUpload}
                            className="px-2.5 py-1 rounded-lg bg-white border border-purple-200 hover:bg-slate-100 text-slate-700 text-[11px] font-bold shrink-0 cursor-pointer"
                          >
                            Cancel Upload
                          </button>
                        </div>
                        <div className="w-full h-1.5 rounded-full bg-purple-200 overflow-hidden">
                          <div
                            className="h-full bg-gradient-to-r from-purple-600 to-teal-500 transition-all duration-150"
                            style={{ width: `${Math.max(4, Math.min(100, videoUploadPercent))}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {videoUploadPhase === 'ready' && uploadedVideoUrl && (
                      <div
                        data-testid="post-video-upload-ready"
                        className="p-2.5 bg-teal-50 border border-teal-200 rounded-xl flex items-center justify-between gap-2 text-xs text-teal-800"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0" />
                          <span className="font-semibold truncate">
                            {videoUploadStageLabel || 'Video uploaded and ready'}
                          </span>
                        </div>
                        {selectedVideoMetadata?.size ? (
                          <span className="text-[10px] font-mono text-teal-700 shrink-0">
                            {(selectedVideoMetadata.size / (1024 * 1024)).toFixed(1)} MB
                          </span>
                        ) : null}
                      </div>
                    )}

                    {videoUploadPhase === 'error' && videoUploadError && (
                      <div
                        data-testid="post-video-upload-error"
                        className="p-3 bg-rose-50 border border-rose-200 rounded-xl space-y-2 text-xs text-rose-800"
                      >
                        <div className="flex items-start gap-2">
                          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                          <span className="leading-snug">{videoUploadError}</span>
                        </div>
                        <div className="flex items-center justify-end gap-2">
                          {(selectedVideoFileRef.current || rawVideoSourceFileRef.current) && (
                            <button
                              type="button"
                              data-testid="post-retry-video-upload-btn"
                              onClick={handleRetryPostVideoUpload}
                              className="px-3 py-1 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                            >
                              <RotateCcw className="w-3 h-3" />
                              <span>Retry Upload</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={handleCancelPostVideoUpload}
                            className="px-2.5 py-1 rounded-lg bg-white border border-rose-200 text-slate-700 text-[11px] font-bold cursor-pointer"
                          >
                            Clear Video
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

              {/* Video Specific View */}
              {videoSrc ? (
                <div className="space-y-3 bg-purple-50/60 border border-purple-200 rounded-2xl p-4">
                  {/* Video Title Field */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-bold text-purple-950 flex items-center gap-1.5">
                        <Video className="w-4 h-4 text-purple-600" />
                        <span>Video Title</span>
                        <span className="text-rose-500 font-bold">*</span>
                      </label>
                      <span className="text-[11px] text-purple-600 font-mono">Required</span>
                    </div>
                    <input
                      type="text"
                      value={videoTitle}
                      onChange={(e) => setVideoTitle(e.target.value)}
                      placeholder="Enter a descriptive title for this video..."
                      className="w-full bg-white border border-purple-200 rounded-xl px-3.5 py-2.5 text-sm font-semibold text-slate-900 focus:outline-none focus:border-purple-600 focus:ring-1 focus:ring-purple-600 shadow-2xs"
                    />
                  </div>

                  {/* Video Player & Actions */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                        <Film className="w-3.5 h-3.5 text-purple-600" />
                        <span>Video Preview</span>
                      </span>
                      <button
                        type="button"
                        onClick={handleCancelPostVideoUpload}
                        className="px-3 py-1.5 rounded-xl bg-rose-600 text-white hover:bg-rose-700 text-xs font-bold flex items-center gap-1.5 shadow-sm transition cursor-pointer"
                        title="Delete / Remove this video"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Remove Video</span>
                      </button>
                    </div>

                    <div className="relative rounded-2xl overflow-hidden bg-black border border-slate-300 min-h-48 flex items-center justify-center">
                      {hasVideoPreviewError ? (
                        <div className="w-full bg-slate-900 rounded-2xl p-4 sm:p-5 text-slate-200 border border-slate-800 space-y-3.5">
                          <div className="flex items-start gap-3">
                            <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0 mt-0.5">
                              <AlertCircle className="w-5 h-5" />
                            </div>
                            <div className="flex-1 min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-xs font-bold text-slate-100">Video Preview Unavailable</span>
                                {videoPreviewErrorDetails?.code && (
                                  <span className="text-[10px] font-mono px-2 py-0.5 rounded-md bg-slate-800 text-amber-300 border border-slate-700 font-semibold">
                                    Error Code {videoPreviewErrorDetails.code}
                                  </span>
                                )}
                              </div>
                              <p className="text-[11px] text-slate-300 mt-1 leading-relaxed">
                                The current browser cannot decode this video for inline playback. Your original file remains attached and ready to upload to secure storage.
                              </p>
                              {videoPreviewErrorDetails?.message && (
                                <p className="text-[10px] font-mono text-slate-400 mt-1 bg-slate-950/60 p-2 rounded-lg border border-slate-800/80 break-words">
                                  {videoPreviewErrorDetails.message}
                                </p>
                              )}
                            </div>
                          </div>

                          {/* File info banner */}
                          {selectedVideoMetadata && (
                            <div className="bg-slate-950/90 rounded-xl p-3 border border-slate-800 flex items-center justify-between text-[11px] gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                <Film className="w-4 h-4 text-purple-400 shrink-0" />
                                <span className="font-semibold text-slate-100 truncate" title={selectedVideoMetadata.name}>
                                  {selectedVideoMetadata.name}
                                </span>
                              </div>
                              <div className="flex items-center gap-2 text-slate-400 font-mono text-[10px] shrink-0">
                                <span className="text-slate-300">{(selectedVideoMetadata.size / (1024 * 1024)).toFixed(2)} MB</span>
                                {selectedVideoMetadata.type && (
                                  <span className="px-1.5 py-0.5 bg-slate-800 rounded text-purple-300 font-medium">
                                    {selectedVideoMetadata.type}
                                  </span>
                                )}
                              </div>
                            </div>
                          )}

                          {/* Actions: Continue to Upload or Remove */}
                          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-800">
                            <span className="text-[11px] text-slate-400">
                              Continue to upload this video file directly.
                            </span>
                            <div className="flex items-center gap-2 ml-auto">
                              <button
                                type="button"
                                onClick={handleRemoveVideo}
                                className="px-3 py-1.5 text-xs font-semibold text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-xl transition cursor-pointer"
                              >
                                Replace File
                              </button>
                              <button
                                type="button"
                                onClick={handleSubmit}
                                disabled={isPublishing}
                                className="px-4 py-2 bg-gradient-to-r from-purple-600 to-teal-500 hover:from-purple-500 hover:to-teal-400 text-white text-xs font-bold rounded-xl shadow-md transition flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                              >
                                <UploadCloud className="w-4 h-4" />
                                <span>Continue to Upload</span>
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <video
                          src={videoSrc}
                          controls
                          playsInline
                          preload="metadata"
                          poster={videoThumbnail}
                          className="w-full max-h-80 object-contain"
                          onLoadedMetadata={handlePostVideoMetadata}
                          onDurationChange={handlePostVideoMetadata}
                          onError={handleVideoError}
                        >
                          {selectedVideoMetadata?.type && (
                            <source src={videoSrc} type={selectedVideoMetadata.type} />
                          )}
                        </video>
                      )}
                    </div>
                  </div>

                  {/* Optional Custom Video Thumbnail / Cover */}
                  <div className="pt-2 border-t border-purple-200/80">
                    {videoThumbnail ? (
                      <div className="flex items-center justify-between gap-3 p-3 bg-white border border-purple-200 rounded-xl">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <img
                            src={videoThumbnail}
                            alt="Cover thumbnail"
                            className="w-14 h-14 rounded-lg object-cover border border-purple-300 shrink-0"
                          />
                          <div className="min-w-0">
                            <p className="text-xs font-bold text-slate-900">Custom Cover Thumbnail Attached</p>
                            <p className="text-[11px] text-slate-500">Displays before the video starts playing</p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setVideoThumbnail(undefined)}
                          className="px-2.5 py-1.5 rounded-lg bg-rose-50 text-rose-600 hover:bg-rose-100 text-xs font-bold flex items-center gap-1 transition cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Remove Cover</span>
                        </button>
                      </div>
                    ) : (
                      <label className="inline-flex items-center gap-2 px-3.5 py-2 bg-white hover:bg-purple-100/50 border border-purple-200 rounded-xl text-xs font-bold text-purple-700 cursor-pointer transition">
                        <input
                          type="file"
                          accept="image/*"
                          onChange={handleThumbnailUpload}
                          className="hidden"
                        />
                        <ImageIcon className="w-4 h-4 text-purple-600" />
                        <span>Add Custom Cover Thumbnail (Optional)</span>
                      </label>
                    )}
                  </div>

                  {/* Optional Explicit Creator-Linked Video Series Linking */}
                  <div className="pt-2 border-t border-purple-200/80 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-purple-950 flex items-center gap-1.5">
                        <Layers className="w-4 h-4 text-purple-600" />
                        <span>Video Series Episode (Optional)</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setIsSeriesEnabled((prev) => !prev)}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                          isSeriesEnabled
                            ? 'bg-teal-600 text-white border-teal-600'
                            : 'bg-white text-slate-600 border-slate-200 hover:border-purple-300'
                        }`}
                      >
                        {isSeriesEnabled ? 'Linked to Series' : 'Add to Series'}
                      </button>
                    </div>

                    {isSeriesEnabled && (
                      <div className="bg-white border border-purple-200 rounded-xl p-3 space-y-2.5">
                        {creatorSeriesList.length > 0 && (
                          <div className="grid grid-cols-2 gap-1.5">
                            <button
                              type="button"
                              onClick={() => setSeriesMode('existing')}
                              className={`py-1.5 rounded-lg text-[11px] font-bold border cursor-pointer ${
                                seriesMode === 'existing'
                                  ? 'bg-purple-600 text-white border-purple-600'
                                  : 'bg-slate-50 text-slate-600 border-slate-200'
                              }`}
                            >
                              Existing Series
                            </button>
                            <button
                              type="button"
                              onClick={() => setSeriesMode('new')}
                              className={`py-1.5 rounded-lg text-[11px] font-bold border cursor-pointer ${
                                seriesMode === 'new'
                                  ? 'bg-purple-600 text-white border-purple-600'
                                  : 'bg-slate-50 text-slate-600 border-slate-200'
                              }`}
                            >
                              New Series
                            </button>
                          </div>
                        )}

                        {seriesMode === 'existing' && creatorSeriesList.length > 0 ? (
                          <select
                            value={selectedSeriesId}
                            onChange={(e) => setSelectedSeriesId(e.target.value)}
                            className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-900 focus:outline-none focus:border-purple-600"
                          >
                            {creatorSeriesList.map((s) => (
                              <option key={s.seriesId} value={s.seriesId}>
                                {s.title}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <div className="space-y-2">
                            <input
                              type="text"
                              value={newSeriesTitle}
                              onChange={(e) => setNewSeriesTitle(e.target.value)}
                              placeholder="Series Title (e.g. Studio Workflow)"
                              className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-purple-600"
                            />
                            <input
                              type="text"
                              value={newSeriesDescription}
                              onChange={(e) => setNewSeriesDescription(e.target.value)}
                              placeholder="Series description (optional)"
                              className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-purple-600"
                            />
                          </div>
                        )}

                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="text-[10px] font-bold text-slate-500 block mb-1">
                              Part Number
                            </label>
                            <input
                              type="number"
                              min={1}
                              value={seriesPartNumber}
                              onChange={(e) => setSeriesPartNumber(Math.max(1, Number(e.target.value) || 1))}
                              className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-1.5 text-xs text-slate-900 focus:outline-none focus:border-purple-600 tabular-nums"
                            />
                          </div>
                          <div>
                            <label className="text-[10px] font-bold text-slate-500 block mb-1">
                              Total Parts (Optional)
                            </label>
                            <input
                              type="number"
                              min={1}
                              value={seriesTotalParts}
                              onChange={(e) => setSeriesTotalParts(e.target.value)}
                              placeholder="Ongoing"
                              className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-1.5 text-xs text-slate-900 focus:outline-none focus:border-purple-600 tabular-nums"
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              ) : mediaGallery.length > 0 ? (
                /* Multi-Photo Gallery Preview */
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-700">
                      Attached Photos ({mediaGallery.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => setMediaGallery([])}
                      className="text-xs font-bold text-rose-600 hover:text-rose-700 flex items-center gap-1 transition cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Clear All Photos</span>
                    </button>
                  </div>

                  <div className="grid grid-cols-3 sm:grid-cols-4 gap-2.5 max-h-56 overflow-y-auto p-1">
                    {mediaGallery.map((imgUrl, idx) => (
                      <div key={idx} className="relative group rounded-xl overflow-hidden aspect-square bg-slate-100 border border-slate-200 shadow-2xs">
                        <img src={imgUrl} alt={`Upload ${idx}`} className="w-full h-full object-cover" />
                        <button
                          type="button"
                          onClick={() => handleRemoveMedia(idx)}
                          className="absolute top-1.5 right-1.5 p-1.5 rounded-full bg-rose-600 text-white hover:bg-rose-700 transition shadow-sm cursor-pointer"
                          title="Remove this photo"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    <label className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl text-xs text-teal-700 font-bold cursor-pointer transition">
                      <input type="file" accept="image/*" multiple onChange={handleMediaUpload} className="hidden" />
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add More Photos</span>
                    </label>
                  </div>
                </div>
              ) : (
                /* Upload Buttons for Video and Photos + AI Editor */
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="border-2 border-dashed border-purple-200 hover:border-purple-600 rounded-2xl p-5 flex flex-col items-center justify-center cursor-pointer bg-purple-50/30 hover:bg-purple-50 transition group">
                    <input
                      data-testid="create-post-video-input"
                      type="file"
                      accept="video/*,.mp4,.webm,.mov,.m4v,.3gp"
                      onChange={handleMediaUpload}
                      className="hidden"
                    />
                    <div className="w-10 h-10 rounded-2xl bg-purple-100 text-purple-600 flex items-center justify-center mb-2 group-hover:scale-110 transition">
                      <Video className="w-5 h-5" />
                    </div>
                    <span className="text-xs font-bold text-slate-800 group-hover:text-purple-700">
                      Upload Video Post
                    </span>
                    <span className="text-[10px] text-slate-400 mt-0.5">MP4, WebM, MOV video</span>
                  </label>

                  <label className="border-2 border-dashed border-slate-200 hover:border-teal-500 rounded-2xl p-5 flex flex-col items-center justify-center cursor-pointer bg-slate-50 hover:bg-teal-50/30 transition group">
                    <input type="file" accept="image/*" multiple onChange={handleMediaUpload} className="hidden" />
                    <div className="w-10 h-10 rounded-2xl bg-teal-100 text-teal-700 flex items-center justify-center mb-2 group-hover:scale-110 transition">
                      <ImageIcon className="w-5 h-5" />
                    </div>
                    <span className="text-xs font-bold text-slate-800 group-hover:text-teal-700">
                      Upload Photos
                    </span>
                    <span className="text-[10px] text-slate-400 mt-0.5">Single or multi-photo gallery</span>
                  </label>

                  {onOpenAiEditor && (
                    <button
                      type="button"
                      onClick={onOpenAiEditor}
                      className="sm:col-span-2 border-2 border-dashed border-purple-300 hover:border-purple-600 rounded-2xl p-4 flex items-center justify-center gap-3 cursor-pointer bg-gradient-to-r from-purple-50/80 via-indigo-50/80 to-teal-50/80 hover:from-purple-100 hover:to-teal-100 transition group shadow-2xs"
                    >
                      <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-purple-600 to-teal-500 text-white flex items-center justify-center group-hover:scale-110 transition shadow-xs">
                        <Sparkles className="w-4 h-4" />
                      </div>
                      <div className="text-left">
                        <span className="text-xs font-bold text-slate-800 group-hover:text-purple-700 block">
                          Open AI Video & Audio Editor
                        </span>
                        <span className="text-[10px] text-slate-500">
                          Trim unwanted parts, clean voice, boost clarity, or crop to a Reel
                        </span>
                      </div>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 4. Licensed Audio Soundtrack Attachment */}
          <div className="bg-slate-50 border border-purple-200 rounded-2xl p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <Music className="w-3.5 h-3.5 text-purple-600" />
                <span>Background Audio Soundtrack</span>
              </span>
              <button
                type="button"
                onClick={() => setIsAudioPickerOpen(true)}
                className="text-[11px] font-bold text-teal-700 hover:text-teal-800 transition flex items-center gap-1"
              >
                <Plus className="w-3 h-3" />
                <span>{selectedAudioTrack ? 'Change Audio' : 'Add Music'}</span>
              </button>
            </div>

            {selectedAudioTrack ? (
              <div className="p-2.5 bg-purple-50 border border-purple-200 rounded-xl flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  {selectedAudioTrack.cover_url && (
                    <img
                      src={selectedAudioTrack.cover_url}
                      alt={selectedAudioTrack.title}
                      className="w-10 h-10 rounded-lg object-cover border border-purple-300 shrink-0"
                    />
                  )}
                  <div className="min-w-0">
                    <h4 className="text-xs font-bold text-slate-900 truncate">{selectedAudioTrack.title}</h4>
                    <p className="text-[10px] text-purple-700 truncate font-mono">
                      {selectedAudioTrack.artist} • {selectedAudioTrack.genre}
                    </p>
                    <button
                      type="button"
                      onClick={() => setIsLicenseModalOpen(true)}
                      className="text-[9px] text-teal-700 font-bold hover:underline flex items-center gap-1 mt-0.5"
                    >
                      <ShieldCheck className="w-3 h-3" />
                      <span>{selectedAudioTrack.license_type}</span>
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setSelectedAudioTrack(null)}
                  className="p-1.5 rounded-lg bg-slate-200 text-slate-600 hover:text-rose-600 hover:bg-rose-50 transition shrink-0"
                  title="Remove soundtrack"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                <p className="text-[11px] text-slate-500">
                  Attach licensed or royalty-free audio, or publish original video audio with optional reuse permission.
                </p>
                {Boolean(videoSrc) && (
                  <label className="p-2.5 rounded-xl bg-white border border-purple-200 flex items-center justify-between gap-2 cursor-pointer select-none">
                    <div className="min-w-0">
                      <span className="text-[11px] font-bold text-slate-800 block">
                        Allow others to reuse my original audio
                      </span>
                      <span className="text-[10px] text-slate-500 block">
                        {allowOriginalAudioReuse
                          ? 'Others can reuse your original audio in Reels and Video Posts with attribution.'
                          : 'Private to this video post only — audio reuse is disabled.'}
                      </span>
                    </div>
                    <input
                      type="checkbox"
                      data-testid="create-post-allow-original-reuse-toggle"
                      checked={allowOriginalAudioReuse}
                      onChange={(e) => setAllowOriginalAudioReuse(e.target.checked)}
                      className="rounded border-slate-300 text-teal-600 focus:ring-teal-500 shrink-0"
                    />
                  </label>
                )}
              </div>
            )}
          </div>

          {/* 5. ✨ Integrated AI Assistant Panel */}
          <div className="bg-slate-50 border border-purple-200 rounded-2xl p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => setIsAIAssistantOpen(!isAIAssistantOpen)}
                className="flex items-center gap-1.5 text-xs font-bold text-teal-800 hover:text-teal-900 transition"
              >
                <Sparkles className="w-4 h-4 text-teal-600 animate-pulse" />
                <span>✨ AI Magic Assistant</span>
                <span className="text-[10px] text-slate-500 font-normal">
                  ({isAIAssistantOpen ? 'Hide' : 'Tap to Expand'})
                </span>
              </button>

              {isGeneratingAI && (
                <span className="text-[10px] text-purple-600 font-mono flex items-center gap-1 animate-pulse">
                  <Wand2 className="w-3 h-3 animate-spin" />
                  Processing...
                </span>
              )}
            </div>

            {aiStatusMessage && (
              <div className="p-2 bg-purple-50 border border-purple-200 rounded-xl text-[11px] text-purple-800 animate-fadeIn">
                {aiStatusMessage}
              </div>
            )}

            {isAIAssistantOpen && (
              <div className="space-y-2.5 pt-2 border-t border-slate-200 animate-fadeIn">
                {/* Tone & Language Selectors */}
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div>
                    <span className="text-[10px] font-bold text-slate-600 block mb-1">Tone</span>
                    <select
                      value={aiTone}
                      onChange={(e) => setAiTone(e.target.value as any)}
                      className="w-full bg-white border border-slate-200 rounded-lg p-1.5 text-xs text-slate-900 focus:outline-none focus:border-purple-500"
                    >
                      <option value="Creative">Creative</option>
                      <option value="Casual">Casual</option>
                      <option value="Professional">Professional</option>
                      <option value="Hype">Viral / Hype 🔥</option>
                    </select>
                  </div>

                  <div>
                    <span className="text-[10px] font-bold text-slate-600 block mb-1">Language</span>
                    <select
                      value={aiLanguage}
                      onChange={(e) => setAiLanguage(e.target.value as any)}
                      className="w-full bg-white border border-slate-200 rounded-lg p-1.5 text-xs text-slate-900 focus:outline-none focus:border-purple-500"
                    >
                      <option value="auto">Auto Detect</option>
                      <option value="english">English</option>
                      <option value="bengali">বাংলা (Bengali)</option>
                    </select>
                  </div>
                </div>

                {/* AI Action Buttons */}
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <button
                    type="button"
                    disabled={isGeneratingAI}
                    onClick={handleGenerateAICaption}
                    className="px-3 py-1.5 bg-purple-100 hover:bg-purple-200 border border-purple-300 text-purple-800 rounded-xl text-xs font-bold transition flex items-center gap-1 shadow-xs"
                  >
                    <Wand2 className="w-3 h-3 text-teal-600" />
                    <span>Auto Caption & Hashtags</span>
                  </button>

                  <button
                    type="button"
                    disabled={isGeneratingAI || !caption.trim()}
                    onClick={() => handleRefineText('fix_grammar')}
                    className="px-2.5 py-1.5 bg-white hover:bg-slate-100 border border-slate-200 text-slate-700 rounded-xl text-xs font-bold transition"
                  >
                    Fix Grammar
                  </button>

                  <button
                    type="button"
                    disabled={isGeneratingAI || !caption.trim()}
                    onClick={() => handleRefineText('expand')}
                    className="px-2.5 py-1.5 bg-white hover:bg-slate-100 border border-slate-200 text-slate-700 rounded-xl text-xs font-bold transition"
                  >
                    Expand Story
                  </button>
                </div>

                {/* AI Generated Trending Hashtags pills */}
                {aiGeneratedTags.length > 0 && (
                  <div className="pt-2">
                    <span className="text-[10px] font-bold text-slate-600 block mb-1">
                      Suggested Trending Hashtags (Tap to add):
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {aiGeneratedTags.map((tag, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => handleAddHashtag(tag)}
                          className="px-2 py-0.5 bg-purple-50 hover:bg-purple-100 border border-purple-200 text-purple-700 rounded-full text-[10px] font-bold transition"
                        >
                          {tag}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Modal Footer Actions */}
        <div className="py-3.5 px-4 sm:px-8 border-t border-slate-100 shrink-0 flex items-center justify-between bg-white">
          <span className="text-xs text-slate-500 hidden sm:inline-block">
            {caption.trim().length > 0 ? `${caption.trim().split(/\s+/).length} words` : 'Social Post'}
          </span>
          <div className="flex items-center gap-2.5 ml-auto">
            <button
              type="button"
              onClick={handleClose}
              disabled={isPublishing}
              className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 hover:text-slate-900 text-xs sm:text-sm font-bold rounded-xl transition cursor-pointer disabled:opacity-50"
            >
              Cancel
            </button>

            <button
              type="button"
              onClick={handleSubmit}
              disabled={
                isPublishing ||
                videoUploadPhase === 'validating' ||
                videoUploadPhase === 'uploading' ||
                videoUploadPhase === 'processing' ||
                (!caption.trim() && mediaGallery.length === 0 && !videoSrc)
              }
              className="px-6 py-2.5 bg-gradient-to-r from-purple-600 to-teal-500 hover:from-purple-500 hover:to-teal-400 text-white text-xs sm:text-sm font-black rounded-xl shadow-md transition flex items-center gap-2 transform active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              {isPublishing ? (
                <>
                  <RotateCw className="w-4 h-4 animate-spin" />
                  <span>Publishing...</span>
                </>
              ) : videoUploadPhase === 'uploading' || videoUploadPhase === 'processing' ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Uploading {videoUploadPercent}%...</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-4 h-4" />
                  <span>Publish Post</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Audio Track Picker Modal */}
      <AudioTrackPickerModal
        isOpen={isAudioPickerOpen}
        onClose={() => setIsAudioPickerOpen(false)}
        onSelectTrack={(track) => {
          const rightsCheck = verifyTrackSelectionAllowed(track);
          if (!rightsCheck.canSelect) {
            setValidationError(
              rightsCheck.reason || 'Selected soundtrack is not eligible for reuse under current rights rules.'
            );
            return;
          }
          setValidationError(null);
          setSelectedAudioTrack(track);
        }}
        selectedTrackId={selectedAudioTrack?.id}
        userProfile={userProfile}
      />

      {/* Audio License Certificate Modal */}
      {selectedAudioTrack && isLicenseModalOpen && (
        <AudioLicenseInfoModal
          isOpen={isLicenseModalOpen}
          track={selectedAudioTrack}
          onClose={() => setIsLicenseModalOpen(false)}
        />
      )}
    </div>
  );
};

export default CreatePostModal;
