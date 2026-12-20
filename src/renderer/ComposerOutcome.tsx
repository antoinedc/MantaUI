// The line under a lightened composer's box (the one under a routine's report, the one under a page): the outcome of the last send or voice take: a polite status for what worked, an alert for what did not.

export function ComposerOutcome({ error, notice, transcribing, padTop = false }: { error: string | null; notice: string | null; transcribing: boolean; /** The line sits straight under the column's top edge: space above it. */ padTop?: boolean }) {
  return (
    <div className={`min-h-5 ${padTop ? "pt-2 " : ""}text-meta`}>
      {error ? (
        <p role="alert" className="text-danger">
          {error}
        </p>
      ) : (
        <p role="status" className="text-text-faint">
          {transcribing ? "Transcribing the recording…" : (notice ?? "")}
        </p>
      )}
    </div>
  );
}
