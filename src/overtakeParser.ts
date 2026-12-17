import {
    CircuitId,
    DriverData,
    DriverId,
    OvertakeCircuitInfo,
    OvertakeDriverInfo,
    OvertakeEpisodeTuple,
    OvertakeRaceInfo,
    RaceId,
} from './types';
import { CsvDB, parseTimeToMs } from './parser';

const CIRCUIT_NAMES: Record<string, [string, string]> = {
    '1': ['Silverstone', 'Great Britain'],
    '2': ['Monaco', 'Monte Carlo'],
    '3': ['Indianapolis', 'USA'],
    '5': ['Spa-Francorchamps', 'Belgium'],
    '7': ['Monza', 'Italy'],
    '8': ['Nürburgring', 'Germany'],
    '11': ['Zandvoort', 'Netherlands'],
    '12': ['Buenos Aires', 'Argentina'],
    '23': ['Mexico City', 'Mexico'],
    '33': ['Hockenheimring', 'Germany'],
    '34': ['Red Bull Ring', 'Austria'],
    '35': ['Paul Ricard', 'France'],
    '37': ['Interlagos', 'Brazil'],
    '42': ['Fuji Speedway', 'Japan'],
    '44': ['Montreal', 'Canada'],
    '45': ['Imola', 'Emilia Romagna'],
    '49': ['Estoril', 'Portugal'],
    '51': ['Jerez', 'Spain'],
    '52': ['Hungaroring', 'Hungary'],
    '53': ['Suzuka', 'Japan'],
    '55': ['Magny-Cours', 'France'],
    '56': ['Barcelona-Catalunya', 'Spain'],
    '59': ['Albert Park', 'Australia'],
    '60': ['Sepang', 'Malaysia'],
    '61': ['Bahrain', 'Sakhir'],
    '61_outer': ['Bahrain (Outer)', 'Sakhir'],
    '62': ['Shanghai', 'China'],
    '63': ['Istanbul Park', 'Turkey'],
    '64': ['Valencia Street', 'Europe'],
    '65': ['Marina Bay', 'Singapore'],
    '66': ['Yas Marina', 'Abu Dhabi'],
    '67': ['Yeongam', 'Korea'],
    '68': ['Buddh', 'India'],
    '69': ['COTA (Austin)', 'USA'],
    '70': ['Sochi', 'Russia'],
    '71': ['Baku', 'Azerbaijan'],
    '72': ['Mugello', 'Tuscany'],
    '73': ['Portimão', 'Portugal'],
    '74': ['Lusail', 'Qatar'],
    '75': ['Jeddah', 'Saudi Arabia'],
    '76': ['Miami', 'USA'],
    '77': ['Las Vegas', 'USA'],
    '79': ['Madrid', 'Spain'],
};

