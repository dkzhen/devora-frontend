"use client";

import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { AlertTriangle, Archive, ArchiveRestore, Check, ChevronDown, ChevronUp, Coins, Lock, LockOpen, Loader2, RefreshCw, Save, X } from "lucide-react";
import { formatRupiah, moneyToCredits } from "@/lib/credits";
import { Modal } from "@/components/modal";
import { channelIcon } from "@/components/topup-dialog";

/**
 * The credit-to-rupiah rate: the one number that prices every top-up and values every balance.
 *
 * Rupiah only. A dollar figure was tried twice — first as its own column, then derived from an
 * exchange rate — and removed both times: it was a second number to keep in step with this one,
 * and QRIS settles in rupiah, so it had no consumer.
 */
type BillingSettings = {
  idrPerCredit: string;
  feeBearer: "buyer" | "merchant";
  updatedAt: string;
  updatedBy: string;
};

/** A quick-jump rupiah figure. The field itself takes any amount; these are the common ones. */
const QUICK_AMOUNTS = [10_000, 25_000, 50_000, 100_000];

/** Trim a stored 8-decimal rate to the shortest exact-looking form for the input box. */
function trimRate(value: string): string {
  if (!value.includes(".")) return value;
  const trimmed = value.replace(/0+$/, "").replace(/\.$/, "");
  return trimmed === "" ? "0" : trimmed;
}

type PaymentMethod = {
  id: string;
  name: string;
  gateway: string;
  category: "credits" | "idr" | "usd";
  currency: string;
  isActive: boolean;
  visibility: "active" | "inactive" | "private" | "archived";
  gatewayReady: boolean;
  mode: string;
  sortOrder: number;
  icon: string | null;
  description: string | null;
};

type ExchangeRates = {
  idrToCredits: string;
  usdToCredits: string;
};

type CoinRail = {
  coinId: string;
  symbol: string;
  name: string;
  isEnabled: boolean;
};

/**
 * "QRIS — LuvoraPay" from a channel name and a gateway's own label.
 *
 * The stored label usually ALREADY carries the channel prefix ("QRIS — LuvoraPay"), because
 * that is what the old flat picker showed. Composing unconditionally produced
 * "QRIS — QRIS — LuvoraPay". This keeps the composition for a plainly-named gateway
 * ("Midtrans") while never doubling a label that is already complete.
 */
function gatewayLabel(channelName: string, gatewayName: string): string {
  const ch = channelName.trim();
  const gw = gatewayName.trim();
  if (!ch) return gw;
  if (gw.toLowerCase().startsWith(ch.toLowerCase())) return gw;
  return `${ch} — ${gw}`;
}

