import { buildQrGeometry, type QrGeometry } from "./payment-qr";

/**
 * The downloadable payment slip.
 *
 * DOM-only (canvas), no React, so it can be exercised outside the app. It draws from the same
 * geometry the on-screen SVG uses — the exported code is the code the payer scanned, not a
 * second rendering that could drift.
 */

const MARK = "/devora-icon-red-nobg.png";

const INK = "#17140d";
const MUTED = "#8b857a";
const HAIRLINE = "#e6dfd1";
const PAPER = "#f6f1e6";
const SHEET = "#fffdf8";
const MINT = "#12b3a4";
const MINT_WASH = "#e7f6f2";
const MUSTARD = "#ffc531";

/** Device pixels per layout pixel — one knob for a crisp export at any QR density. */
const SCALE = 2;

/** Draw `image` inside a box, letterboxed — never stretched, never cropped. */
function drawContainedMark(
  ctx: CanvasRenderingContext2D,
  image: HTMLImageElement,
  boxX: number, boxY: number, boxW: number, boxH: number,
) {
  const aspect = (image.naturalWidth || image.width) / (image.naturalHeight || image.height);
  const width = Math.min(boxW, boxH * aspect);
  const height = width / aspect;
  ctx.drawImage(image, boxX + (boxW - width) / 2, boxY + (boxH - height) / 2, width, height);
}

