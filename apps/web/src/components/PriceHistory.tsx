import { trackActivity, useActivityView } from '../activity.ts';
import { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { priceHistoryDay, type ListingHistory, type Offer, type PricePoint, type StoreId } from '@upgradezin/shared';
import { brl } from '../format.ts';
import { storeName } from '../stores.ts';

/**
 * Histórico por loja, com o preço à vista e o desconto quando havia cupom. A linha liga os registros de dias consecutivos.
 * Trecho tracejado indica sem estoque. "Ver tabela" lista os registros.
 */

const DAY = 86_400_000;
const RANGES = [
  { id: '30', label: '30 Dias', days: 30 },
  { id: '90', label: '90 Dias', days: 90 },
  { id: 'all', label: 'Tudo', days: Infinity },
] as const;
type RangeId = (typeof RANGES)[number]['id'];

/** Cor fixa por loja no gráfico (index.css, .viz). */
const SERIES_VAR: Record<StoreId, string> = { s1: 'var(--viz-s1)', s2: 'var(--viz-s2)', s3: 'var(--viz-s3)' };

/** O resumo da tela usa os últimos preços vistos em até dois dias. */
const GONE_AFTER = 2 * DAY;

interface Series {
  store: StoreId;
  sku: string;
  /** Trechos [início, fim) com preço e estoque. */
  steps: (PricePoint & { from: number; to: number; price: number })[];
}

export function toSeries(h: ListingHistory): Series | null {
  if (!h.points.length) return null;
  const last = h.points.at(-1)!;
  const points = h.lastSeenAt && Date.parse(h.lastSeenAt) > Date.parse(last.at) ? [...h.points, { ...last, at: h.lastSeenAt }] : h.points;
  const steps = points.map((p, i) => {
    const from = Date.parse(p.at);
    const next = i + 1 < points.length ? Date.parse(points[i + 1]!.at) : from;
    const to = priceHistoryDay(next) - priceHistoryDay(from) <= 1 ? next : from;
    return { ...p, from, to, price: p.effectiveCash };
  });
  return { store: h.store, sku: h.sku, steps };
}

const valueAt = (s: Series, t: number) => s.steps.findLast((x) => t >= x.from && t <= x.to);

const day = (t: number) => new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' });
const dayFull = (t: number) => new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Sao_Paulo' });

const time = (at: string) => new Date(at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });

/** Histórico em janela (botão do card da busca). */
export function PriceHistory({ title, offers, onClose }: { title: string; offers: Offer[]; onClose: () => void }) {
  useActivityView({ screen: 'prices', product: offers[0]?.productKey });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 backdrop-blur-[2px] sm:items-center sm:p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-label="Histórico de preço"
        className="viz max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-t-2xl bg-white p-4 shadow-xl sm:rounded-2xl sm:p-6 dark:bg-zinc-900"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold">Histórico de preço</h2>
            <p className="line-clamp-1 text-sm text-zinc-500" title={title}>
              {title}
            </p>
          </div>
          <button onClick={onClose} title="Fechar" className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800">
            <X className="h-5 w-5" />
          </button>
        </div>

        <PriceHistoryBody offers={offers} />
      </div>
    </div>
  );
}

