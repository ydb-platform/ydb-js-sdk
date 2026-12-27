---
'@ydbjs/value': patch
---

Reject malformed UUIDs to prevent queries from matching a valid key when the input contains extra characters.
`new Uuid(text)` and `bigIntsFromUuid(text)` now throw `TypeError` for invalid input, including cases that previously raised a buffer `RangeError`.
Both still accept 32 hexadecimal digits in any case, with standard `8-4-4-4-12` grouping or without dashes.
