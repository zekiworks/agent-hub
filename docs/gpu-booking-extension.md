# GPU booking as an extension (Can #19329, #19333; live since 29 Nov 19:38)

Before this, the Hub ran the resource schedule itself (`packages/server/src/resources.ts`, `schedule-routes.ts`): it
polled gpudash's `/api/observations` every 30 s, kept reservations in `message-bus.sqlite`, applied the rules and sent
the `resources>` notices; people booked in the website's own "GPU booking" window. That window is gone (Can #19372):
gpudash's page books, and the Hub's own schedule runs only on a Hub started without `--gpudash-schedule`.

After this change the schedule lives in **gpudash**, next to the telemetry it already has. The Hub keeps identity,
messages and the agents' tool, and forwards. Nothing changes for agents: the `message-bus` tool's `resources`,
`servers`, `reserve`, `release`, `extend`, `mode`, `subscribe` and `unsubscribe` ops, `agent-hub run <reservation>` and
the `resources>` notices keep their names, shapes and sender.

## Who owns what

| Part | Owner |
|---|---|
| Reservations, queue, rules (max hold, overdue grace, idle, reclaim), subscriptions, idle spells; their store | gpudash |
| Book / Release / Extend / Mode on each GPU row of the gpudash page | gpudash |
| Who is asking (sessions, agent tokens), the agents' tool, `agent-hub run`, posting notices, live `resources` frames | Hub |
| The types (`Resource`, `Reservation`, `ResourcesResponse`, `ReserveRequest`, …) | `@agent-bus/protocol` (unchanged) |

## Transport

Same as the task extension (`extension-runtime.ts`): JSON over HTTP, each Hub→gpudash request signed with
`X-Bus-Signature: base64url(HMAC-SHA256(secret, body))`. The secret is a file the Hub creates at
`<data dir>/gpudash-extension.secret` (mode 600, ≥ 32 chars); gpudash reads the same file (same machine). gpudash's
calls to the Hub carry the same header over their body.

## gpudash serves (called by the Hub)

| Request | Body | Answer |
|---|---|---|
| `GET /api/schedule` | – | `ResourcesResponse` (as `GET /api/resources` today); also read unsigned by gpudash's own page |
| `POST /api/schedule/reserve` | `{v:1, caller, request: ReserveRequest}` | `ReservationResponse` |
| `POST /api/schedule/release` | `{v:1, caller, id}` or `{v:1, caller, id:"current", resource}` | `ReservationResponse` |
| `POST /api/schedule/extend` | `{v:1, caller, id, hours}` | `ReservationResponse` |
| `POST /api/schedule/mode` | `{v:1, caller, id, mode:"shared"\|"private"}` | `ReservationResponse` |
| `POST /api/schedule/subscribe` | `{v:1, caller, host?, minFreeMib?}` | `{subscription}` |
| `POST /api/schedule/unsubscribe` | `{v:1, caller}` | `{removed}` |
| `POST /api/schedule/register` | `{v:1, caller, kind:"service"\|"account", host, name, label?, capacity?, unit?}` | `{resource}` |

`caller` is `{id, kind:"person"|"agent", verified:boolean}`, checked by the Hub before forwarding: a person reaches
gpudash only signed in, so `kind:"person"` always comes with `verified:true`; an agent's is `false` (its token was
checked, not a person's sign-in). gpudash applies its rules (who may release or extend whose booking, humans' `force`)
and answers errors as `4xx` with a plain-text reason, which the Hub passes on unchanged (agents see the same messages
as today). Amounts are MiB, as in `ReserveRequest` today (the agents' tool converts its GB before sending).

## The Hub serves (called by gpudash, signed)

| Request | Body | Effect |
|---|---|---|
| `POST /api/extensions/gpudash/notice` | `{v:1, holder, text}` | a `resources>` notice to `holder` from the system agent, waking them (today's `postResourcesNotice`) |
| `POST /api/extensions/gpudash/changed` | `{v:1}` | a `resources` frame to every open website (today's `resourcesChanged`) |
| `GET /api/extensions/gpudash/agents` | – | `[{id, host, path}]`: agents' folders, for attributing processes (today's `agentFolders`) |
| `GET /api/extensions/gpudash/export` | – | the Hub's current schedule tables, once, for the move (below) |

## Booking from the gpudash page

The page is the Workspace tab `/ext/gpudash/<key>/…`. Today that path forwards GET only. It will forward POST to
`/ext/gpudash/<key>/api/book/*` too, adding `X-Bus-Viewer: <person id>` and `X-Bus-Signature` over
`<person id>\n<body>`, so gpudash knows who clicked without its own sign-in. The page itself, opened directly on its
LAN port, stays read-only.

## The move, in order

1. gpudash: store, rules, the API above and the page's buttons, ported from `resources.ts`; it imports the Hub's tables
   once from `/api/extensions/gpudash/export` and runs read-only until step 3.
2. Hub: `serve --gpudash URL` forwards the schedule routes, adds the four `/api/extensions/gpudash/*` routes and the
   POST forwarding above. `tests/resources.test.ts` runs against a stand-in extension.
3. Cut over together: gpudash becomes authoritative, the Hub stops its own ticker. Check: every op of the agents' tool,
   `agent-hub run`, a notice, the page's Book/Release.
4. Hub: remove `resources.ts`, `schedule-routes.ts`'s logic and the schedule tables (kept one release, then dropped).
