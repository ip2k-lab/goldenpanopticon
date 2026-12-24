#!/usr/bin/env node
// The broker's runtime subtree is all its service user can see. The deployment's
// release installer (release_install.py, broker_tree and protected) refuses a
// release unless, under runtime/apps/media-broker, every directory is o+rx,
// every file is o+r, nothing is group- or world-writable or carries
// setuid/setgid/sticky, files have one link, and every symlink is relative and
// resolves inside the subtree. tf2_media is not in tf2_api, so it reads the
// tree as "other". This is the same rule, checked on the staged tree that the
// release-bundle target exports. It also refuses a source map in dist/: the
// shipped broker bytes are the debug-ID-injected ones, and their maps are
// private symbol artifacts (the deployment's build-runtime.sh checks the same).
// Dependencies under node_modules ship their own maps, which are not ours.
import { lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const FORBIDDEN = 0o7022; // setuid, setgid, sticky, group write, other write

/** Every way `root` falls short of the rule; empty when it is ready to ship. */
export function runtimeTreeProblems(root) {
  const base = resolve(root);
  const problems = [];
  const where = (path) => relative(base, path) || '.';
  let real;
  try {
    real = realpathSync(base);
  } catch {
    return [{ path: '.', problem: 'missing' }];
  }
  const inside = (path) => path === real || path.startsWith(real + sep);
  const visit = (path) => {
    const info = lstatSync(path);
    const mode = info.mode & 0o7777;
    const say = (problem) => problems.push({ path: where(path), problem });
    if (info.isSymbolicLink()) {
      if (path === base) return say('the subtree root is a symlink');
      const target = readlinkSync(path);
      if (isAbsolute(target)) return say('absolute symlink');
      let resolved;
      try {
        resolved = realpathSync(path);
      } catch {
        return say('dangling symlink');
      }
      if (!inside(resolved)) say('symlink leaves the subtree');
      return;
    }
    if (mode & FORBIDDEN) say(`mode ${mode.toString(8)} is group/other-writable or setuid/setgid/sticky`);
    if (info.isDirectory()) {
      if ((mode & 0o005) !== 0o005) say(`directory mode ${mode.toString(8)} is not o+rx`);
      for (const name of readdirSync(path).sort()) visit(join(path, name));
    } else if (info.isFile()) {
      if (!(mode & 0o004)) say(`file mode ${mode.toString(8)} is not o+r`);
      if (info.nlink !== 1) say('hardlinked file');
      if (/^dist\/.*\.map$/.test(where(path))) say('source map in the shipped dist');
    } else {
      say('not a regular file, directory or symlink');
    }
  };
  visit(base);
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv[2];
  if (!root || process.argv.length !== 3) {
    console.error('usage: check-runtime-tree.mjs <media-broker runtime directory>');
    process.exit(2);
  }
  const problems = runtimeTreeProblems(root);
  for (const { path, problem } of problems) console.error(`${path}: ${problem}`);
  if (problems.length) {
    console.error(`media broker runtime tree refused: ${problems.length} problem(s)`);
    process.exit(1);
  }
  console.log('media broker runtime tree: readable by its service user and closed');
}
