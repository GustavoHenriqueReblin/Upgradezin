import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CategoryId, Offer, StoreStatusEvent, StoreId } from '@upgradezin/shared';
import { s1 } from './adapters/s1.ts';
import { s3 } from './adapters/s3.ts';
import { getDb } from './db/instance.ts';
import { BlockedError, clearBackoff, SearchRedirectError, useBackoffStorage } from './pace.ts';
import { saveCollection } from './prices/prices.ts';
import { setRoutineSettings, stopRoutine, useRoutineStorage } from './prices/routine.ts';
import { sweepState } from './prices/sweep.ts';
import { checkProductPrices, forgetTextSearches, runSearch, storedList } from './search.ts';
import { productPage } from './prices/product-page.ts';
import { saveStoreConfig, storeConfig, useStoreStorage } from './stores.ts';

afterEach(() => {
  vi.restoreAllMocks();
  stopRoutine();
  forgetTextSearches();
});

const psu = (store: StoreId, sku: string, title: string, watts: number): Offer =>
  ({ store, storeSku: sku, title, url: `https://www.${store}.example/${sku}`, priceCash: 400, inStock: true, specs: { watts }, modelKey: `psu:${sku}`, collectedAt: new Date().toISOString() }) as Offer;

function prepare(live: Partial<Record<StoreId, boolean>>, at = new Date().toISOString()) {
  useStoreStorage(getDb());
  useBackoffStorage([], () => {});
  useRoutineStorage(null, () => {});
  setRoutineSettings({ enabled: false, stores: [], live });
  saveCollection(getDb(), { store: 's1', category: 'psu', offers: [psu('s1', 'a', 'Fonte Corsair RM1000e 1000W', 1000), psu('s1', 'b', 'Fonte Rise Mode Zeus 750W', 750)], at });
}

const run = async (terms: string[], text = false, category: CategoryId = 'psu') => {
  const events: StoreStatusEvent[] = [];
  const lists = new Map<StoreId, Offer[]>();
  await runSearch(
    { category, terms, stores: ['s1', 's3'], text },
    { onStatus: (e) => events.push(e), onOffers: (store, offers, partial) => !partial && lists.set(store, offers) },
    new AbortController().signal,
  );
  return { events, lists };
};

