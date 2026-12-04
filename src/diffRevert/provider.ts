// PyCharm-style diff: "≫" on each change of the left side copies it into your version, and a read-only revision diff
// reopens against your local file so the right side can be edited.
import * as path from 'path';
import {
  CancellationToken, CodeLens, CodeLensProvider, commands, Disposable, EndOfLine, EventEmitter, FileType, languages,
  Range, TabInputText, TabInputTextDiff, TextDocument, Uri, window, workspace, WorkspaceEdit,
} from 'vscode';
import { applyHunk, diffLines, DiffSide, hunkAtLine, isLineHunk, LineHunk, sameHunk, splitLines } from '../services/lineDiff';
import { minimalReplacement } from '../utils/text';
import { log } from '../services/logger';

export const DIFF_REVERT_COMMANDS = {
  revertChange: 'aspycharm.diff.revertChange',
  compareWithLocal: 'aspycharm.diff.compareWithLocal',
} as const;

export const DIFF_REVERT_CONTEXT = {
  canRevert: 'aspycharm.diff.canRevert',
  canCompareWithLocal: 'aspycharm.diff.canCompareWithLocal',
} as const;

export interface DiffPair {
  original: Uri;
  modified: Uri;
}

export interface CompareTarget {
  base: Uri;
  local: Uri;
}

interface ChangeTarget {
  pair: DiffPair;
  hunk: LineHunk;
}

export function isWritable(uri: Uri): boolean {
  return uri.scheme === 'untitled' || workspace.fs.isWritableFileSystem(uri.scheme) === true;
}

const sameUri = (a: Uri, b: Uri): boolean => a.toString() === b.toString();

function diffInputs(): TabInputTextDiff[] {
  const groups = window.tabGroups.all;
  const active = groups.map((g) => g.activeTab?.input);
  const rest = groups.flatMap((g) => g.tabs.map((t) => t.input));
  return [...active, ...rest].filter((input): input is TabInputTextDiff => input instanceof TabInputTextDiff);
}

/** An open diff, with an editable right side, that shows this document on the given side. */
export function findDiffPair(uri: Uri, side: DiffSide): DiffPair | undefined {
  const input = diffInputs().find((d) => isWritable(d.modified) && sameUri(d[side], uri));
  return input && { original: input.original, modified: input.modified };
}

function linesOf(document: TextDocument): string[] {
  return splitLines(document.getText());
}

async function documentsOf(pair: DiffPair): Promise<[TextDocument, TextDocument]> {
  return Promise.all([workspace.openTextDocument(pair.original), workspace.openTextDocument(pair.modified)]);
}

function lensTitle(hunk: LineHunk): { title: string; tooltip: string } {
  if (hunk.modifiedStart === hunk.modifiedEnd) {
    return { title: '≫ Restore', tooltip: 'Put these lines back into your version' };
  }
  if (hunk.originalStart === hunk.originalEnd) {
    return { title: '≫ Remove', tooltip: 'Delete the lines your version added here' };
  }
  return { title: '≫ Revert', tooltip: 'Replace the changed lines of your version with these' };
}

export class DiffRevertCodeLensProvider implements CodeLensProvider, Disposable {
  private readonly changed = new EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;

  refresh(): void {
    this.changed.fire();
  }

  async provideCodeLenses(document: TextDocument, token?: CancellationToken): Promise<CodeLens[]> {
    const pair = findDiffPair(document.uri, 'original');
    if (!pair) {
      return [];
    }
    const modified = await workspace.openTextDocument(pair.modified);
    if (token?.isCancellationRequested) {
      return [];
    }
    const lastLine = Math.max(document.lineCount - 1, 0);
    return diffLines(linesOf(document), linesOf(modified)).map((hunk) => {
      const line = Math.min(hunk.originalStart, lastLine);
      const { title, tooltip } = lensTitle(hunk);
      return new CodeLens(new Range(line, 0, line, 0), {
        title, tooltip, command: DIFF_REVERT_COMMANDS.revertChange, arguments: [pair.original, pair.modified, hunk],
      });
    });
  }

  dispose(): void {
    this.changed.dispose();
  }
}

async function changeAtCursor(): Promise<ChangeTarget | undefined> {
  const editor = window.activeTextEditor;
  if (!editor) {
    return undefined;
  }
  const uri = editor.document.uri;
  const side: DiffSide = findDiffPair(uri, 'modified') ? 'modified' : 'original';
  const pair = findDiffPair(uri, side);
  if (!pair) {
    return undefined;
  }
  const [original, modified] = await documentsOf(pair);
  const hunk = hunkAtLine(diffLines(linesOf(original), linesOf(modified)), side, editor.selection.active.line);
  return hunk && { pair, hunk };
}

