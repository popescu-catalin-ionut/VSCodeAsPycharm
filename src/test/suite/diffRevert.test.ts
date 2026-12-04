import * as assert from 'assert';
import * as child_process from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  commands, extensions, Position, Selection, TabInputTextDiff, TextDocument, Uri, window, workspace, WorkspaceEdit,
} from 'vscode';
import {
  applyHunk, applyHunkToText, diffLines, hunkAtLine, isLineHunk, LineHunk, splitLines,
} from '../../services/lineDiff';
import { parseGitQuery } from '../../diffRevert/gitIndex';
import { minimalReplacement } from '../../utils/text';
import {
  compareTargetOf, compareTitle, DIFF_REVERT_COMMANDS, DiffRevertCodeLensProvider, localFileOf, revertKindOf,
} from '../../diffRevert/provider';

const hunk = (originalStart: number, originalEnd: number, modifiedStart: number, modifiedEnd: number): LineHunk =>
  ({ originalStart, originalEnd, modifiedStart, modifiedEnd });

/** Reverting every change, last first, must give the original back. */
function revertAll(original: string[], modified: string[]): string[] {
  return diffLines(original, modified).reverse().reduce((lines, h) => applyHunk(original, lines, h), modified);
}

function random(seed: number): () => number {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
}

function mutate(lines: string[], next: () => number): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const r = next();
    if (r < 0.1) {
      continue;
    }
    if (r < 0.2) {
      out.push(`changed ${line}`);
    } else {
      out.push(line);
    }
    if (next() < 0.1) {
      out.push(`added ${Math.floor(next() * 5)}`);
    }
  }
  return out;
}

