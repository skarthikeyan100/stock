// A short two-tone chime made with the Web Audio API (no audio file to load or cache).
// Browsers start audio "suspended" until the user has interacted with the page, so the context is created / resumed on the first
// click or key press; a chime requested before any interaction is silent (the browser refuses it, nothing breaks).
let ctx: AudioContext | null = null;

function context(): AudioContext | null {
  if (ctx) return ctx;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  ctx = new Ctor();
  return ctx;
}

function unlock() {
  const c = context();
  if (c && c.state === 'suspended') void c.resume().catch(() => undefined);
}
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', unlock, { capture: true });
  window.addEventListener('keydown', unlock, { capture: true });
}

/** Plays a rising two-note chime (about 0.5 s). */
export function playNotifySound(): void {
  const c = context();
  if (!c) return;
  if (c.state === 'suspended') void c.resume().catch(() => undefined);
  const start = c.currentTime + 0.02;
  [[660, 0], [880, 0.18]].forEach(([freq, offset]) => {
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    const t = start + offset;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
    osc.connect(gain).connect(c.destination);
    osc.start(t);
    osc.stop(t + 0.32);
  });
}
