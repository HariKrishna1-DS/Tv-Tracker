// Keep a whole request together. In particular a new suspension without a
// reply must never inherit the prior request's In Time, comments or SLA.
function newer(row, prior) {
  for (const key of ['out', 'received', 'completed']) {
    const a = row[key] ?? -Infinity;
    const b = prior[key] ?? -Infinity;
    if (a !== b) return a > b;
  }
  return true; // Same timestamps, prefer the last observation.
}

export function latestOrders(rows) {
  const latest = new Map();
  for (const row of rows) {
    const number = row.number.trim().toUpperCase();
    const prior = latest.get(number);
    if (!prior || newer(row, prior)) latest.set(number, row);
  }
  return [...latest.values()];
}
