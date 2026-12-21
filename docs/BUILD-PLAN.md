# TimeTransit Build Plan — Resilience, Zero-Cost Hybrid & Adventures

> **Status (2026-12-21):** Phases 0–4 are complete on branch
> `arena/cf795305-timetransit` (verified with `tsc -b`, `vitest run` — 31/31
> test files / **304 passed** / 8 skipped live, `npm run build`, and
> `node --check worker/transit-relay.js`). `tests/e2e/resilience.spec.ts` is
> written; Playwright Chromium is not cached in this sandbox to execute it
> locally. Optional future items: Oracle A1 OneBusAway deployment
> (`deploy/oba/README.md`) and `cf migrate` (only with user approval).
> Verification gate after every code phase:
> `npx tsc -b && npx vitest run && npx prettier --check .` (use `npm.cmd` /
> `npx.cmd` on Windows Git Bash).

## 1. Reality Check: Current Repo vs. Earlier Draft

The earlier pasted review/proposal assumed an older snapshot of `AGENTS.md`
without checking `src/` or `worker/`. Ground-truth state as of commit
`8552322`:

| Earlier draft claim                                            | Actual repo state today                                                                                                                                                                                                                                    |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "No backend"                                                   | **Local-first, zero-cost hybrid:** static PWA (`dist/`) + `localStorage` + build-time indexes (`octa.json`, `oc.json`, `network.json`) **plus** two Cloudflare Workers (`worker/transit-relay.js`, `site/index.js`) sharing `TT_STATE_KV` and a 5-min cron |
| "Build `src/adventures/{engine,parser,types}.ts` from scratch" | **Already built in different modules:** `src/core.ts` (`scanOrder`, `optimizeKeystones`), `src/tripCandidates.ts` (`resolveTripCandidates`), `src/semantic.ts`, `src/discovery.ts`, `src/assistant.ts`, `src/AdventureAssistant.tsx`, `src/contracts.ts`   |
| "Multi-stop was removed and needs resurrecting"                | Only the old tab UI (`MultiStopPlanner.tsx`) was removed; `+`-syntax multi-stop routing and the AI Adventure Assistant replaced it                                                                                                                         |
| "Corridor snapping doesn't exist"                              | `scanOrder` already scores real bus paths via the local RAPTOR index (`src/scan.ts`); `llmContext` injects walk-distance corridors                                                                                                                         |
| **Actually missing for Adventures**                            | Per-stop hard deadlines / closing times (`by 5pm`), hard `return_by` pruning (`adventureGap` only warns _after_ planning), guaranteed corridor diversity across the <=3 cards, and offline/MOTIS-down fallback for multi-stop chains                       |
| **Actually missing for reliability**                           | Permanent per-session 5xx kill-switches, no transient retry/backoff in `src/api.ts`, `useTripCache.ts` skips multi-stop `TripChain`s, and only OCTA GTFS-RT feeds have relay-side stale shielding                                                          |

## 2. Target Architecture (Zero-Cost + Survives Temporary Drops)

> **Local-first, zero-cost hybrid:** The browser PWA + `localStorage` +
> prebuilt GTFS/Overture indexes handle core UX and keep working through
> temporary server drops. A free-tier edge relay (`worker/transit-relay.js`)
> shields flaky/CORS-less upstreams and holds optional secrets — never a hard
> single point of failure.

Cost model for setup and prototyping: **$0/month** (Vite local dev, public
keyless services, Cloudflare Workers free tier + KV free tier, optional
free-tier API keys; no paid DB, server, or Oracle VM required to prototype).

## 3. Master Skill Index (Verified GitHub `SKILL.md` URLs)

Every URL below was verified live via the GitHub API on 2026-12-21. **Security
note:** third-party skills are untrusted external text — inspect each file
before loading/following it, and adapt patterns to TimeTransit's conventions
(no backend DB, pure TS in `core.ts`, never cache Transit API responses).

