import { Result } from "effect";
import { addDays, daysBetween, parseIsoDate, type IsoDate } from "../../shared/date";

export const OURA_COLLECTIONS = [
  "daily_activity",
  "daily_cardiovascular_age",
  "daily_readiness",
  "daily_resilience",
  "daily_sleep",
  "daily_spo2",
  "daily_stress",
  "enhanced_tag",
  "heartrate",
  "personal_info",
  "rest_mode_period",
  "session",
  "sleep",
  "sleep_time",
  "tag",
  "vO2_max",
  "workout",
] as const;

export type OuraCollection = (typeof OURA_COLLECTIONS)[number];

export const FILE_DAYS = 16;
export const MAX_SPAN_DAYS = 30;

const COLLECTION_SET = new Set<string>(OURA_COLLECTIONS);

export const isCollection = (value: string): value is OuraCollection => COLLECTION_SET.has(value);

const DATED = OURA_COLLECTIONS.filter((name) => name !== "personal_info");

const melbourneDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Australia/Melbourne",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export const melbourneToday = (now: number) => {
  const formatted = melbourneDay.format(new Date(now));
  const parsed = parseIsoDate(formatted);
  return Result.isSuccess(parsed) ? parsed.success : undefined;
};

const RANGE_HELP = "Invalid date range. Use YYYY-MM-DD, at most 30 days apart. Heart rate takes a single day.";

const accepted = (collection: OuraCollection, params: Readonly<Record<string, string>>) => Result.succeed({ collection, params });

export const pageQuery = (collection: string, startDate: string | undefined, endDate: string | undefined) => {
  if (!isCollection(collection)) {
    return Result.fail(`Unknown Oura collection "${collection}". Use one of: ${OURA_COLLECTIONS.join(", ")}.`);
  }
  if (collection === "personal_info") {
    if (startDate !== undefined || endDate !== undefined) return Result.fail("personal_info takes no dates.");
    return accepted(collection, {});
  }
  if (startDate === undefined || endDate === undefined) return Result.fail(RANGE_HELP);
  const start = parseIsoDate(startDate);
  const end = parseIsoDate(endDate);
  if (Result.isFailure(start) || Result.isFailure(end)) return Result.fail(RANGE_HELP);
  const span = daysBetween(start.success, end.success);
  if (span < 0 || span > MAX_SPAN_DAYS || (collection === "heartrate" && span !== 0)) return Result.fail(RANGE_HELP);
  return accepted(collection, { start_date: start.success, end_date: end.success });
};

export type OuraFile = { uri: string; name: string; description: string };

const dayFile = (collection: OuraCollection, day: IsoDate) =>
  ({
    uri: `oura://${collection}/${day}`,
    name: day,
    description: `Oura ${collection.replaceAll("_", " ")} for ${day}. One calendar day, fetched live when the file is opened. Sensitive health data: use it only to answer Avi, never publish it.`,
  }) satisfies OuraFile;

export const ouraFiles = (today: IsoDate) => {
  const files: OuraFile[] = [
    {
      uri: "oura://status",
      name: "status",
      description: "Whether Oura is connected, the granted scopes and the last sleep sync. Not a health record.",
    },
    {
      uri: "oura://personal_info",
      name: "personal_info",
      description: "The owner's Oura personal info, fetched live when the file is opened. Sensitive health data.",
    },
  ];
  for (const collection of DATED) {
    for (let ago = 0; ago < FILE_DAYS; ago += 1) files.push(dayFile(collection, addDays(today, -ago)));
  }
  return files;
};

const URI = /^oura:\/\/([A-Za-z0-9_]+)(?:\/(\d{4}-\d{2}-\d{2}))?$/;

export type OuraUri =
  | { kind: "status" }
  | { kind: "personal_info" }
  | { kind: "day"; collection: OuraCollection; day: IsoDate };

export const parseOuraUri = (uri: string) => {
  const match = URI.exec(uri);
  if (!match) return undefined;
  const name = match[1] ?? "";
  const day = match[2];
  if (name === "status") return day ? undefined : ({ kind: "status" } satisfies OuraUri);
  if (!isCollection(name)) return undefined;
  if (name === "personal_info") return day ? undefined : ({ kind: "personal_info" } satisfies OuraUri);
  if (!day) return undefined;
  const parsed = parseIsoDate(day);
  if (Result.isFailure(parsed)) return undefined;
  return { kind: "day", collection: name, day: parsed.success } satisfies OuraUri;
};
