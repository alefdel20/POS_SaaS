// Expected cash in the drawer = opening float + net cash of the day (cash_real).
// Rounded to cents so a cash count that matches shows exactly 0, not 1e-13.
const toCents = (value: number) => Math.round((Number(value) || 0) * 100) / 100;

export function computeCashCount(openingCash: number, cashReal: number, countedTotal: number) {
  const expected = toCents(toCents(openingCash) + toCents(cashReal));
  return { expected, difference: toCents(toCents(countedTotal) - expected) };
}
