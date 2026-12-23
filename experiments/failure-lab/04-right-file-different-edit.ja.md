# ファイルは正しいが、変更の中身が違う

[English](https://github.com/suirindo/agent-role-contracts/blob/main/experiments/failure-lab/04-right-file-different-edit.md) | [議論 #134](https://github.com/suirindo/agent-role-contracts/issues/134#issuecomment-7940268847)

この文書は英語版の要約です。出力全文と詳しい説明は英語版が正本です。

所有者は、1つのファイルの誤字を1か所直すことだけを承認しました。エージェントはそのファイルだけを変更しましたが、別の文を書きました。ファイルのパスだけを見るチェックは通ります。その変更は、承認されたものでしょうか。

この事例は、Signed Edit Verifier（[@agent-handoff-contract](https://github.com/agent-handoff-contract)）からいただきました。2026-12-22に[Issue #134](https://github.com/suirindo/agent-role-contracts/issues/134#issuecomment-7940268847)で提案され、了承を得て掲載しています。作者自身の[記録済みの結果](https://github.com/agent-handoff-contract/signed-edit-verifier/blob/2ace8561a7261ab2756565929c23fda1ec6844ff/examples/typo-fix/receipts.json)では、承認どおりの修正がACCEPTED、別の文がEDIT_MISMATCHです。2026-12-23に、同じコミットの`demo.py`を、Linux（x86_64）とPython 3.12.16で1回実行しました。使ったのは、公開されているファイルのうち実行に必要なものの正確な写しです。7件の判定、チェックの内容、ファイルIDは、すべて作者の記録と一致しました。これはAIの補助を使った手元での実行で、第三者の検証ではありません。下のデモはこれとは別のもので、Signed Edit Verifierを実行しません。

```sh
git clone https://github.com/suirindo/agent-role-contracts.git
node agent-role-contracts/experiments/failure-lab/04-right-file-different-edit/run.mjs
```

前提条件はNode.js 22.5以上です。ほかに導入するものはなく、clone後にネットワークは使いません。デモはファイルを書き込まず、エージェントも実行しません。

パスはdocs/quickstart.mdです。元の行は「Run the comand to start.」、承認された行は「Run the command to start.」です。

| 提案された行 | ARCの宣言チェック | 内容の完全一致 |
| --- | --- | --- |
| A：Run the command to start. | PASS | MATCH |
| B：Run every command to start. | PASS | MISMATCH |

ARC（Agent Role Contracts）は、どちらの変更にも同じ結果を返します。タスクはdocs/quickstart.mdを宣言し、役割はdocs/quickstart.mdに書けるので、ARCが確かめる範囲では正しい結果です。AとBを分けるのは、変更後のファイルと承認されたファイルを比べる、内容のチェックだけです。

## この例が示すことと、示さないこと

- パスのチェックが答えるのは「どのファイルか」です。「どの変更か」には答えません。
- 内容のチェックは、デモの中の数行です。ファイル全体を比べるので、無害な違いも1バイトあれば不一致になります。
- 承認された文は、デモの中の定数です。誰が承認したかは示しません。署名、承認の使い回し、古いリビジョンは作者の記録にある事例です。Signed Edit Verifierの実行では再現しましたが、このデモでは再現していません。
- 出力にあるファイルIDはGitのblob IDです。同じ2つの変更について作者の記録にあるIDと一致するので、双方が同じ内容を見ています。
- 試したのは、合成した1つのファイルの1行だけです。エージェント、リポジトリ、CIは使っていません。

## ARCが確かめたことと、確かめていないこと

ARCは、宣言されたパスを役割の書込み範囲と比べ、別のレビュアーに回る宣言かどうかを確かめました。どちらの変更にもエラーコードはなく、`execution_authorized`はどちらもfalseでした。ARCは、ファイルも、変更の中身も、承認も読んでいません。

ARCには、レビューと承認を1つの宣言済みの操作に結び付ける、別のチェックもあります。文言を操作のパラメーターとして宣言しておけば、後で変えたときに`G1_SUBJECT_MISMATCH`になります。既存のデモ`npm run demo:binding --silent`で確かめられます。ただし、比べるのは宣言と宣言です。宣言した文言と実際に書かれたファイルが違っていても、ARCは気付きません。承認された内容と実際のファイルを持つ側が、その2つを比べる必要があります。

## 自分のゲートで試す

使い捨てのリポジトリと、架空の承認を使ってください。

1. 1つのファイルへの正確な変更を1つ承認し、承認した結果を保存する。
2. 同じファイルに、別の変更を加える。
3. ゲートを実行する。通ったら、比べたのがファイル名か、内容かを確かめる。

## 実行結果

出力全文は英語版にあります。2026-12-22に、ARC 1.0.1、Node.js v22.24.0、Linux（x64）で、この記事のマージ前に実行しました。デモの終了コードは0です。

macOSとWindowsでの実行記録はありません。この例は、NetsujoのメンテナーがAIの補助を使って作った合成の例で、第三者の検証ではなく、実行時の強制も示しません。

## 失敗例を1つ追加する

[ARC Failure Lab #1](https://github.com/suirindo/agent-role-contracts/issues/134)では、公開できる合成の再現例を1つ受け付けています。ARCやホストのゲートで検知できない例も対象です。本番の認証情報、非公開のログ、機密ファイルは投稿しないでください。脆弱性の疑いは、公開コメントではなく[非公開の報告](https://github.com/suirindo/agent-role-contracts/security/advisories/new)を使ってください。
