"use client";

import { useMemo } from "react";
import { buildQrGeometry } from "@/lib/payment-qr";

/**
 * The Devora payment QR.
 *
 * Two renderers, one geometry (`@/lib/payment-qr`): the on-screen code is SVG so it stays crisp at
 * any DPI and any container width, and the download is a high-resolution PNG drawn from the same
 * module grid (`@/lib/payment-qr-card`). The payload is passed straight through — this component
 * never rewrites it.
 */

const DEVORA_MARK = "/devora-icon-red-nobg.png";
const INK = "#17140d";
const PAPER = "#ffffff";

export { renderBrandedQrCard, type BrandedCardInput } from "@/lib/payment-qr-card";

export function PaymentQr({ value, size = 280, className = "" }: {
  value: string;
  size?: number;
  className?: string;
}) {
  const geo = useMemo(() => {
    if (!value) return null;
    try {
      return buildQrGeometry(value);
    } catch {
      return null; // Caller shows its own "no QR" state; a broken payload must not crash the dialog.
    }
  }, [value]);

  if (!geo) return null;

  return (
    <svg
      viewBox={`0 0 ${geo.extent} ${geo.extent}`}
      width={size}
      height={size}
      className={className ? `payment-qr ${className}` : "payment-qr"}
      role="img"
      aria-label="Payment QR code"
      xmlns="http://www.w3.org/2000/svg"
    >
      {/* Quiet zone is part of the artwork, so it survives being scaled by CSS. */}
      <rect width={geo.extent} height={geo.extent} fill={PAPER} />
      <path d={geo.path} fill={INK} shapeRendering="crispEdges" />
      <rect
        x={geo.plate.x}
        y={geo.plate.y}
        width={geo.plate.size}
        height={geo.plate.size}
        rx={geo.plate.radius}
        ry={geo.plate.radius}
        fill={PAPER}
      />
      <image
        href={DEVORA_MARK}
        x={geo.logo.x}
        y={geo.logo.y}
        width={geo.logo.size}
        height={geo.logo.size}
        preserveAspectRatio="xMidYMid meet"
      />
    </svg>
  );
}
