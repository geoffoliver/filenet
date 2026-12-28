// Files baked into a compiled executable (the exported UI and the Drizzle
// migrations), keyed by repo-relative path such as `out/index.html`, with
// the path Bun serves each one from as the value. Filled in by the entry
// file scripts/generate-binary-entry.ts writes; empty when running from
// source, where the same files are read from the repo.
let assets: ReadonlyMap<string, string> = new Map();

export function setEmbeddedAssets(files: Record<string, string>): void {
  assets = new Map(Object.entries(files));
}

/** The embedded files below `prefix` (e.g. `out/`), keyed without it. */
export function embeddedAssetsUnder(prefix: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const [name, path] of assets) {
    if (name.startsWith(prefix)) found.set(name.slice(prefix.length), path);
  }
  return found;
}
