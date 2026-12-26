import * as React from "react";
import { cn } from "@/lib/utils";
import { EIGHTY_CHAINS_MARK_PATHS, LIT_PARCEL_COLOR } from "@shared/brandLogo";

export { EIGHTY_CHAINS_MARK_PATHS };

/**
 * The Eighty Chains logo: ONE drawing everywhere. The same paths are in the
 * favicons, the launch images and the share image; shared/brandLogo.ts lists
 * the carriers and tests/unit/installedBrandAssets.test.ts pins them.
 *
 * The land takes currentColor (forest or ink on light grounds, rail ink on the
 * navigation rail). The one lit parcel is always the same lime: it is a logo
 * color, so it does not follow --acr-accent.
 */
function MarkPaths() {
  return (
    <>
      <path d={EIGHTY_CHAINS_MARK_PATHS.land} fill="currentColor" />
      <path d={EIGHTY_CHAINS_MARK_PATHS.parcel} fill={LIT_PARCEL_COLOR} />
    </>
  );
}

/** The mark alone. Decorative: pair it with a name, or use EightyChainsLogo. */
export function EightyChainsMark({ size = 32, ...rest }: { size?: number } & React.SVGAttributes<SVGSVGElement>) {
  return (
    <svg aria-hidden="true" viewBox="0 0 32 32" width={size} height={size} {...rest}>
      <MarkPaths />
    </svg>
  );
}

interface EightyChainsLogoProps extends React.HTMLAttributes<HTMLSpanElement> {
  /**
   * full: mark and name. mark: mark only. auto: mark only on phones, mark and
   * name from the `sm` breakpoint up, for headers that share a row with buttons.
   */
  variant?: "full" | "mark" | "auto";
  /** Height of the mark in px. The full logo is 6.6 times as wide. */
  size?: number;
}

/**
 * The logo, named "Eighty Chains" for assistive technology.
 *
 * The name is the outlined lettering from images/eighty-chains-logo.svg, never
 * live text. It is referenced by URL so neither JavaScript bundle carries the
 * path data; the mark is inline, so it paints with the page.
 */
export function EightyChainsLogo({ variant = "full", size = 32, className, ...rest }: EightyChainsLogoProps) {
  const auto = variant === "auto";
  return (
    <span role="img" aria-label="Eighty Chains" className={cn("inline-flex shrink-0 align-middle", className)} {...rest}>
      {variant !== "full" && <EightyChainsMark size={size} className={auto ? "sm:hidden" : undefined} />}
      {variant !== "mark" && (
        <svg
          aria-hidden="true"
          viewBox="0 0 211 34"
          width={(size * 211) / 32}
          height={(size * 34) / 32}
          className={auto ? "hidden sm:block" : undefined}
        >
          <g transform="translate(0 1)">
            <MarkPaths />
          </g>
          <use href="/images/eighty-chains-logo.svg#name" />
        </svg>
      )}
    </span>
  );
}
