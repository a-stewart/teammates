// Define globals from our lap_data.js
declare const lapDataPerRace: Record<string, Record<string, number[]>>;
declare const racesData: Record<string, { raceId: string; year: string; name: string; }>;
declare const driversData: Record<string, { driverId: string; forename: string; surname: string; }>;
declare const Chart: any;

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
    teammates: { tmId: string, ratio: number }[]; // ratio = driver time / teammate time
    prevRaceIndex: number | null;
    nextRaceIndex: number | null;
}

let driverNodes: Record<string, Record<number, SimNode>> = {};
let sortedRaces: any[] = [];
let raceIndexMap: Record<string, number> = {};
let raceLabels: string[] = [];
let chartInstance: any = null;

// The anchor driver
const ALONSO_ID = "4";
const ALONSO_FIXED_RACE_ID = "89"; // 2005 Chinese GP

function initDataStructures() {
    // 1. Filter and Sort Races
    sortedRaces = Object.values(racesData)
        .filter(r => parseInt(r.year, 10) >= 1996)
        .sort((a, b) => {
            if (a.year !== b.year) return parseInt(a.year, 10) - parseInt(b.year, 10);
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
                    const factor = numMissed > 0 ? Math.pow(0.8, Math.min(20, numMissed)) : 1.0;
                    weightSum += wPrev * factor;
                    valueSum += wPrev * factor * prevNode.Y;
                }

                // 3. Proceeding Race Force
                if (node.nextRaceIndex !== null && wNext > 0) {
                    const nextNode = nodesByRace[node.nextRaceIndex];
                    const numMissed = node.nextRaceIndex - rIdx - 1;
                    const factor = numMissed > 0 ? Math.pow(0.8, Math.min(20, numMissed)) : 1.0;
                    weightSum += wNext * factor;
                    valueSum += wNext * factor * nextNode.Y;
                }

                if (weightSum > 0) {
                    node.Y = valueSum / weightSum;
                }
            }
        }
    }

    // Apply uniform anchor translation to prevent infinite global drift
    if (driverNodes[ALONSO_ID] && driverNodes[ALONSO_ID][fixedRaceIndex]) {
        const refY = driverNodes[ALONSO_ID][fixedRaceIndex].Y;
        const offset = 1.0 - refY;
        for (const nodesByRace of Object.values(driverNodes)) {
            for (const node of Object.values(nodesByRace)) {
                node.Y += offset;
            }
        }
    }
}


