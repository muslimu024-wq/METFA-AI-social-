import React, { useState, useRef, useEffect, Suspense, lazy } from 'react';
import {
  Heart,
  MessageCircle,
  Share2,
  Sparkles,
  Repeat,
  Bookmark,
  Send,
  Plus,
  Compass,
  TrendingUp,
  Flame,
  Check,
  Mic,
  MicOff,
  Square,
  Play,
  Pause,
  Volume2,
  Film,
  Image as ImageIcon,
  Radio,
  X,
  Languages,
  Wand2,
  Type,
  Smile,
  Flame as FireIcon,
  MoreHorizontal,
  Edit3,
  Trash2,
  Copy,
  Flag,
  CheckCircle2,
  Users,
  ShieldCheck,
  Lock,
  Info,
  User,
  UserPlus,
  Music,
} from 'lucide-react';
import { CommunityPost, ProfilePrivacy, SupportedTranslationLanguage, UserProfile, VoiceComment, PostComment } from '../types/community';
import { GUEST_AVATAR, sanitizeAvatarUrl } from '../services/authService';
import { AudioTrack } from '../types/audio';
import { isVerifiedAudioTrack } from '../utils/audioStore';
import {
  toggleLikePost,
  saveCommunityPosts,
  incrementPostShares,
  isContentOwner,
  updateCommunityPost,
  deleteCommunityPost,
  updatePostAsync,
  deletePostAsync,
  updateComment,
  deleteComment,
  deleteVoiceComment,
  matchesPostId,
} from '../utils/communityStore';
import {
  isUserFollowed,
  isFollowRequestPending,
  replaceFollowedUsersCache,
  replacePendingFollowRequestsCache,
  syncFollowCache,
  syncPendingFollowRequestCache,
} from '../utils/followStore';
import {
  followUser,
  unfollowUser,
  cancelFollowRequest,
  fetchFollowedUserIds,
  fetchOutgoingPendingRequests,
  fetchProfilesPrivacyBatch,
  isValidProfileUuid,
} from '../services/followService';
import { isSupabaseConfigured } from '../services/supabaseClient';
import { canSharePost, canViewerAccessPost, FollowRelationStatus, formatAudienceMeta } from '../utils/privacyPolicy';
import { toggleSavePost, isPostSaved } from '../utils/bookmarkStore';
import { executeNativeShare, SharePayload } from '../utils/shareUtils';
import { generateQuickAIReply } from '../services/aiAssistantService';
import { AiRecipeBox } from './AiRecipeBox';
import { PostContent } from './PostContent';
import PostHeader from './PostHeader';
import PostDetailsModal, { PostDetailsInfo } from './PostDetailsModal';
import { CommunityVideoPlayer } from './CommunityPostCard';
import TextSeriesNavigationBar from './TextSeriesNavigationBar';
import TextPostTranslationBar, { PostTranslationCommand, PostTranslationUiStatus } from './TextPostTranslationBar';
import { resolveTextSeriesNavigationContext } from '../utils/videoSeries';
import {
  SUPPORTED_TRANSLATION_LANGUAGES,
  getPreferredTranslationLanguage,
  setPreferredTranslationLanguage,
  getTranslationLanguageLabel,
} from '../utils/translationCache';
import { useAuth } from '../context/AuthContext';
import {
  createComment as createCommentRemote,
  updateComment as updateCommentRemote,
  deleteComment as deleteCommentRemote,
  toggleReaction,
  fetchComments,
  ReactionType,
} from '../services/engagementService';
import { checkContentSafety } from '../utils/contentSafety';
import { MediaCarousel } from './MediaCarousel';
import {
  ContentTelemetryObserver,
  clientResolveContentType,
  postToContentDescriptor,
  trackCarouselSlideView,
  trackEngagementAction,
  trackFollowAttribution,
  trackTextExpand,
} from '../utils/contentTracker';

// Lazy-load non-initial action modals
const SocialShareModal = lazy(() => import('./SocialShareModal'));
const ConfirmActionModal = lazy(() => import('./ConfirmActionModal'));
const EditPostModal = lazy(() => import('./EditPostModal'));
const AudioLicenseInfoModal = lazy(() => import('./AudioLicenseInfoModal'));
const ContentAnalyticsModal = lazy(() => import('./ContentAnalyticsModal'));

interface CommunityFeedProps {
  posts: CommunityPost[];
  onUpdatePosts: (posts: CommunityPost[]) => void;
  userProfile: UserProfile;
  onRemixPrompt: (prompt: string, stylePreset?: string) => void;
  onCreatePostClick: () => void;
  onOpenAiEditor?: () => void;
  targetSharedPostId?: string | null;
  isLoadingPosts?: boolean;
  onClearSharedPost?: () => void;
  onOpenReel?: (reelId: string, payload?: { videoSrc?: string; title?: string; author?: any; thumbnailSrc?: string; currentTime?: number }) => void;
  onViewProfile?: (userId: string) => void;
  onUseMusic?: (track: AudioTrack) => void;
  onUseMusicForPost?: (track: AudioTrack) => void;
}

const REACTION_EMOJIS: { [k: string]: { emoji: string; label: string; color: string } } = {
  like: { emoji: '👍', label: 'Like', color: 'text-blue-400' },
  love: { emoji: '❤️', label: 'Love', color: 'text-rose-500' },
  haha: { emoji: '😂', label: 'Haha', color: 'text-amber-400' },
  wow: { emoji: '😮', label: 'Wow', color: 'text-teal-400' },
  sad: { emoji: '😢', label: 'Sad', color: 'text-indigo-400' },
  fire: { emoji: '🔥', label: 'Fire', color: 'text-orange-500' },
};

const GRADIENT_PRESETS: { [k: string]: string } = {
  sunset: 'bg-gradient-to-tr from-amber-600 via-rose-600 to-purple-800 text-white shadow-xl',
  cyberpunk: 'bg-gradient-to-tr from-purple-900 via-indigo-900 to-cyan-700 text-white shadow-xl',
  midnight: 'bg-gradient-to-tr from-slate-900 via-purple-950 to-indigo-950 text-purple-100 border border-purple-800/60',
  emerald: 'bg-gradient-to-tr from-teal-900 via-emerald-800 to-cyan-900 text-teal-100 shadow-xl',
  fire: 'bg-gradient-to-tr from-red-700 via-orange-600 to-amber-500 text-white shadow-xl',
};

