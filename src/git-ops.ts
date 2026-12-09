import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir } from 'node:fs/promises'
import { devNull } from 'node:os'

const execFileAsync = promisify(execFile)

export interface CommitInfo {
  sha: string
  subject: string
}

export interface SyncRepoOptions {
  /** Directory in which a throwaway git repository is created. */
  workspace: string
  /** Remote URL of the fork: the target branch is fetched from here and the head branch pushed to it. */
  originUrl: string
  /** Remote URL of the upstream repository: the upstream branch is fetched from here. */
  upstreamUrl: string
  /** Branch on the fork that receives the changes (pull request base). */
  targetBranch: string
  /** Branch on the upstream repository to pull from. */
  upstreamBranch: string
  /** Branch on the fork that carries the changes (pull request head). */
  headBranch: string
  /** "merge": merge upstream into the target branch. "tip": head points at upstream's tip. */
  mergeStrategy: 'merge' | 'tip'
  /** Commit message used when the merge creates a merge commit. */
  mergeMessage: string
  /**
   * Pathspecs whose content always comes from the target branch.
   *
   * A sync leaves them untouched, and a conflict that falls entirely inside them is resolved
   * in the target's favour instead of failing the run. This is for paths the destination owns
   * and the source does not: generated files, per-branch pipeline definitions, and other
   * artifacts that are written by another tool on the target branch.
   */
  excludePaths?: string[]
  /** Push the head branch to the fork when true. */
  push: boolean
  failOnConflict?: boolean
  originToken?: string
  upstreamToken?: string
  allowHeadUpdate?: boolean
}

