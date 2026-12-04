"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import {
  AlertTriangle, Building2, Check, Clock, Coins, Copy, CreditCard, Download, Loader2, RefreshCw, QrCode, Wallet, X,
} from "lucide-react";
import { Modal } from "@/components/modal";
import { PaymentExpiryNotice } from "@/components/payment-expiry-notice";
import { PaymentQr, renderBrandedQrCard } from "@/components/payment-qr";
import { formatCredits, formatRupiah } from "@/lib/credits";

/**
 * Top up credits via a chosen payment method.
 *
 * The price is never sent from here — the client asks for CREDITS and the backend prices them
 * from the stored rate. The response carries the QR string, the amount and the fee.
 *
 * Status comes from polling `GET /api/v1/topups/:orderId`, which asks the gateway directly and
 * settles on the same path the webhook uses. That is deliberate: the backend binds to localhost
 * in dev, so no webhook can reach it, and the two paths must not be able to disagree.
 */
type Topup = {
  orderId: string;
  status: "pending" | "completed" | "canceled";
  credits: string;
  amountIdr: number;
  feeIdr: number;
  totalIdr: number;
  qrString: string | null;
  qrImageUrl?: string | null;
  cryptoInvoiceId?: string | null;
  gateway?: string | null;
  expiresAt: string | null;
  isSandbox: boolean;
};

export type { Topup };

type PaymentMethod = {
  id: string;
  name: string;
  gateway: string;
  category: string;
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

/** One checkout channel, as the backend groups it. */
type PaymentChannel = {
  id: string;
  name: string;
  subtitle: string;
  category: string;
  currency: string;
  icon: string | null;
  visibility: string;
  isActive: boolean;
  available: boolean;
  preferredGatewayId: string | null;
  gateways: PaymentMethod[];
};

/** A handful of sensible sizes. The field takes any whole number of credits. */
// Public floor is 10 000 credits; an operator account can still top up 1 000. The presets are
// the public ladder, so none of them may sit below the floor — a preset that errors on click
// is worse than one fewer preset.
const MIN_TOPUP = 10_000;
const MIN_TOPUP_SUPERUSER = 1_000;
const PRESETS = [10_000, 25_000, 50_000, 100_000];
const SUPERUSER_PRESETS = [1_000, ...PRESETS];

/** The gateway rate-limits status reads to one per 4 seconds, so polling faster only 429s. */
const POLL_MS = 4_000;


/**
 * Milliseconds until `expiresAt`, ticking once a second.
 *
 * `null` means there is no deadline (the gateway did not send one); a value `<= 0` means it has
 * passed. One hook, used by both the countdown display and the dialog's own "the code is dead"
 * decision, so the text and the behaviour cannot disagree about when expiry happened.
 */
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
  return <span className="topup-expiry">
    <Clock size={13}/> Expires in {mins}:{String(secs).padStart(2, "0")}
  </span>;
}

export type CryptoOption = { symbol: string; name: string; address: string; amount: string };

/** Official-ish coin marks for the picker. Anything without a file falls back to the ticker text. */
const COIN_ICONS: Record<string, string> = {
  USDT: "/coins/usdt.svg",
  USDC: "/coins/usdc.svg",
  LTC: "/coins/ltc.svg",
};

/** Coins that reuse another coin's mark but should read as a variant (testnet, wrapped). */
const COIN_ICON_DIM: Record<string, boolean> = { LTCT: true };

function CoinIcon({ symbol, size = 20 }: { symbol: string; size?: number }) {
  const src = COIN_ICONS[symbol] ?? (symbol === "LTCT" ? COIN_ICONS.LTC : undefined);
  if (!src) {
    return <span style={{ fontSize: size * 0.5, fontWeight: 700, opacity: .5, width: size, textAlign: "center" }}>{symbol.slice(0, 3)}</span>;
  }
  return <img src={src} alt={symbol} width={size} height={size} style={{ flexShrink: 0, borderRadius: "50%", opacity: COIN_ICON_DIM[symbol] ? .45 : 1 }} />;
}

/**
 * The glyph for a channel, from the `icon` key the backend stores.
 *
 * A key rather than a URL: the console must not depend on a third-party host for a glyph, and
 * an unknown key has to degrade to something neutral instead of breaking the row. The set is
 * small and closed on purpose — see the comment on payment_channels.icon.
 */
export function channelIcon(key: string | null, size = 16) {
  switch (key) {
    case "coin": return <Coins size={size}/>;
    case "bank": return <Building2 size={size}/>;
    case "wallet": return <Wallet size={size}/>;
    case "qr": return <QrCode size={size}/>;
    default: return <CreditCard size={size}/>;
  }
}

