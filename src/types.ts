export type RaceId = string;
export type DriverId = string;
export type Year = number;
export type PairingKey = string; // e.g. "driverId1_driverId2"

export interface RaceData {
    raceId: RaceId;
    year: Year;
    name: string;
}

export interface DriverData {
    driverId: DriverId;
    forename: string;
    surname: string;
    birthYear?: number;
    titles?: number;
    wins?: number;
}

export type LapComparisons = Record<RaceId, Record<PairingKey, number[]>>;

export type CircuitId = string;
export type TeamId = string;

export interface OvertakeCircuitInfo {
    circuitId: CircuitId;
    name: string;
    countryOrGp: string;
    firstYear: number;
    lastYear: number;
}

export interface OvertakeDriverInfo {
    driverId: DriverId;
    name: string;
    titles?: number;
    wins?: number;
    firstYear: number;
    lastYear: number;
}

export interface OvertakeRaceInfo {
    raceId: RaceId;
    year: number;
    name: string;
    circuitId: CircuitId;
}

/**
 * Compact tuple per catching episode (1996+):
 * [0] year
 * [1] roundId
 * [2] circuitId
 * [3] isSprint (0 = GP Race, 1 = Sprint)
 * [4] attackerId
 * [5] defenderId
 * [6] attackerTeamId
 * [7] defenderTeamId
 * [8] catchLap
 * [9] lapsToResolve (0 for instant same-lap pass from 1.0-2.5s; >=0 exposure laps after <=1.0s crossing)
 * [10] outcomeCode (0 = right-censored [pit/SC/finish/other/DNF], 1 = completed overtake, 2 = instant 0-lap overtake, 3 = dropped back >3s)
 * [11] paceDiffMs (blended pre-catch clean closing pace advantage in ms/lap, e.g. 700 = 0.70s/lap)
 * [12] drsTrainPct (0..100, % of battle laps where defender had a car <=1.0s ahead)
 * [13] positionBattle (defender's race position when caught, e.g. 1 = lead battle)
 * [14] attCarDeficitBp (attacker team's weekend car pace deficit vs fastest car in basis points, e.g. 150 = 1.50% slower than P1)
 * [15] defCarDeficitBp (defender team's weekend car pace deficit vs fastest car in basis points, e.g. 220 = 2.20% slower than P1)
 */
export type OvertakeEpisodeTuple = [
    number,
    RaceId,
    CircuitId,
    number,
    DriverId,
    DriverId,
    TeamId,
    TeamId,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number
];

declare global {
    type RaceId = string;
    type DriverId = string;
    type Year = number;
    type PairingKey = string;
    type CircuitId = string;
    type TeamId = string;

    interface RaceData {
        raceId: RaceId;
        year: Year;
        name: string;
    }

    interface DriverData {
        driverId: DriverId;
        forename: string;
        surname: string;
        birthYear?: number;
        titles?: number;
        wins?: number;
    }

    type LapComparisons = Record<RaceId, Record<PairingKey, number[]>>;

    interface OvertakeCircuitInfo {
        circuitId: CircuitId;
        name: string;
        countryOrGp: string;
        firstYear: number;
        lastYear: number;
    }

    interface OvertakeDriverInfo {
        driverId: DriverId;
        name: string;
        titles?: number;
        wins?: number;
        firstYear: number;
        lastYear: number;
    }

    interface OvertakeRaceInfo {
        raceId: RaceId;
        year: number;
        name: string;
        circuitId: CircuitId;
    }

    type OvertakeEpisodeTuple = [
        number,
        RaceId,
        CircuitId,
        number,
        DriverId,
        DriverId,
        TeamId,
        TeamId,
        number,
        number,
        number,
        number,
        number,
        number,
        number,
        number
    ];
}
