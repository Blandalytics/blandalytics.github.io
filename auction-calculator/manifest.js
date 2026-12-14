// Versioned URLs for the projection files in the bucket. Whoever uploads them runs
// tools/auction_calculator/manifest.py afterwards. It hashes the files now in the bucket and
// writes projections/manifest.json ({built, files: {name: version}}).
// A listed file is fetched as <name>?v=<version>. That URL holds one version of the file, so
// no edge or browser copy of it can be stale, and a new upload shows on the next page load
// instead of after the edge's ~2 h TTL. A file the manifest doesn't list, or a base without a
// manifest (a ?data= folder), uses the bare URL as before.

const manifests = new Map();   // base URL -> Promise of {name: version}

// The manifest is read under a URL that changes each minute, so the edge copy is at most a
// minute old.
export function versions(base) {
  if (!manifests.has(base)) {
    manifests.set(base, (async () => {
      try {
        const r = await fetch(`${base}manifest.json?t=${Math.floor(Date.now() / 60000)}`, { cache: "no-store" });
        if (!r.ok) return {};
        const m = await r.json();
        return m && m.files && typeof m.files === "object" ? m.files : {};
      } catch {
        return {};
      }
    })());
  }
  return manifests.get(base);
}

// fetch() for one file: the versioned URL when the manifest lists the file, else the bare URL
// with the caller's cache mode.
export async function fetchFile(base, file, cache) {
  const v = (await versions(base))[file];
  return v ? fetch(`${base}${file}?v=${encodeURIComponent(v)}`, { cache: "default" }) : fetch(base + file, { cache });
}