function updateChart() {
    const performances: Record<string, (number | null)[]> = {};

    for (const [driverId, nodesByRace] of Object.entries(driverNodes)) {
        performances[driverId] = new Array(sortedRaces.length).fill(null);
        for (const [rIdxStr, node] of Object.entries(nodesByRace)) {
            performances[driverId][parseInt(rIdxStr, 10)] = 100 * (1 - node.Y);
        }
    }

    const savedVisibility: Record<string, boolean> = JSON.parse(localStorage.getItem('f1_graph_visibility') || '{}');

    const datasets = [];
    for (const [driverId, dataPoints] of Object.entries(performances)) {
        const dInfo = driversData[driverId];
        const driverName = dInfo ? `${dInfo.forename} ${dInfo.surname}` : `Driver ${driverId}`;

        const numId = parseInt(driverId, 10);
        const h = (numId * 137.5) % 360;
        const color = `hsl(${h}, 70%, 65%)`;

        datasets.push({
            label: driverName,
            driverId: driverId,
            data: dataPoints,
            borderColor: color,
            backgroundColor: color,
            borderWidth: 2,
            pointRadius: 2,
            tension: 0.1,
            spanGaps: true,
            hidden: savedVisibility[driverId] === true
        });
    }

    if (!chartInstance) {
        const canvas = document.getElementById('driver-chart') as HTMLCanvasElement;

        // Single/Double click tracker for legend
        let clickTimer: any = null;

        const updateVisibilityCache = (ci: any) => {
            const vMap: Record<string, boolean> = {};
            ci.data.datasets.forEach((ds: any, i: number) => {
                vMap[ds.driverId] = !ci.isDatasetVisible(i);
            });
            localStorage.setItem('f1_graph_visibility', JSON.stringify(vMap));
        };

        chartInstance = new Chart(canvas, {
            type: 'line',
            data: {
                labels: raceLabels,
                datasets: datasets
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: { duration: 500 },
                plugins: {
                    legend: {
                        position: 'top',
                        labels: { color: '#f8fafc', boxWidth: 12 },
                        onHover: function (e: any) {
                            if (e.native && e.native.target) {
                                (e.native.target as HTMLElement).style.cursor = 'pointer';
                            }
                        },
                        onLeave: function (e: any) {
                            if (e.native && e.native.target) {
                                (e.native.target as HTMLElement).style.cursor = 'default';
                            }
                        },
                        onClick: function (e: any, legendItem: any, legend: any) {
                            console.log('legend clicked', e, legendItem, legend);
                            const ci = legend.chart;
                            const index = legendItem.datasetIndex;

                            if (clickTimer) {
                                // Double click: isolate this dataset
                                clearTimeout(clickTimer);
                                clickTimer = null;

                                const isOnlyVisible = ci.data.datasets.every((_: any, i: number) => {
                                    return i === index ? ci.isDatasetVisible(i) : !ci.isDatasetVisible(i);
                                });

                                if (isOnlyVisible) {
                                    // If already isolated, show all
                                    ci.data.datasets.forEach((_: any, i: number) => ci.show(i));
                                } else {
                                    ci.data.datasets.forEach((_: any, i: number) => {
                                        if (i === index) ci.show(i);
                                        else ci.hide(i);
                                    });
                                }
                                ci.update();
                                updateVisibilityCache(ci);
                            } else {
                                // Start timer for single click
                                clickTimer = setTimeout(() => {
                                    clickTimer = null;
                                    // Default toggle behavior
                                    if (ci.isDatasetVisible(index)) {
                                        ci.hide(index);
                                        legendItem.hidden = true;
                                    } else {
                                        ci.show(index);
                                        legendItem.hidden = false;
                                    }
                                    ci.update();
                                    updateVisibilityCache(ci);
                                }, 250);
                            }
                        }
                    },
                    tooltip: {
                        mode: 'nearest', intersect: false, backgroundColor: 'rgba(15, 23, 42, 0.9)', titleColor: '#fff', bodyColor: '#fff',
                        callbacks: {
                            label: function (context: any) {
                                let val = context.parsed.y;
                                return context.dataset.label + ': ' + (val > 0 ? '+' : '') + val.toFixed(2) + '%';
                            },
                            afterLabel: function (context: any) {
                                const dId = context.dataset.driverId;
                                const rIdx = context.dataIndex;
                                const node = driverNodes[dId]?.[rIdx];
                                if (node && node.teammates && node.teammates.length > 0) {
                                    return node.teammates.map((tm: any) => {
                                        const tmInfo = driversData[tm.tmId];
                                        const tmName = tmInfo ? `${tmInfo.forename} ${tmInfo.surname}` : `Driver ${tm.tmId}`;
                                        const diff = 100 * (1 - tm.ratio);

                                        const tmNode = driverNodes[tm.tmId]?.[rIdx];
                                        let tmScoreStr = "";
                                        if (tmNode) {
                                            const tmScore = 100 * (1 - tmNode.Y);
                                            tmScoreStr = ` (@${(tmScore > 0 ? '+' : '')}${tmScore.toFixed(2)}%)`;
                                        }

                                        return `    vs TM: ${(diff > 0 ? '+' : '')}${diff.toFixed(2)}% ${tmName}${tmScoreStr}`;
                                    });
                                }
                                return null;
                            }
                        }
                    }
                },
                scales: {
                    x: { ticks: { color: '#94a3b8', maxRotation: 45, minRotation: 45 }, grid: { color: 'rgba(255,255,255,0.05)' } },
                    y: {
                        title: { display: true, text: 'Computed Rel. Performance (%)', color: '#94a3b8' },
                        ticks: { color: '#94a3b8', callback: function (value: any) { return value + '%'; } },
                        grid: { color: 'rgba(255,255,255,0.05)' }
                    }
                }
            }
        });
    } else {
        // Update in-place to preserve hidden status and metadata!
        for (let i = 0; i < datasets.length; i++) {
            chartInstance.data.datasets[i].data = datasets[i].data;
        }
        chartInstance.update();
    }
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
    }, 500);

    // Hard stop all computation and finalize after 10s
    simTimeout = setTimeout(() => {
        clearInterval(simInterval);
        clearInterval(renderInterval);
        updateChart();
    }, 10000);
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

    const updateFromSlider = () => {
        if (lblTm) lblTm.value = parseFloat(wTmIn.value).toFixed(1);
        if (lblPrev) lblPrev.value = parseFloat(wPrevIn.value).toFixed(1);
        if (lblNext) lblNext.value = parseFloat(wNextIn.value).toFixed(1);

        localStorage.setItem('f1_c_tm', wTmIn.value);
        localStorage.setItem('f1_c_prev', wPrevIn.value);
        localStorage.setItem('f1_c_next', wNextIn.value);

        startSimulationAnimation();
    };

    const updateFromInput = () => {
        if (wTmIn) wTmIn.value = parseFloat(lblTm.value).toFixed(1);
        if (wPrevIn) wPrevIn.value = parseFloat(lblPrev.value).toFixed(1);
        if (wNextIn) wNextIn.value = parseFloat(lblNext.value).toFixed(1);

        localStorage.setItem('f1_c_tm', wTmIn.value);
        localStorage.setItem('f1_c_prev', wPrevIn.value);
        localStorage.setItem('f1_c_next', wNextIn.value);

        startSimulationAnimation();
    };

    // Init display accurately
    if (lblTm) lblTm.value = parseFloat(wTmIn.value).toFixed(1);
    if (lblPrev) lblPrev.value = parseFloat(wPrevIn.value).toFixed(1);
    if (lblNext) lblNext.value = parseFloat(wNextIn.value).toFixed(1);

    wTmIn?.addEventListener('input', updateFromSlider);
    wPrevIn?.addEventListener('input', updateFromSlider);
    wNextIn?.addEventListener('input', updateFromSlider);

    lblTm?.addEventListener('change', updateFromInput);
    lblPrev?.addEventListener('change', updateFromInput);
    lblNext?.addEventListener('change', updateFromInput);
}

document.addEventListener('DOMContentLoaded', () => {
    initDataStructures();
    setupUI();

    // Initial run
    startSimulationAnimation();
});
