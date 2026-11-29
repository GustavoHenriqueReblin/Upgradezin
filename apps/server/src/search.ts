import { isCategoryTerm, isFormTerm, isTextTerm, termMatches, type CategoryId, type Offer, type ProductPage, type SearchParams, type StoreId, type StoreStatusEvent } from '@upgradezin/shared';
import { config } from './config.ts';
import { getDb } from './db/instance.ts';
import { backoffInfo, BlockedError, SearchRedirectError, PageLimitError, pageLimitUntil, registerSuccess } from './pace.ts';
import { canSweep, collectSearchCategory, collectText, partialOf, withBrowserSession } from './prices/collect.ts';
import { applySheets } from './prices/offer-sheets.ts';
import { matchingListings, titleMatches, withHistoryStats } from './prices/prices.ts';
import { isLive } from './prices/routine.ts';
import { sweepState } from './prices/sweep.ts';
import { sweepPaths } from './stores.ts';

export interface SearchHandlers {
  onStatus(e: StoreStatusEvent): void;
  /** partial=true: lote de uma página (acrescentar). false: lista final da loja (substituir). */
  onOffers(store: StoreId, offers: Offer[], partial?: boolean): void;
}

/** Mostra o banco primeiro e renova termos antigos nas lojas com busca ao vivo ligada. */
export async function runSearch(p: SearchParams, handlers: SearchHandlers, signal: AbortSignal, cacheOnly = false) {
  // A pessoa saiu da página (ou "Parar"): a tela para de receber, mas a consulta que já saiu
  // termina e grava no banco. Assim a próxima busca já acha o que ela trouxe.
  const h: SearchHandlers = {
    onStatus: (e) => !signal.aborted && handlers.onStatus(e),
    onOffers: (store, offers, partial) => !signal.aborted && handlers.onOffers(store, offers, partial),
  };
  await withBrowserSession(() => runStores(p, h, signal, cacheOnly));
}

/** Consultas da busca que seguem depois de a pessoa sair; só param quando o servidor desliga. */
const background = new AbortController();
export const stopBackgroundSearches = () => background.abort();

type ProductCheckListener = (active: boolean) => void;
const productChecks = new Map<string, { work: Promise<number>; active: Set<StoreId>; listeners: Set<ProductCheckListener> }>();
const priceMaxAgeMs = 5 * 60_000;
const unconfirmedProductChecks = new Set<string>();

/** Confere o produto pelo código do fabricante, com o mesmo leitor de preços da busca. */
export function checkProductPrices(page: ProductPage, onActivity?: ProductCheckListener): Promise<number> {
  const running = productChecks.get(page.key);
  if (running) {
    if (onActivity) {
      running.listeners.add(onActivity);
      if (running.active.size) onActivity(true);
    }
    return running.work;
  }
  const active = new Set<StoreId>();
  const listeners = new Set(onActivity ? [onActivity] : []);
  const setActive = (store: StoreId, searching: boolean) => {
    const wasActive = active.size > 0;
    if (searching) active.add(store);
    else active.delete(store);
    if (wasActive !== (active.size > 0)) for (const listener of listeners) listener(!wasActive);
  };
  const work = withBrowserSession(async () => {
    const byStore = new Map<StoreId, Offer[]>();
    for (const offer of page.offers) byStore.set(offer.store, [...(byStore.get(offer.store) ?? []), offer]);
    const signal = AbortSignal.any([background.signal, AbortSignal.timeout(45_000)]);
    const freshSince = Date.now() - priceMaxAgeMs;
    const counts = await Promise.all([...byStore].map(async ([store, offers]) => {
      const recent = offers.filter((offer) => Date.parse(offer.collectedAt) >= freshSince).length;
      const key = `${store}:${page.key}`;
      if (recent || !isLive(store) || unconfirmedProductChecks.has(key)) return recent;
      const term = offers.find((offer) => offer.mpn && isTextTerm(offer.mpn))?.mpn ?? offers[0]!.storeSku;
      if (!isTextTerm(term)) return 0;
      let checked = 0;
      try {
        const matched = await collectText(store, page.category, term, signal, {
          productSkus: new Set(offers.map((offer) => offer.storeSku)),
          onStart: () => setActive(store, true),
        });
        checked = matched.length;
        registerSuccess(store);
      } catch (err) {
        // Um anúncio que não pôde ser conferido mantém o último preço e a data no banco.
        checked = new Set(partialOf(err).map((offer) => offer.storeSku)).size;
      } finally {
        setActive(store, false);
      }
      if (!checked) {
        // Sem preço confirmado, o banco não tem uma data nova para evitar outra consulta no próximo F5.
        unconfirmedProductChecks.add(key);
        setTimeout(() => unconfirmedProductChecks.delete(key), priceMaxAgeMs).unref();
      }
      return checked;
    }));
    return counts.reduce((sum, count) => sum + count, 0);
  });
  productChecks.set(page.key, { work, active, listeners });
  work.finally(() => productChecks.delete(page.key)).catch(() => {});
  return work;
}

