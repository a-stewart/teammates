// In-browser Discrete-Time Hazard Survival Model & Interactive Racecraft UI for overtakes.html.
// Wrapped in an IIFE so top-level symbols never collide with src/index.ts under tsconfig module: "None".

(function initOvertakesApp() {
    if (typeof document === 'undefined') return;
    const rootMarker = document.getElementById('overtakes-page-root');
    if (!rootMarker) return;

    type MetricMode = 'expected_geom' | 'median_decay' | 'stint_expected' | 'prob5_decay';
    type DriverRoleMode = 'attacker' | 'defender';
    type CarAdjustMode = 'none' | 'pace_tier' | 'team_year' | 'both';

    const STORAGE_KEYS = {
        paceX: 'f1_ot_pace_x',
        yearStart: 'f1_ot_year_start',
        yearEnd: 'f1_ot_year_end',
        metric: 'f1_ot_metric',
        carAdjust: 'f1_ot_car_adjust',
        drsTrain: 'f1_ot_drs_train',
        sprints: 'f1_ot_sprints',
        minBattles: 'f1_ot_min_battles',
        driverRole: 'f1_ot_driver_role',
        scenAttacker: 'f1_ot_scen_att',
        scenDefender: 'f1_ot_scen_def',
        scenCircuit: 'f1_ot_scen_circ',
        scenYear: 'f1_ot_scen_year',
    };

    const STINT_HORIZON_LAPS = 20;
    const MEDIAN_MAX_LAPS = 40;

    function getEraKey(year: number): string {
        if (year <= 2008) return '1996-2008';
        if (year <= 2010) return '2009-2010';
        if (year <= 2016) return '2011-2016';
        if (year <= 2021) return '2017-2021';
        if (year <= 2025) return '2022-2025';
        return '2026+';
    }

    function sigmoid(z: number): number {
        if (z > 30) return 1;
        if (z < -30) return 0;
        return 1 / (1 + Math.exp(-z));
    }

    interface HazardFit {
        useDecay: boolean;
        b0: number;
        bLogPace: number;
        bPace: number;
        bLogT: number;
        bDrs: number;
        bAttCar: number;
        bDefCar: number;
        eraEff: Record<string, number>;
        yearEff: Record<number, number>;
        circEff: Record<string, number>;
        attEff: Record<string, number>;
        defEff: Record<string, number>;
        attTeamEff: Record<string, number>;
        defTeamEff: Record<string, number>;
    }

    interface ModelPair {
        geom: HazardFit;
        decay: HazardFit;
    }

    interface FilteredEpisode {
        year: number;
        era: string;
        roundId: string;
        circuitId: string;
        isSprint: number;
        attackerId: string;
        defenderId: string;
        attTeamYear: string;
        defTeamYear: string;
        catchLap: number;
        exposureLaps: number; // >= 1 for valid hazard trials; 0 if censored before 1 full lap after catch
        passed: number;       // 1 if outcomeCode === 1 || outcomeCode === 2
        outcomeCode: number;  // 0=censored, 1=overtake, 2=instant, 3=dropped_back
        paceS: number;
        drsFrac: number;
        posBattle: number;
        attCarPct: number;
        defCarPct: number;
    }

    // Determine min/max available years from data
    let DATA_MIN_YEAR = 1996;
    let DATA_MAX_YEAR = 2026;
    if (typeof overtakeEpisodesData !== 'undefined' && overtakeEpisodesData.length > 0) {
        let minY = 9999;
        let maxY = 0;
        for (let i = 0; i < overtakeEpisodesData.length; i++) {
            const y = overtakeEpisodesData[i][0];
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
        DATA_MIN_YEAR = minY;
        DATA_MAX_YEAR = maxY;
    }

    function filterEpisodes(minYear: number, maxYear: number, includeSprints: boolean): FilteredEpisode[] {
        const out: FilteredEpisode[] = [];
        for (let i = 0; i < overtakeEpisodesData.length; i++) {
            const tup = overtakeEpisodesData[i];
            const year = tup[0];
            if (year < minYear || year > maxYear) continue;
            const isSprint = tup[3];
            if (!includeSprints && isSprint === 1) continue;

            const outcomeCode = tup[10];
            const lapsToResolve = tup[9];
            const passed = outcomeCode === 1 || outcomeCode === 2 ? 1 : 0;
            const exposureLaps = outcomeCode === 2 ? 1 : lapsToResolve;
            const paceS = Math.max(0.05, Math.min(3.5, tup[11] / 1000));

            out.push({
                year,
                era: getEraKey(year),
                roundId: tup[1],
                circuitId: tup[2],
                isSprint,
                attackerId: tup[4],
                defenderId: tup[5],
                attTeamYear: `${tup[6]}_${year}`,
                defTeamYear: `${tup[7]}_${year}`,
                catchLap: tup[8],
                exposureLaps,
                passed,
                outcomeCode,
                paceS,
                drsFrac: tup[12] / 100,
                posBattle: tup[13],
                attCarPct: (tup[14] !== undefined ? tup[14] : 150) / 100,
                defCarPct: (tup[15] !== undefined ? tup[15] : 150) / 100,
            });
        }
        return out;
    }

    const nameCollator = typeof Intl !== 'undefined' ? new Intl.Collator('en') : null;
    function compareNames(a: string, b: string): number {
        if (nameCollator) return nameCollator.compare(a, b);
        return a < b ? -1 : a > b ? 1 : 0;
    }

    interface IndexedCat {
        keys: string[];
        ids: Int32Array;
        eff: Float64Array;
        g: Float64Array;
        h: Float64Array;
        wSum: Float64Array;
    }

    function encodeCategory(n: number, keyAt: (i: number) => string): IndexedCat {
        const keyToId: Record<string, number> = {};
        const keys: string[] = [];
        const ids = new Int32Array(n);
        for (let i = 0; i < n; i++) {
            const k = keyAt(i);
            let id = keyToId[k];
            if (id === undefined) {
                id = keys.length;
                keyToId[k] = id;
                keys.push(k);
            }
            ids[i] = id;
        }
        const m = keys.length;
        return {
            keys,
            ids,
            eff: new Float64Array(m),
            g: new Float64Array(m),
            h: new Float64Array(m),
            wSum: new Float64Array(m),
        };
    }

    // Ultra-fast flat-typed-array coordinate-block solver for Constant-Hazard binomial survival
    function fitConstantHazard(
        episodes: FilteredEpisode[],
        opts: { fitDrivers: boolean; carAdjustMode: CarAdjustMode },
        iters = 22,
    ): HazardFit {
        const active: FilteredEpisode[] = [];
        for (let i = 0; i < episodes.length; i++) {
            if (episodes[i].exposureLaps > 0) active.push(episodes[i]);
        }
        const n = active.length;
        const fit: HazardFit = {
            useDecay: false,
            b0: -1.8,
            bLogPace: 0,
            bPace: 0,
            bLogT: 0,
            bDrs: 0,
            bAttCar: 0,
            bDefCar: 0,
            eraEff: {},
            yearEff: {},
            circEff: {},
            attEff: {},
            defEff: {},
            attTeamEff: {},
            defTeamEff: {},
        };
        if (n === 0) return fit;

        const usePaceTier = opts.fitDrivers && (opts.carAdjustMode === 'pace_tier' || opts.carAdjustMode === 'both');
        const useTeamYear = opts.fitDrivers && (opts.carAdjustMode === 'team_year' || opts.carAdjustMode === 'both');

        const z = new Float64Array(n);
        const lp = new Float64Array(n);
        const ps = new Float64Array(n);
        const dr = new Float64Array(n);
        const ac = new Float64Array(n);
        const dc = new Float64Array(n);
        const trials = new Float64Array(n);
        const succ = new Float64Array(n);

        let sumW = 0;
        let sumAttCar = 0;
        let sumDefCar = 0;
        for (let i = 0; i < n; i++) {
            const e = active[i];
            sumW += e.exposureLaps;
            sumAttCar += e.attCarPct * e.exposureLaps;
            sumDefCar += e.defCarPct * e.exposureLaps;
        }
        const meanAttCar = sumW > 0 ? sumAttCar / sumW : 1.5;
        const meanDefCar = sumW > 0 ? sumDefCar / sumW : 1.5;

        for (let i = 0; i < n; i++) {
            const e = active[i];
            z[i] = fit.b0;
            lp[i] = Math.log(e.paceS);
            ps[i] = e.paceS;
            dr[i] = e.drsFrac;
            ac[i] = e.attCarPct - meanAttCar;
            dc[i] = e.defCarPct - meanDefCar;
            trials[i] = e.exposureLaps;
            succ[i] = e.passed;
        }

        const cEra = encodeCategory(n, i => active[i].era);
        const cYear = encodeCategory(n, i => String(active[i].year));
        const cCirc = encodeCategory(n, i => active[i].circuitId);
        const cAtt = opts.fitDrivers ? encodeCategory(n, i => active[i].attackerId) : null;
        const cDef = opts.fitDrivers ? encodeCategory(n, i => active[i].defenderId) : null;
        const cAttT = useTeamYear ? encodeCategory(n, i => active[i].attTeamYear) : null;
        const cDefT = useTeamYear ? encodeCategory(n, i => active[i].defTeamYear) : null;

        const solveCatStep = (cat: IndexedCat, lam: number, damp: number): Float64Array => {
            const m = cat.keys.length;
            const deltas = new Float64Array(m);
            cat.g.fill(0);
            cat.h.fill(0);
            cat.wSum.fill(0);

            for (let i = 0; i < n; i++) {
                const p = sigmoid(z[i]);
                const tr = trials[i];
                const id = cat.ids[i];
                cat.g[id] += succ[i] - tr * p;
                cat.h[id] += Math.max(1e-6, tr * p * (1 - p));
                cat.wSum[id] += tr;
            }

            let weightedSum = 0;
            let totalW = 0;
            for (let k = 0; k < m; k++) {
                const cur = cat.eff[k];
                const grad = cat.g[k] - lam * cur;
                const hess = cat.h[k] + lam;
                const step = damp * Math.max(-1.5, Math.min(1.5, grad / hess));
                const nextVal = cur + step;
                cat.eff[k] = nextVal;
                deltas[k] = step;
                weightedSum += nextVal * cat.wSum[k];
                totalW += cat.wSum[k];
            }

            if (m > 1 && totalW > 0) {
                const mean = weightedSum / totalW;
                for (let k = 0; k < m; k++) {
                    cat.eff[k] -= mean;
                    deltas[k] -= mean;
                }
                fit.b0 += mean;
                for (let i = 0; i < n; i++) z[i] += deltas[cat.ids[i]] + mean;
            } else {
                for (let i = 0; i < n; i++) z[i] += deltas[cat.ids[i]];
            }
            return deltas;
        };

        for (let it = 0; it < iters; it++) {
            // Pass 1: all continuous parameters simultaneously (damped diagonal Newton)
            let g0 = 0, h0 = 1e-6;
            let gLP = -0.1 * fit.bLogPace, hLP = 0.1;
            let gP = -0.1 * fit.bPace, hP = 0.1;
            let gD = -0.1 * fit.bDrs, hD = 0.1;
            let gAC = -0.5 * fit.bAttCar, hAC = 0.5;
            let gDC = -0.5 * fit.bDefCar, hDC = 0.5;

            for (let i = 0; i < n; i++) {
                const p = sigmoid(z[i]);
                const tr = trials[i];
                const r = succ[i] - tr * p;
                const w = Math.max(1e-6, tr * p * (1 - p));
                const lpi = lp[i];
                const psi = ps[i];
                const dri = dr[i];

                g0 += r; h0 += w;
                gLP += r * lpi; hLP += w * lpi * lpi;
                gP += r * psi; hP += w * psi * psi;
                if (dri !== 0) {
                    gD += r * dri;
                    hD += w * dri * dri;
                }
                if (usePaceTier) {
                    const aci = ac[i];
                    const dci = dc[i];
                    gAC += r * aci; hAC += w * aci * aci;
                    gDC += r * dci; hDC += w * dci * dci;
                }
            }

            const dampC = 0.65;
            const s0 = dampC * Math.max(-1.5, Math.min(1.5, g0 / h0));
            const sLP = dampC * Math.max(-1.5, Math.min(1.5, gLP / hLP));
            const sP = dampC * Math.max(-1.5, Math.min(1.5, gP / hP));
            const sD = dampC * Math.max(-1.5, Math.min(1.5, gD / hD));
            const sAC = usePaceTier ? dampC * Math.max(-1.5, Math.min(1.5, gAC / hAC)) : 0;
            const sDC = usePaceTier ? dampC * Math.max(-1.5, Math.min(1.5, gDC / hDC)) : 0;

            fit.b0 += s0;
            fit.bLogPace += sLP;
            fit.bPace += sP;
            fit.bDrs += sD;
            fit.bAttCar += sAC;
            fit.bDefCar += sDC;

            if (usePaceTier) {
                for (let i = 0; i < n; i++) {
                    z[i] += s0 + sLP * lp[i] + sP * ps[i] + sD * dr[i] + sAC * ac[i] + sDC * dc[i];
                }
            } else {
                for (let i = 0; i < n; i++) {
                    z[i] += s0 + sLP * lp[i] + sP * ps[i] + sD * dr[i];
                }
            }

            // Pass 2: categorical blocks (each block is mutually disjoint, so exact 1D Newton per level!)
            solveCatStep(cEra, 1.5, 0.9);
            solveCatStep(cYear, 16.0, 0.9);
            solveCatStep(cCirc, 7.0, 0.9);
            if (cAttT && cDefT) {
                solveCatStep(cAttT, 38.0, 0.85);
                solveCatStep(cDefT, 38.0, 0.85);
            }
            if (cAtt && cDef) {
                solveCatStep(cAtt, 32.0, 0.9);
                solveCatStep(cDef, 32.0, 0.9);
            }
        }

        const copyOut = (cat: IndexedCat | null, out: Record<string, number>) => {
            if (!cat) return;
            for (let k = 0; k < cat.keys.length; k++) out[cat.keys[k]] = cat.eff[k];
        };
        copyOut(cEra, fit.eraEff);
        copyOut(cCirc, fit.circEff);
        copyOut(cAtt, fit.attEff);
        copyOut(cDef, fit.defEff);
        copyOut(cAttT, fit.attTeamEff);
        copyOut(cDefT, fit.defTeamEff);
        for (let k = 0; k < cYear.keys.length; k++) {
            fit.yearEff[parseInt(cYear.keys[k], 10)] = cYear.eff[k];
        }
        return fit;
    }

    // Ultra-fast flat-typed-array solver for Duration-Decay Discrete-Time Survival
    function fitDecayHazard(
        episodes: FilteredEpisode[],
        opts: { fitDrivers: boolean; carAdjustMode: CarAdjustMode },
        iters = 18,
    ): HazardFit {
        const fit: HazardFit = {
            useDecay: true,
            b0: -1.0,
            bLogPace: 0,
            bPace: 0,
            bLogT: -0.9,
            bDrs: 0,
            bAttCar: 0,
            bDefCar: 0,
            eraEff: {},
            yearEff: {},
            circEff: {},
            attEff: {},
            defEff: {},
            attTeamEff: {},
            defTeamEff: {},
        };

        let totalRows = 0;
        let sumAttCar = 0;
        let sumDefCar = 0;
        for (let i = 0; i < episodes.length; i++) {
            const exp = episodes[i].exposureLaps;
            totalRows += exp;
            sumAttCar += episodes[i].attCarPct * exp;
            sumDefCar += episodes[i].defCarPct * exp;
        }
        if (totalRows === 0) return fit;

        const meanAttCar = sumAttCar / totalRows;
        const meanDefCar = sumDefCar / totalRows;
        const usePaceTier = opts.fitDrivers && (opts.carAdjustMode === 'pace_tier' || opts.carAdjustMode === 'both');
        const useTeamYear = opts.fitDrivers && (opts.carAdjustMode === 'team_year' || opts.carAdjustMode === 'both');

        // Encode categories at episode level first (10x fewer string lookups!) then expand integer IDs to exposure rows
        const epN = episodes.length;
        const epEra = encodeCategory(epN, i => episodes[i].era);
        const epYear = encodeCategory(epN, i => String(episodes[i].year));
        const epCirc = encodeCategory(epN, i => episodes[i].circuitId);
        const epAtt = opts.fitDrivers ? encodeCategory(epN, i => episodes[i].attackerId) : null;
        const epDef = opts.fitDrivers ? encodeCategory(epN, i => episodes[i].defenderId) : null;
        const epAttT = useTeamYear ? encodeCategory(epN, i => episodes[i].attTeamYear) : null;
        const epDefT = useTeamYear ? encodeCategory(epN, i => episodes[i].defTeamYear) : null;

        const expandCat = (epCat: IndexedCat | null): IndexedCat | null => {
            if (!epCat) return null;
            const ids = new Int32Array(totalRows);
            let r = 0;
            for (let i = 0; i < epN; i++) {
                const exp = episodes[i].exposureLaps;
                const cid = epCat.ids[i];
                for (let t = 0; t < exp; t++) ids[r++] = cid;
            }
            const m = epCat.keys.length;
            return {
                keys: epCat.keys,
                ids,
                eff: new Float64Array(m),
                g: new Float64Array(m),
                h: new Float64Array(m),
                wSum: new Float64Array(m),
            };
        };

        const cEra = expandCat(epEra)!;
        const cYear = expandCat(epYear)!;
        const cCirc = expandCat(epCirc)!;
        const cAtt = expandCat(epAtt);
        const cDef = expandCat(epDef);
        const cAttT = expandCat(epAttT);
        const cDefT = expandCat(epDefT);

        // Precompute log(1..120) table
        const logTable = new Float64Array(200);
        for (let t = 1; t < 200; t++) logTable[t] = Math.log(t);

        const lp = new Float64Array(totalRows);
        const ps = new Float64Array(totalRows);
        const lt = new Float64Array(totalRows);
        const dr = new Float64Array(totalRows);
        const ac = new Float64Array(totalRows);
        const dc = new Float64Array(totalRows);
        const y = new Float64Array(totalRows);
        const z = new Float64Array(totalRows);

        let row = 0;
        for (let i = 0; i < epN; i++) {
            const e = episodes[i];
            if (e.exposureLaps <= 0) continue;
            const logP = Math.log(e.paceS);
            const acVal = e.attCarPct - meanAttCar;
            const dcVal = e.defCarPct - meanDefCar;
            for (let t = 1; t <= e.exposureLaps; t++) {
                const logT = t < 200 ? logTable[t] : Math.log(t);
                lp[row] = logP;
                ps[row] = e.paceS;
                lt[row] = logT;
                dr[row] = e.drsFrac;
                ac[row] = acVal;
                dc[row] = dcVal;
                y[row] = e.passed === 1 && t === e.exposureLaps ? 1 : 0;
                z[row] = fit.b0 + fit.bLogT * logT;
                row++;
            }
        }

        const n = totalRows;
        const solveCatStep = (cat: IndexedCat, lam: number, damp: number) => {
            const m = cat.keys.length;
            cat.g.fill(0);
            cat.h.fill(0);
            cat.wSum.fill(0);

            for (let i = 0; i < n; i++) {
                const p = sigmoid(z[i]);
                const id = cat.ids[i];
                cat.g[id] += y[i] - p;
                cat.h[id] += Math.max(1e-6, p * (1 - p));
                cat.wSum[id] += 1;
            }

            const deltas = new Float64Array(m);
            let weightedSum = 0;
            let totalW = 0;
            for (let k = 0; k < m; k++) {
                const cur = cat.eff[k];
                const step = damp * Math.max(-1.5, Math.min(1.5, (cat.g[k] - lam * cur) / (cat.h[k] + lam)));
                const nextVal = cur + step;
                cat.eff[k] = nextVal;
                deltas[k] = step;
                weightedSum += nextVal * cat.wSum[k];
                totalW += cat.wSum[k];
            }

            if (m > 1 && totalW > 0) {
                const mean = weightedSum / totalW;
                for (let k = 0; k < m; k++) {
                    cat.eff[k] -= mean;
                    deltas[k] -= mean;
                }
                fit.b0 += mean;
                for (let i = 0; i < n; i++) z[i] += deltas[cat.ids[i]] + mean;
            } else {
                for (let i = 0; i < n; i++) z[i] += deltas[cat.ids[i]];
            }
        };

        for (let it = 0; it < iters; it++) {
            let g0 = 0, h0 = 1e-6;
            let gLP = -0.1 * fit.bLogPace, hLP = 0.1;
            let gP = -0.1 * fit.bPace, hP = 0.1;
            let gLT = -0.1 * fit.bLogT, hLT = 0.1;
            let gD = -0.1 * fit.bDrs, hD = 0.1;
            let gAC = -0.5 * fit.bAttCar, hAC = 0.5;
            let gDC = -0.5 * fit.bDefCar, hDC = 0.5;

            for (let i = 0; i < n; i++) {
                const p = sigmoid(z[i]);
                const r = y[i] - p;
                const w = Math.max(1e-6, p * (1 - p));
                const lpi = lp[i];
                const psi = ps[i];
                const lti = lt[i];
                const dri = dr[i];

                g0 += r; h0 += w;
                gLP += r * lpi; hLP += w * lpi * lpi;
                gP += r * psi; hP += w * psi * psi;
                gLT += r * lti; hLT += w * lti * lti;
                if (dri !== 0) {
                    gD += r * dri;
                    hD += w * dri * dri;
                }
                if (usePaceTier) {
                    const aci = ac[i];
                    const dci = dc[i];
                    gAC += r * aci; hAC += w * aci * aci;
                    gDC += r * dci; hDC += w * dci * dci;
                }
            }

            const dampC = 0.6;
            const s0 = dampC * Math.max(-1.5, Math.min(1.5, g0 / h0));
            const sLP = dampC * Math.max(-1.5, Math.min(1.5, gLP / hLP));
            const sP = dampC * Math.max(-1.5, Math.min(1.5, gP / hP));
            const sLT = dampC * Math.max(-1.5, Math.min(1.5, gLT / hLT));
            const sD = dampC * Math.max(-1.5, Math.min(1.5, gD / hD));
            const sAC = usePaceTier ? dampC * Math.max(-1.5, Math.min(1.5, gAC / hAC)) : 0;
            const sDC = usePaceTier ? dampC * Math.max(-1.5, Math.min(1.5, gDC / hDC)) : 0;

            fit.b0 += s0;
            fit.bLogPace += sLP;
            fit.bPace += sP;
            fit.bLogT += sLT;
            fit.bDrs += sD;
            fit.bAttCar += sAC;
            fit.bDefCar += sDC;

            if (usePaceTier) {
                for (let i = 0; i < n; i++) {
                    z[i] += s0 + sLP * lp[i] + sP * ps[i] + sLT * lt[i] + sD * dr[i] + sAC * ac[i] + sDC * dc[i];
                }
            } else {
                for (let i = 0; i < n; i++) {
                    z[i] += s0 + sLP * lp[i] + sP * ps[i] + sLT * lt[i] + sD * dr[i];
                }
            }

            solveCatStep(cEra, 1.5, 0.9);
            solveCatStep(cYear, 16.0, 0.9);
            solveCatStep(cCirc, 7.0, 0.9);
            if (cAttT && cDefT) {
                solveCatStep(cAttT, 38.0, 0.85);
                solveCatStep(cDefT, 38.0, 0.85);
            }
            if (cAtt && cDef) {
                solveCatStep(cAtt, 32.0, 0.9);
                solveCatStep(cDef, 32.0, 0.9);
            }
        }

        const copyOut = (cat: IndexedCat | null, out: Record<string, number>) => {
            if (!cat) return;
            for (let k = 0; k < cat.keys.length; k++) out[cat.keys[k]] = cat.eff[k];
        };
        copyOut(cEra, fit.eraEff);
        copyOut(cCirc, fit.circEff);
        copyOut(cAtt, fit.attEff);
        copyOut(cDef, fit.defEff);
        copyOut(cAttT, fit.attTeamEff);
        copyOut(cDefT, fit.defTeamEff);
        for (let k = 0; k < cYear.keys.length; k++) {
            fit.yearEff[parseInt(cYear.keys[k], 10)] = cYear.eff[k];
        }
        return fit;
    }

    interface ScenarioQuery {
        paceS: number;
        drsTrain: number;
        year?: number | null; // null/undefined = window baseline (0)
        circuitId?: string | null; // null/'AVG' = baseline (0)
        attackerId?: string | null;
        defenderId?: string | null;
    }

    interface SurvivalPrediction {
        expectedGeom: number;   // 1 / p under constant hazard
        medianDecay: number;    // interpolated median laps under decay model (capped at MEDIAN_MAX_LAPS)
        medianReached: boolean; // false if S(MEDIAN_MAX_LAPS) > 0.5
        stintExpected: number;  // sum_{t=0}^{STINT_HORIZON_LAPS-1} S(t)
        prob1: number;          // 1 - S(1) (%)
        prob5: number;          // 1 - S(5) (%)
    }

    function baseLogit(fit: HazardFit, q: ScenarioQuery): number {
        let z = fit.b0 + fit.bLogPace * Math.log(q.paceS) + fit.bPace * q.paceS + fit.bDrs * q.drsTrain;
        if (q.year != null) {
            const era = getEraKey(q.year);
            z += (fit.eraEff[era] || 0) + (fit.yearEff[q.year] || 0);
        }
        if (q.circuitId && q.circuitId !== 'AVG') {
            z += fit.circEff[q.circuitId] || 0;
        }
        if (q.attackerId && q.attackerId !== 'AVG') {
            z += fit.attEff[q.attackerId] || 0;
        }
        if (q.defenderId && q.defenderId !== 'AVG') {
            z += fit.defEff[q.defenderId] || 0;
        }
        return z;
    }

    function evaluateScenario(pair: ModelPair, q: ScenarioQuery): SurvivalPrediction {
        const pGeom = Math.max(1e-5, sigmoid(baseLogit(pair.geom, q)));
        const expectedGeom = 1 / pGeom;

        const zBaseDecay = baseLogit(pair.decay, q);
        let S = 1.0;
        let stintExpected = 0;
        let medianDecay = MEDIAN_MAX_LAPS;
        let medianReached = false;
        let prob1 = 0;
        let prob5 = 0;

        for (let t = 1; t <= MEDIAN_MAX_LAPS; t++) {
            if (t <= STINT_HORIZON_LAPS) stintExpected += S;
            const h = sigmoid(zBaseDecay + pair.decay.bLogT * Math.log(t));
            const Snext = S * (1 - h);
            if (!medianReached && Snext <= 0.5) {
                const frac = S > Snext ? (S - 0.5) / (S - Snext) : 0;
                medianDecay = t - 1 + frac;
                medianReached = true;
            }
            S = Snext;
            if (t === 1) prob1 = (1 - S) * 100;
            if (t === 5) prob5 = (1 - S) * 100;
        }

        return {
            expectedGeom,
            medianDecay,
            medianReached,
            stintExpected,
            prob1,
            prob5,
        };
    }

    function getMetricValue(pred: SurvivalPrediction, mode: MetricMode): number {
        switch (mode) {
            case 'expected_geom':
                return pred.expectedGeom;
            case 'median_decay':
                return pred.medianDecay;
            case 'stint_expected':
                return pred.stintExpected;
            case 'prob5_decay':
                return pred.prob5;
        }
    }

    function formatMetricValue(pred: SurvivalPrediction, mode: MetricMode): string {
        switch (mode) {
            case 'expected_geom':
                return pred.expectedGeom >= 99.5
                    ? `${Math.round(pred.expectedGeom)} laps`
                    : `${pred.expectedGeom.toFixed(1)} laps`;
            case 'median_decay':
                return !pred.medianReached
                    ? `>${MEDIAN_MAX_LAPS} laps`
                    : `${pred.medianDecay.toFixed(1)} laps`;
            case 'stint_expected':
                return `${pred.stintExpected.toFixed(1)} laps`;
            case 'prob5_decay':
                return `${pred.prob5.toFixed(1)}%`;
        }
    }

    function getMetricLabel(mode: MetricMode): string {
        switch (mode) {
            case 'expected_geom':
                return 'Expected Laps (1/p)';
            case 'median_decay':
                return 'Median Laps (Dirty-Air Decay)';
            case 'stint_expected':
                return `Stint Expected Laps (${STINT_HORIZON_LAPS}L Horizon)`;
            case 'prob5_decay':
                return 'Pass Chance Within 5 Laps (%)';
        }
    }

    // --- UI State ---
    let statePaceX = parseFloat(localStorage.getItem(STORAGE_KEYS.paceX) || '0.70');
    if (isNaN(statePaceX) || statePaceX < 0.15 || statePaceX > 2.5) statePaceX = 0.70;

    let stateYearStart = parseInt(localStorage.getItem(STORAGE_KEYS.yearStart) || '2011', 10);
    let stateYearEnd = parseInt(localStorage.getItem(STORAGE_KEYS.yearEnd) || String(DATA_MAX_YEAR), 10);
    if (isNaN(stateYearStart) || stateYearStart < DATA_MIN_YEAR) stateYearStart = 2011;
    if (isNaN(stateYearEnd) || stateYearEnd > DATA_MAX_YEAR) stateYearEnd = DATA_MAX_YEAR;
    if (stateYearStart > stateYearEnd) stateYearStart = stateYearEnd;

    let stateMetric: MetricMode = (localStorage.getItem(STORAGE_KEYS.metric) as MetricMode) || 'expected_geom';
    if (!['expected_geom', 'median_decay', 'stint_expected', 'prob5_decay'].includes(stateMetric)) {
        stateMetric = 'expected_geom';
    }

    const rawSavedCar = localStorage.getItem(STORAGE_KEYS.carAdjust);
    let stateCarAdjust: CarAdjustMode = 'both';
    if (rawSavedCar === 'none' || rawSavedCar === 'false') stateCarAdjust = 'none';
    else if (rawSavedCar === 'pace_tier') stateCarAdjust = 'pace_tier';
    else if (rawSavedCar === 'team_year' || rawSavedCar === 'true') stateCarAdjust = 'team_year';
    else if (rawSavedCar === 'both') stateCarAdjust = 'both';
    let stateDrsTrain = localStorage.getItem(STORAGE_KEYS.drsTrain) === 'true';
    let stateIncludeSprints = localStorage.getItem(STORAGE_KEYS.sprints) !== 'false';

    let stateMinBattles = parseInt(localStorage.getItem(STORAGE_KEYS.minBattles) || '25', 10);
    if (isNaN(stateMinBattles) || stateMinBattles < 1) stateMinBattles = 25;

    let stateDriverRole: DriverRoleMode =
        localStorage.getItem(STORAGE_KEYS.driverRole) === 'defender' ? 'defender' : 'attacker';

    // Default Scenario Explorer to Lewis Hamilton (id '795' if present), Spa ('5'), 2026!
    const defaultHamId = overtakeDriversData['795']
        ? '795'
        : Object.keys(overtakeDriversData).find(id => overtakeDriversData[id].name === 'Lewis Hamilton') || 'AVG';
    const defaultSpaId = overtakeCircuitsData['5'] ? '5' : 'AVG';

    let scenAttackerId = localStorage.getItem(STORAGE_KEYS.scenAttacker) || defaultHamId;
    let scenDefenderId = localStorage.getItem(STORAGE_KEYS.scenDefender) || 'AVG';
    let scenCircuitId = localStorage.getItem(STORAGE_KEYS.scenCircuit) || defaultSpaId;
    let scenYearStr = localStorage.getItem(STORAGE_KEYS.scenYear) || String(DATA_MAX_YEAR);

    // Cached model fits
    let globalYearModels: ModelPair | null = null;
    let globalAllEpisodes: FilteredEpisode[] = [];
    let windowModels: ModelPair | null = null;
    let windowEpisodes: FilteredEpisode[] = [];

    // Chart instances
    let paceCurveChart: any = null;
    let yearTrendChart: any = null;

    // Tooltip elements
    const paceTooltip = document.createElement('div');
    paceTooltip.className = 'u-tooltip';
    document.body.appendChild(paceTooltip);

    const yearTooltip = document.createElement('div');
    yearTooltip.className = 'u-tooltip';
    document.body.appendChild(yearTooltip);

    // Methodology expand/collapse
    const methSection = document.getElementById('ot-methodology-section');
    const methDetails = document.getElementById('ot-methodology-details');
    const methExpandBtn = document.getElementById('ot-methodology-expand-btn');
    const methCollapseBtn = document.getElementById('ot-methodology-collapse-btn');

    if (methSection && methDetails && methExpandBtn && methCollapseBtn) {
        methExpandBtn.addEventListener('click', () => {
            methSection.classList.add('expanded');
            methDetails.hidden = false;
            methExpandBtn.setAttribute('aria-expanded', 'true');
        });
        methCollapseBtn.addEventListener('click', () => {
            methSection.classList.remove('expanded');
            methDetails.hidden = true;
            methExpandBtn.setAttribute('aria-expanded', 'false');
        });
    }

    // DOM Controls
    const paceSlider = document.getElementById('ot-pace-slider') as HTMLInputElement;
    const paceInput = document.getElementById('ot-pace-input') as HTMLInputElement;
    const yearStartSelect = document.getElementById('ot-year-start') as HTMLSelectElement;
    const yearEndSelect = document.getElementById('ot-year-end') as HTMLSelectElement;
    const eraPresetsEl = document.getElementById('ot-era-presets') as HTMLElement;
    const metricToggleEl = document.getElementById('ot-metric-toggle') as HTMLElement;
    const carAdjustToggleEl = document.getElementById('ot-car-adjust-toggle') as HTMLElement;
    const drsTrainCb = document.getElementById('ot-toggle-drs-train') as HTMLInputElement;
    const sprintsCb = document.getElementById('ot-toggle-sprints') as HTMLInputElement;
    const minBattlesSlider = document.getElementById('ot-min-battles-slider') as HTMLInputElement;
    const minBattlesInput = document.getElementById('ot-min-battles-input') as HTMLInputElement;

    const scenAttSelect = document.getElementById('ot-scen-attacker') as HTMLSelectElement;
    const scenDefSelect = document.getElementById('ot-scen-defender') as HTMLSelectElement;
    const scenCircSelect = document.getElementById('ot-scen-circuit') as HTMLSelectElement;
    const scenYearSelect = document.getElementById('ot-scen-year') as HTMLSelectElement;

    const driverRoleToggleEl = document.getElementById('ot-driver-role-toggle') as HTMLElement;

    // Populate year dropdowns
    for (let y = DATA_MIN_YEAR; y <= DATA_MAX_YEAR; y++) {
        const opt1 = document.createElement('option');
        opt1.value = String(y);
        opt1.textContent = String(y);
        yearStartSelect.appendChild(opt1);

        const opt2 = document.createElement('option');
        opt2.value = String(y);
        opt2.textContent = String(y);
        yearEndSelect.appendChild(opt2);
    }

    // Scenario Year options
    {
        const avgOpt = document.createElement('option');
        avgOpt.value = 'AVG';
        avgOpt.textContent = 'Selected Window Avg';
        scenYearSelect.appendChild(avgOpt);
        for (let y = DATA_MAX_YEAR; y >= DATA_MIN_YEAR; y--) {
            const opt = document.createElement('option');
            opt.value = String(y);
            opt.textContent = String(y);
            scenYearSelect.appendChild(opt);
        }
    }

    // Scenario Circuit options
    {
        const avgOpt = document.createElement('option');
        avgOpt.value = 'AVG';
        avgOpt.textContent = 'Calendar Average Track';
        scenCircSelect.appendChild(avgOpt);

        const sortedCircs = Object.values(overtakeCircuitsData).sort((a, b) => compareNames(a.name, b.name));
        for (const c of sortedCircs) {
            const opt = document.createElement('option');
            opt.value = c.circuitId;
            opt.textContent = `${c.name} (${c.countryOrGp})`;
            scenCircSelect.appendChild(opt);
        }
    }

    function populateScenarioDrivers() {
        // Count episodes per driver inside current window so active drivers appear clearly
        const attCounts: Record<string, number> = {};
        const defCounts: Record<string, number> = {};
        for (const e of windowEpisodes) {
            attCounts[e.attackerId] = (attCounts[e.attackerId] || 0) + 1;
            defCounts[e.defenderId] = (defCounts[e.defenderId] || 0) + 1;
        }

        const allDrvs = Object.values(overtakeDriversData)
            .filter(d => (attCounts[d.driverId] || 0) + (defCounts[d.driverId] || 0) > 0 || d.driverId === scenAttackerId || d.driverId === scenDefenderId)
            .sort((a, b) => {
                const inWinA = (attCounts[a.driverId] || 0) + (defCounts[a.driverId] || 0) > 0 ? 1 : 0;
                const inWinB = (attCounts[b.driverId] || 0) + (defCounts[b.driverId] || 0) > 0 ? 1 : 0;
                if (inWinA !== inWinB) return inWinB - inWinA;
                return compareNames(a.name, b.name);
            });

        scenAttSelect.innerHTML = '';
        const avgAtt = document.createElement('option');
        avgAtt.value = 'AVG';
        avgAtt.textContent = 'Grid Average Attacker';
        scenAttSelect.appendChild(avgAtt);

        scenDefSelect.innerHTML = '';
        const avgDef = document.createElement('option');
        avgDef.value = 'AVG';
        avgDef.textContent = 'Average Defender';
        scenDefSelect.appendChild(avgDef);

        for (const d of allDrvs) {
            const ac = attCounts[d.driverId] || 0;
            const dc = defCounts[d.driverId] || 0;

            const o1 = document.createElement('option');
            o1.value = d.driverId;
            o1.textContent = ac > 0 ? `${d.name} (${ac} catches)` : `${d.name} (outside range)`;
            scenAttSelect.appendChild(o1);

            const o2 = document.createElement('option');
            o2.value = d.driverId;
            o2.textContent = dc > 0 ? `${d.name} (${dc} defences)` : `${d.name} (outside range)`;
            scenDefSelect.appendChild(o2);
        }

        if (!overtakeDriversData[scenAttackerId] && scenAttackerId !== 'AVG') scenAttackerId = 'AVG';
        if (!overtakeDriversData[scenDefenderId] && scenDefenderId !== 'AVG') scenDefenderId = 'AVG';
        scenAttSelect.value = scenAttackerId;
        scenDefSelect.value = scenDefenderId;
    }

    function syncEraPresetButtons() {
        const buttons = eraPresetsEl.querySelectorAll('button');
        buttons.forEach(btn => {
            const s = parseInt(btn.getAttribute('data-start') || '0', 10);
            const e = parseInt(btn.getAttribute('data-end') || '0', 10);
            const active = s === stateYearStart && e === stateYearEnd;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-checked', active ? 'true' : 'false');
        });
    }

    function syncControlsFromState() {
        paceSlider.value = statePaceX.toFixed(2);
        paceInput.value = statePaceX.toFixed(2);
        yearStartSelect.value = String(stateYearStart);
        yearEndSelect.value = String(stateYearEnd);
        syncEraPresetButtons();

        metricToggleEl.querySelectorAll('button').forEach(btn => {
            const active = btn.getAttribute('data-metric') === stateMetric;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-checked', active ? 'true' : 'false');
        });

        driverRoleToggleEl.querySelectorAll('button').forEach(btn => {
            const active = btn.getAttribute('data-role') === stateDriverRole;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-checked', active ? 'true' : 'false');
        });

        carAdjustToggleEl.querySelectorAll('button').forEach(btn => {
            const active = btn.getAttribute('data-car') === stateCarAdjust;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-checked', active ? 'true' : 'false');
        });
        drsTrainCb.checked = stateDrsTrain;
        sprintsCb.checked = stateIncludeSprints;
        minBattlesSlider.value = String(stateMinBattles);
        minBattlesInput.value = String(stateMinBattles);

        if (!overtakeCircuitsData[scenCircuitId] && scenCircuitId !== 'AVG') scenCircuitId = 'AVG';
        scenCircSelect.value = scenCircuitId;
        scenYearSelect.value = scenYearStr;
    }

    function refitGlobalYearModels() {
        globalAllEpisodes = filterEpisodes(DATA_MIN_YEAR, DATA_MAX_YEAR, stateIncludeSprints);
        globalYearModels = {
            geom: fitConstantHazard(globalAllEpisodes, { fitDrivers: false, carAdjustMode: 'none' }),
            decay: fitDecayHazard(globalAllEpisodes, { fitDrivers: false, carAdjustMode: 'none' }),
        };
    }

    function refitWindowModels() {
        windowEpisodes = filterEpisodes(stateYearStart, stateYearEnd, stateIncludeSprints);
        windowModels = {
            geom: fitConstantHazard(windowEpisodes, { fitDrivers: true, carAdjustMode: stateCarAdjust }),
            decay: fitDecayHazard(windowEpisodes, { fitDrivers: true, carAdjustMode: stateCarAdjust }),
        };
        populateScenarioDrivers();
    }

    // Helper: pick whichever model holds the requested year/driver effects
    function predictForScenario(paceS: number, custom?: Partial<ScenarioQuery>): SurvivalPrediction {
        const drsVal = stateDrsTrain ? 1 : 0;
        const yrNum = scenYearStr === 'AVG' ? null : parseInt(scenYearStr, 10);
        const query: ScenarioQuery = {
            paceS,
            drsTrain: drsVal,
            year: yrNum,
            circuitId: scenCircuitId,
            attackerId: scenAttackerId,
            defenderId: scenDefenderId,
            ...custom,
        };

        // If a specific year outside [stateYearStart, stateYearEnd] is selected in Scenario Explorer,
        // borrow the year+era offset from globalYearModels while keeping driver/circuit skill from windowModels!
        if (
            windowModels &&
            globalYearModels &&
            query.year != null &&
            (query.year < stateYearStart || query.year > stateYearEnd)
        ) {
            const era = getEraKey(query.year);
            const gShiftGeom =
                (globalYearModels.geom.eraEff[era] || 0) + (globalYearModels.geom.yearEff[query.year] || 0);
            const gShiftDecay =
                (globalYearModels.decay.eraEff[era] || 0) + (globalYearModels.decay.yearEff[query.year] || 0);

            const patchedPair: ModelPair = {
                geom: {
                    ...windowModels.geom,
                    eraEff: { ...windowModels.geom.eraEff, [era]: gShiftGeom },
                    yearEff: { ...windowModels.geom.yearEff, [query.year]: 0 },
                },
                decay: {
                    ...windowModels.decay,
                    eraEff: { ...windowModels.decay.eraEff, [era]: gShiftDecay },
                    yearEff: { ...windowModels.decay.yearEff, [query.year]: 0 },
                },
            };
            return evaluateScenario(patchedPair, query);
        }

        return evaluateScenario(windowModels!, query);
    }

    // --- Section A: Scenario Summary & Pace-Delta Curve (uPlot) ---
    function renderScenarioAndPaceChart() {
        if (!windowModels) return;

        const predAtX = predictForScenario(statePaceX);
        const baseAtX = predictForScenario(statePaceX, {
            attackerId: 'AVG',
            defenderId: 'AVG',
            circuitId: 'AVG',
            year: null,
        });

        const attLabel =
            scenAttackerId === 'AVG'
                ? 'Grid Average Driver'
                : overtakeDriversData[scenAttackerId]?.name || scenAttackerId;
        const defLabel =
            scenDefenderId === 'AVG'
                ? 'an average defender'
                : overtakeDriversData[scenDefenderId]?.name || scenDefenderId;
        const circLabel =
            scenCircuitId === 'AVG'
                ? 'an average circuit'
                : overtakeCircuitsData[scenCircuitId]?.name || scenCircuitId;
        const yrLabel =
            scenYearStr === 'AVG' ? `${stateYearStart}–${stateYearEnd}` : scenYearStr;

        const headlineEl = document.getElementById('ot-scenario-headline');
        if (headlineEl) {
            headlineEl.innerHTML =
                `In <strong>${yrLabel}</strong> at <strong>${circLabel}</strong>, ` +
                `<strong>${attLabel}</strong> catching <strong>${defLabel}</strong> with a ` +
                `<strong>+${statePaceX.toFixed(2)} s/lap</strong> pace advantage needs ` +
                `<strong class="ot-highlight-val">${formatMetricValue(predAtX, 'expected_geom')}</strong> on average ` +
                `(median <strong>${formatMetricValue(predAtX, 'median_decay')}</strong> · ` +
                `<strong>${predAtX.prob5.toFixed(0)}%</strong> pass chance within 5 laps).`;
        }

        const setText = (id: string, val: string) => {
            const el = document.getElementById(id);
            if (el) el.textContent = val;
        };
        setText('ot-kpi-geom', formatMetricValue(predAtX, 'expected_geom'));
        setText('ot-kpi-median', formatMetricValue(predAtX, 'median_decay'));
        setText('ot-kpi-prob1', `${predAtX.prob1.toFixed(1)}%`);
        setText('ot-kpi-prob5', `${predAtX.prob5.toFixed(1)}%`);
        setText('ot-kpi-baseline', `Baseline grid/track avg: ${formatMetricValue(baseAtX, stateMetric)}`);

        // Build Pace Curve points (0.15 .. 2.50 s/lap)
        const xVals: number[] = [];
        const yScen: number[] = [];
        const yBase: number[] = [];
        const yCap = stateMetric === 'prob5_decay' ? 100 : 35;

        for (let p = 0.15; p <= 2.501; p += 0.05) {
            const px = Number(p.toFixed(2));
            xVals.push(px);
            const sp = predictForScenario(px);
            const bp = predictForScenario(px, {
                attackerId: 'AVG',
                defenderId: 'AVG',
                circuitId: 'AVG',
                year: null,
            });
            yScen.push(Math.min(yCap, getMetricValue(sp, stateMetric)));
            yBase.push(Math.min(yCap, getMetricValue(bp, stateMetric)));
        }

        // Raw overlaid battle points for context:
        // Filter episodes in [stateYearStart, stateYearEnd] matching selected attacker (if not AVG) and/or circuit (if not AVG)
        const rawPoints = windowEpisodes.filter(e => {
            if (e.paceS < 0.15 || e.paceS > 2.5) return false;
            if (scenAttackerId !== 'AVG' && e.attackerId !== scenAttackerId) return false;
            if (scenDefenderId !== 'AVG' && e.defenderId !== scenDefenderId) return false;
            if (scenCircuitId !== 'AVG' && scenAttackerId === 'AVG' && e.circuitId !== scenCircuitId) return false;
            // If BOTH attacker and circuit are specific, highlight circuit matches brightly, or show all attacker episodes in window if <5 at that track
            return true;
        });

        const specificTrackAndAttacker = scenAttackerId !== 'AVG' && scenCircuitId !== 'AVG';

        const container = document.getElementById('ot-pace-chart-container') as HTMLElement;
        if (!container) return;
        container.innerHTML = '';

        const width = Math.max(360, container.clientWidth || 860);
        const height = 360;

        interface ScreenPt {
            cx: number;
            cy: number;
            ep: FilteredEpisode;
            exactTrackMatch: boolean;
        }
        let drawnPts: ScreenPt[] = [];

        const paceOverlayPlugin = {
            hooks: {
                draw: [
                    (u: any) => {
                        const ctx: CanvasRenderingContext2D = u.ctx;
                        const { left, top, width: plotW, height: plotH } = u.bbox;
                        ctx.save();
                        ctx.beginPath();
                        ctx.rect(left, top, plotW, plotH);
                        ctx.clip();

                        // Vertical marker at statePaceX
                        const xTargetPx = u.valToPos(statePaceX, 'x', true);
                        ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
                        ctx.lineWidth = 1.8 * devicePixelRatio;
                        ctx.setLineDash([5 * devicePixelRatio, 4 * devicePixelRatio]);
                        ctx.beginPath();
                        ctx.moveTo(xTargetPx, top);
                        ctx.lineTo(xTargetPx, top + plotH);
                        ctx.stroke();
                        ctx.setLineDash([]);

                        ctx.fillStyle = '#fbbf24';
                        ctx.font = `600 ${11 * devicePixelRatio}px Inter, sans-serif`;
                        ctx.textAlign = xTargetPx > left + plotW * 0.8 ? 'right' : 'left';
                        const labelOffset = xTargetPx > left + plotW * 0.8 ? -6 * devicePixelRatio : 6 * devicePixelRatio;
                        ctx.fillText(`X = +${statePaceX.toFixed(2)}s/lap`, xTargetPx + labelOffset, top + 16 * devicePixelRatio);

                        // Draw raw episode scatter points when a driver or circuit is selected (and not 8,000 points at once)
                        drawnPts = [];
                        if (stateMetric !== 'prob5_decay' && (scenAttackerId !== 'AVG' || scenCircuitId !== 'AVG' || scenDefenderId !== 'AVG')) {
                            const maxPts = 280;
                            const step = rawPoints.length > maxPts ? Math.ceil(rawPoints.length / maxPts) : 1;
                            for (let i = 0; i < rawPoints.length; i += step) {
                                const ep = rawPoints[i];
                                const rawLaps = ep.outcomeCode === 2 ? 0.5 : Math.min(yCap, Math.max(0.5, ep.exposureLaps));
                                const px = u.valToPos(ep.paceS, 'x', true);
                                const py = u.valToPos(rawLaps, 'y', true);
                                const exactMatch = !specificTrackAndAttacker || ep.circuitId === scenCircuitId;
                                const alpha = exactMatch ? 0.88 : 0.26;
                                const r = (exactMatch ? 4.8 : 3.3) * devicePixelRatio;

                                drawnPts.push({
                                    cx: px / devicePixelRatio,
                                    cy: py / devicePixelRatio,
                                    ep,
                                    exactTrackMatch: exactMatch,
                                });

                                if (ep.passed === 1) {
                                    ctx.fillStyle = `rgba(52, 211, 153, ${alpha})`;
                                    ctx.strokeStyle = `rgba(15, 23, 42, ${alpha})`;
                                    ctx.lineWidth = 1.2 * devicePixelRatio;
                                    ctx.beginPath();
                                    ctx.arc(px, py, r, 0, Math.PI * 2);
                                    ctx.fill();
                                    ctx.stroke();
                                } else {
                                    // Upward triangle for right-censored ("at least T laps")
                                    ctx.fillStyle = `rgba(251, 146, 60, ${alpha})`;
                                    ctx.strokeStyle = `rgba(15, 23, 42, ${alpha})`;
                                    ctx.lineWidth = 1.1 * devicePixelRatio;
                                    ctx.beginPath();
                                    ctx.moveTo(px, py - r * 1.15);
                                    ctx.lineTo(px - r, py + r * 0.85);
                                    ctx.lineTo(px + r, py + r * 0.85);
                                    ctx.closePath();
                                    ctx.fill();
                                    ctx.stroke();
                                }
                            }
                        }

                        ctx.restore();
                    },
                ],
                setCursor: [
                    (u: any) => {
                        const { left, top, idx } = u.cursor;
                        if (left === undefined || left < 0 || idx === null || idx === undefined) {
                            paceTooltip.style.display = 'none';
                            return;
                        }

                        const rect = u.over.getBoundingClientRect();
                        const absLeft = u.bbox.left / devicePixelRatio - u.over.offsetLeft;
                        const absTop = u.bbox.top / devicePixelRatio - u.over.offsetTop;

                        // Check if cursor is within 12px of a drawn raw battle point
                        let nearestPt: ScreenPt | null = null;
                        let bestDist = 13;
                        for (const pt of drawnPts) {
                            const dx = pt.cx - u.bbox.left / devicePixelRatio - left;
                            const dy = pt.cy - u.bbox.top / devicePixelRatio - top;
                            const d = Math.sqrt(dx * dx + dy * dy);
                            if (d < bestDist) {
                                bestDist = d;
                                nearestPt = pt;
                            }
                        }

                        if (nearestPt) {
                            const ep = nearestPt.ep;
                            const race = overtakeRacesData[ep.roundId];
                            const att = overtakeDriversData[ep.attackerId]?.name || ep.attackerId;
                            const def = overtakeDriversData[ep.defenderId]?.name || ep.defenderId;
                            const outcomeLabel =
                                ep.outcomeCode === 2
                                    ? 'Instant same-lap pass (<1 lap)'
                                    : ep.passed === 1
                                      ? `Completed overtake (${ep.exposureLaps} ${ep.exposureLaps === 1 ? 'lap' : 'laps'})`
                                      : ep.outcomeCode === 3
                                        ? `Dropped >3s back after ${ep.exposureLaps} laps (censored)`
                                        : `Interrupted after ${ep.exposureLaps} laps (right-censored: >${ep.exposureLaps}L)`;
                            paceTooltip.innerHTML = `
                                <div class="u-tooltip-title">${ep.year} ${race ? race.name : ep.circuitId}${ep.isSprint ? ' (Sprint)' : ''} · Lap ${ep.catchLap}</div>
                                <div class="u-tooltip-row"><span>Battle (P${ep.posBattle}):</span><span class="u-tooltip-value">${att} vs ${def}</span></div>
                                <div class="u-tooltip-row"><span>Closing Pace Δ:</span><span class="u-tooltip-value">+${ep.paceS.toFixed(2)} s/lap</span></div>
                                <div class="u-tooltip-row"><span>Outcome:</span><span class="u-tooltip-value">${outcomeLabel}</span></div>
                            `;
                        } else {
                            const px = xVals[idx];
                            const sp = predictForScenario(px);
                            const bp = predictForScenario(px, {
                                attackerId: 'AVG',
                                defenderId: 'AVG',
                                circuitId: 'AVG',
                                year: null,
                            });
                            paceTooltip.innerHTML = `
                                <div class="u-tooltip-title">Pace Advantage: +${px.toFixed(2)} s/lap</div>
                                <div class="u-tooltip-row"><span>Selected Scenario:</span><span class="u-tooltip-value" style="color:#60a5fa">${formatMetricValue(sp, stateMetric)}</span></div>
                                <div class="u-tooltip-row"><span>Baseline Grid/Track:</span><span class="u-tooltip-value" style="color:#94a3b8">${formatMetricValue(bp, stateMetric)}</span></div>
                                <div class="u-tooltip-row u-tooltip-teammate"><span>Expected (1/p) / Median:</span><span>${formatMetricValue(sp, 'expected_geom')} / ${formatMetricValue(sp, 'median_decay')}</span></div>
                                <div class="u-tooltip-row u-tooltip-teammate"><span>Pass within 1L / 5L:</span><span>${sp.prob1.toFixed(0)}% / ${sp.prob5.toFixed(0)}%</span></div>
                            `;
                        }

                        paceTooltip.style.display = 'block';
                        const pageX = rect.left + window.scrollX + left + absLeft;
                        const pageY = rect.top + window.scrollY + top + absTop;
                        paceTooltip.style.left = `${Math.min(window.innerWidth - 290, pageX + 16)}px`;
                        paceTooltip.style.top = `${Math.max(12, pageY - 24)}px`;
                    },
                ],
            },
        };

        const opts: any = {
            width,
            height,
            scales: {
                x: { time: false, min: 0.15, max: 2.5 },
                y: {
                    min: 0,
                    max:
                        stateMetric === 'prob5_decay'
                            ? 100
                            : Math.min(yCap, Math.max(8, Math.ceil(Math.max(yScen[1], yBase[1]) * 1.08))),
                },
            },
            axes: [
                {
                    stroke: '#94a3b8',
                    grid: { stroke: 'rgba(148, 163, 184, 0.12)' },
                    label: 'Pre-Catch Pace Advantage (seconds / lap)',
                    labelFont: '600 12px Inter, sans-serif',
                    values: (_u: any, vals: number[]) => vals.map(v => `+${v.toFixed(1)}s`),
                },
                {
                    stroke: '#94a3b8',
                    grid: { stroke: 'rgba(148, 163, 184, 0.12)' },
                    label: getMetricLabel(stateMetric),
                    labelFont: '600 12px Inter, sans-serif',
                    values: (_u: any, vals: number[]) =>
                        vals.map(v => (stateMetric === 'prob5_decay' ? `${v.toFixed(0)}%` : `${v.toFixed(0)}L`)),
                },
            ],
            legend: { show: true },
            series: [
                { label: 'Pace Δ' },
                {
                    label: `${attLabel} @ ${circLabel}`,
                    stroke: '#60a5fa',
                    width: 2.8,
                    fill: 'rgba(96, 165, 250, 0.10)',
                },
                {
                    label: 'Baseline Grid & Track Avg',
                    stroke: '#94a3b8',
                    width: 1.8,
                    dash: [6, 4],
                },
            ],
            plugins: [paceOverlayPlugin],
        };

        paceCurveChart = new uPlot(opts, [xVals, yScen, yBase], container);
    }

    // --- Section B: Trend 1 — Expected Laps at +X s/lap by Year (1996..2026) ---
    function renderYearTrendChart() {
        if (!globalYearModels) return;

        const years: number[] = [];
        const yCalendarAvg: number[] = [];
        const ySelectedTrack: number[] = [];
        const rawByYear: Record<number, { catches: number; passes: number; expLaps: number }> = {};

        for (const ep of globalAllEpisodes) {
            if (!rawByYear[ep.year]) rawByYear[ep.year] = { catches: 0, passes: 0, expLaps: 0 };
            rawByYear[ep.year].catches++;
            rawByYear[ep.year].passes += ep.passed;
            rawByYear[ep.year].expLaps += ep.exposureLaps;
        }

        const yCap = stateMetric === 'prob5_decay' ? 100 : 35;
        const drsVal = stateDrsTrain ? 1 : 0;
        const hasSpecificTrack = scenCircuitId !== 'AVG' && Boolean(overtakeCircuitsData[scenCircuitId]);

        for (let y = DATA_MIN_YEAR; y <= DATA_MAX_YEAR; y++) {
            years.push(y);
            const predAvg = evaluateScenario(globalYearModels, {
                paceS: statePaceX,
                drsTrain: drsVal,
                year: y,
                circuitId: 'AVG',
            });
            yCalendarAvg.push(Math.min(yCap, getMetricValue(predAvg, stateMetric)));

            if (hasSpecificTrack) {
                const predTrk = evaluateScenario(globalYearModels, {
                    paceS: statePaceX,
                    drsTrain: drsVal,
                    year: y,
                    circuitId: scenCircuitId,
                });
                ySelectedTrack.push(Math.min(yCap, getMetricValue(predTrk, stateMetric)));
            }
        }

        const badgeEl = document.getElementById('ot-year-trend-badge');
        if (badgeEl) {
            badgeEl.textContent = `Pace Advantage +${statePaceX.toFixed(2)} s/lap · Shaded = ${stateYearStart}–${stateYearEnd} Track/Driver Window`;
        }

        const container = document.getElementById('ot-year-chart-container') as HTMLElement;
        if (!container) return;
        container.innerHTML = '';

        const width = Math.max(360, container.clientWidth || 860);
        const height = 340;

        const ruleMarkers: [number, string][] = [
            [2011, '2011 DRS'],
            [2017, '2017 Wide Aero'],
            [2022, '2022 Ground Effect'],
            [2026, '2026 Active Aero'],
        ];

        const yearOverlayPlugin = {
            hooks: {
                draw: [
                    (u: any) => {
                        const ctx: CanvasRenderingContext2D = u.ctx;
                        const { left, top, width: plotW, height: plotH } = u.bbox;
                        ctx.save();
                        ctx.beginPath();
                        ctx.rect(left, top, plotW, plotH);
                        ctx.clip();

                        // Shade selected [stateYearStart, stateYearEnd] window
                        const x0 = u.valToPos(stateYearStart - 0.45, 'x', true);
                        const x1 = u.valToPos(stateYearEnd + 0.45, 'x', true);
                        ctx.fillStyle = 'rgba(59, 130, 246, 0.08)';
                        ctx.fillRect(x0, top, x1 - x0, plotH);

                        // Regulation markers
                        ctx.font = `600 ${10 * devicePixelRatio}px Inter, sans-serif`;
                        ctx.textAlign = 'left';
                        for (const [ry, rlabel] of ruleMarkers) {
                            if (ry < DATA_MIN_YEAR || ry > DATA_MAX_YEAR) continue;
                            const rx = u.valToPos(ry, 'x', true);
                            ctx.strokeStyle = 'rgba(192, 132, 252, 0.40)';
                            ctx.lineWidth = 1.2 * devicePixelRatio;
                            ctx.setLineDash([4 * devicePixelRatio, 4 * devicePixelRatio]);
                            ctx.beginPath();
                            ctx.moveTo(rx, top);
                            ctx.lineTo(rx, top + plotH);
                            ctx.stroke();
                            ctx.setLineDash([]);
                            ctx.fillStyle = 'rgba(216, 180, 254, 0.85)';
                            ctx.fillText(rlabel, rx + 4 * devicePixelRatio, top + 14 * devicePixelRatio);
                        }
                        ctx.restore();
                    },
                ],
                setCursor: [
                    (u: any) => {
                        const { left, top, idx } = u.cursor;
                        if (left === undefined || left < 0 || idx === null || idx === undefined) {
                            yearTooltip.style.display = 'none';
                            return;
                        }
                        const yr = years[idx];
                        const predAvg = evaluateScenario(globalYearModels!, {
                            paceS: statePaceX,
                            drsTrain: drsVal,
                            year: yr,
                            circuitId: 'AVG',
                        });
                        const raw = rawByYear[yr] || { catches: 0, passes: 0, expLaps: 0 };
                        const rawELaps = raw.passes > 0 ? `${(raw.expLaps / raw.passes).toFixed(1)} laps` : 'N/A';

                        let extraTrackHtml = '';
                        if (hasSpecificTrack) {
                            const predTrk = evaluateScenario(globalYearModels!, {
                                paceS: statePaceX,
                                drsTrain: drsVal,
                                year: yr,
                                circuitId: scenCircuitId,
                            });
                            const cname = overtakeCircuitsData[scenCircuitId]?.name || scenCircuitId;
                            extraTrackHtml = `<div class="u-tooltip-row"><span>${cname}:</span><span class="u-tooltip-value" style="color:#c084fc">${formatMetricValue(predTrk, stateMetric)}</span></div>`;
                        }

                        yearTooltip.innerHTML = `
                            <div class="u-tooltip-title">${yr} Season (@ +${statePaceX.toFixed(2)} s/lap)</div>
                            <div class="u-tooltip-row"><span>Track-Normalized Model:</span><span class="u-tooltip-value" style="color:#60a5fa">${formatMetricValue(predAvg, stateMetric)}</span></div>
                            ${extraTrackHtml}
                            <div class="u-tooltip-row u-tooltip-teammate"><span>Expected (1/p) / Median:</span><span>${formatMetricValue(predAvg, 'expected_geom')} / ${formatMetricValue(predAvg, 'median_decay')}</span></div>
                            <div class="u-tooltip-row u-tooltip-teammate"><span>Observed Battles (${yr}):</span><span>${raw.passes} passes / ${raw.catches} catches</span></div>
                            <div class="u-tooltip-row u-tooltip-teammate"><span>Raw Exposure / Pass:</span><span>${rawELaps} (${raw.expLaps}L)</span></div>
                        `;

                        const rect = u.over.getBoundingClientRect();
                        yearTooltip.style.display = 'block';
                        const pageX = rect.left + window.scrollX + left;
                        const pageY = rect.top + window.scrollY + top;
                        yearTooltip.style.left = `${Math.min(window.innerWidth - 290, pageX + 16)}px`;
                        yearTooltip.style.top = `${Math.max(12, pageY - 24)}px`;
                    },
                ],
            },
        };

        const seriesList: any[] = [
            { label: 'Year' },
            {
                label: 'Calendar-Normalized Track Avg',
                stroke: '#60a5fa',
                width: 2.6,
                points: { show: true, size: 5, fill: '#60a5fa' },
                fill: 'rgba(96, 165, 250, 0.08)',
            },
        ];
        const alignedData: number[][] = [years, yCalendarAvg];

        if (hasSpecificTrack) {
            const cname = overtakeCircuitsData[scenCircuitId]?.name || scenCircuitId;
            seriesList.push({
                label: `${cname} (@ +${statePaceX.toFixed(2)}s)`,
                stroke: '#c084fc',
                width: 2.2,
                dash: [5, 3],
                points: { show: true, size: 4, fill: '#c084fc' },
            });
            alignedData.push(ySelectedTrack);
        }

        const maxVal = Math.max(...yCalendarAvg, ...(hasSpecificTrack ? ySelectedTrack : [0]));
        const opts: any = {
            width,
            height,
            scales: {
                x: { time: false, min: DATA_MIN_YEAR - 0.5, max: DATA_MAX_YEAR + 0.5 },
                y: {
                    min: 0,
                    max: stateMetric === 'prob5_decay' ? 100 : Math.min(yCap, Math.max(8, Math.ceil(maxVal * 1.12))),
                },
            },
            axes: [
                {
                    stroke: '#94a3b8',
                    grid: { stroke: 'rgba(148, 163, 184, 0.12)' },
                    values: (_u: any, vals: number[]) => vals.map(v => (Number.isInteger(v) ? String(v) : '')),
                },
                {
                    stroke: '#94a3b8',
                    grid: { stroke: 'rgba(148, 163, 184, 0.12)' },
                    label: getMetricLabel(stateMetric),
                    labelFont: '600 12px Inter, sans-serif',
                    values: (_u: any, vals: number[]) =>
                        vals.map(v => (stateMetric === 'prob5_decay' ? `${v.toFixed(0)}%` : `${v.toFixed(0)}L`)),
                },
            ],
            legend: { show: true },
            series: seriesList,
            plugins: [yearOverlayPlugin],
        };

        yearTrendChart = new uPlot(opts, alignedData, container);
    }

    // --- Section C: Trend 2 — Expected Laps at +X s/lap by Track (Filtered to [stateYearStart..stateYearEnd]) ---
    function renderTrackSection() {
        if (!windowModels) return;

        const statsByCirc: Record<
            string,
            { catches: number; passes: number; expLaps: number; minY: number; maxY: number }
        > = {};
        for (const ep of windowEpisodes) {
            if (!statsByCirc[ep.circuitId]) {
                statsByCirc[ep.circuitId] = { catches: 0, passes: 0, expLaps: 0, minY: ep.year, maxY: ep.year };
            }
            const st = statsByCirc[ep.circuitId];
            st.catches++;
            st.passes += ep.passed;
            st.expLaps += ep.exposureLaps;
            if (ep.year < st.minY) st.minY = ep.year;
            if (ep.year > st.maxY) st.maxY = ep.year;
        }

        const effectiveMin = Math.min(stateMinBattles, Math.max(3, Math.floor(windowEpisodes.length / 45)));
        const drsVal = stateDrsTrain ? 1 : 0;

        const basePred = evaluateScenario(windowModels, {
            paceS: statePaceX,
            drsTrain: drsVal,
            circuitId: 'AVG',
            attackerId: 'AVG',
            defenderId: 'AVG',
            year: null,
        });
        const baseVal = getMetricValue(basePred, stateMetric);

        const rows = Object.entries(statsByCirc)
            .filter(([, st]) => st.catches >= effectiveMin)
            .map(([cid, st]) => {
                const info = overtakeCircuitsData[cid];
                const pred = evaluateScenario(windowModels!, {
                    paceS: statePaceX,
                    drsTrain: drsVal,
                    circuitId: cid,
                    attackerId: 'AVG',
                    defenderId: 'AVG',
                    year: null,
                });
                return {
                    cid,
                    name: info ? info.name : cid,
                    sub: info ? info.countryOrGp : '',
                    span: st.minY === st.maxY ? `${st.minY}` : `${st.minY}–${st.maxY}`,
                    ...st,
                    pred,
                    val: getMetricValue(pred, stateMetric),
                };
            })
            .sort((a, b) => (stateMetric === 'prob5_decay' ? b.val - a.val : a.val - b.val));

        const badgeEl = document.getElementById('ot-track-badge');
        if (badgeEl) {
            badgeEl.textContent =
                `Years ${stateYearStart}–${stateYearEnd} · Pace +${statePaceX.toFixed(2)} s/lap · ` +
                `Min ${effectiveMin} battles (${rows.length} tracks)`;
        }

        const metricHeader = document.getElementById('ot-track-metric-th');
        if (metricHeader) metricHeader.textContent = getMetricLabel(stateMetric);

        const barsEl = document.getElementById('ot-track-bars') as HTMLElement;
        const tbody = document.querySelector('#ot-track-table tbody') as HTMLElement;
        if (!barsEl || !tbody) return;

        // Sqrt compression for bar lengths so Monaco (75L) doesn't squash 3L..12L tracks into invisible slivers
        const transformBar = (v: number) => (stateMetric === 'prob5_decay' ? v : Math.sqrt(Math.min(45, Math.max(0.5, v))));
        const maxBar = rows.length > 0 ? Math.max(...rows.map(r => transformBar(r.val))) : 1;

        barsEl.innerHTML = rows
            .map((r, idx) => {
                const pct = Math.max(4, Math.min(100, (100 * transformBar(r.val)) / maxBar));
                const easierThanAvg = stateMetric === 'prob5_decay' ? r.val >= baseVal : r.val <= baseVal;
                const fillClass = easierThanAvg ? 'bar-fill-easy' : 'bar-fill-hard';
                const selectedClass = r.cid === scenCircuitId ? 'ot-bar-row-selected' : '';
                return `
                    <div class="ot-bar-row ${selectedClass}" data-cid="${r.cid}" title="Click to load ${r.name} into Scenario Calculator">
                        <div class="ot-bar-label">
                            <span class="ot-bar-rank">${idx + 1}.</span>
                            <span class="ot-bar-name">${r.name}</span>
                        </div>
                        <div class="ot-bar-track">
                            <div class="ot-bar-fill ${fillClass}" style="width: ${pct.toFixed(1)}%"></div>
                        </div>
                        <div class="ot-bar-val">${formatMetricValue(r.pred, stateMetric)}</div>
                    </div>
                `;
            })
            .join('');

        tbody.innerHTML = rows
            .map((r, idx) => {
                const rawE = r.passes > 0 ? `${(r.expLaps / r.passes).toFixed(1)}L` : `>${r.expLaps}L`;
                const passPct = ((100 * r.passes) / r.catches).toFixed(1);
                const selectedClass = r.cid === scenCircuitId ? 'ot-table-row-selected' : '';
                return `
                    <tr class="${selectedClass}" data-cid="${r.cid}" style="cursor:pointer" title="Click to select ${r.name} in Scenario Explorer">
                        <td>#${idx + 1}</td>
                        <td><strong>${r.name}</strong> <span class="ot-subtext">${r.sub} (${r.span})</span></td>
                        <td>${r.catches}</td>
                        <td>${r.passes} <span class="ot-subtext">(${passPct}%)</span></td>
                        <td>${formatMetricValue(r.pred, 'median_decay')}</td>
                        <td>${r.pred.prob5.toFixed(1)}%</td>
                        <td>${rawE}</td>
                        <td>${formatMetricValue(r.pred, stateMetric)}</td>
                    </tr>
                `;
            })
            .join('');

        const bindTrackClick = (el: Element) => {
            const cid = el.getAttribute('data-cid');
            if (!cid) return;
            scenCircuitId = cid;
            localStorage.setItem(STORAGE_KEYS.scenCircuit, scenCircuitId);
            scenCircSelect.value = scenCircuitId;
            renderAllChartsAndTables();
        };
        barsEl.querySelectorAll('.ot-bar-row').forEach(el => el.addEventListener('click', () => bindTrackClick(el)));
        tbody.querySelectorAll('tr').forEach(el => el.addEventListener('click', () => bindTrackClick(el)));
    }

    // --- Section D: Trend 3 — Expected Laps at +X s/lap by Driver (Filtered to [stateYearStart..stateYearEnd]) ---
    function renderDriverSection() {
        if (!windowModels) return;

        const isAtt = stateDriverRole === 'attacker';
        const statsByDrv: Record<
            string,
            { catches: number; passes: number; expLaps: number; minY: number; maxY: number }
        > = {};

        for (const ep of windowEpisodes) {
            const did = isAtt ? ep.attackerId : ep.defenderId;
            if (!statsByDrv[did]) {
                statsByDrv[did] = { catches: 0, passes: 0, expLaps: 0, minY: ep.year, maxY: ep.year };
            }
            const st = statsByDrv[did];
            st.catches++;
            st.passes += ep.passed;
            st.expLaps += ep.exposureLaps;
            if (ep.year < st.minY) st.minY = ep.year;
            if (ep.year > st.maxY) st.maxY = ep.year;
        }

        const effectiveMin = Math.min(stateMinBattles, Math.max(3, Math.floor(windowEpisodes.length / 40)));
        const drsVal = stateDrsTrain ? 1 : 0;

        const basePred = evaluateScenario(windowModels, {
            paceS: statePaceX,
            drsTrain: drsVal,
            circuitId: 'AVG',
            attackerId: 'AVG',
            defenderId: 'AVG',
            year: null,
        });
        const baseVal = getMetricValue(basePred, stateMetric);

        const rows = Object.entries(statsByDrv)
            .filter(([, st]) => st.catches >= effectiveMin)
            .map(([did, st]) => {
                const info = overtakeDriversData[did];
                const pred = evaluateScenario(windowModels!, {
                    paceS: statePaceX,
                    drsTrain: drsVal,
                    circuitId: 'AVG',
                    attackerId: isAtt ? did : 'AVG',
                    defenderId: isAtt ? 'AVG' : did,
                    year: null,
                });
                return {
                    did,
                    name: info ? info.name : did,
                    titles: info?.titles || 0,
                    span: st.minY === st.maxY ? `${st.minY}` : `${st.minY}–${st.maxY}`,
                    ...st,
                    pred,
                    val: getMetricValue(pred, stateMetric),
                };
            })
            .sort((a, b) => {
                if (isAtt) {
                    // Best overtaker = fewest laps (or highest 5-lap pass %)
                    return stateMetric === 'prob5_decay' ? b.val - a.val : a.val - b.val;
                } else {
                    // Best defender = MOST laps needed by opponent to pass (or lowest opponent 5-lap pass %)
                    return stateMetric === 'prob5_decay' ? a.val - b.val : b.val - a.val;
                }
            });

        const badgeEl = document.getElementById('ot-driver-badge');
        if (badgeEl) {
            const carLabelMap: Record<CarAdjustMode, string> = {
                none: 'Track-Adjusted (Driver + Car)',
                pace_tier: 'Car-Pace-Tier & Track Adjusted',
                team_year: 'Team-Year (τ) & Track Adjusted',
                both: 'Car-Pace + Team-Year (τ) Adjusted',
            };
            const carLabel = carLabelMap[stateCarAdjust];
            badgeEl.textContent =
                `Years ${stateYearStart}–${stateYearEnd} · ${carLabel} · ` +
                `Pace +${statePaceX.toFixed(2)} s/lap · Min ${effectiveMin} battles (${rows.length} drivers)`;
        }

        const subtitleEl = document.getElementById('ot-driver-subtitle');
        if (subtitleEl) {
            subtitleEl.textContent = isAtt
                ? `Ranked from fastest overtaker to slowest at +${statePaceX.toFixed(2)} s/lap against an average defender on a baseline track.`
                : `Ranked from toughest defender (most laps an attacker +${statePaceX.toFixed(2)} s/lap faster needs to get past) to easiest to pass.`;
        }

        const metricHeader = document.getElementById('ot-driver-metric-th');
        if (metricHeader) metricHeader.textContent = getMetricLabel(stateMetric);

        const actionHeader = document.getElementById('ot-driver-passes-th');
        if (actionHeader) actionHeader.textContent = isAtt ? 'Passes (%)' : 'Held Off / Passed';

        const barsEl = document.getElementById('ot-driver-bars') as HTMLElement;
        const tbody = document.querySelector('#ot-driver-table tbody') as HTMLElement;
        if (!barsEl || !tbody) return;

        // Show up to 30 drivers in visual bars (all remain in the table below)
        const barRows = rows.slice(0, 35);
        const maxBarVal = barRows.length > 0 ? Math.max(...barRows.map(r => r.val)) : 1;

        barsEl.innerHTML = barRows
            .map((r, idx) => {
                const pct = Math.max(6, Math.min(100, (100 * r.val) / maxBarVal));
                const betterThanAvg = isAtt
                    ? stateMetric === 'prob5_decay'
                        ? r.val >= baseVal
                        : r.val <= baseVal
                    : stateMetric === 'prob5_decay'
                      ? r.val <= baseVal
                      : r.val >= baseVal;
                const fillClass = betterThanAvg ? 'bar-fill-easy' : 'bar-fill-hard';
                const isSelected = isAtt ? r.did === scenAttackerId : r.did === scenDefenderId;
                const selectedClass = isSelected ? 'ot-bar-row-selected' : '';
                return `
                    <div class="ot-bar-row ${selectedClass}" data-did="${r.did}" title="Click to load ${r.name} into Scenario Calculator">
                        <div class="ot-bar-label">
                            <span class="ot-bar-rank">${idx + 1}.</span>
                            <span class="ot-bar-name">${r.name}</span>
                        </div>
                        <div class="ot-bar-track">
                            <div class="ot-bar-fill ${fillClass}" style="width: ${pct.toFixed(1)}%"></div>
                        </div>
                        <div class="ot-bar-val">${formatMetricValue(r.pred, stateMetric)}</div>
                    </div>
                `;
            })
            .join('');

        tbody.innerHTML = rows
            .map((r, idx) => {
                const delta = r.val - baseVal;
                const deltaStr =
                    stateMetric === 'prob5_decay'
                        ? `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%`
                        : `${delta >= 0 ? '+' : ''}${delta.toFixed(2)}L`;
                const heldOff = r.catches - r.passes;
                const rateCell = isAtt
                    ? `${r.passes} <span class="ot-subtext">(${((100 * r.passes) / r.catches).toFixed(1)}%)</span>`
                    : `${heldOff} held <span class="ot-subtext">/ ${r.passes} passed (${((100 * r.passes) / r.catches).toFixed(1)}%)</span>`;
                const isSelected = isAtt ? r.did === scenAttackerId : r.did === scenDefenderId;
                const selectedClass = isSelected ? 'ot-table-row-selected' : '';
                const crown = r.titles > 0 ? ` <span class="ot-title-badge" title="${r.titles}x World Champion">${r.titles}★</span>` : '';
                return `
                    <tr class="${selectedClass}" data-did="${r.did}" style="cursor:pointer" title="Click to select ${r.name} in Scenario Explorer">
                        <td>#${idx + 1}</td>
                        <td><strong>${r.name}</strong>${crown} <span class="ot-subtext">(${r.span})</span></td>
                        <td>${r.catches} <span class="ot-subtext">(${r.expLaps}L)</span></td>
                        <td>${rateCell}</td>
                        <td>${deltaStr}</td>
                        <td>${r.pred.prob5.toFixed(1)}%</td>
                        <td>${formatMetricValue(r.pred, stateMetric)}</td>
                    </tr>
                `;
            })
            .join('');

        const bindDriverClick = (el: Element) => {
            const did = el.getAttribute('data-did');
            if (!did) return;
            if (isAtt) {
                scenAttackerId = did;
                localStorage.setItem(STORAGE_KEYS.scenAttacker, scenAttackerId);
                scenAttSelect.value = scenAttackerId;
            } else {
                scenDefenderId = did;
                localStorage.setItem(STORAGE_KEYS.scenDefender, scenDefenderId);
                scenDefSelect.value = scenDefenderId;
            }
            renderAllChartsAndTables();
        };
        barsEl.querySelectorAll('.ot-bar-row').forEach(el => el.addEventListener('click', () => bindDriverClick(el)));
        tbody.querySelectorAll('tr').forEach(el => el.addEventListener('click', () => bindDriverClick(el)));
    }

    function renderAllChartsAndTables() {
        renderScenarioAndPaceChart();
        renderYearTrendChart();
        renderTrackSection();
        renderDriverSection();
    }

    // --- Event Listeners ---
    const onPaceChange = (val: number) => {
        if (isNaN(val)) return;
        statePaceX = Math.max(0.15, Math.min(2.5, Math.round(val * 100) / 100));
        paceSlider.value = statePaceX.toFixed(2);
        paceInput.value = statePaceX.toFixed(2);
        localStorage.setItem(STORAGE_KEYS.paceX, statePaceX.toFixed(2));
        renderAllChartsAndTables();
    };
    paceSlider.addEventListener('input', () => onPaceChange(parseFloat(paceSlider.value)));
    paceInput.addEventListener('change', () => onPaceChange(parseFloat(paceInput.value)));

    const applyYearRange = (s: number, e: number) => {
        stateYearStart = Math.max(DATA_MIN_YEAR, Math.min(DATA_MAX_YEAR, s));
        stateYearEnd = Math.max(stateYearStart, Math.min(DATA_MAX_YEAR, e));
        yearStartSelect.value = String(stateYearStart);
        yearEndSelect.value = String(stateYearEnd);
        localStorage.setItem(STORAGE_KEYS.yearStart, String(stateYearStart));
        localStorage.setItem(STORAGE_KEYS.yearEnd, String(stateYearEnd));
        syncEraPresetButtons();
        refitWindowModels();
        renderAllChartsAndTables();
    };

    yearStartSelect.addEventListener('change', () => {
        const s = parseInt(yearStartSelect.value, 10);
        const e = Math.max(s, stateYearEnd);
        applyYearRange(s, e);
    });
    yearEndSelect.addEventListener('change', () => {
        const e = parseInt(yearEndSelect.value, 10);
        const s = Math.min(stateYearStart, e);
        applyYearRange(s, e);
    });

    eraPresetsEl.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', () => {
            const s = parseInt(btn.getAttribute('data-start') || String(DATA_MIN_YEAR), 10);
            const rawE = btn.getAttribute('data-end');
            const e = rawE === 'MAX' ? DATA_MAX_YEAR : parseInt(rawE || String(DATA_MAX_YEAR), 10);
            applyYearRange(s, e);
        });
    });

    metricToggleEl.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', () => {
            const m = btn.getAttribute('data-metric') as MetricMode;
            if (!m) return;
            stateMetric = m;
            localStorage.setItem(STORAGE_KEYS.metric, stateMetric);
            syncControlsFromState();
            renderAllChartsAndTables();
        });
    });

    driverRoleToggleEl.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', () => {
            const r = btn.getAttribute('data-role') as DriverRoleMode;
            if (!r) return;
            stateDriverRole = r;
            localStorage.setItem(STORAGE_KEYS.driverRole, stateDriverRole);
            syncControlsFromState();
            renderDriverSection();
        });
    });

    carAdjustToggleEl.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', () => {
            const mode = btn.getAttribute('data-car') as CarAdjustMode;
            if (!mode) return;
            stateCarAdjust = mode;
            localStorage.setItem(STORAGE_KEYS.carAdjust, stateCarAdjust);
            syncControlsFromState();
            refitWindowModels();
            renderAllChartsAndTables();
        });
    });

    drsTrainCb.addEventListener('change', () => {
        stateDrsTrain = drsTrainCb.checked;
        localStorage.setItem(STORAGE_KEYS.drsTrain, String(stateDrsTrain));
        renderAllChartsAndTables();
    });

    sprintsCb.addEventListener('change', () => {
        stateIncludeSprints = sprintsCb.checked;
        localStorage.setItem(STORAGE_KEYS.sprints, String(stateIncludeSprints));
        refitGlobalYearModels();
        refitWindowModels();
        renderAllChartsAndTables();
    });

    const onMinBattlesChange = (v: number) => {
        if (isNaN(v)) return;
        stateMinBattles = Math.max(1, Math.min(120, Math.round(v)));
        minBattlesSlider.value = String(stateMinBattles);
        minBattlesInput.value = String(stateMinBattles);
        localStorage.setItem(STORAGE_KEYS.minBattles, String(stateMinBattles));
        renderTrackSection();
        renderDriverSection();
    };
    minBattlesSlider.addEventListener('input', () => onMinBattlesChange(parseInt(minBattlesSlider.value, 10)));
    minBattlesInput.addEventListener('change', () => onMinBattlesChange(parseInt(minBattlesInput.value, 10)));

    scenAttSelect.addEventListener('change', () => {
        scenAttackerId = scenAttSelect.value;
        localStorage.setItem(STORAGE_KEYS.scenAttacker, scenAttackerId);
        renderAllChartsAndTables();
    });
    scenDefSelect.addEventListener('change', () => {
        scenDefenderId = scenDefSelect.value;
        localStorage.setItem(STORAGE_KEYS.scenDefender, scenDefenderId);
        renderAllChartsAndTables();
    });
    scenCircSelect.addEventListener('change', () => {
        scenCircuitId = scenCircSelect.value;
        localStorage.setItem(STORAGE_KEYS.scenCircuit, scenCircuitId);
        renderAllChartsAndTables();
    });
    scenYearSelect.addEventListener('change', () => {
        scenYearStr = scenYearSelect.value;
        localStorage.setItem(STORAGE_KEYS.scenYear, scenYearStr);
        renderScenarioAndPaceChart();
    });

    let resizeTimer: number | undefined;
    window.addEventListener('resize', () => {
        window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
            if (paceCurveChart) renderScenarioAndPaceChart();
            if (yearTrendChart) renderYearTrendChart();
        }, 150);
    });

    // Initial boot
    // Normalize MAX preset data-end attributes to DATA_MAX_YEAR
    eraPresetsEl.querySelectorAll('button').forEach(btn => {
        if (btn.getAttribute('data-end') === 'MAX') {
            btn.setAttribute('data-end', String(DATA_MAX_YEAR));
        }
    });

    syncControlsFromState();
    refitGlobalYearModels();
    refitWindowModels();
    syncControlsFromState();
    renderAllChartsAndTables();
})();
