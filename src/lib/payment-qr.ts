import QRCode from "qrcode";

/**
 * Geometry for a branded payment QR, independent of any renderer.
 *
 * Kept React- and DOM-free so the same numbers drive the on-screen SVG and the exported PNG:
 * one source of truth means the code a payer scans is byte-for-byte the code they download.
 * The payload is never touched here — it goes straight into the encoder.
 */

/** Quiet zone, in modules. The spec asks for 4; anything less costs scanner tolerance. */
export const QUIET_MODULES = 4;

/** Logo width as a share of the symbol (finder-to-finder) width. */
export const LOGO_RATIO = 0.17;

/** White knockout plate, as a multiple of the logo box — the logo's breathing room. */
export const PLATE_RATIO = 1.4;

/** Plate corner radius, as a share of the plate side. Rounded, not a pill and not a hard square. */
export const PLATE_RADIUS_RATIO = 0.25;

export type QrGeometry = {
  /** Modules per side of the symbol itself. */
  modules: number;
  /** Symbol + quiet zone, in modules. This is the SVG viewBox extent. */
  extent: number;
  /** Every dark module, in module units, plate cut-outs already removed. */
  segments: { x: number; y: number }[];
  /** Single path covering every dark module, in module units. */
  path: string;
  /** Knockout plate, in module units. */
  plate: { x: number; y: number; size: number; radius: number };
  /** Logo box inside the plate, in module units. */
  logo: { x: number; y: number; size: number };
};

/**
 * Whether a point falls inside a rounded rectangle.
 *
 * The plate is rounded, so the cut-out must be rounded too: dropping a square block of modules
 * leaves white corners where ink belongs, and the plate reads as a flat patch instead of a soft
 * chip behind the mark.
 */
function insideRoundedRect(px: number, py: number, rect: { x: number; y: number; size: number; radius: number }): boolean {
  const right = rect.x + rect.size;
  const bottom = rect.y + rect.size;
  if (px < rect.x || px > right || py < rect.y || py > bottom) return false;
  const r = rect.radius;
  const cx = Math.min(Math.max(px, rect.x + r), right - r);
  const cy = Math.min(Math.max(py, rect.y + r), bottom - r);
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}

/**
 * Encode `value` and derive its drawing geometry.
 *
 * Error correction is H (30% recovery) because the centre logo punches a hole in the symbol; the
 * occluded area is ~4% of the modules, so H is comfortably above what the markup costs.
 */
export function buildQrGeometry(value: string): QrGeometry {
  const qr = QRCode.create(value, { errorCorrectionLevel: "H" });
  const modules = qr.modules.size;
  const data = qr.modules.data;
  const extent = modules + QUIET_MODULES * 2;

  // Round the plate to whole modules so its edge lands on a module boundary — a half-module edge
  // leaves a grey fringe that reads as a scan artefact at small sizes.
  const plateStart = QUIET_MODULES + Math.round((modules - modules * LOGO_RATIO * PLATE_RATIO) / 2);
  const plateEnd = QUIET_MODULES + Math.round((modules + modules * LOGO_RATIO * PLATE_RATIO) / 2);
  const plateSnapped = {
    x: plateStart,
    y: plateStart,
    size: plateEnd - plateStart,
    radius: (plateEnd - plateStart) * PLATE_RADIUS_RATIO,
  };

  const logoSize = modules * LOGO_RATIO;
  const logoOrigin = QUIET_MODULES + (modules - logoSize) / 2;
  const logo = { x: logoOrigin, y: logoOrigin, size: logoSize };

  const segments: { x: number; y: number }[] = [];
  const path: string[] = [];
  for (let row = 0; row < modules; row += 1) {
    for (let col = 0; col < modules; col += 1) {
      if (!data[row * modules + col]) continue;
      const x = col + QUIET_MODULES;
      const y = row + QUIET_MODULES;
      // Modules under the plate are dropped rather than painted over: a dark module peeking out
      // from beneath a white edge is the classic "logo sticker" tell, and it fuzzes the boundary.
      // The test is the module's centre against the *rounded* plate, so its corners keep their ink
      // and the white chip reads as rounded rather than as a flat patch.
      if (insideRoundedRect(x + 0.5, y + 0.5, plateSnapped)) continue;
      segments.push({ x, y });
      path.push(`M${x} ${y}h1v1h-1z`);
    }
  }

  return {
    modules,
    extent,
    segments,
    path: path.join(""),
    plate: plateSnapped,
    logo: { x: logo.x, y: logo.y, size: logo.size },
  };
}
