# Tests

Run all tests:

```
npm test
```

No extra packages are needed: the tests use Node's built-in test runner and run the TypeScript
sources directly (Node 22.6 or newer; the database tests need Node 22.13 or newer and are skipped otherwise). `register.mjs` and `loader.mjs` only teach Node the `@/` path alias.

| File | What it checks |
|---|---|
| `checker.test.ts` | Answer checking: accepted variants, typos ("almost correct"), find-the-error, free writing |
| `exercises.test.ts` | The exercise bank: unique ids, well-formed items, every item accepts its own correct answer, English texts |
| `diagnostic.test.ts` | Adaptive diagnostic: staircase, no repeats, level estimate rises with ability |
| `studyPlan.test.ts` | Four-week plan, week progress, recommended start level, lesson focus |
| `progressTrend.test.ts` | "Before / after" comparison by topic |
| `learning.test.ts` | Streak, statistics, spaced repetition, daily lesson selection |
| `mistakes.test.ts` | Mistakes notebook: closing after three correct answers in a row, re-opening after a mistake |
| `i18n.test.ts` | Russian and English texts: same keys, same {values}, nothing empty |
| `auth.test.ts` | Sign-in: genuine and forged Cloudflare Access passes, keys cache, fail-closed settings, developer sign-in |
| `security.test.ts` | Requests from other sites, content type, size limit, safe responses |
| `sync.test.ts` | Cloud sync: push and pull on the real SQL, last write wins, duplicates, isolation of users, statement budget |
| `worker.test.ts` | The Worker entry point: sign-in gate, routes, request checks, error answers |
| `migrations.test.ts` | Cloud database: the real SQL migrations applied to an empty SQLite database, constraints, user isolation, sync log |
| `vocabulary.test.ts` | Vocabulary: seed words, boxes and review dates, practice sessions, exercises |
| `content.test.ts` | English texts of Reading, Listening, Writing, Speaking |

Not covered: screens (React) and the IndexedDB storage layer, which need a browser environment.
