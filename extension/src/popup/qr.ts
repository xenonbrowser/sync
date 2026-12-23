// A QR code for a pairing request. One size fits it: version 8 with error
// correction level L holds 192 bytes, and a request is 181. The mask is fixed
// too: any of the eight is valid, and a screen needs no better contrast.
const SIZE = 49;
const BLOCKS = 2;
const BLOCK_DATA = 97;
const BLOCK_CHECK = 24;
const CAPACITY = BLOCKS * BLOCK_DATA - 2;
const ALIGNMENT = [6, 24, 42];
/** ISO/IEC 18004 annexes C and D: level L with mask 0, and version 8. */
const FORMAT = 0b111011111000100;
const VERSION = 0b001000010110111100;

/** a * b in GF(256) modulo x^8 + x^4 + x^3 + x^2 + 1. */
function multiply(a: number, b: number): number {
  let product = 0;
  for (; b; b >>= 1, a = (a << 1) ^ (a & 0x80 ? 0x11d : 0)) if (b & 1) product ^= a;
  return product;
}

/** The Reed-Solomon check bytes of one block. */
function checkBytes(data: Uint8Array): Uint8Array {
  // Highest power first, without the leading 1.
  let generator = [1];
  for (let i = 0, root = 1; i < BLOCK_CHECK; i++, root = multiply(root, 2)) {
    generator = [...generator, 0].map((c, j) => c ^ multiply(generator[j - 1] ?? 0, root));
  }
  const rest = new Uint8Array(BLOCK_CHECK);
  for (const byte of data) {
    const factor = byte ^ rest[0];
    rest.copyWithin(0, 1);
    rest[BLOCK_CHECK - 1] = 0;
    for (let i = 0; i < BLOCK_CHECK; i++) rest[i] ^= multiply(generator[i + 1], factor);
  }
  return rest;
}

function codewords(text: string): number[] {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > CAPACITY) throw new Error("too long for this QR code");
  // Byte mode (0100), an 8-bit length, the bytes and a terminator (0000).
  const nibbles = [4, bytes.length >> 4, bytes.length & 15];
  for (const byte of bytes) nibbles.push(byte >> 4, byte & 15);
  nibbles.push(0);
  const data = new Uint8Array(BLOCKS * BLOCK_DATA).map((_, i) => {
    if (2 * i < nibbles.length) return (nibbles[2 * i] << 4) | nibbles[2 * i + 1];
    return (i - nibbles.length / 2) % 2 ? 0x11 : 0xec;
  });
  const blocks = Array.from({ length: BLOCKS }, (_, b) => data.subarray(b * BLOCK_DATA, (b + 1) * BLOCK_DATA));
  const checks = blocks.map(checkBytes);
  const interleave = (parts: Uint8Array[], length: number) =>
    Array.from({ length: length * BLOCKS }, (_, i) => parts[i % BLOCKS][Math.floor(i / BLOCKS)]);
  return [...interleave(blocks, BLOCK_DATA), ...interleave(checks, BLOCK_CHECK)];
}

/** The rows of the code for `text`, true for a dark module. */
export function qrModules(text: string): boolean[][] {
  const grid: Array<Array<boolean | undefined>> = Array.from({ length: SIZE }, () => Array.from({ length: SIZE }));
  const set = (x: number, y: number, dark: boolean) => {
    if (x >= 0 && y >= 0 && x < SIZE && y < SIZE) grid[y][x] = dark;
  };
  const square = (cx: number, cy: number, radius: number, light: number) => {
    for (let dy = -radius; dy <= radius; dy++)
      for (let dx = -radius; dx <= radius; dx++) {
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, ring !== light && ring !== 4);
      }
  };
  for (let i = 0; i < SIZE; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  const far = SIZE - 4;
  for (const [x, y] of [
    [3, 3],
    [far, 3],
    [3, far],
  ])
    square(x, y, 4, 2);
  for (const x of ALIGNMENT)
    for (const y of ALIGNMENT) {
      const corner = (x === 6 && y !== 24) || (y === 6 && x === 42);
      if (!corner) square(x, y, 2, 1);
    }
  const bit = (value: number, i: number) => ((value >> i) & 1) === 1;
  for (let i = 0; i < 15; i++) {
    const dark = bit(FORMAT, i);
    // Around the top left corner, skipping the timing pattern.
    if (i < 8) set(8, i < 6 ? i : i + 1, dark);
    else set(i === 8 ? 7 : 14 - i, 8, dark);
    // Split between the other two corners.
    if (i < 8) set(SIZE - 1 - i, 8, dark);
    else set(8, SIZE - 15 + i, dark);
  }
  set(8, SIZE - 8, true);
  for (let i = 0; i < 18; i++) {
    const [near, along] = [SIZE - 11 + (i % 3), Math.floor(i / 3)];
    set(near, along, bit(VERSION, i));
    set(along, near, bit(VERSION, i));
  }

  const words = codewords(text);
  let index = 0;
  for (let right = SIZE - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    const upwards = ((right + 1) & 2) === 0;
    for (let step = 0; step < SIZE; step++) {
      const y = upwards ? SIZE - 1 - step : step;
      for (const x of [right, right - 1]) {
        if (grid[y][x] !== undefined) continue;
        const dark = bit(words[index >> 3], 7 - (index & 7));
        grid[y][x] = dark !== ((x + y) % 2 === 0);
        index++;
      }
    }
  }
  return grid as boolean[][];
}

/** The code as an image, with the light margin a scanner needs. */
export function qrSvg(text: string, label: string): SVGSVGElement {
  const margin = 4;
  const path = qrModules(text)
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + margin} ${y + margin}h1v1h-1z` : "")))
    .join("");
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("viewBox", `0 0 ${SIZE + 2 * margin} ${SIZE + 2 * margin}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  svg.setAttribute("class", "qr");
  svg.setAttribute("shape-rendering", "crispEdges");
  const modules = document.createElementNS(namespace, "path");
  modules.setAttribute("d", path);
  svg.append(modules);
  return svg;
}