function computeMedian(vals: number[]): number {
    if (vals.length === 0) return NaN;
    const s = [...vals].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 === 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

interface CarTrack {
    seId: string;
    driverId: DriverId;
    teamId: string;
    lc: number;
    ms: number[];
    pos: number[];
    cum: number[];
    pitAffected: Set<number>;
    pitStopEntryLap: Set<number>;
    stintId: number[];
}

export function extractOvertakeDataset(
    rounds: CsvDB<'id' | 'season_id' | 'name' | 'circuit_id'>,
    seasons: CsvDB<'id' | 'year'>,
    sessions: CsvDB<'id' | 'round_id' | 'type' | 'is_cancelled'>,
    sessionEntries: CsvDB<'id' | 'session_id' | 'round_entry_id' | 'laps_completed' | 'time' | 'position'>,
    roundEntries: CsvDB<'id' | 'round_id' | 'team_driver_id'>,
    teamDrivers: CsvDB<'id' | 'driver_id' | 'team_id'>,
    driversDataMap: Record<DriverId, DriverData>,
    laps: CsvDB<'session_entry_id' | 'number' | 'time' | 'position'>,
) {
    const seBySession: Record<string, (typeof sessionEntries.rows)[string][]> = {};
    for (const se of Object.values(sessionEntries.rows)) {
        if (!seBySession[se.session_id]) seBySession[se.session_id] = [];
        seBySession[se.session_id].push(se);
    }

    const lapsBySe: Record<string, { lap: number; ms: number; pos: number }[]> = {};
    const bestLapMsBySe: Record<string, number> = {};
    for (const row of Object.values(laps.rows)) {
        const ms = parseTimeToMs(row.time);
        if (!isNaN(ms) && ms > 25000) {
            const prev = bestLapMsBySe[row.session_entry_id];
            if (prev === undefined || ms < prev) {
                bestLapMsBySe[row.session_entry_id] = ms;
            }
        }
        const lap = parseInt(row.number, 10);
        if (isNaN(lap) || lap <= 0) continue;
        const pos = parseInt(row.position, 10);
        if (!lapsBySe[row.session_entry_id]) lapsBySe[row.session_entry_id] = [];
        lapsBySe[row.session_entry_id].push({ lap, ms, pos });
    }

    // Precompute per-(roundId, teamId) underlying car pace deficit (in basis points, 100 bp = 1.00% off fastest car)
    // using within-segment qualifying ratios (Q1/Q2/Q3/QB/QO/QA/SQ1/SQ2/SQ3) + race fastest/clean-lap ratios,
    // mildly stabilized with each team's season median deficit so wet-session flukes don't distort car tier.
    const qualiTypes = new Set(['Q1', 'Q2', 'Q3', 'QB', 'QO', 'QA', 'SQ1', 'SQ2', 'SQ3']);
    const roundTeamRatios: Record<string, Record<string, number[]>> = {};
    const seasonTeamRatios: Record<string, number[]> = {};

    for (const s of Object.values(sessions.rows)) {
        if (s.is_cancelled === 't') continue;
        if (!qualiTypes.has(s.type) && s.type !== 'R' && s.type !== 'SR') continue;
        const round = rounds.getRow(s.round_id);
        if (!round) continue;
        const year = parseInt(seasons.getRow(round.season_id)?.year || '0', 10);
        if (year < 1996) continue;

        const entries = seBySession[s.id] || [];
        let sessionFastest = Infinity;
        const teamBest: Record<string, number> = {};

        for (const se of entries) {
            const bestMs = bestLapMsBySe[se.id];
            if (bestMs === undefined) continue;
            const re = roundEntries.getRow(se.round_entry_id);
            const td = re ? teamDrivers.getRow(re.team_driver_id) : undefined;
            if (!td) continue;
            if (bestMs < sessionFastest) sessionFastest = bestMs;
            if (teamBest[td.team_id] === undefined || bestMs < teamBest[td.team_id]) {
                teamBest[td.team_id] = bestMs;
            }
        }
        if (!isFinite(sessionFastest) || sessionFastest <= 0) continue;

        for (const [teamId, tMs] of Object.entries(teamBest)) {
            const deficitPct = 100 * (tMs / sessionFastest - 1);
            if (deficitPct < 0 || deficitPct > 7.5) continue; // enforce 107% outlier cap
            if (!roundTeamRatios[round.id]) roundTeamRatios[round.id] = {};
            if (!roundTeamRatios[round.id][teamId]) roundTeamRatios[round.id][teamId] = [];
            roundTeamRatios[round.id][teamId].push(deficitPct);

            const tyKey = `${teamId}_${year}`;
            if (!seasonTeamRatios[tyKey]) seasonTeamRatios[tyKey] = [];
            seasonTeamRatios[tyKey].push(deficitPct);
        }
    }

    const seasonTeamMedianPct: Record<string, number> = {};
    for (const [tyKey, vals] of Object.entries(seasonTeamRatios)) {
        seasonTeamMedianPct[tyKey] = computeMedian(vals);
    }

    const getCarDeficitBp = (roundId: string, teamId: string, year: number): number => {
        const wkVals = roundTeamRatios[roundId]?.[teamId];
        const wkMed = wkVals && wkVals.length > 0 ? computeMedian(wkVals) : NaN;
        const szMed = seasonTeamMedianPct[`${teamId}_${year}`] ?? NaN;
        let pct = 1.5;
        if (!isNaN(wkMed) && !isNaN(szMed)) {
            pct = 0.65 * wkMed + 0.35 * szMed;
        } else if (!isNaN(wkMed)) {
            pct = wkMed;
        } else if (!isNaN(szMed)) {
            pct = szMed;
        }
        return Math.round(Math.max(0, Math.min(600, pct * 100)));
    };

    const episodes: OvertakeEpisodeTuple[] = [];
    const circuits: Record<CircuitId, OvertakeCircuitInfo> = {};
    const driversOut: Record<DriverId, OvertakeDriverInfo> = {};
    const racesOut: Record<RaceId, OvertakeRaceInfo> = {};

    const touchDriver = (driverId: DriverId, year: number) => {
        const base = driversDataMap[driverId];
        const fullName = base ? `${base.forename} ${base.surname}`.trim() : driverId;
        if (!driversOut[driverId]) {
            driversOut[driverId] = {
                driverId,
                name: fullName,
                ...(base?.titles ? { titles: base.titles } : {}),
                ...(base?.wins ? { wins: base.wins } : {}),
                firstYear: year,
                lastYear: year,
            };
        } else {
            if (year < driversOut[driverId].firstYear) driversOut[driverId].firstYear = year;
            if (year > driversOut[driverId].lastYear) driversOut[driverId].lastYear = year;
        }
    };

    const touchCircuit = (circuitId: CircuitId, roundName: string, year: number) => {
        const mapped = CIRCUIT_NAMES[circuitId];
        const fallback = roundName.replace(/\s*Grand Prix$/i, '').trim();
        if (!circuits[circuitId]) {
            circuits[circuitId] = {
                circuitId,
                name: mapped ? mapped[0] : fallback,
                countryOrGp: mapped ? mapped[1] : roundName,
                firstYear: year,
                lastYear: year,
            };
        } else {
            if (year < circuits[circuitId].firstYear) circuits[circuitId].firstYear = year;
            if (year > circuits[circuitId].lastYear) circuits[circuitId].lastYear = year;
        }
    };

    for (const s of Object.values(sessions.rows)) {
        if ((s.type !== 'R' && s.type !== 'SR') || s.is_cancelled === 't') continue;
        const round = rounds.getRow(s.round_id);
        if (!round) continue;
        const year = parseInt(seasons.getRow(round.season_id)?.year || '0', 10);
        if (year < 1996) continue;

        const entries = seBySession[s.id] || [];
        const hasLaps = entries.some(se => (lapsBySe[se.id]?.length || 0) > 5);
        if (!hasLaps) continue;

        const circuitId: CircuitId =
            round.circuit_id === '61' && round.name === 'Sakhir Grand Prix'
                ? '61_outer'
                : round.circuit_id;

        touchCircuit(circuitId, round.name, year);
        if (!racesOut[round.id] || s.type === 'R') {
            racesOut[round.id] = {
                raceId: round.id,
                year,
                name: round.name,
                circuitId,
            };
        }

        let maxLap = 0;
        const cars: Record<string, CarTrack> = {};
        const timesPerLap: Record<number, number[]> = {};
        const posToCar: Record<number, Record<number, CarTrack>> = {};

        for (const se of entries) {
            const re = roundEntries.getRow(se.round_entry_id);
            const td = re ? teamDrivers.getRow(re.team_driver_id) : undefined;
            if (!td) continue;
            const lc = parseInt(se.laps_completed, 10) || 0;
            if (lc > maxLap) maxLap = lc;

            const ms = new Array(lc + 1).fill(NaN);
            const pos = new Array(lc + 1).fill(NaN);
            const cum = new Array(lc + 1).fill(NaN);
            for (const lr of lapsBySe[se.id] || []) {
                if (lr.lap <= lc) {
                    ms[lr.lap] = lr.ms;
                    pos[lr.lap] = lr.pos;
                    if (!isNaN(lr.ms) && lr.ms > 0) {
                        if (!timesPerLap[lr.lap]) timesPerLap[lr.lap] = [];
                        timesPerLap[lr.lap].push(lr.ms);
                    }
                }
            }
            let c = 0;
            for (let l = 1; l <= lc; l++) {
                if (isNaN(ms[l]) || ms[l] <= 0) break;
                c += ms[l];
                cum[l] = c;
            }
            const car: CarTrack = {
                seId: se.id,
                driverId: td.driver_id,
                teamId: td.team_id,
                lc,
                ms,
                pos,
                cum,
                pitAffected: new Set(),
                pitStopEntryLap: new Set(),
                stintId: new Array(lc + 1).fill(0),
            };
            cars[se.id] = car;
            for (let l = 1; l <= lc; l++) {
                if (!isNaN(pos[l])) {
                    if (!posToCar[l]) posToCar[l] = {};
                    posToCar[l][pos[l]] = car;
                }
            }
        }

        if (maxLap < 10) continue;

        const lapP25 = new Array(maxLap + 1).fill(NaN);
        for (let l = 1; l <= maxLap; l++) {
            const arr = (timesPerLap[l] || []).slice().sort((a, b) => a - b);
            if (arr.length > 0) lapP25[l] = arr[Math.floor(arr.length * 0.25)];
        }
        const baseLapTimeMs = computeMedian(lapP25.slice(2).filter(v => !isNaN(v)));
        if (isNaN(baseLapTimeMs) || baseLapTimeMs <= 0) continue;

        // Detect neutralized laps (Lap 1, SC, VSC, Red Flag, sudden deluge)
        const neutralized = new Set<number>([1]);
        for (let l = 2; l <= maxLap; l++) {
            const win: number[] = [];
            for (let k = Math.max(2, l - 4); k <= Math.min(maxLap, l + 4); k++) {
                if (!isNaN(lapP25[k])) win.push(lapP25[k]);
            }
            const localMin = Math.min(...win);
            if (isNaN(lapP25[l]) || lapP25[l] > localMin * 1.05 || lapP25[l] - localMin > 4000) {
                neutralized.add(l);
            }
        }

        // Detect pit stops per car (catching both single-lap spikes and 2-lap split pit stops)
        for (const car of Object.values(cars)) {
            const offsets: number[] = [];
            for (let k = 2; k <= car.lc; k++) {
                if (!neutralized.has(k) && !isNaN(car.ms[k]) && !isNaN(lapP25[k])) {
                    offsets.push(car.ms[k] - lapP25[k]);
                }
            }
            const ownOffset = offsets.length > 0 ? computeMedian(offsets) : 0;
            const deltaOwn = (k: number): number =>
                k >= 2 && k <= car.lc ? car.ms[k] - lapP25[k] - ownOffset : NaN;

            let l = 2;
            while (l <= car.lc) {
                const dCurr = deltaOwn(l);
                const dPrev = deltaOwn(l - 1);
                const dNext = deltaOwn(l + 1);

                if (
                    l + 1 <= car.lc &&
                    !isNaN(dCurr) &&
                    !isNaN(dNext) &&
                    dCurr > 1800 &&
                    dNext > 1800 &&
                    dCurr + dNext > 10500
                ) {
                    car.pitStopEntryLap.add(l);
                    car.pitAffected.add(l);
                    car.pitAffected.add(l + 1);
                    l += 2;
                    continue;
                }
                if (!isNaN(dCurr) && dCurr > 10000) {
                    car.pitAffected.add(l);
                    if (l > 2 && !isNaN(dPrev) && dPrev > 1800 && (isNaN(dNext) || dPrev >= dNext)) {
                        car.pitStopEntryLap.add(l - 1);
                        car.pitAffected.add(l - 1);
                    } else {
                        car.pitStopEntryLap.add(l);
                        if (l + 1 <= car.lc && !isNaN(dNext) && dNext > 1800) {
                            car.pitAffected.add(l + 1);
                            l += 2;
                            continue;
                        }
                    }
                }
                l++;
            }

            let sid = 0;
            for (let k = 1; k <= car.lc; k++) {
                car.stintId[k] = sid;
                if (car.pitStopEntryLap.has(k)) sid++;
            }
        }

        const isCleanLap = (car: CarTrack, k: number): boolean => {
            if (k < 2 || k > car.lc) return false;
            if (neutralized.has(k) || car.pitAffected.has(k)) return false;
            if (isNaN(car.ms[k]) || car.ms[k] - lapP25[k] > 7000) return false;
            if (car.pos[k] > 1) {
                const ahead = posToCar[k]?.[car.pos[k] - 1];
                if (ahead && !isNaN(car.cum[k]) && !isNaN(ahead.cum[k])) {
                    const g = car.cum[k] - ahead.cum[k];
                    if (g >= 0 && g < 1200) return false;
                }
            }
            if (car.pos[k - 1] > 1) {
                const aheadPrev = posToCar[k - 1]?.[car.pos[k - 1] - 1];
                if (aheadPrev && !isNaN(car.cum[k - 1]) && !isNaN(aheadPrev.cum[k - 1])) {
                    const gPrev = car.cum[k - 1] - aheadPrev.cum[k - 1];
                    if (gPrev >= 0 && gPrev < 1200) return false;
                }
            }
            return true;
        };

        const getCausalStintRelPace = (car: CarTrack, atLap: number): number => {
            const targetStint = car.stintId[atLap];
            const diffs: number[] = [];
            for (let k = Math.max(2, atLap - 6); k <= atLap; k++) {
                if (car.stintId[k] !== targetStint) continue;
                if (isCleanLap(car, k)) {
                    diffs.push((lapP25[k] - car.ms[k]) / 1000);
                }
            }
            return diffs.length > 0 ? computeMedian(diffs) : NaN;
        };

        const isSprint = s.type === 'SR' ? 1 : 0;
        const carList = Object.values(cars);

        for (const A of carList) {
            for (const B of carList) {
                if (A.seId === B.seId || A.teamId === B.teamId) continue;
                const maxCommon = Math.min(A.lc, B.lc);
                let l = 3;
                while (l <= maxCommon) {
                    const gapPrev = A.cum[l - 1] - B.cum[l - 1];
                    const gapCurr = A.cum[l] - B.cum[l];
                    if (isNaN(gapPrev) || isNaN(gapCurr)) {
                        l++;
                        continue;
                    }
                    if (neutralized.has(l) || neutralized.has(l - 1)) {
                        l++;
                        continue;
                    }
                    if (
                        A.pitAffected.has(l) ||
                        B.pitAffected.has(l) ||
                        A.pitStopEntryLap.has(l - 1) ||
                        B.pitStopEntryLap.has(l - 1)
                    ) {
                        l++;
                        continue;
                    }

                    const enteredWithin1s =
                        gapPrev > 1000 &&
                        gapPrev <= 6000 &&
                        gapCurr >= 0 &&
                        gapCurr <= 1000 &&
                        A.pos[l] === B.pos[l] + 1;

                    const instantPass =
                        gapPrev > 1000 &&
                        gapPrev <= 2500 &&
                        A.pos[l - 1] === B.pos[l - 1] + 1 &&
                        gapCurr < 0 &&
                        A.pos[l] < B.pos[l] &&
                        B.ms[l] - lapP25[l] <= 6000;

                    if (!enteredWithin1s && !instantPass) {
                        l++;
                        continue;
                    }

                    const preDiffs: number[] = [];
                    for (let k = Math.max(2, l - 4); k <= l - 1; k++) {
                        if (neutralized.has(k) || A.pitAffected.has(k) || B.pitAffected.has(k)) continue;
                        if (A.stintId[k] !== A.stintId[l] || B.stintId[k] !== B.stintId[l]) continue;
                        const gk = A.cum[k] - B.cum[k];
                        const gkm1 = A.cum[k - 1] - B.cum[k - 1];
                        if (isNaN(gk) || isNaN(gkm1) || gk < 800 || gkm1 < 1000 || gkm1 > 15000) continue;
                        const aheadAk = posToCar[k]?.[A.pos[k] - 1];
                        if (aheadAk && aheadAk.seId !== B.seId && A.cum[k] - aheadAk.cum[k] < 1100) continue;
                        const aheadAkm1 = posToCar[k - 1]?.[A.pos[k - 1] - 1];
                        if (aheadAkm1 && aheadAkm1.seId !== B.seId && A.cum[k - 1] - aheadAkm1.cum[k - 1] < 1100) continue;
                        if (B.ms[k] - lapP25[k] > 6000 || A.ms[k] - lapP25[k] > 6000) continue;
                        preDiffs.push((B.ms[k] - A.ms[k]) / 1000);
                    }

                    if (enteredWithin1s && gapPrev >= 1300 && gapCurr >= 350 && preDiffs.length < 2) {
                        const aheadAlm1 = posToCar[l - 1]?.[A.pos[l - 1] - 1];
                        if (!aheadAlm1 || aheadAlm1.seId === B.seId || A.cum[l - 1] - aheadAlm1.cum[l - 1] >= 1100) {
                            if (B.ms[l] - lapP25[l] <= 6000 && A.ms[l] - lapP25[l] <= 6000) {
                                preDiffs.push((B.ms[l] - A.ms[l]) / 1000);
                            }
                        }
                    }

                    if (preDiffs.length === 0) {
                        l++;
                        continue;
                    }
                    const prePaceDiffS = computeMedian(preDiffs);
                    if (prePaceDiffS <= 0.05) {
                        l++;
                        continue;
                    }

                    const stintRelA = getCausalStintRelPace(A, l - 1);
                    const stintRelB = getCausalStintRelPace(B, l - 1);
                    const stintPaceDiffS = !isNaN(stintRelA) && !isNaN(stintRelB) ? stintRelA - stintRelB : NaN;

                    let blendedPaceS = prePaceDiffS;
                    if (!isNaN(stintPaceDiffS) && stintPaceDiffS > 0) {
                        blendedPaceS =
                            preDiffs.length >= 2
                                ? 0.65 * prePaceDiffS + 0.35 * stintPaceDiffS
                                : 0.5 * prePaceDiffS + 0.5 * stintPaceDiffS;
                    }
                    const paceDiffMs = Math.round(Math.max(50, Math.min(3500, blendedPaceS * 1000)));

                    touchDriver(A.driverId, year);
                    touchDriver(B.driverId, year);
                    const attCarDeficitBp = getCarDeficitBp(round.id, A.teamId, year);
                    const defCarDeficitBp = getCarDeficitBp(round.id, B.teamId, year);

                    if (instantPass) {
                        const aheadB = posToCar[l - 1]?.[B.pos[l - 1] - 1];
                        const bDrsPct = aheadB && B.cum[l - 1] - aheadB.cum[l - 1] <= 1000 ? 100 : 0;
                        episodes.push([
                            year,
                            round.id,
                            circuitId,
                            isSprint,
                            A.driverId,
                            B.driverId,
                            A.teamId,
                            B.teamId,
                            l,
                            0,
                            2, // instant same-lap overtake
                            paceDiffMs,
                            bDrsPct,
                            B.pos[l - 1],
                            attCarDeficitBp,
                            defCarDeficitBp,
                        ]);
                        l++;
                        continue;
                    }

                    // Outcome codes: 0 = right-censored, 1 = overtake, 3 = dropped back >3s
                    let outcomeCode = 0;
                    let lapsToResolve = 0;
                    let endLap = l;

                    for (let m = l + 1; m <= maxCommon; m++) {
                        if (neutralized.has(m)) {
                            outcomeCode = 0;
                            endLap = m - 1;
                            break;
                        }
                        if (A.pitStopEntryLap.has(m - 1) || A.pitStopEntryLap.has(m) || A.pitAffected.has(m)) {
                            outcomeCode = 0;
                            endLap = m - 1;
                            break;
                        }
                        if (B.pitStopEntryLap.has(m - 1) || B.pitStopEntryLap.has(m) || B.pitAffected.has(m)) {
                            outcomeCode = 0;
                            endLap = m - 1;
                            break;
                        }
                        const gm = A.cum[m] - B.cum[m];
                        if (isNaN(gm)) {
                            outcomeCode = 0;
                            endLap = m - 1;
                            break;
                        }
                        if (gm < 0 && A.pos[m] < B.pos[m]) {
                            if (B.ms[m] - lapP25[m] > 6000) {
                                // Defender spun/off-track >6s: right-censor prior to incident
                                outcomeCode = 0;
                                endLap = m - 1;
                            } else {
                                lapsToResolve++;
                                endLap = m;
                                outcomeCode = 1;
                            }
                            break;
                        }
                        if (A.pos[m] > B.pos[m] + 1) {
                            outcomeCode = 0;
                            endLap = m - 1;
                            break;
                        }
                        lapsToResolve++;
                        endLap = m;
                        if (gm > 3000) {
                            outcomeCode = 3;
                            break;
                        }
                    }

                    let bDrsLaps = 0;
                    let bTotalCheck = 0;
                    for (let m = l; m <= endLap; m++) {
                        bTotalCheck++;
                        const aheadB = posToCar[m]?.[B.pos[m] - 1];
                        if (aheadB && B.cum[m] - aheadB.cum[m] <= 1000) bDrsLaps++;
                    }
                    const drsTrainPct = bTotalCheck > 0 ? Math.round((100 * bDrsLaps) / bTotalCheck) : 0;

                    episodes.push([
                        year,
                        round.id,
                        circuitId,
                        isSprint,
                        A.driverId,
                        B.driverId,
                        A.teamId,
                        B.teamId,
                        l,
                        lapsToResolve,
                        outcomeCode,
                        paceDiffMs,
                        drsTrainPct,
                        B.pos[l],
                        attCarDeficitBp,
                        defCarDeficitBp,
                    ]);

                    l = endLap + 1;
                }
            }
        }
    }

    return {
        episodes,
        circuits,
        drivers: driversOut,
        races: racesOut,
    };
}
