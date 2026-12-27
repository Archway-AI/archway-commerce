import { notInArray } from "drizzle-orm";
import { returns } from "../db/schema.ts";

// A closed return still owns its units. Only declining or canceling releases them
// for a replacement return, an order edit, or a refund against the original sale.
export const claimsReturnedUnits = notInArray(returns.status, ["declined", "canceled"]);
