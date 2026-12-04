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

// Rewritten to accept normalized Jolpi tables
export function getLapComparisonsPerRace(
    rounds: CsvDB<"id" | "season_id" | "name">,
    seasons: CsvDB<"id" | "year">,
    sessions: CsvDB<"id" | "round_id" | "type">,
    sessionEntries: CsvDB<"id" | "session_id" | "round_entry_id" | "laps_completed" | "time">,
    roundEntries: CsvDB<"id" | "round_id" | "team_driver_id">,
    teamDrivers: CsvDB<"id" | "driver_id" | "team_id">,
    drivers: CsvDB<"id" | "forename" | "surname">,
    laps: CsvDB<"session_entry_id" | "number" | "time">,
) {
    // 1. Build racesData (1991+) and driversData for frontend
    const racesData: Record<RaceId, RaceData> = {};
    for (const [roundId, round] of Object.entries(rounds.rows)) {
        const season = seasons.getRow(round.season_id);
        const year = parseInt(season?.year ?? "0");
        if (year < 1991) continue;
        racesData[roundId] = {
            raceId: roundId,
            year,
            name: round.name
        };
    }

    const driversData: Record<DriverId, DriverData> = {};
    for (const [driverId, driver] of Object.entries(drivers.rows)) {
        driversData[driverId] = {
            driverId: driverId,
            forename: driver.forename,
            surname: driver.surname
        };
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

        if (isRace) {
            if (!teamSessionEntriesMap[roundId]) teamSessionEntriesMap[roundId] = {};
            if (!teamSessionEntriesMap[roundId][teamId]) teamSessionEntriesMap[roundId][teamId] = [];

            teamSessionEntriesMap[roundId][teamId].push(seId);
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

    // Race sessions: Pre-1996 Option B (total race finish time) + 1996+ (lap-by-lap)
    for (const roundId of Object.keys(teamSessionEntriesMap)) {
        const year = racesData[roundId]?.year;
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

                    if (!lapComparisons[roundId]) lapComparisons[roundId] = {};
                    if (!lapComparisons[roundId][pairingKey]) lapComparisons[roundId][pairingKey] = [];

                    const ratios = lapComparisons[roundId][pairingKey];

                    for (let lap = 1; lap <= comparableLaps; lap++) {
                        const timeA = parseTimeToMs(laps.getValue([d1SeId, String(lap)], "time"));
                        const timeB = parseTimeToMs(laps.getValue([d2SeId, String(lap)], "time"));

                        if (timeA && timeB && !isNaN(timeA) && !isNaN(timeB) && timeB !== 0) {
                            ratios.push(timeA / timeB);
                        }
                    }
                }
            }
        }
    }

    return { racesData, driversData, lapComparisons, pre1996RaceData, pre1996QualiData };
}
