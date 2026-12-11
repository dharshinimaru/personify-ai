import { pgDb } from "../lib/db.js";
import { makeIngest } from "../lib/handlers.js";

export const POST = makeIngest(pgDb);
