# Model discovery during a busy refresh

**005 · 2026-12-31 · Proposed**

A busy fingerprint route can hide the adapter that supplied a model’s tool evidence. Falling through to a generic model list would replace the server identity and discard that evidence. A failed model list can also look like a successful empty inventory.

Discovery stops on HTTP 429 or 503 and reports saturated health. Transport failure, HTTP 408, 425 and other 5xx responses except 501 report down. The probe uses its existing `unreachable` result with the reason in `health` and `detail`. Optional fingerprint routes can still decline with 404, 405 or 501. The adapter’s own health checks still interpret their routes, including llama-server’s 503 while loading.

The cache keeps the last verified fingerprint and its learned facts. The next ordinary refresh checks identity again without a retry loop. A busy server contributes no live model rows. Mesh advertisements skip incomplete ports and keep healthy peers. Background tool checks consider only models in a successful current inventory.

A successful empty list removes models from the live inventory. A confirmed change of fingerprint retires the old evidence, pending tool checks and their cooldowns. A late answer reports the original server as unreachable and leaves the replacement free to answer its own check, even for the same model name.

Discovery calls `remember` to establish a new fingerprint. `store` rejects tool observations for a different fingerprint, even when the answer arrived just before the change. The cache format and chat requests stay unchanged.
