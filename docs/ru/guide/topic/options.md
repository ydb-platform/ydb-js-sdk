---
title: Topic — опции
---

# Опции и методы Topic Reader/Writer

## Reader

- `topic`: `string | TopicReaderSource | TopicReaderSource[]`
  - `TopicReaderSource`: `{ path: string; partitionIds?: bigint[]; maxLag?: number | string | Duration; readFrom?: Date | Timestamp }`
- `consumer`: `string`
- `codecMap?`: `Map<Codec | number, CompressionCodec>` — дополнительные кодеки распаковки (встроенный ZSTD требует Node.js 22.15+ / 23.8+)
- `maxBufferBytes?`: `bigint` — лимит внутреннего буфера (по умолчанию ~4 МБ)
- `updateTokenIntervalMs?`: `number` — период обновления токена (по умолчанию 60000)
- `gracefulShutdownTimeoutMs?`: `number` — дедлайн принудительного закрытия для graceful `close()`, после него ожидающие коммиты отбрасываются (по умолчанию 30000)
- `recoveryWindowMs?`: `number` — окно терминального реконнекта; по умолчанию неограниченно (реконнект вечно), передайте конечное значение в мс, чтобы ограничить
- `retryOnSchemeError?`: `boolean` — ретраить SCHEME_ERROR (например, топик ещё не создан); по умолчанию выключено, включите, чтобы дождаться создания топика
- `onPartitionSessionStart?`: `(session, committedOffset, { start, end }) => Promise<void | { readOffset?, commitOffset? }>`
- `onPartitionSessionStop?`: `(session, committedOffset) => Promise<void>`
- `onCommittedOffset?`: `(session, committedOffset) => void`

Методы и поведение:

- `read({ limit?, waitMs?, signal? })`: `AsyncIterable<TopicMessage[]>`
  - `limit` ограничивает число сообщений за весь вызов `read()`. Значения `0` и `Infinity` снимают ограничение. Готовая пачка выдаётся сразу. Если данных нет в течение `waitMs`, итератор выдаёт `[]` и продолжает чтение. Окно по умолчанию и при `waitMs: 0` — 60 секунд.
- `commit(messages | message)`: `Promise<void>`
  - Подтверждает обработку до соответствующего оффсета в каждой затронутой партиции (идемпотентно). Коммит гарантирует, что последующее чтение начнётся после подтверждённого оффсета. Можно вызывать на массиве сообщений (одного батча) или одном сообщении.
  - Для каждой партиции первое сообщение в вызове подтверждает диапазон от предыдущего курсора до этого сообщения включительно. После обработки последовательной пачки можно передать только её последнее сообщение. Пропуски между последующими элементами одного вызова сохраняются.
  - Зачем: это реализация как минимум один раз (at‑least‑once). Коммит отделяет «прочитано» от «обработано» и позволяет безопасное восстановление.
  - Обрабатывайте результат `reader.commit(batch)`. Ошибка коммита доступна через возвращённый Promise. `onCommittedOffset` сообщает о подтверждённых смещениях.
- `close()`: `Promise<void>`
  - Завершает чтение «мягко»: перестаёт принимать новые данные, дожидается завершения ожидающих коммитов (с защитным таймаутом) и корректно останавливает фоновые задачи.
- `destroy(reason?)`: `void`
  - Немедленно останавливает все операции, отклоняет ожидающие коммиты, освобождает ресурсы.

## Writer

- `topic`: `string`
- `tx?`: `TX` — запись внутри транзакции
- `producer?`: `string`
- `codec?`: `CompressionCodec`
- `maxBufferBytes?`: `bigint` — у фабричного writer задаёт порог отправки неполной пачки.
- `maxInflightCount?`: `number` — по умолчанию 1000
- `flushIntervalMs?`: `number` — по умолчанию 10 мс
- `updateTokenIntervalMs?`: `number` — по умолчанию 60000
- `retryConfig?(signal)`: `RetryConfig`
- `onAck?(seqNo, status?)`: `(seqNo: bigint, status?: 'skipped' | 'written' | 'writtenInTx') => void`

Методы и поведение:

- `write(payload: Uint8Array, extra?)`: `bigint`
  - Метод синхронно принимает сообщение и возвращает оценку `seqNo`. Номер при подтверждении зависит от сохранённой на сервере позиции producer. Пока `flush()` ждёт ACK, фабричный writer отклоняет новые записи.
  - Почему `seqNo`: на продюсере `producer + seqNo` обеспечивает идемпотентность и детерминизм подтверждений (и упорядоченность в партиции).
- `flush()`: `Promise<bigint | undefined>`
  - Выгружает накопленные сообщения в сеть, дожидается подтверждений «в полёте» и возвращает последний `seqNo`. Используйте в контрольных точках (например, при остановке сервиса).
- `close()`: `Promise<void>`
  - «Мягко» завершает работу: прекращает приём новых сообщений, дожидается флаша, освобождает ресурсы.
- `destroy()`: `void`
  - Немедленное прекращение без гарантии доставки.

Подтверждения:

- `onAck(seqNo, status)`: уведомляет о судьбе сообщения. `status`:
  - `written` — записано вне транзакции;
  - `writtenInTx` — записано в транзакции (станет видимым после коммита);
  - `skipped` — пропущено (например, из‑за конфликта `seqNo`).

Повторные попытки и устойчивость:

- Подключение к TopicService — потоковое; при обрывах переподнимается с бюджетом/стратегией из `retryConfig`. Очередь команд пересоздаётся.

Транзакционные варианты:

- `createTopicTxReader(tx, ...)` и `createTopicTxWriter(tx, ...)` привязаны к транзакции Query.
  - TxReader отслеживает прочитанные оффсеты и отправляет `updateOffsetsInTransaction` на `tx.onCommit`.
  - TxWriter инициирует `flush` на `tx.onCommit` и корректно сворачивается на `tx.onRollback/onClose`.
  - Эти объекты не реализуют `AsyncDisposable`; использовать `using` для них не нужно: жизненным циклом управляет транзакция.
