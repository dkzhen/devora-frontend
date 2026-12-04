"use client";

import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { ProviderMark } from "@/components/provider-mark";
import { PlanMark } from "@/components/plan-mark";
import { Modal } from "@/components/modal";
import { Select } from "@/components/select";
import { AlertTriangle, AudioLines, Brain, Check, Eye, FlaskConical, Layers, Loader2, Pencil, PenLine, Plus, RefreshCw, Server, Trash2, Wrench, X } from "lucide-react";

const ALL_PLANS = ["STANDARD", "SUBSCRIPTION", "SUPERUSER"] as const;
type Plan = (typeof ALL_PLANS)[number];

type ModelRow = {
  id: string;
  upstreamModelId: string;
  displayName: string;
  provider: string;
  contextLength: number | null;
  status: string;
  priceInputCredits: number;
  priceOutputCredits: number;
  /** Pre-discount figures. `null` means no discount — not a discount of zero. */
  priceOriginalInput: number | null;
  priceOriginalOutput: number | null;
  /** Derived server-side from the id prefix; read-only here. */
  node: string | null;
  accessPlans: string[];
  supportsVision: boolean;
  supportsReasoning: boolean;
  supportsTools: boolean;
  maxOutputTokens: number | null;
  supportsStreaming: boolean;
  lastTestAt: string | null;
  lastTestStatus: string | null;
  /** 'official' | 'trusted' | 'unknown' — provenance of the price/spec figures. */
  source: string;
};

type ModelSource = "official" | "trusted" | "unknown";

/** Provenance levels offered in the form. Wording matches the public card exactly. */
const SOURCE_OPTIONS = [
  { value: "official", label: "Official — vendor's own page" },
  { value: "trusted", label: "Trusted — credible third party" },
  { value: "unknown", label: "Unknown — not checked" },
];

type Capability = "supportsVision" | "supportsReasoning" | "supportsTools" | "supportsStreaming";
type Status = "loading" | "ready" | "error";

const EMPTY_FORM = {
  id: "",
  upstreamModelId: "",
  displayName: "",
  provider: "",
  contextLength: "",
  priceInputCredits: "",
  priceOutputCredits: "",
  priceOriginalInput: "",
  priceOriginalOutput: "",
  accessPlans: ["STANDARD", "SUBSCRIPTION"] as string[],
  status: "active" as string,
  supportsVision: false,
  supportsReasoning: false,
  supportsTools: false,
  maxOutputTokens: "",
  supportsStreaming: false,
  source: "unknown" as ModelSource,
};

/** The three capability flags, each with the icon the operator asked for. */
/**
 * Provider mark for the table.
 *
 * Provider is a display concern only — routing uses upstreamModelId — so it appears as
 * an avatar, not as text. Assets live in public/providers/<slug>.svg (see README);
 * until one exists the initial stands in, so a new provider still looks intentional.
 */
/**
 * Compact context length for the table: 1000000 -> "1M", 262144 -> "262K".
 *
 * Floor for K so a size never reads larger than it is (262144 is not 263K of usable
 * context). M keeps one decimal only when there is one — 1M, not 1.0M.
 */
