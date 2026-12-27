const REDUCED = "(prefers-reduced-motion: reduce)";

let teardown: (() => void) | null = null;

function clamp(n: number, min = 0, max = 1): number {
  return n < min ? min : n > max ? max : n;
}

function isHeroOrNested(el: Element): boolean {
  if (el.closest("[data-hero], .hero")) return true;
  const parent = el.parentElement?.closest("[data-reveal]");
  return Boolean(parent);
}

function revealIn(el: Element): void {
  el.setAttribute("data-reveal-state", "in");
}

function initReveals(root: HTMLElement, reduced: boolean): () => void {
  const nodes = [...root.querySelectorAll<HTMLElement>("[data-reveal]")];
  if (!nodes.length) return () => {};

  for (const el of nodes) {
    if (el.dataset.reveal === "stagger") {
      [...el.children].forEach((child, i) => {
        (child as HTMLElement).style.setProperty("--m-i", String(i));
      });
    }
  }

  if (reduced || typeof IntersectionObserver === "undefined") {
    nodes.forEach(revealIn);
    return () => {};
  }

  const pending: HTMLElement[] = [];
  const vh = window.innerHeight || 900;
  for (const el of nodes) {
    const r = el.getBoundingClientRect();
    if (isHeroOrNested(el) || r.top < vh * 0.96) {
      revealIn(el);
    } else {
      pending.push(el);
    }
  }

  if (!pending.length) return () => {};

  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting || entry.boundingClientRect.top < window.innerHeight) {
          revealIn(entry.target);
          io.unobserve(entry.target);
        }
      }
    },
    { rootMargin: "0px 0px -6% 0px", threshold: 0.01 },
  );
  for (const el of pending) io.observe(el);
  return () => io.disconnect();
}

function initCounts(root: HTMLElement, reduced: boolean): () => void {
  const nodes = [...root.querySelectorAll<HTMLElement>("[data-count]")];
  if (!nodes.length) return () => {};

  const parsed = new Map<HTMLElement, { target: number; decimals: number; prefix: string; suffix: string; useGrouping: boolean }>();
  for (const el of nodes) {
    const rawText = (el.dataset.count || el.textContent || "").trim();
    if (/[$€£¥]/.test(rawText)) continue;
    const m = /^([^0-9+-]*?)([+-]?\d[\d,]*(?:\.\d+)?)(.*)$/.exec(rawText);
    if (!m) continue;
    const numStr = m[2].replace(/,/g, "");
    const target = Number(numStr);
    if (!Number.isFinite(target)) continue;
    if (!m[1].trim() && !m[3].trim() && Number.isInteger(target) && target >= 1900 && target <= 2099) continue;
    const dot = numStr.indexOf(".");
    const decimals = dot === -1 ? 0 : numStr.length - dot - 1;
    parsed.set(el, { target, decimals, prefix: m[1], suffix: m[3], useGrouping: m[2].includes(",") });
  }

  if (reduced || !parsed.size || typeof IntersectionObserver === "undefined") return () => {};

  const rafs = new Set<number>();
  const runCount = (el: HTMLElement) => {
    const spec = parsed.get(el);
    if (!spec) return;
    parsed.delete(el);
    const start = performance.now();
    const dur = 620;
    const step = (now: number) => {
      const t = clamp((now - start) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      const val = spec.target * eased;
      const formatted = val.toLocaleString(undefined, {
        minimumFractionDigits: spec.decimals,
        maximumFractionDigits: spec.decimals,
        useGrouping: spec.useGrouping,
      });
      el.textContent = `${spec.prefix}${formatted}${spec.suffix}`;
      if (t < 1) {
        const id = requestAnimationFrame(step);
        rafs.add(id);
      }
    };
    const id = requestAnimationFrame(step);
    rafs.add(id);
  };

  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        io.unobserve(entry.target);
        runCount(entry.target as HTMLElement);
      }
    },
    { threshold: 0.2 },
  );
  for (const el of parsed.keys()) io.observe(el);

  return () => {
    io.disconnect();
    for (const id of rafs) cancelAnimationFrame(id);
  };
}

