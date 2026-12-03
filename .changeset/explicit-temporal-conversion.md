---
'@ydbjs/value': major
'@ydbjs/query': major
'@ydbjs/drizzle-adapter': patch
---

Return Temporal objects for dates, timestamps and intervals in Value and Query, including nested and streamed results. Remove the temporal mode option. Timestamps preserve YDB microseconds. Raw results and zoned date-only values retain their original representations.

Use the global Temporal implementation supplied by the runtime or application. On Node.js 22 and 24 start the process with `--harmony-temporal` or initialize an application polyfill. Node.js 26 provides Temporal by default. Drizzle schema columns preserve their declared Date and numeric results. Pass a bigint to Drizzle when writing Interval64 microseconds outside the safe integer range.
