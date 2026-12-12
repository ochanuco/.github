# .github

ochanuco の repo が共有する reusable workflow、composite action、Renovate の preset を置く。repo の設定と ruleset は [chabatake](https://github.com/ochanuco/chabatake) の `github/` が持つ。

この repo は public なので、secret や個人の設定は置かない。secret は呼び出し側から渡す。

## reusable workflow

| workflow | 用途 |
|---|---|
| `pnpm.yml` | Node.js + pnpm の check |
| `uv.yml` | Python + uv の check |
| `rust.yml` | Rust の check |
| `go.yml` | Go の check |
| `dotnet.yml` | .NET の check |
| `deploy-plan.yml` | デプロイする SHA と承認の要否を決め、前回からの差分を Job Summary に書く |
| `deploy.yml` | main 上の SHA を本番へデプロイする |
| `release-pr.yml` | `main` → `production` のリリース PR を作る（chabatake 専用） |

入力は各 workflow の `inputs` の `description` に書いてある。呼び出し側は `@<sha> # v1.2.3` の形で固定し、更新は Renovate の PR で受ける。

### check

job 名を `ci` にし、必須の status check を `ci / check` に揃える。chabatake の ruleset はこの名前を必須にしている。

```yaml
# .github/workflows/ci.yml
name: ci

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  ci:
    uses: ochanuco/.github/.github/workflows/pnpm.yml@<sha>
```

- CI では少なくともビルドか型チェックを通す。テストがある repo はテストも `run` に入れる。
- Node.js の repo は pnpm を使い、`package.json` に `packageManager` を書く。
- `uv.yml` は `run` を省略できないので、依存の入れ方から書く。

### デプロイ

本番には main のコミットだけを出す。main への push で自動的に出し、`deploy-plan.yml` が危ないと判定したときだけ承認を待つ。認証情報は Environment の secret `OP_SA_DEPLOY`（1Password の service account）から `op run` で渡す。

Cloudflare Workers の本番もこの経路で出す。Workers Builds は、PR ごとの Preview や staging の Worker が要る repo でだけ使う。

```yaml
# .github/workflows/deploy.yml
name: deploy
run-name: deploy <repo> @ ${{ inputs.ref || github.sha }}

on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      ref:
        description: デプロイする ref（main、または main 上のコミット SHA。古い SHA はロールバック）
        required: true
        default: main

permissions:
  contents: read

# deploy.yml のジョブの concurrency（deploy-<environment>）と同じ名前にすると deadlock として取り消される
concurrency:
  group: deploy-run-production
  cancel-in-progress: false

jobs:
  plan:
    uses: ochanuco/.github/.github/workflows/deploy-plan.yml@<sha>
    permissions:
      contents: read
      actions: read
    with:
      ref: ${{ inputs.ref || 'main' }}
      approval-environment: production-approval
      migrations: |
        migrations/
      notices: |
        manifests/=デプロイの後に手で反映する
  deploy:
    needs: plan
    uses: ochanuco/.github/.github/workflows/deploy.yml@<sha>
    with:
      ref: ${{ needs.plan.outputs.sha }}
      approval-environment: ${{ needs.plan.outputs.approval-environment }}
      op-env-file: .github/deploy/production.env.op
      run: scripts/deploy.sh production
    secrets: inherit
```

`run-name` は `... @ ${{ inputs.ref || github.sha }}` の形を崩さない。`deploy-plan.yml` は前回デプロイした SHA をこの run 名から読む。

Environment は次の 2 つを置き、どちらも deployment branch を main に限る。

| Environment | reviewers | secret | 役目 |
|---|---|---|---|
| `production` | なし | `OP_SA_DEPLOY` | デプロイのジョブが使う |
| `production-approval` | あり | なし | 承認が要るときだけ、デプロイの前で止まる |

承認を待つのは次のときで、それ以外は承認なしで出す。

- 前回のデプロイの記録がない
- ロールバックなど、前回のコミットが今回の祖先ではない
- `notices` で指定したパスが変わった
- `migrations` の置き場で、既存の migration が書き換えられた
- `migrations` の置き場へ、追加系でない文を含む SQL が足された。追加系とみなす文は `CREATE TABLE`、`CREATE INDEX`、`ALTER TABLE ... ADD` の 3 つ

承認待ちの run の Job Summary に、理由、含まれる PR、変更ファイルが出る。内容を確かめてから承認する。

手動でだけ出す repo は、`push` のきっかけと `approval-environment` を外し、`production` に reviewers を置く。

### リリース PR

chabatake 専用の workflow で、`production` ブランチへのリリース PR のマージを承認の代わりにする。private の repo では Environment の承認が使えないため、この形にしている。呼び出し方は chabatake の `.github/workflows/release-pr.yml` にある。

- PR は GitHub App で作る。`GITHUB_TOKEN` で作った PR では後続の workflow が動かないため。repo の secret に `APP_ID` と `APP_PRIVATE_KEY` を置く。
- PR が `BEHIND` で失敗したときは、update-branch ではなく workflow を再実行する。

## composite action

| action | 用途 |
|---|---|
| `actions/chabatake-dispatch` | chabatake の `production` ブランチの workflow を dispatch し、その run の結果を待つ |
| `actions/docs-lint` | Markdown を textlint と量の上限で確かめる。agent の hook からも使う |

```yaml
- uses: ochanuco/.github/actions/chabatake-dispatch@<sha> # v1.7.0
  with:
    workflow: docker01-app.yml
    inputs: '{"service": "chatsumi", "tag": "${{ needs.publish.outputs.tag }}"}'
    title: 'docker01-app: chatsumi ${{ needs.publish.outputs.tag }}'
    op-service-account-token: ${{ secrets.OP_SA_DEPLOY }}
```

dispatch 先の workflow は入力 `request_id` を受け、run 名に入れる。action はこの値で run を探す。

### docs の検査

```yaml
- uses: actions/checkout@<sha> # v7
- uses: ochanuco/.github/actions/docs-lint@<sha> # v1.9.0
```

git が追っている Markdown のうち `files`（既定は `*.md`）に当たるものを確かめる。CI を落とすのは次の 2 つで、warning は落とさない。

- textlint の error。規則は `actions/docs-lint/.textlintrc.json` にある
- 量の上限。README は 300 行・30KB、ほかの Markdown は 500 行・60KB まで

docs ではない Markdown は、repo の root の `.textlintignore` にグロブで書いて外す。

#### agent の hook

`actions/docs-lint` で `pnpm install --prod` してから、`bin/docs-lint.mjs` を Claude Code と Codex の hook から呼ぶ。

| 呼び方 | hook | すること |
|---|---|---|
| `docs-lint post-tool-use` | PostToolUse（Edit、Write） | 書き換えた Markdown の指摘を `additionalContext` で返す。作業は止めない |
| `docs-lint stop` | Stop | ブランチで変えた Markdown を検査し、diff を `claude -p` にも評価させる。指摘があれば agent に返して続けさせる。モデルは `DOCS_LINT_MODEL` で変えられる |
| `docs-lint check <file>...` | なし | 手で検査する。CI もこれを使う |

## 版

`v<major>.<minor>.<patch>` のタグと GitHub Release で出す。

| 変更 | 上げる桁 |
|---|---|
| 入力を消す、必須にするなど、呼び出し側の書き換えが要る | major |
| 入力を足す | minor |
| それ以外 | patch |

版を出す PR は、本文の行頭に `付ける版: v1.2.3` と書く。merge すると `release.yml` がタグと Release を作る。直前の版から 1 桁だけ上げた版でなければ失敗する。

## Renovate の preset

repo 側は `renovate.json5` を置き、`extends` に preset を並べる。repo 固有のルールだけをそこに足す。

```json5
{
  $schema: 'https://docs.renovatebot.com/renovate-schema.json',
  extends: ['github>ochanuco/.github'],
}
```

Renovate の onboarding PR は `renovate-config.json` を読み、`extends` が `local>ochanuco/.github:renovate-config` だけの `renovate.json` を作る。中身は `github>ochanuco/.github` と同じなので、そのまま merge してよい。

| preset | 中身 |
|---|---|
| `github>ochanuco/.github` | `:base` と `:automerge`。通常はこれを使う |
| `github>ochanuco/.github:base` | 更新の出し方だけを決める。自動マージしたくない repo はこれを使う |
| `github>ochanuco/.github:automerge` | CI が通った PR を自動マージする。単体では使わない |

`:base` の決めごとは次のとおり。

- 公開から 7 日経った版だけを、月曜の朝に出す
- 依存を tooling と runtime（本番で動く依存）に分け、それぞれ non-major と major の PR にまとめる
- 脆弱性の修正は Dependabot alerts から、`security` ラベル付きの PR を 1 件ずつすぐ出す。repo 側で Dependabot alerts を有効にし、Dependabot security updates は切っておく
- `ochanuco/.github` の non-major は、曜日と 7 日を待たずに単独の PR にする

`:automerge` が自動マージするグループは次のとおり。

| グループ | 自動マージ |
|---|---|
| `tooling (non-major)` | する |
| `ochanuco/.github` | する |
| `tooling (major, automerge)`（GitHub Actions、mise のツール、`@types/*`） | する |
| `tooling (major)` | しない |
| `runtime (non-major)` | する |
| `runtime (0.x minor)` | しない |
| `runtime (major)` | しない |

自動マージは status check がすべて成功するのを待つ。check が 1 つもない repo では PR が残る。

preset 自体（`default.json`、`base.json`、`automerge.json`、`renovate-config.json`）は `.json` のままにする。`github>ochanuco/.github` の形では Renovate が `.json` しか探さないため。各ルールの説明は `description` に書く。
