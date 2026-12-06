/** What a tab shows before its numbers arrive: the error if loading failed, else an empty, quiet canvas. */
export function ReportState({ error }: { error: string }) {
  return (
    <div className="dash">
      {error ? (
        <p className="err s12" role="alert">
          {error}
        </p>
      ) : (
        <p className="none s12" aria-busy="true">
          Loading…
        </p>
      )}
    </div>
  );
}
