import React, { useState, useRef, useEffect } from 'react';
import {
  X,
  Phone,
  Mail,
  User,
  ShieldCheck,
  Smartphone,
  LogIn,
  Camera,
  AtSign,
  AlertCircle,
  Loader2,
  Lock,
  UserPlus,
  CheckCircle2,
  Send,
  KeyRound,
  ArrowLeft,
  Eye,
  EyeOff,
} from 'lucide-react';
import { AuthUser } from '../services/authService';
import { useAuth } from '../context/AuthContext';
import { compressImageDataUrl } from '../utils/storageUtils';
import BrandTitle from './BrandTitle';

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAuthSuccess?: (user: AuthUser) => void;
  initialMode?: 'signin' | 'signup';
}

const AVATAR_PRESETS = [
  'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=200&auto=format&fit=crop&q=80',
  'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=200&auto=format&fit=crop&q=80',
  'https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=200&auto=format&fit=crop&q=80',
  'https://images.unsplash.com/photo-1539571696357-5a69c17a67c6?w=200&auto=format&fit=crop&q=80',
  'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=200&auto=format&fit=crop&q=80',
];

export const AuthModal: React.FC<AuthModalProps> = ({
  isOpen,
  onClose,
  onAuthSuccess,
  initialMode = 'signin',
}) => {
  const {
    user,
    isAuthenticated,
    isPasswordRecovery,
    dismissPasswordRecovery,
    saveProfileAndEnter,
    signInUser,
    signInWithGoogle,
    isSupabaseConnected,
    resendConfirmation,
    sendPasswordReset,
    completePasswordRecovery,
    requestPhoneOtp,
    verifyPhoneOtp,
  } = useAuth();

  const [authMode, setAuthMode] = useState<'signin' | 'signup'>(initialMode);
  const [authView, setAuthView] = useState<'main' | 'forgot'>('main');
  const [authMethod, setAuthMethod] = useState<'phone' | 'gmail'>('gmail');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [phoneCountryCode, setPhoneCountryCode] = useState('+1');
  const [phoneOtpStep, setPhoneOtpStep] = useState<'request' | 'verify'>('request');
  const [phoneOtpCode, setPhoneOtpCode] = useState('');
  const [phoneOtpTarget, setPhoneOtpTarget] = useState('');
  const [fullName, setFullName] = useState('');
  const [customUsername, setCustomUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [recoveryPassword, setRecoveryPassword] = useState('');
  const [recoveryConfirmPassword, setRecoveryConfirmPassword] = useState('');
  const [resetEmail, setResetEmail] = useState('');
  const [resetSent, setResetSent] = useState(false);
  const [selectedAvatar, setSelectedAvatar] = useState<string>(AVATAR_PRESETS[0]);
  const [gmailEmail, setGmailEmail] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isGoogleLoading, setIsGoogleLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [pendingConfirmation, setPendingConfirmation] = useState<{ email: string; message: string } | null>(null);
  const [isResending, setIsResending] = useState(false);
  const [resendSuccess, setResendSuccess] = useState(false);
  const [resendError, setResendError] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // If user is ALREADY AUTHENTICATED (and not completing password recovery), bypass modal
  useEffect(() => {
    if (isOpen && isAuthenticated && !isPasswordRecovery) {
      onAuthSuccess?.(user);
      onClose();
    }
  }, [isOpen, isAuthenticated, isPasswordRecovery, user, onAuthSuccess, onClose]);

  // Reset transient modal state when opened
  useEffect(() => {
    if (isOpen) {
      setAuthMode(initialMode);
      setAuthView('main');
      setErrorMsg('');
      setPendingConfirmation(null);
      setResendSuccess(false);
      setResendError('');
      setResetSent(false);
      setPhoneOtpStep('request');
      setPhoneOtpCode('');
      setPassword('');
      setRecoveryPassword('');
      setRecoveryConfirmPassword('');
    }
  }, [isOpen, initialMode]);

  const handleCloseModal = () => {
    setPassword('');
    setRecoveryPassword('');
    setRecoveryConfirmPassword('');
    setPhoneOtpCode('');
    if (isPasswordRecovery) {
      dismissPasswordRecovery();
    }
    onClose();
  };

  const handleResend = async () => {
    if (!pendingConfirmation?.email || isResending) return;
    setIsResending(true);
    setResendError('');
    try {
      const res = await resendConfirmation(pendingConfirmation.email);
      setIsResending(false);
      if (res.success) {
        setResendSuccess(true);
      } else {
        setResendError(res.error || 'Failed to resend confirmation link.');
      }
    } catch (e: any) {
      setIsResending(false);
      setResendError(e?.message || 'Failed to resend confirmation link.');
    }
  };

  if (!isOpen || (isAuthenticated && !isPasswordRecovery)) return null;

  const handleAvatarFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const reader = new FileReader();
      reader.onload = async () => {
        const raw = reader.result as string;
        const compressed = await compressImageDataUrl(raw, 250, 250, 0.75);
        setSelectedAvatar(compressed);
      };
      reader.readAsDataURL(file);
    } catch (err) {
      console.warn('Failed to load avatar:', err);
    }
  };

  const handlePasswordResetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    const targetEmail = (resetEmail || gmailEmail).trim();
    if (!targetEmail || !targetEmail.includes('@')) {
      setErrorMsg('Please enter a valid email address.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await sendPasswordReset(targetEmail);
      setIsSubmitting(false);
      if (!res.success) {
        setErrorMsg(res.error || 'Unable to send password reset email.');
        return;
      }
      setResetEmail(targetEmail);
      setResetSent(true);
    } catch (err: any) {
      setIsSubmitting(false);
      setErrorMsg(err?.message || 'Unable to send password reset email.');
    }
  };

  const handleRecoveryUpdateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    if (!recoveryPassword.trim() || recoveryPassword.length < 6) {
      setErrorMsg('Please enter a new password of at least 6 characters.');
      return;
    }
    if (recoveryPassword !== recoveryConfirmPassword) {
      setErrorMsg('Passwords do not match.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await completePasswordRecovery(recoveryPassword);
      setIsSubmitting(false);
      if (!res.success) {
        setErrorMsg(res.error || 'Failed to update password.');
        return;
      }
      setRecoveryPassword('');
      setRecoveryConfirmPassword('');
      onAuthSuccess?.(user);
      onClose();
    } catch (err: any) {
      setIsSubmitting(false);
      setErrorMsg(err?.message || 'Failed to update password.');
    }
  };

  const handlePhoneOtpAction = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    if (!phoneNumber.trim() || phoneNumber.trim().length < 6) {
      setErrorMsg('Please enter a valid mobile phone number.');
      return;
    }
    if (authMode === 'signup' && !fullName.trim()) {
      setErrorMsg('Please enter your full name or creator display name.');
      return;
    }

    const formattedPhone = `${phoneCountryCode}${phoneNumber.trim().replace(/[^\d]/g, '')}`;
    setIsSubmitting(true);

    try {
      if (phoneOtpStep === 'request') {
        const res = await requestPhoneOtp({
          phone: formattedPhone,
          isSignUp: authMode === 'signup',
          fullName: fullName.trim() || undefined,
          username: customUsername.trim() || undefined,
          avatar: selectedAvatar,
        });
        setIsSubmitting(false);
        if (!res.success) {
          setErrorMsg(res.error || 'Failed to send SMS verification code.');
          return;
        }
        setPhoneOtpTarget(formattedPhone);
        setPhoneOtpStep('verify');
        setPhoneOtpCode('');
        return;
      }

      if (!phoneOtpCode.trim() || phoneOtpCode.trim().length < 4) {
        setIsSubmitting(false);
        setErrorMsg('Please enter the verification code sent to your phone.');
        return;
      }

      const verifyRes = await verifyPhoneOtp({
        phone: phoneOtpTarget || formattedPhone,
        token: phoneOtpCode.trim(),
        fullName: fullName.trim() || undefined,
        username: customUsername.trim() || undefined,
        avatar: selectedAvatar,
      });

      setIsSubmitting(false);
      if (verifyRes.error) {
        setErrorMsg(verifyRes.error);
        return;
      }

      setPhoneOtpCode('');
      onAuthSuccess?.(verifyRes.user);
      onClose();
    } catch (err: any) {
      setIsSubmitting(false);
      setErrorMsg(err?.message || 'Phone verification failed.');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    if (authMethod === 'phone') {
      return handlePhoneOtpAction(e);
    }

    e.preventDefault();
    setErrorMsg('');

    if (!gmailEmail.trim() || !gmailEmail.includes('@')) {
      setErrorMsg('Please enter a valid email address.');
      return;
    }
    if (!password.trim()) {
      setErrorMsg('Please enter your account password.');
      return;
    }
    if (authMode === 'signup' && password.length < 6) {
      setErrorMsg('Password must be at least 6 characters.');
      return;
    }

    const identifier = gmailEmail.trim();
    setIsSubmitting(true);

    try {
      if (authMode === 'signin') {
        const result = await signInUser({
          authMethod: 'gmail',
          identifier,
          password,
        });

        setIsSubmitting(false);
        if (result.error) {
          setErrorMsg(result.error);
          return;
        }

        setPassword('');
        onAuthSuccess?.(result.user);
        onClose();
      } else {
        if (!fullName.trim()) {
          setIsSubmitting(false);
          setErrorMsg('Please enter your full name or creator display name.');
          return;
        }

        const result = await saveProfileAndEnter({
          authMethod: 'gmail',
          identifier,
          fullName: fullName.trim(),
          username: customUsername.trim() || undefined,
          avatar: selectedAvatar,
          password,
        });

        setIsSubmitting(false);
        if (result.error) {
          setErrorMsg(result.error);
          return;
        }

        setPassword('');
        if (result.isPendingConfirmation) {
          setPendingConfirmation({
            email: result.email || identifier,
            message:
              result.message ||
              `Account created for ${result.email || identifier}! Please check your email inbox to confirm registration.`,
          });
          return;
        }

        onAuthSuccess?.(result.user);
        onClose();
      }
    } catch (err: any) {
      setIsSubmitting(false);
      setErrorMsg(err?.message || 'Authentication failed. Please check network connection.');
    }
  };

  const handleGoogleSignIn = async () => {
    setErrorMsg('');
    setIsGoogleLoading(true);
    try {
      const result = await signInWithGoogle({
        email: gmailEmail.trim() || undefined,
        fullName: fullName.trim() || undefined,
        avatar: selectedAvatar,
      });
      setIsGoogleLoading(false);
      if (result.error) {
        setErrorMsg(result.error);
        return;
      }
      if (result.user) {
        onAuthSuccess?.(result.user);
        onClose();
      }
    } catch (err: any) {
      setIsGoogleLoading(false);
      setErrorMsg(err?.message || 'Failed to initialize Google sign in.');
    }
  };

  return (
    <div
      onClick={handleCloseModal}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-fadeIn"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-white border border-purple-200 rounded-3xl max-w-md w-full p-6 shadow-2xl relative overflow-hidden max-h-[90vh] overflow-y-auto text-slate-900"
      >
        {/* Glow Top Accent */}
        <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-purple-500 via-teal-400 to-pink-500" />

        {/* Modal Header */}
        <div className="flex items-center justify-between pb-4 border-b border-slate-100 mb-4">
          <div className="flex items-center gap-3">
            <img
              src="/logo.png"
              alt="Metfa Social"
              width={40}
              height={40}
              style={{ width: 40, height: 40, minWidth: 40, minHeight: 40, maxWidth: 40, maxHeight: 40 }}
              className="w-10 h-10 min-w-[40px] max-w-[40px] min-h-[40px] max-h-[40px] rounded-2xl shadow-md object-cover block shrink-0 pointer-events-none"
              onError={(e) => {
                (e.currentTarget as HTMLImageElement).src = '/metfa-emblem.png';
              }}
            />
            <div>
              <div className="flex items-center gap-1.5 select-none">
                <span className="text-base font-bold text-slate-900">
                  {isPasswordRecovery
                    ? 'Set Password for'
                    : authView === 'forgot'
                    ? 'Recover'
                    : authMode === 'signin'
                    ? 'Sign In to'
                    : 'Join'}
                </span>
                <BrandTitle service="Social" size="base" asHeading={true} />
              </div>
              <p className="text-xs text-slate-500 font-medium">
                {isPasswordRecovery
                  ? 'Complete your verified password recovery'
                  : authView === 'forgot'
                  ? 'Receive a verified link to set or reset your password'
                  : authMode === 'signin'
                  ? 'Access your existing profile, posts, and messages'
                  : 'Single Account for AI Studio & Social Media'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleCloseModal}
            className="p-2 rounded-full bg-slate-100 text-slate-500 hover:text-slate-900 hover:bg-slate-200 transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Password Recovery Screen (after clicking Supabase reset link) */}
        {isPasswordRecovery ? (
          <form onSubmit={handleRecoveryUpdateSubmit} className="space-y-3.5 animate-fadeIn">
            <div className="p-3 rounded-xl bg-teal-50 border border-teal-200 text-teal-800 text-xs leading-relaxed">
              Your recovery link was verified. Choose a new password (minimum 6 characters) to secure your account.
            </div>

            {errorMsg && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-500 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}

            <div>
              <label className="text-xs font-bold text-slate-700 block mb-1">New Password</label>
              <div className="relative">
                <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="password"
                  required
                  minLength={6}
                  autoComplete="new-password"
                  value={recoveryPassword}
                  onChange={(e) => setRecoveryPassword(e.target.value)}
                  placeholder="Enter new password (min 6 characters)"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-purple-500 focus:bg-white font-medium"
                />
              </div>
            </div>

            <div>
              <label className="text-xs font-bold text-slate-700 block mb-1">Confirm New Password</label>
              <div className="relative">
                <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="password"
                  required
                  minLength={6}
                  autoComplete="new-password"
                  value={recoveryConfirmPassword}
                  onChange={(e) => setRecoveryConfirmPassword(e.target.value)}
                  placeholder="Re-enter new password"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-purple-500 focus:bg-white font-medium"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={isSubmitting}
              className="w-full py-2.5 bg-gradient-to-r from-purple-600 via-purple-500 to-teal-500 hover:from-purple-500 hover:to-teal-400 text-white text-xs font-bold rounded-2xl shadow-lg flex items-center justify-center gap-2 transition cursor-pointer disabled:opacity-50"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Updating Password...</span>
                </>
              ) : (
                <>
                  <KeyRound className="w-4 h-4" />
                  <span>Save New Password</span>
                </>
              )}
            </button>
          </form>
        ) : pendingConfirmation ? (
          /* Verification Pending Screen */
          <div className="py-4 px-1 text-center flex flex-col items-center animate-fadeIn">
            <div className="w-16 h-16 rounded-2xl bg-teal-50 border border-teal-200 flex items-center justify-center text-teal-600 mb-4 shadow-sm">
              <Mail className="w-8 h-8" />
            </div>
            <h3 className="text-lg font-bold text-slate-900 mb-1">Check Your Email</h3>
            <p className="text-xs text-slate-600 max-w-sm mb-4 leading-relaxed">
              An activation email was sent to <span className="font-bold text-slate-900">{pendingConfirmation.email}</span>. Please click the confirmation link in the email to activate your account.
            </p>
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 text-xs text-slate-600 mb-5 text-left w-full space-y-2">
              <div className="flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0 mt-0.5" />
                <span>Open your inbox (or spam/junk folder) and click <strong>Confirm your email</strong>.</span>
              </div>
              <div className="flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0 mt-0.5" />
                <span>After confirming, return here to sign in with your email and password.</span>
              </div>
            </div>

            <div className="w-full flex flex-col gap-2 mb-2">
              <button
                type="button"
                onClick={handleResend}
                disabled={isResending || resendSuccess}
                className="w-full py-2.5 px-4 rounded-xl text-xs font-semibold bg-slate-100 text-slate-700 hover:bg-slate-200 transition disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
              >
                {isResending ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Resending confirmation email...</span>
                  </>
                ) : resendSuccess ? (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5 text-teal-600" />
                    <span>Confirmation email resent!</span>
                  </>
                ) : (
                  <>
                    <Send className="w-3.5 h-3.5" />
                    <span>Resend Confirmation Email</span>
                  </>
                )}
              </button>

              {resendError && (
                <p className="text-xs text-rose-500 font-medium">{resendError}</p>
              )}

              <button
                type="button"
                onClick={() => {
                  setPendingConfirmation(null);
                  setAuthMode('signin');
                  setErrorMsg('');
                }}
                className="w-full py-2.5 px-4 rounded-xl text-xs font-bold bg-purple-600 text-white hover:bg-purple-700 transition flex items-center justify-center gap-2 shadow-md shadow-purple-500/20 cursor-pointer"
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>Go to Sign In</span>
              </button>
            </div>
          </div>
        ) : authView === 'forgot' ? (
          /* Forgot Password / Legacy Account Recovery Screen */
          <div className="space-y-4 animate-fadeIn">
            <button
              type="button"
              onClick={() => {
                setAuthView('main');
                setResetSent(false);
                setErrorMsg('');
              }}
              className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 hover:text-slate-900 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Sign In</span>
            </button>

            {resetSent ? (
              <div className="p-4 rounded-2xl bg-teal-50 border border-teal-200 text-center space-y-2">
                <CheckCircle2 className="w-8 h-8 text-teal-600 mx-auto" />
                <h3 className="text-sm font-bold text-slate-900">Recovery Link Sent</h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  If an account exists for <span className="font-bold text-slate-900">{resetEmail}</span>, we sent a verified password recovery email. Open the link in that email to set a new password.
                </p>
              </div>
            ) : (
              <form onSubmit={handlePasswordResetSubmit} className="space-y-3.5">
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-600 leading-relaxed">
                  Enter your account email to receive a verified password reset link. Existing accounts previously created without a password can also use this flow to set a password securely.
                </div>

                {errorMsg && (
                  <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 text-rose-500 mt-0.5" />
                    <span>{errorMsg}</span>
                  </div>
                )}

                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Email Address
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="email"
                      required
                      value={resetEmail || gmailEmail}
                      onChange={(e) => setResetEmail(e.target.value)}
                      placeholder="yourname@gmail.com"
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-purple-500 focus:bg-white font-medium"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="w-full py-2.5 bg-gradient-to-r from-purple-600 via-purple-500 to-teal-500 hover:from-purple-500 hover:to-teal-400 text-white text-xs font-bold rounded-2xl shadow-lg flex items-center justify-center gap-2 transition cursor-pointer disabled:opacity-50"
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Sending Recovery Email...</span>
                    </>
                  ) : (
                    <>
                      <Send className="w-4 h-4" />
                      <span>Send Password Reset Link</span>
                    </>
                  )}
                </button>
              </form>
            )}
          </div>
        ) : (
          <>
            {/* Mode Switcher: Sign In vs Sign Up */}
            <div className="grid grid-cols-2 gap-2 bg-slate-100 p-1.5 rounded-2xl border border-slate-200 mb-4">
              <button
                type="button"
                id="auth-tab-signin"
                onClick={() => {
                  setAuthMode('signin');
                  setErrorMsg('');
                  setPhoneOtpStep('request');
                  setPhoneOtpCode('');
                }}
                className={`py-2 px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer ${
                  authMode === 'signin'
                    ? 'bg-purple-600 text-white shadow-md'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>Sign In (Existing User)</span>
              </button>

              <button
                type="button"
                id="auth-tab-signup"
                onClick={() => {
                  setAuthMode('signup');
                  setErrorMsg('');
                  setPhoneOtpStep('request');
                  setPhoneOtpCode('');
                }}
                className={`py-2 px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer ${
                  authMode === 'signup'
                    ? 'bg-purple-600 text-white shadow-md'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>Sign Up (New User)</span>
              </button>
            </div>

            {/* Avatar Picker / Upload (Sign Up Only) */}
            {authMode === 'signup' && (
              <div className="flex items-center gap-3 p-3 bg-slate-50 rounded-2xl border border-slate-200 mb-4 animate-fadeIn">
                <div className="relative shrink-0 group cursor-pointer" onClick={() => fileInputRef.current?.click()}>
                  <img
                    src={selectedAvatar}
                    alt="Avatar Preview"
                    className="w-14 h-14 rounded-2xl object-cover border-2 border-purple-500/50 shadow-md"
                  />
                  <div className="absolute inset-0 bg-black/50 rounded-2xl opacity-0 group-hover:opacity-100 flex items-center justify-center transition">
                    <Camera className="w-4 h-4 text-white" />
                  </div>
                  <input
                    type="file"
                    ref={fileInputRef}
                    onChange={handleAvatarFile}
                    accept="image/*"
                    className="hidden"
                  />
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-bold text-slate-800">Profile Photo</span>
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="text-[11px] font-bold text-purple-600 hover:text-purple-700 transition cursor-pointer"
                    >
                      Upload Photo
                    </button>
                  </div>
                  <div className="flex items-center gap-1.5 overflow-x-auto py-1">
                    {AVATAR_PRESETS.map((preset, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => setSelectedAvatar(preset)}
                        className={`w-7 h-7 rounded-xl overflow-hidden border transition shrink-0 ${
                          selectedAvatar === preset ? 'border-teal-500 ring-2 ring-teal-400/40' : 'border-slate-200 opacity-60 hover:opacity-100'
                        }`}
                      >
                        <img src={preset} alt={`Preset ${idx + 1}`} className="w-full h-full object-cover" />
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Method Switcher: Gmail vs Mobile Phone */}
            <div className="grid grid-cols-2 gap-2 bg-slate-100 p-1.5 rounded-2xl border border-slate-200 mb-4">
              <button
                type="button"
                onClick={() => {
                  setAuthMethod('gmail');
                  setErrorMsg('');
                }}
                className={`py-2 px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer ${
                  authMethod === 'gmail'
                    ? 'bg-purple-600 text-white shadow-md'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Mail className="w-3.5 h-3.5" />
                <span>Gmail / Email</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setAuthMethod('phone');
                  setErrorMsg('');
                }}
                className={`py-2 px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer ${
                  authMethod === 'phone'
                    ? 'bg-purple-600 text-white shadow-md'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>Mobile Phone</span>
              </button>
            </div>

            {/* Form Body */}
            <form onSubmit={handleSubmit} className="space-y-3.5">
              {errorMsg && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 text-rose-500 mt-0.5" />
                  <span>{errorMsg}</span>
                </div>
              )}

              {/* Full Name & Username for Sign Up only */}
              {authMode === 'signup' && (
                <>
                  <div className="animate-fadeIn">
                    <label className="text-xs font-bold text-slate-700 block mb-1">
                      Full Name / Display Name
                    </label>
                    <div className="relative">
                      <User className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        required
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        placeholder="e.g. Elena Rostova or Sophia Chen"
                        className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-purple-500 focus:bg-white font-medium"
                      />
                    </div>
                  </div>

                  <div className="animate-fadeIn">
                    <label className="text-xs font-bold text-slate-700 block mb-1">
                      Custom Username (Optional)
                    </label>
                    <div className="relative">
                      <AtSign className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={customUsername}
                        onChange={(e) => setCustomUsername(e.target.value.replace(/[^a-zA-Z0-9._]/g, ''))}
                        placeholder="e.g. elena_ai or alex.creative"
                        className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-purple-500 focus:bg-white font-medium"
                      />
                    </div>
                  </div>
                </>
              )}

              {authMethod === 'phone' ? (
                <>
                  <div>
                    <label className="text-xs font-bold text-slate-700 block mb-1 flex items-center justify-between">
                      <span>Mobile Phone Number</span>
                      <span className="text-[10px] text-slate-500 font-normal">SMS OTP verification</span>
                    </label>
                    <div className="flex gap-2">
                      <select
                        value={phoneCountryCode}
                        disabled={phoneOtpStep === 'verify'}
                        onChange={(e) => setPhoneCountryCode(e.target.value)}
                        className="bg-slate-50 border border-slate-200 rounded-xl px-2 py-2 text-xs text-slate-900 focus:outline-none focus:border-purple-500 font-medium disabled:opacity-60"
                      >
                        <option value="+1">🇺🇸 +1</option>
                        <option value="+880">🇧🇩 +880</option>
                        <option value="+44">🇬🇧 +44</option>
                        <option value="+91">🇮🇳 +91</option>
                        <option value="+81">🇯🇵 +81</option>
                        <option value="+49">🇩🇪 +49</option>
                        <option value="+33">🇫🇷 +33</option>
                        <option value="+971">🇦🇪 +971</option>
                        <option value="+86">🇨🇳 +86</option>
                      </select>

                      <div className="relative flex-1">
                        <Phone className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                        <input
                          type="tel"
                          required
                          disabled={phoneOtpStep === 'verify'}
                          value={phoneNumber}
                          onChange={(e) => setPhoneNumber(e.target.value)}
                          placeholder="1712 345678"
                          className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-purple-500 focus:bg-white font-medium disabled:opacity-60"
                        />
                      </div>
                    </div>
                  </div>

                  {phoneOtpStep === 'verify' && (
                    <div className="animate-fadeIn space-y-2">
                      <div className="flex items-center justify-between">
                        <label className="text-xs font-bold text-slate-700">Verification Code (OTP)</label>
                        <button
                          type="button"
                          onClick={() => {
                            setPhoneOtpStep('request');
                            setPhoneOtpCode('');
                            setErrorMsg('');
                          }}
                          className="text-[11px] font-semibold text-purple-600 hover:text-purple-700 cursor-pointer"
                        >
                          Change number
                        </button>
                      </div>
                      <div className="relative">
                        <KeyRound className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          required
                          maxLength={8}
                          value={phoneOtpCode}
                          onChange={(e) => setPhoneOtpCode(e.target.value.replace(/[^\d]/g, ''))}
                          placeholder="Enter 6-digit SMS code"
                          className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-purple-500 focus:bg-white font-medium tracking-widest"
                        />
                      </div>
                      <p className="text-[11px] text-slate-500">
                        Code sent to <span className="font-semibold text-slate-700">{phoneOtpTarget}</span>.
                      </p>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div>
                    <label className="text-xs font-bold text-slate-700 block mb-1">
                      Email Address
                    </label>
                    <div className="relative">
                      <Mail className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="email"
                        required
                        value={gmailEmail}
                        onChange={(e) => setGmailEmail(e.target.value)}
                        placeholder="yourname@gmail.com"
                        className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-purple-500 focus:bg-white font-medium"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="text-xs font-bold text-slate-700 block mb-1 flex items-center justify-between">
                      <span>Account Password</span>
                      <span className="text-[10px] text-slate-500 font-normal">
                        {authMode === 'signup' ? 'Required (min 6 characters)' : 'Required'}
                      </span>
                    </label>
                    <div className="relative">
                      <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        type={showPassword ? 'text' : 'password'}
                        required
                        minLength={authMode === 'signup' ? 6 : 1}
                        autoComplete={authMode === 'signup' ? 'new-password' : 'current-password'}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={
                          authMode === 'signin'
                            ? 'Enter your account password'
                            : 'Create a strong password (min 6 characters)'
                        }
                        className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-9 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-purple-500 focus:bg-white font-medium"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((prev) => !prev)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                      >
                        {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                      </button>
                    </div>

                    {authMode === 'signin' && (
                      <div className="flex items-center justify-between mt-1.5">
                        <span className="text-[10px] text-slate-500">
                          Older account without a password?
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setResetEmail(gmailEmail.trim());
                            setResetSent(false);
                            setErrorMsg('');
                            setAuthView('forgot');
                          }}
                          className="text-[11px] font-bold text-purple-600 hover:text-purple-700 cursor-pointer"
                        >
                          Forgot / Set Password?
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}

              {/* Submit Button */}
              <button
                type="submit"
                disabled={isSubmitting || isGoogleLoading}
                className="w-full py-2.5 bg-gradient-to-r from-purple-600 via-purple-500 to-teal-500 hover:from-purple-500 hover:to-teal-400 text-white text-xs font-bold rounded-2xl shadow-lg flex items-center justify-center gap-2 transition active:scale-98 cursor-pointer mt-2 disabled:opacity-50"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>
                      {authMethod === 'phone'
                        ? phoneOtpStep === 'request'
                          ? 'Sending Verification Code...'
                          : 'Verifying Code...'
                        : authMode === 'signin'
                        ? 'Signing in to METFA Social...'
                        : 'Creating Account & Entering METFA Social...'}
                    </span>
                  </>
                ) : (
                  <>
                    {authMethod === 'phone' ? (
                      <>
                        <KeyRound className="w-4 h-4" />
                        <span>
                          {phoneOtpStep === 'request'
                            ? 'Send SMS Verification Code'
                            : authMode === 'signin'
                            ? 'Verify Code & Sign In'
                            : 'Verify Code & Create Account'}
                        </span>
                      </>
                    ) : (
                      <>
                        {authMode === 'signin' ? <LogIn className="w-4 h-4" /> : <UserPlus className="w-4 h-4" />}
                        <span>
                          {authMode === 'signin' ? 'Sign In to Account' : 'Create Account & Enter METFA Social'}
                        </span>
                      </>
                    )}
                  </>
                )}
              </button>

              {/* Switch Mode Prompt */}
              <div className="text-center pt-1">
                {authMode === 'signin' ? (
                  <p className="text-xs text-slate-600">
                    New to METFA Social?{' '}
                    <button
                      type="button"
                      onClick={() => {
                        setAuthMode('signup');
                        setErrorMsg('');
                        setPhoneOtpStep('request');
                        setPhoneOtpCode('');
                      }}
                      className="font-bold text-purple-600 hover:text-purple-700 underline cursor-pointer"
                    >
                      Create an Account (Sign Up)
                    </button>
                  </p>
                ) : (
                  <p className="text-xs text-slate-600">
                    Already have a METFA Social account?{' '}
                    <button
                      type="button"
                      onClick={() => {
                        setAuthMode('signin');
                        setErrorMsg('');
                        setPhoneOtpStep('request');
                        setPhoneOtpCode('');
                      }}
                      className="font-bold text-purple-600 hover:text-purple-700 underline cursor-pointer"
                    >
                      Sign In / Log In
                    </button>
                  </p>
                )}
              </div>

              {/* Google OAuth Section */}
              <div className="relative my-3">
                <div className="absolute inset-0 flex items-center">
                  <div className="w-full border-t border-slate-200" />
                </div>
                <div className="relative flex justify-center text-[10px]">
                  <span className="bg-white px-2 text-slate-500 font-semibold">Or Continue With</span>
                </div>
              </div>

              <button
                type="button"
                onClick={handleGoogleSignIn}
                disabled={isGoogleLoading || isSubmitting}
                className="w-full py-2 bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-700 text-xs font-bold rounded-xl flex items-center justify-center gap-2 transition cursor-pointer disabled:opacity-50"
              >
                {isGoogleLoading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin text-purple-600" />
                    <span>Connecting with Google OAuth...</span>
                  </>
                ) : (
                  <>
                    <img
                      src="https://www.gstatic.com/images/branding/product/1x/gsa_512dp.png"
                      alt="Google"
                      className="w-4 h-4 object-contain"
                    />
                    <span>
                      {authMode === 'signin' ? 'Instant Sign in with Google' : 'Instant Sign up with Google'}
                    </span>
                  </>
                )}
              </button>
            </form>
          </>
        )}

        <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-center gap-2 text-[11px] text-slate-500">
          <ShieldCheck className="w-3.5 h-3.5 text-teal-600" />
          <span>{isSupabaseConnected ? 'Persistent Supabase Cloud Auth & Database' : 'Secure local creator profile'}</span>
        </div>
      </div>
    </div>
  );
};

export default AuthModal;
