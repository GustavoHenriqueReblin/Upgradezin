import { describe, expect, it } from 'vitest';
import type { BudgetOption, BudgetPlan, BudgetRequest, Build, Offer } from '@upgradezin/shared';
import { budgetScenarios, classifyOptions, compareReports, percentile, reportOption, resolveBudgetScenario, simulatedPrice, timingSummary } from './budget-test.ts';

describe('matriz de PC completo', () => {
  it('aplica variação no preço histórico preservando a identidade e a data', () => {
    const reference = { at: '2026-11-24T12:00:00Z', price: 1000 };
    const offer = { store: 's1', storeSku: 'x', modelKey: 'x', title: 'Peça', url: 'https://s1.example/x', seller: 'S1',
      priceCash: 0, inStock: false, marketplace: false, openbox: false, specs: {}, collectedAt: reference.at, reference } as const;
    expect(simulatedPrice(offer, -20, Date.parse(reference.at))).toMatchObject({ storeSku: 'x', inStock: false, reference: { at: reference.at, price: 800 } });
    expect(reference.price).toBe(1000);
  });
  it('gera os 120 cruzamentos únicos, incluindo 24 rodadas no mínimo dinâmico', () => {
    const scenarios = budgetScenarios();
    expect(scenarios).toHaveLength(120);
    expect(new Set(scenarios.map((request) => JSON.stringify(request))).size).toBe(120);
    expect(scenarios.filter((request) => request.budgetTier === 'minimum')).toHaveLength(24);
    expect(scenarios).toContainEqual({ budgetTier: 15000, mode: 'ideal', profile: 'mixed', res: '4k', hz: 144 });
    expect(scenarios).toContainEqual({ budgetTier: 'minimum', mode: 'buyable', profile: 'games', res: '1080p', hz: 60 });
  });

  it('consulta o mínimo do motor para cada modalidade e repete com o valor devolvido', () => {
    const budgets: number[] = [];
    const evaluate = ({ budget, mode }: BudgetRequest): BudgetPlan => {
      budgets.push(budget);
      const minTotal = mode === 'ideal' ? 2411 : 2758;
      return { budget, status: budget < minTotal ? 'too-low' : 'ok', ...(budget < minTotal && { minTotal }),
        total: 0, parts: {}, fps: 0, notes: [], issues: [], alternatives: [] };
    };
    const base = { budgetTier: 'minimum', mode: 'buyable', profile: 'games', res: '1080p', hz: 60 } as const;
    expect(resolveBudgetScenario(base, evaluate)).toMatchObject({ request: { budget: 2758 }, plan: { status: 'ok' }, minimumBrl: 2758 });
    expect(resolveBudgetScenario({ ...base, mode: 'ideal' }, evaluate)).toMatchObject({ request: { budget: 2411 }, plan: { status: 'ok' }, minimumBrl: 2411 });
    expect(budgets).toEqual([100, 2758, 100, 2411]);
  });

  it('mantém os campos de cada peça e sinaliza uma opção comum acima do limite', () => {
    const option = reportOption({ total: 3000, parts: {}, fps: 42, notes: [], issues: [] }, { budget: 2600, res: '1080p', mode: 'buyable' });
    expect(option).toMatchObject({
      totalBrl: 3000, remainingBrl: -400, stretch: false, violations: ['over-budget'],
      performance: { combinedIndex: 42, cpuIndex: null, gpuIndex: null, cpuGpuRatio: null },
      parts: { motherboard: null, cpu: null, ram: null, gpu: null, psu: null, ssd: null, cooler: null, case: null },
    });
  });

  it('classifica cada opção pela vantagem real e exporta o upgrade (custo, reaproveitadas, final, índice antes e depois)', () => {
    const part = (specs: Record<string, unknown>, price: number, title = 'Peça') => ({ price, offer: { title, specs } as unknown as Offer, offers: [] });
    const base = { notes: [], issues: [] };
    const first: BudgetOption = { ...base, total: 5000, fps: 100, objective: 100, parts: { gpu: part({ gpuModel: 'RTX 4070' }, 3000), cpu: part({ cpuModel: '5600' }, 700) } };
    const faster: BudgetOption = { ...base, total: 5600, fps: 110, objective: 110, parts: { gpu: part({ gpuModel: 'RTX 5070' }, 3600), cpu: part({ cpuModel: '5600' }, 700) } };
    const cheaper: BudgetOption = { ...base, total: 4000, fps: 90, objective: 90, parts: { gpu: part({ gpuModel: 'RTX 3060' }, 2000), cpu: part({ cpuModel: '5600' }, 700) } };
    expect(classifyOptions([first, faster, cheaper])).toEqual([
      ['recomendada'],
      ['maior-desempenho', 'outra-placa-de-video'],
      ['custo-beneficio', 'mais-barata', 'outra-placa-de-video'],
    ]);
    const owned: Build = { cpu: { specs: { cpuModel: '5600' } }, gpu: { specs: { gpuModel: 'RX 6600' } }, psu: { specs: { watts: 650 } } };
    const upgrade = reportOption({ ...base, total: 3000, fps: 140, objective: 140, gain: 0.4, parts: { gpu: part({ gpuModel: 'RTX 4070' }, 3000, 'Placa RTX 4070') } },
      { budget: 3500, res: '1080p', mode: 'buyable', owned }).upgrade;
    // V7: cada peça final com a origem e as unidades (antes, só o nome).
    expect(upgrade).toEqual({ costBrl: 3000, reused: ['cpu', 'psu'], indexBefore: 100, indexAfter: 140,
      final: { motherboard: null, cpu: { source: 'kept', title: '5600', quantity: 1 }, ram: null, gpu: { source: 'bought', title: 'Placa RTX 4070', quantity: 1 },
        psu: { source: 'kept', title: '650 W', quantity: 1 }, ssd: null, cooler: null, case: null } });
  });

  it('V7: a memória final do upgrade é o total (2 × 8 GB = 16 GB), igual à avaliação; o kit somado mostra o atual e o comprado', () => {
    const owned: Build = { cpu: { specs: { cpuModel: '5600' } }, ram: { specs: { ramCapacity: 8, ramModules: 1 }, qty: 2 } };
    const kept: BudgetOption = { notes: [], issues: [], total: 3000, fps: 140, objective: 140, parts: {}, final: { ramGb: 16, ramModules: 2 } };
    const report = reportOption(kept, { budget: 3500, res: '1080p', owned });
    expect(report.upgrade?.final.ram).toEqual({ source: 'kept', title: null, bought: null, kept: { unitGb: 8, quantity: 2, modulesPerUnit: 1 }, totalGb: 16, modules: 2 });
    expect(report.evaluation.ramGb).toBe(16);
    const kit = { price: 450, offer: { title: 'Kit 2 × 8 GB', specs: { ramCapacity: 16, ramModules: 2 } } as unknown as Offer, offers: [] };
    const added: BudgetOption = { notes: ['ram-added'], issues: [], total: 450, fps: 140, objective: 140, parts: { ram: kit }, final: { ramGb: 32, ramModules: 4 } };
    const sum = reportOption(added, { budget: 3500, res: '1080p', owned }).upgrade?.final.ram;
    // O kit de 16 GB (2 pentes) não é multiplicado de novo pelos pentes: 16 + 16 = 32.
    expect(sum).toMatchObject({ source: 'added', bought: { unitGb: 16, quantity: 1, modulesPerUnit: 2 }, kept: { unitGb: 8, quantity: 2 }, totalGb: 32, modules: 4 });
  });

  it('V7: utilidade técnica separada da econômica, verificações com a origem e o retorno técnico por R$ 1.000', () => {
    const owned: Build = { cpu: { specs: { cpuModel: '7800X3D' } }, gpu: { specs: { gpuModel: 'RTX 5080' } } };
    const option: BudgetOption = { notes: [], issues: [], total: 1000, fps: 200, objective: 200, parts: {}, utility: 2.0, technicalUtility: 5.4,
      utilityParts: { performance: 5.3, capacity: 0.1, quality: 0, preference: 0, cost: -3.4 }, compatibility: 'unverified',
      checks: [{ part: 'psu', check: 'psu-watts', result: 'estimated', basis: 'reference' }, { part: 'ram', check: 'ram-capacity', result: 'confirmed', basis: 'declared' }] };
    const e = reportOption(option, { budget: 3000, res: '1440p', owned }, [], undefined, { objective: 200, utility: 2.05, technicalUtility: 5.3 }).evaluation;
    expect(e).toMatchObject({ technicalUtility: 5.4, compatibility: 'unverified', basisCount: { declared: 1, reference: 1, estimate: 0, missing: 0 } });
    // A utilidade econômica cai (o custo entra, o índice não sobe), a técnica sobe: são grandezas separadas.
    expect(e.upgrade).toMatchObject({ utilityGain: -0.05, technicalGain: 0.1, technicalReturnPerKBrl: 0.1 });
  });

  it('exporta as métricas comuns: utilidade, índice por R$ 1.000, memória (capacidade × unidades) e o marginal contra a recomendada', () => {
    const ramPart = (cap: number, qty?: number) => ({ price: 500, ...(qty && { qty }), offer: { title: 'Memória', specs: { ramCapacity: cap } } as unknown as Offer, offers: [] });
    const base = { notes: [], issues: [] };
    const first: BudgetOption = { ...base, total: 5000, fps: 100, objective: 100, utility: 1.23, parts: { ram: ramPart(16, 2) } };
    const alt: BudgetOption = { ...base, total: 7000, fps: 110, objective: 110, parts: { ram: ramPart(32) } };
    expect(reportOption(first, { budget: 8000, res: '1080p' }).evaluation).toMatchObject({ utility: 1.23, objectivePerKBrl: 20, ramGb: 32, ssdGb: null, marginal: null, upgrade: null });
    expect(reportOption(alt, { budget: 8000, res: '1080p' }, [], first).evaluation).toMatchObject({
      utility: null, objectivePerKBrl: 15.71, ramGb: 32, ssdGb: null, marginal: { objectivePct: 10, costPct: 40, objectivePerExtraKBrl: 5 },
    });
  });

  it('V8: resumo de tempos (mediana, P95, P99, máximo) pelo vizinho mais próximo', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(timingSummary(values)).toEqual({ count: 100, median: 50, p95: 95, p99: 99, max: 100 });
    expect(percentile([], 0.5)).toBe(0);
    expect(percentile([7], 0.99)).toBe(7);
  });

  it('V8: comparação entre relatórios: iguais dão zero diferenças; peça ou motivo trocado aparece com os deltas', () => {
    const option = (key: string, total: number, reason = 'recommended') => ({ totalBrl: total, performance: { objectiveIndex: 100 }, parts: { gpu: { productKey: key, quantity: 1 } },
      evaluation: { utility: 2, reason } });
    const result = (id: string, rec: ReturnType<typeof option>, alts: ReturnType<typeof option>[] = []) => ({ id, status: 'ok', recommendation: rec, alternatives: alts });
    const v7 = { scenarios: [result('a', option('g1', 5000)), result('b', option('g1', 5000), [option('g2', 4000, 'economy')])], sensitivity: [{ id: 's', result: result('s', option('g3', 9000)) }] };
    expect(compareReports(v7, v7)).toMatchObject({ matched: 3, sameRecommendation: 3, sameAlternatives: 3, differences: 0 });
    const v8 = { scenarios: [result('a', option('g9', 4800)), result('b', option('g1', 5000), [option('g2', 4000, 'value')])], sensitivity: v7.sensitivity };
    const diff = compareReports(v7, v8);
    expect(diff).toMatchObject({ matched: 3, sameRecommendation: 2, sameAlternatives: 2, differences: 2 });
    expect(diff.examples[0]).toMatchObject({ id: 'scenario:a', totalDelta: -200, objectiveDelta: 0, sameAlternatives: true });
  });

  it('upgrade (V6): o índice por real usa só o ganho; antes, depois, utilidade e a memória e o SSD finais com o que fica', () => {
    const owned: Build = {
      cpu: { specs: { cpuModel: '7800X3D' } },
      gpu: { specs: { gpuModel: 'RTX 5080' } },
      ram: { specs: { ramCapacity: 16, ramModules: 2 }, qty: 1 },
      ssd: { specs: { ssdInterface: 'sata', ssdCapacity: 480 } },
    };
    const ssd = { price: 400, offer: { title: 'SSD', specs: { ssdInterface: 'nvme', ssdCapacity: 1000 } } as unknown as Offer, offers: [] };
    // Só um SSD novo (sem ganho de índice): o índice por real é 0, não o índice inteiro do PC dividido pela compra.
    const onlySsd: BudgetOption = { notes: ['keeps-ssd'], issues: [], total: 400, fps: 200, objective: 200, gain: 0, utility: 2.1, parts: { ssd },
      final: { ramGb: 16, storageGb: 1480, storageKind: 'nvme' }, adequacy: { ram: 'insufficient', storage: 'confirmed' } };
    const current = { objective: 200, utility: 2.05 };
    const e = reportOption(onlySsd, { budget: 3000, res: '1440p', owned }, [], undefined, current).evaluation;
    expect(e).toMatchObject({ objectivePerKBrl: 0, ramGb: 16, ssdGb: 1480, storageKind: 'nvme', adequacy: { ram: 'insufficient', storage: 'confirmed' } });
    // V7: os campos técnicos entram no objeto (null aqui: a opção e o PC atual deste teste não trazem a utilidade técnica).
    expect(e.upgrade).toEqual({ objectiveBefore: 200, objectiveAfter: 200, gainAbsolute: 0, gainPct: 0, gainPerKBrl: 0, utilityBefore: 2.05,
      utilityAfter: 2.1, utilityGain: 0.05, technicalBefore: null, technicalAfter: null, technicalGain: null, technicalReturnPerKBrl: null,
      purchaseBrl: 400, boughtRamGb: null, boughtSsdGb: 1000 });
    // Sem o campo final (opção antiga), a memória reaproveitada conta pela ficha (não null).
    const withoutFinal: BudgetOption = { notes: [], issues: [], total: 3000, fps: 260, objective: 260, parts: {} };
    expect(reportOption(withoutFinal, { budget: 3000, res: '1440p', owned }, [], undefined, current).evaluation).toMatchObject({ ramGb: 16, ssdGb: 480, objectivePerKBrl: 20 });
  });
});
