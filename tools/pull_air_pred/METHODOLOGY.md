<!-- The research handoff behind /pull-air-pred/ (2026-12-04), kept as delivered. Paths under claude/ refer to the research project, not this repo; the site's build is build.py here. -->

# Predictive Pull AIR Value: Handoff for the Methodology Webpage

Prepared 2026-12-04 for a new session that will write this methodology up on a webpage. Everything needed is in this note plus the code in the project under `claude/predictive-pull-air/`. Fuller research records: `claude/pull-air-predictive-surface.md` (surface and per-ball work) and `claude/center-swing-pull-air-model.md` (the broader Pull AIR% model).

## One-Paragraph Summary
Predictive Pull AIR value gives every batted ball a number based only on its spray angle and launch angle. A hitter's projected Pull AIR% is simply the average of those numbers over his batted balls. There is no league term, no regression toward the mean, and no constant outside the per-ball formula. Each ball's value reads directly as its expected contribution to future Pull AIR%: the league-average ball is worth about .19, an average pulled air ball about .42, and every other ball about .14. One formula serves the rest of the current season and next season. It predicts future Pull AIR% far better than a hitter's actual Pull AIR% early in the season (r .574 vs .425 after 50 PA) and stays ahead all year (.724 vs .691 next season).

## Definitions
- **Pull AIR%:** share of batted balls that are line drives, fly balls or popups hit more than 16° to the pull side. The 16° boundary was calibrated to Baseball Savant's leaderboard (r .992).
- **Batted ball:** regular season, `type == "X"`, sacrifice bunts excluded, hit coordinates and launch angle present. Pitchers batting removed (batters faced as a pitcher > 2 × PA).
- **Spray angle:** `atan2(hc_x − 125.42, 198.27 − hc_y)` in degrees from Savant hit coordinates, sign flipped for right-handed hitters so the pull side is positive for everyone.

## The Formula
```
s     = clip(spray, −50, 50) / 45
l     = clip(launch_angle, −50, 80) / 45
value = 0.0885 + 0.2089·s + 0.2546·l + 0.0470·s·l
```
In degrees (after clipping): value = 0.0885 + 0.00464 × spray + 0.00566 × LA + 0.0000232 × spray × LA.

**Hitter projection = mean(value) over his batted balls.**

Full-precision coefficients (in the code): 0.0885237427453838, 0.20886853797618243, 0.25457886039851557, 0.04697030492863058.

### Example Values
| Spray (Pull +) | LA −10° | LA 10° | LA 30° | LA 50° |
|---|---|---|---|---|
| −30° (Opposite) | −.100 | −.001 | .098 | .197 |
| −15° | −.034 | .072 | .178 | .284 |
| 0° (Center) | .032 | .145 | .258 | .371 |
| 15° | .098 | .218 | .338 | .458 |
| 30° (Pulled) | .164 | .291 | .418 | .545 |
| 45° (Down the Line) | .230 | .364 | .498 | .632 |

Value rises smoothly with pull angle and launch angle, and a little faster where both are high. There is no break at the 16° pull line or between grounders and air balls, so near misses (a pulled liner just under air-ball angle, a fly ball just inside 16°) earn partial credit. Range across all balls: about −0.37 to 0.87.

## How It Was Fit
- **Data:** Baseball Savant pitch-level Statcast, regular season, 2023-06-25 through 2026 (435,690 batted balls with spray and launch angle).
- **Fit:** weighted least squares of a hitter's raw future Pull AIR% on his means of s, l and s·l over the input window. Because mean(1) = 1, the intercept is part of each ball's value. Weights are the harmonic mean of input and target batted balls.
- **Windows pooled into one formula:** first 50, 100 and 150 PA → rest of season; first half → second half; full season → next season. Fitting a separate formula per window added nothing.
- **Why spray and launch angle only:** pitch location added nothing; a 140-function spline surface over spray × launch angle beat this three-term formula by at most .007 in r, and adding squared terms added nothing.

## Validation (Out of Sample)
Trained on earlier seasons, tested on 2025 and 2026. r with future Pull AIR%, RMSE in percentage points.

| Model | First 50 PA | First 100 PA | First 150 PA | First → Second Half 2026 | Next Season 2025→26 |
|---|---|---|---|---|---|
| Actual Pull AIR% (no regression) | .425, 8.17 | .546, 6.28 | .628, 5.39 | .660, 5.19 | .691, 4.65 |
| **Predictive Pull AIR value** | .574, 5.29 | .660, 4.76 | .699, 4.42 | .700, 4.62 | .724, 4.07 |
| League-anchored credit, regressed | .574, 5.27 | .658, 4.80 | .701, 4.39 | .711, 4.51 | .742, 3.98 |
| League-anchored credit + attack angle + attack direction | .632, 4.98 | .690, 4.60 | .719, 4.27 | .733, 4.37 | .754, 3.89 |

