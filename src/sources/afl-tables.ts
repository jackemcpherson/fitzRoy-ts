/**
 * AFL Tables scraper client for historical season results.
 *
 * Parses HTML from afltables.com using Cheerio. Provides data
 * back to 1897 for historical AFL/VFL results.
 */

import type * as cheerio from "cheerio/slim";
import { Context, Effect, Layer, Result } from "effect";
import { batched } from "../lib/batched";
import { localToUtc, parseDate } from "../lib/date-utils";
import { DstGapError, ScrapeError } from "../lib/errors";
import { failureMessage, readText, SourceHttp } from "../lib/http";
import { parseHtml } from "../lib/parse-html";
import { safeInt } from "../lib/parse-utils";
import { normaliseTeamName } from "../lib/team-mapping";
import { emptyMetricSet, type MutableTeamMetricSet } from "../lib/team-metrics";
import { normaliseVenueName } from "../lib/venue-mapping";
import { resolveVenueTimezone } from "../lib/venue-timezones";
import {
  extractGameUrlsFromDoc,
  parseAflTablesGameStats,
} from "../transforms/afl-tables-player-stats";
import { finalsRoundNumber, inferRoundType, toRoundCode } from "../transforms/match-results";
import type {
  Match,
  PlayerDetails,
  PlayerStats,
  QuarterScore,
  RoundType,
  SeasonPlayerStats,
  TeamMetricSet,
  TeamStatsEntry,
} from "../types";

const AFL_TABLES_BASE = "https://afltables.com/afl/seas";

const REQUEST_HEADERS = { "User-Agent": "Mozilla/5.0" } as const;

/** A scrape failure attributed to AFL Tables. */
function scrapeError(message: string): ScrapeError {
  return new ScrapeError({ message, source: "afl-tables" });
}

/** Optional scope filter for AFL Tables season player-stat scrapes. */
export interface AflTablesPlayerStatsFilter {
  readonly round?: number | undefined;
  readonly matchId?: string | undefined;
}

/**
 * AFL Tables scraper client.
 */
export class AflTables extends Context.Service<
  AflTables,
  {
    /**
     * Fetch season match results from AFL Tables.
     *
     * @param year - The season year (1897 to present).
     * @returns Array of match results.
     */
    readonly fetchSeasonResults: (year: number) => Effect.Effect<Match[], ScrapeError>;
    /**
     * Fetch player statistics for an entire season from AFL Tables.
     *
     * Scrapes individual game pages linked from the season page. Individual
     * game failures do not abort the season scrape — they are surfaced in
     * the returned envelope's `failedMatchIds` instead, so callers can tell
     * a complete season apart from a partial one. Failure to fetch the
     * season page itself still fails the effect.
     *
     * @param year - The season year.
     * @param filter - Optional round or match ID filter to avoid scraping unrelated games.
     * @returns Envelope of scraped stats plus the match IDs that failed.
     */
    readonly fetchSeasonPlayerStats: (
      year: number,
      filter?: AflTablesPlayerStatsFilter,
    ) => Effect.Effect<SeasonPlayerStats, ScrapeError>;
    /**
     * Fetch team statistics from AFL Tables.
     *
     * Scrapes the season stats page which includes per-team aggregate stats.
     *
     * @param year - The season year.
     * @returns Array of team stats entries.
     */
    readonly fetchTeamStats: (year: number) => Effect.Effect<TeamStatsEntry[], ScrapeError>;
    /**
     * Fetch player list from AFL Tables team page.
     *
     * Scrapes the all-time team page (e.g. `stats/alltime/swans.html`) which
     * lists all players who have played for that team historically.
     *
     * @param teamName - Canonical team name (e.g. "Sydney Swans").
     * @returns Array of player details (without source/competition fields).
     */
    readonly fetchPlayerList: (
      teamName: string,
    ) => Effect.Effect<Omit<PlayerDetails, "source" | "competition">[], ScrapeError>;
  }
>()("fitzroy/AflTables") {}

/** One game page's scrape outcome inside a season player-stats run. */
interface GameScrape {
  readonly stats: PlayerStats[];
  readonly failedMatchId: string | null;
}

