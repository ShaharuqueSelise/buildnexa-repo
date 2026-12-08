// The Buildnexa brand, drawn in the app's own theme (Look A): the mark is three leaning slabs that
// build a B, inked in the current text colour with the site-marker orange on the lower arm, so it
// sits on paper and on the ink sidebar alike; the wordmark is Archivo with "nexa" in orange.
// public/favicon.svg is the same mark with the colours written out (no CSS there).
import { cx } from "./ui";

export function BrandMark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <polygon points="2,28 12,22 12,56 2,62" fill="currentColor" opacity=".5" />
      <polygon points="16,18 26,12 26,50 16,56" fill="currentColor" opacity=".78" />
      <polygon points="30,8 40,2 40,44 30,50" fill="currentColor" />
      <polygon points="40,2 60,13 60,25 40,21" fill="currentColor" />
      <polygon points="40,25 62,36 62,49 40,46" fill="hsl(var(--marker))" />
    </svg>
  );
}

export function BrandWord({ className }: { className?: string }) {
  return <span className={cx("m-brand-word", className)}>Build<em>nexa</em></span>;
}
