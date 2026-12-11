import { expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Offer, ProductPage } from '@upgradezin/shared';
import { MAX_BUILD_DRIVES, parseCpuzReport } from '@upgradezin/shared';
import amd from '../../../packages/shared/fixtures/cpuz/amd-am4-rx6600.txt?raw';
import { compareKeys, compareUrl, comparisonComputer, comparisonCpuCompatibility, comparisonMetrics, comparisonName, groupComparison, rankComparison, relativeGain, sameKeys } from './compare.ts';
import { screenFromUrl, screenUrl, searchCategoryFromUrl } from './uiState.ts';
import { ComparisonPage } from './components/ComparisonPage.tsx';
import { ProductPage as ProductView } from './components/ProductPage.tsx';
import { CatalogHeader } from './components/CatalogHeader.tsx';
import { productBuildChoice } from './product.ts';
import { buildDrives, type BuildItem } from './build.ts';

it('adiciona a peça da página à montagem, identifica a mesma peça e mantém a quantidade ao trocar memória', () => {
  const offer = { store: 's1', storeSku: '1', title: 'Memória', priceCash: 300, inStock: false, specs: { ramCapacity: 16 }, productKey: 'ram:1' } as Offer;
  const page: ProductPage = { key: 'ram:1', category: 'ram', title: offer.title, values: {}, offers: [offer] };
  const previous = { key: 'ram:antiga', title: 'Memória antiga', qty: 2, specs: {}, offers: [], current: true } as const;
  expect(productBuildChoice({}, page)).toMatchObject({ status: 'add', next: { ram: { key: page.key, specs: offer.specs, offers: [offer] } } });
  const choice = productBuildChoice({ ram: { ...previous, offers: [] } }, page);
  expect(choice).toMatchObject({ status: 'replace', next: { ram: { qty: 2, key: page.key } } });
  expect(choice.next?.ram?.current).toBeUndefined();
  const pickedFromSearch: BuildItem = { key: 'grupo', title: offer.title, specs: offer.specs, offers: [offer] };
  expect(productBuildChoice({ ram: pickedFromSearch }, page)).toEqual({ status: 'selected' });
});

it('acrescenta um disco pelo produto e conserva os discos já escolhidos', () => {
  const offer = { store: 's1', storeSku: '2', title: 'SSD novo', priceCash: 500, inStock: true, specs: { ssdCapacity: 1000 } } as Offer;
  const page: ProductPage = { key: 'ssd:novo', category: 'ssd', title: offer.title, values: {}, offers: [offer] };
  const disk: BuildItem = { key: 'ssd:atual', title: 'SSD atual', specs: {}, offers: [], current: true };
  const next = productBuildChoice({ ssd: disk }, page).next!;
  expect(buildDrives(next).map(({ key }) => key)).toEqual([disk.key, page.key]);
  expect(productBuildChoice(next, page)).toEqual({ status: 'selected' });
  expect(productBuildChoice({ ssd: disk, extraDrives: Array(MAX_BUILD_DRIVES - 1).fill(disk) }, page)).toEqual({ status: 'full' });
});

