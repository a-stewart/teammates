import * as fs from 'fs';
import * as path from 'path';

// Force an object to be an array for consistent key generation
export function forceArray(maybeArray: string | string[]): string[] {
    return Array.isArray(maybeArray) ? maybeArray : [maybeArray];
}

// Basic object to handle a CSV file and make it easy to parse.
export class CsvDB {
    headersIndex: Record<string, number> = {};
    rows: Record<string, Record<string, string>> = {};

    constructor(dataset: string, headers: string[], index: string | string[]) {
        const filePath = path.join(__dirname, 'f1db_csv', `${dataset}.csv`);
        const fileContent = fs.readFileSync(filePath, 'utf8');
        
        const lines = fileContent.trim().split('\n');
        let inHeader = true;

        for (let line of lines) {
            line = line.trim();
            if (!line) continue;
            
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

            this.rows[key] = {};
            for (const h of headers) {
                this.rows[key][h] = row[this.headersIndex[h]];
            }
        }
    }

    getRow(id: string | string[]) {
        const key = forceArray(id).join('_');
        return this.rows[key];
    }

    getValue(id: string | string[], field: string) {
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

// Minimum number of laps two drivers must simultaneously complete to be statistically compared
export const MIN_COMPARABLE_LAPS = 15;

// Returns a map of Race -> Pairing -> List of Relative Lap Times
export function getLapComparisonsPerRace(results: CsvDB, laps: CsvDB) {
    // Get the constructor pairings for every race.
    const constructors: Record<string, string[]> = {};

    for (const result of Object.values(results.rows)) {
        const raceId = result["raceId"];
        const constructorId = result["constructorId"];
        const key = `${raceId}_${constructorId}`;
        
        if (constructors[key]) {
            constructors[key].push(result["driverId"]);
        } else {
            constructors[key] = [result["driverId"]];
        }
    }

    // This will hold the map: raceId -> { "driver1_driver2": [lapRatios] }
    const lapComparisons: Record<string, Record<string, number[]>> = {};

    for (const [key, driverIds] of Object.entries(constructors)) {
        const [raceId, constructorId] = key.split('_');

        const numDrivers = driverIds.length;
        if (numDrivers < 2) continue;

        driverIds.sort();
        const pairings = numDrivers === 2 ? [driverIds] : getCombinations(driverIds, 2);

        for (const pairing of pairings) {
            const lapAStr = results.getValue([raceId, pairing[0]], "laps");
            const lapBStr = results.getValue([raceId, pairing[1]], "laps");
            
            const lapsA = lapAStr ? parseInt(lapAStr, 10) : 0;
            const lapsB = lapBStr ? parseInt(lapBStr, 10) : 0;
            
            const comparableLaps = Math.min(lapsA, lapsB);
            if (isNaN(comparableLaps) || comparableLaps < MIN_COMPARABLE_LAPS) continue;

            const pairingKey = pairing.join('_');

            if (!lapComparisons[raceId]) {
                lapComparisons[raceId] = {};
            }
            if (!lapComparisons[raceId][pairingKey]) {
                lapComparisons[raceId][pairingKey] = [];
            }

            const lapComparisonsForPair = lapComparisons[raceId][pairingKey];

            for (let lap = 1; lap <= comparableLaps; lap++) {
                const lapId = String(lap);

                const timeA = laps.getValue([raceId, pairing[0], lapId], "milliseconds");
                const timeB = laps.getValue([raceId, pairing[1], lapId], "milliseconds");

                if (timeA && timeB) {
                    const driverALap = parseInt(timeA, 10);
                    const driverBLap = parseInt(timeB, 10);
                    
                    if (!isNaN(driverALap) && !isNaN(driverBLap) && driverBLap !== 0) {
                        lapComparisonsForPair.push(driverALap / driverBLap);
                    }
                }
            }
        }
    }

    return lapComparisons;
}
