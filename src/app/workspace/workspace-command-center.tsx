"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

type SpeechRecognitionResultLike = { isFinal: boolean; 0: { transcript: string } };
type SpeechRecognitionEventLike = { resultIndex: number; results: ArrayLike<SpeechRecognitionResultLike> };
type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};
type SpeechRecognitionWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognitionLike;
  webkitSpeechRecognition?: new () => SpeechRecognitionLike;
};

type VerifiedTenant = {
  organizationId: string;
  workspaceId: string;
};

type ExecutionCapability = "CODE" | "FILE" | "API" | "BROWSER" | "SHELL" | "DATABASE" | "AI" | "DEPLOYMENT" | "PUBLISH" | "AUTOMATION";

type PlanStep = {
  id: string;
  order: number;
  action: string;
  title: string;
  description: string;
  executionCapability?: ExecutionCapability;
  executionInput?: Record<string, unknown>;
  risk: string;
  requiresApproval: boolean;
  verificationRequired: boolean;
};

type ExecutionPlan = {
  id: string;
  goal: string;
  status: string;
  risk: string;
  steps: PlanStep[];
  assumptions: string[];
  unresolvedQuestions: string[];
  expectedOutputs: string[];
  verificationRequirements: string[];
  failureConditions: string[];
};

type CommandResponse = {
  status: string;
  confidence: number;
  requiresClarification: boolean;
  clarificationQuestions: string[];
  context: { memoriesUsed: number; resolvedReferences?: Array<{ token: string; entityType: string; entityId: string }> };
  plan: ExecutionPlan;
  executionStarted: false;
};

