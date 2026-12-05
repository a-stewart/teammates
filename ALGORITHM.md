# F1 Teammate Pace Algorithm Specification

This document explains in detail how the Formula 1 driver performance model works end-to-end: how raw lap data is ingested and filtered, how the teammate-comparison graph is built and pruned, what the [force-directed graph drawing](https://en.wikipedia.org/wiki/Force-directed_graph_drawing) relaxation is solving mathematically, how every output value is calculated, and every parameter—both **UI-tweakable** and **code-defined**—that controls the model.

---

## High-Level Architecture

Estimating driver skill directly from Formula 1 race results is confounded by car performance. To isolate driver pace from machinery, this project compares **only teammates driving the same car in the same race**, then links drivers across seasons and eras through overlapping teammate chains.

The pipeline runs in two phases:

```mermaid
flowchart LR
    A["Raw Jolpi CSVs<br/>(src/f1db_csv/)"] --> B["Stage 1: Build-Time Parser<br/>(src/parser.ts & buildData.ts)"]
    B --> C["Precomputed Globals<br/>(src/lap_data.ts)"]
    C --> D["Stage 2: Graph Construction & Pruning<br/>(initDataStructures)"]
    D --> E["Stage 3: Log-Space Force-Directed Solver<br/>(runSimulationTick)"]
    E --> F["Stage 4: Chart, Ranking, Tooltips & Labels<br/>(uPlot + updateRanking)"]
```

1. **Build-Time Data Pipeline (`npm run build:data`)** — [`src/parser.ts`](src/parser.ts) and [`src/buildData.ts`](src/buildData.ts) parse relational Jolpi CSV dumps into per-race teammate lap-time ratios (plus optional fuel-adjusted, traffic-filtered, and pre-1996 historical variants) and write them into the generated bundle [`src/lap_data.ts`](src/lap_data.ts).
2. **In-Browser Simulation & Visualization** — [`src/index.ts`](src/index.ts) builds a chronological driver–race graph, prunes disconnected or under-sampled nodes, runs a live log-space [Gauss–Seidel](https://en.wikipedia.org/wiki/Gauss%E2%80%93Seidel_method) spring-relaxation simulation, and renders the resulting trajectories, rolling peak rankings, interactive tooltips, and automatic canvas labels.

---

## Stage 1: Data Ingestion & Teammate Pace Extraction

Implemented in [`src/parser.ts`](src/parser.ts) and orchestrated by [`src/buildData.ts`](src/buildData.ts).

### 1.1 Source Tables & Metadata Extraction

The build script reads 10 relational CSV tables from `src/f1db_csv/`:
`formula_one_round`, `formula_one_season`, `formula_one_session`, `formula_one_sessionentry`, `formula_one_roundentry`, `formula_one_teamdriver`, `formula_one_team`, `formula_one_driverchampionship`, `formula_one_driver`, and `formula_one_lap`.

Along with lap timings, the parser extracts:
- **Driver birth year** (`birthYear`): parsed from `date_of_birth` for the age curve.
- **Career World Championships** (`titles`): counted from `formula_one_driverchampionship` where `position === "1"` on the final standings entry of a **completed** season (`round_number >= roundsPerYear[year]`), avoiding counting in-progress seasons.
- **All-time Grand Prix wins** (`wins`): count of race sessions (`session.type === 'R'`) where `sessionentry.position === "1"`.
- **Race entrants** (`raceEntrants[raceId]`): all drivers who entered each race session (used to populate full-grid hover tooltips even when a driver's race had no valid teammate comparison).
- **Team & tyre manufacturer per race** (`driverTeamTyrePerRace[raceId][driverId]`): stored as `"${teamId}_${tyreCode}"` using a historical tyre lookup (`getTyreCode(year, teamName)`):
  - `'G'` (Goodyear): `year <= 1996`, non-Bridgestone teams in `1997`, and Ferrari/Jordan/Sauber/Tyrrell/Williams in `1998`.
  - `'B'` (Bridgestone): Arrows/Minardi/Prost/Stewart in `1997`, non-Goodyear teams in `1998`, all teams `1999–2000`, non-Michelin teams `2001–2006`, and all teams `2007–2010`.
  - `'M'` (Michelin): per-year Michelin partner teams from `2001–2006`.
  - `'P'` (Pirelli): `year >= 2011`.

### 1.2 1996+ Lap-by-Lap Teammate Comparisons

For every Grand Prix race session (`type === 'R'`) from **1996 onward**, teammates sharing a `team_id` in the same round are paired in canonical sorted ID order (`"driverA_driverB"`). If a team fielded more than two cars, all $\binom{k}{2}$ pairs are generated.

Let $L = \min(\text{laps}_A, \text{laps}_B)$ be the shared laps completed by both teammates. If $L < \text{MIN\_COMPARABLE\_LAPS}$ (`15`), the pairing is skipped. For each lap $\ell \in \{1, \dots, L\}$ where both lap times $t_{A,\ell}, t_{B,\ell} > 0$ are valid (and survive enabled filters), the parser records the dimensionless lap-time ratio:

$$r_{A/B,\ell} = \frac{t_{A,\ell}}{t_{B,\ell}}$$

- $r_{A/B,\ell} < 1$ means Driver A was **faster** than Driver B on lap $\ell$.
- $r_{A/B,\ell} > 1$ means Driver A was **slower** than Driver B on lap $\ell$.

After filtering, if fewer than `15` comparable laps remain, the pairing is discarded. Otherwise, the race's single teammate comparison ratio is reduced to the **[Median](https://en.wikipedia.org/wiki/Median)** of the surviving lap ratios:

$$r_{A/B} = \text{median}\left(\{r_{A/B,\ell}\}\right)$$

*(Implemented as `sorted[Math.floor(sorted.length / 2)]`.)* Using the median instead of the mean naturally rejects isolated anomalies such as a spin, Safety Car pit-lane timing differences, or a slow lap while lapping backmarkers.

### 1.3 Refueling-Era Fuel Offset Estimation (1996–2009)

Between 1996 and 2009, F1 allowed in-race refueling. Teammates on divergent pit strategies often ran markedly different fuel loads on the same lap (e.g., a 1-stop vs. 2-stop car), biasing raw lap-by-lap ratios.

When **Estimate Fuel Offsets** is enabled (`enableFuelAdjustment: true`, applied only to `1996 <= year <= 2009`):
1. **Field Median Lap Time:** For every lap $\ell$, the parser computes the field-wide median lap time $M_{\text{field}}(\ell)$ across all cars on track. Comparing against the field median isolates individual pit stops from Safety Car periods (where everyone slows down together).
2. **Pit-Stop Spike Detection:** Scanning $\ell = 2 \dots \text{lapsCompleted}$, a driver's lap is flagged as a pit-stop stint end if:
   $$t_{d,\ell} - M_{\text{field}}(\ell) > 10{,}000\text{ ms}$$
   If the immediately following out-lap $\ell + 1$ also exceeds $M_{\text{field}}(\ell + 1) + 6{,}000\text{ ms}$, both laps are merged into the same stop as spike laps.
3. **Final Stint End:** The checkered flag (`lc`) is treated as an empty-tank stint end only if the driver finished within 2 laps of the race distance (`lc >= raceMaxLaps - 2`). Drivers who retired mid-stint do not have a known end-of-stint fuel load for their final stint.
4. **Pit Exclusion & Normalization:** Pit-spike laps themselves are excluded from comparison. For any other lap $\ell$ where both teammates have a known upcoming stint end $\text{end}_A \ge \ell$ and $\text{end}_B \ge \ell$, each driver's remaining fuel laps $\text{rem}_d = \max(0, \text{end}_d - \ell)$ are normalized to an empty-tank equivalent using a linear fuel penalty of `fuelPenaltyPerLap = 0.0008` (`0.08%` of lap time per lap of fuel, roughly `~0.07 s/lap` on a 90 s circuit):
   $$t^{\text{adj}}_{d,\ell} = \frac{t_{d,\ell}}{1 + 0.0008 \cdot \text{rem}_d}$$

### 1.4 Traffic / Slipstream Exclusion (`< 0.5 s`)

When **Exclude Traffic (<0.5s)** is enabled (`enableTrafficExclusion: true`, applied to all `1996+` races):
1. For each car, the parser accumulates lap times from lap 1 to reconstruct its cumulative race clock $C_{d,\ell} = \sum_{k=1}^{\ell} t_{d,k}$ (invalidated for a car after any missing lap time).
2. On lap $\ell$, if a driver is in position $p > 1$, the parser looks up the car in position $p - 1$ at the end of lap $\ell$ and computes the start/finish-line gap:
   $$\Delta t_{\text{ahead}} = C_{d,\ell} - C_{\text{ahead},\ell}$$
3. If **either** teammate has $0 \le \Delta t_{\text{ahead}} < 500\text{ ms}$ (`TRAFFIC_GAP_SECONDS = 0.5`), lap $\ell$ is excluded. This removes laps where one teammate was baulked in dirty air or towed by a slipstream.

### 1.5 Precomputed Compact Datasets

To avoid shipping four copies of every individual lap across 30+ seasons in the browser, [`src/buildData.ts`](src/buildData.ts) runs four passes of `getLapComparisonsPerRace`:
- `lapDataPerRace`: full raw 1996+ lap ratio arrays.
- `fuelAdjustedLapData` (1996–2009), `trafficFilteredLapData` (1996+), and `fuelAndTrafficLapData` (1996–2009): stored as 1-element `[median]` arrays per `(raceId, pairingKey)` to keep [`src/lap_data.ts`](src/lap_data.ts) compact (~5.5 MB).

*(Two additional experimental lap filters exist in [`src/parser.ts`](src/parser.ts) behind `DEFAULT_LAP_FILTER_OPTIONS`—`enableLeadExclusion` (`leadCapSeconds = 10`) and `enableOvertakeExclusion`—both disabled by default and not exposed in the UI.)*

### 1.6 Pre-1996 Historical Data Modes

Lap-by-lap timing data in Jolpi begins in **1996**. To optionally extend coverage back to **1986–1995**, the parser extracts two pre-1996 datasets:
- **`pre1996RaceData` (1986–1995):** Ratio of total race finish times (`sessionentry.time`) when both teammates finished on the lead lap / have valid total finish times. Because pre-1991 grids were heavily attrition-skewed, **1986–1990** comparisons are strictly restricted to pairs within `RESTRICTED_1980S_DRIVERS`: Ayrton Senna, Alain Prost, Nigel Mansell, Nelson Piquet, Riccardo Patrese (bridging Mansell 1988/1991–1992 to Schumacher 1993), and Gerhard Berger (bridging Senna 1990 into 1991–1997).
- **`pre1996QualiData` (1994–1995):** Best qualifying lap ratio from sessions with `type === 'QB'` (where `lap.number === ""`), rejecting pairs differing by more than `7%` (`ratio > 1.07` or `ratio < 1 / 1.07`, mirroring F1's 107% rule via `MAX_QUALI_RATIO = 1.07`).

At runtime, the **Pre-1996 Data** toggle selects one of four ingestion modes:

| Mode | Earliest Year | Data Used |
| --- | --- | --- |
| `No Data` | `1996` | 1996+ lap-by-lap race pace only. |
| `Race Pace` | `1986` | Adds `pre1996RaceData` directly. |
| `Qualifying Times` | `1994` | Adds `pre1996QualiData` directly. |
| `Combined` *(default)* | `1986` | Calibrated log-space blend of `pre1996RaceData` and `pre1996QualiData` (formula below). |

In **`Combined`** mode, for each pre-1996 race pairing:
1. If a race-finish ratio $r_{\text{race}}$ exists: $x_{\text{race}} = \ln(r_{\text{race}})$.
2. If a qualifying ratio $r_{\text{quali}}$ exists **and** $|\ln(r_{\text{quali}})| \le 0.04$ (`PRE1996_QUALI_MAX_RAW`, rejecting >4% raw qualifying outliers):
   $$x_{\text{quali}} = 0.45 \cdot \ln(r_{\text{quali}})$$
   where `PRE1996_QUALI_SCALE = 0.45` scales one-lap qualifying spread down to match 1996–1998 race-pace spread.
3. If both exist, they are blended 50/50 (`PRE1996_RACE_BLEND_WEIGHT = 0.5`):
   $$x_{\text{comb}} = 0.5\,x_{\text{race}} + 0.5\,x_{\text{quali}}$$
   otherwise whichever of $x_{\text{race}}$ or $x_{\text{quali}}$ is available is used alone.
4. Finally, the combined per-race log-delta is hard-clamped to $\pm 1.0\%$ (`PRE1996_MAX_DELTA = 0.01`):
   $$r_{\text{comb}} = \exp\!\left(\operatorname{clamp}(x_{\text{comb}}, -0.01, +0.01)\right)$$

---

## Stage 2: Graph Construction, Pruning & Connectivity

Implemented in `initDataStructures` in [`src/index.ts`](src/index.ts).

### 2.1 Nodes and Bidirectional Log-Ratios

Races with `year >= minYear` are sorted chronologically by `(year, parseInt(raceId))` and assigned integer indices $r \in \{0, 1, \dots, R-1\}$.

For every valid `(driverA, driverB)` comparison with median ratio $r_{A/B} > 0$ in race $r$, both drivers receive a `SimNode` at `(driver, r)` initialized to $X = 0.0$, with directed teammate edges:
- On Driver A's node: `ratio` $= r_{A/B}$, `logRatio` $= +\ln(r_{A/B})$.
- On Driver B's node: `ratio` $= 1 / r_{A/B}$, `logRatio` $= -\ln(r_{A/B})$.

### 2.2 Iterative Ghost-Node & Career-Length Pruning

`pruneGhostNodesAndShortCareers()` runs to a fixed point (similar in spirit to iterative [k-core](https://en.wikipedia.org/wiki/Degeneracy_(graph_theory)#k-Cores) pruning):
1. For every `(driver, r)` node, remove any teammate edge pointing to a teammate who no longer has a node in race $r$.
2. If a node is left with `0` valid teammates (a **"ghost node"**), delete that node.
3. If a driver is left with fewer than **20** valid compared races (or fewer than **1** for the five `EXEMPT_DRIVERS`: Senna, Prost, Mansell, Piquet, and Patrese), delete the driver entirely.
4. Repeat until no nodes or drivers are removed.

This guarantees that removing a short-career driver never leaves their teammate with dangling, zero-teammate nodes that would artificially drift or inflate career race counts.

### 2.3 Connected Component Filtering (BFS)

A relative pace model can only compare drivers who are transitively linked by teammate chains. Using [Breadth-first search (BFS)](https://en.wikipedia.org/wiki/Breadth-first_search) starting from the anchor driver `ALONSO_ID` (Fernando Alonso, whose career spans 2001–2026), the algorithm extracts the single [connected component](https://en.wikipedia.org/wiki/Component_(graph_theory)) reachable from Alonso, deletes all disconnected drivers, and runs `pruneGhostNodesAndShortCareers()` one final time.

### 2.4 Chronological Linking

For each remaining driver, their valid race indices are sorted chronologically into `driverRacedIndices[driverId]`. Adjacent races in that driver's career are linked via `prevRaceIndex` and `nextRaceIndex`, and their pairwise transition and age factors are precomputed (detailed in Stage 3).

---

## Stage 3: Force-Directed Graph Drawing & Log-Space Relaxation

Implemented in `runSimulationTick` in [`src/index.ts`](src/index.ts).

### 3.1 What the Force-Directed Graph Drawing Is Doing

Think of the chart as a 2D physical network where every `(driver, race)` observation is a bead constrained to slide **vertically** along its race column $r$:
- The **horizontal position** ($x = r$) is fixed in chronological race order.
- The **vertical position** is the driver's latent pace variable $X_{d,r}$ at race $r$.

In [force-directed graph drawing](https://en.wikipedia.org/wiki/Force-directed_graph_drawing), edges act like Hookean springs pulling connected nodes toward desired relative offsets, and the layout settles at the minimum-energy equilibrium where the net spring force on every node is zero:

$$\sum_{e \in \text{edges}(v)} k_e \left(X^{\text{target}}_e - X_v\right) = 0 \implies X_v = \frac{\sum_e k_e\, X^{\text{target}}_e}{\sum_e k_e}$$

In this graph, **four types of springs** act simultaneously on each node $(d, r)$:
1. **Vertical teammate springs** connecting $(d, r)$ to their teammate $(m, r)$ in the *same* race, with rest length equal to the measured lap-time gap $\ln(r_{d/m})$.
2. **Horizontal temporal springs** connecting $(d, r)$ to the *same* driver's previous race $(d, r_{\text{prev}})$ and next race $(d, r_{\text{next}})$, enforcing smooth career evolution (with an optional expected age-curve slope).
3. **Era-centering springs** pulling the entire grid at race $r$ so the race's average rating stays at `0%`.
4. **Weak origin springs** (a Bayesian prior) gently pulling every node toward `0%` to damp poorly anchored edge chains.

Because Driver A's line is tied to Driver B's line in Season 1, and Driver B's line is tied across time to Driver C's line in Season 2, solving the equilibrium positions of all springs simultaneously propagates relative pace transitively across the entire 30–40 year network onto one common scale.

### 3.2 Why the Solver Operates in Log-Space ($X = \ln Y$)

Each node stores a log-pace state $X_{d,r} = \ln(Y_{d,r})$, where $Y_{d,r}$ is the driver's relative lap time ($Y = 1.0 \iff X = 0.0$ is baseline; **negative $X$ is faster**, **positive $X$ is slower**).

Solving in log-space rather than linear ratio space has three mathematical advantages:
1. **Exact multiplicative symmetry:** A teammate ratio of $r$ vs. $1/r$ becomes $+\ln(r)$ vs. $-\ln(r)$, so neither faster nor slower drivers receive asymmetric pull.
2. **Additive chaining:** Multiplying lap-time ratios across a chain of teammates ($r_{A/B} \cdot r_{B/C} = r_{A/C}$) becomes simple addition in log-space ($\ln r_{A/B} + \ln r_{B/C} = \ln r_{A/C}$), making the spring equilibrium a clean linear (or IRLS-linearized) system.
3. **Geometric-mean centering:** Averaging $X$ across a race computes the log of the [geometric mean](https://en.wikipedia.org/wiki/Geometric_mean) of lap-time ratios, which is invariant to which driver is used as numerator or denominator.

### 3.3 Exact Forces & Mathematical Formulations

For a given node $v = (d, r)$ with current estimate $X_{d,r}$, each iteration accumulates a weighted target sum (`valueSum`) and total weight (`weightSum`) across five terms:

#### 1. Bayesian `0%` Shrinkage Prior ([Ridge / Tikhonov Regularization](https://en.wikipedia.org/wiki/Ridge_regression))

Every node starts with a small fixed weight pulling toward $X = 0$:

$$w_{\text{prior}} = \text{BAYESIAN\_PRIOR\_WEIGHT} = 0.02, \qquad X^{\text{target}}_{\text{prior}} = 0$$

This is mathematically equivalent to an $L_2$ [shrinkage](https://en.wikipedia.org/wiki/Shrinkage_(statistics)) penalty $\frac{1}{2} w_{\text{prior}} X_{d,r}^2$. It gently damps extreme spikes on sparsely connected nodes (such as a driver's early races or thin historical bridges) while remaining small enough (`0.02` vs. `wTm = 1.0`, `wAvg = 7.0`) not to flatten established drivers or thin 1988–1993 Senna/Prost chains.

#### 2. Teammate Force with [Huber Loss](https://en.wikipedia.org/wiki/Huber_loss) Soft-Cap ([IRLS](https://en.wikipedia.org/wiki/Iteratively_reweighted_least_squares))

Let $\mathcal{T}(d, r)$ be the set of valid teammates of driver $d$ in race $r$ (almost always size 1). The base weight per teammate is normalized by teammate count:

$$w_0 = \frac{w_{\text{tm}}}{|\mathcal{T}(d, r)|}$$

For each teammate $m \in \mathcal{T}(d, r)$ with measured log-ratio $\ell_{d/m} = \ln(r_{d/m})$:
- **Target value:** $X^{\text{target}}_{m} = X_{m,r} + \ell_{d/m}$
- **Residual:** $\rho = \left|X^{\text{target}}_{m} - X_{d,r}\right|$
- **Huber scale factor** (given threshold $\delta = \text{coeff-huber} / 100$, default `0.01` = `1.0%`):

$$s_{\text{Huber}}(\rho) = \begin{cases} 1 & \text{if } \rho \le \delta \\ \dfrac{\delta}{\rho} & \text{if } \rho > \delta \end{cases}$$

- **Effective weight:** $w_{\text{eff}} = w_0 \cdot s_{\text{Huber}}(\rho)$

**Why this works:** Under standard squared-error springs ($\frac{1}{2}\rho^2$), a single freak race (e.g., hidden floor damage causing a 3% deficit) exerts a pull proportional to $\rho$. Under the [Huber loss](https://en.wikipedia.org/wiki/Huber_loss):

$$L_\delta(\rho) = \begin{cases} \frac{1}{2}\rho^2 & |\rho| \le \delta \\ \delta\left(|\rho| - \frac{1}{2}\delta\right) & |\rho| > \delta \end{cases}$$

the gradient saturates at $\pm \delta$. Reweighting the spring by $\delta / \rho$ whenever $\rho > \delta$ is the exact [Iteratively Reweighted Least Squares (IRLS)](https://en.wikipedia.org/wiki/Iteratively_reweighted_least_squares) update for minimizing Huber loss, capping the maximum force any single outlier race can exert at $w_0 \cdot \delta$.

#### 3. Preceding & Proceeding Race Continuity Forces

Each node connects to its chronologically adjacent races $r_{\text{prev}}$ (weight $w_{\text{prev}}$) and $r_{\text{next}}$ (weight $w_{\text{next}}$). Each link has a continuity multiplier $f \in (0, 1]$ and an optional age-curve target shift $\Delta_{\text{age}}$:

$$w_{\text{link}} = w_{\text{dir}} \cdot f_{\text{gap}} \cdot f_{\text{age}}, \qquad X^{\text{target}}_{\text{link}} = X_{d, r_{\text{neighbor}}} + \Delta_{\text{age}}$$

where $w_{\text{dir}} \in \{w_{\text{prev}}, w_{\text{next}}\}$.

##### (a) Base Missed-Race Factor (`Transition Decay` OFF)

Let $n_{\text{missed}} = r_2 - r_1 - 1$ be the number of championship races between two consecutive compared races $r_1 < r_2$ for driver $d$:

$$f_{\text{base}} = \begin{cases} 0.01 & \text{if } n_{\text{missed}} > 35 \text{ (`MISSED\_RACE\_THRESHOLD`)} \\ 1.0 & \text{otherwise} \end{cases}$$

*(A legacy exponential missed-race mode `MISSED_RACE_DECAY_MODE = false` with `MISSED_RACE_DECAY = 0.6` exists in code as `0.6^min(20, numMissed)` when enabled.)*

##### (b) Transition Decay Factor (`Transition Decay` ON — default)

Driver performance can legitimately shift across team switches, tyre changes, off-seasons, sabbaticals, or major regulation resets. When **Transition Decay** is enabled, each link computes an **effective gap** expressed in equivalent missed races:

1. **Rule-change penalty** across years $y_1 < y \le y_2$:
   $$P_{\text{rule}} = \max_{y_1 < y \le y_2} \text{RULE\_CHANGES}[y]$$
   where:
   - `1998: 10` (grooved tyres & narrow track)
   - `2009: 15` (slick tyres, major aero reset, KERS)
   - `2014: 20` (turbo-hybrid era)
   - `2022: 12` (ground-effect era)
   - `2026: 12` (active aero & new PU era)
2. **Season-change penalty:** $P_{\text{season}} = 3 \cdot (y_2 - y_1)$ when $y_2 > y_1$, else $0$ (`SEASON_CHANGE = 3`).
3. **Team & tyre penalties** (from `driverTeamTyrePerRace`):
   - $P_{\text{team}} = 10$ (`TEAM_CHANGE`) if `teamId` changed (works mid-season too), else $0$.
   - $P_{\text{tyre}} = 8$ (`TYRE_CHANGE`) if `tyreCode` changed, else $0$.
4. **Compounding / negation rule:** Season, team, and tyre changes compound, **except** a major regulation reset overrides team and tyre changes (since every car resets simultaneously):
   $$P_{\text{trans}} = P_{\text{season}} + \begin{cases} P_{\text{rule}} & \text{if } P_{\text{rule}} > 0 \\ P_{\text{team}} + P_{\text{tyre}} & \text{otherwise} \end{cases}$$
5. **Capped missed races:** To prevent a multi-year sabbatical or a single missed season (20–24 modern races) from completely severing a driver's link (e.g., Bottas/Pérez returning after a year out), raw missed races are capped at `MAX_MISSED_RACES_PER_YEAR = 10` per missed year (making 1 missed year equivalent to a team change):
   $$\text{missedYears} = \max\!\big(1,\; (y_2 - y_1) - \mathbf{1}_{y_2 > y_1}\big)$$
   $$n_{\text{capped}} = \min\!\big(n_{\text{missed}},\; 10 \cdot \text{missedYears}\big)$$
6. **Exponential decay & long-gap cap:**
   $$g_{\text{eff}} = n_{\text{capped}} + P_{\text{trans}}, \qquad f_{\text{trans}} = 0.90^{\,g_{\text{eff}}}$$
   (`TRANSITION_DECAY_BASE = 0.90`). If $n_{\text{missed}} > 35$, $f_{\text{trans}}$ is further capped at $\min(f_{\text{trans}}, 0.01)$.

##### (c) Empirical Age & Rookie Curve (`Age & Rookie Curve` ON — default)

Drivers typically improve rapidly in their early seasons and gradually decline in their mid-to-late 30s. Without modelling this, a veteran declining at career end unfairly inflates their new teammate's rating—and that boost propagates forward through future generations.

Using driver age $a = \text{raceYear} - \text{birthYear}$, `getAgePaceOffset(a)` defines a piecewise-linear expected log-pace penalty relative to prime (positive = slower):

$$A(a) = \begin{cases} 0.0004 \cdot (24 - a) & \text{if } a < 24 \quad (\text{+0.04\%/yr slower under age 24}) \\ 0 & \text{if } 24 \le a \le 30 \quad (\text{flat prime}) \\ 0.0003 \cdot \min(a - 30,\; 8) & \text{if } a > 30 \quad (\text{+0.03\%/yr slower, capped at +0.24\% at age 38+}) \end{cases}$$

When **Age & Rookie Curve** is enabled:
- **Expected pace shift:** $\Delta_{\text{age}} = A(a_{\text{curr}}) - A(a_{\text{neighbor}})$. The continuity spring pulls toward $X_{d, r_{\text{neighbor}}} + \Delta_{\text{age}}$ rather than flat $X_{d, r_{\text{neighbor}}}$.
- **Edge-phase flexibility:** A node is flagged as an edge phase if it is within the driver's first `18` compared races (`ROOKIE_RACES_EDGE = 18`) **or** if $a \ge 35$ (`VETERAN_AGE_EDGE = 35`). If **either** endpoint of a continuity link is an edge phase, the link's continuity weight is halved (`AGE_EDGE_CONTINUITY_FACTOR = 0.5`), allowing faster rating movement during steep rookie improvement or late-career drop-offs.

When **Age & Rookie Curve** is disabled, $\Delta_{\text{age}} = 0$ and $f_{\text{age}} = 1.0$.

#### 4. Per-Race Averaging Pull (Era Centering) & Fallback Pin

Without an external anchor, all ratings could float up or down together by an arbitrary constant—or drift gradually across decades.

When `wAvg > 0`, at the start of each iteration, for every race $r$ containing at least `MIN_RACE_NODES_FOR_AVG = 8` active nodes (avoiding forcing sparse 2–4 car pre-1994 races of only front-runners to average `0%`), the solver computes the race's arithmetic mean in log-space (i.e., the log of the [geometric mean](https://en.wikipedia.org/wiki/Geometric_mean)):

$$\bar{X}_r = \frac{1}{|V_r|} \sum_{u \in V_r} X_u$$

Each node in race $r$ then receives a centering pull:

$$w_{\text{avg\_term}} = w_{\text{avg}}, \qquad X^{\text{target}}_{\text{avg}} = X_{d,r} - \bar{X}_r$$

This shifts each race's field distribution back toward $\bar{X}_r = 0$, keeping `0%` anchored to the average grid pace of each era.

**Fallback pin (`wAvg === 0`):** If the user sets **Averaging Weight** to `0`, era centering is disabled; instead, at the end of every tick, the solver subtracts Alonso's value at `ALONSO_FIXED_RACE_ID` (`"766"`, the 2005 Chinese Grand Prix) from all nodes:

$$X_{d,r} \leftarrow X_{d,r} - X_{\text{Alonso},\, r_{766}}$$

pinning Alonso's 2005 Chinese GP rating to exactly `0.00%`.

### 3.4 Complete Gauss–Seidel Node Update Equation

Putting all five terms together, each inner iteration sweeps over all nodes $(d, r)$ and updates $X_{d,r}$ **in place** using the [Gauss–Seidel method](https://en.wikipedia.org/wiki/Gauss%E2%80%93Seidel_method) (so updated values are immediately visible to subsequent nodes in the same sweep, roughly doubling convergence speed compared to Jacobi iteration):

$$X_{d,r}^{\text{new}} = \frac{
\displaystyle
\sum_{m \in \mathcal{T}(d,r)} w_{\text{eff}}(m)\,\big(X_{m,r} + \ell_{d/m}\big)
\;+\; w_{\text{prev}}^{*}\,\big(X_{d,r_{\text{prev}}} + \Delta_{\text{age}}^{\text{prev}}\big)
\;+\; w_{\text{next}}^{*}\,\big(X_{d,r_{\text{next}}} + \Delta_{\text{age}}^{\text{next}}\big)
\;+\; \mathbf{1}_{|V_r| \ge 8}\, w_{\text{avg}}\,\big(X_{d,r} - \bar{X}_r\big)
}{
\displaystyle
0.02
\;+\; \sum_{m \in \mathcal{T}(d,r)} w_{\text{eff}}(m)
\;+\; w_{\text{prev}}^{*}
\;+\; w_{\text{next}}^{*}
\;+\; \mathbf{1}_{|V_r| \ge 8}\, w_{\text{avg}}
}$$

where $w_{\text{dir}}^{*} = w_{\text{dir}} \cdot f_{\text{gap}} \cdot f_{\text{age}}$ (or $0$ if that neighbor does not exist).

### 3.5 Execution & Convergence Loop

`startSimulationAnimation()` drives the live solver:
- Runs `1` immediate tick and renders immediately on page load or slider change.
- Executes `runSimulationTick()` (`ITERATIONS_PER_TICK = 10` full Gauss–Seidel sweeps per tick) on a `1 ms` interval (`setInterval(..., 1)`).
- Refreshes the uPlot chart and Peak Performance Ranking table every `100 ms` (`setInterval(..., 100)`).
- Auto-stops after `60,000 ms` (`60 s`) with one final chart/table refresh.

---

## Stage 4: Output Calculations, Ranking, Tooltips & Annotations

### 4.1 Converting Log-Space $X$ to Displayed Pace (`%`)

Before plotting or ranking, each node's log-pace $X_{d,r}$ is converted back to a percentage faster than baseline via `xToPerfPct`:

$$P_{d,r} = 100 \cdot \left(1 - e^{X_{d,r}}\right)$$

- $X = 0 \implies P = 0.00\%$ (baseline / grid average).
- $X < 0 \implies P > 0\%$ (**faster** than baseline, e.g., $X = -0.005 \implies P \approx +0.50\%$).
- $X > 0 \implies P < 0\%$ (**slower** than baseline).

### 4.2 Peak Performance Ranking ([Simple Moving Average](https://en.wikipedia.org/wiki/Moving_average))

`updateRanking` evaluates each driver's compact sequence of non-null race ratings $[P_0, P_1, \dots, P_{L-1}]$ across their compared races. Given the UI-configured **Peak Window** $N$ (`rankingWindowSize`, default `25`):

$$w = \min(N, L), \qquad \text{Peak}_d = \max_{0 \le i \le L - w} \left(\frac{1}{w} \sum_{j=i}^{i+w-1} P_j\right)$$

Computed in $O(L)$ time per driver using a sliding window sum. Setting $N = 1$ ranks by single-race peak; larger windows require sustained multi-race dominance. Drivers are sorted descending by $\text{Peak}_d$.

### 4.3 Dual-Mode Interactive Tooltips (`tooltipPlugin`)

On cursor movement at race index `idx` and cursor Y-value `y`:
- **Driver-Line Mode:** Searches all visible series for the closest plotted point with $|P_{d,\text{idx}} - y| < 0.1\%$. If found, displays that driver's rating and each direct teammate comparison for that race as $100 \cdot (1 - r_{d/m})\%$.
- **Full-Grid Mode:** When hovering on open chart space (no visible line within `0.1%`), collects every rated driver who entered that race (`raceEntrants[raceId] ∪ direct nodes at idx`). For entrants who lack a direct comparison in race `idx` (e.g., teammate retired on lap 1), `getDriverRatingAtRace` uses [Binary search](https://en.wikipedia.org/wiki/Binary_search) over `driverRacedIndices[dId]` to carry forward their most recent **prior** rated race, then displays the full race grid sorted from fastest to slowest.

### 4.4 Automatic Collision-Free Driver Labels (`annotationsPlugin`)

Implemented as a custom uPlot `draw` hook performing greedy two-pass [automatic label placement](https://en.wikipedia.org/wiki/Automatic_label_placement) in canvas backing-store pixels:

1. **Priority Ordering:** All currently visible driver polylines (with $\ge 2$ plotted points) are sorted by:
   $$\text{World Championships (desc)} \;\longrightarrow\; \text{Career Wins (desc)} \;\longrightarrow\; \text{Peak Visible Rating (desc)}$$
   Surnames shared by multiple visible drivers are automatically disambiguated with a first initial (e.g., `M. Schumacher` / `R. Schumacher`).
2. **Exact Collision Detection (`boxIsClear`):** A candidate label rectangle is accepted only if it stays within plot margins (`6 px`), does not overlap any already-placed label (`labelPad = 6 px`), and does not intersect **any** visible driver polyline (`linePad = 4 px`). Polyline intersections use binary search over $x$ followed by exact line-segment vs. [axis-aligned bounding box (AABB)](https://en.wikipedia.org/wiki/Minimum_bounding_box#Axis-aligned_minimum_bounding_box) checks (`segmentIntersectsBox`).
3. **Pass 1 — `#1` Hero Labels:** Identifies stretches where a driver is strictly above every other visible line (`>= 6` total `#1` points, grouped into runs tolerating gaps up to 3 points, longest run first). Places a bold label (`26 px` if `titles >= 2` or run length `>= 25`, else `20 px`) directly above the center of the run (trying vertical offsets `16`, `26`, `38 px` and spiraling outward from the midpoint).
4. **Pass 2 — Remaining Visible Drivers:** Samples up to 40 points along each remaining curve, ranks them by vertical clearance to the nearest competing line, and attempts:
   - **Pass 2a (Direct):** Places a `15 px` semi-bold label directly above or below the curve with no leader line.
   - **Pass 2b (Whitespace + Leader Line):** Searches an offset grid ($\Delta y \in \{34, 56, 82, 112, 148\}\text{ px}$, $\Delta x \in \{0, \pm 45, \pm 95\}\text{ px}$) for the closest Euclidean clear box whose leader segment to the anchor point does not cut across any placed label box, rendering a coloured leader line (`alpha = 0.7`) and `3 px` anchor dot.
5. **Rendering:** Labels are drawn in the driver's line colour with a dark slate stroke halo (`rgba(15, 23, 42, 0.92)`, `4 px`) for legibility over gridlines.

---

## Complete Parameter Reference

### A. UI-Tweakable Controls

All UI settings persist automatically in browser `localStorage`.

| Control | HTML Element(s) | `localStorage` Key | Range / Options | Step | Default | Effect |
| --- | --- | --- | --- | --- | --- | --- |
| **Teammate Weight** | `#coeff-tm` / `#label-coeff-tm` | `f1_c_tm` | `0` – `20` | `0.05` | `1` | Base stiffness $w_{\text{tm}}$ of same-race teammate springs. Higher values trust single-race teammate gaps more strongly relative to career smoothness. |
| **Past Race Weight** | `#coeff-prev` / `#label-coeff-prev` | `f1_c_prev` | `0` – `250` | `0.1` | `200` | Base stiffness $w_{\text{prev}}$ linking each race to the driver's preceding race. Higher values produce smoother career curves. |
| **Future Race Weight** | `#coeff-next` / `#label-coeff-next` | `f1_c_next` | `0` – `250` | `0.1` | `200` | Base stiffness $w_{\text{next}}$ linking each race to the driver's next race. Keeping $w_{\text{prev}} = w_{\text{next}}$ makes smoothing time-symmetric. |
| **Averaging Weight** | `#coeff-avg` / `#label-coeff-avg` | `f1_c_avg` | `0` – `20` | `0.05` | `7` | Strength $w_{\text{avg}}$ of per-race geometric-mean centering around `0%`. Setting to `0` switches to pinning Alonso's 2005 Chinese GP to `0%`. |
| **Outlier Cap (%)** | `#coeff-huber` / `#label-coeff-huber` | `f1_c_huber` | `0.1` – `5` | `0.05` | `1.00` | Huber threshold $\delta = \text{value}/100$. Limits maximum force from any single outlier teammate comparison (`5%` $\approx$ uncapped). |
| **Pre-1996 Data** | `#pre1996-toggle` | `f1_pre1996_mode` | `none`, `combined`, `race`, `quali` | — | `combined` | Selects whether/how 1986–1995 historical data is included alongside 1996+ lap data. |
| **Estimate Fuel Offsets** | `#toggle-fuel-offsets` | `f1_fuel_offsets` | `true` / `false` | — | `true` | Applies pit-stint fuel-load normalization (`0.08%/lap`) and pit-lap exclusion for 1996–2009 races. |
| **Exclude Traffic (<0.5s)** | `#toggle-exclude-traffic` | `f1_exclude_traffic` | `true` / `false` | — | `true` | Drops 1996+ laps where either teammate was within `0.5 s` of the car directly ahead at the start/finish line. |
| **Transition Decay** | `#toggle-transition-decay` | `f1_transition_decay` | `true` / `false` | — | `true` | Applies `0.90^effectiveGap` continuity decay across seasons, team switches, tyre switches, rule resets, and capped missed races. |
| **Age & Rookie Curve** | `#toggle-age-curve` | `f1_age_curve` | `true` / `false` | — | `true` | Applies empirical pace-by-age slope offsets and `0.5×` rookie/veteran continuity flexibility. |
| **Show Labels** | `#toggle-show-labels` | `f1_show_labels` | `true` / `false` | — | `true` | Toggles automatic collision-free driver name annotations on the chart canvas. |
| **Peak Window** | `#ranking-window` / `#label-ranking-window` | `f1_ranking_window` | Slider `1`–`60` (input `1`–`200`) | `1` | `25` | Number of consecutive compared races $N$ averaged for the Peak Performance Ranking table. |
| **Series Visibility** | uPlot legend toggles | `f1_graph_visibility` | `Record<DriverId, boolean>` | — | All hidden until toggled | Persists which driver lines are displayed on the chart. |

---

### B. Code-Defined Constants

#### Data Pipeline & Lap Filters ([`src/parser.ts`](src/parser.ts))

| Constant / Option | Value | Purpose |
| --- | --- | --- |
| `MIN_COMPARABLE_LAPS` | `15` | Minimum shared valid race laps (1996+) required to emit a teammate comparison. |
| `MAX_QUALI_RATIO` | `1.07` | Maximum raw qualifying ratio difference (`7%`) permitted in `pre1996QualiData`. |
| `TRAFFIC_GAP_SECONDS` | `0.5` | Start/finish-line gap (seconds) below which a car is considered in traffic / slipstream. |
| `fuelPenaltyPerLap` | `0.0008` | Refueling-era fuel mass penalty (`0.08%` of lap time per remaining lap in stint). |
| Pit spike threshold *(inline)* | `10000` ms | Lap slower than field median by `> 10 s` (lap $\ge 2$) marks a pit-stop stint end. |
| Pit out-lap merge *(inline)* | `6000` ms | Adjacent next lap slower than field median by `> 6 s` is merged into the same pit stop. |
| Finish stint tolerance *(inline)* | `raceMaxLaps - 2` | Driver must finish within 2 laps of race distance for finish line to count as an empty-tank stint end. |
| `PRE1996_START_YEAR` | `1986` | Earliest season exported into `racesData` and `pre1996RaceData`. |
| `RESTRICTED_1980S_DRIVERS` | Senna, Prost, Mansell, Piquet, Patrese, Berger | Only driver pairs allowed in 1986–1990 `pre1996RaceData`. |
| `enableLeadExclusion` / `leadCapSeconds` | `false` / `10` s | Experimental code-only filter: exclude laps where P1 leads first non-teammate by `> 10 s`. |
| `enableOvertakeExclusion` | `false` | Experimental code-only filter: exclude laps with non-pit on-track position changes. |

#### Pre-1996 Combined Mode Calibration ([`src/index.ts`](src/index.ts))

| Constant | Value | Purpose |
| --- | --- | --- |
| `PRE1996_QUALI_SCALE` | `0.45` | Scales 1994–1995 log qualifying gaps down to match race-pace dispersion. |
| `PRE1996_QUALI_MAX_RAW` | `0.04` | Drops raw qualifying log-gaps exceeding `4%` before blending. |
| `PRE1996_RACE_BLEND_WEIGHT` | `0.5` | Weight given to race finish time vs. scaled qualifying when both exist. |
| `PRE1996_MAX_DELTA` | `0.01` | Hard clamp ($\pm 1.0\%$) on the resulting combined pre-1996 per-race log-delta. |

#### Graph Filtering, Anchoring & Regularization ([`src/index.ts`](src/index.ts))

| Constant | Value | Purpose |
| --- | --- | --- |
| Minimum compared races *(inline)* | `20` | Non-exempt drivers with `< 20` valid compared races are iteratively pruned. |
| `EXEMPT_DRIVERS` | Senna, Prost, Mansell, Piquet, Patrese | Historical icons exempted from the 20-race minimum (require $\ge 1$ compared race). |
| `ALONSO_ID` | Fernando Alonso | Anchor driver for BFS connected-component extraction and `wAvg = 0` fallback pinning. |
| `ALONSO_FIXED_RACE_ID` | `"766"` | 2005 Chinese Grand Prix; pinned to `X = 0` only when `Averaging Weight === 0`. |
| `MIN_RACE_NODES_FOR_AVG` | `8` | Minimum active drivers in a race before applying per-race `0%` averaging pull. |
| `BAYESIAN_PRIOR_WEIGHT` | `0.02` | Fixed $L_2$ shrinkage weight toward $X = 0$ on every node. |
| `ITERATIONS_PER_TICK` | `10` | Number of full Gauss–Seidel passes executed per `1 ms` simulation tick. |
| Animation intervals *(inline)* | `1 ms` / `100 ms` / `60000 ms` | Simulation tick cadence, chart/table redraw cadence, and auto-stop timeout. |

#### Continuity, Transition Decay & Age Curve ([`src/index.ts`](src/index.ts))

| Constant | Value | Purpose |
| --- | --- | --- |
| `MISSED_RACE_THRESHOLD` | `35` | Gaps exceeding 35 missed races cap continuity factor at `0.01`. |
| `MISSED_RACE_DECAY_MODE` / `MISSED_RACE_DECAY` | `false` / `0.6` | Legacy exponential missed-race decay mode (disabled in favor of `Transition Decay`). |
| `TEAM_CHANGE` | `10` | Equivalent missed races for changing team (compounds with season & tyre). |
| `TYRE_CHANGE` | `8` | Equivalent missed races for changing tyre manufacturer (compounds with season & team). |
| `SEASON_CHANGE` | `3` | Equivalent missed races per calendar year boundary crossed. |
| `MAX_MISSED_RACES_PER_YEAR` | `10` | Maximum missed-race penalty charged per missed calendar year. |
| `RULE_CHANGES` | `{1998: 10, 2009: 15, 2014: 20, 2022: 12, 2026: 12}` | Major regulation resets; takes the max crossed reset and overrides team/tyre penalties. |
| `TRANSITION_DECAY_BASE` | `0.90` | Continuity multiplier per effective missed race (`0.90^effectiveGap`). |
| `AGE_PRIME_START` / `AGE_PRIME_END` | `24` / `30` | Flat prime age window (`0%` age-curve slope). |
| `AGE_MAX_DECLINE_AGE` | `38` | Age at which the late-career decline offset caps out (`+0.24%`). |
| `AGE_RAMP_SLOPE` | `0.0004` | Expected pace improvement rate under age 24 (`0.04%` per year). |
| `AGE_DECLINE_SLOPE` | `0.0003` | Expected pace decline rate over age 30 (`0.03%` per year). |
| `ROOKIE_RACES_EDGE` | `18` | First 18 compared races receive softer continuity (`0.5×`). |
| `VETERAN_AGE_EDGE` | `35` | Races at age $\ge 35$ receive softer continuity (`0.5×`). |
| `AGE_EDGE_CONTINUITY_FACTOR` | `0.5` | Continuity weight multiplier applied to rookie and veteran edge links. |

#### Visualization, Tooltips & Label Placement ([`src/index.ts`](src/index.ts))

| Constant / Threshold | Value | Purpose |
| --- | --- | --- |
| Chart dimensions *(inline)* | `7000 × 1000 px` | Wide scrollable uPlot canvas resolution. |
| `DEFAULT_RANKING_WINDOW` | `25` | Default rolling window length for the Peak Performance Ranking table. |
| Tooltip snap threshold *(inline)* | `0.1` (`0.1%`) | Maximum Y-distance from cursor to a visible line to show driver-specific teammate tooltip instead of full-grid ranking. |
| Label padding *(inline)* | `margin: 6px`, `labelPad: 6px`, `linePad: 4px` | Minimum clearance (scaled by `pxRatio`) from plot border, other labels, and polylines. |
| Hero label criteria *(inline)* | `>= 6` total `#1` pts, run `>= 4` pts | Thresholds for Pass 1 hero labels (`26 px` if `titles >= 2` or run `>= 25`, else `20 px`). |
| Standard label size & search grid *(inline)* | `15 px`, `dy: [34..148]`, `dx: [0, ±45, ±95]` | Pass 2 font size and Euclidean whitespace search offsets (scaled by `pxRatio`). |

---

## Caveats, Limitations & Surprising Results

Because this model knows **nothing** about championships, race wins, qualifying grids, car reliability, or team orders—only median teammate lap-time ratios—certain real-world F1 dynamics inevitably produce counter-intuitive rankings or curves. Below are both the structural limitations of the method and the specific "surprising" driver results observed in the data.

### Structural Limitations

1. **Median race pace is not total driver skill:** The model measures Sunday lap-by-lap pace only. It does not directly credit racecraft (starts, wheel-to-wheel defending, overtaking, strategy calls, or crash avoidance)—except indirectly when strong overtakers spend less time stuck in traffic. It also ignores Saturday one-lap qualifying pace (outside optional pre-1996 modes).
2. **Dominant-car cruising & race management:** When a team holds a commanding pace advantage, the leading driver routinely manages tyres, fuel, and engine life rather than pushing flat out. Managing a 1–2 parade shrinks the measured median lap-time gap to near `0%`, penalizing drivers who cruise from the front relative to drivers pushing hard in midfield or title fights.
3. **Car adaptation & asymmetric teammate propagation:** Because ratings propagate across teammate links, a driver who struggles to adapt to a specific car, tyre manufacturer, or regulation set drops in rating themselves *and* hands a pace boost to their current teammate—while continuity springs pull their own earlier/later seasons toward that slump. `Transition Decay` and `Age & Rookie Curve` reduce this cross-era bleeding significantly, but cannot eliminate it without severing transitive links altogether.
4. **Transitive coattails & weakened bridges ("floating islands"):** A driver who loses by a moderate margin to a teammate whose rating later spikes against weaker partners can be lifted upward on their coattails. Conversely, when *both* teammates return from a sabbatical across a rule reset, their continuity bridges to previous seasons weaken simultaneously, allowing their head-to-head gap to split more symmetrically around `0%` than their prior ratings would imply.
5. **"0% average" is the average of established F1 regulars, not the whole grid:** Pruning drivers with fewer than `20` comparable races removes most short-lived pay drivers and backmarkers. As a result, `0.00%` represents the mean of multi-season F1 regulars, so solid midfield veterans can legitimately sit slightly below `0%`.
6. **Peak-window ranking vs. career longevity:** Ranking drivers by their highest rolling `N`-race average (default `25` races) naturally favors sharp 1–2 season spikes against weaker or adapting teammates over long, consistent primes against elite teammates.
7. **Pre-1996 data sparsity & lead-lap selection bias:** Lap-by-lap timing begins in **1996**, and qualifying lap times begin in **1994** (with 1994 Monaco and 1995 Australia missing from the source dump). From **1986–1993**, the only available pace metric is total race finish time—which exists only when *both* teammates finished on the lead lap (just `10–16` pairs per entire season in the late 1980s, and an average of `1.9` drivers per race in 1991–1993, almost exclusively front-runners). Without `EXEMPT_DRIVERS` and `MIN_RACE_NODES_FOR_AVG = 8`, almost the entire pre-1994 grid collapses out during pruning or gets forced to average `0%` across two-car front-runner races.
8. **Mechanical issues & slow pre-DNF stints:** If a driver nurses a wounded car (gearbox, power unit, or floor damage) for 15+ laps before retiring, that race still passes `MIN_COMPARABLE_LAPS = 15`. The Huber `Outlier Cap (%)` limits how strongly any *single* freak race can pull a rating, but repeated mechanical limping across a whole season still accumulates into a real deficit.
9. **Clean-air advantage & refueling-era strategy approximations:** The driver running ahead in clean air enjoys a subtle aerodynamic and tyre-temperature edge even outside the `< 0.5 s` traffic cutoff. Additionally, the 1996–2009 fuel-offset estimator infers pit stops from lap-time spikes and assumes empty tanks at each stop and at the finish; it cannot fully account for unscheduled stops, Safety Car pit timing, or intentionally fuel-heavy stints.

### Notable "Surprising" Results Explained

- **Sergio Pérez's late-career climb & Valtteri Bottas's 2026 plunge (as of late 2026):** At Cadillac in 2026, Bottas out-qualified Pérez in 10 of 20 races, yet on Sundays Pérez beat him on median lap pace in 13 of 15 comparable races (mean `+0.89%`; `+0.66%` even in the 6 races both finished). A major contributor is reliability: Bottas retired from 11 of 20 races, frequently limping slowly for 15–49 laps before retiring. Because *both* drivers sat out all of 2025 and entered the 2026 rule reset in their mid-30s, raw missed-race decay initially weakened both 2024→2026 bridges so severely that Cadillac acted like a detached 2-car island—launching Pérez up toward `#2` on the 2026 grid. Capping missed-race decay (`MAX_MISSED_RACES_PER_YEAR = 10`) pulled Pérez back down toward his 2024 anchor, though his large 2026 Sunday margin over Bottas (combined with earlier Red Bull Verstappen coattails) still produces a noticeable late-career rise.
- **Michael Schumacher's 2001–2003 dip during his Ferrari championship streak:** Schumacher peaks near `+0.47%` in 1996–1998 and dips toward `+0.12%` in 2002–2003—right while winning four consecutive titles. Four effects combine here: (1) upgrading from Eddie Irvine (whom he beat by `+0.70%` to `+0.86%`) to a much quicker Rubens Barrichello (`+0.55%` in the close 2000 title fight); (2) dominant F2001/F2002 1–2 formation cruising where Ferrari managed both cars to the flag (~`0.0%–0.1%` gaps in Austria, Hungary, and the US GP in 2002); (3) refueling-strategy asymmetry (e.g., 2002 Monza 1-stop vs. 2-stop, partially corrected by Fuel Offsets) plus 2003 traffic/damage-control drives (such as starting P14 in Suzuka to clinch the title); and (4) dominant wins (2002 Australia, Spain, France) being excluded because Barrichello retired before lap 15 or did not start.
- **Sebastian Vettel, Nico Rosberg, and Mercedes-era Lewis Hamilton rated lower than their championship records suggest:** Both Vettel (`~#22`) and Rosberg (`~#21`) are heavily damped by **dominant-car Sunday management**. Vettel beat Mark Webber in all five Red Bull seasons (`+0.08%` to `+0.44%`), yet peaks below Webber because front-running tyre preservation trimmed Vettel's 2011–2013 winning margins while Webber's rating had already fallen from its 2004–2008 high—compounded by Vettel's 2014 (vs. Ricciardo) and 2020–2022 declines. Likewise, Rosberg matched prime Hamilton remarkably closely on Sundays across 2013–2016 (`0.00%` to `-0.08%`), while Hamilton's `#5` career peak actually comes from his flat-out 2007–2008 McLaren years rather than his Mercedes title years (with his 2025 Ferrari slump also pulling the Mercedes cluster slightly downward).
- **Max Verstappen's wide `#1` gap:** Verstappen's `#1` position reflects genuine sustained pace dominance, but his `~+0.21%` margin over `#2` is widened by Red Bull's extreme second-seat drop-off (large Sunday margins over Pérez, Lawson, and Tsunoda in a knife-edge car that multiple proven teammates struggled to drive).
- **Jenson Button (2005–2006), Mark Webber (2004–2008), Eddie Irvine (2001–2002), and Olivier Panis (1996–1997) peaking above reputation:**
  - **Button** spikes in 2005–2006 from beating Takuma Sato (`+0.74%`) and a newly arrived Rubens Barrichello (`+0.86%`) who struggled adapting from Ferrari/Bridgestone to Honda/Michelin.
  - **Webber** builds his peak against rookie Christian Klien (2004), rookie Nico Rosberg (2006), and an aging 36–37-year-old David Coulthard (2007–2008).
  - **Irvine** rebounds from heavy losses to Schumacher by dominating Mika Salo, an aging Johnny Herbert, and Pedro de la Rosa at Jaguar.
  - **Panis** spiked early against Pedro Diniz and Shinji Nakano before fading late in his career; prior to `Transition Decay` and `Age & Rookie Curve`, beating a 37-year-old Panis at Toyota briefly inflated **Cristiano da Matta** into the Top 32 as well.
- **Charles Leclerc, Carlos Sainz, and Oscar Piastri compressed in race pace:** Leclerc's reputation is bolstered by extraordinary Saturday qualifying speed, but his *median Sunday race-pace* margin over Sainz (`+0.03%` to `+0.26%`) is much narrower, keeping both Leclerc (`~#19`) and Sainz (`~#32`) lower than qualifying-weighted expectations. Similarly, Piastri has only ever been partnered with Lando Norris, who has edged him on median Sunday pace each season, keeping Piastri pinned near `0%` despite strong race finishes.
- **David Coulthard, Mika Häkkinen, and Michelin-era Kimi Räikkönen:** In `No Data` (1996+) mode, Häkkinen's *only* teammate is Coulthard, so the entire 1996–2001 McLaren pair is anchored downward through Coulthard's later losses to Räikkönen and Webber (and was previously hurt further by single-race disasters like Coulthard's 2001 Monaco GP behind Enrique Bernoldi and 2002 Australian GP gearbox issue, now damped by the Huber cap). Enabling pre-1996 data connects Häkkinen to earlier teammates and lifts him toward the Top 12, while `Transition Decay` prevents Räikkönen's 2007–2009 Ferrari/Bridgestone transition from pulling down his 2003–2006 Michelin peak.
- **Daniel Ricciardo, Robert Kubica, and George Russell (career discontinuities):** Ricciardo's 2021–2022 McLaren collapse pulls down his strong 2014–2018 Red Bull peak (and boosts Norris), while the rookie age curve slightly discounts beating an 18–20-year-old Verstappen. Conversely, `Transition Decay` and `Age & Rookie Curve` decouple Kubica's 2019 age-35 post-injury Williams comeback from his 2008–2010 BMW/Renault peak—lifting Kubica to `#8` while simultaneously removing the artificial rookie boost Russell previously gained from beating 2019 Kubica (settling Russell right alongside Leclerc).
- **Nigel Mansell & Nelson Piquet in pre-1996 modes:** Even in `Combined` mode (1986+), the dataset catches Piquet past his 1981–1986 prime (after his 1987 Imola concussion and at age 39 in 1991), while Mansell is hurt by sparse lead-lap finish pairs, his 1990 Ferrari season against Prost, Riccardo Patrese's 1993 decline against Schumacher, and Mansell's age-41 1994–1995 cameos.

