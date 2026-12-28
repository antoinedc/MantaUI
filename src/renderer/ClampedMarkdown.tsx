// The pieces of a text clamped to a few lines (see FoldedMessage).

/** The fade over the cut end of a clamped text. */
export const CLAMP_FADE = {
  maskImage: "linear-gradient(to bottom, black 55%, transparent)",
  WebkitMaskImage: "linear-gradient(to bottom, black 55%, transparent)",
} as const;

/** The "Show more" / "Show less" button under a clamped text. */
export function ClampToggle({ expanded, onClick, testId }: { expanded: boolean; onClick: () => void; testId: string }) {
  return (
    <button type="button" onClick={onClick} className="mt-1 text-meta text-accent-tx hover:underline" aria-expanded={expanded} data-testid={testId}>
      {expanded ? "Show less" : "Show more"}
    </button>
  );
}
