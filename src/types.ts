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

declare global {
    type RaceId = string;
    type DriverId = string;
    type Year = number;
    type PairingKey = string;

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
}