describe('busca do site', () => {
  const olderThanFiveMinutes = () => new Date(Date.now() - 301_000).toISOString();

  it.each([
    ['psu', 'Fontes', '850W'],
    ['motherboard', 'Placas-mãe', 'B650'],
    ['cpu', 'Processadores', 'Ryzen 7'],
    ['gpu', 'placa de video', 'AMD Radeon'],
    ['ram', 'Memórias RAM', 'DDR5 32GB'],
    ['ssd', 'SSDs', 'SSD NVMe'],
    ['cooler', 'Coolers', 'Water Cooler'],
    ['case', 'Gabinete', 'Gabinete ATX'],
  ] satisfies [CategoryId, string, string][])('abre a página de %s para uma busca geral e usa o termo específico', async (category, general, term) => {
    prepare({ s1: true, s3: true }, olderThanFiveMinutes());
    const store = storeConfig('s1');
    const path = '/hardware/placas';
    expect(saveStoreConfig(getDb(), 's1', { ...store, colors: store.colors.join(','), sweep: { ...store.sweep, [category]: path } })).toHaveProperty('config');
    const other = storeConfig('s3');
    expect(saveStoreConfig(getDb(), 's3', { ...other, colors: other.colors.join(','), sweep: { ...other.sweep, [category]: '' } })).toHaveProperty('config');
    const sku = `geral-${category}`;
    const offer = { ...psu('s1', sku, 'Modelo de teste', 0), specs: category === 'gpu' ? { gpuMaker: 'nvidia', gpuModel: 'RTX 5060' } : {} } as Offer;
    const page = vi.spyOn(s1, 'sweepPage').mockResolvedValue({ offers: [offer], inStock: 1, totalPages: 5 });
    const missing = vi.spyOn(s3, 'sweepPage').mockResolvedValue({ offers: [], inStock: 0, totalPages: 1 });
    const text = vi.spyOn(s1, 'search').mockResolvedValue([]);
    const otherText = vi.spyOn(s3, 'search').mockResolvedValue([]);

    const progress = sweepState(getDb(), 's1', category);
    const result = await run([general], category !== 'gpu' && category !== 'case', category);
    expect(page).toHaveBeenCalledWith(expect.objectContaining({ url: store.url + path, category, page: 1 }));
    expect(result.lists.get('s1')).toEqual(expect.arrayContaining([expect.objectContaining({ storeSku: sku })]));
    expect(storedList('s1', category, [general]).map((o) => o.storeSku)).toContain(sku);
    expect(sweepState(getDb(), 's1', category)).toEqual(progress);
    await run([general], true, category);
    expect(page).toHaveBeenCalledOnce();
    expect(missing).not.toHaveBeenCalled();
    expect(text).not.toHaveBeenCalled();
    expect(otherText).not.toHaveBeenCalled();

    await run([term], false, category);
    expect(text).toHaveBeenCalledWith(expect.objectContaining({ category, q: term }));
    expect(otherText).toHaveBeenCalledWith(expect.objectContaining({ category, q: term }));
    expect(page).toHaveBeenCalledOnce();
  });

  it('abre os caminhos configurados quando Water Cooler redireciona e mantém o filtro do tipo', async () => {
    prepare({ s1: true, s3: false });
    const store = storeConfig('s1');
    expect(saveStoreConfig(getDb(), 's1', {
      ...store, colors: store.colors.join(','), sweep: { ...store.sweep, cooler: '/coolers/ar /coolers/agua' },
    })).toHaveProperty('config');
    const makeCooler = (type: 'air' | 'water') => ({ ...psu('s1', type, 'Cooler de teste', 0), specs: { coolerType: type } }) as Offer;
    const text = vi.spyOn(s1, 'search').mockRejectedValue(new SearchRedirectError('s1', '/outro-caminho'));
    const page = vi.spyOn(s1, 'sweepPage')
      .mockResolvedValueOnce({ offers: [makeCooler('air')], inStock: 1, totalPages: 1 })
      .mockResolvedValueOnce({ offers: [makeCooler('water')], inStock: 1, totalPages: 1 });
    const { lists } = await run(['Water Cooler'], false, 'cooler');
    expect(text).toHaveBeenCalledWith(expect.objectContaining({ q: 'Water Cooler' }));
    expect(page.mock.calls.map(([ctx]) => ctx.url)).toEqual([store.url + '/coolers/ar', store.url + '/coolers/agua']);
    expect(lists.get('s1')?.map((o) => o.storeSku)).toEqual(['water']);
  });

  it('reaproveita o preço recente do formulário e consulta só o banco na loja com busca ao vivo desligada', async () => {
    prepare({ s1: true, s3: false }, new Date(Date.now() - 120_000).toISOString());
    const a = vi.spyOn(s1, 'search').mockResolvedValue([]);
    const b = vi.spyOn(s3, 'search').mockResolvedValue([]);
    const { events, lists } = await run(['1000W']);
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
    expect(lists.get('s1')!.map((o) => o.storeSku)).toEqual(['a']);
    expect(events.map((e) => e.state)).toEqual(['cached', 'cached']);
    expect(storedList('s1', 'psu', ['1000W']).map((o) => o.storeSku)).toEqual(['a']);
  });

  it('atualiza placas-mãe por chipset na loja ligada e reaproveita o preço na busca seguinte', async () => {
    prepare({ s1: true, s3: false });
    const board = { ...psu('s1', 'mb-b550', 'Placa-mãe B550', 0), specs: { chipset: 'B550', socket: 'AM4' } } as Offer;
    const other = { ...board, storeSku: 'mb-a520', title: 'Placa-mãe A520', specs: { ...board.specs, chipset: 'A520' } } as Offer;
    const disabled = { ...board, store: 's3' as const, storeSku: 'mb-disabled' };
    const at = olderThanFiveMinutes();
    saveCollection(getDb(), { store: 's1', category: 'motherboard', offers: [{ ...board, collectedAt: at }], at });
    saveCollection(getDb(), { store: 's3', category: 'motherboard', offers: [{ ...disabled, collectedAt: at }], at });
    const live = vi.spyOn(s1, 'search').mockResolvedValue([{ ...board, priceCash: 350 }, other]);
    const off = vi.spyOn(s3, 'search').mockResolvedValue([]);

    const result = await run(['B550'], false, 'motherboard');
    expect(live).toHaveBeenCalledWith(expect.objectContaining({ category: 'motherboard', q: 'B550' }));
    expect(result.lists.get('s1')).toEqual([expect.objectContaining({ storeSku: board.storeSku, priceCash: 350 })]);
    expect(result.lists.get('s3')).toEqual([expect.objectContaining({ storeSku: disabled.storeSku, priceCash: 400 })]);
    forgetTextSearches();
    expect((await run(['B550'], false, 'motherboard')).events.map((event) => event.state)).toEqual(['cached', 'cached']);
    expect(live).toHaveBeenCalledOnce();
    expect(off).not.toHaveBeenCalled();
  });

  it('texto livre: o banco (título) e a busca da loja só onde a busca ao vivo está ligada; não repete logo em seguida', async () => {
    prepare({ s1: true, s3: false });
    const live = vi.spyOn(s1, 'search').mockResolvedValue([psu('s1', 'c', 'Fonte Rise Mode Zeus 850W', 850)]);
    const off = vi.spyOn(s3, 'search').mockResolvedValue([]);
    const { events, lists } = await run(['750W', 'Zeus 850W'], true);
    expect(live).toHaveBeenCalledOnce();
    expect(off).not.toHaveBeenCalled();
    expect(events.filter((e) => e.store === 's3').map((e) => e.state)).toEqual(['cached']);
    expect(events.filter((e) => e.store === 's1').map((e) => e.state)).toContain('done');
    // 750W pelas specs (b) e o que a loja trouxe (c, gravado no banco).
    expect(lists.get('s1')!.map((o) => o.storeSku).sort()).toEqual(['b', 'c']);
    expect(storedList('s1', 'psu', ['Rise Mode']).map((o) => o.storeSku).sort()).toEqual(['b', 'c']);
    // Mesmo texto de novo, logo depois: vale o banco.
    await run(['Zeus 850W'], true);
    expect(live).toHaveBeenCalledOnce();
  });

  it('busca na loja quando o texto explícito também é um termo do formulário', async () => {
    prepare({ s1: true, s3: false }, olderThanFiveMinutes());
    const live = vi.spyOn(s1, 'search').mockResolvedValue([]);
    const { lists } = await run(['750W'], true);
    expect(live).toHaveBeenCalledWith(expect.objectContaining({ q: '750W' }));
    expect(lists.get('s1')!.map((offer) => offer.storeSku)).toContain('b');
  });

  it('texto que a loja leva para a página de uma categoria: fica com o banco, sem erro', async () => {
    prepare({ s1: true, s3: false }, olderThanFiveMinutes());
    getDb().prepare("UPDATE listings SET last_seen_at = ? WHERE store = 's1' AND store_sku = 'c'").run(olderThanFiveMinutes());
    const live = vi.spyOn(s1, 'search').mockRejectedValue(new SearchRedirectError('s1', '/hardware/fontes'));
    const { events, lists } = await run(['Rise Mode'], true);
    expect(events.filter((e) => e.store === 's1').map((e) => e.state).at(-1)).toBe('done');
    // O que o banco tem para o texto (o banco de teste é o mesmo do arquivo: inclui o que o teste anterior gravou).
    expect(lists.get('s1')!.map((o) => o.storeSku).sort()).toEqual(storedList('s1', 'psu', ['Rise Mode']).map((o) => o.storeSku).sort());
    expect(lists.get('s1')!.map((o) => o.storeSku)).toContain('b');
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    expect((await run(['Rise Mode'], true)).events.map((event) => event.state)).toEqual(['cached', 'cached']);
    now.mockRestore();
    expect(live).toHaveBeenCalledOnce();
  });

  it('loja bloqueia no meio da busca por texto: avisa o bloqueio e mantém o que o banco já tinha', async () => {
    prepare({ s1: true, s3: false }, olderThanFiveMinutes());
    vi.spyOn(s1, 'search').mockRejectedValue(new BlockedError('s1', 'denied', 'Acesso negado'));
    try {
      const { events, lists } = await run(['Rise Mode'], true);
      expect(events.filter((e) => e.store === 's1').at(-1)).toMatchObject({ state: 'blocked', reason: 'denied' });
      expect(lists.get('s1')!.map((o) => o.storeSku).sort()).toEqual(storedList('s1', 'psu', ['Rise Mode']).map((o) => o.storeSku).sort());
      expect(lists.get('s1')!.map((o) => o.storeSku)).toContain('b');
    } finally {
      clearBackoff('s1');
    }
  });
});

