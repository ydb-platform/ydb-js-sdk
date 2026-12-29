---
title: Topic — опции
---

# Опции и методы Topic Reader/Writer

## Reader

- `topic`: `string | TopicReaderSource | TopicReaderSource[]`
  - `TopicReaderSource`: `{ path: string; partitionIds?: bigint[]; maxLag?: number | string | Duration; readFrom?: number | Date | Timestamp }`
- `consumer`: `string`
- `codecMap?`: `Map<Codec | number, CompressionCodec>` — дополнительные кодеки распаковки (встроенные: RAW, GZIP, ZSTD)
- `maxBufferBytes?`: `bigint` — бюджет серверного read credit (по умолчанию 8 МиБ), не предел памяти после распаковки; крупное сообщение может его превысить
- `updateTokenIntervalMs?`: `number` — период обновления токена (по умолчанию 60000)
- `gracefulShutdownTimeoutMs?`: `number` — дедлайн принудительного закрытия для graceful `close()`, после него ожидающие коммиты отбрасываются (по умолчанию 30000)
- `recoveryWindowMs?`: `number` — окно терминального реконнекта; по умолчанию неограниченно (реконнект вечно), передайте конечное значение в мс, чтобы ограничить
- `retryOnSchemeError?`: `boolean` — ретраить SCHEME_ERROR (например, топик ещё не создан); по умолчанию выключено, включите, чтобы дождаться создания топика
- `onPartitionSessionStart?`: `(session, committedOffset, { start, end }) => Promise<void | { readOffset?, commitOffset? }>`
- `onPartitionSessionStop?`: `(session, committedOffset) => Promise<void>`
- `onCommittedOffset?`: `(session, committedOffset) => void`

Методы и поведение:

- `read({ limit?, batchWindowMs?, signal? })`: `AsyncIterable<TopicMessage[]>`
  - `limit` ограничивает число сообщений в одной возвращаемой пачке. `batchWindowMs` задаёт время на её накопление. После пустого окна итератор выдаёт `[]` и продолжает чтение. `signal` отменяет ожидание.
- `commit(messages | message)`: `Promise<void>`
  - Подтверждает переданные сообщения отдельно по каждой партиции. В диапазон может входить серверный пропуск непосредственно перед сообщением. Остальные выданные сообщения остаются неподтверждёнными до их собственного коммита.
  - Зачем: это реализация как минимум один раз (at‑least‑once). Коммит отделяет «прочитано» от «обработано» и позволяет безопасное восстановление.
  - Обрабатывайте результат `reader.commit(batch)`. `onCommittedOffset` сообщает о подтверждённых сервером смещениях.
- `close()`: `Promise<void>`
  - Завершает чтение «мягко»: перестаёт принимать новые данные, дожидается завершения ожидающих коммитов (с защитным таймаутом) и корректно останавливает фоновые задачи.
- `destroy(reason?)`: `void`
  - Немедленно останавливает все операции, отклоняет ожидающие коммиты, освобождает ресурсы.

## Writer

- `topic`: `string`
- `tx?`: `TX` — запись внутри транзакции
- `producer?`: `string`
- `codec?`: `CompressionCodec`
- `maxBufferBytes?`: `bigint` — по умолчанию 256 МБ
- `maxInflightCount?`: `number` — по умолчанию 1000
- `flushIntervalMs?`: `number` — по умолчанию 1000 мс
- `updateTokenIntervalMs?`: `number` — по умолчанию 60000
- `gracefulShutdownTimeoutMs?`: `number` — по умолчанию 30000
- `recoveryWindowMs?`: `number` — окно терминального реконнекта; по умолчанию неограниченно (реконнект вечно), передайте конечное значение в мс, чтобы ограничить
- `retryOnSchemeError?`: `boolean` — ретраить SCHEME_ERROR (например, топик ещё не создан); по умолчанию выключено, включите, чтобы дождаться создания топика
- `partitionId?` / `messageGroupId?` — привязка/маршрутизация записи (взаимоисключающие)
- `onAck?(seqNo, status)`: `(seqNo: bigint, status: 'skipped' | 'written' | 'writtenInTx') => void`

Методы и поведение:

- `write(payload: Uint8Array, extra?)`: `void`
  - Кладёт сообщение в буфер. Опционально можно задать `seqNo` (ручной режим), `createdAt`, `metadataItems`. Запись не блокирует; фактическая отправка выполняется при `flush()` или периодическим флашером. Итоговый `seqNo` можно получить через `flush()` или `onAck`.
  - Почему `seqNo`: на продюсере `producer + seqNo` обеспечивает идемпотентность и детерминизм подтверждений (и упорядоченность в партиции).
- `flush(signal?)`: `Promise<bigint>`
  - Ждёт подтверждения записей, принятых до вызова, и возвращает их границу seqNo. Последующие записи не продлевают ожидание. Отмена ожидания не отзывает уже принятые записи.
- `close(signal?)`: `Promise<void>`
  - «Мягко» завершает работу: прекращает приём новых сообщений, дожидается флаша, освобождает ресурсы. Отклоняется, если корректно доставить буфер не удалось.
- `destroy(reason?)`: `void`
  - Немедленное прекращение без гарантии доставки.

Подтверждения:

- `onAck(seqNo, status)`: уведомляет о судьбе сообщения. `status`:
  - `written` — записано вне транзакции;
  - `writtenInTx` — записано в транзакции (станет видимым после коммита);
  - `skipped` — пропущено (например, из‑за конфликта `seqNo`).

Повторные попытки и устойчивость:

- Подключение к TopicService — потоковое; при обрывах прозрачно переподнимается (экспоненциальная задержка + jitter). По умолчанию реконнект неограничен (ждёт сервер/топик); передайте `recoveryWindowMs`, чтобы задать таймаут, и `retryOnSchemeError`, чтобы дождаться ещё не созданного топика. Сообщения «в полёте» отправляются повторно; прозрачный реконнект не приводит к ошибкам ожидающих записей.

Транзакционные варианты:

- `createTopicTxReader(tx, ...)` и `createTopicTxWriter(tx, ...)` привязаны к транзакции Query.
  - TxReader отслеживает прочитанные оффсеты и отправляет `updateOffsetsInTransaction` на `tx.onCommit`.
  - TxWriter дожидается принятых записей через `close(signal)` в `tx.onCommit`; rollback или закрытие без коммита уничтожает ожидающую работу.
  - Жизненным циклом управляют хуки транзакции. Не закрывайте и не освобождайте reader/writer внутри callback: очистка до коммита может помешать доставке или обновлению оффсетов.
