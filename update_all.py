import os, subprocess, sys, time

for _k in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ[_k] = "1"

args = [a for a in sys.argv[1:] if not a.startswith("--")]
flags = {a for a in sys.argv[1:] if a.startswith("--")}
SZN = args[0] if args else "2026-27"

STEPS = [
    (f"1a. MXC Shot Charts, PBP Stints & Schedule ({SZN})", [sys.executable, "pipeline/build_shot_charts.py", SZN]),
    (f"1b. Lineups, Box Scores, Splits & WOWY ({SZN})", [sys.executable, "fetch_lineup_data.py", SZN]),
    (f"1c. Refresh Full G League Schedule ({SZN})", [sys.executable, "pipeline/fetch_schedule.py", SZN]),
    (f"2. 31-Team Shot Charts & Zones ({SZN})", [sys.executable, "pipeline/build_league_lite_shots.py", SZN]),
    (f"3. 31-Team Profiles, OREB/DREB & Lineups ({SZN})", [sys.executable, "pipeline/enrich_team_profiles.py", SZN]),
    ("4a. Quarter Baselines & Shot-Clock Metrics", [sys.executable, "pipeline/build_qtr_baselines.py"]),
    ("4b. Catch-and-Shoot Shot-Clock 3PT Splits", [sys.executable, "pipeline/fetch_cs_shotclock.py"]),
    ("5a. Transactions & Active Roster Sync", [sys.executable, "pipeline/fetch_transactions.py"]),
    ("5b. Sync G League Career Stints Across Database", [sys.executable, "pipeline/sync_gleague_careers.py"]),
    ("5c. Backfill Missing Player Bios & Measurements", [sys.executable, "pipeline/fill_missing_bios.py"]),
    ("6. Preserve MXC Yellow Roster Outlines", [sys.executable, "pipeline/fix_mxc_onroster.py"]),
    ("7. 5-Season G League Team & Player Extremes (Report & Boxscore)", [sys.executable, "pipeline/build_gleague_extremes.py"]),
]

if "--full" in flags:
    STEPS.extend([
        ("8a. Refresh Play-by-Play Video Clips", [sys.executable, "fetch_videos.py"]),
        ("8b. Refresh RealGM International / G League Bios", [sys.executable, "fetch_realgm.py"]),
    ])

t0 = time.time()
warnings = []
for label, cmd in STEPS:
    script_path = cmd[1]
    if not os.path.exists(script_path):
        print(f"\n=== {label} (SKIPPED: {script_path} not found) ===")
        continue
    print(f"\n=== {label} ===")
    s_t = time.time()
    res = subprocess.run(cmd)
    if res.returncode == 0:
        status = "OK"
    else:
        status = f"WARN (exit {res.returncode})"
        warnings.append((label, res.returncode))
    print(f"--- {status} in {time.time() - s_t:.1f}s ---")

print(f"\nALL PIPELINE COMPONENTS FINISHED IN {time.time() - t0:.1f}s!")
if warnings:
    print("WARNINGS:")
    for lbl, rc in warnings:
        print(f"  - {lbl} (exit {rc})")
