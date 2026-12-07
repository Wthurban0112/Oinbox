// Safely syncs upstream OpenInbox updates using a real 3-way Git merge onto a dedicated branch.
// Unlike file-copy syncs, this preserves all Oinbox AI features and customizations, never writes
// directly to main, and surfaces only genuine overlapping edits as standard Git conflicts.
//
// Usage:
//   npm run sync:upstream                     # Create sync/upstream-... branch & merge upstream/main
//   npm run sync:upstream -- v1.2.0           # Merge a specific upstream tag, branch, or commit SHA
//   npm run sync:upstream -- --check          # Preview incoming upstream commits without changing branches
//   npm run sync:upstream -- --in-place       # Merge into the current branch (used by CI or manual branches)
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const UPSTREAM_REPO = process.env.UPSTREAM || 'sums001/OpenInbox';
const UPSTREAM_URL = `https://github.com/${UPSTREAM_REPO}.git`;
const REMOTE_NAME = 'upstream';

function parseArgs(argv) {
  let check = false;
  let inPlace = false;
  let ref = '';
  for (const arg of argv) {
    if (arg === '--check' || arg === '--dry-run') check = true;
    else if (arg === '--in-place') inPlace = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: npm run sync:upstream [-- [ref] [--check] [--in-place]]

Options:
  ref          Upstream branch, tag, or commit SHA to sync (default: main)
  --check      Preview incoming upstream commits without creating a branch or merging
  --in-place   Merge directly into the current branch instead of creating sync/upstream-...`);
      process.exit(0);
    } else if (!arg.startsWith('-') && !ref) {
      ref = arg.trim();
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }
  return { check, inPlace, ref: ref || 'main' };
}

function git(args, { allowFailure = false, inherit = false } = {}) {
  const res = spawnSync('git', args, {
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
  if (res.status !== 0 && !allowFailure) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`git ${args.join(' ')} failed${detail ? `:\n${detail}` : ''}`);
  }
  return { status: res.status ?? 1, stdout: (res.stdout ?? '').trim(), stderr: (res.stderr ?? '').trim() };
}

function writeStepSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) appendFileSync(summaryPath, `${markdown}\n`);
}

function writeGhOutput(key, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (outPath) appendFileSync(outPath, `${key}=${value}\n`);
}

function ensureUpstreamRemote() {
  const existing = git(['remote', 'get-url', REMOTE_NAME], { allowFailure: true });
  if (existing.status !== 0) {
    console.log(`Adding remote "${REMOTE_NAME}" -> ${UPSTREAM_URL}`);
    git(['remote', 'add', REMOTE_NAME, UPSTREAM_URL]);
    return;
  }
  if (existing.stdout !== UPSTREAM_URL) {
    console.log(`Updating remote "${REMOTE_NAME}" -> ${UPSTREAM_URL} (was ${existing.stdout})`);
    git(['remote', 'set-url', REMOTE_NAME, UPSTREAM_URL]);
  }
}

function sanitizeRef(ref) {
  return ref
    .replace(/^refs\/(heads|tags)\//, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'main';
}

function main() {
  if (process.env.GITHUB_EVENT_NAME === 'schedule') {
    console.log('Scheduled upstream sync is disabled. Run Actions → Sync upstream → Run workflow manually.');
    return;
  }

  const { check, inPlace, ref } = parseArgs(process.argv.slice(2));

  if (!check) {
    const dirty = git(['status', '--porcelain']).stdout;
    if (dirty) {
      console.error('Working tree is not clean. Commit or stash your changes before syncing upstream.');
      process.exit(1);
    }
  }

  ensureUpstreamRemote();
  console.log(`Fetching ${UPSTREAM_REPO}@${ref}...`);
  git(['fetch', '--tags', REMOTE_NAME, ref], { inherit: true });

  const targetSha = git(['rev-parse', 'FETCH_HEAD']).stdout;
  const shortSha = targetSha.slice(0, 7);
  const currentBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout;

  // Already synced?
  const alreadyMerged = git(['merge-base', '--is-ancestor', targetSha, 'HEAD'], { allowFailure: true }).status === 0;
  if (alreadyMerged) {
    console.log(`Already up to date with ${UPSTREAM_REPO}@${ref} (${shortSha}).`);
    writeGhOutput('status', 'up_to_date');
    writeGhOutput('target_sha', targetSha);
    writeGhOutput('short_sha', shortSha);
    writeStepSummary(`### Upstream sync\n\nAlready up to date with \`${UPSTREAM_REPO}@${ref}\` (\`${shortSha}\`).`);
    return;
  }

  const mergeBaseRes = git(['merge-base', 'HEAD', targetSha], { allowFailure: true });
  if (mergeBaseRes.status !== 0 || !mergeBaseRes.stdout) {
    console.error(
      `No common Git merge base found between HEAD and ${UPSTREAM_REPO}@${ref} (${shortSha}).\n` +
        `Make sure you have full git history (git fetch --unshallow) or establish an anchor merge first:\n` +
        `  git merge -s ours --allow-unrelated-histories <upstream-base-sha>`,
    );
    process.exit(1);
  }

  const mergeBase = mergeBaseRes.stdout;
  const baseShort = mergeBase.slice(0, 7);
  const commitList = git(['log', '--oneline', '--no-merges', `${mergeBase}..${targetSha}`]).stdout;
  const allCommits = git(['log', '--oneline', `${mergeBase}..${targetSha}`]).stdout;
  const commitCount = Number(git(['rev-list', '--count', `${mergeBase}..${targetSha}`]).stdout);
  const diffStat = git(['diff', '--stat', `${mergeBase}..${targetSha}`]).stdout;

  console.log(`\nUpstream ${UPSTREAM_REPO}@${ref} (${shortSha}) is ${commitCount} commit(s) ahead of merge base ${baseShort}:`);
  console.log(allCommits || '(no commits)');
  if (diffStat) console.log(`\nChanged upstream files:\n${diffStat}`);

  writeGhOutput('target_sha', targetSha);
  writeGhOutput('short_sha', shortSha);
  writeGhOutput('base_sha', mergeBase);
  writeGhOutput('commit_count', String(commitCount));

  if (check) {
    writeGhOutput('status', 'updates_available');
    writeStepSummary(
      [
        `### Upstream preview (\`${UPSTREAM_REPO}@${ref}\`)`,
        '',
        `**${commitCount} commit(s)** ahead of merge base [\`${baseShort}...${shortSha}\`](https://github.com/${UPSTREAM_REPO}/compare/${mergeBase}...${targetSha}).`,
        '',
        '```text',
        allCommits || '(no commits)',
        '```',
      ].join('\n'),
    );
    return;
  }

  const branchName = inPlace ? currentBranch : `sync/upstream-${sanitizeRef(ref)}-${shortSha}`;
  if (!inPlace) {
    const exists = git(['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], { allowFailure: true }).status === 0;
    if (exists) {
      console.log(`\nChecking out existing branch ${branchName}`);
      git(['checkout', branchName], { inherit: true });
    } else {
      console.log(`\nCreating sync branch ${branchName} from ${currentBranch}`);
      git(['checkout', '-b', branchName], { inherit: true });
    }
  }
  writeGhOutput('branch', branchName);

  const commitMsg = `Sync upstream ${UPSTREAM_REPO} (${ref} @ ${shortSha})`;
  console.log(`\nMerging ${targetSha} into ${branchName}...`);
  const merge = git(['merge', '--no-ff', '--no-edit', '-m', commitMsg, targetSha], { allowFailure: true });

  if (merge.status === 0) {
    console.log(`\nClean merge completed on branch "${branchName}"!`);
    if (commitList) console.log(`\nIncluded upstream commits:\n${commitList}`);
    console.log('\nNext steps:');
    console.log('  1. Verify locally: npm run lint && npm run typecheck && npm test && npm run build');
    console.log(`  2. Push & open PR: git push -u origin ${branchName}`);
    writeGhOutput('status', 'merged');
    return;
  }

  const conflicted = git(['diff', '--name-only', '--diff-filter=U'], { allowFailure: true }).stdout;
  const files = conflicted ? conflicted.split('\n').filter(Boolean) : [];
  console.error('\nMerge paused due to conflicts in shared files:');
  for (const f of files) console.error(`  - ${f}`);

  writeGhOutput('status', 'conflicts');
  writeStepSummary(
    [
      `### Upstream sync has merge conflicts (\`${UPSTREAM_REPO}@${ref}\`)`,
      '',
      `Upstream is **${commitCount} commit(s)** ahead ([\`${baseShort}...${shortSha}\`](https://github.com/${UPSTREAM_REPO}/compare/${mergeBase}...${targetSha})), and ${files.length} shared file(s) need manual conflict resolution so Oinbox AI customizations are preserved:`,
      '',
      ...files.map((f) => `- \`${f}\``),
      '',
      '#### Resolve locally',
      '```bash',
      'git checkout main && git pull origin main',
      `npm run sync:upstream -- ${ref}`,
      '# Resolve the conflicted files above, then:',
      'git add -A && git commit',
      'npm run lint && npm run typecheck && npm test && npm run build',
      `git push -u origin sync/upstream-${sanitizeRef(ref)}-${shortSha}`,
      '```',
    ].join('\n'),
  );

  if (process.env.CI) {
    // Never leave broken conflict markers on a CI runner.
    execFileSync('git', ['merge', '--abort'], { stdio: 'inherit' });
  } else {
    console.error('\nResolve the conflicts in your editor, then run:');
    console.error('  git add <resolved-files> && git commit');
    console.error('  npm run lint && npm run typecheck && npm test && npm run build');
    console.error(`  git push -u origin ${branchName}`);
  }
  process.exit(2);
}

main();