/** Rounded-rect path with a manual fallback: `ctx.roundRect` is not universal. */
function roundedPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.max(0, Math.min(r, Math.min(w, h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/** Four corner ticks — the only ornament, kept off the quiet zone. */
function cornerTicks(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, len: number, gap: number, color: string) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 2 * SCALE;
  const l = len, g = gap;
  const corners: [number, number, number, number][] = [
    [x - g, y - g, 1, 1], [x + w + g, y - g, -1, 1],
    [x - g, y + h + g, 1, -1], [x + w + g, y + h + g, -1, -1],
  ];
  for (const [px, py, sx, sy] of corners) {
    ctx.beginPath();
    ctx.moveTo(px, py + l * sy);
    ctx.lineTo(px, py);
    ctx.lineTo(px + l * sx, py);
    ctx.stroke();
  }
}

/** Faint dot grid — texture, not decoration; invisible at a glance, visible as depth. */
function dotGrid(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const step = 11 * SCALE;
  ctx.fillStyle = "rgba(23,20,13,0.055)";
  for (let y = step / 2; y < h; y += step) {
    for (let x = step / 2; x < w; x += step) {
      ctx.beginPath();
      ctx.arc(x, y, 1 * SCALE, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function drawQr(ctx: CanvasRenderingContext2D, geo: QrGeometry, logo: HTMLImageElement, x: number, y: number, modulePx: number) {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(x, y, geo.extent * modulePx, geo.extent * modulePx);

  ctx.fillStyle = INK;
  for (const cell of geo.segments) {
    ctx.fillRect(x + cell.x * modulePx, y + cell.y * modulePx, modulePx, modulePx);
  }

  ctx.fillStyle = "#ffffff";
  roundedPath(
    ctx,
    x + geo.plate.x * modulePx,
    y + geo.plate.y * modulePx,
    geo.plate.size * modulePx,
    geo.plate.size * modulePx,
    geo.plate.radius * modulePx,
  );
  ctx.fill();

  drawContainedMark(
    ctx,
    logo,
    x + geo.logo.x * modulePx,
    y + geo.logo.y * modulePx,
    geo.logo.size * modulePx,
    geo.logo.size * modulePx,
  );
}

/** Middle-ellipsis so a long reference stays identifiable in a fixed-width column. */
function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let head = text.length;
  while (head > 4) {
    head -= 1;
    const candidate = `${text.slice(0, head)}…${text.slice(-4)}`;
    if (ctx.measureText(candidate).width <= maxWidth) return candidate;
  }
  return text.slice(0, Math.max(4, head));
}

export type BrandedCardInput = {
  /** Payload to encode. Passed through untouched. */
  value: string;
  /** Right-hand header chip: "QRIS", "USDT", … */
  method: string;
  /** Primary figure on the left of the footer: "Rp 10.000", "12.40 USDT". */
  amount: string;
  /** Reference on the right of the footer. */
  orderId?: string | null;
  /** Optional one-line note under the QR (e.g. the coin's network). */
  note?: string;
  /** Preferred QR box width in layout pixels; the card grows from it. */
  size?: number;
};

/**
 * Render the slip and return a PNG data URL.
 *
 * Layout: brand header (mark + name, method chip right), the symbol, then amount and reference.
 * Everything is drawn at SCALE so the file is print-clean; the QR is drawn on whole pixels per
 * module so it never softens.
 */
export async function renderBrandedQrCard({ value, method, amount, orderId, note, size = 300 }: BrandedCardInput): Promise<string> {
  const geo = buildQrGeometry(value);

  // 5–9 layout px per module: dense payloads stay readable without inflating the card.
  const modulePx = Math.max(4, Math.min(8, Math.round(size / geo.extent))) * SCALE;
  const qrPx = geo.extent * modulePx;

  const padX = 24 * SCALE;
  const headerH = 76 * SCALE;
  const footerH = 92 * SCALE;
  const cardW = qrPx + padX * 2;
  const cardH = headerH + qrPx + footerH;
  const margin = 16 * SCALE;
  const width = cardW + margin * 2;
  const height = cardH + margin * 2;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is unavailable.");

  // Backdrop: warm paper with a faint dot grid.
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, width, height);
  dotGrid(ctx, width, height);

  // Sheet.
  const cardX = margin;
  const cardY = margin;
  ctx.save();
  roundedPath(ctx, cardX, cardY, cardW, cardH, 16 * SCALE);
  ctx.fillStyle = SHEET;
  ctx.fill();
  ctx.strokeStyle = HAIRLINE;
  ctx.lineWidth = 1 * SCALE;
  ctx.stroke();
  ctx.restore();

  const logo = new Image();
  logo.src = MARK;
  await new Promise<void>((resolve, reject) => {
    logo.onload = () => resolve();
    logo.onerror = () => reject(new Error("Devora mark could not be loaded."));
  });

  const left = cardX + padX;
  const right = cardX + cardW - padX;
  ctx.textBaseline = "alphabetic";

  // ---- Header: brand on the left, payment method on the right.
  const markBox = 30 * SCALE;
  const markY = cardY + 20 * SCALE;
  ctx.save();
  roundedPath(ctx, left, markY, markBox, markBox, 8 * SCALE);
  ctx.fillStyle = MINT_WASH;
  ctx.fill();
  ctx.strokeStyle = "rgba(18,179,164,0.35)";
  ctx.lineWidth = 1 * SCALE;
  ctx.stroke();
  ctx.restore();
  drawContainedMark(ctx, logo, left + 5 * SCALE, markY + 5 * SCALE, markBox - 10 * SCALE, markBox - 10 * SCALE);

  ctx.fillStyle = INK;
  ctx.font = `700 ${15 * SCALE}px "Bricolage Grotesque", system-ui, sans-serif`;
  ctx.fillText("Devora", left + markBox + 10 * SCALE, markY + 14 * SCALE);
  ctx.fillStyle = MUTED;
  ctx.font = `600 ${7.5 * SCALE}px "DM Sans", system-ui, sans-serif`;
  ctx.fillText("PAYMENT SLIP", left + markBox + 10 * SCALE, markY + 25 * SCALE);

  // Method chip, measured so it hugs its label.
  ctx.font = `700 ${8.5 * SCALE}px "DM Sans", system-ui, sans-serif`;
  const chipLabel = method.toUpperCase();
  const chipW = ctx.measureText(chipLabel).width + 18 * SCALE;
  const chipH = 24 * SCALE;
  const chipX = right - chipW;
  const chipY = cardY + 23 * SCALE;
  ctx.save();
  roundedPath(ctx, chipX, chipY, chipW, chipH, chipH / 2);
  ctx.fillStyle = MINT_WASH;
  ctx.fill();
  ctx.strokeStyle = "rgba(18,179,164,0.45)";
  ctx.lineWidth = 1 * SCALE;
  ctx.stroke();
  ctx.restore();
  ctx.fillStyle = "#0d7d72";
  ctx.textAlign = "center";
  ctx.fillText(chipLabel, chipX + chipW / 2, chipY + chipH / 2 + 3 * SCALE);
  ctx.textAlign = "left";

  // Header rule — mint for the first stretch, hairline after, as on the site.
  ctx.fillStyle = HAIRLINE;
  ctx.fillRect(left, cardY + headerH - 1 * SCALE, right - left, 1 * SCALE);
  ctx.fillStyle = MINT;
  ctx.fillRect(left, cardY + headerH - 2 * SCALE, 28 * SCALE, 2 * SCALE);

  // ---- Symbol.
  const qrX = left;
  const qrY = cardY + headerH;
  drawQr(ctx, geo, logo, qrX, qrY, modulePx);
  cornerTicks(ctx, qrX, qrY, qrPx, qrPx, 12 * SCALE, 6 * SCALE, MUSTARD);

  if (note) {
    ctx.fillStyle = MUTED;
    ctx.font = `500 ${8 * SCALE}px "DM Sans", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.fillText(fitText(ctx, note, cardW - padX), cardX + cardW / 2, qrY + qrPx + 15 * SCALE);
    ctx.textAlign = "left";
  }

  // ---- Footer: amount left, reference right.
  const footTop = cardY + headerH + qrPx + 34 * SCALE;
  ctx.fillStyle = HAIRLINE;
  ctx.fillRect(left, footTop, right - left, 1 * SCALE);

  ctx.fillStyle = MUTED;
  ctx.font = `700 ${7.5 * SCALE}px "DM Sans", system-ui, sans-serif`;
  ctx.fillText("YOU PAY", left, footTop + 20 * SCALE);
  ctx.fillStyle = INK;
  ctx.font = `700 ${17 * SCALE}px "Bricolage Grotesque", system-ui, sans-serif`;
  const amountW = ctx.measureText(amount).width;
  ctx.fillText(amount, left, footTop + 42 * SCALE);

  if (orderId) {
    const idLabel = "ORDER ID";
    ctx.textAlign = "right";
    ctx.fillStyle = MUTED;
    ctx.font = `700 ${7.5 * SCALE}px "DM Sans", system-ui, sans-serif`;
    ctx.fillText(idLabel, right, footTop + 20 * SCALE);
    ctx.fillStyle = INK;
    ctx.font = `500 ${8.5 * SCALE}px ui-monospace, "SFMono-Regular", Menlo, monospace`;
    // The reference gets whatever the amount leaves over — measured, not a fixed percentage, so a
    // long figure like "12.40000000 USDT" can never run into the order id on the same row.
    const maxW = Math.max(70 * SCALE, (right - left) - amountW - 16 * SCALE);
    ctx.fillText(fitText(ctx, orderId, maxW), right, footTop + 42 * SCALE);
    ctx.textAlign = "left";
  }

  return canvas.toDataURL("image/png");
}
