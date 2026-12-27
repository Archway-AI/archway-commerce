import { and, gt, notInArray } from "drizzle-orm";
import { returnLines, returns } from "../db/schema.ts";

// Closing preserves the claim on retained units. A fully removed line is history.
export const claimsReturnedUnits = notInArray(returns.status, ["declined", "canceled"]);
export const claimedReturnLine = and(claimsReturnedUnits, gt(returnLines.quantity, 0));
