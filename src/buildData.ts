import { getLapComparisonsPerRace, CsvDB } from './parser';
import * as fs from 'fs';
import * as path from 'path';

// Download new data from: https://api.jolpi.ca/data/dumps/download/delayed/?dump_type=csv

console.log("Loading datasets...");
const rounds = new CsvDB("formula_one_round", ["id", "season_id", "name"], ["id"]);
const seasons = new CsvDB("formula_one_season", ["id", "year"], ["id"]);
const sessions = new CsvDB("formula_one_session", ["id", "round_id", "type"], ["id"]);
const sessionEntries = new CsvDB("formula_one_sessionentry", ["id", "session_id", "round_entry_id", "laps_completed", "time"], ["id"]);
const roundEntries = new CsvDB("formula_one_roundentry", ["id", "round_id", "team_driver_id"], ["id"]);
const teamDrivers = new CsvDB("formula_one_teamdriver", ["id", "driver_id", "team_id"], ["id"]);
const drivers = new CsvDB("formula_one_driver", ["id", "forename", "surname"], ["id"]);
const laps = new CsvDB("formula_one_lap", ["session_entry_id", "number", "time"], ["session_entry_id", "number"]);

console.log("Processing lap comparisons per race...");
const comparisons = getLapComparisonsPerRace(rounds, seasons, sessions, sessionEntries, roundEntries, teamDrivers, drivers, laps);

const outputStr = `
var racesData: Record<RaceId, RaceData> = ${JSON.stringify(comparisons.racesData)};
var driversData: Record<DriverId, DriverData> = ${JSON.stringify(comparisons.driversData)};
var lapDataPerRace: Record<RaceId, Record<PairingKey, number[]>> = ${JSON.stringify(comparisons.lapComparisons)};
var pre1996RaceData: Record<RaceId, Record<PairingKey, number[]>> = ${JSON.stringify(comparisons.pre1996RaceData)};
var pre1996QualiData: Record<RaceId, Record<PairingKey, number[]>> = ${JSON.stringify(comparisons.pre1996QualiData)};
`;

const outPath = path.join(__dirname, 'lap_data.ts');
fs.writeFileSync(outPath, outputStr);
console.log("Data successfully written to src/lap_data.ts!");