export default function WorkspaceCommandCenter({
  tenant,
  activeMissionId,
  activeTaskId,
  onMissionCreated,
}: {
  tenant: VerifiedTenant | null;
  activeMissionId: string | null;
  activeTaskId: string | null;
  onMissionCreated: () => void;
}) {
  const [command, setCommand] = useState("");
  const [planResult, setPlanResult] = useState<CommandResponse | null>(null);
  const [planTenantKey, setPlanTenantKey] = useState<string | null>(null);
  const [planActiveContextKey, setPlanActiveContextKey] = useState<string | null>(null);
  const tenantKey = tenant ? `${tenant.organizationId}:${tenant.workspaceId}` : "";
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("Verify your workspace to start a command.");
  const [error, setError] = useState(false);
  const [executionInputDrafts, setExecutionInputDrafts] = useState<Record<string, string>>({});
  const [executionInputErrors, setExecutionInputErrors] = useState<Record<string, string>>({});
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);

  useEffect(() => () => {
    const recognition = recognitionRef.current;
    if (recognition) {
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      recognition.stop();
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  }, []);

  const activeContextKey = `${activeMissionId ?? ""}:${activeTaskId ?? ""}`;
  const requestVersionRef = useRef(0);
  const previousTenantKey = useRef(tenantKey);
  useEffect(() => {
    if (previousTenantKey.current === tenantKey) return;
    previousTenantKey.current = tenantKey;
    requestVersionRef.current += 1;
    setLoading(false);
    setPlanResult(null);
    setPlanTenantKey(null);
    setPlanActiveContextKey(null);
    setMessage("Verified workspace changed. The previous command result was discarded; run the command again in this workspace.");
  }, [tenantKey]);

  const previousActiveContextKey = useRef(activeContextKey);
  useEffect(() => {
    if (previousActiveContextKey.current === activeContextKey) return;
    requestVersionRef.current += 1;
    setLoading(false);
    previousActiveContextKey.current = activeContextKey;
    setPlanResult(null);
    setPlanTenantKey(null);
    setPlanActiveContextKey(null);
    setMessage("Active workspace target changed. Re-run the command so HAPPY can plan against the verified selection.");
  }, [activeContextKey]);

  function updateStepCapability(stepId: string, value: string) {
    const capability = value ? value as ExecutionCapability : undefined;
    setPlanResult((current) => {
      if (!current) return current;
      return {
        ...current,
        plan: {
          ...current.plan,
          steps: current.plan.steps.map((step) => {
            if (step.id !== stepId) return step;
            if (!capability) {
              const updated = { ...step };
              delete updated.executionCapability;
              delete updated.executionInput;
              return updated;
            }
            return { ...step, executionCapability: capability, executionInput: step.executionInput ?? {} };
          }),
        },
      };
    });
    if (capability) setExecutionInputDrafts((current) => ({ ...current, [stepId]: current[stepId] ?? "{}" }));
    else {
      setExecutionInputDrafts((current) => { const next = { ...current }; delete next[stepId]; return next; });
      setExecutionInputErrors((current) => { const next = { ...current }; delete next[stepId]; return next; });
    }
  }

  function updateStepInput(stepId: string, value: string) {
    setExecutionInputDrafts((current) => ({ ...current, [stepId]: value }));
    try {
      const parsed: unknown = JSON.parse(value);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Input must be a JSON object.");
      }
      setPlanResult((current) => current ? ({
        ...current,
        plan: {
          ...current.plan,
          steps: current.plan.steps.map((step) => step.id === stepId
            ? { ...step, executionInput: parsed as Record<string, unknown> }
            : step),
        },
      }) : current);
      setExecutionInputErrors((current) => { const next = { ...current }; delete next[stepId]; return next; });
    } catch {
      setExecutionInputErrors((current) => ({ ...current, [stepId]: "Enter a valid JSON object before saving the mission." }));
    }
  }

  function toggleVoiceInput() {
    if (listening) {
      recognitionRef.current?.stop();
      return;
    }
    const speechWindow = window as SpeechRecognitionWindow;
    const Recognition = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
    if (!Recognition) {
      setError(true);
      setMessage("Voice input is not supported by this browser. You can type your command instead.");
      return;
    }
    try {
      const recognition = new Recognition();
      recognition.lang = navigator.language || "hi-IN";
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.onresult = (event) => {
        const transcript = Array.from(event.results)
          .slice(event.resultIndex)
          .filter((result) => result.isFinal)
          .map((result) => result[0].transcript.trim())
          .filter(Boolean)
          .join(" ");
        if (transcript) {
          setCommand((current) => current.trim() ? `${current.trim()} ${transcript}` : transcript);
          setError(false);
          setMessage("Voice command captured. Review the text, then choose Understand & plan.");
        }
      };
      recognition.onerror = (event) => {
        setListening(false);
        setError(true);
        setMessage(event.error === "not-allowed"
          ? "Microphone access was blocked. Allow microphone access in your browser or type your command."
          : `Voice input stopped: ${event.error}. You can type your command instead.`);
      };
      recognition.onend = () => setListening(false);
      recognitionRef.current = recognition;
      setError(false);
      setMessage("Listening… Speak your command. HAPPY will not submit it until you choose Understand & plan.");
      setListening(true);
      recognition.start();
    } catch {
      setListening(false);
      setError(true);
      setMessage("Could not start voice input. Check microphone permission or type your command.");
    }
  }

  function readPlanAloud() {
    if (!planResult || typeof window === "undefined" || !("speechSynthesis" in window)) {
      setError(true);
      setMessage("Spoken plan review is not supported by this browser.");
      return;
    }
    if (speaking) {
      window.speechSynthesis.cancel();
      setSpeaking(false);
      return;
    }
    const summary = [
      planResult.plan.goal,
      ...planResult.plan.steps.map((step, index) => "Step " + (index + 1) + ": " + step.title + ". " + step.description),
      ...(planResult.plan.expectedOutputs.length ? ["Expected outputs: " + planResult.plan.expectedOutputs.join(". ")] : []),
    ].join(". ");
    const utterance = new SpeechSynthesisUtterance(summary);
    utterance.lang = navigator.language || "hi-IN";
    utterance.onend = () => setSpeaking(false);
    utterance.onerror = () => {
      setSpeaking(false);
      setError(true);
      setMessage("Spoken plan review stopped. You can continue reviewing the written plan.");
    };
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
    setSpeaking(true);
    setError(false);
    setMessage("Reading the plan aloud. You can stop playback at any time.");
  }

  async function understand(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!tenant || !command.trim() || loading) return;
    const requestVersion = ++requestVersionRef.current;
    setLoading(true);
    setError(false);
    setPlanResult(null);
    setPlanTenantKey(null);
    setMessage("HAPPY is resolving your command and verified workspace context…");
    try {
      const response = await fetch("/api/workspace/commands", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          organizationId: tenant.organizationId,
          workspaceId: tenant.workspaceId,
          command: command.trim(),
          source: "TEXT",
          ...(activeMissionId ? { activeMissionId } : {}),
          ...(activeTaskId ? { activeTaskId } : {}),
        }),
      });
      const payload = await response.json() as CommandResponse & { status: string };
      if (requestVersion !== requestVersionRef.current) return;
      if (!response.ok) throw new Error(payload.status || "COMMAND_PLANNING_FAILED");
      setPlanResult(payload);
      setPlanTenantKey(tenantKey);
      setPlanActiveContextKey(activeContextKey);
      setMessage(payload.requiresClarification
        ? "HAPPY needs one reference clarified before it can create a mission."
        : `Plan prepared for review. ${payload.context.memoriesUsed} relevant durable memories were considered.`);
    } catch (cause) {
      if (requestVersion === requestVersionRef.current) {
        setError(true);
        setMessage(cause instanceof Error ? cause.message : "Could not understand this command.");
      }
    } finally {
      if (requestVersion === requestVersionRef.current) setLoading(false);
    }
  }

  async function createMission() {
    if (!tenant || !planResult || planTenantKey !== tenantKey || planActiveContextKey !== activeContextKey || planResult.requiresClarification || loading) return;
    const requestVersion = ++requestVersionRef.current;
    setLoading(true);
    setError(false);
    setMessage("Saving the reviewed plan as a durable mission…");
    try {
      const response = await fetch("/api/workspace/missions", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          organizationId: tenant.organizationId,
          workspaceId: tenant.workspaceId,
          plan: planResult.plan,
        }),
      });
      const payload = await response.json() as {
        status?: string;
        mission?: { id: string; status: string };
        approvalRequired?: boolean;
      };
      if (requestVersion !== requestVersionRef.current) return;
      if (!response.ok) throw new Error(payload.status || "MISSION_CREATE_FAILED");
      setMessage(payload.approvalRequired
        ? `Mission ${payload.mission?.id ?? ""} saved and is waiting for authorized approval. No task was executed.`
        : `Mission ${payload.mission?.id ?? ""} saved with status ${payload.mission?.status ?? "READY"}. No task was executed by this request.`);
      setPlanResult(null);
      setPlanTenantKey(null);
      setPlanActiveContextKey(null);
      setCommand("");
      onMissionCreated();
    } catch (cause) {
      if (requestVersion === requestVersionRef.current) {
        setError(true);
        setMessage(cause instanceof Error ? cause.message : "Could not save this mission.");
      }
    } finally {
      if (requestVersion === requestVersionRef.current) setLoading(false);
    }
  }

  return (
    <section className="mt-8 rounded-2xl border border-cyan-200/15 bg-cyan-300/[0.035] p-5 sm:p-6" aria-labelledby="command-center-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-[10px] font-bold tracking-[0.2em] text-cyan-200">COMMAND CENTER</p>
          <h2 id="command-center-heading" className="mt-2 text-lg font-semibold">Talk to HAPPY</h2>
        </div>
        <span className={`rounded-full border px-2.5 py-1 text-[10px] font-semibold tracking-[0.12em] ${tenant ? "border-emerald-300/20 bg-emerald-300/[0.08] text-emerald-200" : "border-amber-300/20 bg-amber-300/[0.08] text-amber-200"}`}>
          {tenant ? "TENANT VERIFIED" : "LOCKED"}
        </span>
      </div>
      <p className="mt-3 max-w-2xl text-sm leading-6 text-slate-400">
        Give HAPPY a command in Hindi, English, or Hinglish. It will use only this verified workspace&apos;s durable memory, prepare a plan, and wait for your review before creating a mission.
      </p>
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <button type="button" onClick={toggleVoiceInput} disabled={!tenant || loading} aria-pressed={listening} className={`h-10 rounded-xl border px-4 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 ${listening ? "border-rose-300/30 bg-rose-300/10 text-rose-100" : "border-white/10 bg-white/[0.04] text-slate-200 hover:bg-white/[0.08]"}`}>
          {listening ? "Stop listening" : "🎙 Speak to HAPPY"}
        </button>
        <span className="text-[11px] text-slate-500">Browser voice input · review before sending</span>
      </div>
      <form onSubmit={understand} className="mt-5 flex flex-col gap-3 sm:flex-row">
        <textarea
          aria-label="HAPPY command"
          value={command}
          onChange={(event) => setCommand(event.target.value)}
          maxLength={8000}
          rows={2}
          disabled={!tenant || loading}
          placeholder="Boss, HAPPY se kya karwana hai? / Tell HAPPY what you need…"
          className="min-h-12 min-w-0 flex-1 resize-y rounded-xl border border-white/10 bg-black/20 px-4 py-3 text-sm text-white outline-none placeholder:text-slate-600 focus:border-cyan-300/50 disabled:cursor-not-allowed disabled:opacity-40"
        />
        <button type="submit" disabled={!tenant || loading || !command.trim()} className="h-12 shrink-0 rounded-xl border border-cyan-200/20 bg-cyan-300/10 px-6 text-sm font-semibold text-cyan-100 hover:bg-cyan-300/15 disabled:cursor-not-allowed disabled:opacity-40">
          {loading ? "Working…" : "Understand & plan"}
        </button>
      </form>
      <p role="status" aria-live="polite" className={`mt-3 text-xs leading-5 ${error ? "text-amber-200" : "text-slate-400"}`}>{message}</p>

      {planResult ? (
        <div className="mt-5 rounded-xl border border-white/10 bg-black/15 p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <p className="text-[10px] font-bold tracking-[0.16em] text-cyan-200">PLAN PREVIEW</p>
              <h3 className="mt-2 text-sm font-semibold text-white">{planResult.plan.goal}</h3>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-full border border-white/10 px-2 py-1 text-[10px] text-slate-300">{planResult.plan.status} · {planResult.plan.risk} RISK</span>
              <button type="button" onClick={readPlanAloud} className="rounded-lg border border-white/10 px-3 py-1.5 text-[10px] font-semibold text-slate-200 hover:bg-white/[0.06]">
                {speaking ? "Stop spoken review" : "🔊 Read plan aloud"}
              </button>
            </div>
          </div>
          <ol className="mt-4 space-y-3">
            {planResult.plan.steps.map((step) => (
              <li key={step.id} className="flex gap-3">
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-white/10 text-[10px] text-cyan-100">{step.order}</span>
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-slate-200">{step.title}</p>
                  <p className="mt-1 text-xs leading-5 text-slate-400">{step.description}</p>
                  <p className="mt-1 text-[10px] text-slate-600">{step.action} · {step.risk} · {step.requiresApproval ? "Approval required" : "No approval flagged"} · {step.verificationRequired ? "Verification required" : "Verification not flagged"}</p>
                  <div className="mt-3 grid gap-2 sm:grid-cols-2">
                    <label className="block text-[10px] font-semibold text-slate-400">
                      EXECUTOR CAPABILITY (EXPLICIT)
                      <select value={step.executionCapability ?? ""} onChange={(event) => updateStepCapability(step.id, event.target.value)} className="mt-1 block h-9 w-full rounded-lg border border-white/10 bg-slate-950 px-2 text-xs text-white">
                        <option value="">Not executable / configure later</option>
                        {(["CODE","FILE","API","BROWSER","SHELL","DATABASE","AI","DEPLOYMENT","PUBLISH","AUTOMATION"] as const).map((capability) => <option key={capability} value={capability}>{capability}</option>)}
                      </select>
                    </label>
                    <label className="block text-[10px] font-semibold text-slate-400">
                      IMMUTABLE EXECUTION INPUT (JSON)
                      <textarea value={executionInputDrafts[step.id] ?? JSON.stringify(step.executionInput ?? {}, null, 2)} onChange={(event) => updateStepInput(step.id, event.target.value)} disabled={!step.executionCapability} rows={3} spellCheck={false} className="mt-1 block w-full rounded-lg border border-white/10 bg-slate-950 px-2 py-2 font-mono text-[11px] text-slate-200 disabled:opacity-40" />
                      {executionInputErrors[step.id] ? <span className="mt-1 block text-[10px] text-amber-300">{executionInputErrors[step.id]}</span> : null}
                    </label>
                  </div>
                  <p className="mt-1 text-[10px] text-slate-600">HAPPY never guesses the executor or input from task prose. Leave unconfigured to keep this task non-executable.</p>
                </div>
              </li>
            ))}
          </ol>
          {planResult.clarificationQuestions.length ? (
            <div className="mt-4 rounded-lg border border-amber-300/20 bg-amber-300/[0.05] p-3">
              <p className="text-xs font-semibold text-amber-100">Clarification required</p>
              {planResult.clarificationQuestions.map((question) => <p key={question} className="mt-1 text-xs text-amber-100/80">{question}</p>)}
            </div>
          ) : null}
          {planResult.plan.assumptions.length ? (
            <div className="mt-4">
              <p className="text-[10px] font-bold tracking-[0.14em] text-slate-500">ASSUMPTIONS</p>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-400">
                {planResult.plan.assumptions.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </div>
          ) : null}
          {planResult.plan.expectedOutputs.length ? (
            <div className="mt-4">
              <p className="text-[10px] font-bold tracking-[0.14em] text-slate-500">EXPECTED OUTPUTS</p>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-400">
                {planResult.plan.expectedOutputs.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </div>
          ) : null}
          {planResult.context.resolvedReferences?.length ? (
            <div className="mt-4">
              <p className="text-[10px] font-bold tracking-[0.14em] text-slate-500">RESOLVED WORKSPACE REFERENCES</p>
              <ul className="mt-2 space-y-1 text-xs text-slate-400">
                {planResult.context.resolvedReferences.map((reference) => (
                  <li key={`${reference.entityType}:${reference.entityId}`} className="break-all">{reference.token} → {reference.entityType} · {reference.entityId}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {planResult.plan.verificationRequirements.length ? (
            <div className="mt-4">
              <p className="text-[10px] font-bold tracking-[0.14em] text-slate-500">VERIFICATION</p>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-400">
                {planResult.plan.verificationRequirements.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </div>
          ) : null}
          {planResult.plan.failureConditions.length ? (
            <div className="mt-4">
              <p className="text-[10px] font-bold tracking-[0.14em] text-slate-500">STOP / FAILURE CONDITIONS</p>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-400">
                {planResult.plan.failureConditions.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </div>
          ) : null}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button type="button" onClick={() => void createMission()} disabled={loading || Object.keys(executionInputErrors).length > 0 || planTenantKey !== tenantKey || planActiveContextKey !== activeContextKey || planResult.requiresClarification || (planResult.plan.status !== "READY" && planResult.plan.status !== "WAITING_APPROVAL")} className="h-10 rounded-xl border border-cyan-200/20 bg-cyan-300/10 px-4 text-xs font-semibold text-cyan-100 hover:bg-cyan-300/15 disabled:cursor-not-allowed disabled:opacity-40">
              {loading ? "Saving…" : "Review complete — create mission"}
            </button>
            <button type="button" onClick={() => setPlanResult(null)} disabled={loading} className="h-10 rounded-xl border border-white/10 px-4 text-xs font-semibold text-slate-300 hover:bg-white/[0.05] disabled:opacity-40">Discard plan</button>
          </div>
        </div>
      ) : null}
      <p className="mt-3 text-[11px] leading-5 text-slate-500">Planning and mission creation are separate from task execution. This interface never approves a mission or claims that work has run.</p>
    </section>
  );
}
