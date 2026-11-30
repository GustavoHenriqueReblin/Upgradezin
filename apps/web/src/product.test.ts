import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { productPath, type Offer, type ProductPage } from '@upgradezin/shared';
import { completedProductPriceStatus, productHeading, productHref, productKeyFromUrl, refreshProductPrices, splitOffers } from './product.ts';
import { ProductContent } from './components/ProductPage.tsx';
import { ProductDetail } from './admin/ProductsPanel.tsx';

describe('conferência de preço', () => {
  const result = { page: { key: 'psu:teste', category: 'psu', title: 'Fonte', values: {}, offers: [] } satisfies ProductPage, checked: 0 };
  it('encerra a conferência parcial sem aviso e confirma quando todas as ofertas foram conferidas', () => {
    const page = { ...result.page, offers: [{ store: 's1' }, { store: 's2' }] as Offer[] };
    expect(completedProductPriceStatus({ page, checked: 1 })).toBe('idle');
    expect(completedProductPriceStatus({ page, checked: 2 })).toBe('checked');
  });
  it.each([
    { chunks: [], activity: [] },
    { chunks: ['data: {"act', 'ive":true}\n\ndata: {"active":false}\n\n'], activity: [[true], [false]] },
  ])('avisa a tela somente quando recebe atividade da consulta', async ({ chunks, activity }) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of [...chunks, `data: ${JSON.stringify(result)}\n\n`]) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
    const onActivity = vi.fn();
    try {
      expect(await refreshProductPrices(result.page.key, new AbortController().signal, onActivity)).toEqual(result);
      expect(onActivity.mock.calls).toEqual(activity);
    } finally {
      fetch.mockRestore();
    }
  });
});

describe('endereço da página do produto', () => {
  it('lê a chave codificada (ida e volta com productPath); outros endereços e código quebrado, nada', () => {
    expect(productKeyFromUrl(productPath('ssd:SDSSDA3N2T00G26'))).toBe('ssd:SDSSDA3N2T00G26');
    expect(productKeyFromUrl('/produto/id%3A42/')).toBe('id:42');
    expect(productKeyFromUrl('/produto/')).toBeNull();
    expect(productKeyFromUrl('/produto/a/b')).toBeNull();
    expect(productKeyFromUrl('/admin')).toBeNull();
    expect(productKeyFromUrl('/produto/%E0%A4%A')).toBeNull();
  });
});

describe('ofertas da página do produto', () => {
  const o = (store: 's1' | 's2' | 's3', sku: string, priceCash: number, extra: Partial<Offer> = {}): Offer =>
    ({ store, storeSku: sku, priceCash, inStock: true, marketplace: false, openbox: false, ...extra }) as Offer;

  it('só da própria loja e novo na lista; produto aberto e outros vendedores à parte; melhor preço e histórico sem eles', () => {
    const offers = [
      o('s3', 'aberto', 1549.99, { openbox: true }),
      o('s1', 'parceiro', 2199, { marketplace: true }),
      o('s1', 'parceiro-2', 2428.04, { marketplace: true, inStock: false }),
      o('s3', 'esgotado', 2819.99, { inStock: false }),
      o('s2', 'novo', 2649.99),
    ];
    const s = splitOffers(offers);
    expect(s.main.map((x) => x.storeSku)).toEqual(['novo', 'esgotado']);
    expect(s.available.map((x) => x.storeSku)).toEqual(['novo']);
    expect(s.soldOut.map((x) => x.storeSku)).toEqual(['esgotado']);
    expect(s.others.map((x) => x.storeSku)).toEqual(['aberto', 'parceiro', 'parceiro-2']);
    expect(s.best?.storeSku).toBe('novo');
    expect(s.othersInStock).toBe(2);
    expect(s.history.map((x) => x.storeSku)).toEqual(['novo', 'esgotado']);
  });

  it('sem oferta da própria loja em estoque: sem melhor preço; sem nenhuma da própria loja, o histórico usa as outras', () => {
    const none = splitOffers([o('s3', 'esgotado', 100, { inStock: false }), o('s1', 'p', 90, { marketplace: true })]);
    expect(none.best).toBeUndefined();
    expect(none.available).toEqual([]);
    expect(none.soldOut.map((x) => x.storeSku)).toEqual(['esgotado']);
    const only = splitOffers([o('s1', 'p', 90, { marketplace: true })]);
    expect(only.main).toEqual([]);
    expect(only.history.map((x) => x.storeSku)).toEqual(['p']);
  });
});

