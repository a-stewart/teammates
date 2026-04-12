// Define globals from our lap_data.js
declare const lapDataPerRace: Record<string, Record<string, number[]>>;
declare const racesData: Record<string, { raceId: string; year: string; name: string; }>;
declare const driversData: Record<string, { driverId: string; forename: string; surname: string; }>;

// Chart.js imported globally via CDN
declare const Chart: any;

function getMedian(values: number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted[mid];
}

function processAndRenderGraph() {
    // 1. Filter out races before 1996 and sort chronologically
    const sortedRaces = Object.values(racesData)
        .filter(r => parseInt(r.year, 10) >= 1996)
        .sort((a, b) => {
            if (a.year !== b.year) return parseInt(a.year, 10) - parseInt(b.year, 10);
            return parseInt(a.raceId, 10) - parseInt(b.raceId, 10);
        });

    const raceIndexMap: Record<string, number> = {};
    sortedRaces.forEach((race, i) => raceIndexMap[race.raceId] = i);
    const raceLabels = sortedRaces.map(r => `${r.year} ${r.name}`);

    // 2. Compute performance 1D array per driver across races
    const performances: Record<string, (number | null)[]> = {};

    for (const [raceId, pairings] of Object.entries(lapDataPerRace)) {
        const raceIndex = raceIndexMap[raceId];
        if (raceIndex === undefined) continue;

        const driverRatiosForRace: Record<string, number[]> = {};

        for (const [pairingStr, ratios] of Object.entries(pairings)) {
            if (ratios.length === 0) continue;
            const medianForPair = getMedian(ratios); // This is A/B
            
            const [driverA, driverB] = pairingStr.split('_');

            // relative diff for A is A/B
            if (!driverRatiosForRace[driverA]) driverRatiosForRace[driverA] = [];
            driverRatiosForRace[driverA].push(medianForPair);

            // relative diff for B is B/A which is 1 / (A/B)
            if (!driverRatiosForRace[driverB]) driverRatiosForRace[driverB] = [];
            driverRatiosForRace[driverB].push(1 / medianForPair);
        }

        // Aggregate 
        for (const [driverId, ratios] of Object.entries(driverRatiosForRace)) {
            if (!performances[driverId]) {
                performances[driverId] = new Array(sortedRaces.length).fill(null);
            }
            performances[driverId][raceIndex] = getMedian(ratios);
        }
    }

    // 3. Build Datasets
    const datasets = [];
    for (const [driverId, dataPoints] of Object.entries(performances)) {
        const dInfo = driversData[driverId];
        const driverName = dInfo ? `${dInfo.forename} ${dInfo.surname}` : `Driver ${driverId}`;
        
        // Pseudo-random bright colors
        const numId = parseInt(driverId, 10);
        const h = (numId * 137.5) % 360;
        const color = `hsl(${h}, 70%, 65%)`;

        datasets.push({
            label: driverName,
            data: dataPoints,
            borderColor: color,
            backgroundColor: color,
            borderWidth: 2,
            pointRadius: 2,
            tension: 0.1,
            spanGaps: false // Do not bridge races they didn't compete in
        });
    }

    // 4. Render Chart.js
    const canvas = document.getElementById('driver-chart') as HTMLCanvasElement;
    if (!canvas) return;

    // Remove empty labels dynamically for padding purposes, wait actually keeping them makes the chronological gaps honest!
    new Chart(canvas, {
        type: 'line',
        data: {
            labels: raceLabels,
            datasets: datasets
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    position: 'top',
                    labels: { color: '#f8fafc', boxWidth: 12 }
                },
                tooltip: {
                    mode: 'nearest',
                    intersect: false,
                    backgroundColor: 'rgba(15, 23, 42, 0.9)',
                    titleColor: '#fff',
                    bodyColor: '#fff'
                }
            },
            scales: {
                x: {
                    ticks: { color: '#94a3b8', maxRotation: 45, minRotation: 45 },
                    grid: { color: 'rgba(255,255,255,0.05)' }
                },
                y: {
                    title: {
                        display: true,
                        text: 'Median Lap Ratio vs Teammate (Higher is Faster)',
                        color: '#94a3b8'
                    },
                    ticks: { color: '#94a3b8' },
                    grid: { color: 'rgba(255,255,255,0.05)' },
                    reverse: true // Values < 1 mean faster time. Reverse plots it higher up visually
                }
            }
        }
    });
}


// --- Original Raikkonen / Montoya Feature ---
const TARGET_PAIRING = "31_8";

function renderRaikkonenMontoyaTable() {
    const grid = document.getElementById('data-grid');
    if (!grid) return;

    grid.innerHTML = ''; 

    // Create table elements
    const tableContainer = document.createElement('div');
    tableContainer.style.width = '100%';
    tableContainer.style.overflowX = 'auto';

    const table = document.createElement('table');
    table.style.width = '100%';
    table.style.borderCollapse = 'collapse';
    table.style.textAlign = 'left';
    table.style.marginTop = '2rem';

    // Header
    table.innerHTML = `
        <thead>
            <tr style="border-bottom: 2px solid rgba(255,255,255,0.2);">
                <th style="padding: 1rem; color: #3b82f6;">Race (Year & Name)</th>
                <th style="padding: 1rem; color: #3b82f6;">Median Diff (Räikkönen vs Montoya)</th>
            </tr>
        </thead>
        <tbody id="table-body"></tbody>
    `;

    tableContainer.appendChild(table);
    grid.appendChild(tableContainer);
    grid.style.display = 'block';

    const tbody = document.getElementById('table-body');
    if (!tbody) return;

    const records: { raceId: string; median: number; year: number }[] = [];

    for (const [raceId, pairings] of Object.entries(lapDataPerRace)) {
        if (TARGET_PAIRING in pairings) {
            const ratios = pairings[TARGET_PAIRING];
            const median = getMedian(ratios);
            const raceInfo = racesData[raceId];
            
            if (raceInfo && ratios.length > 0) {
                const rVsM_Median = 1 / median;
                
                records.push({
                    raceId,
                    median: rVsM_Median,
                    year: parseInt(raceInfo.year, 10)
                });
            }
        }
    }

    records.sort((a, b) => {
        if (a.year !== b.year) return a.year - b.year;
        return parseInt(a.raceId, 10) - parseInt(b.raceId, 10);
    });

    records.forEach((record, index) => {
        const raceInfo = racesData[record.raceId];
        const tr = document.createElement('tr');
        tr.style.borderBottom = '1px solid rgba(255,255,255,0.1)';
        tr.style.animation = `fadeIn 0.5s ease-out ${index * 0.05}s both`;
        
        let diffText = "";
        let color = "";
        
        if (record.median < 1) {
            diffText = `Räikkönen was ${((1 - record.median) * 100).toFixed(3)}% faster`;
            color = "#4ade80"; // Tailwind green-400
        } else {
            diffText = `Räikkönen was ${((record.median - 1) * 100).toFixed(3)}% slower`;
            color = "#f87171"; // Tailwind red-400
        }

        tr.innerHTML = `
            <td style="padding: 1rem;">${raceInfo.year} ${raceInfo.name}</td>
            <td style="padding: 1rem; color: ${color}; font-weight: 600;">${diffText}</td>
        `;
        tbody.appendChild(tr);
    });
}

// Run when DOM is loaded
document.addEventListener('DOMContentLoaded', () => {
    // Process and plot the chart
    processAndRenderGraph();

    // Render original table underneath
    renderRaikkonenMontoyaTable();
});
