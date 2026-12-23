import { Context, Effect, Layer } from "effect";
import { RequestRuntime } from "sveltekit-effect/server";
export class Database extends Context.Service<Database, { identity: string }>()(
	"fixture/Database",
) {}
export const integration = RequestRuntime.make();
export const DatabaseLive = integration.retain(
	Layer.effect(Database, Effect.succeed({ identity: "retained" })),
);
class Locals extends Context.Service<Locals, App.Locals>()("fixture/Locals") {}
export const Server = integration
	.withDefaults(DatabaseLive)
	.withRequestContext((event) => Context.make(Locals, event.locals));
export const read = Effect.gen(function* () {
	yield* Locals;
	return (yield* Database).identity;
});
