declare const uPlot: any;

// AI - never try and define the below variables, you will crash the IDE.
// declare const racesData: Record<RaceId, RaceData>;
// declare const driversData: Record<DriverId, DriverData>;
// declare const lapDataPerRace: Record<RaceId, Record<PairingKey, number[]>>;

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
    Y: number;
    teammates: { tmId: DriverId, ratio: number }[]; // ratio = driver time / teammate time
    prevRaceIndex: number | null;
    nextRaceIndex: number | null;
}

let driverNodes: Record<DriverId, Record<number, SimNode>> = {};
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

const FIXED_COLOURS = new Map<DriverId, string>();
FIXED_COLOURS.set(ALONSO_ID, '#009dff');
FIXED_COLOURS.set(driverId('Michael', 'Schumacher'), '#ff0000');
FIXED_COLOURS.set(driverId('Kimi', 'Räikkönen'), '#939393');
FIXED_COLOURS.set(driverId('Lewis', 'Hamilton'), '#eeff00ff');
FIXED_COLOURS.set(driverId('Sebastian', 'Vettel'), '#0000ff');
FIXED_COLOURS.set(driverId('Max', 'Verstappen'), '#0000ff');
FIXED_COLOURS.set(driverId('Charles', 'Leclerc'), '#ff0000');
FIXED_COLOURS.set(driverId('Lando', 'Norris'), '#0dff00ff');

const MISSED_RACE_DECAY = 0.6;
const MISSED_RACE_THRESHOLD = 35;
const MISSED_RACE_DECAY_MODE = false;

function initDataStructures() {
    // 1. Filter and Sort Races
    sortedRaces = Object.values(racesData)
        .sort((a, b) => {
        if (a.year !== b.year) return a.year - b.year;
        return parseInt(a.raceId, 10) - parseInt(b.raceId, 10);
    });

    sortedRaces.forEach((race, i) => raceIndexMap[race.raceId] = i);
    raceLabels = sortedRaces.map(r => `${r.year} ${r.name}`);

    // 2. Parse nodes and lap ratios
    for (const [raceId, pairings] of Object.entries(lapDataPerRace)) {
        const raceIndex = raceIndexMap[raceId];
        if (raceIndex === undefined) continue;

        const driverRatiosForRace: Record<string, { tmId: string, ratio: number }[]> = {};

        for (const [pairingStr, ratios] of Object.entries(pairings)) {
            if (ratios.length === 0) continue;
            const medianForPair = getMedian(ratios);
            const [driverA, driverB] = pairingStr.split('_');

            if (!driverRatiosForRace[driverA]) driverRatiosForRace[driverA] = [];
            driverRatiosForRace[driverA].push({ tmId: driverB, ratio: medianForPair });

            if (!driverRatiosForRace[driverB]) driverRatiosForRace[driverB] = [];
            driverRatiosForRace[driverB].push({ tmId: driverA, ratio: 1 / medianForPair });
        }

        // Populate driverNodes
        for (const [driverId, tmRatios] of Object.entries(driverRatiosForRace)) {
            if (!driverNodes[driverId]) driverNodes[driverId] = {};
            driverNodes[driverId][raceIndex] = {
                Y: 1.0,
                teammates: tmRatios,
                prevRaceIndex: null,
                nextRaceIndex: null
            };
        }
    }

    // 3. Filter Step 1: Remove drivers with less than 20 total races
    for (const driverId of Object.keys(driverNodes)) {
        if (Object.keys(driverNodes[driverId]).length < 20) {
            delete driverNodes[driverId];
        }
    }

    const cleanTeammates = () => {
        for (const driverId of Object.keys(driverNodes)) {
            for (const raceIdx of Object.keys(driverNodes[driverId])) {
                const node = driverNodes[driverId][raceIdx as any];
                node.teammates = node.teammates.filter(tm => driverNodes[tm.tmId] !== undefined);
            }
        }
    };
    cleanTeammates();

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
    cleanTeammates();

    // 5. Post-process chronologically to link next and prev races pointers per driver
    for (const [driverId, nodesByRace] of Object.entries(driverNodes)) {
        const racedIndices = Object.keys(nodesByRace).map(Number).sort((a, b) => a - b);
        for (let i = 0; i < racedIndices.length; i++) {
            const idx = racedIndices[i];
            const node = nodesByRace[idx];
            if (i > 0) node.prevRaceIndex = racedIndices[i - 1];
            if (i < racedIndices.length - 1) node.nextRaceIndex = racedIndices[i + 1];
        }
    }
}