/** Copies one change of the left side into the right side (the lens passes it; without arguments, the change at the cursor). */
export async function revertChange(original?: unknown, modified?: unknown, hunk?: unknown): Promise<boolean> {
  const target: ChangeTarget | undefined = original instanceof Uri && modified instanceof Uri && isLineHunk(hunk)
    ? { pair: { original, modified }, hunk }
    : await changeAtCursor();
  if (!target) {
    window.showInformationMessage('Put the cursor on a changed line of a diff whose right side you can edit.');
    return false;
  }
  if (!isWritable(target.pair.modified)) {
    window.showInformationMessage('The right side of this diff is read-only. Use "Compare with Your Version" first.');
    return false;
  }
  const [originalDoc, modifiedDoc] = await documentsOf(target.pair);
  const originalLines = linesOf(originalDoc);
  const modifiedLines = linesOf(modifiedDoc);
  const current = diffLines(originalLines, modifiedLines).find((h) => sameHunk(h, target.hunk));
  if (!current) {
    window.showInformationMessage('This change is no longer there: the file changed since.');
    return false;
  }
  const oldText = modifiedDoc.getText();
  const eol = modifiedDoc.eol === EndOfLine.CRLF ? '\r\n' : '\n';
  const replacement = minimalReplacement(oldText, applyHunk(originalLines, modifiedLines, current).join(eol));
  const edit = new WorkspaceEdit();
  edit.replace(
    modifiedDoc.uri,
    new Range(modifiedDoc.positionAt(replacement.start), modifiedDoc.positionAt(replacement.end)),
    replacement.text
  );
  return workspace.applyEdit(edit);
}

function pathFromQuery(query: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(query);
    const value = (parsed as { path?: unknown } | null)?.path;
    return typeof value === 'string' && value ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The file on disk a revision URI stands for: git's query names it, other providers keep its path. */
export async function localFileOf(uri: Uri): Promise<Uri | undefined> {
  if (uri.scheme === 'file') {
    return uri;
  }
  const fromQuery = pathFromQuery(uri.query);
  const candidate = fromQuery ? Uri.file(fromQuery) : uri.with({ scheme: 'file', authority: '', query: '', fragment: '' });
  try {
    const stat = await workspace.fs.stat(candidate);
    return stat.type & FileType.File ? candidate : undefined;
  } catch {
    return undefined;
  }
}

/** For a read-only revision (a diff of commits, or one file at a revision): that revision and your local file. */
export async function compareTargetOf(input: unknown): Promise<CompareTarget | undefined> {
  if (input instanceof TabInputTextDiff) {
    if (isWritable(input.modified)) {
      return undefined;
    }
    const local = (await localFileOf(input.modified)) ?? (await localFileOf(input.original));
    if (!local) {
      return undefined;
    }
    const base = sameUri(input.original, local) ? input.modified : input.original;
    return { base, local };
  }
  if (input instanceof TabInputText && !isWritable(input.uri)) {
    const local = await localFileOf(input.uri);
    return local && { base: input.uri, local };
  }
  return undefined;
}

function refOf(uri: Uri): string | undefined {
  try {
    const ref = (JSON.parse(uri.query) as { ref?: unknown } | null)?.ref;
    return typeof ref === 'string' && ref ? ref : undefined;
  } catch {
    return undefined;
  }
}

export function compareTitle(target: CompareTarget): string {
  const ref = refOf(target.base);
  const label = ref ? (/^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 8) : ref) : target.base.scheme;
  return `${path.basename(target.local.fsPath)} (${label}) ↔ Your version`;
}

export async function compareWithLocal(): Promise<boolean> {
  const target = await compareTargetOf(window.tabGroups.activeTabGroup.activeTab?.input);
  if (!target) {
    window.showInformationMessage('Open a read-only revision of a file (for example a commit\'s diff) whose file is still on disk.');
    return false;
  }
  await commands.executeCommand('vscode.diff', target.base, target.local, compareTitle(target), { preview: false });
  return true;
}

export function registerDiffRevert(): Disposable {
  const lenses = new DiffRevertCodeLensProvider();
  let generation = 0;
  const updateContext = async (): Promise<void> => {
    const current = ++generation;
    const input = window.tabGroups.activeTabGroup.activeTab?.input;
    const canRevert = input instanceof TabInputTextDiff && isWritable(input.modified);
    const canCompare = (await compareTargetOf(input)) !== undefined;
    if (current === generation) {
      await commands.executeCommand('setContext', DIFF_REVERT_CONTEXT.canRevert, canRevert);
      await commands.executeCommand('setContext', DIFF_REVERT_CONTEXT.canCompareWithLocal, canCompare);
    }
  };
  const onTabsChanged = (): void => {
    lenses.refresh();
    updateContext().catch((e) => log('diffRevert: updating the context keys failed', e));
  };
  onTabsChanged();
  return Disposable.from(
    lenses,
    languages.registerCodeLensProvider('*', lenses),
    commands.registerCommand(DIFF_REVERT_COMMANDS.revertChange, revertChange),
    commands.registerCommand(DIFF_REVERT_COMMANDS.compareWithLocal, compareWithLocal),
    window.tabGroups.onDidChangeTabs(onTabsChanged),
    window.tabGroups.onDidChangeTabGroups(onTabsChanged),
    workspace.onDidChangeTextDocument((e) => {
      if (diffInputs().some((d) => sameUri(d.modified, e.document.uri) || sameUri(d.original, e.document.uri))) {
        lenses.refresh();
      }
    }),
  );
}
