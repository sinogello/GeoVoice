# GeoVoice: contract between the parts (v9)

Purpose: the owner calls, takes calls and texts on a web page (iPhone Safari). The app Bark on the iPhone says when somebody calls or an SMS comes in.
Other people can use the same server, each with their own phones, see [Users](#users). Where this text says "the owner" or "all pages", it means one user and the pages of that user.

- **Calls** go through one of the owner's own Android phones and its own SIM, and audio is bridged both ways. As many phones as have calls switched on, one call at a time for each user. They are placed
  and taken on the page, see [Incoming calls](#incoming-calls).
- **SMS** that arrive on any of the owner's phones are kept on the server and shown on the page, and the page can send SMS through any of them. See [SMS](#sms).
- **Bark**, a free app from the App Store, rings and shows who calls or what an SMS says; a tap opens the page. See [Bark](#bark).
- **Sharing**: other devices of the owner go online through a phone and its mobile data. Off unless whoever runs the server and the owner of the phone have both switched it on. See [Sharing mobile data](#sharing-mobile-data).

The first version that was published is v8, with 3.1 of the app and 1.2 of the Mac app. What this text says about earlier ones (the access code, old cookies, `older`, call programs before 3.0) is there only for the devices that came from them. A new server never meets any.
Sharing is what v9 adds, with 3.3 of the app, which was never published, with 3.4 for UDP too, and with 3.5 for [choosing the SIM](#choosing-the-sim) on the page. Nothing else has changed, so each part goes on with the others as they were in v8.

On each phone there is one app, 通信中转, for all of this. The owner pairs it once with the server. It has the part for calls in it, a program that runs beside the app as another user of the phone, see [The call program](#the-call-program).

```
client (browser) <== WebRTC audio (P2P, or via TURN) ==> call program, on each phone <==> SIM call
      \________ JSON over WSS ________ server ________ JSON over WSS ________/
Bark <________ notifications by Apple __/ \_______ JSON over HTTPS _____ app 通信中转, on each phone <==> SMS
```

## Directories

| Dir | Part | Tech |
|---|---|---|
| `call-bridge/server/` | signalling server, serves the web page | Node 24, one dependency: `ws` |
| `call-bridge/server/share/` | the relay for [sharing](#sharing-mobile-data), a program of its own | Node 24, `ws` |
| `call-bridge/server/public/` | web client | plain HTML/CSS/JS modules, no build step, no third-party code |
| `call-bridge/mac/` | Mac app, a window around the web client | Swift, AppKit and WebKit, no third-party code |
| `call-bridge/phone/` | call program, a library inside the app | Kotlin, Gradle module `:callbridge`, `io.github.webrtc-sdk:android:150.7871.10`, `com.squareup.okhttp3:okhttp:4.12.0` |
| `app/` | 通信中转: SMS, sharing, and what starts the call program | Kotlin, Gradle module `:app`, `androidx.work:work-runtime:2.11.2` |

## Deployment facts

- Public origin: `https://<public IP of the server>`, as `deploy/` sets it up. An IP address on purpose: in mainland China the hosters block web access to a domain without an ICP filing, and another port does not lift the duty to file. A domain does as well, see [INSTALL.md](../INSTALL.md#别的服务器). Must come from config, never hard-coded.
- Caddy terminates TLS on 443 and reverse-proxies to Node on `127.0.0.1:8080`. It sets `X-Forwarded-For`; Node trusts that header only from loopback.
- Caddy probes an idle connection only after 5 min (`keepalive_idle`; its default is 15 s). A phone that waits for something to send would be woken by each probe, day and night.
- coturn listens on TCP 80 and UDP 3478. The cloud firewall or the network of a device may block UDP, so TURN over TCP 80 must work on its own.
- With `SHARE=on` in `private/settings` there is the [relay](#sharing-mobile-data) as well: the service `callbridge-share`, with a user and a group of that name. Its sockets are in `/run/callbridge-share/`. A drop-in puts Caddy and the main program into that group. Caddy hands it `/share` and everything below.
- The SMS and the list of calls are in an SQLite file, `/var/lib/callbridge/sms.db`, which only the server's own user can read. What belongs to Bark is in there too. Going back to an older release keeps the file: a migration only ever adds
  something, and a release that finds a newer file than it knows goes on with it. Who may log in is in the file too, so without it the server does not start.

## Server config (environment variables)

`PORT` (8080), `HOST` (127.0.0.1), `PUBLIC_ORIGIN`, `PHONE_TOKEN_HASH` (format `scrypt$<saltB64>$<hashB64>`,
Node `crypto.scryptSync(secret, salt, 32)` defaults; `deploy.sh` makes it, and only [call programs before 3.0](#a-call-program-before-30) use it), `TURN_SECRET`, `TURN_HOST`, `STATE_DIRECTORY` (systemd sets it), `SESSION_SECRET` and `ACCESS_CODE_HASH` (only for [old cookies](#logging-in), may be missing),
`BARK_KEY` (the key of the author of [Bark](#bark), in base64 as in its `.p8` file, without line breaks; if it is missing the page does not offer Bark), `BARK_HOST` (only the tests set it),
`SHARE_SOCKET` (where the [relay](#main-program-and-relay) listens for this program; if it is missing nobody can share mobile data, and no message says anything about it).
The server refuses to start if one without a default is missing. `node hash.js` reads the phone token from stdin and prints the hash. `node ticket.js` prints a new ticket for the admin, see [Logging in](#logging-in).

## HTTP

| Method, path | Behaviour |
|---|---|
| `GET /` and static files | the web page; no login needed to load it, it holds no secrets. The page asks for its scripts and styles as `/<build>/app.js`, so a new version never gets one that the browser still has from the last. `/app.js` works too |
| `POST /api/login` `{ticket, nonce}` | 204 + cookie, see [Logging in](#logging-in). 401 `{reason}`: `wrong`, `used` or `expired`. 429 + `Retry-After`: `wrong` as well, and too many before it |
| `POST /api/logout` | 204, ends this login and clears the cookie |
| `GET /api/me` | 204 if logged in, else 401. The cookie comes again with it, so that its 400 days begin anew |
| `GET /healthz` | 200 `ok`, nothing else. With an `Origin` that is not the server's own: 421 |
| `POST /device/pair`, `POST /device/sync` | for the app on the phones, see [SMS](#between-app-and-server) |
| `POST /caller/pair` | only for [call programs before 3.0](#a-call-program-before-30) |
| `/share`, `/share/phone`, `/share/whoami` | not for this program: Caddy hands them to the [relay](#sharing-mobile-data) |

Wrong tickets are counted: 5 per IP in 10 minutes and 1000 overall in an hour. After that the next wrong one gets 429 and is not logged. A right one always gets in, so strangers cannot keep anybody out. The count does not protect the tickets, they are long and random
enough. With IPv6 all addresses with the same first 48 bits count as one, here and wherever else something is counted per IP.

WebSockets: `/ws/client` needs a valid cookie AND `Origin === PUBLIC_ORIGIN`, and then [the key of the device](#the-key-of-a-device). `/ws/phone`, for the call program, needs `Authorization: Bearer <token>` with the token of its phone, the one that the app has got from
[`/device/pair`](#between-app-and-server). So the server knows by it which phone this is and whose: the connection belongs to that user, and has the id of the phone in `devices`. 401: the token is not good (any more). Such tries are not counted, because nobody guesses 32 random bytes. ([Those before 3.0](#a-call-program-before-30) have other tokens.)
Reject before upgrading (401/403). Max payload 64 KB. Server and phone ping every 15 s; the server drops a peer silent
for 40 s, the phone one that misses a ping. A browser cannot ping, and does not see that it is pinged. It takes 4 s without `call.stats` during a call as a dead socket and reconnects. Without a call it reconnects when it returns after more than 20 s in the background. While it is
on the screen, and always in the Mac app, it sends the message `ping` every 20 s, and reconnects if nothing comes within 8 s. Every 6 hours it then also asks for `/api/me`, for the cookie.

## Messages

JSON text frames, each with a `type`. Unknown types and malformed messages are ignored and logged without content.
Every `call.*` and `rtc.*` message except `call.start` from the client, `call.rejected` and the `call.incoming` to the pages carries `callId`; one for a call that is not current is ignored.
Times are epoch milliseconds.

Client to server:

- `ping` `{}`: is the connection still alive? The answer is `pong` `{}`.
- `call.start` `{number, mode, phone, sim, phoneMicMuted}`; `mode` is `"sim"` or `"test"`. For `test`, `number` and `sim` are ignored. `phone`: the `id` of the phone to call with, `sim`: the `id` of a SIM in it.
  Each may be left out if there is only one to choose from: nobody guesses with which of the owner's numbers a call goes out. `phoneMicMuted` (default false): how the phone's own microphone starts. The web page
  starts it muted unless the owner has switched it on before.
- `call.answer` `{callId}`, from any page that is logged in: take the call that rings. The answer is `call.accepted`, or `call.rejected` with this `callId`: `call_in_progress` if somebody else has taken it, `missed` if it is over.
  A page that has not got the answer because its connection was gone asks again, and gets the call. The server cannot tell which page that is, so until the first `rtc.offer` has come the call goes to whoever asks last; a page that had it before is told `call_in_progress`. Only a request on a connection that is older than that of the page that has it comes too late: it was held up on its way.
- `call.silence` `{callId}`: the owner is looking at this call, so the phone need not ring. A page sends it when it has been opened by a [notification](#bark).
- `call.hangup` `{callId, error?}`, from any page that is logged in. One that only rings is declined. `error`: the page gives up by itself, the name of the browser's error or `Timeout`, for the log. The owner has not asked for that, so a call
  that has come in and is not on yet rings on.
- `call.phoneMic` `{callId, muted}`: mute the phone's own microphone during the call. The phone answers once its audio is open, about a second after dialling.
- `call.resume` `{callId}`: after reconnecting, take the call back. Without effect on a call that only rings.
- `rtc.offer` `{callId, sdp}`, `rtc.ice` `{callId, candidate}` (`{candidate, sdpMid, sdpMLineIndex}`). A later offer for the same call is an ICE restart: the phone applies it to the
  same connection and answers it. If the same offer comes again, it only repeats its answer and its candidates.

Server to client:

- `hello` `{phones, call, build, devices, unread, seen, bark, calls, missed, user, login, logins, older, users, callers, share}`: sent on connect. `phones` = `[{id, model, version, sims:[{id, slot, label, number, country}], busy, can, own}]`: the phones whose call program is connected and has said hello, always in the same
  order (by `model`, then `id`). `id` is that of the phone in `devices`, except for [those before 3.0](#a-call-program-before-30). `model` is the name the owner has given the phone. `sims` are the SIMs that can make calls, their `id` is Android's subscription id and only means something together with the phone, `number` is empty if
  the phone does not know it, `country` is that of the SIM (`cn`, `hk`, ...; missing or empty: unknown). `own`: its token is for this phone alone, as it always is from 3.0 on. `can`: what the call program knows besides placing calls, a list of words: `incoming`; empty for one before 1.2. All of these end after 100 characters, and there are 10 SIMs and 20 words at most.
  `call` = `{callId, dir, state, mode, number, phone, sim, startedAt, activeAt, phoneMicMuted, by}` or null. `dir`: `"out"` or `"in"`. `by`: `"page"`, or null as long as nobody has taken a call that rings.
  `build` names the files of the page: one that finds another `build` than in its first `hello` is out of date and loads itself again as soon as no call is on and nothing is being written. `bark` is about [Bark](#bark), `calls` and `missed` about
  the [recent calls](#recent-calls), `user`, `login`, `logins`, `older` and `users` about [Users](#users), `callers` about [call programs before 3.0](#a-call-program-before-30), `share` about [sharing](#between-page-and-server-2), the rest about [SMS](#between-page-and-server-1).
- `phones` `{phones}`: when that changes.
- `call.accepted` `{callId, mode, iceServers}`: now send `rtc.offer`.
- `call.rejected` `{reason}`, with `callId` if it is about a `call.answer`.
- `call.incoming` `{call}`: somebody calls, `call` as in `hello`. It comes again when the number becomes known (`""` until then, and for good if it is withheld), and when somebody answers (`by`). From then on `call.state`.
- `call.state` `{callId, state, reason?, activeAt?}`
- `call.phoneMic` `{callId, muted}`: the state actually applied. Also comes unasked, when somebody at the phone changes it.
- `call.stats` `{callId, upLevel, downLevel, relay}` about once a second. The levels are the loudest sample since the last message, linear, 0..1; `up` = towards the called party (0 until answered), `down` = from the called party.
- `rtc.answer` `{callId, sdp}`, `rtc.ice`

Server to phone: `call.start` `{callId, number, mode, sim, phoneMicMuted, iceServers}`, `call.answer` `{callId, iceServers}`, `call.silence` `{callId}`, `call.noted` `{callId}`, `call.hangup` `{callId, reason}`, `call.phoneMic`, `rtc.offer`, `rtc.ice`.

Phone to server: `phone.hello` `{model, version, sims, busy, can}` on connect and whenever it changes (`busy`: a call that is not ours; one that is being offered with `call.incoming` does not count), `call.incoming` `{callId, number, sim, at}`,
`call.missed` `{callId, number, sim, at}`, `call.state`, `call.phoneMic`, `call.stats`, `rtc.answer`, `rtc.ice`.

### States and reasons

A call from the page: `connecting` (WebRTC being set up, nothing dialled yet) -> `dialing` -> `ringing` -> `active` -> `ended`. In `test` mode: `connecting` -> `active` -> `ended`. One that comes in: `incoming` -> `active` -> `ended`;
the phone never sends `incoming` as a state, it sends the message `call.incoming`.

Reasons for `ended` / `call.rejected`: `local_hangup` (from the web page), `remote_hangup` (far end, or hung up on the phone itself, after the answer), `no_answer` (it rang),
`not_connected` (it never rang: busy, wrong number, no signal), `rtc_failed`, `phone_busy` (the phone already has a call), `phone_offline` (the chosen phone is not connected, or none is), `phone_lost`, `client_lost`, `bad_number`,
`emergency_number`, `call_in_progress`, `no_sim` (the chosen SIM is not in the phone any more, or no phone or SIM was chosen and there are several), `rate_limited`, `time_limit`, `error`.
Only for calls that have come in: `missed` (nobody took it), `taken` (somebody has answered at the phone itself), `rejected` (declined, on the page or at the phone).

### Rules

1. Numbers: strip spaces, dashes and brackets, then require `^\+?\d{3,20}$`. No `*` or `#` ever (would run carrier codes). Emergency numbers
   (110 112 119 120 122 911 999 000 995 12110 12395) are refused with `emergency_number`. Server AND phone both check. On a Hong Kong SIM the phone dials a mainland
   mobile number (11 digits, `1[3-9]...`) with `+86` in front. Hong Kong numbers have 8 digits, so nothing else can be meant, and the short form only works in some networks.
2. One call at a time for each user, over all their phones, those that come in included. At most 20 `sim` calls placed per hour and 100 per day.
3. The phone dials, or answers, only once WebRTC is connected. Not connected within 15 s: `ended/rtc_failed`, and nothing was dialled.
4. The phone never touches a call it did not start, except one that rings and that the owner has answered or declined from here, see [Incoming calls](#incoming-calls). If a call already exists it answers `ended/phone_busy`. If somebody at the phone takes another
   call during ours, it reports `ended/remote_hangup`, gives them the audio and hangs ours up once theirs is over. If ours is still on hold by then, it is left
   alone for about half a minute first: somebody at the phone who takes it off hold in that time keeps it (not in the first 3 to 10 s, when Telecom does that itself).
   Whoever changes over to ours keeps it too. The one call that is left can also be theirs without telephony having shown it (they changed over on 2G or 3G,
   answered a third caller, or were put through just as ours went), so before it is hung up the phone's call log has to say that ours is not over: it has an entry for
   every call that is. Only one that has become part of a conference over 4G gets none. So once theirs has been put through, a call that stays active is left to them
   unasked.
5. A SIM call must never be left running unattended. The phone hangs up by itself when: WebRTC is `failed`, or not `connected` for 12 s; the signalling
   socket has been gone for 30 s; the call has lasted 2 h; the call program ends for whatever reason. Java code cannot catch SIGTERM on Android, so a second process
   (`Guard`) hangs up and restores the audio when the program is gone. Both die if adbd stops, because init kills all it has started: then the call goes
   on until somebody hangs it up at the phone, or the program is started again and puts right what it finds in `current-call`.
6. The page that has started or taken a call owns it. If its socket drops the server waits 20 s for `call.resume`, then sends `call.hangup` with `client_lost`.
   A hang-up the phone has not confirmed after 8 s is reported as `ended` anyway, and repeated when the phone connects again.
7. If the socket of the phone that has the call drops, the server waits 30 s for it to return, then reports `ended/phone_lost`. Right behind the first `phone.hello` of a new
   connection the phone sends the missed calls the server does not know of yet, and the `call.state` of the call it has, or `call.incoming` if one rings. If none of the last two comes within 3 s it has lost the call: `ended/phone_lost` at once.
   If it names a call that the server no longer has, the server answers with `call.hangup`. What the other phones do has no influence on a call.
8. A newer connection of the same phone replaces the older one (close code 4000). When the token of a phone ends, its connection does too (4001), and a call that it has is hung up with `error`. A token ends when the owner removes the phone on the page, and when the phone
   is paired once more, by the same user or another: then its call program comes back with the new one.
9. Logs never contain full numbers (keep the last 2 digits), SDP, candidates, codes, tickets, keys, tokens, the names of users or the text of an SMS. Numbers never stand in the address of a request, because Caddy logs that when something fails.
   The server stores SMS and [who has called and was called](#recent-calls) until the owner deletes them, but not more than [so many](#what-one-of-them-can-take-up) calls. It never stores anything that was said.

### TURN

`iceServers` = `[{urls:["turn:<TURN_HOST>:80?transport=tcp","turn:<TURN_HOST>:3478?transport=udp"], username, credential}, {urls:["stun:<TURN_HOST>:3478"]}]`.
coturn REST credentials: `username = <unix expiry, now + 3 h>:<callId>`, `credential = base64(HMAC-SHA1(TURN_SECRET, username))`. Client and phone get separate ones
(append `-c` / `-p` to the callId in the username).

## Users

Several people can use one server. Each has their own phones, SMS, calls, limits and Bark, and gets to know nothing of the others, not even that there are any. What a page or a phone asks for is looked up among what belongs to its own user, so the id of something that
belongs to somebody else is an id that does not exist. The **admin** is the first user, `id` 1, the owner of the server. Only they add and remove users, on the page. Nobody can register.

### What one of them can take up

Nobody can use up the server for the others. All of this is per user and far more than anybody needs; the names are those in `LIMITS` in `server/config.js`.

| | |
|---|---|
| `stored` | 500 MB of SMS, more than a million ordinary ones. Those that have been deleted count as well: their contents are gone, but a file of that size does not get smaller. After that no more is taken in: `/device/sync` with a new SMS gets 413, and `sms.send` is refused with `no_room`. The app then sends each event alone, and says on its screen how many SMS the server has refused |
| `calls` | 5000 calls are kept, the older ones are deleted |
| `phones`, `lines` | 50 phones, those that have been removed included, and 200 lines per phone, those of SIMs that it has no more included. Another phone cannot be paired: 507. What a phone says about more lines is left out, and an SMS on one of them has `line: null` |
| `logins`, `pages` | 50 logins and 30 open pages. When there is one more, another has to go: of the logins that are not open the one that has not been here for the longest, of the pages the one that has been open for the longest, but never the one that has the call. It is told so (close code 4000), and comes back when somebody looks at it, or after 5 minutes: at once it would only push out the next one. Only the page in the Mac app comes back at once, because calls ring there behind a closed window too |
| `messages` | 1500 a minute from all pages, and as many from all call programs. After that a connection that says something is cut off |
| `work` | 2 seconds of work in 20 seconds, because the server has one thread for everybody. After that a connection of theirs that says something is cut off, and their app gets 429 |
| `syncs`, `allSyncs`, `bodies` | 120 requests of the app in a minute per phone and 600 in all, and 20 whose body is on its way at the same time. Else 429 |
| `pushes` | 1500 notifications about SMS a minute. The rest is not sent. Calls are not counted |

A connection that does not take what it is sent is cut off when 2 MB wait for it, and so is one that cuts a message into more than 100 pieces.

### Logging in

A browser or an app that is logged in is a **login**. It has a secret of its own, which nobody sees or types: the cookie `__Host-cb` = `<id>.<secret>`, 12 and 43 characters `A-Za-z0-9_-`, 9 and 32 random bytes. HttpOnly, Secure, SameSite=Strict, Path=/, 400 days from the last use. The server keeps
only the SHA-256 of the secret. Each login can be ended by itself; then its connections are cut at once. If that is done from another device (`login.end`), somebody else may have this one, so the tickets that were made on it, for whomever, end with it. `/api/logout` leaves them alone.

A **ticket** gets one browser in, once. It has 12 characters, 60 random bits, `XXXX-XXXX-XXXX` from `0-9A-Z` without `I L O U`. When it is read, blanks and dashes are left out, small letters become capitals, `I` and `L` become `1`, `O` becomes `0`. The server keeps only its SHA-256. Each user has
one at most: a later one ends the one before. There are three ways to get one:

- on a page that is logged in, for another device of the same user: good for 10 minutes;
- from the admin, on their page: good for 7 days;
- on the server, with `node ticket.js`: for the admin, good for 1 hour. For the very first login, and for when no device is left. With `--first` it only makes one if nobody has ever been logged in; `deploy.sh` asks for that.

`POST /api/login` `{ticket, nonce}`: `nonce` is a random text of the page, 16 to 64 characters out of `A-Za-z0-9_-`. If the answer gets lost, the page asks again with the same one, and gets the same cookie again for as long as the ticket is good. For anybody else the ticket is `used`.
`{code}` in place of `{ticket, nonce}` does as well: that is a page from before v7 that has been open all the time.
The login gets its name from the user agent: `iPhone · Safari`, `Mac · GeoVoice`, `Windows · Edge`, `""` if that says nothing.

Before v7 there was an access code, and the cookie was `<expiry>.<mac>`, signed with a key made of `SESSION_SECRET` and `ACCESS_CODE_HASH`. Whoever still has one that is good is logged in as the admin: the server makes a login of it, always the same one for the same cookie, and `/api/me` answers
with a cookie of the new kind. If that login has been ended, the old cookie is no good either. Nobody can see such a device before it has come; that there can still be some is `older` below. They were good for 30 days, so it is over by itself then. The access code itself does not get anybody in any more.

### The key of a device

The cookie says who it is. What proves it is a key pair, as with a passkey: the device has made it, the private key never leaves the device, and the server has nothing but the public one. Whoever gets hold of a cookie, or of the database, has nothing that gets them in. (A passkey itself needs a domain, and most servers have none,
see [Deployment facts](#deployment-facts).) ECDSA with P-256 and SHA-256.

- In a browser WebCrypto makes the pair, not extractable, and IndexedDB keeps it: the page can sign with it, but it cannot read it.
- In the Mac app from 1.2 on the Secure Enclave of the Mac makes it and signs, see [In the Mac app](#in-the-mac-app). In an earlier one the page has no key.
- Each login has a pair of its own. The page forgets the one before when the owner logs out, and when a ticket has got it in.

On every connection to `/ws/client`, before anything else:

1. The server sends `challenge` `{challenge}`: 32 random bytes in base64url, for this connection only.
2. The page answers `login.key` `{key, signature, chip}`. `key`: the public key as SPKI, DER in base64, with both halves of its point: 91 bytes. `signature`: that of the text `geovoice login <challenge>`, `r` and `s` of 32 bytes each, in base64. `chip`: true if the private key is in the Secure Enclave. Without a key, or if it cannot get at it, the page leaves them out.
3. If the key is the right one, `hello` follows and everything else. If not, the server closes the connection with the code 4401; after 10 s without an answer it cuts it. A browser does not always get at what it keeps, so the page tries again; after four times 4401 in a row it asks for a ticket.

If the login has no key yet, `hello` follows the challenge at once, and the first key that comes is the one from then on. So a login has a key moments after it has begun. Whenever the server takes a key, it cuts the other pages of this login, for they are in without it. Those of the device come again and prove it.

A page from before v7 does not know the message `challenge`, and goes on without a key until its device has one, from another page of the same browser. From then on, after 2 s without an answer, the server sends `hello` with nothing in it but `old: true` and the new `build`. That makes such a page load anew. A page from v7 on that has only been slow does not take it for a `hello`.

**When a key gets lost**: Safari deletes what a page keeps, but not its cookie, once it has been in use for 7 days without anybody tapping or typing on that page. So the page tells when somebody does (a key that types nothing into a field does not count, as it does not for Safari): `login.touched` `{}`, at most every 6 hours, and only right after it, not for a touch from before the connection was lost. First it looks whether its pair is still kept, and puts it back if it is not: Safari can delete it under an open page, as when an iPhone rings after a week and the page is there before the tap. If that, or the login with a ticket, was more than 5 days ago, the server takes the key that comes with
the next proof in place of the one it has. The cookie alone is enough then, so the user's [Bark](#bark) says so, and the log of the server, at most three times an hour. An old cookie that has become a login counts as not touched before the first `login.touched`. A key in the chip does not get lost, so there it never happens. A browser that has lost its key earlier than that needs a ticket; it still has
its cookie then, and the login of that cookie ends.

### Between page and server

user = `{id, name, admin}`, the one who is logged in. login = `{id, name, madeAt, seenAt, key, online}`; `seenAt`: last used, `key`: where its private key is, `chip`, `page` or null if it has none, `online`: there is a page of it now.
For the admin only: users = `[{id, name, madeAt, seenAt, logins, phones, ticketUntil}]`, by `id`, the admin included. `logins` and `phones` (those with the app) are numbers, `seenAt` null if they have never been there, `ticketUntil` until when the ticket that nobody has used yet is good, else null.

- In `hello`: `user`, `login`, the id of the one this page belongs to, `logins`, `older` and `users`, null for anybody but the admin. `older`: there can still be devices that were logged in with the access code and have not been here since v7; only ever true for the admin.
- Server to all pages of the user: `logins` `{logins, older}` when they change. To the pages of the admin: `users` `{users}`.
- Page to server:
  - `login.key` and `login.touched`: see [The key of a device](#the-key-of-a-device).
  - `login.ticket` `{}`: a ticket for another device. The answer to this page: `login.ticket` `{ticket, seconds}`.
  - `login.end` `{id}`: ends that login, one of this user's, the tickets made on it, and the code for a phone (`device.code`), which can be on the screen there. With the id `older`, from the admin: from now on an old cookie is only good if it has become a login before. Also one that is signed later, by an older release to which the owner has gone back: that one renews its cookies, so it can be the one of a lost device.
  - From the admin only, from anybody else they are ignored: `user.add` `{name}` and `user.ticket` `{id}`, a new ticket for somebody who is there already. The answer to both, to this page: `user.ticket` `{id, ticket, seconds}`, after the `users` that has them in it. `user.name` `{id, name}`. `user.lock` `{id}`: ends all their logins, their ticket and their code for a phone, and switches their Bark off, because
    they cannot get in to do that. Their phones stay connected, for SMS and for calls.
    `user.remove` `{id}`: with all that belongs to them, for good; their phones are cut off, and get a 401 from then on. Only for somebody without logins, so mostly after a `user.lock`: that can be undone with a new ticket. The admin can be renamed, but neither locked nor removed.
  - `name`: 1 to 30 characters once blanks at both ends are gone.

When somebody has logged in with a ticket, the user's [Bark](#bark) says so, and that of the admin as well if the ticket was made by the admin for somebody else: it has been sent somehow, and may have been read on its way. The admin's Bark also says when an old cookie has become a login.

## The call program

No permission lets an app hear and speak in a SIM call. Only the shell may, uid 2000, the user that one is in `adb shell`. So what places and takes the calls is a program of its own, which runs as that user. It is in the APK of 通信中转, but never in the app's process. It runs once the owner has
switched calls on in the app, and then all the time, on mobile data as well. Who disconnects the phone from the server switches them off with that.

### How it is started

The app does it by itself, as a computer would, over the phone's own wireless debugging. Nothing of that leaves the phone.

1. **Once** the owner has the phone accept it. For that Android shows six digits ("Pair device with pairing code"), and a notification of the app takes them, because Android gives them up when the owner leaves that page. In the phone's list of computers the app is then called `GeoVoice`. Its key stays in the app.
2. **Every time** it takes Wi-Fi, for without it Android has no wireless debugging. The app switches that on (`adb_wifi_enabled`; if the phone does not let it, the owner has to), finds the port, which is another one each time (Android announces it as `_adb-tls-connect._tcp`; if that does not get through, the app tries them all), runs one line there (`Link.command`), and switches it off again
   unless it was on for something else. That line takes `calls.sh` out of the APK, puts it into `/data/local/tmp/callbridge` and has it do `start`.

   In a Wi-Fi that the owner has not allowed for good, the phone asks them each time wireless debugging goes on, and after a restart there may be nobody to answer. So `start` also says `asks` if it is like that, and the app tells the owner. Its button then has the phone ask once more, and `calls.sh asks` says whether that has helped: `asks` or `trusted`.
   Only the owner answers, never the app. If they do not within a minute, the program takes the question off the screen, which Android counts as a no.

   If the answer comes after the app has given up, Android 17 has the service on although the switch is off, and tells nobody. So after its last try the app listens for the service for another ten minutes, and whenever it has switched it off, it looks whether nothing answers there any more. If something does, it takes on and off once more.
3. `calls.sh start` ends what still runs, also [one from before 3.0](#a-call-program-before-30), and has the phone leave the program alone:
   - `adb_enabled` 1. Android ends everything that was started over adb as soon as neither kind of debugging is on, and wireless debugging goes off with the Wi-Fi.
   - `adb_allowed_connection_time` 0. Else the phone forgets the app's key after 7 days.
   - The app gets the permission `WRITE_SECURE_SETTINGS`, so that it can switch wireless debugging on after the next restart of the phone.

   Then it starts `calls.sh loop` in a session of its own, and ends with the line `started`; or with `busy` if there is a call, and then it has done nothing. Before that it says `was <setting> <value>` for each setting that it is about to change, or has changed an earlier time, and `denied <what>`
   for what the phone does not allow, a setting or `grant`. Then calls work, but may need the owner again after a restart. Only without `adb_enabled` it does not start: with the Wi-Fi the program and its guard would end too, and nobody could hang up a call. Then its last line says so, in words for the owner.

   What the settings were is also kept in files next to it. `calls.sh loop` puts them back when the program is not wanted any more. The app does the same if calls are switched off while no program runs. It remembers these two settings only, whatever else it is told: another app on the phone could have answered in place of Android.

   Once it has run, the app says `again` in place of `start`. That is the same, but if USB debugging is off by then the owner has switched it off, and may have had a reason: it does nothing, and ends with `off`.
4. `calls.sh loop` runs `CLASSPATH=<apk> app_process / dev.callbridge.Daemon <application id>`, and again when that has ended. Each time it first takes `calls.sh` anew out of the APK and goes on as that one, so with the app everything is up to date.

   | Exit code | Meaning | The loop |
   |---|---|---|
   | 0 | it is not wanted, or not any more, or the app has been removed | waits until a call that was on is hung up, for without any debugging nobody could do that, puts the settings back, and ends. If there is no app it deletes its folder too |
   | 2 | it cannot be started like this | ends |
   | 3 | it runs already | ends |
   | 4 | the app has been updated, or belongs to another server | starts it again at once |
   | 5 | the owner has stopped the app by force, or switched it off | ends. The app starts it again when it is opened |
   | any other | something has gone wrong | starts it again after 5 s. If it has not lasted a minute ten times in a row, after a minute, later after ten |

When the phone restarts all of that is gone. The app starts it again once it runs itself, which on a phone with a screen lock is after the first unlocking, and once there is Wi-Fi. If it does not work it tries again: after 10 s and a minute, with the next network, every hour, and when the owner has switched wireless debugging on. If the phone does not know the app's key any more, or the owner has switched USB debugging off, only the owner can help. As long as calls do not work
the app tells the server why, see `problems` in [Between app and server](#between-app-and-server).

### How it and the app find each other

An app cannot look for a process of another user. So it is the program that comes: it calls `hello` of the app's ContentProvider (`<application id>.calls`), which starts the app if it does not run. Nobody but the shell and root gets an answer there.

- The program brings `program`, a Binder (`IProgram`): `problem()`, null if it is connected to the server, else why it is not, in words for the owner; `busy()`, there is a call or the phone rings; `changed()`, what it has been told is different now; `stop()`, end for good, and hang up if there is a call; `closeQuestion()`, take away what the phone asks about wireless debugging; `useSim()` and `endSim()`, for [choosing the SIM](#choosing-the-sim). A program that is older than the app answers 0 to what it does not know.
- It gets `address` and `token` of the server, `apk`, the path of the app's APK, and `app`, a Binder that lives as long as the app's process. Nothing in the answer: calls are switched off, or the phone is not paired with a server, or that does not know it any more. Then the program ends with 0. No answer: it asks again later.
- Each side hears when the other one ends. The program then says hello again, after 10 s, and less and less often if there is no answer. The app gives the program 25 s to come back by itself, then starts it.
- If a later answer is another one than the first, the program ends with 4 as soon as there is no call, and begins anew with that. If the app is no longer there it ends with 0, but only after half a minute, because in the middle of an update there is none either. If the owner has stopped the app by force it ends with 5, because its hello would start the app.

So the program has the token in no file and in no argument, where others could read it. It is the one of the phone, and the program connects with it to `/ws/phone`.

### A call program before 3.0

It was an app of its own, a computer had to start it over a cable, and it knew nothing of 通信中转. It says in `X-Phone-Id` which phone it is: `[A-Za-z0-9_-]{8,64}`, made at its first start; without a usable one the phone counts as `phone` (1.0). That is its `id` in `phones`. Its token is one of these:

- the one whose hash is in `PHONE_TOKEN_HASH`. All phones of the admin can use it.
- one of its own, `own.<secret>`, from **`POST /caller/pair`** `{code, phoneId, model}` -> 200 `{token}`. `code` is the one from `device.code`, with the same rules and limits as for [`/device/pair`](#between-app-and-server), `phoneId` what stands in `X-Phone-Id`, `model` the name it gives in `phone.hello`. It belongs to the user whose
  page has shown the code, and from then on this `X-Phone-Id` gets in with this token only.

In `hello`, and to all pages of the user when it changes: `callers` = `[{id, model}]`, those with a token of their own, connected or not. Page to server: `caller.remove` `{id}` ends the token and the connection. The id stays closed, also for the token that the phones of the admin share, until the phone is paired again.

When the app starts its own call program, the old one is ended and its files are deleted, the token among them. On the server a token of its own stays good until the owner removes the phone on the page.

## Incoming calls

A call that rings on a phone is offered to the owner: the iPhone rings, and the page shows it. There the owner answers or declines.

### On the phone

1. **Noticing.** As long as no call of ours is on, the call program looks twice a second: `TelecomManager.isInCall`, which costs next to nothing, and only if there is something, the telephony registry. A call is offered if exactly one SIM slot rings
   (`mRingingCallState` 5, or 6 for one that came in during another call and is the only one left) and nothing else is on the phone, neither on a SIM nor in an app (as the ringing hides that from the audio mode, `dumpsys audio` is read as well, and `dumpsys telecom`: if an app has begun to ring first, the answer would go to that one). The number stands beside it, `mCallIncomingNumber=`. If it is not there yet the program looks again for up to 1 s, then offers the call with `""`. A number that
   comes later is sent with the same id.
2. `call.incoming` `{callId, number, sim, at}`: the phone makes the `callId`, 32 digits `0-9a-f`. `number` as Android has it, `sim` the subscription id, missing if nobody knows it. It is sent again right
   behind the `phone.hello` of every new connection for as long as the call rings. While it is offered, `call.start` is answered with `phone_busy`.
3. The phone goes on ringing by itself, as loud as it is set to. With `call.silence` it stops that (`TelecomManager.silenceRinger`). The server sends it when a page says that the owner is looking at the call.
   Nobody can tell whether the iPhone rings, so the phone does until then: nobody misses a call because a notification did not get through.
4. Two looks in a row without the ringing and without a call in its place: `ended`, `rejected` if the call log says within 1 s that somebody has declined it at the phone (`type` 5), else `missed`. A call in its place: `taken`, and hands off, it is theirs.
   Before an `ended/missed` comes `call.missed`, with all that is known about the call. It is repeated behind every hello until the server has answered it with `call.noted`, also if the server has never heard of the call because there was no connection. (The last 100, until the program ends.)
5. **Declining** (`call.hangup` with `rejected` or `local_hangup`): the end-call key, which declines a call that only rings, if it is the only call on the phone, and again if that does not help. `ended/rejected` once the ringing is gone. If there is another call the key would hit that one: then
   nothing is pressed, and `rejected` is sent at once. What was declined is not offered a second time.
   Any other reason (`client_lost`, `rtc_failed`, ...) is not the owner's wish: it ends only the attempt to answer, the phone rings on, and the call is offered again with a new id.
   To hang up one that Android has already been asked to answer is no declining: `ended` comes only once it has been gone for 1.5 s, because the answer can still take effect.
6. **Answering** (`call.answer`), in this order: wait until the guard is there and WebRTC is connected; look once more whether it still rings and is still the only call; leave the note `answer` for the guard and on disk; silence the phone's own sound;
   `TelecomManager.acceptRingingCall` as an audio call; after 3 s without effect the call key (`input keyevent 5`). If the first step takes longer than 15 s nothing has happened to the call yet: `ended/rtc_failed`, and if it still rings it is offered again, with a new id.
   If it still rings but is not alone any more: `ended/phone_busy`, and it is offered again once it is alone. If somebody at the phone takes another call in the meantime: `ended/phone_busy`. The phone's own microphone starts muted.
7. From the moment Android has been asked to answer, the call is ours and must not be left alone: whatever happens then, it is ended with the end-call key, a call that still rings as well as one that is on. Not on within 10 s: `ended/error`.
8. Once it is on (`active`), all rules for calls apply as they do to one that was dialled here, second calls, guard and watchdog included. Its entry in the call log has `type` 1 and the time when it began to ring.

### On the server

- Each phone has at most one call that rings; a new id takes the place of the old one. The first becomes the current call as soon as there is none. Others wait, and are offered once the current one is over, the oldest first.
- `call.answer` goes out only if the call still rings. The next word from the phone is `active` or `ended`; if none comes within 20 s the server hangs up with `rtc_failed`.
- When the phone names a call again that has been taken, its connection was gone. Then `call.answer` is repeated, and behind it the last `rtc.offer` of the page and its first 100 `rtc.ice`, and the 20 s begin anew. What has arrived before changes nothing.
- To hang up a call that only rings has the reason `rejected`. If the owner hangs up while the phone has not confirmed a hang-up for another reason, it is told the owner's instead, or it would offer the call again.
- When the server stops it does not decline a call that only rings: the phone offers it again to the next one.
- If the phone's socket drops while the call rings, rule 7 holds. A call that nobody has taken by then counts as missed: the phone may be gone for good.

## Recent calls

The server keeps every call once it is over, the newest 5000 of them: each one a page has placed (from `call.accepted` on, also if it came to nothing) and each one that has come in, whatever became of it. Echo tests are not kept. An attempt to answer that has failed
(`rtc_failed`, `client_lost`, `phone_busy`, `phone_lost`, `error`) is kept as well, because the caller may be gone. If the phone rings on and offers the same call again, with another id, that takes the place of the attempt once it is over.

call = `{seq, dir, number, line, at, activeAt, endedAt, reason}`. `seq` is the order in which they were stored. `number` is written as the `thread` of an SMS, so that it is the same party on every line, and `""` if it is withheld. `line`: the owner's number it went through, as text to be shown, from what was known then. `at`: when it was placed or
began to ring, `activeAt`: when it was answered, null if it never was. `reason` as in `call.state`. One that came in and was never on: `missed`; `rejected` or `local_hangup` if the owner has declined it, also if the caller was quicker; `taken`; anything else: answering went wrong, and the caller is gone.
A phone that has lost its connection tells its missed calls later, so a call can come in below others. Told twice it is still one. What is told later about it can only make it better, with the same `seq`: an attempt to answer that has failed can become `missed`, and one that counted as missed because the phone was gone can become anything else.

- Server to page, in `hello` and to all pages on every change: `calls` `{calls, missed}`: the last 50 by `at`, newest first, and how many missed ones the owner has not seen yet. Always as they are now.
- Page to server: `calls.seen` `{upTo}`: the owner has the list before their eyes, `upTo` is the highest `seq` in it. `calls.clear` `{upTo}`: forget all of them up to there.

## SMS

The app 通信中转 does everything about SMS, on each of the owner's phones. It comes back by itself after a reboot; a phone with a screen lock has to be unlocked once first.
The [call program](#the-call-program) has nothing to do with it: whatever becomes of that, SMS go on. Telegram is a second, separate way in the same app, and goes on working whatever happens to this one.

A **line** is one of the owner's numbers: a SIM in a phone, known by the phone and Android's subscription id.

### Between app and server

HTTPS and JSON, always started by the app. Every request can be repeated without harm.

**`POST /device/pair`** `{code, phoneId, phone}` -> 200 `{token}`. The owner gets the code on the page (`device.code`) and types it into the app. The phone then belongs to that user.

- `code`: 8 digits, good for 10 minutes. Each user has one at a time, never two the same, and it belongs to the first phone that uses it: for that one it stays good until it expires, because the answer with the token can get lost.
- `phoneId`: SHA-256 of `<package name>:<ANDROID_ID>` in hex. A phone that pairs again keeps its entry and its lines, and its old token dies, for its call program too (rule 8). The app may have forgotten what it has sent (installed anew), so
  every SMS it had been given and has not settled becomes `unknown`/`paired_again` and is never offered again. A request held under the old token is answered with nothing, not with 401.
  A phone that pairs with the code of another user than before is a new one there. For the user before it has been removed.
- 403: wrong or expired code. 429: 5 failures per IP in 10 minutes, counted only while there is a code. 1000 failures in all end all codes. 507: this user has [too many phones](#what-one-of-them-can-take-up).

**`POST /device/sync`** `{wait, phone, events}` with `Authorization: Bearer <token>` -> 200 `{send, telegram?, share?}`. The token is `<device id>.<secret>`, 32 random bytes; the server keeps only the SHA-256 of the secret. The call program of this phone comes to `/ws/phone` with the same one.

- `wait`: seconds the server may hold the answer, 0 to 300.
- `phone`: `{model, version, canSend, lines, problems, telegram, share}`, complete every time. `model` is the name the owner knows the phone by (Android's device name).
  - `lines`: `[{sub, slot, carrier, name, number, country}]`, the SIMs that are in the phone now. `number` is empty if the phone cannot read it, `country` is that of the SIM (`cn`, `hk`, ...). `null`: the app may not
    read them, or sees none in the first 3 minutes after a restart, when Android does not know them yet. In both cases the server keeps what it has.
  - `canSend`: the app may send SMS.
  - `problems`: what the owner should put right at the phone: `no_receive`, `no_send`, `no_phone` (the permissions to receive, to send, to read the SIMs), `battery` (not exempt from battery optimisation), `otp` (Android withholds
    some SMS with codes, see below), `telegram` (switched on, and failing for more than 10 minutes), `crashed` (in the last 24 hours). As long as the [call program](#the-call-program) does not run and is not just being started, one more says why (from 3.0 on): `calls_off` (the owner has not switched calls
    on), `calls_wifi` (no Wi-Fi, which it takes to start it), `calls_debugging` (wireless debugging cannot be switched on or does not answer, or the owner has switched USB debugging off again), `calls_pair` (the phone does not know the app's key, or not any more), `calls_failed` (anything else).
  - `telegram`: whether the app also forwards to Telegram, true or false. null, or missing in an app before 2.1: it cannot be switched, because no bot is set up there.
  - `share`: how things are with [sharing](#waking-the-phone). Missing in an app before 3.3, which cannot do it.
- `events`: at most 20 and 256 KB, but at least one if there are any, oldest first:
  - `{type:"sms.received", id, from, text, at, sentAt, sub, slot}`: `id` is made when the SMS arrives, `at` is when it arrived, `sentAt` what the network says. `sub` and `slot` are null if Android does not say.
    The server stores `text` without control characters (some senders put U+0001 in front) and without blank space at either end.
  - `{type:"sms.status", id, state, error}` about an SMS from the page.
- `send`: `[{id, sub, to, text, expired}]`, oldest first: every SMS for this phone that it has not reported on yet. Any report about an SMS ends the offering.
- `telegram`: true or false if the owner has switched that on the page and the phone has not said the same since. The app sets its own switch to it, and says so with its next request, which it sends at once.
- `share`: what the phone is to do about [sharing](#waking-the-phone).

The server stores the events and picks what is to be sent in one transaction, and answers after it. **What a 200 confirms has survived a power cut.** If anything goes wrong it answers 500 and nothing of the request is stored.
It never refuses a request because of what an event looks like: one it cannot use is confirmed and ignored (logged by type), and an SMS with a usable id is always stored, whatever its other fields look like. Only if this user has no [room](#what-one-of-them-can-take-up)
for another SMS it answers 413, and nothing of the request is stored. An SMS that it has already, and what has become of one from the page, need no room.

It answers at once if there were events, if there is something to send, to switch or to do about sharing, or if `wait` is 0. Else it holds the request until there is, `wait` is over, or a newer request with a `wait` comes from the same phone (then
the older one is answered with nothing). A phone is **online** while a request is held and for 60 s after the last answer, the one to `pair` included.

401: the token is not good (any more). 413: over 1 MB, more than 100 events, or no room. 429: too many requests, see [the limits](#what-one-of-them-can-take-up).

### What becomes of an SMS from the page

It goes out now or not at all, and at most once. If nobody can tell whether it went out, the page says so.

| State | Meaning |
|---|---|
| `queued` | the server has it. `handedAt` is set once it was in an answer to the phone; from then on only the phone can say what became of it |
| `accepted` | the phone has it and is about to send it |
| `sent` | the network has taken all parts |
| `delivered` | the other side has it. For later: the app does not ask for delivery reports yet |
| `failed` | it did not go out. With `partial`: only some parts did |
| `unknown` | it may have gone out |

A report counts only if its rank is higher: queued 0, accepted 1, unknown 2, failed and sent 3, delivered 4. A state the server does not know counts as `accepted`.

- The page gets `phone_offline` at once if the phone is not online. An SMS that no request has fetched within 60 s becomes `failed`/`phone_offline`.
- `expired` is true from 5 minutes after the server got it. A phone that sees the id for the first time then must not send it any more and reports `failed`/`expired`; one that knows the id reports its state again.

`error`, set by the server: `phone_offline`, `removed` (the owner removed the phone), `paired_again`. By the phone: `expired`, `no_line` (the SIM is not in the phone), `no_permission`, `bad_number`, `emergency_number`, `short_number`,
`limit`, `no_service`, `radio_off`, `rejected` (by the network), `partial`, `no_result`, `other`. `:<number>`, Android's result code, may follow the word. The page shows a word it does not know like `other`.

### Between page and server

Only over `/ws/client`, so that nothing overtakes anything. Values always come from the database after the change: a page never adds or subtracts.

message = `{seq, id, dir:"in"|"out", thread, address, text, device, line, at, sentAt, storedAt, state, handedAt, error, read}`. `seq` is the order of arrival at the server, and the order everywhere: `at` is only shown. `read`: 1 if it has been seen by itself, 0 if only `seen` counts for it.
thread = `{key, last: message | null, lastIn}`; `last` is null once nothing is left, `lastIn` the highest `seq` of a received one, or 0.
device = `{id, paired, model, version, canSend, online, seenAt, problems, telegram, telegramWaits, share, lines:[{id, sub, slot, carrier, name, number, country, active}]}`, `share` as in [Sharing](#between-page-and-server-2). One that was removed stays in the list with `paired: false`, and a line that is not in the
phone with `active: false`, because old messages point to them. `telegram` is what the owner wants, null if it cannot be switched, and `telegramWaits` true as long as the phone has not said that it is so.

Page to server:

- `sms.threads` `{before?}`, `sms.messages` `{thread, before?}`: 50 at a time, or less if they are so long that together they have more than 250,000 characters, newest first; `before` is the `seq` of the last entry of the last answer (for threads: of its `last`). While `more` is true, the page ignores a thread
  or an SMS older than that when it comes in an `sms` message, or everything in between would be missing.
- `sms.send` `{id, line, to, text, age}`: `id` is made by the page, `to` is what the owner typed or the key of the thread, `age` the milliseconds since the owner pressed send, by the page's own clock. **The server looks for the id
  first**: if it knows it, with the same line and text, it answers with that SMS as it is now and checks nothing else (with `deleted: {id}` if the owner has deleted it).
- `sms.seen` `{seq, thread?}`: the owner has seen the list up to here, or with `thread` only that thread. It only moves forward. `unread` = received ones that neither covers; `seen` is where the list stands, and moves along once nothing is
  unread. The page says so for whatever is on screen: the list, or a thread that is not scrolled up to older ones.
- `sms.delete` `{thread, upTo}` or `{id}`: only on the server; the phone keeps its own copy. The row stays without its contents, so that a repeated upload does not bring it back and a repeated send does not send it again.
  One that is `queued` or `accepted` is not deleted. The contents are overwritten in the file. Of a number a copy can stay where SQLite has moved it from, so within a minute after something has been deleted the server writes the whole file anew, unless there are more than 50 MB in it or the disk is nearly full.
- `device.code` `{}`, `device.remove` `{id}`, `device.telegram` `{id, on}`.

Server to the page that asked: `sms.threads` `{before, threads, more}`, `sms.messages` `{thread, before, messages, more}`, `sms.rejected` `{id, reason}`, `device.code` `{code, seconds}` (the same code again while nobody has used it and it has
more than 2 minutes left).

Server to all pages: `devices` `{devices, paired?}` when something about them changes (`paired`: the id of the phone that has just been paired), and one type for every change of the SMS: `sms` `{unread, seen, thread?, messages?, deleted?}`.
`messages` are new or changed ones, `deleted` is `{id}` or `{thread, upTo}`. If both are there, `deleted` comes first: one that is still on its way stays, and is in `messages`. An SMS that was uploaded twice is announced once.
`devices` comes before the first SMS of a line that is new.

`sms.rejected`: nothing was stored and nothing goes out. That is final for this id: every later copy gets the same reason (the server remembers the last 1000), and to try again the page makes a new id. Reasons: `bad_number`, `emergency_number` (rule 1), `short_number` (Android would ask on the phone's own screen first: `1066...` on a SIM of country `cn`, up to 5 digits on any
other), `wrong_line` (a mainland mobile number without +86 on a Hong Kong SIM, or 8 digits of a Hong Kong number on a mainland one), `bad_text` (empty, or over 1000 UTF-16 units), `no_line` (not in a paired phone at the moment), `cannot_send`,
`phone_offline`, `rate_limited` (60 an hour and 200 a day, counted in parts, because that is what they cost: up to 70 characters are one part, a longer text has 67 in each), `no_room` (this user has [too many SMS](#what-one-of-them-can-take-up)), `too_old` (unknown id and `age` over 60 s: certainly not sent), `id_used` (known id, other contents, or one that another user has).

**Threads**: one per other party, over all lines. Its key is the number in international form if that is certain: a mainland mobile number (`+86`, `0086`, `86` or nothing in front, the last only on a mainland SIM) and an 8-digit Hong Kong
number (`+852`, likewise). Everything else stays as it came: a thread too many is harmless, a forged `+8695588` in the bank's thread is not. The rule is only in the server.

### In the app

1. **Telegram comes first.** `SmsReceiver` queues the Telegram job, then writes the event, then wakes the service, each in a `try` of its own. Every way into the new part catches everything. If the process dies of an exception all the same,
   the new part keeps quiet for 2 hours: after two crashes within 2 minutes, or 12 in 12 hours, Android would start the app for no SMS any more until somebody opens it.
2. A foreground service (type `remoteMessaging`) keeps one request open all the time while the phone is paired. One loop does everything: post the oldest events with `wait` 0, or if there are none wait for something to send (240 s).
   A new event or another network cuts the waiting short.
3. The CPU sleeps, so no timeout can be trusted: every wait of the loop has one and the same exact alarm behind it, which cuts the connection or ends the pause. The wake lock is held only while something is being done.
4. After a failure: 2, 5, 15, 30, then 60 s, and 5 minutes once it has lasted for an hour. A new network starts again at the beginning.
5. The service is started when the app is opened, after a reboot, after an update, by an SMS, by the alarm and by an hourly job. If Android does not let it start (in the background, without the exemption from battery optimisation), a job does
   one round without waiting: at once after an SMS or a result, else with the hourly one.
6. 401: stop, keep the token and the events, say so in the app, and try again with the hourly job. Only the owner ends a pairing, or a new one replaces it. An answer that arrives for a pairing the app no longer has is thrown away.
7. Before sending, in this order: known id (report again), `expired`, permission, number, SIM in the phone right now, short number, one at a time (the next one only when every part of the last has a result, or after 2 minutes: Android 17 may hand
   an SMS to the default SMS app to go out as RCS, and loses or doubles one that comes in between), at most 25 parts a minute (from 30 on Android asks on the phone's screen), its own limit a bit above the server's. **SmsManager is never called for a
   subscription that is not active: Android would send through the other SIM without a word.**
8. The id and the event `accepted` are written in one transaction, on disk before SmsManager is called. Ids are never forgotten while the phone is paired.
9. Results by code: -1 sent. Certainly not sent: SmsManager itself throws, or 2, 4, 5, 6, 7, 8, 28, 29, 32, 33, 102, 104, 107, 109, 110, 114, 116, 117, 120, 134. Anything else: `unknown`. No result for 10 minutes, or the phone has restarted since:
   `unknown`/`no_result`; a later result still counts.
10. An answer read more than `wait` + 60 s after the request began is thrown away, because `expired` in it is out of date.
11. The app's `targetSdk` stays 36. From 37 on Android 17 withholds every SMS with a code. Those in two formats (a last line like `@example.com #123456`, or with the hash of an app that is installed) it withholds anyway, unless the owner allows
    it once with `adb shell cmd appops set --uid sinogello.geovoice READ_OTP_SMS allow`.
12. The switch for Telegram in the app and the one on the page are the same: whoever has moved it last wins, and the app tells the server at once. While it is off an SMS only goes to the server.
13. The owner can give the server another address while the phone stays paired, for a server that has moved. The app asks the new address with its token first, and only if that knows it, the new one takes the place of the old; what is not uploaded yet stays, and the call program starts again with the new one. A
    token never goes anywhere the owner has not typed.
14. An address that has just been typed can be a stranger's, by a slip. So before the token goes there, or the code for pairing, the app asks for `/healthz`, with neither of them nor a number in it (from 3.2 on). If that does not answer `ok`, nothing else follows.

### On the page

The call comes first. SMS must never disturb it:

1. A message from the server goes to the call part first, then to the SMS part inside a `try`. If the SMS part does not load, calling still works.
2. Keys send tones only while the call screen is up and no field has the focus.
3. When a call ends while SMS or the settings are on screen, they stay on screen. A strip at the top shows what goes on with the call, and leads back to it.
4. Swiping back never leaves the page during a call. Entries in the history are made only inside a tap.
5. An error in the SMS part never ends a call. The end of the login does: if the connection drops and `/api/me` then answers 401, the page ends the call and asks for a ticket.
6. A call that comes in is a card on the screen with the keypad, and a strip over the SMS and the settings: number, SIM, 拒接, 接听. While another page has a call it says so and offers to end it.
7. A browser in which WebRTC is switched off, as extensions against "WebRTC leaks" do it, is told so before anything is dialled.

What the owner sends is written down first (localStorage), then sent, and repeated with the same id after every `hello` until the server has said something about that id. Text of an SMS is shown only through `textContent`, without links.

In a wide window on a computer (`wide` in `views.js`) the list of SMS stays beside the thread, and the list of settings beside the one that is open. There an SMS counts as seen only while the window has the focus.

**A phone is one card in the settings**, with its SMS and its calls: what `devices` and `phones` say under the same `id`. A [call program before 3.0](#a-call-program-before-30) has another id than its phone. It belongs to the one with the same `model`, unless two are called like that; otherwise it has a card of its own, for calls only.
When such a phone changes over to the call program in the app, its numbers are new ones to the page. So the owner has to choose once more which one to call from, even if there is only one: the page never takes another than the last by itself. If the old program had a token of its own, that is removed together with the phone.

While a phone is online and its call program is not in `phones`, its card says why, by the word in its `problems`. If there is none the call program has only just gone, or is just starting: then it is what `calls_failed` says. An app before 3.0 has no call program in it, and has to be updated first. As soon as the call program is there
the word does not count: it can be some seconds old. `calls_off` is what the owner wants, so it is no warning, and there is no red dot at 设置 because of it, as there is for the others.

### In the Mac app

The app loads the page from the server and does not know this protocol. The two speak through `public/host.js`:

- The page tells how things are now, and only when they change: `ring` `{id, who, line, hint}` for a call that can be taken, else null; `call` `{muted}` while it has one, else null; `unread`; `seen`; `login` true while it asks for a ticket, else null. `sms` lists what is new, once each. After a time without a connection, as when the Mac has slept, that is only the last one of each thread. `missed` does the same for missed calls: `[{id, who, line}]`;
  `missedSeen` is true while the owner knows of all of them. `unread` counts the SMS and the missed calls together. `server`: the owner wants to see or change the server's address.
- The app calls functions by name: `answer(id)`, `decline(id)`, `hangUp()`, `mute()`, `tab(name)` with `phone`, `sms` or `settings`, `open(thread)`, `write()`, and `wake()` when the Mac has slept or has another network. Then the page connects anew. If it asks for a ticket because the server has not taken its key, it tries that once more: the chip can have been out of reach for a while.

- The app calls itself `GeoVoice/<version>` at the end of the user agent. From 1.1 on it knows `missed`, `missedSeen` and `server`.
- From 1.2 on it has [the key of this device](#the-key-of-a-device), one for each address of a server. The page hands a challenge to the handler `key` and gets `{key, signature}` back, or null if this Mac cannot sign: it has no Secure Enclave, or what the app has kept is damaged or from another Mac. Null in place of the challenge: the app forgets the key. It answers nobody but the page of the server itself, not a frame in it.
- The address of the server is a setting of the app, `https://`, a host and, if it is not 443, a port. The one from the build is only what it begins with.

Each side ignores what it does not know, so an app that was built earlier works with a newer page.

## Sharing mobile data

Another device of the owner, a **client**, goes online through one of the phones and its mobile data, wherever the two are. A site sees the address that the phone has from its carrier, never that of a Wi-Fi. TCP and UDP. Why it is built like this stands in [docs/share-mobile-data.md](../docs/share-mobile-data.md), what to mind with Android, Caddy and the clients
in [docs/share-mobile-data-build.md](../docs/share-mobile-data-build.md). The app needs no root for it and nothing from the shell: any app may ask for mobile data beside the Wi-Fi, and bind a connection to it.

```
client (Surge, Clash) ==== Trojan in a WebSocket ====> relay <==== one connection per site ==== app, on the phone ---- mobile data, nothing else ----> site
                                                         | JSON over a Unix socket
                                                   main program: who may, how much, and waking the phone with the answer to /device/sync
```

The **relay** is a program of its own on the server, as a user of its own and without any network: it has two Unix sockets, one for Caddy and one for the main program. It reads neither the database nor the tokens of the phones. If it fails, SMS and calls go on.

A phone shares if the server has `SHARE_SOCKET`, the owner has switched it on in the app, and has not paused it on the page. The page can pause it, but never switch it on.

In the code `device` is the phone, as everywhere, and the device that goes online through it is `client`. In `phones.js` the word `share` was already taken, for the limit of work; what belongs to this is called `sharing` in the code of the main program.

### Waking the phone

`phone.share`, in every `/device/sync` from 3.3 on: `{on, roaming, state, why, opened, told, address, sim, udp, chosen}`.

- `on`: the owner has switched sharing on at the phone. `roaming`: also while the SIM roams.
- `state`: `idle` (no mobile network asked for, no connection to the relay), `starting`, `ready` or `failed`. It is never `starting` for more than 24 s, and seldom for more than 10.
- `why`, with `failed`, else null: `no_mobile` (mobile data is switched off, no SIM, flight mode), `no_signal` (Android gives no mobile network, or says that nothing goes through it for the time being), `roaming` (and the owner does not want that), `vpn` (a VPN on the phone lets no app past it), `blocked` (there is a mobile network, but nothing gets through), `no_server` (the relay cannot be reached), `crashed`.
- `opened`: the last number it has acted on, 0 if none. `told`: the highest `id` of a client that it has told its owner of, 0 if none. Both begin with 0 again when the phone is paired with another server or as another user's.
- `address`: the address from which the mobile data of this `sim` goes out, as the relay last saw it, also when there is none at the moment, `""` if not known. `sim`: the subscription id of the SIM that mobile data goes through now, or would go through, null if there is none. Before 3.5 it was only known after the first use, and `address` could be that of another SIM.
- `udp`: true, from 3.4 on. Without it the app can do TCP only.
- `chosen`: `{id, state, why}`, from 3.5 on: what has become of the last [choice](#choosing-the-sim). Without it the app cannot do that. Before the first one it is `{id: 0, state: "done", why: null}`, and again when the phone is paired with another server or as another user's. A `state` that the server does not know counts as `going`.

`share` in the answer: `{open?, key?, added?, choose?}`. It is in every answer to a phone that has sent `phone.share`, also if there is nothing in it: by that the app knows that this server offers sharing. An app older than 3.3 gets none.

- `open`, `key`: connect to the relay now. `open` is a **number**: the time in milliseconds when it was made, but always higher than the last one of this phone and than what it has `opened`. `key` is 32 random bytes in base64url. It opens `/share/phone` for this number and nothing else. The token of the phone never goes to the relay, because whoever has that reads SMS and places calls.
- `added`: `[{id, name}]`, the clients with an `id` above `told`. The app shows its owner a notification about them, and says the new `told` with its next request, whether or not the notification could be shown.
- `choose`: `{id, sub}`, see [Choosing the SIM](#choosing-the-sim).

The relay says for which phones a client waits and when it takes a new number, see `wanted` in [Main program and relay](#main-program-and-relay). The main program makes the numbers:

- Two numbers for one phone are at least 10 s apart, those for `share.test` included. One that is wanted earlier is made when the 10 s are over, if it is still wanted then.
- The relay has the new number in its list before the phone hears of it.
- The number is in the answers until the phone says it in `opened`, but only while a client waits or a test goes on. The `key` is only in memory: if the main program has been restarted in between, it makes a new number in place of that one. It does so too when what the phone has `opened` goes down: then it has been paired anew and would begin the last number again at `<number>.0`, and the relay may already have had a higher session of it.
- As long as the phone has not said the last number, what it says of its `state` is about an earlier one. Until then it counts as `starting`.
- It releases a request that waits at most 6 times a minute for one phone because of sharing, whatever the app does.

The app, when `open` is higher than `opened`: it notes that as `opened`, sets `state` to `starting`, has its next request go out at once, and only then begins. Also if it thinks that it is `ready`: then it drops its free connections and connects anew. A number that is not higher is ignored. One that comes while sharing is off, or while `SyncService` does not run, is not noted either: it will be in the next answer again. Whenever its `state` or `chosen` changes or its owner uses one of the two switches, the next request goes out at once; anything else waits for that one.

It has to be as strict as that because the server answers each request at once for as long as it wants something, and an app that has got more than 20 answers in a minute keeps quiet for the next one, with the SMS as well. With these rules there are 6 a minute at most, whatever clients, phone and network do.

### Choosing the SIM

A phone with two SIMs uses one of them for mobile data, for its own apps and for the clients. The owner can choose the other one on the page. That is the phone's own setting: it goes for the whole phone, and it stays. No app may change it, but the shell may, so the [call program](#the-call-program) does it. Without that the owner has to do it at the phone.

The new SIM can turn out to have no data, and then, without Wi-Fi, nobody could reach the phone any more. So it is only a trial at first, and the phone goes back to the SIM from before if the server does not answer over the new one.

1. A page says `share.choose`. The main program gives that an `id`, made like a number, and the phone gets `choose` with every answer until it says this `id` in `chosen`, at once if it can, but for 3 minutes at most. It has one at a time.
2. The app, when the `id` is higher than the one in `chosen` and it is not at another one: it notes it on disk, has its next request go out at once with `going`, and does the rest beside the loop, with the phone kept awake. If mobile data is switched off, or the SIM roams and the owner has not allowed for that, that is the end of it: the page never switches anything on that is off at the phone.
3. It has the call program take the new SIM, `useSim(sub, seconds)`: 1, it has; 2, there is a call; 3, no such SIM is in the phone and switched on; 4, Android has not let it. What it does is what the phone's own settings do: `SubscriptionManager.setDefaultDataSubId`, by which Android also switches off the data of every other SIM, and then `TelephonyManager.setDataEnabledForReason(DATA_ENABLED_REASON_USER, true)` for the new one. It also deletes `user_preferred_data_sub` from the global settings: there are systems that go back to the SIM noted there when the phone restarts, and have its data switched off.
4. The app asks Android for the mobile network of this SIM and of no other (`TelephonyNetworkSpecifier`), and asks the server for `/healthz` over it, again and again for a minute. With Wi-Fi as well: when the phone leaves that it would be too late.
5. If the server has answered, `endSim(true)`, and it stays like that. Else `endSim(false)`, and the call program goes back. So it does by itself as soon as the app's process has ended, and if it has heard nothing for so many `seconds`, 120. `endSim(true)` after that is answered with false.
6. The app says in `chosen` how it has ended, `state` `done` or `failed`, and has the next request go out at once.

**Going back** is what step 3 does, with the SIM from before, until Android itself says that this is the SIM for mobile data and has that switched on for it. So the call program looks again after 5 s, for the first minute every 5 s and then once a minute, and does both steps again as long as it is not so, however long that takes. Android switches mobile data on and off a moment later than it is told; and if the new SIM drops out during the trial Android takes the other one by itself, or none, and switches mobile data on for neither. While there is a call, also one from the page that is not dialled yet, or while the SIM from before is not in the phone, it only looks. If a third SIM is the one for mobile data by then, the owner has changed it, and it stays like that. Else mobile data is on afterwards, also if the owner has switched it off at the phone in the meantime: without it nobody could reach the phone.

The two SIMs are noted in a file, `data-sim`, and that is on the disk itself before anything is changed. The file goes when the trial is over. A call program that finds it when it starts goes back first of all, however old it is. Before one ends by its own will it goes back too, even in a call, because after 0 and 5 nobody starts it again. It looks for 3 s whether it is done, and no look counts before the first second is over: until Android begins with what it was told last, everything seems to be as it was before.

One case remains: if the call program has ended during the trial and cannot be started again, nobody goes back until it can. After a restart of the phone that takes Wi-Fi, and if somebody has switched USB debugging off at the phone, the owner has to have the app start it again. If the new SIM works the page shows it as the one in use until then, and does not say that the phone goes back.

What is open breaks off when the SIM changes, and the phone has no mobile network for some seconds. Meanwhile its `state` can be `failed`, and without Wi-Fi it is not online. That comes right by itself, as with any other mobile network that goes and comes, and the clients come back over the new SIM. Without Wi-Fi calls on the page need mobile data too, and during a call most phones have none on the other SIM: so then they only work with the number that is used for it.

`why`, with `failed`, else null. Nothing has been changed: `off` (the owner has just switched sharing off), `no_mobile` (mobile data is switched off, or flight mode is on), `roaming` (this SIM roams, and the owner does not want to share then), `no_roaming` (it roams, and in the phone's settings it may not use data then), `in_call`, `no_sim`, `denied` (Android has not let it), or a word from `problems` that begins with `calls_`: the call program does not run. The phone has gone back: `no_signal` (Android has given no network of that SIM), `blocked` (it has, but the server could not be reached over it), `vpn` (a VPN on the phone lets no app past it, so nobody can say), `crashed` (the app or the call program has ended in the middle of it).

### The connections of the phone

**`GET /share/phone`** at the address of the server, HTTP/1.1 over TLS, with `Connection: Upgrade`, `Upgrade: geovoice-share`, `Authorization: Bearer <key>`, `Share-Session: <number>.<count>` and `Share-Via: wifi` or `mobile`. 101 with `Upgrade: geovoice-share`, and from then on bare bytes. Each connection carries one site, or the UDP of one connection of a client, and is closed after it. As long as it carries none it is **free**.

1. The relay: 2 bytes, the length of what follows, high byte first, then that many bytes of JSON, `{host, port, more}`. `host` is a name, or an IP address as text without brackets. `more`: so many others are waiting for a free connection right now. For UDP it is `{udp: true, more}`, and no app gets that which has not said `udp`.
2. The phone, as soon as it has read that: 1 byte, `1`.
3. The phone, within 10 s after that: 1 byte, the result. `0`: it is connected to the site, or ready for UDP. `1` `no_mobile`: there is no mobile network. `2` `refused`: that address or port is not allowed. `3` `no_name`: no such name. `4` `no_site`: the site does not take the connection. `5` `slow`: not within the 10 s. After anything but `0` the phone closes the connection.
4. Bytes, both ways. What the client has sent before the `0` is passed on after it. When one end is over, what has come from it is passed on, the other end learns that it is over, and then all of it is closed. What the other one still says is for nobody, but it is fetched: whoever shuts the door on it can lose what is on its way in the other direction. The phone gives the site 30 s for that, the relay gives the phone 60 s, or 64 KB. With UDP the bytes are datagrams, see [below](#the-connections-of-the-clients), and when the client's end is over the phone closes it all at once: no site ever says over UDP that it has finished.

- The **session** is `<number>.<count>`; `count` is how often the phone's way to the server has changed since that number, beginning with 0. The number is compared first, then the count, both as numbers. When a higher one comes, the relay closes the free connections of the one before and those without their `1`. Those in use stay, unless the phone has gone another way: the count is higher, or is not 0 with a new number, or the phone comes with that from another address or over another kind of network, or the way before was dead, see below. Then each of them is closed as soon as nothing has come through it for 30 s: a phone that has left its Wi-Fi cannot say goodbye. With UDP it is 3 s, and only what comes from the phone counts: the client goes on sending whether anybody hears it or not, and for its next datagram it opens another connection. A lower one gets 409, and so does a number that is not the last one.
- `Share-Via`: this connection goes over Wi-Fi, or over mobile data as well. In the second case all that it carries goes over the SIM twice, and counts twice.
- 400: one of the headers makes no sense, or something has been sent before the 101. 401: there is no key, or it is not that of the last number of any phone in the list. 409: see above. 503: the relay has no list yet, or this phone has 32 free connections. A phone whose limit is reached is let in all the same, and gets no site.
- The phone keeps at least 8 free connections, and opens as many more as `more` says, up to 32 free ones in all. It opens the first ones at once, before it has the mobile network. A site that comes while it is `starting` gets its `1` right away, and its 10 s have begun. When the phone then becomes `failed`, those that have no result yet get `no_mobile`, and the free ones are closed. A router on the way may forget one that is quiet, some of them after less than a minute, and neither side would hear of that. So when the newest one has been free for 15 s the phone opens one more, and it closes those that have been free for 2 minutes, one a second at most. The relay closes one after 3 minutes: then the phone has already done so, and that has got lost.
- If the phone does not get the 101: was it with a session that is not the current one any more, it is ignored, and a new one is opened with the current one. 401 for the current number: no more attempts, those in use go on, and the `state` becomes `idle`, not `failed`: if somebody waits, a new number comes. Anything else, and also if the relay closes the free ones: again after 1, 2, 5, and then every 10 s. When it has been without a free one for 9 s it is `failed`, `no_server`.
- When 5 minutes have gone by without data on any connection and without a new number, it closes all of them, gives the mobile network back and is `idle`. From `failed` as well. As long as it is `failed` it goes on trying, every 10 s and whenever Android says something new about the network, and can become `ready` by itself.

**`GET /share/whoami`** with the same `Authorization`: 200 and as text the address from which the request has come. 401 and 503 as above. Before the phone says `ready`, it asks this over a connection that is bound to the mobile network: that proves the way, and gives `address`. It asks again, once a minute at most, when three sites in a row have ended with `no_name`, `no_site` or `slow` and no other one has said anything for 5 s, and new sites wait for the answer: without a signal, or when the data of the SIM is used up, Android keeps the mobile network. If nothing comes for 9 s it is `failed`.

**To a site** the phone connects in this order and no other: a new socket; bind it to the mobile network; look the name up on that network; check the address; connect; check that it goes through the interface of that network. If the binding fails that is the end of it, and no other network is ever tried. Allowed are public addresses only, and not port 25. If a VPN does not let it bind, to this network or to that of the way to the server, it is `failed`, `vpn`. Android gives the same error for a network that is gone, which is not that.

**For UDP** the phone opens one socket, bound to the mobile network, and all that the client sends over this connection goes out through it, to as many sites as it likes and always from the same port. The same addresses and ports are allowed. Before something goes to an address for the first time the phone checks that the way there is through the interface of the mobile network. A name is looked up on that network, and from then on it is that address. During the lookup everything else goes on, and what is for that name waits, 64 KB at most.
What comes back is passed on if something has gone to that address before, no matter to which port: others could reach the socket over the Wi-Fi. What is not allowed, cannot be found or has no way there is lost without a word, and so is an answer with more than 8192 bytes, because Clash would end the connection. A connection that is quiet stays until the client closes it, which Clash does a minute after the last datagram in either direction, or until it is the quietest of too many.

### The connections of the clients

**`/share`** is a WebSocket with Trojan in it, as Surge, Clash and others speak it. The first bytes, which may come in pieces: 56 digits, the SHA-224 of the client's secret in lower-case hex; CR LF; 1 byte, the command; 1 byte, the kind of address (`1` IPv4, `3` a name with its length in 1 byte before it, `4` IPv6); the address; 2 bytes, the port; CR LF. With command `1`, TCP, what follows is for the site. With `3`, UDP, that address is of no use and the port may be 0: what follows are datagrams, in both directions. Anything else is closed.
Trojan knows no answer: if the site cannot be had, the connection is closed.

- A datagram: the kind of address, the address and the port as above; 2 bytes, the size; CR LF; the data. One from the client says where it goes, one to the client where it comes from. That is always an IP address, also if the client has given a name: the first server for Trojan does it like this, and with a name Clash would end the connection. The relay does not look into them. If the app of the phone cannot do UDP, the connection is closed, and the phone is not woken for it.
- The relay takes the SHA-256 of those 56 digits, as text, and looks it up in its list. What the client sends would do in place of its secret, so nobody keeps that.
- Until then it is a stranger: for 10 s at most, and at most 300 of them at a time; for one more the oldest has to go. All of them together may have sent 16 MiB, else the one that has sent the most goes. A message has 1 MiB at most, and nothing is compressed. 503: the relay has no list yet.
- A phone has at most 200 connections in use. For one more, the one that has been quiet for the longest is closed.

### How a client gets a connection

It gets the newest free connection of its phone, whatever the list says about that phone: a router may have forgotten the older ones. If there is none it waits, for 10 s at most, and the relay goes by what the list says:

| The phone is | |
|---|---|
| `idle`, or nobody knows | it takes a new number, at once |
| `starting` | it waits |
| `ready` | it waits: for each connection that is used the phone opens another. Only if the way or the free ones are dead it takes a new number |
| `failed` | within 30 s after that: the client is closed at once. Later: a new number |
| not online | the client is closed at once |

- **The way is dead** if a connection has been without its `1` for 3 s, or a client has been waiting for 3 s although the phone is `ready`, and in those 3 s nothing at all has come from that phone, no new connection either. Then all free connections of this session are closed. Those of a higher one are used if there are any, else it takes a new number. The client whose `1` is missing waits again, with what is left of its 10 s. As long as anything comes from the phone the way is only slow, and it waits on. If something comes after all it has only stood still, and then the new number ends nothing that is in use.
- **The free ones are dead** if a client's 10 s are over, its `1` has been missing for the last 5 s or longer, and only from others something has come: those in use go on, and a router has forgotten the quiet ones. It is the same if it has got no connection at all in its 10 s from a phone that was `ready` all the time and has opened none: then the phone believes that it still has some. They are closed as above, and the clients after this one take a new number.
- If a connection closes before its `1`, the client gets the next one at once. After the `1` its site is never given to another one. For the result the relay waits 12 s. If it does not come, or makes no sense, the client is closed, and that is a `no_answer`.

### Main program and relay

The relay listens at `control.sock` in its directory (`RUNTIME_DIRECTORY`; for Caddy it is `http.sock`), the main program connects there, and again after 0.5, 1, 2, then every 5 s. JSON, one message per line.

From the main program:

- `list` `{calls, phones}`: first of all on each connection, and whenever anything in it changes. Always all of it. `calls`: somebody is in a call on this server. phone = `{id, key, open, state, why, online, udp, left, seq, clients:[{id, hash}]}`: only phones that share. `key`: SHA-256 of the key of the last number, of its 43 characters as text, in hex, null if there is none. `state` and `why`: as above, or `unknown` if the phone has not been there since the main program has started. `online`: null instead of false in the first
  60 s after that start. `udp`: its app has said that it can do that, null if the phone has not been there since that start: then for the relay it is as before. `left`: so many bytes it may still use, of today's and this month's limit the lesser; worked out anew at midnight. `seq`: the last report of its usage that is stored, and that `left` allows for. `hash`: of the client, in hex. The relay closes at once all that belongs to a phone or a client that is not in the list any more.
- `stored` `{phone, seq}`: that report is on disk, or is of no use: an old one, or one about a phone that is not there any more. It comes before the `list` with the new `seq`.

From the relay:

- `wanted` `{phones:[{id, over}]}`: for which phones a client waits, first of all on each connection, and when it changes. Always all of them. `over`: it takes a number that is higher than this one. null: the last one will do, the phone only has to hear of it.
- `usage` `{phone, seq, clients:[{id, down, up, twice}]}`: bytes since the last report; `down` from the site, `up` to it, `twice`: so many of them have gone through a `mobile` connection and count once more. Once a minute if there are any, and before the relay ends. Counted is what has been passed on, with UDP also what stands before each datagram: when a download is broken off, about 1 MB may have come over the SIM and still be in the buffers. It comes again until it is `stored`, and until then nothing new is added to it. `seq` goes up by one each time, after the one in the list. The main program stores each `seq` once.
- `failed` `{phone, client, why}`: a client has not got its site: `offline`, `used_up`, `no_answer` (no connection in time), or a word from the phone: its `why`, or one of the results above.
- `from` `{phone, address, via}`: where the phone's connections come from, when that is new, and again on each connection of the main program, which has it only in memory. A phone that was not in the list for a while is new.

The relay takes off `left` itself what it has not reported yet, and stops at 0: it closes everything of that phone and takes nothing new. Without the main program it goes on with the list it has. While `calls` is true everything that goes through it together gets 250,000 bytes a second: the calls come first.

The main program checks everything that comes from the relay, as it does with a page: a phone or client that it does not have is ignored, a line with more than 64 KB ends the connection, and so does more than 2 s of work in 20 s. A `list` can be longer than that, so the relay takes lines of any length. Neither of the two ever logs where a client goes.

### Between page and server

`share` in `hello`: null if the server does not offer sharing, else `{host, port}`: where a client connects to. An IPv6 address is without brackets.

`share` of a device: null if the server does not offer it or the phone has been removed, else `{on, roaming, paused, state, why, address, wifi, via, sim, udp, day, month, usedDay, usedMonth, failed, clients, chooses, choice}`. `on`, `roaming`, `state`, `why`, `address`, `sim`, `udp`: as the phone has said; `on` null: its app is older than 3.3, `udp` false: it is older than 3.4, `state` `unknown` and `udp` null: it has not been there since the server has started. A newer app that has never said whether it shares, because it was last there before this server first offered that, counts as switched off: till then nobody can switch it on. When the main program has been without the relay for 10 s, `state` is `failed` and `why` `no_relay`, whatever the phone says. `wifi`: from where the phone last connected to the relay, `via` how. `day`, `month`: the limits in bytes, `usedDay`, `usedMonth`: what has been used of them, by all its clients.
`chooses`: its app can [choose the SIM](#choosing-the-sim). `choice`: `{line, state, why, at}`, the last one since the server has started, or null. `line` is one of `lines` of the device. `state` is `going` from the press of the button on, later `state` and `why` are what the phone says, and `at` is when it became like that. After `no_answer` it is null again if the phone comes back and still says an older `id` in `chosen`: then it has not taken it, and is not told of it any more. As long as it is `going` the page says so and nothing else about the state of this phone, and until 10 s after that the server notes nothing in `failed`.
`failed`: `{client, why, at}`, the last one, or null. client = `{id, name, made, used, usedDay, usedMonth}`; `used`: when it last was, null if never. If several things keep a phone from being used the page names the first of these: too old, off, paused, used up (`usedMonth >= month` or `usedDay >= day`), not online, and then its `state`.

Page to server:

- `share.add` `{device, name}`: the answer to this page, and to no other, is `share.added` `{device, id, name, secret}`, after the `devices` that has the client in it. `secret` is 32 random bytes in base64url, and this is the only time that it is seen. Or `share.rejected` `{device, reason}`: `full` (20 clients), `old` (the app is older than 3.3), `gone` (no such phone). A page that gets a `share.added` it does not wait for any more removes that client at once: nobody has its secret.
- `share.remove` `{id}`: what it has open is closed at once. What it has used still counts.
- `share.set` `{device, paused?, day?, month?}`: `day` and `month` in bytes, at least 10 MB and at most 1 PB.
- `share.test` `{device}`: wakes the phone with a new number, even if it is `ready`. To this page, after 25 s at most: `share.tested` `{device, why, address, wifi, via}`. `why`: null if it has worked, that of the phone if not, or without asking the phone `old`, `off`, `paused`, `used_up`, `offline`, `no_relay`; `no_answer` if it has said nothing in time. The other three are what is known last, also with a `why`.
- `share.choose` `{device, line}`: have the phone use this SIM for mobile data. What comes of it is in `choice`, for all pages. Nothing happens while another one is `going`. `failed` without asking the phone: `old`, `off`, `no_sim`, `offline`. `no_answer`: the phone has not said within 3 minutes how it has ended. Without Wi-Fi it can say nothing before the trial is over, not even that it is at it. If it says later after all how it has ended, that counts. A page that has lost its connection after this message and finds the same `choice` in the next `hello` as before sends it once more, within a minute, unless it has told its owner since then that nothing has been changed.

When a user is [locked](#between-page-and-server) all their phones are paused: whoever had a secret of theirs must not go on with it. They stay so when the user is let in again. Only a release that knows of sharing does that: if somebody goes back to an older one and locks a user there, the phones are not paused after the next update.

`name`: as for a user.

### What is stored

The clients with the SHA-256 that the relay looks for, and for each client and day (by the clock of the server) the bytes `down`, `up` and `twice`, for 400 days. For a phone: whether it shares, as the app has last said, paused, the two limits (2 GB a day and 20 GB a month to begin with), the last number, the SHA-256 of its key, and `seq`. Those three have to outlast a restart: each update of the server is one. What else a phone says about itself is only in memory.
Nothing says where a client has been.

The `id` of a client is never used again. Removing a phone, or the user it belongs to, removes its clients and its usage with it: the same phone can come back, and the secrets from before must not. That and the pause for a locked user also happen on a server that does not offer sharing at the moment.

### In the app, for sharing

- It runs in a process of its own, `:share`, which [`SyncService`](#in-the-app) binds when a number comes and lets go when it is `idle` and nothing is in use any more. Whatever happens in there, SMS and calls go on. The two speak through `IShare` and `IShareListener`, all of it `oneway`, with `Order` and `Report`: nobody ever waits for the other.
- The loop for the SMS only reads the last report. `:share` has 12 s until it says its first word about a number, and 12 more until it is not `starting` any more. Else it hangs, and the main process ends it. If it is gone without having been asked to: `failed`, `crashed`, and for 2 minutes, in which the phone stays awake, no number gets it started again. After 5 minutes the main process says `idle` in its place.
- Only the main process has the settings. `:share` gets what it needs with each `Order`.
- A notification says that the phone is being used, how much of today, and has a button that switches sharing off. For good: only the owner switches it on again, in the app.
- When the phone is unpaired, or paired as another user's, sharing is switched off, as calls are. When only the address of its server changes it stays on, and the next number comes from there.

### Numbers

| | |
|---|---|
| free connections that the phone keeps | at least 8, with `more` up to 32 |
| how long one is free | 2 min, and a new one at least every 15 s |
| connections in use per phone | 200 |
| how long a client waits for the phone | 10 s, if it is not online not at all |
| how long the phone has for a site | 10 s |
| without data | after 5 min everything is closed |
| `failed`, and somebody comes again | the next number after 30 s |
| between two numbers | 10 s |
| limits per phone, all its clients together | 2 GB a day, 20 GB a month, unless the owner sets others |
| clients per phone | 20 |
| choosing the SIM | 1 min to reach the server over it, after 2 min the phone goes back by itself, after 3 min the page does not wait any longer |
| all sharing together while somebody is in a call | 2 Mbit/s |

## Bark

Bark is an app that shows what it is sent, and its author has published the key for that. So the server tells Apple directly, and Apple the iPhone; nobody else is in between. Bark's own server is not used.

- **Setting up.** The owner copies the **Device Token** from Bark's settings, 64 digits `0-9a-f`, into the page. There is one, for one iPhone. The server keeps it in its database, never logs it, and only ever shows the last four digits.
- **A call** rings for 30 s, and again as long as it goes on. If Apple cannot be reached, it is tried again every few seconds. The notification says who calls and which of the owner's numbers. A tap opens `<origin>/#call`. If nobody takes the call it says that instead, without a sound, else it is
  withdrawn; for that iOS has to let Bark run in the background.
- **An SMS** is shown with its sender, the number it came to and its text. A tap opens `<origin>/#sms=<key of the thread, percent-encoded>`. If there is a code in it, that is what 复制 copies.
- What stands behind the `#` never gets to the server or into its log. The page takes it out of the address at once.
- Nothing is kept in Bark's own list, and nothing else depends on it: if Apple cannot be reached, a call rings on the phone as before, and an SMS is on the page.

Page to server: `bark.set` `{token, loud}`: `token` left out keeps the one there is, `loud`: calls ring although the iPhone is set to silent. `bark.test` `{}`: send a notification to try it. `bark.off` `{}`: forget the token. The iPhone it belongs to gets one last notification that says so, also when another token takes its place: somebody else could have got hold of a device that is logged in.

Server to page, in `hello` and to all pages on every change, also as the answer to each of the three: `bark` `{on, tail, loud, state}`. `on`: there is a token, `tail`: its last four digits. `state`: `""` as long as nothing has been sent,
`ok`, `token` (Apple does not know it, or not any more: Bark has to be opened and the token copied anew), `refused`, `unreachable`. In `hello` `bark` is null if there is no key or no database.

To Apple: `POST https://api.push.apple.com/3/device/<token>` over HTTP/2, `apns-topic: me.fin.bark`, authorised by a JWT (ES256) that is made anew every 40 minutes. `apns-collapse-id` is the `id` of a notification in Bark: a later one with the same takes its place. One about a call that rings is good for 30 s, the others for a day. Three tries, 5 s each. Beside `aps`
stand Bark's own parameters in lower case, all as text: `group`, `url`, `call` (`"1"`: rings for 30 s), `level` (`timeSensitive`, `critical`), `volume`, `isarchive`, `copy`, `delete`.

## WebRTC

- The client is always the offerer, with one `sendrecv` audio transceiver. Opus, `useinbandfec=1`. Trickle ICE both ways; buffer candidates that arrive before the remote description. ICE policy `all`.
- The client uses `getUserMedia({audio:{echoCancellation:true, noiseSuppression:true, autoGainControl:true}})`.
- DTMF during a call: the client sends the two standard tones (120 ms, gap 60 ms) in place of its microphone. There is no DTMF message.

## Phone audio

Measured as the adb shell uid 2000 on a Redmi K60 Pro (SM8550, LineageOS 24 / Android 17). First proven with `call-probe/CallProbe.java` (real call, both directions heard). What is different on a Pixel 11 Pro stands [at the end](#pixel-11-pro).

- The call program is started with `app_process`, see [How it is started](#how-it-is-started). There is no Application, no Activity and no app permissions: only what the shell uid holds.
- Called party's voice: `AudioRecord` source `VOICE_DOWNLINK`. It must be opened after the phone is in `MODE_IN_CALL`. In the spike, `setAudioRecording(false)` before negotiation
  did NOT stop recording from starting early, so force a stop and restart (false, then true) once in call, and confirm it through the record state callback.
- Voice towards the called party: a stereo 48 kHz `AudioTrack`, `USAGE_MEDIA` / `CONTENT_TYPE_MUSIC`, with `setPreferredDevice(<TYPE_TELEPHONY output>)`, after `AudioManager.setParameters("incall_music_enabled=true")`.
  Do NOT use `getCallUplinkInjectionAudioTrack`: it reports success but is silent on this phone. Reset the parameter afterwards. The track can die
  (`write failed: -6`) when the call moves between earpiece and loudspeaker (at nearly every move in echo tests, at none of four in a real call), and then has to be
  started again at once.
- Verify the route after start: `dumpsys media.audio_flinger` must show the Telephony Tx output with flags `0x10000` out of standby.
- Downlink during `dialing` and `ringing` carries the ringback tone and network announcements. Bridge it too. The voice towards the called party starts with `active`: only then has that path been proven.
- With no call the output into the modem takes about 1.8 times as much sound as there is, so `test` mode has to pace itself. In a call it ran in real time.
- Only two inputs can be open at a time, and a `VOICE_DOWNLINK` recorder that is opened after the microphone gets nothing but zeros. The call program opens just the one.
- The phone's own microphone: `AudioManager.isMicrophoneMute`. The injected voice is not affected (proven). Telecom and the call screen set it too, so it is sent again every second.
- The phone itself has to be silent during a call. A low volume does not do that: the call volume cannot be 0, every output device has one of its own, and a video
  ringback from the network (some numbers send one) makes Telecom move the call to the loudspeaker. `setParameters("device_mute=true;direction=rx")` does (proven
  on the loudspeaker), and `VOICE_DOWNLINK` still hears the called party, because the driver mutes behind the point where it records. **The driver keeps
  this for the next call too.** Without `device_mute=false;direction=rx` afterwards the owner hears nobody in an ordinary call until the phone restarts. Never send
  `direction=tx`.
- Android's own tones (busy, end of the call) use the stream `VOICE_CALL`. Muting that stream makes Telecom set its volume to 8, and the owner's volume is lost. So
  the mute goes straight to the audio policy (`AudioSystem.setStreamVolumeIndexAS`), where nothing is stored. A new call mode or volume undoes it, hence once per
  tick. It has to outlast the end tone: about 1 s after the call, 4 s if the line was busy. So it stays until the call mode has ended, for about 5 s at most, and no
  longer once somebody else has a call or is being called (`TelecomManager.isInCall`): they need the sound, and Telecom starts no end tone then. The rest of one
  that is already playing can still be heard.
- Call log: Android writes the entry of a call only once it is over, 30 to 50 ms after Telecom has said so (measured), with the time when it was made. A call that
  has become part of a conference over 4G gets none (`CallLogManager.shouldLogDisconnectedCall`).
- Call state: `dumpsys telephony.registry`, `mForegroundCallState=` in the block of each SIM slot: 0 idle, 1 active, 2 holding, 3 dialing, 4 alerting (ringing). Proven.
- Dial: `TelecomManager.placeCall` with `EXTRA_PHONE_ACCOUNT_HANDLE`, which names the SIM and needs no window, so it works behind a lock screen (proven on both with the screen off, on the Pixel
  behind its secure lock screen). Only without a SIM to name, because they cannot be read right then and there was exactly one before, or because there is none: `am start -p com.android.server.telecom -a android.intent.action.CALL -d tel:<n>`
  (proven on both). Without the package Android asks on the screen as soon as a second app can place calls, as Google Voice can.
- Hang up: `input keyevent 6`, only when a call exists. Proven.
- `test` mode borrows `MODE_IN_CALL` with no call (proven harmless), uses the same audio path and sends the caller's own voice back after 1 s. It must always restore `MODE_NORMAL`.

### Pixel 11 Pro

Measured in five real calls, the last two through the page and the call program (Tensor G6, the maker's own Android 17, so a `user` build, with a secure lock screen). The two ways above, `VOICE_DOWNLINK` and the media track into the telephony output, work here just the same. The rest:

- `device_mute` does nothing: it is an extension of Qualcomm. The call program sends it to every phone, and does what follows as well if `Build.HARDWARE` is not `qcom`.
- **The program sets an audio mode of its own, `MODE_CALL_REDIRECT` (5), on top of Telecom's `MODE_IN_CALL`.** It needs `MODIFY_PHONE_STATE`, which the shell has. The audio policy then takes earpiece, loudspeaker and
  microphone off the call, while recording it and playing into it stay allowed. Nothing of the call comes out of the phone, and nothing of the room goes into it. The called party is recorded at -13 dB whatever the
  call volume is; without this mode it was -41 dB at volume 3 of 7. `MODE_CALL_SCREENING` (4) does the same.
- The mode is set once Telecom has set its own and `TelecomManager.isInCall` is true, which is before the ringback tone, and stays to the end: to change between the two costs about 1 s of the voice towards the called party. Of several
  wishes with that permission the latest counts, and each goes with its process, so nothing is left behind after a crash. Only `MODE_IN_CALL` is ever covered: if Telecom sets another mode, there is a call in an app.
- It hides what Telecom has set. During the call the program asks `isInCall` instead. After it, Telecom keeps its wish for as long as an end tone plays, and only `dumpsys audio` ("Mode owner stack") shows that. The program waits for it to
  go and then gives its own mode back: in this mode the end tone is played into nothing (proven), without it the rest would come out of the earpiece. It is quicker for Telecom as well: it was done with the call 1 ms after it had given up its
  wish, in the call before, with ours given back first, only after 1.5 s, because it waits for every change of the mode.
- It must not be given back without having been set: such a request changes nothing, and Android waits for the change, and Telecom with it, for 3 s at the end of its next call (from the source).
- The phone's own microphone cannot be opened in this mode. The phone answers every `call.phoneMic` with `muted: true`.
- Without a call the telephony output takes next to nothing (0.06 times real time) and `VOICE_DOWNLINK` gives as little. So `test` mode leaves both out: it plays with volume 0 and records the muted microphone, only to
  have a clock, and tests the network and the page, but not the way into the modem.
- In all five calls the called party heard the caller only 3.6 s after the answer (and, if something was already being played then, its first 0.7 s), whatever the audio did. The called phone got next to pure zeros in that time, so
  nothing arrived there. It may depend on the network: only measured on one. The other direction had no gap.
- Once the other side has hung up, the telephony output takes next to nothing, so it takes more than a second to close the audio. `ended` is sent before that.