/** The live AFL Tables client over {@link SourceHttp}. */
export const AflTablesLive = Layer.effect(
  AflTables,
  Effect.gen(function* () {
    const http = yield* SourceHttp;

    /** Fetch a page and read its body, failing with the v6 message on a non-OK status. */
    const fetchPage = (url: string, onStatus: (status: number) => ScrapeError) =>
      Effect.gen(function* () {
        const response = yield* http.request(url, { headers: REQUEST_HEADERS });

        if (!response.ok) return yield* Effect.fail(onStatus(response.status));

        return yield* readText(response);
      });

    const requestFailedStatus = (url: string) => (status: number) =>
      scrapeError(`AFL Tables request failed: ${status} (${url})`);

    /**
     * Run a page parser. An unexpected throw becomes the v6 `... failed:
     * <message>` error instead of a defect that would end the whole program.
     */
    const parsing = <A>(parse: () => A, failed: (message: string) => ScrapeError) =>
      Effect.try({ try: parse, catch: (cause) => failed(failureMessage(cause)) });

    return {
      fetchSeasonResults: (year) => {
        const url = `${AFL_TABLES_BASE}/${year}.html`;

        const requestFailed = (message: string) =>
          scrapeError(`AFL Tables request failed: ${message}`);

        return Effect.gen(function* () {
          const html = yield* fetchPage(url, requestFailedStatus(url));
          const results = yield* parsing(() => parseSeasonPage(html, year), requestFailed);

          if (Result.isFailure(results)) {
            return yield* Effect.fail(requestFailed(results.failure.message));
          }

          return results.success;
        }).pipe(
          Effect.catchTag("RequestError", (error) => Effect.fail(requestFailed(error.message))),
        );
      },

      fetchSeasonPlayerStats: (year, filter) => {
        const seasonUrl = `${AFL_TABLES_BASE}/${year}.html`;

        const statsFailed = (message: string) =>
          scrapeError(`AFL Tables player stats failed: ${message}`);

        const scrapeGame =
          (roundByGameId: ReadonlyMap<string, number>) =>
          ({ gameUrl, idx }: { readonly gameUrl: string; readonly idx: number }) => {
            const urlMatch = /\/(\d+)\.html$/.exec(gameUrl);
            const gameId = urlMatch?.[1];
            const matchId = gameId ?? `${year}_${idx}`;
            const failed: GameScrape = { stats: [], failedMatchId: `AT_${matchId}` };

            return Effect.gen(function* () {
              const resp = yield* http.request(gameUrl, { headers: REQUEST_HEADERS });

              if (!resp.ok) return failed;

              const html = yield* readText(resp);
              const roundNumber = (gameId != null ? roundByGameId.get(gameId) : undefined) ?? 0;

              const stats = yield* parsing(
                () => parseAflTablesGameStats(html, matchId, year, roundNumber),
                statsFailed,
              );

              return { stats, failedMatchId: null } satisfies GameScrape;
              // As in v6, any failure for one game (request or parse) records
              // its id and lets the rest of the season through.
            }).pipe(Effect.orElseSucceed(() => failed));
          };

        return Effect.gen(function* () {
          const seasonHtml = yield* fetchPage(seasonUrl, requestFailedStatus(seasonUrl));

          // Parse once and share the cheerio document between the two extractors
          // — parse5+cheerio over a 100KB+ page is the expensive step here.
          // Key the round lookup by AFL Tables game id, NOT by array index —
          // the season parse may skip a malformed row, and an index-based
          // alignment would then shift every later game's round (COR-10).
          const { gameUrls, games } = yield* parsing(() => {
            const $season = parseHtml(seasonHtml);

            return {
              gameUrls: extractGameUrlsFromDoc($season),
              games: parseSeasonPageGamesFromDoc($season, year),
            };
          }, statsFailed);

          if (gameUrls.length === 0) {
            return { stats: [], failedMatchIds: [] };
          }

          if (Result.isFailure(games)) {
            return yield* Effect.fail(statsFailed(games.failure.message));
          }

          const roundByGameId = new Map<string, number>();

          for (const game of games.success) {
            if (game.gameId != null) {
              roundByGameId.set(game.gameId, game.match.roundNumber);
            }
          }

          if (filter?.matchId !== undefined && !filter.matchId.startsWith("AT_")) {
            return { stats: [], failedMatchIds: [] };
          }

          const targetGameId = filter?.matchId?.slice(3);

          const indexedUrls = gameUrls
            .map((gameUrl, idx) => ({ gameUrl, idx }))
            .filter(({ gameUrl }) => {
              const gameId = /\/(\d+)\.html$/.exec(gameUrl)?.[1];

              if (targetGameId !== undefined && gameId !== targetGameId) return false;

              if (filter?.round !== undefined) {
                const roundNumber = gameId != null ? roundByGameId.get(gameId) : undefined;

                if (roundNumber !== filter.round) return false;
              }

              return true;
            });

          if (indexedUrls.length === 0) {
            return { stats: [], failedMatchIds: [] };
          }

          const perGame = yield* batched(indexedUrls, scrapeGame(roundByGameId), {
            batchSize: 5,
            gap: "300 millis",
          });

          return {
            stats: perGame.flatMap((g) => g.stats),
            failedMatchIds: perGame.flatMap((g) => (g.failedMatchId ? [g.failedMatchId] : [])),
          };
        }).pipe(
          Effect.catchTag("RequestError", (error) => Effect.fail(statsFailed(error.message))),
        );
      },

      fetchTeamStats: (year) => {
        const url = `https://afltables.com/afl/stats/${year}s.html`;

        const friendly = (status: number) =>
          scrapeError(
            status === 404
              ? `AFL Tables has no team stats for ${year}`
              : `AFL Tables stats request failed: ${status}`,
          );

        const failed = (message: string) => scrapeError(`AFL Tables team stats failed: ${message}`);

        return fetchPage(url, friendly).pipe(
          Effect.flatMap((html) => parsing(() => parseAflTablesTeamStats(html, year), failed)),
          Effect.catchTag("RequestError", (error) => Effect.fail(failed(error.message))),
        );
      },

      fetchPlayerList: (teamName) => {
        const slug = teamNameToAflTablesSlug(teamName);

        if (!slug) {
          return Effect.fail(scrapeError(`No AFL Tables slug mapping for team: ${teamName}`));
        }

        const url = `https://afltables.com/afl/stats/alltime/${slug}.html`;

        const failed = (message: string) =>
          scrapeError(`AFL Tables player list failed: ${message}`);

        return fetchPage(url, requestFailedStatus(url)).pipe(
          Effect.flatMap((html) => parsing(() => parseAflTablesPlayerList(html, teamName), failed)),
          Effect.catchTag("RequestError", (error) => Effect.fail(failed(error.message))),
        );
      },
    };
  }),
);

