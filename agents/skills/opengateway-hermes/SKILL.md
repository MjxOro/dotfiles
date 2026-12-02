---
name: opengateway-hermes
description: "Add opengateway (OpenAI-compatible AI gateway) as a model provider for Hermes Agent and verify it. Use when setting up, repairing, or verifying opengateway in ~/.hermes/config.yaml (e.g. on the macmini host)."
---

# opengateway for Hermes Agent

Gateway: `https://apis.opengateway.ai/v1` (OpenAI chat-completions). Key: `OPENGATEWAY_API_KEY` (https://opengateway.ai → API Keys → Create Key).

## 1. Key

Use `$OPENGATEWAY_API_KEY` if set (Hermes also reads `~/.hermes/.env`); otherwise ask the user. Persist once in `~/.zshrc` (or `~/.bashrc`):

```sh
export OPENGATEWAY_API_KEY="<key>"
```

## 2. Config template (`~/.hermes/config.yaml`)

Back up the file first. Append to the `custom_providers` list (create the top-level key if missing); do not touch `model.default` unless the user asks:

```yaml
custom_providers:
  - name: opengateway
    base_url: https://apis.opengateway.ai/v1
    key_env: OPENGATEWAY_API_KEY
```

`custom_providers` is Hermes' legacy list form; the modern equivalent is a `providers:` map entry. Both can coexist (Hermes dedupes into one compat view). Modern form used on the macmini, with deepseek as the global default:

```yaml
model:
  default: deepseek/deepseek-v4.1-flash-ultrafast
  provider: opengateway
  base_url: https://apis.opengateway.ai/v1
  api_mode: chat_completions
providers:
  opengateway:
    api: https://apis.opengateway.ai/v1
    key_env: OPENGATEWAY_API_KEY
    transport: openai_chat
    default_model: deepseek/deepseek-v4.1-flash-ultrafast
    models:
      - deepseek/deepseek-v4.1-flash-ultrafast
```

## 3. Models

Pick a model per session with `/model`. Model IDs are public (no auth needed):

```sh
curl -s https://apis.opengateway.ai/v1/models | python3 -c 'import json,sys;print("\n".join(m["id"] for m in json.load(sys.stdin)["data"]))'
```

## 4. Verify

Run `hermes`, then:

```
/model deepseek/deepseek-v4.1-flash-ultrafast --provider opengateway
Reply with OK
```

Expect `OK` back. Add `--global` to `/model` to persist the choice.

Gotcha (Hermes v0.21.6): `/model custom:opengateway:<id>` reports "Model switched", but the request goes out with model `opengateway:<id>` and the API returns HTTP 400 "model does not exist". Use `<id> --provider opengateway` (or `--provider custom:opengateway`) instead.

Errors:
- 401 → wrong key; ask the user for it again.
- 400 "model does not exist" → check the `/model` syntax above, then pick another ID from step 3.

Quick key check without Hermes:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://apis.opengateway.ai/v1/chat/completions \
  -H "Authorization: Bearer $OPENGATEWAY_API_KEY" -H 'Content-Type: application/json' \
  -d '{"model":"deepseek/deepseek-v4.1-flash-ultrafast","messages":[{"role":"user","content":"Reply with OK"}],"max_tokens":5}'
```
