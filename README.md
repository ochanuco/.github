# .github

ochanuco の repo で共有するもの。repo の設定と ruleset は [chabatake](https://github.com/ochanuco/chabatake) の `github/` が持ち、ここには repo の中から使うものを置く。

この repo は public。置いたものはすべて公開されるので、secret や個人の設定は書かない。secret は呼び出し側から渡す。

## reusable workflow

| workflow | 用途 |
|---|---|
| `pnpm.yml` | Node.js + pnpm の check。依存を入れてから `run` を実行する |
| `uv.yml` | Python + uv の check。`run` に依存の入れ方から書く |
| `rust.yml` | Rust の check。既定は fmt・clippy・test。追加のターゲットやツール（wasm-pack など）は入力で受ける |
| `go.yml` | Go の check。既定は build・vet・test。版は go.mod から読む |
| `dotnet.yml` | .NET の check。restore から test までを `run` で渡す |
| `deploy.yml` | 本番へのデプロイ。main か main 上の SHA だけを出し、承認が要るときは別の Environment で止まる |
| `deploy-plan.yml` | `deploy.yml` の前段。前回のデプロイから何が出るかを Job Summary に書き、出す SHA と承認の要否を決める |
| `release-pr.yml` | `main` → `production` のリリース PR を作る・更新する。Environment の承認が使えない private の repo（chabatake）用 |

この repo 自身の workflow は `ci.yml`（`tools/` の Go の check）と `release.yml`（版のタグと Release、[版](#版)）。

呼び出し側は commit SHA で固定する（`@<sha> # <短い説明>`）。更新は Renovate の PR で受ける。

必須の status check の名前は「呼び出し側のジョブ名 / 呼ばれた側のジョブ名」になる。check は `ci / check` に揃え、chabatake の ruleset はこの名前を必須にする。

### check（`ci / check`）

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

`run` を渡さなければ `pnpm run typecheck` と `pnpm test` を実行する。pnpm の版は `package.json` の `packageManager` から読むので、repo 側に必ず書く。uv の repo は `uv.yml` を使い、`run` を必ず渡す。どの workflow も `runs-on`（既定は ubuntu-latest）を受け、pnpm・uv・go は `working-directory` も受ける。

CI の最低限は「ビルドか型チェックが通る」こと。テストがある repo はテストも `run` に入れる。Node.js の repo は npm を使わず pnpm にする。

### デプロイ

本番は main のコミットだけを出す。既定は main への push で自動的に出し、承認が要るのは `deploy-plan.yml` が危ないと判定したときだけにする。認証情報は Environment の secret `OP_SA_DEPLOY`（1Password の service account）から `op run` で渡す。Cloudflare Workers の本番の Worker はこの経路だけで出し、Workers Builds には接続しない。Workers Builds を使うのは、PR ごとの Preview（Preview Builds の `wrangler preview`）や staging の Worker が要る repo だけにする。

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

# run 全体を直列にする。承認待ちの run があると後の run は待ち、待っている run は最新の 1 つだけが残る。
# 名前は deploy.yml のジョブの concurrency（deploy-<environment>）と変える（同じ名前だと deadlock として取り消される）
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

Environment は 2 つ置く。

| Environment | reviewers | secret | 役目 |
|---|---|---|---|
| `production` | なし | `OP_SA_DEPLOY` | デプロイのジョブが使う |
| `production-approval` | あり | なし | 承認が要るときだけ、デプロイの前に止まる |

どちらも deployment branch を main に限る。

`plan` は Job Summary に今回と前回の SHA、承認の要否と理由、含まれる PR、変更ファイルを書く。承認が要るのは次のとき。承認待ちの run を開くと Summary が見えるので、内容を確かめてから承認する。

- 前回のデプロイの記録がない
- ロールバック（前回より古い SHA を指定した）、または前回のコミットが今回の祖先ではない
- `notices` に書いたパスに変更がある。`notices` は、デプロイの前後に手作業が要るパスの先頭と文言を 1 行ずつ書く
- `migrations` に書いた置き場に、追加系でない SQL migration がある

`migrations` は SQL migration の置き場を 1 行に 1 つ書く。前回から足された `.sql` をコメントを除いて文に分け、すべてが `CREATE TABLE`・`CREATE [UNIQUE] INDEX`・`ALTER TABLE ... ADD` なら承認なしで出す。それ以外の文（`DROP`・`DELETE`・`UPDATE`・`INSERT`・`PRAGMA`、テーブルの作り直し）があるか、既存の migration をコメント以外で書き換えた・消したときは止める。Summary にはファイルごとの判定と、止めた文を出す。migration を当てるのは呼び出し側の `run`（deploy の中）で、`plan` は判定だけをする。

判定と Summary は `tools/deploy-plan`（Go、標準ライブラリだけ）が持つ。`plan` は呼び出し側の checkout とは別に、この repo を `job.workflow_sha`（呼び出し側が `@<sha>` で固定したコミット）で checkout し、そのツールを `go run` する。workflow とツールは常に同じコミットのものが動くので、呼び出し側が固定するのは workflow の SHA だけでよい。ツールのテストは、この repo の `ci / check`（`go.yml` で `tools/` の各 module を確かめる）が PR と main への push で動かす。

前回と今回の決め方:

- `plan` は `main` を run を起動した時点の SHA（`github.sha`）に固定し、`deploy` にはその SHA を渡す。承認を待つ間に main が進んでも、承認した内容がそのまま出る
- 前回の SHA は、同じ workflow の直近の成功 run から読む。run 名の `@` の後ろがコミットならそれ、`main` ならその run の head SHA。このため `run-name` は `... @ ${{ inputs.ref || github.sha }}` の形にし、`plan` には `actions: read` を渡す

手動でだけ出す repo は、`push` のきっかけと `approval-environment` を外し、`production` に reviewers を置く。この場合はすべての run が `deploy` ジョブの前で承認を待つ。

### リリース PR

chabatake 専用。Environment の承認が使えない private の repo で、`production` ブランチへのリリース PR のマージを承認とする。呼び出し方は chabatake の `.github/workflows/release-pr.yml` を参照する。

PR の作成者は GitHub App にする。`GITHUB_TOKEN` で作った PR では後続の workflow が動かないため。App の `APP_ID` と `APP_PRIVATE_KEY` を repo の secret に置く。

`main` に push するたびに、`release/production` を `production` の先端に `main` の tree の snapshot を 1 つ積んだ形で作り直す。`production` との差がなければ PR は触らない。差があれば、リリース PR を作るか、open なものの本文を書き換える。タイトル（`🚀リリース <作った日時（JST）>`）は作ったときのまま残す。

本文の「含まれる変更」は、前回のリリースから `main` に入った first-parent のコミットの件名を並べる。前回のリリースは、`main` を first-parent で遡って `production` と tree が一致した最初のコミットとする。merge commit の件名は PR 番号（`- #12`）にし、direct push の件名はそのまま載せる。前回のリリースが見つからないときは一覧を省き、その旨を書く。`body-command` は `release/production` を checkout した呼び出し側の repo で `bash -c` に渡し、標準出力を「含まれる変更」の前に入れる。

PR を作った後、`mergeStateStatus` が `BEHIND` なら失敗させる。`BEHIND` のときは update-branch ではなく workflow を再実行して `release/production` を作り直す。`UNKNOWN` の間は 5 秒おきに 6 回まで待ち、決まらなければ失敗させる。待つ間に PR が merge か close されたら成功とする。

判定と本文の整形は `tools/release-pr`（Go、標準ライブラリだけ）が持ち、`deploy-plan` と同じく `job.workflow_sha` で checkout したツールを使う。ツールのテストは `deploy-plan` と同じ `ci / check` が動かす。

`body-command` が Go のコマンドを使うなら、その main package のディレクトリを `body-go-package` に渡す。ビルドしたバイナリのパスが `BODY_BIN` で `body-command` に渡る。

job は `ubuntu-slim` で動く。ツールと `body-go-package` のバイナリは、ツールのコミットと `body-go-package` のディレクトリの中身をキーに `actions/cache` に持ち越し、一致すれば Go を入れずに使う。ディレクトリの外のファイルはキーに入らない。一致しないときだけ `setup-go`（`body-go-package` の `go.mod` の版）でビルドする。`body-go-package` を渡さずに `body-command` を使うときは、`body-command` の中で `go` を使えるように毎回 `setup-go` を通す。そのときは Go のビルドとモジュールを `release-pr-go-` を頭に付けたキーで持ち越し、変わったパッケージだけを作り直す。呼び出し側の `setup-go` のキャッシュとは混ざらない。`setup-go` が job に足す `GOTOOLCHAIN=local` は `body-command` には渡さない。

## composite action

| action | 用途 |
|---|---|
| `actions/chabatake-dispatch` | chabatake の `production` ブランチの workflow（`docker01-app.yml`、`gpu-box-app.yml`）を dispatch し、その run の結果を待つ |
| `actions/docs-lint` | Markdown を textlint と量の上限で確かめる。同じ中身を agent の hook からも使う |

reusable workflow と同じく、呼び出し側は commit SHA で固定する。

### chabatake への dispatch

```yaml
- uses: ochanuco/.github/actions/chabatake-dispatch@<sha> # v1.7.0
  with:
    workflow: docker01-app.yml
    inputs: '{"service": "chatsumi", "tag": "${{ needs.publish.outputs.tag }}"}'
    title: 'docker01-app: chatsumi ${{ needs.publish.outputs.tag }}'
    op-service-account-token: ${{ secrets.OP_SA_DEPLOY }}
```

`inputs` は dispatch 先の workflow の入力を文字列の JSON object で渡す。値が空の入力は送らない。`request_id`（`<呼び出し側の repo>#<run の ID>`）は action が足すので、dispatch 先の workflow は `request_id` を受けて run 名に入れる。run の ID が dispatch の応答で返らなかったときに、この値で run を探す。

dispatch に使う GitHub App の鍵は、`op-service-account-token` の service account で 1Password の `gh-deploy/gpu-box-dispatch` から読む。

run が成功したときだけ成功し、結果は Job Summary に `title` の見出しで書く。待つ長さは `wait-minutes`（既定 30、キュー待ちを含む）、状態を読む間隔は `poll-seconds`（既定 15）。失敗した job がないまま cancel された run の結果の文言は `cancelled-message` で変えられる。

### docs の検査

```yaml
- uses: actions/checkout@<sha> # v7
- uses: ochanuco/.github/actions/docs-lint@<sha> # v1.9.0
```

`files`（既定は `*.md`）に当たる、git が追っている Markdown を確かめる。CI で落とす検査は次の 2 つ。

- textlint の error（`.textlintrc.json`）。日本語の技術文書の規則（`preset-ja-technical-writing` ほか）を使う。文の長さ、助詞の重複、英語のカンマの数、漢字の長い連続（正式名称に多い）は warning に留める。文体（である・ですます）はファイルの中の多いほうに揃っているかを見る。「」で囲んだ引用（bot の文言など）は検査しない
- 量の上限。README は 300 行・30KB、ほかの Markdown は 500 行・60KB まで

GitHub Actions では LLM を使わない。

docs ではない Markdown（人格の文、古い記録、skill など）は、repo の root の `.textlintignore` にグロブ（`docs/archive/**`）で書いて外す。外したファイルは、量の上限と hook の評価からも外れる。

#### agent の hook

`actions/docs-lint/bin/docs-lint.mjs` は Claude Code と Codex の hook から呼ぶ。`actions/docs-lint` で `pnpm install --prod` してから使う。

| 呼び方 | hook | すること |
|---|---|---|
| `docs-lint post-tool-use` | PostToolUse（Edit・Write） | 書き換えた Markdown に textlint と量の検査をかけ、指摘を `additionalContext` で返す。作業は止めない |
| `docs-lint stop` | Stop | 既定のブランチから分かれてからの変更とまだコミットしていない変更から Markdown を集める。textlint の error と量の検査に加え、diff を `claude -p --model haiku` に評価させる。指摘があれば `decision: block` で agent に返す |
| `docs-lint check <file>...` | なし | textlint と量の検査を手で回す。CI もこれを使う |

`stop` の評価の観点は、コードから読める細部、経緯、同じ事実の重複、README の役割を超えた記述、日本語の文の太字、「〜だけ。」と体言止め、技術用語の 3 つ以上の羅列の 7 つ。評価したファイルの中身のハッシュを `<git の共通ディレクトリ>/docs-lint/reviewed.json` に残し、同じ中身は評価し直さない。`stop_hook_active` のとき（指摘で続けさせた後）と、評価の Claude 自身の Stop（`DOCS_LINT_NESTED`）では何もしない。評価のモデルは `DOCS_LINT_MODEL` で変えられる。

## 版

`v<major>.<minor>.<patch>` のタグと GitHub Release で版を出す。入力を消す・必須にするなど呼び出し側の書き換えが要る変更は major、入力を足す変更は minor、それ以外は patch にする。呼び出し側は `@<sha> # v1.2.3` の形で固定し、Renovate が新しい版の PR を出す。

版を出す PR は、本文に `付ける版: v1.2.3` の行を書く（行の先頭から）。merge すると `release.yml` が merge commit にそのタグと Release を作る。Release の本文は PR の `## Summary` の最初の段落と PR の URL（Summary がなければ PR のタイトル）。直前の版から major・minor・patch のどれか 1 つだけ上げた版でなければ止める。行のない PR は版を出さない。

## Renovate の preset

| preset | 中身 | 使う repo |
|---|---|---|
| `github>ochanuco/.github` | `:base` と `:automerge` | Renovate を使うすべての repo |
| `github>ochanuco/.github:base` | `config:recommended`、action の SHA 固定、月曜朝、公開から 7 日経った版だけ、`dependencies` ラベル。更新は tooling と runtime（本番で動く依存）に分け、それぞれ non-major と major の PR にまとめる。脆弱性の修正は Dependabot alerts から `security` ラベル付きの PR を 1 件ずつすぐ出す。`pep621` の `requires-python` は上げない。`ochanuco/.github` の non-major だけは、曜日も 7 日も待たずに単独の PR（`ochanuco/.github`）にする | 自動マージしたくない repo は、`github>ochanuco/.github` の代わりにこれを使う |
| `github>ochanuco/.github:automerge` | CI が通ったら自動マージする。対象は non-major（tooling と runtime）、GitHub Actions・mise のツール・`@types/*` の major、それらに当たる `security` の PR。人がレビューするのは runtime の 0.x の minor とそれ以外の major | 単体では使わない |

グループの PR は、含まれる更新がすべて自動マージの対象のときだけマージされる。そのため `:automerge` は、人がレビューする更新を別のグループに分ける。

| グループ | 自動マージ |
|---|---|
| `tooling (non-major)` | する |
| `ochanuco/.github` | する |
| `tooling (major, automerge)` | する |
| `tooling (major)` | しない |
| `runtime (non-major)` | する |
| `runtime (0.x minor)` | しない |
| `runtime (major)` | しない |

自動マージは、ブランチの status check がすべて成功するまで待つ。check が 1 つもない repo ではマージされずに PR が残る。`renovate/stability-days` は数えないので、7 日待ちが明けても CI の check が別に要る。

脆弱性の修正 PR を出すには、repo の Dependabot alerts を有効にする（chabatake の `github/` が持つ）。Dependabot security updates は使わない。同じ更新の PR を 2 つの bot が出さないようにするため。

repo 側はコメントを書ける `renovate.json5` にし、`extends` に並べたうえで repo 固有のルール（ファイルごとのまとめ方など）だけを足す。

```json5
{
  $schema: 'https://docs.renovatebot.com/renovate-schema.json',
  extends: ['github>ochanuco/.github'],
}
```

preset 自体（`default.json`、`base.json`、`automerge.json`）は `.json` のままにする。Renovate は `github>ochanuco/.github` の形では `.json` の preset しか探さないため。説明は各ルールの `description` に書く。
