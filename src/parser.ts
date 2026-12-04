import { RaceId, RaceData, DriverId, DriverData, LapComparisons } from './types';
import * as fs from 'fs';
import * as path from 'path';

// Force an object to be an array for consistent key generation
export function forceArray(maybeArray: string | string[]): string[] {
    return Array.isArray(maybeArray) ? maybeArray : [maybeArray];
}

// Basic object to handle a CSV file and make it easy to parse.
export class CsvDB<Field extends string> {
    headersIndex: Record<string, number> = {};
    rows: Record<string, Record<Field, string>> = {};

    constructor(dataset: string, headers: Field[], index: string | string[]) {
        const filePath = path.join(__dirname, 'f1db_csv', `${dataset}.csv`);
        const fileContent = fs.readFileSync(filePath, 'utf8');

        const lines = fileContent.trim().split('\n');
        let inHeader = true;

        for (let line of lines) {
            line = line.trim();
            if (!line) continue;

            // Basic CSV split, ignores quotes if simple
            const row = line.split(',').map(item => {
                let clean = item.trim();
                if (clean.startsWith('"') && clean.endsWith('"')) {
                    clean = clean.slice(1, -1);
                }
                return clean;
            });

            if (inHeader) {
                inHeader = false;
                for (let i = 0; i < row.length; i++) {
                    this.headersIndex[row[i]] = i;
                }
                continue;
            }

            const indexKeys = forceArray(index);
            const keyParts = indexKeys.map(i => row[this.headersIndex[i]]);
            const key = keyParts.join('_');

            this.rows[key] = {} as Record<Field, string>;
            for (const h of headers) {
                this.rows[key][h] = row[this.headersIndex[h]];
            }
        }
    }

    getRow(id: string | string[]) {
        const key = forceArray(id).join('_');
        return this.rows[key];
    }

    getValue(id: string | string[], field: Field) {
        const row = this.getRow(id);
        return row ? row[field] : undefined;
    }
}

function getCombinations(array: string[], size: number): string[][] {
    function p(t: string[], i: number): string[][] {
        if (t.length === size) return [t];
        if (i === array.length) return [];
        return p([...t, array[i]], i + 1).concat(p(t, i + 1));
    }
    return p([], 0);
}

// Parse '00:01:17.385' to milliseconds
export function parseTimeToMs(timeStr: string | undefined): number {
    if (!timeStr) return NaN;
    const parts = timeStr.split(':');
    if (parts.length === 3) {
        const h = parseFloat(parts[0]) || 0;
        const m = parseFloat(parts[1]) || 0;
        const s = parseFloat(parts[2]) || 0;
        return (h * 3600 + m * 60 + s) * 1000;
    } else if (parts.length === 2) {
        const m = parseFloat(parts[0]) || 0;
        const s = parseFloat(parts[1]) || 0;
        return (m * 60 + s) * 1000;
    }
    return parseFloat(timeStr) * 1000;
}

// Minimum number of laps two drivers must simultaneously complete to be statistically compared
export const MIN_COMPARABLE_LAPS = 15;

// Maximum allowed qualifying lap-time ratio difference (7%, matching F1's 107% rule)
export const MAX_QUALI_RATIO = 1.07;

// Start/finish-line gap threshold (seconds) for excluding laps stuck in traffic/slipstream
export const TRAFFIC_GAP_SECONDS = 0.5;

export interface LapFilterOptions {
    /** Adjust refueling-era (1996-2009) lap times for estimated remaining fuel load */
    enableFuelAdjustment: boolean;
    /** Exclude laps where a leading teammate (P1) leads the first non-teammate by > leadCapSeconds */
    enableLeadExclusion: boolean;
    /** Exclude laps where either teammate had an on-track position change (overtake/battle) */
    enableOvertakeExclusion: boolean;
    /** Exclude laps where either teammate is within trafficGapSeconds of the car directly ahead */
    enableTrafficExclusion: boolean;
    /** Fuel penalty as fraction of lap time per remaining lap of fuel (0.0008 = 0.08%/lap) */
    fuelPenaltyPerLap: number;
    /** Lead threshold in seconds over first non-teammate for lead exclusion */
    leadCapSeconds: number;
    /** Gap-ahead threshold in seconds for dirty-air/traffic exclusion */
    trafficGapSeconds: number;
}

