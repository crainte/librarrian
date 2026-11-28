/**
 * The Librarrian mark: three book spines on a shelf, one leaning. The same drawing as public/favicon.svg,
 * so the tab icon and the sidebar always match.
 */
export default function Logo({ size = 22, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className={className} role="img" aria-label="Librarrian">
      <rect width="32" height="32" rx="7" className="fill-accent" />
      <g className="fill-surface">
        <rect x="6.5" y="9" width="5" height="16" rx="1" />
        <rect x="13.5" y="7" width="5" height="18" rx="1" />
        <rect x="20" y="10" width="5" height="15" rx="1" transform="rotate(14 22.5 25)" />
        <rect x="4.5" y="25.5" width="23" height="2" rx="1" />
      </g>
    </svg>
  );
}
