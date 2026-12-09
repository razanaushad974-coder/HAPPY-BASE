"use client";

import { useEffect, useState, type FormEvent } from "react";

import { createClient } from "@/lib/supabase/client";

export default function LoginPage() {
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [cooldownRemaining, setCooldownRemaining] = useState(0);
  const [signInOrigin, setSignInOrigin] = useState("");

  useEffect(() => {
    setSignInOrigin(window.location.origin);
  }, []);

  useEffect(() => {
    if (!cooldownUntil) return;

    const updateRemaining = () => {
      const remaining = Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000));
      setCooldownRemaining(remaining);
      if (remaining === 0) setCooldownUntil(0);
    };

    updateRemaining();
    const interval = window.setInterval(updateRemaining, 1000);
    return () => window.clearInterval(interval);
  }, [cooldownUntil]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || cooldownRemaining > 0) return;

    setPending(true);
    setSent(false);
    setError("");

    try {
      const supabase = createClient();
      const emailRedirectTo = new URL(
        "/auth/callback?next=%2Fworkspace",
        window.location.origin,
      ).toString();
      const { error: authError } = await supabase.auth.signInWithOtp({
        email: email.trim(),
        options: { emailRedirectTo, shouldCreateUser: true },
      });

      if (authError) {
        if (authError.code === "over_email_send_rate_limit") {
          setError("Supabase's built-in email service has reached its hourly sending limit. Do not keep retrying. Wait up to 1 hour, or configure custom SMTP for this staging project.");
          setCooldownUntil(Date.now() + 60 * 60_000);
        } else if (authError.status === 429) {
          setError("Supabase is temporarily rate-limiting sign-in emails. Wait for the cooldown before trying once more.");
          setCooldownUntil(Date.now() + 60_000);
        } else {
          setError("Sign-in link could not be sent. Check the email and try again.");
        }
      } else {
        setSent(true);
      }
    } catch {
      setError("Supabase Auth is not configured for this environment yet.");
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-[#080b12] px-5 py-12 text-white">
      <section className="w-full max-w-md rounded-3xl border border-white/10 bg-white/[0.04] p-8 shadow-2xl shadow-black/30">
        <div className="mb-8">
          <p className="text-xs font-semibold uppercase tracking-[0.32em] text-cyan-300">HAPPY AI</p>
          <h1 className="mt-4 text-3xl font-semibold tracking-tight">Welcome back</h1>
          <p className="mt-2 text-sm leading-6 text-slate-300">
            Enter your email and we’ll send you a secure sign-in link.
          </p>
        </div>
        <form onSubmit={handleSubmit} className="space-y-5">
          <label className="block text-sm font-medium text-slate-200" htmlFor="email">
            Email address
          </label>
          <input
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            required
            maxLength={254}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="you@example.com"
            className="h-12 w-full rounded-xl border border-white/15 bg-black/20 px-4 text-base text-white outline-none transition placeholder:text-slate-500 focus:border-cyan-400 focus:ring-2 focus:ring-cyan-400/20"
          />
          <button
            type="submit"
            disabled={pending || !email.trim() || cooldownRemaining > 0}
            className="h-12 w-full rounded-xl bg-cyan-300 px-4 font-semibold text-slate-950 transition hover:bg-cyan-200 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {pending
              ? "Sending link…"
              : cooldownRemaining > 0
                ? `Try again in ${cooldownRemaining}s`
                : "Continue with email"}
          </button>
        </form>
        {sent && (
          <p role="status" className="mt-5 rounded-xl border border-emerald-400/20 bg-emerald-400/10 p-3 text-sm leading-6 text-emerald-200">
            If this address can sign in, a secure link is on its way. Open it in this browser to continue.
          </p>
        )}
        {error && (
          <p role="alert" className="mt-5 rounded-xl border border-rose-400/20 bg-rose-400/10 p-3 text-sm leading-6 text-rose-200">
            {error}
          </p>
        )}
        <p className="mt-8 text-center text-xs leading-5 text-slate-500">
          Sign-in environment: {signInOrigin || "checking…"}
        </p>
        <p className="mt-2 text-center text-xs leading-5 text-slate-500">
          Server-verified authentication. Workspace data remains unavailable until tenant access is connected.
        </p>
      </section>
    </main>
  );
}
