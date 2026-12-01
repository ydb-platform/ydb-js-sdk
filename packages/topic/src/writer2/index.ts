import { TopicWriter as CurrentWriter, type Writer2Options } from '../writer/writer.js'

/** @deprecated Import `TopicWriter` from `@ydbjs/topic` and use `producer` instead of `producerId`. */
export let TopicWriter = CurrentWriter
/** @deprecated Import the `TopicWriter` type from `@ydbjs/topic`. */
export type TopicWriter = CurrentWriter
/** @deprecated Use `TopicWriterOptions` from `@ydbjs/topic/writer` with `producer` instead of `producerId`. */
export type TopicWriterOptions = Writer2Options
export const MAX_BATCH_SIZE = 50n * 1024n * 1024n
export const MAX_PAYLOAD_SIZE = 48n * 1024n * 1024n
export const DEFAULT_GARBAGE_COUNT_THRESHOLD = 1000
export const DEFAULT_GARBAGE_SIZE_THRESHOLD = 100n * 1024n * 1024n
