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
const SHOW_LABELS_STORAGE_KEY = 'f1_show_labels';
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
    return 'combined';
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
let showLabels: boolean = getSavedBool(SHOW_LABELS_STORAGE_KEY, true);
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
    return savedVisibility[d] !== false;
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

// ------------------------------------------------------------------------------------------------
// uPlot Custom Plugin for Automatic Driver Name Annotations
// ------------------------------------------------------------------------------------------------
interface LabelBox {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
}

interface PlacedLabel {
    text: string;
    colour: string;
    fontSize: number;
    fontWeight: number;
    box: LabelBox;
    anchorX: number;
    anchorY: number;
    needsLeader: boolean;
}

function annotationsPlugin(opts: { driverIds: DriverId[] }) {
    const boxesOverlap = (a: LabelBox, b: LabelBox, pad: number): boolean => {
        return !(a.x1 + pad < b.x0 || b.x1 + pad < a.x0 || a.y1 + pad < b.y0 || b.y1 + pad < a.y0);
    };

    const segmentIntersectsBox = (
        ax: number, ay: number, bx: number, by: number,
        box: LabelBox, pad: number
    ): boolean => {
        const x0 = box.x0 - pad;
        const y0 = box.y0 - pad;
        const x1 = box.x1 + pad;
        const y1 = box.y1 + pad;
        if (Math.max(ax, bx) < x0 || Math.min(ax, bx) > x1) return false;
        if (Math.max(ay, by) < y0 || Math.min(ay, by) > y1) return false;
        if (Math.abs(bx - ax) < 1e-6) return true;
        // Exact vertical overlap over the shared horizontal span [sx0, sx1]
        const sx0 = Math.max(Math.min(ax, bx), x0);
        const sx1 = Math.min(Math.max(ax, bx), x1);
        const t0 = (sx0 - ax) / (bx - ax);
        const t1 = (sx1 - ax) / (bx - ax);
        const sy0 = ay + t0 * (by - ay);
        const sy1 = ay + t1 * (by - ay);
        return Math.max(sy0, sy1) >= y0 && Math.min(sy0, sy1) <= y1;
    };

    return {
        hooks: {
            draw: (u: any) => {
                if (!showLabels) return;
                const ctx: CanvasRenderingContext2D = u.ctx;
                const bbox = u.bbox;
                if (!bbox || bbox.width <= 0 || bbox.height <= 0) return;

                const pxRatio = (typeof uPlot !== 'undefined' && uPlot.pxRatio) ? uPlot.pxRatio : (window.devicePixelRatio || 1);
                const plotLeft = bbox.left;
                const plotTop = bbox.top;
                const plotRight = bbox.left + bbox.width;
                const plotBottom = bbox.top + bbox.height;
                const margin = 6 * pxRatio;
                const labelPad = 6 * pxRatio;
                const linePad = 4 * pxRatio;

                // 1. Extract visible series polylines in canvas backing-store pixels
                interface PolyPoint { rIdx: number; x: number; y: number; val: number; }
                interface VisibleSeries {
                    seriesIdx: number;
                    dId: DriverId;
                    colour: string;
                    titles: number;
                    wins: number;
                    peakVal: number;
                    pts: PolyPoint[];
                }

                const visibleList: VisibleSeries[] = [];
                const surnameCount: Record<string, number> = {};

                for (let sIdx = 1; sIdx < u.series.length; sIdx++) {
                    if (!u.series[sIdx].show) continue;
                    const dId = opts.driverIds[sIdx - 1];
                    const dInfo = driversData[dId];
                    if (!dInfo) continue;

                    const yArr = u.data[sIdx];
                    const pts: PolyPoint[] = [];
                    let peakVal = -Infinity;
                    for (let rIdx = 0; rIdx < yArr.length; rIdx++) {
                        const val = yArr[rIdx];
                        if (val != null && !isNaN(val)) {
                            const x = u.valToPos(rIdx, 'x', true);
                            const y = u.valToPos(val, 'y', true);
                            if (x >= plotLeft - 1 && x <= plotRight + 1 && !isNaN(y)) {
                                pts.push({ rIdx, x, y, val });
                                if (val > peakVal) peakVal = val;
                            }
                        }
                    }
                    if (pts.length < 2) continue;

                    surnameCount[dInfo.surname] = (surnameCount[dInfo.surname] || 0) + 1;
                    visibleList.push({
                        seriesIdx: sIdx,
                        dId,
                        colour: getDriverColour(dId),
                        titles: dInfo.titles || 0,
                        wins: dInfo.wins || 0,
                        peakVal,
                        pts,
                    });
                }

                if (visibleList.length === 0) return;

                // Helper to interpolate a polyline's canvas Y at a given x (returns null outside its span)
                const interpYAtX = (pts: PolyPoint[], x: number): number | null => {
                    if (x < pts[0].x || x > pts[pts.length - 1].x) return null;
                    let lo = 0;
                    let hi = pts.length - 1;
                    while (lo + 1 < hi) {
                        const mid = (lo + hi) >> 1;
                        if (pts[mid].x <= x) lo = mid;
                        else hi = mid;
                    }
                    const p0 = pts[lo], p1 = pts[hi];
                    if (Math.abs(p1.x - p0.x) < 1e-6) return p0.y;
                    const t = (x - p0.x) / (p1.x - p0.x);
                    return p0.y + t * (p1.y - p0.y);
                };

                // Fast collision check against plot bounds, placed boxes, and ALL visible polylines
                const placed: PlacedLabel[] = [];

                const boxIsClear = (box: LabelBox): boolean => {
                    if (box.x0 < plotLeft + margin || box.x1 > plotRight - margin) return false;
                    if (box.y0 < plotTop + margin || box.y1 > plotBottom - margin) return false;
                    for (let i = 0; i < placed.length; i++) {
                        if (boxesOverlap(box, placed[i].box, labelPad)) return false;
                    }
                    for (let s = 0; s < visibleList.length; s++) {
                        const pts = visibleList[s].pts;
                        if (pts[pts.length - 1].x < box.x0 - linePad || pts[0].x > box.x1 + linePad) continue;
                        // Binary search first point with x >= box.x0 - linePad
                        let lo = 0, hi = pts.length - 1;
                        const minX = box.x0 - linePad;
                        const maxX = box.x1 + linePad;
                        while (lo < hi) {
                            const mid = (lo + hi) >> 1;
                            if (pts[mid].x < minX) lo = mid + 1;
                            else hi = mid;
                        }
                        const start = Math.max(0, lo - 1);
                        for (let k = start; k < pts.length - 1; k++) {
                            const p0 = pts[k], p1 = pts[k + 1];
                            if (p0.x > maxX) break;
                            if (segmentIntersectsBox(p0.x, p0.y, p1.x, p1.y, box, linePad)) {
                                return false;
                            }
                        }
                    }
                    return true;
                };

                // Sort visible drivers by World Championships -> Career Wins -> Peak visible rating
                visibleList.sort((a, b) => {
                    if (b.titles !== a.titles) return b.titles - a.titles;
                    if (b.wins !== a.wins) return b.wins - a.wins;
                    return b.peakVal - a.peakVal;
                });

                const getLabelText = (dId: DriverId): string => {
                    const dInfo = driversData[dId];
                    if (!dInfo) return dId;
                    return surnameCount[dInfo.surname] > 1
                        ? `${dInfo.forename[0]}. ${dInfo.surname}`
                        : dInfo.surname;
                };

                const measureBox = (text: string, fontSize: number, fontWeight: number, cx: number, cy: number): LabelBox => {
                    ctx.font = `${fontWeight} ${fontSize}px Inter, sans-serif`;
                    const w = ctx.measureText(text).width + 6 * pxRatio;
                    const h = fontSize * 1.15;
                    return { x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 };
                };

                const placedDrivers = new Set<DriverId>();

                // 2. Pass 1: Place hero labels cleanly above a driver's line whenever they are #1
                for (const vs of visibleList) {
                    const topIndices: { idx: number; gapToSecond: number }[] = [];
                    for (let k = 0; k < vs.pts.length; k++) {
                        const pt = vs.pts[k];
                        let isTop = true;
                        let minOtherY = Infinity;
                        for (let o = 0; o < visibleList.length; o++) {
                            const other = visibleList[o];
                            if (other.dId === vs.dId) continue;
                            const oy = interpYAtX(other.pts, pt.x);
                            if (oy !== null) {
                                if (oy <= pt.y + 1 * pxRatio) {
                                    isTop = false;
                                    break;
                                }
                                if (oy < minOtherY) minOtherY = oy;
                            }
                        }
                        if (isTop) {
                            topIndices.push({ idx: k, gapToSecond: minOtherY - pt.y });
                        }
                    }

                    if (topIndices.length < 6) continue;

                    // Group into contiguous #1 runs and find the longest/cleanest run
                    const runs: { start: number; end: number; items: { idx: number; gapToSecond: number }[] }[] = [];
                    let currRun: { idx: number; gapToSecond: number }[] = [topIndices[0]];
                    for (let i = 1; i < topIndices.length; i++) {
                        if (topIndices[i].idx <= topIndices[i - 1].idx + 3) {
                            currRun.push(topIndices[i]);
                        } else {
                            runs.push({ start: currRun[0].idx, end: currRun[currRun.length - 1].idx, items: currRun });
                            currRun = [topIndices[i]];
                        }
                    }
                    runs.push({ start: currRun[0].idx, end: currRun[currRun.length - 1].idx, items: currRun });
                    runs.sort((a, b) => b.items.length - a.items.length);

                    const text = getLabelText(vs.dId);
                    const heroSize = (vs.titles >= 2 || runs[0].items.length >= 25) ? 26 * pxRatio : 20 * pxRatio;
                    const fontWeight = 700;

                    let placedHere = false;
                    for (const run of runs) {
                        if (run.items.length < 4) continue;
                        const midPos = Math.floor(run.items.length / 2);
                        // Try center of run first, spiraling outward
                        const order: number[] = [];
                        for (let offset = 0; offset < run.items.length; offset += 2) {
                            if (midPos + offset < run.items.length) order.push(midPos + offset);
                            if (offset > 0 && midPos - offset >= 0) order.push(midPos - offset);
                        }
                        for (const pos of order) {
                            const pt = vs.pts[run.items[pos].idx];
                            const yOffsets = [16, 26, 38].map(v => v * pxRatio);
                            for (const yOff of yOffsets) {
                                const cy = pt.y - yOff - heroSize * 0.5;
                                const box = measureBox(text, heroSize, fontWeight, pt.x, cy);
                                if (boxIsClear(box)) {
                                    placed.push({
                                        text,
                                        colour: vs.colour,
                                        fontSize: heroSize,
                                        fontWeight,
                                        box,
                                        anchorX: pt.x,
                                        anchorY: pt.y,
                                        needsLeader: false,
                                    });
                                    placedDrivers.add(vs.dId);
                                    placedHere = true;
                                    break;
                                }
                            }
                            if (placedHere) break;
                        }
                        if (placedHere) break;
                    }
                }

                // 3. Pass 2: Place remaining visible drivers (direct adjacent first, else nearby clear space + leader line)
                const stdSize = 15 * pxRatio;
                const stdWeight = 600;

                for (const vs of visibleList) {
                    if (placedDrivers.has(vs.dId)) continue;
                    const text = getLabelText(vs.dId);

                    // Score candidate anchor points along the curve by vertical clearance to nearest other visible line
                    const step = Math.max(1, Math.floor(vs.pts.length / 40));
                    const candidates: { pt: PolyPoint; clearance: number; bestDir: number }[] = [];
                    for (let k = 0; k < vs.pts.length; k += step) {
                        const pt = vs.pts[k];
                        let aboveClear = pt.y - plotTop;
                        let belowClear = plotBottom - pt.y;
                        for (let o = 0; o < visibleList.length; o++) {
                            const other = visibleList[o];
                            if (other.dId === vs.dId) continue;
                            const oy = interpYAtX(other.pts, pt.x);
                            if (oy !== null) {
                                if (oy < pt.y) aboveClear = Math.min(aboveClear, pt.y - oy);
                                else belowClear = Math.min(belowClear, oy - pt.y);
                            }
                        }
                        const clearance = Math.max(aboveClear, belowClear);
                        const bestDir = aboveClear >= belowClear ? -1 : 1;
                        candidates.push({ pt, clearance, bestDir });
                    }
                    candidates.sort((a, b) => b.clearance - a.clearance);

                    // 2a: Try placing directly above or below the curve with no leader line
                    let placedDirect = false;
                    const directLimit = Math.min(candidates.length, 24);
                    for (let c = 0; c < directLimit; c++) {
                        const { pt, bestDir } = candidates[c];
                        const dirs = [bestDir, -bestDir];
                        for (const dir of dirs) {
                            const cy = pt.y + dir * (11 * pxRatio + stdSize * 0.55);
                            const box = measureBox(text, stdSize, stdWeight, pt.x, cy);
                            if (boxIsClear(box)) {
                                placed.push({
                                    text,
                                    colour: vs.colour,
                                    fontSize: stdSize,
                                    fontWeight: stdWeight,
                                    box,
                                    anchorX: pt.x,
                                    anchorY: pt.y,
                                    needsLeader: false,
                                });
                                placedDrivers.add(vs.dId);
                                placedDirect = true;
                                break;
                            }
                        }
                        if (placedDirect) break;
                    }
                    if (placedDirect) continue;

                    // 2b: Search nearby open whitespace and connect with a subtle leader line
                    let bestPlacement: PlacedLabel | null = null;
                    let bestDist = Infinity;
                    const dySteps = [34, 56, 82, 112, 148].map(v => v * pxRatio);
                    const dxSteps = [0, -45, 45, -95, 95].map(v => v * pxRatio);
                    const leaderLimit = Math.min(candidates.length, 16);

                    for (let c = 0; c < leaderLimit; c++) {
                        const { pt, bestDir } = candidates[c];
                        const dirs = [bestDir, -bestDir];
                        for (const dyMag of dySteps) {
                            if (dyMag >= bestDist) break;
                            for (const dir of dirs) {
                                for (const dx of dxSteps) {
                                    const dist = Math.hypot(dx, dyMag);
                                    if (dist >= bestDist) continue;
                                    const cx = pt.x + dx;
                                    const cy = pt.y + dir * dyMag;
                                    const box = measureBox(text, stdSize, stdWeight, cx, cy);
                                    if (!boxIsClear(box)) continue;

                                    // Ensure the leader line does not cut through any existing label box
                                    const lx = Math.max(box.x0, Math.min(pt.x, box.x1));
                                    const ly = Math.max(box.y0, Math.min(pt.y, box.y1));
                                    let leaderBlocked = false;
                                    for (let p = 0; p < placed.length; p++) {
                                        if (segmentIntersectsBox(pt.x, pt.y, lx, ly, placed[p].box, 2 * pxRatio)) {
                                            leaderBlocked = true;
                                            break;
                                        }
                                    }
                                    if (leaderBlocked) continue;

                                    bestDist = dist;
                                    bestPlacement = {
                                        text,
                                        colour: vs.colour,
                                        fontSize: stdSize,
                                        fontWeight: stdWeight,
                                        box,
                                        anchorX: pt.x,
                                        anchorY: pt.y,
                                        needsLeader: true,
                                    };
                                }
                            }
                        }
                    }

                    if (bestPlacement) {
                        placed.push(bestPlacement);
                        placedDrivers.add(vs.dId);
                    }
                }

                // 4. Render leader lines + labels onto the uPlot canvas
                ctx.save();
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';

                for (const lbl of placed) {
                    if (lbl.needsLeader) {
                        const lx = Math.max(lbl.box.x0, Math.min(lbl.anchorX, lbl.box.x1));
                        const ly = Math.max(lbl.box.y0, Math.min(lbl.anchorY, lbl.box.y1));
                        ctx.save();
                        ctx.strokeStyle = lbl.colour;
                        ctx.globalAlpha = 0.7;
                        ctx.lineWidth = 1.5 * pxRatio;
                        ctx.beginPath();
                        ctx.moveTo(lbl.anchorX, lbl.anchorY);
                        ctx.lineTo(lx, ly);
                        ctx.stroke();

                        ctx.fillStyle = lbl.colour;
                        ctx.globalAlpha = 0.9;
                        ctx.beginPath();
                        ctx.arc(lbl.anchorX, lbl.anchorY, 3 * pxRatio, 0, Math.PI * 2);
                        ctx.fill();
                        ctx.restore();
                    }

                    const cx = (lbl.box.x0 + lbl.box.x1) / 2;
                    const cy = (lbl.box.y0 + lbl.box.y1) / 2;
                    ctx.font = `${lbl.fontWeight} ${lbl.fontSize}px Inter, sans-serif`;
                    ctx.lineJoin = 'round';
                    ctx.lineWidth = 4 * pxRatio;
                    ctx.strokeStyle = 'rgba(15, 23, 42, 0.92)';
                    ctx.strokeText(lbl.text, cx, cy);
                    ctx.fillStyle = lbl.colour;
                    ctx.fillText(lbl.text, cx, cy);
                }

                ctx.restore();
            }
        }
    };
}

