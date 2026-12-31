// The key pair of this device. The server has the public key, and wants a signature on every connection, see "The key of a device" in
// PROTOCOL.md. The private key stays where it was made. In a browser that is IndexedDB, which gives it out to nobody, not even to this page.
// The Mac app has it in the chip of the Mac.
import { chip, inApp } from './host.js';

const KIND = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
let pair = null;   // as it was last read. On an iPhone the database can go away while the page is open, and Safari can delete what is in it

const base64 = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer)));
// Once in a while a database in Safari does not answer at all. There is less to wait for if the page still knows its pair.
const soon = promise => Promise.race([promise, new Promise((_, reject) => setTimeout(reject, pair ? 1000 : 3000, new Error('no answer from the database')))]);
const done = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function inStore(mode, act) {
  const opening = indexedDB.open('key', 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore('key');
  const db = await done(opening);
  try {
    const work = db.transaction('key', mode, { durability: 'strict' });
    const over = new Promise((resolve, reject) => {
      work.oncomplete = resolve;
      work.onabort = () => reject(work.error);
    });
    const [result] = await Promise.all([act(work.objectStore('key')), over]);
    return result;
  } finally {
    db.close();
  }
}

// What is kept goes before what this page knows: another tab can have logged in since. If nothing is kept, there was nothing yet, or Safari has
// deleted it under the open page. Then the pair of this page goes in (again).
async function load() {
  let kept = await inStore('readonly', store => done(store.get('pair')));
  if (kept === undefined) {
    const mine = pair ?? await crypto.subtle.generateKey(KIND, false, ['sign', 'verify']);
    kept = await inStore('readwrite', async store => {
      const other = await done(store.get('pair'));   // of another tab that was faster
      if (!other) await done(store.put(mine, 'pair'));
      return other ?? mine;
    });
  }
  if (!kept?.privateKey) throw new Error('the key cannot be read');   // null: it is there, but the browser cannot open it
  return pair = kept;
}

/** What to answer to a challenge of the server. {}: this device cannot. */
export async function prove(challenge) {
  if (chip) return chip.sign(challenge);
  if (inApp) return {};   // before version 1.2. WebKit would keep the key in the keychain, and macOS ask for a password after each update
  try {
    const { publicKey, privateKey } = await soon(load()).catch(error => pair ?? Promise.reject(error));
    const [key, signature] = await Promise.all([
      crypto.subtle.exportKey('spki', publicKey),
      crypto.subtle.sign(KIND, privateKey, new TextEncoder().encode(`geovoice login ${challenge}`)),
    ]);
    return { key: base64(key), signature: base64(signature) };
  } catch (error) {
    console.error(error);
    again();
    return {};
  }
}

/** Is this page's key still kept? It goes back in if Safari has deleted it in the meantime. false: the server must not count on it. */
export async function keep() {
  if (inApp || !pair) return true;
  try {
    await soon(load());
    return true;
  } catch {
    return false;
  }
}

/** The server does not know this one. */
export function again() {
  pair = null;
}

export async function forget() {
  if (inApp) return chip?.forget();
  again();
  try {
    await soon(inStore('readwrite', store => done(store.clear())));
  } catch { /* storage switched off: there is none */ }
}