// Toggle individual experimental lap filters here (false = baseline behavior)
export const DEFAULT_LAP_FILTER_OPTIONS: LapFilterOptions = {
    enableFuelAdjustment: false,
    enableLeadExclusion: false,
    enableOvertakeExclusion: false,
    enableTrafficExclusion: false,
    fuelPenaltyPerLap: 0.0008,
    leadCapSeconds: 10,
    trafficGapSeconds: TRAFFIC_GAP_SECONDS,
};

function computeMedian(values: number[]): number {
    if (values.length === 0) return NaN;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

// Start year for pre-1996 historical data (1986-1990 restricted to iconic driver set)
export const PRE1996_START_YEAR = 1986;

// Restricted set of 1980s drivers included in 1986-1990 race-finish comparisons
export const RESTRICTED_1980S_DRIVERS: readonly [string, string][] = [
    ['Ayrton', 'Senna'],
    ['Alain', 'Prost'],
    ['Nigel', 'Mansell'],
    ['Nelson', 'Piquet'],
    // Included as a teammate bridge connecting Nigel Mansell's 1988 & 1991-1992 Williams seasons to Michael Schumacher in 1993
    ['Riccardo', 'Patrese'],
    // Bridges Ayrton Senna's 1990 McLaren season into the 1991-1997 grid
    ['Gerhard', 'Berger'],
];

// Resolve tyre manufacturer code ('G'=Goodyear, 'B'=Bridgestone, 'M'=Michelin, 'P'=Pirelli)
// for a given (year, teamName) so we can detect tyre-supplier transitions across seasons/teams.
const BRIDGESTONE_1997 = new Set(['Arrows', 'Minardi', 'Prost', 'Stewart']);
const GOODYEAR_1998 = new Set(['Ferrari', 'Jordan', 'Sauber', 'Tyrrell', 'Williams']);
const MICHELIN_BY_YEAR: Record<number, Set<string>> = {
    2001: new Set(['Benetton', 'Jaguar', 'Minardi', 'Prost', 'Williams']),
    2002: new Set(['Jaguar', 'McLaren', 'Minardi', 'Renault', 'Toyota', 'Williams']),
    2003: new Set(['Jaguar', 'McLaren', 'Renault', 'Toyota', 'Williams']),
    2004: new Set(['BAR', 'Jaguar', 'McLaren', 'Renault', 'Toyota', 'Williams']),
    2005: new Set(['BAR', 'McLaren', 'Red Bull', 'Renault', 'Sauber', 'Toyota', 'Williams']),
    2006: new Set(['BMW Sauber', 'Honda', 'McLaren', 'Red Bull', 'Renault', 'Toro Rosso']),
};

function getTyreCode(year: number, teamName: string): string {
    if (year <= 1996) return 'G';
    if (year === 1997) return BRIDGESTONE_1997.has(teamName) ? 'B' : 'G';
    if (year === 1998) return GOODYEAR_1998.has(teamName) ? 'G' : 'B';
    if (year <= 2000) return 'B';
    if (year <= 2006) return MICHELIN_BY_YEAR[year]?.has(teamName) ? 'M' : 'B';
    if (year <= 2010) return 'B';
    return 'P';
}

// Rewritten to accept normalized Jolpi tables
export function getLapComparisonsPerRace(
    rounds: CsvDB<"id" | "season_id" | "name">,
    seasons: CsvDB<"id" | "year">,
    sessions: CsvDB<"id" | "round_id" | "type">,
    sessionEntries: CsvDB<"id" | "session_id" | "round_entry_id" | "laps_completed" | "time" | "position">,
    roundEntries: CsvDB<"id" | "round_id" | "team_driver_id">,
    teamDrivers: CsvDB<"id" | "driver_id" | "team_id">,
    drivers: CsvDB<"id" | "forename" | "surname" | "date_of_birth">,
    laps: CsvDB<"session_entry_id" | "number" | "time" | "position">,
    options: Partial<LapFilterOptions> = {},
    teams?: CsvDB<"id" | "name">,
    driverChampionships?: CsvDB<"id" | "driver_id" | "position" | "round_number" | "session_number" | "year">,
) {
    const opts: LapFilterOptions = { ...DEFAULT_LAP_FILTER_OPTIONS, ...options };

    // Count total scheduled rounds per season year (used to exclude in-progress seasons from title counts)
    const roundsPerYear: Record<number, number> = {};
    for (const round of Object.values(rounds.rows)) {
        const season = seasons.getRow(round.season_id);
        const year = parseInt(season?.year ?? "0", 10);
        if (year > 0) roundsPerYear[year] = (roundsPerYear[year] || 0) + 1;
    }

    // Count career World Championships from completed seasons
    const titlesByDriver: Record<DriverId, number> = {};
    if (driverChampionships) {
        const maxKeyByYear: Record<number, number> = {};
        for (const row of Object.values(driverChampionships.rows)) {
            const yr = parseInt(row.year, 10);
            const rn = parseInt(row.round_number || "0", 10);
            const sn = parseInt(row.session_number || "0", 10);
            if (isNaN(yr)) continue;
            const key = rn * 100 + sn;
            if (maxKeyByYear[yr] === undefined || key > maxKeyByYear[yr]) {
                maxKeyByYear[yr] = key;
            }
        }
        for (const row of Object.values(driverChampionships.rows)) {
            const yr = parseInt(row.year, 10);
            const rn = parseInt(row.round_number || "0", 10);
            const sn = parseInt(row.session_number || "0", 10);
            if (isNaN(yr) || row.position !== "1") continue;
            // Only count completed seasons (final championship round reached the season's round count)
            if (rn < (roundsPerYear[yr] || 0)) continue;
            if (rn * 100 + sn === maxKeyByYear[yr]) {
                titlesByDriver[row.driver_id] = (titlesByDriver[row.driver_id] || 0) + 1;
            }
        }
    }

    // Count all-time F1 Grand Prix race wins across all years
    const allRaceSessionIds = new Set<string>();
    for (const [sessionId, session] of Object.entries(sessions.rows)) {
        if (session.type === 'R') allRaceSessionIds.add(sessionId);
    }
    const winsByDriver: Record<DriverId, number> = {};
    for (const se of Object.values(sessionEntries.rows)) {
        if (se.position !== "1" || !allRaceSessionIds.has(se.session_id)) continue;
        const re = roundEntries.getRow(se.round_entry_id);
        const td = re ? teamDrivers.getRow(re.team_driver_id) : undefined;
        if (td) {
            winsByDriver[td.driver_id] = (winsByDriver[td.driver_id] || 0) + 1;
        }
    }

    // 1. Build racesData (1986+) and driversData for frontend
    const racesData: Record<RaceId, RaceData> = {};
    for (const [roundId, round] of Object.entries(rounds.rows)) {
        const season = seasons.getRow(round.season_id);
        const year = parseInt(season?.year ?? "0");
        if (year < PRE1996_START_YEAR) continue;
        racesData[roundId] = {
            raceId: roundId,
            year,
            name: round.name
        };
    }

    const driversData: Record<DriverId, DriverData> = {};
    const restricted1980sIds = new Set<DriverId>();
    const restricted1980sNames = new Set(RESTRICTED_1980S_DRIVERS.map(([f, s]) => `${f} ${s}`));
    for (const [driverId, driver] of Object.entries(drivers.rows)) {
        const parsedBirthYear = driver.date_of_birth ? parseInt(driver.date_of_birth.slice(0, 4), 10) : NaN;
        const titles = titlesByDriver[driverId] || 0;
        const wins = winsByDriver[driverId] || 0;
        driversData[driverId] = {
            driverId: driverId,
            forename: driver.forename,
            surname: driver.surname,
            ...(!isNaN(parsedBirthYear) ? { birthYear: parsedBirthYear } : {}),
            ...(titles > 0 ? { titles } : {}),
            ...(wins > 0 ? { wins } : {}),
        };
        if (restricted1980sNames.has(`${driver.forename} ${driver.surname}`)) {
            restricted1980sIds.add(driverId);
        }
    }

    // 2. Discover Race Sessions (type = 'R') and pre-1996 Qualifying Sessions (type = 'QB')
    const raceSessionIds = new Set<string>();
    const qualiSessionIds = new Set<string>();
    const sessionToRound: Record<string, string> = {};
    for (const [sessionId, session] of Object.entries(sessions.rows)) {
        const race = racesData[session.round_id];
        if (!race) continue;
        if (session.type === 'R') {
            raceSessionIds.add(sessionId);
            sessionToRound[sessionId] = session.round_id;
        } else if (session.type === 'QB' && race.year < 1996) {
            qualiSessionIds.add(sessionId);
            sessionToRound[sessionId] = session.round_id;
        }
    }

    // 3. Map teams/drivers for each SessionEntry
    const teamSessionEntriesMap: Record<string, Record<string, string[]>> = {};
    const raceEntrantsSets: Record<RaceId, Set<DriverId>> = {};
    // Compact "teamId_tyreCode" per (roundId, driverId) for transition detection in frontend
    const driverTeamTyrePerRace: Record<RaceId, Record<DriverId, string>> = {};
    const driverLapsMap: Record<string, number> = {};
    const seIdToDriver: Record<string, string> = {};
    // For pre-1996 qualifying: roundId -> teamId -> driverId -> best quali lap time (ms)
    const qualiTimesMap: Record<string, Record<string, Record<string, number>>> = {};

    for (const [seId, se] of Object.entries(sessionEntries.rows)) {
        const isRace = raceSessionIds.has(se.session_id);
        const isQuali = qualiSessionIds.has(se.session_id);
        if (!isRace && !isQuali) continue;

        const roundId = sessionToRound[se.session_id];
        const roundEntry = roundEntries.getRow(se.round_entry_id);
        if (!roundEntry) continue;

        const teamDriver = teamDrivers.getRow(roundEntry.team_driver_id);
        if (!teamDriver) continue;

        const driverId = teamDriver.driver_id;
        const teamId = teamDriver.team_id;
        const teamName = teams?.getValue(teamId, "name") ?? "";
        const year = racesData[roundId]?.year ?? 0;
        const tyreCode = getTyreCode(year, teamName);
        if (!driverTeamTyrePerRace[roundId]) driverTeamTyrePerRace[roundId] = {};
        driverTeamTyrePerRace[roundId][driverId] = `${teamId}_${tyreCode}`;

        if (isRace) {
            if (!teamSessionEntriesMap[roundId]) teamSessionEntriesMap[roundId] = {};
            if (!teamSessionEntriesMap[roundId][teamId]) teamSessionEntriesMap[roundId][teamId] = [];
            if (!raceEntrantsSets[roundId]) raceEntrantsSets[roundId] = new Set();

            teamSessionEntriesMap[roundId][teamId].push(seId);
            raceEntrantsSets[roundId].add(driverId);
            seIdToDriver[seId] = driverId;
            driverLapsMap[seId] = parseInt(se.laps_completed, 10) || 0;
        } else if (isQuali) {
            const qTime = parseTimeToMs(laps.getValue([seId, ""], "time"));
            if (qTime && !isNaN(qTime)) {
                if (!qualiTimesMap[roundId]) qualiTimesMap[roundId] = {};
                if (!qualiTimesMap[roundId][teamId]) qualiTimesMap[roundId][teamId] = {};
                const prevBest = qualiTimesMap[roundId][teamId][driverId];
                if (prevBest === undefined || qTime < prevBest) {
                    qualiTimesMap[roundId][teamId][driverId] = qTime;
                }
            }
        }
    }

    // 4. Compare laps between teammates!
    const lapComparisons: LapComparisons = {};
    const pre1996RaceData: LapComparisons = {};
    const pre1996QualiData: LapComparisons = {};

    // Pre-1996 Option A: Qualifying lap times (capped at 7% difference)
    for (const roundId of Object.keys(qualiTimesMap)) {
        for (const teamId of Object.keys(qualiTimesMap[roundId])) {
            const driverTimes = qualiTimesMap[roundId][teamId];
            const driversInTeam = Object.keys(driverTimes).sort();
            if (driversInTeam.length < 2) continue;

            const pairings = driversInTeam.length === 2 ? [driversInTeam] : getCombinations(driversInTeam, 2);
            for (const pairing of pairings) {
                const timeA = driverTimes[pairing[0]];
                const timeB = driverTimes[pairing[1]];
                if (timeA && timeB && !isNaN(timeA) && !isNaN(timeB) && timeB !== 0) {
                    const ratio = timeA / timeB;
                    if (ratio > MAX_QUALI_RATIO || ratio < 1 / MAX_QUALI_RATIO) continue;
                    const pairingKey = pairing.join('_');
                    if (!pre1996QualiData[roundId]) pre1996QualiData[roundId] = {};
                    if (!pre1996QualiData[roundId][pairingKey]) pre1996QualiData[roundId][pairingKey] = [];
                    pre1996QualiData[roundId][pairingKey].push(ratio);
                }
            }
        }
    }

    // Race sessions: Pre-1996 Option B (total race finish time) + 1996+ (lap-by-lap with optional filters)
    const anyFilterEnabled =
        opts.enableFuelAdjustment ||
        opts.enableLeadExclusion ||
        opts.enableOvertakeExclusion ||
        opts.enableTrafficExclusion;

    for (const roundId of Object.keys(teamSessionEntriesMap)) {
        const year = racesData[roundId]?.year;

        // Precompute per-race lap telemetry across all cars when any 1996+ filter is enabled
        const allSeIds: string[] = [];
        const seIdToTeam: Record<string, string> = {};
        let raceMaxLaps = 0;

        if (year && year >= 1996 && anyFilterEnabled) {
            for (const teamId of Object.keys(teamSessionEntriesMap[roundId])) {
                for (const seId of teamSessionEntriesMap[roundId][teamId]) {
                    allSeIds.push(seId);
                    seIdToTeam[seId] = teamId;
                    const lc = driverLapsMap[seId] || 0;
                    if (lc > raceMaxLaps) raceMaxLaps = lc;
                }
            }
        }

        const lapTimeMs: Record<string, number[]> = {};
        const lapPos: Record<string, number[]> = {};
        const cumTimeMs: Record<string, number[]> = {};
        const posToSeByLap: Record<number, Record<number, string>> = {};
        const pitSpikeLaps: Record<string, Set<number>> = {};
        const stintEndLaps: Record<string, number[]> = {};

        if (year && year >= 1996 && anyFilterEnabled && raceMaxLaps > 0) {
            const timesPerLap: Record<number, number[]> = {};

            for (const seId of allSeIds) {
                const lc = driverLapsMap[seId] || 0;
                const times: number[] = new Array(lc + 1).fill(NaN);
                const poss: number[] = new Array(lc + 1).fill(NaN);
                const cums: number[] = new Array(lc + 1).fill(NaN);
                let cum = 0;
                let cumValid = true;

                for (let lap = 1; lap <= lc; lap++) {
                    const row = laps.getRow([seId, String(lap)]);
                    const t = row ? parseTimeToMs(row.time) : NaN;
                    const p = row ? parseInt(row.position, 10) : NaN;
                    times[lap] = t;
                    poss[lap] = p;
                    if (!isNaN(t) && t > 0) {
                        if (cumValid) {
                            cum += t;
                            cums[lap] = cum;
                        }
                        if (!timesPerLap[lap]) timesPerLap[lap] = [];
                        timesPerLap[lap].push(t);
                    } else {
                        cumValid = false;
                    }
                    if (!isNaN(p)) {
                        if (!posToSeByLap[lap]) posToSeByLap[lap] = {};
                        posToSeByLap[lap][p] = seId;
                    }
                }
                lapTimeMs[seId] = times;
                lapPos[seId] = poss;
                cumTimeMs[seId] = cums;
            }

            // Compute field median lap time per lap to isolate individual pit stops from Safety Cars
            const fieldMedianMs: number[] = new Array(raceMaxLaps + 1).fill(NaN);
            for (let lap = 1; lap <= raceMaxLaps; lap++) {
                if (timesPerLap[lap] && timesPerLap[lap].length > 0) {
                    fieldMedianMs[lap] = computeMedian(timesPerLap[lap]);
                }
            }

            // Detect pit stops per driver (merging adjacent in-lap/out-lap spikes)
            for (const seId of allSeIds) {
                const lc = driverLapsMap[seId] || 0;
                const times = lapTimeMs[seId];
                const spikes = new Set<number>();
                const ends: number[] = [];

                let lap = 2;
                while (lap <= lc) {
                    const diff = times[lap] - fieldMedianMs[lap];
                    if (!isNaN(diff) && diff > 10000) {
                        spikes.add(lap);
                        ends.push(lap);
                        // If the immediately following out-lap is also spiked (>6s), merge as one stop
                        if (lap + 1 <= lc) {
                            const nextDiff = times[lap + 1] - fieldMedianMs[lap + 1];
                            if (!isNaN(nextDiff) && nextDiff > 6000) {
                                spikes.add(lap + 1);
                                lap += 2;
                                continue;
                            }
                        }
                    }
                    lap++;
                }

                // Treat finish line as empty-tank stint end only if driver finished within 2 laps of winner
                if (lc >= raceMaxLaps - 2) {
                    if (ends.length === 0 || ends[ends.length - 1] < lc) {
                        ends.push(lc);
                    }
                }
                pitSpikeLaps[seId] = spikes;
                stintEndLaps[seId] = ends;
            }
        }

        const getStintEnd = (seId: string, lap: number): number | null => {
            const ends = stintEndLaps[seId];
            if (!ends) return null;
            for (const endLap of ends) {
                if (endLap >= lap) return endLap;
            }
            return null;
        };

        const hadOnTrackPositionChange = (seId: string, lap: number): boolean => {
            if (lap <= 1) return false;
            const prevPos = lapPos[seId]?.[lap - 1];
            const currPos = lapPos[seId]?.[lap];
            if (isNaN(prevPos) || isNaN(currPos) || prevPos === currPos) return false;
            // Ignore if the driver themselves pitted on lap or lap-1
            if (pitSpikeLaps[seId]?.has(lap) || pitSpikeLaps[seId]?.has(lap - 1)) return false;
            // Check whether the car swapped with pitted on lap or lap-1
            const swappedSe =
                currPos < prevPos
                    ? posToSeByLap[lap - 1]?.[currPos] // car we moved ahead of
                    : posToSeByLap[lap]?.[prevPos];    // car that moved ahead of us
            if (swappedSe && (pitSpikeLaps[swappedSe]?.has(lap) || pitSpikeLaps[swappedSe]?.has(lap - 1))) {
                return false;
            }
            return true;
        };

        const isInTraffic = (seId: string, lap: number): boolean => {
            const pos = lapPos[seId]?.[lap];
            if (isNaN(pos) || pos <= 1) return false;
            const aheadSe = posToSeByLap[lap]?.[pos - 1];
            if (!aheadSe) return false;
            const myCum = cumTimeMs[seId]?.[lap];
            const aheadCum = cumTimeMs[aheadSe]?.[lap];
            if (isNaN(myCum) || isNaN(aheadCum)) return false;
            const gapMs = myCum - aheadCum;
            return gapMs >= 0 && gapMs < opts.trafficGapSeconds * 1000;
        };

        const isCruisingInLead = (teamId: string, d1SeId: string, d2SeId: string, lap: number): boolean => {
            const p1Se = posToSeByLap[lap]?.[1];
            if (!p1Se || (p1Se !== d1SeId && p1Se !== d2SeId)) return false;
            const p1Cum = cumTimeMs[p1Se]?.[lap];
            if (isNaN(p1Cum)) return false;
            // Find first car not on this team (covers both solo leads and 1-2 teammate parades)
            const posMap = posToSeByLap[lap];
            if (!posMap) return false;
            for (let p = 2; p <= allSeIds.length + 2; p++) {
                const otherSe = posMap[p];
                if (!otherSe) continue;
                if (seIdToTeam[otherSe] !== teamId) {
                    const otherCum = cumTimeMs[otherSe]?.[lap];
                    if (isNaN(otherCum)) return false;
                    return (otherCum - p1Cum) > opts.leadCapSeconds * 1000;
                }
            }
            return false;
        };

        for (const teamId of Object.keys(teamSessionEntriesMap[roundId])) {
            const seIds = teamSessionEntriesMap[roundId][teamId];
            if (seIds.length < 2) continue; // Needs at least 2 drivers (teammates)

            const driversInTeam = seIds.map(seId => seIdToDriver[seId]).sort();
            const pairings = driversInTeam.length === 2 ? [driversInTeam] : getCombinations(driversInTeam, 2);

            for (const pairing of pairings) {
                const d1SeId = seIds.find(id => seIdToDriver[id] === pairing[0]);
                const d2SeId = seIds.find(id => seIdToDriver[id] === pairing[1]);
                if (!d1SeId || !d2SeId) continue;

                const pairingKey = pairing.join('_');

                if (year && year < 1996) {
                    // For 1986-1990, restrict comparisons strictly to the iconic 1980s driver set
                    if (year < 1991 && (!restricted1980sIds.has(pairing[0]) || !restricted1980sIds.has(pairing[1]))) {
                        continue;
                    }
                    const timeA = parseTimeToMs(sessionEntries.getValue(d1SeId, "time"));
                    const timeB = parseTimeToMs(sessionEntries.getValue(d2SeId, "time"));
                    if (timeA && timeB && !isNaN(timeA) && !isNaN(timeB) && timeB !== 0) {
                        if (!pre1996RaceData[roundId]) pre1996RaceData[roundId] = {};
                        if (!pre1996RaceData[roundId][pairingKey]) pre1996RaceData[roundId][pairingKey] = [];
                        pre1996RaceData[roundId][pairingKey].push(timeA / timeB);
                    }
                } else {
                    const lapsA = driverLapsMap[d1SeId];
                    const lapsB = driverLapsMap[d2SeId];
                    const comparableLaps = Math.min(lapsA, lapsB);

                    if (isNaN(comparableLaps) || comparableLaps < MIN_COMPARABLE_LAPS) continue;

                    const ratios: number[] = [];

                    for (let lap = 1; lap <= comparableLaps; lap++) {
                        let timeA = anyFilterEnabled
                            ? lapTimeMs[d1SeId]?.[lap]
                            : parseTimeToMs(laps.getValue([d1SeId, String(lap)], "time"));
                        let timeB = anyFilterEnabled
                            ? lapTimeMs[d2SeId]?.[lap]
                            : parseTimeToMs(laps.getValue([d2SeId, String(lap)], "time"));

                        if (!timeA || !timeB || isNaN(timeA) || isNaN(timeB) || timeB === 0) continue;

                        if (opts.enableLeadExclusion && isCruisingInLead(teamId, d1SeId, d2SeId, lap)) {
                            continue;
                        }
                        if (
                            opts.enableOvertakeExclusion &&
                            (hadOnTrackPositionChange(d1SeId, lap) || hadOnTrackPositionChange(d2SeId, lap))
                        ) {
                            continue;
                        }
                        if (
                            opts.enableTrafficExclusion &&
                            (isInTraffic(d1SeId, lap) || isInTraffic(d2SeId, lap))
                        ) {
                            continue;
                        }
                        if (opts.enableFuelAdjustment && year && year <= 2009) {
                            // Exclude pit-stop spike laps themselves when fuel-adjusting
                            if (pitSpikeLaps[d1SeId]?.has(lap) || pitSpikeLaps[d2SeId]?.has(lap)) continue;
                            const endA = getStintEnd(d1SeId, lap);
                            const endB = getStintEnd(d2SeId, lap);
                            if (endA !== null && endB !== null) {
                                const remA = Math.max(0, endA - lap);
                                const remB = Math.max(0, endB - lap);
                                timeA = timeA / (1 + opts.fuelPenaltyPerLap * remA);
                                timeB = timeB / (1 + opts.fuelPenaltyPerLap * remB);
                            }
                        }

                        ratios.push(timeA / timeB);
                    }

                    if (ratios.length >= MIN_COMPARABLE_LAPS) {
                        if (!lapComparisons[roundId]) lapComparisons[roundId] = {};
                        lapComparisons[roundId][pairingKey] = ratios;
                    }
                }
            }
        }
    }

    const raceEntrants: Record<RaceId, DriverId[]> = {};
    for (const [roundId, driverSet] of Object.entries(raceEntrantsSets)) {
        raceEntrants[roundId] = Array.from(driverSet);
    }

    return { racesData, driversData, raceEntrants, driverTeamTyrePerRace, lapComparisons, pre1996RaceData, pre1996QualiData };
}
