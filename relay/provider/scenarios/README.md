# Provider scenarios

Run `sh build.sh` in this directory with Blood 0.0.26, clang and lld as in
`.github/workflows/relay.yml`. Load `dist/scenarios.wasm` with
`WebAssembly.instantiate(bytes, {})`. The host supplies mock responses and
splits SSE bytes; the module has no imports.

Pass `seed` and zero-based `index` as unsigned 32-bit JS numbers. Save both
to replay a case. `scenario_count()` returns 60. The workerd driver checks
the range and coverage of the tuples it actually executes and replays.

| Export (seed, index) | Values in order from 0 |
| --- | --- |
| `scenario_provider` | Zen, Claude, ChatGPT |
| `scenario_split` | Whole stream, bytewise, irregular chunks, split event delimiters |
| `scenario_fault` | Tool loop, HTTP 401, HTTP 429, truncation, duplicate tool |

Every 60 consecutive indices visit all 3 × 4 × 5 combinations once. Each seed
selects one of 60 starting positions and four strides coprime to 60, so seeds
repeat modulo 240. The tool loop attempts 12 reads on whole streams and 13
on split event delimiters. Only 12 may dispatch. Failed attempts retry with the
scheduled split, including when the initial HTTP failure had no SSE body.
