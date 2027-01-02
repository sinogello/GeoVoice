// What has gone through one phone, and how much still may. Nothing is forgotten before the main program has it on disk.
const sum = clients => clients.reduce((all, { down, up, twice }) => all + down + up + twice, 0);

export function createUsage(phone) {
  let left = 0;
  let stored = 0; // the number of the last report that is on disk
  let report = null; // the one on its way. It may have arrived, so nothing is added to it any more.
  let fresh = new Map(); // what has come since, by client

  return {
    isUsedUp: () => !(left > 0),
    isStored: () => !report && !fresh.size,

    count(client, way, bytes, isMobile) {
      if (!fresh.has(client)) fresh.set(client, { id: client, down: 0, up: 0, twice: 0 });
      const used = fresh.get(client);
      used[way] += bytes;
      if (isMobile) used.twice += bytes;
      left -= isMobile ? 2 * bytes : bytes;
    },

    // `seq`: the last report that `limit` already allows for. What has come after it comes off.
    update(limit, seq) {
      stored = seq;
      if (report?.seq <= seq) report = null; // only the answer was lost
      if (report) report.seq = seq + 1;
      left = limit - sum(report?.clients ?? []) - sum([...fresh.values()]);
    },

    store(seq) {
      if (report?.seq !== seq) return;
      stored = seq;
      report = null;
    },

    // What there is to report, or null.
    report() {
      if (!report && fresh.size) {
        report = { phone, seq: stored + 1, clients: [...fresh.values()] };
        fresh = new Map();
      }
      return report;
    },
  };
}
