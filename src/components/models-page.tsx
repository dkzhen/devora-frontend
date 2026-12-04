"use client";

import { LandingNav } from "@/components/landing-nav";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowDownToLine, ArrowUpFromLine, AudioLines, Brain, Eye, Gauge, Key, Layers, Loader2, Ruler, Search, Shield, ShieldCheck, ShieldQuestion, Wrench, X, Zap } from "lucide-react";
import { Brand, PrimaryLink } from "@/components/brand";
import { PublicFooter } from "@/components/public-footer";
import { ProviderMark } from "@/components/provider-mark";
import { PlanMark } from "@/components/plan-mark";
import { PriceTag, pct, showPct } from "@/components/price-tag";
import { Select } from "@/components/select";
import { formatContext } from "@/lib/tokens";

/* The public catalogue page.

   Split from the landing sections on purpose. The landing page shows a highlight — three
   models and a link — because a table of forty rows reads as an inventory dump and buries
   the fact that a model is cheap. This page is where someone who already wants the detail
   goes: every model, provider marks, search, filters and sort. */

/* shared types */

type PublicModel = {
  id: string;
  name: string;
  provider: string | null;
  contextLength: number | null;
  maxOutputTokens: number | null;
  accessPlans: string[];
  free: boolean;
  capabilities: { vision: boolean; reasoning: boolean; tools: boolean; streaming: boolean };
  pricing: { unit: string; input: string; output: string; originalInput: string | null; originalOutput: string | null };
  health: { total: number; errors: number; status: "healthy" | "error" } | null;
  /**
   * How far the price/spec figures can be trusted. `official` = read off the vendor's own
   * page, `trusted` = a credible third party, `unknown` = not checked. The catalogue is
   * maintained by hand, so this is stated rather than implied.
   */
  source: ModelSource;
};

type ModelSource = "official" | "trusted" | "unknown";

/** Icon, wording and colour for each provenance label. One source of truth for the card. */
const SOURCE_LABEL: Record<ModelSource, { text: string; Icon: typeof Shield; hint: string }> = {
  official: {
    text: "Verified",
    Icon: ShieldCheck,
    hint: "Pricing and specs read from the model vendor's own documentation.",
  },
  trusted: {
    text: "Trusted",
    Icon: Shield,
    hint: "Pricing and specs from a credible third party, not the vendor's own page.",
  },
  unknown: {
    text: "Unverified",
    Icon: ShieldQuestion,
    hint: "Where these figures came from has not been recorded. Double-check before relying on them.",
  },
};

