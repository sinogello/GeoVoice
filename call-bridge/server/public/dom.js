// The few helpers the screens share.
export const $ = id => document.getElementById(id);
export const put = (element, text) => { if (element.textContent !== text) element.textContent = text; };
/** How many are waiting, beside the name of a tab. */
export const count = (element, n) => put(element, !n ? '' : n > 99 ? '99+' : String(n));

export function make(tag, className = '', text = '') {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

export function button(className, text, press) {
  const element = make('button', className, text);
  element.type = 'button';
  element.onclick = press;
  return element;
}

/** A ticket, XXXX-XXXX-XXXX. With large letters it goes on in the next line, behind a dash. */
export function putTicket(element, text) {
  if (element.textContent !== text) element.replaceChildren(...text.split(/(?<=-)/).flatMap(part => [part, make('wbr')]));
}

/** The answer to a tap, which can have been further down. */
export function say(element, text, show = put) {
  const isNew = text && text !== element.textContent;
  show(element, text);
  if (isNew) element.scrollIntoView({ block: 'center' });
}

/** `element` says for a moment how it went. writeText comes first in the tap: Safari refuses it after an await. */
export function copy(element, text) {
  const label = element.dataset.label ??= element.textContent, answer = said => {
    put(element, said);
    setTimeout(() => put(element, label), 2000);
  };
  navigator.clipboard.writeText(text).then(() => answer('已复制'), () => answer('没有复制，请再点一次'));
}

/** Makes `list` show `items` and keeps the elements of what stays, so that focus, selection and VoiceOver's place survive. */
export function keep(list, items, key, create, fill) {
  const old = new Map([...list.children].map(element => [element.dataset.key, element]));
  let at = list.firstElementChild;
  for (const item of items) {
    const id = String(key(item)), element = old.get(id) ?? create(item);
    old.delete(id);
    element.dataset.key = id;
    fill(element, item);
    if (element === at) at = at.nextElementSibling;
    else list.insertBefore(element, at);
  }
  for (const element of old.values()) element.remove();
}

/** What goes with a question. It comes up below the button, which can stand at the edge of the screen. */
export function warn(element, text) {
  put(element, text);
  element.hidden = !text;
  if (text) element.scrollIntoView({ block: 'nearest' });
}

/** The button asks first and acts on a second tap within so many `ms`. `asking(on)` can show what it is about. Returns what takes the question back. */
export function twice(element, question, act, asking = () => {}, ms = 4000) {
  const face = [...element.childNodes], label = element.ariaLabel;
  let timer = 0, since = 0;
  const reset = () => {
    clearTimeout(timer);
    timer = 0;
    element.classList.remove('sure');
    element.replaceChildren(...face);
    element.ariaLabel = label;
    asking(false);
  };
  element.onclick = () => {
    if (timer) {
      if (Date.now() - since < 350) return;   // one tap that bounced
      reset();
      return act();
    }
    since = Date.now();
    timer = setTimeout(reset, ms);
    element.classList.add('sure');
    element.ariaLabel = null;
    element.textContent = question;
    asking(true);
  };
  return reset;
}