export function CryptoPayOptions({ invoiceId, onSelect, onCopyError, onAmountUsd }: { invoiceId: string; onSelect: (opt: CryptoOption) => void; onCopyError?: (message: string) => void; onAmountUsd?: (usd: number) => void }) {
  const [options, setOptions] = useState<CryptoOption[] | null>(null);
  const [selected, setSelected] = useState(0);
  const [copied, setCopied] = useState(false);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/backend/api/v1/payment/crypto-options/${invoiceId}`);
        if (!cancelled && res.ok) {
          const data = await res.json() as { currencies?: CryptoOption[]; amountUsd?: number };
          const list = data.currencies ?? [];
          setOptions(list);
          if (list.length > 0) onSelect(list[0]!);
          if (typeof data.amountUsd === "number") onAmountUsd?.(data.amountUsd);
        }
      } catch { /* best effort */ }
    })();
    return () => { cancelled = true; };
    // Only refetch when the invoice changes — onSelect/onAmountUsd are inline
    // callbacks whose identity changes every render, so including them here
    // would restart the fetch on every parent re-render and never settle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoiceId]);

  if (!options) return <div className="table-empty"><Loader2 size={22} className="row-spinner"/><strong>Loading payment options...</strong></div>;
  if (options.length === 0) return <div className="table-empty"><QrCode size={22}/><strong>No crypto options available</strong></div>;

  const coin = options[selected]!;

  const copyAddress = async () => {
    const text = coin.address;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        // Fallback for non-secure contexts (plain HTTP on LAN).
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      onCopyError?.("Clipboard is blocked on this connection — select the text and copy it manually.");
    }
  };

  const onSelectCoin = (i: number) => { setSelected(i); onSelect(options[i]!); };

  const downloadQr = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const dataUrl = await renderBrandedQrCard({
        value: coin.address,
        method: coin.symbol,
        amount: `${coin.amount} ${coin.symbol}`,
        orderId: invoiceId,
        note: coin.name,
      });
      const link = document.createElement("a");
      link.download = `devora-${coin.symbol.toLowerCase()}-${invoiceId}.png`;
      link.href = dataUrl;
      link.click();
    } catch {
      onCopyError?.("Could not download the crypto QR image. Please try again.");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <>
      {/* QR first: the wallet code is what the payer scans, so it leads the block on every page
          that offers crypto. Billing and the credits dialog render this same component, which is
          what keeps the two checkouts identical instead of drifting apart. */}
      <div className="crypto-qr-block">
        <div className="topup-qr">
          <PaymentQr value={coin.address} size={280} />
        </div>
        <div className="qr-image-actions">
          <button type="button" className="qr-image-action qr-image-action-primary" onClick={() => void downloadQr()} disabled={downloading} title="Download QR image" aria-label="Download QR image">
            {downloading ? <Loader2 size={16} className="row-spinner"/> : <Download size={16}/>}
          </button>
        </div>
        <small className="crypto-qr-caption">Scan with a wallet that supports {coin.symbol}</small>
      </div>

      {/* Payment address card */}
      <div style={{ border: "1px solid rgba(23,20,13,.15)", borderRadius: 8, padding: "12px 14px", marginBottom: 12, background: "var(--paper)" }}>
        <span className="admin-subfield-label" style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
          <CoinIcon symbol={coin.symbol} size={16} /> Payment address · {coin.symbol}
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <code style={{ flex: 1, fontSize: "var(--fs-small)", wordBreak: "break-all", userSelect: "all", background: "var(--cream)", padding: "10px 12px", borderRadius: 4 }}>
            {coin.address}
          </code>
          <button type="button" onClick={copyAddress} style={{ flexShrink: 0, padding: "10px 12px", border: "1px solid var(--ink)", borderRadius: 4, background: "var(--paper)", cursor: "pointer", display: "flex", alignItems: "center", color: "var(--ink)" }}>
            {copied ? <Check size={18}/> : <Copy size={18}/>}
          </button>
        </div>
      </div>

      {/* Coin selection — radio cards */}
      <div className="admin-subfield">
        <span className="admin-subfield-label">Choose coin</span>
        <div className="payment-method-list">
          {options.map((c, i) => (
            <label key={c.symbol + i}
              className={`payment-method-option${i === selected ? " selected" : ""}`}
              style={{ cursor: "pointer" }} onClick={() => onSelectCoin(i)}>
              <input type="radio" name="cryptoCoin" checked={i === selected} readOnly />
              <div className="payment-method-info" style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <CoinIcon symbol={c.symbol} size={24} />
                <div>
                  <strong>{c.name}</strong>
                  <small>{c.amount} {c.symbol}</small>
                </div>
              </div>
            </label>
          ))}
        </div>
      </div>
    </>
  );
}

export function TopupDialog({
  open, onClose, onSettled, onCanceled, balance, resumeTopup,
}: {
  open: boolean;
  onClose: () => void;
  /** Called once a payment settles, so the page can refresh the balance. */
  onSettled: () => void;
  /**
   * Called once an order is canceled from inside the dialog (a resumed order whose cancel button
   * the payer tapped), so the page can refresh its history without a manual reload.
   */
  onCanceled?: () => void;
  balance: string;
  /**
   * A top-up resumed from the history table. When provided, the dialog skips the amount-selection
   * step and shows the existing order's QR directly — no new order is minted. The caller clears
   * this on close so the next open starts fresh unless another row is resumed.
   */
  resumeTopup?: Topup | null;
}) {
  const { getToken } = useAuth();
  const [credits, setCredits] = useState("25000");
  const [topup, setTopup] = useState<Topup | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [amountCopied, setAmountCopied] = useState(false);
  const [showCancelWarning, setShowCancelWarning] = useState(false);
  const [paymentMethods, setPaymentMethods] = useState<PaymentMethod[]>([]);
  /** Channels as the backend groups them. Empty until the first fetch resolves. */
  const [paymentChannels, setPaymentChannels] = useState<PaymentChannel[]>([]);
  const [selectedMethodId, setSelectedMethodId] = useState("");
  const [methodsLoading, setMethodsLoading] = useState(false);
  const [isSuperuser, setIsSuperuser] = useState(false);
  const [usdRate, setUsdRate] = useState<number | null>(null);
  const [usdToCredits, setUsdToCredits] = useState<number | null>(null);
  const [usdRateUpdatedAt, setUsdRateUpdatedAt] = useState<string | null>(null);
  const [selectedCrypto, setSelectedCrypto] = useState<CryptoOption | null>(null);


  /**
   * Derived from the order's own status, not from a flag set inside the poll.
   *
   * A separate `settled` flag only flipped on the poll's transition, so an order that arrived
   * already completed — a resumed page, or a create response that raced a fast settlement —
   * showed the QR and a "waiting for payment" line for something already paid.
   */
  const settled = topup?.status === "completed";
  const minTopup = isSuperuser ? MIN_TOPUP_SUPERUSER : MIN_TOPUP;

  const authHeaders = useCallback(async () => {
    const token = await getToken();
    return { Authorization: `Bearer ${token ?? ""}`, "content-type": "application/json" };
  }, [getToken]);

  // Reset whenever the dialog is reopened, so a stale QR from a previous visit never shows.
  // A resumed order is the exception: instead of clearing, the existing order is seeded so the
  // dialog opens straight on its QR without minting a new one.
  useEffect(() => {
    if (!open) return;
    // Transform crypto topup: if gateway is coinpayments, qrString is invoice UUID
    const initial = resumeTopup ? { ...resumeTopup } : null;
    if (initial && initial.gateway === "coinpayments" && initial.qrString && !initial.cryptoInvoiceId) {
      initial.cryptoInvoiceId = initial.qrString;
      initial.qrString = null;
    }
    setTopup(initial);
    setSelectedCrypto(null);
    setError("");
    setCopied(false);
    // Fetch user plan to determine if 1K preset should be shown.
    (async () => {
      try {
        const token = await getToken();
        const res = await fetch("/backend/api/v1/users/me", {
          headers: { Authorization: `Bearer ${token ?? ""}` },
        });
        if (!res.ok) return;
        const data = await res.json() as { user?: { plan?: string } };
        setIsSuperuser(data.user?.plan === "SUPERUSER");
      } catch { /* ignore — non-superuser by default */ }
    })();
  }, [open, resumeTopup, getToken]);

  // Fetch available payment methods when the dialog opens (not on resume — a resumed order is
  // already past method selection). Only IDR methods are shown, because credits top-up means
  // BUYING credits, and paying for credits WITH credits makes no sense.
  useEffect(() => {
    if (!open || resumeTopup) return;
    let cancelled = false;
    // Keep any methods already on screen while a fresh fetch runs — the list below renders the
    // previous rows instead of collapsing into a spinner-only modal.
    setMethodsLoading(true);
    (async () => {
      try {
        const token = await getToken();
        const res = await fetch("/backend/api/v1/payment/methods", {
          headers: { Authorization: `Bearer ${token ?? ""}` },
        });
        if (cancelled) return;
        if (!res.ok) { setMethodsLoading(false); return; }
        const data = await res.json() as { methods?: PaymentMethod[] };
        // Keep methods flagged `available === false` in the list — they render disabled with
        // their reason. An absent flag (older backend) means available, so nothing regresses.
        const validMethods = (data.methods ?? []).filter(m => m.category === "idr" || m.category === "usd");
        const methodAvailable = (m: PaymentMethod) => m.available !== false;
        setPaymentMethods(validMethods);

        // Channels are the buyer-facing grouping: ONE row per channel, served by whichever
        // gateway is first in its failover order. A failure here must not break the dialog —
        // the flat method list above still renders — so it is best-effort.
        try {
          const cRes = await fetch("/backend/api/v1/payment/channels", {
            headers: { Authorization: `Bearer ${token ?? ""}` },
          });
          if (!cancelled && cRes.ok) {
            const cData = await cRes.json() as { channels?: PaymentChannel[] };
            setPaymentChannels((cData.channels ?? []).filter(c => c.visibility === "active" || c.visibility === "private"));
          }
        } catch { /* fall back to the flat list */ }
        // Never auto-select a method whose gateway is down — the buyer would land on a
        // disabled option and the Buy button would refuse to proceed. Keep a still-valid
        // previous selection when re-fetching; otherwise pick the first active available one.
        setSelectedMethodId(prev => {
          const previous = validMethods.find(m => m.id === prev);
          if (previous && methodAvailable(previous) && (previous.visibility === "active" || previous.visibility === "private" || previous.isActive)) return prev;
          return validMethods.find(m => methodAvailable(m) && (m.visibility === "active" || m.visibility === "private" || m.isActive))?.id ?? "";
        });
        // Fetch USD rate
        try {
          const rRes = await fetch("/backend/api/v1/payment/usd-rate");
          if (!cancelled && rRes.ok) {
            const rData = await rRes.json() as { usdToIdr: number; usdToCredits?: number; updatedAt?: string };
            setUsdRate(rData.usdToIdr);
            if (rData.usdToCredits) setUsdToCredits(rData.usdToCredits);
            if (rData.updatedAt) setUsdRateUpdatedAt(rData.updatedAt);
          }
        } catch { /* best-effort */ }
      } catch {
        if (!cancelled) setError("Could not load payment methods.");
      } finally {
        if (!cancelled) setMethodsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [open, resumeTopup, getToken]);

  /**
   * Cancel the current (resumed) order from inside the dialog.
   *
   * Only meaningful for a resumed order the payer no longer wants to pay: it calls the
   * user-facing cancel endpoint, which closes the order at the gateway first and then locally.
   * The dialog's own copy is updated from the response so the canceled state shows immediately,
   * and `onCanceled` lets the history table reload without a manual refresh.
   */

  const handleClose = () => {
    onClose();
  };

  const confirmClose = () => {
    setShowCancelWarning(false);
    onClose();
  };

  const cancelOrder = useCallback(async () => {
    const orderId = topup?.orderId;
    if (!orderId) return;
    setCreating(true);
    try {
      const token = await getToken();
      const res = await fetch(`/backend/api/v1/topups/${encodeURIComponent(orderId)}/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token ?? ""}` },
        cache: "no-store",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        setError(body?.error?.message ?? "Could not cancel the top-up.");
        return;
      }
      setError("");
      setTopup(prev => prev ? { ...prev, status: "canceled" } : prev);
      onCanceled?.();
    } catch {
      setError("Could not reach the gateway.");
    } finally {
      setCreating(false);
    }
  }, [topup, getToken, onCanceled]);

  const create = async () => {
    setError("");
    const n = Number(credits);
    if (!Number.isFinite(n) || n < minTopup) { setError(`Minimum top-up is ${minTopup.toLocaleString()} credits.`); return; }
    if (!selectedMethodId) { setError("Please select a payment method."); return; }
    // The selection may have come from a channel row, whose id is the PREFERRED GATEWAY's id
    // rather than a row in the flat list. Look in both, so picking a channel does not fail
    // validation just because the flat list omitted that gateway.
    const selectedMethod = paymentMethods.find(m => m.id === selectedMethodId)
      ?? paymentChannels.flatMap(c => c.gateways).find(g => g.id === selectedMethodId);
    if (!selectedMethod) { setError("Please select a payment method."); return; }
    if (selectedMethod.available === false) {
      setError(selectedMethod.unavailableReason || "Temporarily unavailable. Please choose another method.");
      return;
    }
    const visible = "visibility" in selectedMethod
      ? (selectedMethod.visibility === "active" || selectedMethod.visibility === "private")
      : true;
    if (!visible) {
      setError("This payment method is unavailable. Please choose another one.");
      return;
    }
    setCreating(true);
    try {
      const res = await fetch("/backend/api/v1/payment/orders", {
        method: "POST",
        headers: await authHeaders(),
        body: JSON.stringify({ paymentMethodId: selectedMethodId, credits: Math.round(n) }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        setError(body?.error?.message ?? "Could not create the order.");
        return;
      }
      const data = await res.json() as {
        status: string;
        qrString?: string | null;
        orderId?: string;
        topupOrderId?: string;
        qrImageUrl?: string | null;
        amountIdr?: number;
        feeIdr?: number;
        totalIdr?: number;
        expiresAt?: string | null;
        method?: string;
        isSandbox?: boolean;
      };
      // Instant payment (e.g. credits method that settles immediately).
      if (data.status === "completed") {
        setTopup({
          orderId: data.topupOrderId ?? data.orderId ?? "",
          status: "completed",
          credits: String(Math.round(n)),
          amountIdr: data.amountIdr ?? data.totalIdr ?? 0,
          feeIdr: data.feeIdr ?? 0,
          totalIdr: data.totalIdr ?? 0,
          qrString: null,
          expiresAt: null,
          isSandbox: data.isSandbox ?? false,
        });
        onSettled();
        return;
      }
      // QR-based payment: seed the topup with QR data and let the poll take over.
      if (data.qrString) {
        const topupOrderId = data.topupOrderId ?? data.orderId ?? "";
        const isCrypto = (data.method ?? "") === "coinpayments";
        setTopup({
          orderId: topupOrderId,
          status: "pending",
          credits: String(Math.round(n)),
          amountIdr: data.amountIdr ?? data.totalIdr ?? 0,
          feeIdr: data.feeIdr ?? 0,
          totalIdr: data.totalIdr ?? 0,
          qrString: isCrypto ? null : data.qrString,
          qrImageUrl: data.qrImageUrl ?? null,
          cryptoInvoiceId: isCrypto ? data.qrString : null,
          expiresAt: data.expiresAt ?? null,
          isSandbox: data.isSandbox ?? false,
        });
        return;
      }
      setError("The gateway returned an unusable response.");
    } catch {
      setError("Could not reach the gateway.");
    } finally { setCreating(false); }
  };

  /**
   * Poll while an order is open and still pending.
   *
   * Keyed on `orderId` and the STATUS as scalars, not on the `topup` object. Depending on the
   * object meant every response replaced it, which re-ran this effect and reset `cancelled` —
   * so the old interval was cleared and a new one started on every tick, and the guard that was
   * supposed to stop polling once the order settled never actually stopped anything. Scalars only
   * change when the thing they describe changes.
   *
   * It also stops once the QR's own deadline has passed: past expiry the gateway has cancelled
   * the order, so there is nothing left to poll for. One final poll is made first, because the
   * authoritative answer is still the gateway's and it may have settled microseconds before the
   * deadline.
   */
  const orderId = topup?.orderId ?? null;
  const orderStatus = topup?.status ?? null;
  const expiresAt = topup?.expiresAt ?? null;

  useEffect(() => {
    if (!open || orderId === null || orderStatus !== "pending") return;
    let stopped = false;
    let handle: number | undefined;

    const expiryMs = expiresAt === null ? null : new Date(expiresAt).getTime();

    const poll = async () => {
      try {
        const res = await fetch(`/backend/api/v1/topups/${encodeURIComponent(orderId)}`, {
          headers: await authHeaders(), cache: "no-store",
        });
        if (stopped) return;
        if (!res.ok) {
          // A 409 means the payment landed but was refused (a sandbox payment on a live
          // workspace). That is a terminal answer the payer has to be told about, not a transient
          // failure to retry silently — the earlier version dropped every non-ok response and the
          // dialog spun forever behind it.
          const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
          if (res.status === 409 && body?.error?.message) {
            setError(body.error.message);
            if (handle !== undefined) window.clearInterval(handle);
            stopped = true;
          }
          return;
        }
        const data = await res.json() as { topup?: Topup };
        if (stopped || !data.topup) return;
        // Detect crypto from gateway field — if coinpayments, qrString is invoice UUID
        const t = data.topup;
        if (t.gateway === "coinpayments" && t.qrString && !t.cryptoInvoiceId) {
          t.cryptoInvoiceId = t.qrString;
          t.qrString = null;
        }
        setTopup(prev => (prev === null ? t : { ...prev, ...t }));
        // `settled` is derived from the status, so nothing to flip here — only the page needs
        // telling that the balance moved.
        if (data.topup.status === "completed") onSettled();
        // Terminal state: nothing further can change, so stop asking.
        if (data.topup.status !== "pending" && handle !== undefined) {
          window.clearInterval(handle);
          stopped = true;
        }
      } catch { /* a poll failure is not worth surfacing — the next tick retries */ }
    };

    handle = window.setInterval(() => {
      if (stopped) return;
      if (expiryMs !== null && Number.isFinite(expiryMs) && Date.now() > expiryMs) {
        // Past the deadline: cancel the order at the gateway, then poll once for the final
        // status. The cancel call forces the backend to update both topups and payment_orders,
        // so the admin transactions view stays consistent even when the gateway still reports
        // "pending" at the exact expiry moment (race condition).
        window.clearInterval(handle!);
        stopped = true;
        const cancel = async () => {
          try {
            await fetch(`/backend/api/v1/topups/${encodeURIComponent(orderId)}/cancel`, {
              method: "POST", headers: await authHeaders(),
            });
          } catch { /* best-effort: the UI state update below still shows the correct expired state */ }
          setTopup(prev => prev === null ? null : { ...prev, status: "canceled" });
        };
        void cancel();
        return;
      }
      void poll();
    }, POLL_MS);

    return () => {
      stopped = true;
      if (handle !== undefined) window.clearInterval(handle);
    };
  }, [open, orderId, orderStatus, expiresAt, authHeaders, onSettled]);

  const copyText = async (text: string): Promise<boolean> => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        // Fallback for non-secure contexts (plain HTTP on LAN).
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      return true;
    } catch {
      return false;
    }
  };

  const copyString = async () => {
    if (!topup?.qrString) return;
    const ok = await copyText(topup.qrString);
    if (!ok) {
      setError("Clipboard is blocked on this connection — select the text and copy it manually.");
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const copyCryptoAmount = async () => {
    if (!selectedCrypto) return;
    const ok = await copyText(selectedCrypto.amount);
    if (!ok) {
      setError("Clipboard is blocked on this connection — select the text and copy it manually.");
      return;
    }
    setAmountCopied(true);
    window.setTimeout(() => setAmountCopied(false), 2000);
  };


  const fee = topup?.feeIdr ?? 0;
  const buyerPaysFee = topup !== null && topup.totalIdr > topup.amountIdr;

  /**
   * Whether the QR can still be paid.
   *
   * Two independent things make it dead, and either is enough: the local deadline passed, or the
   * order moved out of `pending` (canceled by the gateway, or refused at the credit step). They
   * are separate because the deadline is the client's clock while the status is the server's
   * verdict — the display must react to both, since a payer staring at an expired code will not
   * wait for the next poll to be told.
   *
   * `sandboxRefused` picks the truthful message: "expired, you were not charged" reads very
   * differently from "you paid and we did not credit it".
   */
  const timeLeft = useTimeLeft(topup?.expiresAt ?? null);
  const pastDeadline = timeLeft !== null && timeLeft <= 0;
  // The poll route answers `sandbox_payment` (409) when a payment landed but was refused at the
  // credit step. That message is what distinguishes the two dead cases, and it arrives on its own
  // — the order may still read `pending` in the client's copy, so it must not be gated on status.
  const sandboxRefused = error.includes("sandbox mode");
  const canceled = topup !== null && topup.status === "canceled";
  const terminalButUnsettled = topup !== null && topup.status !== "pending" && !settled;
  // `pastDeadline` is the local clock — the server's deadline is reflected in the status the
  // poll returns. Either closes the dialog; the local one is what stops a payer waiting.
  const dead = pastDeadline || terminalButUnsettled || sandboxRefused;
  // "Live" means the QR is still payable right now: pending, not past the deadline, not canceled.
  const live = topup !== null && topup.status === "pending" && !pastDeadline && !sandboxRefused;

  return (
    <>
      <Modal
        open={open}
        onClose={handleClose}
        title={settled ? "Credits added" : "Add credits"}
        subtitle={settled
          ? "The payment settled and your balance is updated."
          : "Pay with QRIS, bank transfer, or crypto — IDR & USD supported."}
        busy={creating}
        footer={settled
          ? <button className="button button-ink compact-button" type="button" onClick={handleClose}>
              <Check size={15}/> Done
            </button>
          : topup === null
            ? <>
                <button className="button button-outline compact-button" type="button" onClick={handleClose} disabled={creating}>Cancel</button>
                <button className="button button-ink compact-button" type="button" onClick={() => void create()} disabled={creating || Number(credits) < minTopup || !selectedMethodId}>
                  {creating ? <><Loader2 size={15} className="row-spinner"/> Processing…</> : <>Buy <Coins size={15}/></>}
                </button>
              </>
            : canceled
              ? <button className="button button-ink compact-button" type="button" onClick={handleClose}>Close</button>
              : live
                ? <button className="button button-ink compact-button" type="button" onClick={handleClose}>Close</button>
                : <>
                    <button className="button button-outline" type="button" onClick={handleClose}>Close</button>
                    <button className="button button-ink compact-button" type="button" onClick={() => void create()} disabled={creating || Number(credits) < minTopup || !selectedMethodId}>
                      {creating ? <><Loader2 size={15} className="row-spinner"/> Creating…</> : <>Create QR</>}
                    </button>
                  </>
        }
    >
    {error && <p className="voucher-message voucher-error" role="alert"><X size={14}/>{error}</p>}
    {!settled && topup === null && Number(credits) < minTopup && (
      <p className="voucher-message voucher-error"><AlertTriangle size={14}/> Minimum top-up is {minTopup.toLocaleString()} credits.</p>
    )}

    {settled && topup && <div className="topup-settled">
      <span className="topup-settled-mark"><Check size={26}/></span>
      <div className="topup-settled-copy">
        <strong>+{formatCredits(topup.credits)} credits</strong>
        <small>Paid {formatRupiah(topup.totalIdr)} · order <code>{topup.orderId}</code></small>
      </div>
    </div>}

    {!settled && topup === null && <>
      <div className="admin-subfield topup-amount">
        <span className="admin-subfield-label">How many credits</span>
        <p className="admin-subfield-hint">
          One credit is one rupiah at the current rate. Your balance is {formatCredits(balance)}.
        </p>
        <div className="topup-presets">
          {(isSuperuser ? SUPERUSER_PRESETS : PRESETS).map(p => <button key={p} type="button"
            className={Number(credits) === p ? "plan-pill plan-pill-on" : "plan-pill"}
            aria-pressed={Number(credits) === p}
            onClick={() => setCredits(String(p))}>
            {formatCredits(String(p))}
          </button>)}
        </div>
        <label className="admin-field">
          <span>Credits</span>
          <input value={credits} type="number" min={minTopup} step="1" placeholder="25000"
            onChange={e => setCredits(e.target.value)} />
        </label>
        {/* Raw digits above, the reading below — the same rule the admin forms follow. */}
        <p className="admin-scale-note" aria-live="polite">
          {Number(credits) >= minTopup
            ? <><strong>{formatRupiah(Math.round(Number(credits)))}</strong> in IDR (Indonesia Rupiah){usdToCredits ? <> · ~${((Math.round(Number(credits)) / usdToCredits).toFixed(2))} USD</> : null}</>
            : <><strong>—</strong> Minimum is {minTopup.toLocaleString()} credits.</>}
        </p>
      </div>

      {/* USD rate conversion card */}
      {usdToCredits && <div style={{ background: "rgba(23,117,107,.06)", border: "1px solid rgba(23,117,107,.15)", borderRadius: 8, padding: "10px 14px", marginBottom: 12 }}>
        <span className="admin-subfield-label">USD Rate</span>
        <p style={{ margin: "2px 0 0", fontSize: "var(--fs-sm)", opacity: .75 }}>
          1 USD = {usdToCredits.toLocaleString("id-ID")} Credits
          {usdRateUpdatedAt && <> · Last updated {new Date(usdRateUpdatedAt).toLocaleString("id-ID")}</>}
        </p>
      </div>}

      <PaymentExpiryNotice />

      {/* Payment method selection — radio cards like billing page. */}
      <div className="admin-subfield">
        <span className="admin-subfield-label">Payment method</span>
        {methodsLoading && paymentMethods.length === 0
          ? <div className="table-empty"><Loader2 size={15} className="row-spinner"/><strong>Loading payment methods…</strong></div>
          : paymentMethods.length === 0
            ? null
            : <div className="payment-method-list">
                {/* Channels, not gateways. The buyer picks "QRIS" once; which processor
                    serves it is our problem, decided by the failover order the operator set
                    in the admin console. The old rendering listed one row per processor,
                    so three names for the same choice competed for the same click.
                    `paymentChannels` empty (older backend) falls back to the flat list. */}
                {paymentChannels.length > 0
                  ? paymentChannels.map(c => {
                      const preferred = c.preferredGatewayId
                        ? c.gateways.find(g => g.id === c.preferredGatewayId) ?? null
                        : null;
                      const selected = !!preferred && selectedMethodId === preferred.id;
                      const disabled = !c.available || !preferred;
                      return (
                        <label
                          key={c.id}
                          className={`payment-method-option${selected ? " selected" : ""}${disabled ? " disabled" : ""}`}
                        >
                          <input
                            type="radio"
                            name="topupPaymentMethod"
                            value={preferred?.id ?? ""}
                            checked={selected}
                            onChange={() => preferred && !disabled && setSelectedMethodId(preferred.id)}
                            disabled={disabled}
                          />
                          <div className="payment-method-info">
                            <strong>
                              {c.name}
                              {disabled && (
                                <span className="payment-insufficient"> · Temporarily unavailable</span>
                              )}
                            </strong>
                            {c.subtitle && <small>{c.subtitle}</small>}
                          </div>
                          <span className={`payment-channel-icon payment-channel-icon-${c.icon ?? "none"}`} aria-hidden="true">
                            {channelIcon(c.icon, 16)}
                          </span>
                        </label>
                      );
                    })
                  : (["credits", "idr", "usd"] as const).map(cat => {
                      const catMethods = paymentMethods.filter(m => m.category === cat);
                      if (catMethods.length === 0) return null;
                      const catLabel = cat === "credits" ? "Credits" : cat === "idr" ? "IDR (Indonesia Rupiah)" : "USD (Global)";
                      return (
                        <div key={cat} className="payment-method-group">
                          <small className="payment-method-cat">{catLabel}</small>
                          {catMethods.map(m => {
                            const selected = selectedMethodId === m.id;
                            const gatewayDown = m.available === false;
                            const isDisabled = gatewayDown || !(m.visibility === "active" || m.visibility === "private" || m.isActive);
                            const disabledReason = gatewayDown
                              ? ` · ${(m.unavailableReason || "Temporarily unavailable").replace(/^\s*·\s*/, "")}`
                              : isDisabled ? " · Unavailable" : "";
                            return (
                              <label key={m.id} className={`payment-method-option${selected ? " selected" : ""}${isDisabled ? " disabled" : ""}`}>
                                <input type="radio" name="topupPaymentMethod" value={m.id} checked={selected} onChange={() => !isDisabled && setSelectedMethodId(m.id)} disabled={isDisabled} />
                                <div className="payment-method-info">
                                  <strong>{m.name}{isDisabled && <span className="payment-insufficient">{disabledReason}</span>}</strong>
                                  {m.description && <small>{m.description}</small>}
                                </div>
                              </label>
                            );
                          })}
                        </div>
                      );
                    })}
              </div>}
      </div>
    </>}

    {!settled && topup !== null && <>
      <div className="topup-pay">
        {/* A dead code is not shown. Leaving a scannable-looking QR above a box that says it
            cannot be scanned is the contradiction the payer would act on — they would scan it,
            get nothing, and have no idea which of the two messages to believe. A canceled order
            is the same: the QR is void, so it reads ORDER CANCELED rather than CODE EXPIRED. */}
        {/* Crypto leads with its own card — the shared CryptoPayOptions renders QR, address and
            coin picker in one piece, exactly as the billing checkout does. */}
        {topup.cryptoInvoiceId && !dead && !canceled && <div className="crypto-options-card">
          <CryptoPayOptions invoiceId={topup.cryptoInvoiceId} onSelect={setSelectedCrypto} onCopyError={setError} />
        </div>}
        {canceled
          ? <div className="topup-qr topup-qr-dead" aria-hidden>
              <span className="topup-qr-void"><QrCode size={30}/><small>ORDER CANCELED</small></span>
            </div>
        : dead
          ? <div className="topup-qr topup-qr-dead" aria-hidden>
              <span className="topup-qr-void"><QrCode size={30}/><small>CODE EXPIRED</small></span>
            </div>
          : topup.cryptoInvoiceId
          ? null
          : <div className="topup-qr">
              {topup.qrString
                ? <PaymentQr value={topup.qrString} size={280}/>
                : <div className="table-empty"><QrCode size={22}/><strong>No QR returned</strong></div>}
            </div>}
        {topup.qrString && !dead && !canceled && <div className="qr-image-actions">
          {topup.isSandbox && topup.qrImageUrl && <button type="button" className="qr-image-action"
            onClick={() => void copyText(topup.qrImageUrl!).then(ok => ok ? setCopied(true) : setError("Could not copy the QR image URL."))}
            aria-label="Copy QR image URL" title="Copy QR image URL"><Copy size={15}/></button>}
          {/* Always offered: the slip is drawn locally from qrString, so it works in sandbox too. */}
          <button type="button" className="qr-image-action qr-image-action-primary"
            onClick={() => void renderBrandedQrCard({ value: topup.qrString!, method: "QRIS", amount: formatRupiah(topup.totalIdr), orderId: topup.orderId }).then(dataUrl => {
              const link = document.createElement("a");
              link.download = `devora-qris-${topup.orderId}.png`;
              link.href = dataUrl;
              link.click();
            }).catch(() => setError("Could not download the QR image. Please try again."))}
            aria-label="Download QR image" title="Download QR image"><Download size={16}/></button>
        </div>}
        <div className="topup-facts">
          <div className="topup-fact">
            <small>YOU PAY</small>
            {topup.cryptoInvoiceId && selectedCrypto
              ? <span className="topup-fact-copyable">
   <strong>{selectedCrypto.amount} {selectedCrypto.symbol}</strong>
   <button type="button" className="topup-fact-copy" title="Copy amount"
     onClick={() => void copyCryptoAmount()} aria-label="Copy amount">
     {amountCopied ? <Check size={14}/> : <Copy size={14}/>}
   </button>
 </span>
              : topup.cryptoInvoiceId
              ? <strong>—</strong>
              : <strong>{formatRupiah(topup.totalIdr)}</strong>}
          </div>
          <div className="topup-fact">
            <small>YOU GET</small>
            <strong>{formatCredits(topup.credits)} <span>credits</span></strong>
          </div>
          {buyerPaysFee && !topup.cryptoInvoiceId && <div className="topup-fact topup-fact-sub">
            <small>BREAKDOWN</small>
            <strong>{formatRupiah(topup.amountIdr)} + {formatRupiah(fee)} fee</strong>
          </div>}
          {!dead && !canceled && <Countdown left={timeLeft}/>}
        </div>
        <PaymentExpiryNotice />
      </div>


      {/* The code is dead but the order never settled. Without this the dialog kept showing a
          scannable QR and "waiting for payment" indefinitely, because the local countdown and
          the poll disagreed about what expiry meant. A canceled order gets its own card so the
          payer knows it was closed (not just expired) and what to do next. */}
      {canceled ? <div className="topup-dead" role="status">
        <AlertTriangle size={15}/>
        <div>
          <strong>This order was canceled</strong>
          <span>This QRIS can no longer be used — if you already paid, contact support. Please start a new purchase.</span>
        </div>
      </div> : dead ? <div className="topup-dead" role="status">
        <Clock size={15}/>
        <div>
          <strong>"This code has expired"</strong>
          <span>
            {sandboxRefused
              ? "The payment went through, but this project is in sandbox mode so no credits were added."
              : "It was not paid in time, so it is canceled and cannot be scanned."}
            {" "}Start a new one to try again.
          </span>
        </div>
      </div> : <div className="topup-status" role="status" aria-live="polite">
        <Loader2 size={14} className="row-spinner"/>
        <span>Waiting for payment… the page checks every few seconds.</span>
      </div>}

      {/* The "only pay this QR" note is for a live order — a canceled or dead order has nothing
          left to pay, so telling the payer which QR to use would only be confusing. */}
      {live && topup.qrString && <div className="modal-info-note">
        <strong>Important</strong>
        <span>Only pay using this QRIS. If you started another checkout, the previous QR is canceled and cannot be used.</span>
      </div>}

      {live && !!topup.qrString && <details className="topup-raw">
        <summary>Can&apos;t scan it? Copy the code</summary>
        <div className="topup-raw-row">
          <code>{topup.qrString}</code>
          <button className="button button-outline compact-button" type="button" onClick={() => void copyString()}>
            {copied ? <><Check size={14}/> Copied</> : <><Copy size={14}/> Copy</>}
          </button>
        </div>
      </details>}

      {false && topup?.isSandbox && <div className="modal-danger-note">
        <strong>Sandbox</strong>
        <span>This project is not live yet, so the QR cannot be paid from a real wallet. The balance is still credited so the flow can be tested.</span>
      </div>}
    </>}

    {!settled && topup === null && <div className="table-note topup-note">
      <AlertTriangle size={14}/> The QRIS fee is charged on top and is yours to pay, so you receive every credit you asked for.
    </div>}
  </Modal>

  {/* Cancel warning — shown when user tries to close while a payment is pending. */}
  <Modal
    open={showCancelWarning}
    onClose={() => setShowCancelWarning(false)}
    title="Cancel payment?"
    subtitle="If you cancel now, your credits will not be added — even if the payment has already gone through."
    footer={<>
      <button className="button button-outline compact-button" type="button" onClick={() => setShowCancelWarning(false)}>Keep paying</button>
      <button className="button button-ink compact-button" type="button" onClick={confirmClose}>Cancel payment</button>
    </>}
  >
    <div className="table-note topup-note" style={{ borderColor: "var(--coral)", background: "#fff5f5" }}>
      <AlertTriangle size={14}/>
      <span>If you have already paid or are in the process of paying, canceling now may result in a race condition where your credits are not credited. Only cancel if you are sure you have not paid.</span>
    </div>
  </Modal>
  </>
  );
}
