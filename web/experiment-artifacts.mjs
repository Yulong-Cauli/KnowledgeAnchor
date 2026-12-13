const FIGURE = /^experiments\/[^/]+\/(?:[^/]+\/)*figures\/[^/]+\.(png|jpe?g|gif|svg|webp|avif|bmp)$/iu;
const REPORT = /^RESULTS(?:[-_].+)?\.md$/iu;
const RESULT_FILE = /\.(?:md|json|(?:jsonl|csv|tsv)(?:\.gz)?|txt|log)$/iu;
const PRIVATE_DIR = /^(?:data|datasets?|checkpoints?)$/iu;

export function experimentArtifactKind(relativePath) {
  const parts = relativePath.split('/');
  if (parts[0] !== 'experiments' || parts.length < 3) return null;
  const name = parts.at(-1);
  const directories = parts.slice(1, -1);
  if (parts.some((part) => !part || part.startsWith('.') || /[. ]$|[\\\x00-\x1f:]/u.test(part))) return null;
  if (directories.some((directory) => PRIVATE_DIR.test(directory))) return null;
  if (FIGURE.test(relativePath)) return 'figure';
  if (REPORT.test(name) || (directories.slice(1).some((directory) => directory.toLowerCase() === 'results') && RESULT_FILE.test(name))) {
    return 'experiment-evidence';
  }
  return null;
}