const formatContext = (n: number): string => {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${Math.floor(n / 1000)}K`;
  return `${Math.round(n / 100_000) / 10}M`;
};

const CAPABILITIES: { key: Capability; label: string; hint: string; Icon: typeof Eye }[] = [
  { key: "supportsVision", label: "Vision", hint: "Accepts image input", Icon: Eye },
  { key: "supportsReasoning", label: "Reasoning", hint: "Extended thinking", Icon: Brain },
  { key: "supportsTools", label: "Tool call", hint: "Function calling", Icon: Wrench },
  { key: "supportsStreaming", label: "Streaming", hint: "Server-sent events", Icon: AudioLines },
];

/**
 * Live read-out of the discount, worked out from the four figures as they are typed.
 *
 * Derived, never an input: a percentage the operator types is a second number that can
 * disagree with the prices it is supposed to describe. It is silent at 0% (nothing to say) and
 * refuses to invent a figure when the maths would be negative — that case is a mistake in the
 * fields above, so it says so rather than printing a minus sign.
 */
function DiscountReadout({ originalIn, originalOut, finalIn, finalOut }: {
  originalIn: string; originalOut: string; finalIn: string; finalOut: string;
}) {
  const pct = (orig: string, fin: string): number | null => {
    const o = Number(orig), f = Number(fin);
    if (orig.trim() === "" || fin.trim() === "" || !Number.isFinite(o) || !Number.isFinite(f) || o <= 0) return null;
    return (1 - f / o) * 100;
  };
  const pin = pct(originalIn, finalIn);
  const pout = pct(originalOut, finalOut);

  if (pin === null && pout === null) return null;
  const negative = (pin !== null && pin < 0) || (pout !== null && pout < 0);
  if (negative) {
    return <p className="discount-readout discount-readout-bad">
      <AlertTriangle size={13}/> The original price is below the charged price — that is a rise,
      not a discount. Raise it, or clear both fields.
    </p>;
  }
  const fmt = (v: number | null) => v === null ? "—" : `${Math.round(v * 10) / 10}%`;
  return <p className="discount-readout">
    <strong>{fmt(pin)}</strong> off input · <strong>{fmt(pout)}</strong> off output
  </p>;
}

/** Thin wrapper so the table reads cleanly; the maths lives in one place. */
function discountPercent(m: ModelRow): number | null {
  const pct = (orig: number | null, fin: number) =>
    orig === null || orig <= 0 ? null : (1 - fin / orig) * 100;
  const a = pct(m.priceOriginalInput, m.priceInputCredits);
  const b = pct(m.priceOriginalOutput, m.priceOutputCredits);
  const both = [a, b].filter((v): v is number => v !== null);
  if (both.length === 0) return null;
  // The larger saving is the headline: a promotion is advertised by its best figure.
  const max = Math.max(...both);
  return max <= 0 ? null : Math.round(max * 10) / 10;
}

export default function AdminModelsPage() {
  const { getToken } = useAuth();
  const [models, setModels] = useState<ModelRow[]>([]);
  const [status, setStatus] = useState<Status>("loading");
  const [form, setForm] = useState({ ...EMPTY_FORM });
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  // Non-null while an existing entry is loaded into the form. Save then PATCHes it.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testingAll, setTestingAll] = useState(false);
  const [testNotice, setTestNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  /** The model awaiting deletion, or null. Cleared by the dialog. */
  const [confirmRemove, setConfirmRemove] = useState<ModelRow | null>(null);

  const authHeaders = useCallback(async () => {
    const token = await getToken();
    return { Authorization: `Bearer ${token ?? ""}`, "Content-Type": "application/json" };
  }, [getToken]);

  const loadModels = useCallback(async () => {
    setStatus("loading");
    try {
      const res = await fetch("/backend/api/v1/admin/models", { headers: await authHeaders() });
      if (!res.ok) { setStatus("error"); return; }
      const data = await res.json() as { models?: unknown };
      const rows = Array.isArray(data.models) ? data.models as ModelRow[] : [];
      // Normalise on the way in: an older backend, or a column added later, must not
      // turn the table into a crash. Every list the UI maps over is coerced here.
      setModels(rows.map(row => ({
        ...row,
        accessPlans: Array.isArray(row.accessPlans) ? row.accessPlans : [],
        node: row.node ?? null,
        supportsVision: row.supportsVision === true,
        supportsReasoning: row.supportsReasoning === true,
        supportsTools: row.supportsTools === true,
        supportsStreaming: row.supportsStreaming === true,
        // An older backend does not send this yet; the card renders `unknown` rather than
        // claiming a verification that was never recorded.
        source: row.source === "official" || row.source === "trusted" ? row.source : "unknown",
      })));
      setStatus("ready");
    } catch {
      setStatus("error");
    }
  }, [authHeaders]);

  useEffect(() => { void loadModels(); }, [loadModels]);

  const togglePlan = (plan: Plan) =>
    setForm(f => ({
      ...f,
      accessPlans: f.accessPlans.includes(plan)
        ? f.accessPlans.filter(p => p !== plan)
        : [...f.accessPlans, plan],
    }));

  const toggleCap = (key: Capability) => setForm(f => ({ ...f, [key]: !f[key] }));

  /** Echo the simplified form back while typing, so the table value is never a surprise. */
  const contextHint = () => {
    const raw = form.contextLength.trim();
    if (raw === "") return "Optional";
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) return "Optional";
    return `Shown as ${formatContext(n)}`;
  };

  const blankForm = () => ({ ...EMPTY_FORM, accessPlans: [...EMPTY_FORM.accessPlans] });

  const resetForm = () => {
    setForm(blankForm());
    setEditingId(null);
  };

  /** Load an existing row into the form. Editing is just filling the same fields. */
  const startEdit = (row: ModelRow) => {
    setNotice(null);
    setEditingId(row.id);
    setForm({
      id: row.id,
      upstreamModelId: row.upstreamModelId,
      displayName: row.displayName,
      provider: row.provider,
      contextLength: row.contextLength === null ? "" : String(row.contextLength),
      priceInputCredits: String(row.priceInputCredits ?? 0),
      priceOutputCredits: String(row.priceOutputCredits ?? 0),
      // Empty string, not "0": the field means "no discount", and a zero would trip the
      // backend's positive check.
      priceOriginalInput: row.priceOriginalInput === null ? "" : String(row.priceOriginalInput),
      priceOriginalOutput: row.priceOriginalOutput === null ? "" : String(row.priceOriginalOutput),
      accessPlans: [...(row.accessPlans ?? [])],
      // Carried through the form. Omitting it here would send no status on save, the
      // backend would default to active, and editing a disabled model would quietly
      // republish it — a write the operator did not ask for.
      status: row.status === "inactive" ? "inactive" : "active",
      supportsVision: row.supportsVision,
      supportsReasoning: row.supportsReasoning,
      supportsTools: row.supportsTools,
      supportsStreaming: row.supportsStreaming,
      maxOutputTokens: row.maxOutputTokens === null ? "" : String(row.maxOutputTokens),
      // Carried so an edit does not reset provenance: absent would mean "unknown" on save
      // and silently un-verify a row the operator had already checked.
      source: (row.source === "official" || row.source === "trusted" ? row.source : "unknown") as ModelSource,
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const testModel = async (row: ModelRow) => {
    setTestingId(row.id);
    setTestNotice(null);
    try {
      const res = await fetch(`/backend/api/v1/admin/models/${encodeURIComponent(row.id)}/test`, {
        method: "POST",
        headers: await authHeaders(),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        setTestNotice({ kind: "error", text: `${row.displayName}: ${body?.error?.message ?? "Test failed."}` });
      } else {
        const data = await res.json() as { status: string; latency_ms: number; error?: string };
        setTestNotice({
          kind: data.status === "ok" ? "ok" : "error",
          text: data.status === "ok"
            ? `${row.displayName}: OK (${data.latency_ms}ms)`
            : `${row.displayName}: ${data.error ?? "failed"}`,
        });
      }
      await loadModels();
    } catch {
      setTestNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally {
      setTestingId(null);
    }
  };

  const testAllModels = async () => {
    setTestingAll(true);
    setTestNotice(null);
    let ok = 0;
    let fail = 0;
    for (const m of models) {
      if (m.status === "inactive") continue;
      setTestingId(m.id);
      try {
        const res = await fetch(`/backend/api/v1/admin/models/${encodeURIComponent(m.id)}/test`, {
          method: "POST",
          headers: await authHeaders(),
        });
        const data = await res.json().catch(() => null) as { status?: string } | null;
        if (res.ok && data?.status === "ok") ok++; else fail++;
      } catch {
        fail++;
      }
    }
    setTestingId(null);
    setTestingAll(false);
    setTestNotice({
      kind: fail === 0 ? "ok" : "error",
      text: `Tested ${ok + fail} models — ${ok} OK, ${fail} failed.`,
    });
    await loadModels();
  };

  const remove = async (row: ModelRow) => {
    setNotice(null);
    setBusyId(row.id);
    try {
      const res = await fetch(`/backend/api/v1/admin/models/${encodeURIComponent(row.id)}`, {
        method: "DELETE",
        headers: await authHeaders(),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        setNotice({ kind: "error", text: body?.error?.message ?? "Could not remove the model." });
        return;
      }
      setNotice({ kind: "ok", text: `${row.displayName} removed.` });
      setConfirmRemove(null);
      if (editingId === row.id) resetForm();
      await loadModels();
    } catch {
      setNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally {
      setBusyId(null);
    }
  };

  const submit = async () => {
    setNotice(null);
    if (!form.upstreamModelId.trim() || !form.displayName.trim() || !form.provider.trim()) {
      setNotice({ kind: "error", text: "Upstream model ID, display name and provider are required." });
      return;
    }
    if (!editingId && !form.id.trim()) {
      setNotice({ kind: "error", text: "Model ID is required." });
      return;
    }
    if (form.accessPlans.length === 0) {
      setNotice({ kind: "error", text: "Select at least one plan that may use this model." });
      return;
    }
    // Decimals are allowed (0.5 credits per million is a real price), so this tests for a
    // positive number rather than whole digits — the old check would have rejected 0.5.
    const isPrice = (v: string) => /^\d+(\.\d+)?$/.test(v);
    const priceIn = form.priceInputCredits.trim();
    const priceOut = form.priceOutputCredits.trim();
    const origIn = form.priceOriginalInput.trim();
    const origOut = form.priceOriginalOutput.trim();

    for (const [label, value] of [["Input price", priceIn], ["Output price", priceOut]] as const) {
      if (!isPrice(value)) {
        setNotice({ kind: "error", text: `${label} is required — enter the credits per 1M tokens, or 0 for a free model.` });
        return;
      }
    }
    // The original pair is optional, but both halves or neither.
    if ((origIn === "") !== (origOut === "")) {
      setNotice({ kind: "error", text: "Fill in both original prices, or leave both empty for no discount." });
      return;
    }
    for (const [label, value] of [["Original input price", origIn], ["Original output price", origOut]] as const) {
      if (value !== "" && !isPrice(value)) {
        setNotice({ kind: "error", text: `${label} must be a number.` });
        return;
      }
    }
    // Caught here as well as server-side, so the operator reads a sentence instead of a 400.
    if (origIn !== "" && origOut !== "" && (Number(origIn) < Number(priceIn) || Number(origOut) < Number(priceOut))) {
      setNotice({ kind: "error", text: "A discount cannot be negative — the original price must be at least the price being charged." });
      return;
    }
    setSaving(true);
    try {
      const url = editingId
        ? `/backend/api/v1/admin/models/${encodeURIComponent(editingId)}`
        : "/backend/api/v1/admin/models";
      const res = await fetch(url, {
        method: editingId ? "PATCH" : "POST",
        headers: await authHeaders(),
        body: JSON.stringify({
          id: form.id.trim(),
          upstreamModelId: form.upstreamModelId.trim(),
          displayName: form.displayName.trim(),
          provider: form.provider.trim(),
          contextLength: form.contextLength.trim() === "" ? null : Number(form.contextLength.trim()),
          priceInputCredits: Number(priceIn),
          priceOutputCredits: Number(priceOut),
          // `null` rather than 0 — the backend distinguishes "no discount" from "free".
          priceOriginalInput: origIn === "" ? null : Number(origIn),
          priceOriginalOutput: origOut === "" ? null : Number(origOut),
          accessPlans: form.accessPlans,
          status: form.status,
          supportsVision: form.supportsVision,
          supportsReasoning: form.supportsReasoning,
          supportsTools: form.supportsTools,
          maxOutputTokens: form.maxOutputTokens.trim() === "" ? null : Number(form.maxOutputTokens.trim()),
          supportsStreaming: form.supportsStreaming,
          source: form.source,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
        // 409 means the id is taken. Say that plainly instead of a generic failure.
        const text = res.status === 409
          ? (body?.error?.message ?? "That model ID is already taken.")
          : (body?.error?.message ?? "Could not save the model.");
        setNotice({ kind: "error", text });
        return;
      }
      setNotice({ kind: "ok", text: editingId ? `${form.displayName.trim()} updated.` : `${form.displayName.trim()} saved.` });
      resetForm();
      await loadModels();
    } catch {
      setNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally {
      setSaving(false);
    }
  };

  const field = (
    label: string,
    key: "id" | "upstreamModelId" | "displayName" | "provider" | "contextLength" | "maxOutputTokens"
       | "priceInputCredits" | "priceOutputCredits" | "priceOriginalInput" | "priceOriginalOutput",
    placeholder: string,
    hint?: string,
    disabled = false,
  ) =>
    <label className={disabled ? "admin-field admin-field-locked" : "admin-field"}>
      <span>{label}</span>
      <input value={form[key]} onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))} placeholder={placeholder} disabled={disabled}/>
      {hint && <small>{hint}</small>}
    </label>;

  return <div className="page-stack">
    <div className="page-heading"><div><div className="eyebrow small-eyebrow"><Layers size={14}/> ADMIN / MODELS</div><h1>Models</h1><p>Publish a model to the Devora catalogue and map it to an upstream provider.</p></div></div>

    <section className="console-section"><div className="section-title-row"><div><span className="section-index">01</span><div><h2>{editingId ? "Edit model" : "Add a model"}</h2><p>The public ID is what clients send; the upstream ID is what the provider accepts.</p></div></div></div>
      <div className="admin-form">
        {field("Model ID", "id", "devora-01/deepseek/deepseek-v4-flash",
          editingId ? "The id is the key — it cannot change. Delete and re-add to rename." : "Clients call this. The first segment before / becomes the node.",
          Boolean(editingId))}
        {field("Upstream model ID", "upstreamModelId", "or/deepseek/deepseek-v4.1-flash", "What the provider actually accepts.")}
        {field("Display name", "displayName", "DeepSeek V4.1 Flash")}
        {field("Provider", "provider", "OpenRouter")}
        {field("Context length", "contextLength", "262144", contextHint())}
        {field("Max output tokens", "maxOutputTokens", "4096", "Optional. Leave empty if unknown.")}
      </div>

      {/* Provenance sits with the numbers it describes, not in an advanced drawer: the price
          fields above are the claim, and this is how much of that claim we can back. */}
      <div className="admin-subfield">
        <span className="admin-subfield-label">Source</span>
        <p className="admin-subfield-hint">
          Where the price and specs above came from. Shown on the public catalogue as
          Verified / Trusted / Unverified, so an unchecked figure never reads as confirmed.
        </p>
        <Select
          value={form.source}
          options={SOURCE_OPTIONS}
          onChange={(v: string) => setForm(f => ({ ...f, source: (v as ModelSource) }))}
          label="Source of the price and spec figures"
          width={280}
        />
      </div>

      <div className="admin-subfield">
        <span className="admin-subfield-label">Pricing</span>
        <p className="admin-subfield-hint">
          What a request costs. Credits per 1M tokens, fractional allowed (0.14). These are the
          charged prices — an event can make them free, and a discount lowers them.
        </p>
        <div className="admin-form admin-form-tight">
          {field("Input price", "priceInputCredits", "140", "Charged, per 1M prompt tokens")}
          {field("Output price", "priceOutputCredits", "280", "Charged, per 1M completion tokens")}
        </div>
      </div>

      {/* The discount. Both fields are the "before" figure, so the price above stays what is
          billed and this only changes what the saving is measured from. */}
      <div className="admin-subfield">
        <span className="admin-subfield-label">Discount</span>
        <p className="admin-subfield-hint">
          The price before the reduction. Leave both empty for no discount. The discount is
          worked out from these two, so it is never a figure that can disagree with the prices.
        </p>
        <div className="admin-form admin-form-tight">
          {field("Original input price", "priceOriginalInput", "280", "Before discount")}
          {field("Original output price", "priceOriginalOutput", "560", "Before discount")}
        </div>
        <DiscountReadout originalIn={form.priceOriginalInput} originalOut={form.priceOriginalOutput}
                         finalIn={form.priceInputCredits} finalOut={form.priceOutputCredits}/>
      </div>

      {/* Two states, not a checkbox. A checkbox would read as "is this thing on?" and leave
          the other state unnamed; the pair says what each one does, which is what makes the
          consequence legible before saving. */}
      <div className="admin-subfield">
        <span className="admin-subfield-label">Status</span>
        <p className="admin-subfield-hint">A model that is inactive leaves the catalogue and stops routing.</p>
        <div className="md-status-pills">
          {(["active", "inactive"] as const).map(next => <button
            key={next}
            type="button"
            className={form.status === next ? `md-status-pill md-status-pill-on md-status-pill-${next}` : "md-status-pill"}
            aria-pressed={form.status === next}
            onClick={() => setForm(f => ({ ...f, status: next }))}
          >{next}</button>)}
        </div>
      </div>

      <div className="admin-subfield">
        <span className="admin-subfield-label">Plan access</span>
        <p className="admin-subfield-hint">Which account plans may call this model.</p>
        <div className="plan-pills">
          {ALL_PLANS.map(plan => <button
            key={plan}
            type="button"
            className={form.accessPlans.includes(plan) ? "plan-pill plan-pill-icon plan-pill-on" : "plan-pill plan-pill-icon"}
            aria-pressed={form.accessPlans.includes(plan)}
            title={plan}
            aria-label={plan}
            onClick={() => togglePlan(plan)}
          ><PlanMark plan={plan} size={15}/></button>)}
        </div>
      </div>

      <div className="admin-subfield">
        <span className="admin-subfield-label">Capabilities</span>
        <p className="admin-subfield-hint">Shown as badges in the console.</p>
        <div className="cap-tiles">
          {CAPABILITIES.map(({ key, label, hint, Icon }) => <button
            key={key}
            type="button"
            className={form[key] ? "cap-tile cap-tile-on" : "cap-tile"}
            aria-pressed={form[key]}
            onClick={() => toggleCap(key)}
          >
            <span className="cap-tile-flag">{form[key] ? "ON" : "OFF"}</span>
            <span className="cap-tile-icon"><Icon size={18}/></span>
            <strong>{label}</strong>
            <small>{hint}</small>
          </button>)}
        </div>
      </div>

      {editingId && <p className="admin-editing-note"><PenLine size={13}/> Editing <code>{editingId}</code></p>}
      <div className="admin-actions">
        <button className="button button-ink" type="button" onClick={() => void submit()} disabled={saving}>{saving ? <><Loader2 size={15} className="row-spinner"/> Saving…</> : <>{editingId ? "Save changes" : "Save model"} <Plus size={16}/></>}</button>
        {editingId && <button className="button button-outline" type="button" onClick={resetForm} disabled={saving}>Cancel</button>}
        {notice && <p className={notice.kind === "ok" ? "voucher-message voucher-ok" : "voucher-message voucher-error"} role="status">{notice.kind === "ok" ? <Check size={14}/> : <X size={14}/>}{notice.text}</p>}
      </div>
    </section>

    <section className="console-section"><div className="section-title-row"><div><span className="section-index">02</span><div><h2>Models</h2><p>Active entries are live; inactive ones are hidden and return 404.</p></div></div><div className="row-action-group"><button className="button button-outline compact-button" type="button" onClick={() => void testAllModels()} disabled={testingAll || status === "loading"}>{testingAll ? <><Loader2 size={15} className="row-spinner"/> Testing…</> : <><FlaskConical size={15}/> Test all</>}</button><button className="button button-outline compact-button" type="button" onClick={() => void loadModels()} disabled={testingAll}><RefreshCw size={15}/> Refresh</button></div></div>
      {testNotice && <p className={testNotice.kind === "ok" ? "voucher-message voucher-ok" : "voucher-message voucher-error"} role="status">{testNotice.kind === "ok" ? <Check size={14}/> : <X size={14}/>}{testNotice.text}</p>}
      <div className="model-table-wrap">
        {status === "loading" && <div className="table-empty"><Loader2 size={19} className="row-spinner"/><strong>Loading models…</strong><p>Reading the catalogue.</p></div>}
        {status === "error" && <div className="table-empty"><X size={19}/><strong>Could not load models</strong><p>The catalogue is unavailable right now.</p></div>}
        {status === "ready" && (models.length === 0
          ? <div className="table-empty"><Layers size={19}/><strong>No models yet</strong><p>Add the first model above.</p></div>
          : (() => {
              const active = models.filter(m => m.status !== "inactive");
              const inactive = models.filter(m => m.status === "inactive");
              const row = (m: ModelRow) => <tr key={m.id} className={m.status === "inactive" ? "model-row-off" : ""}>
                <td><ProviderMark provider={m.provider}/></td>
                <td><strong>{m.displayName}</strong><small className="cell-sub"><code>{m.id}</code></small></td>
                <td>{m.node ? <code>{m.node}</code> : "—"}</td>
                <td><span className={m.status === "inactive" ? "md-status-tag md-status-tag-off" : "md-status-tag"}>{m.status === "inactive" ? "inactive" : "active"}</span></td>
                <td><span className="plan-list">{(m.accessPlans ?? []).map(p => <PlanMark key={p} plan={p} size={14}/>)}</span></td>
                <td><span className="cap-list">
                  {m.supportsVision && <span className="cap-badge" title="Vision"><Eye size={14}/></span>}
                  {m.supportsReasoning && <span className="cap-badge" title="Reasoning"><Brain size={14}/></span>}
                  {m.supportsTools && <span className="cap-badge" title="Tool call"><Wrench size={14}/></span>}
                  {m.supportsStreaming && <span className="cap-badge" title="Streaming"><AudioLines size={14}/></span>}
                  {!m.supportsVision && !m.supportsReasoning && !m.supportsTools && !m.supportsStreaming && <span className="cap-none">—</span>}
                </span></td>
                <td>
                  <span className="price-pair">
                    <span className="price-in">↓ {m.priceInputCredits.toLocaleString()}</span>
                    <span className="price-out">↑ {m.priceOutputCredits.toLocaleString()}</span>
                  </span>
                  {discountPercent(m) !== null && <span className="discount-badge">{discountPercent(m)}% OFF</span>}
                </td>
                <td><code>{m.upstreamModelId}</code></td>
                <td>{m.contextLength ? formatContext(m.contextLength) : "—"}</td>
                {/* Provenance: the operator needs to see at a glance which rows still carry an
                    unchecked price, without opening each one. */}
                <td><span className={`src-tag src-${m.source}`} title={
                  m.source === "official" ? "Read from the vendor's own page"
                    : m.source === "trusted" ? "Credible third party"
                      : "Not checked — the price may be wrong"
                }>{m.source}</span></td>
                <td><span className="row-actions">
                  {m.lastTestStatus && <span title={`Last test: ${m.lastTestStatus === "ok" ? "OK" : "Failed"}${m.lastTestAt ? " · " + m.lastTestAt : ""}`} className={m.lastTestStatus === "ok" ? "test-status test-ok" : "test-status test-fail"}>{m.lastTestStatus === "ok" ? "✓" : "✗"}</span>}
                  <button className="row-action" type="button" title="Test model" aria-label={`Test ${m.displayName}`} onClick={() => void testModel(m)} disabled={testingId === m.id || busyId === m.id}>{testingId === m.id ? <Loader2 size={14} className="row-spinner"/> : <FlaskConical size={14}/>}</button>
                  <button className="row-action" type="button" title="Edit" aria-label={`Edit ${m.displayName}`} onClick={() => startEdit(m)} disabled={busyId === m.id}><Pencil size={14}/></button>
                  <button className="row-action row-action-danger" type="button" title="Delete" aria-label={`Delete ${m.displayName}`} onClick={() => setConfirmRemove(m)} disabled={busyId === m.id}>{busyId === m.id ? <Loader2 size={14} className="row-spinner"/> : <Trash2 size={14}/>}</button>
                </span></td>
              </tr>;
              return <table className="model-table">
                <thead><tr><th style={{whiteSpace:"nowrap"}}>PROVIDER</th><th style={{whiteSpace:"nowrap"}}>MODEL</th><th style={{whiteSpace:"nowrap"}}>NODE</th><th style={{whiteSpace:"nowrap"}}>STATUS</th><th style={{whiteSpace:"nowrap"}}>PLANS</th><th style={{whiteSpace:"nowrap"}}>CAPABILITIES</th><th style={{whiteSpace:"nowrap"}}>PRICING /1M</th><th style={{whiteSpace:"nowrap"}}>UPSTREAM ID</th><th style={{whiteSpace:"nowrap"}}>CONTEXT</th><th style={{whiteSpace:"nowrap"}}>SOURCE</th><th style={{whiteSpace:"nowrap"}}></th></tr></thead>
                <tbody>
                  <tr className="model-group-head"><td colSpan={11}>Active · {active.length}</td></tr>
                  {active.length === 0
                    ? <tr className="model-group-empty"><td colSpan={11}>No active models</td></tr>
                    : active.map(row)}
                </tbody>
                <tbody>
                  <tr className="model-group-head model-group-head-off"><td colSpan={11}>Inactive · {inactive.length}</td></tr>
                  {inactive.length === 0
                    ? <tr className="model-group-empty"><td colSpan={11}>No inactive models</td></tr>
                    : inactive.map(row)}
                </tbody>
              </table>;
            })())}
      </div>
      <div className="table-note"><Server size={14}/> Routing is resolved server-side from this catalogue.</div>
    </section>

    <Modal
      open={confirmRemove !== null}
      tone="danger"
      title="Remove model"
      subtitle="Clients calling this id stop resolving immediately."
      busy={busyId !== null}
      onClose={() => setConfirmRemove(null)}
      footer={<>
        <button className="button button-outline compact-button" type="button" onClick={() => setConfirmRemove(null)} disabled={busyId !== null}>Cancel</button>
        <button
          className="button button-ink compact-button"
          type="button"
          disabled={busyId !== null}
          onClick={() => { if (confirmRemove) void remove(confirmRemove); }}
        >
          {busyId !== null ? <><Loader2 size={13} className="row-spinner"/> Removing…</> : "Remove model"}
        </button>
      </>}
    >
      {confirmRemove && <>
        <div className="modal-subject">
          <strong>{confirmRemove.displayName}</strong>
          <small><code>{confirmRemove.id}</code></small>
        </div>
        <div className="modal-danger-note"><AlertTriangle size={15}/>
          <span>Any request to <strong>{confirmRemove.id}</strong> will return <strong>404</strong> once this is removed.</span>
        </div>
      </>}
    </Modal>
  </div>;
}
