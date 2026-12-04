export interface LineHunk {
  originalStart: number;
  originalEnd: number;
  modifiedStart: number;
  modifiedEnd: number;
}

export type DiffSide = 'original' | 'modified';

const MAX_EDIT_DISTANCE = 2000;

export function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

export function diffLines(original: readonly string[], modified: readonly string[]): LineHunk[] {
  let start = 0;
  while (start < original.length && start < modified.length && original[start] === modified[start]) {
    start++;
  }
  let originalEnd = original.length;
  let modifiedEnd = modified.length;
  while (originalEnd > start && modifiedEnd > start && original[originalEnd - 1] === modified[modifiedEnd - 1]) {
    originalEnd--;
    modifiedEnd--;
  }
  if (start === originalEnd && start === modifiedEnd) {
    return [];
  }
  const matches = myersMatches(original, modified, start, originalEnd, start, modifiedEnd);
  if (!matches) {
    return [{ originalStart: start, originalEnd, modifiedStart: start, modifiedEnd }];
  }
  const hunks: LineHunk[] = [];
  let i = start;
  let j = start;
  for (const [x, y] of matches) {
    if (x > i || y > j) {
      hunks.push({ originalStart: i, originalEnd: x, modifiedStart: j, modifiedEnd: y });
    }
    i = x + 1;
    j = y + 1;
  }
  if (i < originalEnd || j < modifiedEnd) {
    hunks.push({ originalStart: i, originalEnd, modifiedStart: j, modifiedEnd });
  }
  return hunks;
}

function myersMatches(
  a: readonly string[], b: readonly string[], aStart: number, aEnd: number, bStart: number, bEnd: number
): Array<[number, number]> | undefined {
  const n = aEnd - aStart;
  const m = bEnd - bStart;
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let done = false;
  for (let d = 0; d <= max && !done; d++) {
    if (d > MAX_EDIT_DISTANCE) {
      return undefined;
    }
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[aStart + x] === b[bStart + y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        done = true;
        break;
      }
    }
  }
  const matches: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const before = trace[d];
    const at = (k: number): number => before[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      matches.push([aStart + x, bStart + y]);
    }
    x = prevX;
    y = prevY;
  }
  return matches.reverse();
}

/** The modified lines with one hunk taken back from the original. */
export function applyHunk(original: readonly string[], modified: readonly string[], hunk: LineHunk): string[] {
  return [
    ...modified.slice(0, hunk.modifiedStart),
    ...original.slice(hunk.originalStart, hunk.originalEnd),
    ...modified.slice(hunk.modifiedEnd),
  ];
}

interface TextLine {
  text: string;
  separator: string;
}

function splitKeepingSeparators(text: string): TextLine[] {
  const parts = text.split(/(\r\n|\r|\n)/);
  const lines: TextLine[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    lines.push({ text: parts[i], separator: parts[i + 1] ?? '' });
  }
  return lines;
}

/** Like applyHunk, on whole texts: every line keeps its own line ending, so nothing else in the text changes. */
export function applyHunkToText(original: string, modified: string, hunk: LineHunk): string {
  const originalLines = splitKeepingSeparators(original);
  const modifiedLines = splitKeepingSeparators(modified);
  const fallback = [...modifiedLines, ...originalLines].find((l) => l.separator)?.separator ?? '\n';
  const lines = [
    ...modifiedLines.slice(0, hunk.modifiedStart),
    ...originalLines.slice(hunk.originalStart, hunk.originalEnd),
    ...modifiedLines.slice(hunk.modifiedEnd),
  ];
  return lines.map((l, i) => l.text + (l.separator || (i < lines.length - 1 ? fallback : ''))).join('');
}

/** The hunk on a line of one side; an empty range (lines only on the other side) also owns the line just above it. */
export function hunkAtLine(hunks: readonly LineHunk[], side: DiffSide, line: number): LineHunk | undefined {
  const range = (h: LineHunk): [number, number] =>
    side === 'original' ? [h.originalStart, h.originalEnd] : [h.modifiedStart, h.modifiedEnd];
  return hunks.find((h) => {
    const [start, end] = range(h);
    return start === end ? line === start || line === start - 1 : line >= start && line < end;
  });
}

export function sameHunk(a: LineHunk, b: LineHunk): boolean {
  return a.originalStart === b.originalStart && a.originalEnd === b.originalEnd
    && a.modifiedStart === b.modifiedStart && a.modifiedEnd === b.modifiedEnd;
}

export function isLineHunk(value: unknown): value is LineHunk {
  const h = value as Partial<LineHunk> | undefined;
  return typeof h === 'object' && h !== null
    && [h.originalStart, h.originalEnd, h.modifiedStart, h.modifiedEnd].every((n) => Number.isInteger(n) && (n as number) >= 0);
}