/**
 * Parse AFL Tables season page HTML into Match objects.
 *
 * AFL Tables uses a pair of `<tr>` rows per match within separate `<table>` elements.
 * The first row has the home team, quarter scores, total, date/venue/attendance.
 * The second row has the away team, quarter scores, total, and result text.
 *
 * @param html - Raw HTML from the AFL Tables season page.
 * @param year - The season year for metadata.
 * @returns Match results extracted from the page, or a `ScrapeError` when a
 *   match row carries an unparseable required date.
 */
export function parseSeasonPage(html: string, year: number): Result.Result<Match[], ScrapeError> {
  return Result.map(parseSeasonPageGames(html, year), (games) => games.map((g) => g.match));
}

/** A season-page match plus the AFL Tables game id from its "Match stats" link. */
interface SeasonPageGame {
  readonly match: Match;
  /**
   * Numeric game id extracted from the away row's `stats/games/YYYY/<id>.html`
   * link, or null when the row carries no stats link. Used to key the
   * per-game round lookup in `AflTables.fetchSeasonPlayerStats` —
   * keying by array index breaks as soon as one season-page row is skipped.
   */
  readonly gameId: string | null;
}

/**
 * Parse the season page into matches paired with their AFL Tables game ids.
 * Internal companion to {@link parseSeasonPage}.
 */
function parseSeasonPageGames(
  html: string,
  year: number,
): Result.Result<SeasonPageGame[], ScrapeError> {
  return parseSeasonPageGamesFromDoc(parseHtml(html), year);
}

/**
 * Same as {@link parseSeasonPageGames} but accepts a pre-parsed cheerio
 * document, so callers that already parsed the season HTML for another
 * reason can avoid a second parse pass.
 */
