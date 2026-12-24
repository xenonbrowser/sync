// The light behind the devices on Overview, drawn on two canvases: one behind
// the pictures and one that the ring around the account passes in front on.
// It only repeats what the text beside it says, so assistive tech skips it.
import { useEffect, useRef } from "react";
import { useTheme } from "@/theme";
import type { Inventory } from "./api";
import { type Known, movesSince } from "./moves";

export interface OrbitLink {
  id: string;
  /** Percent of the stage. */
  point: { x: number; y: number };
  online: boolean;
}

interface Scene {
  center: { x: number; y: number };
  /** Percent of the stage from the middle to the devices. */
  reach: { x: number; y: number };
  links: OrbitLink[];
}

type Point = { x: number; y: number };
/** Something that runs once: from 0 to 1 between two times. */
interface Run {
  at: number;
  ms: number;
  draw: (progress: number) => void;
}

/** In rem, like the pictures in Orbit.tsx, which grow with the text. */
const DEVICE = 1.5;
const ACCOUNT = { small: 2.25, wide: 2.75 };
/** The canvases reach this far above and below the stage. */
const BLEED = 2;
const ENTER_MS = 1400;
const IN_MS = 750;
const OUT_MS = 850;
const WAVE_MS = 1500;
const TAIL = 30;
/** The ring leans like the one in the Xenon Sync logo. */
const LEAN = -Math.PI / 6;

const clamp = (n: number) => Math.max(0, Math.min(1, n));
const easeIn = (n: number) => n * n * n;
const easeOut = (n: number) => 1 - (1 - n) ** 3;

type Rgb = [number, number, number];
const rgbOf = (color: string): Rgb => {
  const [red = 255, green = 255, blue = 255] = (color.match(/[\d.]+/g) ?? []).map(Number);
  return [red, green, blue];
};
/** Fading to this color without alpha, unlike to "transparent", leaves no dark edge. */
const tint = ([red, green, blue]: Rgb, alpha: number) => `rgb(${red} ${green} ${blue} / ${alpha})`;

/** A soft dot of light, painted once per color. */
function glow(color: Rgb) {
  const sprite = document.createElement("canvas");
  sprite.width = sprite.height = 64;
  const ctx = sprite.getContext("2d")!;
  const fade = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  for (const [at, alpha] of [
    [0, 1],
    [0.12, 0.85],
    [0.3, 0.32],
    [0.6, 0.08],
    [1, 0],
  ])
    fade.addColorStop(at, tint(color, alpha));
  ctx.fillStyle = fade;
  ctx.fillRect(0, 0, 64, 64);
  return sprite;
}