function initScrollEffects(root: HTMLElement, reduced: boolean): () => void {
  const scrollers = [...root.querySelectorAll<HTMLElement>("[data-scroll]")];
  if (!scrollers.length) return () => {};

  for (const el of scrollers) {
    const kind = el.dataset.scroll;
    if (kind === "marquee" && !reduced) {
      const track = el.querySelector<HTMLElement>("[data-marquee-track]");
      if (track && !track.dataset.marqueeReady && track.children.length > 0) {
        const clone = document.createDocumentFragment();
        for (const child of [...track.children]) {
          const dup = child.cloneNode(true) as HTMLElement;
          dup.setAttribute("aria-hidden", "true");
          clone.appendChild(dup);
        }
        track.appendChild(clone);
        track.dataset.marqueeReady = "true";
      }
    } else if (kind === "draw") {
      for (const shape of el.querySelectorAll<SVGGeometryElement>("path, line, circle, rect, polyline, polygon")) {
        if (!shape.hasAttribute("pathLength")) shape.setAttribute("pathLength", "1");
      }
    } else if (kind === "stack") {
      [...el.children].forEach((c, i) => (c as HTMLElement).style.setProperty("--m-i", String(i)));
    }
  }

  if (reduced) {
    for (const el of scrollers) el.style.setProperty("--m-p", "1");
    return () => {};
  }

  const measurePan = () => {
    const desktop = window.innerWidth >= 768;
    for (const el of scrollers) {
      if (el.dataset.scroll !== "pan") continue;
      const pin = el.querySelector<HTMLElement>("[data-scroll-pin]");
      const track = el.querySelector<HTMLElement>("[data-scroll-track]");
      if (!pin || !track) continue;
      if (!desktop) {
        el.style.removeProperty("--m-pan-dist");
        el.style.removeProperty("--m-pan-height");
        continue;
      }
      const dist = Math.max(0, track.scrollWidth - pin.clientWidth);
      el.style.setProperty("--m-pan-dist", `${-dist}px`);
      el.style.setProperty("--m-pan-height", `${window.innerHeight + dist}px`);
    }
  };

  const update = () => {
    const vh = window.innerHeight || 900;
    for (const el of scrollers) {
      const kind = el.dataset.scroll;
      if (kind === "marquee") continue;
      const rect = el.getBoundingClientRect();

      if (kind === "pan") {
        const total = Math.max(1, el.offsetHeight - vh);
        const p = clamp(-rect.top / total);
        el.style.setProperty("--m-p", p.toFixed(4));
      } else if (kind === "steps") {
        const steps = [...el.querySelectorAll<HTMLElement>("[data-scroll-step]")];
        const panels = [...el.querySelectorAll<HTMLElement>("[data-step-panel]")];
        if (!steps.length) continue;
        const focusY = vh * 0.44;
        let activeIdx = 0;
        let bestDist = Infinity;
        steps.forEach((step, idx) => {
          const r = step.getBoundingClientRect();
          const d = Math.abs(r.top + r.height * 0.5 - focusY);
          if (d < bestDist) {
            bestDist = d;
            activeIdx = idx;
          }
        });
        steps.forEach((s, i) => s.setAttribute("data-step-active", String(i === activeIdx)));
        panels.forEach((p, i) => p.setAttribute("data-step-active", String(i === activeIdx)));
      } else if (kind === "stack") {
        const cards = [...el.children] as HTMLElement[];
        cards.forEach((card, i) => {
          const next = cards[i + 1];
          if (!next) {
            card.style.setProperty("--m-stack-depth", "0");
            return;
          }
          const cRect = card.getBoundingClientRect();
          const nRect = next.getBoundingClientRect();
          const overlap = clamp(1 - (nRect.top - cRect.top) / Math.max(1, cRect.height));
          card.style.setProperty("--m-stack-depth", overlap.toFixed(4));
        });
      } else {
        const start = vh * 0.92;
        const end = kind === "drift" || kind === "parallax" || kind === "scrub" ? -rect.height : vh * 0.25;
        const p = clamp((start - rect.top) / Math.max(1, start - end));
        el.style.setProperty("--m-p", p.toFixed(4));
      }
    }
  };

  let raf = 0;
  const schedule = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      update();
    });
  };
  const onResize = () => {
    measurePan();
    schedule();
  };

  measurePan();
  update();
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", onResize, { passive: true });

  return () => {
    if (raf) cancelAnimationFrame(raf);
    window.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", onResize);
  };
}

function initMicro(root: HTMLElement, reduced: boolean): () => void {
  for (const el of root.querySelectorAll<HTMLElement>(".m-roll")) {
    if (el.hasAttribute("data-label")) continue;
    const spans = el.querySelectorAll("span");
    if (spans.length === 1) {
      const label = spans[0].textContent?.trim();
      if (label) el.dataset.label = label;
    }
  }

  const onClick = (e: MouseEvent) => {
    const link = (e.target as Element | null)?.closest<HTMLAnchorElement>('a[href^="#"]');
    if (!link) return;
    const id = link.getAttribute("href")?.slice(1);
    if (!id) return;
    const target = document.getElementById(id);
    if (!target) return;
    e.preventDefault();
    target.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
    history.pushState(null, "", `#${id}`);
  };
  document.addEventListener("click", onClick);
  return () => document.removeEventListener("click", onClick);
}

export function initMotion(): void {
  teardown?.();
  const root = document.documentElement;
  const mq = window.matchMedia(REDUCED);
  const reduced = mq.matches;

  if (reduced) {
    root.removeAttribute("data-motion");
  } else {
    root.dataset.motion = "ready";
  }

  const cleanups = [
    initReveals(root, reduced),
    initCounts(root, reduced),
    initScrollEffects(root, reduced),
    initMicro(root, reduced),
  ];

  const onMqChange = () => initMotion();
  mq.addEventListener("change", onMqChange);

  teardown = () => {
    mq.removeEventListener("change", onMqChange);
    for (const fn of cleanups) fn();
  };
}

initMotion();
document.addEventListener("astro:page-load", initMotion);
document.addEventListener("astro:before-swap", () => {
  teardown?.();
  teardown = null;
});
