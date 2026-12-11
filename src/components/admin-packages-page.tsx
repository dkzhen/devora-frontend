"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Infinity as InfinityIcon, Layers, Loader2, Package, Plus, RefreshCw, Save, Search, Trash2, Users, X } from "lucide-react";
import { Modal } from "@/components/modal";
import { Select } from "@/components/select";
import { formatTokens } from "@/lib/tokens";
import { PlanMark } from "@/components/plan-mark";

/**
 * A package: a purchasable allowance bundle. `hard_cap` is a token ceiling that ends the
 * allowance; `unlimited` is an open allowance whose *rate* drops past a fair-use threshold.
 */
type PackageCategory = "hard_cap" | "unlimited";

type AdminPackage = {
  id: string;
  name: string;
  description: string;
  category: PackageCategory;
  tier: string;
  durationDays: number | null;
  tokenCap: string | null;
  fairUseCap: string | null;
  baseRpm: number | null;
  throttledRpm: number | null;
  baseConcurrency: number | null;
  throttledConcurrency: number | null;
  isPublic: boolean;
  isArchived: boolean;
  activeSubscriptions: number;
  expiredSubscriptions: number;
  /** The models this package's free allowance covers. */
  modelIds: string[];
};

type ModelOption = { id: string; name: string; provider: string; accessPlans: string[]; status: string };

/** One live subscription, joined to the account that holds it. */
type Subscriber = {
  userId: string;
  email: string;
  name: string;
  packageId: string;
  packageName: string;
  tier: string;
  startedAt: string;
  expiresAt: string | null;
  tokenCap: string | null;
  tokensUsed: string;
};

const CATEGORIES: { value: PackageCategory; label: string; hint: string }[] = [
  { value: "hard_cap", label: "Hard cap", hint: "A token ceiling. Reaching it ends the package; the account falls back to credits." },
  { value: "unlimited", label: "Unlimited (fair use)", hint: "No ceiling. Past the fair-use threshold the request rate drops, but it keeps serving." },
];

const TIERS = [
  { value: "STANDARD", label: "STANDARD" },
  { value: "SUBSCRIPTION", label: "SUBSCRIPTION" },
  { value: "SUPERUSER", label: "SUPERUSER" },
];

type ModelForm = {
  id: string;
  name: string;
  description: string;
  category: PackageCategory;
  tier: string;
  durationDays: string;
  tokenCap: string;
  fairUseCap: string;
  baseRpm: string;
  throttledRpm: string;
  baseConcurrency: string;
  throttledConcurrency: string;
  isArchived: boolean;
};

const EMPTY: ModelForm = {
  id: "", name: "", description: "", category: "hard_cap", tier: "SUBSCRIPTION",
  durationDays: "30", tokenCap: "", fairUseCap: "", baseRpm: "", throttledRpm: "20",
  baseConcurrency: "", throttledConcurrency: "",
  isArchived: false,
};

/** A pricing plan: a marketing card linked to a package. */
type PricingPlan = {
  id: string;
  displayName: string;
  displayDescription: string;
  features: string[];
  /** The single base price. Legacy column name kept for compatibility. */
  price: number;
  priceCredits: string;
  /** Rails this card accepts: IDR / CREDITS / USD. */
  paymentMethods: string[];
  packageId: string;
  packageName: string;
  /** Target capacity for live subscriptions of the linked package. null = unlimited. */
  stock: number | null;
  /** Live subscriptions of the linked package right now. */
  liveCount: number;
  /** liveCount >= stock (and stock not null). */
  soldOut: boolean;
  sortOrder: number;
  isPublic: boolean;
  createdAt: string;
  updatedAt: string;
};

/** Form state for creating/editing a pricing plan. */
type PlanForm = {
  displayName: string;
  displayDescription: string;
  features: string[];
  /** The single base price. Rendered in whichever currency the buyer picks. */
  price: string;
  /** Rails this card accepts. Empty is invalid — the form refuses to save. */
  paymentMethods: string[];
  packageId: string;
  /** Stock as string from the input. Meaningless when unlimited is true. */
  stock: string;
  unlimited: boolean;
  sortOrder: string;
  isPublic: boolean;
};

/** Rails a pricing card can accept. Order drives the checkbox list and the stored array. */
const PAYMENT_METHODS: { value: string; label: string; hint: string }[] = [
  { value: "IDR", label: "IDR", hint: "Rupiah — QRIS / bank transfer." },
  { value: "CREDITS", label: "Credits", hint: "Instant deduct from the account's credit balance." },
  { value: "USD", label: "USD", hint: "Crypto via CoinPayments (USDT / USDC)." },
];

const EMPTY_PLAN: PlanForm = {
  displayName: "", displayDescription: "", features: [],
  price: "0", paymentMethods: ["IDR"], packageId: "", stock: "", unlimited: true, sortOrder: "0", isPublic: true,
};

