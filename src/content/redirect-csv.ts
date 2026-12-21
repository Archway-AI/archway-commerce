import { WriteError } from "../admin/input.ts";
import { parseCsv } from "../importer/csv.ts";

export const REDIRECT_HEADERS = ["Redirect from", "Redirect to"] as const;

export function parseRedirectCsv(csv: string) {
  let records: string[][];
  try {
    records = parseCsv(csv, { keepBlankRows: true });
  } catch (error) {
    throw new WriteError(422, error instanceof Error ? error.message : "Invalid CSV.");
  }
  const headerIndex = records.findIndex(row => row.length > 0);
  const columns = records[headerIndex]?.map((value) => value.trim());
  const from = columns?.indexOf(REDIRECT_HEADERS[0]) ?? -1;
  const to = columns?.indexOf(REDIRECT_HEADERS[1]) ?? -1;
  if (columns?.length !== 2 || from < 0 || to < 0) {
    throw new WriteError(422, 'The CSV must have the columns "Redirect from" and "Redirect to".');
  }
  return records.flatMap((cells, index) => index <= headerIndex || cells.length === 0 ? [] : [{
    number: index + 1,
    path: cells[from] ?? "",
    target: cells[to] ?? "",
    error: cells.length === 2 ? null : "Expected two columns. Quote values containing a comma.",
  }]);
}
