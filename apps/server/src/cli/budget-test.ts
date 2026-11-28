import { mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BUILD_SLOTS, STORES, budgetInstrument, budgetReference, effectiveCash, prepareBudget, type BudgetInstrumentReport, type BudgetMode, type BudgetOffer, type BudgetOption, type BudgetPlan, type BudgetProfile, type BudgetRequest, type Build, type BuildSlot, type StoreId } from '@upgradezin/shared';
import { budgetOffers, budgetPlan } from '../budget.ts';
import { openDb, type Db } from '../db/db.ts';
import { backup, DatabaseSync } from '../db/sqlite.ts';
import { rereadSheets } from '../prices/sheets.ts';

const BUDGETS = [5000, 8000, 12000, 15000];
const MODES = ['buyable', 'ideal'] as const;
const PROFILES = ['games', 'mixed'] as const;
const RESOLUTIONS = ['1080p', '1440p', '4k'] as const;
const REFRESH_RATES = [60, 144];
// Menor valor aceito pela API, usado só para pedir ao motor o mínimo que monta.
const PROBE_BUDGET = 100;

export function budgetScenarios() {
  return (['minimum', ...BUDGETS] as const).flatMap((budgetTier) =>
    MODES.flatMap((mode) => PROFILES.flatMap((profile) =>
      RESOLUTIONS.flatMap((res) => REFRESH_RATES.map((hz) => ({ budgetTier, mode, profile, res, hz }))),
    )),
  );
}

export function resolveBudgetScenario({ budgetTier, ...inputs }: ReturnType<typeof budgetScenarios>[number], evaluate: (request: BudgetRequest) => BudgetPlan) {
  const request = { ...inputs, budget: budgetTier === 'minimum' ? PROBE_BUDGET : budgetTier };
  const plan = evaluate(request);
  if (budgetTier !== 'minimum') return { request, plan, minimumBrl: plan.minTotal ?? null };
  const minimumBrl = plan.status === 'ok' ? request.budget : plan.minTotal ?? null;
  if (minimumBrl === null || minimumBrl === request.budget) return { request, plan, minimumBrl };
  const atMinimum = { ...request, budget: minimumBrl };
  return { request: atMinimum, plan: evaluate(atMinimum), minimumBrl };
}

/**
 * Por que cada opção está na lista (a 1ª é a recomendada): maior desempenho no valor, melhor custo-benefício, mais barata,
 * outra placa de vídeo ou processador, mais memória ou SSD, acima do valor. Calculado só dos números das opções.
 */
export function classifyOptions(options: BudgetOption[]): string[][] {
  const [first] = options;
  if (!first) return [];
  const inBudget = options.filter((o) => !o.stretch && o.total > 0);
  const index = (o: BudgetOption) => o.objective ?? o.fps;
  const top = Math.max(...inBudget.map(index));
  const bestValue = Math.max(...inBudget.map((o) => index(o) / o.total));
  const ram = (o: BudgetOption) => (o.parts.ram?.offer.specs.ramCapacity ?? 0) * (o.parts.ram?.qty ?? 1);
  const ssd = (o: BudgetOption) => o.parts.ssd?.offer.specs.ssdCapacity ?? 0;
  return options.map((o, i) => {
    const tags: string[] = i === 0 ? ['recomendada'] : [];
    if (o.stretch) tags.push('acima-do-valor');
    else {
      if (index(o) === top) tags.push('maior-desempenho');
      if (index(o) / o.total === bestValue) tags.push('custo-beneficio');
    }
    if (i > 0) {
      if (o.total <= first.total * 0.95) tags.push('mais-barata');
      if (o.parts.gpu?.offer.specs.gpuModel !== first.parts.gpu?.offer.specs.gpuModel) tags.push('outra-placa-de-video');
      if (o.parts.cpu?.offer.specs.cpuModel !== first.parts.cpu?.offer.specs.cpuModel) tags.push('outro-processador');
      if (ram(o) > ram(first)) tags.push('mais-memoria');
      if (ssd(o) > ssd(first)) tags.push('mais-ssd');
    }
    return tags;
  });
}

/**
 * Upgrade: custo (só o que compra), peças reaproveitadas, configuração final e índice antes e depois. V7: cada peça final com a
 * origem (comprada, mantida ou somada), as unidades, a capacidade por unidade e o total (a V6 escrevia a capacidade de um pente
 * da memória atual, "8 GB" para 2 × 8 GB). A memória e o armazenamento finais vêm do motor (`final`), a mesma fonte da avaliação.
 */
function upgradeReport(option: BudgetOption, request: BudgetRequest) {
  const owned = request.owned;
  if (!owned) return null;
  const name = (specs: Record<string, unknown> | undefined) => specs ? [specs.cpuLine, specs.cpuModel, specs.gpuModel, specs.chipset, specs.watts && `${specs.watts} W`].filter(Boolean).join(' ') || null : null;
  const ramAdded = option.notes.includes('ram-added');
  const final = Object.fromEntries(BUILD_SLOTS.map((slot) => {
    const part = option.parts[slot];
    const mine = owned[slot];
    if (!part && !mine) return [slot, null];
    if (slot === 'ram') {
      const bought = part ? { unitGb: part.offer.specs.ramCapacity ?? null, quantity: part.qty ?? 1, modulesPerUnit: part.offer.specs.ramModules ?? null } : null;
      const kept = mine && (!part || ramAdded) ? { unitGb: mine.specs.ramCapacity ?? null, quantity: mine.qty ?? 1, modulesPerUnit: mine.specs.ramModules ?? null } : null;
      return [slot, { source: part ? (ramAdded ? 'added' : 'bought') : mine ? 'kept' : null, title: part?.offer.title ?? null, bought, kept,
        totalGb: option.final?.ramGb ?? null, modules: option.final?.ramModules ?? null }];
    }
    if (slot === 'ssd') return [slot, { source: part ? 'bought' : mine ? 'kept' : null, title: part?.offer.title ?? null, drives: option.final?.drives ?? [], totalGb: option.final?.storageGb ?? null }];
    return [slot, part ? { source: 'bought', title: part.offer.title, quantity: part.qty ?? 1 } : mine ? { source: 'kept', title: name(mine.specs as Record<string, unknown>), quantity: mine.qty ?? 1 } : null];
  }));
  return {
    costBrl: option.total,
    reused: BUILD_SLOTS.filter((slot) => owned[slot] && !option.parts[slot]),
    final,
    indexBefore: option.gain !== undefined && option.objective !== undefined ? Math.round((option.objective / (1 + option.gain)) * 100) / 100 : null,
    indexAfter: option.objective ?? null,
  };
}

