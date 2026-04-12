import { getLapComparisonsPerRace, CsvDB } from './parser';
import * as fs from 'fs';
import * as path from 'path';

// Download new data from: https://api.jolpi.ca/data/dumps/download/delayed/?dump_type=csv

console.log("Loading datasets...");
const rounds = new CsvDB("formula_one_round", ["id", "season_id", "name"], ["id"]);
const seasons = new CsvDB("formula_one_season", ["id", "year"], ["id"]);
const sessions = new CsvDB("formula_one_session", ["id", "round_id", "type"], ["id"]);
const sessionEntries = new CsvDB("formula_one_sessionentry", ["id", "session_id", "round_entry_id", "laps_completed"], ["id"]);
const roundEntries = new CsvDB("formula_one_roundentry", ["id", "round_id", "team_driver_id"], ["id"]);
const teamDrivers = new CsvDB("formula_one_teamdriver", ["id", "driver_id", "team_id"], ["id"]);
const drivers = new CsvDB("formula_one_driver", ["id", "forename", "surname"], ["id"]);
const laps = new CsvDB("formula_one_lap", ["session_entry_id", "number", "time"], ["session_entry_id", "number"]);

console.log("Processing lap comparisons per race...");
const comparisons = getLapComparisonsPerRace(rounds, seasons, sessions, sessionEntries, roundEntries, teamDrivers, drivers, laps);

const outputStr = `const racesData = ${JSON.stringify(comparisons.racesData)};\nconst driversData = ${JSON.stringify(comparisons.driversData)};\nconst lapDataPerRace = ${JSON.stringify(comparisons.lapComparisons)};\n`;

const outPath = path.join(__dirname, '..', 'dist', 'lap_data.js');
// Ensure dist exists
if (!fs.existsSync(path.dirname(outPath))) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
}
fs.writeFileSync(outPath, outputStr);
console.log("Data successfully written to dist/lap_data.js!");
