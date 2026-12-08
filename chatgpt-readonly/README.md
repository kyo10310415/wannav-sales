# ChatGPT read-only source API

`CHATGPT_READ_TOKEN` にこのサービス専用の32文字以上のランダム値を設定。共通MCPサーバーの対応する `*_TOKEN` に同じ値を設定します。既存ログイン用の秘密鍵・トークンは再利用しません。

`GET /integrations/chatgpt/v1/catalog` と `GET /integrations/chatgpt/v1/query?request=<JSON>` のみ。Bearer認証必須。未設定は拒否し、他の業務ルートの認証には影響しません。固定SELECT・列の許可リストのみ使用し、PostgreSQLはREAD ONLYトランザクションで実行します。1万行・4MiBを超える結果は集計せず絞り込みを要求します。更新や同期、通知は実行しません。

共通サーバーの配置・認証・接続手順は中央管理リポジトリの `integrations/chatgpt/README.md` を参照。

## 新プロンプト一致率

ChatGPT の `sales.target_matches` で保存済みの採点を取得できます。`new_prompt_match_rate` は0〜100の数値です。`new_prompt_match_breakdown` は月収、お住まい、ご年齢、職業の順の配列で、各項目に `label`、`points`、`status`、`evidence` が含まれます。根拠が未取得の場合は `evidence` が `null` になります。

同じ応募者・面接日の報告が複数ある場合は、最新の採点済み報告を返します。応募者名、学籍番号、面接日、一致率で絞り込めます。
