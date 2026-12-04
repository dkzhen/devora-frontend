"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAuth } from "@clerk/nextjs";
import { toPng } from "html-to-image";
import QRCode from "qrcode";
import {
  AlertTriangle, ArrowUpRight, Check, ChevronLeft, ChevronRight, Clock, Coins, Copy, CreditCard, Download, ExternalLink,
  Infinity as InfinityIcon, Info, Loader2, Package, ReceiptText, QrCode as QrIcon, RefreshCw, ScanLine, Share2, ShieldCheck, X,
} from "lucide-react";
import { formatCounter } from "@/lib/format-counter";
import { formatTokens } from "@/lib/tokens";
import { formatCredits, formatRupiah, formatUsd } from "@/lib/credits";
import { CLERK_ENABLED } from "@/lib/clerk-config";
import { PackageActions } from "@/components/package-actions";
import { CryptoPayOptions, channelIcon, type CryptoOption } from "@/components/topup-dialog";
import { ProviderMark } from "@/components/provider-mark";
import { ModelNodeMap } from "@/components/model-node-map";
import { Modal } from "@/components/modal";
import { PaymentExpiryNotice } from "@/components/payment-expiry-notice";
import { PlanMark, planLook } from "@/components/plan-mark";
import { PaymentQr, renderBrandedQrCard } from "@/components/payment-qr";

/**
 * A live subscription, as /api/v1/users/me reports it. Shape mirrors the backend's mapping.
 */
type Subscription = {
  id: string;
  packageId: string;
  name: string;
  category: "hard_cap" | "unlimited";
  tier: string;
  startedAt: string;
  expiresAt: string | null;
  tokensUsed: string;
  tokenCap: string | null;
  fairUseCap: string | null;
  baseRpm: number | null;
  throttledRpm: number | null;
  baseConcurrency: number | null;
  throttledConcurrency: number | null;
  modelCount: number;
  /**
   * The covered models, each with the provider its mark is drawn from. Empty means the package
   * lists none, which covers nothing.
   *
   * Optional because the field is newer than the endpoint's other keys, and a console served
   * against an older backend must degrade rather than crash. Reading `.length` on a response that
   * had not been redeployed is exactly what broke this page once.
   */
  models?: { id?: string; name: string; provider: string; available?: boolean }[];
  /** Live but fully spent — the allowance is gone while the window is still open. */
  exhausted: boolean;
};

type Status = "loading" | "ready" | "error";

/* ── Pricing plans (public) ── */
type PlanPackage = {
  id: string;
  name: string;
  tier: string;
  category: "hard_cap" | "unlimited";
  durationDays: number | null;
  tokenCap: string | null;
  fairUseCap: string | null;
  baseRpm: number | null;
  throttledRpm: number | null;
  baseConcurrency: number | null;
  throttledConcurrency: number | null;
  modelCount: number;
  models?: { id?: string; name: string; provider: string; available?: boolean }[];
};

type PricingPlan = {
  id: string;
  displayName: string;
  displayDescription: string;
  features: string[];
  /** The single base price, in the plan's base unit. */
  price: number;
  priceCredits: string;
  /** Rails this card accepts: IDR / CREDITS / USD. */
  paymentMethods: string[];
  /** Target capacity for live subscriptions. null = unlimited. */
  stock: number | null;
  liveCount: number;
  soldOut: boolean;
  package: PlanPackage;
};

const formatIdr = (n: number): string => "IDR " + n.toLocaleString("id-ID");
const PLAN_POLL_MS = 4_000;

/**
 * Copy text, including on origins where the async clipboard API does not exist.
 *
 * `navigator.clipboard` is only defined in a secure context — `https://` or `localhost`. The
 * console is routinely opened over the LAN at `http://192.168.x.x:3000`, where it is `undefined`
 * and `writeText` throws, so every copy button reported a failure that was really a protocol
 * rule. The legacy `execCommand("copy")` path still works there, so try the modern call first
 * and fall back to a hidden textarea.
 */
async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* permission denied or document unfocused — the textarea below can still succeed */
    }
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    const selection = document.getSelection();
    const previousRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    area.select();
    area.setSelectionRange(0, area.value.length);
    const copied = document.execCommand("copy");
    document.body.removeChild(area);
    if (previousRange && selection) {
      selection.removeAllRanges();
      selection.addRange(previousRange);
    }
    return copied;
  } catch {
    return false;
  }
}


function useTimeLeft(expiresAt: string | null): number | null {
  const [left, setLeft] = useState<number | null>(null);
  useEffect(() => {
    if (expiresAt === null) { setLeft(null); return; }
    const ms = new Date(expiresAt).getTime();
    if (!Number.isFinite(ms)) { setLeft(null); return; }
    const tick = () => setLeft(ms - Date.now());
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [expiresAt]);
  return left;
}

function Countdown({ left }: { left: number | null }) {
  if (left === null) return null;
  if (left <= 0) return <span className="topup-expiry topup-expiry-out"><Clock size={13}/> Expired — start a new one.</span>;
  const mins = Math.floor(left / 60_000);
  const secs = Math.floor((left % 60_000) / 1000);
  return <span className="topup-expiry"><Clock size={13}/> Expires in {mins}:{String(secs).padStart(2, "0")}</span>;
}

const stamp = (iso: string | null): string => {
  if (iso === null) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })
    + ", " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
};

function daysLeft(iso: string | null): string {
  if (iso === null) return "no expiry";
  const ms = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(ms)) return "";
  if (ms <= 0) return "expired";
  const days = Math.floor(ms / 86_400_000);
  if (days >= 1) return days === 1 ? "1 day left" : `${days} days left`;
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 1) return hours === 1 ? "1 hour left" : `${hours} hours left`;
  const mins = Math.floor(ms / 60_000);
  if (mins >= 1) return `${mins} min left`;
  return "< 1 min left";
}

/** Payment method as returned by /api/v1/payment/methods */
type PaymentMethodItem = {
  id: string;
  name: string;
  gateway: string;
  category: "credits" | "idr" | "usd";
  currency: string;
  description: string | null;
  icon: string | null;
  isActive: boolean;
  visibility?: "active" | "inactive" | "private";
  /** False when the gateway behind this method is unhealthy. Absent on older backends. */
  available?: boolean;
  /** Why the method is unavailable; shown next to the disabled option. */
  unavailableReason?: string | null;
};

/** Public pricing plan — same as PlanPackage but used in the popup */
type PubPlan = {
  id: string;
  displayName: string;
  price: number;
  priceCredits: string;
  paymentMethods: string[];
  package: PlanPackage;
};

/** Plan-purchase order, same shape as the credits page TopupRow. */
type TopupRow = {
  orderId: string;
  status: "pending" | "completed" | "canceled";
  credits: string;
  amountIdr: number;
  feeIdr: number;
  totalIdr: number;
  paymentMethod: string;
  qrString: string | null;
  /** Gateway-hosted PNG of the same code; present for gateways that render it (Midtrans). */
  qrImageUrl?: string | null;
  /** Set when the gateway took the money after Devora had already closed this order. */
  lateSettlementAt?: string | null;
  expiresAt: string | null;
  isSandbox: boolean;
  gateway: string | null;
  /** Currency-aware paid amount from payment_orders (USD orders). */
  payCurrency: string | null;
  payAmount: string | null;
  expired: boolean;
  createdAt: string;
  completedAt: string | null;
};

type InvoiceResult = { data: TopupRow[]; total: number; totalPages: number; page: number };
type Pagination = { page: number; limit: number; total: number; totalPages: number };

const TOPUP_STATUS: Record<TopupRow["status"], { label: string; tone: string }> = {
  completed: { label: "PAID", tone: "topup-tag-ok" },
  pending: { label: "AWAITING PAYMENT", tone: "topup-tag-wait" },
  canceled: { label: "CANCELED", tone: "topup-tag-off" },
};

function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function RefChip({ value }: { value: string }) {
  return <code className="ref-chip" title={`Reference ${value}`}>{value}</code>;
}

/**
 * Page window for pagination controls.
 * Shows up to 5 consecutive pages around the current page, with leading 1 and trailing total
 * when there is a gap. Total pages <= 5: show all, no gaps.
 */
function pageWindow(current: number, total: number): (number | "gap")[] {
  if (total <= 5) return Array.from({ length: total }, (_, i) => i + 1);

  // Show first + window of 3 + last = max 5 numbers visible.
  const out: (number | "gap")[] = [1];
  const from = Math.max(2, Math.min(current - 1, total - 3));
  const to = Math.min(total - 1, from + 2);

  if (from > 2) out.push("gap");
  for (let n = from; n <= to; n++) out.push(n);
  if (to < total - 1) out.push("gap");
  out.push(total);

  return out;
}

/**
 * Share card — Devora themed (cream/paper/mint), exportable as PNG.
 * Promo: shows package value (tokens/credits) vs what pay-as-you-go would cost.
 */
