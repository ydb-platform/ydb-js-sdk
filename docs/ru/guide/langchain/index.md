---
title: LangChain — YDB Vector Store
description: 'YDB VectorStore для LangChain.js: KNN-поиск, фильтрация по метаданным и приближённый поиск ближайших соседей.'
---

# LangChain `@ydbjs/langchain`

Интеграция [YDB](https://ydb.tech) для [LangChain.js](https://js.langchain.com) — `VectorStore` на базе YDB с поддержкой KNN-поиска.

## Установка

Требуется Node.js `>=20.19.0`.

```bash
npm install @ydbjs/langchain @langchain/core@^1.1.29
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

### Общий QueryClient

В ветке v6 точка входа `@ydbjs/query/client` доступна начиная с `@ydbjs/query` 6.4.

Передайте `queryClient`, чтобы векторный поиск и остальные запросы приложения использовали один пул сессий. Общим клиентом и драйвером управляет приложение. Сначала закройте все сторы, затем клиент и последним драйвер. В примере ниже `await using` задаёт такой порядок при выходе из блока.

```typescript
import { Driver } from '@ydbjs/core'
import { QueryClient } from '@ydbjs/query/client'

using driver = new Driver('grpc://localhost:2136/local')
await using queryClient = new QueryClient(driver)
await using store = new YDBVectorStore(embeddings, { queryClient })

await store.similaritySearch('векторный поиск в YDB', 4)
```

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

```typescript
await store.addDocuments(docs, { ids: ['source-a', 'source-b'] })
await store.addVectors(vectors, docs, { ids: ['source-a', 'source-b'] })
```

Повторная вставка с тем же ID заменяет документ (`UPSERT`). Это правило применяется и к ID, которые передаёт LangChain `index()` через `RecordManager`.

`addDocuments` передаёт все тексты модели эмбеддингов за один вызов. `batchSize` задаёт число документов в одной записи в YDB, по умолчанию 32.
Пакеты обрабатываются последовательно и фиксируются отдельно.
Если поздний пакет завершится с ошибкой, уже записанные документы останутся в таблице.
При внутреннем повторе записи сгенерированные UUID сохраняются. Чтобы повторный вызов записал те же документы, передайте стабильные ID.

Методы `addVectors` и `similaritySearchVectorWithScore` принимают готовые векторы в виде `number[]` и `Float32Array`. При включении индекса укажите в `indexVectorDimension` размерность вектора вашей модели. При смене модели используйте таблицу с совместимыми эмбеддингами.

## Поиск по сходству

```typescript
// Возвращает Document[]
let docs = await store.similaritySearch('текст запроса', 4)

// Возвращает [Document, score][]
let scored = await store.similaritySearchWithScore('текст запроса', 4)

// Поиск по готовому вектору эмбеддинга
let vectorResults = await store.similaritySearchVectorWithScore(queryVector, 4)
```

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
Если документ был сохранён с `Document.id: ''`, удалить эту строку можно вызовом `store.delete({ ids: [''] })`.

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
