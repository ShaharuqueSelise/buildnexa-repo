# Blocks data gateway refuses nested `id` fields (found 9 Dec 2026)

## What happens

From the browser, `POST https://blocksapi.slsblx.com/data/v4/gateway` fails for any query whose **answer** contains a nested object (or a list of objects) with a field called `id` **next to another field**.
- DevTools shows the request as 403.
- The response has no `Access-Control-Allow-Origin` header, so the browser reports a CORS error (`MissingAllowOriginHeader`) and the app never sees the body.
- It is the same from `https://dbldiu.slsblx.com:5173` (local) and `https://dbldiu-etezp.slsblx.com` (Blocks Release). It worked on 8 Dec; nothing changed in the app or the data.
- Since this week Data runs under Blocks OS. The banner says old addresses forward to os.seliseblocks.com until 20 December.

## Minimal reproduction (signed in, cookie session, project key D3bc8723b437142b0bb2ac286f5169d06)

| Selection on `getProjects { items { ItemId settings { punchChecklists { … } } } }` | Result |
|---|---|
| `id` | 200 |
| `name items` | 200 |
| `id name` | blocked (403, no CORS header) |
| `id items` | blocked |
| `id name items` | blocked, for every project, even ones whose list is empty |
| `templateId: id name items` (GraphQL alias) | **200** |

The same applies to `getPunchItems { items { checklist { id text done … } } }`: blocked as written, 200 with `entryId: id`.
- The words alone don't trigger it: the same text in a GraphQL comment passes.
- The preflight (OPTIONS) passes for all origins.
- Top-level `ItemId` is not affected.
- Server-side Function calls to the same gateway (service credential) still work, for example the punch Function's list, which reads the same fields.

## Workaround in the app

- `src/features/projects/projectsApi.ts`: `punchChecklists { templateId: id … }`, renamed back in `withTemplateIds`.
- `src/features/punch/punchApi.ts`: `checklist { entryId: id … }`, renamed back in `loadRows`.

Remove both aliases once Blocks fixes the gateway.

## For the Blocks team

Please check what in the Blocks OS data path (WAF, response filter, GraphQL post-processing) rejects an answer containing nested `"id"` keys next to other keys. It returns 403 without CORS headers, so browser apps only see a CORS failure.
