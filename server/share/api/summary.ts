import { pgDb } from "../lib/db.js";
import { makeSummary } from "../lib/handlers.js";

export const GET = makeSummary(pgDb);