function PackageShareCard({ sub, unlimited, used, cap, pct, throttled, exhausted, models, price }: {
  sub: Subscription; unlimited: boolean; used: number; cap: number | null; pct: number | null; throttled: boolean; exhausted: boolean; models: { id?: string; provider: string; name: string; available?: boolean }[]; price: number;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [downloading, setDownloading] = useState(false);
  const remaining = cap !== null ? cap - used : 0;
  const totalGranted = cap ?? 0;
  const paygoCreditsEquivalent = totalGranted; // 1 token = 1 credit in pay-as-you-go
  const expiryText = sub.expiresAt ? stamp(sub.expiresAt) : "no expiry";
  const daysLeftText = sub.expiresAt ? daysLeft(sub.expiresAt) : "";
  const modelsShown = models.slice(0, 6);
  const modelsOverflow = models.length - modelsShown.length;

  const download = async () => {
    if (!cardRef.current) return;
    setDownloading(true);
    try {
      const dataUrl = await toPng(cardRef.current, { quality: 0.95, pixelRatio: 2 });
      const link = document.createElement("a");
      link.download = `devora-${sub.packageId}.png`;
      link.href = dataUrl;
      link.click();
    } catch { /* ignore */ }
    finally { setDownloading(false); }
  };

  return (
    <div style={{display:"flex",flexDirection:"column",gap:16}}>
      {/* The card */}
      <div ref={cardRef} style={{
        background: "var(--paper)",
        border: "2px solid var(--ink)",
        boxShadow: "4px 4px 0 var(--ink)",
        padding: 0,
        overflow: "hidden",
        maxWidth: 560,
        width: "100%",
        fontFamily: "var(--body)",
      }}>
        {/* Header */}
        <div style={{
          display: "flex", alignItems: "center", justifyContent: "space-between",
          padding: "14px 20px",
          borderBottom: "1.5px solid var(--line)",
        }}>
          <div style={{display:"flex",alignItems:"center",gap:10}}>
            <div style={{
              width: 34, height: 34, display: "grid", placeItems: "center",
              border: "2px solid var(--ink)", background: "var(--mint)",
              boxShadow: "2px 2px 0 var(--ink)", transform: "rotate(-4deg)",
            }}>
              <Package size={18}/>
            </div>
            <div>
              <strong style={{fontFamily:"var(--display)",fontSize:"var(--fs-subhead)",letterSpacing:"-0.3px",display:"block"}}>Devora AI</strong>
              <small style={{fontSize:"var(--fs-micro)",color:"var(--muted)",letterSpacing:"0.5px"}}>{sub.name}</small>
            </div>
          </div>
          <span style={{
            fontSize: "var(--fs-micro)", fontWeight: 700, letterSpacing: "1px",
            color: exhausted || throttled ? "#fff" : "var(--ink)",
            background: exhausted || throttled ? "var(--coral)" : "var(--mint)",
            border: `1.5px solid var(--ink)`,
            padding: "4px 10px",
          }}>
            {exhausted ? "EXHAUSTED" : throttled ? "THROTTLED" : "ACTIVE"}
          </span>
        </div>

        {/* Big numbers row — tokens used + price */}
        <div style={{display:"flex",padding:"20px 20px 16px",gap:0}}>
          <div style={{flex:"0 0 55%",borderRight:"1.5px solid var(--line)"}}>
            <small style={{fontSize:"var(--fs-micro)",letterSpacing:"1px",color:"var(--muted)",fontWeight:700,display:"block",marginBottom:6}}>
              {unlimited ? "FAIR USE USED" : "TOKENS USED"}
            </small>
            <strong style={{fontFamily:"var(--display)",fontSize:36,lineHeight:1,letterSpacing:"-1.5px",color:"var(--ink)"}}>
              {formatCounter(used)}
            </strong>
            <div style={{fontSize:"var(--fs-small)",color:"var(--muted)",marginTop:4}}>
              / {unlimited && !throttled ? "∞" : formatCounter(totalGranted)} {unlimited ? "fair use cap" : "token cap"}
            </div>
            {pct !== null && pct > 0 && (
              <div style={{marginTop:8,height:4,background:"#eae4d8",overflow:"hidden"}}>
                <div style={{height:"100%",width:`${pct}%`,background: exhausted || throttled ? "var(--coral)" : "var(--mint)"}} />
              </div>
            )}
          </div>
          <div style={{flex:"0 0 45%",paddingLeft:20,display:"flex",flexDirection:"column",justifyContent:"center",gap:10}}>
            <div>
              <small style={{fontSize:"var(--fs-micro)",letterSpacing:"0.7px",color:"var(--muted)",fontWeight:700,display:"block",marginBottom:3}}>PACKAGE PRICE</small>
              <strong style={{fontFamily:"var(--display)",fontSize:"var(--fs-h4)",color:"var(--ink)"}}>
                {price > 0 ? formatIdr(price) : "Free"}
              </strong>
            </div>
            <div>
              <small style={{fontSize:"var(--fs-micro)",letterSpacing:"0.7px",color:"var(--muted)",fontWeight:700,display:"block",marginBottom:3}}>PAY-AS-YOU-GO EQ.</small>
              <strong style={{fontFamily:"var(--display)",fontSize:"var(--fs-small)",color:"var(--coral)",textDecoration:"line-through"}}>
                {price > 0 ? formatIdr(totalGranted) : `${formatCounter(paygoCreditsEquivalent)} credits`}
              </strong>
              <div style={{fontSize:"var(--fs-micro)",color:"var(--mint)",fontWeight:600,marginTop:2}}>
                {price > 0 && totalGranted > 0
                  ? `Save ${Math.round((1 - price / totalGranted) * 100)}% vs pay-as-you-go`
                  : "Package saves credits on every request"}
              </div>
            </div>
          </div>
        </div>

        {/* Models covered */}
        {modelsShown.length > 0 && (
          <div style={{padding:"0 20px 16px"}}>
            <small style={{fontSize:"var(--fs-micro)",letterSpacing:"0.7px",color:"var(--muted)",fontWeight:700,display:"block",marginBottom:8}}>MODELS COVERED ({sub.modelCount})</small>
            <div style={{display:"flex",flexWrap:"wrap",gap:4}}>
              {modelsShown.map(m => (
                <span key={`${m.provider}/${m.name}`} style={{
                  display:"inline-flex",alignItems:"center",gap:5,
                  fontSize:"var(--fs-micro)", fontWeight:600,
                  padding:"3px 8px", border:"1px solid var(--line)",
                  background:"var(--cream)", color:"var(--ink)",
                }}>
                  <ProviderMark provider={m.provider} size={14}/>
                  {m.name}
                </span>
              ))}
              {modelsOverflow > 0 && (
                <span style={{fontSize:"var(--fs-micro)",fontWeight:600,padding:"3px 8px",color:"var(--muted)"}}>
                  +{modelsOverflow} more
                </span>
              )}
            </div>
          </div>
        )}

        {/* Footer */}
        <div style={{
          display: "flex", alignItems: "center", justifyContent: "space-between",
          padding: "10px 20px",
          borderTop: "1px solid var(--line)",
          background: "var(--cream)",
        }}>
          <code style={{fontSize:"var(--fs-micro)",color:"var(--muted)",fontFamily:"var(--font-code)"}}>
            {sub.packageId}
          </code>
          <span style={{fontSize:"var(--fs-micro)",color: daysLeftText.includes("HOUR") || daysLeftText.includes("DAY LEFT") ? "var(--coral)" : "var(--muted)",fontWeight:600}}>
            {daysLeftText || expiryText}
          </span>
        </div>
      </div>

      {/* Download button */}
      <div style={{display:"flex",justifyContent:"center"}}>
        <button className="button button-ink" type="button" onClick={() => void download()} disabled={downloading} style={{minHeight:48,padding:"0 32px"}}>
          {downloading
            ? <><Loader2 size={16} className="row-spinner"/> Exporting…</>
            : <><Download size={18}/> Download PNG</>}
        </button>
      </div>
    </div>
  );
}

/**
 * One live package. Two of these can be held at once (a hard cap and an unlimited plan, or two
 * different packages), so this is a list item, not a single hero — the page shows every
 * subscription the account holds rather than assuming one.
 */
function SubscriptionCard({ sub, onChanged, price }: { sub: Subscription; onChanged: () => void; price: number }) {
  const [allModels, setAllModels] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const models = sub.models ?? [];
  const unlimited = sub.category === "unlimited";
  const granted = unlimited ? sub.fairUseCap : sub.tokenCap;
  const used = Number(sub.tokensUsed);
  const cap = granted ? Number(granted) : null;
  const pct = cap && cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : null;
  // Unlimited never fills; "over" means past fair use, where the rate drops.
  const throttled = unlimited && cap !== null && used >= cap;
  const exhausted = !unlimited && cap !== null && used >= cap;

  return <article className={`billing-sub${throttled || exhausted ? " billing-sub-capped" : ""}`}>
    <div className="billing-sub-head">
      {/* A package is a package. The AI sparkle said "this is a model feature", which is the
        wrong noun — the row is a purchased allowance. Unlimited keeps the infinity mark, because
        that one carries information the package glyph cannot. */}
      <span className="billing-sub-icon">{unlimited ? <InfinityIcon size={18}/> : <Package size={18}/>}</span>
      <div className="billing-sub-title">
        <strong>{sub.name}</strong>
        <small>
          <code>{sub.packageId}</code> · {sub.modelCount} {sub.modelCount === 1 ? "model" : "models"} covered
        </small>
      </div>
      <button className="billing-sub-share" type="button" title="Package details" onClick={(e) => { e.stopPropagation(); setShareOpen(true); }}>
        <ExternalLink size={16}/>
      </button>
    </div>

    <div className="billing-sub-facts">
      <div>
        <small>{unlimited ? "FAIR USE" : "ALLOWANCE"}</small>
        <strong>{cap === null ? "—" : formatCounter(cap)}</strong>
      </div>
      <div>
        <small>USED</small>
        <strong>{formatCounter(used)}</strong>
      </div>
      {/* "RATE" alone was ambiguous — a rate of what, measured how. It is a requests-per-minute
          ceiling enforced by the gateway, so the label says so. `null` means no ceiling, which is
          a different thing from an allowance that never runs out: one limits pace, the other
          limits total. */}
      <div>
        <small>REQUESTS / MIN</small>
        <strong>{sub.baseRpm === null && sub.throttledRpm === null
          ? <InfinityIcon size={20} style={{position:"relative",top:"3px"}}/>
          : throttled && sub.throttledRpm !== null
            ? sub.throttledRpm
            : sub.baseRpm ?? <InfinityIcon size={20} style={{position:"relative",top:"3px"}}/>}
        </strong>
      </div>
      <div>
        <small>CONCURRENT</small>
        <strong>{sub.baseConcurrency === null && sub.throttledConcurrency === null
          ? <InfinityIcon size={20} style={{position:"relative",top:"3px"}}/>
          : throttled && sub.throttledConcurrency != null
            ? sub.throttledConcurrency
            : sub.baseConcurrency ?? <InfinityIcon size={20} style={{position:"relative",top:"3px"}}/>}
        </strong>
      </div>
      <div>
        <small>{sub.expiresAt === null ? "VALID" : "EXPIRES"}</small>
        <strong>{sub.expiresAt === null ? "no expiry" : stamp(sub.expiresAt)}</strong>
      </div>
    </div>

    {pct !== null && <div className="billing-sub-bar"><i style={{ width: `${pct}%` }}/></div>}

    {/* What the allowance actually covers. Drawn the same way the browse cards draw theirs:
        a count, then overlapping circular provider marks, then a Details control. One shape
        for "these are the models" across the page means the eye learns it once. */}
    <div className="billing-sub-models">
      <span className="billing-sub-models-label">Models</span>
      {models.length === 0
        ? <p className="billing-sub-models-none">No models listed — this package covers nothing.</p>
        : <div className="model-chips model-chips-mini pkg-model-marks billing-sub-marks">
            <span className="pkg-model-count">{models.length}</span>
            {models.slice(0, 3).map((m, i) =>
              <span className={m.available === false ? "model-chip-mini model-chip-mini-off" : "model-chip-mini"}
                key={`${m.provider}/${m.name}-${i}`}
                title={m.available === false ? `${m.provider} · ${m.name} — unavailable` : `${m.provider} · ${m.name}`}>
                <ProviderMark provider={m.provider} size={18}/>
              </span>)}
            <button className="models-more pkg-models-details" type="button"
              onClick={() => setAllModels(true)}>
              Details
            </button>
          </div>}
    </div>

    <div className="billing-sub-foot">
      <span className="billing-sub-days" style={{alignSelf:"flex-end"}}>{daysLeft(sub.expiresAt)}</span>
      <span className={`billing-sub-status ${exhausted || throttled ? "is-danger" : "is-ok"}`}>
        {exhausted
          ? <><AlertTriangle size={14}/> Token allowance exhausted. Remove this package to buy again, or purchase a different package.</>
          : throttled
            ? <><AlertTriangle size={14}/> Unlimited tokens — rate limit now {sub.throttledRpm ?? ""} RPM</>
            : <><ShieldCheck size={14}/> {unlimited ? "Package active — unlimited tokens, full speed" : `Package active — ${formatCounter(cap !== null ? cap - used : 0)} tokens remaining`}</>}
      </span>
    </div>

    {allModels && (
      <Modal
        open={allModels}
        onClose={() => setAllModels(false)}
        title={`Models in ${sub.name}`}
        subtitle={`Every model this package covers (${models.length}).`}
        footer={<button className="button button-ink compact-button" type="button" onClick={() => setAllModels(false)}><Check size={15}/> Done</button>}
      >
        {/* Every model, in the same marked chip the browse popups use: a package keeps listing
            a model after it is switched off, so the list would otherwise promise a model the
            customer cannot call. */}
        <div className="model-chips" style={{ gap: 7 }}>
          {models.map(m => <span
            className={m.available === false ? "model-chip model-chip-off" : "model-chip"}
            key={`${m.provider}/${m.name}`}
            title={m.available === false ? `${m.provider} · ${m.name} — currently unavailable` : `${m.provider} · ${m.name}`}
          >
            <ProviderMark provider={m.provider} size={16}/>
            <span>{m.name}</span>
            {m.available === false && <em className="model-chip-flag">unavailable</em>}
          </span>)}
        </div>
      </Modal>
    )}

    {shareOpen && (
      <Modal
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        title="Share package"
        subtitle={sub.name}
        footer={<button className="button button-outline compact-button" type="button" onClick={() => setShareOpen(false)}>Close</button>}
      >
        <PackageShareCard sub={sub} unlimited={unlimited} used={used} cap={cap} pct={pct} throttled={throttled} exhausted={exhausted} models={models} price={price} />
      </Modal>
    )}

    <PackageActions sub={sub} onChanged={onChanged}/>
  </article>;
}

export default function BillingPage() {
  const { getToken } = useAuth();
  const [plan, setPlan] = useState<string | null>(null);
  const [credits, setCredits] = useState("0");
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [freeUsed, setFreeUsed] = useState(0);
  const [freeLimit, setFreeLimit] = useState(20_000_000);
  const [freeResetAt, setFreeResetAt] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>("loading");

  // Browse plans: public catalogue + purchase flow (QRIS / credits / free).
  const [pubPlans, setPubPlans] = useState<PricingPlan[]>([]);
  const [pubStatus, setPubStatus] = useState<Status>("loading");
  // QRIS purchase modal state.
  const [qrOpen, setQrOpen] = useState(false);
  const [modelPopup, setModelPopup] = useState<{ models: { id?: string; name: string; provider: string; available?: boolean }[]; name: string } | null>(null);
  const [detailPopup, setDetailPopup] = useState<{ plan: PricingPlan; lang: "en" | "id" } | null>(null);
  const [cancelReason, setCancelReason] = useState<{ orderId: string; reason: string } | null>(null);
  const [qrOrder, setQrOrder] = useState<{
    orderId: string;
    qrString: string | null;
    /** Gateway-hosted PNG of the same code — how a sandbox QR is actually scanned. */
    qrImageUrl?: string | null;
    totalIdr: number;
    amountIdr: number;
    feeIdr: number;
    expiresAt: string | null;
    isSandbox: boolean;
  } | null>(null);
  const [qrStatus, setQrStatus] = useState<"pending" | "completed" | "canceled">("pending");
  const [qrError, setQrError] = useState("");
  const [copied, setCopied] = useState(false);
  const [qrCopyState, setQrCopyState] = useState<"idle" | "busy" | "done">("idle");
  const [qrDownloadState, setQrDownloadState] = useState<"idle" | "busy" | "done">("idle");
  /** Download renders a separate branded canvas; the on-screen QR stays bare and scanner-friendly. */
  const qrDownloadCanvasRef = useRef<HTMLCanvasElement>(null);
  const [purchasing, setPurchasing] = useState<string | null>(null); // planId being purchased
  const [planError, setPlanError] = useState("");
  const [paymentReady, setPaymentReady] = useState<boolean | null>(null);
  const [paymentMessage, setPaymentMessage] = useState("");
  /**
   * Live stock snapshot per plan id, refreshed on Buy click (and on list load).
   * Used for the badge (remaining slots / out of stock) and the stock guard.
   */
  const [stockInfo, setStockInfo] = useState<Record<string, { stock: number | null; liveCount: number; soldOut: boolean }>>({});

  // Payment method popup state
  const [paymentPopup, setPaymentPopup] = useState<{ plan: PubPlan; methods: PaymentMethodItem[]; rates: { idrToCredits: number } | null; usdRate: number | null; usdRateUpdatedAt: string | null } | null>(null);
  // Crypto (CoinPayments) plan checkout: the invoice UUID the coin picker polls.
  const [planCryptoOrder, setPlanCryptoOrder] = useState<{ orderId: string; invoiceId: string; totalUsd: number; expiresAt: string | null } | null>(null);
  // Countdown for the crypto modal — must be a top-level hook, not inside JSX.
  const planCryptoTimeLeft = useTimeLeft(planCryptoOrder?.expiresAt ?? null);
  // The coin the buyer picked in the crypto picker — drives the YOU PAY display.
  const [planCryptoSelected, setPlanCryptoSelected] = useState<CryptoOption | null>(null);
  const [planCryptoCopied, setPlanCryptoCopied] = useState(false);
  const [paymentMethodsLoading, setPaymentMethodsLoading] = useState(false);
  const [paymentPopupBusy, setPaymentPopupBusy] = useState(false);
  const [paymentPopupError, setPaymentPopupError] = useState("");
  const [selectedMethodId, setSelectedMethodId] = useState("");
  /** Buyer-facing channels for the plan checkout; empty means "fall back to the flat list". */
  /**
   * Buyer-facing channels for the plan checkout. Empty means the backend (or this deploy)
   * has no channel grouping yet, and the picker falls back to the flat method list.
   */
  const [paymentChannels, setPaymentChannels] = useState<Array<{
    id: string; name: string; subtitle: string; category: string; currency: string;
    icon: string | null; visibility: string; isActive: boolean;
    available: boolean; preferredGatewayId: string | null;
    gateways: Array<{ id: string; name: string; gateway: string }>;
  }>>([]);
  const [paymentSuccess, setPaymentSuccess] = useState(false);

  const [invoiceResult, setInvoiceResult] = useState<InvoiceResult | null>(null);
  const [invoiceStatus, setInvoiceStatus] = useState<Status>("loading");
  const [invoicePage, setInvoicePage] = useState(1);
  const [invoiceRefreshKey, setInvoiceRefreshKey] = useState(0);

  const load = useCallback(async () => {
    setStatus("loading");
    try {
      const token = await getToken();
      const res = await fetch("/backend/api/v1/users/me", { headers: { Authorization: `Bearer ${token ?? ""}` }, cache: "no-store" });
      if (!res.ok) { setStatus("error"); return; }
      const data = await res.json() as {
        user?: { plan?: string; credits?: unknown; freeTokensUsed?: number; freeTokensLimit?: number; freeTokensResetAt?: string | null };
        subscriptions?: Subscription[];
      };
      setPlan(typeof data.user?.plan === "string" ? data.user.plan : "STANDARD");
      setCredits(typeof data.user?.credits === "string" ? data.user.credits : "0");
      setFreeUsed(typeof data.user?.freeTokensUsed === "number" ? data.user.freeTokensUsed : 0);
      setFreeLimit(typeof data.user?.freeTokensLimit === "number" ? data.user.freeTokensLimit : 20_000_000);
      setFreeResetAt(data.user?.freeTokensResetAt ?? null);
      setSubs(Array.isArray(data.subscriptions) ? data.subscriptions : []);
      setStatus("ready");
    } catch { setStatus("error"); }
  }, [getToken]);

  useEffect(() => { if (CLERK_ENABLED) void load(); else setStatus("ready"); }, [load]);

  // Load public pricing plans (no auth needed, but we pass it anyway).
  const loadPlans = useCallback(async () => {
    setPubStatus("loading");
    try {
      const res = await fetch("/backend/api/v1/pricing-plans", { cache: "no-store" });
      if (!res.ok) { setPubStatus("error"); return; }
      const data = await res.json() as { data?: PricingPlan[] };
      setPubPlans(Array.isArray(data.data) ? data.data : []);
      setPubStatus("ready");
    } catch { setPubStatus("error"); }
  }, []);

  useEffect(() => { void loadPlans(); }, [loadPlans]);

  // QRIS order polling.
  const qrOrderId = qrOrder?.orderId ?? null;
  const qrOrderStatus = qrStatus;
  const qrExpiresAt = qrOrder?.expiresAt ?? null;

  const qrTimeLeft = useTimeLeft(qrOrder?.expiresAt ?? null);
  const qrPastDeadline = qrTimeLeft !== null && qrTimeLeft <= 0;
  const sandboxRefused = qrError.includes("sandbox mode");
  const qrDead = (qrStatus === "pending" && qrPastDeadline) || sandboxRefused;

  /** Copy the gateway-hosted image URL as text. This is deliberately distinct from copying the
   * QR payload string: pasting the image URL previews the actual code, regardless of browser
   * support for image clipboard writes. */
  const copyQrImageUrl = async () => {
    if (!qrOrder?.qrImageUrl || qrCopyState !== "idle") return;
    setQrCopyState("busy");
    const copied = await copyTextToClipboard(qrOrder.qrImageUrl);
    if (!copied) {
      setQrCopyState("idle");
      setQrError("Could not copy the image URL. Open the QR image and copy it from there.");
      return;
    }
    setQrCopyState("done");
    window.setTimeout(() => setQrCopyState("idle"), 2200);
  };

  /** Download the same Devora-branded QR card in sandbox and production. The gateway image URL
   * is a separate Copy image URL action; downloads always include our custom frame. */
  const downloadQrImage = async () => {
    if (!qrOrder || qrDownloadState !== "idle") return;
    setQrDownloadState("busy");
    try {
      if (!qrOrder.qrString) throw new Error("QR payload is not available.");
      const dataUrl = await renderBrandedQrCard({
        value: qrOrder.qrString,
        method: "QRIS",
        amount: formatRupiah(qrOrder.totalIdr),
        orderId: qrOrder.orderId,
      });
      const link = document.createElement("a");
      link.download = `devora-qris-${qrOrder.orderId}.png`;
      link.href = dataUrl;
      link.click();
      setQrDownloadState("done");
      window.setTimeout(() => setQrDownloadState("idle"), 2200);
    } catch {
      setQrDownloadState("idle");
      setQrError("Could not download the QR image. Please try again.");
    }
  };

  const copyQrString = async () => {
    if (!qrOrder?.qrString) return;
    const copied = await copyTextToClipboard(qrOrder.qrString);
    if (!copied) {
      setQrError("Clipboard is blocked on this connection — select the text and copy it manually.");
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  useEffect(() => {
    if (!qrOpen || qrOrderId === null || qrOrderStatus !== "pending") return;
    let stopped = false;
    let handle: number | undefined;
    const expiryMs = qrExpiresAt === null ? null : new Date(qrExpiresAt).getTime();

    const poll = async () => {
      try {
        const token = await getToken();
        const res = await fetch(`/backend/api/v1/topups/${encodeURIComponent(qrOrderId)}`, {
          headers: { Authorization: `Bearer ${token ?? ""}` }, cache: "no-store",
        });
        if (stopped) return;
        if (!res.ok) {
          const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
          if (res.status === 409 && body?.error?.message) {
            setQrError(body.error.message);
            if (handle !== undefined) window.clearInterval(handle);
            stopped = true;
          }
          return;
        }
        const data = await res.json() as { topup?: {
          orderId: string;
          status: "pending" | "completed" | "canceled";
          credits: string;
          amountIdr: number;
          feeIdr: number;
          totalIdr: number;
          paymentMethod: string;
          qrString: string | null;
          qrImageUrl?: string | null;
          vaNumber: string | null;
          expiresAt: string | null;
          isSandbox: boolean;
          expired: boolean;
          createdAt: string;
          completedAt: string | null;
        } };
        if (stopped || !data.topup) return;
        const t = data.topup;
        setQrStatus(t.status);
        setQrOrder(prev => prev ? {
          ...prev,
          qrString: t.qrString ?? prev.qrString,
          qrImageUrl: t.qrImageUrl ?? prev.qrImageUrl,
          totalIdr: t.totalIdr,
          amountIdr: t.amountIdr,
          feeIdr: t.feeIdr,
          expiresAt: t.expiresAt,
          isSandbox: t.isSandbox,
        } : prev);
        if (t.status === "completed") {
          if (handle !== undefined) window.clearInterval(handle);
          stopped = true;
          void load();
        }
        if (t.status !== "pending" && handle !== undefined) {
          window.clearInterval(handle);
          stopped = true;
        }
      } catch { /* transient, next tick retries */ }
    };

    handle = window.setInterval(() => {
      if (stopped) return;
      if (expiryMs !== null && Number.isFinite(expiryMs) && Date.now() > expiryMs) {
        window.clearInterval(handle!);
        stopped = true;
        void poll();
        return;
      }
      void poll();
    }, PLAN_POLL_MS);

    return () => {
      stopped = true;
      if (handle !== undefined) window.clearInterval(handle);
    };
  }, [qrOpen, qrOrderId, qrOrderStatus, qrExpiresAt, getToken, load]);

  // Poll the crypto (CoinPayments) order too. The webhook settles it server-side, but the
  // buyer is sitting on the crypto modal — without this they would have to reload to learn
  // the package was granted. Same interval and same endpoint as the QRIS poll above.
  useEffect(() => {
    const cryptoOrderId = planCryptoOrder?.orderId ?? null;
    if (planCryptoOrder === null || cryptoOrderId === null) return;
    let stopped = false;
    let handle: number | undefined;

    const poll = async () => {
      try {
        const token = await getToken();
        const res = await fetch(`/backend/api/v1/topups/${encodeURIComponent(cryptoOrderId)}`, {
          headers: { Authorization: `Bearer ${token ?? ""}` }, cache: "no-store",
        });
        if (stopped) return;
        if (!res.ok) return;
        const data = await res.json() as { topup?: { status: "pending" | "completed" | "canceled" } };
        if (stopped || !data.topup) return;
        if (data.topup.status === "completed") {
          if (handle !== undefined) window.clearInterval(handle);
          stopped = true;
          // Close the payment modal and show the success state — same as the credits page.
          setPlanCryptoOrder(null);
          setPaymentSuccess(true);
          void load();
        } else if (data.topup.status !== "pending") {
          if (handle !== undefined) window.clearInterval(handle);
          stopped = true;
          setPlanCryptoOrder(null);
          void load();
        }
      } catch { /* transient, next tick retries */ }
    };

    handle = window.setInterval(() => { if (!stopped) void poll(); }, PLAN_POLL_MS);
    return () => {
      stopped = true;
      if (handle !== undefined) window.clearInterval(handle);
    };
  }, [planCryptoOrder, getToken, load]);

  /**
   * Live stock check at the moment the user clicks Buy. The plans list already
   * carries a stock snapshot, but live subscriptions can change between page load
   * and click, so re-read the authoritative value from the backend. Returns true
   * when buying is allowed. On network failure we trust the list snapshot (fail
   * open) — no hard block, matching the "no blocker at settlement" rule.
   */
  const checkPlanStock = async (planId: string, fallbackSoldOut: boolean): Promise<boolean> => {
    try {
      const res = await fetch(`/backend/api/v1/pricing-plans/${encodeURIComponent(planId)}/stock`, { cache: "no-store" });
      if (!res.ok) return !fallbackSoldOut;
      const d = await res.json() as { soldOut?: boolean; stock?: number | null; liveCount?: number };
      const soldOut = d.soldOut === true;
      setStockInfo(prev => ({
        ...prev,
        [planId]: { stock: d.stock ?? null, liveCount: d.liveCount ?? 0, soldOut },
      }));
      if (soldOut) {
        setPlanError(`Out of stock — all ${d.stock ?? "available"} slots are taken (${d.liveCount ?? 0} active).`);
        return false;
      }
      setPlanError("");
      return true;
    } catch {
      return !fallbackSoldOut; // fail open; list snapshot remains the guard
    }
  };

  const openPaymentPopup = async (plan: PubPlan) => {
    setPaymentPopupError("");
    // Re-check live stock when Buy is clicked. No decrement and no settlement
    // blocker — this is the only place stock matters, exactly as requested.
    const listPlan = pubPlans.find(p => p.id === plan.id);
    if (!(await checkPlanStock(plan.id, listPlan?.soldOut ?? false))) return;
    setPlanError("");
    // The modal always opens so the user can see WHY a method is unavailable —
    // same behaviour as the credits top-up dialog. The hard guard is the
    // `available` flag on each method from /payment/methods (gateway health is
    // checked server-side), rendered as a disabled option with its reason.
    setPaymentMethodsLoading(true);
    setSelectedMethodId("");
    setPaymentPopup({ plan, methods: [], rates: null, usdRate: null, usdRateUpdatedAt: null });
    try {
      const token = await getToken();
      const res = await fetch("/backend/api/v1/payment/methods", {
        headers: { Authorization: `Bearer ${token ?? ""}` },
      });
      if (!res.ok) { setPaymentPopupError("Could not load payment methods."); return; }
      const data = await res.json() as { methods?: PaymentMethodItem[]; rates?: { fromCurrency: string; toCurrency: string; rate: string | number }[] };
      const all = data.methods ?? [];
      // Read the live IDR→CREDITS rate from the same table the backend prices with.
      // No hardcoded fallback: if the row is missing the rail shows a dash rather than
      // a made-up number.
      const idrRateRow = (data.rates ?? []).find(r => r.fromCurrency === "IDR" && r.toCurrency === "CREDITS");
      const idrToCredits = idrRateRow ? Number(idrRateRow.rate) : 0;
      // The plan's own rail list decides what is offered. A legacy card with no list
      // stored falls back to IDR — the rail it was always sold on.
      const rails = plan.paymentMethods?.length ? plan.paymentMethods : ["IDR"];
      // Each rail maps to the payment_methods categories that can serve it. A method the
      // plan does not accept is left out entirely rather than shown as disabled.
      // Additionally, the CREDITS rail is only offered when the plan has a positive base
      // price. Credits are derived from price_idr at the live idr_per_credit rate, so a
      // zero-price plan has nothing to charge.
      const allowedCategories = new Set<string>();
      if (rails.includes("IDR")) allowedCategories.add("idr");
      if (rails.includes("CREDITS") && Number(plan.price) > 0) allowedCategories.add("credits");
      if (rails.includes("USD")) allowedCategories.add("usd");
      const filtered = allowedCategories.size === 0
        ? all
        : all.filter(m => allowedCategories.has(m.category));

      // Channels are the buyer-facing grouping, and they are what the picker renders when
      // they load. Best-effort: the flat method list above still works, so a channels
      // failure degrades to the old behaviour instead of blocking the purchase.
      try {
        const cRes = await fetch("/backend/api/v1/payment/channels", {
          headers: { Authorization: `Bearer ${token ?? ""}` },
        });
        if (cRes.ok) {
          const cData = await cRes.json() as { channels?: typeof paymentChannels };
          // Two filters, and both matter:
          //   visibility — a channel that is not launched (VA/GoPay/DANA) must not appear;
          //   category   — the plan only accepts some rails, so a channel it cannot charge
          //                is not an option either.
          // The backend already hides unlaunched channels from non-superusers; repeating it
          // here keeps the rule true even if a response is spliced from a cached superuser
          // call or an older deploy.
          setPaymentChannels(
            (cData.channels ?? []).filter(c =>
              (c.visibility === "active" || c.visibility === "private")
              && (allowedCategories.size === 0 || allowedCategories.has(c.category)),
            ),
          );
        }
      } catch { /* keep the flat list */ }
      // Do not preselect a method whose gateway is down — it renders disabled and Continue
      // would refuse it. Fall back to the first available method that is not credit-short.
      const methodAvailable = (m: PaymentMethodItem) => m.available !== false;
      // Live USD→IDR for the USD rail, from the same rate table the credits page uses.
      // No hardcoded divisor — the number comes from the backend or not at all.
      let usdRate: number | null = null;
      let usdRateUpdatedAt: string | null = null;
      try {
        const rateRes = await fetch("/backend/api/v1/payment/usd-rate", { cache: "no-store" });
        if (rateRes.ok) {
          const rateData = await rateRes.json() as { usdToCredits?: number | null; effectiveUsdToIdr?: number | null; updatedAt?: string | null };
          usdRate = rateData.effectiveUsdToIdr ?? rateData.usdToCredits ?? null;
          usdRateUpdatedAt = rateData.updatedAt ?? null;
        }
      } catch { /* rate unavailable — the USD rail shows a dash rather than a made-up price */ }
      // Preselect the first usable method: available, visible, and (for credits) affordable.
      const creditsEquivalent = idrToCredits > 0 ? Math.round(Number(plan.price) / idrToCredits) : 0;
      const usable = filtered.find(m =>
        methodAvailable(m)
        && (m.visibility === "active" || m.visibility === "private" || m.isActive)
        && !(m.category === "credits" && creditsEquivalent > 0 && Number(credits) < creditsEquivalent)
      );
      setSelectedMethodId(usable?.id ?? "");
      setPaymentPopup({ plan, methods: filtered, rates: { idrToCredits } , usdRate, usdRateUpdatedAt });
    } catch {
      setPaymentPopupError("Could not reach the server.");
      setPlanError("Could not reach the server.");
    } finally {
      setPaymentMethodsLoading(false);
    }
  };

  /** Confirm payment with selected method — calls new /api/v1/payment/orders. */
  const confirmPayment = async () => {
    if (!paymentPopup || !selectedMethodId) return;
    // Same rule as the top-up dialog: the id may be a channel's preferred gateway, which the
    // flat method list does not necessarily contain. Accept either source.
    const chosen = paymentPopup.methods.find(m => m.id === selectedMethodId)
      ?? paymentChannels.flatMap(c => c.gateways).find(g => g.id === selectedMethodId);
    if (!chosen) { setPaymentPopupError("Please select a payment method."); return; }
    if ("available" in chosen && chosen.available === false) {
      const reason = "unavailableReason" in chosen ? chosen.unavailableReason : null;
      setPaymentPopupError(`${reason || "Temporarily unavailable."} Please choose another method.`);
      return;
    }
    setPaymentPopupBusy(true);
    setPaymentPopupError("");
    try {
      const token = await getToken();
      const res = await fetch("/backend/api/v1/payment/orders", {
        method: "POST",
        headers: { Authorization: `Bearer ${token ?? ""}`, "content-type": "application/json" },
        body: JSON.stringify({ paymentMethodId: selectedMethodId, planId: paymentPopup.plan.id }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        setPaymentPopupError(body?.error?.message ?? "Payment failed.");
        return;
      }
      const data = await res.json() as {
        status: string;
        qrString?: string | null;
        qrImageUrl?: string | null;
        isSandbox?: boolean;
        orderId?: string;
        topupOrderId?: string;
        expiresAt?: string | null;
        totalIdr?: number;
        totalUsd?: number;
        method?: string;
        gateway?: string;
      };
      // Crypto (CoinPayments) returns the invoice UUID as qrString, same shape as the
      // credits top-up. Route it to the crypto picker rather than the QR modal, which
      // would render a UUID as a QR code.
      const isCrypto = data.method === "coinpayments" || data.gateway === "coinpayments";
      if (isCrypto) {
        setPlanCryptoOrder({
          orderId: data.topupOrderId ?? data.orderId ?? "",
          invoiceId: data.qrString ?? "",
          totalUsd: data.totalUsd ?? 0,
          expiresAt: data.expiresAt ?? null,
        });
        setPaymentPopup(null);
        return;
      }
      if (data.status === "completed") {
        setPaymentPopup(null);
        setPaymentSuccess(true);
        void load();
      } else if (data.qrString) {
        // Show QR — reuse existing QR modal
        setQrOrder({
          orderId: data.topupOrderId ?? data.orderId ?? "",
          qrString: data.qrString,
          qrImageUrl: data.qrImageUrl ?? null,
          totalIdr: data.totalIdr ?? 0,
          amountIdr: 0,
          feeIdr: 0,
          expiresAt: data.expiresAt ?? null,
          // The gateway decides this, not the caller: it was hardcoded false, so a sandbox order
          // rendered as if it were live and the "opens the image" affordance never appeared.
          isSandbox: data.isSandbox ?? false,
        });
        setQrStatus("pending");
        setQrError("");
        setCopied(false);
        setQrOpen(true);
        setPaymentPopup(null);
      } else {
        setPaymentPopupError("Unexpected response from server.");
      }
    } catch {
      setPaymentPopupError("Could not reach the server.");
    } finally {
      setPaymentPopupBusy(false);
    }
  };

  // Purchase handler: POST /api/v1/pricing-plans/:id/purchase
  const buy = useCallback(async (planId: string, method: "idr" | "credits" | "free") => {
    setPlanError("");
    // Live stock guard for the direct (free / credits) purchase path too.
    try {
      const sr = await fetch(`/backend/api/v1/pricing-plans/${encodeURIComponent(planId)}/stock`, { cache: "no-store" });
      if (sr.ok) {
        const sd = await sr.json() as { soldOut?: boolean; stock?: number | null; liveCount?: number };
        setStockInfo(prev => ({
          ...prev,
          [planId]: { stock: sd.stock ?? null, liveCount: sd.liveCount ?? 0, soldOut: sd.soldOut === true },
        }));
        if (sd.soldOut === true) {
          setPlanError(`Out of stock — all ${sd.stock ?? "available"} slots are taken (${sd.liveCount ?? 0} active).`);
          return;
        }
      }
    } catch { /* fail open; no block at settlement */ }
    setPurchasing(planId);
    try {
      const token = await getToken();
      const res = await fetch(`/backend/api/v1/pricing-plans/${encodeURIComponent(planId)}/purchase`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token ?? ""}`, "content-type": "application/json" },
        body: JSON.stringify({ paymentMethod: method }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        setPlanError(body?.error?.message ?? "Purchase failed.");
        return;
      }
      const data = await res.json() as {
        ok?: boolean;
        method?: string;
        orderId?: string;
        qrString?: string | null;
        qrImageUrl?: string | null;
        isSandbox?: boolean;
        totalIdr?: number;
        expiresAt?: string | null;
      };
      if (method === "idr" && data.orderId) {
        setQrOrder({
          orderId: data.orderId,
          qrString: data.qrString ?? null,
          qrImageUrl: data.qrImageUrl ?? null,
          totalIdr: data.totalIdr ?? 0,
          amountIdr: 0,
          feeIdr: 0,
          expiresAt: data.expiresAt ?? null,
          isSandbox: data.isSandbox ?? false,
        });
        setQrStatus("pending");
        setQrError("");
        setCopied(false);
        setQrOpen(true);
      } else {
        // credits or free → success → reload
        void load();
      }
    } catch {
      setPlanError("Could not reach the server.");
    } finally {
      setPurchasing(null);
    }
  }, [getToken, load]);

  // Single fetch effect for invoices — AbortController ensures only the latest wins.
  // invoiceResult is committed atomically: data + total + page always come from the same response.
  useEffect(() => {
    const controller = new AbortController();

    async function load() {
      setInvoiceStatus("loading");
      const params = new URLSearchParams({ page: String(invoicePage), limit: "10" });

      try {
        const token = await getToken();
        const res = await fetch(`/backend/api/v1/invoices?${params}`, {
          headers: { Authorization: `Bearer ${token ?? ""}` },
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) {
          if (!controller.signal.aborted) setInvoiceStatus("error");
          return;
        }
        const data = await res.json() as { invoices?: TopupRow[]; pagination?: Pagination };
        if (!controller.signal.aborted) {
          setInvoiceResult({
            data: data.invoices ?? [],
            total: data.pagination?.total ?? 0,
            totalPages: data.pagination?.totalPages ?? 1,
            page: data.pagination?.page ?? invoicePage,
          });
          setInvoiceStatus("ready");
        }
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") return;
        if (!controller.signal.aborted) setInvoiceStatus("error");
      }
    }

    void load();
    return () => controller.abort();
  }, [invoicePage, getToken, invoiceRefreshKey]);

  // Pre-flight: check that Pakasir is ready before allowing QRIS plan purchases.
  // Fetched once on mount — not polled, because it is a one-time gate, not a live status.
  useEffect(() => {
    let cancelled = false;
    fetch("/backend/api/v1/health/pakasir")
      .then(res => {
        if (cancelled) return;
        if (res.ok) {
          setPaymentReady(true);
        } else {
          setPaymentReady(false);
          res.json()
            .then((body: { message?: string }) => {
              if (!cancelled) setPaymentMessage(body?.message ?? "The payment gateway is not available.");
            })
            .catch(() => {
              if (!cancelled) setPaymentMessage("The payment gateway is not available.");
            });
        }
      })
      .catch(() => {
        if (cancelled) return;
        setPaymentReady(false);
        setPaymentMessage("Could not reach the payment gateway.");
      });
    return () => { cancelled = true; };
  }, []);

  const activeTier = plan ?? "STANDARD";
  const hasSubs = subs.length > 0;
  const freeCapLifted = activeTier !== "STANDARD" || hasSubs;
  const ringPct = freeCapLifted ? 0 : Math.min(327, Math.round((freeUsed / freeLimit) * 327));
  // The soonest expiry across every live subscription is what the account should plan around.
  const nextExpiry = subs
    .map(s => s.expiresAt)
    .filter((e): e is string => e !== null)
    .sort()[0] ?? null;

  return <div className="page-stack">
    <div className="page-heading"><div><div className="eyebrow small-eyebrow"><CreditCard size={14}/> MAIN / BILLING</div><h1>Billing</h1><p>Your plan, the allowances it grants, and what is left of them.</p></div></div>

    {/* ---------- current plan ---------- */}
    {(() => {
      const look = planLook(activeTier);
      return <section className="console-section bplan-hero">
        <div className="bplan-head">
          <div className="bplan-id">
            <span className={`bplan-tile bplan-tile-${look.key.toLowerCase()}`}>
              <PlanMark plan={activeTier} size={22}/>
            </span>
            <div className="bplan-copy">
              <span className="section-tag">CURRENT PLAN</span>
              <h2>{activeTier}</h2>
              <p>{hasSubs
                ? `On ${subs.length} active ${subs.length === 1 ? "package" : "packages"}, plus pay-as-you-go credits.`
                : "Pay-as-you-go. Every model is billed from your credits; a package would add a free allowance on top."}</p>
            </div>
          </div>
        </div>
        <div className="bplan-stats">
          <div className="bplan-stat">
            <span className="bplan-stat-label"><Coins size={13}/> CREDITS</span>
            <strong>{formatCredits(credits)}</strong>
            <small>pay-as-you-go balance</small>
          </div>
          <div className="bplan-stat">
            <span className="bplan-stat-label"><Package size={13}/> ACTIVE PACKAGES</span>
            <strong>{subs.length}</strong>
            <small>{hasSubs ? "see below" : "none yet"}</small>
          </div>
          <div className="bplan-stat">
            <span className="bplan-stat-label"><Clock size={13}/> {nextExpiry === null ? "RENEWAL DATE" : "NEXT EXPIRY"}</span>
            <strong>{nextExpiry === null ? "—" : stamp(nextExpiry)}</strong>
            <small>{nextExpiry === null ? "no active subscription" : daysLeft(nextExpiry)}</small>
          </div>
        </div>
      </section>;
    })()}

    {/* ---------- free tokens ---------- */}
    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">01</span><div><h2>Free tokens</h2><p>Your lifetime allowance for free and event-covered models — used before credits.</p></div></div>
      </div>

      <div className="overview-divider" />

      {/* Percentage display — large number, small label, centered */}
      <div className="allowance-percent">
        <strong>{freeCapLifted ? "∞" : `${Math.round((freeUsed / freeLimit) * 100)}`}<small>{freeCapLifted ? "" : "%"}</small></strong>
        <span>used</span>
      </div>

      <div className="overview-divider" />

      {/* 3 columns: USED / LIMIT / REMAINING */}
      <div className="overview-stats">
        <div>
          <small>USED</small>
          <strong>{formatCounter(freeUsed)}</strong>
        </div>
        <div>
          <small>LIMIT</small>
          <strong>{formatCounter(freeLimit)}</strong>
        </div>
        <div>
          <small>REMAINING</small>
          <strong>{formatCounter(Math.max(0, freeLimit - freeUsed))}</strong>
        </div>
      </div>

      <div className="overview-divider" />

      <div className={`allowance-status-card${freeCapLifted ? " status-ok" : freeUsed >= freeLimit ? " status-warn" : " status-ok"}`}>
        <div className="allowance-status-body">
          <div className="allowance-status-title">
            {freeCapLifted ? <ArrowUpRight size={14}/> : freeUsed >= freeLimit ? <AlertTriangle size={14}/> : <Info size={14}/>}
            <strong>{freeCapLifted ? "CAP LIFTED" : freeUsed >= freeLimit ? "EXHAUSTED" : `${Math.round((freeUsed / freeLimit) * 100)}% USED`}</strong>
          </div>
          <span>{freeCapLifted
            ? "Your tier has no free token limit — free and event models are unlimited."
            : freeUsed >= freeLimit
              ? "Free tokens used up — requests fall through to credits."
              : `${formatCounter(freeLimit - freeUsed)} tokens remaining`}</span>
        </div>
      </div>

      <div className="free-tokens-reset">
        {freeResetAt
          ? <>Last reset: {new Date(freeResetAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</>
          : <>Never reset — your full allowance is intact.</>}
        <span className="cell-sub"> · Resets are rolled daily across exhausted accounts.</span>
      </div>
    </section>

    {/* ---------- payment success modal (for instant/credits payment) ---------- */}
    {paymentSuccess && (
      <Modal
        open={paymentSuccess}
        onClose={() => setPaymentSuccess(false)}
        title="Purchase complete"
        subtitle="Your plan is now active."
        footer={<button className="button button-ink compact-button" type="button" onClick={() => setPaymentSuccess(false)}><Check size={15}/> Done</button>}
      >
        <div className="topup-settled">
          <span className="topup-settled-mark"><Check size={26}/></span>
          <div className="topup-settled-copy">
            <strong>Plan activated</strong>
            <small>Your new package is now live.</small>
          </div>
        </div>
      </Modal>
    )}

    {/* ---------- subscriptions ---------- */}
    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">02</span><div><h2>Active packages</h2><p>Your active subscription packages.</p></div></div>
      </div>

      {status === "loading" && <div className="table-empty"><Loader2 size={19} className="row-spinner"/><strong>Loading your plan…</strong></div>}
      {status === "error" && <div className="table-empty"><X size={19}/><strong>Could not load your plan</strong><button type="button" className="button button-outline compact-button" onClick={() => void load()}>Retry</button></div>}
      {status === "ready" && !hasSubs && <div className="table-empty">
        <Coins size={19}/><strong>No active package</strong>
        <p>You are on pay-as-you-go credits. Redeem a voucher to activate a package.</p>
      </div>}
      {status === "ready" && hasSubs && <>
        <div className="billing-sub-notice"><AlertTriangle size={14} /> Each package can only be active once at a time. To buy the same package again, remove the active one first. You can hold multiple different packages simultaneously.</div>
        <div className="billing-subs">
          {subs.map(s => {
            const matchingPlan = pubPlans.find(p => p.package?.id === s.packageId || p.id === s.packageId);
            return <SubscriptionCard key={s.id} sub={s} onChanged={() => void load()} price={matchingPlan?.price ?? 0} />;
          })}
        </div>
      </>}
    </section>

    {/* ---------- browse plans ---------- */}
    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">03</span><div><h2>Browse plans</h2><p>Purchase a package with IDR (QRIS), credits, or activate a free plan.</p></div></div>
      </div>

      {planError && <p className="voucher-message voucher-error" role="alert"><AlertTriangle size={14}/>{planError}</p>}

      {pubStatus === "loading" && <div className="table-empty"><Loader2 size={19} className="row-spinner"/><strong>Loading plans…</strong></div>}
      {pubStatus === "error" && <div className="table-empty"><X size={19}/><strong>Could not load plans</strong><button type="button" className="button button-outline compact-button" onClick={() => void loadPlans()}>Retry</button></div>}
      {pubStatus === "ready" && pubPlans.length === 0 && <div className="table-empty"><Package size={19}/><strong>No plans available</strong></div>}

      {pubStatus === "ready" && pubPlans.length > 0 && <div className="billing-plans-grid">
        {pubPlans.map((p, i) => {
          const pkg = p.package;
          const unlimited = pkg.category === "unlimited";
          const granted = unlimited ? pkg.fairUseCap : pkg.tokenCap;
          const isFree = p.price === 0;
          // Rails this card accepts, in a stable order. A legacy card with no list
          // falls back to IDR — the rail every pre-multi-select card was sold on.
          const rails = p.paymentMethods?.length
            ? (["IDR", "CREDITS", "USD"] as const).filter(r => p.paymentMethods.includes(r) && !(r === "CREDITS" && p.price <= 0))
            : ["IDR"];
          const railsLabel = rails.length <= 1
            ? `via ${rails[0] === "IDR" ? "IDR" : rails[0] === "CREDITS" ? "credits" : "USD"}`
            : `via ${rails.map(r => r === "CREDITS" ? "credits" : r).slice(0, -1).join(", ")} or ${rails[rails.length - 1] === "CREDITS" ? "credits" : rails[rails.length - 1]}`;
          const isCurrent = subs.some(s => s.packageId === pkg.id);
          const busy = purchasing === p.id;
          return <article key={p.id} className={`billing-plan-card pkg-card pkg-card-${["mint", "coral", "violet"][i % 3]}`}>
            <div className="pkg-card-top">
              <span className="pkg-icon">{unlimited ? <InfinityIcon size={20}/> : <Package size={20}/>}</span>
              <div className="pkg-card-top-right">
                {(() => {
                  const live = stockInfo[p.id];
                  const stock = live ? live.stock : p.stock;
                  const count = live ? live.liveCount : p.liveCount;
                  if (stock === null || stock === undefined) return null; // unlimited — no badge
                  const outOfStock = (live?.soldOut ?? p.soldOut) || count >= stock;
                  if (isCurrent) return null;
                  const remaining = Math.max(0, stock - count);
                  return <span
                    className={`billing-badge ${outOfStock ? "billing-badge-warn" : "billing-badge-ok"}`}
                    role="status"
                    title={outOfStock ? "No slots left" : `${remaining} of ${stock} slots left`}
                  >
                    {outOfStock ? "Out of stock" : `${remaining} left`}
                  </span>;
                })()}
                <button
                  type="button"
                  className="pkg-info-btn"
                  title="Package details"
                  aria-label={`Details for ${p.displayName}`}
                  onClick={() => setDetailPopup({ plan: p, lang: "en" })}
                >
                  <Info size={15}/>
                </button>
              </div>
            </div>
            <h2 className="pkg-name">{p.displayName}</h2>
            {p.displayDescription && <p className="pkg-desc">{p.displayDescription}</p>}

            {p.features.length > 0 && <ul className="pkg-features">
              {p.features.map((f, idx) => <li key={idx}><Check size={13}/> {f}</li>)}
            </ul>}

            <div className="pkg-price">
              {!isFree && <div><span className="pkg-price-idr">{p.price.toLocaleString("id-ID")}</span></div>}
              {!isFree && <div><span className="pkg-price-method">{railsLabel}</span></div>}
              {isFree && <span className="pkg-price-free">Free</span>}
            </div>

            <dl className="pkg-facts">
              <div>
                <dt>Token allowance</dt>
                <dd>{unlimited
                  ? <span>Unlimited</span>
                  : <>{granted ? formatCounter(Number(granted)) : "—"}<small>tokens</small></>
                }</dd>
              </div>
              <div>
                <dt>Duration</dt>
                <dd>{pkg.durationDays === null ? "Lifetime" : `${pkg.durationDays}`}<small>{pkg.durationDays === null ? "" : "days"}</small></dd>
              </div>
              <div>
                <dt>Request rate</dt>
                <dd>
                  {(() => {
                    // Request rate can be a range (base → throttled after fair use).
                    // An unlimited base is the infinity icon, not the word "Unlimited"
                    // when a throttled rate follows it — "∞ → 20" reads as a real range.
                    const base = pkg.baseRpm;
                    const throt = pkg.throttledRpm;
                    const baseNode = base === null
                      ? <InfinityIcon size={14} style={{ position: "relative", top: "2px" }} />
                      : <strong>{base}</strong>;
                    if (base !== null && throt !== null) {
                      return <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                        <strong>{base}</strong> → <strong>{throt}</strong><small style={{ display: "block" }}>rpm</small>
                      </span>;
                    }
                    if (throt !== null) {
                      // base is unlimited, but rate drops to `throt` after fair use.
                      return <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                        {baseNode} → <strong>{throt}</strong><small style={{ display: "block" }}>rpm</small>
                      </span>;
                    }
                    if (base !== null) {
                      return <><strong>{base}</strong><small>rpm</small></>;
                    }
                    return <span>Unlimited</span>;
                  })()}
                </dd>
              </div>
              <div>
                <dt>Concurrent</dt>
                <dd>
                  {(() => {
                    const base = pkg.baseConcurrency;
                    const throt = pkg.throttledConcurrency;
                    const baseNode = base === null
                      ? <InfinityIcon size={14} style={{ position: "relative", top: "2px" }} />
                      : <strong>{base}</strong>;
                    if (base !== null && throt !== null) {
                      return <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                        <strong>{base}</strong> → <strong>{throt}</strong><small style={{ display: "block" }}>requests</small>
                      </span>;
                    }
                    if (throt !== null) {
                      return <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                        {baseNode} → <strong>{throt}</strong><small style={{ display: "block" }}>requests</small>
                      </span>;
                    }
                    if (base !== null) {
                      return <><strong>{base}</strong><small>requests</small></>;
                    }
                    return <span>Unlimited</span>;
                  })()}
                </dd>
              </div>
            </dl>

            {pkg.models && pkg.models.length > 0 && <div className="pkg-models">
              <span className="pkg-models-label">Models</span>
              {/* Icons only, in one row. The browse card is a comparison surface: five wrapped
                  model names changed the card's height from package to package, and the marks
                  answer "is this the provider mix I want" far faster. Same circular chip the
                  active-plan row uses, overlapped like a stack so three marks read as "several
                  providers" at a glance. Names live in the tooltip; Details opens the full list. */}
              <div className="model-chips model-chips-mini pkg-model-marks">
                {/* Count first, so the stack never implies "this package covers three models"
                    when it covers twenty. */}
                <span className="pkg-model-count">{pkg.models.length}</span>
                {pkg.models.slice(0, 3).map((m, i) =>
                  <span
                    className={m.available === false ? "model-chip-mini model-chip-mini-off" : "model-chip-mini"}
                    key={`${m.provider}/${m.name}-${i}`}
                    title={m.available === false ? `${m.provider} · ${m.name} — unavailable` : `${m.provider} · ${m.name}`}>
                    <ProviderMark provider={m.provider} size={18}/>
                  </span>)}
                {/* Always present, even when the package lists one model: it is the only way
                    into the full list, so showing it conditionally would strand the popup. */}
                <button
                  className="models-more pkg-models-details" type="button"
                  onClick={() => setModelPopup({ models: pkg.models!, name: p.displayName })}>
                  Details
                </button>
              </div>
            </div>}

            <p className="pkg-outcome">
              {unlimited
                ? (pkg.throttledRpm !== null
                  ? <>Fair use: <strong>{formatTokens(Number(pkg.fairUseCap))} tokens</strong> at full speed, then <strong>{pkg.throttledRpm} rpm</strong> — never cut off.</>
                  : <>Truly unlimited — <strong>no fair use cap, no throttle</strong>. Requests never slow down.</>)
                : <>Once the allowance is spent, the plan ends and your account falls back to <strong>pay-as-you-go credits</strong>.</>}
            </p>

            <div className="billing-plan-actions">
              {(() => {
                const live = stockInfo[p.id];
                const count = live ? live.liveCount : p.liveCount;
                const stock = live ? live.stock : p.stock;
                const outOfStock = stock !== null && stock !== undefined && ((live?.soldOut ?? p.soldOut) || count >= stock);
                return <>
                  {isCurrent
                    ? <span className="billing-badge billing-badge-ok billing-plan-current">Current</span>
                    : outOfStock
                    ? <button className="button button-ink compact-button" type="button" disabled title="Out of stock">
                        <QrIcon size={14}/> Buy
                      </button>
                    : <>
                        {isFree
                          ? <button className="button button-ink compact-button" type="button" disabled={busy} onClick={() => void buy(p.id, "free")}>
                              {busy ? <><Loader2 size={14} className="row-spinner"/> …</> : <><Check size={14}/> Activate</>}
                            </button>
                          : <button className="button button-ink compact-button" type="button" disabled={busy} onClick={() => openPaymentPopup(p)}>
                              {busy ? <><Loader2 size={14} className="row-spinner"/> …</> : <><QrIcon size={14}/> Buy</>}
                            </button>}
                      </>}
                </>;
              })()}
            </div>
          </article>;
        })}
      </div>}
    </section>

    {/* ---------- invoices ---------- */}
    <section className="console-section invoice-section">
      <div className="section-title-row">
        <div><span className="section-index">04</span><div><h2>Invoice history</h2><p>Plan purchases — IDR, credits, or crypto.</p></div></div>
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 5 }}>
        <button className="button button-outline compact-button" type="button" onClick={() => setInvoiceRefreshKey(k => k + 1)} disabled={invoiceStatus === "loading"}>
          <RefreshCw size={15}/> Refresh
        </button>
      </div>
      {(() => {
        const rows = invoiceResult?.data ?? [];
        const total = invoiceResult?.total ?? 0;
        const totalPages = invoiceResult?.totalPages ?? 1;
        const currentPage = invoiceResult?.page ?? 1;
        const start = total === 0 ? 0 : (currentPage - 1) * 10 + 1;
        const end = Math.min(currentPage * 10, total);

        return <>
          <div className="model-table-wrap">
            <table className="model-table">
              <thead><tr><th>ORDER ID</th><th>PAID</th><th>STATUS</th><th>DATE</th><th>ACTION</th></tr></thead>
              <tbody>
                {rows.length > 0
                  ? rows.map(t => <tr key={t.orderId}>
                      <td>
                        <code
                          className="cell-num"
                          style={{ cursor: "pointer", userSelect: "all" }}
                          title="Click to copy"
                          onClick={() => {
                            const text = t.orderId;
                            if (navigator.clipboard?.writeText) {
                              void navigator.clipboard.writeText(text);
                            } else {
                              const ta = document.createElement("textarea");
                              ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
                              document.body.appendChild(ta); ta.select();
                              try { document.execCommand("copy"); } catch {}
                              document.body.removeChild(ta);
                            }
                          }}
                        >{t.orderId}</code>
                      </td>
                      <td className="cell-num">
                        {t.gateway === "coinpayments" && t.payAmount
                          ? <>{formatUsd(Number(t.payAmount))}</>
                          : <>{formatIdr(t.totalIdr)}
                          {t.feeIdr > 0 && <small className="cell-sub">{formatIdr(t.amountIdr)} + {formatIdr(t.feeIdr)} fee</small>}</>}
                      </td>
                      <td className="cell-status">
                        {t.status === "canceled"
                          ? <button
                              type="button"
                              style={{ cursor: "pointer", border: "none", background: "transparent", color: "#7a2320", fontWeight: 700, fontSize: "11px", letterSpacing: "0.5px" }}
                              title="View cancel reason"
                              onClick={() => setCancelReason({
                                orderId: t.orderId,
                                reason: t.lateSettlementAt
                                  ? "This order was closed, then paid at the gateway. Nothing was credited automatically — support will credit or refund it."
                                  : t.expired
                                    ? "The QR code expired before payment was received. The code itself stays valid at the gateway, so a late payment is still honoured manually."
                                    : "The order was canceled in Devora. The QR stays valid at the gateway, so a late payment is still honoured manually.",
                              })}
                            >{TOPUP_STATUS[t.status].label}</button>
                          : <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                              <span style={{ fontWeight: 700, fontSize: "11px", letterSpacing: "0.5px", color: t.status === "completed" ? "#12b3a4" : "#b8860b" }}>{TOPUP_STATUS[t.status].label}</span>
                              {/* Paid at the gateway after Devora had already closed this order: the
                                  money is real, nothing was credited, and support acts on it. */}
                              {t.lateSettlementAt && <span className="billing-badge billing-badge-warn" style={{ fontSize: 9 }} title={`Paid at the gateway ${formatWhen(t.lateSettlementAt)} after this order was closed`}>PAID LATE</span>}
                            </span>}
                      </td>
                      <td>{formatWhen(t.createdAt)}</td>
                      <td>
                        {t.status === "pending"
                          ? <button className="row-action" type="button" title="View order" aria-label={`View order ${t.orderId}`} onClick={() => {
                            // Crypto orders have an invoice UUID, not a QR string — opening the
                            // QR modal would render the UUID as a QR code, which is wrong.
                            if (t.gateway === "coinpayments" && t.qrString) {
                              setPlanCryptoOrder({
                                orderId: t.orderId,
                                invoiceId: t.qrString,
                                totalUsd: 0, // unknown at this point — the picker fetches addresses, not the order
                                expiresAt: t.expiresAt ?? null,
                              });
                            } else {
                              setQrOrder({ orderId: t.orderId, qrString: t.qrString ?? null, qrImageUrl: t.qrImageUrl ?? null, totalIdr: t.totalIdr, amountIdr: t.amountIdr, feeIdr: t.feeIdr, expiresAt: t.expiresAt ?? null, isSandbox: t.isSandbox });
                              setQrStatus("pending");
                              setQrError("");
                              setCopied(false);
                              setQrOpen(true);
                            }
                          }}><QrIcon size={14}/></button>
                          : <span className="cell-muted">—</span>}
                      </td>
                    </tr>)
                  : <tr><td colSpan={5}><div className="table-empty">
                      {invoiceStatus === "loading"
                        ? <><Loader2 size={19} className="row-spinner"/><strong>Loading invoices…</strong></>
                        : invoiceStatus === "error"
                          ? <><X size={19}/><strong>Could not load invoice history</strong></>
                          : <><ReceiptText size={19}/><strong>No invoices yet</strong><p>Plan purchases will appear here.</p></>}
                    </div></td></tr>}
              </tbody>
            </table>
          </div>
          {totalPages > 1 && <div className="pagination">
            <span className="pagination-summary">Showing {start}–{end} of {total}</span>
            <div className="pagination-controls">
              <button type="button" className="icon-button" aria-label="Previous page" disabled={currentPage === 1} onClick={() => setInvoicePage(p => Math.max(1, p - 1))}><ChevronLeft size={15}/></button>
              {pageWindow(currentPage, totalPages).map((n, i) => n === "gap"
                ? <span key={`gap-${i}`} className="page-gap" aria-hidden>…</span>
                : <button key={n} type="button" className={`page-number ${n === currentPage ? "page-current" : ""}`} aria-current={n === currentPage ? "page" : undefined} onClick={() => setInvoicePage(n)}>{n}</button>)}
              <button type="button" className="icon-button" aria-label="Next page" disabled={currentPage === totalPages} onClick={() => setInvoicePage(p => Math.min(totalPages, p + 1))}><ChevronRight size={15}/></button>
            </div>
          </div>}
        </>;
      })()}
    </section>

    {/* ---------- QRIS purchase modal ---------- */}
    <Modal
      open={qrOpen}
      onClose={() => setQrOpen(false)}
      title={qrStatus === "completed" ? "Purchase complete" : "Pay with QRIS"}
      subtitle={qrStatus === "completed" ? "Your plan is now active." : "Scan with any QRIS app — GoPay, OVO, DANA, ShopeePay, or your bank."}
      footer={qrStatus === "completed"
        ? <button className="button button-ink compact-button" type="button" onClick={() => setQrOpen(false)}><Check size={15}/> Done</button>
        : <button className="button button-outline" type="button" onClick={() => setQrOpen(false)}>Close</button>}
    >
      {qrError && <p className="voucher-message voucher-error" role="alert"><X size={14}/>{qrError}</p>}
      {(qrStatus === "pending" || qrStatus === "canceled") && qrOrder && <div className="topup-pay">
        <div className="qr-checkout">
          <canvas ref={qrDownloadCanvasRef} className="qr-export-canvas" width={1020} height={1314} aria-hidden="true" />
          {qrDead
            ? <div className="topup-qr topup-qr-dead" aria-hidden>
                <span className="topup-qr-void"><QrIcon size={30}/><small>CODE EXPIRED</small></span>
              </div>
            : qrStatus === "canceled"
            ? <div className="topup-qr topup-qr-dead" aria-hidden>
                <span className="topup-qr-void"><QrIcon size={30}/><small>ORDER CANCELED</small></span>
              </div>
            : qrOrder.qrString
            ? <div className="topup-qr topup-qr-plain"><PaymentQr value={qrOrder.qrString} size={300}/></div>
            : <div className="topup-qr topup-qr-plain"><div className="table-empty"><QrIcon size={22}/><strong>No QR returned</strong></div></div>}
          {!qrDead && qrStatus === "pending" && (qrOrder.qrString || qrOrder.qrImageUrl) && <div className="qr-image-actions">
            {qrOrder.qrImageUrl && <button type="button" className="qr-image-action" title="Copy QR image URL" aria-label="Copy QR image URL"
              onClick={() => void copyQrImageUrl()} disabled={qrCopyState === "busy"}>
              {qrCopyState === "busy" ? <Loader2 size={16} className="row-spinner"/> : qrCopyState === "done" ? <Check size={16}/> : <Copy size={16}/>}
            </button>}
            {(qrOrder.qrString || qrOrder.qrImageUrl) && <button type="button" className="qr-image-action qr-image-action-primary" title="Download QR image" aria-label="Download QR image"
              onClick={() => void downloadQrImage()} disabled={qrDownloadState === "busy"}>
              {qrDownloadState === "busy" ? <Loader2 size={16} className="row-spinner"/> : qrDownloadState === "done" ? <Check size={16}/> : <Download size={16}/>}
            </button>}
          </div>}
        </div>
        <div className="topup-facts">
          <div className="topup-fact">
            <small>YOU PAY</small>
            <strong>{formatRupiah(qrOrder.totalIdr)}</strong>
          </div>
          {qrOrder.feeIdr > 0 && <div className="topup-fact topup-fact-sub">
            <small>BREAKDOWN</small>
            <strong>{formatRupiah(qrOrder.amountIdr)} + {formatRupiah(qrOrder.feeIdr)} fee</strong>
          </div>}
          {!qrDead && qrStatus === "pending" && <Countdown left={qrTimeLeft}/>}
        </div>
        <PaymentExpiryNotice />
        {qrDead ? <div className="topup-dead" role="status">
          <Clock size={15}/>
          <div>
            <strong>"This code has expired"</strong>
            <span>
              {sandboxRefused
                ? "The payment went through, but this project is in sandbox mode so no credits were added."
                : "It was not paid in time, so it is canceled and cannot be scanned."}
              {" "}Try again to start a new one.
            </span>
          </div>
        </div> : qrStatus === "canceled" ? <div className="topup-dead" role="status">
          <AlertTriangle size={15}/>
          <div>
            <strong>This order was canceled</strong>
            <span>A newer checkout was started or the order was abandoned. This QRIS can no longer be used — if you already paid, contact support. Please start a new purchase.</span>
          </div>
        </div> : <div className="topup-status" role="status" aria-live="polite">
          <Loader2 size={14} className="row-spinner"/>
          <span>Waiting for payment… the page checks every few seconds.</span>
        </div>}
        {qrStatus === "pending" && !qrDead && <div className="modal-info-note">
          <strong>Important</strong>
          <span>Only pay using this QRIS. If you started another checkout, the previous QR is canceled and cannot be used.</span>
        </div>}
        {qrStatus === "pending" && !qrDead && qrOrder.qrString && <details className="topup-raw">
          <summary>Can&apos;t scan it? Copy the code</summary>
          <div className="topup-raw-row">
            <code>{qrOrder.qrString}</code>
            <button className="button button-outline compact-button" type="button" onClick={() => void copyQrString()}>
              {copied ? <><Check size={14}/> Copied</> : <><Copy size={14}/> Copy</>}
            </button>
          </div>
        </details>}
        {qrStatus === "pending" && !qrDead && qrOrder.isSandbox && <div className="modal-danger-note">
          <strong>Sandbox</strong>
          <span>This project is not live yet, so the QR cannot be paid from a real wallet. The plan is still activated so the flow can be tested.</span>
        </div>}
      </div>}
      {qrStatus === "completed" && <div className="topup-settled">
        <span className="topup-settled-mark"><Check size={26}/></span>
        <div className="topup-settled-copy">
          <strong>Plan activated</strong>
          <small>Your new package is now live.</small>
        </div>
      </div>}
    </Modal>

    {/* Models popup — shows the full model list for a package. */}
    <Modal
      open={modelPopup !== null}
      onClose={() => setModelPopup(null)}
      title={modelPopup ? `Models in ${modelPopup.name}` : "Models"}
      subtitle="Every model this package covers."
      footer={<button className="button button-ink compact-button" type="button" onClick={() => setModelPopup(null)}><Check size={15}/> Done</button>}
    >
      {modelPopup && <>
        {/* Node layout first: the chips below answer "which models", this answers "served from
            where" — and two chips next to each other can sit on different upstreams. */}
        <ModelNodeMap models={modelPopup.models} label="Node layout"/>
        <div className="model-chips" style={{ gap: 7, marginTop: 12 }}>
          {/* Same marking as the Details popup: a package keeps listing a model after it is
              switched off, so the chip has to say so rather than implying it is callable. */}
          {modelPopup.models.map(m => <span
            className={m.available === false ? "model-chip model-chip-off" : "model-chip"}
            key={`${m.provider}/${m.name}`}
            title={m.available === false ? `${m.provider} · ${m.name} — currently unavailable` : `${m.provider} · ${m.name}`}
          >
            <ProviderMark provider={m.provider} size={16}/>
            <span>{m.name}</span>
            {m.available === false && <em className="model-chip-flag">unavailable</em>}
          </span>)}
        </div>
      </>}
    </Modal>

    {/* Package detail popup — EN/ID toggle, shows full package info. */}
    {detailPopup && (() => {
      const p = detailPopup.plan;
      const pkg = p.package;
      const unlimited = pkg.category === "unlimited";
      const granted = unlimited ? pkg.fairUseCap : pkg.tokenCap;
      const isFree = p.price === 0;
      const rails = p.paymentMethods?.length
        ? (["IDR", "CREDITS", "USD"] as const).filter(r => p.paymentMethods.includes(r) && !(r === "CREDITS" && p.price <= 0))
        : ["IDR"];
      const lang = detailPopup.lang;
      const t = (en: string, id: string) => lang === "id" ? id : en;
      return <Modal
        open={detailPopup !== null}
        onClose={() => setDetailPopup(null)}
        title={p.displayName}
        subtitle={t("Package details", "Detail paket")}
        footer={<button className="button button-ink compact-button" type="button" onClick={() => setDetailPopup(null)}><Check size={15}/> {t("Done", "Selesai")}</button>}
      >
        {/* Language toggle */}
        <div className="detail-lang-toggle">
          <button type="button" className={lang === "en" ? "plan-pill plan-pill-on" : "plan-pill"} onClick={() => setDetailPopup(d => d ? { ...d, lang: "en" } : null)}>EN</button>
          <button type="button" className={lang === "id" ? "plan-pill plan-pill-on" : "plan-pill"} onClick={() => setDetailPopup(d => d ? { ...d, lang: "id" } : null)}>ID</button>
        </div>

        <div className="detail-info-grid">
          <div className="detail-info-row"><span>{t("Tier", "Tingkat")}</span><strong>{pkg.tier}</strong></div>
          <div className="detail-info-row"><span>{t("Category", "Kategori")}</span><strong>{unlimited ? t("Unlimited (fair use)", "Unlimited (fair use)") : t("Hard cap", "Token terbatas")}</strong></div>
          <div className="detail-info-row"><span>{t("Price", "Harga")}</span><strong>{isFree ? t("Free", "Gratis") : p.price.toLocaleString("id-ID")}</strong></div>
          <div className="detail-info-row"><span>{t("Payment methods", "Metode bayar")}</span><strong>{rails.map(r => r === "CREDITS" ? "credits" : r).join(", ")}</strong></div>
          <div className="detail-info-row"><span>{t("Token allowance", "Jatah token")}</span><strong>{unlimited ? t("Unlimited", "Tak terbatas") : (granted ? formatCounter(Number(granted)) : "—")}</strong></div>
          <div className="detail-info-row"><span>{t("Duration", "Durasi")}</span><strong>{pkg.durationDays === null ? t("Lifetime", "Seumur hidup") : `${pkg.durationDays} ${t("days", "hari")}`}</strong></div>
          <div className="detail-info-row"><span>{t("Request rate", "Batas request")}</span><strong>{pkg.baseRpm === null ? t("Unlimited", "Tak terbatas") : `${pkg.baseRpm} rpm`}{unlimited && pkg.throttledRpm !== null ? ` → ${pkg.throttledRpm} rpm` : ""}</strong></div>
          <div className="detail-info-row"><span>{t("Concurrent", "Bersamaan")}</span><strong>{pkg.baseConcurrency === null ? t("Unlimited", "Tak terbatas") : `${pkg.baseConcurrency} requests`}{unlimited && pkg.throttledConcurrency !== null ? ` → ${pkg.throttledConcurrency} requests` : ""}</strong></div>
          <div className="detail-info-row"><span>{t("Models covered", "Model tercakup")}</span><strong>{pkg.modelCount}</strong></div>
        </div>

        {p.features.length > 0 && <div className="detail-features">
          <span className="detail-section-label">{t("Features", "Fitur")}</span>
          <ul className="pkg-features">
            {p.features.map((f, idx) => <li key={idx}><Check size={13}/> {f}</li>)}
          </ul>
        </div>}

        {p.displayDescription && <div className="detail-desc">
          <span className="detail-section-label">{t("Description", "Deskripsi")}</span>
          <p>{p.displayDescription}</p>
        </div>}

        {pkg.models && pkg.models.length > 0 && <div className="detail-models">
          <span className="detail-section-label">{t("Models", "Model")}</span>
          <div className="model-chips" style={{ gap: 7 }}>
            {/* A model stays listed after it is switched off, so the list and the truth can
                disagree. Marking the disabled one is the whole point of this row: without it
                the customer reads a name they cannot call and finds out at request time. */}
            {pkg.models.map(m => <span
              className={m.available === false ? "model-chip model-chip-off" : "model-chip"}
              key={`${m.provider}/${m.name}`}
              title={m.available === false ? `${m.provider} · ${m.name} — currently unavailable` : `${m.provider} · ${m.name}`}
            >
              <ProviderMark provider={m.provider} size={16}/>
              <span>{m.name}</span>
              {m.available === false && <em className="model-chip-flag">{t("unavailable", "tidak tersedia")}</em>}
            </span>)}
          </div>
        </div>}

        <div className="detail-outcome">
          {unlimited
            ? (pkg.throttledRpm !== null
              ? t(`Fair use: ${formatTokens(Number(pkg.fairUseCap))} tokens at full speed, then ${pkg.throttledRpm} rpm — never cut off.`, `Fair use: ${formatTokens(Number(pkg.fairUseCap))} token di kecepatan penuh, lalu ${pkg.throttledRpm} rpm — tidak pernah diputus.`)
              : t("Truly unlimited — no fair use cap, no throttle.", "Benar-benar unlimited — tanpa batas fair use, tanpa throttle."))
            : t("Once the allowance is spent, the plan ends and your account falls back to pay-as-you-go credits.", "Setelah jatah token habis, paket berakhir dan akun kembali ke pay-as-you-go credits.")}
        </div>
      </Modal>;
    })()}

    {/* Payment method popup — select how to pay before creating an order. */}
    {/* Crypto (CoinPayments) checkout for a plan purchase — same layout as the credits
        top-up dialog: QR + YOU PAY + countdown, not a bare address card. */}
    <Modal
      open={planCryptoOrder !== null}
      title="Pay with crypto"
      subtitle={planCryptoOrder && planCryptoOrder.totalUsd > 0 ? `USD ${planCryptoOrder.totalUsd.toFixed(2)}` : "Loading…"}
      onClose={() => setPlanCryptoOrder(null)}
      footer={<button className="button button-outline compact-button" type="button" onClick={() => setPlanCryptoOrder(null)}>Close</button>}
    >
      {planCryptoOrder && planCryptoOrder.invoiceId && (
        <>
          {/* Crypto picker: address card + coin selection. Rendered unconditionally —
              CryptoPayOptions fetches both the coin addresses AND the USD amount via
              callback. Gating it behind totalUsd > 0 would create a deadlock: the
              picker never loads because it is the thing that fetches totalUsd. */}
          <CryptoPayOptions
            invoiceId={planCryptoOrder.invoiceId}
            onSelect={setPlanCryptoSelected}
            onAmountUsd={(usd) => setPlanCryptoOrder(prev => prev ? { ...prev, totalUsd: usd } : prev)}
          />

          {/* Facts row: YOU PAY shows the selected coin amount + copy, USD below it. */}
          <div className="topup-pay" style={{ marginTop: 12 }}>
            <div className="topup-facts">
              <div className="topup-fact">
                <small>YOU PAY</small>
                {planCryptoSelected
                  ? <span className="topup-fact-copyable">
                      <strong>{planCryptoSelected.amount} {planCryptoSelected.symbol}</strong>
                      <button type="button" className="topup-fact-copy" title="Copy amount"
                        onClick={() => {
                          const text = planCryptoSelected.amount;
                          try {
                            if (navigator.clipboard && window.isSecureContext) {
                              void navigator.clipboard.writeText(text);
                            } else {
                              const ta = document.createElement("textarea");
                              ta.value = text;
                              ta.style.position = "fixed";
                              ta.style.left = "-9999px";
                              document.body.appendChild(ta);
                              ta.select();
                              document.execCommand("copy");
                              document.body.removeChild(ta);
                            }
                            setPlanCryptoCopied(true);
                            window.setTimeout(() => setPlanCryptoCopied(false), 2000);
                          } catch { /* clipboard blocked */ }
                        }} aria-label="Copy amount">
                        {planCryptoCopied ? <Check size={14}/> : <Copy size={14}/>}
                      </button>
                    </span>
                  : <strong>—</strong>}
              </div>
              <div className="topup-fact">
                <small>PACKAGE</small>
                <strong>Plan purchase</strong>
              </div>
            </div>
            {/* USD equivalent below the facts, not in the grid — it's context, not the primary figure. */}
            {planCryptoOrder.totalUsd > 0 && (
              <div style={{ textAlign: "center", fontSize: "var(--fs-small)", color: "var(--muted)" }}>
                ≈ USD {planCryptoOrder.totalUsd.toFixed(2)}
              </div>
            )}
            {planCryptoTimeLeft !== null && <Countdown left={planCryptoTimeLeft} />}
            <PaymentExpiryNotice />
          </div>
        </>
      )}
    </Modal>

    <Modal
      open={paymentPopup !== null}
      onClose={() => { setPaymentPopup(null); setPaymentPopupError(""); setSelectedMethodId(""); }}
      title={paymentPopup ? `Buy ${paymentPopup.plan.displayName}` : "Select payment method"}
      subtitle={paymentPopup ? `Select a payment method` : ""}
      footer={<>
        <button className="button button-outline compact-button" type="button" onClick={() => { setPaymentPopup(null); setPaymentPopupError(""); setSelectedMethodId(""); }} disabled={paymentPopupBusy}>Cancel</button>
        <button className="button button-ink compact-button" type="button" onClick={() => void confirmPayment()} disabled={!selectedMethodId || paymentPopupBusy || paymentMethodsLoading}>
          {paymentPopupBusy ? <><Loader2 size={14} className="row-spinner"/> Processing…</> : "Continue"}
        </button>
      </>}
    >
      {(paymentMethodsLoading && paymentPopup?.methods.length === 0) && <div className="usage-loading-centered"><Loader2 size={24} className="spin"/> <span>Loading payment methods…</span></div>}
      {paymentPopupError && <div className="usage-loading-centered"><AlertTriangle size={24}/> <span>{paymentPopupError}</span></div>}
      {!paymentPopupError && paymentPopup && paymentPopup.methods.length > 0 && (
        <>
          {/* Price package — what the buyer is about to pay, before picking a rail. */}
          {(() => {
            const p = paymentPopup.plan;
            const rails = p.paymentMethods?.length
              ? (["IDR", "CREDITS", "USD"] as const).filter(r => p.paymentMethods.includes(r) && !(r === "CREDITS" && p.price <= 0))
              : ["IDR"];
            return <div style={{ background: "rgba(23,117,107,.06)", border: "1px solid rgba(23,117,107,.15)", borderRadius: 8, padding: "12px 16px", marginBottom: 16 }}>
              <span className="admin-subfield-label">Price package</span>
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6 }}>
                <strong style={{ fontSize: "var(--fs-h5)", fontFamily: "var(--display)" }}>{p.price.toLocaleString("id-ID")}</strong>
                <small style={{ color: "var(--muted)" }}>pay with any of these</small>
              </div>
              <div style={{ display: "flex", gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                {rails.map(r => <span key={r} className="plan-tag">{r}</span>)}
              </div>
              {paymentPopup.usdRate && paymentPopup.usdRate > 0 && (
                <small style={{ display: "block", marginTop: 6, color: "var(--muted)" }}>
                  1 USD = IDR {Math.round(paymentPopup.usdRate).toLocaleString("id-ID")}
                  {paymentPopup.usdRateUpdatedAt && <> · Last updated {new Date(paymentPopup.usdRateUpdatedAt).toLocaleString("id-ID")}</>}
                </small>
              )}
            </div>;
          })()}
          <PaymentExpiryNotice />
          {/* Same heading the top-up dialog uses. Without it the modal went straight from the
              plan summary into radio rows, which read as loose options with no subject. */}
          <div className="payment-method-heading">Payment method</div>
          <div className="payment-method-list">
          {paymentChannels.length > 0
            ? paymentChannels.map(c => {
                // One row per CHANNEL. The price is shown per rail above, so this row only
                // has to name the choice and say whether it can be taken right now.
                const preferredId = c.preferredGatewayId;
                const selected = !!preferredId && selectedMethodId === preferredId;
                const disabled = !c.available || !preferredId;
                return (
                  <label key={c.id} className={`payment-method-option${selected ? " selected" : ""}${disabled ? " disabled" : ""}`}>
                    <input
                      type="radio"
                      name="paymentMethod"
                      value={preferredId ?? ""}
                      checked={selected}
                      onChange={() => preferredId && !disabled && setSelectedMethodId(preferredId)}
                      disabled={disabled}
                    />
                    <div className="payment-method-info">
                      <strong>{c.name}{disabled && <span className="payment-insufficient"> · Temporarily unavailable</span>}</strong>
                      {c.subtitle && <small>{c.subtitle}</small>}
                    </div>
                    <span className={`payment-channel-icon payment-channel-icon-${c.icon ?? "none"}`} aria-hidden="true">
                      {channelIcon(c.icon, 16)}
                    </span>
                  </label>
                );
              })
            : (["credits", "idr", "usd"] as const).map(cat => {
            const catMethods = paymentPopup.methods.filter(m => m.category === cat);
            if (catMethods.length === 0) return null;
            const catLabel = cat === "credits" ? "Credits" : cat === "idr" ? "IDR (Indonesia Rupiah)" : "USD (Global)";
            return (
              <div key={cat} className="payment-method-group">
                <small className="payment-method-cat">{catLabel}</small>
                {catMethods.map(m => {
                  const price = paymentPopup.plan.price;
                  const usdRate = paymentPopup.usdRate;
                  const idrToCredits = paymentPopup.rates?.idrToCredits ?? 0;
                  const creditsEquivalent = idrToCredits > 0 ? Math.round(price / idrToCredits) : 0;
                  let priceLabel: string;
                  if (cat === "credits") {
                    priceLabel = creditsEquivalent > 0 ? `${creditsEquivalent.toLocaleString("id-ID")} credits` : "—";
                  } else if (cat === "idr") {
                    priceLabel = `IDR ${price.toLocaleString("id-ID")}`;
                  } else {
                    priceLabel = usdRate && usdRate > 0 ? `USD ${(price / usdRate).toFixed(2)}` : "—";
                  }
                  const insufficientCredits = m.category === "credits"
                    && creditsEquivalent > 0
                    && Number(credits) < creditsEquivalent;
                  const gatewayDown = m.available === false;
                  const notVisible = !(m.visibility === "active" || m.visibility === "private" || m.isActive);
                  const isDisabled = gatewayDown || insufficientCredits || notVisible;
                  const disabledReason = gatewayDown
                    ? ` · ${(m.unavailableReason || "Temporarily unavailable").replace(/^\s*·\s*/, "")}`
                    : notVisible ? " · Unavailable" : insufficientCredits ? " · Insufficient credits" : "";
                  return (
                    <label key={m.id} className={`payment-method-option${selectedMethodId === m.id ? " selected" : ""}${isDisabled ? " disabled" : ""}`}>
                      <input type="radio" name="paymentMethod" value={m.id} checked={selectedMethodId === m.id} onChange={() => !isDisabled && setSelectedMethodId(m.id)} disabled={isDisabled} />
                      <div className="payment-method-info">
                        <strong>{m.name}{isDisabled && <span className="payment-insufficient">{disabledReason}</span>}</strong>
                        {m.description && <small>{m.description}</small>}
                      </div>
                      <span className="payment-method-price">{priceLabel}</span>
                    </label>
                  );
                })}
              </div>
            );
          })}
        </div>
        </>
      )}
    </Modal>

    {/* Cancel reason popup — shows why an order was canceled. */}
    <Modal
      open={cancelReason !== null}
      onClose={() => setCancelReason(null)}
      title="Order canceled"
      subtitle={cancelReason?.orderId ?? ""}
      footer={<button className="button button-ink compact-button" type="button" onClick={() => setCancelReason(null)}><Check size={15}/> Close</button>}
    >
      {cancelReason && <p style={{ margin: 0 }}>{cancelReason.reason}</p>}
    </Modal>
  </div>;
}
