// The calls that are over, see "Recent calls" in PROTOCOL.md.
import { threadKey } from './numbers.js';
import { lineName } from './public/number.js';

const SHOWN = 50;
const Y2020 = Date.UTC(2020);
// An attempt to answer that came to nothing. Mostly the phone rings on, and offers the same call again with another id.
const FAILED = ['rtc_failed', 'client_lost', 'phone_busy', 'phone_lost', 'error'];
const worth = reason => (FAILED.includes(reason) ? 0 : reason === 'missed' ? 1 : 2);

export function createCalls(config, { q, transaction, wipe }, { tellPages }) {
  let added = 0;

  const show = () => ({
    calls: q.calls.all(SHOWN).map(({ model, own, label, slot, ...call }) => ({ ...call, line: lineName(own, label, slot, model) })),
    missed: q.missed.get().n,
  });
  const tell = () => tellPages({ type: 'calls', ...show() });

  // `at` can come from the clock of the phone. One that is told again only ever gets better: it was taken for missed because the phone was
  // gone, and has come to something after all.
  function over({ callId, dir, number: given, sim, at, activeAt = null, reason, phone: { model, sims } }) {
    const now = Date.now();
    const { number: own = '', label = '', slot = -1, country } = sims.find(({ id }) => id === sim) ?? (sims.length === 1 ? sims[0] : {});
    const number = threadKey(given, country); // 8 digits of Hong Kong are somebody else for a SIM of the mainland, and the owner may call back with that one
    const began = Number.isSafeInteger(at) && at > Y2020 && at < now + 60_000 ? at : now;
    const { changes } = transaction(() => {
      const before = q.call.get(callId), better = before && !before.deleted && !before.activeAt && (activeAt || worth(reason) > worth(before.reason));
      if (before) return better ? q.endCall.run(callId, number, activeAt, now, reason, before.seq) : {};
      const attempt = dir === 'in' && q.attempt.get(number, model, slot, began - 3000);
      if (attempt && FAILED.includes(attempt.reason)) return q.endCall.run(callId, number, activeAt, now, reason, attempt.seq);
      if (added++ % 100 === 0) q.forgetCalls.run(config.limits.calls);
      return q.addCall.run(callId, dir, number, model, own, label, slot, began, activeAt, now, reason);
    });
    if (changes) tell();
  }

  const change = (how, what, upTo) => { if (how(() => q[what].run(upTo)).changes) tell(); };
  const hasUpTo = m => Number.isSafeInteger(m.upTo);
  return {
    show, over,
    fromPage: {
      'calls.seen': [hasUpTo, (page, { upTo }) => change(transaction, 'noticed', upTo)],
      'calls.clear': [hasUpTo, (page, { upTo }) => change(wipe, 'clear', upTo)],
    },
  };
}