it('confere os anúncios da página pelo código, reaproveita a consulta em andamento e mantém preços sem confirmação', async () => {
  prepare({ s1: true, s3: false });
  const db = getDb();
  const key = 'psu:MPE7506ACAGBBR';
  const old = new Date(Date.now() - 86_400_000).toISOString();
  const base = { ...psu('s1', 'refresh-1', 'Fonte 750 W', 750), mpn: 'MPE-7506-ACAG-BBR', collectedAt: old };
  const other = { ...base, storeSku: 'refresh-2', priceCash: 500 };
  const disabled = { ...base, store: 's3' as const, storeSku: 'refresh-3' };
  saveCollection(db, { store: 's1', category: 'psu', offers: [base, other], at: old });
  saveCollection(db, { store: 's3', category: 'psu', offers: [disabled], at: old });
  db.prepare("UPDATE listings SET product_key = ? WHERE store_sku IN ('refresh-1', 'refresh-2', 'refresh-3')").run(key);
  const unrelated = { ...base, storeSku: 'unrelated-refresh' };
  const fresh = { ...base, priceCash: 350, collectedAt: new Date().toISOString() };
  const live = vi.spyOn(s1, 'search').mockResolvedValue([fresh, unrelated]);
  const off = vi.spyOn(s3, 'search').mockResolvedValue([]);
  const read = () => productPage(db, key, ['s1', 's3'])!;
  const page = read();
  const activity = vi.fn();
  const concurrentActivity = vi.fn();
  const check = checkProductPrices(page, activity);
  expect(checkProductPrices(page, concurrentActivity)).toBe(check);
  expect(activity).not.toHaveBeenCalled();
  expect(await check).toBe(1);
  expect(activity.mock.calls).toEqual([[true], [false]]);
  expect(concurrentActivity.mock.calls).toEqual([[true], [false]]);
  expect(live).toHaveBeenCalledOnce();
  expect(live).toHaveBeenCalledWith(expect.objectContaining({ q: base.mpn, maxPages: 1 }));
  expect(off).not.toHaveBeenCalled();
  expect(read().offers).toEqual(expect.arrayContaining([
    expect.objectContaining({ storeSku: base.storeSku, priceCash: 350, collectedAt: fresh.collectedAt }),
    expect.objectContaining({ storeSku: other.storeSku, priceCash: 500, collectedAt: old }),
  ]));
  expect(db.prepare("SELECT 1 FROM listings WHERE store_sku = 'unrelated-refresh'").get()).toBeUndefined();
  expect(db.prepare("SELECT COUNT(*) AS n FROM price_points WHERE listing_id = (SELECT id FROM listings WHERE store_sku = 'refresh-1')").get()).toMatchObject({ n: 2 });
  activity.mockClear();
  expect(await checkProductPrices(read(), activity)).toBe(1);
  expect(activity).not.toHaveBeenCalled();
  expect(live).toHaveBeenCalledOnce();
});

it('confere só a loja com preço de mais de cinco minutos e espera para repetir se ela não confirmar o preço', async () => {
  prepare({ s1: true, s3: true });
  const recent = { ...psu('s1', 'recent-psu', 'Fonte 750 W', 750), collectedAt: new Date(Date.now() - 120_000).toISOString() };
  const stale = { ...psu('s3', 'stale-psu', 'Fonte 750 W', 750), collectedAt: new Date(Date.now() - 301_000).toISOString() };
  const a = vi.spyOn(s1, 'search').mockResolvedValue([]);
  const b = vi.spyOn(s3, 'search').mockResolvedValue([]);
  const page = { key: 'psu:refresh-window', category: 'psu' as const, title: recent.title, values: {}, offers: [recent, stale] };

  expect(await checkProductPrices(page)).toBe(1);
  expect(await checkProductPrices(page)).toBe(1);
  expect(a).not.toHaveBeenCalled();
  expect(b).toHaveBeenCalledOnce();
});