export interface SyncRepoResult {
  /** "up-to-date": nothing to do. "synced": head branch ready. "conflicts": the merge conflicted and head points at upstream's tip. */
  status: 'up-to-date' | 'synced' | 'conflicts'
  targetSha: string
  upstreamSha: string
  headSha: string
  commitCount: number
  commits: CommitInfo[]
  pushed: boolean
  /** Excluded pathspecs whose merge result was replaced by the target's version. */
  excludedPaths?: string[]
  /**
   * Files inside those pathspecs whose incoming content the exclusion dropped.
   *
   * This is the audit trail for the one thing the option trades away: an excluded path stops
   * receiving source changes, and because a confined conflict is resolved automatically
   * nothing else reports it. Empty when the source brought nothing for those paths.
   */
  excludedFiles?: string[]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Reject an exclude-paths entry that could be read as a git option or reach outside the tree.
 *
 * Entries are passed to git as pathspecs, so a leading "-" would become an option, magic
 * prefixes (":(top)", ":!") change the match or exclude everything else, and ".." or an
 * absolute path can name files the checkout does not contain. None of those are needed to
 * describe a path inside the repository.
 */
export function validateExcludePath(pathspec: string): void {
  if (pathspec.length === 0) throw new Error('exclude-paths entries must not be empty')
  if (/[\0\n\r]/.test(pathspec)) throw new Error(`exclude-paths entry ${JSON.stringify(pathspec)} must be a single line`)
  if (pathspec.startsWith('-')) {
    throw new Error(`exclude-paths entry "${pathspec}" must not start with "-" (it would be read as a git option)`)
  }
  if (pathspec.startsWith(':')) {
    throw new Error(`exclude-paths entry "${pathspec}" must not use pathspec magic`)
  }
  if (pathspec.startsWith('/') || /^[A-Za-z]:[\\/]/.test(pathspec)) {
    throw new Error(`exclude-paths entry "${pathspec}" must be relative to the repository root`)
  }
  if (pathspec.split(/[\\/]/).includes('..')) {
    throw new Error(`exclude-paths entry "${pathspec}" must not contain ".."`)
  }
  if (pathspec === '.' || pathspec === './') {
    throw new Error(`exclude-paths entry "${pathspec}" must name a path`)
  }
  // "*", "**" and "*/*" match the whole tree: the sync would then have nothing left to
  // publish and would report up-to-date on every run, which reads as a working sync.
  const normalised = pathspec.replace(/^\.\//, '')
  if (/^[*/]+$/.test(normalised.replace(/\/+$/, ''))) {
    throw new Error(`exclude-paths entry "${pathspec}" must not match the whole tree`)
  }
}

class GitError extends Error {
  readonly exitCode: unknown
  constructor(message: string, exitCode: unknown) { super(message); this.exitCode = exitCode }
}

async function git(cwd: string, args: string[], auth?: { url: string; token?: string }): Promise<string> {
  // Discard inherited Git overrides, helpers, hooks, templates and input secrets.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('INPUT_')))
  const config: [string, string][] = [
    ['core.hooksPath', devNull], ['credential.helper', ''], ['http.followRedirects', 'false'],
    ['submodule.recurse', 'false'], ['protocol.ext.allow', 'never'],
  ]
  if (auth?.token && auth.url.startsWith('https://')) {
    config.push([`http.${auth.url}.extraheader`, `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${auth.token}`).toString('base64')}`])
  }
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_COUNT: String(config.length) })
  config.forEach(([key, value], i) => { env[`GIT_CONFIG_KEY_${i}`] = key; env[`GIT_CONFIG_VALUE_${i}`] = value })
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000,
      env,
    })
    return stdout.toString()
  } catch (error) {
    const err = error as { stderr?: string | Buffer; message: string; code?: unknown }
    const stderr = typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString() ?? ''
    throw new GitError(`git ${args.join(' ')} failed:\n${stderr.trim() || err.message}`, err.code)
  }
}

async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])
    return true
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1) return false
    throw error
  }
}

async function listCommits(cwd: string, from: string, to: string, limit = 30): Promise<CommitInfo[]> {
  const out = await git(cwd, ['log', `--max-count=${limit}`, '--pretty=format:%H%x1f%s', `${from}..${to}`])
  const trimmed = out.trim()
  if (!trimmed) return []
  return trimmed.split('\n').map(line => {
    const sep = line.indexOf('\x1f')
    return { sha: line.slice(0, sep), subject: line.slice(sep + 1) }
  })
}

/** The conflicted paths of the merge in progress, optionally limited to some pathspecs. */
async function unmergedPaths(cwd: string, pathspecs: string[] = []): Promise<string[]> {
  const out = await git(cwd, [
    'diff', '--name-only', '-z', '--diff-filter=U', ...(pathspecs.length > 0 ? ['--', ...pathspecs] : []),
  ])
  return out.split('\0').filter(path => path.length > 0)
}

/** Whether the index - the tree the next commit would create - matches `treeish`. */
async function indexMatches(cwd: string, treeish: string): Promise<boolean> {
  try {
    await git(cwd, ['diff', '--cached', '--quiet', treeish])
    return true
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1) return false
    throw error
  }
}

/** Whether the index differs from HEAD, optionally limited to one pathspec. */
async function stagedChanges(cwd: string, pathspec?: string): Promise<boolean> {
  try {
    await git(cwd, ['diff', '--cached', '--quiet', ...(pathspec ? ['--', pathspec] : [])])
    return false
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1) return true
    throw error
  }
}

/**
 * Put every excluded pathspec back to its content in `targetSha`.
 *
 * Returns the pathspecs whose merge result differed, so the caller can report what it kept
 * and decide whether the merge still has anything to publish.
 *
 * -f discards the merge's version of the path (an unmerged entry included) and
 * --ignore-unmatch keeps a pathspec the index does not carry a no-op instead of an error;
 * the following checkout restores the target's copy when the target has one.
 */
async function resetExcludedPaths(workspace: string, targetSha: string, pathspecs: string[]): Promise<string[]> {
  const changed: string[] = []
  for (const pathspec of pathspecs) {
    await git(workspace, ['rm', '-r', '-q', '-f', '--ignore-unmatch', '--', pathspec])
    try {
      await git(workspace, ['checkout', targetSha, '--', pathspec])
    } catch (error) {
      // Exit 1 is "pathspec did not match", which is the target not carrying the path at all:
      // leaving it absent is the correct result, not an error. Anything else is a real failure.
      if (!(error instanceof GitError) || error.exitCode !== 1) throw error
    }
    if (await stagedChanges(workspace, pathspec)) changed.push(pathspec)
  }
  return changed
}

/**
 * The files inside `pathspecs` whose content the merge would have changed.
 *
 * Computed before the paths are reset. The worktree holds the merge result for everything the
 * merge resolved on its own, and an unmerged entry keeps the target's copy, so the conflicted
 * paths are added from the unmerged list instead of from a diff - which is also what makes one
 * command cover the committed-merge and conflicted-merge cases alike.
 */
async function excludedFilesIn(workspace: string, targetSha: string, pathspecs: string[]): Promise<string[]> {
  const files = new Set(await unmergedPaths(workspace, pathspecs))
  const out = await git(workspace, ['diff', '--name-only', '-z', targetSha, '--', ...pathspecs])
  for (const file of out.split('\0')) {
    if (file.length > 0) files.add(file)
  }
  return [...files].sort()
}

export async function syncRepository(opts: SyncRepoOptions): Promise<SyncRepoResult> {
  const {
    workspace,
    originUrl,
    upstreamUrl,
    targetBranch,
    upstreamBranch,
    headBranch,
    mergeStrategy,
    mergeMessage,
    push,
  } = opts

  await mkdir(workspace, { recursive: true })
  for (const branch of [targetBranch, upstreamBranch, headBranch]) {
    if (branch.startsWith('-') || branch.includes('@{')) throw new Error('Invalid branch name')
    await git(workspace, ['check-ref-format', `refs/heads/${branch}`])
  }
  if (!headBranch.startsWith('sync/')) throw new Error('head-branch must be in the reserved sync/ namespace')
  const excludePaths = (opts.excludePaths ?? []).map(pathspec => pathspec.trim()).filter(pathspec => pathspec.length > 0)
  for (const pathspec of excludePaths) validateExcludePath(pathspec)
  if (excludePaths.length > 0 && mergeStrategy === 'tip') {
    throw new Error(
      'exclude-paths requires merge-strategy: merge; "tip" publishes the source tip unchanged, ' +
        'so it cannot keep the target branch\'s copy of a path.'
    )
  }
  await git(workspace, ['init', '--template=', '--initial-branch=main'])
  await git(workspace, ['config', 'user.name', 'github-actions[bot]'])
  await git(workspace, ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'])
  await git(workspace, ['config', 'commit.gpgsign', 'false'])
  await git(workspace, ['remote', 'add', 'origin', originUrl])
  await git(workspace, ['remote', 'add', 'upstream', upstreamUrl])

  try {
    await git(workspace, [
      'fetch',
      '--no-tags',
      'origin',
      `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`,
    ], { url: originUrl, token: opts.originToken })
  } catch (error) {
    throw new Error(
      `Could not fetch the target branch "${targetBranch}" from the fork. Does the branch exist? ` +
        `(${errorMessage(error)})`
    )
  }
  try {
    await git(workspace, [
      'fetch',
      '--no-tags',
      'upstream',
      `+refs/heads/${upstreamBranch}:refs/remotes/upstream/${upstreamBranch}`,
    ], { url: upstreamUrl, token: opts.upstreamToken })
  } catch (error) {
    throw new Error(
      `Could not fetch the upstream branch "${upstreamBranch}". Does it exist, and does the token have read ` +
        `access to the upstream repository? (${errorMessage(error)})`
    )
  }

  const targetSha = (await git(workspace, ['rev-parse', `refs/remotes/origin/${targetBranch}`])).trim()
  const upstreamSha = (await git(workspace, ['rev-parse', `refs/remotes/upstream/${upstreamBranch}`])).trim()

  if (await isAncestor(workspace, upstreamSha, targetSha)) {
    return { status: 'up-to-date', targetSha, upstreamSha, headSha: targetSha, commitCount: 0, commits: [], pushed: false }
  }

  const observed = push
    ? (await git(workspace, ['ls-remote', '--heads', 'origin', `refs/heads/${headBranch}`], { url: originUrl, token: opts.originToken })).trim().split(/\s+/)[0]
    : ''
  if (observed && !opts.allowHeadUpdate) {
    throw new Error('Existing head branch is not verified for this sync. Use a new head or explicitly set allow-head-update: true to adopt it.')
  }

  let status: 'synced' | 'conflicts' = 'synced'
  let excludedPaths: string[] = []
  let excludedFiles: string[] = []
  let exclusionsApplied = false
  // A run whose only incoming change was excluded still reports what it withheld: "up-to-date"
  // with nothing said is the exact shape of a quiet run that suppressed a pin bump.
  const upToDate = (): SyncRepoResult => ({
    status: 'up-to-date', targetSha, upstreamSha, headSha: targetSha, commitCount: 0, commits: [], pushed: false,
    ...(excludedPaths.length > 0 ? { excludedPaths } : {}),
    ...(excludedFiles.length > 0 ? { excludedFiles } : {}),
  })
  await git(workspace, ['checkout', '-B', headBranch, targetSha])
  try {
    // Check mergeability even in tip mode; operational failures are not conflicts.
    await git(workspace, ['merge', '--no-edit', '-m', mergeMessage, upstreamSha])
  } catch (error) {
    if (!(error instanceof GitError) || error.exitCode !== 1) throw error
    const unmerged = await unmergedPaths(workspace)
    if (unmerged.length === 0) throw error
    // A conflict confined to exclude-paths is the case the option exists for: those paths
    // belong to the target branch, so keeping its copy resolves the conflict rather than
    // asking a human to. Anything outside them is a real conflict and keeps today's behaviour.
    const excludedUnmerged = excludePaths.length > 0 ? await unmergedPaths(workspace, excludePaths) : []
    if (excludedUnmerged.length !== unmerged.length) {
      await git(workspace, ['merge', '--abort'])
      await git(workspace, ['checkout', '-B', headBranch, upstreamSha])
      status = 'conflicts'
    } else {
      excludedFiles = await excludedFilesIn(workspace, targetSha, excludePaths)
      excludedPaths = await resetExcludedPaths(workspace, targetSha, excludePaths)
      exclusionsApplied = true
      if (await indexMatches(workspace, targetSha)) {
        // Everything the merge brought in was inside the excluded paths: nothing to publish.
        await git(workspace, ['merge', '--abort'])
        return upToDate()
      }
      await git(workspace, ['commit', '--no-edit'])
    }
  }
  if (status === 'synced' && excludePaths.length > 0 && !exclusionsApplied) {
    excludedFiles = await excludedFilesIn(workspace, targetSha, excludePaths)
    const changed = await resetExcludedPaths(workspace, targetSha, excludePaths)
    if (changed.length > 0) {
      excludedPaths = changed
      if (await indexMatches(workspace, targetSha)) {
        // Restoring the excluded paths undid everything the source brought: nothing to publish.
        await git(workspace, ['checkout', '-B', headBranch, targetSha])
        return upToDate()
      }
      const parents = (await git(workspace, ['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(/\s+/).length - 1
      if (parents >= 2) {
        // The merge commit exists already, so the restored paths are folded into it.
        await git(workspace, ['commit', '--amend', '--no-edit'])
      } else {
        // The merge fast-forwarded to the upstream tip, so the restore needs its own commit.
        await git(workspace, ['commit', '-m', mergeMessage])
      }
    }
  }
  if (mergeStrategy === 'tip' && status !== 'conflicts') {
    await git(workspace, ['checkout', '-B', headBranch, upstreamSha])
  }

  const headSha = (await git(workspace, ['rev-parse', 'HEAD'])).trim()
  const commitCount = parseInt(
    (await git(workspace, ['rev-list', '--count', `${targetSha}..${headSha}`])).trim(),
    10
  )
  const commits = await listCommits(workspace, targetSha, headSha)

  if (status === 'conflicts' && opts.failOnConflict) {
    throw new Error('Merge conflicts; refusing to publish the sync branch.')
  }

  let pushed = false
  if (push) {
    // The head branch is owned by this action; force-push keeps re-runs idempotent.
    await git(workspace, ['push', `--force-with-lease=refs/heads/${headBranch}:${observed}`, 'origin', `refs/heads/${headBranch}:refs/heads/${headBranch}`], { url: originUrl, token: opts.originToken })
    pushed = true
  }

  return {
    status, targetSha, upstreamSha, headSha, commitCount, commits, pushed,
    ...(excludedPaths.length > 0 ? { excludedPaths } : {}),
    ...(excludedFiles.length > 0 ? { excludedFiles } : {}),
  }
}
