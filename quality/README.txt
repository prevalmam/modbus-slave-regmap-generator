Modbus Slave 生成器の品質検査

生成器の変更を検証するときに手動で実行します。通常の編集や C/H 出力では起動しません。
対象は配布 HTML 内のサンプルと、検査用に組み立てた定義です。
信頼できるチェックアウトで実行してください。検査時に HTML 内のコードを実行します。

独自規約 FLOW-005 は、Cppcheck が解析した生成 C/H 内の continue 文を禁止します。
FLOW-006 は enum 型の switch に全列挙子の名前を求めます。処理を共有する case はまとめられます。
処理のない組には /* @no_action */ を付け、default は case から独立させます。

使用するツール
  Python 3.12、Node.js 24、Clang、MISRA アドオン付き Cppcheck 2.23.0
  各コマンドを PATH に追加します。Cppcheck 本体と付属アドオンは別途用意します。
  Python は標準ライブラリを使用します。C/H の検査には配布 HTML をそのまま使えます。
  生成器のソースを変更した場合は npm ci と npm run build で HTML を更新してください。
  ビルドは既存 HTML の保存内容を引き継ぎます。配布前にサンプルの一致を確認してください。

生成器リポジトリからの実行例
  node --test tools/test-editor-public-sample.cjs
  python -B quality/run.py quick
  python -B quality/run.py regression
  python -B quality/run.py full
  python -B quality/test_quality.py
  node --test "tools/test-editor-*.cjs"

--cppcheck と --clang には実行ファイルのパス、--jobs には並列構成数を指定できます。
起動時に違反例を検査し、エンジンと独自規約の動作を確認します。
Clang はホスト環境で C89 の構文を検査します。Cppcheck には rules/platform.xml
（int 16 ビット、long とポインター 32 ビット）と include/ の簡易宣言を渡します。
この宣言は解析専用です。生成したコードのビルドには対象環境の標準ヘッダーを使います。

Clang が生成コード内の未使用の static 関数を検出した場合は、-Werror=unused-function で
その構成を不合格にします。対象の関数名と行番号は analysis.json の syntax_error に記録します。

clang-tidy が PATH にある場合は misc-use-internal-linkage で関数の static 漏れを検査します。
--clang-tidy または環境変数 CLANG_TIDY で実行ファイルを指定できます。
解析には MSP430 ターゲットと include/ の簡易宣言を使います。指摘は不合格です。ヘッダーに宣言した API の利用状況は利用側を含めて確認します。
ツールが見つからず指定もないときは SKIP と表示し、run.json の engine.clang_tidy は null です。
指定したツールを起動できない場合や自己検査に失敗した場合は未完となります。

quick は matrix.json の代表構成、regression は regression/cases.json の再発監視対象、
full はこれらを含む全構成です。新しい回帰条件は構成 ID と理由を追加して保存します。
追加の入力は cases/extra.json に定義します。問題のある出力を期待値として固定しません。
test_quality.py は検査器の判定と生成結果の一部を照合し、実際の解析は run.py が行います。

mix の5桁は matrix.json の factors の順で、更新通知、BUSY、書き込み判定、
グループ検証、部分初期化の対象行数です。0 はなし、1 は先頭行のみ、2 は複数行です。
全組み合わせはこの5項目です。ほかの型、アクセス、境界値、定義は個別構成で検証します。
単体の境界値は limits の読み出し、書き込み、内部専用の順です。
網羅率の分母は全モード共通です。生成・解析が完了した不合格も確認済みに含めます。
拒否試験は指定した項目のエラーで生成を止めた場合のみ合格です。
未読ファイルがあれば未完です。生成器のソース分岐率や規格全体の網羅率は測定しません。

出力は build/quality 内の実行ごとのフォルダーです。--out は新しいフォルダーを指定します。
  run.json              入力構成、エンジン、自己検査、設定ハッシュ
  result.json           総合判定、構成別判定、診断別件数、網羅状況
  report.html           単体で閲覧できるレポート。行の選択はクリックまたは上下キー
  cases/<ID>/input.json 生成器に渡した定義
  cases/<ID>/           生成した C/H、マニフェストと設計判断
  analysis.json         各構成の解析結果。想定拒否の場合は生成しません
  verdict.json          各構成の判定と根拠、ソース行
  python -B quality/report.py 実行フォルダー
最後のコマンドは現行判定ロジックで保存結果を再集計し、判定 JSON と HTML を更新します。
再解析は行いません。自分が作成した信頼できる検査結果に対して使用します。

終了値は 2 未完、1 不合格、3 要確認、0 合格の優先順です。
未完があっても検出済みの不合格は残ります。生成・構文・独自規約の違反と未判断の
MISRA 指摘は不合格です。既知の設計判断で利用側や処理系の確認が必要な場合と
Cppcheck 独自の診断は要確認です。許容には設計判断の条件がすべて必要です。
解析上限の通知は情報として別記し、解析できた範囲を超えた適合性は保証しません。