function parseSeasonPageGamesFromDoc(
  $: cheerio.CheerioAPI,
  year: number,
): Result.Result<SeasonPageGame[], ScrapeError> {
  const results: Match[] = [];
  let failure: ScrapeError | null = null;
  const gameIds: (string | null)[] = [];
  let currentRound = 0;
  let currentRoundType: RoundType = "HomeAndAway";
  let currentRoundName = "";
  let lastHARound = 0;
  let matchCounter = 0;

  // Find round headers — tables with "Round N" text that aren't match tables
  // Then find match tables (border=1, font style)
  $("table").each((_i, table) => {
    const $table = $(table);
    const text = $table.text().trim();

    // Round headers are in tables with border=2 containing "Round N" text
    const border = $table.attr("border");
    const roundMatch = /^Round\s+(\d+)/i.exec(text);

    if (roundMatch?.[1] && border !== "1") {
      currentRound = Number.parseInt(roundMatch[1], 10);
      currentRoundType = inferRoundType(text);
      currentRoundName = text;

      if (currentRoundType === "HomeAndAway") {
        lastHARound = currentRound;
      }

      return;
    }

    // Check for non-numbered round headers (Finals, Grand Final, etc.)
    if (border !== "1" && inferRoundType(text) === "Finals") {
      currentRoundType = "Finals";
      currentRoundName = text;
      currentRound = finalsRoundNumber(text, lastHARound);

      return;
    }

    // Match tables have border=1 and contain exactly 2 rows
    if (border !== "1") return;
    const rows = $table.find("tr");

    if (rows.length !== 2) return;

    const homeRow = $(rows[0]);
    const awayRow = $(rows[1]);

    const homeCells = homeRow.find("td");
    const awayCells = awayRow.find("td");

    if (homeCells.length < 4 || awayCells.length < 3) return;

    // Team names are in the first cell as links
    const homeTeam = normaliseTeamName($(homeCells[0]).find("a").text().trim());
    const awayTeam = normaliseTeamName($(awayCells[0]).find("a").text().trim());

    if (!homeTeam || !awayTeam) return;

    // Quarter scores in second cell (format: "3.3  4.3  7.10 12.14")
    const homeQuarters = parseQuarterScores($(homeCells[1]).text());
    const awayQuarters = parseQuarterScores($(awayCells[1]).text());

    // Total score in third cell
    const homePoints = Number.parseInt($(homeCells[2]).text().trim(), 10) || 0;
    const awayPoints = Number.parseInt($(awayCells[2]).text().trim(), 10) || 0;

    // Date and venue from fourth cell of home row
    const infoCell = $(homeCells[3]);
    const infoText = infoCell.text().trim();
    const venue = normaliseVenueName(parseVenueFromInfo(infoCell));
    const venueTimezone = resolveVenueTimezone(venue);
    const parsedDate = parseDateFromInfo(infoText, year, venueTimezone);

    if (Result.isFailure(parsedDate)) {
      failure = parsedDate.failure;

      // Stop at the first unparseable date, as the v6 throw did.
      return false;
    }

    const date = parsedDate.success;
    const attendance = parseAttendanceFromInfo(infoText);

    // Parse the provider id once and use it for both the public Match id and
    // the player-stat round lookup. Rows without a stats link retain a
    // namespaced deterministic fallback that cannot collide with AT_<digits>.
    const statsCellHtml = $(awayCells[3]).html() ?? "";
    const gameId = /\/games\/\d{4}\/(\d+)\.html/.exec(statsCellHtml)?.[1] ?? null;

    // AFL Tables stores quarter scores as running totals; convert to per-quarter
    // so q1+q2+q3+q4 == total (matching afl-api / footywire / squiggle).
    const homePerQuarter = toPerQuarter(homeQuarters);
    const awayPerQuarter = toPerQuarter(awayQuarters);

    // Final quarter gives total goals.behinds
    const homeFinal = homeQuarters[3];
    const awayFinal = awayQuarters[3];

    // Round name and code from the round-header text — strip any trailing
    // "* see notes Rnd Att: ..." footnote / attendance summary the AFL Tables
    // page glues onto the header (#113).
    const cleanRoundName = cleanRoundLabel(currentRoundName);

    matchCounter++;

    gameIds.push(gameId);

    results.push({
      matchId: gameId ? `AT_${gameId}` : `AT_SYNTH_${year}_${matchCounter}`,
      season: year,
      roundNumber: currentRound,
      roundType: currentRoundType,
      roundName: cleanRoundName || null,
      date,
      venue,
      homeTeam,
      awayTeam,
      homeGoals: homeFinal?.goals ?? 0,
      homeBehinds: homeFinal?.behinds ?? 0,
      homePoints,
      awayGoals: awayFinal?.goals ?? 0,
      awayBehinds: awayFinal?.behinds ?? 0,
      awayPoints,
      margin: homePoints - awayPoints,
      q1Home: homePerQuarter[0] ?? null,
      q2Home: homePerQuarter[1] ?? null,
      q3Home: homePerQuarter[2] ?? null,
      q4Home: homePerQuarter[3] ?? null,
      q1Away: awayPerQuarter[0] ?? null,
      q2Away: awayPerQuarter[1] ?? null,
      q3Away: awayPerQuarter[2] ?? null,
      q4Away: awayPerQuarter[3] ?? null,
      status: "Complete",
      livePeriodStatus: null,
      matchClockPeriods: null,
      completedQuarter: null,
      attendance,
      weatherTempCelsius: null,
      weatherType: null,
      roundCode: toRoundCode(cleanRoundName),
      venueState: null,
      venueTimezone,
      venueLocalDate: null,
      homeRushedBehinds: null,
      awayRushedBehinds: null,
      homeMinutesInFront: null,
      awayMinutesInFront: null,
      source: "afl-tables",
      competition: "AFLM",
    });

    return true;
  });

  if (failure !== null) return Result.fail(failure);

  // remapOpeningRound preserves order and length, so re-zip by index.
  return Result.succeed(
    remapOpeningRound(results, year).map((match, i) => ({
      match,
      gameId: gameIds[i] ?? null,
    })),
  );
}

