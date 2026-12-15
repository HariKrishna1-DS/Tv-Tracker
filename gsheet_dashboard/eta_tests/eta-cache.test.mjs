import test from 'node:test';
import assert from 'node:assert/strict';

test('Repeated pure Eastern conversions avoid Intl work without accepting invalid inputs', async () => {
  const eta = await import('../eta/lib/eta.js?cache-contract');
  const original = Intl.DateTimeFormat.prototype.formatToParts;
  let calls = 0;
  Intl.DateTimeFormat.prototype.formatToParts = function (...args) { calls++; return original.apply(this, args); };
  try {
    const expected = eta.inEastern(2026, 10, 5, 17, 0);
    assert.equal(new Date(expected).toISOString(), '2026-10-05T21:00:00.000Z');
    const firstCalls = calls;
    assert(firstCalls > 0);
    for (let i = 0; i < 100; i++) assert.equal(eta.inEastern(2026, 10, 5, 17, 0), expected);
    assert.equal(calls, firstCalls, 'An identical validated conversion needs no new Intl calls');
    assert.throws(() => eta.inEastern('2026', 10, 5, 17, 0), /Invalid Eastern/);
    assert.throws(() => eta.inEastern(2026, '10', 5, 17, 0), /Invalid Eastern/);
    for (let i = 0; i < 3; i++) {
      assert.throws(() => eta.inEastern(2026, 3, 8, 2, 30), /gap/);
      assert.throws(() => eta.inEastern(2026, 11, 1, 1, 30), /occurs twice/);
      assert.throws(() => eta.inEastern(2026, 2, 30), /Invalid Eastern/);
    }
  } finally { Intl.DateTimeFormat.prototype.formatToParts = original; }
});

test('Cached Eastern parts are isolated from caller mutation and retain second boundaries', async () => {
  const eta = await import('../eta/lib/eta.js?parts-contract');
  const instant = Date.parse('2026-10-05T21:00:00Z');
  const first = eta.parts(instant); first.hour = 3; first.year = 1000;
  assert.equal(eta.parts(instant).hour, 17);
  assert.equal(eta.parts(new Date(instant)).year, 2026);
  assert.equal(eta.parts(instant + 999).second, 0);
  assert.equal(eta.parts(instant + 1000).second, 1);
  assert.equal(eta.parts(-1).second, 59);
  assert.equal(eta.parts(0).second, 0);
  assert.throws(() => eta.parts(NaN), RangeError);
  assert.throws(() => eta.parts('invalid'), RangeError);
  assert.throws(() => eta.parts(NaN), RangeError);
});

test('Bounded conversion caches safely evict while keeping timezone and DST results exact', async () => {
  const eta = await import('../eta/lib/eta.js?bounded-contract');
  const expected = eta.inEastern(2026, 10, 5, 17);
  for (let i = 0; i < 1200; i++) {
    const date = new Date(Date.UTC(2030, 0, 1 + i));
    assert.equal(eta.parts(date.getTime()).year, date.getUTCFullYear() - (date.getUTCMonth() === 0 && date.getUTCDate() === 1 ? 1 : 0));
    assert(Number.isFinite(eta.inEastern(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 17)));
  }
  assert.equal(eta.inEastern(2026, 10, 5, 17), expected);
  assert.equal(eta.parts(expected).hour, 17);
  assert.throws(() => eta.inEastern(2026, 11, 1, 1, 30), /occurs twice/);
});
