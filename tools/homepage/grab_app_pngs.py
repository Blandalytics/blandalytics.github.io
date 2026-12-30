"""Capture real PNG output from each blandalytics.com app for the homepage tiles.

Drives headless Chrome over the DevTools protocol. For apps with a Share image button, it
clicks the Download PNG item of its menu and captures the blob handed to the download link.
The NHL Draft Tool has no export, so it starts a mock draft and screenshots the result;
the Auction Calculator has none either, so it screenshots its values table.
"""
import base64
import json
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

import websocket

CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
PORT = 9333
OUT = Path(__file__).parent / "cache"  # full-size exports; make_tiles.py crops them into images/

# Record every blob handed to URL.createObjectURL, then intercept download-link clicks
# so the PNG lands in window.__pngs as a data URL instead of the downloads folder.
HOOK = r"""
window.__blobs = {}; window.__pngs = [];
const _oco = URL.createObjectURL;
URL.createObjectURL = function (o) { const u = _oco.call(URL, o); window.__blobs[u] = o; return u; };
URL.revokeObjectURL = function () {};
const _click = HTMLAnchorElement.prototype.click;
HTMLAnchorElement.prototype.click = function () {
  if (this.download && this.href.startsWith('data:image/')) { window.__pngs.push(this.href); return; }
  const b = window.__blobs[this.href];
  if (this.download && b) {
    const fr = new FileReader();
    fr.onload = () => window.__pngs.push(fr.result);
    fr.readAsDataURL(b);
    return;
  }
  return _click.call(this);
};
"""

APPS = [
    # name, url, ready condition, the id of the Share image menu's Download PNG item
    # Jacob deGrom, 2026-09-10 (#gamePk-pitcherId)
    ("pitcher-cards", "https://blandalytics.com/pitcher-cards/game#823088-594798",
     "!document.getElementById('png').hidden && document.title.includes('deGrom')", "png_download"),
    # Jacob Misiorowski, 2026 (#season/pitcherId)
    ("season-cards", "https://blandalytics.com/pitcher-cards/season.html#2026/694819",
     "!document.getElementById('png').hidden && document.title.includes('Misiorowski')", "png_download"),
    # Gavin Williams, 2026-09-20 (#pitcherId-date)
    ("sequencing-flow", "https://blandalytics.com/sequencing-flow/#668909-2026-09-20",
     "!document.getElementById('png').hidden && document.querySelector('.main-svg, canvas') && document.title.includes('Gavin Williams')", "png_download"),
    ("swing-profiles", "https://blandalytics.com/swing-profiles/",
     "document.getElementById('fig') && document.getElementById('fig').width > 0 && document.getElementById('out') && !document.getElementById('out').hidden", "share_png_download"),
    # Yordan Alvarez's 2026 swings vs RHP fastballs (the page's default view)
    ("swing-locations", "https://blandalytics.com/swing-locations/#2026/b/670541/R/FB",
     "!document.getElementById('png').disabled && document.getElementById('playerQ').value.includes('Alvarez')"
     " && document.fonts.status === 'loaded'", "png_download"),
    # Juan Soto's four 2026 maps (the page's default view)
    ("hitter-heatmaps", "https://blandalytics.com/hitter-heatmaps/#2026/665742/L/all",
     "!document.getElementById('png').disabled && document.getElementById('playerQ').value.includes('Soto')"
     " && document.fonts.status === 'loaded'", "png_download"),
    # Pete Crow-Armstrong, 2026, the page's default view
    ("pull-air-pred", "https://blandalytics.com/pull-air-pred/#2026/691718/A",
     "!document.getElementById('png').disabled && document.getElementById('playerQ').value.includes('Crow-Armstrong')"
     " && document.fonts.status === 'loaded'", "png_download"),
    ("batted-balls", "https://blandalytics.com/batted-balls/",
     "document.getElementById('fig') && document.getElementById('fig').width > 0 && document.getElementById('out') && !document.getElementById('out').hidden", "share_png_download"),
    # Nolan McLean, 2026, the concentration view
    ("release-angles", "https://blandalytics.com/release-angles/#2026-690997&view=segment",
     "document.getElementById('out') && !document.getElementById('out').hidden && document.getElementById('note').textContent && document.getElementById('player').value.includes('McLean')", "share_png_download"),
    # Yankees over Red Sox, 2026, best of 7: the series-outcomes chart
    ("series-win", "https://blandalytics.com/series-win/#2026-NYY-BOS&games=7",
     "document.getElementById('out') && !document.getElementById('out').hidden && document.getElementById('stats').textContent", "share_games_download"),
    # Jacob Misiorowski's 2026 four-seamer, Stuff+, the Velocity row
    ("model-drilldown", "https://blandalytics.com/model-drilldown/#2026-694819-FF&row=velo",
     "document.querySelector('#flow svg .panel-hit') && document.title.includes('Misiorowski')", "share_flow_download"),
    # the 2026 ALCS Game 3, Rays at Guardians: the simulated scores, the final outlined
    ("game-sim", "https://blandalytics.com/game-sim/#gp=849818",
     "/amber/.test(document.getElementById('sg_note').textContent) && !document.getElementById('sg_share').hidden", "sg_share_download"),
    # Pete Crow-Armstrong's 2026 value through the season, his halves and months labeled
    ("player-rater", "https://blandalytics.com/player-rater/#2026&c=691718h",
     "!document.getElementById('share').disabled && document.getElementById('meta').textContent.includes('2026')", "share_download"),
    # Jacob deGrom's 2026 miss ellipses, his whole mix
    ("xmiss", "https://blandalytics.com/xmiss/#mlb/2026/594798/mix",
     "!document.getElementById('png').disabled && document.getElementById('pitcherQ').value.includes('deGrom')"
     " && document.fonts.status === 'loaded'", "png_download"),
    # Contract vs. Projection at its defaults: Tarik Skubal - NYM, 9 years, $450M, a 30-year-old starter at 5.6 fWAR
    ("contract-eval", "https://blandalytics.com/contract-eval/",
     "document.getElementById('k-odds').textContent && document.fonts.status === 'loaded'", "share_download"),
    # Shai Gilgeous-Alexander's 2025-26 season (#season/playerId/season)
    ("nba-shot-charts", "https://blandalytics.com/nba-shot-charts/#2025-26/1628983/season",
     "!document.getElementById('share_png').hidden && document.getElementById('player').value.includes('Gilgeous')", "share_png_download"),
]


