import { pgDb } from "../lib/db.js";
import { makeDelete } from "../lib/handlers.js";

export const POST = makeDelete(pgDb);
