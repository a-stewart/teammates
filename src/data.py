#!/usr/bin/env python
import csv
from itertools import combinations
from pprint import pprint

data_dir = "f1db_csv/"


# Force an object to be a tuple.
def force_tuple(maybe_tuple):
  if type(maybe_tuple) is tuple:
    return maybe_tuple
  else:
    return (maybe_tuple,)


# Basic object to handle a CSV file and make it easy to parse.
class CsvDB:
  def __init__(self, dataset, headers, index):
    self.headers_index = {}
    self.rows = {}
    with open(data_dir + dataset + ".csv") as csvfile:
      csvfile = csv.reader(csvfile)
      in_header = True
      for row in csvfile:
        if in_header:
          in_header = False
          for i in range(len(row)):
            self.headers_index[row[i]] = i
          continue
        
        key = tuple([row[self.headers_index[i]] for i in force_tuple(index)])
        self.rows[key] = {
          h: row[self.headers_index[h]] for h in headers
        }
  
  def get_row(self, id):
    return self.rows[force_tuple(id)]
  
  def get_value(self, id, field):
    return self.rows[force_tuple(id)][field]


# Returns a map of driver pairings to a list of all their relative lap times.
def get_lap_comparisons(results, laps):
  # Get the constructor pairings for every race.
  constructors = {}
  for result in results.rows.values():
    key = (result["raceId"], result["constructorId"])
    if key in constructors:
      constructors[key].append(result["driverId"])
    else:
      constructors[key] = [result["driverId"]]
  
  lap_comparisons = {}

  # Loop through every pairing.
  for (race_id, constructor_id), driver_ids in constructors.items():

    # Check we have two drivers entered into this race.
    num_drivers = len(driver_ids)
    if (num_drivers < 2):
      continue

    # if (num_drivers > 10):
    #   print (num_drivers, "drivers in team", constructor_id, "at race", race_id)
    #   continue

    # Handle multiple team mate pairings if more than 2 drivers enter for a single team.
    driver_ids.sort()
    pairings = [tuple(driver_ids)] if num_drivers == 2 else combinations(driver_ids, 2)
    for pairing in pairings:

      # Number of laps completed by each driver.
      comparable_laps = min([int(results.get_value((race_id, driver_id), "laps")) for driver_id in pairing])
      if comparable_laps == 0: continue

      if not pairing in lap_comparisons:
        lap_comparisons[pairing] = []
      lap_comparisons_for_pair = lap_comparisons[pairing]

      # Loop threough each lap
      for lap in range(1, comparable_laps + 1):
        lap_id = str(lap)

        try:
          driver_a_lap = int(laps.get_value((race_id, pairing[0], lap_id), "milliseconds"))
          driver_b_lap = int(laps.get_value((race_id, pairing[1], lap_id), "milliseconds"))

          lap_comparisons_for_pair.append(driver_a_lap / driver_b_lap)
        except Exception as error:
          # Some laps seem to be missing, carry on...
          # There is no lap data from 1996 onwards
          continue
  
  return lap_comparisons