/** Resumo, gráfico e tabela do histórico (na janela ou dentro da página do produto). */
export function PriceHistoryBody({ offers }: { offers: Offer[] }) {
  const [data, setData] = useState<ListingHistory[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [range, setRange] = useState<RangeId>('90');
  const [table, setTable] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const items = offers.map((o) => `${o.store}:${o.storeSku}`).join(',');
    setFailed(false);
    fetch(`/api/prices/history?items=${encodeURIComponent(items)}`, { signal: controller.signal, cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<ListingHistory[]>) : Promise.reject(new Error(String(r.status)))))
      .then((data) => { if (!controller.signal.aborted) setData(data); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [offers]);

  const now = useMemo(() => Date.now(), [data]);
  const series = useMemo(() => (data ?? []).map(toSeries).filter((s): s is Series => !!s), [data]);
  const first = series.length ? Math.min(...series.map((s) => s.steps[0]!.from)) : now;
  const days = RANGES.find((r) => r.id === range)!.days;
  const x0 = Number.isFinite(days) ? Math.max(first, now - days * DAY) : first;

  // Resumo: preço agora (menor entre as lojas com estoque) e menor/maior do período escolhido.
  const inWindow = series.flatMap((s) => s.steps.filter((x) => x.to >= x0 && x.inStock).map((x) => ({ ...x, store: s.store })));
  const nowPrices = series.map((s) => ({ store: s.store, v: s.steps.at(-1)! })).filter((x) => x.v.inStock && x.v.from >= now - GONE_AFTER);
  const current = nowPrices.length ? nowPrices.reduce((a, b) => (b.v.price < a.v.price ? b : a)) : null;
  const low = inWindow.length ? inWindow.reduce((a, b) => (b.price < a.price ? b : a)) : null;
  const high = inWindow.length ? inWindow.reduce((a, b) => (b.price > a.price ? b : a)) : null;

  return (
    <div className="viz">
      {failed ? (
        <p className="py-10 text-center text-sm text-zinc-500">Não foi possível carregar o histórico agora.</p>
      ) : !data ? (
        <p className="py-10 text-center text-sm text-zinc-500">Carregando…</p>
      ) : !series.length ? (
        <p className="py-10 text-center text-sm text-zinc-500">
          Ainda sem histórico. Os preços passam a ser guardados quando este produto é coletado.
        </p>
      ) : (
        <>
          <div className="mb-4 grid grid-cols-3 gap-3 text-sm">
            <Stat label="Último preço" value={current ? brl(current.v.price) : '—'} sub={current ? `${storeName(current.store)}, ${day(current.v.from)}` : 'sem preço recente'} />
            <Stat label="Menor no período" value={low ? brl(low.price) : '—'} sub={low ? `${storeName(low.store)}, ${day(Math.max(low.from, x0))}` : ''} />
            <Stat label="Maior no período" value={high ? brl(high.price) : '—'} sub={high ? `${storeName(high.store)}, ${day(Math.max(high.from, x0))}` : ''} />
          </div>

          <div className="mb-3 flex flex-wrap items-center gap-2">
            {RANGES.map((r) => (
              <button
                key={r.id}
                onClick={() => {
                  if (range !== r.id) trackActivity({ screen: 'prices', action: 'priceRange', product: offers[0]?.productKey });
                  setRange(r.id);
                }}
                className={`rounded-full px-3 py-1 text-xs font-medium ${
                  range === r.id ? 'accent-control' : 'border border-transparent bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700'
                }`}
              >
                {r.label}
              </button>
            ))}
            <div className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-600 dark:text-zinc-300">
              {series.map((s) => (
                <span key={s.store + ':' + s.sku} className="flex items-center gap-1.5">
                  <span className="h-0.5 w-4 rounded" style={{ backgroundColor: SERIES_VAR[s.store] }} />
                  {storeName(s.store)}
                </span>
              ))}
            </div>
          </div>

          {table ? <HistoryTable data={data} /> : series.some((s) => s.steps.at(-1)!.to >= x0)
            ? <Chart series={series.filter((s) => s.steps.at(-1)!.to >= x0)} x0={x0} x1={now} />
            : <p className="py-10 text-center text-sm text-zinc-500">Nenhum preço registrado neste período.</p>}

          <div className="mt-3 flex items-center justify-between text-xs text-zinc-500">
            <span>À vista em linha contínua, com cupom em pontilhado. Tracejado indica falta de estoque. Espaços indicam dias sem registro. Primeiro registro em {dayFull(first)}.</span>
            <button onClick={() => {
              if (!table) trackActivity({ screen: 'prices', action: 'priceTable', product: offers[0]?.productKey });
              setTable(!table);
            }} className="font-medium text-accent-600 hover:underline dark:text-accent-400">
              {table ? 'Ver gráfico' : 'Ver tabela'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-xl bg-zinc-50 px-3 py-2 dark:bg-zinc-800/60">
      <div className="text-xs text-zinc-500">{label}</div>
      <div className="text-base font-bold tabular-nums sm:text-lg">{value}</div>
      <div className="truncate text-xs text-zinc-500">{sub}</div>
    </div>
  );
}

const H = 240;
const M = { top: 12, right: 76, bottom: 26, left: 64 };

function Chart({ series, x0, x1 }: { series: Series[]; x0: number; x1: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(640);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, e!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Faixa de preço do período (com o preço que já valia no começo), com folga em cima e embaixo.
  const visible = series.flatMap((s) => s.steps.filter((x) => x.to >= x0).flatMap((x) => [x.priceCash, x.price]));
  let lo = Math.min(...visible);
  let hi = Math.max(...visible);
  if (hi - lo < 1) {
    lo -= 10;
    hi += 10;
  }
  const pad = (hi - lo) * 0.12;
  lo = Math.max(0, lo - pad);
  hi += pad;
  const span = Math.max(x1 - x0, DAY);
  const iw = w - M.left - M.right;
  const ih = H - M.top - M.bottom;
  const X = (t: number) => M.left + ((Math.max(t, x0) - x0) / span) * iw;
  const Y = (v: number) => M.top + (1 - (v - lo) / (hi - lo)) * ih;

  const yTicks = niceTicks(lo, hi, 4);
  const nTicks = Math.min(5, Math.max(2, Math.round(span / DAY)));
  const xTicks = Array.from({ length: nTicks }, (_, i) => x0 + (span * i) / (nTicks - 1));

  // Rótulo no fim de cada linha (nome da loja), afastados para não se sobreporem.
  const ends = series
    .map((s) => {
      const last = s.steps[s.steps.length - 1]!;
      return { store: s.store, sku: s.sku, y: Y(last.priceCash), x: X(last.to) };
    })
    .sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i]!.y - ends[i - 1]!.y < 14) ends[i]!.y = ends[i - 1]!.y + 14;

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    if (px < M.left || px > M.left + iw) return setHover(null);
    setHover(x0 + ((px - M.left) / iw) * span);
  };
  const tip = hover !== null ? series.flatMap((s) => {
    const v = valueAt(s, hover);
    return v ? [{ store: s.store, sku: s.sku, v }] : [];
  }) : [];

  return (
    <div ref={ref} className="relative">
      <svg width={w} height={H} className="block touch-none select-none" onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
        {yTicks.map((v) => (
          <g key={v}>
            <line x1={M.left} x2={M.left + iw} y1={Y(v)} y2={Y(v)} stroke="var(--viz-grid)" />
            <text x={M.left - 8} y={Y(v)} dy="0.32em" textAnchor="end" fontSize={11} fill="var(--viz-axis)" className="tabular-nums">
              {brl(v).replace(',00', '')}
            </text>
          </g>
        ))}
        {xTicks.map((t, i) => (
          <text key={t} x={X(t)} y={H - 6} textAnchor={i === 0 ? 'start' : i === xTicks.length - 1 ? 'end' : 'middle'} fontSize={11} fill="var(--viz-axis)">
            {day(t)}
          </text>
        ))}

        {series.map((s) =>
          s.steps
            .filter((x) => x.to >= x0)
            .map((x, i, arr) => {
              const next = arr[i + 1];
              const color = SERIES_VAR[s.store];
              const segment = (price: number, nextPrice: number | undefined, dash?: string) => {
                if (x.from === x.to) {
                  return <circle cx={X(x.from)} cy={Y(price)} r={3} stroke={color} fill={x.inStock && !dash ? color : 'none'} />;
                }
                const d = `M${X(x.from)},${Y(price)}H${X(x.to)}${next?.from === x.to && nextPrice !== undefined ? `V${Y(nextPrice)}` : ''}`;
                return <path d={d} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" strokeDasharray={dash} />;
              };
              return <g key={s.store + ':' + s.sku + ':' + i}>
                {segment(x.priceCash, next?.priceCash, x.inStock ? undefined : '4 4')}
                {x.inStock && x.price < x.priceCash && segment(x.price, next?.inStock && next.price < next.priceCash ? next.price : undefined, '1 4')}
              </g>;
            }),
        )}

        {ends.map((e) => (
          <text key={e.store + ':' + e.sku} x={Math.min(e.x, M.left + iw) + 8} y={e.y} dy="0.32em" fontSize={11} fill="currentColor" className="text-zinc-600 dark:text-zinc-300">
            {storeName(e.store)}
          </text>
        ))}

        {hover !== null && (
          <g pointerEvents="none">
            <line x1={X(hover)} x2={X(hover)} y1={M.top} y2={M.top + ih} stroke="var(--viz-axis)" strokeDasharray="2 3" />
            {tip.map((t) => (
              <circle key={t.store + ':' + t.sku} cx={X(hover)} cy={Y(t.v.priceCash)} r={4.5} fill={SERIES_VAR[t.store]} stroke="var(--viz-surface)" strokeWidth={2} />
            ))}
          </g>
        )}
      </svg>

      {hover !== null && tip.length > 0 && (
        <div
          className="pointer-events-none absolute top-2 z-10 min-w-40 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs shadow-md dark:border-zinc-700 dark:bg-zinc-900"
          style={X(hover) > w / 2 ? { right: w - X(hover) + 12 } : { left: X(hover) + 12 }}
        >
          <div className="mb-1 font-semibold">{dayFull(hover)}</div>
          {[...tip]
            .sort((a, b) => a.v.price - b.v.price)
            .map((t) => (
              <div key={t.store + ':' + t.sku} className="mb-1">
                <div className="flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full" style={{ backgroundColor: SERIES_VAR[t.store] }} />
                  <span>{storeName(t.store)}</span>
                  <span className="ml-auto pl-3 font-semibold tabular-nums">{brl(t.v.priceCash)} à vista</span>
                </div>
                <div className="pl-4 text-zinc-500">
                  {day(t.v.from)} às {time(t.v.at)}
                  {!t.v.inStock && ' · Esgotado'}
                  {t.v.promo && ' · Promoção'}
                  {t.v.price < t.v.priceCash && <> · {brl(t.v.price)} com cupom {t.v.coupon?.code}</>}
                </div>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}

/** Ticks "redondos" (1, 2, 5 × 10ⁿ) dentro da faixa. */
function niceTicks(lo: number, hi: number, count: number): number[] {
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(v);
  return out;
}

function HistoryTable({ data }: { data: ListingHistory[] }) {
  const rows = data
    .flatMap((h) => h.points.map((p) => ({ ...p, store: h.store, sku: h.sku })))
    .sort((a, b) => b.at.localeCompare(a.at));
  return (
    <div className="max-h-72 overflow-y-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
      <table className="w-full text-sm">
        <thead className="sticky top-0 bg-zinc-50 text-left text-xs text-zinc-500 dark:bg-zinc-800">
          <tr>
            <th className="px-3 py-2 font-medium">Data</th>
            <th className="px-3 py-2 font-medium">Loja</th>
            <th className="px-3 py-2 text-right font-medium">À vista</th>
            <th className="px-3 py-2 text-right font-medium">Com cupom</th>
            <th className="px-3 py-2 font-medium">Estoque</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {rows.map((r) => (
            <tr key={r.store + ':' + r.sku + ':' + r.at}>
              <td className="px-3 py-1.5 tabular-nums">{day(Date.parse(r.at)) + ' às ' + time(r.at) + (r.promo ? ' · Promoção' : '')}</td>
              <td className="px-3 py-1.5">{storeName(r.store)}</td>
              <td className="px-3 py-1.5 text-right tabular-nums">{brl(r.priceCash)}</td>
              <td className="px-3 py-1.5 text-right tabular-nums">{r.effectiveCash < r.priceCash ? brl(r.effectiveCash) : '—'}</td>
              <td className="px-3 py-1.5">{r.inStock ? 'Sim' : <span className="text-red-500">Esgotado</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
