/**
 * Subtle background completion and needs-input notifications when Studio's window is unfocused,
 * paired with macOS Dock badge/attention and click-to-reveal on desktop.
 */
import { isDesktop } from "../desktop/desktop";
import { readSettings } from "./keys";

function playChime(kind: "done" | "input") {
  try {
    const AudioCtx =
      (globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ??
      (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = kind === "done" ? [523.25, 659.25] : [440, 554.37];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + i * 0.09);
      gain.gain.setValueAtTime(0.0001, now + i * 0.09);
      gain.gain.exponentialRampToValueAtTime(0.05, now + i * 0.09 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.09 + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.09);
      osc.stop(now + i * 0.09 + 0.24);
    });
    setTimeout(() => {
      void ctx.close().catch(() => undefined);
    }, 600);
  } catch {
    // Audio playback unavailable or blocked.
  }
}

export function notifyBackground(title: string, body: string, kind: "done" | "input") {
  if (typeof document === "undefined") return;
  const unfocused = document.hidden || (typeof document.hasFocus === "function" && !document.hasFocus());
  if (!unfocused) return;
  if (readSettings().notifications === false) return;
  playChime(kind);
  if (isDesktop()) {
    void fetch("/desktop-api/v1/badge", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ count: 1 }),
    }).catch(() => undefined);
    void fetch("/desktop-api/v1/attention", {
      method: "POST",
      credentials: "same-origin",
    }).catch(() => undefined);
  }
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      const n = new Notification(title, { body, silent: true });
      n.onclick = () => {
        if (isDesktop()) {
          void fetch("/desktop-api/v1/reveal", { method: "POST", credentials: "same-origin" }).catch(() => undefined);
        } else {
          window.focus();
        }
      };
    }
  } catch {
    // Desktop notifications unavailable.
  }
}
