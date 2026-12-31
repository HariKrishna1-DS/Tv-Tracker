// Keep a whole request together. In particular a new suspension without a
// reply must never inherit the prior request's In Time, comments or SLA.
export function compareEvents(row, prior) {
  for (const key of ['out', 'received', 'completed']) {
    const a = row[key] ?? -Infinity;
    const b = prior[key] ?? -Infinity;
    if (a !== b) return a > b ? 1 : -1;
  }
  return 0;
}

export function latestOrders(rows) {
  const latest = new Map();
  for (const row of rows) {
    const number = row.number.trim().toUpperCase();
    const prior = latest.get(number);
    if (!prior) {latest.set(number,row);continue;}
    const [best,other]=compareEvents(row,prior)>=0?[row,prior]:[prior,row];
    const selected={...best};
    if(best.out && best.out===other.out && (!best.cycleId || !other.cycleId || best.cycleId===other.cycleId)){
      if(!best.firstComment?.text && other.firstComment?.text)selected.firstComment=other.firstComment;
      if(best.received && best.received===other.received && !best.replyComment?.text && other.replyComment?.text)
        selected.replyComment=other.replyComment;
    }
    latest.set(number,selected);
  }
  return [...latest.values()];
}