suite('Diff revert: finding the changes between two versions', () => {
  test('identical text has no changes', () => {
    assert.deepStrictEqual(diffLines(['a', 'b'], ['a', 'b']), []);
    assert.deepStrictEqual(diffLines([], []), []);
  });

  test('a changed line, added lines and removed lines are each one change', () => {
    assert.deepStrictEqual(diffLines(['a', 'b', 'c'], ['a', 'B', 'c']), [hunk(1, 2, 1, 2)]);
    assert.deepStrictEqual(diffLines(['a', 'c'], ['a', 'b1', 'b2', 'c']), [hunk(1, 1, 1, 3)]);
    assert.deepStrictEqual(diffLines(['a', 'b', 'c'], ['a', 'c']), [hunk(1, 2, 1, 1)]);
  });

  test('changes far apart stay separate, as PyCharm shows them', () => {
    const original = ['class Dog:', '    sound = "WOOF!"', '', 'class Cat:', '    sound = "MEOW!"'];
    const modified = ['class Dog:', '    sound = "WOOF!" # loud', '', 'class Cat:', '    sound = "MURR!"'];
    assert.deepStrictEqual(diffLines(original, modified), [hunk(1, 2, 1, 2), hunk(4, 5, 4, 5)]);
  });

  test('an empty side: everything was added, or everything was removed', () => {
    assert.deepStrictEqual(diffLines([], ['x', 'y']), [hunk(0, 0, 0, 2)]);
    assert.deepStrictEqual(diffLines(['x', 'y'], []), [hunk(0, 2, 0, 0)]);
    assert.deepStrictEqual(revertAll(['x', 'y'], []), ['x', 'y']);
    assert.deepStrictEqual(revertAll([], ['x', 'y']), []);
  });

  test('reverting every change gives the original back (random edits)', () => {
    const next = random(42);
    for (let round = 0; round < 200; round++) {
      const original = Array.from({ length: Math.floor(next() * 40) }, (_, i) => `line ${i % 7}`);
      const modified = mutate(original, next);
      assert.deepStrictEqual(revertAll(original, modified), original, `round ${round}`);
    }
  });

  test('reverting one change leaves the other changes alone', () => {
    const original = ['a', 'b', 'c', 'd', 'e'];
    const modified = ['a', 'B', 'c', 'D', 'e'];
    const [first, second] = diffLines(original, modified);
    assert.deepStrictEqual(applyHunk(original, modified, first), ['a', 'b', 'c', 'D', 'e']);
    assert.deepStrictEqual(applyHunk(original, modified, second), ['a', 'B', 'c', 'd', 'e']);
  });

  test('a big file with a few changes is fast, and a completely rewritten one is one change', () => {
    const big = Array.from({ length: 50000 }, (_, i) => `line ${i}`);
    const edited = [...big];
    edited[10] = 'x';
    edited.splice(30000, 2);
    const started = Date.now();
    assert.strictEqual(diffLines(big, edited).length, 2);
    assert.ok(Date.now() - started < 2000);
    const rewritten = big.slice(0, 5000).map((l) => `${l}!`);
    const changes = diffLines(big.slice(0, 5000), rewritten);
    assert.deepStrictEqual(changes, [hunk(0, 5000, 0, 5000)]);
  });

  test('lines split on every line ending, and a final newline is a last empty line (as VS Code counts lines)', () => {
    assert.deepStrictEqual(splitLines('a\r\nb\nc\rd'), ['a', 'b', 'c', 'd']);
    assert.deepStrictEqual(splitLines('a\n'), ['a', '']);
    assert.deepStrictEqual(diffLines(splitLines('a\r\nb\r\n'), splitLines('a\nb\n')), []);
  });

  test('the change at a line: inside its lines, or next to the gap where lines exist only on the other side', () => {
    const hunks = [hunk(1, 3, 1, 2), hunk(5, 5, 4, 6), hunk(8, 9, 8, 8)];
    assert.deepStrictEqual(hunkAtLine(hunks, 'original', 2), hunks[0]);
    assert.strictEqual(hunkAtLine(hunks, 'original', 3), undefined);
    assert.deepStrictEqual(hunkAtLine(hunks, 'modified', 5), hunks[1]);
    assert.deepStrictEqual(hunkAtLine(hunks, 'original', 4), hunks[1]);
    assert.deepStrictEqual(hunkAtLine(hunks, 'original', 5), hunks[1]);
    assert.deepStrictEqual(hunkAtLine(hunks, 'modified', 7), hunks[2]);
    assert.strictEqual(hunkAtLine(hunks, 'modified', 0), undefined);
  });

  test('only a real change is accepted as a command argument (a context menu passes a URI instead)', () => {
    assert.ok(isLineHunk(hunk(0, 1, 0, 1)));
    assert.ok(!isLineHunk(Uri.file('/x')));
    assert.ok(!isLineHunk({ groupId: 0 }));
    assert.ok(!isLineHunk(undefined));
    assert.ok(!isLineHunk({ originalStart: -1, originalEnd: 0, modifiedStart: 0, modifiedEnd: 0 }));
    assert.ok(!isLineHunk({ originalStart: 0.5, originalEnd: 1, modifiedStart: 0, modifiedEnd: 0 }));
  });
});

