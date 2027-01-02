import path from 'node:path';

// Milliseconds. The tests shorten them through TIMERS, a JSON object with the same names.
const TIMERS = {
  stranger: 10_000, // how long a client may take to say its secret
  wait: 10_000, // how long it waits for the phone
  dead: 3_000, // if nothing at all comes from the phone for so long, the way to it is dead
  stuck: 5_000, // and if only the 1 for a client has not come for so long when its time is over, the free connections are
  failed: 30_000, // for so long after it has failed a phone is not woken again
  result: 12_000, // how long it may take to reach a site; it gives up after 10 s itself
  left: 30_000, // a connection from before the phone's way changed is closed after so long without data
  old: 180_000, // and one that is free after so long
  closing: 60_000, // how long an end may take for the last that it gets, and for its goodbye
  report: 60_000, // how often the usage is reported,
  stored: 1_000, // and how long the last report may take at the end of the program
  look: 100, // how often to look whether somebody has waited for long enough,
  sweep: 1_000, // and whether a connection has been left behind
};

// How many, and how much. The tests set them through LIMITS, in the same way.
const LIMITS = {
  strangers: 300, // who have not said their secret yet,
  unknown: 16 * 1024 * 1024, // and the bytes that all of them together may have sent
  message: 1024 * 1024, // bytes
  free: 32, // connections that one phone may keep ready
  used: 200, // clients of one phone at the same time, also those that still wait for it
  pace: 250_000, // bytes a second for everything together, while somebody is in a call
};

export function loadConfig(env) {
  if (!env.RUNTIME_DIRECTORY) throw new Error('缺少环境变量 RUNTIME_DIRECTORY');
  const timers = { ...TIMERS, ...JSON.parse(env.TIMERS || '{}') };
  const limits = { ...LIMITS, ...JSON.parse(env.LIMITS || '{}') };
  const isWrong = (given, known) => Object.entries(given).some(([name, value]) => !(name in known) || !(value > 0));
  const wrong = [isWrong(timers, TIMERS) && 'TIMERS', isWrong(limits, LIMITS) && 'LIMITS'].filter(Boolean);
  if (wrong.length) throw new Error(`环境变量格式不对 ${wrong.join('、')}`);

  return {
    http: path.join(env.RUNTIME_DIRECTORY, 'http.sock'), // for Caddy
    control: path.join(env.RUNTIME_DIRECTORY, 'control.sock'), // for the main program
    timers,
    limits,
  };
}
