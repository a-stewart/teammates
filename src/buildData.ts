import { getLapComparisonsPerRace, CsvDB } from './parser';
import * as fs from 'fs';
import * as path from 'path';

console.log("Loading datasets...");
const results = new CsvDB("results", ["raceId","driverId","constructorId","laps"], ["raceId","driverId"]);
const laps = new CsvDB("lap_times", ["raceId","driverId","lap","time","milliseconds"], ["raceId","driverId","lap"]);
const races = new CsvDB("races", ["raceId","year","name"], ["raceId"]);
const drivers = new CsvDB("drivers", ["driverId","forename","surname"], ["driverId"]);

console.log("Processing lap comparisons per race...");
const comparisons = getLapComparisonsPerRace(results, laps);

const outputStr = `const racesData = ${JSON.stringify(races.rows)};\nconst driversData = ${JSON.stringify(drivers.rows)};\nconst lapDataPerRace = ${JSON.stringify(comparisons)};\n`;

const outPath = path.join(__dirname, '..', 'dist', 'lap_data.js');
// Ensure dist exists
if (!fs.existsSync(path.dirname(outPath))) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
}
fs.writeFileSync(outPath, outputStr);
console.log("Data successfully written to dist/lap_data.js!");
