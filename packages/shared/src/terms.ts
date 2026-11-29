import { stripAccents } from './normalize.ts';
import { CATEGORY_DEFS, CHIPSETS, CPU_LINES, FORM_FACTORS, GPU_MAKER_QUERY, MEMORY_TYPES, RAM_CAPACITIES, SOCKETS, type CategoryId, type FormFactor, type Specs } from './types.ts';

/** Potências de fonte mais comuns no varejo (as do formulário de fonte). */
export const PSU_POWERS = [450, 500, 550, 600, 650, 700, 750, 800, 850, 1000, 1200];

/** Termos de SSD, cooler e gabinete: a busca é pela interface/tipo/formato; capacidade, radiador etc. filtram o resultado. */
export const SSD_TERMS = { nvme: 'SSD NVMe', sata: 'SSD SATA' } as const;
export const COOLER_TERMS = { air: 'Air Cooler', water: 'Water Cooler' } as const;
export const CASE_TERMS = { 'mini-itx': 'Gabinete Mini ITX', matx: 'Gabinete Micro ATX', atx: 'Gabinete ATX', eatx: 'Gabinete E-ATX' } as const;
/** Gabinete sem formato escolhido. */
export const CASE_ANY = CATEGORY_DEFS.case.name;

/** Termo genérico de placa de vídeo (mais de um fabricante na mesma busca). */
export const GPU_ANY_QUERY = CATEGORY_DEFS.gpu.query;

const categoryPlurals: Record<CategoryId, string> = {
  motherboard: 'placas mae',
  cpu: 'processadores',
  ram: 'memorias ram',
  gpu: 'placas de video',
  psu: 'fontes',
  ssd: 'ssds',
  cooler: 'coolers',
  case: 'gabinetes',
};
const foldCategoryTerm = (term: string) => stripAccents(term).toLowerCase().trim().replace(/[-\s]+/g, ' ');

/** O nome da categoria sozinho pede a listagem da loja, inclusive quando veio do campo de texto. */
export function isCategoryTerm(category: CategoryId, term: string): boolean {
  const normalized = foldCategoryTerm(term);
  const { name, query } = CATEGORY_DEFS[category];
  return normalized === foldCategoryTerm(name) || normalized === query || normalized === categoryPlurals[category];
}

export interface SearchTerm {
  category: CategoryId;
  term: string;
}

/**
 * Termos que a tela de busca pode gerar (apps/web/src/searchPlan.ts). O banco filtra pelas specs
 * (termMatches). Na busca ao vivo, os termos específicos também podem ir às lojas.
 */
export function allSearchTerms(): SearchTerm[] {
  const out: SearchTerm[] = [];
  const add = (category: CategoryId, terms: string[]) => out.push(...terms.map((term) => ({ category, term })));
  add('psu', PSU_POWERS.map((w) => `${w}W`));
  add('motherboard', [...SOCKETS, ...SOCKETS.flatMap((s) => CHIPSETS[s]), ...MEMORY_TYPES.map((m) => m.toUpperCase())]);
  add('cpu', [...CPU_LINES.amd, ...CPU_LINES.intel, ...SOCKETS]);
  add('gpu', [...Object.values(GPU_MAKER_QUERY), GPU_ANY_QUERY]);
  add('ram', MEMORY_TYPES.flatMap((t) => RAM_CAPACITIES.map((c) => `${t.toUpperCase()} ${c}GB`)));
  add('ssd', Object.values(SSD_TERMS));
  add('cooler', Object.values(COOLER_TERMS));
  add('case', [...Object.values(CASE_TERMS), CASE_ANY]);
  return out;
}

let formTerms: Map<string, Set<string>> | undefined;

/**
 * Texto livre aceito na busca nas lojas ("Não achou? Buscar nas lojas" do filtro de texto): de 3 a
 * 60 caracteres, só letras, números, espaço e - + . / (vai para a URL de busca da loja).
 */
export const isTextTerm = (term: string): boolean => /^[\p{L}\p{N}][\p{L}\p{N} +./-]{2,59}$/u.test(term.trim());

/** O termo é um dos que o formulário gera para a categoria (maiúsculas não importam). */
export function isFormTerm(category: CategoryId, term: string): boolean {
  if (!formTerms) {
    formTerms = new Map();
    for (const t of allSearchTerms()) {
      if (!formTerms.has(t.category)) formTerms.set(t.category, new Set());
      formTerms.get(t.category)!.add(t.term.toLowerCase());
    }
  }
  const t = term.trim().toLowerCase();
  // Potência e capacidade que o banco tiver (o formulário mostra as que existem, não só as da lista).
  if (category === 'psu' && /^\d{3,4}w$/.test(t)) return Number(t.slice(0, -1)) >= 200 && Number(t.slice(0, -1)) <= 3000;
  if (category === 'ram' && /^ddr[45] \d{1,3}gb$/.test(t)) return true;
  return !!formTerms.get(category)?.has(t);
}

/**
 * O anúncio é do que o termo procura, pelas specs lidas do título (não pelo texto): "AM4" =
 * encaixe AM4, "Ryzen 7" = linha Ryzen 7, "750W" = 750 W, "DDR4 16GB" = DDR4 de 16 GB… É assim
 * que a busca do site escolhe, no banco, os anúncios de cada termo. Termo fora do formulário: false.
 */
export function termMatches(category: CategoryId, term: string, specs: Specs): boolean {
  if (isCategoryTerm(category, term)) return category !== 'gpu' || !!specs.gpuModel;
  const t = term.trim().toLowerCase();
  const isSocket = (SOCKETS as readonly string[]).some((s) => s.toLowerCase() === t);
  switch (category) {
    case 'psu':
      return /^\d+w$/.test(t) && specs.watts === Number(t.slice(0, -1));
    case 'motherboard':
      if (isSocket) return specs.socket?.toLowerCase() === t;
      if ((MEMORY_TYPES as readonly string[]).includes(t)) return specs.memory === t;
      return specs.chipset?.toLowerCase() === t;
    case 'cpu':
      if (isSocket) return specs.socket?.toLowerCase() === t;
      return specs.cpuLine?.toLowerCase() === t;
    case 'gpu':
      return Object.entries(GPU_MAKER_QUERY).some(([maker, q]) => q.toLowerCase() === t && specs.gpuMaker === maker);
    case 'ram': {
      const m = t.match(/^(ddr\d) (\d+)gb$/);
      return !!m && specs.memory === m[1] && specs.ramCapacity === Number(m[2]);
    }
    case 'ssd':
      return Object.entries(SSD_TERMS).some(([iface, q]) => q.toLowerCase() === t && specs.ssdInterface === iface);
    case 'cooler':
      return Object.entries(COOLER_TERMS).some(([type, q]) => q.toLowerCase() === t && specs.coolerType === type);
    case 'case':
      // "Gabinete ATX" = gabinetes onde uma placa ATX cabe (os que aceitam E-ATX também).
      return Object.entries(CASE_TERMS).some(
        ([ff, q]) => q.toLowerCase() === t && !!specs.caseFormFactor && FORM_FACTORS.indexOf(specs.caseFormFactor) >= FORM_FACTORS.indexOf(ff as FormFactor),
      );
  }
  return false;
}