export const CommunityFeed: React.FC<CommunityFeedProps> = ({
  posts,
  onUpdatePosts,
  userProfile,
  onRemixPrompt,
  onCreatePostClick,
  onOpenAiEditor,
  targetSharedPostId,
  isLoadingPosts = false,
  onClearSharedPost,
  onOpenReel,
  onViewProfile,
  onUseMusic,
  onUseMusicForPost,
}) => {
  const { user: authUser, activeIdentity } = useAuth();
  const [activeFilter, setActiveFilter] = useState<'all' | 'trending' | 'for_you' | 'following'>('all');
  const [, setFollowingTick] = useState(0);
  const [followedUserIds, setFollowedUserIds] = useState<Set<string>>(new Set());
  const [pendingRequestIds, setPendingRequestIds] = useState<Set<string>>(new Set());
  const [profilesPrivacyMap, setProfilesPrivacyMap] = useState<Map<string, ProfilePrivacy>>(new Map());
  const [isFollowActionLoading, setIsFollowActionLoading] = useState<string | null>(null);
  const [commentInputs, setCommentInputs] = useState<{ [postId: string]: string }>({});
  const [activeCommentsPostId, setActiveCommentsPostId] = useState<string | null>(null);

  // Context Menus & Action State for Post & Comment CRUD
  const [activePostMenuId, setActivePostMenuId] = useState<string | null>(null);
  const [activeCommentMenuId, setActiveCommentMenuId] = useState<string | null>(null);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingCommentText, setEditingCommentText] = useState<string>('');
  const [editingPost, setEditingPost] = useState<CommunityPost | null>(null);
  const [activeRecipePostId, setActiveRecipePostId] = useState<string | null>(null);
  const [inspectingAudioTrack, setInspectingAudioTrack] = useState<AudioTrack | null>(null);
  const [inspectingAnalyticsPost, setInspectingAnalyticsPost] = useState<CommunityPost | null>(null);
  const [inspectingDetailsPost, setInspectingDetailsPost] = useState<PostDetailsInfo | null>(null);
  const [confirmModal, setConfirmModal] = useState<{
    isOpen: boolean;
    title: string;
    message: string;
    onConfirm: () => void;
  } | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [translationTargetLang, setTranslationTargetLang] = useState<SupportedTranslationLanguage>(
    () => getPreferredTranslationLanguage()
  );
  const [translatedPostsMap, setTranslatedPostsMap] = useState<
    Record<string, { isShowingTranslation: boolean; translatedText: string | null }>
  >({});
  const [translationCommandsMap, setTranslationCommandsMap] = useState<
    Record<string, PostTranslationCommand>
  >({});
  const [translationStatusMap, setTranslationStatusMap] = useState<
    Record<string, PostTranslationUiStatus>
  >({});

  const handleTargetLanguageChange = (lang: SupportedTranslationLanguage) => {
    setPreferredTranslationLanguage(lang);
    setTranslationTargetLang(lang);
  };

  const dispatchPostTranslationCommand = (
    postId: string,
    action: PostTranslationCommand['action'],
    lang?: SupportedTranslationLanguage
  ) => {
    setTranslationCommandsMap((prev) => ({
      ...prev,
      [postId]: {
        action,
        lang: lang || translationTargetLang,
        nonce: Date.now() + Math.floor(Math.random() * 10000),
      },
    }));
  };

  const handleNavigateTextSeriesPart = (targetPost: CommunityPost) => {
    if (!targetPost?.id) return;
    setActiveFilter('all');
    setHighlightedPostId(targetPost.id);
    if (typeof window !== 'undefined') {
      try {
        window.history.replaceState(null, '', `#post-${targetPost.id}`);
      } catch {}
      setTimeout(() => {
        const el = document.getElementById(`post-${targetPost.id}`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 80);
    }
  };

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3000);
  };

  // Load persistent comments from Supabase when comments drawer is opened
  useEffect(() => {
    if (!activeCommentsPostId) return;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(activeCommentsPostId);
    if (isUuid) {
      fetchComments(activeCommentsPostId).then(({ comments, error }) => {
        if (!error && comments) {
          const updated = posts.map((p) =>
            p.id === activeCommentsPostId
              ? {
                  ...p,
                  comments,
                  commentsCount: Math.max(p.commentsCount || 0, comments.length),
                }
              : p
          );
          onUpdatePosts(updated);
          saveCommunityPosts(updated);
        }
      });
    }
  }, [activeCommentsPostId]);

  // Targeted shared post from URL deep-link (#post-{postId})
  const targetedPost = targetSharedPostId
    ? posts.find((p) => matchesPostId(p, targetSharedPostId))
    : null;

  // Auto-scroll and highlight when targeted shared post is located
  useEffect(() => {
    if (targetedPost && !isLoadingPosts) {
      setActiveFilter('all');
      setHighlightedPostId(targetedPost.id);
      const timer = setTimeout(() => {
        const el = document.getElementById(`post-${targetedPost.id}`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 150);
      return () => clearTimeout(timer);
    }
  }, [targetedPost?.id, isLoadingPosts]);

  // Batch-load authoritative followed user IDs & pending follow requests from Supabase
  useEffect(() => {
    let isMounted = true;
    if (authUser?.id) {
      fetchFollowedUserIds().then(({ followedIds, error }) => {
        if (!error && isMounted && followedIds) {
          setFollowedUserIds(followedIds);
          replaceFollowedUsersCache(followedIds);
        }
      });
      fetchOutgoingPendingRequests().then(({ targetIds, error }) => {
        if (!error && isMounted && targetIds) {
          setPendingRequestIds(targetIds);
          replacePendingFollowRequestsCache(targetIds);
        }
      });
    } else {
      setFollowedUserIds(new Set());
      setPendingRequestIds(new Set());
    }
    return () => {
      isMounted = false;
    };
  }, [authUser?.id]);

  // Batch-load author profile privacy settings for post creators
  useEffect(() => {
    const authorIds = Array.from(
      new Set(posts.map((p) => p.author?.id).filter((id): id is string => Boolean(id && isValidProfileUuid(id))))
    );
    if (authorIds.length === 0) return;
    let mounted = true;
    fetchProfilesPrivacyBatch(authorIds).then((privacyMap) => {
      if (mounted && privacyMap && privacyMap.size > 0) {
        setProfilesPrivacyMap(privacyMap);
      }
    });
    return () => {
      mounted = false;
    };
  }, [posts]);

  // Listen to follow updates across the application (for UI sync / cache updates)
  useEffect(() => {
    const handleFollowUpdate = () => {
      setFollowingTick((prev) => prev + 1);
    };
    window.addEventListener('metfa_following_updated', handleFollowUpdate);
    return () => window.removeEventListener('metfa_following_updated', handleFollowUpdate);
  }, []);

  const handleToggleFollow = async (
    author: { id?: string; name?: string; username?: string; avatar?: string },
    sourcePost?: CommunityPost
  ) => {
    const authorId = author.id;
    const authorName = author.name || `@${author.username || 'user'}`;

    if (!authorId) return;
    if (isContentOwner(author, userProfile, authUser, undefined)) {
      return;
    }

    const emitFollowTelemetry = (isNowFollowing: boolean) => {
      trackFollowAttribution({
        creatorId: authorId,
        viewerId: authUser?.id || userProfile?.id,
        contentId: sourcePost?.id,
        contentType: sourcePost ? clientResolveContentType(sourcePost) : 'text',
        attributionMethod: sourcePost ? 'direct_content_follow' : 'direct_profile_follow',
        followDelta: isNowFollowing ? 1 : -1,
        trafficSource: sourcePost?.groupId ? 'group' : sourcePost?.pageId ? 'page' : 'feed',
      });
    };

    if (isValidProfileUuid(authorId)) {
      if (isFollowActionLoading === authorId) return;
      setIsFollowActionLoading(authorId);

      const currentlyFollowing = followedUserIds.has(authorId);
      const currentlyPending = pendingRequestIds.has(authorId) || isFollowRequestPending(authorId);

      if (currentlyPending) {
        const res = await cancelFollowRequest(authorId);
        setIsFollowActionLoading(null);
        if (res.success) {
          setPendingRequestIds((prev) => {
            const next = new Set(prev);
            next.delete(authorId);
            return next;
          });
          syncPendingFollowRequestCache(authorId, false);
          showToast(`Follow request cancelled for ${authorName}`);
        } else {
          showToast(res.error || 'Failed to cancel follow request.');
        }
      } else if (!currentlyFollowing) {
        const res = await followUser(authorId);
        setIsFollowActionLoading(null);
        if (res.success && res.requestStatus === 'pending') {
          setPendingRequestIds((prev) => {
            const next = new Set(prev);
            next.add(authorId);
            return next;
          });
          syncPendingFollowRequestCache(authorId, true);
          syncFollowCache(author, false);
          showToast(`Follow request sent to ${authorName}`);
        } else if (res.success && res.isFollowing) {
          setFollowedUserIds((prev) => {
            const next = new Set(prev);
            next.add(authorId);
            return next;
          });
          syncFollowCache(author, true);
          syncPendingFollowRequestCache(authorId, false);
          emitFollowTelemetry(true);
          showToast(`You are now following ${authorName}`);
        } else {
          if (res.error?.toLowerCase().includes('authentication')) {
            window.dispatchEvent(new CustomEvent('metfa_open_auth_modal'));
          }
          showToast(res.error || 'Failed to follow user.');
        }
      } else {
        const { success, error } = await unfollowUser(authorId);
        setIsFollowActionLoading(null);
        if (success) {
          setFollowedUserIds((prev) => {
            const next = new Set(prev);
            next.delete(authorId);
            return next;
          });
          syncFollowCache(author, false);
          syncPendingFollowRequestCache(authorId, false);
          emitFollowTelemetry(false);
          showToast(`Unfollowed ${authorName}`);
        } else {
          showToast(error || 'Failed to unfollow user.');
        }
      }
    } else if (!isSupabaseConfigured()) {
      // Local fallback strictly when Supabase is not configured
      const currentlyFollowing = isUserFollowed(author.id) || isUserFollowed(author.username);
      const nextFollowing = !currentlyFollowing;
      syncFollowCache(author, nextFollowing);
      emitFollowTelemetry(nextFollowing);
      if (nextFollowing) {
        showToast(`You are now following ${authorName}`);
      } else {
        showToast(`Unfollowed ${authorName}`);
      }
    }
  };

  // Close menus on outside click
  useEffect(() => {
    const handleGlobalClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('[data-menu-root="true"]')) {
        setActivePostMenuId(null);
        setActiveCommentMenuId(null);
      }
    };
    window.addEventListener('click', handleGlobalClick);
    return () => window.removeEventListener('click', handleGlobalClick);
  }, []);

  // Post CRUD Handlers
  const handleSavePostEdit = async (updatedPost: CommunityPost) => {
    const authorId = authUser?.id || userProfile?.id;
    const updated = await updatePostAsync(updatedPost.id, updatedPost, authorId);
    onUpdatePosts(updated);
    setEditingPost(null);
    showToast('Post updated successfully');
  };

  const handleDeletePost = (postId: string) => {
    setConfirmModal({
      isOpen: true,
      title: 'Delete Post',
      message: 'Are you sure you want to permanently delete this post? This action cannot be undone and will remove it from the feed and your profile.',
      onConfirm: async () => {
        const authorId = authUser?.id || userProfile?.id;
        const updated = await deletePostAsync(postId, authorId);
        onUpdatePosts(updated);
        setActivePostMenuId(null);
        showToast('Post deleted successfully');
      },
    });
  };

  // Comment CRUD Handlers
  const handleStartEditComment = (comment: PostComment) => {
    setEditingCommentId(comment.id);
    setEditingCommentText(comment.text);
    setActiveCommentMenuId(null);
  };

  const handleSaveCommentEdit = async (postId: string, commentId: string) => {
    const trimmed = editingCommentText.trim();
    if (!trimmed) return;

    const safety = checkContentSafety(trimmed);
    if (!safety.isSafe) {
      showToast(safety.politeResponse || 'Comment violates community safety guidelines.');
      return;
    }

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(commentId);
    if (isUuid) {
      const { comment, error } = await updateCommentRemote(commentId, trimmed);
      if (error || !comment) {
        showToast(error || 'Failed to update comment.');
        return;
      }
      const updated = posts.map((p) => {
        if (p.id === postId) {
          return {
            ...p,
            comments: (p.comments || []).map((c) => (c.id === commentId ? comment : c)),
          };
        }
        return p;
      });
      onUpdatePosts(updated);
      saveCommunityPosts(updated);
      setEditingCommentId(null);
      setEditingCommentText('');
      showToast('Comment updated');
    } else {
      const updated = updateComment(postId, commentId, trimmed);
      onUpdatePosts(updated);
      setEditingCommentId(null);
      setEditingCommentText('');
      showToast('Comment updated');
    }
  };

  const handleDeleteComment = (postId: string, commentId: string) => {
    setConfirmModal({
      isOpen: true,
      title: 'Delete Comment',
      message: 'Are you sure you want to delete this comment? It will be removed immediately.',
      onConfirm: async () => {
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(commentId);
        if (isUuid) {
          const { success, error } = await deleteCommentRemote(commentId);
          if (!success) {
            showToast(error || 'Failed to delete comment.');
            return;
          }
        }
        const updated = deleteComment(postId, commentId);
        onUpdatePosts(updated);
        setActiveCommentMenuId(null);
        showToast('Comment deleted');
      },
    });
  };

  const handleDeleteVoiceComment = (postId: string, voiceId: string) => {
    setConfirmModal({
      isOpen: true,
      title: 'Delete Voice Comment',
      message: 'Are you sure you want to delete this voice audio comment? It will be removed immediately.',
      onConfirm: () => {
        const updated = deleteVoiceComment(postId, voiceId);
        onUpdatePosts(updated);
        showToast('Voice comment deleted');
      },
    });
  };

  const handleToggleBookmark = (postId: string) => {
    const targetPost = posts.find((p) => p.id === postId);
    const res = toggleSavePost(postId);
    if (res.isSaved && targetPost) {
      trackEngagementAction({
        contentId: targetPost.id,
        contentType: clientResolveContentType(targetPost),
        creatorId: targetPost.author?.id || '',
        viewerId: authUser?.id || userProfile?.id,
        action: 'save',
        trafficSource: targetPost.groupId ? 'group' : targetPost.pageId ? 'page' : 'feed',
      });
    }
    onUpdatePosts(res.updatedPosts);
    showToast(res.isSaved ? 'Saved to your bookmarks!' : 'Removed from bookmarks');
  };

  // Reaction hover/popup state
  const [activeReactionPickerPostId, setActiveReactionPickerPostId] = useState<string | null>(null);

  // Share state
  const [activeSharePayload, setActiveSharePayload] = useState<SharePayload | null>(null);
  const [isShareModalOpen, setIsShareModalOpen] = useState(false);
  const [sharingPostId, setSharingPostId] = useState<string | null>(null);

  // Voice Dictation (Speech-to-Text in Comments)
  const [dictatingPostId, setDictatingPostId] = useState<string | null>(null);
  const [speechLanguage, setSpeechLanguage] = useState<'en-US' | 'bn-BD'>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('metfa_speech_lang');
      if (saved === 'bn-BD' || saved === 'en-US') return saved;
    }
    return 'en-US';
  });
  const speechRecognitionRef = useRef<any>(null);
  const commentBaseTextRef = useRef<string>('');

  const joinWithSpacing = (base: string, addition: string): string => {
    const b = (base || '').trim();
    const a = (addition || '').trim();
    if (!b) return a;
    if (!a) return b;
    if (/^[.,!?;:।\)\]]/.test(a)) {
      return `${b}${a}`;
    }
    return `${b} ${a}`;
  };

  const handleSpeechLangChange = (lang: 'en-US' | 'bn-BD') => {
    setSpeechLanguage(lang);
    try {
      localStorage.setItem('metfa_speech_lang', lang);
    } catch {
      // ignore
    }
  };

  // 10-Second Voice Audio Comment Recording State
  const [isRecordingVoiceClip, setIsRecordingVoiceClip] = useState<string | null>(null);
  const [recordTimer, setRecordTimer] = useState<number>(0);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerIntervalRef = useRef<any>(null);

  // Voice Comment Playback State
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const [highlightedPostId, setHighlightedPostId] = useState<string | null>(null);
  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);

  // Quick AI Replies state for comments
  const [quickRepliesData, setQuickRepliesData] = useState<{ [commentId: string]: string[] }>({});
  const [loadingQuickReplyId, setLoadingQuickReplyId] = useState<string | null>(null);

  useEffect(() => {
    const handleFocusPost = (e: any) => {
      const targetId = e.detail;
      if (!targetId) return;
      setHighlightedPostId(targetId);
      setActiveFilter('all');

      setTimeout(() => {
        const el = document.getElementById(`post-${targetId}`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 100);

      setTimeout(() => {
        setHighlightedPostId(null);
      }, 4000);
    };

    window.addEventListener('metfa_feed_focus_post', handleFocusPost);

    return () => {
      window.removeEventListener('metfa_feed_focus_post', handleFocusPost);
      if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
        mediaRecorderRef.current.stop();
      }
      if (speechRecognitionRef.current) {
        try {
          speechRecognitionRef.current.abort();
        } catch {
          // ignore
        }
      }
    };
  }, []);

  const resolvePostPrivacyContext = (p: CommunityPost) => {
    const authorId = p.author?.id;
    const viewerIsOwner = isContentOwner(p.author, userProfile, authUser, p.postingIdentity, p.id);
    const authorProfilePrivacy: ProfilePrivacy =
      (authorId && profilesPrivacyMap.get(authorId)) ||
      p.authorProfilePrivacy ||
      p.author?.profilePrivacy ||
      'public';
    const supabaseActive = isSupabaseConfigured();
    const viewerFollowsAuthor = Boolean(
      (authorId && followedUserIds.has(authorId)) ||
        (!supabaseActive &&
          (isUserFollowed(p.author?.id) ||
            isUserFollowed(p.author?.username) ||
            (p.postingIdentity &&
              (isUserFollowed(p.postingIdentity.id) || isUserFollowed(p.postingIdentity.username)))))
    );
    const viewerId = authUser?.id || (userProfile?.id !== 'guest' ? userProfile?.id : null);
    return { viewerIsOwner, authorProfilePrivacy, viewerFollowsAuthor, viewerId };
  };

  const canAccessTargetedPost = React.useMemo(() => {
    if (!targetedPost) return false;
    const ctx = resolvePostPrivacyContext(targetedPost);
    return canViewerAccessPost({
      visibility: targetedPost.visibility,
      authorId: targetedPost.author?.id,
      authorProfilePrivacy: ctx.authorProfilePrivacy,
      viewerId: ctx.viewerId,
      viewerFollowsAuthor: ctx.viewerFollowsAuthor,
      viewerIsOwner: ctx.viewerIsOwner,
    });
  }, [targetedPost, authUser?.id, userProfile?.id, followedUserIds, profilesPrivacyMap]);

  const filteredPosts = posts.filter((p) => {
    const ctx = resolvePostPrivacyContext(p);
    const allowed = canViewerAccessPost({
      visibility: p.visibility,
      authorId: p.author?.id,
      authorProfilePrivacy: ctx.authorProfilePrivacy,
      viewerId: ctx.viewerId,
      viewerFollowsAuthor: ctx.viewerFollowsAuthor,
      viewerIsOwner: ctx.viewerIsOwner,
    });
    if (!allowed) return false;

    if (targetedPost && canAccessTargetedPost && p.id === targetedPost.id) return true;
    if (activeFilter === 'for_you') return p.feedType === 'for_you' || !p.feedType;
    if (activeFilter === 'following') {
      return ctx.viewerFollowsAuthor;
    }
    return true;
  });

  const sortedFilteredPosts =
    activeFilter === 'trending'
      ? [...filteredPosts].sort((a, b) => {
          const score = (item: CommunityPost) => {
            const views = item.viewsCount ?? 0;
            const comments =
              (item.comments?.length || 0) + (item.voiceComments?.length || 0) || item.commentsCount || 0;
            return (
              (item.likesCount || 0) * 2 +
              comments * 3 +
              (item.sharesCount || 0) * 4 +
              views * 0.15
            );
          };
          const diff = score(b) - score(a);
          if (diff !== 0) return diff;
          return (b.likesCount || 0) - (a.likesCount || 0);
        })
      : filteredPosts;

  const displayPosts =
    targetedPost && canAccessTargetedPost
      ? [targetedPost, ...sortedFilteredPosts.filter((p) => p.id !== targetedPost.id)]
      : sortedFilteredPosts;

  // Real registered creators from accessible posts for Following empty state (zero fake/seeded creators)
  const suggestedCreators = React.useMemo(() => {
    const map = new Map<string, CommunityPost>();
    for (const p of posts) {
      if (!p?.author?.id || !p.author.name) continue;
      const ctx = resolvePostPrivacyContext(p);
      if (ctx.viewerIsOwner || ctx.viewerFollowsAuthor) continue;
      const allowed = canViewerAccessPost({
        visibility: p.visibility,
        authorId: p.author?.id,
        authorProfilePrivacy: ctx.authorProfilePrivacy,
        viewerId: ctx.viewerId,
        viewerFollowsAuthor: ctx.viewerFollowsAuthor,
        viewerIsOwner: ctx.viewerIsOwner,
      });
      if (!allowed) continue;
      if (!map.has(p.author.id)) map.set(p.author.id, p);
      if (map.size >= 4) break;
    }
    return Array.from(map.values());
  }, [posts, authUser?.id, userProfile?.id, followedUserIds, profilesPrivacyMap]);

  const handleLike = (postId: string) => {
    const post = posts.find((p) => p.id === postId);
    const activeReaction = post?.userReaction || 'like';
    handleReactionSelect(postId, activeReaction as any);
  };

  const handleReactionSelect = async (postId: string, reactionType: 'like' | 'love' | 'haha' | 'wow' | 'sad' | 'fire') => {
    const targetPost = posts.find((p) => p.id === postId);
    if (targetPost) {
      trackEngagementAction({
        contentId: targetPost.id,
        contentType: clientResolveContentType(targetPost),
        creatorId: targetPost.author?.id || '',
        viewerId: authUser?.id || userProfile?.id,
        action: 'like',
        trafficSource: targetPost.groupId ? 'group' : targetPost.pageId ? 'page' : 'feed',
      });
    }
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(postId);

    if (isUuid) {
      const { action, error } = await toggleReaction(postId, reactionType);
      if (error) {
        showToast(error || 'Failed to update reaction.');
        return;
      }

      const updated = posts.map((p) => {
        if (p.id === postId) {
          const prevReaction = p.userReaction;
          const currentCounts = { ...(p.reactionCounts || {}) };

          if (prevReaction && currentCounts[prevReaction]) {
            currentCounts[prevReaction] = Math.max(0, (currentCounts[prevReaction] || 1) - 1);
          }

          if (action === 'removed') {
            return {
              ...p,
              userReaction: undefined,
              isLiked: false,
              reactionCounts: currentCounts,
              likesCount: Math.max(0, (p.likesCount || 1) - 1),
            };
          } else if (action === 'updated') {
            currentCounts[reactionType] = (currentCounts[reactionType] || 0) + 1;
            return {
              ...p,
              userReaction: reactionType,
              isLiked: true,
              reactionCounts: currentCounts,
            };
          } else {
            // 'added'
            currentCounts[reactionType] = (currentCounts[reactionType] || 0) + 1;
            return {
              ...p,
              userReaction: reactionType,
              isLiked: true,
              reactionCounts: currentCounts,
              likesCount: (p.likesCount || 0) + 1,
            };
          }
        }
        return p;
      });

      onUpdatePosts(updated);
      saveCommunityPosts(updated);
      setActiveReactionPickerPostId(null);
    } else {
      const updated = posts.map((p) => {
        if (p.id === postId) {
          const prevReaction = p.userReaction;
          const currentCounts = { ...(p.reactionCounts || {}) };

          if (prevReaction && currentCounts[prevReaction]) {
            currentCounts[prevReaction] = Math.max(0, (currentCounts[prevReaction] || 1) - 1);
          }

          if (prevReaction === reactionType) {
            return {
              ...p,
              userReaction: undefined,
              isLiked: false,
              reactionCounts: currentCounts,
              likesCount: Math.max(0, (p.likesCount || 1) - 1),
            };
          }

          currentCounts[reactionType] = (currentCounts[reactionType] || 0) + 1;
          return {
            ...p,
            userReaction: reactionType,
            isLiked: true,
            reactionCounts: currentCounts,
            likesCount: prevReaction ? p.likesCount : (p.likesCount || 0) + 1,
          };
        }
        return p;
      });

      onUpdatePosts(updated);
      saveCommunityPosts(updated);
      setActiveReactionPickerPostId(null);
    }
  };

  const handleAddTextComment = async (postId: string, textOverride?: string) => {
    const text = (textOverride || commentInputs[postId])?.trim();
    if (!text) return;

    // Preserve existing content-safety check
    const safety = checkContentSafety(text);
    if (!safety.isSafe) {
      showToast(safety.politeResponse || 'Comment violates community safety guidelines.');
      return;
    }

    if (dictatingPostId === postId && speechRecognitionRef.current) {
      try {
        speechRecognitionRef.current.stop();
      } catch {
        // ignore
      }
      setDictatingPostId(null);
    }

    const targetPost = posts.find((p) => p.id === postId);
    if (targetPost) {
      trackEngagementAction({
        contentId: targetPost.id,
        contentType: clientResolveContentType(targetPost),
        creatorId: targetPost.author?.id || '',
        viewerId: authUser?.id || userProfile?.id,
        action: 'comment',
        trafficSource: targetPost.groupId ? 'group' : targetPost.pageId ? 'page' : 'feed',
      });
    }

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(postId);

    if (isUuid) {
      const { comment, error } = await createCommentRemote(postId, text);
      if (error || !comment) {
        showToast(error || 'Failed to post comment. Please try again.');
        return;
      }

      const updated = posts.map((p) => {
        if (p.id === postId) {
          return {
            ...p,
            commentsCount: (p.commentsCount || 0) + 1,
            comments: [...(p.comments || []), comment],
          };
        }
        return p;
      });

      onUpdatePosts(updated);
      saveCommunityPosts(updated);
      setCommentInputs((prev) => ({ ...prev, [postId]: '' }));
      showToast('Comment posted');
    } else {
      const updated = posts.map((p) => {
        if (p.id === postId) {
          return {
            ...p,
            commentsCount: (p.commentsCount || 0) + 1,
            comments: [
              ...(p.comments || []),
              {
                id: `c_${Date.now()}_${Math.random().toString(36).substring(2, 5)}`,
                author: {
                  id: userProfile.id,
                  name: userProfile.name,
                  username: userProfile.username,
                  avatar: userProfile.avatar,
                  isVerified: userProfile.isVerified,
                },
                text,
                timestamp: 'Just now',
                likesCount: 0,
              },
            ],
          };
        }
        return p;
      });

      onUpdatePosts(updated);
      saveCommunityPosts(updated);
      setCommentInputs((prev) => ({ ...prev, [postId]: '' }));
    }
  };

  // Generate 3 Quick AI replies for a comment
  const handleFetchQuickAIReply = async (comment: PostComment, post: CommunityPost) => {
    setLoadingQuickReplyId(comment.id);
    try {
      const result = await generateQuickAIReply(comment.text, post.caption || post.prompt);
      setQuickRepliesData((prev) => ({
        ...prev,
        [comment.id]: result.replies,
      }));
    } catch (err) {
      console.warn('Quick AI reply error:', err);
    } finally {
      setLoadingQuickReplyId(null);
    }
  };

  const handleSharePost = async (post: CommunityPost) => {
    const ctx = resolvePostPrivacyContext(post);
    if (!canSharePost({ visibility: post.visibility, authorProfilePrivacy: ctx.authorProfilePrivacy })) {
      showToast('Sharing is disabled for Followers-only, Only Me, or Private-profile posts.');
      return;
    }
    trackEngagementAction({
      contentId: post.id,
      contentType: clientResolveContentType(post),
      creatorId: post.author?.id || '',
      viewerId: authUser?.id || userProfile?.id,
      action: 'share',
      trafficSource: post.groupId ? 'group' : post.pageId ? 'page' : 'feed',
    });
    setSharingPostId(post.id);
    const authorName = post.postingIdentity?.name || post.author.name;
    const authorHandle = post.postingIdentity?.username || post.author.username;
    const payload: SharePayload = {
      id: post.id,
      type: 'post',
      title: `${authorName}'s Post - Metfa`,
      text: post.caption || post.prompt || 'Shared from Metfa Social Ecosystem',
      url: window.location.href,
      imageSrc: post.imageSrc || post.imageGallery?.[0] || undefined,
      authorName,
      authorUsername: authorHandle,
    };

    const handleIncrement = () => {
      const updated = incrementPostShares(post.id);
      onUpdatePosts(updated);
    };

    await executeNativeShare(payload, {
      onSuccess: () => {
        handleIncrement();
      },
      onFallback: () => {
        setActiveSharePayload(payload);
        setIsShareModalOpen(true);
      },
    });
  };

  // Toggle Speech-to-Text Dictation
  const toggleSpeechToText = (postId: string) => {
    const SpeechRecognition =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

    if (!SpeechRecognition) {
      showToast('Speech recognition is not supported in this browser. Please use Chrome or Edge.');
      return;
    }

    if (dictatingPostId === postId) {
      if (speechRecognitionRef.current) {
        try {
          speechRecognitionRef.current.stop();
        } catch (e) {
          console.warn(e);
        }
      }
      setDictatingPostId(null);
      return;
    }

    try {
      const recognition = new SpeechRecognition();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = speechLanguage;
      recognition.maxAlternatives = 1;

      commentBaseTextRef.current = commentInputs[postId] || '';

      recognition.onstart = () => {
        setDictatingPostId(postId);
      };

      recognition.onresult = (event: any) => {
        let finalizedTranscript = '';
        let interimTranscript = '';

        for (let i = 0; i < event.results.length; i++) {
          const result = event.results[i];
          const chunk = result[0]?.transcript || '';
          if (!chunk) continue;

          if (result.isFinal) {
            finalizedTranscript = joinWithSpacing(finalizedTranscript, chunk);
          } else {
            interimTranscript = joinWithSpacing(interimTranscript, chunk);
          }
        }

        const sessionVoiceText = joinWithSpacing(finalizedTranscript, interimTranscript);
        const updated = joinWithSpacing(commentBaseTextRef.current, sessionVoiceText);

        setCommentInputs((prev) => ({ ...prev, [postId]: updated }));
      };

      recognition.onerror = () => {
        setDictatingPostId(null);
      };

      recognition.onend = () => {
        setDictatingPostId(null);
      };

      speechRecognitionRef.current = recognition;
      recognition.start();
    } catch {
      setDictatingPostId(null);
    }
  };

  // Start 10-Second Voice Clip Recording
  const startVoiceRecording = async (postId: string) => {
    try {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const mediaRecorder = new MediaRecorder(stream);
        mediaRecorderRef.current = mediaRecorder;
        audioChunksRef.current = [];

        mediaRecorder.ondataavailable = (e) => {
          if (e.data.size > 0) {
            audioChunksRef.current.push(e.data);
          }
        };

        mediaRecorder.onstop = () => {
          const audioBlob = new Blob(audioChunksRef.current, { type: 'audio/webm' });
          const audioUrl = URL.createObjectURL(audioBlob);
          const duration = Math.min(10, Math.max(1, recordTimer));

          const waveform = Array.from({ length: 12 }, () => Math.floor(20 + Math.random() * 75));

          const newVoiceComment: VoiceComment = {
            id: `vc_${Date.now()}`,
            author: {
              id: userProfile.id,
              name: userProfile.name,
              username: userProfile.username,
              avatar: userProfile.avatar,
              isVerified: userProfile.isVerified,
            },
            audioUrl,
            duration,
            timestamp: 'Just now',
            likesCount: 0,
            waveform,
          };

          const updated = posts.map((p) => {
            if (p.id === postId) {
              return {
                ...p,
                commentsCount: (p.commentsCount || 0) + 1,
                voiceComments: [...(p.voiceComments || []), newVoiceComment],
              };
            }
            return p;
          });

          onUpdatePosts(updated);
          saveCommunityPosts(updated);

          stream.getTracks().forEach((track) => track.stop());
          setIsRecordingVoiceClip(null);
          setRecordTimer(0);
          if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);
        };

        mediaRecorder.start();
        setIsRecordingVoiceClip(postId);
        setRecordTimer(0);

        let seconds = 0;
        timerIntervalRef.current = setInterval(() => {
          seconds += 1;
          setRecordTimer(seconds);
          if (seconds >= 10) {
            stopVoiceRecording();
          }
        }, 1000);
      } else {
        showToast('Microphone access is not supported in this environment.');
      }
    } catch {
      // simulated voice comment fallback
      const fallbackVoice: VoiceComment = {
        id: `vc_${Date.now()}`,
        author: {
          id: userProfile.id,
          name: userProfile.name,
          username: userProfile.username,
          avatar: userProfile.avatar,
          isVerified: userProfile.isVerified,
        },
        audioUrl: 'https://actions.google.com/sounds/v1/water/rain_heavy.ogg',
        duration: 5,
        timestamp: 'Just now',
        likesCount: 0,
        waveform: [30, 60, 90, 45, 80, 70, 40, 85, 95, 60, 40, 25],
      };

      const updated = posts.map((p) => {
        if (p.id === postId) {
          return {
            ...p,
            commentsCount: (p.commentsCount || 0) + 1,
            voiceComments: [...(p.voiceComments || []), fallbackVoice],
          };
        }
        return p;
      });

      onUpdatePosts(updated);
      saveCommunityPosts(updated);
    }
  };

  const stopVoiceRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      mediaRecorderRef.current.stop();
    }
    if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);
  };

  const cancelVoiceRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      mediaRecorderRef.current.stop();
    }
    if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);
    setIsRecordingVoiceClip(null);
    setRecordTimer(0);
  };

  const togglePlayVoice = (vc: VoiceComment) => {
    if (playingVoiceId === vc.id) {
      if (audioPlayerRef.current) {
        audioPlayerRef.current.pause();
      }
      setPlayingVoiceId(null);
    } else {
      if (audioPlayerRef.current) {
        audioPlayerRef.current.pause();
      }
      const audio = new Audio(vc.audioUrl);
      audioPlayerRef.current = audio;
      setPlayingVoiceId(vc.id);
      audio.play().catch((err) => console.log('Audio playback error:', err));
      audio.onended = () => {
        setPlayingVoiceId(null);
      };
    }
  };

  return (
    <div className="flex-1 overflow-y-auto w-full max-w-2xl lg:max-w-3xl mx-auto px-3 sm:px-4 py-3 sm:py-5 space-y-3 sm:space-y-4 min-w-0">
      {/* 1. Prominent "Create Post" Card at Top of Main Social Feed */}
      <div className="bg-white border border-slate-200 rounded-2xl sm:rounded-3xl p-3 sm:p-4 shadow-xs space-y-2.5 sm:space-y-3">
        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
          <img
            src={sanitizeAvatarUrl(userProfile?.avatar, userProfile?.name) || GUEST_AVATAR}
            alt={userProfile?.name || 'Creator'}
            decoding="async"
            className="w-10 h-10 rounded-2xl object-cover border border-purple-500/40 shrink-0"
          />
          <button
            type="button"
            onClick={onCreatePostClick}
            className="flex-1 min-w-0 truncate bg-slate-100 hover:bg-slate-200/80 border border-slate-200 hover:border-purple-500/50 rounded-2xl px-3.5 sm:px-4 py-2 sm:py-2.5 text-left text-xs sm:text-sm text-slate-600 transition cursor-pointer"
          >
            What's on your mind, {userProfile.name.split(' ')[0]}?
          </button>
        </div>

        <div className="flex items-center justify-between pt-2 border-t border-slate-100 gap-1 flex-wrap sm:flex-nowrap min-w-0">
          <button
            type="button"
            onClick={onCreatePostClick}
            className="flex-1 min-w-0 py-1.5 px-2 rounded-xl text-xs font-bold text-slate-700 hover:text-slate-900 hover:bg-slate-100 transition flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <ImageIcon className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>Photo/Video</span>
          </button>

          <button
            type="button"
            onClick={onCreatePostClick}
            className="flex-1 min-w-0 py-1.5 px-2 rounded-xl text-xs font-bold text-slate-700 hover:text-slate-900 hover:bg-slate-100 transition flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Type className="w-4 h-4 text-purple-600 shrink-0" />
            <span>Text</span>
          </button>

          <button
            type="button"
            onClick={onCreatePostClick}
            className="flex-1 min-w-0 py-1.5 px-2 rounded-xl text-xs font-bold text-teal-700 hover:text-teal-900 hover:bg-slate-100 transition flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Sparkles className="w-4 h-4 text-teal-600 shrink-0" />
            <span>AI Magic</span>
          </button>

          {onOpenAiEditor && (
            <button
              type="button"
              onClick={onOpenAiEditor}
              className="flex-1 min-w-0 py-1.5 px-2 rounded-xl text-xs font-bold text-indigo-700 hover:text-indigo-900 hover:bg-indigo-50/60 transition flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Film className="w-4 h-4 text-indigo-600 shrink-0" />
              <span>AI Editor</span>
            </button>
          )}
        </div>
      </div>

      {/* 2. Feed Filters Bar (Responsive wrapping prevents mobile horizontal overflow above BottomNav) */}
      <div
        data-testid="feed-filters-bar"
        className="flex flex-wrap items-center justify-between gap-2 bg-white p-2 rounded-2xl border border-slate-200 shadow-xs min-w-0"
      >
        <div className="flex flex-wrap items-center gap-1 min-w-0">
          <button
            type="button"
            onClick={() => setActiveFilter('all')}
            className={`px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-bold transition flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0 ${
              activeFilter === 'all'
                ? 'bg-purple-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Compass className="w-3.5 h-3.5 shrink-0" />
            <span>Discover</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveFilter('for_you')}
            className={`px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-bold transition flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0 ${
              activeFilter === 'for_you'
                ? 'bg-purple-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Flame className="w-3.5 h-3.5 text-amber-500 shrink-0" />
            <span>For You</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveFilter('trending')}
            className={`px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-bold transition flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0 ${
              activeFilter === 'trending'
                ? 'bg-purple-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <TrendingUp className="w-3.5 h-3.5 text-teal-600 shrink-0" />
            <span>Trending</span>
          </button>

          <button
            type="button"
            id="feed-filter-following-tab"
            onClick={() => setActiveFilter('following')}
            className={`px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-bold transition flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0 ${
              activeFilter === 'following'
                ? 'bg-purple-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Users className="w-3.5 h-3.5 text-purple-500 shrink-0" />
            <span>Following</span>
          </button>
        </div>

        <button
          type="button"
          onClick={onCreatePostClick}
          className="px-3 sm:px-3.5 py-1.5 bg-gradient-to-r from-purple-600 to-teal-500 hover:from-purple-500 hover:to-teal-400 text-white text-xs font-bold rounded-xl shadow-sm flex items-center gap-1 transition transform active:scale-95 whitespace-nowrap shrink-0 ml-auto cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>New Post</span>
        </button>
      </div>

      {/* 3. Posts Stream */}
      <div className="space-y-3 sm:space-y-4">
        {/* Deep link: Loading State */}
        {targetSharedPostId && isLoadingPosts && (
          <div className="bg-white border border-purple-100 rounded-3xl p-10 text-center space-y-3 shadow-xs animate-fadeIn">
            <div className="w-10 h-10 border-3 border-purple-600 border-t-transparent rounded-full animate-spin mx-auto" />
            <h4 className="text-sm font-bold text-slate-800">Loading shared post...</h4>
            <p className="text-xs text-slate-400">Fetching latest post data from Metfa database</p>
          </div>
        )}

        {/* Deep link: Post Not Found State */}
        {targetSharedPostId && !isLoadingPosts && !targetedPost && (
          <div className="bg-white border border-rose-200 rounded-3xl p-8 sm:p-12 text-center space-y-4 shadow-sm animate-fadeIn">
            <div className="w-14 h-14 rounded-2xl bg-rose-50 text-rose-500 border border-rose-100 flex items-center justify-center mx-auto shadow-inner">
              <Flag className="w-7 h-7" />
            </div>
            <div className="space-y-1">
              <h3 className="text-lg font-bold text-slate-800">Post Not Found</h3>
              <p className="text-sm text-slate-500 max-w-md mx-auto">
                The shared post <span className="font-mono text-xs bg-slate-100 px-2 py-0.5 rounded text-slate-700">#{targetSharedPostId}</span> could not be found. It may have been removed, or the link may be incorrect.
              </p>
            </div>
            {onClearSharedPost && (
              <button
                type="button"
                onClick={onClearSharedPost}
                className="px-5 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-xl shadow-xs transition cursor-pointer"
              >
                Return to Community Feed
              </button>
            )}
          </div>
        )}

        {/* Clean Empty State when no posts exist in feed */}
        {!targetSharedPostId && displayPosts.length === 0 && activeFilter !== 'following' && (
          <div className="bg-white border border-slate-200 rounded-3xl p-12 text-center space-y-4 shadow-xs animate-fadeIn">
            <div className="w-16 h-16 rounded-3xl bg-purple-50 text-purple-600 border border-purple-100 flex items-center justify-center mx-auto shadow-inner">
              <Sparkles className="w-8 h-8 text-purple-600" />
            </div>
            <div className="space-y-1">
              <h3 className="text-lg font-bold text-slate-800">No posts yet</h3>
              <p className="text-sm text-slate-500 max-w-sm mx-auto">
                Be the first to share something with the METFA Social community!
              </p>
            </div>
            <button
              type="button"
              onClick={onCreatePostClick}
              className="px-5 py-2.5 bg-gradient-to-r from-purple-600 to-teal-500 hover:from-purple-500 hover:to-teal-400 text-white text-sm font-bold rounded-2xl shadow-md transition transform active:scale-95 cursor-pointer inline-flex items-center gap-2"
            >
              <Plus className="w-4 h-4" />
              <span>Create First Post</span>
            </button>
          </div>
        )}

        {/* Empty state for Following filter (Honest distinction + real creator suggestions) */}
        {displayPosts.length === 0 && activeFilter === 'following' && (
          <div className="bg-white border border-slate-200 rounded-2xl sm:rounded-3xl p-6 sm:p-8 text-center space-y-4 shadow-xs animate-fadeIn">
            <div className="w-12 h-12 rounded-2xl bg-purple-50 text-purple-600 border border-purple-100 flex items-center justify-center mx-auto">
              <Users className="w-6 h-6" />
            </div>
            <div className="space-y-1">
              <h3 className="text-base font-bold text-slate-800">
                {followedUserIds.size === 0
                  ? 'You are not following any creators yet'
                  : 'No posts from followed creators yet'}
              </h3>
              <p className="text-xs text-slate-500 max-w-sm mx-auto">
                {followedUserIds.size === 0
                  ? 'Follow registered creators on METFA Social to see their posts, photos, and videos here.'
                  : 'The creators you follow have not published feed posts yet.'}
              </p>
            </div>

            {suggestedCreators.length > 0 && (
              <div className="max-w-md mx-auto bg-slate-50 border border-slate-200 rounded-2xl p-3 text-left space-y-2">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block">
                  Creators on METFA Social
                </span>
                <div className="space-y-2">
                  {suggestedCreators.map((samplePost) => (
                    <div
                      key={samplePost.author.id}
                      className="flex items-center justify-between gap-2 bg-white border border-slate-200 rounded-xl px-2.5 py-2"
                    >
                      <button
                        type="button"
                        onClick={() => onViewProfile?.(samplePost.author.id)}
                        className="flex items-center gap-2 min-w-0 text-left cursor-pointer"
                      >
                        <img
                          src={sanitizeAvatarUrl(samplePost.author?.avatar, samplePost.author?.name) || GUEST_AVATAR}
                          alt={samplePost.author?.name || 'Creator'}
                          className="w-8 h-8 rounded-full object-cover border border-slate-200 shrink-0"
                        />
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-slate-900 truncate">
                            {samplePost.author.name}
                          </div>
                          {samplePost.author.username && (
                            <div className="text-[10px] font-mono text-slate-500 truncate">
                              @{samplePost.author.username.replace(/^@/, '')}
                            </div>
                          )}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleToggleFollow(samplePost.author, samplePost)}
                        className="px-2.5 py-1 rounded-lg bg-purple-600 hover:bg-purple-700 text-white text-[11px] font-bold shrink-0 cursor-pointer flex items-center gap-1"
                      >
                        <UserPlus className="w-3 h-3" />
                        <span>Follow</span>
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <button
              type="button"
              onClick={() => setActiveFilter('all')}
              className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white text-xs font-bold rounded-xl shadow-xs transition cursor-pointer"
            >
              Explore Feed
            </button>
          </div>
        )}

        {displayPosts.map((post, postIdx) => {
          const isOwner = isContentOwner(post.author, userProfile, authUser, post.postingIdentity, post.id);
          const authorId = post.author?.id;
          const ctx = resolvePostPrivacyContext(post);
          const followStatus: FollowRelationStatus = ctx.viewerFollowsAuthor
            ? 'following'
            : (authorId && (pendingRequestIds.has(authorId) || isFollowRequestPending(authorId)))
            ? 'pending'
            : 'none';
          const audienceMeta = formatAudienceMeta(post.visibility, ctx.authorProfilePrivacy);
          const allowExternalShare = canSharePost({
            visibility: post.visibility,
            authorProfilePrivacy: ctx.authorProfilePrivacy,
          });
          const isCommentsOpen = activeCommentsPostId === post.id;
          const isThisRecordingVoice = isRecordingVoiceClip === post.id;
          const isThisDictating = dictatingPostId === post.id;
          const totalCommentsCount =
            (post.comments?.length || 0) + (post.voiceComments?.length || 0) || post.commentsCount || 0;
          const userReaction = post.userReaction;
          const isReactionPickerOpen = activeReactionPickerPostId === post.id;

          const hasGradient = post.textBackgroundPreset && GRADIENT_PRESETS[post.textBackgroundPreset];
          const isPureTextPost = (!post.imageSrc && (!post.imageGallery || post.imageGallery.length === 0) && !post.videoSrc) || hasGradient;
          const originalPostText = post.caption || post.prompt || '';
          const activeTranslationEntry = translatedPostsMap[post.id];
          const displayedPostText =
            activeTranslationEntry?.isShowingTranslation && activeTranslationEntry.translatedText
              ? activeTranslationEntry.translatedText
              : originalPostText;
          const textSeriesNav = resolveTextSeriesNavigationContext(post, posts, (candidate) => {
            const cCtx = resolvePostPrivacyContext(candidate);
            return canViewerAccessPost({
              visibility: candidate.visibility,
              authorId: candidate.author?.id,
              authorProfilePrivacy: cCtx.authorProfilePrivacy,
              viewerId: cCtx.viewerId,
              viewerFollowsAuthor: cCtx.viewerFollowsAuthor,
              viewerIsOwner: cCtx.viewerIsOwner,
            });
          });
          const resolvedContentType = clientResolveContentType(post);
          const postTrafficSource = post.groupId ? 'group' : post.pageId ? 'page' : 'feed';
          const contentTypeLabel =
            resolvedContentType === 'reel'
              ? 'Reel'
              : resolvedContentType === 'video'
              ? 'Video Post'
              : resolvedContentType === 'carousel'
              ? 'Carousel Post'
              : resolvedContentType === 'image'
              ? 'Photo Post'
              : 'Text Post';
          const cleanUsername = (post.postingIdentity?.username || post.author.username || '').replace(/^@/, '');

          const isTargetedCard = Boolean(targetedPost && post.id === targetedPost.id);

          return (
            <ContentTelemetryObserver
              key={post.id}
              contentId={post.id}
              contentType={resolvedContentType}
              creatorId={post.author?.id || ''}
              viewerId={authUser?.id || userProfile?.id}
              trafficSource={postTrafficSource}
              totalSlides={post.imageGallery?.length || 0}
            >
              <div
                id={`post-${post.id}`}
                className={`bg-white border rounded-2xl sm:rounded-3xl overflow-hidden shadow-xs transition-all duration-300 animate-fadeIn ${
                  highlightedPostId === post.id || isTargetedCard
                    ? 'border-purple-500 ring-4 ring-purple-500/20 scale-[1.005] shadow-purple-500/20'
                    : 'border-slate-200 hover:border-purple-300'
                }`}
              >
              {/* Linked Shared Post Header Banner */}
              {isTargetedCard && (
                <div className="bg-gradient-to-r from-purple-50 to-indigo-50 border-b border-purple-100 px-4 py-2 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-purple-800">Shared Post</span>
                  </div>
                  {onClearSharedPost && (
                    <button
                      type="button"
                      onClick={onClearSharedPost}
                      className="text-[11px] font-semibold text-purple-600 hover:text-purple-800 transition cursor-pointer flex items-center gap-1"
                    >
                      <span>View all posts</span>
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              )}

              {/* 1. Streamlined Post Header (Avatar, Display Name, Follow, Time + Audience, Three-Dot Menu) */}
              <PostHeader
                postId={post.id}
                authorId={post.postingIdentity?.id || post.author.id}
                displayName={post.postingIdentity?.name || post.author.name}
                avatarSrc={post.postingIdentity?.avatar || post.author.avatar}
                createdAt={post.createdAt}
                visibility={post.visibility}
                authorProfilePrivacy={ctx.authorProfilePrivacy}
                audienceMeta={audienceMeta}
                isOwner={isOwner}
                followStatus={followStatus}
                isFollowLoading={isFollowActionLoading === post.author?.id}
                isMenuOpen={activePostMenuId === post.id}
                priority={postIdx === 0}
                followButtonId={`follow-author-btn-${post.id}`}
                menuButtonId={`post-menu-btn-${post.id}`}
                menuDataAttr="data-menu-root"
                onToggleFollow={(e) => {
                  e.stopPropagation();
                  handleToggleFollow(post.author, post);
                }}
                onToggleMenu={(e) => {
                  e.stopPropagation();
                  setActivePostMenuId((prev) => (prev === post.id ? null : post.id));
                  setActiveCommentMenuId(null);
                }}
                onViewProfile={onViewProfile}
                onSetAudience={
                  isOwner
                    ? (e) => {
                        e.stopPropagation();
                        setEditingPost(post);
                      }
                    : undefined
                }
                renderMenuDropdown={() => (
                  <div
                    id={`post-menu-dropdown-${post.id}`}
                    className="absolute right-0 top-full mt-1.5 w-56 bg-white border border-slate-200 rounded-2xl shadow-xl py-1.5 z-30 animate-scaleUp text-xs"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {/* 1. View Profile / Username */}
                    {post.author?.id && (
                      <button
                        type="button"
                        id={`view-profile-menu-btn-${post.id}`}
                        onClick={() => {
                          setActivePostMenuId(null);
                          if (onViewProfile) {
                            onViewProfile(post.author.id);
                          } else if (typeof window !== 'undefined') {
                            window.dispatchEvent(
                              new CustomEvent('metfa_view_profile', { detail: { userId: post.author.id } })
                            );
                          }
                        }}
                        className="w-full px-3.5 py-2 text-left text-slate-700 hover:text-slate-900 hover:bg-slate-50 flex items-center gap-2.5 transition cursor-pointer"
                      >
                        <User className="w-4 h-4 text-slate-500 shrink-0" />
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-800 truncate">View Profile</div>
                          {cleanUsername && (
                            <div className="text-[11px] font-mono text-slate-500 truncate">@{cleanUsername}</div>
                          )}
                        </div>
                      </button>
                    )}

                    {/* 2. Post Details & Tags */}
                    <button
                      type="button"
                      id={`post-details-menu-btn-${post.id}`}
                      onClick={() => {
                        setActivePostMenuId(null);
                        setInspectingDetailsPost({
                          id: post.id,
                          contentTypeLabel,
                          authorId: post.postingIdentity?.id || post.author.id,
                          authorName: post.postingIdentity?.name || post.author.name,
                          authorUsername: cleanUsername,
                          authorAvatar: post.postingIdentity?.avatar || post.author.avatar,
                          identityBadge: post.postingIdentity?.badge || null,
                          createdAt: post.createdAt,
                          visibility: post.visibility,
                          authorProfilePrivacy: ctx.authorProfilePrivacy,
                          stylePreset: post.stylePreset || null,
                          tags: post.tags || null,
                          musicLabel: post.audioTrack
                            ? `${post.audioTrack.title} · ${post.audioTrack.artist}`
                            : null,
                          caption: post.caption || post.prompt || null,
                        });
                      }}
                      className="w-full px-3.5 py-2 text-left text-slate-700 hover:text-slate-900 hover:bg-slate-50 flex items-center gap-2.5 transition font-medium cursor-pointer"
                    >
                      <Info className="w-4 h-4 text-slate-500 shrink-0" />
                      <span>Post Details &amp; Tags</span>
                    </button>

                    <div className="h-px bg-slate-100 my-1" />

                    {/* 3. Save Post / Unsave Post */}
                    <button
                      type="button"
                      id={`save-post-menu-btn-${post.id}`}
                      onClick={() => {
                        handleToggleBookmark(post.id);
                        setActivePostMenuId(null);
                      }}
                      className="w-full px-3.5 py-2 text-left text-slate-700 hover:text-purple-700 hover:bg-purple-50 flex items-center gap-2.5 transition font-medium cursor-pointer"
                    >
                      <Bookmark className={`w-4 h-4 ${post.isBookmarked ? 'text-amber-500 fill-amber-500' : 'text-amber-500'}`} />
                      <span className="font-semibold">{post.isBookmarked ? 'Unsave Post' : 'Save Post'}</span>
                    </button>

                    {/* 4. Copy Link (Only when audience/privacy permissions allow) */}
                    {allowExternalShare && (
                      <button
                        type="button"
                        id={`copy-link-menu-btn-${post.id}`}
                        onClick={() => {
                          navigator.clipboard.writeText(`${window.location.origin}/#post-${post.id}`);
                          setActivePostMenuId(null);
                          showToast('Post link copied to clipboard');
                        }}
                        className="w-full px-3.5 py-2 text-left text-slate-700 hover:text-slate-900 hover:bg-slate-50 flex items-center gap-2.5 transition cursor-pointer"
                      >
                        <Copy className="w-4 h-4 text-teal-600" />
                        <span>Copy Link</span>
                      </button>
                    )}

                    {(isPureTextPost ? originalPostText : post.caption || '').trim().length > 0 && (() => {
                      const postTransStatus = translationStatusMap[post.id];
                      const isTransLoading = Boolean(postTransStatus?.isLoading);
                      const isShowingTrans = Boolean(
                        postTransStatus?.isShowingTranslation ||
                          activeTranslationEntry?.isShowingTranslation
                      );
                      return (
                        <div className="px-3.5 py-2 space-y-1.5 border-y border-slate-100 bg-slate-50/60 my-1">
                          <button
                            type="button"
                            id={`translate-menu-btn-${post.id}`}
                            data-testid={`menu-translate-toggle-btn-${post.id}`}
                            disabled={isTransLoading}
                            onClick={() => {
                              setActivePostMenuId(null);
                              dispatchPostTranslationCommand(
                                post.id,
                                isShowingTrans ? 'show_original' : 'translate',
                                translationTargetLang
                              );
                            }}
                            className="w-full text-left text-slate-800 hover:text-purple-700 flex items-center justify-between gap-2 transition font-semibold cursor-pointer disabled:opacity-60"
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <Languages className="w-4 h-4 text-purple-600 shrink-0" />
                              <span className="truncate">
                                {isTransLoading
                                  ? 'Translating...'
                                  : isShowingTrans
                                  ? 'Show Original'
                                  : `Translate (${getTranslationLanguageLabel(translationTargetLang)})`}
                              </span>
                            </span>
                            <span className="text-[10px] font-bold text-purple-600 shrink-0">
                              {isShowingTrans ? 'Original' : 'See Translation'}
                            </span>
                          </button>
                          <div className="flex items-center justify-between gap-2 pl-6">
                            <label
                              htmlFor={`menu-translate-lang-select-${post.id}`}
                              className="text-[10px] font-medium text-slate-500 shrink-0"
                            >
                              Language:
                            </label>
                            <select
                              id={`menu-translate-lang-select-${post.id}`}
                              aria-label="Target translation language"
                              data-testid={`menu-translate-lang-select-${post.id}`}
                              value={translationTargetLang}
                              disabled={isTransLoading}
                              onChange={(e) => {
                                const nextLang = e.target.value as SupportedTranslationLanguage;
                                handleTargetLanguageChange(nextLang);
                                dispatchPostTranslationCommand(post.id, 'translate', nextLang);
                                setActivePostMenuId(null);
                              }}
                              className="flex-1 min-w-0 bg-white border border-slate-200 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-700 focus:outline-none focus:border-purple-500 cursor-pointer"
                            >
                              {SUPPORTED_TRANSLATION_LANGUAGES.map((lang) => (
                                <option key={lang.code} value={lang.code}>
                                  {lang.label} ({lang.nativeLabel})
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                      );
                    })()}

                    {/* 5. AI Recipe Toggle */}
                    <button
                      type="button"
                      id={`ai-recipe-menu-btn-${post.id}`}
                      onClick={() => {
                        setActivePostMenuId(null);
                        setActiveRecipePostId((prev) => (prev === post.id ? null : post.id));
                      }}
                      className="w-full px-3.5 py-2 text-left text-purple-700 hover:text-purple-900 hover:bg-purple-50 flex items-center gap-2.5 transition font-medium cursor-pointer"
                      title="View or hide AI prompt recipe"
                    >
                      <Sparkles className="w-4 h-4 text-purple-600 shrink-0" />
                      <span>{activeRecipePostId === post.id ? 'Hide AI Recipe' : 'AI Recipe'}</span>
                    </button>

                    {/* 6. Remix in AI Studio */}
                    <button
                      type="button"
                      id={`remix-menu-btn-${post.id}`}
                      onClick={() => {
                        setActivePostMenuId(null);
                        onRemixPrompt(post.prompt || post.caption || '', post.stylePreset);
                      }}
                      className="w-full px-3.5 py-2 text-left text-teal-700 hover:text-teal-900 hover:bg-teal-50 flex items-center gap-2.5 transition font-medium cursor-pointer"
                      title="Remix prompt directly in AI Studio"
                    >
                      <Wand2 className="w-4 h-4 text-teal-600 shrink-0" />
                      <span>Remix in Studio</span>
                    </button>

                    {/* 7. Copyright & License Verification */}
                    <button
                      type="button"
                      id={`copyright-menu-btn-${post.id}`}
                      onClick={() => {
                        setActivePostMenuId(null);
                        if (post.audioTrack) {
                          setInspectingAudioTrack(post.audioTrack);
                        } else {
                          showToast('Original Content Copyright • Protected under METFA Creator Rights');
                        }
                      }}
                      className="w-full px-3.5 py-2 text-left text-slate-700 hover:text-slate-900 hover:bg-slate-50 flex items-center gap-2.5 transition font-medium cursor-pointer"
                      title="View copyright & licensing details"
                    >
                      <ShieldCheck className="w-4 h-4 text-teal-600 shrink-0" />
                      <span>{post.audioTrack?.license_type ? `License: ${post.audioTrack.license_type}` : 'Copyright & Rights'}</span>
                    </button>

                    {/* Author actions (Analytics / Edit / Delete) vs Non-author (Report) */}
                    {isOwner ? (
                      <>
                        <div className="h-px bg-slate-100 my-1" />
                        <button
                          type="button"
                          id={`analytics-post-btn-${post.id}`}
                          onClick={() => {
                            setActivePostMenuId(null);
                            setInspectingAnalyticsPost(post);
                          }}
                          className="w-full px-3.5 py-2 text-left text-teal-700 hover:text-teal-900 hover:bg-teal-50 flex items-center gap-2.5 transition font-medium cursor-pointer"
                        >
                          <TrendingUp className="w-4 h-4 text-teal-600" />
                          <span>Insights &amp; Analytics</span>
                        </button>

                        <button
                          type="button"
                          id={`edit-post-btn-${post.id}`}
                          onClick={() => {
                            setActivePostMenuId(null);
                            setEditingPost(post);
                          }}
                          className="w-full px-3.5 py-2 text-left text-purple-700 hover:text-purple-900 hover:bg-purple-50 flex items-center gap-2.5 transition font-medium cursor-pointer"
                        >
                          <Edit3 className="w-4 h-4 text-purple-600" />
                          <span>Edit Post</span>
                        </button>

                        <button
                          type="button"
                          id={`delete-post-btn-${post.id}`}
                          onClick={() => {
                            setActivePostMenuId(null);
                            handleDeletePost(post.id);
                          }}
                          className="w-full px-3.5 py-2 text-left text-rose-600 hover:text-rose-700 hover:bg-rose-50 flex items-center gap-2.5 transition font-medium cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                          <span>Delete Post</span>
                        </button>
                      </>
                    ) : (
                      <>
                        <div className="h-px bg-slate-100 my-1" />
                        <button
                          type="button"
                          onClick={() => {
                            setActivePostMenuId(null);
                            showToast('Post reported to community moderators');
                          }}
                          className="w-full px-3.5 py-2 text-left text-slate-600 hover:text-slate-900 hover:bg-slate-50 flex items-center gap-2.5 transition cursor-pointer"
                        >
                          <Flag className="w-4 h-4 text-slate-400" />
                          <span>Report Post</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              />

              {/* 2. Caption & Genuine Creator Hashtags ABOVE Media */}
              {!isPureTextPost && (post.caption || post.audioTrack || (post.tags && post.tags.length > 0)) && (
                <div className="px-4 pb-3 space-y-1.5">
                  {post.caption && (
                    <PostContent
                      text={
                        activeTranslationEntry?.isShowingTranslation &&
                        activeTranslationEntry.translatedText
                          ? activeTranslationEntry.translatedText
                          : post.caption
                      }
                      charLimit={180}
                      onExpandToggle={(isExpanded) => {
                        if (isExpanded) {
                          trackTextExpand({
                            contentId: post.id,
                            creatorId: post.author?.id || '',
                            viewerId: authUser?.id || userProfile?.id,
                            trafficSource: postTrafficSource,
                          });
                        }
                      }}
                      textClassName="text-[14px] text-slate-800 leading-relaxed font-normal"
                      buttonClassName="text-purple-600 hover:text-purple-700 font-semibold text-sm mt-1"
                    />
                  )}
                  {post.tags && post.tags.length > 0 && (
                    <div className="flex items-center gap-x-2 gap-y-0.5 flex-wrap text-xs text-teal-700 font-medium">
                      {post.tags.map((tag, i) => (
                        <span key={i}>#{tag.replace(/^#/, '')}</span>
                      ))}
                    </div>
                  )}
                  {post.audioTrack && (
                    <button
                      type="button"
                      data-testid={`feed-post-audio-btn-${post.id}`}
                      onClick={() => setInspectingAudioTrack(post.audioTrack!)}
                      className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-xl bg-purple-50 hover:bg-purple-100 border border-purple-200 text-xs text-slate-800 transition cursor-pointer max-w-full"
                      title={
                        isVerifiedAudioTrack(post.audioTrack)
                          ? 'View verified licensing certificate or use this audio'
                          : 'View original audio permissions or use this audio'
                      }
                    >
                      <Music className="w-3.5 h-3.5 text-purple-600 shrink-0" />
                      <span className="font-bold truncate">
                        {post.audioTrack.title} • {post.audioTrack.artist}
                      </span>
                      {isVerifiedAudioTrack(post.audioTrack) && (
                        <ShieldCheck className="w-3.5 h-3.5 text-teal-600 shrink-0" />
                      )}
                    </button>
                  )}
                </div>
              )}

              {/* 3. Media Player Container / Gradient Text Canvas */}
              {isPureTextPost ? (
                /* Pure Text / Gradient Canvas */
                <div className="space-y-2">
                  {textSeriesNav && (
                    <TextSeriesNavigationBar
                      nav={textSeriesNav}
                      currentPostId={post.id}
                      onNavigateToPart={handleNavigateTextSeriesPart}
                    />
                  )}
                  <div
                    className={`p-6 sm:p-8 flex items-center justify-center text-center ${
                      hasGradient ? GRADIENT_PRESETS[post.textBackgroundPreset!] : 'bg-slate-50 text-slate-900 text-left'
                    }`}
                  >
                    <PostContent
                      text={displayedPostText}
                      charLimit={hasGradient ? 220 : 180}
                      className="w-full"
                      onExpandToggle={(isExpanded) => {
                        if (isExpanded) {
                          trackTextExpand({
                            contentId: post.id,
                            creatorId: post.author?.id || '',
                            viewerId: authUser?.id || userProfile?.id,
                            trafficSource: postTrafficSource,
                          });
                        }
                      }}
                      textClassName={
                        hasGradient
                          ? 'text-lg sm:text-xl font-black text-white leading-relaxed text-center'
                          : 'text-sm sm:text-base text-slate-900 leading-relaxed font-normal text-left'
                      }
                      buttonClassName={
                        hasGradient
                          ? 'text-white/90 hover:text-white underline font-bold text-xs mt-2'
                          : 'text-purple-600 hover:text-purple-700 font-semibold text-sm mt-1'
                      }
                    />
                  </div>
                  <TextPostTranslationBar
                    postId={post.id}
                    sourceText={originalPostText}
                    targetLanguage={translationTargetLang}
                    command={translationCommandsMap[post.id] || null}
                    onStatusChange={(status) =>
                      setTranslationStatusMap((prev) => ({
                        ...prev,
                        [post.id]: status,
                      }))
                    }
                    onTargetLanguageChange={handleTargetLanguageChange}
                    onTranslationChange={(state) =>
                      setTranslatedPostsMap((prev) => ({
                        ...prev,
                        [post.id]: {
                          isShowingTranslation: state.isShowingTranslation,
                          translatedText: state.translatedText,
                        },
                      }))
                    }
                    variant={hasGradient ? 'gradient' : 'light'}
                  />
                  {post.tags && post.tags.length > 0 && (
                    <div className="px-4 pb-2 flex items-center gap-x-2 gap-y-0.5 flex-wrap text-xs text-teal-700 font-medium">
                      {post.tags.map((tag, i) => (
                        <span key={i}>#{tag.replace(/^#/, '')}</span>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                /* Photo / Video / Gallery */
                <div className="relative group bg-slate-950 max-h-[520px] overflow-hidden flex items-center justify-center">
                  {post.videoSrc ? (
                    <CommunityVideoPlayer
                      src={post.videoSrc}
                      poster={post.videoThumbnail || post.imageSrc}
                      title={post.videoTitle || post.prompt}
                      className="w-full max-h-[520px] object-cover bg-black"
                      isReel={resolvedContentType === 'reel'}
                      reelId={post.id}
                      creatorId={post.author?.id || ''}
                      viewerId={authUser?.id || userProfile?.id}
                      trafficSource={postTrafficSource}
                      audioTrack={post.audioTrack}
                      audioConfig={post.audioConfig}
                      onOpenReel={onOpenReel}
                    />
                  ) : post.imageGallery && post.imageGallery.length > 1 ? (
                    <div className="w-full">
                      <MediaCarousel
                        images={post.imageGallery}
                        altBase={post.caption || post.prompt || 'Carousel slide'}
                        onSlideView={(slideIndex, totalSlides) => {
                          trackCarouselSlideView({
                            contentId: post.id,
                            creatorId: post.author?.id || '',
                            viewerId: authUser?.id || userProfile?.id,
                            slideIndex,
                            totalSlides,
                            trafficSource: postTrafficSource,
                          });
                        }}
                      />
                    </div>
                  ) : (post.imageSrc || post.imageGallery?.[0]) ? (
                    <img
                      src={post.imageSrc || post.imageGallery?.[0] || undefined}
                      alt={post.prompt}
                      loading={postIdx === 0 ? 'eager' : 'lazy'}
                      decoding="async"
                      className="w-full h-auto max-h-[520px] object-cover"
                    />
                  ) : null}
                </div>
              )}

              {!isPureTextPost && post.caption && (
                <TextPostTranslationBar
                  postId={post.id}
                  sourceText={post.caption}
                  targetLanguage={translationTargetLang}
                  command={translationCommandsMap[post.id] || null}
                  onStatusChange={(status) =>
                    setTranslationStatusMap((prev) => ({
                      ...prev,
                      [post.id]: status,
                    }))
                  }
                  onTargetLanguageChange={handleTargetLanguageChange}
                  onTranslationChange={(state) =>
                    setTranslatedPostsMap((prev) => ({
                      ...prev,
                      [post.id]: {
                        isShowingTranslation: state.isShowingTranslation,
                        translatedText: state.translatedText,
                      },
                    }))
                  }
                  variant="light"
                />
              )}

              {/* 4. Engagement Row & Interactions Below Content */}
              <div className="px-4 py-2.5 space-y-3">

                {/* Post Action Buttons & Reaction Popover */}
                <div className="relative pt-2 border-t border-slate-100 text-slate-600 text-xs">
                  {/* Floating Reactions Bar Popover */}
                  {isReactionPickerOpen && (
                    <div className="absolute -top-12 left-2 z-30 bg-white border border-slate-200 rounded-full px-2 py-1.5 shadow-xl flex items-center gap-1.5 animate-fadeIn">
                      {Object.entries(REACTION_EMOJIS).map(([key, item]) => (
                        <button
                          key={key}
                          type="button"
                          onClick={() => handleReactionSelect(post.id, key as any)}
                          className="text-lg hover:scale-135 transform transition duration-150 p-1"
                          title={item.label}
                        >
                          {item.emoji}
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Clean, mobile-friendly primary engagement actions (Like, Comment, Share) */}
                  <div className="flex items-center justify-between w-full py-1 text-slate-600 text-xs">
                    <div className="flex items-center gap-3 sm:gap-6">
                      {/* 1. Like + count */}
                      <button
                        type="button"
                        id={`like-post-${post.id}`}
                        onClick={() => handleLike(post.id)}
                        onMouseEnter={() => setActiveReactionPickerPostId(post.id)}
                        className={`flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-semibold transition shrink-0 cursor-pointer select-none ${
                          userReaction
                            ? `${REACTION_EMOJIS[userReaction]?.color} font-bold`
                            : post.isLiked
                            ? 'text-rose-500 font-bold'
                            : 'hover:text-slate-900 text-slate-600 hover:bg-slate-50'
                        }`}
                        title="Like or React"
                      >
                        {userReaction ? (
                          <span className="text-base leading-none">{REACTION_EMOJIS[userReaction].emoji}</span>
                        ) : (
                          <Heart className={`w-4 h-4 ${post.isLiked ? 'fill-current' : ''}`} />
                        )}
                        <span>{post.likesCount || 0}</span>
                      </button>

                      {/* 2. Comment + count */}
                      <button
                        type="button"
                        id={`comments-toggle-${post.id}`}
                        onClick={() => setActiveCommentsPostId(isCommentsOpen ? null : post.id)}
                        className={`flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-semibold transition shrink-0 cursor-pointer ${
                          isCommentsOpen ? 'text-purple-600 font-bold bg-purple-50' : 'hover:text-slate-900 text-slate-600 hover:bg-slate-50'
                        }`}
                        title="Comments"
                      >
                        <MessageCircle className="w-4 h-4" />
                        <span>{totalCommentsCount}</span>
                      </button>
                    </div>

                    <div className="flex items-center gap-2">
                      {/* 3. Share + count (Disabled on non-public / private-profile posts) */}
                      {allowExternalShare ? (
                        <button
                          type="button"
                          id={`share-post-${post.id}`}
                          onClick={() => handleSharePost(post)}
                          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:text-slate-900 hover:bg-slate-50 transition shrink-0 cursor-pointer"
                          title="Share Post"
                        >
                          <Share2 className="w-4 h-4" />
                          <span>{post.sharesCount || 0}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          id={`share-post-${post.id}`}
                          onClick={() =>
                            showToast('Sharing is disabled for Followers-only, Only Me, or Private-profile posts.')
                          }
                          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-400 cursor-not-allowed shrink-0"
                          title="External sharing disabled by post audience or profile privacy"
                        >
                          <Lock className="w-3.5 h-3.5" />
                          <span>{post.sharesCount || 0}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Expanded AI Recipe & Prompt Box when toggled open */}
                {activeRecipePostId === post.id && (
                  <div className="pt-2 animate-fadeIn">
                    <AiRecipeBox
                      prompt={post.prompt || post.caption || 'AI generated creative post'}
                      stylePreset={post.stylePreset}
                      onRemixPrompt={onRemixPrompt}
                      forceExpanded={true}
                      onClose={() => setActiveRecipePostId(null)}
                    />
                  </div>
                )}

                {/* Comments & 10s Voice Audio Section */}
                {isCommentsOpen && (
                  <div className="pt-3 border-t border-slate-100 space-y-3 animate-fadeIn">
                    {/* Recording Banner if active */}
                    {isThisRecordingVoice && (
                      <div className="p-3 bg-rose-50 border border-rose-200 rounded-2xl flex items-center justify-between animate-pulse">
                        <div className="flex items-center gap-2">
                          <Radio className="w-4 h-4 text-rose-600 animate-spin" />
                          <span className="text-xs font-bold text-rose-900">
                            Recording 10s Voice Comment ({recordTimer}s / 10s max)
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={stopVoiceRecording}
                            className="px-3 py-1 bg-rose-600 hover:bg-rose-500 text-white rounded-xl text-xs font-bold flex items-center gap-1 shadow-xs"
                          >
                            <Square className="w-3 h-3 fill-current" />
                            <span>Done</span>
                          </button>
                          <button
                            type="button"
                            onClick={cancelVoiceRecording}
                            className="p-1 bg-slate-200 text-slate-700 hover:text-slate-900 rounded-lg"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Dictation Banner if active */}
                    {isThisDictating && (
                      <div className="p-2.5 bg-teal-50 border border-teal-200 rounded-2xl flex items-center justify-between animate-fadeIn text-xs">
                        <div className="flex items-center gap-2 text-teal-800">
                          <Radio className="w-3.5 h-3.5 text-teal-600 animate-spin" />
                          <span className="font-bold">
                            🎙️ Listening to your comment ({speechLanguage === 'bn-BD' ? 'বাংলা' : 'English'})...
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => toggleSpeechToText(post.id)}
                          className="px-2.5 py-1 bg-teal-600 hover:bg-teal-500 text-white font-bold rounded-lg text-xs"
                        >
                          Done
                        </button>
                      </div>
                    )}

                    {/* Add comment input bar + Mic triggers */}
                    <div className="flex items-center gap-2">
                      <img
                        src={sanitizeAvatarUrl(userProfile?.avatar, userProfile?.name) || GUEST_AVATAR}
                        alt={userProfile?.name || 'Creator'}
                        loading="lazy"
                        decoding="async"
                        className="w-7 h-7 rounded-xl object-cover border border-slate-200"
                      />
                      <div className="flex-1 relative flex items-center">
                        <input
                          type="text"
                          value={commentInputs[post.id] || ''}
                          onChange={(e) =>
                            setCommentInputs((prev) => ({ ...prev, [post.id]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleAddTextComment(post.id);
                          }}
                          placeholder={
                            dictatingPostId === post.id
                              ? speechLanguage === 'bn-BD'
                                ? '🎙️ শুনছি (বাংলা)...'
                                : '🎙️ Listening (English)...'
                              : 'Write a comment...'
                          }
                          className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-3 pr-28 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-purple-500 focus:bg-white"
                        />

                        {/* Mic & Voice triggers */}
                        <div className="absolute right-1.5 flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => toggleSpeechToText(post.id)}
                            title={`Voice Typing (${speechLanguage === 'bn-BD' ? 'বাংলা' : 'English'})`}
                            className={`p-1 rounded-lg transition ${
                              isThisDictating
                                ? 'bg-teal-600 text-white animate-pulse font-bold'
                                : 'text-slate-400 hover:text-teal-700 hover:bg-slate-100'
                            }`}
                          >
                            <Mic className="w-3.5 h-3.5" />
                          </button>

                          <select
                            aria-label="Speech language"
                            value={speechLanguage}
                            onChange={(e) => handleSpeechLangChange(e.target.value as 'en-US' | 'bn-BD')}
                            disabled={isThisDictating}
                            className="text-[10px] font-semibold bg-slate-100 text-slate-700 hover:text-slate-900 px-1 py-0.5 rounded border border-slate-200 cursor-pointer focus:outline-none"
                            title="Voice Language (English / বাংলা)"
                          >
                            <option value="en-US">EN</option>
                            <option value="bn-BD">বাং</option>
                          </select>

                          <button
                            type="button"
                            onClick={() => {
                              if (isThisRecordingVoice) stopVoiceRecording();
                              else startVoiceRecording(post.id);
                            }}
                            title="Record 10-second Audio Comment"
                            className={`p-1 rounded-lg transition ${
                              isThisRecordingVoice
                                ? 'bg-rose-600 text-white animate-pulse'
                                : 'text-slate-400 hover:text-purple-700 hover:bg-slate-100'
                            }`}
                          >
                            <Volume2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => handleAddTextComment(post.id)}
                        className="p-2 bg-purple-600 hover:bg-purple-500 text-white rounded-xl text-xs font-bold transition shrink-0 shadow-xs"
                      >
                        <Send className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {/* Existing Voice & Text Comments List with ✨ Quick AI Reply */}
                    <div className="space-y-3 max-h-64 overflow-y-auto scrollbar-thin pr-1">
                      {/* Render Voice Comments */}
                      {(post.voiceComments || []).map((vc) => {
                        const isPlaying = playingVoiceId === vc.id;
                        return (
                          <div
                            key={vc.id}
                            className="flex items-start gap-2.5 text-xs bg-purple-50 p-2.5 rounded-2xl border border-purple-200"
                          >
                            <img
                              src={sanitizeAvatarUrl(vc.author?.avatar, vc.author?.name) || GUEST_AVATAR}
                              alt={vc.author?.name || 'Creator'}
                              loading="lazy"
                              decoding="async"
                              className="w-7 h-7 rounded-xl object-cover mt-0.5 border border-purple-200"
                            />
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center justify-between mb-1.5">
                                <span className="font-bold text-slate-900 text-[11px] flex items-center gap-1">
                                  <span>{vc.author.name}</span>
                                  <span className="text-[10px] px-1.5 py-0.2 bg-teal-100 border border-teal-200 text-teal-800 rounded-full font-mono font-medium">
                                    🎤 Voice ({vc.duration}s)
                                  </span>
                                </span>
                                <div className="flex items-center gap-1.5">
                                  <span className="text-[10px] text-slate-500">{vc.timestamp}</span>
                                  {isContentOwner(vc.author.id, userProfile.id) && (
                                    <button
                                      type="button"
                                      onClick={() => handleDeleteVoiceComment(post.id, vc.id)}
                                      className="p-1 text-slate-400 hover:text-rose-600 rounded-lg hover:bg-slate-100 transition"
                                      title="Delete voice comment"
                                    >
                                      <Trash2 className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                              </div>

                              <div className="flex items-center gap-2 bg-white px-3 py-1.5 rounded-xl border border-slate-200">
                                <button
                                  type="button"
                                  onClick={() => togglePlayVoice(vc)}
                                  className="p-1.5 rounded-full bg-purple-600 text-white hover:bg-purple-500 transition shadow-xs"
                                >
                                  {isPlaying ? (
                                    <Pause className="w-3 h-3 fill-current" />
                                  ) : (
                                    <Play className="w-3 h-3 fill-current ml-0.5" />
                                  )}
                                </button>

                                <div className="flex items-center gap-0.5 flex-1 h-5 overflow-hidden">
                                  {(vc.waveform || [30, 60, 90, 45, 75, 50, 80, 40, 65, 90, 45, 30]).map(
                                    (height, idx) => (
                                      <div
                                        key={idx}
                                        style={{ height: `${Math.max(4, (height / 100) * 18)}px` }}
                                        className={`w-1 rounded-full transition-all ${
                                          isPlaying
                                            ? 'bg-gradient-to-t from-purple-500 to-teal-400 animate-pulse'
                                            : 'bg-slate-300'
                                        }`}
                                      />
                                    )
                                  )}
                                </div>

                                <span className="text-[10px] font-mono text-teal-700 font-bold">
                                  0:0{vc.duration}
                                </span>
                              </div>
                            </div>
                          </div>
                        );
                      })}

                      {/* Render Text Comments with Inline Edit, Delete & Quick AI Reply */}
                      {(post.comments || []).map((c) => {
                        const quickReplies = quickRepliesData[c.id];
                        const isLoadingReplies = loadingQuickReplyId === c.id;
                        const isOwner = isContentOwner(c.author.id, userProfile.id);

                        return (
                          <div key={c.id} className="space-y-1.5 text-xs">
                            <div className="flex items-start gap-2.5">
                              <img
                                src={sanitizeAvatarUrl(c.author?.avatar, c.author?.name) || GUEST_AVATAR}
                                alt={c.author?.name || 'Creator'}
                                loading="lazy"
                                decoding="async"
                                className="w-7 h-7 rounded-xl object-cover mt-0.5 border border-slate-200"
                              />
                              <div className="bg-slate-50 p-2.5 rounded-2xl flex-1 border border-slate-200">
                                <div className="flex items-center justify-between mb-1">
                                  <span className="font-bold text-slate-900 text-[11px]">{c.author.name}</span>
                                  <div className="flex items-center gap-1.5">
                                    <span className="text-[10px] text-slate-500">{c.timestamp}</span>

                                    {/* Comment Context Menu */}
                                    <div className="relative" data-menu-root="true">
                                      <button
                                        type="button"
                                        id={`comment-menu-btn-${c.id}`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setActiveCommentMenuId((prev) => (prev === c.id ? null : c.id));
                                          setActivePostMenuId(null);
                                        }}
                                        className="p-1 rounded-lg text-slate-400 hover:text-slate-900 hover:bg-slate-200 transition"
                                        title="Comment options"
                                        aria-label="Comment options"
                                      >
                                        <MoreHorizontal className="w-3 h-3" />
                                      </button>

                                      {activeCommentMenuId === c.id && (
                                        <div
                                          id={`comment-menu-dropdown-${c.id}`}
                                          className="absolute right-0 top-full mt-1 w-36 bg-white border border-slate-200 rounded-xl shadow-xl py-1 z-30 animate-scaleUp text-xs"
                                          onClick={(e) => e.stopPropagation()}
                                        >
                                          {isOwner ? (
                                            <>
                                              <button
                                                type="button"
                                                id={`edit-comment-btn-${c.id}`}
                                                onClick={() => handleStartEditComment(c)}
                                                className="w-full px-2.5 py-1.5 text-left text-slate-700 hover:text-purple-700 hover:bg-purple-50 flex items-center gap-1.5 transition text-[11px] font-medium"
                                              >
                                                <Edit3 className="w-3 h-3 text-purple-600" />
                                                <span>Edit Comment</span>
                                              </button>

                                              <button
                                                type="button"
                                                id={`delete-comment-btn-${c.id}`}
                                                onClick={() => handleDeleteComment(post.id, c.id)}
                                                className="w-full px-2.5 py-1.5 text-left text-rose-600 hover:text-rose-700 hover:bg-rose-50 flex items-center gap-1.5 transition text-[11px] font-medium border-t border-slate-100 mt-0.5 pt-1"
                                              >
                                                <Trash2 className="w-3 h-3" />
                                                <span>Delete Comment</span>
                                              </button>
                                            </>
                                          ) : (
                                            <>
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  navigator.clipboard.writeText(c.text);
                                                  setActiveCommentMenuId(null);
                                                  showToast('Comment text copied');
                                                }}
                                                className="w-full px-2.5 py-1.5 text-left text-slate-700 hover:text-slate-900 hover:bg-slate-50 flex items-center gap-1.5 transition text-[11px]"
                                              >
                                                <Copy className="w-3 h-3 text-slate-500" />
                                                <span>Copy Text</span>
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  setActiveCommentMenuId(null);
                                                  showToast('Comment reported');
                                                }}
                                                className="w-full px-2.5 py-1.5 text-left text-slate-600 hover:text-slate-900 hover:bg-slate-50 flex items-center gap-1.5 transition text-[11px] border-t border-slate-100 mt-0.5 pt-1"
                                              >
                                                <Flag className="w-3 h-3" />
                                                <span>Report</span>
                                              </button>
                                            </>
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                </div>

                                {/* Inline Comment Editing or Standard Text */}
                                {editingCommentId === c.id ? (
                                  <div className="space-y-1.5 mt-1.5" onClick={(e) => e.stopPropagation()}>
                                    <textarea
                                      id={`edit-comment-input-${c.id}`}
                                      value={editingCommentText}
                                      onChange={(e) => setEditingCommentText(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' && !e.shiftKey) {
                                          e.preventDefault();
                                          handleSaveCommentEdit(post.id, c.id);
                                        }
                                        if (e.key === 'Escape') {
                                          setEditingCommentId(null);
                                        }
                                      }}
                                      rows={2}
                                      className="w-full bg-white border border-purple-500 rounded-xl p-2 text-xs text-slate-900 focus:outline-none resize-none shadow-inner"
                                      autoFocus
                                    />
                                    <div className="flex items-center justify-end gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() => setEditingCommentId(null)}
                                        className="px-2.5 py-1 text-[10px] font-semibold text-slate-500 hover:text-slate-800 rounded-lg transition"
                                      >
                                        Cancel
                                      </button>
                                      <button
                                        type="button"
                                        id={`save-comment-btn-${c.id}`}
                                        onClick={() => handleSaveCommentEdit(post.id, c.id)}
                                        className="px-3 py-1 bg-purple-600 hover:bg-purple-500 text-white font-bold text-[10px] rounded-lg shadow-sm transition"
                                      >
                                        Save
                                      </button>
                                    </div>
                                  </div>
                                ) : (
                                  <p className="text-slate-800 text-xs leading-relaxed">{c.text}</p>
                                )}

                                {/* Creator Action: ✨ Quick AI Reply Trigger */}
                                <div className="mt-2 pt-1 border-t border-slate-200/80 flex items-center justify-between">
                                  <button
                                    type="button"
                                    onClick={() => handleFetchQuickAIReply(c, post)}
                                    disabled={isLoadingReplies}
                                    className="text-[10px] font-bold text-teal-700 hover:text-teal-800 flex items-center gap-1 transition"
                                  >
                                    <Sparkles className="w-3 h-3 text-teal-600" />
                                    <span>
                                      {isLoadingReplies ? 'Generating smart replies...' : '✨ Quick AI Reply'}
                                    </span>
                                  </button>
                                </div>
                              </div>
                            </div>

                            {/* Quick AI Replies suggestions row */}
                            {quickReplies && quickReplies.length > 0 && (
                              <div className="pl-9 space-y-1 animate-fadeIn">
                                <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider block">
                                  Tap to reply:
                                </span>
                                <div className="flex flex-wrap gap-1.5">
                                  {quickReplies.map((reply, rIdx) => (
                                    <button
                                      key={rIdx}
                                      type="button"
                                      onClick={() => handleAddTextComment(post.id, reply)}
                                      className="px-2.5 py-1 bg-purple-50 hover:bg-purple-100 border border-purple-200 text-purple-800 rounded-xl text-[11px] font-medium transition text-left"
                                    >
                                      {reply}
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
            </ContentTelemetryObserver>
          );
        })}
      </div>

      {isShareModalOpen && (
        <Suspense fallback={null}>
          <SocialShareModal
            isOpen={isShareModalOpen}
            onClose={() => {
              setIsShareModalOpen(false);
              setActiveSharePayload(null);
              setSharingPostId(null);
            }}
            payload={activeSharePayload}
            canShare={(() => {
              if (!sharingPostId) return true;
              const target = posts.find((p) => p.id === sharingPostId);
              if (!target) return false;
              const ctx = resolvePostPrivacyContext(target);
              return canSharePost({ visibility: target.visibility, authorProfilePrivacy: ctx.authorProfilePrivacy });
            })()}
            onSharePerformed={() => {
              if (sharingPostId) {
                const updated = incrementPostShares(sharingPostId);
                onUpdatePosts(updated);
              }
            }}
          />
        </Suspense>
      )}

      {/* Edit Post Modal */}
      {editingPost && (
        <Suspense fallback={null}>
          <EditPostModal
            isOpen={!!editingPost}
            post={editingPost}
            onClose={() => setEditingPost(null)}
            onSave={handleSavePostEdit}
          />
        </Suspense>
      )}

      {/* Confirmation Dialog for Delete Post/Comment */}
      {confirmModal && (
        <Suspense fallback={null}>
          <ConfirmActionModal
            isOpen={confirmModal.isOpen}
            title={confirmModal.title}
            message={confirmModal.message}
            confirmLabel="Delete Permanently"
            isDestructive={true}
            onConfirm={confirmModal.onConfirm}
            onClose={() => setConfirmModal(null)}
          />
        </Suspense>
      )}

      {/* Audio License Information Modal */}
      {inspectingAudioTrack && (
        <Suspense fallback={null}>
          <AudioLicenseInfoModal
            isOpen={Boolean(inspectingAudioTrack)}
            track={inspectingAudioTrack}
            onClose={() => setInspectingAudioTrack(null)}
            onSelectTrack={onUseMusic}
            onSelectTrackForPost={onUseMusicForPost}
          />
        </Suspense>
      )}

      {/* Unified Content Analytics Modal */}
      {inspectingAnalyticsPost && (
        <Suspense fallback={null}>
          <ContentAnalyticsModal
            isOpen={Boolean(inspectingAnalyticsPost)}
            onClose={() => setInspectingAnalyticsPost(null)}
            content={postToContentDescriptor(inspectingAnalyticsPost)}
          />
        </Suspense>
      )}

      {/* Post & Creator Details Modal */}
      <PostDetailsModal
        isOpen={Boolean(inspectingDetailsPost)}
        details={inspectingDetailsPost}
        onClose={() => setInspectingDetailsPost(null)}
        onViewProfile={onViewProfile}
      />

      {/* Floating Action Toast Notification */}
      {toastMessage && (
        <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-50 bg-gray-900/95 border border-purple-500/50 text-white text-xs px-4 py-2.5 rounded-2xl shadow-2xl backdrop-blur-md flex items-center gap-2 animate-fadeIn">
          <CheckCircle2 className="w-4 h-4 text-teal-400" />
          <span>{toastMessage}</span>
        </div>
      )}
    </div>
  );
};

export default CommunityFeed;
