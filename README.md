# sveltekit-effect

`sveltekit-effect` connects native Effect programs and Layers to SvelteKit's
server request lifecycle. Use it in server loads, actions, endpoints, hooks and
remote functions, while keeping service requirements visible in your Effect
types and supplying dependencies through ordinary `Effect.provide`.

A SvelteKit application often needs both long-lived services, such as a database
pool, and services specific to one request, such as an authenticated session.
The package gives those services distinct lifetimes: retain fully supplied
Layers for the application's lifetime, and provide request Layers wherever you
execute a program. Layers can come from server modules, hooks or typed locals;
the application chooses how to compose them.

`RequestRuntime.make()` provides a request hook, an Effect runner and retained
Layer ownership. Install the hook around server work, then call `Server.runPromise(program)`
to await an Effect at any point in a handler. Use `Server.handler` when the whole
callback returns an Effect, or `Server.for(event)` to bind execution explicitly.
All three share the same lifecycle and dependency checks. Optional typed defaults
save repeated provision of common services without hiding an unsatisfied
requirement from TypeScript.

The integration also:

- Shares retained Layer dependencies using Effect's native memoization, and
  releases them when the integration is disposed.
- Interrupts running Effects when the request aborts or its callback finishes,
  and waits for their finalizers before completing the request boundary.
- Connects native Effect spans to SvelteKit's OpenTelemetry context when server
  tracing is enabled, using the application's existing telemetry provider.
- Offers private environment adaptation that preserves types and wraps defined
  values in `Redacted`, plus a native ConfigProvider bridge for raw env strings.
- Provides separate development HMR and adapter-node shutdown helpers.

The package wraps execution and resource ownership. Your application still
chooses its service graph, error-to-response handling, telemetry exporters and
configuration sources. Effects remain ordinary Effects, and Layers remain
ordinary Layers; no AST transform or custom Vite plugin is required.

The supported Effect range is `>=4.0.0 <4.2.0`. Library compatibility is tested
with Effect `4.0.0`, `4.0.7` and `4.1.2`, while SvelteKit integration fixtures use
Effect `4.0.0` with SvelteKit `2.66.0` and `3.0.1`.