def get_medium(lap_comparisons, driver_a, driver_b):
  pairing = (driver_a, driver_b)
  flipped = False
  if not pairing in lap_comparisons:
    pairing = (pairing[1], pairing[0])
    flipped = True
  if not pairing in lap_comparisons:
    return (None, 0)

  lap_times = lap_comparisons[pairing]
  lap_times.sort()
  num_laps = len(lap_times)
  if num_laps == 0:
    return (None, 0)
  p_50 = lap_times[num_laps // 2]

  return (((1/p_50) if flipped else p_50), num_laps)


if __name__ == "__main__":
  # races = CsvDB("races", ["raceId", "year"])
  drivers = CsvDB("drivers", ["driverId", "forename", "surname"], ("driverId",))
  results = CsvDB("results", ["raceId","driverId","constructorId","laps"], ("raceId","driverId"))
  laps = CsvDB("lap_times", ["raceId","driverId","lap","time","milliseconds"], ("raceId","driverId","lap"))
  
  lap_comparisons = get_lap_comparisons(results, laps)

  # Test some pairings.
  pairings_to_test = [
    # ("4", "8"), # Alonso / Raikkonen
    # ("1", "4"), # Hamilton / Alonso
    # ("8", "13"), # Raikkonen / Massa
    # ("8", "14"), # Raikkonen  / Coulthard
    # ("3", "30"), # Rosberg / Schumacher
    # ("1", "3"), # Hamilton / Rosberg
    # ("13", "30"), # Massa / Schumacher
    # ("1", "822"), # Hamilton / Bottas
    # ("815", "830"), # Perez / Verstappen
    # ("815", "18"), # Perez / Button
    # ("1", "18"), # Hamilton / Button
    # ("1", "2"), # Hamilton / Heidfeld

    ("1", "4"), # Hamilton / Alonso
    ("18", "4"), # Button / Alonso
    ("13", "4"), # Massa / Alonso
    ("8", "4"), # Raikkonen / Alonso
    ("35", "4"), # Villneauve / Alonso
  ]
  
  for pairing in pairings_to_test:
    p_50, num_laps = get_medium(lap_comparisons, pairing[0], pairing[1])

    driver_a = drivers.get_row(pairing[0])
    driver_b = drivers.get_row(pairing[1])

    if p_50 == None or num_laps == 0:
      print (driver_a["forename"], driver_a["surname"], "and", driver_b["forename"], driver_b["surname"], "were never team mates.")
      continue

    diff = str(round(abs(1 - p_50) * 100, 3)) + "%"
    faster_slower = "faster" if p_50 <= 1 else "slower"

    print ("As teammates", driver_a["forename"], driver_a["surname"], "was at least", diff, faster_slower, "than", driver_b["forename"], driver_b["surname"], "50% of the time (over", num_laps, "laps).")
  
  print ("")
  print ("")

  # Test some chains.
  chains_to_test = [

    # Lap Times are only available from 1996 onwards...

    # Connections to avoid.
    # Couthard -> Webber
    # Norris -> Ricciardo
    # Raikkonen -> Montoya

    ["8", "31", "23", "18", "4"], # Michelin Raikkonen
    ["8", "14", "17", "20", "8"], # Michelin Raikkonen
    # ["8", "13", "4"], # Bridgestone Raikkonen
    # ["8", "4"], # Pirelli Raikkonen
    ["830", "815", "18", "4"], # Verstappen
    ["30", "3", "1", "4"], # Schumacher
    # ["30", "22", "18", "4"], # Pre Comeback Schumacher
    ["20", "8", "4"], # Vettel

    ["817", "20", "8", "4"], # Riccardo
    ["17", "20", "8", "4"], # Webber

    ["846", "832", "830", "815", "18", "4"], # Norris
    ["857", "846", "832", "830", "815", "18", "4"], # Piastri
    ["847", "1", "4"], # Russel
    ["832", "830", "815", "18", "4"], # Sainz
    ["844", "832", "830", "815", "18", "4"], # Leclerc

    ["14", "8", "31", "23", "18", "4"], # Coulthard
    ["57", "14", "8", "31", "23", "18", "4"], # Hakkinen

    # # Verstappen to Hamilton
    # ["830", "815", "18", "1"],
    # ["830", "815", "18", "4", "1"],
    # #["830", "815", "840", "839", "4", "1"],
    # ["830", "815", "840", "20", "8", "4", "1"],
    # ["830", "815", "840", "4", "1"],
    # ["830", "842", "839", "4", "1"],
    # ["830", "817", "20", "8", "4", "1"],
    
    # # Raikkonen to Alonso
    # ("8", "4"),
    # ("8", "154", "4"),
    
    # # Alonso to Schumacher
    # ("4", "8", "13", "30"),
    # ("4", "1", "3", "30"),
    
    # # Hamilton to Schumacher
    # ("1", "4", "8", "13", "30"),
    # ("1", "3", "30"),

    # # Peek Raikonen to ?
    # ["8", "31", "23", "18"],
    # ["8", "31", "23", "18", "1"],
    # ["8", "31", "23", "18", "1", "4"],
    # ["8", "31", "23", "18", "4"],
    # ["8", "31", "23", "71"],
    # ["8", "14", "57"],
    # # ["8", "31", "23", "71", "117"],
    # # ["8", "31", "23", "71", "102"],
    # # ["8", "31", "23", "71", "95"],
    # # ["8", "31", "23", "71", "35"],
  ]

  for chain in chains_to_test:
    combined = 1
    explanation = "    " + drivers.get_value(chain[0], "surname")
    for i in range(len(chain) - 1):
      p_50, num_laps = get_medium(lap_comparisons, chain[i], chain[i+1])

      if p_50 == None:
        print (drivers.get_value(chain[i], "surname"), "and", drivers.get_value(chain[i+1], "surname"), "were never team mates.")
        break
    
      combined *= p_50
      explanation += " -> " + str(round((1 - p_50) * 100, 3)) + "% -> " + drivers.get_value(chain[i+1], "surname")
    
    diff = str(round(abs(1 - combined) * 100, 3)) + "%"
    faster_slower = "faster" if combined <= 1 else "slower"

    print ("As teammates", drivers.get_value(chain[0], "surname"), "would be at least", diff, faster_slower, "than", drivers.get_value(chain[len(chain)-1], "surname"), "50% of the time.")
    print (explanation)
    print ("")


