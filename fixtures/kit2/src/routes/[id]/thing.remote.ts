import { query } from "$app/server";
import { Server, read } from "../../effect.server";
export const remoteThing = query(
	Server.handler("remoteThing", function* () {
		return yield* read;
	}),
);