/**
 * AFLM seasons that began with an Opening Round. The AFL introduced it in
 * 2024 and dropped it for 2027. The list is explicit, not inferred from the
 * size of the first round: a season without an Opening Round whose Round 1
 * is short (byes, a postponement, or a page read mid-round) must keep its
 * numbering.
 */
const OPENING_ROUND_SEASONS: ReadonlySet<number> = new Set([2024, 2025, 2026]);

/**
 * AFL Tables numbers Opening Round as Round 1 (and the actual season opener as
 * Round 2). The other sources adopt the AFL's convention: Opening Round is
 * round 0, and Round 1 is the proper opener. For the seasons in
 * {@link OPENING_ROUND_SEASONS}, shift all H&A round numbers down by one.
 * Finals round numbering is independent.
 */
function remapOpeningRound(matches: readonly Match[], year: number): Match[] {
  if (!OPENING_ROUND_SEASONS.has(year)) return [...matches];

  // Shift all H&A rounds down by 1.
  return matches.map((m) =>
    m.roundType === "HomeAndAway"
      ? {
          ...m,
          roundNumber: m.roundNumber - 1,
          roundName: m.roundNumber === 1 ? "Opening Round" : `Round ${m.roundNumber - 1}`,
          roundCode: m.roundNumber === 1 ? "OR" : `R${m.roundNumber - 1}`,
        }
      : m,
  );
}

/**
 * Convert a sequence of cumulative-total quarter scores into per-quarter
 * scores. AFL Tables' "quarter-by-quarter line score" is cumulative; we
 * normalise so q1+q2+q3+q4 == total (#103).
 */
function toPerQuarter(
  cumulative: readonly (QuarterScore | undefined)[],
): (QuarterScore | undefined)[] {
  const out: (QuarterScore | undefined)[] = [];
  let prevGoals = 0;
  let prevBehinds = 0;
  let prevPoints = 0;

  for (const q of cumulative) {
    if (q == null) {
      out.push(undefined);
      continue;
    }

    out.push({
      goals: q.goals - prevGoals,
      behinds: q.behinds - prevBehinds,
      points: q.points - prevPoints,
    });
    prevGoals = q.goals;
    prevBehinds = q.behinds;
    prevPoints = q.points;
  }

  return out;
}

/**
 * Strip AFL Tables' attendance/footnote suffix from a round-header label.
 * Input: `"Round 1 * see notes\u00a0Rnd Att: 116,700 (29,175) Tot Att: ..."`
 * Output: `"Round 1"`. Also handles bare finals labels ("Qualifying Final",
 * "Grand Final", etc.) by truncating at the first asterisk or the "Att:"
 * marker, whichever comes first.
 */
function cleanRoundLabel(raw: string): string {
  if (!raw) return "";
  const collapsed = raw.replace(/ /g, " ").replace(/\s+/g, " ").trim();

  // Match leading "Round N" or a finals label.
  const finalsMatch =
    /^(Round\s+\d+|Opening\s+Round|Qualifying\s+Final|Elimination\s+Final|Semi[- ]?Final|Preliminary\s+Final|Grand\s+Final)/i.exec(
      collapsed,
    );

  if (finalsMatch?.[1]) return finalsMatch[1];
  // Fallback: strip everything from the first asterisk or "Att:" onward.
  const cut = collapsed.search(/\s*\*|\s+(?:Rnd|Tot)\s+Att:/i);

  return cut >= 0 ? collapsed.slice(0, cut).trim() : collapsed;
}

/**
 * Parse quarter-by-quarter scores from AFL Tables format.
 * Input: "  3.3   4.3  7.10 12.14 "
 * Returns: array of cumulative QuarterScore objects.
 */
