import { TTL, validOrigin } from './protocol.js';
import { verifySnapshot, chooseSnapshot } from './snapshots.js';

function check(condition, message) {
  if (!condition) throw new Error(`Invalid delta: ${message}`);
}

function revision(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function makeDelta(snapshot, after) {
  check(snapshot && !snapshot.withheld, 'unavailable snapshot');
  check(revision(after) && after <= snapshot.revision, 'invalid cursor');
  const { v, network, origin, revision: rev, issued, sig, events } = snapshot;
  return {
    v, network, origin, revision: rev, issued, sig,
    after, count: events.length,
    events: events.filter(event => event.seq > after),
  };
}

export function applyDelta(base, delta, { origin, network, now }) {
  check(base && Array.isArray(base.events), 'missing base');
  check(base.origin === origin && base.network === network, 'incompatible base');
  check(delta && typeof delta === 'object' && !Array.isArray(delta), 'invalid document');
  const { after, count, events, ...head } = delta;
  check(revision(after) && after === base.revision, 'cursor mismatch');
  check(revision(head.revision) && head.revision >= after, 'revision rollback');
  check(revision(head.issued) && revision(now), 'invalid timestamp');
  check(revision(count) && count <= 1000 && Array.isArray(events)
    && events.length <= count, 'invalid event count');

  const replacements = new Set();
  let previous = after;
  for (const event of events) {
    check(event && revision(event.seq) && event.seq > previous
      && event.seq <= head.revision, 'invalid sequence');
    check(typeof event.id === 'string' && !replacements.has(event.id), 'duplicate id');
    replacements.add(event.id);
    previous = event.seq;
  }

  // Storage may have discarded expired siblings or retained hidden posts.
  // Only the reconstructed document must match the new signed root.
  const retained = base.events.filter(event =>
    !replacements.has(event.id) && head.issued - event.created < TTL);
  check(retained.length + events.length === count, 'incomplete snapshot');

  const candidate = verifySnapshot(
    { ...head, events: retained.concat(events) },
    { origin, network, now },
  );
  return chooseSnapshot(base, candidate);
}

export function mountDelta(app, snapshot, now=Date.now) {
  app.get('/relay/v4/delta/:origin/:after', async (req, res) => {
    const { origin, after } = req.params;
    const cursor = Number(after);
    if (!validOrigin(origin) || !/^(0|[1-9]\d*)$/.test(after) || !revision(cursor))
      return res.status(400).end();

    // Use the ordinary mesh snapshot path, never the proof-only path.
    const copy = await snapshot(origin);
    if (!copy || copy.withheld || copy.origin !== origin ||
        copy.events.some(event => event.created <= now() - TTL))
      return res.status(404).end();
    if (cursor > copy.revision) return res.status(400).end();
    res.set('Cache-Control', 'no-store');
    return res.json(makeDelta(copy, cursor));
  });
}
