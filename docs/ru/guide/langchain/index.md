---
title: LangChain — поиск по документам в YDB
description: 'Запись документов LangChain в YDB, точный и приближённый векторный поиск, BM25 и гибридное ранжирование.'
---

# LangChain `@ydbjs/langchain`

[YDB](https://ydb.tech) хранит документы [LangChain.js](https://js.langchain.com), метаданные и эмбеддинги в одной строковой таблице.
Для записи и поиска используйте `YDBVectorStore`. Если сервису нужно только читать готовую таблицу, подойдёт `YDBRetriever`.
Оба адаптера работают через `SearchCollection` из `@ydbjs/search`. В приложении достаточно импортировать их из `@ydbjs/langchain`.

## Установка

Требуется Node.js `^22.23.5 || ^24.22.3 || >=26.13.1`.

```bash
npm install @ydbjs/langchain@alpha @ydbjs/core@alpha @ydbjs/query@alpha @langchain/core@^1.1.29
```

Для примеров с OpenAI установите `@langchain/openai` и задайте `OPENAI_API_KEY`.
В [локальном примере](#примеры) векторы вычисляются в коде. Ключ API не нужен.

## Быстрый старт

Хранилище создаёт таблицу при первой непустой записи. Для поиска, удаления строк и создания индексов таблица должна уже существовать. Для точного векторного поиска индекс не нужен.

```typescript
import { OpenAIEmbeddings } from '@langchain/openai'
import { YDBVectorStore } from '@ydbjs/langchain'

let connectionString = 'grpc://localhost:2136/local'
let embeddings = new OpenAIEmbeddings({ model: 'text-embedding-3-small' })

await using store = new YDBVectorStore(embeddings, {
  connectionString,
  table: 'search/knowledge',
})

await store.addDocuments([
  { id: 'backup', pageContent: 'Восстановление из копии', metadata: { source: 'manual' } },
  { id: 'snapshot', pageContent: 'Восстановление из снимка', metadata: { source: 'faq' } },
])

let retriever = store.asRetriever({ k: 2 })
let docs = await retriever.invoke('восстановить данные', { timeout: 5000 })

console.log(docs.map((doc) => doc.pageContent))
```

Метод `invoke()` возвращает массив `Document[]` в порядке ранжирования YDB и сохраняет идентификаторы, тексты и метаданные документов.
Пока приложение использует результат `store.asRetriever()`, хранилище должно оставаться открытым.

### Путь к таблице

В `table` передайте путь к таблице. Начальный `/` задаёт абсолютный путь в YDB. Без него YDB отсчитывает путь от базы из `connectionString`.
Например, при подключении к `grpc://localhost:2136/local` пути `search/knowledge` и `/local/search/knowledge` ведут к одной таблице.
При передаче `driver`, `queryClient` или `sql` относительный путь отсчитывается от базы этого подключения.

## Как выбрать режим поиска

| Поиск                  | Через хранилище                                                  | `mode` в `YDBRetriever` | Нужный индекс                  | Фильтр по метаданным |
| ---------------------- | ---------------------------------------------------------------- | ----------------------- | ------------------------------ | -------------------- |
| Точный векторный       | `asRetriever()` с настройками по умолчанию                       | `knn`                   | Не нужен                       | Да                   |
| Приближённый векторный | `asRetriever()` при `indexEnabled: true`                         | `ann`                   | Векторный                      | Нет                  |
| BM25                   | `asRetriever({ searchType: 'fulltext' })`                        | `fulltext`              | Полнотекстовый с ранжированием | Да                   |
| Гибридный              | `asRetriever({ searchType: 'hybrid' })` при `indexEnabled: true` | `hybrid`                | Оба                            | Нет                  |

В `YDBRetriever` укажите `k` от 1 до 4096. По умолчанию в выдаче до 4 документов.
В гибридном режиме YDB объединяет результаты BM25 и векторного поиска по позициям документов с помощью алгоритма RRF. Числовой оценки в выдаче нет.
Перед запуском проверьте, поддерживает ли ваш кластер полнотекстовые индексы с ранжированием и `HybridRank`.

### Создание индексов

Откройте ту же таблицу с моделью, которая использовалась для загрузки данных.
Перед построением векторного индекса загрузите репрезентативную выборку документов. При каждой записи дерево не переобучается.
На время построения приостановите запись, если на сервере не включено согласованное построение векторных индексов.

```typescript
await using indexed = new YDBVectorStore(embeddings, {
  connectionString,
  table: 'search/knowledge',
  indexEnabled: true,
  indexVectorDimension: 1536,
})

let signal = AbortSignal.timeout(120_000)

await indexed.createFullTextIndex({ signal })
await indexed.createVectorIndex({ signal })

let lexical = indexed.asRetriever({
  searchType: 'fulltext',
  filter: { source: 'manual' },
  k: 5,
})

let hybrid = indexed.asRetriever({ searchType: 'hybrid', k: 5 })

let matches = await lexical.invoke('копии', { timeout: 5000 })
let passages = await hybrid.invoke('восстановление из копии', { timeout: 5000 })
```

Если нужен только BM25, достаточно вызвать `createFullTextIndex()` на обычном хранилище. Сам полнотекстовый поиск не вызывает модель эмбеддингов.
Индексы создаются независимо. Если при построении истёк таймаут, проверьте состояние индекса перед повтором.

| Параметр хранилища       | По умолчанию                        | Назначение                           |
| ------------------------ | ----------------------------------- | ------------------------------------ |
| `fullTextIndexName`      | `langchain_fulltext_index`          | Имя индекса BM25 по тексту документа |
| `indexName`              | `langchain_vector_index`            | Имя векторного индекса               |
| `indexVectorDimension`   | Обязателен при `indexEnabled: true` | Число координат вектора              |
| `indexConfigLevels`      | `2`                                 | Глубина дерева                       |
| `indexConfigClusters`    | `128`                               | Число кластеров на уровне            |
| `indexTreeSearchTopSize` | `1`                                 | Ширина поиска по дереву              |

### Чтение существующей таблицы

`YDBRetriever` работает только на чтение. Он не создаёт таблицу и индексы.
Подготовьте таблицу LangChain и нужные индексы заранее. Для BM25 сервису не нужна модель эмбеддингов.

```typescript
import { YDBRetriever } from '@ydbjs/langchain'

await using retriever = new YDBRetriever({
  connectionString: 'grpc://localhost:2136/local',
  table: '/local/search/knowledge',
  mode: 'fulltext',
  filter: { source: 'manual' },
  k: 5,
})

let pipeline = retriever.pipe((docs) => docs.map((doc) => doc.pageContent))
let passages = await pipeline.invoke('копии', { timeout: 5000 })
```

Для режимов `knn`, `ann` и `hybrid` передайте `embeddings` с методом `embedQuery`.
Используйте ту же модель, метрику и имена индексов, что и при загрузке. Если колонки названы иначе, укажите `columnMap`.

```typescript
await using reader = new YDBRetriever({
  connectionString,
  table: 'search/knowledge',
  mode: 'hybrid',
  embeddings,
  k: 5,
})

let hits = await reader.invoke('восстановление из снимка', { timeout: 5000 })
```

## Подключение и закрытие ресурсов

В конструктор хранилища или отдельного `YDBRetriever` передайте ровно один параметр подключения.
Используйте `await using` или вызовите `await store.close()` либо `await retriever.close()` при завершении работы.

| Параметр                | Что закрывает адаптер                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------- |
| `connectionString`      | Сначала свой пул, затем драйвер. Только в этом варианте можно задать `driverOptions`. |
| `driver`                | Свой пул. Драйвер закрывает приложение.                                               |
| `sql` или `queryClient` | Ничего. Общий пул и драйвер закрывает приложение.                                     |

Если приложение уже вызывает `query(driver)`, передайте полученный SQL-тег, чтобы использовать тот же пул сессий.

```typescript
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'

using driver = new Driver('grpc://localhost:2136/local')
await using sql = query(driver)
await using store = new YDBVectorStore(embeddings, { sql, table: 'search/knowledge' })

await store.similaritySearch('восстановить данные', 4)
```

Операции адаптера сами получают сессию. Вызывайте их вне обработчиков `sql.do()`, `sql.begin()` и `sql.transaction()` того же клиента.
Сначала закройте адаптер, затем общие ресурсы. При закрытии хранилище отклоняет новые операции и ждёт завершения уже начатых, включая загрузку документов.

## Статические методы

Метод `YDBVectorStore.fromDocuments(docs, embeddings, { connectionString })` создаёт хранилище и записывает документы.
Для записи в существующую таблицу без вызова `CREATE TABLE` используйте `YDBVectorStore.fromExistingTable(embeddings, { connectionString, table: 'search/knowledge' })`.

Если функция создаёт хранилище через `await using`, дождитесь результата `invoke()` до выхода из функции.

```typescript
async function search(question: string) {
  await using store = YDBVectorStore.fromExistingTable(embeddings, {
    connectionString,
    table: 'search/knowledge',
  })

  return await store.asRetriever().invoke(question)
}
```

## Вставка документов

```typescript
await store.addDocuments(docs, { ids: ['source-a', 'source-b'] })
await store.addVectors(vectors, docs, { ids: ['source-a', 'source-b'] })
```

У `options.ids` приоритет перед `Document.id`. Если оба варианта отсутствуют, хранилище генерирует UUID.
Каждому документу должна соответствовать одна непустая строка ID. В одном вызове `addDocuments()` или `addVectors()` ID должны быть уникальны независимо от `batchSize`.
Повторная запись существующего ID заменяет строку. Это правило действует и для ID, которые передаёт LangChain `index()` через `RecordManager`.
Проверка идентификаторов проходит до обращения к модели и подготовки таблицы.
В `fromTexts()` передайте один объект метаданных для всех текстов или массив из одного объекта на каждый текст.

`batchSize` ограничивает число документов в одном запросе к модели и в одной записи в YDB. По умолчанию в пакете 32 документа.
Методы `addDocuments()` и `addVectors()` автоматически разбивают документы на партии до 4096 строк и 8 МиБ. В расчёт входят идентификаторы, тексты, сериализованные метаданные и упакованные векторы.
Если размерность неизвестна, для первого запроса адаптер резервирует место под максимально допустимый вектор для каждого документа. Дальше он использует фактическую размерность.
Если документ не помещается даже с минимальным вектором, адаптер отклоняет его до вызова модели. Если всё зависит от размерности, адаптер отправляет документ отдельно и проверяет размер перед записью.
Перед запросом к модели `addDocuments()` сохраняет текст и сериализует метаданные текущей партии документов. Некорректные данные JSON прерывают обработку партии до запроса к модели.
До завершения вызова сохраняйте данные последующих пакетов неизменными. Пакеты обрабатываются последовательно и фиксируются отдельно.
При ошибке очередного пакета уже записанные документы останутся в таблице.
При внутренних повторах UUID сохраняются. Чтобы повторный вызов записал те же документы, передайте стабильные ID.

Используйте одну модель на таблицу и векторы одинаковой размерности с конечными координатами. Для косинусной метрики нужны ненулевые векторы.
При включённом индексе размерность векторов при записи и поиске должна совпадать с `indexVectorDimension`.

### Проверка модели и размерности

В новых таблицах хранилище записывает в атрибуты формат и размерность вектора из первой партии документов.
Чтобы различать модели одной размерности, задайте `embeddingModel` со стабильным именем и версией модели при создании таблицы. Передавайте то же значение при повторном открытии и векторном поиске через `YDBRetriever`.
Для поиска, записи и удаления по ID нужны права на чтение схемы. Адаптер сверяет одноколоночный первичный ключ через `DescribeTable`. Для операций с векторами он также проверяет параметры векторных колонок.
Если открыть таблицу через `fromExistingTable()` с `indexEnabled: true`, адаптер сверит параметры векторов до запроса к модели. Если размерность неизвестна, для проверки понадобится первый вектор.
Для внешней таблицы без атрибута векторов опустите `embeddingModel`. По векторному индексу можно проверить размерность. Для проверки модели нужен атрибут с её идентификатором.
После внешней замены таблицы откройте новый экземпляр адаптера.

## Поиск по сходству

Текст запроса должен содержать хотя бы один непробельный символ.

```typescript
let docs = await store.similaritySearch('восстановить данные', 4)
let scored = await store.similaritySearchWithScore('восстановить данные', 4)
let vectorResults = await store.similaritySearchVectorWithScore(queryVector, 4)
```

Методы с суффиксом `WithScore` возвращают массив пар `[Document, score]`.
При `k: 0` эти методы поиска по сходству возвращают пустой массив без запроса к модели и без обращения к таблице.

### Разнообразие результатов с MMR

Когда несколько ближайших документов повторяют друг друга, используйте стандартный режим LangChain `mmr`.
YDB выбирает кандидатов по заданной векторной метрике. В том же запросе YDB сравнивает каждого кандидата с запросом и уже выбранными документами по косинусному сходству.

```typescript
let retriever = store.asRetriever({
  searchType: 'mmr',
  k: 4,
  searchKwargs: { fetchK: 20, lambda: 0.3 },
})

let passages = await retriever.invoke('восстановить данные')
```

`fetchK` задаёт число кандидатов от `k` до 256. По умолчанию это большее из 20 и `k`.
Чем ближе `lambda` к 1, тем важнее сходство с запросом. При значениях ближе к 0 важнее различия между результатами. По умолчанию `lambda` равна 0.5.
Для MMR нужны ненулевые векторы. LangChain получает только отобранные документы.

## Фильтрация по метаданным

При точном векторном и полнотекстовом поиске адаптер сравнивает скалярные значения JSON как текст. Фильтру `{ revision: '1' }` соответствуют и число `1`, и строка `"1"`. Несколько условий объединяются через `AND`.
Путь `tenant.id` выбирает вложенное поле, а `'"tenant.id"'` — один ключ с точкой в имени.
Передавайте обычный объект с перечисляемыми строковыми ключами и строковыми значениями. Адаптер отклоняет геттеры, сеттеры, неперечисляемые свойства и символьные ключи. Маски, индексы массивов и вызовы методов в путях не допускаются.

```typescript
let results = await store.similaritySearch('копия', 4, {
  source: 'manual',
  'tenant.id': 'docs',
})
```

При `indexEnabled: true` векторный поиск использует ANN и отклоняет фильтры по метаданным. Полнотекстовый поиск на том же хранилище по-прежнему принимает фильтр.

## Отмена и ограничения времени

```typescript
let signal = AbortSignal.any([externalSignal, AbortSignal.timeout(5000)])
let docs = await retriever.invoke('восстановить данные', { signal })
```

Передавайте `signal` в параметрах `addDocuments`, `addVectors`, `delete`, `drop`, `createFullTextIndex` и `createVectorIndex`.
Retriever использует сигнал из `invoke`, в том числе внутри `RunnableSequence`.
При повторном использовании одного сигнала для нескольких вызовов действует общий срок.
После отмены адаптер прекращает ожидание эмбеддингов. Если провайдер не поддерживает отмену, уже отправленный запрос может продолжить работу.
Отменённая запись могла завершиться на сервере. Перед повтором проверьте, не перезапишете ли вы чужие изменения.

Ошибки проверки аргументов и состояния хранилища используют классы `YDBVectorStoreError`. Ошибки YDB и модели сохраняют свои исходные типы.

## Стратегии поиска

| Стратегия                         | Сортировка | Лучшее совпадение      |
| --------------------------------- | ---------- | ---------------------- |
| `CosineSimilarity` (по умолчанию) | DESC       | максимальная оценка    |
| `InnerProductSimilarity`          | DESC       | максимальная оценка    |
| `CosineDistance`                  | ASC        | минимальное расстояние |
| `EuclideanDistance`               | ASC        | минимальное расстояние |
| `ManhattanDistance`               | ASC        | минимальное расстояние |

```typescript
import { YDBSearchStrategy } from '@ydbjs/langchain'

await using distances = new YDBVectorStore(embeddings, {
  connectionString,
  strategy: YDBSearchStrategy.EuclideanDistance,
})
```

## Переопределение имён колонок

По умолчанию хранилище использует таблицу `langchain_vectors`.
В новых таблицах все четыре колонки имеют ограничение `NOT NULL`. Первичный ключ `id` и текст `document` имеют тип `Utf8`, вектор `embedding` — `String`, метаданные `metadata` — `Json`.
Совместимые строки без `NULL` во внешних таблицах остаются доступны. Адаптер не меняет схему существующих таблиц.
Если колонки названы иначе, укажите их физические имена в `columnMap`.

```typescript
await using store = YDBVectorStore.fromExistingTable(embeddings, {
  connectionString,
  table: 'search/my_vectors',
  columnMap: {
    id: 'doc_id',
    document: 'doc_text',
    embedding: 'doc_vec',
    metadata: 'doc_meta',
  },
})
```

## Удаление документов

При вызове `delete({ ids })` хранилище разбивает большие списки на части до 4096 ID и удаляет их в одной транзакции с общим сигналом отмены.
Это работает и при инкрементальной индексации LangChain. Лимиты транзакций YDB по-прежнему действуют.
Запись новых документов, удаление старых и обновление `RecordManager` выполняются отдельно.

`store.delete({ ids: ['backup'] })` удаляет указанные документы. При пустом массиве ID без `deleteAll: true` запросов к YDB не будет.
`store.delete({ deleteAll: true })` удаляет все строки. `store.drop()` удаляет таблицу вместе с индексами.
Перед удалением таблицы дождитесь завершения всех операций с ней.

Автоматического удаления таблицы нет. Старый параметр `dropExistingTable` вызывает ошибку конфигурации.
Если хотите удалить таблицу, явно вызовите `await store.drop()`.
Параллельные вызовы `drop()` дожидаются одной операции. После удаления при следующей записи можно создать таблицу заново. Индексы нужно будет построить отдельно.
Если исход удаления неизвестен, проверьте состояние таблицы. Хранилище возвращает ошибку, пока вы явно не повторите удаление или не откроете новый экземпляр.

## Примеры

Из корня репозитория с установленными зависимостями запустите пример на тестовой базе с правами на создание таблиц и индексов.
Пример создаёт временную таблицу, сравнивает результаты BM25, ANN и гибридного поиска и удаляет таблицу.

```bash
npm run build -- --filter=@ydbjs/examples-langchain...
YDB_CONNECTION_STRING=grpc://localhost:2136/local npm run retrieval --workspace=examples/langchain
```

Для примера с OpenAI в `examples/langchain/index.js` нужен `OPENAI_API_KEY`. Он удаляет демонстрационные таблицы, поэтому запускайте его только на тестовой базе.