export function AdminPaymentPage() {
  const { getToken } = useAuth();
  const [settings, setSettings] = useState<BillingSettings | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // The form is a draft. Kept separate from `settings` so a save can be verified against what the
  // server returned rather than against what was typed.
  const [idr, setIdr] = useState("");
  const [feeBearer, setFeeBearer] = useState<"buyer" | "merchant">("buyer");

  const authHeaders = useCallback(async () => {
    const token = await getToken();
    return { Authorization: `Bearer ${token ?? ""}`, "content-type": "application/json" };
  }, [getToken]);

  const load = useCallback(async () => {
    setStatus("loading");
    try {
      const res = await fetch("/backend/api/v1/admin/billing-settings", { headers: await authHeaders(), cache: "no-store" });
      if (!res.ok) { setStatus("error"); return; }
      const data = await res.json() as { settings?: BillingSettings };
      if (!data.settings) { setStatus("error"); return; }
      setSettings(data.settings);
      setIdr(trimRate(data.settings.idrPerCredit));
      setFeeBearer(data.settings.feeBearer);
      setStatus("ready");
    } catch { setStatus("error"); }
  }, [authHeaders]);

  useEffect(() => { void load(); }, [load]);

  const submit = async () => {
    setNotice(null);
    const idrText = idr.trim();
    const idrNumber = Number(idrText);
    if (idrText === "" || !Number.isFinite(idrNumber) || idrNumber <= 0) {
      setNotice({ kind: "error", text: "Enter how many rupiah one credit is worth." });
      return;
    }

    setSaving(true);
    try {
      const res = await fetch("/backend/api/v1/admin/billing-settings", {
        method: "PUT",
        headers: await authHeaders(),
        body: JSON.stringify({ idrPerCredit: idrText, feeBearer }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        setNotice({ kind: "error", text: body?.error?.message ?? "Could not save the rate." });
        return;
      }
      const data = await res.json() as { settings?: BillingSettings };
      if (data.settings) {
        // Re-seed the form from what the database actually stored, not from the input.
        setSettings(data.settings);
        setIdr(trimRate(data.settings.idrPerCredit));
        setFeeBearer(data.settings.feeBearer);
      }
      setNotice({ kind: "ok", text: "Rate saved. New top-ups use it; existing orders keep the rate they were placed at." });
    } catch {
      setNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally { setSaving(false); }
  };

  // A live reading of the draft, so the operator sees the rate as money before saving it. This
  // is the same "state the reading under the raw number" rule the token ceiling follows.
  const draftIdr = Number(idr.trim());
  const draftValid = idr.trim() !== "" && Number.isFinite(draftIdr) && draftIdr > 0;

  const dirty = settings !== null && (
    trimRate(settings.idrPerCredit) !== trimRate(idr) ||
    settings.feeBearer !== feeBearer
  );

  // ---------------------------------------------------------------------------
  // Section 00: Payment gateways — fetch methods, group by category, clickable → popup.
  // ---------------------------------------------------------------------------
  const [methods, setMethods] = useState<PaymentMethod[] | null>(null);
  const [methodsStatus, setMethodsStatus] = useState<"loading" | "ready" | "error">("loading");

  // Gateway detail modal.
  const [gatewayModal, setGatewayModal] = useState<PaymentMethod | null>(null);

  // ---------------------------------------------------------------------------
  // Channels: the buyer-facing grouping, with each gateway's failover position.
  //
  // Kept beside `methods` rather than replacing it. `methods` is the gateway inventory
  // (health, mode, visibility); `channels` is the routing view. An operator needs both —
  // "is this processor healthy" and "where does it sit in the ladder" are different
  // questions and neither answers the other.
  // ---------------------------------------------------------------------------
  type ChannelGateway = {
    id: string; name: string; gateway: string; category: string; currency: string;
    visibility: string; isActive: boolean; priority: number; sortOrder: number;
    routingEnabled: boolean; icon: string | null; description: string | null;
  };
  type Channel = {
    id: string; name: string; subtitle: string; category: string; currency: string;
    icon: string | null; sortOrder: number; visibility: string; isActive: boolean;
    gateways: ChannelGateway[];
  };
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [channelsStatus, setChannelsStatus] = useState<"loading" | "ready" | "error">("loading");
  const [routingBusy, setRoutingBusy] = useState<string | null>(null);

  const loadChannels = useCallback(async () => {
    setChannelsStatus("loading");
    try {
      const res = await fetch("/backend/api/v1/admin/payment/channels", { headers: await authHeaders(), cache: "no-store" });
      if (!res.ok) { setChannelsStatus("error"); return; }
      const data = await res.json() as { channels?: Channel[] };
      setChannels(data.channels ?? []);
      setChannelsStatus("ready");
    } catch { setChannelsStatus("error"); }
  }, [authHeaders]);

  useEffect(() => { void loadChannels(); }, [loadChannels]);

  /**
   * Move a gateway up or down its channel's failover ladder.
   *
   * Implemented as a swap of the two `priority` values, not an arbitrary write. Writing
   * `priority = neighbour` alone would leave two rows equal, and the tie would then be
   * broken by `sort_order` — which is not what the operator just asked for.
   */
  const moveGateway = async (channel: Channel, index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= channel.gateways.length) return;
    const a = channel.gateways[index];
    const b = channel.gateways[target];
    setRoutingBusy(a.id);
    try {
      const h = await authHeaders();
      const put = (id: string, priority: number) => fetch(`/backend/api/v1/admin/payment/methods/${id}/routing`, {
        method: "PUT",
        headers: { ...h, "content-type": "application/json" },
        body: JSON.stringify({ priority }),
      });
      const [ra, rb] = await Promise.all([put(a.id, b.priority), put(b.id, a.priority)]);
      if (!ra.ok || !rb.ok) {
        setNotice({ kind: "error", text: "Could not change the routing order." });
        return;
      }
      setNotice({ kind: "ok", text: `${a.gateway} and ${b.gateway} swapped.` });
      await loadChannels();
    } catch {
      setNotice({ kind: "error", text: "Could not reach the server." });
    } finally { setRoutingBusy(null); }
  };

  /** Turn routing for one gateway on or off, without touching its order. */
  const toggleRouting = async (gw: ChannelGateway) => {
    setRoutingBusy(gw.id);
    try {
      const res = await fetch(`/backend/api/v1/admin/payment/methods/${gw.id}/routing`, {
        method: "PUT",
        headers: { ...(await authHeaders()), "content-type": "application/json" },
        body: JSON.stringify({ routingEnabled: !gw.routingEnabled }),
      });
      if (!res.ok) { setNotice({ kind: "error", text: "Could not change routing." }); return; }
      setNotice({ kind: "ok", text: `${gw.gateway} routing ${gw.routingEnabled ? "disabled" : "enabled"}.` });
      await loadChannels();
    } catch {
      setNotice({ kind: "error", text: "Could not reach the server." });
    } finally { setRoutingBusy(null); }
  };

  const loadMethods = useCallback(async () => {
    setMethodsStatus("loading");
    try {
      const res = await fetch("/backend/api/v1/admin/payment/methods", { headers: await authHeaders(), cache: "no-store" });
      if (!res.ok) { setMethodsStatus("error"); return; }
      const data = await res.json() as { methods?: PaymentMethod[] };
      setMethods(data.methods ?? []);
      setMethodsStatus("ready");
    } catch { setMethodsStatus("error"); }
  }, [authHeaders]);

  useEffect(() => { void loadMethods(); }, [loadMethods]);

  // ---------------------------------------------------------------------------
  // Section 01: Exchange rates (inlined from PaymentSettings).
  // ---------------------------------------------------------------------------
  const [rates, setRates] = useState<ExchangeRates | null>(null);
  const [ratesStatus, setRatesStatus] = useState<"loading" | "ready" | "error">("loading");
  const [idrRate, setIdrRate] = useState("");
  const [usdRate, setUsdRate] = useState("");
  const [markupRate, setMarkupRate] = useState("");
  const [savingRates, setSavingRates] = useState(false);
  const [rateNotice, setRateNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [liveUsdRate, setLiveUsdRate] = useState<number | null>(null);
  const [liveUsdMarket, setLiveUsdMarket] = useState<number | null>(null);
  const [liveUsdMarkup, setLiveUsdMarkup] = useState<number>(0);
  const [fetchingLive, setFetchingLive] = useState(false);
  const [updatingUsd, setUpdatingUsd] = useState(false);
  const [usdUpdatedAt, setUsdUpdatedAt] = useState<string | null>(null);

  const loadRates = useCallback(async () => {
    setRatesStatus("loading");
    try {
      const res = await fetch("/backend/api/v1/admin/payment/rates", { headers: await authHeaders(), cache: "no-store" });
      if (!res.ok) { setRatesStatus("error"); return; }
      const data = await res.json() as { rates?: { fromCurrency: string; toCurrency: string; rate: string; updatedAt: string }[] };
      const rows = data.rates ?? [];
      const idrRow = rows.find(r => r.fromCurrency === "IDR" && r.toCurrency === "CREDITS");
      const usdRow = rows.find(r => r.fromCurrency === "USD" && r.toCurrency === "CREDITS");
      const markupRow = rows.find(r => r.fromCurrency === "MARKUP" && r.toCurrency === "CREDITS");
      const mapped: ExchangeRates = {
        idrToCredits: idrRow?.rate ?? "0",
        usdToCredits: usdRow?.rate ?? "0",
      };
      setRates(mapped);
      setIdrRate(trimRate(mapped.idrToCredits));
      setUsdRate(trimRate(mapped.usdToCredits));
      setMarkupRate(markupRow?.rate ?? "0");
      if (usdRow) setUsdUpdatedAt(usdRow.updatedAt ?? null);
      setRatesStatus("ready");
    } catch { setRatesStatus("error"); }
  }, [authHeaders]);

  useEffect(() => { void loadRates(); }, [loadRates]);

  const saveRates = async () => {
    setSavingRates(true);
    setRateNotice(null);
    try {
      const res = await fetch("/backend/api/v1/admin/payment/rates", {
        method: "PUT",
        headers: await authHeaders(),
        body: JSON.stringify({ idrToCredits: idrRate, usdToCredits: usdRate, markupIdr: markupRate }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        setRateNotice({ kind: "error", text: body?.error?.message ?? "Could not save rates." });
        return;
      }
      // The endpoint returns the full row array, not a flat object — map it through the
      // same path as loadRates so the panel reflects what was actually persisted.
      const data = await res.json() as { rates?: { fromCurrency: string; toCurrency: string; rate: string; updatedAt: string }[] };
      if (data.rates) {
        const rows = data.rates;
        const usdRow = rows.find(r => r.fromCurrency === "USD" && r.toCurrency === "CREDITS");
        const idrRow = rows.find(r => r.fromCurrency === "IDR" && r.toCurrency === "CREDITS");
        setRates({ idrToCredits: idrRow?.rate ?? idrRate, usdToCredits: usdRow?.rate ?? usdRate });
        setIdrRate(trimRate(idrRow?.rate ?? idrRate));
        setUsdRate(trimRate(usdRow?.rate ?? usdRate));
        if (usdRow) setUsdUpdatedAt(usdRow.updatedAt ?? null);
      }
      setRateNotice({ kind: "ok", text: "Exchange rates updated." });
    } catch {
      setRateNotice({ kind: "error", text: "Could not reach the server." });
    } finally { setSavingRates(false); }
  };

  const fetchLiveUsd = async () => {
    setFetchingLive(true);
    try {
      const res = await fetch("/backend/api/v1/admin/payment/usd-rate", { headers: await authHeaders() });
      if (!res.ok) throw new Error("API error");
      // `effectiveUsdToIdr` already has the crypto markup applied server-side (market − markup).
      // Recomputing from `usdToIdr` here would drop the markup and show a rate that disagrees
      // with what crypto buyers are actually charged.
      const data = await res.json() as { usdToIdr: number; effectiveUsdToIdr?: number; markupIdr?: number };
      const idrRateNum = Number(rates?.idrToCredits ?? "1");
      // `effectiveUsdToIdr` already has the crypto markup applied server-side (market − markup).
      // Recomputing from `usdToIdr` here would drop the markup and show a rate that disagrees
      // with what crypto buyers are actually charged.
      setLiveUsdMarket(Math.round(data.usdToIdr * idrRateNum));
      setLiveUsdMarkup(data.markupIdr ?? 0);
      const effective = data.effectiveUsdToIdr ?? Math.round(data.usdToIdr * idrRateNum);
      setLiveUsdRate(Math.round(effective * idrRateNum));
    } catch {
      setLiveUsdRate(null);
    } finally { setFetchingLive(false); }
  };

  const updateUsdRate = async () => {
    if (!liveUsdRate) return;
    setUpdatingUsd(true);
    try {
      const res = await fetch("/backend/api/v1/admin/payment/rates", {
        method: "PUT",
        headers: await authHeaders(),
        body: JSON.stringify({ usdToCredits: liveUsdRate }),
      });
      if (res.ok) {
        void loadRates();
        setLiveUsdRate(null);
      }
    } catch { /* ignore */ }
    finally { setUpdatingUsd(false); }
  };

  // ---------------------------------------------------------------------------
  // Section 02: Payment methods toggle (inlined from PaymentSettings).
  // ---------------------------------------------------------------------------
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const setVisibility = async (id: string, visibility: "active" | "inactive" | "private" | "archived") => {
    setTogglingId(id);
    try {
      const res = await fetch(`/backend/api/v1/admin/payment/methods/${id}`, {
        method: "PUT",
        headers: await authHeaders(),
        body: JSON.stringify({ visibility }),
      });
      if (res.ok) { void loadMethods(); }
    } catch { /* ignore */ }
    finally { setTogglingId(null); }
  };

  const catLabel = (cat: string) => cat === "credits" ? "Credits" : cat === "idr" ? "IDR" : "USD";

  // ---------------------------------------------------------------------------
  // Section 03: Coin rails — toggle which crypto networks are available for payment.
  // ---------------------------------------------------------------------------
  const [coinRails, setCoinRails] = useState<CoinRail[] | null>(null);
  const [coinRailsStatus, setCoinRailsStatus] = useState<"loading" | "ready" | "error">("loading");
  const [togglingCoinId, setTogglingCoinId] = useState<string | null>(null);

  const loadCoinRails = useCallback(async () => {
    setCoinRailsStatus("loading");
    try {
      const res = await fetch("/backend/api/v1/admin/payment/coin-rails", { headers: await authHeaders(), cache: "no-store" });
      if (!res.ok) { setCoinRailsStatus("error"); return; }
      const data = await res.json() as { rails?: CoinRail[] };
      setCoinRails(data.rails ?? []);
      setCoinRailsStatus("ready");
    } catch { setCoinRailsStatus("error"); }
  }, [authHeaders]);

  useEffect(() => { void loadCoinRails(); }, [loadCoinRails]);

  const toggleCoinRail = async (coinId: string, current: boolean) => {
    setTogglingCoinId(coinId);
    try {
      const res = await fetch(`/backend/api/v1/admin/payment/coin-rails/${encodeURIComponent(coinId)}`, {
        method: "PUT",
        headers: await authHeaders(),
        body: JSON.stringify({ isEnabled: !current }),
      });
      if (res.ok) {
        const data = await res.json() as { rail?: CoinRail };
        if (data.rail) {
          setCoinRails(prev => prev?.map(r => r.coinId === coinId ? data.rail! : r) ?? null);
        }
      }
    } catch { /* ignore */ }
    finally { setTogglingCoinId(null); }
  };

  return <div className="page-stack">
    <div className="page-heading">
      <div>
        <div className="eyebrow small-eyebrow"><Coins size={14}/> ADMIN / PAYMENT</div>
        <h1>Payment settings</h1>
        <p>Payment gateways, exchange rates, and billing configuration.</p>
      </div>
    </div>

    {/* Section 00: Payment gateways — clickable list grouped by category. */}
    {/* Channels: what a buyer picks, and the failover order behind it. Placed above the
        gateway inventory because this is the view an operator changes most — adding a
        processor to the QRIS ladder is a routing decision, not a health question. */}
    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">00</span><div><h2>Channel routing</h2><p>What buyers pick, and which gateway serves it first.</p></div></div>
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 5 }}>
        <button className="button button-outline compact-button" type="button" onClick={() => { void loadChannels(); }} disabled={channelsStatus === "loading"}>
          <RefreshCw size={15}/> Refresh
        </button>
      </div>

      {channelsStatus === "loading" && <div className="usage-loading-centered"><Loader2 size={24} className="spin"/> <span>Loading channels…</span></div>}
      {channelsStatus === "error" && <div className="usage-loading-centered"><AlertTriangle size={24}/> <span>Could not load payment channels.</span></div>}

      {channelsStatus === "ready" && channels && channels.length === 0 && (
        <div className="table-empty"><AlertTriangle size={20}/><strong>No channels configured</strong></div>
      )}

      {channelsStatus === "ready" && channels && channels.map(c => (
        <div key={c.id} className="channel-card">
          <div className="channel-card-head">
            <div className="channel-card-id">
              {/* A real glyph, not two letters: "QR" and "$" read as placeholder text and
                  made the whole section look unfinished. */}
              <span className={`payment-channel-icon payment-channel-icon-${c.icon ?? "none"}`} aria-hidden="true">
                {channelIcon(c.icon, 15)}
              </span>
              <div>
                <strong>{c.name}</strong>
                {c.subtitle && <small>{c.subtitle}</small>}
              </div>
            </div>
          </div>

          {c.gateways.length === 0
            ? <p className="channel-card-empty">No gateway is assigned to this channel yet, so the checkout cannot offer it.</p>
            : <ol className="channel-ladder">
                {c.gateways.map((g, i) => {
                  // A gateway switched off (or archived) in Payment gateways is not a routing
                  // decision — it is simply not available. It stays visible so the operator can
                  // see it is still in the ladder, but it dims and its controls go inert.
                  const dead = !g.isActive || !g.routingEnabled;
                  return (
                    <li key={g.id} className={`channel-rung${dead ? " channel-rung-off" : ""}`}>
                      <span className="channel-rung-pos">{i + 1}</span>
                      <span className="channel-rung-name">
                        <strong>{gatewayLabel(c.name, g.name)}</strong>
                        <small>
                          {dead
                            ? (g.isActive ? "routing off" : `gateway ${g.visibility}`)
                            : "serving"}
                        </small>
                      </span>
                      <span className="channel-rung-actions">
                        <button className="icon-button" type="button" title="Move up"
                          onClick={() => void moveGateway(c, i, -1)}
                          disabled={dead || i === 0 || routingBusy !== null}>
                          <ChevronUp size={15}/>
                        </button>
                        <button className="icon-button" type="button" title="Move down"
                          onClick={() => void moveGateway(c, i, 1)}
                          disabled={dead || i === c.gateways.length - 1 || routingBusy !== null}>
                          <ChevronDown size={15}/>
                        </button>
                        <button className="button button-outline compact-button" type="button"
                          onClick={() => void toggleRouting(g)}
                          disabled={!g.isActive || routingBusy !== null}>
                          {routingBusy === g.id
                            ? <><Loader2 size={13} className="row-spinner"/> …</>
                            : g.routingEnabled ? "Park" : "Enable"}
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ol>}
          <p className="channel-card-note">
            Tried top to bottom. The first gateway that is enabled and healthy serves the
            order; the rest are fallback.
          </p>
        </div>
      ))}
    </section>

    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">00</span><div><h2>Payment gateways</h2><p>Status and health of each payment gateway.</p></div></div>
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 5 }}>
        <button className="button button-outline compact-button" type="button" onClick={() => { void loadMethods(); }} disabled={methodsStatus === "loading"}>
          <RefreshCw size={15}/> Refresh
        </button>
      </div>

      {methodsStatus === "loading" && <div className="usage-loading-centered"><Loader2 size={24} className="spin"/> <span>Loading gateways…</span></div>}
      {methodsStatus === "error" && <div className="usage-loading-centered"><AlertTriangle size={24}/> <span>Could not load payment gateways.</span></div>}

      {methodsStatus === "ready" && methods && (() => {
        const idrMethods = methods.filter(m => m.category === "idr");
        const usdMethods = methods.filter(m => m.category === "usd");
        const creditsMethods = methods.filter(m => m.category === "credits");

        const renderGatewayRow = (m: PaymentMethod) => {
          const isReady = m.gatewayReady;
          const vis = m.visibility;
          const toggling = togglingId === m.id;
          const borderColour = vis === "active" ? "#17756b" : vis === "private" ? "#f59e0b" : vis === "archived" ? "#666" : "#c44";
          return (
            <div
              key={m.id}
              className="gateway-row"
              style={{
                padding: "12px 16px",
                border: `1.5px solid ${borderColour}`,
                borderRadius: 8, marginBottom: 8, cursor: "pointer", transition: "border-color 0.15s",
                opacity: vis === "archived" ? 0.5 : 1,
              }}
              onClick={() => setGatewayModal(m)}
            >
              {/* Row 1: title */}
              <strong>{m.name}</strong>
              {/* Row 2: gateway id */}
              <div><em style={{ fontSize: "0.75em", opacity: 0.5, fontStyle: "italic" }}>{m.gateway}</em></div>
              {/* Row 3: description */}
              {m.description && <div><small style={{ opacity: 0.6, fontSize: "0.8em" }}>{m.description}</small></div>}
              {/* Row 4: badge (left) + buttons (right) */}
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 6 }} onClick={e => e.stopPropagation()}>
                <span style={{
                  display: "inline-flex", alignItems: "center", justifyContent: "center",
                  padding: "2px 10px", borderRadius: "3px", fontSize: "var(--fs-micro)", fontWeight: "700",
                  letterSpacing: ".5px", color: "#fff",
                  background: vis === "archived" ? "#666" : isReady ? "#17756b" : "#c44", whiteSpace: "nowrap",
                }}>
                  {vis === "archived" ? "Archived" : isReady ? "Ready" : "Not ready"}
                </span>
                <div style={{ display: "flex", gap: 4 }}>
                  {(vis === "active" || vis === "private") && (
                    <button
                      className="button button-outline compact-button"
                      type="button"
                      onClick={() => void setVisibility(m.id, "inactive")}
                      disabled={toggling}
                    >
                      {toggling ? <><Loader2 size={14} className="row-spinner"/> …</> : "Disable"}
                    </button>
                  )}
                  {vis === "archived" && (
                    <button
                      className="button button-outline compact-button"
                      type="button"
                      onClick={() => void setVisibility(m.id, "inactive")}
                      disabled={toggling}
                      title="Unarchive — set to inactive"
                    >
                      {toggling ? <><Loader2 size={14} className="row-spinner"/> …</> : <><ArchiveRestore size={14}/> Unarchive</>}
                    </button>
                  )}
                  {vis === "inactive" && (
                    <button
                      className="button button-ink compact-button"
                      type="button"
                      title={!m.gatewayReady ? "Gateway not ready" : undefined}
                      onClick={() => void setVisibility(m.id, "active")}
                      disabled={toggling || !m.gatewayReady}
                    >
                      {toggling ? <><Loader2 size={14} className="row-spinner"/> …</> : "Enable"}
                    </button>
                  )}
                  {m.gatewayReady && vis !== "archived" && (
                    vis === "private"
                      ? <button
                          className="button compact-button"
                          type="button"
                          style={{borderColor:"#f59e0b",color:"#b45309"}}
                          onClick={() => void setVisibility(m.id, "active")}
                          disabled={toggling}
                        >
                          <LockOpen size={14}/>
                        </button>
                      : vis !== "inactive" && (
                        <button
                          className="button button-outline compact-button"
                          type="button"
                          style={{borderColor:"#f59e0b",color:"#b45309"}}
                          onClick={() => void setVisibility(m.id, "private")}
                          disabled={toggling}
                          title="Visible to superusers only"
                        >
                          <Lock size={14}/>
                        </button>
                      )
                  )}
                  {vis === "inactive" && (
                    <button
                      className="button button-outline compact-button"
                      type="button"
                      style={{borderColor:"#666",color:"#666"}}
                      onClick={() => void setVisibility(m.id, "archived")}
                      disabled={toggling}
                      title="Hide completely from billing UI"
                    >
                      <Archive size={14}/>
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        };

        return (
          <div>
            {idrMethods.length > 0 && (
              <div style={{ marginBottom: 16 }}>
                <div style={{ fontSize: "var(--fs-note)", fontWeight: 700, opacity: 0.6, marginTop: 25, marginBottom: 12 }}>IDR (Indonesian Rupiah)</div>
                {idrMethods.map(renderGatewayRow)}
              </div>
            )}
            {idrMethods.length === 0 && (
              <div style={{ padding: "24px 16px", textAlign: "center", border: "1.5px dashed #d8d1c5", borderRadius: 8, marginBottom: 16 }}>
                <p style={{ opacity: 0.6, margin: 0 }}>No IDR payment method configured.</p>
              </div>
            )}
            {usdMethods.length > 0 && (
              <div style={{ marginBottom: 16 }}>
                <div style={{ fontSize: "var(--fs-note)", fontWeight: 700, opacity: 0.6, marginTop: 25, marginBottom: 12 }}>USD (Global)</div>
                {usdMethods.map(renderGatewayRow)}
              </div>
            )}
            {usdMethods.length === 0 && (
              <div style={{ padding: "24px 16px", textAlign: "center", border: "1.5px dashed #d8d1c5", borderRadius: 8 }}>
                <p style={{ opacity: 0.6, margin: 0 }}>No Global payment method configured.</p>
              </div>
            )}
            {creditsMethods.length > 0 && (
              <div style={{ marginBottom: 16 }}>
                <div style={{ fontSize: "var(--fs-note)", fontWeight: 700, opacity: 0.6, marginTop: 25, marginBottom: 12 }}>Credits</div>
                {creditsMethods.map(renderGatewayRow)}
              </div>
            )}
            {creditsMethods.length === 0 && (
              <div style={{ padding: "24px 16px", textAlign: "center", border: "1.5px dashed #d8d1c5", borderRadius: 8 }}>
                <p style={{ opacity: 0.6, margin: 0 }}>No Credits payment method configured.</p>
              </div>
            )}
          </div>
        );
      })()}
    </section>

    {/* Section 01: Exchange rates (inlined). */}
    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">01</span><div><h2>Exchange rates</h2><p>Credits per unit of currency.</p></div></div>
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 5 }}>
        <button className="button button-outline compact-button" type="button" onClick={() => void loadRates()} disabled={ratesStatus === "loading"}>
          <RefreshCw size={14}/> Refresh
        </button>
      </div>
      {ratesStatus === "loading" && <div className="usage-loading-centered"><Loader2 size={24} className="spin"/> <span>Loading rates…</span></div>}
      {ratesStatus === "error" && <div className="usage-loading-centered"><AlertTriangle size={24}/> <span>Could not load rates.</span></div>}
      {ratesStatus === "ready" && (
        <div className="admin-form">
          <label className="admin-field">
            <span>IDR → Credits</span>
            <input value={idrRate} inputMode="decimal" placeholder="0.1" onChange={e => setIdrRate(e.target.value)} />
            <small>Credits per 1 IDR. E.g. 0.1 means Rp 10,000 = 1,000 credits.</small>
          </label>
          <label className="admin-field">
            <span>USD → Credits</span>
            <input value={usdRate} inputMode="decimal" placeholder="1500" onChange={e => setUsdRate(e.target.value)} />
            <small>Credits per 1 USD. E.g. 1500 means $1 = 1,500 credits.</small>
          </label>
          <label className="admin-field">
            <span>Crypto markup (IDR/USD)</span>
            <input value={markupRate} inputMode="numeric" placeholder="300" onChange={e => setMarkupRate(e.target.value)} />
            <small>Subtracted from the market USD→IDR rate so crypto prices cover network fees. E.g. 300 means the effective rate is market − Rp 300.</small>
          </label>
        </div>
      )}
      {ratesStatus === "ready" && (
        <div className="admin-actions">
          <button className="button button-ink" type="button" onClick={() => void saveRates()} disabled={savingRates}>
            {savingRates ? <><Loader2 size={15} className="row-spinner"/> Saving…</> : <><Save size={16}/> Save rates</>}
          </button>
          {rateNotice && <p className={rateNotice.kind === "ok" ? "voucher-message voucher-ok" : "voucher-message voucher-error"} role="status">
            {rateNotice.kind === "ok" ? <Check size={14}/> : <X size={14}/>}{rateNotice.text}
          </p>}
        </div>
      )}
    </section>

    {rates && <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">02</span><div><h2>USD Rate</h2><p>Live from frankfurter.app → DB.</p></div></div>
      </div>
      <div className="model-table-wrap">
        <table className="model-table">
          <tbody>
            <tr><td><strong>USD → IDR (market)</strong></td><td className="cell-num">{liveUsdMarket ? `Rp ${(liveUsdMarket / Number(rates.idrToCredits || "1")).toLocaleString("id-ID")}` : "—"}</td></tr>
            <tr><td><strong>Crypto markup</strong></td><td className="cell-num">{liveUsdMarkup ? `− Rp ${liveUsdMarkup.toLocaleString("id-ID")} / USD` : "None"}</td></tr>
            <tr><td><strong>USD → Credits (computed)</strong></td><td className="cell-num">{liveUsdRate ? liveUsdRate.toLocaleString("id-ID") : "—"}</td></tr>
            <tr><td><strong>USD → Credits (DB)</strong></td><td className="cell-num">{Number(rates.usdToCredits).toLocaleString("id-ID", { maximumFractionDigits: 2 })}</td></tr>
            {usdUpdatedAt && <tr><td><strong>Last updated</strong></td><td className="cell-num">{new Date(usdUpdatedAt).toLocaleString("id-ID")}</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="admin-actions">
        <button className="button button-ink" type="button" onClick={() => void fetchLiveUsd()} disabled={fetchingLive}>
          {fetchingLive ? <><Loader2 size={15} className="row-spinner"/> Fetching…</> : <><RefreshCw size={16}/> Fetch live rate</>}
        </button>
        {liveUsdRate && (
          <button className="button button-ink" type="button" onClick={() => void updateUsdRate()} disabled={updatingUsd}>
            {updatingUsd ? <><Loader2 size={15} className="row-spinner"/> Updating…</> : <><Save size={16}/> Update DB</>}
          </button>
        )}
      </div>
    </section>}

    {/* Section 03: Coin rails — toggle crypto networks on/off. */}
    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">03</span><div><h2>Coin payments</h2><p>Toggle which crypto networks are available for payment.</p></div></div>
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 5 }}>
        <button className="button button-outline compact-button" type="button" onClick={() => void loadCoinRails()} disabled={coinRailsStatus === "loading"}>
          <RefreshCw size={14}/> Refresh
        </button>
      </div>

      {coinRailsStatus === "loading" && <div className="usage-loading-centered"><Loader2 size={24} className="spin"/> <span>Loading coin rails…</span></div>}
      {coinRailsStatus === "error" && <div className="usage-loading-centered"><AlertTriangle size={24}/> <span>Could not load coin rails.</span></div>}

      {coinRailsStatus === "ready" && coinRails && (() => {
        // Group by symbol so the admin sees USDT, USDC, SOL, BNB as clusters.
        const symbols = [...new Set(coinRails.map(r => r.symbol))].sort();
        return (
          <div>
            {symbols.map(sym => {
              const coins = coinRails.filter(r => r.symbol === sym);
              return (
                <div key={sym} style={{ marginBottom: 16 }}>
                  <div style={{ fontSize: "var(--fs-note)", fontWeight: 700, opacity: 0.6, marginTop: 12, marginBottom: 8, display: "flex", alignItems: "center", gap: 6 }}>
                    <img src={`/coins/${sym.toLowerCase()}.${sym === "USDT" || sym === "USDC" ? "svg" : "png"}`} alt={sym} width={18} height={18} style={{ borderRadius: "50%", objectFit: "cover" }} onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }} />
                    {sym}
                  </div>
                  <div className="plan-pills" style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {coins.map(coin => {
                      const toggling = togglingCoinId === coin.coinId;
                      const on = coin.isEnabled;
                      return (
                        <button
                          key={coin.coinId}
                          type="button"
                          className={`plan-pill ${on ? "plan-pill-on" : ""}`}
                          onClick={() => void toggleCoinRail(coin.coinId, on)}
                          disabled={toggling}
                          style={{
                            display: "inline-flex", alignItems: "center", gap: 6,
                            cursor: toggling ? "wait" : "pointer",
                            opacity: toggling ? 0.6 : 1,
                          }}
                        >
                          {toggling ? <Loader2 size={14} className="row-spinner"/> : null}
                          {coin.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
            {coinRails.length === 0 && (
              <div style={{ padding: "24px 16px", textAlign: "center", border: "1.5px dashed #d8d1c5", borderRadius: 8 }}>
                <p style={{ opacity: 0.6, margin: 0 }}>No coin rails configured.</p>
              </div>
            )}
          </div>
        );
      })()}
    </section>

    {/* Gateway detail modal: shows health info for the selected gateway. */}
    <Modal
      open={gatewayModal !== null}
      title={gatewayModal?.name ?? "Gateway"}
      subtitle={gatewayModal ? `${gatewayModal.gateway} — ${catLabel(gatewayModal.category)} / ${gatewayModal.currency}` : ""}
      onClose={() => setGatewayModal(null)}
      footer={<button className="button button-outline compact-button" type="button" onClick={() => setGatewayModal(null)}>Close</button>}
    >
      {gatewayModal && (() => {
        return (
          <div className="model-table-wrap">
            <table className="model-table">
              <tbody>
                <tr><td><strong>Name</strong></td><td>{gatewayModal.name}</td></tr>
                <tr><td><strong>Gateway</strong></td><td><code>{gatewayModal.gateway}</code></td></tr>
                <tr><td><strong>Category</strong></td><td>{catLabel(gatewayModal.category)}</td></tr>
                <tr><td><strong>Currency</strong></td><td className="cell-num">{gatewayModal.currency}</td></tr>
                {gatewayModal.description && <tr><td><strong>Description</strong></td><td>{gatewayModal.description}</td></tr>}
                <tr><td><strong>Mode</strong></td><td>{gatewayModal.mode === "Sandbox" ? <span className="status-pill status-canceled">Sandbox</span> : gatewayModal.mode === "Production" ? <span className="status-pill status-completed">Production</span> : gatewayModal.mode}</td></tr>
                <tr><td><strong>Gateway ready</strong></td><td>{gatewayModal.gatewayReady ? <span className="status-pill status-completed">Yes</span> : <span className="status-pill status-canceled">No</span>}</td></tr>
                <tr><td><strong>Active</strong></td><td>{gatewayModal.isActive ? <span className="status-pill status-completed">Yes</span> : <span className="status-pill status-canceled">No</span>}</td></tr>
              </tbody>
            </table>
          </div>
        );
      })()}
    </Modal>
  </div>;
}