/** One fetch of the public catalogue, shared by both the highlight and the full table. */
function useCatalogue() {
  const [models, setModels] = useState<PublicModel[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  const load = useCallback(async () => {
    try {
      const res = await fetch("/backend/api/v1/models", { cache: "no-store" });
      if (!res.ok) { setStatus("error"); return; }
      const data = await res.json() as { data?: PublicModel[] };
      setModels(Array.isArray(data.data) ? data.data : []);
      setStatus("ready");
    } catch {
      setStatus("error");
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  return { models, status, reload: load };
}

/**
 * Whether a price should read as "free" rather than as a number.
 *
 * Two different things produce a zero: a model priced at 0 in the catalogue, and a model an
 * event is giving away. To a reader they are the same offer, so the card says the same word.
 * Printing "0 / 1M" for a free model looked like missing data, not like a gift.
 */
function isFreePrice(m: PublicModel, value: string): boolean {
  return m.free || Number(value) === 0;
}

const HEALTH_SEGS_MAX = 24;
/** Width budget for the whole bottom-right cluster, in px. */
const HEALTH_ROW_BUDGET = 190;
/** One plan tile: 26px wide plus a 5px gap. */
const PLAN_TILE_STEP = 31;

/**
 * How many health segments fit once the plan tiles have taken their share.
 *
 * The bar used to be a fixed 24 segments with the tiles drawn on top of its tail, which hid
 * whatever health the covered end carried — on a two-plan model that was a third of the bar.
 * Sizing the bar to the space actually left means nothing is hidden, and the cluster keeps
 * the same overall width whether the model grants one plan or three.
 *
 * A segment is 6px with a 2px gap, so each costs 8px after the first.
 */
function healthSegmentCount(planCount: number): number {
  const tiles = planCount > 0 ? planCount * PLAN_TILE_STEP : 0;
  const barWidth = Math.max(56, HEALTH_ROW_BUDGET - tiles);
  return Math.max(7, Math.min(HEALTH_SEGS_MAX, Math.floor((barWidth + 2) / 8)));
}

function capabilityChips(m: PublicModel): string[] {
  const out: string[] = [];
  if (m.capabilities.vision) out.push("vision");
  if (m.capabilities.reasoning) out.push("reasoning");
  if (m.capabilities.tools) out.push("tools");
  if (m.capabilities.streaming) out.push("streaming");
  return out;
}

/* ================================================================== public /models page */

type SortKey = "price" | "context" | "name";

export function ModelsPage() {
  const { models, status, reload } = useCatalogue();
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState<string>("all");
  const [sort, setSort] = useState<SortKey>("price");

  // Providers present in the catalogue, for the filter row. Derived rather than hardcoded so
  // a new provider appears the moment a model using it is published.
  const providers = useMemo(() => {
    const seen = new Set<string>();
    for (const m of models) if (m.provider) seen.add(m.provider);
    return [...seen].sort();
  }, [models]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = models.filter(m => {
      if (provider !== "all" && m.provider !== provider) return false;
      if (!q) return true;
      // Search across every field a visitor might know the model by, including the id — people
      // often paste the id from a config file rather than typing the display name.
      return [m.name, m.id, m.provider ?? "", ...capabilityChips(m)].join(" ").toLowerCase().includes(q);
    });
    const sorted = [...filtered];
    if (sort === "price") sorted.sort((a, b) => {
        const aFree = a.free || (Number(a.pricing.input) === 0 && Number(a.pricing.output) === 0);
        const bFree = b.free || (Number(b.pricing.input) === 0 && Number(b.pricing.output) === 0);
        if (aFree !== bFree) return aFree ? -1 : 1;
        return Number(a.pricing.input) - Number(b.pricing.input);
      });
    else if (sort === "context") sorted.sort((a, b) => (b.contextLength ?? 0) - (a.contextLength ?? 0));
    else sorted.sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
    return sorted;
  }, [models, query, provider, sort]);

  return <main className="landing events-landing">
    <LandingNav/>

    <section className="mp-head">
      <div className="section-tag"><Layers size={13}/> CATALOGUE</div>
      <h1>Models</h1>
      <p>Everything the workspace serves, with live prices. One key, one balance, no minimum spend.</p>
    </section>

    <section className="mp-body">
      {/* Stated before the catalogue, not after it: a visitor comparing prices should know
          how much of each row is first-party before reading a single number. The sentence stays
          plain prose and the three shields get their own list underneath — inline chips inside
          a paragraph read as decoration and break the sentence apart. */}
      <div className="mp-disclaimer" role="note">
        <ShieldQuestion size={18}/>
        <div className="mp-disclaimer-body">
          <p>
            <strong>Not every model here is priced from the vendor&apos;s own page.</strong>{" "}
            Each card carries a shield beside its provider logo saying where its price and
            specs came from, so an unchecked figure never looks confirmed.
          </p>
          <ul className="mp-legend-list">
            <li>
              <ShieldCheck size={14} className="mp-source-official"/>
              <span><strong>Verified</strong> — read from the vendor&apos;s documentation</span>
            </li>
            <li>
              <Shield size={14} className="mp-source-trusted"/>
              <span><strong>Trusted</strong> — a credible third party</span>
            </li>
            <li>
              <ShieldQuestion size={14} className="mp-source-unknown"/>
              <span><strong>Unverified</strong> — not checked yet</span>
            </li>
          </ul>
          <p className="mp-disclaimer-foot">
            Hover any shield for the detail. Confirm a price with the provider before relying on it.
          </p>
        </div>
      </div>

      {/* Toolbar: search is the primary control, so it gets the width; the two selects sit
          beside it and stack under it on a phone. */}
      <div className="mp-toolbar">
        <label className="mp-search">
          <Search size={16}/>
          <input
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search models, providers, capabilities…"
            aria-label="Search models"
          />
          {query && <button type="button" className="mp-search-clear" onClick={() => setQuery("")} aria-label="Clear search"><X size={14}/></button>}
        </label>
        {/* Provider is a dropdown, not a row of chips. Chips do not survive a catalogue with
            twenty providers — the row wraps to two lines and pushes the list off-screen. A
            select stays one control however many options it holds. Sort stays visible as
            buttons because it is three fixed choices and the current one should be readable
            without opening anything. */}
        <div className="mp-filters">
          <div className="mp-group">
            <span className="mp-group-label">Provider</span>
            <Select
              label="Filter by provider"
              value={provider}
              onChange={setProvider}
              width={168}
              options={[{ value: "all", label: `All providers (${models.length})` },
                        ...providers.map(p => ({ value: p, label: `${p} (${models.filter(m => m.provider === p).length})` }))]}
            />
          </div>
          <div className="mp-group" role="group" aria-label="Sort order">
            <span className="mp-group-label">Sort</span>
            <div className="mp-sorts">
              {([["price", "Cheapest"], ["context", "Largest"], ["name", "A–Z"]] as [SortKey, string][]).map(([k, label]) =>
                <button key={k} type="button" className={sort === k ? "mp-sort mp-sort-on" : "mp-sort"} onClick={() => setSort(k)}>{label}</button>)}
            </div>
          </div>
        </div>
      </div>

      <div className="mp-count">
        {status === "ready" && <><strong>{visible.length}</strong> of {models.length} model{models.length === 1 ? "" : "s"}{query && <> matching “{query}”</>}</>}
      </div>

      {status === "loading" && <div className="land-pricing-state"><Loader2 size={20} className="row-spinner"/><strong>Loading the catalogue…</strong></div>}
      {status === "error" && <div className="land-pricing-state"><Zap size={20}/><strong>Could not load the catalogue</strong><button className="button button-outline compact-button" type="button" onClick={() => void reload()}>Try again</button></div>}
      {status === "ready" && visible.length === 0 && <div className="land-pricing-state">
        <Gauge size={20}/><strong>Nothing matches</strong>
        <p>{models.length === 0 ? "No models are published yet." : "Try a different word, or clear the filters."}</p>
      </div>}

      {status === "ready" && visible.length > 0 && <div className="mp-list">
        {visible.map(m => {
          // Two prices, one promotion. `saving` is the larger of the two discounts, so the badge
          // says "up to" rather than naming a figure that is only true on one of the lines.
          const di = pct(m.pricing.originalInput, m.pricing.input);
          const dou = pct(m.pricing.originalOutput, m.pricing.output);
          // Plans beyond the default every model grants. Empty means the model is open to all, in
          // which case there is no restriction to report.
          const restricted = m.accessPlans.filter(p => p !== "STANDARD");
          const both = [di, dou].filter((v): v is number => v !== null);
          const saving = both.length === 0 ? null : Math.max(...both);
          return <article key={m.id} className={m.free ? "mp-item mp-item-free" : "mp-item"}>
          {/* Identity first: the provider mark, the name, and the id a caller copies into a
              config. Everything after this block is a property of those three. */}
          <div className="mp-item-head">
            {/* Provenance rides on the provider mark as a corner badge: the logo is a fixed
                30px square, so the glyph can never be pushed onto a second line by a long
                model name — which is exactly what happened when it sat after the name. */}
            <span className="mp-provider-wrap">
              {m.provider ? <ProviderMark provider={m.provider} size={30}/> : <span className="provider-fallback" style={{ width: 30, height: 30 }}>?</span>}
              {(() => {
                const key: ModelSource = m.source in SOURCE_LABEL ? m.source : "unknown";
                const label = SOURCE_LABEL[key];
                const Icon = label.Icon;
                return (
                  <span
                    className={`mp-source-mark mp-source-${key}`}
                    title={`${label.text} — ${label.hint}`}
                    aria-label={`Source: ${label.text}`}
                  >
                    <Icon size={16}/>
                  </span>
                );
              })()}
            </span>
            <div className="mp-item-id">
              <strong>{m.name || m.id}</strong>
              <code>{m.id}</code>
            </div>
            <div className="mp-item-badges">
              {/* Top-right, text only. A discount is a standing property of the model, so it sits
                  with the other labels rather than floating on the card — and no box, because a
                  boxed badge competes with the price for the same glance, and the price sells.
                  The figure is the larger of the two sides; a "up to" was tried and dropped, since
                  a range on a label this small is more words than the label can carry. */}
              {!m.free && saving !== null && <b className="mp-off">{showPct(saving)}</b>}
              {m.free && <b className="land-free-pill">EVENT</b>}
            </div>
          </div>

          {/* The numbers, each with the icon that says what it is — a label would repeat the
              word already implied and cost a line on every row.
              A free model is an *event*, not a zero price, so the catalogue price stays
              visible struck through beside the word "free" — it shows what the model costs
              once the event ends, and reads as a saving rather than as missing data. */}
          <dl className="mp-item-facts">
            <div>
              <dt><ArrowDownToLine size={13}/> Input</dt>
              <dd><PriceTag price={{ value: m.pricing.input, original: m.pricing.originalInput, free: isFreePrice(m, m.pricing.input) }}/></dd>
            </div>
            <div>
              <dt><ArrowUpFromLine size={13}/> Output</dt>
              <dd><PriceTag price={{ value: m.pricing.output, original: m.pricing.originalOutput, free: isFreePrice(m, m.pricing.output) }}/></dd>
            </div>
            <div>
              <dt><Ruler size={13}/> Context</dt>
              <dd>{m.contextLength ? <>{formatContext(m.contextLength)}<small>tokens</small></> : "—"}</dd>
            </div>
            <div>
              <dt><ArrowDownToLine size={13}/> Output</dt>
              <dd>{m.maxOutputTokens ? <>{formatContext(m.maxOutputTokens)}<small>tokens</small></> : "—"}</dd>
            </div>

            {/* Capabilities take the third slot when the model is open to every plan, and the
                fourth when it is not — so the row of facts is filled either way and nothing is
                ever left dangling at the end of it. */}
            {restricted.length === 0 && capabilityChips(m).length > 0 && <div className="mp-facts-wide">
              <dt>Capabilities</dt>
              <dd>
                <span className="mp-caps-row">
                  {m.capabilities.vision && <span className="mp-cap" role="img" aria-label="Vision" title="Vision"><Eye size={12}/></span>}
                  {m.capabilities.reasoning && <span className="mp-cap" role="img" aria-label="Reasoning" title="Reasoning"><Brain size={12}/></span>}
                  {m.capabilities.tools && <span className="mp-cap" role="img" aria-label="Tools" title="Tools"><Wrench size={12}/></span>}
                  {m.capabilities.streaming && <span className="mp-cap" role="img" aria-label="Streaming" title="Streaming"><AudioLines size={12}/></span>}
                </span>
              </dd>
            </div>}

            {/* Access is its own fact, so it sits in the grid rather than on a row beneath it.
                Without this the facts row held two prices and a context figure, and the pair that
                answers "what can it do / who can use it" hung underneath, unrelated to them. */}

            {restricted.length > 0 && capabilityChips(m).length > 0 && <div className="mp-facts-wide">
              <dt>Capabilities</dt>
              <dd>
                <span className="mp-caps-row">
                  {m.capabilities.vision && <span className="mp-cap" role="img" aria-label="Vision" title="Vision"><Eye size={12}/></span>}
                  {m.capabilities.reasoning && <span className="mp-cap" role="img" aria-label="Reasoning" title="Reasoning"><Brain size={12}/></span>}
                  {m.capabilities.tools && <span className="mp-cap" role="img" aria-label="Tools" title="Tools"><Wrench size={12}/></span>}
                  {m.capabilities.streaming && <span className="mp-cap" role="img" aria-label="Streaming" title="Streaming"><AudioLines size={12}/></span>}
                </span>
              </dd>
            </div>}

            {/* Health status: right-aligned, same row as capabilities.
                Always rendered — bar + label for every card.
                Green = healthy, orange = errors, gray = no traffic. */}
            <span className="mp-health">
              {(() => {
                // Segments are derived from how many plan tiles follow, so the bar shortens
                // instead of being covered. One number, used for both the length and the
                // error share, so the two can never disagree.
                const segs = healthSegmentCount(m.accessPlans.length);
                const errorSegs = m.health
                  ? Math.round((m.health.errors / m.health.total) * segs)
                  : 0;
                return <span className="mp-health-segs">
                  {Array.from({ length: segs }, (_, i) => {
                    if (!m.health) return <span key={i} style={{ background: "#d8d1c5" }} />;
                    return <span key={i} style={{ background: i < errorSegs ? "#FE9A00" : "#00BC7D" }} />;
                  })}
                </span>;
              })()}
              {/* Which plans may call this model, in the same flow immediately after the bar.
                  Because the bar's length already accounts for these tiles, they sit beside it
                  rather than on top of it — no segment is ever hidden behind an icon. */}
              {m.accessPlans.length > 0 && <span className="mp-plan-marks" aria-label={`Available on ${m.accessPlans.join(", ")}`}>
                {m.accessPlans.map(plan => <PlanMark key={plan} plan={plan} size={15}/>)}
              </span>}
            </span>
          </dl>
        </article>;
        })}
      </div>}

      <p className="mp-note">
        Credits per 1M tokens, read live from the catalogue. An <b>EVENT</b> badge means
        the model is free to call until the event ends.
      </p>
    </section>

    <PublicFooter/>
  </main>;
}
