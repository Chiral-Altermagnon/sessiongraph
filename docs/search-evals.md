# Turn a missed search into a regression case

Keep the **original query**, including typos, and the filters from MCP `search_sessions` or HTTP `GET /v1/search`. Once you find the right conversation, copy its full `hits[].session.id`. If you need help locating it, give your coding assistant the original request and a distinguishing detail such as a date, project, file, or decision.

From the repository root, replace the example query and ID:

```sh
pnpm eval:search add 'why did my parcel disappear' 'codex:full-session-id'
```

If the request had filters, include them as typed JSON. `--top` is the worst acceptable rank (1–10, default 5).

```sh
pnpm eval:search add 'parcel tracking' 'codex:full-session-id' --filters '{"source":"codex","since":"2026-01-01","mode":"hybrid"}' --top 3
```

The command prints a case number. Replace `1` below with that number.

```sh
pnpm eval:search --case 1 --verbose  # Inspect the expected session and first three titles
pnpm eval:search --case 1 --keyword  # Compare without meaning-based results
pnpm eval:search                    # All cases
pnpm eval:search --check            # Exit nonzero if any rank misses its goal
pnpm eval:search --list             # Show the file location and saved requests with IDs
```

The runner calls the shared agent search handler against a read-only library. It scores the first 10 results regardless of the original page size. Use text searches, without `like` or `cursor`. Hybrid uses the current local semantic index when available. Check the reported mode and index coverage when comparing runs. New imports and changed settings can affect rank.

`top1`, `top5` and `top10` count queries where the expected ID appeared within that many results. MRR@10 averages `1 / rank`, counting a miss as zero. A different but relevant conversation still counts as a miss for this targeted test.

Cases are local JSON lines in `search-evals.jsonl` next to the library database. They contain queries, filters, expected IDs and goals. Edit or delete lines there to correct or remove cases; these entries persist independently of session purges. `--list` and `--verbose` reveal private details. Use invented examples in repository tests.
