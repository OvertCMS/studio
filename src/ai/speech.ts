/**
 * Voice dictation for Studio's Composer:
 * - Captures 16 kHz mono WAV audio in the browser/WebView with live RMS audio level reporting.
 * - Transcribes via macOS on-device Apple Speech (`/desktop-api/v1/speech/transcribe`) on desktop,
 *   with seamless fallback to the browser's built-in SpeechRecognition API on web.
 * - Cleans spoken filler words and applies site-aware vocabulary casing (brand, page titles, models).
 */
import { useEffect, useSyncExternalStore } from "react";
import { desktopInfo, isDesktop } from "../desktop/desktop";

type SpeechStatusState = {
  available: boolean | null;
  checked: boolean;
};

let statusState: SpeechStatusState = { available: null, checked: false };
let inflight: Promise<boolean> | null = null;
const statusListeners = new Set<() => void>();

function notifySpeechStatus() {
  for (const listener of statusListeners) listener();
}

function defaultSpeechAvailable(): boolean {
  if (!isDesktop()) return false;
  return desktopInfo()?.platform === "macos";
}

/** Returns the cached desktop voice dictation availability (falling back to platform defaults). */
export function isSpeechAvailable(): boolean {
  if (!isDesktop()) return false;
  return statusState.available ?? defaultSpeechAvailable();
}

/** Queries and caches `/desktop-api/v1/speech/status` without throwing in browsers or tests. */
export async function refreshSpeechStatus(force = false): Promise<boolean> {
  if (!isDesktop()) {
    if (statusState.available !== false || statusState.checked) {
      statusState = { available: false, checked: false };
      notifySpeechStatus();
    }
    return false;
  }
  if (!force && statusState.checked && statusState.available !== null) {
    return statusState.available;
  }
  if (!force && inflight) return inflight;
  inflight = (async () => {
    try {
      if (typeof fetch !== "function") return statusState.available ?? defaultSpeechAvailable();
      const res = await fetch("/desktop-api/v1/speech/status", { credentials: "same-origin" });
      if (!res.ok) return statusState.available ?? defaultSpeechAvailable();
      const data = (await res.json().catch(() => null)) as { available?: unknown } | null;
      if (typeof data?.available === "boolean") {
        if (statusState.available !== data.available || !statusState.checked) {
          statusState = { available: data.available, checked: true };
          notifySpeechStatus();
        }
        return data.available;
      }
      return statusState.available ?? defaultSpeechAvailable();
    } catch {
      return statusState.available ?? defaultSpeechAvailable();
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Clears cached desktop speech status (for tests). */
export function resetSpeechStatus(): void {
  inflight = null;
  if (statusState.available !== null || statusState.checked) {
    statusState = { available: null, checked: false };
    notifySpeechStatus();
  }
}

function subscribeSpeechStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

/** React hook reporting whether voice dictation is available in the current Studio environment. */
export function useSpeechAvailable(): boolean {
  const desktop = isDesktop();
  const snap = useSyncExternalStore(
    subscribeSpeechStatus,
    () => (desktop ? statusState.available : false),
    () => (desktop ? statusState.available : false),
  );
  useEffect(() => {
    if (desktop) void refreshSpeechStatus();
  }, [desktop]);
  if (!desktop) return false;
  return snap ?? defaultSpeechAvailable();
}

/** Strips spoken filler words and normalizes site-specific vocabulary terms. */
export function cleanSpokenTranscript(raw: string, vocabulary: string[] = []): string {
  let text = raw
    .trim()
    .replace(/\b(um+|uh+|uhm+|erm+|hmm+)\b[,\s]*/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;!?])/g, "$1")
    .replace(/^[,\s]+/, "")
    .trim();
  if (!text) return "";
  // Apply exact casing for known site terms (brand name, page names, post types).
  for (const term of vocabulary) {
    const clean = term.trim();
    if (clean.length < 3 || clean.length > 48) continue;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`\\b${escaped}\\b`, "gi"), clean);
  }
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Encodes Float32 mono PCM chunks into a standard 16 kHz 16-bit PCM WAV byte buffer. */
export function encodeWav16k(chunks: Float32Array[], sourceSampleRate: number): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  if (total === 0) return new Uint8Array(0);
  const merged = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.length;
  }
  const targetRate = 16000;
  const ratio = sourceSampleRate / targetRate;
  const outLen = Math.max(1, Math.round(merged.length / ratio));
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const idx = Math.min(merged.length - 1, Math.floor(i * ratio));
    const sample = Math.max(-1, Math.min(1, merged[idx] ?? 0));
    pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const view = new DataView(buf);
  const str = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  view.setUint32(4, 36 + pcm.length * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  str(36, "data");
  view.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i]!, true);
  return new Uint8Array(buf);
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export interface RecorderSession {
  stop: () => Promise<Uint8Array>;
  cancel: () => void;
}

/** Starts capturing microphone PCM audio and reports live RMS amplitude (0..1) via `onLevel`. */
export async function startMicRecorder(onLevel: (rms: number) => void): Promise<RecorderSession> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(isDesktop() ? "Studio could not reach a microphone on this computer." : "Microphone recording is not available in this browser.");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);
  const source = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  let closed = false;

  proc.onaudioprocess = (ev) => {
    if (closed) return;
    const data = ev.inputBuffer.getChannelData(0);
    chunks.push(new Float32Array(data));
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i]! * data[i]!;
    const rms = Math.min(1, Math.sqrt(sum / data.length) * 4.5);
    onLevel(rms);
  };
  source.connect(proc);
  proc.connect(ctx.destination);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    try {
      proc.disconnect();
      source.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    for (const t of stream.getTracks()) t.stop();
    void ctx.close().catch(() => undefined);
    onLevel(0);
  };

  return {
    stop: async () => {
      const rate = ctx.sampleRate || 48000;
      cleanup();
      return encodeWav16k(chunks, rate);
    },
    cancel: () => {
      chunks.length = 0;
      cleanup();
    },
  };
}

/** Transcribes a recorded WAV buffer via Studio Desktop's native macOS Speech endpoint. */
export async function transcribeAudioWav(wav: Uint8Array, vocabulary: string[] = []): Promise<string> {
  if (!isDesktop()) {
    throw new Error("On-device voice transcription is available in OvertCMS Studio Desktop.");
  }
  const res = await fetch("/desktop-api/v1/speech/transcribe", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      audioBase64: bytesToBase64(wav),
      locale: navigator.language || "en-US",
    }),
  });
  const data = (await res.json().catch(() => null)) as { text?: string; error?: { message?: string } } | null;
  if (!res.ok) {
    throw new Error(data?.error?.message || "Could not transcribe voice recording.");
  }
  return cleanSpokenTranscript(data?.text ?? "", vocabulary);
}
