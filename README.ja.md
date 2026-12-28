# Agent Role Contracts

**先行版 1.1.0-rc.1 限定（npm `next`）**　安定版1.0.xには復旧APIもそのデモもありません。新規の空プロジェクトで `npm install --ignore-scripts --save-exact @netsujo/agent-role-contracts@1.1.0-rc.1` を実行し、続けて `node node_modules/@netsujo/agent-role-contracts/examples/recovery/demo.mjs` を実行すると、誤更新の判定を確認できます。このソースツリーのルートでは `node examples/recovery/demo.mjs` を実行します。[validateTaskRecovery](docs/TASK-RECOVERY.md) は宣言の整合性を照合します。valid が true でも補償審査が必要な場合があり、実行権限は付与しません。以下の安定版の例は1.0.1に固定しています。組込み用の任意の[実行ゲート](docs/RECOVERY-RUNTIME.md)を `@netsujo/agent-role-contracts/runtime/recovery` で提供します。ARC自身は送信しません。**1.1.0-rc.0に入っている実行ゲートは使わないでください。** 停電の後に二重送信になることがあります。1.1.0-rc.1で修正しました。ただし、1.1.0-rc.0の使用中に停電やOSの異常終了があったストアは、更新しても直りません（[詳細](docs/RECOVERY-RUNTIME.md#corrections-since-110-rc0)）。

[English](README.md)

**役割・権限宣言・引き継ぎの矛盾を、エージェントを起動せずに検査する。**

[デモを試す](#3分で体験する-quick-start)、[自分のリポジトリで使う](https://github.com/suirindo/agent-role-contracts/blob/main/experiments/adoption/README.ja.md)、[実業務で評価する](https://github.com/suirindo/agent-role-contracts/blob/e84a5a19063bd7bde031dd021da845ec128586a2/experiments/external-evaluation/README.md)から始められます。

ARCが検査するのは宣言の整合性です。PASSは実行許可を与えません。

[T4の保存済み検証結果](https://github.com/suirindo/agent-role-contracts/blob/e84a5a19063bd7bde031dd021da845ec128586a2/experiments/external-evaluation/acs-conformance/README.md)では、架空のツール定義だけを変更しても宣言された対象は変わらず、紐付けの検査は通りました。この外部変更を検出しないのは想定どおりです（`EXPECTED_MISS`）。リソースサーバーでは、実際の操作と引数を、利用者が確認した内容および認可で許された範囲と照合する必要があります。このオフラインの例では、その照合は検証していません。

## 3分で体験する Quick Start

**前提条件：GitとNode.js 22.5以上（npm同梱）。** 次の2コマンドでデモを実行できます。

```sh
git clone https://github.com/suirindo/agent-role-contracts.git
npm --prefix agent-role-contracts run demo --silent
```

`npm install`、APIキー、エージェントの実行環境、アカウントは不要です。ネットワーク接続はclone時だけ使い、デモはオフラインで動きます。BashやDockerにも依存しません。

実際の検査器を呼び出して、次の流れを確認します。

1. `src/**`の範囲内にある`src/example.mjs`のタスクは`PASS`する。実装役とread-onlyのレビュー役も表示する。
2. 範囲外の`secrets/production.txt`を要求すると、`TASK_WRITE_SCOPE_OUTSIDE_AUTHORITY`を検知する。
3. タスクJSONのscopeをメモリ内で`src/example.mjs`に戻すと、再び`PASS`する。

最後に`Demo complete: PASS -> FAIL (expected) -> PASS.`が表示され、終了コード0になります。想定した不整合の検知も含めて、デモの成功です。ファイル不足や想定外の結果は`DEMO_ERROR`を表示して終了コード2になります。対象scopeのファイルを開いたり、エージェントを起動したりはしません。

期待出力の全文は英語正本の[Expected output](README.md#expected-output)に記載しています。

### 次に：単体テストはPASSするが、ARCは1つのパスを検知する

clone後、オフラインのコマンドをもう1つ実行できます。一時Gitリポジトリで実際のパッチを2つ当てます。どちらも同じ単体テストにPASSしますが、ARCの宣言検査は、宣言済みの書込み権限の外にある変更パス1件を検知します。

```sh
node agent-role-contracts/experiments/git-diff-demo/run.mjs
```

| パッチ | 単体テスト | ARC（変更パス別） |
| --- | --- | --- |
| A：`src/greet.mjs` | PASS | PASS |
| B：A＋`config/release.json` | PASS | `config/release.json`：FAIL `TASK_WRITE_SCOPE_OUTSIDE_AUTHORITY` |

パスを列挙するのはデモです。ARCはGitを読まず、書込みも止めません。[出力全文・限界・エラー表](https://github.com/suirindo/agent-role-contracts/blob/e84a5a19063bd7bde031dd021da845ec128586a2/experiments/git-diff-demo/README.ja.md)を参照してください。

自分のワークフローで同じような例があれば、公開できる合成の再現例を1つ、[ARC Failure Lab #1（#134）](https://github.com/suirindo/agent-role-contracts/issues/134)へ投稿できます（英語、日本語の説明あり）。ARCで検知できない例も対象です。

### デモの次に、自分のタスクを検査する

| 今の状態 | 次に進む手順 |
| --- | --- |
| デモが動いたので、自分のタスクを試したい | [日本語の導入手順](https://github.com/suirindo/agent-role-contracts/blob/main/experiments/adoption/README.ja.md)から、[最初のタスクと修復](https://github.com/suirindo/agent-role-contracts/blob/main/experiments/adoption/FIRST-TASK.ja.md)へ進みます。starterとCIテンプレートはcore 1.0.0に固定されています（上の安定版は1.0.1）。コピーする際もこの固定を維持してください。 |
| 導入中にコマンドが失敗した | [日本語の導入手順](https://github.com/suirindo/agent-role-contracts/blob/main/experiments/adoption/README.ja.md)のセットアップ確認と診断に沿って、失敗した入力・設定を確認します。 |
| bundleの各項目やコマンドの違いを知りたい | [bundleの対応表](docs/BUNDLE-MAP.md)と[コマンド選択表](docs/COMMANDS.md)を参照できます（英語）。 |
| 自分のプログラムから呼びたい | [公開APIを使う実行可能な例](https://github.com/suirindo/agent-role-contracts/blob/main/experiments/adoption/API-EXAMPLE.md)があります（英語）。 |
| 試した結果や、開始できなかった理由を残したい | [初回報告フォーム](https://github.com/suirindo/agent-role-contracts/issues/new?template=adoption-start.yml)へ、実行した範囲を記録できます（英語）。 |

cloneせず公開済み`1.0.1`を試す場合は、新しい空のディレクトリで次のコマンドを実行します。最後のコマンドは途中で改行せず、そのままコピーできます。

```sh
mkdir arc-first-check
cd arc-first-check
npm init --yes
npm install --ignore-scripts @netsujo/agent-role-contracts@1.0.1
node node_modules/@netsujo/agent-role-contracts/bin/agent-role-contracts.mjs explain --bundle node_modules/@netsujo/agent-role-contracts/examples/starter-bundle.json --task node_modules/@netsujo/agent-role-contracts/examples/starter-task.json --format text
```

PowerShellでは上の`npm`を`npm.cmd`で実行します。[PowerShell用のコピー可能な全文](docs/SHELL-COMMANDS.md#windows-powershell)もあります。インストールの成功を確認してから検査へ進んでください。最後に`PASS: explain`が表示され、検査の終了コードは0になります。負の例は`starter-task.json`を`starter-task-outside-scope.json`に替えると再現でき、`TASK_WRITE_SCOPE_OUTSIDE_AUTHORITY`を表示して終了コード1になります。旧`0.5.0`は履歴の再現用であり、この導入では使用しません。

### npmのキャッシュを使えない場合

npmの**キャッシュディレクトリへのアクセス・作成時**に`EPERM`、`EACCES`、`ENOENT`が出る場合は、`sudo`や全体設定の変更ではなく、書き込み可能な作業ディレクトリ内のキャッシュを使います。

- 失敗したnpmコマンドに`--cache ./.npm-cache`を付けて再実行します。
- `npm init`で失敗した場合は、先に`npm --cache ./.npm-cache init --yes`を実行します。
- 後続のnpm/npxコマンドにも同じ指定を付けます。キャッシュディレクトリはコミットしません。

たとえばインストールで失敗した場合は、`npm --cache ./.npm-cache install --ignore-scripts @netsujo/agent-role-contracts@1.0.1`を実行します。PowerShellでは`npm.cmd`を使います。上の`node`による検査コマンドはnpmキャッシュを使いません。

入力ファイルなど、キャッシュ以外のパスがエラーに出ている場合は、そのパスを確認してください。すべての`ENOENT`がキャッシュの問題とは限りません。

### 何が変わるか

プロンプトで`src/**`への限定を指示していても、次のタスクが別の場所を要求することがあります。役割とタスクの宣言を検査器へ渡すと、その不整合を具体的な診断コードで確認できます。実装役とレビュー役の兼務宣言も検知します。PASSは宣言の整合を示し、実際の権限制御やレビュー担当者の独立性確認は実行側で行う必要があります。

**外部開発者による試用報告（ARC 1.0.0 のstandalone consumer starterを架空・非機密のタスクで試した本人の評価）：**

> It still catches declaration vs write-scope mismatches that prompt instructions alone miss.

— Prashant Chaurasiya, founder of Aryabhatt AI

このコメントは宣言と書き込み範囲の不一致検出に関する本人の感想です。本番導入、独立した再現検証、実行時の権限制御を証明するものではありません。

### プロジェクトの方向性

Netsujoは、**Building trustworthy infrastructure for AI agents in the real world.** を技術的な旗印にしています。Agent Role Contractsは、その中で役割・権限・作業範囲・レビュー分離・引き継ぎの宣言を、実行前に検査できるようにする公開レイヤーです。

このOSSのPASSをruntime権限へ変換しません。本人確認、実際のアクセス権、外部操作の強制、証拠の真正性、業務上の受入は別の責務です。より広い信頼インフラの主張は、それらの境界を特定の実行環境で統合・検証できた範囲に限定します。

次は[タスクのscopeを変更して自分で検査する](docs/QUICKSTART.md)、[1つの実ワークフローで評価する](docs/EVALUATE-WORKFLOW.md)、[5つの具体的な失敗例を再現する](docs/FAILURE-CASES.md)、[エージェント切替時に再検証する項目](docs/AGENT-SWITCH-REVALIDATION.md)と[停止ゲート](https://github.com/suirindo/agent-role-contracts/blob/e84a5a19063bd7bde031dd021da845ec128586a2/experiments/stop-gate/README.ja.md)（source-only実験）、[詳細な3-role例](#詳細な3-role例)、[構成と互換性の境界](docs/COMPATIBILITY.md)、[実サービス統合時の責任境界](docs/INTEGRATION.md)へ進めます。実ワークフローで試した結果は[専用フィードバックフォーム](https://github.com/suirindo/agent-role-contracts/issues/new?template=workflow-feedback.yml)から共有できます。既存の制御で十分だった、という結果も有用です。改善提案は[Contributing](CONTRIBUTING.md)と[Issues](https://github.com/suirindo/agent-role-contracts/issues)を参照してください。

一度きりの閲覧で終わらず、また使いたいと感じた場合は[リポジトリをStar](https://github.com/suirindo/agent-role-contracts)して保存してください。実ワークフローで何が役立ったかも共有されると、次の変更を想像ではなく実証に基づいて決められます。

## 30秒で概要を見る

[Agent Role Contracts v0.5.0 — 30秒概要動画](https://github.com/suirindo/agent-role-contracts/releases/download/v0.5.0/agent-role-contracts-30s-overview.mp4)

役割、権限、作業範囲を宣言し、実装とレビューを分離し、引き継ぎを明示して、実行前に矛盾を検査する流れを30秒で確認できます。

**PASS ≠ 実行権限。** PASSは、実行した検査の範囲で供給された宣言が整合していることを示します。本人確認、実際のアクセス権、side effectの強制、証拠検証、実行承認は別の責務です。

[公開v1.0.0を固定した外部評価キット](https://github.com/suirindo/agent-role-contracts/blob/e84a5a19063bd7bde031dd021da845ec128586a2/experiments/external-evaluation/README.md)では、実ワークフローの宣言と意図的な矛盾を再現し、[証拠記録テンプレート](https://github.com/suirindo/agent-role-contracts/blob/e84a5a19063bd7bde031dd021da845ec128586a2/experiments/external-evaluation/EVIDENCE_TEMPLATE.md)で結果を共有できます。合成例のPASSと第三者による実タスクの利用証拠は分けて扱います。

**安定版は`1.0.1`（npm `latest`）です。** この文書では復旧APIの先行版も扱います。`1.0.0`は前の安定版、`0.5.0`は互換性検証用の履歴版です。`1.0.0`のnpm公開と検証の記録は[issue #52](https://github.com/suirindo/agent-role-contracts/issues/52)にあります。Node.js 22.5以上が必要で、既存のimport、同期・非同期API、CLI、12個のschema version/ID、fail-closedな宣言、G1 digestを維持します。ただし公開・PASSは実行者の本人確認、runtimeでのアクセス制御、本番導入を証明しません。

## 0.5.0からの移行

宣言の書き換えは不要です。lifecycle `0.4`とv0.5.0時代からのschema IDを含む既存schema versionを変更せず、同じimport、API call、CLI commandを利用できます。machine reportで意図的に変わるのは導入packageの`version`だけで、`0.5.0`から導入した1.x版（公開済みの安定版では`1.0.1`、このREADMEの先行版`1.1.0-rc.1`では`1.1.0-rc.1`）になります。互換性corpusは、それ以外のmachine report/API field・schema bytes・固定digest・raw CLI outputが、review済みのhuman help 2行を除いて一致することを検査します。1.xはsemantic versioningに従い、互換性を壊すpublic contract変更には次のmajor versionが必要です。deprecatedな挙動は、削除前に該当major lineで移行期間を設けます。

`1.0.0`の配布物には、`src/crewai-adapter.mjs`と`examples/crewai-adapter-spike/`内の7ファイルを追加しています。これらは未exportの実験用ファイルです。公開APIおよび1.xの互換性保証には含めず、CrewAI用のpackage subpathやCLI commandも提供しません。実験コードの同梱は、CrewAIの実行やruntime権限の強制を意味しません。

公開済み`1.0.0`はnpmから[インストール](#インストール)できます。review済みlocal `.tgz`による導入は公開前candidateの履歴検証向けであり、通常の導入条件ではありません。[互換性の正本](docs/COMPATIBILITY.md)、[release gate](docs/RELEASE_GATES.md)、[公開受入記録](https://github.com/suirindo/agent-role-contracts/issues/52)を参照してください。

## 汎用コアと用途別拡張

Agent Role Contractsは、AIの役割・権限・作業範囲・レビュー・引き継ぎの宣言を検査する汎用OSSです。ソフトウェア開発・データ処理・問い合わせ返信の下書きは同じコアを利用し、オンチェーン金融は用途別拡張の一つに位置付けます。

同じ契約を使う3つの非金融デモを実行できます。

```sh
npm --prefix agent-role-contracts run demo:general --silent
```

`0.5.0`安定版では、汎用入口`@netsujo/agent-role-contracts/core`と用途別入口`@netsujo/agent-role-contracts/profiles/onchain-finance`を追加しています。従来のroot importは互換維持します。`/core`は金融コード・金融スキーマを読み込みません。互換rootは既存の金融exportも保持します。古いnpm導入版に新しい入口が存在するとは主張しません。

デモは出力ファイルに関する宣言検査です。業務の実行・顧客への送信・成果物の真正性確認は行いません。[汎用設計と進化計画](docs/ARCHITECTURE.md)を参照してください。

## G1 タスク・アクションbinding

G0のcore分離とG1のタスク・アクションbindingは**merge・実装済み**です。sourceのmergeはnpm公開や利用者による採用を意味しません。[非金融bindingデモ](examples/action-binding/demo.mjs)は汎用fixtureを再利用し、ソフトウェア変更・データクリーニング・問い合わせ返信の下書きを扱います。

```sh
node examples/action-binding/demo.mjs
```

`/core`は非同期API `describeTaskAction(bundleJson, taskJson, actionJson)`と`validateTaskActionBinding(bundleJson, taskJson, actionJson, bindingJson)`を公開します。`npm run demo:binding`で実行できます。actionとbindingのJSONは`schema_version: "0.3"`、binding profileは`task-action/0.3`です。G1は`0.5.0`安定版に含まれます。action IDはtask/runのリプレイ識別子を保証せず、リプレイ方針は外部で扱います。

各例でdigestを取得し、routeのreviewerによるpassと`route.accountable`による必須承認を宣言してPASSを確認します。その後、意味のあるtask入力またはaction parameterを変更し、元のbindingが`G1_SUBJECT_MISMATCH`で失敗することを確認します。完全なcanonical subjectはprofile、**policy・roles・routesを含むbundle全体、task全体、宣言action全体**を対象とし、レビュー・承認の宣言は現在のsubjectに結び付きます。

digestが示すのは整合対象の完全性であり、真正性や実行許可ではありません。デモはactionを実行せず、reviewer・approverの本人確認もしません。flat scalarのaction parametersは宣言データのみです。G2は以下の限定的なfilesystem-write adapterを提供しますが、parameter名だけからtool動作やresource権限を推定しません。成果物のpath・URLは不変の証拠ではなく、正確な成果物bytesの完全性は信頼できる統合側で別途扱う必要があります。G1は汎用機能であり、金融は引き続き任意profileです。

## G2 filesystem-write adapter

G2 filesystem-writeは**repository mainにmerge済み・実装済み**です。npm stable releaseは公開済みで、本番採用は主張しません。最初の具体的adapterにfilesystem-writeを選ぶ理由は、既存のportableな相対scopeの意味を、業界固有schemaなしでソフトウェア変更・データクリーニング・サポート下書きに再利用できるためです。G3 lifecycleもrepository mainにmerge済み・実装済みです。公開・採用は別の状態として扱います。

optional APIは次のとおりです。

```js
import { validateFilesystemWriteMapping } from '@netsujo/agent-role-contracts/adapters/filesystem-write';
const result = await validateFilesystemWriteMapping(bundleJson, taskJson, actionJson, mappingJson);
```

profileは`filesystem-write/0.1`、mappingの`schema_version`は`"0.1"`です。G1 actionは`schema_version: "0.3"`、kindは`filesystem-write`、parametersは厳密に`{path, content_sha256}`です。mappingは`subject_digest`、operation `write_file`、同じ`path`と`content_sha256`を宣言します。対応するoperationはこの1種類だけで、未知のparameter・semanticsを拒否し、task scopeと実行役の宣言権限を検査します。任意のSaaS・database・API・その他resourceの意味には対応しません。

`content_sha256`は呼出元が供給する、宣言上の完全性識別子です。成果物bytesの読込・検証、filesystem状態・pathの存在確認は行いません。mappingのPASSは宣言の整合だけを示し、権限付与・実行・レビュー承認を意味しません。executorの本人確認も、アクセス権の強制も行いません。G1のレビュー・承認bindingは現在の完全なsubjectに対する別の検査であり、adapterは承認を生成しません。金融・Safeは引き続き任意profileです。

[filesystemデモ](examples/filesystem-write-adapter/demo.mjs)は汎用scenario builderとfixtureを再利用し、`src/example.mjs`、`reports/cleaned.csv`、`drafts/reply.md`への書込宣言を扱います。各例で一致するmappingのPASSを確認後、pathまたはcontent digestを変更し、特定の診断で失敗することを要求します。digestは架空で、対象ファイルは開かず書き込みません。

```sh
node examples/filesystem-write-adapter/demo.mjs
```

`0.5.0`安定版にはoptional adapter subpathが含まれます。旧版`0.1.0`にはこのsubpathは含まれません。[例の補足](examples/filesystem-write-adapter/README.md)も参照してください。

## G3 lifecycle宣言

G3 lifecycleは**repository mainにmerge済み・実装済みで、`0.5.0` stable releaseに含まれます。** 本番採用は主張しません。[デモとAPI説明](examples/task-lifecycle/README.md)はソフトウェア変更・データクリーニング・返信下書きで、3件のPASSと古いsubject・成果物digest衝突の拒否を確認します。

```sh
npm run demo:lifecycle
```

公開済み`0.5.0` baselineと`1.0.0` stable releaseでは、rootと`/core`が同じ`describeTaskAction`・`describeTaskLifecycle`・`validateTaskLifecycle`を提供します。lifecycleのschema versionは`0.4`、profileは`task-lifecycle/0.4`で、現在のG1 subject digestに結び付きます。G0・G1・G2・G3はrepository mainにmerge済み・実装済みです。G2 PR #17のmerge commitは`2b20851bdd9b7fd6823f5bd606f3d2f6345459ff`、G3 PR #19は`d18f867d91ec8abb4038af85f17c7b3d4954b869`です。G2 filesystem-writeはoptionalな明示的subpath `/adapters/filesystem-write`のままで、root・`/core`から再exportしません。G3は汎用coreのlifecycle宣言であり、runtime・state machine・authenticatorではありません。registry公開の現在の状態はissue #52で確認します。merge・実装・公開のいずれも、本番採用・runtime権限・deployment・認証済み証拠・実行権限を意味しません。finance・Safeは任意profileです。

lifecycle PASSは宣言の整合だけを示し、eventの真実性・認証・artifact bytesの検証・runtime受入を意味しません。外部`run_id`は呼出元が供給する相関IDであり、リプレイ防止ではありません。event decisionは宣言で、認証済みイベントではありません。artifactの`sha256`は宣言された識別情報で、bytesを読込・検証せず、locatorも取得しないmetadataです。lifecycle整合、artifact identity整合、真正性、runtime受入は別の問題です。実行、本人確認、レビュー・承認の真正性検証、timestamp・clock検査・state-machine順序保証は行いません。`1.0.0`のnpm公開は完了していますが、runtime受入、本番採用、実行権限は別の検証事項です。

## 詳細な3-role例

starterの後は、coordinator、条件付きinput、handoffを含む詳細例を使えます。

```sh
node bin/agent-role-contracts.mjs validate --bundle examples/team.json
node bin/agent-role-contracts.mjs explain --bundle examples/team.json --task examples/task.json --format text
node bin/agent-role-contracts.mjs handoff --bundle examples/team.json --task examples/task.json --handoff examples/handoff.json
```

自己レビューを含む不正なbundleもあります。

```sh
node bin/agent-role-contracts.mjs validate --bundle examples/invalid-self-review.json
```

`SELF_REVIEW_DECLARED`が表示され、終了コード1になります。`another-team.json`では別のrole ID・repository参照、`code-task.json`では別routeの条件付き必須inputを確認できます。

CIマトリクスは Ubuntu / Node.js 22.5.0、Ubuntu / Node.js 24、macOS / Node.js 22、Windows / Node.js 22 を対象にします。各候補は必ずそのexact HEADで通過する必要があり、過去候補の成功は現在のbytesへ流用しません。22.5.0は最小互換性確認用で、実運用への導入推奨ではありません。独立した受入は別途必要です。

## 任意のオンチェーン金融profile（schema 0.2）

資金移動やトークン承認の提案を、チェーン・送信元・送金先/spender・資産・金額・手数料の宣言上の上限と照合します。役割bundle、タスク、金融ポリシー、提案全体のSHA-256に、simulation・独立roleのレビュー・人間承認を結び付けます。alpha.2では実行後receiptについても、同じsubject・chain・nonceとの整合を検査できます。

```sh
git clone https://github.com/suirindo/agent-role-contracts.git
npm --prefix agent-role-contracts run demo:finance --silent
npm --prefix agent-role-contracts run demo:safe --silent
```

英語デモでは、正常な支払い、チェーン違い、上限超過、無制限approval、レビュー後の提案変更、更新後の架空宣言、整合するexecution receipt、nonce不一致のreceiptまで検査します。GitとNode.js 22.5以上（npm同梱）が必要です。clone後はオフラインで動き、install・ウォレット・APIキー・providerアカウントを要求しません。

任意のSafe profileは、供給された単一CALL envelopeの対応フィールドをintentと照合し、`safe_call_envelope_matches_intent`で結果を返します。Safeの正規serialization・transaction hash・owner・threshold・署名・custody・実行権限は検証しません。`transaction_serialization_verified`は常にfalseです。

対象はnative送金、標準ERC-20送金、上限付きERC-20承認の宣言です。金額はuint256の整数文字列で比較します。execution receiptも呼出元が供給する宣言であり、実チェーン上の真正性を認証しません。PASSは宣言の整合を示すだけで、チェーン状態、simulation・承認・receiptの真正性、署名・送信、実際の上限強制、金融取引の安全性は証明しません。[仕様・API・利用例](examples/onchain-finance/README.md)を参照してください。

v0.1 profileは、宣言された役割・権限・レビュー分離・作業範囲・引き継ぎを検査します。runtime権限の付与、本人確認、エージェント実行、OSやGitHubの権限制御は行いません。

## 何を検査するか

契約の必須項目・列挙値・配列重複、役割IDと別名の衝突、委譲先・報告先の参照と循環、許可と禁止の矛盾、read_onlyと書き込み範囲の矛盾、宣言上の実装役とレビュー役の兼務を検査します。条件付き必須入力、明示的なタスク種別の担当関係、知識ID、引き継ぎのタスク・目的・宛先・状態整合も対象です。

経路は利用者が宣言したルールだけです。未知の種別を別タスクへ自動変換せず、モデル品質や成功率を推定しません。初期版はタスク入力を全参加役に共通で渡して検査するため、段階ごとに後から生成される入力の自動充足は扱いません。routed executorが`write_scoped`または`operator`の場合、`inputs.scope`はportableな相対scopeであり、そのexecutorの`allowed_write_scopes`のいずれかに包含される必要があります。さらに`write_scoped` / `operator` roleは、bundle policyの`read_only_forbids`に列挙されたcapabilityを最低1つ実際に許可していなければなりません。Coreはcapability名から書き込み意味を推測しません。これは宣言同士の包含・整合検査だけで、filesystemを開かず、globを展開せず、runtimeのアクセス権を付与しません。`human_only` roleはexecutable `capabilities`と`allowed_write_scopes`の両方を空にする必要があり、人間の判断・承認境界を表しますがmachine mutation authorityは表しません。

## 検査しないこと

PASSは**宣言同士の整合**だけを意味します。実際の担当者・runtimeの同一性、レビューの独立性、証拠の真正性、ファイルの存在、機密情報の網羅検出、成果物の品質、mergeや公開の許可は証明しません。`output_schema`は出力形式の宣言データとして保持しますが、成果物や任意の出力スキーマを検証しません。

結果には常に`execution_authorized=false`、`runtime_enforcement=false`、`identity_verified=false`、`evidence_verified=false`、`source_files_checked=false`、`sensitive_data_scanned=false`、`output_schema_validated=false`を付けます。

runtime固有宣言の検出は意図的に限定されています。汎用的なruntime設定キーの一部と、選択した`.claude` / `.codex`パス形式を検出しますが、あらゆるruntime固有表現を網羅するものではありません。runtime中立性の証明でも、セキュリティ・秘密情報・マルウェア・プロンプト安全性のスキャナでもありません。

## 自分の設定へ変更する

`examples/team.json`をコピーし、役割・本文・capability一覧・read_onlyで禁止するcapability・knowledge・routesを編集します。社内registryやHOMEディレクトリの探索はありません。`body`は役割本文を明示的に埋め込む場所です。公開contractにprompt-file path fieldはなく、Coreは`ROLE.md`その他の役割ファイルを探索しません。

`allowed_write_scopes`は相対ファイル/ディレクトリ名、または末尾`/**`という宣言書式に限定します。globの展開や実際のアクセス制御は行いません。routesやhandoffは別名でなくcanonical role IDを使います。optional knowledgeも、名前を記載した場合は参照先の宣言が必要です。

## インストール

**安定版は`1.0.1`（npm `latest`）です。** 再現性のため、導入時は版を固定します。

```sh
npm view @netsujo/agent-role-contracts dist-tags --json
npm install --ignore-scripts @netsujo/agent-role-contracts@1.0.1
```

`latest`の参照先は将来変わるため、現在値はregistryで確認してください。過去の`0.5.0`を再現する場合だけ、`@netsujo/agent-role-contracts@0.5.0`を明示指定します。公開やPASSはruntime権限・実行許可を与えません。

## APIとCLI

```js
import { validateBundle, explainTask, validateHandoff } from '@netsujo/agent-role-contracts';
// 文字列は呼出元が明示的に読み込んだJSON。JSオブジェクト/設定コードは受け付けません。
const result = validateBundle(bundleJsonText);
const plan = explainTask(bundleJsonText, taskJsonText);
const receipt = validateHandoff(bundleJsonText, taskJsonText, handoffJsonText);
```

CLIは指定した通常ファイルだけを読み、stdout/stderrへ結果を書きます。終了コード0は整合、1は契約不整合、2は引数・読込の問題です。安定した最終パス要素のsymlinkは対応CI環境で拒否します。POSIXでは`O_NOFOLLOW`を維持し、Windowsではopen前の`lstat`検査を追加しています。ただしこれはfilesystem sandboxではなく、Windowsで別プロセスが検査とopenの間にパスを差し替える状況まで防止すると主張しません。

入力上限は各1 MiB、JSONのネスト64段、ノード50,000個。重複キー、非有限数、安全な整数範囲外、予約キー`__proto__`は拒否します。通常のデータキーとしての`prototype`・`constructor`は許容します。任意のJS設定、shell、プラグイン、URL取得、エージェント起動を実行する入口はありません。同一JSプロセス全体が侵害されている状況に対するセキュリティ境界ではありません。

## 検査器の対応範囲

同梱スキーマはDraft-07の形式です。検査器は同梱スキーマで使うキーワードだけを扱う限定実装です。JSON Schema一般実装ではありません。未対応のキーワードやdialectはエラーにします。利用者が任意スキーマを登録して実行する公開APIはありません。詳細は`docs/SCHEMA_PROFILE.md`を参照してください。

## 開発用確認

```sh
npm run check
```

ソースのテストと、schema JSONから生成したデータモジュールの一致を確認します。`schemas/`が正本です。変更後は`npm run schemas:build`で再生成します。生成物は実行コードを評価する仕組みではなく、静的なスキーマデータです。

抽出元との互換・非互換境界は`docs/COMPATIBILITY.md`、公開版の受入方針は`docs/RELEASE_GATES.md`に記載しています。
