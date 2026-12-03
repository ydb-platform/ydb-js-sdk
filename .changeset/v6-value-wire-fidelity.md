---
'@ydbjs/value': patch
---

Preserve UUID words, nested optional presence and empty collection schemas when binding YDB values. Infer dates, binary data and explicit values inside lists as for standalone inputs. Decode TzDate, TzDatetime and TzTimestamp as TZDate in the timezone declared by YDB.