function start(back: HTMLCanvasElement, front: HTMLCanvasElement, current: () => Scene) {
  const under = back.getContext("2d");
  const over = front.getContext("2d");
  if (!under || !over) return null;
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  let width = 0;
  let height = 0;
  let [core, device, bleed] = [0, 0, 0];
  const white: Rgb = [255, 255, 255];
  let palette = { key: "", accent: white, second: white, muted: "", dark: true, hot: glow(white), soft: glow(white) };
  let dust: Array<{ angle: number; r: number; size: number; speed: number; second: boolean; phase: number }> = [];
  let runs: Run[] = [];
  let frame = 0;
  let began = 0;
  let hovered: string | null = null;
  const pointer = { x: 0, y: 0, toX: 0, toY: 0 };

  function readColors() {
    // The theme's tokens, resolved by the browser.
    const { color, outlineColor, caretColor } = getComputedStyle(back);
    const key = color + outlineColor + caretColor;
    if (key === palette.key) return;
    const [accent, second] = [rgbOf(color), rgbOf(outlineColor)];
    palette = {
      key,
      accent,
      second,
      muted: caretColor,
      // The accent is pale on a dark page and deep on a light one, where adding light would only wash out.
      dark: accent[0] + accent[1] + accent[2] > 400,
      hot: glow(accent),
      soft: glow(second),
    };
  }

  function resize() {
    const box = back.getBoundingClientRect();
    if (box.width === 0) return;
    width = box.width;
    height = box.height;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    // The same width as Tailwind's `sm`, where the account's picture grows.
    const wide = window.matchMedia("(min-width: 40rem)").matches;
    core = rem * (wide ? ACCOUNT.wide : ACCOUNT.small);
    device = rem * DEVICE;
    bleed = rem * BLEED;
    const scale = Math.min(2, window.devicePixelRatio || 1);
    for (const canvas of [back, front]) {
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
    }
    under!.setTransform(scale, 0, 0, scale, 0, 0);
    over!.setTransform(scale, 0, 0, scale, 0, 0);
    dust = Array.from({ length: Math.round(Math.min(900, 260 + width * 0.75)) }, (_, i) => {
      const r = 0.32 + 0.92 * Math.sqrt(Math.random());
      return {
        r,
        // Two arms, blurred, that wind outwards.
        angle: (i % 2) * Math.PI + r * 3 + (Math.random() + Math.random() + Math.random() - 1.5) * 1.5,
        size: 1.1 + Math.random() ** 6 * 3.2,
        speed: 0.05 + Math.random() * 0.015,
        second: Math.random() < 0.4,
        phase: Math.random() * 6.28,
      };
    });
    if (still) draw(performance.now());
  }

  const px = ({ x, y }: Point) => ({ x: (x / 100) * width, y: bleed + (y / 100) * stage() });
  const stage = () => height - 2 * bleed;

  /** A point of the curved way from the account (0) to a device (1), between the edges of their pictures. */
  function way(link: OrbitLink) {
    const from = px(current().center);
    const to = px(link.point);
    const [dx, dy] = [to.x - from.x, to.y - from.y];
    // Names are below the pictures: a way up arrives from the side and one down from above, so none crosses a name.
    const bend =
      dy < 0 ? { x: from.x + dx * 0.4, y: from.y + dy * 0.95 } : { x: from.x + dx * 0.85, y: from.y + dy * 0.2 };
    const on = (t: number): Point => {
      const [a, b, c] = [(1 - t) ** 2, 2 * t * (1 - t), t * t];
      return { x: a * from.x + b * bend.x + c * to.x, y: a * from.y + b * bend.y + c * to.y };
    };
    const apart = (t: number, { x, y }: Point) => Math.hypot(on(t).x - x, on(t).y - y);
    let [first, last] = [0, 1];
    while (first < 0.5 && apart(first, from) < core + 5) first += 0.01;
    while (last > 0.5 && apart(last, to) < device + 4) last -= 0.01;
    return (at: number) => on(first + (last - first) * at);
  }

  function dot(ctx: CanvasRenderingContext2D, sprite: HTMLCanvasElement, { x, y }: Point, size: number, alpha: number) {
    ctx.globalAlpha = clamp(alpha);
    ctx.drawImage(sprite, x - size, y - size, size * 2, size * 2);
  }

  function comet(path: (at: number) => Point, at: number, back: number) {
    for (let i = TAIL; i >= 0; i--) {
      const t = at + (back * i) / TAIL;
      if (t < 0 || t > 1) continue;
      const near = 1 - i / TAIL;
      dot(under!, i > TAIL / 2 ? palette.soft : palette.hot, path(t), 2.5 + near * 7, near ** 1.4 * 0.7);
    }
    if (at >= 0 && at <= 1) dot(under!, palette.hot, path(at), 20, 0.8);
  }

  /** When the last light on its way to the account gets there. */
  let landed = 0;

  /** Lights from the devices that sent a change to the account, a wave over the disc, then lights to those that have it. */
  function play(sent: string[], arrived: string[], now = performance.now()) {
    if (still) return;
    const { links } = current();
    const at = Math.max(now, began + ENTER_MS * 0.8);
    for (const link of links)
      if (sent.includes(link.id))
        runs.push({ at, ms: IN_MS, draw: (p) => comet(way(link), 1 - easeIn(p), 0.5 * (1 - p * 0.3)) });
    if (sent.length > 0) {
      landed = at + IN_MS;
      runs.push({ at: landed, ms: WAVE_MS, draw: (p) => (wave = p) });
    }
    // Confirmed sooner than the light gets there, which would look like it arrived before it was sent.
    for (const link of links) if (arrived.includes(link.id)) send(link, Math.max(at, landed + 120));
  }

  function send(link: OrbitLink, at: number) {
    runs.push(
      { at, ms: OUT_MS, draw: (p) => comet(way(link), easeOut(p), -0.5 * (1 - p)) },
      {
        at: at + OUT_MS * 0.7,
        ms: 700,
        draw: (p) => {
          const { x, y } = px(link.point);
          under!.globalAlpha = (1 - p) ** 2;
          under!.strokeStyle = tint(palette.accent, 1);
          under!.lineWidth = 2.5 * (1 - p) + 0.5;
          under!.beginPath();
          under!.arc(x, y, device + easeOut(p) * 20, 0, 2 * Math.PI);
          under!.stroke();
        },
      },
    );
  }

  /** How far the wave of the last change is, or null. */
  let wave: number | null = null;

  function draw(now: number) {
    const { links, center, reach } = current();
    const time = now / 1000;
    const enter = still ? 1 : easeOut(clamp((now - began) / ENTER_MS));
    const middle = px(center);
    const radius = { x: (reach.x / 100) * width, y: (reach.y / 100) * stage() };
    if (frame % 20 === 0) readColors();
    pointer.x += (pointer.toX - pointer.x) * 0.06;
    pointer.y += (pointer.toY - pointer.y) * 0.06;
    under!.clearRect(0, 0, width, height);
    over!.clearRect(0, 0, width, height);
    under!.globalCompositeOperation = over!.globalCompositeOperation = palette.dark ? "lighter" : "source-over";
    under!.lineCap = over!.lineCap = "round";

    const front = wave === null ? -1 : easeOut(wave) * 1.2;
    const strength = wave === null ? 0 : (1 - wave) ** 1.5;
    const flash = wave === null ? 0 : (1 - wave) ** 4;

    // The account's own light, breathing.
    const breath = 1 + 0.06 * Math.sin(time * 1.1);
    const quiet = palette.dark ? 1 : 0.45;
    dot(under!, palette.soft, middle, core * 4.4 * breath * enter, (0.5 + flash * 0.4) * quiet);
    dot(under!, palette.hot, middle, core * (2.6 + flash * 1) * breath * enter, (0.45 + flash * 0.55) * quiet);

    // The disc: seen from above at a slant, nearer at the bottom.
    for (const { angle, r, size, speed, second, phase } of dust) {
      const turn = angle + time * speed + (1 - enter) * 2.5;
      const depth = (Math.sin(turn) + 1) / 2;
      const near = Math.max(0, 1 - Math.abs(r - front) / 0.16) * strength;
      const far = r * (0.35 + 0.65 * enter) + near * 0.07;
      const at = {
        x: middle.x + Math.cos(turn) * far * radius.x + pointer.x * (depth - 0.4) * 14,
        y: middle.y + Math.sin(turn) * far * radius.y + pointer.y * (depth - 0.4) * 9,
      };
      const edge = clamp((1.27 - r) * 4) * clamp((r - 0.24) * 6);
      const twinkle = 0.75 + 0.25 * Math.sin(time * 1.4 + phase);
      dot(
        under!,
        second ? palette.soft : palette.hot,
        at,
        size * (0.9 + depth * 0.7) * (1 + near * 0.8),
        (0.25 + depth * 0.65) * twinkle * edge * enter * (palette.dark ? 1 : 0.7) + near * 0.8 * edge,
      );
    }

    // The devices' orbit, brighter where it is near, and the wave of a change crossing the disc.
    const slant = radius.y / radius.x;
    under!.save();
    under!.translate(middle.x, middle.y);
    under!.scale(1, slant);
    for (const [r, alpha] of [
      [1, 0.3],
      [0.64, 0.16],
    ]) {
      const depth = under!.createLinearGradient(0, -r * radius.x, 0, r * radius.x);
      depth.addColorStop(0, tint(palette.second, alpha * 0.3));
      depth.addColorStop(1, tint(palette.accent, alpha));
      under!.strokeStyle = depth;
      under!.globalAlpha = enter;
      under!.lineWidth = 1;
      under!.beginPath();
      under!.arc(0, 0, r * radius.x, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI * enter);
      under!.stroke();
    }
    if (strength > 0 && front > 0.05) {
      const edge = front * radius.x;
      const band = under!.createRadialGradient(0, 0, Math.max(0, edge - radius.x * 0.34), 0, 0, edge);
      band.addColorStop(0, tint(palette.second, 0));
      band.addColorStop(0.7, tint(palette.second, 0.14));
      band.addColorStop(0.92, tint(palette.accent, 0.42));
      band.addColorStop(1, tint(palette.accent, 0));
      under!.globalAlpha = strength * (palette.dark ? 1 : 0.4);
      under!.fillStyle = band;
      under!.beginPath();
      under!.arc(0, 0, edge, 0, 2 * Math.PI);
      under!.fill();
    }
    under!.restore();

    for (const link of links) {
      const path = way(link);
      const reached = Math.max(0.01, enter);
      const strong = hovered === link.id;
      under!.beginPath();
      for (let i = 0; i <= 28; i++) {
        const { x, y } = path((i / 28) * reached);
        if (i === 0) under!.moveTo(x, y);
        else under!.lineTo(x, y);
      }
      if (!link.online) {
        under!.setLineDash([1, 7]);
        under!.strokeStyle = palette.muted;
        under!.globalAlpha = strong ? 0.9 : 0.55;
        under!.lineWidth = 1.75;
        under!.stroke();
        under!.setLineDash([]);
        continue;
      }
      const [from, to] = [path(0), path(1)];
      const fade = under!.createLinearGradient(from.x, from.y, to.x, to.y);
      fade.addColorStop(0, tint(palette.second, 1));
      fade.addColorStop(1, tint(palette.accent, 1));
      under!.strokeStyle = fade;
      under!.globalAlpha = strong ? 0.3 : 0.14;
      under!.lineWidth = strong ? 9 : 6;
      under!.stroke();
      under!.globalAlpha = strong ? 1 : 0.7;
      under!.lineWidth = 1.5;
      under!.stroke();
    }

    // The ring around the account: its far half behind the picture, its near half in front.
    const ring = { x: core * 1.62, y: core * 0.56 };
    const [cos, sin] = [Math.cos(LEAN), Math.sin(LEAN)];
    const onRing = (a: number): Point => {
      const [x, y] = [Math.cos(a) * ring.x, Math.sin(a) * ring.y];
      return { x: middle.x + x * cos - y * sin, y: middle.y + x * sin + y * cos };
    };
    const spin = time * 0.9;
    under!.lineCap = over!.lineCap = "butt";
    under!.globalCompositeOperation = over!.globalCompositeOperation = "source-over";
    for (let i = 0; i < 120; i++) {
      const a = (i / 120) * 2 * Math.PI;
      const near = Math.sin(a + 0.04);
      const ctx = near > 0 ? over! : under!;
      const [p, q] = [onRing(a), onRing(a + (2 * Math.PI) / 120 + 0.004)];
      // Brightest just behind the light that runs around it.
      const trail = (((spin - a) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
      ctx.strokeStyle = tint(near > -0.2 ? palette.accent : palette.second, 1);
      ctx.lineWidth = 1 + (near + 1) * 0.9;
      ctx.globalAlpha = clamp(0.32 + 0.2 * near + 0.6 * Math.exp(-trail * 1.6) + flash * 0.5) * enter;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
      ctx.stroke();
    }
    dot(Math.sin(spin) > 0 ? over! : under!, palette.hot, onRing(spin), 7 + 2 * Math.sin(spin), enter);

    under!.globalCompositeOperation = palette.dark ? "lighter" : "source-over";
    wave = null;
    runs = runs.filter(({ at, ms }) => now < at + ms);
    for (const { at, ms, draw: paint } of runs) if (now >= at) paint((now - at) / ms);
  }

  let handle = 0;
  const loop = (now: number) => {
    began ||= now;
    if (width > 0) draw(now);
    frame++;
    handle = requestAnimationFrame(loop);
  };
  const sizes = new ResizeObserver(resize);
  sizes.observe(back);
  // Out of sight it costs nothing.
  const seen = new IntersectionObserver(([entry]) => {
    cancelAnimationFrame(handle);
    if (entry.isIntersecting && !still) handle = requestAnimationFrame(loop);
  });
  seen.observe(back);

  return {
    play,
    hover: (id: string | null) => (hovered = id),
    look: (x: number, y: number) => {
      pointer.toX = x;
      pointer.toY = y;
    },
    repaint: () => {
      frame = 0;
      if (still && width > 0) draw(performance.now());
    },
    stop: () => {
      cancelAnimationFrame(handle);
      sizes.disconnect();
      seen.disconnect();
    },
  };
}

export function OrbitScene({
  center,
  reach,
  links,
  inventory,
}: Scene & {
  inventory: Inventory;
}) {
  // Drawn again in the colors of another theme, also where nothing moves.
  useTheme();
  const back = useRef<HTMLCanvasElement>(null);
  const front = useRef<HTMLCanvasElement>(null);
  const scene = useRef<ReturnType<typeof start>>(null);
  const latest = useRef<Scene>({ center, reach, links });
  useEffect(() => {
    latest.current = { center, reach, links };
    scene.current?.repaint();
  });
  useEffect(() => {
    const running = start(back.current!, front.current!, () => latest.current);
    scene.current = running;
    // The devices and the account are beside the canvases, on the same stage.
    const stage = back.current!.parentElement!;
    const onMove = (event: PointerEvent) => {
      const box = stage.getBoundingClientRect();
      running?.look(((event.clientX - box.left) / box.width) * 2 - 1, ((event.clientY - box.top) / box.height) * 2 - 1);
      running?.hover((event.target as Element).closest<HTMLElement>("[data-orbit]")?.dataset.orbit ?? null);
    };
    const onLeave = () => {
      running?.look(0, 0);
      running?.hover(null);
    };
    stage.addEventListener("pointermove", onMove);
    stage.addEventListener("pointerleave", onLeave);
    return () => {
      stage.removeEventListener("pointermove", onMove);
      stage.removeEventListener("pointerleave", onLeave);
      running?.stop();
    };
  }, []);
  const known = useRef<Known>(null);
  useEffect(() => {
    const moves = movesSince(known.current, inventory);
    known.current = moves.known;
    scene.current?.play(moves.sent, moves.arrived);
  }, [inventory]);

  const className =
    "pointer-events-none absolute inset-x-0 -inset-y-8 h-[calc(100%+4rem)] w-full text-xn-accent caret-xn-text-muted outline-xn-accent-secondary";
  return (
    <>
      <canvas ref={back} aria-hidden="true" className={className} />
      <canvas ref={front} aria-hidden="true" className={`${className} z-10`} />
    </>
  );
}
