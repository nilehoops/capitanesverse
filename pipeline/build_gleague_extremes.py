import json, time
from pathlib import Path
from nba_api.stats.endpoints import leaguegamelog, leaguestandingsv3

LEAGUE_ID = "20"
SEASONS = ["2022-23", "2023-24", "2024-25", "2025-26", "2026-27"]
OUT = Path("data/gleague_game_extremes.json")

records_by_team_szn = {}
for szn in SEASONS:
    try:
        st_df = leaguestandingsv3.LeagueStandingsV3(league_id=LEAGUE_ID, season=szn, season_type="Regular Season").get_data_frames().pop(0)
        for _, r in st_df.iterrows():
            tid = str(r.get("TeamID", ""))
            records_by_team_szn[f"{szn}_{tid}"] = {"w": int(r.get("WINS", 0) or 0), "l": int(r.get("LOSSES", 0) or 0)}
        time.sleep(0.4)
    except Exception:
        pass

team_games, player_games = [], []
for szn in SEASONS:
    for stype in ["Showcase", "Regular Season"]:
        try:
            df = leaguegamelog.LeagueGameLog(league_id=LEAGUE_ID, season=szn, season_type_all_star=stype, player_or_team_abbreviation="T").get_data_frames().pop(0)
            szn_rows = []
            for _, r in df.iterrows():
                fga, fgm = float(r.get("FGA", 0) or 0), float(r.get("FGM", 0) or 0)
                fg3a, fg3m = float(r.get("FG3A", 0) or 0), float(r.get("FG3M", 0) or 0)
                fta, tov = float(r.get("FTA", 0) or 0), float(r.get("TOV", 0) or 0)
                oreb, dreb = float(r.get("OREB", 0) or 0), float(r.get("DREB", 0) or 0)
                fg2a, fg2m = max(0.0, fga - fg3a), max(0.0, fgm - fg3m)
                poss = max(1.0, fga + 0.44 * fta + tov - oreb)
                rec = records_by_team_szn.get(f"{szn}_{r.get('TEAM_ID', '')}")
                szn_rows.append({
                    "szn": szn, "gid": str(r.get("GAME_ID", "")), "date": str(r.get("GAME_DATE", ""))[:10],
                    "tm": str(r.get("TEAM_ABBREVIATION", "")), "mu": str(r.get("MATCHUP", "")), "wl": str(r.get("WL", "")),
                    "pts": int(r.get("PTS", 0) or 0), "tov": int(tov), "ast": int(r.get("AST", 0) or 0),
                    "stl": int(r.get("STL", 0) or 0), "blk": int(r.get("BLK", 0) or 0),
                    "oreb": int(oreb), "dreb": int(dreb), "poss": round(poss, 1),
                    "fga": int(fga), "fgm": int(fgm), "fta": int(fta),
                    "fg2m": int(fg2m), "fg2a": int(fg2a), "fg2Pct": round((fg2m / fg2a) * 100, 1) if fg2a > 0 else 0.0,
                    "fg3m": int(fg3m), "fg3a": int(fg3a), "fg3Pct": round((fg3m / fg3a) * 100, 1) if fg3a > 0 else 0.0,
                    "fg3ar": round((fg3a / fga) * 100, 1) if fga > 0 else 0.0,
                    "efg": round(((fgm + 0.5 * fg3m) / fga) * 100, 1) if fga > 0 else 0.0,
                    "tovPct": round((tov / poss) * 100, 1), "ftr": round((fta / fga) * 100, 1) if fga > 0 else 0.0,
                    "w": rec["w"] if rec else None, "l": rec["l"] if rec else None
                })
            # Pair same-gid rows to compute exact OREB%, DREB%, ORtg, DRtg, NetRtg
            by_gid = {}
            for row in szn_rows:
                by_gid.setdefault(row["gid"], []).append(row)
            for row in szn_rows:
                peers = [x for x in by_gid.get(row["gid"], []) if x["tm"] != row["tm"]]
                opp = peers[0] if peers else None
                opp_dreb = opp["dreb"] if opp else 0
                opp_oreb = opp["oreb"] if opp else 0
                opp_pts = opp["pts"] if opp else row["pts"]
                opp_poss = opp["poss"] if opp else row["poss"]
                row["orebPct"] = round((row["oreb"] / max(1, row["oreb"] + opp_dreb)) * 100, 1)
                row["drebPct"] = round((row["dreb"] / max(1, row["dreb"] + opp_oreb)) * 100, 1)
                row["ortg"] = round((row["pts"] / max(1.0, row["poss"])) * 100, 1)
                row["drtg"] = round((opp_pts / max(1.0, opp_poss)) * 100, 1)
                row["net"] = round(row["ortg"] - row["drtg"], 1)
                team_games.append(row)
            time.sleep(0.4)

            pdf = leaguegamelog.LeagueGameLog(league_id=LEAGUE_ID, season=szn, season_type_all_star=stype, player_or_team_abbreviation="P").get_data_frames().pop(0)
            for _, r in pdf.iterrows():
                pts, reb, ast = int(r.get("PTS", 0) or 0), int(r.get("REB", 0) or 0), int(r.get("AST", 0) or 0)
                stl, blk, tov = int(r.get("STL", 0) or 0), int(r.get("BLK", 0) or 0), int(r.get("TOV", 0) or 0)
                fga, fgm = int(r.get("FGA", 0) or 0), int(r.get("FGM", 0) or 0)
                fg3a, fg3m = int(r.get("FG3A", 0) or 0), int(r.get("FG3M", 0) or 0)
                fta, ftm = int(r.get("FTA", 0) or 0), int(r.get("FTM", 0) or 0)
                oreb = int(r.get("OREB", 0) or 0)
                if pts >= 18 or reb >= 10 or ast >= 8 or (stl + blk) >= 4 or tov >= 6 or fga >= 15 or fg3a >= 8:
                    player_games.append({
                        "szn": szn, "gid": str(r.get("GAME_ID", "")), "date": str(r.get("GAME_DATE", ""))[:10],
                        "pid": int(r.get("PLAYER_ID", 0) or 0), "name": str(r.get("PLAYER_NAME", "")),
                        "tm": str(r.get("TEAM_ABBREVIATION", "")), "pts": pts, "reb": reb, "oreb": oreb,
                        "ast": ast, "stl": stl, "blk": blk, "tov": tov, "fgm": fgm, "fga": fga,
                        "fg3m": fg3m, "fg3a": fg3a, "ftm": ftm, "fta": fta,
                        "ts": round((pts / (2 * (fga + 0.44 * fta))) * 100, 1) if (fga + 0.44 * fta) > 0 else 0.0
                    })
            time.sleep(0.4)
        except Exception as e:
            print(f"Skip {szn} {stype}: {e}")

OUT.write_text(json.dumps({"seasons": SEASONS, "teamCount": len(team_games), "playerCount": len(player_games), "teamGames": team_games, "playerGames": player_games}, separators=(",", ":")), encoding="utf-8")
print(f"SAVED {len(team_games)} TEAM-GAMES WITH EXACT OREB%/DREB%/ORTG/DRTG TO {OUT}!")