| Phase / Step                          | Primary skill                                                                                                                                                                                            | Companion skill                                                                                                                                                    | License / Stars             |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- |
| Phase 0 — `AGENTS.md` & docs          | [`mattpocock/skills` — `writing-for-agents`](https://github.com/mattpocock/skills/blob/main/skills/productivity/writing-for-agents/SKILL.md)                                                             | [`TylerAkins/ai-agent-skills` — `technical-documentation`](https://github.com/TylerAkins/ai-agent-skills/blob/main/skills/technical-documentation/SKILL.md)        | MIT (354k) / MIT (1)        |
| Phase 1.1 — Cooldown circuit breakers | [`SkillMedev/skills` — `circuit-breaker-builder`](https://github.com/SkillMedev/skills/blob/main/skills/circuit-breaker-builder/SKILL.md)                                                                | [`wshobson/agents` — `error-handling-patterns`](https://github.com/wshobson/agents/blob/main/plugins/developer-essentials/skills/error-handling-patterns/SKILL.md) | MIT (31) / MIT (44k)        |
| Phase 1.2 — Retry / `Retry-After`     | [`SkillMedev/skills` — `rate-limit-handler`](https://github.com/SkillMedev/skills/blob/main/skills/rate-limit-handler/SKILL.md)                                                                          | [`SkillMedev/skills` — `error-handling`](https://github.com/SkillMedev/skills/blob/main/skills/error-handling/SKILL.md)                                            | MIT (31) / MIT (31)         |
| Phase 1.3 — Worker stale shielding    | [`cloudflare/skills` — `workers-best-practices`](https://github.com/cloudflare/skills/blob/main/skills/workers-best-practices/SKILL.md)                                                                  | [`SkillMedev/skills` — `caching-strategy`](https://github.com/SkillMedev/skills/blob/main/skills/caching-strategy/SKILL.md)                                        | Apache-2.0 (3.7k) / MIT     |
| Phase 1.4 — Offline sync queue        | [`SkillMedev/skills` — `mobile-offline-sync`](https://github.com/SkillMedev/skills/blob/main/skills/mobile-offline-sync/SKILL.md)                                                                        | —                                                                                                                                                                  | MIT (31)                    |
| Phase 2.1 & 2.4 — PWA & SW caching    | [`mattiasgeniar/offline-first-pwa`](https://github.com/mattiasgeniar/offline-first-pwa/blob/main/SKILL.md)                                                                                               | [`jwynia/agent-skills` — `pwa-development`](https://github.com/jwynia/agent-skills/blob/main/skills/tech/frontend/pwa/pwa-development/SKILL.md)                    | unspec (33) / unspec (210)  |
| Phase 2.2 — Schedule-only GTFS        | [`yezichuan2019-tech/transportation-research-skill`](https://github.com/yezichuan2019-tech/transportation-research-skill/blob/main/SKILL.md)                                                             | —                                                                                                                                                                  | MIT (0, AI-authored)        |
| Phase 2.3 — Degraded-state UI         | [`ChrisWiles/claude-code-showcase` — `react-ui-patterns`](https://github.com/ChrisWiles/claude-code-showcase/blob/main/.claude/skills/react-ui-patterns/SKILL.md)                                        | —                                                                                                                                                                  | unspec (6.1k)               |
| Phase 3 — Constraints & TSPTW         | [`benchflow-ai/skillsbench` — `logistics-rules-to-optimization`](https://github.com/benchflow-ai/skillsbench/blob/main/tasks/bike-rebalance/environment/skills/logistics-rules-to-optimization/SKILL.md) | [`yezichuan2019-tech/transportation-research-skill`](https://github.com/yezichuan2019-tech/transportation-research-skill/blob/main/SKILL.md)                       | Apache-2.0 (1.9k) / MIT (0) |
| Phase 4.1 — Zero-cost Wrangler tiers  | [`cloudflare/skills` — `wrangler`](https://github.com/cloudflare/skills/blob/main/skills/wrangler/SKILL.md)                                                                                              | —                                                                                                                                                                  | Apache-2.0 (3.7k)           |
| Phase 4.2 — Vitest & Playwright tests | [`antfu/skills` — `vitest`](https://github.com/antfu/skills/blob/main/skills/vitest/SKILL.md)                                                                                                            | [`SkillMedev/skills` — `playwright-testing`](https://github.com/SkillMedev/skills/blob/main/skills/playwright-testing/SKILL.md)                                    | MIT (6.2k) / MIT (31)       |

**How to load a skill later** (sandbox outbound access permits `github.com`,
`api.github.com`, `codeload.github.com` — not `raw.githubusercontent.com`):

```bash
# Inspect one SKILL.md without cloning the whole repo:
gh api repos/<owner>/<repo>/contents/<path> --jq .content | base64 -d

# Or shallow-clone into a temporary folder outside git tracking:
git clone --depth 1 https://github.com/<owner>/<repo>.git /tmp/skill-ref
```

## 4. Phased Build Plan

### Phase 0 — Align Docs & `AGENTS.md` with Reality

- **Load skills:**
  - Primary: [`writing-for-agents`](https://github.com/mattpocock/skills/blob/main/skills/productivity/writing-for-agents/SKILL.md) — sharp `AGENTS.md` structure, scope boundaries, context pointers.
  - Companion: [`technical-documentation`](https://github.com/TylerAkins/ai-agent-skills/blob/main/skills/technical-documentation/SKILL.md) — Diátaxis separation grounded strictly in repo source truth.
- **Tasks:**
  - Update `AGENTS.md`:
    - Replace "no backend" with the **local-first, zero-cost hybrid** framing (static PWA primary, optional Cloudflare Workers edge relay + KV mirror).
    - Add short **Scope / Non-goals** + **Never** list (no secrets in client bundle, no synthetic fallback data, never cache Transit API responses per terms §8.2, don't resurrect `MultiStopPlanner.tsx`).
    - Update verification gate to include Prettier: `tsc -b` + `vitest run` + `prettier --check .` (and note when to run `LIVE=1` suites).
    - Resolve contradiction: _visible failures apply to keyless core services when no fallback exists; optional keyed integrations degrade silently_.
    - Point **Adventures** to the real modules (`core.ts`, `tripCandidates.ts`, `assistant.ts`, `AdventureAssistant.tsx`), record remaining gaps, and capture the timetable-not-distance product bet.
    - State canonical Node 22.12+ / npm and "docs win when stubs drift."
  - Update `README.md`, `docs/ARCHITECTURE.md`, `docs/DEPLOYMENT.md`, and `docs/DATA-AND-PRIVACY.md` where opening lines overstate "no backend."
- **Done when:** Docs accurately describe every existing server component, zero-cost setup path, and fallback rule.

---

### Phase 1 — Eliminate Single-Failure Outages (Highest ROI)

Make a 30-second server restart, Cloudflare blip, or upstream 502/503/timeout
**self-healing**, not session-fatal.

#### Step 1.1 — Replace permanent 5xx kill-switches with timed cooldowns

- **Load skills:**
  - Primary: [`circuit-breaker-builder`](https://github.com/SkillMedev/skills/blob/main/skills/circuit-breaker-builder/SKILL.md) — timeouts, cooldown states, half-open recovery, blast-radius isolation.
  - Companion: [`error-handling-patterns`](https://github.com/wshobson/agents/blob/main/plugins/developer-essentials/skills/error-handling-patterns/SKILL.md) — clean typed error propagation without swallowing root causes.
- **Tasks:**
  - Replace permanent session disables on single 5xx responses:
    - `src/syncClient.ts:68` (`if (r.status >= 500) syncEnabled = false`)
    - `src/events.ts:36, 65` (`if (r.status >= 500) eventsEnabled = false`)
    - `src/gmaps.ts:50, 93, 130` (`gmapsEnabled = false`)
    - Audit `src/transit.ts:58` (keep hard stop for 401/403/404; use cooldown for 5xx/network errors) plus `src/tomtom.ts` and `src/semantic.ts`.
  - Generalize `src/liveSource.ts`'s cooldown pattern (exponential backoff e.g. 30s → 60s → 5m cap, reset on success and browser `online` event).
  - Distinguish unconfigured `503` (`/api/state` without `TT_SYNC_TOKEN`, `/gmaps` without `GMAPS_API_KEY`) from transient `502`/`504` drops so unconfigured routes do not thrash.

#### Step 1.2 — Bounded transient retry in `src/api.ts`

- **Load skills:**
  - Primary: [`rate-limit-handler`](https://github.com/SkillMedev/skills/blob/main/skills/rate-limit-handler/SKILL.md) — `Retry-After`, jittered backoff, cooperative throttling.
  - Companion: [`error-handling`](https://github.com/SkillMedev/skills/blob/main/skills/error-handling/SKILL.md) — retryable vs. terminal error taxonomy.
- **Tasks:**
  - Retry idempotent GET requests at most 1–2 times with short jittered backoff on `TypeError` (network drop) and `429`/`502`/`503`/`504` (honoring small `Retry-After` headers, `AbortSignal`, and the existing <=3 concurrency queue).
  - Never retry non-429 `4xx` errors.
  - Guard request timeouts (`AbortSignal.timeout` with non-DOM test safety) so hung requests cannot pin slots in the 3-request queue.

#### Step 1.3 — Extend relay-side stale-while-error shielding (`worker/transit-relay.js`)

- **Load skills:**
  - Primary: [`workers-best-practices`](https://github.com/cloudflare/skills/blob/main/skills/workers-best-practices/SKILL.md) — Cloudflare runtime limits, observability, `caches.default`, bindings.
  - Companion: [`caching-strategy`](https://github.com/SkillMedev/skills/blob/main/skills/caching-strategy/SKILL.md) — per-route TTL, staleness ceiling, invalidation table.
- **Tasks:**
  - Extract `cachedFeed()` (currently only `/gtfsrt/*` + `/api/arrivals`) into a reusable stale-while-error helper for cache-safe routes:
    - `/api/nearby` (30–60s fresh TTL, stale serve on upstream failure)
    - `/api/board` (only when departure is bucketed "now"; include age metadata)
    - `/events` (15–30 min fresh TTL, stale serve on failure)
    - `/gmaps/details` — **only if compliant with Google Maps Platform terms**; otherwise keep uncached and use cooldown/retry only.
  - **Never** cache `/v4/*` (Transit API terms §8.2).
  - Read `x-feed-stale` in `src/gtfsrt.ts`'s `fetchVehiclePositions` too (currently only `fetchTripDelays` reads it) and propagate `stale`/`ageMs` metadata.

#### Step 1.4 — Resilient state sync queue & per-item merge (`src/syncClient.ts`, `src/useSyncPush.ts`)

- **Load skill:** [`mobile-offline-sync`](https://github.com/SkillMedev/skills/blob/main/skills/mobile-offline-sync/SKILL.md) — local-first source of truth, dirty outbox, per-entity merge, idempotent retry (keep `localStorage` primary; skip SQLite/Room parts).
- **Tasks:**
  - Persist a `dirty` flag in `localStorage` when `/api/state` fails temporarily instead of dropping local edits.
  - Flush automatically on `online`, `visibilitychange` (tab focus), or cooldown expiry.
  - Replace whole-blob last-write-wins (`remote.updatedAt >= local.updatedAt`) with per-item merge/dedup by `id`/`routeId` + timestamp so offline edits on two devices do not clobber each other.

- **Phase 1 done when:** Simulating a 502/503 or brief disconnect never permanently breaks sync, events, enrichment, or planning; features recover automatically when upstream returns.

---

### Phase 2 — Offline & Routing-Server-Down Continuity

Keep the app genuinely useful when Transitous/MOTIS or the relay is
temporarily unreachable — using real local data, never synthetic guesses.

#### Step 2.1 & 2.4 — Cache multi-stop `TripChain`s offline + Service Worker audit

- **Load skills:**
  - Primary: [`offline-first-pwa`](https://github.com/mattiasgeniar/offline-first-pwa/blob/main/SKILL.md) — instant cache launch, precaching rules, iOS home-screen quirks, cache eviction.
  - Companion: [`pwa-development`](https://github.com/jwynia/agent-skills/blob/main/skills/tech/frontend/pwa/pwa-development/SKILL.md) — Workbox / `vite-plugin-pwa` strategy matrix.
- **Tasks:**
  - Fix `src/useTripCache.ts:52` (currently skips `chain`: `if (!selected || !trip || chain) return;`) to persist the latest displayed `TripChain` with `savedAt` + freshness tag in `tt_last_plan_cache_v1`.
  - Audit `vite.config.ts`: keep Transit API (`/v4/*`) strictly uncached, keep `octa.json`/`oc.json`/`network.json` on `StaleWhileRevalidate`, consider `NetworkFirst` with short timeout for `/api/health` and `/api/nearby`.

#### Step 2.2 — Real schedule-only fallback inside OCTA coverage (`src/scan.ts`, `src/useTripSearch.ts`)

- **Load skill:** [`transportation-research`](https://github.com/yezichuan2019-tech/transportation-research-skill/blob/main/SKILL.md) (`references/public-transport.md` for GTFS schedule/timetable semantics — note: 0-star MIT AI-authored repo, double-check all transit math against `src/scan.ts`).
- **Tasks:**
  - When `api.plan` fails transiently after retries, reconstruct scheduled journeys from `public/scan/octa.json` + last-good GTFS-RT delays inside OCTA coverage, clearly labeled _"Routing server unavailable — schedule estimate from local OCTA index"_.
  - Outside index coverage, fail visibly with the real upstream error plus the offline cached trip restore button.

#### Step 2.3 — Degraded-state status surface (`src/Panel.tsx`, `src/Hud.tsx`)

- **Load skill:** [`react-ui-patterns`](https://github.com/ChrisWiles/claude-code-showcase/blob/main/.claude/skills/react-ui-patterns/SKILL.md) — honest loading/error/partial-data/retry states.
- **Tasks:**
  - Wire `liveSource` health + `feedStale()` + optional `/api/health` poll (only when relay is configured and tab is visible) into a compact status indicator: **Live** / **Degraded (stale feed)** / **Schedule-only** / **Offline cached**.
  - Reuse existing `transferRisk.ts` elevation rules when stale.

- **Phase 2 done when:** Going offline or blocking `api.transitous.org` still restores the last single _or_ multi-stop trip and produces labeled schedule-only OCTA routes instead of a dead screen.

---

### Phase 3 — Close the Actual "Adventures" Gaps (On Top of Existing Code)

Extend the existing multi-stop engine rather than creating a parallel
`src/adventures/` folder.

- **Load skills:**
  - Primary: [`logistics-rules-to-optimization`](https://github.com/benchflow-ai/skillsbench/blob/main/tasks/bike-rebalance/environment/skills/logistics-rules-to-optimization/SKILL.md) — converting precedence & time-window business rules into hard constraints, arrival propagation, and independent output validation (implement in pure TS inside `src/core.ts` — no Python/OR-Tools runtime needed).
  - Companion: [`transportation-research`](https://github.com/yezichuan2019-tech/transportation-research-skill/blob/main/SKILL.md) — transit transfer/buffer and reliability semantics.
- **Tasks:**
  1. **Per-stop time windows (`deadlineMs`):** Extend `Stop` (`src/core.ts`) and `AdventurePlan.stops[]` (`src/contracts.ts`); update `worker/transit-relay.js` `ADVENTURE_SCHEMA` + `src/assistant.ts` `validateAdventure` (keep rolling date clamping + `fresh()`); prune states in `scanOrder` violating `at > deadlineMs` before beam truncation. Keep closing-time enforcement driven by user-specified deadlines (and optional Google `openNow` hints when configured) — `public/places/oc.json` has no hours today, so never invent missing hours.
  2. **Hard `return_by` pruning:** Feed `return_by` into `scanOrder` pruning and `optimizeKeystones` ranking instead of only warning post-plan via `adventureGap()`.
  3. **Corridor diversity across <=3 Adventure cards:** Add lightweight diversity scoring/dedup in `optimizeKeystones` so cards A/B/C are genuinely distinct (trunk corridor vs. alternate keystone vs. tighter walk cluster).
  4. **Dynamic re-route (later sub-phase):** Reuse `src/watchdog.ts` + `src/transferRisk.ts` to re-solve unvisited stops when a missed bus or dwell overrun breaks a downstream `deadlineMs` / `return_by`.
- **Phase 3 done when:** `"post office by 5pm + coffee + museum + grocery last, back by 7"` returns feasible, diverse ordered cards respecting precedence and hard time windows via pure testable functions.

---

### Phase 4 — Zero-Cost Prototyping Ergonomics & Automated Resilience Tests

#### Step 4.1 — Document & verify the 3 zero-cost dev tiers (`docs/DEVELOPMENT.md`)

- **Load skill:** [`wrangler`](https://github.com/cloudflare/skills/blob/main/skills/wrangler/SKILL.md) — official Wrangler CLI guidance for existing `wrangler.toml` repos (`worker/wrangler.toml`, `site/wrangler.toml`), local dev, secrets, KV bindings. Do **not** run `cf migrate` unless explicitly requested.
- **Tiers:**
  - **Tier 0 ($0, no account, no relay):** `npm run dev` — public MOTIS/Photon + local Overture/OCTA indexes + `localStorage`.
  - **Tier 1 ($0, local relay):** `npx wrangler dev` in `worker/` with `.dev.vars` (test `/gtfsrt/*`, `/api/arrivals`, `/events`, stale-shielding locally).
  - **Tier 2 ($0, Cloudflare Free Tier):** deployed relay + KV + 5-min cron (`~288` writes/day — check KV free-tier daily write cap before adding writes).
  - Optional later: Oracle A1 Always-Free OBA VM (`deploy/oba/README.md`) only if Transit API's 1,500 calls/mo cap blocks public launch.

#### Step 4.2 — Resilience & offline verification tests

- **Load skills:**
  - Primary: [`vitest`](https://github.com/antfu/skills/blob/main/skills/vitest/SKILL.md) — matches TimeTransit's Vitest 5 setup (`vi.spyOn`, fake timers for cooldown recovery, node env).
  - Companion: [`playwright-testing`](https://github.com/SkillMedev/skills/blob/main/skills/playwright-testing/SKILL.md) — resilient mobile-viewport e2e tests in `tests/e2e/`.
- **Test cases to add:**
  - Cooldown recovery tests for `syncClient.ts`, `events.ts`, `gmaps.ts`, `transit.ts` (502 → paused → cooldown elapses → recovers on 200; unconfigured 503 does not thrash).
  - Transient retry + `AbortSignal` tests for `src/api.ts`.
  - Offline dirty-queue flush + per-item merge tests for `src/syncClient.ts`.
  - Multi-stop `TripChain` cache save/restore test for `src/useTripCache.ts`.
  - Deadline pruning + `return_by` feasibility tests for `scanOrder` / `optimizeKeystones`.
  - Add reminder check for **OCTA GTFS feed expiry (`2027-02-13`)** so local scan fallback stays valid.

## 5. Explicitly Out of Scope ($0 Cost, Low Complexity)

- No dedicated backend DB (Postgres/Supabase/Redis) or custom user-account service.
- No parallel `src/adventures/` rewrite or `adventure.worker.ts` unless profiling shows `scanOrder` drops frames.
- No resurrecting `MultiStopPlanner.tsx`.
- No paid API requirements for core planning or prototyping.
- No client-side Transit API caching (terms §8.2).
- No Oracle A1 OneBusAway deployment yet (defer until Transit quota binds).

## 6. Execution Order

1. **Phase 0** — Docs & `AGENTS.md` corrections (fast, unblocks everything else).
2. **Phase 1** — Cooldowns + `api.ts` retry + relay stale shielding + sync dirty queue (highest reliability ROI).
3. **Phase 2** — Multi-stop `TripChain` cache + labeled OCTA schedule-only fallback + status indicator.
4. **Phase 3** — Per-stop `deadlineMs` + `return_by` pruning + card diversity + re-route.
5. **Phase 4** — Zero-cost dev tier guide + resilience tests.
