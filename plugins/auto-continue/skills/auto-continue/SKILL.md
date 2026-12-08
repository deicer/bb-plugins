---
name: auto-continue
description: "Управление плагином авто-продолжения тредов BB после сетевых/провайдерских сбоев и тихих остановок в idle."
---

# Auto Continue

Плагин автоматически перезапускает и продолжает треды BB, которые остановились из-за сетевых обрывов, ошибок провайдера (`pi`, `acp-antigravity`, `codex`, `claude-code` и др.) или тихих остановок в `idle`.

## Как работает

- **Сбои (`turn.failed` / `status: error`)**: проверяет решение встроенного `provider-retry` (`decision.get`) и очередь треда, чтобы не создавать дубликаты. Если встроенный плагин отказался от повтора (например, `category: "unknown"` у `pi`/`clirelay`/`acp-antigravity` или 429 без окна квоты), плагин анализирует текст ошибки, отсекает фатальные ошибки (авторизация, биллинг, превышение контекста, ручной Stop) и планирует повтор через `bb.sdk.threads.retry` с экспоненциальной задержкой.
- **Тихие остановки (`thread.idle`)**:
  - всегда пропускает ручной Stop (`manual-stop`), вопросы/блокеры пользователю, треды с ожидающими взаимодействиями, фоновыми задачами или очередью;
  - автоматически продолжает прерванные ходы (`host-connection-lost`, `host-daemon-restarted`, `provider-turn-idle` watchdog), пустые ответы после обрыва стрима, незакрытые блоки кода, открытые пункты `pendingTodos` и промежуточные паузы «сейчас проверю…»;
  - ставит продолжение в очередь с обратным отсчётом (по умолчанию 20с), чтобы его можно было отменить или отправить сразу.
- **Watchdog**: при старте BB и каждые 2 минуты проверяет недавние треды в `error` без очереди и подхватывает их.

## CLI команды

```sh
bb auto-continue status [thread-id] [--json]
bb auto-continue history [--thread <id>] [--limit <n>] [--json]
bb auto-continue mode <thread-id> <default|all|errors-only|off> [--json]
bb auto-continue push [thread-id] [--json]
bb auto-continue reset [thread-id] [--json]
bb auto-continue scan [--json]
bb auto-continue pause [--json]
bb auto-continue resume [--json]
```

## Настройки (`bb plugin config auto-continue ...`)

- `enabled` (`true`) — глобальное включение/пауза.
- `retryOnError` (`true`) — перезапуск упавших ходов.
- `nudgeOnIdle` (`true`) — продолжение тихих остановок в `idle`.
- `maxAttempts` (`6`) — макс. авто-попыток подряд на один ход.
- `maxIdleNudges` (`3`) — макс. эвристических idle-допинываний подряд.
- `initialDelaySeconds` (`15`), `maxDelaySeconds` (`300`), `idleDelaySeconds` (`20`).
- `providers` (`""` = все провайдеры) — фильтр провайдеров через запятую.
- `idleNudgePrompt` — текст сообщения для продолжения `idle`.
- `fatalErrorPatterns` — список подстрок или `/regex/` ошибок, которые не ретраить.
- `includeHiddenThreads` (`false`) — включать ли скрытые фоновые треды.