export function reportOption(option: BudgetOption, request: BudgetRequest, classification: string[] = [], reference?: BudgetOption, current?: BudgetPlan['current']) {
  const violations: string[] = [];
  if (option.total > request.budget && !option.stretch) violations.push('over-budget');
  if (option.issues.some((issue) => issue.level === 'error')) violations.push('incompatible');

  const parts = Object.fromEntries(BUILD_SLOTS.map((slot) => {
    const part = option.parts[slot];
    if (!part) return [slot, null];
    if (request.mode === 'buyable' && (!part.offer.inStock || part.reference)) violations.push(`unavailable:${slot}`);
    return [slot, {
      title: part.offer.title,
      productKey: part.offer.productKey ?? null,
      storeId: part.reference ? null : part.offer.store,
      storeSku: part.reference ? null : part.offer.storeSku,
      quantity: part.qty ?? 1,
      totalBrl: part.price,
      inStock: part.offer.inStock,
      priceSource: part.reference ? 'history' : 'offer',
      observedAt: part.reference?.at ?? part.offer.collectedAt,
      specs: part.offer.specs,
    }];
  }));
  return {
    totalBrl: option.total,
    remainingBrl: Math.round((request.budget - option.total) * 100) / 100,
    stretch: option.stretch === true,
    performance: { combinedIndex: option.fps, gain: option.gain ?? null, objectiveIndex: option.objective ?? null, workIndex: option.work ?? null, cpuIndex: option.cpu ?? null, gpuIndex: option.gpu ?? null, cpuGpuRatio: option.ratio ?? null },
    parts,
    notes: option.notes,
    issues: option.issues,
    violations,
    classification,
    evaluation: evaluation(option, request, reference, current),
    upgrade: upgradeReport(option, request),
  };
}

/**
 * Métricas comuns para comparar versões do motor, separadas da função interna de otimização (V6).
 * - Desempenho e custo: índice final e índice por R$ 1.000. No upgrade, o índice por real usa só o ganho (o PC já tinha o
 *   desempenho de antes; a V5 dividia o índice inteiro pelo custo da compra).
 * - Upgrade: antes e depois, ganho absoluto e percentual, ganho por R$ 1.000, utilidade antes e depois e o ganho de utilidade,
 *   custo só das peças compradas.
 * - Memória e armazenamento da configuração final, com o que fica no upgrade (GB do produto × unidades; a V5 dava null
 *   quando a peça era reaproveitada).
 * - `marginal`: contra a recomendada (alternativas), quanto o índice muda por R$ 1.000 a mais ou a menos.
 */
export function evaluation(option: BudgetOption, request: BudgetRequest, reference?: BudgetOption, current?: BudgetPlan['current']) {
  const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
  const index = option.objective ?? option.fps;
  const owned = request.owned;
  const ownedRam = owned?.ram?.specs.ramCapacity ? owned.ram.specs.ramCapacity * (owned.ram.qty ?? 1) : null;
  const ownedStorage = owned ? [owned.ssd, ...(owned.extraDrives ?? [])].reduce((t, d) => t + (d?.specs.ssdCapacity ?? 0), 0) || null : null;
  const boughtRam = option.parts.ram ? (option.parts.ram.offer.specs.ramCapacity ?? 0) * (option.parts.ram.qty ?? 1) : null;
  const boughtSsd = option.parts.ssd?.offer.specs.ssdCapacity ?? null;
  const ramGb = option.final?.ramGb ?? boughtRam ?? ownedRam;
  const ssdGb = option.final?.storageGb ?? boughtSsd ?? ownedStorage;
  const refIndex = reference ? reference.objective ?? reference.fps : undefined;
  const dCost = reference ? option.total - reference.total : 0;
  const before = current?.objective;
  const gain = before !== undefined ? index - before : undefined;
  const checks = option.checks ?? [];
  const technicalGain = current?.technicalUtility !== undefined && option.technicalUtility !== undefined ? round(option.technicalUtility - current.technicalUtility, 4) : null;
  return {
    utility: option.utility ?? null,
    // V7: utilidade técnica (sem custo) e os componentes das duas.
    technicalUtility: option.technicalUtility ?? null,
    utilityParts: option.utilityParts ?? null,
    reason: option.reason ?? null,
    objectivePerKBrl: option.total > 0 ? round((gain ?? index) / (option.total / 1000)) : null,
    ramGb,
    ramModules: option.final?.ramModules ?? null,
    ssdGb,
    storageKind: option.final?.storageKind ?? null,
    drives: option.final?.drives ?? null,
    unknownCapacity: option.final?.unknown ?? [],
    adequacy: option.adequacy ?? null,
    // V7: verificações e origem da informação (declared, reference, estimate, missing), mais a compatibilidade física.
    checks,
    basisCount: Object.fromEntries((['declared', 'reference', 'estimate', 'missing'] as const).map((b) => [b, checks.filter((c) => c.basis === b).length])),
    compatibility: option.compatibility ?? null,
    upgrade: before !== undefined && gain !== undefined && current ? {
      objectiveBefore: before,
      objectiveAfter: index,
      gainAbsolute: round(gain),
      gainPct: before > 0 ? round((index / before - 1) * 100, 1) : null,
      gainPerKBrl: option.total > 0 ? round(gain / (option.total / 1000)) : null,
      utilityBefore: current.utility,
      utilityAfter: option.utility ?? null,
      // Ganho da utilidade econômica (pode ser negativo numa melhoria só de capacidade: o custo entra e o índice não sobe).
      utilityGain: option.utility !== undefined ? round(option.utility - current.utility, 4) : null,
      // V7: ganho técnico (a mesma base antes e depois; não cai pelo custo) e o retorno técnico por R$ 1.000 investidos.
      technicalBefore: current.technicalUtility ?? null,
      technicalAfter: option.technicalUtility ?? null,
      technicalGain,
      technicalReturnPerKBrl: technicalGain !== null && option.total > 0 ? round(technicalGain / (option.total / 1000), 4) : null,
      purchaseBrl: option.total,
      boughtRamGb: boughtRam,
      boughtSsdGb: boughtSsd,
    } : null,
    marginal: reference && refIndex ? {
      objectivePct: round((index / refIndex - 1) * 100, 1),
      costPct: round((option.total / reference.total - 1) * 100, 1),
      objectivePerExtraKBrl: dCost !== 0 ? round((index - refIndex) / (dCost / 1000)) : null,
    } : null,
  };
}

