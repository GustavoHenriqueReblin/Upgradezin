import { trackActivity, useActivityView } from '../activity.ts';
import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ExternalLink, Plus, RefreshCw, Ticket, TrendingDown } from 'lucide-react';
import { CATEGORY_DEFS, effectiveCash, sheetRows, type Offer, type ProductPage as ProductPageData } from '@upgradezin/shared';
import { ago, brl } from '../format.ts';
import { completedProductPriceStatus, productBuildChoice, productHeading, refreshProductPrices, splitOffers } from '../product.ts';
import { loadBuild, saveBuild, type SavedBuild } from '../build.ts';
import { storeName } from '../stores.ts';
import { PriceHistoryBody } from './PriceHistory.tsx';
import { CouponLine, lowBadge, PromoLine } from './ProductCard.tsx';
import { StoreDot } from './StoreDot.tsx';
import { fetchProduct } from '../compare.ts';
import { CompareButton } from './CompareControls.tsx';
import { AlertButton } from './PriceAlerts.tsx';
import { CatalogHeader } from './CatalogHeader.tsx';

/**
 * Página do produto: ofertas de cada loja, ficha técnica (todos os campos da categoria; o que a
 * ficha não tem aparece como "não informado") e histórico de preço.
 */
export function ProductPage({ productKey }: { productKey: string }) {
  const [page, setPage] = useState<ProductPageData | null>(null);
  const [error, setError] = useState<'not-found' | 'failed' | null>(null);
  const [build, setBuild] = useState(loadBuild);
  const [checking, setChecking] = useState<'idle' | 'checking' | 'checked'>('idle');

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setPage(null);
    setError(null);
    setChecking('idle');
    fetchProduct(productKey, signal)
      .then(async (p) => {
        if (signal.aborted) return;
        setPage(p);
        document.title = `${p.title} | Preço e ficha técnica · Upgradezin`;
        try {
          const updated = await refreshProductPrices(productKey, signal, (active) => {
            if (!signal.aborted) setChecking(active ? 'checking' : 'idle');
          });
          if (signal.aborted) return;
          setPage(updated.page);
          setChecking(completedProductPriceStatus(updated));
        } catch {
          if (!signal.aborted) setChecking('idle');
        }
      })
      .catch((e: Error) => { if (!controller.signal.aborted) setError(e.message === 'not-found' ? 'not-found' : 'failed'); });
    return () => controller.abort();
  }, [productKey]);

  return (
    <div className="min-h-screen bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <CatalogHeader category={page?.category} build={build} />
      <main className="mx-auto max-w-5xl space-y-4 px-4 py-6">
        {error ? (
          <p className="py-16 text-center text-zinc-500">{error === 'not-found' ? 'Produto não encontrado.' : 'Não foi possível carregar agora.'}</p>
        ) : !page ? (
          <p className="py-16 text-center text-zinc-500">Carregando…</p>
        ) : (
          <>
            {checking !== 'idle' && (
              <p role="status" className="text-sm text-zinc-500">
                {checking === 'checking' ? 'Conferindo os preços nas lojas…' : 'Preços conferidos recentemente.'}
              </p>
            )}
            <ProductContent page={page} build={build} onBuildChange={(next) => {
              saveBuild(next);
              setBuild(next);
            }} />
          </>
        )}
      </main>
    </div>
  );
}

const offerKey = (o: Offer) => `${o.store}-${o.storeSku}`;