suite('Diff revert: the smallest edit', () => {
  const apply = (oldText: string, newText: string): string => {
    const r = minimalReplacement(oldText, newText);
    return oldText.slice(0, r.start) + r.text + oldText.slice(r.end);
  };

  test('only the differing middle is replaced', () => {
    assert.deepStrictEqual(minimalReplacement('a\nB\nc\n', 'a\nb\nc\n'), { start: 2, end: 3, text: 'b' });
    assert.deepStrictEqual(minimalReplacement('same', 'same'), { start: 4, end: 4, text: '' });
  });

  test('insertions, deletions and repeated characters still give the new text', () => {
    for (const [a, b] of [['', 'x'], ['x', ''], ['aaa', 'aaaa'], ['abab', 'ab'], ['a\r\nb', 'a\r\nc\r\nb'], ['xyz', 'zyx']]) {
      assert.strictEqual(apply(a, b), b, `${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
    }
  });
});

const REVISION_SCHEME = 'aspycharm-test-rev';
const SHA = '1234567890abcdef1234567890abcdef12345678';

suite('Diff revert: in a real diff editor', function () {
  this.timeout(20000);
  let dir: string;
  let revisions: Map<string, string>;
  let provider: { dispose(): void };

  const write = (name: string, text: string): Uri => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    return Uri.file(file);
  };
  const revisionUri = (local: Uri, ref: string, text: string): Uri => {
    const uri = Uri.from({ scheme: REVISION_SCHEME, path: local.path, query: JSON.stringify({ path: local.fsPath, ref }) });
    revisions.set(uri.toString(), text);
    return uri;
  };
  const open = async (uri: Uri): Promise<TextDocument> => workspace.openTextDocument(uri);
  const lensesOf = async (uri: Uri) => new DiffRevertCodeLensProvider().provideCodeLenses(await open(uri));

  suiteSetup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aspycharm-diff-'));
    revisions = new Map();
    provider = workspace.registerTextDocumentContentProvider(REVISION_SCHEME, {
      provideTextDocumentContent: (uri) => revisions.get(uri.toString()) ?? '',
    });
  });

  teardown(async () => {
    for (const doc of workspace.textDocuments.filter((d) => d.isDirty)) {
      await doc.save();
    }
    await commands.executeCommand('workbench.action.closeAllEditors');
  });

  suiteTeardown(() => {
    provider.dispose();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* temp */ }
  });

  test('VS Code shows CodeLens in diff editors by default, so the "≫" lenses are visible', () => {
    const inspected = workspace.getConfiguration('diffEditor').inspect<boolean>('codeLens');
    assert.strictEqual(inspected?.defaultValue, true);
    const defaults = extensions.getExtension('catalinpop.aspycharm')!.packageJSON.contributes.configurationDefaults;
    assert.strictEqual(defaults['diffEditor.codeLens'], true);
  });

  test('each change gets a lens on the left side, and clicking one copies it into your version', async () => {
    const old = write('old.py', 'class Dog:\n    sound = "WOOF!"\n\nclass Cat:\n    sound = "MEOW!"\n');
    const mine = write('mine.py', 'class Dog:\n    sound = "WOOF!" # loud\n\nclass Cat:\n    sound = "MURR!"\n');
    await commands.executeCommand('vscode.diff', old, mine, 'test');
    const lenses = await lensesOf(old);
    assert.deepStrictEqual(lenses.map((l) => [l.range.start.line, l.command?.title]), [[1, '≫ Revert'], [4, '≫ Revert']]);
    const args = lenses[1].command!.arguments!;
    assert.strictEqual(await commands.executeCommand(DIFF_REVERT_COMMANDS.revertChange, ...args), true);
    assert.strictEqual((await open(mine)).getText(), 'class Dog:\n    sound = "WOOF!" # loud\n\nclass Cat:\n    sound = "MEOW!"\n');
    assert.strictEqual((await lensesOf(old)).length, 1);
  });

  test('restoring deleted lines and removing added lines', async () => {
    const old = write('old2.txt', 'a\nb\nc\n');
    const mine = write('mine2.txt', 'a\nc\nnew\n');
    await commands.executeCommand('vscode.diff', old, mine, 'test');
    const lenses = await lensesOf(old);
    assert.deepStrictEqual(lenses.map((l) => l.command?.title), ['≫ Restore', '≫ Remove']);
    await commands.executeCommand(DIFF_REVERT_COMMANDS.revertChange, ...lenses[1].command!.arguments!);
    await commands.executeCommand(DIFF_REVERT_COMMANDS.revertChange, ...lenses[0].command!.arguments!);
    assert.strictEqual((await open(mine)).getText(), 'a\nb\nc\n');
  });

  test('a lens clicked after the file changed reverts nothing (bug guard: it would replace the wrong lines)', async () => {
    const old = write('old3.txt', 'a\nb\nc\n');
    const mine = write('mine3.txt', 'a\nB\nc\n');
    await commands.executeCommand('vscode.diff', old, mine, 'test');
    const [lens] = await lensesOf(old);
    const doc = await open(mine);
    const edit = new WorkspaceEdit();
    edit.insert(mine, new Position(0, 0), 'top\n');
    await workspace.applyEdit(edit);
    assert.strictEqual(await commands.executeCommand(DIFF_REVERT_COMMANDS.revertChange, ...lens.command!.arguments!), false);
    assert.strictEqual(doc.getText(), 'top\na\nB\nc\n');
  });

  test('right-click "Revert Change" takes the change under the cursor, and keeps Windows line endings', async () => {
    const old = write('old4.txt', 'one\r\ntwo\r\nthree\r\nfour\r\n');
    const mine = write('mine4.txt', 'one\r\nTWO\r\nthree\r\nFOUR\r\n');
    await commands.executeCommand('vscode.diff', old, mine, 'test');
    const editor = window.activeTextEditor!;
    assert.strictEqual(editor.document.uri.toString(), mine.toString());
    editor.selection = new Selection(3, 1, 3, 1);
    assert.strictEqual(await commands.executeCommand(DIFF_REVERT_COMMANDS.revertChange, mine, { groupId: 0 }), true);
    assert.strictEqual(editor.document.getText(), 'one\r\nTWO\r\nthree\r\nfour\r\n');
  });

  test('outside a diff, Revert Change does nothing', async () => {
    const doc = await open(write('plain.txt', 'x\n'));
    await window.showTextDocument(doc);
    assert.strictEqual(await commands.executeCommand(DIFF_REVERT_COMMANDS.revertChange), false);
    assert.strictEqual(doc.getText(), 'x\n');
  });

  test('a diff of two commits is read-only: no lenses, and "Compare with Your Version" opens the old one against your file', async () => {
    const mine = write('app.py', 'print("mine")\n');
    const before = revisionUri(mine, `${SHA}~1`, 'print("old")\n');
    const after = revisionUri(mine, SHA, 'print("new")\n');
    await commands.executeCommand('vscode.diff', before, after, 'commit');
    assert.deepStrictEqual(await lensesOf(before), []);
    const target = await compareTargetOf(window.tabGroups.activeTabGroup.activeTab?.input);
    assert.strictEqual(target?.base.toString(), before.toString());
    assert.strictEqual(target?.local.fsPath, mine.fsPath);
    assert.strictEqual(await commands.executeCommand(DIFF_REVERT_COMMANDS.compareWithLocal), true);
    const input = window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(input instanceof TabInputTextDiff);
    assert.strictEqual(input.original.toString(), before.toString());
    assert.strictEqual(input.modified.fsPath, mine.fsPath);
    assert.strictEqual(compareTitle(target!), `app.py (${SHA}~1) ↔ Your version`);
    const [lens] = await lensesOf(before);
    await commands.executeCommand(DIFF_REVERT_COMMANDS.revertChange, ...lens.command!.arguments!);
    assert.strictEqual((await open(mine)).getText(), 'print("old")\n');
  });

  test('a diff whose right side is already your file offers no "Compare with Your Version"', async () => {
    const mine = write('b.py', 'x\n');
    await commands.executeCommand('vscode.diff', revisionUri(mine, SHA, 'y\n'), mine, 'working tree');
    assert.strictEqual(await compareTargetOf(window.tabGroups.activeTabGroup.activeTab?.input), undefined);
  });

  test('your local file is found from git\'s query or the path, and only if it exists', async () => {
    const mine = write('c.py', 'x\n');
    assert.strictEqual((await localFileOf(mine))?.toString(), mine.toString());
    assert.strictEqual((await localFileOf(revisionUri(mine, SHA, '')))?.fsPath, mine.fsPath);
    assert.strictEqual((await localFileOf(mine.with({ scheme: 'gitlens', query: `{"ref":"${SHA}"}` })))?.fsPath, mine.fsPath);
    assert.strictEqual(await localFileOf(Uri.parse(`compare-folders-readonly://1-1/c.py`)), undefined);
    assert.strictEqual(await localFileOf(revisionUri(Uri.file(path.join(dir, 'gone.py')), SHA, '')), undefined);
    assert.strictEqual(await localFileOf(Uri.from({ scheme: REVISION_SCHEME, path: '/x', query: 'not json' })), undefined);
  });

  test('a commit id in the title is shortened to 8 characters', () => {
    const local = Uri.file(path.join(os.tmpdir(), 'x.py'));
    const base = Uri.from({ scheme: 'git', path: local.path, query: JSON.stringify({ path: local.fsPath, ref: SHA }) });
    assert.strictEqual(compareTitle({ base, local }), 'x.py (12345678) ↔ Your version');
    assert.strictEqual(compareTitle({ base: base.with({ query: '' }), local }), 'x.py (git) ↔ Your version');
  });
});

suite('Diff revert: a staged diff from Source Control (HEAD ↔ Index)', function () {
  this.timeout(30000);
  let repo: string;

  const git = (...args: string[]): string =>
    child_process.execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo })
      .toString('latin1');
  const gitUri = (file: string, ref: string): Uri => {
    const local = Uri.file(path.join(repo, file));
    return local.with({ scheme: 'git', query: JSON.stringify({ path: local.fsPath, ref }) });
  };
  const stagedHunks = (headFile: string, file: string): LineHunk[] =>
    diffLines(splitLines(git('cat-file', 'blob', `HEAD:${headFile}`)), splitLines(git('cat-file', 'blob', `:${file}`)));
  const unstage = (headFile: string, file: string, change: LineHunk): Thenable<unknown> =>
    commands.executeCommand(DIFF_REVERT_COMMANDS.revertChange, gitUri(headFile, 'HEAD'), gitUri(file, ''), change);

  setup(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'aspycharm-index-'));
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
  });

  teardown(() => {
    try { fs.rmSync(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* temp */ }
  });

  test('which diffs ≫ can change: your file, or the index of a staged diff; never two commits', () => {
    const head = gitUri('a.py', 'HEAD');
    assert.strictEqual(revertKindOf({ original: head, modified: gitUri('a.py', '') }), 'index');
    assert.strictEqual(revertKindOf({ original: head, modified: Uri.file(path.join(repo, 'a.py')) }), 'file');
    assert.strictEqual(revertKindOf({ original: gitUri('a.py', `${SHA}~1`), modified: gitUri('a.py', SHA) }), undefined);
    assert.strictEqual(revertKindOf({ original: gitUri('a.py', '~'), modified: gitUri('a.py', '') }), undefined);
    assert.strictEqual(revertKindOf({ original: head.with({ query: 'x' }), modified: gitUri('a.py', '') }), undefined);
  });

  test('git URIs name the file and the ref (the index is "")', () => {
    assert.deepStrictEqual(parseGitQuery(JSON.stringify({ path: 'C:\\r\\a.py', ref: '' })), { file: 'C:\\r\\a.py', ref: '' });
    assert.strictEqual(parseGitQuery('{"ref":"HEAD"}'), undefined);
    assert.strictEqual(parseGitQuery('{"path":"x","ref":3}'), undefined);
    assert.strictEqual(parseGitQuery('nope'), undefined);
  });

  test('≫ Unstage puts that block of HEAD back into the index; the other block and your file stay as they are', async () => {
    const file = path.join(repo, 'f.txt');
    fs.writeFileSync(file, 'one\r\ntwo\nthree\nfour\n');
    git('add', 'f.txt');
    git('commit', '-q', '-m', 'first');
    fs.writeFileSync(file, 'one\r\nTWO\nthree\nFOUR\n');
    git('add', 'f.txt');
    fs.writeFileSync(file, 'one\r\nTWO\nthree\nFOUR\nnot staged\n');
    const [first] = stagedHunks('f.txt', 'f.txt');
    assert.strictEqual(await unstage('f.txt', 'f.txt', first), true);
    assert.strictEqual(git('cat-file', 'blob', ':f.txt'), 'one\r\ntwo\nthree\nFOUR\n');
    assert.strictEqual(fs.readFileSync(file, 'latin1'), 'one\r\nTWO\nthree\nFOUR\nnot staged\n');
    assert.strictEqual(git('diff', '--cached', '--numstat').trim(), '1\t1\tf.txt');
  });

  test('a block clicked after the index changed unstages nothing', async () => {
    const file = path.join(repo, 'g.txt');
    fs.writeFileSync(file, 'a\nb\n');
    git('add', 'g.txt');
    git('commit', '-q', '-m', 'first');
    fs.writeFileSync(file, 'a\nB\n');
    git('add', 'g.txt');
    const [change] = stagedHunks('g.txt', 'g.txt');
    fs.writeFileSync(file, 'top\na\nB\n');
    git('add', 'g.txt');
    assert.strictEqual(await unstage('g.txt', 'g.txt', change), false);
    assert.strictEqual(git('cat-file', 'blob', ':g.txt'), 'top\na\nB\n');
  });

  test('a staged rename: HEAD\'s lines come from the old name, and bytes that are not UTF-8 survive', async () => {
    fs.writeFileSync(path.join(repo, 'old.txt'), Buffer.from('caf\xe9\nkeep\nend\n', 'latin1'));
    git('add', 'old.txt');
    git('commit', '-q', '-m', 'first');
    git('mv', 'old.txt', 'new.txt');
    fs.writeFileSync(path.join(repo, 'new.txt'), Buffer.from('caf\xe9\nchanged\nend\n', 'latin1'));
    git('add', 'new.txt');
    const [change] = stagedHunks('old.txt', 'new.txt');
    assert.strictEqual(await unstage('old.txt', 'new.txt', change), true);
    assert.strictEqual(git('cat-file', 'blob', ':new.txt'), 'caf\xe9\nkeep\nend\n');
  });

  test('a file that is not staged reports why instead of changing anything', async () => {
    fs.writeFileSync(path.join(repo, 'h.txt'), 'a\n');
    assert.strictEqual(await unstage('h.txt', 'h.txt', { originalStart: 0, originalEnd: 1, modifiedStart: 0, modifiedEnd: 1 }), false);
  });
});

