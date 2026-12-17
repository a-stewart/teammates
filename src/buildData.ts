import { getLapComparisonsPerRace, CsvDB, TRAFFIC_GAP_SECONDS } from './parser';
import { extractOvertakeDataset } from './overtakeParser';
import * as fs from 'fs';
import * as path from 'path';

// Download new data from: https://api.jolpi.ca/data/dumps/download/delayed/?dump_type=csv

console.log("Loading datasets...");
const rounds = new CsvDB("formula_one_round", ["id", "season_id", "name", "circuit_id"], ["id"]);
const seasons = new CsvDB("formula_one_season", ["id", "year"], ["id"]);
const sessions = new CsvDB("formula_one_session", ["id", "round_id", "type", "is_cancelled"], ["id"]);
const sessionEntries = new CsvDB("formula_one_sessionentry", ["id", "session_id", "round_entry_id", "laps_completed", "time", "position"], ["id"]);
const roundEntries = new CsvDB("formula_one_roundentry", ["id", "round_id", "team_driver_id"], ["id"]);
const teamDrivers = new CsvDB("formula_one_teamdriver", ["id", "driver_id", "team_id"], ["id"]);
const teams = new CsvDB("formula_one_team", ["id", "name"], ["id"]);
const driverChampionships = new CsvDB("formula_one_driverchampionship", ["id", "driver_id", "position", "round_number", "session_number", "year"], ["id"]);
const drivers = new CsvDB("formula_one_driver", ["id", "forename", "surname", "date_of_birth"], ["id"]);
const laps = new CsvDB("formula_one_lap", ["session_entry_id", "number", "time", "position"], ["session_entry_id", "number"]);

console.log("Processing baseline lap comparisons per race...");
const comparisons = getLapComparisonsPerRace(rounds, seasons, sessions, sessionEntries, roundEntries, teamDrivers, drivers, laps, {
    enableFuelAdjustment: false,
    enableTrafficExclusion: false,
}, teams, driverChampionships);

console.log("Processing refueling-era (1996-2009) fuel-adjusted lap comparisons...");
const fuelComparisons = getLapComparisonsPerRace(rounds, seasons, sessions, sessionEntries, roundEntries, teamDrivers, drivers, laps, {
    enableFuelAdjustment: true,
    enableTrafficExclusion: false,
}, teams);

console.log(`Processing traffic-filtered (<${TRAFFIC_GAP_SECONDS}s) lap comparisons...`);
const trafficComparisons = getLapComparisonsPerRace(rounds, seasons, sessions, sessionEntries, roundEntries, teamDrivers, drivers, laps, {
    enableFuelAdjustment: false,
    enableTrafficExclusion: true,
    trafficGapSeconds: TRAFFIC_GAP_SECONDS,
}, teams);

console.log(`Processing fuel + traffic (<${TRAFFIC_GAP_SECONDS}s) lap comparisons...`);
const fuelAndTrafficComparisons = getLapComparisonsPerRace(rounds, seasons, sessions, sessionEntries, roundEntries, teamDrivers, drivers, laps, {
    enableFuelAdjustment: true,
    enableTrafficExclusion: true,
    trafficGapSeconds: TRAFFIC_GAP_SECONDS,
}, teams);

