function run({ hours, rate }) {
  return { total: Math.round(hours * rate * 100) / 100 }
}
