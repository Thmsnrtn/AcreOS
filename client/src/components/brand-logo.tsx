import * as React from "react";
import { cn } from "@/lib/utils";
import { BRAND_MARK_PATHS, LIT_PARCEL_ON_LIGHT } from "@shared/brandLogo";

export { BRAND_MARK_PATHS };

/**
 * The RangeMeridian logo: ONE drawing everywhere. The same paths are in the
 * favicons, the launch images and the share image; shared/brandLogo.ts lists
 * the carriers and tests/unit/installedBrandAssets.test.ts pins them.
 *
 * The land takes currentColor (forest or ink on light grounds, rail ink on the
 * navigation rail). The one lit strip takes the colorway's accent: brass,
 * dust-gold or copper, with Fieldstone's brass outside the token scope.
 */
function MarkPaths() {
  return (
    <>
      <path d={BRAND_MARK_PATHS.land} fill="currentColor" />
      <path d={BRAND_MARK_PATHS.parcel} fill={`var(--acr-accent, ${LIT_PARCEL_ON_LIGHT})`} />
    </>
  );
}

/** The mark alone. Decorative: pair it with a name, or use BrandLogo. */
export function BrandMark({ size = 32, ...rest }: { size?: number } & React.SVGAttributes<SVGSVGElement>) {
  return (
    <svg aria-hidden="true" viewBox="0 0 32 32" width={size} height={size} {...rest}>
      <MarkPaths />
    </svg>
  );
}

interface BrandLogoProps extends React.HTMLAttributes<HTMLSpanElement> {
  /**
   * full: mark and name. mark: mark only. auto: mark only on phones, mark and
   * name from the `sm` breakpoint up, for headers that share a row with buttons.
   */
  variant?: "full" | "mark" | "auto";
  /** Height of the mark in px. The full logo is 7 times as wide. */
  size?: number;
}

/**
 * The logo, named "RangeMeridian" for assistive technology.
 *
 * The name is the outlined lettering from images/brand-logo.svg, never
 * live text. It is referenced by URL so neither JavaScript bundle carries the
 * path data; the mark is inline, so it paints with the page.
 */
export function BrandLogo({ variant = "full", size = 32, className, ...rest }: BrandLogoProps) {
  const auto = variant === "auto";
  return (
    <span role="img" aria-label="RangeMeridian" className={cn("inline-flex shrink-0 align-middle", className)} {...rest}>
      {variant !== "full" && <BrandMark size={size} className={auto ? "sm:hidden" : undefined} />}
      {variant !== "mark" && (
        <svg
          aria-hidden="true"
          viewBox="0 0 224 34"
          width={(size * 224) / 32}
          height={(size * 34) / 32}
          className={auto ? "hidden sm:block" : undefined}
        >
          <g transform="translate(0 1)">
            <MarkPaths />
          </g>
          <use href="/images/brand-logo.svg#name" />
        </svg>
      )}
    </span>
  );
}
