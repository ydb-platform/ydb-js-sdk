---
'@ydbjs/drizzle': minor
---

Choose `mode: 'date'` for JavaScript Date or `'string'` for ISO text on Date, Date32, Datetime, Datetime64, Timestamp and Timestamp64. Temporal remains the default. Calendar dates correspond to midnight UTC. Instant strings require a Z or UTC offset and are returned in UTC. Datetime inputs require whole seconds. Date mode rounds timestamp reads down to milliseconds and generates millisecond-aligned values with `.defaultNow()`. Use string or Temporal for exact comparisons against externally written microseconds.