/** Última tentativa por termo ou categoria, inclusive quando a loja não retorna preços. */
const searchedAt = new Map<string, number>();
const textKey = (store: StoreId, category: CategoryId, text: string) => `${store}|${category}|${text.toLowerCase()}`;

/** Testes: esquece as buscas por texto recentes. */
export const forgetTextSearches = () => searchedAt.clear();

/** Termos do formulário (specs) e textos livres de uma busca, sem repetidos. */
function splitTerms(category: CategoryId, terms: string[], text = false) {
  const seen = new Set<string>();
  const list = terms.map((t) => t.trim()).filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
  const explicit = text ? terms.at(-1)?.trim().toLowerCase() : undefined;
  return {
    form: list.filter((t) => isCategoryTerm(category, t) || isFormTerm(category, t)),
    texts: list.filter((t) => !isCategoryTerm(category, t) && (t.toLowerCase() === explicit || !isFormTerm(category, t))),
  };
}

/** O que o banco tem para a busca numa loja: os anúncios que batem com os termos do formulário e os de título com o texto. */
function fromDb(store: StoreId, category: CategoryId, form: string[], texts: string[]): Offer[] {
  const db = getDb();
  const since = new Date(Date.now() - config.SEARCH_DB_MAX_AGE_H * 3_600_000).toISOString();
  return dedupe([...(form.length ? matchingListings(db, store, category, form, since) : []), ...texts.flatMap((t) => titleMatches(db, store, category, t, since))]);
}

/** Fim da última volta completa da rotina pela categoria na loja (a idade do que o banco mostra). */
const sweptAt = (store: StoreId, category: CategoryId) => sweepState(getDb(), store, category).doneAt;