function runSimulationTick() {
    const wTm = parseFloat((document.getElementById('coeff-tm') as HTMLInputElement).value);
    const wPrev = parseFloat((document.getElementById('coeff-prev') as HTMLInputElement).value);
    const wNext = parseFloat((document.getElementById('coeff-next') as HTMLInputElement).value);

    const fixedRaceIndex = raceIndexMap[ALONSO_FIXED_RACE_ID];
    const ITERATIONS_PER_TICK = 10;

    for (let it = 0; it < ITERATIONS_PER_TICK; it++) {
        // Gauss-Seidel in-place relaxation
        for (const driverId of Object.keys(driverNodes)) {
            const nodesByRace = driverNodes[driverId];
            for (const rIdxStr of Object.keys(nodesByRace)) {
                const rIdx = parseInt(rIdxStr, 10);

                const node = nodesByRace[rIdx];
                let weightSum = 0;
                let valueSum = 0;

                // 1. Teammate Force
                if (node.teammates.length > 0 && wTm > 0) {
                    let tmAnchorSum = 0;
                    for (const tm of node.teammates) {
                        const tmNode = driverNodes[tm.tmId]?.[rIdx];
                        if (tmNode) {
                            tmAnchorSum += tmNode.Y * tm.ratio;
                        }
                    }
                    const avgTmAnchor = tmAnchorSum / node.teammates.length;
                    weightSum += wTm;
                    valueSum += wTm * avgTmAnchor;
                }

                // 2. Preceding Race Force
                if (node.prevRaceIndex !== null && wPrev > 0) {
                    const prevNode = nodesByRace[node.prevRaceIndex];
                    const numMissed = rIdx - node.prevRaceIndex - 1;
                    let factor = 1.0;
                    if (numMissed > 0) {
                        factor = MISSED_RACE_DECAY_MODE ? Math.pow(MISSED_RACE_DECAY, Math.min(20, numMissed)) : (numMissed > MISSED_RACE_THRESHOLD ? 0.01 : 1.0);
                    }
                    weightSum += wPrev * factor;
                    valueSum += wPrev * factor * prevNode.Y;
                }

                // 3. Proceeding Race Force
                if (node.nextRaceIndex !== null && wNext > 0) {
                    const nextNode = nodesByRace[node.nextRaceIndex];
                    const numMissed = node.nextRaceIndex - rIdx - 1;
                    let factor = 1.0;
                    if (numMissed > 0) {
                        factor = MISSED_RACE_DECAY_MODE ? Math.pow(MISSED_RACE_DECAY, Math.min(20, numMissed)) : (numMissed > MISSED_RACE_THRESHOLD ? 0.01 : 1.0);
                    }
                    weightSum += wNext * factor;
                    valueSum += wNext * factor * nextNode.Y;
                }

                if (weightSum > 0) {
                    node.Y = valueSum / weightSum;
                }
            }
        }
    }

    // Apply uniform anchor translation to prevent infinite global drift.
    if (driverNodes[ALONSO_ID] && driverNodes[ALONSO_ID][fixedRaceIndex]) {
        const refY = driverNodes[ALONSO_ID][fixedRaceIndex].Y;
        for (const nodesByRace of Object.values(driverNodes)) {
            for (const node of Object.values(nodesByRace)) {
                node.Y /= refY;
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


                    const comp: SimNode = driverNodes[dId][idx];
                    for (const tm of comp.teammates) {
                        const tmInfo = driversData[tm.tmId];
                        html += `<div class="u-tooltip-row">
                            <span class="u-tooltip-value">${(tm.ratio < 1 ? '+' : '')}${(100 * (1 - tm.ratio)).toFixed(2)}%</span>
                            <span style="color:${s.stroke}">${tmInfo?.forename} ${tmInfo?.surname}</span>
                        </div>`;
                    }
                }
                tooltip.innerHTML = html;
                tooltip.style.left = (left + 20) + "px";
                tooltip.style.top = (top + 20) + "px";
                tooltip.style.display = "block";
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
    const sortedDriverIds = Object.keys(performances);
    const rankings = sortedDriverIds.map(dId => {
        const perfArray = performances[dId].filter(v => v !== null) as number[];
        const peak = perfArray.length > 0 ? Math.max(...perfArray) : -Infinity;
        return { id: dId, peak };
    });

    // Sort by peak (higher is better)
    rankings.sort((a, b) => b.peak - a.peak);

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
            performances[driverId][parseInt(rIdxStr, 10)] = 100 * (1 - node.Y);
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
                const h = (parseInt(driverId) * 137.5) % 360;
                return {
                    label: dInfo ? `${dInfo.forename[0]}. ${dInfo.surname}` : driverId,
                    stroke: FIXED_COLOURS.get(driverId) ?? `hsl(${h}, 70%, 65%)`,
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
    const wTmIn = document.getElementById('coeff-tm') as HTMLInputElement;
    const wPrevIn = document.getElementById('coeff-prev') as HTMLInputElement;
    const wNextIn = document.getElementById('coeff-next') as HTMLInputElement;

    const lblTm = document.getElementById('label-coeff-tm') as HTMLInputElement;
    const lblPrev = document.getElementById('label-coeff-prev') as HTMLInputElement;
    const lblNext = document.getElementById('label-coeff-next') as HTMLInputElement;

    // Load from cache
    const sTm = localStorage.getItem('f1_c_tm');
    const sPrev = localStorage.getItem('f1_c_prev');
    const sNext = localStorage.getItem('f1_c_next');
    if (sTm) { wTmIn.value = sTm; lblTm.value = sTm; }
    if (sPrev) { wPrevIn.value = sPrev; lblPrev.value = sPrev; }
    if (sNext) { wNextIn.value = sNext; lblNext.value = sNext; }

    const updateControls = () => {
        lblTm.value = parseFloat(wTmIn.value).toFixed(1);
        lblPrev.value = parseFloat(wPrevIn.value).toFixed(1);
        lblNext.value = parseFloat(wNextIn.value).toFixed(1);
        localStorage.setItem('f1_c_tm', wTmIn.value); localStorage.setItem('f1_c_prev', wPrevIn.value); localStorage.setItem('f1_c_next', wNextIn.value);
        startSimulationAnimation();
    };

    [wTmIn, wPrevIn, wNextIn].forEach(el => el?.addEventListener('input', updateControls));
}

document.addEventListener('DOMContentLoaded', () => {
    initDataStructures();
    setupUI();

    // Initial run
    startSimulationAnimation();
});
