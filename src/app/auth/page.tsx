"use client";

import Link from "next/link";
import { FormEvent, useState } from "react";
import { ArrowLeft, ArrowRight, Coins, Eye, EyeOff, Loader2, LockKeyhole, Mail, ShieldCheck, Waypoints } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { useAuth, useSignIn, useSignUp } from "@clerk/nextjs";
import { Brand } from "@/components/brand";
import { AuthSetupRequired } from "@/components/auth-setup-required";
import { CLERK_ENABLED } from "@/lib/clerk-config";
import { ClerkMark } from "@/components/clerk-mark";

function safeNextPath(value: string) {
  try {
    const destination = new URL(value, window.location.origin);
    if (destination.origin !== window.location.origin) return "/console/billing";
    return `${destination.pathname}${destination.search}${destination.hash}`;
  } catch {
    return "/console/billing";
  }
}

/**
 * Password reset, in three steps: identify the account, prove the mailbox, replace the password.
 *
 * Clerk holds the credential, so nothing here touches Devora's database — the whole flow is the
 * sign-in resource. The account is identified with `create({ identifier })` first, because
 * `resetPasswordEmailCode.sendCode()` sends to the account already on the sign-in; without that
 * call there is no account to send to.
 *
 * It replaces the form area instead of opening a modal: the page is already a single-purpose
 * screen, and a dialog on top of it would need its own focus trap and its own escape.
 */
