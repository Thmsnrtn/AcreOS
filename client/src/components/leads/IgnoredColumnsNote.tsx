/** Names the columns of an imported lead file that no lead field took. Nothing when every column landed. */
export function IgnoredColumnsNote({ columns }: { columns?: string[] }) {
  if (!columns || columns.length === 0) return null;
  return (
    <p className="text-sm text-muted-foreground" role="status" data-testid="text-ignored-columns">
      Columns not imported, because no lead field matches: {columns.join(", ")}.
    </p>
  );
}
