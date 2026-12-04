declare const uPlot: any;

// AI - never try and define the below variables, you will crash the IDE.
// declare const racesData: Record<RaceId, RaceData>;
// declare const driversData: Record<DriverId, DriverData>;
// declare const raceEntrants: Record<RaceId, DriverId[]>;
// declare const driverTeamTyrePerRace: Record<RaceId, Record<DriverId, string>>;
// declare const lapDataPerRace: Record<RaceId, Record<PairingKey, number[]>>;
// declare const fuelAdjustedLapData: Record<RaceId, Record<PairingKey, number[]>>;
// declare const trafficFilteredLapData: Record<RaceId, Record<PairingKey, number[]>>;
// declare const fuelAndTrafficLapData: Record<RaceId, Record<PairingKey, number[]>>;
// declare const pre1996RaceData: Record<RaceId, Record<PairingKey, number[]>>;
// declare const pre1996QualiData: Record<RaceId, Record<PairingKey, number[]>>;

type Pre1996Mode = 'none' | 'combined' | 'race' | 'quali';
const PRE1996_STORAGE_KEY = 'f1_pre1996_mode';
const FUEL_OFFSET_STORAGE_KEY = 'f1_fuel_offsets';
const TRAFFIC_FILTER_STORAGE_KEY = 'f1_exclude_traffic';
const TRANSITION_DECAY_STORAGE_KEY = 'f1_transition_decay';
const AGE_CURVE_STORAGE_KEY = 'f1_age_curve';
const RANKING_WINDOW_STORAGE_KEY = 'f1_ranking_window';
const DEFAULT_RANKING_WINDOW = 25;

// Subtle Bayesian shrinkage prior weight toward 0% (X = 0) to damp short-career / low-sample spikes
// without over-shrinking thin pre-1994 chains (like 1988-1993 Prost/Senna)
const BAYESIAN_PRIOR_WEIGHT = 0.02;

// Transition penalties expressed as equivalent missed races (used when Transition Decay is enabled).
// Team, tyre, and season changes compound; major rule changes negate team/tyre changes.
const TEAM_CHANGE = 10;   // Consider a change in team the same as missing 10 races
const TYRE_CHANGE = 8;    // Consider a change in tyre manufacturer the same as missing 8 races
const SEASON_CHANGE = 3;  // Small per-season penalty to keep transitive era links strong
const MAX_MISSED_RACES_PER_YEAR = 10; // Cap missed-race penalty at 10 per missed year (same as a team change)
const RULE_CHANGES: Record<number, number> = {
    1998: 10, // Grooved tyres & narrow track
    2009: 15, // Slick tyres, major aero reset, and KERS
    2014: 20, // Start of turbo-hybrid era
    2022: 12, // Start of ground-effect era
    2026: 12, // End of ground-effect / active aero & new PU era
};
const TRANSITION_DECAY_BASE = 0.90; // Each effective missed race scales continuity by 0.90^n

// Empirical F1 age & rookie curve parameters (measured across 1996-2026 within-driver seasons):
// Teen/young ramp-up below age 24, flat prime ages 24-30, gradual decline past age 30.
const AGE_PRIME_START = 24;
const AGE_PRIME_END = 30;
const AGE_MAX_DECLINE_AGE = 38;
const AGE_RAMP_SLOPE = 0.0004;     // +0.04% slower per year under age 24
const AGE_DECLINE_SLOPE = 0.0003;  // +0.03% slower per year over age 30 (capped at age 38 -> +0.24%)
const ROOKIE_RACES_EDGE = 18;      // First N compared races get softer continuity
const VETERAN_AGE_EDGE = 35;       // Age >= 35 gets softer continuity
const AGE_EDGE_CONTINUITY_FACTOR = 0.5;

// Combined Pre-1996 calibration constants:
// Scales 1994-1995 qualifying gaps to match 1996-1998 race-pace spread, blends with
// 1991-1995 race finish times when both exist, rejects >4% raw quali outliers, and caps
// the resulting per-race delta at ±1.0% (Huber soft-cap also applies during relaxation).
const PRE1996_QUALI_SCALE = 0.45;
const PRE1996_QUALI_MAX_RAW = 0.04;
const PRE1996_MAX_DELTA = 0.01;
const PRE1996_RACE_BLEND_WEIGHT = 0.5;

function getSavedPre1996Mode(): Pre1996Mode {
    const saved = localStorage.getItem(PRE1996_STORAGE_KEY);
    if (saved === 'combined' || saved === 'race' || saved === 'quali' || saved === 'none') {
        return saved;
    }
    return 'none';
}

function getSavedBool(key: string, defaultValue: boolean): boolean {
    const saved = localStorage.getItem(key);
    if (saved === null) return defaultValue;
    return saved !== 'false';
}

function getSavedRankingWindow(): number {
    const saved = parseInt(localStorage.getItem(RANKING_WINDOW_STORAGE_KEY) || '', 10);
    if (!isNaN(saved) && saved >= 1) return saved;
    return DEFAULT_RANKING_WINDOW;
}

let pre1996Mode: Pre1996Mode = getSavedPre1996Mode();
let estimateFuelOffsets: boolean = getSavedBool(FUEL_OFFSET_STORAGE_KEY, true);
let excludeTraffic: boolean = getSavedBool(TRAFFIC_FILTER_STORAGE_KEY, true);
let useTransitionDecay: boolean = getSavedBool(TRANSITION_DECAY_STORAGE_KEY, true);
let useAgeCurve: boolean = getSavedBool(AGE_CURVE_STORAGE_KEY, true);
let rankingWindowSize: number = getSavedRankingWindow();
let lastPerformances: Record<DriverId, (number | null)[]> | null = null;

