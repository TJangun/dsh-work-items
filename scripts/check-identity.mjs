#!/usr/bin/env node
/**
 * Verify that every commit in a range carries the allowed identity.
 *
 * Usage:
 *   node scripts/check-identity.mjs [--range <rev-range> | --all] [--verbose]
 *
 * Default range: HEAD. `--all` checks every ref (used by CI).
 *
 * The policy lives in docs/COMMIT-IDENTITY.md. Privacy matters here: a failing
 * public CI log must not repeat the identity it is rejecting, so values are
 * redacted unless `--verbose` is passed (local use only).
 */

import { execFileSync } from 'node:child_process'

const ALLOWED_AUTHOR_NAME = 'TJangun'
const ALLOWED_AUTHOR_EMAIL = '91322917+TJangun@users.noreply.github.com'
const ALLOWED_COMMITTERS = [
  { name: ALLOWED_AUTHOR_NAME, email: ALLOWED_AUTHOR_EMAIL },
  // GitHub's web editor commits as GitHub <noreply@github.com> when the account
  // keeps its email private.
  { name: 'GitHub', email: 'noreply@github.com' },
]
const ALLOWED_MESSAGE_EMAILS = new Set([ALLOWED_AUTHOR_EMAIL, 'noreply@github.com'])
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

const args = process.argv.slice(2)
const all = args.includes('--all')
const verbose = args.includes('--verbose')
const rangeAt = args.indexOf('--range')
const range = rangeAt === -1 ? null : args[rangeAt + 1]

if (rangeAt !== -1 && (range === undefined || range.startsWith('--'))) {
  console.error('commit-identity: --range needs a value, e.g. --range origin/main..HEAD')
  process.exit(2)
}

const FORMAT = '%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e'
const logArgs = ['log', `--format=${FORMAT}`]
if (all) logArgs.push('--all')
else logArgs.push(range ?? 'HEAD')

let raw
try {
  raw = execFileSync('git', logArgs, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
} catch (error) {
  console.error('commit-identity: git log failed')
  process.exit(2)
}

const commits = raw
  .split('\x1e')
  .map((record) => record.replace(/^\n/, ''))
  .filter((record) => record.trim() !== '')
  .map((record) => {
    const [sha, authorName, authorEmail, committerName, committerEmail, message] = record.split('\x1f')
    return { sha, authorName, authorEmail, committerName, committerEmail, message }
  })

const mask = (value) => (verbose ? value : '(redacted)')
const problems = []

for (const commit of commits) {
  const sha = commit.sha.slice(0, 10)
  if (commit.authorName !== ALLOWED_AUTHOR_NAME || commit.authorEmail !== ALLOWED_AUTHOR_EMAIL) {
    problems.push({ sha, field: 'author', detail: `${mask(commit.authorName)} <${mask(commit.authorEmail)}>` })
  }
  const committerOk = ALLOWED_COMMITTERS.some(
    (allowed) => allowed.name === commit.committerName && allowed.email === commit.committerEmail,
  )
  if (!committerOk) {
    problems.push({ sha, field: 'committer', detail: `${mask(commit.committerName)} <${mask(commit.committerEmail)}>` })
  }
  for (const email of commit.message.match(EMAIL_RE) ?? []) {
    if (!ALLOWED_MESSAGE_EMAILS.has(email)) {
      problems.push({ sha, field: 'message', detail: mask(email) })
    }
  }
}

if (problems.length > 0) {
  console.error(`commit-identity: ${problems.length} problem(s) in ${commits.length} commit(s)`)
  for (const problem of problems) {
    console.error(`  ${problem.sha}  ${problem.field}  ${problem.detail}`)
  }
  console.error('commit-identity: refusing this range; see docs/COMMIT-IDENTITY.md')
  process.exit(1)
}

console.log(`commit-identity: ${commits.length} commit(s) OK`)
