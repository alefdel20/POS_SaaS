function roundTo(value: number, scale: number) {
  const factor = 10 ** scale;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function roundMoney(value: number) {
  return roundTo(value, 2);
}

// Mismo redondeo que createSale en el backend: 5 decimales por renglon y acumulado.
// El total a cobrar es roundMoney(...) de esta suma.
export function sumLines(lines: { price: number; quantity: number }[]) {
  return lines.reduce((sum, line) => roundTo(sum + roundTo(line.price * line.quantity, 5), 5), 0);
}