function getMedian(values: number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted[mid];
}

// ------------------------------------------------------------------------------------------------
// Force Directed Simulation Globals
// ------------------------------------------------------------------------------------------------
interface SimNode {
    X: number; // log(Y): 0 = baseline, negative = faster, positive = slower
    teammates: { tmId: DriverId, ratio: number, logRatio: number }[]; // ratio = driver time / teammate time
    prevRaceIndex: number | null;
    nextRaceIndex: number | null;
    prevBaseFactor: number;
    nextBaseFactor: number;
    prevTransitionFactor: number;
    nextTransitionFactor: number;
    prevAgeDelta: number;      // expected X(curr) - X(prev) from empirical age curve
    nextAgeDelta: number;      // expected X(curr) - X(next) from empirical age curve
    prevAgeEdgeFactor: number; // looser continuity during rookie/veteran edge phases
    nextAgeEdgeFactor: number;
}

let driverNodes: Record<DriverId, Record<number, SimNode>> = {};
let driverRacedIndices: Record<DriverId, number[]> = {};
let raceNodes: SimNode[][] = [];
let sortedRaces: RaceData[] = [];
let raceIndexMap: Record<RaceId, number> = {};
let raceLabels: string[] = [];
let chartInstance: any = null;
let driverIdList: DriverId[] = [];

function driverId(forename: string, surname: string): DriverId {
    for (const [id, driver] of Object.entries(driversData)) {
        if (driver.forename === forename && driver.surname === surname) {
            return id;
        }
    }
    return '';
}


// The anchor driver
const ALONSO_ID: DriverId = driverId('Fernando', 'Alonso');
const ALONSO_FIXED_RACE_ID: RaceId = "766"; // 2005 Chinese GP

// Late-80s / early-90s icons explicitly exempted from the 20-race minimum
const EXEMPT_DRIVERS: [string, string][] = [
    ['Ayrton', 'Senna'],
    ['Alain', 'Prost'],
    ['Nigel', 'Mansell'],
    ['Nelson', 'Piquet'],
    // Included as a teammate bridge connecting Nigel Mansell's 1988 & 1991-1992 Williams seasons to Michael Schumacher in 1993
    ['Riccardo', 'Patrese'],
];
const EXEMPT_DRIVER_IDS = new Set<DriverId>(
    EXEMPT_DRIVERS.map(([forename, surname]) => driverId(forename, surname)).filter(Boolean)
);

// Minimum drivers in a race before applying per-race 0% averaging pull (avoids forcing
// sparse 2-4 car lead-lap-only races in 1991-1993 to average 0% across only front-runners)
const MIN_RACE_NODES_FOR_AVG = 8;

const FIXED_COLOURS = new Map<DriverId, string>();
FIXED_COLOURS.set(ALONSO_ID, '#009dff');
FIXED_COLOURS.set(driverId('Michael', 'Schumacher'), '#ff0000');
FIXED_COLOURS.set(driverId('Kimi', 'Räikkönen'), '#939393');
FIXED_COLOURS.set(driverId('Lewis', 'Hamilton'), '#eeff00ff');
FIXED_COLOURS.set(driverId('Sebastian', 'Vettel'), '#0000ff');
FIXED_COLOURS.set(driverId('Max', 'Verstappen'), '#0000ff');
FIXED_COLOURS.set(driverId('Charles', 'Leclerc'), '#ff0000');
FIXED_COLOURS.set(driverId('Lando', 'Norris'), '#0dff00ff');
FIXED_COLOURS.set(driverId('Ayrton', 'Senna'), '#facc15');
FIXED_COLOURS.set(driverId('Alain', 'Prost'), '#f43f5e');
FIXED_COLOURS.set(driverId('Nigel', 'Mansell'), '#38bdf8');
FIXED_COLOURS.set(driverId('Nelson', 'Piquet'), '#fb923c');

function getDriverColour(dId: DriverId): string {
    const h = (parseInt(dId, 10) * 137.5) % 360;
    return FIXED_COLOURS.get(dId) ?? `hsl(${h}, 70%, 65%)`;
}

function xToPerfPct(x: number): number {
    return 100 * (1 - Math.exp(x));
}

function getAgePaceOffset(age: number): number {
    if (age < AGE_PRIME_START) {
        return AGE_RAMP_SLOPE * (AGE_PRIME_START - age);
    }
    if (age > AGE_PRIME_END) {
        return AGE_DECLINE_SLOPE * Math.min(age - AGE_PRIME_END, AGE_MAX_DECLINE_AGE - AGE_PRIME_END);
    }
    return 0;
}

function getDriverAgeAtRace(dId: DriverId, raceIdx: number): number | null {
    const birthYear = driversData[dId]?.birthYear;
    const raceYear = sortedRaces[raceIdx]?.year;
    if (!birthYear || !raceYear) return null;
    return raceYear - birthYear;
}

