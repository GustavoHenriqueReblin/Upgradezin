import { prepareBudget, type BudgetOffer, type BudgetOption, type BudgetRequest } from './budget.ts';
import type { BuildSlot } from './compat.ts';

/**
 * V7: referência de validação para o motor de orçamento (docs/ARCHITECTURE.md §17.4). Não é usada pelo produto: serve aos
 * testes e ao relatório do budget-test, em catálogos pequenos.
 *
 * Busca exaustiva pelos pares processador × placa de vídeo: para cada par, o motor roda com o catálogo restrito àquele
 * processador e àquela placa (ou vídeo integrado), e as opções válidas de todos os pares formam o universo de referência.
 * Assim, a escolha entre pares (podas de placas dominadas, dominância, ordem da utilidade, rótulos das alternativas) é
 * conferida contra uma enumeração independente; o complemento dentro de um par (placa-mãe, memória, fonte, SSD, cooler,
 * gabinete) ainda vem da geração de candidatas do motor (limitação documentada).
 *
 * A utilidade de uma opção não depende das outras peças do catálogo (só do índice, do custo, do PC atual, da qualidade e da
 * preferência), então a utilidade de referência é comparável com a do motor no catálogo inteiro.
 */
export interface BudgetReferencePoint {
  budget: number;
  /** Maior índice viável (dentro do valor) entre todos os pares, e o do motor no catálogo inteiro. */
  maxObjective: number | null;
  engineBestObjective: number | null;
  /** Diferença percentual do melhor índice do motor para o de referência (0 = encontrou o ótimo). */
  objectiveGapPct: number | null;
  /** Maior utilidade viável e a da recomendada. */
  maxUtility: number | null;
  recommendedUtility: number | null;
  utilityGap: number | null;
  /** Melhor índice da fronteira de Pareto (custo × índice) com custo até o da recomendada, e a distância até ela (%). */
  frontierObjectiveAtCost: number | null;
  frontierGapPct: number | null;
  /** Índice da alternativa de maior desempenho (ou da recomendada, se for a de maior índice) contra o maior viável. */
  presentedBestGapPct: number | null;
  /** Tamanho da fronteira e do universo. */
  frontierSize: number;
  universe: number;
}

// `|| 0`: a diferença entre o índice arredondado da opção e o bruto do motor pode dar −0,000…, que arredonda para −0.
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d || 0;
const indexOf = (o: Pick<BudgetOption, 'objective' | 'fps'>) => o.objective ?? o.fps;

/** As opções válidas de todos os pares processador × placa de vídeo (e processador com vídeo integrado). */
export function referenceUniverse(req: Omit<BudgetRequest, 'budget'>, offers: Partial<Record<BuildSlot, BudgetOffer[]>>, now: number): BudgetOption[] {
  const key = (o: BudgetOffer) => o.productKey ?? o.modelKey ?? `${o.store}|${o.storeSku}`;
  const group = (list: BudgetOffer[] | undefined) => {
    const by = new Map<string, BudgetOffer[]>();
    for (const o of list ?? []) by.set(key(o), [...(by.get(key(o)) ?? []), o]);
    return [...by.values()];
  };
  const cpus = group(offers.cpu);
  const gpus: (BudgetOffer[] | null)[] = [...group(offers.gpu), null];
  const all: BudgetOption[] = [];
  // Upgrade: o processador e a placa atuais também são "pares" (manter um dos dois).
  const keepCpu = req.owned?.cpu ? [[] as BudgetOffer[]] : [];
  for (const cpu of [...cpus, ...keepCpu]) for (const gpu of gpus) {
    // Sem placa de vídeo na lista: o motor monta com o vídeo integrado (se o pedido aceitar) ou, no upgrade, com a placa atual.
    all.push(...prepareBudget(req, { ...offers, cpu, gpu: gpu ?? [] }, now).options());
  }
  // A mesma opção pode aparecer em mais de um par (vídeo integrado com e sem a lista de placas): uma vez cada.
  const seen = new Set<string>();
  return all.filter((o) => {
    const id = JSON.stringify([o.total, indexOf(o), o.utility, Object.entries(o.parts).map(([slot, p]) => `${slot}:${p?.offer.productKey ?? p?.offer.storeSku}`)]);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** Fronteira de Pareto (custo × índice): nenhuma outra opção custa no máximo o mesmo e rende mais. */
export function paretoFrontier(options: BudgetOption[]): BudgetOption[] {
  const sorted = [...options].sort((a, b) => a.total - b.total || indexOf(b) - indexOf(a));
  const out: BudgetOption[] = [];
  let best = -Infinity;
  for (const o of sorted) {
    if (indexOf(o) > best) {
      out.push(o);
      best = indexOf(o);
    }
  }
  return out;
}

/** Compara o motor no catálogo inteiro com a referência exaustiva, orçamento a orçamento. */
export function budgetReference(req: Omit<BudgetRequest, 'budget'>, offers: Partial<Record<BuildSlot, BudgetOffer[]>>, budgets: number[], now: number): BudgetReferencePoint[] {
  const universe = referenceUniverse(req, offers, now);
  const frontier = paretoFrontier(universe);
  const engine = prepareBudget(req, offers, now);
  return budgets.map((budget) => {
    const feasible = universe.filter((o) => o.total <= budget);
    const plan = engine(budget);
    const maxObjective = feasible.length ? Math.max(...feasible.map(indexOf)) : null;
    const maxUtility = feasible.length ? Math.max(...feasible.map((o) => o.utility ?? -Infinity)) : null;
    const ok = plan.status === 'ok';
    const presented = ok ? Math.max(...[plan, ...plan.alternatives].filter((o) => !o.stretch).map(indexOf)) : null;
    const atCost = ok ? frontier.filter((o) => o.total <= plan.total).at(-1) : undefined;
    return {
      budget,
      maxObjective,
      engineBestObjective: plan.bestObjective ?? null,
      objectiveGapPct: maxObjective && plan.bestObjective ? round((maxObjective / plan.bestObjective - 1) * 100) : null,
      maxUtility: maxUtility !== null ? round(maxUtility, 4) : null,
      recommendedUtility: ok ? plan.utility ?? null : null,
      utilityGap: ok && maxUtility !== null && plan.utility !== undefined ? round(maxUtility - plan.utility, 4) : null,
      frontierObjectiveAtCost: atCost ? indexOf(atCost) : null,
      frontierGapPct: atCost && ok ? round((indexOf(atCost) / indexOf(plan) - 1) * 100) : null,
      presentedBestGapPct: maxObjective && presented ? round((maxObjective / presented - 1) * 100) : null,
      frontierSize: frontier.length,
      universe: universe.length,
    };
  });
}