function parseQuarterScores(text: string): (QuarterScore | undefined)[] {
  const clean = text.replace(/\u00a0/g, " ").trim();
  const matches = [...clean.matchAll(/(\d+)\.(\d+)/g)];

  return matches.map((m) => {
    const goals = Number.parseInt(m[1] ?? "0", 10);
    const behinds = Number.parseInt(m[2] ?? "0", 10);

    return { goals, behinds, points: goals * 6 + behinds };
  });
}

/** Lower-case three-letter month abbreviation → zero-based month index. */
const MONTH_INDEX = new Map([
  ["jan", 0],
  ["feb", 1],
  ["mar", 2],
  ["apr", 3],
  ["may", 4],
  ["jun", 5],
  ["jul", 6],
  ["aug", 7],
  ["sep", 8],
  ["oct", 9],
  ["nov", 10],
  ["dec", 11],
]);

/**
 * Parse date (and, when present, time-of-day) from the info cell text
 * (e.g. `"Thu 07-Mar-2024 7:30 PM Att: ..."`). Time-of-day is interpreted
 * in the venue's IANA tz when supplied, falling back to Australia/Melbourne
 * for unknown venues. Previously discarded the time entirely (#104).
 */
function parseDateFromInfo(
  text: string,
  year: number,
  venueTimezone: string | null,
): Result.Result<Date, ScrapeError> {
  const m = /(\d{1,2})-([A-Z][a-z]{2})-(\d{4})(?:\s+(\d{1,2}):(\d{2})\s*([AaPp][Mm]))?/.exec(text);

  if (!m) {
    const parsed = parseDate(text);

    if (parsed) return Result.succeed(parsed);

    return Result.fail(unparseableDate(text));
  }

  const day = Number.parseInt(m[1] ?? "0", 10);
  const monthStr = (m[2] ?? "").toLowerCase();
  const yearN = Number.parseInt(m[3] ?? `${year}`, 10);

  const monthIndex = MONTH_INDEX.get(monthStr);

  if (monthIndex == null) {
    const parsed = parseDate(text);

    if (parsed) return Result.succeed(parsed);

    return Result.fail(unparseableDate(text));
  }

  // No time → midnight UTC (matches AFL Tables' historical convention pre-2010s).
  if (!m[4] || !m[5] || !m[6]) {
    return Result.succeed(new Date(Date.UTC(yearN, monthIndex, day)));
  }

  let hours = Number.parseInt(m[4], 10);
  const minutes = Number.parseInt(m[5], 10);
  const ampm = m[6].toLowerCase();

  if (ampm === "pm" && hours < 12) hours += 12;

  if (ampm === "am" && hours === 12) hours = 0;

  const tz = venueTimezone ?? "Australia/Melbourne";
  const result = localToUtc(tz, yearN, monthIndex, day, hours, minutes);

  if (Result.isSuccess(result)) return Result.succeed(result.success);

  // DST spring-forward gap: the wall-clock time literally doesn't exist
  // in this tz. Roll forward by one hour (the "spring forward" direction
  // venues actually move through). See DstGapError in src/lib/errors.ts.
  if (result.failure instanceof DstGapError && hours < 23) {
    const retry = localToUtc(tz, yearN, monthIndex, day, hours + 1, minutes);

    if (Result.isSuccess(retry)) return Result.succeed(retry.success);
  }

  return Result.succeed(new Date(Date.UTC(yearN, monthIndex, day)));
}

/** The failure for a match row whose required date cannot be parsed. */
function unparseableDate(text: string): ScrapeError {
  return scrapeError(`Unable to parse required AFL Tables match date: ${JSON.stringify(text)}`);
}

/** Parse venue from an info cell selection. */
function parseVenueFromInfo(infoCell: ReturnType<cheerio.CheerioAPI>): string {
  const venueLink = infoCell.find("a[href*='venues']");

  if (venueLink.length > 0) {
    return venueLink.text().trim();
  }

  // Fallback: look for "Venue: " text
  const venueMatch = /Venue:\s*(.+?)(?:<|$)/i.exec(infoCell.html() ?? "");

  return venueMatch?.[1]?.trim() ?? "";
}

/** Parse attendance from the info cell text. */
function parseAttendanceFromInfo(text: string): number | null {
  const match = /Att:\s*([\d,]+)/i.exec(text);

  if (!match?.[1]) return null;

  return safeInt(match[1]);
}