export function ProductContent({ page, build, onBuildChange }: { page: ProductPageData; build: SavedBuild; onBuildChange: (next: SavedBuild) => void }) {
  useActivityView({ screen: 'product', category: page.category, product: page.key });
  // Padrão da busca: só o novo vendido pela própria loja; produto aberto e outros vendedores atrás do botão.
  const { main, available, soldOut, others, best, othersInStock, history } = useMemo(() => splitOffers(page.offers), [page.offers]);
  const modelOffer = best ?? main[0] ?? others[0];
  const { title, highlights } = productHeading(page, modelOffer);
  const rows = sheetRows(page.category, page.values);
  const price = best ? effectiveCash(best) : 0;
  const low = best ? lowBadge(best, price) : null;
  const choice = productBuildChoice(build, page);
  const ActionIcon = choice.status === 'replace' ? RefreshCw : Plus;
  const control = 'button-link inline-flex shrink-0 items-center justify-center gap-2 rounded-lg border border-zinc-300 px-3 text-sm font-medium hover:border-accent-500 dark:border-zinc-700';
  const actions = (
    <>
      {choice.status === 'selected' ? (
        <a href="/montagem" className={control}><Check aria-hidden="true" className="h-4 w-4" /> Na montagem</a>
      ) : choice.next ? (
        <button type="button" className={control} onClick={() => {
          trackActivity({ screen: 'build', action: 'buildAdd', category: page.category, product: page.key });
          onBuildChange(choice.next);
        }}>
          <ActionIcon aria-hidden="true" className="h-4 w-4" /> {choice.status === 'replace' ? 'Trocar na montagem' : 'Adicionar à montagem'}
        </button>
      ) : choice.status === 'full' ? (
        <a href="/montagem" className={control}>Ver discos na montagem</a>
      ) : null}
      <AlertButton product={{ productKey: page.key, category: page.category, title: page.title, ...(best && { price }) }} />
      <CompareButton category={page.category} productKey={page.key} />
    </>
  );
  return (
    <>
      <section className="grid items-start gap-4 rounded-xl border border-zinc-200 bg-white p-4 sm:p-5 lg:grid-cols-[minmax(0,1fr)_17rem] lg:gap-x-6 dark:border-zinc-800 dark:bg-zinc-900">
        <div className={page.image ? 'grid min-w-0 grid-cols-[5.5rem_minmax(0,1fr)] items-start gap-4 sm:grid-cols-[8rem_minmax(0,1fr)]' : 'min-w-0'}>
          {page.image && (
            <div className="flex aspect-square items-center justify-center overflow-hidden rounded-lg bg-white p-2">
              <img src={page.image} alt="" className="max-h-full max-w-full object-contain" />
            </div>
          )}
          <div className="min-w-0">
            <p className="text-xs font-medium text-zinc-500">
              {CATEGORY_DEFS[page.category].name}{modelOffer?.mpn && ` · ${modelOffer.mpn}`}
            </p>
            <h1 title={title === page.title ? undefined : page.title} className="mt-1.5 break-words text-xl font-semibold leading-tight sm:text-3xl">{title}</h1>
            {highlights.length > 0 && <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">{highlights.join(' · ')}</p>}
          </div>
        </div>

        <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-4 lg:col-start-2 lg:row-span-2 lg:row-start-1 dark:border-zinc-800 dark:bg-zinc-950/60">
          {best ? (
            <>
              <div className="flex items-center gap-2 text-sm font-medium">
                <StoreDot store={best.store} /> {storeName(best.store)}
              </div>
              <p className="mt-2 text-3xl font-bold leading-none tabular-nums">{brl(price)}</p>
              <p className="mt-1 text-xs font-medium text-emerald-700 dark:text-emerald-400">À vista{price < best.priceCash ? ' com cupom' : ''}</p>
              {best.priceCard && best.priceCard > best.priceCash + 1 && <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">{brl(best.priceCard)} no cartão</p>}
              <p className="mt-2 text-xs text-zinc-500">Preço visto {ago(best.collectedAt)}</p>
              {low && (
                <p className="mt-1 flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                  <TrendingDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0" /> {low}
                </p>
              )}
              {best.coupon && <CouponLine offer={best} />}
              {best.promo && <PromoLine promo={best.promo} />}
              <a
                href={best.url}
                onClick={() => trackActivity({ screen: 'product', action: 'offer', category: page.category, store: best.store, product: page.key })}
                target="_blank"
                rel="noreferrer"
                className="button-link mt-3 flex w-full items-center justify-center gap-2 rounded-lg accent-control px-4 font-semibold"
              >
                Ver na loja <ExternalLink aria-hidden="true" className="h-4 w-4" />
              </a>
            </>
          ) : (
            <div className="text-sm">
              <p className="font-medium">Sem estoque nas lojas agora</p>
              {othersInStock > 0 && <p className="mt-1 text-zinc-500">Há ofertas de produto aberto ou de outros vendedores abaixo.</p>}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 lg:col-start-1 lg:row-start-2">
          {actions}
        </div>
      </section>

      {(main.length > 0 || others.length > 0) && (
        <section className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="border-b border-zinc-100 px-4 py-3 font-semibold dark:border-zinc-800">Comparar preços</h2>
          {available.length > 0 && <OfferList offers={available} best={best} />}
          {soldOut.length > 0 && <OfferDetails label="Ofertas esgotadas" offers={soldOut} />}
          {others.length > 0 && <OfferDetails label="Produto aberto e outros vendedores" offers={others} />}
        </section>
      )}

      <section className="rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <h2 className="border-b border-zinc-100 px-4 py-3 font-semibold dark:border-zinc-800">Ficha técnica</h2>
        <dl className="grid grid-cols-1 divide-y divide-zinc-100 sm:grid-cols-2 sm:divide-y-0 dark:divide-zinc-800">
          {rows.map((r) => (
            <div key={r.key} className="flex justify-between gap-4 px-4 py-2 text-sm sm:border-b sm:border-zinc-100 sm:dark:border-zinc-800">
              <dt className="text-zinc-500">{r.label}</dt>
              <dd className={`text-right ${r.informed ? 'font-medium' : 'italic text-zinc-400'}`}>{r.value}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
        <h2 className="mb-3 font-semibold">Histórico de preço</h2>
        <PriceHistoryBody offers={history} />
        <nav aria-label="Explorar hardware" className="flex flex-wrap gap-4 text-sm text-accent-400">
          <a className="hover:underline" href={`/catalogo/${page.category}`}>Mais peças desta categoria</a>
          <a className="hover:underline" href="/guias">Guias e comparativos</a>
        </nav>
      </section>
    </>
  );
}

function OfferDetails({ label, offers }: { label: string; offers: Offer[] }) {
  return (
    <details className="group border-t border-zinc-100 dark:border-zinc-800">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-sm font-medium text-zinc-600 hover:text-accent-600 dark:text-zinc-300 dark:hover:text-accent-400">
        <ChevronDown aria-hidden="true" className="h-4 w-4 -rotate-90 transition-transform group-open:rotate-0" /> {label} ({offers.length})
      </summary>
      <OfferList offers={offers} />
    </details>
  );
}

function OfferList({ offers, best }: { offers: Offer[]; best?: Offer }) {
  return (
    <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
      {offers.map((o) => {
        const cash = effectiveCash(o);
        const delta = best && o !== best && o.inStock ? Math.round((cash - effectiveCash(best)) * 100) / 100 : 0;
        const store = storeName(o.store);
        return (
          <li key={offerKey(o)}>
            <a
              href={o.url}
              onClick={() => trackActivity({ screen: 'product', action: 'offer', store: o.store, product: o.productKey })}
              target="_blank"
              rel="noreferrer"
              aria-label={`Ver oferta de ${brl(cash)} em ${store}`}
              className={`grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-2 px-4 py-2.5 hover:bg-zinc-50 sm:grid-cols-[minmax(0,1fr)_8rem_8rem_auto] sm:gap-x-4 dark:hover:bg-zinc-800/60 ${o === best ? 'bg-emerald-50/70 dark:bg-emerald-500/5' : ''}`}
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <StoreDot store={o.store} />
                  <span className="text-sm font-semibold">{store}</span>
                  {o === best && <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400">Melhor preço</span>}
                  {o.marketplace && <span className="truncate text-xs text-amber-700 dark:text-amber-400" title={o.seller}>{o.seller || 'Vendedor parceiro'}</span>}
                  {o.openbox && <span className="text-xs text-amber-700 dark:text-amber-400">Produto aberto</span>}
                  {!o.inStock && <span className="text-xs text-zinc-500">Esgotado</span>}
                </div>
                <p className="mt-0.5 text-xs text-zinc-500">Preço visto {ago(o.collectedAt)}</p>
              </div>
              <div className="text-right text-xs tabular-nums">
                <div className="flex items-center justify-end gap-1 text-sm font-semibold">
                  {cash < o.priceCash && <Ticket className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-label="Com cupom" />}
                  {brl(cash)}
                </div>
                <div className="whitespace-nowrap text-zinc-500">{delta > 0 ? `+${brl(delta)} à vista` : 'À vista'}</div>
                {o.priceCard && <div className="mt-0.5 whitespace-nowrap text-zinc-500 sm:hidden">{brl(o.priceCard)} no cartão</div>}
              </div>
              <div className="hidden text-right text-xs tabular-nums text-zinc-500 sm:block">
                {o.priceCard ? <><div className="font-medium text-zinc-700 dark:text-zinc-300">{brl(o.priceCard)}</div><div>No cartão</div></> : '—'}
              </div>
              <span className="flex items-center gap-1.5 whitespace-nowrap text-xs font-semibold text-accent-600 dark:text-accent-400">
                <span className="hidden md:inline">Ver oferta</span>
                <ExternalLink aria-hidden="true" className="h-4 w-4" />
              </span>
              {(o.coupon || o.promo) && (
                <div className="col-span-full">
                  {o.coupon && <CouponLine offer={o} />}
                  {o.promo && <PromoLine promo={o.promo} />}
                </div>
              )}
            </a>
          </li>
        );
      })}
    </ul>
  );
}
