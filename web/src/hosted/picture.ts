// Draws the account's picture. A chosen photo and a chosen icon both become one
// small square JPEG, so every client only ever shows an image. Drawing it anew
// also drops what a camera wrote into the file, such as the place.
import { LocalizedError } from "@/i18n/localized-error";

const SIDE = 256;
/** What the service stores (docs/protocol.md §18.2). */
const PICTURE_BYTES = 64 * 1024;
/** What a person may choose. `hosted.picture` in the locales names it. */
const UPLOAD_BYTES = 1024 * 1024;

type Draw = (context: CanvasRenderingContext2D) => void;

async function render(draw: Draw): Promise<ArrayBuffer> {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIDE;
  const context = canvas.getContext("2d");
  if (!context) throw new LocalizedError("hosted.picture.unreadable");
  // JPEG has no transparency, and unpainted parts would turn black.
  context.fillStyle = "white";
  context.fillRect(0, 0, SIDE, SIDE);
  draw(context);
  for (const quality of [0.85, 0.6, 0.3]) {
    const image = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", quality));
    if (image && image.size <= PICTURE_BYTES) return image.arrayBuffer();
  }
  throw new LocalizedError("hosted.picture.unreadable");
}

/** The middle of a photo, scaled down. */
export async function pictureFromFile(file: File): Promise<ArrayBuffer> {
  if (file.size > UPLOAD_BYTES) throw new LocalizedError("hosted.picture.tooLarge");
  const photo = await createImageBitmap(file).catch(() => {
    throw new LocalizedError("hosted.picture.unreadable");
  });
  const side = Math.min(photo.width, photo.height);
  try {
    return await render((context) => {
      context.imageSmoothingQuality = "high";
      context.drawImage(photo, (photo.width - side) / 2, (photo.height - side) / 2, side, side, 0, 0, SIDE, SIDE);
    });
  } finally {
    photo.close();
  }
}

/** The icon a picture was made of, for painting it in another color later. */
interface PictureIcon {
  svg: string;
  color: string;
}

/** Writes the icon into the JPEG as a comment, right after its first two bytes. */
export function withIcon(image: ArrayBuffer, icon: PictureIcon): ArrayBuffer {
  const note = new TextEncoder().encode(JSON.stringify(icon));
  const size = note.length + 2;
  const bytes = new Uint8Array(image);
  return new Uint8Array([...bytes.slice(0, 2), 0xff, 0xfe, size >> 8, size & 0xff, ...note, ...bytes.slice(2)]).buffer;
}

/** The icon in a picture. Null for a photo. */
export function iconOf(image: ArrayBuffer | null): { icon: SVGElement; color: string } | null {
  const bytes = new Uint8Array(image ?? new ArrayBuffer(0));
  if (bytes[2] !== 0xff || bytes[3] !== 0xfe) return null;
  try {
    const note = new TextDecoder().decode(bytes.slice(6, 4 + (bytes[4] << 8) + bytes[5]));
    const { svg, color } = JSON.parse(note) as PictureIcon;
    // Never put into the page: it is only drawn as an image.
    const icon = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
    return icon instanceof SVGElement ? { icon, color } : null;
  } catch {
    return null;
  }
}

/** An icon as the picker shows it: in ice, on `colors` from corner to corner. */
export async function pictureFromIcon(
  icon: SVGElement,
  colors: readonly [string, string],
  color: string,
): Promise<ArrayBuffer> {
  const ice = getComputedStyle(document.documentElement).getPropertyValue("--xn-brand-ice").trim();
  const drawing = icon.cloneNode(true) as SVGElement;
  drawing.removeAttribute("class");
  drawing.setAttribute("width", String(SIDE));
  drawing.setAttribute("height", String(SIDE));
  drawing.setAttribute("stroke", ice);
  const glyph = new Image();
  glyph.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(drawing))}`;
  await glyph.decode();
  const image = await render((context) => {
    const fill = context.createLinearGradient(0, 0, SIDE, SIDE);
    fill.addColorStop(0, colors[0]);
    fill.addColorStop(1, colors[1]);
    context.fillStyle = fill;
    context.fillRect(0, 0, SIDE, SIDE);
    context.drawImage(glyph, SIDE / 4, SIDE / 4, SIDE / 2, SIDE / 2);
  });
  return withIcon(image, { svg: icon.outerHTML, color });
}

/** An address the page's policy lets an image load from. */
export function pictureUrl(image: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(image)) binary += String.fromCharCode(byte);
  return `data:image/jpeg;base64,${btoa(binary)}`;
}

/** The picture `pictureUrl` made an address of. */
export function pictureFromUrl(url: string): ArrayBuffer {
  return Uint8Array.from(atob(url.slice(url.indexOf(",") + 1)), (char) => char.charCodeAt(0)).buffer;
}
