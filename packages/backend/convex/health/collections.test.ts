import { describe, expect, test } from "vitest";
import { parseIsoDate } from "../../shared/date";
import { melbourneToday, ouraFiles, pageQuery, parseOuraUri } from "./collections";
import { Result } from "effect";

const day = (value: string) => {
  const parsed = parseIsoDate(value);
  if (Result.isFailure(parsed)) throw new Error(value);
  return parsed.success;
};

describe("Oura files for mcpfs", () => {
  test("a Melbourne morning is the local date, and each recent day is a file", () => {
    expect(melbourneToday(Date.parse("2026-06-15T13:30:00Z"))).toBe("2026-06-15");
    expect(melbourneToday(Date.parse("2026-06-15T14:30:00Z"))).toBe("2026-06-16");
    const files = ouraFiles(day("2026-12-08"));
    expect(files.map((file) => file.uri)).toContain("oura://status");
    expect(files.map((file) => file.uri)).toContain("oura://personal_info");
    expect(files.map((file) => file.uri)).toContain("oura://sleep/2026-12-08");
    expect(files.map((file) => file.uri)).toContain("oura://heartrate/2026-11-23");
    expect(files.some((file) => file.uri === "oura://personal_info/2026-12-08")).toBe(false);
  });

  test("a uri is a status file, personal info, or one collection day", () => {
    expect(parseOuraUri("oura://status")).toEqual({ kind: "status" });
    expect(parseOuraUri("oura://personal_info")).toEqual({ kind: "personal_info" });
    expect(parseOuraUri("oura://sleep/2026-12-08")).toEqual({ kind: "day", collection: "sleep", day: "2026-12-08" });
    expect(parseOuraUri("oura://sleep/2026-13-08")).toBeUndefined();
    expect(parseOuraUri("oura://status/2026-12-08")).toBeUndefined();
    expect(parseOuraUri("file:///etc/passwd")).toBeUndefined();
  });

  test("a page is at most 30 days, and heart rate is one day", () => {
    expect(Result.isSuccess(pageQuery("sleep", "2026-12-01", "2026-12-31"))).toBe(true);
    expect(Result.isSuccess(pageQuery("sleep", "2026-12-01", "2027-01-01"))).toBe(false);
    expect(Result.isSuccess(pageQuery("heartrate", "2026-12-01", "2026-12-02"))).toBe(false);
    expect(Result.isSuccess(pageQuery("heartrate", "2026-12-01", "2026-12-01"))).toBe(true);
    expect(Result.isSuccess(pageQuery("personal_info", undefined, undefined))).toBe(true);
    expect(Result.isSuccess(pageQuery("personal_info", "2026-12-01", "2026-12-01"))).toBe(false);
    expect(Result.isFailure(pageQuery("meals", "2026-12-01", "2026-12-01"))).toBe(true);
  });
});
