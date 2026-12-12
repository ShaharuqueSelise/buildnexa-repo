# Blocks firewall (Azure Application Gateway) blocks normal API use (found 9 Dec 2026)

## Summary

Since 9 Dec 2026 a web application firewall in front of `blocksapi.slsblx.com` rejects ordinary requests with **403 Forbidden** (HTML page signed `Microsoft-Azure-Application-Gateway/v2`). It reads harmless text in the request body as an attack. Two things break for us:

1. **Data gateway reads** whose GraphQL text contains `{ id <another field>`: the firewall takes `id` for the Unix `id` command.
2. **Saving Function code** (`blocks logic function save`): the firewall rejects JavaScript itself, so no Function can be updated at all.

It worked on 8 Dec. Nothing changed in the app or the data. Since this week Data runs under Blocks OS (the banner says old addresses forward to os.seliseblocks.com until 20 December).

## 1. Data gateway: `{ id name }` is blocked

`POST https://blocksapi.slsblx.com/data/v4/gateway`, from the browser and from Functions.
- The 403 page has no `Access-Control-Allow-Origin` header, so a browser reports a CORS error (`MissingAllowOriginHeader`) and the app never sees the body.
- A Function sees `gateway 403: {}` (the body is HTML, not JSON).
- Same from `https://dbldiu.slsblx.com:5173` (local) and `https://dbldiu-etezp.slsblx.com` (Blocks Release).

Reproduction: the text only has to be somewhere in the JSON body, signed in or not. Each line below was sent as `{"query":"query { __typename }","variables":{"code":"<text>"}}`.

| Text in the request body | Result |
|---|---|
| `{ id name }`, `{id name}`, `{ id text }` | **403 firewall** |
| `punchChecklists { id name items }` | **403 firewall** |
| `; id name`, `\| id x`, `$(id x)` | **403 firewall** |
| `{ id }`, `items { id }`, `{ name id items }`, `{ id, name }`, `{ id: 1 }` | passes |
| `{ templateId: id name items }` (GraphQL alias) | passes |

So: `{`, then `id`, then a space and another word. This looks like the OWASP rule set's Unix command injection rule.

Real queries that broke:
- `getProjects { items { settings { punchChecklists { id name items } } } }`
- `getPunchItems { items { checklist { id text done … } } }`

## 2. Function save: JavaScript is blocked

`blocks logic function save <id> --dir functions/projects --yes` (CLI 0.11.0) answers:

```
FUNCTION_FORBIDDEN  Blocks API 403 Forbidden: <html> … Microsoft-Azure-Application-Gateway/v2 …
```

- Happens for `projects` (93 KB) and `punch` (124 KB).
- Happens even when saving the **exact code that is already deployed** (exported with `function source`, saved back unchanged). So it is not our change.
- It is not the size: a 160 KB body of plain text passes.
- `function deploy` still answers `deployed: true`, but it deploys the old working copy. The CLI dry run cannot show the problem.

Text that the same firewall rejects (same test as above):

| Text | Result |
|---|---|
| `${b}`, `` `a${b}` ``, ``const q = `get${schema}s`;`` (any JavaScript template literal with `${…}`) | **403 firewall** |
| `package.json` (also inside a comment) | **403 firewall** |
| `` `abc` ``, `await fetch(url)`, `a.json()`, `throw new Error("x")`, `const a = 1;` | passes |

Every Function has `${…}` in it, so no Function code can be saved.

## Effect on Buildnexa (9 Dec 2026)

- Company admin, PM, superintendent, document controller read the gateway from the browser. Fixed in the app by aliasing (below). Local app works; the hosted Dev site needs a redeploy of the web app.
- Designer, subcontractor, owner viewer get their data through the `projects` Function (`workspace` action), which sends `punchChecklists { id name items }` and gets the 403. **They see endless loading.** The fix is written in `functions/projects` and `functions/punch` but **cannot be uploaded** until the firewall lets Function saves through.

## Workaround in our code

- `src/features/projects/projectsApi.ts`: `punchChecklists { templateId: id … }`, renamed back in `withTemplateIds`.
- `src/features/punch/punchApi.ts`: `checklist { entryId: id … }`, renamed back in `loadRows`.
- `functions/projects/index.js`, `functions/punch/index.js`: the same aliases, renamed back by `renameId` (not deployed yet, see above).

Remove the aliases once Blocks fixes the firewall.

## For the Blocks team

Please exclude the request body of these paths from the firewall's command injection and restricted-file rules (or switch those rules to detection only):
- `/data/v4/gateway` (GraphQL text is not a shell command);
- `/logic/v4/Functions/Save` (the body is source code by design).

A 403 from the firewall should also carry CORS headers, or browser apps only see a CORS failure.