function loadAuditOffers(db: Db, now: number, stores: StoreId[]) {
  return new Map(MODES.map((mode) => [
    mode, new Map(BUILD_SLOTS.map((slot) => [slot, budgetOffers(db, slot, mode, stores, now)])),
  ]));
}

function runMatrix(db: Db, now: number, stores: StoreId[]) {
  const byMode = loadAuditOffers(db, now, stores);
  const evaluate = (request: BudgetRequest) => {
    const result = budgetPlan(request, (slot: BuildSlot, mode) => byMode.get(mode)?.get(slot) ?? [], now);
    if (!result.ok) throw new Error(result.error);
    return result.plan;
  };
  const scenarios = budgetScenarios().map((scenario) => {
    const { request, plan, minimumBrl } = resolveBudgetScenario(scenario, evaluate);
    return {
      id: [scenario.budgetTier, request.mode, request.profile, request.res, request.hz].join('-'),
      budgetTier: scenario.budgetTier,
      request,
      status: plan.status,
      minimumBrl,
      recommendation: plan.status === 'ok' ? reportOption(plan, request) : null,
      alternatives: plan.alternatives.map((option) => reportOption(option, request, [], plan, plan.current)),
    };
  });
  return {
    schemaVersion: 2,
    scope: 'full-pc',
    currency: 'BRL',
    catalogAsOf: new Date(now).toISOString(),
    activeStores: stores,
    offersByMode: Object.fromEntries(MODES.map((mode) => [
      mode, Object.fromEntries(BUILD_SLOTS.map((slot) => [
        slot, { current: byMode.get(mode)!.get(slot)!.filter((offer) => offer.inStock).length, historical: byMode.get(mode)!.get(slot)!.filter((offer) => !!offer.reference).length },
      ])),
    ])),
    totals: {
      scenarios: scenarios.length,
      byStatus: Object.fromEntries(['ok', 'too-low', 'no-data', 'no-gain'].map((status) => [status, scenarios.filter((scenario) => scenario.status === status).length])),
      violations: scenarios.flatMap((scenario) => [scenario.recommendation, ...scenario.alternatives]).reduce((n, option) => n + (option?.violations.length ?? 0), 0),
    },
    scenarios,
  };
}

// V6: além dos degraus de R$ 500 até R$ 30 mil, os orçamentos extremos (R$ 40, 50, 75 e 100 mil).
const AUDIT_BUDGETS = [...Array.from({ length: 57 }, (_, i) => 2000 + i * 500), 40000, 50000, 75000, 100000];
const AUDIT_PROFILES = ['games', 'mixed', 'productivity'] as const;
const AUDIT_RATES = [60, 144, 165, 240];
type AuditCatalog = Partial<Record<BuildSlot, BudgetOffer[]>>;

function optionIds(option: BudgetOption) {
  return Object.fromEntries(BUILD_SLOTS.map((slot) => {
    const o = option.parts[slot]?.offer;
    return [slot, o ? o.productKey ?? `${o.store}:${o.storeSku}` : null];
  }));
}

function auditResult(request: BudgetRequest, plan: BudgetPlan, elapsedMs?: number) {
  const presented = plan.status === 'ok' ? Math.max(...[plan, ...plan.alternatives].filter((o) => !o.stretch).map((o) => o.objective ?? o.fps)) : null;
  return {
    id: [request.budget, request.mode, request.profile, request.res, request.hz].join('-'),
    request,
    status: plan.status,
    minimumBrl: plan.minTotal ?? null,
    bestObjective: plan.bestObjective ?? null,
    // V6: o maior índice entre as opções mostradas (dentro do valor) e a diferença para o melhor encontrado.
    bestPresented: presented,
    bestGapPct: presented !== null && plan.bestObjective ? Math.round((plan.bestObjective / presented - 1) * 1000) / 10 : null,
    current: plan.current ?? null,
    search: plan.stats ?? null,
    elapsedMs: elapsedMs ?? null,
    ...(() => {
      const options = plan.status === 'ok' ? [plan, ...plan.alternatives] : [];
      const tags = classifyOptions(options);
      return {
        recommendation: plan.status === 'ok' ? reportOption(plan, request, tags[0], undefined, plan.current) : null,
        alternatives: plan.alternatives.map((option, i) => reportOption(option, request, tags[i + 1], plan, plan.current)),
      };
    })(),
  };
}

