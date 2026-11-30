import { CATEGORY_DEFS, effectiveCash, isOwnRetailOffer, MAX_BUILD_DRIVES, parseCpuModel, productPath, type Offer, type ProductGroup, type ProductPage } from '@upgradezin/shared';
import { buildDrives, editDrive, type BuildItem, type SavedBuild } from './build.ts';

type ProductPriceResult = { page: ProductPage; checked: number };

export function completedProductPriceStatus({ checked, page }: ProductPriceResult): 'checked' | 'idle' {
  return checked >= page.offers.length ? 'checked' : 'idle';
}

export async function refreshProductPrices(key: string, signal: AbortSignal, onActivity: (active: boolean) => void): Promise<ProductPriceResult> {
  const response = await fetch(`/api/products/${encodeURIComponent(key)}/refresh`, {
    method: 'POST', headers: { 'x-product-refresh': '1', accept: 'text/event-stream' }, cache: 'no-store', signal,
  });
  if (!response.ok) throw new Error(String(response.status));
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) return response.json();
  if (!response.body) throw new Error('Resposta sem conteúdo');

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error('Conferência interrompida');
      const lines = (buffer + value).split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const message = JSON.parse(line.slice(6)) as ProductPriceResult | { active: boolean };
        if ('active' in message) onActivity(message.active);
        else return message;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Chave do produto no endereço (/produto/<chave>, codificada como em productPath). null: não é a página do produto. */
export function productKeyFromUrl(path = location.pathname): string | null {
  const m = /^\/produto\/([^/]+)\/?$/.exec(path);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
}

/** Novo e vendido pela própria loja (o padrão da busca: "Só vendido pela própria loja"). */
export const trustedOffer = isOwnRetailOffer;

const byStockThenPrice = (a: Offer, b: Offer) => Number(b.inStock) - Number(a.inStock) || effectiveCash(a) - effectiveCash(b);

/**
 * Ofertas da página do produto: as da própria loja (novo) aparecem; produto aberto e outros vendedores
 * ficam atrás de um botão. O melhor preço e o histórico são só das da própria loja (o histórico usa
 * todas quando o produto não tem nenhuma da própria loja).
 */
export function splitOffers(offers: Offer[]) {
  const main = offers.filter(trustedOffer).sort(byStockThenPrice);
  const others = offers.filter((o) => !trustedOffer(o)).sort(byStockThenPrice);
  const best = main.find((o) => o.inStock);
  return {
    main,
    available: main.filter((o) => o.inStock),
    soldOut: main.filter((o) => !o.inStock),
    others,
    best,
    othersInStock: others.filter((o) => o.inStock).length,
    history: main.length ? main : others,
  };
}

export function productHeading(page: ProductPage, offer?: Offer) {
  const category = CATEGORY_DEFS[page.category].name;
  const name = page.title.toLowerCase().startsWith(`${category.toLowerCase()} `) ? page.title.slice(category.length).trimStart() : page.title;
  const cpu = page.category === 'cpu' ? parseCpuModel(page.title) : undefined;
  const specs = offer?.specs;
  const title = cpu ? `${cpu.brand === 'amd' ? 'AMD' : 'Intel'} ${cpu.line} ${cpu.model}` : name;
  const highlights = cpu ? [
    specs?.socket ?? cpu.socket,
    specs?.cores && specs.threads ? `${specs.cores} núcleos / ${specs.threads} threads` : undefined,
    specs?.igpu === undefined ? undefined : specs.igpu ? 'Com vídeo integrado' : 'Sem vídeo integrado',
  ].filter(Boolean) : [];
  return { title, highlights };
}

/** Página do produto de um card: a da melhor oferta, ou a de qualquer oferta do grupo que o servidor conheça. */
export function productHref(group: Pick<ProductGroup, 'best' | 'offers'>): string | undefined {
  const key = productKeyOf(group);
  return key ? productPath(key) : undefined;
}

export function productKeyOf(group: Pick<ProductGroup, 'best' | 'offers'>): string | undefined {
  return group.best.productKey ?? group.offers.find((o) => o.productKey)?.productKey;
}

export function productBuildChoice(build: SavedBuild, page: ProductPage) {
  const slot = page.category;
  const drives = buildDrives(build);
  const existing = build[slot];
  const items = slot === 'ssd' ? drives : existing ? [existing] : [];
  if (items.some((item) => item.key === page.key || item.offers.some((offer) => offer.productKey === page.key))) {
    return { status: 'selected' as const };
  }
  if (slot === 'ssd' && drives.length >= MAX_BUILD_DRIVES) return { status: 'full' as const };

  const { best, main } = splitOffers(page.offers);
  const offers = main.length ? main : page.offers;
  const offer = best ?? offers[0];
  if (!offer) return { status: 'unavailable' as const };
  const item: BuildItem = { key: page.key, title: page.title, brand: offer.brand, image: page.image, specs: offer.specs, offers };
  if (slot === 'ssd') return { status: 'add' as const, next: editDrive(build, drives.length, item) };
  return { status: existing ? 'replace' as const : 'add' as const, next: { ...build, [slot]: { ...item, qty: existing?.qty } } };
}