/**
 * Parse AFL Tables team statistics summary page.
 *
 * The page at `afltables.com/afl/stats/YYYYs.html` has "Team Totals For" (table 2)
 * and "Team Totals Against" (table 3) — matching the R package which uses
 * `tables[[2]]` and `tables[[3]]` (1-indexed).
 *
 * Each table has headers: Team Totals For/Against, KI, MK, HB, DI, GL, BH, HO, TK,
 * RB, IF, CL, CG, FF, BR, CP, UP, CM, MI, 1%, BO, GA
 *
 * @param html - Raw HTML from the AFL Tables stats summary page.
 * @param year - The season year.
 * @returns Array of team stats entries.
 */
/** Headers that indicate a games-played column. */
const GP_HEADERS = new Set(["gm", "gp", "p", "mp", "games"]);

/** AFL Tables raw header → canonical TeamMetricSet field. (#98) */
const AFL_TABLES_TEAM_METRIC_HEADERS = {
  KI: "kicks",
  MK: "marks",
  HB: "handballs",
  DI: "disposals",
  GL: "goals",
  BH: "behinds",
  HO: "hitouts",
  TK: "tackles",
  RB: "rebound50s",
  CL: "clearances",
  CG: "clangers",
  FF: "freesFor",
  FA: "freesAgainst",
  BR: "brownlowVotes",
  CP: "contestedPossessions",
  UP: "uncontestedPossessions",
  CM: "contestedMarks",
  MI: "marksInside50",
  "1%": "onePercenters",
  BO: "bounces",
  GA: "goalAssists",
  I50: "inside50s",
} as const satisfies Readonly<Record<string, keyof TeamMetricSet>>;

const AFL_TABLES_TEAM_METRIC_MAP = new Map(Object.entries(AFL_TABLES_TEAM_METRIC_HEADERS));

interface AflTablesTeamData {
  gamesPlayed: number | null;
  forMetrics: MutableTeamMetricSet;
  againstMetrics: MutableTeamMetricSet;
}

export function parseAflTablesTeamStats(html: string, year: number): TeamStatsEntry[] {
  const $ = parseHtml(html);
  const teamMap = new Map<string, AflTablesTeamData>();

  const tables = $("table");

  /** Parse a single stats table into the teamMap. */
  function parseTable(tableIdx: number, direction: "for" | "against"): void {
    if (tableIdx >= tables.length) return;
    const $table = $(tables[tableIdx]);
    const rows = $table.find("tr");

    if (rows.length < 2) return;

    // First row is headers
    const headers: string[] = [];
    $(rows[0])
      .find("td, th")
      .each((_ci, cell) => {
        headers.push($(cell).text().trim());
      });

    // Identify the games-played column index (if any)
    const gpColIdx = headers.findIndex((h, i) => i > 0 && GP_HEADERS.has(h.toLowerCase()));

    for (let ri = 1; ri < rows.length; ri++) {
      const cells = $(rows[ri]).find("td");

      if (cells.length < 3) continue;

      const teamText = $(cells[0]).text().trim();

      if (teamText === "Totals" || !teamText) continue;

      const teamName = normaliseTeamName(teamText);

      if (!teamName) continue;

      if (!teamMap.has(teamName)) {
        teamMap.set(teamName, {
          gamesPlayed: null,
          forMetrics: emptyMetricSet(),
          againstMetrics: emptyMetricSet(),
        });
      }

      const entry = teamMap.get(teamName);

      if (!entry) continue;

      if (gpColIdx >= 0 && direction === "for") {
        const gpVal = Number.parseFloat($(cells[gpColIdx]).text().trim().replace(/,/g, ""));
        entry.gamesPlayed = Number.isFinite(gpVal) ? gpVal : null;
      }

      const target = direction === "for" ? entry.forMetrics : entry.againstMetrics;

      for (let ci = 1; ci < cells.length; ci++) {
        if (ci === gpColIdx) continue;

        const header = headers[ci];

        if (!header) continue;
        const canonical = AFL_TABLES_TEAM_METRIC_MAP.get(header);

        if (canonical == null) continue; // unknown header — skip
        const value = Number.parseFloat($(cells[ci]).text().trim().replace(/,/g, "")) || 0;
        target[canonical] = value;
      }
    }
  }

  // R package: tables[[2]] = "For", tables[[3]] = "Against" (1-indexed)
  parseTable(1, "for");
  parseTable(2, "against");

  const entries: TeamStatsEntry[] = [];

  for (const [team, data] of teamMap) {
    entries.push({
      season: year,
      competition: "AFLM",
      team,
      gamesPlayed: data.gamesPlayed,
      for: data.forMetrics,
      against: data.againstMetrics,
      source: "afl-tables",
    });
  }

  return entries;
}

// ---------------------------------------------------------------------------
// AFL Tables team slug mapping
// ---------------------------------------------------------------------------