type AlignedData = [
    xValues: number[],
    ...yValues: (number | null | undefined)[][],
];


interface RankingRow {
    tr: HTMLTableRowElement;
    rankTd: HTMLTableCellElement;
    nameTd: HTMLTableCellElement;
    perfTd: HTMLTableCellElement;
    name: string;
    perf: string;
}

let rankingRows: RankingRow[] = [];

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
    }).filter(r => r.peak !== -Infinity);

    // Sort by peak (higher is better)
    rankings.sort((a, b) => b.peak - a.peak);

    const metricHeader = document.getElementById('ranking-metric-header');
    if (metricHeader) {
        const headerText = rankingWindowSize === 1
            ? 'Peak Performance (%)'
            : `Peak ${rankingWindowSize}-Race Avg (%)`;
        if (metricHeader.textContent !== headerText) {
            metricHeader.textContent = headerText;
        }
    }

    const tbody = document.querySelector('#ranking-table tbody');
    if (!tbody) return;

    // Ensure the table has the exact number of rows needed without rebuilding existing ones
    if (rankingRows.length < rankings.length) {
        const frag = document.createDocumentFragment();
        for (let i = rankingRows.length; i < rankings.length; i++) {
            const tr = document.createElement('tr');
            const rankTd = document.createElement('td');
            const nameTd = document.createElement('td');
            const perfTd = document.createElement('td');
            rankTd.textContent = `#${i + 1}`;
            tr.appendChild(rankTd);
            tr.appendChild(nameTd);
            tr.appendChild(perfTd);
            frag.appendChild(tr);
            rankingRows.push({ tr, rankTd, nameTd, perfTd, name: '', perf: '' });
        }
        tbody.appendChild(frag);
    } else if (rankingRows.length > rankings.length) {
        while (rankingRows.length > rankings.length) {
            const removed = rankingRows.pop()!;
            removed.tr.remove();
        }
    }

    // Only update driver name and percentage cells when their displayed text actually changes
    for (let i = 0; i < rankings.length; i++) {
        const r = rankings[i];
        const row = rankingRows[i];
        const dInfo = driversData[r.id];
        const nameText = `${dInfo?.forename} ${dInfo?.surname}`;
        const perfText = `${(r.peak > 0 ? '+' : '')}${r.peak.toFixed(2)}%`;

        if (row.name !== nameText) {
            row.nameTd.textContent = nameText;
            row.name = nameText;
        }
        if (row.perf !== perfText) {
            row.perfTd.textContent = perfText;
            row.perf = perfText;
        }
    }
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
                annotationsPlugin({ driverIds: sortedDriverIds }),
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

    const showLabelsToggle = document.getElementById('toggle-show-labels') as HTMLInputElement | null;
    if (showLabelsToggle) {
        showLabelsToggle.checked = showLabels;
        showLabelsToggle.addEventListener('change', () => {
            showLabels = showLabelsToggle.checked;
            localStorage.setItem(SHOW_LABELS_STORAGE_KEY, String(showLabels));
            if (chartInstance) {
                chartInstance.redraw(false);
            }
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

    const methodologySection = document.getElementById('methodology-section');
    const methodologyDetails = document.getElementById('methodology-details');
    const methodologyExpandBtn = document.getElementById('methodology-expand-btn');
    const methodologyCollapseBtn = document.getElementById('methodology-collapse-btn');
    if (methodologySection && methodologyDetails && methodologyExpandBtn && methodologyCollapseBtn) {
        const setMethodologyExpanded = (expanded: boolean) => {
            methodologySection.classList.toggle('expanded', expanded);
            methodologyDetails.hidden = !expanded;
            methodologyExpandBtn.setAttribute('aria-expanded', String(expanded));
            methodologyCollapseBtn.setAttribute('aria-expanded', String(expanded));
        };

        methodologyExpandBtn.addEventListener('click', () => setMethodologyExpanded(true));
        methodologyCollapseBtn.addEventListener('click', () => setMethodologyExpanded(false));
    }
}

document.addEventListener('DOMContentLoaded', () => {
    initDataStructures(pre1996Mode, estimateFuelOffsets, excludeTraffic);
    setupUI();

    // Initial run
    startSimulationAnimation();
});