class Tab:
    def __init__(self, ws_url):
        self.ws = websocket.create_connection(ws_url, timeout=120, suppress_origin=True)
        self.n = 0

    def call(self, method, **params):
        self.n += 1
        mid = self.n
        self.ws.send(json.dumps({"id": mid, "method": method, "params": params}))
        while True:
            msg = json.loads(self.ws.recv())
            if msg.get("id") == mid:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})

    def eval(self, expr):
        r = self.call("Runtime.evaluate", expression=expr, awaitPromise=True, returnByValue=True)
        if "exceptionDetails" in r:
            return None
        return r["result"].get("value")

    def wait_for(self, expr, timeout, label):
        end = time.time() + timeout
        while time.time() < end:
            if self.eval(f"!!({expr})"):
                return
            time.sleep(0.5)
        raise TimeoutError(f"timed out waiting for {label}")


def new_tab():
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}/json/new?about:blank", method="PUT")
    info = json.loads(urllib.request.urlopen(req).read())
    tab = Tab(info["webSocketDebuggerUrl"])
    tab.call("Page.enable")
    tab.call("Runtime.enable")
    tab.call("Emulation.setDeviceMetricsOverride", width=1280, height=1600, deviceScaleFactor=2, mobile=False)
    return tab


def grab_export(name, url, ready, button):
    tab = new_tab()
    tab.call("Page.addScriptToEvaluateOnNewDocument", source=HOOK)
    tab.call("Page.navigate", url=url)
    tab.wait_for(ready, 60, f"{name} to render")
    time.sleep(2)  # let fonts and transitions settle
    tab.eval(f"document.getElementById('{button}').click()")
    tab.wait_for("window.__pngs.length > 0", 60, f"{name} PNG export")
    data_url = tab.eval("window.__pngs[0]")
    (OUT / f"{name}.png").write_bytes(base64.b64decode(data_url.split(",", 1)[1]))
    print(f"{name}: exported {len(data_url) * 3 // 4 // 1024} KB")


def grab_nhl_draft():
    tab = new_tab()
    tab.call("Page.navigate", url="https://blandalytics.com/nhl-draft/")
    tab.wait_for("!document.getElementById('start').disabled", 180, "NHL runtime to load")
    tab.eval("document.getElementById('start').click()")
    tab.wait_for("!document.getElementById('draft').hidden && document.querySelector('#options table')", 180, "NHL options table")
    time.sleep(20)  # let the simulated finishes refine
    rect = tab.eval(
        "(() => { const r = document.getElementById('options').getBoundingClientRect();"
        " return {x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height}; })()"
    )
    shot = tab.call("Page.captureScreenshot", format="png", captureBeyondViewport=True,
                    clip={**rect, "scale": 1})
    (OUT / "nhl-draft.png").write_bytes(base64.b64decode(shot["data"]))
    print(f"nhl-draft: screenshot of #options {rect['width']:.0f}x{rect['height']:.0f}")


def grab_auction_calculator():
    tab = new_tab()
    # a phone-width page, so the square crop holds a readable top of the table
    tab.call("Emulation.setDeviceMetricsOverride", width=600, height=1600, deviceScaleFactor=3, mobile=False)
    tab.call("Page.navigate", url="https://blandalytics.com/auction-calculator/")
    tab.wait_for("!document.getElementById('tbl').hidden", 60, "auction values table")
    time.sleep(2)  # let fonts settle
    rect = tab.eval(
        "(() => { const r = document.getElementById('tbl').getBoundingClientRect();"
        " return {x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height}; })()"
    )
    shot = tab.call("Page.captureScreenshot", format="png", captureBeyondViewport=True,
                    clip={**rect, "scale": 1})
    (OUT / "auction-calculator.png").write_bytes(base64.b64decode(shot["data"]))
    print(f"auction-calculator: screenshot of #tbl {rect['width']:.0f}x{rect['height']:.0f}")