/** Map canonical team names to AFL Tables URL slugs (used in `teams/SLUG_idx.html`). */
const AFL_TABLES_SLUG_MAP: ReadonlyMap<string, string> = new Map([
  ["Adelaide Crows", "adelaide"],
  ["Brisbane Lions", "brisbanel"],
  ["Carlton", "carlton"],
  ["Collingwood", "collingwood"],
  ["Essendon", "essendon"],
  ["Fremantle", "fremantle"],
  ["Geelong Cats", "geelong"],
  ["Gold Coast Suns", "goldcoast"],
  ["GWS Giants", "gws"],
  ["Hawthorn", "hawthorn"],
  ["Melbourne", "melbourne"],
  ["North Melbourne", "kangaroos"],
  ["Port Adelaide", "padelaide"],
  ["Richmond", "richmond"],
  ["St Kilda", "stkilda"],
  ["Sydney Swans", "swans"],
  ["West Coast Eagles", "westcoast"],
  ["Western Bulldogs", "bullldogs"],
  ["Fitzroy", "fitzroy"],
  ["University", "university"],
]);

/**
 * Convert a canonical team name to an AFL Tables URL slug.
 *
 * @param teamName - Canonical team name (e.g. "Sydney Swans").
 * @returns The AFL Tables slug or undefined if not found.
 */
export function teamNameToAflTablesSlug(teamName: string): string | undefined {
  return AFL_TABLES_SLUG_MAP.get(teamName);
}

/**
 * Parse AFL Tables all-time player list HTML into player detail objects.
 *
 * The page at `stats/alltime/TEAM.html` has a `<table class="sortable">` with columns:
 * Cap, #, Player, DOB, HT, WT, Games (W-D-L), Goals, Seasons, Debut, Last
 *
 * The R package uses `html_table() %>% pluck(1)` and then separates `Games (W-D-L)`.
 *
 * @param html - Raw HTML from the AFL Tables all-time player list page.
 * @param teamName - Canonical team name.
 * @returns Array of player details.
 */
function parseAflTablesPlayerList(
  html: string,
  teamName: string,
): Omit<PlayerDetails, "source" | "competition">[] {
  const $ = parseHtml(html);
  const players: Omit<PlayerDetails, "source" | "competition">[] = [];

  // Use the first sortable table (matches R package's pluck(1))
  const table = $("table.sortable").first();

  if (table.length === 0) return players;

  const rows = table.find("tbody tr");
  // Columns (0-indexed): Cap(0), #(1), Player(2), DOB(3), HT(4), WT(5),
  //   Games(W-D-L)(6), Goals(7), Seasons(8), Debut(9), Last(10)

  rows.each((_ri, row) => {
    const cells = $(row).find("td");

    if (cells.length < 8) return;

    const jumperText = $(cells[1]).text().trim();
    const playerText = $(cells[2]).text().trim();

    if (!playerText) return;

    // Player name is "Surname, FirstName"
    const nameParts = playerText.split(",").map((s) => s.trim());
    const surname = nameParts[0] ?? "";
    const givenName = nameParts[1] ?? "";

    const dobText = $(cells[3]).text().trim();
    const htText = $(cells[4]).text().trim();
    const wtText = $(cells[5]).text().trim();
    // "Games (W-D-L)" column — extract just the leading number
    const gamesRaw = $(cells[6]).text().trim();
    const gamesMatch = /^(\d+)/.exec(gamesRaw);
    const goalsText = $(cells[7]).text().trim();
    const debutText = cells.length > 9 ? $(cells[9]).text().trim() : "";

    const heightCm = safeInt(htText);
    const weightKg = safeInt(wtText);
    const gamesPlayed = safeInt(gamesMatch?.[1] ?? "");
    const goalsScored = safeInt(goalsText);
    const jumperNumber = safeInt(jumperText);

    // Extract debut year from debut text (e.g. "R1 1990")
    const debutYearMatch = /(\d{4})/.exec(debutText);
    const debutYear = safeInt(debutYearMatch?.[1] ?? "");

    players.push({
      playerId: `AT_${teamName}_${surname}_${givenName}`.replace(/\s+/g, "_"),
      givenName,
      surname,
      displayName: givenName ? `${givenName} ${surname}` : surname,
      team: teamName,
      jumperNumber,
      position: null,
      dateOfBirth: dobText || null,
      heightCm,
      weightKg,
      gamesPlayed,
      goals: goalsScored,
      draftYear: null,
      draftPosition: null,
      draftType: null,
      debutYear,
      recruitedFrom: null,
    });
  });

  return players;
}