function getMedian(values: number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function compactMedians(
    source: Record<string, Record<string, number[]>>,
    minYear: number,
    maxYear: number,
): Record<string, Record<string, number[]>> {
    const out: Record<string, Record<string, number[]>> = {};
    for (const [raceId, pairings] of Object.entries(source)) {
        const year = comparisons.racesData[raceId]?.year;
        if (!year || year < minYear || year > maxYear) continue;
        out[raceId] = {};
        for (const [pairingKey, ratios] of Object.entries(pairings)) {
            if (ratios.length > 0) {
                out[raceId][pairingKey] = [getMedian(ratios)];
            }
        }
    }
    return out;
}

// Store precomputed medians for toggle variants to keep src/lap_data.ts compact
const fuelAdjustedLapData = compactMedians(fuelComparisons.lapComparisons, 1996, 2009);
const trafficFilteredLapData = compactMedians(trafficComparisons.lapComparisons, 1996, 9999);
const fuelAndTrafficLapData = compactMedians(fuelAndTrafficComparisons.lapComparisons, 1996, 2009);

const outputStr = `/*!
 * Generated from the jolpica-f1 CSV dataset (https://github.com/jolpica/jolpica-f1).
 * Adapted via src/parser.ts and src/buildData.ts (filtered sessions, teammate lap-time
 * and qualifying ratios, refueling-era fuel adjustments, and traffic filtering).
 *
 * License: Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0)
 * https://creativecommons.org/licenses/by-nc-sa/4.0/
 * Non-commercial use only. See THIRD_PARTY_NOTICES.md and jolpica-f1 TERMS.md for details.
 */
var racesData: Record<RaceId, RaceData> = ${JSON.stringify(comparisons.racesData)};
var driversData: Record<DriverId, DriverData> = ${JSON.stringify(comparisons.driversData)};
var raceEntrants: Record<RaceId, DriverId[]> = ${JSON.stringify(comparisons.raceEntrants)};
var driverTeamTyrePerRace: Record<RaceId, Record<DriverId, string>> = ${JSON.stringify(comparisons.driverTeamTyrePerRace)};
var lapDataPerRace: Record<RaceId, Record<PairingKey, number[]>> = ${JSON.stringify(comparisons.lapComparisons)};
var fuelAdjustedLapData: Record<RaceId, Record<PairingKey, number[]>> = ${JSON.stringify(fuelAdjustedLapData)};
var trafficFilteredLapData: Record<RaceId, Record<PairingKey, number[]>> = ${JSON.stringify(trafficFilteredLapData)};
var fuelAndTrafficLapData: Record<RaceId, Record<PairingKey, number[]>> = ${JSON.stringify(fuelAndTrafficLapData)};
var pre1996RaceData: Record<RaceId, Record<PairingKey, number[]>> = ${JSON.stringify(comparisons.pre1996RaceData)};
var pre1996QualiData: Record<RaceId, Record<PairingKey, number[]>> = ${JSON.stringify(comparisons.pre1996QualiData)};
`;

const outPath = path.join(__dirname, 'lap_data.ts');
fs.writeFileSync(outPath, outputStr);
console.log("Data successfully written to src/lap_data.ts!");

console.log("Extracting 1996+ catching & overtaking episodes...");
const overtakeData = extractOvertakeDataset(
    rounds,
    seasons,
    sessions,
    sessionEntries,
    roundEntries,
    teamDrivers,
    comparisons.driversData,
    laps,
);

const overtakeOutputStr = `/*!
 * Generated from the jolpica-f1 CSV dataset (https://github.com/jolpica/jolpica-f1).
 * Adapted via src/overtakeParser.ts and src/buildData.ts (1996+ non-teammate catching
 * and overtaking survival episodes).
 *
 * License: Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0)
 * https://creativecommons.org/licenses/by-nc-sa/4.0/
 * Non-commercial use only. See THIRD_PARTY_NOTICES.md and jolpica-f1 TERMS.md for details.
 */
var overtakeCircuitsData: Record<CircuitId, OvertakeCircuitInfo> = ${JSON.stringify(overtakeData.circuits)};
var overtakeDriversData: Record<DriverId, OvertakeDriverInfo> = ${JSON.stringify(overtakeData.drivers)};
var overtakeRacesData: Record<RaceId, OvertakeRaceInfo> = ${JSON.stringify(overtakeData.races)};
var overtakeEpisodesData: OvertakeEpisodeTuple[] = ${JSON.stringify(overtakeData.episodes)};
`;

const overtakeOutPath = path.join(__dirname, 'overtake_data.ts');
fs.writeFileSync(overtakeOutPath, overtakeOutputStr);
console.log(`Overtake data written to src/overtake_data.ts (${overtakeData.episodes.length} episodes)!`);
