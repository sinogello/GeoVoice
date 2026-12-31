// The Mac app around this page (mac/): what it is told, and what it may ask for. In a browser nobody listens.
const { geovoice: app, key: vault } = window.webkit?.messageHandlers ?? {}, told = {}, waiting = {};
export const inApp = !!app;
export const setsServer = inApp && /GeoVoice\/(1\.[1-9]|[2-9]|\d\d)/.test(navigator.userAgent);   // the address of the server is a setting of the app
document.documentElement.classList.toggle('app', inApp);

/** From version 1.2 on: the chip of the Mac signs what the server wants to have signed. */
export const chip = app && vault && {
  sign: challenge => vault.postMessage(challenge).then(proof => (proof ? { ...proof, chip: true } : {}), () => ({})),
  forget: () => vault.postMessage(null).catch(() => {}),
};

/** How `what` is now. Only a change is passed on. */
export function tell(what, value = null) {
  const now = JSON.stringify(value);
  if (!app || told[what] === now) return;
  told[what] = now;
  app.postMessage({ what, value });
}

/** What the owner wants from the app, every time. */
export const ask = what => app?.postMessage({ what, value: true });

/** How many of `kind` have not been seen. The app shows one number for all. */
export function unread(kind, n) {
  waiting[kind] = n;
  tell('unread', Object.values(waiting).reduce((sum, one) => sum + one));
}

/** Functions the app calls by name. */
export const obey = commands => { if (app) window.geovoice = { ...window.geovoice, ...commands }; };
