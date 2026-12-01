---
'@ydbjs/value': patch
---

Encode and decode Interval as integer microseconds using the signed 64-bit field. Reject values outside the YDB Interval range. Preserve the millisecond fraction of TzTimestamp and the Double element type and precision of Float64Array parameters, including empty arrays.
