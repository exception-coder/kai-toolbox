export function ReviewFileName({ path }: { path: string }) {
  const slash = path.lastIndexOf('/')
  return <div className="min-w-0 flex-1 py-1" title={path}>
    <p className="truncate font-mono text-sm font-semibold">{path.slice(slash + 1)}</p>
    {slash >= 0 && <p className="truncate font-mono text-xs text-muted-foreground">{path.slice(0, slash)}</p>}
  </div>
}
