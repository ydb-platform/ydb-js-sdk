---
title: Обработка ошибок
---

# Обработка ошибок

Классы ошибок и паттерны обработки, применяемые в SDK.

## Классы ошибок

- `YDBError` — серверная ошибка YDB с полями `code` и `issues`.
- `CommitError` — ошибка при коммите. Проверяйте причину и результат `retryable(idempotent)`.
- `TransactionCompletionError` из `@ydbjs/error` — сервер подтвердил коммит, но обработчик завершения выбросил исключение. В поле `cause` лежит исходная ошибка. Повтор транзакции повторит уже зафиксированную работу.
- `RpcError` из `@ydbjs/grpc` — ошибка транспорта с полями `code`, `details` и `metadata` (например, `UNAVAILABLE`).

### Ошибки координации (`@ydbjs/coordination`)

- `SessionClosedError` — сессия закрыта штатно или уничтожена.
- `SessionExpiredError` — клиент не успел восстановить сессию за отведённое время. На сервере сессия ещё может существовать.
- `LeaseReleasedError` — аренда семафора освобождена (в `lease.signal.reason`).
- `LeaderChangedError` — лидер сменился во время `observe()` (в `LeaderState.signal.reason`).
- `ObservationEndedError` — итератор `observe()` завершился.
- `TryAcquireMissError` — неблокирующий захват не нашёл свободных токенов (внутренняя).

Используйте `instanceof` для ветвления логики.

```ts
import { YDBError, isServiceError } from '@ydbjs/error'

try {
  await sql`SELECT * FROM t`
} catch (e) {
  if (e instanceof YDBError) {
    console.error('YDB code:', e.code)
  } else if (isServiceError(e)) {
    console.error('gRPC code:', e.code, e.details)
  }
  throw e
}
```

## Статистика запроса для диагностики

```ts
import { StatsMode } from '@ydbjs/api/query'

const q = sql`SELECT * FROM t`.withStats(StatsMode.FULL)
q.on('stats', (s) => console.log('cpu(us)=', s.queryPhaseStats?.cpuTimeUs))
await q
```

## Таймауты и отмена

Компонируйте `AbortSignal` по всему стеку. Предпочитайте `.timeout(ms)` на вызов и передавайте внешний `signal` при оркестрации нескольких операций.

## Логирование и отладка

Включайте debug‑логи для трассировки сбоев: `DEBUG=ydbjs:*`. См. «Расширенные темы → Debug‑логирование».

## Ретраи

Используйте `.idempotent(true)` для безопасных повторов одиночных вызовов, обеспечив идемпотентность бизнес‑логики. См. «Расширенные темы → Повторные попытки».
