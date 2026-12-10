"use client";

import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import {
  AlertTriangle, Ban, Check, Coins, Flag, KeyRound, Loader2, RefreshCw, Search, ShieldCheck, Trash2, Undo2, UserCog, Users, X, ChevronLeft, ChevronRight} from "lucide-react";
import { Select } from "@/components/select";
import { formatCredits } from "@/lib/credits";
import { formatCounter } from "@/lib/format-counter";
import { Modal } from "@/components/modal";
import { Pager } from "@/components/pager";
import { AdminRiskIntelligenceSection } from "@/components/admin-risk-intelligence-section";

const ALL_PLANS = ["STANDARD", "SUBSCRIPTION", "SUPERUSER"] as const;
type Plan = (typeof ALL_PLANS)[number];

type AccountRow = {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  plan: string;
  status: string;
  /** Exact decimal string from numeric(18,6). */
  credits: string;
  createdAt: string;
  updatedAt: string;
  keyCount: number;
  /** Admin-only internal label. Never rendered on any user-facing page. */
  abuseFlagged: boolean;
  abuseReason: string | null;
  freeTokensUsed: number;
  signupIp?: string | null;
  isBanned?: boolean;
};

type Status = "loading" | "ready" | "error";

/** One row from GET /admin/users/reputation — gateway IP usage per account. */
type GatewayReputationRow = {
  userId: string;
  email: string;
  plan: string;
  status: string;
  reputationScore: number;
  reputationTier: string;
  distinctIpCount: number;
  sharedIpCount: number;
  apiKeyCount: number;
  requestCount: number;
  signupIp: string | null;
  lastIp: string | null;
  lastSeenAt: string | null;
  allIps: string[];
  reasons: string[];
  unifiedDecision?: { signup?: { category?: string; score?: number } } | null;
};

  /** Thousands separators, because these figures are read at a glance. */
const formatCount = (n: number): string => n.toLocaleString("en-US");


/** One row from GET /admin/users/risk/flagged — accounts flagged at signup or manually. */
type FlaggedUserRow = {
  userId: string;
  email: string;
  plan: string | null;
  flagSource: string | null;
  reason: string | null;
  freeTokensUsed: number;
  penaltyStatus: string | null;
  status: string | null;
  credits: string | null;
};


const shortDate = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
};