# The projection pages have no export either: a screenshot of their elements (the box around
# them), at a width where the whole element shows, cut to at most a square from its top so a long
# table does not make a huge capture.
PAGES = [
    # name, url, ready condition, the elements (a JS expression giving an array), the page width
    # Pete Crow-Armstrong's 2027 auction value: his card over the waterfall from a league-average player
    ("projection-drilldown", "https://blandalytics.com/projection-drilldown/?p=h:691718&s=$&b=ev",
     "document.querySelector('#wf svg') && document.querySelector('#player h2')",
     "[document.getElementById('player'), document.getElementById('wf').closest('.card')]", 600),
    ("playing-time-risk", "https://blandalytics.com/playing-time-risk/",
     "document.querySelector('#t tbody tr')", "[document.getElementById('t')]", 1100),
    ("promotion-timelines", "https://blandalytics.com/promotion-timelines/",
     "document.querySelector('#t tbody tr')", "[document.getElementById('t')]", 1100),
    # the Dodgers' 2026 lineup spots: the per-9 KPIs over the comparison with all 30 teams
    ("lineup-sims", "https://blandalytics.com/lineup-sims/#t=LAD&k=spots",
     "!document.getElementById('out').hidden && document.querySelector('#compare tr svg')",
     "[document.getElementById('out')]", 1100),
    # the 2026 Created Runs leaders: the page's title over the top of its table
    ("created-runs", "https://blandalytics.com/created-runs/",
     "document.querySelector('#rows tr') && document.fonts.status === 'loaded'",
     "[document.querySelector('.plpd-page-header'), document.getElementById('wrap')]", 1100),
    # Tarik Skubal's 2026 comps: his card over his 2027 K% forecast from them
    ("player-comps", "https://blandalytics.com/player-comps/#pitcher/669373/2026",
     "document.querySelector('#comps tbody tr') && document.getElementById('target_card').textContent.includes('Skubal')"
     " && document.fonts.status === 'loaded'",
     "[document.getElementById('target_card'), document.getElementById('forecast_card')]", 600),
    # the page's default pitch, a Robbie Ray sinker to a left-handed hitter, in the tunnel view
    # behind the plate, frozen as it reaches the plate, among the remembered pitches that matched it
    ("tunneling-viz", "https://blandalytics.com/tunneling-viz/?pitcher=592662&pitch=823210-18-4",
     "typeof S === 'object' && S.cur && S.cur.id === '823210-18-4' && document.fonts.status === 'loaded'"
     " && ((S.playing = false), (S.s = S.cur.flight), true)",
     "[document.getElementById('tun')]", 1440),
]


def grab_element(name, url, ready, elements, width):
    tab = new_tab()
    tab.call("Emulation.setDeviceMetricsOverride", width=width, height=1600, deviceScaleFactor=3 if width < 800 else 2,
             mobile=False)
    tab.call("Page.navigate", url=url)
    tab.wait_for(ready, 60, f"{name} to render")
    time.sleep(2)  # let fonts settle
    rect = tab.eval(
        f"(() => {{ const rs = ({elements}).map((e) => e.getBoundingClientRect());"
        " const x = Math.min(...rs.map((r) => r.left)), y = Math.min(...rs.map((r) => r.top));"
        " const w = Math.max(...rs.map((r) => r.right)) - x, h = Math.max(...rs.map((r) => r.bottom)) - y;"
        " return {x: x + scrollX, y: y + scrollY, width: w, height: Math.min(h, w)}; })()"
    )
    shot = tab.call("Page.captureScreenshot", format="png", captureBeyondViewport=True,
                    clip={**rect, "scale": 1})
    (OUT / f"{name}.png").write_bytes(base64.b64decode(shot["data"]))
    print(f"{name}: screenshot {rect['width']:.0f}x{rect['height']:.0f}")


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    profile = tempfile.mkdtemp(prefix="bland-chrome-")
    chrome = subprocess.Popen([
        CHROME, "--headless=new", f"--remote-debugging-port={PORT}", f"--user-data-dir={profile}",
        "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "about:blank",
    ])
    try:
        for _ in range(40):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json/version")
                break
            except OSError:
                time.sleep(0.25)
        only = set(sys.argv[1:])
        for app in APPS:
            if not only or app[0] in only:
                try:
                    grab_export(*app)
                except Exception as e:
                    print(f"{app[0]}: FAILED {e}")
        if not only or "auction-calculator" in only:
            try:
                grab_auction_calculator()
            except Exception as e:
                print(f"auction-calculator: FAILED {e}")
        for page in PAGES:
            if not only or page[0] in only:
                try:
                    grab_element(*page)
                except Exception as e:
                    print(f"{page[0]}: FAILED {e}")
        if not only or "nhl-draft" in only:
            try:
                grab_nhl_draft()
            except Exception as e:
                print(f"nhl-draft: FAILED {e}")
    finally:
        chrome.terminate()


if __name__ == "__main__":
    main()