/** Descontos incidem sobre o preço efetivo observado, mantendo ficha, identidade e estoque reais. */
export function simulatedPrice(offer: BudgetOffer, percent: number, now: number): BudgetOffer {
  const scale = (price: number) => Math.round(price * (100 + percent)) / 100;
  return { ...offer, priceCash: offer.inStock ? scale(effectiveCash(offer, now)) : offer.priceCash, coupon: undefined,
    ...(offer.reference && { reference: { ...offer.reference, price: scale(offer.reference.price) } }) };
}

/** Percentil (0 a 1) de uma lista de tempos, pelo método do vizinho mais próximo; lista vazia dá 0. */
export function percentile(values: number[], p: number) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
}

/** V8: resumo de tempos (mediana, P95, P99, máximo) para comparar versões do motor. */
export function timingSummary(values: number[]) {
  return { count: values.length, median: percentile(values, 0.5), p95: percentile(values, 0.95), p99: percentile(values, 0.99), max: values.length ? Math.max(...values) : 0 };
}

function runExpanded(db: Db, now: number, stores: StoreId[], instrument = false) {
  // V8: com `--instrument`, o motor registra o tempo por etapa e os contadores (cache, validações, podas) por grupo.
  const collector = instrument ? budgetInstrument() : undefined;
  const offers = loadAuditOffers(db, now, stores);
  const catalogOf = (mode: BudgetMode): AuditCatalog => Object.fromEntries(offers.get(mode)!);
  const scenarios: ReturnType<typeof auditResult>[] = [];
  const boundaries: { below: ReturnType<typeof auditResult>; above: ReturnType<typeof auditResult> }[] = [];
  const discarded: { id: string; reason: string; option: ReturnType<typeof reportOption> | null; checks?: NonNullable<BudgetPlan['audit']>['rejectedBuilds'] }[] = [];
  /** A sequência de cada grupo (modo, perfil, tela) pelos orçamentos: recomendada, melhor índice e onde o melhor caiu. */
  const progression: {
    group: { mode: BudgetMode; profile: BudgetProfile; res: BudgetRequest['res']; hz: number };
    points: { budget: number; status: string; totalBrl: number | null; objectiveIndex: number | null; bestObjective: number | null; gamingIndex: number | null; workIndex: number | null }[];
    bestDecreases: { budget: number; before: number; after: number }[];
    /** V6: tempo de preparo do motor do grupo (a primeira chamada monta as combinações) e a memória usada a mais. */
    prepareMs: number;
    heapDeltaMb: number;
    /**
     * V8: preparo das combinações (prepareBudget) separado da primeira chamada (cache frio: ordenações e índices preguiçosos) e
     * a mediana das outras (cache aquecido); memória (heap, RSS e externa) antes e depois do grupo; etapas e contadores do motor
     * quando `--instrument`.
     */
    buildMs: number;
    coldMs: number;
    warmMedianMs: number;
    memoryMb: { heapBefore: number; heapAfter: number; rssAfter: number; externalAfter: number };
    instrument: BudgetInstrumentReport | null;
  }[] = [];
  const mb = (n: number) => Math.round(n / 1048576);
  for (const mode of MODES) for (const profile of AUDIT_PROFILES) for (const res of RESOLUTIONS) for (const hz of AUDIT_RATES) {
    const inputs = { mode, profile, res, hz };
    const heapBefore = process.memoryUsage().heapUsed;
    const prepared = performance.now();
    collector?.reset();
    const evaluate = prepareBudget(inputs, catalogOf(mode), now, collector);
    const buildMs = Math.round(performance.now() - prepared);
    const series: (typeof progression)[number] = { group: inputs, points: [], bestDecreases: [], prepareMs: 0, heapDeltaMb: 0, buildMs, coldMs: 0, warmMedianMs: 0,
      memoryMb: { heapBefore: mb(heapBefore), heapAfter: 0, rssAfter: 0, externalAfter: 0 }, instrument: null };
    const warm: number[] = [];
    progression.push(series);
    let previous: number | undefined;
    let previousPlan: BudgetPlan | undefined;
    let previousBudget: number | undefined;
    let probedChange = false;
    const mainParts = (p: BudgetPlan) => [p.status, p.parts.cpu?.offer.specs.cpuModel, p.parts.gpu?.offer.specs.gpuModel].join('|');
    for (const budget of AUDIT_BUDGETS) {
      const request = { ...inputs, budget };
      const started = performance.now();
      const plan = evaluate(budget);
      const elapsed = Math.round((performance.now() - started) * 10) / 10;
      if (budget === AUDIT_BUDGETS[0]) {
        series.prepareMs = Math.round(performance.now() - prepared);
        series.heapDeltaMb = Math.round((process.memoryUsage().heapUsed - heapBefore) / 1048576);
        series.coldMs = elapsed;
      } else warm.push(elapsed);
      const score = plan.bestObjective;
      if (previous !== undefined && (score === undefined || score + 0.000001 < previous)) {
        series.bestDecreases.push({ budget, before: previous, after: score ?? 0 });
      }
      series.points.push({ budget, status: plan.status, totalBrl: plan.status === 'ok' ? plan.total : null, objectiveIndex: plan.status === 'ok' ? plan.objective ?? null : null,
        bestObjective: score ?? null, gamingIndex: plan.status === 'ok' ? plan.fps : null, workIndex: plan.status === 'ok' ? plan.work ?? null : null });
      const row = auditResult(request, plan, elapsed);
      if (previousPlan && previousBudget !== undefined && mainParts(previousPlan) !== mainParts(plan) &&
        (previousPlan.status !== 'ok' || !probedChange)) {
        if (previousPlan.status === 'ok') probedChange = true;
        const original = mainParts(previousPlan);
        let low = previousBudget * 100;
        let high = budget * 100;
        while (high - low > 1) {
          const mid = Math.floor((low + high) / 2);
          if (mainParts(evaluate(mid / 100, 'primary')) === original) low = mid;
          else high = mid;
        }
        const before = { ...inputs, budget: low / 100 };
        const after = { ...inputs, budget: high / 100 };
        boundaries.push({ below: auditResult(before, evaluate(before.budget)), above: auditResult(after, evaluate(after.budget)) });
      }
      const fell = previousPlan && plan.status === 'ok' && previousPlan.status === 'ok' && (plan.objective ?? 0) + 0.01 < (previousPlan.objective ?? 0);
      const costWithoutGain = previousPlan && plan.status === 'ok' && previousPlan.status === 'ok' && plan.total > previousPlan.total + 1 &&
        (plan.objective ?? 0) <= (previousPlan.objective ?? 0) * 1.01;
      if (fell || costWithoutGain || (plan.status === 'no-data' && budget === AUDIT_BUDGETS.at(-1))) {
        const audit = evaluate(budget, true).audit;
        const stronger = audit?.strongerWithinBudget;
        const beyond = audit?.betterOutsideBudget;
        discarded.push({ id: row.id, reason: stronger ? 'better-score-within-budget-ranked-lower' : beyond ? 'better-score-over-budget' : 'no-higher-score-candidate',
          option: stronger ? reportOption(stronger, request) : beyond ? reportOption(beyond, request) : null, checks: audit?.rejectedBuilds });
      }
      previous = score;
      previousPlan = plan;
      previousBudget = budget;
      scenarios.push(row);
    }
    series.warmMedianMs = percentile(warm, 0.5);
    const memory = process.memoryUsage();
    series.memoryMb = { ...series.memoryMb, heapAfter: mb(memory.heapUsed), rssAfter: mb(memory.rss), externalAfter: mb(memory.external) };
    series.instrument = collector?.report() ?? null;
    // A cada 12 grupos (antes, a cada 684 cenários: com os orçamentos extremos, o grupo tem 61 e a conta nunca fechava).
    if (progression.length % 12 === 0) console.log(`${scenarios.length} cenários de orçamento concluídos (${progression.length} de ${MODES.length * AUDIT_PROFILES.length * RESOLUTIONS.length * AUDIT_RATES.length} grupos)`);
  }

  const sensitivity: { id: string; baseline: ReturnType<typeof auditResult>; result: ReturnType<typeof auditResult>; effect?: Record<string, unknown> }[] = [];
  const taste = { res: '1440p', hz: 144, budget: 12000, profile: 'games' } as const;
  for (const mode of MODES) {
    const catalog = catalogOf(mode);
    const request = { ...taste, mode };
    const plan = prepareBudget(request, catalog, now)(request.budget);
    const baseline = auditResult(request, plan);
    const ids = optionIds(plan);
    const mostSelected = (slot: BuildSlot) => {
      const counts = new Map<string, number>();
      for (const scenario of scenarios) {
        const part = scenario.recommendation?.parts[slot];
        if (scenario.request.mode !== mode || !part) continue;
        const key = part.productKey ?? (part.storeId && part.storeSku ? `${part.storeId}:${part.storeSku}` : null);
        if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    };
    const run = (id: string, input: BudgetRequest, pool: AuditCatalog, target?: BuildSlot) => {
      const started = performance.now();
      const changed = prepareBudget(input, pool, now)(input.budget);
      const elapsed = Math.round(performance.now() - started);
      const picked = optionIds(changed);
      const retained = target && ids[target] ? [changed, ...changed.alternatives].some((o) => optionIds(o)[target] === ids[target]) : undefined;
      const effect = { sameParts: JSON.stringify(ids) === JSON.stringify(picked), retainedInOptions: retained ?? null,
        totalDeltaBrl: plan.status === 'ok' && changed.status === 'ok' ? Math.round((changed.total - plan.total) * 100) / 100 : null,
        objectiveDelta: changed.bestObjective !== undefined && plan.bestObjective !== undefined ? changed.bestObjective - plan.bestObjective : null };
      sensitivity.push({ id: `${mode}-${id}`, baseline, result: auditResult(input, changed, elapsed), effect });
    };
    for (const slot of BUILD_SLOTS) {
      const items = catalog[slot] ?? [];
      for (const percent of [-30, -20, -10, 10, 20, 30]) {
        run(`price-${slot}-${percent}`, request, { ...catalog, [slot]: items.map((o) => simulatedPrice(o, percent, now)) }, slot);
      }
      const key = ids[slot];
      const identity = (o: BudgetOffer) => o.productKey ?? `${o.store}:${o.storeSku}`;
      if (key) run(`promotion-${slot}`, request, { ...catalog, [slot]: items.map((o) => identity(o) === key ? simulatedPrice(o, -20, now) : o) }, slot);
      const popular = mostSelected(slot);
      if (popular) run(`remove-${slot}`, request, { ...catalog, [slot]: items.filter((o) => identity(o) !== popular) }, slot);
    }
    // Usa uma GPU alternativa real e aproxima seu preço do modelo principal por promoção simulada.
    const mainGpu = plan.parts.gpu;
    const otherGpu = mainGpu && (catalog.gpu ?? [])
      .filter((o) => o.specs.gpuModel && o.specs.gpuModel !== mainGpu.offer.specs.gpuModel && (o.inStock || o.reference))
      .map((o) => ({ offer: o, price: o.inStock ? effectiveCash(o, now) : o.reference!.price }))
      .filter((o) => o.price > 0)
      .sort((a, b) => Math.abs(a.price - mainGpu.price) - Math.abs(b.price - mainGpu.price))[0];
    if (mainGpu && otherGpu) {
      const percent = (mainGpu.price * 0.99 / otherGpu.price - 1) * 100;
      const key = otherGpu.offer.productKey ?? `${otherGpu.offer.store}:${otherGpu.offer.storeSku}`;
      run('near-price-gpu', request, { ...catalog, gpu: catalog.gpu?.map((o) =>
        (o.productKey ?? `${o.store}:${o.storeSku}`) === key ? simulatedPrice(o, percent, now) : o) });
    }
    const incomplete = (o: BudgetOffer, slot: BuildSlot): BudgetOffer => {
      const specs = { ...o.specs };
      if (slot === 'gpu') delete specs.gpuLength;
      if (slot === 'case') { delete specs.caseMaxGpu; delete specs.caseMaxCooler; delete specs.caseRadiators; }
      if (slot === 'motherboard') { delete specs.memorySlots; delete specs.m2Slots; }
      if (slot === 'cpu') { delete specs.cores; delete specs.threads; }
      return { ...o, specs, sheet: undefined };
    };
    run('missing-data', request, Object.fromEntries(BUILD_SLOTS.map((slot) => [slot, (catalog[slot] ?? []).map((o) => incomplete(o, slot))])));
    run('contradictory-psu', request, { ...catalog, psu: catalog.psu?.map((o) => o.specs.pcie5
      ? { ...o, sheet: { ...o.sheet, pcie16: 0 } } : o) });
    run('contradictory-board', request, { ...catalog, motherboard: catalog.motherboard?.map((o) => o.specs.m2Slots
      ? { ...o, specs: { ...o.specs, m2Slots: 0 } } : o) });
    for (const cpu of ['amd', 'intel'] as const) for (const gpu of ['amd', 'intel', 'nvidia'] as const) {
      run(`prefer-${cpu}-${gpu}`, { ...request, preferences: { cpu, gpu } }, catalog);
    }
    for (const graphics of ['integrated', 'dedicated'] as const) for (const profile of AUDIT_PROFILES) {
      run(`graphics-${graphics}-${profile}`, { ...request, graphics, profile }, catalog);
    }
    // V6: todos os subperfis de produtividade (e o uso misto com cada um), no pedido de referência e num orçamento alto.
    for (const workload of [undefined, 'cpu', 'dev', 'video', 'gpu', 'ai'] as const) for (const profile of ['productivity', 'mixed'] as const) {
      for (const budget of [request.budget, 30000]) run(`workload-${profile}-${workload ?? 'general'}-${budget}`, { ...request, profile, budget, ...(workload && { workload }) }, catalog);
    }
    // V6: exigência de fabricante (a preferência já está acima).
    for (const cpu of ['amd', 'intel'] as const) run(`require-cpu-${cpu}`, { ...request, requiredBrands: { cpu } }, catalog);
    for (const gpu of ['amd', 'intel', 'nvidia'] as const) run(`require-gpu-${gpu}`, { ...request, requiredBrands: { gpu } }, catalog);
    // V7: preferência sem nenhum produto da marca (a preferência não pode travar a montagem) e exigência impossível (sem a marca:
    // o motor diz que não há como montar, nunca entrega outra marca).
    for (const gpu of ['amd', 'intel', 'nvidia'] as const) {
      const without = { ...catalog, gpu: (catalog.gpu ?? []).filter((o) => o.specs.gpuMaker !== gpu) };
      run(`prefer-unavailable-gpu-${gpu}`, { ...request, preferences: { gpu } }, without);
      run(`require-infeasible-gpu-${gpu}`, { ...request, requiredBrands: { gpu } }, without);
    }
    for (const cpu of ['amd', 'intel'] as const) {
      const without = { ...catalog, cpu: (catalog.cpu ?? []).filter((o) => o.specs.cpuBrand !== cpu) };
      run(`prefer-unavailable-cpu-${cpu}`, { ...request, preferences: { cpu } }, without);
      run(`require-infeasible-cpu-${cpu}`, { ...request, requiredBrands: { cpu } }, without);
    }
    // V7: capacidade em orçamentos altos por carga (mais de 32 GB e de 2 TB só quando a utilidade justifica; nada obrigatório).
    for (const workload of ['cpu', 'dev', 'video', 'gpu', 'ai'] as const) for (const budget of [50000, 100000]) {
      run(`capacity-${workload}-${budget}`, { ...request, profile: 'productivity', workload, budget }, catalog);
    }
    // V6: orçamentos extremos no pedido de referência.
    for (const budget of [40000, 50000, 75000, 100000]) run(`extreme-${budget}`, { ...request, budget }, catalog);
    for (const [level, baseBudget, graphics] of [['old', 3000, 'integrated'], ['mid', 6500, 'dedicated'], ['high', 15000, 'dedicated']] as const) {
      const origin = prepareBudget({ ...request, graphics }, catalog, now)(baseBudget);
      if (origin.status !== 'ok') continue;
      const owned: Build = Object.fromEntries(Object.entries(origin.parts).map(([slot, part]) => [slot, { specs: part.offer.specs, qty: part.qty, current: true }]));
      // V6: o mesmo PC com pouca memória e SSD SATA pequeno (peças compatíveis, mas inadequadas), para medir os upgrades
      // complementares e o reaproveitamento.
      const thin: Build = { ...owned,
        ...(owned.ram && { ram: { specs: { ...owned.ram.specs, ramCapacity: 8, ramModules: 1 }, qty: 1, current: true } }),
        ssd: { specs: { ssdInterface: 'sata', ssdForm: '2.5', ssdCapacity: 480 }, current: true } };
      for (const profile of AUDIT_PROFILES) {
        run(`upgrade-${level}-${profile}`, { ...request, owned, budget: 4000, profile }, catalog);
        run(`upgrade-full-${level}-${profile}`, { ...request, owned, budget: 15000, profile }, catalog);
        for (const budget of [50000, 100000]) run(`upgrade-extreme-${level}-${profile}-${budget}`, { ...request, owned, budget, profile }, catalog);
        for (const budget of [3000, 15000]) run(`upgrade-thin-${level}-${profile}-${budget}`, { ...request, owned: thin, budget, profile }, catalog);
      }
    }
  }
  // V7: distância da solução ótima num catálogo reduzido (6 processadores e 6 placas de vídeo reais, espalhados pelo preço; as
  // outras peças inteiras), contra a busca exaustiva por pares (budgetReference).
  console.log(`${sensitivity.length} cenários de sensibilidade concluídos; referência exaustiva no catálogo reduzido...`);
  const reference = MODES.flatMap((mode) => {
    const catalog = reducedCatalog(catalogOf(mode), 6, now);
    return (['games', 'mixed', 'productivity'] as const).map((profile) => {
      const request = { mode, profile, res: '1440p' as const, hz: 144 };
      const started = performance.now();
      const points = budgetReference(request, catalog, REFERENCE_BUDGETS, now);
      return { group: request, catalog: Object.fromEntries(BUILD_SLOTS.map((slot) => [slot, catalog[slot]?.length ?? 0])), elapsedMs: Math.round(performance.now() - started), points };
    });
  });
  const results = [...scenarios, ...sensitivity.map((test) => test.result), ...boundaries.flatMap(({ below, above }) => [below, above])];
  // V8: tempos agregados (os cenários da progressão; a sensibilidade prepara o motor a cada pedido, então fica à parte).
  const timing = {
    scenarios: timingSummary(scenarios.map((s) => s.elapsedMs ?? 0)),
    sensitivity: timingSummary(sensitivity.map((s) => s.result.elapsedMs ?? 0)),
    prepare: timingSummary(progression.map((g) => g.prepareMs)),
    build: timingSummary(progression.map((g) => g.buildMs)),
    cold: timingSummary(progression.map((g) => g.coldMs)),
    warmMedian: timingSummary(progression.map((g) => g.warmMedianMs)),
    heapDeltaMb: timingSummary(progression.map((g) => g.heapDeltaMb)),
    candidates: timingSummary(scenarios.map((s) => s.search?.candidates ?? 0)),
  };
  return {
    schemaVersion: 4,
    scope: 'expanded',
    currency: 'BRL',
    catalogAsOf: new Date(now).toISOString(),
    activeStores: stores,
    timing,
    totals: { scenarios: scenarios.length, sensitivity: sensitivity.length, boundaries: boundaries.length,
      byStatus: Object.fromEntries(['ok', 'too-low', 'no-data', 'no-gain'].map((s) => [s, results.filter((r) => r.status === s).length])),
      violations: results.reduce((n, r) => n + [r.recommendation, ...r.alternatives].reduce((m, o) => m + (o?.violations.length ?? 0), 0), 0) },
    progression,
    boundaries,
    discarded,
    scenarios,
    sensitivity,
    reference,
  };
}

const REFERENCE_BUDGETS = [3000, 5000, 8000, 12000, 20000, 30000, 50000];

/** O mínimo de um resultado do relatório que a comparação lê (serve para relatórios de versões anteriores). */
interface ComparableOption { totalBrl: number; performance: { objectiveIndex: number | null }; parts: Record<string, { productKey: string | null; storeSku?: string | null; quantity?: number } | null>; evaluation?: { utility?: number | null; reason?: string | null } }
interface ComparableResult { id: string; status: string; recommendation: ComparableOption | null; alternatives: ComparableOption[] }

/**
 * V8: compara dois relatórios expandidos (por exemplo, V7 e V8 no mesmo banco e com os mesmos parâmetros): para cada cenário e
 * teste de sensibilidade com o mesmo id, se o status, as peças da recomendada e as alternativas (peças e motivo) são iguais, e
 * as diferenças de total, índice e utilidade quando não são. Otimização só computacional deve dar zero diferenças.
 */
export function compareReports(before: { scenarios: ComparableResult[]; sensitivity: { id: string; result: ComparableResult }[] },
  after: { scenarios: ComparableResult[]; sensitivity: { id: string; result: ComparableResult }[] }) {
  const partsKey = (o: ComparableOption | null) => o ? JSON.stringify(Object.entries(o.parts).map(([slot, p]) => [slot, p?.productKey ?? p?.storeSku ?? null, p?.quantity ?? null])) : null;
  const altKey = (list: ComparableOption[]) => JSON.stringify(list.map((o) => [partsKey(o), o.evaluation?.reason ?? null]));
  const index = (r: typeof before) => new Map([...r.scenarios.map((s) => [`scenario:${s.id}`, s] as const), ...r.sensitivity.map((s) => [`sensitivity:${s.id}`, s.result] as const)]);
  const a = index(before);
  const b = index(after);
  const differences: { id: string; status: [string, string]; totalDelta: number | null; objectiveDelta: number | null; utilityDelta: number | null; sameAlternatives: boolean }[] = [];
  let matched = 0;
  let sameRecommendation = 0;
  let sameAlternatives = 0;
  for (const [id, x] of a) {
    const y = b.get(id);
    if (!y) continue;
    matched++;
    const recSame = x.status === y.status && partsKey(x.recommendation) === partsKey(y.recommendation);
    const altSame = altKey(x.alternatives) === altKey(y.alternatives);
    if (recSame) sameRecommendation++;
    if (altSame) sameAlternatives++;
    if (!recSame || !altSame) {
      const delta = (f: (o: ComparableOption) => number | null | undefined) => {
        const p = x.recommendation ? f(x.recommendation) : null;
        const q = y.recommendation ? f(y.recommendation) : null;
        return typeof p === 'number' && typeof q === 'number' ? Math.round((q - p) * 10000) / 10000 : null;
      };
      differences.push({ id, status: [x.status, y.status], totalDelta: delta((o) => o.totalBrl), objectiveDelta: delta((o) => o.performance.objectiveIndex),
        utilityDelta: delta((o) => o.evaluation?.utility), sameAlternatives: altSame });
    }
  }
  return { matched, onlyBefore: [...a.keys()].filter((k) => !b.has(k)).length, onlyAfter: [...b.keys()].filter((k) => !a.has(k)).length,
    sameRecommendation, sameAlternatives, differences: differences.length, examples: differences.slice(0, 200) };
}

/**
 * V7: catálogo reduzido para a referência exaustiva: `count` processadores e `count` placas de vídeo (produtos distintos,
 * espalhados do mais barato ao mais caro), as outras peças inteiras. Determinístico.
 */
export function reducedCatalog(catalog: AuditCatalog, count: number, now: number): AuditCatalog {
  const spread = (list: BudgetOffer[] | undefined) => {
    const price = (o: BudgetOffer) => o.inStock ? effectiveCash(o, now) : o.reference?.price ?? Infinity;
    const by = new Map<string, BudgetOffer>();
    for (const o of list ?? []) {
      const key = o.productKey ?? `${o.store}:${o.storeSku}`;
      const p = by.get(key);
      if (!p || price(o) < price(p)) by.set(key, o);
    }
    const unique = [...by.values()].filter((o) => Number.isFinite(price(o))).sort((a, b) => price(a) - price(b) || (a.productKey ?? '').localeCompare(b.productKey ?? ''));
    if (unique.length <= count) return unique.map((o) => o.productKey ?? `${o.store}:${o.storeSku}`);
    return Array.from({ length: count }, (_, i) => unique[Math.round((i * (unique.length - 1)) / (count - 1))]!).map((o) => o.productKey ?? `${o.store}:${o.storeSku}`);
  };
  const keep = (slot: 'cpu' | 'gpu') => {
    const keys = new Set(spread(catalog[slot]));
    return (catalog[slot] ?? []).filter((o) => keys.has(o.productKey ?? `${o.store}:${o.storeSku}`));
  };
  return { ...catalog, cpu: keep('cpu'), gpu: keep('gpu') };
}

async function main() {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  // V8: --instrument (tempo por etapa e contadores do motor por grupo) e --compare=<relatório anterior> (diferenças nas
  // recomendações; só no modo expandido).
  const { values } = parseArgs({ options: { db: { type: 'string' }, output: { type: 'string' }, expanded: { type: 'boolean' }, 'reread-sheets': { type: 'boolean' },
    instrument: { type: 'boolean' }, compare: { type: 'string' } } });
  const dbPath = resolve(root, values.db ?? 'data/upgradezin.db');
  const output = resolve(root, values.output ?? (values.expanded ? '.vitest/budget-expanded.json' : '.vitest/budget-full-pc.json'));
  const sourcePath = await realpath(dbPath);
  const outputPath = await realpath(output).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return output;
  });
  if (outputPath === sourcePath) throw new Error('O arquivo de saída precisa ser diferente do banco.');

  const temp = await mkdtemp(join(tmpdir(), 'upgradezin-budget-'));
  const snapshotPath = join(temp, 'catalog.db');
  let db: Db | undefined;
  try {
    const source = new DatabaseSync(dbPath, { readOnly: true });
    try { await backup(source, snapshotPath); } finally { source.close(); }
    // O mesmo leitor de fichas do servidor pode preparar tabelas. Isso acontece só na cópia temporária.
    db = openDb(snapshotPath);
    if (values['reread-sheets']) rereadSheets(db);
    const { latest } = db.prepare('SELECT max(last_seen_at) AS latest FROM listings').get() as { latest: string | null };
    const now = Date.parse(latest ?? '');
    if (!Number.isFinite(now)) throw new Error('O banco não tem anúncios com uma data de coleta válida.');
    const configured = db.prepare('SELECT id FROM store_configs WHERE enabled = 1').all();
    const stores = STORES.filter((id) => configured.some((row) => row.id === id));
    const report = values.expanded ? runExpanded(db, now, stores, values.instrument === true) : runMatrix(db, now, stores);
    if (values.expanded && values.compare && 'sensitivity' in report) {
      const previous = JSON.parse(await readFile(resolve(root, values.compare), 'utf8')) as Parameters<typeof compareReports>[0];
      Object.assign(report, { comparison: { against: values.compare, ...compareReports(previous, report) } });
    }
    await mkdir(dirname(output), { recursive: true });
    const staging = `${output}.${process.pid}.tmp`;
    await writeFile(staging, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
    await rename(staging, output);
    console.log(`${report.totals.scenarios} cenários em ${output}`);
    console.log(report.totals);
    if (report.totals.violations) process.exitCode = 1;
  } finally {
    db?.close();
    await Promise.all(['', '-wal', '-shm', '-journal'].map((suffix) => rm(snapshotPath + suffix, { force: true })));
    await rmdir(temp);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
