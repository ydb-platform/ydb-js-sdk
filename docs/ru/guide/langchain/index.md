---
title: LangChain — YDB Vector Store
description: 'YDB VectorStore для LangChain.js: KNN-поиск, фильтрация по метаданным и приближённый поиск ближайших соседей.'
---

# LangChain `@ydbjs/langchain`

Интеграция [YDB](https://ydb.tech) для [LangChain.js](https://js.langchain.com) — `VectorStore` на базе YDB с поддержкой KNN-поиска.

## Установка

Требуется Node.js `^22.23.5 || ^24.22.3 || >=26.13.1`.

```bash
npm install @ydbjs/langchain@alpha @ydbjs/core@alpha @ydbjs/query@alpha @langchain/core@^1.1.29
```

Для примера с OpenAI установите `@langchain/openai` и задайте `OPENAI_API_KEY`.

## Быстрый старт

```typescript
import { YDBVectorStore } from '@ydbjs/langchain'
import { OpenAIEmbeddings } from '@langchain/openai'

await using store = new YDBVectorStore(new OpenAIEmbeddings(), {
  connectionString: 'grpc://localhost:2136/local',
})

await store.addDocuments([
  { pageContent: 'LangChain поддерживает YDB', metadata: { source: 'docs' } },
])

let results = await store.similaritySearch('YDB векторный поиск', 4)
console.log(results)
```

`await using` автоматически вызывает `store[Symbol.asyncDispose]()` при выходе из области видимости — вызывать `store.close()` явно не нужно.

## Управление жизненным циклом Driver

### Driver, управляемый стором (connection string)

Если передать строку подключения, стор сам создаст `Driver` и `QueryClient`. Используйте `await using` или вызовите `await store.close()`, чтобы дождаться закрытия пула сессий и драйвера.

```typescript
let store = new YDBVectorStore(embeddings, {
  connectionString: 'grpc://localhost:2136/local',
})

// ...

await store.close()
```

### Driver, управляемый вызывающим кодом

Если передать готовый `Driver`, стор создаст собственный клиент запросов. Вызовите `await store.close()`, чтобы закрыть его пул сессий. Драйвер можно закрыть, когда с ним закончат работать все клиенты.

```typescript
import { Driver } from '@ydbjs/core'

let driver = new Driver('grpc://localhost:2136/local')

await driver.ready()

let store = new YDBVectorStore(embeddings, { driver })

// ...

await store.close()
driver.close()
```

### Общий пул сессий

Передайте один из четырёх параметров подключения — `connectionString`, `driver`, `sql` или `queryClient`. Параметр `driverOptions` применим только со строкой подключения.
Если приложение уже вызывает `query(driver)`, передайте полученный `sql`, чтобы использовать тот же пул сессий.

```typescript
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'

using driver = new Driver('grpc://localhost:2136/local')
await using sql = query(driver)
await using store = new YDBVectorStore(embeddings, { sql })

await store.similaritySearch('векторный поиск в YDB', 4)
```

Если приложение управляет `QueryClient` напрямую, передайте `{ queryClient }`.
Операции хранилища сами получают сессию. Вызывайте их вне обработчиков `sql.do()`, `sql.begin()` и `sql.transaction()` того же клиента. Внутри этих обработчиков хранилище вернёт ошибку до вызова модели эмбеддингов.
Сначала закройте хранилище, затем клиент и драйвер. Метод `close()` отклоняет новые операции и ждёт завершения уже начатых, включая загрузку документов. Переданные приложением ресурсы остаются открытыми.

## Статические хелперы

```typescript
// Создать стор и вставить документы за один вызов
let store = await YDBVectorStore.fromDocuments(docs, embeddings, {
  connectionString: 'grpc://localhost:2136/local',
})
```

```typescript
// Подключиться к существующей таблице без CREATE TABLE
let store = YDBVectorStore.fromExistingTable(embeddings, {
  driver,
  table: 'my_vectors',
})
```

## Вставка документов

```typescript
import { Document } from '@langchain/core/documents'

let ids = await store.addDocuments([
  new Document({ pageContent: 'первый документ', metadata: { source: 'wiki' } }),
  new Document({ pageContent: 'второй документ', metadata: { source: 'docs' }, id: 'my-id' }),
])
// ids[0] → автоматически сгенерированный UUID
// ids[1] → 'my-id'
```

`addDocuments(documents, { ids })` и `addVectors(vectors, documents, { ids })` принимают явные идентификаторы.
`options.ids` имеет приоритет над `Document.id`. Если оба значения отсутствуют, стор генерирует UUID.
Массив `ids` должен содержать по одной непустой строке на документ.
Например, `store.addDocuments([doc], { ids: [''] })` отклоняется до запроса к модели и подготовки таблицы.
`addVectors` тоже проверяет `options.ids` до подготовки таблицы.
Если `options.ids` не задан, стор до подготовки таблицы проверяет ID из `Document.id`. В `addDocuments` эта проверка также предшествует запросу к модели.

```typescript
await store.addDocuments(docs, { ids: ['source-a', 'source-b'] })
await store.addVectors(vectors, docs, { ids: ['source-a', 'source-b'] })
```

Повторная вставка с тем же ID заменяет документ (`UPSERT`). Это правило применяется и к ID, которые передаёт LangChain `index()` через `RecordManager`.

`batchSize` ограничивает число документов в одном запросе к модели и в одной записи в YDB, по умолчанию 32.
Пакеты обрабатываются последовательно и фиксируются отдельно.
Если поздний пакет завершится с ошибкой, уже записанные документы останутся в таблице.
При внутреннем повторе записи сгенерированные UUID сохраняются. Чтобы повторный вызов записал те же документы, передайте стабильные ID.

Эмбеддинги должны быть непустыми, содержать конечные значения Float32 и иметь одинаковую размерность в пределах одной загрузки. При включённом индексе размерность загрузки и поискового вектора должна совпадать с `indexVectorDimension`. Без индекса стор не определяет размерность существующих данных автоматически; при смене модели используйте таблицу с совместимыми эмбеддингами.

## Поиск по сходству

```typescript
// Возвращает Document[]
let docs = await store.similaritySearch('текст запроса', 4)

// Возвращает [Document, score][]
let scored = await store.similaritySearchWithScore('текст запроса', 4)

// Поиск по готовому вектору эмбеддинга
let vectorResults = await store.similaritySearchVectorWithScore(queryVector, 4)
```

При `k: 0` методы поиска возвращают пустой массив без запроса к модели эмбеддингов и без обращения к таблице. Если YDB возвращает `null` или некорректный score, поиск завершается ошибкой вместо подмены результата нулём.

## Отмена и ограничения времени

Передавайте `signal`, чтобы управлять отменой операции. Для ограничения времени используйте `AbortSignal.timeout(миллисекунды)`. Через `AbortSignal.any(...)` его можно объединить с сигналом отмены приложения. Retriever передаёт сигнал из `invoke` операции стора, в том числе при вызове внутри `RunnableSequence`.

```typescript
await store.addDocuments(docs, {
  ids,
  signal: AbortSignal.timeout(30_000),
})
let retriever = store.asRetriever({
  k: 4,
  filter: { source: 'docs' },
})
let results = await retriever.invoke('query', {
  signal: AbortSignal.any([externalSignal, AbortSignal.timeout(5_000)]),
})
```

Методы поиска сохраняют штатные сигнатуры LangChain: `similaritySearch(query, k?, filter?, callbacks?)`, `similaritySearchWithScore(query, k?, filter?, callbacks?)` и `similaritySearchVectorWithScore(vector, k, filter?)`. Для текстового поиска с отменой передавайте `signal` в конфигурацию `retriever.invoke`. `addDocuments`, `addVectors` и `delete` принимают `signal` в существующем объекте параметров; `drop` и `createVectorIndex` — в необязательном аргументе `{ signal }`.

Сигнал действует на весь вызов: получение эмбеддингов, подготовку таблицы, все пакеты и повторы запросов. Отсчёт начинается при создании сигнала; при повторной передаче действует тот же срок. Отменённая операция не начинает следующие записи. Интерфейс LangChain `EmbeddingsInterface` не принимает сигнал отмены, поэтому уже отправленный запрос к модели может продолжать работу. Стор прекращает его ожидание; `close()` не ждёт такой запрос после отмены операции. Отмена записи в YDB не доказывает, что запись не была выполнена; при повторе сохраняйте ID документов.

Ошибки проверки аргументов и состояния используют классы `YDBVectorStoreError`. Ошибки YDB, модели эмбеддингов и значений векторов сохраняют свои исходные типы.

## Фильтрация по метаданным

Для каждой пары ключ-значение стор строит предикат `JSON_VALUE`, а несколько предикатов объединяет через `AND`. Значения фильтра — строки, ключи — относительные пути JSONPath. Ключ `tenant.id` выбирает поле `id` внутри объекта `tenant`, а `'"tenant.id"'` — поле с буквальным именем `tenant.id`.

```typescript
let results = await store.similaritySearch('запрос', 4, {
  source: 'docs',
  lang: 'ru',
})

await store.similaritySearch('query', 4, { 'tenant.id': 'nested-value' })
await store.similaritySearch('query', 4, { '"tenant.id"': 'literal-value' })
```

> **Примечание:** фильтрация по метаданным несовместима с `indexEnabled: true`.

## Стратегии поиска

| Стратегия                         | Сортировка | Лучшее совпадение  |
| --------------------------------- | ---------- | ------------------ |
| `CosineSimilarity` (по умолчанию) | DESC       | максимальный score |
| `InnerProductSimilarity`          | DESC       | максимальный score |
| `CosineDistance`                  | ASC        | минимальный score  |
| `EuclideanDistance`               | ASC        | минимальный score  |
| `ManhattanDistance`               | ASC        | минимальный score  |

```typescript
import { YDBVectorStore, YDBSearchStrategy } from '@ydbjs/langchain'

await using store = new YDBVectorStore(embeddings, {
  connectionString: 'grpc://localhost:2136/local',
  strategy: YDBSearchStrategy.EuclideanDistance,
})
```

## Приближённый поиск ближайших соседей (ANN-индекс)

Создайте индекс `vector_kmeans_tree` для сублинейного поиска на больших таблицах.

```typescript
let store = new YDBVectorStore(embeddings, {
  driver,
  indexEnabled: true,
  indexVectorDimension: 1536, // Размерность вектора модели
})

await store.addDocuments(docs)
await store.createVectorIndex() // построить один раз после начальной загрузки
```

Параметры настройки индекса:

| Параметр                 | По умолчанию               | Описание                                            |
| ------------------------ | -------------------------- | --------------------------------------------------- |
| `indexName`              | `"langchain_vector_index"` | Имя индекса в YDB                                   |
| `indexConfigLevels`      | `2`                        | Глубина дерева (Рекомендуется 1–3)                  |
| `indexConfigClusters`    | `128`                      | Кластеров k-means на уровень (Рекомендуется 64–512) |
| `indexTreeSearchTopSize` | `1`                        | Листовых кластеров при запросе                      |

## Удаление документов

```typescript
// Удалить конкретные документы
await store.delete({ ids: ['id1', 'id2'] })

// Очистить всю таблицу
await store.delete({ deleteAll: true })

// Удалить таблицу целиком (будет пересоздана при следующей записи)
await store.drop()
```

`deleteAll` принимает логическое значение. При `deleteAll: true` стор удаляет все строки.
Пустой массив `ids` без `deleteAll: true` не выполняет запросов.
Если указан `ids`, метод `delete()` отклоняет некорректные ID до подготовки таблицы.

## Переопределение имён колонок

Используйте `columnMap` при подключении к таблице с нестандартной схемой.

```typescript
let store = new YDBVectorStore(embeddings, {
  driver,
  table: 'my_vectors',
  columnMap: {
    id: 'doc_id',
    document: 'doc_text',
    embedding: 'doc_vec',
    metadata: 'doc_meta',
  },
})
```

## Примеры

В репозитории есть готовый пример:

- `examples/langchain` — JavaScript CLI-пример со вставкой, поиском, фильтрацией по метаданным, удалением и демонстрацией стратегий поиска.

```bash
cd examples/langchain
npm install
npm start
```