The OpenTelemetry integration is unstable under
[Effect's stability policy](https://github.com/Effect-TS/effect/blob/effect%404.1.2/MIGRATION.md#unstable-module-system),
which permits breaking changes in minor releases. Both `effect` and
`@effect/opentelemetry` are peer dependencies with the range `>=4.0.0 <4.2.0`.
Install matching versions of these two packages; the peer ranges alone do not
ensure that their versions match. For example:

```sh
npm install sveltekit-effect effect@4.1.2 @effect/opentelemetry@4.1.2 @opentelemetry/api@1.9.0
```

`@opentelemetry/api` is also a peer dependency (`>=1.9.0 <2`) so the application
owns its telemetry API. Development versions remain pinned for reproducible
checks, and CI tests matching Effect/OpenTelemetry pairs at `4.0.0`, `4.0.7` and
`4.1.2`. Widen the supported range only after checking each new minor release.

Execution is scoped to awaited server callbacks; streaming,
live queries and detached background work are outside the current lifecycle.
The server runtime uses `Promise.withResolvers`; Node deployments require Node 22
or newer, and other runtimes must provide that API.

## Getting started

```ts
// src/lib/server/effect.ts (use your application's server alias)
import { RequestRuntime } from "sveltekit-effect/server";
import { DatabasePoolLive } from "./database";

export const integration = RequestRuntime.make();
export const DatabaseLive = integration.retain(DatabasePoolLive);
export const Server = integration.withDefaults(DatabaseLive);
```

```ts
// hooks.server.ts
import { integration } from "$lib/server/effect";
export const handle = integration.handle;
```

Compose this handle before callbacks that execute Effects using SvelteKit's
`sequence`. Retention accepts only fully supplied Layers: first-request inputs
must never become application dependencies. Default Layers also must be closed.
`withDefaults` returns a new runner and does not imply retention. Ordinary
`Effect.provide` retains its ordinary execution scope and overrides defaults.

```ts
// +page.server.ts
import type { PageServerLoad } from "./$types";
import { Server } from "$lib/server/effect";
export const load = Server.handler(({ params }) =>
	getThing(params.id).pipe(Effect.map((thing) => ({ thing }))),
) satisfies PageServerLoad;

// data.remote.ts
export const getThingRemote = query(
	IdSchema,
	Server.handler((id) => getThing(id)),
);
```

The core uses the current request only for execution ownership. Explicitly
provided Layers can come from server imports, hooks, locals or any normal Effect
composition. No public application runtime or service registry is required.

On platforms without AsyncLocalStorage, capture before any await:

```ts
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async (event) => {
	const { runPromise } = Server.for(event);
	await somethingElse();
	return { thing: await runPromise(getThing(event.params.id)) };
};
```

`handler` captures at callback entry. Remote events share ownership through
`locals`, not event-object identity. Calling outside an admitted request fails.
`runRequest(event, callback)` is the lower-level boundary for hosts and tests.

## Prerendering and browser code

A prerendered server load can use the same request hook and executor. Kit runs
the load during the build, so the build environment must supply its services.
Only return public data suitable for static HTML. Build-time services and request
context are never transferred to the browser.

Keep the server entry point in server-only modules. Browser components can use
Kit's generated remote clients and page data directly. Client-side Effect work
needs its own lifetime independent of a server request.

## Request context and handlers

Use `Server.withRequestContext(event => Context.make(Identity, event.locals.auth))`
to supply an existing value from middleware. Each execution reads the bound
event synchronously, even when `for(event)` preceded authentication. Projections
compose in order. Later values override earlier ones and defaults for the same
key. Explicit provision inside the program takes precedence. Request context
is unavailable during default or retained Layer construction. Keep resources
that need finalizers in ordinary scoped Effects or Layers.

Both `runPromise` and `handler` require a handled program error channel. Pipe
through `Effect.result` to inspect expected failures after execution. Defects,
interruption and default Layer acquisition failures can still reject the Promise.
Await or return the Promise from each invocation. Detached work is interrupted
when the request ends, and callers must handle its rejection.

```ts
export const getThing = query(
	IdSchema,
	Server.handler("getThing", function* (id) {
		const things = yield* Things;
		return yield* things
			.get(id)
			.pipe(Effect.catchTag("Missing", () => Effect.sync(() => error(404, "Thing not found"))));
	}),
);
```

Handlers accept an Effect-returning callback or a generator, optionally preceded
by a span name. With Kit tracing enabled, a named handler opens one host span
around execution. Redirects, validation issues and 4xx responses preserve Kit
control flow without recording exceptions. Inner spans report their own exits.

Existing `createIntegration()` consumers can keep the callable `effect` runner.
To migrate, use `RequestRuntime.make()`, call `withDefaults` on the runtime
directly, and replace `effect(program)` with `program.pipe(Server.runPromise)`.

## Building and supplying Layers

Build services using native Effect Layers. This example assumes your database
module exports asynchronous `connectDatabase` and a `DatabaseConnection` type
with `getThing` and `close` methods:

```ts
// src/lib/server/database.ts
import { Context, Effect, Layer } from "effect";
import { connectDatabase, type DatabaseConnection } from "./database-driver";

export class Database extends Context.Service<Database, DatabaseConnection>()("app/Database") {}

export const DatabasePoolLive = Layer.effect(
	Database,
	Effect.acquireRelease(
		Effect.tryPromise(() => connectDatabase()),
		// The owning scope closes the connection, including after failed acquisition
		// of another service in the same graph.
		(database) => Effect.promise(() => database.close()),
	),
);

export const getThing = (id: string) =>
	Effect.gen(function* () {
		const database = yield* Database;
		return yield* Effect.tryPromise(() => database.getThing(id));
	});
```

Supply a service's construction dependencies before retaining it. A shared Layer
identity lets multiple retained graphs reuse its acquisition:

```ts
// ThingsLive requires Database; both retained graphs share DatabasePoolLive.
export const ThingsLive = integration.retain(
	ThingsServiceLive.pipe(Layer.provide(DatabasePoolLive)),
);
export const ReportsLive = integration.retain(
	ReportsServiceLive.pipe(Layer.provide(DatabasePoolLive)),
);
export const Server = integration.withDefaults(Layer.merge(ThingsLive, ReportsLive));
```

Request services remain explicit. For example, a hook can construct a session
Layer using an application's `Session` service and store it in typed locals:

```ts
// hooks.server.ts
import { sequence } from "@sveltejs/kit/hooks";
import { Layer } from "effect";
import { integration } from "$lib/server/effect";
import { Session, readSession } from "$lib/server/session";

export const handle = sequence(integration.handle, async ({ event, resolve }) => {
	// Declare sessionLayer in App.Locals with this Layer's service type.
	event.locals.sessionLayer = Layer.succeed(Session, await readSession(event));
	return resolve(event);
});
```

```ts
// +page.server.ts
import type { PageServerLoad } from "./$types";
import { Effect } from "effect";
import { Server } from "$lib/server/effect";
import { getAccount } from "$lib/server/accounts";

export const load: PageServerLoad = async (event) => {
	const { runPromise } = Server.for(event);
	const account = await runPromise(getAccount().pipe(Effect.provide(event.locals.sessionLayer)));
	return { account };
};
```

There is no required locals layout. Merge several request Layers with
`Layer.merge`, or provide them separately with `Effect.provide`. Remotes can
obtain locals through `getRequestEvent()` from `$app/server` and use the same
provision pattern. Keep request Layers outside `integration.retain`.

## Lifecycle

`retain` is lazy. It acquires once per integration and shares dependencies by
Layer identity using Effect's native memoization. `dispose` stops admission,
interrupts active Effects, waits for whole request callbacks and their finalizers,
then closes all retained runtimes. Do not await disposal inside an active request.
Application startup probes belong in application Layers; prewarm a retained Layer
with ordinary Effect execution from the server init hook if readiness is required.

Use `sveltekit-effect/dev` to register `import.meta.hot` cleanup, independently of
the production adapter. `sveltekit-effect/node` registers adapter-node's shutdown
callback and returns an unregister function. Process-level telemetry flush/shutdown
ordering is application policy.

Register HMR cleanup in the server module that creates the integration:

```ts
// src/lib/server/effect.ts
import { registerDevelopmentLifecycle } from "sveltekit-effect/dev";
import { RequestRuntime } from "sveltekit-effect/server";
import { DatabasePoolLive } from "./database";

export const integration = RequestRuntime.make();
export const DatabaseLive = integration.retain(DatabasePoolLive);
export const Server = integration.withDefaults(DatabaseLive);

// Replacing this module drains the old generation and releases retained services.
registerDevelopmentLifecycle(import.meta.hot, integration);
```

Vite's `dispose` callback starts asynchronous cleanup; it does not serialize new
module evaluation behind that cleanup. Allow old and new service generations to
briefly overlap. The dev helper uses no Node APIs and can also be used when your
production target is Workers; register the Node shutdown helper only for
adapter-node hosts.

Workers must only retain services valid across requests. Isolate termination has
no guaranteed disposal callback. Request-owned platform handles must stay local.

Streaming, live queries and detached background work are intentionally excluded.
The request boundary interrupts pending work when its callback returns. Returning
an unresolved Effect Promise for streaming is unsupported in this version.

## Configuration and tracing

`privateEnv(() => environment)` from `sveltekit-effect/config` wraps every
defined private value in `Redacted`, preserving inferred value types, optional
properties and existing Redacted values. Supply the private env object from your
chosen SvelteKit static or dynamic module; Kit 3 parsed values retain their types.
Read dynamic values at the scope where they are needed.

```ts
const config = privateEnv(() => env);
// Unwrap only at the boundary that needs the underlying value.
const port = Redacted.value(config.PORT);
```

`configLayer(() => rawEnvironment)` separately bridges raw string values to the
native Effect ConfigProvider at Layer acquisition time. Native Config decoding
continues to work normally; use `Config.redacted` when decoding secrets there.

When `event.tracing.enabled` is true, execution automatically uses the host's
OpenTelemetry provider and parents native Effect spans to the active OTel span,
falling back to SvelteKit's current span. Sampling flags and trace state are
preserved. Use ordinary `Effect.withSpan` to name operations. The package installs
no SDK or exporter and creates no automatic operation span.

`RequestRuntime.make({ decorate })` accepts a requirement-preserving Effect
transformation for application logging context or other execution policies.
`sveltekit-effect/otel` exports `TracingLive` for explicitly instrumented work
outside requests. Expected failures should be handled before running the program;
the package does not map them into HTTP errors.

## Development

Built with Vite+. Run `vp install`, `vp check`, `vp test run`, and
`vp run build`. Type checks include negative requirements tests. Runtime tests
cover shared retention, ordinary provision and overrides, derived remote events,
concurrency, interruption and failed acquisition cleanup.

GitHub Actions runs `vp check` on pushes and pull requests. It checks formatting,
lint and TypeScript through the existing type-aware Vite+ configuration; the
`check` script delegates to that same command.

## Compatibility fixtures

The `fixtures/kit2` and `fixtures/kit3` apps validate generated route types,
whole-handler Effects, prerendered HTML, SSR and remote HTTP calls. Build the package with `vp run build` first. Install each fixture with
`vp install` (use `--force` to refresh a previous local package copy), then run `vp run test:fixtures` from this repository. Their pinned
pnpm configuration ensures Kit and Vite+ share one Vite runtime.

For a local consumer, build and pack this package with `vp run build` and
`vp exec npm pack`, then install that tarball using `vp add`. A source-directory
symlink can introduce a second Svelte/Kit type identity from development
dependencies; the packed artifact exercises the actual published layout.

Server exports include Svelte's export condition so the host bundles the
`$app/server` virtual import. No AST plugin or custom Vite plugin is required.

## License

[MIT](./LICENSE).

## Releasing

Update the package version and lockfiles, run the checks and compatibility matrix,
then commit and push the release changes. Create an annotated `v<version>` tag on
that exact commit and push the tag. The GitHub Release workflow verifies the
version, checks and builds the library, and creates a release with generated notes
and a package tarball. npm publication remains a separate manual step; publish the
release tarball with `npm publish <tarball> --access public` and verify its registry
metadata. Keep the tag, GitHub Release, and npm package tied to the same source
commit.