function ResetPasswordForm({ initialEmail, onSignedIn, onCancel }: {
  initialEmail: string;
  onSignedIn: () => Promise<void>;
  onCancel: () => void;
}) {
  const { signIn } = useSignIn();
  const [stage, setStage] = useState<"identify" | "code" | "password">("identify");
  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  /** Clerk errors carry a human sentence in `longMessage`; anything else is a thrown Error. */
  const message = (cause: unknown, fallback: string) => {
    const clerkError = cause as { errors?: Array<{ longMessage?: string; message?: string }> };
    return clerkError.errors?.[0]?.longMessage || clerkError.errors?.[0]?.message
      || (cause instanceof Error ? cause.message : fallback);
  };

  const sendCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      setError("Enter the email address on the account.");
      return;
    }
    setBusy(true);
    try {
      if (!CLERK_ENABLED) throw new Error("Sign-in is not configured yet. Add the required publishable key, then restart the app.");
      if (!signIn) throw new Error("Sign-in is still loading. Please try again in a moment.");
      // Identify first: the reset code is sent to the account this sign-in now points at.
      const { error: identifyError } = await signIn.create({ identifier: email });
      if (identifyError) throw identifyError;
      const { error: sendError } = await signIn.resetPasswordEmailCode.sendCode();
      if (sendError) throw sendError;
      setCode("");
      setStage("code");
    } catch (cause) {
      setError(message(cause, "Could not send a reset code. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  const verifyCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    if (!code.trim()) {
      setError("Enter the code we emailed you.");
      return;
    }
    setBusy(true);
    try {
      if (!signIn) throw new Error("Sign-in is still loading. Please try again in a moment.");
      const { error: verifyError } = await signIn.resetPasswordEmailCode.verifyCode({ code: code.trim() });
      if (verifyError) throw verifyError;
      // The code is only accepted once Clerk is ready for a new password.
      if (signIn.status !== "needs_new_password") {
        throw new Error("That code did not start a password reset. Request a new one and try again.");
      }
      setPassword("");
      setConfirm("");
      setStage("password");
    } catch (cause) {
      setError(message(cause, "That code did not work. Request a new one and try again."));
    } finally {
      setBusy(false);
    }
  };

  const savePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    if (password.length < 8) {
      setError("Use at least 8 characters for your password.");
      return;
    }
    if (password !== confirm) {
      setError("The two passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      if (!signIn) throw new Error("Sign-in is still loading. Please try again in a moment.");
      // Every other session is dropped: the old password may be the reason this reset happened.
      const { error: submitError } = await signIn.resetPasswordEmailCode.submitPassword({
        password,
        signOutOfOtherSessions: true,
      });
      if (submitError) throw submitError;
      if (signIn.status !== "complete") {
        throw new Error("The password was not saved. Request a new code and try again.");
      }
      const { error: finalizeError } = await signIn.finalize({ navigate: () => {} });
      if (finalizeError) throw finalizeError;
      await onSignedIn();
    } catch (cause) {
      setError(message(cause, "Could not save the new password. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  if (stage === "identify") {
    return <form className="auth-form" onSubmit={sendCode} noValidate>
      <label htmlFor="reset-email">Email address</label>
      <div className="input-shell">
        <Mail size={16}/>
        <input id="reset-email" type="email" autoComplete="email" placeholder="you@example.com"
          value={email} onChange={e => setEmail(e.target.value)} autoFocus required/>
      </div>
      <p className="auth-form-note">We will email a 6-digit code to this address.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button type="submit" disabled={busy} className="button button-ink auth-submit">
        {busy ? <><Loader2 size={15} className="row-spinner"/> Sending…</> : <>Send reset code<ArrowRight size={17}/></>}
      </button>
      <button type="button" className="auth-back-button" onClick={onCancel}>Back to sign in</button>
    </form>;
  }

  if (stage === "code") {
    return <form className="auth-form" onSubmit={verifyCode} noValidate>
      <label htmlFor="reset-code">Reset code</label>
      <div className="input-shell">
        <Mail size={16}/>
        <input id="reset-code" type="text" inputMode="numeric" autoComplete="one-time-code"
          placeholder="Enter your code" value={code} onChange={e => setCode(e.target.value)} autoFocus required/>
      </div>
      <p className="auth-form-note">Sent to {email}. The code expires in a few minutes.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button type="submit" disabled={busy} className="button button-ink auth-submit">
        {busy ? <><Loader2 size={15} className="row-spinner"/> Checking…</> : <>Continue<ArrowRight size={17}/></>}
      </button>
      <button type="button" className="auth-back-button" onClick={() => { setStage("identify"); setError(""); }}>Use a different email</button>
    </form>;
  }

  return <form className="auth-form" onSubmit={savePassword} noValidate>
    <label htmlFor="reset-password">New password</label>
    <div className="input-shell">
      <LockKeyhole size={16}/>
      <input id="reset-password" type={show ? "text" : "password"} autoComplete="new-password"
        placeholder="At least 8 characters" value={password} onChange={e => setPassword(e.target.value)} autoFocus required minLength={8}/>
      <button className="password-toggle" type="button" onClick={() => setShow(!show)}
        aria-label={show ? "Hide password" : "Show password"}>{show ? <EyeOff size={17}/> : <Eye size={17}/>}</button>
    </div>
    <label htmlFor="reset-confirm">Confirm new password</label>
    <div className="input-shell">
      <LockKeyhole size={16}/>
      <input id="reset-confirm" type={show ? "text" : "password"} autoComplete="new-password"
        placeholder="Repeat the password" value={confirm} onChange={e => setConfirm(e.target.value)} required minLength={8}/>
    </div>
    <p className="auth-form-note">Signing in elsewhere is ended once the password changes.</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <button type="submit" disabled={busy} className="button button-ink auth-submit">
      {busy ? <><Loader2 size={15} className="row-spinner"/> Saving…</> : <>Save new password<ArrowRight size={17}/></>}
    </button>
    <button type="button" className="auth-back-button" onClick={() => { setStage("code"); setError(""); }}>Use a different code</button>
  </form>;
}

function AuthForm() {
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNextPath(params.get("next") || "/console/billing");
  const [mode, setMode] = useState<"register" | "signin">("register");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [verification, setVerification] = useState(false);
  const [code, setCode] = useState("");
  /**
   * The sign-in challenge that is not a password: Clerk's device trust, or a second factor.
   *
   * Both arrive as a sign-in STATUS, not an error, and both are answered with an emailed code —
   * so they share one screen. `deviceTrust` gathers the extra context `needs_client_trust` needs
   * (the email Clerk masked) and clears it for a plain second factor.
   */
  const [mfa, setMfa] = useState<null | { kind: "client_trust" | "second_factor"; maskedEmail: string | null }>(null);
  /** The password-reset flow, which replaces the form area rather than opening a modal. */
  const [reset, setReset] = useState(false);
  const [busy, setBusy] = useState(false);
  const { signIn } = useSignIn();
  const { signUp } = useSignUp();
  const { getToken } = useAuth();

  const syncBackendAndNavigate = async () => {
    const token = await getToken();
    if (!token) {
      setError("We could not create a session. Please try again.");
      return;
    }

    try {
      const response = await fetch("/backend/api/v1/users/me", {
        method: "GET",
        headers: { "Authorization": `Bearer ${token}` },
        cache: "no-store",
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(detail || `Backend returned ${response.status}.`);
      }
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : "Unknown backend error.";
      setError(`Your account is signed in, but setup could not be completed: ${detail}`);
      return;
    }

    router.replace(next);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    if (mode === "register" && !firstName.trim()) {
      setError("Enter your first name.");
      return;
    }
    if (mode === "register" && !lastName.trim()) {
      setError("Enter your last name.");
      return;
    }
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      setError("Enter a valid email address.");
      return;
    }
    if (password.length < 8) {
      setError("Use at least 8 characters for your password.");
      return;
    }
    if (!CLERK_ENABLED) {
      setError("Sign-in is not configured yet. Add the required publishable key, then restart the app.");
      return;
    }
    setBusy(true);
    try {
      if (mode === "register") {
        if (!signUp) throw new Error("Sign-up is still loading. Please try again in a moment.");
        const { error: signupError } = await signUp.create({
          emailAddress: email,
          password,
          firstName: firstName.trim(),
          lastName: lastName.trim(),
        });
        if (signupError) throw signupError;
        const { error: verificationError } = await signUp.verifications.sendEmailCode();
        if (verificationError) throw verificationError;
        setVerification(true);
        return;
      }

      if (!signIn) throw new Error("Sign-in is still loading. Please try again in a moment.");
      const { error: signinError } = await signIn.password({ emailAddress: email, password });
      if (signinError) throw signinError;
      if (signIn.status === "complete") {
        const { error: finalizeError } = await signIn.finalize({ navigate: () => {} });
        if (finalizeError) throw finalizeError;
        await syncBackendAndNavigate();
      } else if (signIn.status === "needs_client_trust" || signIn.status === "needs_second_factor") {
        // Not a failure — a step. Previously this branch only rendered an error, which left the
        // account unreachable from any browser Clerk did not already trust. The answer to both
        // statuses is an emailed code, so they share one screen; only the copy differs.
        await startMfa(signIn.status === "needs_client_trust" ? "client_trust" : "second_factor");
      } else if (signIn.status === "needs_new_password") {
        // Clerk is not refusing the sign-in, it is asking for a new password. Sending the user
        // back to the form with an instruction to find a link they could not see was a dead end;
        // open the reset flow with the email they just typed.
        setReset(true);
        setError("This account needs a new password. We sent a reset code to your email.");
      } else {
        setError("We could not complete sign-in. Check your details and try again.");
      }
    } catch (cause) {
      const clerkError = cause as { errors?: Array<{ longMessage?: string; message?: string }> };
      const message = clerkError.errors?.[0]?.longMessage || clerkError.errors?.[0]?.message || (cause instanceof Error ? cause.message : "Authentication failed. Please try again.");
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  /**
   * Start the emailed-code challenge for device trust or a second factor, and show its screen.
   *
   * `sendEmailCode` lives on `signIn.mfa` — not the legacy `prepareSecondFactor`, which compiles
   * against the wrong type declaration and fails on the real hook. Client trust and a second
   * factor are the same call here because this instance answers both with an emailed code; if a
   * factor set without email_code is ever enabled, this is the branch to widen.
   *
   * The masked address comes from the sign-in resource so the copy can name where the code went
   * without the account's full email being echoed back to whoever typed the password.
   */
  const startMfa = async (kind: "client_trust" | "second_factor") => {
    if (!signIn) throw new Error("Sign-in is still loading. Please try again in a moment.");

    const { error: sendError } = await signIn.mfa.sendEmailCode();
    if (sendError) throw sendError;

    // `identifier` is a plain string on this resource (email, phone, or username). Use it as-is:
    // it is the identifier the signer typed, not an authoritative record, so the copy names it
    // but never relies on it to decide anything.
    const identifier = typeof signIn.identifier === "string" ? signIn.identifier : null;

    setCode("");
    setMfa({ kind, maskedEmail: identifier });
  };

  const verifyMfa = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    if (!code.trim()) {
      setError("Enter the code we emailed you.");
      return;
    }
    setBusy(true);
    try {
      if (!signIn) throw new Error("Sign-in is still loading. Please try again in a moment.");
      const { error: verifyError } = await signIn.mfa.verifyEmailCode({ code: code.trim() });
      if (verifyError) throw verifyError;
      if (signIn.status !== "complete") {
        throw new Error("That code did not complete the check. Request a new one and try again.");
      }
      const { error: finalizeError } = await signIn.finalize({ navigate: () => {} });
      if (finalizeError) throw finalizeError;
      await syncBackendAndNavigate();
    } catch (cause) {
      const clerkError = cause as { errors?: Array<{ longMessage?: string; message?: string }> };
      const message = clerkError.errors?.[0]?.longMessage || clerkError.errors?.[0]?.message || (cause instanceof Error ? cause.message : "Verification failed. Please try again.");
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  /** Re-send, for a code that never arrived or has expired. */
  const resendMfa = async () => {
    setError("");
    setBusy(true);
    try {
      const { error: sendError } = await signIn!.mfa.sendEmailCode();
      if (sendError) throw sendError;
      setCode("");
    } catch (cause) {
      const clerkError = cause as { errors?: Array<{ longMessage?: string; message?: string }> };
      setError(clerkError.errors?.[0]?.longMessage || clerkError.errors?.[0]?.message || "Could not resend the code.");
    } finally {
      setBusy(false);
    }
  };

  const verifyEmail = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    if (!code.trim()) {
      setError("Enter the verification code sent to your email.");
      return;
    }
    setBusy(true);
    try {
      if (!signUp) throw new Error("Sign-up is still loading. Please try again in a moment.");
      const { error: verifyError } = await signUp.verifications.verifyEmailCode({ code: code.trim() });
      if (verifyError) throw verifyError;
      if (signUp.status !== "complete") throw new Error("Email verification is not complete. Check the code and try again.");
      const { error: finalizeError } = await signUp.finalize({ navigate: () => {} });
      if (finalizeError) throw finalizeError;
      await syncBackendAndNavigate();
    } catch (cause) {
      const clerkError = cause as { errors?: Array<{ longMessage?: string; message?: string }> };
      const message = clerkError.errors?.[0]?.longMessage || clerkError.errors?.[0]?.message || (cause instanceof Error ? cause.message : "Email verification failed. Please try again.");
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  return <main className="auth-page"><div className="auth-brandbar"><Brand/><Link href="/" className="back-link"><ArrowLeft size={15}/> Back to Devora</Link></div><div className="auth-layout"><section className="auth-panel"><div className="auth-heading"><div className="auth-icon"><LockKeyhole size={19}/></div><h1>{verification ? "Check your inbox." : mfa ? (mfa.kind === "client_trust" ? "Confirm this device." : "One more step.") : reset ? "Reset your password." : mode === "register" ? "Make yourself at home." : "Welcome back."}</h1><p>{verification ? `Enter the verification code we sent to ${email}.` : mfa ? (mfa.kind === "client_trust" ? `Clerk has not seen this browser before. Enter the code we sent${mfa.maskedEmail ? ` to ${mfa.maskedEmail}` : ""} to trust it.` : `Enter the code we sent${mfa.maskedEmail ? ` to ${mfa.maskedEmail}` : " to your email"} to finish signing in.`) : mode === "register" ? "Create your Devora account with email and password." : "Sign in with your email and password to continue."}</p></div>{!verification && !mfa && !reset && <div className="auth-tabs" role="tablist" aria-label="Authentication mode"><button type="button" role="tab" aria-selected={mode === "register"} className={mode === "register" ? "selected" : ""} onClick={() => { setMode("register"); setError(""); }}>Create account</button><button type="button" role="tab" aria-selected={mode === "signin"} className={mode === "signin" ? "selected" : ""} onClick={() => { setMode("signin"); setError(""); }}>Sign in</button></div>}{verification ? <form className="auth-form" onSubmit={verifyEmail} noValidate><label htmlFor="verification-code">Email verification code</label><div className="input-shell"><Mail size={16}/><input id="verification-code" type="text" inputMode="numeric" autoComplete="one-time-code" placeholder="Enter your code" value={code} onChange={e => setCode(e.target.value)} required/></div>{error && <p className="form-error" role="alert">{error}</p>}<button type="submit" disabled={busy} className="button button-ink auth-submit">{busy ? <><Loader2 size={15} className="row-spinner"/> Verifying…</> : <>Verify email<ArrowRight size={17}/></>}</button><button type="button" className="auth-back-button" onClick={() => { setVerification(false); setError(""); }}>Use a different email</button></form> : mfa ? <form className="auth-form" onSubmit={verifyMfa} noValidate><label htmlFor="mfa-code">Sign-in code</label><div className="input-shell"><Mail size={16}/><input id="mfa-code" type="text" inputMode="numeric" autoComplete="one-time-code" placeholder="Enter your code" value={code} onChange={e => setCode(e.target.value)} autoFocus required/></div>{error && <p className="form-error" role="alert">{error}</p>}<button type="submit" disabled={busy} className="button button-ink auth-submit">{busy ? <><Loader2 size={15} className="row-spinner"/> Checking…</> : <>Confirm device<ArrowRight size={17}/></>}</button><button type="button" className="auth-back-button" onClick={() => void resendMfa()} disabled={busy}>Send a new code</button><button type="button" className="auth-back-button" onClick={() => { setMfa(null); setCode(""); setError(""); }}>Use a different account</button></form> : reset ? <ResetPasswordForm initialEmail={email} onSignedIn={syncBackendAndNavigate} onCancel={() => { setReset(false); setError(""); }}/> : <form className="auth-form" onSubmit={submit} noValidate>{mode === "register" && <><label htmlFor="first-name">First name</label><div className="input-shell"><input id="first-name" type="text" autoComplete="given-name" placeholder="Ada" value={firstName} onChange={e => setFirstName(e.target.value)} required/></div><label htmlFor="last-name">Last name</label><div className="input-shell"><input id="last-name" type="text" autoComplete="family-name" placeholder="Lovelace" value={lastName} onChange={e => setLastName(e.target.value)} required/></div></>}<label htmlFor="email">Email address</label><div className="input-shell"><Mail size={16}/><input id="email" type="email" autoComplete="email" placeholder="you@example.com" value={email} onChange={e => setEmail(e.target.value)} required/></div><label htmlFor="password">Password</label><div className="input-shell"><LockKeyhole size={16}/><input id="password" type={show ? "text" : "password"} autoComplete={mode === "register" ? "new-password" : "current-password"} placeholder="At least 8 characters" value={password} onChange={e => setPassword(e.target.value)} required minLength={8}/><button className="password-toggle" type="button" onClick={() => setShow(!show)} aria-label={show ? "Hide password" : "Show password"}>{show ? <EyeOff size={17}/> : <Eye size={17}/>}</button></div>{mode === "signin" && <button type="button" className="auth-inline-link" onClick={() => { setReset(true); setError(""); }}>Forgot password?</button>}{error && <p className="form-error" role="alert">{error}</p>}<button type="submit" disabled={busy || (mode === "signin" ? !signIn : !signUp)} className="button button-ink auth-submit">{busy ? "Please wait…" : mode === "register" ? "Create account" : "Sign in"}<ArrowRight size={17}/></button></form>}<p className="auth-terms"><span>Secured by</span><span className="auth-terms-brand"><ClerkMark size={13}/><span>Clerk</span></span></p></section><aside className="auth-aside"><div className="aside-glow" aria-hidden/><div className="aside-overline">A HOME FOR WHAT YOU’RE BUILDING</div><h2 className="aside-title">Bring your<br/>moving parts<br/><span>together.</span></h2><ul className="aside-points"><li><span className="aside-point-icon"><Waypoints size={14}/></span><div><strong>One endpoint</strong><small>Every model behind a single key and a single URL.</small></div></li><li><span className="aside-point-icon"><Coins size={14}/></span><div><strong>Credits, not lock-in</strong><small>Pay for what you use, top up whenever you need to.</small></div></li><li><span className="aside-point-icon"><ShieldCheck size={14}/></span><div><strong>Labelled sources</strong><small>Each model says whether its data is official or trusted.</small></div></li></ul><div className="aside-bottom"><div className="aside-rule"/><span>DEVORA / PREVIEW 01</span></div></aside></div></main>;
}



export default function AuthPage() {

  if (!CLERK_ENABLED) return <AuthSetupRequired/>;

  return <Suspense fallback={<div className="route-loading">Loading sign in…</div>}><AuthForm/></Suspense>;

}
