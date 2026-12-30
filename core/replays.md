# Core history replays

Run `blood test --engine native -k 'history:' --seed 0` from the root with Blood 0.0.26. Replace `--seed 0` with `--seeds 256` for a sampled sweep. These are deterministic histories, not proofs. The generated input is synthetic. The archive host uses the public GateLog codecs; it does not test SQLite durability or any external provider.

Smallest input sequences to isolate the regressions:

| History | Seed | Reduced input and expected observation |
| --- | --- | --- |
| Delayed results | 0 | Prompt → four read-only rounds → fifth round using 25,000 tokens. Persist only on round four. The next nonzero usage crosses the token threshold. |
| Delayed results | 0 | After one tool batch, deliver a result with the current call ID but a previous operation ID. It must not settle the new call. Two identical call IDs in one response must dispatch nothing. |
| Delayed results | 0 | Deliver a Chat usage-only frame (31 input, 7 output). Include it in the report. Steer, cancel and start a new prompt: no old instruction. Send one Gemini tool per frame and complete in reverse order: keep distinct IDs and original order. |
| Delayed results | 0 | Persist two external calls → complete one → restore with changed effects → recover the other. `not_dispatched` is a definite error, `unknown` is uncertain, and `recovered` keeps its body. Never issue a second tool operation. |
| Archived restarts | 0 | Send a prompt whose two clipping boundaries split UTF-8 characters. Keep at most four original bytes per token plus the exact omission and retrieval markers. Reopen the saved bytes, repeat the prompt, compact with a two-turn window and redeliver at both sides of the cutoff. |
| Competing leases | 0 | Post → claim at 100 for 10 → settle or heartbeat at 110. Reject without changing the board. Reject a cap below the running count. A second cancel cannot rewrite the first reason. |
| Competing leases | 21 | Post with two attempts → claim → expire → reclaim → complete. Return the successful result without the first attempt's error. |
| Competing leases | 35 | Leave an expired unrelated task, post a pending task labelled `bot-0`, then assign ID `bot-0`. Claim only the new task and preserve the existing tasks. |
| Editing shared files | 0 | Write a file, then list or grep with `../src`. Reject instead of returning all files. With a 16-byte inline limit, edit `find` to `expanded-contents`; the CAS upload must receive all 17 bytes. |

Before retirement, both the original and replacement checks failed when allowing an extra claim, ignoring the owner, skipping an epoch, dropping a handoff result, leaking dead blobs, bypassing quota, replacing the byte total with the last file size, shifting grep line numbers, removing the omission marker, corrupting spill parts, disabling frame compression, rejecting delta 2, duplicating chunks, retaining expired IDs or recording harness inputs. The CLI boundary covers provider routing and exact 2 MiB storage boundaries separately.
