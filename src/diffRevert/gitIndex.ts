import * as path from 'path';
import { checkRef, exec, execBytes, getGitRepository } from '../gitBlame/git';
import { applyHunkToText, diffLines, LineHunk, sameHunk, splitLines } from '../services/lineDiff';

export interface GitRevision {
  file: string;
  ref: string;
}

/** The file and ref of a git extension URI (query {"path", "ref"}); the index is ref "". */
export function parseGitQuery(query: string): GitRevision | undefined {
  try {
    const parsed = JSON.parse(query) as { path?: unknown; ref?: unknown } | null;
    return typeof parsed?.path === 'string' && parsed.path && typeof parsed.ref === 'string'
      ? { file: parsed.path, ref: parsed.ref }
      : undefined;
  } catch {
    return undefined;
  }
}

interface IndexEntry {
  root: string;
  folder: string;
  repositoryPath: string;
  mode: string;
}

/**
 * The staged entry of a file. Git is run in the file's folder and names the path itself (--full-name): a path worked out
 * here from the repository root breaks when Windows gives one in short 8.3 form (C:\Users\CATALI~1) or via a junction.
 */
async function indexEntry(file: string): Promise<IndexEntry> {
  const root = await getGitRepository(file);
  if (!root) {
    throw new Error(`${file} is not in a git repository.`);
  }
  const folder = path.dirname(file);
  const listed = await exec(folder, ['ls-files', '--stage', '-z', '--full-name', '--', path.basename(file)]);
  const entries = listed.split('\0').filter((e) => e);
  const match = entries.length === 1 ? /^(100644|100755) [0-9a-f]+ 0\t([\s\S]+)$/.exec(entries[0]) : null;
  if (!match) {
    throw new Error(`${path.basename(file)} has no single staged version to change (not staged, a conflict, or not a regular file).`);
  }
  return { root, folder, repositoryPath: match[2], mode: match[1] };
}

/** A blob's bytes as a string of one character per byte, so writing it back gives the same bytes. */
async function readBlob(workDir: string, spec: string): Promise<string> {
  return (await execBytes(workDir, ['cat-file', 'blob', spec])).toString('latin1');
}

/** "<ref>:./<path>", relative to the staged file's folder (git resolves it), for the revision's own path. */
function revisionSpec(entry: IndexEntry, revision: GitRevision): string {
  const relative = path.relative(entry.folder, revision.file).split(path.sep).join('/');
  return `${checkRef(revision.ref)}:./${relative}`;
}

/**
 * Puts one change of `original` (a revision, normally HEAD; its own path, for a staged rename) back into the index:
 * unstages that block only. The working file is not touched. Returns false when the staged text no longer has this change.
 */
export async function unstageHunk(original: GitRevision, indexFile: string, hunk: LineHunk): Promise<boolean> {
  const entry = await indexEntry(indexFile);
  const [base, staged] = await Promise.all([
    readBlob(entry.folder, revisionSpec(entry, original)),
    readBlob(entry.root, `:${entry.repositoryPath}`),
  ]);
  if (!diffLines(splitLines(base), splitLines(staged)).some((h) => sameHunk(h, hunk))) {
    return false;
  }
  const content = Buffer.from(applyHunkToText(base, staged, hunk), 'latin1');
  const blob = (await execBytes(entry.root, ['hash-object', '-w', '--stdin'], content)).toString('utf8').trim();
  await exec(entry.root, ['update-index', '-z', '--index-info'], `${entry.mode} ${blob}\t${entry.repositoryPath}\0`);
  return true;
}
