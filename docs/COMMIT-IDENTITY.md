# 提交者身份规范 / Commit identity

## 中文

本仓库是公开仓库。提交里的 author、committer 和 message 会永久留在公开历史中，所以这个仓库只接受一种身份。

### 唯一允许的维护者身份

```
TJangun <91322917+TJangun@users.noreply.github.com>
```

提交的 author 与 committer 都必须是它。**不允许**出现公司邮箱、真实姓名或第二个个人邮箱，也不要把它们写进 commit message。

当前策略是维护者白名单：所有进入 `main` 的提交都必须是上面的身份。外部贡献先通过 issue / PR 讨论，合并时由维护者整理成自己的身份（或先修改本规范）。

### 为什么这么严

- Git 历史只追加：删文件不会删历史，改配置只影响下一次提交。
- GitHub 会把 author 邮箱写进 commit API、页面、fork 和第三方镜像；公开之后再清理，需要重写历史 + 强推，还可能被缓存。
- 公司邮箱会同时暴露雇主与真实身份，也容易被用于钓鱼和撞库。
- 邮箱不是密码，泄露不会直接丢账号；但它是最常见的身份关联入口，值得当作敏感信息处理。

### 本地一次性设置

```bash
git config user.name  'TJangun'
git config user.email '91322917+TJangun@users.noreply.github.com'
git config core.hooksPath .githooks
```

前两条只作用于当前仓库，会覆盖全局 `user.name` / `user.email`。第三条让仓库自带的钩子生效。

### 自动检查

`.githooks/pre-commit`
- 检查 `git var GIT_AUTHOR_IDENT` 与 `GIT_COMMITTER_IDENT`。
- 不是允许身份就拒绝提交。

`.githooks/pre-push`
- 对每个将要推送的提交调用 `scripts/check-identity.mjs`。
- 检查 author、committer 和 commit message；任何非允许身份，或 message 里出现其他邮箱，都会让推送失败。

手动运行：

```bash
node scripts/check-identity.mjs                 # 当前分支
node scripts/check-identity.mjs --range A..B    # 指定区间
node scripts/check-identity.mjs --all           # 所有引用（CI 用）
```

CI 在 `.github/workflows/identity.yml`：每次 push 跑一遍 `--all`。校验失败时**不会打印原始邮箱**，只报 commit 和字段，避免在公开日志里二次泄露。

### 网页端提交

GitHub 网页编辑会用账号设置里的邮箱作为 author。到 **Settings → Emails**：

- 打开 **Keep my email addresses private**；
- 确认公司邮箱没有加入 GitHub 账号（包括 secondary email）。

如果账号主邮箱不是 noreply，网页提交会用它，本地钩子拦不住，只能靠账号设置和 CI 事后发现。最稳的做法是：不在 GitHub 账号里保存任何不想公开的邮箱。

### 如果已经泄露

1. 立即停止推送包含该提交的分支。
2. 用 `git filter-repo`（或 BFG）重写受影响提交的 author / committer，再强推。
3. 通知协作者重新 clone；GitHub 缓存与第三方镜像可能需要联系支持处理。
4. 若同一个邮箱还用于其他服务，检查异常登录与钓鱼邮件。

## English

This is a public repository. The author, committer, and message of a commit stay in public history forever, so the repository accepts exactly one identity.

### The only allowed maintainer identity

```
TJangun <91322917+TJangun@users.noreply.github.com>
```

Both author and committer must use it. Do not use a company email, your real name, or a second personal email in any of these fields, and do not put them in commit messages.

The current policy is a maintainer allowlist: every commit that lands on `main` must use the identity above. Outside contributions are discussed through issues and pull requests, then re-authored under the maintainer identity when merged (or this policy is changed first).

### Why this is strict

- Git history is append-only: deleting a file does not delete history, and changing config only affects the next commit.
- GitHub publishes author emails through the commit API, web pages, forks, and third-party mirrors. Cleaning up after publication means rewriting history and force-pushing, and caches may keep copies.
- A company address reveals both your employer and your real identity, and is useful for phishing and credential stuffing.
- An email is not a password, so a leak does not lose the account by itself; but it is the usual key that links identities together, so treat it as sensitive.

### One-time local setup

```bash
git config user.name  'TJangun'
git config user.email '91322917+TJangun@users.noreply.github.com'
git config core.hooksPath .githooks
```

The first two are repository-local and override the global identity. The third enables the hooks that ship with the repository.

### Automated checks

`.githooks/pre-commit`
- Reads `git var GIT_AUTHOR_IDENT` and `GIT_COMMITTER_IDENT`.
- Rejects the commit when either is not the allowed identity.

`.githooks/pre-push`
- Runs `scripts/check-identity.mjs` over every commit about to be pushed.
- Checks author, committer, and message; a foreign identity or any other email address in a message fails the push.

Run it by hand:

```bash
node scripts/check-identity.mjs                 # current branch
node scripts/check-identity.mjs --range A..B    # an explicit range
node scripts/check-identity.mjs --all           # every ref (CI)
```

CI lives in `.github/workflows/identity.yml` and runs `--all` on every push. A failure reports the commit and the field but **never the raw email**, so the public log does not leak the value a second time.

### Commits made in the browser

GitHub's web editor uses the email from your account settings as the author. In **Settings → Emails**:

- turn on **Keep my email addresses private**;
- make sure no company address is attached to the GitHub account, including secondary emails.

If the account's primary email is not a noreply address, a web commit will use it. Local hooks cannot stop that; only account settings and CI can catch it after the fact. The safest rule is to keep every address you would not publish out of the GitHub account entirely.

### If something leaks

1. Stop pushing the branch that contains the commit.
2. Rewrite the affected author / committer with `git filter-repo` (or BFG), then force-push.
3. Tell collaborators to re-clone; GitHub caches and third-party mirrors may need a support request.
4. If the same address protects other accounts, check for unusual logins and phishing mail.