function getDriverRatingAtRace(dId: DriverId, raceIdx: number): { rating: number; carriedForward: boolean } | null {
    const nodesByRace = driverNodes[dId];
    if (!nodesByRace) return null;
    if (nodesByRace[raceIdx]) {
        return { rating: xToPerfPct(nodesByRace[raceIdx].X), carriedForward: false };
    }
    const indices = driverRacedIndices[dId];
    if (!indices || indices.length === 0) return null;
    // Binary search for the most recent previous race index where this driver has a rating
    let lo = 0;
    let hi = indices.length - 1;
    let prevIdx = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (indices[mid] < raceIdx) {
            prevIdx = indices[mid];
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    if (prevIdx !== -1 && nodesByRace[prevIdx]) {
        return { rating: xToPerfPct(nodesByRace[prevIdx].X), carriedForward: true };
    }
    return null;
}

const MISSED_RACE_DECAY = 0.6;
const MISSED_RACE_THRESHOLD = 35;
const MISSED_RACE_DECAY_MODE = false;

function initDataStructures(
    mode: Pre1996Mode = pre1996Mode,
    useFuelOffsets: boolean = estimateFuelOffsets,
    useTrafficFilter: boolean = excludeTraffic,
) {
    // Reset existing chart and simulation structures when (re)initializing
    if (chartInstance) {
        chartInstance.destroy();
        chartInstance = null;
    }
    driverNodes = {};
    driverRacedIndices = {};
    raceNodes = [];
    sortedRaces = [];
    raceIndexMap = {};
    raceLabels = [];
    driverIdList = [];

    // 1. Filter and Sort Races
    const minYear = (mode === 'race' || mode === 'combined') ? 1986 : mode === 'quali' ? 1994 : 1996;
    sortedRaces = Object.values(racesData)
        .filter(r => r.year >= minYear)
        .sort((a, b) => {
            if (a.year !== b.year) return a.year - b.year;
            return parseInt(a.raceId, 10) - parseInt(b.raceId, 10);
        });

    sortedRaces.forEach((race, i) => raceIndexMap[race.raceId] = i);
    raceLabels = sortedRaces.map(r => `${r.year} ${r.name}`);

    // 2. Parse nodes and lap ratios
    const ingestRace = (raceId: RaceId, pairings: Record<PairingKey, number[]>) => {
        const raceIndex = raceIndexMap[raceId];
        if (raceIndex === undefined) return;

        const driverRatiosForRace: Record<string, { tmId: string, ratio: number, logRatio: number }[]> = {};

        for (const [pairingStr, ratios] of Object.entries(pairings)) {
            if (ratios.length === 0) continue;
            const medianForPair = getMedian(ratios);
            if (medianForPair <= 0) continue;
            const logMed = Math.log(medianForPair);
            const [driverA, driverB] = pairingStr.split('_');

            if (!driverRatiosForRace[driverA]) driverRatiosForRace[driverA] = [];
            driverRatiosForRace[driverA].push({ tmId: driverB, ratio: medianForPair, logRatio: logMed });

            if (!driverRatiosForRace[driverB]) driverRatiosForRace[driverB] = [];
            driverRatiosForRace[driverB].push({ tmId: driverA, ratio: 1 / medianForPair, logRatio: -logMed });
        }

        // Populate driverNodes
        for (const [driverId, tmRatios] of Object.entries(driverRatiosForRace)) {
            if (!driverNodes[driverId]) driverNodes[driverId] = {};
            driverNodes[driverId][raceIndex] = {
                X: 0.0,
                teammates: tmRatios,
                prevRaceIndex: null,
                nextRaceIndex: null,
                prevBaseFactor: 1.0,
                nextBaseFactor: 1.0,
                prevTransitionFactor: 1.0,
                nextTransitionFactor: 1.0,
                prevAgeDelta: 0.0,
                nextAgeDelta: 0.0,
                prevAgeEdgeFactor: 1.0,
                nextAgeEdgeFactor: 1.0,
            };
        }
    };

    if (mode === 'combined') {
        const pre96RaceIds = new Set<string>([
            ...Object.keys(pre1996RaceData),
            ...Object.keys(pre1996QualiData),
        ]);
        for (const raceId of pre96RaceIds) {
            const rPairs = pre1996RaceData[raceId] || {};
            const qPairs = pre1996QualiData[raceId] || {};
            const pairingKeys = new Set<string>([...Object.keys(rPairs), ...Object.keys(qPairs)]);
            const combinedPairings: Record<PairingKey, number[]> = {};

            for (const key of pairingKeys) {
                let rLog: number | null = null;
                let qLog: number | null = null;

                if (rPairs[key] && rPairs[key].length > 0) {
                    const rMed = getMedian(rPairs[key]);
                    if (rMed > 0) rLog = Math.log(rMed);
                }
                if (qPairs[key] && qPairs[key].length > 0) {
                    const qMed = getMedian(qPairs[key]);
                    if (qMed > 0 && Math.abs(Math.log(qMed)) <= PRE1996_QUALI_MAX_RAW) {
                        qLog = Math.log(qMed) * PRE1996_QUALI_SCALE;
                    }
                }

                let combLog: number | null = null;
                if (rLog !== null && qLog !== null) {
                    combLog = PRE1996_RACE_BLEND_WEIGHT * rLog + (1 - PRE1996_RACE_BLEND_WEIGHT) * qLog;
                } else if (rLog !== null) {
                    combLog = rLog;
                } else if (qLog !== null) {
                    combLog = qLog;
                }

                if (combLog !== null) {
                    const clampedLog = Math.max(-PRE1996_MAX_DELTA, Math.min(PRE1996_MAX_DELTA, combLog));
                    combinedPairings[key] = [Math.exp(clampedLog)];
                }
            }
            ingestRace(raceId, combinedPairings);
        }
    } else if (mode === 'race') {
        for (const [raceId, pairings] of Object.entries(pre1996RaceData)) {
            ingestRace(raceId, pairings);
        }
    } else if (mode === 'quali') {
        for (const [raceId, pairings] of Object.entries(pre1996QualiData)) {
            ingestRace(raceId, pairings);
        }
    }

    const post2009Source = useTrafficFilter ? trafficFilteredLapData : lapDataPerRace;
    if (useFuelOffsets) {
        // Use fuel-adjusted comparisons for 1996-2009 refueling era, standard/traffic-filtered for 2010+
        const refuelingSource = useTrafficFilter ? fuelAndTrafficLapData : fuelAdjustedLapData;
        for (const [raceId, pairings] of Object.entries(refuelingSource)) {
            ingestRace(raceId, pairings);
        }
        for (const [raceId, pairings] of Object.entries(post2009Source)) {
            const yr = racesData[raceId]?.year;
            if (yr && yr >= 2010) {
                ingestRace(raceId, pairings);
            }
        }
    } else {
        for (const [raceId, pairings] of Object.entries(post2009Source)) {
            ingestRace(raceId, pairings);
        }
    }

    // 3. Filter Step 1: Iteratively remove drivers with < 20 valid compared races
    // and drop any race nodes left with zero valid teammates ("ghost nodes")
    const pruneGhostNodesAndShortCareers = () => {
        let changed = true;
        while (changed) {
            changed = false;
            for (const driverId of Object.keys(driverNodes)) {
                const nodesByRace = driverNodes[driverId];
                for (const raceIdxStr of Object.keys(nodesByRace)) {
                    const raceIdx = Number(raceIdxStr);
                    const node = nodesByRace[raceIdx];
                    const filtered = node.teammates.filter(
                        tm => driverNodes[tm.tmId]?.[raceIdx] !== undefined
                    );
                    if (filtered.length !== node.teammates.length) {
                        node.teammates = filtered;
                        changed = true;
                    }
                    if (node.teammates.length === 0) {
                        delete nodesByRace[raceIdx];
                        changed = true;
                    }
                }
                const minRaces = EXEMPT_DRIVER_IDS.has(driverId) ? 1 : 20;
                if (Object.keys(nodesByRace).length < minRaces) {
                    delete driverNodes[driverId];
                    changed = true;
                }
            }
        }
    };
    pruneGhostNodesAndShortCareers();

    // 4. Filter Step 2: Remove drivers not connected to Alonso
    const adjacency: Record<string, Set<string>> = {};
    for (const driverId of Object.keys(driverNodes)) {
        adjacency[driverId] = new Set();
        for (const node of Object.values(driverNodes[driverId])) {
            for (const tm of node.teammates) {
                adjacency[driverId].add(tm.tmId);
            }
        }
    }

    const connectedToAlonso = new Set<string>();
    connectedToAlonso.add(ALONSO_ID);

    if (driverNodes[ALONSO_ID]) {
        const queue = [ALONSO_ID];
        while (queue.length > 0) {
            const curr = queue.shift()!;
            for (const neighbor of (adjacency[curr] || [])) {
                if (!connectedToAlonso.has(neighbor)) {
                    connectedToAlonso.add(neighbor);
                    queue.push(neighbor);
                }
            }
        }
    }

    for (const driverId of Object.keys(driverNodes)) {
        if (!connectedToAlonso.has(driverId)) {
            delete driverNodes[driverId];
        }
    }
    pruneGhostNodesAndShortCareers();

    // 5. Post-process chronologically to link prev/next pointers and precompute transition & age factors
    const computeTransitionFactor = (dId: DriverId, earlierIdx: number, laterIdx: number): { baseFactor: number; transitionFactor: number } => {
        const numMissed = laterIdx - earlierIdx - 1;
        let baseFactor = 1.0;
        if (numMissed > 0) {
            baseFactor = MISSED_RACE_DECAY_MODE
                ? Math.pow(MISSED_RACE_DECAY, Math.min(20, numMissed))
                : (numMissed > MISSED_RACE_THRESHOLD ? 0.01 : 1.0);
        }

        const r1 = sortedRaces[earlierIdx];
        const r2 = sortedRaces[laterIdx];
        const y1 = r1.year;
        const y2 = r2.year;

        let rulePenalty = 0;
        for (let y = y1 + 1; y <= y2; y++) {
            const p = RULE_CHANGES[y] || 0;
            if (p > rulePenalty) rulePenalty = p;
        }
        const seasonPenalty = y2 > y1 ? SEASON_CHANGE * (y2 - y1) : 0;

        const tt1 = driverTeamTyrePerRace[r1.raceId]?.[dId];
        const tt2 = driverTeamTyrePerRace[r2.raceId]?.[dId];
        let teamPenalty = 0;
        let tyrePenalty = 0;
        if (tt1 && tt2) {
            const [team1, tyre1] = tt1.split('_');
            const [team2, tyre2] = tt2.split('_');
            if (team1 && team2 && team1 !== team2) teamPenalty = TEAM_CHANGE;
            if (tyre1 && tyre2 && tyre1 !== tyre2) tyrePenalty = TYRE_CHANGE;
        }

        // Team, tyre, and season changes compound; a major rule change negates team/tyre changes
        const transitionPenalty = seasonPenalty + (rulePenalty > 0 ? rulePenalty : teamPenalty + tyrePenalty);
        const missedYears = Math.max(1, (y2 - y1) - (y2 > y1 ? 1 : 0));
        const cappedMissed = Math.min(numMissed, MAX_MISSED_RACES_PER_YEAR * missedYears);
        const effectiveGap = cappedMissed + transitionPenalty;
        let transitionFactor = effectiveGap > 0 ? Math.pow(TRANSITION_DECAY_BASE, effectiveGap) : 1.0;
        if (numMissed > MISSED_RACE_THRESHOLD) {
            transitionFactor = Math.min(transitionFactor, 0.01);
        }

        return { baseFactor, transitionFactor };
    };

    raceNodes = Array.from({ length: sortedRaces.length }, () => []);
    for (const [driverId, nodesByRace] of Object.entries(driverNodes)) {
        const racedIndices = Object.keys(nodesByRace).map(Number).sort((a, b) => a - b);
        driverRacedIndices[driverId] = racedIndices;
        for (let i = 0; i < racedIndices.length; i++) {
            const idx = racedIndices[i];
            const node = nodesByRace[idx];
            const currAge = getDriverAgeAtRace(driverId, idx);
            const currAgeOffset = currAge !== null ? getAgePaceOffset(currAge) : 0;
            const currIsEdge = i < ROOKIE_RACES_EDGE || (currAge !== null && currAge >= VETERAN_AGE_EDGE);

            if (i > 0) {
                const prevIdx = racedIndices[i - 1];
                node.prevRaceIndex = prevIdx;
                const { baseFactor, transitionFactor } = computeTransitionFactor(driverId, prevIdx, idx);
                node.prevBaseFactor = baseFactor;
                node.prevTransitionFactor = transitionFactor;
                const prevAge = getDriverAgeAtRace(driverId, prevIdx);
                const prevAgeOffset = prevAge !== null ? getAgePaceOffset(prevAge) : 0;
                node.prevAgeDelta = currAgeOffset - prevAgeOffset;
                const prevIsEdge = (i - 1) < ROOKIE_RACES_EDGE || (prevAge !== null && prevAge >= VETERAN_AGE_EDGE);
                node.prevAgeEdgeFactor = (currIsEdge || prevIsEdge) ? AGE_EDGE_CONTINUITY_FACTOR : 1.0;
            }
            if (i < racedIndices.length - 1) {
                const nextIdx = racedIndices[i + 1];
                node.nextRaceIndex = nextIdx;
                const { baseFactor, transitionFactor } = computeTransitionFactor(driverId, idx, nextIdx);
                node.nextBaseFactor = baseFactor;
                node.nextTransitionFactor = transitionFactor;
                const nextAge = getDriverAgeAtRace(driverId, nextIdx);
                const nextAgeOffset = nextAge !== null ? getAgePaceOffset(nextAge) : 0;
                node.nextAgeDelta = currAgeOffset - nextAgeOffset;
                const nextIsEdge = (i + 1) < ROOKIE_RACES_EDGE || (nextAge !== null && nextAge >= VETERAN_AGE_EDGE);
                node.nextAgeEdgeFactor = (currIsEdge || nextIsEdge) ? AGE_EDGE_CONTINUITY_FACTOR : 1.0;
            }
            raceNodes[idx].push(node);
        }
    }
}

function runSimulationTick() {
    const wTm = parseFloat((document.getElementById('coeff-tm') as HTMLInputElement).value);
    const wPrev = parseFloat((document.getElementById('coeff-prev') as HTMLInputElement).value);
    const wNext = parseFloat((document.getElementById('coeff-next') as HTMLInputElement).value);
    const wAvg = parseFloat((document.getElementById('coeff-avg') as HTMLInputElement).value);
    const huberPct = parseFloat((document.getElementById('coeff-huber') as HTMLInputElement).value);
    const huberDelta = (!isNaN(huberPct) && huberPct > 0) ? huberPct / 100 : Infinity;

    const fixedRaceIndex = raceIndexMap[ALONSO_FIXED_RACE_ID];
    const ITERATIONS_PER_TICK = 10;
    const raceAvgX = new Float64Array(sortedRaces.length);
    const raceHasAvg = new Uint8Array(sortedRaces.length);

    for (let it = 0; it < ITERATIONS_PER_TICK; it++) {
        if (wAvg > 0) {
            for (let rIdx = 0; rIdx < raceNodes.length; rIdx++) {
                const nodes = raceNodes[rIdx];
                if (nodes.length < MIN_RACE_NODES_FOR_AVG) {
                    raceHasAvg[rIdx] = 0;
                    continue;
                }
                let sum = 0;
                for (let i = 0; i < nodes.length; i++) {
                    sum += nodes[i].X;
                }
                raceAvgX[rIdx] = sum / nodes.length;
                raceHasAvg[rIdx] = 1;
            }
        }

        // Gauss-Seidel in-place relaxation in log-space (X = ln(Y))
        for (const driverId of Object.keys(driverNodes)) {
            const nodesByRace = driverNodes[driverId];
            for (const rIdxStr of Object.keys(nodesByRace)) {
                const rIdx = parseInt(rIdxStr, 10);

                const node = nodesByRace[rIdx];
                let weightSum = BAYESIAN_PRIOR_WEIGHT; // 0% Bayesian shrinkage prior (target X = 0)
                let valueSum = 0;

                // 1. Teammate Force (log-space, with Huber soft-cap on residual)
                if (node.teammates.length > 0 && wTm > 0) {
                    const perTmWeight = wTm / node.teammates.length;
                    for (const tm of node.teammates) {
                        const tmNode = driverNodes[tm.tmId]?.[rIdx];
                        if (tmNode) {
                            const target = tmNode.X + tm.logRatio;
                            const residual = Math.abs(target - node.X);
                            const huberScale = residual > huberDelta ? huberDelta / residual : 1.0;
                            const effectiveWeight = perTmWeight * huberScale;
                            weightSum += effectiveWeight;
                            valueSum += effectiveWeight * target;
                        }
                    }
                }

                // 2. Preceding Race Force
                if (node.prevRaceIndex !== null && wPrev > 0) {
                    const prevNode = nodesByRace[node.prevRaceIndex];
                    let factor = useTransitionDecay ? node.prevTransitionFactor : node.prevBaseFactor;
                    let target = prevNode.X;
                    if (useAgeCurve) {
                        factor *= node.prevAgeEdgeFactor;
                        target += node.prevAgeDelta;
                    }
                    weightSum += wPrev * factor;
                    valueSum += wPrev * factor * target;
                }

                // 3. Proceeding Race Force
                if (node.nextRaceIndex !== null && wNext > 0) {
                    const nextNode = nodesByRace[node.nextRaceIndex];
                    let factor = useTransitionDecay ? node.nextTransitionFactor : node.nextBaseFactor;
                    let target = nextNode.X;
                    if (useAgeCurve) {
                        factor *= node.nextAgeEdgeFactor;
                        target += node.nextAgeDelta;
                    }
                    weightSum += wNext * factor;
                    valueSum += wNext * factor * target;
                }

                // 4. Per-Race Averaging Pull Force (centers race geometric mean around 0%)
                if (wAvg > 0 && raceHasAvg[rIdx]) {
                    weightSum += wAvg;
                    valueSum += wAvg * (node.X - raceAvgX[rIdx]);
                }

                if (weightSum > 0) {
                    node.X = valueSum / weightSum;
                }
            }
        }
    }

    // Fallback: pin Alonso's reference race only when Averaging Weight is 0
    if (wAvg === 0 && driverNodes[ALONSO_ID] && driverNodes[ALONSO_ID][fixedRaceIndex]) {
        const refX = driverNodes[ALONSO_ID][fixedRaceIndex].X;
        for (const nodesByRace of Object.values(driverNodes)) {
            for (const node of Object.values(nodesByRace)) {
                node.X -= refX;
            }
        }
    }
}


const savedVisibility: Record<DriverId, boolean> = JSON.parse(localStorage.getItem('f1_graph_visibility') || '{}');
function isVisible(d: DriverId): boolean {
    return savedVisibility[d];
}
function setVisible(d: DriverId, v: boolean) {
    savedVisibility[d] = v;
    localStorage.setItem('f1_graph_visibility', JSON.stringify(savedVisibility));
}

// ------------------------------------------------------------------------------------------------
// uPlot Custom Plugin for Tooltips
// ------------------------------------------------------------------------------------------------
function tooltipPlugin(opts: { driverIds: DriverId[] }) {
    let tooltip: HTMLDivElement;
    return {
        hooks: {
            init: (u: any) => {
                tooltip = document.createElement("div");
                tooltip.className = "u-tooltip";
                u.over.appendChild(tooltip);
                u.over.addEventListener("mouseleave", () => tooltip.style.display = "none");
                u.over.addEventListener("mouseenter", () => tooltip.style.display = "block");
            },
            setCursor: (u: any) => {
                const { left, top, idx } = u.cursor;
                if (idx == null) return;
                const y = u.posToVal(top, 'y');
                const race = sortedRaces[idx];
                let html = `<div class="u-tooltip-title">${race.year} ${race.name}</div>`;
                let closestDist = Infinity, closestSeriesIdx = null;
                for (let i = 1; i < u.series.length; i++) { // Skip X and Synthetic
                    if (!u.series[i].show) continue;
                    const val = u.data[i][idx];
                    if (val != null) {
                        const dist = Math.abs(val - y);
                        if (dist < closestDist && dist < 0.1) { closestDist = dist; closestSeriesIdx = i; }
                    }
                }

                if (closestSeriesIdx != null) {
                    const s = u.series[closestSeriesIdx], val = u.data[closestSeriesIdx][idx];
                    const dId = opts.driverIds[closestSeriesIdx - 1];
                    const dInfo = driversData[dId];
                    html += `<div class="u-tooltip-row">
                        <span style="color:${s.stroke}">${dInfo?.forename} ${dInfo?.surname}: </span>
                        <span class="u-tooltip-value">${(val > 0 ? '+' : '')}${val.toFixed(2)}%</span>
                    </div>`;


                    const comp = driverNodes[dId]?.[idx];
                    if (comp) {
                        for (const tm of comp.teammates) {
                            const tmInfo = driversData[tm.tmId];
                            html += `<div class="u-tooltip-row">
                                <span class="u-tooltip-value">${(tm.ratio < 1 ? '+' : '')}${(100 * (1 - tm.ratio)).toFixed(2)}%</span>
                                <span style="color:${s.stroke}">${tmInfo?.forename} ${tmInfo?.surname}</span>
                            </div>`;
                        }
                    }
                } else {
                    // Hovering on open chart space: show complete ranked grid ratings for this race
                    const entrantSet = new Set<DriverId>(raceEntrants[race.raceId] || []);
                    for (const dId of Object.keys(driverNodes)) {
                        if (driverNodes[dId][idx]) {
                            entrantSet.add(dId);
                        }
                    }

                    const raceRatings: { dId: DriverId; rating: number }[] = [];
                    for (const dId of entrantSet) {
                        const res = getDriverRatingAtRace(dId, idx);
                        if (res !== null) {
                            raceRatings.push({ dId, rating: res.rating });
                        }
                    }
                    raceRatings.sort((a, b) => b.rating - a.rating);

                    for (let r = 0; r < raceRatings.length; r++) {
                        const entry = raceRatings[r];
                        const dInfo = driversData[entry.dId];
                        const colour = getDriverColour(entry.dId);
                        const sign = entry.rating > 0 ? '+' : '';
                        html += `<div class="u-tooltip-row u-tooltip-grid-row">
                            <span class="u-tooltip-driver">
                                <span class="u-tooltip-rank">${r + 1}.</span>
                                <span class="u-tooltip-dot" style="background:${colour}"></span>
                                <span>${dInfo?.forename} ${dInfo?.surname}</span>
                            </span>
                            <span class="u-tooltip-value">${sign}${entry.rating.toFixed(2)}%</span>
                        </div>`;
                    }
                }

                tooltip.innerHTML = html;
                tooltip.style.display = "block";

                const pad = 16;
                const overW = u.over.clientWidth || 0;
                const overH = u.over.clientHeight || 0;
                let posLeft = left + pad;
                if (overW > 0 && posLeft + tooltip.offsetWidth + 8 > overW) {
                    posLeft = Math.max(8, left - tooltip.offsetWidth - pad);
                }
                let posTop = top + pad;
                if (overH > 0 && posTop + tooltip.offsetHeight + 8 > overH) {
                    posTop = Math.max(8, overH - tooltip.offsetHeight - 8);
                }
                tooltip.style.left = posLeft + "px";
                tooltip.style.top = posTop + "px";
            },
            setSeries: (u: any, seriesIdx: number | null, data: {show?: boolean, focus?: boolean}) => {
                if (!seriesIdx) return;
                const driverId = opts.driverIds[seriesIdx - 1] ?? 0;
                const dInfo = driversData[driverId];
                setVisible(driverId, !!data.show);
            },
        }
    };
}

type AlignedData = [
    xValues: number[],
    ...yValues: (number | null | undefined)[][],
];


function updateRanking(performances: Record<DriverId, (number | null)[]>) {
    lastPerformances = performances;
    const sortedDriverIds = Object.keys(performances);
    const rankings = sortedDriverIds.map(dId => {
        const perfArray = performances[dId].filter(v => v !== null) as number[];
        let peak = -Infinity;
        if (perfArray.length > 0) {
            const w = Math.min(rankingWindowSize, perfArray.length);
            let windowSum = 0;
            for (let i = 0; i < w; i++) {
                windowSum += perfArray[i];
            }
            peak = windowSum / w;
            for (let i = w; i < perfArray.length; i++) {
                windowSum += perfArray[i] - perfArray[i - w];
                const avg = windowSum / w;
                if (avg > peak) peak = avg;
            }
        }
        return { id: dId, peak };
    });

    // Sort by peak (higher is better)
    rankings.sort((a, b) => b.peak - a.peak);

    const metricHeader = document.getElementById('ranking-metric-header');
    if (metricHeader) {
        metricHeader.textContent = rankingWindowSize === 1
            ? 'Peak Performance (%)'
            : `Peak ${rankingWindowSize}-Race Avg (%)`;
    }

    const tbody = document.querySelector('#ranking-table tbody');
    if (!tbody) return;

    // Only show top performers or limited subset if needed, but here we show all as requested
    tbody.innerHTML = rankings.map((r, i) => {
        const dInfo = driversData[r.id];
        if (r.peak === -Infinity) return ''; // Skip drivers with no data
        return `
            <tr>
                <td>#${i + 1}</td>
                <td>${dInfo?.forename} ${dInfo?.surname}</td>
                <td>${(r.peak > 0 ? '+' : '')}${r.peak.toFixed(2)}%</td>
            </tr>
        `;
    }).join('');
}

function updateChart() {
    const performances: Record<DriverId, (number | null)[]> = {};

    for (const [driverId, nodesByRace] of Object.entries(driverNodes)) {
        performances[driverId] = new Array(sortedRaces.length).fill(null);
        for (const [rIdxStr, node] of Object.entries(nodesByRace)) {
            performances[driverId][parseInt(rIdxStr, 10)] = xToPerfPct(node.X);
        }
    }

    const sortedDriverIds = Object.keys(performances).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    
    const xValues = Array.from({ length: sortedRaces.length }, (_, i) => i);
    const data: AlignedData = [xValues, ...sortedDriverIds.map(dId => performances[dId])];

    if (!chartInstance) {
        driverIdList = sortedDriverIds;
        const container = document.getElementById('chart-container')!;

        const series: any[] = [
            {},
            ...sortedDriverIds.map(driverId => {
                const dInfo = driversData[driverId];
                return {
                    label: dInfo ? `${dInfo.forename[0]}. ${dInfo.surname}` : driverId,
                    stroke: getDriverColour(driverId),
                    // width: 2,
                    spanGaps: true,
                    show: isVisible(driverId)
                };
            })
        ];

        let clickTimer: any = null;

        const opts = {
            width: 7000, height: 1000,
            cursor: { drag: { x: false, y: false } },
            scales: { x: { time: false }, y: {} },
            axes: [
                { 
                    stroke: "white",
                    label: 'Race',
                    values: raceLabels,
                    rotate: -80,
                    space: 0,
                    incrs: [1],
                    size: 150,
                },
                { stroke: "white" },
            ],
            series,
            plugins: [
                tooltipPlugin({ driverIds: sortedDriverIds }),
            ],
        };
        chartInstance = new uPlot(opts, data, container);
    } else {
        chartInstance.setData(data);
    }

    // Update the ranking table
    updateRanking(performances);
}

let simInterval: any;
let renderInterval: any;
let simTimeout: any;

function startSimulationAnimation() {
    clearInterval(simInterval);
    clearInterval(renderInterval);
    clearTimeout(simTimeout);

    // Initial immediate tick to snap rendering instantly
    runSimulationTick();
    updateChart();

    // Fast-compute yielding node positions
    simInterval = setInterval(() => {
        runSimulationTick();
    }, 1);

    // Update screen at a slower stable 0.1s fraction
    renderInterval = setInterval(() => {
        updateChart();
    }, 100);

    // Hard stop all computation and finalize after 10s
    simTimeout = setTimeout(() => {
        clearInterval(simInterval);
        clearInterval(renderInterval);
        updateChart();
    }, 60000);
}

function setupUI() {
    const controls = [
        { rangeId: 'coeff-tm', labelId: 'label-coeff-tm', storageKey: 'f1_c_tm', decimals: 2 },
        { rangeId: 'coeff-prev', labelId: 'label-coeff-prev', storageKey: 'f1_c_prev', decimals: 1 },
        { rangeId: 'coeff-next', labelId: 'label-coeff-next', storageKey: 'f1_c_next', decimals: 1 },
        { rangeId: 'coeff-avg', labelId: 'label-coeff-avg', storageKey: 'f1_c_avg', decimals: 2 },
        { rangeId: 'coeff-huber', labelId: 'label-coeff-huber', storageKey: 'f1_c_huber', decimals: 2 },
    ];

    for (const ctrl of controls) {
        const rangeEl = document.getElementById(ctrl.rangeId) as HTMLInputElement;
        const labelEl = document.getElementById(ctrl.labelId) as HTMLInputElement;
        if (!rangeEl || !labelEl) continue;

        const saved = localStorage.getItem(ctrl.storageKey);
        if (saved !== null) {
            rangeEl.value = saved;
            labelEl.value = saved;
        }

        rangeEl.addEventListener('input', () => {
            labelEl.value = parseFloat(rangeEl.value).toFixed(ctrl.decimals);
            localStorage.setItem(ctrl.storageKey, rangeEl.value);
            startSimulationAnimation();
        });

        labelEl.addEventListener('input', () => {
            const val = parseFloat(labelEl.value);
            if (!isNaN(val)) {
                rangeEl.value = String(val);
                localStorage.setItem(ctrl.storageKey, String(val));
                startSimulationAnimation();
            }
        });
    }

    const pre1996Buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('#pre1996-toggle button[data-mode]'));
    const syncPre1996Buttons = () => {
        for (const btn of pre1996Buttons) {
            const isActive = btn.dataset.mode === pre1996Mode;
            btn.classList.toggle('active', isActive);
            btn.setAttribute('aria-checked', String(isActive));
        }
    };
    syncPre1996Buttons();

    for (const btn of pre1996Buttons) {
        btn.addEventListener('click', () => {
            const mode = btn.dataset.mode as Pre1996Mode | undefined;
            if (!mode || mode === pre1996Mode) return;
            pre1996Mode = mode;
            localStorage.setItem(PRE1996_STORAGE_KEY, mode);
            syncPre1996Buttons();
            initDataStructures(pre1996Mode, estimateFuelOffsets, excludeTraffic);
            startSimulationAnimation();
        });
    }

    const fuelToggle = document.getElementById('toggle-fuel-offsets') as HTMLInputElement | null;
    if (fuelToggle) {
        fuelToggle.checked = estimateFuelOffsets;
        fuelToggle.addEventListener('change', () => {
            estimateFuelOffsets = fuelToggle.checked;
            localStorage.setItem(FUEL_OFFSET_STORAGE_KEY, String(estimateFuelOffsets));
            initDataStructures(pre1996Mode, estimateFuelOffsets, excludeTraffic);
            startSimulationAnimation();
        });
    }

    const trafficToggle = document.getElementById('toggle-exclude-traffic') as HTMLInputElement | null;
    if (trafficToggle) {
        trafficToggle.checked = excludeTraffic;
        trafficToggle.addEventListener('change', () => {
            excludeTraffic = trafficToggle.checked;
            localStorage.setItem(TRAFFIC_FILTER_STORAGE_KEY, String(excludeTraffic));
            initDataStructures(pre1996Mode, estimateFuelOffsets, excludeTraffic);
            startSimulationAnimation();
        });
    }

    const transitionToggle = document.getElementById('toggle-transition-decay') as HTMLInputElement | null;
    if (transitionToggle) {
        transitionToggle.checked = useTransitionDecay;
        transitionToggle.addEventListener('change', () => {
            useTransitionDecay = transitionToggle.checked;
            localStorage.setItem(TRANSITION_DECAY_STORAGE_KEY, String(useTransitionDecay));
            startSimulationAnimation();
        });
    }

    const ageCurveToggle = document.getElementById('toggle-age-curve') as HTMLInputElement | null;
    if (ageCurveToggle) {
        ageCurveToggle.checked = useAgeCurve;
        ageCurveToggle.addEventListener('change', () => {
            useAgeCurve = ageCurveToggle.checked;
            localStorage.setItem(AGE_CURVE_STORAGE_KEY, String(useAgeCurve));
            startSimulationAnimation();
        });
    }

    const rankRange = document.getElementById('ranking-window') as HTMLInputElement | null;
    const rankLabel = document.getElementById('label-ranking-window') as HTMLInputElement | null;
    if (rankRange && rankLabel) {
        const applyRankingWindow = (val: number) => {
            const clamped = Math.max(1, Math.round(val));
            rankingWindowSize = clamped;
            rankRange.value = String(Math.min(parseInt(rankRange.max, 10) || 60, clamped));
            rankLabel.value = String(clamped);
            localStorage.setItem(RANKING_WINDOW_STORAGE_KEY, String(clamped));
            if (lastPerformances) {
                updateRanking(lastPerformances);
            }
        };

        rankRange.value = String(Math.min(parseInt(rankRange.max, 10) || 60, rankingWindowSize));
        rankLabel.value = String(rankingWindowSize);

        rankRange.addEventListener('input', () => {
            const val = parseInt(rankRange.value, 10);
            if (!isNaN(val) && val >= 1) applyRankingWindow(val);
        });

        rankLabel.addEventListener('input', () => {
            const val = parseInt(rankLabel.value, 10);
            if (!isNaN(val) && val >= 1) applyRankingWindow(val);
        });
    }
}

document.addEventListener('DOMContentLoaded', () => {
    initDataStructures(pre1996Mode, estimateFuelOffsets, excludeTraffic);
    setupUI();

    // Initial run
    startSimulationAnimation();
});
