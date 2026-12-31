// The WebSocket to the server, reopened with backoff until stop().
import { inApp } from './host.js';
import * as key from './key.js';

const ADDRESS = `${location.origin.replace(/^http/, 'ws')}/ws/client`;
const HELLO_LIMIT = 8000;
const NOT_THE_KEY = 4401;   // with this code the server closes a connection that has not proved which device it is
const TOO_MANY = 4000;      // and with this one the oldest, when more pages are open than it takes
const REFUSALS = 4;         // so many in a row are no accident: a browser does not always get at what it keeps

export class Signal {
  ready = false;   // the server has said hello on the current socket
  #on; #ws = null; #timer = 0; #tries = 0; #refusals = 0; #running = false;

  // on: message(m), change() when the socket is gone, loggedOut(), refused(), urgent() -> boolean
  constructor(on) { this.#on = on; }

  start() {
    this.#running = true;
    this.#tries = this.#refusals = 0;
    this.reconnect();
  }

  stop() {
    this.#running = false;
    this.#drop();
  }

  // Skip the rest of the backoff, but leave an attempt under way alone.
  hurry() {
    if (!this.#ws) this.reconnect();
  }

  reconnect() {
    if (!this.#running) return;
    this.#drop();
    const ws = this.#ws = new WebSocket(ADDRESS);
    this.#timer = setTimeout(() => this.#retry(), HELLO_LIMIT);
    ws.onclose = ({ code }) => {
      if (ws !== this.#ws) return;
      // Not at once, or else the pages would push each other out for ever. But in the Mac app calls ring behind a closed window too.
      if (code === TOO_MANY && document.hidden && !inApp) return this.#retry(5 * 60_000);
      if (code !== NOT_THE_KEY) return this.#retry();
      key.again();
      if (++this.#refusals < REFUSALS) return this.#retry();
      this.stop();
      this.#on.refused();
    };
    ws.onmessage = ({ data }) => {
      if (ws !== this.#ws) return;
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m?.type === 'challenge') return this.#answer(ws, m.challenge);
      if (m?.type === 'hello' && !m.old) {   // `old`: for a page from before there were keys. This one has only been slow with its answer
        clearTimeout(this.#timer);
        this.#tries = this.#refusals = 0;
        this.ready = true;
      }
      if (this.ready && typeof m?.type === 'string') this.#on.message(m);
    };
    this.#on.change();
  }

  async #answer(ws, challenge) {
    const proof = await key.prove(challenge);
    if (ws === this.#ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'login.key', ...proof }));
  }

  send(message) {
    if (!this.ready || this.#ws.readyState !== WebSocket.OPEN) return false;
    this.#ws.send(JSON.stringify(message));
    return true;
  }

  #drop() {
    const ws = this.#ws;
    this.#ws = null;
    this.ready = false;
    clearTimeout(this.#timer);
    ws?.close();
  }

  async #retry(least = 0) {
    this.#drop();
    const wait = Math.max(least, Math.min(this.#on.urgent() ? 2000 : 15000, 400 * 2 ** this.#tries++) * (0.75 + Math.random() / 2));
    this.#timer = setTimeout(() => this.reconnect(), wait);
    this.#on.change();
    // A refused upgrade looks like any other failure from here, so ask over HTTP whether the login still holds.
    const me = await fetch('/api/me', { cache: 'no-store' }).catch(() => null);
    if (me?.status === 401 && this.#running) {
      this.stop();
      this.#on.loggedOut();
    }
  }
}