const relativeAge = (iso: string): string => {
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return "—";
  const seconds = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (seconds < 60) return `${seconds} sec ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
};

export default function AdminUsersPage() {
  const { getToken } = useAuth();
  const [users, setUsers] = useState<AccountRow[]>([]);
  const [actorUserId, setActorUserId] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Filters live in state and are sent to the backend, so the search is over all
  // accounts rather than only the page already loaded.
  const [search, setSearch] = useState("");
  const [planFilter, setPlanFilter] = useState<Plan | "">("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [sortBy, setSortBy] = useState<"created" | "credits">("created");
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [syncing, setSyncing] = useState(false);
  // Its own pager state. Filters reset it because a narrowed list has fewer pages, and
  // staying on page 7 of a 1-page result would render an empty table.
  const [page, setPage] = useState(1);
  const [pager, setPager] = useState({ total: 0, perPage: 20, totalPages: 1 });

  const authHeaders = useCallback(async () => {
    const token = await getToken();
    return { Authorization: `Bearer ${token ?? ""}`, "Content-Type": "application/json" };
  }, [getToken]);

  const load = useCallback(async (term: string, plan: Plan | "", pageNo = 1, sort: "created" | "credits" = "created", flagged = false) => {
    setStatus("loading");
    try {
      const params = new URLSearchParams({ page: String(pageNo), limit: "20" });
      if (term.trim()) params.set("search", term.trim());
      if (plan) params.set("plan", plan);
      if (sort === "credits") params.set("sort", "credits");
      if (flagged) params.set("flagged", "true");
      const qs = params.toString();
      const res = await fetch(`/backend/api/v1/admin/users?${qs}`, { headers: await authHeaders() });
      if (!res.ok) { setError("Could not load accounts."); setStatus("error"); return; }
      const data = await res.json() as {
        users?: unknown; actorUserId?: string;
        page?: number; perPage?: number; total?: number; totalPages?: number;
        synced?: { imported: number; total: number } | null;
      };
      const rows = Array.isArray(data.users) ? data.users as AccountRow[] : [];
      setUsers(rows.map(row => ({
        ...row,
        keyCount: Number(row.keyCount ?? 0),
        abuseFlagged: Boolean(row.abuseFlagged),
        abuseReason: typeof row.abuseReason === "string" ? row.abuseReason : null,
        freeTokensUsed: Number(row.freeTokensUsed ?? 0),
        credits: String(row.credits ?? "0"),
        status: String(row.status ?? "ACTIVE"),
        isBanned: Boolean(row.isBanned),
      })));
      setActorUserId(data.actorUserId ?? null);
      const total = Number(data.total ?? 0);
      const perPage = Number(data.perPage ?? 50);
      const totalPages = Number(data.totalPages ?? 1);
      setPager({ total, perPage, totalPages });

      // Landing past the end happens naturally: deleting the last row of the last page
      // leaves the requested page empty. Step back one and refetch rather than showing an
      // empty table, which would read as "there are no accounts" — the opposite of true.
      if (rows.length === 0 && total > 0 && pageNo > totalPages) {
        setPage(totalPages);
        void load(term, plan, totalPages, sortBy, flaggedOnly);
        return;
      }
      // Say when the Clerk sync actually brought something in, so a sudden jump in the
      // list is explained rather than surprising.
      if (data.synced && data.synced.imported > 0) {
        setNotice({ kind: "ok", text: `Imported ${data.synced.imported} account(s) from Clerk — ${data.synced.total} registered in total.` });
      }
      setStatus("ready");
    } catch {
      setError("Could not reach the gateway.");
      setStatus("error");
    }
  }, [authHeaders]);

  useEffect(() => { void load("", "", 1, "created", false); }, [load]);

  const applySearch = () => { setAppliedSearch(search); setPage(1); void load(search, planFilter, 1, sortBy, flaggedOnly); };

  const syncClerk = async () => {
    setSyncing(true);
    try {
      const res = await fetch("/backend/api/v1/admin/users/sync", { method: "POST", headers: await authHeaders() });
      const body = await res.json().catch(() => null) as { imported?: number; total?: number; error?: { message?: string } } | null;
      if (!res.ok) { setNotice({ kind: "error", text: body?.error?.message ?? "Sync failed." }); return; }
      const imported = body?.imported ?? 0;
      const total = body?.total ?? 0;
      setNotice({ kind: "ok", text: imported > 0 ? `Imported ${imported} account(s) from Clerk — ${total} registered in total.` : `All ${total} accounts already synced.` });
      await load(appliedSearch, planFilter, 1, sortBy, flaggedOnly);
    } catch {
      setNotice({ kind: "error", text: "Could not reach the backend." });
    } finally {
      setSyncing(false);
    }
  };

  /** Confirm a plan change. The dialog sets `dialog`, this performs it. */
  const changePlan = async (row: AccountRow, plan: Plan) => {
    setNotice(null);
    setBusyId(row.id);
    try {
      const res = await fetch(`/backend/api/v1/admin/users/${row.id}`, {
        method: "PATCH", headers: await authHeaders(), body: JSON.stringify({ plan }),
      });
      const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
      if (!res.ok) { setNotice({ kind: "error", text: body?.error?.message ?? "Could not change the plan." }); return; }
      setNotice({ kind: "ok", text: `${row.email} is now ${plan}.` });
      setDialog(null);
      // Stay on the page being viewed: a plan change or a credit top-up should not move
      // the operator back to page 1 and lose their place in the list.
      await load(appliedSearch, planFilter, page);
    } catch {
      setNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally {
      setBusyId(null);
    }
  };

  /**
   * Apply a credit adjustment. The amount arrives as an argument — the dialog validates it
   * before calling, so this only has to perform the write.
   */
  const adjustCredits = async (row: AccountRow, delta: number) => {
    setNotice(null);
    setBusyId(row.id);
    try {
      const res = await fetch(`/backend/api/v1/admin/users/${row.id}`, {
        method: "PATCH", headers: await authHeaders(), body: JSON.stringify({ creditsDelta: delta }),
      });
      const body = await res.json().catch(() => null) as { user?: { credits?: number }; error?: { message?: string } } | null;
      if (!res.ok) { setNotice({ kind: "error", text: body?.error?.message ?? "Could not adjust credits." }); return; }
      setNotice({ kind: "ok", text: `${row.email} credits ${delta > 0 ? "+" : ""}${delta} → ${body?.user?.credits ?? "?"}.` });
      setDialog(null);
      await load(appliedSearch, planFilter, page);
    } catch {
      setNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally {
      setBusyId(null);
    }
  };

  /** Perform the deletion. Confirmation is the dialog's job. */
  const remove = async (row: AccountRow) => {
    setNotice(null);
    setBusyId(row.id);
    try {
      const res = await fetch(`/backend/api/v1/admin/users/${row.id}`, { method: "DELETE", headers: await authHeaders() });
      const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
      if (!res.ok) { setNotice({ kind: "error", text: body?.error?.message ?? "Could not delete the account." }); return; }
      setNotice({ kind: "ok", text: `${row.email} deleted.` });
      setDialog(null);
      await load(appliedSearch, planFilter, page);
    } catch {
      setNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally {
      setBusyId(null);
    }
  };

  /** Ban or unban a user. */
  const toggleBan = async (row: AccountRow) => {
    setNotice(null);
    setBusyId(row.id);
    try {
      const endpoint = row.isBanned ? "unban" : "ban";
      const res = await fetch(`/backend/api/v1/admin/users/${row.id}/${endpoint}`, { method: "POST", headers: await authHeaders() });
      const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
      if (!res.ok) { setNotice({ kind: "error", text: body?.error?.message ?? `Could not ${endpoint} the account.` }); return; }
      setNotice({ kind: "ok", text: `${row.email} ${row.isBanned ? "unbanned" : "banned"}.` });
      await load(appliedSearch, planFilter, page);
    } catch {
      setNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally {
      setBusyId(null);
    }
  };

  /** Revoke and rotate a user's API key. The old key dies instantly; the new one is shown once. */
  const revokeKey = async (row: AccountRow) => {
    setNotice(null);
    setBusyId(row.id);
    try {
      const res = await fetch(`/backend/api/v1/admin/users/${row.id}/revoke-key`, { method: "POST", headers: await authHeaders() });
      const body = await res.json().catch(() => null) as { newKey?: string; error?: { message?: string } } | null;
      if (!res.ok) { setNotice({ kind: "error", text: body?.error?.message ?? "Could not revoke the key." }); return; }
      setRevokedKey(body?.newKey ?? null);
      setNotice({ kind: "ok", text: `API key revoked for ${row.email}. A new key was issued.` });
      await load(appliedSearch, planFilter, page);
    } catch {
      setNotice({ kind: "error", text: "Could not reach the gateway." });
    } finally {
      setBusyId(null);
    }
  };

/**
 * A whole, non-zero credit amount.
 *
 * The backend rejects anything else, so the dialog checks first — a disabled button with the
 * reason beside it beats a round trip that comes back with a 400.
 */
function isValidDelta(raw: string): boolean {
  const n = Number(raw.trim());
  return raw.trim() !== "" && Number.isInteger(n) && n !== 0;
}

/** What the balance becomes if the draft is applied, or why it cannot be. */
function deltaPreview(raw: string, current: string): string {
  if (raw.trim() === "") return "Enter a positive amount to grant, or a negative one to deduct.";
  if (!isValidDelta(raw)) return "Must be a whole number, and not zero.";
  const next = Number(current) + Number(raw);
  // Floored at zero by the backend, so the preview says so rather than showing a negative.
  return next < 0
    ? `${formatCredits(current)} + ${raw} floors at 0 (a deduction cannot create debt).`
    : `${formatCredits(current)} → ${next.toFixed(6)}`;
}

  const isSelf = (row: AccountRow) => actorUserId !== null && row.id === actorUserId;

  /**
   * Which dialog is open, and for whom.
   *
   * One piece of state rather than three booleans: only one dialog can be open at a time, and
   * a discriminated union makes that impossible to violate instead of merely unlikely. The
   * row is carried in the state so each dialog renders the account it was opened for.
   */
  const [dialog, setDialog] = useState<
    | { kind: "credits"; row: AccountRow }
    | { kind: "plan"; row: AccountRow; plan: Plan }
    | { kind: "delete"; row: AccountRow }
    | { kind: "revokeKey"; row: AccountRow }
    | null
  >(null);
  /** Draft value for the credits field. Kept separate from the row so typing never mutates it. */
  const [creditDraft, setCreditDraft] = useState("");
  /** The new key returned after a revoke, shown once in the dialog. */
  const [revokedKey, setRevokedKey] = useState<string | null>(null);

  // ---- free token allocation ----
  type FreeTokenStats = {
    totalUsers: number; exhaustedUsers: number; activeUsers: number; untouchedUsers: number;
    totalUsed: string; avgUsed: number; fivePercentCount: number;
  };
  const [freeStats, setFreeStats] = useState<FreeTokenStats | null>(null);
  const [freeStatsStatus, setFreeStatsStatus] = useState<"loading" | "ready" | "error">("loading");
  const [freeStatsError, setFreeStatsError] = useState("");
  const [freeUsers, setFreeUsers] = useState<{ id: string; email: string; plan: string; freeTokensUsed: number; credits: string; createdAt: string; freeTokensResetAt: string | null }[]>([]);
  const [freeUsersStatus, setFreeUsersStatus] = useState<"loading" | "ready" | "error">("loading");
  const [freeUsersPage, setFreeUsersPage] = useState(1);
  const [freeUsersPager, setFreeUsersPager] = useState({ total: 0, perPage: 25, totalPages: 1 });
  const [freeUserSearch, setFreeUserSearch] = useState("");
  const [resetPercent, setResetPercent] = useState(5);
  const [resetting, setResetting] = useState(false);
  const [resetResult, setResetResult] = useState<{ count: number; emails: string[]; message: string } | null>(null);
  const [resetError, setResetError] = useState("");

  const loadFreeStats = useCallback(async (pageNo = 1) => {
    setFreeStatsStatus("loading");
    setFreeUsersStatus("loading");
    try {
      const [statsRes, listRes] = await Promise.all([
        fetch("/backend/api/v1/admin/users/free-tokens-stats", { headers: await authHeaders() }),
        fetch(`/backend/api/v1/admin/users/free-tokens-list?page=${pageNo}&limit=25`, { headers: await authHeaders() }),
      ]);
      if (!statsRes.ok) { setFreeStatsError("Could not load free token stats."); setFreeStatsStatus("error"); return; }
      setFreeStats(await statsRes.json() as FreeTokenStats);
      setFreeStatsStatus("ready");
      if (listRes.ok) {
        const listData = await listRes.json() as { users?: { id: string; email: string; plan: string; freeTokensUsed: number; credits: string; createdAt: string; freeTokensResetAt: string | null }[]; page?: number; perPage?: number; total?: number; totalPages?: number };
        setFreeUsers(Array.isArray(listData.users) ? listData.users : []);
        setFreeUsersPager({ total: Number(listData.total ?? 0), perPage: Number(listData.perPage ?? 25), totalPages: Number(listData.totalPages ?? 1) });
        setFreeUsersPage(Number(listData.page ?? 1));
        setFreeUsersStatus("ready");
      } else {
        setFreeUsersStatus("error");
      }
    } catch {
      setFreeStatsError("Could not reach the gateway."); setFreeStatsStatus("error"); setFreeUsersStatus("error");
    }
  }, [authHeaders]);

  useEffect(() => { void loadFreeStats(); }, [loadFreeStats]);

  const performReset = async () => {
    setResetting(true); setResetError(""); setResetResult(null);
    try {
      const res = await fetch("/backend/api/v1/admin/users/free-tokens/reset", {
        method: "POST", headers: await authHeaders(), body: JSON.stringify({ percent: resetPercent }),
      });
      const body = await res.json().catch(() => null) as { resetCount?: number; sampledUserIds?: string[]; message?: string; error?: { message?: string } } | null;
      if (!res.ok) { setResetError(body?.error?.message ?? "Reset failed."); return; }
      // Fetch emails for sampled users
      let emails: string[] = [];
      if (body?.sampledUserIds?.length) {
        try {
          const eRes = await fetch(`/backend/api/v1/admin/users?limit=100`, { headers: await authHeaders() });
          if (eRes.ok) {
            const eData = await eRes.json() as { users?: { id: string; email: string }[] };
            const byId = new Map((eData.users ?? []).map(u => [u.id, u.email]));
            emails = (body.sampledUserIds ?? []).map(uid => byId.get(uid)).filter((e): e is string => typeof e === "string");
          }
        } catch { /* emails optional */ }
      }
      setResetResult({ count: body?.resetCount ?? 0, emails, message: body?.message ?? "Reset complete." });
      await loadFreeStats();
    } catch {
      setResetError("Could not reach the gateway.");
    } finally {
      setResetting(false);
    }
  };

  // ---- gateway activity (section 03) ----
  const [gatewayUsers, setGatewayUsers] = useState<GatewayReputationRow[]>([]);
  const [gatewayStatus, setGatewayStatus] = useState<Status>("loading");
  const [gatewayError, setGatewayError] = useState("");
  const [gatewayPage, setGatewayPage] = useState(1);
  const [gatewayPager, setGatewayPager] = useState({ total: 0, perPage: 20, totalPages: 1 });
  const [gatewayTier, setGatewayTier] = useState<"" | "good" | "warning" | "bad">("");
  const [gatewaySearch, setGatewaySearch] = useState("");
  const [gatewaySortBy, setGatewaySortBy] = useState<"requests" | "shared" | "keys">("requests");
  const [gatewayReasonPopup, setGatewayReasonPopup] = useState<{ email: string; reasons: string[] } | null>(null);
  const [gatewayIpPopup, setGatewayIpPopup] = useState<{ email: string; title: string; ips: string[] } | null>(null);

  const GATEWAY_PAGE_SIZE = 20;

  const loadGateway = useCallback(async (pageNo: number, tier: "" | "good" | "warning" | "bad", search: string) => {
    setGatewayStatus("loading");
    try {
      const params = new URLSearchParams({ page: String(pageNo), limit: String(GATEWAY_PAGE_SIZE) });
      if (tier) params.set("tier", tier);
      if (search.trim()) params.set("search", search.trim());
      const res = await fetch(`/backend/api/v1/admin/users/reputation?${params.toString()}`, { headers: await authHeaders() });
      if (!res.ok) { setGatewayError("Could not load gateway activity."); setGatewayStatus("error"); return; }
      const data = await res.json() as {
        rows?: unknown; users?: unknown; accounts?: unknown;
        page?: number; perPage?: number; total?: number; totalPages?: number;
      };
      const raw = Array.isArray(data.accounts) ? data.accounts : Array.isArray(data.rows) ? data.rows : Array.isArray(data.users) ? data.users : [];
      const rows = (raw as Partial<GatewayReputationRow>[]).map(r => ({
        userId: String(r.userId ?? ""),
        email: String(r.email ?? ""),
        plan: String(r.plan ?? ""),
        status: String(r.status ?? ""),
        reputationScore: Number(r.reputationScore ?? 0),
        reputationTier: String(r.reputationTier ?? "not_assessed"),
        distinctIpCount: Number(r.distinctIpCount ?? 0),
        sharedIpCount: Number(r.sharedIpCount ?? 0),
        apiKeyCount: Number(r.apiKeyCount ?? 0),
        requestCount: Number(r.requestCount ?? 0),
        signupIp: r.signupIp ?? null,
        lastIp: r.lastIp ?? null,
        lastSeenAt: r.lastSeenAt ?? null,
        allIps: Array.isArray(r.allIps) ? r.allIps : [],
        reasons: Array.isArray(r.reasons) ? r.reasons as string[] : [],
        unifiedDecision: r.unifiedDecision ?? null,
      }));
      setGatewayUsers(rows);
      const total = Number(data.total ?? 0);
      const perPage = Number(data.perPage ?? GATEWAY_PAGE_SIZE);
      const totalPages = Number(data.totalPages ?? 1);
      setGatewayPager({ total, perPage, totalPages });
      setGatewayPage(Number(data.page ?? pageNo));
      // Step back if we landed past the end (e.g. after a tier filter narrowed results).
      if (rows.length === 0 && total > 0 && pageNo > totalPages) {
        setGatewayPage(totalPages);
        void loadGateway(totalPages, tier, search);
        return;
      }
      setGatewayStatus("ready");
    } catch {
      setGatewayError("Could not reach the gateway.");
      setGatewayStatus("error");
    }
  }, [authHeaders]);

  useEffect(() => { void loadGateway(1, gatewayTier, gatewaySearch); }, [loadGateway, gatewayTier, gatewaySearch]);

  /** Apply client-side sort to the current page's rows. */
  const gatewayDisplayRows = (() => {
    const sorted = [...gatewayUsers];
    if (gatewaySortBy === "requests") sorted.sort((a, b) => b.requestCount - a.requestCount);
    else if (gatewaySortBy === "shared") sorted.sort((a, b) => b.sharedIpCount - a.sharedIpCount);
    else if (gatewaySortBy === "keys") sorted.sort((a, b) => b.apiKeyCount - a.apiKeyCount);
    return sorted;
  })();

  const tierBadgeClass = (tier: string): string => {
    switch (tier) {
      case "good": return "outcome-pill outcome-ok";
      case "warning": return "outcome-pill outcome-warn";
      case "bad": return "outcome-pill outcome-bad";
      default: return "outcome-pill";
    }
  };

  // ---- flagged accounts (section 05) ----
  const FLAGGED_PAGE_SIZE = 20;
  const [flaggedUsers, setFlaggedUsers] = useState<FlaggedUserRow[]>([]);
  const [flaggedStatus, setFlaggedStatus] = useState<Status>("loading");
  const [flaggedPage, setFlaggedPage] = useState(1);
  const [flaggedPager, setFlaggedPager] = useState({ total: 0, perPage: FLAGGED_PAGE_SIZE, totalPages: 1 });
  const [flaggedBusyId, setFlaggedBusyId] = useState<string | null>(null);
  const [flaggedNotice, setFlaggedNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [flaggedReasonPopup, setFlaggedReasonPopup] = useState<{ email: string; reason: string } | null>(null);
  const [flaggedSearch, setFlaggedSearch] = useState("");

  const loadFlagged = useCallback(async (pageNo: number, search: string = "") => {
    setFlaggedStatus("loading");
    try {
      const params = new URLSearchParams({ page: String(pageNo), limit: String(FLAGGED_PAGE_SIZE) });
      if (search.trim()) params.set("search", search.trim());
      const res = await fetch(`/backend/api/v1/admin/users/risk/flagged?${params.toString()}`, { headers: await authHeaders() });
      if (!res.ok) { setFlaggedStatus("error"); return; }
      const data = await res.json() as {
        users?: unknown; rows?: unknown; accounts?: unknown;
        page?: number; perPage?: number; total?: number; totalPages?: number;
      };
      const raw = Array.isArray(data.accounts) ? data.accounts : Array.isArray(data.rows) ? data.rows : Array.isArray(data.users) ? data.users : [];
      const rows = (raw as Partial<FlaggedUserRow>[]).map(r => ({
        userId: String(r.userId ?? ""),
        email: String(r.email ?? ""),
        plan: r.plan ?? null,
        flagSource: r.flagSource ?? null,
        reason: r.reason ?? null,
        freeTokensUsed: Number(r.freeTokensUsed ?? 0),
        penaltyStatus: r.penaltyStatus ?? null,
        status: r.status ?? null,
        credits: r.credits != null ? String(r.credits) : null,
      }));
      setFlaggedUsers(rows);
      setFlaggedPager({ total: Number(data.total ?? 0), perPage: Number(data.perPage ?? FLAGGED_PAGE_SIZE), totalPages: Number(data.totalPages ?? 1) });
      setFlaggedPage(Number(data.page ?? pageNo));
      setFlaggedStatus("ready");
    } catch {
      setFlaggedStatus("error");
    }
  }, [authHeaders]);

  useEffect(() => { void loadFlagged(1, flaggedSearch); }, [loadFlagged, flaggedSearch]);

  const unflagUser = async (row: FlaggedUserRow) => {
    setFlaggedNotice(null);
    setFlaggedBusyId(row.userId);
    try {
      const res = await fetch("/backend/api/v1/admin/users/risk/flagged/clear", {
        method: "POST",
        headers: await authHeaders(),
        body: JSON.stringify({ userId: row.userId }),
      });
      const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
      if (!res.ok) { setFlaggedNotice({ kind: "error", text: body?.error?.message ?? "Could not clear the flag." }); return; }
      setFlaggedNotice({ kind: "ok", text: `${row.email} unflagged. Free-token roll restored.` });
      await loadFlagged(flaggedPage, flaggedSearch);
    } catch {
      setFlaggedNotice({ kind: "error", text: "Could not reach the backend." });
    } finally {
      setFlaggedBusyId(null);
    }
  };

  /** Format free tokens as "X.XM / 20M". */
  const formatFreeTokens = (used: number): string => `${(used / 1_000_000).toFixed(1)}M / 20M`;

  return <div className="page-stack">
    <div className="page-heading"><div>
      <div className="eyebrow small-eyebrow"><Users size={14}/> ADMIN / USERS</div>
      <h1>Users</h1>
      <p>Every account, what it holds, and what it has spent.</p>
    </div></div>

    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">01</span><div><h2>Accounts</h2><p>Search by email or name, filter by plan. Every registered account is listed.</p></div></div>
      </div>
      <div className="accounts-actions-row">
        <div className="row-action-group">
          <button className="button button-outline compact-button" type="button" onClick={() => void load(appliedSearch, planFilter, page, sortBy, flaggedOnly)}><RefreshCw size={15}/> Refresh</button>
          <button className="button button-outline compact-button" type="button" onClick={() => void syncClerk()} disabled={syncing}>
            {syncing ? <><Loader2 size={15} className="row-spinner"/> Syncing…</> : <><Users size={15}/> Sync</>}
          </button>
        </div>
      </div>

      <div className="users-toolbar users-toolbar-stacked">
        <label className="search-field">
          <Search size={14}/>
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") applySearch(); }}
            placeholder="Search email or name…"
            aria-label="Search accounts"
          />
        </label>
        <div className="plan-pills">
          <button type="button" className={planFilter === "" && !flaggedOnly ? "plan-pill plan-pill-on" : "plan-pill"} onClick={() => { setPlanFilter(""); setFlaggedOnly(false); setPage(1); void load(appliedSearch, "", 1, sortBy, false); }}>ALL</button>
          {ALL_PLANS.map(p => <button
            key={p} type="button"
            className={planFilter === p && !flaggedOnly ? "plan-pill plan-pill-on" : "plan-pill"}
            onClick={() => { setPlanFilter(p); setFlaggedOnly(false); setPage(1); void load(appliedSearch, p, 1, sortBy, false); }}
          >{p}</button>)}
          <button type="button" className={flaggedOnly ? "plan-pill plan-pill-on" : "plan-pill"} onClick={() => { const v = !flaggedOnly; setFlaggedOnly(v); setPage(1); void load(appliedSearch, planFilter, 1, sortBy, v); }}>Flagged only</button>
        </div>
        <div className="plan-pills">
          <button type="button" className={sortBy === "created" ? "plan-pill plan-pill-on" : "plan-pill"} onClick={() => { setSortBy("created"); setPage(1); void load(appliedSearch, planFilter, 1, "created", flaggedOnly); }}>Newest</button>
          <button type="button" className={sortBy === "credits" ? "plan-pill plan-pill-on" : "plan-pill"} onClick={() => { setSortBy("credits"); setPage(1); void load(appliedSearch, planFilter, 1, "credits", flaggedOnly); }}>Most credits</button>
        </div>
      </div>

      {notice && <p className={notice.kind === "ok" ? "voucher-message voucher-ok" : "voucher-message voucher-error"} role="status">
        {notice.kind === "ok" ? <Check size={14}/> : <X size={14}/>}{notice.text}
      </p>}

      <div className="model-table-wrap">
        {status === "loading" && <div className="table-empty"><Loader2 size={19} className="row-spinner"/><strong>Loading accounts…</strong><p>Reading the user table.</p></div>}
        {status === "error" && <div className="table-empty"><X size={19}/><strong>Could not load accounts</strong><p>{error}</p><button type="button" className="button button-outline compact-button" onClick={() => void load(appliedSearch, planFilter, 1, sortBy, flaggedOnly)}>Retry</button></div>}
        {status === "ready" && (users.length === 0
          ? <div className="table-empty"><Users size={19}/><strong>No accounts found</strong><p>Try a different search or clear the plan filter.</p></div>
          : <table className="model-table users-table">
              <thead><tr>
                <th>ACCOUNT</th><th>PLAN</th><th>STATUS</th><th>FLAG</th><th>CREDITS</th><th>KEYS</th><th>JOINED</th><th>AGE</th><th>SIGNUP IP</th><th></th>
              </tr></thead>
              <tbody>{users.map(u => <tr key={u.id}>
                <td>
                  <strong>{[u.firstName, u.lastName].filter(Boolean).join(" ") || u.email.split("@")[0]}</strong>
                  <small className="cell-sub">{u.email}</small>
                  {isSelf(u) && <small className="cell-sub self-tag">this is you</small>}
                </td>
                <td>
                  <Select
                    label={isSelf(u) ? "You cannot change your own plan" : `Change plan for ${u.email}`}
                    value={u.plan}
                    disabled={busyId === u.id || isSelf(u)}
                    onChange={v => setDialog({ kind: "plan", row: u, plan: v as Plan })}
                    width={112}
                    options={ALL_PLANS.map(p => ({ value: p, label: p }))}
                  />
                </td>
                <td>{u.isBanned
                  ? <span className="status-pill status-banned">BANNED</span>
                  : <span className={`status-pill status-${u.status.toLowerCase()}`}>{u.status}</span>}</td>
                <td>{u.abuseFlagged
                  ? <span className="flag-badge" title={u.abuseReason ?? "flagged"}><Flag size={12}/></span>
                  : <span className="cell-muted">—</span>}</td>
                <td><span className="credit-cell"><Coins size={13}/>{formatCredits(u.credits)}</span></td>
                <td>{u.keyCount}</td>
                <td>{shortDate(u.createdAt)}</td>
                <td className="cell-muted" title={shortDate(u.createdAt)}>{relativeAge(u.createdAt)}</td>
                <td className="cell-muted">{u.signupIp ?? "—"}</td>
                <td><span className="row-actions">
                  <button className="row-action" type="button" title="Adjust credits" aria-label={`Adjust credits for ${u.email}`} onClick={() => { setCreditDraft(""); setDialog({ kind: "credits", row: u }); }} disabled={busyId === u.id}><UserCog size={14}/></button>
                  <button className={`row-action ${u.isBanned ? "" : "row-action-danger"}`} type="button" title={isSelf(u) ? "You cannot ban yourself" : u.isBanned ? "Unban account" : "Ban account"} aria-label={`${u.isBanned ? "Unban" : "Ban"} ${u.email}`} onClick={() => void toggleBan(u)} disabled={busyId === u.id || isSelf(u)}>
                    {busyId === u.id ? <Loader2 size={14} className="row-spinner"/> : u.isBanned ? <Undo2 size={14}/> : <Ban size={14}/>}
                  </button>
                  <button className="row-action" type="button" title={isSelf(u) ? "You cannot revoke your own key" : "Revoke API key"} aria-label={`Revoke API key for ${u.email}`} onClick={() => { setRevokedKey(null); setDialog({ kind: "revokeKey", row: u }); }} disabled={busyId === u.id || isSelf(u)}>
                    <KeyRound size={14}/>
                  </button>
                  <button className="row-action row-action-danger" type="button" title={isSelf(u) ? "You cannot delete yourself" : "Delete account"} aria-label={`Delete ${u.email}`} onClick={() => setDialog({ kind: "delete", row: u })} disabled={busyId === u.id || isSelf(u)}>
                    <Trash2 size={14}/>
                  </button>
                </span></td>
              </tr>)}</tbody>
            </table>)}

        {/* Outside the ready/empty branches so a page past the end still renders the pager
            — otherwise it would strand the operator with no way back. */}
        {status === "ready" && pager.total > 0 && (
          <div className="pagination">
            <span className="pagination-summary">
              {formatCount((page - 1) * pager.perPage + 1)}–{formatCount(Math.min(page * pager.perPage, pager.total))} of {formatCount(pager.total)}
            </span>
            <div className="pagination-controls">
              <button className="icon-button" type="button" onClick={() => { setPage(page - 1); void load(appliedSearch, planFilter, page - 1, sortBy, flaggedOnly); }} disabled={page <= 1} aria-label="Previous page"><ChevronLeft size={15}/></button>
              <span className="page-number page-current">{page}</span>
              <button className="icon-button" type="button" onClick={() => { setPage(page + 1); void load(appliedSearch, planFilter, page + 1, sortBy, flaggedOnly); }} disabled={page >= pager.totalPages} aria-label="Next page"><ChevronRight size={15}/></button>
            </div>
          </div>
        )}
      </div>
      <div className="table-note"><AlertTriangle size={14}/> Deleting an account also removes its keys and usage history — the confirmation says how much.</div>
    </section>

    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">02</span><div><h2>Free token allocation</h2><p>Every user gets 20M tokens. Reset a random sample each cycle.</p></div></div>
      </div>
      <div className="accounts-actions-row">
        <button className="button button-outline compact-button" type="button" onClick={() => void loadFreeStats()} disabled={freeStatsStatus === "loading"}><RefreshCw size={15}/> Refresh</button>
      </div>

      {freeStatsStatus === "loading" && <div className="usage-loading" style={{ justifyContent: "center", padding: "40px 0" }}><Loader2 size={20} className="spin"/> Loading free token stats…</div>}
      {freeStatsStatus === "error" && <p className="success-line row-fail" role="status"><AlertTriangle size={14}/> {freeStatsError}</p>}
      {freeStatsStatus === "ready" && freeStats && <>
        {freeStats.totalUsers > 0 && (
          <p className="free-stats-line">
            <strong>{freeStats.exhaustedUsers}</strong>
            {" of "}
            <strong>{freeStats.totalUsers}</strong>
            {" accounts exhausted ("}{Math.round((freeStats.exhaustedUsers / freeStats.totalUsers) * 100)}%).
          </p>
        )}

        <div className="users-toolbar users-toolbar-stacked" style={{ marginTop: 14 }}>
          <label className="search-field">
            <Search size={14}/>
            <input
              value={freeUserSearch}
              onChange={e => setFreeUserSearch(e.target.value)}
              placeholder="Search email to find eligible accounts…"
              aria-label="Search free token accounts"
            />
          </label>
        </div>

        {freeUserSearch.trim() && freeUsersStatus === "ready" && freeUsers.length > 0 && (
          <div className="free-user-cards">
            {freeUsers.filter(u => u.email.toLowerCase().includes(freeUserSearch.trim().toLowerCase())).map(u => (
              <div key={u.id} className="free-user-card">
                <div className="free-user-card-head">
                  <strong>{u.email}</strong>
                  <span className={`plan-tag plan-${u.plan.toLowerCase()}`}>{u.plan}</span>
                </div>
                <div className="free-user-card-stats">
                  <div>
                    <small>FREE TOKENS</small>
                    <strong>{formatCounter(u.freeTokensUsed)}</strong>
                    <span className="cell-sub">/ {formatCounter(20_000_000)}</span>
                  </div>
                  <div>
                    <small>CREDITS</small>
                    <strong>{formatCounter(Number(u.credits))}</strong>
                  </div>
                  <div>
                    <small>LAST RESET</small>
                    <strong>{u.freeTokensResetAt ? new Date(u.freeTokensResetAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "—"}</strong>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
        {freeUserSearch.trim() && freeUsersStatus === "ready" && freeUsers.length === 0 && (
          <div className="table-empty" style={{ marginTop: 14 }}><Users size={18}/><strong>No matching accounts</strong></div>
        )}
      </>}

      <div className="reset-panel">
        <div className="reset-panel-head">
          <RefreshCw size={16}/>
          <strong>Rolling reset</strong>
        </div>
        <p className="reset-panel-desc">
          Reset free tokens for {resetPercent}% of exhausted users (20M/20M). Users who haven&apos;t hit the cap are not affected.
        </p>
        <div className="reset-panel-controls">
          <Select
            label="Reset percentage"
            value={String(resetPercent)}
            onChange={v => setResetPercent(Number(v))}
            width={100}
            options={[5, 10, 25, 50].map(p => ({ value: String(p), label: `${p}%` }))}
          />
          <button
            className="button button-ink compact-button"
            type="button"
            onClick={() => void performReset()}
            disabled={resetting || freeStatsStatus !== "ready"}
          >
            {resetting ? <><Loader2 size={14} className="row-spinner"/> Resetting…</> : `Reset ${resetPercent}% sample`}
          </button>
        </div>
        {resetError && <p className="success-line row-fail" role="status" style={{ marginTop: 12 }}><AlertTriangle size={14}/> {resetError}</p>}
        {resetResult && <div style={{ marginTop: 12 }}>
          <p className="success-line" role="status" style={{ color: "#168b6e" }}><Check size={14}/> {resetResult.message}</p>
          {resetResult.emails.length > 0 && <small style={{ display: "block", marginTop: 6, color: "#8b8579" }}>
            Reset: {resetResult.emails.slice(0, 5).join(", ")}{resetResult.emails.length > 5 ? ` +${resetResult.emails.length - 5} more` : ""}
          </small>}
        </div>}
      </div>
    </section>

    {/* Gateway activity — IP usage, key counts, and request volume per account from
        the reputation endpoint. Server-side paginated; sort and email search are
        applied client-side on the current page since the BE endpoint does not
        support those params. */}
    <section className="console-section risk-intel">
      <div className="section-title-row">
        <div><span className="section-index">03</span><div><h2>Gateway activity</h2><p>Per-account gateway IP usage, API keys, and request volume from the reputation ledger.</p></div></div>
        <button className="button button-outline compact-button" type="button" onClick={() => void loadGateway(gatewayPage, gatewayTier, gatewaySearch)} disabled={gatewayStatus === "loading"}><RefreshCw size={15}/> Refresh</button>
      </div>

      <div className="users-toolbar users-toolbar-stacked">
        <label className="search-field">
          <Search size={14}/>
          <input
            value={gatewaySearch}
            onChange={e => setGatewaySearch(e.target.value)}
            placeholder="Search email…"
            aria-label="Search gateway activity by email"
          />
        </label>
        <div className="plan-pills">
          <button type="button" className={gatewayTier === "" ? "plan-pill plan-pill-on" : "plan-pill"} onClick={() => { setGatewayTier(""); setGatewayPage(1); }}>All</button>
          <button type="button" className={gatewayTier === "warning" ? "plan-pill plan-pill-on" : "plan-pill"} onClick={() => { setGatewayTier("warning"); setGatewayPage(1); }}>Warning</button>
          <button type="button" className={gatewayTier === "bad" ? "plan-pill plan-pill-on" : "plan-pill"} onClick={() => { setGatewayTier("bad"); setGatewayPage(1); }}>Bad</button>
        </div>
        <Select
          label="Sort gateway activity"
          value={gatewaySortBy}
          onChange={v => setGatewaySortBy(v as "requests" | "shared" | "keys")}
          width={160}
          options={[
            { value: "requests", label: "Most requests" },
            { value: "shared", label: "Most shared IPs" },
            { value: "keys", label: "Most keys" },
          ]}
        />
      </div>

      <div className="model-table-wrap">
        {gatewayStatus === "loading" && <div className="table-empty"><Loader2 size={19} className="row-spinner"/><strong>Loading gateway activity…</strong><p>Reading the reputation ledger.</p></div>}
        {gatewayStatus === "error" && <div className="table-empty"><X size={19}/><strong>Could not load gateway activity</strong><p>{gatewayError}</p><button type="button" className="button button-outline compact-button" onClick={() => void loadGateway(1, gatewayTier, gatewaySearch)}>Retry</button></div>}
        {gatewayStatus === "ready" && (gatewayDisplayRows.length === 0
          ? <div className="table-empty"><Users size={19}/><strong>No accounts found</strong><p>Try a different tier filter or search.</p></div>
          : <table className="model-table">
              <thead><tr>
                <th style={{whiteSpace:"nowrap",minWidth:"100px"}}>ACCOUNT</th><th style={{whiteSpace:"nowrap"}}>PLAN</th><th style={{whiteSpace:"nowrap"}}>KEYS</th><th style={{whiteSpace:"nowrap"}}>DISTINCT IPS</th><th style={{whiteSpace:"nowrap"}}>SHARED IPS</th><th style={{whiteSpace:"nowrap"}}>REQUESTS</th><th style={{whiteSpace:"nowrap"}}>LAST IP</th><th style={{whiteSpace:"nowrap"}}>LAST SEEN</th><th style={{whiteSpace:"nowrap"}}>TIER</th><th style={{whiteSpace:"nowrap"}}>REASONS</th>
              </tr></thead>
              <tbody>{gatewayDisplayRows.map(u => <tr key={u.userId}>
                <td>
                  <strong>{u.email}</strong>
                  <small className="cell-sub">{u.signupIp ?? "—"}</small>
                </td>
                <td><span className="plan-tag">{u.plan || "—"}</span></td>
                <td className="cell-num">{u.apiKeyCount}</td>
                <td className="cell-num">
                  {u.distinctIpCount > 0
                    ? <button className="risk-ip-count" type="button" onClick={() => setGatewayIpPopup({ email: u.email, title: "Distinct IPs", ips: u.allIps })}>{u.distinctIpCount}</button>
                    : <span className="cell-muted">—</span>}
                </td>
                <td className="cell-num">
                  {u.sharedIpCount > 0
                    ? <button className="risk-ip-count risk-ip-shared" type="button" onClick={() => setGatewayIpPopup({ email: u.email, title: "Shared IPs", ips: u.allIps.slice(0, u.sharedIpCount) })}>{u.sharedIpCount}</button>
                    : <span className="cell-muted">0</span>}
                </td>
                <td className="cell-num">{formatCount(u.requestCount)}</td>
                <td className="cell-muted">{u.lastIp ?? "—"}</td>
                <td className="cell-muted">{u.lastSeenAt ? relativeAge(u.lastSeenAt) : "—"}</td>
                <td><span className={tierBadgeClass(u.reputationTier)}>{u.reputationTier}</span></td>
                <td style={{textAlign:"center"}}>
                  {u.reasons.length > 0
                    ? <button className="risk-icon-btn" type="button" title={`${u.reasons.length} reason(s)`} onClick={() => setGatewayReasonPopup({ email: u.email, reasons: u.reasons })}>
                        <AlertTriangle size={15}/>
                      </button>
                    : <span className="cell-muted">—</span>}
                </td>
              </tr>)}</tbody>
            </table>)}
      </div>

      {gatewayStatus === "ready" && (
        <Pager
          page={gatewayPage}
          perPage={gatewayPager.perPage}
          total={gatewayPager.total}
          totalPages={gatewayPager.totalPages}
          onPage={pageNo => { setGatewayPage(pageNo); void loadGateway(pageNo, gatewayTier, gatewaySearch); }}
          busy={false}
        />
      )}
    </section>

    {/* Signup assessments, gateway usage reputation and the evidence ledger are one
        question asked at three moments, so they share one numbered section with tabs
        rather than three stacked cards. The old per-feature components and their
        endpoints still exist; they are simply not rendered twice on this page. */}
    <AdminRiskIntelligenceSection />

    {/* Flagged accounts — accounts flagged at signup or manually. Unflagging
        restores their free-token roll. */}
    <section className="console-section">
      <div className="section-title-row">
        <div><span className="section-index">05</span><div><h2>Flagged accounts</h2><p>Accounts flagged at signup or manually. Unflag to restore their free-token roll.</p></div></div>
        <button className="button button-outline compact-button" type="button" onClick={() => void loadFlagged(flaggedPage, flaggedSearch)} disabled={flaggedStatus === "loading"}><RefreshCw size={15}/> Refresh</button>
      </div>

      <div className="users-toolbar">
        <label className="search-field">
          <Search size={14}/>
          <input
            value={flaggedSearch}
            onChange={e => setFlaggedSearch(e.target.value)}
            placeholder="Search email…"
            aria-label="Search flagged accounts"
          />
        </label>
      </div>

      {flaggedNotice && <p className={flaggedNotice.kind === "ok" ? "voucher-message voucher-ok" : "voucher-message voucher-error"} role="status">
        {flaggedNotice.kind === "ok" ? <Check size={14}/> : <X size={14}/>}{flaggedNotice.text}
      </p>}

      <div className="model-table-wrap">
        {flaggedStatus === "loading" && <div className="table-empty"><Loader2 size={19} className="row-spinner"/><strong>Loading flagged accounts…</strong></div>}
        {flaggedStatus === "error" && <div className="table-empty"><X size={19}/><strong>Could not load flagged accounts</strong><button type="button" className="button button-outline compact-button" onClick={() => void loadFlagged(1, flaggedSearch)}>Retry</button></div>}
        {flaggedStatus === "ready" && (flaggedUsers.length === 0
          ? <div className="table-empty"><Flag size={19}/><strong>No flagged accounts</strong><p>All accounts are in good standing.</p></div>
          : <table className="model-table">
              <thead><tr>
                <th style={{whiteSpace:"nowrap",minWidth:"100px"}}>ACCOUNT</th><th style={{whiteSpace:"nowrap"}}>PLAN</th><th style={{whiteSpace:"nowrap"}}>FLAG SOURCE</th><th style={{whiteSpace:"nowrap"}}>REASON</th><th style={{whiteSpace:"nowrap"}}>FREE TOKENS</th><th style={{whiteSpace:"nowrap"}}>PENALTY</th><th style={{whiteSpace:"nowrap"}}>ACTION</th>
              </tr></thead>
              <tbody>{flaggedUsers.map(u => <tr key={u.userId}>
                <td><strong>{u.email}</strong></td>
                <td><span className="plan-tag">{u.plan ?? "—"}</span></td>
                <td className="cell-muted">{u.flagSource ?? "—"}</td>
                <td style={{textAlign:"center"}}>
                  {u.reason
                    ? <button className="risk-icon-btn" type="button" title="View reason" onClick={() => setFlaggedReasonPopup({ email: u.email, reason: u.reason ?? "" })}>
                        <AlertTriangle size={15}/>
                      </button>
                    : <span className="cell-muted">—</span>}
                </td>
                <td className="cell-num">
                  <span style={u.freeTokensUsed >= 19_000_000 ? { color: "var(--danger, #c0392b)", fontWeight: 600 } : undefined}>
                    {formatFreeTokens(u.freeTokensUsed)}
                  </span>
                </td>
                <td><span className={`outcome-pill ${u.penaltyStatus === "active" ? "outcome-error" : "outcome-ok"}`}>{u.penaltyStatus ?? "—"}</span></td>
                <td>
                  <button
                    className="row-action"
                    type="button"
                    title="Unflag this account"
                    aria-label={`Unflag ${u.email}`}
                    onClick={() => void unflagUser(u)}
                    disabled={flaggedBusyId === u.userId}
                  >
                    {flaggedBusyId === u.userId ? <Loader2 size={14} className="row-spinner"/> : <Undo2 size={14}/>}
                  </button>
                </td>
              </tr>)}</tbody>
            </table>)}
      </div>

      {flaggedStatus === "ready" && (
        <Pager
          page={flaggedPage}
          perPage={flaggedPager.perPage}
          total={flaggedPager.total}
          totalPages={flaggedPager.totalPages}
          onPage={pageNo => { setFlaggedPage(pageNo); void loadFlagged(pageNo, flaggedSearch); }}
          busy={false}
        />
      )}
    </section>

    <section className="console-section">
      <div className="section-title-row"><div><span className="section-index">06</span><div><h2>Operator rules</h2><p>What this page will and will not do.</p></div></div><ShieldCheck size={16}/></div>
      <ul className="rules-list">
        <li>You cannot change your own plan — that would let the last operator lock itself out irrecoverably.</li>
        <li>You cannot delete your own account, for the same reason.</li>
        <li>Credits are adjusted as signed amounts and floored at zero, so a deduction never creates debt.</li>
        <li>Every change writes an entry to <code>admin_audit</code> with who did it and what changed.</li>
      </ul>
    </section>

    {/*
      One dialog at a time, keyed off `dialog.kind`. Each renders the account it was opened
      for, so the operator never has to match the dialog back to a row by memory.
    */}
    <Modal
      open={dialog?.kind === "credits"}
      title="Adjust credits"
      subtitle="Applied as a signed amount. The balance is floored at zero, so a deduction can never create debt."
      busy={busyId !== null}
      onClose={() => setDialog(null)}
      footer={<>
        <button className="button button-outline compact-button" type="button" onClick={() => setDialog(null)} disabled={busyId !== null}>Cancel</button>
        <button
          className="button button-ink compact-button"
          type="button"
          disabled={busyId !== null || !isValidDelta(creditDraft)}
          onClick={() => { if (dialog?.kind === "credits") void adjustCredits(dialog.row, Number(creditDraft)); }}
        >
          {busyId !== null ? <><Loader2 size={13} className="row-spinner"/> Applying…</> : "Apply"}
        </button>
      </>}
    >
      {dialog?.kind === "credits" && <>
        <div className="modal-subject">
          <strong>{dialog.row.email}</strong>
          <small>Current balance <span className="modal-balance">{formatCredits(dialog.row.credits)}</span></small>
        </div>
        <label className="modal-field">
          <span>SIGNED AMOUNT</span>
          <div className="modal-input">
            <Coins size={15}/>
            <input
              value={creditDraft}
              onChange={e => setCreditDraft(e.target.value.replace(/[^0-9-]/g, ""))}
              placeholder="e.g. 500 or -200"
              inputMode="numeric"
              aria-label="Credit adjustment"
            />
          </div>
        </label>
        <div className="modal-quick">
          {[100, 500, 1000].map(v => <button key={v} type="button" onClick={() => setCreditDraft(String(v))}>+{v}</button>)}
          {[-100, -500].map(v => <button key={v} type="button" onClick={() => setCreditDraft(String(v))}>{v}</button>)}
        </div>
        <p className="modal-hint">{deltaPreview(creditDraft, dialog.row.credits)}</p>
      </>}
    </Modal>

    <Modal
      open={dialog?.kind === "plan"}
      title="Change plan"
      subtitle="Plan decides which models this account may call."
      busy={busyId !== null}
      onClose={() => setDialog(null)}
      footer={<>
        <button className="button button-outline compact-button" type="button" onClick={() => setDialog(null)} disabled={busyId !== null}>Cancel</button>
        <button
          className="button button-ink compact-button"
          type="button"
          disabled={busyId !== null}
          onClick={() => { if (dialog?.kind === "plan") void changePlan(dialog.row, dialog.plan); }}
        >
          {busyId !== null ? <><Loader2 size={13} className="row-spinner"/> Saving…</> : `Set ${dialog?.kind === "plan" ? dialog.plan : ""}`}
        </button>
      </>}
    >
      {dialog?.kind === "plan" && <>
        <div className="modal-subject">
          <strong>{dialog.row.email}</strong>
          <small>Plan <span className="modal-balance">{dialog.row.plan}</span> → <span className="modal-balance">{dialog.plan}</span></small>
        </div>
        <div className="modal-warning"><AlertTriangle size={15}/> {dialog.plan === "SUPERUSER"
          ? "SUPERUSER grants full administrative access to this console, including every other account."
          : "If this is the last SUPERUSER, the console loses its administrator."}</div>
      </>}
    </Modal>

    <Modal
      open={dialog?.kind === "revokeKey"}
      tone="danger"
      title="Revoke API key"
      subtitle="The current key stops working immediately. A new key is issued and shown here once — the user must update their clients."
      busy={busyId !== null}
      onClose={() => setDialog(null)}
      footer={<>
        <button className="button button-outline compact-button" type="button" onClick={() => setDialog(null)} disabled={busyId !== null}>Cancel</button>
        <button
          className="button button-ink compact-button"
          type="button"
          disabled={busyId !== null}
          onClick={() => { if (dialog?.kind === "revokeKey") void revokeKey(dialog.row); }}
        >
          {busyId !== null ? <><Loader2 size={13} className="row-spinner"/> Revoking…</> : "Revoke & rotate"}
        </button>
      </>}
    >
      {dialog?.kind === "revokeKey" && <>
        <div className="modal-subject">
          <strong>{dialog.row.email}</strong>
          <small>{dialog.row.keyCount} key(s) on file</small>
        </div>
        {revokedKey ? <>
          <div className="modal-warning"><Check size={15}/> Old key revoked. Share this new key with the user — it will not be shown again.</div>
          <code className="modal-new-key">{revokedKey}</code>
        </> : <>
          <div className="modal-warning"><AlertTriangle size={15}/>
            <span>The user&apos;s current API key will be invalidated instantly. Any scripts or clients using it will get <strong>401</strong> until they switch to the new key. Useful for stopping spam from a single account without a full ban.</span>
          </div>
        </>}
      </>}
    </Modal>

    <Modal
      open={dialog?.kind === "delete"}
      tone="danger"
      title="Delete account"
      subtitle="This cannot be undone."
      busy={busyId !== null}
      onClose={() => setDialog(null)}
      footer={<>
        <button className="button button-outline compact-button" type="button" onClick={() => setDialog(null)} disabled={busyId !== null}>Cancel</button>
        <button
          className="button button-ink compact-button"
          type="button"
          disabled={busyId !== null}
          onClick={() => { if (dialog?.kind === "delete") void remove(dialog.row); }}
        >
          {busyId !== null ? <><Loader2 size={13} className="row-spinner"/> Deleting…</> : "Delete permanently"}
        </button>
      </>}
    >
      {dialog?.kind === "delete" && <>
        <div className="modal-subject">
          <strong>{dialog.row.email}</strong>
          <small>{dialog.row.plan} · joined {shortDate(dialog.row.createdAt)}</small>
        </div>
        <div className="modal-danger-note"><AlertTriangle size={15}/>
          <span>Deleting also removes, permanently: <strong>{dialog.row.keyCount}</strong> gateway key(s) and everything in this account&apos;s usage history.</span>
        </div>
      </>}
    </Modal>

    <Modal
      open={gatewayReasonPopup !== null}
      title={gatewayReasonPopup ? `Reputation reasons — ${gatewayReasonPopup.email}` : "Reputation reasons"}
      onClose={() => setGatewayReasonPopup(null)}
      footer={<button className="button button-ink compact-button" type="button" onClick={() => setGatewayReasonPopup(null)}>Close</button>}
    >
      {gatewayReasonPopup && <div className="risk-reason-popup">
        {gatewayReasonPopup.reasons.length === 0
          ? <p className="modal-note">No specific reasons recorded — tier based on aggregate score.</p>
          : gatewayReasonPopup.reasons.map((reason, i) => <div key={i} className="risk-reason-popup-item">
            <div className="risk-reason-popup-reason">{reason}</div>
          </div>)}
      </div>}
    </Modal>

    <Modal
      open={gatewayIpPopup !== null}
      title={gatewayIpPopup ? `${gatewayIpPopup.title} — ${gatewayIpPopup.email}` : "IPs"}
      onClose={() => setGatewayIpPopup(null)}
      footer={<button className="button button-ink compact-button" type="button" onClick={() => setGatewayIpPopup(null)}>Close</button>}
    >
      {gatewayIpPopup && <div className="risk-reason-popup">
        {gatewayIpPopup.ips.length === 0
          ? <p className="modal-note">No IPs recorded.</p>
          : gatewayIpPopup.ips.map((ip, i) => <div key={i} className="risk-reason-popup-item">
            <code style={{font:"600 13px/1.4 monospace",color:"var(--ink)"}}>{ip}</code>
          </div>)}
      </div>}
    </Modal>

    <Modal
      open={flaggedReasonPopup !== null}
      title={flaggedReasonPopup ? `Flag reason — ${flaggedReasonPopup.email}` : "Flag reason"}
      onClose={() => setFlaggedReasonPopup(null)}
      footer={<button className="button button-ink compact-button" type="button" onClick={() => setFlaggedReasonPopup(null)}>Close</button>}
    >
      {flaggedReasonPopup && <div className="risk-reason-popup">
        <div className="risk-reason-popup-item">
          <div className="risk-reason-popup-reason">{flaggedReasonPopup.reason}</div>
        </div>
      </div>}
    </Modal>
  </div>;
}
