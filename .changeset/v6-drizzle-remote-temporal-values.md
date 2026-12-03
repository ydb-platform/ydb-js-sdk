---
'@ydbjs/drizzle-adapter': patch
---

Return native Date and numeric microseconds when remote executors supply existing YDB Date, Datetime, Timestamp and Interval values to mapped selections.