it('mostra o modelo do processador, compara as ofertas em estoque e recolhe as demais acima da ficha', () => {
  const title = 'Processador AMD Ryzen 5 5500 3.6GHz, 6-Cores 12-Threads, AM4, Sem Vídeo Integrado';
  const best = {
    store: 's2', storeSku: '1', title, priceCash: 499.99, priceCard: 588.22, inStock: true, openbox: false, marketplace: false,
    url: 'https://s2.example/1', collectedAt: new Date().toISOString(), specs: { socket: 'AM4', cores: 6, threads: 12, igpu: false },
  } as Offer;
  const page: ProductPage = {
    key: 'cpu:5500', category: 'cpu', title, values: {}, image: '/cpu.png',
    offers: [
      best,
      { ...best, store: 's1', storeSku: '2', url: 'https://s1.example/2', priceCash: 599.99 },
      { ...best, storeSku: '3', url: 'https://s2.example/3', inStock: false },
      { ...best, storeSku: '4', url: 'https://s2.example/4', openbox: true, priceCash: 399.99 },
    ],
  };
  expect(productHeading(page, best)).toEqual({
    title: 'AMD Ryzen 5 5500', highlights: ['AM4', '6 núcleos / 12 threads', 'Sem vídeo integrado'],
  });
  const html = renderToStaticMarkup(createElement(ProductContent, { page, build: {}, onBuildChange: () => {} }));
  expect(html).toContain('Comparar preços');
  expect(html).toMatch(/<div class="flex flex-wrap items-center gap-2 lg:col-start-1 lg:row-start-2"><button[^>]*>[\s\S]*?Adicionar à montagem/);
  expect(html.match(/href="https:\/\/s2\.example\/1"/g)).toHaveLength(2); // Bloco de compra e primeira linha da comparação.
  expect(html).toMatch(/\+R\$\s100,00 à vista/);
  expect(html).toMatch(/<details[^>]*>[\s\S]*?Ofertas esgotadas/);
  expect(html).toMatch(/<details[^>]*>[\s\S]*?Produto aberto e outros vendedores/);
  expect(html.indexOf('Comparar preços')).toBeLessThan(html.indexOf('Ficha técnica'));
});

it('abre a página pública pelo ID do produto no anúncio expandido do admin', () => {
  const html = renderToStaticMarkup(createElement(ProductDetail, {
    p: { store: 's3', sku: '24330', productId: 'ram:KF556C36BBE8', title: 'Kingston Fury Beast', url: 'https://s3.example/24330',
      category: 'ram', price: 100, inStock: true, specs: {}, firstSeenAt: '2026-11-19T00:00:00Z', lastSeenAt: '2026-11-29T00:00:00Z' },
    names: new Map(),
  }));
  expect(html).toMatch(/href="\/produto\/ram%3AKF556C36BBE8"[^>]*>Ver página do produto/);
  expect(html).toContain('href="https://s3.example/24330"');
});

describe('card → página do produto', () => {
  const o = (productKey?: string) => ({ store: 's1', storeSku: '1', productKey }) as Offer;
  it('a chave da melhor oferta; sem ela, a de outra oferta do grupo; nenhuma: sem link', () => {
    expect(productHref({ best: o('gpu:ABC'), offers: [o('gpu:ABC')] })).toBe('/produto/gpu%3AABC');
    expect(productHref({ best: o(), offers: [o(), o('id:7')] })).toBe('/produto/id%3A7');
    expect(productHref({ best: o(), offers: [o()] })).toBeUndefined();
  });
});
