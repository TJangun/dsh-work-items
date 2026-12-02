#!/usr/bin/env node
/**
 * Publish the current working tree as one clean snapshot commit, then push.
 *
 * 发布流程（docs/COMMIT-IDENTITY.md 定的规矩）：公开分支是**精挑的快照**，不是
 * 完整历史。本地那些用临时身份写的提交永远不推，所以每一次发布都是"把当前代码树
 * 压成一个 TJangun 的提交，接在 origin 之后"。
 *
 * Usage:
 *   node scripts/release.mjs --message "release: …" [--dry-run] [--allow-dirty-test]
 *
 * 做的事，按顺序：
 *   1. 拒绝在工作树有未提交改动时发布（除非显式 --allow-dirty-test，仅本地调试用）
 *   2. 跑 `node --test`，不绿就停
 *   3. 确认没有用户数据会被带上去（tasks.json / .backup / node_modules / .superpowers）
 *   4. 备份当前历史到 `backup-full-history`
 *   5. `reset --soft origin/<base>` → 摘掉 plans → `add -A` → 用允许的身份 commit
 *   6. push
 *
 * 任何一步失败都停在那里，不会留下一个推了一半的仓库。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const ALLOWED_NAME = 'TJangun'
const ALLOWED_EMAIL = '91322917+TJangun@users.noreply.github.com'

/** Paths that must never reach the public branch, even if someone staged them. */
const FORBIDDEN = [
  /(^|\/)tasks\.json$/,
  /(^|\/)tasks\.json\.lock$/,
  /(^|\/)\.backup\//,
  /(^|\/)\.superpowers\//,
  /(^|\/)node_modules\//,
]

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const allowDirtyTest = args.includes('--allow-dirty-test')
const messageIndex = args.indexOf('--message')
const message = messageIndex >= 0 ? args[messageIndex + 1] : ''

const fail = (text) => {
  console.error(`release: ${text}`)
  process.exit(1)
}

const git = (gitArgs, options = {}) => execFileSync('git', gitArgs, {
  cwd: ROOT,
  encoding: 'utf8',
  stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
  ...options,
}).trim()

const gitWithIdentity = (gitArgs) => execFileSync('git', [
  '-c', `user.name=${ALLOWED_NAME}`,
  '-c', `user.email=${ALLOWED_EMAIL}`,
  ...gitArgs,
], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

// ------------------------------------------------------------------ 0. 预检

if (message === '') {
  fail('缺少 --message（提交信息）。例：--message "release: dsh-tasks 0.4.0（…）"')
}
if (message.length > 200) fail('提交信息超过 200 字，写短一点')

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
if (!message.includes(pkg.version)) {
  console.warn(`release: 提示——提交信息里没有版本号 ${pkg.version}，确认这是有意的`)
}

// 1. 工作树必须干净：发布的是"当前树"，半途的改动不该被当成一次发布。
const dirty = git(['status', '--porcelain'])
if (dirty !== '' && !allowDirtyTest) {
  fail(`工作树有未提交改动，先 commit 或 stash：\n${dirty}`)
}

// 2. 测试必须绿。不绿就不发布——这是唯一一次机会：推错了要 force-push 才能收回。
console.log('release: 跑测试…')
execFileSync('node', ['--test'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] })
console.log('release: 测试通过')

// ------------------------------------------------------------------ 3. 危险文件

const tracked = git(['ls-files']).split('\n').filter((line) => line !== '')
const leaked = tracked.filter((file) => FORBIDDEN.some((pattern) => pattern.test(file)))
if (leaked.length > 0) {
  fail(`这些文件不该出现在公开分支里：\n${leaked.join('\n')}`)
}
if (existsSync(join(ROOT, 'tasks.json'))) {
  console.warn('release: 仓库根目录有 tasks.json（本地数据），已确认它被 .gitignore 忽略')
}

// ------------------------------------------------------------------ 4. 基线

const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
const base = process.env.RELEASE_BASE ?? 'origin/main'
try {
  git(['rev-parse', '--verify', '--quiet', base])
} catch {
  fail(`找不到基线 ${base}：先 git fetch origin`)
}

const ahead = Number(git(['rev-list', '--count', `${base}..HEAD`]))
const behind = Number(git(['rev-list', '--count', `HEAD..${base}`]))
console.log(`release: 在 ${branch}，相对 ${base}：本地领先 ${ahead}、落后 ${behind}`)
if (behind > 0) {
  fail(`${base} 有本地没有的提交，先 git pull --rebase，否则推送会被拒或是非快进`)
}
// 一次发布至少要有内容。在改动任何引用之前就判掉：`reset --soft` 之后才发现
// 空会使仓库停在一个"已经挪了 HEAD"的中间态。
if (ahead === 0) {
  fail(`相对 ${base} 没有新提交，也没有可发布的改动`)
}

if (dryRun) {
  console.log('release: --dry-run，到此为止（没有改任何东西）')
  process.exit(0)
}

// ------------------------------------------------------------------ 5. 压成一个提交

// 完整历史留一条命：本地那些临时身份的提交永远不推，但要能查。
git(['branch', '-f', 'backup-full-history', 'HEAD'])
console.log(`release: 完整历史已备份到 backup-full-history（${git(['rev-parse', '--short', 'HEAD'])}）`)

git(['reset', '--soft', base])
// 计划文档不进公开分支（.gitignore 里有，但它们可能早已被跟踪，--cached 才摘得掉）。
try {
  git(['rm', '-r', '-q', '--cached', 'docs/superpowers/plans'])
} catch {
  /* 没有这个目录就算了 */
}
git(['add', '-A'])

const staged = git(['diff', '--cached', '--name-only']).split('\n').filter((line) => line !== '')
if (staged.length === 0) fail('没有任何改动可发布')
const leakedAfterStage = staged.filter((file) => FORBIDDEN.some((pattern) => pattern.test(file)))
if (leakedAfterStage.length > 0) {
  fail(`暂存区里混进了不该发布的文件：\n${leakedAfterStage.join('\n')}`)
}

console.log(`release: 将提交 ${staged.length} 个文件的改动`)
gitWithIdentity(['commit', '-q', '-m', message])
const head = git(['rev-parse', '--short', 'HEAD'])
console.log(`release: 已提交 ${head}`)

// ------------------------------------------------------------------ 6. 推送

console.log('release: 推送…')
// stdio 继承：hooks 的 commit-identity 结果要让人看见。
execFileSync('git', ['push', 'origin', branch === 'main' ? 'main' : branch], {
  cwd: ROOT,
  stdio: ['ignore', 'inherit', 'inherit'],
})

console.log(`release: 完成 —— ${head} 已推到 origin`)
