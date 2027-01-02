// A phone in the list, and all that its clients have open through it.
import { createCarrier } from './carrier.js';
import { join } from './site.js';
import { createUsage } from './usage.js';

export function createPhone(id, { timers, limits }, { pace, tell, changed }) {
  const carrier = createCarrier({ timers, limits }, changed);
  const usage = createUsage(id);
  const sites = new Set(); // one for each connection of a client, from the moment it has said where it wants to go
  let from = null; // where the connections of the phone come from
  let hasUdp = false; // its app can do that

  const failed = (client, why) => tell('failed', { phone: id, client, why });

  // At once: nothing more is passed on.
  function close(why) {
    carrier.close(why);
    sites.forEach(site => site.close());
    from = null; // if the phone has been removed, the main program does not know it any more
  }

  return {
    carrier,
    usage,
    close,

    // A client wants to go to the site in `head`. `isOver` says whether it has gone away in the meantime.
    async serve(client, end, isOver, head) {
      if (usage.isUsedUp()) {
        failed(client, 'used_up');
        return end.close();
      }
      if (head.udp && !hasUdp) return end.close(); // an older app would take the order for nonsense
      if (sites.size >= limits.used) [...sites].reduce((quietest, site) => (site.last < quietest.last ? site : quietest)).close();

      const request = carrier.reach(head, isOver);
      const site = {
        client,
        last: performance.now(), // when something has gone through it
        isLost: () => false,
        close() {
          sites.delete(site);
          end.destroy();
          request.cancel();
        },
      };
      sites.add(site);
      try {
        const way = await request.way;
        if (way.why) failed(client, way.why);
        if (!way.from) return end.close();
        let heard = performance.now(); // from the phone. With UDP a client goes on sending, also if nobody hears it
        site.isLost = () => way.isLeft() && (head.udp ? performance.now() - heard >= timers.dead : performance.now() - site.last >= timers.left);
        await join(end, way, pace, (direction, bytes) => {
          site.last = performance.now();
          if (direction === 'down') heard = site.last;
          usage.count(client, direction, bytes, way.isMobile);
          if (usage.isUsedUp()) close('used_up');
        });
      } finally {
        sites.delete(site);
      }
    },

    update(entry) {
      const clients = new Set(entry.clients.map(client => client.id));
      sites.forEach(site => clients.has(site.client) || site.close());
      usage.update(entry.left, entry.seq);
      hasUdp = entry.udp ?? hasUdp; // null: the main program has just started, and the phone has not been there yet
      carrier.update(entry);
      if (usage.isUsedUp() && sites.size) close('used_up');
    },

    // A phone that has left its Wi-Fi cannot say goodbye on the connections that it had there.
    sweep() {
      for (const site of sites) if (site.isLost()) site.close();
      carrier.sweep();
    },

    cameFrom(address, via) {
      if (from?.address === address && from.via === via) return;
      from = { address, via };
      tell('from', { phone: id, ...from });
    },

    // The main program is here again, and may not know it any more.
    greet() {
      if (from) tell('from', { phone: id, ...from });
    },

    counts: () => ({ sites: sites.size, ...carrier.counts() }),
  };
}
