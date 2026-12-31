// Microphone, WebRTC and key tones for one call.
const MIC = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } };
const LOW = [697, 770, 852, 941], HIGH = [1209, 1336, 1477];
const TONE = 0.12, GAP = 0.06, RAMP = 0.005, TAIL = 0.1;   // seconds
export const TONE_KEYS = '123456789*0#';

const audioSession = type => { if (navigator.audioSession) navigator.audioSession.type = type; };

export class Voice {
  #audio; #on; #stream; #mic; #pc; #sender; #sent; #ctx; #toneOut; #toneTrack;
  #muted = false; #closed = false; #early = []; #answering = false;
  #toneEnd = 0; #toneTimer = 0; #tones = Promise.resolve();

  // on: send(type, body), link(connectionState), mic('live' | 'paused' | 'lost'), blocked(boolean)
  constructor(audio, on) {
    this.#audio = audio;
    this.#on = on;
  }

  // Must be called straight from the tap: iOS unlocks audio only there.
  async open() {
    audioSession('play-and-record');
    try {
      this.#ctx = new AudioContext();
      this.#ctx.resume().catch(() => {});
    } catch { /* only key tones need it */ }
    await this.openMic();
  }

  async openMic() {
    const stream = await navigator.mediaDevices.getUserMedia(MIC);
    const [mic] = stream.getAudioTracks();
    if (this.#closed) return mic.stop();
    this.#mic?.stop();
    this.#stream = stream;
    this.#mic = mic;
    mic.enabled = !this.#muted;
    const report = state => { if (mic === this.#mic) this.#on.mic(state); };
    mic.onended = () => report('lost');
    mic.onmute = () => report('paused');
    mic.onunmute = () => report('live');
    if (this.#sender && this.#sent !== this.#toneTrack) await this.#send(mic);
    report(mic.muted ? 'paused' : 'live');
  }

  closeMic() {
    this.#mic?.stop();
  }

  mute(muted) {
    this.#muted = muted;
    if (this.#mic) this.#mic.enabled = !muted;
  }

  async connect(iceServers) {
    const pc = this.#pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'all', bundlePolicy: 'max-bundle' });
    pc.onicecandidate = ({ candidate: c }) => {
      if (c?.candidate) this.#on.send('rtc.ice', { candidate: { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex } });
    };
    pc.onconnectionstatechange = () => this.#on.link(pc.connectionState);
    pc.ontrack = ({ track }) => {
      this.#audio.srcObject = new MediaStream([track]);
      this.#audio.onpause = () => this.play();
      this.play();
    };
    this.#sent = this.#mic;
    this.#sender = pc.addTransceiver(this.#mic, { direction: 'sendrecv', streams: [this.#stream] }).sender;
    await this.offer();
  }

  // Every replaceTrack makes a short hole in WebKit, even with the same track: a tone cut in two counts as two digits.
  async #send(track) {
    if (track === this.#sent) return;
    this.#sent = track;
    await this.#sender.replaceTrack(track);
  }

  // With iceRestart the same connection looks for a new network path.
  async offer(iceRestart = false) {
    const offer = await this.#pc.createOffer({ iceRestart });
    await this.#pc.setLocalDescription(offer);
    this.#on.send('rtc.offer', { sdp: offer.sdp });
  }

  // An offer that is still without its answer got lost.
  get connected() {
    return this.#pc?.connectionState === 'connected' && this.#pc.signalingState === 'stable';
  }

  // It can come twice in a row: the phone repeats it after its connection to the server was gone.
  async answer(sdp) {
    if (this.#pc?.signalingState !== 'have-local-offer' || this.#answering) return;
    this.#answering = true;
    await this.#pc.setRemoteDescription({ type: 'answer', sdp }).finally(() => { this.#answering = false; });
    for (const c of this.#early.splice(0)) this.candidate(c);
  }

  // Candidates may overtake the answer they belong to.
  candidate(c) {
    if (this.#pc?.signalingState === 'stable' && this.#pc.remoteDescription) this.#pc.addIceCandidate(c).catch(() => {});
    else this.#early.push(c);
  }

  async play() {
    if (this.#closed) return;
    this.#ctx?.resume().catch(() => {});
    try {
      await this.#audio.play();
      this.#on.blocked(false);
    } catch (e) {
      if (!this.#closed && e.name !== 'AbortError') this.#on.blocked(true);
    }
  }

  // Resolves to false when the browser would not produce the tone.
  tone(key) {
    this.#ctx?.resume().catch(() => {});
    return this.#tones = this.#tones.then(() => this.#tone(TONE_KEYS.indexOf(key))).catch(() => false);
  }

  async #tone(key) {
    const ctx = this.#ctx;
    for (let i = 0; i < 10 && ctx.state !== 'running'; i++) await new Promise(r => setTimeout(r, 50));
    if (ctx.state !== 'running' || this.#closed) return false;
    clearTimeout(this.#toneTimer);
    if (!this.#toneOut) {
      this.#toneOut = ctx.createMediaStreamDestination();
      [this.#toneTrack] = this.#toneOut.stream.getAudioTracks();
      // Keeps the track flowing between tones; without it the receiver stretches the last tone to fill the hole.
      const silence = new ConstantSourceNode(ctx, { offset: 0 });
      silence.connect(this.#toneOut);
      silence.start();
    }
    // The tones take the microphone's place while they last: speech on top makes the far end miss digits.
    await this.#send(this.#toneTrack);
    const at = Math.max(ctx.currentTime + 0.04, this.#toneEnd), end = at + TONE;
    this.#toneEnd = end + GAP;
    for (const [frequency, level] of [[LOW[Math.floor(key / 3)], 0.28], [HIGH[key % 3], 0.35]]) {
      const osc = new OscillatorNode(ctx, { frequency }), gain = new GainNode(ctx, { gain: 0 });
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(level, at + RAMP);
      gain.gain.setValueAtTime(level, end - RAMP);
      gain.gain.linearRampToValueAtTime(0, end);
      osc.connect(gain).connect(this.#toneOut);
      osc.start(at);
      osc.stop(end);
      osc.onended = () => {
        if (this.#toneEnd > end + GAP) return;   // more tones are waiting
        clearTimeout(this.#toneTimer);
        this.#toneTimer = setTimeout(() => this.#send(this.#mic).catch(() => {}), (GAP + TAIL) * 1000);
      };
    }
    return true;
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#toneTimer);
    this.closeMic();
    this.#toneTrack?.stop();
    this.#pc?.close();
    this.#ctx?.close().catch(() => {});
    this.#audio.srcObject = null;
    audioSession('auto');
  }
}
