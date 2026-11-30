import { expect, it } from 'vitest';
import { toSeries } from './PriceHistory.tsx';

it('liga dias consecutivos e deixa lacunas entre leituras distantes e após a última leitura', () => {
  const first = '2026-11-21T19:00:00.000Z';
  const second = '2026-11-23T12:00:00.000Z';
  const last = '2026-11-24T08:00:00.000Z';
  const base = { priceCash: 400, effectiveCash: 400, inStock: true };
  const result = toSeries({ store: 's3', sku: '1', points: [{ ...base, at: first }, { ...base, at: second }], lastSeenAt: last });
  expect(result?.steps.map(({ from, to }) => [from, to])).toEqual([
    [Date.parse(first), Date.parse(first)],
    [Date.parse(second), Date.parse(last)],
    [Date.parse(last), Date.parse(last)],
  ]);
});