- The per-ball value matches the league-anchored version through 150 PA and trails it by .011 to .018 later. The cost comes from not regressing small samples more than large ones (matters most across full seasons, where batted-ball counts vary widely) and not tracking league drift (league Pull AIR% rose from .179 to .186).
- The best overall model adds swing-tracking data (attack angle and pitch-adjusted attack direction from every competitive swing); see the center swing note. The per-ball value is the self-contained version: one formula, no league table.

## 2026 Leaders and Trailers (Min 200 Batted Balls; 270 Hitters; League Value 19.0%)
| Rank | Top 10 | Predictive | Actual | Bottom 10 | Predictive | Actual |
|---|---|---|---|---|---|---|
| 1 | Cal Raleigh | 29.4% | 32.6% | Chandler Simpson | 8.3% | 7.2% |
| 2 | Colson Montgomery | 28.6% | 29.9% | Ben Williamson | 8.4% | 11.2% |
| 3 | Pete Crow-Armstrong | 27.4% | 34.6% | Henry Bolte | 9.3% | 8.8% |
| 4 | Kyle Schwarber | 27.3% | 31.9% | Justin Crawford | 9.9% | 9.3% |
| 5 | Keibert Ruiz | 27.1% | 33.9% | Jake Mangum | 10.0% | 10.6% |
| 6 | JJ Bleday | 27.0% | 31.2% | Yandy Díaz | 10.1% | 7.1% |
| 7 | Isaac Paredes | 26.7% | 33.1% | Bo Bichette | 10.4% | 11.8% |
| 8 | Mickey Moniak | 26.2% | 27.8% | Gleyber Torres | 11.1% | 9.7% |
| 9 | Cedric Mullins | 26.1% | 29.9% | Garrett Mitchell | 11.4% | 8.8% |
| 10 | Willy Adames | 25.9% | 27.6% | Alejandro Kirk | 11.6% | 10.4% |

Predictive and actual correlate at r .92 across the 270 hitters. Projections are compressed toward average without any explicit regression, because extreme hitters also hit balls that earn partial or negative value.

## Example Chart: Pete Crow-Armstrong, 2026
File: `Pete Crow-Armstrong Predictive Pull AIR Value (Wrigley).png` (shared alongside this note; regenerate with `spray_chart.py`).
- 442 batted balls over Wrigley Field's outline (every park's balls are drawn on Wrigley). Positions are hit coordinates (where the ball was fielded or landed), in feet: X = (hc_x − 125.42) × 2.5, Y = (198.27 − hc_y) × 2.5.
- Color: diverging blue → white → coral, with white at the league average value (.190); scale 0 to .6, ends clamped. Stops #5FA8F5, #91C7FF, #FFFFFF, #FFA69E, #FF7A6E.
- Right legend: PCA 27.4%, League 19.0%.
- Reading it: coral fills right field (his pull side as a lefty) and the right-side popups; blue sits to left field and on grounders to the left side; pulled grounders are near white.

### Chart Style (Design to Reduce Eye Strain, Wine Theme)
- 1,280 × 1,280 CSS px saved at 2x; 48 px side margins; plot area 232 px from top to 96 px from bottom; field limits Y −95 to 450 ft.
- Title: hitter's name only, 75 px, weight 600, accent #87B7E1, top 36 px. Subtitle: "2026 Predictive Pull AIR Values", 60 px, #C9C2C3, top 134 px. Credit "Data: Baseball Savant", 45 px, #918788, bottom right. No other footer text.
- Background #1C0D0F; outline #776668 (major lines) and #5A4A4C (minor). Markers 16 px with a 2 px background-colored ring, high values drawn last.
- Font: Atkinson Hyperlegible Next (Regular, Medium, SemiBold). Matplotlib needs TTFs; the woff2 files convert with fontTools (`TTFont(path); f.flavor = None; f.save(...)`).
- Legends must not touch the field outline (checked in code during development).

## Caveats for the Page
- Spray comes from hit coordinates (landing or fielding spot), so it partly encodes the outcome.
- Several surface variants were compared on the same 2025–26 tests.
- Park outlines are approximate (GeomMLBStadiums), and all balls are drawn on one park.
- Bat-tracking terms are not part of this version.

## Code (Project Docs Under `claude/predictive-pull-air/src/`)
- `predictive_pull_air.py`: standalone. Loads Savant CSVs, computes spray, per-ball value and Pull AIR indicator, and writes a hitter table. `python predictive_pull_air.py season.csv --min-bbe 200 --out hitters.csv`. Verified: reproduces league value .190, PCA 27.4% / 34.6%, 270 qualifiers.
- `spray_chart.py`: standalone chart (imports `predictive_pull_air.py`). `python spray_chart.py season.csv --batter 691718 --name "Pete Crow-Armstrong" --short PCA --team cubs --label "2026 Predictive Pull AIR Values" --fonts fonts_dir --out chart.png`. Verified pixel-identical to the delivered chart.
- Inputs: Savant statcast_search CSV (type=details); park outlines from https://raw.githubusercontent.com/bdilday/GeomMLBStadiums/master/inst/extdata/mlb_stadia_paths.csv.
