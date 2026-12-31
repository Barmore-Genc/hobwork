---
title: Server data, routing and local state in hob UIs
description: TanStack Query for server data and offline writes, TanStack Router for screen addresses, Zustand with zundo and persist for local state.
category: ui
---

# Server data, routing and local state

Hob UIs share one set of libraries, all in the platform dependency set: TanStack Query, TanStack Router and Zustand (with zundo and zustand's `persist`). Do not write another fetch cache, refresh timer, router or copy of a server answer.

## What owns what

- **TanStack Query** owns server data: loading, caching, refreshing on focus, reconnect and on an interval, invalidation after a change, retries for reads, and changes that wait while offline.
- **TanStack Router** owns the screen and its address. Every screen and every item has a path (no `#`), so links, notifications, Spotlight and Shortcuts open exactly there and Back works.
- **Zustand** owns local state only, what the server does not have: open sheets, selected rows, busy flags, a draft, the label designer's design. Never copy a server answer into a Zustand store; read it with a Query hook.

## Setup

- `api` from `@hobwork/sdk/browser` is the request function: it adds the session and CSRF header and throws `RouteError`. Queries and mutations call it; there is no other HTTP client.
- One `QueryClient` per app. In `defaultOptions.queries`, set `staleTime` for how long a list may show without asking again, keep `refetchOnWindowFocus: true` and `refetchOnReconnect: true`, and use `retry` for transient read failures. Set `refetchInterval` per query that polls, never globally.
- An app that queues writes offline wraps itself in `PersistQueryClientProvider` with `createSyncStoragePersister({ storage: window.localStorage })`. All apps wrap in the router's `RouterProvider`, with the `QueryClient` in the router context.
- Screen tests use a fresh `QueryClient` with `retry: false` and `gcTime: 0`, so nothing leaks between tests.

## Queries and changes

- Query keys name the data (`['spools']`, `['spool', id]`, `['queue', filter]`) so invalidation can name a list or one row.
- After a successful change, invalidate the keys it touched with `invalidateQueries`; do not refetch lists by hand.
- A change that should feel instant writes an optimistic answer with `onMutate` and restores the old one in `onError`.
- While a new copy loads, screens keep showing the last data, never an empty screen, and say when it is old ("Offline. Showing what was saved at 9:42.").

## Writes while offline

- Mutations that can wait use `networkMode: 'offlineFirst'`. Set a mutation `gcTime` long enough to survive a restart, persist the paused mutations through the same persister (`dehydrateOptions.shouldDehydrateMutation: (m) => m.state.isPaused`), and call `resumePausedMutations()` on startup and when the connection returns. That is the W18 queue: waiting changes survive closing the app and go out when the connection returns.
- A waiting change says it is waiting ("Will save when you're back online") and is never shown as saved.
- Things that cannot wait or cannot be undone (sending, buying, deleting) are refused offline with a plain reason, not queued.
- Hobwork does not dedupe a repeated request yet, so a retry of a change whose answer was lost can run twice. Only queue changes that are safe to repeat or that the person can see and undo.
- Offline behavior needs a test with a faked failed fetch and an offline event; break the test once.

## Routing

- Use code-based route trees (`createRootRoute`, `createRoute`, `createRouter`) with `basepath: '/'`. No Vite plugin is needed. Params and search are typed; validate search in code.
- Routes are paths on the app origin; the host serves `index.html` for extensionless paths. Keep the paths the app's intents, share targets and `native.links.onOpened` use.
- Tests use memory history.

## Local state, undo and persistence

- `persist` from `zustand/middleware` keeps local state across a refresh and a restart: `name` is versioned per app (`labels.designer.v1`), `partialize` keeps only what should survive, and `version` with `migrate` handles a shape change. `createJSONStorage(() => localStorage)` suits small state; anything bigger uses a small async storage adapter (IndexedDB) with `getItem`, `setItem` and `removeItem`.
- `persist` is for local working state (a draft, an editor's design), never for server data. A restored local edit is still unsaved until the server answers.
- Undo and redo of local editing uses `zundo`'s `temporal` middleware. It snapshots the store; its `partialize` limits which fields are tracked.
- Undo of a server change is not zundo's job: the route says how to undo it and the Undo button calls that route.
- Persist the state, not the undo history: wrap `persist` inside `temporal` so a refresh restores the state and starts a fresh history, and cover that order with a test.