function slugifyPlan(input: string): string {
  return input.toLowerCase().normalize("NFKD").replace(/[^a-z0-9\s-]/g, "")
    .trim().replace(/[\s-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);
}

function slugify(input: string): string {
  return input.toLowerCase().normalize("NFKD").replace(/[^a-z0-9\s_-]/g, "")
    .trim().replace(/\s+/g, "_").replace(/[-_]+/g, "_").slice(0, 63);
}

export function AdminPackagesPage() {
  const { getToken } = useAuth();
  const [packages, setPackages] = useState<AdminPackage[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  // Subscribers load on their own request: a failure there must not blank the package table,
  // and the two are read from different joins.
  const [subscribers, setSubscribers] = useState<Subscriber[]>([]);
  const [subsStatus, setSubsStatus] = useState<"loading" | "ready" | "error">("loading");
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<AdminPackage | null>(null);
  const [form, setForm] = useState<ModelForm>(EMPTY);
  const [editing, setEditing] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false);
  /** Model ids the draft package covers. Required — a package with no models covers nothing. */
  const [modelIds, setModelIds] = useState<string[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelFilter, setModelFilter] = useState("");

  // ---- pricing plans state ----
  const [pricingPlans, setPricingPlans] = useState<PricingPlan[]>([]);
  const [plansStatus, setPlansStatus] = useState<"loading" | "ready" | "error">("loading");
  const [planForm, setPlanForm] = useState<PlanForm>(EMPTY_PLAN);
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [planModalOpen, setPlanModalOpen] = useState(false);
  const [savingPlan, setSavingPlan] = useState(false);
  const [planNotice, setPlanNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [confirmDeletePlan, setConfirmDeletePlan] = useState<PricingPlan | null>(null);
  const [planFeatureInput, setPlanFeatureInput] = useState("");

  const authHeaders = useCallback(async () => {
    const token = await getToken();
    return { Authorization: `Bearer ${token ?? ""}`, "content-type": "application/json" };
  }, [getToken]);

  const load = useCallback(async () => {
    setStatus("loading");
    try {
      const res = await fetch("/backend/api/v1/admin/packages", { headers: await authHeaders(), cache: "no-store" });
      if (!res.ok) { setStatus("error"); return; }
      const data = await res.json() as { packages?: AdminPackage[] };
      setPackages(Array.isArray(data.packages) ? data.packages : []);
      setStatus("ready");
    } catch { setStatus("error"); }
  }, [authHeaders]);

  useEffect(() => { void load(); }, [load]);

  /**
   * Who holds a package right now.
   *
   * Its own request rather than a field on the package list: one account may hold two packages,
   * so this is keyed by subscription, not by package, and a broken read here should not blank
   * the table above it.
   */
  const loadSubscribers = useCallback(async () => {
    setSubsStatus("loading");
    try {
      const res = await fetch("/backend/api/v1/admin/packages/subscribers", {
        headers: await authHeaders(), cache: "no-store",
      });
      if (!res.ok) { setSubsStatus("error"); return; }
      const data = await res.json() as { subscribers?: Subscriber[] };
      setSubscribers(Array.isArray(data.subscribers) ? data.subscribers : []);
      setSubsStatus("ready");
    } catch { setSubsStatus("error"); }
  }, [authHeaders]);

  useEffect(() => { void loadSubscribers(); }, [loadSubscribers]);

  // The model catalogue powers the coverage picker. Fetched once; the console's own admin
  // route already returns what the picker needs (id, name, provider).
  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/backend/api/v1/admin/models", { headers: await authHeaders(), cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json() as { models?: { id: string; displayName?: string; name?: string; provider: string; accessPlans?: string[]; status?: string }[] };
        setModels((Array.isArray(data.models) ? data.models : [])
          .map(m => ({
            id: m.id, name: m.displayName ?? m.name ?? m.id, provider: m.provider,
            accessPlans: Array.isArray(m.accessPlans) ? m.accessPlans : [],
            status: m.status ?? "active",
          })));
      } catch { /* the picker stays empty; the form refuses to save without a model */ }
    })();
  }, [authHeaders]);

  const startEdit = (p: AdminPackage) => {
    // Carry EVERY field the form can write. A field the row does not hand over is submitted as
    // the default, so a missing one silently rewrites the package.
    setForm({
      id: p.id, name: p.name, description: p.description, category: p.category, tier: p.tier,
      durationDays: p.durationDays === null ? "" : String(p.durationDays),
      tokenCap: p.tokenCap ?? "", fairUseCap: p.fairUseCap ?? "",
      baseRpm: p.baseRpm === null ? "" : String(p.baseRpm),
      throttledRpm: p.throttledRpm === null ? "" : String(p.throttledRpm),
      baseConcurrency: p.baseConcurrency === null ? "" : String(p.baseConcurrency),
      throttledConcurrency: p.throttledConcurrency === null ? "" : String(p.throttledConcurrency),
      isArchived: p.isArchived ?? false,
    });
    setModelIds(Array.isArray(p.modelIds) ? p.modelIds : []);
    setEditing(true);
    setNotice(null);
  };

  const resetForm = () => { setForm(EMPTY); setModelIds([]); setEditing(false); };

  const toggleModel = (id: string) => {
    setModelIds(prev => prev.includes(id) ? prev.filter(m => m !== id) : [...prev, id]);
  };

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    // Show models that (a) are active AND have SUBSCRIPTION in their access plans,
    // OR (b) are already selected — even if inactive or no longer SUBSCRIPTION.
    // Inactive models that aren't selected are hidden so they can't be added,
    // but selected ones stay visible so they can be unchecked.
    const visible = models.filter(m =>
      m.status === "active" && m.accessPlans.includes("SUBSCRIPTION")
      || modelIds.includes(m.id),
    );
    if (!q) return visible;
    return visible.filter(m => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q) || m.provider.toLowerCase().includes(q));
  }, [models, modelFilter, modelIds]);

  const submit = async () => {
    setNotice(null);
    const id = form.id.trim();
    const name = form.name.trim();
    if (!name) { setNotice({ kind: "error", text: "Give the package a name." }); return; }
    if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(id)) {
      setNotice({ kind: "error", text: "Id: 2-63 chars, lowercase letters, digits, underscore, hyphen." });
      return;
    }
    if (modelIds.length === 0) {
      setNotice({ kind: "error", text: "Select at least one model this package covers." }); return;
    }
    if (form.category === "hard_cap" && !form.tokenCap.trim()) {
      setNotice({ kind: "error", text: "A hard-cap package needs a token ceiling." }); return;
    }
    if (form.category === "unlimited" && !form.fairUseCap.trim()) {
      setNotice({ kind: "error", text: "An unlimited package needs a fair-use threshold." }); return;
    }

    setSaving(true);
    try {
      const res = await fetch(`/backend/api/v1/admin/packages/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: await authHeaders(),
        body: JSON.stringify({
          name, description: form.description.trim(), category: form.category, tier: form.tier,
          durationDays: form.durationDays.trim(), modelIds,
          tokenCap: form.category === "hard_cap" ? form.tokenCap.trim() : "",
          fairUseCap: form.category === "unlimited" ? form.fairUseCap.trim() : "",
          baseRpm: form.baseRpm.trim(), throttledRpm: form.throttledRpm.trim(),
          baseConcurrency: form.baseConcurrency.trim(), throttledConcurrency: form.throttledConcurrency.trim(),
          isArchived: form.isArchived,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        setNotice({ kind: "error", text: body?.error?.message ?? "Could not save the package." });
        return;
      }
      setNotice({ kind: "ok", text: `${name} saved.` });
      resetForm();
      await load();
    } catch {
      setNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally { setSaving(false); }
  };

  const remove = async (p: AdminPackage) => {
    setBusyId(p.id);
    try {
      const res = await fetch(`/backend/api/v1/admin/packages/${encodeURIComponent(p.id)}`, {
        method: "DELETE", headers: await authHeaders(),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        setNotice({ kind: "error", text: body?.error?.message ?? "Could not delete the package." });
        return;
      }
      setNotice({ kind: "ok", text: `${p.name} deleted.` });
      await load();
    } catch {
      setNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally { setBusyId(null); setConfirmDelete(null); }
  };

  // ---- pricing plans CRUD ----
  const loadPlans = useCallback(async () => {
    setPlansStatus("loading");
    try {
      const res = await fetch("/backend/api/v1/admin/pricing-plans", { headers: await authHeaders(), cache: "no-store" });
      if (!res.ok) { setPlansStatus("error"); return; }
      const data = await res.json() as { pricingPlans?: PricingPlan[] };
      setPricingPlans(Array.isArray(data.pricingPlans) ? data.pricingPlans : []);
      setPlansStatus("ready");
    } catch { setPlansStatus("error"); }
  }, [authHeaders]);

  useEffect(() => { void loadPlans(); }, [loadPlans]);

  const startEditPlan = (p: PricingPlan) => {
    setPlanForm({
      displayName: p.displayName,
      displayDescription: p.displayDescription,
      features: [...p.features],
      price: String(p.price),
      // A legacy card with no rails stored still reads as IDR (the reader's fallback),
      // so the checkbox list matches what checkout will actually offer.
      paymentMethods: p.paymentMethods?.length ? p.paymentMethods : ["IDR"],
      packageId: p.packageId,
      stock: p.stock === null ? "" : String(p.stock),
      unlimited: p.stock === null,
      sortOrder: String(p.sortOrder),
      isPublic: p.isPublic,
    });
    setEditingPlanId(p.id);
    setPlanModalOpen(true);
    setPlanNotice(null);
  };

  const resetPlanForm = () => {
    setPlanForm(EMPTY_PLAN);
    setEditingPlanId(null);
    setPlanModalOpen(false);
    setPlanNotice(null);
    setPlanFeatureInput("");
  };

  const addFeature = () => {
    const f = planFeatureInput.trim();
    if (!f) return;
    setPlanForm(prev => ({ ...prev, features: [...prev.features, f] }));
    setPlanFeatureInput("");
  };

  const removeFeature = (idx: number) => {
    setPlanForm(prev => ({ ...prev, features: prev.features.filter((_, i) => i !== idx) }));
  };

  const submitPlan = async () => {
    setPlanNotice(null);
    const displayName = planForm.displayName.trim();
    if (!displayName) { setPlanNotice({ kind: "error", text: "Give the plan a display name." }); return; }
    if (!planForm.packageId) { setPlanNotice({ kind: "error", text: "Select a package to link." }); return; }
    if (planForm.paymentMethods.length === 0) {
      setPlanNotice({ kind: "error", text: "Pick at least one payment method." });
      return;
    }
    // Stock must be a non-negative whole number unless the card is unlimited.
    let stockPayload: number | null = null;
    if (!planForm.unlimited) {
      const n = Number(planForm.stock.trim());
      if (planForm.stock.trim() === "" || !Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
        setPlanNotice({ kind: "error", text: "Stock must be a whole number of 0 or more, or enable Unlimited." });
        return;
      }
      stockPayload = n;
    }

    // One price, sent as both the new and legacy field names so an older backend
    // still receives a value it understands.
    const payload = {
      displayName,
      displayDescription: planForm.displayDescription.trim(),
      features: planForm.features,
      price: planForm.price.trim() || "0",
      paymentMethods: planForm.paymentMethods,
      packageId: planForm.packageId,
      stock: stockPayload,
      sortOrder: planForm.sortOrder.trim() || "0",
      isPublic: planForm.isPublic,
    };

    setSavingPlan(true);
    try {
      const url = editingPlanId
        ? `/backend/api/v1/admin/pricing-plans/${encodeURIComponent(editingPlanId)}`
        : "/backend/api/v1/admin/pricing-plans";
      const method = editingPlanId ? "PATCH" : "POST";
      const res = await fetch(url, { method, headers: await authHeaders(), body: JSON.stringify(payload) });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        setPlanNotice({ kind: "error", text: body?.error?.message ?? "Could not save the pricing plan." });
        return;
      }
      setPlanNotice({ kind: "ok", text: `${displayName} saved.` });
      resetPlanForm();
      await loadPlans();
    } catch {
      setPlanNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally { setSavingPlan(false); }
  };

  const removePlan = async (p: PricingPlan) => {
    setBusyId(p.id);
    try {
      const res = await fetch(`/backend/api/v1/admin/pricing-plans/${encodeURIComponent(p.id)}`, {
        method: "DELETE", headers: await authHeaders(),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        setPlanNotice({ kind: "error", text: body?.error?.message ?? "Could not delete the pricing plan." });
        return;
      }
      setPlanNotice({ kind: "ok", text: `${p.displayName} deleted.` });
      await loadPlans();
    } catch {
      setPlanNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally { setBusyId(null); setConfirmDeletePlan(null); }
  };

  /** Package options for the plan form's select dropdown. */
  const packageOptions = useMemo(() => {
    // Exclude packages already linked to another pricing plan — one card per package.
    // When editing, allow the plan's own package to stay in the list.
    const usedPackageIds = new Set(
      pricingPlans.filter(p => p.id !== editingPlanId).map(p => p.packageId)
    );
    return packages
      .filter(p => !usedPackageIds.has(p.id) && !p.isArchived)
      .map(p => ({ value: p.id, label: `${p.name} (${p.tier})` }));
  }, [packages, pricingPlans, editingPlanId]);

  const field = (label: string, key: Exclude<keyof ModelForm, "isArchived" | "category">, placeholder: string, hint?: string) =>
    <label className="admin-field">
      <span>{label}</span>
      <input value={form[key]} placeholder={placeholder}
        onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))} />
      {hint && <small>{hint}</small>}
    </label>;

  return <div className="page-stack">
    <div className="page-heading">
      <div>
        <div className="eyebrow small-eyebrow"><Package size={14}/> ADMIN / PACKAGES</div>
        <h1>Packages</h1>
        <p>Allowance bundles a subscription grants: a hard token ceiling, or an unlimited one that throttles past fair use.</p>
      </div>
    </div>

    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">01</span><div><h2>{editing ? `Edit ${form.id}` : "Create a package"}</h2><p>Id is fixed once a voucher points at it.</p></div></div>
        {editing && <button className="button button-outline compact-button" type="button" onClick={resetForm}><X size={15}/> Cancel edit</button>}
      </div>

      <div className="admin-subfield">
        <span className="admin-subfield-label">Category</span>
        <p className="admin-subfield-hint">Decides which allowance field applies, and what happens when it runs out.</p>
        <div className="kind-tiles">
          {CATEGORIES.map(c => <button key={c.value} type="button"
            className={form.category === c.value ? "kind-tile kind-tile-on" : "kind-tile"}
            aria-pressed={form.category === c.value}
            onClick={() => setForm(f => ({ ...f, category: c.value }))}>
            <span className="kind-tile-flag">{form.category === c.value ? "SELECTED" : ""}</span>
            <strong>{c.label}</strong><small>{c.hint}</small>
          </button>)}
        </div>
      </div>

      <div className="admin-form">
        <label className="admin-field">
          <span>Name</span>
          <input value={form.name} placeholder="Unlimited Tokens"
            onChange={e => setForm(f => ({
              ...f, name: e.target.value,
              id: editing ? f.id : slugify(e.target.value) + (f.durationDays ? `_${f.durationDays}d` : ""),
            }))} />
          <small>Shown to users.</small>
        </label>
        <label className="admin-field">
          <span>Id</span>
          <input value={form.id} placeholder="unlimited_tokens_30d" disabled={editing}
            onChange={e => setForm(f => ({ ...f, id: slugify(e.target.value) }))} />
          <small>{editing ? "Fixed — vouchers reference it." : "Lowercase, digits, _ / -."}</small>
        </label>
      </div>

      <div className="admin-form">
        {field("Description", "description", "Unlimited requests, fair-use 200M then rate-limited.", "Optional. One line.")}
      </div>

      <div className="admin-form">
        {field("Duration (days)", "durationDays", "30", "Empty = lifetime. Counted from each subscription's start.")}
        <label className="admin-field">
          <span>Tier granted</span>
          <Select label="Tier granted" value={form.tier} onChange={v => setForm(f => ({ ...f, tier: v }))} options={TIERS} />
          <small>Raises the account's model reach while live.</small>
        </label>
      </div>

      {/* The ceiling is a raw digit string, and reading "200000000" to know it is 200M is a
          count-zeroes chore. State the reading under the field as it is typed. */}
      <div className="admin-form">
        {form.category === "hard_cap"
          ? field("Token ceiling", "tokenCap", "200000000", "Total tokens this package serves, then it ends.")
          : field("Fair-use threshold", "fairUseCap", "200000000", "Past this, the request rate drops (does not end).")}
      </div>
      <p className="admin-scale-note" aria-live="polite">
        {(() => {
          const raw = (form.category === "hard_cap" ? form.tokenCap : form.fairUseCap).trim();
          const n = Number(raw);
          if (raw === "" || !/^\d+$/.test(raw) || !Number.isFinite(n)) {
            return <><strong>—</strong> Enter a whole number of tokens.</>;
          }
          return <><strong>{formatTokens(n)}</strong> tokens{n >= 1_000_000 ? <> · {n.toLocaleString("en-US")}</> : null}</>;
        })()}
      </p>

      <div className="admin-form">
        {field("Base RPM", "baseRpm", "empty = unlimited", "Requests per minute before fair use.")}
        {form.category === "unlimited"
          ? field("Throttled RPM", "throttledRpm", "20", "Requests per minute past fair use.")
          : <label className="admin-field"><span>Throttled RPM</span><input value="" placeholder="n/a for hard cap" disabled /><small>A hard cap ends; it has no throttled leg.</small></label>}
      </div>

      <div className="admin-form">
        {field("Base concurrent", "baseConcurrency", "empty = unlimited", "Simultaneous in-flight requests before fair use.")}
        {form.category === "unlimited"
          ? field("Throttled concurrent", "throttledConcurrency", "empty = unlimited", "Simultaneous in-flight requests past fair use.")
          : <label className="admin-field"><span>Throttled concurrent</span><input value="" placeholder="n/a for hard cap" disabled /><small>A hard cap ends; it has no throttled leg.</small></label>}
      </div>

      {/* Coverage. A package's free allowance applies to exactly these models — a model not
          listed falls through to credits (or an event / a zero-priced model, which stay free). */}
      <div className="admin-subfield pkg-models">
        <span className="admin-subfield-label">Models covered <em>{modelIds.length} selected</em></span>
        <p className="admin-subfield-hint">The free allowance applies only to these models. Anything else bills to credits — events and zero-priced models stay free regardless.</p>
        <div className="pkg-models-toolbar">
          <label className="pkg-models-search"><Search size={15}/><input value={modelFilter} onChange={e => setModelFilter(e.target.value)} placeholder="Filter models…" aria-label="Filter models"/></label>
          <div className="pkg-models-actions">
            <button className="button button-outline compact-button" type="button" onClick={() => setModelIds(filteredModels.filter(m => m.status === "active").map(m => m.id))}>Select all</button>
            <button className="button button-outline compact-button" type="button" onClick={() => setModelIds([])} disabled={modelIds.length === 0}>Clear</button>
          </div>
        </div>
        <div className="pkg-models-list">
          {models.length === 0 && <div className="table-empty"><Layers size={18}/><strong>No models in the catalogue</strong><p>Add models first.</p></div>}
          {models.length > 0 && filteredModels.length === 0 && <div className="table-empty"><Search size={18}/><strong>No model matches “{modelFilter}”</strong></div>}
          {filteredModels.map(m => {
            const isSelected = modelIds.includes(m.id);
            const hasSub = m.accessPlans.includes("SUBSCRIPTION");
            const isInactive = m.status !== "active";
            // Selected but inactive: red background — the model is stuck in this
            // package and can be unchecked, but can't be re-added once removed.
            // Selected but no SUBSCRIPTION: amber (legacy pick, still active).
            const rowClass = isSelected
              ? `pkg-model-row pkg-model-row-on${isInactive ? " pkg-model-row-inactive" : !hasSub ? " pkg-model-row-stale" : ""}`
              : "pkg-model-row";
            return <label key={m.id} className={rowClass}>
              <input type="checkbox" checked={isSelected} onChange={() => toggleModel(m.id)}/>
              <span className="pkg-model-check">{isSelected ? <Check size={12}/> : null}</span>
              <span className="pkg-model-copy"><strong>{m.name}</strong><small><code>{m.id}</code> · {m.provider}{isInactive ? " · inactive" : ""}</small></span>
              {m.accessPlans.length > 0 && <span className="pkg-model-plans">{m.accessPlans.map(p => <span key={p} className="plan-tag">{p}</span>)}</span>}
            </label>;
          })}
        </div>
      </div>

      <div className="admin-subfield">
        <span className="admin-subfield-label">Archive</span>
        <p className="admin-subfield-hint">Archived packages stay in the database but are hidden from the pricing-card linked-package dropdown.</p>
        <div className="toggle-row" style={{ cursor: "pointer" }} onClick={() => setForm(f => ({ ...f, isArchived: !f.isArchived }))}>
          <span className={"toggle" + (form.isArchived ? " toggle-on" : "")} />
          <span className="toggle-label"><strong>{form.isArchived ? "Archived" : "Active"}</strong><small>Archive a package when it's no longer sold but can't be deleted.</small></span>
        </div>
      </div>

      <div className="admin-actions">
        <button className="button button-ink" type="button" onClick={() => void submit()} disabled={saving}>
          {saving ? <><Loader2 size={15} className="row-spinner"/> Saving…</> : <>{editing ? "Save package" : "Create package"} <Save size={16}/></>}
        </button>
        {notice && <p className={notice.kind === "ok" ? "voucher-message voucher-ok" : "voucher-message voucher-error"} role="status">
          {notice.kind === "ok" ? <Check size={14}/> : <X size={14}/>}{notice.text}
        </p>}
      </div>
    </section>

    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">02</span><div><h2>All packages</h2><p>What subscriptions can grant.</p></div></div>
        <button className="button button-outline compact-button" type="button" onClick={() => { void load(); void loadSubscribers(); }}><RefreshCw size={15}/> Refresh</button>
      </div>

      <div className="model-table-wrap">
        {status === "loading" && <div className="table-empty"><Loader2 size={19} className="row-spinner"/><strong>Loading packages…</strong></div>}
        {status === "error" && <div className="table-empty"><X size={19}/><strong>Could not load packages</strong></div>}
        {status === "ready" && packages.length === 0 && <div className="table-empty">
          <Layers size={19}/><strong>No packages yet</strong><p>Create the first one above.</p>
        </div>}
        {status === "ready" && packages.length > 0 && <table className="model-table table-events">
          <thead><tr>
            <th>PACKAGE</th><th>CATEGORY</th><th>TIER</th><th>ALLOWANCE</th><th style={{minWidth:"90px"}}>RPM</th><th style={{minWidth:"90px"}}>CONCURRENT</th><th>MODELS</th><th>DURATION</th><th>LIVE</th><th>EXPIRED</th><th></th>
          </tr></thead>
          <tbody>{packages.filter(p => !p.isArchived).map(p => <tr key={p.id}>
            <td>
              <strong>{p.name}</strong>
              <small className="cell-sub"><code>{p.id}</code></small>
            </td>
            <td><span className="kind-tag">{CATEGORIES.find(c => c.value === p.category)?.label ?? p.category}</span></td>
            <td><span className="plan-tag">{p.tier}</span></td>
            <td className="cell-num">
              {p.category === "hard_cap"
                ? <>cap {formatTokens(Number(p.tokenCap ?? 0))}</>
                : <>fair {formatTokens(Number(p.fairUseCap ?? 0))}</>}
            </td>
            <td className="cell-num">
              <span style={{display:"inline-flex",alignItems:"center",gap:"2px",whiteSpace:"nowrap"}}>
                {p.baseRpm === null && p.throttledRpm === null ? <InfinityIcon size={16}/>
                  : p.baseRpm === null && p.throttledRpm !== null ? <><InfinityIcon size={16}/> → {p.throttledRpm}</>
                  : p.baseRpm !== null && p.throttledRpm !== null ? <>{p.baseRpm} → {p.throttledRpm}</>
                  : p.baseRpm ?? <InfinityIcon size={16}/>}
              </span></td>
              <td className="cell-num">
                <span style={{display:"inline-flex",alignItems:"center",gap:"2px",whiteSpace:"nowrap"}}>
                  {p.baseConcurrency === null && p.throttledConcurrency === null ? <InfinityIcon size={16}/>
                    : p.baseConcurrency === null && p.throttledConcurrency !== null ? <><InfinityIcon size={16}/> → {p.throttledConcurrency}</>
                    : p.baseConcurrency !== null && p.throttledConcurrency !== null ? <>{p.baseConcurrency} → {p.throttledConcurrency}</>
                    : p.baseConcurrency ?? <InfinityIcon size={16}/>}
                </span>
              </td>
            <td className="cell-num">
              <span title={p.modelIds.join(", ")}>{p.modelIds.length}</span>
              <small className="cell-sub">{p.modelIds.length === 1 ? "model" : "models"}</small>
            </td>
            <td className="cell-num">{p.durationDays === null ? "lifetime" : `${p.durationDays}d`}</td>
            <td className="cell-num">{p.activeSubscriptions}</td>
            <td className="cell-num cell-muted">{p.expiredSubscriptions}</td>
            <td>
              <span className="row-actions">
                <button className="row-action" type="button" title="Edit" aria-label={`Edit ${p.name}`} onClick={() => startEdit(p)} disabled={busyId === p.id}><Save size={14}/></button>
                <button className="row-action row-action-danger" type="button" title="Delete" aria-label={`Delete ${p.name}`} onClick={() => setConfirmDelete(p)} disabled={busyId === p.id}>
                  {busyId === p.id ? <Loader2 size={14} className="row-spinner"/> : <Trash2 size={14}/>}
                </button>
              </span>
            </td>
          </tr>)}</tbody>
        </table>}
      </div>

      {/* ---- Archived packages (collapsed by default) ---- */}
      {status === "ready" && packages.some(p => p.isArchived) && (
        <div style={{ marginTop: 16 }}>
          <button type="button" onClick={() => setArchivedOpen(v => !v)}
            style={{ display: "flex", alignItems: "center", gap: 6, background: "none", border: "none", cursor: "pointer", color: "var(--muted)", fontSize: "var(--fs-small)", fontWeight: 600, padding: "8px 0" }}>
            {archivedOpen ? <ChevronDown size={15}/> : <ChevronRight size={15}/>}
            Archived ({packages.filter(p => p.isArchived).length})
          </button>
          {archivedOpen && (
            <div className="model-table-wrap" style={{ opacity: 0.7 }}>
              <table className="model-table table-events">
                <thead><tr>
                  <th>PACKAGE</th><th>CATEGORY</th><th>TIER</th><th>ALLOWANCE</th><th style={{minWidth:"90px"}}>RPM</th><th style={{minWidth:"90px"}}>CONCURRENT</th><th>MODELS</th><th>DURATION</th><th>LIVE</th><th>EXPIRED</th><th></th>
                </tr></thead>
                <tbody>{packages.filter(p => p.isArchived).map(p => <tr key={p.id}>
                  <td>
                    <strong>{p.name}</strong>
                    <small className="cell-sub"><code>{p.id}</code></small>
                  </td>
                  <td><span className="kind-tag">{CATEGORIES.find(c => c.value === p.category)?.label ?? p.category}</span></td>
                  <td><span className="plan-tag">{p.tier}</span></td>
                  <td className="cell-num">
                    {p.category === "hard_cap"
                      ? <>cap {formatTokens(Number(p.tokenCap ?? 0))}</>
                      : <>fair {formatTokens(Number(p.fairUseCap ?? 0))}</>}
                  </td>
                  <td className="cell-num">
                    <span style={{display:"inline-flex",alignItems:"center",gap:"2px",whiteSpace:"nowrap"}}>
                      {p.baseRpm === null && p.throttledRpm === null ? <InfinityIcon size={16}/>
                        : p.baseRpm === null && p.throttledRpm !== null ? <><InfinityIcon size={16}/> → {p.throttledRpm}</>
                        : p.baseRpm !== null && p.throttledRpm !== null ? <>{p.baseRpm} → {p.throttledRpm}</>
                        : p.baseRpm ?? <InfinityIcon size={16}/>}
                    </span></td>
                    <td className="cell-num">
                      <span style={{display:"inline-flex",alignItems:"center",gap:"2px",whiteSpace:"nowrap"}}>
                        {p.baseConcurrency === null && p.throttledConcurrency === null ? <InfinityIcon size={16}/>
                          : p.baseConcurrency === null && p.throttledConcurrency !== null ? <><InfinityIcon size={16}/> → {p.throttledConcurrency}</>
                          : p.baseConcurrency !== null && p.throttledConcurrency !== null ? <>{p.baseConcurrency} → {p.throttledConcurrency}</>
                          : p.baseConcurrency ?? <InfinityIcon size={16}/>}
                      </span>
                    </td>
                  <td className="cell-num">
                    <span title={p.modelIds.join(", ")}>{p.modelIds.length}</span>
                    <small className="cell-sub">{p.modelIds.length === 1 ? "model" : "models"}</small>
                  </td>
                  <td className="cell-num">{p.durationDays === null ? "lifetime" : `${p.durationDays}d`}</td>
                  <td className="cell-num">{p.activeSubscriptions}</td>
                  <td className="cell-num cell-muted">{p.expiredSubscriptions}</td>
                  <td>
                    <span className="row-actions">
                      <button className="row-action" type="button" title="Edit" aria-label={`Edit ${p.name}`} onClick={() => startEdit(p)} disabled={busyId === p.id}><Save size={14}/></button>
                      <button className="row-action row-action-danger" type="button" title="Delete" aria-label={`Delete ${p.name}`} onClick={() => setConfirmDelete(p)} disabled={busyId === p.id}>
                        {busyId === p.id ? <Loader2 size={14} className="row-spinner"/> : <Trash2 size={14}/>}
                      </button>
                    </span>
                  </td>
                </tr>)}</tbody>
              </table>
            </div>
          )}
        </div>
      )}
      <div className="table-note"><AlertTriangle size={14}/> Deleting a package a voucher references is refused — retarget the voucher first.</div>
    </section>

    {/* ---- Pricing cards: marketing layer over packages ---- */}
    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">03</span><div><h2>Pricing cards</h2><p>Marketing cards linked to packages — what the public pricing page shows.</p></div></div>
      </div>
      <div className="accounts-actions-row">
        <span style={{display:"flex",gap:8,alignItems:"center"}}>
          <button className="button button-outline compact-button" type="button" onClick={() => void loadPlans()}><RefreshCw size={15}/> Refresh</button>
          <button className="button button-ink compact-button" type="button" onClick={() => { setPlanForm(EMPTY_PLAN); setEditingPlanId(null); setPlanModalOpen(true); setPlanNotice(null); setPlanFeatureInput(""); }}><Plus size={15}/> Create pricing card</button>
        </span>
      </div>

      {planNotice && <p className={planNotice.kind === "ok" ? "voucher-message voucher-ok" : "voucher-message voucher-error"} role="status">
        {planNotice.kind === "ok" ? <Check size={14}/> : <X size={14}/>}{planNotice.text}
      </p>}

      <div className="model-table-wrap">
        {plansStatus === "loading" && <div className="table-empty"><Loader2 size={19} className="row-spinner"/><strong>Loading pricing cards…</strong></div>}
        {plansStatus === "error" && <div className="table-empty"><X size={19}/><strong>Could not load pricing cards</strong></div>}
        {plansStatus === "ready" && pricingPlans.length === 0 && <div className="table-empty">
          <Layers size={19}/><strong>No pricing cards yet</strong><p>Create one to show it on the public pricing page.</p>
        </div>}
        {plansStatus === "ready" && pricingPlans.length > 0 && <table className="model-table table-events">
          <thead><tr>
            <th style={{whiteSpace:"nowrap"}}>DISPLAY NAME</th><th>PACKAGE</th><th style={{whiteSpace:"nowrap"}}>PRICE</th><th style={{whiteSpace:"nowrap"}}>PAYMENT METHODS</th><th style={{whiteSpace:"nowrap", textAlign:"center"}}>STOCK</th><th>SORT</th><th>PUBLIC</th><th></th>
          </tr></thead>
          <tbody>{pricingPlans.map(p => <tr key={p.id}>
            <td>
              <strong>{p.displayName}</strong>
              <small className="cell-sub"><code>{p.id}</code></small>
            </td>
            <td>
              <strong>{p.packageName}</strong>
              <small className="cell-sub"><code>{p.packageId}</code></small>
            </td>
            <td className="cell-num">
              {p.price > 0 ? `Rp ${p.price.toLocaleString("id-ID")}` : <span className="cell-muted">free</span>}
            </td>
            <td>
              {(p.paymentMethods?.length ? p.paymentMethods : ["IDR"]).map(m => (
                <span key={m} className="plan-tag" style={{ marginRight: 4 }}>{m}</span>
              ))}
            </td>
            <td style={{ textAlign: "center" }}>{(() => {
              if (p.stock === null || p.stock === undefined) {
                return <span title="Unlimited — no stock cap"><InfinityIcon size={14}/></span>;
              }
              const remaining = Math.max(0, p.stock - p.liveCount);
              return <span
                title={`${p.liveCount} live of ${p.stock} slots`}
                style={p.soldOut ? { color: "#7a2320", fontWeight: 700 } : undefined}
              >{remaining}</span>;
            })()}</td>
            <td className="cell-num">{p.sortOrder}</td>
            <td>{p.isPublic ? <span className="plan-tag">public</span> : <span className="cell-muted">hidden</span>}</td>
            <td>
              <span className="row-actions">
                <button className="row-action" type="button" title="Edit" aria-label={`Edit ${p.displayName}`} onClick={() => startEditPlan(p)} disabled={busyId === p.id}><Save size={14}/></button>
                <button className="row-action row-action-danger" type="button" title="Delete" aria-label={`Delete ${p.displayName}`} onClick={() => setConfirmDeletePlan(p)} disabled={busyId === p.id}>
                  {busyId === p.id ? <Loader2 size={14} className="row-spinner"/> : <Trash2 size={14}/>}
                </button>
              </span>
            </td>
          </tr>)}</tbody>
        </table>}
      </div>
      <div className="table-note"><AlertTriangle size={14}/> A pricing card is marketing copy over a package. Deleting it does not affect the package or any subscriptions.</div>
    </section>

    {/* Create / edit pricing plan modal */}
    <Modal open={planModalOpen} title={editingPlanId ? "Edit pricing card" : "Create pricing card"}
      subtitle={editingPlanId ? editingPlanId : slugifyPlan(planForm.displayName) || "auto-generated id"}
      onClose={resetPlanForm} wide
      footer={<>
        <button className="button button-outline" type="button" onClick={resetPlanForm}>Cancel</button>
        <button className="button button-ink compact-button" type="button" onClick={() => void submitPlan()} disabled={savingPlan}>
          {savingPlan ? <><Loader2 size={15} className="row-spinner"/> Saving…</> : <>{editingPlanId ? "Save card" : "Create card"} <Save size={15}/></>}
        </button>
      </>}>
      {planNotice && <p className={planNotice.kind === "ok" ? "voucher-message voucher-ok" : "voucher-message voucher-error"} role="status" style={{ marginBottom: 12 }}>
        {planNotice.kind === "ok" ? <Check size={14}/> : <X size={14}/>}{planNotice.text}
      </p>}
      <div className="admin-form">
        <label className="admin-field">
          <span>Display name</span>
          <input value={planForm.displayName} placeholder="Starter Plan"
            onChange={e => setPlanForm(f => ({ ...f, displayName: e.target.value }))} />
          <small>Shown as the card title on the public pricing page.</small>
        </label>
      </div>
      <div className="admin-form">
        <label className="admin-field">
          <span>Display description</span>
          <textarea value={planForm.displayDescription} placeholder="Perfect for getting started with AI APIs."
            rows={2}
            onChange={e => setPlanForm(f => ({ ...f, displayDescription: e.target.value }))} />
          <small>One or two lines under the title.</small>
        </label>
      </div>

      {/* Features: a tag editor — type a feature, press Enter or click Add. */}
      <div className="admin-subfield">
        <span className="admin-subfield-label">Features <em>{planForm.features.length} listed</em></span>
        <p className="admin-subfield-hint">Bullet points shown on the card. Type one and press Enter.</p>
        <div className="pkg-models-toolbar">
          <input value={planFeatureInput}
            onChange={e => setPlanFeatureInput(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); addFeature(); } }}
            placeholder="Add a feature…"
            className="admin-field-input"
            style={{ flex: 1, height: 36, padding: "0 10px", border: "1.5px solid #d8d1c5", background: "#fff", fontSize: "var(--fs-small)" }}
          />
          <button className="button button-outline compact-button" type="button" onClick={addFeature} disabled={!planFeatureInput.trim()}><Plus size={14}/> Add</button>
        </div>
        {planForm.features.length > 0 && <div className="plan-features-list">
          {planForm.features.map((f, idx) => <span key={idx} className="plan-feature-chip">
            <Check size={11}/> {f}
            <button type="button" onClick={() => removeFeature(idx)} aria-label="Remove feature"><X size={11}/></button>
          </span>)}
        </div>}
      </div>

      {/* Payment methods: a multi-select. The card accepts every rail ticked here. */}
      <div className="admin-subfield">
        <span className="admin-subfield-label">Payment methods <em>{planForm.paymentMethods.length} selected</em></span>
        <p className="admin-subfield-hint">Every ticked rail is offered at checkout. The buyer picks one; the price above is shown in that currency.</p>
        <div className="pkg-models-list">
          {PAYMENT_METHODS.map(m => {
            const on = planForm.paymentMethods.includes(m.value);
            return <label key={m.value} className={on ? "pkg-model-row pkg-model-row-on" : "pkg-model-row"}>
              <input type="checkbox" checked={on}
                onChange={() => setPlanForm(f => ({
                  ...f,
                  paymentMethods: on
                    ? f.paymentMethods.filter(v => v !== m.value)
                    : PAYMENT_METHODS.filter(x => x.value === m.value || f.paymentMethods.includes(x.value)).map(x => x.value),
                }))} />
              <span className="pkg-model-check">{on ? <Check size={12}/> : null}</span>
              <span className="pkg-model-copy"><strong>{m.label}</strong><small>{m.hint}</small></span>
            </label>;
          })}
        </div>
      </div>
      <div className="admin-form">
        <label className="admin-field">
          <span>Price</span>
          <input value={planForm.price} placeholder="75000" type="number" min={0}
            onChange={e => setPlanForm(f => ({ ...f, price: e.target.value }))} />
          <small>0 = free. Shown as IDR, Credits or USD depending on the method the buyer picks.</small>
        </label>
      </div>
      {(() => {
        const linked = packages.find(p => p.id === planForm.packageId);
        const live = linked?.activeSubscriptions ?? 0;
        const stockNum = Number(planForm.stock);
        const stockValid = Number.isFinite(stockNum) && Number.isInteger(stockNum) && stockNum >= 0;
        const wouldBeSoldOut = !planForm.unlimited && stockValid && live >= stockNum;
        return <div className="admin-form">
          <label className="admin-field">
            <span>Stock</span>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <input
                value={planForm.unlimited ? "" : planForm.stock}
                placeholder="e.g. 10"
                type="number"
                min={0}
                disabled={planForm.unlimited}
                onChange={e => setPlanForm(f => ({ ...f, stock: e.target.value }))}
              />
              <label className="toggle-row" style={{ cursor: "pointer", flexShrink: 0 }}
                onClick={() => setPlanForm(f => ({ ...f, unlimited: !f.unlimited }))}>
                <span className={"toggle" + (planForm.unlimited ? " toggle-on" : "")} />
                <span className="toggle-label"><strong>Unlimited</strong><small>No stock cap.</small></span>
              </label>
            </div>
            <small>
              Capacity for <strong>{linked?.name ?? "the linked package"}</strong>.
              {" "}Live subscriptions right now: <strong>{live}</strong>.
              {" "}Stock is not reduced by pending orders — it reflects live subscriptions.
            </small>
            {wouldBeSoldOut && (
              <p className="voucher-message voucher-error" role="status" style={{ marginTop: 8 }}>
                <AlertTriangle size={14}/>
                This package will be <strong>out of stock immediately</strong>: {live} live subscription{live === 1 ? "" : "s"} already exceeds the stock of {stockNum}.
              </p>
            )}
          </label>
        </div>;
      })()}
      <div className="admin-form">
        <label className="admin-field">
          <span>Linked package</span>
          <Select label="Linked package" value={planForm.packageId}
            onChange={v => setPlanForm(f => ({ ...f, packageId: v }))}
            options={packageOptions} placeholder="Select a package…" />
          <small>The package provides the actual entitlement.</small>
        </label>
        <label className="admin-field">
          <span>Sort order</span>
          <input value={planForm.sortOrder} placeholder="0" type="number"
            onChange={e => setPlanForm(f => ({ ...f, sortOrder: e.target.value }))} />
          <small>Lower = appears first on the pricing page.</small>
        </label>
      </div>
      <div className="admin-form">
        <label className="admin-field">
          <span>Public</span>
          <div className="toggle-row" style={{ cursor: "pointer" }} onClick={() => setPlanForm(f => ({ ...f, isPublic: !f.isPublic }))}>
            <span className={"toggle" + (planForm.isPublic ? " toggle-on" : "")} />
            <span className="toggle-label"><strong>{planForm.isPublic ? "Visible" : "Hidden"}</strong><small>Hidden cards don't appear on the public page.</small></span>
          </div>
        </label>
      </div>
    </Modal>

    {/* Delete pricing plan confirmation */}
    <Modal open={confirmDeletePlan !== null} tone="danger" title="Delete this pricing card?"
      subtitle={confirmDeletePlan ? confirmDeletePlan.id : ""} onClose={() => setConfirmDeletePlan(null)}
      footer={<>
        <button className="button button-outline" type="button" onClick={() => setConfirmDeletePlan(null)}>Cancel</button>
        <button className="button button-ink compact-button" type="button" onClick={() => confirmDeletePlan && void removePlan(confirmDeletePlan)} disabled={busyId !== null}>
          {busyId !== null ? <Loader2 size={15} className="row-spinner"/> : <Trash2 size={15}/>} Delete
        </button>
      </>}>
      {confirmDeletePlan && <div className="events-dialog">
        <p><AlertTriangle size={15}/> <span><strong>{confirmDeletePlan.displayName}</strong> will be removed from the public pricing page. The linked package and any subscriptions are unaffected.</span></p>
        <div className="modal-danger-note">
          <strong>Cannot be undone</strong>
          <span>The card stops appearing on the pricing page immediately. Recreate it if needed.</span>
        </div>
      </div>}
    </Modal>

    {/* Delete package confirmation */}
    <Modal open={confirmDelete !== null} tone="danger" title="Delete this package?"
      subtitle={confirmDelete ? confirmDelete.id : ""} onClose={() => setConfirmDelete(null)}
      footer={<>
        <button className="button button-outline" type="button" onClick={() => setConfirmDelete(null)}>Cancel</button>
        <button className="button button-ink compact-button" type="button" onClick={() => confirmDelete && void remove(confirmDelete)} disabled={busyId !== null}>
          {busyId !== null ? <Loader2 size={15} className="row-spinner"/> : <Trash2 size={15}/>} Delete
        </button>
      </>}>
      {confirmDelete && <div className="events-dialog">
        <p><AlertTriangle size={15}/> <span><strong>{confirmDelete.name}</strong> will stop being grantable. {confirmDelete.activeSubscriptions > 0
          ? <>It has <strong>{confirmDelete.activeSubscriptions}</strong> live subscription(s) — those keep their allowance and window.</>
          : "No account holds it right now."}</span></p>
        <div className="modal-danger-note">
          <strong>Cannot be undone</strong>
          <span>Existing subscriptions are unaffected; only future grants stop. A voucher pointing here will refuse the delete.</span>
        </div>
      </div>}
    </Modal>
  </div>;
}