async function runStores(p: SearchParams, h: SearchHandlers, signal: AbortSignal, cacheOnly: boolean) {
  const { form, texts } = splitTerms(p.category, p.terms, p.text);
  if (!form.length && !texts.length) return;
  const db = getDb();

  await Promise.all(
    p.stores.map(async (store) => {
      if (signal.aborted) return;
      // Lista completa da loja (não os lotes de página): vai com o resumo do histórico de cada anúncio.
      // Com a ficha de cada produto (o que veio da busca ao vivo ainda não tinha).
      const sendList = (offers: Offer[]) => h.onOffers(store, withHistoryStats(db, applySheets(db, p.category, offers)));
      const liveEnabled = !cacheOnly && isLive(store);
      const categoryPaths = liveEnabled && canSweep(store) ? sweepPaths(store, p.category) : [];
      const categoryKey = JSON.stringify([store, p.category, categoryPaths]);
      const queries = liveEnabled ? [
        ...texts.map((term) => ({ term, freeText: true, paths: undefined })),
        ...form.filter((term) => !texts.includes(term)).map((term) => ({
          term, freeText: false,
          paths: isCategoryTerm(p.category, term) ? categoryPaths : undefined,
        })),
      ] : [];
      const queryKey = ({ term, paths }: (typeof queries)[number]) =>
        paths ? categoryKey : textKey(store, p.category, term);
      const needsRefresh = (query: (typeof queries)[number]) => {
        const { term, freeText, paths } = query;
        if (paths?.length === 0) return false;
        const cutoff = Date.now() - priceMaxAgeMs;
        if ((searchedAt.get(queryKey(query)) ?? 0) >= cutoff) return false;
        const since = new Date(cutoff).toISOString();
        return !(freeText ? titleMatches(db, store, p.category, term, since) : matchingListings(db, store, p.category, [term], since)).length;
      };
      const live: Offer[] = [];
      const current = () => dedupe([...fromDb(store, p.category, form, texts), ...live]);
      const refreshCategory = async () => {
        if ((searchedAt.get(categoryKey) ?? 0) >= Date.now() - priceMaxAgeMs) return;
        try {
          for (const path of categoryPaths) {
            await collectSearchCategory(store, p.category, path, background.signal);
            sendList(current());
          }
        } finally {
          searchedAt.set(categoryKey, Date.now());
        }
      };

      if (!queries.some(needsRefresh)) {
        const offers = current();
        sendList(offers);
        h.onStatus({ store, state: 'cached', count: offers.length, at: sweptAt(store, p.category) });
        return;
      }
      // Enquanto consulta, mostra o que o banco já tem.
      if (current().length) sendList(current());

      const bo = backoffInfo(store);
      const limit = pageLimitUntil(store);
      if (bo || limit) {
        h.onStatus({ store, state: 'blocked', reason: bo ? bo.reason : 'hourly-limit', count: current().length, at: new Date(bo ? bo.until : limit!).toISOString() });
        return;
      }

      const t0 = Date.now();
      h.onStatus({ store, state: 'running', count: current().length });
      let pending: Offer[] = [];
      let filterBatch = (offers: Offer[]) => offers;
      try {
        for (const query of queries) {
          if (!needsRefresh(query)) continue;
          const { term, freeText, paths } = query;
          pending = [];
          filterBatch = (offers) => {
            const enriched = applySheets(db, p.category, offers);
            return freeText ? enriched : enriched.filter((offer) => form.some((t) => termMatches(p.category, t, offer.specs)));
          };
          if (paths) {
            await refreshCategory();
            continue;
          }
          const before = current().length;
          // Sinal do servidor, não da conexão: sair da página não interrompe a consulta.
          const offers = await collectText(store, p.category, term, background.signal, {
            onPage: ({ page, total, offers: batch }) => {
              const matching = filterBatch(batch);
              pending.push(...matching);
              if (matching.length) h.onOffers(store, matching, true);
              h.onStatus({ store, state: 'running', page, totalPages: total, count: before + pending.length });
            },
            onNeedsHuman: () => h.onStatus({ store, state: 'needs-human' }),
          }).catch(async (err) => {
            if (!(err instanceof SearchRedirectError)) throw err;
            // Um filtro do formulário pode coincidir com uma subcategoria na loja, como Water Cooler.
            if (!freeText && categoryPaths.length) await refreshCategory();
            return [];
          }).finally(() => searchedAt.set(queryKey(query), Date.now()));
          if (freeText) live.push(...offers);
          h.onStatus({ store, state: 'running', count: current().length });
        }
        registerSuccess(store);
        const final = current();
        sendList(final);
        h.onStatus({ store, state: 'done', count: final.length, ms: Date.now() - t0 });
      } catch (err) {
        if (background.signal.aborted) return;
        // Mantém o que já havia (banco) e o que veio antes de a loja parar.
        const kept = dedupe([...current(), ...filterBatch(partialOf(err)), ...pending]);
        if (kept.length) sendList(kept);
        if (err instanceof PageLimitError) {
          h.onStatus({ store, state: 'blocked', reason: 'hourly-limit', count: kept.length, at: new Date(err.until).toISOString() });
        } else if (err instanceof BlockedError) {
          const b = backoffInfo(store);
          h.onStatus({ store, state: 'blocked', reason: err.reason, count: kept.length, at: b ? new Date(b.until).toISOString() : undefined });
        } else {
          console.error(`[${store}]`, err);
          h.onStatus({ store, state: 'error' });
        }
      }
    }),
  );
}

/**
 * Lista de uma loja para uma busca, só do banco (a mesma conta da busca). Usada pelas telas abertas
 * quando chega coleta nova.
 */
export function storedList(store: StoreId, category: CategoryId, terms: string[], text = false): Offer[] {
  const { form, texts } = splitTerms(category, terms, text);
  return withHistoryStats(getDb(), fromDb(store, category, form, texts));
}

/** Mesmo anúncio duas vezes: fica a versão mais recente. */
function dedupe(offers: Offer[]): Offer[] {
  const seen = new Map<string, Offer>();
  for (const o of offers) {
    const prev = seen.get(o.storeSku);
    if (!prev || o.collectedAt >= prev.collectedAt) seen.set(o.storeSku, o);
  }
  return [...seen.values()];
}