it('usa o mesmo cabeçalho com a marca Upgradezin no produto e no comparador', () => {
  vi.stubGlobal('location', { search: '' });
  try {
    const header = (html: string) => html.match(/<header\b[\s\S]*?<\/header>/)?.[0];
    const comparison = header(renderToStaticMarkup(createElement(ComparisonPage)));
    expect(comparison).toMatch(/href="\/"[^>]*>Upgradezin<span/);
    const product = header(renderToStaticMarkup(createElement(ProductView, { productKey: 'cpu:1' })));
    expect(product).toMatch(/href="\/"[^>]*>Upgradezin<span/);
    expect(comparison).toMatch(/Upgradezin[\s\S]*Voltar à busca[\s\S]*Comparar peças/);
    // As abas já dizem que é a comparação: o cabeçalho fica sem título, como o do produto.
    expect(comparison).not.toMatch(/<h1\b/);
    expect(product).toMatch(/Upgradezin[\s\S]*Voltar à busca[\s\S]*Comparar peças/);
    for (const markup of [product, comparison]) expect(markup).toMatch(/<header[^>]*class="[^"]*sticky top-0/);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('aponta Voltar à busca para a categoria, inclusive nas páginas das demais peças', () => {
  for (const category of ['cpu', 'gpu', 'motherboard', 'ram', 'ssd', 'psu', 'cooler', 'case'] as const) {
    const html = renderToStaticMarkup(createElement(CatalogHeader, { category }));
    expect(html).toMatch(new RegExp(`href="/\\?categoria=${category}"[^>]*>[\\s\\S]*?Voltar à busca`));
  }
});

it('preserva a ordem e todas as chaves únicas na URL, mesmo acima do limite anterior', () => {
  const url = new URL(compareUrl(['gpu:A B', 'gpu:A B', 'id:7', 'xyz/8', 'quarta']), 'https://app.example');
  expect(compareKeys(url.searchParams)).toEqual(['gpu:A B', 'id:7', 'xyz/8', 'quarta']);
  const keys = Array.from({ length: 30 }, (_, index) => `gpu:${index}`);
  expect(compareKeys(new URL(compareUrl(keys), url).searchParams)).toEqual(keys);
});

it('abre a categoria do atalho e reconhece o link com as mesmas peças em outra ordem', () => {
  expect(searchCategoryFromUrl('?categoria=gpu')).toBe('gpu');
  expect(searchCategoryFromUrl('?categoria=cpu')).toBe('cpu');
  expect(searchCategoryFromUrl('?categoria=desconhecida')).toBeUndefined();
  expect(sameKeys(['gpu:1', 'cpu:2'], ['cpu:2', 'gpu:1'])).toBe(true);
  expect(sameKeys(['gpu:1'], ['gpu:1', 'cpu:2'])).toBe(false);
});

it('leva cada tela do app para a URL e de volta', () => {
  const screens = [
    { kind: 'home' }, { kind: 'category', category: 'gpu' }, { kind: 'build' }, { kind: 'pc' },
    { kind: 'budget', mode: 'full' }, { kind: 'budget', mode: 'upgrade' },
  ] as const;
  expect(screens.map(screenUrl)).toEqual(['/', '/?categoria=gpu', '/montagem', '/gargalo', '/orcamento', '/orcamento?modo=upgrade']);
  for (const screen of screens.slice(1)) {
    const url = new URL(screenUrl(screen), 'https://app.example');
    expect(screenFromUrl(url)).toEqual(screen);
  }
  expect(screenFromUrl({ pathname: '/', search: '' })).toBeUndefined();
  expect(screenFromUrl({ pathname: '/montagem/', search: '' })).toEqual({ kind: 'build' });
  expect(screenFromUrl({ pathname: '/', search: '?categoria=desconhecida' })).toBeUndefined();
});

it('separa CPU, GPU e placa-mãe e mantém todos os produtos em cada grupo', () => {
  const part = (category: ProductPage['category'], key: string): ProductPage => ({ category, key, title: key, values: {}, offers: [] });
  const gpu = [1, 2, 3, 4].map((n) => part('gpu', `gpu:${n}`));
  const cpu = part('cpu', 'cpu:1');
  const board = part('motherboard', 'motherboard:1');
  expect([...groupComparison([gpu[0]!, cpu, board, ...gpu.slice(1)])]).toEqual([
    ['gpu', gpu], ['cpu', [cpu]], ['motherboard', [board]],
  ]);
});

it('calcula desempenho por real com o preço à vista da própria loja em estoque', () => {
  const offer = { store: 's1', inStock: true, priceCash: 2000, specs: { gpuModel: 'RX 6600' } } as Offer;
  const page: ProductPage = {
    key: 'gpu:1', category: 'gpu', title: 'RX 6600', values: {},
    offers: [{ ...offer, priceCash: 1000, marketplace: true }, { ...offer, priceCash: 1200, inStock: false }, offer],
  };
  const metric = comparisonMetrics(page);
  expect(metric.score).toBeGreaterThan(0);
  expect(metric.price).toBe(2000);
  expect(metric.value).toBe(metric.score! / 2);
  expect(comparisonMetrics({ ...page, offers: [] })).toMatchObject({ score: undefined, price: undefined, value: undefined });
  expect(relativeGain(125, 100)).toBe(25);
  expect(relativeGain(100, undefined)).toBeUndefined();
});

it('usa o preço salvo mais recente de oferta própria esgotada na nota, sem tratá-lo como preço de compra', () => {
  const offer = { store: 's1', inStock: false, priceCash: 6999.99, collectedAt: '2026-12-11T10:00:00Z',
    specs: { gpuModel: 'RTX 4070 Ti Super' } } as Offer;
  const page: ProductPage = { key: 'gpu:1', category: 'gpu', title: 'RTX 4070 Ti Super', values: {}, offers: [
    { ...offer, priceCash: 5000, collectedAt: '2026-12-10T10:00:00Z' }, offer,
    { ...offer, priceCash: 3000, marketplace: true, collectedAt: '2026-12-11T11:00:00Z' },
    { ...offer, priceCash: 0, collectedAt: '2026-12-11T12:00:00Z' },
  ] };
  const { ranked, lowestPrice, lowestComparisonPrice } = rankComparison([page]);
  expect(ranked[0]).toMatchObject({ score: 212, savedPrice: 6999.99, price: undefined, best: undefined, overall: 100 });
  expect(ranked[0]?.value).toBeCloseTo(212 / 6999.99 * 1000);
  expect(lowestPrice).toBe(Infinity);
  expect(lowestComparisonPrice).toBe(6999.99);
});

it('classifica por nota ponderada e deixa peças sem dados completos sem nota', () => {
  const gpu = (key: string, gpuModel: string, priceCash: number, inStock = true): ProductPage => ({
    key, category: 'gpu', title: key, values: {},
    offers: [{ store: 's1', specs: { gpuModel }, inStock, priceCash } as Offer],
  });
  const value = gpu('valor', 'RX 6600', 950);
  const fast = gpu('veloz', 'RTX 4070', 3000);
  const unavailable = gpu('esgotada', 'RTX 4090', 0, false);
  const { ranked, topScore, topValue, lowestPrice } = rankComparison([value, unavailable, fast]);
  expect(ranked.map(({ page }) => page.key)).toEqual(['veloz', 'valor', 'esgotada']);
  expect(ranked[0]?.overall).toBeCloseTo(75 * ranked[0]!.score! / topScore + 25 * ranked[0]!.value! / topValue);
  expect(ranked[1]?.value).toBe(topValue);
  expect(ranked[2]?.overall).toBeUndefined();
  expect(lowestPrice).toBe(950);
  expect(rankComparison([fast, unavailable, value], 'price').ranked.map(({ page }) => page.key)).toEqual(['valor', 'veloz', 'esgotada']);
  expect(rankComparison([value, fast, unavailable], 'score').ranked.map(({ page }) => page.key)).toEqual(['esgotada', 'veloz', 'valor']);
  expect(rankComparison([fast, unavailable, value], 'value').ranked.map(({ page }) => page.key)).toEqual(['valor', 'veloz', 'esgotada']);
});

it('ordena a RTX 4070 Super esgotada pelo preço registrado mais recente e pelo valor calculado', () => {
  const offer = { store: 's2', inStock: false, priceCash: 6199.99, collectedAt: '2026-12-11T04:52:06.229Z',
    specs: { gpuModel: 'RTX 4070 Super' } } as Offer;
  const prime: ProductPage = { key: 'gpu:PRIMERTX4070SO12G', category: 'gpu', title: 'RTX 4070 Super Prime', values: {}, offers: [
    { ...offer, store: 's3', priceCash: 5399.90, collectedAt: '2026-11-20T23:36:52.854Z' }, offer,
  ] };
  const slow: ProductPage = { ...prime, key: 'gpu:5060ti', offers: [{ ...offer, inStock: true, priceCash: 5899.99, specs: { gpuModel: 'RTX 5060 Ti' } }] };
  const expensive: ProductPage = { ...prime, key: 'gpu:5070', offers: [{ ...offer, inStock: true, priceCash: 6299.99, specs: { gpuModel: 'RTX 5070' } }] };
  const pages = [slow, expensive, prime];
  const { ranked, lowestPrice } = rankComparison(pages, 'value');
  expect(ranked.map(({ page }) => page.key)).toEqual([expensive.key, prime.key, slow.key]);
  expect(ranked[1]).toMatchObject({ savedPrice: 6199.99, score: 185, overall: expect.any(Number) });
  expect(ranked[1]?.value).toBeCloseTo(29.84);
  expect(rankComparison(pages, 'price').ranked.map(({ page }) => page.key)).toEqual([slow.key, prime.key, expensive.key]);
  expect(lowestPrice).toBe(5899.99);
});

it('mostra família e modelo em vez do título comercial, quando identificados', () => {
  const page: ProductPage = { key: 'cpu:1', title: 'Processador AMD Ryzen 7 7800X3D AM5, Box', category: 'cpu', values: {}, offers: [] };
  expect(comparisonName(page, { cpuLine: 'Ryzen 7', cpuModel: '7800X3D' })).toBe('Ryzen 7 7800X3D');
  expect(comparisonName(page, {})).toBe(page.title);
  expect(comparisonName({ ...page, category: 'gpu' }, { gpuModel: 'RTX 3060', vram: 12 })).toBe('RTX 3060 12 GB');
});

it('mede a troca no índice do PC, mantendo a outra peça, e deixa a estimativa vazia se falta referência', () => {
  const pc = parseCpuzReport(amd)!;
  const computer = comparisonComputer(pc, '1080p', 144);
  const newGpu = (gpuModel: string) => {
    const page: ProductPage = { key: gpuModel, category: 'gpu', title: gpuModel, values: {}, offers: [] };
    return { page, ...comparisonMetrics(page), specs: { gpuModel } };
  };
  expect(computer.baseline).toBeGreaterThan(0);
  expect(computer.withPart(newGpu('RX 6600'))).toBe(computer.baseline);
  expect(computer.withPart(newGpu('RTX 4070'))).toBeGreaterThan(computer.baseline!);
  expect(computer.withPart(newGpu('Desconhecida'))).toBeUndefined();
});

it('mostra o que precisa mudar na plataforma, sem supor compatibilidade quando faltam dados', () => {
  const pc = parseCpuzReport(amd)!;
  expect(comparisonCpuCompatibility(pc, { cpuBrand: 'amd', cpuLine: 'Ryzen 7', cpuModel: '7800X3D', socket: 'AM5' })).toEqual({
    status: 'Requer mudança de plataforma', parts: 'Placa-mãe AM5 + DDR5',
  });
  expect(comparisonCpuCompatibility(pc, pc.cpu!.specs)).toEqual({ status: 'Compatível', parts: 'Nenhum' });
  expect(comparisonCpuCompatibility(pc, {})).toEqual({ status: 'Compatibilidade a confirmar', parts: 'A confirmar' });
});

it('esconde a contagem do comparador enquanto nenhuma peça foi escolhida', async () => {
  const { CompareLink } = await import('./components/CompareControls.tsx');
  const html = renderToStaticMarkup(createElement(CompareLink));
  expect(html).toContain('aria-label="Comparar peças"');
  expect(html).not.toContain('tabular-nums');
});

it('trata o link do cabeçalho como a própria seleção, para remover uma peça atualizar a página', async () => {
  const { sharedFromUrl } = await import('./components/ComparisonPage.tsx');
  expect(sharedFromUrl('?peca=gpu%3A1&peca=cpu%3A2', ['cpu:2', 'gpu:1'])).toBeNull();
  expect(sharedFromUrl('', ['gpu:1'])).toBeNull();
  expect(sharedFromUrl('?peca=gpu%3A9', ['gpu:1'])).toEqual(['gpu:9']);
});

it('mantém as abas de processadores e placas de vídeo mesmo sem peças', () => {
  vi.stubGlobal('location', { search: '' });
  try {
    const html = renderToStaticMarkup(createElement(ComparisonPage));
    expect(html).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*>[\s\S]*?Processadores <span[^>]*>0<\/span>/);
    expect(html).toMatch(/role="tab"[^>]*aria-selected="false"[^>]*>[\s\S]*?Placas de vídeo <span[^>]*>0<\/span>/);
    expect(html).toContain('Nenhum processador na comparação.');
    expect(html).toContain('Nenhuma placa de vídeo na comparação.');
    expect(html).not.toMatch(/Limpar /);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('tem título na página e os quatro atalhos no cabeçalho, com a montagem por link', () => {
  vi.stubGlobal('location', { search: '' });
  try {
    const html = renderToStaticMarkup(createElement(ComparisonPage));
    expect(html).toMatch(/<h1 class="text-2xl font-bold tracking-tight sm:text-3xl">Comparar peças<\/h1>/);
    const header = html.match(/<header\b[\s\S]*?<\/header>/)?.[0] ?? '';
    expect(header).toContain('Meu PC');
    expect(header).toMatch(/<a class="[^"]*accent-control[^"]*" aria-current="page" href="\/comparar"[^>]*aria-label="Comparar peças"/);
    expect(header).toMatch(/<a href="\/montagem" aria-label="Montagem"/);
    // Na página do produto, Comparar não fica ativo.
    const product = renderToStaticMarkup(createElement(CatalogHeader, { category: 'gpu' }));
    expect(product).not.toContain('aria-current="page"');
  } finally {
    vi.unstubAllGlobals();
  }
});
