---
type: Fixed
summary: "The Git check before a commit lets full-length placeholders of keys through with Dodd 0.66.3 too, and names each key once."
---

## What changed

- Dodd 0.66.3 has its own patterns for npm, Google, Telegram and Anthropic keys. The exception for placeholders (a row of x, "example", "your") covered only the pack's patterns, so a placeholder as long as a real key was refused.
- A key that two patterns recognize is shown in one line, no longer in two.