suite('Diff revert: putting one block back into a text, byte for byte', () => {
  test('every other line keeps its own line ending', () => {
    const original = 'a\r\nb\nc\r\n';
    const modified = 'a\r\nB\nc\r\n';
    const [change] = diffLines(splitLines(original), splitLines(modified));
    assert.strictEqual(applyHunkToText(original, modified, change), original);
  });

  test('lines added after a last line without a newline get one, so two lines never merge', () => {
    const [change] = diffLines(splitLines('a\nb'), splitLines('a'));
    assert.strictEqual(applyHunkToText('a\nb', 'a', change), 'a\nb');
    assert.strictEqual(applyHunkToText('x\r\ny\r\n', 'x', diffLines(['x', 'y', ''], ['x'])[0]), 'x\r\ny\r\n');
  });

  test('reverting every block gives the original lines back (random edits, mixed line endings)', () => {
    const next = random(7);
    for (let round = 0; round < 100; round++) {
      const ending = (): string => (next() < 0.5 ? '\n' : '\r\n');
      const lines = Array.from({ length: Math.floor(next() * 20) }, (_, i) => `l${i % 5}`);
      const original = lines.map((l) => l + ending()).join('');
      const modified = mutate(lines, next).map((l) => l + ending()).join('');
      const text = diffLines(splitLines(original), splitLines(modified)).reverse()
        .reduce((current, h) => applyHunkToText(original, current, h), modified);
      assert.deepStrictEqual(splitLines(text), splitLines(original), `round ${round}`);
    }
  });
});
